/*
 * Isolated unit tests for useAuthBootstrap — the session/auth boot sequence
 * extracted from App.jsx's AppContent (FE-15, 2026-09-04 panel): the
 * system-initialized check, mock/real sign-in, the pre-login GitHub OAuth
 * setup-status probe, and appLoading. The App-level App.test.jsx exercises
 * the system-setup / loading / landing-page branches through the full tree;
 * this documents the hook's own state machine in isolation.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { renderHook, waitFor, act } from '@testing-library/react'

const h = vi.hoisted(() => ({ mockMode: true }))

vi.mock('@/config', () => ({
    get MOCK_MODE() { return h.mockMode },
    API_BASE_URL: '',
    AUTH_ENDPOINTS: { login: '/api/auth/login', logout: '/api/auth/logout' },
}))

const sessionExpiredListeners = new Set()

// fetchWithRetry/safeParseJson are mocked directly rather than driven through
// global.fetch: fetchWithRetry's real retry/backoff loop uses live setTimeout
// delays on a rejected fetch, which blows well past waitFor's timeout in a
// unit test that isn't exercising retry behaviour (that's fetchWithRetry's
// own test file's job) — this hook only cares about the resolved shape.
vi.mock('@/utils/api', async (importOriginal) => {
    const actual = await importOriginal()
    return {
        ...actual,
        apiCall: vi.fn(() => Promise.resolve({})),
        fetchWithRetry: vi.fn(),
        safeParseJson: vi.fn(async (res) => res.json()),
        onSessionExpired: vi.fn((cb) => {
            sessionExpiredListeners.add(cb)
            return () => sessionExpiredListeners.delete(cb)
        }),
    }
})

const { useAuthBootstrap } = await import('@/hooks/useAuthBootstrap')
const { apiCall, fetchWithRetry } = await import('@/utils/api')

function mkProps(over = {}) {
    return {
        toast: { warning: vi.fn(), success: vi.fn(), error: vi.fn() },
        fetchGitHubUser: vi.fn(),
        user: null,
        ...over,
    }
}

beforeEach(() => {
    vi.clearAllMocks()
    h.mockMode = true
    window.history.replaceState(null, '', window.location.pathname)
})

describe('useAuthBootstrap — MOCK_MODE boot', () => {
    it('bypasses system setup, posts the mock sign-in, and clears appLoading', async () => {
        global.fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) })
        const { result } = renderHook(() => useAuthBootstrap(mkProps()))

        expect(result.current.appLoading).toBe(true)

        await waitFor(() => expect(result.current.systemInitialized).toBe(true))
        await waitFor(() => expect(result.current.appLoading).toBe(false))
        expect(global.fetch).toHaveBeenCalledWith('/api/auth/mock', { method: 'POST' })
        // Mock sign-in never calls fetchGitHubUser directly — the session it
        // fabricates already carries authenticated=true via useGitHub's own
        // mock-mode branch, not through this hook.
    })
})

describe('useAuthBootstrap — real backend boot', () => {
    it('runs system-status then session, and calls fetchGitHubUser when authenticated', async () => {
        h.mockMode = false
        fetchWithRetry.mockResolvedValue({ ok: true, json: async () => ({ initialized: true }) })
        // Real, unauthenticated-safe session probe — checkAuth uses raw
        // fetch (not fetchWithRetry) so a 401 doesn't trip session-expiry.
        global.fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ authenticated: true }) })
        const props = mkProps()
        const { result } = renderHook(() => useAuthBootstrap(props))

        await waitFor(() => expect(result.current.systemInitialized).toBe(true))
        await waitFor(() => expect(props.fetchGitHubUser).toHaveBeenCalledTimes(1))
        await waitFor(() => expect(result.current.appLoading).toBe(false))
    })

    it('surfaces the first-run setup screen when the backend is not initialized', async () => {
        h.mockMode = false
        fetchWithRetry.mockResolvedValue({ ok: true, json: async () => ({ initialized: false }) })
        const { result } = renderHook(() => useAuthBootstrap(mkProps()))

        await waitFor(() => expect(result.current.systemInitialized).toBe(false))
        expect(result.current.appLoading).toBe(false)
    })

    it('reports the backend as unreachable — never as uninitialised — when the status call fails', async () => {
        h.mockMode = false
        fetchWithRetry.mockRejectedValue(new Error('network down'))
        const { result } = renderHook(() => useAuthBootstrap(mkProps()))

        await waitFor(() => expect(result.current.systemUnreachable).toBe(true))
        expect(result.current.systemInitialized).toBeNull()
        expect(result.current.appLoading).toBe(false)
    })

    it('treats a non-JSON or non-OK status answer (a proxy 502 during a restart) as unreachable', async () => {
        h.mockMode = false
        fetchWithRetry.mockResolvedValue({ ok: false, status: 502, headers: { get: () => 'text/html' }, text: async () => '<html>Bad Gateway</html>' })
        const { result } = renderHook(() => useAuthBootstrap(mkProps()))

        await waitFor(() => expect(result.current.systemUnreachable).toBe(true))
        expect(result.current.systemInitialized).toBeNull()
    })

    it('a 429 on the status probe is throttling, not an outage: no "can\'t reach the server" screen', async () => {
        h.mockMode = false
        const { ApiError, ErrorType } = await import('@/utils/api')
        fetchWithRetry.mockRejectedValue(new ApiError(ErrorType.RATE_LIMIT, null, 429))
        const { result } = renderHook(() => useAuthBootstrap(mkProps()))

        await waitFor(() => expect(result.current.appLoading).toBe(false))
        expect(result.current.systemUnreachable).toBe(false)
        expect(result.current.systemInitialized).toBeNull()
    })

    it('a resolved 429 status answer is also throttling, not an outage', async () => {
        h.mockMode = false
        fetchWithRetry.mockResolvedValue({ ok: false, status: 429, headers: { get: () => 'application/json' }, json: async () => ({}) })
        const { result } = renderHook(() => useAuthBootstrap(mkProps()))

        await waitFor(() => expect(result.current.appLoading).toBe(false))
        expect(result.current.systemUnreachable).toBe(false)
    })

    it('treats a 200 whose payload carries no boolean initialized as unreachable, not as a fresh install', async () => {
        h.mockMode = false
        fetchWithRetry.mockResolvedValue({ ok: true, headers: { get: () => 'application/json' }, json: async () => ({}) })
        const { result } = renderHook(() => useAuthBootstrap(mkProps()))

        await waitFor(() => expect(result.current.systemUnreachable).toBe(true))
        expect(result.current.systemInitialized).toBeNull()
    })

    it('recovers when a retry finally gets a real answer', async () => {
        h.mockMode = false
        fetchWithRetry.mockRejectedValueOnce(new Error('network down'))
        const { result } = renderHook(() => useAuthBootstrap(mkProps()))
        await waitFor(() => expect(result.current.systemUnreachable).toBe(true))

        fetchWithRetry.mockResolvedValue({ ok: true, json: async () => ({ initialized: true }) })
        global.fetch = vi.fn().mockResolvedValue({ ok: false, status: 401, json: async () => ({}) })
        await act(async () => { await result.current.retrySystemStatus() })
        await waitFor(() => expect(result.current.systemUnreachable).toBe(false))
        expect(result.current.systemInitialized).toBe(true)
    })
})

describe('useAuthBootstrap — session expiry', () => {
    it('warns and flags sessionExpired when the API layer reports expiry', async () => {
        global.fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) })
        const props = mkProps()
        const { result } = renderHook(() => useAuthBootstrap(props))
        await waitFor(() => expect(result.current.appLoading).toBe(false))

        expect(sessionExpiredListeners.size).toBeGreaterThan(0)
        act(() => { sessionExpiredListeners.forEach((cb) => cb()) })

        expect(result.current.sessionExpired).toBe(true)
        expect(props.toast.warning).toHaveBeenCalledWith('Your session expired. Sign in again to continue.')
    })
})

describe('useAuthBootstrap — handleLogin / handleLogout', () => {
    let originalLocation
    beforeEach(() => {
        originalLocation = window.location
        // Replace window.location so assigning .href doesn't hit jsdom's
        // "not implemented: navigation" throw — mirrors AboutSection.test.jsx.
        delete window.location
        window.location = { ...originalLocation, href: '', reload: vi.fn(), replace: vi.fn() }
    })
    afterEach(() => {
        window.location = originalLocation
    })

    it('opens the guided setup wizard instead of navigating when OAuth is not configured', async () => {
        h.mockMode = false
        // getAuthSetupStatus() resolves through apiCall — this is the only
        // apiCall the unauthenticated probe effect fires, so the mock can
        // return the setup-status shape unconditionally for this test.
        apiCall.mockResolvedValue({ oauthConfigured: false })
        global.fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) })
        const { result } = renderHook(() => useAuthBootstrap(mkProps()))
        await waitFor(() => expect(result.current.appLoading).toBe(false))
        await waitFor(() => expect(result.current.authSetupStatus).toEqual({ oauthConfigured: false }))

        act(() => { result.current.handleLogin() })

        expect(result.current.showGitHubSetup).toBe(true)
        expect(window.location.href).toBe('')
    })

    it('navigates to the real GitHub OAuth login when it is configured', async () => {
        h.mockMode = false
        apiCall.mockResolvedValue({ oauthConfigured: true })
        global.fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) })
        const { result } = renderHook(() => useAuthBootstrap(mkProps()))
        await waitFor(() => expect(result.current.appLoading).toBe(false))
        await waitFor(() => expect(result.current.authSetupStatus).toEqual({ oauthConfigured: true }))

        act(() => { result.current.handleLogin() })

        expect(result.current.showGitHubSetup).toBe(false)
        expect(window.location.href).toBe('/api/auth/login')
    })

    it('handleLogout ends the session, then loads a clean landing page with the confirmation', async () => {
        global.fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) })
        const { result } = renderHook(() => useAuthBootstrap(mkProps()))
        await waitFor(() => expect(result.current.appLoading).toBe(false))

        await act(async () => { await result.current.handleLogout() })

        expect(apiCall).toHaveBeenCalledWith('/api/auth/logout', { method: 'POST' })
        // A fresh landing page, not a reload of the signed-in route.
        expect(window.location.replace).toHaveBeenCalledWith('/?signed_out=1')
        expect(window.location.reload).not.toHaveBeenCalled()
    })

    it('when the server cannot confirm the logout, lands without claiming it', async () => {
        global.fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) })
        apiCall.mockImplementation((url) => (url === '/api/auth/logout' ? Promise.reject(new Error('offline')) : Promise.resolve({})))
        const { result } = renderHook(() => useAuthBootstrap(mkProps()))
        await waitFor(() => expect(result.current.appLoading).toBe(false))

        await act(async () => { await result.current.handleLogout() })

        expect(window.location.replace).toHaveBeenCalledWith('/')
        expect(window.location.replace).not.toHaveBeenCalledWith('/?signed_out=1')
        apiCall.mockImplementation(() => Promise.resolve({}))
    })
})

/*
 * Stripe sends the buyer back with ?billing=success|cancel. Nothing read the
 * parameter, so a paying customer got the dashboard and silence.
 */
