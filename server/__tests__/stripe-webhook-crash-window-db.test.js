// @vitest-environment node
/**
 * The dedupe row used to be written before an event was processed, so a
 * process that died in between (a deploy restart, a crash) left a row that
 * made every Stripe retry look like a duplicate and the event was never
 * handled. The row is now a claim that only counts as done once the pass
 * completes. Real migrated schema.
 */
import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest'
import Database from 'better-sqlite3'

vi.mock('../db.js', async (importOriginal) => {
    const real = await importOriginal()
    const { default: Db } = await import('better-sqlite3')
    const mem = new Db(':memory:')
    real.initDB(mem)
    return { ...real, default: mem }
})

vi.mock('../config.js', () => ({
    config: {
        stripeSecretKey: 'sk_test_fake',
        stripeWebhookSecret: 'whsec_test_fake',
        stripePriceProMonthly: 'price_pro_monthly',
        frontendUrl: 'http://localhost:5173',
    },
}))

vi.mock('../lib/logger.js', () => ({
    default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}))

vi.mock('../lib/license-issuer.js', async (io) => ({
    ...(await io()),
    issueLicenseForCheckout: vi.fn(async () => ({ licenseKey: 'lic_fake', emailDelivered: true })),
    revokeSubscriptionLicenses: vi.fn(() => 0),
}))

vi.mock('../middleware/require-tier.js', () => ({ refreshLicenseCache: vi.fn(async () => null) }))

const stripe = {
    customers: { retrieve: vi.fn(async (id) => ({ id, email: null })) },
    subscriptions: {
        retrieve: vi.fn(async (id) => ({ id, status: 'active', items: { data: [{ current_period_end: 1_800_000_000 }] } })),
        cancel: vi.fn(async () => ({})),
        update: vi.fn(async () => ({})),
    },
    charges: { retrieve: vi.fn() },
    invoices: { retrieve: vi.fn(), list: vi.fn(async () => ({ data: [] })) },
    webhooks: { constructEvent: vi.fn() },
}

vi.mock('../lib/stripe.js', () => ({ getStripe: () => stripe, isStripeEnabled: () => true }))

const { default: db } = await import('../db.js')
const { stripeWebhookHandler, WEBHOOK_CLAIM_LEASE_MS } = await import('../routes/stripe-webhooks.js')
const { MIGRATIONS } = await import('../lib/db-migrations.js')
const { issueLicenseForCheckout } = await import('../lib/license-issuer.js')

async function deliver(id, type, object) {
    stripe.webhooks.constructEvent.mockReturnValueOnce({ id, type, data: { object } })
    const res = {
        statusCode: 200,
        body: null,
        status(code) { this.statusCode = code; return this },
        json(b) { this.body = b; return this },
    }
    await stripeWebhookHandler({ headers: { 'stripe-signature': 'sig' }, body: Buffer.from('{}') }, res)
    return res
}

const ledger = (id) => db.prepare("SELECT processed_at, completed_at FROM webhook_events WHERE id = ? AND source = 'stripe'").get(id)
const status = () => db.prepare('SELECT status FROM user_subscriptions WHERE user_id = 7').get()?.status
const pastDue = { id: 'sub_7', status: 'past_due', metadata: { tier: 'pro' }, current_period_start: 1_750_000_000, current_period_end: 1_752_000_000 }

// The row a process that died mid-event leaves behind: claimed, never completed.
function strandedClaim(id, claimedAt) {
    db.prepare("INSERT INTO webhook_events (id, source, type, processed_at) VALUES (?, 'stripe', 'customer.subscription.updated', ?)")
        .run(id, claimedAt)
}

