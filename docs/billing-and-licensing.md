# Billing and Licensing

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="images/tier-gating.svg">
  <img alt="Free-first gating model: feature-flags.js (TIER_FEATURES) plus usage-meter.js (METRIC_TO_FEATURE) and the require-tier middleware apply per-feature monthly caps on Free, which feed the pricing matrix — Pro and Enterprise sell AI headroom, not feature unlocks" src="images/tier-gating.svg" width="900">
</picture>

## Pricing philosophy (2026-07-18 rebalance)

The hosted product is **free-first**. Free is the primary tier, not a crippled
trial: nearly every product feature that costs the operator nothing marginal
per use — bulk ops (transfer/mirror/delete), mirror sync apply, AI Deep
Review, Prompt Studio, PR Chat, PR slash commands, DORA metrics, and
unlimited-seat teams — ships on Free with generous, non-infinite caps. Only
genuinely metered, per-call-cost items (AI generations, migration
clone+push, sync clone+push) carry a monthly count cap plus the AI $ spend
cap described below.

Pro and Enterprise no longer sell feature unlocks. Their value is:

- **Pro** — more AI headroom (10,000 AI queries/month vs. Free's 1,000, and
  every per-feature AI cap lifted to unlimited), more API keys (50 vs. 25),
  and email support. A higher AI $
  spend-cap ceiling is *available* but not a shipped differentiator: the
  per-tier defaults are all `0`/disabled and only differ once an operator
  sets the env overrides (see "AI monthly $ spend cap" below). Pro is "raise
  the ceiling for a power user," not "unlock the product."
- **Enterprise** — compliance and service deliverables the owner has
  explicitly scoped: SSO/SAML (roadmap, not yet implemented — never
  advertised as delivered until real SAML exists), Audit Log with export,
  priority support (triaged ahead of the queue, no contracted response time), and white-glove migration services. These are
  either genuinely enterprise-grade (compliance trail) or delivered
  out-of-band (support ticket + contract), never gated by a
  `feature-flags.js` key the way product features are.

See `docs/reports/2026-07-17-code-ui-ux-audit-panel.md` and
`.dev/prod-premium/2026-07-17/design-pricing-rebalance.md` for the full
tier-matrix design and rationale.

### Per-individual AI-quota disclaimer

Making Teams unlimited-seat on every tier does **not** change how AI usage is
metered: `user_subscriptions` is keyed 1:1 on `user_id`, so AI query/feature
quotas (Deep Review, PR Chat, README/commit generation, etc.) are still
counted against each individual account's own subscription tier, even when
that account is a member of a large free team. A team of ten Free members has
ten separate 1,000-query/month budgets, not one shared pool. This is
disclosed on every pricing surface (PricingPage, FeatureComparison, README)
as defense-in-depth honesty.

## License delivery — Stripe → license key flow

When a user completes a Stripe checkout, the server automatically mints a signed Ed25519 license key and emails it to the subscriber.

### License duration policy

The emailed key's validity always matches what was actually paid for — it is
**never** a flat 12 months regardless of billing cadence:

- **Expiry = paid period end + grace.** `exp` is the Stripe period end
  (`sub.current_period_end` at checkout, the invoice line's `period.end` on
  renewal) plus `LICENSE_GRACE_DAYS` (default 7, 0–30). A key counted from
  the moment it was minted used to die about an hour before Stripe charged
  the renewal, so every monthly self-hosted install dropped to Free once a
  month. With no period end available the issuer falls back to 1 or 12
  calendar months.
- **Monthly plan** → each renewal invoice (`invoice.paid` with
  `billing_reason: 'subscription_cycle'`) mints and emails a new key, marked
  as a renewal. The previous key overlaps it until its own grace ends. A
  self-hosted administrator pastes the new key; the hosted service needs
  nothing. The very first invoice of a new subscription
  (`billing_reason: 'subscription_create'`) does **not** trigger a second
  issue — `checkout.session.completed` already emailed the first key.
