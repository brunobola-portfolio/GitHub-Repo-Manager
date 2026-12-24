// SPDX-License-Identifier: Apache-2.0
// Copyright 2025-2026 BolaLabs Licensed under the Apache License 2.0.

import { decodeJwt } from 'jose'
import { generateLicenseKey, addCalendarMonths, revokeLicense, LICENSE_PREFIX } from './license.js'
import { isEmailDeliveryConfigured, sendEmail } from './email.js'
import { renderEmail } from './email-layout.js'
import { config } from '../config.js'
import { activeInstallSeqs, blockInstall, markKeptForRotation } from './license-installs.js'
import db from '../db.js'
import logger from './logger.js'

/** Dead-letter `context.kind` of a licence email; see licenseEmailDeadLetterHandler. */
export const LICENSE_EMAIL_KIND = 'license_key'

const DAY = 24 * 60 * 60

/**
 * Days a Stripe key outlives the period it was paid for. The renewal key is
 * minted when the next invoice is paid, which Stripe does about an hour after
 * the period ends and, under dunning, days later. A key that ended with the
 * period put every monthly self-hosted install on Free for that gap.
 */
export function licenseGraceDays(raw = process.env.LICENSE_GRACE_DAYS) {
    const n = Number.parseInt(raw ?? '', 10)
    return Number.isFinite(n) && n >= 0 && n <= 30 ? n : 7
}

/**
 * Unix seconds the key should stop at: the paid period's end plus grace, or a
 * calendar-month count from now when Stripe gave no period end.
 */
export function licenseExpiry({ periodEnd, months, now = Math.floor(Date.now() / 1000) }) {
    if (Number.isFinite(periodEnd) && periodEnd > now) return Math.floor(periodEnd) + licenseGraceDays() * DAY
    return addCalendarMonths(now, months > 0 ? months : 1)
}

const FREE_MAIL = new Set([
    'gmail.com', 'googlemail.com', 'outlook.com', 'hotmail.com', 'live.com', 'msn.com',
    'yahoo.com', 'icloud.com', 'me.com', 'proton.me', 'protonmail.com', 'gmx.com',
    'gmx.net', 'aol.com', 'mail.com', 'sapo.pt', 'zoho.com', 'yandex.com', 'hey.com',
])

/**
 * The `org` claim: who the key is for, as the buyer gave it. Business name
 * first, then the Stripe customer name, then a company email domain. The key
 * is pasted into third-party machines and support tickets, so the tax id
 * never goes in it.
 *
 * @param {{ businessName?: string|null, customerName?: string|null, email?: string|null }} src
 * @returns {string|null}
 */
export function resolveLicenseOrg({ businessName, customerName, email } = {}) {
    for (const candidate of [businessName, customerName]) {
        const clean = String(candidate ?? '').replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim()
        if (clean) return clean.slice(0, 120)
    }
    const domain = String(email ?? '').split('@')[1]?.toLowerCase().trim()
    if (domain && !FREE_MAIL.has(domain)) return domain
    return email ? String(email).trim().slice(0, 120) : null
}

function formatDate(unixSeconds) {
    return new Date(unixSeconds * 1000).toISOString().slice(0, 10)
}

/**
 * What the customer must do, in plain language. The key's real end date sits
 * beside it in the facts ("valid for 1 month" said nothing about when to
 * act), and the old monthly line told self-hosters nothing was required while
 * they had to paste a new key every month.
 */
function describeLicenseValidity({ billingPeriod }) {
    const renew = billingPeriod === 'yearly'
        ? 'Each yearly renewal emails you a new key.'
        : 'Each monthly renewal emails you a new key a few days before this one stops.'
    return `${renew} On the hosted app nothing changes. Your own install picks each new key up at its daily check-in; an install without network access pastes it under Settings → License & Plan.`
}

function tierLabelOf(tier) {
    return tier.charAt(0).toUpperCase() + tier.slice(1)
}

