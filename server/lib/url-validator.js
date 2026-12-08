/**
 * URL Validator — shared SSRF protection utilities.
 * Used by import-service.js, wiki-service.js, and the /api/import/url route.
 */

import { promises as dns } from 'dns';
import { BlockList, isIP } from 'node:net';

/**
 * Strict synchronous SSRF guard for untrusted request URLs.
 *
 * Rejects:
 *   - Non-parseable URLs
 *   - Schemes other than `https:` (or `http:` when allowHttp=true)
 *   - Embedded credentials (user:pass@host)
 *   - `localhost`, `0.0.0.0`, `::1`, and any `*.local` hostname
 *   - IPv4 literals in RFC1918, loopback (127/8), link-local (169.254/16)
 *   - IPv6 loopback and link-local (fe80::/10) literals
 *
 * Throws an Error with message prefixed `ssrf_guard:` when the URL is unsafe.
 *
 * Note: This performs string-level checks only. For defence-in-depth against
 * DNS rebinding, callers should additionally run `resolveAndValidateHost`.
 *
 * @param {string} raw
 * @param {{ allowHttp?: boolean }} [opts]
 * @returns {URL} the parsed URL when safe
 */
export function assertSafeExternalUrl(raw, opts = {}) {
    const { allowHttp = false } = opts;

    if (typeof raw !== 'string' || raw.length === 0) {
        throw new Error('ssrf_guard: url must be a non-empty string');
    }

    let parsed;
    try {
        parsed = new URL(raw);
    } catch {
        throw new Error('ssrf_guard: invalid url');
    }

    // Scheme allowlist — default to https only
    const allowedProtocols = allowHttp ? ['https:', 'http:'] : ['https:'];
    if (!allowedProtocols.includes(parsed.protocol)) {
        throw new Error(`ssrf_guard: protocol "${parsed.protocol}" not allowed`);
    }

    // Embedded credentials — phishing / credential smuggling risk
    if (parsed.username || parsed.password) {
        throw new Error('ssrf_guard: embedded credentials not allowed');
    }

    // Normalise hostname. Node keeps the brackets around IPv6 literals
    // (e.g. "[::1]") — strip them so downstream matchers see "::1".
    let hostname = parsed.hostname.toLowerCase();
    if (hostname.startsWith('[') && hostname.endsWith(']')) {
        hostname = hostname.slice(1, -1);
    }
    if (!hostname) {
        throw new Error('ssrf_guard: missing hostname');
    }

    // Common localhost aliases and mDNS suffixes
    if (
        hostname === 'localhost' ||
        hostname === '0.0.0.0' ||
        hostname === '::' ||
        hostname === '::1' ||
        hostname.endsWith('.local') ||
        hostname.endsWith('.localhost')
    ) {
        throw new Error(`ssrf_guard: hostname "${hostname}" is not a public address`);
    }

    // IP literals go through the same range list as resolved addresses, so
    // the two checks cannot drift apart. Node's URL parser has already turned
    // 0x7f.1 or 2130706433 into dotted form; anything else that looks like an
    // address but is not one is refused.
    if (/^[\d.]+$/.test(hostname) && !isIP(hostname)) {
        throw new Error('ssrf_guard: invalid ipv4 literal');
    }
    const range = isIP(hostname) ? blockedRange(hostname) : null;
    if (range) {
        throw new Error(`ssrf_guard: ${range} address blocked`);
    }

    return parsed;
}

/**
 * Check if a URL targets a private/internal network (SSRF protection).
 *
 * Returns true (block) for non-https/git schemes, embedded credentials,
 * localhost/.local aliases, and any IP literal in a private / loopback /
 * link-local range. Unlike the previous hand-rolled checks (which caught only
 * the exact 127.0.0.1), IP literals are delegated to isPrivateAddress so the
 * full 127/8, RFC1918, link-local, IPv6 loopback/link-local/unique-local and
 * IPv4-mapped-IPv6 ranges are covered — matching assertSafeExternalUrl.
 *
 * `git://` stays allowed because import-service supports git clone URLs; the
 * scheme allowlist is the one intentional difference from assertSafeExternalUrl.
 * Callers run resolveAndValidateHost() afterwards for DNS-rebinding protection.
 */
