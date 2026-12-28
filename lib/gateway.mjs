import { invalidKey } from './native.mjs'
import { request } from 'node:http'
import { findAccount, parseCard, requirePro } from './cards.mjs'
import { SplitError } from './errors.mjs'

const unavailable = () =>
  new SplitError(
    'gateway_unavailable',
    'Could not read the local Magpie gateway. Check its address, key and account.',
    503,
    10,
  )

export class Gateway {
  constructor(addr = '127.0.0.1:3425', key = '') {
    const target = /^(127\.0\.0\.1|localhost|0\.0\.0\.0|\[::1\]|\[::\]):([0-9]{1,5})$/.exec(addr)
    if (!target || +target[2] < 1 || +target[2] > 65535) {
      throw new Error('Use a loopback Magpie address such as 127.0.0.1:3425.')
    }
    this.hostname = target[1].startsWith('[') ? '::1' : '127.0.0.1'
    this.port = Number(target[2])
    this.auth = key ? { authorization: 'Bearer ' + key } : {}
  }

  // Never inherit client headers, follow redirects or consult HTTP_PROXY.
  send(method, path, headers, data, signal) {
    return new Promise((resolve, reject) => {
      const req = request({
        hostname: this.hostname,
        port: this.port,
        method,
        path,
        agent: false,
        signal,
        headers: { ...this.auth, ...headers, 'accept-encoding': 'identity' },
      }, resolve)
      req.on('error', reject)
      req.end(data)
    })
  }

  // Model calls carry the selected native gateway key so Magpie applies its
  // own authentication, rotation, access and usage rules.
  caller(token) {
    return { authorization: 'Bearer ' + token }
  }

  async me(token) {
    return this.json('GET', '/v1/magpie/me', this.caller(token))
  }

  async list(method, path) {
    const { data } = await this.json(method, path)
    if (!Array.isArray(data)) throw unavailable()
    return data
  }

  async json(method, path, caller) {
    try {
      const res = await this.send(
        method,
        path,
        { accept: 'application/json', ...caller },
        null,
        AbortSignal.timeout(32_000),
      )
      if (res.statusCode !== 200) {
        res.destroy()
        if (caller && res.statusCode === 401) throw invalidKey()
        if (caller && res.statusCode === 403) {
          throw new SplitError('key_required', 'Check Magpie gateway key requirements.', 403)
        }
        throw unavailable()
      }
      const chunks = []
      let size = 0
      for await (const chunk of res) {
        size += chunk.length
        if (size > 8 * 1024 * 1024) throw unavailable()
        chunks.push(chunk)
      }
      const result = JSON.parse(Buffer.concat(chunks).toString())
      if (!result || typeof result !== 'object') throw unavailable()
      return result
    } catch (error) {
      if (error instanceof SplitError) throw error
      throw unavailable()
    }
  }

  async account(selector) {
    const account = findAccount(
      await this.list('GET', '/v1/magpie/accounts?provider=codex&models=1'), selector,
    )
    if (account.plan != null && account.plan !== '') requirePro(account.plan)
    return account
  }

  async read(user, now) {
    const rows = await this.list(
      'POST',
      '/v1/magpie/quotas/refresh?provider=codex&user=' + encodeURIComponent(user),
    )
    return parseCard(rows, user, now())
  }

  post(path, pin, body, signal, callerToken) {
    const data = Buffer.from(JSON.stringify(body))
    return this.send(
      'POST',
      path,
      {
        ...(callerToken ? this.caller(callerToken) : {}),
        'content-type': 'application/json',
        'content-length': data.length,
        accept: body.stream ? 'text/event-stream' : 'application/json',
        'x-magpie-account': encodeURIComponent(pin).replace('%2F', '/'),
      },
      data,
      signal,
    )
  }
}
