import { useState, useCallback, useEffect, useRef } from 'react'
import { motion, AnimatePresence } from 'framer-motion'
import { ChevronDown, ArrowRight, Sparkles, GitBranch, Shield, Cpu } from 'lucide-react'
import { PricingCard } from './PricingCard'
import { salesHref, supportHref } from '../../utils/supportContact'
import { taxSuffix, taxNote } from '../../utils/priceTax'
import { FeatureComparison } from './FeatureComparison'
import { API_BASE_URL } from '../../config'
import { apiCall } from '../../utils/api'
import { planStatusFor, TIER_LABEL } from '../../utils/planStatus'
import { ServiceUnavailable, FeatureError } from '../states'
import { EASE, SPRING, DURATION } from '../ui/motion'

/* ─── Tier definitions ─── */
const TIERS_MONTHLY = [
  {
    tier: 'Free',
    price: 0,
    highlighted: false,
    enterprise: false,
    ctaText: 'Get Started',
    features: [
      { label: 'Repositories managed', included: 'Unlimited' },
      // No dagger: this page renders no footnote, and the conversational
      // Repo Advisor carries no caveat anyway — it needs no deployment flag.
      { label: 'Repo Advisor (conversational)', included: true },
      { label: 'Semantic Search (AI)', included: '375 / month' },
      { label: 'Migration Risk Analysis (AI)', included: '25 / month' },
      { label: 'Migration Assistant (AI)', included: '25 / month' },
      { label: 'Repo Insights / Quality Report', included: '75 / month' },
      // One meter (readmeGenPerMonth) behind both: two "25 / month" rows
      // read as 50 README generations a month.
      { label: 'README Generator (AI)', included: '25 / month, shared with Studio' },
      { label: 'README Studio (AI improve)', included: 'Shares the 25 / month above' },
      { label: 'Commit Generator (AI)', included: '250 / month' },
      { label: 'AI Deep Review (walkthrough + comments)', included: '10 / month' },
      { label: 'Prompt Studio (custom presets)', included: '10 presets · 30 tests / month' },
      { label: 'PR Chat (streaming Q&A)', included: '100 messages / month' },
      { label: 'PR slash commands (/describe, /test_plan, /improve)', included: '30 / month' },
      { label: 'PR Review Experience', included: true },
      { label: 'PR Review with write-back comments', included: true },
      { label: 'AI Diagram Generator', included: '15 / month' },
      { label: 'Agent Rules Generator (AGENTS.md / CLAUDE.md)', included: '20 / month' },
      { label: 'Security Posture AI Summary', included: '75 / month' },
      { label: 'AI Image Generation (social / hero / logo)', included: '5 / month' },
      { label: 'AI queries / month (total)', included: '1,000' },
      { label: 'Community Health Dashboard', included: true },
      { label: 'Work Board dashboards + DORA metrics', included: true },
      { label: 'Teams — unlimited', included: true },
      { label: 'Azure DevOps Cloud migration', included: '5 / month' },
      { label: 'Mirror Sync (apply)', included: '10 / month' },
      { label: 'Dry-Run migration', included: true },
      { label: 'Export Metadata (JSON)', included: true },
      { label: 'Bulk ops incl. transfer, mirror, cross-org', included: true },
      { label: 'API keys', included: '25' },
      { label: 'Community support', included: true },
    ],
  },
  {
    tier: 'Pro',
    price: 19,
    highlighted: true,
    enterprise: false,
    ctaText: 'Upgrade to Pro',
    features: [
      { label: 'Everything in Free, with every per-feature cap lifted', included: true },
      { label: 'AI queries / month', included: '10,000' },
      { label: 'No per-feature caps inside that total', included: true },
      { label: 'README / Commit / Insights / Deep Review / PR Chat share it', included: true },
      { label: 'Unlimited Prompt Studio presets', included: true },
      { label: 'Azure DevOps Cloud migration', included: true },
      { label: 'Teams — unlimited', included: true },
      { label: 'API keys', included: '50' },
      { label: 'Email support', included: true },
    ],
  },
  {
    tier: 'Enterprise',
    price: 0,
    customPrice: 'Custom',
    highlighted: false,
    enterprise: true,
    ctaText: 'Contact Sales',
    features: [
      { label: 'Everything in Pro, unlimited', included: true },
      { label: 'Unlimited AI queries', included: true },
      { label: 'Audit Logs', included: true },
      { label: 'SSO / SAML (roadmap)', included: false },
      { label: 'API keys', included: '100' },
      { label: 'White-glove migration services', included: true },
      { label: 'Priority support', included: true },
    ],
  },
]

