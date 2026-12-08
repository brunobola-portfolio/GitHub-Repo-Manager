import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, within } from '@testing-library/react'

const selection = {
    selectedIds: new Set(),
    toggleSelect: vi.fn(),
    selectRepos: vi.fn(),
    deselectRepos: vi.fn(),
    invertSelection: vi.fn(),
    clearSelection: vi.fn(),
}

vi.mock('../../../src/hooks/useSelection', () => ({ useSelection: () => selection }))
vi.mock('../../../src/hooks/useModal', () => ({ useModal: () => ({ openModal: vi.fn(), openModalWithData: vi.fn() }) }))
vi.mock('../../../src/hooks/useMobileBreakpoint', () => ({ useMobileBreakpoint: () => false }))
vi.mock('../../../src/hooks/useTrackedRepos', () => ({ useTrackedRepos: () => ({ repos: [], prefs: {} }) }))
vi.mock('../../../src/actions/repoActionContext', () => ({ useRepoActionContext: () => ({}) }))

const { RepoList } = await import('../../../src/components/RepoList/index.jsx')

const repos = [
    { id: 1, name: 'alpha', full_name: 'me/alpha', owner: { login: 'me' }, private: false, stargazers_count: 0, forks_count: 0, updated_at: '2026-12-01T00:00:00Z' },
    { id: 2, name: 'beta', full_name: 'me/beta', owner: { login: 'me' }, private: false, stargazers_count: 0, forks_count: 0, updated_at: '2026-12-02T00:00:00Z' },
    { id: 3, name: 'gamma', full_name: 'me/gamma', owner: { login: 'me' }, private: false, stargazers_count: 0, forks_count: 0, updated_at: '2026-12-03T00:00:00Z' },
]

/** The card's own ⋮; with a selection, the selection bar has one too. */
function openCardMenu(name) {
    const card = screen.getAllByTestId('repo-card').find((c) => within(c).queryByText(name))
    fireEvent.click(within(card).getByRole('button', { name: 'More actions' }))
}

function renderList() {
    return render(
        <RepoList repos={repos} loading={false} error={null} page={1} setPage={vi.fn()} perPage={30} onRepoClick={vi.fn()} />,
    )
}

/*
 * The ⋮ button opened the same handler as a right-click, which selects the
 * card. Opening a repo's menu then quietly changed what the bulk actions in
 * the selection bar would act on.
 */
describe('RepoList — the repo menu and the selection', () => {
    beforeEach(() => { vi.clearAllMocks() })

    it('opens the menu from ⋮ without selecting the repo', () => {
        renderList()
        openCardMenu('alpha')
        expect(selection.selectRepos).not.toHaveBeenCalled()
    })

    it('still selects the repo on a right-click, like a file manager', () => {
        renderList()
        const title = screen.getAllByText('alpha')[0]
        fireEvent.contextMenu(title)
        expect(selection.selectRepos).toHaveBeenCalledWith([1])
    })
})

describe('RepoList — which repos the menu acts on', () => {
    afterEach(() => { selection.selectedIds = new Set() })

    it('acts on its own repo when ⋮ is opened on a repo outside the selection', () => {
        selection.selectedIds = new Set([2, 3])
        renderList()
        openCardMenu('alpha')
        expect(screen.queryByText(/repositories selected/i)).not.toBeInTheDocument()
    })

    it('acts on the whole selection when its repo is part of it', () => {
        selection.selectedIds = new Set([1, 2])
        renderList()
        openCardMenu('alpha')
        expect(screen.getByText(/2 repositories selected/i)).toBeInTheDocument()
    })
})
