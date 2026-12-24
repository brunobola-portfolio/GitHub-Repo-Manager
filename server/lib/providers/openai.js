/**
 * OpenAIProvider — OpenAI GPT + embeddings via bare fetch.
 *
 * Also serves as the base class for OpenRouterProvider and LocalProvider
 * since all three share the same OpenAI-compatible API surface.
 *
 * Implements the AIProvider contract:
 *  generate({ prompt, parts?, schema?, generationConfig?, systemPrompt?, modelOverride? })
 *    → Promise<{ text: string, parsed?: any }>
 *  embed(text)
 *    → Promise<number[]>
 *  generateStream({ prompt, systemPrompt?, generationConfig?, signal? })
 *    → AsyncGenerator<string>
 */

import { AIError, AI_ERROR_CODE, toAIError, extractRetryAfterMs, throwIfCanceled, stripOuterFence } from '../ai-provider.js';
import { computeCostUSD } from '../provider-pricing.js';

// Ceiling for the blocking (non-streaming) POST. Long enough for a large
// completion, short enough that a dead peer can't hold an Express request for
// undici's five-minute default. Surfaces as a retryable TIMEOUT/NETWORK
// AIError, which providerGenerateWithRetry already re-attempts.
const BLOCKING_POST_TIMEOUT_MS = 120_000;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Pull structured upstream context out of an OpenAI / OpenRouter error body.
 *
 * OpenRouter shape:
 *   { error: { code, message, metadata: { provider_name, raw } } }
 *
 * OpenAI shape:
 *   { error: { message, type, code, param } }
 *
 * Returns `undefined` when nothing useful is present so AIError stays clean.
 *
 * @param {unknown} errBody — parsed JSON body from a non-2xx response
 * @returns {object|undefined}
 */
function extractUpstreamDetails(errBody) {
    const err = errBody?.error;
    if (!err || typeof err !== 'object') return undefined;

    const out = {};
    const meta = err.metadata;
    if (meta && typeof meta === 'object') {
        if (typeof meta.provider_name === 'string') out.upstreamProvider = meta.provider_name;
        // `raw` may be a string or an object; stringify objects so the UI gets one shape.
        if (meta.raw != null) {
            out.upstreamRaw = typeof meta.raw === 'string' ? meta.raw : safeStringify(meta.raw);
        }
    }
    if (typeof err.type === 'string') out.errorType = err.type;
    if (typeof err.code === 'string' || typeof err.code === 'number') out.upstreamCode = String(err.code);
    if (typeof err.param === 'string') out.param = err.param;

    return Object.keys(out).length ? out : undefined;
}

function safeStringify(value) {
    try {
        return JSON.stringify(value).slice(0, 500);
    } catch {
        return String(value).slice(0, 500);
    }
}

/**
 * Map an HTTP status from the OpenAI / OpenAI-compatible API to an AIError.
 *
 * @param {number} status
 * @param {string} message
 * @param {unknown} [cause]
 * @param {object} [details] — structured upstream context (e.g. OpenRouter
 *                              `error.metadata` carrying `provider_name` + `raw`).
 *                              Surfaced to the UI by the /test endpoint.
 * @param {Headers} [headers] — response headers (for Retry-After on 429)
 * @returns {AIError}
 */
function mapHttpError(status, message, cause, details, headers) {
    const opts = { message, status, cause, ...(details ? { details } : {}) };
    if (status === 401) {
        return new AIError({ ...opts, code: AI_ERROR_CODE.AUTH });
    }
    // 429 is a transient rate limit, NOT a billing quota — retryable, honour Retry-After.
    if (status === 429) {
        const retryAfterMs = extractRetryAfterMs({ headers });
        return new AIError({ ...opts, code: AI_ERROR_CODE.RATE_LIMITED, ...(retryAfterMs !== null ? { retryAfterMs } : {}) });
    }
    if (status === 404) {
        return new AIError({ ...opts, code: AI_ERROR_CODE.NOT_FOUND });
    }
    if (status === 503 || status === 529) {
        return new AIError({ ...opts, code: AI_ERROR_CODE.OVERLOAD });
    }
    // 403 is NOT necessarily an auth failure on OpenAI-compatible APIs — it also
    // covers unsupported region/country, content policy, model access and
    // secondary rate limits. Surface it as UNKNOWN (message carries the detail)
    // rather than falsely claiming the API key was rejected.
    return new AIError({ ...opts, code: AI_ERROR_CODE.UNKNOWN });
}

