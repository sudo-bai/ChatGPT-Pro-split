import { test } from 'node:test'
import assert from 'node:assert/strict'

const inspectKey = { id: 'a'.repeat(24), name: '本机  A: Primary' }
const cliContents = {
  'key-group': 'in no group', admin: 'may not manage magpie', library: 'may not write the Library',
  accounts: 'every account', models: 'only codex/gpt-test, other/small', aliases: 'fast = other/small',
  mcp: 'no MCP server', usage: "this computer's usage is not shown on other computers",
  memory: 'Magpie Memory only for the agents on this computer',
  quotas: 'told no quotas when held to a budget, models or accounts',
}
function inspectCommand(overrides = {}) {
  const lines = { ...cliContents, ...overrides }
  return async (kind, id, ...values) => {
    assert.equal(id, inspectKey.id)
    assert.equal(values.length, 0)
    assert.ok(Object.hasOwn(lines, kind))
    return lines[kind].split('\n').map(line => inspectKey.name + ': ' + line + '\r\n').join('')
  }
}

test('permission inspection accepts only masked CLI metadata and discards supplied secret fields', async () => {
  const { keySettings } = await import('../lib/permissions.mjs')
  const result = await keySettings({ ...inspectKey, suffix: 'abcd', secret: 'do-not-keep' }, inspectCommand())
  assert.deepEqual(result, { id: inspectKey.id, accounts: [], models: ['codex/gpt-test', 'other/small'], aliases: { fast: 'other/small' }, extra: [] })
})

