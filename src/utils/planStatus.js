const TIER_RANK = { free: 0, pro: 1, enterprise: 2 }
export const TIER_LABEL = { free: 'Free', pro: 'Pro', enterprise: 'Enterprise' }

/**
 * How a card relates to the signed-in user's plan. Unknown (signed out, or
 * the licence still loading) marks nothing, so a Pro user never sees Free
 * flagged as theirs for a moment.
 */
export function planStatusFor(cardTier, currentTier) {
  const card = TIER_RANK[String(cardTier).toLowerCase()]
  const mine = TIER_RANK[currentTier]
  if (card == null || mine == null) return null
  if (card === mine) return 'current'
  // Free is not "included": its card still leads to the dashboard.
  if (card < mine && card > 0) return 'included'
  return null
}
