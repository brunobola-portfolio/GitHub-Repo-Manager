// SPDX-License-Identifier: Apache-2.0
/**
 * Boot-time maintenance janitors.
 *
 * Several housekeeping passes were written and unit-tested but never actually
 * scheduled — they only ran via manual CLI invocation. Most importantly the
 * data-retention pass (server/lib/retention.js) enforces the 365-day
 * auto-deletion of unused AI credentials that users are *emailed a promise
 * about*, so leaving it unscheduled means the promise is never kept. The same
 * applies to the gh_cache / gh_outbox / work-board undo-log purges, whose
 * tables otherwise grow without bound.
 *
 * This module wires them into two long-interval timers, mirroring the existing
 * janitor pattern (work-board-sweeper, email-retry-worker, gh-outbox-worker):
 *   - idempotent start (second call without stop is a no-op)
 *   - an initial pass fires immediately on start
 *   - timers are unref()'d so they never keep the process alive on shutdown
 *   - stop clears them (called from the graceful-shutdown path)
 *   - an overlap guard prevents a slow async retention pass from re-entering
 *
 * Cadence:
 *   - daily : retention pass (AI keys + idle Azure DevOps PATs) + gh_cache purge + resolved email-DLQ purge
 *             (heavier, low-churn)
 *   - hourly: gh_outbox succeeded-row purge + undo-log expiry (cheap, churny)
 */

import logger from './logger.js';
import db from '../db.js';
import { config } from '../config.js';
import { runRetentionPass } from './retention.js';
import { purgeOlderThan as purgeGhCache } from './gh-cache.js';
import { purgeOldSucceeded as purgeGhOutbox } from './gh-outbox.js';
import { cleanupExpired as cleanupUndoLog } from './work-board-undo-log.js';
import { runDbBackupOnce } from './db-backup.js';
import { runDigestPassOnce } from './digest-mailer.js';
import { runHealthSnapshotCaptureOnce } from './work-board-health.js';
import { reportException, reportCheckIn } from './monitoring.js';
import { purgeUnused as purgeUnusedAzureCredentials } from './azure-credentials-manager.js';
import { auditLogDirect } from './audit.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

// Sentry cron monitor for the daily pass. The timer counts from process
// start, not a wall-clock time, so the schedule is an interval; the margin
// covers a restart that delays the next tick.
export const DAILY_MONITOR_SLUG = 'daily-maintenance';
const DAILY_MONITOR_SCHEDULE = {
    schedule: { type: 'interval', value: 1, unit: 'day' },
    checkinMargin: 120,
    maxRuntime: 60,
    failureIssueThreshold: 1,
    recoveryThreshold: 1,
};

// GitHub event-ingestion tables that otherwise grow forever. Each is purged by
// its natural creation timestamp. The table list is a fixed allowlist (never
// user input), so interpolating the names into SQL is safe; only the cutoff and
// batch size are bound parameters.
const EVENT_TABLES = [
    { table: 'pr_events', column: 'created_at' },
    { table: 'issue_events', column: 'created_at' },
    { table: 'deployment_events', column: 'created_at' },
    { table: 'review_assignments', column: 'requested_at' },
    { table: 'workflow_runs', column: 'created_at' },
    // One row per tracked repo per day; the scorecard only reads the last
    // week, and a year keeps the trend.
    { table: 'work_board_health_snapshots', column: 'captured_at' },
];

const DEFAULT_EVENT_RETENTION_DAYS = 365;
const EVENT_PURGE_BATCH = 5000;

/**
 * Delete rows older than EVENT_RETENTION_DAYS from the GitHub event tables.
 * Deletes are batched (LIMIT per statement) so a large backlog never holds the
 * shared SQLite write lock long enough to stall request handlers.
 *
 * Disabled when EVENT_RETENTION_DAYS is 0, empty, or non-positive.
 *
 * @param {object}  [opts]
 * @param {object}  [opts.database]      - db handle (defaults to the app db)
 * @param {number}  [opts.retentionDays] - override the env value
 * @param {number}  [opts.batchSize]     - rows per DELETE statement
 * @returns {{ skipped: boolean, retentionDays: number, perTable: Record<string, number> }}
 */
