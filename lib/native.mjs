import { execFile } from 'node:child_process'
import { isAbsolute } from 'node:path'
import { promisify } from 'node:util'
import { SplitError } from './errors.mjs'

const execute = promisify(execFile)
const unavailable = () =>
  new SplitError('key_list_unavailable', 'Magpie gateway-key list is unavailable.')
export const invalidKey = () =>
  new SplitError('invalid_api_key', 'Use an enabled, bound Magpie gateway key.', 401)

// Go's tabwriter aligns columns by Unicode code point. Use the header so
// spaces, state words and mask-like text in a key name remain part of it.
const columns = ['ID', 'NAME', 'STATE', 'GATEWAY KEY', 'LIMIT', 'MODELS', 'ACCOUNTS', 'ACCESS']

// Magpie shows only an ellipsis for custom keys shorter than 12 characters.
const customSuffix = (token) => token.length < 12 ? '' : token.slice(-4)

export function parseKeys(table) {
  const [header, ...rows] = table.trimEnd().split(/\r?\n/)
  const names = header.trimEnd().split(/ {2,}/)
  if (names.length !== columns.length || names.some((name, i) => name !== columns[i])) throw unavailable()
  const starts = columns.map((column) => header.indexOf(column))
  const keys = []
  const ids = new Set()
  const seen = new Set()
  const repeated = new Set()
  for (const row of rows) {
    const chars = [...row]
    const [id, name, state, mask, , models, , access] = starts.map((start, i) => {
      const cell = chars.slice(start, starts[i + 1]).join('')
      if (i < starts.length - 1 && !cell.endsWith('  ')) throw unavailable()
      return cell.trimEnd()
    })
    const generated = /^sk-magpie-key-…([a-f0-9]{6})$/.exec(mask)
    const custom = /^…(?:[!-~]{4})?$/.test(mask)
    if (!generated && !custom) continue
    const suffix = custom ? mask.slice(1) : generated[1]
    // /me supplies the authenticated name, not the ID. Count even excluded
    // keys before matching, so ambiguous custom names and masks fail closed.
    const hint = custom ? JSON.stringify([name, suffix]) : suffix
    if (seen.has(hint)) repeated.add(hint)
    seen.add(hint)
    if (ids.has(id)) throw unavailable()
    ids.add(id)
    if (!/^[a-f0-9]{24}$/.test(id) || !name || state !== 'enabled' || access !== 'full' ||
        !models || models === 'none') continue
    keys.push({ id, name, suffix, hint, custom })
  }
  return keys.filter((key) => !repeated.has(key.hint)).map(({ hint, ...key }) => key)
}

export async function listKeys() {
  const exe = process.env.MAGPIE_EXE
  if (!exe || !isAbsolute(exe)) throw unavailable()
  try {
    const { stdout } = await execute(exe, ['gateway-key', 'list'], {
      encoding: 'utf8', timeout: 8000, windowsHide: true, maxBuffer: 2 * 1024 * 1024,
    })
    return parseKeys(stdout)
  } catch {
    throw unavailable()
  }
}

// A mask is a lookup hint only. Magpie authenticates the full bearer via
// /me and again when serving the request. Never trust a client-supplied ID.
export async function identify(gateway, token, list = listKeys) {
  if (typeof token !== 'string' || !/^[!-~]{8,256}$/.test(token)) throw invalidKey()
  const custom = !token.startsWith('sk-magpie-')
  if (!custom && !/^sk-magpie-key-[a-f0-9]{48}$/.test(token)) throw invalidKey()
  const me = await gateway.me(token)
  if (me.readOnly !== false || !Array.isArray(me.models)) throw invalidKey()
  const suffix = custom ? customSuffix(token) : token.slice(-6)
  const matches = (await list()).filter((k) => k.custom === custom && k.suffix === suffix && k.name === me.name)
  if (matches.length !== 1) throw invalidKey()
  return { id: matches[0].id, models: me.models.map((m) => m.id) }
}
