// @vitest-environment node
// SPDX-License-Identifier: Apache-2.0
/**
 * Work Board events belong to the tenant whose webhook URL delivered them.
 *
 * A token owner holds their own signing secret, so they can sign a payload that
 * names any repository, pull request or login. These tests run the real route,
 * handlers, retry worker and queries over the real schema, and check that such
 * a payload never reads, changes or adds to what another user sees.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createHmac, randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';
import { makeIntegrationDb } from './helpers/integration-db.js';

const { initDB } = await vi.importActual('../db.js');
const testDb = makeIntegrationDb(initDB);
vi.mock('../db.js', () => ({ default: testDb }));
vi.mock('../lib/logger.js', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const { githubEventsWebhookHandler, HANDLERS } = await import('../routes/github-events-webhook.js');
const { runWebhookRetryOnce } = await import('../lib/webhook-retry-worker.js');
const { getEventScope } = await import('../lib/work-board-tracking.js');
const agg = await import('../lib/event-aggregations.js');
const { writeSnapshot } = await import('../lib/work-board-kpi-snapshots.js');
const { MIGRATIONS } = await import('../lib/db-migrations.js');

const VICTIM = 1;
const ATTACKER = 2;
const SECRETS = { [VICTIM]: 'victim-secret', [ATTACKER]: 'attacker-secret' };
const REPO = { id: 77, full_name: 'acme/private', owner: { login: 'acme' } };
const INSTANCE_SECRET = 'instance-secret-0123456789abcdef0123456789abcdef';
const OLD = '2026-01-01 00:00:00';

async function send(event, payload, userId = null, deliveryId = randomUUID()) {
    const body = Buffer.from(JSON.stringify({ repository: REPO, ...payload }));
    const secret = userId ? SECRETS[userId] : INSTANCE_SECRET;
    const res = { status: () => res, json: () => res };
    await githubEventsWebhookHandler({
        params: userId ? { tokenId: `tok${userId}` } : {},
        headers: {
            'x-hub-signature-256': 'sha256=' + createHmac('sha256', secret).update(body).digest('hex'),
            'x-github-event': event,
            'x-github-delivery': deliveryId,
        },
        body,
    }, res);
}

const pr = (over = {}) => ({
    number: 5, title: 'Secret roadmap', user: { login: 'alice' },
    base: { ref: 'main' }, head: { ref: 'x' }, requested_reviewers: [], assignees: [], ...over,
});
const openPr = (userId, over) => send('pull_request', { action: 'opened', pull_request: pr(over) }, userId);
const requestReview = (userId, login) => send('pull_request', {
    action: 'review_requested',
    pull_request: pr({ requested_reviewers: [{ login }] }),
    requested_reviewer: { login },
}, userId);
const openIssue = (userId, title = 'Debt') => send('issues', {
    action: 'opened',
    issue: { number: 9, title, user: { login: 'alice' }, assignees: [{ login: 'alice' }], labels: [{ name: 'tech-debt' }] },
}, userId);
const deploy = (userId, state = 'success') => send('deployment_status', {
    deployment_status: { state },
    deployment: { id: 3, environment: 'production', sha: 'a', ref: 'main' },
}, userId);

const ageEvents = () => testDb.prepare('UPDATE pr_events SET created_at = ?').run(OLD);
const scope = (userId) => getEventScope(userId);

/** Everything the Work Board can show this user, counted. */
function view(userId) {
    const s = scope(userId);
    return {
        reviews: agg.listMyPendingReviews({ reviewerLogin: 'alice', scope: s }).length,
        myPrs: agg.listMyOpenPRs({ authorLogin: 'alice', scope: s }).length,
        issues: agg.listMyOpenIssues({ assigneeLogin: 'alice', scope: s }).length,
        stale: agg.listStalePRs({ staleAfterDays: 1, scope: s }).length,
        debt: agg.listTechDebtIssues({ scope: s }).length,
        hotspots: agg.techDebtHotspots({ scope: s }).length,
        load: agg.reviewLoadByReviewer({ scope: s }).length,
        deploys: agg.deployFrequency({ scope: s }).totalDeployments,
        environments: agg.deploymentEnvironments({ scope: s }).length,
        failures: agg.changeFailureRate({ scope: s }).total,
        recovery: agg.meanTimeToRecovery({ scope: s }).sampleSize,
        lead: agg.leadTimeForChanges({ scope: s }).sampleSize,
    };
}
const NOTHING = {
    reviews: 0, myPrs: 0, issues: 0, stale: 0, debt: 0, hotspots: 0,
    load: 0, deploys: 0, environments: 0, failures: 0, recovery: 0, lead: 0,
};