export function purgeOldEvents({ database = db, retentionDays, batchSize = EVENT_PURGE_BATCH } = {}) {
    // Reads process.env directly rather than config.eventRetentionDays (which
    // also exists, purely for boot-time validation — see server/config.js):
    // maintenance-janitors.test.js sets/deletes this var between cases with no
    // module reset, so this needs a live read to stay in sync with the test.
    // config.js still validates the value fails fast at real boot on a typo.
    const days = retentionDays ?? parseInt(process.env.EVENT_RETENTION_DAYS ?? String(DEFAULT_EVENT_RETENTION_DAYS), 10);
    if (!Number.isFinite(days) || days <= 0) {
        return { skipped: true, retentionDays: 0, perTable: {} };
    }

    const cutoff = `-${days} days`;
    const perTable = {};
    for (const { table, column } of EVENT_TABLES) {
        let deleted = 0;
        try {
            const stmt = database.prepare(
                `DELETE FROM ${table} WHERE rowid IN (
                    SELECT rowid FROM ${table}
                    WHERE ${column} IS NOT NULL AND ${column} < datetime('now', ?)
                    LIMIT ?
                )`
            );
            for (;;) {
                const info = stmt.run(cutoff, batchSize);
                deleted += info.changes;
                if (info.changes < batchSize) break;
            }
        } catch (err) {
            logger.warn({ err, table }, '[maintenance] event purge failed');
        }
        perTable[table] = deleted;
    }
    return { skipped: false, retentionDays: days, perTable };
}

const EMAIL_DLQ_RESOLVED_RETENTION_DAYS = 30;

/**
 * Hard-delete email dead-letter rows resolved more than 30 days ago. A
 * resolved row has done its job; kept forever it is a copy of every message
 * that once failed — recipients, subjects, and for rows queued before bodies
 * were made rebuildable, the bodies themselves. Unresolved rows are never
 * touched: they are still owed. Same rule as `npm run admin:dlq:sweep`, now
 * on a schedule instead of a manual CLI.
 *
 * @param {object} [opts]
 * @param {object} [opts.database]
 * @param {number} [opts.days]
 * @returns {number} rows deleted
 */
export function purgeResolvedEmailDeadLetters({ database = db, days = EMAIL_DLQ_RESOLVED_RETENTION_DAYS } = {}) {
    const info = database.prepare(
        `DELETE FROM email_dead_letter
         WHERE resolved_at IS NOT NULL
           AND resolved_at < datetime('now', ?)`
    ).run(`-${days} days`);
    return info.changes;
}

const WEBHOOK_DEDUPE_RETENTION_DAYS = 90;

/**
 * Drop webhook dedupe rows older than 90 days. Each row only exists to
 * recognise a redelivery, and Stripe and GitHub stop redelivering within
 * days, so a row this old can never match again; kept, the table grew by
 * one row per event for as long as the install ran.
 *
 * @param {object} [opts]
 * @param {object} [opts.database]
 * @param {number} [opts.days]
 * @param {number} [opts.now] - epoch ms, for tests
 * @returns {number} rows deleted
 */
export function purgeWebhookDedupe({ database = db, days = WEBHOOK_DEDUPE_RETENTION_DAYS, now = Date.now() } = {}) {
    const info = database.prepare('DELETE FROM webhook_events WHERE processed_at < ?')
        .run(now - days * DAY_MS);
    return info.changes;
}

/**
 * Retention window for saved Azure DevOps tokens. A blank or non-numeric
 * DATA_RETENTION_DAYS falls back to 365 instead of switching deletion off;
 * only an explicit zero or negative number disables it.
 * @returns {number}
 */
export function azureRetentionDays(raw = process.env.DATA_RETENTION_DAYS) {
    const n = Number.parseInt(String(raw ?? '').trim(), 10);
    return Number.isFinite(n) ? n : 365;
}

let dailyTimer = null;
let hourlyTimer = null;

// Guards against a slow async retention pass overlapping the next daily tick
// (or the boot-time initial pass overlapping the first interval tick).
let dailyRunning = false;

/**
 * Daily pass: retention enforcement + gh_cache housekeeping + event-table
 * retention + a WAL-safe SQLite backup. Each step is isolated so one failure
 * never blocks the others.
 * @returns {Promise<{retention: object|null, ghCachePurged: number, eventsPurged: object|null, backup: object|null, skipped?: boolean}>}
 */
