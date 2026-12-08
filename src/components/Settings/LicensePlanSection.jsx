import { useState, useEffect, useCallback } from 'react'
import { motion } from 'framer-motion'
import { Zap, Building2, Star, AlertTriangle, ExternalLink, ArrowRight, Shield, Key, ChevronDown, ChevronUp, Info } from 'lucide-react'
import { API_BASE_URL } from '../../config'
import { formatUserError } from '../../utils/errors'
import { Badge } from '../ui/Badge'
import { Button } from '../ui/Button'
import { Card } from '../ui/Card'
import { Skeleton } from '../ui/Skeleton'
import { Spinner } from '../ui/Spinner'
import { PanelHeader } from '../ui/PanelHeader'
import { RowIconBadge } from '../ui/RowIconBadge'
import { useModal } from '../../hooks/useModal'
import { UsageDashboard } from './UsageDashboard'
import { formatDate as formatDateBase } from '../../utils/format'
import { apiCall } from '../../utils/api'
import { onAppEvent, APP_EVENTS, navigateToPricing } from '../../utils/appEvents'

const TIER_CONFIG = {
    free: {
        label: 'Free',
        icon: Star,
        iconColor: 'text-slate-500',
        iconBg: 'bg-slate-100 dark:bg-slate-700',
        badgeVariant: 'default',
    },
    pro: {
        label: 'Pro',
        icon: Zap,
        iconColor: 'text-brand-500',
        iconBg: 'bg-brand-500/10',
        badgeVariant: 'info',
    },
    enterprise: {
        label: 'Enterprise',
        icon: Building2,
        iconColor: 'text-amber-500',
        iconBg: 'bg-amber-500/10',
        badgeVariant: 'warning',
    },
}

const STATUS_VARIANT = {
    active: 'success',
    past_due: 'warning',
    cancelled: 'danger',
    trialing: 'info',
}

function formatDate(dateStr) {
    if (!dateStr) return '—'
    return formatDateBase(dateStr, { year: 'numeric', month: 'long', day: 'numeric' }) || '—'
}

function PlanCard({ tier, status, renewalDate, onManage, onChangePlan, portalLoading }) {
    const config = TIER_CONFIG[tier] || TIER_CONFIG.free
    const IconComp = config.icon

    return (
        <Card glass={true} className="p-6 bg-white/80 dark:bg-slate-800/80">
            <div className="flex items-start justify-between gap-4">
                <div className="flex items-center gap-4">
                    <div className={`w-12 h-12 rounded-2xl ${config.iconBg} flex items-center justify-center shrink-0`}>
                        <IconComp className={`w-6 h-6 ${config.iconColor}`} />
                    </div>
                    <div>
                        <div className="flex items-center gap-2 flex-wrap">
                            <h3 className="text-lg font-semibold text-slate-900 dark:text-slate-100">{config.label} Plan</h3>
                            <Badge variant={config.badgeVariant}>{config.label}</Badge>
                            {status && (
                                <Badge variant={STATUS_VARIANT[status] || 'default'}>
                                    {status.replace('_', ' ')}
                                </Badge>
                            )}
                        </div>
                        {renewalDate && (
                            <p className="text-sm text-slate-500 dark:text-slate-400 mt-1">
                                {status === 'cancelled' ? 'Expires' : 'Renews'} {formatDate(renewalDate)}
                            </p>
                        )}
                    </div>
                </div>

                <div className="flex gap-2 shrink-0">
                    {tier !== 'free' && (
                        <Button variant="secondary" size="sm" onClick={onManage} disabled={portalLoading}>
                            {portalLoading ? (
                                <Spinner size="md" tone="primary" />
                            ) : (
                                <ExternalLink className="w-4 h-4" />
                            )}
                            {portalLoading ? 'Opening...' : 'Manage'}
                        </Button>
                    )}
                    <Button variant="primary" size="sm" onClick={onChangePlan}>
                        <ArrowRight className="w-4 h-4" />
                        Change Plan
                    </Button>
                </div>
            </div>

            {status === 'past_due' && (
                <div className="mt-4 p-3 rounded-xl bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800 flex items-center gap-2 text-sm text-amber-700 dark:text-amber-300">
                    <AlertTriangle className="w-4 h-4 shrink-0" />
                    Your payment is past due. Update your billing information to avoid interruption.
                </div>
            )}
        </Card>
    )
}

