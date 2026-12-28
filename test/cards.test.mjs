import { test } from 'node:test'
import assert from 'node:assert/strict'
import { findAccount, parseCard } from '../lib/cards.mjs'

const now = Date.UTC(2026, 11, 28, 8)
const stamp = (ms) => new Date(ms).toISOString()
const week = 604_800_000
const email = 'a+b@example.invalid'
const account = {
  provider: 'codex',
  kind: 'account',
  user: email,
  on: true,
  id: 'stable',
  pin: 'codex/stable',
  models: ['codex/gpt-test'],
}
const w = { name: '7 days', used: 19.45, resetsAt: stamp(now + week) }
const card = {
  provider: 'codex',
  kind: 'subscription',
  user: email,
  plan: 'pro',
  readAt: stamp(now),
  windows: [w],
  routing: [{ span: week * 1e6 }],
}
const parse = (overrides = {}) => parseCard([{ ...card, ...overrides }], email, now)
test('Magpie single primary week, without a secondary window, is enough', () => {
  assert.deepEqual(parse(), { plan: 'pro', used: 19_450_000, reset: now + week, readAt: now })
  assert.deepEqual(parse({ windows: [{ ...w, credits: true }] }), parse())
  assert.deepEqual(
    parse({
      windows: [{ name: '5 hours', used: 100 }, w],
      routing: [{ span: 18e12 }, { span: week * 1e6 }],
    }),
    parse(),
  )
  assert.deepEqual(parse({ routing: undefined }), parse())
  assert.deepEqual(parse({ windows: [{ ...w, name: 'Week' }] }), parse())
})
test('ties a real active Codex account ID to its unique quota card', () => {
  assert.equal(findAccount([account], '').pin, 'codex/stable')
  const other = { ...account, user: 'b@example.invalid', id: 'x', pin: 'codex/x' }
  assert.equal(findAccount([other, account], email.toUpperCase()).pin, 'codex/stable')
  assert.equal(findAccount([other, account], 'codex/x').user, other.user)
  assert.throws(() => findAccount([account, other], ''))
  assert.throws(() => findAccount([{ ...account, on: false }], 'codex/stable'))
  assert.throws(() => findAccount([account, { ...other, user: email }], 'codex/x'))
  assert.throws(() => findAccount([other], 'codex/stable'))
})

test('never assumes zero from absent, old, failed, expired or ambiguous readings', () => {
  for (
    const invalid of [
      { windows: [] },
      { windows: [w, w] },
      { windows: null },
      { user: 'wrong' },
      { from: 'peer' },
      { kind: 'plan' },
      { off: true },
      { asOf: stamp(now - 100000) },
      { error: 'held' },
      { readError: 'timeout' },
      { readDeferred: true },
      { readAt: undefined },
      { readAt: stamp(now - 120000) },
      { readAt: stamp(now + 60000) },
      { routing: [{ span: 18e12 }] },
      { routing: [{ span: week * 1e6, model: 'special' }] },
      ...[
        { used: null },
        { used: undefined },
        { used: -1 },
        { used: 101 },
        { used: '50' },
        { used: NaN },
        { text: true },
        { lane: 'image' },
        { aside: true },
        { unlimited: true },
        { resetsAt: undefined },
        { resetsAt: stamp(now) },
        { resetsAt: stamp(now + 2 * week) },
        { notReadSince: stamp(now - 300) },
      ].map((row) => ({ windows: [{ ...w, ...row }] })),
    ]
  ) assert.throws(() => parse(invalid), { name: 'Error', status: 503 }, JSON.stringify(invalid))
  assert.throws(() => parseCard([card, card], email, now))
  assert.throws(() => parse({ held: true }), { code: 'account_held' })
  assert.equal(parse({ held: true, windows: [{ ...w, used: 100, credits: true }] }).used, 100_000_000)
})

test('only an account-wide weekly window counts, even alongside an image pool', () => {
  assert.deepEqual(parse({ windows: [w, { ...w, lane: 'image' }] }), parse())
  assert.deepEqual(parse({ windows: [{ ...w, resetsAt: undefined, resetSecs: 604800 }] }), parse())
})

test('only a confirmed Pro plan can bind, unknown and other tiers fail closed', () => {
  assert.deepEqual(parse({ plan: 'PRO' }), parse())
  for (const plan of ['plus', 'free', 'team', 'business', 'self_serve_business_prolite', 'edu_pro', 'pro_trial', 'unknown']) {
    assert.throws(() => parse({ plan }), { code: 'pro_required', status: 403 }, plan)
  }
  assert.throws(() => parse({ plan: '' }), { code: 'plan_unavailable' })
  assert.throws(() => parse({ plan: undefined }), { code: 'plan_unavailable' })
})

test('Magpie reports personal Pro 100 as prolite and Pro 500 as promax', () => {
  for (const plan of ['prolite', 'promax']) {
    assert.deepEqual(parse({ plan: ' ' + plan.toUpperCase() + ' ' }), { ...parse(), plan })
  }
})

test('headless Magpie has a fresh dated snapshot even immediately after a successful refresh', () => {
  assert.deepEqual(parse({ asOf: stamp(now) }), parse())
  assert.deepEqual(parse({ asOf: stamp(now + 1) }), parse())
  assert.throws(() => parse({ asOf: stamp(now), readError: 'offline' }))
  assert.throws(() => parse({ asOf: stamp(now), readAt: stamp(now - 40000) }))
  assert.throws(() => parse({ asOf: 'bad date' }))
  assert.throws(() => parse({ readAt: stamp(now - 40000) }))
})

test('model-specific, group, and wallet windows cannot stand in for the shared account week', () => {
  for (const rule of [{ models: ['gpt-test'] }, { notModels: ['gpt-test'] }]) {
    assert.throws(() => parse({ routing: [{ span: week * 1e6, ...rule }] }), { code: 'no_week' })
  }
  for (
    const extra of [{ group: true }, { balance: 100 }, { balance: 0 }, { pool: 'other' }, {
      family: 'other',
    }]
  ) {
    assert.throws(() => parse({ windows: [{ ...w, ...extra }] }), { code: 'no_week' })
  }
})