export function isInternalUrl(urlString) {
    let parsed;
    try {
        parsed = new URL(urlString);
    } catch {
        return true; // Invalid URLs are blocked
    }

    // Scheme allowlist: public HTTPS and git:// only.
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'git:') {
        return true;
    }

    // Embedded credentials — credential-smuggling / phishing risk.
    if (parsed.username || parsed.password) {
        return true;
    }

    // Normalise hostname; Node keeps the brackets around IPv6 literals.
    let hostname = parsed.hostname.toLowerCase();
    if (hostname.startsWith('[') && hostname.endsWith(']')) {
        hostname = hostname.slice(1, -1);
    }
    if (!hostname) return true;

    // Localhost aliases and mDNS suffixes.
    if (
        hostname === 'localhost' ||
        hostname === '0.0.0.0' ||
        hostname === '::' ||
        hostname.endsWith('.local') ||
        hostname.endsWith('.localhost')
    ) {
        return true;
    }

    // IP literal? Delegate to the comprehensive private-range matcher.
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(hostname) || hostname.includes(':')) {
        return isPrivateAddress(hostname);
    }

    // A real hostname — string checks can't see where it resolves.
    return false;
}

/**
 * SSRF guard for a user-supplied BYOK AI endpoint URL.
 *
 * Self-hosted "local" providers (Ollama, LM Studio, vLLM) legitimately point at
 * loopback / RFC1918 hosts — but allowing arbitrary private targets turns the
 * server into an SSRF proxy to cloud metadata (169.254.169.254) and internal
 * services. So private ranges are blocked by default and only permitted when the
 * operator EXPLICITLY opts in via ALLOW_LOCAL_AI_ENDPOINTS=true AND the provider
 * is 'local'. Everything else goes through the strict https-only public guard.
 *
 * Throws (message prefixed `ssrf_guard:`) when the endpoint is not allowed;
 * returns the parsed URL when safe.
 *
 * @param {string} raw
 * @param {{ provider?: string }} [opts]
 * @returns {URL}
 */
export function assertSafeAIEndpoint(raw, { provider } = {}) {
    // Live read — see the matching comment in server/lib/ai-provider.js
    // (B-12); url-validator.test.js also toggles this per-case.
    const allowLocal = provider === 'local' && process.env.ALLOW_LOCAL_AI_ENDPOINTS === 'true';
    if (allowLocal) {
        // Opt-in local endpoint: still require a parseable http(s) URL with no
        // embedded credentials, but skip the private-range block.
        if (typeof raw !== 'string' || raw.length === 0) {
            throw new Error('ssrf_guard: url must be a non-empty string');
        }
        let parsed;
        try { parsed = new URL(raw); } catch { throw new Error('ssrf_guard: invalid url'); }
        if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
            throw new Error(`ssrf_guard: protocol "${parsed.protocol}" not allowed`);
        }
        if (parsed.username || parsed.password) {
            throw new Error('ssrf_guard: embedded credentials not allowed');
        }
        return parsed;
    }
    // Public BYOK endpoint (openai/openrouter compatible, etc.) — https only,
    // no private/loopback/link-local hosts.
    return assertSafeExternalUrl(raw, { allowHttp: false });
}

/**
 * Every range a server-side request must never reach. Beyond loopback and
 * RFC1918: CGNAT (100.64/10, where some clouds put internal services),
 * benchmark (198.18/15), the IETF and documentation blocks, multicast and
 * reserved space, and Azure's WireServer (168.63.129.16), which answers
 * every VM much like the metadata endpoint does.
 */
const BLOCKED_RANGES = [
    ['this-network', 'ipv4', [['0.0.0.0', 8]]],
    ['loopback', 'ipv4', [['127.0.0.0', 8]]],
    ['rfc1918', 'ipv4', [['10.0.0.0', 8], ['172.16.0.0', 12], ['192.168.0.0', 16]]],
    ['carrier-grade nat', 'ipv4', [['100.64.0.0', 10]]],
    ['link-local', 'ipv4', [['169.254.0.0', 16]]],
    ['azure wireserver', 'ipv4', [['168.63.129.16', 32]]],
    ['ietf reserved', 'ipv4', [['192.0.0.0', 24], ['192.88.99.0', 24], ['198.18.0.0', 15]]],
    ['documentation', 'ipv4', [['192.0.2.0', 24], ['198.51.100.0', 24], ['203.0.113.0', 24]]],
    ['multicast or reserved', 'ipv4', [['224.0.0.0', 4], ['240.0.0.0', 4]]],
    ['loopback', 'ipv6', [['::', 128], ['::1', 128]]],
    ['ietf reserved', 'ipv6', [['100::', 64], ['2001:db8::', 32]]],
    ['unique-local', 'ipv6', [['fc00::', 7]]],
    ['link-local', 'ipv6', [['fe80::', 10]]],
    ['multicast', 'ipv6', [['ff00::', 8]]],
].map(([name, family, subnets]) => {
    const list = new BlockList();
    for (const [net, prefix] of subnets) list.addSubnet(net, prefix, family);
    return { name, family, list };
});