const LEAD = {
    new: (t) => ['Thank you for subscribing to the ', { strong: t }, ' plan. Your license key is:'],
    renewal: (t) => ['Your ', { strong: t }, ' plan renewed. Here is the key for the new period.'],
    change: (t) => ['Your plan is now ', { strong: t }, '. Here is the key for it. Replace the previous key wherever you pasted it or set it by hand: it may stop working.'],
    replacement: (t) => ['Your ', { strong: t }, ' key was replaced and the previous one no longer renews. Installations you chose to keep receive this key at their next daily check-in; anywhere else, paste it as below.'],
}

const PREHEADER = {
    new: (t) => `Your ${t} key, and whether you need to paste it anywhere.`,
    renewal: (t) => `Your ${t} plan renewed. Here is the key for the new period.`,
    change: (t) => `Your plan is now ${t}. Here is the key for it.`,
    replacement: (t) => `Your ${t} key was replaced. Here is the new one.`,
}

function variantOf({ renewal, replacement, planChange }) {
    if (replacement) return 'replacement'
    if (planChange) return 'change'
    return renewal ? 'renewal' : 'new'
}

export function buildLicenseEmail({ tier, licenseKey, expiresAt, billingPeriod, renewal, replacement, planChange }) {
    const tierLabel = tierLabelOf(tier)
    const variant = variantOf({ renewal, replacement, planChange })
    const facts = [{ label: 'Plan', value: `${tierLabel}, billed ${billingPeriod === 'yearly' ? 'yearly' : 'monthly'}` }]
    if (expiresAt) facts.push({ label: 'Valid until', value: { strong: formatDate(expiresAt) } })
    return renderEmail({
        subject: licenseSubject(tier, { renewal, replacement, planChange }),
        preheader: PREHEADER[variant](tierLabel),
        eyebrow: `${tierLabel} plan`,
        heading: `${{ new: 'Your', renewal: 'Your renewed', change: 'Your new', replacement: 'Your replacement' }[variant]} GitHub Repo Manager license key`,
        blocks: [
            { p: LEAD[variant](tierLabel) },
            { secret: licenseKey },
            { facts },
            { h: 'Do I need to activate it?' },
            { p: [{ strong: 'Using the hosted app?' }, ` No. Your ${tierLabel} plan is already active on your account; there is nothing to paste.`] },
            { p: [{ strong: 'Running your own install?' }, ' An administrator of that install opens ', { strong: 'Settings → License & Plan → Activate' }, ' and pastes the key. It applies to every account on the install.'] },
            { p: describeLicenseValidity({ billingPeriod }) },
            // The install's own /terms, never a fixed upstream URL: a self-hosted
            // operator's customers must not be sent to the vendor's pages.
            { p: ['Price, renewal, cancelling and your 14-day right of withdrawal are set out in the terms: ', { link: { url: `${config.frontendUrl}/terms`, label: 'Terms of service' } }, '.'] },
            { note: 'Keep this key safe and treat it like a password. Cancelling your subscription does not switch it off: it keeps working to the end of the period you paid for. A refunded payment revokes it.' },
        ],
        why: `You are getting this because you subscribed to GitHub Repo Manager ${tierLabel}.`,
    })
}

function licenseSubject(tier, { renewal = false, replacement = false, planChange = false } = {}) {
    const word = { new: '', renewal: 'renewed ', change: 'new ', replacement: 'replacement ' }[variantOf({ renewal, replacement, planChange })]
    return `Your ${word}GitHub Repo Manager license — ${tier} plan`
}

function unixOf(iso) {
    const t = iso ? Date.parse(iso) : NaN
    return Number.isFinite(t) ? Math.floor(t / 1000) : null
}

/**
 * Dead-letter handler for licence emails. The queue row holds only
 * `{ kind, stripeSessionId, tier, months, renewal, replacement, planChange }`; the key is read back
 * from `issued_licenses` — the one place it is meant to live — when the
 * worker sends, and a delivered retry records itself there like a first-try
 * success.
 */
