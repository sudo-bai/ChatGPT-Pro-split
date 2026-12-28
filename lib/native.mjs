import { execFile } from 'node:child_process'
import { isAbsolute } from 'node:path'
import { promisify } from 'node:util'
import { SplitError } from './errors.mjs'

const execute = promisify(execFile)
const unavailable = () =>
  new SplitError('key_list_unavailable', 'Magpie gateway-key list is unavailable.')
export const invalidKey = () =>
  new SplitError('invalid_api_key', 'Use an enabled, bound Magpie gateway key.', 401)

// gateway-key list uses Go's tabwriter, padded with at least two spaces.
// Only permanent, Magpie-generated named keys with model access are eligible.
// Fail closed on a changed table format or an ambiguous masked value. No
// access to caller-keys.json, copied secrets or full-access admin API.
export function parseKeys(table) {
  const [header, ...rows] = table.trimEnd().split(/\r?\n/)
  if (header.trim().replace(/\s+/g, ' ') !== 'ID NAME STATE GATEWAY KEY LIMIT MODELS ACCOUNTS ACCESS') {
    throw unavailable()
  }
  const keys = []
  const seen = new Set()
  const repeated = new Set()
  for (const row of rows) {
    const masks = [...row.matchAll(/sk-magpie-key-…([a-f0-9]{6})(?=\s|$)/g)]
    if (!masks.length) continue
    if (masks.length !== 1) throw unavailable()
    const suffix = masks[0][1]
    if (seen.has(suffix)) repeated.add(suffix)
    seen.add(suffix)
    const before = row.slice(0, masks[0].index)
    const fields = /^([a-f0-9]{24}) {2,}(.+?) {2,}enabled {2,}$/.exec(before)
    if (!fields || !/ {2,}full *$/.test(row)) continue
    const [, id, name] = fields
    if (keys.some((k) => k.id === id)) throw unavailable()
    keys.push({ id, name, suffix })
  }
  return keys.filter((key) => !repeated.has(key.suffix))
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
  if (!/^sk-magpie-key-[a-f0-9]{48}$/.test(token || '')) throw invalidKey()
  const me = await gateway.me(token)
  if (me.readOnly !== false || !Array.isArray(me.models)) throw invalidKey()
  const matches = (await list()).filter((k) => k.suffix === token.slice(-6) && k.name === me.name)
  if (matches.length !== 1) throw invalidKey()
  return { id: matches[0].id, models: me.models.map((m) => m.id) }
}
