// @vitest-environment node
/**
 * Proves the data-lifecycle janitors are wired: retention pass + gh_cache /
 * gh_outbox / undo-log purges run on a schedule (not just via manual CLI), the
 * timers are unref()'d, start is idempotent, stop clears them, and one failing
 * step never blocks the others.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';

const runRetentionPass = vi.fn(async () => ({ checked: 0, warned: 0, purged: 0, skipped: 0 }));
const purgeGhCache = vi.fn(() => 5);
const purgeGhOutbox = vi.fn(() => 3);
const cleanupUndoLog = vi.fn(() => 2);
const runDbBackupOnce = vi.fn(async () => ({ skipped: false, destPath: '/tmp/manager-x.db', pruned: 0 }));

// A real in-memory SQLite handle stands in for the app db: exercises the actual
// event-purge SQL, and keeps runDailyMaintenanceOnce's purge step harmless.
const testDb = new Database(':memory:');
testDb.exec(`
    CREATE TABLE pr_events (id INTEGER PRIMARY KEY, created_at DATETIME);
    CREATE TABLE issue_events (id INTEGER PRIMARY KEY, created_at DATETIME);
    CREATE TABLE deployment_events (id INTEGER PRIMARY KEY, created_at DATETIME);
    CREATE TABLE review_assignments (id INTEGER PRIMARY KEY, requested_at DATETIME);
    CREATE TABLE workflow_runs (id INTEGER PRIMARY KEY, created_at DATETIME);
    CREATE TABLE work_board_health_snapshots (id INTEGER PRIMARY KEY, captured_at TEXT);
    CREATE TABLE user_azure_credentials (
        id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, label TEXT NOT NULL, host TEXT NOT NULL,
        org TEXT, pat_encrypted TEXT NOT NULL, pat_prefix TEXT, scopes TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')), last_used_at TEXT
    );
    CREATE TABLE email_dead_letter (
        id INTEGER PRIMARY KEY AUTOINCREMENT, to_address TEXT NOT NULL, subject TEXT NOT NULL,
        body_html TEXT, body_text TEXT, context_json TEXT, attempts INTEGER NOT NULL DEFAULT 1,
        last_error TEXT, created_at DATETIME DEFAULT CURRENT_TIMESTAMP, next_retry_at DATETIME, resolved_at DATETIME
    );
`);

vi.mock('../lib/retention.js', () => ({ runRetentionPass }));
vi.mock('../lib/gh-cache.js', () => ({ purgeOlderThan: purgeGhCache }));
vi.mock('../lib/gh-outbox.js', () => ({ purgeOldSucceeded: purgeGhOutbox }));
vi.mock('../lib/work-board-undo-log.js', () => ({ cleanupExpired: cleanupUndoLog }));
vi.mock('../lib/db-backup.js', () => ({ runDbBackupOnce }));
vi.mock('../db.js', () => ({ default: testDb }));
const reportException = vi.fn();
const reportCheckIn = vi.fn(() => 'check-in-1');
vi.mock('../lib/monitoring.js', () => ({ reportException, reportCheckIn }));
const auditLogDirect = vi.fn();
vi.mock('../lib/audit.js', () => ({ auditLogDirect }));
vi.mock('../lib/logger.js', () => ({
    default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const runDigestPassOnce = vi.fn(async () => ({ skipped: false, sent: 0, checked: 0 }));
vi.mock('../lib/digest-mailer.js', () => ({ runDigestPassOnce }));

const {
    startMaintenanceJanitors,
    stopMaintenanceJanitors,
    runDailyMaintenanceOnce,
    azureRetentionDays,
    runHourlyMaintenanceOnce,
    purgeOldEvents,
    purgeResolvedEmailDeadLetters,
    purgeWebhookDedupe,
    runDigestJobOnce,
    startDigestJob,
    stopDigestJob,
} = await import('../lib/maintenance-janitors.js');

function clearEventTables() {
    for (const t of ['pr_events', 'issue_events', 'deployment_events', 'review_assignments', 'workflow_runs', 'work_board_health_snapshots']) {
        testDb.exec(`DELETE FROM ${t}`);
    }
}

describe('maintenance-janitors', () => {
    beforeEach(() => {
        runRetentionPass.mockClear();
        purgeGhCache.mockClear();
        purgeGhOutbox.mockClear();
        cleanupUndoLog.mockClear();
        runDbBackupOnce.mockClear();
        runDigestPassOnce.mockClear();
        runDigestPassOnce.mockResolvedValue({ skipped: false, sent: 0, checked: 0 });
        clearEventTables();
        delete process.env.EVENT_RETENTION_DAYS;
    });
    afterEach(() => { stopMaintenanceJanitors(); stopDigestJob(); });

    it('runDailyMaintenanceOnce runs the retention pass, gh_cache purge, event purge and backup', async () => {
        const summary = await runDailyMaintenanceOnce();
        expect(runRetentionPass).toHaveBeenCalledOnce();
        expect(purgeGhCache).toHaveBeenCalledOnce();
        expect(runDbBackupOnce).toHaveBeenCalledOnce();
        expect(summary.ghCachePurged).toBe(5);
        expect(summary.eventsPurged).toMatchObject({ skipped: false });
        expect(summary.backup).toMatchObject({ skipped: false });
    });

    it('runHourlyMaintenanceOnce purges gh_outbox and the undo-log', () => {
        const summary = runHourlyMaintenanceOnce();
        expect(purgeGhOutbox).toHaveBeenCalledOnce();
        expect(cleanupUndoLog).toHaveBeenCalledOnce();
        expect(summary).toEqual({ ghOutboxPurged: 3, undoLogPurged: 2 });
    });

    it('startMaintenanceJanitors fires both initial passes immediately', async () => {
        startMaintenanceJanitors({ dailyIntervalMs: 1_000_000, hourlyIntervalMs: 1_000_000 });
        await new Promise((r) => setImmediate(r));
        expect(runRetentionPass).toHaveBeenCalledTimes(1);
        expect(purgeGhOutbox).toHaveBeenCalledTimes(1);
    });

    it('is idempotent — a second start without stop is a no-op', async () => {
        startMaintenanceJanitors({ dailyIntervalMs: 1_000_000, hourlyIntervalMs: 1_000_000 });
        startMaintenanceJanitors({ dailyIntervalMs: 1_000_000, hourlyIntervalMs: 1_000_000 });
        await new Promise((r) => setImmediate(r));
        expect(runRetentionPass).toHaveBeenCalledTimes(1);
    });

    it('schedules the intervals and stop clears them', async () => {
        vi.useFakeTimers();
        try {
            startMaintenanceJanitors({ dailyIntervalMs: 1000, hourlyIntervalMs: 1000 });
            await vi.advanceTimersByTimeAsync(3500);
            expect(purgeGhOutbox.mock.calls.length).toBeGreaterThanOrEqual(3);
            const countBeforeStop = purgeGhOutbox.mock.calls.length;
            stopMaintenanceJanitors();
            await vi.advanceTimersByTimeAsync(5000);
            expect(purgeGhOutbox.mock.calls.length).toBe(countBeforeStop);
        } finally {
            vi.useRealTimers();
        }
    });

    it('unref()s both timers so they never keep the process alive', () => {
        const unrefs = [];
        const realSetInterval = globalThis.setInterval;
        vi.spyOn(globalThis, 'setInterval').mockImplementation((fn, ms) => {
            const t = realSetInterval(fn, ms);
            const originalUnref = t.unref?.bind(t);
            const spy = vi.fn(() => originalUnref?.());
            t.unref = spy;
            unrefs.push(spy);
            return t;
        });
        try {
            startMaintenanceJanitors({ dailyIntervalMs: 1_000_000, hourlyIntervalMs: 1_000_000 });
            expect(unrefs.length).toBe(2);
            expect(unrefs.every((s) => s.mock.calls.length === 1)).toBe(true);
        } finally {
            globalThis.setInterval.mockRestore();
            stopMaintenanceJanitors();
        }
    });

    it('a failing retention pass does not block the gh_cache purge', async () => {
        runRetentionPass.mockRejectedValueOnce(new Error('boom'));
        const summary = await runDailyMaintenanceOnce();
        expect(purgeGhCache).toHaveBeenCalledOnce();
        expect(summary.ghCachePurged).toBe(5);
    });

    it('the overlap guard skips a re-entrant daily pass', async () => {
        let release;
        runRetentionPass.mockImplementationOnce(() => new Promise((r) => { release = r; }));
        const first = runDailyMaintenanceOnce();
        const second = await runDailyMaintenanceOnce(); // should short-circuit
        expect(second.skipped).toBe(true);
        release({ checked: 0 });
        await first;
    });
});

describe('digest job (G7)', () => {
    beforeEach(() => {
        runDigestPassOnce.mockClear();
        runDigestPassOnce.mockResolvedValue({ skipped: false, sent: 0, checked: 0 });
    });
    afterEach(() => { stopDigestJob(); });

    it('runDigestJobOnce delegates to runDigestPassOnce', async () => {
        runDigestPassOnce.mockResolvedValueOnce({ skipped: false, sent: 2, checked: 3 });
        const summary = await runDigestJobOnce();
        expect(runDigestPassOnce).toHaveBeenCalledOnce();
        expect(summary).toEqual({ skipped: false, sent: 2, checked: 3 });
    });

    it('a failing pass resolves to a skipped summary rather than throwing', async () => {
        runDigestPassOnce.mockRejectedValueOnce(new Error('boom'));
        const summary = await runDigestJobOnce();
        expect(summary.skipped).toBe(true);
        expect(summary.reason).toBe('error');
    });

    it('the overlap guard skips a re-entrant digest pass', async () => {
        let release;
        runDigestPassOnce.mockImplementationOnce(() => new Promise((r) => { release = r; }));
        const first = runDigestJobOnce();
        const second = await runDigestJobOnce(); // should short-circuit
        expect(second.skipped).toBe(true);
        expect(second.reason).toBe('overlap');
        release({ skipped: false, sent: 0, checked: 0 });
        await first;
    });

    it('startDigestJob fires an initial pass immediately', async () => {
        startDigestJob({ intervalMs: 1_000_000 });
        await Promise.resolve();
        await Promise.resolve();
        expect(runDigestPassOnce).toHaveBeenCalledOnce();
    });

    it('is idempotent — a second start without stop is a no-op', async () => {
        startDigestJob({ intervalMs: 1_000_000 });
        await Promise.resolve();
        const count = runDigestPassOnce.mock.calls.length;
        startDigestJob({ intervalMs: 1_000_000 });
        await Promise.resolve();
        expect(runDigestPassOnce.mock.calls.length).toBe(count);
    });

    it('schedules on the interval and stop clears it', async () => {
        vi.useFakeTimers();
        try {
            startDigestJob({ intervalMs: 1000 });
            await vi.advanceTimersByTimeAsync(3500);
            expect(runDigestPassOnce.mock.calls.length).toBeGreaterThanOrEqual(3);
            const countBeforeStop = runDigestPassOnce.mock.calls.length;
            stopDigestJob();
            await vi.advanceTimersByTimeAsync(5000);
            expect(runDigestPassOnce.mock.calls.length).toBe(countBeforeStop);
        } finally {
            vi.useRealTimers();
        }
    });

    it('unref()s its timer so it never keeps the process alive', () => {
        const unrefs = [];
        const realSetInterval = globalThis.setInterval;
        vi.spyOn(globalThis, 'setInterval').mockImplementation((fn, ms) => {
            const t = realSetInterval(fn, ms);
            const originalUnref = t.unref?.bind(t);
            const spy = vi.fn(() => originalUnref?.());
            t.unref = spy;
            unrefs.push(spy);
            return t;
        });
        try {
            startDigestJob({ intervalMs: 1_000_000 });
            expect(unrefs.length).toBe(1);
            expect(unrefs[0].mock.calls.length).toBe(1);
        } finally {
            globalThis.setInterval.mockRestore();
            stopDigestJob();
        }
    });
});

describe('purgeOldEvents', () => {
    beforeEach(() => {
        clearEventTables();
        delete process.env.EVENT_RETENTION_DAYS;
    });

    // Insert one old row (well past the window) and one fresh row into each table.
    function seedOldAndNew() {
        for (const { table, col } of [
            { table: 'pr_events', col: 'created_at' },
            { table: 'issue_events', col: 'created_at' },
            { table: 'deployment_events', col: 'created_at' },
            { table: 'review_assignments', col: 'requested_at' },
            { table: 'workflow_runs', col: 'created_at' },
            { table: 'work_board_health_snapshots', col: 'captured_at' },
        ]) {
            testDb.prepare(`INSERT INTO ${table} (${col}) VALUES (datetime('now', '-400 days'))`).run();
            testDb.prepare(`INSERT INTO ${table} (${col}) VALUES (datetime('now', '-10 days'))`).run();
        }
    }

    const count = (t) => testDb.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n;

    it('deletes rows older than the retention window and keeps recent rows', () => {
        seedOldAndNew();
        const result = purgeOldEvents({ database: testDb, retentionDays: 365 });

        expect(result.skipped).toBe(false);
        expect(result.retentionDays).toBe(365);
        for (const t of ['pr_events', 'issue_events', 'deployment_events', 'review_assignments', 'workflow_runs', 'work_board_health_snapshots']) {
            expect(count(t)).toBe(1);              // only the recent row survives
            expect(result.perTable[t]).toBe(1);    // exactly one old row purged
        }
    });

    it('honors the per-table timestamp column (requested_at for review_assignments)', () => {
        testDb.prepare(`INSERT INTO review_assignments (requested_at) VALUES (datetime('now', '-500 days'))`).run();
        testDb.prepare(`INSERT INTO review_assignments (requested_at) VALUES (datetime('now', '-1 days'))`).run();
        const result = purgeOldEvents({ database: testDb, retentionDays: 90 });
        expect(result.perTable.review_assignments).toBe(1);
        expect(count('review_assignments')).toBe(1);
    });

    it('is disabled (skipped, no deletes) when retentionDays is 0', () => {
        seedOldAndNew();
        const result = purgeOldEvents({ database: testDb, retentionDays: 0 });
        expect(result.skipped).toBe(true);
        expect(count('pr_events')).toBe(2); // nothing deleted
    });

    it('reads EVENT_RETENTION_DAYS from the environment', () => {
        seedOldAndNew();
        process.env.EVENT_RETENTION_DAYS = '365';
        const result = purgeOldEvents({ database: testDb });
        expect(result.retentionDays).toBe(365);
        expect(count('pr_events')).toBe(1);
    });

    it('treats an empty EVENT_RETENTION_DAYS as disabled (0/empty disables)', () => {
        seedOldAndNew();
        process.env.EVENT_RETENTION_DAYS = '';
        const result = purgeOldEvents({ database: testDb });
        // Empty string → parseInt NaN → non-finite → disabled (no deletes).
        expect(result.skipped).toBe(true);
        expect(count('pr_events')).toBe(2);
    });

    it('batches deletes across multiple statements (batchSize smaller than backlog)', () => {
        for (let i = 0; i < 12; i++) {
            testDb.prepare(`INSERT INTO pr_events (created_at) VALUES (datetime('now', '-400 days'))`).run();
        }
        const result = purgeOldEvents({ database: testDb, retentionDays: 365, batchSize: 5 });
        expect(result.perTable.pr_events).toBe(12); // all purged across batches
        expect(count('pr_events')).toBe(0);
    });
});

describe('purgeResolvedEmailDeadLetters', () => {
    beforeEach(() => testDb.exec('DELETE FROM email_dead_letter'));

    function seed(resolvedOffsetDays) {
        const resolvedAt = resolvedOffsetDays === null
            ? null
            : testDb.prepare(`SELECT datetime('now', ?) AS t`).get(`-${resolvedOffsetDays} days`).t;
        testDb.prepare(
            `INSERT INTO email_dead_letter (to_address, subject, body_text, resolved_at) VALUES ('a@b.co', 's', 'body', ?)`
        ).run(resolvedAt);
    }

    it('deletes rows resolved over 30 days ago and keeps recent and unresolved ones', () => {
        seed(45);      // resolved long ago -> purged
        seed(31);      // just past the window -> purged
        seed(5);       // recently resolved -> kept for incident review
        seed(null);    // still owed -> never touched, however old
        testDb.prepare(`UPDATE email_dead_letter SET created_at = datetime('now', '-400 days') WHERE resolved_at IS NULL`).run();

        expect(purgeResolvedEmailDeadLetters({ database: testDb })).toBe(2);
        const left = testDb.prepare('SELECT resolved_at FROM email_dead_letter').all();
        expect(left).toHaveLength(2);
        expect(left.some((r) => r.resolved_at === null)).toBe(true);
    });

    it('runs as part of the daily pass', async () => {
        seed(60);
        const summary = await runDailyMaintenanceOnce();
        expect(summary.emailDlqPurged).toBe(1);
    });
});

describe('purgeWebhookDedupe', () => {
    it('drops dedupe rows older than 90 days and keeps the recent ones', () => {
        const mem = new Database(':memory:');
        mem.exec('CREATE TABLE webhook_events (id TEXT PRIMARY KEY, source TEXT, type TEXT, processed_at INTEGER)');
        const now = Date.UTC(2026, 11, 8);
        const day = 24 * 60 * 60 * 1000;
        const insert = mem.prepare('INSERT INTO webhook_events VALUES (?, ?, ?, ?)');
        insert.run('evt_old', 'stripe', 'invoice.paid', now - 91 * day);
        insert.run('evt_edge', 'stripe', 'invoice.paid', now - 89 * day);
        insert.run('evt_new', 'stripe', 'invoice.paid', now - day);

        expect(purgeWebhookDedupe({ database: mem, now })).toBe(1);
        expect(mem.prepare('SELECT id FROM webhook_events ORDER BY id').all().map((r) => r.id)).toEqual(['evt_edge', 'evt_new']);
    });
});

describe('daily pass Sentry cron check-in', () => {
    beforeEach(() => { reportCheckIn.mockClear(); reportException.mockClear(); });

    it('opens a check-in and closes it ok when every step passes', async () => {
        await runDailyMaintenanceOnce();
        expect(reportCheckIn.mock.calls.map(([slug, status]) => [slug, status])).toEqual([
            ['daily-maintenance', 'in_progress'],
            ['daily-maintenance', 'ok'],
        ]);
        expect(reportCheckIn.mock.calls[1][2]).toMatchObject({ checkInId: 'check-in-1' });
        expect(reportCheckIn.mock.calls[0][2].schedule.schedule).toEqual({ type: 'interval', value: 1, unit: 'day' });
    });

    it('reports a failed backup and marks the check-in as error', async () => {
        const boom = new Error('disk full');
        runDbBackupOnce.mockRejectedValueOnce(boom);
        await runDailyMaintenanceOnce();
        expect(reportException).toHaveBeenCalledWith(boom, expect.objectContaining({ tags: expect.objectContaining({ step: 'db-backup' }) }));
        expect(reportCheckIn.mock.calls.at(-1)[1]).toBe('error');
    });

    it('reports a failed Azure DevOps token purge and marks the check-in as error', async () => {
        testDb.exec('DELETE FROM user_azure_credentials');
        testDb.prepare(`INSERT INTO user_azure_credentials (user_id, label, host, pat_encrypted, created_at, last_used_at)
            VALUES (1, 'idle', 'dev.azure.com', 'enc', datetime('now', '-900 days'), NULL)`).run();
        const boom = new Error('audit down');
        auditLogDirect.mockImplementationOnce(() => { throw boom; });
        await runDailyMaintenanceOnce();
        expect(reportException).toHaveBeenCalledWith(boom, expect.objectContaining({ tags: expect.objectContaining({ step: 'azure-credential-purge' }) }));
        expect(reportCheckIn.mock.calls.at(-1)[1]).toBe('error');
        expect(testDb.prepare('SELECT COUNT(*) AS n FROM user_azure_credentials').get().n).toBe(1);
    });
});

describe('idle Azure DevOps token purge in the daily pass', () => {
    it('deletes a PAT unused for over 365 days and audits it', async () => {
        testDb.exec('DELETE FROM user_azure_credentials');
        auditLogDirect.mockClear();
        const ins = testDb.prepare(`INSERT INTO user_azure_credentials (user_id, label, host, pat_encrypted, created_at, last_used_at)
            VALUES (1, ?, 'dev.azure.com', 'enc', datetime('now', ?), datetime('now', ?))`);
        ins.run('idle', '-900 days', '-400 days');
        ins.run('in use', '-900 days', '-3 days');

        const summary = await runDailyMaintenanceOnce();

        expect(summary.azureCredentialsPurged).toBe(1);
        expect(testDb.prepare('SELECT label FROM user_azure_credentials').all()).toEqual([{ label: 'in use' }]);
        expect(auditLogDirect).toHaveBeenCalledWith(expect.objectContaining({ action: 'user_azure_credentials.purged' }));
    });
});

describe('azureRetentionDays', () => {
    it('falls back to 365 for a blank or garbage value instead of disabling deletion', () => {
        expect(azureRetentionDays(undefined)).toBe(365);
        expect(azureRetentionDays('')).toBe(365);
        expect(azureRetentionDays('  ')).toBe(365);
        expect(azureRetentionDays('abc')).toBe(365);
        expect(azureRetentionDays('90')).toBe(90);
        expect(azureRetentionDays('0')).toBe(0);
    });
});
