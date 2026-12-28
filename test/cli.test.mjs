import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { email, fake } from './fake.mjs'

const cli = fileURLToPath(new URL('../cli.mjs', import.meta.url))

test('initialization, inspection, rotation, revocation, account selection, sync', async (t) => {
  const f = await fake(t)
  const base = mkdtempSync(join(tmpdir(), 'mp-cli-'))
  t.after(() => rmSync(base, { force: true, recursive: true }))
  const env = {
    ...process.env,
    HOME: base,
    XDG_CONFIG_HOME: join(base, 'conf'),
    MAGPIE_ADDR: f.addr,
    MAGPIE_KEY: 'private-parent-key',
    MAGPIE_LOCAL_KEY: '',
  }
  const run = async (...args) => {
    const { stdout } = await promisify(execFile)(process.execPath, [cli, ...args, '--json'], { env })
    return JSON.parse(stdout)
  }
  const accounts = await run('accounts')
  assert.equal(accounts[0].user, email)
  const init = await run('init', '--account', email)
  assert.equal(init.dir, join(base, 'conf', 'magpie', 'weekly-split'))
  assert.ok(init.A.startsWith('sk-ws-') && init.B.startsWith('sk-ws-'))
  await assert.rejects(run('init'), /already_initialized/)
  const status = await run('status')
  assert.ok(!JSON.stringify(status).includes('sk-ws-'))
  assert.equal(status.week, null)
  f.used = 24
  const first = await run('sync')
  assert.equal(first.A.remaining, 38)
  assert.equal(first.B.remaining, 38)
  assert.equal(f.calls.length, 0)
  const rotation = await run('rotate', 'A')
  assert.notEqual(rotation.A, init.A)
  assert.equal(rotation.B, undefined)
  await run('disable', 'B')
  const next = await run('status')
  assert.equal(next.enabled.B, false)
  assert.equal(next.A.remaining, 38)
  assert.equal((await run('history'))[0].total, 24_000_000)
  await assert.rejects(run('rotate', 'C'))
  await assert.rejects(run('init', '--accout', 'typo'))
  const alternate = await run('init', '--config-dir', join(base, 'data'))
  assert.equal(alternate.dir, join(base, 'data', 'weekly-split'))
  assert.equal(f.requests.length, 3)
})

test('an account selection can be corrected after init but never rebinds a metered week', async (t) => {
  const f = await fake(t)
  const env = {
    ...process.env,
    MAGPIE_ADDR: f.addr,
    MAGPIE_KEY: 'private-parent-key',
    MAGPIE_LOCAL_KEY: '',
  }
  const run = async (...args) =>
    JSON.parse(
      (await promisify(execFile)(process.execPath, [cli, ...args, '--config-dir', f.dir, '--json'], {
        env,
      })).stdout,
    )
  await run('init', '--account', 'typo@example.invalid')
  await assert.rejects(run('sync'), /account_unavailable/)
  await assert.rejects(run('select', 'codex/absent'), /account_unavailable/)
  assert.equal((await run('select', email)).pin, 'codex/pinned-id')
  f.used = 20
  assert.equal((await run('sync')).A.limit, 40)
  await assert.rejects(run('select', email), /account_bound/)
  assert.equal((await run('status')).A.limit, 40)
  assert.equal(f.calls.length, 0)
})
