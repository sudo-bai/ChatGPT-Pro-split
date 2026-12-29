import { readFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { quotaView, UNIT } from './meter.mjs'

const client = readFileSync(new URL('./panel-client.js', import.meta.url), 'utf8')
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
    <div class="row"><h2><i></i>Key ${key}</h2><span id="badge${key}" class="badge ${
    status === '可用' ? '' : 'paused'
  }">${status}</span></div>
    <p class="keyname" id="name${key}"></p>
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
  if (!week) return ''
  const now = meter.clock.now()
  const expired = now >= week.reset
  const pending = state.pending
  const status = expired
    ? '旧周期已到期。下次同步确认新窗口后，额度才会更新。'
    : meter.lastError
    ? '最近同步失败，下面是最后一次读数。请刷新账本重试。'
    : pending
    ? ('Key ' + (pending.slot === 'A' ? 'A' : 'B') +
      ' 待结算。请求结束后会等上游更新，下一笔请求将排队。')
    : now - week.readAt > 35_000
    ? '这是账本快照。下一次调用前将重新检查上游额度。'
    : ''
  const enabled = meter.ledger.enabled()
  const splitEnabled = state.pausedAt === undefined
  const used = week.used / UNIT
  return `${!splitEnabled ? '<aside>额度切分已暂停。两个 Key 的新请求都会被拒绝，重新开启前会再次确认 Pro 套餐和周额度。</aside>' : ''}
    ${status ? '<aside>' + status + '</aside>' : ''}
    <section id="overview" class="overview">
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
    <div class="tiles">${tile(state, 'A', enabled.A && splitEnabled, expired)}${
    tile(state, 'B', enabled.B && splitEnabled, expired)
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
    'content-security-policy': "default-src 'none'; connect-src 'self'; script-src 'nonce-" + nonce +
      "'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'",
  })
  res.end(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>ChatGPT pro split · Magpie</title><style>${css}</style></head>
    <body><main>
    <header><div>${mark}<h1>ChatGPT pro split</h1></div><button type="button" id="reload">${refresh}刷新账本</button></header>
    <aside id="notice" role="alert" hidden></aside>
    <p id="local" class="note">本机只读视图。请在 Magpie 侧栏打开插件，选择账号和两把网关 Key。</p>
    <details id="nativeReview" hidden>
      <summary>原网关 /v1 · Key 权限与预算 <span class="review-tag">只读</span></summary>
      <div class="review-body">
        <p>用两把已有的 Key 核对 Codex 账号、模型和周预算。检查不修改网关，不发起模型请求。</p>
        <div class="pair">
          <label class="A"><i></i>Key A<select id="reviewA"></select></label>
          <label class="B"><i></i>Key B<select id="reviewB"></select></label>
        </div>
        <div class="actions">
          <button type="button" id="inspect" disabled>检查原网关权限</button>
          <button type="button" id="reviewList">刷新 Key</button>
        </div>
        <div id="inspection" role="status" aria-live="polite" hidden></div>
        <p class="fine">两人使用需各自授权。请在「网关 → 网关 Key」管理权限。此处只检查配置。要切分同一个 Pro，请在下方绑定专用 Key。</p>
      </div>
    </details>
    <div class="split-control" id="controls" hidden>
      <div><h2>Pro 周额度切分 <span id="mode"></span></h2>
        <p id="switchNote" class="fine" role="status">仅限 ChatGPT Pro。绑定后可随时暂停。</p></div>
      <button type="button" role="switch" id="toggle" aria-label="额度切分" aria-checked="false"
        aria-describedby="switchNote" disabled></button>
    </div>
    <details id="setup" hidden>
      <summary>绑定账号与 A/B 网关 Key</summary>
      <div id="form">
        <p>个人 Pro 仅限本人使用。将本周剩余额度平均分给自己的两个客户端，新周各占 50%。</p>
        <label>Codex 账号与订阅等级<select id="account"></select></label>
        <div class="pair">
          <label class="A"><i></i>Key A · 50%<select id="a"></select></label>
          <label class="B"><i></i>Key B · 50%<select id="b"></select></label>
        </div>
        <label>接入方式<select id="route">
          <option value="local">本机入口 · 保留原权限</option>
          <option value="direct">原网关 /v1 · 创建 A/B 供应商</option>
        </select></label>
        <p class="fine" id="directWarning" hidden>仅选两把专用 Key。保存会覆盖模型权限，分别限制到 chatgpt-pro-a/* 和 chatgpt-pro-b/*，并关闭 MCP、记忆、全局用量、额度可见性和签发权限。暂停或卸载不会恢复权限。仅限本人设备。</p>
        <p id="hint" role="status" hidden></p>
        <p id="legacy" hidden>迁移会立即停用两把旧插件 Key，保留本周用量和历史。请先备份账本。</p>
        <p class="fine">支持自定义和自动生成的网关 Key，可混合绑定。列表标注的是 Key ID 末六位。请在「网关 → 网关 Key」管理密钥，选择已启用、非临时且可调用模型的 Key。更换 Key 会保留原份额的用量。</p>
        <div class="actions">
          <button type="button" id="save" disabled>开启五五分账</button>
          <button type="button" id="list">刷新列表</button>
        </div>
      </div>
    </details>
    ${body}
    ${meter?.ledger.snapshot().directPending ? '<aside>原网关权限配置未完成，请检查并重新保存。</aside>' : meter?.ledger.snapshot().direct ? `
    <footer><span>原网关 · A/B 分账</span><code>HTTPS /v1</code></footer>
    <p class="fine">沿用 Magpie 网关地址。Key A 选择 chatgpt-pro-a/ 下的模型，Key B 选择 chatgpt-pro-b/ 下的模型。完整 ID 见 GET /v1/models。</p>` : `
    <footer><span>切分入口 · 仅限本机</span><code>http://127.0.0.1:${port}/v1</code></footer>
    <p class="fine">公司电脑要沿用原地址，请在绑定设置中选择「原网关 /v1」。</p>`}
    </main>
    <script nonce="${nonce}">${client}</script></body></html>`)
}
