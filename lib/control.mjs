import { timingSafeEqual } from 'node:crypto'
import { SplitError } from './errors.mjs'
import { findAccount, planName, proLabel } from './cards.mjs'
import { modelsOf } from './request.mjs'
import { inspectPair, prepareDirect } from './permissions.mjs'

const forbidden = () => new SplitError('forbidden', 'Open the panel in Magpie.', 403)

// The Web sandbox has an opaque origin. Origin: null is not proof of
// identity. Require a capability delivered by Magpie's own options bridge,
// never include it in HTML or a query string, and never use session cookies.
async function readCommand(req, res, panelToken) {
  if (req.method !== 'POST' || !/^text\/plain(?:;|$)/i.test(req.headers['content-type'] || '') ||
      !/^[a-f0-9]{64}$/.test(panelToken || '')) throw forbidden()
  let body = ''
  for await (const chunk of req) {
    body += chunk.toString()
    if (body.length > 8192) throw forbidden()
  }
  let cmd
  try { cmd = JSON.parse(body) } catch { throw forbidden() }
  if (typeof cmd?.proof !== 'string' || !/^[a-f0-9]{64}$/.test(cmd.proof) ||
      !timingSafeEqual(Buffer.from(panelToken), Buffer.from(cmd.proof))) throw forbidden()
  if (req.headers.origin) res.setHeader('access-control-allow-origin', req.headers.origin)
  return cmd
}

export async function control(req, res, { panelToken, gateway, listKeys, getMeter, clock, readPermissions, activate }) {
  const cmd = await readCommand(req, res, panelToken)
  if (cmd.action === 'inspect') return inspectPair(cmd, { gateway, listKeys, readPermissions })
  const current = getMeter(false)
  if (cmd.action === 'refresh') {
    if (!current) throw new SplitError('not_initialized', 'Choose gateway keys first.', 409)
    await current.update()
    return { ok: true }
  }
  if (cmd.action === 'toggle') {
    if (!current?.ledger.snapshot().account) {
      throw new SplitError('not_initialized', 'Choose two gateway keys first.', 409)
    }
    if (typeof cmd.enabled !== 'boolean') throw new SplitError('invalid_request', 'Expected a boolean.', 400)
    await current.toggle(cmd.enabled)
    return { ok: true, enabled: cmd.enabled }
  }
  if (cmd.action === 'catalog') {
    const [keys, rows] = await Promise.all([
      listKeys(),
      gateway.list('GET', '/v1/magpie/accounts?provider=codex&models=1'),
    ])
    const bound = current?.ledger.snapshot().account?.pin
    const accounts = []
    for (const a of rows) {
      if (!a.pin || (bound && a.pin !== bound)) continue
      try {
        const { pin, user, plan } = findAccount(rows, a.pin)
        accounts.push({ pin, user, plan: planName(plan), proLabel: proLabel(plan) })
      } catch { /* duplicate or disabled account */ }
    }
    return {
      keys: keys.map(({ id, name, custom }) => ({ id, name, custom })),
      accounts,
      bound,
      previous: current ? current.ledger.bindings() : {},
      directPending: current?.ledger.snapshot().directPending === true,
      direct: current?.ledger.snapshot().direct === true,
      enabled: !!bound && current.ledger.splitEnabled,
    }
  }
  if (cmd.action !== 'bind') throw forbidden()
  const { A, B, pin, previous } = cmd
  const keys = await listKeys()
  if (typeof pin !== 'string' || !pin.startsWith('codex/') || A === B ||
      ![A, B].every((id) => keys.some((key) => key.id === id))) {
    throw new SplitError('invalid_pair', 'Select two enabled gateway keys and an account.', 400)
  }
  const direct = cmd.direct === true
  if (direct && !activate) throw forbidden()
  const configure = direct && await prepareDirect([A, B].map(id => keys.find(k => k.id === id)), readPermissions)
  const account = await gateway.account(pin)
  if (direct && !modelsOf(account).length) throw new SplitError('no_models', 'No Codex models.', 409)
  if (account.pin !== pin) throw new SplitError('account_changed', 'Account changed.', 409)
  const now = clock?.now || Date.now
  // Do not create a ledger on discovery, or on a failed first reading.
  const reading = current ? null : await gateway.read(account.user, now)
  const meter = current || getMeter(true, pin)
  await meter.ledger.exclusive(async () => {
    const state = meter.ledger.snapshot()
    if ((state.direct || state.directPending) && !direct) throw forbidden()
    if (state.pending) throw new SplitError('busy', 'Wait for settlement.', 409)
    if (state.account && state.account.pin !== pin) {
      throw new SplitError('account_changed', 'Account already bound.', 409)
    }
    meter.ledger.sync(account, reading || await gateway.read(account.user, now), { A, B, previous, direct })
    if (direct) {
      try {
        await activate(account)
        await configure()
        meter.ledger.change(state => {
          delete state.directPending
          state.direct = true
        })
      } catch {
        throw new SplitError('direct_incomplete', 'Check both key permissions before use.', 503)
      }
    }
  })
  return { ok: true }
}
