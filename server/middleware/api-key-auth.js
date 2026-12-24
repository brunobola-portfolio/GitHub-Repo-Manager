import { createHmac, randomBytes, randomUUID } from 'crypto';
import db from '../db.js';
import logger from '../lib/logger.js';
import { sendError } from '../lib/response-shapes.js';

/**
 * HMAC-SHA-256 with a server-side secret for defense-in-depth.
 * Even if the DB is leaked, an attacker still needs the secret to forge hashes.
 * The raw key has 256 bits of entropy (randomBytes(32)), making brute-force
 * infeasible regardless of hash speed — HMAC adds protection against DB-only leaks.
 *
 * In production, API_KEY_SECRET MUST be set; we fail fast otherwise so a missing
 * env var can't fall back to a known default that lets attackers forge HMACs.
 * In dev/test we generate an ephemeral per-process secret (existing API keys
 * become invalid on restart, which is the right dev UX).
 */
// Dev-only ephemeral secret, generated lazily and stored on process.env so
// repeated calls within the same Node process agree on the hash. Wiped on
// process restart, so dev API keys become invalid (the right dev UX).
let warnedAboutMissingSecret = false;
function getHmacSecret() {
    const fromEnv = process.env.API_KEY_SECRET;
    if (fromEnv) return fromEnv;
    if (process.env.NODE_ENV === 'production') {
        throw new Error('API_KEY_SECRET must be set in production');
    }
    const ephemeral = randomBytes(32).toString('hex');
    process.env.API_KEY_SECRET = ephemeral;
    if (!warnedAboutMissingSecret) {
        warnedAboutMissingSecret = true;
        logger.warn('API_KEY_SECRET not set; generated ephemeral dev secret (existing API keys will be invalid)');
    }
    return ephemeral;
}

export function hashKey(key) {
    return createHmac('sha256', getHmacSecret()).update(key).digest('hex');
}

export function generateApiKey() {
    const id = randomUUID();
    const raw = randomBytes(32).toString('base64url');
    const key = `grm_live_${raw}`;
    const prefix = key.slice(0, 16);
    const keyHash = hashKey(key);
    return { id, key, prefix, keyHash };
}

function getClientIp(req) {
    // Use req.ip which respects Express's 'trust proxy' setting.
    // In production, Express strips spoofed x-forwarded-for headers.
    return req.ip || req.socket?.remoteAddress || 'unknown';
}

// Exact paths of the AI generation routes gated by requireScope('ai') at the
// route level (server/routes/ai/{core,dev-toolkit,indexing,migration}.js) —
// the write-scope gate's `ai`-scope carve-out below only applies to these.
//
// This is deliberately an EXACT allowlist, not a blanket "/api/ai/" prefix
// match: other endpoints also live under /api/ai/* (deep-review,
// prompt-studio, pr-commands, pr-chat) but are NOT gated by
// requireScope('ai') — they stay behind requireTier('pro') only, same as any
// other mutating endpoint. A prefix match would silently let an ai-only key
// mutate those too (e.g. publish a deep-review comment, run a PR slash
// command), which is well beyond what the `ai` scope is meant to grant.
//
// Exported for the parity test in
// server/__tests__/ai-key-scope-enforcement.test.js, which walks the AI
// router's layer stack and asserts this list and the requireScope('ai')
// mounts can never drift apart (in EITHER direction). Frozen because it is
// exported authorization state — an importer mutating it (push/splice) would
// silently widen or narrow the carve-out.
export const AI_GENERATION_ROUTE_PATHS = Object.freeze([
    '/ai/chat',
    '/ai/attention-narrative',
    '/ai/translate-search',
    '/ai/suggest',
    '/ai/readme',
    '/ai/readme/enhance',
    '/ai/readme-studio/improve',
    '/ai/readme-studio/improve/deterministic',
    '/ai/quality-report',
    '/ai/review-summary',
    '/ai/generate-commit',
    '/ai/generate-pr',
    '/ai/refine',
    '/ai/analyze-context',
    '/ai/chat-refine',
    '/ai/index',
    '/ai/batch-index',
    '/ai/issue-to-plan',
    '/ai/migration-risk',
    '/ai/migration-size-strategy',
    '/ai/migration-description',
    '/ai/generate-diagram',
    '/ai/generate-diagram/deterministic',
    '/ai/generate-image',
]);
// The AI router is mounted at both /api/ai/* (legacy alias) and /api/v1/ai/*
// (see index.js), so both variants of each path are recognized.
const AI_GENERATION_ROUTES = new Set(
    AI_GENERATION_ROUTE_PATHS.flatMap((p) => [`/api${p}`, `/api/v1${p}`])
);

