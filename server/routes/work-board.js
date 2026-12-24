// SPDX-License-Identifier: Apache-2.0
// Copyright 2025-2026 BolaLabs Licensed under the Apache License 2.0.

/**
 * Cross-Repo Work Board API — E2 aggregation endpoints.
 *
 * Tier gating (2026-07-18 rebalance — "nearly everything free"):
 *   Free — every endpoint, including DORA metrics (deploy-freq, lead-time,
 *          change-failure-rate, mttr, /dora, /dora.csv). All read-only
 *          git-history/webhook aggregation — commodity, no marginal $ cost,
 *          so a tier paywall was never protecting anything but revenue.
 *
 * All endpoints require an authenticated session.
 *
 * Read endpoints implement a three-tier fallback:
 *   1. Per-user cache (`work_board_cache`, 5 min TTL) — fastest path.
 *   2. Live GitHub search — fetched cross-repo, results cached.
 *   3. Webhook-local aggregation — authoritative dedup source.
 *
 * Response envelope always includes `meta` describing provenance:
 *   { source: 'cache' | 'live' | 'merged' | 'webhook',
 *     fetchedAt, cacheExpiresAt?, liveFetchError?, requiresWebhook? }
 */

import express from 'express';
import { requireAuth, errorResponse, safeError } from '../middleware/auth.js';
import {
    listMyPendingReviews,
    listStalePRs,
    listMyOpenIssues,
    deployFrequency,
    leadTimeForChanges,
    reviewLoadByReviewer,
    changeFailureRate,
    meanTimeToRecovery,
    deploymentEnvironments,
    listTechDebtIssues,
    techDebtHotspots,
} from '../lib/event-aggregations.js';
import { getCached, putCached } from '../lib/work-board-cache.js';
import {
    fetchMyPendingReviews,
    fetchStalePRs,
    fetchMyOpenIssues,
    fetchTechDebtIssues,
} from '../lib/work-board-github.js';
import { filterOutSnoozed } from '../lib/work-board-snooze.js';
import { applyTrackedFilter } from '../lib/work-board-filter.js';
import { getSnapshots } from '../lib/work-board-kpi-snapshots.js';
import { todayISO } from '../lib/dates.js';
import db from '../db.js';
import { getEventScope, getTrackedRepos } from '../lib/work-board-tracking.js';
import { communityHealthService } from '../community-health-service.js';
import {
    getLatestSnapshot,
    isSnapshotFresh,
    getWeekOverWeekDelta,
    captureHealthSnapshot,
    failingChecksFromRecommendations,
} from '../lib/work-board-health.js';
import logger from '../lib/logger.js';

const router = express.Router();

const CACHE_TTL_SECONDS = 300;

// ---------------------------------------------------------------------------
// Helper — parse a comma-separated ?repoIds=1,2,3 query param
// ---------------------------------------------------------------------------
function parseRepoIds(raw) {
    if (!raw) return undefined;
    const ids = String(raw)
        .split(',')
        .map(s => Number.parseInt(s.trim(), 10))
        .filter(n => Number.isFinite(n) && n > 0);
    return ids.length > 0 ? ids : undefined;
}

// ---------------------------------------------------------------------------
// Helper — clamp a client ?limit= into [1, max]
//
// A bare Math.min() is not a bound: SQLite reads a negative LIMIT as "no
// limit", and better-sqlite3 binds NaN as NULL, which it reads the same way.
// `?limit=-1` and `?limit=abc` therefore both returned the entire table.
// Mirrors clampPerPage (routes/repos/_shared.js), which has the floor.
// ---------------------------------------------------------------------------
function clampLimit(value, defaultVal, max) {
    return Math.min(Math.max(Number.parseInt(value, 10) || defaultVal, 1), max);
}