test('plugin exposes both split providers and a gateway hook', async () => {
  const manifest = JSON.parse((await import('node:fs')).readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(manifest.magpie.hooks, './gateway.hooks.mjs')
  assert.deepEqual(Object.keys(await import('../index.mjs')), ['SplitA', 'SplitB', 'WeeklySplit'])
  assert.equal(typeof (await import('../gateway.hooks.mjs')).onRequest, 'function')
})

test('native inspection checks MCP, exported usage, memory, and quota visibility separately', async () => {
  const { keySettings } = await import('../lib/permissions.mjs')
  const key = await keySettings(inspectKey, inspectCommand({
    mcp: 'every MCP server', usage: 'this computer\'s usage is not shown on other computers',
    memory: 'Magpie Memory only for the agents on this computer',
    quotas: 'told no quotas when held to a budget, models or accounts',
  }))
  assert.deepEqual(key.extra, ['mcp'])
})

const identities = ['alpha','beta'].map((name) => ({
  provider: 'codex', kind: 'account', on: true, plan: 'prolite', user: name+'@example.invalid',
  label: name+'@example.invalid', id: name, pin: 'codex/' + name,
}))

test('a single CLI account is resolved against the current unique Magpie label and its stable ID', async () => {
  const { keySettings } = await import('../lib/permissions.mjs')
  const read = inspectCommand({ accounts: 'only codex/alpha@example.invalid', models: 'only */*' })
  const owner = await keySettings(inspectKey, read, identities)
  assert.deepEqual(owner.accounts, ['codex/alpha'])
  assert.deepEqual(owner.models, ['*/*'])
  const peer = await keySettings(inspectKey, inspectCommand({ accounts: 'only codex/beta@example.invalid',
    models: "only its accounts' providers' models, codex/*" }), identities)
  assert.deepEqual(peer.models, ['codex/*'])
  for (const rows of [[], [{...identities[0], on: false}], [...identities, { ...identities[1], label: identities[0].label }]]) {
    await assert.rejects(keySettings(inspectKey, read, rows), { code: 'account_ambiguous' })
  }
})

const baseline = {
  A: { id: 'a'.repeat(24), accounts: ['codex/alpha'], models: ['*/*'], aliases: {}, extra: ['mcp'] },
  B: { id: 'b'.repeat(24), accounts: ['codex/beta'], models: ['codex/*'], aliases: {}, extra: [] },
}

test('the public summary shows permission scope, without returning key IDs, account labels or alias values', async () => {
  const { isolationReport } = await import('../lib/permissions.mjs')
  assert.equal(typeof isolationReport, 'function')
  assert.deepEqual(isolationReport(baseline), { accounts: 'separate', owner: 'all', second: 'codex', extra: [] })
  for (const [input, expected] of [
    [{ accounts: [] }, { accounts: 'unrestricted' }],
    [{ accounts: ['codex/alpha'] }, { accounts: 'same' }],
    [{ models: [] }, { second: 'other' }],
    [{ models: ['codex/gpt-x', 'other/small'] }, { second: 'other' }],
    [{ models: ['codex/gpt-x'], aliases: { quick: 'other/large' } }, { second: 'other' }],
    [{ models: ['codex/gpt-x'], aliases: { quick: 'codex/gpt-x' } }, { second: 'codex' }],
    [{ extra: ['memory','usage','mcp'] }, { extra: ['memory','usage','mcp'] }],
  ]) {
    const report = isolationReport({ A:baseline.A, B:{ ...baseline.B, ...input } })
    for (const [k,v] of Object.entries(expected)) assert.deepEqual(report[k],v)
    assert.doesNotMatch(JSON.stringify(report), /alpha|beta|aaaaaa|bbbbbb|quick|other\//)
  }
  assert.equal(isolationReport({ ...baseline, A:{ ...baseline.A, models:['codex/*'] } }).owner, 'limited')
})

test('refuse grouped keys, management access, malformed aliases or output from a renamed key', async () => {
  const { keySettings } = await import('../lib/permissions.mjs')
  for (const [option, code] of [
    [{ 'key-group': 'in group Console' }, 'key_group_unsupported'],
    [{ admin: 'may manage magpie' }, 'privileged_key'],
    [{ library: 'may write Library' }, 'privileged_key'],
    [{ accounts: 'only codex/alpha, codex/beta' }, 'permissions_unsupported'],
    [{ models: 'only re:.*' }, 'permissions_unsupported'],
    [{ aliases: 'fast = codex/one\nFAST = codex/two' }, 'permissions_unsupported'],
  ]) await assert.rejects(keySettings(inspectKey, inspectCommand(option)), { code })
  await assert.rejects(keySettings(inspectKey, async () => 'another: in no group\n'), {code: 'permissions_unavailable'})
  await assert.rejects(keySettings({ ...inspectKey, id: '--help' }, () => assert.fail()), {code:'permissions_unavailable'})
})

const limitView = (lines) => ['Key     ' + inspectKey.name + ' (' + inspectKey.id + ')', ...lines].join('\n') + '\n'
const weekly = [
  'Models  codex/*: only their calls count, and only requests for them are refused once it is spent',
  'Window  this week, 2026-12-28 00:00 – 2027-01-04 00:00 (local time)',
  'Tokens  350 used of 700, 350 left (input, output and cache writes)',
  'Cost    $0.00 used, no cap (estimate)',
  'State   open',
]

test('native calendar-week budgets and account-wide stops have distinct, sanitized summaries', async () => {
  const { readLimit } = await import('../lib/permissions.mjs')
  assert.equal(typeof readLimit, 'function')
  const view = raw => readLimit(inspectKey, async (field, id, ...values) => {
    assert.equal(field, 'limit')
    assert.equal(id, inspectKey.id)
    assert.equal(values.length, 0)
    return raw
  })
  assert.deepEqual(await view(inspectKey.name + ': no limit\n'), { kind: 'none' })
  assert.deepEqual(await view(limitView(weekly)), { kind:'week', tokens:700, cost:null, scope:'codex', spent:false })
  const accountWindow = weekly.map(line => line.replace('this week,', 'this codex/one@example.invalid Weekly window,'))
  assert.deepEqual(await view(limitView(accountWindow)), { kind:'accountWeek', tokens:700, cost:null, scope:'codex', spent:false })
  assert.deepEqual(await view(limitView(accountWindow).replace('Weekly window', '5h window')), { kind:'unknown' })
  assert.deepEqual(await view(limitView(accountWindow).replace('2027-01-04 00:00', "when the account's window resets (not readable now)")), { kind:'unknown' })
  assert.deepEqual(await view(limitView([weekly[1], 'Tokens  0 used, no cap',
    'Cost    $20.00 used of $20.00, $0.00 left (estimate at Usage prices)', 'State   spent: requests are refused until later'])),
    {kind:'week', tokens:null, cost:20, scope:'all', spent:true})
  const stop = ['Window  this codex/user@example.invalid Weekly window, today', 'Tokens  0 used, no cap', weekly[3],
    "Stop    at 50% of the account's window, 33% used as last read", 'State   open']
  assert.deepEqual(await view(limitView(stop)), {kind:'stop', percent:50, scope:'all', spent:false})
  for (const cap of [weekly[2], 'Cost    $1.00 used of $20.00, $19.00 left (estimate at Usage prices)']) {
    assert.deepEqual(await view(limitView(stop.map(row => row.startsWith(cap.split(' ')[0] + ' ') ? cap : row))), {kind:'multiple'})
  }
  assert.deepEqual(await view(limitView(stop.filter(row => !row.startsWith('Tokens ')))), {kind:'unknown'})
  assert.deepEqual(await view(limitView(['Limit 1  per week', ...weekly, 'Limit 2  per account', ...stop])), {kind:'multiple'})
  assert.deepEqual(await view(limitView(['Window  this week, now'])), {kind:'unknown'})
  assert.deepEqual(await view(limitView(weekly).replace('350 used of 700','? used of 700')), {kind:'unknown'})
  await assert.rejects(view('somebody else: no limit\n'), {code:'permissions_unavailable'})
})

async function inspectFixture(t) {
  const { fake, close, listen } = await import('./fake.mjs')
  const { Gateway } = await import('../lib/gateway.mjs')
  const { createService } = await import('../lib/service.mjs')
  const { join } = await import('node:path')
  const { randomBytes } = await import('node:crypto')
  const f = await fake(t)
  f.accounts = identities
  const proof = randomBytes(32).toString('hex')
  const keys = [{ ...inspectKey, custom:true }, { id:baseline.B.id, name:'Second', custom:false }]
  const pair = { A: keys[0].id, B: keys[1].id }
  const dir = join(f.dir,'untouched')
  const env = { reads:0, keys, pair, f, dir, second: 'beta', proof }
  const read = async (kind, id, ...args) => {
    env.reads++
    assert.equal(args.length, 0)
    const k = keys.find(key => key.id === id)
    const owner = id === pair.A
    const name = owner ? 'alpha' : env.second
    const data = { ...cliContents, accounts:'only codex/'+name+'@example.invalid', models:owner ? 'only */*' : 'only codex/*', aliases:'no model names', ...env.rules }
    if (kind === 'limit') return owner ? limitView(weekly) : k.name + ': no limit\n'
    assert.ok(Object.hasOwn(data,kind))
    return k.name+': '+data[kind]+'\n'
  }
  const server = createService({ dir, gateway:new Gateway(f.addr,'private-parent-key'), panelToken:proof,
    listKeys:async () => keys, readPermissions:read })
  const url = 'http://'+await listen(server)
  t.after(()=>close(server))
  env.page = () => fetch(url).then(r => r.text())
  env.check = (overrides={}) => fetch(url+'/panel', {method:'POST',headers:{origin:'null','content-type':'text/plain'},
    body:JSON.stringify({proof,action:'inspect',...pair,...overrides})})
  return env
}

test('inspect from the panel authenticates before reading, reports independent keys, and skips the ledger and models', async (t) => {
  const { existsSync } = await import('node:fs')
  const env = await inspectFixture(t)
  const { check, pair, dir, f } = env
  assert.equal((await check({ proof:'0'.repeat(64) })).status, 403)
  assert.equal((await check({ A:pair.B })).status, 400)
  assert.equal((await check({ A:'c'.repeat(24) })).status, 400)
  assert.equal(env.reads, 0)
  const res = await check()
  assert.equal(res.status, 200)
  const report = await res.json()
  assert.deepEqual(report, {accounts:'separate',owner:'all',second:'codex',extra:[],limits:{
    A:{kind:'week',tokens:700,cost:null,scope:'codex',spent:false}, B:{kind:'none'},
  }})
  env.second='alpha'
  assert.equal((await (await check()).json()).accounts, 'same')
  env.rules = { 'key-group':'shared' }
  assert.equal((await check()).status, 409)
  assert.ok(f.requests.every(req => req.method === 'GET' && req.url.startsWith('/v1/magpie/accounts?')))
  assert.equal(f.calls.length,0)
  assert.equal(f.refreshes.length,0)
  assert.equal(existsSync(dir),false)
})

test('panel has a separate read-only native gateway review, outside the personal client binding form', async (t) => {
  const env = await inspectFixture(t)
  const page = await env.page()
  for (const id of ['nativeReview','reviewA','reviewB','inspect','inspection']) assert.ok(page.includes('id="'+id+'"'),id)
  assert.ok(page.includes('检查原网关权限'))
  for (const value of ['A 的预算', 'B 的预算', '只统计 Codex', '沿用原地址', '跟随账号周重置']) assert.ok(page.includes(value), value)
  assert.ok(page.includes('只读'))
  assert.ok(page.includes('仅限本人'))
  for (const value of [env.proof,env.pair.A,env.pair.B,identities[0].user]) assert.ok(!page.includes(value))
  assert.equal(env.reads,0)
})

test('direct setup rejects incompatible settings before any write', async () => {
  const { prepareDirect } = await import('../lib/permissions.mjs')
  const base = { models: 'every model', aliases: 'no model names', limit: 'no limit' }
  for (const settings of [{ models:'only codex/gpt-test' }, { models:'only chatgpt-pro-b/*' },
    { aliases:'fast = codex/gpt-test' }, { limit:'unknown' }]) {
    await assert.rejects(prepareDirect([inspectKey], inspectCommand({ ...base, ...settings })),
      { code: settings.limit ? 'permissions_unavailable' : 'dedicated_keys' })
  }
})
