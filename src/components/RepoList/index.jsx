import { useEffect, useState } from 'react'
import { useSelection } from '../../hooks/useSelection'
import { useModal } from '../../hooks/useModal'
import { useRepoFiltering } from '../../hooks/useRepoFiltering'
import { useMobileBreakpoint } from '../../hooks/useMobileBreakpoint'
import { runAction } from '../../actions/runAction'
import { repoActions } from '../../actions/repoActions'
import { useRepoActionContext } from '../../actions/repoActionContext'
import RepoContextMenu from '../RepoContextMenu'
import { RepoFilterBar } from './RepoFilterBar'
import { RepoGrid } from './RepoGrid'
import { RepoPagination } from './RepoPagination'
import { SelectionBar } from './SelectionBar'
import { SelectionSheet } from './SelectionSheet'
import { LoadingState, ErrorState, EmptyState } from './RepoStates'

/**
 * Orchestrator for the repos browser view. Owns:
 * - selection + modal contexts (global, not per-child)
 * - context-menu coordinates and its action dispatcher
 * - view mode (grid/list)
 * - pagination prev/next bounds
 *
 * Filter/search state lives in `useRepoFiltering`. All presentation is
 * delegated to the sibling components in this folder.
 */
export function RepoList({
	repos,
	loading,
	error,
	errorInfo,
	page,
	setPage,
	perPage,
	totalPages,
	onLoadAllPages,
	allPagesLoaded = false,
	onRefresh,
	onRepoClick,
	onLogin,
	initialFilters,
	initialSort,
}) {
	const { selectedIds, toggleSelect, selectRepos, deselectRepos, invertSelection, clearSelection } = useSelection()
	const { openModal, openModalWithData } = useModal()
	const ctx = useRepoActionContext()
	const dispatch = (actionId, target) => runAction(actionId, target, ctx, repoActions)
	const isMobile = useMobileBreakpoint()
	const [sheetOpen, setSheetOpen] = useState(false)
	const [viewMode, setViewMode] = useState('grid') // 'grid' | 'list'
	const [repoMenu, setRepoMenu] = useState(null) // { repo, x, y }

	const {
		searchQuery, setSearchQuery,
		isAISearch, setIsAISearch,
		isSearchingAI, aiSearchError,
		typeFilter, setTypeFilter,
		visibilityFilter, setVisibilityFilter,
		languageFilter, setLanguageFilter,
		sortBy, setSortBy,
		availableLanguages,
		filteredRepos,
		hasActiveFilters,
		clearAllFilters,
		applyFilters,
	} = useRepoFiltering(repos, { ...initialFilters, sort: initialSort })

	const allFilteredSelected = filteredRepos.length > 0 && filteredRepos.every(r => selectedIds.has(r.id))
	const someFilteredSelected = filteredRepos.some(r => selectedIds.has(r.id)) && !allFilteredSelected

	const handleSelectAll = () => {
		if (allFilteredSelected) {
			deselectRepos(filteredRepos.map(r => r.id))
		} else {
			selectRepos(filteredRepos.map(r => r.id))
		}
	}

	const handleInvertSelection = () => {
		invertSelection(filteredRepos.map(r => r.id))
	}

	const handleContextMenu = (e, repo) => {
		e.preventDefault()
		// A right-click selects the card, like a file manager (never deselects).
		// The ⋮ button is a plain click: the menu acts on its own repo, so
		// opening it must not change what the bulk actions apply to.
		if (e.type === 'contextmenu' && !selectedIds.has(repo.id)) {
			selectRepos([repo.id])
		}
		setRepoMenu({ repo, x: e.clientX, y: e.clientY })
	}

	// Reset context menu when filtered repos change
	useEffect(() => {
		// eslint-disable-next-line react-hooks/set-state-in-effect
		setRepoMenu(null)
	}, [filteredRepos])

	const canGoBack = page > 1
	const canGoNext = totalPages ? page < totalPages : repos.length === perPage

	return (
		<div className="flex flex-col gap-6 relative min-h-[600px] h-full">
			<RepoFilterBar
				allFilteredSelected={allFilteredSelected}
				someFilteredSelected={someFilteredSelected}
				hasActiveFilters={hasActiveFilters}
				onSelectAll={handleSelectAll}
				onInvertSelection={handleInvertSelection}
				onClearSelection={clearSelection}
				searchQuery={searchQuery}
				setSearchQuery={setSearchQuery}
				isAISearch={isAISearch}
				setIsAISearch={setIsAISearch}
				isSearchingAI={isSearchingAI}
				aiSearchError={aiSearchError}
				viewMode={viewMode}
				setViewMode={setViewMode}
				typeFilter={typeFilter}
				setTypeFilter={setTypeFilter}
				visibilityFilter={visibilityFilter}
				setVisibilityFilter={setVisibilityFilter}
				languageFilter={languageFilter}
				setLanguageFilter={setLanguageFilter}
				availableLanguages={availableLanguages}
				onRefresh={onRefresh}
				loading={loading}
				clearAllFilters={clearAllFilters}
				totalCount={repos.length}
				filteredCount={filteredRepos.length}
				pagedSearch={!!searchQuery && !isAISearch && !allPagesLoaded && (totalPages || 1) > 1}
				onSearchAllPages={onLoadAllPages}
				sortBy={sortBy}
				setSortBy={setSortBy}
				onApplySavedView={applyFilters}
			/>

			{/* Content Area */}
			{loading ? (
				<LoadingState />
			) : error ? (
				<ErrorState error={error} errorInfo={errorInfo} onRefresh={onRefresh} onLogin={onLogin} />
			) : filteredRepos.length === 0 ? (
				<EmptyState
					hasRepos={repos.length > 0}
					onCreateRepo={() => openModal('showCreateRepo')}
					onImport={() => openModal('showMigrationWizard')}
					onClearFilters={clearAllFilters}
					pagedSearch={!!searchQuery && !isAISearch && !allPagesLoaded && (totalPages || 1) > 1}
					onSearchAllPages={onLoadAllPages}
				/>
			) : (
				// Reserve the strip the floating selection bar rests in, the way the
				// pagination block already does, so it never covers a card.
				<div className={selectedIds.size > 0 ? 'pb-24' : ''}>
				<RepoGrid
					repos={filteredRepos}
					viewMode={viewMode}
					isSearchingAI={isSearchingAI}
					selectedIds={selectedIds}
					contextTargetId={repoMenu?.repo?.id}
					onToggle={toggleSelect}
					onAction={dispatch}
					onContextMenu={handleContextMenu}
					onExplainHealth={(repo) => openModalWithData('showRepoInsights', { repo, initialTab: 'quality' })}
					onRepoClick={onRepoClick}
				/>
				</div>
			)}

			{/* Pagination */}
			{!loading && filteredRepos.length > 0 && (
				<RepoPagination
					visibleCount={filteredRepos.length}
					page={page}
					totalPages={totalPages}
					canGoBack={canGoBack}
					canGoNext={canGoNext}
					onPrev={() => setPage(page - 1)}
					onNext={() => setPage(page + 1)}
					loading={loading}
				/>
			)}

			{/* Floating Selection Bar (desktop) / Sheet trigger + sheet (mobile) */}
			{isMobile ? (
				<>
					{selectedIds.size > 0 && !sheetOpen && (
						<button
							type="button"
							onClick={() => setSheetOpen(true)}
							className="fixed bottom-[calc(56px+1rem+var(--safe-area-inset-bottom,0px))] left-1/2 -translate-x-1/2 z-[var(--ds-z-popover)] flex items-center gap-2 px-4 min-h-11 bg-slate-900/90 text-white rounded-full ds-elevation-overlay ds-focus-ring"
						>
							<span className="text-sm font-medium">{selectedIds.size} selected</span>
							<span className="text-xs">— tap for actions</span>
						</button>
					)}
					<SelectionSheet
						isOpen={sheetOpen}
						repos={repos.filter((r) => selectedIds.has(r.id))}
						onAction={(actionId, target) => {
							setSheetOpen(false)
							dispatch(actionId, target)
						}}
						onClose={() => setSheetOpen(false)}
					/>
				</>
			) : (
				<SelectionBar
					repos={repos.filter((r) => selectedIds.has(r.id))}
					onAction={dispatch}
					onClear={clearSelection}
					onSelectAll={() => selectRepos(filteredRepos.map(r => r.id))}
				/>
			)}

			{/* Context Menu */}
			{repoMenu && (
				<RepoContextMenu
					repo={repoMenu.repo}
					// Batch mode only when this repo is part of the selection. The ⋮
					// button does not select, so a menu opened on an unselected repo
					// must act on that repo, never on a selection it is not in.
					selectedRepos={selectedIds.size > 1 && selectedIds.has(repoMenu.repo.id) ? repos.filter(r => selectedIds.has(r.id)) : []}
					x={repoMenu.x}
					y={repoMenu.y}
					onClose={() => setRepoMenu(null)}
					onAction={(actionId, target) => {
						setRepoMenu(null)
						return dispatch(actionId, target)
					}}
				/>
			)}
		</div>
	)
}
