import { useEffect, useRef, useState } from 'react'
import { motion } from 'framer-motion'
import { EASE, DURATION } from '../ui/motion'
import { Check, Zap, Crown } from 'lucide-react'
import { salesHref } from '../../utils/supportContact'
import { taxSuffix, taxNote } from '../../utils/priceTax'
import { BACKDROP_WASH_COLOR } from '../ui/_variants'
import { API_BASE_URL } from '../../config'
import { apiCall } from '../../utils/api'

const plans = [
  {
    name: 'Free',
    // Euros, because that is what the Stripe prices actually charge — the
    // published "$19" was a different currency from the one at the till.
    price: '€0',
    period: 'forever',
    description: 'Full Repo Advisor, Deep Review, Prompt Studio, bulk ops, and mirror sync — no credit card required.',
    cta: 'Get started free',
    ctaStyle: 'secondary',
    popular: false,
    enterprise: false,
    features: [
      '1,000 AI queries / month across every AI feature',
      'Semantic Search (375 / month)',
      'README, Commit, Insights & Deep Review AI',
      'Bulk ops (transfer, mirror, cross-org) + Mirror Sync',
      'Unlimited teams + 5 cloud migrations / month',
    ],
  },
  {
    name: 'Pro',
    price: '€19',
    period: 'per month',
    paid: true,
    // "Priority support" is Enterprise-only on the README matrix, PricingPage,
    // FeatureComparison and the billing docs. Pro is email support. This is
    // the first pricing surface a prospect sees, so it was also the first
    // place the promise diverged.
    description: 'More AI headroom and email support for power users.',
    cta: 'Upgrade to Pro',
    ctaStyle: 'primary',
    popular: true,
    enterprise: false,
    features: [
      '10,000 AI queries / month',
      'No per-feature caps inside that total',
      'README, Commit, Insights, Search & Deep Review share it',
      'Unlimited Prompt Studio presets',
      '50 API keys + email support',
    ],
  },
  {
    name: 'Enterprise',
    price: 'Custom',
    period: 'contact sales',
    description: 'For organizations with advanced security and migration needs.',
    cta: 'Contact sales',
    ctaStyle: 'secondary',
    popular: false,
    enterprise: true,
    features: [
      'Everything in Pro',
      'Unlimited AI queries',
      // "coming soon" reads as a dated commitment on a buy surface, and
      // ROADMAP.md forbids tier badges on unshipped work. `sso` is false on
      // every tier in feature-flags.js; README calls it roadmap, so do we.
      'Audit logs (SSO / SAML — roadmap)',
      '100 API keys',
      'White-glove migration services + priority support',
    ],
  },
]

const cardVariants = {
  hidden: { opacity: 0, y: 36 },
  visible: (i) => ({
    opacity: 1,
    y: 0,
    transition: { duration: DURATION.ambient, delay: i * 0.12, ease: EASE.emphasized },
  }),
}


