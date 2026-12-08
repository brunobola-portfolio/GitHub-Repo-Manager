import { describe, it, expect, vi, beforeEach } from 'vitest'
import { _resetSharedGetsForTests } from '../../src/utils/sharedGet'
import { render, screen, fireEvent, within } from '@testing-library/react'

// ---------------------------------------------------------------------------
// Mock MOCK_MODE=true so LicenseBadge doesn't try to hit /api/v1/license
// ---------------------------------------------------------------------------
vi.mock('@/config', () => ({
    MOCK_MODE: true,
    API_BASE_URL: '',
}))

// Stub out LicenseBadge — it has its own unit tests and makes an async
// fetch on mount that we don't want to arrange per-test here.
vi.mock('@/components/LicenseBadge', () => ({
    default: () => null,
}))

// Mock useTheme so Header can render without a ThemeProvider. Each test
// receives the same stable `toggleTheme` spy so we can assert calls.
const toggleThemeMock = vi.fn()
vi.mock('@/hooks/useTheme', () => ({
    useTheme: () => ({
        theme: 'light',
        isDark: false,
        toggleTheme: toggleThemeMock,
        setTheme: vi.fn(),
    }),
    ThemeProvider: ({ children }) => children,
}))

// Mock useSystemHealth so tests control the reported status without
// triggering real fetches. Per-test overrides via systemHealthMock.mockReturnValue().
const systemHealthMock = vi.fn(() => ({
    status: 'ready',
    checks: { db: 'ok', session: 'ok' },
    lastCheckedAt: null,
}))
vi.mock('@/hooks/useSystemHealth', () => ({
    useSystemHealth: () => systemHealthMock(),
}))

// Mock useWorkBoardBadgeCounts so Header tests don't make fetch calls.
vi.mock('@/hooks/useWorkBoardBadgeCounts', () => ({
    useWorkBoardBadgeCounts: () => ({ count: 0, isLoading: false, refresh: vi.fn() }),
}))

// ---------------------------------------------------------------------------
// Import after mocks
// ---------------------------------------------------------------------------
const { Header } = await import('@/components/Header')

const MOCK_USER = {
    login: 'octocat',
    name: 'The Octocat',
    avatar_url: 'https://github.com/octocat.png',
}

function renderHeader(props = {}) {
    return render(
        <Header
            user={MOCK_USER}
            isMockMode={true}
            onLogin={vi.fn()}
            onLogout={vi.fn()}
            onCreateRepo={vi.fn()}
            activeView="dashboard"
            onViewChange={vi.fn()}
            onRefreshOrgs={vi.fn()}
            orgs={[]}
            syncStatus={{ lastSync: null, hasUpdates: false }}
            onReauthorize={vi.fn()}
            onOpenOrgManager={vi.fn()}
            onOpenDevToolkit={vi.fn()}
            onOpenSettings={vi.fn()}
            onImport={vi.fn()}
            onMigrationHistory={vi.fn()}
            onToggleOrgDrawer={vi.fn()}
            {...props}
        />
    )
}

beforeEach(() => {
    _resetSharedGetsForTests()
    vi.clearAllMocks()
    systemHealthMock.mockReturnValue({
        status: 'ready',
        checks: { db: 'ok', session: 'ok' },
        lastCheckedAt: null,
    })
})

describe('Header', () => {
    it('renders the Repo Manager heading', () => {
        renderHeader()
        // The brand label is rendered as <h2> (the page-level <h1> belongs
        // to each route's PageHeader). Match by role+name rather than level
        // so future tag tweaks don't churn this assertion.
        const heading = screen.getByRole('heading', { name: /repo ?manager/i })
        expect(heading).toBeInTheDocument()
    })

    it('shows all four nav buttons when authenticated', () => {
        renderHeader()
        // The desktop nav renders each label as visible text. We scope to the
        // <nav> to avoid matching the mobile bottom nav, which uses "Repos"
        // (short) rather than "Repositories".
        const nav = screen.getAllByRole('navigation').find((n) =>
            within(n).queryByText('Repositories')
        )
        expect(nav).toBeTruthy()
        expect(within(nav).getByText('Dashboard')).toBeInTheDocument()
        expect(within(nav).getByText('Repositories')).toBeInTheDocument()
        expect(within(nav).getByText('Teams')).toBeInTheDocument()
        expect(within(nav).getByText('Work Board')).toBeInTheDocument()
        // Pricing left the primary nav 2026-09-05 (2026-09-04 panel, R1): no
        // premium tool sells to you from its own toolbar. It's still
        // reachable — via the user menu's "Plans & billing" (below) and the
        // command palette — just not as a peer of Dashboard/Repositories/etc.
        expect(within(nav).queryByText('Pricing')).toBeNull()
    })

    it('keeps Pricing reachable from the user menu as "Plans & billing"', () => {
        const onViewChange = vi.fn()
        renderHeader({ onViewChange })
        fireEvent.click(screen.getByRole('button', { name: /open user menu/i }))
        const item = screen.getByRole('menuitem', { name: /plans.*billing/i })
        expect(item).toBeInTheDocument()
        fireEvent.click(item)
        expect(onViewChange).toHaveBeenCalledWith('pricing')
    })

    it('marks the active nav button with aria-current=page', () => {
        renderHeader({ activeView: 'work-board' })
        const nav = screen.getAllByRole('navigation').find((n) =>
            within(n).queryByText('Repositories')
        )
        const workBoard = within(nav).getByRole('button', { name: /work board/i })
        expect(workBoard).toHaveAttribute('aria-current', 'page')

        const dashboard = within(nav).getByRole('button', { name: /dashboard/i })
        expect(dashboard).not.toHaveAttribute('aria-current', 'page')
    })

    it('opens the user menu on click and exposes Sign out + View Profile', () => {
        renderHeader()
        const trigger = screen.getByRole('button', { name: /open user menu/i })
        fireEvent.click(trigger)
        // After click, the menu content ("Sign out" / "View Profile") should be
        // in the DOM.
        expect(screen.getByText('Sign out')).toBeInTheDocument()
        expect(screen.getByText('View Profile')).toBeInTheDocument()
        expect(screen.getByText('Settings')).toBeInTheDocument()
    })

    it('hides the system-health indicator when status is ready', () => {
        renderHeader()
        expect(screen.queryByTestId('system-health-indicator')).not.toBeInTheDocument()
    })

    it('renders an amber dot when status is degraded', () => {
        systemHealthMock.mockReturnValue({
            status: 'degraded',
            checks: { db: 'error: connection timeout', session: 'ok' },
            lastCheckedAt: new Date(),
        })
        renderHeader()
        const indicator = screen.getByTestId('system-health-indicator')
        expect(indicator).toBeInTheDocument()
        expect(indicator).toHaveAttribute('data-status', 'degraded')
        expect(indicator).toHaveAttribute('aria-label', 'System degraded')
        // Amber dot — the inner span has bg-amber-500
        const dot = indicator.querySelector('span')
        expect(dot).toHaveClass('bg-amber-500')
    })

    it('theme toggle button has an aria-label', () => {
        renderHeader()
        // isDark=false from the mock, so the label is "Switch to dark mode".
        const toggle = screen.getByRole('button', { name: /switch to dark mode/i })
        expect(toggle).toBeInTheDocument()
        fireEvent.click(toggle)
        expect(toggleThemeMock).toHaveBeenCalledTimes(1)
    })
})
