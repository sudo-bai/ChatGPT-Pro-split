const el = (id) => document.getElementById(id)
const proof = location.hash.slice(1)
const admin = /^[a-f0-9]{64}$/.test(proof)
const format = new Intl.DateTimeFormat('zh-CN', {
  month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
})
for (const item of document.querySelectorAll('time')) {
  const date = new Date(item.dateTime)
  item.textContent = format.format(date)
  item.title = date.toLocaleString()
}

const messages = {
  no_models: '请先在 Magpie 中刷新所选 Codex 账号的模型。',
  direct_incomplete: '配置未完成，绑定可能已保存，部分权限可能已修改。请先停用这两把 Key，核对后刷新并重新保存。',
  dedicated_keys: '请选择两把无预算、无别名且允许全部 Codex 模型的专用 Key。',
  gateway_unavailable: '暂时无法读取 Magpie 账号或额度，请检查网关和账号登录状态。',
  key_list_unavailable: '无法读取网关 Key 列表，请检查 Magpie 版本和插件宿主。',
  permissions_unavailable: '无法确认原网关权限，请刷新 Key 后重试。',
  permissions_unsupported: '有复杂的账号、模型或别名规则，请在 Magpie 网关的 Key 详情中逐项核对。',
  account_ambiguous: '账号名称有重复、已停用或无法对应到唯一登录。请在 Magpie 核对。',
  privileged_key: '所选 Key 有管理权限，请换用普通 Key。',
  key_group_unsupported: '所选 Key 属于权限组，请在 Magpie 核对组内共享的设置。',
  account_changed: '当前账本已绑定其他账号，不能更换。',
  pro_required: '已检测到这不是 ChatGPT Pro 订阅，额度切分只对 Pro 开放。',
  plan_unavailable: 'Magpie 暂时没有提供可确认的订阅等级，无法启用额度切分。',
  split_disabled: '额度切分已暂停，请在 Magpie 插件面板中重新开启。',
  account_unavailable: '请在 Magpie 中启用一个可唯一识别的 Codex 账号。',
  invalid_pair: '请选择两把不同的有效网关 Key，不能互换 A、B。',
  bindings_changed: '绑定已变动，请刷新后再试。',
  no_card: '找不到这个账号的唯一额度卡片，请检查 Magpie 的额度页。',
  no_week: '没有找到唯一的七天额度窗口，暂时不能切分。',
  quota_unavailable: '暂时无法确认额度，请稍后再试。',
  stale_quota: '读数已过期，请稍后重试。',
  account_held: '账号暂不可用，请检查 Magpie 的额度页。',
  busy: '有请求尚未结算，稍后再试。',
  forbidden: '面板授权已变化，请从 Magpie 重新打开。',
}

async function command(action, data = {}) {
  const response = await fetch('panel', {
    method: 'POST', credentials: 'omit', redirect: 'error', cache: 'no-store',
    headers: { 'Content-Type': 'text/plain' },
    body: JSON.stringify({ action, proof, ...data }),
  })
  const result = await response.json()
  if (!response.ok) throw new Error(messages[result.error?.code] || '操作未完成，请检查网关和账本状态。')
  return result
}

function say(message) {
  el('notice').hidden = !message
  el('notice').textContent = message
}

function report(error) {
  say(error instanceof TypeError ? '面板正在连接 Magpie，请稍后刷新。' : error.message)
}

function choices(target, items, placeholder, selected) {
  target.replaceChildren(new Option(placeholder, ''))
  for (const [text, value] of items) target.add(new Option(text, value))
  if (selected && items.some(([, value]) => value === selected)) target.value = selected
}

function limitText(limit) {
  if (limit.kind === 'none') return '未设置原生预算'
  if (limit.kind === 'multiple') return '有多条限制，请在网关核对'
  if (limit.kind === 'unknown') return '无法识别周预算，请在网关核对'
  const state = limit.spent ? ' · 已停止' : ''
  if (limit.kind === 'stop') {
    const scope = { all: '全部模型', codex: 'Codex 模型', custom: '指定模型' }[limit.scope]
    return '账号总用量到 ' + limit.percent + '% 时停用' + scope + state
  }
  const scope = { all: '统计全部模型', codex: '只统计 Codex', custom: '只统计指定模型' }[limit.scope]
  const caps = []
  if (limit.tokens) caps.push(limit.tokens.toLocaleString('zh-CN') + ' tokens')
  if (limit.cost) caps.push('估算费用 $' + limit.cost.toFixed(2))
  const cycle = limit.kind === 'accountWeek' ? ' · 跟随账号周重置 · ' : ' · 每自然周 '
  return scope + cycle + caps.join(' / ') + state
}

