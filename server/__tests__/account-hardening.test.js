// @vitest-environment node
// SPDX-License-Identifier: Apache-2.0
/**
 * Credentials and sessions: who may change them, where they may be sent, and
 * when they end. Real routes, real schema and the real SQLite session store.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createServer } from 'node:http';
import { createHmac } from 'node:crypto';
import { promisify } from 'node:util';
import express from 'express';
import session from 'express-session';
import request from 'supertest';
import { makeIntegrationDb } from './helpers/integration-db.js';

process.env.SESSION_SECRET ||= 'test-session-secret-0123456789abcdef';
process.env.ALLOW_MOCK_AUTH = 'true';

const { initDB } = await vi.importActual('../db.js');
const testDb = makeIntegrationDb(initDB);
vi.mock('../db.js', async (io) => ({ ...(await io()), default: testDb }));
vi.mock('../lib/logger.js', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const { createSQLiteStore } = await import('../lib/session-store.js');
const { withSessionTombstones } = await import('../lib/session-tombstones.js');
const { destroyUserSessions } = await import('../lib/user-sessions.js');
const { getDecryptedConfig, setUserAIConfig } = await import('../lib/user-ai-config.js');
const { openIngestSecret } = await import('../lib/webhook-ingest-secret.js');
const { OpenAIProvider } = await import('../lib/providers/openai.js');
const { requireAuth } = await import('../middleware/auth.js');
const { hashKey } = await import('../middleware/api-key-auth.js');
const { requireAdmin } = await import('../middleware/require-admin.js');
const { githubEventsWebhookHandler } = await import('../routes/github-events-webhook.js');
const routers = {
    '/api/user/ai-config': (await import('../routes/user-ai-config.js')).default,
    '/api/v1/user/data': (await import('../routes/user-data.js')).default,
    '/api/v1/webhooks/github': (await import('../routes/webhook-ingest-token.js')).default,
    '/api/v1/teams': (await import('../routes/teams.js')).default,
    '/api/auth': (await import('../routes/auth.js')).default,
    '/api/license': (await import('../routes/license.js')).default,
    '/api': (await import('../routes/azure.js')).default,
};

const store = withSessionTombstones(new (createSQLiteStore(session))(testDb, { cleanupInterval: 1e9 }));
store.stopCleanup();

const app = express();
app.use(express.json());
app.use(session({ store, secret: 's', resave: false, saveUninitialized: false }));
app.use((req, _res, next) => { req.log = { info() {}, warn() {}, error() {} }; next(); });
app.get('/test/login/:id', (req, res) => {
    Object.assign(req.session, { userId: Number(req.params.id), userLogin: 'x', accessToken: 'tok', createdAt: Date.now() });
    res.json({ ok: true });
});
app.get('/test/me', (req, res) => res.json({ userId: req.session.userId ?? null, azure: !!req.session.azureToken }));
app.get('/test/admin', requireAuth, requireAdmin, (_req, res) => res.json({ ok: true }));
for (const [path, router] of Object.entries(routers)) app.use(path, router);

async function signIn(id) {
    const agent = request.agent(app);
    await agent.get(`/test/login/${id}`);
    return agent;
}
const me = async (agent) => (await agent.get('/test/me')).body.userId;

function apiKey(userId, scopes) {
    const key = `grm_live_${userId}_${scopes.join('-')}`;
    testDb.prepare('INSERT INTO api_keys (id, user_id, name, key_hash, key_prefix, scopes) VALUES (?, ?, ?, ?, ?, ?)')
        .run(key, userId, 'k', hashKey(key), 'grm_live_', JSON.stringify(scopes));
    return { Authorization: `Bearer ${key}` };
}

beforeEach(() => {
    for (const t of ['sessions', 'api_keys', 'user_ai_config', 'webhook_ingest_tokens', 'team_members', 'teams', 'users']) {
        testDb.prepare(`DELETE FROM ${t}`).run();
    }
    for (const [id, name] of [[1, 'owner'], [2, 'member'], [3, 'other']]) {
        testDb.prepare('INSERT INTO users (id, username) VALUES (?, ?)').run(id, name);
    }
});
afterEach(() => { vi.unstubAllGlobals(); });

describe('an API key cannot change where credentials go', () => {
    it.each([
        ['post', '/api/user/ai-config', { completionProvider: 'openai', completionModel: 'gpt-4o' }],
        ['delete', '/api/user/ai-config', {}],
        ['post', '/api/v1/webhooks/github/ingest-token', {}],
    ])('%s %s needs the signed-in app', async (method, path, body) => {
        const res = await request(app)[method](path).set(apiKey(1, ['admin'])).send(body);
        expect(res.status).toBe(403);
        expect(res.body.code).toBe('SESSION_REQUIRED');
    });

    it('answers an API key request without creating a session or a cookie', async () => {
        const res = await request(app).get('/api/user/ai-config').set(apiKey(1, ['read']));
        expect(res.status).toBe(200);
        expect(res.headers['set-cookie']).toBeUndefined();
        expect(testDb.prepare('SELECT COUNT(*) AS n FROM sessions').get().n).toBe(0);
    });

    it('leaves the cookie session as it was when both are sent', async () => {
        const agent = await signIn(1);
        const before = testDb.prepare('SELECT data FROM sessions').all();
        expect((await agent.get('/api/user/ai-config').set(apiKey(1, ['read']))).status).toBe(200);
        expect(testDb.prepare('SELECT data FROM sessions').all()).toEqual(before);
        expect(await me(agent)).toBe(1);
    });

    it('an operator key without the admin scope is not an operator', async () => {
        testDb.prepare('UPDATE users SET is_admin = 1 WHERE id = 1').run();
        expect((await request(app).get('/test/admin').set(apiKey(1, ['read']))).status).toBe(403);
        expect((await request(app).get('/test/admin').set(apiKey(1, ['admin']))).status).toBe(200);
        expect((await (await signIn(1)).get('/test/admin')).status).toBe(200);

        const canEdit = async (scopes) => (await request(app).get('/api/azure/host-allowlist').set(apiKey(1, scopes))).body.canEdit;
        expect(await canEdit(['read', 'write'])).toBe(false);
        expect(await canEdit(['read', 'admin'])).toBe(true);
    });

    it('an API key cannot turn its owner into the first operator', async () => {
        testDb.prepare('DELETE FROM users WHERE id > 1').run();
        const install = (from) => from.post('/api/license/install').send({ key: 'not-a-licence' });
        expect((await install(request(app)).set(apiKey(1, ['admin']))).status).toBe(403);
        // The signed-in owner gets past the gate, to the check of the key itself.
        expect((await install(await signIn(1))).status).not.toBe(403);
    });
});

describe('a saved AI key stays with the server it was entered for', () => {
    beforeEach(() => {
        setUserAIConfig(1, {
            completionProvider: 'local', completionModel: 'm',
            completionCredentials: { apiKey: 'saved-key', endpointUrl: 'https://one.example/v1' },
            embeddingProvider: 'openai', embeddingCredentials: { apiKey: 'emb-key' },
        });
    });
    const save = async (body) => {
        const res = await (await signIn(1)).post('/api/user/ai-config').send(body);
        expect(res.status, JSON.stringify(res.body)).toBe(204);
        return getDecryptedConfig(1);
    };

    it('drops it when the endpoint changes without a new key', async () => {
        const config = await save({ completionProvider: 'local', completionEndpointUrl: 'https://two.example/v1' });
        expect(config.completionCredentials).toEqual({ endpointUrl: 'https://two.example/v1' });
        expect(config.embeddingCredentials).toEqual({ apiKey: 'emb-key' });
    });

    it('drops it when the provider changes without a new key', async () => {
        expect((await save({ completionProvider: 'openai', completionModel: 'gpt-4o' })).completionCredentials).toBeNull();
        expect((await save({ embeddingProvider: 'local' })).embeddingCredentials).toBeNull();
    });

    it('keeps it when only the model changes, or the endpoint is sent again', async () => {
        const kept = { apiKey: 'saved-key', endpointUrl: 'https://one.example/v1' };
        expect((await save({ completionProvider: 'local', completionModel: 'n' })).completionCredentials).toEqual(kept);
        expect((await save({ completionEndpointUrl: 'https://one.example/v1' })).completionCredentials).toEqual(kept);
    });

    it('stores a new key that comes with the change', async () => {
        const config = await save({ completionEndpointUrl: 'https://two.example/v1', completionApiKey: 'new' });
        expect(config.completionCredentials).toEqual({ apiKey: 'new', endpointUrl: 'https://two.example/v1' });
    });

    it('does not follow a redirect from the endpoint', async () => {
        const seen = [];
        const server = createServer((req, res) => {
            seen.push(req.url);
            if (req.url.startsWith('/v1')) return res.writeHead(307, { Location: '/internal' }).end();
            res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"choices":[{"message":{"content":"x"}}]}');
        });
        await new Promise((r) => server.listen(0, '127.0.0.1', r));
        try {
            const provider = new OpenAIProvider({ apiKey: 'k', completionModel: 'm' });
            provider._baseURL = `http://127.0.0.1:${server.address().port}/v1`;
            await expect(provider._post('/chat/completions', {})).rejects.toThrow();
            await expect(provider._postStream('/chat/completions', {})).rejects.toThrow();
            expect(seen).toEqual(['/v1/chat/completions', '/v1/chat/completions']);
        } finally {
            server.close();
        }
    });
});

describe('erasing an account', () => {
    const erase = (agent) => agent.delete('/api/v1/user/data').send({ confirmString: 'ERASE MY DATA' });

    it('signs the user out everywhere and nobody else', async () => {
        const [here, elsewhere, stranger] = await Promise.all([signIn(1), signIn(1), signIn(3)]);
        expect((await erase(here)).status).toBe(200);
        expect(await me(here)).toBeNull();
        expect(await me(elsewhere)).toBeNull();
        expect(await me(stranger)).toBe(3);
        expect(testDb.prepare('SELECT COUNT(*) AS n FROM sessions').get().n).toBe(1);
    });

    it('can be done again after signing back in', async () => {
        const agent = request.agent(app);
        for (let i = 0; i < 2; i++) {
            expect((await agent.post('/api/auth/mock')).status).toBe(200);
            expect(testDb.prepare('SELECT deleted_at FROM users WHERE id = 999999').get().deleted_at).toBeNull();
            expect((await erase(agent)).status).toBe(200);
        }
    });

    it('clears the tombstone on the GitHub sign-in too', async () => {
        testDb.prepare("UPDATE users SET deleted_at = '2026-01-01', username = 'deleted-user' WHERE id = 1").run();
        process.env.GITHUB_CLIENT_ID = 'id';
        process.env.GITHUB_CLIENT_SECRET = 'secret';
        const agent = request.agent(app);
        const state = new URL((await agent.get('/api/auth/login')).headers.location).searchParams.get('state');
        vi.stubGlobal('fetch', vi.fn(async (url) => new Response(JSON.stringify(
            String(url).includes('access_token') ? { access_token: 't' } : { id: 1, login: 'owner', avatar_url: 'a' },
        ), { headers: { 'x-oauth-scopes': 'repo' } })));
        await agent.get(`/api/auth/callback?code=c&state=${state}`);
        expect(testDb.prepare('SELECT username, deleted_at FROM users WHERE id = 1').get()).toEqual({ username: 'owner', deleted_at: null });
    });

    it('ends sessions of a store that only offers all()', async () => {
        const memory = new session.MemoryStore();
        const set = promisify(memory.set.bind(memory));
        await set('a', { userId: 1, cookie: {} });
        await set('b', { userId: 3, cookie: {} });
        expect(await destroyUserSessions(memory, 1)).toBe(1);
        expect(Object.keys(memory.sessions)).toEqual(['b']);
    });
});

describe('connecting Azure DevOps by OAuth', () => {
    beforeEach(() => Object.assign(process.env, { AZURE_CLIENT_ID: 'c', AZURE_CLIENT_SECRET: 's', AZURE_TENANT_ID: 't' }));

    async function connect(agent, tokenResponse) {
        const state = new URL((await agent.get('/api/azure/oauth/start')).headers.location).searchParams.get('state');
        vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(tokenResponse))));
        return agent.get(`/api/azure/oauth/callback?code=c&state=${state}`);
    }

    it('keeps the user signed in', async () => {
        const agent = await signIn(1);
        expect((await connect(agent, { access_token: 'az' })).text).toContain('Authentication complete');
        expect((await agent.get('/test/me')).body).toEqual({ userId: 1, azure: true });
        expect((await agent.get('/api/azure/oauth/token')).body).toEqual({ ready: true, error: false });
    });

    it('says so when Azure returns no token', async () => {
        const agent = await signIn(1);
        expect((await connect(agent, { error: 'invalid_grant' })).text).toContain('Authentication failed');
        expect((await agent.get('/api/azure/oauth/token')).body).toEqual({ ready: false, error: true });
    });
});

describe('the personal webhook secret', () => {
    const stored = () => testDb.prepare('SELECT id, user_id, secret FROM webhook_ingest_tokens').get();

    async function deliver(tokenId, secret) {
        const body = Buffer.from('{}');
        const res = { statusCode: 200, status(c) { this.statusCode = c; return this; }, json() { return this; } };
        await githubEventsWebhookHandler({
            params: { tokenId }, body,
            headers: {
                'x-hub-signature-256': 'sha256=' + createHmac('sha256', secret).update(body).digest('hex'),
                'x-github-event': 'ping', 'x-github-delivery': 'd',
            },
        }, res);
        return res.statusCode;
    }

    it('is stored encrypted and still verifies deliveries', async () => {
        const { body } = await (await signIn(1)).post('/api/v1/webhooks/github/ingest-token');
        expect(stored().secret).not.toContain(body.secret);
        expect(await deliver(stored().id, body.secret)).toBe(200);
        expect(await deliver(stored().id, stored().secret)).toBe(401);
    });

    it('encrypts a secret saved in plain text on its next delivery', async () => {
        testDb.prepare("INSERT INTO webhook_ingest_tokens (id, user_id, secret) VALUES ('t', 1, 'abc123')").run();
        expect(await deliver('t', 'abc123')).toBe(200);
        expect(stored().secret).toMatch(/^v2:/);
        expect(await deliver('t', 'abc123')).toBe(200);
    });

    it('refuses every signature when it cannot be decrypted', async () => {
        testDb.prepare("INSERT INTO webhook_ingest_tokens (id, user_id, secret) VALUES ('t', 1, ?)").run('v2:' + '00'.repeat(90));
        expect(openIngestSecret(stored())).toBeNull();
        expect(await deliver('t', '')).toBe(401);
    });
});

describe('DELETE /teams/:id/members/:userId', () => {
    beforeEach(() => {
        testDb.prepare("INSERT INTO teams (id, name, owner_id) VALUES (10, 'Core', 1)").run();
        for (const [id, role] of [[1, 'owner'], [2, 'member'], [3, 'member']]) {
            testDb.prepare('INSERT INTO team_members (team_id, user_id, role) VALUES (10, ?, ?)').run(id, role);
        }
    });
    const remove = async (as, target) => (await (await signIn(as)).delete(`/api/v1/teams/10/members/${target}`)).status;

    it('lets a member leave, but not remove others', async () => {
        expect(await remove(2, 3)).toBe(403);
        expect(await remove(2, 2)).toBe(200);
        expect(testDb.prepare('SELECT user_id FROM team_members ORDER BY user_id').all().map((r) => r.user_id)).toEqual([1, 3]);
    });

    it('does not let the owner leave their own team', async () => {
        expect(await remove(1, 1)).toBe(403);
    });
});
