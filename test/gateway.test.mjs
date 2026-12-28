import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Gateway } from '../lib/gateway.mjs'
import { account, email, fake } from './fake.mjs'

test('gateway reads the pinned Magpie account and refreshes only that card', async (t) => {
  const f = await fake(t)
  const gateway = new Gateway(f.addr, 'private-parent-key')
  assert.deepEqual(await gateway.account(''), account)
  f.used = 33
  assert.equal((await gateway.read(email, f.clock.now)).used, 33_000_000)
  assert.equal(f.refreshes.length, 1)
  assert.equal(f.requests.length, 2)
  f.fail = true
  await assert.rejects(gateway.read(email, f.clock.now), { code: 'gateway_unavailable' })
})
test('never sends parent credentials to a remote host or follows a redirect', async (t) => {
  for (
    const url of [
      'elsewhere.invalid:1234',
      '127.0.0.1@fake.invalid:234',
      '127.0.0.1:0',
      '127.0.0.1:12/path',
      'http://localhost:9911',
    ]
  ) {
    assert.throws(() => new Gateway(url, 'secret'), /loopback/)
  }
  const f = await fake(t)
  const g = new Gateway(f.addr, 'private-parent-key')
  f.respond = (_req, res) => {
    res.writeHead(307, { location: '/v1/magpie/accounts?provider=codex&models=1' })
    res.end()
  }
  const response = await g.post(
    '/v1/responses',
    account.pin,
    { model: 'codex/gpt-test', input: 'ok' },
    AbortSignal.timeout(2000),
  )
  assert.equal(response.statusCode, 307)
  response.resume()
  assert.equal(f.calls[0].headers['x-magpie-account'], account.pin)
  assert.equal(f.requests.length, 1)
})