// ---------------------------------------------------------------------------
// Helper — has this user's GitHub webhook ever delivered an event?
//
// GitHub webhook ingestion writes pr_events / issue_events / deployment_events
// — NOT `webhook_events`, which is the Stripe idempotency ledger. A self-hosted
// deploy with working GitHub webhooks but no Stripe traffic must still report
// "connected", so probe the actual GitHub event tables. Cheap EXISTS probes
// (index/rowid-driven, short-circuiting), never COUNT(*).
// ---------------------------------------------------------------------------
//
// Another customer's deliveries say nothing about this one's setup. Events from
// a self-hosted instance's shared endpoint count for everybody on it.
function isWebhookConnected(userId) {
    try {
        const { sharedPool } = getEventScope(userId);
        const mine = `ingest_user_id = @userId${sharedPool ? ' OR ingest_user_id IS NULL' : ''}`;
        const row = db.prepare(
            `SELECT 1 WHERE EXISTS (SELECT 1 FROM pr_events WHERE ${mine})
                        OR EXISTS (SELECT 1 FROM issue_events WHERE ${mine})
                        OR EXISTS (SELECT 1 FROM deployment_events WHERE ${mine})`
        ).get({ userId: userId ?? null });
        return !!row;
    } catch {
        // A table may be absent on an older/partial deploy — treat as not connected.
        return false;
    }
}

// ---------------------------------------------------------------------------
// Shared helper — resolve data for a tab using cache → live → webhook fallback.
//
// Contract:
//   - If cache is fresh, return cached payload with source: 'cache'.
//   - If no token is available, return webhook data with source: 'webhook'.
//   - Else call live fetcher:
//       - If webhook data is non-empty, prefer it (stricter dedup) but mark
//         the response source: 'merged' and refresh the cache with webhook
//         data (so subsequent webhook-down scenarios serve deduped results).
//       - Otherwise use live items and mark source: 'live'.
//   - If the live fetcher throws, fall back to webhook data and expose the
//     error via meta.liveFetchError (do not surface raw error to clients in
//     prod — fetcher messages are already safe as they come from our code).
// ---------------------------------------------------------------------------
// The cache key carries every parameter that shapes the result. Keyed on the
// type alone, a tech-debt request filtered to two repos could be answered with
// the unfiltered list cached a minute earlier, and limit=200 with a 50-row one.
function tabCacheKey(queryType, params = {}) {
    const parts = Object.keys(params).sort()
        .filter((k) => params[k] !== undefined && params[k] !== null)
        .map((k) => `${k}=${Array.isArray(params[k]) ? params[k].join(',') : params[k]}`);
    return parts.length ? `${queryType}|${parts.join('&')}` : queryType;
}

// Concurrent misses for the same user and key share one live fetch. The
// Header badge and the dashboard grid ask for the same lists at mount, and
// GitHub's Search API allows 30 requests a minute.
const liveInFlight = new Map();

async function resolveTabData({ userId, queryType, cacheParams, token, webhookData, fetcher, fetchArgs, liveSkipReason }) {
    const cacheKey = tabCacheKey(queryType, cacheParams);
    // Webhook aggregation is a SQL scan; run it only on the paths that use it,
    // never on a cache hit.
    let webhookMemo;
    const loadWebhook = () => {
        if (webhookMemo === undefined) webhookMemo = typeof webhookData === 'function' ? webhookData() : webhookData;
        return webhookMemo;
    };

    if (userId) {
        const cached = getCached(userId, cacheKey);
        if (cached?.isFresh) {
            return {
                data: cached.payload,
                meta: {
                    source: 'cache',
                    fetchedAt: cached.fetchedAt,
                    cacheExpiresAt: cached.expiresAt,
                },
            };
        }
    }

    if (liveSkipReason) {
        return {
            data: loadWebhook(),
            meta: { source: 'webhook', fetchedAt: new Date(), liveSkipReason },
        };
    }

    if (!token) {
        return {
            data: loadWebhook(),
            meta: { source: 'webhook', fetchedAt: new Date() },
        };
    }

    try {
        const flightKey = userId ? `${userId}:${cacheKey}` : null;
        let flight = flightKey ? liveInFlight.get(flightKey) : undefined;
        if (!flight) {
            flight = (async () => {
                const live = await fetcher({ token, ...(fetchArgs || {}) });
                const liveItems = Array.isArray(live?.items) ? live.items : [];
                const webhookItems = loadWebhook();
                const webhookIsEmpty = !Array.isArray(webhookItems) || webhookItems.length === 0;
                const effective = webhookIsEmpty ? liveItems : webhookItems;
                if (userId) putCached(userId, cacheKey, effective, null, CACHE_TTL_SECONDS);
                return { effective, source: webhookIsEmpty ? 'live' : 'merged' };
            })();
            if (flightKey) {
                liveInFlight.set(flightKey, flight);
                flight.then(() => liveInFlight.delete(flightKey), () => liveInFlight.delete(flightKey));
            }
        }
        const { effective, source } = await flight;

        return {
            data: effective,
            meta: {
                source,
                fetchedAt: new Date(),
                cacheExpiresAt: new Date(Date.now() + CACHE_TTL_SECONDS * 1000),
            },
        };
    } catch (err) {
        return {
            data: loadWebhook(),
            meta: {
                source: 'webhook',
                fetchedAt: new Date(),
                liveFetchError: err?.message || 'live fetch failed',
            },
        };
    }
}

