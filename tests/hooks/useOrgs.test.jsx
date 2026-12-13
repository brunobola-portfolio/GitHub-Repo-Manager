/*
 * useOrgs — two effects both fired a global stats fetch on login (one via
 * "auto-refresh stats when selectedOrg changes" reacting to the `user`
 * transition, the other via the dedicated "load orgs and stats on login"
 * effect), so every login issued a duplicate GET /api/stats. Consolidated
 * into a single effect: login loads orgs + global stats once; an explicit
 * selectedOrg switch afterwards refetches stats scoped to that org only
 * (no repeated /api/orgs call).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { renderHook, waitFor, act } from '@testing-library/react'

// .env.test defaults VITE_MOCK_MODE=true; force the real-fetch branch so
// these assertions exercise the actual /api/orgs + /api/stats calls rather
// than the synthetic mock-data generators.
vi.stubEnv('VITE_MOCK_MODE', 'false')

const { useOrgs } = await import('../../src/hooks/useOrgs')

describe('useOrgs — consolidated login / org-switch stats effect', () => {
    let calls

    beforeEach(() => {
        calls = []
        global.fetch = vi.fn((url) => {
            calls.push(url)
            if (url === '/api/orgs') {
                return Promise.resolve({ ok: true, json: async () => ([{ login: 'acme' }]) })
            }
            return Promise.resolve({ ok: true, json: async () => ({ totalRepos: 1 }) })
        })
    })

    it('fetches orgs + stats exactly once on login (no duplicate global stats fetch)', async () => {
        const user = { login: 'me' }
        const { rerender } = renderHook(({ u }) => useOrgs(u), { initialProps: { u: null } })
        expect(calls.length).toBe(0)

        rerender({ u: user })

        await waitFor(() => expect(calls.filter((u) => u === '/api/orgs').length).toBe(1))
        await waitFor(() => expect(calls.filter((u) => u === '/api/stats').length).toBe(1))

        // Give any stray extra microtask-scheduled fetch a chance to land
        // before asserting there wasn't a second /api/stats call.
        await Promise.resolve()
        expect(calls.filter((u) => u === '/api/stats').length).toBe(1)
        expect(calls.filter((u) => u === '/api/orgs').length).toBe(1)
    })

    it('switching selectedOrg after login refetches scoped stats only — no repeated /api/orgs', async () => {
        const user = { login: 'me' }
        const { result } = renderHook(() => useOrgs(user))

        await waitFor(() => expect(calls.filter((u) => u === '/api/orgs').length).toBe(1))
        await waitFor(() => expect(calls.filter((u) => u === '/api/stats').length).toBe(1))

        calls.length = 0

        act(() => {
            result.current.setSelectedOrg('acme')
        })

        await waitFor(() => expect(calls.some((u) => u === '/api/stats?org=acme')).toBe(true))

        expect(calls.filter((u) => u === '/api/orgs').length).toBe(0)
        expect(calls.filter((u) => u.startsWith('/api/stats')).length).toBe(1)
    })

    it('does nothing while logged out', async () => {
        renderHook(() => useOrgs(null))
        await Promise.resolve()
        expect(calls.length).toBe(0)
    })
})

describe('useOrgs — failures are reported, and the newest org switch wins', () => {
    const json = (body, status = 200) => Promise.resolve({ ok: status < 400, status, headers: { get: () => 'application/json' }, json: async () => body })

    it('fetchOrgs reports a GitHub failure instead of swallowing it', async () => {
        global.fetch = vi.fn(() => json({ error: 'GitHub down' }, 502))
        const { result } = renderHook(() => useOrgs(null))
        let ok
        // The 502 is retried with fetchWithRetry's real backoff (about 8 s).
        // Fake timers step through it one second at a time and stop as soon as
        // the call settles: running every timer would also fire the hook's
        // 10 s timer that clears the error this test reads.
        vi.useFakeTimers()
        try {
            await act(async () => {
                let settled = false
                const pending = result.current.fetchOrgs().then((value) => { settled = true; return value })
                for (let s = 0; s < 30 && !settled; s++) await vi.advanceTimersByTimeAsync(1000)
                ok = await pending
            })
        } finally {
            vi.useRealTimers()
        }
        expect(ok).toBe(false)
        expect(result.current.error).toMatch(/organizations/i)
    })

    it('a failed org switch clears the previous org repos instead of showing them under the new name', async () => {
        global.fetch = vi.fn((url) => String(url).includes('/orgs/good/')
            ? json({ repos: [{ id: 1, name: 'a' }] })
            : json({ message: 'SAML enforcement' }, 403))
        const { result } = renderHook(() => useOrgs(null))
        await act(async () => { await result.current.fetchOrgRepos('good') })
        expect(result.current.orgRepos).toHaveLength(1)
        await act(async () => { await result.current.fetchOrgRepos('saml') })
        expect(result.current.orgRepos).toEqual([])
    })
})
