import { createServer } from 'node:http'
import { pipeline } from 'node:stream/promises'
import { modelsOf, readBody, requireModel } from './request.mjs'
import { panel } from './panel.mjs'
import { quotaView } from './meter.mjs'
import { Ledger } from './ledger.mjs'
import { Coordinator } from './coord.mjs'
import { SplitError } from './errors.mjs'
import { streamFilter } from './stream.mjs'

const endpoints = new Set(['/v1/responses', '/v1/chat/completions', '/v1/responses/compact'])

function json(res, status, value) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(value))
}

function fail(res, error) {
  if (res.destroyed || res.writableEnded) return
  if (res.headersSent) return res.destroy()
  const e = error instanceof SplitError
    ? error
    : new SplitError('meter_failed', 'The local meter is unavailable. No unmetered fallback.')
  if (e.retry) res.setHeader('retry-after', String(e.retry))
  json(res, e.status, {
    error: {
      code: e.code,
      message: e.message,
      type: e.status === 429 ? 'rate_limit_error' : 'gateway_error',
    },
  })
}

async function relay(gateway, path, pin, body, res, client) {
  const signal = AbortSignal.any([client, AbortSignal.timeout(15 * 60_000)])
  const upstream = await gateway.post(path, pin, body, signal)
  const status = upstream.statusCode
  const content = upstream.headers['content-type'] || ''
  // Magpie errors can include the account's email, provider configuration
  // or the list of other accounts. Do not return administrative details.
  if (
    status < 200 || status >= 300 || !/^(application\/json|text\/event-stream)(?:;|$)/i.test(content)
  ) {
    upstream.destroy()
    const retry = Number(upstream.headers['retry-after'])
    const code = [400, 404, 413, 422, 429].includes(status) ? status : 502
    throw new SplitError(
      'upstream_rejected',
      'Magpie rejected this request. Check local logs.',
      code,
      code === 429 && Number.isSafeInteger(retry) && retry > 0 ? retry : 0,
    )
  }
  if (/^text\/event-stream/i.test(content)) {
    res.writeHead(status, {
      'content-type': 'text/event-stream; charset=utf-8',
      'x-accel-buffering': 'no',
    })
    const filter = streamFilter()
    await pipeline(upstream, filter.stream, res, { signal })
    if (filter.failed()) {
      throw new SplitError('upstream_rejected', 'Magpie reported a stream error.', 502)
    }
    return
  }
  // Validate the JSON envelope before committing status 200. Preserve the
  // original bytes of successful responses, including large numeric IDs.
  const invalid = () => new SplitError('upstream_rejected', 'Invalid or failed Magpie response.', 502)
  let size = 0
  const chunks = []
  for await (const chunk of upstream) {
    size += chunk.length
    if (size > 32 * 1024 * 1024) throw invalid()
    chunks.push(chunk)
  }
  const bytes = Buffer.concat(chunks)
  let data
  try {
    data = JSON.parse(bytes.toString())
  } catch {
    throw invalid()
  }
  if (
    !data || typeof data !== 'object' || Array.isArray(data) || data.error || data.status === 'failed' ||
    data.response?.error || data.type === 'response.failed' || data.type === 'error'
  ) throw invalid()
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.end(bytes)
}

export function createService({ dir, gateway, clock }) {
  let coordinator
  function getMeter() {
    return coordinator ??= new Coordinator(new Ledger(dir), gateway, clock)
  }
  async function handle(req, res) {
    res.setHeader('cache-control', 'no-store')
    res.setHeader('x-content-type-options', 'nosniff')
    const { port } = server.address()
    if (!['127.0.0.1:' + port, 'localhost:' + port].includes(req.headers.host) || req.headers.origin) {
      throw new SplitError('forbidden', 'Local clients only.', 403)
    }
    if (req.method === 'GET' && req.url === '/') {
      let current
      try {
        current = getMeter()
      } catch (e) {
        if (e.code !== 'not_initialized') throw e
      }
      return panel(res, current, port)
    }
    const token = /^Bearer (\S+)$/i.exec(req.headers.authorization || '')?.[1]
    const meter = getMeter()
    const slot = meter.ledger.authenticate(token)
    if (req.method === 'GET' && req.url === '/v1/quota') {
      if (!meter.ledger.locked || meter.updating) await meter.update()
      const snapshot = meter.ledger.snapshot()
      if (snapshot.week?.reset <= meter.clock.now()) {
        throw new SplitError('stale_quota', 'Waiting for the new weekly window.', 503, 5)
      }
      return json(res, 200, quotaView(snapshot, slot))
    }
    if (req.method === 'GET' && req.url === '/v1/models') {
      const models = modelsOf(await meter.account())
      return json(res, 200, {
        object: 'list',
        data: models.map((id) => ({ id, object: 'model', owned_by: 'codex' })),
      })
    }
    if (req.method !== 'POST' || !endpoints.has(req.url)) {
      throw new SplitError('not_found', 'Unknown endpoint.', 404)
    }
    const controller = new AbortController()
    res.on('close', () => {
      if (!res.writableFinished) controller.abort()
    })
    const body = await readBody(req, slot)
    await meter.run(
      token,
      controller.signal,
      (account) => relay(gateway, req.url, account.pin, body, res, controller.signal),
      (account) => requireModel(account, body.model),
    )
  }
  const server = createServer((req, res) => {
    handle(req, res).catch((error) => fail(res, error))
  })
  server.on('close', () => {
    coordinator?.stop()
    coordinator?.ledger.close()
  })
  return server
}