export const licenseEmailDeadLetterHandler = {
    rebuild(context) {
        if (!context?.stripeSessionId) return null
        const row = db.prepare(
            'SELECT license_key, tier, expires_at, billing_period FROM issued_licenses WHERE stripe_session_id = ?'
        ).get(context.stripeSessionId)
        if (!row?.license_key) return null
        const tier = row.tier || context.tier
        const view = {
            tier,
            licenseKey: row.license_key,
            expiresAt: unixOf(row.expires_at),
            billingPeriod: row.billing_period || (context.months >= 12 ? 'yearly' : 'monthly'),
            renewal: context.renewal === true,
            replacement: context.replacement === true,
            planChange: context.planChange === true,
        }
        return {
            subject: licenseSubject(tier, view),
            ...buildLicenseEmail(view),
        }
    },
    onDelivered(context) {
        if (!context?.stripeSessionId) return
        markEmailDelivered(context.stripeSessionId)
    },
}

function markEmailDelivered(stripeSessionId) {
    db.prepare(`
        UPDATE issued_licenses
        SET email_delivered = 1, email_delivered_at = datetime('now')
        WHERE stripe_session_id = ? AND email_delivered = 0
    `).run(stripeSessionId)
}

function claimOf(licenseKey, name) {
    try {
        const value = decodeJwt(licenseKey.slice(LICENSE_PREFIX.length))[name]
        return typeof value === 'string' ? value : null
    } catch {
        return null
    }
}

const lidOf = (licenseKey) => claimOf(licenseKey, 'lid')

/** Whether the email worker already holds this key's message and will send it. */
function isEmailQueued(stripeSessionId) {
    return !!db.prepare(`
        SELECT 1 AS queued FROM email_dead_letter
        WHERE resolved_at IS NULL AND json_extract(context_json, '$.stripeSessionId') = ?
    `).get(stripeSessionId)
}

/** Send a stored key and record the delivery. Never throws: the key is safe in the database. */
async function emailLicense({ email, message, context }) {
    const { stripeSessionId } = context
    try {
        const result = await sendEmail({
            to: email,
            ...message,
            stream: 'licences',
            // The body is the key: queue the reference, never the secret.
            deadLetter: 'rebuild',
            context: { kind: LICENSE_EMAIL_KIND, ...context },
            // One logical message per checkout session, so a webhook redelivery
            // racing a timed-out first send cannot mail the key twice.
            idempotencyKey: `license-${stripeSessionId}`,
        })
        if (result.ok) {
            markEmailDelivered(stripeSessionId)
            return true
        }
        logger.warn({ stripeSessionId, error: result.error }, 'license-issuer: email delivery failed; license persisted with email_delivered=0')
    } catch (err) {
        logger.error({ err, stripeSessionId }, 'license-issuer: unexpected error during email send')
    }
    return false
}

/**
 * Issue a license key on behalf of a checkout session or paid renewal invoice
 * AND email it to the recipient. Called from the Stripe webhook.
 *
 * Idempotent per stripe_session_id: if a row already exists for this
 * session, its key is returned. It is emailed again only when the first
 * attempt never delivered it and no retry is queued: the process stopped
 * between saving the key and sending it, and nothing else would send it.
 *
 * Throws when signing or persisting fails, so the webhook answers 5xx and
 * Stripe retries: returning null used to answer 200 for a paid key that did
 * not exist. A missing signing key still returns null — production refuses
 * to boot without it when Stripe is on (startup-secrets-check.js).
 *
 * @param {object} opts
 * @param {number} opts.userId
 * @param {string} opts.email
 * @param {string} opts.tier           — 'pro' | 'enterprise'
 * @param {number} [opts.seats=1]
 * @param {number} [opts.months=1]     — fallback validity when no period end is known
 * @param {number|null} [opts.periodEnd] — unix seconds the paid period ends
 * @param {'monthly'|'yearly'} [opts.billingPeriod]
 * @param {string|null} [opts.org]
 * @param {boolean} [opts.renewal=false]
 * @param {boolean} [opts.planChange=false]
 * @param {string} opts.stripeSubscriptionId
 * @param {string} opts.stripeSessionId — checkout session id, or invoice id for a renewal
 * @returns {Promise<{ licenseKey: string|null, emailDelivered: boolean }>}
 */