function UpgradePrompt({ onUpgradePro, onUpgradeEnterprise }) {
    return (
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
                <Card className="p-5 hover:border-brand-300 dark:hover:border-brand-700 transition-all cursor-pointer h-full" onClick={onUpgradePro}>
                    <div className="flex items-center gap-3 mb-3">
                        <div className="w-9 h-9 rounded-xl bg-brand-500/10 flex items-center justify-center">
                            <Zap className="w-5 h-5 text-brand-500" />
                        </div>
                        <div>
                            <h4 className="text-sm font-semibold text-slate-800 dark:text-slate-100">Pro</h4>
                            <p className="text-xs text-slate-500 dark:text-slate-400">For teams</p>
                        </div>
                    </div>
                    <ul className="space-y-1.5 mb-4">
                        {/* Grounded in feature-flags.js (pro): aiQueriesPerMonth=10000,
                            every per-feature monthly cap Infinity, apiKeys=50.
                            Bulk/sync/Deep Review/Prompt Studio/PR Chat are Free on
                            every tier as of the 2026-07-18 rebalance, so Pro's real
                            differentiators are AI headroom, API keys and support —
                            NOT feature unlocks. The $ spend-cap is NOT one of them:
                            aiSpendCapCents is 0 (disabled) on all three tiers and is
                            an operator env knob, so "higher headroom" was 0 vs 0.
                            Priority support and advanced analytics are Enterprise. */}
                        {['10,000 AI queries/month', 'No per-feature caps inside that total', '50 API keys', 'Email support'].map((feat) => (
                            <li key={feat} className="text-xs text-slate-600 dark:text-slate-400 flex items-center gap-1.5">
                                <span className="w-1.5 h-1.5 rounded-full bg-brand-500 shrink-0" />
                                {feat}
                            </li>
                        ))}
                    </ul>
                    <Button variant="primary" className="w-full">
                        Upgrade to Pro
                    </Button>
                </Card>
            </div>

            <div>
                <Card className="p-5 hover:border-amber-300 dark:hover:border-amber-700 transition-all cursor-pointer h-full" onClick={onUpgradeEnterprise}>
                    <div className="flex items-center gap-3 mb-3">
                        <div className="w-9 h-9 rounded-xl bg-amber-500/10 flex items-center justify-center">
                            <Building2 className="w-5 h-5 text-amber-500" />
                        </div>
                        <div>
                            <h4 className="text-sm font-semibold text-slate-800 dark:text-slate-100">Enterprise</h4>
                            <p className="text-xs text-slate-500 dark:text-slate-400">For organizations</p>
                        </div>
                    </div>
                    <ul className="space-y-1.5 mb-4">
                        {['Everything in Pro', 'Unlimited AI queries', 'Audit logs (SSO / SAML — roadmap)', 'White-glove migration + priority support'].map((feat) => (
                            <li key={feat} className="text-xs text-slate-600 dark:text-slate-400 flex items-center gap-1.5">
                                <span className="w-1.5 h-1.5 rounded-full bg-amber-500 shrink-0" />
                                {feat}
                            </li>
                        ))}
                    </ul>
                    <Button variant="warning" size="md" className="w-full">
                        Contact Sales
                    </Button>
                </Card>
            </div>
        </div>
    )
}

/**
 * What the daily licence check-in last reported (server/lib/license-checkin.js):
 * installations against the plan, automatic renewal, or why it is off. The
 * hosted service and test runs do not check in, so they show nothing.
 */
