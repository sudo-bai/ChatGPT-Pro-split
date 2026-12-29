import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { legacyLedger } from './fake.mjs'
import { Ledger } from '../lib/ledger.mjs'

function folder(t) {
  const root = mkdtempSync(join(tmpdir(), 'weekly-test-'))
  t.after(() => rmSync(root, { force: true, recursive: true }))
  return join(root, 'weekly-split')
}
test('legacy digests remain usable and replaceable until migration', (t) => {
  const dir = folder(t)
  assert.throws(() => new Ledger(dir), { code: 'not_initialized' })
  const keys = legacyLedger(dir, 'codex/one')
  assert.match(keys.A, /^sk-ws-[A-Za-z0-9_-]{43}$/)
  assert.notEqual(keys.A, keys.B)
  assert.throws(() => Ledger.init(dir, 'codex/new'), { code: 'already_initialized' })
  const ledger = new Ledger(dir)
  try {
    assert.equal(ledger.selector, 'codex/one')
    assert.equal(ledger.authenticate(keys.A), 'A')
    assert.equal(ledger.authenticate(keys.B), 'B')
    assert.throws(() => ledger.authenticate('sk-ws-' + 'x'.repeat(43)), { status: 401 })
    const replacement = ledger.rotate('A')
    assert.throws(() => ledger.authenticate(keys.A), { status: 401 })
    assert.equal(ledger.authenticate(replacement), 'A')
    assert.equal(ledger.authenticate(keys.B), 'B')
    ledger.disable('B')
    assert.throws(() => ledger.authenticate(keys.B), { status: 401 })
    assert.deepEqual(ledger.enabled(), { A: true, B: false })
    assert.throws(() => ledger.rotate('C'))
    assert.equal(statSync(dir).mode & 0o077, 0)
    for (const name of readdirSync(dir)) {
      const data = readFileSync(join(dir, name))
      for (const key of [keys.A, keys.B, replacement]) assert.equal(data.includes(key), false)
    }
  } finally {
    ledger.close()
  }
})

const account = { user: 'u@sample.invalid', pin: 'codex/u' }
const sample = (n, time) => ({ readAt: time, used: n * 1_000_000, reset: 604800000 })
test('pending ownership and independent stops survive process restart and key rotation', async (t) => {
  const dir = folder(t)
  const keys = legacyLedger(dir)
  let d = new Ledger(dir)
  await d.exclusive(() => {
    d.sync(account, sample(0, 1))
    d.begin(keys.A, 2)
  })
  d.close()
  d = new Ledger(dir)
  try {
    assert.equal(d.snapshot().pending.slot, 'A')
    const replacement = d.rotate('A')
    await d.exclusive(() => {
      assert.throws(() => d.begin(keys.B, 3), { code: 'pending_quota' })
      d.finish(10)
      assert.throws(() => d.sync(account, sample(30, 7)), { code: 'pending_quota' })
      assert.throws(() => d.sync({ ...account, pin: 'codex/o' }, sample(0, 11)), {
        code: 'account_changed',
      })
      d.sync(account, sample(50, 12))
      assert.throws(() => d.begin(replacement, 13), { code: 'weekly_quota_exhausted', status: 429 })
      d.begin(keys.B, 13)
      d.finish(15)
      d.sync(account, sample(82, 18))
    })
    assert.equal(d.snapshot().week.B, 32_000_000)
    assert.equal(d.snapshot().pending, null)
    assert.throws(() => d.begin(keys.B, 14))
    assert.deepEqual(d.history().slice(0, 2).map((x) => x.slot), ['B', 'A'])
  } finally {
    d.close()
  }
})

test('concurrent hosts cannot both acquire the upstream, even with independent connections', async (t) => {
  const dir = folder(t)
  Ledger.init(dir)
  const a = new Ledger(dir), b = new Ledger(dir)
  try {
    await a.exclusive(async () => {
      await assert.rejects(b.exclusive(() => assert.fail('second owner')), { code: 'busy' })
      await assert.rejects(a.exclusive(() => assert.fail('nested owner')), { code: 'busy' })
    })
    await assert.rejects(
      a.exclusive(() => {
        throw new Error('interrupted')
      }),
      /interrupted/,
    )
    assert.equal(await b.exclusive(() => 'ok'), 'ok')
  } finally {
    a.close()
    b.close()
  }
})

