import { getStripe, isStripeEnabled } from '../lib/stripe.js';
import { config } from '../config.js';
import db from '../db.js';
import logger from '../lib/logger.js';
import { sendError } from '../lib/response-shapes.js';
import { reportException } from '../lib/monitoring.js';
import { issueLicenseForCheckout, resolveLicenseOrg, revokeSubscriptionLicenses, supersedeOutrankingKeys, holdsKeyFor } from '../lib/license-issuer.js';

// A claim this old belongs to a process that died mid-event. Processing
// one event (Stripe API reads, licence signing, one e-mail) takes seconds.
export const WEBHOOK_CLAIM_LEASE_MS = 5 * 60 * 1000;

const VALID_TIERS = new Set(['free', 'pro', 'enterprise']);

// A refund or chargeback suspends access, but the Stripe subscription itself
// is untouched and keeps producing `customer.subscription.updated` events with
// status 'active'. Letting those through would silently restore the tier of a
// customer who took their money back, so the hold survives until it is cleared
// deliberately — `charge.dispute.closed` with status 'won', or an operator.
const HOLD_STATUSES = new Set(['refunded', 'disputed']);

// The only Stripe statuses that may raise a row to a paid tier. 'past_due'
// keeps a tier the customer already paid for, but must never grant one: a
// first payment that failed reaches 'past_due' without a cent having arrived.
const GRANTING_STATUSES = new Set(['active', 'trialing']);

// Stripe spells it 'canceled'; every reader here (checkout, erasure, admin)
// tests for 'cancelled', so a row must never store Stripe's spelling.
function localStatus(stripeStatus) {
    return stripeStatus === 'canceled' ? 'cancelled' : stripeStatus;
}

// Marks the checkout sessions and subscriptions this app creates
// (routes/billing.js). The Stripe account can sell other things too, and this
// endpoint receives every event on it.
export const STRIPE_APP_TAG = 'repomanager';

/**
 * Whether a subscription is one this install sold. A refund or dispute on
 * another product's charge must never cancel, pause or resume that product's
 * subscription from here; the row is written by checkout.session.completed,
 * so anything without one was not sold by this app.
 *
 * A customer has one row, holding the latest subscription. Someone who
 * cancelled and subscribed again is known by the keys issued for the earlier
 * one; without them, refunding it left those keys working.
 */
function ownsSubscription(subscriptionId) {
    if (!subscriptionId) return false;
    return !!db.prepare('SELECT 1 AS owned FROM user_subscriptions WHERE stripe_subscription_id = ?').get(subscriptionId)
        || !!db.prepare('SELECT 1 AS owned FROM issued_licenses WHERE stripe_subscription_id = ?').get(subscriptionId);
}

/** 'yearly' | 'monthly' from the subscription's price, or null when it does not say. */
function billingPeriodOf(sub) {
    const interval = sub?.items?.data?.[0]?.price?.recurring?.interval;
    if (interval === 'year') return 'yearly';
    return interval === 'month' ? 'monthly' : null;
}

/**
 * Whether a completed checkout came from this install. Our checkout creates
 * the Stripe customer and stores it against the user before the session
 * exists, so a session whose customer is not that user's was made elsewhere,
 * even when it happens to carry a `userId` in its metadata.
 */
function ownsCheckout(session, userId) {
    const tag = session.metadata?.app;
    if (tag && tag !== STRIPE_APP_TAG) return false;
    if (!userId || !session.customer) return false;
    return !!db.prepare('SELECT 1 AS owned FROM user_subscriptions WHERE user_id = ? AND stripe_customer_id = ?').get(userId, session.customer);
}

/**
 * Cross-check the tier from session/subscription metadata against the actual
 * price object's metadata. If they disagree, log a warning and prefer the
 * price's tier (it's the source of truth — session metadata can be stale or
 * tampered if the Stripe account is compromised). Falls back to the supplied
 * `metadataTier` if we can't fetch the price (e.g. line items missing).
 */
export async function reconcileTierFromPrice(stripe, sessionOrSub, metadataTier, sessionId) {
    try {
        let priceTier = null;
        if (sessionId) {
            const items = await stripe.checkout.sessions.listLineItems(sessionId, { expand: ['data.price'], limit: 5 });
            priceTier = items.data?.[0]?.price?.metadata?.tier || null;
        } else if (sessionOrSub?.items?.data?.[0]?.price?.metadata?.tier) {
            priceTier = sessionOrSub.items.data[0].price.metadata.tier;
        }
        if (priceTier && VALID_TIERS.has(priceTier)) {
            if (metadataTier && metadataTier !== priceTier) {
                logger.warn({ priceTier, metadataTier }, 'Stripe webhook: tier mismatch between session metadata and price metadata; using price metadata');
            }
            return priceTier;
        }
    } catch (err) {
        logger.warn({ err }, 'Stripe webhook: failed to reconcile tier from price; using metadata fallback');
    }
    return VALID_TIERS.has(metadataTier) ? metadataTier : 'pro';
}