const YEARLY_DISCOUNT = 0.8 // 20% off — the fallback when Stripe prices are unavailable

const CURRENCY_SYMBOLS = { usd: '$', eur: '€', gbp: '£' }

/** Minor units (Stripe's unit_amount) to a whole-currency display number. */
function toMajor(amount) {
  return Math.round(amount / 100)
}

/**
 * Overlay the operator's real Stripe prices onto the built-in tier defaults.
 *
 * The defaults are what a self-hosted install with billing switched off shows,
 * where the number is decorative. The moment Stripe IS configured, the page
 * must advertise what the checkout will actually charge — anything else means
 * shipping one number and billing another.
 */
function applyStripePrices(tier, prices) {
  const key = tier.tier.toLowerCase()
  const monthly = prices?.[key]?.monthly
  if (!monthly || tier.customPrice != null) return tier
  const yearly = prices[key].yearly
  return {
    ...tier,
    price: toMajor(monthly.amount),
    currency: monthly.currency,
    yearlyTotal: yearly ? toMajor(yearly.amount) : null,
  }
}

function applyYearly(tier, isYearly) {
  if (!isYearly || tier.price === 0 || tier.customPrice != null) return tier
  // A real yearly price gives a real monthly equivalent and a real saving.
  // Deriving both from a fixed 20% understated or overstated whatever the
  // operator actually configured.
  if (tier.yearlyTotal != null) {
    return {
      ...tier,
      originalPrice: tier.price,
      price: Math.round(tier.yearlyTotal / 12),
      yearlyBilledTotal: tier.yearlyTotal,
    }
  }
  return {
    ...tier,
    originalPrice: tier.price,
    price: Math.round(tier.price * YEARLY_DISCOUNT),
  }
}

/* ─── FAQ data ─── */
const FAQS = [
  {
    q: 'Can I switch plans later?',
    a: 'Yes. Cancel Pro at any time from Settings → License & Plan → Manage; it stays active to the end of the period you paid for, then reverts to Free. Enterprise is arranged by e-mail.',
  },
  {
    q: 'What counts as an AI query?',
    a: 'Each call to the Repo Advisor assistant, Semantic Search, Migration Risk Analysis, Migration Assistant, README Generator, Commit Generator, Repo Insights, Deep Review, Prompt Studio, or PR Chat counts as one query against your monthly total. The Work Board summary card, suggested actions and drafted review comments count toward this total too; only its conversational board edits are metered separately, against their own cap under Settings → Work Board. Free-tier users also get per-feature caps (e.g. 25 READMEs/month) so no single feature drains your whole budget. Cached responses and read-only dashboard views are free.',
  },
  {
    q: 'Is my data secure?',
    a: 'Traffic is encrypted in transit over HTTPS/TLS, and the credentials you store — your GitHub and Azure PATs plus any bring-your-own-key AI provider keys — are encrypted at rest with AES-256-GCM. The stack is security-hardened (Content-Security-Policy, rate limiting, and an append-only, SHA-256 hash-chained audit log), and because the app is self-hostable under Apache-2.0 you can run it on your own infrastructure so your data never leaves it. We never access your code without explicit permission.',
  },
  {
    q: 'Do you offer a free trial for Pro or Enterprise?',
    a: 'The Free plan is generous enough to evaluate the product with no credit card, and Pro is month-to-month — cancel anytime. For Enterprise, contact sales.',
  },
]