- **Yearly plan** → the key covers the paid year plus grace. No mid-year
  reissue.
- **`org` claim** → the buyer's business name, else the Stripe customer name,
  else a company email domain (`resolveLicenseOrg`). The tax id is never put
  in a key.
- **A key that fails to sign or persist throws**, so the webhook answers 5xx
  and Stripe retries; it used to answer 200 for a key that did not exist.
- The billing cadence is read from `session.metadata.billingPeriod` (set by
  `routes/billing.js` at checkout) and persisted on
  `user_subscriptions.billing_period` so the renewal path can look it up
  without needing the original checkout session.

> Issuing keys outside Stripe (enterprise deals, comps, replacements) and
> wiring the marketing portal to any of it:
> [Licence keys & the portal](guides/license-keys-and-portal.md).

**Cancelling does not switch a key off.** Cancelling a subscription
(`customer.subscription.deleted`) only downgrades the Stripe-tracked tier —
it does not invalidate any already-issued JWT. A monthly subscriber who
cancels keeps a working key for up to the remainder of that key's 1-month
window (at most); a yearly subscriber's key keeps working for up to the
remainder of its 12-month window. That is deliberate: you keep what you paid
for.

**Revocation exists, and it is per-instance (v4.11.0).** An admin can revoke a
key by its `lid`, and `verifyLicenseKey()` consults the revocation list on
every check — after the signature verifies, so an unsigned `lid` can never
probe it (`server/lib/license.js`). The surfaces are three admin-authenticated
HTTP routes and nothing else: `POST /api/license/revocations`,
`DELETE /api/license/revocations/:lid`, `GET /api/license/revocations`.

> There is **no licence-revocation CLI**. `npm run admin:revoke` is unrelated —
> it runs `admin-grant.mjs --revoke`, which clears a *user's admin flag*
> (`UPDATE users SET is_admin = 0`). Reaching for it during a chargeback would
> leave the key working and demote an administrator instead.

**Refunds and lost disputes revoke automatically.** A full `charge.refunded`,
or `charge.dispute.closed` with status `lost`, revokes every live key of that
subscription by `lid` (`revokeSubscriptionLicenses` in
`server/lib/license-issuer.js`) and refreshes the hosted licence cache. An
open dispute only holds the subscription; it may still be won. Keys minted
before `issued_licenses.lid` existed (migration 38) cannot be revoked this
way and simply expire.

**What happens to the Stripe subscription** (`applySubscriptionAction` in
`server/routes/stripe-webhooks.js`; each step reads the subscription first, so
a retried webhook is harmless, and a Stripe error answers 5xx so Stripe
retries):

| Event | Access | Stripe subscription | Keys |
|---|---|---|---|
| Partial refund | unchanged | unchanged | unchanged |
| Full refund | Free (`refunded` hold) | cancelled at once, no proration | revoked |
| Dispute opened | Free (`disputed` hold) | collection paused (`pause_collection: void`) | kept |
| Dispute won | restored from Stripe | collection resumed | kept |
| Dispute lost | stays on hold | cancelled | revoked |
| Renewal declined | kept (`past_due`) while Stripe retries | retried (Smart Retries); Stripe emails the customer a link to fix the card | the current key runs to its own end (period end + grace); no renewal key until paid |
| Retries exhausted | Free | cancelled by Stripe (`customer.subscription.deleted`) when the Dashboard is set to cancel after the last retry | expires on its own `exp` |
| Declined renewal then paid | kept | active | renewal key issued; installs pick it up at check-in |
| Plan or period changed, and Stripe invoices it | the new plan | unchanged | key for the new plan; keys that grant more are revoked |
| The same, while a renewal or plan change is still owed | the new plan | unchanged | none until that invoice is paid |

