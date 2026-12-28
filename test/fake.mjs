import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Ledger } from '../lib/ledger.mjs'

export const week = 604800000
export const email = 'meter+only@example.invalid'
export const account = {
  provider: 'codex',
  kind: 'account',
  user: email,
  id: 'pinned-id',
  pin: 'codex/pinned-id',
  on: true,
  models: ['codex/gpt-test', 'codex/gpt-test-mini'],
}

export async function listen(server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return '127.0.0.1:' + server.address().port
}

export async function close(server) {
  if (!server.listening) return
  const done = once(server, 'close')
  server.close()
  server.closeAllConnections?.()
  await done
}

export async function fake(t) {
  const dir = mkdtempSync(join(tmpdir(), 'mp-weekly-'))
  const keys = Ledger.init(dir)
  const env = {
    keys,
    dir,
    now: Date.now(),
    used: 0,
    refreshes: [],
    calls: [],
    requests: [],
    accounts: [account],
    stale: false,
    fail: false,
    add: 10,
    held: false,
    credits: false,
    gap: 30000,
  }
  env.clock = {
    now: () => env.now,
    wait: (ms) => {
      env.now += ms
    },
  }
  env.reset = env.now + week
  const server = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    const { url, method, headers } = req
    env.requests.push({ url, method, headers })
    const json = (obj) => {
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify(obj))
    }
    if (headers.authorization !== 'Bearer private-parent-key') {
      res.statusCode = 401
      return json({ error: 'parent auth failure' })
    }
    if (url === '/v1/magpie/accounts?provider=codex&models=1' && method === 'GET') {
      return json({ data: env.accounts })
    }
    if (
      (url === '/v1/magpie/quotas/refresh?provider=codex&user=' + encodeURIComponent(email) &&
        method === 'POST') ||
      (url === '/v1/magpie/quotas/cards' && method === 'GET')
    ) {
      if (env.fail) {
        res.statusCode = 500
        return json({ error: email })
      }
      if (method === 'POST' && (!env.read || env.now - env.read >= env.gap) && !env.stale) {
        env.read = env.now
        env.refreshes.push(env.now)
        env.card = {
          provider: 'codex',
          kind: 'subscription',
          user: email,
          readAt: new Date(env.now).toISOString(),
          windows: [{
            name: '7 days',
            used: env.used,
            credits: env.credits,
            resetsAt: new Date(env.reset).toISOString(),
          }],
          routing: [{ span: week * 1e6 }],
          held: env.held,
        }
      }
      return json({ data: env.card ? [env.card] : [] })
    }
    if (
      method === 'POST' &&
      ['/v1/responses', '/v1/responses/compact', '/v1/chat/completions'].includes(url)
    ) {
      env.calls.push({ headers, body: JSON.parse(raw), url })
      env.used = Math.min(100, env.used + env.add)
      res.setHeader('x-magpie-account', email)
      if (env.respond) return env.respond(req, res)
      return json({ id: 'ok', output_text: 'hello', usage: { input_tokens: 100, output_tokens: 5 } })
    }
    res.statusCode = 404
    json({ error: 'unknown' })
  })
  env.addr = await listen(server)
  env.server = server
  t.after(async () => {
    await close(server)
    rmSync(dir, { recursive: true, force: true })
  })
  return env
}
