import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Ledger } from '../lib/ledger.mjs'
import { Gateway } from '../lib/gateway.mjs'
import { Coordinator } from '../lib/coord.mjs'
import { fake, week } from './fake.mjs'

async function run(t) {
  const f = await fake(t)
  const d = new Ledger(f.dir)
  const g = new Gateway(f.addr, 'private-parent-key')
  const c = new Coordinator(d, g, f.clock)
  const post = (a, token = f.keys[a]) =>
    c.run(token, new AbortController().signal, async (account) => {
      const r = await g.post('/v1/responses', account.pin, { input: a }, AbortSignal.timeout(2000))
      for await (const _ of r) { /* drain reply */ }
      return a
    })
  t.after(() => {
    c.stop()
    d.close()
  })
  return { f, d, g, c, post }
}

test('cached preflight cannot shift the previous charge to the next key', async (t) => {
  const { f, d, c, post } = await run(t)
  f.add = 50
  assert.equal(await post('A'), 'A')
  assert.equal(d.snapshot().pending.slot, 'A')
  await assert.rejects(post('A'), { status: 429 })
  assert.equal(d.snapshot().week.A, 50_000_000)
  assert.equal(f.calls.length, 1)
  assert.equal(f.refreshes.length, 2)
  assert.equal(await post('B'), 'B')
  f.credits = true
  await assert.rejects(post('B'), { status: 429 })
  assert.equal(f.calls.length, 2)
  assert.equal(d.snapshot().week.B, 50_000_000)
  f.now = f.reset + 100
  f.reset += week
  f.used = 0
  await post('B')
  assert.equal(d.snapshot().week.B, 0)
  f.now += 32000
  await c.update()
  assert.equal(d.snapshot().week.B, 50_000_000)
})

test('failed or frozen readings preserve the owner until a new observation', async (t) => {
  const { f, d, post } = await run(t)
  await post('A')
  f.stale = true
  await assert.rejects(post('B'), { status: 503 })
  assert.equal(f.calls.length, 1)
  assert.equal(d.snapshot().pending.slot, 'A')
  f.stale = false
  f.fail = true
  await assert.rejects(post('B'), { code: 'gateway_unavailable' })
  assert.equal(f.calls.length, 1)
  f.fail = false
  await post('B')
  assert.equal(d.snapshot().week.A, 10_000_000)
  assert.equal(d.snapshot().pending.slot, 'B')
})

test('one waiting turn per key, FIFO, canceled requests never reach the account', async (t) => {
  const { c, f, post } = await run(t)
  let release, entered
  const pending = new Promise((r) => {
    release = r
  })
  const started = new Promise((r) => {
    entered = r
  })
  const a = c.run(f.keys.A, new AbortController().signal, async () => {
    f.used += 50
    entered()
    await pending
  })
  await started
  const b = post('B')
  const aborted = new AbortController()
  const canceled = c.run(f.keys.A, aborted.signal, () => assert.fail('forwarded canceled call'))
  aborted.abort()
  await assert.rejects(post('B'), { code: 'busy' })
  release()
  await a
  assert.equal(await b, 'B')
  await assert.rejects(canceled, { name: 'AbortError' })
  assert.equal(f.calls.length, 1)
})

test('rotation while queued revokes the waiting token', async (t) => {
  const { d, f, post } = await run(t)
  const done = post('A')
  const waiting = post('B')
  d.rotate('B')
  await done
  await assert.rejects(waiting, { status: 401 })
  assert.equal(f.calls.length, 1)
})

test('a crashed process leaves a pending call and the next host reconciles before dispatch', async (t) => {
  const { d, c, f, post } = await run(t)
  await c.update()
  await d.exclusive(() => d.begin(f.keys.A, f.now))
  f.used = 50
  await assert.rejects(post('A'), { status: 429 })
  assert.equal(f.calls.length, 0)
  assert.equal(d.snapshot().week.A, 50_000_000)
})

test('the final response is reconciled autonomously and an exhausted key works offline as a denial', async (t) => {
  const { d, f, post } = await run(t)
  f.add = 50
  let timer
  f.clock.schedule = (cb, ms) => {
    timer = async () => {
      f.now += ms
      await cb()
    }
  }
  await post('A')
  assert.equal(typeof timer, 'function')
  await timer()
  assert.equal(d.snapshot().pending, null)
  assert.equal(d.snapshot().week.A, 50_000_000)
  const count = f.requests.length
  f.fail = true
  await assert.rejects(post('A'), { status: 429 })
  assert.equal(f.requests.length, count)
})

test('a signal lost during a transfer preserves a conservative pending owner', async (t) => {
  const { c, d, f } = await run(t)
  const abort = new AbortController()
  await assert.rejects(
    c.run(f.keys.A, abort.signal, () => {
      f.now += 40000
      abort.abort()
      throw new Error('interrupted')
    }),
    /interrupted/,
  )
  assert.ok(d.snapshot().pending.after >= f.now + 30000)
})

test('a refresh during a request cannot force the next client to retry its turn', async (t) => {
  const { f, d, g, c, post } = await run(t)
  await c.run(f.keys.A, new AbortController().signal, async (account) => {
    f.now += 35000
    await g.read(account.user, f.clock.now)
    f.now += 2000
    f.used = 50
  })
  assert.equal(await post('B'), 'B')
  assert.equal(d.snapshot().week.A, 50_000_000)
  assert.equal(f.calls.length, 1)
  assert.equal(f.refreshes.length, 3)
})