/* ─── FAQ accordion item ─── */
function FaqItem({ q, a, index }) {
  const [open, setOpen] = useState(false)

  return (
    <motion.div
      initial={{ opacity: 0, y: 16 }}
      whileInView={{ opacity: 1, y: 0 }}
      viewport={{ once: true, margin: '-40px' }}
      transition={{ duration: DURATION.reveal, delay: index * 0.08, ease: EASE.emphasized }}
      className="rounded-xl border border-slate-200/60 dark:border-white/[0.08]
        bg-white/60 dark:bg-white/[0.04] backdrop-blur-sm overflow-hidden"
    >
      <button
        onClick={() => setOpen(v => !v)}
        onKeyDown={(e) => { if (e.key === 'Escape' && open) setOpen(false) }}
        aria-expanded={open}
        className="w-full flex items-center justify-between px-6 py-5 text-left group ds-focus-ring rounded-xl"
      >
        <span className="text-sm font-semibold text-slate-800 dark:text-slate-100 group-hover:text-brand-600 dark:group-hover:text-brand-400 transition-colors duration-200">
          {q}
        </span>
        <motion.span
          animate={{ rotate: open ? 180 : 0 }}
          transition={{ duration: DURATION.standard }}
          className="flex-shrink-0 ml-4 text-slate-400 dark:text-slate-500 group-hover:text-brand-500 transition-colors duration-200"
        >
          <ChevronDown className="w-5 h-5" />
        </motion.span>
      </button>

      <AnimatePresence initial={false}>
        {open && (
          <motion.div
            key="content"
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: 'auto', opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={{ duration: DURATION.slow, ease: EASE.emphasized }}
            className="overflow-hidden"
          >
            <p className="px-6 pb-5 text-sm text-slate-500 dark:text-slate-400 leading-relaxed">
              {a}
            </p>
          </motion.div>
        )}
      </AnimatePresence>
    </motion.div>
  )
}

/* ─── Main page ─── */
// Licences are sold by the publisher; sales opens its contact page in a new tab.
const openSales = () => window.open(salesHref(), '_blank', 'noopener,noreferrer')

// The client is never told which deployment mode it is running in:
// /api/v1/billing/config answers with stripeEnabled / yearlyBillingAvailable /
// prices and nothing else, and no other endpoint exposes DEPLOYMENT_MODE. So
// this sentence has to be true on a hosted instance and on a self-host alike.
// The previous copy asserted "this self-hosted deployment" to every visitor of
// repomanager.bolalabs.pt, which is a saas deployment.
const CHECKOUT_UNAVAILABLE_REASON =
  "Self-serve checkout isn't available here yet. Continue on Free, or contact us about a Pro license."

