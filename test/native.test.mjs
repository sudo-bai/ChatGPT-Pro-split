import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { account, close, fake, listen, week } from './fake.mjs'
import { Gateway } from '../lib/gateway.mjs'
import { createService } from '../lib/service.mjs'
import { parseKeys } from '../lib/native.mjs'
import { Ledger } from '../lib/ledger.mjs'

// Go's text/tabwriter pads each column to two spaces past the longest cell
// and counts Unicode code points, including those in names and masks.
function table(rows) {
  const cells = [['ID', 'NAME', 'STATE', 'GATEWAY KEY', 'LIMIT', 'MODELS', 'ACCOUNTS', 'ACCESS'], ...rows]
  const widths = cells[0].map((_, i) => Math.max(...cells.map((r) => [...r[i]].length)) + 2)
  return cells.map((r) => r.map((v, i) => i === 7 ? v : v + ' '.repeat(widths[i] - [...v].length)).join('')).join('\r\n')
}
const token = () => 'sk-magpie-key-' + randomBytes(24).toString('hex')
const makeKey = (name) => ({ name, id: randomBytes(12).toString('hex'), token: token() })
const row = (k, state = k.off ? 'disabled' : 'enabled', access = 'full') => {
  const mask = k.token.startsWith('sk-magpie-') ? 'sk-magpie-key-…' + k.token.slice(-6)
    : k.token.length < 12 ? '…' : '…' + k.token.slice(-4)
  return [k.id, k.name, state, mask, '-', k.noModels ? 'none' : 'all', 'all', access]
}
const payload = { model: 'gpt-test', input: 'hello' }

test('parse the native masked list without mistaking names, expired keys or collisions for active IDs', () => {
  const a = makeKey('开发  工作站 enabled')
  const b = makeKey(a.name)
  const valid = row(a)
  const keys = parseKeys(table([valid, row(b), row(makeKey('off'), 'disabled'),
    row(makeKey('issued'), 'until 01-01 01:01'), row(makeKey('read'), 'enabled', 'read-only'),
    row(makeKey('issuer'), 'enabled, issues keys'),
  ]))
  assert.deepEqual(keys, [a, b].map((k) => ({ id: k.id, name: k.name, suffix: k.token.slice(-6), custom: false })))
  assert.throws(() => parseKeys('bad header\n' + valid.join('  ')), { code: 'key_list_unavailable' })
  assert.deepEqual(parseKeys(table([valid, row({ ...b, token: a.token })])), [])
})

async function setup(t, { legacy = false } = {}) {
  const f = await fake(t)
  const dir = legacy ? f.dir : join(f.dir, 'native')
  const gateway = new Gateway(f.addr, 'private-parent-key')
  const proof = randomBytes(32).toString('hex')
  const [a, b, c] = f.native = [makeKey('Desk'), makeKey('Desk'), makeKey('Other')]
  const listKeys = async () => parseKeys(table(f.native.map((k) => row(k))))
  const server = createService({ dir, gateway, clock: f.clock, listKeys, panelToken: proof })
  const url = 'http://' + await listen(server)
  t.after(() => close(server))
  const panel = (action, data = {}, origin = 'null') => fetch(url + '/panel', {
    method: 'POST', headers: { origin, 'content-type': 'text/plain' },
    body: JSON.stringify({ action, proof, ...data }),
  })
  const pair = { A: a.id, B: b.id }
  const bind = (overrides) =>
    panel('bind', { ...pair, pin: account.pin, previous: legacy ? null : {}, ...overrides })
  const call = (key, path = '/v1/responses', body = payload) =>
    fetch(url + path, {
      method: body === null ? 'GET' : 'POST',
      headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' },
      body: body === null ? undefined : JSON.stringify(body),
    })
  return { f, a, b, c, gateway, panel, proof, pair, bind, call, url, dir }
}

test('setup requires the bridge capability, never writes on discovery or an invalid first read', async (t) => {
  const { f, a, b, url, dir, proof, panel, bind } = await setup(t)
  const page = await (await fetch(url)).text()
  for (const secret of [proof, a.id, b.id, a.token, account.user]) assert.ok(!page.includes(secret))
  assert.equal((await panel('catalog', {}, 'https://example.invalid')).status, 403)
  const denied = await panel('catalog', { proof: '0'.repeat(64) })
  assert.equal(denied.status, 403)
  assert.equal(denied.headers.has('access-control-allow-origin'), false)
  assert.equal(f.requests.length, 0)
  const catalog = await panel('catalog')
  assert.equal(catalog.headers.get('access-control-allow-origin'), 'null')
  const { keys, accounts, previous } = await catalog.json()
  assert.deepEqual(previous, {})
  assert.deepEqual(keys[0], { id: a.id, name: a.name, custom: false })
  assert.equal(accounts[0].pin, account.pin)
  assert.equal(f.refreshes.length, 0)
  assert.equal((await bind({ A: b.id })).status, 400)
  assert.equal((await bind({ A: 'missing' })).status, 400)
  f.fail = true
  assert.equal((await bind()).status, 503)
  assert.equal(existsSync(dir), false)
  assert.equal(f.calls.length, 0)
})

