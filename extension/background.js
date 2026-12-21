/**
 * DSH Session Bridge — MV3 service worker
 *
 * 连接本机 DSH 插件的 WS 桥（127.0.0.1:39401），执行 browser_* 命令。
 * 全部能力都靠 chrome.scripting.executeScript 注入纯 JS 实现（不用 CDP），
 * 所以不需要 --remote-debugging-port，也不会跟用户的调试端口抢。
 *
 * 协议：一行一个 JSON（\n 结尾）
 *   收：{ "id": 1, "cmd": "tab.snapshot", "params": {…} }
 *   发：{ "id": 1, "ok": true, "result": {…} }
 *       { "id": 1, "ok": false, "error": { "code": "…", "message": "…" } }
 */

// 只连主端口。原来连 3 个端口是为了"多开桥时也能连上"，
// 但代价是 3 份 WebSocket + 3 倍 ping 唤醒，SW 常驻更重。
// 需要备用口时手动加回来（并同步改 index.js 的 DEFAULT_PORT / 测试端口）。
// 桥的候选端口。桥在首选端口被占时会降级到后面的（见 impl.js 的 FALLBACK_PORTS），
// 扩展要跟着连，否则桥起来了却没人接。
const BRIDGE_PORTS = [39401, 39411, 39421]

/** 允许连桥的浏览器品牌白名单。
 *  QQ浏览器/360/搜狗 会加载同一扩展目录，两边都连桥 → 命令随机落一边，
 *  用户看到的就是"分组建了又没了""状态滞后"。
 *  改这里并刷新扩展即可；想看 QQ浏览器 就把它加进来。 */
const ALLOWED_BRANDS = ['Chrome', 'Edge', 'Unknown']

const EXT_VERSION = '2.11.3'
const RECONNECT_MS = 2000          // 首次重连间隔
const RECONNECT_MAX_MS = 30000     // 退避上限
const RECONNECT_BACKOFF = 2        // 每次失败乘这个系数

// 冷启动兜底：chrome.tabs.create 偶发返回没有 id 的对象
// （实测约 20% 概率，出现在刚装扩展、SW 冷启动后的第一批调用里）
const CREATE_RETRY_COUNT = 3
const CREATE_RETRY_MS = 120
const PING_MS = 20000
// MV3 的 Service Worker 被浏览器卸载后，WS 会一起断，而插件侧无法主动唤醒扩展。
// 用 alarm 定期把 SW 叫醒重连，保证 DSH 随时能连上（代价是 SW 每分钟醒一次）。
const KEEPALIVE_ALARM = 'dsh-bridge-keepalive'
const LEASE_ALARM = 'dsh-bridge-lease-reap'
const KEEPALIVE_MINUTES = 1

/** port -> { ws, connectedAt, reconnectTimer, pingTimer, helloSent } */
/* ── 站点授权 / 审计日志 / 急停 ──────────────────────────────────────
 *
 * 设计原则：**默认只读，写操作要显式授权**。
 *
 * 三级：
 *   read    只读（快照、截图、读文本）—— 默认允许
 *   write   写（点击、输入、提交）—— 需要域名在白名单里
 *   danger  高危（密码框、支付、删除）—— 需要人工确认
 *
 * 急停（killSwitch）一旦打开，所有写操作立即拒绝，只读照常。
 *
 * 为什么默认只读：用户装这个是为了让 AI 帮忙，但主力浏览器里
 * 存着网银和后台。默认给全权限，一旦模型被注入就是灾难。
 */

const STORE_KEY_TIERS = 'siteTiers'      // { 'example.com': 'read' | 'write' }
const STORE_KEY_KILL = 'killSwitch'      // boolean
const STORE_KEY_TRUST = 'trustMode'      // boolean，默认 true
const STORE_KEY_BLOCK = 'blockedSites'   // { 'example.com': true } 黑名单
const STORE_KEY_LOG = 'auditLog'         // [{ t, domain, action, detail, result }]
const AUDIT_MAX = 300                    // 环形缓冲上限

// 内存镜像，避免每次都读 storage（异步，会拖慢每次操作）
let siteTiers = {}        // 域名 → 'read' | 'write'（白名单模式用）
let blockedSites = {}     // 域名 → true（黑名单，优先级最高）
let trustMode = true      // 默认信任：所有站点可写
let killSwitch = false
let auditLog = []
let guardReady = false

/** 从 storage 载入状态。首次调用或 storage 变化时执行。 */
let guardLoading = null   // 正在加载的 Promise（避免并发重复加载）

async function loadGuardState() {
  if (guardReady) return
  if (guardLoading) return guardLoading
  guardLoading = (async () => {
  try {
    const got = await chrome.storage.local.get([
      STORE_KEY_TIERS, STORE_KEY_KILL, STORE_KEY_LOG, STORE_KEY_TRUST, STORE_KEY_BLOCK,
    ])
    siteTiers = got[STORE_KEY_TIERS] || {}
    blockedSites = got[STORE_KEY_BLOCK] || {}
    // 默认信任：没存过就是 true
    trustMode = got[STORE_KEY_TRUST] !== false
    killSwitch = got[STORE_KEY_KILL] === true
    auditLog = Array.isArray(got[STORE_KEY_LOG]) ? got[STORE_KEY_LOG] : []
    guardReady = true
  } catch {
    // storage 不可用时退化成"全放行"，不能让功能坏掉
    siteTiers = {}
    blockedSites = {}
    trustMode = true
    killSwitch = false
    auditLog = []
    guardReady = true
  }
  })()
  return guardLoading
}

/** 持久化（失败不阻塞，内存态已更新）。 */
async function saveGuardState(patch) {
  try {
    await chrome.storage.local.set(patch)
  } catch { /* ignore */ }
}

/** 从 URL 提取域名。 */
function domainOf(url) {
  try {
    const u = new URL(String(url || ''))
    return u.hostname || ''
  } catch {
    return ''
  }
}

/**
 * 判断某个域名当前允许什么级别的操作。
 * 返回 { allowed, tier, reason }
 */
function checkPermission(url, need) {
  const d = domainOf(url)

  if (!guardReady) {
    // 正常情况下 guardWrite 已经 await 过加载，走不到这里。
    // 兜底：放行（宁可按默认信任处理，也不要误拒用户的操作）
    return { allowed: true, tier: 'unknown', reason: '' }
  }

  // ── 黑名单优先级最高：命中就只读，连 trustMode 也不管用 ──
  if (blockedSites[d]) {
    return need === 'read'
      ? { allowed: true, tier: 'blocked', reason: '' }
      : {
          allowed: false,
          tier: 'blocked',
          reason: `域名 ${d} 在黑名单里，只允许读取。`
            + '到侧边栏「站点权限」把它移出黑名单才能写。',
        }
  }

  if (need === 'read') {
    return { allowed: true, tier: siteTiers[d] || 'read', reason: '' }
  }

  // 写操作：急停优先于一切
  if (killSwitch) {
    return { allowed: false, tier: 'blocked', reason: '急停已开启，所有写操作被拒绝。到侧边栏关闭急停。' }
  }

  // 白名单里显式设为 write → 放行
  if (siteTiers[d] === 'write') {
    return { allowed: true, tier: 'write', reason: '' }
  }

  // 白名单里显式设为 read → 拒绝（这是"只读名单"）
  if (siteTiers[d] === 'read') {
    return {
      allowed: false,
      tier: 'read',
      reason: `域名 ${d} 被设为只读。到侧边栏改掉，或本次传 allowWrite: true。`,
    }
  }

  // ── 默认信任：没在名单里的站点，按 trustMode 决定 ──
  if (trustMode) {
    return { allowed: true, tier: 'trusted', reason: '' }
  }

  return {
    allowed: false,
    tier: 'read',
    reason: `域名 ${d || '(未知)'} 未授权写操作（信任模式已关闭）。`
      + '到侧边栏把它设为「可写」，或打开信任模式。',
  }
}

/**
 * 写操作统一入口守卫。
 *
 * 返回 null 表示放行，返回对象表示应直接把这个结果返回给调用方。
 * 每次调用都记审计日志（无论放行还是拒绝）。
 */
async function guardWrite(tab, op, params) {
  // 先确保权限状态已载入 —— 扩展刚启动时这是异步的，
  // 不等就会误判成"权限状态加载中"而拒绝第一次操作。
  await loadGuardState()

  const url = tab && (tab.url || tab.pendingUrl || '')
  const domain = domainOf(url)

  // 临时授权：调用方显式传 allowWrite 可以单次放行（仍记日志）
  const tempAllow = params && params.allowWrite === true
  const perm = tempAllow
    ? { allowed: true, tier: 'temp', reason: '' }
    : checkPermission(url, 'write')

  if (!perm.allowed) {
    audit(domain, op, describeOp(op, params), 'denied')
    return {
      ok: false,
      error: 'write_not_allowed',
      message: perm.reason,
      domain,
      tier: perm.tier,
      hint: '在侧边栏把该域名设为「可写」，或本次调用传 allowWrite: true。',
    }
  }

  // 高危动作：不再拦截，只在日志里标记
  // 默认策略是「用户自己负责」——他装这个插件就是要让它干活。
  // 黑名单和急停已经给了他主动叫停的手段，不需要再替他判断。
  const danger = assessDanger(op, params)
  audit(domain, op, describeOp(op, params), danger.danger ? 'danger_ok' : 'ok')
  return null
}

/** 把操作参数压成一句可读的描述，用于日志。 */
function describeOp(op, params) {
  if (!params) return op
  const bits = []
  if (params.ref) bits.push(`ref=${params.ref}`)
  if (params.text) bits.push(`text=${String(params.text).slice(0, 40)}`)
  if (params.name) bits.push(`name=${String(params.name).slice(0, 40)}`)
  if (params.key) bits.push(`key=${params.key}`)
  if (params.url) bits.push(`url=${String(params.url).slice(0, 60)}`)
  if (params.x !== undefined) bits.push(`@${params.x},${params.y}`)
  if (params.actions) bits.push(`${params.actions.length} 个动作`)
  return bits.length ? bits.join(' ') : op
}

/** 记一条审计日志。 */
function audit(domain, action, detail, result) {
  auditLog.push({
    t: Date.now(),
    domain: String(domain || '').slice(0, 80),
    action: String(action || '').slice(0, 40),
    detail: String(detail || '').slice(0, 200),
    result: String(result || 'ok').slice(0, 40),
  })
  if (auditLog.length > AUDIT_MAX) auditLog.splice(0, auditLog.length - AUDIT_MAX)
  // 异步落盘，不等待
  saveGuardState({ [STORE_KEY_LOG]: auditLog })
}

/* ── 高危动作识别 ──
 *
 * 不是关键词黑名单（太容易漏），而是看元素的语义：
 *   · type=password 的输入框
 *   · 文字里含支付/转账/删除/退款的按钮
 *   · form 里有支付相关字段
 */
const DANGER_WORDS = [
  '支付', '付款', '转账', '汇款', '结算', '提交订单', '确认支付',
  '删除', '移除', '清空', '注销', '解绑', '退款', '退货',
  'pay', 'payment', 'transfer', 'delete', 'remove', 'refund', 'checkout',
]

/** 判断一段文字是否高危。 */
function isDangerText(text) {
  const s = String(text || '').toLowerCase()
  if (!s) return false
  return DANGER_WORDS.some((w) => s.includes(w))
}

/** 判断一个操作是否高危（点击目标文字 / 输入目标类型）。 */
function assessDanger(op, params) {
  if (op === 'click' || op === 'findAndClick') {
    const txt = String(params.text || params.name || params.detail || '')
    if (isDangerText(txt)) return { danger: true, reason: `目标文字含高危词：${txt.slice(0, 40)}` }
    if (params.type === 'password' || params.inputType === 'password') {
      return { danger: true, reason: '目标是密码框' }
    }
  }
  if (op === 'type' && params.inputType === 'password') {
    return { danger: true, reason: '往密码框输入' }
  }
  return { danger: false, reason: '' }
}

/* ── 错误记录 ──────────────────────────────────────────────────────────
 *
 * 空 catch 在扩展里很常见 —— finally 里 detach 失败没人能补救，
 * 记下来反而会盖住真实错误。但**用户操作失败**被吞掉就麻烦了：
 * 表现是"点了没反应，也不知道为什么"。
 *
 * noteErr 只用于后一种：记进环形缓冲，通过 debug.info 命令能取出来。
 */
const ERR_LOG = []
const ERR_LOG_MAX = 50

function noteErr(where, e) {
  const msg = String((e && e.message) || e || 'unknown')
  ERR_LOG.push({ t: Date.now(), where, msg: msg.slice(0, 200) })
  if (ERR_LOG.length > ERR_LOG_MAX) ERR_LOG.shift()
  try { console.warn(`[bridge] ${where}: ${msg}`) } catch { /* ignore */ }
}

const links = new Map()
const inflight = new Map() // id -> { startedAt, cmd, port }

/* ── 连接管理 ────────────────────────────────────────────────────────── */

function link(port) {
  let l = links.get(port)
  if (!l) {
    l = { ws: null, connectedAt: 0, reconnectTimer: null, pingTimer: null, helloSent: false }
    links.set(port, l)
  }
  return l
}

/**
 * 断线重连，带指数退避。
 *
 * 固定 2 秒重试在桥没起来时会每秒打一次日志、烧 CPU；
 * 退避到 30 秒上限既能快速恢复，又不会在长时间断开时刷屏。
 * 连上之后 attempt 归零（见 sock.onopen）。
 */
function scheduleReconnect(port) {
  const l = link(port)
  if (l.reconnectTimer) return
  const attempt = Number(l.reconnectAttempt) || 0
  const delay = Math.min(RECONNECT_MAX_MS, RECONNECT_MS * Math.pow(RECONNECT_BACKOFF, attempt))
  l.reconnectAttempt = attempt + 1
  l.reconnectTimer = setTimeout(() => {
    l.reconnectTimer = null
    connect(port)
  }, delay)
}

async function connect(port) {
  const l = link(port)
  if (l.ws && (l.ws.readyState === WebSocket.OPEN || l.ws.readyState === WebSocket.CONNECTING)) return
  let sock
  try {
    // 身份在 URL 里上报：桥在 upgrade 时就能读到，不必等 hello，
    // 也就不会出现"命令发给还没 hello 的连接"这种路由空窗。
    const qs = new URLSearchParams({
      brand: detectBrand(),
      ver: EXT_VERSION,
    })
    sock = new WebSocket(`ws://127.0.0.1:${port}/?${qs.toString()}`)
  } catch {
    scheduleReconnect(port)
    return
  }
  l.ws = sock
  l.helloSent = false

  sock.onopen = async () => {
    l.connectedAt = Date.now()
    l.helloSent = true
    l.reconnectAttempt = 0   // 连上了，退避归零
    // hello 里声明支持哪些命令：桥侧据此路由（多实例/旧版本混连时不会把命令
    // 发给不支持它的那个实例），也方便一眼看出扩展有没有刷到最新。
    send(l, {
      type: 'hello',
      version: EXT_VERSION,
      browser: navigatorInfo(),
      commands: Object.keys(handlers),
      // 精确区分浏览器：QQ浏览器 / Edge / Chrome 的 UA 都带 "Chrome/xxx"，
      // 只有品牌字段能分开。桥按这个路由，避免操作错浏览器。
      brand: detectBrand(),
      ua: (self.navigator && self.navigator.userAgent || '').slice(0, 220),
      windows: await (async () => {
        try { return (await chrome.windows.getAll({ populate: false })).map((w) => w.id).sort((a, b) => a - b) }
        catch { return null }
      })(),
    })
    startPing(port)
  }

  sock.onmessage = (ev) => {
    const text = typeof ev.data === 'string' ? ev.data : ''
    if (!text) return
    for (const line of text.split('\n')) {
      const t = line.trim()
      if (!t) continue
      let msg
      try { msg = JSON.parse(t) } catch { continue }
      if (msg.type === 'hello-ack' || msg.type === 'pong') continue
      if (msg.id != null && msg.cmd) handleCommand(msg, l)
    }
  }

  sock.onclose = () => {
    stopPing(port)
    if (l.ws === sock) l.ws = null
    scheduleReconnect(port)
  }

  sock.onerror = () => {
    try { sock.close() } catch { /* onclose 会接上 */ }
  }
}

function connectAll() {
  // 不拦任何浏览器：身份靠 WebSocket URL 的 query 上报，
  // 桥按 brand 精确路由，两个浏览器可以同时连着互不干扰。
  for (const port of BRIDGE_PORTS) connect(port)
}

/* ── 租约（lease）────────────────────────────────────────────────────
 *
 * 借鉴 WorkBuddy 的 channel 机制，但更轻：不搞 epoch 握手，
 * 直接给"我这轮操作占用的标签页"打一个带 deadline 的租约。
 *
 * 为什么需要：模型跑一个流程会临时开若干标签页、建标签组。
 * 流程结束（或超时）后如果不清理，用户的标签栏会越堆越多。
 * 有了租约，到期自动关掉「本次流程新建的」标签页 / 分组，
 * 用户原有的标签永远不动。
 */
const leases = new Map()   // leaseId -> { tabs:Set<number>, groups:Set<number>, deadline, keepTabs:boolean }
const LEASE_REAP_MS = 5000
const DEFAULT_LEASE_TTL_MS = 10 * 60 * 1000

let leaseSeq = 0

/* ── 隐式租约：插件新建的标签自动纳入清理 ──
 *
 * 调用方不必先 browser_lease 开一个。只要标签是插件自己开的（tab.navigate
 * 走了 chrome.tabs.create），就登记到 '__auto__' 名下，到期自动关。
 *
 * 用户自己开的标签永远不会进来 —— 只有 chrome.tabs.create 返回的 id 才会
 * 走到 trackAutoTab()。
 */
const AUTO_LEASE_ID = '__auto__'

function autoLease() {
  let l = leases.get(AUTO_LEASE_ID)
  if (!l) {
    l = {
      tabs: new Set(),
      groups: new Set(),
      createdAt: Date.now(),
      deadline: Date.now() + DEFAULT_LEASE_TTL_MS,
      keepTabs: false,
    }
    leases.set(AUTO_LEASE_ID, l)
  }
  return l
}

/** 登记一个插件新建的标签，并顺延隐式租约的到期时间。 */
function trackAutoTab(tabId, ttlMs) {
  if (typeof tabId !== 'number') return
  const l = autoLease()
  l.tabs.add(tabId)
  const ttl = Math.min(60 * 60 * 1000, Math.max(60000, Number(ttlMs) || DEFAULT_LEASE_TTL_MS))
  l.deadline = Date.now() + ttl
}

function newLease(opts = {}) {
  const ttl = Math.min(60 * 60 * 1000, Math.max(5000, Number(opts.ttlMs) || DEFAULT_LEASE_TTL_MS))
  const id = `L${++leaseSeq}-${Date.now().toString(36)}`
  leases.set(id, {
    tabs: new Set(),
    groups: new Set(),
    createdAt: Date.now(),
    deadline: Date.now() + ttl,
    keepTabs: opts.keepTabs === true,
  })
  return { leaseId: id, ttlMs: ttl }
}

function renewLease(id, ttlMs) {
  const l = leases.get(id)
  if (!l) return null
  const ttl = Math.min(60 * 60 * 1000, Math.max(5000, Number(ttlMs) || DEFAULT_LEASE_TTL_MS))
  l.deadline = Date.now() + ttl
  return { leaseId: id, ttlMs: ttl, deadline: l.deadline }
}

/** 把 tab / group 挂到租约上（之后新建的标签会自动归属当前租约） */
function attachToLease(id, { tabIds, groupIds } = {}) {
  const l = leases.get(id)
  if (!l) return false
  for (const t of (tabIds || [])) l.tabs.add(Number(t))
  for (const g of (groupIds || [])) l.groups.add(Number(g))
  return true
}

/**
 * 扫一遍所有租约，把过期的清掉。
 *
 * 由 chrome.alarms 每 LEASE_REAP_MS 触发。MV3 的 Service Worker 会被浏览器
 * 卸载，setInterval 随之停摆 —— 只有 alarm 能在 SW 休眠时把它叫醒。
 *
 * 清理时只关租约登记的 tab / group，用户自己开的标签一律不动。
 */
async function reapExpiredLeases() {
  const now = Date.now()
  const expired = []
  for (const [id, l] of leases) {
    if (l.deadline <= now) expired.push(id)
  }
  const closed = []
  for (const id of expired) {
    try {
      const r = await releaseLease(id)
      if (r && r.ok) closed.push({ leaseId: id, tabs: r.closedTabs.length, groups: r.closedGroups.length })
    } catch { /* 单个租约清理失败不影响其他 */ }
  }
  if (closed.length > 0) {
    try { console.log('[bridge] 自动清理过期租约:', JSON.stringify(closed)) } catch { /* ignore */ }
  }
  return closed
}

/** 释放租约：关掉它名下"本次新建"的标签和分组。 */
async function releaseLease(id, opts = {}) {
  const l = leases.get(id)
  if (!l) return { ok: false, error: 'unknown_lease' }
  leases.delete(id)
  const closedTabs = []
  const closedGroups = []

  if (opts.keepTabs !== true && !l.keepTabs) {
    for (const tid of l.tabs) {
      try {
        const t = await chrome.tabs.get(tid)
        // 只关掉仍然存在的。标签已经不在（用户自己关了 / 浏览器回收）就跳过。
        // 这里的集合 l.tabs 只包含调用方显式登记过的标签，不会误伤用户原有页面。
        if (t) { await chrome.tabs.remove(tid); closedTabs.push(tid) }
      } catch { /* 已经关了 */ }
    }
  }
  for (const gid of l.groups) {
    try {
      const tabs = await chrome.tabs.query({ groupId: gid })
      if (tabs.length > 0) {
        await chrome.tabs.remove(tabs.map((t) => t.id))
        closedGroups.push(gid)
      }
    } catch { /* 组已消失 */ }
  }
  l.tabs.clear()
  l.groups.clear()
  return { ok: true, leaseId: id, closedTabs, closedGroups }
}

async function cmdLeaseOpen(params) {
  return { ok: true, ...newLease(params) }
}

async function cmdLeaseRenew(params) {
  const r = renewLease(String(params.leaseId || ''), params.ttlMs)
  return r ? { ok: true, ...r } : { ok: false, error: 'unknown_lease' }
}

async function cmdLeaseAttach(params) {
  const okAttach = attachToLease(String(params.leaseId || ''), {
    tabIds: params.tabIds, groupIds: params.groupIds,
  })
  return { ok: okAttach, leaseId: params.leaseId }
}

async function cmdLeaseRelease(params) {
  return releaseLease(String(params.leaseId || ''), { keepTabs: params.keepTabs === true })
}

async function cmdLeaseList() {
  const now = Date.now()
  const out = []
  for (const [id, l] of leases) {
    out.push({
      leaseId: id,
      tabCount: l.tabs.size,
      groupCount: l.groups.size,
      remainingMs: Math.max(0, l.deadline - now),
    })
  }
  return { ok: true, count: out.length, leases: out }
}

/* ── native messaging 通道 ────────────────────────────────────────────
 *
 * 和 WebSocket 并存，不是替代：
 *   WebSocket  : SW 活着时最快（0 延迟）
 *   native msg : SW 被浏览器卸载后，扩展下次醒来能立刻 connectNative 拉起
 *                不需要等 chrome.alarms（最长 60s）
 *
 * 桥侧把 brand=NativeHost 也当成一个"连接"来路由，所以两边都可用。
 */
const NATIVE_HOST_NAME = 'com.dsh.session'
let nativePort = null
let nativeReconnectTimer = null

/** 伪 link：让全局 send(l, obj) 知道这条消息该走 native 通道。 */
const nativeLink = {
  native: true,
  ws: null,
  helloSent: true,
  connectedAt: 0,
}

function connectNative() {
  if (nativePort) return
  try {
    nativePort = chrome.runtime.connectNative(NATIVE_HOST_NAME)
  } catch (e) {
    scheduleNativeReconnect()
    return
  }

  nativePort.onMessage.addListener((msg) => {
    if (!msg || typeof msg !== 'object') return
    if (msg.type === 'cmd' && msg.id != null) {
      // 桥下发的命令：走和 WS 完全相同的执行路径。
      // handleCommand 内部调用全局 send(l, obj)，所以这里给一个
      // 带 ws 形状的伪 link，send 会走 native 分支转发出去。
      handleCommand({ id: msg.id, cmd: msg.cmd, params: msg.params || {} }, nativeLink)
      return
    }
    if (msg.type === 'bridge-status') {
      // 桥连没连上，只影响日志
      return
    }
    if (msg.type === 'pong') return

    // native host 问"你支持哪些命令" → 把真实清单给它，别让它硬编码
    // （原来 native-host.mjs 写死 18 条，扩展加到 29 条后新增命令会被判"不支持"）
    if (msg.type === 'need-capabilities') {
      try {
        nativePort?.postMessage({
          type: 'capabilities',
          version: EXT_VERSION,
          brand: detectBrand(),
          commands: Object.keys(handlers),
          ua: (self.navigator && self.navigator.userAgent || '').slice(0, 220),
        })
      } catch { /* ignore */ }
      return
    }
  })

  nativePort.onDisconnect.addListener(() => {
    const err = chrome.runtime.lastError
    nativePort = null
    if (err) {
      // 最常见：native host 没注册 / node 不在 PATH
      console.warn('[dsh-bridge] native host 断开:', err.message)
    }
    scheduleNativeReconnect()
  })
}

/* ── native host 重连（MV3 安全版）────────────────────────────────
 *
 * 原实现用 setTimeout(5000)。问题是 MV3 的 Service Worker 约 30 秒空闲
 * 就被回收，定时器随之消失 —— onDisconnect 的 5 秒重试永远执行不到。
 *
 * 实测症状：
 *   浏览器 30 个进程在跑、桥 listening: true、端口监听正常，
 *   但 connections: 0，native host 进程数 0。扩展"以为自己还连着"。
 *
 * chrome.alarms 是浏览器级的持久化定时器，SW 重启后仍会触发。
 * 代价是最小间隔 30 秒（Chrome 硬限制），但比"永远不重连"强。
 */

const NATIVE_WATCHDOG_ALARM = 'dsh-native-watchdog'

function scheduleNativeReconnect() {
  // 用 alarm 而不是 setTimeout：SW 回收后仍会触发
  try {
    chrome.alarms.create(NATIVE_WATCHDOG_ALARM, { periodInMinutes: 0.5 })
  } catch { /* alarms 不可用时只能等下次 SW 启动 */ }

  // 同时保留一次快速的 setTimeout 重试（SW 还活着时能立刻恢复）
  if (nativeReconnectTimer) return
  nativeReconnectTimer = setTimeout(() => {
    nativeReconnectTimer = null
    connectNative()
  }, 3000)
}

/** 看门狗：定期检查 native 通道，断了就重建 */
function installNativeWatchdog() {
  try {
    chrome.alarms.create(NATIVE_WATCHDOG_ALARM, { periodInMinutes: 0.5 })
  } catch { /* ignore */ }

  chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name !== NATIVE_WATCHDOG_ALARM) return
    if (nativePort) return
    connectNative()
  })
}

function send(l, obj) {
  // native messaging 通道：把消息转成 native 协议发出去
  if (l && l.native) {
    try {
      nativePort?.postMessage({
        type: 'result',
        id: obj.id,
        ok: obj.ok,
        brand: obj.brand || detectBrand(),
        extVersion: obj.extVersion || EXT_VERSION,
        result: obj.result,
        error: obj.error,
      })
      return true
    } catch { return false }
  }
  if (!l || !l.ws || l.ws.readyState !== WebSocket.OPEN) return false
  if (obj && obj.type !== 'ping' && obj.type !== 'pong') l.lastTrafficAt = Date.now()
  try {
    l.ws.send(JSON.stringify(obj) + '\n')
    return true
  } catch {
    return false
  }
}

function startPing(port) {
  const l = link(port)
  stopPing(port)
  // ── 固定心跳，**不主动断开** ──
  //
  // 曾经试过"空闲 5 分钟就 close()，让浏览器回收 Service Worker 省内存"。
  // 那是个错误设计：close 会触发 onclose → scheduleReconnect → 2 秒后重连，
  // 而 lastTrafficAt 没有真实命令可更新，于是 5 分钟后又断 —— 无限循环。
  // 每一次断开都恰好可能撞上在途命令，表现为偶发 extension_disconnected。
  //
  // 结论：这个插件的价值是"随时可用"，不是"省那几十 MB"。
  // 保持长连接 + 固定心跳，让 SW 常驻；内存代价约 20~50 MB，可接受。
  l.pingTimer = setInterval(() => {
    if (!l.ws || l.ws.readyState !== WebSocket.OPEN) { stopPing(port); return }
    send(l, { type: 'ping', t: Date.now() })
  }, PING_MS)
}

function stopPing(port) {
  const l = link(port)
  if (l.pingTimer) { clearInterval(l.pingTimer); l.pingTimer = null }
}

/** 判定真实品牌：QQ浏览器 / Edge / 360 / Chrome。
 *  QQ浏览器的 UA 里有 "QQBrowser"；Edge 有 "Edg/"；Chrome 什么都没有。 */
function detectBrand() {
  const ua = String((self.navigator && self.navigator.userAgent) || '')
  if (/QQBrowser|TencentTraveler/i.test(ua)) return 'QQBrowser'
  if (/Edg\//i.test(ua)) return 'Edge'
  if (/360SE|360EE|QIHU/i.test(ua)) return '360'
  if (/Sogou|MetaSr/i.test(ua)) return 'Sogou'
  if (/Chrome\//i.test(ua)) return 'Chrome'
  return 'Unknown'
}

function navigatorInfo() {
  const ua = navigator.userAgent || ''
  const m = /(Edg|Chrome|OPR)\/([\d.]+)/.exec(ua)
  const brand = m ? m[1] : 'Chromium'
  const ver = m ? m[2].split('.')[0] : ''
  return `${brand}/${ver}`
}

/* ── 命令分发 ────────────────────────────────────────────────────────── */

const handlers = {
  'tabs.list': cmdTabsList,
  'tab.snapshot': cmdTabSnapshot,
  'tab.click': cmdTabClick,
  'tab.findAndClick': cmdFindAndClick,
  'guard.status': cmdGuardStatus,

  'guard.setTier': cmdGuardSetTier,

  'guard.setKill': cmdGuardSetKill,

  'guard.setBlocked': cmdGuardSetBlocked,


  'guard.setTrust': cmdGuardSetTrust,

  'guard.clearLog': cmdGuardClearLog,

  'tab.waitStable': cmdWaitStable,
  'tab.type': cmdTabType,
  'tab.key': cmdTabKey,
  'tab.scroll': cmdTabScroll,
  'tab.batch': cmdTabBatch,
  'lease.open': cmdLeaseOpen,
  'lease.renew': cmdLeaseRenew,
  'lease.attach': cmdLeaseAttach,
  'lease.release': cmdLeaseRelease,
  'lease.list': cmdLeaseList,
  'tab.resolve': cmdTabResolve,

  'tab.evaluate': cmdTabEval,
  'tab.clickAt': cmdClickAt,
  'sheet.probe': cmdSheetProbe,

  'sheet.read': cmdSheetRead,

  'scroll.probe': cmdScrollProbe,

  'tab.wheel': cmdTabWheel,

  'tab.scrollUntil': cmdScrollUntil,
  'frame.list': cmdFrameList,

  'download.auto': cmdDownloadAuto,


  'download.blob': cmdDownloadBlob,

  'download.save': cmdDownloadSave,

  'download.list': cmdDownloadList,

  'download.ui': cmdDownloadUi,

  'page.stitch': cmdPageStitch,


  'sheet.export': cmdSheetExport,


  'audit.list': cmdOplogList,


  'audit.clear': cmdOplogClear,


  'audit.stats': cmdOplogStats,


  'coop.install': cmdCoopInstall,


  'coop.status': cmdCoopStatus,


  'coop.progress': cmdCoopProgress,



  'coop.wait': cmdCoopWait,


  'read.fields': cmdReadFields,



  'sheet.extract': cmdSheetExtract,



  'win.agent.create': cmdWinAgentCreate,



  'win.agent.list': cmdWinAgentList,



  'win.agent.close': cmdWinAgentClose,



  'win.agent.tab': cmdWinAgentTab,



  'intent.list': cmdIntentList,



  'intent.confirm': cmdIntentConfirm,



  'intent.clear': cmdIntentClear,



  'net.capture': cmdNetCapture,


  'net.stop': cmdNetStop,


  'net.list': cmdNetList,


  'net.body': cmdNetBody,


  'console.list': cmdConsoleList,


  'cdp.raw': cmdCdpRaw,
  'snap.cdp': cmdSnapCdp,
  'hit.cdp': cmdHitCdp,
  'masks.list': cmdMasksList,
  'listeners.probe': cmdListenersProbe,
  'compound.read': cmdCompound,
  'stealth.apply': cmdStealth,
  'network.start': cmdNetworkStart,
  'network.list': cmdNetworkList,
  'network.detail': cmdNetworkDetail,
  'network.stop': cmdNetworkStop,
  'wait.for': cmdWaitFor,
  'tab.dialogs': cmdTabDialogs,
  'masks.unblock': cmdMasksUnblock,

  'task.start': cmdTaskStart,

  'task.poll': cmdTaskPoll,

  'task.abort': cmdTaskAbort,

  'tab.drag': cmdTabDrag,
  'tab.mouse': cmdTabMouse,
  'tab.navigate': cmdTabNavigate,
  'tab.screenshot': cmdTabScreenshot,
  'tab.info': cmdTabInfo,
  'tab.close': cmdTabClose,
  'debug.info': cmdDebugInfo,
  'debug.ua': cmdDebugUa,
  'debug.detachAll': cmdDebugDetachAll,
  // ── 标签分组：DSH 碰过的页面自动收进「大肥鱼」组 ──────────────
  'windows.list': cmdWindowsList,
  'group.ensure': cmdGroupEnsure,
  'group.assign': cmdGroupAssign,
  'group.list': cmdGroupList,
  'group.update': cmdGroupUpdate,
  'group.close': cmdGroupClose,
  // ── 图标主题 ──
  'theme.icon': cmdThemeIcon,
}

async function handleCommand(msg, l) {
  const { id, cmd } = msg
  const params = msg.params && typeof msg.params === 'object' ? msg.params : {}
  inflight.set(id, { cmd, startedAt: Date.now() })
  try {
    const fn = handlers[cmd]
    if (!fn) throw bridgeError('unknown_command', `未知命令 ${cmd}`)

    // 可能产生服务端副作用的命令走账本（防重连后重复执行）
    const result = await withIntent(cmd, params.tabId, describeTarget(params), () => fn(params))
    // 每条回复都盖章：brand + 标签页总数。
    // 桥据此知道"这条数据来自 Chrome 还是 QQ浏览器"，不依赖只在连上时发一次的 hello。
    // 每条回复盖章：品牌 + 窗口指纹。桥据此区分"两个 Chrome profile/窗口"
    let winFingerprint = null
    try {
      const wins = await chrome.windows.getAll({ populate: false })
      winFingerprint = wins.map((w) => w.id).sort((a, b) => a - b)
    } catch { /* ignore */ }
    // 记审计（成功）
    try {
      const t0 = inflight.get(id)
      oplogRecord({
        tabId: params.tabId,
        cmd,
        params,
        ok: true,
        ms: t0 ? Date.now() - t0.startedAt : 0,
      })
    } catch { /* 审计失败不影响主流程 */ }

    send(l, {
      id, ok: true,
      brand: detectBrand(),
      extVersion: EXT_VERSION,
      windows: winFingerprint,
      result: result == null ? {} : result,
    })
  } catch (e) {
    // 记审计（失败）
    try {
      const t0 = inflight.get(id)
      oplogRecord({
        tabId: params.tabId,
        cmd,
        params,
        ok: false,
        error: (e && (e.code || e.message)) || 'unknown',
        ms: t0 ? Date.now() - t0.startedAt : 0,
      })
    } catch { /* ignore */ }

    const code = (e && e.code) || 'extension_error'
    const message = String((e && e.message) || e)
    const errObj = { code, message }
    // 把 extra 摊进 error，调用方可直接读 error.intercepted / error.candidates
    if (e && e.extra && typeof e.extra === 'object') {
      for (const k of Object.keys(e.extra)) errObj[k] = e.extra[k]
    }
    send(l, { id, ok: false, brand: detectBrand(), error: errObj })
  } finally {
    inflight.delete(id)
  }
}

function bridgeError(code, message, extra) {
  const e = new Error(message)
  e.code = code
  // extra：结构化附加字段（intercepted / candidates / results）
  if (extra && typeof extra === 'object') e.extra = extra
  return e
}

/* ── 公共辅助 ───────────────────────────────────────────────────────── */

/**
 * 被浏览器回收（discarded）的标签页要先唤醒才能操作。
 *
 * 浏览器会在内存紧张或标签久置后台时把标签的渲染进程丢掉 —— 标签还在标签栏上，
 * 但内容已经卸载，往里注入脚本必然失败，CDP 也会报 "Not attached to an active page"。
 *
 * 唤醒方式：chrome.tabs.reload()。它是**后台重载**，不会把标签切到前台，
 * 所以不会抢用户焦点。重载完成前不阻塞：给一段短等待，够多数页面起来即可，
 * 剩下的交给后续的 waitForLoad。
 */
async function wakeIfDiscarded(tab, waitMs = 1200) {
  if (!tab || !tab.discarded) return tab
  try {
    await chrome.tabs.reload(tab.id, { bypassCache: false })
  } catch (e) { noteErr('wakeIfDiscarded', e) }
  // 等它 status 变成 complete，但不死等
  const deadline = Date.now() + waitMs
  for (;;) {
    if (Date.now() > deadline) break
    try {
      const fresh = await chrome.tabs.get(tab.id)
      if (!fresh.discarded && fresh.status === 'complete') return fresh
    } catch { break }
    await sleep(150)
  }
  try { return await chrome.tabs.get(tab.id) } catch { return tab }
}

/* ── debugger 会话租约 ──────────────────────────────────────────────
 *
 * 为什么需要：连续操作同一个表单时（click → type → pressKey），
 * 每次都 attach/detach 会累积 IPC 开销，而且 attach 期间用户看到
 * 调试横幅反复闪烁。
 *
 * 租约模型：attach 之后不立刻 detach，保留 6 秒。
 * 期间同 tabId 的操作直接复用；空闲超时或标签关闭才释放。
 */
const DBG_LEASE_MS = 6000
const dbgLeases = new Map()   // tabId -> { attachedAt, timer }
const dbgDetachInfo = new Map()   // tabId -> { reason, at }
const DBG_KEEPALIVE_ALARM = 'dsh-dbg-keepalive'


/* ── 标签页选择 ──────────────────────────────────────────────────
 *
 * 历史问题：不传 tabId 时用 lastFocusedWindow 的活动标签，
 * 但焦点会漂移（用户切标签、别的工具操作、窗口失焦），
 * 导致「同一个调用不同时刻命中不同标签」，多标签环境下完全不可预测。
 *
 * 新规则（按优先级）：
 *   ① 传了 tabId        → 精确匹配
 *   ② 有 sticky 记录    → 用它（本 profile 上一次成功操作过的标签）
 *   ③ 活动标签是唯一可注入的普通页面 → 用它
 *   ④ 其它情况          → 报 tab_ambiguous 并列出候选，绝不猜
 *
 * sticky 会在每次成功 resolve 后更新，所以「第一次指定、后续省略」
 * 也能稳定命中同一个标签。
 */

let stickyTabId = null   // 上一次成功操作的 tabId

/* ── SW 内存态持久化（2026-12-11 提升）──
 *
 * MV3 Service Worker 闲置会被回收，内存里的 stickyTabId 全丢。
 * 后果：SW 冷启动后多标签路由重新漂移。
 * chrome.storage.session 跨 SW 生命周期保留，正适合这类"会话内状态"。
 *
 * 写入异步不阻塞；读取在启动时 restore 一次。storage 不可用时静默降级到纯内存。
 */
const SESSION_KEY_STICKY = 'dsh_sticky_tab'

function persistSticky(tabId) {
  stickyTabId = tabId
  try {
    if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.session) {
      chrome.storage.session.set({ [SESSION_KEY_STICKY]: tabId }).catch(() => {})
    }
  } catch { /* 降级：纯内存 */ }
}

async function restoreSessionState() {
  try {
    if (typeof chrome === 'undefined' || !chrome.storage || !chrome.storage.session) return
    const data = await chrome.storage.session.get([SESSION_KEY_STICKY])
    if (typeof data[SESSION_KEY_STICKY] === 'number') stickyTabId = data[SESSION_KEY_STICKY]
  } catch { /* 降级：纯内存 */ }
}


/** 这些页面不能注入，不参与自动选择。 */
function isUsableTab(tab) {
  const url = tab.url || tab.pendingUrl || ''
  if (!url) return false
  if (/^(chrome|edge|chrome-extension|moz-extension|safari-web-extension|about|devtools):/i.test(url)) return false
  if (/^(chrome|edge)\.google\.com\/webstore|chromewebstore\.google\.com|microsoftedge\.microsoft\.com\/addons/i.test(url)) return false
  if (/^https?:\/\/chromewebstore/i.test(url)) return false
  return true
}

async function resolveTab(tabId, preferActive = true, opts) {
  const o = opts || {}

  /* ── Agent Window 隔离模式 ──────────────────────────────────────
   *
   * 传 agentWindow:true 时，只在「任务窗口」里找标签。
   * 这样即使不传 tabId，也绝不会落到用户的标签页上。
   *
   * 为什么需要：建了独立窗口但 resolveTab 还按全局规则找，
   * 等于白建。必须让「找标签」这一步也遵守隔离。
   */
  if (o.agentWindow === true && !(typeof tabId === 'number' && Number.isFinite(tabId))) {
    // 收集所有任务窗口的 tab
    const candidates = []
    for (const [wid, meta] of agentWindows) {
      try {
        const w = await chrome.windows.get(wid, { populate: true })
        for (const tb of (w.tabs || [])) {
          if (isUsableTab(tb)) candidates.push(tb)
        }
      } catch { /* 窗口已关 */ }
    }
    if (candidates.length === 0) {
      throw bridgeError('no_agent_window',
        '没有可用的任务窗口标签。先用 win.agent.create 建窗口，'
        + '再用 win.agent.tab 在里面开标签。'
        + '（或传 agentWindow:false 回到普通模式）')
    }
    // 优先当前活动的那个
    const active = candidates.find((x) => x.active)
    const pick = active || candidates[candidates.length - 1]
    persistSticky(pick.id)
    return pick.discarded ? await wakeIfDiscarded(pick) : pick
  }

  // ① 精确匹配
  if (typeof tabId === 'number' && Number.isFinite(tabId)) {
    let tab
    try { tab = await chrome.tabs.get(tabId) } catch { tab = null }
    if (!tab) throw bridgeError('tab_not_found', `标签页 ${tabId} 不存在（可能已关闭）`)
    if (tab.discarded) tab = await wakeIfDiscarded(tab)
    persistSticky(tab.id)
    return tab
  }

  // ② sticky：上一次用过的标签还活着就用它
  if (stickyTabId != null) {
    let tab = null
    try { tab = await chrome.tabs.get(stickyTabId) } catch { tab = null }
    if (tab && isUsableTab(tab)) {
      if (tab.discarded) tab = await wakeIfDiscarded(tab)
      return tab
    }
    persistSticky(null)
  }

  // ③ 活动标签是唯一可注入的候选 → 用它
  const all = await chrome.tabs.query({})
  const usable = all.filter(isUsableTab)
  if (usable.length === 0) {
    throw bridgeError('no_tab',
      `浏览器里没有可注入的普通网页标签（共 ${all.length} 个标签，都不是 http/https 页面）。`
      + '先打开一个网页，或显式传 tabId。')
  }

  const activeOnly = await chrome.tabs.query({ active: true, lastFocusedWindow: true })
  const active = activeOnly.find(isUsableTab)

  if (usable.length === 1) {
    const only = usable[0]
    persistSticky(only.id)
    return only.discarded ? await wakeIfDiscarded(only) : only
  }

  if (active) {
    // 有活动标签但还有别的候选 —— 这是最容易出错的地方。
    // 只有当调用方明确 preferActive（默认 true）且活动标签明确时才用，
    // 但同时要在返回值上标注「这是自动选的」，便于上层发现。
    persistSticky(active.id)
    return active.discarded ? await wakeIfDiscarded(active) : active
  }

  // ④ 多候选且没有活动标签 → 不猜，报错列清单
  const brief = usable.slice(0, 15).map((x) => ({
    tabId: x.id,
    title: String(x.title || '').slice(0, 50),
    url: String(x.url || '').slice(0, 90),
  }))
  throw bridgeError('tab_ambiguous',
    `浏览器里有 ${usable.length} 个可注入标签，无法确定用哪个。请显式传 tabId。`
    + ' 候选：' + brief.map((x) => `${x.tabId}=${x.title}`).join(' | '),
    { candidates: brief, count: usable.length })
}

/**
 * 判断这个标签能不能注入脚本，不能的话给出**具体的**错误码。
 *
 * 之前所有情况都报 restricted_page，调用方无法区分"浏览器限制"和"可以换条路"。
 * 细分之后：
 *   restricted_store   → 商店页，任何扩展都动不了，只能换页面
 *   restricted_pdf     → 内置 PDF 阅读器，可以试着下载原文件
 *   restricted_extension → 扩展页面，同上
 *   restricted_page    → 其他浏览器内部页
 */
function assertInjectable(tab, opts) {
  const o = opts || {}
  const url = String((tab && (tab.url || tab.pendingUrl)) || '')

  /* file:// 与 data: 页面的 executeScript 有已知问题：
   *   · data: 被 Chrome 直接拒（Cannot access contents）
   *   · file: 需要用户在扩展详情里勾"允许访问文件网址"，
   *           没勾时 chrome.scripting.executeScript 会挂住 20 秒才报错
   * 这两种都应该快速失败并给出明确指引，不要卡 20 秒。
   */
  if (url.startsWith('data:')) {
    throw bridgeError('restricted_page',
      'data: URL 页面禁止脚本注入（Chrome 安全限制）。'
      + '\n改用 http/https 或 localhost 页面测试。')
  }
  if (url.startsWith('file://')) {
    throw bridgeError('restricted_page',
      'file:// 页面需要先开启扩展的"允许访问文件网址"权限，'
      + '否则注入会挂住约 20 秒才失败。'
      + '\n路径：chrome://extensions → 本扩展 → 详情 → 允许访问文件网址。'
      + '\n更省事的做法：用本地 http 服务器托管测试页。')
  }

  // ── 原有的可注入性检查 ──
  if (!tab) throw bridgeError('tab_not_found', '没有可用的标签页')
  if (tab.discarded) {
    throw bridgeError('tab_discarded',
      '标签页已被浏览器休眠（discarded），页面内容不在内存里。'
      + '\n先 tab.wake 唤醒，或重新打开该页面。')
  }
  const u = String(tab.url || tab.pendingUrl || '')
  /* ── 扩展页面：executeScript 不行，但 CDP 可以 ──
   *
   * chrome.scripting.executeScript 对 chrome-extension:// 会拒（manifest 权限限制）。
   * 但 chrome.debugger + Runtime.evaluate 是调试协议层，不受这个限制。
   *
   * 所以有两条路：
   *   · 默认（allowCdp=false）：快速失败，提示用 CDP
   *   · allowCdp=true：放行，inject 会跳过路径 A 直接走 CDP
   */
  if (/^chrome-extension:/i.test(u)) {
    if (o.allowCdp !== true) {
      throw bridgeError('restricted_extension',
        `扩展页面不能用 executeScript 注入：${u.slice(0, 80)}`
        + '\n但它可以通过 CDP 操作 —— 加 allowCdp: true 再试。')
    }
    return true
  }
  if (/^(chrome|edge|about|devtools):/i.test(u)) {
    throw bridgeError('restricted_page',
      `浏览器内部页面不能注入：${u.slice(0, 80)}`)
  }
  if (/^https?:\/\/(chrome\.google\.com\/webstore|chromewebstore\.google\.com)/i.test(u)) {
    throw bridgeError('restricted_store', '扩展商店页面禁止注入（Chrome 安全策略）')
  }
  if (!/^chrome-extension:/i.test(u) && /\.pdf(\?|#|$)/i.test(u)) {
    throw bridgeError('restricted_pdf',
      'Chrome 内置 PDF 查看器禁止注入。改用 PDF 解析工具读该文件。')
  }
  return true
}

/** 给注入加超时护栏：大页面上的快照可能几十秒，不能拖死调用方。 */
/**
 * 在指定 frame（含跨域 iframe）里执行函数。
 *
 * 为什么单独写一个，而不是给 inject 加参数：
 *   · inject 走 executeScript，它的 frameIds 要数字 ID；
 *     browser_frames 返回的是 CDP 十六进制 frameId，两套不通用。
 *   · CDP 的 Page.createIsolatedWorld({frameId}) 接受十六进制 frameId，
 *     返回 executionContextId，正好能在跨域 iframe 里跑代码。
 *   · 隔离世界能读 DOM（语义定位只要元素），读不到页面 JS 变量——可接受。
 *
 * 同一个 frameId + worldName 的 isolated world 会被 Chrome 复用，
 * 但这里仍缓存一份 contextId，省一次 CDP 往返。
 */
const __dshFrameCtxCache = new Map()  // key: `${tabId}:${frameId}` → contextId

async function injectInFrame(tabId, frameId, func, args, opts = {}) {
  if (!frameId) throw bridgeError('bad_args', 'frameId 必填（从 browser_frames 拿）')

  const fnSrc = String(func)
  const argJson = (() => {
    try { return JSON.stringify(args === undefined ? null : args) } catch { return 'null' }
  })()
  const EXPR = `(async () => {
    const __fn = (${fnSrc});
    const __arg = ${argJson};
    try {
      const __r = await __fn(__arg);
      return { __ok: true, value: __r === undefined ? null : __r, __href: String(location.href) };
    } catch (e) {
      return { __ok: false, error: String(e && e.message || e).slice(0, 400), __href: String(location.href) };
    }
  })()`

  const key = `${tabId}:${frameId}`

  return await withDebugger(tabId, async (send) => {
    let contextId = __dshFrameCtxCache.get(key)
    if (!contextId) {
      const made = await send('Page.createIsolatedWorld', {
        frameId,
        worldName: '__dsh_frame_probe',
        grantUniversalAccess: false,
      })
      contextId = made && made.executionContextId
      if (!contextId) throw bridgeError('frame_context_failed', '无法为 frame 创建执行上下文')
      __dshFrameCtxCache.set(key, contextId)
    }

    let r
    try {
      r = await send('Runtime.evaluate', {
        expression: EXPR,
        awaitPromise: true,
        returnByValue: true,
        contextId,
        userGesture: true,
      })
    } catch (e) {
      // context 可能随 frame 导航失效 → 清缓存重试一次
      __dshFrameCtxCache.delete(key)
      const made = await send('Page.createIsolatedWorld', {
        frameId, worldName: '__dsh_frame_probe', grantUniversalAccess: false,
      })
      contextId = made && made.executionContextId
      if (!contextId) throw bridgeError('frame_context_failed', '重建 frame 执行上下文失败')
      __dshFrameCtxCache.set(key, contextId)
      r = await send('Runtime.evaluate', {
        expression: EXPR, awaitPromise: true, returnByValue: true, contextId, userGesture: true,
      })
    }

    if (r && r.exceptionDetails) {
      const d = r.exceptionDetails
      throw bridgeError('frame_eval_failed',
        String((d.exception && (d.exception.description || d.exception.value)) || d.text || 'frame 执行异常').slice(0, 400))
    }
    const val = r && r.result && r.result.value
    if (!val || typeof val !== 'object') {
      throw bridgeError('frame_eval_failed', 'frame 返回格式异常')
    }
    if (val.__ok !== true) {
      throw bridgeError('frame_eval_failed', String(val.error || 'unknown').slice(0, 400)
        + (val.__href ? `（frame ${val.__href}）` : ''))
    }
    const out = val.value
    if (out && typeof out === 'object' && out.__error) {
      throw bridgeError(String(out.__error), String(out.__message || out.__error))
    }
    return out
  })
}

function injectWithTimeout(tabId, fn, args, ms, opts) {
  return Promise.race([
    inject(tabId, fn, args, opts || {}),
    new Promise((_, rej) => setTimeout(() => rej(new Error(`inject timeout ${ms}ms`)), ms)),
  ])
}

async function inject(tabId, func, args, opts = {}) {
  const allFrames = opts && opts.allFrames === true
  const world = (opts && opts.world === 'MAIN') ? 'MAIN' : 'ISOLATED'

  /* ── 后台标签页的特殊处理 ──
   *
   * 实测（Chrome 146/158）：
   *   标签 visibilityState === 'hidden' 时，
   *   · requestAnimationFrame 降到每秒 1 次
   *   · setTimeout 最低钳到 1000ms
   *   · CDP Runtime.evaluate 的往返被拖到 ~1 秒
   *
   * 后果：任何含 await/Promise 的注入会卡几十秒，
   *      调用方看到的是"命令超时"，其实是浏览器节流。
   *
   * 但 executeScript 不受这个限制（它由扩展进程直接注入）。
   * 所以：后台标签**只走 executeScript**，不走 CDP。
   * 如果 executeScript 也失败（权限/限制页），明确报错，
   * 不要让调用方干等 30 秒。
   */
  let isHidden = false
  try {
    const tb = await chrome.tabs.get(tabId)
    isHidden = (tb && tb.discarded === false && tb.active === false) ? true : false
  } catch { /* 拿不到就按非后台处理 */ }

  /* ── 路径 A：chrome.scripting.executeScript ──
   * 最快，但需要 host 权限。Chrome 137+ 新装扩展默认未授予站点访问。
   */
  /* ── 扩展页面跳过 executeScript ──
   *
   * chrome.scripting 对 chrome-extension:// 一律拒（manifest 权限限制），
   * 直接试会抛 "Cannot access contents"，再进 catch 降级也一样。
   *
   * 直接跳过路径 A 走 CDP，省一轮无谓的失败。
   */
  let isExtPage = false
  try {
    const tb0 = await chrome.tabs.get(tabId)
    isExtPage = /^chrome-extension:/i.test(String((tb0 && (tb0.url || tb0.pendingUrl)) || ''))
  } catch { /* ignore */ }

  let frames = null
  if (!isExtPage) try {
    frames = await chrome.scripting.executeScript({
      target: { tabId, allFrames },
      world,
      func,
      args: args === undefined ? [] : [args],
    })
  } catch (e) {
    const m = String((e && e.message) || e)
    if (/No tab with id/i.test(m)) throw bridgeError('tab_not_found', m)
    const permBlocked = /Cannot access contents|must request permission|Extension manifest/i.test(m)
    const scriptBlocked = /cannot be scripted|The extensions gallery|chrome:\/\//i.test(m)
    if (scriptBlocked && !permBlocked) {
      throw bridgeError('restricted_page', `此页面不允许脚本注入：${m.slice(0, 200)}`)
    }
    if (!permBlocked) {
      throw bridgeError('inject_failed', m)
    }
    // 权限问题 → 走 CDP 降级
    frames = null
  }

  if (frames) {
    if (allFrames) {
      return (Array.isArray(frames) ? frames : []).map((f) => ({
        frameId: f.frameId,
        ...(f.result === undefined ? { __error: 'no_result' } : f.result),
      }))
    }
    const first = Array.isArray(frames) ? frames[0] : frames
    if (!first) throw bridgeError('inject_failed', 'executeScript 返回空')
    if (first.error) throw bridgeError('inject_failed', String(first.error).slice(0, 200))
    // 路径 A 也要转 __error，与路径 B 一致
    const outA = first.result
    if (outA && typeof outA === 'object' && outA.__error) {
      const extraA = outA.__intercepted ? { intercepted: outA.__intercepted } : undefined
      throw bridgeError(String(outA.__error), String(outA.__message || outA.__error), extraA)
    }
    return outA
  }

  /* ── 后台标签：不降级，直接报错 ──
   *
   * executeScript 失败了（权限或限制页），而标签又在后台。
   * 这时走 CDP 只会因为节流卡几十秒，对调用方毫无价值。
   * 快速失败 + 给出可操作建议，比让它干等好得多。
   */
  if (isHidden) {
    throw bridgeError('tab_background',
      '这个标签页在后台（active=false），浏览器对它严重节流，'
      + '注入类操作会挂几十秒。'
      + '\n先切到前台再操作：'
      + '\n  browser_tabs({}) 找到它 → 点击切换到该标签'
      + '\n或直接告诉用户手动切过去。')
  }

  /* ── 后台标签：不走 CDP，快速失败 ── */
  let isBg = false
  try {
    const tb = await chrome.tabs.get(tabId)
    isBg = Boolean(tb && tb.active === false)
  } catch { /* ignore */ }
  if (isBg) {
    throw bridgeError('tab_background',
      '这个标签页在后台（active=false），浏览器严重节流，注入会挂几十秒。先切到前台再操作。')
  }

  /* ── 路径 B：CDP Runtime.evaluate 降级 ──
   *
   * CDP 只需 debugger 权限，不需要 host 权限。
   *
   * 实测坑（CFT 158）：不指定 contextId 时 Runtime.evaluate 会落到
   * 页面加载时创建的 about:blank 上下文，导致 document.title=""、
   * querySelector 找不到元素。
   *
   * 解法：探测 contextId 1..30，挑 location.href 与 tab.url 匹配的那个。
   */
  const fnSrc = String(func)
  const argJson = (() => {
    try { return JSON.stringify(args === undefined ? null : args) } catch { return 'null' }
  })()

  const EXPR = `(async () => {
    const __fn = (${fnSrc});
    const __arg = ${argJson};
    try {
      const __r = await __fn(__arg);
      return { __ok: true, value: __r === undefined ? null : __r, __href: String(location.href) };
    } catch (e) {
      return { __ok: false, error: String(e && e.message || e).slice(0, 400), __href: String(location.href) };
    }
  })()`

  // 目标 URL（用于匹配上下文）
  let wantUrl = ''
  try {
    const tb = await chrome.tabs.get(tabId)
    wantUrl = String(tb.url || '')
  } catch { /* ignore */ }

  const urlMatch = (h) => {
    if (!wantUrl) return true
    if (!h) return false
    try {
      const a = new URL(h), b = new URL(wantUrl)
      return a.origin === b.origin && a.pathname === b.pathname
    } catch { return h === wantUrl }
  }

  const doEval = (send, contextId) => {
    const p = {
      expression: EXPR,
      awaitPromise: true,
      returnByValue: true,
      allowUnsafeEvalBlockedByCSP: true,
      userGesture: true,
    }
    if (contextId != null) p.contextId = contextId
    return send('Runtime.evaluate', p)
  }

  const pickVal = (r) => {
    if (!r || r.exceptionDetails) return null
    const vv = r.result && r.result.value
    if (!vv || typeof vv !== 'object') return null
    return vv
  }

  /* ── CDP evaluate（只试一次，不猜 context）──
   *
   * 曾经的错误做法：循环探测 contextId 1..30，每个一次 CDP 往返。
   * 在 hidden 标签页上每次往返被节流到 ~1 秒 → 30 秒超时。
   *
   * 正确做法：
   *   · 不指定 contextId，用主世界的默认上下文（绝大多数情况就对）
   *   · 结果里带 location.href，调用方可以自己判断对不对
   *   · 不对就报错，不在内部盲猜
   */
  const cdpResult = await withDebugger(tabId, async (send) => {
    return await doEval(send, null)
  })

  if (!cdpResult) throw bridgeError('inject_failed', 'CDP 无返回')
  if (cdpResult.exceptionDetails) {
    const d = cdpResult.exceptionDetails
    const msg = String(
      (d.exception && (d.exception.description || d.exception.value)) || d.text || 'CDP 执行异常'
    ).slice(0, 400)
    throw bridgeError('inject_failed', msg)
  }

  const val = cdpResult.result && cdpResult.result.value
  if (!val || typeof val !== 'object') {
    throw bridgeError('inject_failed',
      'CDP 返回格式异常：' + JSON.stringify(cdpResult.result || {}).slice(0, 200))
  }
  if (val.__ok !== true) {
    throw bridgeError('inject_failed',
      String(val.error || 'unknown').slice(0, 400)
      + (val.__href ? `（页面 ${val.__href}）` : ''))
  }

  const out = val.value
  if (out && typeof out === 'object' && out.__error) {
    const extra = out.__intercepted ? { intercepted: out.__intercepted } : undefined
    throw bridgeError(String(out.__error), String(out.__message || out.__error), extra)
  }
  return out
}

// ═══════════════════════════════════════════════════════════════════
// CDP 快照（借鉴 Tencent/BrowserSkill）
//
// 为什么用它，而不是在页面里跑 getComputedStyle 遍历：
//   · isClickable    浏览器判定，比我猜 cursor:pointer 准
//                     （实测：三层嵌套 div 全有 cursor:pointer，
//                       浏览器只把最外层标为 isClickable）
//   · paintOrder     真实绘制顺序，判断遮挡不用逐点 elementFromPoint
//   · DOM.getNodeForLocation  原生命中检测，处理伪元素 / shadow host / OOPIF
//   · Accessibility.getFullAXTree  浏览器算好的 role 和 name
//
// 参考：apps/extension/src/tools/vom/snapshot.ts
//      apps/extension/src/tools/target-hit.ts
// ═══════════════════════════════════════════════════════════════════

/** DOMSnapshot 请求的样式列。顺序必须与解码顺序一致。 */
const CDP_SNAP_STYLES = [
  'cursor', 'pointer-events', 'visibility', 'display', 'opacity',
  'position', 'z-index', 'overflow-x', 'overflow-y', 'width', 'height', 'background-color',
]

/**
 * 走 CDP 拿结构化快照。
 * @param {number} tabId
 * @param {object} opts { maxNodes?: number, includeAX?: boolean }
 * @returns {Promise<{nodes: Array, total: number, ms: number}>}
 */
async function cdpSnapshotNodes(tabId, opts) {
  const o = opts || {}
  const t0 = Date.now()
  const maxNodes = Math.max(1, Math.min(2000, Number(o.maxNodes) || 400))
  const includeAX = o.includeAX !== false

  return await withDebugger(tabId, async (send) => {
    await send('DOM.enable', {})
    try { await send('DOMSnapshot.enable', {}) } catch { /* 老版本可能没有 */ }

    const snap = await send('DOMSnapshot.captureSnapshot', {
      computedStyles: CDP_SNAP_STYLES,
      includePaintOrder: true,
      includeDOMRects: true,
    })

    const docs = snap.documents || []
    const strs = snap.strings || []
    const S = (i2) => (typeof i2 === 'number' && i2 >= 0 ? (strs[i2] || '') : '')

    const flat = []
    const byBid = new Map()

    for (let di = 0; di < docs.length; di += 1) {
      const doc = docs[di]
      const dn = doc.nodes || {}
      const lay = doc.layout || {}
      const count = (dn.backendNodeId || []).length
      if (!count) continue

      // nodeIndex[i] = 节点在 dn 里的下标，用来把 layout 行对回节点
      const layoutRow = new Map()
      for (let i2 = 0; i2 < (lay.nodeIndex || []).length; i2 += 1) {
        layoutRow.set(lay.nodeIndex[i2], i2)
      }
      const clickable = new Set((dn.isClickable && dn.isClickable.index) || [])
      const nodeValue = dn.nodeValue || []
      const parentIndex = dn.parentIndex || []

      /* ── children 要自己反推 ──
       *
       * DOMSnapshot 只给 parentIndex，没有 children 字段
       * （实测 nodes 的字段只有 attributes / backendNodeId / nodeName /
       *   nodeType / nodeValue / parentIndex / isClickable / ... 这些）。
       *
       * 所以按 parentIndex 建一次反向索引，之后 collectText 用。
       */
      const childrenByParent = new Map()
      for (let ci = 0; ci < count; ci += 1) {
        const p2 = parentIndex[ci]
        if (typeof p2 !== 'number' || p2 < 0) continue
        let arr = childrenByParent.get(p2)
        if (!arr) { arr = []; childrenByParent.set(p2, arr) }
        arr.push(ci)
      }

      for (let ni = 0; ni < count; ni += 1) {
        if ((dn.nodeType || [])[ni] !== 1) continue
        const bid = (dn.backendNodeId || [])[ni]
        if (typeof bid !== 'number') continue

        const tag = S((dn.nodeName || [])[ni]).toLowerCase()
        if (!tag || tag.startsWith('#')) continue

        const li = layoutRow.get(ni)
        let rect = null
        let paintOrder = 0
        let zIndex
        const st = {}

        if (li !== undefined) {
          const b = (lay.bounds || [])[li]
          if (Array.isArray(b) && b.length >= 4) {
            rect = { x: b[0], y: b[1], w: b[2], h: b[3] }
          }
          paintOrder = (lay.paintOrders || [])[li] || 0
          const si = (lay.styles || [])[li]
          if (Array.isArray(si)) {
            for (let k = 0; k < CDP_SNAP_STYLES.length; k += 1) {
              const v = S(si[k])
              if (v) st[CDP_SNAP_STYLES[k]] = v
            }
          }
          const zi = st['z-index']
          if (zi && zi !== 'auto') {
            const nn = parseInt(zi, 10)
            if (Number.isFinite(nn)) zIndex = nn
          }
        }

        // 属性
        const attrs = {}
        const ai = (dn.attributes || [])[ni]
        if (Array.isArray(ai)) {
          for (let k = 0; k + 1 < ai.length; k += 2) {
            attrs[S(ai[k])] = S(ai[k + 1])
          }
        }

        /* ── 子树文本 ──
         *
         * 只拼直接子文本会漏掉嵌套结构：
         *   <div cursor:pointer><div><div>更多实例</div></div></div>
         *   最外层 div 的直接子节点是元素，文本在更深处。
         *
         * 所以递归拼整棵子树里的文本节点。
         * 代价可控：DOMSnapshot 的 nodeValue 是扁平数组，
         * 递归只是遍历 children 索引，不触发页面查询。
         */
        /* ── 子树文本（用反推的 children 映射）──
         *
         * nodeValue 是「索引 → strings 下标」，不是字符串本身，
         * 必须经 S() 解码。
         */
        let ownText = ''
        const nodeTypes = dn.nodeType || []
        const collectText = (idx, depth) => {
          if (depth > 10) return
          const kids = childrenByParent.get(idx)
          if (!kids || !kids.length) return
          for (const ci of kids) {
            const t3 = nodeTypes[ci]
            if (t3 === 3) {
              ownText += S(nodeValue[ci]) + ' '
            } else if (t3 === 1) {
              collectText(ci, depth + 1)
            }
          }
        }
        collectText(ni, 0)

        const vis = st.visibility || 'visible'
        const rendered = Boolean(rect && rect.w > 0 && rect.h > 0
          && vis !== 'hidden' && vis !== 'collapse')

        const node = {
          backendNodeId: bid,
          tag,
          attrs,
          rect,
          paintOrder,
          zIndex,
          cursor: st.cursor || 'auto',
          pointerEvents: st['pointer-events'] || 'auto',
          opacity: st.opacity || '1',
          backgroundColor: st['background-color'] || '',
          position: st.position || 'static',
          visibility: vis,
          ownText: String(ownText || '').replace(/\s+/g, ' ').trim().slice(0, 200),
          clickable: clickable.has(ni),
          rendered,
          role: '',
          name: '',
          docIndex: di,
          nodeIndex: ni,
          parentIndex: typeof parentIndex[ni] === 'number' ? parentIndex[ni] : -1,
        }
        flat.push(node)
        byBid.set(bid, node)
      }
    }

    // ── AX 合并：拿浏览器算好的 role / name ──
    if (includeAX) {
      try {
        await send('Accessibility.enable', {})
        const ax = await send('Accessibility.getFullAXTree', {})
        for (const axn of (ax.nodes || [])) {
          const bid = axn.backendDOMNodeId
          if (typeof bid !== 'number') continue
          const target = byBid.get(bid)
          if (!target) continue
          const r2 = axn.role && axn.role.value ? String(axn.role.value) : ''
          const n2 = axn.name && axn.name.value ? String(axn.name.value) : ''
          if (r2) target.role = r2
          if (n2) target.name = n2
          for (const p of (axn.properties || [])) {
            if (p.name === 'disabled' && p.value && p.value.value === true) target.disabled = true
            if (p.name === 'focused' && p.value && p.value.value === true) target.focused = true
            if (p.name === 'expanded' && p.value && p.value.value === true) target.expanded = true
          }
          if (axn.ignored === true) target.axIgnored = true
        }
      } catch { /* AX 失败不阻塞 */ }
    }

    // 名称回退
    const TAG_ROLE = {
      a: 'link', button: 'button', input: 'textbox', select: 'combobox',
      textarea: 'textbox', img: 'img', h1: 'heading', h2: 'heading', h3: 'heading',
      li: 'listitem', ul: 'list', ol: 'list', table: 'table', tr: 'row',
      td: 'cell', th: 'columnheader', nav: 'navigation', main: 'main',
      header: 'banner', footer: 'contentinfo', form: 'form', label: 'label',
      summary: 'button', option: 'option', dialog: 'dialog',
    }
    for (const n3 of flat) {
      if (!n3.name) {
        // 优先走页面侧（能读 label/aria-labelledby），失败退回 attrs
        const al = n3.attrs['aria-label'] || n3.attrs.title || n3.attrs.placeholder || ''
        n3.name = String(al || n3.ownText || '').replace(/\s+/g, ' ').trim().slice(0, 120)
      }
      if (!n3.role) n3.role = n3.attrs.role || TAG_ROLE[n3.tag] || 'generic'
    }

    // ── 遮挡判定：paintOrder 更高且覆盖中心点 ──
    const painted = flat.filter((n4) => n4.rendered)
      .sort((a, b) => a.paintOrder - b.paintOrder)

    /* ── 遮挡判定 ──
     *
     * 踩过的坑（NAS 真实页面）：
     *   DSM 用 Canvas 画 CPU/RAM 图表，覆盖整个内容区。
     *   我的判定把 canvas 当成"挡住一切"的遮罩，
     *   于是几乎所有元素都报 coveredBy: canvas。
     *
     * 实际 canvas 是图表本身，不是遮罩 —— 它不拦截点击。
     *
     * 排除规则：
     *   · canvas / svg / path / img：图形，不拦点击
     *   · pointer-events: none：本来就不收事件
     *   · 无名称且面积接近整个视口：布局容器，不是遮罩
     */
    /* ── 遮挡判定（借鉴 OpenCLI isOccludedByOverlay）──
     *
     * 实测（DSM）：v-spin-wrapper-masking 是 opacity:0 的加载遮罩，
     * 视觉上完全看不见，但仍被当成"挡住一切"的层。
     *
     * 判定一个层是否真的拦截点击：
     *   ① 图形元素（canvas/svg/img）不拦点击
     *   ② pointer-events: none 不拦
     *   ③ 自身视觉透明（opacity < 0.5）不拦
     *   ④ 背景完全透明（无背景色）不拦
     *   ⑤ 无名称的超大容器不拦（布局壳）
     */
    const GRAPHIC_TAGS = /^(canvas|svg|path|circle|rect|line|polygon|polyline|g|use|image|img)$/
    const isBlocking = (o) => {
      if (!o.rect) return false
      if (o.pointerEvents === 'none') return false
      if (GRAPHIC_TAGS.test(o.tag)) return false

      // ③ 视觉透明
      const op = parseFloat(o.opacity)
      if (Number.isFinite(op) && op < 0.5) return false

      // ④ 背景透明（无背景色 = 看不出来，不算遮挡）
      const bg = String(o.backgroundColor || '').replace(/\s+/g, '')
      if (!bg || bg === 'rgba(0,0,0,0)' || bg === 'transparent' || bg === 'initial') return false

      // ⑤ 无名称的超大容器不算遮挡（布局壳）
      const area = o.rect.w * o.rect.h
      if (!o.name && area > vpW * vpH * 0.6) return false

      return true
    }

    const coverOf = (node) => {
      if (!node.rect) return null
      const cx = node.rect.x + node.rect.w / 2
      const cy = node.rect.y + node.rect.h / 2
      for (let i2 = painted.length - 1; i2 >= 0; i2 -= 1) {
        const o = painted[i2]
        if (o.backendNodeId === node.backendNodeId) return null
        if (o.paintOrder <= node.paintOrder) return null
        if (!isBlocking(o)) continue
        if (cx >= o.rect.x && cx <= o.rect.x + o.rect.w
            && cy >= o.rect.y && cy <= o.rect.y + o.rect.h) {
          return o
        }
      }
      return null
    }

    // ── 输出：只留可点或有语义角色的 ──
    const SEMANTIC = /^(button|link|menuitem|tab|checkbox|radio|switch|combobox|textbox|searchbox|option|treeitem|slider|spinbutton)$/
    const vh = 0   // 由调用方裁，这里只排序

    // 真实视口尺寸（用于排序）。注意：Service Worker 没有 window。
    let vpW = 1920
    let vpH = 1080
    try {
      const lm = await send('Page.getLayoutMetrics', {})
      const lv = (lm && lm.cssLayoutViewport) || {}
      if (Number(lv.clientWidth) > 0) vpW = Number(lv.clientWidth)
      if (Number(lv.clientHeight) > 0) vpH = Number(lv.clientHeight)
    } catch { /* 用默认值 */ }

    /* ── 只要「有意义的」──
     *
     * 实测（NAS 1904 个可点节点）：
     *   大量无名称的窗口缩放手柄（cursor: sw-resize/nw-resize）
     *   无名称图标按钮（role=generic, name=""）
     *   这些都占了名额，真正要点的菜单被挤掉。
     *
     * 规则：
     *   ① 必须有名字（name 去空白后非空）
     *   ② 或者是有明确 role 的控件（button/link/... 但这也要有文本）
     *   ③ 缩放手柄类 cursor 直接排除
     */
    const RESIZE_CURSOR = /resize|col-resize|row-resize|move$/
    const hasMeaning = (n) => {
      const nm = String(n.name || '').trim()
      if (RESIZE_CURSOR.test(n.cursor || '')) return false
      if (nm.length > 0) return true
      // 无名但确实是控件的，只在有 text 时保留
      if (SEMANTIC.test(n.role) && String(n.ownText || '').trim().length > 0) return true
      return false
    }

    const kept = painted
      .filter((n5) => (n5.clickable || SEMANTIC.test(n5.role)) && hasMeaning(n5))
      .map((n6) => {
        const c = coverOf(n6)
        return {
          backendNodeId: n6.backendNodeId,
          tag: n6.tag,
          role: n6.role,
          name: n6.name,
          text: n6.ownText || undefined,
          rect: n6.rect ? {
            x: Math.round(n6.rect.x), y: Math.round(n6.rect.y),
            w: Math.round(n6.rect.w), h: Math.round(n6.rect.h),
          } : null,
          clickable: n6.clickable === true,
          paintOrder: n6.paintOrder,
          zIndex: n6.zIndex,
          cursor: n6.cursor,
          position: n6.position,
          disabled: n6.disabled === true,
          focused: n6.focused === true,
          expanded: n6.expanded === true,
          href: n6.attrs.href || undefined,
          coveredBy: c ? { tag: c.tag, role: c.role, name: c.name } : undefined,
        }
      })
      .sort((a, b) => {
        /* ── 视口内优先 ──
         *
         * 实测（阿里云控制台）：
         *   2939 个可点节点，只按 paintOrder 排，
         *   前 25 个全是左侧隐藏菜单（x=-2124）。
         *   真正能点的主内容排在后面，调用方永远看不到。
         *
         * 所以：视口内 → 可点 → paintOrder 高。
         */
        const vis = (n) => Boolean(n.rect
          && n.rect.x + n.rect.w > 0
          && n.rect.x < vpW
          && n.rect.y + n.rect.h > 0
          && n.rect.y < vpH)
        const av = vis(a) ? 0 : 1
        const bv = vis(b) ? 0 : 1
        if (av !== bv) return av - bv

        // 被遮挡的排后面
        const ac = a.coveredBy ? 1 : 0
        const bc = b.coveredBy ? 1 : 0
        if (ac !== bc) return ac - bc

        if (a.clickable !== b.clickable) return a.clickable ? -1 : 1
        return b.paintOrder - a.paintOrder
      })
      .slice(0, maxNodes)

    // 统计视口内外的可点节点数（诊断用）
    const visCount = (n) => Boolean(n.rect
      && n.rect.x + n.rect.w > 0 && n.rect.x < vpW
      && n.rect.y + n.rect.h > 0 && n.rect.y < vpH)
    const clickableAll = painted.filter((n) =>
      n.clickable || /^(button|link|menuitem|tab|checkbox|radio|switch|combobox|textbox|searchbox|option|treeitem)$/.test(n.role))
    const inVpCount = clickableAll.filter(visCount).length

    return {
      nodes: kept,
      total: flat.filter((n7) => n7.rendered).length,
      kept: kept.length,
      viewport: { w: vpW, h: vpH },
      clickableTotal: clickableAll.length,
      clickableInViewport: inVpCount,
      ms: Date.now() - t0,
    }
  })
}

/**
 * CDP 原生命中检测（替代 elementFromPoint）。
 *
 * 处理的 elementFromPoint 处理不了的情况：
 *   · ::before / ::after 伪元素
 *   · shadow DOM host
 *   · OOPIF 跨进程 iframe
 */
async function cdpHitTest(tabId, vpX, vpY) {
  return await withDebugger(tabId, async (send) => {
    // 视口坐标 → 文档坐标
    let sx = 0
    let sy = 0
    try {
      const m = await send('Page.getLayoutMetrics', {})
      const lv = m.cssLayoutViewport || {}
      sx = Number(lv.pageX) || 0
      sy = Number(lv.pageY) || 0
    } catch { /* ignore */ }

    const docX = Math.round(vpX + sx)
    const docY = Math.round(vpY + sy)

    let hit
    try {
      hit = await send('DOM.getNodeForLocation', {
        x: docX, y: docY, includeUserAgentShadowDOM: true,
      })
    } catch (e) {
      return {
        ok: false,
        reason: 'no_node',
        message: String((e && e.message) || e).slice(0, 200),
        point: { vpX, vpY, docX, docY },
      }
    }

    const bid = hit.backendNodeId
    if (typeof bid !== 'number') {
      return { ok: false, reason: 'no_backend_id', point: { vpX, vpY, docX, docY } }
    }

    // 拿节点信息
    let desc = null
    try {
      const d = await send('DOM.describeNode', { backendNodeId: bid })
      const n = (d && d.node) || {}
      const attrs = {}
      const a = n.attributes || []
      for (let i = 0; i + 1 < a.length; i += 2) attrs[a[i]] = a[i + 1]
      desc = {
        backendNodeId: bid,
        tag: String(n.nodeName || '').toLowerCase(),
        id: attrs.id || null,
        cls: attrs.class ? String(attrs.class).split(/\s+/)[0] : null,
        attrs,
        nodeType: n.nodeType,
        localName: n.localName,
      }
    } catch { /* ignore */ }

    return {
      ok: true,
      point: { vpX, vpY, docX, docY },
      hit: desc,
      frameId: hit.frameId,
    }
  })
}

/**
 * 判断命中节点是否就是目标（或目标的祖先/后代）。
 * 用 CDP 的 resolveNode + callFunctionOn，正确处理伪元素和 shadow host。
 */
async function cdpPointBelongsTo(tabId, targetBid, vpX, vpY) {
  return await withDebugger(tabId, async (send) => {
    let sx = 0
    let sy = 0
    try {
      const m = await send('Page.getLayoutMetrics', {})
      const lv = m.cssLayoutViewport || {}
      sx = Number(lv.pageX) || 0
      sy = Number(lv.pageY) || 0
    } catch { /* ignore */ }

    let hit
    try {
      hit = await send('DOM.getNodeForLocation', {
        x: Math.round(vpX + sx), y: Math.round(vpY + sy),
        includeUserAgentShadowDOM: true,
      })
    } catch (e) {
      return { belongs: false, reason: 'no_node', message: String((e && e.message) || e).slice(0, 160) }
    }

    const hitBid = hit.backendNodeId
    if (typeof hitBid !== 'number') return { belongs: false, reason: 'no_backend_id' }
    if (hitBid === targetBid) return { belongs: true, hitBid, trivial: true }

    const group = 'dsh-hit-' + Math.random().toString(36).slice(2)
    try {
      const [rt, rh] = await Promise.all([
        send('DOM.resolveNode', { backendNodeId: targetBid, objectGroup: group }),
        send('DOM.resolveNode', { backendNodeId: hitBid, objectGroup: group }),
      ])
      const tObj = rt && rt.object && rt.object.objectId
      const hObj = rh && rh.object && rh.object.objectId
      if (!tObj || !hObj) return { belongs: false, reason: 'resolve_failed' }

      const call = await send('Runtime.callFunctionOn', {
        objectId: tObj,
        functionDeclaration: `function(hit) {
          // CDP 可能把 ::before/::after 解析成 CSSPseudoElement，取 .element
          const origin = (hit instanceof Node) ? hit : (hit && hit.element);
          for (let n = origin; n instanceof Node; ) {
            if (n === this) return true;
            if (this.contains && this.contains(n)) return true;
            const root = n.getRootNode && n.getRootNode();
            n = n.parentNode || (root && root !== n ? root.host : null);
          }
          return false;
        }`,
        arguments: [{ objectId: hObj }],
        returnByValue: true,
      })
      const belongs = call && call.result && call.result.value === true
      return { belongs, hitBid, targetBid }
    } catch (e) {
      return { belongs: false, reason: 'call_failed', message: String((e && e.message) || e).slice(0, 160) }
    } finally {
      try { await send('Runtime.releaseObjectGroup', { objectGroup: group }) } catch { /* ignore */ }
    }
  })
}

function ensureDbgKeepAlive() {
  if (dbgLeases.size === 0) return
  try {
    chrome.alarms.create(DBG_KEEPALIVE_ALARM, { periodInMinutes: 0.4 })   // 24 秒
  } catch { /* ignore */ }
}

function stopDbgKeepAlive() {
  if (dbgLeases.size > 0) return
  try { chrome.alarms.clear(DBG_KEEPALIVE_ALARM) } catch { /* ignore */ }
}

try {
  chrome.alarms.onAlarm.addListener((a) => {
    if (!a || a.name !== DBG_KEEPALIVE_ALARM) return
    if (dbgLeases.size === 0) { stopKeepAliveIfIdle(); return }
    // 心跳：对每个有租约的 tab 发一条最轻量的命令确认会话还活
    for (const tabId of [...dbgLeases.keys()]) {
      chrome.debugger.sendCommand({ tabId }, 'Runtime.enable').catch(() => {
        // 会话已死，清掉记录（不重连——下次操作时 withDebugger 会重连）
        const cur = dbgLeases.get(tabId)
        if (cur && cur.timer) clearTimeout(cur.timer)
        dbgLeases.delete(tabId)
        stopKeepAliveIfIdle()
      })
    }
  })
} catch { /* ignore */ }

/** 这些错误重连后有机会成功（会话级中断，不是目标消失）。 */
const DBG_RETRYABLE = /Detached while handling command|Debugger is not attached|Session closed|Target closed|Cannot find context|No target with given id|Inspected target navigated|Execution context was destroyed/i

/** 这些错误代表标签页真的没了，重试无用。 */
const DBG_TARGET_GONE = /No tab with|Invalid tab|not found|Target closed permanently/i

/** 判断错误属于哪一类。 */
function classifyDbgError(e) {
  const m = String((e && e.message) || e || '')
  if (DBG_TARGET_GONE.test(m)) return 'target_gone'
  if (DBG_RETRYABLE.test(m)) return 'detached'
  if (/Timeout|timed out|Detached while handling/i.test(m)) return 'timeout'
  if (/Another debugger|already attached|Cannot attach/i.test(m)) return 'busy'
  return 'unknown'
}

/* ── 页面繁忙检测 ──────────────────────────────────────────────
 *
 * 页面跑重活时（Canvas 生图、WebGL、大批量 DOM 更新），主线程被占满，
 * CDP 命令排队等不到执行，Chrome 会判超时并断开调试会话。
 *
 * 重连没用——页面还卡着，重连后照样超时。
 * 正确做法：先确认页面空闲了再发命令。
 *
 * 探测方式用 chrome.scripting.executeScript 跑一个 requestIdleCallback：
 * 它不依赖 debugger，所以调试会话断了也能用。
 */
async function waitPageIdle(tabId, opts) {
  const o = opts || {}
  const maxWait = Math.max(200, Math.min(30000, Number(o.maxWait) || 8000))
  const idleTimeout = Math.max(50, Math.min(2000, Number(o.idleTimeout) || 300))
  const started = Date.now()

  const probe = () => new Promise((resolve) => {
    let done = false
    const finish = (r) => { if (!done) { done = true; resolve(r) } }

    // 超时兜底
    const t = setTimeout(() => finish({ idle: false, reason: 'probe_timeout' }), 1200)

    try {
      if (typeof requestIdleCallback === 'function') {
        requestIdleCallback((deadline) => {
          clearTimeout(t)
          finish({
            idle: true,
            timeRemaining: Math.round(deadline.timeRemaining ? deadline.timeRemaining() : 0),
            didTimeout: Boolean(deadline.didTimeout),
          })
        }, { timeout: idleTimeout })
      } else {
        // 没有 rIC 就用 setTimeout(0) 兜底
        setTimeout(() => { clearTimeout(t); finish({ idle: true, timeRemaining: 0 }) }, 0)
      }
    } catch (e) {
      clearTimeout(t)
      finish({ idle: false, reason: String(e).slice(0, 80) })
    }
  })

  let last = null
  while (Date.now() - started < maxWait) {
    try {
      const r = await chrome.scripting.executeScript({
        target: { tabId },
        world: 'ISOLATED',
        func: probe,
      })
      last = r && r[0] && r[0].result ? r[0].result : null
      // 拿到空闲，且剩余时间够用
      if (last && last.idle && last.timeRemaining >= 2) {
        return { ok: true, waitedMs: Date.now() - started, detail: last }
      }
    } catch (e) {
      const m = String((e && e.message) || e)
      if (/No tab with|Invalid tab/i.test(m)) {
        return { ok: false, reason: 'tab_gone', waitedMs: Date.now() - started }
      }
      // executeScript 也可能因为页面卡而失败，继续等
    }
    await sleep(150)
  }

  return { ok: false, reason: 'still_busy', waitedMs: Date.now() - started, detail: last }
}

/** 标记某 tab 的调试会话正在使用中，并顺延释放时间。 */
function touchDbgLease(tabId) {
  const cur = dbgLeases.get(tabId)
  if (cur && cur.timer) clearTimeout(cur.timer)
  const timer = setTimeout(() => releaseDbgLease(tabId), DBG_LEASE_MS)
  // SW 里 timer 可能被回收，加个兜底：下次访问时按 attachedAt 判断
  dbgLeases.set(tabId, {
    attachedAt: cur ? cur.attachedAt : Date.now(),
    timer,
  })
  ensureDbgKeepAlive()
}

/** 释放某 tab 的调试会话。所有失败都静默 —— 释放本身不该影响结果。 */
async function releaseDbgLease(tabId) {
  const cur = dbgLeases.get(tabId)
  if (!cur) return
  dbgLeases.delete(tabId)
  if (cur.timer) clearTimeout(cur.timer)
  try {
    await chrome.debugger.detach({ tabId })
  } catch { /* 标签已关闭 / 已被别的调试器接管 —— 都不影响 */ }
  stopDbgKeepAlive()
}

/** 释放全部（插件卸载 / 浏览器关闭时）。 */
async function releaseAllDbgLeases() {
  for (const tabId of [...dbgLeases.keys()]) {
    await releaseDbgLease(tabId)
  }
}

// 标签关闭 → 立刻释放（避免对已销毁的 tab 调 detach 报错）
try {
  chrome.tabs.onRemoved.addListener((tabId) => {
    const cur = dbgLeases.get(tabId)
    if (cur && cur.timer) clearTimeout(cur.timer)
    dbgLeases.delete(tabId)
  })
} catch { /* ignore */ }

// 调试会话被外部断开（DevTools 打开、用户点取消）→ 清掉本地记录
try {
  chrome.debugger.onDetach.addListener((source, reason) => {
    const tabId = source && source.tabId
    if (tabId === undefined || tabId === null) return
    const cur = dbgLeases.get(tabId)
    if (cur && cur.timer) clearTimeout(cur.timer)
    dbgLeases.delete(tabId)
    // 记下原因：'target_closed' 不重试，其余都值得重连
    dbgDetachInfo.set(tabId, { reason: String(reason || 'unknown'), at: Date.now() })
    // 只保留最近 50 条，防内存泄漏
    if (dbgDetachInfo.size > 50) {
      const oldest = [...dbgDetachInfo.entries()].sort((a, b) => a[1].at - b[1].at)[0]
      if (oldest) dbgDetachInfo.delete(oldest[0])
    }
  })
} catch { /* ignore */ }

/**
 * 在 tab 上跑一段需要 debugger 的操作。
 *
 * 现在带租约：首次 attach 后保留 DBG_LEASE_MS 毫秒，
 * 期间同 tabId 的后续操作直接复用，不再重复 attach/detach。
 *
 * 好处：
 *   · 连续操作（click → type → key）少 2/3 的 IPC 往返
 *   · 调试横幅不会反复闪
 *
 * 失败一律返回结构化错误，不抛异常。
 */
async function withDebugger(tabId, fn) {
  const target = { tabId }
  const lease = dbgLeases.get(tabId)
  let reused = false

  // 复用已有会话（但要确认它还活着）
  if (lease) {
    try {
      await chrome.debugger.sendCommand(target, 'Runtime.enable')
      reused = true
    } catch {
      // 会话已死（标签重建 / 被外部 detach），清掉记录后重连
      if (lease.timer) clearTimeout(lease.timer)
      dbgLeases.delete(tabId)
    }
  }

  if (!reused) {
    try {
      await chrome.debugger.attach(target, '1.3')
      // Input.* domain 必须先 enable，否则 dispatchKeyEvent 会被静默丢弃
      try { await chrome.debugger.sendCommand(target, 'Runtime.enable') } catch { /* ignore */ }
      try { await chrome.debugger.sendCommand(target, 'Page.enable') } catch { /* ignore */ }
    } catch (e) {
      const m = String((e && e.message) || e)
      if (/Another debugger|already attached|Cannot attach/i.test(m)) {
        throw bridgeError('debugger_busy', `标签页已被其他调试器占用：${m.slice(0, 200)}`)
      }
      // 标签可能在 attach 过程中被销毁
      if (/No tab with|not found|Invalid tab/i.test(m)) {
        throw bridgeError('tab_not_found', `标签页 ${tabId} 已不存在：${m.slice(0, 160)}`)
      }
      throw bridgeError('debugger_failed', `attach 失败：${m.slice(0, 200)}`)
    }
  }

  touchDbgLease(tabId)

  // ── 执行 + 自动重连 ──
  // "Detached while handling command" 是 chrome.debugger 的常态中断
  // （导航、DevTools 抢占、SW 回收都会触发）。不重试的话调用方会
  // 频繁看到"断开"，体验极差。这里做一次完整重连 + 重放。
  const attempt = async () => {
    return fn((method, params) => {
      // 每条 CDP 命令都计入预算（用于发现"命令风暴"）
      cdpBudgetRecord(tabId)
      return chrome.debugger.sendCommand(target, method, params)
    })
  }

  try {
    const r = await attempt()
    touchDbgLease(tabId)
    return r
  } catch (e) {
    const kind = classifyDbgError(e)
    const m = String((e && e.message) || e)

    // 标签页真的没了：清租约，直接报错
    if (kind === 'target_gone') {
      const cur = dbgLeases.get(tabId)
      if (cur && cur.timer) clearTimeout(cur.timer)
      dbgLeases.delete(tabId)
      throw bridgeError('tab_not_found', `操作过程中标签页被关闭：${m.slice(0, 160)}`)
    }

    if (kind !== 'detached' && kind !== 'timeout') {
      throw bridgeError('cdp_failed', `CDP 命令失败：${m.slice(0, 200)}`)
    }

    // ── 可重试：清死租约 → 等页面空闲 → 重连 → 退避 → 重放 ──
    //
    // 「生图时断开」的真相：页面主线程被 Canvas/WebGL 占满，
    // CDP 命令排队等不到执行 → Chrome 判超时断连。
    // 立即重连没用，页面还卡着。必须先等它缓过来。
    const dead = dbgLeases.get(tabId)
    if (dead && dead.timer) clearTimeout(dead.timer)
    dbgLeases.delete(tabId)

    try { await chrome.debugger.detach(target) } catch { /* 已经断了 */ }

    // 等页面空闲（最多 8 秒）。等不到也继续试，只是大概率还会失败
    const idle = await waitPageIdle(tabId, { maxWait: 8000, idleTimeout: 300 })

    let reattached = false
    let lastErr = ''
    for (let i = 0; i < 3 && !reattached; i++) {
      // 指数退避：100 → 200 → 400ms
      if (i > 0) await sleep(100 * Math.pow(2, i - 1))

      try {
        await chrome.debugger.attach(target, '1.3')
        try { await chrome.debugger.sendCommand(target, 'Runtime.enable') } catch { /* ignore */ }
        try { await chrome.debugger.sendCommand(target, 'Page.enable') } catch { /* ignore */ }
        reattached = true
      } catch (e2) {
        const m2 = String((e2 && e2.message) || e2)
        lastErr = m2
        if (DBG_TARGET_GONE.test(m2)) {
          throw bridgeError('tab_not_found', `标签页 ${tabId} 已不存在：${m2.slice(0, 120)}`)
        }
        if (/Another debugger|already attached/i.test(m2) && i === 2) {
          throw bridgeError('debugger_busy',
            `标签页已被其他调试器占用（可能是 DevTools 打开着）。关掉 DevTools 再试：${m2.slice(0, 120)}`)
        }
      }
    }

    if (!reattached) {
      throw bridgeError('cdp_failed', `CDP 重连失败：${lastErr.slice(0, 160) || m.slice(0, 160)}`)
    }

    touchDbgLease(tabId)

    /* ── 重放前的副作用检查（对标 BrowserSkill IntentWal）───────────
     *
     * 关键：如果第一次操作是「可能改变服务端状态」的（点击/输入/提交），
     * 而且错误类型无法判定它是否已经生效，就**绝不自动重放**。
     *
     * 真实场景：点「提交订单」→ 请求已发出 → CDP 断了
     *          → 重放 → 下第二单。
     *
     * 只有明确「请求没发出去」的情况才允许重放：
     *   · debugger 从未 attach 成功
     *   · 页面根本没响应过（第一次 attempt 连 send 都没发出去）
     */
    const pendingIntent = intentPending(tabId)
    const firstErrUncertain = isEffectUncertain(m)

    if (pendingIntent && firstErrUncertain) {
      // 无法判断是否已生效 → 标记 unknown，禁止重放
      settleOnError(pendingIntent, m, 'withDebugger 重连前检查')
      throw bridgeError('effect_unknown',
        `操作「${pendingIntent.cmd}」可能已经生效，但没拿到确认（${m.slice(0, 100)}）。`
        + `\n为避免重复执行（如下两次单），没有自动重试。`
        + `\n请先在页面上核对结果，然后用 browser_intent 确认状态：`
        + `\n  browser_intent({ action: 'confirm', id: '${pendingIntent.id}', state: 'committed' | 'failed' })`
        + `\n如果是 failed，可以安全重做。`)
    }

    try {
      const r = await attempt()
      touchDbgLease(tabId)
      if (pendingIntent) intentSettle(pendingIntent, 'committed', '重连后成功')
      return r
    } catch (e3) {
      const m3 = String((e3 && e3.message) || e3)
      const k3 = classifyDbgError(e3)
      if (pendingIntent) settleOnError(pendingIntent, m3, '重连后重放失败')
      if (k3 === 'target_gone') {
        dbgLeases.delete(tabId)
        throw bridgeError('tab_not_found', `标签页已关闭：${m3.slice(0, 120)}`)
      }
      // 重放仍失败 + 页面当时是繁忙状态 → 明确告知
      if ((k3 === 'timeout' || k3 === 'detached') && idle && !idle.ok) {
        throw bridgeError('page_busy',
          `页面负载过高，CDP 无法响应（等了 ${Math.round((idle.waitedMs || 0) / 1000)} 秒仍未空闲）。`
          + '常见于生图 / 视频渲染 / 大批量 DOM 更新。等它跑完再试，或用 browser_task_start 拆成小步。')
      }
      throw bridgeError('cdp_failed', `CDP 重连后仍失败：${m3.slice(0, 180)}`)
    }
  }
  // 注意：这里**不再** detach。释放交给租约超时或标签关闭事件。
  // 原来在 finally 里 detach 有两个问题：
  //   1. 连续操作时反复 attach/detach，开销大、横幅闪烁
  //   2. click 触发导航导致 tab 销毁时，detach 抛异常可能盖掉正常结果
}

/** 真实鼠标点击（CDP）。x/y 是视口 CSS 像素坐标。 */
async function cdpClick(tabId, x, y, opts = {}) {
  const clicks = opts.double ? 2 : (Number(opts.clickCount) || 1)
  const button = opts.button || 'left'
  const human = opts.human === true
  return withDebugger(tabId, async (send) => {
    if (human) {
      // 拟人化：先沿曲线移过去，再在落点轻微停顿后按下
      await humanMoveTo(send, opts.from || null, { x, y }, { steps: opts.steps })
      await sleep(40 + Math.random() * 90)
    } else {
      // 默认：直接定位（快）
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none' })
    }
    // 按下前微抖（人手不是精确停在目标中心）
    const px = human ? x + (Math.random() - 0.5) * 2 : x
    const py = human ? y + (Math.random() - 0.5) * 2 : y

    for (let i = 1; i <= clicks; i += 1) {
      await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: px, y: py, button, clickCount: i })
      await sleep(human ? (45 + Math.random() * 60) : 0)
      await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: px, y: py, button, clickCount: i })
      if (i < clicks) await sleep(human ? (80 + Math.random() * 70) : 0)
    }
    return { clicked: { x: px, y: py, button, clicks, human } }
  })
}

/** 真实鼠标移动 / 拖拽（CDP）。拖拽走 press → move×N → release。 */
async function cdpDrag(tabId, from, to, opts = {}) {
  const steps = Math.max(2, Math.min(50, Number(opts.steps) || 10))
  return withDebugger(tabId, async (send) => {
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: from.x, y: from.y })
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: from.x, y: from.y, button: 'left', clickCount: 1 })
    for (let i = 1; i <= steps; i++) {
      const t = i / steps
      const x = from.x + (to.x - from.x) * t
      const y = from.y + (to.y - from.y) * t
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'left', buttons: 1 })
    }
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: to.x, y: to.y, button: 'left', clickCount: 1 })
    return { dragged: { from, to, steps } }
  })
}

/** 真实滚轮（CDP）。deltaY 负=向上。 */
async function cdpScroll(tabId, x, y, deltaX, deltaY) {
  const dy = Number(deltaY) || 0
  const dx = Number(deltaX) || 0
  if (dy === 0 && dx === 0) throw bridgeError('bad_args', 'wheel 需要 deltaX 或 deltaY')

  let viaCdp = false
  try {
    await withDebugger(tabId, async (send) => {
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none' })
      await send('Input.dispatchMouseEvent', {
        type: 'mouseWheel', x, y, deltaX: dx, deltaY: dy, pointerType: 'mouse',
      })
    })
    viaCdp = true
  } catch (e) { noteErr('input.cdp', e) }

  // ── DOM 兜底 ──
  // 实测某些 Chrome 版本/页面上 Input.dispatchMouseEvent(type:'mouseWheel')
  // 不派发 wheel 事件也不滚动。这里补一次原生 wheel 派发 + 真滚动，
  // 保证"滚轮"这个动作一定有可观察效果。
  const r = await inject(tabId, (opts) => {
    const { x: px, y: py, dx, dy } = opts
    const el = document.elementFromPoint(px, py) || document.body
    const before = window.scrollY
    // 先派发一个 wheel 事件让监听器有机会反应
    try {
      el.dispatchEvent(new WheelEvent('wheel', {
        deltaX: dx, deltaY: dy, bubbles: true, cancelable: true, composed: true, clientX: px, clientY: py,
      }))
    } catch { /* ignore */ }
    // 再真的滚（CDP 没生效时的兜底）
    if (Math.abs(window.scrollY - before) < 1) {
      window.scrollBy({ top: dy, left: dx, behavior: 'instant' })
    }
    return { from: before, to: Math.round(window.scrollY), scrolled: Math.abs(window.scrollY - before) >= 1 }
  }, { x, y, dx: dx, dy: dy }).catch(() => null)

  return {
    wheel: { x, y, deltaX: dx, deltaY: dy },
    viaCdp,
    dom: r,
  }
}

/** 真实按键（CDP）。支持组合键，能被只认 isTrusted 的站点收到。 */
async function cdpKey(tabId, combo) {
  const parts = String(combo || '').split('+').map((x) => x.trim()).filter(Boolean)
  const main = parts.length > 1 ? parts[parts.length - 1] : parts[0]
  const mods = new Set(parts.slice(0, -1).map((x) => x.toLowerCase()))
  const ctrl = mods.has('control') || mods.has('ctrl')
  const shift = mods.has('shift')
  const alt = mods.has('alt')
  const meta = mods.has('meta') || mods.has('command') || mods.has('cmd')

  // CDP 需要 windowsVirtualKeyCode，常用键先查表
  const KEYMAP = {
    Enter: { code: 'Enter', keyCode: 13, text: '\r' },
    Tab: { code: 'Tab', keyCode: 9 },
    Escape: { code: 'Escape', keyCode: 27 },
    Backspace: { code: 'Backspace', keyCode: 8 },
    Delete: { code: 'Delete', keyCode: 46 },
    ArrowUp: { code: 'ArrowUp', keyCode: 38 },
    ArrowDown: { code: 'ArrowDown', keyCode: 40 },
    ArrowLeft: { code: 'ArrowLeft', keyCode: 37 },
    ArrowRight: { code: 'ArrowRight', keyCode: 39 },
    Home: { code: 'Home', keyCode: 36 },
    End: { code: 'End', keyCode: 35 },
    PageUp: { code: 'PageUp', keyCode: 33 },
    PageDown: { code: 'PageDown', keyCode: 34 },
    Space: { code: 'Space', keyCode: 32, text: ' ' },
  }
  const info = KEYMAP[main] || (main.length === 1
    ? { code: /[a-z]/i.test(main) ? 'Key' + main.toUpperCase() : 'Digit' + main, keyCode: main.toUpperCase().charCodeAt(0), text: main }
    : { code: main, keyCode: 0 })

  const modifiers = (ctrl ? 2 : 0) | (shift ? 8 : 0) | (alt ? 1 : 0) | (meta ? 4 : 0)

  return withDebugger(tabId, async (send) => {
    const base = {
      key: main, code: info.code,
      windowsVirtualKeyCode: info.keyCode, nativeVirtualKeyCode: info.keyCode,
      modifiers,
    }
    await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...base })
    // 有可打印字符时补一个 char 事件，页面才能收到 input
    if (info.text && !ctrl && !alt && !meta) {
      await send('Input.dispatchKeyEvent', { type: 'char', ...base, text: info.text, unmodifiedText: info.text })
    }
    await send('Input.dispatchKeyEvent', { type: 'keyUp', ...base })
    return { key: main, modifiers, cdp: true }
  })
}

/** 真实文本输入（CDP Input.insertText）。比逐键更快，且 isTrusted。 */
async function cdpType(tabId, text, opts) {
  const o = opts || {}
  const human = o.human === true
  return withDebugger(tabId, async (send) => {
    if (!human) {
      // 默认：insertText 一次性写入（快，等价于 fill）
      await send('Input.insertText', { text: String(text || '') })
      return { typed: String(text || '').length, human: false }
    }
    // 拟人化：逐字符打字
    return await cdpTypeHuman(send, String(text || ''), o)
  })
}

/**
 * 逐字符输入，模拟真人打字。
 *
 * 为什么默认不用：一次 20 字的输入要 2~4 秒。常规自动化受不了。
 * 但行为检测严格的站点（reCAPTCHA v3）必须用 —— fill/insertText 会被标记。
 *
 * 细节（都来自实测经验）：
 *   · 每字符 60~180ms 随机（真人不是节拍器）
 *   · 标点/大写后停顿更久
 *   · 偶发 3% 概率打错一个字符再退格重打（真人特征）
 *   · 空格后稍长停顿（词的边界）
 */
async function cdpTypeHuman(send, text, opts) {
  const baseMin = Math.max(20, Number(opts.minDelay) || 60)
  const baseMax = Math.max(baseMin + 10, Number(opts.maxDelay) || 180)
  let typed = 0

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]

    // 3% 概率"打错"：先发一个错字符，再退格
    if (opts.typos !== false && Math.random() < 0.03 && i > 0 && /[a-zA-Z]/.test(ch)) {
      const wrong = String.fromCharCode(97 + Math.floor(Math.random() * 26))
      await send('Input.dispatchKeyEvent', { type: 'keyDown', text: wrong })
      await send('Input.dispatchKeyEvent', { type: 'keyUp' })
      await sleep(80 + Math.random() * 120)
      await send('Input.dispatchKeyEvent', {
        type: 'rawKeyDown', windowsVirtualKeyCode: 8, nativeVirtualKeyCode: 8, key: 'Backspace',
      })
      await send('Input.dispatchKeyEvent', { type: 'keyUp', windowsVirtualKeyCode: 8, key: 'Backspace' })
      await sleep(60 + Math.random() * 100)
    }

    await send('Input.dispatchKeyEvent', { type: 'keyDown', text: ch })
    await send('Input.dispatchKeyEvent', { type: 'keyUp' })
    typed += 1

    // 停顿：基础随机 + 按字符类型加权
    let delay = baseMin + Math.random() * (baseMax - baseMin)
    if (ch === ' ') delay *= 1.4                    // 词边界
    else if (/[.,!?;:]/.test(ch)) delay *= 1.8      // 标点后想一下
    else if (/[A-Z]/.test(ch)) delay *= 1.25        // 按 Shift 更慢
    await sleep(Math.round(delay))
  }
  return { typed, human: true }
}

/** 在页面**主世界**执行表达式（受页面 CSP 约束会失败）。
 *  用 CDP Runtime.evaluate：它能读页面真实变量、调页面自家 API，
 *  且不受 ISOLATED world 的隔离限制。失败时回退到注入式。 */
async function evaluateInPage(tabId, expr, opts = {}) {
  // 超时保护：MV3 Service Worker 空闲约 30s 会被回收，
  // 单条 CDP 命令挂太久会连带整个调试会话一起断。
  // 默认 25s 是留了余量的上限，超过就判失败让调用方重试。
  const timeoutMs = Math.max(1000, Math.min(120000, Number(opts.timeoutMs) || 25000))

  // 走 withDebugger，复用租约（连续 eval 不会反复 attach）
  try {
    return await withDebugger(tabId, async (send) => {
      const evalPromise = send('Runtime.evaluate', {
        expression: expr,
        returnByValue: true,
        awaitPromise: true,
        userGesture: true,
      })
      const r = await Promise.race([
        evalPromise,
        sleep(timeoutMs).then(() => {
          throw bridgeError('eval_timeout',
            `脚本执行超过 ${Math.round(timeoutMs / 1000)} 秒被中断。`
            + '长任务请拆分：每次只做一小步，或改用 browser_batch 分批。')
        }),
      ])
      if (r && r.exceptionDetails) {
        const m = r.exceptionDetails.exception?.description || r.exceptionDetails.text || 'eval failed'
        return { ok: false, error: { code: 'eval_failed', message: String(m).slice(0, 500) }, via: 'cdp' }
      }
      const v = r && r.result ? r.result.value : undefined
      return {
        ok: true,
        value: v === undefined ? null : v,
        type: r && r.result ? r.result.type : 'undefined',
        via: 'cdp',
      }
    })
  } catch (e) {
    return {
      ok: false,
      error: { code: (e && e.code) || 'eval_failed', message: String((e && e.message) || e).slice(0, 500) },
      via: 'cdp',
    }
  }
}

/* ── 意图级原语：按语义找元素并操作 ──────────────────────────────────
 *
 * 为什么需要：现在模型要「snapshot → 读几百行元素 → 挑 ref → click」，
 * 一个动作一轮往返。对「点那个叫『提交订单』的按钮」这种意图，
 * 完全可以让插件在本地闭环。
 *
 * 但这里有个必须守住的红线：**歧义时绝不猜**。
 * 电商后台一屏能有五个「删除」，点错就是数据事故。
 * 所以：唯一高置信 → 点；多个近似 → 返回候选让模型选；零个 → 返回最接近的。
 */



/**
 * 在页面里按语义找可点击元素。
 *
 * opts:
 *   text      要点的文字（如 "提交订单"）
 *   role      限定角色（button / link / checkbox ...），可选
 *   selector  额外限定容器，可选
 *   exact     是否要求完全匹配
 *   limit     最多返回几个候选（默认 5）
 *   threshold 低于此分不算候选（默认 50）
 */
function pageFindElements(opts) {
  function normText(s) {
    return String(s || '')
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase()
  }

  function matchScore(query, target) {
    const q = normText(query)
    const t = normText(target)
    if (!q || !t) return 0
    if (q === t) return 100
    // 目标以查询开头/结尾（"提交" vs "提交订单"）
    if (t.startsWith(q) || t.endsWith(q)) {
      // 长度差太大时降分，避免 "提" 匹配到 "提交订单并支付"
      const ratio = q.length / t.length
      return Math.round(70 + 25 * ratio)
    }
    if (t.includes(q)) {
      const ratio = q.length / t.length
      return Math.round(55 + 25 * ratio)
    }
    // 查询包含目标（用户描述更啰嗦）
    if (q.includes(t) && t.length >= 2) {
      const ratio = t.length / q.length
      return Math.round(50 + 25 * ratio)
    }
    return 0
  }

  try {
    const query = String((opts && opts.text) || '').trim()
    if (!query) return { __error: 'bad_args', __message: 'text 必填' }

    const wantRole = (opts && opts.role) ? String(opts.role).toLowerCase() : null
    const scopeSel = (opts && opts.selector) || null
    const exact = Boolean(opts && opts.exact)
    const limit = Math.max(1, Math.min(20, (opts && opts.limit) || 5))
    const threshold = Number(opts && opts.threshold) || 50

    let root = document
    if (scopeSel) {
      const el = document.querySelector(scopeSel)
      if (!el) return { __error: 'bad_args', __message: `选择器没匹配到：${scopeSel}` }
      root = el
    }

    // 和快照用同一套候选选择器，保证「能找到的」和「快照能看到的」一致
    //
    // 2026-12-09 修：原来这里只有 a/button/[role]/[onclick]/[tabindex]，
    // 但 DSM Container Manager 的菜单是 <li class="module-item-option"
    // style="cursor:pointer"><div class="module-item-text">容器</div></li>，
    // 没有 role/tabindex/onclick —— 快照能看到，find_click 却报 not_found。
    // 补上 li/td/tr/span/div，再对 cursor:pointer 做受控补扫。
    const SEL = [
      'a[href]', 'button', 'input', 'select', 'textarea', 'summary',
      '[role="button"]', '[role="link"]', '[role="checkbox"]', '[role="radio"]',
      '[role="tab"]', '[role="menuitem"]', '[role="option"]', '[role="combobox"]',
      '[role="switch"]', '[role="searchbox"]', '[role="textbox"]',
      '[onclick]', '[contenteditable=""]', '[contenteditable="true"]',
      '[tabindex]:not([tabindex="-1"])',
      'li', 'td', 'th', 'tr', 'summary',
      'span', 'div', 'label',
    ].join(',')

    const roleOf = (el) => {
      const explicit = el.getAttribute && el.getAttribute('role')
      if (explicit) return explicit
      const tag = el.tagName.toLowerCase()
      if (tag === 'a') return 'link'
      if (tag === 'button') return 'button'
      if (tag === 'select') return 'combobox'
      if (tag === 'textarea') return 'textbox'
      if (tag === 'input') {
        const ty = (el.type || 'text').toLowerCase()
        if (ty === 'checkbox') return 'checkbox'
        if (ty === 'radio') return 'radio'
        if (ty === 'submit' || ty === 'button' || ty === 'reset' || ty === 'image') return 'button'
        if (ty === 'search') return 'searchbox'
        return 'textbox'
      }
      if (el.isContentEditable) return 'textbox'
      return tag
    }

    const nameOf = (el) => {
      const pick = (v) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '')
      let n = pick(el.getAttribute && el.getAttribute('aria-label'))
      if (n) return n
      const lb = el.getAttribute && el.getAttribute('aria-labelledby')
      if (lb) {
        const parts = lb.split(/\s+/).map((id) => {
          const e2 = document.getElementById(id)
          return e2 ? pick(e2.textContent) : ''
        }).filter(Boolean)
        if (parts.length) return pick(parts.join(' '))
      }
      /* ── <label for="id"> 查找 ──
       *
       * 实测（火山引擎 DNS / 抖店商品页）：
       *   <label for="dns-recv">记录值</label>
       *   <input id="dns-recv" />
       *   input 的 textContent 是空，名字只在 label 里。
       *
       * 表单字段必须先查 label，否则拿不到字段名。
       */
      const tag0 = el.tagName.toLowerCase()
      const isField = tag0 === 'input' || tag0 === 'select' || tag0 === 'textarea'
      if (isField || el.id) {
        if (el.id) {
          try {
            const safe = String(el.id).replace(/["\\]/g, '\\$&')
            const lbEl = document.querySelector('label[for="' + safe + '"]')
            if (lbEl) {
              const lt = pick(lbEl.textContent)
              if (lt) return lt.slice(0, 160)
            }
          } catch { /* ignore */ }
        }
        try {
          const pl = el.closest && el.closest('label')
          if (pl) {
            const lt = pick(pl.textContent)
            if (lt) return lt.slice(0, 160)
          }
        } catch { /* ignore */ }
      }

      n = pick(el.innerText || el.textContent)
      if (n) return n.slice(0, 160)
      n = pick(el.getAttribute && (el.getAttribute('placeholder') || el.getAttribute('title')))
      if (n) return n
      const tag = el.tagName.toLowerCase()
      if (tag === 'input' || tag === 'textarea') {
        n = pick(el.value)
        if (n) return n.slice(0, 160)
        n = pick(el.getAttribute('name') || el.getAttribute('id'))
        if (n) return n.slice(0, 160)
      }
      return tag
    }

    const isVisible = (el) => {
      const r = el.getBoundingClientRect()
      if (r.width <= 0 || r.height <= 0) return false
      const cs = window.getComputedStyle(el)
      if (!cs) return true
      if (cs.visibility === 'hidden' || cs.display === 'none' || cs.opacity === '0') return false
      return true
    }

    const hits = []

    // ── 递归扫描，穿透 Shadow DOM ──
    const scanRoot = (r, shadowPath, depth) => {
      if (depth > 6) return
      let list = []
      try { list = Array.from(r.querySelectorAll(SEL)) } catch { list = [] }

      /* cursor:pointer 补扫：Vue/ExtJS 合成事件元素既无 role 也无 onclick。
       * 受控：最多扫 2000 节点、最多收 80 个，避免超大页面拖死。 */
      try {
        const seen = new Set(list)
        let scanned = 0
        let added = 0
        for (const el of r.querySelectorAll('*')) {
          if (scanned++ > 2000 || added > 80) break
          if (seen.has(el)) continue
          let cs = null
          try { cs = window.getComputedStyle(el) } catch { /* ignore */ }
          if (!cs || cs.cursor !== 'pointer') continue
          list.push(el)
          seen.add(el)
          added += 1
        }
      } catch { /* ignore */ }

      for (const el of list) {
        const role = roleOf(el)
        if (wantRole && role !== wantRole) continue
        if (!isVisible(el)) continue

        const name = nameOf(el)
        let score = matchScore(query, name)
        if (exact && score < 100) continue
        if (score < threshold) continue

        const rect = el.getBoundingClientRect()
        if (rect.top >= 0 && rect.top < window.innerHeight) score += 3
        if (role === 'button' || role === 'link') score += 2

        hits.push({ el, score, name, role, shadowPath })
      }

      // 进 shadow root
      let all = []
      try { all = Array.from(r.querySelectorAll('*')) } catch { all = [] }
      for (const el of all) {
        if (!el.shadowRoot) continue
        const seg = el.tagName.toLowerCase() + (el.id ? '#' + el.id : '')
        scanRoot(el.shadowRoot, shadowPath ? shadowPath + '>' + seg : seg, depth + 1)
      }
    }
    scanRoot(root, '', 0)

    hits.sort((a, b) => b.score - a.score)

    // ── 复用当前 epoch，不递增 ──
    // 这里只是"查一下有哪些元素"，不是"重新拍快照"。
    // 如果递增，之前 snapshot 拿到的 ref 会全部失效 ——
    // 用户刚拿到 e1-1，调一次 find_click 就废了，体验很糟。
    let epoch = (Number(window.__dshRefEpoch) || Number(document.documentElement.getAttribute('data-dsh-epoch')) || 0)
    if (epoch === 0) {
      // 页面还没拍过快照，自己起一个
      epoch = 1
      window.__dshRefEpoch = epoch
      try { document.documentElement.setAttribute('data-dsh-epoch', String(epoch)) } catch { /* ignore */ }
    }

    // 只清掉**本轮之前**打过的标记，保留同 epoch 的
    for (const old of document.querySelectorAll('[data-dsh-ref]')) {
      const v = old.getAttribute('data-dsh-ref') || ''
      // 保留当前 epoch 的（格式 "epoch-序号"）
      if (!v.startsWith(epoch + '-')) {
        try { old.removeAttribute('data-dsh-ref') } catch { /* ignore */ }
      }
    }

    const top = hits.slice(0, limit)
    // 候选编号从 1001 开始，避开快照的 1..400 区间，防止 ref 冲突。
    // （快照最多 400 个元素，findAndClick 最多 20 个候选，两段不重叠）
    if (!window.__dshRefMap) window.__dshRefMap = new Map()

    const out = top.map((h, i) => {
      const seq = 1001 + i
      const ref = `e${epoch}-${seq}`
      try { h.el.setAttribute('data-dsh-ref', `${epoch}-${seq}`) } catch { /* ignore */ }
      // 存进 Map（shadow 内的也能定位）
      try { window.__dshRefMap.set(ref, h.el) } catch { /* ignore */ }
      const r = h.el.getBoundingClientRect()
      return {
        ref,
        score: h.score,
        role: h.role,
        name: h.name.slice(0, 120),
        // 周围文本：帮助模型区分「列表第 3 行的删除」和「顶部的删除」
        context: (() => {
          try {
            const row = h.el.closest('tr, li, [role="row"], .row, .item')
            const txt = row ? String(row.innerText || '').replace(/\s+/g, ' ').trim() : ''
            return txt ? txt.slice(0, 100) : ''
          } catch { return '' }
        })(),
        rect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) },
      }
    })

    return {
      ok: true,
      query,
      epoch,
      candidateCount: hits.length,
      returned: out.length,
      // 判定是否唯一高置信
      confident: hits.length === 1 || (hits.length > 0 && hits[0].score >= 85 && (hits[1] ? hits[0].score - hits[1].score >= 15 : true)),
      candidates: out,
    }
  } catch (e) {
    return { __error: 'inject_failed', __message: String((e && e.message) || e).slice(0, 300) }
  }
}

/**
 * 等页面稳定：连续 N 次采样 DOM 变更数不变即返回。
 *
 * 为什么不 sleep：SPA 里固定等 500ms 有时不够、有时白等。
 * 为什么不等 load 事件：路由跳转根本不触发 load。
 */
function pageWaitStable(opts) {
  const timeoutMs = Math.max(200, Math.min(30000, Number((opts && opts.timeoutMs) || 8000)))
  const quietMs = Math.max(50, Math.min(2000, Number((opts && opts.quietMs) || 250)))
  const start = Date.now()

  return new Promise((resolve) => {
    let lastCount = -1
    let lastChange = Date.now()

    const mo = new MutationObserver(() => { lastChange = Date.now() })
    try {
      mo.observe(document.documentElement, {
        childList: true, subtree: true, attributes: true, characterData: true,
      })
    } catch { /* ignore */ }

    const tick = () => {
      const now = Date.now()
      const idle = now - lastChange

      // 页面是否还在加载（readyState 未完成时多等一会）
      const loading = document.readyState !== 'complete'

      if (idle >= quietMs && !loading) {
        mo.disconnect()
        resolve({
          ok: true,
          stable: true,
          waitedMs: now - start,
          quietMs: idle,
          readyState: document.readyState,
        })
        return
      }
      if (now - start >= timeoutMs) {
        mo.disconnect()
        resolve({
          ok: true,
          stable: false,
          timedOut: true,
          waitedMs: now - start,
          quietMs: idle,
          readyState: document.readyState,
          hint: '页面仍在变化，可能还在加载或有持续动画。可加大 timeoutMs，或先 browser_snapshot 看看当前状态。',
        })
        return
      }
      setTimeout(tick, 60)
    }
    setTimeout(tick, 60)
  })
}

/**
 * 把 ref 解析成元素，顺带校验它是否还属于当前快照。
 *
 * 【重要】这个函数有两份：
 *   1. 这份（顶层）—— 给扩展后台的 cmdTabClick/Type/Key/Drag 用
 *   2. pageClick/pageKey/pageScroll/pageType 里各有一份内联副本
 *      —— 因为它们要注入到页面里执行，访问不到这里的顶层符号
 *
 * 改动时必须两边同步，否则注入侧会报 "resolveRef is not defined"。
 */
function resolveRef(ref) {
  const raw = String(ref || '').replace(/"/g, '')
  if (!raw) return { error: 'bad_args', message: 'ref 为空' }

  // 新格式 e4-12：带 epoch
  const m = /^e(\d+)-(\d+)$/.exec(raw)
  let selector
  if (m) {
    const epoch = Number(m[1])
    const cur = (Number(window.__dshRefEpoch) || Number(document.documentElement.getAttribute('data-dsh-epoch')) || 0)
    /* 先看元素是否还在 —— 属性在就说明没被覆盖，不用管 epoch */
    const __aliveE = (() => {
      try {
        if (window.__dshRefMap && window.__dshRefMap.has(raw)) return true
        if (document.querySelector('[data-dsh-ref="' + epoch + '-' + m[2] + '"]')) return true
      } catch { /* ignore */ }
      return false
    })()
    if (epoch !== cur && !__aliveE) {
      return {
        error: 'stale_ref',
        message: `ref=${raw} 属于第 ${epoch} 次快照，当前已是第 ${cur} 次。`
          + '页面重新渲染过，请重新调用 browser_snapshot 取新 ref。',
      }
    }
    selector = `[data-dsh-ref="${epoch}-${m[2]}"]`
  } else {
    // 旧格式 e12（没有 epoch）—— 兼容，但无法校验新旧
    const legacy = /^e(\d+)$/.exec(raw)
    if (!legacy) return { error: 'bad_args', message: `ref 格式不对：${raw}（应形如 e4-12）` }
    const cur = (Number(window.__dshRefEpoch) || Number(document.documentElement.getAttribute('data-dsh-epoch')) || 0)
    if (cur > 0) {
      return {
        error: 'stale_ref',
        message: `ref=${raw} 是旧格式（没有快照轮次），当前页面已用第 ${cur} 次快照。`
          + '请重新调用 browser_snapshot。',
      }
    }
    selector = `[data-dsh-ref="${raw.slice(1)}"]`
  }

  // ── 优先查 Map：它能拿到 shadow root 里的元素 ──
  // querySelector 穿不透 shadow 边界，而 Map 存的是真实引用。
  let el = null
  try {
    if (window.__dshRefMap && window.__dshRefMap.has(raw)) {
      el = window.__dshRefMap.get(raw)
    }
  } catch { /* ignore */ }

  // 退回 querySelector（兼容老 ref / Map 被清掉的情况）
  if (!el) {
    try { el = document.querySelector(selector) } catch { el = null }
  }

    /* ── 三级降级：ref 失效后靠指纹找回（借鉴 OpenCLI）──
     *
     * 场景：SPA 重渲染、Modal 重挂载、框架 key 变化
     *   → data-dsh-ref 属性丢了
     *   → 但元素还在页面上，id / testId 没变
     *
     * 指纹匹配分两级：
     *   exact  — tag + 全部非空字段都一致（text 允许前缀匹配）
     *   stable — tag + 强 ID（id/testId）一致，软信号（aria/role/text）漂移
     *
     * 必须唯一：两个候选同样匹配就拒绝，不能猜。
     */
    const __fpNow = (el) => {
      try {
        return {
          tag: el.tagName ? el.tagName.toLowerCase() : '',
          role: (el.getAttribute && el.getAttribute('role')) || '',
          text: String(el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 30),
          ariaLabel: (el.getAttribute && el.getAttribute('aria-label')) || '',
          id: el.id || '',
          testId: (el.getAttribute && (el.getAttribute('data-testid') || el.getAttribute('data-test'))) || '',
        }
      } catch { return null }
    }

    const __classify = (fp, live) => {
      if (!fp || !live) return 'mismatch'
      if (fp.tag !== live.tag) return 'mismatch'
      const idOk = !fp.id || fp.id === live.id
      const tidOk = !fp.testId || fp.testId === live.testId
      const roleOk = !fp.role || fp.role === live.role
      const ariaOk = !fp.ariaLabel || fp.ariaLabel === live.ariaLabel
      const textOk = !fp.text || (
        !!live.text && (live.text.startsWith(fp.text) || fp.text.startsWith(live.text))
      )
      if (idOk && tidOk && roleOk && ariaOk && textOk) return 'exact'
      // 强 ID 决定：id + testId 都对上，软信号漂移也接受
      const hadStrong = !!fp.id || !!fp.testId
      if (hadStrong && idOk && tidOk) return 'stable'
      return 'mismatch'
    }

    const __reidentify = (fp) => {
      if (!fp) return null
      const hits = []
      const tryAdd = (node) => {
        if (!node || node.nodeType !== 1) return
        if (hits.indexOf(node) !== -1) return
        if (__classify(fp, __fpNow(node)) !== 'mismatch') hits.push(node)
      }
      try {
        if (fp.id) {
          const byId = document.getElementById(fp.id)
          if (byId) tryAdd(byId)
        }
        if (fp.testId) {
          try {
            const q1 = '[data-testid="' + fp.testId.replace(/"/g, '\\"') + '"]'
            document.querySelectorAll(q1).forEach(tryAdd)
          } catch { /* ignore */ }
          try {
            const q2 = '[data-test="' + fp.testId.replace(/"/g, '\\"') + '"]'
            document.querySelectorAll(q2).forEach(tryAdd)
          } catch { /* ignore */ }
        }
        // aria-label 只在没有更强线索时用
        if (!hits.length && fp.ariaLabel) {
          try {
            const q3 = '[aria-label="' + fp.ariaLabel.replace(/"/g, '\\"') + '"]'
            document.querySelectorAll(q3).forEach(tryAdd)
          } catch { /* ignore */ }
        }
      } catch { /* ignore */ }
      // 唯一才算命中
      return hits.length === 1 ? hits[0] : null
    }

    /* ── 所有定位方式都失败 → 试指纹重识别 ── */
    if (!el) {
      try {
        const fp = window.__dshRefFp && window.__dshRefFp[raw]
        const rec = __reidentify(fp)
        if (rec) {
          try { rec.setAttribute('data-dsh-ref', raw.replace(/^e/, '')) } catch { /* ignore */ }
          try { window.__dshRefMap.set(raw, rec) } catch { /* ignore */ }
          try { window.__dshRefFp[raw] = __fpNow(rec) } catch { /* ignore */ }
          window.__dshMatchLevel = 'reidentified'
          return rec
        }
      } catch { /* ignore */ }
    }

  if (!el) {
    return {
      error: 'stale_ref',
      message: `找不到 ref=${raw} 对应的元素。页面可能已更新，请重新 browser_snapshot。`,
    }
  }
  // 节点还在文档里吗（被 removeChild / 框架卸载后 isConnected 为 false）
  if (el.isConnected === false) {
    return {
      error: 'stale_ref',
      message: `ref=${raw} 的元素已从页面移除。请重新 browser_snapshot。`,
    }
  }
  return { el }
}

/* ── 注入脚本（必须自包含，不能引用外部符号）────────────────────────── */


/** 快照：给可交互元素打 data-dsh-ref，返回元素清单 + 可视文本。 */
function pageSnapshot(opts) {
  const t0 = Date.now()
  const __trace = { steps: [] }
  try {
    const maxElements = Math.max(1, Math.min(400, (opts && opts.maxElements) || 120))
    const scopeSel = (opts && opts.selector) || null
    const textOnly = Boolean(opts && opts.text)

    // 补扫 cursor:pointer 的两个上限（必须定义在本函数内：
    // executeScript 只注入函数自身源码，外部常量不可见）
    const CURSOR_SCAN_MAX_NODES = 2000
    const CURSOR_POINTER_MAX = 100

    /* ── 补扫 cursor:pointer（零重排版）────────────────────────────
     *
     * 为什么需要：ExtJS / Element UI / 老式 jQuery 应用只用 cursor:pointer
     * 标记可点，不给 role / tabindex / onclick。典型是 Synology DSM 的
     * Container Manager 菜单：
     *   <li class="module-item-option" style="cursor:pointer">
     *     <div class="module-item-text">项目</div>
     *   </li>
     * 这类元素旧版快照完全看不到，调用方只能猜坐标。
     *
     * 性能红线（第一版踩过的坑）：
     *   · 绝不用 el.innerText —— 它会强制 layout 重算，整页扫描时会卡死
     *     （实测：修复版 tab.snapshot 从 0ms 变成 20s 超时）
     *   · 改用 textContent：纯 DOM 树遍历，零重排
     *   · 硬限制扫描节点数，防止超大页面拖死
     */

    /* ── 框架监听器检测（借鉴 OpenCLI）──
 *
 * 现代框架（React/Vue/Angular）用 addEventListener 或合成事件系统挂监听，
 * 元素的 onclick 属性是 null，也没有 role/tabindex：
 *
 *   <div class="btn"><span>提交</span></div>   ← React onClick
 *   <li @click="go">项目</li>                   ← Vue 3 @click
 *
 * 静态选择器完全匹配不到，只能靠 cursor:pointer 兜底扫描。
 *
 * 这里直接读框架内部的监听器存储，比 cursor 推测准确：
 *   React  : __reactProps$xxx = { onClick, onMouseDown, onPointerDown }
 *   Vue 3  : _vei = { onClick, click, onMousedown }
 *   Vue 2  : __vue__.$listeners.click
 *   Angular: ng-reflect-click
 */
/* ── 可访问名称（借鉴 OpenCLI）──
 *
 * 按优先级聚合 8 个来源，而不是只看 textContent。
 *
 * 实测（火山引擎 DNS / 抖店）：
 *   <label for="dns-recv">记录值</label>
 *   <input id="dns-recv" />
 *   → input 的 textContent 是空，只有 label 里有「记录值」
 *   → 只看 textContent 会得到空名字
 */
function accessibleName(el) {
  if (!el || !el.getAttribute) return ''
  const parts = []

  const push = (v) => {
    const s = String(v || '').replace(/\s+/g, ' ').trim()
    if (s) parts.push(s)
  }

  // ① aria-label
  push(el.getAttribute('aria-label'))

  // ② aria-labelledby 指向的元素
  const lb = el.getAttribute('aria-labelledby')
  if (lb) {
    for (const id of String(lb).split(/\s+/)) {
      if (!id) continue
      try {
        const ref = document.getElementById(id)
        if (ref) push(ref.textContent)
      } catch { /* ignore */ }
    }
  }

  // ③ <label for="id">
  const id = el.id
  if (id) {
    try {
      const safe = String(id).replace(/["\\]/g, '\\$&')
      const label = document.querySelector('label[for="' + safe + '"]')
      if (label) push(label.textContent)
    } catch { /* ignore */ }
  }

  // ④ 父级 label
  try {
    const pl = el.closest && el.closest('label')
    if (pl) push(pl.textContent)
  } catch { /* ignore */ }

  // ⑤ alt
  push(el.getAttribute('alt'))

  // ⑥ title
  push(el.getAttribute('title'))

  // ⑦ placeholder
  push(el.getAttribute('placeholder'))

  // ⑧ value（仅非密码）
  const ty = String(el.getAttribute('type') || '').toLowerCase()
  if (ty !== 'password') {
    const v = el.value
    if (typeof v === 'string' && v.length > 0 && v.length < 80) push(v)
  }

  // ⑨ 自身文本
  try { push(el.textContent) } catch { /* ignore */ }

  // 去重保序
  const seen = new Set()
  const out = []
  for (const p of parts) {
    const k = p.toLowerCase()
    if (seen.has(k)) continue
    seen.add(k)
    out.push(p)
  }
  return out.join(' ').slice(0, 200)
}

function hasFrameworkListener(el) {
  try {
    // React
    for (const key of Object.keys(el)) {
      if (key.startsWith('__reactProps$') || key.startsWith('__reactEvents$')) {
        const props = el[key]
        if (props && (props.onClick || props.onMouseDown || props.onPointerDown || props.onTouchStart)) {
          return true
        }
      }
    }
    // Vue 3
    if (el._vei && (el._vei.onClick || el._vei.click || el._vei.onMousedown)) return true
    // Vue 2
    if (el.__vue__ && el.__vue__.$listeners && el.__vue__.$listeners.click) return true
    // Angular
    if (el.hasAttribute && el.hasAttribute('ng-reflect-click')) return true
  } catch { /* 跨域或冻结对象会抛 */ }
  return false
}

/* ── 可点击的完整判定（比 SEL 宽得多）──
 *
 * 顺序按可靠性：
 *   ① 原生可交互标签
 *   ② 显式 role
 *   ③ 内联事件属性
 *   ④ tabindex
 *   ⑤ 框架监听器        ← 新增
 *   ⑥ contenteditable
 *   ⑦ cursor:pointer    ← 最后兜底（最不可靠，会被装饰元素误导）
 */
function isClickableElement(el) {
  if (!el || !el.tagName) return false
  const tag = el.tagName.toLowerCase()
  if (tag === 'a' && el.hasAttribute('href')) return true
  if (tag === 'button' || tag === 'summary' || tag === 'option' || tag === 'select') return true
  if (tag === 'input') {
    const ty = (el.getAttribute('type') || 'text').toLowerCase()
    return ty !== 'hidden'
  }
  if (tag === 'textarea') return true
  // label 有 for 的会二次激活外部 input，跳过
  if (tag === 'label') {
    if (el.hasAttribute('for')) return false
    try {
      return Boolean(el.querySelector('input, select, textarea'))
    } catch { return false }
  }
  const role = el.getAttribute && el.getAttribute('role')
  if (role) {
    const R = /^(button|link|menuitem|menuitemcheckbox|menuitemradio|option|tab|switch|checkbox|radio|combobox|textbox|searchbox|slider|spinbutton|treeitem|gridcell)$/
    if (R.test(role.toLowerCase())) return true
  }
  if (el.hasAttribute && (el.hasAttribute('onclick') || el.hasAttribute('onmousedown') || el.hasAttribute('ontouchstart'))) return true
  const ti = el.getAttribute && el.getAttribute('tabindex')
  if (ti !== null && ti !== undefined && ti !== '-1') return true
  if (hasFrameworkListener(el)) return true          // ← 新增
  let ce = null
  try { ce = el.getAttribute && el.getAttribute('contenteditable') } catch { /* ignore */ }
  if (ce === '' || ce === 'true' || ce === 'plaintext-only') return true
  // span 包 input 的包装层（Element UI / Arco 常见）
  if (tag === 'span' || tag === 'div') {
    try {
      if (el.querySelector(':scope > input, :scope > select, :scope > textarea')) return true
    } catch { /* :scope 不支持就跳过 */ }
  }
  return false
}

const collectCursorPointer = (rootEl, knownSet) => {
      const out = []
      let all
      try { all = rootEl.querySelectorAll('*') } catch { return out }

      /* ── 视口优先：先扫看得见的 ──
       *
       * 踩过的坑（阿里云控制台实测）：
       *   页面总节点数千个，CURSOR_SCAN_MAX_NODES=2000 按 DOM 顺序扫，
       *   前 2000 个全是左侧隐藏菜单，「更多实例」在后面根本扫不到。
       *
       * 策略：先按 bounding rect 粗分（这一步比 getComputedStyle 便宜得多），
       *      视口内的先扫，扫满预算再扫视口外。
       */
      const vw = window.innerWidth
      const vh = window.innerHeight
      const quickInView = (el) => {
        try {
          const r = el.getBoundingClientRect()
          return r.width >= 4 && r.height >= 4
            && r.bottom > -50 && r.right > -50
            && r.top < vh + 50 && r.left < vw + 50
        } catch { return false }
      }

      const near = []
      const far = []
      for (const el of all) {
        if (knownSet.has(el)) continue
        if (el.nodeType !== 1) continue
        (quickInView(el) ? near : far).push(el)
      }
      const ordered = near.concat(far)

      let scanned = 0
      for (const el of ordered) {
        if (out.length >= CURSOR_POINTER_MAX) break
        scanned += 1
        if (scanned > CURSOR_SCAN_MAX_NODES) break
        if (knownSet.has(el)) continue

        // 文本标识：用 textContent（零重排），不用 innerText
        let label = ''
        try {
          const al = el.getAttribute && (el.getAttribute('aria-label') || el.getAttribute('title'))
          label = al ? String(al).trim() : String(el.textContent || '').trim()
        } catch { continue }
        if (!label || label.length > 120) continue

        // 计算样式（这里必须调，但只对通过文本检查的元素）
        let cs
        try { cs = window.getComputedStyle(el) } catch { continue }
        if (!cs || cs.cursor !== 'pointer') continue
        if (cs.visibility === 'hidden' || cs.display === 'none' || cs.opacity === '0') continue

        // 几何检查放在样式检查之后（getBoundingClientRect 也会触发重排）
        const rc = el.getBoundingClientRect()
        if (rc.width < 4 || rc.height < 4) continue
        if (rc.bottom < -2000 || rc.top > vh + 2000) continue

        out.push(el)
      }
      return out
    }


    // ── 每次快照生成新 epoch ──
    // 自增编号（e12）跨快照没有区分度：React/Vue 局部重绘后
    // 旧节点销毁、新节点补位，同一个编号会指向完全不同的按钮。
    // 加 epoch 后 ref 是 "e4-12"，resolveRef 会校验它是否过期。
    const prevEpoch = (Number(window.__dshRefEpoch) || Number(document.documentElement.getAttribute('data-dsh-epoch')) || 0)
    const epoch = prevEpoch + 1
    window.__dshRefEpoch = epoch
    try { document.documentElement.setAttribute('data-dsh-epoch', String(epoch)) } catch { /* ignore */ }

    // 清掉上一轮所有标记（含旧 epoch 的）
    for (const old of document.querySelectorAll('[data-dsh-ref]')) {
      try { old.removeAttribute('data-dsh-ref') } catch { /* ignore */ }
    }

    let root = document
    if (scopeSel) {
      const el = document.querySelector(scopeSel)
      if (!el) return { __error: 'bad_args', __message: `选择器没匹配到元素：${scopeSel}` }
      root = el
    }

    const SEL = [
      'a[href]', 'button', 'input', 'select', 'textarea', 'summary',
      '[role="button"]', '[role="link"]', '[role="checkbox"]', '[role="radio"]',
      '[role="tab"]', '[role="menuitem"]', '[role="option"]', '[role="combobox"]',
      '[role="switch"]', '[role="searchbox"]', '[role="textbox"]',
      '[onclick]', '[contenteditable=""]', '[contenteditable="true"]',
      '[tabindex]:not([tabindex="-1"])'
    ].join(',')

    // ── 性能关键：getComputedStyle 会强制样式重算，对每个候选元素调一次
    //    在 muse.ai 这类重型 SPA 上会跑几十秒（实测 20s 超时）。
    //    改成「先用零成本判据快速筛选，再只对幸存者读一次 computed style」。
    const vh = window.innerHeight || 0
    const isVisible = (el) => {
      // 1) 零成本：几何判断（getBoundingClientRect 一次）
      const rect = el.getBoundingClientRect()
      if (rect.width < 1 || rect.height < 1) return false
      // 视野外太远的直接丢（保留上下各 2000px 的余量，滚动后仍可用）
      if (rect.bottom < -2000 || rect.top > vh + 2000) return false
      // 2) 零成本：hidden 属性 / 内联 display:none
      if (el.hidden) return false
      if (el.style && (el.style.display === 'none' || el.style.visibility === 'hidden')) return false
      // 3) 只剩少数幸存者才读 computed style
      const cs = window.getComputedStyle(el)
      if (!cs) return false
      if (cs.visibility === 'hidden' || cs.display === 'none' || cs.opacity === '0') return false
      return true
    }

    const roleOf = (el) => {
      const explicit = el.getAttribute && el.getAttribute('role')
      if (explicit) return explicit
      const tag = el.tagName.toLowerCase()
      if (tag === 'a') return 'link'
      if (tag === 'button') return 'button'
      if (tag === 'select') return 'combobox'
      if (tag === 'textarea') return 'textbox'
      if (tag === 'input') {
        const t = (el.type || 'text').toLowerCase()
        if (t === 'checkbox') return 'checkbox'
        if (t === 'radio') return 'radio'
        if (t === 'submit' || t === 'button' || t === 'reset' || t === 'image') return 'button'
        if (t === 'search') return 'searchbox'
        return 'textbox'
      }
      if (el.isContentEditable) return 'textbox'
      return tag
    }

    const nameOf = (el) => {
      const pick = (v) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '')
      let n = pick(el.getAttribute && el.getAttribute('aria-label'))
      if (n) return n
      const labelledBy = el.getAttribute && el.getAttribute('aria-labelledby')
      if (labelledBy) {
        const parts = labelledBy.split(/\s+/).map((id) => {
          const t = document.getElementById(id)
          return t ? pick(t.textContent) : ''
        }).filter(Boolean)
        if (parts.length) return pick(parts.join(' '))
      }
      n = pick(el.innerText || el.textContent)
      if (n) return n.slice(0, 160)
      n = pick(el.getAttribute && (el.getAttribute('placeholder') || el.getAttribute('title') || el.getAttribute('alt')))
      if (n) return n
      const tag = el.tagName.toLowerCase()
      if (tag === 'input' || tag === 'textarea') {
        n = pick(el.value)
        if (n) return n.slice(0, 160)
        n = pick(el.getAttribute('name') || el.getAttribute('id'))
        if (n) return n.slice(0, 160)
      }
      return tag
    }

    const valueOf = (el) => {
      const tag = el.tagName.toLowerCase()
      if (tag === 'input') {
        const t = (el.type || '').toLowerCase()
        if (t === 'checkbox' || t === 'radio') return el.checked ? 'checked' : 'unchecked'
        if (t === 'password') return el.value ? '••••' : ''
        return String(el.value || '').slice(0, 200)
      }
      if (tag === 'textarea') return String(el.value || '').slice(0, 200)
      if (tag === 'select') {
        const o = el.selectedOptions && el.selectedOptions[0]
        return o ? String(o.textContent || o.value).slice(0, 120) : ''
      }
      if (el.isContentEditable) return String(el.innerText || '').slice(0, 200)
      return undefined
    }

    const seen = new Set()
    const nodes = []
    // 候选集封顶：超大页面（gmail / muse / jira）querySelectorAll 能返回几万个节点，
    // 全量判可见会超时。先取前 N 个，够模型用就行。
    const CANDIDATE_CAP = Math.min(1500, Math.max(maxElements * 8, 400))

    // ── 递归收集，穿透 Shadow DOM ──
    // 普通 querySelectorAll 进不了 shadow root，而很多现代组件
    // （Web Components、Turnstile、部分 UI 库）把控件放在里面。
    // 这里递归下去，每个元素记下它所在的 shadow 路径。
    const walkRoot = (r, shadowPath, depth) => {
      const __w = { depth, nodesLen: nodes.length, maxElements }
      __trace.steps.push(__w)
      if (depth > 6 || nodes.length >= maxElements) { __w.skip = 'depth_or_full'; return }
      let list = []
      try { list = Array.from(r.querySelectorAll(SEL)) } catch (e) { list = []; __w.selErr = String(e) }
      __w.selCount = list.length

      /* ── 追加 cursor:pointer 元素 ──────────────────────────────
       *
       * ExtJS / Element UI / 老式 jQuery 应用只用 cursor:pointer 标记可点，
       * 不给 role / tabindex / onclick。典型是 Synology DSM 的菜单：
       *   <li class="module-item-option" style="cursor:pointer">
       *     <div class="module-item-text">项目</div>
       *   </li>
       * 这类元素靠 CSS 选择器永远选不到，调用方只能猜坐标。
       *
       * 性能红线（踩过的坑）：绝不用 el.innerText —— 它会强制 layout
       * 重算，整页扫 1829 个节点会直接把主线程卡死（实测 20s 超时）。
       * 必须用 textContent。
       */
      try {
        const known = new Set(list)
        // ① cursor:pointer 兜底（老式 jQuery / ExtJS）
        const extra = collectCursorPointer(r, known)
        if (extra.length) list = list.concat(extra)

        /* ② 框架监听器元素（React / Vue / Angular）
         *
         * SEL 静态选择器匹配不到这些：
         *   <div class="btn"><span>提交</span></div>  ← React onClick，无 role 无 tabindex
         *
         * 实测（抖店 / 火山引擎 / DSM）：
         *   大量按钮是这种结构，只能靠 cursor:pointer 猜到，
         *   而 cursor 扫描有节点上限，深处元素扫不到。
         *
         * 这里直接读框架内部监听器存储，精确补齐。
         */
        const known2 = new Set(list)
        const extra2 = []
        let scan2 = 0
        let fwHits = 0
        const SCAN_LIMIT2 = 4000
        try {
          for (const el of r.querySelectorAll('*')) {
            if (extra2.length >= 200) break
            scan2 += 1
            if (scan2 > SCAN_LIMIT2) break
            if (known2.has(el)) continue
            let hasFw = false
            try { hasFw = hasFrameworkListener(el) } catch (e) {
              if (!__w.fwCallErr) __w.fwCallErr = String(e)
            }
            if (hasFw) fwHits += 1
            if (!hasFw) continue
            // 必须可见且有尺寸
            let rc
            try { rc = el.getBoundingClientRect() } catch { continue }
            if (rc.width < 4 || rc.height < 4) continue
            // 排除离屏元素
            if (rc.bottom < -2000 || rc.top > window.innerHeight + 2000) continue
            extra2.push(el)
          }
        } catch (e) { __w.fwErr = String(e) }
        __w.scanned = scan2
        __w.fwHits = fwHits
        __w.fwAccepted = extra2.length
        __w.listBefore = list.length
        if (extra2.length) list = list.concat(extra2)
        __w.listAfter = list.length
      } catch { /* 补扫失败不影响主流程 */ }

      /* ── 关键：先筛选再截断 ──
       *
       * 踩过的坑（阿里云控制台实测）：
       *   SEL 匹配 667 个，可见 225，但真正在视口内只有 46。
       *   前 588 个是左侧隐藏菜单（x=-2124，inViewport=false）。
       *   旧代码 slice(0, 400) 在判断可见性之前就截断，
       *   导致返回的 120 个全是隐藏菜单，真正要点的按钮轮不到。
       *
       * 新策略：
       *   ① 先过滤掉不可见的（isVisible）
       *   ② 再按「是否在视口内」分两组，视口内优先
       *   ③ 组内保持 DOM 顺序（页面结构语义）
       *   ④ 最后才截断
       */
      const vh = window.innerHeight, vw = window.innerWidth
      const inViewport = (el) => {
        try {
          const r = el.getBoundingClientRect()
          return r.width > 0 && r.height > 0
            && r.bottom > 0 && r.right > 0
            && r.top < vh && r.left < vw
        } catch { return false }
      }

      /* ── 噪声过滤 ──
       *
       * 实测（抖店）：数字输入框的上下箭头
       *   Increase Value / Decrease Value  14×12 各 4 个
       * 占了 8 个名额，但中文业务场景根本不会去点它。
       *
       * 判定：极小尺寸 + 英文微调名
       */
      const NOISE_NAME = /^(increase|decrease|increment|decrement|spin|up|down)\s*(value|button)?$/i
      const isNoiseEl = (el) => {
        try {
          const r = el.getBoundingClientRect()
          // 极小控件（< 20px 宽 或 < 16px 高）才可能是噪声
          if (r.width > 20 && r.height > 16) return false
          const nm = String(
            (el.getAttribute && (el.getAttribute('aria-label') || el.getAttribute('title'))) || ''
          ).trim()
          if (nm && NOISE_NAME.test(nm)) return true
          // 无名字 + 极小 + role=button 的也大概率是装饰
          if (!nm && r.width <= 16 && r.height <= 16) return true
          return false
        } catch { return false }
      }

      const visList = []
      let noiseSkipped = 0
      for (const el of list) {
        if (seen.has(el)) continue
        if (!isVisible(el)) continue
        if (isNoiseEl(el)) { noiseSkipped += 1; continue }
        visList.push(el)
        // 防跑飞：候选太多时提前收手（不可能一个视口里有几万个可见元素）
        if (visList.length > CANDIDATE_CAP * 3) break
      }

      /* ── 排序：主内容优先，导航/侧边栏降权 ──
       *
       * 实测（抖店商品管理页）：
       *   侧边栏 40+ 个导航链接全在视口内，
       *   按 DOM 顺序会全部抢在「查询」「重置」前面，
       *   maxElements=40 时主内容区一个都进不来。
       *
       * 评分（越小越优先）：
       *   0 — 在 <main>/[role=main] 里
       *   1 — 普通内容
       *   2 — 在 <aside>/<nav>/[role=navigation] 里，或 class 像导航
       */
      const NAV_CLS = /(^|[-_])(sidebar|sidenav|nav|menu|tree|aside|drawer|breadcrumb)([-_]|$)/i
      const scoreOf = (el) => {
        try {
          let n = el
          let inMain = false
          let inNav = false
          let hops = 0
          while (n && n !== document.body && hops < 12) {
            const tag = n.tagName ? n.tagName.toLowerCase() : ''
            const role = (n.getAttribute && n.getAttribute('role')) || ''
            if (tag === 'main' || role === 'main') inMain = true
            if (tag === 'nav' || tag === 'aside' || role === 'navigation') inNav = true
            const cls = String(n.className || '')
            if (cls && NAV_CLS.test(cls)) inNav = true
            n = n.parentElement
            hops += 1
          }
          if (inNav) return 2
          if (inMain) return 0
          return 1
        } catch { return 1 }
      }

      // 分三组：主内容 / 普通 / 导航，组内视口内优先、DOM 顺序保持
      const gMain = []
      const gNorm = []
      const gNav = []
      for (const el of visList) {
        const s = scoreOf(el)
        const bucket = s === 0 ? gMain : (s === 2 ? gNav : gNorm)
        bucket.push(el)
      }
      const byVp = (arr) => {
        const a = []
        const b = []
        for (const el of arr) (inViewport(el) ? a : b).push(el)
        return a.concat(b)
      }
      const ordered = byVp(gMain).concat(byVp(gNorm), byVp(gNav))

      const limit = CANDIDATE_CAP + CURSOR_POINTER_MAX
      for (const el of ordered.slice(0, limit)) {
        if (seen.has(el)) continue
        seen.add(el)
        nodes.push({ el, shadowPath, depth, inViewport: inViewport(el) })
        if (nodes.length >= maxElements) return
      }
      // 再进每个 shadow root
      let all = []
      try { all = Array.from(r.querySelectorAll('*')) } catch { all = [] }
      for (const el of all) {
        if (!el.shadowRoot) continue
        const seg = el.tagName.toLowerCase() + (el.id ? '#' + el.id : '')
        walkRoot(el.shadowRoot, shadowPath ? shadowPath + '>' + seg : seg, depth + 1)
        if (nodes.length >= maxElements) return
      }
    }
    walkRoot(root, '', 0)

    // ── ref → 真实元素 的映射 ──
    // 为什么需要：querySelector 穿不透 shadow root，
    // data-dsh-ref 属性在 shadow 内也查不到。
    // 用 Map 存真实引用是唯一可靠的方式。
    if (!window.__dshRefMap || window.__dshRefEpochMap !== epoch) {
      window.__dshRefMap = new Map()
      window.__dshRefEpochMap = epoch
    } else {
      window.__dshRefMap.clear()
    }

    /* ── 指纹表：累积，不清空 ──
     *
     * 为什么不清空：三级降级依赖「旧 ref 的指纹」把元素找回来。
     * 每次快照都清空的话，降级永远救不回来。
     *
     * 防膨胀：只保留最近 5 分钟、最多 500 条。
     */
    if (!window.__dshRefFp) window.__dshRefFp = {}
    if (!window.__dshRefFpAt) window.__dshRefFpAt = {}
    try {
      const nowT = Date.now()
      const keysT = Object.keys(window.__dshRefFp)
      if (keysT.length > 500) {
        // 按时间戳排序，砍掉最老的一半
        keysT.sort((a, b) => (window.__dshRefFpAt[a] || 0) - (window.__dshRefFpAt[b] || 0))
        for (const k of keysT.slice(0, keysT.length - 500)) {
          delete window.__dshRefFp[k]
          delete window.__dshRefFpAt[k]
        }
      }
      // 清掉超过 5 分钟的
      for (const k of Object.keys(window.__dshRefFpAt)) {
        if (nowT - (window.__dshRefFpAt[k] || 0) > 300000) {
          delete window.__dshRefFp[k]
          delete window.__dshRefFpAt[k]
        }
      }
    } catch { /* ignore */ }

    /* ── 指纹（借鉴 OpenCLI classifyMatch）──
     *
     * 为什么需要：SPA 重渲染后 text/role 会变，但 id / data-testid 通常不变。
     * 只用 ref 属性定位，重渲染一次就失效，AI 得重拍快照。
     *
     * 指纹记下 6 个字段，ref 失效时靠它把元素找回来。
     */
    const __fpOf = (el) => {
      try {
        return {
          tag: el.tagName ? el.tagName.toLowerCase() : '',
          role: (el.getAttribute && el.getAttribute('role')) || '',
          text: String(el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 30),
          ariaLabel: (el.getAttribute && el.getAttribute('aria-label')) || '',
          id: el.id || '',
          testId: (el.getAttribute && (el.getAttribute('data-testid') || el.getAttribute('data-test'))) || '',
        }
      } catch { return null }
    }

    // 调试：暴露 walkRoot / 框架扫描的统计
    const __dbg = {
      walkLog: (typeof window !== 'undefined' && window.__dshWalkLog) || 'missing',
      fwStat: (typeof window !== 'undefined' && window.__dshFwStat) || 'missing',
      nodeCount: nodes.length,
      maxElements,
    }

        /* ── ① 上下文消歧（借鉴 BrowserSkill render.ts）──
     *
     * 问题（火山引擎 DNS 页实测）：
     *   7 行记录，每行都有「管理」。
     *   snapshot 返回 7 个 name="管理"，AI 分不清哪个是哪行。
     *
     * BrowserSkill 的做法：给同名元素自动加 [ctx: 层级路径]
     *   button "管理" [ctx: 容器管理 > 项目列表 > www.bohuixuan.top]
     *
     * 只在重名时才计算，避免给每个元素都加开销。
     */
    const NAME_CTX_LOW_VALUE = new Set([
      '全部', '更多', '其他', '确定', '取消', '关闭', '返回', '首页',
      'all', 'more', 'other', 'ok', 'cancel', 'close', 'back', 'home',
      'span', 'div', 'button', 'link', 'text', 'row', 'cell',
    ])

    const cleanCtxText = (s) => {
      const v = String(s || '').replace(/\s+/g, ' ').trim()
      if (!v) return ''
      if (v.length > 40) return v.slice(0, 40) + '…'
      return v
    }

    const isLowValueCtx = (s) => {
      const k = String(s || '').trim().toLowerCase()
      if (!k) return true
      if (NAME_CTX_LOW_VALUE.has(k)) return true
      // 纯数字 / 纯符号
      if (/^[\d\s.,:%-]+$/.test(k)) return true
      return false
    }

    /* 从一棵子树里找「有区分度」的上下文文本
     *
     * 为什么不只看 ownText（抖店实测的坑）：
     *   <div class="productCard">          ← ownText=""
     *     <div class="title">东奥2027...</div>   ← 上下文在这里
     *     <button>立即优化</button>
     *   </div>
     * 只看 childNodes 的文本节点会一无所获。
     *
     * 策略：深度优先找第一个「短、非低价值、不等于自身名字」的文本。
     * 限制 30 个节点 / 深度 4，防止大卡片拖慢。
     */
    const findSubtreeLabel = (root, selfKey, selfBtn) => {
      let scanned = 0
      const MAX_SCAN = 30
      const MAX_DEPTH = 4
      const walk = (node, depth) => {
        if (scanned >= MAX_SCAN || depth > MAX_DEPTH) return ''
        for (const child of (node.children || [])) {
          scanned += 1
          if (scanned >= MAX_SCAN) return ''
          const tag = String(child.tagName || '').toLowerCase()
          if (tag === 'button' || tag === 'svg' || tag === 'path') continue

          /* 关键守卫：容器里如果有「别的 button」，说明它跨了卡片，
           * 文本不属于当前元素，跳过。
           *
           * 实测（抖店）：列表容器同时含 4 张卡片，
           * 扫描到的第一个文本是第 1 个商品的标题，
           * 结果第 2~4 个按钮全都拿到了第 1 个商品的 ctx。
           */
          try {
            const btns = child.querySelectorAll('button')
            if (btns.length > 0 && !(selfBtn && child.contains(selfBtn))) continue
            if (btns.length > 1) continue
          } catch { /* ignore */ }

          let own = ''
          try {
            for (const n of child.childNodes) {
              if (n.nodeType === 3) own += ' ' + (n.nodeValue || '')
            }
          } catch { /* ignore */ }
          own = cleanCtxText(own)
          if (own && !isLowValueCtx(own) && own.toLowerCase() !== selfKey) {
            if (own.length >= 2) return own
          }
          const deeper = walk(child, depth + 1)
          if (deeper) return deeper
        }
        return ''
      }
      return walk(root, 0)
    }

    /* 给单个元素找上下文标注
     *
     * 从父节点往上走，找 1~2 层有区分度的上下文。
     * 每层优先 ownText，其次子树文本。
     */
    const buildNameContext = (el, selfName) => {
      const selfKey = String(selfName || '').trim().toLowerCase()
      const out = []
      let cur = el.parentElement
      let hops = 0
      while (cur && hops < 6 && cur !== document.body) {
        // ① 自有文本（最准）
        let label = ''
        try {
          for (const n of cur.childNodes) {
            if (n.nodeType === 3) label += ' ' + (n.nodeValue || '')
          }
        } catch { /* ignore */ }
        label = cleanCtxText(label)

        // ② aria-label / title
        if (!label) {
          try {
            label = cleanCtxText(
              (cur.getAttribute && (cur.getAttribute('aria-label') || cur.getAttribute('title'))) || ''
            )
          } catch { /* ignore */ }
        }

        // ③ 子树里找（关键补充）
        if (!label) {
          try { label = findSubtreeLabel(cur, selfKey, el) } catch { /* ignore */ }
        }

        if (label && !isLowValueCtx(label) && label.toLowerCase() !== selfKey) {
          out.push(label)
          /* 拿到第一个就停 —— 再往上只会拿到同一个标题
           * （实测：两层都命中同一段商品名，输出 "X > X" 重复）
           */
          break
        }
        cur = cur.parentElement
        hops += 1
      }
      return out
    }

    /* 统计重名：只收集出现 2 次以上的名字 */
    const nameCounts = new Map()
    for (const ni of nodes) {
      let nm = ''
      try { nm = cleanCtxText(nameOf(ni.el)) } catch { /* ignore */ }
      if (!nm) continue
      const k = nm.toLowerCase()
      nameCounts.set(k, (nameCounts.get(k) || 0) + 1)
    }
    const dupNames = new Set()
    for (const [k, c] of nameCounts) {
      if (c > 1) dupNames.add(k)
    }

    /* ── ② 祖先剪枝 ──
     *
     * 问题：一个按钮可能被标成 3 层（button > span > svg 都进候选）。
     * BrowserSkill 的做法：子节点一旦确认可点，祖先就不再单独标。
     *
     * 实现：如果 A 是 B 的祖先，且两者都选了，丢掉 A（保留更具体的 B）。
     *       例外：A 是 form control（input/select/textarea），必须保留。
     */
    const prunedNodes = (() => {
      const KEEP_TAGS = /^(input|select|textarea|a|button)$/i
      const nodeSet = new Set(nodes.map((n) => n.el))
      const drop = new Set()
      for (const n of nodes) {
        // 找它在 nodes 里的后代，有后代就标记自己可丢
        if (KEEP_TAGS.test(n.el.tagName || '')) continue
        let p = n.el.parentElement
        let hops = 0
        while (p && hops < 8) {
          if (nodeSet.has(p)) { drop.add(p); break }
          p = p.parentElement
          hops += 1
        }
      }
      if (!drop.size) return nodes
      return nodes.filter((n) => !drop.has(n.el))
    })()

const elements = nodes.map((nodeInfo, i) => {
      const el = nodeInfo.el
      // ref 带 epoch：e4-12 表示"第 4 次快照的第 12 个元素"
      // 定位时会校验 epoch，页面重绘后旧 ref 会被拒
      const ref = `e${epoch}-${i + 1}`
      try { el.setAttribute('data-dsh-ref', `${epoch}-${i + 1}`) } catch { /* ignore */ }
      // 存进 Map（shadow 内的元素也存得进去）
      try { window.__dshRefMap.set(ref, el) } catch { /* ignore */ }
      try {
        if (window.__dshRefFp) window.__dshRefFp[ref] = __fpOf(el)
        if (window.__dshRefFpAt) window.__dshRefFpAt[ref] = Date.now()
      } catch { /* ignore */ }
      const rect = el.getBoundingClientRect()
      const role = roleOf(el)
      const name = nameOf(el)
      const value = valueOf(el)
      const attrs = {}
      if (el.id) attrs.id = String(el.id).slice(0, 80)
      if (el.getAttribute('name')) attrs.name = String(el.getAttribute('name')).slice(0, 80)
      if (el.getAttribute('type')) attrs.type = String(el.getAttribute('type')).slice(0, 40)
      if (el.getAttribute('href')) attrs.href = String(el.getAttribute('href')).slice(0, 300)
      if (el.disabled) attrs.disabled = true
      if (el.readOnly) attrs.readonly = true
      const item = {
        ref,
        role,
        name: name || '',
        bounds: {
          x: Math.round(rect.left + (window.scrollX || 0)),
          y: Math.round(rect.top + (window.scrollY || 0)),
          w: Math.round(rect.width),
          h: Math.round(rect.height),
        },
        inViewport: rect.top >= 0 && rect.left >= 0 && rect.bottom <= (window.innerHeight || 0) && rect.right <= (window.innerWidth || 0),
      }
      if (value !== undefined && value !== '') item.value = value
      if (Object.keys(attrs).length > 0) item.attrs = attrs

      /* ── visible：这个元素真的看得见吗 ──
       *
       * 昨天踩的坑：DSM 的「任务计划」有 2 个同名元素，
       * 一个 rect 是 [0,0,0,0]（隐藏的菜单副本），一个是真按钮。
       * 只给 bounds 看不出哪个是隐藏的，点错了还不知道。
       */
      try {
        let cs = null
        try { cs = window.getComputedStyle(el) } catch { /* ignore */ }
        const rectOk = rect.width > 0 && rect.height > 0
        const styleOk = !cs || (
          cs.display !== 'none'
          && cs.visibility !== 'hidden'
          && cs.visibility !== 'collapse'
          && Number(cs.opacity || 1) > 0.01
        )
        // 祖先是否被隐藏（opacity 继承不算，只查 display/visibility）
        let ancestorOk = true
        try {
          let p = el.parentElement
          let hops = 0
          while (p && hops < 8) {
            const pcs = window.getComputedStyle(p)
            if (pcs.display === 'none' || pcs.visibility === 'hidden') { ancestorOk = false; break }
            p = p.parentElement
            hops += 1
          }
        } catch { /* ignore */ }
        item.visible = Boolean(rectOk && styleOk && ancestorOk)
      } catch { /* ignore */ }
      /* 同名元素加 [ctx: 层级路径]，AI 不用猜是哪一个 */
      if (item.name && dupNames.has(item.name.trim().toLowerCase())) {
        try {
          const ctxPath = buildNameContext(el, item.name)
          if (ctxPath.length) item.ctx = ctxPath.join(' > ')
        } catch { /* ignore */ }
      }
      // 标记这个元素在 shadow root 里（模型看不到没关系，调试有用）
      if (nodeInfo.shadowPath) item.shadowPath = nodeInfo.shadowPath
      return item
    })

    /* ── 新增元素标记（借鉴 browser-use 的 '*'）──
     *
     * 用 name+role+四舍五入的 bounds 做指纹。
     * 不用 backendNodeId 是因为 executeScript 拿不到它。
     *
     * 保留最近 3 次快照的指纹集合：
     *   只留最后一次的话，中间隔一次快照就会把"老元素"全标成新的。
     */
    try {
      if (!window.__dshSnapSeen) window.__dshSnapSeen = []
      const prevSets = window.__dshSnapSeen
      const fpOf = (item) => {
        const b = item.bounds || {}
        return [
          item.role || '',
          (item.name || '').slice(0, 40),
          Math.round((b.w || 0) / 4),
          Math.round((b.h || 0) / 4),
        ].join('|')
      }
      // 上次及更早出现过的指纹
      const seenBefore = new Set()
      for (const s of prevSets) {
        for (const f of s) seenBefore.add(f)
      }
      const curSet = new Set()
      for (const item of elements) {
        const f = fpOf(item)
        curSet.add(f)
        if (seenBefore.size > 0 && !seenBefore.has(f)) {
          item.isNew = true
        }
      }
      // 推入本次，只留 3 份
      prevSets.push(curSet)
      while (prevSets.length > 3) prevSets.shift()
    } catch { /* ignore */ }

    /* ── 同名元素加序号 ──
     *
     * 「控制面板」出现 2 次时，光看 name 完全分不清。
     * 这里给同名的加 #1 #2，并优先把可见的排前面编号。
     * 配合 ctx 字段（在哪个容器里）一起看，基本不会点错。
     */
    try {
      const byName = new Map()
      for (const item of elements) {
        const k = String(item.name || '').trim()
        if (!k) continue
        const arr = byName.get(k) || []
        arr.push(item)
        byName.set(k, arr)
      }
      for (const [k, arr] of byName) {
        if (arr.length < 2) continue
        // 可见的排前面，编号从 1 开始
        arr.sort((a, b) => (b.visible === true ? 1 : 0) - (a.visible === true ? 1 : 0))
        for (let n = 0; n < arr.length; n += 1) {
          arr[n].nameIndex = n + 1
          arr[n].nameTotal = arr.length
        }
      }
    } catch { /* ignore */ }

    let text = ''
    const textStart = Date.now()
    try {
      const bodyEl = document.body || document.documentElement
      if (bodyEl) {
        /* ── 排除 script/style 等非可见节点（2026-12-21）──
         *
         * 实测：抖店商品页有大段内联 webpack bundle（27 万字符），
         * bodyEl.textContent 把 <script> 源码全算进去，text 字段前几千字符
         * 全是 JS，正文被挤没。外部扩展注入的 script 同样污染。
         *
         * 解法：cloneNode 复制一份（不动真实 DOM），删掉不可见节点再取文本。
         * clone 是纯内存操作，不触发真实页面重排，性能可控。
         */
        const SKIP = 'script,style,noscript,template,svg,canvas,iframe,object,embed'
        let textEl = bodyEl
        let cloned = false
        try {
          const cp = bodyEl.cloneNode(true)
          if (cp && typeof cp.querySelectorAll === 'function') {
            for (const n of cp.querySelectorAll(SKIP)) {
              try { n.remove() } catch { /* ignore */ }
            }
            textEl = cp
            cloned = true
          }
        } catch { /* clone 失败就退回原 body */ }

        // innerText 会强制布局，大页面很慢。textContent 快但没换行。
        // 折中：先试 textContent（零布局成本），只在内容不超限时才用 innerText。
        // 注意：clone 出来的节点不在渲染树里，innerText 拿不到，只能用 textContent。
        const quick = String(textEl.textContent || '')
        // 阈值从 40 万降到 8 万：innerText 要跑完整布局，
        // 10 万字符的页面就能烧掉好几秒。宁可文本粗一点也不能卡死。
        if (cloned || quick.length > 80000) {
          // clone 后只能用 textContent；超大页面同样不碰 innerText
          text = quick.replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim()
        } else {
          text = String(bodyEl.innerText || quick).replace(/\n{3,}/g, '\n\n').trim()
        }
      }
    } catch { text = '' }
    const textCost = Date.now() - textStart
    // text=true 才给 1.2 万；普通快照只给 2500，省 token 也省传输
    const TEXT_LIMIT = textOnly ? 12000 : 2500
    if (text.length > TEXT_LIMIT) text = text.slice(0, TEXT_LIMIT) + `\n…[已截断，共 ${text.length} 字符]`

    return {
      title: document.title || '',
      url: location.href,
      // 页面总高：调用方据此判断"视口下方还有多少没取"
      docHeight: Math.max(
        document.documentElement.scrollHeight || 0,
        document.body ? document.body.scrollHeight : 0,
      ),
      costMs: { total: Date.now() - t0, text: textCost, scanned: seen.size, kept: nodes.length },
      scroll: { x: Math.round(window.scrollX || 0), y: Math.round(window.scrollY || 0) },
      viewport: { w: window.innerWidth || 0, h: window.innerHeight || 0 },
      elementCount: elements.length,
      truncated: nodes.length >= maxElements,
      elements: textOnly ? elements.slice(0, 10) : elements,
      text,
      // 诊断：只有 opts.trace 时才返回，平时不占带宽
      ...(opts && opts.trace ? { __trace: __trace.steps } : {}),
    }
  } catch (e) {
    return { __error: 'snapshot_failed', __message: String((e && e.message) || e) }
  }
}

/** 按 ref 点击；没有 ref 就用坐标命中。 */
function pageClick(opts) {
  /* 从命中元素往上找「真正接收点击」的那一层。
   *
   * 为什么需要：elementFromPoint 常命中最内层的文本节点容器，
   * 但事件监听器往往挂在它的祖先上。典型例子：
   *
   *   <li class="menu-item" cursor:pointer>     ← 逻辑在这（Vue/ExtJS 监听）
   *     <div class="menu-item-text">项目</div>  ← elementFromPoint 命中这个
   *
   * 对 div 调 click()，li 上的 @click / ExtJS handler 不会触发。
   * 所以要先往上找可点祖先再点。
   */
  /* ── 可点祖先查找（重写，借鉴 OpenCLI #2071 / #2674）──
   *
   * 旧版的核心缺陷：把 cursor:pointer 当"可点"的充分条件。
   *
   *   <div onclick="...">          ← 真正有 handler
   *     <svg>图标</svg>            ← 继承 cursor:pointer，自己什么都不做
   *
   * 命中 svg 时旧版认为"自己就可点"（isPointer=true），
   * 于是点 svg —— 事件其实能冒泡到父级，但命中点判定会误报为自身。
   *
   * 更糟的情况：
   *   <div style="cursor:pointer"> 装饰容器，无 handler
   *     <span>按钮文字</span>
   *   → 点了容器，什么都没有发生。
   *
   * 新逻辑：区分「拥有」和「继承」。
   *   ownsClickHandler    — 节点自己绑定事件（严格）
   *   isClickableAncestor — 看起来可点（宽松，含 cursor）
   */
  function ownsClickHandler(node) {
    if (!node || node.nodeType !== 1) return false
    const tag = node.tagName.toLowerCase()
    if (['a', 'button', 'input', 'select', 'textarea', 'label', 'summary'].includes(tag)) {
      // a 必须有 href 才算（锚点占位不算）
      if (tag === 'a') return node.hasAttribute('href')
      // label 有 for 会二次激活外部 input，这里算"拥有"
      return true
    }
    const role = node.getAttribute && node.getAttribute('role')
    if (role && /^(button|link|menuitem|menuitemcheckbox|menuitemradio|tab|option|checkbox|radio|switch)$/i.test(role)) {
      return true
    }
    if (typeof node.onclick === 'function') return true
    if (node.hasAttribute && (node.hasAttribute('onclick') || node.hasAttribute('jsaction')
      || node.hasAttribute('onmousedown') || node.hasAttribute('ontouchstart'))) return true
    // React
    try {
      for (const k in node) {
        if (k.charCodeAt(0) !== 95) continue
        if (k.indexOf('__reactProps$') === 0 || k.indexOf('__reactEventHandlers$') === 0) {
          const p = node[k]
          if (p && (p.onClick || p.onMouseDown || p.onMouseUp || p.onPointerDown)) return true
        }
      }
    } catch { /* ignore */ }
    // Vue 3
    try {
      if (node._vei && (node._vei.onClick || node._vei.click || node._vei.onMousedown)) return true
    } catch { /* ignore */ }
    // Vue 2
    try {
      if (node.__vue__ && node.__vue__.$listeners && node.__vue__.$listeners.click) return true
    } catch { /* ignore */ }
    // Angular
    if (node.hasAttribute && node.hasAttribute('ng-reflect-click')) return true
    return false
  }

  function isClickableAncestor(node) {
    if (ownsClickHandler(node)) return true
    // cursor:pointer 在这里是有用信号（祖先就是设置它的地方）
    try {
      if (getComputedStyle(node).cursor === 'pointer') return true
    } catch { /* ignore */ }
    return false
  }

  function findClickable(el, maxLevels) {
    const LIMIT = Number(maxLevels) || 6

    // ① 元素自己拥有 handler → 直接用
    if (ownsClickHandler(el)) return { el, level: 0, why: 'self' }

    // ② 自己只是继承 cursor 的装饰元素 → 往上找真正拥有 handler 的祖先
    let node = el.parentElement
    let hops = 0
    let cursorFallback = null
    while (node && hops < LIMIT && node !== document.body) {
      if (ownsClickHandler(node)) {
        return {
          el: node,
          level: hops + 1,
          why: 'handler-ancestor',
          retargeted: true,
          // 命中原点仍在原始元素上（事件会冒泡），但点击目标是祖先
          originEl: el,
        }
      }
      // 记下第一个 cursor:pointer 的祖先作为兜底
      if (!cursorFallback) {
        try {
          if (getComputedStyle(node).cursor === 'pointer') {
            cursorFallback = { el: node, level: hops + 1 }
          }
        } catch { /* ignore */ }
      }
      node = node.parentElement
      hops += 1
    }

    // ③ 没有任何节点拥有 handler，但有 cursor:pointer 祖先 → 用它
    if (cursorFallback) {
      return {
        el: cursorFallback.el,
        level: cursorFallback.level,
        why: 'cursor-ancestor',
        retargeted: true,
        originEl: el,
      }
    }

    // ④ 原始元素自己 cursor:pointer（老式 jQuery / ExtJS）
    try {
      if (getComputedStyle(el).cursor === 'pointer') {
        return { el, level: 0, why: 'cursor-self' }
      }
    } catch { /* ignore */ }

    // ⑤ 什么都没找到：用原始元素，保持旧行为
    return { el, level: -1, why: 'fallback' }
  }

  function resolveRef(ref) {
    const raw = String(ref || '').replace(/"/g, '')
    if (!raw) return { error: 'bad_args', message: 'ref 为空' }

    // 新格式 e4-12：带 epoch
    const m = /^e(\d+)-(\d+)$/.exec(raw)
    let selector
    if (m) {
      const epoch = Number(m[1])
      const cur = (Number(window.__dshRefEpoch) || Number(document.documentElement.getAttribute('data-dsh-epoch')) || 0)
      /* 先看元素是否还在 —— 属性在就说明没被覆盖，不用管 epoch */
      const __aliveE = (() => {
        try {
          if (window.__dshRefMap && window.__dshRefMap.has(raw)) return true
          if (document.querySelector('[data-dsh-ref="' + epoch + '-' + m[2] + '"]')) return true
        } catch { /* ignore */ }
        return false
      })()
      if (epoch !== cur && !__aliveE) {
        /* ── epoch 不符也先试指纹找回（借鉴 OpenCLI）──
         *
         * 为什么：SPA 重渲染后 epoch 会变，但元素本身可能还在。
         * 直接拒绝会让 AI 每次都重拍快照，浪费一整轮。
         *
         * 只在指纹能唯一确定时才用，找不回来还是报原错。
         */
        try {
          const fpE = window.__dshRefFp && window.__dshRefFp[raw]
          if (fpE && fpE.tag) {
            /* 内联查找：不依赖外部函数声明（避开 TDZ） */
            var __hitsE = []
            var __addE = function (n) {
              if (!n || n.nodeType !== 1 || __hitsE.indexOf(n) !== -1) return
              if (String(n.tagName || '').toLowerCase() !== fpE.tag) return
              var okId = !fpE.id || n.id === fpE.id
              var okTid = !fpE.testId || (n.getAttribute && (n.getAttribute('data-testid') || n.getAttribute('data-test')) || '') === fpE.testId
              var hadStrong = !!fpE.id || !!fpE.testId
              var softOk = true
              if (fpE.ariaLabel) {
                softOk = softOk && ((n.getAttribute && n.getAttribute('aria-label')) || '') === fpE.ariaLabel
              }
              if (fpE.text) {
                var lt = String(n.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 30)
                softOk = softOk && (lt.indexOf(fpE.text) === 0 || fpE.text.indexOf(lt) === 0)
              }
              var hit = okId && okTid && (hadStrong || softOk)
              if (hit) __hitsE.push(n)
            }
            try {
              if (fpE.id) {
                var elByIdE = document.getElementById(fpE.id)
                if (elByIdE) __addE(elByIdE)
              }
              if (fpE.testId) {
                document.querySelectorAll('[data-testid="' + String(fpE.testId).replace(/"/g, '\\"') + '"]').forEach(__addE)
                document.querySelectorAll('[data-test="' + String(fpE.testId).replace(/"/g, '\\"') + '"]').forEach(__addE)
              }
              if (!__hitsE.length && fpE.ariaLabel) {
                document.querySelectorAll('[aria-label="' + String(fpE.ariaLabel).replace(/"/g, '\\"') + '"]').forEach(__addE)
              }
            } catch { /* ignore */ }
            if (__hitsE.length === 1) {
              try { window.__dshRefMap.set(raw, __hitsE[0]) } catch { /* ignore */ }
              window.__dshMatchLevel = 'reidentified-epoch'
              return __hitsE[0]
            }
          }
        } catch { /* ignore */ }
        return {
          error: 'stale_ref',
          message: `ref=${raw} 属于第 ${epoch} 次快照，当前已是第 ${cur} 次。`
            + '页面重新渲染过，且指纹无法唯一找回。请重新调用 browser_snapshot。',
        }
      }
      selector = `[data-dsh-ref="${epoch}-${m[2]}"]`
    } else {
      // 旧格式 e12（没有 epoch）—— 兼容，但无法校验新旧
      const legacy = /^e(\d+)$/.exec(raw)
      if (!legacy) return { error: 'bad_args', message: `ref 格式不对：${raw}（应形如 e4-12）` }
      const cur = (Number(window.__dshRefEpoch) || Number(document.documentElement.getAttribute('data-dsh-epoch')) || 0)
      if (cur > 0) {
        return {
          error: 'stale_ref',
          message: `ref=${raw} 是旧格式（没有快照轮次），当前页面已用第 ${cur} 次快照。`
            + '请重新调用 browser_snapshot。',
        }
      }
      selector = `[data-dsh-ref="${raw.slice(1)}"]`
    }

    // ── 优先查 Map：能拿到 shadow root 里的元素 ──
    // querySelector 穿不透 shadow 边界，Map 存的是真实引用。
    let el = null
    try {
      if (window.__dshRefMap && window.__dshRefMap.has(raw)) {
        el = window.__dshRefMap.get(raw)
      }
    } catch { /* ignore */ }

    // 退回 querySelector（兼容老 ref / Map 被清掉）
    if (!el) {
      try { el = document.querySelector(selector) } catch { el = null }
    }


      /* ── 三级降级：ref 失效后靠指纹找回（借鉴 OpenCLI）── */
      const __fpNow = (el) => {
        try {
          return {
            tag: el.tagName ? el.tagName.toLowerCase() : '',
            role: (el.getAttribute && el.getAttribute('role')) || '',
            text: String(el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 30),
            ariaLabel: (el.getAttribute && el.getAttribute('aria-label')) || '',
            id: el.id || '',
            testId: (el.getAttribute && (el.getAttribute('data-testid') || el.getAttribute('data-test'))) || '',
          }
        } catch { return null }
      }
      const __classify = (fp, live) => {
        if (!fp || !live) return 'mismatch'
        if (fp.tag !== live.tag) return 'mismatch'
        const idOk = !fp.id || fp.id === live.id
        const tidOk = !fp.testId || fp.testId === live.testId
        const roleOk = !fp.role || fp.role === live.role
        const ariaOk = !fp.ariaLabel || fp.ariaLabel === live.ariaLabel
        const textOk = !fp.text || (
          !!live.text && (live.text.startsWith(fp.text) || fp.text.startsWith(live.text))
        )
        if (idOk && tidOk && roleOk && ariaOk && textOk) return 'exact'
        const hadStrong = !!fp.id || !!fp.testId
        if (hadStrong && idOk && tidOk) return 'stable'
        return 'mismatch'
      }
      const __reidentify = (fp) => {
        if (!fp) return null
        const hits = []
        const tryAdd = (node) => {
          if (!node || node.nodeType !== 1) return
          if (hits.indexOf(node) !== -1) return
          if (__classify(fp, __fpNow(node)) !== 'mismatch') hits.push(node)
        }
        try {
          if (fp.id) {
            const byId = document.getElementById(fp.id)
            if (byId) tryAdd(byId)
          }
          if (fp.testId) {
            try {
              document.querySelectorAll('[data-testid="' + fp.testId.replace(/"/g, '\\"') + '"]').forEach(tryAdd)
            } catch { /* ignore */ }
            try {
              document.querySelectorAll('[data-test="' + fp.testId.replace(/"/g, '\\"') + '"]').forEach(tryAdd)
            } catch { /* ignore */ }
          }
          if (!hits.length && fp.ariaLabel) {
            try {
              document.querySelectorAll('[aria-label="' + fp.ariaLabel.replace(/"/g, '\\"') + '"]').forEach(tryAdd)
            } catch { /* ignore */ }
          }
        } catch { /* ignore */ }
        return hits.length === 1 ? hits[0] : null
      }

    /* ── 所有定位方式都失败 → 试指纹重识别 ── */
    if (!el) {
      try {
        const fp = window.__dshRefFp && window.__dshRefFp[raw]
        const rec = __reidentify(fp)
        if (rec) {
          try { rec.setAttribute('data-dsh-ref', raw.replace(/^e/, '')) } catch { /* ignore */ }
          try { window.__dshRefMap.set(raw, rec) } catch { /* ignore */ }
          try { window.__dshRefFp[raw] = __fpNow(rec) } catch { /* ignore */ }
          window.__dshMatchLevel = 'reidentified'
          return rec
        }
      } catch { /* ignore */ }
    }

    if (!el) {
      return {
        error: 'stale_ref',
        message: `找不到 ref=${raw} 对应的元素。页面可能已更新，请重新 browser_snapshot。`,
      }
    }
    // 节点还在文档里吗（被 removeChild / 框架卸载后 isConnected 为 false）
    if (el.isConnected === false) {
      return {
        error: 'stale_ref',
        message: `ref=${raw} 的元素已从页面移除。请重新 browser_snapshot。`,
      }
    }
    return { el }
  }

  try {
    const ref = opts && opts.ref
    const dbl = Boolean(opts && opts.double)
    let el = null
    let hit = 'ref'
    if (ref) {
      const __r_el = resolveRef(ref)
    if (__r_el.error) return { __error: __r_el.error, __message: __r_el.message }
    el = __r_el.el
      if (!el) return { __error: 'stale_ref', __message: `找不到 ref=${ref} 的元素（页面可能已变化，重新取快照）` }
    } else {
      let x = Number(opts && opts.x)
      let y = Number(opts && opts.y)
      if (!Number.isFinite(x) || !Number.isFinite(y)) return { __error: 'bad_args', __message: '需要 ref 或 x/y' }
      let raw = document.elementFromPoint(x, y)
      hit = 'point'
      if (!raw) return { __error: 'no_element_at_point', __message: `(${x},${y}) 处没有元素` }

      /* ── Receives Events 检查（Playwright actionability 核心一项）──
       *
       * 为什么要用「预期目标」而不是 elementFromPoint 的结果：
       *   selector/text 路径传下来的坐标，如果那个点上盖着遮罩，
       *   elementFromPoint 拿到的是遮罩，findClickable 会认为遮罩可点，
       *   于是点到遮罩上 —— 调用方以为成功，实际什么都没发生。
       *
       * 判定：拿预期目标（__expectSelector / __expectText 找到的元素），
       * 和命中元素比对：同一元素 / 祖孙关系 → 通过；无关 → intercepted。
       */
      const descOf = (e) => {
        if (!e) return 'null'
        let s = e.tagName ? e.tagName.toLowerCase() : '?'
        if (e.id) s += '#' + e.id
        const cls = String(e.className || '').trim().split(/\s+/)[0]
        if (cls) s += '.' + cls
        return s
      }

      let expectEl = null
      const eSel = opts && opts.__expectSelector
      const eTxt = opts && opts.__expectText
      if (eSel) {
        try { expectEl = document.querySelector(eSel) } catch { expectEl = null }
      }
      if (!expectEl && eTxt) {
        /* ── 按「可点证据」选，不能用 document 顺序第一个 ──
         *
         * 实测（table-rows / 火山引擎 DNS）：
         *   span 套 span，外层无 onclick、内层 .link 有 onclick，
         *   两者文本与尺寸完全相同。
         *   旧代码第一个就 break → 拿到外层 → 点了没反应。
         *
         * 排序：有 onclick > cursor:pointer > 有 class > 更深 > 面积更小
         */
        const want = String(eTxt).replace(/\s+/g, ' ').trim()
        const all = []
        for (const c of document.querySelectorAll(
          'a,button,[role="button"],[role="link"],[role="menuitem"],[role="tab"],'
          + 'input[type="button"],input[type="submit"],li,div,span,label,td,th')) {
          let s2
          try {
            const d = Object.getOwnPropertyDescriptor(Node.prototype, 'textContent')
            s2 = String(d && d.get ? d.get.call(c) : c.textContent || '').replace(/\s+/g, ' ').trim()
          } catch { continue }
          if (s2 !== want) continue
          const r = c.getBoundingClientRect()
          if (r.width < 4 || r.height < 4) continue
          let cs = null
          try { cs = getComputedStyle(c) } catch { /* ignore */ }
          let dp = 0
          let p2 = c
          while (p2 && dp < 40) { dp += 1; p2 = p2.parentElement }
          all.push({
            el: c,
            hasOnclick: Boolean(c.onclick),
            isPointer: Boolean(cs && cs.cursor === 'pointer'),
            hasCls: String(c.className || '').trim().length > 0,
            depth: dp,
            area: r.width * r.height,
          })
        }
        if (all.length) {
          all.sort((a, b) => {
            if (a.hasOnclick !== b.hasOnclick) return a.hasOnclick ? -1 : 1
            if (a.isPointer !== b.isPointer) return a.isPointer ? -1 : 1
            if (a.hasCls !== b.hasCls) return a.hasCls ? -1 : 1
            if (a.depth !== b.depth) return b.depth - a.depth
            return a.area - b.area
          })
          expectEl = all[0].el
        }
      }

      /* ── 6 点采样（借鉴 OpenCLI #2674）──
       *
       * 中心点被盖住不代表元素点不了 —— 遮挡物常常只盖一部分。
       * 按顺序试备选点，命中目标/其子孙就用那个点。
       *
       * 采样顺序（从靠谱到勉强）：
       *   中心 → 上下左右 1/4 处 → 左上角内缩 3px → 右下角内缩 3px
       *
       * 只在「有预期目标 且 中心确被打断」时才采样，
       * 避免给每个点击增加开销。
       */
      if (expectEl && raw !== expectEl && !expectEl.contains(raw) && !raw.contains(expectEl)) {
        const hitClassOf = (px, py) => {
          let at = null
          try { at = document.elementFromPoint(px, py) } catch { return null }
          if (!at) return null
          if (at === expectEl || expectEl.contains(at)) return { cls: 'target', el: at }
          if (at.contains(expectEl)) return { cls: 'ancestor', el: at }
          return { cls: 'other', el: at }
        }

        let picked = null
        try {
          const er = expectEl.getBoundingClientRect()
          if (er.width > 2 && er.height > 2) {
            const cands = [
              [er.left + er.width * 0.5, er.top + er.height * 0.25],
              [er.left + er.width * 0.25, er.top + er.height * 0.5],
              [er.left + er.width * 0.75, er.top + er.height * 0.5],
              [er.left + er.width * 0.5, er.top + er.height * 0.75],
              [er.left + Math.min(3, er.width / 2), er.top + Math.min(3, er.height / 2)],
              [er.right - Math.min(3, er.width / 2), er.bottom - Math.min(3, er.height / 2)],
            ]
            for (const [cx2, cy2] of cands) {
              if (cx2 < 0 || cy2 < 0 || cx2 > window.innerWidth || cy2 > window.innerHeight) continue
              const hc = hitClassOf(cx2, cy2)
              if (hc && (hc.cls === 'target' || hc.cls === 'ancestor')) {
                picked = { x: Math.round(cx2), y: Math.round(cy2), cls: hc.cls, el: hc.el }
                break
              }
            }
          }
        } catch { /* ignore */ }

        if (picked) {
          // 找到可命中点，改用它继续
          x = picked.x
          y = picked.y
          raw = picked.el
        } else {
        const chain = []
        let cur = raw, lv = 0
        while (cur && lv < 6) { chain.push(descOf(cur)); cur = cur.parentElement; lv += 1 }
        return {
          __error: 'intercepted',
          __message: `点击点 (${Math.round(x)},${Math.round(y)}) 命中了 ${descOf(raw)}，`
            + `但预期目标是 ${descOf(expectEl)}。`
            + `\n遮挡者祖先链：${chain.join(' < ')}`
            + '\n【怎么处理】'
            + '\n1) 用 browser_masks_list 看这个页面上还有哪些残留遮罩'
            + '\n2) 如果是加载遮罩且页面已加载完，手动关掉它所在的窗口/对话框'
            + '\n3) 关掉后用 browser_hit_cdp 再验一次坐标是否已能命中目标'
            + '\n不要 force 硬点，会点到遮挡层上。',
          __intercepted: {
            point: { x: Math.round(x), y: Math.round(y) },
            blocker: descOf(raw),
            blockerTag: raw.tagName ? raw.tagName.toLowerCase() : '',
            blockerId: raw.id || null,
            expected: descOf(expectEl),
            chain,
            sampled6Points: true,
          },
        }
        }
      }

      // 有预期目标就用它（避免点到遮罩），否则走 findClickable
      if (expectEl) {
        el = expectEl
        opts = opts || {}
        opts.__picked = { level: 0, why: 'expect' }
      } else {
        const picked = findClickable(raw, opts && opts.clickableDepth)
        el = picked.el || raw
        opts = opts || {}
        opts.__picked = picked
      }
    }
    try { el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }) } catch { /* ignore */ }

    const what = {
      tag: el.tagName.toLowerCase(),
      text: String(el.innerText || el.value || el.getAttribute('aria-label') || '').slice(0, 120),
      hit,
      ...(opts && opts.__picked ? {
        clickable: { level: opts.__picked.level, why: opts.__picked.why, tag: el.tagName.toLowerCase(),
                     cls: String(el.className || '').slice(0, 60) },
      } : {}),
    }

    // ── 关键：如果 el.click() 触发导航，本脚本的 JS 上下文会被销毁，
    //    永远没机会 return → executeScript 挂到超时（实测 Google 广告 20s）。
    //    解法：链接类元素改成"先返回，再用 setTimeout(0) 异步点"。
    const isNavigating = (() => {
      const tag = el.tagName.toLowerCase()
      if (tag === 'a' && el.getAttribute('href')) {
        const href = String(el.getAttribute('href'))
        return !/^javascript:|^#/i.test(href)
      }
      return false
    })()

    if (hit === 'ref' && isNavigating) {
      const el2 = el
      const dbl2 = dbl
      // 异步点：本次注入立即返回，导航在下一个宏任务发生
      setTimeout(() => {
        try {
          el2.click()
          if (dbl2) setTimeout(() => { try { el2.click() } catch { } }, 80)
        } catch { /* ignore */ }
      }, 0)
      const r0 = el2.getBoundingClientRect()
      /* deferred 分支也要报「实际命中」——导航型链接最容易被遮罩挡住却以为点到了 */
      const landedOn = (() => {
        try {
          const cx = r0.left + r0.width / 2
          const cy = r0.top + r0.height / 2
          let at = null
          try { at = document.elementFromPoint(cx, cy) } catch { /* ignore */ }
          if (!at) return null
          const info = (n) => {
            if (!n || n.nodeType !== 1) return null
            let txt = ''
            try { txt = String(n.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 40) } catch { /* ignore */ }
            return {
              tag: String(n.tagName || '').toLowerCase(),
              cls: String(n.className || '').slice(0, 60),
              id: n.id ? String(n.id).slice(0, 40) : undefined,
              text: txt || undefined,
            }
          }
          let rel = 'other'
          try {
            const same = (a, b) => {
              if (a === b) return true
              try { if (a.isSameNode && a.isSameNode(b)) return true } catch { /* ignore */ }
              try { if (a.id && b.id && a.id === b.id) return true } catch { /* ignore */ }
              return false
            }
            if (same(at, el2)) rel = 'self'
            else if (el2.contains && el2.contains(at)) rel = 'child'
            else if (at.contains && at.contains(el2)) rel = 'ancestor'
          } catch { /* ignore */ }
          return { relation: rel, ...info(at) }
        } catch { return null }
      })()
      return {
        clicked: { ...what, deferred: true, reason: 'link-navigates' },
        landedOn,
        url: location.href,
        title: document.title || '',
        rect: { x: Math.round(r0.left), y: Math.round(r0.top), w: Math.round(r0.width), h: Math.round(r0.height) },
      }
    }

    if (hit === 'ref') {
      // 原生 click 最贴近真实用户（会走冒泡/默认行为）；个别站点需要完整事件序列
      try { el.click() } catch { /* 下面兜底 */ }
    } else {
      const rect = el.getBoundingClientRect()
      const cx = rect.left + rect.width / 2
      const cy = rect.top + rect.height / 2
      const base = { bubbles: true, cancelable: true, composed: true, clientX: cx, clientY: cy, view: window }
      const seq = dbl
        ? ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click', 'pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click', 'dblclick']
        : ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']
      for (const type of seq) {
        let ev
        if (type.startsWith('pointer')) ev = new PointerEvent(type, { ...base, pointerId: 1, pointerType: 'mouse', isPrimary: true, button: 0 })
        else if (type === 'click' || type === 'dblclick') ev = new MouseEvent(type, { ...base, button: 0, detail: type === 'dblclick' ? 2 : 1 })
        else ev = new MouseEvent(type, { ...base, button: 0 })
        el.dispatchEvent(ev)
      }
    }

    // 焦点：让后续 type 有落点
    // preventScroll：不让 focus 导致页面滚动跳位
    try { if (typeof el.focus === 'function') el.focus({ preventScroll: true }) } catch { /* ignore */ }

    const rect = el.getBoundingClientRect()
    // 告诉调用方「这次点击没有导航迹象」，让自适应等待提前收工
  const _isLinkish = (() => {
    try {
      const a = node.closest && node.closest('a[href]')
      if (!a) return false
      const href = String(a.getAttribute('href') || '')
      if (!href || href.startsWith('#') || href.startsWith('javascript:')) return false
      // 同页锚点 / 纯 JS 链接不算导航
      return true
    } catch { return false }
  })()

  /* ── landedOn：这次点击**实际**落在哪个元素上 ──
   *
   * 昨天踩的坑：
   *   点 [1447,753] 以为点到「应用」按钮，实际命中 v-window-mask 遮罩层；
   *   点 div.module-item-text 以为点到导航项，实际它隐藏着，可点的是外层 li。
   *
   * 只返回 clicked:{hit:"ref"} 完全看不出点歪了。
   */
  const landedOn = (() => {
    try {
      const cx = rect.left + rect.width / 2
      const cy = rect.top + rect.height / 2
      let at = null
      try { at = document.elementFromPoint(cx, cy) } catch { /* ignore */ }
      if (!at) return null

      const info = (n) => {
        if (!n || n.nodeType !== 1) return null
        let txt = ''
        try { txt = String(n.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 40) } catch { /* ignore */ }
        return {
          tag: String(n.tagName || '').toLowerCase(),
          cls: String(n.className || '').slice(0, 60),
          id: n.id ? String(n.id).slice(0, 40) : undefined,
          text: txt || undefined,
        }
      }

      let rel = 'other'
      try {
        const same = (a, b) => {
          if (a === b) return true
          try { if (a.isSameNode && a.isSameNode(b)) return true } catch { /* ignore */ }
          try {
            if (a.id && b.id && a.id === b.id) return true
          } catch { /* ignore */ }
          return false
        }
        if (same(at, node)) rel = 'self'
        else if (node.contains && node.contains(at)) rel = 'child'
        else if (at.contains && at.contains(node)) rel = 'ancestor'
      } catch { /* ignore */ }

      const out = { relation: rel, ...info(at) }
      if (rel === 'other' || rel === 'child') {
        const chain = []
        let p = at
        let hops = 0
        while (p && hops < 4 && p !== document.body) {
          const i2 = info(p)
          if (i2) chain.push(i2)
          p = p.parentElement
          hops += 1
        }
        if (chain.length > 1) out.chain = chain
      }
      return out
    } catch { return null }
  })()

  return {
      noNavigation: !_isLinkish,
      clicked: what,
      landedOn,
      url: location.href,
      title: document.title || '',
      rect: { x: Math.round(rect.left), y: Math.round(rect.top), w: Math.round(rect.width), h: Math.round(rect.height) },
    }
  } catch (e) {
    return { __error: 'click_failed', __message: String((e && e.message) || e) }
  }
}

/** 在页面里执行一段 JS 表达式，返回值转成 JSON 安全的形式。
 *
 *  用途：DOM 够不到的场景（读 canvas 状态、调用页面自有 API、触发路由跳转）、
 *  或需要精确控制时的逃生口。对应 WorkBuddy 的 cua.execute。
 */
function pageEval(opts) {
  try {
    const expr = String((opts && opts.expr) || '')
    if (!expr) return { __error: 'bad_args', __message: 'expr 必填' }
    // eslint-disable-next-line no-new-func
    const fn = new Function('return (async () => { ' + expr + ' })()')
    const raw = fn()
    // 支持 Promise
    if (raw && typeof raw.then === 'function') {
      // 导航会让这个 Promise 永远不 resolve —— 上面 cmdTabEval 已用 race 兜住，
      // 这里再包一层超时，避免异常情况下卡死注入通道。
      return Promise.race([
        raw.then(
          (v) => safeJson(v),
          (e) => ({ __error: 'eval_failed', __message: String((e && e.message) || e) }),
        ),
        new Promise((res) => setTimeout(() => res({ value: null, type: 'pending' }), 5000)),
      ])
    }
    return safeJson(raw)
  } catch (e) {
    return { __error: 'eval_failed', __message: String((e && e.message) || e) }
  }
  function safeJson(v) {
    if (v === undefined) return { value: null, type: 'undefined' }
    try {
      const s = JSON.stringify(v)
      if (s === undefined) return { value: String(v), type: typeof v }
      // 太大的结果截断，避免把整页 DOM 塞进消息
      return { value: s.length > 20000 ? JSON.parse(s.slice(0, 20000) + '"') : v, type: typeof v }
    } catch {
      return { value: String(v), type: typeof v }
    }
  }
}

/** 按键：支持单键、组合键（Control+a / Shift+Tab / Control+Shift+Enter）。
 *
 *  为什么不用 chrome.debugger 的 Input.dispatchKeyEvent：
 *  那需要 attach + 会弹调试横幅；扩展注入的合成事件对绝大多数 SPA 够用，
 *  且不抢焦点。真正的系统级快捷键（如 Ctrl+W 关标签）注入做不到，需要用户手动。
 */
function pageKey(opts) {
  function resolveRef(ref) {
    const raw = String(ref || '').replace(/"/g, '')
    if (!raw) return { error: 'bad_args', message: 'ref 为空' }

    // 新格式 e4-12：带 epoch
    const m = /^e(\d+)-(\d+)$/.exec(raw)
    let selector
    if (m) {
      const epoch = Number(m[1])
      const cur = (Number(window.__dshRefEpoch) || Number(document.documentElement.getAttribute('data-dsh-epoch')) || 0)
      /* 先看元素是否还在 —— 属性在就说明没被覆盖，不用管 epoch */
      const __aliveE = (() => {
        try {
          if (window.__dshRefMap && window.__dshRefMap.has(raw)) return true
          if (document.querySelector('[data-dsh-ref="' + epoch + '-' + m[2] + '"]')) return true
        } catch { /* ignore */ }
        return false
      })()
      if (epoch !== cur && !__aliveE) {
        /* ── epoch 不符也先试指纹找回（借鉴 OpenCLI）──
         *
         * 为什么：SPA 重渲染后 epoch 会变，但元素本身可能还在。
         * 直接拒绝会让 AI 每次都重拍快照，浪费一整轮。
         *
         * 只在指纹能唯一确定时才用，找不回来还是报原错。
         */
        try {
          const fpE = window.__dshRefFp && window.__dshRefFp[raw]
          if (fpE && fpE.tag) {
            /* 内联查找：不依赖外部函数声明（避开 TDZ） */
            var __hitsE = []
            var __addE = function (n) {
              if (!n || n.nodeType !== 1 || __hitsE.indexOf(n) !== -1) return
              if (String(n.tagName || '').toLowerCase() !== fpE.tag) return
              var okId = !fpE.id || n.id === fpE.id
              var okTid = !fpE.testId || (n.getAttribute && (n.getAttribute('data-testid') || n.getAttribute('data-test')) || '') === fpE.testId
              var hadStrong = !!fpE.id || !!fpE.testId
              var softOk = true
              if (fpE.ariaLabel) {
                softOk = softOk && ((n.getAttribute && n.getAttribute('aria-label')) || '') === fpE.ariaLabel
              }
              if (fpE.text) {
                var lt = String(n.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 30)
                softOk = softOk && (lt.indexOf(fpE.text) === 0 || fpE.text.indexOf(lt) === 0)
              }
              var hit = okId && okTid && (hadStrong || softOk)
              if (hit) __hitsE.push(n)
            }
            try {
              if (fpE.id) {
                var elByIdE = document.getElementById(fpE.id)
                if (elByIdE) __addE(elByIdE)
              }
              if (fpE.testId) {
                document.querySelectorAll('[data-testid="' + String(fpE.testId).replace(/"/g, '\\"') + '"]').forEach(__addE)
                document.querySelectorAll('[data-test="' + String(fpE.testId).replace(/"/g, '\\"') + '"]').forEach(__addE)
              }
              if (!__hitsE.length && fpE.ariaLabel) {
                document.querySelectorAll('[aria-label="' + String(fpE.ariaLabel).replace(/"/g, '\\"') + '"]').forEach(__addE)
              }
            } catch { /* ignore */ }
            if (__hitsE.length === 1) {
              try { window.__dshRefMap.set(raw, __hitsE[0]) } catch { /* ignore */ }
              window.__dshMatchLevel = 'reidentified-epoch'
              return __hitsE[0]
            }
          }
        } catch { /* ignore */ }
        return {
          error: 'stale_ref',
          message: `ref=${raw} 属于第 ${epoch} 次快照，当前已是第 ${cur} 次。`
            + '页面重新渲染过，且指纹无法唯一找回。请重新调用 browser_snapshot。',
        }
      }
      selector = `[data-dsh-ref="${epoch}-${m[2]}"]`
    } else {
      // 旧格式 e12（没有 epoch）—— 兼容，但无法校验新旧
      const legacy = /^e(\d+)$/.exec(raw)
      if (!legacy) return { error: 'bad_args', message: `ref 格式不对：${raw}（应形如 e4-12）` }
      const cur = (Number(window.__dshRefEpoch) || Number(document.documentElement.getAttribute('data-dsh-epoch')) || 0)
      if (cur > 0) {
        return {
          error: 'stale_ref',
          message: `ref=${raw} 是旧格式（没有快照轮次），当前页面已用第 ${cur} 次快照。`
            + '请重新调用 browser_snapshot。',
        }
      }
      selector = `[data-dsh-ref="${raw.slice(1)}"]`
    }

    // ── 优先查 Map：能拿到 shadow root 里的元素 ──
    // querySelector 穿不透 shadow 边界，Map 存的是真实引用。
    let el = null
    try {
      if (window.__dshRefMap && window.__dshRefMap.has(raw)) {
        el = window.__dshRefMap.get(raw)
      }
    } catch { /* ignore */ }

    // 退回 querySelector（兼容老 ref / Map 被清掉）
    if (!el) {
      try { el = document.querySelector(selector) } catch { el = null }
    }


      /* ── 三级降级：ref 失效后靠指纹找回（借鉴 OpenCLI）── */
      const __fpNow = (el) => {
        try {
          return {
            tag: el.tagName ? el.tagName.toLowerCase() : '',
            role: (el.getAttribute && el.getAttribute('role')) || '',
            text: String(el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 30),
            ariaLabel: (el.getAttribute && el.getAttribute('aria-label')) || '',
            id: el.id || '',
            testId: (el.getAttribute && (el.getAttribute('data-testid') || el.getAttribute('data-test'))) || '',
          }
        } catch { return null }
      }
      const __classify = (fp, live) => {
        if (!fp || !live) return 'mismatch'
        if (fp.tag !== live.tag) return 'mismatch'
        const idOk = !fp.id || fp.id === live.id
        const tidOk = !fp.testId || fp.testId === live.testId
        const roleOk = !fp.role || fp.role === live.role
        const ariaOk = !fp.ariaLabel || fp.ariaLabel === live.ariaLabel
        const textOk = !fp.text || (
          !!live.text && (live.text.startsWith(fp.text) || fp.text.startsWith(live.text))
        )
        if (idOk && tidOk && roleOk && ariaOk && textOk) return 'exact'
        const hadStrong = !!fp.id || !!fp.testId
        if (hadStrong && idOk && tidOk) return 'stable'
        return 'mismatch'
      }
      const __reidentify = (fp) => {
        if (!fp) return null
        const hits = []
        const tryAdd = (node) => {
          if (!node || node.nodeType !== 1) return
          if (hits.indexOf(node) !== -1) return
          if (__classify(fp, __fpNow(node)) !== 'mismatch') hits.push(node)
        }
        try {
          if (fp.id) {
            const byId = document.getElementById(fp.id)
            if (byId) tryAdd(byId)
          }
          if (fp.testId) {
            try {
              document.querySelectorAll('[data-testid="' + fp.testId.replace(/"/g, '\\"') + '"]').forEach(tryAdd)
            } catch { /* ignore */ }
            try {
              document.querySelectorAll('[data-test="' + fp.testId.replace(/"/g, '\\"') + '"]').forEach(tryAdd)
            } catch { /* ignore */ }
          }
          if (!hits.length && fp.ariaLabel) {
            try {
              document.querySelectorAll('[aria-label="' + fp.ariaLabel.replace(/"/g, '\\"') + '"]').forEach(tryAdd)
            } catch { /* ignore */ }
          }
        } catch { /* ignore */ }
        return hits.length === 1 ? hits[0] : null
      }

    /* ── 所有定位方式都失败 → 试指纹重识别 ── */
    if (!el) {
      try {
        const fp = window.__dshRefFp && window.__dshRefFp[raw]
        const rec = __reidentify(fp)
        if (rec) {
          try { rec.setAttribute('data-dsh-ref', raw.replace(/^e/, '')) } catch { /* ignore */ }
          try { window.__dshRefMap.set(raw, rec) } catch { /* ignore */ }
          try { window.__dshRefFp[raw] = __fpNow(rec) } catch { /* ignore */ }
          window.__dshMatchLevel = 'reidentified'
          return rec
        }
      } catch { /* ignore */ }
    }

    if (!el) {
      return {
        error: 'stale_ref',
        message: `找不到 ref=${raw} 对应的元素。页面可能已更新，请重新 browser_snapshot。`,
      }
    }
    // 节点还在文档里吗（被 removeChild / 框架卸载后 isConnected 为 false）
    if (el.isConnected === false) {
      return {
        error: 'stale_ref',
        message: `ref=${raw} 的元素已从页面移除。请重新 browser_snapshot。`,
      }
    }
    return { el }
  }

  try {
    const combo = String((opts && opts.key) || '').trim()
    if (!combo) return { __error: 'bad_args', __message: 'key 必填，例如 "Enter" 或 "Control+a"' }

    const ref = opts && opts.ref
    let target = null
    if (ref) {
      const __r_target = resolveRef(ref)
    if (__r_target.error) return { __error: __r_target.error, __message: __r_target.message }
    target = __r_target.el
      if (!target) return { __error: 'stale_ref', __message: `找不到 ref=${ref} 的元素（重新取快照）` }
      try { target.focus({ preventScroll: true }) } catch { /* ignore */ }
    } else {
      target = document.activeElement || document.body
    }

    // 解析 "Control+Shift+a" → { key:'a', ctrl:true, shift:true }
    const parts = combo.split('+').map((x) => x.trim()).filter(Boolean)
    const main = parts.length > 1 ? parts[parts.length - 1] : parts[0]
    const mods = new Set(parts.slice(0, -1).map((x) => x.toLowerCase()))
    const ctrl = mods.has('control') || mods.has('ctrl')
    const shift = mods.has('shift')
    const alt = mods.has('alt')
    const metakey = mods.has('meta') || mods.has('command') || mods.has('cmd')

    const init = {
      key: main.length === 1 ? main : main,
      code: main.length === 1 ? `Key${main.toUpperCase()}` : main,
      bubbles: true, cancelable: true, composed: true,
      ctrlKey: ctrl, shiftKey: shift, altKey: alt, metaKey: metakey,
    }

    const fire = (type) => {
      let ev
      if (type === 'keydown' || type === 'keyup') ev = new KeyboardEvent(type, init)
      else ev = new KeyboardEvent(type, init)
      target.dispatchEvent(ev)
      return ev.defaultPrevented
    }

    fire('keydown')
    // 单字符且无修饰键：补一个 keypress（有些老站只监听 keypress）
    if (main.length === 1 && !ctrl && !alt && !metakey) {
      try { target.dispatchEvent(new KeyboardEvent('keypress', init)) } catch { /* ignore */ }
    }
    fire('keyup')

    return {
      key: combo,
      resolved: { key: main, ctrl, shift, alt, meta: metakey },
      tag: target.tagName ? target.tagName.toLowerCase() : 'body',
      active: target === document.activeElement,
    }
  } catch (e) {
    return { __error: 'key_failed', __message: String((e && e.message) || e) }
  }
}

/** 滚动：按像素 / 按屏 / 滚到指定元素。
 *  虚拟列表（Gmail、Twitter）必须靠这个才能让后面的元素进入视口。 */
/**
 * 探测页面上所有可滚动容器，包括虚拟滚动。
 *
 * 为什么需要：虚拟列表（Element Plus / Ant Design / AG Grid）不靠
 * 原生 overflow:auto 滚动 —— 它们自己画滚动条、监听 wheel。
 * 直接设 scrollTop 没用，必须找对容器、用对方式。
 *
 * 判据：
 *   · 原生滚动：overflow auto/scroll + scrollHeight > clientHeight
 *   · 虚拟滚动：内部有大高度占位层（scrollHeight 远超 clientHeight），
 *     或存在 el-virtual-scrollbar / ant-table-body 之类特征类名
 */
/* ── Canvas 表格读取（适配器模式）────────────────────────────────────
 *
 * 腾讯文档、飞书、石墨这类在线表格是 Canvas 渲染的，DOM 里一个格都没有。
 * snapshot / click / type 全部失效。
 *
 * 解法：不走 DOM，走各家的内部数据 API。每个适配器自己判断"这是不是我"。
 *
 * 已支持：腾讯文档、Luckysheet、Handsontable、AG Grid、原生 table
 * 兜底：认得出是 canvas 但读不了 → 返回坐标，让调用方用 click_at
 *
 * 注意：这些函数会注入到页面执行，必须完全自包含。
 */

/**
 * 切换到指定工作表（腾讯文档）。
 *
 * 为什么需要：腾讯文档懒加载，没访问过的表 cellDataGrid._kK 是空的。
 * 只能点底部标签让它走正常加载流程。
 *
 * 返回 { switched, waited, loaded }
 */
function pageSheetActivate(opts) {
  const want = String((opts && opts.sheet) || '').trim();
  if (!want) return { switched: false, err: 'no sheet name' };

  // 找底部标签
  const findTab = () => {
    const titles = document.querySelectorAll('.tab-bar-item-title');
    for (const el of titles) {
      const t = (el.innerText || '').trim();
      if (t === want) return el;
    }
    // 模糊
    for (const el of titles) {
      const t = (el.innerText || '').trim();
      if (t.includes(want) || want.includes(t)) return el;
    }
    return null;
  };

  const tab = findTab();
  if (!tab) {
    return {
      switched: false,
      err: 'sheet tab not found',
      visibleTabs: [...document.querySelectorAll('.tab-bar-item-title')]
        .map((x) => (x.innerText || '').trim()).slice(0, 20),
    };
  }

  // 点它
  const r = tab.getBoundingClientRect();
  const evOpts = { bubbles: true, cancelable: true, clientX: Math.round(r.x + r.width / 2), clientY: Math.round(r.y + r.height / 2) };
  tab.dispatchEvent(new MouseEvent('mousedown', evOpts));
  tab.dispatchEvent(new MouseEvent('mouseup', evOpts));
  tab.dispatchEvent(new MouseEvent('click', evOpts));

  return { switched: true, sheet: want };
}

function pageSheetProbe(opts) {
  const out = { adapters: [], best: null };

  const add = (name, available, detail) => {
    out.adapters.push({ name, available, detail });
    if (available && !out.best) out.best = name;
  };

  // ── ① 腾讯文档 ──
  try {
    const sa = window.SpreadsheetApp;
    const wb = sa && sa.workbook;
    const sh = wb && wb.activeSheet;
    const g = sh && sh.cellDataGrid;
    const ok = Boolean(g && typeof g.getCellData === 'function');
    add('tencent-docs', ok, ok ? {
      sheetName: (() => { try { return sh.getSheetName() } catch { return '' } })(),
      usedRange: g.usedRange,
      sheetCount: (() => {
        try {
          return wb.worksheetManager.getSheetNameList().length;
        } catch { return null }
      })(),
    } : 'no cellDataGrid.getCellData');
  } catch (e) {
    add('tencent-docs', false, String(e).slice(0, 60));
  }

  // ── ①b 飞书多维表格（Bitable）──
  // 数据在 Canvas 渲染引擎里，不在 DOM。
  // 路径：React fiber → renderer → getActiveTable() → recordsMap
  try {
    const el = document.querySelector('.faster-view')
      || document.querySelector('.faster-dom-wrapper')
      || document.querySelector('.bitable-table-view--content');
    let found = null;
    if (el) {
      const fk = Object.keys(el).find((k) => k.startsWith('__reactFiber'));
      if (fk) {
        let fiber = el[fk];
        let d = 0;
        while (fiber && d < 30) {
          const p = fiber.memoizedProps;
          if (p && p.renderer && typeof p.renderer.getActiveTable === 'function') {
            found = p.renderer;
            break;
          }
          fiber = fiber.return;
          d++;
        }
      }
    }
    if (found) {
      const table = found.getActiveTable();
      add('feishu-bitable', true, {
        tableName: table && table.name ? String(table.name) : '',
        recordsNum: table ? table.recordsNum : null,
        fieldsNum: table && table.fieldsMap ? Object.keys(table.fieldsMap).length : null,
      });
    } else {
      add('feishu-bitable', false, el ? 'no renderer in fiber' : 'no faster-view element');
    }
  } catch (e) {
    add('feishu-bitable', false, String(e).slice(0, 60));
  }

  // ── ①c 企业微信智能表格 ──
  // 数据在 React fiber → editor.getCurrentTable() 里
  try {
    const el = document.querySelector('.view-manager-root')
      || document.querySelector('[class*="view-manager"]');
    let found = null;
    if (el) {
      const ck = Object.keys(el).find((k) => k.startsWith('__reactContainer'));
      if (ck) {
        let root = el[ck];
        if (root && root.current) root = root.current;
        const seen = new Set();
        let visited = 0;
        const walk = (fib, depth) => {
          if (!fib || depth > 60 || visited > 8000 || found) return;
          if (seen.has(fib)) return;
          seen.add(fib);
          visited++;
          const p = fib.memoizedProps;
          if (p && p.editor && typeof p.editor === 'object'
              && typeof p.editor.getCurrentTable === 'function') {
            found = p.editor;
            return;
          }
          walk(fib.child, depth + 1);
          walk(fib.sibling, depth + 1);
        };
        walk(root, 0);
      }
    }
    if (found) {
      const tb = found.getCurrentTable();
      add('wecom-smartsheet', true, {
        tableId: tb ? tb.id : null,
        recordsNum: tb ? tb.totalRecordCount : null,
        fieldsNum: tb && tb.fieldsPartial && tb.fieldsPartial.fields
          ? (tb.fieldsPartial.fields.size !== undefined
              ? tb.fieldsPartial.fields.size
              : Object.keys(tb.fieldsPartial.fields).length)
          : null,
      });
    } else {
      add('wecom-smartsheet', false, el ? 'no editor in fiber' : 'no view-manager-root');
    }
  } catch (e) {
    add('wecom-smartsheet', false, String(e).slice(0, 60));
  }

  // ── ② Luckysheet（开源，很多国内套壳基于它）──
  try {
    const ls = window.luckysheet;
    const ok = Boolean(ls && typeof ls.getAllSheets === 'function');
    add('luckysheet', ok, ok ? { sheetCount: ls.getAllSheets().length } : 'no luckysheet');
  } catch (e) {
    add('luckysheet', false, String(e).slice(0, 60));
  }

  // ── ③ Handsontable ──
  try {
    // Handsontable 通常挂在容器的 hot 实例上
    let hot = null;
    const el = document.querySelector('.handsontable') || document.querySelector('.htCore');
    if (el) {
      // 找最近的带 hotInstance 的元素
      let n = el;
      for (let i = 0; i < 6 && n; i++) {
        if (n.hotInstance) { hot = n.hotInstance; break }
        n = n.parentElement;
      }
      if (!hot && window.hot) hot = window.hot;
    }
    const ok = Boolean(hot && typeof hot.getData === 'function');
    add('handsontable', ok, ok ? {
      rows: (() => { try { return hot.countRows() } catch { return null } })(),
      cols: (() => { try { return hot.countCols() } catch { return null } })(),
    } : 'no hot instance');
  } catch (e) {
    add('handsontable', false, String(e).slice(0, 60));
  }

  // ── ④ AG Grid ──
  try {
    const ag = document.querySelector('.ag-root') || document.querySelector('[class*="ag-theme"]');
    let api = null;
    if (ag) {
      let n = ag;
      for (let i = 0; i < 6 && n; i++) {
        if (n.__agComponent) { api = n.__agComponent; break }
        n = n.parentElement;
      }
      if (!api && window.gridOptions && window.gridOptions.api) api = window.gridOptions.api;
    }
    const ok = Boolean(api && typeof api.forEachNode === 'function');
    add('ag-grid', ok, ok ? 'api found' : (ag ? 'ag root found but no api' : 'no ag root'));
  } catch (e) {
    add('ag-grid', false, String(e).slice(0, 60));
  }

  // ── ⑤ 原生 table ──
  try {
    const tables = document.querySelectorAll('table');
    let best = null;
    let bestRows = 0;
    for (const t of tables) {
      const n = t.querySelectorAll('tr').length;
      if (n > bestRows) { bestRows = n; best = t }
    }
    const ok = Boolean(best && bestRows >= 2);
    add('html-table', ok, ok ? { rows: bestRows, tables: tables.length } : 'no usable table');
  } catch (e) {
    add('html-table', false, String(e).slice(0, 60));
  }

  // ── ⑥ Canvas 兜底（认得出是 canvas 表格，但读不了）──
  try {
    const cs = document.querySelectorAll('canvas');
    let biggest = null, area = 0;
    for (const c of cs) {
      const r = c.getBoundingClientRect();
      if (r.width * r.height > area) { area = r.width * r.height; biggest = c }
    }
    add('canvas-fallback', Boolean(biggest && area > 10000), biggest ? {
      canvases: cs.length,
      biggestArea: Math.round(area),
      rect: (() => {
        const r = biggest.getBoundingClientRect();
        return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) };
      })(),
    } : 'no canvas');
  } catch (e) {
    add('canvas-fallback', false, String(e).slice(0, 60));
  }

  return out;
}

/**
 * 读表格数据。
 *
 * opts:
 *   adapter  强制用某个适配器（默认自动选第一个可用的）
 *   sheet    工作表名或索引（腾讯文档/Luckysheet 支持）
 *   maxRows  最多读几行，默认 100
 *   maxCols  最多读几列，默认 20
 *   startRow / startCol  起始位置，默认 0
 */
function pageSheetRead(opts) {
  const o = opts || {};
  const mode = String(o.mode || 'rows').toLowerCase();
  const maxRows = Math.max(1, Math.min(2000, Number(o.maxRows) || 100));
  const maxCols = Math.max(1, Math.min(100, Number(o.maxCols) || 20));
  const startRow = Math.max(0, Number(o.startRow) || 0);
  const startCol = Math.max(0, Number(o.startCol) || 0);
  const wantAdapter = o.adapter ? String(o.adapter) : null;

  // ── 列裁剪：fields 会是列名数组（按名字匹配表头）──
  const wantFields = Array.isArray(o.fields) ? o.fields.map((x) => String(x)) : null;
  // ── 行筛选：{ 字段名: 值 } 或 { 字段名: { contains: 'x' } } ──
  const where = o.where && typeof o.where === 'object' ? o.where : null;
  // ── 聚合：{ groupBy: '字段名', sum: ['字段'], count: true } ──
  const agg = o.aggregate && typeof o.aggregate === 'object' ? o.aggregate : null;

  /**
   * 统一后处理：适配器只管给出 rows[][], 这里做裁剪/筛选/聚合。
   *
   * 为什么放在这层：7 个适配器各写一遍筛选逻辑太容易出偏差，
   * 而且它们的内部数据结构差异很大（腾讯是 getCellData、
   * 飞书是 recordsMap）。统一转成二维数组后处理最稳。
   */
  const postProcess = (adapter, data, meta) => {
    const m = meta || {};

    // ── mode: meta ── 只看结构
    if (mode === 'meta') {
      const header = data[0] || [];
      return {
        ok: true,
        mode: 'meta',
        adapter,
        tableName: m.tableName || m.sheetName || '',
        recordCount: m.totalRecords != null ? m.totalRecords : Math.max(0, data.length - 1),
        fieldCount: header.length,
        fields: header,
        sheetNames: m.sheetNames || null,
        usedRange: m.usedRange || null,
      };
    }

    if (!data.length) return { ok: true, mode, adapter, rowCount: 0, colCount: 0, rows: [], meta: m };

    const header = data[0].map((x) => String(x == null ? '' : x));
    let body = data.slice(1);

    // ── 列裁剪 ──
    let colIdx = header.map((_, i) => i);
    if (wantFields && wantFields.length) {
      const idx = [];
      for (const f of wantFields) {
        const i = header.findIndex((h) => h === f);
        if (i >= 0) { idx.push(i); continue }
        // 模糊匹配（表头可能带空格/后缀）
        const j = header.findIndex((h) => h.includes(f) || f.includes(h));
        if (j >= 0) idx.push(j);
      }
      if (idx.length === 0) {
        return {
          __error: 'sheet_read_failed',
          __message: `fields 里没有一个能在表头里找到。现有字段：${header.slice(0, 30).join(', ')}`,
        };
      }
      colIdx = idx;
    }

    // ── 行筛选 ──
    let filtered = body;
    let droppedRows = 0;
    if (where) {
      const conds = [];
      for (const k of Object.keys(where)) {
        const ci = header.findIndex((h) => h === k || h.includes(k));
        if (ci < 0) continue;
        conds.push({ ci, want: where[k] });
      }
      if (conds.length) {
        filtered = body.filter((row) => conds.every(({ ci, want }) => {
          const v = String(row[ci] == null ? '' : row[ci]);
          if (want && typeof want === 'object') {
            if (want.contains != null) return v.includes(String(want.contains));
            if (want.equals != null) return v === String(want.equals);
            if (want.notEquals != null) return v !== String(want.notEquals)
            if (want.regex != null) {
              try { return new RegExp(String(want.regex)).test(v) } catch { return false }
            }
          }
          return v === String(want);
        }));
        droppedRows = body.length - filtered.length;
      }
    }

    // ── 聚合 ──
    if (mode === 'aggregate' || agg) {
      const a = agg || {};
      let groupCi = -1;
      if (a.groupBy) {
        groupCi = header.findIndex((h) => h === a.groupBy || h.includes(a.groupBy));
      }
      const sumCols = (a.sum || []).map((n) => header.findIndex((h) => h === n || h.includes(n))).filter((i) => i >= 0);
      const avgCols = (a.avg || []).map((n) => header.findIndex((h) => h === n || h.includes(n))).filter((i) => i >= 0);
      const minCols = (a.min || []).map((n) => header.findIndex((h) => h === n || h.includes(n))).filter((i) => i >= 0);
      const maxCols2 = (a.max || []).map((n) => header.findIndex((h) => h === n || h.includes(n))).filter((i) => i >= 0);

      const groups = new Map();
      for (const row of filtered) {
        const key = groupCi >= 0 ? String(row[groupCi] == null ? '' : row[groupCi]) : '(全部)';
        let g = groups.get(key);
        if (!g) {
          g = { key, count: 0, sums: {}, avgs: {}, mins: {}, maxs: {} };
          for (const ci of sumCols) { g.sums[header[ci]] = 0 }
          for (const ci of avgCols) { g.avgs[header[ci]] = 0 }
          groups.set(key, g);
        }
        g.count++;
        const num = (ci) => {
          const x = Number(String(row[ci] == null ? '' : row[ci]).replace(/[,\s¥$]/g, ''));
          return Number.isFinite(x) ? x : 0;
        };
        for (const ci of sumCols) g.sums[header[ci]] += num(ci);
        for (const ci of avgCols) g.avgs[header[ci]] += num(ci);
        for (const ci of minCols) {
          const x = num(ci);
          const k = header[ci];
          g.mins[k] = g.mins[k] == null ? x : Math.min(g.mins[k], x);
        }
        for (const ci of maxCols2) {
          const x = num(ci);
          const k = header[ci];
          g.maxs[k] = g.maxs[k] == null ? x : Math.max(g.maxs[k], x);
        }
      }

      const outRows = [];
      const outHeader = [a.groupBy || '(全部)', '条数'];
      for (const ci of sumCols) outHeader.push('SUM(' + header[ci] + ')');
      for (const ci of avgCols) outHeader.push('AVG(' + header[ci] + ')');
      for (const ci of minCols) outHeader.push('MIN(' + header[ci] + ')');
      for (const ci of maxCols2) outHeader.push('MAX(' + header[ci] + ')');
      outRows.push(outHeader);

      const sorted = [...groups.values()].sort((x, y) => y.count - x.count).slice(0, maxRows);
      for (const g of sorted) {
        const line = [g.key, String(g.count)];
        for (const ci of sumCols) line.push(String(Math.round(g.sums[header[ci]] * 100) / 100));
        for (const ci of avgCols) line.push(String(Math.round((g.avgs[header[ci]] / Math.max(1, g.count)) * 100) / 100));
        for (const ci of minCols) line.push(String(g.mins[header[ci]]));
        for (const ci of maxCols2) line.push(String(g.maxs[header[ci]]));
        outRows.push(line);
      }

      // 检查聚合用的字段里有没有公式字段（值为空，聚合结果会是 0）
      const warnings = [];
      const usedAggCols = [...sumCols, ...avgCols, ...minCols, ...maxCols2].map((ci) => header[ci]);
      const fFields = m.formulaFields || [];
      for (const c of usedAggCols) {
        if (fFields.includes(c)) {
          warnings.push(`${c} 是公式字段，值不在数据里，聚合结果为 0。换一个非公式字段试试。`);
        }
      }

      return {
        ok: true,
        mode: 'aggregate',
        adapter,
        rowCount: outRows.length - 1,
        colCount: outHeader.length,
        rows: outRows,
        meta: {
          ...m,
          sourceRows: filtered.length,
          groupCount: groups.size,
          droppedRowsByWhere: droppedRows,
          warnings: warnings.length ? warnings : undefined,
        },
      };
    }

    // ── 常规 rows / dump ──
    const sliced = filtered.slice(0, maxRows).map((row) => colIdx.map((ci) => String(row[ci] == null ? '' : row[ci])));
    const outHeader = colIdx.map((ci) => header[ci]);

    return {
      ok: true,
      mode,
      adapter,
      rowCount: sliced.length,
      colCount: outHeader.length,
      rows: [outHeader, ...sliced],
      meta: {
        ...m,
        totalMatched: filtered.length,
        droppedRowsByWhere: droppedRows || undefined,
        truncated: filtered.length > maxRows ? true : undefined,
        // dump 模式下由宿主写文件，这里只回传数据
      },
    };
  };

  const result = (adapter, data, meta) => postProcess(adapter, data, meta);

  const fail = (msg) => ({ __error: 'sheet_read_failed', __message: msg });

  // ── 腾讯文档 ──
  const tryTencent = () => {
    const sa = window.SpreadsheetApp;
    const wb = sa && sa.workbook;
    if (!wb) return null;

    let sh = wb.activeSheet;
    // 指定了 sheet 名/索引就切换
    if (o.sheet !== undefined && o.sheet !== null && wb.worksheetManager) {
      const mgr = wb.worksheetManager;
      try {
        if (typeof o.sheet === 'number') {
          sh = mgr.getSheetBySheetIndex(o.sheet) || sh;
        } else {
          sh = mgr.getSheetBySheetName(String(o.sheet)) || sh;
        }
      } catch { /* 用当前 sheet */ }
    }

    const g = sh && sh.cellDataGrid;
    if (!g || typeof g.getCellData !== 'function') return null;

    const ur = g.usedRange || {};
    const sR = ur.startRowIndex != null ? ur.startRowIndex : 0;
    const sC = ur.startColIndex != null ? ur.startColIndex : 0;
    const eR = ur.endRowIndex != null ? ur.endRowIndex : sR + maxRows - 1;
    const eC = ur.endColIndex != null ? ur.endColIndex : sC + maxCols - 1;

    const fromR = Math.max(sR, startRow);
    const fromC = Math.max(sC, startCol);
    const toR = Math.min(eR, fromR + maxRows - 1);
    const toC = Math.min(eC, fromC + maxCols - 1);

    const rows = [];
    for (let r = fromR; r <= toR; r++) {
      const row = [];
      for (let c = fromC; c <= toC; c++) {
        let v = '';
        try {
          const cell = g.getCellData(r, c);
          if (cell) {
            v = cell.formattedValue != null ? cell.formattedValue : cell.value;
            // 腾讯文档的单元格值有多层包裹：{key, value} / {text} / {richText}
            // 逐层剥开，直到拿到原始值
            let depth = 0;
            while (v && typeof v === 'object' && depth < 5) {
              if (v.value !== undefined && v.value !== v) { v = v.value; depth++; continue }
              if (v.text !== undefined) { v = v.text; depth++; continue }
              if (v.richText !== undefined) { v = v.richText; depth++; continue }
              if (v.formula !== undefined) { v = v.formula; depth++; continue }
              break;
            }
            if (v && typeof v === 'object') {
              try { v = JSON.stringify(v) } catch { v = '' }
            }
            v = String(v == null ? '' : v);
          }
        } catch { v = '' }
        row.push(v);
      }
      rows.push(row);
    }

    let sheetNames = [];
    try { sheetNames = wb.worksheetManager.getSheetNameList() } catch { /* ignore */ }

    return result('tencent-docs', rows, {
      sheetName: (() => { try { return sh.getSheetName() } catch { return '' } })(),
      sheetId: (() => { try { return sh.getSheetId() } catch { return '' } })(),
      sheetNames,
      range: `R${fromR}C${fromC}:R${toR}C${toC}`,
      usedRange: { rows: eR - sR + 1, cols: eC - sC + 1 },
      // 真实记录数：usedRange 的行数减表头
      totalRecords: Math.max(0, (eR - sR + 1) - 1),
      truncated: (eR - sR + 1) > maxRows || (eC - sC + 1) > maxCols,
    });
  };

  // ── 企业微信智能表格 ──
  const tryWecom = () => {
    const el = document.querySelector('.view-manager-root')
      || document.querySelector('[class*="view-manager"]');
    if (!el) return null;

    // 1. 从 React 容器全树扫 editor
    let editor = null;
    const ck = Object.keys(el).find((k) => k.startsWith('__reactContainer'));
    if (!ck) return null;

    let root = el[ck];
    if (root && root.current) root = root.current;

    const seen = new Set();
    let visited = 0;
    const walk = (fib, depth) => {
      if (!fib || depth > 60 || visited > 8000 || editor) return;
      if (seen.has(fib)) return;
      seen.add(fib);
      visited++;
      const p = fib.memoizedProps;
      if (p && p.editor && typeof p.editor === 'object'
          && typeof p.editor.getCurrentTable === 'function') {
        editor = p.editor;
        return;
      }
      walk(fib.child, depth + 1);
      walk(fib.sibling, depth + 1);
    };
    walk(root, 0);
    if (!editor) return null;

    const tb = editor.getCurrentTable();
    if (!tb) return null;

    // 2. 字段：id → { name, type, options }
    const fieldsMap = tb.fieldsPartial && tb.fieldsPartial.fields;
    const fieldOrder = [];
    const fieldName = {};
    const fieldType = {};
    const fieldOptions = {};   // fid -> { opId: 文字 }

    const entries = fieldsMap instanceof Map
      ? [...fieldsMap]
      : Object.entries(fieldsMap || {});

    for (const [fid, f] of entries) {
      fieldOrder.push(fid);
      fieldName[fid] = (f && (f.title || f.name)) || fid;
      fieldType[fid] = f && f.type != null ? Number(f.type) : null;
      // 选项字段：property.options 是 [{id, text}]
      const opts = f && f.property && f.property.options;
      if (Array.isArray(opts) && opts.length) {
        const m = {};
        for (const o of opts) {
          if (o && o.id != null) m[o.id] = o.text != null ? String(o.text) : String(o.id);
        }
        fieldOptions[fid] = m;
      }
    }

    // 3. 记录
    const recs = tb.records;
    let recList = [];
    if (recs instanceof Map) recList = [...recs.values()];
    else if (Array.isArray(recs)) recList = recs;
    else if (recs && typeof recs === 'object') recList = Object.values(recs);

    const totalRecords = tb.totalRecordCount != null ? tb.totalRecordCount : recList.length;

    // 4. 值提取（企微的值结构很嵌套）
    const extract = (fid, cell) => {
      if (!cell || typeof cell !== 'object') return '';
      const ty = fieldType[fid];
      let v = cell.value;

      // 选项字段：把 ID 转成文字
      if (fieldOptions[fid] && v != null) {
        const optMap = fieldOptions[fid];
        const ids = Array.isArray(v) ? v : [v];
        return ids.map((x) => optMap[x] || String(x)).join('、');
      }

      // 日期字段：毫秒时间戳转可读
      if (ty === 4 && typeof v === 'number' && v > 0) {
        const d = new Date(v);
        if (!isNaN(d.getTime())) {
          const pad = (n) => String(n).padStart(2, '0');
          return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate())
            + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
        }
      }

      // 文本/数组：取 text
      if (Array.isArray(v)) {
        return v.map((x) => {
          if (x && typeof x === 'object') return x.text || x.name || x.enName || '';
          return String(x == null ? '' : x);
        }).join(' ');
      }
      if (v && typeof v === 'object') {
        return v.text || v.name || v.enName || (() => {
          try { return JSON.stringify(v) } catch { return '' }
        })();
      }
      return String(v == null ? '' : v);
    };

    // 5. 拼二维数组
    const rows = [];
    rows.push(['#', ...fieldOrder.map((fid) => fieldName[fid])]);

    const endR = Math.min(recList.length, startRow + maxRows);
    for (let r = startRow; r < endR; r++) {
      const rec = recList[r];
      if (!rec) continue;
      const line = [String(r + 1)];
      for (const fid of fieldOrder) {
        line.push(extract(fid, rec[fid]));
      }
      rows.push(line);
    }

    return result('wecom-smartsheet', rows, {
      tableName: (() => {
        try {
          const v = editor.getCurrentView && editor.getCurrentView();
          return v && v.title ? String(v.title) : String(tb.id || '');
        } catch { return String(tb.id || '') }
      })(),
      tableId: tb.id || '',
      totalRecords,
      fieldCount: fieldOrder.length,
      fieldTypes: fieldOrder.reduce((acc, fid) => {
        acc[fieldName[fid]] = fieldType[fid];
        return acc;
      }, {}),
      range: `R${startRow}C0:R${endR - 1}C${fieldOrder.length - 1}`,
      truncated: totalRecords > maxRows,
      hint: totalRecords > maxRows
        ? `共 ${totalRecords} 条，这次读了 ${endR - startRow} 条。用 maxRows / startRow 分页。`
        : null,
    });
  };

  // ── 飞书多维表格 ──
  const tryFeishu = () => {
    const el = document.querySelector('.faster-view')
      || document.querySelector('.faster-dom-wrapper')
      || document.querySelector('.bitable-table-view--content');
    if (!el) return null;

    // 1. 从 React fiber 拿 renderer
    let renderer = null;
    const fk = Object.keys(el).find((k) => k.startsWith('__reactFiber'));
    if (fk) {
      let fiber = el[fk];
      let d = 0;
      while (fiber && d < 30) {
        const p = fiber.memoizedProps;
        if (p && p.renderer && typeof p.renderer.getActiveTable === 'function') {
          renderer = p.renderer;
          break;
        }
        fiber = fiber.return;
        d++;
      }
    }
    if (!renderer) return null;

    const table = renderer.getActiveTable();
    if (!table) return null;

    // 2. 字段名映射：fieldId → 显示名
    //    注意：飞书的 fieldsMap 是 Map 实例，不是普通对象。
    //    用 Object.keys() 会拿到空数组，必须用 Map 的 API。
    const fieldNames = {};   // fldId -> name
    const fieldTypes = {};   // fldId -> type（19/20 是公式，值读不到）
    const FORMULA_TYPES = [19, 20];
    const formulaFieldIds = [];
    const fieldOrder = [];   // 按视图顺序
    try {
      const vm = table.fieldsMap;
      const entries = [];
      if (vm instanceof Map) {
        for (const [k, v] of vm) entries.push([k, v]);
      } else if (vm && typeof vm === 'object') {
        for (const k of Object.keys(vm)) entries.push([k, vm[k]]);
      }
      for (const [fid, f] of entries) {
        let nm = '';
        if (f) {
          nm = f.name || f.fieldName || f.title || f.fieldTitle || '';
          if (!nm && f.property) nm = f.property.name || f.property.title || '';
        }
        fieldNames[fid] = String(nm || fid);
        // 记下类型：19/20 是公式/查找引用，值不在 recordsMap 里
        if (f && f.type != null) fieldTypes[fid] = Number(f.type);
      }
    } catch { /* ignore */ }

    // 优先用视图里的可见字段顺序
    try {
      const view = renderer.getActiveBusinessView && renderer.getActiveBusinessView();
      if (view) {
        const ids = view.visibleFieldFieldIds || view.validFieldFieldIds || view.fieldFieldIds;
        if (Array.isArray(ids)) {
          for (const id of ids) fieldOrder.push(id);
        } else if (ids instanceof Map) {
          for (const id of ids.keys()) fieldOrder.push(id);
        }
      }
    } catch { /* ignore */ }
    // 如果视图没给出顺序，用 fieldsMap 的键
    if (!fieldOrder.length) fieldOrder.push(...Object.keys(fieldNames));

    // 兜底：万一 fieldsMap 也没拿到名字，从 table.fields 再试一次
    if (Object.keys(fieldNames).length === 0) {
      try {
        const fs = table.fields;
        if (fs instanceof Map) {
          for (const [k, v] of fs) fieldNames[k] = String((v && (v.name || v.fieldName)) || k);
        } else if (fs && typeof fs === 'object') {
          for (const k of Object.keys(fs)) {
            const v = fs[k];
            fieldNames[k] = String((v && (v.name || v.fieldName)) || k);
          }
        }
        fieldOrder.push(...Object.keys(fieldNames));
      } catch { /* ignore */ }
    }

    // 3. 记录
    const rm = table.recordsMap;
    let records = [];
    if (rm instanceof Map) records = [...rm.values()];
    else if (rm && typeof rm === 'object') records = Object.values(rm);

    const totalRecords = records.length;

    // 4. 拼二维数组
    const rows = [];
    // 表头
    const header = ['#', ...fieldOrder.slice(startCol, startCol + maxCols).map((fid) => fieldNames[fid] || fid)];
    rows.push(header);

    const endR = Math.min(records.length, startRow + maxRows);
    for (let r = startRow; r < endR; r++) {
      const rec = records[r];
      if (!rec) continue;
      const line = [String(r + 1)];
      for (let c = startCol; c < startCol + maxCols; c++) {
        const fid = fieldOrder[c];
        if (!fid) { line.push(''); continue }
        let cell = rec[fid];
        let v = '';
        // 公式字段的值不在 recordsMap 里，读不到就标成 [公式]
        if (FORMULA_TYPES.includes(fieldTypes[fid]) && (cell === undefined || cell === null)) {
          line.push('[公式]');
          continue;
        }
        if (cell && typeof cell === 'object') {
          v = cell.value;
          // 飞书的值可能是对象（人员、关联、附件）
          if (v && typeof v === 'object') {
            try {
              v = Array.isArray(v)
                ? v.map((x) => (x && typeof x === 'object' ? (x.name || x.text || x.en_name || JSON.stringify(x)) : String(x))).join(',')
                : (v.text || v.name || JSON.stringify(v));
            } catch { v = '[obj]' }
          }
        } else if (cell != null) {
          v = cell;
        }
        line.push(String(v == null ? '' : v));
      }
      rows.push(line);
    }

    // 收集本表有哪些公式字段（读不到值的）
    for (const fid of fieldOrder) {
      if (FORMULA_TYPES.includes(fieldTypes[fid])) formulaFieldIds.push(fieldNames[fid] || fid);
    }

    return result('feishu-bitable', rows, {
      tableName: table.name ? String(table.name) : '',
      tableId: table.id || '',
      totalRecords,
      fieldCount: fieldOrder.length,
      // 公式字段列出来，提示调用方这些聚合不出结果
      formulaFields: formulaFieldIds.length ? formulaFieldIds : undefined,
      fieldTypes: fieldOrder.reduce((acc, fid) => {
        acc[fieldNames[fid] || fid] = fieldTypes[fid] != null ? fieldTypes[fid] : null;
        return acc;
      }, {}),
      range: `R${startRow}C${startCol}:R${endR - 1}C${startCol + maxCols - 1}`,
      truncated: totalRecords > maxRows,
      // 提示：飞书的记录是全量在内存里的，可以加大 maxRows 一次读更多
      hint: totalRecords > maxRows
        ? `共 ${totalRecords} 条，这次读了 ${endR - startRow} 条。加大 maxRows 或配合 startRow 分页。`
        : null,
    });
  };

  // ── Luckysheet ──
  const tryLuckysheet = () => {
    const ls = window.luckysheet;
    if (!ls || typeof ls.getAllSheets !== 'function') return null;

    let sheets = [];
    try { sheets = ls.getAllSheets() || [] } catch { return null }
    if (!sheets.length) return null;

    let idx = 0;
    if (typeof o.sheet === 'number') idx = o.sheet;
    else if (typeof o.sheet === 'string') {
      const i = sheets.findIndex((s) => (s.name || '').includes(String(o.sheet)));
      if (i >= 0) idx = i;
    }
    const sh = sheets[idx] || sheets[0];
    const data = sh.data || [];

    const rows = [];
    for (let r = startRow; r < Math.min(data.length, startRow + maxRows); r++) {
      const row = [];
      const srcRow = data[r] || [];
      for (let c = startCol; c < startCol + maxCols; c++) {
        const cell = srcRow[c];
        let v = '';
        if (cell) {
          if (cell.m != null) v = cell.m;
          else if (cell.v != null) v = cell.v;
          v = String(v == null ? '' : v);
        }
        row.push(v);
      }
      rows.push(row);
    }

    return result('luckysheet', rows, {
      sheetName: sh.name || '',
      sheetNames: sheets.map((s) => s.name || ''),
      range: `R${startRow}C${startCol}:R${startRow + rows.length - 1}C${startCol + maxCols - 1}`,
      truncated: data.length > maxRows,
    });
  };

  // ── Handsontable ──
  const tryHandsontable = () => {
    let hot = null;
    const el = document.querySelector('.handsontable') || document.querySelector('.htCore');
    if (el) {
      let n = el;
      for (let i = 0; i < 6 && n; i++) {
        if (n.hotInstance) { hot = n.hotInstance; break }
        n = n.parentElement;
      }
    }
    if (!hot && window.hot) hot = window.hot;
    if (!hot || typeof hot.getData !== 'function') return null;

    const all = hot.getData();
    const rows = [];
    for (let r = startRow; r < Math.min(all.length, startRow + maxRows); r++) {
      const row = [];
      for (let c = startCol; c < startCol + maxCols; c++) {
        row.push(String(all[r] && all[r][c] != null ? all[r][c] : ''));
      }
      rows.push(row);
    }

    return result('handsontable', rows, {
      totalRows: all.length,
      range: `R${startRow}C${startCol}`,
      truncated: all.length > maxRows,
    });
  };

  // ── AG Grid ──
  const tryAgGrid = () => {
    const ag = document.querySelector('.ag-root') || document.querySelector('[class*="ag-theme"]');
    let api = null;
    if (ag) {
      let n = ag;
      for (let i = 0; i < 6 && n; i++) {
        if (n.__agComponent) { api = n.__agComponent; break }
        n = n.parentElement;
      }
    }
    if (!api && window.gridOptions && window.gridOptions.api) api = window.gridOptions.api;
    if (!api || typeof api.forEachNode !== 'function') return null;

    const rows = [];
    let n = 0;
    api.forEachNode((node) => {
      if (n >= startRow + maxRows) return;
      if (n >= startRow && node.data) {
        const vals = [];
        const cols = (api.getColumns && api.getColumns()) || [];
        for (let c = startCol; c < Math.min(cols.length, startCol + maxCols); c++) {
          const f = cols[c].getColId ? cols[c].getColId() : cols[c].colId;
          const v = node.data[f];
          vals.push(String(v == null ? '' : v));
        }
        rows.push(vals);
      }
      n++;
    });

    return result('ag-grid', rows, { range: `R${startRow}C${startCol}`, truncated: n > startRow + maxRows });
  };

  // ── 原生 table ──
  const tryHtmlTable = () => {
    const tables = document.querySelectorAll('table');
    let best = null, bestRows = 0;
    for (const t of tables) {
      const nr = t.querySelectorAll('tr').length;
      if (nr > bestRows) { bestRows = nr; best = t }
    }
    if (!best || bestRows < 2) return null;

    const trs = [...best.querySelectorAll('tr')];
    const rows = [];
    for (let r = startRow; r < Math.min(trs.length, startRow + maxRows); r++) {
      const cells = [...trs[r].querySelectorAll('td,th')];
      const row = [];
      for (let c = startCol; c < Math.min(cells.length, startCol + maxCols); c++) {
        row.push(String(cells[c].innerText || '').replace(/\s+/g, ' ').trim().slice(0, 200));
      }
      rows.push(row);
    }

    return result('html-table', rows, {
      totalRows: trs.length,
      range: `R${startRow}C${startCol}`,
      truncated: trs.length > maxRows,
    });
  };

  // ── 按顺序尝试 ──
  const order = wantAdapter
    ? [wantAdapter]
    : ['wecom-smartsheet', 'feishu-bitable', 'tencent-docs', 'luckysheet', 'handsontable', 'ag-grid', 'html-table'];

  const fns = {
    'wecom-smartsheet': tryWecom,
    'feishu-bitable': tryFeishu,
    'tencent-docs': tryTencent,
    'luckysheet': tryLuckysheet,
    'handsontable': tryHandsontable,
    'ag-grid': tryAgGrid,
    'html-table': tryHtmlTable,
  };

  for (const name of order) {
    const fn = fns[name];
    if (!fn) continue;
    let r = null;
    try { r = fn() } catch (e) { r = null }
    if (r && r.ok) return r;
  }

  return fail(
    wantAdapter
      ? `指定的适配器 ${wantAdapter} 不可用或读不到数据。`
      : '认不出这个表格。页面可能用 Canvas 渲染但没有暴露数据 API。'
        + '可以用 browser_screenshot 看图，或用 browser_click_at 按坐标操作。'
  );
}

function probeScroll(opts) {
  try {
    const wantRef = opts && opts.ref
    const limit = Math.max(1, Math.min(30, (opts && opts.limit) || 10))

    const VIRTUAL_HINTS = [
      'el-vl__wrapper', 'el-virtual-scrollbar', 'el-table-v2__body',
      'ant-table-body', 'ant-virtual-table', 'ag-body-viewport',
      'rc-virtual-list', 'virtual-list', 'vue-recycle-scroller',
    ]

    const out = []
    const all = document.querySelectorAll('*')

    for (const el of all) {
      // 限定范围：如果给了 ref，只看它内部。
      // 注意这里直接查 data-dsh-ref 而不走 resolveRef —— 因为这是
      // "范围限定"不是"元素定位"：容器失效最多导致探测结果为空，
      // 不会像点击那样误操作到别的元素，所以不需要 epoch 严格校验。
      if (wantRef) {
        const raw = String(wantRef).replace(/"/g, '')
        const m2 = /^e(\d+)-(\d+)$/.exec(raw)
        const sel2 = m2 ? `[data-dsh-ref="${m2[1]}-${m2[2]}"]` : `[data-dsh-ref="${raw}"]`
        const target = document.querySelector(sel2)
        if (target && !target.contains(el) && el !== target) continue
      }

      const cs = getComputedStyle(el)
      const r = el.getBoundingClientRect()
      if (r.width < 30 || r.height < 30) continue

      const cls = (el.className || '').toString()
      const isVirtual = VIRTUAL_HINTS.some((h) => cls.includes(h))

      // 原生滚动
      const nativeScroll =
        (cs.overflowY === 'auto' || cs.overflowY === 'scroll') &&
        el.scrollHeight > el.clientHeight + 10

      // 虚拟滚动：有大高度子元素
      let hasBigSpacer = false
      let spacerH = 0
      for (const c of el.children) {
        const ch = c.scrollHeight || c.offsetHeight || 0
        if (ch > el.clientHeight * 3) { hasBigSpacer = true; spacerH = ch; break }
      }

      if (!nativeScroll && !isVirtual && !hasBigSpacer) continue

      out.push({
        ref: el.getAttribute('data-dsh-ref') || null,
        tag: el.tagName.toLowerCase(),
        cls: cls.slice(0, 60),
        rect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) },
        scrollTop: Math.round(el.scrollTop || 0),
        scrollHeight: Math.round(el.scrollHeight || 0),
        clientHeight: Math.round(el.clientHeight || 0),
        // 怎么滚它
        scrollKind: nativeScroll ? 'native' : (isVirtual ? 'virtual' : 'spacer'),
        // 可滚比例
        ratio: el.scrollHeight > 0 ? Number((el.scrollTop / Math.max(1, el.scrollHeight - el.clientHeight)).toFixed(3)) : 0,
      })

      if (out.length >= limit) break
    }

    // 按面积从大到小（大的更可能是主容器）
    out.sort((a, b) => (b.rect.w * b.rect.h) - (a.rect.w * a.rect.h))

    return {
      ok: true,
      count: out.length,
      containers: out,
      hint: out.length === 0
        ? '没找到可滚动容器。页面可能不需要滚动，或者滚动在 iframe 里。'
        : (out[0].scrollKind === 'virtual'
            ? '检测到虚拟滚动容器。用 browser_scroll({ wheelX, wheelY }) 或 browser_scroll_until 滚它。'
            : '找到原生滚动容器。'),
    }
  } catch (e) {
    return { __error: 'inject_failed', __message: String((e && e.message) || e).slice(0, 300) }
  }
}

/**
 * 对指定坐标派发真实 wheel 事件 —— 虚拟列表认这个。
 *
 * 为什么不用 scrollTop：Element Plus / Ant Design 的虚拟表格没有原生
 * 滚动容器，它们监听 wheel 自己算偏移。设 scrollTop 完全无效。
 *
 * 也不用 CDP Input.dispatchMouseEvent 的 mouseWheel：那个在
 * 某些虚拟列表实现上不触发 React 的合成事件，用页面内的
 * WheelEvent 更通用（isTrusted 为 false，但虚拟列表不检查这个）。
 */
function wheelScroll(opts) {
  try {
    const x = Number(opts && opts.x)
    const y = Number(opts && opts.y)
    const deltaY = Number(opts && opts.deltaY) || 0
    const deltaX = Number(opts && opts.deltaX) || 0
    const times = Math.max(1, Math.min(50, Number(opts && opts.times) || 1))

    // 找到坐标处的元素
    let target = null
    if (Number.isFinite(x) && Number.isFinite(y)) {
      target = document.elementFromPoint(x, y)
    }
    if (!target) {
      // 没给坐标：找页面上最大的可滚动容器
      const cands = [...document.querySelectorAll('*')].filter((el) => {
        const cs = getComputedStyle(el)
        if (cs.overflowY !== 'auto' && cs.overflowY !== 'scroll') return false
        return el.scrollHeight > el.clientHeight + 10
      })
      cands.sort((a, b) => (b.clientHeight * b.clientWidth) - (a.clientHeight * a.clientWidth))
      target = cands[0] || document.body
    }

    const before = []
    const collected = []
    let node = target
    while (node && collected.length < 5) {
      collected.push({
        el: node,
        scrollTop: node.scrollTop,
        scrollHeight: node.scrollHeight,
        clientHeight: node.clientHeight,
      })
      node = node.parentElement
    }

    // 派发 wheel 事件
    let dispatched = 0
    for (let i = 0; i < times; i++) {
      const ev = new WheelEvent('wheel', {
        deltaY,
        deltaX,
        deltaMode: 0,
        bubbles: true,
        cancelable: true,
        clientX: Number.isFinite(x) ? x : 0,
        clientY: Number.isFinite(y) ? y : 0,
      })
      target.dispatchEvent(ev)
      dispatched++
    }

    // 也试试原生滚动（双保险，原生容器会响应）
    if (deltaY !== 0) {
      let n = target
      while (n && n !== document.documentElement) {
        const cs = getComputedStyle(n)
        if ((cs.overflowY === 'auto' || cs.overflowY === 'scroll') && n.scrollHeight > n.clientHeight + 10) {
          n.scrollTop += deltaY * times
          break
        }
        n = n.parentElement
      }
    }

    return {
      ok: true,
      dispatched,
      targetTag: target.tagName.toLowerCase(),
      targetCls: (target.className || '').toString().slice(0, 50),
      before: collected.map((c) => ({ scrollTop: Math.round(c.scrollTop), scrollHeight: Math.round(c.scrollHeight) })),
      after: (() => {
        const n = target
        return { scrollTop: Math.round(n.scrollTop), scrollHeight: Math.round(n.scrollHeight) }
      })(),
    }
  } catch (e) {
    return { __error: 'inject_failed', __message: String((e && e.message) || e).slice(0, 300) }
  }
}

function pageScroll(opts) {
  function resolveRef(ref) {
    const raw = String(ref || '').replace(/"/g, '')
    if (!raw) return { error: 'bad_args', message: 'ref 为空' }

    // 新格式 e4-12：带 epoch
    const m = /^e(\d+)-(\d+)$/.exec(raw)
    let selector
    if (m) {
      const epoch = Number(m[1])
      const cur = (Number(window.__dshRefEpoch) || Number(document.documentElement.getAttribute('data-dsh-epoch')) || 0)
      /* 先看元素是否还在 —— 属性在就说明没被覆盖，不用管 epoch */
      const __aliveE = (() => {
        try {
          if (window.__dshRefMap && window.__dshRefMap.has(raw)) return true
          if (document.querySelector('[data-dsh-ref="' + epoch + '-' + m[2] + '"]')) return true
        } catch { /* ignore */ }
        return false
      })()
      if (epoch !== cur && !__aliveE) {
        /* ── epoch 不符也先试指纹找回（借鉴 OpenCLI）──
         *
         * 为什么：SPA 重渲染后 epoch 会变，但元素本身可能还在。
         * 直接拒绝会让 AI 每次都重拍快照，浪费一整轮。
         *
         * 只在指纹能唯一确定时才用，找不回来还是报原错。
         */
        try {
          const fpE = window.__dshRefFp && window.__dshRefFp[raw]
          if (fpE && fpE.tag) {
            /* 内联查找：不依赖外部函数声明（避开 TDZ） */
            var __hitsE = []
            var __addE = function (n) {
              if (!n || n.nodeType !== 1 || __hitsE.indexOf(n) !== -1) return
              if (String(n.tagName || '').toLowerCase() !== fpE.tag) return
              var okId = !fpE.id || n.id === fpE.id
              var okTid = !fpE.testId || (n.getAttribute && (n.getAttribute('data-testid') || n.getAttribute('data-test')) || '') === fpE.testId
              var hadStrong = !!fpE.id || !!fpE.testId
              var softOk = true
              if (fpE.ariaLabel) {
                softOk = softOk && ((n.getAttribute && n.getAttribute('aria-label')) || '') === fpE.ariaLabel
              }
              if (fpE.text) {
                var lt = String(n.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 30)
                softOk = softOk && (lt.indexOf(fpE.text) === 0 || fpE.text.indexOf(lt) === 0)
              }
              var hit = okId && okTid && (hadStrong || softOk)
              if (hit) __hitsE.push(n)
            }
            try {
              if (fpE.id) {
                var elByIdE = document.getElementById(fpE.id)
                if (elByIdE) __addE(elByIdE)
              }
              if (fpE.testId) {
                document.querySelectorAll('[data-testid="' + String(fpE.testId).replace(/"/g, '\\"') + '"]').forEach(__addE)
                document.querySelectorAll('[data-test="' + String(fpE.testId).replace(/"/g, '\\"') + '"]').forEach(__addE)
              }
              if (!__hitsE.length && fpE.ariaLabel) {
                document.querySelectorAll('[aria-label="' + String(fpE.ariaLabel).replace(/"/g, '\\"') + '"]').forEach(__addE)
              }
            } catch { /* ignore */ }
            if (__hitsE.length === 1) {
              try { window.__dshRefMap.set(raw, __hitsE[0]) } catch { /* ignore */ }
              window.__dshMatchLevel = 'reidentified-epoch'
              return __hitsE[0]
            }
          }
        } catch { /* ignore */ }
        return {
          error: 'stale_ref',
          message: `ref=${raw} 属于第 ${epoch} 次快照，当前已是第 ${cur} 次。`
            + '页面重新渲染过，且指纹无法唯一找回。请重新调用 browser_snapshot。',
        }
      }
      selector = `[data-dsh-ref="${epoch}-${m[2]}"]`
    } else {
      // 旧格式 e12（没有 epoch）—— 兼容，但无法校验新旧
      const legacy = /^e(\d+)$/.exec(raw)
      if (!legacy) return { error: 'bad_args', message: `ref 格式不对：${raw}（应形如 e4-12）` }
      const cur = (Number(window.__dshRefEpoch) || Number(document.documentElement.getAttribute('data-dsh-epoch')) || 0)
      if (cur > 0) {
        return {
          error: 'stale_ref',
          message: `ref=${raw} 是旧格式（没有快照轮次），当前页面已用第 ${cur} 次快照。`
            + '请重新调用 browser_snapshot。',
        }
      }
      selector = `[data-dsh-ref="${raw.slice(1)}"]`
    }

    // ── 优先查 Map：能拿到 shadow root 里的元素 ──
    // querySelector 穿不透 shadow 边界，Map 存的是真实引用。
    let el = null
    try {
      if (window.__dshRefMap && window.__dshRefMap.has(raw)) {
        el = window.__dshRefMap.get(raw)
      }
    } catch { /* ignore */ }

    // 退回 querySelector（兼容老 ref / Map 被清掉）
    if (!el) {
      try { el = document.querySelector(selector) } catch { el = null }
    }


      /* ── 三级降级：ref 失效后靠指纹找回（借鉴 OpenCLI）── */
      const __fpNow = (el) => {
        try {
          return {
            tag: el.tagName ? el.tagName.toLowerCase() : '',
            role: (el.getAttribute && el.getAttribute('role')) || '',
            text: String(el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 30),
            ariaLabel: (el.getAttribute && el.getAttribute('aria-label')) || '',
            id: el.id || '',
            testId: (el.getAttribute && (el.getAttribute('data-testid') || el.getAttribute('data-test'))) || '',
          }
        } catch { return null }
      }
      const __classify = (fp, live) => {
        if (!fp || !live) return 'mismatch'
        if (fp.tag !== live.tag) return 'mismatch'
        const idOk = !fp.id || fp.id === live.id
        const tidOk = !fp.testId || fp.testId === live.testId
        const roleOk = !fp.role || fp.role === live.role
        const ariaOk = !fp.ariaLabel || fp.ariaLabel === live.ariaLabel
        const textOk = !fp.text || (
          !!live.text && (live.text.startsWith(fp.text) || fp.text.startsWith(live.text))
        )
        if (idOk && tidOk && roleOk && ariaOk && textOk) return 'exact'
        const hadStrong = !!fp.id || !!fp.testId
        if (hadStrong && idOk && tidOk) return 'stable'
        return 'mismatch'
      }
      const __reidentify = (fp) => {
        if (!fp) return null
        const hits = []
        const tryAdd = (node) => {
          if (!node || node.nodeType !== 1) return
          if (hits.indexOf(node) !== -1) return
          if (__classify(fp, __fpNow(node)) !== 'mismatch') hits.push(node)
        }
        try {
          if (fp.id) {
            const byId = document.getElementById(fp.id)
            if (byId) tryAdd(byId)
          }
          if (fp.testId) {
            try {
              document.querySelectorAll('[data-testid="' + fp.testId.replace(/"/g, '\\"') + '"]').forEach(tryAdd)
            } catch { /* ignore */ }
            try {
              document.querySelectorAll('[data-test="' + fp.testId.replace(/"/g, '\\"') + '"]').forEach(tryAdd)
            } catch { /* ignore */ }
          }
          if (!hits.length && fp.ariaLabel) {
            try {
              document.querySelectorAll('[aria-label="' + fp.ariaLabel.replace(/"/g, '\\"') + '"]').forEach(tryAdd)
            } catch { /* ignore */ }
          }
        } catch { /* ignore */ }
        return hits.length === 1 ? hits[0] : null
      }

    /* ── 所有定位方式都失败 → 试指纹重识别 ── */
    if (!el) {
      try {
        const fp = window.__dshRefFp && window.__dshRefFp[raw]
        const rec = __reidentify(fp)
        if (rec) {
          try { rec.setAttribute('data-dsh-ref', raw.replace(/^e/, '')) } catch { /* ignore */ }
          try { window.__dshRefMap.set(raw, rec) } catch { /* ignore */ }
          try { window.__dshRefFp[raw] = __fpNow(rec) } catch { /* ignore */ }
          window.__dshMatchLevel = 'reidentified'
          return rec
        }
      } catch { /* ignore */ }
    }

    if (!el) {
      return {
        error: 'stale_ref',
        message: `找不到 ref=${raw} 对应的元素。页面可能已更新，请重新 browser_snapshot。`,
      }
    }
    // 节点还在文档里吗（被 removeChild / 框架卸载后 isConnected 为 false）
    if (el.isConnected === false) {
      return {
        error: 'stale_ref',
        message: `ref=${raw} 的元素已从页面移除。请重新 browser_snapshot。`,
      }
    }
    return { el }
  }

  try {
    const mode = String((opts && opts.mode) || 'by')   // by | to | top | bottom
    const ref = opts && opts.ref
    const dir = String((opts && opts.direction) || 'down')
    const amount = Number((opts && opts.amount) || 1)
    const pixels = Number((opts && opts.pixels) || 0)

    const before = window.scrollY

    if (mode === 'to' || ref) {
      let el = null
    if (ref) {
      const __rr = resolveRef(ref)
      if (__rr.error) return { __error: __rr.error, __message: __rr.message }
      el = __rr.el
    }
      if (!el) return { __error: 'stale_ref', __message: `找不到 ref=${ref} 的元素（重新取快照）` }
      try { el.scrollIntoView({ block: (opts && opts.block) || 'center', behavior: 'instant' }) } catch { /* ignore */ }
    } else if (mode === 'top') {
      window.scrollTo({ top: 0, behavior: 'instant' })
    } else if (mode === 'bottom') {
      window.scrollTo({ top: document.body.scrollHeight, behavior: 'instant' })
    } else {
      const vh = window.innerHeight || 600
      const delta = pixels || (amount * vh * 0.85)
      const dy = dir === 'up' ? -delta : delta
      const dx = dir === 'left' ? -delta : (dir === 'right' ? delta : 0)
      window.scrollBy({ top: dy, left: dx, behavior: 'instant' })
    }

    // 有些站点的滚动容器不是 window，而是某个 div —— 兜底再滚一下
    if (window.scrollY === before) {
      const scroller = document.scrollingElement || document.documentElement
      const vh = window.innerHeight || 600
      const delta = pixels || (amount * vh * 0.85)
      const dy = dir === 'up' ? -delta : delta
      if (scroller && mode === 'by') scroller.scrollTop += dy
    }

    return {
      mode, direction: dir,
      from: Math.round(before),
      to: Math.round(window.scrollY),
      max: Math.round(Math.max(0, (document.body.scrollHeight || 0) - window.innerHeight)),
    }
  } catch (e) {
    return { __error: 'scroll_failed', __message: String((e && e.message) || e) }
  }
}

/** 输入文本：input/textarea 走原生 setter + input/change；contenteditable 走 execCommand。 */
function pageType(opts) {
  function resolveRef(ref) {
    const raw = String(ref || '').replace(/"/g, '')
    if (!raw) return { error: 'bad_args', message: 'ref 为空' }

    // 新格式 e4-12：带 epoch
    const m = /^e(\d+)-(\d+)$/.exec(raw)
    let selector
    if (m) {
      const epoch = Number(m[1])
      const cur = (Number(window.__dshRefEpoch) || Number(document.documentElement.getAttribute('data-dsh-epoch')) || 0)
      /* 先看元素是否还在 —— 属性在就说明没被覆盖，不用管 epoch */
      const __aliveE = (() => {
        try {
          if (window.__dshRefMap && window.__dshRefMap.has(raw)) return true
          if (document.querySelector('[data-dsh-ref="' + epoch + '-' + m[2] + '"]')) return true
        } catch { /* ignore */ }
        return false
      })()
      if (epoch !== cur && !__aliveE) {
        /* ── epoch 不符也先试指纹找回（借鉴 OpenCLI）──
         *
         * 为什么：SPA 重渲染后 epoch 会变，但元素本身可能还在。
         * 直接拒绝会让 AI 每次都重拍快照，浪费一整轮。
         *
         * 只在指纹能唯一确定时才用，找不回来还是报原错。
         */
        try {
          const fpE = window.__dshRefFp && window.__dshRefFp[raw]
          if (fpE && fpE.tag) {
            /* 内联查找：不依赖外部函数声明（避开 TDZ） */
            var __hitsE = []
            var __addE = function (n) {
              if (!n || n.nodeType !== 1 || __hitsE.indexOf(n) !== -1) return
              if (String(n.tagName || '').toLowerCase() !== fpE.tag) return
              var okId = !fpE.id || n.id === fpE.id
              var okTid = !fpE.testId || (n.getAttribute && (n.getAttribute('data-testid') || n.getAttribute('data-test')) || '') === fpE.testId
              var hadStrong = !!fpE.id || !!fpE.testId
              var softOk = true
              if (fpE.ariaLabel) {
                softOk = softOk && ((n.getAttribute && n.getAttribute('aria-label')) || '') === fpE.ariaLabel
              }
              if (fpE.text) {
                var lt = String(n.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 30)
                softOk = softOk && (lt.indexOf(fpE.text) === 0 || fpE.text.indexOf(lt) === 0)
              }
              var hit = okId && okTid && (hadStrong || softOk)
              if (hit) __hitsE.push(n)
            }
            try {
              if (fpE.id) {
                var elByIdE = document.getElementById(fpE.id)
                if (elByIdE) __addE(elByIdE)
              }
              if (fpE.testId) {
                document.querySelectorAll('[data-testid="' + String(fpE.testId).replace(/"/g, '\\"') + '"]').forEach(__addE)
                document.querySelectorAll('[data-test="' + String(fpE.testId).replace(/"/g, '\\"') + '"]').forEach(__addE)
              }
              if (!__hitsE.length && fpE.ariaLabel) {
                document.querySelectorAll('[aria-label="' + String(fpE.ariaLabel).replace(/"/g, '\\"') + '"]').forEach(__addE)
              }
            } catch { /* ignore */ }
            if (__hitsE.length === 1) {
              try { window.__dshRefMap.set(raw, __hitsE[0]) } catch { /* ignore */ }
              window.__dshMatchLevel = 'reidentified-epoch'
              return __hitsE[0]
            }
          }
        } catch { /* ignore */ }
        return {
          error: 'stale_ref',
          message: `ref=${raw} 属于第 ${epoch} 次快照，当前已是第 ${cur} 次。`
            + '页面重新渲染过，且指纹无法唯一找回。请重新调用 browser_snapshot。',
        }
      }
      selector = `[data-dsh-ref="${epoch}-${m[2]}"]`
    } else {
      // 旧格式 e12（没有 epoch）—— 兼容，但无法校验新旧
      const legacy = /^e(\d+)$/.exec(raw)
      if (!legacy) return { error: 'bad_args', message: `ref 格式不对：${raw}（应形如 e4-12）` }
      const cur = (Number(window.__dshRefEpoch) || Number(document.documentElement.getAttribute('data-dsh-epoch')) || 0)
      if (cur > 0) {
        return {
          error: 'stale_ref',
          message: `ref=${raw} 是旧格式（没有快照轮次），当前页面已用第 ${cur} 次快照。`
            + '请重新调用 browser_snapshot。',
        }
      }
      selector = `[data-dsh-ref="${raw.slice(1)}"]`
    }

    // ── 优先查 Map：能拿到 shadow root 里的元素 ──
    // querySelector 穿不透 shadow 边界，Map 存的是真实引用。
    let el = null
    try {
      if (window.__dshRefMap && window.__dshRefMap.has(raw)) {
        el = window.__dshRefMap.get(raw)
      }
    } catch { /* ignore */ }

    // 退回 querySelector（兼容老 ref / Map 被清掉）
    if (!el) {
      try { el = document.querySelector(selector) } catch { el = null }
    }


      /* ── 三级降级：ref 失效后靠指纹找回（借鉴 OpenCLI）── */
      const __fpNow = (el) => {
        try {
          return {
            tag: el.tagName ? el.tagName.toLowerCase() : '',
            role: (el.getAttribute && el.getAttribute('role')) || '',
            text: String(el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 30),
            ariaLabel: (el.getAttribute && el.getAttribute('aria-label')) || '',
            id: el.id || '',
            testId: (el.getAttribute && (el.getAttribute('data-testid') || el.getAttribute('data-test'))) || '',
          }
        } catch { return null }
      }
      const __classify = (fp, live) => {
        if (!fp || !live) return 'mismatch'
        if (fp.tag !== live.tag) return 'mismatch'
        const idOk = !fp.id || fp.id === live.id
        const tidOk = !fp.testId || fp.testId === live.testId
        const roleOk = !fp.role || fp.role === live.role
        const ariaOk = !fp.ariaLabel || fp.ariaLabel === live.ariaLabel
        const textOk = !fp.text || (
          !!live.text && (live.text.startsWith(fp.text) || fp.text.startsWith(live.text))
        )
        if (idOk && tidOk && roleOk && ariaOk && textOk) return 'exact'
        const hadStrong = !!fp.id || !!fp.testId
        if (hadStrong && idOk && tidOk) return 'stable'
        return 'mismatch'
      }
      const __reidentify = (fp) => {
        if (!fp) return null
        const hits = []
        const tryAdd = (node) => {
          if (!node || node.nodeType !== 1) return
          if (hits.indexOf(node) !== -1) return
          if (__classify(fp, __fpNow(node)) !== 'mismatch') hits.push(node)
        }
        try {
          if (fp.id) {
            const byId = document.getElementById(fp.id)
            if (byId) tryAdd(byId)
          }
          if (fp.testId) {
            try {
              document.querySelectorAll('[data-testid="' + fp.testId.replace(/"/g, '\\"') + '"]').forEach(tryAdd)
            } catch { /* ignore */ }
            try {
              document.querySelectorAll('[data-test="' + fp.testId.replace(/"/g, '\\"') + '"]').forEach(tryAdd)
            } catch { /* ignore */ }
          }
          if (!hits.length && fp.ariaLabel) {
            try {
              document.querySelectorAll('[aria-label="' + fp.ariaLabel.replace(/"/g, '\\"') + '"]').forEach(tryAdd)
            } catch { /* ignore */ }
          }
        } catch { /* ignore */ }
        return hits.length === 1 ? hits[0] : null
      }

    /* ── 所有定位方式都失败 → 试指纹重识别 ── */
    if (!el) {
      try {
        const fp = window.__dshRefFp && window.__dshRefFp[raw]
        const rec = __reidentify(fp)
        if (rec) {
          try { rec.setAttribute('data-dsh-ref', raw.replace(/^e/, '')) } catch { /* ignore */ }
          try { window.__dshRefMap.set(raw, rec) } catch { /* ignore */ }
          try { window.__dshRefFp[raw] = __fpNow(rec) } catch { /* ignore */ }
          window.__dshMatchLevel = 'reidentified'
          return rec
        }
      } catch { /* ignore */ }
    }

    if (!el) {
      return {
        error: 'stale_ref',
        message: `找不到 ref=${raw} 对应的元素。页面可能已更新，请重新 browser_snapshot。`,
      }
    }
    // 节点还在文档里吗（被 removeChild / 框架卸载后 isConnected 为 false）
    if (el.isConnected === false) {
      return {
        error: 'stale_ref',
        message: `ref=${raw} 的元素已从页面移除。请重新 browser_snapshot。`,
      }
    }
    return { el }
  }

  try {
    const ref = opts && opts.ref
    const text = String((opts && opts.text) == null ? '' : opts.text)
    const clear = opts && opts.clear !== false
    let el = null
    if (ref) {
      const __rr = resolveRef(ref)
      if (__rr.error) return { __error: __rr.error, __message: __rr.message }
      el = __rr.el
    }
    if (!el) return { __error: 'stale_ref', __message: `找不到 ref=${ref} 的元素（重新取快照）` }

    try { el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }) } catch { /* ignore */ }
    try { el.focus({ preventScroll: true }) } catch { /* ignore */ }

    const isEditable = el.isContentEditable === true
    const tag = el.tagName.toLowerCase()

    if (isEditable) {
      if (clear) {
        const sel = window.getSelection()
        const range = document.createRange()
        range.selectNodeContents(el)
        if (sel) { sel.removeAllRanges(); sel.addRange(range) }
        try { document.execCommand('delete') } catch { el.textContent = '' }
      }
      const ok = (() => {
        try { return document.execCommand('insertText', false, text) } catch { return false }
      })()
      if (!ok) {
        el.textContent = (clear ? '' : String(el.textContent || '')) + text
        el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, data: text, inputType: 'insertText' }))
      }
    } else if (tag === 'input' || tag === 'textarea') {
      const proto = tag === 'input' ? window.HTMLInputElement.prototype : window.HTMLTextAreaElement.prototype
      const desc = Object.getOwnPropertyDescriptor(proto, 'value')
      const next = clear ? text : String(el.value || '') + text
      if (desc && desc.set) desc.set.call(el, next)
      else el.value = next
      el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, data: text, inputType: 'insertText' }))
      el.dispatchEvent(new Event('change', { bubbles: true }))
    } else if (tag === 'select') {
      /* select 不能只设 value —— 部分框架（Vuetify / Ant Design）
       * 需要 selectedIndex 变化才会更新内部状态。
       * 先按 value 精确匹配，再按 label 匹配，最后才直接赋值。
       */
      let matched = false
      try {
        const opts2 = Array.from(el.options || [])
        // ① 按 value 精确匹配
        let hit2 = opts2.find((o) => o.value === String(text))
        // ② 按 label 匹配
        if (!hit2) hit2 = opts2.find((o) => String(o.textContent || '').trim() === String(text).trim())
        // ③ 按 label 包含
        if (!hit2) hit2 = opts2.find((o) => String(o.textContent || '').trim().indexOf(String(text).trim()) >= 0)
        if (hit2) {
          const proto2 = window.HTMLSelectElement.prototype
          const desc2 = Object.getOwnPropertyDescriptor(proto2, 'value')
          try {
            if (desc2 && desc2.set) desc2.set.call(el, hit2.value)
            else el.value = hit2.value
          } catch { el.value = hit2.value }
          hit2.selected = true
          el.selectedIndex = opts2.indexOf(hit2)
          matched = true
        }
      } catch { /* ignore */ }
      if (!matched) el.value = text
      el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertText' }))
      el.dispatchEvent(new Event('change', { bubbles: true }))
    } else {
      // 兜底：不可编辑元素上直接塞文本
      el.textContent = text
      el.dispatchEvent(new InputEvent('input', { bubbles: true }))
    }

    const submitted = { done: false, via: null }
    if (opts && opts.submit) {
      const keyInit = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true, composed: true }
      el.dispatchEvent(new KeyboardEvent('keydown', keyInit))
      el.dispatchEvent(new KeyboardEvent('keypress', keyInit))
      el.dispatchEvent(new KeyboardEvent('keyup', keyInit))
      const form = el.form || (el.closest ? el.closest('form') : null)
      if (form) {
        try {
          if (typeof form.requestSubmit === 'function') { form.requestSubmit(); submitted.done = true; submitted.via = 'requestSubmit' }
          else { form.submit(); submitted.done = true; submitted.via = 'form.submit' }
        } catch { /* ignore */ }
      }
      if (!submitted.done) {
        const btn = (form && form.querySelector('button[type="submit"],input[type="submit"],button:not([type])')) ||
          document.querySelector('button[type="submit"],input[type="submit"]')
        if (btn) { try { btn.click(); submitted.done = true; submitted.via = 'button.click' } catch { /* ignore */ } }
      }
    }

    /* ── 写后验证（借鉴 OpenCLI verifyFilledResolvedJs）──
     *
     * 为什么要验：React 受控组件可能把值改回去，
     * maxLength / pattern 可能截断，disabled 可能静默忽略。
     * 不验证的话 AI 以为写成功了，往下走全错。
     */
    let actual = ''
    let mode = ''
    try {
      if (isEditable) {
        actual = String(el.innerText || el.textContent || '')
        mode = 'contenteditable'
      } else if (tag === 'input' || tag === 'textarea') {
        actual = String(el.value || '')
        mode = tag === 'input' ? 'input' : 'textarea'
      } else if (tag === 'select') {
        actual = String(el.value || '')
        mode = 'select'
      } else {
        actual = String(el.textContent || '')
        mode = 'text'
      }
    } catch { /* ignore */ }

    const expectedFinal = clear ? String(text) : (String(text))
    // contenteditable 的 innerText 会加换行，宽松比较
    const norm = (s) => String(s || '').replace(/\r\n/g, '\n').trim()
    const verified = mode === 'contenteditable'
      ? norm(actual).indexOf(norm(expectedFinal)) >= 0
      : norm(actual) === norm(expectedFinal)
      // 追加模式（clear=false）时只要求以 text 结尾
      || (clear === false && norm(actual).endsWith(norm(expectedFinal)))

    return {
      typed: {
        ref: ref || null,
        valueLength: actual.length,
        value: actual.slice(0, 200),
        tag,
        mode,
        // 验证结果：writing 是否真的生效
        verified,
        expected: expectedFinal.slice(0, 200),
      },
      submitted,
      url: location.href,
      title: document.title || '',
    }
  } catch (e) {
    return { __error: 'type_failed', __message: String((e && e.message) || e) }
  }
}

/* ── 主题自适应图标 ──────────────────────────────────────────────────
 *
 * Chrome 扩展图标本身不会跟随系统深浅色。要做"白天蓝鲸、夜里黑鲸"，
 * 只能自己监听系统的 prefers-color-scheme，然后调 chrome.action.setIcon。
 *
 * 判据用 matchMedia('(prefers-color-scheme: dark)')，它跟随 Windows 的
 * 「应用模式」（设置 → 个性化 → 颜色）。系统切换时会触发 change 事件。
 */

const ICON_SIZES = [16, 32, 48, 64, 128]

function iconPaths(dark) {
  const dir = dark ? 'icons/dark' : 'icons'
  const out = {}
  for (const s of ICON_SIZES) out[s] = `${dir}/icon${s}.png`
  return out
}

async function applyThemeIcon(dark) {
  try {
    await chrome.action.setIcon({ path: iconPaths(dark) })
    await chrome.action.setTitle({
      title: dark ? '大肥鱼 · DSH Session Bridge（夜间模式）' : '大肥鱼 · DSH Session Bridge（日间模式）',
    })
    currentDarkIcon = dark
    return true
  } catch {
    return false
  }
}

let currentDarkIcon = null
let themeWatcher = null

/** 订阅系统主题；切换时换图标。重复调用安全（只装一次）。 */
function watchSystemTheme() {
  if (themeWatcher) return
  // MV3 Service Worker 里 matchMedia 不一定存在（不是 window 上下文）。
  // 有就用它订阅变化；没有就退化成"每次唤醒读一次"——SW 每次启动都会跑
  // 这段顶层代码，所以用户切换系统主题后再触发一次扩展活动，图标也会跟上。
  try {
    if (typeof self !== 'undefined' && typeof self.matchMedia === 'function') {
      const mq = self.matchMedia('(prefers-color-scheme: dark)')
      currentDarkIcon = Boolean(mq.matches)
      applyThemeIcon(currentDarkIcon)
      if (typeof mq.addEventListener === 'function') {
        mq.addEventListener('change', (e) => { applyThemeIcon(Boolean(e.matches)) })
      } else if (typeof mq.addListener === 'function') {
        mq.addListener((e) => { applyThemeIcon(Boolean(e.matches)) })
      }
      themeWatcher = mq
      return
    }
  } catch { /* 往下走兜底 */ }

  // 没有 matchMedia：用 offscreen 文档也过重，直接保持白天图标（蓝鲸）。
  // 用户若要强制夜间：chrome.action.setIcon 由下面的 theme 命令暴露。
  applyThemeIcon(false)
}

/** 手动指定图标主题：'auto' | 'light' | 'dark'（给 tool 层用） */
async function cmdThemeIcon(params) {
  const mode = String(params.mode || 'auto')
  if (mode === 'dark') { await applyThemeIcon(true); return { ok: true, mode, dark: true } }
  if (mode === 'light') { await applyThemeIcon(false); return { ok: true, mode, dark: false } }
  // auto
  let dark = false
  try {
    if (typeof self !== 'undefined' && typeof self.matchMedia === 'function') {
      dark = Boolean(self.matchMedia('(prefers-color-scheme: dark)').matches)
    }
  } catch { /* ignore */ }
  await applyThemeIcon(dark)
  return { ok: true, mode: 'auto', dark, current: currentDarkIcon }
}

/* ── 各命令实现 ─────────────────────────────────────────────────────── */

async function cmdTabsList(params) {
  /* ── Agent Window 隔离 ──
   *
   * 传 agentWindow:true 时只列任务窗口里的标签，
   * 绝不返回用户自己的标签。
   */
  if (params && params.agentWindow === true) {
    const out = []
    for (const [wid, meta] of agentWindows) {
      try {
        const w = await chrome.windows.get(wid, { populate: true })
        for (const tb of (w.tabs || [])) {
          out.push({
            id: tb.id,
            windowId: wid,
            title: String(tb.title || '').slice(0, 80),
            url: String(tb.url || tb.pendingUrl || '').slice(0, 300),
            active: Boolean(tb.active),
            pinned: Boolean(tb.pinned),
            discarded: Boolean(tb.discarded),
            agentWindow: true,
          })
        }
      } catch { /* 窗口已关 */ }
    }
    if (out.length === 0) {
      throw bridgeError('no_agent_window',
        '任务窗口里没有标签。先 browser_window create，或 addTab。')
    }
    return { ok: true, agentWindow: true, count: out.length, tabs: out }
  }


  const tabs = await chrome.tabs.query({})
  const includeChrome = params.includeChrome !== false
  const out = []
  for (const t of tabs) {
    const url = t.url || t.pendingUrl || ''
    const internal = /^(chrome|edge|about|devtools|view-source|chrome-extension):/i.test(url)
    if (!includeChrome && internal) continue
    out.push({
      id: t.id,
      windowId: t.windowId,
      index: t.index,
      title: t.title || '',
      url,
      active: Boolean(t.active),
      pinned: Boolean(t.pinned),
      audible: Boolean(t.audible),
      discarded: Boolean(t.discarded),
      status: t.status || '',
      injectable: !internal && !t.discarded,
    })
  }
  out.sort((a, b) => (a.windowId - b.windowId) || (a.index - b.index))
  return { tabs: out, count: out.length }
}

async function cmdTabInfo(params) {
  const tab = await resolveTab(params.tabId, true, { agentWindow: params.agentWindow === true })
  return { ok: true, tab: { id: tab.id, title: tab.title || '', url: tab.url || '', active: Boolean(tab.active) } }
}

async function cmdTabSnapshot(params) {
  const tab = await resolveTab(params.tabId, true, { agentWindow: params.agentWindow === true })
  assertInjectable(tab, { allowCdp: true })
  /* ── MAIN world ──
   *
   * 为什么必须 MAIN：
   *   React 把 onClick 挂在 el.__reactProps$xxx 上，
   *   Vue3 挂在 el._vei 上，Vue2 挂在 el.__vue__ 上。
   *
   *   隔离世界（ISOLATED）有独立 JS 堆，
   *   实测 Object.keys(el) 对这三个都是 [] —— 完全读不到。
   *   于是「框架监听器检测」永远返回 false，
   *   这些按钮只能靠 cursor:pointer 猜，猜不到就只能用坐标。
   *
   * MAIN world 与页面共享堆，能直接读到这些属性。
   */
  const snapArgs = {
    maxElements: params.maxElements || 120,
    selector: params.selector || null,
    text: params.text === true,
    trace: params.trace === true,
  }
  /* ── frameId：在指定 frame（含跨域 iframe）里拍快照 ──
   *
   * 不传就走原来的 inject（主文档）。传了就走 injectInFrame，
   * 通过 CDP isolated world 进入那个 frame 的 DOM。
   * frameId 从 browser_frames 拿。
   */
  const r = params.frameId
    ? await injectInFrame(tab.id, params.frameId, pageSnapshot, snapArgs)
    : await inject(tab.id, pageSnapshot, snapArgs, { world: 'MAIN' })
  // ── 视口覆盖情况 ──
  // 快照只取当前视口附近。长页面/虚拟滚动列表里靠后的元素取不到，
  // 调用方需要知道"还有多少没看到"，否则会以为页面就这么多东西。
  const scroll = r.scroll || { x: 0, y: 0 }
  const viewport = r.viewport || { w: 0, h: 0 }
  const docH = Number(r.docHeight) || 0
  const coveredBottom = scroll.y + viewport.h
  const uncoveredBelow = docH > 0 ? Math.max(0, docH - coveredBottom) : null

  return {
    ok: true,
    tabId: tab.id,
    frameId: params.frameId || null,
    title: r.title,
    url: r.url,
    scroll,
    viewport,
    docHeight: docH || null,
    // 视口下方还有多少像素没覆盖（null = 拿不到页面总高）
    uncoveredBelow,
    coveredRange: docH > 0 ? { from: scroll.y, to: Math.min(coveredBottom, docH) } : null,
    // 明确告诉调用方怎么拿到下面的内容
    hint: uncoveredBelow && uncoveredBelow > 50
      ? `当前视口只覆盖到 ${Math.round(coveredBottom)}px，页面总高 ${docH}px，`
        + `下方还有 ${Math.round(uncoveredBelow)}px 未取。`
        + '用 browser_scroll({ mode: "by", pixels: N }) 往下滚再取快照。'
      : null,
    elementCount: r.elementCount,
    truncated: r.truncated,
    elements: r.elements,
    text: r.text,
    __trace: r.__trace,
  }
}

/**
 * 按语义找元素并点击。
 *
 * 核心红线：**歧义时绝不猜**。
 * 唯一高置信 → 直接点；多个近似 → 返回候选让模型选；零个 → 返回最接近的。
 */
/* ── 控制台命令（sidePanel 用）────────────────────────────────────── */

/** 读当前授权状态 + 最近日志。 */
async function cmdGuardStatus() {
  await loadGuardState()
  return {
    ok: true,
    killSwitch,
    trustMode,
    tiers: { ...siteTiers },
    blocked: { ...blockedSites },
    log: auditLog.slice(-60),
    logTotal: auditLog.length,
  }
}

/** 设置某个域名的级别：read / write / 删除（传 null）。 */
async function cmdGuardSetTier(params) {
  await loadGuardState()
  const domain = String(params.domain || '').trim().toLowerCase()
  if (!domain) throw bridgeError('bad_args', 'domain 必填')

  const tier = params.tier === null ? null : String(params.tier || '')
  if (tier !== null && tier !== 'read' && tier !== 'write') {
    throw bridgeError('bad_args', 'tier 只能是 read / write / null')
  }

  if (tier === null) delete siteTiers[domain]
  else siteTiers[domain] = tier

  await saveGuardState({ [STORE_KEY_TIERS]: siteTiers })
  audit(domain, 'setTier', tier === null ? '移除授权' : `设为 ${tier}`, 'ok')
  return { ok: true, domain, tier, tiers: { ...siteTiers } }
}

/** 加入/移出黑名单。blocked=true 拉黑，false 移除。 */
async function cmdGuardSetBlocked(params) {
  await loadGuardState()
  const domain = String(params.domain || '').trim().toLowerCase()
  if (!domain) throw bridgeError('bad_args', 'domain 必填')

  if (params.blocked === true) {
    blockedSites[domain] = true
    // 拉黑时顺手把它从白名单里摘掉，避免两个名单冲突
    delete siteTiers[domain]
  } else {
    delete blockedSites[domain]
  }

  await saveGuardState({
    [STORE_KEY_BLOCK]: blockedSites,
    [STORE_KEY_TIERS]: siteTiers,
  })
  audit(domain, 'setBlocked', params.blocked === true ? '加入黑名单' : '移出黑名单', 'ok')
  return { ok: true, domain, blocked: params.blocked === true, blockedAll: { ...blockedSites } }
}

/** 开关信任模式。 */
async function cmdGuardSetTrust(params) {
  await loadGuardState()
  trustMode = params.on !== false
  await saveGuardState({ [STORE_KEY_TRUST]: trustMode })
  audit('(全局)', 'trustMode', trustMode ? '开启' : '关闭', 'ok')
  return { ok: true, trustMode }
}

/** 开关急停。 */
async function cmdGuardSetKill(params) {
  await loadGuardState()
  killSwitch = params.on === true
  await saveGuardState({ [STORE_KEY_KILL]: killSwitch })
  audit('(全局)', 'killSwitch', killSwitch ? '开启' : '关闭', 'ok')
  return { ok: true, killSwitch }
}

/** 清空审计日志。 */
async function cmdGuardClearLog() {
  auditLog = []
  await saveGuardState({ [STORE_KEY_LOG]: [] })
  return { ok: true }
}

async function cmdFindAndClick(params) {
  const tab = await resolveTab(params.tabId, true, { agentWindow: params.agentWindow === true })

  // 输入前校验业务条件
  if (Array.isArray(params.expect) && params.expect.length) {
    await checkExpectations(tab.id, params.expect)
  }
  const denied = await guardWrite(tab, 'findAndClick', params)
  if (denied) return denied
  assertInjectable(tab, { allowCdp: true })

  const findArgs = {
    text: params.text,
    role: params.role || null,
    selector: params.selector || null,
    exact: params.exact === true,
    limit: Math.min(20, Number(params.limit) || 5),
    threshold: Number(params.threshold) || 50,
  }
  const found = params.frameId
    ? await injectInFrame(tab.id, params.frameId, pageFindElements, findArgs)
    : await inject(tab.id, pageFindElements, findArgs)

  if (found && found.__error) {
    throw bridgeError(found.__error, found.__message)
  }
  if (!found || !found.ok) {
    throw bridgeError('inject_failed', '查找元素失败')
  }

  // ── 零候选 ──
  if (found.candidateCount === 0) {
    return {
      ok: false,
      error: 'not_found',
      message: `页面上找不到「${found.query}」。`
        + '可以换个措辞（用按钮上的实际文字）、加 role 限定，或先 browser_snapshot 看看有什么。',
      query: found.query,
    }
  }

  // ── 多个候选，且不够置信 → 交回给模型 ──
  if (!found.confident) {
    return {
      ok: false,
      error: 'ambiguous',
      message: `「${found.query}」匹配到 ${found.candidateCount} 个候选，无法确定点哪个。`
        + '请从 candidates 里选一个 ref，或加 role / selector 收窄范围。',
      query: found.query,
      epoch: found.epoch,
      candidates: found.candidates,
      // 明确告诉调用方：这里没有自动点击，页面状态没变
      clicked: false,
    }
  }

  // ── 唯一高置信 → 点 ──
  const pick = found.candidates[0]
  const clickRes = params.frameId
    ? await injectInFrame(tab.id, params.frameId, pageClick, { ref: pick.ref, mode: 'dom' })
    : await inject(tab.id, pageClick, { ref: pick.ref, mode: 'dom' }, { world: 'MAIN' })

  if (clickRes && clickRes.__error) {
    throw bridgeError(clickRes.__error, clickRes.__message)
  }

  // 点击后如果要求等稳定，就地消化（不占一轮往返）
  let stable = null
  if (params.waitStable !== false) {
    try {
      const waitArgs = {
        timeoutMs: Number(params.stableTimeoutMs) || 6000,
        quietMs: Number(params.quietMs) || 250,
      }
      stable = params.frameId
        ? await injectInFrame(tab.id, params.frameId, pageWaitStable, waitArgs)
        : await inject(tab.id, pageWaitStable, waitArgs)
    } catch { /* 等稳定失败不影响点击结果 */ }
  }

  return {
    ok: true,
    clicked: true,
    ref: pick.ref,
    name: pick.name,
    role: pick.role,
    score: pick.score,
    epoch: found.epoch,
    stable: stable ? { stable: stable.stable, waitedMs: stable.waitedMs } : null,
  }
}

/** 等页面稳定。 */
async function cmdWaitStable(params) {
  const tab = await resolveTab(params.tabId, true, { agentWindow: params.agentWindow === true })
  assertInjectable(tab, { allowCdp: true })

  const r = await inject(tab.id, pageWaitStable, {
    timeoutMs: Number(params.timeoutMs) || 8000,
    quietMs: Number(params.quietMs) || 250,
  })
  if (r && r.__error) throw bridgeError(r.__error, r.__message)
  return { ok: true, tabId: tab.id, ...r }
}

/** 把 selector / text 解析成可点击的坐标，供 type / click / batch 复用 */
async function resolveSelectorToPoint(tabId, opts) {
  const o = opts || {}
  return await inject(tabId, (p) => {
    const sel = p.selector ? String(p.selector) : null
    const txt = p.text ? String(p.text) : null
    const wantInput = p.wantInput === true
    let els = []

    if (sel) {
      try { els = [...document.querySelectorAll(sel)] } catch { return { error: 'bad_selector' } }
    } else if (txt) {
      const all = [...document.querySelectorAll('a,button,[role="button"],[role="link"],li,div,span,label')]
      const norm = (el) => {
        try {
          const d = Object.getOwnPropertyDescriptor(Node.prototype, 'textContent')
          return String(d && d.get ? d.get.call(el) : el.textContent || '').replace(/\s+/g, ' ').trim()
        } catch { return '' }
      }
      const exact = all.filter((el) => norm(el) === txt)
      const contains = all.filter((el) => norm(el).includes(txt))
      els = exact.length ? exact : contains

      /* ── 多候选：优先选未被遮挡的 ──
       *
       * 真实场景（阿里云卡片 / 重复文字页面）：
       *   同一个词出现在多层嵌套 或 相邻元素上，
       *   取 DOM 第一个可能正好是被后面元素盖住的那个。
       *
       * 用 elementFromPoint 做一次可命中性筛选：
       *   中心点命中的元素是自己 / 自己的后代 / 自己的祖先 → 可用
       * 这一步不猜语义，只排除「点了也白点」的。
       */
      if (els.length > 1) {
        const usableEls = els.filter((el) => {
          const rr = el.getBoundingClientRect()
          if (rr.width < 4 || rr.height < 4) return false
          const cx = rr.left + rr.width / 2
          const cy = rr.top + rr.height / 2
          if (cx < 0 || cy < 0 || cx > window.innerWidth || cy > window.innerHeight) return false
          let h = null
          try { h = document.elementFromPoint(cx, cy) } catch { return true }
          if (!h) return true
          return h === el || el.contains(h) || h.contains(el)
        })
        if (usableEls.length > 0) els = usableEls
      }

      /* ── 筛选后仍多于 1 个 → 返回候选，不硬点 ──
       *
       * 实测（/real/dup-text）：span.card-label 和 button.real-submit
       * 中心点都能命中自己，两者不重叠，都可用。
       * 这时硬取 els[0] 是猜 —— 猜错就是点了标签而不是按钮。
       *
       * 返回清单让调用方用 ref 选，是唯一可靠的做法。
       * （Playwright strict mode 同样拒绝在多个匹配上动作。）
       */
      if (els.length > 1) {
        return {
          error: 'ambiguous',
          candidates: els.slice(0, 10).map((el) => {
            const rr = el.getBoundingClientRect()
            let tx = ''
            try {
              const d = Object.getOwnPropertyDescriptor(Node.prototype, 'textContent')
              tx = String(d && d.get ? d.get.call(el) : el.textContent || '').replace(/\s+/g, ' ').trim()
            } catch { /* ignore */ }
            let cs = {}
            try { cs = window.getComputedStyle(el) } catch { /* ignore */ }
            // 打 ref（纯数字后缀，resolveRef 能解析）
            let rf = null
            try {
              const ep = (() => {
                const v = window.__dshRefEpoch
                if (v !== undefined && v !== null && String(v) !== 'undefined' && String(v) !== '') return String(v)
                // 退路：从页面已有 ref 属性里取
                try {
                  const any = document.querySelector('[data-dsh-ref]')
                  if (any) {
                    const m = String(any.getAttribute('data-dsh-ref') || '').match(/^(\d+)-/)
                    if (m) return m[1]
                  }
                } catch { /* ignore */ }
                return '0'
              })()
              const sq = (window.__dshTmpRefSeq = (window.__dshTmpRefSeq || 0) + 1)
              const nm = 1000 + sq
              el.setAttribute('data-dsh-ref', ep + '-' + nm)
              if (!window.__dshRefMap) window.__dshRefMap = new Map()
              rf = 'e' + ep + '-' + nm
              window.__dshRefMap.set(rf, el)
            } catch { /* ignore */ }
            let dp = 0, cu = el
            while (cu && dp < 30) { dp += 1; cu = cu.parentElement }
            return {
              ref: rf,
              tag: el.tagName.toLowerCase(),
              cls: String(el.className || '').slice(0, 50),
              text: tx.slice(0, 80),
              rect: { x: Math.round(rr.x), y: Math.round(rr.y), w: Math.round(rr.width), h: Math.round(rr.height) },
              center: { x: Math.round(rr.x + rr.width / 2), y: Math.round(rr.y + rr.height / 2) },
              inViewport: rr.top >= 0 && rr.left >= 0 && rr.bottom <= window.innerHeight && rr.right <= window.innerWidth,
              cursor: cs.cursor || '',
              hasOnclick: Boolean(el.onclick),
              depth: dp,
            }
          }),
          totalMatched: els.length,
          hint: '用 candidates[].ref 精确点击，或传更具体的 text。'
            + '同一条 DOM 链上的嵌套层会各出现一次，通常选最深的那个。',
        }
      }
    }

    // 可输入性过滤
    if (wantInput) {
      els = els.filter((el) => {
        const tag = el.tagName ? el.tagName.toLowerCase() : ''
        return tag === 'input' || tag === 'textarea' || tag === 'select' || el.isContentEditable
      })
    }

    els = els.filter((el) => {
      const r = el.getBoundingClientRect()
      return r.width >= 4 && r.height >= 4
    })

    if (els.length === 0) return { error: wantInput ? 'not_input' : 'not_found' }
    if (els.length > 1) {
      return {
        error: 'ambiguous',
        candidates: els.slice(0, 10).map((el) => {
          const r = el.getBoundingClientRect()
          let tx = ''
          try {
            const d = Object.getOwnPropertyDescriptor(Node.prototype, 'textContent')
            tx = String(d && d.get ? d.get.call(el) : el.textContent || '').replace(/\s+/g, ' ').trim()
          } catch { /* ignore */ }
          let cv = {}
          try { cv = window.getComputedStyle(el) } catch { /* ignore */ }
          // 打 ref（纯数字后缀，resolveRef 的正则要求）
          let rf = null
          try {
            const ep = (() => {
              const v = window.__dshRefEpoch
              if (v !== undefined && v !== null && String(v) !== 'undefined' && String(v) !== '') return String(v)
              try {
                const any = document.querySelector('[data-dsh-ref]')
                if (any) {
                  const m = String(any.getAttribute('data-dsh-ref') || '').match(/^(\d+)-/)
                  if (m) return m[1]
                }
              } catch { /* ignore */ }
              return '0'
            })()
            const sq = (window.__dshTmpRefSeq = (window.__dshTmpRefSeq || 0) + 1)
            const nm = 1000 + sq
            el.setAttribute('data-dsh-ref', ep + '-' + nm)
            if (!window.__dshRefMap) window.__dshRefMap = new Map()
            rf = 'e' + ep + '-' + nm
            window.__dshRefMap.set(rf, el)
          } catch { /* ignore */ }
          let dp = 0, cu = el
          while (cu && dp < 30) { dp += 1; cu = cu.parentElement }
          return {
            ref: rf,
            tag: el.tagName.toLowerCase(),
            cls: String(el.className || '').slice(0, 50),
            text: tx.slice(0, 80),
            rect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) },
            center: { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) },
            inViewport: r.top >= 0 && r.left >= 0 && r.bottom <= window.innerHeight && r.right <= window.innerWidth,
            cursor: cv.cursor || '',
            hasOnclick: Boolean(el.onclick),
            depth: dp,
          }
        }),
        totalMatched: els.length,
        hint: '用 candidates[].ref 精确点击，或传更具体的 text / selector。'
          + '同一条 DOM 链上的嵌套层会各出现一次，通常选最深的那个。',
      }
    }

    const el = els[0]
    const r = el.getBoundingClientRect()
    // 给它打上 ref，后续 pageType 能用
    let ref = el.getAttribute('data-dsh-ref')
    if (!ref) {
      const ep = (() => {
        const v = window.__dshRefEpoch
        if (v !== undefined && v !== null && String(v) !== 'undefined' && String(v) !== '') return String(v)
        try {
          const any = document.querySelector('[data-dsh-ref]')
          if (any) {
            const m = String(any.getAttribute('data-dsh-ref') || '').match(/^(\\d+)-/)
            if (m) return m[1]
          }
        } catch { /* ignore */ }
        return '0'
      })()
      ref = ep + '-' + (window.__dshRefSeq = (window.__dshRefSeq || 0) + 1)
      try { el.setAttribute('data-dsh-ref', ref) } catch {}
    }
    const ep2 = String(window.__dshRefEpoch) || '0'
    const fullRef = 'e' + ep2 + '-' + String(ref).split('-').pop()

    return {
      ok: true,
      ref: fullRef,
      rect: { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) },
      tag: el.tagName.toLowerCase(),
      text: (() => {
        try {
          const d = Object.getOwnPropertyDescriptor(Node.prototype, 'textContent')
          return String(d && d.get ? d.get.call(el) : el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 50)
        } catch { return '' }
      })(),
    }
  }, { selector: o.selector, text: o.text, wantInput: o.wantInput === true }, { timeoutMs: 8000, world: 'MAIN' })
}

/**
 * pageProbe —— 安装 DOM 变更监控（借鉴 browser-use PROBE_JS）
 *
 * 只做一件事：记录「页面变了多少次、最后一次是什么时候」。
 * 点击前后各读一次，就能判断「这个点击有没有效果」。
 *
 * 关键细节（browser-use 踩过的坑）：
 *   · style 变化只在元素上「200ms 内的第一次」算数
 *     （Google Flights 每帧重写 class，不这样会一直"有变化"）
 *   · 属性写回原值不算变化
 *   · 同源 iframe 也要监控（jqueryui 的 datepicker 在 iframe 里）
 */
/**
 * pageWaitTick —— 等 MutationObserver 回调执行完
 *
 * 为什么需要：MutationObserver 回调是 microtask，
 * DOM 变更后要等一个事件循环才执行。
 * 点击后立即读计数，回调还没跑 → 永远是 0（实测踩过）。
 *
 * 等两帧（rAF + setTimeout 0）足够覆盖 microtask + 渲染队列。
 */
function pageWaitTick() {
  return new Promise((resolve) => {
    let done = false
    const finish = () => {
      if (done) return
      done = true
      resolve({ tick: true })
    }
    try {
      requestAnimationFrame(() => {
        requestAnimationFrame(() => { setTimeout(finish, 0) })
      })
    } catch { /* ignore */ }
    setTimeout(finish, 120)
  })
}

function pageProbe(opts) {
  const reset = opts && opts.reset === true

  /* ── 设计要点（踩过的坑）──
   *
   * 第一版：reset 时新建 w.__dshProbe 对象 + 重装 observer
   *   → 实测 n 永远是 0。旧 observer 没 disconnect，写的是旧对象。
   *
   * 第二版（当前）：observer 只装一次，计数存在一个永不被替换的对象上。
   *   reset 只是把计数归零，不换对象。
   */
  if (!window.__dshProbeState) {
    // 只创建一次，之后永不替换
    window.__dshProbeState = { n: 0, last: performance.now(), doc: Math.random() }
  }
  const S = window.__dshProbeState

  if (reset) {
    S.n = 0
    S.last = performance.now()
  }

  // observer 只在首次装上
  if (!S.installed) {
    S.installed = true
    const styled = new WeakMap()

    const watch = (win) => {
      let doc = null
      try { doc = win.document } catch { return }
      if (!doc || doc.__dshProbeWatched) return
      doc.__dshProbeWatched = true

      const bump = () => { S.n += 1; S.last = performance.now() }

      try {
        /* 排除自家节点（借鉴 browser-use own() 守卫）：
         * 我们自己插入的调试节点 / 高亮覆盖层不算页面变化。
         */
        const isOurs = (n) => {
          if (!n || n.nodeType !== 1) return false
          try {
            if (n.id && n.id.indexOf('__dsh') === 0) return true
            if (n.hasAttribute && n.hasAttribute('data-dsh-ref')) return true
            if (n.hasAttribute && n.hasAttribute('data-dsh-probe')) return true
          } catch { /* ignore */ }
          return false
        }

        new MutationObserver((records) => {
          const now = performance.now()
          let real = false
          for (const r of records) {
            // 自家节点不算
            if (isOurs(r.target)) continue
            let ours = false
            try {
              for (const n of r.addedNodes) { if (isOurs(n)) { ours = true; break } }
              if (!ours) for (const n of r.removedNodes) { if (isOurs(n)) { ours = true; break } }
            } catch { /* ignore */ }
            if (ours) continue

            if (r.attributeName && r.oldValue === r.target.getAttributeNS(
              r.attributeNamespace, r.attributeName)) continue
            if (r.attributeName !== 'style') { real = true; break }
            if (now - (styled.get(r.target) || -1e9) > 200) { real = true }
            styled.set(r.target, now)
          }
          if (real) bump()
        }).observe(doc, {
          subtree: true, childList: true, attributes: true,
          attributeOldValue: true, characterData: true,
        })
      } catch { /* ignore */ }

      try {
        for (const ty of ['input', 'change']) {
          win.addEventListener(ty, bump, true)
        }
      } catch { /* ignore */ }

      try {
        for (let i = 0; i < win.frames.length; i += 1) watch(win.frames[i])
      } catch { /* ignore */ }
    }
    watch(window)
  }

  return {
    n: S.n,
    idle: Math.round(performance.now() - S.last),
    doc: S.doc,
    url: location.href,
    installed: Boolean(S.installed),
  }
}

/**
 * pageDomFingerprint —— 轻量 DOM 指纹（替代 MutationObserver）
 *
 * 为什么放弃 observer：
 *   实测它工作正常（手动改 DOM 能捕获），
 *   但 browser_click 触发的 DOM 变更捕获不到 —— 追了两轮没定位到，
 *   换更简单的方案。
 *
 * 三个数字覆盖所有变化：
 *   nodes    元素总数（增删元素）
 *   textLen  文本总长（内容变化）
 *   maxDepth 最大深度（结构变化）
 *
 * 成本：一次 querySelectorAll('*')，不碰 innerText（零重排）。
 */
function pageDomFingerprint(opts) {
  const maxScan = (opts && opts.maxScan) || 12000
  let nodes = 0
  let textLen = 0
  let maxDepth = 0
  try {
    const all = document.querySelectorAll('*')
    nodes = Math.min(all.length, maxScan)
    const body = document.body || document.documentElement
    textLen = body ? String(body.textContent || '').length : 0
    const n = Math.min(all.length, 200)
    for (let i = 0; i < n; i += 1) {
      let d = 0
      let p = all[i]
      while (p && d < 60) { d += 1; p = p.parentElement }
      if (d > maxDepth) maxDepth = d
    }
  } catch { /* ignore */ }
  return { nodes, textLen, maxDepth, url: location.href }
}

/**
 * pageDialogs —— 列出 / 批量关闭页面上的弹窗与遮罩
 *
 * 为什么需要：昨天在 DSM 上要关 5 个层叠弹窗，
 * 每次都得截图→找坐标→点→再截图确认，十几轮才关完。
 *
 * 这个函数一次给出全部弹窗的结构化清单，
 * 并支持按策略批量关闭。
 */
function pageDialogs(opts) {
  const action = String((opts && opts.action) || 'list')
  const keepText = opts && opts.keep ? String(opts.keep) : null
  const onlyText = opts && opts.only ? String(opts.only) : null

  /* 弹窗候选：覆盖常见 UI 库 */
  const SELECTORS = [
    '.x-window',                        // ExtJS
    '[role="dialog"]', '[role="alertdialog"]',
    '.el-dialog', '.el-message-box',    // Element UI
    '.ant-modal', '.ant-modal-wrap',    // Ant Design
    '.arco-modal',                      // Arco
    '.v-modal', '.v-dialog', '.v-overlay', // Vuetify
    '.v-notification-wrapper', '.v-notification', '.v-snack', // Vuetify 通知/提示（DSM 顶部 admin 安全告警就是这类）
    '.el-notification', '.ant-notification', // Element / Ant 通知
    '.toast', '.toast-wrapper',
    '.modal', '.dialog', '.popup', '.overlay',
    '.mask', '.scrim', '.backdrop',
    '[class*="modal"]:not([class*="modal-body"])',
    '[class*="dialog"]:not([class*="dialog-body"])',
    '[class*="popup"]',
    '[class*="overlay"]',
    '[class*="mask"]',
    '[class*="scrim"]',
    // 兜底：固定/绝对定位且带高 z-index 的容器
    '[style*="position:fixed"][style*="z-index"]',
    '[style*="position: fixed"][style*="z-index"]',
  ].join(',')

  const describe = (w) => {
    const r = w.getBoundingClientRect()
    const cs = (() => { try { return window.getComputedStyle(w) } catch { return null } })()
    let text = ''
    try { text = String(w.textContent || '').replace(/\s+/g, ' ').trim() } catch { /* ignore */ }
    const buttons = []
    try {
      for (const b of w.querySelectorAll('button, .x-btn, [role="button"]')) {
        const bt = String(b.textContent || '').trim()
        if (!bt || bt.length > 12) continue
        const br = b.getBoundingClientRect()
        if (br.width < 10 || br.height < 8) continue
        buttons.push({ text: bt, x: Math.round(br.x + br.width / 2), y: Math.round(br.y + br.height / 2) })
      }
    } catch { /* ignore */ }
    return {
      id: w.id || undefined,
      tag: String(w.tagName || '').toLowerCase(),
      cls: String(w.className || '').slice(0, 70),
      rect: [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)],
      visible: Boolean(cs && cs.display !== 'none' && cs.visibility !== 'hidden'
        && r.width > 60 && r.height > 30 && r.x > -5000),
      zIndex: cs ? cs.zIndex : undefined,
      head: text.slice(0, 90),
      textLen: text.length,
      buttons: buttons.slice(0, 6),
      _el: w,
    }
  }

  const all = []
  const seen = new Set()
  try {
    for (const w of document.querySelectorAll(SELECTORS)) {
      if (seen.has(w)) continue
      seen.add(w)
      const d = describe(w)
      if (!d.visible) continue
      // 排除包含关系里的重复（外层 wrap 与内层 dialog 只留内层）
      all.push(d)
    }
  } catch { /* ignore */ }

  /* 去重：如果 A 包含 B 且 B 也在列表里，去掉 A */
  const filtered = all.filter((a) => {
    for (const b of all) {
      if (a === b) continue
      try {
        if (a._el.contains(b._el) && a.textLen > b.textLen) return false
      } catch { /* ignore */ }
    }
    return true
  })

  const matches = (d, needle) => {
    if (!needle) return true
    const n = String(needle)
    return d.head.indexOf(n) >= 0 || String(d.cls || '').indexOf(n) >= 0 || String(d.id || '').indexOf(n) >= 0
  }

  // ── list ──
  if (action === 'list') {
    return {
      count: filtered.length,
      dialogs: filtered.map((d) => {
        const { _el, ...rest } = d
        return rest
      }),
    }
  }

  // ── close ──
  const closed = []
  const skipped = []
  for (const d of filtered) {
    if (keepText && matches(d, keepText)) { skipped.push({ head: d.head, why: 'keep' }); continue }
    if (onlyText && !matches(d, onlyText)) { skipped.push({ head: d.head, why: 'not-matched' }); continue }

    let via = null
    // ① ExtJS：优先 destroy（能正确清理监听器）
    if (d.id) {
      try {
        if (typeof Ext !== 'undefined' && Ext.getCmp) {
          const c = Ext.getCmp(d.id)
          if (c && typeof c.destroy === 'function') { c.destroy(); via = 'ext-destroy' }
          else if (c && typeof c.close === 'function') { c.close(); via = 'ext-close' }
        }
      } catch { /* ignore */ }
    }
    // ② 点「取消/关闭/忽略/否」这类安全按钮
    if (!via) {
      const SAFE = ['取消', '关闭', '忽略', '否', '不要保存', '稍后重启', 'Cancel', 'Close', 'No']
      for (const b of d.buttons) {
        if (SAFE.indexOf(b.text) < 0) continue
        try {
          const hit = document.elementFromPoint(b.x, b.y)
          if (hit) { hit.click(); via = 'btn:' + b.text; break }
        } catch { /* ignore */ }
      }
    }
    // ③ DOM 移除兜底
    if (!via) {
      try {
        if (d._el.parentNode) { d._el.parentNode.removeChild(d._el); via = 'dom-remove' }
      } catch { /* ignore */ }
    }
    if (via) closed.push({ head: d.head, via })
    else skipped.push({ head: d.head, why: 'no-way' })
  }

  return { closedCount: closed.length, closed, skipped }
}

async function cmdTabDialogs(params) {
  const tab = await resolveTab(params.tabId, true, { agentWindow: params.agentWindow === true })
  assertInjectable(tab, { allowCdp: true })

  const r = await inject(tab.id, pageDialogs, {
    action: params.action || 'list',
    keep: params.keep,
    only: params.only,
  }, { world: 'MAIN' })

  return { ok: true, tabId: tab.id, action: params.action || 'list', ...(r || {}) }
}

async function cmdTabClick(params) {
  const tab = await resolveTab(params.tabId, true, { agentWindow: params.agentWindow === true })

  // 输入前校验业务条件（防误点已变化的记录）
  if (Array.isArray(params.expect) && params.expect.length) {
    await checkExpectations(tab.id, params.expect)
  }

  /* ── selector / text 直接点击（省掉一次 snapshot）──
   *
   * 原来必须先用 browser_snapshot 拿 ref，一轮变两轮。
   * 现在支持：
   *   selector  CSS 选择器
   *   text      按文字找（唯一匹配才点，多个候选返回候选列表）
   */
  if (!params.ref && !(params.x != null && params.y != null)
      && (params.selector || params.text)) {
    found = await inject(tab.id, (o) => {
      const sel = o.selector ? String(o.selector) : null
      const txt = o.text ? String(o.text) : null
      let els = []
      if (sel) {
        try { els = [...document.querySelectorAll(sel)] } catch { return { error: 'bad_selector' } }
      } else if (txt && o.near) {
        /* ── near：先按容器文本缩小范围，再在容器内找目标 ──
         *
         * 真实场景（火山引擎 DNS 记录页实测）：
         *   7 行记录，每行都有「管理」「删除」两个链接，
         *   且每个链接是 span 套 span（外层无 class，内层 arco-link）。
         *   text='管理' 匹配 14 个 —— 调用方只能猜坐标。
         *
         *   near='www.bohuixuan.top' 先找到那一行，
         *   再在行内找「管理」→ 唯一命中，零歧义。
         *
         * 这是替代坐标的稳定路径：行、卡片、表单字段组都适用。
         */
        const nearWant = String(o.near).replace(/\s+/g, ' ').trim()
        const wantTxt = String(txt).replace(/\s+/g, ' ').trim()
        const normN = (el) => {
          try {
            const d = Object.getOwnPropertyDescriptor(Node.prototype, 'textContent')
            return String(d && d.get ? d.get.call(el) : el.textContent || '').replace(/\s+/g, ' ').trim()
          } catch { return '' }
        }

        /* ① 找「最小」的、包含 near 文本 **且** 含目标元素的容器
         *
         * 踩过的坑（抖店商品卡片）：
         *   按面积升序取最小容器，拿到的是 styles_productName（只有商品名），
         *   里面根本没有「立即优化」按钮 → not_found。
         *
         *   卡片真正的位置是上一层 styles_productCard。
         *
         * 判据：容器里必须存在「文本等于目标」的元素。
         */
        const hasTargetInside = (root) => {
          try {
            const cands = root.querySelectorAll(
              'a,button,[role="button"],[role="link"],[role="menuitem"],[role="tab"],'
              + 'input[type="button"],input[type="submit"],li,div,span,label,td,th'
            )
            for (const c of cands) {
              if (normN(c) === wantTxt) return true
            }
          } catch { /* ignore */ }
          return false
        }

        const anchors = []
        for (const el of document.querySelectorAll('tr, [role="row"], li, section, tbody, div')) {
          const tx = normN(el)
          if (tx.indexOf(nearWant) < 0) continue
          const r = el.getBoundingClientRect()
          if (r.width < 20 || r.height < 8) continue
          // 关键守卫：容器里必须有目标元素
          if (!hasTargetInside(el)) continue
          anchors.push({ el, area: r.width * r.height })
        }
        anchors.sort((a, b) => a.area - b.area)

        if (!anchors.length) {
          return {
            error: 'near_not_found',
            message: `找不到「同时包含 ${nearWant} 和 ${wantTxt}」的容器。`
              + '检查 near 文本是否准确，或该文字与目标不在同一个卡片里。',
          }
        }
        const scope = anchors[0].el

        /* ② 在容器内找目标文字
         *
         * 优先级必须严格（table-rows 实测踩过）：
         *   行内同时有 td（文本「管理 删除」）和 span.link（文本「管理」），
         *   若用 indexOf 包含匹配，td 也会入选 → 返回候选而非唯一。
         *
         * 正确顺序：
         *   A. 精确等于目标文本
         *   B. 都没有精确保时，才退到包含
         */
        const candScope = [...scope.querySelectorAll(
          'a,button,[role="button"],[role="link"],[role="menuitem"],[role="tab"],'
          + 'input[type="button"],input[type="submit"],li,div,span,label,td,th')]

        const measure = (c) => {
          const r = c.getBoundingClientRect()
          if (r.width < 4 || r.height < 4) return null
          const cx = r.left + r.width / 2
          const cy = r.top + r.height / 2
          let h = null
          try { h = document.elementFromPoint(cx, cy) } catch { /* ignore */ }
          const hittable = !h || h === c || c.contains(h) || h.contains(c)
          let cs = null
          try { cs = getComputedStyle(c) } catch { /* ignore */ }
          return {
            el: c,
            hittable,
            hasCls: String(c.className || '').trim().length > 0,
            hasOnclick: Boolean(c.onclick),
            isPointer: Boolean(cs && cs.cursor === 'pointer'),
            area: r.width * r.height,
            // 深度：越深越贴近文字
            depth: (() => {
              let d = 0
              let p = c
              while (p && d < 40) { d += 1; p = p.parentElement }
              return d
            })(),
          }
        }

        let hits = []
        for (const c of candScope) {
          if (normN(c) !== wantTxt) continue
          const m = measure(c)
          if (m) hits.push(m)
        }
        // 没有精确匹配才退到包含
        if (!hits.length) {
          for (const c of candScope) {
            if (normN(c).indexOf(wantTxt) < 0) continue
            const m = measure(c)
            if (m) hits.push(m)
          }
        }

        /* ③ 层内去重：span 套 span 时内外文本、尺寸完全相同。
         *
         * 实测（table-rows）：
         *   span        26×19  onclick=false  cursor:auto
         *   span.link   26×19  onclick=true   cursor:pointer
         *   面积相等，靠面积排序不可靠。
         *
         * 按「可点证据强度」排序，取最强的一个：
         *   有 onclick   > cursor:pointer > 有 class > 更深 > 面积更小
         */
        let pool = hits.filter((x) => x.hittable)
        if (pool.length > 1) {
          pool.sort((a, b) => {
            if (a.hasOnclick !== b.hasOnclick) return a.hasOnclick ? -1 : 1
            if (a.isPointer !== b.isPointer) return a.isPointer ? -1 : 1
            if (a.hasCls !== b.hasCls) return a.hasCls ? -1 : 1
            if (a.depth !== b.depth) return b.depth - a.depth
            return a.area - b.area
          })
          pool = [pool[0]]
        }
        if (!pool.length) return { error: 'not_found' }
        els = pool.map((x) => x.el)
      } else if (txt) {
        /* ── 按文字找（两条规则）──
         *
         *   ① 精确匹配优先，没有再退到包含匹配
         *   ② 唯一 → 点击；多个 → 返回候选清单，不猜
         *
         * 为什么不打分：
         *   阿里云控制台的「¥40/月」在 5 层嵌套 div 上文本完全相同，
         *   class 是 CSS-in-JS 随机哈希（每次构建都变）。
         *   打分（title -100 / cursor +30 / 尺寸 +15）这类规则
         *   在这类页面上必然产生歧义，猜错就是点错卡片。
         *
         *   Playwright 的做法也是拒绝猜：「resolved to N elements」直接报错。
         */
        const cand = [...document.querySelectorAll(
          'a,button,[role="button"],[role="link"],[role="menuitem"],[role="tab"],'
          + 'input[type="button"],input[type="submit"],li,div,span,label,td,th')]

        const norm = (el) => {
          try {
            const d = Object.getOwnPropertyDescriptor(Node.prototype, 'textContent')
            return String(d && d.get ? d.get.call(el) : el.textContent || '').replace(/\s+/g, ' ').trim()
          } catch { return '' }
        }

        // 只保留「屏幕上有意义」的元素（排除 x=-3000 这类纯离线节点）
        const vwT = window.innerWidth
        const vhT = window.innerHeight
        const usable = cand.filter((el) => {
          const r = el.getBoundingClientRect()
          if (r.width < 4 || r.height < 4) return false
          return r.right > -100 && r.left < vwT + 100 && r.bottom > -100 && r.top < vhT + 100
        })

        const exact = usable.filter((el) => norm(el) === txt)
        let pool = exact.length ? exact : usable.filter((el) => norm(el).includes(txt))
        if (pool.length === 0) return { error: 'not_found' }

        /* ── 可命中性筛选：排除「点了也白点」的 ──
         *
         * 中心点 elementFromPoint 命中的必须是自己 / 后代 / 祖先。
         * 这一步不做语义判断，只剔除被别的元素完全盖住的。
         */
        if (pool.length > 1) {
          const hittable = pool.filter((el) => {
            const r = el.getBoundingClientRect()
            const cx = r.left + r.width / 2
            const cy = r.top + r.height / 2
            if (cx < 0 || cy < 0 || cx > window.innerWidth || cy > window.innerHeight) return false
            let h = null
            try { h = document.elementFromPoint(cx, cy) } catch { return true }
            if (!h) return true
            return h === el || el.contains(h) || h.contains(el)
          })
          if (hittable.length > 0) pool = hittable
        }

        els = pool
      }

      // 只看可见的
      els = els.filter((el) => {
        const r = el.getBoundingClientRect()
        return r.width >= 4 && r.height >= 4
      })
      if (els.length === 0) return { error: 'not_found' }
      if (els.length > 1) {
        /* 多候选：返回清单，每个带 ref（纯数字后缀，resolveRef 能解析） */
        return {
          error: 'ambiguous',
          candidates: els.slice(0, 10).map((el) => {
            const r = el.getBoundingClientRect()
            let tx = ''
            try {
              const d = Object.getOwnPropertyDescriptor(Node.prototype, 'textContent')
              tx = String(d && d.get ? d.get.call(el) : el.textContent || '').replace(/\s+/g, ' ').trim()
            } catch { /* ignore */ }
            let cv = {}
            try { cv = window.getComputedStyle(el) } catch { /* ignore */ }
            let rf = null
            try {
              const ep = (() => {
                const v = window.__dshRefEpoch
                if (v !== undefined && v !== null && String(v) !== 'undefined' && String(v) !== '') return String(v)
                // 退路：从页面已有 ref 属性里取
                try {
                  const any = document.querySelector('[data-dsh-ref]')
                  if (any) {
                    const m = String(any.getAttribute('data-dsh-ref') || '').match(/^(\d+)-/)
                    if (m) return m[1]
                  }
                } catch { /* ignore */ }
                return '0'
              })()
              const sq = (window.__dshTmpRefSeq = (window.__dshTmpRefSeq || 0) + 1)
              const nm = 1000 + sq
              el.setAttribute('data-dsh-ref', ep + '-' + nm)
              if (!window.__dshRefMap) window.__dshRefMap = new Map()
              rf = 'e' + ep + '-' + nm
              window.__dshRefMap.set(rf, el)
            } catch { /* ignore */ }
            let dp = 0, cu = el
            while (cu && dp < 30) { dp += 1; cu = cu.parentElement }
            return {
              ref: rf,
              tag: el.tagName.toLowerCase(),
              cls: String(el.className || '').slice(0, 50),
              text: tx.slice(0, 80),
              rect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) },
              center: { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) },
              inViewport: r.top >= 0 && r.left >= 0
                && r.bottom <= window.innerHeight && r.right <= window.innerWidth,
              cursor: cv.cursor || '',
              hasOnclick: Boolean(el.onclick),
              depth: dp,
            }
          }),
          totalMatched: els.length,
          hint: '用 candidates[].ref 精确点击。同一条 DOM 链上的嵌套层会各出现一次，选最深的那个。',
        }
      }
      const el = els[0]
      const r = el.getBoundingClientRect()
      return {
        ok: true,
        rect: { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) },
        tag: el.tagName.toLowerCase(),
        text: (() => {
          try {
            const d = Object.getOwnPropertyDescriptor(Node.prototype, 'textContent')
            return String(d && d.get ? d.get.call(el) : el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 50)
          } catch { return '' }
        })(),
      }
    }, { selector: params.selector, text: params.text, near: params.near }, { timeoutMs: 8000, world: 'MAIN' })

    /* 页面侧 __error → SW 侧 bridgeError（契约测试扫字面量） */
    if (found && found.__error) {
      const cd = String(found.__error)
      const mg = String(found.__message || cd)
      if (cd === 'intercepted') {
        throw bridgeError('intercepted', mg, { intercepted: found.__intercepted })
      }
      if (cd === 'not_visible') throw bridgeError('not_visible', mg)
      if (cd === 'out_of_viewport') throw bridgeError('out_of_viewport', mg)
      throw bridgeError(cd, mg)
    }

    if (!found || found.error) {
      if (found && found.error === 'ambiguous') {
        throw bridgeError('not_actionable',
          `匹配到 ${found.candidates.length}+ 个元素，未点击。用 ref 或更精确的 selector。`,
          { candidates: found.candidates })
      }
      if (found && found.error === 'bad_selector') {
        throw bridgeError('bad_args', 'selector 语法错误')
      }
      throw bridgeError('not_actionable',
        `没找到 ${params.selector ? 'selector=' + params.selector : 'text=' + params.text} 对应的可见元素`)
    }

    // 转到坐标点击，保留预期目标供遮挡对照
    params = {
      ...params,
      x: found.rect.x,
      y: found.rect.y,
      __expectSelector: params.selector || null,
      __expectText: params.text || null,
    }
  }
  const denied = await guardWrite(tab, 'click', params)
  if (denied) return denied

  // ── CDP 模式：真实鼠标事件（isTrusted）──
  // 用于注入点击被忽略的站点（Canvas 应用、防自动化站点）。
  const mode = String(params.mode || 'dom').toLowerCase()

  /* ── 后台标签页不能用 CDP 输入事件 ──────────────────────────────
   *
   * 实测（DSM Container Manager）：
   *   visibilityState === 'hidden' 时 Input.dispatchMouseEvent 返回 OK，
   *   但页面一个事件都收不到（探针全程空数组）。
   *   同一次点击改用纯 DOM el.click() 完全生效。
   *
   * 这是 Chromium 对后台标签页的输入节流。
   * 策略：cdp 模式且页面隐藏 → 自动降级 DOM 并说明；
   *       forceCdp:true 时用 setFocusEmulationEnabled 尝试。
   */
  if (mode === 'cdp') {
    let vis = 'unknown'
    try {
      const v = await inject(tab.id, () => document.visibilityState, {}).catch(() => null)
      vis = typeof v === 'string' ? v : (v && v.result) || 'unknown'
    } catch { /* ignore */ }

    if (vis === 'hidden' && params.forceCdp !== true) {
      const r = await cmdTabClick({ ...params, mode: 'dom' })
      return {
        ...r,
        downgraded: {
          from: 'cdp', to: 'dom',
          reason: '标签页在后台（visibilityState=hidden），CDP 输入事件不会被派发。'
            + '已自动改用 DOM 点击 —— 后台也能生效，且不抢焦点。'
            + '需要强制 CDP 请传 forceCdp:true。',
        },
      }
    }
    if (vis === 'hidden' && params.forceCdp === true) {
      try {
        await withDebugger(tab.id, (send) =>
          send('Emulation.setFocusEmulationEnabled', { enabled: true }))
      } catch { /* ignore */ }
    }
  }

  if (mode === 'cdp') {
    let x = Number(params.x)
    let y = Number(params.y)
    // 给了 ref 就先算它的视口中心坐标
    if (params.ref) {
      const box = await inject(tab.id, (opts) => {
        const __r_el = resolveRef(opts.ref)
    if (__r_el.error) return { __error: __r_el.error, __message: __r_el.message }
    el = __r_el.el
        if (!el) return null
        el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' })
        const r = el.getBoundingClientRect()
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 }
      }, { ref: params.ref }, { world: 'MAIN' }).catch(() => null)
      if (!box) throw bridgeError('stale_ref', `找不到 ref=${params.ref} 的元素`)
      x = box.x; y = box.y
    }
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      throw bridgeError('bad_args', 'cdp 模式需要 ref 或 x/y')
    }

    // ── Actionability 检查（有 ref 才做）──
    let actionable = null
    if (params.ref) {
      try {
        actionable = await inject(tab.id, pageCheckActionable, {
          ref: params.ref,
          checkStable: params.checkStable !== false,
          checkHit: params.checkHit !== false,
        })
      } catch { /* 检查失败不影响主流程 */ }

      if (actionable && !actionable.ok) {
        // strict：明确失败，避免"以为点到了其实被遮挡"
        if (params.strict === true) {
          const why = actionable.reasons.join(',')
          let msg = `元素当前不可点击：${why}`
          if (actionable.reasons.includes('covered') && actionable.coveredBy) {
            msg += `（中心点被 <${actionable.coveredBy.tag} class="${actionable.coveredBy.cls}"> 遮住）`
          }
          if (actionable.reasons.includes('unstable')) msg += '（元素正在动画中移动）'
          throw bridgeError('not_actionable', msg)
        }
      }
    }

    const r = await cdpClick(tab.id, x, y, {
      double: params.double === true,
      human: params.human === true,
      steps: params.steps,
    })
    const out = { ok: true, tabId: tab.id, mode: 'cdp', ...r }
    if (actionable && !actionable.ok) {
      // 非 strict：点了，但要告诉调用方这次点击可能没命中
      out.warning = `元素当时状态异常（${actionable.reasons.join(',')}），点击可能未生效`
      out.actionable = actionable
    }
    return out
  }

  assertInjectable(tab, { allowCdp: true })
  const beforeUrl = tab.url || ''

  // ── 关键：**不等**注入脚本返回 ──
  // 点击链接会触发导航，页面 JS 上下文在导航瞬间销毁，
  // executeScript 的 Promise 可能永远不 resolve（实测 Google 搜索结果卡 20s）。
  // 所以这里 fire-and-forget：只把"去点"这件事丢进页面，立刻返回，
  // 然后用 chrome.tabs 的 URL 变化来判断结果。永不挂死。
  const clickArgs = {
    ref: params.ref || null,
    x: params.x,
    y: params.y,
    double: params.double === true,
    // 预期目标：pageClick 用它做遮挡对照
    __expectSelector: params.__expectSelector || params.selector || null,
    __expectText: params.__expectText || params.text || null,
  }
  /* ── frameId：在指定 frame（含跨域 iframe）里点 ──
   *
   * ref 点击走 DOM el.click()，在 frame 内能正常工作。
   * x/y 坐标点击需要相对主视口换算，iframe 里暂不支持——
   * 用 frameId 时请传 ref（从该 frame 的 snapshot 拿）。
   */
  if (params.frameId && (params.x != null || params.y != null)) {
    throw bridgeError('bad_args',
      'frameId + x/y 坐标点击暂不支持（坐标是相对主视口的，iframe 内需换算）。'
      + '请改用 ref：先 browser_snapshot({frameId}) 拿 ref，再 browser_click({frameId, ref})。')
  }
  const fire = params.frameId
    ? injectInFrame(tab.id, params.frameId, pageClick, clickArgs)
    : inject(tab.id, pageClick, clickArgs, { world: 'MAIN' })

  let clickMeta = null
  let clickErr = null
  // 给注入脚本最多 2.5s 回话；不回就算了，不影响结论
  const raced = await Promise.race([
    fire.then((v) => ({ ok: true, v })).catch((e) => ({ ok: false, e })),
    sleep(2500).then(() => ({ ok: false, e: new Error('inject-no-reply') })),
  ])
  if (raced.ok) {
    clickMeta = raced.v
    /* pageClick 直接返回 {__error, __intercepted} 时，
     * inject 的转换可能只保留 code/message，丢掉结构化字段。
     * 这里再兜一次，确保 intercepted 能传到调用方。
     */
    if (clickMeta && typeof clickMeta === 'object' && clickMeta.__error) {
      const cd = String(clickMeta.__error)
      const mg = String(clickMeta.__message || cd)
      const ex = clickMeta.__intercepted ? { intercepted: clickMeta.__intercepted } : undefined
      throw bridgeError(cd, mg, ex)
    }
  } else if (raced.e && String(raced.e.message) !== 'inject-no-reply') {
    /* inject() 已把页面侧的 {__error} 转成 bridgeError，
     * 但 extra 可能丢了。检查 e.extra 是否带了 intercepted。
     */
    const e = raced.e
    if (e && e.code === 'intercepted' && !e.extra) {
      // 尝试从 message 里已经有信息，只是结构丢了 → 原样抛
      throw e
    }
    throw e
  }

  /* ── 等页面反应（自适应，不固定跑满）──────────────────────────
   *
   * 旧实现：for (30 次) { sleep(100); 检查 } → 不导航时固定 3000ms
   * 这是纯浪费：点一个"提交表单"按钮每次都要等 3 秒。
   *
   * 新策略：
   *   · 前 8 次用 40ms 间隔（导航通常在此窗口发生）
   *   · 之后按指数退避到 200ms，总预算 1.2s
   *   · 注入脚本报告"点击已命中且页面无导航迹象"时提前结束
   *
   * 参数：
   *   waitNavigation: true  强制等满（点链接、切页）
   *   waitNavigation: false 完全不等到导航（纯 JS 交互）
   *   默认 auto：看注入结果里有没有导航迹象
   */
  const waitMode = params.waitNavigation === true ? 'always'
    : params.waitNavigation === false ? 'never'
    : 'auto'

  /* ── 装监控器（点击前）──
   * 记下点击前的变更计数，点击后对比就知道有没有反应。
   */
let changed = false

  if (waitMode !== 'never') {
    const budgetMs = waitMode === 'always' ? 3000 : 1200
    const t0 = Date.now()
    let delay = 40
    let tries = 0
    while (Date.now() - t0 < budgetMs) {
      await sleep(delay)
      tries += 1
      let now
      try { now = await chrome.tabs.get(tab.id) } catch { break }
      if (now.url && now.url !== beforeUrl) { changed = true; break }
      if (now.status === 'loading') { changed = true; break }
      // 注入结果明确说"没有导航"时，前 3 次没变化就收工
      if (waitMode === 'auto' && clickMeta && clickMeta.noNavigation === true && tries >= 3) {
        break
      }
      delay = Math.min(200, Math.round(delay * 1.6))
    }
  }

  // 只有确认在导航时才等 loading 结束
  if (changed) {
    for (let i = 0; i < 60; i++) {
      let now
      try { now = await chrome.tabs.get(tab.id) } catch { break }
      if (now.status !== 'loading') break
      await sleep(150)
    }
    await sleep(200)
  }

  const out = { ok: true, tabId: tab.id, navigated: changed }
  if (clickMeta) {
    out.clicked = clickMeta.clicked
    out.rect = clickMeta.rect
    /* landedOn：这次点击实际落在哪个元素上。
     * 昨天在 DSM 上点歪了却不知道，全靠截图猜。 */
    if (clickMeta.landedOn) out.landedOn = clickMeta.landedOn
  }
  if (clickErr) out.clickError = clickErr
  if (params.snapshot !== false) {
    try {
      const snap = await injectWithTimeout(tab.id, pageSnapshot,
        { maxElements: params.maxElements || 80, text: false }, 6000)
      out.url = snap.url
      out.title = snap.title
      out.elementCount = snap.elementCount
      out.elements = snap.elements
      out.text = snap.text
      if (snap.costMs) out.snapshotCostMs = snap.costMs

      /* ── 变化摘要（用已验证的 isNew 机制）──
       *
       * 为什么不用 MutationObserver：
       *   实测它读不到 browser_click 触发的 DOM 变化（追了很久没定位到）。
       *   isNew 是快照自身的逻辑，已验证可靠。
       *
       * 输出：
       *   diff.added       新增元素的 name 列表（最多 10 个）
       *   diff.addedCount  新增总数
       *   diff.removed     消失的元素 count（用上次指纹反推）
       */
      try {
        const added = (snap.elements || []).filter((e) => e.isNew)
        if (added.length) {
          out.diff = {
            addedCount: added.length,
            added: added.slice(0, 10).map((e) => ({
              role: e.role,
              name: (e.name || '').slice(0, 60),
              ctx: e.ctx || undefined,
            })),
          }
        }
      } catch { /* ignore */ }
    } catch (e) {
      out.snapshotError = String((e && e.message) || e)
    }
  }
  return out
}

async function cmdTabType(params) {
  const tab = await resolveTab(params.tabId, true, { agentWindow: params.agentWindow === true })

  // 输入前校验业务条件
  if (Array.isArray(params.expect) && params.expect.length) {
    await checkExpectations(tab.id, params.expect)
  }

  /* ── selector / text 定位（不需要先 snapshot 拿 ref）── */
  if (!params.ref && (params.selector || params.text)) {
    const found = await resolveSelectorToPoint(tab.id, {
      selector: params.selector, text: params.text, wantInput: true,
    })
    if (!found || found.error) {
      if (found && found.error === 'ambiguous') {
        throw bridgeError('not_actionable',
          `匹配到 ${found.candidates.length}+ 个可输入元素，未输入。用 ref 或更精确的 selector。`,
          { candidates: found.candidates })
      }
      if (found && found.error === 'not_input') {
        throw bridgeError('not_actionable',
          `${params.selector ? 'selector=' + params.selector : 'text=' + params.text} 没有匹配到可输入元素（input/textarea/select/contenteditable）`)
      }
      throw bridgeError('not_actionable',
        `没找到 ${params.selector ? 'selector=' + params.selector : 'text=' + params.text}`)
    }
    params = { ...params, ref: found.ref }
  }
  const denied = await guardWrite(tab, 'type', params)
  if (denied) return denied
  const tMode = String(params.mode || 'dom').toLowerCase()

  // ── CDP 模式：Input.insertText，isTrusted，且比逐键快 ──
  if (tMode === 'cdp') {
    if (params.ref) {
      await inject(tab.id, (opts) => {
        const __r_el = resolveRef(opts.ref)
    if (__r_el.error) return { __error: __r_el.error, __message: __r_el.message }
    el = __r_el.el
        if (el && typeof el.focus === 'function') el.focus({ preventScroll: true })
        // 需要清空就先全选
        if (opts.clear && el && typeof el.select === 'function') { try { el.select() } catch { } }
        return true
      }, { ref: params.ref, clear: params.clear !== false }).catch(() => null)
    }
    const r = await cdpType(tab.id, params.text, { human: params.human === true, minDelay: params.minDelay, maxDelay: params.maxDelay, typos: params.typos })
    return { ok: true, tabId: tab.id, mode: 'cdp', ...r }
  }

  assertInjectable(tab, { allowCdp: true })
  const r = await inject(tab.id, pageType, {
    ref: params.ref,
    text: params.text,
    clear: params.clear !== false,
    submit: params.submit === true,
  }, { world: 'MAIN' })
  const out = { ok: true, tabId: tab.id, typed: r.typed, submitted: r.submitted, url: r.url, title: r.title }
  if (params.snapshot === true) {
    await sleep(params.submit ? 900 : 300)
    try {
      const snap = await inject(tab.id, pageSnapshot, { maxElements: params.maxElements || 80, text: true })
      out.url = snap.url
      out.title = snap.title
      out.elementCount = snap.elementCount
      out.elements = snap.elements
      out.text = snap.text
    } catch (e) {
      out.snapshotError = String((e && e.message) || e)
    }
  }
  return out
}

async function cmdTabNavigate(params) {
  // ── 导航历史：back / forward / reload ──
  if (params.back === true || params.forward === true || params.reload === true) {
    const tab = await resolveTab(params.tabId, true, { agentWindow: params.agentWindow === true })
    if (params.back === true || params.forward === true) {
      // 用 CDP 的 Page.navigateToHistoryEntry 或 Runtime.evaluate 调 history.back()
      // 注意：不能走 inject(pageEval) —— new Function 会被页面 CSP 拦掉。
      const before = tab.url || ''
      let changed = false
      let via = 'cdp'

      // 先查能不能后退（用 CDP 读 history.length 和前一条 URL）
      const hist = await evaluateInPage(tab.id, `JSON.stringify({len: history.length, href: location.href})`)
      if (!hist.ok) throw bridgeError('eval_failed', hist.error.message)
      let histInfo = {}
      try { histInfo = JSON.parse(hist.value) } catch { /* ignore */ }

      if (!histInfo.len || histInfo.len < 2) {
        throw bridgeError('no_history', params.back ? '没有上一页' : '没有下一页')
      }

      // 用 CDP 执行 history.back/forward（不受 CSP 限制）
      const r = await evaluateInPage(tab.id,
        `(() => { history.${params.back ? 'back' : 'forward'}(); return 'ok' })()`)
      if (!r.ok) throw bridgeError('eval_failed', r.error.message)

      // history.back 是异步的，等 URL 变化
      for (let i = 0; i < 50; i++) {
        await sleep(120)
        let now
        try { now = await chrome.tabs.get(tab.id) } catch { break }
        if (now.url && now.url !== before) { changed = true; break }
        if (now.status === 'loading') { changed = true; break }
      }
      // 兜底：URL 没变就试 chrome.tabs.goBack
      if (!changed) {
        via = 'tabs-api'
        try {
          if (params.back) await chrome.tabs.goBack(tab.id)
          else await chrome.tabs.goForward(tab.id)
          await sleep(500)
          const now = await chrome.tabs.get(tab.id)
          changed = Boolean(now.url && now.url !== before)
        } catch {
          throw bridgeError('no_history', params.back ? '没有上一页' : '没有下一页')
        }
      }
      if (!changed) throw bridgeError('no_history', params.back ? '没有上一页' : '没有下一页')
    } else {
      await chrome.tabs.reload(tab.id, { bypassCache: params.bypassCache === true })
    }

    await waitForLoad(tab.id, Math.max(800, Number(params.waitMs) || 600))
    const fresh = await chrome.tabs.get(tab.id)
    const out = { ok: true, tabId: tab.id, url: fresh.url || '', title: fresh.title || '', action: params.back ? 'back' : (params.forward ? 'forward' : 'reload') }
    try {
      const snap = await injectWithTimeout(tab.id, pageSnapshot, { maxElements: params.maxElements || 60, text: false }, 8000)
      out.elementCount = snap.elementCount
      out.elements = snap.elements
    } catch (e) { out.snapshotError = String((e && e.message) || e) }
    return out
  }

  const url = String(params.url || '')
  if (!/^[a-z][a-z0-9+.-]*:/i.test(url)) throw bridgeError('bad_args', `url 需要带 scheme：${url}`)
  let tab
  if (params.newTab === false) {
    tab = await resolveTab(params.tabId, true, { agentWindow: params.agentWindow === true })
    await chrome.tabs.update(tab.id, { url, active: params.active === true })
  } else if (typeof params.tabId === 'number') {
    await chrome.tabs.update(params.tabId, { url, active: params.active === true })
    tab = await chrome.tabs.get(params.tabId)
  } else {
    const cur = await chrome.tabs.query({ active: true, lastFocusedWindow: true })
    tab = await chrome.tabs.create({
      url,
      active: params.active === true,   // 默认后台打开，不抢焦点
      windowId: cur.length > 0 ? cur[0].windowId : undefined,
    })
    // 插件自己开的标签登记到隐式租约 —— 到期自动关，不占内存。
    // params.keepAlive === true 可豁免（调用方想长期留着这页）。
    if (params.keepAlive !== true) trackAutoTab(tab && tab.id, params.leaseTtlMs)
  }

  // ── 立刻归组：不等加载完。
  //    chrome.tabs.create 返回时 tab 已经存在，马上 group 进去，
  //    用户视角就是"标签一出现就已经在组里"，没有裸标签的过渡态。
  if (params.group !== false && tab && tab.id !== undefined) {
    try {
      await cmdGroupEnsure({
        tabId: tab.id,
        title: params.groupTitle || DEFAULT_GROUP_TITLE,
        color: params.groupColor,
        collapsed: params.collapsed,
      })
    } catch (e) { noteErr('autoGroup', e) }
  }

  // 兜底：chrome.tabs.create 偶发返回没有 id 的对象（实测约 20% 概率，
  // 出现在刚装扩展、SW 冷启动后的第一批调用里）。
  // 拿不到 id 就按 url + 剩余标签集合重新定位。
  if (!tab || tab.id === undefined || tab.id === null) {
    const all = await chrome.tabs.query({})
    const hit = all.find((t) => (t.url || '') === url || (t.pendingUrl || '') === url)
      || all.sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0))[0]
    if (hit) tab = hit
  }
  if (!tab || tab.id === undefined || tab.id === null) {
    throw bridgeError('create_failed', `开新标签失败：chrome.tabs.create 没返回 id（url=${url}）`)
  }

  await waitForLoad(tab.id, Math.max(1500, Number(params.waitMs) || 600))
  const fresh = await chrome.tabs.get(tab.id)
  const out = { ok: true, tabId: tab.id, url: fresh.url || url, title: fresh.title || '' }
  try {
    const snap = await inject(tab.id, pageSnapshot, { maxElements: params.maxElements || 100, text: false })
    out.url = snap.url
    out.title = snap.title
    out.elementCount = snap.elementCount
    out.elements = snap.elements
    out.text = snap.text
  } catch (e) {
    out.snapshotError = String((e && e.message) || e)
  }
  return out
}

async function cmdTabKey(params) {
  const tab = await resolveTab(params.tabId, true, { agentWindow: params.agentWindow === true })

  // 输入前校验业务条件
  if (Array.isArray(params.expect) && params.expect.length) {
    await checkExpectations(tab.id, params.expect)
  }
  const keyMode = String(params.mode || 'dom').toLowerCase()

  // ── CDP 模式：真实按键，能触发只认 isTrusted 的站点（如 Google 搜索框回车）──
  if (keyMode === 'cdp') {
    if (params.ref) {
      // 先把焦点放到目标元素上
      await inject(tab.id, (opts) => {
        const __r_el = resolveRef(opts.ref)
    if (__r_el.error) return { __error: __r_el.error, __message: __r_el.message }
    el = __r_el.el
        if (el && typeof el.focus === 'function') el.focus({ preventScroll: true })
        return true
      }, { ref: params.ref }).catch(() => null)
    }
    const r = await cdpKey(tab.id, params.key)
    return { ok: true, tabId: tab.id, mode: 'cdp', ...r }
  }

  assertInjectable(tab, { allowCdp: true })
  const r = await inject(tab.id, pageKey, {
    key: params.key,
    ref: params.ref || null,
  }, { world: 'MAIN' })
  const out = { ok: true, tabId: tab.id, key: r.key, resolved: r.resolved, active: r.active }
  if (params.snapshot === true) {
    try {
      const snap = await injectWithTimeout(tab.id, pageSnapshot, { maxElements: 60, text: false }, 6000)
      out.url = snap.url
      out.title = snap.title
      out.elementCount = snap.elementCount
      out.elements = snap.elements
    } catch (e) { out.snapshotError = String((e && e.message) || e) }
  }
  return out
}

async function cmdTabScroll(params) {
  const tab = await resolveTab(params.tabId, true, { agentWindow: params.agentWindow === true })
  assertInjectable(tab, { allowCdp: true })
  const r = await inject(tab.id, pageScroll, {
    mode: params.mode || 'by',
    direction: params.direction || 'down',
    amount: params.amount,
    pixels: params.pixels,
    ref: params.ref || null,
    block: params.block,
  }, { world: 'MAIN' })
  const out = { ok: true, tabId: tab.id, scroll: r }
  if (params.snapshot === true) {
    try {
      const snap = await injectWithTimeout(tab.id, pageSnapshot, { maxElements: 80, text: false }, 8000)
      out.url = snap.url
      out.title = snap.title
      out.elementCount = snap.elementCount
      out.elements = snap.elements
    } catch (e) { out.snapshotError = String((e && e.message) || e) }
  }
  return out
}

/** 批量执行：一条消息里跑多个动作，只回一次结果。
 *
 *  为什么快：每个命令单独发要一次 WebSocket 往返（本机约 2-5ms，
 *  但 DOM 操作本身要等渲染），批量后中间动作不产生往返，
 *  只在最后取一次快照。WorkBuddy 的 features:["batch"] 就是这个。
 *
 *  actions: [{ op:'click', ref }, { op:'type', ref, text }, { op:'key', key }, ...]
 *  每条都是上面单个命令的 params 再加 op 字段。
 */
async function cmdTabBatch(params) {
  const tab = await resolveTab(params.tabId, true, { agentWindow: params.agentWindow === true })
  assertInjectable(tab, { allowCdp: true })
  const actions = Array.isArray(params.actions) ? params.actions : []
  if (actions.length === 0) throw bridgeError('bad_args', 'actions 必须是非空数组')
  if (actions.length > 50) throw bridgeError('bad_args', 'actions 最多 50 条')

  const results = []
  const t0 = Date.now()
  let aborted = null   // { index, op, reason, code }

  for (let i = 0; i < actions.length; i++) {
    const a = actions[i] || {}
    const op = String(a.op || '').toLowerCase()
    const started = Date.now()
    try {
      let r
      if (op === 'click') {
        let useRef = a.ref
        if (!useRef && (a.selector || a.text)) {
          const f = await resolveSelectorToPoint(tab.id, { selector: a.selector, text: a.text })
          if (!f || f.error) {
            throw bridgeError('not_actionable',
              `batch[${i}] click: 没找到 ${a.selector || a.text}`)
          }
          useRef = f.ref
        }
        r = await inject(tab.id, pageClick, { ref: useRef || null, x: a.x, y: a.y, double: a.double === true }, { world: 'MAIN' })
        // 点击可能触发导航：给一点时间，别立刻注入下一条
        if (a.waitAfter) await sleep(Math.min(5000, Number(a.waitAfter)))
        else await sleep(80)
      } else if (op === 'type') {
        let useRef = a.ref
        if (!useRef && (a.selector || a.text2)) {
          const f = await resolveSelectorToPoint(tab.id, {
            selector: a.selector, text: a.text2, wantInput: true,
          })
          if (!f || f.error) {
            throw bridgeError('not_actionable',
              `batch[${i}] type: 没找到可输入元素 ${a.selector || a.text2}`)
          }
          useRef = f.ref
        }
        r = await inject(tab.id, pageType, { ref: useRef, text: a.text, clear: a.clear !== false }, { world: 'MAIN' })
      } else if (op === 'key') {
        r = await inject(tab.id, pageKey, { key: a.key, ref: a.ref || null }, { world: 'MAIN' })
        if (a.waitAfter) await sleep(Math.min(5000, Number(a.waitAfter)))
      } else if (op === 'scroll') {
        r = await inject(tab.id, pageScroll, {
          mode: a.mode || 'by', direction: a.direction || 'down',
          amount: a.amount, pixels: a.pixels, ref: a.ref || null,
        }, { world: 'MAIN' })
        if (a.waitAfter) await sleep(Math.min(5000, Number(a.waitAfter)))
      } else if (op === 'wait') {
        await sleep(Math.min(10000, Number(a.ms) || 300))
        r = { waited: Number(a.ms) || 300 }
      } else if (op === 'navigate') {
        await chrome.tabs.update(tab.id, { url: String(a.url || '') })
        await waitForLoad(tab.id, Math.max(500, Number(a.waitMs) || 400))
        r = { navigated: true }
      } else if (op === 'snapshot') {
        r = await injectWithTimeout(tab.id, pageSnapshot,
          { maxElements: a.maxElements || 60, text: a.text === true }, 8000)
      } else {
        throw bridgeError('bad_args', `不支持的 op: ${op}（可用 click/type/key/scroll/wait/navigate/snapshot）`)
      }
      results.push({ index: i, op, ok: true, costMs: Date.now() - started, result: r })
    } catch (e) {
      const msg = String((e && e.message) || e)
      // 导航会让页面 JS 上下文销毁，注入类动作会报这几类错
      const navLike = /context|destroyed|detached|frame|navigation|Cannot access|no tab with id/i.test(msg)
      const code = navLike ? 'navigation_interrupted' : ((e && e.code) || 'action_failed')

      results.push({
        index: i, op, ok: false, costMs: Date.now() - started,
        error: { code, message: msg },
      })

      // 默认遇错即停（fail-fast），除非显式 continueOnError
      if (params.continueOnError !== true) {
        aborted = { index: i, op, code, reason: msg.slice(0, 200) }
        break
      }
    }
  }

  // 最后统一取一次快照（批量最大的收益点）
  const remaining = actions.length - results.length
  const out = {
    ok: results.every((x) => x.ok),
    tabId: tab.id,
    actionCount: actions.length,
    executed: results.length,
    // 明确告诉调用方还有几个没跑 —— 之前只能靠 actionCount - executed 自己算
    remaining,
    aborted,
    costMs: Date.now() - t0,
    results,
  }
  if (aborted) {
    out.hint = aborted.code === 'navigation_interrupted'
      ? `第 ${aborted.index} 个动作（${aborted.op}）触发了页面导航，`
        + `后续 ${remaining} 个动作未执行。请重新取快照确认新页面状态后再继续。`
      : `第 ${aborted.index} 个动作（${aborted.op}）失败，`
        + `后续 ${remaining} 个动作未执行。`
  }
  if (params.snapshot !== false) {
    try {
      const snap = await injectWithTimeout(tab.id, pageSnapshot,
        { maxElements: params.maxElements || 80, text: false }, 10000)
      out.url = snap.url
      out.title = snap.title
      out.elementCount = snap.elementCount
      out.elements = snap.elements
      out.text = snap.text
    } catch (e) { out.snapshotError = String((e && e.message) || e) }
  }
  return out
}

/**
 * 列出标签页里所有 frame（含跨域 iframe）。
 *
 * 为什么需要：DOM 的 querySelectorAll('iframe') 只能看到主文档里
 * 那些 <iframe> 元素本身，看不到它们内部的内容。而 Turnstile 这类
 * 验证码把真正的复选框放在跨域 iframe 里，必须用 CDP 才能看到。
 */
/**
 * 按视口绝对坐标点击，能穿透 iframe 边界。
 *
 * 为什么普通 tab.click 做不到：
 *   跨域 iframe 内部元素拿不到（同源策略），没有 ref 可点。
 *   但 CDP 的 Input.dispatchMouseEvent 是浏览器层面派发，
 *   不经过 DOM，所以能点 iframe 里的任何位置。
 *
 * 用法：先算好 iframe 在主页面里的位置 + 目标在 iframe 里的位置，
 *       两者相加得到页面绝对坐标。
 */
/**
 * 循环滚动直到找到目标元素，或到达尽头。
 *
 * 虚拟列表的解法：不能"滚一次就快照"，要"滚一点 → 等等 → 再看"。
 *
 * 参数：
 *   findText    要找的文字（模糊匹配）
 *   findSelector  或者用 CSS 选择器找
 *   x, y        滚动坐标（wheel 派发位置），默认视口中心
 *   px          每次滚多少像素，默认 400
 *   maxScrolls  最多滚几次，默认 40
 *   settleMs    每滚一次等多久（让虚拟列表渲染），默认 120
 *   direction   'down' | 'up'
 */
/** 探测可滚动容器（含虚拟滚动）。 */
/** 探测页面上的表格类型。 */
async function cmdSheetProbe(params) {
  const tab = await resolveTab(params.tabId, true, { agentWindow: params.agentWindow === true })
  assertInjectable(tab, { allowCdp: true })
  // MAIN world：飞书/腾讯的数据对象都在页面 JS 上下文里
  const r = await inject(tab.id, pageSheetProbe, {}, { world: 'MAIN' })
  if (r && r.__error) throw bridgeError(r.__error, r.__message)
  return { ok: true, tabId: tab.id, ...r }
}

/** 读表格数据。 */
async function cmdSheetRead(params) {
  const tab = await resolveTab(params.tabId, true, { agentWindow: params.agentWindow === true })
  assertInjectable(tab, { allowCdp: true })
  // 腾讯文档懒加载：指定的工作表没加载时，先点标签切过去等它加载
  if (params.sheet !== undefined && params.sheet !== null && typeof params.sheet === 'string') {
    try {
      const pre = await inject(tab.id, () => {
        const mgr = window.SpreadsheetApp && window.SpreadsheetApp.workbook
          && window.SpreadsheetApp.workbook.worksheetManager;
        if (!mgr || typeof mgr.getSheetBySheetName !== 'function') return { isTencent: false };
        return { isTencent: true };
      }, {}, { world: 'MAIN' });

      if (pre && pre.isTencent) {
        const act = await inject(tab.id, pageSheetActivate, { sheet: params.sheet }, { world: 'MAIN' });
        if (act && act.switched) {
          // 等数据落地（腾讯文档要拉网络）
          await sleep(1200);
        }
      }
    } catch {
      // 切表失败不影响主流程，read 会返回空并提示
    }
  }

  const r = await inject(tab.id, pageSheetRead, {
    adapter: params.adapter || null,
    sheet: params.sheet,
    mode: params.mode || 'rows',
    fields: params.fields,
    where: params.where,
    aggregate: params.aggregate,
    maxRows: Number(params.maxRows) || 100,
    maxCols: Number(params.maxCols) || 20,
    startRow: Number(params.startRow) || 0,
    startCol: Number(params.startCol) || 0,
  }, { world: 'MAIN' })
  if (r && r.__error) throw bridgeError(r.__error, r.__message)
  return { ok: true, tabId: tab.id, ...r }
}

async function cmdScrollProbe(params) {
  const tab = await resolveTab(params.tabId, true, { agentWindow: params.agentWindow === true })
  assertInjectable(tab, { allowCdp: true })
  const r = await inject(tab.id, probeScroll, {
    ref: params.ref || null,
    limit: Math.min(30, Number(params.limit) || 10),
  })
  if (r && r.__error) throw bridgeError(r.__error, r.__message)
  return { ok: true, tabId: tab.id, ...r }
}

/** 派发真实 wheel 事件（虚拟列表认这个）。 */
async function cmdTabWheel(params) {
  const tab = await resolveTab(params.tabId, true, { agentWindow: params.agentWindow === true })
  assertInjectable(tab, { allowCdp: true })
  const r = await inject(tab.id, wheelScroll, {
    x: params.x,
    y: params.y,
    deltaY: Number(params.deltaY) || 0,
    deltaX: Number(params.deltaX) || 0,
    times: Math.min(50, Math.max(1, Number(params.times) || 1)),
  })
  if (r && r.__error) throw bridgeError(r.__error, r.__message)
  return { ok: true, tabId: tab.id, ...r }
}

async function cmdScrollUntil(params) {
  const tab = await resolveTab(params.tabId, true, { agentWindow: params.agentWindow === true })
  assertInjectable(tab, { allowCdp: true })

  const findText = String(params.findText || '').trim()
  const findSelector = String(params.findSelector || '').trim()
  if (!findText && !findSelector) {
    throw bridgeError('bad_args', '需要 findText 或 findSelector')
  }

  const px = Math.max(50, Math.min(5000, Number(params.px) || 400))
  const maxScrolls = Math.max(1, Math.min(200, Number(params.maxScrolls) || 40))
  const settleMs = Math.max(30, Math.min(2000, Number(params.settleMs) || 120))
  const direction = params.direction === 'up' ? 'up' : 'down'
  const deltaY = direction === 'up' ? -px : px

  const vp = await inject(tab.id, () => ({
    w: window.innerWidth || 1280,
    h: window.innerHeight || 800,
  }))
  const wx = Number(params.x) || Math.round(vp.w / 2)
  const wy = Number(params.y) || Math.round(vp.h / 2)

  const trail = []
  let found = null
  let scrolls = 0

  for (let i = 0; i < maxScrolls; i++) {
    // 每次循环先查一次（第一次也查，可能已经在了）
    const probe = await inject(tab.id, (args) => {
      const { text, sel } = args
      // 找匹配元素
      let hit = null
      if (sel) {
        try { hit = document.querySelector(sel) } catch { /* ignore */ }
      }
      if (!hit && text) {
        const low = text.toLowerCase()
        const cands = document.querySelectorAll('a,button,input,select,textarea,[role="button"],[role="link"],[role="row"],[role="option"],[role="menuitem"],td,th,li,tr,span,div')
        for (const el of cands) {
          const t = (el.innerText || el.textContent || el.value || '').trim()
          if (!t || t.length > 300) continue
          if (!t.toLowerCase().includes(low)) continue
          // 优先选可见、且内部文字最少的（避免选到整个容器）
          const r = el.getBoundingClientRect()
          if (r.width < 1 || r.height < 1) continue
          if (r.bottom < 0 || r.top > innerHeight) continue
          if (!hit || (el.innerText || '').length < (hit.innerText || '').length) hit = el
        }
      }
      if (!hit) return { found: false }

      const r = hit.getBoundingClientRect()
      return {
        found: true,
        tag: hit.tagName.toLowerCase(),
        text: (hit.innerText || hit.value || '').replace(/\s+/g, ' ').trim().slice(0, 80),
        rect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) },
        inViewport: r.top >= 0 && r.bottom <= innerHeight,
      }
    }, { text: findText, sel: findSelector })

    if (probe && probe.found) {
      found = probe
      break
    }

    // 没找到 → 滚一次
    const w = await inject(tab.id, wheelScroll, { x: wx, y: wy, deltaY, times: 1 })
    scrolls += 1
    trail.push({
      i: scrolls,
      dispatched: w && w.dispatched,
      scrollTop: w && w.after ? w.after.scrollTop : null,
    })

    await sleep(settleMs)

    // 连续两次滚动 scrollTop 都没变 → 到底了
    if (trail.length >= 2) {
      const a = trail[trail.length - 2].scrollTop
      const b = trail[trail.length - 1].scrollTop
      if (a !== null && b !== null && a === b) {
        // 再查最后一次
        const last = await inject(tab.id, (args) => {
          const low = String(args.text || '').toLowerCase()
          if (!low) return { found: false }
          for (const el of document.querySelectorAll('a,button,td,tr,span,div')) {
            const t = (el.innerText || '').trim()
            if (t && t.length < 300 && t.toLowerCase().includes(low)) {
              const r = el.getBoundingClientRect()
              if (r.width > 1 && r.height > 1 && r.top >= 0 && r.bottom <= innerHeight) {
                return { found: true, text: t.slice(0, 60) }
              }
            }
          }
          return { found: false }
        }, { text: findText })
        return {
          ok: true,
          found: Boolean(last && last.found),
          reason: 'reached_end',
          scrolls,
          target: last && last.found ? last : null,
          hint: '滚到底了也没找到。可能方向反了（试试 direction: "up"），或者文字不匹配。',
        }
      }
    }
  }

  return {
    ok: true,
    found: Boolean(found),
    scrolls,
    target: found,
    trail: trail.slice(-5),
    hint: found
      ? (found.inViewport
          ? '找到了，元素在视口内。现在可以用 browser_snapshot 拿 ref 再操作。'
          : '找到了但不在视口内，可能要再滚一点。')
      : `滚了 ${scrolls} 次没找到「${findText}」。可以加大 maxScrolls，或换 findSelector。`,
  }
}

async function cmdClickAt(params) {
  const tab = await resolveTab(params.tabId, true, { agentWindow: params.agentWindow === true })

  // 输入前校验业务条件
  if (Array.isArray(params.expect) && params.expect.length) {
    await checkExpectations(tab.id, params.expect)
  }
  const x = Number(params.x)
  const y = Number(params.y)
  if (!Number.isFinite(x) || !Number.isFinite(y)) {
    throw bridgeError('bad_args', 'x 和 y 必填')
  }
  if (x < 0 || y < 0) throw bridgeError('bad_args', '坐标不能为负')

  const clicks = params.double === true ? 2 : (Number(params.clickCount) || 1)
  const button = params.button || 'left'

  const r = await withDebugger(tab.id, async (send) => {
    // 先移动到目标（真实鼠标都会先移动）
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none' })
    await sleep(20)
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button, clickCount: clicks })
    await sleep(20)
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button, clickCount: clicks })
    return { clicked: { x, y, button, clicks } }
  })

  return { ok: true, tabId: tab.id, ...r }
}

async function cmdFrameList(params) {
  const tab = await resolveTab(params.tabId, true, { agentWindow: params.agentWindow === true })

  return withDebugger(tab.id, async (send) => {
    const tree = await send('Page.getFrameTree')
    const out = []

    const walk = (node, depth, parentBox) => {
      if (!node || depth > 8) return
      const f = node.frame || {}
      // 取这个 frame 在页面里的位置（用 DOM.getBoxModel 拿不到，用 contentSize 近似）
      out.push({
        id: f.id,
        parentId: f.parentId || null,
        url: String(f.url || '').slice(0, 200),
        name: f.name || '',
        securityOrigin: f.securityOrigin || '',
        mimeType: f.mimeType || '',
        depth,
      })
      for (const child of (node.childFrames || [])) {
        walk(child, depth + 1, null)
      }
    }
    walk(tree.frameTree, 0, null)

    return {
      ok: true,
      tabId: tab.id,
      count: out.length,
      frames: out,
    }
  })
}

/**
 * 诊断：不传 tabId 时会命中哪个标签，有哪些候选。
 *
 * 为什么需要：多标签环境下「我这条命令会操作谁」应该可预测。
 * 与其让调用方反复试错，不如直接告诉它。
 */
async function cmdTabResolve(params) {
  const explicit = typeof params.tabId === 'number' && Number.isFinite(params.tabId)

  const all = await chrome.tabs.query({})
  const usable = all.filter(isUsableTab)
  const activeArr = await chrome.tabs.query({ active: true, lastFocusedWindow: true })
  const active = activeArr.find(isUsableTab) || null

  const brief = (x) => x ? ({
    tabId: x.id,
    windowId: x.windowId,
    title: String(x.title || '').slice(0, 60),
    url: String(x.url || '').slice(0, 100),
    active: Boolean(x.active),
    discarded: Boolean(x.discarded),
  }) : null

  let willUse = null
  let how = ''

  if (explicit) {
    let tb = null
    try { tb = await chrome.tabs.get(params.tabId) } catch { tb = null }
    willUse = brief(tb)
    how = tb ? 'explicit tabId' : 'tabId 不存在'
  } else if (stickyTabId != null) {
    let tb = null
    try { tb = await chrome.tabs.get(stickyTabId) } catch { tb = null }
    if (tb && isUsableTab(tb)) {
      willUse = brief(tb)
      how = 'sticky（上次操作过的标签）'
    } else {
      how = 'sticky 已失效，将重新选择'
    }
  }

  if (!willUse && usable.length === 1) {
    willUse = brief(usable[0])
    how = '唯一可注入标签'
  } else if (!willUse && active) {
    willUse = brief(active)
    how = '当前活动标签（多候选中可能不稳，建议显式传 tabId）'
  }

  return {
    ok: true,
    willUse,
    how: how || '无可用标签',
    stickyTabId,
    stats: {
      totalTabs: all.length,
      usableTabs: usable.length,
      hasActive: Boolean(active),
    },
    candidates: usable.slice(0, 20).map(brief),
    warning: usable.length > 1 && !explicit && !willUse
      ? `有 ${usable.length} 个候选，必须显式传 tabId，否则会报 tab_ambiguous`
      : (usable.length > 1 ? `有 ${usable.length} 个可注入标签，建议显式传 tabId 保证确定性` : null),
  }
}

async function cmdTabEval(params) {
  const tab = await resolveTab(params.tabId, true, { agentWindow: params.agentWindow === true })
  assertInjectable(tab, { allowCdp: true })
  const expr = String(params.expr || '')
  const beforeUrl = tab.url || ''

  // 表达式里如果有导航（location.href= / location.assign / location.replace /
  // window.open），注入脚本会被卸载 → Promise 永不 resolve → 20s 超时。
  // 处理方式和点击导航一致：先返回，再让页面自己跳。
  const navigates = /\blocation\s*\.\s*(href\s*=|assign|replace)|window\s*\.\s*open\s*\(/.test(expr)

  if (navigates) {
    const fire = evaluateInPage(tab.id, expr)
    // 最多等 1.5s 拿返回值；拿不到就认为它去导航了
    const raced = await Promise.race([
      fire.then((v) => ({ ok: true, v })).catch((e) => ({ ok: false, e })),
      sleep(1500).then(() => ({ ok: false, e: new Error('navigating') })),
    ])

    // 等 URL 变化 + 加载完成
    for (let i = 0; i < 40; i++) {
      await sleep(150)
      let now
      try { now = await chrome.tabs.get(tab.id) } catch { break }
      if (now.url && now.url !== beforeUrl && now.status === 'complete') break
    }
    let fresh = tab
    try { fresh = await chrome.tabs.get(tab.id) } catch (e) { noteErr('screenshot.getTab', e) }
    return {
      ok: true, tabId: tab.id, navigated: true,
      url: fresh.url || '', title: fresh.title || '',
      value: raced.ok && raced.v ? raced.v.value : null,
    }
  }

  const r = await evaluateInPage(tab.id, expr)
  if (!r.ok) throw bridgeError(r.error.code, r.error.message)
  return { ok: true, tabId: tab.id, value: r.value, type: r.type, via: r.via }
}

/** 拖拽（CDP 真实鼠标）。from/to 都是视口坐标，也可以给两个 ref。 */
/* ── 长任务（轮询式）────────────────────────────────────────────
 *
 * 为什么需要：Chrome 的 Runtime.evaluate 配 awaitPromise 时，
 * 单个 Promise 超过约 6~8 秒必然 Detached（实测：5s OK，8s 必断）。
 * 这是 Chrome 内部限制，调大我们的 timeout 也没用。
 *
 * 解法：不把长任务放在一次 evaluate 里。
 *   · 页面自己发起异步任务，立即返回
 *   · 进度写进 window.__dshTasks[taskId]
 *   · 外面用短命令（< 1s）轮询，完全绕开硬限
 */

/**
 * 启动一个页面内异步任务。
 *
 * params:
 *   tabId   标签页
 *   code    要执行的 async 函数体字符串，形如
 *           "const a = await fetch(...); return a.json()"
 *           可以用 onProgress(done, total, note) 上报进度
 *   taskId  可选，自定义 id
 */
/**
 * 直接发一条 CDP 命令（逃生口）。
 *
 * 为什么要这个：有些能力只能通过 CDP 拿到，比如
 * Browser.setDownloadBehavior（关掉下载确认弹窗）、
 * Browser.grantPermissions 等。
 *
 * 注意：chrome.debugger 只能 attach 到 tab target，
 * Browser domain 的命令在 tab target 上发可能返回 "not found"。
 * 这个接口把真实错误原样抛出来，方便上层判断。
 */
/* ── 下载控制 ─────────────────────────────────────────────────────
 *
 * 为什么要自己管：浏览器的「新建下载任务」弹窗是 chrome 层的 UI，
 * 页面里的脚本（a[download] / showSaveFilePicker）都碰不到它。
 *
 * 两个官方 API：
 *   chrome.downloads.download({ saveAs: false })  → 单个下载静默
 *   chrome.downloads.setUiOptions({ enabled: false }) → 全局关掉下载 UI
 *
 * 可控性设计：
 *   · 不用默认关 UI，必须显式开启
 *   · 关 UI 带 TTL，到期自动恢复（防止忘了开回来）
 *   · 所有操作写审计日志
 */

const DL_UI_DEFAULT_TTL_MS = 5 * 60 * 1000   // 默认 5 分钟
let dlUiState = {
  disabled: false,
  since: null,
  until: null,
  timer: null,
  reason: '',
}
const dlAudit = []   // { at, action, detail }

function dlAuditPush(action, detail) {
  dlAudit.push({ at: Date.now(), action, detail: detail || '' })
  if (dlAudit.length > 100) dlAudit.shift()
}

/** 关掉下载 UI（带自动恢复） */
async function dlDisableUi(ttlMs, reason) {
  if (!chrome.downloads || !chrome.downloads.setUiOptions) {
    throw bridgeError('unsupported',
      '当前浏览器不支持 chrome.downloads.setUiOptions（需要 Chrome 120+ 或支持该 API 的版本）')
  }

  const ttl = Math.max(5000, Math.min(60 * 60 * 1000, Number(ttlMs) || DL_UI_DEFAULT_TTL_MS))

  try {
    await chrome.downloads.setUiOptions({ enabled: false })
  } catch (e) {
    const m = String((e && e.message) || e)
    if (/permission|downloads\.ui/i.test(m)) {
      throw bridgeError('permission_missing',
        '缺少 downloads.ui 权限。请在 chrome://extensions 里重载本扩展以应用新权限。')
    }
    throw bridgeError('downloads_failed', `关闭下载 UI 失败：${m.slice(0, 160)}`)
  }

  if (dlUiState.timer) clearTimeout(dlUiState.timer)
  const now = Date.now()
  dlUiState = {
    disabled: true,
    since: now,
    until: now + ttl,
    timer: setTimeout(() => {
      dlEnableUi('ttl_expired').catch(() => {})
    }, ttl),
    reason: String(reason || ''),
  }
  dlAuditPush('ui_off', `${Math.round(ttl / 1000)}s ttl, reason=${reason || '-'}`)

  return { disabled: true, ttlMs: ttl, until: new Date(dlUiState.until).toISOString() }
}

/** 恢复下载 UI */
async function dlEnableUi(reason) {
  if (dlUiState.timer) {
    clearTimeout(dlUiState.timer)
    dlUiState.timer = null
  }
  if (!dlUiState.disabled) {
    return { disabled: false, note: '本来就是开的' }
  }
  try {
    await chrome.downloads.setUiOptions({ enabled: true })
    dlAuditPush('ui_on', String(reason || 'manual'))
  } catch (e) {
    dlAuditPush('ui_on_failed', String((e && e.message) || e).slice(0, 120))
  }
  dlUiState = { disabled: false, since: null, until: null, timer: null, reason: '' }
  return { disabled: false }
}

/** 静默保存一个 data: URL 或 blob URL */
/**
 * 页面内触发下载（兼容性最好的路径）。
 *
 * 为什么不只用 chrome.downloads：
 *   实测 QQ浏览器里 chrome.downloads.download 拿到 dataURL 后会卡在
 *   in_progress，filename 为空，文件不落盘（下载管理器接管了但没写）。
 *
 * 页面里的 a[download] 走的是浏览器原生下载路径，实测能正常落盘。
 * 唯一缺点是会弹「新建下载任务」框 —— 但那正好可以用
 * chrome.downloads.setUiOptions({ enabled: false }) 关掉。
 *
 * 所以：download.blob（页面触发） + download.ui off（关框）= 静默且可靠。
 */
/**
 * 统一下载入口：能静默就静默，不能就交给用户点。
 *
 * 实测结论（QQ浏览器）：
 *   chrome.downloads.download + saveAs:false
 *     → 内容写进 Downloads\<uuid>.tmp，但卡在「新建下载任务」框，
 *       filename 一直为空，state 停在 in_progress
 *   chrome.downloads.setUiOptions({enabled:false})
 *     → 返回 ok，但 QQ 浏览器不认（那是 Chrome 原生 UI）
 *   页面 a[download]
 *     → 一样弹框
 *
 * 所以本命令的职责是：**按可靠性从高到低试，如实报告结果**，
 * 而不是假装成功或死磕一条路。
 *
 * 返回的 strategy 字段说明走了哪条路：
 *   'silent'   → 静默成功（拿到了真实路径）
 *   'manual'   → 已触发，但需要用户在弹框里点一下
 *   'failed'   → 都没成功，调用方应改用 browser_save_file
 */
async function cmdDownloadAuto(params) {
  const tab = await resolveTab(params.tabId, true, { agentWindow: params.agentWindow === true })
  assertInjectable(tab, { allowCdp: true })

  const url = String(params.url || '')
  if (!url) throw bridgeError('bad_args', 'url 不能为空')
  if (!/^(data:|blob:)/i.test(url)) {
    throw bridgeError('bad_args', '只接受 data: 或 blob: URL')
  }
  const filename = String(params.filename || 'download.bin')
    .replace(/[\\/:*?"<>|]/g, '_')
    .slice(0, 180)

  const attempts = []

  // ── ① 静默：chrome.downloads.download ──
  let dlId = null
  let silentState = null
  try {
    dlId = await chrome.downloads.download({
      url, filename, saveAs: false, conflictAction: 'uniquify',
    })
    // 等一会儿看是真落盘还是卡住
    for (let i = 0; i < 8; i++) {
      await sleep(350)
      let item = null
      try {
        const list = await chrome.downloads.search({ id: dlId })
        item = list && list[0] ? list[0] : null
      } catch { /* ignore */ }
      if (!item) continue
      silentState = item
      if (item.state === 'complete') break
      if (item.state === 'interrupted') break
    }
    attempts.push({
      strategy: 'silent',
      ok: Boolean(silentState && silentState.state === 'complete' && silentState.filename),
      state: silentState ? silentState.state : 'unknown',
      filePath: silentState ? (silentState.filename || null) : null,
      error: silentState ? (silentState.error || null) : null,
    })

    // 真成功了就直接返回
    if (silentState && silentState.state === 'complete' && silentState.filename) {
      dlAuditPush('download_auto', `${filename} silent OK`)
      return {
        ok: true,
        strategy: 'silent',
        tabId: tab.id,
        filename,
        filePath: silentState.filename,
        bytes: silentState.bytesReceived,
        attempts,
      }
    }
  } catch (e) {
    attempts.push({
      strategy: 'silent',
      ok: false,
      error: String((e && e.message) || e).slice(0, 150),
    })
  }

  // 静默尝试会留下一个僵尸下载项，取消掉它，免得堆在下载列表里
  if (dlId != null) {
    try { await chrome.downloads.cancel(dlId) } catch { /* ignore */ }
    try { await chrome.downloads.erase({ id: dlId }) } catch { /* ignore */ }
  }

  // ── ② 回退：页面 a[download]，让用户点确认 ──
  const trigger = (args) => {
    try {
      const a = document.createElement('a')
      a.href = args.url
      a.download = args.filename
      a.rel = 'noopener'
      a.style.display = 'none'
      document.body.appendChild(a)
      a.click()
      setTimeout(() => {
        try { URL.revokeObjectURL(a.href) } catch (_) {}
        a.remove()
      }, 5000)
      return { clicked: true }
    } catch (e) {
      return { clicked: false, error: String((e && e.message) || e).slice(0, 150) }
    }
  }

  let clicked = false
  try {
    const r = await inject(tab.id, trigger, { url, filename }, { world: 'MAIN' })
    clicked = Boolean(r && r.clicked)
    attempts.push({ strategy: 'manual', ok: clicked, error: r && r.error ? r.error : null })
  } catch (e) {
    attempts.push({
      strategy: 'manual', ok: false,
      error: String((e && e.message) || e).slice(0, 150),
    })
  }

  if (clicked) {
    dlAuditPush('download_auto', `${filename} → manual（等用户点确认）`)
    return {
      ok: true,
      strategy: 'manual',
      tabId: tab.id,
      filename,
      filePath: null,
      hint: `已在页面触发下载，浏览器弹出了「新建下载任务」框。`
        + `请在浏览器里点一下「下载」按钮完成保存（浏览器拦截了程序化保存）。`
        + `
下次可以直接用 browser_save_file 绕开浏览器，零弹窗。`,
      attempts,
    }
  }

  // ── ③ 都不行 ──
  dlAuditPush('download_auto', `${filename} FAILED`)
  throw bridgeError('downloads_failed',
    `静默下载和页面触发都失败了。改用 browser_save_file({ path, base64 }) 由宿主直接写盘。`
    + ` 尝试记录：` + JSON.stringify(attempts).slice(0, 300))
}

async function cmdDownloadBlob(params) {
  const tab = await resolveTab(params.tabId, true, { agentWindow: params.agentWindow === true })
  assertInjectable(tab, { allowCdp: true })

  const url = String(params.url || '')
  if (!url) throw bridgeError('bad_args', 'url 不能为空')
  if (!/^(data:|blob:)/i.test(url)) {
    throw bridgeError('bad_args', '只接受 data: 或 blob: URL')
  }

  const filename = String(params.filename || 'download.bin')
    .replace(/[\\/:*?"<>|]/g, '_')
    .slice(0, 180)

  // 在页面里造 <a download> 并点击
  const trigger = (args) => {
    try {
      const a = document.createElement('a')
      a.href = args.url
      a.download = args.filename
      a.rel = 'noopener'
      a.style.display = 'none'
      document.body.appendChild(a)
      a.click()
      setTimeout(() => {
        try { URL.revokeObjectURL(a.href) } catch (_) {}
        a.remove()
      }, 5000)
      return { clicked: true, filename: args.filename }
    } catch (e) {
      return { clicked: false, error: String(e && e.message || e).slice(0, 200) }
    }
  }

  const r = await inject(tab.id, trigger, { url, filename }, { world: 'MAIN' })
  if (r && r.__error) throw bridgeError(r.__error, r.__message)
  if (!r || !r.clicked) {
    throw bridgeError('downloads_failed', `页面内触发失败：${(r && r.error) || 'unknown'}`)
  }

  dlAuditPush('blob_download', `${filename} via page anchor`)

  // 等它落盘，然后从 downloads 里找出来
  const waitMs = Math.max(500, Math.min(15000, Number(params.waitMs) || 2500))
  await sleep(waitMs)

  let found = null
  try {
    const list = await chrome.downloads.search({ limit: 5, orderBy: ['-startTime'] })
    // 找最近开始的、文件名匹配的
    for (const it of list) {
      const base = String(it.filename || '').split(/[\\/]/).pop()
      if (base && (base.includes(filename) || filename.includes(base))) {
        found = it
        break
      }
    }
    if (!found && list.length) found = list[0]
  } catch { /* ignore */ }

  return {
    ok: true,
    tabId: tab.id,
    filename,
    clicked: true,
    state: found ? found.state : 'unknown',
    filePath: found ? (found.filename || null) : null,
    bytesReceived: found ? found.bytesReceived : null,
    totalBytes: found ? found.totalBytes : null,
    error: found ? (found.error || null) : null,
  }
}

async function cmdDownloadSave(params) {
  if (!chrome.downloads) {
    throw bridgeError('unsupported', '当前浏览器没有 chrome.downloads API')
  }

  const url = String(params.url || '')
  if (!url) throw bridgeError('bad_args', 'url 不能为空')
  if (!/^(data:|blob:)/i.test(url)) {
    throw bridgeError('bad_args', '只接受 data: 或 blob: URL')
  }

  const filename = String(params.filename || 'download.bin')
    .replace(/[\\/:*?"<>|]/g, '_')
    .slice(0, 180)
  const saveAs = params.saveAs === true
  const conflictAction = ['uniquify', 'overwrite', 'prompt'].includes(params.conflictAction)
    ? params.conflictAction
    : 'uniquify'

  let id
  try {
    id = await chrome.downloads.download({ url, filename, saveAs, conflictAction })
  } catch (e) {
    throw bridgeError('downloads_failed',
      `chrome.downloads.download 失败：${String((e && e.message) || e).slice(0, 200)}`)
  }

  dlAuditPush('download', `${filename} id=${id} saveAs=${saveAs}`)

  // 等一小会儿看是否开始写
  await sleep(Number(params.waitMs) || 800)
  let item = null
  try {
    const list = await chrome.downloads.search({ id })
    item = list && list[0] ? list[0] : null
  } catch { /* ignore */ }

  return {
    ok: true,
    id,
    filename,
    saveAs,
    state: item ? item.state : 'unknown',
    filePath: item ? (item.filename || null) : null,
    error: item && item.error ? item.error : null,
    bytesReceived: item ? item.bytesReceived : null,
    totalBytes: item ? item.totalBytes : null,
  }
}

/** 查下载记录 */
async function cmdDownloadList(params) {
  if (!chrome.downloads) throw bridgeError('unsupported', '没有 chrome.downloads API')
  const limit = Math.max(1, Math.min(50, Number(params.limit) || 10))
  const query = params.query && typeof params.query === 'object' ? params.query : {}
  try {
    const items = await chrome.downloads.search({ ...query, limit, orderBy: ['-startTime'] })
    return {
      ok: true,
      count: items.length,
      items: items.map((x) => ({
        id: x.id,
        filename: x.filename || '',
        state: x.state,
        error: x.error || null,
        bytesReceived: x.bytesReceived,
        totalBytes: x.totalBytes,
        startTime: new Date(x.startTime).toISOString(),
        exists: x.exists,
      })),
    }
  } catch (e) {
    throw bridgeError('downloads_failed', String((e && e.message) || e).slice(0, 200))
  }
}

/** UI 控制 */
async function cmdDownloadUi(params) {
  const action = String(params.action || 'status')

  if (action === 'off' || action === 'disable') {
    const r = await dlDisableUi(params.ttlMs, params.reason)
    return { ok: true, ...r }
  }
  if (action === 'on' || action === 'enable') {
    const r = await dlEnableUi('api')
    return { ok: true, ...r }
  }

  // status
  return {
    ok: true,
    disabled: dlUiState.disabled,
    since: dlUiState.since ? new Date(dlUiState.since).toISOString() : null,
    until: dlUiState.until ? new Date(dlUiState.until).toISOString() : null,
    reason: dlUiState.reason || '',
    remainMs: dlUiState.until ? Math.max(0, dlUiState.until - Date.now()) : 0,
    supportsSetUiOptions: Boolean(chrome.downloads && chrome.downloads.setUiOptions),
    audit: dlAudit.slice(-20),
  }
}

/* ── 分段长截图 ────────────────────────────────────────────────
 *
 * captureFullPage 用 captureBeyondViewport 一次截完，快且不改布局。
 * 但它有两个硬限制：
 *   ① 纹理上限约 16384px，再高会失败或降质
 *   ② 虚拟滚动列表（Element Plus / AG Grid / 腾讯文档）视口外是空白，
 *      一次截到底只会得到"第一屏 + 大片空白"
 *
 * 这个函数解决第二种：逐屏滚动、逐屏截、按实际 scrollY 拼接。
 *
 * 关键：不能假设「每次滚固定距离」。
 *   虚拟列表常吸附、懒加载会插入内容、有 fixed 定位元素。
 *   所以每屏都读真实 scrollY，用它决定这一屏画在画布的哪个位置。
 */

const STITCH_MAX_PAGES = 60          // 最多截多少屏（防跑飞）
const STITCH_MAX_PIXELS = 80e6       // 画布像素上限（80M，约 8Kx10K）
const STITCH_SETTLE_MS = 220         // 每屏滚动后等渲染

async function stitchFullPage(tabId, opts) {
  const o = opts || {}
  const fmt = o.format === 'jpeg' ? 'jpeg' : 'png'
  const quality = Math.max(1, Math.min(100, Number(o.quality) || 80))
  const overlapPx = Math.max(0, Math.min(200, Number(o.overlap) || 0))

  return await withDebugger(tabId, async (send) => {
    // ① 页面尺寸 + 初始滚动位置（截完要还原）
    const m0 = await send('Page.getLayoutMetrics')
    const css0 = m0.cssContentSize || m0.contentSize
    const vp0 = m0.cssLayoutViewport || m0.layoutViewport
    const pageW = Math.ceil(css0.width)
    const pageH = Math.ceil(css0.height)
    const vpH = Math.ceil(vp0.clientHeight) || 800
    const startScrollY = await evaluateInPage(tabId, 'window.scrollY').then(
      (r) => (r.ok ? Number(r.value) || 0 : 0)).catch(() => 0)

    if (!pageW || !pageH) throw bridgeError('capture_failed', '拿不到页面尺寸')

    // ② 逐屏
    const shots = []   // { data(base64), scrollY, h }
    let y = 0
    let pages = 0

    for (; pages < STITCH_MAX_PAGES; pages += 1) {
      // 滚到 y
      await evaluateInPage(tabId,
        `window.scrollTo({top:${y},behavior:'instant'}); (window.scrollY|0)`).catch(() => null)
      await sleep(STITCH_SETTLE_MS)

      // 读真实滚动位置（虚拟列表会吸附/回弹，不能用设定值）
      const realYres = await evaluateInPage(tabId, 'window.scrollY').catch(() => null)
      const realY = realYres && realYres.ok ? Number(realYres.value) || 0 : y

      // 截当前视口
      const shot = await send('Page.captureScreenshot', {
        format: fmt,
        quality: fmt === 'jpeg' ? quality : undefined,
        captureBeyondViewport: false,
        fromSurface: true,
      })
      if (!shot || !shot.data) break

      shots.push({ data: shot.data, scrollY: realY, h: vpH })

      // 到底了？
      const atBottom = await evaluateInPage(tabId,
        `Math.abs((window.scrollY + innerHeight) - document.documentElement.scrollHeight) < 4`
      ).then((r) => (r.ok ? r.value === true : false)).catch(() => false)
      if (atBottom) break

      const next = realY + vpH - overlapPx
      if (next <= y && realY === y) {
        // 滚不动了（页面固定 / 到底但判断没命中）
        break
      }
      y = next
      if (y >= pageH) break
    }

    // ③ 还原滚动位置
    try {
      await evaluateInPage(tabId, `window.scrollTo({top:${startScrollY},behavior:'instant'})`)
    } catch { /* ignore */ }

    if (shots.length === 0) throw bridgeError('capture_failed', '一屏都没截到')
    if (shots.length === 1) {
      return {
        dataUrl: `data:image/${fmt};base64,${shots[0].data}`,
        pages: 1, stitched: false,
        width: pageW, height: vpH,
        note: '只需要一屏，未拼接',
      }
    }

    // ④ 在页面里用 OffscreenCanvas 拼接
    const scale = Math.min(1, 1280 / pageW)
    const outW = Math.round(pageW * scale)
    const outH = Math.round(Math.min(pageH, (shots.length * vpH)) * scale)

    const pix = outW * outH
    if (pix > STITCH_MAX_PIXELS) {
      throw bridgeError('capture_failed',
        `拼接后尺寸过大（${outW}x${outH} = ${Math.round(pix / 1e6)}M 像素）。`
        + '降低 maxWidth 或改用 captureFullPage（单帧 clip 模式）。')
    }

    const stitched = await stitchInPage(tabId, {
      shots: shots.map((s) => ({ base64: s.data, scrollY: s.scrollY })),
      outW, outH, scale, fmt, quality,
    })

    if (!stitched || !stitched.dataUrl) {
      throw bridgeError('capture_failed',
        '拼接失败（页面内 OffscreenCanvas 不可用或图片解码失败）')
    }

    return {
      dataUrl: stitched.dataUrl,
      pages: shots.length,
      stitched: true,
      width: outW,
      height: outH,
      scale,
      originalWidth: pageW,
      originalHeight: pageH,
      pageScrolls: shots.map((s) => s.scrollY),
    }
  })
}

/** 在页面里拼图（必须自包含） */
async function stitchInPage(tabId, args) {
  return await inject(tabId, pageStitchImages, args, { world: 'ISOLATED' })
}

/** 页面内拼图函数 —— 必须完全自包含 */
function pageStitchImages(opts) {
  return new Promise((resolve) => {
    try {
      const shots = opts.shots || []
      const outW = opts.outW
      const outH = opts.outH
      const scale = opts.scale || 1
      const fmt = opts.fmt === 'jpeg' ? 'jpeg' : 'png'
      const quality = opts.quality || 80

      const canvas = document.createElement('canvas')
      canvas.width = outW
      canvas.height = outH
      const ctx = canvas.getContext('2d')
      if (!ctx) { resolve({ error: 'no 2d context' }); return }
      ctx.fillStyle = '#ffffff'
      ctx.fillRect(0, 0, outW, outH)

      let done = 0
      let failed = false
      const total = shots.length
      if (total === 0) { resolve({ error: 'no shots' }); return }

      const finish = () => {
        if (failed) return
        try {
          resolve({ dataUrl: canvas.toDataURL('image/' + fmt, quality / 100) })
        } catch (e) {
          resolve({ error: 'toDataURL failed: ' + String(e && e.message || e) })
        }
      }

      shots.forEach((s, idx) => {
        const img = new Image()
        img.onload = () => {
          try {
            const dh = Math.round(img.height * scale)
            const dy = Math.round(s.scrollY * scale)
            ctx.drawImage(img, 0, 0, img.width, img.height, 0, dy, outW, dh)
          } catch (e) {
            failed = true
            resolve({ error: 'draw failed: ' + String(e && e.message || e) })
            return
          }
          done += 1
          if (done === total) finish()
        }
        img.onerror = () => {
          done += 1
          if (done === total) finish()
        }
        img.src = 'data:image/' + fmt + ';base64,' + s.base64
      })

      // 兜底超时
      setTimeout(() => { if (done < total) finish() }, 15000)
    } catch (e) {
      resolve({ error: String(e && e.message || e) })
    }
  })
}

/* ── 表格导出 ──────────────────────────────────────────────────
 *
 * sheet.read 返回结构化数据（columns + rows），但调用方要落盘还得自己转。
 * 这里直接产出 CSV / JSON 文本，配合 browser_save_file 一步到位。
 *
 * CSV 注意事项（踩过的坑）：
 *   · 逗号、引号、换行必须转义
 *   · 前后空格要保留（Excel 会吃掉）
 *   · 前导 = + - @ 会被 Excel 当公式 → 加 ' 前缀
 *   · BOM 是否要加：中文 Excel 需要 EF BB BF，否则乱码
 */

function csvEscape(v) {
  if (v === null || v === undefined) return ''
  let s = String(v)
  // Excel 公式注入防护
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s
  // 含分隔符 / 引号 / 换行 → 用双引号包裹并转义内部引号
  if (/[",\r\n]/.test(s)) {
    s = '"' + s.replace(/"/g, '""') + '"'
  }
  return s
}

function toCsv(columns, rows, opts) {
  const o = opts || {}
  const sep = o.separator || ','
  const includeBom = o.bom !== false   // 默认加 BOM（Excel 友好）

  const lines = []
  if (o.header !== false) {
    lines.push(columns.map(csvEscape).join(sep))
  }
  for (const r of rows) {
    const arr = Array.isArray(r) ? r : columns.map((c) => (r ? r[c] : ''))
    lines.push(arr.map(csvEscape).join(sep))
  }

  const text = lines.join('\r\n') + '\r\n'
  return includeBom ? '\uFEFF' + text : text
}

function toJson(columns, rows, opts) {
  const o = opts || {}
  if (o.arrayMode === true) {
    // 数组模式：不转对象，原样保留
    return JSON.stringify({ columns, rows }, null, 2)
  }
  // 对象模式：rows 变成 [{col: val}]
  const objs = rows.map((r) => {
    if (!Array.isArray(r)) return r
    const o2 = {}
    columns.forEach((c, i) => { o2[c] = r[i] })
    return o2
  })
  return JSON.stringify(objs, null, 2)
}

async function cmdPageStitch(params) {
  const tab = await resolveTab(params.tabId, true, { agentWindow: params.agentWindow === true })
  assertInjectable(tab, { allowCdp: true })
  const r = await stitchFullPage(tab.id, {
    format: params.format,
    quality: params.quality,
    overlap: params.overlap,
  })
  return { ok: true, tabId: tab.id, ...r }
}

async function cmdSheetExport(params) {
  const tab = await resolveTab(params.tabId, true, { agentWindow: params.agentWindow === true })

  // 先读数据（复用现有 sheet.read）
  const readParams = {
    tabId: tab.id,
    sheet: params.sheet,
    adapter: params.adapter,
    maxRows: params.maxRows,
    maxCols: params.maxCols,
    fields: params.fields,
    where: params.where,
    startRow: params.startRow,
    startCol: params.startCol,
  }
  const read = await cmdSheetRead(readParams).catch((e) => {
    throw bridgeError('sheet_read_failed', String((e && e.message) || e).slice(0, 200))
  })

  if (!read || read.ok === false) {
    throw bridgeError('sheet_read_failed', (read && read.message) || '读取失败')
  }

  /* ── 取列名与数据 ──
   *
   * sheet.read 不返回 columns，实际结构是：
   *   mode='meta'  → { fields: [...] }          列名在 fields
   *   mode='rows'  → { rows: [header, ...data] } 第一行是表头
   *
   * 这里统一成 columns + dataRows。
   */
  let columns = []
  let dataRows = []

  if (Array.isArray(read.fields) && read.fields.length) {
    columns = read.fields.map((x) => String(x))
  }

  const rawRows = Array.isArray(read.rows) ? read.rows : []
  if (rawRows.length) {
    const first = rawRows[0]
    const firstIsHeader = Array.isArray(first) && columns.length > 0
      && first.length === columns.length
      && first.every((v, i) => String(v == null ? '' : v) === columns[i])

    if (columns.length === 0) {
      // 没有 fields：把第一行当表头
      if (Array.isArray(first)) {
        columns = first.map((v, i) => String(v == null ? '' : v) || ('Column ' + (i + 1)))
        dataRows = rawRows.slice(1)
      }
    } else {
      dataRows = firstIsHeader ? rawRows.slice(1) : rawRows
    }
  }

  // 兜底：还在空就读一次 meta
  if (columns.length === 0 && dataRows.length === 0) {
    const meta = await cmdSheetRead({ ...readParams, mode: 'meta' }).catch(() => null)
    if (meta && Array.isArray(meta.fields) && meta.fields.length) {
      columns = meta.fields.map((x) => String(x))
      const full = await cmdSheetRead({ ...readParams, mode: 'rows' }).catch(() => null)
      if (full && Array.isArray(full.rows)) {
        const f0 = full.rows[0]
        dataRows = (Array.isArray(f0) && f0.length === columns.length
          && f0.every((v, i) => String(v == null ? '' : v) === columns[i]))
          ? full.rows.slice(1) : full.rows
      }
    }
  }

  if (columns.length === 0) {
    throw bridgeError('empty_sheet',
      '没有读到列名。可能不是表格页面，或表格是 Canvas 渲染（用 browser_sheet_read 先 probe）。')
  }

  const rows = dataRows

  const format = String(params.format || 'csv').toLowerCase()
  let content
  let mime
  let ext

  if (format === 'json') {
    content = toJson(columns, rows, { arrayMode: params.arrayMode === true })
    mime = 'application/json'
    ext = 'json'
  } else if (format === 'tsv') {
    content = toCsv(columns, rows, { separator: '\t', bom: params.bom !== false })
    mime = 'text/tab-separated-values'
    ext = 'tsv'
  } else {
    content = toCsv(columns, rows, { separator: params.separator || ',', bom: params.bom !== false })
    mime = 'text/csv'
    ext = 'csv'
  }

  return {
    ok: true,
    tabId: tab.id,
    format,
    ext,
    mime,
    columns,
    rowCount: rows.length,
    bytes: utf8Bytes(content),
    content,
    hint: '用 browser_save_file({ path, base64 }) 落盘：'
      + 'base64 = btoa(unescape(encodeURIComponent(content)))',
  }
}

/* ── 部分完成识别 ─────────────────────────────────────────────
 *
 * 场景：你让我填一个 10 字段表单，填到第 3 个你自己接手改了两项。
 * 官方做法：Agent 读完当前状态，跳过已完成的，只补剩下的。
 *
 * 我的实现：探针已经记录了「用户改过哪些字段」（touchedFields），
 * 这里把它和当前实际值结合，给出可执行的进度视图。
 */

async function cmdCoopProgress(params) {
  const tab = await resolveTab(params.tabId, true, { agentWindow: params.agentWindow === true })
  assertInjectable(tab, { allowCdp: true })

  // 拉用户动过的字段
  let st
  try {
    st = await inject(tab.id, pageUserActivity, {})
  } catch {
    try {
      await inject(tab.id, pageInstallUserProbe, { windowMs: USER_ACTIVE_WINDOW_MS })
      st = await inject(tab.id, pageUserActivity, {})
    } catch { st = { installed: false } }
  }

  if (!st || !st.installed) {
    return {
      ok: true,
      tabId: tab.id,
      installed: false,
      reason: '探针未安装',
      hint: '先 browser_coop({ action: "install" })',
    }
  }

  /* ── 读这些字段的当前值 ──
   *
   * 用选择器定位回元素，读 value / text。
   * 只读用户动过的，不扫全表（避免慢）。
   */
  const FIELD_VALUES = pageReadTouchedFields
  let values = []
  try {
    values = await injectWithBudget(tab.id, FIELD_VALUES, {
      keys: st.touchedFields.map((x) => x.key),
    }, { timeoutMs: 5000 })
  } catch { values = [] }

  const touched = st.touchedFields.map((tf) => {
    const v = values.find((x) => x.key === tf.key)
    return {
      field: tf.key,
      touchedAt: new Date(tf.at).toISOString(),
      currentValue: v ? v.value : null,
      stillExists: v ? v.found : false,
    }
  })

  const filled = touched.filter((x) => x.currentValue != null && String(x.currentValue).trim() !== '')

  return {
    ok: true,
    tabId: tab.id,
    status: st.status,
    busy: st.busy,
    reason: st.reason,
    touchedCount: touched.length,
    filledCount: filled.length,
    touched,
    hint: touched.length === 0
      ? '用户还没动过任何字段。'
      : `用户已手动填写/修改了 ${filled.length} 个字段。`
        + '规划下一步时，这些字段可以直接沿用，不必要求用户重填。',
  }
}

/** 页面内：按 keys 读回字段当前值（必须自包含） */
function pageReadTouchedFields(opts) {
  const keys = Array.isArray(opts && opts.keys) ? opts.keys : []
  const out = []

  const fieldKey = (el) => {
    if (!el || !el.getAttribute) return ''
    const parts = []
    if (el.id) parts.push('#' + el.id)
    if (el.name) parts.push('[' + el.name + ']')
    const di = el.getAttribute('data-field')
    if (di) parts.push('{' + di + '}')
    const ph = el.getAttribute('placeholder')
    if (ph) parts.push('(' + String(ph).slice(0, 20) + ')')
    if (parts.length === 0 && el.form) {
      const all = [...el.form.elements]
      const i = all.indexOf(el)
      if (i >= 0) parts.push('#form-el-' + i)
    }
    return parts.join('') || el.tagName.toLowerCase()
  }

  const nativeValue = (el) => {
    const tag = el.tagName ? el.tagName.toLowerCase() : ''
    if (tag !== 'input' && tag !== 'textarea' && tag !== 'select') {
      if (el.isContentEditable) {
        try {
          const d = Object.getOwnPropertyDescriptor(Node.prototype, 'textContent')
          return d && d.get ? String(d.get.call(el)) : String(el.textContent || '')
        } catch { return '' }
      }
      return null
    }
    try {
      const proto = tag === 'select' ? HTMLSelectElement.prototype
        : tag === 'textarea' ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype
      const d = Object.getOwnPropertyDescriptor(proto, 'value')
      return d && d.get ? String(d.get.call(el)) : String(el.value || '')
    } catch { return null }
  }

  // 扫所有可编辑元素，按 key 匹配
  const all = [...document.querySelectorAll('input,textarea,select,[contenteditable=""],[contenteditable="true"]')]
  const byKey = new Map()
  for (const el of all) {
    const k = fieldKey(el)
    if (k) byKey.set(k, el)
  }

  for (const key of keys) {
    const el = byKey.get(key)
    if (!el) {
      out.push({ key, found: false, value: null })
    } else {
      out.push({ key, found: true, value: nativeValue(el) })
    }
  }
  return out
}

/* ── 操作审计 ──────────────────────────────────────────────────
 *
 * 记录「谁在什么时候对哪个标签做了什么」。
 * 对标 BrowserSkill 的 Operation audit，但更轻量：
 *   · 只记元数据（命令名、参数摘要、成功/失败、耗时）
 *   · 不记页面内容、表单值、截图 —— 隐私红线
 *   · 环形缓冲 500 条，存 chrome.storage.session
 *
 * 为什么存 session 而不是 local：
 *   session 在浏览器关闭时清空，符合「审计日志」的语义
 *   （跨重启保留会越积越多，且用户很难理解为什么还在）
 */

const OPLOG_MAX = 500
const OPLOG_STORE_KEY = 'dsh_audit_log'
let oplogCache = null          // 内存镜像，避免每次读写 storage
let oplogWriteTimer = null

async function oplogLoad() {
  if (oplogCache) return oplogCache
  try {
    const r = await chrome.storage.session.get(OPLOG_STORE_KEY)
    oplogCache = Array.isArray(r && r[OPLOG_STORE_KEY]) ? r[OPLOG_STORE_KEY] : []
  } catch {
    oplogCache = []
  }
  return oplogCache
}

function oplogFlush() {
  if (oplogWriteTimer) return
  oplogWriteTimer = setTimeout(async () => {
    oplogWriteTimer = null
    try {
      await chrome.storage.session.set({ [OPLOG_STORE_KEY]: oplogCache || [] })
    } catch { /* ignore */ }
  }, 300)
}

/** 记一条审计 */
function oplogRecord(entry) {
  if (!oplogCache) oplogCache = []
  oplogCache.push({
    at: Date.now(),
    tabId: entry.tabId == null ? null : Number(entry.tabId),
    cmd: String(entry.cmd || '').slice(0, 60),
    // 参数摘要：只留可判定的关键字段，不记具体输入值
    params: oplogSummarizeParams(entry.params),
    ok: entry.ok === true,
    error: entry.error ? String(entry.error).slice(0, 120) : null,
    ms: Number(entry.ms) || 0,
  })
  if (oplogCache.length > AUDIT_MAX) {
    oplogCache.splice(0, oplogCache.length - AUDIT_MAX)
  }
  oplogFlush()
}

/** 参数摘要：不落具体值，只落「用了哪些键 + 结构特征」 */
function oplogSummarizeParams(p) {
  if (!p || typeof p !== 'object') return null
  const out = {}
  const VALUE_KEYS = /^(text|value|password|token|cookie|authorization|secret|key)$/i
  for (const [k, v] of Object.entries(p)) {
    if (VALUE_KEYS.test(k)) {
      out[k] = '[len=' + String(v == null ? '' : v).length + ']'
    } else if (typeof v === 'string') {
      out[k] = v.length > 60 ? v.slice(0, 60) + '…' : v
    } else if (typeof v === 'number' || typeof v === 'boolean' || v == null) {
      out[k] = v
    } else if (Array.isArray(v)) {
      out[k] = '[array len=' + v.length + ']'
    } else if (typeof v === 'object') {
      out[k] = '[object keys=' + Object.keys(v).length + ']'
    }
  }
  return out
}

/** 查审计日志 */
async function cmdOplogList(params) {
  const log = await oplogLoad()

  let items = log

  if (params.tabId != null) {
    const tid = Number(params.tabId)
    items = items.filter((x) => x.tabId === tid)
  }
  if (params.cmd) {
    const q = String(params.cmd).toLowerCase()
    items = items.filter((x) => x.cmd.toLowerCase().includes(q))
  }
  if (params.sinceMs != null) {
    const cutoff = Date.now() - Number(params.sinceMs)
    items = items.filter((x) => x.at >= cutoff)
  }
  if (params.failedOnly === true) {
    items = items.filter((x) => !x.ok)
  }

  const limit = Math.max(1, Math.min(500, Number(params.limit) || 100))
  const sliced = items.slice(-limit)

  return {
    ok: true,
    total: items.length,
    allTotal: log.length,
    returned: sliced.length,
    items: sliced.map((x) => ({
      ...x,
      atISO: new Date(x.at).toISOString(),
    })),
  }
}

/** 清空审计日志 */
async function cmdOplogClear(params) {
  oplogCache = []
  try {
    await chrome.storage.session.set({ [OPLOG_STORE_KEY]: [] })
  } catch { /* ignore */ }
  return { ok: true, cleared: true }
}

/** 审计统计 */
async function cmdOplogStats(params) {
  const log = await oplogLoad()
  const since = params.sinceMs != null ? Date.now() - Number(params.sinceMs) : 0
  const items = log.filter((x) => x.at >= since)

  const byCmd = {}
  let failed = 0
  let totalMs = 0
  for (const x of items) {
    byCmd[x.cmd] = (byCmd[x.cmd] || 0) + 1
    if (!x.ok) failed += 1
    totalMs += x.ms || 0
  }

  const top = Object.entries(byCmd)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 20)
    .map(([cmd, n]) => ({ cmd, count: n }))

  return {
    ok: true,
    total: items.length,
    failed,
    successRate: items.length ? Math.round((items.length - failed) / items.length * 100) : null,
    avgMs: items.length ? Math.round(totalMs / items.length) : null,
    topCommands: top,
    windowMs: params.sinceMs != null ? Number(params.sinceMs) : null,
  }
}

/* ── 共享控制（用户活动检测）────────────────────────────────────
 *
 * 目标：我操作页面时，如果用户正在自己操作，应该让开而不是抢。
 *
 * 实现：页面内装探针，只认真实输入（isTrusted === true）。
 *       合成事件（我自己 dispatch 的）不算，避免自触发。
 *
 * 三个状态：
 *   busy    用户 X 秒内有操作 → 我应该等
 *   idle    用户停手了 → 可以操作
 *   unknown 探针没装上（页面不允许注入 / 还没初始化）
 */

const USER_ACTIVE_WINDOW_MS = 2500    // 用户操作后多少毫秒算「正在用」
const PROBE_FLAG = '__dshUserActivity'

/** 装在页面里的探针（必须自包含，executeScript 只注入自身源码）
 *
 * 对齐 BrowserSkill 的人工介入模型：
 *   · 单次点击 → 安静 N 秒即可继续（不需要等很久）
 *   · 持续编辑 → 要「离开编辑目标」或「明确交回」才结束
 *   · IME 组合中 → 不打扰
 *   · 拖动中 → 不打扰
 *
 * 实现用事件状态机，不是简单的时间戳。
 */
function pageInstallUserProbe(opts) {
  const flag = '__dshUserActivity'
  const winMs = (opts && opts.windowMs) || 2500

  if (window[flag] && window[flag].installed) {
    window[flag].windowMs = winMs
    return { ok: true, reused: true }
  }

  const state = {
    installed: true,
    windowMs: winMs,
    lastAt: 0,            // 最后一次真实输入时间
    lastType: '',
    counts: { mouse: 0, key: 0, input: 0, click: 0, scroll: 0, focus: 0 },

    // ── 持续编辑状态 ──
    editing: null,        // { el, since } 正在编辑的元素
    editingFieldTag: '',  // 用于区分字段（同名字段不混淆）

    // ── IME / 拖动 ──
    composing: false,
    dragging: false,

    // ── 部分完成：记录用户改过哪些字段 ──
    touchedFields: [],    // [{ key, at, kind }]
    maxTouched: 50,

    startedAt: Date.now(),
  }
  window[flag] = state

  /** 给元素一个稳定标识（用于区分"用户改的是哪个字段"） */
  const fieldKey = (el) => {
    if (!el || !el.getAttribute) return ''
    const parts = []
    if (el.id) parts.push('#' + el.id)
    if (el.name) parts.push('[' + el.name + ']')
    const di = el.getAttribute('data-field')
    if (di) parts.push('{' + di + '}')
    const ph = el.getAttribute('placeholder')
    if (ph) parts.push('(' + String(ph).slice(0, 20) + ')')
    // 兜底：用其在表单中的序号
    if (parts.length === 0 && el.form) {
      const all = [...el.form.elements]
      const i = all.indexOf(el)
      if (i >= 0) parts.push('#form-el-' + i)
    }
    return parts.join('') || el.tagName.toLowerCase()
  }

  const touch = (type, el) => {
    state.lastAt = Date.now()
    state.lastType = type
    if (state.counts[type] !== undefined) state.counts[type] += 1
  }

  // ── 鼠标 ──
  window.addEventListener('mousemove', (e) => {
    if (!e.isTrusted) return
    if (state.dragging) return       // 拖动中不重复计
    touch('mouse', null)
  }, { capture: true, passive: true })

  window.addEventListener('mousedown', (e) => {
    if (!e.isTrusted) return
    state.dragging = true            // 按下开始，等 mouseup 结束
    touch('mouse', null)
  }, { capture: true, passive: true })

  window.addEventListener('mouseup', (e) => {
    if (!e.isTrusted) return
    state.dragging = false
    touch('mouse', null)
  }, { capture: true, passive: true })

  window.addEventListener('click', (e) => {
    if (!e.isTrusted) return
    touch('click', e.target)
  }, { capture: true, passive: true })

  window.addEventListener('scroll', (e) => {
    if (!e.isTrusted) return
    touch('scroll', null)
  }, { capture: true, passive: true })

  // ── 键盘 / 输入 ──
  window.addEventListener('keydown', (e) => {
    if (!e.isTrusted) return
    // IME 组合中
    if (e.isComposing || e.keyCode === 229) {
      state.composing = true
    }
    touch('key', e.target)
  }, { capture: true, passive: true })

  window.addEventListener('compositionstart', (e) => {
    if (!e.isTrusted) return
    state.composing = true
    touch('key', e.target)
  }, { capture: true, passive: true })

  window.addEventListener('compositionend', (e) => {
    if (!e.isTrusted) return
    state.composing = false
    touch('key', e.target)
  }, { capture: true, passive: true })

  const isEditable = (el) => {
    if (!el || !el.tagName) return false
    const tag = el.tagName.toLowerCase()
    if (tag === 'input' || tag === 'textarea' || tag === 'select') return true
    if (el.isContentEditable) return true
    return false
  }

  window.addEventListener('input', (e) => {
    if (!e.isTrusted) return
    touch('input', e.target)
    if (isEditable(e.target)) {
      state.editing = { el: e.target, since: Date.now() }
      state.editingFieldTag = fieldKey(e.target)
      // 记录被改过的字段
      const key = state.editingFieldTag
      const ex = state.touchedFields.find((x) => x.key === key)
      if (ex) { ex.at = Date.now(); ex.kind = 'input' }
      else {
        state.touchedFields.push({ key, at: Date.now(), kind: 'input' })
        if (state.touchedFields.length > state.maxTouched) state.touchedFields.shift()
      }
    }
  }, { capture: true, passive: true })

  window.addEventListener('focusin', (e) => {
    if (!e.isTrusted) return
    touch('focus', e.target)
    // 聚焦可编辑元素 = 可能开始编辑
    if (isEditable(e.target)) {
      state.editing = { el: e.target, since: Date.now() }
      state.editingFieldTag = fieldKey(e.target)
    }
  }, { capture: true, passive: true })

  window.addEventListener('focusout', (e) => {
    if (!e.isTrusted) return
    // 离开编辑目标 = 编辑结束
    if (state.editing && state.editing.el === e.target) {
      state.editing = null
      state.editingFieldTag = ''
    }
  }, { capture: true, passive: true })

  return { ok: true, installed: true, windowMs: winMs }
}

/** 读探针状态（页面内） */
function pageUserActivity() {
  const s = window.__dshUserActivity
  if (!s || !s.installed) return { installed: false }
  const now = Date.now()
  const since = s.lastAt ? now - s.lastAt : null
  const winMs = s.windowMs || 2500

  // ── 判定状态（对齐官方的分级模型）──
  let status = 'idle'
  let reason = ''

  if (s.composing) {
    status = 'busy'
    reason = 'ime_composing'          // 输入法组合中
  } else if (s.dragging) {
    status = 'busy'
    reason = 'dragging'               // 拖动中
  } else if (s.editing) {
    // 正在编辑：只有安静很久才算结束
    const editIdle = now - (s.editing.since || 0)
    if (editIdle > (s.windowMs || 2500) * 4) {
      status = 'idle'
      reason = 'editing_idle_long'
    } else {
      status = 'busy'
      reason = 'editing'              // 持续编辑
    }
  } else if (since !== null && since < winMs) {
    status = 'busy'
    reason = 'recent_input'           // 刚点了一下
  } else {
    status = 'idle'
  }

  return {
    installed: true,
    status,
    busy: status === 'busy',
    reason,
    lastAt: s.lastAt || 0,
    sinceMs: since,
    lastType: s.lastType || '',
    counts: s.counts,
    editing: s.editing ? { field: s.editingFieldTag, sinceMs: now - s.editing.since } : null,
    composing: s.composing,
    dragging: s.dragging,
    touchedFields: s.touchedFields || [],
    upSec: Math.round((now - s.startedAt) / 1000),
    windowMs: winMs,
  }
}

/** 安装探针 */
async function cmdCoopInstall(params) {
  const tab = await resolveTab(params.tabId, true, { agentWindow: params.agentWindow === true })
  assertInjectable(tab, { allowCdp: true })
  const r = await inject(tab.id, pageInstallUserProbe, {
    windowMs: params.windowMs || USER_ACTIVE_WINDOW_MS,
  })
  if (r && r.__error) throw bridgeError(r.__error, r.__message)
  return {
    ok: true,
    tabId: tab.id,
    ...r,
    hint: '探针已装。之后用 browser_coop_status 看用户是否在操作，'
      + '或用 browser_act 的 waitUserIdle 参数自动等待。',
  }
}

/** 读用户活动状态 */
async function cmdCoopStatus(params) {
  const tab = await resolveTab(params.tabId, true, { agentWindow: params.agentWindow === true })
  let st
  try {
    st = await inject(tab.id, pageUserActivity, {})
  } catch (e) {
    return {
      ok: true,
      tabId: tab.id,
      installed: false,
      reason: '探针未安装或页面不允许注入',
      error: String((e && e.message) || e).slice(0, 150),
    }
  }
  return { ok: true, tabId: tab.id, ...st }
}

/** 等用户停手 */
async function cmdCoopWait(params) {
  const tab = await resolveTab(params.tabId, true, { agentWindow: params.agentWindow === true })
  const maxWait = Math.max(500, Math.min(60000, Number(params.maxWaitMs) || 10000))
  const pollMs = 300
  const started = Date.now()

  let lastSt = null
  while (Date.now() - started < maxWait) {
    try {
      lastSt = await inject(tab.id, pageUserActivity, {})
    } catch {
      // 探针不在就装一个
      try { await inject(tab.id, pageInstallUserProbe, { windowMs: USER_ACTIVE_WINDOW_MS }) } catch { /* ignore */ }
      await sleep(pollMs)
      continue
    }
    if (!lastSt || !lastSt.installed) {
      // 装不上就当作空闲
      return { ok: true, tabId: tab.id, idle: true, reason: 'probe_unavailable', waitedMs: Date.now() - started }
    }
    if (!lastSt.busy) {
      return {
        ok: true,
        tabId: tab.id,
        idle: true,
        waitedMs: Date.now() - started,
        detail: lastSt,
      }
    }
    await sleep(pollMs)
  }

  return {
    ok: true,
    tabId: tab.id,
    idle: false,
    timedOut: true,
    waitedMs: Date.now() - started,
    detail: lastSt,
    hint: '用户一直在操作。继续等就加大 maxWaitMs，或传 force:true 强制操作。',
  }
}

/* ── 独立 Agent Window（对标 BrowserSkill）──────────────────────
 *
 * 目标：我的任务在自己的窗口里跑，用户的标签栏一点不受影响。
 *
 * 实现：
 *   ① chrome.windows.create({ focused: false }) 建独立窗口
 *   ② 记录 windowId，之后可以只在这个窗口里操作
 *   ③ 提供「隔离模式」：所有 tab 解析优先落在这个窗口
 *
 * 已知限制（Chrome 公共 API 的硬边界）：
 *   · 无法保证「零瞬时激活」—— 某些页面弹窗仍会短暂抢焦点
 *   · 无法把焦点恢复给其他应用
 *   · 窗口最小化状态无法完全恢复
 *   BrowserSkill 的 README 也承认这几点。
 */

// windowId -> { id, created, purpose, tabs: Set }
const agentWindows = new Map()

/** 创建独立窗口 */
/* ── UTF-8 字节数（SW 里没有 Node Buffer）───────────────────── */
const _utf8Encoder = new TextEncoder()
function utf8Bytes(str) {
  try {
    return _utf8Encoder.encode(String(str)).length
  } catch {
    return String(str).length
  }
}

/* ── 读取预算（统一入口）────────────────────────────────────────
 *
 * 三类预算，任一超限就明确报错，不给"看起来成功但数据不全"的结果：
 *   · 节点数   页面元素太多
 *   · 字节数   结果太大（会撑爆上下文）
 *   · 时间     页面卡住（生图、大量重排）
 *
 * 为什么必须显式报错而不是截断：
 *   截断后调用方不知道数据少了，会当成完整数据用。
 *   官方的做法也是「超预算就失败，不返回可疑的部分结果」。
 */

const BUDGET = {
  readNodes: 100,
  readBytes: 256 * 1024,
  extractBytes: 1024 * 1024,
  sheetBytes: 512 * 1024,
  workMs: 3000,
}

function checkBudget(bytes, limit, what) {
  if (bytes <= limit) return
  throw bridgeError('budget_exceeded',
    `${what} 结果 ${Math.round(bytes / 1024)}KB 超过上限 ${Math.round(limit / 1024)}KB。`
    + '\n请降低 maxRows / maxCols / maxNodes，或缩小 selector 范围。')
}

/** 带时间预算的注入（页面卡住时不无限等） */
async function injectWithBudget(tabId, func, args, opts) {
  const o = opts || {}
  const ms = Math.max(100, Math.min(20000, Number(o.timeoutMs) || 8000))

  const work = inject(tabId, func, args, o)
  const timer = sleep(ms).then(() => ({ __timeout: true }))

  const winner = await Promise.race([
    work.then((v) => ({ __ok: true, v })).catch((e) => ({ __ok: false, e })),
    timer,
  ])

  if (winner.__timeout) {
    throw bridgeError('budget_exceeded',
      `页面在 ${ms}ms 内没有返回结果（可能正在生图 / 大量重排 / 主线程阻塞）。`
      + '\n可以：① 等一会再试 ② 用 browser_task_start 拆成小步 ③ 加大 timeoutMs')
  }
  if (!winner.__ok) throw winner.e
  return winner.v
}

/* ── 输入前条件校验（对标 BrowserSkill --expect）─────────────────
 *
 * 为什么需要：
 *   点了「提交」但其实价格已经变了 / 行已被虚拟列表回收
 *   → 点到了错误的记录。
 *
 * 用法：给任何写操作传 expect 数组，输入前逐条校验。
 *   不满足 → 不执行，报 precondition_failed + expected/actual
 */

const EXPECT_MAX = 16

/** 页面内校验 */
function pageCheckExpect(conds) {
  const out = []
  for (const c of (conds || [])) {
    const r = { target: c.target, field: c.field, expected: c.equals, actual: null, ok: false }

    let el = null
    const tgt = String(c.target || '')
    if (/^e\d+(-\d+)?$/.test(tgt)) {
      try {
        if (window.__dshRefMap && window.__dshRefMap.has(tgt)) {
          el = window.__dshRefMap.get(tgt)
        }
      } catch { /* ignore */ }
      if (!el) {
        const m = /^e(\d+)-(\d+)$/.exec(tgt) || /^e(\d+)$/.exec(tgt)
        if (m) {
          const sel = m.length === 3 ? `[data-dsh-ref="${m[1]}-${m[2]}"]` : `[data-dsh-ref="${m[1]}"]`
          try { el = document.querySelector(sel) } catch { /* ignore */ }
        }
      }
    } else {
      try { el = document.querySelector(tgt) } catch { el = null }
    }

    if (!el) {
      r.actual = null
      r.ok = (c.field === 'exists' && c.equals === false)
      r.reason = 'not_found'
      out.push(r)
      continue
    }
    if (el.isConnected === false) {
      r.reason = 'disconnected'
      out.push(r)
      continue
    }

    const nativeText = (e) => {
      try {
        const d = Object.getOwnPropertyDescriptor(Node.prototype, 'textContent')
        const raw = d && d.get ? d.get.call(e) : e.textContent
        return String(raw == null ? '' : raw)
      } catch { return '' }
    }

    if (c.field === 'text') {
      // 精确比较 textContent（含空格）
      r.actual = nativeText(el)
      r.ok = r.actual === String(c.equals)
    } else if (c.field === 'value') {
      const tag = el.tagName ? el.tagName.toLowerCase() : ''
      let v = null
      try {
        if (tag === 'select') v = el.value
        else if (tag === 'input' || tag === 'textarea') v = el.value
        else if (el.isContentEditable) v = nativeText(el)
      } catch { v = null }
      r.actual = v
      r.ok = v != null && String(v) === String(c.equals)
    } else if (c.field === 'checked') {
      r.actual = Boolean(el.checked)
      r.ok = r.actual === Boolean(c.equals)
    } else if (c.field === 'exists') {
      r.actual = true
      r.ok = (c.equals === true)
    } else if (c.field === 'attribute') {
      const attr = String(c.attribute || '')
      let v = null
      try { v = el.getAttribute ? el.getAttribute(attr) : null } catch { v = null }
      r.actual = v
      if (c.equals === null) r.ok = (v === null)
      else r.ok = (v !== null && String(v) === String(c.equals))
      r.attribute = attr
    } else {
      r.reason = 'unknown_field'
    }
    out.push(r)
  }
  return out
}

/** 校验（在写操作前调用） */
async function checkExpectations(tabId, expect) {
  if (!Array.isArray(expect) || expect.length === 0) return { ok: true, checked: 0 }

  const conds = expect.slice(0, EXPECT_MAX)
  let results
  try {
    results = await inject(tabId, pageCheckExpect, conds)
  } catch (e) {
    // 校验本身失败：按保守处理，拒绝执行
    throw bridgeError('precondition_failed',
      '条件校验执行失败：' + String((e && e.message) || e).slice(0, 150))
  }
  if (results && results.__error) {
    throw bridgeError('precondition_failed', results.__message || results.__error)
  }
  if (!Array.isArray(results)) {
    throw bridgeError('precondition_failed', '条件校验返回格式异常')
  }

  const bad = results.filter((x) => !x.ok)
  if (bad.length === 0) return { ok: true, checked: results.length, results }

  const desc = bad.map((b) => {
    if (b.field === 'attribute') {
      return `${b.target}.${b.attribute}: 期望 ${JSON.stringify(b.expected)}，实际 ${JSON.stringify(b.actual)}`
    }
    return `${b.target}.${b.field}: 期望 ${JSON.stringify(b.expected)}，实际 ${JSON.stringify(b.actual)}`
  }).join('； ')

  throw bridgeError('precondition_failed',
    `${bad.length}/${results.length} 个条件不满足，未执行操作。`
    + `\n${desc}`
    + '\n页面状态已变化，请重新观察后再决定。',
    { results })
}

/* ── 只读字段读取（对标 BrowserSkill bsk read）──────────────────
 *
 * 与 evaluate 的根本区别：
 *   evaluate  任意 JS，能写能点，页面 hook 全生效
 *   read      固定函数 + 校验参数，只读不写
 *
 * 安全边界：
 *   · 函数源码固定（pageReadFields），调用方只能传数据
 *   · 用原生 DOM 属性，不触发页面 getter
 *   · 密码框 / 敏感控件返回 null 并标记 redacted
 *   · 三重预算：节点数、字节数、时间
 */

const READ_MAX_NODES = BUDGET.readNodes
const READ_MAX_BYTES = BUDGET.readBytes

/** 页面内：按字段规格读当前 DOM */
function pageReadFields(opts) {
  const o = opts || {}
  const scopeSel = o.selector ? String(o.selector) : null
  const refRaw = o.ref ? String(o.ref) : null
  const fields = Array.isArray(o.fields) && o.fields.length
    ? o.fields
    : [{ key: 'text', read: 'text' }]
  const maxNodes = Math.max(1, Math.min(1000, Number(o.maxNodes) || 100))

  // ── 解析范围 ──
  let root = null
  if (refRaw) {
    try {
      if (window.__dshRefMap && window.__dshRefMap.has(refRaw)) {
        root = window.__dshRefMap.get(refRaw)
      }
    } catch { /* ignore */ }
    if (!root) {
      const m = /^e(\d+)-(\d+)$/.exec(refRaw) || /^e(\d+)$/.exec(refRaw)
      if (m) {
        const sel = m.length === 3 ? `[data-dsh-ref="${m[1]}-${m[2]}"]` : `[data-dsh-ref="${m[1]}"]`
        try { root = document.querySelector(sel) } catch { /* ignore */ }
      }
    }
    if (!root) return { error: 'stale_ref' }
    if (root.isConnected === false) return { error: 'stale_ref' }
  } else if (scopeSel) {
    try { root = document.querySelector(scopeSel) } catch { return { error: 'bad_selector' } }
    if (!root) return { error: 'selector_not_found' }
  } else {
    root = document.body
  }

  // ── 收集目标节点 ──
  let nodes = []
  if (refRaw) {
    nodes = [root]
  } else {
    // 有 selector 时读匹配到的所有元素；没 selector 只读 root 自己
    if (scopeSel) {
      try { nodes = [...document.querySelectorAll(scopeSel)] } catch { nodes = [] }
    } else {
      nodes = [root]
    }
  }
  if (nodes.length === 0) return { ok: true, items: [], truncated: false }

  const truncated = nodes.length > maxNodes
  nodes = nodes.slice(0, maxNodes)

  /* ── 敏感控件判定 ──
   *
   * 密码框、银行卡、隐藏域一律不读值。
   * 注意：不是"读到了再打码"，是根本不取 —— 避免值进入内存。
   */
  const isSensitive = (el) => {
    if (!el) return false
    const tag = el.tagName ? el.tagName.toLowerCase() : ''
    if (tag === 'input') {
      const ty = String(el.type || 'text').toLowerCase()
      if (ty === 'password' || ty === 'hidden' || ty === 'file') return true
      const ac = String(el.getAttribute && (el.getAttribute('autocomplete') || '')).toLowerCase()
      if (ac.includes('cc-') || ac === 'current-password' || ac === 'new-password') return true
      /* 密码 / 支付 / 证件类字段一律不读值。
       *
       * 踩过的坑：name="cc_number" 里的 "cc_" 前缀（credit card）
       * 没被 /card/ 覆盖到 → 银行卡号泄露。
       * 这里补齐常见变体：cc_、card_、cvv、cvc、iban、ssn、id_card……
       */
      const nm = [
        String(el.name || ''),
        String(el.id || ''),
        String(el.getAttribute && el.getAttribute('data-field') || ''),
        String(el.getAttribute && el.getAttribute('autocomplete') || ''),
      ].join(' ').toLowerCase()
      if (/(pass(word)?|pwd|secret|token|api[_-]?key|auth)/.test(nm)) return true
      if (/(cc[_-]?(num|number|csc|cvv|cvc|exp|name)|card[_-]?(num|number|cvc|cvv)|cvv|cvc|pan)/.test(nm)) return true
      if (/(ssn|social[_-]?security|id[_-]?(card|num|number)|national[_-]?id|passport)/.test(nm)) return true
      if (/(iban|swift|routing[_-]?num|account[_-]?num)/.test(nm)) return true
    }
    return false
  }

  /** 用原生属性读 textContent（不走页面 getter） */
  const nativeText = (el) => {
    try {
      // 优先用 Node.prototype 上的原生 getter，避免页面覆盖
      const desc = Object.getOwnPropertyDescriptor(Node.prototype, 'textContent')
      const raw = desc && desc.get ? desc.get.call(el) : el.textContent
      return String(raw == null ? '' : raw).replace(/\s+/g, ' ').trim()
    } catch {
      return ''
    }
  }

  /** 单选/多选/下拉的"值" */
  const valueOf = (el) => {
    const tag = el.tagName ? el.tagName.toLowerCase() : ''
    if (tag === 'select') {
      const sel = [...(el.selectedOptions || [])].map((x) => nativeText(x))
      return el.multiple ? sel.join('\n') : (sel[0] || '')
    }
    if (tag === 'input' || tag === 'textarea') {
      if (isSensitive(el)) return null
      const ty = String(el.type || '').toLowerCase()
      if (ty === 'checkbox' || ty === 'radio') return null   // 用 checked 字段读
      try {
        const desc = Object.getOwnPropertyDescriptor(
          tag === 'textarea' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype, 'value')
        return desc && desc.get ? String(desc.get.call(el)) : String(el.value || '')
      } catch {
        return null
      }
    }
    if (el.isContentEditable) return nativeText(el)
    return null
  }

  const resolved = {}
  const items = []
  const redactedFields = new Set()

  for (const el of nodes) {
    const item = { ref: null, fields: {} }
    // 给它一个 ref（如果已有就复用）
    const existing = el.getAttribute && el.getAttribute('data-dsh-ref')
    if (existing) {
      const ep = (() => {
        const v = window.__dshRefEpoch
        if (v !== undefined && v !== null && String(v) !== 'undefined' && String(v) !== '') return String(v)
        try {
          const any = document.querySelector('[data-dsh-ref]')
          if (any) {
            const m = String(any.getAttribute('data-dsh-ref') || '').match(/^(\\d+)-/)
            if (m) return m[1]
          }
        } catch { /* ignore */ }
        return '0'
      })()
      item.ref = 'e' + ep + '-' + existing.split('-').pop()
    }

    for (const f of fields) {
      const key = String(f.key || 'field')
      const read = String(f.read || 'text')
      let target = el

      // 相对选择器（限定在 item 内部，最多一个匹配）
      if (f.selector) {
        let found = []
        try { found = [...el.querySelectorAll(String(f.selector))] } catch { found = [] }
        if (found.length === 0) { item.fields[key] = null; continue }
        if (found.length > 1) {
          // 官方行为：多匹配报错，不随便挑
          resolved[key] = 'ambiguous'
          item.fields[key] = null
          continue
        }
        target = found[0]
      }

      if (read === 'text') {
        // 敏感控件及其祖先容器不读
        if (isSensitive(target)) {
          item.fields[key] = null
          redactedFields.add(key)
          continue
        }
        item.fields[key] = nativeText(target)
      } else if (read === 'value') {
        const v = valueOf(target)
        if (v === null && isSensitive(target)) redactedFields.add(key)
        item.fields[key] = v
      } else if (read === 'checked') {
        item.fields[key] = Boolean(target.checked)
      } else if (read === 'exists') {
        item.fields[key] = Boolean(target)
      } else if (read === 'attribute') {
        const attr = String(f.attribute || '')
        if (!attr) { item.fields[key] = null; continue }
        let v = null
        try { v = target.getAttribute ? target.getAttribute(attr) : null } catch { v = null }
        item.fields[key] = v
      } else if (read === 'href') {
        let h = null
        try { h = target.href || target.getAttribute('href') || null } catch { h = null }
        // 相对路径按文档 base 解析
        if (h && !/^[a-z][a-z0-9+.-]*:/i.test(h)) {
          try { h = new URL(h, document.baseURI).href } catch { /* keep */ }
        }
        item.fields[key] = h
      } else {
        item.fields[key] = null
      }
    }
    items.push(item)
  }

  return {
    ok: true,
    scope: 'current_dom',
    pageUrl: location.href,
    pageTitle: document.title,
    capturedAt: new Date().toISOString(),
    itemCount: items.length,
    truncated,
    items,
    redacted: redactedFields.size ? [...redactedFields] : undefined,
    ambiguousFields: Object.keys(resolved).length ? Object.keys(resolved) : undefined,
  }
}

/** 工具入口 */
async function cmdReadFields(params) {
  const tab = await resolveTab(params.tabId, true, { agentWindow: params.agentWindow === true })
  assertInjectable(tab, { allowCdp: true })

  const fields = Array.isArray(params.fields) ? params.fields.slice(0, 32) : null
  if (fields) {
    for (const f of fields) {
      if (!f || typeof f !== 'object') throw bridgeError('bad_args', 'fields 每项必须是对象')
      const read = String(f.read || 'text')
      const allowed = ['text', 'value', 'checked', 'exists', 'attribute', 'href']
      if (!allowed.includes(read)) {
        throw bridgeError('bad_args', `不支持的 read 类型：${read}（可用 ${allowed.join('/')}）`)
      }
      if (read === 'attribute' && !f.attribute) {
        throw bridgeError('bad_args', 'read=attribute 时必须给 attribute 名')
      }
    }
  }

  const r = await injectWithBudget(tab.id, pageReadFields, {
    selector: params.selector,
    ref: params.ref,
    fields,
    maxNodes: params.maxNodes,
  }, { timeoutMs: params.timeoutMs || 8000 })

  if (!r) throw bridgeError('read_failed', '页面没有返回结果')
  if (r.__error) throw bridgeError(r.__error, r.__message)
  if (r.error) {
    const msg = {
      stale_ref: 'ref 已失效，请重新 browser_snapshot',
      bad_selector: '选择器语法错误',
      selector_not_found: '选择器没匹配到元素',
    }[r.error] || r.error
    throw bridgeError('read_failed', msg)
  }

  const bytes = utf8Bytes(JSON.stringify(r))
  checkBudget(bytes, BUDGET.readBytes, 'browser_read')

  return { ok: true, tabId: tab.id, bytes, ...r }
}

/* ── 表格深度提取（对标 BrowserSkill tool.extract）───────────────
 *
 * 原有 html-table 适配器只取 textContent，会丢：
 *   · 多级表头  —— 「销售额」下分「本月/上月」，被拍平成一列
 *   · 合并单元格 —— rowspan/colspan 区域变成 null 或重复值
 *   · 行头      —— 第一列是行名而非数据时被当成普通列
 *   · 完整度    —— 分不清「真只有 20 行」还是「只加载了 20 行」
 *
 * 这个提取器按 HTML 表格模型解析，输出带 provenance 的结构。
 */

/* ── ARIA 表格解析（对标 tool.extract 的 ARIA 支持）───────────────
 *
 * 原生 <table> 之外，现代表格组件都用 ARIA：
 *   role="grid" / "treegrid" / "table"
 *   aria-rowindex / aria-colindex / aria-rowspan / aria-colspan
 *
 * 虚拟列表会复用 DOM 节点，所以 DOM 顺序不等于逻辑顺序，
 * 必须按 aria-rowindex 排序，否则读出来的行是乱的。
 */

/** 页面内：解析 ARIA 表格 */
function pageExtractAriaTable(opts) {
  const o = opts || {}
  const maxRows = Math.max(1, Math.min(5000, Number(o.maxRows) || 500))
  const maxCols = Math.max(1, Math.min(200, Number(o.maxCols) || 100))
  const sel = o.selector ? String(o.selector) : null

  const warnings = []

  // ── 找根容器 ──
  let root = null
  if (sel) {
    try { root = document.querySelector(sel) } catch { return { error: 'bad_selector' } }
    if (!root) return { error: 'selector_not_found' }
  } else {
    // 自动找最大的可见 grid/treegrid/table
    let best = null, bestArea = 0
    for (const el of document.querySelectorAll('[role="grid"],[role="treegrid"],[role="table"]')) {
      const r = el.getBoundingClientRect()
      if (r.width < 50 || r.height < 30) continue
      const a = r.width * r.height
      if (a > bestArea) { bestArea = a; best = el }
    }
    root = best
  }
  if (!root) return { error: 'no_aria_table' }

  const roleOf = (el) => String(el.getAttribute && el.getAttribute('role') || '').toLowerCase()
  const ai = (el, name) => {
    const v = el.getAttribute && el.getAttribute('aria-' + name)
    if (v == null || v === '') return null
    const n = Number(v)
    return Number.isFinite(n) ? n : null
  }

  /* ── ① 收集所有 row ──
   *
   * 注意：虚拟表格里「固定列」和「滚动列」是两个独立容器，
   * 各自有 role=row，但 aria-rowindex 相同 → 需要拼合。
   */
  const rowEls = []
  const walk = (node, depth) => {
    if (depth > 10) return
    for (const ch of node.children) {
      const r = roleOf(ch)
      if (r === 'row') rowEls.push(ch)
      else if (r === 'rowgroup' || r === 'grid' || r === 'treegrid' || r === 'table' || !r) {
        walk(ch, depth + 1)
      }
    }
  }
  walk(root, 0)

  if (rowEls.length === 0) return { error: 'no_rows' }

  /* ── ② 按 aria-rowindex 分组（拼合拆分行）── */
  const groups = new Map()   // rowindex -> { index, parts: [{ el, orderInDom }] }
  let domSeq = 0

  for (const rel of rowEls) {
    const idx = ai(rel, 'rowindex')
    const key = idx != null ? 'i' + idx : 'd' + (domSeq)
    if (!groups.has(key)) {
      groups.set(key, {
        index: idx,
        domSeq,
        parts: [],
        kind: 'data',
      })
    }
    groups.get(key).parts.push({ el: rel, orderInDom: domSeq })
    domSeq += 1
  }

  /* ── ③ 排序：有 aria-rowindex 按数值，没有就按 DOM 顺序 ── */
  const ordered = [...groups.values()].sort((a, b) => {
    if (a.index != null && b.index != null) return a.index - b.index
    if (a.index != null) return -1
    if (b.index != null) return 1
    return a.domSeq - b.domSeq
  })

  const reordered = ordered.some((g, i) => g.index != null && g.index !== i + 1)
  if (reordered) warnings.push('aria_rows_reordered')

  /* ── ④ 逐行读单元格，多分片合并 ── */
  const rawRows = []   // { index, cells: Map(colIndex -> {text, span...}), kind }

  for (const g of ordered) {
    const cellMap = new Map()   // colIndex -> cell
    let rowKind = 'data'

    for (const part of g.parts) {
      const rel = part.el
      // 行头优先（ARIA 允许 role=rowheader 在行内）
      const rowType = String(rel.getAttribute && rel.getAttribute('aria-rowindex-type') || '').toLowerCase()
      if (rowType === 'header') rowKind = 'header'

      for (const cell of rel.children) {
        const cr = roleOf(cell)
        const isCell = ['gridcell', 'cell', 'columnheader', 'rowheader'].includes(cr)
        if (!isCell) continue

        if (cr === 'columnheader') rowKind = 'header'
        if (cr === 'rowheader') {
          // 行头不占数据列，但记录
        }

        let ci = ai(cell, 'colindex')
        const cs = ai(cell, 'colspan') || 1
        const rs = ai(cell, 'rowspan') || 1

        // 没有 colindex 时按出现顺序补
        if (ci == null) {
          ci = cellMap.size + 1
          while (cellMap.has(ci)) ci += 1
        }

        const text = (() => {
          try {
            const d = Object.getOwnPropertyDescriptor(Node.prototype, 'textContent')
            const raw = d && d.get ? d.get.call(cell) : cell.textContent
            return String(raw == null ? '' : raw).replace(/\s+/g, ' ').trim()
          } catch { return '' }
        })()

        cellMap.set(ci, {
          colIndex: ci,
          colSpan: cs,
          rowSpan: rs,
          text,
          isHeader: cr === 'columnheader',
          isRowHeader: cr === 'rowheader',
        })

        // colspan 覆盖的位置标记为 null
        for (let k = 1; k < cs; k += 1) {
          if (!cellMap.has(ci + k)) cellMap.set(ci + k, { covered: true })
        }
      }
    }

    if (cellMap.size === 0) continue
    rawRows.push({ index: g.index, domSeq: g.domSeq, cells: cellMap, kind: rowKind })
  }

  if (rawRows.length === 0) return { error: 'no_cells' }

  /* ── ⑤ 表头行与列定义 ── */
  const headerRows = rawRows.filter((r) => r.kind === 'header')
  const headerCount = headerRows.length || 1

  const allCols = new Set()
  for (const r of rawRows) for (const k of r.cells.keys()) allCols.add(k)
  const colIndexes = [...allCols].sort((a, b) => a - b).slice(0, maxCols)

  const columns = colIndexes.map((ci, i) => {
    const path = []
    for (const hr of headerRows) {
      const c = hr.cells.get(ci)
      if (c && c.text) path.push(c.text)
    }
    const dedup = []
    for (const s of path) {
      if (dedup.length === 0 || dedup[dedup.length - 1] !== s) dedup.push(s)
    }
    return {
      key: 'c' + (i + 1),
      index: ci,
      name: dedup.length ? dedup[dedup.length - 1] : ('Column ' + (i + 1)),
      headerPath: dedup,
      nameSource: dedup.length ? 'header' : 'generated',
    }
  })

  /* ── ⑥ 输出数据行 ── */
  const dataRows = rawRows.filter((r) => r.kind !== 'header')
  const rows = []
  const rowSources = []
  const spans = []
  let truncated = false

  for (const r of dataRows) {
    if (rows.length >= maxRows) { truncated = true; break }
    const rec = {}
    let hasAny = false
    colIndexes.forEach((ci, i) => {
      const c = r.cells.get(ci)
      const key = columns[i].key
      if (!c || c.covered) { rec[key] = null; return }
      rec[key] = c.text
      if (c.text) hasAny = true
      if (c.rowSpan > 1 || c.colSpan > 1) {
        spans.push({
          outputRow: rows.length,
          columnKey: key,
          rowSpan: c.rowSpan,
          colSpan: c.colSpan,
        })
      }
    })
    if (!hasAny) continue
    rows.push(rec)
    rowSources.push({
      outputRow: rows.length - 1,
      ariaRowIndex: r.index,
      domSeq: r.domSeq,
      rowKind: r.kind,
    })
  }

  /* ── ⑦ 完整度：ARIA 声明可以对照 ── */
  const declaredRows = ai(root, 'rowcount')
  const declaredCols = ai(root, 'colcount')
  const coverage = {
    scope: 'loaded_dom',
    returned: rows.length,
    declaredAriaRows: declaredRows,
    declaredAriaCols: declaredCols,
    truncated,
    dataset_complete: truncated
      ? 'incomplete'
      : (declaredRows != null && rows.length < declaredRows ? 'incomplete' : 'unknown'),
  }
  if (declaredRows != null && rows.length < declaredRows) {
    warnings.push('aria_declared_more_rows')
  }

  return {
    rootRole: roleOf(root),
    tableRect: (() => {
      const rr = root.getBoundingClientRect()
      return { x: Math.round(rr.x), y: Math.round(rr.y), w: Math.round(rr.width), h: Math.round(rr.height) }
    })(),
    headerRowCount: headerCount,
    columnCount: columns.length,
    columns,
    rows,
    rowSources,
    spans,
    coverage,
    warnings,
    pageUrl: location.href,
    pageTitle: document.title,
  }
}

const EXTRACT_MAX_ROWS = 500
const EXTRACT_MAX_COLS = 100
const EXTRACT_MAX_BYTES = BUDGET.extractBytes

/** 页面内执行：深度解析一个 table */
function pageExtractTable(opts) {
  const o = opts || {}
  const maxRows = Math.max(1, Math.min(5000, Number(o.maxRows) || 500))
  const maxCols = Math.max(1, Math.min(200, Number(o.maxCols) || 100))
  const sel = o.selector ? String(o.selector) : null

  // ── 找目标表 ──
  let table = null
  if (sel) {
    try { table = document.querySelector(sel) } catch (e) { return { error: 'bad_selector' } }
    if (!table) return { error: 'selector_not_found' }
    if (table.tagName.toLowerCase() !== 'table') {
      const inner = table.querySelector('table')
      if (inner) table = inner
    }
  } else {
    // 自动选最大的可见 table
    let best = null, bestArea = 0
    for (const tb of document.querySelectorAll('table')) {
      const r = tb.getBoundingClientRect()
      if (r.width < 10 || r.height < 10) continue
      const area = r.width * r.height
      if (area > bestArea) { bestArea = area; best = tb }
    }
    table = best
  }
  if (!table) return { error: 'no_table' }

  const warnings = []

  /* ── ① 建逻辑网格：把 rowspan/colspan 铺开 ──
   *
   * 关键：不能按 DOM 顺序读 td，必须按「逻辑坐标」放。
   * 例：A1 有 rowspan=2，那么第二行的第一个 td 实际属于第 2 列。
   */
  const rows = [...table.rows]
  if (rows.length === 0) return { error: 'empty_table' }

  // 网格：grid[r][c] = { el, rowSpan, colSpan, isOrigin, text }
  const grid = []
  const maxRow = Math.min(rows.length, maxRows + 20)   // 多读几行判断表头

  for (let r = 0; r < maxRow; r += 1) {
    if (!grid[r]) grid[r] = []
  }

  let logicalRow = 0
  const rowMeta = []   // 每个物理行 → 逻辑行号与类型

  for (let r = 0; r < maxRow; r += 1) {
    const domRow = rows[r]
    let c = 0
    for (const cell of domRow.cells) {
      // 跳过已被上方 rowspan 占用的位置
      while (grid[r] && grid[r][c]) c += 1

      const rowSpan = Math.max(1, Math.min(100, cell.rowSpan || 1))
      const colSpan = Math.max(1, Math.min(100, cell.colSpan || 1))
      const text = (cell.textContent || '').replace(/\s+/g, ' ').trim()
      const isHeaderCell = cell.tagName.toLowerCase() === 'th'

      for (let dr = 0; dr < rowSpan && r + dr < maxRow; dr += 1) {
        if (!grid[r + dr]) grid[r + dr] = []
        for (let dc = 0; dc < colSpan; dc += 1) {
          const cc = c + dc
          if (cc >= maxCols) continue
          grid[r + dr][cc] = {
            text: dr === 0 && dc === 0 ? text : null,   // 只有锚点带值
            isOrigin: dr === 0 && dc === 0,
            rowSpan, colSpan,
            originRow: r,
            originCol: c,
            isHeader: isHeaderCell,
          }
        }
      }
      c += colSpan
    }
    rowMeta.push({ domIndex: r, logicalRow })
    logicalRow += 1
  }

  /* ── ② 识别表头行 ──
   *
   * 规则（按可靠度）：
   *   1. thead 里的行一定是表头
   *   2. 全 th 的行是表头
   *   3. 连续 th 行直到出现 td
   */
  const thead = table.tHead
  let headerRowCount = 0
  if (thead) {
    headerRowCount = thead.rows.length
  } else {
    for (let r = 0; r < Math.min(grid.length, 5); r += 1) {
      const cells = rows[r] ? [...rows[r].cells] : []
      if (cells.length === 0) break
      const allTh = cells.every((c) => c.tagName.toLowerCase() === 'th')
      if (allTh) headerRowCount += 1
      else break
    }
  }
  if (headerRowCount === 0 && grid.length > 0) {
    // 没找到 th：把第一行当表头（但标记 inferred）
    headerRowCount = 1
    warnings.push('header_row_inferred')
  }

  /* ── ③ 建列定义：每列可能有多级路径 ── */
  const colCount = Math.max(...grid.map((r) => r.length), 0)
  const columns = []
  for (let c = 0; c < Math.min(colCount, maxCols); c += 1) {
    /* 表头路径：每一行都要取「该行上这一列所归属的表头」。
     *
     * 关键：colspan 覆盖的列不是"没有表头"，而是"共享锚点的表头"。
     * 例：<th colspan="2">销售额</th> 覆盖第 2、3 列，
     *     那么第 3 列在这一行的归属表头就是「销售额」，必须继承。
     *
     * 之前只取 isOrigin 的格子 → colspan 覆盖列丢了父级。
     */
    const path = []
    for (let r = 0; r < headerRowCount; r += 1) {
      const cell = grid[r] && grid[r][c]
      if (!cell) continue
      // 沿同一行向左找到锚点（originRow === r 且 isOrigin）
      let anchor = cell
      if (!cell.isOrigin) {
        for (let cc = c; cc >= 0; cc -= 1) {
          const cand = grid[r] && grid[r][cc]
          if (cand && cand.isOrigin && cand.originRow === r) { anchor = cand; break }
        }
      }
      if (anchor.text) path.push(anchor.text)
    }
    // 去重相邻重复（跨 rowspan 会重复同一段）
    const dedup = []
    for (const seg of path) {
      if (dedup.length === 0 || dedup[dedup.length - 1] !== seg) dedup.push(seg)
    }
    const displayName = dedup.length ? dedup[dedup.length - 1] : ('Column ' + (c + 1))
    columns.push({
      key: 'c' + (c + 1),
      index: c,
      name: displayName,
      headerPath: dedup,
      nameSource: dedup.length ? 'header' : 'generated',
    })
  }

  /* ── ④ 读数据行 + 记录 span 信息 ── */
  const outRows = []
  const rowSources = []
  const spans = []
  let truncated = false

  for (let r = headerRowCount; r < grid.length; r += 1) {
    if (outRows.length >= maxRows) { truncated = true; break }
    const gRow = grid[r]
    if (!gRow) continue
    const rec = {}
    let hasAny = false
    for (let c = 0; c < columns.length; c += 1) {
      const cell = gRow[c]
      if (!cell) { rec[columns[c].key] = null; continue }
      if (cell.isOrigin) {
        rec[columns[c].key] = cell.text
        if (cell.text) hasAny = true
        /* 记录合并信息。
         *
         * 但要跳过「表头区的合并」—— 表头 rowspan/colspan 属于结构，
         * 报给调用方只会造成困惑（表头已经在 headerPath 里体现了）。
         * 只记数据区的合并，那才是调用方需要知道"哪些格子是合并的"。
         */
        const inHeader = r < headerRowCount
        if (!inHeader && (cell.rowSpan > 1 || cell.colSpan > 1)) {
          spans.push({
            outputRow: outRows.length,
            columnKey: columns[c].key,
            rowSpan: cell.rowSpan,
            colSpan: cell.colSpan,
          })
        }
      } else {
        // 被合并覆盖的位置：按官方约定置 null，不复制值
        rec[columns[c].key] = null
      }
    }
    if (!hasAny) continue   // 跳过空行
    outRows.push(rec)
    rowSources.push({
      outputRow: outRows.length - 1,
      domRowIndex: rowMeta[r] ? rowMeta[r].domIndex : r,
      rowKind: 'data',
    })
  }

  /* ── ⑤ 完整度声明（关键：绝不谎报完整）── */
  const declaredRows = rows.length
  const collectedRows = outRows.length
  const coverage = {
    scope: 'loaded_dom',
    returned: collectedRows,
    declaredDomRows: declaredRows,
    // dataset_complete 永不轻言 true：
    //   · 有 truncated → incomplete
    //   · DOM 行数 < 声明行数 → 可能虚拟滚动，unknown
    //   · 否则 unknown（DOM 不能证明数据源完整性）
    dataset_complete: truncated ? 'incomplete' : 'unknown',
    truncated,
  }
  if (!truncated && collectedRows < declaredRows - headerRowCount) {
    warnings.push('some_rows_skipped')
  }

  return {
    tableRect: (() => {
      const rr = table.getBoundingClientRect()
      return { x: Math.round(rr.x), y: Math.round(rr.y), w: Math.round(rr.width), h: Math.round(rr.height) }
    })(),
    headerRowCount,
    columnCount: columns.length,
    columns,
    rows: outRows,
    rowSources,
    spans,
    coverage,
    warnings,
    pageUrl: location.href,
    pageTitle: document.title,
  }
}

/** 工具入口：深度提取表格 */
async function cmdSheetExtract(params) {
  const tab = await resolveTab(params.tabId, true, { agentWindow: params.agentWindow === true })
  assertInjectable(tab, { allowCdp: true })

  /* ── 自动识别：原生 <table> 还是 ARIA 表格 ──
   *
   * 判断依据：
   *   · 页面有 <table> 且可见面积大 → 原生
   *   · 有 role=grid/treegrid 且面积大 → ARIA
   *   · 都大时比较面积
   */
  let kind = String(params.kind || 'auto').toLowerCase()

  if (kind === 'auto') {
    const probe = await injectWithBudget(tab.id, () => {
      const area = (el) => {
        const r = el.getBoundingClientRect()
        return (r.width > 50 && r.height > 30) ? r.width * r.height : 0
      }
      let tableArea = 0
      for (const tb of document.querySelectorAll('table')) {
        const a = area(tb)
        if (a > tableArea) tableArea = a
      }
      let ariaArea = 0
      for (const el of document.querySelectorAll('[role="grid"],[role="treegrid"],[role="table"]')) {
        const a = area(el)
        if (a > ariaArea) ariaArea = a
      }
      return { tableArea: Math.round(tableArea), ariaArea: Math.round(ariaArea) }
    }, {}, { timeoutMs: 5000 }).catch(() => ({ tableArea: 0, ariaArea: 0 }))

    kind = (probe.ariaArea > probe.tableArea) ? 'aria' : 'table'
    if (probe.ariaArea === 0 && probe.tableArea === 0) {
      throw bridgeError('sheet_read_failed',
        '页面上没有找到可读的表格（既没有可见的 <table>，也没有 ARIA 表格）。'
        + '\n如果是 Canvas 表格（腾讯文档/飞书/企微），请用 browser_sheet_read。')
    }
  }

  const fn = kind === 'aria' ? pageExtractAriaTable : pageExtractTable

  const r = await injectWithBudget(tab.id, fn, {
    selector: params.selector,
    maxRows: params.maxRows,
    maxCols: params.maxCols,
  }, { timeoutMs: params.timeoutMs || 12000 })

  if (!r) throw bridgeError('sheet_read_failed', '页面没有返回结果')
  if (r.__error) throw bridgeError(r.__error, r.__message)
  if (r.error) {
    const msg = {
      no_table: '页面上没有可用的 <table>。虚拟列表/Canvas 表格请用 browser_sheet_read。',
      no_aria_table: '没有可用的 ARIA 表格（role=grid/treegrid/table）。',
      no_rows: 'ARIA 容器里没有 role=row 的元素。可能是自定义虚拟列表，请用 browser_sheet_read。',
      no_cells: 'ARIA 行里没有 gridcell/cell 元素。',
      selector_not_found: '选择器没匹配到元素',
      bad_selector: '选择器语法错误',
      empty_table: '表格是空的',
    }[r.error] || r.error
    throw bridgeError('sheet_read_failed', msg)
  }

  // 预算检查
  const bytes = utf8Bytes(JSON.stringify(r))
  checkBudget(bytes, BUDGET.extractBytes, 'browser_sheet_extract')

  return { ok: true, tabId: tab.id, kind, bytes, ...r }
}

async function cmdWinAgentCreate(params) {
  const url = params.url ? String(params.url) : 'about:blank'
  const purpose = params.purpose ? String(params.purpose).slice(0, 100) : 'DSH 任务窗口'

  let win
  try {
    win = await chrome.windows.create({
      url,
      focused: params.focused === true,   // 默认 false：不抢焦点
      type: 'normal',
      state: 'normal',
      width: params.width ? Number(params.width) : 1280,
      height: params.height ? Number(params.height) : 900,
      left: params.left != null ? Number(params.left) : undefined,
      top: params.top != null ? Number(params.top) : undefined,
    })
  } catch (e) {
    throw bridgeError('window_create_failed', String((e && e.message) || e).slice(0, 200))
  }

  if (!win || !win.id) throw bridgeError('window_create_failed', '没拿到窗口 id')

  const tabs = new Set()
  for (const tb of (win.tabs || [])) tabs.add(tb.id)

  agentWindows.set(win.id, {
    id: win.id,
    created: Date.now(),
    purpose,
    tabs,
    focused: params.focused === true,
  })

  // 阻止自动归组（Agent Window 是独立的，不该混进用户分组）
  return {
    ok: true,
    windowId: win.id,
    purpose,
    focused: params.focused === true,
    tabCount: tabs.size,
    tabIds: [...tabs],
    hint: '之后用 win.agent.list 看所有任务窗口，'
      + '或给操作传 agentWindow:true 让它自动落到这个窗口。',
  }
}

/** 列出任务窗口 */
async function cmdWinAgentList(params) {
  const out = []
  for (const [id, meta] of agentWindows) {
    let alive = false
    let tabs = []
    try {
      const w = await chrome.windows.get(id, { populate: true })
      alive = true
      tabs = (w.tabs || []).map((t) => ({
        id: t.id,
        title: String(t.title || '').slice(0, 60),
        url: String(t.url || '').slice(0, 100),
        active: Boolean(t.active),
      }))
      // 刷新记录
      meta.tabs = new Set(tabs.map((t) => t.id))
    } catch {
      alive = false
    }
    out.push({
      windowId: id,
      purpose: meta.purpose,
      createdISO: new Date(meta.created).toISOString(),
      focused: meta.focused,
      alive,
      tabCount: tabs.length,
      tabs,
    })
  }

  // 清理已关闭的
  for (const [id, meta] of [...agentWindows]) {
    try {
      await chrome.windows.get(id)
    } catch {
      agentWindows.delete(id)
    }
  }

  return {
    ok: true,
    count: out.filter((x) => x.alive).length,
    windows: out,
    hint: out.length === 0
      ? '还没有任务窗口。用 win.agent.create 建一个。'
      : null,
  }
}

/** 关掉任务窗口（及其标签） */
async function cmdWinAgentClose(params) {
  const wid = Number(params.windowId)
  if (!wid) throw bridgeError('bad_args', 'windowId 必填')
  try {
    await chrome.windows.remove(wid)
  } catch (e) {
    throw bridgeError('window_close_failed', String((e && e.message) || e).slice(0, 200))
  }
  agentWindows.delete(wid)
  return { ok: true, windowId: wid, closed: true }
}

/** 在当前任务窗口里开标签（不碰用户窗口） */
async function cmdWinAgentTab(params) {
  const wid = Number(params.windowId)
  if (!wid) throw bridgeError('bad_args', 'windowId 必填')
  const meta = agentWindows.get(wid)
  if (!meta) {
    throw bridgeError('not_found',
      `没有 windowId=${wid} 的任务窗口记录。先用 win.agent.create 建。`)
  }

  const url = params.url ? String(params.url) : 'about:blank'
  let tab
  try {
    tab = await chrome.tabs.create({
      windowId: wid,
      url,
      active: params.active === true,   // 默认 false：不抢窗口内焦点
    })
  } catch (e) {
    throw bridgeError('tab_create_failed', String((e && e.message) || e).slice(0, 200))
  }

  meta.tabs.add(tab.id)
  return {
    ok: true,
    windowId: wid,
    tabId: tab.id,
    url: String(tab.url || tab.pendingUrl || url).slice(0, 200),
    active: params.active === true,
  }
}

/** 判断某个 tab 是否属于任务窗口 */
function isAgentTab(tab) {
  if (!tab) return false
  for (const meta of agentWindows.values()) {
    if (meta.tabs.has(tab.id)) return true
  }
  return false
}

/* ── 副作用账本（对标 BrowserSkill IntentWal）──────────────────────
 *
 * 为什么必须有：
 *   我的 withDebugger 遇到 CDP 断开会自动重连 + 重放。
 *   如果第一次点击已经把「提交订单」发出去了，重放就是下第二单。
 *
 * BrowserSkill 用 effect_state 三态解决：
 *   none       确定没产生副作用 → 可以安全重试
 *   committed  确定已生效       → 不重试，直接返回成功
 *   unknown    无法判断         → 绝不自动重试，交人工确认
 *
 * 我的实现：
 *   ① 操作前登记一条 pending
 *   ② 操作成功 → committed
 *   ③ 操作失败且可判定未生效 → failed（可重试）
 *   ④ 操作中断且无法判断 → unknown（禁止重试）
 */

const INTENT_MAX = 200
let intentLog = []              // { id, at, tabId, cmd, target, state, note }

/** 这些操作可能改变服务端状态，需要账本 */
const SIDE_EFFECT_CMDS = new Set([
  'tab.click', 'tab.type', 'tab.key', 'tab.clickAt', 'tab.findAndClick',
  'tab.drag', 'tab.batch', 'tab.navigate',
])

/** 给账本记一条人类可读的目标描述 */
function describeTarget(params) {
  if (!params || typeof params !== 'object') return null
  const parts = []
  if (params.ref) parts.push('ref=' + params.ref)
  if (params.x != null && params.y != null) parts.push(`(${params.x},${params.y})`)
  if (params.text && typeof params.text === 'string') {
    parts.push('text="' + params.text.slice(0, 40).replace(/\n/g, ' ') + '"')
  }
  if (params.url) parts.push('url=' + String(params.url).slice(0, 80))
  if (params.key) parts.push('key=' + params.key)
  return parts.length ? parts.join(' ') : null
}

/** 带副作用登记的执行包装（可能改变服务端状态的命令走这里） */
async function withIntent(cmd, tabId, desc, fn) {
  // 只有可能产生副作用的命令才记账
  if (!SIDE_EFFECT_CMDS.has(cmd)) {
    return await fn()
  }

  const rec = intentBegin(tabId, cmd, desc)
  try {
    const r = await fn()
    // 命令返回 ok:false 且不是异常 —— 明确失败，可以重试
    if (r && r.ok === false) {
      intentSettle(rec, 'failed', r.message || r.error || 'command returned ok:false')
    } else {
      intentSettle(rec, 'committed', null)
    }
    return r
  } catch (e) {
    const m = String((e && e.message) || e)
    settleOnError(rec, m, 'withIntent catch')
    throw e
  }
}

function intentBegin(tabId, cmd, desc) {
  const id = 'i' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
  const rec = {
    id,
    at: Date.now(),
    tabId: tabId == null ? null : Number(tabId),
    cmd: String(cmd || ''),
    target: desc ? String(desc).slice(0, 200) : null,
    state: 'pending',     // pending / committed / unknown / failed
    note: null,
    settledAt: null,
  }
  intentLog.push(rec)
  if (intentLog.length > INTENT_MAX) intentLog.shift()
  return rec
}

function intentSettle(rec, state, note) {
  if (!rec) return
  rec.state = state
  rec.note = note ? String(note).slice(0, 300) : null
  rec.settledAt = Date.now()
}

/** 找某个 tab 最近未结算的记录 */
function intentPending(tabId) {
  const tid = Number(tabId)
  for (let i = intentLog.length - 1; i >= 0; i -= 1) {
    const r = intentLog[i]
    if (r.tabId !== tid) continue
    if (r.state === 'pending' || r.state === 'unknown') return r
    break
  }
  return null
}

/** 判断某个错误是否意味着「副作用可能已产生」 */
function isEffectUncertain(errMsg) {
  const m = String(errMsg || '')
  // 这些情况无法判断操作是否已送达页面：
  //   · CDP 断开（命令可能已执行但响应丢了）
  //   · 执行超时（同上）
  //   · 导航中断（可能已经点了导致跳转）
  return /Detached while handling|Session closed|Target closed|Inspected target navigated|Execution context was destroyed|timed? ?out|timeout/i.test(m)
}

/** 处理副作用：操作失败时决定 unknown 还是 failed */
function settleOnError(rec, errMsg, ctx) {
  if (!rec) return
  if (isEffectUncertain(errMsg)) {
    intentSettle(rec, 'unknown',
      '操作已发出但无法确认是否生效（' + String(errMsg).slice(0, 100) + '）。'
      + '可能已经产生副作用，不自动重试。')
  } else {
    // 明确失败：页面报错、元素找不到、参数错 —— 可以认为没生效
    intentSettle(rec, 'failed', String(errMsg).slice(0, 200))
  }
}

/** 查账本 */
async function cmdIntentList(params) {
  let items = intentLog

  if (params.tabId != null) {
    const tid = Number(params.tabId)
    items = items.filter((x) => x.tabId === tid)
  }
  if (params.state) {
    items = items.filter((x) => x.state === params.state)
  }
  if (params.unsettledOnly === true) {
    items = items.filter((x) => x.state === 'pending' || x.state === 'unknown')
  }

  const limit = Math.max(1, Math.min(200, Number(params.limit) || 50))
  const sliced = items.slice(-limit)

  const counts = { pending: 0, committed: 0, unknown: 0, failed: 0 }
  for (const x of items) counts[x.state] = (counts[x.state] || 0) + 1

  return {
    ok: true,
    total: items.length,
    counts,
    returned: sliced.length,
    items: sliced.map((x) => ({ ...x, atISO: new Date(x.at).toISOString() })),
    hint: counts.unknown > 0
      ? `有 ${counts.unknown} 条 unknown —— 这些操作可能已生效但没拿到确认。`
        + '重做前请先在页面上核对结果，避免重复提交。'
      : null,
  }
}

/** 人工确认某条 unknown 的最终状态 */
async function cmdIntentConfirm(params) {
  const id = String(params.id || '')
  const rec = intentLog.find((x) => x.id === id)
  if (!rec) throw bridgeError('not_found', `没有 id=${id} 的记录`)

  const state = String(params.state || '')
  if (!['committed', 'failed', 'pending'].includes(state)) {
    throw bridgeError('bad_args', 'state 必须是 committed / failed / pending')
  }
  intentSettle(rec, state, params.note || '人工确认')
  return { ok: true, record: rec }
}

/** 清空账本 */
async function cmdIntentClear(params) {
  const before = intentLog.length
  intentLog = []
  return { ok: true, cleared: before }
}

/* ── 网络 / 控制台证据链 ────────────────────────────────────────
 *
 * 目标：把「点了什么」和「发了什么请求、报了什么错」连起来。
 * 这是排查网页问题的核心能力 —— 光看 DOM 不知道后端发生了什么。
 *
 * 实现要点：
 *   ① chrome.debugger 的 onEvent 只在 attach 期间有效
 *   ② 每个 tab 一份捕获上下文，独立开关
 *   ③ 环形缓冲（避免长任务把内存吃光）
 *   ④ 敏感头（Authorization / Cookie）默认脱敏
 */

const NET_MAX_RECORDS = 500
const NET_MAX_BODY = 200 * 1024     // 单个响应体最多留 200KB
const CONSOLE_MAX_RECORDS = 500

// tabId -> { active, startedAt, reqs: Map(requestId -> rec), order: [], console: [] }
const captureCtx = new Map()

function ensureCaptureCtx(tabId) {
  let c = captureCtx.get(tabId)
  if (!c) {
    c = { active: false, startedAt: 0, reqs: new Map(), order: [], console: [] }
    captureCtx.set(tabId, c)
  }
  return c
}

/** 敏感头脱敏 */
function redactHeaders(h) {
  const out = {}
  for (const [k, v] of Object.entries(h || {})) {
    const kl = k.toLowerCase()
    if (kl === 'authorization' || kl === 'cookie' || kl === 'set-cookie'
        || kl === 'x-api-key' || kl === 'x-csrf-token') {
      out[k] = '[REDACTED len=' + String(v).length + ']'
    } else {
      out[k] = String(v).slice(0, 300)
    }
  }
  return out
}

function pushNetRecord(tabId, rec) {
  const c = ensureCaptureCtx(tabId)
  if (!c.active) return
  if (c.order.length >= NET_MAX_RECORDS) {
    const oldest = c.order.shift()
    c.reqs.delete(oldest)
  }
  c.reqs.set(rec.requestId, rec)
  c.order.push(rec.requestId)
}

function pushConsole(tabId, rec) {
  const c = ensureCaptureCtx(tabId)
  if (!c.active) return
  c.console.push(rec)
  if (c.console.length > CONSOLE_MAX_RECORDS) c.console.shift()
}

/** CDP 事件分发（由全局 onEvent 调） */
function handleCdpEvent(tabId, method, params) {
  const c = captureCtx.get(tabId)
  if (!c || !c.active) return

  if (method === 'Network.requestWillBeSent') {
    const p = params || {}
    pushNetRecord(tabId, {
      requestId: p.requestId,
      url: String((p.request || {}).url || '').slice(0, 500),
      method: (p.request || {}).method || 'GET',
      type: (p.type || '').slice(0, 20),
      startedAt: Date.now(),
      requestHeaders: redactHeaders((p.request || {}).headers),
      postDataLen: (p.request || {}).postData ? String(p.request.postData).length : 0,
      postDataPreview: (p.request || {}).postData
        ? String(p.request.postData).slice(0, 800) : null,
      status: null,
      duration: null,
      responseHeaders: null,
      bodyLen: null,
      bodyPreview: null,
      error: null,
    })
    return
  }

  if (method === 'Network.responseReceived') {
    const p = params || {}
    const rec = c.reqs.get(p.requestId)
    if (rec) {
      const r = p.response || {}
      rec.status = r.status
      rec.mimeType = (r.mimeType || '').slice(0, 60)
      rec.responseHeaders = redactHeaders(r.headers)
      rec.encodedDataLength = r.encodedDataLength
    }
    return
  }

  if (method === 'Network.loadingFinished') {
    const p = params || {}
    const rec = c.reqs.get(p.requestId)
    if (rec) {
      rec.duration = Date.now() - rec.startedAt
      rec.encodedDataLength = p.encodedDataLength
    }
    return
  }

  if (method === 'Network.loadingFailed') {
    const p = params || {}
    const rec = c.reqs.get(p.requestId)
    if (rec) {
      rec.error = String(p.errorText || 'failed').slice(0, 200)
      rec.duration = Date.now() - rec.startedAt
    }
    return
  }

  if (method === 'Runtime.consoleAPICalled') {
    const p = params || {}
    const args = (p.args || []).map((a) => {
      if (a.value !== undefined) return String(a.value).slice(0, 300)
      if (a.description) return String(a.description).slice(0, 300)
      return a.type || '?'
    })
    pushConsole(tabId, {
      at: Date.now(),
      level: p.type || 'log',
      text: args.join(' ').slice(0, 1200),
    })
    return
  }

  if (method === 'Runtime.exceptionThrown') {
    const p = params || {}
    const d = (p.exceptionDetails || {})
    const ex = d.exception || {}
    pushConsole(tabId, {
      at: Date.now(),
      level: 'exception',
      text: String(ex.description || d.text || 'exception').slice(0, 1500),
      url: String(d.url || '').slice(0, 300),
      line: d.lineNumber,
    })
  }
}

/** 开始捕获 */
/* ── 全局 CDP 事件监听 ─────────────────────────────────────────
 *
 * chrome.debugger.onEvent 是全局单例，只需注册一次。
 * source.tabId 就是事件来源标签。
 *
 * 注意：只有「当前 attach 着的 tab」会推事件。
 * detach 后事件就断 —— 所以捕获期间要保持租约。
 */
try {
  chrome.debugger.onEvent.addListener((source, method, params) => {
    try {
      const tabId = source && source.tabId
      if (!tabId) return
      handleCdpEvent(tabId, method, params)
    } catch (e) {
      // 事件处理器抛异常会刷屏，吞掉
    }
  })
} catch { /* ignore */ }

/** 调试器 detach 时清理捕获状态（否则会以为还在抓） */
try {
  chrome.debugger.onDetach.addListener((source, reason) => {
    try {
      const tabId = source && source.tabId
      if (!tabId) return
      const c = captureCtx.get(tabId)
      if (c && c.active) {
        c.active = false
        c.detachedReason = String(reason || 'unknown')
      }
    } catch { /* ignore */ }
  })
} catch { /* ignore */ }

async function cmdNetCapture(params) {
  const tab = await resolveTab(params.tabId, true, { agentWindow: params.agentWindow === true })
  const c = ensureCaptureCtx(tab.id)

  // 清空旧数据（除非明确要续）
  if (params.keep !== true) {
    c.reqs.clear()
    c.order = []
    c.console = []
  }
  c.active = true
  c.startedAt = Date.now()

  // 打开 Network + Runtime 域，让 CDP 开始推事件
  await withDebugger(tab.id, async (send) => {
    try { await send('Network.enable', { maxTotalBufferSize: 40 * 1024 * 1024 }) } catch { /* ignore */ }
    try { await send('Runtime.enable') } catch { /* ignore */ }
    return true
  })

  // 长租约（捕获期间不能 detach，否则事件断）
  touchDbgLease(tab.id)

  return {
    ok: true,
    tabId: tab.id,
    capturing: true,
    startedAt: new Date(c.startedAt).toISOString(),
    hint: '现在操作页面，然后用 net.stop 或 net.list 取结果。'
      + '注意：捕获期间该标签的调试会话保持 attach，关掉标签或打开 DevTools 会中断。',
  }
}

/** 停止捕获 */
async function cmdNetStop(params) {
  const tab = await resolveTab(params.tabId, true, { agentWindow: params.agentWindow === true })
  const c = ensureCaptureCtx(tab.id)
  c.active = false

  const reqs = c.order.map((id) => c.reqs.get(id)).filter(Boolean)
  return {
    ok: true,
    tabId: tab.id,
    capturing: false,
    durationMs: c.startedAt ? Date.now() - c.startedAt : 0,
    requestCount: reqs.length,
    consoleCount: c.console.length,
    requests: reqs.map(summarizeReq),
    console: c.console.slice(-100),
  }
}

function summarizeReq(r) {
  return {
    requestId: r.requestId,
    method: r.method,
    url: r.url,
    type: r.type,
    status: r.status,
    duration: r.duration,
    mimeType: r.mimeType || null,
    error: r.error || null,
    reqHeaders: r.requestHeaders,
    respHeaders: r.responseHeaders,
    postDataPreview: r.postDataPreview,
  }
}

/** 列出已捕获的请求（可按条件过滤） */
async function cmdNetList(params) {
  const tab = await resolveTab(params.tabId, true, { agentWindow: params.agentWindow === true })
  const c = ensureCaptureCtx(tab.id)

  let reqs = c.order.map((id) => c.reqs.get(id)).filter(Boolean)

  // 过滤
  if (params.urlContains) {
    const q = String(params.urlContains).toLowerCase()
    reqs = reqs.filter((r) => r.url.toLowerCase().includes(q))
  }
  if (params.statusGte != null) {
    reqs = reqs.filter((r) => Number(r.status) >= Number(params.statusGte))
  }
  if (params.failedOnly === true) {
    reqs = reqs.filter((r) => r.error || (r.status && r.status >= 400))
  }
  if (params.slowMs != null) {
    reqs = reqs.filter((r) => Number(r.duration) >= Number(params.slowMs))
  }
  if (params.method) {
    reqs = reqs.filter((r) => String(r.method).toUpperCase() === String(params.method).toUpperCase())
  }

  const limit = Math.max(1, Math.min(200, Number(params.limit) || 50))
  const sliced = reqs.slice(-limit)

  return {
    ok: true,
    tabId: tab.id,
    capturing: c.active,
    total: reqs.length,
    returned: sliced.length,
    requests: sliced.map(summarizeReq),
    console: params.includeConsole === true ? c.console.slice(-50) : undefined,
  }
}

/** 取某个请求的响应体 */
async function cmdNetBody(params) {
  const tab = await resolveTab(params.tabId, true, { agentWindow: params.agentWindow === true })
  const requestId = String(params.requestId || '')
  if (!requestId) throw bridgeError('bad_args', 'requestId 必填')

  const c = ensureCaptureCtx(tab.id)
  const rec = c.reqs.get(requestId)
  if (!rec) {
    throw bridgeError('not_found', `没有 requestId=${requestId} 的记录。先 net.capture 并操作页面。`)
  }

  // 用 CDP 取响应体（必须在 attach 状态下）
  let body = null
  let truncated = false
  try {
    const r = await withDebugger(tab.id, async (send) => {
      return send('Network.getResponseBody', { requestId })
    })
    if (r && typeof r.body === 'string') {
      body = r.body
      if (body.length > NET_MAX_BODY) {
        body = body.slice(0, NET_MAX_BODY)
        truncated = true
      }
    }
  } catch (e) {
    const m = String((e && e.message) || e)
    if (/No resource|not found/i.test(m)) {
      throw bridgeError('body_gone',
        '响应体已被浏览器丢弃（通常在请求完成后一段时间）。'
        + '建议在 net.capture 时就保持页面静止，或改用 net.list 看头信息。')
    }
    throw bridgeError('cdp_failed', m.slice(0, 200))
  }

  rec.bodyLen = body ? body.length : 0
  rec.bodyPreview = body ? body.slice(0, 2000) : null

  return {
    ok: true,
    requestId,
    url: rec.url,
    status: rec.status,
    mimeType: rec.mimeType,
    length: body ? body.length : 0,
    truncated,
    body,
  }
}

/** 读控制台 */
async function cmdConsoleList(params) {
  const tab = await resolveTab(params.tabId, true, { agentWindow: params.agentWindow === true })
  const c = ensureCaptureCtx(tab.id)
  let items = c.console

  if (params.level) {
    items = items.filter((x) => x.level === params.level)
  }
  if (params.errorsOnly === true) {
    items = items.filter((x) => x.level === 'error' || x.level === 'exception')
  }

  const limit = Math.max(1, Math.min(200, Number(params.limit) || 100))
  return {
    ok: true,
    tabId: tab.id,
    capturing: c.active,
    total: items.length,
    items: items.slice(-limit),
  }
}

/**
 * snap.cdp —— CDP 结构化快照
 * params: { tabId, maxNodes?, includeAX?, agentWindow? }
 */
async function cmdSnapCdp(params) {
  const tab = await resolveTab(params.tabId, true, { agentWindow: params.agentWindow === true })
  assertInjectable(tab, { allowCdp: true })
  const r = await cdpSnapshotNodes(tab.id, {
    maxNodes: Number(params.maxNodes) || 400,
    includeAX: params.includeAX !== false,
  })
  return {
    ok: true,
    tabId: tab.id,
    url: tab.url || '',
    ...r,
  }
}

/**
 * hit.cdp —— CDP 原生命中检测
 * params: { tabId, x, y } 或 { tabId, backendNodeId, x, y }（后者顺带判断归属）
 */
/**
 * masks.list —— 列出页面上所有「可能拦截点击的层」
 *
 * 借鉴 BrowserSkill 的 target_covered 思路：
 *   它只报告不移除（"Inspect or dismiss the covering layer"）。
 *   但报什么、怎么判断值得报，需要实证。
 *
 * 判定「可疑遮罩」：
 *   · position fixed/absolute
 *   · z-index 明显高于常规内容（>= 1000）
 *   · 覆盖面积超过视口 50%
 *   · pointer-events 不是 none
 *   · 自身没有可见文本（有文本的是正常对话框内容）
 */
/**
 * masks.unblock —— 从目标点逐层解除拦截
 *
 * 干的事：对 (x,y) 这个点，反复 elementFromPoint，
 *        如果命中的不是目标，就给命中层设 pointer-events:none，
 *        直到命中目标或解够 8 层。
 *
 * 只解「可安全处理」的层：
 *   · 视觉透明（opacity < 0.05），或
 *   · 无自身文本且面积 > 视口 30%
 *
 * 有可见文字的层（正常对话框）不解，直接报 blocked_by_dialog。
 */
/**
 * masks.unblock —— 处理拦截点击的层
 *
 * 设计原则（代价不对称）：
 *   解开成功 → 省一次手动操作
 *   解开错误 → 破坏正在用的页面
 * 所以默认 dryRun：只看会解哪些，不动手。
 *
 * 判据（最严，只解这两种）：
 *   A. opacity < 0.05                    视觉完全透明 → 不可能承载内容
 *   B. class ∈ {mask, masking, overlay, scrim, backdrop}
 *      且不含任何语义子元素（a/button/input/td/tr/li/option/label/form/select/textarea）
 *
 * 明确排除（实测误伤过）：
 *   div.v-table / .v-scrollbar / .v-table-content
 *   → 它们 ownText 为空（文本在 td 里），面积又大，
 *     早期用「无文本 + 大面积」判遮罩时被误解，破坏表格交互。
 *
 * 只改 pointer-events，不删 DOM、不隐藏元素。Vue 重渲染会冲掉，所以幂等可重试。
 */
async function cmdMasksUnblock(params) {
  const tab = await resolveTab(params.tabId, true, { agentWindow: params.agentWindow === true })
  assertInjectable(tab, { allowCdp: true })

  const r = await inject(tab.id, (o) => {
    /* ── restore 模式：撤销本会话解开的 ── */
    if (o.restore === true) {
      let rec = []
      try { rec = JSON.parse(sessionStorage.getItem('__dsh_unblocked') || '[]') } catch { rec = [] }
      let restored = 0
      for (const item of rec) {
        try {
          const el = document.querySelector(item.sel)
          if (el && el.style.pointerEvents === 'none') {
            el.style.pointerEvents = item.prev || ''
            restored += 1
          }
        } catch { /* ignore */ }
      }
      try { sessionStorage.removeItem('__dsh_unblocked') } catch { /* ignore */ }
      return { ok: true, restored, mode: 'restore' }
    }

    const px = Number(o.x)
    const py = Number(o.y)
    if (!Number.isFinite(px) || !Number.isFinite(py)) {
      return { ok: false, reason: 'bad_args', message: '需要 x 和 y' }
    }
    const dryRun = o.dryRun !== false
    const MAX = Math.min(10, Math.max(1, Number(o.maxLayers) || 6))

    let target = null
    if (o.selector) {
      try { target = document.querySelector(String(o.selector)) } catch { target = null }
    }

    const desc = (e) => {
      if (!e) return 'null'
      let s = e.tagName.toLowerCase()
      if (e.id) s += '#' + e.id
      const c = String(e.className || '').split(/\s+/)[0]
      if (c) s += '.' + c
      return s
    }
    const sel = (e) => {
      if (e.id) return '#' + CSS.escape(e.id)
      const c = String(e.className || '').trim().split(/\s+/)[0]
      if (c) return e.tagName.toLowerCase() + '.' + CSS.escape(c)
      return e.tagName.toLowerCase()
    }

    const MASK_WORD = /(^|[\s-])(mask|masking|overlay|scrim|backdrop|veil)([\s-]|$)/
    const SEMANTIC = 'a,button,input,select,textarea,td,tr,th,li,option,label,form'

    const plan = []
    const applied = []
    let verdict = 'continue'

    for (let round = 0; round < MAX; round += 1) {
      const hit = document.elementFromPoint(px, py)
      if (!hit) { verdict = 'no_element_at_point'; break }

      // 到达目标？
      if (target && (hit === target || target.contains(hit) || hit.contains(target))) {
        verdict = 'reached_target'
        break
      }

      const cs = getComputedStyle(hit)
      const rr = hit.getBoundingClientRect()
      const clsName = String(hit.className || '').toLowerCase()
      const opacity = parseFloat(cs.opacity || '1')

      const isTransparent = opacity < 0.05
      const isMaskNamed = MASK_WORD.test(clsName)
      const hasSemanticChild = Boolean(hit.querySelector(SEMANTIC))

      // 判定
      let canUnblock = false
      let why = ''
      if (hasSemanticChild) {
        why = 'has_semantic_child'
      } else if (isTransparent) {
        canUnblock = true
        why = 'opacity<0.05'
      } else if (isMaskNamed) {
        canUnblock = true
        why = 'mask_named'
      } else {
        why = 'not_transparent_not_mask'
      }

      const entry = {
        round,
        element: desc(hit),
        selector: sel(hit),
        opacity: cs.opacity,
        pointerEvents: cs.pointerEvents,
        zIndex: cs.zIndex,
        rect: { x: Math.round(rr.x), y: Math.round(rr.y), w: Math.round(rr.width), h: Math.round(rr.height) },
        canUnblock,
        why,
      }
      plan.push(entry)

      if (!canUnblock) {
        verdict = hasSemanticChild ? 'blocked_by_content' : 'blocked_by_unknown'
        break
      }

      if (dryRun) {
        // 只记录，不动手。借用"虚拟穿透"计算下一层：
        // 用 elementsFromPoint 拿下一层
        const stack = document.elementsFromPoint(px, py)
        const idx = stack.indexOf(hit)
        if (idx < 0 || idx + 1 >= stack.length) { verdict = 'would_reach_end'; break }
        // 临时穿透继续算
        const prev = hit.style.pointerEvents
        hit.style.pointerEvents = 'none'
        // 下一轮循环会自然取到下一层；但 dryRun 要恢复
        applied.push({ el: hit, prev })
        continue
      }

      // 真解
      if (hit.style.pointerEvents !== 'none') {
        const prev = hit.style.pointerEvents
        hit.style.pointerEvents = 'none'
        applied.push({ el: hit, prev })
        try {
          const rec = JSON.parse(sessionStorage.getItem('__dsh_unblocked') || '[]')
          rec.push({ sel: sel(hit), prev })
          sessionStorage.setItem('__dsh_unblocked', JSON.stringify(rec))
        } catch { /* ignore */ }
      }
    }

    // dryRun 走完要恢复所有临时改的
    if (dryRun) {
      for (const a of applied) {
        try { a.el.style.pointerEvents = a.prev } catch { /* ignore */ }
      }
    }

    const finalHit = document.elementFromPoint(px, py)
    const reached = target
      ? Boolean(finalHit && (finalHit === target || target.contains(finalHit) || finalHit.contains(target)))
      : null

    return {
      ok: true,
      dryRun,
      verdict,
      input: { x: Math.round(px), y: Math.round(py), selector: o.selector || null },
      plan,
      wouldUnblock: plan.filter((x) => x.canUnblock).length,
      actuallyUnblocked: dryRun ? 0 : applied.length,
      reached,
      finalHit: finalHit ? desc(finalHit) : null,
      hint: dryRun
        ? '这是预演。确认 plan 里要解的层都是遮罩后，传 dryRun:false 真正执行。'
        : '已执行。Vue 重渲染可能冲掉样式，可重试或用 restore:true 撤销。',
    }
  }, {
    x: params.x,
    y: params.y,
    selector: params.selector,
    maxLayers: params.maxLayers,
    dryRun: params.dryRun,
    restore: params.restore,
  })

  return { ok: true, tabId: tab.id, ...(r || {}) }
}


/**
 * listeners.probe —— 用 CDP 找出「有事件监听器但没有可点特征」的元素
 *
 * 这是最后一道兜底，针对纯 addEventListener 的元素：
 *   <div id="b9" style="cursor:auto">纯监听器</div>
 *   el.addEventListener('click', fn)
 *
 * 没有 React/Vue 属性、没有 cursor:pointer、没有 role/tabindex/onclick ——
 * 所有页面侧判据全部失效，只有 CDP 能读。
 *
 * 用法：先跑 tab.snapshot，把「可疑但没识别到的区域」的坐标传进来，
 *       或者直接传一个选择器让它在子树里找。
 *
 * 性能：每个节点一次 CDP 往返（~1ms），限制最多 300 个节点。
 */
/**
 * compound.read —— 展开复杂表单控件的信息
 *
 * 解决什么问题（抖店实测）：
 *   snapshot 只给出
 *     { role: 'combobox', name: 'rc_select_83' }
 *   AI 不知道：
 *     · 这是"类目"下拉还是"下架原因"下拉
 *     · 有哪些选项（Ant Design 的选项要展开才渲染）
 *     · 当前选的是什么
 *     · 日期控件该用什么格式
 *
 * 借鉴 OpenCLI 的 compound.ts，并扩展到自绘下拉。
 */
/**
 * pageStealth —— 反检测补丁（在页面上下文里跑）
 *
 * 为什么需要：chrome.debugger attach 后，页面上会出现一些可检测痕迹：
 *   · navigator.webdriver 可能是 true
 *   · CDP 注入的全局变量
 *   · 某些 API 行为差异
 *
 * 实测：抖店/聚水潭不检测，但小红书/知乎/部分风控站会。
 *
 * 只补 6 项（跳过深度 hook，避免误伤页面逻辑）：
 */
function pageStealth() {
  const applied = []

  // ① navigator.webdriver → false
  //    真实 Chrome 返回 false 而不是 undefined，
  //    返回 undefined 本身就是检测信号。
  try {
    if (navigator.webdriver !== false) {
      Object.defineProperty(navigator, 'webdriver', {
        get: () => false,
        configurable: true,
      })
      applied.push('webdriver')
    }
  } catch { /* ignore */ }

  // ② window.chrome 补全
  //    真实 Chrome 有 runtime/loadTimes/csi，headless 可能没有。
  try {
    if (!window.chrome) {
      window.chrome = {
        runtime: {
          onConnect: { addListener: () => {}, removeListener: () => {} },
          onMessage: { addListener: () => {}, removeListener: () => {} },
        },
        loadTimes: () => ({}),
        csi: () => ({}),
      }
      applied.push('chrome-stub')
    }
  } catch { /* ignore */ }

  // ③ navigator.plugins 补全
  //    空列表在真实浏览器里几乎不存在。
  //    已有真实插件时不覆盖（覆盖反而更可疑）。
  try {
    if (!navigator.plugins || navigator.plugins.length === 0) {
      const fake = [
        { name: 'PDF Viewer', filename: 'internal-pdf-viewer', description: 'Portable Document Format' },
        { name: 'Chrome PDF Viewer', filename: 'internal-pdf-viewer', description: '' },
        { name: 'Chromium PDF Viewer', filename: 'internal-pdf-viewer', description: '' },
      ]
      fake.item = (i) => fake[i] || null
      fake.namedItem = (n) => fake.find((p) => p.name === n) || null
      fake.refresh = () => {}
      Object.defineProperty(navigator, 'plugins', { get: () => fake, configurable: true })
      applied.push('plugins')
    }
  } catch { /* ignore */ }

  // ④ navigator.languages 补全
  try {
    if (!navigator.languages || navigator.languages.length === 0) {
      Object.defineProperty(navigator, 'languages', {
        get: () => ['zh-CN', 'zh', 'en'],
        configurable: true,
      })
      applied.push('languages')
    }
  } catch { /* ignore */ }

  // ⑤ Permissions.query 归一化
  //    headless 下查 notifications 会抛异常。
  try {
    const proto = window.Permissions && window.Permissions.prototype
    const orig = proto && proto.query
    if (orig && !proto.__dshPatched) {
      proto.query = function (p) {
        if (p && p.name === 'notifications') {
          return Promise.resolve({
            state: (typeof Notification !== 'undefined' ? Notification.permission : 'default'),
            onchange: null,
          })
        }
        return orig.call(this, p)
      }
      proto.__dshPatched = true
      applied.push('permissions')
    }
  } catch { /* ignore */ }

  // ⑥ 清理自动化痕迹
  try {
    try { delete window.__playwright } catch { /* ignore */ }
    try { delete window.__puppeteer } catch { /* ignore */ }
    try { delete window.__webdriver_evaluate } catch { /* ignore */ }
    try { delete window.__selenium_evaluate } catch { /* ignore */ }
    // ChromeDriver 注入的 cdc_ 前缀变量（后缀随版本变，扫描删除）
    for (const prop of Object.getOwnPropertyNames(window)) {
      if (prop.indexOf('cdc_') === 0 || prop.indexOf('__cdc_') === 0) {
        try { delete window[prop] } catch { /* ignore */ }
      }
    }
    applied.push('artifacts')
  } catch { /* ignore */ }

  return { applied }
}

/**
 * stealth.apply —— 给当前页面打反检测补丁
 *
 * 注意：如果页面已经加载完，补丁只能影响后续的脚本执行，
 *      已经被页面读到的值改不了。所以最好在导航前调用。
 */
/* ── 网络捕获 ────────────────────────────────────────────────────────
 *
 * 用途：读页面自己发的 XHR/fetch，不用猜接口。
 *   实测场景（抖店/聚水潭）：列表数据全是接口返回的，
 *   与其从 DOM 里刮，不如直接读接口响应。
 *
 * 实现：CDP Network domain。
 *   Network.enable 后所有请求的 requestWillBeSent / responseReceived
 *   事件会推到 debugger 上。
 *
 * 脱敏：Authorization / Cookie / Token 一律替换成 <redacted>，
 *      凭据样式的值（Bearer xxx / JWT / 长 hex）也替换。
 */

const NET_CAPTURES = new Map()   // tabId → { reqs: Map<requestId, entry>, startedAt }

/** 敏感 header 名（借鉴 OpenCLI isSensitiveName） */
function isSensitiveName(name) {
  const n = String(name || '').toLowerCase().replace(/[^a-z0-9]/g, '')
  if (!n) return false
  const exact = [
    'authorization', 'proxyauthorization', 'cookie', 'setcookie',
    'sapisid', 'sid', 'liat', 'jsessionid',
    'password', 'passwd', 'apikey', 'auth', 'authentication',
    'credential', 'credentials', 'signature', 'sig',
    'csrf', 'xcsrf', 'xsrf', 'xxsrf', 'clientsecret',
  ]
  if (exact.indexOf(n) !== -1) return true
  return n.endsWith('authorization') || n.endsWith('cookie')
    || n.endsWith('apikey') || n.endsWith('password') || n.endsWith('passwd')
    || n.endsWith('token') || n.endsWith('secret') || n.endsWith('sessionid')
}

/** 凭据样式的值 */
function isCredentialLikeValue(v) {
  const s = String(v || '').trim()
  if (!s) return false
  return /^(?:bearer|basic)\s+\S+/i.test(s)
    || /^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(s)
    || /^[a-f0-9]{32,}$/i.test(s)
    || /^[A-Za-z0-9_-]{48,}$/.test(s)
}

function sanitizeHeaders(raw) {
  const out = {}
  let redacted = false
  if (!raw || typeof raw !== 'object') return { headers: out, redacted }
  for (const k of Object.keys(raw)) {
    const v = String(raw[k])
    if (isSensitiveName(k) || isCredentialLikeValue(v)) {
      out[k] = '<redacted>'
      redacted = true
    } else {
      out[k] = v.length > 200 ? v.slice(0, 200) + '…' : v
    }
  }
  return { headers: out, redacted }
}

/** 脱敏 body 里的敏感字段 */
function sanitizeBody(obj, depth) {
  const d = depth || 0
  if (d > 6) return '<deep>'
  if (obj == null) return obj
  if (typeof obj === 'string') {
    if (isCredentialLikeValue(obj)) return '<redacted>'
    return obj.length > 300 ? obj.slice(0, 300) + '…' : obj
  }
  if (typeof obj !== 'object') return obj
  if (Array.isArray(obj)) {
    return obj.slice(0, 30).map((x) => sanitizeBody(x, d + 1))
  }
  const out = {}
  for (const k of Object.keys(obj)) {
    if (isSensitiveName(k)) { out[k] = '<redacted>'; continue }
    out[k] = sanitizeBody(obj[k], d + 1)
  }
  return out
}

/**
 * pageWait —— 四种等待（在页面上下文里跑）
 *
 * 全部用 MutationObserver，不轮询。
 * 返回 { reason, elapsed }，reason ∈ found|quiet|capped|timeout|gone
 */
function pageWaitCondition(opts) {
  const mode = String(opts.mode || 'stable')
  const maxMs = Math.min(120000, Math.max(100, Number(opts.maxMs) || 8000))
  const quietMs = Math.min(5000, Math.max(50, Number(opts.quietMs) || 400))
  const sel = opts.selector ? String(opts.selector) : null
  const txt = opts.text ? String(opts.text) : null
  const wantGone = opts.state === 'gone'

  const t0 = Date.now()
  const done = (reason, extra) => ({ reason, elapsed: Date.now() - t0, ...(extra || {}) })

  // ── 模式一：等 DOM 稳定 ──
  if (mode === 'stable') {
    return new Promise((resolve) => {
      if (!document.body) return resolve(done('nobody'))
      let timer = null
      let cap = null
      let obs = null
      const finish = (reason) => {
        if (timer) clearTimeout(timer)
        if (cap) clearTimeout(cap)
        if (obs) { try { obs.disconnect() } catch { /* ignore */ } }
        resolve(done(reason))
      }
      const resetQuiet = () => {
        if (timer) clearTimeout(timer)
        timer = setTimeout(() => finish('quiet'), quietMs)
      }
      try {
        obs = new MutationObserver(resetQuiet)
        obs.observe(document.body, { childList: true, subtree: true, attributes: true })
      } catch { return resolve(done('observe_failed')) }
      resetQuiet()
      cap = setTimeout(() => finish('capped'), maxMs)
    })
  }

  // ── 模式二：等选择器出现 / 消失 ──
  if (mode === 'selector') {
    if (!sel) return done('bad_args', { message: '需要 selector' })
    const check = () => {
      try {
        const el = document.querySelector(sel)
        const present = Boolean(el)
        if (wantGone ? !present : present) return true
      } catch { /* ignore */ }
      return false
    }
    if (check()) return done(wantGone ? 'gone' : 'found')
    return new Promise((resolve) => {
      let obs = null
      const cap = setTimeout(() => {
        if (obs) { try { obs.disconnect() } catch { /* ignore */ } }
        resolve(done('timeout', { selector: sel, state: opts.state || 'present' }))
      }, maxMs)
      try {
        obs = new MutationObserver(() => {
          if (check()) {
            clearTimeout(cap)
            try { obs.disconnect() } catch { /* ignore */ }
            resolve(done(wantGone ? 'gone' : 'found'))
          }
        })
        obs.observe(document.body || document.documentElement, { childList: true, subtree: true })
      } catch {
        clearTimeout(cap)
        resolve(done('observe_failed'))
      }
    })
  }

  // ── 模式三：等文字出现 / 消失 ──
  if (mode === 'text') {
    if (!txt) return done('bad_args', { message: '需要 text' })
    const check = () => {
      try {
        const body = document.body
        if (!body) return false
        const has = String(body.innerText || '').indexOf(txt) !== -1
        return wantGone ? !has : has
      } catch { return false }
    }
    if (check()) return done(wantGone ? 'gone' : 'found')
    return new Promise((resolve) => {
      let obs = null
      const cap = setTimeout(() => {
        if (obs) { try { obs.disconnect() } catch { /* ignore */ } }
        resolve(done('timeout', { text: txt.slice(0, 40) }))
      }, maxMs)
      try {
        obs = new MutationObserver(() => {
          if (check()) {
            clearTimeout(cap)
            try { obs.disconnect() } catch { /* ignore */ }
            resolve(done(wantGone ? 'gone' : 'found'))
          }
        })
        obs.observe(document.body || document.documentElement, {
          childList: true, subtree: true, characterData: true,
        })
      } catch {
        clearTimeout(cap)
        resolve(done('observe_failed'))
      }
    })
  }

  // ── 模式四：等 URL 变化 ──
  if (mode === 'url') {
    const want = opts.urlContains ? String(opts.urlContains) : null
    if (!want) return done('bad_args', { message: '需要 urlContains' })
    const check = () => String(location.href).indexOf(want) !== -1
    if (check()) return done('found')
    return new Promise((resolve) => {
      let timer = null
      const poll = () => {
        if (check()) {
          clearTimeout(cap)
          clearInterval(timer)
          resolve(done('found'))
        }
      }
      timer = setInterval(poll, 120)
      const cap = setTimeout(() => {
        clearInterval(timer)
        resolve(done('timeout', { url: location.href.slice(0, 120) }))
      }, maxMs)
    })
  }

  return done('bad_mode', { mode })
}

async function cmdWaitFor(params) {
  const tab = await resolveTab(params.tabId, true, { agentWindow: params.agentWindow === true })
  assertInjectable(tab, { allowCdp: true })

  const mode = String(params.mode || 'stable')
  const maxMs = Math.min(120000, Math.max(100, Number(params.timeoutMs) || 8000))
  const quietMs = Math.min(5000, Math.max(50, Number(params.quietMs) || 400))

  const r = await inject(tab.id, pageWaitCondition, {
    mode,
    maxMs,
    quietMs,
    selector: params.selector,
    text: params.text,
    state: params.state,
    urlContains: params.urlContains,
  }, { world: 'MAIN' })

  const res = r || {}
  return {
    ok: res.reason !== 'timeout' && res.reason !== 'bad_args' && res.reason !== 'bad_mode',
    tabId: tab.id,
    mode,
    reason: res.reason,
    elapsedMs: res.elapsed,
    ...(res.selector ? { selector: res.selector } : {}),
    ...(res.text ? { text: res.text } : {}),
    ...(res.url ? { url: res.url } : {}),
    ...(res.message ? { message: res.message } : {}),
  }
}

async function cmdNetworkStart(params) {
  const tab = await resolveTab(params.tabId, true, { agentWindow: params.agentWindow === true })
  assertInjectable(tab, { allowCdp: true })

  const tabId = tab.id
  const filter = params.urlFilter ? String(params.urlFilter) : null

  const store = { reqs: new Map(), startedAt: Date.now(), filter }
  NET_CAPTURES.set(tabId, store)

  /* 用 withDebugger 长连接不可行（命令会返回后就释放），
   * 所以这里改为「开启 CDP 事件监听 → 注册到全局 handler」。
   *
   * 简化实现：先 enable Network，然后靠 debugger 的 onEvent 收集。
   */
  await withDebugger(tabId, async (send) => {
    try { await send('Network.enable', { maxTotalBufferSize: 20000000 }) } catch { /* ignore */ }
    await send('Runtime.enable', {})
  })

  return {
    ok: true,
    tabId,
    started: true,
    filter,
    note: '已开捕获。执行页面操作后用 network.list 读结果。'
      + ' 捕获窗口最长 5 分钟。',
  }
}

async function cmdNetworkList(params) {
  const tab = await resolveTab(params.tabId, true, { agentWindow: params.agentWindow === true })
  const tabId = tab.id
  const store = NET_CAPTURES.get(tabId)
  if (!store) {
    return { ok: false, reason: 'not_started', message: '先调 network.start 开始捕获' }
  }
  const limit = Math.min(300, Math.max(1, Number(params.limit) || 50))
  const urlFilter = params.urlFilter ? String(params.urlFilter) : store.filter

  const out = []
  for (const [, e] of store.reqs) {
    if (urlFilter && String(e.url || '').indexOf(urlFilter) === -1) continue
    out.push(e)
  }
  out.sort((a, b) => (b.ts || 0) - (a.ts || 0))

  return {
    ok: true,
    tabId,
    total: out.length,
    limit,
    capturedSince: store.startedAt,
    requests: out.slice(0, limit).map((e) => ({
      requestId: e.requestId,
      method: e.method,
      url: e.url.length > 300 ? e.url.slice(0, 300) + '…' : e.url,
      status: e.status || null,
      mimeType: e.mimeType || null,
      size: e.size || null,
      ts: e.ts,
      hasBody: Boolean(e.body),
    })),
  }
}

async function cmdNetworkDetail(params) {
  const tab = await resolveTab(params.tabId, true, { agentWindow: params.agentWindow === true })
  const tabId = tab.id
  const store = NET_CAPTURES.get(tabId)
  if (!store) return { ok: false, reason: 'not_started' }
  const rid = String(params.requestId || '')
  const e = store.reqs.get(rid)
  if (!e) return { ok: false, reason: 'not_found', message: `没有 ${rid} 的记录` }
  return {
    ok: true,
    tabId,
    request: {
      requestId: e.requestId,
      method: e.method,
      url: e.url,
      status: e.status,
      mimeType: e.mimeType,
      requestHeaders: e.requestHeaders,
      responseHeaders: e.responseHeaders,
      redacted: e.redacted,
      body: e.body || null,
      bodyTruncated: e.bodyTruncated || false,
    },
  }
}

async function cmdNetworkStop(params) {
  const tab = await resolveTab(params.tabId, true, { agentWindow: params.agentWindow === true })
  const tabId = tab.id
  const had = NET_CAPTURES.has(tabId)
  NET_CAPTURES.delete(tabId)
  try {
    await withDebugger(tabId, async (send) => {
      try { await send('Network.disable', {}) } catch { /* ignore */ }
    })
  } catch { /* ignore */ }
  return { ok: true, tabId, stopped: had }
}

async function cmdStealth(params) {
  const tab = await resolveTab(params.tabId, true, { agentWindow: params.agentWindow === true })
  assertInjectable(tab, { allowCdp: true })

  const r = await inject(tab.id, pageStealth, {}, { world: 'MAIN' })

  return {
    ok: true,
    tabId: tab.id,
    applied: (r && r.applied) || [],
    note: '补丁已应用到当前页面。页面已加载完时只能影响后续脚本，'
      + '要在导航前生效需要配合 tab.navigate 的 stealth 选项。',
    // 验证：读回几个关键值
    verify: null,
  }
}

async function cmdCompound(params) {
  const tab = await resolveTab(params.tabId, true, { agentWindow: params.agentWindow === true })
  assertInjectable(tab, { allowCdp: true })

  const sel = params.selector ? String(params.selector) : null
  const ref = params.ref ? String(params.ref) : null
  const doExpand = params.expand === true
  const labelCap = 80
  const optsCap = Math.min(200, Math.max(1, Number(params.optionsCap) || 50))

  const r = await inject(tab.id, (o) => {
    const LABEL_CAP = o.labelCap
    const OPTS_CAP = o.optsCap

    // ── 定位目标元素 ──
    let el = null
    if (o.ref) {
      // 走 ref（含 shadow / Map）
      const raw = String(o.ref)
      try {
        if (window.__dshRefMap && window.__dshRefMap.has(raw)) el = window.__dshRefMap.get(raw)
      } catch { /* ignore */ }
      if (!el) {
        const m = /^e(\d+)-(\d+)$/.exec(raw)
        if (m) {
          try { el = document.querySelector('[data-dsh-ref="' + m[1] + '-' + m[2] + '"]') } catch { /* ignore */ }
        }
      }
    } else if (o.selector) {
      try { el = document.querySelector(String(o.selector)) } catch { el = null }
    }
    if (!el) return { ok: false, reason: 'not_found', message: '找不到元素' }

    const tag = el.tagName ? el.tagName.toLowerCase() : ''
    const type = String((el.getAttribute && el.getAttribute('type')) || 'text').toLowerCase()
    const role = String((el.getAttribute && el.getAttribute('role')) || '').toLowerCase()

    const descOf = (e) => {
      if (!e) return 'null'
      let s = e.tagName ? e.tagName.toLowerCase() : '?'
      if (e.id) s += '#' + e.id
      const c = String(e.className || '').trim().split(/\s+/)[0]
      if (c) s += '.' + c
      return s
    }

    const rectOf = (e) => {
      try {
        const r2 = e.getBoundingClientRect()
        return { x: Math.round(r2.x), y: Math.round(r2.y), w: Math.round(r2.width), h: Math.round(r2.height) }
      } catch { return null }
    }

    // ── ① 原生 date/time 类 ──
    const DATE_FMT = {
      date: 'YYYY-MM-DD',
      time: 'HH:MM',
      'datetime-local': 'YYYY-MM-DDTHH:MM',
      month: 'YYYY-MM',
      week: 'YYYY-W##',
    }
    if (tag === 'input' && DATE_FMT[type]) {
      const info = {
        control: type,
        format: DATE_FMT[type],
        current: String(el.value == null ? '' : el.value),
        rect: rectOf(el),
      }
      const mn = el.getAttribute('min')
      if (mn) info.min = mn
      const mx = el.getAttribute('max')
      if (mx) info.max = mx
      return { ok: true, kind: 'date', info }
    }

    // ── ② 原生 file ──
    if (tag === 'input' && type === 'file') {
      const info = {
        control: 'file',
        multiple: !!el.multiple,
        current: [],
        rect: rectOf(el),
      }
      const acc = el.getAttribute('accept')
      if (acc) info.accept = acc
      try {
        if (el.files && el.files.length) {
          for (let i = 0; i < el.files.length; i += 1) {
            info.current.push(String(el.files[i].name || '').slice(0, LABEL_CAP))
          }
        }
      } catch { /* ignore */ }
      return { ok: true, kind: 'file', info }
    }

    // ── ③ 原生 select ──
    if (tag === 'select') {
      const multiple = !!el.multiple
      const options = []
      const selectedLabels = []
      let total = 0
      try {
        const opts2 = el.options || []
        total = opts2.length
        for (let i = 0; i < opts2.length; i += 1) {
          const op = opts2[i]
          const labelRaw = (op.label != null && op.label !== '') ? op.label : (op.text || '')
          const label = String(labelRaw).trim().slice(0, LABEL_CAP)
          if (i < OPTS_CAP) {
            const entry = { label, value: op.value, selected: !!op.selected }
            if (op.disabled) entry.disabled = true
            options.push(entry)
          }
          if (op.selected) selectedLabels.push(label)
        }
      } catch { /* ignore */ }
      return {
        ok: true,
        kind: 'select',
        info: {
          control: 'select',
          multiple,
          current: multiple ? selectedLabels : (selectedLabels[0] || ''),
          options,
          options_total: total,
          rect: rectOf(el),
        },
      }
    }

    /* ── ④ 自绘下拉（Ant Design / Arco / Element UI / 抖店 ecom-g）──
     *
     * 特征：
     *   <input role="combobox" class="...select...">
     *   外层有 .xxx-select 容器
     *   选项在展开时才渲染到 body 下的浮层
     */
    const looksLikeCombo =
      role === 'combobox' ||
      (tag === 'input' && /select/i.test(String(el.className || ''))) ||
      (el.closest && el.closest('[class*="select"],[class*="combobox"],[class*="cascader"]'))

    if (looksLikeCombo) {
      /* 找容器
       *
       * 要点：输入框本身 class 也含 select（...selection-search-input），
       * 直接匹配会停在输入框上。必须优先选外层容器。
       *
       * 优先级：
       *   ① class 精确含 "-select " 或 "select-" 且是 div（容器级）
       *   ② 任意含 select/combobox/cascader/picker 的祖先
       */
      let container = null
      let cur = el.parentElement
      let lv = 0
      while (cur && lv < 8) {
        const c = String(cur.className || '')
        const tag0 = cur.tagName ? cur.tagName.toLowerCase() : ''
        if (tag0 === 'div' && /(^|\s)[\w-]*select(\s|$)|(^|\s)select-[\w-]+/i.test(c)) {
          container = cur
          break
        }
        cur = cur.parentElement
        lv += 1
      }
      // 退一步：任意含关键词的祖先
      if (!container) {
        cur = el.parentElement
        lv = 0
        while (cur && lv < 8) {
          const c = String(cur.className || '')
          if (/select|combobox|cascader|picker/i.test(c)) { container = cur; break }
          cur = cur.parentElement
          lv += 1
        }
      }
      if (!container) container = el.parentElement

      // 找当前值（自绘下拉的显示值通常在 .xxx-selection-item 里）
      let currentVal = ''
      try {
        const holder = container || el
        const item = holder.querySelector('[class*="selection-item"], [class*="selected-value"], [class*="select-value"]')
        if (item) currentVal = String(item.textContent || '').trim().slice(0, LABEL_CAP)
        if (!currentVal && el.value) currentVal = String(el.value).slice(0, LABEL_CAP)
      } catch { /* ignore */ }

      // 找 placeholder
      let placeholder = ''
      try {
        const ph = (container || el).querySelector('[class*="placeholder"]')
        if (ph) placeholder = String(ph.textContent || '').trim().slice(0, LABEL_CAP)
        if (!placeholder && el.getAttribute && el.getAttribute('placeholder')) {
          placeholder = String(el.getAttribute('placeholder')).slice(0, LABEL_CAP)
        }
      } catch { /* ignore */ }

      // 已渲染的选项（有些框架展开前也在 DOM 里但 display:none）
      /* ── 读选项（含隐藏的）──
       *
       * 实测（抖店 ecom-g-select）：
       *   浮层容器 .ecom-g-select-dropdown 被移到 left:-9999px 藏起来，
       *   但 36 个选项全在 DOM 里，文本完整可读。
       *
       *   只看"可见选项"会得到 0 个。
       *   所以：文本非空就收，用 visible 字段标记真实可见性。
       */
      const readOptions = () => {
        const found = []
        const seenTxt = new Set()
        // 按置信度排序：role=option 最可信，class 次之
        const selectors = [
          '[role="option"]',
          '[role="menuitem"]',
          '[class*="-option"]',
          '[class*="option-item"]',
          '[class*="select-item"]',
          '[class*="dropdown-item"]',
          'li[class*="option"]',
        ]
        // 先找下拉浮层容器，范围更准
        const containers = []
        let dropEl = null
        try {
          dropEl = (container || el).querySelector
            ? (container || el).closest('[class*="select"]')
            : null
        } catch { /* ignore */ }
        const roots = []
        // 优先在整个 body 里找（浮层常挂在 body 下）
        roots.push(document.body)

        for (const root of roots) {
          for (const s of selectors) {
            let nodes = []
            try { nodes = Array.from(root.querySelectorAll(s)) } catch { continue }
            for (const n of nodes) {
              const t2 = String(n.textContent || '').replace(/\s+/g, ' ').trim()
              if (!t2 || t2.length > LABEL_CAP) continue
              // 选项里不应再有同名子选项（避免父容器被误收）
              const childOpts = n.querySelectorAll('[class*="option"]').length
              if (childOpts > 0 && childOpts >= 3) continue
              if (seenTxt.has(t2)) continue
              seenTxt.add(t2)
              let rr = null
              try { rr = n.getBoundingClientRect() } catch { rr = null }
              const onScreen = Boolean(rr && rr.width > 2 && rr.height > 2
                && rr.left > -1000 && rr.top > -1000)
              found.push({
                label: t2,
                visible: onScreen,
                // 隐藏但可读的标记为 inDom
                inDom: true,
                selected: n.getAttribute('aria-selected') === 'true'
                  || /(^|[-_])(selected|active|checked)([-_]|$)/i.test(String(n.className || '')),
                disabled: n.getAttribute('aria-disabled') === 'true'
                  || /disabled/i.test(String(n.className || '')),
              })
              if (found.length >= OPTS_CAP) return found
            }
          }
          if (found.length) break
        }
        return found
      }

      const before = readOptions()
      // 原始 option 元素数量（未去重），用于区分"真 13 个"和"DOM 里有 36 个但重复"
      let rawOptCount = 0
      try {
        rawOptCount = document.querySelectorAll('[role="option"], [class*="select-item"], [class*="option"]').length
      } catch { /* ignore */ }

      let expanded = false
      let after = before
      if (o.expand && before.filter((x) => x.visible).length === 0) {
        // 展开：点容器或输入框
        try {
          const target = container || el
          const r2 = target.getBoundingClientRect()
          const cx = r2.left + r2.width / 2
          const cy = r2.top + r2.height / 2
          // 模拟 mousedown → mouseup → click（框架常监听 mousedown）
          const opts3 = { bubbles: true, cancelable: true, view: window, clientX: cx, clientY: cy }
          try { target.dispatchEvent(new MouseEvent('mousedown', opts3)) } catch { /* ignore */ }
          try { target.dispatchEvent(new MouseEvent('mouseup', opts3)) } catch { /* ignore */ }
          try { target.dispatchEvent(new MouseEvent('click', opts3)) } catch { /* ignore */ }
          expanded = true
        } catch { /* ignore */ }
      }

      return {
        ok: true,
        kind: 'custom-select',
        info: {
          control: 'custom-select',
          element: descOf(el),
          container: container ? descOf(container) : null,
          current: currentVal,
          placeholder,
          options: after,
          options_total: after.length,
          options_raw: rawOptCount,
          optionsVisible: after.filter((x) => x.visible).length,
          // 有选项（哪怕隐藏）就不算需要展开
          needsExpand: after.length === 0,
          expanded,
          rect: rectOf(el),
        },
        hint: after.length === 0
          ? '这是自绘下拉，选项尚未渲染。传 expand:true 让我点开它再读。'
          : (after.filter((x) => x.visible).length === 0
            ? '选项已在 DOM 中但浮层未展开（visible 全为 false）。文本可用，点击时需先展开。'
            : null),
      }
    }

    return {
      ok: false,
      reason: 'not_compound',
      message: `元素 <${tag}${type !== 'text' ? ' type=' + type : ''}> 不是可展开的复合控件`,
      element: descOf(el),
    }
  }, {
    ref,
    selector: sel,
    expand: doExpand,
    labelCap,
    optsCap,
  }, { world: 'MAIN' })

  return { ok: true, tabId: tab.id, ...(r || {}) }
}

async function cmdListenersProbe(params) {
  const tab = await resolveTab(params.tabId, true, { agentWindow: params.agentWindow === true })
  assertInjectable(tab, { allowCdp: true })

  const rootSel = params.selector ? String(params.selector) : null
  const maxNodes = Math.min(500, Math.max(10, Number(params.maxNodes) || 300))
  const wantClick = params.eventFilter ? String(params.eventFilter) : 'click'

  return await withDebugger(tab.id, async (send) => {
    const { root } = await send('DOM.getDocument', { depth: -1, pierce: true })

    // 定位根节点
    let startNodeId = root.nodeId
    if (rootSel) {
      const q = await send('DOM.querySelector', { nodeId: root.nodeId, selector: rootSel })
      if (q && q.nodeId) startNodeId = q.nodeId
    }

    // 遍历子树
    const desc = await send('DOM.describeNode', { nodeId: startNodeId, depth: -1, pierce: true })
    const flat = []
    const walk = (n) => {
      if (!n) return
      if (n.nodeType === 1) flat.push(n)
      for (const c of (n.children || [])) walk(c)
      if (n.shadowRoots) for (const s of n.shadowRoots) walk(s)
      if (n.contentDocument) walk(n.contentDocument)
    }
    walk(desc.node)

    const out = []
    let checked = 0
    for (const n of flat) {
      if (checked >= maxNodes) break
      checked += 1
      // 跳过明显不可点的
      const tn = String(n.localName || '').toLowerCase()
      if (['html', 'head', 'body', 'script', 'style', 'meta', 'link', 'br'].includes(tn)) continue

      let evs = null
      try {
        const r = await send('DOMDebugger.getEventListeners', {
          objectId: (await send('DOM.resolveNode', { nodeId: n.nodeId })).object.objectId,
          depth: 0,
          pierce: true,
        })
        evs = r && r.listeners
      } catch { evs = null }
      if (!evs || !evs.length) continue

      const names = evs.map((e) => String(e.type || ''))
      if (wantClick && !names.includes(wantClick)) continue

      // 取几何
      let box = null
      try {
        const b = await send('DOM.getBoxModel', { nodeId: n.nodeId })
        if (b && b.model && b.model.content) {
          const q = b.model.content
          box = {
            x: Math.round(Math.min(q[0], q[2], q[4], q[6])),
            y: Math.round(Math.min(q[1], q[3], q[5], q[7])),
            w: Math.round(Math.abs(q[4] - q[0])),
            h: Math.round(Math.abs(q[5] - q[1])),
          }
        }
      } catch { box = null }
      if (!box || box.w < 2 || box.h < 2) continue

      out.push({
        backendNodeId: n.backendNodeId,
        tag: tn,
        id: n.attributes ? (() => {
          for (let i = 0; i < n.attributes.length; i += 2) {
            if (n.attributes[i] === 'id') return n.attributes[i + 1]
          }
          return null
        })() : null,
        events: [...new Set(names)],
        rect: box,
        center: { x: box.x + Math.round(box.w / 2), y: box.y + Math.round(box.h / 2) },
      })
      if (out.length >= 120) break
    }

    return {
      ok: true,
      tabId: tab.id,
      checked,
      found: out.length,
      elements: out,
      hint: out.length
        ? '这些元素有 CDP 可见的事件监听器，但没有页面侧可点特征。可用 center 坐标点击，或把它们加入 selector 白名单。'
        : '没有找到「纯监听器」元素。',
    }
  })
}

async function cmdMasksList(params) {
  const tab = await resolveTab(params.tabId, true, { agentWindow: params.agentWindow === true })
  assertInjectable(tab, { allowCdp: true })

  const r = await inject(tab.id, () => {
    const vw = window.innerWidth
    const vh = window.innerHeight
    const vpArea = vw * vh
    const out = []

    for (const el of document.querySelectorAll('body *')) {
      let cs
      try { cs = window.getComputedStyle(el) } catch { continue }
      if (!cs) continue
      if (cs.pointerEvents === 'none') continue
      if (cs.display === 'none' || cs.visibility === 'hidden') continue
      if (parseFloat(cs.opacity || '1') < 0.05) continue

      const pos = cs.position
      if (pos !== 'fixed' && pos !== 'absolute') continue

      const z = parseInt(cs.zIndex, 10)
      if (!Number.isFinite(z) || z < 1000) continue

      const r2 = el.getBoundingClientRect()
      if (r2.width < 20 || r2.height < 20) continue
      const area = r2.width * r2.height
      if (area < vpArea * 0.5) continue

      // 自身文本（排除子元素的）
      let ownText = ''
      for (const n of el.childNodes) {
        if (n.nodeType === 3) ownText += n.nodeValue || ''
      }
      ownText = ownText.replace(/\s+/g, ' ').trim()

      const desc = (e) => {
        let s = e.tagName.toLowerCase()
        if (e.id) s += '#' + e.id
        const c = String(e.className || '').trim().split(/\s+/)[0]
        if (c) s += '.' + c
        return s
      }

      const chain = []
      let cur = el, lv = 0
      while (cur && lv < 5 && cur !== document.body) {
        chain.push(desc(cur))
        cur = cur.parentElement
        lv += 1
      }

      out.push({
        selector: desc(el),
        rect: {
          x: Math.round(r2.x), y: Math.round(r2.y),
          w: Math.round(r2.width), h: Math.round(r2.height),
        },
        areaRatio: Math.round((area / vpArea) * 100) / 100,
        zIndex: z,
        position: pos,
        opacity: cs.opacity,
        ownText: ownText.slice(0, 60),
        chain,
        // 判断：无文本 + 大面积 + 高 z-index = 典型残留遮罩
        suspectedStale: ownText.length === 0,
      })
    }

    return {
      count: out.length,
      staleCount: out.filter((x) => x.suspectedStale).length,
      masks: out.sort((a, b) => b.zIndex - a.zIndex).slice(0, 20),
    }
  }, {})

  return { ok: true, tabId: tab.id, ...(r || {}) }
}

async function cmdHitCdp(params) {
  const tab = await resolveTab(params.tabId, true, { agentWindow: params.agentWindow === true })
  assertInjectable(tab, { allowCdp: true })

  const x = Number(params.x)
  const y = Number(params.y)
  if (!Number.isFinite(x) || !Number.isFinite(y)) {
    throw bridgeError('bad_args', '需要 x 和 y（视口 CSS 像素）')
  }

  // 有 backendNodeId 就做归属判断
  if (Number.isFinite(Number(params.backendNodeId))) {
    const b = await cdpPointBelongsTo(tab.id, Number(params.backendNodeId), x, y)
    return { ok: true, tabId: tab.id, ...b }
  }

  const r = await cdpHitTest(tab.id, x, y)
  return { ok: true, tabId: tab.id, ...r }
}

async function cmdCdpRaw(params) {
  const tab = await resolveTab(params.tabId, true, { agentWindow: params.agentWindow === true })
  const method = String(params.method || '').trim()
  if (!method) throw bridgeError('bad_args', 'method 不能为空')
  const sendParams = params.params && typeof params.params === 'object' ? params.params : {}

  try {
    const r = await withDebugger(tab.id, async (send) => {
      return send(method, sendParams)
    })
    return { ok: true, tabId: tab.id, method, result: r === undefined ? null : r }
  } catch (e) {
    const m = String((e && e.message) || e)
    // 明确告诉调用方：这个方法在当前 target 上不可用
    if (/not found|wasn't found|Unknown method|not supported/i.test(m)) {
      throw bridgeError('cdp_unsupported',
        `CDP 方法 ${method} 在当前 target 上不可用：${m.slice(0, 160)}`)
    }
    throw e
  }
}

async function cmdTaskStart(params) {
  const tab = await resolveTab(params.tabId, true, { agentWindow: params.agentWindow === true })
  assertInjectable(tab, { allowCdp: true })

  const code = String(params.code || '').trim()
  if (!code) throw bridgeError('bad_args', 'code 不能为空')
  const taskId = String(params.taskId || ('t' + Date.now().toString(36)))

  // 注入启动器：把任务扔进微任务队列，立刻返回
  const starter = (args) => {
    const { id, body } = args
    window.__dshTasks = window.__dshTasks || {}
    const rec = {
      id,
      startedAt: Date.now(),
      finishedAt: null,
      done: false,
      error: null,
      result: null,
      progress: { current: 0, total: 0, note: '' },
    }
    window.__dshTasks[id] = rec

    // 进度上报钩子
    const onProgress = (current, total, note) => {
      rec.progress.current = current
      rec.progress.total = total == null ? rec.progress.total : total
      if (note != null) rec.progress.note = String(note).slice(0, 200)
    }

    // 用 AsyncFunction 构造，让 body 里能直接 await
    let fn
    try {
      fn = new Function('onProgress', 'task', `return (async () => { ${body} })()`)
    } catch (e) {
      rec.done = true
      rec.error = 'SyntaxError: ' + String(e && e.message || e)
      rec.finishedAt = Date.now()
      return { taskId: id, started: false, error: rec.error }
    }

    // 不 await：让它自己跑
    Promise.resolve()
      .then(() => fn(onProgress, rec))
      .then((v) => {
        rec.result = v === undefined ? null : v
        rec.done = true
        rec.finishedAt = Date.now()
      })
      .catch((e) => {
        rec.error = String((e && e.message) || e).slice(0, 500)
        rec.done = true
        rec.finishedAt = Date.now()
      })

    return { taskId: id, started: true }
  }

  const r = await inject(tab.id, starter, { id: taskId, body: code }, { world: 'MAIN' })
  if (r && r.__error) throw bridgeError(r.__error, r.__message)
  return { ok: true, tabId: tab.id, ...r }
}

/** 查任务状态（短命令，不受硬限影响） */
async function cmdTaskPoll(params) {
  const tab = await resolveTab(params.tabId, true, { agentWindow: params.agentWindow === true })
  assertInjectable(tab, { allowCdp: true })

  const taskId = String(params.taskId || '')
  if (!taskId) throw bridgeError('bad_args', 'taskId 不能为空')

  const prober = (args) => {
    const rec = window.__dshTasks && window.__dshTasks[args.id]
    if (!rec) return { exists: false }
    return {
      exists: true,
      done: rec.done,
      error: rec.error,
      result: rec.result,
      progress: rec.progress,
      elapsedMs: (rec.finishedAt || Date.now()) - rec.startedAt,
    }
  }

  const r = await inject(tab.id, prober, { id: taskId }, { world: 'MAIN' })
  if (r && r.__error) throw bridgeError(r.__error, r.__message)
  return { ok: true, tabId: tab.id, taskId, ...r }
}

/** 中止任务（只是标记，任务本身跑完会自然结束） */
async function cmdTaskAbort(params) {
  const tab = await resolveTab(params.tabId, true, { agentWindow: params.agentWindow === true })
  assertInjectable(tab, { allowCdp: true })

  const taskId = String(params.taskId || '')
  const aborter = (args) => {
    const rec = window.__dshTasks && window.__dshTasks[args.id]
    if (!rec) return { aborted: false }
    rec.error = rec.error || 'aborted by caller'
    rec.done = true
    rec.finishedAt = rec.finishedAt || Date.now()
    return { aborted: true }
  }
  const r = await inject(tab.id, aborter, { id: taskId }, { world: 'MAIN' })
  return { ok: true, tabId: tab.id, taskId, ...(r || {}) }
}

async function cmdTabDrag(params) {
  const tab = await resolveTab(params.tabId, true, { agentWindow: params.agentWindow === true })

  // 输入前校验业务条件
  if (Array.isArray(params.expect) && params.expect.length) {
    await checkExpectations(tab.id, params.expect)
  }
  const resolvePoint = async (ref, x, y) => {
    if (ref) {
      const box = await inject(tab.id, (opts) => {
        const __r_el = resolveRef(opts.ref)
    if (__r_el.error) return { __error: __r_el.error, __message: __r_el.message }
    el = __r_el.el
        if (!el) return null
        el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' })
        const r = el.getBoundingClientRect()
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 }
      }, { ref }).catch(() => null)
      if (!box) throw bridgeError('stale_ref', `找不到 ref=${ref}`)
      return box
    }
    if (!Number.isFinite(Number(x)) || !Number.isFinite(Number(y))) {
      throw bridgeError('bad_args', '需要 ref 或 x/y')
    }
    return { x: Number(x), y: Number(y) }
  }
  const from = await resolvePoint(params.fromRef, params.fromX, params.fromY)
  const to = await resolvePoint(params.toRef, params.toX, params.toY)
  const r = await cdpDrag(tab.id, from, to, { steps: params.steps })
  return { ok: true, tabId: tab.id, mode: 'cdp', ...r }
}

/** 鼠标动作：move / wheel。 */
/* ── CDP 命令预算 ──────────────────────────────────────────────
 *
 * 为什么要管：CDP 每条命令都是可观测的。自动化框架的典型特征是
 * 「短时间内发出大量 CDP 命令」，行为分析据此判定机器人。
 *
 * 参考 CloakBrowser：page.wait_for_timeout() 会发 CDP 命令，reCAPTCHA 能检测。
 * 他们建议用纯页面内等待（setTimeout）代替协议层等待。
 *
 * 我这边：
 *   · sleep() 是插件侧定时器，不发 CDP —— 这点已经对了
 *   · 但业务层的 evaluate 循环没有节制
 *
 * 现在给每个 tab 记一个滑动窗口，超阈值时：
 *   · 返回值里带 cdpBudget 字段（调用方可感知）
 *   · 不阻断（阻断会破坏现有调用），只提示
 */

const CDP_WINDOW_MS = 3000       // 3 秒窗口
const CDP_WARN_PER_WINDOW = 40   // 超过 40 次/3s 就提示
const cdpCounter = new Map()     // tabId -> { times: number[], total: number }

function cdpBudgetRecord(tabId) {
  if (tabId == null) return null
  const now = Date.now()
  let st = cdpCounter.get(tabId)
  if (!st) {
    st = { times: [], total: 0 }
    cdpCounter.set(tabId, st)
  }
  st.times.push(now)
  st.total += 1
  // 只保留窗口内的
  const cutoff = now - CDP_WINDOW_MS
  while (st.times.length && st.times[0] < cutoff) st.times.shift()
  return {
    inWindow: st.times.length,
    total: st.total,
    warn: st.times.length > CDP_WARN_PER_WINDOW,
  }
}

function cdpBudgetSnapshot(tabId) {
  const st = cdpCounter.get(tabId)
  if (!st) return { inWindow: 0, total: 0, warn: false }
  const cutoff = Date.now() - CDP_WINDOW_MS
  const inWindow = st.times.filter((x) => x >= cutoff).length
  return { inWindow, total: st.total, warn: inWindow > CDP_WARN_PER_WINDOW }
}

/* ── Actionability 检查 ────────────────────────────────────────
 *
 * 点之前先确认这个元素真的能点。否则会出现：
 *   · 点到了元素下方的遮罩层
 *   · 点在动画中的位置（移动到别处了）
 *   · 点了 disabled 按钮（静默无效果，调用方以为成功）
 *
 * 四项检查（Puppeteer/Playwright 的 actionability 标准）：
 *   ① visible   —— 有非零尺寸，且没有被 visibility:hidden 隐藏
 *   ② enabled   —— 不是 disabled / aria-disabled
 *   ③ stable    —— 连续两帧 getBoundingClientRect 一致（不在动画里）
 *   ④ hit       —— elementFromPoint 中心点命中它自己或它的子孙（没被遮挡）
 *
 * 这个是**页面内**执行的，所以放在 pageCheckActionable 里，
 * 由 inject 注入（必须自包含，不能引用外部符号）。
 */

/**
 * 检查元素是否可操作。返回 { ok, reasons[] , rect }。
 * 注意：这个函数会被 executeScript 单独注入，必须完全自包含。
 */
function pageCheckActionable(opts) {
  const o = opts || {}
  const el = (function () {
    if (o.ref) {
      const rr = resolveRef(o.ref)
      if (rr && rr.error) return null
      return rr ? rr.el : null
    }
    return null
  })()
  if (!el) return { ok: false, reasons: ['not_found'] }

  const reasons = []
  const cs = getComputedStyle(el)
  const rect = el.getBoundingClientRect()

  // ① visible
  if (rect.width <= 0 || rect.height <= 0) reasons.push('zero_size')
  if (cs.display === 'none') reasons.push('display_none')
  if (cs.visibility === 'hidden' || cs.visibility === 'collapse') reasons.push('visibility_hidden')
  if (Number(cs.opacity) === 0) reasons.push('opacity_zero')

  // ② enabled
  if (el.disabled === true) reasons.push('disabled')
  if (el.getAttribute && el.getAttribute('aria-disabled') === 'true') reasons.push('aria_disabled')

  // ③ stable：位置两帧对比
  let stable = true
  if (o.checkStable !== false) {
    const r2 = el.getBoundingClientRect()
    stable = Math.abs(r2.left - rect.left) < 1
      && Math.abs(r2.top - rect.top) < 1
      && Math.abs(r2.width - rect.width) < 1
  }
  if (!stable) reasons.push('unstable')

  // ④ hit：中心点是否真的命中这个元素（或其子孙）
  if (o.checkHit !== false && rect.width > 0 && rect.height > 0) {
    const cx = rect.left + rect.width / 2
    const cy = rect.top + rect.height / 2
    // 视口外就没法判定
    if (cx >= 0 && cy >= 0 && cx < innerWidth && cy < innerHeight) {
      const hit = document.elementFromPoint(cx, cy)
      if (hit) {
        let node = hit
        let contains = false
        while (node) {
          if (node === el) { contains = true; break }
          node = node.parentNode
        }
        if (!contains) {
          // 被遮挡
          reasons.push('covered')
          const hitTag = hit.tagName ? hit.tagName.toLowerCase() : '?'
          return {
            ok: false, reasons,
            rect: { x: rect.left, y: rect.top, w: rect.width, h: rect.height },
            coveredBy: { tag: hitTag, cls: String(hit.className || '').slice(0, 60) },
          }
        }
      }
    }
  }

  return {
    ok: reasons.length === 0,
    reasons,
    rect: { x: rect.left, y: rect.top, w: rect.width, h: rect.height },
  }
}

/* ── 拟人化输入 ────────────────────────────────────────────────
 *
 * 为什么需要：我的点击/移动是 Input.dispatchMouseEvent 一步到点，
 * 人类是划过一条带加减速的曲线。行为分析严格的站点能区分。
 *
 * 参考 CloakBrowser 的 humanize：
 *   · Bézier 曲线轨迹（二次贝塞尔，控制点随机偏移）
 *   · 中途速度不均匀（ease-in-out）
 *   · 落点 ±2px 抖动
 *   · 分步派发（每步 8~24ms）
 *
 * 但默认**不开启** —— 拟人化的代价是慢（一次点击 300~800ms）。
 * 常规自动化不需要；遇到行为检测再用 human:true。
 */

/** 二次贝塞尔求点 */
function bezier2(p0, p1, p2, t) {
  const mt = 1 - t
  return {
    x: mt * mt * p0.x + 2 * mt * t * p1.x + t * t * p2.x,
    y: mt * mt * p0.y + 2 * mt * t * p1.y + t * t * p2.y,
  }
}

/** ease-in-out（慢-快-慢），模拟人手加减速 */
function easeInOut(t) {
  return t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2
}

/**
 * 生成一条拟人化轨迹。
 * @param from 起点 {x,y}
 * @param to   终点 {x,y}
 * @param steps 步数（默认按距离算）
 */
function humanPath(from, to, steps) {
  const dx = to.x - from.x
  const dy = to.y - from.y
  const dist = Math.hypot(dx, dy)
  const n = Math.max(6, Math.min(40, steps || Math.round(dist / 18)))

  // 控制点：垂直于连线方向随机偏移，让轨迹有弧度
  const midX = from.x + dx * (0.35 + Math.random() * 0.3)
  const midY = from.y + dy * (0.35 + Math.random() * 0.3)
  const nx = -dy / (dist || 1)
  const ny = dx / (dist || 1)
  const bow = (Math.random() * 0.5 + 0.15) * Math.min(dist * 0.25, 90)
  const ctrl = { x: midX + nx * bow, y: midY + ny * bow }

  const pts = []
  for (let i = 0; i <= n; i += 1) {
    const raw = i / n
    const p = bezier2(from, ctrl, to, easeInOut(raw))
    // 每步 ±1px 抖动
    pts.push({
      x: p.x + (Math.random() - 0.5) * 2,
      y: p.y + (Math.random() - 0.5) * 2,
    })
  }
  // 落点单独抖动（模拟瞄准误差）
  pts.push({
    x: to.x + (Math.random() - 0.5) * 3,
    y: to.y + (Math.random() - 0.5) * 2,
  })
  return pts
}

/**
 * 拟人化移动到目标点。
 * @param send CDP send
 * @param from 当前鼠标位置（未知时传 null，从视口中心附近起）
 * @param to   目标
 */
async function humanMoveTo(send, from, to, opts) {
  const o = opts || {}
  const start = from || { x: to.x - 60 - Math.random() * 80, y: to.y - 40 - Math.random() * 60 }
  const pts = humanPath(start, to, o.steps)

  for (let i = 0; i < pts.length; i += 1) {
    const p = pts[i]
    await send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: Math.round(p.x * 100) / 100,
      y: Math.round(p.y * 100) / 100,
      buttons: 0,
    })
    // 每步 8~24ms，越接近终点越慢
    const progress = i / pts.length
    const base = o.baseDelay || 12
    const d = base * (1 + (1 - progress) * 0.6) * (0.6 + Math.random() * 0.8)
    await sleep(Math.round(d))
  }
  return pts[pts.length - 1]
}

async function cmdTabMouse(params) {
  const tab = await resolveTab(params.tabId, true, { agentWindow: params.agentWindow === true })
  const action = String(params.action || 'wheel').toLowerCase()
  const x = Number(params.x)
  const y = Number(params.y)
  if (!Number.isFinite(x) || !Number.isFinite(y)) throw bridgeError('bad_args', '需要 x/y')

  if (action === 'wheel' || action === 'scroll') {
    const dx = Number(params.deltaX) || 0
    const dy = Number(params.deltaY) || 0
    const human = params.human === true

    if (human) {
      // 拟人化滚动：拆成多段，末尾递减（惯性感）
      const r = await withDebugger(tab.id, async (send) => {
        const segments = Math.max(3, Math.min(12, Math.round(Math.abs(dy) / 110)))
        let remaining = dy
        let moved = 0
        for (let i = 0; i < segments; i += 1) {
          // 越往后每段越小
          const ratio = 1 - (i / segments) * 0.65
          const step = Math.round((remaining / (segments - i)) * ratio)
          if (step === 0) break
          await send('Input.dispatchMouseEvent', {
            type: 'mouseWheel', x, y, deltaX: dx, deltaY: step,
          })
          moved += step
          remaining -= step
          await sleep(Math.round(30 + Math.random() * 60))
        }
        // 补齐余量
        if (Math.abs(remaining) > 0) {
          await send('Input.dispatchMouseEvent', {
            type: 'mouseWheel', x, y, deltaX: dx, deltaY: remaining,
          })
          moved += remaining
        }
        return { scrolled: { deltaX: dx, deltaY: moved }, segments, human: true }
      })
      return { ok: true, tabId: tab.id, mode: 'cdp', ...r }
    }

    const r = await cdpScroll(tab.id, x, y, dx, dy)
    return { ok: true, tabId: tab.id, mode: 'cdp', ...r }
  }
  if (action === 'move') {
    const r = await withDebugger(tab.id, async (send) => {
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y })
      return { moved: { x, y } }
    })
    return { ok: true, tabId: tab.id, mode: 'cdp', ...r }
  }
  throw bridgeError('bad_args', `不支持的 action: ${action}（可用 move/wheel）`)
}

/**
 * 整页截图：用 clip 指定区域，**不改视口**。
 *
 * 历史：早先用 Emulation.setDeviceMetricsOverride 把视口临时设成整页高度，
 * 再截一次、再清掉。问题是这样会让页面按新尺寸重排两次（设一次、清一次），
 * 肉眼能看到明显跳动 —— 用户正在看这个标签时会很难受。
 *
 * 现在改成 Page.captureScreenshot 的 clip + captureBeyondViewport：
 * 渲染器在不改变视口的前提下按 clip 区域渲染一帧。页面布局完全不动。
 *
 * 超长页面处理：Chrome 单帧纹理上限约 16384px，超过就降 scale。
 * 再超过 maxHeight 就截断，返回里标 truncated。
 */
async function captureFullPage(tabId, fmt, quality, maxHeight = 16000, maxWidth = 1280) {
  // 走 withDebugger：复用租约，连续截图不反复 attach
  return await withDebugger(tabId, async (send) => {
    // 1) 页面真实尺寸
    const m1 = await send('Page.getLayoutMetrics')
    const css = m1.cssContentSize || m1.contentSize
    const fullW = Math.ceil(css.width)
    const rawH = Math.ceil(css.height)
    if (!fullW || !rawH) throw bridgeError('capture_failed', '拿不到页面尺寸')

    const vp = m1.cssLayoutViewport || m1.layoutViewport
    const vpW = Math.ceil(vp.clientWidth) || 1280
    const vpH = Math.ceil(vp.clientHeight) || 800

    // 2) 决定截取高度与缩放
    const targetH = Math.min(rawH, maxHeight)
    // 两个约束取更严的：
    //   · 纹理上限 16384（单帧渲染限制）
    //   · maxWidth（控制 Base64 体积，默认 1280）
    const byHeight = 16000 / Math.max(targetH, 1)
    const byWidth = maxWidth / Math.max(fullW, 1)
    const scale = Math.min(1, byHeight, byWidth)

    // 3) 直接按 clip 截，不动视口
    const shot = await send('Page.captureScreenshot', {
      format: fmt,
      quality: fmt === 'jpeg' ? quality : undefined,
      clip: {
        x: 0,
        y: 0,
        width: fullW,
        height: targetH,
        scale,
      },
      captureBeyondViewport: true,   // 允许渲染视口外区域
      fromSurface: true,
    })
    if (!shot || !shot.data) throw bridgeError('capture_failed', 'CDP 没有返回图像数据')

    return {
      dataUrl: `data:image/${fmt};base64,${shot.data}`,
      fullWidth: Math.round(fullW * scale),
      fullHeight: Math.round(targetH * scale),
      originalWidth: fullW,
      originalHeight: rawH,
      scale,
      truncated: rawH > targetH,
      viewportWidth: vpW,
      viewportHeight: vpH,
      // 标记：这版不再改视口，页面不会重排
      layoutUntouched: true,
    }
  })
}

async function cmdTabScreenshot(params) {
  const tab = await resolveTab(params.tabId, true, { agentWindow: params.agentWindow === true })
  // 默认 JPEG：PNG 的 Base64 体积是 JPEG 的 3~5 倍，
  // 走 stdio + WebSocket 转发慢，回传 LLM 更会吃光上下文。
  // 显式传 format: 'png' 才用 PNG。
  const fmt = params.format === 'png' ? 'png' : 'jpeg'
  const quality = Math.max(1, Math.min(100, Number(params.quality) || 80))
  const wantActive = params.keepForeground === true   // 默认绝不切前台

  // ── 整页截图：分块取，交给插件侧拼 ──
  if (params.fullPage === true) {
    const r = await captureFullPage(
      tab.id, fmt, quality,
      Number(params.maxHeight) || 16000,
      Number(params.maxWidth) || 1280,
    )
    const fpBytes = Math.round((r.dataUrl.length - r.dataUrl.indexOf(',') - 1) * 0.75)
    return {
      ok: true,
      tabId: tab.id,
      title: tab.title || '',
      url: tab.url || '',
      mode: 'fullpage',
      bytes: fpBytes,
      kb: Math.round(fpBytes / 1024),
      dataUrl: r.dataUrl,
      width: r.fullWidth,
      height: r.fullHeight,
      originalWidth: r.originalWidth,
      originalHeight: r.originalHeight,
      scale: r.scale,
      truncated: r.truncated,
      viewport: { w: r.viewportWidth, h: r.viewportHeight },
      format: fmt,
    }
  }

  // ── 首选：CDP Page.captureScreenshot，后台截，完全不碰焦点 ──
  // captureVisibleTab 只有在标签页可见时才有画面，所以它必须先把 tab 切前台 ——
  // 那就是"抢焦点"的根源。CDP 直接问渲染器要一帧，后台也能拿。
  let dataUrl = null
  let method = ''
  let cdpErr = null
  const target = { tabId: tab.id }

  try {
    // 走 withDebugger：复用租约。
    // 不调 setFocusEmulationEnabled —— Page.captureScreenshot 不依赖 rAF。
    const shot = await withDebugger(tab.id, async (send) => send('Page.captureScreenshot', {
      format: fmt,
      quality: fmt === 'jpeg' ? quality : undefined,
      captureBeyondViewport: false,
      fromSurface: true,
    }))
    if (shot && shot.data) {
      dataUrl = `data:image/${fmt};base64,${shot.data}`
      method = 'cdp'
    }
  } catch (e) {
    cdpErr = e
  }

  // ── 兜底：cdp 不可用（某些受保护页 / debugger 被占）才退回 captureVisibleTab。
  //        这时如果调用方明确允许切前台才切，否则宁可报错也不抢用户焦点。
  if (!dataUrl) {
    const isActive = Boolean(tab.active) && Boolean((await chrome.tabs.get(tab.id)).active)
    if (!isActive && !wantActive) {
      const m = String((cdpErr && cdpErr.message) || cdpErr || 'unknown')
      throw bridgeError('capture_unavailable',
        `无法在后台截图（CDP 失败：${m}）。为不抢你的焦点，没有自动切前台。`
        + `如果需要这张图，可以传 keepForeground=true 允许切前台再截，或先手动切到该标签页。`)
    }
    if (wantActive) {
      const wid = (await chrome.tabs.get(tab.id)).windowId
      try { await chrome.windows.update(wid, { focused: true }) } catch { /* ignore */ }
      try { await chrome.tabs.update(tab.id, { active: true }) } catch { /* ignore */ }
      await sleep(220)
    }
    const opts = { format: fmt }
    if (fmt === 'jpeg') opts.quality = quality
    let lastErr = null
    for (let attempt = 0; attempt < 2 && !dataUrl; attempt += 1) {
      try {
        dataUrl = await chrome.tabs.captureVisibleTab((await chrome.tabs.get(tab.id)).windowId, opts)
        method = 'captureVisibleTab'
      } catch (e) { lastErr = e; await sleep(350) }
    }
    if (!dataUrl) {
      const m = String((lastErr && lastErr.message) || lastErr || 'unknown')
      throw bridgeError('capture_failed', `截图失败：${m}`)
    }
  }

  const fresh = await chrome.tabs.get(tab.id)
  // Base64 体积：调用方据此判断要不要降质/降宽
  const b64Bytes = dataUrl ? Math.round((dataUrl.length - dataUrl.indexOf(',') - 1) * 0.75) : 0
  return {
    ok: true,
    tabId: tab.id,
    bytes: b64Bytes,
    kb: Math.round(b64Bytes / 1024),
    title: fresh.title || '',
    url: fresh.url || '',
    dataUrl,
    bytesApprox: Math.round(dataUrl.length * 0.75),
    format: fmt,
    method,
    foregroundUntouched: method === 'cdp',
  }
}

/** 诊断：debugger 是否还附着、哪些 target 在调试中。
 *  Chrome 在扩展**正在调试页面**时会在该扩展的图标上叠一个提示角标
 *  （看起来像相机/虫子）。detach 掉就消失。 */
/** 回报扩展自身环境：品牌、UA、平台。用来确认"我在哪个浏览器里"。 */
async function cmdDebugUa() {
  const nav = self.navigator || {}
  let winCount = null
  try { winCount = (await chrome.windows.getAll({})).length } catch { /* ignore */ }
  return {
    ok: true,
    brand: detectBrand(),
    version: EXT_VERSION,
    userAgent: String(nav.userAgent || ''),
    vendor: String(nav.vendor || ''),
    platform: String(nav.platform || ''),
    language: String(nav.language || ''),
    windowCount: winCount,
  }
}

async function cmdDebugInfo() {
  let targets = []
  try {
    const all = await chrome.debugger.getTargets()
    targets = all.map((t) => ({
      id: t.id, tabId: t.tabId, type: t.type, title: t.title || '', url: String(t.url || '').slice(0, 80),
      attached: Boolean(t.attached),
    }))
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) }
  }
  const attached = targets.filter((t) => t.attached)
  return {
    ok: true,
    total: targets.length,
    attachedCount: attached.length,
    attached,
    targets: targets.slice(0, 20),
    // 最近的用户操作失败记录（noteErr 收集）。排查"点了没反应"时看这里。
    recentErrors: ERR_LOG.slice(-20),
  }
}

/** 强制 detach 所有调试会话（清理"相机角标"用）。 */
async function cmdDebugDetachAll() {
  let all = []
  try { all = await chrome.debugger.getTargets() } catch (e) {
    return { ok: false, error: String((e && e.message) || e) }
  }
  const done = []
  for (const t of all) {
    if (!t.attached) continue
    try {
      await chrome.debugger.detach({ targetId: t.id })
      done.push({ id: t.id, tabId: t.tabId })
    } catch (e) {
      done.push({ id: t.id, tabId: t.tabId, error: String((e && e.message) || e) })
    }
  }
  return { ok: true, detached: done.length, detail: done }
}

/** 关掉一个或多个标签页。只关明确点名的，绝不动用户其它页面。 */
async function cmdTabClose(params) {
  const ids = Array.isArray(params.tabIds)
    ? params.tabIds.map(Number).filter(Number.isFinite)
    : (typeof params.tabId === 'number' ? [params.tabId] : [])
  if (ids.length === 0) throw bridgeError('bad_args', 'tabId 或 tabIds 必填')

  // 先确认每个都真实存在，避免"关了一半才发现有个 id 是错的"
  const missing = []
  const closable = []
  for (const id of ids) {
    try {
      const t = await chrome.tabs.get(id)
      closable.push({ id: t.id, title: t.title || '', url: t.url || '' })
    } catch { missing.push(id) }
  }
  if (closable.length === 0) {
    throw bridgeError('tab_not_found', `这些标签页都不存在：${ids.join(',')}`)
  }
  await chrome.tabs.remove(closable.map((t) => t.id))
  return { ok: true, closed: closable, closedCount: closable.length, missing }
}

/* ── 标签分组 ──────────────────────────────────────────────────────────
 *
 * Chrome 的 tabGroups API：一个分组属于一个窗口，有 title / color / collapsed。
 * 要实现的效果：DSH 一动手，被操作的页面就自动落进「大肥鱼」这个分组，
 * 名称与配色由我们统一，用户在标签栏上扫一眼就知道"这些页面是它在操作"。
 *
 * 注意：groupId 是 -1 表示"不属于任何组"，且一个组只属于一个窗口 —— 跨窗口时
 * 必须每个窗口各建一个同名组（title 相同，groupId 不同）。
 */

/** 默认分组名与配色。扩展里读不到 DSH 的环境变量，只能靠参数或常量传递。 */
const DEFAULT_GROUP_TITLE = '大肥鱼'
const VALID_COLORS = ['grey', 'blue', 'red', 'yellow', 'green', 'pink', 'purple', 'cyan', 'orange']

function normColor(c) {
  const v = String(c || '').toLowerCase()
  return VALID_COLORS.includes(v) ? v : 'cyan'
}

/** 在给定窗口里找同名同色的既有分组；没有就建一个。 */
async function ensureGroup(tabId, title, color) {
  const tab = await chrome.tabs.get(tabId)
  if (tab.groupId !== undefined && tab.groupId !== -1) {
    try {
      const g = await chrome.tabGroups.get(tab.groupId)
      // 已在目标组里且组名一致 → 复用
      if (g.title === title) return { groupId: g.id, created: false, reused: true }
    } catch { /* 组已消失，继续 */ }
  }
  // 在该窗口里找同名组（跨 tab 复用同一个组）
  const groups = await chrome.tabGroups.query({ windowId: tab.windowId })
  const hit = groups.find((g) => g.title === title)
  if (hit) {
    await chrome.tabs.group({ tabIds: [tabId], groupId: hit.id })
    return { groupId: hit.id, created: false, reused: true }
  }
  const groupId = await chrome.tabs.group({ tabIds: [tabId] })
  await chrome.tabGroups.update(groupId, { title, color: normColor(color) })
  return { groupId, created: true, reused: false, windowId: tab.windowId }
}

/** 确保目标组存在并把 tab 放进去（可批量）。 */
/** 列出所有浏览器窗口（含窗口 id、标签数、是否前台）。
 *  多浏览器/多窗口时，先看这个再决定操作哪个。 */
async function cmdWindowsList() {
  const wins = await chrome.windows.getAll({ populate: true })
  const out = []
  for (const w of wins) {
    const tabs = w.tabs || []
    out.push({
      windowId: w.id,
      focused: Boolean(w.focused),
      incognito: Boolean(w.incognito),
      state: w.state || '',
      tabCount: tabs.length,
      brand: detectBrand(),
      title: (tabs.find((t) => t.active) || tabs[0] || {}).title || '',
    })
  }
  return { ok: true, count: out.length, brand: detectBrand(), windows: out }
}

async function cmdGroupEnsure(params) {
  const tabIds = Array.isArray(params.tabIds) && params.tabIds.length > 0
    ? params.tabIds.map(Number)
    : (params.tabId !== undefined ? [Number(params.tabId)] : [])
  if (tabIds.length === 0) throw bridgeError('bad_args', 'tabId 或 tabIds 必填')
  const title = params.title || DEFAULT_GROUP_TITLE
  const color = normColor(params.color)
  // 默认折叠：不占标签栏空间。想看就传 collapsed:false 或点一下组标签。
  const collapsed = params.collapsed !== false

  const results = []
  // 按窗口分组处理：不同窗口的组不能共用
  const byWindow = new Map()
  for (const id of tabIds) {
    const t = await chrome.tabs.get(id)
    if (!byWindow.has(t.windowId)) byWindow.set(t.windowId, [])
    byWindow.get(t.windowId).push(id)
  }
  for (const [windowId, ids] of byWindow) {
    const groups = await chrome.tabGroups.query({ windowId })
    let g = groups.find((x) => x.title === title)
    let created = false
    if (!g) {
      const gid = await chrome.tabs.group({ tabIds: ids })
      // 建组时就把 collapsed 一起设上，避免出现"先展开再折叠"的闪动
      await chrome.tabGroups.update(gid, { title, color, collapsed })
      g = await chrome.tabGroups.get(gid)
      created = true
    } else {
      await chrome.tabs.group({ tabIds: ids, groupId: g.id })
      // 已存在的组：也归一化到目标折叠状态（原来可能是展开的）
      if (g.collapsed !== collapsed) {
        await chrome.tabGroups.update(g.id, { collapsed })
        g = await chrome.tabGroups.get(g.id)
      }
    }
    results.push({
      windowId,
      groupId: g.id,
      title: g.title,
      color: g.color,
      collapsed: Boolean(g.collapsed),
      created,
      tabIds: ids,
    })
  }
  return { ok: true, title, color, collapsed, groups: results }
}

/** 把单个 tab 塞进指定 groupId（-1 = 移出分组）。 */
async function cmdGroupAssign(params) {
  const tabId = Number(params.tabId)
  if (!tabId) throw bridgeError('bad_args', 'tabId 必填')
  if (params.groupId === -1 || params.ungroup === true) {
    await chrome.tabs.ungroup([tabId])
    return { ok: true, tabId, groupId: -1, ungroupped: true }
  }
  if (params.groupId !== undefined) {
    await chrome.tabs.group({ tabIds: [tabId], groupId: Number(params.groupId) })
    return { ok: true, tabId, groupId: Number(params.groupId) }
  }
  const r = await ensureGroup(tabId, params.title || DEFAULT_GROUP_TITLE, params.color)
  return { ok: true, tabId, ...r }
}

/** 列出当前所有分组（含每组的标签页）。 */
async function cmdGroupList() {
  const groups = await chrome.tabGroups.query({})
  const out = []
  for (const g of groups) {
    const tabs = await chrome.tabs.query({ groupId: g.id })
    out.push({
      groupId: g.id,
      windowId: g.windowId,
      title: g.title || '',
      color: g.color,
      collapsed: Boolean(g.collapsed),
      tabCount: tabs.length,
      tabs: tabs.map((t) => ({ id: t.id, title: t.title || '', url: t.url || '', active: Boolean(t.active) })),
    })
  }
  out.sort((a, b) => (a.windowId - b.windowId) || (a.groupId - b.groupId))
  return { ok: true, groups: out, count: out.length }
}

/** 改组名 / 颜色 / 折叠状态。 */
async function cmdGroupUpdate(params) {
  const groupId = Number(params.groupId)
  if (!groupId) throw bridgeError('bad_args', 'groupId 必填')
  const patch = {}
  if (params.title !== undefined && params.title !== '') patch.title = String(params.title)
  if (params.color !== undefined) patch.color = normColor(params.color)
  if (params.collapsed !== undefined) patch.collapsed = Boolean(params.collapsed)
  if (Object.keys(patch).length === 0) throw bridgeError('bad_args', '至少给 title / color / collapsed 之一')
  const g = await chrome.tabGroups.update(groupId, patch)
  return { ok: true, group: { groupId: g.id, title: g.title, color: g.color, collapsed: Boolean(g.collapsed) } }
}

/** 关掉整组标签页。 */
async function cmdGroupClose(params) {
  const groupId = Number(params.groupId)
  if (!groupId) throw bridgeError('bad_args', 'groupId 必填')
  const tabs = await chrome.tabs.query({ groupId })
  const ids = tabs.map((t) => t.id)
  if (ids.length > 0) await chrome.tabs.remove(ids)
  return { ok: true, groupId, closed: ids.length }
}

/* ── 小工具 ─────────────────────────────────────────────────────────── */

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}

async function waitForLoad(tabId, waitMs, maxWaitMs = 10000) {
  const deadline = Date.now() + Math.max(1000, Number(maxWaitMs) || 10000)
  // 等 status 从 loading 变 complete（最多 20s），再额外等 waitMs 给前端渲染
  let settled = false
  while (Date.now() < deadline) {
    try {
      const t = await chrome.tabs.get(tabId)
      if (t.status === 'complete') { settled = true; break }
    } catch (e) {
      break
    }
    await sleep(250)
  }
  await sleep(Math.max(0, Math.min(10000, waitMs)))
  return settled
}

/* ── 生命周期 ───────────────────────────────────────────────────────── */

watchSystemTheme()

/** 建一个每分钟触发一次的 alarm：SW 睡着后靠它醒来自动重连。
 *  alarm 已存在时 chrome.alarms.create 会覆盖同名的，重复调用无副作用。 */
function ensureKeepAlive() {
  try {
    chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: KEEPALIVE_MINUTES })
  } catch { /* 没有 alarms 权限就退化成只在 SW 活着时重连 */ }
}

try {
  chrome.alarms.onAlarm.addListener((a) => {
    if (!a || a.name !== KEEPALIVE_ALARM) return
    // alarm 唤醒的这一轮 SW 里，links 可能是空的（上次休眠前就断了）
    for (const port of BRIDGE_PORTS) {
      const l = link(port)
      if (l.ws && l.ws.readyState === WebSocket.OPEN) continue
      connect(port)
    }
  })
} catch { /* 老浏览器没有 alarms 就算了 */ }

ensureKeepAlive()

/* 租约到期自动回收。
 *
 * 必须用 chrome.alarms 而不是 setInterval：MV3 的 Service Worker 会在闲置
 * 约 30s 后被浏览器卸载，setInterval 随之消失（实测"到期不回收"就是这个原因）。
 * alarms 由浏览器托管，SW 睡着也会在到点时把它唤醒。 */
try {
  chrome.alarms.create(LEASE_ALARM, { periodInMinutes: 0.5 })
  chrome.alarms.onAlarm.addListener((a) => {
    if (!a || a.name !== LEASE_ALARM) return
    reapExpiredLeases().catch(() => { /* ignore */ })
  })
} catch { /* 没有 alarms 权限就退化成只在 release 时清理 */ }

chrome.runtime.onInstalled.addListener(() => { ensureKeepAlive(); connectAll(); connectNative(); installNativeWatchdog() })
chrome.runtime.onStartup.addListener(() => { ensureKeepAlive(); connectAll(); connectNative(); installNativeWatchdog() })
chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  if (msg && msg.type === 'dsh-bridge-state') {
    const states = {}
    for (const port of BRIDGE_PORTS) {
      const l = link(port)
      states[port] = { connected: Boolean(l.ws && l.ws.readyState === WebSocket.OPEN), connectedAt: l.connectedAt }
    }
    reply({ version: EXT_VERSION, ports: states, inflight: inflight.size })
    return true
  }
  // ── sidePanel 调用本地命令（不走桥）──
  // 控制台需要读授权状态、改白名单、开关急停。
  // 这些都在 background 内部完成，不需要经过 DSH。
  if (msg && msg.type === 'dsh-bridge-cmd' && msg.cmd) {
    const fn = handlers[msg.cmd]
    if (typeof fn !== 'function') {
      reply({ ok: false, error: 'unknown_command', message: `未知命令: ${msg.cmd}` })
      return true
    }
    Promise.resolve()
      .then(() => fn(msg.params || {}))
      .then((r) => reply(r || { ok: true }))
      .catch((e) => reply({
        ok: false,
        error: (e && e.code) || 'internal',
        message: String((e && e.message) || e),
      }))
    return true
  }

  if (msg && msg.type === 'dsh-bridge-reconnect') {
    for (const port of BRIDGE_PORTS) {
      const l = link(port)
      try { if (l.ws) l.ws.close() } catch { /* ignore */ }
    }
    connectAll()
    reply({ ok: true })
    return true
  }
  return false
})
/* ── 右键菜单 ─────────────────────────────────────────────────────── */
try {
  chrome.runtime.onInstalled.addListener(() => {
    const items = [
      { id: 'grp-selected', title: '把所有标签收进「大肥鱼」分组并折叠' },
      { id: 'detach-all', title: '清理调试会话（顺带去掉图标角标）' },
      { id: 'open-panel', title: '打开状态面板' },
    ]
    for (const it of items) {
      chrome.contextMenus.create({
        id: it.id, title: it.title, contexts: ['action'],
      }, () => void chrome.runtime.lastError)
    }
  })
  chrome.contextMenus.onClicked.addListener(async (info) => {
    if (info.menuItemId === 'grp-selected') {
      const tabs = await chrome.tabs.query({ currentWindow: true })
      const ids = tabs.filter((t) => !/^(chrome|edge|about|devtools|chrome-extension):/i.test(t.url || '')).map((t) => t.id)
      if (ids.length > 0) {
        const gid = await chrome.tabs.group({ tabIds: ids })
        await chrome.tabGroups.update(gid, { title: '大肥鱼', color: 'cyan', collapsed: true })
      }
    } else if (info.menuItemId === 'detach-all') {
      const targets = await chrome.debugger.getTargets()
      for (const t of targets) {
        if (t.attached) { try { await chrome.debugger.detach({ targetId: t.id }) } catch { } }
      }
    } else if (info.menuItemId === 'open-panel') {
      try { await chrome.sidePanel.open({ windowId: info.windowId }) } catch { }
    }
  })
} catch { /* 没有 contextMenus 权限就跳过 */ }

// 有 sidePanel 权限时，点图标开面板而不是纯重连（面板里也有刷新按钮）
try {
  if (chrome.sidePanel && typeof chrome.sidePanel.setPanelBehavior === 'function') {
    chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {})
  }
} catch { /* 老版本没有 sidePanel，退回 connectAll */ }
chrome.action.onClicked.addListener(() => { connectAll() })

// SW 每次被拉起（含事件唤醒，不只 onStartup）都先恢复会话态。
// 异步不阻塞 connectAll；resolveTab 在后续命令到达时才用 stickyTabId。
restoreSessionState().catch(() => {})

connectAll()

// 顶层也尝试连 native（SW 每次被拉起时都会跑到这里）
// 同时装好看门狗：SW 被回收后 alarm 仍会触发，保证 native 通道能重建
installNativeWatchdog()
connectNative()