export function PricingPage({ onGetStarted, currentTier = null } = {}) {
  const [isYearly, setIsYearly] = useState(false)
  // Feature-detect yearly billing. The toggle stays hidden until the server
  // confirms a yearly Stripe price is actually configured, so we never show
  // "Save 20%" and then charge the monthly price at checkout. Defaults to
  // false (hidden) so an unavailable/failed probe errs on the honest side.
  const [yearlyAvailable, setYearlyAvailable] = useState(false)
  // Whether this deployment can take money at all. `null` until the probe
  // answers, so the Pro button keeps its label rather than flickering; only an
  // explicit `false` turns it into a contact button. The landing page has read
  // this field since 4.25.2 — this page asked the very same endpoint and
  // ignored it, so a signed-in visitor clicked "Upgrade to Pro", waited for a
  // 503, and learned from an error banner that the instance cannot sell it.
  const [selfServe, setSelfServe] = useState(null)
  const [probeSettled, setProbeSettled] = useState(false)
  const [stripePrices, setStripePrices] = useState(null)
  // The whole /billing/config answer: VAT wording follows what checkout charges.
  const [billing, setBilling] = useState(null)
  const [checkoutLoading, setCheckoutLoading] = useState(null)
  // Stays on Pricing when checkout is unavailable so the user actually sees
  // the explanation (previously we navigated home and the banner never showed).
  // 'unavailable' = Stripe missing (503); 'error' = network / unexpected.
  const [checkoutState, setCheckoutState] = useState(null)

  // On mount, ask the backend whether yearly billing is wired. If the probe
  // is unreachable we leave the toggle hidden rather than advertise a discount
  // the checkout can't honour.
  useEffect(() => {
    let cancelled = false
    ;(async () => {
      try {
        // maxRetries: 0 — a probe, not a user action; failing fast just keeps
        // the yearly toggle hidden instead of stacking backoff behind it.
        const data = await apiCall(`${API_BASE_URL}/api/v1/billing/config`, {}, { maxRetries: 0 })
        if (cancelled) return
        setYearlyAvailable(!!data?.yearlyBillingAvailable)
        setStripePrices(data?.prices ?? null)
        setBilling(data ?? null)
        // Only an answer that actually carries the field decides this: a
        // malformed or truncated response must not read as "cannot sell".
        if (data && 'stripeEnabled' in data) setSelfServe(Boolean(data.stripeEnabled))
      } catch { /* keep yearly hidden when we can't confirm it's configured */ }
      finally { if (!cancelled) setProbeSettled(true) }
    })()
    return () => { cancelled = true }
  }, [])

  // A double click used to send two checkout requests. The state update that
  // relabels the button lands too late to stop the second one, so a ref
  // holds the gate, and it stays shut while the browser leaves for Stripe.
  const checkoutInFlight = useRef(false)

  const handleCheckout = useCallback(async (tier, billingPeriod = 'monthly') => {
    if (checkoutInFlight.current) return
    checkoutInFlight.current = true
    setCheckoutLoading(tier)
    setCheckoutState(null)
    let leaving = false
    try {
      const data = await apiCall(`${API_BASE_URL}/api/v1/billing/checkout`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tier, billingPeriod }),
      })
      if (data?.url) {
        leaving = true
        window.location.href = data.url
      } else {
        setCheckoutState({ kind: 'error', message: 'Checkout session did not return a redirect URL.' })
      }
    } catch (err) {
      if (err?.status === 503) {
        setCheckoutState({ kind: 'unavailable' })
      } else if (err?.status) {
        setCheckoutState({ kind: 'error', message: err?.data?.message || err?.data?.error || `Checkout failed (HTTP ${err.status}).` })
      } else {
        setCheckoutState({ kind: 'error', message: 'Network error — please try again.' })
      }
    } finally {
      if (!leaving) {
        checkoutInFlight.current = false
        setCheckoutLoading(null)
      }
    }
  }, [])

  // A buyer who clicked "Upgrade to Pro" before signing in comes back as
  // /pricing?checkout=pro. Honour it once the probe has answered: start the
  // checkout when this instance can charge, otherwise just clear the flag
  // and leave the contact CTA on screen.
  const resumedCheckoutRef = useRef(false)
  useEffect(() => {
    if (resumedCheckoutRef.current || !probeSettled) return
    const params = new URLSearchParams(window.location.search)
    if (params.get('checkout') !== 'pro') return
    resumedCheckoutRef.current = true
    params.delete('checkout')
    const cleanUrl = window.location.pathname + (params.toString() ? `?${params}` : '') + window.location.hash
    window.history.replaceState({}, '', cleanUrl)
    // A probe that failed leaves selfServe null: say so instead of waiting
    // silently forever with the flag still in the URL.
    if (selfServe === null) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- one-shot resume of a URL-carried intent
      setCheckoutState({ kind: 'error', message: 'Could not confirm checkout is available right now. Click Upgrade to Pro to try again.' })
      return
    }
    if (selfServe) handleCheckout('pro', 'monthly')
  }, [selfServe, probeSettled, handleCheckout])

  const handleTierAction = useCallback((tier) => {
    if (tier === 'Enterprise') {
      openSales()
      return
    }
    if (tier === 'Pro') {
      // This instance cannot charge: ask for an e-mail instead of sending the
      // user through a checkout that answers 503 and an error banner they have
      // to read to understand what happened.
      if (selfServe === false) {
        openSales()
        return
      }
      handleCheckout('pro', isYearly ? 'yearly' : 'monthly')
      return
    }
    // Free tier — go to dashboard
    if (onGetStarted) onGetStarted('free')
  }, [handleCheckout, onGetStarted, isYearly, selfServe])

  const tiers = TIERS_MONTHLY
    .map(t => applyStripePrices(t, stripePrices))
    .map(t => applyYearly(t, isYearly))

  return (
    <div data-testid="pricing-page" className="relative min-h-screen overflow-x-hidden">

      {/* Background orbs */}
      <div className="pointer-events-none absolute inset-0 overflow-hidden">
        <motion.div
          className="absolute rounded-full blur-3xl bg-brand-500 opacity-10 dark:opacity-15"
          style={{ width: 500, height: 500, left: '-8%', top: '-5%' }}
          animate={{ y: [0, -30, 0], x: [0, 20, 0] }}
          transition={{ duration: 9, repeat: Infinity, ease: EASE.standard }}
        />
        <motion.div
          className="absolute rounded-full blur-3xl bg-brand-600 opacity-10 dark:opacity-15"
          style={{ width: 400, height: 400, right: '-6%', top: '10%' }}
          animate={{ y: [0, 30, 0], x: [0, -20, 0] }}
          transition={{ duration: 11, repeat: Infinity, ease: EASE.standard, delay: 2 }}
        />
        <motion.div
          className="absolute rounded-full blur-3xl bg-brand-500 opacity-[0.08] dark:opacity-[0.12]"
          style={{ width: 300, height: 300, left: '40%', top: '55%' }}
          animate={{ y: [0, -20, 0] }}
          transition={{ duration: 8, repeat: Infinity, ease: EASE.standard, delay: 4 }}
        />

        {/* Grid overlay */}
        <div
          className="absolute inset-0 opacity-[0.025] dark:opacity-[0.05]"
          style={{
            backgroundImage: 'linear-gradient(rgba(85,131,27,0.5) 1px, transparent 1px), linear-gradient(90deg, rgba(85,131,27,0.5) 1px, transparent 1px)',
            backgroundSize: '48px 48px',
          }}
        />
      </div>

      <div className="relative z-10 max-w-6xl mx-auto px-4 sm:px-6 py-16 sm:py-24">

        {/* ── Checkout-blocked banner (Stripe missing or network error) ── */}
        <AnimatePresence>
          {checkoutState?.kind === 'unavailable' && (
            <ServiceUnavailable
              key="checkout-unavailable"
              variant="banner"
              service="Stripe checkout"
              reason={CHECKOUT_UNAVAILABLE_REASON}
              contactHref={salesHref()}
              onDismiss={() => setCheckoutState(null)}
              className="mb-8"
            />
          )}
          {checkoutState?.kind === 'error' && (
            <FeatureError
              key="checkout-error"
              tone="error"
              title="Checkout couldn't start"
              hint={checkoutState.message}
              onRetry={() => setCheckoutState(null)}
              className="mb-8"
            />
          )}
        </AnimatePresence>

        {/* ── Hero ── */}
        <div className="text-center mb-14 sm:mb-20">
          <motion.div
            initial={{ opacity: 0, y: -10 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: DURATION.gentle }}
            className="inline-flex items-center gap-2 px-4 py-1.5 rounded-full mb-7
              bg-brand-500/10 dark:bg-brand-500/15 border border-brand-500/20 dark:border-brand-500/25"
          >
            <Sparkles className="w-3.5 h-3.5 text-brand-500 dark:text-[color:var(--ds-accent-brand-dark)]" />
            <span className="text-xs font-semibold text-[color:var(--ds-accent-brand)] dark:text-[color:var(--ds-accent-brand-dark)] tracking-wide">
              Simple, transparent pricing
            </span>
          </motion.div>

          <motion.h1
            initial={{ opacity: 0, y: 20 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: DURATION.ambient, delay: 0.1, ease: EASE.emphasized }}
            className="text-4xl sm:text-5xl lg:text-6xl font-bold tracking-tight ds-font-display mb-5"
          >
            <span className="text-slate-800 dark:text-white">Plans that</span>{' '}
            <span className="text-slate-900 dark:text-slate-100 font-semibold">grow with you</span>
          </motion.h1>

          <motion.p
            initial={{ opacity: 0, y: 16 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: DURATION.ambient, delay: 0.2, ease: EASE.emphasized }}
            className="text-slate-500 dark:text-slate-400 text-lg max-w-xl mx-auto mb-10 leading-relaxed"
          >
            Start for free and upgrade only when you need more power.
            No hidden fees, no surprise bills.
          </motion.p>

          {/* Monthly / Yearly toggle — only shown when the backend confirms a
              yearly Stripe price is configured, so the discount always maps to
              a real yearly checkout. */}
          {yearlyAvailable && (
          <motion.div
            initial={{ opacity: 0, y: 12 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: DURATION.gentle, delay: 0.3 }}
            className="inline-flex items-center gap-3"
          >
            <span className={`text-sm font-medium transition-colors duration-200 ${!isYearly ? 'text-slate-800 dark:text-white' : 'text-slate-500 dark:text-slate-400'}`}>
              Monthly
            </span>

            <button
              onClick={() => setIsYearly(v => !v)}
              className={`relative w-12 h-6 rounded-full transition-colors duration-[var(--ds-duration)] ds-focus-ring
                ${isYearly ? 'bg-brand-500' : 'bg-slate-200 dark:bg-white/10'}`}
              aria-label="Toggle yearly billing"
            >
              <motion.span
                layout
                className="absolute top-0.5 w-5 h-5 rounded-full bg-white ds-elevation-md"
                animate={{ left: isYearly ? 26 : 2 }}
                transition={SPRING.knob}
              />
            </button>

            <span className={`text-sm font-medium transition-colors duration-200 ${isYearly ? 'text-slate-800 dark:text-white' : 'text-slate-500 dark:text-slate-400'}`}>
              Yearly
            </span>

            <AnimatePresence>
              {isYearly && (
                <motion.span
                  key="badge"
                  initial={{ opacity: 0, scale: 0.8, x: -6 }}
                  animate={{ opacity: 1, scale: 1, x: 0 }}
                  exit={{ opacity: 0, scale: 0.8, x: -6 }}
                  transition={{ duration: DURATION.standard }}
                  className="px-2 py-0.5 rounded-full text-xs font-bold bg-emerald-500/10 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-400 border border-emerald-500/20"
                >
                  Save 20%
                </motion.span>
              )}
            </AnimatePresence>
          </motion.div>
          )}
        </div>

        {/* ── Social proof strip ── */}
        <motion.div
          initial={{ opacity: 0, y: 12 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: DURATION.gentle, delay: 0.35 }}
          className="flex flex-wrap items-center justify-center gap-6 sm:gap-10 mb-12 sm:mb-16"
        >
          {[
            // Capability statements only — never usage-stat claims ("X repos
            // managed", "Y active users"): we don't aggregate that number
            // anywhere, so advertising it would be unverified.
            { icon: GitBranch, text: 'No per-repository limit on any plan' },
            { icon: Cpu, text: 'Multi-provider AI (Gemini, Claude, GPT, OpenRouter)' },
            // Substantiated in code: helmet CSP + express-rate-limit +
            // append-only SHA-256 hash-chained audit log. No SOC 2 attestation
            // exists, so we advertise the hardening measures, not a certification.
            { icon: Shield, text: 'Hardened stack — CSP, rate limiting, tamper-evident audit log' },
          ].map(({ icon: Icon, text }) => (
            <div
              key={text}
              className="flex flex-col sm:flex-row items-center gap-1.5 sm:gap-2 text-sm text-slate-500 dark:text-slate-400 text-center sm:text-left max-w-[15rem] sm:max-w-none mx-auto sm:mx-0"
            >
              <Icon className="w-4 h-4 text-brand-500/60 dark:text-brand-400/50 shrink-0" />
              <span>{text}</span>
            </div>
          ))}
        </motion.div>

        {/* ── Pricing cards ── */}
        <motion.div
          initial={{ opacity: 0, y: 24 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: DURATION.ambient, delay: 0.4, ease: EASE.emphasized }}
          className="grid grid-cols-1 md:grid-cols-3 gap-5 lg:gap-6 mb-20 sm:mb-28 pt-5"
        >
          {tiers.map((tier) => (
            <PricingCard
              key={tier.tier}
              {...tier}
              period={isYearly ? 'year' : 'month'}
              taxSuffix={taxSuffix(billing)}
              ctaText={
                checkoutLoading === tier.tier.toLowerCase()
                  ? 'Redirecting...'
                  : tier.tier === 'Pro' && selfServe === false
                    ? 'Contact us about Pro'
                    : tier.ctaText
              }
              ctaAction={() => handleTierAction(tier.tier)}
              planStatus={planStatusFor(tier.tier, currentTier)}
              includedIn={TIER_LABEL[currentTier]}
            />
          ))}
        </motion.div>

        {(taxNote(billing) || selfServe) && (
          <div className="-mt-14 sm:-mt-20 mb-20 sm:mb-28 flex flex-col gap-2 text-center text-xs text-slate-500 dark:text-slate-400 max-w-2xl mx-auto">
            {taxNote(billing) && <p>{taxNote(billing)}</p>}
            {selfServe && (
              <p>
                Paid plans are sold under the{' '}
                <a href="/terms" target="_blank" rel="noopener noreferrer" className="underline underline-offset-2 hover:text-slate-700 dark:hover:text-slate-200">
                  Terms of service
                </a>
                , which cover renewal, cancelling and your 14-day right of withdrawal.
              </p>
            )}
          </div>
        )}

        {/* ── Feature comparison table ── */}
        <div className="mb-20 sm:mb-28">
          <FeatureComparison />
        </div>

        {/* ── FAQ ── */}
        <div className="mb-20 sm:mb-28">
          <motion.div
            initial={{ opacity: 0, y: 20 }}
            whileInView={{ opacity: 1, y: 0 }}
            viewport={{ once: true, margin: '-60px' }}
            transition={{ duration: DURATION.ambient, ease: EASE.emphasized }}
            className="text-center mb-10"
          >
            <h2 className="text-2xl sm:text-3xl font-bold text-slate-800 dark:text-white ds-font-display mb-3">
              Frequently asked <span className="text-[color:var(--ds-accent-brand)] dark:text-[color:var(--ds-accent-brand-dark)]">questions</span>
            </h2>
            <p className="text-slate-500 dark:text-slate-400 text-sm sm:text-base max-w-lg mx-auto">
              Can't find the answer?{' '}
              <a href={supportHref({ category: 'question' }) || salesHref()} target="_blank" rel="noopener noreferrer" className="text-[color:var(--ds-accent-brand)] dark:text-[color:var(--ds-accent-brand-dark)] hover:underline">
                Ask us
              </a>
            </p>
          </motion.div>

          <div className="max-w-2xl mx-auto flex flex-col gap-3">
            {FAQS.map((faq, i) => (
              <FaqItem key={faq.q} index={i} q={faq.q} a={faq.a} />
            ))}
          </div>
        </div>

        {/* ── Bottom CTA banner ── */}
        <motion.div
          initial={{ opacity: 0, y: 28 }}
          whileInView={{ opacity: 1, y: 0 }}
          viewport={{ once: true, margin: '-60px' }}
          transition={{ duration: DURATION.ambient, ease: EASE.emphasized }}
          className="relative overflow-hidden rounded-3xl border border-slate-200 dark:border-slate-700"
        >
          <div className="relative rounded-3xl px-8 py-14 text-center bg-slate-900 dark:bg-slate-900 overflow-hidden">
            <div className="relative z-10">
              <h2 className="text-3xl sm:text-4xl font-bold text-white ds-font-display mb-4">
                Start for free,{' '}
                <span className="text-white font-semibold">upgrade when ready</span>
              </h2>
              <p className="text-slate-300 text-base max-w-md mx-auto mb-8 leading-relaxed">
                No credit card required. Move to Pro or Enterprise when your team needs more power.
              </p>

              <div className="flex flex-col sm:flex-row items-center justify-center gap-3">
                <button
                  type="button"
                  onClick={() => handleTierAction('Free')}
                  className="group px-8 py-3.5 rounded-xl font-semibold text-sm text-white
                    bg-[color:var(--ds-cta)] hover:bg-[color:var(--ds-cta-hover)]
                    ds-elevation-md transition-colors duration-200 ds-focus-ring"
                >
                  <span className="flex items-center gap-2">
                    Get started free
                    <ArrowRight className="w-4 h-4 transition-transform duration-[var(--ds-duration)] group-hover:translate-x-1" />
                  </span>
                </button>
                <button
                  type="button"
                  onClick={() => handleTierAction('Enterprise')}
                  className="px-8 py-3.5 rounded-xl font-semibold text-sm text-slate-200
                    border border-white/15 hover:border-white/30
                    hover:bg-white/[0.07]
                    transition-colors duration-200 ds-focus-ring"
                >
                  Talk to sales
                </button>
              </div>
            </div>
          </div>
        </motion.div>

        {/* ── Roadmap footer link ── */}
        <motion.div
          initial={{ opacity: 0, y: 12 }}
          whileInView={{ opacity: 1, y: 0 }}
          viewport={{ once: true, margin: '-40px' }}
          transition={{ duration: DURATION.gentle, ease: EASE.emphasized }}
          className="mt-12 text-center"
        >
          <a
            href="https://github.com/brunobola-portfolio/GitHub-Repo-Manager/blob/main/ROADMAP.md"
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-2 px-2 py-1 rounded text-sm font-medium text-brand-500 dark:text-[color:var(--ds-accent-brand-dark)] hover:text-brand-600 dark:hover:text-brand-300 transition-colors duration-200 ds-focus-ring"
          >
            See what&apos;s next on our Roadmap
            <ArrowRight className="w-4 h-4" />
          </a>
        </motion.div>

      </div>
    </div>
  )
}
