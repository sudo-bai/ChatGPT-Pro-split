import { Transform } from 'node:stream'
import { StringDecoder } from 'node:string_decoder'

const MAX_EVENT = 16 * 1024 * 1024
const hidden = new Set(['codex.rate_limits', 'codex.response.metadata', 'response.metadata'])
const failure = {
  type: 'server_error',
  code: 'upstream_rejected',
  message: 'Magpie could not complete this request.',
}

// HTTP 200 can carry a stream-level error long after output has started.
// Look at complete SSE events, not TCP chunks, and never interpret model text.
export function streamFilter() {
  const decoder = new StringDecoder('utf8')
  let tail = ''
  let failed = false
  function event(raw) {
    if (raw.length > MAX_EVENT) throw new Error('Oversize event')
    let name = ''
    const data = []
    for (const line of raw.split(/\r?\n/)) {
      if (line.startsWith('event:')) name = line.slice(6).trim()
      if (line.startsWith('data:')) data.push(line.slice(5).trimStart())
    }
    let body
    try {
      body = JSON.parse(data.join('\n'))
    } catch { /* comments, keepalives and [DONE] */ }
    if (hidden.has(name) || hidden.has(body?.type)) return ''
    const rejected = name === 'response.failed' || body?.type === 'response.failed' ||
      body?.response?.error || body?.response?.status === 'failed'
    if (rejected || name === 'error' || body?.type === 'error' || body?.error) {
      failed = true
      if (rejected) {
        return 'event: response.failed\ndata: ' + JSON.stringify({
          type: 'response.failed',
          response: { status: 'failed', error: failure },
        }) + '\n\n'
      }
      return 'event: error\ndata: ' + JSON.stringify({ type: 'error', error: failure }) + '\n\n'
    }
    return raw
  }
  const stream = new Transform({
    transform(chunk, _enc, done) {
      try {
        const text = tail + decoder.write(chunk)
        const separator = /\r?\n\r?\n/g
        let start = 0
        while (separator.exec(text)) {
          const data = event(text.slice(start, separator.lastIndex))
          if (data) this.push(data)
          start = separator.lastIndex
        }
        tail = text.slice(start)
        if (tail.length > MAX_EVENT) throw new Error('Oversize event')
        done()
      } catch (e) {
        done(e)
      }
    },
    flush(done) {
      try {
        done(null, event(tail + decoder.end()))
      } catch (e) {
        done(e)
      }
    },
  })
  return { stream, failed: () => failed }
}
