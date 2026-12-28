import { test } from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as wait } from 'node:timers/promises'
import { account, close, email, fake, listen, week } from './fake.mjs'
import { Gateway } from '../lib/gateway.mjs'
import { createService } from '../lib/service.mjs'

const model = 'codex/gpt-test'
const payload = { model, input: 'hello' }

async function fixture(t) {
  const f = await fake(t)
  const gateway = new Gateway(f.addr, 'private-parent-key')
  const server = createService({ dir: f.dir, gateway, clock: f.clock })
  const url = 'http://' + await listen(server)
  t.after(() => close(server))
  const send = (key, path, body, headers = {}, signal) =>
    fetch(url + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        authorization: 'Bearer ' + (f.keys[key] || key),
        'content-type': 'application/json',
        ...headers,
      },
      body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
      signal,
    })
  const post = (key = 'A', body = payload, headers) => send(key, '/v1/responses', body, headers)
  return { f, send, post, server, url }
}

test('real HTTP: A and B each use half, a 429 makes no model call, new week unlocks both', async (t) => {
  const { f, post, send } = await fixture(t)
  f.add = 50
  const response = await post('A', payload, {
    'x-magpie-account': 'codex/other',
    'x-api-key': 'override',
    cookie: 'test=yes',
  })
  assert.equal(response.status, 200)
  assert.equal((await response.json()).output_text, 'hello')
  assert.equal(response.headers.has('x-magpie-account'), false)
  const { body, headers } = f.calls[0]
  assert.equal(body.model, model)
  assert.equal(headers.authorization, 'Bearer private-parent-key')
  assert.equal(headers['x-magpie-account'], account.pin)
  assert.equal(headers.cookie, undefined)
  assert.equal(headers['x-api-key'], undefined)
  const denied = await post('A')
  assert.equal(denied.status, 429)
  assert.match(denied.headers.get('retry-after'), /^[1-9]\d+$/)
  assert.equal((await denied.json()).error.code, 'weekly_quota_exhausted')
  assert.equal(f.calls.length, 1)
  assert.equal(
    (await send('B', '/v1/chat/completions', {
      model: 'gpt-test',
      messages: [{ role: 'user', content: 'hi' }],
    })).status,
    200,
  )
  assert.equal((await post('B')).status, 429)
  assert.equal(f.calls.length, 2)
  f.now = f.reset + 2000
  f.reset += week
  f.used = 0
  assert.equal((await post('A')).status, 200)
  assert.equal((await post('B')).status, 200)
  assert.equal(f.calls.length, 4)
})

test('auth, endpoint and model boundaries are enforced before sending a turn', async (t) => {
  const { f, post, send } = await fixture(t)
  assert.equal((await post('nope')).status, 401)
  assert.equal((await send('A', '/v1/magpie/accounts')).status, 404)
  assert.equal((await send('A', '/v1/responses?account=x', payload)).status, 404)
  assert.equal(
    (await send('A', '/v1/responses', payload, { origin: 'https://other.invalid' })).status,
    403,
  )
  assert.equal(f.requests.length, 0)
  const models = await send('A', '/v1/models')
  assert.equal(models.status, 200)
  assert.deepEqual((await models.json()).data.map((m) => m.id), account.models)
  for (
    const body of [
      '{',
      'null',
      '[]',
      {},
      { model: 42 },
      { model: 'other/model' },
      { model: 'codex/not-listed' },
      { model: 'auto:router' },
      { ...payload, provider: 'other' },
      { ...payload, previous_response_id: 'resp_x' },
      { ...payload, background: true },
      { ...payload, conversation: 'old' },
      { ...payload, stream: 'yes' },
      { ...payload, tools: [{ type: 'mcp', server_url: 'https://external.invalid' }] },
      { ...payload, tools: [{ type: 'image_generation' }] },
      { ...payload, model: 'codex/../bad' },
      { ...payload, Model: 'codex/gpt-test-mini' },
      { ...payload, magpie: { account: 'other' } },
    ]
  ) {
    const r = await post('A', body)
    assert.equal(r.status, 400, JSON.stringify(body))
  }
  assert.equal((await post('A', payload, { 'content-encoding': 'gzip' })).status, 415)
  assert.equal((await post('A', payload, { 'content-type': 'text/plain' })).status, 415)
  assert.equal(f.calls.length, 0)
  const r = await send('A', '/v1/responses/compact', {
    model: 'gpt-test',
    input: [],
    store: true,
    prompt_cache_key: 'user supplied',
  })
  assert.equal(r.status, 200)
  assert.equal(f.calls[0].body.store, false)
  assert.notEqual(f.calls[0].body.prompt_cache_key, 'user supplied')
  assert.equal(f.calls[0].body.model, model)
})

