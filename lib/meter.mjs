import { SplitError } from './errors.mjs'

// Use integer millionths of one percentage point. This is an arithmetic
// scale only: a vendor that reports whole percents has no extra precision.
export const UNIT = 1_000_000
const TOTAL = 100 * UNIT
export const WEEK = 604_800_000
export const DRIFT = 90_000

export function newWindow(prev, reading) {
  return !prev || (reading.readAt >= prev.reset && reading.reset - prev.reset >= WEEK - DRIFT)
}

export function available(state, slot) {
  const share = (TOTAL - state.external) / 2
  return Math.max(0, Math.min(share - state[slot], TOTAL - state.used)) / UNIT
}

// Infer the largest reporting increment consistent with the observations,
// capped at one point. This is not a token price or a guarantee of precision.
function tick(a, b) {
  while (b) [a, b] = [b, a % b]
  return a
}

// A request can cost less than the resolution of the upstream meter.
// Always billing the turn which tips it over a whole point would put
// every charge on B for A,B,A,B,... at half a point per turn.
function allocate(prev, next, pending) {
  const delta = next.used - prev.used
  next.tick = tick(prev.tick, next.used)
  const turns = { ...prev.unseen }
  if (pending && pending.success !== false) turns[pending.slot]++
  next.unseen = delta ? { A: 0, B: 0 } : turns
  if (!pending || !delta) return
  if (delta === next.tick && turns.A && turns.B && pending.success !== false) {
    const a = Math.round(delta * turns.A / (turns.A + turns.B))
    next.A += a
    next.B += delta - a
  } else {
    next[pending.slot] += delta
  }
}

// A stop clock moving slightly can be the server recalculating it from
// a relative duration. A different future date alone never resets a key.
export function reconcile(prev, reading, pending) {
  if (pending && (!pending.after || reading.readAt < pending.after)) {
    throw new SplitError('pending_quota', 'Waiting for a post-request quota reading.', 503, 5)
  }
  if (newWindow(prev, reading)) {
    return {
      ...reading,
      external: reading.used,
      A: 0,
      B: 0,
      tick: tick(UNIT, reading.used),
      unseen: { A: 0, B: 0 },
    }
  }
  if (reading.readAt < prev.readAt) {
    throw new SplitError('stale_quota', 'Quota timestamp moved backwards.')
  }
  // An unused Codex window can report a full seven days from every read
  // until its first request. Moving that deadline must not discard a turn.
  const startsLater = prev.used === 0 && reading.reset > prev.reset
  if (!startsLater && Math.abs(reading.reset - prev.reset) > DRIFT) {
    throw new SplitError('window_changed', 'Weekly reset changed before the previous week ended.')
  }
  if (reading.used < prev.used) {
    throw new SplitError('quota_regression', 'Weekly usage decreased before reset.')
  }
  const next = { ...prev, ...reading }
  allocate(prev, next, pending)
  next.external = next.used - next.A - next.B
  return next
}

// A key-facing view excludes the account identifiers and the other key.
export function quotaView({ week, pending }, slot) {
  if (!week) throw new SplitError('no_reading', 'No confirmed weekly reading yet.', 503, 5)
  return {
    key: slot,
    limit: (TOTAL - week.external) / (2 * UNIT),
    used: week[slot] / UNIT,
    remaining: available(week, slot),
    pending: pending?.slot === slot,
    unreflected_turns: week.unseen[slot],
    read_at: new Date(week.readAt).toISOString(),
    reset_at: new Date(week.reset).toISOString(),
  }
}