/**
 * Read both shapes Stripe has sent since 2025-03-31.basil, once, at the door.
 *
 * The endpoint pins no API version, so events render at the account default.
 * From basil onward `current_period_start/end` left the Subscription object
 * for its items, and the invoice→subscription pointer moved from
 * `invoice.subscription` to `invoice.parent.subscription_details.subscription`.
 * Every handler below reads the older names; on a basil-default account a
 * first purchase still works (it reads only session.*) while renewals,
 * dunning and delayed-payment completions silently no-op and
 * `customer.subscription.updated` throws on `new Date(undefined)`. Filling
 * the older names from the newer ones here is smaller and safer than
 * touching a dozen call sites, and it does nothing on a pre-basil payload.
 */
export function normaliseStripeEventShape(event) {
    const obj = event?.data?.object;
    if (!obj || typeof obj !== 'object') return event;
    if (obj.object === 'invoice' && !obj.subscription) {
        const viaParent = obj.parent?.subscription_details?.subscription;
        if (viaParent) obj.subscription = typeof viaParent === 'string' ? viaParent : viaParent.id;
    }
    if (obj.object === 'subscription') {
        const item = obj.items?.data?.[0];
        if (obj.current_period_start == null && item?.current_period_start != null) obj.current_period_start = item.current_period_start;
        if (obj.current_period_end == null && item?.current_period_end != null) obj.current_period_end = item.current_period_end;
    }
    return event;
}

/**
 * End of the period an invoice paid for, in unix seconds. A renewal invoice
 * carries one subscription line; proration can add more, so the latest end
 * wins. null when Stripe sent no period (the issuer then counts months).
 */
export function invoicePeriodEnd(invoice) {
    const ends = (invoice?.lines?.data || []).map((l) => l?.period?.end).filter(Number.isFinite);
    return ends.length ? Math.max(...ends) : null;
}

async function subscriptionPeriodEnd(stripe, subscriptionId) {
    if (!subscriptionId) return null;
    try {
        const sub = await stripe.subscriptions.retrieve(subscriptionId);
        const end = sub?.current_period_end ?? sub?.items?.data?.[0]?.current_period_end;
        return Number.isFinite(end) ? end : null;
    } catch (err) {
        // The key still gets a calendar-month expiry; only the grace is lost.
        logger.warn({ err, subscriptionId }, 'stripe-webhook: could not read the subscription period end');
        return null;
    }
}

const PLAN_INVOICES = new Set(['subscription_create', 'subscription_cycle', 'subscription_update']);

/** Paid with money alone, no account credit. A negative starting balance is credit. */
const paidInMoney = (invoice) => invoice.amount_paid > 0 && !(invoice.starting_balance < 0);

/**
 * Whether an invoice may have been covered by credit for time nobody paid: the
 * subscription still owes its first payment, a renewal or a plan change.
 *
 * Where credit was used, any such debt counts, however old: the credit of a
 * large plan pays for a small one long after its own period ended. An invoice
 * paid in money outweighs a debt whose period is over.
 *
 * Asked per status, so that paid invoices cannot push the debt off the page.
 */
async function coveredByUnpaidTime(stripe, invoice) {
    const pages = await Promise.all(['draft', 'open', 'uncollectible'].map((status) =>
        stripe.invoices.list({ subscription: invoice.subscription, status, limit: 100 })));
    return pages.flatMap((page) => page.data).some((inv) =>
        PLAN_INVOICES.has(inv.billing_reason)
        && (!paidInMoney(invoice) || (invoicePeriodEnd(inv) ?? Infinity) * 1000 > Date.now()));
}

/**
 * What happens to the Stripe subscription when money comes back.
 *
 * - Full refund: the customer asked for their money and got it, so the
 *   subscription is cancelled at once; leaving it active kept charging a
 *   customer we had put on Free.
 * - Dispute opened: the outcome is unknown, so collection is paused
 *   (invoices are voided, not charged) rather than cancelled, and resumed if
 *   the dispute is won.
 * - Dispute lost: cancelled.
 *
 * Each action reads the subscription first and does nothing when it is
 * already in the wanted state, so a webhook retry is harmless. A Stripe
 * error propagates: the webhook answers 5xx and Stripe retries, because a
 * refunded customer must not be charged again.
 *
 * @param {'cancel'|'pause'|'resume'} action
 */
export async function applySubscriptionAction(stripe, subscriptionId, action) {
    const sub = await stripe.subscriptions.retrieve(subscriptionId);
    if (!sub || sub.status === 'canceled' || sub.status === 'incomplete_expired') return 'already-ended';
    if (action === 'cancel') {
        await stripe.subscriptions.cancel(subscriptionId, { prorate: false, invoice_now: false });
        return 'cancelled';
    }
    if (action === 'pause') {
        if (sub.pause_collection?.behavior === 'void') return 'already-paused';
        await stripe.subscriptions.update(subscriptionId, { pause_collection: { behavior: 'void' } });
        return 'paused';
    }
    if (action === 'resume') {
        if (!sub.pause_collection) return 'not-paused';
        await stripe.subscriptions.update(subscriptionId, { pause_collection: '' });
        return 'resumed';
    }
    throw new Error(`unknown subscription action: ${action}`);
}

async function revokeKeysFor(subscriptionId, reason) {
    await afterRevoking(subscriptionId, reason, revokeSubscriptionLicenses(subscriptionId, reason));
}

