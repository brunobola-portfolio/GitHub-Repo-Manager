// @vitest-environment node
/**
 * Event order and terminal states against the real schema.
 *
 * Stripe does not deliver events in order, and retries an event after a 5xx.
 * These cases come from the 2026-12-08 payments review; each one used to end
 * with a customer on the wrong tier or stuck where no later event could free
 * them. The checkout route and the webhook share one migrated database, so a
 * status the webhook writes is the one the route reads.
 */
import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest'
import request from 'supertest'
import express from 'express'

vi.mock('../db.js', async (importOriginal) => {
    const real = await importOriginal()
    const { default: Database } = await import('better-sqlite3')
    const mem = new Database(':memory:')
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

vi.mock('../middleware/auth.js', () => ({
    requireAuth: (req, _res, next) => { req.session = { userId: 7 }; next() },
}))

vi.mock('../lib/license-issuer.js', async (io) => ({
    ...(await io()),
    issueLicenseForCheckout: vi.fn(async () => ({ licenseKey: 'lic_fake', emailDelivered: true })),
    revokeSubscriptionLicenses: vi.fn(() => 0),
}))

vi.mock('../middleware/require-tier.js', () => ({ refreshLicenseCache: vi.fn(async () => null) }))

const stripe = {
    customers: {
        create: vi.fn(async () => ({ id: 'cus_7' })),
        retrieve: vi.fn(async (id) => ({ id, email: null })),
    },
    checkout: {
        sessions: {
            create: vi.fn(async () => ({ id: 'cs_new', url: 'https://checkout.stripe.test/cs_new' })),
            list: vi.fn(async () => ({ data: [] })),
            expire: vi.fn(async () => ({})),
            listLineItems: vi.fn(async () => ({ data: [{ price: { metadata: { tier: 'pro' } } }] })),
        },
    },
    subscriptions: {
        retrieve: vi.fn(async (id) => ({ id, status: 'active', items: { data: [{ current_period_end: 1_800_000_000 }] } })),
        list: vi.fn(async () => ({ data: [] })),
        cancel: vi.fn(async () => ({})),
        update: vi.fn(async () => ({})),
    },
    charges: { retrieve: vi.fn() },
    invoices: { retrieve: vi.fn(), list: vi.fn(async () => ({ data: [] })) },
    webhooks: { constructEvent: vi.fn() },
}

vi.mock('../lib/stripe.js', () => ({ getStripe: () => stripe, isStripeEnabled: () => true }))

const { default: db } = await import('../db.js')
const { default: billingRouter } = await import('../routes/billing.js')
const { stripeWebhookHandler } = await import('../routes/stripe-webhooks.js')
const { issueLicenseForCheckout } = await import('../lib/license-issuer.js')

let eventSeq = 0
async function deliver(type, object) {
    stripe.webhooks.constructEvent.mockReturnValueOnce({ id: `evt_${++eventSeq}`, type, data: { object } })
    const res = {
        statusCode: 200,
        status(code) { this.statusCode = code; return this },
        json() { return this },
    }
    await stripeWebhookHandler({ headers: { 'stripe-signature': 'sig' }, body: Buffer.from('{}') }, res)
    return res
}

const row = () => db.prepare('SELECT tier, status FROM user_subscriptions WHERE user_id = 7').get()
const setRow = (tier, status) => db.prepare(`
    INSERT INTO user_subscriptions (user_id, tier, stripe_customer_id, stripe_subscription_id, status, billing_period)
    VALUES (7, ?, 'cus_7', 'sub_7', ?, 'monthly')
    ON CONFLICT(user_id) DO UPDATE SET tier = excluded.tier, status = excluded.status
`).run(tier, status)

const subUpdate = (status) => ({
    id: 'sub_7', status, metadata: { tier: 'pro' },
    current_period_start: 1_750_000_000, current_period_end: 1_752_000_000,
})

function checkout() {
    const app = express()
    app.use(express.json())
    app.use('/api/v1/billing', billingRouter)
    return request(app).post('/api/v1/billing/checkout').send({ tier: 'pro' })
}

describe('webhook event order and terminal states, real schema', () => {
    beforeAll(() => {
        db.prepare("INSERT INTO users (id, username, email) VALUES (7, 'buyer7', NULL)").run()
    })

    beforeEach(() => {
        db.prepare('DELETE FROM user_subscriptions').run()
        vi.clearAllMocks()
        stripe.subscriptions.retrieve.mockImplementation(async (id) => ({ id, status: 'active', items: { data: [{ current_period_end: 1_800_000_000 }] } }))
        stripe.customers.retrieve.mockImplementation(async (id) => ({ id, email: null }))
    })

    it('a late subscription.updated cannot put a cancelled customer back on Pro', async () => {
        setRow('pro', 'active')
        await deliver('customer.subscription.deleted', { id: 'sub_7' })
        expect(row()).toEqual({ tier: 'free', status: 'cancelled' })

        await deliver('customer.subscription.updated', subUpdate('active'))
        expect(row()).toEqual({ tier: 'free', status: 'cancelled' })

        const res = await checkout()
        expect(res.status).toBe(200)
    })

    it('a delayed first payment that fails never reaches a paid tier', async () => {
        setRow('free', 'incomplete')
        await deliver('invoice.payment_failed', { id: 'in_7', subscription: 'sub_7' })
        await deliver('customer.subscription.updated', subUpdate('past_due'))
        // Still 'incomplete', not 'past_due': Stripe retries, and the payment
        // that succeeds has to find the licence it owes.
        expect(row()).toEqual({ tier: 'free', status: 'incomplete' })
    })

    it('past_due keeps a tier the customer already paid for', async () => {
        setRow('pro', 'active')
        await deliver('customer.subscription.updated', subUpdate('past_due'))
        expect(row()).toEqual({ tier: 'pro', status: 'past_due' })
    })

    it('a full refund after the subscription ended frees the customer instead of holding them forever', async () => {
        setRow('free', 'cancelled')
        stripe.charges.retrieve.mockResolvedValueOnce({ id: 'ch_7', invoice: 'in_7' })
        stripe.invoices.retrieve.mockResolvedValueOnce({ id: 'in_7', subscription: 'sub_7' })
        stripe.subscriptions.retrieve.mockResolvedValue({ id: 'sub_7', status: 'canceled' })
        await deliver('charge.refunded', { id: 'ch_7', refunded: true })
        expect(row()).toEqual({ tier: 'free', status: 'cancelled' })
        expect(stripe.subscriptions.cancel).not.toHaveBeenCalled()

        const res = await checkout()
        expect(res.status).toBe(200)
    })

    it('a chargeback on a live subscription still holds the customer', async () => {
        setRow('pro', 'active')
        stripe.charges.retrieve.mockResolvedValueOnce({ id: 'ch_8', invoice: 'in_8' })
        stripe.invoices.retrieve.mockResolvedValueOnce({ id: 'in_8', subscription: 'sub_7' })
        await deliver('charge.dispute.created', { id: 'dp_8', charge: 'ch_8' })
        expect(row()).toEqual({ tier: 'free', status: 'disputed' })

        const res = await checkout()
        expect(res.status).toBe(409)
        expect(res.body.error).toBe('subscription_on_hold')
    })

    it("a dispute won on an ended subscription stores 'cancelled' on Free, never Stripe's 'canceled' on Pro", async () => {
        setRow('free', 'disputed')
        stripe.charges.retrieve.mockResolvedValueOnce({ id: 'ch_9', invoice: 'in_9' })
        stripe.invoices.retrieve.mockResolvedValueOnce({ id: 'in_9', subscription: 'sub_7' })
        stripe.subscriptions.retrieve.mockResolvedValue({ id: 'sub_7', status: 'canceled', metadata: { tier: 'pro' }, items: { data: [] } })
        await deliver('charge.dispute.closed', { id: 'dp_9', charge: 'ch_9', status: 'won' })
        expect(row()).toEqual({ tier: 'free', status: 'cancelled' })
    })

    it('a buyer with no email on the account or the customer still gets the key at the Checkout address', async () => {
        db.prepare(`INSERT INTO user_subscriptions (user_id, tier, stripe_customer_id, status) VALUES (7, 'free', 'cus_7', 'active')`).run()
        await deliver('checkout.session.completed', {
            id: 'cs_7', customer: 'cus_7', subscription: 'sub_7', payment_status: 'paid',
            metadata: { app: 'repomanager', userId: '7', tier: 'pro', billingPeriod: 'monthly' },
            customer_details: { email: 'typed-at-checkout@example.com' },
        })
        expect(row()).toEqual({ tier: 'pro', status: 'active' })
        expect(issueLicenseForCheckout).toHaveBeenCalledWith(expect.objectContaining({ email: 'typed-at-checkout@example.com' }))
    })
})