test('mixed tick attribution is persisted and labeled in the event log', async (t) => {
  const dir = folder(t)
  const keys = legacyLedger(dir)
  let d = new Ledger(dir)
  await d.exclusive(() => {
    d.sync(account, sample(0, 1))
    d.begin(keys.A, 2)
    d.finish(4, true)
    d.sync(account, sample(0, 5))
  })
  d.close()
  d = new Ledger(dir)
  try {
    await d.exclusive(() => {
      d.begin(keys.B, 7)
      d.finish(9, true)
      d.sync(account, sample(1, 10))
    })
    assert.equal(d.snapshot().week.A, 500000)
    assert.equal(d.snapshot().week.B, 500000)
    const [last] = d.history()
    assert.equal(last.slot, 'mixed')
    assert.equal(last.deltaA, 500000)
    assert.equal(last.deltaB, 500000)
  } finally {
    d.close()
  }
})

test('a malformed or inconsistent signed-in ledger cannot grant quota', async (t) => {
  const { DatabaseSync } = await import('node:sqlite')
  const dir = folder(t)
  const keys = legacyLedger(dir)
  const d = new Ledger(dir)
  const db = new DatabaseSync(join(dir, 'ledger.sqlite'))
  try {
    await d.exclusive(() => d.sync(account, sample(40, 1)))
    const snapshot = d.snapshot()
    const w = snapshot.week
    for (
      const invalid of [
        {},
        { ...snapshot, account: null },
        { ...snapshot, pending: { slot: 'C', after: 1 } },
        { ...snapshot, week: { ...w, A: -100 } },
        { ...snapshot, week: { ...w, used: 2 } },
        { ...snapshot, week: { ...w, reset: 0 } },
        { ...snapshot, week: { ...w, tick: 0 } },
        { ...snapshot, week: { ...w, unseen: { A: -1, B: 2 } } },
      ]
    ) {
      db.prepare('UPDATE meter SET state=?').run(JSON.stringify(invalid))
      await assert.rejects(d.exclusive(() => d.begin(keys.A, 2)), { code: 'invalid_ledger' })
    }
  } finally {
    db.close()
    d.close()
  }
})

test('a non-SQLite file is never replaced with a fresh budget', async (t) => {
  const { mkdirSync, writeFileSync } = await import('node:fs')
  const dir = folder(t)
  mkdirSync(dir)
  const file = join(dir, 'ledger.sqlite')
  writeFileSync(file, 'corrupt')
  assert.throws(() => new Ledger(dir))
  assert.throws(() => Ledger.init(dir))
  assert.equal(readFileSync(file, 'utf8'), 'corrupt')
})

test('SQLite files stay private and a redirected lock is rejected before opening it', async (t) => {
  if (process.platform === 'win32') return t.skip('POSIX file permissions')
  const { mkdirSync, chmodSync, symlinkSync, unlinkSync, existsSync } = await import('node:fs')
  const dir = folder(t)
  mkdirSync(dir)
  chmodSync(dir, 0o755)
  Ledger.init(dir)
  new Ledger(dir).close()
  for (const path of [dir, join(dir, 'ledger.sqlite'), join(dir, 'gate.sqlite')]) {
    assert.equal(statSync(path).mode & 0o077, 0, path)
  }
  const outside = join(dir, '..', 'outside')
  unlinkSync(join(dir, 'gate.sqlite'))
  symlinkSync(outside, join(dir, 'gate.sqlite'))
  assert.throws(() => new Ledger(dir), { code: 'unsafe_path' })
  assert.equal(existsSync(outside), false)
})

test('incomplete direct setup remains blocked after restart until both keys are configured', async (t) => {
  const dir = folder(t)
  Ledger.init(dir, account.pin)
  let ledger = new Ledger(dir)
  const pair = { A: 'a'.repeat(24), B: 'b'.repeat(24) }
  await ledger.exclusive(() => ledger.sync(account, sample(0, 1), { ...pair, previous: {}, direct: true }))
  ledger.close()
  ledger = new Ledger(dir)
  try {
    assert.throws(() => ledger.authenticate({ id: pair.A }), { code: 'direct_incomplete' })
    assert.throws(() => ledger.authenticate({ id: pair.B }), { code: 'direct_incomplete' })
    assert.equal(ledger.snapshot().direct, undefined)
  } finally { ledger.close() }
})