describe('useAuthBootstrap — return from Stripe checkout', () => {
    beforeEach(async () => {
        const { _resetPendingBillingForTests } = await import('@/hooks/useAuthBootstrap')
        _resetPendingBillingForTests()
    })
    it('thanks the buyer on ?billing=success and strips the parameter', async () => {
        window.history.replaceState(null, '', '/?billing=success')
        const props = mkProps({ user: { login: 'buyer' }, toast: { warning: vi.fn(), success: vi.fn(), error: vi.fn(), info: vi.fn() } })
        renderHook(() => useAuthBootstrap(props))
        await waitFor(() => expect(props.toast.success).toHaveBeenCalledTimes(1))
        expect(props.toast.success.mock.calls[0][0]).toMatch(/payment|pro/i)
        expect(window.location.search).toBe('')
    })

    it('re-reads the plan a few times, because the browser is usually back before the webhook', async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true })
        try {
            const { onAppEvent, APP_EVENTS } = await import('@/utils/appEvents')
            let reads = 0
            const off = onAppEvent(APP_EVENTS.LICENSE_CHANGED, () => { reads += 1 })
            window.history.replaceState(null, '', '/?billing=success')
            const props = mkProps({ user: { login: 'buyer' }, toast: { warning: vi.fn(), success: vi.fn(), error: vi.fn(), info: vi.fn() } })
            renderHook(() => useAuthBootstrap(props))
            await waitFor(() => expect(reads).toBe(1))
            await vi.advanceTimersByTimeAsync(21000)
            expect(reads).toBe(4)
            off()
        } finally {
            vi.useRealTimers()
        }
    })

    it('says nothing was charged on ?billing=cancel', async () => {
        window.history.replaceState(null, '', '/?billing=cancel')
        const props = mkProps({ user: { login: 'buyer' }, toast: { warning: vi.fn(), success: vi.fn(), error: vi.fn(), info: vi.fn() } })
        renderHook(() => useAuthBootstrap(props))
        await waitFor(() => expect(props.toast.info).toHaveBeenCalledTimes(1))
        expect(props.toast.info.mock.calls[0][0]).toMatch(/not.*charged|nothing was charged/i)
        expect(window.location.search).toBe('')
    })

    it('holds the acknowledgement until the session is confirmed', async () => {
        window.history.replaceState(null, '', '/?billing=success')
        const toast = { warning: vi.fn(), success: vi.fn(), error: vi.fn(), info: vi.fn() }
        const { rerender } = renderHook((p) => useAuthBootstrap(p), { initialProps: mkProps({ toast, user: null }) })
        expect(window.location.search).toBe('')
        expect(toast.success).not.toHaveBeenCalled()
        rerender(mkProps({ toast, user: { login: 'buyer' } }))
        await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(1))
    })

    it('survives the shell remounting between the loading screen and the signed-in app', async () => {
        window.history.replaceState(null, '', '/?billing=success')
        const toast = { warning: vi.fn(), success: vi.fn(), error: vi.fn(), info: vi.fn() }
        const first = renderHook(() => useAuthBootstrap(mkProps({ toast, user: null })))
        first.unmount()
        renderHook(() => useAuthBootstrap(mkProps({ toast, user: { login: 'buyer' } })))
        await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(1))
    })

    it('carries a next destination into the login redirect', async () => {
        const originalLocation = window.location
        delete window.location
        window.location = { ...originalLocation, href: '', reload: vi.fn(), search: '', pathname: '/' }
        try {
            h.mockMode = false
            apiCall.mockResolvedValue({ oauthConfigured: true })
            global.fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) })
            const { result } = renderHook(() => useAuthBootstrap(mkProps()))
            await waitFor(() => expect(result.current.authSetupStatus).toEqual({ oauthConfigured: true }))
            act(() => { result.current.handleLogin({ next: '/pricing?checkout=pro' }) })
            expect(window.location.href).toBe('/api/auth/login?next=%2Fpricing%3Fcheckout%3Dpro')
        } finally {
            window.location = originalLocation
        }
    })
})


describe('useAuthBootstrap — ?error=session_expired', () => {
    it('explains why the user is back on the sign-in page', async () => {
        window.history.replaceState(null, '', '/?error=session_expired')
        const toast = { warning: vi.fn(), success: vi.fn(), error: vi.fn(), info: vi.fn() }
        renderHook(() => useAuthBootstrap(mkProps({ toast })))
        await waitFor(() => expect(toast.info).toHaveBeenCalledWith(expect.stringMatching(/session expired/i)))
        expect(window.location.search).toBe('')
    })
})

describe('useAuthBootstrap — after a sign-out', () => {
    it('confirms the sign-out once and strips the parameter', async () => {
        window.history.replaceState(null, '', '/?signed_out=1')
        const props = mkProps({ toast: { warning: vi.fn(), success: vi.fn(), error: vi.fn(), info: vi.fn() } })
        renderHook(() => useAuthBootstrap(props))
        await waitFor(() => expect(props.toast.success).toHaveBeenCalledTimes(1))
        expect(props.toast.success.mock.calls[0][0]).toMatch(/signed out/i)
        expect(window.location.search).toBe('')
    })
})
