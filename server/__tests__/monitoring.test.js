// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { scrubEvent, browserDsn, sentryTunnelHandler, reportException, reportCheckIn } from '../lib/monitoring.js';
import { renderShell } from '../lib/spa-shell.js';

const DSN = 'https://abc123@o42.ingest.de.sentry.io/4507';

function mockRes() {
    const res = { statusCode: 200, body: undefined, ended: false };
    res.status = (c) => { res.statusCode = c; return res; };
    res.json = (b) => { res.body = b; return res; };
    res.end = () => { res.ended = true; return res; };
    return res;
}

const envelope = (dsn) => Buffer.from(`${JSON.stringify({ dsn, sent_at: '2026-09-11T00:00:00Z' })}\n{"type":"event"}\n{}`);

describe('scrubEvent', () => {
    it('removes credentials, cookies and bodies before an event leaves the server', () => {
        const event = scrubEvent({
            request: {
                url: 'https://grm.example/api/auth/callback?code=secret-code&state=xyz&page=2',
                query_string: 'code=secret-code&page=2',
                cookies: { sid: 'session' },
                data: { token: 'ghp_x' },
                headers: { Authorization: 'Bearer grm_live_x', Cookie: 'sid=1', 'X-CSRF-Token': 't', 'User-Agent': 'ua' },
            },
            breadcrumbs: [{ data: { url: '/x?access_token=abc' } }],
        });
        expect(event.request.url).toBe('https://grm.example/api/auth/callback?code=[Filtered]&state=[Filtered]&page=2');
        expect(event.request.query_string).toBe('code=[Filtered]&page=2');
        expect(event.request.cookies).toBeUndefined();
        expect(event.request.data).toBeUndefined();
        expect(event.request.headers.Authorization).toBe('[Filtered]');
        expect(event.request.headers.Cookie).toBe('[Filtered]');
        expect(event.request.headers['X-CSRF-Token']).toBe('[Filtered]');
        expect(event.request.headers['User-Agent']).toBe('ua');
        expect(event.breadcrumbs[0].data.url).toBe('/x?access_token=[Filtered]');
    });

    it('redacts e-mail addresses quoted in exception and event messages', () => {
        const event = scrubEvent({
            message: 'send to ana.silva+pro@example.pt failed',
            exception: { values: [{ type: 'Error', value: 'Resend 422: invalid recipient bob@mail.example.com' }] },
        });
        expect(event.message).toBe('send to [email] failed');
        expect(event.exception.values[0].value).toBe('Resend 422: invalid recipient [email]');
        expect(JSON.stringify(event)).not.toMatch(/@/);
    });

    it('redacts addresses anywhere in the event, in any shape, but keeps the release', () => {
        const event = scrubEvent({
            release: 'github-repo-manager@4.28.10',
            message: { formatted: 'to joão.ção@exemplo.pt' },
            extra: { to: 'a@b.c', nested: [{ host: 'user@10.0.0.5' }] },
            tags: { who: 'ops@localhost' },
            breadcrumbs: [{ message: 'mail for zé@x.pt', data: { note: 'cc x@y.io' } }],
            contexts: { mail: { rcpt: 'Bob <bob@mail.example.com>' } },
        });
        const { release, ...rest } = event;
        expect(release).toBe('github-repo-manager@4.28.10');
        expect(JSON.stringify(rest)).not.toMatch(/@/);
        expect(event.contexts.mail.rcpt).toBe('Bob <[email]>');
        expect(event.extra.nested[0].host).toBe('[email]');
    });

    it('scrubs frame vars and keys but keeps code locations with an "@"', () => {
        const event = scrubEvent({
            extra: { byRecipient: { 'ana@example.pt': 3 } },
            exception: { values: [{ value: 'x', stacktrace: { frames: [{
                filename: '/app/node_modules/.pnpm/stripe@17.0.0/lib/x.js',
                module: 'stripe@17.0.0',
                vars: { to: 'ana@example.pt' },
                context_line: 'send("ana@example.pt")',
            }] } }] },
        });
        const frame = event.exception.values[0].stacktrace.frames[0];
        expect(frame.filename).toBe('/app/node_modules/.pnpm/stripe@17.0.0/lib/x.js');
        expect(frame.module).toBe('stripe@17.0.0');
        expect(frame.vars.to).toBe('[email]');
        expect(frame.context_line).toBe('send("[email]")');
        expect(event.extra.byRecipient).toEqual({ '[email]': 3 });
    });

    it('scrubs an address hidden in a code-location field', () => {
        const event = scrubEvent({ exception: { values: [{ stacktrace: { frames: [{
            filename: '/home/ana@example.pt/app/x.js',
            module: 'ops@localhost',
        }] } }] } });
        const frame = event.exception.values[0].stacktrace.frames[0];
        expect(frame.filename).toBe('/home/[email]/app/x.js');
        expect(frame.module).toBe('[email]');
    });

    it('never lets a version exempt an address in the same path', () => {
        const event = scrubEvent({ message: '.pnpm/pkg@1.2.3/alice@example.pt and C:\\pkg@1.2.3\\bob@example.pt' });
        expect(event.message).toBe('.pnpm/pkg@1.2.3/[email] and C:\\pkg@1.2.3\\[email]');
    });

    it('never lets a version suffix carry an address after it', () => {
        const event = scrubEvent({ message: 'pkg@1.2.3+bob@example.pt and pkg@1.2.3-rc.1' });
        expect(event.message).not.toContain('bob');
        expect(event.message).not.toContain('pkg@1.2.3+');
        expect(event.message).toContain('pkg@1.2.3-rc.1');
    });
});