test('a custom gateway key can bind alongside a generated key and keeps usage on rotation', async (t) => {
  const { f, a, b, panel, bind, call, dir } = await setup(t)
  a.name = '本机  🐈 PC'
  a.token = randomBytes(16).toString('hex') + '+Z/!'
  const view = await (await panel('catalog')).json()
  assert.deepEqual(view.keys[0], { id: a.id, name: a.name, custom: true })
  assert.ok(!JSON.stringify(view).includes(a.token.slice(-4)))
  assert.equal((await bind()).status, 200)
  const old = a.token
  f.add = 50
  assert.equal((await call('unregistered' + a.token.slice(-4))).status, 401)
  assert.equal((await call(a.token)).status, 200)
  assert.equal(f.calls[0].headers.authorization, 'Bearer ' + a.token)
  assert.equal(readFileSync(join(dir, 'ledger.sqlite')).includes(a.token), false)
  a.token = randomBytes(128).toString('hex')
  assert.equal((await call(old)).status, 401)
  assert.equal((await call(a.token)).status, 429)
  a.token = token()
  assert.equal((await call(a.token)).status, 429)
  assert.equal((await (await call(b.token, '/v1/quota', null)).json()).remaining, 50)
  a.off = true
  assert.equal((await call(a.token, '/v1/models', null)).status, 401)
  assert.equal(f.calls.length, 1)
})

test('a short custom key is authenticated by Magpie and requires a unique name and mask', async (t) => {
  const { f, a, b, c, panel, bind, call } = await setup(t)
  a.token = randomBytes(4).toString('hex')
  b.token = randomBytes(5).toString('hex')
  const ids = async () => (await (await panel('catalog')).json()).keys.map((k) => k.id)
  // Same name, and Magpie hides all characters of both keys.
  assert.deepEqual(await ids(), [c.id])
  assert.equal((await bind()).status, 400)
  b.name = 'Laptop'
  assert.deepEqual(await ids(), [a.id, b.id, c.id])
  assert.equal((await bind()).status, 200)
  assert.equal((await call(a.token, '/v1/models', null)).status, 200)
  assert.equal((await call(b.token, '/v1/quota', null)).status, 200)
  a.off = true
  assert.equal((await call(a.token)).status, 401)
  a.off = false
  a.token = randomBytes(4).toString('hex') + 'X'
  a.models = [account.models[1]]
  assert.equal((await call(a.token)).status, 403)
  c.token = randomBytes(5).toString('hex') + 'X'
  c.name = a.name
  assert.equal((await call(c.token)).status, 401)
  assert.equal((await call(a.token)).status, 401)
  assert.equal(f.calls.length, 0)
})

test('custom masks allow punctuation and reject ambiguous, disabled and non-model rows', () => {
  const custom = (name) => ({ ...makeKey(name), token: randomBytes(10).toString('hex') + '!@~|' })
  const a = custom('Office  enabled  …aBcD')
  const b = custom('Laptop')
  const rows = [row(a), row(b), row(custom('off'), 'disabled'), row(custom('read'), 'enabled', 'read-only'),
    row(custom('issue'), 'enabled, issues keys'), row(custom('temp'), 'until 01-01 01:01'),
    row({ ...custom('no models'), noModels: true }), row(custom('browser'), 'enabled', 'browser')]
  assert.deepEqual(parseKeys(table(rows)).map((key) => key.id), [a.id, b.id])
  assert.deepEqual(parseKeys(table([...rows, row(custom(a.name))])).map((key) => key.id), [b.id])
  assert.deepEqual(parseKeys(table([...rows, row(custom(b.name), 'enabled, issues keys')])).map((key) => key.id), [a.id])
  assert.throws(() => parseKeys(table(rows).replace('STATE  ', 'STATE| ')), { code: 'key_list_unavailable' })
})

