// SPDX-License-Identifier: Apache-2.0
// Copyright 2025-2026 BolaLabs Licensed under the Apache License 2.0.

import { randomUUID } from 'node:crypto'
import logger from './logger.js'
import { stripUntilStable } from './strip-until-stable.js'
import { AUTOMATED_HEADERS, headerSafe, resolveSender } from './email-identity.js'
import db from '../db.js'
import { config } from '../config.js'

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

// Retry policy for the initial send: up to 3 attempts with exponential
// backoff (1 s, 3 s, 9 s + up to 250 ms jitter). Only 5xx and network errors
// are retried; a 4xx is un-retryable (bad input) and is not dead-lettered.
const INITIAL_ATTEMPTS = 3
// Tests override the base delay (and re-import this module via
// vi.resetModules(), which re-evaluates config.js against the mutated
// process.env too — dotenv never overwrites an already-set var, so this
// still picks up the test's value) to keep retry tests fast. In production
// the env var is unset → default 1 000 ms → 1 s / 3 s / 9 s backoff.
const BASE_DELAY_MS = config.emailRetryBaseDelayMs

/**
 * Derive a plain-text fallback from an HTML body.
 * Strips tags, collapses whitespace, and trims.
 * @param {string} html
 * @returns {string}
 */
function htmlToText(html) {
    // Tags come off to a fixed point, like every other stripper here: what a
    // single `replace` leaves behind can match the same rule again, and this
    // one runs over notification bodies that carry repository content.
    const stripped = stripUntilStable(String(html ?? ''), (v) => v
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<\/p>/gi, '\n\n')
        .replace(/<\/h[1-6]>/gi, '\n\n')
        .replace(/<[^>]+>/g, '')).value

    return stripped
        // '&amp;' decodes LAST. Decoding it first turns '&amp;lt;' into '&lt;'
        // and then into '<' — the source text said "&lt;", and the reader of
        // the plain-text part would see a tag that was never there.
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/&nbsp;/g, ' ')
        .replace(/&amp;/g, '&')
        .replace(/[ \t]+/g, ' ')
        .replace(/\n{3,}/g, '\n\n')
        .trim()
}

/**
 * Sleep helper that respects vitest fake timers (which advance automatically
 * when `shouldAdvanceTime: true`).
 */
