import { isAbsolute } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { SplitError } from './errors.mjs'

const execute = promisify(execFile)
const denied = () => new SplitError('permissions_unavailable', 'Check key permissions in Magpie.', 503)

// Only read the public, per-key CLI views. Never open Magpie's secret store.
const restricted = {
  mcp: 'no MCP server',
  memory: 'Magpie Memory only for the agents on this computer',
  usage: "this computer's usage is not shown on other computers",
  quotas: 'told no quotas when held to a budget, models or accounts',
}
const fields = ['key-group', 'admin', 'library', 'accounts', 'models', 'aliases', 'limit', ...Object.keys(restricted)]
async function inspect(field, id) {
  const exe = process.env.MAGPIE_EXE
  if (!exe || !isAbsolute(exe) || !fields.includes(field)) throw denied()
  try {
    const { stdout } = await execute(exe, ['gateway-key', field, id], {
      encoding: 'utf8', timeout: 8000, windowsHide: true, maxBuffer: 1024 * 1024,
    })
    return stdout
  } catch { throw denied() }
}

const unsupported = () => new SplitError('permissions_unsupported', 'Review the native account and model rules in Magpie.', 409)
const modelID = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*\/(?:\*|[a-zA-Z0-9_.-]+)$/

function accountPins(value, catalog) {
  if (value === 'every account') return []
  const label = /^only codex\/([^/,;]+)$/.exec(value)?.[1]
  if (!label || label !== label.trim()) throw unsupported()
  const match = catalog.filter(a => a.provider === 'codex' &&
    [a.label || a.user, a.id].some(n => typeof n === 'string' && n.toLowerCase() === label.toLowerCase()))
  const account = match[0]
  if (match.length !== 1 || account.kind !== 'account' || !account.user || account.on !== true ||
      !account.id || account.pin !== 'codex/' + account.id || (account.label || account.user) !== label ||
      catalog.filter(a => a.pin === account.pin || (a.provider === 'codex' &&
        a.user?.toLowerCase() === account.user.toLowerCase())).length !== 1) {
    throw new SplitError('account_ambiguous', 'Could not confirm a unique active Codex account.', 409)
  }
  return [account.pin]
}

function checkKey({ id, name }) {
  if (!/^[a-f0-9]{24}$/.test(id) || !name || typeof name !== 'string' || /[\x00-\x1f\x7f]/.test(name)) throw denied()
}

export async function keySettings({ id, name }, read = inspect, catalog = []) {
  checkKey({ id, name })
  const prefix = name + ': '
  const rows = async (field) => {
    const raw = await read(field, id)
    const lines = raw.replace(/\r?\n$/, '').split(/\r?\n/)
    if (!lines.every(line => line.startsWith(prefix) && !/[\x00-\x1f\x7f]/.test(line))) throw denied()
    return lines.map(line => line.slice(prefix.length))
  }
  const one = async (field) => {
    const values = await rows(field)
    if (values.length !== 1) throw denied()
    return values[0]
  }
  if (await one('key-group') !== 'in no group') {
    throw new SplitError('key_group_unsupported', 'Grouped keys have shared permissions.', 409)
  }
  if (await one('admin') !== 'may not manage magpie' || await one('library') !== 'may not write the Library') {
    throw new SplitError('privileged_key', 'Choose a key without administrative access.', 409)
  }
  // A name displayed by the CLI is not necessarily a stable account ID.
  const accounts = accountPins(await one('accounts'), catalog)
  const value = await one('models')
  const models = value === 'every model' && !accounts.length ? []
    : value === "only its accounts' providers' models, codex/*" && accounts.length ? ['codex/*']
    : value.startsWith('only ') ? value.slice(5).split(', ') : null
  if (!models || models.length > 500 || models.some(m => (m !== '*/*' && !modelID.test(m)) || m.length > 300)) throw unsupported()
  const lines = await rows('aliases')
  const entries = []
  const names = new Set()
  if (lines.length !== 1 || lines[0] !== 'no model names') {
    for (const line of lines) {
      const parts = line.split(' = ')
      const [alias, target] = parts
      if (parts.length !== 2 || !/^[a-zA-Z0-9_./-]{1,120}$/.test(alias) || !modelID.test(target) ||
          target.includes('*') || target.length > 300 || names.has(alias.toLowerCase()) || names.size >= 200) throw unsupported()
      names.add(alias.toLowerCase())
      entries.push([alias, target])
    }
  }
  const extra = []
  for (const [field, off] of Object.entries(restricted)) {
    if (await one(field) !== off) extra.push(field)
  }
  return { id, accounts, models, aliases: Object.fromEntries(entries), extra }
}

// Return categories only. A key's CLI view is a snapshot, not a guarantee
// about the next call, actual model availability, or ownership of a login.
export function isolationReport({ A, B }) {
  const [a] = A.accounts
  const [b] = B.accounts
  const accounts = !a || !b ? 'unrestricted' : a === b ? 'same' : 'separate'
  const owner = !A.models.length || A.models.includes('*/*') ? 'all' : 'limited'
  const codex = target => target.toLowerCase().startsWith('codex/')
  const second = B.models.length && B.models.every(codex) && Object.values(B.aliases).every(codex)
    ? 'codex' : 'other'
  return { accounts, owner, second, extra: B.extra.filter(field => Object.hasOwn(restricted, field)) }
}