test('an error or redirect never forwards upstream account data to a caller', async (t) => {
  const { f, post } = await fixture(t)
  for (const [status, expected] of [[401, 502], [429, 429], [500, 502], [307, 502]]) {
    f.respond = (_, res) => {
      res.writeHead(status, {
        'content-type': 'application/json',
        location: '/hidden',
        'set-cookie': 'never=yes',
        'retry-after': '20',
      })
      res.end(JSON.stringify({ error: { message: email } }))
    }
    const response = await post()
    assert.equal(response.status, expected)
    assert.equal(response.headers.get('location'), null)
    assert.equal(response.headers.get('set-cookie'), null)
    assert.equal((await response.text()).includes(email), false)
  }
  assert.equal(f.calls.length, 4)
})

test('SSE is live, concurrent follow-up cannot overrun the same key', { timeout: 6000 }, async (t) => {
  const { f, post } = await fixture(t)
  f.add = 50
  let finish
  f.respond = (_, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
    res.write('data: first\n\n')
    finish = () => res.end('data: [DONE]\n\n')
  }
  const stream = await post('A', { ...payload, stream: true })
  assert.equal(stream.headers.get('x-accel-buffering'), 'no')
  const reader = stream.body.getReader()
  const first = await reader.read()
  assert.equal(new TextDecoder().decode(first.value), 'data: first\n\n')
  const next = post('A')
  await wait(25)
  assert.equal(f.calls.length, 1)
  finish()
  assert.match(new TextDecoder().decode((await reader.read()).value), /DONE/)
  assert.equal((await next).status, 429)
  assert.equal(f.calls.length, 1)
})

test('per-key status never includes the account, other key or plaintext secrets', async (t) => {
  const { f, send, post } = await fixture(t)
  f.used = 20
  f.add = 15
  const q = async (key) => {
    const r = await send(key, '/v1/quota')
    assert.equal(r.status, 200)
    const raw = await r.text()
    for (const secret of [email, f.keys.A, f.keys.B, 'private-parent-key', account.pin]) {
      assert.ok(!raw.includes(secret))
    }
    return JSON.parse(raw)
  }
  const initial = await q('B')
  assert.equal(initial.remaining, 40)
  assert.equal(initial.key, 'B')
  await post('A')
  f.now += 32000
  const me = await q('A')
  assert.equal(me.used, 15)
  assert.equal(me.limit, 40)
  assert.equal(me.remaining, 25)
  assert.equal(me.reset_at, new Date(f.reset).toISOString())
  assert.equal((await q('B')).remaining, 40)
  f.fail = true
  assert.equal((await send('B', '/v1/quota')).status, 503)
  assert.equal((await post('B')).status, 503)
  assert.equal(f.calls.length, 1)
})

test('disconnecting from SSE does not clear a pending charge', { timeout: 6000 }, async (t) => {
  const { f, send, post } = await fixture(t)
  f.add = 50
  const controller = new AbortController()
  let exit
  const closed = new Promise((r) => {
    exit = r
  })
  f.respond = (_, res) => {
    res.on('close', exit)
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write('data: half\n\n')
  }
  const s = await send('A', '/v1/responses', { ...payload, stream: true }, {}, controller.signal)
  const r = s.body.getReader()
  assert.ok((await r.read()).value)
  controller.abort()
  await r.cancel().catch(() => {})
  await closed
  assert.equal((await post('A')).status, 429)
  assert.equal(f.calls.length, 1)
})

test('the local read-only panel shows split limits, no identity or credentials, and never polls a vendor', async (t) => {
  const { f, send, url, post } = await fixture(t)
  f.used = 10
  const get = async () => {
    const r = await fetch(url + '/')
    assert.equal(r.status, 200)
    assert.match(r.headers.get('content-type'), /text\/html/)
    assert.equal(r.headers.get('cache-control'), 'no-store')
    assert.match(r.headers.get('content-security-policy'), /default-src 'none'/)
    const html = await r.text()
    assert.match(html, /<h1>ChatGPT pro split<\/h1>/)
    for (const secret of [email, f.keys.A, f.keys.B, account.pin, 'private-parent-key']) {
      assert.equal(html.includes(secret), false)
    }
    return html
  }
  assert.doesNotMatch(await get(), /node cli.mjs/)
  assert.match(await get(), /额度切分/)
  assert.equal(f.requests.length, 0)
  await send('A', '/v1/quota')
  const initial = await get()
  assert.match(initial, /Key A/)
  assert.match(initial, /Key B/)
  assert.match(initial, /45%/)
  await post('A')
  assert.match(await get(), /待结算/)
  f.now += 31000
  await send('A', '/v1/quota')
  const before = f.requests.length
  const next = await get()
  assert.match(next, /35%/)
  assert.match(next, /最近结算/)
  assert.equal(f.requests.length, before)
  assert.equal((await fetch(url + '/', { method: 'POST' })).status, 401)
  assert.equal((await fetch(url + '/', { headers: { origin: 'https://foo.invalid' } })).status, 403)
})

