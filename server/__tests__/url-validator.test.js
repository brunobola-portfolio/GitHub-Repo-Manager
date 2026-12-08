// @vitest-environment node
import { describe, it, expect, afterEach } from 'vitest';
import { assertSafeExternalUrl, isInternalUrl, assertSafeAIEndpoint, isPrivateAddress } from '../lib/url-validator.js';

describe('assertSafeExternalUrl', () => {
    describe('accepts', () => {
        it('public https URL', () => {
            expect(() => assertSafeExternalUrl('https://github.com/org/repo')).not.toThrow();
        });

        it('public https URL with .git suffix', () => {
            expect(() => assertSafeExternalUrl('https://github.com/org/repo.git')).not.toThrow();
        });

        it('public https URL with port', () => {
            expect(() => assertSafeExternalUrl('https://gitlab.example.com:8443/a/b')).not.toThrow();
        });

        it('returns a URL instance', () => {
            const u = assertSafeExternalUrl('https://github.com/org/repo');
            expect(u).toBeInstanceOf(URL);
            expect(u.hostname).toBe('github.com');
        });

        it('allows http when allowHttp=true and host is public', () => {
            expect(() => assertSafeExternalUrl('http://example.com/x', { allowHttp: true })).not.toThrow();
        });
    });

    describe('rejects', () => {
        it('http scheme by default', () => {
            expect(() => assertSafeExternalUrl('http://example.com/x')).toThrow(/ssrf_guard/);
        });

        it('file:// scheme', () => {
            expect(() => assertSafeExternalUrl('file:///etc/passwd')).toThrow(/ssrf_guard/);
        });

        it('git:// scheme (not in default allowlist)', () => {
            expect(() => assertSafeExternalUrl('git://github.com/org/repo')).toThrow(/ssrf_guard/);
        });

        it('localhost hostname', () => {
            expect(() => assertSafeExternalUrl('http://localhost:3001/admin')).toThrow(/ssrf_guard/);
            expect(() => assertSafeExternalUrl('https://localhost/')).toThrow(/ssrf_guard/);
        });

        it('127.0.0.1 loopback', () => {
            expect(() => assertSafeExternalUrl('http://127.0.0.1/')).toThrow(/ssrf_guard/);
            expect(() => assertSafeExternalUrl('https://127.0.0.1:3001/')).toThrow(/ssrf_guard/);
        });

        it('127.x.x.x loopback range', () => {
            expect(() => assertSafeExternalUrl('https://127.5.5.5/')).toThrow(/loopback/);
        });

        it('169.254.169.254 AWS IMDS metadata', () => {
            expect(() => assertSafeExternalUrl('http://169.254.169.254/metadata')).toThrow(/ssrf_guard/);
        });

        it('10.0.0.0/8 rfc1918', () => {
            expect(() => assertSafeExternalUrl('https://10.0.0.5/')).toThrow(/rfc1918/);
            expect(() => assertSafeExternalUrl('https://10.255.255.255/')).toThrow(/rfc1918/);
        });

        it('172.16.0.0/12 rfc1918', () => {
            expect(() => assertSafeExternalUrl('https://172.16.0.1/')).toThrow(/rfc1918/);
            expect(() => assertSafeExternalUrl('https://172.31.255.255/')).toThrow(/rfc1918/);
        });

        it('allows 172.15 and 172.32 (outside rfc1918)', () => {
            expect(() => assertSafeExternalUrl('https://172.15.0.1/')).not.toThrow();
            expect(() => assertSafeExternalUrl('https://172.32.0.1/')).not.toThrow();
        });

        it('192.168.0.0/16 rfc1918', () => {
            expect(() => assertSafeExternalUrl('https://192.168.1.1/')).toThrow(/rfc1918/);
        });

        it('0.0.0.0 unspecified', () => {
            expect(() => assertSafeExternalUrl('http://0.0.0.0/')).toThrow(/ssrf_guard/);
        });

        it('embedded credentials', () => {
            expect(() => assertSafeExternalUrl('https://user:pass@evil.com/')).toThrow(/credentials/);
        });

        it('embedded username only', () => {
            expect(() => assertSafeExternalUrl('https://user@evil.com/')).toThrow(/credentials/);
        });

        it('IPv6 loopback literal', () => {
            expect(() => assertSafeExternalUrl('https://[::1]/')).toThrow(/ssrf_guard/);
        });

        it('IPv6 link-local', () => {
            expect(() => assertSafeExternalUrl('https://[fe80::1]/')).toThrow(/link-local/);
        });

        it('IPv6 unique-local', () => {
            expect(() => assertSafeExternalUrl('https://[fc00::1]/')).toThrow(/unique-local/);
        });

        it('IPv4-mapped IPv6 pointing at loopback', () => {
            expect(() => assertSafeExternalUrl('https://[::ffff:127.0.0.1]/')).toThrow(/private range/);
        });

        it('mDNS .local suffix', () => {
            expect(() => assertSafeExternalUrl('https://some-box.local/')).toThrow(/ssrf_guard/);
        });

        it('non-string input', () => {
            expect(() => assertSafeExternalUrl(null)).toThrow(/non-empty string/);
            expect(() => assertSafeExternalUrl(undefined)).toThrow(/non-empty string/);
            expect(() => assertSafeExternalUrl(42)).toThrow(/non-empty string/);
        });

        it('unparseable url', () => {
            expect(() => assertSafeExternalUrl('not a url')).toThrow(/invalid url/);
            expect(() => assertSafeExternalUrl('https://')).toThrow();
        });
    });
});