// ---------------------------------------------------------------------------
// GET /api/v1/work-board/my-reviews  (Free+)
// ---------------------------------------------------------------------------
router.get('/my-reviews', requireAuth, async (req, res) => {
    try {
        const reviewerLogin = req.session?.userLogin || null;
        if (!reviewerLogin) {
            return errorResponse(res, 400, 'GitHub login not found in session');
        }
        const limit = clampLimit(req.query.limit, 100, 200);
        const { data, meta } = await resolveTabData({
            userId: req.session?.userId,
            queryType: 'my_reviews',
            cacheParams: { limit },
            token: req.session?.accessToken,
            webhookData: () => listMyPendingReviews({ reviewerLogin, limit, scope: getEventScope(req.session?.userId) }),
            fetcher: fetchMyPendingReviews,
            fetchArgs: { login: reviewerLogin, limit },
        });
        const includeSnoozed = req.query.includeSnoozed === '1';
        const snoozeFiltered = (includeSnoozed || !req.session?.userId)
            ? data
            : filterOutSnoozed({ userId: req.session.userId, items: data, itemType: 'pr' });
        const finalData = applyTrackedFilter(req.session?.userId, snoozeFiltered);
        res.json({ data: finalData, meta: { ...meta, webhookConnected: isWebhookConnected(req.session?.userId) } });
    } catch (err) {
        errorResponse(res, 500, safeError(err, 'Failed to fetch pending reviews'));
    }
});

// ---------------------------------------------------------------------------
// GET /api/v1/work-board/my-issues   (Free+)
// ---------------------------------------------------------------------------
router.get('/my-issues', requireAuth, async (req, res) => {
    try {
        const assigneeLogin = req.session?.userLogin || null;
        if (!assigneeLogin) {
            return errorResponse(res, 400, 'GitHub login not found in session');
        }
        const limit = clampLimit(req.query.limit, 100, 200);
        const { data, meta } = await resolveTabData({
            userId: req.session?.userId,
            queryType: 'my_issues',
            cacheParams: { limit },
            token: req.session?.accessToken,
            webhookData: () => listMyOpenIssues({ assigneeLogin, limit, scope: getEventScope(req.session?.userId) }),
            fetcher: fetchMyOpenIssues,
            fetchArgs: { login: assigneeLogin, limit },
        });
        const includeSnoozed = req.query.includeSnoozed === '1';
        const snoozeFiltered = (includeSnoozed || !req.session?.userId)
            ? data
            : filterOutSnoozed({ userId: req.session.userId, items: data, itemType: 'issue' });
        const finalData = applyTrackedFilter(req.session?.userId, snoozeFiltered);
        res.json({ data: finalData, meta });
    } catch (err) {
        errorResponse(res, 500, safeError(err, 'Failed to fetch open issues'));
    }
});

