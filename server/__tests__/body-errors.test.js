import { describe, it, expect } from 'vitest';
import express from 'express';
import request from 'supertest';
import { readFileSync } from 'node:fs';
import { bodyErrorHandler } from '../middleware/body-errors.js';

function app() {
    const a = express();
    a.use(express.json({ limit: '10b' }));
    a.post('/x', (req, res) => res.json({ ok: true }));
    a.get('/boom', () => { throw new Error('boom'); });
    a.use(bodyErrorHandler);
    a.use((err, _req, res, _next) => res.status(500).json({ error: 'fallthrough', code: 'SERVER_ERROR' }));
    return a;
}

describe('bodyErrorHandler', () => {
    it('answers malformed JSON as a client validation error', async () => {
        const res = await request(app()).post('/x').set('Content-Type', 'application/json').send('{"a":');
        expect(res.status).toBe(400);
        expect(res.body).toMatchObject({ code: 'VALIDATION_ERROR', error: 'The request body is not valid JSON.' });
    });

    it('keeps the 413 for a body over the limit', async () => {
        const res = await request(app()).post('/x').set('Content-Type', 'application/json').send('{"a":"0123456789"}');
        expect(res.status).toBe(413);
        expect(res.body.code).toBe('VALIDATION_ERROR');
    });

    it('passes every other error on to the global handler', async () => {
        const res = await request(app()).get('/boom');
        expect(res.status).toBe(500);
        expect(res.body.error).toBe('fallthrough');
    });

    it('runs before Sentry, so a client mistake is never reported as a fault', () => {
        const src = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
        const mine = src.indexOf('app.use(bodyErrorHandler)');
        expect(mine).toBeGreaterThan(-1);
        expect(src.indexOf('app.use(getSentryErrorHandler())')).toBeGreaterThan(mine);
    });
});