async function fillBoard(userId) {
    await openPr(userId);
    await requestReview(userId, 'alice');
    await openIssue(userId);
    await deploy(userId);
    ageEvents();
}

beforeEach(() => {
    for (const t of ['pr_events', 'issue_events', 'deployment_events', 'review_assignments',
        'webhook_events_dead_letter', 'work_board_tracked_repos', 'work_board_kpi_snapshots',
        'webhook_ingest_tokens', 'users']) testDb.prepare(`DELETE FROM ${t}`).run();
    for (const [id, name] of [[VICTIM, 'alice'], [ATTACKER, 'mallory']]) {
        testDb.prepare('INSERT INTO users (id, username) VALUES (?, ?)').run(id, name);
        testDb.prepare('INSERT INTO webhook_ingest_tokens (id, user_id, secret) VALUES (?, ?, ?)').run(`tok${id}`, id, SECRETS[id]);
    }
    process.env.WEBHOOK_SECRET = INSTANCE_SECRET;
    process.env.DEPLOYMENT_MODE = 'saas';
});
afterEach(() => {
    delete process.env.WEBHOOK_SECRET;
    delete process.env.DEPLOYMENT_MODE;
});

describe('one tenant cannot reach another through the event tables', () => {
    it('shows the owner their own events', async () => {
        await fillBoard(VICTIM);
        expect(view(VICTIM)).toMatchObject({
            reviews: 1, myPrs: 1, issues: 1, stale: 1, debt: 1, hotspots: 1, load: 1, deploys: 1, environments: 1, failures: 1,
        });
    });

    it('shows nothing to a user who names the same repository id', async () => {
        await fillBoard(VICTIM);
        // Any delivery makes the attacker track the repo they name.
        await send('push', { ref: 'refs/heads/main' }, ATTACKER);
        testDb.prepare('UPDATE work_board_tracked_repos SET repo_id = ? WHERE user_id = ?').run(REPO.id, ATTACKER);
        expect(view(ATTACKER)).toEqual(NOTHING);
    });

    it('does not add forged events to the board of the login they name', async () => {
        await fillBoard(ATTACKER);
        expect(view(VICTIM)).toEqual(NOTHING);
    });

    it('does not let a forged close, review or dismissal hide real work', async () => {
        await fillBoard(VICTIM);
        const before = view(VICTIM);
        await send('pull_request_review', { action: 'submitted', review: { user: { login: 'alice' }, state: 'approved' }, pull_request: pr() }, ATTACKER);
        await send('pull_request', { action: 'review_request_removed', pull_request: pr(), requested_reviewer: { login: 'alice' } }, ATTACKER);
        await send('pull_request', { action: 'closed', pull_request: pr({ merged: true }) }, ATTACKER);
        await send('issues', { action: 'closed', issue: { number: 9, title: 'x', user: { login: 'alice' }, assignees: [], labels: [] } }, ATTACKER);
        await deploy(ATTACKER, 'failure');
        ageEvents();
        expect(view(VICTIM)).toEqual(before);
    });

    it('does not let a forged review title replace the real one', async () => {
        await requestReview(VICTIM, 'alice');
        await openPr(ATTACKER, { title: 'Forged' });
        const [row] = agg.listMyPendingReviews({ reviewerLogin: 'alice', scope: scope(VICTIM) });
        expect(row.title).toBe('Secret roadmap');
    });

    it('does not let one tenant use up the delivery id of another', async () => {
        const issue = { number: 9, title: 'x', user: { login: 'alice' }, assignees: [{ login: 'alice' }], labels: [] };
        await send('issues', { action: 'opened', issue }, ATTACKER, 'same-id');
        await send('issues', { action: 'opened', issue }, VICTIM, 'same-id');
        await send('issues', { action: 'opened', issue }, VICTIM, 'same-id');
        expect(testDb.prepare('SELECT ingest_user_id FROM issue_events ORDER BY id').all().map((r) => r.ingest_user_id))
            .toEqual([ATTACKER, VICTIM]);
    });

    it('keeps the owner when a failed delivery is retried', async () => {
        const original = HANDLERS.issues;
        HANDLERS.issues = { handle: () => { throw new Error('disk full'); } };
        await openIssue(ATTACKER);
        HANDLERS.issues = original;
        testDb.prepare("UPDATE webhook_events_dead_letter SET next_retry_at = datetime('now', '-1 minute')").run();
        expect(await runWebhookRetryOnce()).toMatchObject({ resolved: 1 });
        expect(testDb.prepare('SELECT ingest_user_id FROM issue_events').all()).toEqual([{ ingest_user_id: ATTACKER }]);
        expect(view(VICTIM)).toEqual(NOTHING);
    });
});