// Limit tables contain account names and raw IDs. Reduce them to the kind
// of limit, scope, cap and state before returning anything to the panel.
export async function readLimit(key, read = inspect) {
  checkKey(key)
  const raw = await read('limit', key.id)
  const [header, ...lines] = raw.trimEnd().split(/\r?\n/)
  if (!lines.length && header === key.name + ': no limit') return { kind: 'none' }
  if (!/^Key {2,}/.test(header) || header.replace(/^Key {2,}/, '') !== key.name + ' (' + key.id + ')') throw denied()
  const unknown = { kind: 'unknown' }
  if (lines.some(line => /^Limit \d+ {2,}/.test(line))) return { kind: 'multiple' }
  const data = new Map()
  for (const line of lines) {
    const parts = /^(Window|Models|Tokens|Cost|Stop|State) {2,}(.+)$/.exec(line)
    if (!parts || data.has(parts[1])) return unknown
    data.set(parts[1], parts[2])
  }
  const window = data.get('Window')
  const state = data.get('State')
  if (!window || !(state === 'open' || state?.startsWith('spent: '))) return unknown
  const spent = state !== 'open'
  const scope = !data.has('Models') ? 'all' : data.get('Models').startsWith('codex/*: ') ? 'codex' : 'custom'
  const stop = data.get('Stop')
  const tokenRow = data.get('Tokens') || ''
  const costRow = data.get('Cost') || ''
  const tokens = /^\d+ used, no cap$/.test(tokenRow) ? null : Number(/^\d+ used of (\d+), /.exec(tokenRow)?.[1])
  const cost = /^\$\d+\.\d\d used, no cap /.test(costRow) ? null : Number(/^\$\d+\.\d\d used of \$(\d+\.\d\d), /.exec(costRow)?.[1])
  if ((tokens !== null && (!Number.isSafeInteger(tokens) || tokens < 1)) ||
      (cost !== null && (!Number.isFinite(cost) || cost <= 0))) return unknown
  if (stop) {
    const percent = Number(/^at ([0-9]+)% of the account's window, /.exec(stop)?.[1])
    if (!window.includes(' window, ') || !(percent >= 1 && percent <= 100)) return unknown
    if (tokens || cost) return { kind: 'multiple' }
    return { kind: 'stop', percent, scope, spent }
  }
  if (!tokens && !cost) return unknown
  if (window.startsWith('this week, ')) return { kind: 'week', tokens, cost, scope, spent }
  // Magpie also supports a fixed cap which renews with a named account
  // window. Never surface the login or assume a reset when the card is stale.
  if (/^this codex\/[^/,\s]+ Weekly window, \d{4}-\d\d-\d\d \d\d:\d\d – \d{4}-\d\d-\d\d \d\d:\d\d \(local time\)$/i.test(window)) {
    return { kind: 'accountWeek', tokens, cost, scope, spent }
  }
  return unknown
}

export async function inspectPair({ A, B }, { listKeys, gateway, readPermissions }) {
  const invalid = () => new SplitError('invalid_pair', 'Choose two enabled gateway keys.', 400)
  if (!A || !B || A === B) throw invalid()
  const keys = await listKeys()
  const pair = [A, B].map(id => keys.find(k => k.id === id))
  if (!pair.every(Boolean)) throw invalid()
  const catalog = await gateway.list('GET', '/v1/magpie/accounts?provider=codex&models=1')
  const examine = async key => {
    const permissions = await keySettings(key, readPermissions, catalog)
    const limit = await readLimit(key, readPermissions)
    return { permissions, limit }
  }
  const [a, b] = await Promise.all(pair.map(examine))
  const latest = await listKeys()
  if (!pair.every(key => latest.some(other => key.id === other.id && key.name === other.name))) {
    throw new SplitError('bindings_changed', 'Gateway keys changed. Refresh the panel.', 409)
  }
  return { ...isolationReport({ A: a.permissions, B: b.permissions }), limits: { A: a.limit, B: b.limit } }
}

// Dedicated keys only. Never widen a restricted model list or silently
// move a request outside its old budget scope.
export async function prepareDirect(keys, read = inspect) {
  const plans = []
  for (const [i, key] of keys.entries()) {
    const provider = 'chatgpt-pro-' + (i ? 'b' : 'a')
    const target = provider + '/*'
    const config = await keySettings(key, read)
    const limit = await readLimit(key, read)
    if (Object.keys(config.aliases).length || (config.models.length &&
        (config.models.length !== 1 || !['*/*', 'codex/*', target].includes(config.models[0]))) ||
        limit.kind !== 'none') {
      throw new SplitError('dedicated_keys', 'Choose two dedicated keys without aliases or budgets.', 409)
    }
    plans.push({ id: key.id, target })
  }
  return async () => {
    try {
      for (const { id, target } of plans) {
        for (const [field, value] of [['models', target], ['mcp', 'none'], ['memory', 'off'],
          ['usage', 'off'], ['quotas', 'off'], ['issuer', 'off']]) {
          await execute(process.env.MAGPIE_EXE, ['gateway-key', field, id, value],
            { timeout: 8000, windowsHide: true })
        }
      }
      for (const [i, key] of keys.entries()) {
        const config = await keySettings(key)
        if (config.models.join() !== plans[i].target || config.extra.length ||
            Object.keys(config.aliases).length) throw denied()
      }
    } catch {
      throw new SplitError('direct_incomplete', 'Check both key permissions before use.', 503)
    }
  }
}
