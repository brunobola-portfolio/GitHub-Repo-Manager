import { describe, it, expect } from 'vitest';
import express from 'express';
import request from 'supertest';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import { readFileSync } from 'node:fs';
import { stripPort, stripForwardedPort } from '../middleware/strip-forwarded-port.js';

describe('stripPort', () => {
    it.each([
        ['203.0.113.5:54321', '203.0.113.5'],
        ['203.0.113.5', '203.0.113.5'],
        ['[2001:db8::1]:443', '2001:db8::1'],
        ['[2001:db8::1]', '2001:db8::1'],
        // A bare IPv6 address has colons too; it must come through whole.
        ['2001:db8::1', '2001:db8::1'],
        ['::ffff:203.0.113.5', '::ffff:203.0.113.5'],
        [' 198.51.100.7:80 ', '198.51.100.7'],
    ])('%s → %s', (input, expected) => {
        expect(stripPort(input)).toBe(expected);
    });
});

/** The production setup: one trusted proxy (IIS ARR) in front of Express. */
function appBehindArr() {
    const app = express();
    app.set('trust proxy', 1);
    app.use(stripForwardedPort);
    app.use(rateLimit({
        windowMs: 60_000,
        limit: 2,
        standardHeaders: false,
        legacyHeaders: false,
        validate: false,
        keyGenerator: (req) => ipKeyGenerator(req.ip),
    }));
    app.get('/ip', (req, res) => res.json({ ip: req.ip }));
    return app;
}

describe('stripForwardedPort behind ARR', () => {
    it('gives req.ip without the port ARR appends', async () => {
        const res = await request(appBehindArr()).get('/ip').set('X-Forwarded-For', '203.0.113.5:54321');
        expect(res.body.ip).toBe('203.0.113.5');
    });

    it('counts one client across connections with different source ports', async () => {
        const app = appBehindArr();
        const statuses = [];
        for (const port of [50001, 50002, 50003]) {
            const res = await request(app).get('/ip').set('X-Forwarded-For', `203.0.113.5:${port}`);
            statuses.push(res.status);
        }
        expect(statuses).toEqual([200, 200, 429]);
    });

    it('leaves the client hop chain intact', async () => {
        const res = await request(appBehindArr())
            .get('/ip')
            .set('X-Forwarded-For', '198.51.100.9, [2001:db8::7]:61000');
        expect(res.body.ip).toBe('2001:db8::7');
    });
});

describe('the server mounts it before anything reads req.ip', () => {
    const src = readFileSync(new URL('../index.js', import.meta.url), 'utf8');

    it('is the first app.use', () => {
        const first = src.indexOf('app.use(');
        expect(src.slice(first, first + 'app.use(stripForwardedPort)'.length)).toBe('app.use(stripForwardedPort)');
    });

    it('rate-limit keys are built from the IP string, never the request object', () => {
        for (const file of ['../routes/work-board-actions.js', '../routes/work-board-ai.js']) {
            const route = readFileSync(new URL(file, import.meta.url), 'utf8');
            expect(route).not.toMatch(/ipKeyGenerator\(req\)/);
        }
    });
});
