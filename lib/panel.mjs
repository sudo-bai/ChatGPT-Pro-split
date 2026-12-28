import { readFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { quotaView, UNIT } from './meter.mjs'

const css = readFileSync(new URL('./panel.css', import.meta.url), 'utf8')
const pct = (n) =>
  n > 0 && n < 0.01 ? '＜0.01%' : n < 100 && n > 99.99 ? '＞99.99%' : Number(n.toFixed(2)) + '%'
const time = (stamp) =>
  `<time datetime="${new Date(stamp).toISOString()}">${new Date(stamp).toISOString()}</time>`
const mark = `<svg width="34" height="34" viewBox="0 0 34 34" aria-hidden="true">
 <rect width="34" height="34" rx="10" fill="#124b40"/>
 <path d="M9 10h7v14H9z" fill="#7fdfb7"/><path d="M19 10h6v14h-6z" fill="#fff"/>
</svg>`
const refresh =
  `<svg width="15" height="15" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
 <path d="M16 7a6.6 6.6 0 1 0 .3 5M16 3v4h-4"/>
</svg>`

function tile(state, key, enabled, expired) {
  const q = quotaView(state, key)
  const status = !enabled
    ? '已停用'
    : expired
    ? '等待新周期'
    : q.pending
    ? '待结算'
    : q.remaining <= 0
    ? '已用完'
    : '可用'
  const filled = q.limit ? Math.min(100, 100 * q.used / q.limit) : 100
  return `<article class="tile ${key}">
    <div class="row"><h2><i></i>Key ${key}</h2><span class="badge ${
    status === '可用' ? '' : 'paused'
  }">${status}</span></div>
    <div class="metric">${expired ? '—' : pct(q.remaining)} <small>剩余</small></div>
    <div class="bar"><div style="width:${filled}%"></div></div>
    <div class="row fine"><span>已记账 <b>${pct(q.used)}</b></span><span>本周上限 <b>${
    pct(q.limit)
  }</b></span></div>
  </article>`
}

function activity(events) {
  const names = {
    A: 'Key A',
    B: 'Key B',
    external: '其他用量',
    mixed: '估算分摊',
    baseline: '周期初始读数',
  }
  const rows = events.slice(0, 8).map((e) =>
    `<tr>
    <td>${time(e.readAt)}</td><td class="${e.slot === 'A' ? 'A' : e.slot === 'B' ? 'B' : ''}"><i></i>${
      names[e.slot] || '其他'
    }</td>
    <td>+${pct(e.delta / UNIT)}${
      e.slot === 'mixed'
        ? '<br><small>A +' + pct(e.deltaA / UNIT) + '<br>B +' + pct(e.deltaB / UNIT) + '</small>'
        : ''
    }</td><td>${pct(e.total / UNIT)}</td>
  </tr>`
  ).join('')
  return `<section class="log"><h2>最近结算</h2><div class="scroll"><table>
    <thead><tr><th>读取时间</th><th>归属</th><th>本次变化</th><th>整周已用</th></tr></thead>
    <tbody>${rows}</tbody></table></div></section>`
}

function contents(meter) {
  const state = meter?.ledger.snapshot()
  const week = state?.week
  if (!week) {
    return `<section class="empty">
    <h2>${meter ? '等待第一次额度同步' : '还没有本地账本'}</h2>
    <p>在插件目录中运行以下命令。${
      meter ? '同步只读取额度，不发起模型调用。' : '两把 Key 只在初始化时显示一次，请立即分别保存。'
    }</p>
    <pre>${meter ? '' : 'node cli.mjs init\n'}node cli.mjs sync</pre>
    <p>完成后，点击右上角的“刷新账本”。</p>
  </section>`
  }
  const now = meter.clock.now()
  const expired = now >= week.reset
  const pending = state.pending
  const status = expired
    ? '旧周期已到期。下次同步确认新窗口后，额度才会更新。'
    : meter.lastError
    ? '最近同步失败，下面是最后一次读数。请运行 node cli.mjs sync 检查。'
    : pending
    ? ('Key ' + (pending.slot === 'A' ? 'A' : 'B') +
      ' 待结算。请求结束后会等上游更新，下一笔请求将排队。')
    : now - week.readAt > 35_000
    ? '这是账本快照。下一次调用前将重新检查上游额度。'
    : ''
  const enabled = meter.ledger.enabled()
  const used = week.used / UNIT
  return `${status ? '<aside>' + status + '</aside>' : ''}
    <section class="overview">
      <div class="top">
        <div><div class="sub">本周总剩余</div><div class="balance">${
    expired ? '—' : pct(100 - used)
  }</div></div>
        <div class="right"><div class="sub">上游重置时间</div><div class="reset">${
    time(week.reset)
  }</div></div>
      </div>
      <div class="meter" aria-label="周额度已用 ${pct(used)}">
        <span class="A" style="width:${week.A / UNIT}%"></span>
        <span class="B" style="width:${week.B / UNIT}%"></span>
        <span style="width:${week.external / UNIT}%"></span>
      </div>
      <div class="legend fine"><span class="A"><i></i>A 已用 ${pct(week.A / UNIT)}</span>
        <span class="B"><i></i>B 已用 ${pct(week.B / UNIT)}</span>
        <span><i></i>其他用量 ${pct(week.external / UNIT)}</span>
        <span class="stamp">读取于 ${time(week.readAt)}</span>
      </div>
    </section>
    <div class="tiles">${tile(state, 'A', enabled.A, expired)}${
    tile(state, 'B', enabled.B, expired)
  }</div>
    <p class="note">百分比以整周额度为基准，页面最多显示两位小数。初始和空闲时发现的其他用量由两份额度均摊。上游取整、延迟或同时在别处使用会影响归属。</p>
    ${activity(meter.ledger.history())}`
}

// Render a read-only snapshot. No account name, pin, key, model request
// or upstream response is embedded in the document, even on localhost.
export function panel(res, meter, port) {
  const body = contents(meter)
  const nonce = randomBytes(18).toString('base64')
  res.writeHead(200, {
    'content-type': 'text/html; charset=utf-8',
    'referrer-policy': 'no-referrer',
    'content-security-policy': "default-src 'none'; script-src 'nonce-" + nonce +
      "'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'",
  })
  res.end(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>ChatGPT pro split · Magpie</title><style>${css}</style></head>
    <body><main>
    <header><div>${mark}<h1>ChatGPT pro split</h1></div><button type="button" id="reload">${refresh}刷新账本</button></header>
    ${body}
    <footer><span>Magpie · Codex</span><code>http://127.0.0.1:${port}/v1</code></footer>
    </main>
    <script nonce="${nonce}">
      const format = new Intl.DateTimeFormat('zh-CN',{month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'})
      for (const el of document.querySelectorAll('time')) {
        const date = new Date(el.dateTime)
        el.textContent = format.format(date)
        el.title = date.toLocaleString()
      }
      document.getElementById('reload').onclick = () => location.reload()
      if (document.querySelector('aside')?.textContent.includes('待结算')) {
        setTimeout(() => { if (!document.hidden) location.reload() }, 10000)
      }
    </script></body></html>`)
}