describe('isInternalUrl (existing helper, kept for backward compat)', () => {
    it('still flags localhost', () => {
        expect(isInternalUrl('https://localhost/')).toBe(true);
    });
    it('still allows public https', () => {
        expect(isInternalUrl('https://github.com/')).toBe(false);
    });
    it('still allows git:// to a public host (import feature)', () => {
        expect(isInternalUrl('git://github.com/org/repo')).toBe(false);
    });
    // Hardened coverage — these were NOT caught by the old hand-rolled checks.
    it('flags the full 127/8 loopback range, not just 127.0.0.1', () => {
        expect(isInternalUrl('https://127.0.0.5/')).toBe(true);
        expect(isInternalUrl('git://127.1.2.3/repo')).toBe(true);
    });
    it('flags embedded credentials', () => {
        expect(isInternalUrl('https://user:pass@github.com/')).toBe(true);
    });
    it('flags IPv6 loopback and link-local literals', () => {
        expect(isInternalUrl('https://[::1]/')).toBe(true);
        expect(isInternalUrl('https://[fe80::1]/')).toBe(true);
    });
    it('flags IPv4-mapped IPv6 pointing at loopback', () => {
        expect(isInternalUrl('https://[::ffff:127.0.0.1]/')).toBe(true);
    });
    it('flags .local mDNS hostnames', () => {
        expect(isInternalUrl('https://printer.local/')).toBe(true);
    });
    it('blocks non-https/git schemes', () => {
        expect(isInternalUrl('http://github.com/')).toBe(true);
        expect(isInternalUrl('file:///etc/passwd')).toBe(true);
    });
});

describe('assertSafeAIEndpoint (BYOK endpoint SSRF guard)', () => {
    const ENV = process.env.ALLOW_LOCAL_AI_ENDPOINTS;
    afterEach(() => {
        if (ENV === undefined) delete process.env.ALLOW_LOCAL_AI_ENDPOINTS;
        else process.env.ALLOW_LOCAL_AI_ENDPOINTS = ENV;
    });

    it('accepts a public https endpoint for any provider', () => {
        expect(() => assertSafeAIEndpoint('https://api.openai.com/v1', { provider: 'openai' })).not.toThrow();
    });

    it('blocks the cloud metadata IP (the core SSRF target)', () => {
        expect(() => assertSafeAIEndpoint('http://169.254.169.254/latest/meta-data/', { provider: 'local' }))
            .toThrow(/ssrf_guard/);
    });

    it('blocks loopback / RFC1918 by default even for the local provider', () => {
        delete process.env.ALLOW_LOCAL_AI_ENDPOINTS;
        expect(() => assertSafeAIEndpoint('http://127.0.0.1:11434', { provider: 'local' })).toThrow(/ssrf_guard/);
        expect(() => assertSafeAIEndpoint('http://10.0.0.5:8080', { provider: 'local' })).toThrow(/ssrf_guard/);
        expect(() => assertSafeAIEndpoint('http://localhost:11434', { provider: 'openai' })).toThrow(/ssrf_guard/);
    });

    it('permits a loopback local endpoint ONLY when the operator opts in', () => {
        process.env.ALLOW_LOCAL_AI_ENDPOINTS = 'true';
        expect(() => assertSafeAIEndpoint('http://127.0.0.1:11434/v1', { provider: 'local' })).not.toThrow();
        // The opt-in is scoped to provider 'local' — a non-local provider stays strict.
        expect(() => assertSafeAIEndpoint('http://127.0.0.1:11434/v1', { provider: 'openai' })).toThrow(/ssrf_guard/);
    });

    it('rejects non-http(s) schemes and embedded credentials even under opt-in', () => {
        process.env.ALLOW_LOCAL_AI_ENDPOINTS = 'true';
        expect(() => assertSafeAIEndpoint('file:///etc/passwd', { provider: 'local' })).toThrow(/ssrf_guard/);
        expect(() => assertSafeAIEndpoint('http://user:pass@127.0.0.1/v1', { provider: 'local' })).toThrow(/ssrf_guard/);
    });
});

describe('isPrivateAddress covers the ranges a resolved host can land in', () => {
    it.each([
        ['100.64.0.1', 'carrier-grade NAT'],
        ['100.127.255.254', 'carrier-grade NAT, top'],
        ['198.18.0.1', 'benchmark'],
        ['198.19.255.254', 'benchmark, top'],
        ['168.63.129.16', 'Azure WireServer'],
        ['192.0.0.8', 'IETF protocol assignments'],
        ['203.0.113.9', 'documentation'],
        ['224.0.0.1', 'multicast'],
        ['255.255.255.255', 'broadcast'],
        ['ff02::1', 'IPv6 multicast'],
        ['2001:db8::1', 'IPv6 documentation'],
        ['64:ff9b::a9fe:a9fe', 'NAT64 to the metadata address'],
        ['64:ff9b::10.0.0.1', 'NAT64 dotted to RFC1918'],
        ['2002:7f00:1::', '6to4 to loopback'],
        ['::ffff:a9fe:a9fe', 'IPv4-mapped metadata address, hex'],
        ['fe80::1%eth0', 'link-local with a zone id'],
    ])('blocks %s (%s)', (address) => {
        expect(isPrivateAddress(address)).toBe(true);
    });

    it.each([
        ['100.63.255.255'], ['100.128.0.1'], ['198.17.255.255'], ['198.20.0.1'],
        ['8.8.8.8'], ['2606:4700:4700::1111'], ['64:ff9b::808:808'], ['2002:808:808::'],
    ])('lets the public address %s through', (address) => {
        expect(isPrivateAddress(address)).toBe(false);
    });

    it('refuses a URL literal in a new range with the range name', () => {
        expect(() => assertSafeExternalUrl('https://100.64.0.1/')).toThrow(/carrier-grade nat/);
        expect(() => assertSafeExternalUrl('https://[64:ff9b::a9fe:a9fe]/')).toThrow(/link-local/);
    });
});
