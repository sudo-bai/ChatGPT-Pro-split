import { SplitError } from './errors.mjs'
import { DRIFT, UNIT, WEEK } from './meter.mjs'

const same = (a, b) => typeof a === 'string' && a.toLowerCase() === b.toLowerCase()

// The account list may omit the login's plan. Only the matching quota
// card can confirm Pro. An explicit conflict on either path blocks access.
export function planName(plan) {
  return typeof plan === 'string' ? plan.trim().toLowerCase() : ''
}

// Match Magpie's Codex plan IDs exactly. self_serve_business_prolite is Business.
const personalPro = new Map([['pro', 'Pro'], ['prolite', 'Pro 100'], ['promax', 'Pro 500']])

export function proLabel(plan) {
  return personalPro.get(planName(plan))
}

export function requirePro(plan) {
  const name = planName(plan)
  if (!name) {
    throw new SplitError('plan_unavailable', 'Magpie could not confirm the ChatGPT subscription plan.')
  }
  if (!proLabel(name)) {
    throw new SplitError('pro_required', 'ChatGPT Pro is required to use quota splitting.', 403)
  }
  return name
}

// The request pin is a stable id, but Magpie's cards are indexed by user.
export function findAccount(rows, selector) {
  const accounts = rows.filter((a) => a.provider === 'codex' && a.kind === 'account' && a.user)
  const matches = accounts.filter((a) =>
    a.on === true && (!selector || selector === a.pin || same(a.user, selector))
  )
  const a = matches[0]
  if (
    matches.length !== 1 || !a.id || a.pin !== 'codex/' + a.id ||
    accounts.filter((row) => same(row.user, a.user)).length !== 1
  ) {
    throw new SplitError('account_unavailable', 'Select one active, unambiguous Codex account.')
  }
  return a
}

export function parseCard(rows, user, now) {
  const matches = rows.filter((c) =>
    c.provider === 'codex' && same(c.user, user) &&
    !c.from && (!c.kind || c.kind === 'subscription')
  )
  const card = matches[0]
  if (matches.length !== 1) throw new SplitError('no_card', 'No unique local Codex quota card.')
  const plan = requirePro(card.plan)
  if (
    card.error || card.readError || card.readDeferred || card.off ||
    !Array.isArray(card.windows)
  ) {
    throw new SplitError('quota_unavailable', 'Magpie could not confirm the account quota.')
  }
  const weekly = card.windows.filter((w, index) => {
    const rule = card.routing?.[index]
    if (
      !w || w.lane || w.aside || w.unlimited || w.text || w.group || w.pool || w.family ||
      w.balance != null || rule?.aside || rule?.model || rule?.models?.length || rule?.notModels?.length
    ) return false
    return rule?.span ? rule.span === WEEK * 1e6 : w.name === '7 days'
  })
  if (weekly.length !== 1) throw new SplitError('no_week', 'Expected one weekly window.')
  const w = weekly[0]
  const readAt = Date.parse(card.readAt)
  // Headless Magpie can answer a successful /refresh via lastQuotas:
  // its asOf is the time it saved the same read, not a failure flag.
  if (card.asOf !== undefined && !(Math.abs(Date.parse(card.asOf) - readAt) <= 2000)) {
    throw new SplitError('stale_quota', 'No consistent dated quota snapshot.')
  }
  const reset = w.resetsAt
    ? Date.parse(w.resetsAt)
    : Number.isInteger(w.resetSecs) && w.resetSecs > 0
    ? readAt + w.resetSecs * 1000
    : NaN
  if (
    w.notReadSince || !Number.isFinite(readAt) || readAt > now + 2000 || now - readAt > 35_000 ||
    !Number.isFinite(reset) || reset <= now || reset > readAt + WEEK + DRIFT
  ) {
    throw new SplitError('stale_quota', 'Weekly timestamps are stale or unavailable.', 503, 5)
  }
  if (!Number.isFinite(w.used) || w.used < 0 || w.used > 100) {
    throw new SplitError('invalid_quota', 'The weekly percentage is invalid.')
  }
  if (card.held && w.used < 100) {
    throw new SplitError('account_held', 'Upstream account is unavailable.', 503, 30)
  }
  return { plan, used: Math.round(w.used * UNIT), reset, readAt }
}
