import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { readFileSync, renameSync } from 'node:fs'
import { close, email, fake, listen } from './fake.mjs'

test('the GitHub plugin manifest identifies a page and ships both entries and its icon', () => {
  const root = new URL('../', import.meta.url)
  const pkg = JSON.parse(readFileSync(new URL('package.json', root)))
  assert.ok(pkg.keywords.includes('magpie-page'))
  const { name, page, icon, summary, options } = pkg.magpie
  assert.equal(pkg.name, 'chatgpt-pro-split')
  assert.equal(pkg.description, 'chatgpt订阅额度切分')
  assert.equal(summary.zh, pkg.description)
  assert.equal(name, 'ChatGPT pro split')
  assert.equal(page.title, name)
  for (const title of Object.values(page.titles || {})) assert.equal(title, name)
  assert.ok(name && Buffer.byteLength(name) <= 80)
  for (const lang of ['zh', 'zh-TW', 'en']) {
    assert.ok(summary[lang] && Buffer.byteLength(summary[lang]) <= 300)
  }
  assert.equal(options[page.service.option], page.service.port)
  for (const file of [pkg.main, page.file, 'cli.mjs']) {
    assert.ok(readFileSync(new URL(file, root)).length > 0)
  }
  assert.equal(dirname(page.icon), dirname(page.file))
  const svg = readFileSync(new URL(page.icon, root))
  assert.equal(icon, 'data:image/svg+xml;base64,' + svg.toString('base64'))
})

test('Magpie plugin entry uses host port, local key and config directory', async (t) => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url)))
  assert.equal(pkg.magpie.page.service.port, 3489)
  const f = await fake(t)
  const scratch = createServer()
  const addr = await listen(scratch)
  await close(scratch)
  const parent = dirname(f.dir)
  const home = join(f.dir, 'fake-home')
  const { mkdirSync } = await import('node:fs')
  mkdirSync(home)
  mkdirSync(join(home, 'weekly-split'), { recursive: true })
  renameSync(join(f.dir, 'ledger.sqlite'), join(home, 'weekly-split', 'ledger.sqlite'))
  const script = fileURLToPath(new URL('./integration/boot.mjs', import.meta.url))
  const child = spawn(process.execPath, [script, addr.split(':')[1]], {
    cwd: parent,
    env: {
      ...process.env,
      HOME: home,
      MAGPIE_ADDR: f.addr,
      MAGPIE_LOCAL_KEY: 'private-parent-key',
      MAGPIE_KEY: 'wrong',
    },
  })
  let err = ''
  child.stderr.on('data', (c) => {
    err += c
  })
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exit = once(child, 'exit')
      child.kill()
      await exit
    }
  })
  await Promise.race([
    once(child.stdout, 'data'),
    once(child, 'exit').then(() => {
      throw new Error(err)
    }),
  ])
  const status = await fetch('http://' + addr + '/v1/quota', {
    headers: { authorization: 'Bearer ' + f.keys.A },
  })
  assert.equal(status.status, 200)
  assert.equal((await status.json()).remaining, 50)
  assert.ok(!err.includes(email))
})

test('Magpie page entry boots through the official bridge for web and desktop', async () => {
  const fs = await import('node:fs')
  const vm = await import('node:vm')
  const manifest = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url)))
  const file = new URL('../' + manifest.magpie.page.file, import.meta.url)
  const html = fs.readFileSync(file, 'utf8')
  assert.ok(html.includes('<title>' + manifest.magpie.name + '</title>'))
  assert.match(html, /src="_magpie\/bridge.js"/)
  const boot = fs.readFileSync(new URL('boot.js', file), 'utf8')
  for (
    const [service, port, target] of [
      ['/p/test/_magpie/service/', 12345, '/p/test/_magpie/service/'],
      ['', 35489, 'http://127.0.0.1:35489/'],
      ['', undefined, 'http://127.0.0.1:3489/'],
    ]
  ) {
    let to = ''
    let saved
    const context = {
      crypto: globalThis.crypto,
      magpie: { ready: Promise.resolve(), service, options: {
        get: () => Promise.resolve({ port, keep: true }),
        set: (opts) => { saved = opts },
      } },
      location: {
        replace: (path) => {
          to = path
        },
      },
    }
    await vm.runInNewContext(boot, context)
    assert.equal(saved.keep, true)
    assert.match(saved.panelToken, /^[a-f0-9]{64}$/)
    assert.equal(to, target + '#' + saved.panelToken)
  }
})

test(
  'separate hosts block concurrent dispatch and recover the owner after SIGKILL',
  { timeout: 8000 },
  async (t) => {
    const { mkdirSync } = await import('node:fs')
    const { Ledger } = await import('../lib/ledger.mjs')
    const { Coordinator } = await import('../lib/coord.mjs')
    const { Gateway } = await import('../lib/gateway.mjs')
    const f = await fake(t)
    f.add = 50
    const dir = join(f.dir, 'weekly-split')
    mkdirSync(dir, { mode: 0o700 })
    renameSync(join(f.dir, 'ledger.sqlite'), join(dir, 'ledger.sqlite'))
    const scratch = createServer()
    const addr = await listen(scratch)
    await close(scratch)
    const boot = fileURLToPath(new URL('./integration/boot.mjs', import.meta.url))
    const child = spawn(process.execPath, [boot, addr.split(':')[1]], {
      env: { ...process.env, HOME: f.dir, MAGPIE_ADDR: f.addr, MAGPIE_LOCAL_KEY: 'private-parent-key' },
    })
    const exit = once(child, 'exit')
    let error = ''
    child.stderr.on('data', (chunk) => {
      error += chunk
    })
    const ledger = new Ledger(dir)
    const local = new Coordinator(ledger, new Gateway(f.addr, 'private-parent-key'), f.clock)
    try {
      await Promise.race([
        once(child.stdout, 'data'),
        exit.then(() => {
          throw new Error(error)
        }),
      ])
      let sent
      const arrived = new Promise((resolve) => {
        sent = resolve
      })
      f.respond = () => {
        sent()
      }
      const call = fetch('http://' + addr + '/v1/responses', {
        method: 'POST',
        body: JSON.stringify({ model: 'gpt-test', input: 'ok' }),
        headers: { authorization: 'Bearer ' + f.keys.A, 'content-type': 'application/json' },
      }).then((r) => r.status, () => 0)
      await Promise.race([
        arrived,
        call.then((status) => {
          throw new Error('unexpected status ' + status + ' ' + error)
        }),
      ])
      assert.equal(ledger.snapshot().pending.slot, 'A')
      await assert.rejects(local.update(), { code: 'busy' })
      child.kill('SIGKILL')
      await exit
      assert.equal(await call, 0)
      f.now = Math.max(f.now, Date.now())
      await assert.rejects(
        local.run(f.keys.A, new AbortController().signal, () => assert.fail('extra call')),
        { status: 429 },
      )
      assert.equal(ledger.snapshot().week.A, 50_000_000)
      assert.equal(ledger.snapshot().week.B, 0)
      assert.equal(f.calls.length, 1)
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      await exit
      local.stop()
      ledger.close()
    }
  },
)