The paid tier on the hosted app follows `active`, `trialing` and `past_due`
(`server/middleware/require-tier.js`). Stripe Dashboard settings this table
assumes: Billing → Revenue recovery → Retries on Smart Retries with "cancel
the subscription" after the last attempt, and Revenue recovery → Emails with
"Send emails when card payments fail" on; Customer portal → prorations
invoiced immediately. If the portal defers them to the next invoice, a change
within the same billing period sends the new key only at the next renewal, and
a downgrade leaves the larger key working until then.

An operator lifts a hold with `POST /api/admin/billing/holds/:userId/clear`
(reason required, audited as `billing.hold.clear`); `GET
/api/admin/billing/holds` lists them. Lifting reads the subscription from
Stripe: a cancelled one ends on Free, never back on a paid tier.

Each instance keeps its own list, so revocation is per-instance. A self-hosted
install learns the issuer's revocations at its daily check-in (below) and adds
them to its own list; an install with the check-in off, or without network,
never hears of them and keeps the key until its own `exp`, which is why Stripe
keys run only to the paid period end plus grace. Validation never requires the
network: there is still no phone-home *for validation*, and a key never stops
working because the issuer could not be reached.

### Licence check-in

A self-hosted install with a key calls `POST /api/v1/license/checkin` on the
issuer (`LICENSE_RENEWAL_URL`, default `https://repomanager.bolalabs.pt`) right
after activation and once a day (`server/lib/license-checkin.js`).

- **Sends:** the key, a random install id it generated for itself, a machine
  id hash, a name (`LICENSE_INSTALL_NAME`, default the hostname), its platform
  (e.g. `linux-x64`) and the app version.
- **Machine id hash:** sha256 over a product salt and the OS machine id
  (`/etc/machine-id` on Linux, `MachineGuid` on Windows, `IOPlatformUUID` on
  macOS). The id itself never leaves the machine. Inside a container the
  image's id is shared by every container, so it is not used; the operator
  can pass the host's with `LICENSE_MACHINE_ID` (a value, or the path of a
  mounted file such as `/host/machine-id`). Without one, each installation
  counts as its own machine.
- **Receives:** the newest valid key of the subscription, which it verifies
  locally and installs (automatic renewal; an env-pinned `LICENSE_KEY` is
  reported as "renewal pending" instead), the subscription's revoked key ids,
  which it adds to its own list, and `{ number, active, limit, over, level }`:
  its installation number and the subscription's active machines against the
  plan.
- **Issuer stores** (`license_installs`, migrations 39-40): subscription, key
  id, plan, sha256 of the install id, the machine id hash, the name, the
  platform, the caller's IPv4 /24 or IPv6 /48, the version, first and last
  seen, the installation number, and any block. An installation stops
  counting after 30 days without a check-in.
- **Counting:** active MACHINES, so a reinstall on the same machine (a wiped
  data volume, a new install id) is a new installation number but not a
  second machine. A blocked installation does not count.
- **Limits:** `LICENSE_INSTALLS_PRO` (default 2: one machine plus a spare) and
  `LICENSE_INSTALLS_ENTERPRISE` (default 10). Above the limit is `over`; above
  twice the limit is `suspected` and is written to the audit log once
  (`license.sharing_suspected`). Both are shown in Settings → License & Plan
  and on the operator's Licences page; nothing is refused.
- **Off:** `LICENSE_AUTO_RENEW=false`. The hosted service, an instance holding
  the signing key, and test runs never check in.
- The endpoint takes no session (CSRF-exempt, the signed key is the
  credential), accepts an expired key so a lapsed install can fetch its
  renewal, and is limited to 60 requests per hour per address.

### A shared or leaked key

The operator of the issuing instance answers it from **Admin → Licences**
(`/api/v1/admin/licenses`, admin only). Each subscription shows its active
machines against the plan, the distinct networks they call from, and its
level; each installation shows its number, name, platform, network, version
and the first characters of its machine hash. Every action asks for a reason
and is audited.

