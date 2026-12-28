import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { legacyLedger } from './fake.mjs'
import { Ledger } from '../lib/ledger.mjs'

const cli = fileURLToPath(new URL('../cli.mjs', import.meta.url))
function fixture(t) {
  const base = mkdtempSync(join(tmpdir(), 'mp-cli-'))
  t.after(() => rmSync(base, { force: true, recursive: true }))
  const dir = join(base, 'weekly-split')
  const run = async (...args) =>
    JSON.parse((await promisify(execFile)(process.execPath,
      [cli, ...args, '--config-dir', base, '--json'])).stdout)
  return { dir, run }
}

test('no CLI key issuance or manual sync for new installations', async (t) => {
  const { dir, run } = fixture(t)
  for (const cmd of ['init', 'sync', 'accounts']) await assert.rejects(run(cmd), /Magpie/)
  assert.equal(existsSync(dir), false)
  Ledger.init(dir)
  await assert.rejects(run('rotate', 'A'), /native_keys/)
  await assert.rejects(run('disable', 'B'), /native_keys/)
  assert.deepEqual(await run('history'), [])
  assert.equal((await run('status')).week, null)
})

test('old keys remain manageable before migration', async (t) => {
  const { dir, run } = fixture(t)
  const keys = legacyLedger(dir)
  assert.notEqual((await run('rotate', 'A')).A, keys.A)
  await run('disable', 'B')
  const status = await run('status')
  assert.deepEqual(status.enabled, { A: true, B: false })
  assert.ok(!JSON.stringify(status).includes('sk-ws-'))
})
