import { describe, it, expect, afterEach } from 'vitest';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { simpleGit } from 'simple-git';
import { GIT_UNTRUSTED_REMOTE_CONFIG } from '../lib/url-validator.js';

function hasGit() {
    try { execFileSync('git', ['--version'], { stdio: 'ignore' }); return true; } catch { return false; }
}

function listen(handler) {
    return new Promise((resolve) => {
        const server = http.createServer(handler);
        server.listen(0, '127.0.0.1', () => resolve(server));
    });
}

/*
 * The source URL is checked before git runs, but git follows a redirect on
 * its first request: a public host could answer 302 and send the fetch to a
 * private address the check never saw.
 */
describe.skipIf(!hasGit())('git fetches from a user URL without following redirects', () => {
    const servers = [];
    afterEach(() => { for (const s of servers.splice(0)) s.close(); });

    it('never reaches the address a redirect points at', async () => {
        let internalHits = 0;
        const internal = await listen((_req, res) => { internalHits += 1; res.writeHead(404).end(); });
        const port = internal.address().port;
        const bouncer = await listen((req, res) => {
            res.writeHead(302, { Location: `http://127.0.0.1:${port}${req.url}` }).end();
        });
        servers.push(internal, bouncer);

        const git = simpleGit({ config: [...GIT_UNTRUSTED_REMOTE_CONFIG] });
        await expect(git.listRemote(['--heads', `http://127.0.0.1:${bouncer.address().port}/repo.git`])).rejects.toThrow();
        expect(internalHits).toBe(0);
    });

    it('is the config every git call on a user-supplied URL uses', () => {
        const importService = readFileSync(new URL('../import-service.js', import.meta.url), 'utf8');
        const wikiService = readFileSync(new URL('../wiki-service.js', import.meta.url), 'utf8');
        // validateSourceUrl (ls-remote) and the bare clone.
        expect(importService.match(/config: \[\.\.\.GIT_UNTRUSTED_REMOTE_CONFIG\]/g)).toHaveLength(2);
        // The wiki clone; the push clone targets github.com and is trusted.
        expect(wikiService.match(/config: \[\.\.\.GIT_UNTRUSTED_REMOTE_CONFIG\]/g)).toHaveLength(1);
    });
});
