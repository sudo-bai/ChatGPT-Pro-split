import { DatabaseSync } from 'node:sqlite'
import { createHash, randomBytes } from 'node:crypto'
import { chmodSync, closeSync, existsSync, lstatSync, mkdirSync, openSync } from 'node:fs'
import { join } from 'node:path'
import { SplitError } from './errors.mjs'
import { available, newWindow, reconcile, UNIT } from './meter.mjs'

const filename = (dir) => join(dir, 'ledger.sqlite')
const makeKey = () => 'sk-ws-' + randomBytes(32).toString('base64url')
const digest = (token) => createHash('sha256').update(token).digest('hex')
const badKey = () => new SplitError('invalid_api_key', 'Invalid or disabled split key.', 401)

function privatePath(path, directory = false) {
  const info = lstatSync(path)
  const suitable = directory ? info.isDirectory() : info.isFile() && info.nlink === 1
  if (!suitable || (process.getuid && info.uid !== process.getuid())) {
    throw new SplitError(
      'unsafe_path',
      'Expected a private ledger directory and regular database files.',
    )
  }
  if (process.platform !== 'win32' && (info.mode & 0o077)) chmodSync(path, directory ? 0o700 : 0o600)
}

function checkSlot(slot) {
  if (slot !== 'A' && slot !== 'B') throw new Error('Choose A or B.')
}

const natural = (n) => Number.isSafeInteger(n) && n >= 0
const timestamp = (n) => natural(n) && Number.isFinite(new Date(n).getTime())

function validState(state) {
  if (!state || typeof state !== 'object') return false
  const { account, week: w, pending: p } = state
  if (w === null) return account === null && p === null
  if (
    !w || typeof account?.user !== 'string' || !account.user ||
    typeof account.pin !== 'string' || !account.pin.startsWith('codex/')
  ) return false
  if (
    ![w.A, w.B, w.used, w.external, w.unseen?.A, w.unseen?.B].every(natural) ||
    w.used !== w.A + w.B + w.external || w.used > 100 * UNIT ||
    !natural(w.tick) || w.tick < 1 || UNIT % w.tick !== 0 ||
    !timestamp(w.reset) || !timestamp(w.readAt) || w.reset <= w.readAt
  ) return false
  if (p === null) return true
  return ['A', 'B'].includes(p?.slot) && timestamp(p.started) &&
    (p.after === null || (typeof p.success === 'boolean' && timestamp(p.after) && p.after >= p.started))
}

function ensureState(state) {
  if (!validState(state)) {
    throw new SplitError('invalid_ledger', 'Inconsistent quota ledger. Restore a known-good backup.')
  }
  return state
}

export class Ledger {
  static init(dir, selector = '') {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    privatePath(dir, true)
    const file = filename(dir)
    try {
      closeSync(openSync(file, 'wx', 0o600))
    } catch (e) {
      if (e.code === 'EEXIST') {
        throw new SplitError('already_initialized', 'Ledger exists. Use rotate to replace a key.')
      }
      throw e
    }
    const db = new DatabaseSync(file)
    const keys = { A: makeKey(), B: makeKey() }
    try {
      db.exec(`BEGIN IMMEDIATE;
        CREATE TABLE config(id INTEGER PRIMARY KEY CHECK(id=1), selector TEXT NOT NULL) STRICT;
        CREATE TABLE keys(slot TEXT PRIMARY KEY CHECK(slot IN ('A','B')), digest TEXT UNIQUE) STRICT;
        CREATE TABLE meter(id INTEGER PRIMARY KEY CHECK(id=1), state TEXT NOT NULL) STRICT;
        INSERT INTO meter VALUES (1,'{"account":null,"week":null,"pending":null}');
        CREATE TABLE events(id INTEGER PRIMARY KEY, readAt INTEGER, slot TEXT, delta INTEGER,
          total INTEGER, reset INTEGER, deltaA INTEGER, deltaB INTEGER) STRICT;`)
      db.prepare('INSERT INTO config VALUES (1,?)').run(selector)
      const insert = db.prepare('INSERT INTO keys VALUES (?,?)')
      for (const slot of ['A', 'B']) insert.run(slot, digest(keys[slot]))
      db.exec('PRAGMA user_version=1; COMMIT;')
    } finally {
      db.close()
    }
    return keys
  }

  constructor(dir) {
    const file = filename(dir)
    if (!existsSync(file)) throw new SplitError('not_initialized', 'Run cli.mjs init first.')
    privatePath(dir, true)
    privatePath(file)
    const gate = join(dir, 'gate.sqlite')
    try {
      closeSync(openSync(gate, 'wx', 0o600))
    } catch (e) {
      if (e.code !== 'EEXIST') throw e
    }
    privatePath(gate)
    const db = new DatabaseSync(file)
    try {
      db.exec('PRAGMA busy_timeout=1500; PRAGMA synchronous=FULL; PRAGMA trusted_schema=OFF;')
      if (
        db.prepare('PRAGMA user_version').get().user_version !== 1 ||
        db.prepare('PRAGMA quick_check').get().quick_check !== 'ok'
      ) throw new Error('Invalid ledger.')
      this.gate = new DatabaseSync(gate)
      this.gate.exec('PRAGMA busy_timeout=0')
      this.db = db
    } catch (e) {
      this.gate?.close()
      db.close()
      throw e
    }
  }