test('model calls keep the native bearer, rotate without resetting, and block A while B works', async (t) => {
  const { f, a, b, c, call, bind, dir } = await setup(t)
  f.used = 20
  assert.equal((await bind()).status, 200)
  assert.equal(f.calls.length, 0)
  const file = readFileSync(join(dir, 'ledger.sqlite'))
  for (const k of [a, b]) {
    assert.ok(file.includes(k.id))
    assert.ok(!file.includes(k.token))
  }
  assert.equal((await call(c.token)).status, 401)
  assert.equal((await call(f.keys.A)).status, 401)
  assert.equal((await call(token().slice(0, -6) + a.token.slice(-6))).status, 401)
  f.add = 40
  assert.equal((await call(a.token)).status, 200)
  assert.equal(f.calls[0].headers.authorization, 'Bearer ' + a.token)
  assert.equal(f.calls[0].headers['x-magpie-account'], account.pin)
  const old = a.token
  a.token = token()
  a.name = 'Renamed'
  assert.equal((await call(old)).status, 401)
  const exhausted = await call(a.token)
  assert.equal(exhausted.status, 429)
  assert.equal(exhausted.headers.get('x-should-retry'), 'false')
  assert.equal(f.calls.length, 1)
  b.off = true
  assert.equal((await call(b.token)).status, 401)
  b.off = false
  assert.equal((await (await call(b.token, '/v1/quota', null)).json()).remaining, 40)
  assert.equal((await call(b.token)).status, 200)
  assert.equal((await call(b.token)).status, 429)
  assert.equal(f.calls.length, 2)
  f.now = f.reset + 1
  f.reset += week
  f.used = 0
  assert.equal((await call(a.token)).status, 200)
  assert.equal((await call(b.token)).status, 200)
})

test('binding requires a confirmed Pro plan and rejects missing plan before creating a ledger', async (t) => {
  const { f, dir, bind, panel } = await setup(t)
  f.accounts[0].plan = 'plus'
  assert.equal((await bind()).status, 403)
  assert.equal(existsSync(dir), false)
  assert.equal(f.refreshes.length, 0)
  f.accounts[0].plan = 'pro'
  f.plan = 'plus'
  assert.equal((await bind()).status, 403)
  assert.equal(existsSync(dir), false)
  const response = await panel('catalog')
  assert.equal((await response.json()).accounts[0].plan, 'pro')
  f.now += 31000
  f.plan = undefined
  assert.equal((await (await bind()).json()).error.code, 'plan_unavailable')
  assert.equal(existsSync(dir), false)
  f.now += 31000
  f.accounts[0].plan = undefined
  f.plan = 'pro'
  assert.equal((await bind()).status, 200)
  assert.equal(f.calls.length, 0)
})

test('Pro 100 is selectable and can bind, resume and dispatch, Business cannot', async (t) => {
  const { f, a, bind, panel, call } = await setup(t)
  f.accounts[0].plan = f.plan = 'prolite'
  f.accounts.push({ ...account, plan: 'self_serve_business_prolite', id: 'biz', pin: 'codex/biz', user: 'biz@example.invalid' })
  const { accounts } = await (await panel('catalog')).json()
  assert.equal(accounts[0].proLabel, 'Pro 100')
  assert.equal(accounts[1].proLabel, undefined)
  assert.equal((await bind({ pin: 'codex/biz' })).status, 403)
  assert.equal(f.refreshes.length, 0)
  assert.equal((await bind()).status, 200)
  assert.equal((await panel('toggle', { enabled: false })).status, 200)
  f.now += 31000
  assert.equal((await panel('toggle', { enabled: true })).status, 200)
  assert.equal((await call(a.token)).status, 200)
  assert.equal(f.calls.length, 1)
})

test('pause rejects both bound keys and resume checks Pro before preserving the ledger', async (t) => {
  const { f, a, b, bind, panel, call, dir } = await setup(t)
  assert.equal((await bind()).status, 200)
  let result = await panel('toggle', { enabled: false })
  assert.equal(result.status, 200)
  assert.equal((await result.json()).enabled, false)
  assert.equal((await call(a.token)).status, 403)
  assert.equal((await call(b.token, '/v1/quota', null)).status, 403)
  assert.equal(existsSync(join(dir, 'ledger.sqlite')), true)
  f.plan = 'plus'
  result = await panel('toggle', { enabled: true })
  assert.equal(result.status, 403)
  assert.equal((await (await panel('catalog')).json()).enabled, false)
  f.plan = 'pro'
  f.now += 31000
  result = await panel('toggle', { enabled: true })
  assert.equal(result.status, 200)
  assert.equal((await call(b.token)).status, 200)
})

test('Magpie model visibility and permission changes while waiting restrict each dispatch', async (t) => {
  const { f, a, b, bind, call } = await setup(t)
  assert.equal((await bind()).status, 200)
  a.models = [account.models[1]]
  const list = await (await call(a.token, '/v1/models', null)).json()
  assert.deepEqual(list.data.map((m) => m.id), a.models)
  assert.equal((await call(a.token)).status, 403)
  a.readOnly = true
  assert.equal((await call(a.token)).status, 401)
  a.readOnly = false
  assert.equal((await call(b.token)).status, 200)
  const advance = f.clock.wait
  f.clock.wait = (ms) => {
    a.off = true
    advance(ms)
  }
  assert.equal((await call(a.token, '/v1/responses', { ...payload, model: a.models[0] })).status, 401)
  assert.equal(f.calls.length, 1)
})