describe('an event whose first attempt died mid-processing', () => {
    beforeAll(() => {
        db.prepare("INSERT OR IGNORE INTO users (id, username, email) VALUES (7, 'buyer7', NULL)").run()
    })

    beforeEach(() => {
        db.prepare('DELETE FROM user_subscriptions').run()
        db.prepare('DELETE FROM webhook_events').run()
        db.prepare(`
            INSERT INTO user_subscriptions (user_id, tier, stripe_customer_id, stripe_subscription_id, status, billing_period)
            VALUES (7, 'pro', 'cus_7', 'sub_7', 'active', 'monthly')
        `).run()
    })

    it('marks a processed event completed, and a redelivery is a duplicate', async () => {
        const first = await deliver('evt_ok', 'customer.subscription.updated', pastDue)
        expect(first.statusCode).toBe(200)
        expect(status()).toBe('past_due')
        expect(ledger('evt_ok').completed_at).toEqual(expect.any(Number))

        const again = await deliver('evt_ok', 'customer.subscription.updated', pastDue)
        expect(again.statusCode).toBe(200)
        expect(again.body).toMatchObject({ deduped: true })
    })

    it('processes the retry once the stranded claim is older than the lease', async () => {
        strandedClaim('evt_crash', Date.now() - WEBHOOK_CLAIM_LEASE_MS - 1000)

        const retry = await deliver('evt_crash', 'customer.subscription.updated', pastDue)

        expect(retry.statusCode).toBe(200)
        expect(retry.body).toEqual({ received: true })
        expect(status()).toBe('past_due')
        expect(ledger('evt_crash').completed_at).toEqual(expect.any(Number))
    })

    it('asks Stripe to come back later while a recent claim may still be running', async () => {
        strandedClaim('evt_busy', Date.now() - 1000)

        const dup = await deliver('evt_busy', 'customer.subscription.updated', pastDue)

        expect(dup.statusCode).toBe(409)
        expect(status()).toBe('active')
        expect(ledger('evt_busy').completed_at).toBeNull()
    })

    // An attempt slower than the lease loses its claim to a retry. It must
    // neither mark the event done nor delete the row the retry now owns.
    describe('an attempt whose claim was taken over', () => {
        const checkoutSession = {
            id: 'cs_slow', customer: 'cus_7', subscription: 'sub_7', payment_status: 'paid',
            metadata: { app: 'repomanager', userId: '7', tier: 'pro', billingPeriod: 'monthly' },
            customer_details: { email: 'buyer@example.com' },
        }
        const takeOver = () => db.prepare("UPDATE webhook_events SET processed_at = processed_at + 999 WHERE id = 'evt_slow'").run()

        it('does not mark the event completed', async () => {
            issueLicenseForCheckout.mockImplementationOnce(async () => {
                takeOver()
                return { licenseKey: 'lic_fake', emailDelivered: true }
            })
            const res = await deliver('evt_slow', 'checkout.session.completed', checkoutSession)
            expect(res.statusCode).toBe(200)
            expect(ledger('evt_slow').completed_at).toBeNull()
        })

        it('does not delete the new owner\'s claim when it fails', async () => {
            issueLicenseForCheckout.mockImplementationOnce(async () => {
                takeOver()
                throw new Error('signing down')
            })
            const res = await deliver('evt_slow', 'checkout.session.completed', checkoutSession)
            expect(res.statusCode).toBe(500)
            expect(ledger('evt_slow')).toEqual({ processed_at: expect.any(Number), completed_at: null })
        })
    })
})

describe('migration 42', () => {
    it('adds completed_at and treats rows written before it as completed', () => {
        const mem = new Database(':memory:')
        mem.exec('CREATE TABLE webhook_events (id TEXT PRIMARY KEY, source TEXT NOT NULL, type TEXT, processed_at INTEGER NOT NULL)')
        mem.prepare("INSERT INTO webhook_events VALUES ('evt_old', 'stripe', 'x', 123)").run()

        MIGRATIONS.find((m) => m.version === 42).up(mem)

        expect(mem.prepare("SELECT completed_at FROM webhook_events WHERE id = 'evt_old'").get()).toEqual({ completed_at: 123 })
        mem.close()
    })
})
