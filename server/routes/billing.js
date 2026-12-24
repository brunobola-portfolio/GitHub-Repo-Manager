import { Router } from 'express';
import db from '../db.js';
import { requireAuth } from '../middleware/auth.js';
import { getStripe, isStripeEnabled } from '../lib/stripe.js';
import { config } from '../config.js';
import { z } from 'zod';
import logger from '../lib/logger.js';
import { sendError } from '../lib/response-shapes.js';

const router = Router();

// Statuses that mean "this user is already on a paying subscription".
// 'past_due' counts: the subscription still exists in Stripe and will retry,
// so opening a second checkout would double-bill rather than fix anything.
const ACTIVE_SUB_STATUSES = new Set(['active', 'trialing', 'past_due', 'incomplete']);

// Refunds and chargebacks suspend access WITHOUT cancelling the Stripe
// subscription (see the charge.refunded handler in stripe-webhooks.js), so the
// customer sees a Free UI over a subscription that is still billing them. They
// must be blocked from checkout for the same double-charge reason as the set
// above — but telling them they "already have an active subscription" would be
// a lie, hence the separate message. Only customer.subscription.deleted, which
// sets 'cancelled', frees a user to check out again.
const HELD_SUB_STATUSES = new Set(['refunded', 'disputed']);

// Stripe statuses of a subscription that bills, or will bill again. Not
// 'incomplete': a declined card leaves one behind for a day, and the buyer
// must be able to try again.
const LIVE_STRIPE_STATUSES = new Set(['active', 'trialing', 'past_due', 'unpaid', 'paused']);

async function subscriptionHasEnded(stripe, subscriptionId) {
    try {
        const live = await stripe.subscriptions.retrieve(subscriptionId);
        return live.status === 'canceled' || live.status === 'incomplete_expired';
    } catch (err) {
        if (err?.code === 'resource_missing') return true;
        throw err;
    }
}

async function hasLiveSubscription(stripe, customerId) {
    const { data } = await stripe.subscriptions.list({ customer: customerId, status: 'all', limit: 100 });
    return data.some((s) => LIVE_STRIPE_STATUSES.has(s.status));
}

async function customerExists(stripe, customerId) {
    try {
        const customer = await stripe.customers.retrieve(customerId);
        return !customer.deleted;
    } catch (err) {
        if (err?.code === 'resource_missing') return false;
        throw err;
    }
}

/**
 * Two checkout requests in flight for a user with no customer yet (a double
 * click) each created a customer, and the last write won. The session that
 * the browser then followed could belong to the overwritten customer, so the
 * webhook did not recognise the payment: the card was charged and nothing was
 * granted. One idempotency key per user (and per replaced customer) makes
 * Stripe hand both requests the same customer.
 */
async function createCustomer(stripe, userId, replacedCustomerId) {
    const user = db.prepare('SELECT email FROM users WHERE id = ?').get(userId);
    const customer = await stripe.customers.create(
        {
            metadata: { userId: String(userId) },
            ...(user?.email ? { email: user.email } : {}),
        },
        { idempotencyKey: `grm-customer-${userId}-${replacedCustomerId || 'first'}` },
    );
    return customer.id;
}

const checkoutSchema = z.object({
    tier: z.enum(['pro', 'enterprise']),
    // Billing cadence. Defaults to monthly so older clients (and any caller
    // that omits it) keep the previous behaviour. Yearly is only honoured when
    // a matching yearly price ID is configured (see resolvePriceId).
    billingPeriod: z.enum(['monthly', 'yearly']).default('monthly'),
});

// Map (tier, billingPeriod) → the configured Stripe price ID. Returns null when
// that combination has no price configured (e.g. yearly requested but
// STRIPE_PRICE_*_YEARLY is unset), which the caller turns into a 400 so we
// never silently fall back to the monthly price and mis-charge the buyer.
function resolvePriceId(tier, billingPeriod) {
    if (tier === 'pro') {
        return billingPeriod === 'yearly' ? config.stripePriceProYearly : config.stripePriceProMonthly;
    }
    return billingPeriod === 'yearly' ? config.stripePriceEnterpriseYearly : config.stripePriceEnterpriseMonthly;
}