function PreviewCard({ plan, i, onSignIn, selfServe, tax = '+ VAT' }) {
  // While this deployment cannot take money (`/api/v1/billing/config` answers
  // stripeEnabled:false), "Upgrade to Pro" walked the visitor through a GitHub
  // consent screen asking for their repositories, only to end at "self-serve
  // checkout isn't available here yet". Ask for an e-mail instead, and say so
  // on the button rather than after the OAuth round trip.
  const isPaidSelfServe = !plan.enterprise && plan.price !== '€0'
  const blocked = isPaidSelfServe && selfServe === false
  const ctaLabel = blocked ? 'Contact us about Pro' : plan.cta
	return (
		<motion.div
			custom={i}
			variants={cardVariants}
			initial="hidden"
			whileInView="visible"
			viewport={{ once: true, margin: '-60px' }}
			className={`relative h-full ${plan.popular ? 'scale-[1.03] md:scale-[1.05]' : ''}`}
		>
			{/* Badges — absolute on outer wrapper so they can float above the card body (overflow-visible here) */}
			{plan.popular && (
				<div className="absolute -top-4 left-1/2 -translate-x-1/2 z-20">
					<div className="flex items-center gap-1.5 px-4 py-1.5 rounded-full bg-[color:var(--ds-accent-brand)] dark:bg-[color:var(--ds-accent-brand-fill-dark)] ds-elevation-md">
						<Zap className="w-3.5 h-3.5 text-white" strokeWidth={2.5} />
						<span className="text-xs font-bold text-white tracking-wide">Most Popular</span>
					</div>
				</div>
			)}

			{plan.enterprise && (
				<div className="absolute -top-4 left-1/2 -translate-x-1/2 z-20">
					<div className="flex items-center gap-1.5 px-4 py-1.5 rounded-full bg-amber-500 ds-elevation-lg">
						<Crown className="w-3.5 h-3.5 text-amber-950" strokeWidth={2.5} />
						{/* amber-950 on amber-500: white measured 2.13:1 here and failed AA
								    badly. Same fill/text pair the in-app PricingCard uses. */}
								<span className="text-xs font-bold text-amber-950 tracking-wide">Enterprise</span>
					</div>
				</div>
			)}

			{/* Card body — hover treatment is CSS-only (bg/border/shadow), matching
				the in-app Pricing/PricingCard.jsx contract: no translate/scale. */}
			<div
				className={`relative rounded-2xl p-7 flex flex-col gap-6 h-full transition-colors duration-200 overflow-hidden
					${plan.popular
						? 'bg-brand-700 dark:bg-brand-600 border-2 border-brand-400/30 ds-elevation-lg'
						: plan.enterprise
							? 'bg-white/60 dark:bg-white/[0.04] border border-amber-400/30 dark:border-amber-500/20 backdrop-blur-sm shadow-lg shadow-amber-500/5 hover:shadow-amber-500/30'
							: 'bg-white/60 dark:bg-white/[0.04] border border-slate-200/60 dark:border-white/[0.08] backdrop-blur-sm hover:border-slate-300 dark:hover:border-slate-600'
					}`}
			>
				<div className="flex flex-col gap-6 h-full">
					{/* Plan header */}
					<div>
						<p className={`text-sm font-semibold mb-1 ds-font-display ${plan.popular ? 'text-white' : plan.enterprise ? 'text-amber-700 dark:text-amber-400' : 'text-[color:var(--ds-accent-brand)] dark:text-[color:var(--ds-accent-brand-dark)]'}`}>
							{plan.name}
						</p>
						<div className="flex items-end gap-2 mb-2">
							<span
								className={`text-4xl font-bold tracking-tight ds-font-display ${plan.popular ? 'text-white' : 'text-slate-900 dark:text-slate-100'}`}
							>
								{plan.price}
							</span>
							<span className={`text-sm pb-1.5 ds-font-display ${plan.popular ? 'text-brand-50' : 'text-slate-500 dark:text-slate-400'}`}>
								/{plan.period}{plan.paid && tax ? ` ${tax}` : ''}
							</span>
						</div>
						<p className={`text-sm leading-relaxed ds-font-display ${plan.popular ? 'text-brand-50' : 'text-slate-500 dark:text-slate-400'}`}>
							{plan.description}
						</p>
					</div>

					{/* Feature list */}
					<ul className="flex flex-col gap-3 flex-1">
						{plan.features.map((feat) => (
							<li key={feat} className="flex items-start gap-2.5">
								<div
									className={`mt-0.5 w-5 h-5 rounded-full flex items-center justify-center flex-shrink-0
										${plan.popular
											? 'bg-white/20'
											: plan.enterprise
												? 'bg-amber-500/10 dark:bg-amber-500/20'
												: 'bg-brand-500/10 dark:bg-brand-500/20'
										}`}
								>
									<Check className={`w-3 h-3 ${plan.popular ? 'text-white' : plan.enterprise ? 'text-amber-700 dark:text-amber-400' : 'text-[color:var(--ds-accent-brand)] dark:text-[color:var(--ds-accent-brand-dark)]'}`} strokeWidth={2.5} />
								</div>
								<span className={`text-sm ds-font-display ${plan.popular ? 'text-brand-50' : 'text-slate-600 dark:text-slate-300'}`}>
									{feat}
								</span>
							</li>
						))}
					</ul>

					{/* CTA */}
					<button
						type="button"
						onClick={() => {
							// `blocked` belongs here, not only on the label. The button
							// relabelled itself to "Contact us about Pro" and then still
							// called onSignIn(), so a visitor asking to be contacted was
							// handed GitHub's consent screen asking for their
							// repositories — on a deployment that cannot take their money
							// anyway. The label was fixed and the handler was not.
							if (plan.enterprise || blocked) {
								window.open(salesHref(), '_blank', 'noopener,noreferrer')
							} else if (onSignIn) {
								// Carry the intent through GitHub: the pricing page
								// resumes the checkout from ?checkout=pro after login,
								// instead of dropping the buyer on the dashboard.
								onSignIn(plan.popular ? { next: '/pricing?checkout=pro' } : undefined)
							}
						}}
						className={`w-full py-3 rounded-xl font-semibold text-sm transition-colors duration-200 focus:outline-none focus-visible:ring-2 focus-visible:ring-offset-2
							${plan.popular
								? 'bg-white text-brand-700 hover:bg-brand-50 shadow-lg shadow-white/20 focus-visible:ring-white focus-visible:ring-offset-brand-600'
								: plan.enterprise
									? 'bg-amber-500/10 dark:bg-amber-500/15 text-amber-700 dark:text-amber-300 hover:bg-amber-500/20 dark:hover:bg-amber-500/25 border border-amber-400/40 dark:border-amber-500/30 focus-visible:ring-amber-500 focus-visible:ring-offset-white dark:focus-visible:ring-offset-slate-950'
									: 'bg-brand-500/10 dark:bg-brand-500/15 text-brand-700 dark:text-brand-300 hover:bg-brand-500/20 dark:hover:bg-brand-500/25 border border-brand-300/40 dark:border-brand-500/30 focus-visible:ring-brand-500 focus-visible:ring-offset-white dark:focus-visible:ring-offset-slate-950'
							}`}
					>
						{ctaLabel}
					</button>
				</div>
			</div>
		</motion.div>
	)
}

