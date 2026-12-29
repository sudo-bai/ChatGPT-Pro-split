import { authorize } from './lib/runtime.mjs'

export async function onRequest(body, ctx) {
  return authorize(body, ctx)
}
