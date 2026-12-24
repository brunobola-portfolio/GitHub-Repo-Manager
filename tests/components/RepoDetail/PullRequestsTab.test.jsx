import { describe, it, expect, vi, afterEach } from 'vitest'
import { screen, waitFor, cleanup, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { PullRequestsTab } from '@/components/RepoDetail/PullRequestsTab'
import { renderWithProviders } from '../../helpers/render-with-providers'

// ConfirmModal uses a focus trap backed by real DOM APIs we don't need here.
vi.mock('@/hooks/useFocusTrap', () => ({
    useFocusTrap: () => ({ current: null })
}))

const samplePulls = [
    {
        id: 1,
        number: 42,
        title: 'Fix the thing',
        state: 'open',
        user: { login: 'octocat' },
        head: { ref: 'feature' },
        base: { ref: 'main' },
        created_at: '2026-04-10T00:00:00Z',
        html_url: 'https://github.com/owner/repo/pull/42'
    }
]

function makeApi(overrides = {}) {
    return {
        fetchPulls: vi.fn().mockResolvedValue({ data: samplePulls }),
        createPull: vi.fn().mockResolvedValue({ number: 43 }),
        mergePull: vi.fn().mockResolvedValue({ merged: true }),
        updatePull: vi.fn().mockResolvedValue({}),
        fetchBranches: vi.fn().mockResolvedValue({ data: [] }),
        ...overrides
    }
}

afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
})

