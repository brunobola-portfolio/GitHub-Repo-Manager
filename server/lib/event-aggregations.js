// SPDX-License-Identifier: Apache-2.0
// Copyright 2025-2026 BolaLabs Licensed under the Apache License 2.0.

/**
 * E2 — Aggregation query helpers that turn raw webhook events into useful
 * cross-repo summaries.  All functions are synchronous (better-sqlite3),
 * parameterised, and side-effect free.
 */

import db from '../db.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * THE TENANT BOUNDARY LIVES HERE. Every query over pr_events, issue_events,
 * deployment_events and review_assignments goes through one of these two
 * helpers with a scope from getEventScope (work-board-tracking.js).
 *
 * The scope decides which rows exist for this user. `repoIds` is the caller's
 * optional, client-supplied narrowing: it is ANDed on top, so it can never
 * widen the result. A missing scope throws: a caller that forgot it was about
 * to read another tenant's data.
 */
function requireScope(scope) {
    if (!scope || !Array.isArray(scope.sharedRepoIds)) {
        throw new TypeError('event scope is required (tenant boundary): pass getEventScope(userId)');
    }
}

const marks = (list) => list.map(() => '?').join(', ');

/** Rows this user may see: their own deliveries, plus shared ones they track. */
function scopeFilter(scope, repoIds, alias) {
    requireScope(scope);
    const visible = [`${alias}.ingest_user_id = ?`];
    const bindings = [scope.userId];
    if (scope.sharedPool && scope.sharedRepoIds.length > 0) {
        visible.push(`(${alias}.ingest_user_id IS NULL AND ${alias}.repo_id IN (${marks(scope.sharedRepoIds)}))`);
        bindings.push(...scope.sharedRepoIds);
    }
    let clause = ` AND (${visible.join(' OR ')})`;
    if (Array.isArray(repoIds) && repoIds.length > 0) {
        clause += ` AND ${alias}.repo_id IN (${marks(repoIds)})`;
        bindings.push(...repoIds.map(Number));
    }
    return { clause, bindings };
}

/**
 * For the "mine" lists, which already filter by GitHub login: a shared event
 * needs no tracked repo, because the login names this user.
 */
function personalFilter(scope, alias) {
    requireScope(scope);
    return {
        clause: ` AND (${alias}.ingest_user_id = ?${scope.sharedPool ? ` OR ${alias}.ingest_user_id IS NULL` : ''})`,
        bindings: [scope.userId],
    };
}

/**
 * A repo wired to both the shared endpoint and a personal URL has its events
 * stored once per owner. Keep the first row of each PR or issue.
 */
