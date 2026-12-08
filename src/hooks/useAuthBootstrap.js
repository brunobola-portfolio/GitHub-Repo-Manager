import { useCallback, useEffect, useRef, useState } from 'react'
import { emitAppEvent, APP_EVENTS } from '../utils/appEvents'
import { writeQuery } from '../utils/urlQuery'
import { AUTH_ENDPOINTS, API_BASE_URL, MOCK_MODE } from '../config'
import { getAuthSetupStatus } from '../api/authSetup'
import { onSessionExpired, resetSessionExpired, fetchWithRetry, safeParseJson, markSessionActive } from '../utils/api'
import { mark } from '../lib/observability'
import { signOut } from '../utils/signOut'

// Every code a redirect from /api/auth/login|callback can carry, mapped to a
// toast tone + a human explanation. 'rate_limited' is deliberately absent —
// that code is handled by the sibling URL-param effect in useShellChrome
// (it drives the rate-limit banner, not a toast).
const AUTH_ERROR_COPY = {
    auth_failed: ['error', 'GitHub sign-in failed. Try again.'],
    no_code: ['error', 'GitHub did not complete the sign-in. Try again.'],
    invalid_state: ['error', 'That sign-in link expired or was already used. Try again.'],
    session_error: ['error', 'Your session could not be saved. Try signing in again.'],
    access_denied: ['info', 'GitHub sign-in was cancelled.'],
    redirect_uri_mismatch: ['error', 'GitHub rejected the sign-in: the OAuth App’s callback URL does not match this app. Update it on GitHub (Settings → Developer settings → OAuth Apps) to end in /api/auth/callback on this exact address.'],
    bad_verification_code: ['error', 'The sign-in code expired before it could be used. Try again.'],
    incorrect_client_credentials: ['error', 'GitHub rejected the configured Client ID/Secret. Re-check the values in your configuration.'],
    application_suspended: ['error', 'The configured GitHub OAuth App is suspended. Check its status on GitHub.'],
    // api.js redirects here when an authenticated call gets a 401; nothing read
    // it, so the user landed on the sign-in page with no word as to why.
    session_expired: ['info', 'Your session expired. Sign in again to continue.'],
}

/**
 * useAuthBootstrap — the app shell's session/auth boot sequence.
 *
 * Owns: the system-initialized check (first-run setup gate), the session
 * fetch (mock sign-in in MOCK_MODE, real /api/auth/session otherwise),
 * appLoading, the pre-login GitHub-OAuth-setup-status probe, the OAuth
 * error-code redirect toasts, and session-expiry notification. This is
 * "everything that has to resolve before AppContent can decide what to
 * render" — the system-setup screen, the loading spinner, the landing page,
 * or the authenticated shell.
 *
 * `fetchGitHubUser` is `useGitHub().fetchUser` and `user` is `useGitHub().user`
 * — kept as inputs rather than read internally because useGitHub is a sibling
 * hook whose own state (repos, orgs, …) AppContent still owns directly.
 *
 * Behaviour is locked by tests/components/App.test.jsx (system-setup /
 * loading / landing-page branches) and tests/hooks/useAuthBootstrap.test.js.
 */
const BILLING_RECHECK_DELAYS_MS = [3000, 8000, 20000]
let pendingBillingOutcome = null
export function _resetPendingBillingForTests() { pendingBillingOutcome = null }