export async function runDailyMaintenanceOnce() {
    if (dailyRunning) {
        logger.debug('[maintenance] daily pass already running; skipping overlap');
        return { retention: null, ghCachePurged: 0, eventsPurged: null, backup: null, skipped: true };
    }
    dailyRunning = true;
    const checkInId = reportCheckIn(DAILY_MONITOR_SLUG, 'in_progress', { schedule: DAILY_MONITOR_SCHEDULE });
    // Steps whose failure loses data or breaks a promise to users: the
    // check-in is marked failed so Sentry alerts, not just a log line.
    let critical = false;
    const summary = { retention: null, ghCachePurged: 0, eventsPurged: null, emailDlqPurged: 0, backup: null, healthSnapshots: null };
    try {
        try {
            summary.retention = await runRetentionPass({});
        } catch (err) {
            logger.warn({ err }, '[maintenance] retention pass failed');
            reportException(err, { tags: { component: 'maintenance', step: 'retention' } });
            critical = true;
        }
        try {
            // Same window as the AI-credential pass: one retention promise
            // for every saved credential, not two.
            const days = azureRetentionDays();
            if (days <= 0) logger.warn({ days }, '[maintenance] DATA_RETENTION_DAYS <= 0: idle Azure DevOps tokens are kept');
            summary.azureCredentialsPurged = purgeUnusedAzureCredentials({ days, audit: auditLogDirect });
        } catch (err) {
            logger.warn({ err }, '[maintenance] azure credential purge failed');
            reportException(err, { tags: { component: 'maintenance', step: 'azure-credential-purge' } });
            critical = true;
        }
        try {
            const maxAgeDays = config.ghCacheMaxAgeDays;
            summary.ghCachePurged = purgeGhCache(maxAgeDays) || 0;
        } catch (err) {
            logger.warn({ err }, '[maintenance] gh_cache purge failed');
        }
        try {
            summary.eventsPurged = purgeOldEvents();
        } catch (err) {
            logger.warn({ err }, '[maintenance] event purge failed');
        }
        try {
            summary.emailDlqPurged = purgeResolvedEmailDeadLetters();
        } catch (err) {
            logger.warn({ err }, '[maintenance] email DLQ purge failed');
        }
        try {
            summary.webhookDedupePurged = purgeWebhookDedupe();
        } catch (err) {
            logger.warn({ err }, '[maintenance] webhook dedupe purge failed');
        }
        try {
            summary.backup = await runDbBackupOnce();
        } catch (err) {
            logger.warn({ err }, '[maintenance] db backup failed');
            reportException(err, { tags: { component: 'maintenance', step: 'db-backup' } });
            critical = true;
        }
        try {
            // G9 portfolio health scorecard: turn each tracked repo's already-
            // cached community-health score into a history point (bounded,
            // skips anything captured in the last 24h — see work-board-health.js
            // for why this never calls GitHub itself).
            summary.healthSnapshots = runHealthSnapshotCaptureOnce();
        } catch (err) {
            logger.warn({ err }, '[maintenance] health snapshot capture failed');
        }
        logger.info(summary, '[maintenance] daily pass complete');
    } finally {
        reportCheckIn(DAILY_MONITOR_SLUG, critical ? 'error' : 'ok', { checkInId, schedule: DAILY_MONITOR_SCHEDULE });
        dailyRunning = false;
    }
    return summary;
}

/**
 * Hourly pass: drop succeeded gh_outbox rows + expired undo-log rows.
 * Synchronous; both steps are isolated.
 * @returns {{ghOutboxPurged: number, undoLogPurged: number}}
 */
export function runHourlyMaintenanceOnce() {
    const summary = { ghOutboxPurged: 0, undoLogPurged: 0 };
    try {
        summary.ghOutboxPurged = purgeGhOutbox() || 0;
    } catch (err) {
        logger.warn({ err }, '[maintenance] gh_outbox purge failed');
    }
    try {
        summary.undoLogPurged = cleanupUndoLog() || 0;
    } catch (err) {
        logger.warn({ err }, '[maintenance] undo-log cleanup failed');
    }
    if (summary.ghOutboxPurged || summary.undoLogPurged) {
        logger.debug(summary, '[maintenance] hourly pass');
    }
    return summary;
}