function showInspection({ accounts, owner, second, extra, limits }) {
  const result = el('inspection')
  result.replaceChildren()
  function line(text, warning = false) {
    const p = document.createElement('p')
    p.textContent = text
    if (warning) p.className = 'warning'
    result.append(p)
  }
  line({
    unrestricted: '至少一把 Key 没有限定账号，可能使用同一个 Codex 登录。',
    same: '两把 Key 指向同一个 Codex 登录。个人订阅仅限本人使用。',
    separate: '两把 Key 分别指定了不同的 Codex 登录。',
  }[accounts], accounts !== 'separate')
  line(owner === 'all' ? 'A 允许全部模型' : 'A 有模型限制', owner !== 'all')
  line('A 的预算 · ' + limitText(limits.A))
  line(second === 'codex' ? 'B 的模型权限仅限 Codex' : 'B 的模型或别名范围超出 Codex', second !== 'codex')
  line('B 的预算 · ' + limitText(limits.B))
  const names = { mcp: 'MCP', memory: '记忆', usage: '全局用量', quotas: '账号额度' }
  if (extra.length) line('请核对 B 的额外权限 · ' + extra.map(k => names[k]).join('、'), true)
  if ([limits.A, limits.B].some(limit => limit.kind === 'stop')) {
    line('账号阈值按整个账号计算。两把 Key 共用同一账号和阈值时会同时停止。', true)
  }
  line('检查结果仅反映当前配置。原生周预算与订阅百分比不能直接换算。')
  result.hidden = false
}

let inspecting = false
function resetReview() {
  const a = el('reviewA').value
  const b = el('reviewB').value
  el('inspection').hidden = true
  el('inspect').disabled = inspecting || !a || !b || a === b
  for (const [id, other] of [['reviewA', b], ['reviewB', a]]) {
    for (const opt of el(id).options) opt.disabled = !!opt.value && opt.value === other
  }
}

async function inspectKeys() {
  const A = el('reviewA').value
  const B = el('reviewB').value
  if (inspecting || !A || !B || A === B) return
  inspecting = true
  const button = el('inspect')
  const result = el('inspection')
  result.hidden = true
  button.disabled = el('reviewList').disabled = true
  button.textContent = '正在检查权限…'
  try {
    const data = await command('inspect', { A, B })
    if (el('reviewA').value === A && el('reviewB').value === B) showInspection(data)
  } catch (error) {
    result.textContent = error instanceof TypeError ? '暂时无法连接面板，稍后重试。' : error.message
    result.hidden = false
  } finally {
    inspecting = false
    button.textContent = '检查原网关权限'
    el('reviewList').disabled = false
    if (el('reviewA').value !== A || el('reviewB').value !== B) resetReview()
    else button.disabled = false
  }
}

let previous
function validate() {
  const a = el('a').value
  const b = el('b').value
  const selected = el('account').selectedOptions[0]
  const direct = el('route').value === 'direct'
  el('directWarning').hidden = !direct
  const invalid = !a || !b || !selected?.value || selected.disabled || a === b ||
    a === previous?.B || b === previous?.A
  el('save').disabled = el('list').disabled || invalid || (!direct && a === previous?.A && b === previous?.B)
  for (const [id, other, forbidden] of [['a', b, previous?.B], ['b', a, previous?.A]]) {
    for (const opt of el(id).options) opt.disabled = !!opt.value && [other, forbidden].includes(opt.value)
  }
}

async function catalog() {
  if (el('list').disabled) return
  el('list').disabled = true
  el('save').disabled = true
  try {
    say('')
    renderCatalog(await command('catalog'))
  } finally {
    el('list').disabled = false
    validate()
  }
}