// ---------------------------------------------------------------------------
// GET /api/v1/work-board/stale-prs   (all tiers — read-only dashboard)
// ---------------------------------------------------------------------------
router.get('/stale-prs', requireAuth, async (req, res) => {
    try {
        const staleAfterDays = Math.max(
            1,
            Number.parseInt(req.query.staleAfterDays || '7', 10),
        );
        const repoIds = parseRepoIds(req.query.repoIds);
        const limit = clampLimit(req.query.limit, 50, 200);
        // Server-derived tenant boundary — see getEventScope.
        const scope = getEventScope(req.session?.userId);

        // Live search uses author:<login>; it can't replicate per-repo filtering
        // so we only invoke it when no repoIds filter was supplied.
        const reviewerLogin = req.session?.userLogin || null;

        const { data, meta } = await resolveTabData({
            userId: req.session?.userId,
            queryType: 'stale_prs',
            cacheParams: { limit, staleAfterDays, repoIds },
            token: reviewerLogin ? req.session?.accessToken : null,
            webhookData: () => listStalePRs({ staleAfterDays, repoIds, limit, scope }),
            fetcher: fetchStalePRs,
            fetchArgs: { login: reviewerLogin, staleAfterDays, limit },
            liveSkipReason: repoIds ? 'repo_ids_filter' : undefined,
        });
        const includeSnoozed = req.query.includeSnoozed === '1';
        const snoozeFiltered = (includeSnoozed || !req.session?.userId)
            ? data
            : filterOutSnoozed({ userId: req.session.userId, items: data, itemType: 'pr' });
        const finalData = applyTrackedFilter(req.session?.userId, snoozeFiltered);
        res.json({ data: finalData, meta });
    } catch (err) {
        errorResponse(res, 500, safeError(err, 'Failed to fetch stale PRs'));
    }
});

// ---------------------------------------------------------------------------
// GET /api/v1/work-board/review-load (all tiers — read-only dashboard)
// ---------------------------------------------------------------------------
router.get('/review-load', requireAuth, (req, res) => {
    try {
        const repoIds = parseRepoIds(req.query.repoIds);
        const since = req.query.since ? new Date(req.query.since) : undefined;
        // Server-derived tenant boundary — see getEventScope.
        const scope = getEventScope(req.session?.userId);
        const data = reviewLoadByReviewer({ since, repoIds, scope });
        const isEmpty = !Array.isArray(data) || data.length === 0;
        res.json({
            data,
            meta: {
                source: 'webhook',
                fetchedAt: new Date(),
                requiresWebhook: isEmpty,
            },
        });
    } catch (err) {
        errorResponse(res, 500, safeError(err, 'Failed to fetch review load'));
    }
});

// ---------------------------------------------------------------------------
// GET /api/v1/work-board/deploy-freq (Free — DORA metrics, 2026-07-18 rebalance)
// ---------------------------------------------------------------------------
router.get('/deploy-freq', requireAuth, (req, res) => {
    try {
        const environment = req.query.environment || 'production';
        const repoIds = parseRepoIds(req.query.repoIds);
        const since = req.query.since ? new Date(req.query.since) : undefined;
        // Server-derived tenant boundary — see getEventScope.
        const scope = getEventScope(req.session?.userId);
        const data = deployFrequency({ environment, since, repoIds, scope });
        res.json({ data });
    } catch (err) {
        errorResponse(res, 500, safeError(err, 'Failed to fetch deploy frequency'));
    }
});

// ---------------------------------------------------------------------------
// GET /api/v1/work-board/lead-time   (Free — DORA metrics, 2026-07-18 rebalance)
// ---------------------------------------------------------------------------
router.get('/lead-time', requireAuth, (req, res) => {
    try {
        const repoIds = parseRepoIds(req.query.repoIds);
        const since = req.query.since ? new Date(req.query.since) : undefined;
        // Server-derived tenant boundary — see getEventScope.
        const scope = getEventScope(req.session?.userId);
        const environment = req.query.environment || 'production';
        const data = leadTimeForChanges({ environment, since, repoIds, scope });
        res.json({ data });
    } catch (err) {
        errorResponse(res, 500, safeError(err, 'Failed to fetch lead time'));
    }
});

