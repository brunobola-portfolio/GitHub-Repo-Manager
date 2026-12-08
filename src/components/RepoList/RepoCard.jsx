import { useMediaQuery } from '../../hooks/useMediaQuery'
import { memo, useEffect, useRef } from 'react'
import { motion } from 'framer-motion'
import {
	GitFork, Lock, Globe, Star,
	MoreHorizontal, CheckSquare, AlertCircle
} from 'lucide-react'
import { Badge } from '../ui/Badge'
import { Tooltip } from '../ui/Tooltip'
import { formatCompact, formatRelativeTime } from '../../utils/format'
import { TrackedDot } from '../WorkBoard/TrackedDot'
import { MigratedPill } from './MigratedPill'
import { RepoHealthBadge } from '../AI/RepoHealthBadge'
import { repoActions } from '../../actions/repoActions'
import { getLanguageColor } from '../../utils/languageColors'
import { TRANSITION, STAGGER, TAP } from '../ui/motion'

const QUICK_LIMIT = 5

const resolveValue = (val, repo) => (typeof val === 'function' ? val(repo) : val)

// The surface filter + priority sort are repo-independent, so compute them once
// at module load instead of rebuilding the array for every card on every render.
// Only the per-repo isApplicable filter stays in the render path.
const QUICK_ACTION_CANDIDATES = Object.values(repoActions)
	.filter((a) => a.surfaces.includes('quickAction'))
	.sort((a, b) => (a.quickActionPriority ?? 999) - (b.quickActionPriority ?? 999))

function RepoCardQuickActions({ repo, onAction, onOpenContextMenu }) {
	const top = QUICK_ACTION_CANDIDATES
		.filter((a) => (a.isApplicable ? a.isApplicable(repo) : true))
		.slice(0, QUICK_LIMIT)

	return (
		<div className="relative z-10 flex items-center gap-0.5 ml-auto flex-shrink-0 opacity-100 sm:opacity-0 sm:group-hover:opacity-100 sm:focus-within:opacity-100 transition-all duration-[var(--ds-duration)]">
			{top.map((a) => {
				const Icon = resolveValue(a.icon, repo)
				const label = resolveValue(a.label, repo)
				return (
					<Tooltip key={a.id} label={label}>
						<motion.button
							onClick={(e) => { e.stopPropagation(); onAction(a.id, repo) }}
							whileTap={TAP}
							className="ds-focus-ring p-2 -m-0.5 rounded-lg hover:bg-brand-50 dark:hover:bg-brand-900/20 hover:text-brand-500 transition-colors"
							aria-label={label}
						>
							<Icon className="w-4 h-4" />
						</motion.button>
					</Tooltip>
				)
			})}
			<Tooltip label="More actions">
				<motion.button
					onClick={(e) => { e.stopPropagation(); onOpenContextMenu(e) }}
					whileTap={TAP}
					className="ds-focus-ring p-2 -m-0.5 rounded-lg hover:bg-brand-50 dark:hover:bg-brand-900/20 hover:text-brand-500 transition-colors"
					aria-label="More actions"
				>
					<MoreHorizontal className="w-4 h-4" />
				</motion.button>
			</Tooltip>
		</div>
	)
}

/**
 * One repository row, rendered either as a grid card or a list row.
 *
 * Visual contract preserved verbatim from the original RepoList.jsx:
 * - Ring + border applied via inline `style` so Tailwind v4 class ordering
 *   cannot override them; context-target wins over selected.
 * - Hover lift is suppressed while a context menu is open on this card
 *   (`isContextTarget`) to avoid the card jumping under the menu.
 * - `memo` compares EVERY prop this component renders from — the rendered
 *   repo fields, the card-level UI props, `index`, the AI metadata and the
 *   callbacks. RepoGrid keeps the callbacks referentially stable, so the
 *   memo still bites; see the handlersRef block there.
 *
 * Callback contract: every handler receives the repo (or the event plus the
 * repo) as an argument, so the parent can pass one stable function for the
 * whole collection instead of one closure per card.
 *
 * Row-focus contract (`isFocused`, driven by RepoGrid's `useFocusedRow`):
 * rather than a hand-rolled ring class, the focused card's stretched select
 * button (the `absolute inset-0` control below — it already spans the
 * whole card and already carries `ds-focus-ring`) is given real DOM focus.
 * That makes the SAME `:focus-visible` CSS every other control in the app
 * uses light up here too, instead of inventing a second ring recipe — and
 * it comes with the behaviour for free: browsers only show `:focus-visible`
 * for keyboard/script-driven focus, never for a mouse click or hover, so
 * j/k never shows a ring the mouse didn't ask for.
 */