// ---------------------------------------------------------------------------
// OpenAIProvider
// ---------------------------------------------------------------------------

export class OpenAIProvider {
    /**
     * @param {object} opts
     * @param {string} opts.apiKey
     * @param {string} [opts.model]           — default: 'gpt-5.6-luna' (verified
     *                                           2026-07-19 against developers.openai.com/api/docs/models/gpt-5.6-luna)
     * @param {string} [opts.embeddingModel]  — default: 'text-embedding-3-small'
     * @param {string} [opts.baseURL]         — default: 'https://api.openai.com/v1'
     */
    constructor({
        apiKey,
        model = 'gpt-5.6-luna',
        embeddingModel = 'text-embedding-3-small',
        baseURL = 'https://api.openai.com/v1',
    } = {}) {
        this._apiKey = apiKey;
        this._modelName = model;
        this._embeddingModelName = embeddingModel;
        this._baseURL = baseURL.replace(/\/$/, ''); // normalise trailing slash
    }

    // -------------------------------------------------------------------------
    // Public accessor
    // -------------------------------------------------------------------------

    /**
     * Return the configured model name without exposing the private field directly.
     * @returns {string}
     */
    getModelName() {
        return this._modelName;
    }

    // -------------------------------------------------------------------------
    // Internal HTTP helpers
    // -------------------------------------------------------------------------

    /**
     * Build the Authorization header value. Subclasses may override if needed.
     * @returns {string}
     */
    _authHeader() {
        return `Bearer ${this._apiKey}`;
    }

    /**
     * Build base request headers.
     * @returns {Record<string, string>}
     */
    _headers() {
        return {
            'Content-Type': 'application/json',
            Authorization: this._authHeader(),
        };
    }

    /**
     * POST JSON to the provider, handle error mapping, return parsed JSON.
     *
     * @param {string} path   — e.g. '/chat/completions'
     * @param {object} body
     * @returns {Promise<object>}
     */
    async _post(path, body) {
        let res;
        try {
            res = await fetch(`${this._baseURL}${path}`, {
                method: 'POST',
                headers: this._headers(),
                body: JSON.stringify(body),
                // The endpoint was checked before it was saved; a redirect would
                // lead to an address nobody checked, with the user's key.
                redirect: 'error',
                // _postStream already takes a signal; this blocking path had
                // none, so a stalled peer held the Express request (and its
                // session/DB resources) for undici's full five-minute default.
                signal: AbortSignal.timeout(BLOCKING_POST_TIMEOUT_MS),
            });
        } catch (networkErr) {
            throw toAIError(networkErr);
        }

        if (!res.ok) {
            let errMessage = `HTTP ${res.status}`;
            let details;
            try {
                const errBody = await res.json();
                errMessage = errBody?.error?.message || errBody?.message || errMessage;
                details = extractUpstreamDetails(errBody);
            } catch {
                // non-JSON body; keep status message
            }
            throw mapHttpError(res.status, errMessage, undefined, details, res.headers);
        }

        return res.json();
    }

    /**
     * POST with stream:true and return the Response (for SSE parsing).
     *
     * @param {string} path
     * @param {object} body
     * @param {AbortSignal} [signal]
     * @returns {Promise<Response>}
     */
    async _postStream(path, body, signal) {
        let res;
        try {
            res = await fetch(`${this._baseURL}${path}`, {
                method: 'POST',
                headers: this._headers(),
                body: JSON.stringify({ ...body, stream: true }),
                redirect: 'error', // see _post
                signal,
            });
        } catch (networkErr) {
            throwIfCanceled(networkErr, signal, 'Request aborted');
            throw toAIError(networkErr);
        }

        if (!res.ok) {
            let errMessage = `HTTP ${res.status}`;
            let details;
            try {
                const errBody = await res.json();
                errMessage = errBody?.error?.message || errBody?.message || errMessage;
                details = extractUpstreamDetails(errBody);
            } catch {
                // non-JSON body
            }
            throw mapHttpError(res.status, errMessage, undefined, details, res.headers);
        }

        return res;
    }

    // -------------------------------------------------------------------------
    // generate
    // -------------------------------------------------------------------------