describe('events of the instance-wide endpoint', () => {
    beforeEach(() => { delete process.env.DEPLOYMENT_MODE; });

    it('are shared on self-host with the users who track the repo', async () => {
        await fillBoard(null);
        expect(agg.deployFrequency({ scope: scope(VICTIM) }).totalDeployments).toBe(0);
        testDb.prepare("INSERT INTO work_board_tracked_repos (user_id, repo_full_name, repo_id, source_signal) VALUES (?, ?, ?, 'webhook')").run(VICTIM, REPO.full_name, REPO.id);
        expect(agg.deployFrequency({ scope: scope(VICTIM) }).totalDeployments).toBe(1);
    });

    it('do not open to a token owner who names the repo id in their own payload', async () => {
        await fillBoard(null);
        await send('push', { ref: 'refs/heads/main' }, ATTACKER);
        expect(agg.deployFrequency({ scope: scope(ATTACKER) }).totalDeployments).toBe(0);
    });

    it('fill in the repo id of a row that was tracked without one', async () => {
        testDb.prepare("INSERT INTO users (id, username) VALUES (3, 'acme')").run();
        testDb.prepare("INSERT INTO work_board_tracked_repos (user_id, repo_full_name, source_signal) VALUES (3, ?, 'pinned')").run(REPO.full_name);
        await deploy(null);
        expect(scope(3).sharedRepoIds).toEqual([REPO.id]);
    });

    it('are readable by nobody on a saas deployment', async () => {
        await fillBoard(null);
        testDb.prepare("INSERT INTO work_board_tracked_repos (user_id, repo_full_name, repo_id, source_signal) VALUES (?, ?, ?, 'webhook')").run(VICTIM, REPO.full_name, REPO.id);
        process.env.DEPLOYMENT_MODE = 'saas';
        expect(view(VICTIM)).toEqual(NOTHING);
    });

    it('list a PR once when the repo is wired to both endpoints', async () => {
        await fillBoard(null);
        await fillBoard(VICTIM);
        testDb.prepare('UPDATE work_board_tracked_repos SET repo_id = ? WHERE user_id = ?').run(REPO.id, VICTIM);
        expect(view(VICTIM)).toMatchObject({ reviews: 1, myPrs: 1, issues: 1, stale: 1, debt: 1 });
    });
});