let digestTimer = null;
// Guards a slow digest pass (many users, provider round-trips per e-mail)
// overlapping the next tick — same purpose as dailyRunning above.
let digestRunning = false;

const DIGEST_CHECK_INTERVAL_MS = HOUR_MS;

/**
 * G7 digest job tick: send every user's due opt-in digest e-mail. Cadence is
 * hourly regardless of a user's own daily/weekly frequency — hourly is the
 * check interval, not the send interval; findDueDigestUsers() (in
 * digest-mailer.js) is what actually enforces "once per period per user"
 * against each row's digest_last_sent_at. A daily check would mean a user
 * who opts in at 09:01 waits until the next day's run instead of getting
 * their first digest within the hour.
 *
 * Mirrors startKpiSnapshotJob's cadence/guard/unref pattern (work-board-
 * sweeper.js) rather than living there, since this job has nothing to do
 * with Work Board state.
 *
 * @returns {Promise<{skipped: boolean, reason?: string, sent: number, checked: number}>}
 */
export async function runDigestJobOnce() {
    if (digestRunning) {
        logger.debug('[maintenance] digest pass already running; skipping overlap');
        return { skipped: true, reason: 'overlap', sent: 0, checked: 0 };
    }
    digestRunning = true;
    try {
        const summary = await runDigestPassOnce();
        if (!summary.skipped) {
            logger.info(summary, '[maintenance] digest pass complete');
        }
        return summary;
    } catch (err) {
        logger.warn({ err }, '[maintenance] digest pass failed');
        return { skipped: true, reason: 'error', sent: 0, checked: 0 };
    } finally {
        digestRunning = false;
    }
}

/**
 * Start the digest job's own timer. Idempotent — a second call without stop
 * is a no-op. Started separately from startMaintenanceJanitors() so a
 * deployment that wants the retention/purge janitors but not e-mail (or
 * vice versa) can start them independently; server/index.js starts both.
 * @param {object} [opts]
 * @param {number} [opts.intervalMs]
 */
export function startDigestJob({ intervalMs = DIGEST_CHECK_INTERVAL_MS } = {}) {
    if (digestTimer) return;
    runDigestJobOnce().catch((err) => logger.warn({ err }, '[maintenance] initial digest pass failed'));
    digestTimer = setInterval(() => {
        runDigestJobOnce().catch((err) => logger.warn({ err }, '[maintenance] digest tick failed'));
    }, intervalMs);
    if (digestTimer.unref) digestTimer.unref();
}

/**
 * Stop the digest job's timer. Safe to call when not running.
 */
export function stopDigestJob() {
    if (digestTimer) { clearInterval(digestTimer); digestTimer = null; }
}

/**
 * Start both janitor timers. Idempotent — a second call without stop is a no-op.
 * @param {object} [opts]
 * @param {number} [opts.dailyIntervalMs]
 * @param {number} [opts.hourlyIntervalMs]
 */
export function startMaintenanceJanitors({ dailyIntervalMs = DAY_MS, hourlyIntervalMs = HOUR_MS } = {}) {
    if (dailyTimer || hourlyTimer) return;

    // Fire initial passes immediately (fire-and-forget), matching the other janitors.
    runDailyMaintenanceOnce().catch((err) => logger.warn({ err }, '[maintenance] initial daily pass failed'));
    try { runHourlyMaintenanceOnce(); } catch (err) { logger.warn({ err }, '[maintenance] initial hourly pass failed'); }

    dailyTimer = setInterval(() => {
        runDailyMaintenanceOnce().catch((err) => logger.warn({ err }, '[maintenance] daily tick failed'));
    }, dailyIntervalMs);
    hourlyTimer = setInterval(() => {
        try { runHourlyMaintenanceOnce(); } catch (err) { logger.warn({ err }, '[maintenance] hourly tick failed'); }
    }, hourlyIntervalMs);

    if (dailyTimer.unref) dailyTimer.unref();
    if (hourlyTimer.unref) hourlyTimer.unref();
}

/**
 * Stop both janitor timers. Safe to call when not running.
 */
export function stopMaintenanceJanitors() {
    if (dailyTimer) { clearInterval(dailyTimer); dailyTimer = null; }
    if (hourlyTimer) { clearInterval(hourlyTimer); hourlyTimer = null; }
}