export function CheckinStatus({ checkin, expiresAt }) {
    if (!checkin || checkin.disabled === 'issuer' || checkin.disabled === 'test') return null
    const line = 'text-xs text-slate-500 dark:text-slate-400 leading-relaxed'
    const warn = 'p-3 rounded-xl bg-amber-50 dark:bg-amber-500/10 text-xs text-amber-800 dark:text-amber-200 leading-relaxed'
    if (checkin.disabled === 'disabled') {
        return <p className={line}>Automatic renewal is off on this installation (<code>LICENSE_AUTO_RENEW=false</code>). Paste each renewed key under Change License Key.</p>
    }
    const last = checkin.last
    if (!last) return <p className={line}>This installation has not checked in with the licence service yet. It does so once a day.</p>
    if (last.error) {
        return <p className={line}>The last check-in ({formatDate(last.at)}) could not reach the licence service. Nothing changes: this key keeps working until {formatDate(expiresAt)}.</p>
    }
    const installs = last.installs
    const machines = (n) => `${n} ${n === 1 ? 'machine' : 'machines'}`
    return (
        <div className="space-y-2">
            {last.status === 'blocked' ? (
                <p className={warn}>
                    The licence service stopped renewals for this installation. This key keeps working until {formatDate(expiresAt)} and will not be replaced. If this installation is yours, contact support and quote installation #{installs?.number ?? '?'}.
                </p>
            ) : installs?.over ? (
                <p className={warn}>
                    This key is active on {machines(installs.active)} and your plan covers {installs.limit}. Stop the ones you no longer use (they stop counting after 30 days without a check-in), or contact us to cover more.
                </p>
            ) : installs ? (
                <p className={line}>Used on {installs.active} of the {machines(installs.limit)} your plan covers. Last check-in {formatDate(last.at)}.</p>
            ) : null}
            {installs?.number && <p className={line}>This is installation #{installs.number} of this licence; quote it when you contact support.</p>}
            {last.renewedTo && <p className={line}>Renewed automatically: the key is now valid until {formatDate(last.renewedTo)}.</p>}
            {last.renewalPending && (
                <p className={warn}>A renewed key is ready, but this installation reads its key from <code>LICENSE_KEY</code>. Update that variable with the key from your latest licence e-mail and restart.</p>
            )}
            {last.status === 'revoked' && <p className={warn}>The licence service reports this key as revoked. Contact support if that is unexpected.</p>}
        </div>
    )
}

function LicenseCard({ license, onChangeLicenseKey }) {
    const [expanded, setExpanded] = useState(false)
    const tierConfig = TIER_CONFIG[license.tier] || TIER_CONFIG.free
    const IconComp = tierConfig.icon


    return (
        <Card glass={true} className="p-6 bg-white/80 dark:bg-slate-800/80">
            <div className="flex items-start justify-between gap-4">
                <div className="flex items-center gap-4">
                    <div className={`w-12 h-12 rounded-2xl ${tierConfig.iconBg} flex items-center justify-center shrink-0`}>
                        <IconComp className={`w-6 h-6 ${tierConfig.iconColor}`} />
                    </div>
                    <div>
                        <div className="flex items-center gap-2 flex-wrap">
                            <h3 className="text-lg font-bold text-slate-900 dark:text-slate-100">{tierConfig.label} Plan</h3>
                            <Badge variant={tierConfig.badgeVariant}>Licensed</Badge>
                        </div>
                        {license.org && (
                            <p className="text-sm text-slate-500 dark:text-slate-400 mt-0.5">{license.org}</p>
                        )}
                    </div>
                </div>
                <button
                    onClick={() => setExpanded((v) => !v)}
                    className="flex items-center gap-1.5 px-3.5 py-2 text-sm font-medium text-slate-700 dark:text-slate-200 bg-slate-100 dark:bg-slate-700 hover:bg-slate-200 dark:hover:bg-slate-600 rounded-xl transition-colors shrink-0 ds-focus-ring"
                >
                    <ChevronDown className={`w-4 h-4 transition-transform duration-200 ${expanded ? 'rotate-180' : ''}`} />
                    Manage License
                </button>
            </div>

            <div className="mt-5 grid grid-cols-1 sm:grid-cols-2 gap-4">
                {/*
                  * No seat ratio and no usage bar. `seats` comes from the
                  * licence JWT, which stripe-webhooks.js mints as
                  * `parseInt(metadata?.seats) || 1` against a billing.js that
                  * never sets a `seats` key — so every Stripe licence is
                  * issued with seats: 1. Nothing enforces it anywhere, and
                  * every pricing surface promises unlimited team members, so
                  * the old "{used} of {seats} used" showed every paying team
                  * in red against a limit that does not exist. The active
                  * count is a real number and stays.
                  */}
                <div className="p-3 rounded-xl bg-slate-50 dark:bg-slate-700/50">
                    <p className="text-xs font-medium text-slate-500 dark:text-slate-400 mb-1">Team members</p>
                    <p className="text-sm font-semibold text-slate-800 dark:text-white">
                        Unlimited
                    </p>
                    <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                        {license.seatsUsed} active in the last 30 days
                    </p>
                </div>
                <div className="p-3 rounded-xl bg-slate-50 dark:bg-slate-700/50">
                    <p className="text-xs font-medium text-slate-500 dark:text-slate-400 mb-1">Expires</p>
                    <p className="text-sm font-semibold text-slate-800 dark:text-white">
                        {formatDate(license.expiresAt)}
                    </p>
                </div>
            </div>

            {license.checkin && (
                <div className="mt-4">
                    <CheckinStatus checkin={license.checkin} expiresAt={license.expiresAt} />
                </div>
            )}

            {expanded && (
                <motion.div
                    initial={{ opacity: 0, height: 0 }}
                    animate={{ opacity: 1, height: 'auto' }}
                    className="mt-5 pt-5 border-t border-slate-200/70 dark:border-slate-700/50 space-y-4"
                >
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                        {license.email && (
                            <div className="p-3 rounded-xl bg-slate-50 dark:bg-slate-700/50">
                                <p className="text-xs font-medium text-slate-500 dark:text-slate-400 mb-1">Licensed to</p>
                                <p className="text-sm font-semibold text-slate-800 dark:text-white">{license.email}</p>
                            </div>
                        )}
                        {license.issuedAt && (
                            <div className="p-3 rounded-xl bg-slate-50 dark:bg-slate-700/50">
                                <p className="text-xs font-medium text-slate-500 dark:text-slate-400 mb-1">Issued</p>
                                <p className="text-sm font-semibold text-slate-800 dark:text-white">{formatDate(license.issuedAt)}</p>
                            </div>
                        )}
                    </div>

                    <button
                        onClick={onChangeLicenseKey}
                        className="w-full flex items-center justify-center gap-2 px-4 py-2.5 text-sm font-medium text-[color:var(--ds-accent-brand)] dark:text-[color:var(--ds-accent-brand-dark)] border border-brand-200 dark:border-brand-800 hover:bg-brand-50 dark:hover:bg-brand-900/30 rounded-xl transition-colors ds-focus-ring"
                    >
                        <Key className="w-4 h-4" />
                        Change License Key
                    </button>

                    <div className="p-3 rounded-xl bg-slate-50 dark:bg-slate-800/50 flex items-start gap-2.5">
                        <Info className="w-4 h-4 text-slate-400 shrink-0 mt-0.5" />
                        <p className="text-xs text-slate-500 dark:text-slate-400 leading-relaxed">
                            To deactivate this license, remove <code className="px-1 py-0.5 rounded bg-slate-200 dark:bg-slate-700 text-xs">LICENSE_KEY</code> from
                            your <code className="px-1 py-0.5 rounded bg-slate-200 dark:bg-slate-700 text-xs">.env</code> file and restart the server.
                        </p>
                    </div>
                </motion.div>
            )}
        </Card>
    )
}

export function LicensePlanSection() {
    const [subscription, setSubscription] = useState(null)
    const [license, setLicense] = useState(null)
    const [loading, setLoading] = useState(true)
    const [error, setError] = useState(null)
    const [billingUnavailable, setBillingUnavailable] = useState(false)
    const [portalLoading, setPortalLoading] = useState(false)
    const [portalError, setPortalError] = useState(null)
    const { openModal } = useModal()

    const fetchSubscription = useCallback(async () => {
        setLoading(true)
        setError(null)
        setBillingUnavailable(false)
        // Reset license + subscription before refetch so a hot-uninstall
        // doesn't leave the panel showing the prior tier.
        setLicense(null)
        setSubscription(null)

        if (import.meta.env.DEV && import.meta.env.VITE_MOCK_MODE === 'true') {
            setBillingUnavailable(true)
            setLoading(false)
            return
        }

        // Check license first. `source` is one of 'env', 'db', or
        // 'license_key' (legacy alias) — all signal an active license,
        // distinct from a Stripe subscription.
        try {
            const licData = await apiCall(`${API_BASE_URL}/api/v1/license`)
            if (licData.active && licData.source !== 'none') {
                setLicense(licData)
                setLoading(false)
                return
            }
        } catch {
            // License endpoint not available, continue with Stripe
        }

        try {
            const data = await apiCall(`${API_BASE_URL}/api/v1/billing/subscription`)
            setSubscription(data)
        } catch (err) {
            if (err.status === 503 || err.status === 501) {
                setBillingUnavailable(true)
            } else if (err.message?.toLowerCase().includes('stripe') || err.message?.toLowerCase().includes('not configured')) {
                setBillingUnavailable(true)
            } else {
                setError(formatUserError(err, { fallbackTitle: "Couldn't load subscription" }))
            }
        } finally {
            setLoading(false)
        }
    }, [])

    useEffect(() => {
        // eslint-disable-next-line react-hooks/set-state-in-effect -- mount-time data load, identical to the pre-refactor pattern
        fetchSubscription()
    }, [fetchSubscription])

    // Hot-activation refresh: when the modal completes an install/uninstall
    // it dispatches `app:license-changed`, and useLicense() re-reads the
    // tier. This panel listens on the same event so the visible plan card
    // updates without a manual refresh.
    useEffect(() => {
        const handler = () => fetchSubscription()
        return onAppEvent(APP_EVENTS.LICENSE_CHANGED, handler)
    }, [fetchSubscription])

    const handleManageSubscription = useCallback(async () => {
        setPortalLoading(true)
        setPortalError(null)
        try {
            const data = await apiCall(`${API_BASE_URL}/api/v1/billing/portal`, {
                method: 'POST',
            })
            if (data.url) {
                window.open(data.url, '_blank', 'noopener,noreferrer')
            }
        } catch (err) {
            setPortalError(err.message)
        } finally {
            setPortalLoading(false)
        }
    }, [])

    // The app is hash-routed (useAppRouter maps #/pricing). Opening the PATH
    // '/pricing' full-reloaded the SPA, which served index.html with an empty
    // hash and landed the user back on the Dashboard — so the primary in-app
    // upgrade CTA silently went nowhere and dropped its ?plan= intent.
    const handleChangePlan = useCallback(() => {
        navigateToPricing()
    }, [])

    const handleUpgradePro = useCallback(() => {
        navigateToPricing('pro')
    }, [])

    const handleUpgradeEnterprise = useCallback(() => {
        navigateToPricing('enterprise')
    }, [])

    return (
        <div className="space-y-6">
            {/* Header */}
            <div className="flex items-start gap-3">
                <RowIconBadge icon={Shield} tone="purple" size="lg" surface="soft" />
                <PanelHeader
                    className="flex-1"
                    title="License & Plan"
                    description="Manage your license, plan and usage"
                />
            </div>

            {loading ? (
                <div className="space-y-3">
                    <Skeleton variant="card" className="h-28 rounded-2xl" />
                    <Skeleton variant="card" className="h-48 rounded-2xl" />
                </div>
            ) : billingUnavailable ? (
                // No license was found above, so this install runs Free. Say
                // that first; the missing checkout only explains how to upgrade.
                <Card className="p-5 border-dashed">
                    <div className="flex items-start gap-3">
                        <div className="w-9 h-9 shrink-0 rounded-xl bg-slate-100 dark:bg-slate-700 flex items-center justify-center">
                            <Star className="w-5 h-5 text-slate-400" aria-hidden="true" />
                        </div>
                        <div>
                            <h3 className="text-sm font-semibold text-slate-700 dark:text-slate-300">You are on the Free plan</h3>
                            <p className="text-xs text-slate-500 dark:text-slate-400">
                                Online checkout is not set up on this install. A license key unlocks Pro or Enterprise.
                            </p>
                        </div>
                    </div>
                </Card>
            ) : error ? (
                <div className="p-4 rounded-xl bg-rose-50 dark:bg-rose-900/20 border border-rose-200 dark:border-rose-800 text-sm text-rose-700 dark:text-rose-300 flex items-start gap-2">
                    <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                    <span>
                        <span className="font-medium">{error.title}</span>
                        {error.body ? <span className="block text-xs opacity-80 mt-0.5">{error.body}</span> : null}
                    </span>
                </div>
            ) : license ? (
                <LicenseCard license={license} onChangeLicenseKey={() => openModal('showLicenseActivation')} />
            ) : subscription ? (
                <div className="space-y-5">
                    <PlanCard
                        tier={subscription.tier || subscription.plan || 'free'}
                        status={subscription.status}
                        renewalDate={subscription.renewalDate || subscription.currentPeriodEnd}
                        onManage={handleManageSubscription}
                        onChangePlan={handleChangePlan}
                        portalLoading={portalLoading}
                    />

                    {portalError && (
                        <div className="p-3 rounded-xl bg-rose-50 dark:bg-rose-900/20 border border-rose-200 dark:border-rose-800 text-sm text-rose-700 dark:text-rose-300 flex items-center gap-2">
                            <AlertTriangle className="w-4 h-4 shrink-0" />
                            {portalError}
                        </div>
                    )}

                    {(subscription.tier === 'free' || subscription.plan === 'free' || !subscription.tier) && (
                        <div className="space-y-3">
                            <h3 className="text-sm font-semibold text-slate-700 dark:text-slate-300">Upgrade your plan</h3>
                            <UpgradePrompt onUpgradePro={handleUpgradePro} onUpgradeEnterprise={handleUpgradeEnterprise} />
                        </div>
                    )}
                </div>
            ) : (
                <div className="space-y-4">
                    <Card className="p-5 border-dashed">
                        <div className="flex items-center gap-3">
                            <div className="w-9 h-9 rounded-xl bg-slate-100 dark:bg-slate-700 flex items-center justify-center">
                                <Star className="w-5 h-5 text-slate-400" />
                            </div>
                            <div>
                                <h3 className="text-sm font-semibold text-slate-700 dark:text-slate-300">Free Plan</h3>
                                <p className="text-xs text-slate-500 dark:text-slate-400">You are currently on the free tier</p>
                            </div>
                        </div>
                    </Card>
                    <UpgradePrompt onUpgradePro={handleUpgradePro} onUpgradeEnterprise={handleUpgradeEnterprise} />
                </div>
            )}

            {/* Activate License Key */}
            <button
                onClick={() => openModal('showLicenseActivation')}
                className="flex items-center gap-2 px-4 py-2 text-sm font-medium text-[color:var(--ds-accent-brand)] dark:text-[color:var(--ds-accent-brand-dark)] border border-brand-200 dark:border-brand-800 hover:bg-brand-50 dark:hover:bg-brand-900/30 rounded-xl transition-colors ds-focus-ring"
            >
                <Key className="w-4 h-4" />
                Activate License Key
            </button>

            {/* Usage Dashboard */}
            <UsageDashboard />
        </div>
    )
}