test('migration is explicit, atomic and preserves spent quota, even after a later rebind', async (t) => {
  const { f, a, b, c, bind, call, panel, pair, dir } = await setup(t, { legacy: true })
  f.add = 50
  assert.equal((await call(f.keys.A)).status, 200)
  assert.equal((await bind()).status, 409)
  assert.equal((await panel('refresh')).status, 200)
  assert.equal((await bind({ previous: {} })).status, 409)
  assert.equal((await call(f.keys.A)).status, 429)
  assert.equal((await bind()).status, 200)
  assert.equal((await call(f.keys.B)).status, 401)
  assert.equal((await call(a.token)).status, 429)
  assert.equal((await bind({ previous: pair, A: b.id, B: a.id })).status, 400)
  assert.equal((await bind({ previous: pair, A: c.id })).status, 200)
  assert.equal((await bind({ previous: pair })).status, 409)
  assert.equal((await call(a.token)).status, 401)
  assert.equal((await call(c.token)).status, 429)
  const ledger = new Ledger(dir)
  try {
    assert.deepEqual(ledger.bindings(), { A: c.id, B: b.id })
    assert.equal(ledger.snapshot().week.A, 50_000_000)
    assert.ok(ledger.history().length >= 2)
  } finally {
    ledger.close()
  }
  assert.equal(f.calls.length, 1)
})

test('a downgrade on either Magpie surface blocks further dispatch without touching the native keys', async (t) => {
  const { f, a, b, bind, call, panel } = await setup(t)
  assert.equal((await bind()).status, 200)
  f.accounts[0].plan = 'free'
  assert.equal((await (await call(a.token)).json()).error.code, 'pro_required')
  assert.equal(f.refreshes.length, 1)
  f.accounts[0].plan = 'pro'
  f.plan = 'business'
  f.now += 31000
  assert.equal((await call(b.token, '/v1/models', null)).status, 403)
  assert.equal((await call(a.token)).status, 403)
  f.plan = undefined
  f.now += 31000
  assert.equal((await (await call(b.token)).json()).error.code, 'plan_unavailable')
  assert.equal((await panel('refresh')).status, 503)
  assert.equal(f.calls.length, 0)
})

test('pausing during a stream keeps its charge, refuses waiting work and survives rebinding', async (t) => {
  const { f, a, b, c, panel, bind, call, pair, dir } = await setup(t)
  assert.equal((await bind()).status, 200)
  let finish
  f.respond = (_, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write('data: first\n\n')
    finish = () => res.end('data: [DONE]\n\n')
  }
  const stream = await call(a.token, '/v1/responses', { ...payload, stream: true })
  const waiting = call(b.token)
  try {
    assert.equal((await panel('toggle', { enabled: false })).status, 200)
  } finally {
    finish()
  }
  assert.match(await stream.text(), /DONE/)
  assert.equal((await (await waiting).json()).error.code, 'split_disabled')
  assert.equal((await panel('refresh')).status, 200)
  assert.equal((await bind({ previous: pair, A: c.id })).status, 200)
  const reopened = new Ledger(dir)
  try {
    assert.equal(reopened.splitEnabled, false)
    assert.equal(reopened.snapshot().week.A, 10_000_000)
  } finally {
    reopened.close()
  }
  const before = f.requests.length
  assert.equal((await call(c.token)).status, 403)
  assert.equal(f.requests.length, before)
  assert.equal((await panel('toggle', { enabled: true })).status, 200)
  assert.equal((await (await call(c.token, '/v1/quota', null)).json()).remaining, 40)
  assert.equal(f.calls.length, 1)
})

test('invalid toggle commands and cached readings cannot reopen a paused ledger', async (t) => {
  const { f, a, bind, panel, call } = await setup(t)
  assert.equal((await panel('toggle', { enabled: true })).status, 409)
  assert.equal((await bind()).status, 200)
  assert.equal((await panel('toggle', { enabled: false })).status, 200)
  assert.equal((await panel('toggle', { enabled: true, proof: '' })).status, 403)
  assert.equal((await panel('toggle', { enabled: 'true' })).status, 400)
  f.stale = true
  assert.equal((await (await panel('toggle', { enabled: true })).json()).error.code, 'stale_quota')
  assert.equal((await call(a.token)).status, 403)
  assert.equal(f.calls.length, 0)
})
