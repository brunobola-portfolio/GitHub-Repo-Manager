// @vitest-environment node
/**
 * The webhook's ownership checks against the real schema.
 *
 * stripe-webhooks.test.js proves the guard logic with a scripted database;
 * a wrong column or parameter order in the ownership SQL would still pass
 * there. Here the checkout route and the webhook share one migrated
 * in-memory database, so the first purchase is granted only if the customer
 * the route stored is the one the webhook looks up.
 */
import { describe, it, expect, vi, beforeAll } from 'vitest'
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
    requireAuth: (req, _res, next) => { req.session = { userId: 42 }; next() },
}))

vi.mock('../lib/license-issuer.js', async (io) => ({
    ...(await io()),
    issueLicenseForCheckout: vi.fn(async () => ({ licenseKey: 'lic_fake', emailDelivered: true })),
    revokeSubscriptionLicenses: vi.fn(() => 0),
}))

vi.mock('../middleware/require-tier.js', () => ({ refreshLicenseCache: vi.fn(async () => null) }))

const stripe = {
    customers: {
        create: vi.fn(async () => ({ id: 'cus_ours' })),
        retrieve: vi.fn(async () => ({ email: 'buyer@example.com', name: 'Buyer' })),
    },
    checkout: {
        sessions: {
            create: vi.fn(async (args) => ({ id: 'cs_ours', url: 'https://checkout.stripe.test/cs_ours', metadata: args.metadata })),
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

async function deliver(event) {
    stripe.webhooks.constructEvent.mockReturnValueOnce(event)
    const res = {
        statusCode: 200,
        body: null,
        status(code) { this.statusCode = code; return this },
        json(payload) { this.body = payload; return this },
    }
    await stripeWebhookHandler({ headers: { 'stripe-signature': 'sig' }, body: Buffer.from('{}') }, res)
    return res
}

const row = () => db.prepare('SELECT tier, status, stripe_customer_id, stripe_subscription_id FROM user_subscriptions WHERE user_id = 42').get()

describe('webhook ownership against the real schema', () => {
    let sessionMetadata

    beforeAll(async () => {
        db.prepare("INSERT INTO users (id, username, email) VALUES (42, 'buyer', 'buyer@example.com')").run()
        const app = express()
        app.use(express.json())
        app.use('/api/v1/billing', billingRouter)
        const res = await request(app).post('/api/v1/billing/checkout').send({ tier: 'pro' })
        expect(res.status).toBe(200)
        sessionMetadata = stripe.checkout.sessions.create.mock.calls[0][0].metadata
    })

    it('the checkout route stored the customer before the session existed', () => {
        expect(row()).toMatchObject({ tier: 'free', stripe_customer_id: 'cus_ours' })
    })

    it('a checkout from another customer carrying the same userId grants nothing', async () => {
        const res = await deliver({ id: 'evt_foreign', type: 'checkout.session.completed', data: { object: {
            id: 'cs_foreign', metadata: { userId: '42', tier: 'pro' }, customer: 'cus_elsewhere', subscription: 'sub_elsewhere', payment_status: 'paid',
        } } })
        expect(res.statusCode).toBe(200)
        expect(row()).toMatchObject({ tier: 'free', stripe_subscription_id: null })
        expect(issueLicenseForCheckout).not.toHaveBeenCalled()
    })

    it('our own checkout is granted and issues a key', async () => {
        const res = await deliver({ id: 'evt_ours', type: 'checkout.session.completed', data: { object: {
            id: 'cs_ours', metadata: sessionMetadata, customer: 'cus_ours', subscription: 'sub_ours', payment_status: 'paid',
        } } })
        expect(res.statusCode).toBe(200)
        expect(row()).toMatchObject({ tier: 'pro', status: 'active', stripe_subscription_id: 'sub_ours' })
        expect(issueLicenseForCheckout).toHaveBeenCalledOnce()
    })

    it('a full refund of another product leaves its subscription and our customer alone', async () => {
        stripe.charges.retrieve.mockResolvedValueOnce({ id: 'ch_other', invoice: 'in_other' })
        stripe.invoices.retrieve.mockResolvedValueOnce({ id: 'in_other', subscription: 'sub_other_product' })
        const res = await deliver({ id: 'evt_other_refund', type: 'charge.refunded', data: { object: { id: 'ch_other', refunded: true } } })
        expect(res.statusCode).toBe(200)
        expect(stripe.subscriptions.cancel).not.toHaveBeenCalled()
        expect(row()).toMatchObject({ tier: 'pro', status: 'active' })
    })

    it('a full refund of our own subscription still cancels it and downgrades', async () => {
        stripe.charges.retrieve.mockResolvedValueOnce({ id: 'ch_ours', invoice: 'in_ours' })
        stripe.invoices.retrieve.mockResolvedValueOnce({ id: 'in_ours', subscription: 'sub_ours' })
        const res = await deliver({ id: 'evt_our_refund', type: 'charge.refunded', data: { object: { id: 'ch_ours', refunded: true } } })
        expect(res.statusCode).toBe(200)
        expect(stripe.subscriptions.cancel).toHaveBeenCalledWith('sub_ours', { prorate: false, invoice_now: false })
        expect(row()).toMatchObject({ tier: 'free', status: 'refunded' })
    })
})