export function useAuthBootstrap({ toast, fetchGitHubUser, user }) {
    const [session, setSession] = useState(null)
    const [appLoading, setAppLoading] = useState(true)
    const [systemInitialized, setSystemInitialized] = useState(null)
    // /api/system/status did not answer with a usable payload. Distinct from
    // systemInitialized === false on purpose — see checkSystemStatus.
    const [systemUnreachable, setSystemUnreachable] = useState(false)
    // First-run GitHub OAuth setup: /api/auth/setup-status result (null until
    // fetched) + whether the guided wizard modal is open. Only relevant while
    // unauthenticated on an install without GITHUB_CLIENT_ID/SECRET.
    const [authSetupStatus, setAuthSetupStatus] = useState(null)
    const [showGitHubSetup, setShowGitHubSetup] = useState(false)
    const [sessionExpired, setSessionExpired] = useState(false)

    const checkAuth = async () => {
        try {
            setAppLoading(true)

            if (MOCK_MODE) {
                // Drain the body. A response nobody reads keeps its stream open,
                // and since /api/* answers with Cache-Control: no-store the
                // browser no longer buffers it into the HTTP cache on our behalf
                // — so the request never counts as finished, the network never
                // goes idle, and every e2e waitForLoadState timed out. Same
                // leak in a real browser, just quieter: one held connection per
                // page load until the collector gets to it.
                const res = await fetch(`${API_BASE_URL}/api/auth/mock`, { method: 'POST' })
                await res.text().catch(() => {})
                setSession({ userId: 999999, accessToken: 'mock_token' })
                setAppLoading(false)
                return
            }

            // Raw fetch: fetchWithRetry treats any 401 as an expired session and
            // would show the expiry banner to someone who never signed in (an
            // older server still answers 401 here when nobody is signed in).
            const res = await fetch(`${API_BASE_URL}/api/auth/session`, { credentials: 'include' })
            if (res.ok) {
                const data = await res.json().catch(() => null)
                if (data) {
                    setSession(data)
                    if (data.authenticated) {
                        // From here on a 401 really is an ended session.
                        markSessionActive()
                        fetchGitHubUser()
                    }
                }
            }
        } catch {
            // Server unavailable — user sees login screen
        } finally {
            setAppLoading(false)
        }
    }

    const checkSystemStatus = async ({ fromRetry = false } = {}) => {
        // Mock mode bypasses the first-run setup ceremony entirely. The setup
        // screen is a visual-only step (the backend flag is idempotent), and
        // keeping it in mock mode traps e2e tests at the "Launch Workspace"
        // button with no way to advance.
        if (MOCK_MODE) {
            setSystemInitialized(true)
            checkAuth()
            return
        }
        try {
            // The "can't reach the server" screen stays up while it retries:
            // clearing the flag first unmounted it (showing the landing page)
            // for the whole retry, and remounting reset its backoff counter,
            // so the "reload the page" offer after six attempts never came.
            // A retry from that screen is one quick attempt; its own backoff
            // spaces them out.
            const res = await fetchWithRetry(
                `${API_BASE_URL}/api/system/status`,
                { credentials: 'include' },
                fromRetry ? { maxRetries: 0 } : undefined,
            )
            const data = res?.ok ? await safeParseJson(res) : null
            // Only a real answer decides between the app and the first-run wizard.
            // A 502 from the proxy during a deploy restart, an HTML error page or
            // an empty body used to fall through to "not initialised" and put the
            // setup ceremony in front of a production user.
            if (typeof data?.initialized !== 'boolean') {
                throw Object.assign(new Error(`system status unavailable (${res?.status ?? 'no response'})`), { status: res?.status })
            }
            // Boot-time corruption recovery happened (sqlite-adapter quarantined the
            // damaged file). Tell the user — their data either came from the most
            // recent backup or is a fresh start; silence would look like data loss.
            if (data.dbRecovery) {
                toast.warning(
                    data.dbRecovery.restoredFrom
                        ? 'Database corruption was detected at startup. Your data was automatically restored from the most recent backup — recent changes may be missing.'
                        : 'Database corruption was detected at startup and no healthy backup was found. A fresh database was started; the damaged file was preserved in the data folder for manual recovery.'
                )
            }
            // Read-and-clear on the server side (system.js): this fires exactly once,
            // on the first status check after a self-update restarted the process —
            // the same boot-time reporting shape as dbRecovery above.
            if (data.updateResult) {
                const r = data.updateResult
                if (r.status === 'success') {
                    toast.success(`Updated to v${r.to}`)
                } else if (r.status === 'rolled-back') {
                    toast.warning(`Update to v${r.to} failed and was rolled back to v${r.from}. See the update log in your data folder.`)
                } else if (r.status === 'failed') {
                    toast.warning(`Update to v${r.to} did not complete. See the update log in your data folder.`)
                }
            }
            setSystemUnreachable(false)
            setSystemInitialized(data.initialized)
            if (data.initialized) {
                checkAuth()
            } else {
                setAppLoading(false)
            }
        } catch (err) {
            // A 429 means the server answered: it is throttling this client,
            // not down. Calling that "can't reach the server" contradicted
            // /status for every visitor behind a busy NAT. fetchWithRetry has
            // already raised the rate-limit countdown; render the signed-out
            // shell underneath it.
            if (err?.status === 429) {
                setSystemUnreachable(false)
                setAppLoading(false)
                return
            }
            // Not "uninitialised": unknown. The shell shows a retrying
            // "can't reach the server" state instead of the setup wizard.
            setSystemUnreachable(true)
            setAppLoading(false)
        }
    }

    // `next` is a same-origin path to land on after GitHub (the landing
    // page's "Upgrade to Pro" asks for /pricing?checkout=pro); the server
    // validates it again before honouring it.
    const handleLogin = (opts = {}) => {
        const next = typeof opts?.next === 'string' && opts.next.startsWith('/') ? opts.next : null
        resetSessionExpired()
        setSessionExpired(false)
        // No OAuth credentials on this install → the redirect would dead-end on a
        // GitHub 404. Open the guided setup wizard instead. When the status fetch
        // failed (null), fall through — the server guard redirects back with
        // ?error=oauth_not_configured, which also opens the wizard.
        if (authSetupStatus && !authSetupStatus.oauthConfigured) {
            setShowGitHubSetup(true)
            return
        }
        window.location.href = next ? `${AUTH_ENDPOINTS.login}?next=${encodeURIComponent(next)}` : AUTH_ENDPOINTS.login
    }

    const handleLogout = () => signOut()

    // Listen for session expiry from the API layer
    useEffect(() => {
        const unsubscribe = onSessionExpired(() => {
            setSessionExpired(true)
            toast.warning('Your session expired. Sign in again to continue.')
        })
        return unsubscribe
    }, [toast])

    // Know whether "Sign in" can work BEFORE the user clicks it: on installs
    // without GitHub OAuth configured the click opens the guided setup wizard
    // instead of bouncing off a GitHub 404. One cheap GET, unauthenticated only.
    const authSetupChecked = useRef(false)
    useEffect(() => {
        if (MOCK_MODE || user || authSetupChecked.current) return
        if (systemInitialized === false) return // system setup screen is showing
        authSetupChecked.current = true
        let cancelled = false
        getAuthSetupStatus()
            .then((status) => {
                if (!cancelled) setAuthSetupStatus(status)
            })
            .catch(() => { /* endpoint unavailable → handleLogin falls through to the server guard */ })
        return () => { cancelled = true }
    }, [user, systemInitialized])

    // Stable across renders: ServerUnreachable restarts its timer whenever
    // this identity changes, and a new function every render meant it did.
    const checkSystemStatusRef = useRef(checkSystemStatus)
    // eslint-disable-next-line react-hooks/refs -- pin the latest closure so the stable retry below always runs the current one
    checkSystemStatusRef.current = checkSystemStatus
    const retrySystemStatus = useCallback(() => checkSystemStatusRef.current({ fromRetry: true }), [])

    const initCalled = useRef(false)
    useEffect(() => {
        // Run system-status init exactly once per mount lifetime. No cleanup reset:
        // resetting initCalled on cleanup defeated the guard under StrictMode (the
        // dev mount/cleanup/remount would run checkSystemStatus twice).
        if (initCalled.current) return
        initCalled.current = true
        mark('app:mount')
        checkSystemStatus()
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [])

    // Mark when authentication is confirmed — useful for measuring the
    // user-perceived login → first-paint window.
    useEffect(() => {
        if (user) mark('app:authed')
    }, [user])

    // Return from Stripe Checkout (?billing=success|cancel on success_url /
    // cancel_url). The subscription itself lands through the webhook, so
    // "success" is an acknowledgement, not a grant; LicensePlanSection
    // re-reads the plan on LICENSE_CHANGED.
    // Read once at mount and strip the URL; speak only once the session is
    // confirmed, so the toast lands on the authenticated shell rather than
    // on the loading screen it would otherwise vanish behind. Module-level,
    // not a ref: the shell that owns this hook remounts between the loading
    // screen and the signed-in app, and a ref would forget the outcome.
    useEffect(() => {
        const params = new URLSearchParams(window.location.search)
        const outcome = params.get('billing')
        if (outcome !== 'success' && outcome !== 'cancel') return
        pendingBillingOutcome = outcome
        params.delete('billing')
        writeQuery(params)
    }, [])
    useEffect(() => {
        if (!user || !pendingBillingOutcome) return
        const outcome = pendingBillingOutcome
        pendingBillingOutcome = null
        if (outcome === 'success') {
            toast.success('Payment received — your Pro plan activates as soon as Stripe confirms it, usually within seconds.')
            emitAppEvent(APP_EVENTS.LICENSE_CHANGED)
            // The browser is usually back before Stripe's webhook, so one
            // re-read showed Free until a manual reload. Re-reading a few
            // times over the next half minute catches the webhook landing.
            for (const delay of BILLING_RECHECK_DELAYS_MS) {
                setTimeout(() => emitAppEvent(APP_EVENTS.LICENSE_CHANGED), delay)
            }
        } else {
            toast.info?.('Checkout cancelled — nothing was charged.')
        }
    }, [user, toast])

    // Confirmation after a sign-out (handleLogout lands here with ?signed_out=1).
    useEffect(() => {
        const params = new URLSearchParams(window.location.search)
        if (params.get('signed_out') !== '1') return
        toast.success('You’re signed out. Sign in again to choose a GitHub account.')
        params.delete('signed_out')
        writeQuery(params)
    }, [toast])

    // OAuth-flow error redirects (?error=<code> from /api/auth/login|callback).
    // Every code gets a human explanation instead of a silently-stripped param;
    // oauth_not_configured opens the guided setup wizard directly.
    useEffect(() => {
        const params = new URLSearchParams(window.location.search)
        const code = params.get('error')
        if (!code || code === 'rate_limited') return // rate_limited handled by useShellChrome
        if (code === 'oauth_not_configured') {
            // eslint-disable-next-line react-hooks/set-state-in-effect -- one-shot wizard-open from URL param, mirrors the rate-limit effect in useShellChrome
            setShowGitHubSetup(true)
        } else if (AUTH_ERROR_COPY[code]) {
            const [tone, message] = AUTH_ERROR_COPY[code]
            toast[tone](message)
        } else {
            return // unknown code — leave the URL untouched for other handlers
        }
        params.delete('error')
        writeQuery(params)
    }, [toast])

    return {
        session,
        appLoading,
        systemInitialized,
        setSystemInitialized,
        systemUnreachable,
        retrySystemStatus,
        authSetupStatus,
        showGitHubSetup,
        setShowGitHubSetup,
        sessionExpired,
        setSessionExpired,
        checkAuth,
        handleLogin,
        handleLogout,
    }
}