function delay(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * Format a JS Date as SQLite-compatible `YYYY-MM-DD HH:MM:SS` (UTC).
 * Matches what `datetime('now')` returns so lexicographic compares work.
 */
export function toSqliteDatetime(date) {
    return date.toISOString().replace('T', ' ').replace(/\.\d{3}Z$/, '')
}

/**
 * Console adapter — logs that an email would have been sent.
 * Does NOT log the body (may contain license keys or sensitive data).
 */
async function sendConsole({ to, subject, html }) {
    logger.info(
        { to, subject, bodyLength: html?.length ?? 0 },
        '[email:dev] would send'
    )
    return { ok: true }
}

/**
 * Resend adapter — POSTs to the Resend API using bare fetch.
 *
 * Returns `{ ok, id? }` on success. On failure returns
 * `{ ok: false, error, retryable }` — `retryable=true` for 5xx + network,
 * `false` for 4xx and config errors.
 *
 * `idempotencyKey` is sent as Resend's Idempotency-Key, and callers keep it
 * stable across every attempt of one logical message: a timeout after Resend
 * accepted the request would otherwise turn the retry into a second copy —
 * for a licence email, the key delivered twice.
 */
async function sendResend({ to, subject, html, text, stream = 'system', idempotencyKey }) {
    const apiKey = process.env.RESEND_API_KEY
    const sender = resolveSender(stream)

    if (!apiKey) {
        logger.error('[email:resend] RESEND_API_KEY is not set')
        return { ok: false, error: 'RESEND_API_KEY not configured', retryable: false }
    }
    if (!sender) {
        logger.error('[email:resend] EMAIL_FROM is not set (or is not an email address)')
        return { ok: false, error: 'EMAIL_FROM not configured', retryable: false }
    }
    if (sender.warning) logger.warn({ stream }, `[email:resend] ${sender.warning}`)

    const payload = {
        from: sender.from,
        to,
        subject: headerSafe(subject),
        html,
        text,
        headers: { ...AUTOMATED_HEADERS },
        ...(sender.replyTo ? { reply_to: sender.replyTo } : {}),
    }

    let response
    try {
        response = await fetch('https://api.resend.com/emails', {
            method: 'POST',
            // A stalled Resend used to pin the caller — including the retry
            // worker's tick, which then ran far past its interval.
            signal: AbortSignal.timeout(30_000),
            headers: {
                'Authorization': `Bearer ${apiKey}`,
                'Content-Type': 'application/json',
                ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
            },
            body: JSON.stringify(payload),
        })
    } catch (err) {
        logger.error({ err }, '[email:resend] network error')
        // Network errors are transient — retry.
        return { ok: false, error: err.message, retryable: true }
    }

    if (!response.ok) {
        let errorBody
        try {
            errorBody = await response.json()
        } catch {
            errorBody = { message: response.statusText }
        }
        const errorMessage = errorBody?.message || errorBody?.error || `HTTP ${response.status}`
        logger.error({ status: response.status, error: errorMessage }, '[email:resend] delivery failed')
        // 5xx and 429 → retryable; any other 4xx is permanent (bad from-addr,
        // invalid template). A 429 is the provider asking us to slow down, and
        // treating it as permanent dropped paid licence keys for good.
        const retryable = response.status === 429 || (response.status >= 500 && response.status < 600)
        return { ok: false, error: errorMessage, retryable, status: response.status }
    }

    let data
    try {
        data = await response.json()
    } catch {
        data = {}
    }

    return { ok: true, id: data.id }
}

/**
 * Pick the configured provider's raw send function. Exposed for the retry
 * worker so it can re-drive the same adapter without re-validating inputs.
 */
export function resolveProvider() {
    const provider = process.env.EMAIL_PROVIDER ?? 'console'
    if (provider === 'resend') return sendResend
    return sendConsole
}

/**
 * Run a single send attempt against the configured provider.
 * Shared between `sendEmail` and the retry worker.
 */
export async function attemptSendOnce({ to, subject, html, text, stream, idempotencyKey }) {
    const providerFn = resolveProvider()
    return providerFn({ to, subject, html, text, stream, idempotencyKey })
}

/**
 * Insert a failed email into the dead-letter queue.
 *
 * With `storeBody: false` the row keeps only the subject and the context —
 * the retry worker re-renders the body from that context (see
 * email-retry-worker.js). That is how a licence email waits in the queue
 * without the key sitting in a second table, readable from the admin DLQ
 * panel and the database backups, for as long as the row lives.
 *
 * @returns {number|null} the new row id, or null if the insert failed.
 */
function insertDeadLetter({ to, subject, html, text, context, storeBody, attempts, lastError, nextRetryAt }) {
    try {
        const info = db.prepare(`
            INSERT INTO email_dead_letter
                (to_address, subject, body_html, body_text, context_json, attempts, last_error, next_retry_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
            to,
            subject,
            storeBody ? (html ?? null) : null,
            storeBody ? (text ?? null) : null,
            context ? JSON.stringify(context) : null,
            attempts,
            lastError ?? null,
            nextRetryAt,
        )
        return Number(info.lastInsertRowid)
    } catch (err) {
        logger.error({ err, to, subject }, '[email] failed to insert into dead-letter queue')
        return null
    }
}

/**
 * Send an email through the configured provider, with exponential-backoff
 * retry and dead-letter fallback.
 *
 * Retry policy: up to 3 attempts with delays 1 s → 3 s → 9 s (+ jitter).
 * Only 5xx and network errors retry. A 4xx fails fast and is NOT queued —
 * the provider rejected the message itself (bad sender, bad recipient), and
 * sending the same request again cannot succeed; the caller gets the error.
 *
 * On final failure after all 3 retryable attempts, the message goes to
 * `email_dead_letter` for the background worker, per `deadLetter`:
 *   - 'store'   (default) — subject + bodies + context.
 *   - 'rebuild' — subject + context only; the body holds a secret and the
 *                 worker re-renders it from `context.kind` (registered in
 *                 email-retry-worker.js).
 *   - 'skip'    — not queued; the caller retries on its own schedule (the
 *                 digest re-sends on its next pass).
 *
 * @param {object} opts
 * @param {string} opts.to         — recipient email
 * @param {string} opts.subject    — CR/LF are flattened before sending
 * @param {string} opts.html       — HTML body
 * @param {string} [opts.text]     — plain-text fallback; auto-derived from html if omitted
 * @param {object} [opts.context]  — non-secret metadata persisted in the DLQ (kind, ids)
 * @param {'system'|'licences'} [opts.stream='system'] — sender identity (email-identity.js)
 * @param {'store'|'rebuild'|'skip'} [opts.deadLetter='store']
 * @param {string} [opts.idempotencyKey] — stable per logical message; generated when omitted
 * @returns {Promise<{ ok: boolean, id?: string, error?: string, dlqId?: number }>}
 */
export async function sendEmail({
    to, subject, html, text, context, stream = 'system', deadLetter = 'store', idempotencyKey,
} = {}) {
    // Validate recipient
    if (!to || !EMAIL_REGEX.test(to)) {
        logger.warn({ to }, '[email] invalid recipient address')
        return { ok: false, error: 'invalid recipient' }
    }

    const safeSubject = headerSafe(subject)
    const plainText = text ?? htmlToText(html ?? '')
    const provider = process.env.EMAIL_PROVIDER ?? 'console'

    // The console adapter never "fails" — short-circuit the retry machinery.
    if (provider !== 'resend') {
        return sendConsole({ to, subject: safeSubject, html })
    }

    const key = idempotencyKey || randomUUID()
    let lastResult = null
    for (let attempt = 1; attempt <= INITIAL_ATTEMPTS; attempt++) {
        lastResult = await sendResend({ to, subject: safeSubject, html, text: plainText, stream, idempotencyKey: key })

        if (lastResult.ok) {
            return { ok: true, id: lastResult.id }
        }

        if (!lastResult.retryable) {
            // 4xx or config error — do not retry, do not DLQ (un-retryable).
            return { ok: false, error: lastResult.error }
        }

        // Retryable failure — back off before the next attempt.
        if (attempt < INITIAL_ATTEMPTS) {
            const backoff = BASE_DELAY_MS * Math.pow(3, attempt - 1)
            const jitter = Math.floor(Math.random() * 250)
            logger.warn(
                { to, subject: safeSubject, attempt, nextDelayMs: backoff + jitter, error: lastResult.error },
                '[email] transient failure — retrying'
            )
            await delay(backoff + jitter)
        }
    }

    if (deadLetter === 'skip') {
        logger.error(
            { to, subject: safeSubject, attempts: INITIAL_ATTEMPTS, error: lastResult?.error },
            '[email] giving up after initial retries — not queued (caller retries)'
        )
        return { ok: false, error: lastResult?.error ?? 'send failed' }
    }

    // All 3 attempts exhausted with retryable errors — push into DLQ. The
    // stream and idempotency key travel with the row so the worker sends from
    // the same identity under the same key.
    const nextRetryAt = toSqliteDatetime(new Date(Date.now() + 5 * 60 * 1000))
    const dlqId = insertDeadLetter({
        to,
        subject: safeSubject,
        html,
        text: plainText,
        context: { ...(context ?? {}), stream, idempotencyKey: key },
        storeBody: deadLetter !== 'rebuild',
        attempts: INITIAL_ATTEMPTS,
        lastError: lastResult?.error ?? 'unknown',
        nextRetryAt,
    })

    logger.error(
        { to, subject: safeSubject, attempts: INITIAL_ATTEMPTS, dlqId, error: lastResult?.error },
        '[email] giving up after initial retries — inserted into dead-letter queue'
    )

    return {
        ok: false,
        error: lastResult?.error ?? 'send failed',
        ...(dlqId != null ? { dlqId } : {}),
    }
}

/**
 * Whether email is currently configured to actually deliver.
 * Returns false when provider is 'console' — caller can fall back to
 * on-screen reveal of the license key in that case.
 *
 * @returns {boolean}
 */
export function isEmailDeliveryConfigured() {
    return process.env.EMAIL_PROVIDER === 'resend'
}