    /**
     * Generate text (or structured JSON) from the model.
     *
     * @param {object} opts
     * @param {string} [opts.prompt]           — simple text prompt
     * @param {Array}  [opts.parts]            — IGNORED (Gemini-specific multi-part; falls back to joining text parts)
     * @param {object} [opts.schema]           — JSON schema; if set, response_format requests JSON
     * @param {object} [opts.generationConfig] — mapped to OpenAI params (max_tokens, temperature)
     * @param {string} [opts.systemPrompt]     — sent as a system message
     * @param {string} [opts.modelOverride]    — use a different model for this call only
     * @returns {Promise<{ text: string, parsed?: any, usage: ({inputTokens: number|null, outputTokens: number|null, cachedInputTokens?: number}|null), costUSD: number|null }>}
     */
    async generate({ prompt, parts, schema, generationConfig, systemPrompt, modelOverride } = {}) {
        const model = modelOverride || this._modelName;

        // Build messages array
        const messages = [];

        // Determine the effective system prompt
        let effectiveSystem = systemPrompt || '';
        if (schema) {
            const jsonInstruction = 'Respond with valid JSON only. Do not include any explanation or markdown code fences.';
            effectiveSystem = effectiveSystem ? `${effectiveSystem}\n\n${jsonInstruction}` : jsonInstruction;
        }

        if (effectiveSystem) {
            messages.push({ role: 'system', content: effectiveSystem });
        }

        // Build user content from parts or prompt
        if (Array.isArray(parts) && parts.length) {
            // Send as native multi-part content array to preserve anti-injection partition
            messages.push({
                role: 'user',
                content: parts.map((p) => ({ type: 'text', text: String(p.text ?? '') })),
            });
        } else {
            messages.push({ role: 'user', content: prompt || '' });
        }

        // Build request body
        const body = { model, messages };

        // response_format for structured JSON output
        if (schema) {
            body.response_format = {
                type: 'json_schema',
                json_schema: {
                    name: 'response',
                    strict: false,
                    schema: schema,
                },
            };
        }

        // Map generationConfig fields to OpenAI equivalents
        if (generationConfig) {
            if (generationConfig.maxOutputTokens != null) body.max_tokens = generationConfig.maxOutputTokens;
            if (generationConfig.max_tokens != null) body.max_tokens = generationConfig.max_tokens;
            if (generationConfig.temperature != null) body.temperature = generationConfig.temperature;
        }

        try {
            const data = await this._post('/chat/completions', body);
            const raw = data?.choices?.[0]?.message?.content || '';
            const text = stripOuterFence(raw);

            // OpenAI-compatible chat.completions response surfaces token usage
            // on `data.usage` with prompt_tokens / completion_tokens. Some
            // providers (notably OpenRouter passthroughs and local servers)
            // omit the field entirely — `usage: null` then signals "unknown"
            // to the caller without crashing.
            const u = data?.usage;
            const usage = u && (u.prompt_tokens != null || u.completion_tokens != null)
                ? {
                    inputTokens: u.prompt_tokens ?? null,
                    outputTokens: u.completion_tokens ?? null,
                    ...(u.prompt_tokens_details?.cached_tokens != null
                        ? { cachedInputTokens: u.prompt_tokens_details.cached_tokens }
                        : {}),
                }
                : null;
            const costUSD = usage
                ? computeCostUSD({ modelName: model, inputTokens: usage.inputTokens, outputTokens: usage.outputTokens })
                : null;

            if (schema) {
                try {
                    const parsed = JSON.parse(text);
                    return { text, parsed, usage, costUSD };
                } catch (parseErr) {
                    const invalid = new AIError({
                        code: AI_ERROR_CODE.INVALID_RESPONSE,
                        message: `AI returned text that could not be parsed as JSON: ${text.slice(0, 200)}`,
                        cause: parseErr,
                    });
                    // The provider was paid for this answer even though it is
                    // unusable: carry the measured cost so callers still record
                    // it against the spend cap.
                    invalid.usage = usage;
                    invalid.costUSD = costUSD;
                    throw invalid;
                }
            }

            return { text, usage, costUSD };
        } catch (err) {
            if (err instanceof AIError) throw err;
            throw toAIError(err);
        }
    }

    // -------------------------------------------------------------------------
    // embed
    // -------------------------------------------------------------------------

    /**
     * Generate an embedding vector for the given text.
     *
     * @param {string} text
     * @returns {Promise<number[]>}
     */
    async embed(text) {
        try {
            const data = await this._post('/embeddings', {
                model: this._embeddingModelName,
                input: text,
            });
            const embedding = data?.data?.[0]?.embedding;
            if (!Array.isArray(embedding)) {
                throw new AIError({
                    code: AI_ERROR_CODE.INVALID_RESPONSE,
                    message: 'Embedding response did not contain a valid embedding array.',
                });
            }
            return embedding;
        } catch (err) {
            if (err instanceof AIError) throw err;
            throw toAIError(err);
        }
    }