describe('PullRequestsTab — accessible row structure', () => {
    it('opens via a real title button, not a role="button" row wrapper', async () => {
        const api = makeApi()
        renderWithProviders(
            <PullRequestsTab api={api} onStartReview={vi.fn()} onGenerateDescription={vi.fn()} />
        )

        // The row's primary control is now a real <button> carrying the stable
        // "Open pull request #N: <title>" name (e2e + SR selector), instead of a
        // div[role=button] wrapping the inner Merge/Close/View controls.
        const opener = await screen.findByRole('button', { name: /Open pull request #42: Fix the thing/i })
        expect(opener.tagName).toBe('BUTTON')

        // The surrounding row Card must NOT expose an interactive role or be a
        // tab stop — that nested-interactive shape is exactly what axe flagged.
        const rowCard = opener.closest('.cursor-pointer')
        expect(rowCard).not.toBeNull()
        expect(rowCard).not.toHaveAttribute('role')
        expect(rowCard).not.toHaveAttribute('tabindex')
    })

    it('clicking the title button opens the PR detail panel', async () => {
        const user = userEvent.setup()
        const api = makeApi()
        renderWithProviders(
            <PullRequestsTab api={api} onStartReview={vi.fn()} onGenerateDescription={vi.fn()} />
        )

        const opener = await screen.findByRole('button', { name: /Open pull request #42: Fix the thing/i })
        await user.click(opener)

        // Navigating to the detail panel unmounts the list, so the row opener is gone.
        await waitFor(() =>
            expect(screen.queryByRole('button', { name: /Open pull request #42/i })).not.toBeInTheDocument()
        )
    })
})

describe('PullRequestsTab — toast feedback', () => {
    it('fires a success toast when a PR is merged', async () => {
        const user = userEvent.setup()
        const api = makeApi()
        renderWithProviders(
            <PullRequestsTab api={api} onStartReview={vi.fn()} onGenerateDescription={vi.fn()} />
        )

        await waitFor(() =>
            expect(screen.getByText('Fix the thing')).toBeInTheDocument()
        )

        await user.click(screen.getByRole('button', { name: /Merge/i }))

        const dialog = await screen.findByRole('dialog')
        await user.click(within(dialog).getByRole('button', { name: /^Merge$/i }))

        await waitFor(() =>
            expect(api.mergePull).toHaveBeenCalledWith(42)
        )
        // Toast text shape now comes from prActions.merge_pr.run() — "Merged PR #42".
        expect(await screen.findByText(/Merged PR #42/)).toBeInTheDocument()
    })
})

/*
 * Regression: the tab hoisted its PR list to the app bus on every render of
 * `pulls`, including the very first one where useTabData had not resolved yet
 * (data === null → pulls === []). The cross-surface "open PR #N" bridge
 * consumed that empty pre-load emission, concluded the PR was missing and
 * toasted "Pull request #N is not in this list" even though #N was the first
 * row on screen a moment later.
 */
describe('PullRequestsTab — REPO_DETAIL_PRS_LOADED contract', () => {
    it('never emits an empty pre-load list; the first emission carries the fetched rows', async () => {
        const { onAppEvent, APP_EVENTS } = await import('@/utils/appEvents')
        const seen = []
        const off = onAppEvent(APP_EVENTS.REPO_DETAIL_PRS_LOADED, (ev) => seen.push(ev.detail))
        try {
            const api = makeApi()
            renderWithProviders(
                <PullRequestsTab api={api} onStartReview={vi.fn()} onGenerateDescription={vi.fn()} />
            )
            await waitFor(() => expect(screen.getByText('Fix the thing')).toBeInTheDocument())
            // The emission is a passive effect, so it can land just after the
            // row paints; under a loaded full-suite run it often did.
            await waitFor(() => expect(seen.length).toBeGreaterThan(0))
            expect(seen[0]).toEqual(samplePulls)
        } finally {
            off()
        }
    })
})

describe('PullRequestsTab — drafts and failures', () => {
    it('offers no Merge on a draft, which GitHub refuses to merge', async () => {
        const api = makeApi({ fetchPulls: vi.fn().mockResolvedValue({ data: [{ ...samplePulls[0], draft: true }] }) })
        renderWithProviders(<PullRequestsTab api={api} onStartReview={vi.fn()} onGenerateDescription={vi.fn()} />)
        await waitFor(() => expect(screen.getByText('Fix the thing')).toBeInTheDocument())
        expect(screen.queryByRole('button', { name: /^Merge$/i })).not.toBeInTheDocument()
        expect(screen.getByRole('button', { name: /^Close$/i })).toBeInTheDocument()
    })

    it('reports a failed merge once, as a toast, never with the raw message in a banner', async () => {
        const user = userEvent.setup()
        const api = makeApi({ mergePull: vi.fn().mockRejectedValue(new Error('raw-internal-detail')) })
        renderWithProviders(<PullRequestsTab api={api} onStartReview={vi.fn()} onGenerateDescription={vi.fn()} />)
        await waitFor(() => expect(screen.getByText('Fix the thing')).toBeInTheDocument())
        await user.click(screen.getByRole('button', { name: /Merge/i }))
        const dialog = await screen.findByRole('dialog')
        await user.click(within(dialog).getByRole('button', { name: /^Merge$/i }))
        await waitFor(() => expect(api.mergePull).toHaveBeenCalled())
        await waitFor(() => expect(screen.queryAllByRole('alert').length + screen.queryAllByRole('status').length).toBeGreaterThan(0))
        expect(screen.queryByText('raw-internal-detail')).not.toBeInTheDocument()
    })
})

describe('PullRequestsTab — an earlier success never stands next to a failure', () => {
    it('clears the "Merge #42" banner when the next action fails', async () => {
        const user = userEvent.setup()
        const api = makeApi({ updatePull: vi.fn().mockRejectedValue(new Error('nope')) })
        renderWithProviders(<PullRequestsTab api={api} onStartReview={vi.fn()} onGenerateDescription={vi.fn()} />)
        await waitFor(() => expect(screen.getByText('Fix the thing')).toBeInTheDocument())

        await user.click(screen.getByRole('button', { name: /^Merge$/i }))
        await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: /^Merge$/i }))
        expect(await screen.findByText('Merge #42')).toBeInTheDocument()

        await user.click(screen.getByRole('button', { name: /^Close$/i }))
        await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: /^Close PR$/i }))
        await waitFor(() => expect(api.updatePull).toHaveBeenCalled())
        await waitFor(() => expect(screen.queryByText('Merge #42')).not.toBeInTheDocument())
    })
})

describe('PullRequestsTab — keyboard focus', () => {
    it('moves focus into the pull request that was opened', async () => {
        const user = userEvent.setup()
        renderWithProviders(<PullRequestsTab api={makeApi()} onStartReview={vi.fn()} onGenerateDescription={vi.fn()} />)
        await user.click(await screen.findByRole('button', { name: /Open pull request #42/i }))
        // The list is gone, and with it the button that had focus.
        expect(document.activeElement).not.toBe(document.body)
        expect(document.activeElement).toHaveTextContent('Fix the thing')
    })
})