/** `asFamily` is how `ip` is written; `family` picks which rules to try. */
function rangeOf(ip, family, asFamily = family) {
    return BLOCKED_RANGES.find((r) => r.family === family && r.list.check(ip, asFamily))?.name ?? null;
}

function expandIpv6(ip) {
    let text = ip;
    const dotted = text.match(/(\d{1,3}(?:\.\d{1,3}){3})$/);
    if (dotted) {
        const [a, b, c, d] = dotted[1].split('.').map(Number);
        text = `${text.slice(0, -dotted[1].length)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
    }
    const [head, tail] = text.split('::');
    const left = head ? head.split(':') : [];
    const right = tail ? tail.split(':') : [];
    const fill = text.includes('::') ? 8 - left.length - right.length : 0;
    const groups = [...left, ...Array(Math.max(fill, 0)).fill('0'), ...right].map((g) => parseInt(g, 16));
    return groups.length === 8 && groups.every((g) => g >= 0 && g <= 0xffff) ? groups : null;
}

/**
 * IPv6 forms that carry the IPv4 address the packet really goes to: NAT64
 * (64:ff9b::/96) and 6to4 (2002::/16). BlockList already maps ::ffff:a.b.c.d
 * onto the IPv4 rules; these two it does not.
 */
function embeddedIpv4(ip) {
    const g = expandIpv6(ip);
    if (!g) return null;
    let hi;
    let lo;
    if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0)) {
        [hi, lo] = [g[6], g[7]];
    } else if (g[0] === 0x2002) {
        [hi, lo] = [g[1], g[2]];
    } else {
        return null;
    }
    return [hi >> 8, hi & 0xff, lo >> 8, lo & 0xff].join('.');
}

/**
 * True when a resolved IP address (v4 or v6) lands in a private, loopback,
 * link-local or otherwise non-public range. Unparseable input is treated
 * as private (block).
 */
export function isPrivateAddress(address) {
    return blockedRange(address) !== null;
}

/**
 * The name of the non-public range an address falls in, or null when it is
 * public. Unparseable input is named too, so it is blocked.
 */
export function blockedRange(address) {
    if (!address || typeof address !== 'string') return 'unparseable';
    const ip = address.toLowerCase().replace(/%.*$/, '');
    const family = isIP(ip);
    if (family === 4) return rangeOf(ip, 'ipv4');
    if (family !== 6) return 'unparseable';
    // ::ffff:a.b.c.d: BlockList matches IPv4-mapped addresses against the
    // IPv4 rules, so a mapped private address is caught here.
    const mapped = rangeOf(ip, 'ipv4', 'ipv6');
    if (mapped) return `${mapped} (ipv4-mapped, private range)`;
    const direct = rangeOf(ip, 'ipv6');
    if (direct) return direct;
    const inner = embeddedIpv4(ip);
    const embedded = inner ? rangeOf(inner, 'ipv4') : null;
    return embedded ? `${embedded} (embedded in ipv6, private range)` : null;
}

/**
 * Git options for fetching from a URL the user supplied. The URL is checked
 * before git runs, but git follows a redirect on its first request, so a
 * public host could bounce the fetch to a private address. With redirects
 * off, a moved repository fails instead.
 */
export const GIT_UNTRUSTED_REMOTE_CONFIG = Object.freeze(['http.followRedirects=false']);

/**
 * Resolve hostname and check if it points to a private/internal IP (DNS
 * rebinding protection). Validates EVERY resolved address — A and AAAA —
 * because an attacker controlling DNS can return a public A record next
 * to a private AAAA record and let the HTTP client pick the private one.
 */
export async function resolveAndValidateHost(urlString) {
    try {
        const parsed = new URL(urlString);
        const hostname = parsed.hostname;

        // Skip resolution for IP literals (already validated by the
        // synchronous guards in assertSafeExternalUrl / isInternalUrl)
        if (/^\d{1,3}(\.\d{1,3}){3}$/.test(hostname) || hostname.includes(':')) {
            return true;
        }

        const results = await dns.lookup(hostname, { all: true });
        if (!Array.isArray(results) || results.length === 0) return false;
        return results.every((r) => !isPrivateAddress(r.address));
    } catch {
        return false; // DNS resolution failed - block the request
    }
}