function renderCatalog({ accounts, keys, previous: ids, bound, enabled, direct, directPending }) {
  // Keep a partially completed first setup when returning from Gateway Keys.
  const draft = !bound && !el('setup').hidden
  previous = ids
  if (directPending) {
    direct = true
    say(messages.direct_incomplete)
  }
  if (!draft) el('route').value = direct ? 'direct' : 'local'
  el('route').disabled = !!direct
  const names = keys.map((k) => [
    k.name + (k.custom ? ' · 自定义' : ' · 自动生成') + ' · ID ' + k.id.slice(-6), k.id,
  ])
  el('nativeReview').hidden = false
  for (const slot of ['A', 'B']) {
    const field = el('review' + slot)
    choices(field, names, '选择 Key ' + slot, field.value)
    field.onchange = resetReview
  }
  resetReview()
  const selectable = (a) => !a.plan || !!a.proLabel
  const available = accounts.filter(selectable)
  const label = ({ plan, proLabel }) => {
    if (!plan) return '待核验'
    if (plan === 'self_serve_business_prolite' || plan === 'self_serve_business_usage_based') return 'Business'
    return proLabel || plan[0].toUpperCase() + plan.slice(1)
  }
  choices(el('account'), accounts.map((a) => [a.user + ' · ' + label(a), a.pin]), '选择账号',
    bound || (draft && el('account').value) || (available.length === 1 ? available[0].pin : ''))
  accounts.forEach((a, index) => {
    el('account').options[index + 1].disabled = !selectable(a)
  })
  el('account').disabled = !!bound
  choices(el('a'), names, '选择 Key A', draft ? el('a').value : ids?.A)
  choices(el('b'), names, '选择 Key B', draft ? el('b').value : ids?.B)
  for (const slot of ['A', 'B']) {
    const key = keys.find((k) => k.id === ids?.[slot])
    if (ids?.[slot] && el('name' + slot)) {
      el('name' + slot).textContent = key ? key.name : 'Key 不可用'
      if (!key) {
        el('badge' + slot).textContent = '不可用'
        el('badge' + slot).classList.add('paused')
      }
    }
  }
  const warnings = []
  if (accounts.length === 0) warnings.push('请先在 Magpie 启用 Codex 账号，并确认额度页有周用量。')
  if (keys.length < 2) warnings.push('当前可选 ' + keys.length + ' 把 Key。请在「网关 → 网关 Key」准备两把可用的 Key，再刷新列表。同名且脱敏显示相同的自定义 Key 需要先改名。')
  if (available.length < accounts.length) warnings.push('其他等级的账号已禁选，不影响原网关。')
  if (accounts.some((a) => !a.plan)) warnings.push('待核验的账号需由 Magpie 额度卡确认 Pro 后才能开启。')
  el('hint').textContent = warnings.join(' ')
  el('hint').hidden = warnings.length === 0
  el('setup').hidden = false
  el('setup').open = directPending || !ids?.A || !el('a').value || !el('b').value
  el('legacy').hidden = ids !== null
  el('save').textContent = ids === null ? '迁移并停用旧 Key' : ids.A ? '保存绑定' : '开启五五分账'
  el('form').onchange = validate
  const toggle = el('toggle')
  const blocked = !!bound && !available.length
  el('controls').hidden = false
  el('mode').textContent = directPending ? '配置未完成' : !bound ? '未绑定' : !enabled ? '已暂停' : blocked ? '订阅不可用' : '已开启'
  el('switchNote').textContent = !bound ? '仅限 ChatGPT Pro。绑定后可随时暂停。'
    : blocked ? '当前账号不可用或订阅不符合要求。请在 Magpie 检查账号。'
    : enabled ? '暂停后停止接收新请求，保留绑定和用量。' : '重新开启时会核验 Pro 订阅和周额度。'
  if (directPending) el('switchNote').textContent = '请先完成两把专用 Key 的权限配置。'
  else if (direct) el('switchNote').textContent = '原网关 /v1 · A 和 B 分别使用 chatgpt-pro-a/* 和 chatgpt-pro-b/*。' + el('switchNote').textContent
  toggle.setAttribute('aria-checked', String(enabled && !directPending))
  toggle.disabled = directPending || !bound || (!enabled && blocked)
  toggle.onclick = async () => {
    const note = el('switchNote').textContent
    toggle.disabled = el('list').disabled = el('reload').disabled = true
    el('switchNote').textContent = enabled ? '正在暂停…' : '正在核验订阅与周额度，可能需要约 30 秒…'
    say('')
    try {
      await command('toggle', { enabled: !enabled })
      location.reload()
    } catch (error) {
      report(error)
      el('switchNote').textContent = note
      toggle.disabled = el('list').disabled = el('reload').disabled = false
    }
  }
}

el('reload').onclick = () => location.reload()
if (admin) {
  el('local').hidden = true
  el('reload').onclick = async () => {
    if (!el('overview')) return location.reload()
    el('reload').disabled = true
    try {
      await command('refresh')
      location.reload()
    } catch (error) {
      report(error)
      el('reload').disabled = false
    }
  }
  el('list').onclick = () => catalog().catch(report)
  el('reviewList').onclick = el('list').onclick
  el('inspect').onclick = inspectKeys
  function refreshSetup() {
    if (!document.hidden && (el('nativeReview').open || (el('setup').open && !el('overview')))) catalog().catch(report)
  }
  document.addEventListener('visibilitychange', refreshSetup)
  // Magpie keeps its sidebar iframe alive while it is hidden. The service
  // document replaces the page bridge, so listen for its visibility event.
  window.addEventListener('message', ({ source, data }) => {
    if (source === window.parent && window.parent !== window && data?.magpie === 1 &&
        data.event === 'visibility' && data.data?.visible === true) refreshSetup()
  })
  el('save').onclick = async () => {
    el('save').disabled = el('list').disabled = true
    el('save').textContent = '正在核验 Pro 和周额度…'
    try {
      await command('bind', { pin: el('account').value, A: el('a').value, B: el('b').value, previous, direct: el('route').value === 'direct' })
      location.reload()
    } catch (error) {
      report(error)
      el('list').disabled = false
      el('save').textContent = '重试保存'
      validate()
    }
  }
  // First setup can briefly restart the Bun host when Magpie saves options.
  catalog().catch(() => setTimeout(() => catalog().catch(report), 1700))
}
if (document.querySelector('aside')?.textContent.includes('待结算')) {
  setTimeout(() => { if (!document.hidden && !el('setup').open && !el('nativeReview').open) location.reload() }, 10000)
}