test('the actual Magpie account API lists bare ids: normalize and reject foreign routes', async (t) => {
  const { f, send, post } = await fixture(t)
  f.accounts = [{ ...account, models: ['gpt-test', 'other/else', 'codex/gpt-test', 'gpt-5.5'] }]
  assert.deepEqual((await (await send('A', '/v1/models')).json()).data.map((m) => m.id), [
    model,
    'codex/gpt-5.5',
  ])
  assert.equal((await post('A', { model: 'gpt-5.5', input: 'ok' })).status, 200)
  assert.equal(f.calls[0].body.model, 'codex/gpt-5.5')
})

test('a corrupted meter returns an explicit 503 even on the dashboard', async (t) => {
  const { f, url, post } = await fixture(t)
  const { DatabaseSync } = await import('node:sqlite')
  const { join } = await import('node:path')
  const db = new DatabaseSync(join(f.dir, 'ledger.sqlite'))
  try {
    db.prepare('UPDATE meter SET state=?').run('{}')
  } finally {
    db.close()
  }
  const r = await fetch(url + '/')
  assert.equal(r.status, 503)
  assert.equal((await r.json()).error.code, 'invalid_ledger')
  assert.equal((await post()).status, 503)
  assert.equal(f.requests.length, 0)
})

test('a mid-stream failed event keeps prior output, hides internal details, and settles as a failure', async (t) => {
  const { f, post, send } = await fixture(t)
  f.add = 0
  f.respond = (_, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write(
      'event: response.output_text.delta\r\ndata: {"type":"response.output_text.delta","delta":"hey"}\r\n\r\n',
    )
    res.write('event: response.failed\ndata: {"type":"response.failed","response":{"error":')
    res.end(JSON.stringify({ message: email }) + '}}\n\n')
  }
  const response = await post('A', { ...payload, stream: true })
  assert.equal(response.status, 200)
  const body = await response.text()
  assert.match(body, /hey/)
  assert.doesNotMatch(body, /example[.]invalid/)
  assert.match(body, /response[.]failed/)
  assert.match(body, /upstream_rejected/)
  const q = await (await send('A', '/v1/quota')).json()
  assert.equal(q.unreflected_turns, 0)
  assert.equal(f.calls.length, 1)
})

test('an HTTP 200 carrying a JSON error is not a successful, billable response', async (t) => {
  const { f, post, send } = await fixture(t)
  f.add = 0
  for (
    const raw of [
      JSON.stringify({ error: { message: email } }),
      JSON.stringify({ status: 'failed', details: email }),
      'broken JSON ' + email,
    ]
  ) {
    f.respond = (_, res) => {
      res.setHeader('Content-Type', 'application/json')
      res.end(raw)
    }
    const r = await post()
    assert.equal(r.status, 502)
    const message = await r.text()
    assert.ok(!message.includes(email))
    assert.equal(JSON.parse(message).error.code, 'upstream_rejected')
  }
  assert.equal((await (await send('A', '/v1/quota')).json()).unreflected_turns, 0)
})

test('chunked SSE preserves multibyte text, while accounting metadata stays local', async (t) => {
  const { f, post } = await fixture(t)
  const first = 'data: ' +
    JSON.stringify({ type: 'response.output_text.delta', delta: '你好，世界 🌗' }) + '\n\n'
  const done = 'data: [DONE]\n\n'
  f.respond = (_, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write('event: codex.rate_limits\ndata: {"used":11}\n\n')
    const bytes = Buffer.from(first)
    const cut = bytes.indexOf('好') + 1
    res.write(bytes.subarray(0, cut))
    setImmediate(() => {
      res.write(bytes.subarray(cut))
      res.write('data: {"type":"response.metadata","sensitive":true}\r\n\r\n')
      res.end(done)
    })
  }
  const r = await post('A', { ...payload, stream: true })
  assert.equal(await r.text(), first + done)
  assert.equal(f.calls.length, 1)
})