describe('what depends on the scope', () => {
    it('every query refuses to run without one', () => {
        for (const [name, args] of [
            ['listMyPendingReviews', { reviewerLogin: 'a' }], ['listMyOpenPRs', { authorLogin: 'a' }],
            ['listMyOpenIssues', { assigneeLogin: 'a' }], ['listStalePRs', {}], ['listTechDebtIssues', {}],
            ['techDebtHotspots', {}], ['reviewLoadByReviewer', {}], ['deployFrequency', {}],
            ['deploymentEnvironments', {}], ['leadTimeForChanges', {}], ['changeFailureRate', {}], ['meanTimeToRecovery', {}],
        ]) expect(() => agg[name](args), name).toThrow(/tenant boundary/);
    });

    it('the daily KPI snapshot is written, from the user\'s own events', async () => {
        await fillBoard(VICTIM);
        testDb.prepare('UPDATE pr_events SET created_at = ?').run(OLD);
        expect(writeSnapshot(testDb, VICTIM)).toEqual({ inserted: true });
        expect(writeSnapshot(testDb, ATTACKER)).toEqual({ inserted: true });
        const rows = testDb.prepare('SELECT user_id, reviews, stale_prs, issues, tech_debt FROM work_board_kpi_snapshots ORDER BY user_id').all();
        expect(rows).toEqual([
            { user_id: VICTIM, reviews: 1, stale_prs: 1, issues: 1, tech_debt: 1 },
            { user_id: ATTACKER, reviews: 0, stale_prs: 0, issues: 0, tech_debt: 0 },
        ]);
    });
});

describe('migration 43', () => {
    it('keeps existing review assignments, without an owner, and can run twice', () => {
        const db = new Database(':memory:');
        db.exec(`
            CREATE TABLE pr_events (repo_id, pr_number, created_at);
            CREATE TABLE issue_events (repo_id, issue_number, created_at);
            CREATE TABLE deployment_events (repo_id, created_at);
            CREATE TABLE webhook_events_dead_letter (id);
            CREATE TABLE webhook_ingest_tokens (user_id);
            CREATE TABLE work_board_tracked_repos (user_id, repo_id);
            INSERT INTO webhook_ingest_tokens VALUES (2);
            INSERT INTO work_board_tracked_repos VALUES (1, 77), (2, 77);
            CREATE TABLE review_assignments (
                id INTEGER PRIMARY KEY AUTOINCREMENT, repo_id INTEGER NOT NULL, repo_full_name TEXT NOT NULL,
                pr_number INTEGER NOT NULL, reviewer_login TEXT NOT NULL,
                requested_at DATETIME DEFAULT CURRENT_TIMESTAMP, completed_at DATETIME, state TEXT DEFAULT 'pending',
                UNIQUE (repo_id, pr_number, reviewer_login));
            INSERT INTO review_assignments (repo_id, repo_full_name, pr_number, reviewer_login, requested_at, state)
            VALUES (1, 'o/r', 2, 'alice', '2026-01-01', 'submitted');
        `);
        const migration = MIGRATIONS.find((m) => m.version === 43);
        migration.up(db);
        migration.up(db);
        expect(db.prepare('SELECT * FROM review_assignments').all()).toEqual([{
            id: 1, repo_id: 1, repo_full_name: 'o/r', pr_number: 2, reviewer_login: 'alice',
            requested_at: '2026-01-01', completed_at: null, state: 'submitted', ingest_user_id: null,
        }]);
        // User 2 has a token, so the stored repo id may be one they made up.
        expect(db.prepare('SELECT * FROM work_board_tracked_repos').all())
            .toEqual([{ user_id: 1, repo_id: 77 }, { user_id: 2, repo_id: null }]);
        const add = db.prepare("INSERT INTO review_assignments (repo_id, repo_full_name, pr_number, reviewer_login, ingest_user_id) VALUES (1, 'o/r', 2, 'alice', ?)");
        expect(() => add.run(null)).toThrow(/UNIQUE/);
        expect(() => add.run(7)).not.toThrow();
    });
});