export function PricingPreview({ onSignIn }) {
  // The same public capability probe the in-app pricing page reads: no auth,
  // no CSRF, and it decides whether this deployment can take money at all.
  // `null` means "not answered yet", so the buttons keep their labels instead
  // of flickering; only an explicit `false` turns Pro into a contact button.
  const [selfServe, setSelfServe] = useState(null)
  const [billing, setBilling] = useState(null)
  useEffect(() => {
    let cancelled = false
    apiCall(`${API_BASE_URL}/api/v1/billing/config`, {}, { maxRetries: 0 })
      .then((data) => { if (!cancelled && data) { setSelfServe(Boolean(data.stripeEnabled)); setBilling(data) } })
      .catch(() => { /* offline, blocked or 404 on an old build: leave the labels alone */ })
    return () => { cancelled = true }
  }, [])

  // The public site links to /pricing. A visitor with no session gets this
  // page, not the in-app pricing view, so take them to the prices.
  const sectionRef = useRef(null)
  useEffect(() => {
    const show = () => {
      if (window.location.hash === '#/pricing') sectionRef.current?.scrollIntoView?.()
    }
    show()
    window.addEventListener('hashchange', show)
    return () => window.removeEventListener('hashchange', show)
  }, [])

  return (
    <section ref={sectionRef} id="pricing" className="relative scroll-mt-16 py-20 sm:py-28 px-4 overflow-hidden">

      {/* Background accent */}
      <div
        className="absolute inset-0 pointer-events-none"
        aria-hidden="true"
        style={{
          background:
            `radial-gradient(ellipse 80% 60% at 50% 100%, ${BACKDROP_WASH_COLOR} 0%, transparent 70%)`,
        }}
      />

      <div className="relative max-w-6xl mx-auto">
        {/* Heading */}
        <motion.div
          initial={{ opacity: 0, y: 20 }}
          whileInView={{ opacity: 1, y: 0 }}
          viewport={{ once: true, margin: '-80px' }}
          transition={{ duration: DURATION.ambient, ease: EASE.emphasized }}
          className="text-center mb-14 sm:mb-16"
        >
          {/* 4.32:1 as the raw ramp step, 5.06:1 as the accent-text token. */}
          <p className="ds-eyebrow text-[color:var(--ds-accent-brand)] dark:text-[color:var(--ds-accent-brand-dark)] mb-3 ds-font-display">
            Pricing
          </p>
          <h2 className="text-3xl sm:text-4xl lg:text-5xl font-bold text-slate-900 dark:text-slate-100 tracking-tight ds-font-display mb-4">
            Simple,{' '}
            <span className="text-slate-900 dark:text-slate-100 font-semibold">transparent pricing</span>
          </h2>
          <p className="text-slate-500 dark:text-slate-400 max-w-xl mx-auto text-lg ds-font-display">
            Start free, scale when you&apos;re ready. Or self-host for free forever.
          </p>
        </motion.div>

        {/* Cards */}
        <div className="grid grid-cols-1 md:grid-cols-3 gap-6 pt-5">
					{plans.map((plan, i) => (
						<PreviewCard key={plan.name} plan={plan} i={i} onSignIn={onSignIn} selfServe={selfServe} tax={taxSuffix(billing)} />
					))}
        </div>

        {/* Self-host note */}
        <motion.p
          initial={{ opacity: 0 }}
          whileInView={{ opacity: 1 }}
          viewport={{ once: true }}
          transition={{ duration: DURATION.ambient, delay: 0.4 }}
          className="text-center mt-10 text-sm text-slate-500 dark:text-slate-400 ds-font-display"
        >
          Prefer to self-host? The full app is free and open-source on GitHub — forever.
        </motion.p>
        {taxNote(billing) && (
          <p className="text-center mt-3 text-xs text-slate-500 dark:text-slate-400 max-w-2xl mx-auto">{taxNote(billing)}</p>
        )}
      </div>
    </section>
  )
}
