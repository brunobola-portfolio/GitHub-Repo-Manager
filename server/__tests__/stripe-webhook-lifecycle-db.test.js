// @vitest-environment node
/**
 * A customer's life after the first payment, against the real schema and the
 * real licence issuer: cancelling and subscribing again, a payment that fails
 * and then succeeds, a bank inquiry, a change of plan, and a process that dies
 * before the key is emailed. Each case comes from the 2026-12-24 review.
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from 'vitest'
import request from 'supertest'
import express from 'express'
import { generateKeyPair, exportPKCS8, decodeJwt } from 'jose'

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
    default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), fatal: vi.fn() },
}))

vi.mock('../middleware/auth.js', () => ({
    requireAuth: (req, _res, next) => { req.session = { userId: 7 }; next() },
}))

vi.mock('../middleware/require-tier.js', () => ({ refreshLicenseCache: vi.fn(async () => null) }))

const sendEmail = vi.fn(async () => ({ ok: true }))
vi.mock('../lib/email.js', () => ({ sendEmail: (...a) => sendEmail(...a), isEmailDeliveryConfigured: () => true }))

const NOW = Math.floor(Date.now() / 1000)
const MONTH = 30 * 86400
const live = {}
const invoices = []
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
        retrieve: vi.fn(async (id) => ({ id, ...live[id] })),
        list: vi.fn(async () => ({ data: Object.entries(live).map(([id, s]) => ({ id, ...s })) })),
        cancel: vi.fn(async (id) => { live[id].status = 'canceled' }),
        update: vi.fn(async () => ({})),
    },
    charges: { retrieve: vi.fn(async (id) => ({ id, invoice: id.replace('ch_', 'in_') })) },
    invoices: {
        retrieve: vi.fn(async (id) => ({ id, subscription: id.replace('in_', 'sub_') })),
        list: vi.fn(async ({ subscription, status, limit }) => ({
            data: invoices.filter((i) => i.subscription === subscription && (!status || i.status === status)).slice(0, limit),
        })),
    },
    webhooks: { constructEvent: vi.fn() },
}
vi.mock('../lib/stripe.js', () => ({ getStripe: () => stripe, isStripeEnabled: () => true }))

const { default: db } = await import('../db.js')
const { default: billingRouter } = await import('../routes/billing.js')
const { stripeWebhookHandler } = await import('../routes/stripe-webhooks.js')
const { resendSubscriptionLicense } = await import('../lib/license-issuer.js')

const app = express()
app.use(express.json())
app.use('/api/v1/billing', billingRouter)
const checkout = () => request(app).post('/api/v1/billing/checkout').send({ tier: 'pro' })

let seq = 0
async function deliver(type, object) {
    stripe.webhooks.constructEvent.mockReturnValueOnce({ id: `evt_${++seq}`, type, data: { object } })
    const res = { statusCode: 200, status(code) { this.statusCode = code; return this }, json() { return this } }
    await stripeWebhookHandler({ headers: { 'stripe-signature': 'sig' }, body: Buffer.from('{}') }, res)
    expect(res.statusCode).toBe(200)
}

function subscription({ tier = 'pro', interval = 'month', status = 'active', end = NOW + MONTH } = {}) {
    return {
        status, current_period_start: NOW, current_period_end: end, metadata: {},
        items: { data: [{ current_period_end: end, price: { metadata: { tier }, recurring: { interval } } }] },
    }
}
const updated = (id) => deliver('customer.subscription.updated', { id, ...live[id] })
const pays = (sub, over = {}) => deliver('checkout.session.completed', {
    id: `cs_${sub}`, customer: 'cus_7', subscription: sub, payment_status: 'paid',
    metadata: { app: 'repomanager', userId: '7', tier: 'pro', billingPeriod: 'monthly' },
    customer_details: { email: 'buyer@example.com' }, ...over,
})
async function buys(sub, over) {
    live[sub] = subscription()
    await pays(sub, over)
}
const row = () => db.prepare('SELECT tier, status, billing_period, stripe_subscription_id AS sub FROM user_subscriptions WHERE user_id = 7').get()
const keys = (sub) => db.prepare('SELECT * FROM issued_licenses WHERE stripe_subscription_id = ? ORDER BY id').all(sub)
const claims = (key) => decodeJwt(key.license_key.slice('grm_lic_'.length))

beforeAll(async () => {
    const { privateKey } = await generateKeyPair('EdDSA', { extractable: true })
    process.env.LICENSE_SIGNING_PRIVATE_KEY_PEM = await exportPKCS8(privateKey)
    db.prepare("INSERT INTO users (id, username, email) VALUES (7, 'buyer7', NULL)").run()
})
afterAll(() => { delete process.env.LICENSE_SIGNING_PRIVATE_KEY_PEM })

beforeEach(() => {
    for (const t of ['user_subscriptions', 'issued_licenses', 'revoked_licenses', 'email_dead_letter']) db.prepare(`DELETE FROM ${t}`).run()
    for (const id of Object.keys(live)) delete live[id]
    invoices.length = 0
    vi.clearAllMocks()
    sendEmail.mockResolvedValue({ ok: true })
    db.prepare("INSERT INTO user_subscriptions (user_id, tier, stripe_customer_id, status) VALUES (7, 'free', 'cus_7', 'active')").run()
})

describe('cancelling and subscribing again', () => {
    beforeEach(async () => {
        await buys('sub_old')
        live.sub_old.status = 'canceled'
        await deliver('customer.subscription.deleted', { id: 'sub_old' })
        await buys('sub_new')
    })

    it('a refund of the earlier subscription revokes its key and leaves the new one alone', async () => {
        await deliver('charge.refunded', { id: 'ch_old', refunded: true })
        expect(keys('sub_old')[0].revoke_reason).toBe('refund')
        expect(keys('sub_new')[0].revoked_at).toBeNull()
        expect(row()).toMatchObject({ tier: 'pro', status: 'active', sub: 'sub_new' })
        expect(stripe.subscriptions.cancel).not.toHaveBeenCalled()
    })

    it('a lost dispute on the earlier subscription revokes its key too', async () => {
        await deliver('charge.dispute.closed', { id: 'dp_1', charge: 'ch_old', status: 'lost' })
        expect(keys('sub_old')[0].revoke_reason).toBe('dispute')
        expect(row()).toMatchObject({ tier: 'pro', status: 'active' })
    })
})

describe('checkout asks Stripe before opening a second subscription', () => {
    for (const status of ['active', 'trialing', 'past_due', 'unpaid', 'paused']) {
        it(`refuses while a '${status}' subscription exists that no webhook has reported yet`, async () => {
            live.sub_a = subscription({ status })
            const res = await checkout()
            expect(res.status).toBe(409)
            expect(res.body.code).toBe('subscription_pending')
            expect(res.body.error).toMatch(/Do not pay again/)
            expect(stripe.checkout.sessions.create).not.toHaveBeenCalled()
        })
    }

    for (const status of ['canceled', 'incomplete_expired', 'incomplete']) {
        it(`opens when the only subscription is '${status}'`, async () => {
            live.sub_a = subscription({ status })
            expect((await checkout()).status).toBe(200)
        })
    }

    it('looks for a subscription only after the open sessions are closed', async () => {
        stripe.checkout.sessions.list.mockResolvedValueOnce({ data: [{ id: 'cs_open' }] })
        await checkout()
        expect(stripe.checkout.sessions.expire.mock.invocationCallOrder[0])
            .toBeLessThan(stripe.subscriptions.list.mock.invocationCallOrder[0])
    })

    it('frees a customer whose cancellation never reached us', async () => {
        await buys('sub_a')
        live.sub_a.status = 'canceled'
        expect((await checkout()).status).toBe(200)
        expect(row()).toMatchObject({ tier: 'free', status: 'cancelled' })
    })
})

describe('a subscription that has ended stays ended', () => {
    beforeEach(async () => {
        await buys('sub_a')
        live.sub_a.status = 'canceled'
        await deliver('customer.subscription.deleted', { id: 'sub_a' })
    })

    it.each(['invoice.payment_failed', 'invoice.paid'])('%s on its last invoice does not reopen it', async (type) => {
        await deliver(type, { id: 'in_last', subscription: 'sub_a' })
        expect(row()).toMatchObject({ tier: 'free', status: 'cancelled' })
    })
})

describe('a bank inquiry', () => {
    it('gives the customer the plan back when it closes without a dispute', async () => {
        await buys('sub_a')
        await deliver('charge.dispute.created', { id: 'dp_1', charge: 'ch_a', status: 'warning_needs_response' })
        expect(row()).toMatchObject({ tier: 'free', status: 'disputed' })
        await deliver('charge.dispute.closed', { id: 'dp_1', charge: 'ch_a', status: 'warning_closed' })
        expect(row()).toMatchObject({ tier: 'pro', status: 'active' })
    })
})

describe('a first payment that settles later', () => {
    beforeEach(async () => {
        await buys('sub_a', { payment_status: 'unpaid' })
        expect(keys('sub_a')).toHaveLength(0)
    })

    it('fails once, then succeeds: the plan and one key arrive', async () => {
        await deliver('invoice.payment_failed', { id: 'in_a', subscription: 'sub_a' })
        live.sub_a.status = 'past_due'
        await updated('sub_a')
        live.sub_a.status = 'active'
        await updated('sub_a')
        expect(row().tier).toBe('free')
        await deliver('invoice.paid', { id: 'in_a', subscription: 'sub_a', billing_reason: 'subscription_create', customer_email: 'buyer@example.com' })
        expect(row()).toMatchObject({ tier: 'pro', status: 'active' })
        expect(keys('sub_a')).toHaveLength(1)
        expect(sendEmail).toHaveBeenCalledOnce()
    })

    it('a credit invoice for a change of plan, paid at zero, grants nothing', async () => {
        const zero = { subscription: 'sub_a', customer_email: 'buyer@example.com', amount_paid: 0 }
        await deliver('invoice.paid', { id: 'in_credit', billing_reason: 'subscription_update', ...zero })
        await deliver('invoice.paid', { id: 'in_cycle0', billing_reason: 'subscription_cycle', ...zero })
        expect(row()).toMatchObject({ tier: 'free', status: 'incomplete' })
        expect(keys('sub_a')).toHaveLength(0)
        await deliver('invoice.paid', { id: 'in_cycle', billing_reason: 'subscription_cycle', ...zero, amount_paid: 1900 })
        expect(row()).toMatchObject({ tier: 'pro', status: 'active' })
        expect(keys('sub_a')).toHaveLength(1)
    })

    it('a later cycle that credit paid in part grants nothing, one paid in money does', async () => {
        await deliver('invoice.paid', { id: 'in_c1', subscription: 'sub_a', billing_reason: 'subscription_cycle', amount_paid: 50, starting_balance: -450, customer_email: 'buyer@example.com' })
        expect(keys('sub_a')).toHaveLength(0)
        await deliver('invoice.paid', { id: 'in_c2', subscription: 'sub_a', billing_reason: 'subscription_cycle', amount_paid: 500, starting_balance: 0, customer_email: 'buyer@example.com' })
        expect(keys('sub_a')).toHaveLength(1)
    })

    it('a free first period from a promotion code still delivers', async () => {
        await deliver('invoice.paid', { id: 'in_free', subscription: 'sub_a', billing_reason: 'subscription_create', customer_email: 'buyer@example.com', amount_paid: 0 })
        expect(row()).toMatchObject({ tier: 'pro', status: 'active' })
    })

    it("ends without ever being paid: closed with our spelling, and free to check out", async () => {
        live.sub_a.status = 'canceled'
        await updated('sub_a')
        expect(row()).toMatchObject({ tier: 'free', status: 'cancelled' })
        expect((await checkout()).status).toBe(200)
    })
})

describe('a change of plan', () => {
    const paidUpdate = (id, lines) => deliver('invoice.paid', {
        id, subscription: 'sub_a', billing_reason: 'subscription_update', customer_email: 'buyer@example.com', lines: { data: lines || [] },
    })
    beforeEach(async () => { await buys('sub_a'); sendEmail.mockClear() })

    it('monthly to yearly emails a key for the year, whichever event comes first', async () => {
        const end = NOW + 365 * 86400
        live.sub_a = subscription({ interval: 'year', end })
        await paidUpdate('in_u')
        await updated('sub_a')
        expect(row().billing_period).toBe('yearly')
        const key = keys('sub_a').at(-1)
        expect(key).toMatchObject({ tier: 'pro', billing_period: 'yearly' })
        expect(claims(key).exp).toBeGreaterThan(end)
        expect(sendEmail).toHaveBeenCalledOnce()
        expect(sendEmail.mock.calls[0][0].subject).toMatch(/^Your new /)
        expect(sendEmail.mock.calls[0][0].text).toMatch(/Your plan is now Pro/)
    })

    it('Pro to Enterprise emails an Enterprise key', async () => {
        live.sub_a = subscription({ tier: 'enterprise' })
        await paidUpdate('in_u')
        expect(claims(keys('sub_a').at(-1)).tier).toBe('enterprise')
    })

    it('an upgrade leaves the previous key working until the install picks the new one up', async () => {
        live.sub_a = subscription({ tier: 'enterprise' })
        await paidUpdate('in_u')
        expect(keys('sub_a').map((k) => k.revoked_at)).toEqual([null, null])
    })

    it('Enterprise to Pro revokes the Enterprise key', async () => {
        live.sub_a = subscription({ tier: 'enterprise' })
        await paidUpdate('in_up')
        live.sub_a = subscription()
        await updated('sub_a')
        await paidUpdate('in_down', [])
        expect(keys('sub_a').map((k) => [k.tier, k.revoke_reason])).toEqual([['pro', null], ['enterprise', 'superseded'], ['pro', null]])
    })

    it('yearly to monthly replaces the key that ran for the year', async () => {
        live.sub_a = subscription({ interval: 'year', end: NOW + 365 * 86400 })
        await paidUpdate('in_y')
        live.sub_a = subscription()
        await paidUpdate('in_m')
        expect(keys('sub_a').filter((k) => !k.revoked_at).every((k) => k.billing_period === 'monthly')).toBe(true)
        expect(db.prepare("SELECT COUNT(*) AS n FROM revoked_licenses WHERE reason = 'superseded'").get().n).toBe(1)
    })

    it('takes the end from the subscription, not from the credit line of the old plan', async () => {
        live.sub_a = subscription({ tier: 'enterprise' })
        await paidUpdate('in_u', [{ period: { end: NOW + 300 * 86400 } }])
        expect(claims(keys('sub_a').at(-1)).exp).toBeLessThan(NOW + 60 * 86400)
    })

    it('sends nothing when neither plan nor period changed', async () => {
        await paidUpdate('in_u')
        expect(keys('sub_a')).toHaveLength(1)
        expect(sendEmail).not.toHaveBeenCalled()
    })
})

describe('a credit for time that was never paid', () => {
    const paid = (id, reason, amount, balance = 0) => deliver('invoice.paid', {
        id, subscription: 'sub_a', billing_reason: reason, amount_paid: amount, starting_balance: balance, customer_email: 'buyer@example.com', lines: { data: [] },
    })
    beforeEach(async () => {
        await buys('sub_a')
        invoices.push({ id: 'in_owed', subscription: 'sub_a', billing_reason: 'subscription_cycle', status: 'open', lines: { data: [{ period: { end: NOW + MONTH } }] } })
        await deliver('invoice.payment_failed', { id: 'in_owed', subscription: 'sub_a' })
        live.sub_a = subscription({ interval: 'year', end: NOW + 365 * 86400 })
    })

    it.each(['draft', 'open', 'uncollectible'])('buys no key while the renewal is %s: neither at the change of plan nor at the renewals it covers', async (status) => {
        invoices[0].status = status
        await paid('in_change', 'subscription_update', 0)
        await paid('in_next', 'subscription_cycle', 0)
        expect(keys('sub_a')).toHaveLength(1)
        expect(row().status).toBe('past_due')
    })

    it('gives way to the key once the owed invoice is paid', async () => {
        await paid('in_change', 'subscription_update', 0)
        await updated('sub_a')
        invoices[0].status = 'paid'
        await paid('in_owed', 'subscription_cycle', 500)
        expect(keys('sub_a').at(-1)).toMatchObject({ stripe_session_id: 'in_owed', billing_period: 'yearly' })
        expect(row().status).toBe('active')
    })

    it('does not hold back a renewal that was paid with money', async () => {
        await paid('in_next', 'subscription_cycle', 500)
        expect(keys('sub_a')).toHaveLength(2)
    })

    it.each([
        ['the operator raised by hand', { billing_reason: 'manual' }],
        ['the operator voided', { status: 'void' }],
    ])('ignores an invoice %s', async (_name, over) => {
        Object.assign(invoices[0], over)
        await paid('in_change', 'subscription_update', 0)
        expect(keys('sub_a')).toHaveLength(2)
    })

    it('counts a debt whose period has ended while no money comes in', async () => {
        invoices[0].lines.data[0].period.end = NOW - 1
        await paid('in_next', 'subscription_cycle', 0)
        await paid('in_change', 'subscription_update', 0)
        expect(keys('sub_a')).toHaveLength(1)
    })

    it.each(['subscription_cycle', 'subscription_update'])('a %s that credit paid in part buys no key either', async (reason) => {
        invoices[0].lines.data[0].period.end = NOW - 1
        await paid('in_part', reason, 50, -450)
        expect(keys('sub_a')).toHaveLength(1)
    })

    it('credit is no obstacle to a customer who owes nothing', async () => {
        invoices.length = 0
        await paid('in_next', 'subscription_cycle', 0, -500)
        expect(keys('sub_a')).toHaveLength(2)
    })

    it('an upgrade paid with money gets its key once the unpaid period is over, not before', async () => {
        await paid('in_early', 'subscription_update', 900)
        expect(keys('sub_a')).toHaveLength(1)
        invoices[0].lines.data[0].period.end = NOW - 1
        await paid('in_late', 'subscription_update', 900)
        expect(keys('sub_a')).toHaveLength(2)
    })

    it('counts an invoice that names no period as owed', async () => {
        delete invoices[0].lines
        await paid('in_change', 'subscription_update', 900)
        expect(keys('sub_a')).toHaveLength(1)
    })

    it('counts a first payment that was never made', async () => {
        invoices[0].billing_reason = 'subscription_create'
        await paid('in_change', 'subscription_update', 0)
        expect(keys('sub_a')).toHaveLength(1)
    })

    it('finds the debt behind any number of paid invoices', async () => {
        for (let i = 0; i < 100; i++) invoices.unshift({ id: `in_p${i}`, subscription: 'sub_a', billing_reason: 'subscription_update', status: 'paid' })
        await paid('in_change', 'subscription_update', 0)
        expect(keys('sub_a')).toHaveLength(1)
    })
})

describe('a key that was saved but never emailed', () => {
    const undeliver = () => db.prepare('UPDATE issued_licenses SET email_delivered = 0').run()
    beforeEach(async () => { await buys('sub_a'); sendEmail.mockClear() })

    it("is sent by Stripe's retry, as the same message", async () => {
        undeliver()
        await pays('sub_a')
        expect(keys('sub_a')).toHaveLength(1)
        expect(sendEmail).toHaveBeenCalledOnce()
        expect(sendEmail.mock.calls[0][0]).toMatchObject({ to: 'buyer@example.com', idempotencyKey: 'license-cs_sub_a' })
        expect(sendEmail.mock.calls[0][0].text).toContain(keys('sub_a')[0].license_key)
        expect(keys('sub_a')[0].email_delivered).toBe(1)
    })

    it('is left to the email worker when a retry is already queued', async () => {
        undeliver()
        db.prepare("INSERT INTO email_dead_letter (to_address, subject, context_json) VALUES ('b@example.com', 's', ?)")
            .run(JSON.stringify({ stripeSessionId: 'cs_sub_a' }))
        await pays('sub_a')
        expect(sendEmail).not.toHaveBeenCalled()
    })

    it('is not sent after a refund', async () => {
        undeliver()
        db.prepare("UPDATE issued_licenses SET revoked_at = datetime('now')").run()
        await pays('sub_a')
        expect(sendEmail).not.toHaveBeenCalled()
    })

    it('can be sent by the operator to the address in the key when the account has none', async () => {
        await expect(resendSubscriptionLicense('sub_a')).resolves.toEqual({ emailDelivered: true })
        expect(sendEmail.mock.calls[0][0].to).toBe('buyer@example.com')
    })
})