// Whether yearly checkout is actually wired. The pricing page's monthly/yearly
// toggle is Pro-driven (Enterprise is Contact-Sales), so yearly is "available"
// only when Stripe is enabled AND a real Pro yearly price ID is configured.
function isYearlyBillingAvailable() {
    return isStripeEnabled() && !!config.stripePriceProYearly;
}

function requireStripe(req, res, next) {
    if (!isStripeEnabled()) {
        return res.status(503).json({ error: 'Billing is not configured' });
    }
    next();
}

// Resolved Stripe prices, cached. Operators configure price IDs, not amounts —
// the amount lives in Stripe — so this is the only honest source for what the
// pricing page should display. Without it the page showed a hardcoded $19
// while the checkout charged whatever the operator's price actually is.
//
// Cached because the pricing page hits this on every mount and prices change
// about never; a stale window of minutes cannot mis-charge anyone, since the
// checkout always uses the price ID rather than the number shown.
const PRICE_CACHE_TTL_MS = 10 * 60 * 1000;
let priceCache = { at: 0, value: null };

/**
 * Drop the cached prices. Mirrors `invalidate()` in lib/ai-health-probe.js —
 * the same affordance for the same reason: a cached lookup that survives
 * across tests makes each one depend on the order it ran in.
 */
export function invalidatePriceCache() {
    priceCache = { at: 0, value: null };
}

async function resolvePrices() {
    if (!isStripeEnabled()) return {};
    if (priceCache.value && Date.now() - priceCache.at < PRICE_CACHE_TTL_MS) return priceCache.value;

    const stripe = getStripe();
    if (!stripe) return {};

    const wanted = [
        ['pro', 'monthly', config.stripePriceProMonthly],
        ['pro', 'yearly', config.stripePriceProYearly],
        ['enterprise', 'monthly', config.stripePriceEnterpriseMonthly],
        ['enterprise', 'yearly', config.stripePriceEnterpriseYearly],
    ].filter(([, , id]) => !!id);

    const settled = await Promise.allSettled(
        wanted.map(([, , id]) => stripe.prices.retrieve(id)),
    );

    const prices = {};
    settled.forEach((outcome, i) => {
        const [tier, period] = wanted[i];
        // A price we cannot read is omitted, never guessed. The client keeps
        // its own default for that slot rather than advertising a number the
        // checkout would not honour.
        if (outcome.status !== 'fulfilled') {
            logger.warn({ tier, period }, 'Stripe price could not be resolved for /billing/config');
            return;
        }
        const price = outcome.value;
        if (!Number.isFinite(price?.unit_amount)) return;
        prices[tier] ??= {};
        prices[tier][period] = {
            amount: price.unit_amount,
            currency: price.currency,
            interval: price.recurring?.interval ?? null,
            // exclusive | inclusive | unspecified: whether VAT is added on top.
            taxBehavior: price.tax_behavior ?? 'unspecified',
        };
    });

    priceCache = { at: Date.now(), value: prices };
    return prices;
}

// Public capability probe — no auth so the (possibly logged-out) pricing page
// can feature-detect before rendering the yearly toggle, and read the prices it
// is about to advertise. Amounts and currency only: never a price ID, never a
// secret.
router.get('/config', async (req, res) => {
    let prices = {};
    try {
        prices = await resolvePrices();
    } catch (err) {
        // Never fail the pricing page over a price lookup — the booleans below
        // still drive the toggle, and the client falls back to its defaults.
        logger.warn({ err }, 'Failed to resolve Stripe prices for /billing/config');
    }
    res.json({
        stripeEnabled: isStripeEnabled(),
        // Whether checkout calculates VAT, so the pricing pages say "+ VAT" only
        // when it will actually be charged.
        automaticTax: Boolean(config.stripeAutomaticTax),
        yearlyBillingAvailable: isYearlyBillingAvailable(),
        prices,
    });
});