function uniqueItems(rows, numberKey) {
    const seen = new Set();
    return rows.filter((row) => {
        const key = `${row.repoFullName}#${row[numberKey]}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
    });
}

function daysSince(isoDate) {
    const ms = Date.now() - new Date(isoDate).getTime();
    return ms / (1000 * 60 * 60 * 24);
}

function hoursSince(isoDate) {
    const ms = Date.now() - new Date(isoDate).getTime();
    return ms / (1000 * 60 * 60);
}

// ---------------------------------------------------------------------------
// listMyPendingReviews
// ---------------------------------------------------------------------------

/**
 * PRs awaiting MY review across all repos.
 *
 * @param {object} opts
 * @param {string} opts.reviewerLogin — GitHub login of the viewing user
 * @param {number} [opts.limit=100]
 * @returns {Array<{ repoFullName, prNumber, title, authorLogin, requestedAt, ageHours }>}
 */
export function listMyPendingReviews({ reviewerLogin, limit = 100, scope }) {
    const { clause, bindings } = personalFilter(scope, 'ra');
    if (!reviewerLogin) return [];

    // Pull the latest pr_event title/author via correlated lookups scoped to
    // each assignment's (repo_id, pr_number) — uses idx_pr_events_repo_pr. The
    // previous LEFT JOIN derived the "latest event per (repo, pr)" across ALL
    // pr_events first (a cross-tenant full scan, O(total events)); this bounds
    // the work to the reviewer's own pending slice instead.
    const rows = db.prepare(`
        SELECT
            ra.repo_full_name   AS repoFullName,
            ra.pr_number        AS prNumber,
            (
                SELECT pe.title FROM pr_events pe
                WHERE pe.repo_id = ra.repo_id AND pe.pr_number = ra.pr_number
                  AND pe.ingest_user_id IS ra.ingest_user_id
                ORDER BY pe.id DESC LIMIT 1
            )                   AS title,
            (
                SELECT pe.author_login FROM pr_events pe
                WHERE pe.repo_id = ra.repo_id AND pe.pr_number = ra.pr_number
                  AND pe.ingest_user_id IS ra.ingest_user_id
                ORDER BY pe.id DESC LIMIT 1
            )                   AS authorLogin,
            ra.requested_at     AS requestedAt
        FROM review_assignments ra
        WHERE ra.reviewer_login = ?
          AND ra.state = 'pending'
          ${clause}
        ORDER BY ra.requested_at DESC
        LIMIT ?
    `).all(reviewerLogin, ...bindings, limit);

    return uniqueItems(rows, 'prNumber').map(r => ({
        ...r,
        ageHours: r.requestedAt ? Math.round(hoursSince(r.requestedAt) * 10) / 10 : null,
    }));
}

// ---------------------------------------------------------------------------
// listStalePRs
// ---------------------------------------------------------------------------

/**
 * Open PRs — opened > N days ago AND no close event yet.
 *
 * @param {object} opts
 * @param {number} [opts.staleAfterDays=7]
 * @param {number[]} [opts.repoIds]
 * @param {object} opts.scope — getEventScope(userId)
 * @param {number} [opts.limit=50]
 * @returns {Array<{ repoFullName, prNumber, title, authorLogin, openedAt, ageDays }>}
 */
export function listStalePRs({ staleAfterDays = 7, repoIds, limit = 50, scope } = {}) {
    const { clause, bindings } = scopeFilter(scope, repoIds, 'pe_open');
    const cutoff = new Date(Date.now() - staleAfterDays * 24 * 60 * 60 * 1000).toISOString();

    // GitHub sends action='closed' for both merged and unmerged closes (no
    // action='merged' row exists). A PR is "open" iff the latest lifecycle
    // event for its (repo_id, pr_number) is anything other than 'closed' —
    // which covers opened, reopened, and any future lifecycle actions.
    // Using MAX(id) as the tiebreaker is safe: our insert order matches event
    // chronology and the id column is autoincrement.
    const rows = db.prepare(`
        SELECT
            pe_open.repo_full_name  AS repoFullName,
            pe_open.pr_number       AS prNumber,
            pe_open.title           AS title,
            pe_open.author_login    AS authorLogin,
            pe_open.created_at      AS openedAt
        FROM pr_events pe_open
        WHERE pe_open.action = 'opened'
          AND pe_open.created_at <= ?
          ${clause}
          AND (
              SELECT pe_last.action
              FROM pr_events pe_last
              WHERE pe_last.repo_id   = pe_open.repo_id
                AND pe_last.pr_number = pe_open.pr_number
                AND pe_last.ingest_user_id IS pe_open.ingest_user_id
              ORDER BY pe_last.id DESC
              LIMIT 1
          ) != 'closed'
        ORDER BY pe_open.created_at ASC
        LIMIT ?
    `).all(cutoff, ...bindings, limit);

    return uniqueItems(rows, 'prNumber').map(r => ({
        ...r,
        ageDays: r.openedAt ? Math.round(daysSince(r.openedAt) * 10) / 10 : null,
    }));
}

// ---------------------------------------------------------------------------
// listMyOpenIssues
// ---------------------------------------------------------------------------

/**
 * Issues assigned to me with no close event.
 *
 * @param {object} opts
 * @param {string} opts.assigneeLogin
 * @param {number} [opts.limit=100]
 * @returns {Array<{ repoFullName, issueNumber, title, labels, openedAt, ageDays }>}
 */
export function listMyOpenIssues({ assigneeLogin, limit = 100, scope }) {
    const { clause, bindings } = personalFilter(scope, 'ie_open');
    if (!assigneeLogin) return [];

    // issue_events stores assignee_logins as JSON; we use LIKE for a simple
    // parameterised contains check (login can't contain % so this is safe).
    const rows = db.prepare(`
        SELECT
            ie_open.repo_full_name  AS repoFullName,
            ie_open.issue_number    AS issueNumber,
            ie_open.title           AS openedTitle,
            ie_open.assignee_logins AS rawAssignees,
            ie_open.labels          AS rawLabels,
            ie_open.created_at      AS openedAt,
            (
                SELECT ie2.assignee_logins
                FROM issue_events ie2
                WHERE ie2.repo_id       = ie_open.repo_id
                  AND ie2.issue_number  = ie_open.issue_number
                  AND ie2.ingest_user_id IS ie_open.ingest_user_id
                ORDER BY ie2.id DESC
                LIMIT 1
            ) AS latestAssignees,
            (
                SELECT ie3.labels
                FROM issue_events ie3
                WHERE ie3.repo_id       = ie_open.repo_id
                  AND ie3.issue_number  = ie_open.issue_number
                  AND ie3.ingest_user_id IS ie_open.ingest_user_id
                ORDER BY ie3.id DESC
                LIMIT 1
            ) AS latestLabels,
            (
                SELECT ie4.title
                FROM issue_events ie4
                WHERE ie4.repo_id       = ie_open.repo_id
                  AND ie4.issue_number  = ie_open.issue_number
                  AND ie4.ingest_user_id IS ie_open.ingest_user_id
                  AND ie4.title IS NOT NULL
                ORDER BY ie4.id DESC
                LIMIT 1
            ) AS latestTitle
        FROM issue_events ie_open
        WHERE ie_open.action = 'opened'
          AND ie_open.assignee_logins LIKE ?
          ${clause}
          AND NOT EXISTS (
              SELECT 1 FROM issue_events ie_close
              WHERE ie_close.repo_id      = ie_open.repo_id
                AND ie_close.issue_number = ie_open.issue_number
                AND ie_close.ingest_user_id IS ie_open.ingest_user_id
                AND ie_close.action       = 'closed'
          )
        ORDER BY ie_open.created_at ASC
        LIMIT ?
    `).all(`%"${assigneeLogin}"%`, ...bindings, limit);

    return uniqueItems(rows, 'issueNumber').map(r => {
        // Verify the login is actually in the JSON array (not a substring match)
        let assignees = [];
        try { assignees = JSON.parse(r.latestAssignees || r.rawAssignees || '[]'); } catch { /* empty */ }
        if (!assignees.includes(assigneeLogin)) return null;

        let labels = [];
        try { labels = JSON.parse(r.latestLabels || r.rawLabels || '[]'); } catch { /* empty */ }

        return {
            repoFullName: r.repoFullName,
            issueNumber: r.issueNumber,
            title: r.latestTitle || r.openedTitle || null,
            labels,
            openedAt: r.openedAt,
            ageDays: r.openedAt ? Math.round(daysSince(r.openedAt) * 10) / 10 : null,
        };
    }).filter(Boolean);
}

// ---------------------------------------------------------------------------
// deployFrequency (DORA)
// ---------------------------------------------------------------------------

/**
 * DORA deploy frequency — count of 'success' deployment_events in a time
 * window, bucketed by day.
 *
 * @param {object} opts
 * @param {string} [opts.environment='production']
 * @param {Date}   [opts.since]  — default 30 days ago
 * @param {number[]} [opts.repoIds]
 * @param {object} opts.scope — getEventScope(userId)
 * @returns {{ totalDeployments, perDay: Array<{ date, count }> }}
 */
export function deployFrequency({ environment = 'production', since, repoIds, scope } = {}) {
    const sinceDate = since instanceof Date ? since : new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    const { clause, bindings } = scopeFilter(scope, repoIds, 'de');

    const rows = db.prepare(`
        SELECT
            DATE(created_at) AS date,
            COUNT(*)         AS count
        FROM deployment_events de
        WHERE state       = 'success'
          AND environment = ?
          AND created_at  >= ?
          ${clause}
        GROUP BY DATE(created_at)
        ORDER BY date ASC
    `).all(environment, sinceDate.toISOString(), ...bindings);

    const totalDeployments = rows.reduce((sum, r) => sum + r.count, 0);
    return {
        totalDeployments,
        perDay: rows.map(r => ({ date: r.date, count: r.count })),
    };
}

// ---------------------------------------------------------------------------
// leadTimeForChanges (DORA)
// ---------------------------------------------------------------------------

/**
 * DORA change lead time — "the amount of time it takes for a change to go
 * from committed to version control to deployed in production" (dora.dev).
 *
 * A pull_request webhook carries no commit timestamps, so the change starts
 * at the earliest moment we observe it: the PR being opened. It ends at the
 * first successful deployment to `environment` of the same repository at or
 * after the merge — the deploy that shipped it.
 *
 * When no merged PR in the window was followed by a deployment (a repo that
 * deploys outside GitHub Deployments, or none yet), the metric falls back to
 * PR opened → merged and says so in `basis`, so the UI never presents a PR
 * cycle time under the DORA name without a label.
 *
 * @param {object} opts
 * @param {string} [opts.environment='production']
 * @param {Date}   [opts.since]
 * @param {number[]} [opts.repoIds]
 * @param {object} opts.scope — getEventScope(userId)
 * @returns {{ sampleSize, medianHours, p50, p90, basis: 'deployed'|'merged'|null, prCycle: { sampleSize, p50, p90 } }}
 */
export function leadTimeForChanges({ environment = 'production', since, repoIds, scope } = {}) {
    const sinceDate = since instanceof Date ? since : new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    const { clause, bindings } = scopeFilter(scope, repoIds, 'pe_close');

    // One row per merged PR closed in the window: when it opened, when it
    // merged, and the first successful deploy of that repo after the merge.
    const rows = db.prepare(`
        SELECT
            pe_open.created_at  AS openedAt,
            pe_close.created_at AS closedAt,
            (
                SELECT MIN(de.created_at)
                FROM deployment_events de
                WHERE de.repo_id     = pe_close.repo_id
                  AND de.environment = ?
                  AND de.state       = 'success'
                  AND de.created_at >= pe_close.created_at
                  AND de.ingest_user_id IS pe_close.ingest_user_id
            ) AS deployedAt
        FROM pr_events pe_close
        JOIN pr_events pe_open
          ON pe_open.repo_id    = pe_close.repo_id
         AND pe_open.pr_number  = pe_close.pr_number
         AND pe_open.action     = 'opened'
         AND pe_open.ingest_user_id IS pe_close.ingest_user_id
        WHERE pe_close.action   = 'closed'
          AND pe_close.merged   = 1
          AND pe_close.created_at >= ?
          ${clause}
    `).all(environment, sinceDate.toISOString(), ...bindings);

    const percentiles = (hours) => {
        const sorted = hours.filter(h => h >= 0).sort((a, b) => a - b);
        if (sorted.length === 0) return { sampleSize: 0, p50: null, p90: null };
        const p = (pct) => Math.round(sorted[Math.max(0, Math.ceil(pct * sorted.length) - 1)] * 10) / 10;
        return { sampleSize: sorted.length, p50: p(0.5), p90: p(0.9) };
    };
    const HOUR = 1000 * 60 * 60;

    const prCycle = percentiles(rows.map(r => (new Date(r.closedAt) - new Date(r.openedAt)) / HOUR));
    const deployed = percentiles(rows.filter(r => r.deployedAt).map(r => (new Date(r.deployedAt) - new Date(r.openedAt)) / HOUR));
    const chosen = deployed.sampleSize > 0 ? deployed : prCycle;
    const basis = deployed.sampleSize > 0 ? 'deployed' : (prCycle.sampleSize > 0 ? 'merged' : null);

    return {
        sampleSize: chosen.sampleSize,
        medianHours: chosen.p50,
        p50: chosen.p50,
        p90: chosen.p90,
        basis,
        prCycle,
    };
}

/**
 * Deployment environments seen in the window, busiest first — so a team whose
 * production environment is called "prod" or "live" can pick it instead of
 * seeing an empty DORA tab under a hard-coded "production".
 */
export function deploymentEnvironments({ since, repoIds, scope } = {}) {
    const sinceDate = since instanceof Date ? since : new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    const { clause, bindings } = scopeFilter(scope, repoIds, 'de');
    return db.prepare(`
        SELECT environment AS name, COUNT(*) AS deployments
        FROM deployment_events de
        WHERE environment IS NOT NULL
          AND created_at >= ?
          ${clause}
        GROUP BY environment
        ORDER BY deployments DESC, environment ASC
        LIMIT 20
    `).all(sinceDate.toISOString(), ...bindings);
}

// ---------------------------------------------------------------------------
// listTechDebtIssues
// ---------------------------------------------------------------------------

const DEFAULT_DEBT_LABELS = [
    'tech-debt',
    'technical-debt',
    'technical debt',
    'debt',
    'refactor',
    'refactoring',
    'code-smell',
    'cleanup',
];

/**
 * Open issues that carry any of the configured "debt" labels. Uses the latest
 * snapshot per (repo, issue_number) so re-labelled or re-opened issues are
 * reflected correctly.
 *
 * @param {object} opts
 * @param {string[]} [opts.labels] — label names (case-insensitive)
 * @param {number[]} [opts.repoIds]
 * @param {object} opts.scope — getEventScope(userId)
 * @param {number} [opts.limit=100]
 * @returns {Array<{ repoFullName, issueNumber, title, labels, openedAt, ageDays, assignees }>}
 */
export function listTechDebtIssues({ labels, repoIds, limit = 100, scope } = {}) {
    const wanted = (Array.isArray(labels) && labels.length > 0 ? labels : DEFAULT_DEBT_LABELS)
        .map(l => String(l).toLowerCase());
    const { clause, bindings } = scopeFilter(scope, repoIds, 'ie');

    // The inner "latest row per issue" carries the same boundary, so it is a
    // bounded indexed scan instead of a scan of every tenant's events.
    const inner = scopeFilter(scope, repoIds, 'ie_latest');

    // Latest row per (repo_id, issue_number). We filter in JS because labels
    // are stored as JSON text; this runs against the already-small result set.
    const rows = db.prepare(`
        SELECT
            ie.repo_full_name  AS repoFullName,
            ie.repo_id         AS repoId,
            ie.issue_number    AS issueNumber,
            ie.title           AS title,
            ie.author_login    AS authorLogin,
            ie.assignee_logins AS rawAssignees,
            ie.labels          AS rawLabels,
            (
                SELECT MIN(ie2.created_at)
                FROM issue_events ie2
                WHERE ie2.repo_id      = ie.repo_id
                  AND ie2.issue_number = ie.issue_number
                  AND ie2.action       = 'opened'
                  AND ie2.ingest_user_id IS ie.ingest_user_id
            ) AS openedAt
        FROM issue_events ie
        WHERE ie.id IN (
            SELECT MAX(ie_latest.id)
            FROM issue_events ie_latest
            WHERE 1 = 1 ${inner.clause}
            GROUP BY ie_latest.ingest_user_id, ie_latest.repo_id, ie_latest.issue_number
        )
          AND NOT EXISTS (
              SELECT 1 FROM issue_events ie_close
              WHERE ie_close.repo_id      = ie.repo_id
                AND ie_close.issue_number = ie.issue_number
                AND ie_close.action       = 'closed'
                AND ie_close.ingest_user_id IS ie.ingest_user_id
          )
          ${clause}
        ORDER BY openedAt ASC
    `).all(...inner.bindings, ...bindings);

    const matched = [];
    for (const r of uniqueItems(rows, 'issueNumber')) {
        let lbls = [];
        try { lbls = JSON.parse(r.rawLabels || '[]'); } catch { /* empty */ }
        const lower = lbls.map(l => String(l).toLowerCase());
        if (!lower.some(l => wanted.includes(l))) continue;

        let assignees = [];
        try { assignees = JSON.parse(r.rawAssignees || '[]'); } catch { /* empty */ }

        matched.push({
            repoFullName: r.repoFullName,
            issueNumber: r.issueNumber,
            title: r.title || null,
            labels: lbls,
            authorLogin: r.authorLogin || null,
            assignees,
            openedAt: r.openedAt,
            ageDays: r.openedAt ? Math.round(daysSince(r.openedAt) * 10) / 10 : null,
        });
        if (matched.length >= limit) break;
    }
    return matched;
}

/**
 * Count of open debt-labelled issues grouped by repo — used by the Tech Debt
 * tab to show hotspots.
 */
export function techDebtHotspots({ labels, repoIds, scope } = {}) {
    // Forward the scope: this delegates, so forgetting it here would be the
    // same tenant leak one call deeper.
    const items = listTechDebtIssues({ labels, repoIds, limit: 1000, scope });
    const byRepo = new Map();
    for (const it of items) {
        const prev = byRepo.get(it.repoFullName) || { repoFullName: it.repoFullName, count: 0, oldestAgeDays: 0 };
        prev.count += 1;
        if (it.ageDays != null && it.ageDays > prev.oldestAgeDays) prev.oldestAgeDays = it.ageDays;
        byRepo.set(it.repoFullName, prev);
    }
    return Array.from(byRepo.values()).sort((a, b) => b.count - a.count);
}

// ---------------------------------------------------------------------------
// changeFailureRate (DORA)
// ---------------------------------------------------------------------------

/**
 * DORA change failure rate — ratio of failed deployments over total deployment
 * attempts in a window. GitHub sends a status row for every state transition,
 * so we dedupe on `deployment_id` taking the LAST state reached.
 *
 * @param {object} opts
 * @param {string} [opts.environment='production']
 * @param {Date}   [opts.since]  — default 30 days ago
 * @param {number[]} [opts.repoIds]
 * @param {object} opts.scope — getEventScope(userId)
 * @returns {{ total, failed, successful, rate }}  — rate is 0..1 (null if total=0)
 */
export function changeFailureRate({ environment = 'production', since, repoIds, scope } = {}) {
    const sinceDate = since instanceof Date ? since : new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    const { clause, bindings } = scopeFilter(scope, repoIds, 'de_outer');

    // For each deployment_id, the final recorded state in the window.
    const rows = db.prepare(`
        SELECT state
        FROM deployment_events de_outer
        WHERE environment = ?
          AND created_at  >= ?
          ${clause}
          AND id = (
              SELECT MAX(id)
              FROM deployment_events de_inner
              WHERE de_inner.deployment_id = de_outer.deployment_id
                AND de_inner.environment   = de_outer.environment
                AND de_inner.ingest_user_id IS de_outer.ingest_user_id
          )
    `).all(environment, sinceDate.toISOString(), ...bindings);

    const total = rows.length;
    if (total === 0) {
        return { total: 0, failed: 0, successful: 0, rate: null };
    }
    const failed = rows.filter(r => r.state === 'failure' || r.state === 'error').length;
    const successful = rows.filter(r => r.state === 'success').length;
    return {
        total,
        failed,
        successful,
        rate: Math.round((failed / total) * 1000) / 1000,
    };
}

// ---------------------------------------------------------------------------
// meanTimeToRecovery (DORA)
// ---------------------------------------------------------------------------

/**
 * DORA MTTR — for each failure event, measure the time until the next
 * success event on the same (repo_id, environment). Returns median/p50/p90
 * in hours. Failures with no subsequent success in the window are excluded.
 *
 * @param {object} opts
 * @param {string} [opts.environment='production']
 * @param {Date}   [opts.since]
 * @param {number[]} [opts.repoIds]
 * @param {object} opts.scope — getEventScope(userId)
 * @returns {{ sampleSize, medianHours, p50, p90, unresolved }}
 */
export function meanTimeToRecovery({ environment = 'production', since, repoIds, scope } = {}) {
    const sinceDate = since instanceof Date ? since : new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    const { clause, bindings } = scopeFilter(scope, repoIds, 'de_fail');

    const rows = db.prepare(`
        SELECT
            de_fail.repo_id        AS repoId,
            de_fail.created_at     AS failedAt,
            (
                SELECT MIN(de_ok.created_at)
                FROM deployment_events de_ok
                WHERE de_ok.repo_id     = de_fail.repo_id
                  AND de_ok.environment = de_fail.environment
                  AND de_ok.state       = 'success'
                  AND de_ok.created_at  >  de_fail.created_at
                  AND de_ok.ingest_user_id IS de_fail.ingest_user_id
            ) AS recoveredAt
        FROM deployment_events de_fail
        WHERE de_fail.environment = ?
          AND de_fail.created_at  >= ?
          AND de_fail.state IN ('failure', 'error')
          ${clause}
    `).all(environment, sinceDate.toISOString(), ...bindings);

    const unresolved = rows.filter(r => !r.recoveredAt).length;
    const hours = rows
        .filter(r => r.recoveredAt)
        .map(r => (new Date(r.recoveredAt) - new Date(r.failedAt)) / (1000 * 60 * 60))
        .filter(h => h >= 0)
        .sort((a, b) => a - b);

    if (hours.length === 0) {
        return { sampleSize: 0, medianHours: null, p50: null, p90: null, unresolved };
    }

    const p = (pct) => {
        const idx = Math.ceil(pct * hours.length) - 1;
        return Math.round(hours[Math.max(0, idx)] * 10) / 10;
    };

    return {
        sampleSize: hours.length,
        medianHours: p(0.5),
        p50: p(0.5),
        p90: p(0.9),
        unresolved,
    };
}

// ---------------------------------------------------------------------------
// listMyOpenPRs
// ---------------------------------------------------------------------------

/**
 * Open PRs authored by ME (newest first). Mirrors listMyPendingReviews
 * shape so the inbox aggregator can dedupe a PR that appears in both
 * "needs my review" and "my PRs" by canonical key.
 *
 * @param {object} opts
 * @param {string} opts.authorLogin
 * @param {number} [opts.limit=100]
 * @returns {Array<{ repoFullName, prNumber, title, authorLogin, openedAt, ageHours }>}
 */
export function listMyOpenPRs({ authorLogin, limit = 100, scope } = {}) {
    const { clause, bindings } = personalFilter(scope, 'pe_open');
    if (!authorLogin) return [];

    // GitHub sends action='closed' for both merged and unmerged closes (no
    // action='merged' row exists). A PR is "open" iff the latest lifecycle
    // event for its (repo_id, pr_number) is anything other than 'closed' —
    // which covers opened, reopened, and any future lifecycle actions.
    const rows = db.prepare(`
        SELECT
            pe_open.repo_full_name AS repoFullName,
            pe_open.pr_number      AS prNumber,
            pe_open.title          AS title,
            pe_open.author_login   AS authorLogin,
            pe_open.created_at     AS openedAt
        FROM pr_events pe_open
        WHERE pe_open.action = 'opened'
          AND pe_open.author_login = ?
          ${clause}
          AND (
              SELECT pe_last.action
              FROM pr_events pe_last
              WHERE pe_last.repo_id   = pe_open.repo_id
                AND pe_last.pr_number = pe_open.pr_number
                AND pe_last.ingest_user_id IS pe_open.ingest_user_id
              ORDER BY pe_last.id DESC
              LIMIT 1
          ) != 'closed'
        ORDER BY pe_open.created_at DESC
        LIMIT ?
    `).all(authorLogin, ...bindings, limit);

    return uniqueItems(rows, 'prNumber').map(r => ({
        ...r,
        ageHours: r.openedAt ? Math.round(hoursSince(r.openedAt) * 10) / 10 : null,
    }));
}

// ---------------------------------------------------------------------------
// reviewLoadByReviewer
// ---------------------------------------------------------------------------

/**
 * PR review load fairness — count of completed vs pending reviews per reviewer.
 *
 * @param {object} opts
 * @param {Date}   [opts.since]
 * @param {number[]} [opts.repoIds]
 * @param {object} opts.scope — getEventScope(userId)
 * @returns {Array<{ reviewerLogin, reviewsSubmitted, reviewsPending }>}
 */
export function reviewLoadByReviewer({ since, repoIds, scope } = {}) {
    const sinceDate = since instanceof Date ? since : new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    const { clause, bindings } = scopeFilter(scope, repoIds, 'ra');

    const rows = db.prepare(`
        SELECT
            reviewer_login      AS reviewerLogin,
            SUM(CASE WHEN state IN ('completed', 'pr_closed', 'dismissed') THEN 1 ELSE 0 END) AS reviewsSubmitted,
            SUM(CASE WHEN state = 'pending' THEN 1 ELSE 0 END) AS reviewsPending
        FROM review_assignments ra
        WHERE requested_at >= ?
          ${clause}
        GROUP BY reviewer_login
        ORDER BY reviewsPending DESC, reviewsSubmitted DESC
    `).all(sinceDate.toISOString(), ...bindings);

    return rows.map(r => ({
        reviewerLogin: r.reviewerLogin,
        reviewsSubmitted: r.reviewsSubmitted,
        reviewsPending: r.reviewsPending,
    }));
}