    // -------------------------------------------------------------------------
    // generateStream
    // -------------------------------------------------------------------------

    /**
     * Generate a text stream. Yields string chunks as they arrive.
     * Parses the OpenAI SSE stream format.
     *
     * @param {object} opts
     * @param {string} [opts.prompt]
     * @param {object} [opts.generationConfig]
     * @param {AbortSignal} [opts.signal]
     * @param {string} [opts.modelOverride]
     * @returns {AsyncGenerator<string>}
     */
    async *generateStream({ prompt, systemPrompt, generationConfig, signal, modelOverride } = {}) {
        const model = modelOverride || this._modelName;

        const body = {
            model,
            messages: [
                ...(systemPrompt ? [{ role: 'system', content: systemPrompt }] : []),
                { role: 'user', content: prompt || '' },
            ],
        };

        if (generationConfig) {
            if (generationConfig.maxOutputTokens != null) body.max_tokens = generationConfig.maxOutputTokens;
            if (generationConfig.max_tokens != null) body.max_tokens = generationConfig.max_tokens;
            if (generationConfig.temperature != null) body.temperature = generationConfig.temperature;
        }

        // Ask the API to emit a final usage chunk so we can record spend + audit
        // post-stream (OWASP LLM10). OpenAI-compatible servers that don't support
        // this simply omit the usage chunk → usage stays null (handled gracefully).
        body.stream_options = { include_usage: true };

        const res = await this._postStream('/chat/completions', body, signal);

        // Parse SSE stream
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';

        // The terminal usage chunk (sent just before `[DONE]`) carries
        // prompt_tokens / completion_tokens with an empty `choices` array.
        let inputTokens = null;
        let outputTokens = null;
        let cachedInputTokens = null;

        try {
            while (true) {
                if (signal?.aborted) break;

                let done, value;
                try {
                    ({ done, value } = await reader.read());
                } catch (readErr) {
                    // Aborted while a read was pending (the client hung up):
                    // stop and fall through to the usage return below. Throwing
                    // CANCELED here discarded the tokens already billed, so a
                    // disconnect recorded $0 against the spend cap.
                    if (signal?.aborted) break;
                    throwIfCanceled(readErr, signal);
                    throw readErr;
                }

                if (done) break;
                if (signal?.aborted) break;

                buffer += decoder.decode(value, { stream: true });
                const lines = buffer.split('\n');
                buffer = lines.pop() ?? ''; // last element may be incomplete

                for (const line of lines) {
                    const trimmed = line.trim();
                    if (!trimmed || trimmed === 'data: [DONE]') continue;
                    if (!trimmed.startsWith('data: ')) continue;

                    try {
                        const json = JSON.parse(trimmed.slice(6));
                        const delta = json?.choices?.[0]?.delta?.content;
                        if (delta) yield delta;
                        const u = json?.usage;
                        if (u && (u.prompt_tokens != null || u.completion_tokens != null)) {
                            if (u.prompt_tokens != null) inputTokens = u.prompt_tokens;
                            if (u.completion_tokens != null) outputTokens = u.completion_tokens;
                            if (u.prompt_tokens_details?.cached_tokens != null) {
                                cachedInputTokens = u.prompt_tokens_details.cached_tokens;
                            }
                        }
                    } catch {
                        // skip malformed SSE line
                    }
                }
            }
        } catch (err) {
            if (err instanceof AIError) throw err;
            throwIfCanceled(err, signal);
            throw err;
        } finally {
            reader.releaseLock();
        }

        // Surface usage as the generator return value (spend + audit). Report
        // whatever was measured even on abort — a client that hangs up must not
        // get a free generation. Note the asymmetry with Anthropic: OpenAI only
        // emits a usage chunk immediately before `[DONE]`, so an aborted stream
        // usually has nothing to report and honestly records null rather than
        // an invented estimate.
        const partial = !!signal?.aborted;
        if (inputTokens == null && outputTokens == null) {
            return { usage: null, costUSD: null, partial };
        }
        const usage = {
            inputTokens,
            outputTokens,
            ...(cachedInputTokens != null ? { cachedInputTokens } : {}),
        };
        return {
            usage,
            costUSD: computeCostUSD({ modelName: model, inputTokens, outputTokens }),
            partial,
        };
    }
}