async function afterRevoking(subscriptionId, reason, revoked) {
    if (revoked > 0) {
        // Loaded on use: require-tier pulls in the licence store and config,
        // which this module otherwise has no reason to load at import time.
        const { refreshLicenseCache } = await import('../middleware/require-tier.js');
        await refreshLicenseCache();
    }
    logger.warn({ subscriptionId, reason, revoked }, 'stripe-webhook: subscription licence keys revoked');
}

export async function stripeWebhookHandler(req, res) {
    if (!isStripeEnabled() || !config.stripeWebhookSecret) {
        return res.status(503).json({ error: 'Stripe webhooks not configured' });
    }

    const stripe = getStripe();
    const sig = req.headers['stripe-signature'];

    let event;
    try {
        event = stripe.webhooks.constructEvent(req.body, sig, config.stripeWebhookSecret);
    } catch (err) {
        logger.error({ err }, 'Stripe webhook signature verification failed');
        return res.status(400).json({ error: 'Invalid signature' });
    }
    normaliseStripeEventShape(event);

    // Idempotency: Stripe retries up to 5 times. Use INSERT OR IGNORE so the
    // check-then-insert is one atomic statement (no race window between two
    // concurrent retries). `changes` reports 0 when the event id was already
    // present, in which case we reply 200 and skip further processing.
    //
    // Important: we wrap the idempotency insert + synchronous DB mutations
    // for this event in a single better-sqlite3 transaction. If any of those
    // synchronous writes throws, SQLite rolls back the idempotency row so a
    // Stripe retry will reprocess the event fresh rather than see it as
    // already-handled. Async side effects (Stripe API calls, license
    // issuance + email) are performed OUTSIDE the transaction — their order
    // is: idempotency INSERT + DB writes (inside txn) → email (after commit).
    // If the async license issuance throws, we remove the idempotency row
    // explicitly so the next retry can proceed.
    //
    // The row is a claim until completed_at is set at the end of a successful
    // pass. A process that dies mid-event (a deploy restart, a crash) never
    // answers, so Stripe retries; a claim older than WEBHOOK_CLAIM_LEASE_MS is
    // then taken over and the event processed again. A younger claim means a
    // duplicate delivery while the first is still running: answer 409 and let
    // Stripe retry later, when it will find the event completed.
    const runIdempotentDbWork = db.transaction(() => {
        const now = Date.now();
        const result = db.prepare(
            'INSERT OR IGNORE INTO webhook_events (id, source, type, processed_at) VALUES (?, ?, ?, ?)'
        ).run(event.id, 'stripe', event.type, now);
        if (result.changes === 1) return { state: 'claimed', claimedAt: now };
        const row = db.prepare(
            'SELECT processed_at, completed_at FROM webhook_events WHERE id = ? AND source = ?'
        ).get(event.id, 'stripe');
        if (!row || row.completed_at != null) return { state: 'done' };
        if (now - row.processed_at < WEBHOOK_CLAIM_LEASE_MS) return { state: 'in-flight' };
        db.prepare(
            'UPDATE webhook_events SET processed_at = ? WHERE id = ? AND source = ? AND completed_at IS NULL'
        ).run(now, event.id, 'stripe');
        return { state: 'reclaimed', claimedAt: now };
    });

    let ledgerResult;
    try {
        ledgerResult = runIdempotentDbWork();
    } catch (err) {
        logger.error({ err, eventId: event.id }, 'Stripe webhook: idempotency ledger transaction failed');
        reportException(err, { tags: { component: 'stripe-webhook', step: 'ledger', event_type: event.type } });
        return res.status(500).json({ error: 'Webhook ledger failure' });
    }

    if (ledgerResult?.state === 'done' || !ledgerResult) {
        return res.json({ received: true, deduped: true });
    }
    if (ledgerResult.state === 'in-flight') {
        return sendError(res, 409, 'Event is already being processed', { code: 'webhook_in_flight' });
    }
    if (ledgerResult.state === 'reclaimed') {
        logger.warn({ eventId: event.id, eventType: event.type }, 'stripe-webhook: earlier attempt never completed — processing again');
    }

    // Helper: remove the idempotency row when async processing fails, so the
    // next Stripe retry reprocesses the event rather than being deduped.
    const forgetIdempotency = () => {
        try {
            // Only this request's own claim: if a later retry took it over,
            // that attempt owns the row now.
            db.prepare('DELETE FROM webhook_events WHERE id = ? AND source = ? AND processed_at = ? AND completed_at IS NULL')
                .run(event.id, 'stripe', ledgerResult.claimedAt);
        } catch (cleanupErr) {
            logger.error({ err: cleanupErr, eventId: event.id }, 'Stripe webhook: failed to roll back idempotency row after async failure');
        }
    };

    try {
        switch (event.type) {
            case 'checkout.session.completed': {
                const session = event.data.object;
                const userId = parseInt(session.metadata?.userId);
                if (!ownsCheckout(session, userId)) {
                    logger.info({ sessionId: session.id }, 'stripe-webhook: checkout from another product on this account, ignored');
                    break;
                }
                const rawTier = session.metadata?.tier || 'pro';
                const tier = await reconcileTierFromPrice(stripe, session, rawTier, session.id);
                // billingPeriod comes from the checkout session metadata
                // (routes/billing.js ~line 89); default 'monthly' covers older
                // clients/webhooks that predate the yearly toggle. The emailed
                // license's validity must match what was actually paid for — a
                // monthly $19 sub must not carry a 12-month irrevocable key.
                const billingPeriod = session.metadata?.billingPeriod === 'yearly' ? 'yearly' : 'monthly';
                const licenseMonths = billingPeriod === 'yearly' ? 12 : 1;

                // A completed session is not a settled payment. Delayed
                // payment methods complete the session with payment_status
                // 'unpaid' and settle (or fail) later. Granting here emailed a
                // 1-12 month offline-verifiable license BEFORE the money
                // arrived: if the invoice then failed, `past_due` removed SaaS
                // access while the emailed key kept working. Park the row as
                // 'incomplete' instead and let invoice.paid promote it.
                // Stripe's enum is paid | unpaid | no_payment_required. Match
                // the one bad value explicitly rather than allowlisting the
                // good ones, so a session that omits the field entirely keeps
                // its previous behaviour instead of silently never granting.
                const paymentPending = session.payment_status === 'unpaid';

                if (userId && paymentPending) {
                    db.prepare(`
                        INSERT INTO user_subscriptions (user_id, tier, stripe_customer_id, stripe_subscription_id, status, billing_period)
                        VALUES (?, 'free', ?, ?, 'incomplete', ?)
                        ON CONFLICT(user_id) DO UPDATE SET
                            stripe_customer_id = ?, stripe_subscription_id = ?, status = 'incomplete', billing_period = ?, updated_at = datetime('now')
                    `).run(userId, session.customer, session.subscription, billingPeriod, session.customer, session.subscription, billingPeriod);
                    logger.info(
                        { userId, sessionId: session.id, paymentStatus: session.payment_status },
                        'stripe-webhook: checkout completed but payment not settled — deferring tier grant and license to invoice.paid'
                    );
                    break;
                }

                if (userId) {
                    // Synchronous subscription write wrapped in a transaction so
                    // a failure here rolls back cleanly before we attempt license
                    // issuance. We run it via db.transaction purely for atomicity
                    // of the upsert itself — the parent idempotency insert is
                    // already committed at this point because better-sqlite3
                    // cannot span async boundaries within a single transaction.
                    try {
                        db.transaction(() => {
                            db.prepare(`
                                INSERT INTO user_subscriptions (user_id, tier, stripe_customer_id, stripe_subscription_id, status, billing_period)
                                VALUES (?, ?, ?, ?, 'active', ?)
                                ON CONFLICT(user_id) DO UPDATE SET
                                    tier = ?, stripe_customer_id = ?, stripe_subscription_id = ?, status = 'active', billing_period = ?, updated_at = datetime('now')
                            `).run(userId, tier, session.customer, session.subscription, billingPeriod, tier, session.customer, session.subscription, billingPeriod);
                        })();
                    } catch (err) {
                        logger.error({ err, sessionId: session.id }, 'stripe-webhook: subscription upsert failed — rolling back idempotency');
                        reportException(err, { tags: { component: 'stripe-webhook', step: 'subscription-upsert', event_type: event.type } });
                        forgetIdempotency();
                        return res.status(500).json({ error: 'Subscription write failed' });
                    }

                    // Issue + email license AFTER DB commit. If license issuance
                    // throws, roll back the idempotency row so Stripe's retry
                    // can reprocess this event fresh and we get another shot at
                    // emitting the license. The subscription upsert above is
                    // idempotent (ON CONFLICT DO UPDATE) so re-running it on
                    // retry is safe — we don't need to undo it.
                    //
                    // Note: issueLicenseForCheckout swallows its OWN errors
                    // (email failures, signing-key issues) and does not throw
                    // in those cases — so only an unexpected failure such as
                    // Stripe customer retrieval timing out will land here.
                    try {
                        const stripeCustomer = await stripe.customers.retrieve(session.customer);
                        const user = db.prepare('SELECT email FROM users WHERE id = ?').get(userId);
                        // The customer is created without an email (billing.js),
                        // and a GitHub account may keep its email private, so
                        // the address typed into Checkout is the last resort
                        // before a paid key goes undelivered.
                        const recipientEmail = stripeCustomer.email || user?.email || session.customer_details?.email;
                        if (recipientEmail) {
                            await issueLicenseForCheckout({
                                userId,
                                email: recipientEmail,
                                tier,
                                seats: parseInt(session.metadata?.seats) || 1,
                                months: licenseMonths,
                                billingPeriod,
                                periodEnd: await subscriptionPeriodEnd(stripe, session.subscription),
                                org: resolveLicenseOrg({
                                    businessName: session.collected_information?.business_name ?? session.customer_details?.business_name,
                                    customerName: stripeCustomer.name ?? session.customer_details?.name,
                                    email: recipientEmail,
                                }),
                                stripeSubscriptionId: session.subscription,
                                stripeSessionId: session.id,
                            });
                        } else {
                            logger.warn({ userId, sessionId: session.id }, 'stripe-webhook: no email for license delivery');
                        }
                    } catch (err) {
                        logger.error({ err, sessionId: session.id }, 'stripe-webhook: license issuance failed — rolling back idempotency so Stripe retry can reprocess');
                        reportException(err, { tags: { component: 'stripe-webhook', step: 'license-issuance', event_type: event.type } });
                        forgetIdempotency();
                        return res.status(500).json({ error: 'License issuance failed' });
                    }
                }
                break;
            }

            case 'customer.subscription.updated': {
                const sub = event.data.object;
                if (!ownsSubscription(sub.id)) break;
                const rawSubTier = sub.metadata?.tier || (sub.items?.data?.[0]?.price?.metadata?.tier) || 'pro';
                const tier = await reconcileTierFromPrice(stripe, sub, rawSubTier, null);
                const periodStart = new Date(sub.current_period_start * 1000).toISOString();
                const periodEnd = new Date(sub.current_period_end * 1000).toISOString();

                // Never let a routine subscription update lift a refund/dispute
                // hold. The customer opening the billing portal is enough to
                // produce this event, and Stripe reports the subscription as
                // 'active' throughout — the money is still gone.
                const current = db.prepare(
                    'SELECT tier, status FROM user_subscriptions WHERE stripe_subscription_id = ?'
                ).get(sub.id);

                // A subscription id never comes back once Stripe deletes it; a
                // returning customer gets a new one. So an update for a row
                // already closed by customer.subscription.deleted is an older
                // event delivered late, and applying it put a cancelled
                // customer back on Pro with nothing left to correct it.
                if (current?.status === 'cancelled') {
                    logger.info({ subscriptionId: sub.id, status: sub.status }, 'stripe-webhook: update for an ended subscription ignored');
                    break;
                }

                // 'incomplete' is invoice.paid's only record that a delayed
                // payment (SEPA, ACH, Boleto) still owes a licence. Stripe does
                // not order subscription.updated against invoice.paid, so if
                // this landed first it granted the tier before the money was
                // confirmed and invoice.paid then found nothing to settle — no
                // key was ever issued. Periods are safe to record; the tier and
                // an 'active' status are invoice.paid's to grant. 'past_due'
                // does not land either: Stripe retries the payment, and the
                // retry that succeeds still owes the licence. Only an ended
                // subscription closes the row.
                if (current?.status === 'incomplete') {
                    const ended = sub.status === 'canceled' || sub.status === 'incomplete_expired';
                    db.prepare(`
                        UPDATE user_subscriptions SET
                            ${ended ? 'status = ?,' : ''} current_period_start = ?, current_period_end = ?, updated_at = datetime('now')
                        WHERE stripe_subscription_id = ?
                    `).run(...(ended ? [localStatus(sub.status)] : []), periodStart, periodEnd, sub.id);
                    break;
                }

                if (current && HOLD_STATUSES.has(current.status)) {
                    db.prepare(`
                        UPDATE user_subscriptions SET
                            current_period_start = ?, current_period_end = ?, updated_at = datetime('now')
                        WHERE stripe_subscription_id = ?
                    `).run(periodStart, periodEnd, sub.id);
                    logger.warn(
                        { subscriptionId: sub.id, heldStatus: current.status },
                        'stripe-webhook: subscription update ignored — billing hold in effect'
                    );
                    break;
                }

                const nextTier = GRANTING_STATUSES.has(sub.status) ? tier
                    : localStatus(sub.status) === 'cancelled' ? 'free'
                        : (current?.tier || 'free');
                db.prepare(`
                    UPDATE user_subscriptions SET
                        tier = ?, status = ?, current_period_start = ?, current_period_end = ?, updated_at = datetime('now')
                    WHERE stripe_subscription_id = ?
                `).run(nextTier, localStatus(sub.status), periodStart, periodEnd, sub.id);
                // Switching between monthly and yearly in the billing portal
                // arrives only here; the renewal key and its email read it.
                const billingPeriod = billingPeriodOf(sub);
                if (billingPeriod) {
                    db.prepare('UPDATE user_subscriptions SET billing_period = ? WHERE stripe_subscription_id = ?').run(billingPeriod, sub.id);
                }
                break;
            }

            case 'customer.subscription.deleted': {
                const sub = event.data.object;
                db.prepare(`
                    UPDATE user_subscriptions SET tier = 'free', status = 'cancelled', updated_at = datetime('now')
                    WHERE stripe_subscription_id = ?
                `).run(sub.id);
                break;
            }

            // Refunding an invoice does NOT cancel the subscription in Stripe,
            // so without these two handlers a refunded or charged-back customer
            // kept status='active' and full paid capability indefinitely.
            // Both suspend SaaS access immediately; the already-emailed offline
            // license key remains valid until its own expiry, which is why
            // license.js mints a `lid` for a future revocation list.
            case 'charge.refunded':
            case 'charge.dispute.created': {
                const object = event.data.object;
                const chargeId = event.type === 'charge.refunded' ? object.id : object.charge;
                const nextStatus = event.type === 'charge.refunded' ? 'refunded' : 'disputed';

                // Stripe fires `charge.refunded` for PARTIAL refunds too, with
                // `refunded: false`. A goodwill credit on an otherwise-paid
                // invoice must not strip a paying customer of their tier, so
                // only a full refund suspends access.
                if (event.type === 'charge.refunded' && object.refunded !== true) {
                    logger.info(
                        { chargeId, amount: object.amount, amountRefunded: object.amount_refunded },
                        'stripe-webhook: partial refund recorded, access unchanged'
                    );
                    break;
                }

                let subscriptionId = null;
                try {
                    // Always re-fetch through the SDK client, which is pinned to
                    // an API version that still carries `charge.invoice`. The
                    // event payload renders at the ACCOUNT default, and from
                    // 2025-03-31.basil a charge has no `invoice` field: a full
                    // refund then found no subscription and left the customer
                    // on the paid tier.
                    const charge = await stripe.charges.retrieve(chargeId);
                    if (charge?.invoice) {
                        const invoice = typeof charge.invoice === 'string'
                            ? await stripe.invoices.retrieve(charge.invoice)
                            : charge.invoice;
                        subscriptionId = invoice?.subscription || null;
                    }
                } catch (err) {
                    logger.error({ err, chargeId, eventType: event.type }, 'stripe-webhook: could not resolve subscription for refund/dispute');
                    forgetIdempotency();
                    return res.status(500).json({ error: 'Refund resolution failed' });
                }

                if (!subscriptionId) {
                    // A one-off charge with no subscription — nothing to suspend.
                    logger.info({ chargeId, eventType: event.type }, 'stripe-webhook: refund/dispute has no subscription');
                    break;
                }
                if (!ownsSubscription(subscriptionId)) {
                    logger.info({ chargeId, subscriptionId, eventType: event.type }, 'stripe-webhook: refund/dispute on another product, ignored');
                    break;
                }

                const result = db.prepare(`
                    UPDATE user_subscriptions SET tier = 'free', status = ?, updated_at = datetime('now')
                    WHERE stripe_subscription_id = ?
                `).run(nextStatus, subscriptionId);
                logger.warn(
                    { subscriptionId, eventType: event.type, rowsUpdated: result.changes },
                    'stripe-webhook: subscription downgraded to free after refund/dispute'
                );
                // A full refund returns the money that paid for the keys, so
                // they are revoked. An open dispute only holds: it may still
                // be won, and charge.dispute.closed (lost) revokes then.
                let outcome;
                if (event.type === 'charge.refunded') {
                    await revokeKeysFor(subscriptionId, 'refund');
                    outcome = await applySubscriptionAction(stripe, subscriptionId, 'cancel');
                    logger.warn({ subscriptionId, outcome }, 'stripe-webhook: full refund, subscription cancelled');
                } else {
                    outcome = await applySubscriptionAction(stripe, subscriptionId, 'pause');
                    logger.warn({ subscriptionId, outcome }, 'stripe-webhook: dispute opened, collection paused');
                }
                // A hold exists to stop a second checkout while Stripe still
                // bills the first subscription. Refunds and chargebacks often
                // land after a cancellation, and no subscription.deleted will
                // follow to lift the hold, so the customer could neither
                // subscribe again nor erase their account.
                if (outcome === 'already-ended') {
                    db.prepare(`
                        UPDATE user_subscriptions SET status = 'cancelled', updated_at = datetime('now')
                        WHERE stripe_subscription_id = ?
                    `).run(subscriptionId);
                }
                break;
            }

            // The only automatic way out of a hold. A dispute resolved in the
            // operator's favour, or a bank inquiry that closed without becoming
            // a dispute ('warning_closed'), means the money stayed, so the tier is restored
            // from Stripe rather than from our own (deliberately downgraded)
            // row. A lost dispute leaves the hold exactly where it is.
            case 'charge.dispute.closed': {
                const dispute = event.data.object;
                const kept = dispute.status === 'won' || dispute.status === 'warning_closed';
                if (!kept && dispute.status !== 'lost') {
                    logger.info({ disputeId: dispute.id, status: dispute.status }, 'stripe-webhook: dispute closed without a decision, hold stands');
                    break;
                }

                let subscriptionId = null;
                try {
                    const charge = await stripe.charges.retrieve(dispute.charge);
                    if (charge?.invoice) {
                        const invoice = typeof charge.invoice === 'string'
                            ? await stripe.invoices.retrieve(charge.invoice)
                            : charge.invoice;
                        subscriptionId = invoice?.subscription || null;
                    }
                } catch (err) {
                    logger.error({ err, disputeId: dispute.id }, 'stripe-webhook: could not resolve subscription for won dispute');
                    forgetIdempotency();
                    return res.status(500).json({ error: 'Dispute resolution failed' });
                }

                if (!subscriptionId || !ownsSubscription(subscriptionId)) break;

                // Lost: the bank took the money back. The hold stands and the
                // keys it paid for are revoked.
                if (dispute.status === 'lost') {
                    await revokeKeysFor(subscriptionId, 'dispute');
                    const outcome = await applySubscriptionAction(stripe, subscriptionId, 'cancel');
                    logger.warn({ subscriptionId, disputeId: dispute.id, outcome }, 'stripe-webhook: dispute lost, keys revoked, subscription cancelled');
                    break;
                }

                // Won, or never disputed: the money stays, so billing resumes where it paused.
                await applySubscriptionAction(stripe, subscriptionId, 'resume');
                const sub = await stripe.subscriptions.retrieve(subscriptionId);
                const rawTier = sub.metadata?.tier || sub.items?.data?.[0]?.price?.metadata?.tier || 'pro';
                const tier = await reconcileTierFromPrice(stripe, sub, rawTier, null);
                db.prepare(`
                    UPDATE user_subscriptions SET tier = ?, status = ?, updated_at = datetime('now')
                    WHERE stripe_subscription_id = ? AND status = 'disputed'
                `).run(localStatus(sub.status) === 'cancelled' ? 'free' : tier, localStatus(sub.status), subscriptionId);
                logger.warn({ subscriptionId, tier }, 'stripe-webhook: dispute won, access restored');
                break;
            }

            case 'invoice.payment_failed': {
                const invoice = event.data.object;
                if (invoice.subscription) {
                    // 'cancelled': the last invoice of an ended subscription can
                    // still fail, and reopening the row would refuse the customer
                    // a new checkout. 'incomplete': still waiting for its first
                    // payment, and invoice.paid needs that marker.
                    db.prepare(`
                        UPDATE user_subscriptions SET status = 'past_due', updated_at = datetime('now')
                        WHERE stripe_subscription_id = ? AND status NOT IN ('refunded', 'disputed', 'cancelled', 'incomplete')
                    `).run(invoice.subscription);
                }
                break;
            }

            case 'invoice.paid': {
                const invoice = event.data.object;
                if (invoice.subscription) {
                    // Read BEFORE the UPDATE: 'incomplete' means the checkout
                    // handler deferred the grant because the payment had not
                    // settled, so this invoice is the moment it becomes real.
                    const deferred = db.prepare(
                        "SELECT user_id, billing_period FROM user_subscriptions WHERE stripe_subscription_id = ? AND status = 'incomplete'"
                    ).get(invoice.subscription);

                    // Only the invoice that is owed settles it. A change of plan
                    // before then produces a credit invoice that Stripe marks
                    // paid at zero, with no money received; a later cycle can be
                    // covered by that same credit.
                    const settles = invoice.billing_reason === 'subscription_cycle' ? paidInMoney(invoice)
                        : invoice.billing_reason !== 'subscription_update';
                    if (deferred && !settles) {
                        logger.warn({ subscriptionId: invoice.subscription, invoiceId: invoice.id, reason: invoice.billing_reason }, 'stripe-webhook: invoice does not settle the first payment, nothing granted');
                        break;
                    }

                    // Stripe credits the unused part of a period even when the
                    // invoice for that period was never paid, and marks what the
                    // credit covers as paid. The key follows when the owed
                    // invoice is paid: that one arrives here as well.
                    const mayBeCredit = invoice.billing_reason === 'subscription_update'
                        || (invoice.billing_reason === 'subscription_cycle' && !paidInMoney(invoice));
                    if (mayBeCredit && await coveredByUnpaidTime(stripe, invoice)) {
                        logger.warn({ subscriptionId: invoice.subscription, invoiceId: invoice.id, reason: invoice.billing_reason }, 'stripe-webhook: an earlier invoice is still owed, no licence issued');
                        break;
                    }

                    // The 'incomplete' marker is this event's ONLY record that a
                    // licence is still owed. Clearing it before the key is issued
                    // meant a failed issuance (which 500s so Stripe retries) came
                    // back to a row that no longer looked deferred — the customer
                    // had paid by SEPA or Boleto and silently never got a key.
                    // Status is flipped after issuance for exactly that reason.
                    if (deferred?.user_id) {
                        const sub = await stripe.subscriptions.retrieve(invoice.subscription);
                        const rawTier = sub.metadata?.tier || sub.items?.data?.[0]?.price?.metadata?.tier || 'pro';
                        const tier = await reconcileTierFromPrice(stripe, sub, rawTier, null);

                        const user = db.prepare('SELECT email FROM users WHERE id = ?').get(deferred.user_id);
                        const recipientEmail = invoice.customer_email || user?.email;
                        if (recipientEmail) {
                            await issueLicenseForCheckout({
                                userId: deferred.user_id,
                                email: recipientEmail,
                                tier,
                                seats: 1,
                                months: deferred.billing_period === 'yearly' ? 12 : 1,
                                billingPeriod: deferred.billing_period === 'yearly' ? 'yearly' : 'monthly',
                                periodEnd: invoicePeriodEnd(invoice),
                                org: resolveLicenseOrg({ customerName: invoice.customer_name, email: recipientEmail }),
                                stripeSubscriptionId: invoice.subscription,
                                stripeSessionId: invoice.id,
                            });
                        } else {
                            logger.warn({ subscriptionId: invoice.subscription, invoiceId: invoice.id }, 'stripe-webhook: no email for deferred license delivery');
                        }

                        db.prepare(`
                            UPDATE user_subscriptions SET tier = ?, status = 'active', updated_at = datetime('now')
                            WHERE stripe_subscription_id = ?
                        `).run(tier, invoice.subscription);
                    } else {
                        // A renewal paying does not settle a refund or a
                        // dispute on an earlier invoice: the hold stays until
                        // charge.dispute.closed (won) or the operator lifts it.
                        // Nor does it reopen a subscription that has ended.
                        db.prepare(`
                            UPDATE user_subscriptions SET status = 'active', updated_at = datetime('now')
                            WHERE stripe_subscription_id = ? AND status NOT IN ('refunded', 'disputed', 'cancelled')
                        `).run(invoice.subscription);
                    }

                    // Renewal license reissue: an emailed key's validity
                    // matches exactly what was paid for (1 month, or 12 for
                    // yearly — see checkout.session.completed above and
                    // license.js's calendar-month exp), so each paid renewal
                    // invoice needs its own fresh one. This applies to BOTH
                    // billing periods: a yearly customer's year-2 renewal is
                    // this exact event, and without a reissue here they'd pay
                    // and never receive a new key.
                    //
                    // billing_reason='subscription_cycle' is Stripe's marker
                    // for a recurring renewal invoice, as opposed to
                    // 'subscription_create' — which fires for that SAME
                    // subscription's very first invoice and would otherwise
                    // double-email a brand-new subscriber alongside the
                    // checkout.session.completed handler above.
                    //
                    // 'subscription_update' is a change of plan or billing
                    // period paid for mid-period; the key in the customer's
                    // hands still names the old plan.
                    const planChange = invoice.billing_reason === 'subscription_update';
                    if (invoice.billing_reason === 'subscription_cycle' || planChange) {
                        const subRow = db.prepare(
                            'SELECT user_id, tier, status, billing_period FROM user_subscriptions WHERE stripe_subscription_id = ?'
                        ).get(invoice.subscription);

                        // A held row carries tier 'free': reissuing from it
                        // emailed "thank you for subscribing to the Free plan"
                        // with a Free key to a customer mid-dispute.
                        const held = subRow && HOLD_STATUSES.has(subRow.status);
                        if (held) {
                            logger.warn({ subscriptionId: invoice.subscription, status: subRow.status }, 'stripe-webhook: renewal paid on a held subscription — no licence reissued');
                        }
                        const paid = subRow?.user_id && !held && subRow.tier !== 'free';
                        let plan = paid && {
                            tier: subRow.tier,
                            billingPeriod: subRow.billing_period === 'yearly' ? 'yearly' : 'monthly',
                            periodEnd: invoicePeriodEnd(invoice),
                        };
                        if (plan && planChange) {
                            // Read from Stripe: this event can arrive before the
                            // subscription.updated that records the new plan, and
                            // the invoice also carries the credit for the old one,
                            // whose period may end a year from now.
                            const sub = await stripe.subscriptions.retrieve(invoice.subscription);
                            plan = {
                                tier: await reconcileTierFromPrice(stripe, sub, sub.metadata?.tier || plan.tier, null),
                                billingPeriod: billingPeriodOf(sub) || plan.billingPeriod,
                                periodEnd: sub.current_period_end ?? sub.items?.data?.[0]?.current_period_end ?? null,
                            };
                            if (holdsKeyFor(invoice.subscription, plan, invoice.id)) plan = null;
                        }
                        if (plan) {
                            const user = db.prepare('SELECT email FROM users WHERE id = ?').get(subRow.user_id);
                            const recipientEmail = invoice.customer_email || user?.email;
                            if (recipientEmail) {
                                const { licenseKey } = await issueLicenseForCheckout({
                                    userId: subRow.user_id,
                                    email: recipientEmail,
                                    tier: plan.tier,
                                    seats: 1,
                                    months: plan.billingPeriod === 'yearly' ? 12 : 1,
                                    billingPeriod: plan.billingPeriod,
                                    periodEnd: plan.periodEnd,
                                    org: resolveLicenseOrg({ customerName: invoice.customer_name, email: recipientEmail }),
                                    ...(planChange ? { planChange: true } : { renewal: true }),
                                    stripeSubscriptionId: invoice.subscription,
                                    // invoice.id is the natural idempotency key
                                    // for a renewal reissue — one license per
                                    // paid invoice, mirroring
                                    // issueLicenseForCheckout's per-checkout-
                                    // session idempotency for initial issuance.
                                    stripeSessionId: invoice.id,
                                });
                                if (planChange && licenseKey) {
                                    await afterRevoking(invoice.subscription, 'superseded', supersedeOutrankingKeys(invoice.subscription, invoice.id));
                                }
                            } else {
                                logger.warn({ subscriptionId: invoice.subscription, invoiceId: invoice.id }, 'stripe-webhook: no email for renewal license delivery');
                            }
                        }
                    }
                }
                break;
            }
        }

        try {
            const done = db.prepare('UPDATE webhook_events SET completed_at = ? WHERE id = ? AND source = ? AND processed_at = ? AND completed_at IS NULL')
                .run(Date.now(), event.id, 'stripe', ledgerResult.claimedAt);
            if (done.changes === 0) {
                // A retry took the claim over after the lease ran out; it
                // marks the event done when it finishes.
                logger.warn({ eventId: event.id }, 'stripe-webhook: claim was taken over before this attempt finished');
            }
        } catch (err) {
            // The work is done; a retry after the lease would run it again.
            logger.error({ err, eventId: event.id }, 'stripe-webhook: could not mark event completed');
        }
        res.json({ received: true });
    } catch (err) {
        logger.error({ err, eventType: event.type }, 'Stripe webhook processing error');
        reportException(err, { tags: { component: 'stripe-webhook', step: 'processing', event_type: event.type } });
        // Async failure on a non-checkout event path (e.g. failing UPDATE on a
        // subscription row). Remove the idempotency row so Stripe's retry can
        // reprocess the event fresh rather than being silently deduped.
        forgetIdempotency();
        res.status(500).json({ error: 'Webhook processing failed' });
    }
}
