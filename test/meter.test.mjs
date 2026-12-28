import { test } from 'node:test'
import assert from 'node:assert/strict'
import { available, reconcile } from '../lib/meter.mjs'

const start = Date.UTC(2026, 11, 22)
const week = 604_800_000
const reset = start + week
const sample = (pct, seconds = 0, end = reset) => ({
  used: Math.round(pct * 1_000_000),
  readAt: start + seconds * 1000,
  reset: end,
})
const call = (slot, end) => ({ slot, after: start + end * 1000 })
test('A and B stop independently at 50 even when they alternate', () => {
  let state = reconcile(null, sample(0))
  for (const [slot, total, t] of [['A', 18.125, 1], ['B', 30, 2], ['A', 61.875, 3]]) {
    state = reconcile(state, sample(total, t), call(slot, t))
  }
  assert.equal(available(state, 'A'), 0)
  assert.equal(available(state, 'B'), 38.125)
  state = reconcile(state, sample(100, 4), call('B', 4))
  assert.equal(available(state, 'B'), 0)
})

test('prior and idle usage are shown separately, and split the balance fairly', () => {
  let s = reconcile(null, sample(20))
  assert.equal(available(s, 'A'), 40)
  s = reconcile(s, sample(35, 1), call('A', 1))
  s = reconcile(s, sample(45, 2))
  assert.equal(s.external, 30_000_000)
  assert.equal(available(s, 'A'), 20)
  assert.equal(available(s, 'B'), 35)
  s = reconcile(s, sample(78, 3), call('A', 3))
  assert.equal(available(s, 'A'), 0)
  assert.equal(available(s, 'B'), 22)
})

test('only a new upstream reading after the old reset releases a spent key', () => {
  const used = reconcile(reconcile(null, sample(0)), sample(50, 1), call('A', 1))
  const drift = reconcile(used, sample(50, 2, reset + 1000))
  assert.equal(available(drift, 'A'), 0)
  assert.throws(() => reconcile(used, sample(0, 5, reset + week)), { code: 'window_changed' })
  assert.throws(() => reconcile(used, sample(20, 3)), { code: 'quota_regression' })
  const fresh = reconcile(used, sample(4, 604801, reset + week))
  assert.equal(available(fresh, 'A'), 48)
  assert.equal(fresh.A, 0)
  assert.equal(fresh.external, 4_000_000)
})

test('pre-completion or out of order readings never settle a request', () => {
  const prev = reconcile(null, sample(8, 2))
  assert.throws(() => reconcile(prev, sample(8, 3), call('B', 4)), { code: 'pending_quota' })
  assert.throws(() => reconcile(prev, sample(12, 1)), { code: 'stale_quota' })
  const s = reconcile(prev, sample(8, 5), call('B', 4))
  assert.equal(s.B, 0)
})

test('a rounded one-point tick is shared among successful turns since the prior change', () => {
  let state = reconcile(null, sample(0))
  for (let t = 1; t <= 200; t++) {
    state = reconcile(state, sample(Math.floor(t / 2), t), call(t % 2 ? 'A' : 'B', t))
    assert.equal(state.A + state.B + state.external, state.used)
    if (t === 100) assert.equal(available(state, 'B'), 25)
  }
  assert.equal(state.A, 50_000_000)
  assert.equal(state.B, 50_000_000)
})

test('ambiguous attribution never reallocates an entire large jump or idle usage', () => {
  let s = reconcile(null, sample(10))
  s = reconcile(s, sample(10, 1), call('A', 1))
  s = reconcile(s, sample(30, 2), call('B', 2))
  assert.equal(s.B, 20_000_000)
  s = reconcile(s, sample(30, 3), { ...call('A', 3), success: false })
  s = reconcile(s, sample(31, 4), call('B', 4))
  assert.equal(s.B, 21_000_000)
  s = reconcile(s, sample(31, 5), call('B', 5))
  s = reconcile(s, sample(32, 6))
  assert.equal(s.external, 11_000_000)
  s = reconcile(s, sample(33, 7), call('A', 7))
  assert.equal(s.A, 1_000_000)
})

test('a small shift beyond the expected reset is not another seven-day window', () => {
  const spent = reconcile(reconcile(null, sample(0)), sample(50, 1), call('A', 1))
  const delayed = reconcile(spent, sample(50, 604801, reset + 5000))
  assert.equal(available(delayed, 'A'), 0)
  assert.equal(available(delayed, 'B'), 50)
  assert.throws(() => reconcile(spent, sample(0, 604801, reset + 5000)), { code: 'quota_regression' })
})

test('a zero-use account can start its clock later, without losing the first turn', () => {
  const idle = reconcile(null, sample(0))
  const moved = reconcile(idle, sample(0, 1800, reset + 1800000))
  const used = reconcile(moved, sample(50, 7200, reset + 7190000), call('A', 7200))
  assert.equal(used.A, 50_000_000)
  assert.equal(available(used, 'A'), 0)
  assert.throws(() => reconcile(used, sample(50, 10800, reset + 10800000)), { code: 'window_changed' })
})

test('if settlement spans a weekly reset, do not transfer the old debt or grant an extra budget', () => {
  const half = reconcile(reconcile(null, sample(0)), sample(50, 1), call('A', 1))
  const pending = { slot: 'B', started: reset - 1000, after: reset + 3000, success: true }
  assert.throws(() => reconcile(half, sample(3, 604801, reset + week), pending), {
    code: 'pending_quota',
  })
  const newWeek = reconcile(half, sample(4, 604804, reset + week), pending)
  assert.equal(newWeek.A, 0)
  assert.equal(newWeek.B, 0)
  assert.equal(newWeek.external, 4_000_000)
  assert.equal(available(newWeek, 'A'), 48)
  assert.equal(available(newWeek, 'B'), 48)
})

test('total usage is conserved and an exhausted key stays stopped during varied charge sequences', () => {
  let seed = 523
  const random = () => {
    seed = (1664525 * seed + 1013904223) >>> 0
    return seed / 4294967296
  }
  for (let trial = 0; trial < 100; trial++) {
    let state = reconcile(null, sample(Math.floor(random() * 25)))
    for (let i = 1; i <= 250; i++) {
      const before = [available(state, 'A'), available(state, 'B')]
      const slot = random() < 0.5 ? 'A' : 'B'
      const req = available(state, slot) > 0 && random() >= .1 ? call(slot, i) : null
      const delta = random() < .3 ? 0 : Math.floor(random() * 8) * 250000
      const value = Math.min(100_000_000, state.used + delta)
      state = reconcile(state, sample(value / 1_000_000, i), req)
      assert.equal(state.A + state.B + state.external, value)
      const a = available(state, 'A'), b = available(state, 'B')
      assert.ok(a >= 0 && b >= 0 && a <= before[0] && b <= before[1])
      assert.ok(Math.round((a + b) * 1_000_000) <= 100_000_000 - value)
      if (value === 100_000_000) break
    }
  }
})