// ---------------------------------------------------------------------------
// GET /api/v1/work-board/change-failure-rate   (Free — DORA metrics, 2026-07-18 rebalance)
// ---------------------------------------------------------------------------
router.get('/change-failure-rate', requireAuth, (req, res) => {
    try {
        const environment = req.query.environment || 'production';
        const repoIds = parseRepoIds(req.query.repoIds);
        const since = req.query.since ? new Date(req.query.since) : undefined;
        // Server-derived tenant boundary — see getEventScope.
        const scope = getEventScope(req.session?.userId);
        const data = changeFailureRate({ environment, since, repoIds, scope });
        res.json({ data });
    } catch (err) {
        errorResponse(res, 500, safeError(err, 'Failed to fetch change failure rate'));
    }
});

// ---------------------------------------------------------------------------
// GET /api/v1/work-board/mttr    (Free — DORA metrics, 2026-07-18 rebalance)
// ---------------------------------------------------------------------------
router.get('/mttr', requireAuth, (req, res) => {
    try {
        const environment = req.query.environment || 'production';
        const repoIds = parseRepoIds(req.query.repoIds);
        const since = req.query.since ? new Date(req.query.since) : undefined;
        // Server-derived tenant boundary — see getEventScope.
        const scope = getEventScope(req.session?.userId);
        const data = meanTimeToRecovery({ environment, since, repoIds, scope });
        res.json({ data });
    } catch (err) {
        errorResponse(res, 500, safeError(err, 'Failed to fetch MTTR'));
    }
});

// ---------------------------------------------------------------------------
// GET /api/v1/work-board/dora     (Free — combined DORA summary, 2026-07-18 rebalance)
// ---------------------------------------------------------------------------
router.get('/dora', requireAuth, (req, res) => {
    try {
        const environment = req.query.environment || 'production';
        const repoIds = parseRepoIds(req.query.repoIds);
        const since = req.query.since ? new Date(req.query.since) : undefined;

        // Server-derived tenant boundary — see getEventScope.
        const scope = getEventScope(req.session?.userId);
        const deploy = deployFrequency({ environment, since, repoIds, scope });
        const lead = leadTimeForChanges({ environment, since, repoIds, scope });
        const cfr = changeFailureRate({ environment, since, repoIds, scope });
        const mttr = meanTimeToRecovery({ environment, since, repoIds, scope });

        const isEmpty = (deploy?.totalDeployments || 0) === 0
            && (lead?.sampleSize || 0) === 0
            && (cfr?.total || 0) === 0
            && (mttr?.sampleSize || 0) === 0;

        res.json({
            data: {
                environment,
                windowStart: (since || new Date(Date.now() - 30 * 24 * 60 * 60 * 1000)).toISOString(),
                deployFrequency: deploy,
                leadTime: lead,
                changeFailureRate: cfr,
                mttr,
                environments: deploymentEnvironments({ since, repoIds, scope }),
            },
            meta: {
                source: 'webhook',
                fetchedAt: new Date(),
                requiresWebhook: isEmpty,
            },
        });
    } catch (err) {
        errorResponse(res, 500, safeError(err, 'Failed to fetch DORA summary'));
    }
});