// Generation routes with path parameters. Unlike the exact list above these
// carry their METHOD: a parameterised path can match a sibling route of the
// same shape (POST /ai/deep-review/:owner/:repo/:pr has the same three
// segments as PATCH /ai/deep-review/:draftId/comments/:idx), and the carve-out
// must never hand an ai-only key a write that is not a generation.
export const AI_GENERATION_ROUTE_PATTERNS = Object.freeze([
    { method: 'POST', path: '/ai/deep-review/:owner/:repo/:pr' },
    { method: 'POST', path: '/ai/pr-chat/:owner/:repo/:pr' },
    { method: 'POST', path: '/ai/pr-commands/:owner/:repo/:pr/:command' },
    { method: 'POST', path: '/ai/prompt-studio/presets/:id/test' },
]);
const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const AI_GENERATION_MATCHERS = AI_GENERATION_ROUTE_PATTERNS.map(({ method, path }) => {
    const body = path.split('/').map((seg) => (seg.startsWith(':') ? '[^/]+' : escapeRegExp(seg))).join('/');
    return { method, re: new RegExp(`^/api(?:/v1)?${body}$`) };
});

// req.originalUrl is used (never req.path) because this function runs deep
// inside nested routers (via requireAuth called at the individual-route
// level) where req.path/req.url have already been rebased relative to the
// mount point — req.originalUrl is the one thing Express never rewrites.
function isAiRoute(req) {
    const url = req.originalUrl || '';
    const path = url.split('?')[0];
    if (AI_GENERATION_ROUTES.has(path)) return true;
    return AI_GENERATION_MATCHERS.some((m) => m.method === req.method && m.re.test(path));
}

// Note: API key authentication does not set req.session.accessToken.
// GitHub proxy endpoints (repos, orgs, etc.) require OAuth session auth.
// API keys are only valid for local-DB endpoints (audit, usage, teams, etc.)
/**
 * Resolve the owner of a `Bearer grm_live_*` key once per request, before any
 * route runs. The tier and rate-limit middleware execute ahead of the
 * route-level apiKeyAuth, so they used to see a bearer request as anonymous:
 * every key was billed at the Free tier, and a RANDOM token was enough to skip
 * the per-IP ceiling and get a fresh bucket per request. Returns the user id
 * for a live key, or null for no/invalid/revoked/expired key. Memoised on req.
 */
export function resolveBearerKeyOwner(req) {
    if (req._bearerKeyOwner !== undefined) return req._bearerKeyOwner;
    let owner = null;
    const authHeader = req.headers?.authorization;
    if (typeof authHeader === 'string' && authHeader.startsWith('Bearer grm_live_')) {
        try {
            const row = db.prepare(
                'SELECT user_id, expires_at, revoked_at FROM api_keys WHERE key_hash = ?'
            ).get(hashKey(authHeader.slice(7)));
            if (row && !row.revoked_at && !(row.expires_at && new Date(row.expires_at) < new Date())) {
                owner = row.user_id;
            }
        } catch (err) {
            logger.warn({ err }, 'API key owner lookup failed; treating the request as anonymous');
        }
    }
    req._bearerKeyOwner = owner;
    return owner;
}

/**
 * Routes that manage credentials or erase the account answer only to the
 * signed-in browser session. A `write` key could otherwise mint an `admin`
 * key that outlives its own revocation, or wipe the account through an
 * endpoint that then fails on a session object that is not a real session.
 */
export function requireBrowserSession(req, res, next) {
    if (req.apiKeyId) {
        return sendError(res, 403, 'This action is only available from the signed-in app, not with an API key.', { code: 'SESSION_REQUIRED' });
    }
    next();
}

