import { setTimeout as delay } from 'node:timers/promises'
import { SplitError } from './errors.mjs'

const clock = {
  now: Date.now,
  schedule: (cb, ms) => setTimeout(cb, ms).unref(),
  wait: (ms, signal) => delay(ms, undefined, { signal }),
}

// Magpie throttles per-account refreshes to once every 30 seconds.
// An HTTP 200 before then can contain the exact same card as before.
const refreshGap = 30_250
const postDelay = 3_000

export class Coordinator {
  constructor(ledger, gateway, time = clock) {
    this.ledger = ledger
    this.gateway = gateway
    this.clock = time
    this.tail = Promise.resolve()
    this.waiting = new Set()
  }

  stop() {
    clearTimeout(this.timer)
  }

  account() {
    const selector = this.ledger.snapshot().account?.pin || this.ledger.selector
    return this.gateway.account(selector)
  }

  async toggle(enabled) {
    if (!enabled) {
      this.ledger.pause(this.clock.now())
      return
    }
    await this.ledger.exclusive(async () => {
      const { pausedAt } = this.ledger.snapshot()
      if (pausedAt !== undefined) await this.settle(undefined, pausedAt)
    })
  }

  async settle(signal, resumeFrom) {
    const { now, wait } = this.clock
    let { week, pending } = this.ledger.snapshot()
    // Do not resume from the pre-pause quota card, even within its TTL.
    const freshAt = resumeFrom === undefined ? 0 : Math.max(now(), resumeFrom + 1, week.readAt + 1)
    if (pending && !pending.after) {
      // A crashed owner lost its lock. Do not trust the pre-crash reading.
      pending = this.ledger.finish(now() + refreshGap).pending
    }
    if (pending) {
      const due = Math.max(pending.after, week.readAt + refreshGap)
      if (due > now()) await wait(due - now(), signal)
    }
    let account = await this.account()
    let reading = await this.gateway.read(account.user, now)
    // Another Magpie quota refresh can land during a long stream. Wait
    // for that card's cooldown once. Never retry the model request.
    const due = Math.max(freshAt, pending?.after || 0)
    if (reading.readAt < due && reading.readAt + refreshGap > now()) {
      await wait(reading.readAt + refreshGap - now(), signal)
      account = await this.account()
      reading = await this.gateway.read(account.user, now)
    }
    if (reading.readAt < freshAt) {
      throw new SplitError('stale_quota', 'Wait for a new Pro quota reading before resuming.', 503, 5)
    }
    this.ledger.sync(account, reading, undefined, resumeFrom)
    this.lastError = null
    return account
  }

  update() {
    if (this.updating) return this.updating
    this.updating = this.ledger.exclusive(() => this.settle())
      .finally(() => {
        this.updating = null
      })
    return this.updating
  }

  schedule({ pending, week }) {
    this.stop()
    const due = Math.max(pending.after, week.readAt + refreshGap)
    this.timer = this.clock.schedule?.(async () => {
      if (this.ledger.locked || this.waiting.size) return
      try {
        await this.update()
      } catch (error) {
        // Keep the pending owner for the next foreground refresh.
        this.lastError = error.code || 'meter_failed'
      }
    }, Math.max(0, due - this.clock.now()))
  }

  async run(token, signal, forward, validate) {
    const slot = this.ledger.authenticate(token)
    this.ledger.checkLimit(slot, this.clock.now())
    if (this.waiting.has(slot)) {
      throw new SplitError('busy', 'A request for this key is already waiting.', 503, 5)
    }
    this.waiting.add(slot)
    const result = this.tail.then(() => {
      this.waiting.delete(slot)
      signal.throwIfAborted()
      return this.turn(token, signal, forward, validate)
    })
    this.tail = result.catch(() => {})
    return await result
  }

  async turn(token, signal, forward, validate) {
    if (this.updating) await this.updating
    return this.ledger.exclusive(async () => {
      this.ledger.authenticate(token)
      const account = await this.settle(signal)
      signal.throwIfAborted()
      await validate?.(account)
      signal.throwIfAborted()
      this.ledger.begin(token, this.clock.now())
      let success = false
      try {
        const result = await forward(account)
        success = !signal.aborted
        return result
      } finally {
        const quiet = success ? postDelay : refreshGap
        this.schedule(this.ledger.finish(this.clock.now() + quiet, success))
      }
    })
  }
}