export async function issueLicenseForCheckout(opts) {
    const {
        userId,
        email,
        tier,
        seats = 1,
        months = 1,
        periodEnd = null,
        org = null,
        renewal = false,
        planChange = false,
        stripeSubscriptionId,
        stripeSessionId,
    } = opts
    const billingPeriod = opts.billingPeriod || (months >= 12 ? 'yearly' : 'monthly')

    const context = { stripeSessionId, tier, months, renewal, ...(planChange ? { planChange } : {}) }

    const existing = db.prepare(
        'SELECT license_key, email_delivered, revoked_at FROM issued_licenses WHERE stripe_session_id = ?'
    ).get(stripeSessionId)

    if (existing) {
        logger.info({ stripeSessionId }, 'license-issuer: license already issued for this session (idempotent return)')
        const owed = existing.email_delivered !== 1 && !existing.revoked_at
        if (owed && isEmailDeliveryConfigured() && !isEmailQueued(stripeSessionId)) {
            const message = licenseEmailDeadLetterHandler.rebuild(context)
            return { licenseKey: existing.license_key, emailDelivered: await emailLicense({ email, message, context }) }
        }
        return {
            licenseKey: existing.license_key,
            emailDelivered: existing.email_delivered === 1,
        }
    }

    // Resolve the signing key from env
    const privateKeyPem = process.env.LICENSE_SIGNING_PRIVATE_KEY_PEM
    if (!privateKeyPem) {
        if (process.env.NODE_ENV === 'production') {
            logger.fatal({ stripeSessionId }, 'license-issuer: LICENSE_SIGNING_PRIVATE_KEY_PEM not set in production — license not issued')
        } else {
            logger.warn({ stripeSessionId }, 'license-issuer: LICENSE_SIGNING_PRIVATE_KEY_PEM not set — skipping license generation (dev mode)')
        }
        return { licenseKey: null, emailDelivered: false }
    }

    const expiresAtUnix = licenseExpiry({ periodEnd, months })

    let licenseKey
    try {
        licenseKey = await generateLicenseKey(
            { org: org || undefined, email, tier, seats, months, expiresAt: expiresAtUnix },
            privateKeyPem
        )
    } catch (err) {
        logger.error({ err, stripeSessionId }, 'license-issuer: key generation failed')
        throw new Error('License key generation failed', { cause: err })
    }

    // Stored with the same value signed into `exp`, so the record cannot
    // drift from what the key enforces.
    const expiresAt = new Date(expiresAtUnix * 1000).toISOString()
    const periodEndIso = Number.isFinite(periodEnd) ? new Date(periodEnd * 1000).toISOString() : null

    try {
        db.prepare(`
            INSERT OR IGNORE INTO issued_licenses
                (user_id, stripe_subscription_id, stripe_session_id, tier, license_key, expires_at,
                 lid, org, billing_period, period_end)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(userId, stripeSubscriptionId, stripeSessionId, tier, licenseKey, expiresAt,
            lidOf(licenseKey), org, billingPeriod, periodEndIso)
    } catch (err) {
        logger.error({ err, stripeSessionId }, 'license-issuer: failed to persist issued license')
        throw new Error('License persistence failed', { cause: err })
    }

    // Send the license email (best-effort), but only when mail can actually
    // leave the box. The console adapter returns ok for a message nobody
    // receives — and deliberately does not log the body, because the body is a
    // license key — so sending a paid key through it would mark this row
    // email_delivered=1 for a key the customer never got, and no route hands an
    // owner their key back. Leaving the row undelivered is the honest state:
    // with EMAIL_PROVIDER=resend it goes out for real, and until then the log
    // says a key is owed.
    if (!isEmailDeliveryConfigured()) {
        logger.warn(
            { stripeSessionId, userId, tier },
            'license-issuer: email delivery not configured — license persisted, NOT sent, email_delivered=0; set EMAIL_PROVIDER=resend'
        )
        return { licenseKey, emailDelivered: false, emailConfigured: false }
    }
    const message = {
        subject: licenseSubject(tier, { renewal, planChange }),
        ...buildLicenseEmail({ tier, licenseKey, expiresAt: expiresAtUnix, billingPeriod, renewal, planChange }),
    }
    return { licenseKey, emailDelivered: await emailLicense({ email, message, context }) }
}

/**
 * Send a subscription's live key again, for the operator. A key whose email
 * failed with a permanent error stays in issued_licenses with
 * email_delivered=0, and nothing else ever sends it.
 *
 * @param {string} subscriptionId
 * @returns {Promise<{ emailDelivered: boolean, reason?: string }>}
 */
export async function resendSubscriptionLicense(subscriptionId) {
    const row = db.prepare(`
        SELECT i.stripe_session_id, i.user_id, i.license_key, u.email
        FROM issued_licenses i LEFT JOIN users u ON u.id = i.user_id
        WHERE i.stripe_subscription_id = ? AND i.revoked_at IS NULL
          AND (i.expires_at IS NULL OR julianday(i.expires_at) > julianday('now'))
        ORDER BY julianday(i.expires_at) DESC, i.id DESC LIMIT 1
    `).get(subscriptionId)
    if (!row) return { emailDelivered: false, reason: 'no_live_key' }
    // The address is signed into the key. A GitHub account can keep its email
    // private, so the account often has none.
    const to = row.email || claimOf(row.license_key, 'email')
    if (!to) return { emailDelivered: false, reason: 'no_address' }
    if (!isEmailDeliveryConfigured()) return { emailDelivered: false, reason: 'email_not_configured' }
    const message = licenseEmailDeadLetterHandler.rebuild({ stripeSessionId: row.stripe_session_id })
    if (!message) return { emailDelivered: false, reason: 'no_live_key' }
    const result = await sendEmail({
        to,
        ...message,
        stream: 'licences',
        deadLetter: 'rebuild',
        context: { kind: LICENSE_EMAIL_KIND, stripeSessionId: row.stripe_session_id },
        // A fresh key per request: the provider drops a repeat of the same
        // key for a day, and an operator resending means the first one failed.
        idempotencyKey: `license-${row.stripe_session_id}-resend-${Date.now()}`,
    })
    if (result.ok) markEmailDelivered(row.stripe_session_id)
    return { emailDelivered: result.ok === true, ...(result.ok ? {} : { reason: 'send_failed' }) }
}

/** Keys of a subscription that still work: signed with a lid, not revoked, not expired. */
export const LIVE_SUBSCRIPTION_KEYS_SQL = `
    SELECT lid, org, tier, expires_at, period_end, billing_period, stripe_session_id FROM issued_licenses
    WHERE stripe_subscription_id = ? AND lid IS NOT NULL AND revoked_at IS NULL
      AND (expires_at IS NULL OR julianday(expires_at) > julianday('now'))`

/**
 * Revoke every live key of a subscription: a full refund or a lost dispute
 * means the money that paid for them is gone. The hosted instance stops
 * honouring them at once (revoked_licenses + cache refresh by the caller);
 * an offline install keeps one until its `exp`, which is the period end plus
 * grace, not a year.
 *
 * @param {string} stripeSubscriptionId
 * @param {'refund'|'dispute'} reason
 * @returns {number} keys revoked
 */
export function revokeSubscriptionLicenses(stripeSubscriptionId, reason) {
    return revokeKeys(db.prepare(LIVE_SUBSCRIPTION_KEYS_SQL).all(stripeSubscriptionId), reason)
}

const TIER_RANK = { free: 0, pro: 1, enterprise: 2 }

/**
 * Whether the customer's live keys already match a plan: one for this tier
 * and period, and none that grants more. An invoice for a change that alters
 * neither (a coupon, a tax id) then needs no new key.
 *
 * The invoice's own key does not count: a retry must reach the issuer, which
 * finishes an interrupted delivery.
 */
export function holdsKeyFor(stripeSubscriptionId, { tier, billingPeriod, periodEnd }, invoiceId) {
    const rows = db.prepare(LIVE_SUBSCRIPTION_KEYS_SQL).all(stripeSubscriptionId).filter((row) => row.stripe_session_id !== invoiceId)
    const daysPast = (row) => (Date.parse(row.period_end) / 1000 - periodEnd) / DAY
    return rows.some((row) => row.tier === tier && row.billing_period === billingPeriod && Math.abs(daysPast(row)) < 1)
        && !rows.some((row) => TIER_RANK[row.tier] > TIER_RANK[tier] || daysPast(row) >= 1)
}

/**
 * After a change of plan, revoke the keys that grant more than the new one: a
 * higher tier, or a later end. The rest of that period was credited back to
 * the customer. Keys that grant the same or less stay valid, so an upgrade
 * never switches off an install that has not picked its new key up yet.
 *
 * @param {string} stripeSubscriptionId
 * @param {string} stripeSessionId  the row holding the key of the new plan
 * @returns {number} keys revoked
 */
export function supersedeOutrankingKeys(stripeSubscriptionId, stripeSessionId) {
    const current = db.prepare('SELECT lid, tier, expires_at FROM issued_licenses WHERE stripe_session_id = ?').get(stripeSessionId)
    if (!current) return 0
    const outranks = (row) => TIER_RANK[row.tier] > TIER_RANK[current.tier]
        || Date.parse(row.expires_at) > Date.parse(current.expires_at) + DAY * 1000
    const rows = db.prepare(LIVE_SUBSCRIPTION_KEYS_SQL).all(stripeSubscriptionId)
    return revokeKeys(rows.filter((row) => row.lid !== current.lid && outranks(row)), 'superseded')
}

function revokeKeys(rows, reason) {
    const mark = db.prepare(`
        UPDATE issued_licenses SET revoked_at = datetime('now'), revoke_reason = ? WHERE lid = ?
    `)
    db.transaction(() => {
        for (const row of rows) {
            revokeLicense(db, { lid: row.lid, reason, org: row.org, tier: row.tier, expiresAt: row.expires_at })
            mark.run(reason, row.lid)
        }
    })()
    return rows.length
}

/** Thrown by rotateSubscriptionLicense with a machine-readable `code`. */
export class LicenseRotationError extends Error {
    constructor(code, message) {
        super(message)
        this.code = code
    }
}

/**
 * Replace a subscription's key after it leaked. A new key with the same
 * holder, plan and end date is minted and emailed; every other live key of
 * the subscription is revoked with reason 'rotated'; every active
 * installation the operator did not keep is blocked from renewals.
 *
 * The kept installations still hold the old key, which is now revoked. They
 * are marked as kept, and at their next check-in the issuer hands them the new
 * key, so a rotation costs the customer nothing on the machines they actually
 * run. Anything else presenting the old key, including a fresh install id,
 * gets nothing.
 *
 * @param {{ subscriptionId: string, keep?: number[], note?: string|null, actorId?: number|null }} opts
 * @returns {Promise<{ lid: string, revoked: number, blocked: number, emailDelivered: boolean }>}
 */
export async function rotateSubscriptionLicense({ subscriptionId, keep = [], note = null, actorId = null }) {
    const privateKeyPem = process.env.LICENSE_SIGNING_PRIVATE_KEY_PEM
    if (!privateKeyPem) throw new LicenseRotationError('not_an_issuer', 'This instance does not hold the licence signing key.')
    const current = db.prepare(`
        SELECT * FROM issued_licenses
        WHERE stripe_subscription_id = ? AND lid IS NOT NULL AND revoked_at IS NULL
          AND (expires_at IS NULL OR julianday(expires_at) > julianday('now'))
        ORDER BY julianday(expires_at) DESC, id DESC LIMIT 1
    `).get(subscriptionId)
    if (!current) throw new LicenseRotationError('no_live_key', 'This subscription has no live key to replace.')

    let claims = {}
    try { claims = decodeJwt(current.license_key.slice(LICENSE_PREFIX.length)) } catch { /* the row is the source of truth below */ }
    const expiresAt = unixOf(current.expires_at)
    const user = db.prepare('SELECT email FROM users WHERE id = ?').get(current.user_id)
    const email = user?.email || claims.email || null

    const licenseKey = await generateLicenseKey({
        org: current.org || claims.org || undefined,
        email: email || undefined,
        tier: current.tier,
        seats: claims.seats ?? 1,
        months: 1,
        expiresAt: expiresAt ?? undefined,
    }, privateKeyPem)
    const lid = lidOf(licenseKey)
    const sessionId = `rotation:${lid}`
    const reason = note ? `rotated: ${String(note).slice(0, 200)}` : 'rotated'

    const kept = new Set(keep.map(Number))
    let revoked = 0
    let blocked = 0
    db.transaction(() => {
        db.prepare(`
            INSERT INTO issued_licenses
                (user_id, stripe_subscription_id, stripe_session_id, tier, license_key, expires_at,
                 lid, org, billing_period, period_end)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(current.user_id, subscriptionId, sessionId, current.tier, licenseKey,
            expiresAt ? new Date(expiresAt * 1000).toISOString() : current.expires_at,
            lid, current.org, current.billing_period, current.period_end)
        const mark = db.prepare("UPDATE issued_licenses SET revoked_at = datetime('now'), revoke_reason = 'rotated' WHERE lid = ?")
        for (const row of db.prepare(LIVE_SUBSCRIPTION_KEYS_SQL).all(subscriptionId)) {
            if (row.lid === lid) continue
            revokeLicense(db, { lid: row.lid, reason, revokedBy: actorId, org: row.org, tier: row.tier, expiresAt: row.expires_at })
            mark.run(row.lid)
            revoked++
        }
        // After the revocations, so the kept mark is never older than the
        // revocation it answers (the check-in compares the two).
        const active = activeInstallSeqs(subscriptionId)
        markKeptForRotation(subscriptionId, active.filter((seq) => kept.has(seq)))
        for (const seq of active) {
            if (!kept.has(seq)) blocked += blockInstall(subscriptionId, seq, 'Not kept when the key was rotated')
        }
    })()

    let emailDelivered = false
    if (email && isEmailDeliveryConfigured()) {
        const view = { tier: current.tier, licenseKey, expiresAt, billingPeriod: current.billing_period || 'monthly', replacement: true }
        try {
            const result = await sendEmail({
                to: email,
                subject: licenseSubject(current.tier, view),
                ...buildLicenseEmail(view),
                stream: 'licences',
                deadLetter: 'rebuild',
                context: { kind: LICENSE_EMAIL_KIND, stripeSessionId: sessionId, tier: current.tier, months: 1, replacement: true },
                idempotencyKey: `license-${sessionId}`,
            })
            emailDelivered = result.ok === true
            if (emailDelivered) markEmailDelivered(sessionId)
        } catch (err) {
            logger.error({ err, subscriptionId }, 'license-issuer: replacement key email failed')
        }
    }
    logger.warn({ subscriptionId, lid, revoked, blocked, emailDelivered }, 'license-issuer: subscription key rotated')
    return { lid, revoked, blocked, emailDelivered }
}