// Create checkout session
router.post('/checkout', requireAuth, requireStripe, async (req, res) => {
    try {
        const parsed = checkoutSchema.safeParse(req.body);
        if (!parsed.success) return res.status(400).json({ error: 'That request was missing something the server needs.', code: 'VALIDATION_ERROR' });

        const { tier, billingPeriod } = parsed.data;
        const stripe = getStripe();
        const userId = req.session.userId;

        let sub = db.prepare(
            'SELECT stripe_customer_id, stripe_subscription_id, status FROM user_subscriptions WHERE user_id = ?'
        ).get(userId);

        // A second checkout for a user who already pays creates a SECOND
        // Stripe subscription, while the webhook's ON CONFLICT(user_id) upsert
        // overwrites stripe_subscription_id — orphaning the first one, which
        // keeps billing forever with nothing in our DB pointing at it. Plan
        // changes belong in the billing portal, which prorates properly.
        // Stripe is asked first: a row left open by a lost or late webhook, for
        // a subscription that has ended, would refuse this customer for good.
        const rowIsOpen = ACTIVE_SUB_STATUSES.has(sub?.status) || HELD_SUB_STATUSES.has(sub?.status);
        if (sub?.stripe_subscription_id && rowIsOpen && await subscriptionHasEnded(stripe, sub.stripe_subscription_id)) {
            db.prepare(`UPDATE user_subscriptions SET tier = 'free', status = 'cancelled', updated_at = datetime('now') WHERE user_id = ?`).run(userId);
            sub = { ...sub, status: 'cancelled' };
        }

        if (sub?.stripe_subscription_id && ACTIVE_SUB_STATUSES.has(sub.status)) {
            return res.status(409).json({
                error: 'subscription_exists',
                message: 'You already have an active subscription. Use the billing portal to change your plan.',
            });
        }

        if (sub?.stripe_subscription_id && HELD_SUB_STATUSES.has(sub.status)) {
            return res.status(409).json({
                error: 'subscription_on_hold',
                message: 'Your subscription is on hold after a refund or payment dispute, and is still open in Stripe. Contact support to restore it — starting a new one here would bill you twice.',
            });
        }

        let customerId = sub?.stripe_customer_id;

        // A customer deleted in the Stripe dashboard leaves its id behind,
        // and every later checkout failed on "No such customer" for good.
        if (customerId && !(await customerExists(stripe, customerId))) {
            logger.warn({ userId, customerId }, 'Stored Stripe customer no longer exists; creating a new one');
            customerId = null;
        }

        if (!customerId) {
            customerId = await createCustomer(stripe, userId, sub?.stripe_customer_id);
            db.prepare(
                `INSERT INTO user_subscriptions (user_id, tier, stripe_customer_id, status)
                 VALUES (?, 'free', ?, 'active')
                 ON CONFLICT(user_id) DO UPDATE SET stripe_customer_id = ?`
            ).run(userId, customerId, customerId);
        }

        const priceId = resolvePriceId(tier, billingPeriod);
        if (!priceId) return res.status(400).json({ error: `Price not configured for ${tier} ${billingPeriod} plan` });

        // Tax is opt-in per deployment: automatic_tax makes Stripe refuse the
        // session unless Stripe Tax is set up on the account with at least one
        // registration, so a self-hosted operator who never touched Tax must
        // not have their checkout fail. Where it is on, the session collects
        // what a compliant invoice needs — a billing address (which decides the
        // VAT rate) and an optional VAT id (which triggers reverse charge for a
        // business buyer) — and writes both onto the customer.
        const tax = config.stripeAutomaticTax ? {
            automatic_tax: { enabled: true },
            billing_address_collection: 'required',
            tax_id_collection: { enabled: true },
            customer_update: { address: 'auto', name: 'auto' },
        } : {};
        // A checkout session stays open for 24 h. A second tab, or Back and
        // Upgrade again, used to leave two open sessions for one customer:
        // paying both created two subscriptions, and the webhook's upsert
        // orphaned the first, which kept billing with nothing pointing at it.
        // Only the newest session may be completed.
        try {
            const open = await stripe.checkout.sessions.list({ customer: customerId, status: 'open', limit: 10 });
            for (const stale of open?.data || []) {
                await stripe.checkout.sessions.expire(stale.id);
            }
        } catch (err) {
            logger.warn({ err, userId }, 'Could not expire earlier open checkout sessions');
        }

        // After the expiry above, so a session that was paid at that very
        // moment shows up here. Our own row only knows a subscription once the
        // webhook has run; until then a second payment would open a second one
        // and the webhook's upsert would lose track of the first.
        if (await hasLiveSubscription(stripe, customerId)) {
            logger.warn({ userId, customerId }, 'Checkout refused: the customer already has a live subscription in Stripe');
            return sendError(res, 409, 'This account already has a subscription. If you have just paid, wait a minute and reload this page. If your plan still does not show, contact support. Do not pay again.', { code: 'subscription_pending' });
        }

        // `app` must equal STRIPE_APP_TAG in stripe-webhooks.js: the webhook
        // ignores sessions tagged for another product on the same account.
        const metadata = { app: 'repomanager', userId: String(userId), tier, billingPeriod };
        const sessionParams = {
            customer: customerId,
            mode: 'subscription',
            line_items: [{ price: priceId, quantity: 1 }],
            // Copied onto the Subscription so later subscription.* events know
            // the tier without depending on price metadata; without it an
            // Enterprise subscription whose price lacked `metadata.tier` fell
            // back to 'pro' on its first update.
            subscription_data: { metadata },
            success_url: `${config.frontendUrl}/settings?billing=success`,
            // The client reads ?billing= on return (useAuthBootstrap) and maps
            // the path to its hash route (useAppRouter path aliases).
            cancel_url: `${config.frontendUrl}/pricing?billing=cancel`,
            metadata,
            // Codes are created and limited in the operator's own Stripe
            // dashboard (amount, product, redemptions, expiry); with none
            // defined the field accepts nothing. Nothing downstream reads the
            // amount paid, so a discounted checkout runs the same webhook,
            // licence and refund path as a full-price one.
            allow_promotion_codes: true,
            ...tax,
        };

        // The buyer ticks "I agree to the Terms" before paying. Stripe takes
        // the link from the account's public details and refuses the whole
        // session when none is set there, so an operator who never filled it
        // in gets the checkout without the tick box rather than no checkout.
        let session;
        try {
            session = await stripe.checkout.sessions.create({
                ...sessionParams,
                consent_collection: { terms_of_service: 'required' },
            });
        } catch (err) {
            if (!isTermsUrlMissing(err)) throw err;
            logger.warn('Stripe has no Terms of Service URL in its public details; checkout opens without the Terms consent');
            session = await stripe.checkout.sessions.create(sessionParams);
        }

        res.json({ url: session.url });
    } catch (err) {
        logger.error({ err }, 'Failed to create checkout session');
        res.status(500).json({ error: 'Failed to create checkout session' });
    }
});