export const RepoCard = memo(function RepoCard({
	repo,
	aiMeta = null,
	viewMode,
	isSelected,
	isContextTarget,
	isFocused = false,
	onToggle,
	onAction,
	onContextMenu,
	onExplainHealth,
	onRepoClick,
	index = 0,
	skipEntranceAnimation = false,
	selectionActive = false,
}) {
	const isGrid = viewMode === 'grid'
	// On a touch screen the natural tap is "open". Tapping a card selected it,
	// raised the selection pill over the bottom nav, and opening needed a tap
	// on the (truncated) name. With a coarse pointer the card opens, the
	// checkbox selects, and once anything is selected taps toggle as before.
	const coarsePointer = useMediaQuery('(pointer: coarse)')
	const tapOpens = coarsePointer && !selectionActive && !!onRepoClick
	const selectRef = useRef(null)
	useEffect(() => {
		if (isFocused) selectRef.current?.focus()
	}, [isFocused])
	// Staggered entrance: each card lands a beat after the previous one. Capped
	// at 10 slots so a 100-repo grid never waits seconds for the tail — beyond
	// the cap the remaining cards share the final delay. Standalone usages (no
	// index) get delay 0, so they still fade in on their own.
	const entranceDelay = Math.min(index, 10) * STAGGER.fast
	// `aiMeta` is resolved once per collection by RepoGrid (one shared fetch,
	// one subscription) rather than by each card subscribing on its own.
	const handleContextMenu = (e) => onContextMenu?.(e, repo)

	// Ring + border via inline style to guarantee visibility (Tailwind v4 class-order can't override inline)
	const ringShadow = isContextTarget
		? '0 0 0 2px rgba(107, 165, 34, 0.85)'  // brand-400 ring
		: isSelected
			? '0 0 0 2px rgba(85, 131, 27, 0.9)'   // brand-500 ring
			: null

	// Neutral, theme-aware elevation from the design system (see --ds-shadow-lg).
	// The literal rgba pair this replaces was fine in light mode but the class
	// list below also carried `shadow-slate-200/40`, which tinted the *class*
	// shadow the colour of the page it falls on.
	const baseShadow = 'var(--ds-shadow-lg)'
	const stateStyle = ringShadow
		? {
			boxShadow: `${ringShadow}, ${baseShadow}`,
			borderColor: isContextTarget ? 'rgba(107, 165, 34, 0.6)' : 'transparent',
		}
		: {}

	return (
		<motion.div
			data-testid="repo-card"
			onContextMenu={handleContextMenu}
			// Windowed lists mount/unmount cards as they scroll in and out of the
			// virtualization window — replaying the entrance fade on every scroll
			// would look like a flicker, not an animation. `skipEntranceAnimation`
			// (set by RepoGrid's virtualized branch) renders the card at its final
			// state immediately instead.
			initial={skipEntranceAnimation ? false : { opacity: 0, y: 6 }}
			animate={{ opacity: 1, y: 0 }}
			exit={{ opacity: 0, y: 6, transition: TRANSITION.fast }}
			transition={{ ...TRANSITION.entrance, delay: entranceDelay }}
			style={stateStyle}
			className={`
                group relative isolate transition-all duration-[var(--ds-duration-slow)] cursor-pointer
                border
                shadow-[var(--ds-shadow-lg)]
                ds-hover-lift
                ${isContextTarget
					? isSelected
						? 'bg-brand-100/60 dark:bg-brand-900/40'
						: 'bg-brand-50/50 dark:bg-brand-900/30'
					: isSelected
						? 'bg-brand-50/50 dark:bg-brand-900/20'
						: 'bg-white/70 dark:bg-slate-800/80 border-[color:var(--ds-elevation-border)] hover:border-brand-400/60 dark:hover:border-brand-500/40'
				}
                ${isGrid ? 'rounded-2xl p-3 sm:p-4 xl:p-5 flex flex-col h-full' : 'rounded-xl p-4 flex items-center gap-4'}
                ${/* Skip layout/paint for offscreen cards — with hundreds of
                    repos only the visible rows render. `auto <estimate>` keeps
                    scrollbar geometry sane before first render, then the
                    browser remembers each card's real size. Paint containment
                    only clips DESCENDANTS to the card box (nothing inside
                    overflows it; menus/tooltips are app-level portals), the
                    card's own hover shadow is unaffected. */ ''}
                ${isGrid ? '[content-visibility:auto] [contain-intrinsic-size:auto_190px]' : '[content-visibility:auto] [contain-intrinsic-size:auto_88px]'}
            `}
		>
			{/* Stretched selection control (background layer). Clicking anywhere
			    on the card that isn't another control toggles selection — the same
			    mouse behaviour as before, but now a real, keyboard-reachable,
			    screen-reader-labelled <button> instead of a role="button" wrapper.
			    This is what removes the axe `nested-interactive` violation: the
			    title/health/action buttons below are siblings layered ABOVE this
			    overlay via z-10, not descendants of a button role. onContextMenu
			    stays on the container (not an ARIA-interactive attribute). */}
			<button
				ref={selectRef}
				type="button"
				onClick={() => (tapOpens ? onRepoClick(repo) : onToggle(repo))}
				aria-pressed={tapOpens ? undefined : isSelected}
				aria-label={`${tapOpens ? 'Open' : 'Select'} ${repo.name}${repo.private ? ' (private)' : ' (public)'}`}
				data-testid="repo-card-select"
				className={`absolute inset-0 z-0 focus:outline-none ds-focus-ring ${isGrid ? 'rounded-2xl' : 'rounded-xl'}`}
			/>

			{/* Touch: a real, 44 px select control, since the card itself opens. */}
			{tapOpens && (
				<button
					type="button"
					onClick={(e) => { e.stopPropagation(); onToggle(repo) }}
					aria-pressed={isSelected}
					aria-label={`Select ${repo.name}`}
					data-testid="repo-card-touch-select"
					className={`absolute z-20 w-11 h-11 flex items-center justify-center rounded-xl ds-focus-ring ${isGrid ? 'top-2 right-2' : 'top-1/2 -translate-y-1/2 left-1'}`}
				/>
			)}

			{/* Selection Checkbox (visual indicator only — pointer-events pass
			    through to the select control beneath) */}
			{/* In Grid: Top Right. In List: Left side, static. */}
			{isGrid ? (
				<div className={`pointer-events-none absolute top-4 right-4 z-10 transition-opacity duration-200 ${isSelected || coarsePointer ? 'opacity-100' : 'opacity-0 group-hover:opacity-100 group-focus-within:opacity-100'}`}>
					<div className={`w-5 h-5 rounded-md border flex items-center justify-center transition-colors ${isSelected ? 'bg-brand-500 border-brand-500' : 'bg-white dark:bg-slate-800 border-slate-300 dark:border-slate-600'}`}>
						{isSelected && <CheckSquare className="w-3.5 h-3.5 text-white" />}
					</div>
				</div>
			) : (
				<div className="pointer-events-none relative z-10 flex-shrink-0">
					<div className={`w-5 h-5 rounded-md border flex items-center justify-center transition-colors ${isSelected ? 'bg-brand-500 border-brand-500' : 'bg-white dark:bg-slate-800 border-slate-300 dark:border-slate-600'}`}>
						{isSelected && <CheckSquare className="w-3.5 h-3.5 text-white" />}
					</div>
				</div>
			)}

			{/* Icon & Title */}
			<div className={`flex ${isGrid ? 'flex-col items-start gap-3' : 'items-center gap-4 flex-1'}`}>
				<div className="flex items-center gap-3 w-full">
					<div className={`p-2.5 rounded-xl ${repo.private ? 'bg-amber-100 dark:bg-amber-900/20 text-amber-700 dark:text-amber-400' : 'bg-emerald-100 dark:bg-emerald-900/20 text-emerald-700 dark:text-emerald-400'}`}>
						{repo.private ? <Lock className="w-5 h-5" /> : <Globe className="w-5 h-5" />}
					</div>
					<div className="flex-1 min-w-0">
						<div className="flex items-center gap-2">
							<h3 className="font-semibold text-slate-900 dark:text-slate-100 truncate group-hover:text-brand-700 dark:group-hover:text-brand-300 transition-colors ds-font-display">
								<button type="button" onClick={(e) => { e.stopPropagation(); onRepoClick?.(repo) }}
									data-testid="repo-card-open"
									className="relative z-10 hover:underline focus:outline-none focus-visible:underline text-left truncate">
									{repo.name}
								</button>
							</h3>
							<TrackedDot repoFullName={repo.full_name} size="sm" />
							<MigratedPill fullName={repo.full_name} />
							{aiMeta?.health_score != null && (
								<RepoHealthBadge
									score={aiMeta.health_score}
									className="relative z-10"
									onClick={onExplainHealth ? () => onExplainHealth(repo) : undefined}
								/>
							)}
							{repo.archived && (
								<Badge variant="secondary" className="ds-text-micro py-0 h-5">Archived</Badge>
							)}
						</div>
						<p className="text-xs text-slate-500 dark:text-slate-400 truncate">
							{repo.owner?.login}
						</p>
					</div>
				</div>

				{/* Description */}
				{/* The base clamp was 1 while min-h reserves 2.5em, so below 640px
				    the box was 35px tall, painted a single 20px line, and cut the
				    rest — paying for a second line and then refusing to show it.
				    Grid columns are `minmax(min(--card-min-width, 100%), 1fr)`, so a
				    phone gets ONE full-width card: the widest the card ever is
				    relative to its viewport, and the worst place to clamp hardest. */}
				{isGrid && (
					<p className="w-full text-sm text-slate-600 dark:text-slate-400 line-clamp-2 xl:line-clamp-3 min-h-[2.5em] mt-1 break-words [overflow-wrap:anywhere]">
						{repo.description || <span className="italic opacity-50">No description provided</span>}
					</p>
				)}
			</div>

			{/* Stats & Meta */}
			<div className={`flex items-center flex-wrap gap-x-3 gap-y-2 text-xs text-slate-500 dark:text-slate-400 ${isGrid ? 'mt-auto pt-3 border-t border-slate-200/50 dark:border-slate-700/30' : ''}`}>
				{repo.language && (
					<div className="flex items-center gap-1.5 min-w-0">
						{/* GitHub's own linguist colour, so the dot matches what the
						    same repo shows on github.com. Shared with the Dashboard's
						    LanguageChart via src/utils/languageColors.js. */}
						<span
							className="w-2 h-2 rounded-full flex-shrink-0"
							style={{ backgroundColor: getLanguageColor(repo.language) }}
							data-testid="repo-card-language-dot"
						/>
						<span className="truncate max-w-[80px]">{repo.language}</span>
					</div>
				)}
				<div className="flex items-center gap-1 flex-shrink-0">
					<Star className="w-3.5 h-3.5" />
					{formatCompact(repo.stargazers_count)}
				</div>
				<div className="flex items-center gap-1 flex-shrink-0">
					<GitFork className="w-3.5 h-3.5" />
					{formatCompact(repo.forks_count)}
				</div>
				{isGrid && repo.open_issues_count > 0 && (
					<div className="hidden sm:flex items-center gap-1 flex-shrink-0 text-amber-500 dark:text-amber-400">
						<AlertCircle className="w-3.5 h-3.5" />
						{formatCompact(repo.open_issues_count)}
					</div>
				)}

				{/* Actions (Grid: Bottom Right, List: Right Side) */}
				<RepoCardQuickActions repo={repo} onAction={onAction} onOpenContextMenu={handleContextMenu} />
			</div>
			{isGrid && repo.pushed_at && (
				<p className="hidden lg:block text-xs text-slate-500 dark:text-slate-400 mt-1.5">
					Updated {formatRelativeTime(repo.pushed_at)}
				</p>
			)}
		</motion.div>
	)
}, (prevProps, nextProps) => {
	// Skip re-render only when every RENDERED repo field and card-level prop is
	// unchanged. Two rounds of bugs came from an incomplete list here: first the
	// omitted stars/forks/issues/language/description/pushed_at/full_name (stale
	// values after an in-place repo refresh), then the omitted CALLBACKS — a new
	// onAction/onToggle/onContextMenu never reached a card whose repo data
	// hadn't changed, so the card kept invoking a stale closure. Nothing that
	// this component reads may be left out; RepoGrid is responsible for handing
	// down stable callback identities.
	const a = prevProps.repo
	const b = nextProps.repo
	return (
		a.id === b.id &&
		a.name === b.name &&
		a.full_name === b.full_name &&
		a.owner?.login === b.owner?.login &&
		a.description === b.description &&
		a.language === b.language &&
		a.archived === b.archived &&
		a.private === b.private &&
		a.stargazers_count === b.stargazers_count &&
		a.forks_count === b.forks_count &&
		a.open_issues_count === b.open_issues_count &&
		a.pushed_at === b.pushed_at &&
		a.updated_at === b.updated_at &&
		prevProps.aiMeta === nextProps.aiMeta &&
		prevProps.viewMode === nextProps.viewMode &&
		prevProps.isSelected === nextProps.isSelected &&
		prevProps.isContextTarget === nextProps.isContextTarget &&
		prevProps.isFocused === nextProps.isFocused &&
		prevProps.skipEntranceAnimation === nextProps.skipEntranceAnimation &&
		prevProps.index === nextProps.index &&
		prevProps.onToggle === nextProps.onToggle &&
		prevProps.onAction === nextProps.onAction &&
		prevProps.onContextMenu === nextProps.onContextMenu &&
		prevProps.onExplainHealth === nextProps.onExplainHealth &&
		prevProps.onRepoClick === nextProps.onRepoClick
	)
})