export function apiKeyAuth(req, res, next) {
    const authHeader = req.headers.authorization;
    if (!authHeader?.startsWith('Bearer grm_live_')) return next();

    const key = authHeader.slice(7); // Remove 'Bearer '
    const keyHash = hashKey(key);

    const row = db.prepare(
        'SELECT id, user_id, scopes, expires_at, revoked_at FROM api_keys WHERE key_hash = ?'
    ).get(keyHash);

    if (!row) {
        logger.warn({ ip: getClientIp(req), prefix: key.slice(0, 16) }, 'API key auth failed: invalid key');
        return res.status(401).json({ error: 'Invalid API key' });
    }
    if (row.revoked_at) {
        logger.warn({ ip: getClientIp(req), keyId: row.id }, 'API key auth failed: revoked key');
        return res.status(401).json({ error: 'API key has been revoked' });
    }
    if (row.expires_at && new Date(row.expires_at) < new Date()) {
        logger.warn({ ip: getClientIp(req), keyId: row.id }, 'API key auth failed: expired key');
        return res.status(401).json({ error: 'API key has expired' });
    }

    // Set user context.
    //
    // NEVER write into a live cookie session. This used to do
    // `req.session.userId = row.user_id` on the real express-session object;
    // with `resave:false` the store persists a session whose contents changed,
    // so ONE GET carrying a read-only key permanently rewrote the browser
    // session's identity. Afterwards, cookie-only requests had no req.apiKeyId,
    // so requireScope's "session has all scopes" waiver applied and the key's
    // scope limits were gone — and revocation could not help, because
    // revocation is only checked here, on requests that carry the key.
    //
    // A request that presents both a cookie session and an API key for
    // DIFFERENT users is not a case worth reconciling: no client does that by
    // accident, and picking a winner is how the escalation happened.
    if (req.session?.userId && req.session.userId !== row.user_id) {
        logger.warn(
            { ip: getClientIp(req), keyId: row.id },
            'API key auth failed: cookie session and API key identify different users',
        );
        return res.status(401).json({ error: 'Cookie session and API key identify different users' });
    }

    // Request-scoped identity. Downstream code reads req.session.userId, so the
    // shape is preserved — but this object is not the session store's, and
    // nothing here outlives the request. API keys never carry an accessToken
    // (see the note above apiKeyAuth), so no GitHub-proxy route is reachable
    // this way and there is nothing else the real session needed to provide.
    req.session = { userId: row.user_id };
    // express-session still runs when the response ends. It calls touch() on
    // whatever req.session is, and without one it throws and the client never
    // gets a response. With no session id it then neither saves nor sets a cookie.
    Object.defineProperty(req.session, 'touch', { value() {} });
    req.sessionID = undefined;
    req.tenantId = row.user_id;
    req.apiKeyId = row.id;
    // If attachTier did not already resolve this key's owner (a mount that
    // skips it, or a direct route test), its answer is about an anonymous
    // request: drop it so requireTier resolves the key owner's tier.
    if (req._bearerKeyOwner !== row.user_id) delete req.userTier;
    req._bearerKeyOwner = row.user_id;
    try {
        req.scopes = JSON.parse(row.scopes);
    } catch {
        req.scopes = [];
    }

    // Central write-scope gate for API keys: any mutating request must carry
    // the `write` (or `admin`) scope. Enforced here — inside the single
    // entry point every API-key request flows through — so a read-scoped key
    // can't mutate ANY route, without annotating each one. Session/cookie
    // users never reach this branch (requireAuth only calls apiKeyAuth for
    // grm_live_ bearers), so the UI is unaffected.
    //
    // Carve-out: an `ai`-scoped key is allowed past THIS generic gate for the
    // AI generation routes (POST /api/ai/* and /api/v1/ai/*) without
    // `write`/`admin`. This does NOT itself grant access — those routes
    // separately require `ai` scope via requireScope('ai'), which is what
    // actually authorizes them (and still 403s a write-only key there,
    // naming the missing `ai` scope). Without this carve-out, an ai-only key
    // would never reach that check at all: it would 403 right here, before
    // any route-level middleware runs. The carve-out is narrowly scoped to
    // AI paths, so an ai-only key still can't mutate anything else.
    const MUTATION = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
    const hasWriteOrAdmin = req.scopes.includes('write') || req.scopes.includes('admin');
    const hasAiScopeForAiRoute = req.scopes.includes('ai') && isAiRoute(req);
    if (MUTATION.has(req.method) && !hasWriteOrAdmin && !hasAiScopeForAiRoute) {
        logger.warn({ ip: getClientIp(req), keyId: row.id, method: req.method }, 'API key auth failed: write scope required');
        return res.status(403).json({ error: 'This API key lacks the required "write" scope', required: 'write' });
    }

    // Update last_used_at with IP and User-Agent (synchronous — better-sqlite3 blocks)
    const ip = getClientIp(req);
    const ua = (req.headers['user-agent'] || '').slice(0, 255);
    db.prepare(
        'UPDATE api_keys SET last_used_at = datetime(\'now\'), last_used_ip = ?, last_used_ua = ? WHERE id = ?'
    ).run(ip, ua, row.id);

    next();
}

export function requireScope(scope) {
    const middleware = (req, res, next) => {
        if (req.session?.userId && !req.apiKeyId) return next(); // Session has all scopes
        if (req.scopes?.includes(scope) || req.scopes?.includes('admin')) return next();
        return res.status(403).json({ error: 'Insufficient permissions', required: scope });
    };
    // Introspection tag (no runtime behavior): the parity test walks the AI
    // router's layer stack and identifies scope-gated routes by this property,
    // keeping AI_GENERATION_ROUTE_PATHS and the requireScope('ai') mounts
    // provably in sync.
    middleware.requiredScope = scope;
    return middleware;
}
