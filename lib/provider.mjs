import { readFileSync, writeFileSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { modelsOf } from './request.mjs'
import { dispatch } from './runtime.mjs'

export const providerID = (slot) => 'chatgpt-pro-' + slot.toLowerCase()
const catalogPath = (input) => join(input.directory, 'weekly-split', 'provider-models.json')

function modelIDs(input) {
  try {
    const ids = JSON.parse(readFileSync(catalogPath(input), 'utf8'))
    return Array.isArray(ids) ? ids.filter((s) => typeof s === 'string' && /^[A-Za-z0-9_.-]{1,128}$/.test(s)) : []
  } catch { return [] }
}

export async function activateProviders(input, account) {
  if (!input.client?.auth?.set) throw new Error('Missing Magpie host')
  const file = catalogPath(input)
  writeFileSync(file + '.tmp', JSON.stringify(modelsOf(account).map((id) => id.slice(6))), { mode: 0o600 })
  renameSync(file + '.tmp', file)
  for (const slot of ['A', 'B']) {
    await input.client.auth.set({ path: { id: providerID(slot) }, body: {
      type: 'api', key: 'local-split-' + slot, accountId: 'Pro share ' + slot,
    } })
  }
}

export function splitProvider(input, slot) {
  const id = providerID(slot)
  return {
    config(cfg) {
      cfg.provider ??= {}
      cfg.provider[id] = { name: 'ChatGPT Pro ' + slot, npm: '@ai-sdk/openai',
        api: 'https://split.invalid/v1', models: {} }
    },
    provider: { id, localModels: true, async models() {
      return Object.fromEntries(modelIDs(input).map((model) => [model, {
        id: model, providerID: id, name: model,
        api: { id: model, url: 'https://split.invalid/v1', npm: '@ai-sdk/openai' },
        limit: { context: 0, output: 0 }, cost: { input: 0, output: 0 },
        capabilities: { reasoning: true, toolcall: true, attachment: true,
          input: { text: true, image: true }, output: { text: true } },
      }]))
    } },
    auth: { provider: id, single: true, methods: [{ type: 'api', label: 'Configure in ChatGPT pro split' }],
      async loader() {
        return { baseURL: 'https://split.invalid/v1', fetch: (url, init) => dispatch(slot, init) }
      } },
  }
}
