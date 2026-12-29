import { randomBytes } from 'node:crypto'
import { SplitError } from './errors.mjs'
import { streamFilter } from './stream.mjs'
import { prepareBody, requireModel } from './request.mjs'

let runtime
export function initialize(gateway, getMeter) {
  runtime = { gateway, getMeter, tickets: new Map() }
}

const forbidden = () => new SplitError('split_key_forbidden', 'This key is not bound to this Pro share.', 403)
export function authorize(body, ctx) {
  if (!runtime || !['chatgpt-pro-a/', 'chatgpt-pro-b/'].some((id) => ctx.model?.startsWith(id))) return
  const slot = ctx.model.startsWith('chatgpt-pro-a/') ? 'A' : 'B'
  const meter = runtime.getMeter(false)
  // Issuing nothing is safe even when Magpie rolls back a failed hook.
  if (!ctx.key?.id || !meter?.ledger.snapshot().direct || meter.ledger.bindings()?.[slot] !== ctx.key.id) return
  const now = Date.now()
  for (const [id, ticket] of runtime.tickets) if (ticket.until < now) runtime.tickets.delete(id)
  if (runtime.tickets.size >= 2048) return
  const ticket = randomBytes(32).toString('hex')
  runtime.tickets.set(ticket, { until: now + 120_000, id: ctx.key.id, slot,
    model: ctx.model.slice(ctx.model.indexOf('/') + 1), path: ctx.path, cache: body.prompt_cache_key })
  return { ...body, prompt_cache_key: 'magpie-split-' + ticket }
}

function errorResponse(error) {
  const e = error instanceof SplitError ? error : new SplitError('meter_failed', 'The local quota meter is unavailable.')
  const headers = { 'cache-control': 'no-store' }
  if (e.retry) headers['retry-after'] = String(e.retry)
  if (e.status === 429) headers['x-should-retry'] = 'false'
  return Response.json({ error: { code: e.code, message: e.message,
    type: e.status === 429 ? 'rate_limit_error' : 'gateway_error' } }, { status: e.status, headers })
}

export async function dispatch(slot, init) {
  try {
    if (!runtime) throw forbidden()
    const body = JSON.parse(typeof init.body === 'string' ? init.body : Buffer.from(init.body).toString())
    const nonce = /^magpie-split-([a-f0-9]{64})$/.exec(body.prompt_cache_key || '')?.[1]
    const ticket = runtime.tickets.get(nonce)
    runtime.tickets.delete(nonce)
    if (!ticket || ticket.slot !== slot || ticket.until < Date.now() || body.model !== ticket.model) throw forbidden()
    const meter = runtime.getMeter()
    if (!meter.ledger.snapshot().direct || meter.ledger.bindings()?.[slot] !== ticket.id) throw forbidden()
    body.model = 'codex/' + ticket.model
    delete body.prompt_cache_key
    if (ticket.cache != null) body.prompt_cache_key = ticket.cache
    prepareBody(body, slot)
    const path = ticket.path.endsWith('/responses/compact') ? '/v1/responses/compact' : '/v1/responses'
    const identity = { id: ticket.id }
    const signal = AbortSignal.any([init.signal, AbortSignal.timeout(15 * 60_000)].filter(Boolean))
    let head
    const ready = new Promise((resolve) => { head = resolve })
    const turn = meter.run(identity, signal, async (account) => {
      const upstream = await runtime.gateway.post(path, account.pin, body, signal)
      if (upstream.statusCode !== 200) {
        upstream.destroy()
        throw new SplitError('upstream_rejected', 'Magpie rejected this request. Check local logs.', [400,403,404,413,422,429,503].includes(upstream.statusCode) ? upstream.statusCode : 502)
      }
      const content = upstream.headers['content-type'] || ''
      if (!['application/json', 'text/event-stream'].some((type) => content.startsWith(type))) {
        upstream.destroy()
        throw new SplitError('upstream_rejected', 'Invalid Magpie response.', 502)
      }
      // Keep the coordinator's durable owner until the consumer has read
      // the full response, or the gateway cancels the fetch.
      let done, fail
      const finished = new Promise((resolve, reject) => { done = resolve; fail = reject })
      const filter = content.startsWith('text/event-stream') ? streamFilter() : null
      if (filter) upstream.on('error', error => filter.stream.destroy(error))
      const source = filter ? upstream.pipe(filter.stream) : upstream
      const stream = new ReadableStream({
        async start(controller) {
          try {
            for await (const chunk of source) controller.enqueue(new Uint8Array(chunk))
            controller.close()
            done()
          } catch (e) { upstream.destroy(); controller.error(e); fail(e) }
        },
        cancel() { upstream.destroy(); fail(new Error('cancelled')) },
      })
      head(new Response(stream, { headers: { 'content-type': content, 'cache-control': 'no-store' } }))
      await finished
      if (filter?.failed()) throw new SplitError('upstream_rejected', 'Stream failed.', 502)
    }, (account) => {
      if (!meter.ledger.snapshot().direct || meter.ledger.bindings()?.[slot] !== ticket.id) throw forbidden()
      requireModel(account, body.model)
    })
    turn.catch((error) => head(errorResponse(error)))
    return await ready
  } catch (error) { return errorResponse(error) }
}
