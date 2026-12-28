#!/usr/bin/env node
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { Ledger } from './lib/ledger.mjs'
import { quotaView, UNIT } from './lib/meter.mjs'

const help = `ChatGPT pro split · 本机账本
  请从 Magpie 侧栏选择 Codex 账号和两把已有的网关 Key。保存时自动同步。
  node cli.mjs status                   查看本机账本，不联网
  node cli.mjs history                  查看最近 20 次结算
  仅对尚未迁移的 v1 账本保留 rotate A|B 和 disable A|B
  通用选项  --config-dir <Magpie 配置目录>  --json`

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      'config-dir': { type: 'string' },
      'json': { type: 'boolean' },
      'help': { type: 'boolean' },
    },
  })
  const [cmd, slot] = positionals
  if (!cmd || values.help || cmd === 'help') return console.log(help)
  const needsSlot = ['rotate', 'disable'].includes(cmd)
  if ((!needsSlot && !['status', 'history'].includes(cmd)) ||
      positionals.length !== (needsSlot ? 2 : 1) ||
      (needsSlot && !['A', 'B'].includes(slot))) throw new Error(help)
  const xdg = process.env.XDG_CONFIG_HOME || ''
  const base = values['config-dir']
    ? resolve(values['config-dir'])
    : join(isAbsolute(xdg) ? xdg : join(homedir(), '.config'), 'magpie')
  const dir = join(base, 'weekly-split')
  const out = (value, display) => console.log(values.json ? JSON.stringify(value) : display)
  const db = new Ledger(dir)
  try {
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
    } else lines.push('还没有周窗口读数。请在 Magpie 侧栏刷新账本。')
    for (const key of ['A', 'B']) {
      let line = key + (db.native ? (enabled[key] ? '  已绑定' : '  未绑定') : (enabled[key] ? '  已启用' : '  已停用'))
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