// ---------------------------------------------------------------------------
// GET /api/v1/work-board/dora.csv  (Free — CSV export, 2026-07-18 rebalance)
// ---------------------------------------------------------------------------
function csvEscape(v) {
    if (v == null) return '';
    const s = String(v);
    if (/[",\n\r]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
    return s;
}

router.get('/dora.csv', requireAuth, (req, res) => {
    try {
        const environment = req.query.environment || 'production';
        const repoIds = parseRepoIds(req.query.repoIds);
        const since = req.query.since ? new Date(req.query.since) : undefined;

        // Server-derived tenant boundary — see getEventScope.
        const scope = getEventScope(req.session?.userId);
        const deploy = deployFrequency({ environment, since, repoIds, scope });
        const lead = leadTimeForChanges({ environment, since, repoIds, scope });
        const cfr = changeFailureRate({ environment, since, repoIds, scope });
        const mttr = meanTimeToRecovery({ environment, since, repoIds, scope });

        const headerRows = [
            ['metric', 'value'],
            ['environment', environment],
            ['total_deployments_30d', deploy.totalDeployments],
            ['lead_time_p50_hours', lead.p50],
            ['lead_time_p90_hours', lead.p90],
            ['lead_time_sample_size', lead.sampleSize],
            ['lead_time_basis', lead.basis === 'deployed' ? 'pr_opened_to_first_successful_deploy' : lead.basis === 'merged' ? 'pr_opened_to_merged' : ''],
            ['change_failure_rate', cfr.rate],
            ['change_failures', cfr.failed],
            ['change_failure_total', cfr.total],
            ['failed_deployment_recovery_p50_hours', mttr.p50],
            ['failed_deployment_recovery_p90_hours', mttr.p90],
            ['failed_deployment_recovery_sample_size', mttr.sampleSize],
            ['failed_deployments_unrecovered', mttr.unresolved],
            [],
            ['date', 'successful_deployments'],
            ...deploy.perDay.map(p => [p.date, p.count]),
        ];

        const csv = headerRows
            .map(row => row.map(csvEscape).join(','))
            .join('\r\n');

        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader(
            'Content-Disposition',
            `attachment; filename="dora-${environment}-${todayISO()}.csv"`,
        );
        res.send(csv);
    } catch (err) {
        errorResponse(res, 500, safeError(err, 'Failed to export DORA CSV'));
    }
});

// ---------------------------------------------------------------------------
// GET /api/v1/work-board/tech-debt  (all tiers) — debt-labelled issues
// ---------------------------------------------------------------------------
router.get('/tech-debt', requireAuth, async (req, res) => {
    try {
        const repoIds = parseRepoIds(req.query.repoIds);
        const limit = clampLimit(req.query.limit, 100, 500);
        const labels = req.query.labels
            ? String(req.query.labels).split(',').map(s => s.trim()).filter(Boolean)
            : undefined;
        // Server-derived tenant boundary — see getEventScope.
        const scope = getEventScope(req.session?.userId);
        const hotspots = techDebtHotspots({ labels, repoIds, scope });

        // Only use live fallback when no per-repo filtering is requested —
        // GitHub search cannot scope to our internal repoIds.
        const { data: items, meta } = await resolveTabData({
            userId: req.session?.userId,
            queryType: 'tech_debt',
            cacheParams: { limit, labels, repoIds },
            token: req.session?.accessToken,
            webhookData: () => listTechDebtIssues({ labels, repoIds, limit, scope }),
            fetcher: fetchTechDebtIssues,
            fetchArgs: { labels, limit },
            liveSkipReason: repoIds ? 'repo_ids_filter' : undefined,
        });

        // hotspots stay webhook-sourced even when items come from live —
        // they're a summary of stored event history, not a reproducible search.
        const includeSnoozed = req.query.includeSnoozed === '1';
        const snoozeFiltered = (includeSnoozed || !req.session?.userId)
            ? items
            : filterOutSnoozed({ userId: req.session.userId, items, itemType: 'issue' });
        const filteredItems = applyTrackedFilter(req.session?.userId, snoozeFiltered);
        res.json({ data: { items: filteredItems, hotspots }, meta });
    } catch (err) {
        errorResponse(res, 500, safeError(err, 'Failed to fetch tech debt'));
    }
});

// ---------------------------------------------------------------------------
// GET /api/v1/work-board/kpi-snapshots  (Free+)
// ---------------------------------------------------------------------------
router.get('/kpi-snapshots', requireAuth, (req, res) => {
    try {
        const raw = parseInt(req.query.days, 10);
        const days = Number.isFinite(raw) && raw >= 1 ? Math.min(raw, 30) : 7;
        const data = getSnapshots(db, req.session.userId, days);
        res.json({ data });
    } catch (e) {
        errorResponse(res, 500, safeError(e, 'Failed to fetch KPI snapshots'));
    }
});

// ---------------------------------------------------------------------------
// GET /api/v1/work-board/health  (Free — portfolio health scorecard, G9)
//
// Ranked, trended view over the existing per-repo community-health score
// (server/community-health-service.js) for every tracked repository: last
// known score, its failing checks, and the week-over-week delta computed
// from server/lib/work-board-health.js's snapshot history. No new scoring
// logic — this only aggregates and persists a score that already exists.
//
// Gated exactly like DORA (requireAuth only, no requireTier): read-only
// aggregation over data already fetched under the user's own token, no
// marginal cost to protect behind a paywall.
//
// Live GitHub checks are bounded per request (HEALTH_LIVE_CHECK_CAP): a
// tracked repo with no snapshot yet, or a stale (>24h) one, gets a fresh
// on-demand check — capped so a portfolio of hundreds of tracked repos can't
// turn one page load into hundreds of GitHub API calls. Repos beyond the cap
// simply report their last known score (possibly null) until the next visit
// or the daily background capture (maintenance-janitors.js) catches up.
// ---------------------------------------------------------------------------
const HEALTH_LIVE_CHECK_CAP = 5;

router.get('/health', requireAuth, async (req, res) => {
    try {
        const userId = req.session.userId;
        const token = req.session?.accessToken;
        const { items: tracked } = getTrackedRepos(userId, { limit: 500 });

        if (tracked.length === 0) {
            return res.json({ data: { repos: [] }, meta: { source: 'none', fetchedAt: new Date() } });
        }

        // The cap bounds ATTEMPTS, not successes: counting only successes let
        // a run of failing repos (revoked access, renamed) walk the whole
        // tracked list, one GitHub call chain each. The capped checks run
        // together; one after another they were ~20 round trips deep.
        const due = [];
        if (token) {
            for (const t of tracked) {
                if (due.length >= HEALTH_LIVE_CHECK_CAP) break;
                const [owner, repo] = t.repo_full_name.split('/');
                if (owner && repo && !isSnapshotFresh(getLatestSnapshot(userId, t.repo_full_name))) {
                    due.push({ repoFullName: t.repo_full_name, owner, repo });
                }
            }
        }
        const outcomes = await Promise.all(due.map(async ({ repoFullName, owner, repo }) => {
            try {
                const analysis = await communityHealthService.analyzeRepository(owner, repo, token);
                communityHealthService.cacheResults(analysis.repoId, analysis.metrics, analysis.recommendations, userId);
                captureHealthSnapshot(userId, repoFullName, analysis.metrics.healthScore, failingChecksFromRecommendations(analysis.recommendations));
                return true;
            } catch (err) {
                logger.warn({ err, repoFullName }, '[work-board-health] on-demand check failed');
                return false;
            }
        }));
        const liveChecksUsed = outcomes.filter(Boolean).length;

        const repos = [];
        for (const t of tracked) {
            const repoFullName = t.repo_full_name;
            const snapshot = getLatestSnapshot(userId, repoFullName);

            repos.push({
                repoFullName,
                score: snapshot ? snapshot.score : null,
                failingChecks: snapshot ? (JSON.parse(snapshot.failing_checks || '[]')) : [],
                lastCheckedAt: snapshot ? snapshot.captured_at : null,
                delta: getWeekOverWeekDelta(userId, repoFullName),
            });
        }

        // Ranked: highest score first; repos never checked yet (score: null)
        // sink to the bottom rather than sorting as if score 0.
        repos.sort((a, b) => {
            if (a.score == null && b.score == null) return 0;
            if (a.score == null) return 1;
            if (b.score == null) return -1;
            return b.score - a.score;
        });

        res.json({
            data: { repos },
            meta: { source: 'mixed', fetchedAt: new Date(), liveChecksUsed },
        });
    } catch (err) {
        errorResponse(res, 500, safeError(err, 'Failed to fetch portfolio health'));
    }
});

export default router;
