/**
 * IIS Application Request Routing appends the client's TCP port to
 * X-Forwarded-For by default ("203.0.113.5:54321"). Express's `trust proxy`
 * hands that entry back as req.ip unparsed, so every rate limiter keyed on
 * req.ip saw a new client on every connection and never tripped.
 *
 * Rewriting the header before anything reads req.ip fixes every limiter at
 * once. Only a port is dropped: an entry that is not ip:port is left alone,
 * so a bare IPv6 address (which also contains colons) is never cut.
 */

const IPV4_WITH_PORT = /^(\d{1,3}(?:\.\d{1,3}){3}):\d{1,5}$/;
const BRACKETED_IPV6 = /^\[([0-9a-fA-F:.]+)\](?::\d{1,5})?$/;

export function stripPort(entry) {
    const value = entry.trim();
    const v4 = IPV4_WITH_PORT.exec(value);
    if (v4) return v4[1];
    const v6 = BRACKETED_IPV6.exec(value);
    if (v6) return v6[1];
    return value;
}

export function stripForwardedPort(req, _res, next) {
    const header = req.headers['x-forwarded-for'];
    if (typeof header === 'string' && header.includes(':')) {
        req.headers['x-forwarded-for'] = header.split(',').map(stripPort).join(', ');
    }
    next();
}