1. **Block renewals** for one installation (`license.install.block`). It gets
   no new key at its check-ins, so its current key stops at its own end date
   (at most the paid period plus grace). Other installations of the same
   machine are blocked with it, and a reinstall on that machine starts
   blocked. The customer's other installations are untouched.
2. **Rotate the key** (`license.rotate`) when the current key itself is out.
   A new key with the same holder, plan and end date is minted and emailed;
   every other key of the subscription is revoked (`rotated`); every active
   installation not kept is blocked. The installations kept receive the new
   key at their next check-in. Anything else presenting the old key gets
   nothing, including a fresh install id: an installation that appears after
   the rotation waits until the operator vouches for it ("Trust and send new
   key", which is also what Unblock does).

The machine hash is the client's word (`LICENSE_MACHINE_ID` can set it), so it
can narrow what an installation gets (a block follows the machine) but never
widen it (a keep does not).

### Flow overview

```
Stripe checkout completed
        │
        ▼
stripeWebhookHandler (stripe-webhooks.js)
        │
        ├─ reconcileTierFromPrice()  ← cross-checks price metadata vs session metadata
        │
        ├─ INSERT/UPDATE user_subscriptions (stores billing_period too)
        │
        └─ issueLicenseForCheckout() (lib/license-issuer.js), months=1 or 12
                │
                ├─ Check issued_licenses WHERE stripe_session_id = ?  ← idempotency guard
                │
                ├─ generateLicenseKey()  ← signed Ed25519 JWT (lib/license.js)
                │
                ├─ INSERT INTO issued_licenses
                │
                └─ sendEmail()  ← delivery via EMAIL_PROVIDER adapter

Stripe invoice.paid (billing_reason=subscription_cycle, monthly and yearly)
        │
        ▼
stripeWebhookHandler → issueLicenseForCheckout() again, months=1 or 12,
stripeSessionId=invoice.id (one license per paid invoice; skipped while a
refund/dispute hold is in place)

Delayed payment (SEPA, ACH, Boleto): checkout.session.completed arrives with
payment_status=unpaid → the row is parked as 'incomplete' and NO key is
issued; the later invoice.paid issues the key and grants the tier.
```

### Idempotency

The `issued_licenses` table has a `UNIQUE (stripe_session_id)` constraint. If Stripe retries a webhook (up to 5 times), `issueLicenseForCheckout` detects the existing row and returns the already-issued key without sending a second email.

### Failure handling

E-mail delivery and signing-key problems are logged and the handler still
answers 200. A failed subscription write, or an unexpected error while issuing
the licence, answers **500** on purpose: the event's idempotency row is removed
and Stripe's retry reprocesses it from scratch.

The idempotency row (`webhook_events`) is a claim until `completed_at` is set at
the end of a successful pass. If the process dies mid-event, Stripe gets no
answer and retries: a claim older than five minutes is taken over and the
event processed again, and a newer one gets **409** so Stripe comes back later.

If email delivery fails:
- The license key is still persisted in `issued_licenses` with `email_delivered = 0`.
- The error is logged at `warn` level.
- No retry is attempted automatically; operators can inspect `issued_licenses` and re-send manually.

### issued_licenses table

| Column | Description |
|---|---|
| `id` | Auto-increment primary key |
| `user_id` | FK → `users.id` (SET NULL on user deletion) |
| `stripe_subscription_id` | Stripe subscription ID |
| `stripe_session_id` | Stripe checkout session ID (unique — idempotency key) |
| `tier` | `'pro'` or `'enterprise'` |
| `license_key` | Full signed license key string (`grm_lic_...`) |
| `expires_at` | Expiry timestamp, identical to the key's `exp`: paid period end + grace (see "License duration policy" above) |
| `lid` | The key's licence id, used to revoke it (migration 38; NULL on older rows) |
| `org` | The `org` claim signed into the key |
| `billing_period` | `monthly` or `yearly` |
| `period_end` | End of the paid period the key covers |
| `revoked_at`, `revoke_reason` | Set when a refund (`refund`) or lost dispute (`dispute`) revoked the key |
| `issued_at` | Row creation timestamp |
| `email_delivered` | `1` if the email was sent successfully, `0` otherwise |
| `email_delivered_at` | Timestamp of successful delivery |

### Required environment variables

| Variable | Description |
|---|---|
| `LICENSE_SIGNING_PRIVATE_KEY_PEM` | Ed25519 private key in PKCS#8 PEM format. Generate with `generateKeyPair()` from `server/lib/license.js`. |
| `EMAIL_PROVIDER` | `resend` for live delivery; `console` (default) for dev logging. |
| `RESEND_API_KEY` | Required when `EMAIL_PROVIDER=resend`. |
| `EMAIL_FROM` | Verified sender address for Resend. |
| `EMAIL_FROM_LICENCES` | Optional sender for the licence email (same domain as `EMAIL_FROM`); `licencas@bolalabs.pt` by default on bolalabs.pt. |
| `EMAIL_REPLY_TO` | Optional Reply-To; `suporte@bolalabs.pt` by default on bolalabs.pt. |

If the licence email fails after its three immediate attempts, the dead-letter
row stores only `{ kind, stripeSessionId, tier, months }` — never the key. The
retry worker re-renders the message from `issued_licenses` and, once Resend
accepts it, sets `email_delivered = 1` there exactly like a first-try success.

If `LICENSE_SIGNING_PRIVATE_KEY_PEM` is absent:
- **Development**: logs a warning and skips license generation. The webhook still returns 200.
- **Production**: logs a fatal-level message and returns `{ licenseKey: null, emailDelivered: false }`. The webhook still returns 200 to Stripe.

### Generating the signing key pair

```js
import { generateKeyPair } from './server/lib/license.js'
const { privateKey, publicKey } = await generateKeyPair()
// Store privateKey in LICENSE_SIGNING_PRIVATE_KEY_PEM
// Store publicKey wherever license validation happens
```

## AI monthly $ spend cap

`server/lib/ai-spend-cap.js` enforces an optional monthly per-user dollar
ceiling on AI spend, on top of the count-based quotas in `feature-flags.js`.

**Self-hosted deployments stay disabled by default** — the cap only
activates if an operator explicitly sets one of the env overrides below.
There is no bill-shock risk from running the open-source project as-is.

Hosted operation resolves a tier-aware cap in this order:

1. Tier-specific env override — `AI_SPEND_CAP_CENTS_FREE` /
   `AI_SPEND_CAP_CENTS_PRO` / `AI_SPEND_CAP_CENTS_ENTERPRISE` (cents).
2. Legacy flat override — `AI_SPEND_CAP_CENTS` (cents), a one-number
   escape hatch that applies to every tier.
3. The tier's default in `TIER_FEATURES.<tier>.aiSpendCapCents` (ships as
   `0`/disabled for every tier out of the box).
4. `0` (disabled).

See `.env.example` for the recommended hosted values (illustrative, not
calibrated to real provider costs).

### Activating a license (user instructions)

- **Hosted app:** nothing to activate. Stripe sets the account's tier when the
  payment settles; the e-mailed key is only for a self-hosted install.
- **Self-hosted install:** an administrator opens **Settings → License & Plan
  → Activate** and pastes the `grm_lic_...` key. It applies to every account
  on the install (`POST /api/v1/license/install` is admin-only, except for the
  very first user of a single-user install). On a `DEPLOYMENT_MODE=saas`
  instance an instance licence grants nothing — tiers come from Stripe.

## See also

- [`guides/stripe-setup.md`](guides/stripe-setup.md) — configure Stripe
  products, price IDs, and the webhook endpoint that drives the license flow
  above.
- [`LICENSE-COMMERCIAL.md`](LICENSE-COMMERCIAL.md) — the commercial license
  terms and per-tier entitlements delivered by the license key.
