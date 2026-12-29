import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { initialize, authorize, dispatch } from '../lib/runtime.mjs'

function host() {
  const state = { direct: true }
  const keys = { A: 'first', B: 'second' }
  const calls = []
  const meter = {
    ledger: { snapshot: () => state, bindings: () => keys },
    async run(identity, signal, send, validate) {
      const account = { pin: 'codex/private', models: ['example'] }
      validate(account)
      return send(account)
    },
  }
  initialize({
    async post(path, pin, body) {
      calls.push({ path, pin, body })
      return Object.assign(Readable.from([Buffer.from('data: {"type":"codex.rate_limits"}\n\ndata: {"type":"response.completed"}\n\n')]),
        { headers: { 'content-type': 'text/event-stream' }, statusCode: 200 })
    },
  }, () => meter)
  const issue = (id = 'first', slot = 'a') => authorize({ prompt_cache_key: 'shared', input: 'hello' },
    { path: '/v1/responses', key: { id }, model: 'chatgpt-pro-' + slot + '/example' })
  return { calls, issue, keys, state }
}
const fetchTurn = (ticket, slot = 'A', model = 'example') =>
  dispatch(slot, { body: JSON.stringify({ ...ticket, model }) })

test('only a bound authenticated hook can issue a one-use ticket for that provider and model', async () => {
  const { calls, issue, keys, state } = host()
  assert.equal(issue('unknown'), undefined)
  assert.equal(issue('second'), undefined)
  assert.equal((await fetchTurn({ prompt_cache_key: 'fake' })).status, 403)
  assert.equal((await fetchTurn(issue(), 'B')).status, 403)
  assert.equal((await fetchTurn(issue(), 'A', 'other')).status, 403)
  const revoked = issue()
  keys.A = 'replacement'
  assert.equal((await fetchTurn(revoked)).status, 403)
  state.direct = false
  assert.equal(issue('replacement'), undefined)
  assert.equal(calls.length, 0)
})

test('tickets are consumed before forwarding and cache identities are isolated', async () => {
  const { calls, issue } = host()
  const ticket = issue()
  const result = await fetchTurn(ticket)
  assert.equal(result.status, 200)
  assert.equal(await result.text(), 'data: {"type":"response.completed"}\n\n')
  assert.equal((await fetchTurn(ticket)).status, 403)
  const second = await fetchTurn(issue('second', 'b'), 'B')
  assert.equal(second.status, 200)
  await second.text()
  assert.equal(calls.length, 2)
  assert.notEqual(calls[0].body.prompt_cache_key, calls[1].body.prompt_cache_key)
  for (const { pin, body } of calls) {
    assert.equal(pin, 'codex/private')
    assert.equal(body.store, false)
    assert.equal(body.model, 'codex/example')
    assert.match(body.prompt_cache_key, /^[0-9a-f]{64}$/)
  }
})