describe('browser DSN and tunnel', () => {
    const saved = process.env.SENTRY_BROWSER_DSN;
    beforeEach(() => { process.env.SENTRY_BROWSER_DSN = DSN; });
    afterEach(() => {
        if (saved === undefined) delete process.env.SENTRY_BROWSER_DSN; else process.env.SENTRY_BROWSER_DSN = saved;
        vi.unstubAllGlobals();
    });

    it('parses host and project from SENTRY_BROWSER_DSN and rejects malformed values', () => {
        expect(browserDsn()).toEqual({ dsn: DSN, host: 'o42.ingest.de.sentry.io', projectId: '4507' });
        process.env.SENTRY_BROWSER_DSN = 'https://o42.ingest.sentry.io/4507';
        expect(browserDsn()).toBeNull();
        process.env.SENTRY_BROWSER_DSN = 'not a dsn';
        expect(browserDsn()).toBeNull();
    });

    it('forwards an envelope for the configured project to its envelope endpoint', async () => {
        const fetchMock = vi.fn().mockResolvedValue({ status: 200 });
        vi.stubGlobal('fetch', fetchMock);
        const res = mockRes();
        await sentryTunnelHandler({ body: envelope(DSN) }, res);
        expect(res.statusCode).toBe(200);
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(fetchMock.mock.calls[0][0]).toBe('https://o42.ingest.de.sentry.io/api/4507/envelope/');
    });

    it('refuses to relay envelopes for any other host or project', async () => {
        const fetchMock = vi.fn();
        vi.stubGlobal('fetch', fetchMock);
        for (const other of ['https://abc@evil.example/4507', 'https://abc123@o42.ingest.de.sentry.io/9999']) {
            const res = mockRes();
            await sentryTunnelHandler({ body: envelope(other) }, res);
            expect(res.statusCode).toBe(400);
        }
        const res = mockRes();
        await sentryTunnelHandler({ body: Buffer.from('not json\n{}') }, res);
        expect(res.statusCode).toBe(400);
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it('is a 404 when the deployment has no browser DSN', async () => {
        delete process.env.SENTRY_BROWSER_DSN;
        const res = mockRes();
        await sentryTunnelHandler({ body: envelope(DSN) }, res);
        expect(res.statusCode).toBe(404);
    });

    it('delivers the DSN to the page as an escaped meta tag, and nothing when unset', () => {
        const withDsn = renderShell('<head></head>', { origin: 'https://x', version: '1', sentryDsn: DSN });
        expect(withDsn).toContain(`<meta name="grm-sentry-dsn" content="${DSN}">`);
        const hostile = renderShell('<head></head>', { origin: 'https://x', version: '1', sentryDsn: '"><script>x</script>' });
        expect(hostile).not.toContain('<script>x');
        expect(renderShell('<head></head>', { origin: 'https://x', version: '1' })).not.toContain('grm-sentry-dsn');
    });
});

describe('reportException', () => {
    it('is a no-op without Sentry and never throws on odd input', () => {
        expect(() => reportException(null)).not.toThrow();
        expect(() => reportException(Object.assign(new Error('x'), { status: 404 }))).not.toThrow();
        expect(() => reportException(new Error('boom'), { extra: { a: 1 } })).not.toThrow();
    });
});

describe('reportCheckIn', () => {
    it('is a no-op without Sentry', () => {
        expect(reportCheckIn('daily-maintenance', 'ok')).toBeUndefined();
    });
});
