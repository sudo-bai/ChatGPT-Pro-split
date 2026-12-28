#!/usr/bin/env node
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { Gateway } from './lib/gateway.mjs'
import { Ledger } from './lib/ledger.mjs'
import { Coordinator } from './lib/coord.mjs'
import { quotaView, UNIT } from './lib/meter.mjs'

const help = `ChatGPT pro split · 本机管理
  node cli.mjs accounts                 列出本机 Magpie 中的 Codex 账号
  node cli.mjs init [--account EMAIL]   首次生成 A 和 B，只显示一次。也可填 codex/<ID>
  node cli.mjs select EMAIL             首次绑定前改选账号，也可填 codex/<ID>
  node cli.mjs sync                     向本机 Magpie 确认账号及周窗口，不发模型请求
  node cli.mjs status                   查看本机账本，不联网
  node cli.mjs history                  查看最近 20 次结算
  node cli.mjs rotate A|B               换发并启用指定 Key，保留用量
  node cli.mjs disable A|B              停用指定 Key
  通用选项  --config-dir <Magpie 配置目录>  --json
  网关地址从 MAGPIE_ADDR 读取，默认 127.0.0.1:3425。`

function getGateway() {
  return new Gateway(process.env.MAGPIE_ADDR, process.env.MAGPIE_LOCAL_KEY || process.env.MAGPIE_KEY)
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      'config-dir': { type: 'string' },
      'account': { type: 'string' },
      'json': { type: 'boolean' },
      'help': { type: 'boolean' },
    },
  })
  const [cmd, slot] = positionals
  if (!cmd || values.help || cmd === 'help') return console.log(help)
  const needsSlot = ['rotate', 'disable'].includes(cmd)
  if (
    positionals.length !== (needsSlot || cmd === 'select' ? 2 : 1) ||
    (needsSlot && !['A', 'B'].includes(slot)) || (cmd === 'select' && !slot?.trim()) ||
    (values.account !== undefined && (cmd !== 'init' || !values.account.trim()))
  ) {
    throw new Error(help)
  }
  const xdg = process.env.XDG_CONFIG_HOME || ''
  const base = values['config-dir']
    ? resolve(values['config-dir'])
    : join(isAbsolute(xdg) ? xdg : join(homedir(), '.config'), 'magpie')
  const dir = join(base, 'weekly-split')
  const out = (value, display) => console.log(values.json ? JSON.stringify(value) : display)
  if (cmd === 'accounts') {
    const rows = await getGateway().list('GET', '/v1/magpie/accounts?provider=codex&models=1')
    const list = rows.filter((a) => a.provider === 'codex' && a.kind === 'account')
      .map(({ user, pin, on }) => ({ user, pin, on }))
    return out(
      list,
      list.map((a) => (a.on ? '启用' : '停用') + '  ' + a.user + '  ' + a.pin).join('\n') ||
        '没有 Codex 账号。',
    )
  }
  if (cmd === 'init') {
    const keys = Ledger.init(dir, values.account?.trim() || '')
    return out(
      { dir, ...keys },
      '请立即保存这两把 Key，明文只显示本次。\nA  ' + keys.A + '\nB  ' + keys.B + '\n账本  ' + dir,
    )
  }
  if (!['status', 'history', 'rotate', 'disable', 'sync', 'select'].includes(cmd)) throw new Error(help)
  const db = new Ledger(dir)
  try {
    if (cmd === 'select') {
      const { pin } = await getGateway().account(slot.trim())
      await db.exclusive(() => db.select(pin))
      return out({ pin }, '已选择 ' + pin + '，请运行 node cli.mjs sync 绑定周窗口。')
    }
    if (cmd === 'rotate') {
      const key = db.rotate(slot)
      return out({ [slot]: key }, '新 Key 只显示本次，原用量保留。\n' + slot + '  ' + key)
    }
    if (cmd === 'disable') {
      db.disable(slot)
      return out({ disabled: slot }, slot + ' 已停用。')
    }
    if (cmd === 'history') {
      const log = db.history()
      return out(
        log,
        log.map((e) =>
          [
            new Date(e.readAt).toLocaleString(),
            e.slot,
            '+' + e.delta / UNIT + '%',
            '合计 ' + e.total / UNIT + '%',
          ].join('  ')
        ).join('\n') || '暂无结算。',
      )
    }
    if (cmd === 'sync') await new Coordinator(db, getGateway()).update()
    const state = db.snapshot()
    const enabled = db.enabled()
    const lines = ['账本  ' + dir, '账号  ' + (state.account?.pin || db.selector || '首次同步时确定')]
    const result = { dir, enabled, ...state }
    if (state.week) {
      lines.push(
        '周窗口已用 ' + state.week.used / UNIT + '%  其他用量 ' + state.week.external / UNIT + '%',
        '读取于 ' + new Date(state.week.readAt).toLocaleString() + '  重置于 ' +
          new Date(state.week.reset).toLocaleString(),
      )
      if (state.week.reset <= Date.now()) lines.push('旧窗口已到期，等待上游确认新一周。')
      if (state.pending) lines.push(state.pending.slot + ' 有一笔待结算。')
    } else lines.push('还没有周窗口读数。运行 node cli.mjs sync 读取。')
    for (const key of ['A', 'B']) {
      let line = key + (enabled[key] ? '  已启用' : '  已停用')
      if (state.week) {
        const q = result[key] = quotaView(state, key)
        line += '  已用 ' + q.used + '% / ' + q.limit + '%  剩余 ' + q.remaining + '%'
      }
      lines.push(line)
    }
    out(result, lines.join('\n'))
  } finally {
    db.close()
  }
}

try {
  await main()
} catch (e) {
  console.error('[' + (e.code || 'error') + '] ' + e.message)
  process.exitCode = 1
}