  close() {
    this.gate.close()
    this.db.close()
  }

  // A separate SQLite write lock spans the async call, but not a ledger
  // transaction. The durable pending owner must survive a host crash.
  async exclusive(fn) {
    const busy = () => new SplitError('busy', 'Another request owns the quota meter.', 503, 2)
    if (this.locked) throw busy()
    try {
      this.gate.exec('BEGIN IMMEDIATE')
    } catch (e) {
      if (/locked|busy/i.test(e.message)) throw busy()
      throw e
    }
    this.locked = true
    try {
      return await fn()
    } finally {
      this.locked = false
      this.gate.exec('ROLLBACK')
    }
  }

  // The CLI can correct an unbound selector while the host is running.
  get selector() {
    return this.db.prepare('SELECT selector FROM config WHERE id=1').get().selector
  }

  select(pin) {
    this.change((state) => {
      if (state.account) {
        throw new SplitError('account_bound', 'This ledger is already bound to one account.')
      }
      this.db.prepare('UPDATE config SET selector=? WHERE id=1').run(pin)
    })
  }

  snapshot() {
    const raw = this.db.prepare('SELECT state FROM meter WHERE id=1').get()?.state
    let state
    try {
      state = JSON.parse(raw)
    } catch {
      state = null
    }
    return ensureState(state)
  }

  history() {
    return this.db.prepare(
      'SELECT readAt,slot,delta,total,reset,deltaA,deltaB FROM events ORDER BY id DESC LIMIT 20',
    ).all()
  }

  change(fn) {
    if (!this.locked) throw new Error('Meter lock required.')
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const state = this.snapshot()
      fn(state)
      this.db.prepare('UPDATE meter SET state=? WHERE id=1').run(JSON.stringify(ensureState(state)))
      this.db.exec('COMMIT')
      return state
    } catch (e) {
      this.db.exec('ROLLBACK')
      throw e
    }
  }

  sync({ pin, user }, reading) {
    return this.change((state) => {
      if (
        state.account &&
        (pin !== state.account.pin || user.toLowerCase() !== state.account.user.toLowerCase())
      ) {
        throw new SplitError('account_changed', 'Bound account changed. Check Magpie.')
      }
      state.account = { pin, user }
      const next = reconcile(state.week, reading, state.pending)
      const rollover = newWindow(state.week, reading)
      const delta = next.used - (rollover ? 0 : state.week.used)
      const deltaA = rollover ? 0 : next.A - state.week.A
      const deltaB = rollover ? 0 : next.B - state.week.B
      const owner = rollover
        ? 'baseline'
        : deltaA && deltaB
        ? 'mixed'
        : state.pending?.slot || 'external'
      if (rollover || state.pending || delta) {
        this.db.prepare(
          'INSERT INTO events(readAt,slot,delta,total,reset,deltaA,deltaB) VALUES (?,?,?,?,?,?,?)',
        )
          .run(next.readAt, owner, delta, next.used, next.reset, deltaA, deltaB)
        this.db.exec('DELETE FROM events WHERE id <= (SELECT MAX(id)-2000 FROM events)')
      }
      state.week = next
      state.pending = null
    })
  }

  checkLimit(slot, now, week = this.snapshot().week) {
    if (week && week.reset > now && available(week, slot) <= 0) {
      const retry = Math.max(1, Math.ceil((week.reset - now) / 1000))
      const at = new Date(week.reset).toISOString()
      throw new SplitError(
        'weekly_quota_exhausted',
        'Weekly quota exhausted. Reset at ' + at,
        429,
        retry,
      )
    }
  }

  begin(token, now) {
    return this.change((state) => {
      const slot = this.authenticate(token)
      if (state.pending || !state.week || state.week.reset <= now) {
        throw new SplitError('pending_quota', 'Quota is not settled.', 503, 5)
      }
      this.checkLimit(slot, now, state.week)
      state.pending = { slot, started: now, after: null }
    })
  }

  finish(after, success = false) {
    return this.change((state) => {
      Object.assign(state.pending, { after, success })
    })
  }

  authenticate(token) {
    if (typeof token !== 'string' || !/^sk-ws-[\w-]{43}$/.test(token)) throw badKey()
    const row = this.db.prepare('SELECT slot FROM keys WHERE digest=?').get(digest(token))
    if (!row) throw badKey()
    return row.slot
  }

  rotate(slot) {
    checkSlot(slot)
    const key = makeKey()
    if (this.db.prepare('UPDATE keys SET digest=? WHERE slot=?').run(digest(key), slot).changes !== 1) {
      throw new Error('Missing slot.')
    }
    return key
  }

  disable(slot) {
    checkSlot(slot)
    this.db.prepare('UPDATE keys SET digest=NULL WHERE slot=?').run(slot)
  }

  enabled() {
    return Object.fromEntries(
      this.db.prepare('SELECT slot, digest IS NOT NULL AS active FROM keys')
        .all().map((row) => [row.slot, Boolean(row.active)]),
    )
  }
}
