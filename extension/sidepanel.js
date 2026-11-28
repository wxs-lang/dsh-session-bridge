/**
 * sidepanel.js — 控制台逻辑
 *
 * 做三件事：
 *   1. 实时显示连接状态（含"正在控制中"指示灯）
 *   2. 站点授权管理（默认只读，写操作要显式授权）
 *   3. 审计日志（AI 到底干了什么）
 *
 * 所有数据通过 chrome.runtime.sendMessage 问 background 要，
 * 不直接碰 storage —— 保证和实际操作用的是同一份内存状态。
 */

const $ = (id) => document.getElementById(id)

/** 发命令给 background。 */
function send(cmd, params) {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage({ type: 'dsh-bridge-cmd', cmd, params }, (r) => {
        if (chrome.runtime.lastError) {
          resolve({ ok: false, error: String(chrome.runtime.lastError.message) })
          return
        }
        resolve(r || { ok: false, error: 'no_response' })
      })
    } catch (e) {
      resolve({ ok: false, error: String((e && e.message) || e) })
    }
  })
}

/* ── 状态灯 ── */

function setLamp(connected, killed) {
  const lamp = $('lamp')
  lamp.classList.toggle('on', killed)
  const state = $('state')
  if (killed) {
    state.textContent = '急停中'
    state.style.color = 'var(--bad)'
  } else if (connected) {
    state.textContent = '待命'
    state.style.color = ''
  } else {
    state.textContent = '未连接'
    state.style.color = 'var(--dim)'
  }
}

/* ── 连接状态 ── */

async function refreshStatus() {
  const r = await send('debug.info')
  const bridge = $('v-bridge'), dot = $('d-bridge')

  if (r && r.ok) {
    dot.className = 'dot ok'
    bridge.textContent = '已连接'
    $('v-debug').textContent = String(r.attachedCount || 0)
  } else {
    dot.className = 'dot bad'
    bridge.textContent = (r && (r.error || r.message)) || '未连接'
  }

  $('v-version').textContent = chrome.runtime.getManifest().version
  $('d-version').className = 'dot ok'

  // 标签页数
  try {
    const tabs = await chrome.tabs.query({})
    $('v-tabs').textContent = String(tabs.length)
  } catch {
    $('v-tabs').textContent = '—'
  }

  return Boolean(r && r.ok)
}

/* ── 站点授权 ── */

let guardState = { tiers: {}, blocked: {}, trustMode: true, killSwitch: false, log: [] }

/** 信任模式开关。 */
function renderTrust() {
  const chk = $('chk-trust')
  const hint = $('trust-hint')
  if (!chk) return
  chk.checked = guardState.trustMode !== false
  if (hint) hint.style.display = chk.checked ? 'none' : 'block'
}

/** 黑名单列表。 */
function renderBlocked() {
  const box = $('block-list')
  if (!box) return
  const entries = Object.keys(guardState.blocked || {})

  if (entries.length === 0) {
    box.innerHTML = '<div class="empty">黑名单为空。</div>'
    return
  }

  entries.sort()
  box.innerHTML = ''
  for (const domain of entries) {
    const row = document.createElement('div')
    row.className = 'site blocked'

    const d = document.createElement('span')
    d.className = 'd'
    d.textContent = domain
    d.title = domain

    const badge = document.createElement('span')
    badge.className = 'tier'
    badge.textContent = '只读'
    badge.style.borderColor = 'var(--bad)'
    badge.style.color = 'var(--bad)'

    const x = document.createElement('button')
    x.className = 'x'
    x.textContent = '×'
    x.title = '移出黑名单'
    x.onclick = async () => {
      await send('guard.setBlocked', { domain, blocked: false })
      await refreshGuard()
    }

    row.append(d, badge, x)
    box.append(row)
  }
}

function renderSites() {
  const box = $('site-list')
  const entries = Object.entries(guardState.tiers || {})

  if (entries.length === 0) {
    box.innerHTML = guardState.trustMode !== false
      ? '<div class="empty">白名单为空（信任模式开着，不影响使用）。</div>'
      : '<div class="empty">白名单为空 —— 所有写操作都会被拒绝。</div>'
    return
  }

  entries.sort((a, b) => a[0].localeCompare(b[0]))
  box.innerHTML = ''

  for (const [domain, tier] of entries) {
    const row = document.createElement('div')
    row.className = 'site'

    const d = document.createElement('span')
    d.className = 'd'
    d.textContent = domain
    d.title = domain

    const t = document.createElement('button')
    t.className = 'tier' + (tier === 'write' ? ' write' : '')
    t.textContent = tier === 'write' ? '可写' : '只读'
    t.title = '点击切换只读 / 可写'
    t.onclick = async () => {
      const next = tier === 'write' ? 'read' : 'write'
      await send('guard.setTier', { domain, tier: next })
      await refreshGuard()
    }

    const x = document.createElement('button')
    x.className = 'x'
    x.textContent = '×'
    x.title = '移除授权'
    x.onclick = async () => {
      await send('guard.setTier', { domain, tier: null })
      await refreshGuard()
    }

    row.append(d, t, x)
    box.append(row)
  }
}

