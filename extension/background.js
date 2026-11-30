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

const EXT_VERSION = '2.9.1'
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

  'cdp.raw': cmdCdpRaw,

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
    const result = await fn(params)
    // 每条回复都盖章：brand + 标签页总数。
    // 桥据此知道"这条数据来自 Chrome 还是 QQ浏览器"，不依赖只在连上时发一次的 hello。
    // 每条回复盖章：品牌 + 窗口指纹。桥据此区分"两个 Chrome profile/窗口"
    let winFingerprint = null
    try {
      const wins = await chrome.windows.getAll({ populate: false })
      winFingerprint = wins.map((w) => w.id).sort((a, b) => a - b)
    } catch { /* ignore */ }
    send(l, {
      id, ok: true,
      brand: detectBrand(),
      extVersion: EXT_VERSION,
      windows: winFingerprint,
      result: result == null ? {} : result,
    })
  } catch (e) {
    const code = (e && e.code) || 'extension_error'
    const message = String((e && e.message) || e)
    send(l, { id, ok: false, brand: detectBrand(), error: { code, message } })
  } finally {
    inflight.delete(id)
  }
}

function bridgeError(code, message) {
  const e = new Error(message)
  e.code = code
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

/** 这些页面不能注入，不参与自动选择。 */
function isUsableTab(tab) {
  const url = tab.url || tab.pendingUrl || ''
  if (!url) return false
  if (/^(chrome|edge|chrome-extension|moz-extension|safari-web-extension|about|devtools):/i.test(url)) return false
  if (/^(chrome|edge)\.google\.com\/webstore|chromewebstore\.google\.com|microsoftedge\.microsoft\.com\/addons/i.test(url)) return false
  if (/^https?:\/\/chromewebstore/i.test(url)) return false
  return true
}

async function resolveTab(tabId, preferActive = true) {
  // ① 精确匹配
  if (typeof tabId === 'number' && Number.isFinite(tabId)) {
    let tab
    try { tab = await chrome.tabs.get(tabId) } catch { tab = null }
    if (!tab) throw bridgeError('tab_not_found', `标签页 ${tabId} 不存在（可能已关闭）`)
    if (tab.discarded) tab = await wakeIfDiscarded(tab)
    stickyTabId = tab.id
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
    stickyTabId = null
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
    stickyTabId = only.id
    return only.discarded ? await wakeIfDiscarded(only) : only
  }

  if (active) {
    // 有活动标签但还有别的候选 —— 这是最容易出错的地方。
    // 只有当调用方明确 preferActive（默认 true）且活动标签明确时才用，
    // 但同时要在返回值上标注「这是自动选的」，便于上层发现。
    stickyTabId = active.id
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
function assertInjectable(tab) {
  const url = tab.url || tab.pendingUrl || ''

  if (/^(chrome-extension|moz-extension|safari-web-extension):/i.test(url)) {
    throw bridgeError('restricted_extension',
      `扩展页面不允许脚本注入：${url.slice(0, 120)}。换一个普通网页标签再试。`)
  }

  const blocked = ['chrome.google.com/webstore', 'chromewebstore.google.com',
                   'microsoftedge.microsoft.com/addons', 'addons.mozilla.org']
  if (blocked.some((b) => url.includes(b))) {
    throw bridgeError('restricted_store',
      `扩展商店页面不允许脚本注入：${url.slice(0, 120)}。这是浏览器强制限制，任何扩展都绕不过。`)
  }

  // 内置 PDF 阅读器：chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/
  if (/\.pdf($|\?)/i.test(url) || url.includes('mhjfbmdgcfjbbpaeojofohoefgiehjai')) {
    throw bridgeError('restricted_pdf',
      `内置 PDF 阅读器不允许脚本注入：${url.slice(0, 120)}。`
      + '要读内容可以先下载原文件，或在浏览器设置里关掉「在浏览器中打开 PDF」。')
  }

  if (/^(chrome|edge|about|devtools|view-source|chrome-untrusted|qqbrowser|brave):/i.test(url)) {
    throw bridgeError('restricted_page',
      `浏览器内部页不允许脚本注入：${url.slice(0, 120)}。换一个普通网页标签再试。`)
  }

  if (!url) {
    throw bridgeError('restricted_page',
      '这个标签还没有 URL（可能是空白页或正在加载）。等页面加载完再试。')
  }
}

/** 给注入加超时护栏：大页面上的快照可能几十秒，不能拖死调用方。 */
function injectWithTimeout(tabId, fn, args, ms) {
  return Promise.race([
    inject(tabId, fn, args),
    new Promise((_, rej) => setTimeout(() => rej(new Error(`inject timeout ${ms}ms`)), ms)),
  ])
}

async function inject(tabId, func, args, opts = {}) {
  let frames
  const allFrames = opts && opts.allFrames === true
  // world: 'ISOLATED'（默认，安全）| 'MAIN'（能碰页面 JS 对象）
  // 为什么需要 MAIN：React 把 __reactFiber$xxx 挂在 DOM 上，
  // 那是页面上下文属性，隔离世界看不到。飞书适配器必须用 MAIN。
  const world = (opts && opts.world === 'MAIN') ? 'MAIN' : 'ISOLATED'
  try {
    frames = await chrome.scripting.executeScript({
      target: { tabId, allFrames },
      world,
      func,
      args: args === undefined ? [] : [args],
    })
  } catch (e) {
    const m = String((e && e.message) || e)
    if (/cannot access|cannot be scripted|Cannot access contents|The extensions gallery/i.test(m)) {
      throw bridgeError('restricted_page', `此页面不允许脚本注入：${m.slice(0, 200)}`)
    }
    if (/No tab with id/i.test(m)) throw bridgeError('tab_not_found', m)
    throw bridgeError('inject_failed', m)
  }
  // allFrames=true 时返回所有 frame 的结果数组，交给调用方
  if (allFrames) {
    return (Array.isArray(frames) ? frames : []).map((f) => ({
      frameId: f.frameId,
      documentId: f.documentId,
      result: f.result,
    }))
  }
  const r = Array.isArray(frames) && frames.length > 0 ? frames[0].result : undefined
  if (r === undefined) throw bridgeError('inject_failed', '注入脚本没有返回值（页面可能已导航）')
  if (r && typeof r === 'object' && r.__error) throw bridgeError(r.__error, r.__message || r.__error)
  return r
}

/* ── CDP 真实输入 ─────────────────────────────────────────────────────
 *
 * 为什么需要：注入的合成事件 `isTrusted === false`，很多站点（Google 搜索框、
 * 支付密码框、Canvas 应用）会直接忽略。只有 CDP 的 Input.* 才是真实输入。
 *
 * 代价：需要 chrome.debugger.attach，期间标签页会有调试横幅；
 * 而且会独占该 tab 的调试会话（用完必须 detach）。
 */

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

/* ── CDP 断连诊断与自愈 ────────────────────────────────────────────
 *
 * "Detached while handling command" 是 chrome.debugger 最常见的中断，
 * 触发原因有五类：
 *   1. 标签页导航 / 重载 / 关闭
 *   2. 用户打开 DevTools（抢占调试会话）
 *   3. 用户点了调试横幅的「取消」
 *   4. MV3 Service Worker 被浏览器回收（空闲 30s）
 *   5. 单条 CDP 命令执行太久，Chrome 认为目标无响应
 *
 * 1 重试无意义；2/3/4/5 都值得重连一次。
 * 所以这里记录每个 tab 最近一次 detach 的原因，供重试逻辑判断。
 */
const dbgDetachInfo = new Map()   // tabId -> { reason, at }

/* ── Service Worker 保活 ──────────────────────────────────────────
 *
 * MV3 的 SW 空闲约 30 秒就被回收，回收时所有 debugger 会话一起断。
 * 这是"用着用着突然断开"最常见的原因之一。
 *
 * 保活策略：只要有活跃租约，就用 chrome.alarms 定时唤醒自己。
 * alarm 触发本身就是一次事件，能把 SW 的回收计时重置。
 *
 * 代价很低：只在有租约时才开，空闲时自动停。
 */
const DBG_KEEPALIVE_ALARM = 'dsh-dbg-keepalive'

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
    try {
      const r = await attempt()
      touchDbgLease(tabId)
      return r
    } catch (e3) {
      const m3 = String((e3 && e3.message) || e3)
      const k3 = classifyDbgError(e3)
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
    const SEL = [
      'a[href]', 'button', 'input', 'select', 'textarea', 'summary',
      '[role="button"]', '[role="link"]', '[role="checkbox"]', '[role="radio"]',
      '[role="tab"]', '[role="menuitem"]', '[role="option"]', '[role="combobox"]',
      '[role="switch"]', '[role="searchbox"]', '[role="textbox"]',
      '[onclick]', '[contenteditable=""]', '[contenteditable="true"]',
      '[tabindex]:not([tabindex="-1"])'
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
    let epoch = Number(window.__dshRefEpoch) || 0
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
    const cur = Number(window.__dshRefEpoch) || 0
    if (epoch !== cur) {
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
    const cur = Number(window.__dshRefEpoch) || 0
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
  try {
    const maxElements = Math.max(1, Math.min(400, (opts && opts.maxElements) || 120))
    const scopeSel = (opts && opts.selector) || null
    const textOnly = Boolean(opts && opts.text)

    // ── 每次快照生成新 epoch ──
    // 自增编号（e12）跨快照没有区分度：React/Vue 局部重绘后
    // 旧节点销毁、新节点补位，同一个编号会指向完全不同的按钮。
    // 加 epoch 后 ref 是 "e4-12"，resolveRef 会校验它是否过期。
    const prevEpoch = Number(window.__dshRefEpoch) || 0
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
      if (depth > 6 || nodes.length >= maxElements) return
      let list = []
      try { list = Array.from(r.querySelectorAll(SEL)) } catch { list = [] }
      for (const el of list.slice(0, CANDIDATE_CAP)) {
        if (seen.has(el)) continue
        seen.add(el)
        if (!isVisible(el)) continue
        nodes.push({ el, shadowPath, depth })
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

    const elements = nodes.map((nodeInfo, i) => {
      const el = nodeInfo.el
      // ref 带 epoch：e4-12 表示"第 4 次快照的第 12 个元素"
      // 定位时会校验 epoch，页面重绘后旧 ref 会被拒
      const ref = `e${epoch}-${i + 1}`
      try { el.setAttribute('data-dsh-ref', `${epoch}-${i + 1}`) } catch { /* ignore */ }
      // 存进 Map（shadow 内的元素也存得进去）
      try { window.__dshRefMap.set(ref, el) } catch { /* ignore */ }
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
      // 标记这个元素在 shadow root 里（模型看不到没关系，调试有用）
      if (nodeInfo.shadowPath) item.shadowPath = nodeInfo.shadowPath
      return item
    })

    let text = ''
    const textStart = Date.now()
    try {
      const bodyEl = document.body || document.documentElement
      if (bodyEl) {
        // innerText 会强制布局，大页面很慢。textContent 快但没换行。
        // 折中：先试 textContent（零布局成本），只在内容不超限时才用 innerText。
        const quick = String(bodyEl.textContent || '')
        // 阈值从 40 万降到 8 万：innerText 要跑完整布局，
        // 10 万字符的页面就能烧掉好几秒。宁可文本粗一点也不能卡死。
        if (quick.length > 80000) {
          // 超大页面：直接用 textContent 截断，不碰 innerText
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
    }
  } catch (e) {
    return { __error: 'snapshot_failed', __message: String((e && e.message) || e) }
  }
}

/** 按 ref 点击；没有 ref 就用坐标命中。 */
function pageClick(opts) {
  function resolveRef(ref) {
    const raw = String(ref || '').replace(/"/g, '')
    if (!raw) return { error: 'bad_args', message: 'ref 为空' }

    // 新格式 e4-12：带 epoch
    const m = /^e(\d+)-(\d+)$/.exec(raw)
    let selector
    if (m) {
      const epoch = Number(m[1])
      const cur = Number(window.__dshRefEpoch) || 0
      if (epoch !== cur) {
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
      const cur = Number(window.__dshRefEpoch) || 0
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
      const x = Number(opts && opts.x)
      const y = Number(opts && opts.y)
      if (!Number.isFinite(x) || !Number.isFinite(y)) return { __error: 'bad_args', __message: '需要 ref 或 x/y' }
      el = document.elementFromPoint(x, y)
      hit = 'point'
      if (!el) return { __error: 'no_element_at_point', __message: `(${x},${y}) 处没有元素` }
    }
    try { el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }) } catch { /* ignore */ }

    const what = { tag: el.tagName.toLowerCase(), text: String(el.innerText || el.value || el.getAttribute('aria-label') || '').slice(0, 120), hit }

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
      return {
        clicked: { ...what, deferred: true, reason: 'link-navigates' },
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
    return {
      clicked: what,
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
      const cur = Number(window.__dshRefEpoch) || 0
      if (epoch !== cur) {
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
      const cur = Number(window.__dshRefEpoch) || 0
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
      const cur = Number(window.__dshRefEpoch) || 0
      if (epoch !== cur) {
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
      const cur = Number(window.__dshRefEpoch) || 0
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
      const cur = Number(window.__dshRefEpoch) || 0
      if (epoch !== cur) {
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
      const cur = Number(window.__dshRefEpoch) || 0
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
      el.value = text
      el.dispatchEvent(new Event('input', { bubbles: true }))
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

    const value = tag === 'input' || tag === 'textarea' ? String(el.value || '') : String(el.textContent || '')
    return {
      typed: { ref: ref || null, valueLength: value.length, value: value.slice(0, 200), tag },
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
  const tab = await resolveTab(params.tabId)
  return { ok: true, tab: { id: tab.id, title: tab.title || '', url: tab.url || '', active: Boolean(tab.active) } }
}

async function cmdTabSnapshot(params) {
  const tab = await resolveTab(params.tabId)
  assertInjectable(tab)
  const r = await inject(tab.id, pageSnapshot, {
    maxElements: params.maxElements || 120,
    selector: params.selector || null,
    text: params.text === true,
  })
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
  const tab = await resolveTab(params.tabId)
  const denied = await guardWrite(tab, 'findAndClick', params)
  if (denied) return denied
  assertInjectable(tab)

  const found = await inject(tab.id, pageFindElements, {
    text: params.text,
    role: params.role || null,
    selector: params.selector || null,
    exact: params.exact === true,
    limit: Math.min(20, Number(params.limit) || 5),
    threshold: Number(params.threshold) || 50,
  })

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
  const clickRes = await inject(tab.id, pageClick, { ref: pick.ref, mode: 'dom' })

  if (clickRes && clickRes.__error) {
    throw bridgeError(clickRes.__error, clickRes.__message)
  }

  // 点击后如果要求等稳定，就地消化（不占一轮往返）
  let stable = null
  if (params.waitStable !== false) {
    try {
      stable = await inject(tab.id, pageWaitStable, {
        timeoutMs: Number(params.stableTimeoutMs) || 6000,
        quietMs: Number(params.quietMs) || 250,
      })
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
  const tab = await resolveTab(params.tabId)
  assertInjectable(tab)

  const r = await inject(tab.id, pageWaitStable, {
    timeoutMs: Number(params.timeoutMs) || 8000,
    quietMs: Number(params.quietMs) || 250,
  })
  if (r && r.__error) throw bridgeError(r.__error, r.__message)
  return { ok: true, tabId: tab.id, ...r }
}

async function cmdTabClick(params) {
  const tab = await resolveTab(params.tabId)
  const denied = await guardWrite(tab, 'click', params)
  if (denied) return denied

  // ── CDP 模式：真实鼠标事件（isTrusted）──
  // 用于注入点击被忽略的站点（Canvas 应用、防自动化站点）。
  const mode = String(params.mode || 'dom').toLowerCase()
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
      }, { ref: params.ref }).catch(() => null)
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

  assertInjectable(tab)
  const beforeUrl = tab.url || ''

  // ── 关键：**不等**注入脚本返回 ──
  // 点击链接会触发导航，页面 JS 上下文在导航瞬间销毁，
  // executeScript 的 Promise 可能永远不 resolve（实测 Google 搜索结果卡 20s）。
  // 所以这里 fire-and-forget：只把"去点"这件事丢进页面，立刻返回，
  // 然后用 chrome.tabs 的 URL 变化来判断结果。永不挂死。
  const fire = inject(tab.id, pageClick, {
    ref: params.ref || null,
    x: params.x,
    y: params.y,
    double: params.double === true,
  })

  let clickMeta = null
  let clickErr = null
  // 给注入脚本最多 2.5s 回话；不回就算了，不影响结论
  const raced = await Promise.race([
    fire.then((v) => ({ ok: true, v })).catch((e) => ({ ok: false, e })),
    sleep(2500).then(() => ({ ok: false, e: new Error('inject-no-reply') })),
  ])
  if (raced.ok) {
    clickMeta = raced.v
  } else if (raced.e && String(raced.e.message) !== 'inject-no-reply') {
    // inject() 已把页面侧的 {__error} 转成 bridgeError，
    // 这里原样上抛（stale_ref / bad_args / no_element_at_point …）
    throw raced.e
  }

  // ── 等页面反应：URL 变了 / status 变 loading 都算点成功 ──
  let changed = false
  for (let i = 0; i < 30; i++) {
    await sleep(100)
    let now
    try { now = await chrome.tabs.get(tab.id) } catch { break }
    if (now.url && now.url !== beforeUrl) { changed = true; break }
    if (now.status === 'loading') { changed = true; break }
  }

  // 等到不再是 loading（最多 12s），给 SPA 渲染时间
  for (let i = 0; i < 60; i++) {
    let now
    try { now = await chrome.tabs.get(tab.id) } catch { break }
    if (now.status !== 'loading') break
    await sleep(200)
  }
  await sleep(250)

  const out = { ok: true, tabId: tab.id, navigated: changed }
  if (clickMeta) {
    out.clicked = clickMeta.clicked
    out.rect = clickMeta.rect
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
    } catch (e) {
      out.snapshotError = String((e && e.message) || e)
    }
  }
  return out
}

async function cmdTabType(params) {
  const tab = await resolveTab(params.tabId)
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

  assertInjectable(tab)
  const r = await inject(tab.id, pageType, {
    ref: params.ref,
    text: params.text,
    clear: params.clear !== false,
    submit: params.submit === true,
  })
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
    const tab = await resolveTab(params.tabId)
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
    tab = await resolveTab(params.tabId)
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
  const tab = await resolveTab(params.tabId)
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

  assertInjectable(tab)
  const r = await inject(tab.id, pageKey, {
    key: params.key,
    ref: params.ref || null,
  })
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
  const tab = await resolveTab(params.tabId)
  assertInjectable(tab)
  const r = await inject(tab.id, pageScroll, {
    mode: params.mode || 'by',
    direction: params.direction || 'down',
    amount: params.amount,
    pixels: params.pixels,
    ref: params.ref || null,
    block: params.block,
  })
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
  const tab = await resolveTab(params.tabId)
  assertInjectable(tab)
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
        r = await inject(tab.id, pageClick, { ref: a.ref || null, x: a.x, y: a.y, double: a.double === true })
        // 点击可能触发导航：给一点时间，别立刻注入下一条
        if (a.waitAfter) await sleep(Math.min(5000, Number(a.waitAfter)))
        else await sleep(80)
      } else if (op === 'type') {
        r = await inject(tab.id, pageType, { ref: a.ref, text: a.text, clear: a.clear !== false })
      } else if (op === 'key') {
        r = await inject(tab.id, pageKey, { key: a.key, ref: a.ref || null })
        if (a.waitAfter) await sleep(Math.min(5000, Number(a.waitAfter)))
      } else if (op === 'scroll') {
        r = await inject(tab.id, pageScroll, {
          mode: a.mode || 'by', direction: a.direction || 'down',
          amount: a.amount, pixels: a.pixels, ref: a.ref || null,
        })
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
  const tab = await resolveTab(params.tabId)
  assertInjectable(tab)
  // MAIN world：飞书/腾讯的数据对象都在页面 JS 上下文里
  const r = await inject(tab.id, pageSheetProbe, {}, { world: 'MAIN' })
  if (r && r.__error) throw bridgeError(r.__error, r.__message)
  return { ok: true, tabId: tab.id, ...r }
}

/** 读表格数据。 */
async function cmdSheetRead(params) {
  const tab = await resolveTab(params.tabId)
  assertInjectable(tab)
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
  const tab = await resolveTab(params.tabId)
  assertInjectable(tab)
  const r = await inject(tab.id, probeScroll, {
    ref: params.ref || null,
    limit: Math.min(30, Number(params.limit) || 10),
  })
  if (r && r.__error) throw bridgeError(r.__error, r.__message)
  return { ok: true, tabId: tab.id, ...r }
}

/** 派发真实 wheel 事件（虚拟列表认这个）。 */
async function cmdTabWheel(params) {
  const tab = await resolveTab(params.tabId)
  assertInjectable(tab)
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
  const tab = await resolveTab(params.tabId)
  assertInjectable(tab)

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
  const tab = await resolveTab(params.tabId)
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
  const tab = await resolveTab(params.tabId)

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
  const tab = await resolveTab(params.tabId)
  assertInjectable(tab)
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
  const tab = await resolveTab(params.tabId)
  assertInjectable(tab)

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
  const tab = await resolveTab(params.tabId)
  assertInjectable(tab)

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

async function cmdCdpRaw(params) {
  const tab = await resolveTab(params.tabId)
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
  const tab = await resolveTab(params.tabId)
  assertInjectable(tab)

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
  const tab = await resolveTab(params.tabId)
  assertInjectable(tab)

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
  const tab = await resolveTab(params.tabId)
  assertInjectable(tab)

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
  const tab = await resolveTab(params.tabId)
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
  const tab = await resolveTab(params.tabId)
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
  const tab = await resolveTab(params.tabId)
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

connectAll()

// 顶层也尝试连 native（SW 每次被拉起时都会跑到这里）
// 同时装好看门狗：SW 被回收后 alarm 仍会触发，保证 native 通道能重建
installNativeWatchdog()
connectNative()