// Customer portal
router.post('/portal', requireAuth, requireStripe, async (req, res) => {
    try {
        const stripe = getStripe();
        const sub = db.prepare('SELECT stripe_customer_id FROM user_subscriptions WHERE user_id = ?').get(req.session.userId);
        if (!sub?.stripe_customer_id) return res.status(400).json({ error: 'No billing account found' });

        const session = await stripe.billingPortal.sessions.create({
            customer: sub.stripe_customer_id,
            return_url: `${config.frontendUrl}/settings`,
            // Named explicitly when configured: a configuration created via
            // the API is never Stripe's "default", and without a default the
            // call fails in live mode — the one button that lets a customer
            // cancel would 500.
            ...(config.stripePortalConfiguration ? { configuration: config.stripePortalConfiguration } : {}),
        });

        res.json({ url: session.url });
    } catch (err) {
        logger.error({ err }, 'Failed to create portal session');
        res.status(500).json({ error: 'Failed to create portal session' });
    }
});

// Get subscription status
router.get('/subscription', requireAuth, (req, res) => {
    const sub = db.prepare(
        'SELECT tier, status, current_period_end, stripe_subscription_id FROM user_subscriptions WHERE user_id = ?'
    ).get(req.session.userId);

    res.json(sub || { tier: 'free', status: 'active', current_period_end: null });
});

// Stripe refuses consent_collection.terms_of_service when the account has no
// Terms URL in its public details; any other error is a real failure.
function isTermsUrlMissing(err) {
    if (err?.type !== 'StripeInvalidRequestError') return false;
    return String(err.param || '').startsWith('consent_collection')
        || /terms of service/i.test(String(err.message || ''));
}

export default router;
