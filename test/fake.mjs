import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { createHash, randomBytes } from 'node:crypto'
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
  plan: 'pro',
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

// Build an old-format fixture without retaining a v1 initialization
// command in the shipped plugin.
export function legacyLedger(dir, selector) {
  Ledger.init(dir, selector)
  const db = new DatabaseSync(join(dir, 'ledger.sqlite'))
  const keys = {}
  try {
    db.exec(`DROP TABLE bindings;
      CREATE TABLE keys(slot TEXT PRIMARY KEY CHECK(slot IN ('A','B')), digest TEXT UNIQUE) STRICT;
      PRAGMA user_version=1;`)
    for (const slot of ['A', 'B']) {
      keys[slot] = 'sk-ws-' + randomBytes(32).toString('base64url')
      const digest = createHash('sha256').update(keys[slot]).digest('hex')
      db.prepare('INSERT INTO keys VALUES (?,?)').run(slot, digest)
    }
  } finally {
    db.close()
  }
  return keys
}

export async function fake(t) {
  const dir = mkdtempSync(join(tmpdir(), 'mp-weekly-'))
  const keys = legacyLedger(dir)
  const env = {
    keys,
    dir,
    now: Date.now(),
    used: 0,
    refreshes: [],
    calls: [],
    requests: [],
    accounts: [{ ...account }],
    plan: 'pro',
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
    const caller = env.native?.find((k) => headers.authorization === 'Bearer ' + k.token && !k.off)
    if (caller && url === '/v1/magpie/me' && method === 'GET') {
      return json({
        name: caller.name, readOnly: !!caller.readOnly,
        models: (caller.models || account.models).map((id) => ({ id })),
      })
    }
    if (caller ? url.startsWith('/v1/magpie/') : headers.authorization !== 'Bearer private-parent-key') {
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
          plan: env.plan,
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
