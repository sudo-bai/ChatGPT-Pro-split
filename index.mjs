import { join } from 'node:path'
import { once } from 'node:events'
import { setTimeout as wait } from 'node:timers/promises'
import { Gateway } from './lib/gateway.mjs'
import { createService } from './lib/service.mjs'
import { splitProvider, activateProviders } from './lib/provider.mjs'
import { initialize } from './lib/runtime.mjs'

export const SplitA = (input) => splitProvider(input, 'A')
export const SplitB = (input) => splitProvider(input, 'B')

// Magpie gives short-lived CLI hosts a separate ephemeral port. They
// share the same on-disk meter and cannot own a second upstream turn.
export async function WeeklySplit(input, options = {}) {
  const env = process.env
  const gateway = new Gateway(env.MAGPIE_ADDR, env.MAGPIE_LOCAL_KEY || env.MAGPIE_KEY)
  const dir = join(input.directory, 'weekly-split')
  const port = Number(options?.port ?? 3489)
  if (!Number.isInteger(port) || port < 1 || port > 65535 || port === gateway.port) {
    throw new Error('Set a different local service port for weekly-split.')
  }
  for (let attempt = 0;; attempt++) {
    const server = createService({ dir, gateway, panelToken: options?.panelToken,
      initialize, activate: (account) => activateProviders(input, account) })
    try {
      server.listen(port, '127.0.0.1')
      await once(server, 'listening')
      return {}
    } catch (e) {
      if (e.code !== 'EADDRINUSE' || attempt >= 12) throw e
      await wait(250)
    }
  }
}