function renderLog() {
  const box = $('log')
  const log = (guardState.log || []).slice().reverse()

  if (log.length === 0) {
    box.innerHTML = '<div class="empty">还没有操作记录。</div>'
    return
  }

  box.innerHTML = ''
  for (const e of log) {
    const row = document.createElement('div')
    row.className = 'entry'

    const d = new Date(e.t)
    const hh = String(d.getHours()).padStart(2, '0')
    const mm = String(d.getMinutes()).padStart(2, '0')
    const ss = String(d.getSeconds()).padStart(2, '0')

    const t = document.createElement('span')
    t.className = 't'
    t.textContent = `${hh}:${mm}:${ss}`

    const dm = document.createElement('span')
    dm.className = 'd'
    dm.textContent = e.domain || '(全局)'
    dm.title = e.domain || ''

    const a = document.createElement('span')
    a.className = 'a'
    a.textContent = `${e.action}${e.detail ? ' · ' + e.detail : ''}`
    a.title = a.textContent

    const r = document.createElement('span')
    r.className = 'r ' + (e.result || 'ok')
    r.textContent = e.result === 'ok' ? '✓'
      : e.result === 'denied' ? '拒绝'
      : e.result === 'danger_blocked' ? '待确认'
      : e.result

    row.append(t, dm, a, r)
    box.append(row)
  }
}

function renderKill() {
  const btn = $('btn-kill')
  const hint = $('kill-hint')
  const on = Boolean(guardState.killSwitch)

  btn.classList.toggle('on', on)
  btn.textContent = on ? '恢复写操作' : '暂停所有写操作'
  hint.style.display = on ? 'block' : 'none'
}

async function refreshGuard() {
  const r = await send('guard.status')
  if (r && r.ok) {
    guardState = {
      tiers: r.tiers || {},
      blocked: r.blocked || {},
      trustMode: r.trustMode !== false,
      killSwitch: r.killSwitch === true,
      log: r.log || [],
    }
  }
  renderTrust()
  renderBlocked()
  renderSites()
  renderLog()
  renderKill()
  setLamp(true, guardState.killSwitch)
}

/* ── 事件绑定 ── */

// 信任模式开关
$('chk-trust').onchange = async (e) => {
  await send('guard.setTrust', { on: e.target.checked })
  await refreshGuard()
}

// 拉黑
$('btn-block').onclick = async () => {
  const input = $('in-block')
  let d = String(input.value || '').trim().toLowerCase()
  if (!d) return
  d = d.replace(/^https?:\/\//, '').replace(/\/.*$/, '').replace(/^www\./, '')
  if (!d) return
  await send('guard.setBlocked', { domain: d, blocked: true })
  input.value = ''
  await refreshGuard()
}

$('in-block').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') $('btn-block').click()
})

$('btn-kill').onclick = async () => {
  const next = !guardState.killSwitch
  await send('guard.setKill', { on: next })
  await refreshGuard()
}

$('btn-add').onclick = async () => {
  const input = $('in-domain')
  let d = String(input.value || '').trim().toLowerCase()
  if (!d) return
  // 容忍用户粘整条 URL
  d = d.replace(/^https?:\/\//, '').replace(/\/.*$/, '').replace(/^www\./, '')
  if (!d) return
  await send('guard.setTier', { domain: d, tier: 'write' })
  input.value = ''
  await refreshGuard()
}

$('in-domain').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') $('btn-add').click()
})

$('btn-refresh').onclick = async () => {
  await refreshStatus()
  await refreshGuard()
}

$('btn-clear').onclick = async () => {
  await send('guard.clearLog')
  await refreshGuard()
}

$('btn-detach').onclick = async () => {
  await send('debug.detachAll')
  await refreshStatus()
}

/* ── 启动 ── */

async function boot() {
  const connected = await refreshStatus()
  await refreshGuard()
  setLamp(connected, guardState.killSwitch)

  // 每 3 秒刷新一次连接状态（授权和日志只在操作时变，不轮询）
  setInterval(refreshStatus, 3000)
}

boot()
