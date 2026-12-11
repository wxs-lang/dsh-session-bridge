/**
 * dsh-session-bridge — 浏览器操控桥插件
 *
 * 让 DSH 直接操控用户**自己的** Chrome / Edge / QQ浏览器：
 *   · 复用用户已经登录的会话（cookie / 登录态 / 扩展环境）
 *   · 不启动新的浏览器实例，不接管 CDP 端口，不改用户 profile
 *
 * 架构：
 *   本机 WS 服务 127.0.0.1:39401  ←—  MV3 扩展（service worker）作为客户端连上来
 *   工具 execute() → 一行 JSON 请求 → 等响应（默认 20s）→ 返回结构化结果
 *
 * 协议（JSON 行，\n 分隔）：
 *   扩展 → 插件：{"type":"hello","version":"1.0.0","browser":"Chrome/…","tabs":N}
 *                {"type":"pong","t":...}
 *   插件 → 扩展：{"id":1,"cmd":"tabs.list","params":{}}
 *   扩展 → 插件：{"id":1,"ok":true,"result":{…}}
 *                {"id":1,"ok":false,"error":{"code":"restricted_page","message":"…"}}
 *
 * 失败永远是结构化返回值 {ok:false, error:<code>, message}，不抛异常。
 */

import { createServer } from 'node:http'
import { statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { dirname, join, resolve } from 'node:path'
import { tmpdir, homedir } from 'node:os'
import { mkdirSync, writeFileSync, existsSync } from 'node:fs'
import { randomBytes } from 'node:crypto'


const PLUGIN_DIR = dirname(fileURLToPath(import.meta.url))

/**
 * 扩展目录：插件可能跑在 node_modules 副本里，但扩展目录希望指向 vendor 原件
 * （用户会改原件，node_modules 里的是装机副本）。优先 vendor 原件，找不到用自己旁边的。
 */
function pickExtDir() {
  const own = join(PLUGIN_DIR, 'extension')
  // <profile>/node_modules/dsh-session-bridge  → <profile>/vendor/dsh-session-bridge/extension
  const parent = dirname(dirname(PLUGIN_DIR)) // profile 根
  const vendorExt = join(parent, 'vendor', 'dsh-session-bridge', 'extension')
  try {
    if (existsSync(join(vendorExt, 'manifest.json')) && existsSync(join(own, 'manifest.json'))) {
      // 原件与副本同时存在：优先原件（用户编辑的那份）
      return vendorExt
    }
  } catch { /* 忽略 */ }
  return own
}

const EXT_DIR = pickExtDir()
const HOST = '127.0.0.1'
const DEFAULT_PORT = 39401
/** 首选端口被占用时依次尝试。扩展侧 BRIDGE_PORTS 必须包含同样的列表。 */
const FALLBACK_PORTS = [39411, 39421]
const DEFAULT_TIMEOUT = 20000

/* ── 依赖解析：ws ─────────────────────────────────────────────────────
 * 插件可能位于 <profile>/vendor/dsh-session-bridge（原件）
 * 也可能位于 <profile>/node_modules/dsh-session-bridge（安装副本）
 * 两种位置 createRequire 向上都能摸到 <profile>/node_modules/ws。
 */
// 本模块被 import 的时刻。用来判断"磁盘上的文件是不是比内存里的代码新"。
// 注意：这跟进程启动时间不是一回事 —— fiber.restart 会重跑 apply()，
// 但 ESM 模块缓存不会失效，MODULE_LOADED_AT 不会更新。
// 这正是我们需要的语义：它变旧 = 内存里跑的是缓存代码 = 需要完整重启 DSH。
const MODULE_LOADED_AT = Date.now()

let WebSocketServer = null

/* ── 来源校验 ──────────────────────────────────────────────────────────
 *
 * 桥监听在 127.0.0.1，但这不等于安全：**任何网页都能连本地回环端口**。
 * 恶意页只要 `new WebSocket('ws://127.0.0.1:39401')` 就能借用户已登录的
 * 浏览器发请求、读页面、截屏 —— 桥自己没有任何鉴权。
 *
 * 浏览器发起 WebSocket 时一定带 Origin 头，Node 的 ws 客户端（原生宿主）
 * 不带。所以规则很简单：
 *
 *   无 Origin            → 放行（native host 这条通道）
 *   chrome-extension://  → 放行（我们自己的扩展，以及用户装的其他扩展）
 *   其他（http/https/…）  → 拒绝，这是网页
 *
 * 想更严可以收窄到具体扩展 ID，但那样重装扩展就得改配置，
 * 权衡后选择"允许扩展、拒绝网页"。
 */
function isTrustedOrigin(origin) {
  if (origin === undefined || origin === null || origin === '') return true
  const s = String(origin).toLowerCase()
  if (s === 'null') return false
  return s.startsWith('chrome-extension://')
    || s.startsWith('moz-extension://')
    || s.startsWith('safari-web-extension://')
}

async function loadWs() {
  const req = createRequire(join(PLUGIN_DIR, 'package.json'))
  try {
    const m = req('ws')
    const Ctor = m.WebSocketServer || (m.default && m.default.WebSocketServer)
    if (Ctor) return Ctor
  } catch { /* 继续兜底 */ }
  try {
    const m = await import('ws')
    const Ctor = m.WebSocketServer || (m.default && m.default.WebSocketServer)
    if (Ctor) return Ctor
  } catch { /* 继续兜底 */ }
  return null
}

/* ── 错误码 ─────────────────────────────────────────────────────────── */

const E = {
  disconnected: 'extension_disconnected',
  timeout: 'timeout',
  noTab: 'tab_not_found',
  badArgs: 'bad_args',
  ext: 'extension_error',
  noAttachments: 'attachments_unavailable',
}

function fail(code, message, extra) {
  return { ok: false, error: code, message: String(message == null ? '' : message), ...(extra || {}) }
}

/* ── 单连接请求串行化 + 超时关联 ─────────────────────────────────────── */

class Bridge {
  constructor(logger) {
    this.log = logger
    this.server = null
    this.sockets = new Set()
    this.primary = null            // 主连接（sticky：定了就不乱跳）
    this.connSeq = 0               // 无窗口指纹时的自增 id
    // tabId → 持有它的连接。tabId 全局唯一，所以只要记住了归属，
    // 后续所有带 tabId 的命令都能精确送达，不用猜品牌、不用关别的浏览器。
    this.tabOwner = new Map()
    this.hello = null              // { version, browser, at }
    this.seq = 0
    this.pending = new Map()       // id -> { resolve, reject, timer }
    /* 串行化队列，按连接分片。
     *
     * 为什么不分片不行：全局一条链时，浏览器 A 正在跑 15 秒的页面加载，
     * 发往浏览器 B 的 browser_tabs 也会排在后面 —— 明明互不相干。
     *
     * 分片键的优先级：connId > brand > '__default__'。
     * 同一片内严格串行（防同一浏览器上的竞态），跨片并行。
     */
    this.queues = new Map()
    this.port = DEFAULT_PORT
    this.startedAt = 0
    this.lastError = null
    // 调试通道 /rpc 的令牌：每次启动随机生成，只在状态里告诉本机调用方。
    // 目的是让"从网页里盲目触发命令"变成不可能 —— 网页读不到这个值。
    this.rpcToken = randomBytes(16).toString('hex')
    // 原生宿主的握手令牌：写到临时文件，宿主读它并在 URL 里回传。
    // 读不到文件的旧宿主会传空串，桥侧对此放行（见 onConnection）。
    this.nativeToken = randomBytes(16).toString('hex')
    this.nativeTokenPath = join(tmpdir(), 'dsh-session-bridge.token')
  }

  get ready() {
    return Boolean(this.primary && this.primary.readyState === 1 && this.primary.dshHelloAt)
  }

  extCount() {
    let n = 0
    for (const s of this.sockets) if (s.readyState === 1 && s.dshHelloAt) n += 1
    return n
  }

  /** 检查磁盘上的 index.js 是否比当前进程新（即改动未加载）。 */
  /** 磁盘上的 index.js 是否比**内存里的模块**新。
   *
   *  判定基准是 MODULE_LOADED_AT（模块被 import 的时刻），不是进程启动时间。
   *  原因：fiber.restart() 只重跑 apply()，ESM 模块缓存不失效，
   *  所以热重载之后内存里仍是旧代码 —— 用进程启动时间判断会永远为 true，
   *  用模块加载时间判断才准确。
   */
  codeFresh() {
    try {
      // 检查 impl.js（真正的实现），不是薄入口 index.js。
      // 入口每次都会 import 最新的 impl，所以"是否过时"要看 impl 的 mtime。
      const self = fileURLToPath(import.meta.url)
      const mtime = statSync(self).mtimeMs
      const procStart = Date.now() - Math.round(process.uptime() * 1000)
      const stale = mtime > MODULE_LOADED_AT + 500
      return {
        fileMtime: new Date(mtime).toISOString(),
        moduleLoadedAt: new Date(MODULE_LOADED_AT).toISOString(),
        procStart: new Date(procStart).toISOString(),
        stale,
        // 热重载不能清模块缓存 → stale 只能靠完整重启 DSH 归零
        hint: stale
          ? '磁盘代码比内存里的新。browser_reload 无法清除 ESM 模块缓存，需要完整重启 DSH。'
          : '已是最新',
        reloadable: !stale ? 'n/a' : 'browser_reload 只能重跑 apply()，改 TOOL_SPECS 无效',
      }
    } catch (e) {
      return { error: String((e && e.message) || e) }
    }
  }

  status() {
    // 每次读状态顺手清一次孤儿（代价极小），避免"旧的连接一直挂着"
    const reaped = this.reapOrphanSockets()
    if (reaped.length > 0) {
      this.log.info(`[session-bridge] 清理了 ${reaped.length} 条孤儿连接: ${reaped.map((r) => r.connId || r.reason).join(', ')}`)
    }
    return {
      ok: true,
      available: this.ready,
      wsUrl: `ws://${HOST}:${this.port}`,
      listening: Boolean(this.server && this.server.listening),
      // /rpc 需要它；网页想读这个状态会被 CORS 挡住，只能本机 CLI 读
      rpcToken: this.rpcToken,
      extensions: this.extCount(),
      extensionVersion: this.hello ? this.hello.version : null,
      browser: this.hello ? this.hello.browser : null,
      connections: [...this.sockets]
        .filter((s) => s.readyState === 1 && s.dshHelloAt)
        .map((s) => ({
          connId: s.dshConnId || null,
          brand: s.dshBrand || 'Unknown',
          commands: s.dshCaps ? s.dshCaps.size : 0,
          windows: s.dshWindows,
          ua: (s.dshUa || '').slice(0, 120),
        })),
      browsers: [...new Set([...this.sockets]
        .filter((s) => s.readyState === 1 && s.dshHelloAt)
        .map((s) => s.dshBrand || 'Unknown'))],
      extensionDir: EXT_DIR,
      uptimeMs: this.startedAt ? Date.now() - this.startedAt : 0,
      lastError: this.lastError,
      groupError: this.lastGroupError || null,
      groupTouched: groupTouched.size,
      primaryConnId: this.primary ? this.primary.dshConnId || null : null,
      // 直接放在 status 里，任何读 / 的地方都能看到（不再只有 browser_status 工具才有）
      codeFresh: this.codeFresh(),
      // 扩展没连上时最容易卡住：给一句能照着做的提示，而不是只报空数组
      ...(this.extCount() === 0 ? {
        hint: '扩展没连上。依次检查：① chrome://extensions 里本扩展是否「已启用」；'
          + '② 点一下扩展图标的刷新箭头，让它重连；③ 若浏览器刚重启过，'
          + '扩展的 Service Worker 可能已休眠，点图标打开面板即可唤醒。'
          + `桥在 ${HOST}:${this.port} 正常监听中，问题一定在扩展侧。`,
      } : {}),
    }
  }

  async start(port) {
    if (this.server) return
    if (!WebSocketServer) WebSocketServer = await loadWs()
    if (!WebSocketServer) {
      this.lastError = 'ws module not resolvable'
      this.log.warn('[session-bridge] 解析不到 ws 模块，桥不启动')
      return
    }
    this.port = port || DEFAULT_PORT
    const httpServer = createServer((req, res) => {
      const send = (code, obj) => {
        const body = JSON.stringify(obj)
        res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
        res.end(body)
      }
      // ── 网页发起的 HTTP 请求一律拒绝 ──
      // 浏览器的"简单请求"（GET / img / form）不带预检就能打到本地端口，
      // CORS 只挡读响应、不挡执行，所以必须在服务端按 Origin 拦。
      const reqOrigin = req.headers && req.headers.origin
      if (!isTrustedOrigin(reqOrigin)) {
        send(403, fail(E.badArgs, 'origin not allowed'))
        return
      }
      // ── Host 必须是回环地址 ──
      // 挡住 DNS rebinding：攻击者把 evil.com 解析到 127.0.0.1，网页里的
      // fetch('http://evil.com:39401/') 就能读到状态（含 rpcToken）。
      // 必须放在所有路由之前 —— 否则 GET / 这条会先把 token 吐出去。
      const reqHost = String((req.headers && req.headers.host) || '')
      if (!/^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(reqHost)) {
        send(403, fail(E.badArgs, 'host not allowed'))
        return
      }
      // GET /            → 状态
      // GET /rpc?cmd=…   → 调试用：把命令转发给扩展（本机 + 需 token）
      let u
      try { u = new URL(req.url || '/', `http://${HOST}:${this.port}`) } catch { u = null }
      if (u && u.pathname === '/rpc') {
        // 调试通道要 token：状态接口里有它就无从下手
        const given = u.searchParams.get('token') || ''
        if (this.rpcToken && given !== this.rpcToken) {
          send(401, fail(E.badArgs, 'bad or missing token'))
          return
        }
        const cmd = u.searchParams.get('cmd') || ''
        if (!cmd) { send(400, fail(E.badArgs, 'need ?cmd=')); return }
        let params = {}
        const raw = u.searchParams.get('params')
        if (raw) { try { params = JSON.parse(raw) } catch { send(400, fail(E.badArgs, 'params must be JSON')); return } }
        // 调试通道也要支持路由：?brand=chrome / ?connId=... 从 params 里摘出来
        const opts = {}
        if (params && typeof params === 'object') {
          if (params.browser !== undefined) { opts.brand = params.browser; delete params.browser }
          if (params.connId !== undefined) { opts.connId = params.connId; delete params.connId }
          if (params.browser === undefined && u.searchParams.get('brand')) opts.brand = u.searchParams.get('brand')
        }
        // ?all=1 → 并发问所有连接并合并（调试聚合用）
        if (u.searchParams.get('all') === '1') {
          this.requestAll(cmd, params, 8000).then((r) => send(r.ok ? 200 : 502, r))
          return
        }
        this.request(cmd, params, opts).then((r) => send(r.ok ? 200 : 502, r))
        return
      }
      // 状态里带 rpcToken 会让 GET / 变成"token 分发器"——虽然 Host+Origin
      // 已经挡住了网页，但没必要。改成：带对 token 才返回完整状态（含新 token），
      // 否则去掉该字段。本机 CLI 自己知道 token（从进程内存/日志拿）。
      const st = this.status()
      if ((u && u.searchParams.get('token')) === this.rpcToken) {
        // 完整状态
      } else {
        delete st.rpcToken
      }
      send(200, st)
    })
    // 端口被占多半是上一代实例还在释放（热重载常见）。
    // 不做无限重试，只给一次 600ms 的宽限。
    const wss = new WebSocketServer({
      server: httpServer,
      path: '/',
      maxPayload: 64 * 1024 * 1024,
      // 拒绝网页发起的连接，只放行扩展与原生宿主（详见 isTrustedOrigin）
      verifyClient: (info) => {
        const origin = info && info.origin
        if (isTrustedOrigin(origin)) return true
        this.lastError = `拒绝来源不明的连接：Origin=${String(origin).slice(0, 60)}`
        this.log.warn(`[session-bridge] 拒绝 WebSocket 连接，Origin=${String(origin).slice(0, 80)}`)
        return false
      },
    })
    this.server = httpServer

    wss.on('connection', (sock, req) => this.onConnection(sock, req))
    wss.on('error', (e) => { this.lastError = String((e && e.message) || e) })

    // ── 监听：首选端口被占就依次降级 ──
    // 两个 DSH 实例同时跑时，第二个会撞 EADDRINUSE。原来直接失败，
    // 表现为"桥起不来、扩展连不上"。现在降级到备用端口，功能照常。
    const candidates = [this.port]
    for (const p of FALLBACK_PORTS) if (!candidates.includes(p)) candidates.push(p)

    let listenErr = null
    for (const candidate of candidates) {
      const ok = await new Promise((done) => {
        const onErr = (e) => {
          listenErr = e
          httpServer.removeListener('error', onErr)
          done(false)
        }
        httpServer.once('error', onErr)
        httpServer.listen(candidate, HOST, () => {
          httpServer.removeListener('error', onErr)
          this.port = candidate
          this.startedAt = Date.now()
          done(true)
        })
      })
      if (ok) {
        this.lastError = null
        // 写握手令牌供原生宿主读取。写失败不影响功能（宿主会传空串）。
        try {
          writeFileSync(this.nativeTokenPath, this.nativeToken, { mode: 0o600 })
        } catch (e) {
          this.log.warn('[session-bridge] 写 native token 失败（原生宿主将不做校验）: ' + ((e && e.message) || e))
        }
        this.log.info(`[session-bridge] WS 桥已就绪 ws://${HOST}:${this.port}`)
        return
      }
      this.log.warn(`[session-bridge] 端口 ${candidate} 不可用：${(listenErr && listenErr.message) || listenErr}`)
    }

    // 全部失败
    this.lastError = `所有端口都监听失败（试过 ${candidates.join(', ')}）：`
      + `${(listenErr && listenErr.message) || listenErr}`
    this.log.warn('[session-bridge] ' + this.lastError)
    this.server = null
  }

  /** 关掉指定的连接（按 connId）。 */
  closeConn(connId) {
    const want = String(connId)
    const hit = [...this.sockets].find((s) => s.dshConnId === want)
    if (!hit) return { ok: false, error: 'unknown_conn', known: [...this.sockets].map((s) => s.dshConnId) }
    try { hit.close(1000, 'manual-close') } catch { /* ignore */ }
    this.sockets.delete(hit)
    if (this.primary === hit) this.primary = null
    for (const [tid, owner] of [...this.tabOwner]) if (owner === hit) this.tabOwner.delete(tid)
    return { ok: true, connId: want }
  }

  /** 广播：让所有 native host 主动退出（它们退出后扩展会重连新实例）。 */
  async dropNativeHosts(reason = 'manual') {
    const hosts = [...this.sockets].filter((s) => String(s.dshBrand || '') === 'NativeHost')
    for (const h of hosts) {
      try {
        // 先让 native host 自己退出（它会关掉 stdio，浏览器会重连新的）
        h.send(JSON.stringify({ id: ++this.seq, cmd: '__host.shutdown', params: { reason } }) + '\n')
      } catch { /* ignore */ }
      await new Promise((r) => setTimeout(r, 120))
      try { h.close(1000, reason) } catch { /* ignore */ }
      this.sockets.delete(h)
      if (this.primary === h) this.primary = null
    }
    return { ok: true, dropped: hosts.map((h) => h.dshConnId) }
  }

  stop() {
    for (const [, p] of this.pending) {
      clearTimeout(p.timer)
      p.resolve(fail(E.disconnected, 'bridge stopped'))
    }
    this.pending.clear()
    for (const s of this.sockets) {
      try { s.close() } catch { /* ignore */ }
    }
    this.sockets.clear()
    this.primary = null
    if (this.server) {
      try { this.server.close() } catch { /* ignore */ }
      this.server = null
    }
  }

  /** 向**所有**已连扩展并发发同一条命令，把结果合并。
   *  用于 tabs.list / group.list 这类"想看全貌"的查询：
   *  用户装了 3 个浏览器，就该看到 3 个浏览器的标签，而不是随机一个。 */
  async requestAll(cmd, params, timeoutMs = 8000, brand) {
    let live = [...this.sockets].filter((s) => s.readyState === 1 && s.dshHelloAt)
    // 中继通道会把同一个 tabs.list 再问一遍，导致结果重复、tabId 归属被抢。
    // 聚合查询只问真实浏览器；一个真实浏览器都没有时才退回中继。
    const realLive = live.filter((s) => !this._isRelay(s))
    if (realLive.length > 0) live = realLive
    // 指定了品牌就只问那类浏览器（NativeHost 是转发通道，不算独立浏览器）
    if (brand) {
      const want = String(brand).toLowerCase() === 'qq' ? 'qqbrowser' : String(brand).toLowerCase()
      const same = live.filter((s) => String(s.dshBrand || '').toLowerCase() === want)
      if (same.length > 0) live = same
    }
    if (live.length === 0) return { ok: false, error: E.disconnected, message: '浏览器扩展已断开' }
    // 带上每条连接的身份：扩展回包里不一定有 brand，但 sock 上一定有
    const per = await Promise.all(live.map(async (s) => {
      const r = await this._sendTo(s, cmd, params, timeoutMs)
      return r ? { ...r, brand: r.brand || s.dshBrand || 'Unknown', connId: s.dshConnId || null } : null
    }))
    const good = per.filter((r) => r && r.ok)
    if (good.length === 0) return per.find(Boolean) || { ok: false, error: E.timeout, message: '无响应' }
    return { ok: true, results: good, connCount: good.length, total: live.length }
  }

  /** 发到指定 socket（不经过路由）。 */
  _sendTo(sock, cmd, params, timeoutMs) {
    const id = ++this.seq
    return new Promise((resolveP) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) resolveP(fail(E.timeout, `命令 ${cmd} 超过 ${timeoutMs}ms 没有响应`))
      }, timeoutMs + 500)
      this.pending.set(id, { resolve: resolveP, timer, sock, cmd })
      try {
        sock.send(JSON.stringify({ id, cmd, params: params || {}, timeoutMs }) + '\n')
      } catch (e) {
        this.pending.delete(id)
        clearTimeout(timer)
        const f = fail(E.disconnected, String((e && e.message) || e))
        f.deadSock = sock
        resolveP(f)
      }
    })
  }

  /** 中继通道（NativeHost）不代表真实浏览器，不能拥有标签页。
   *  它只是把命令转发给扩展，回包里的 tabId 属于背后的那个浏览器。 */
  _isRelay(sock) {
    return String((sock && sock.dshBrand) || '').toLowerCase() === 'nativehost'
  }

  /** 从任意命令回包里抽取 tab 归属信息。 */
  _claimTabs(sock, result) {
    if (!result || typeof result !== 'object') return
    // 中继通道不登记归属：否则会把真实浏览器的 tabId 抢到自己名下，
    // 后续带 tabId 的命令全被路由到那条只声明了 18 个命令的窄通道上。
    if (this._isRelay(sock)) return
    const claim = (id) => {
      if (typeof id === 'number') this.tabOwner.set(id, sock)
    }
    if (Array.isArray(result.tabs)) {
      for (const t of result.tabs) if (t && typeof t.id === 'number') claim(t.id)
    }
    claim(result.tabId)
    if (result.tab && typeof result.tab.id === 'number') claim(result.tab.id)
    if (Array.isArray(result.closed)) {
      for (const t of result.closed) if (t && typeof t.id === 'number') this.tabOwner.delete(t.id)
    }
    if (Array.isArray(result.groups)) {
      for (const g of result.groups) {
        if (Array.isArray(g.tabs)) for (const t of g.tabs) if (t && typeof t.id === 'number') claim(t.id)
      }
    }
  }

  /** 清掉"只有占位 capabilities（如 ['*']）、始终没等到真清单"的连接。
   *
   *  症状：桥上一堆 NativeHost:xxx，commands=1，ua 空。它们是 native host 进程
   *  启动了但对应浏览器没 connectNative 成功留下的空壳。占着 primary、
   *  污染 requestAll 结果，还让 connId 列表变乱。
   *
   *  判据：hello 已到、capabilitiesFrom 不是 'extension'、且声明命令数 <= 1、
   *  且已过去 graceMs 还没收到真清单 → 认定为孤儿，主动 close。
   */
  reapOrphanSockets(graceMs = 90000) {
    /* 为什么 graceMs 从 15s 放宽到 90s：
     *
     * 原判定「15 秒内没收到扩展的真实命令清单 = 孤儿」，会误杀正常连接：
     *   ① MV3 的 Service Worker 空闲约 30 秒就被回收
     *   ② 回收期间扩展收不到 need-capabilities，也不会回
     *   ③ native host 的 WS 还连着桥，但 15 秒一到就被 close
     *   ④ native host 退出 → 扩展醒来 connectNative → 循环重来
     *
     * 实测症状：浏览器 30 个进程正常，桥 listening，但 connections 永远 0，
     * native host 进程数 0 —— 它不是没启动，是启动后 15 秒被杀了。
     *
     * 新判据（任一成立就不杀）：
     *   · brand 是 NativeHost 且 ppid 有效（有浏览器父进程，是正常拉起）
     *   · 已经有任何能力清单（哪怕是占位的 ['*']）
     *   · 连接还不到 graceMs
     * 只有「完全没有 hello」或「异常断开」才清。
     */
    const now = Date.now()
    const killed = []
    for (const sock of [...this.sockets]) {
      if (sock.readyState !== 1) { this.sockets.delete(sock); continue }

      // ① 连上了但一直没 hello —— 放宽到 graceMs 才清
      if (!sock.dshHelloAt) {
        if (sock.dshOpenedAt && now - sock.dshOpenedAt > graceMs) {
          try { sock.close(1000, 'no-hello') } catch { /* ignore */ }
          this.sockets.delete(sock)
          killed.push({ connId: null, reason: 'no-hello' })
        }
        continue
      }

      // ② native host 且父进程有效 → 是浏览器正常拉起的，绝不杀
      const isNativeFromBrowser = sock.dshBrand === 'NativeHost'
        && sock.dshPpid && Number(sock.dshPpid) > 0
      if (isNativeFromBrowser) continue

      // ③ 有真实扩展能力清单 → 不是占位
      const capCount = sock.dshCaps ? sock.dshCaps.size : 0
      if (sock.dshCapabilitiesFrom === 'extension') continue
      if (capCount > 1) continue

      // ④ 剩下的（无 brand、无 capabilities、超时）才算孤儿
      if (sock.dshOpenedAt && now - sock.dshOpenedAt > graceMs) {
        try { sock.close(1000, 'orphan-native-host') } catch { /* ignore */ }
        this.sockets.delete(sock)
        if (this.primary === sock) this.primary = null
        killed.push({ connId: sock.dshConnId || null, reason: 'placeholder-caps' })
      }
    }
    return killed
  }

  onConnection(sock, req) {
    // 有真实连接进来，说明桥在正常工作 —— 之前的 listen 失败/超时是历史，
    // 留着只会让排查的人误以为现在还坏着。
    this.lastError = null
    sock.dshHelloAt = 0
    sock.dshBuf = ''
    sock.dshOpenedAt = Date.now()
    sock.dshCapabilitiesFrom = null
    // ── 从 WebSocket URL 的 query 直接读身份 ──
    // 扩展连上来时 URL 形如 ws://127.0.0.1:39401/?brand=Chrome&ver=1.4.6
    // 这样在 upgrade 那一刻就知道是谁，不用等 hello，也就没有路由空窗。
    try {
      const u = new URL(req && req.url ? req.url : '/', 'http://127.0.0.1')
      const brand = u.searchParams.get('brand')
      const ver = u.searchParams.get('ver')
      const pid = u.searchParams.get('pid')
      if (brand) sock.dshBrand = String(brand)
      const ppidQ = u.searchParams.get('ppid')
      if (ppidQ && Number(ppidQ) > 0) sock.dshPpid = Number(ppidQ)
      if (ver) sock.dshVersion = String(ver)
      if (pid) sock.dshPid = Number(pid) || null

      // ── 原生宿主必须带对握手令牌 ──
      // 无 Origin 虽然挡住了网页，但挡不住"本机任意进程自称 NativeHost"。
      // 令牌从桥写出的临时文件里读，抬高门槛。
      // 传空串的情况放行：旧宿主 / 文件读不到，不能让功能因此坏掉。
      if (String(brand || '').toLowerCase() === 'nativehost') {
        const given = String(u.searchParams.get('token') || '')
        if (given && this.nativeToken && given !== this.nativeToken) {
          sock.dshBrand = 'Rejected'
          this.lastError = 'NativeHost 令牌不匹配，已拒绝'
          try { sock.close(1008, 'bad native token') } catch { /* ignore */ }
          return
        }
      }

      // ── connId 必须能区分"同一品牌的多个实例" ──
      // 浏览器扩展用窗口指纹（windows=1-2-3）；
      // native host 没有窗口，两个 Chrome profile 各拉起一个进程，
      // 只用 brand 会得到两个 "NativeHost:w" 互相覆盖。
      // 所以：有 pid 就用 pid，有窗口指纹就用指纹，都没有才退回 "w"。
      if (brand) {
        const wfp = (sock.dshWindows || []).join('-')
        const suffix = wfp || (sock.dshPid ? String(sock.dshPid) : '')
        sock.dshConnId = `${brand}:${suffix || 'w'}`
      }
      sock.dshConnIdFromQuery = true
    } catch { /* ignore */ }
    this.sockets.add(sock)
    // 注意：这里**不**把 sock 设成 primary —— 只有发过 hello 的才是扩展连接，
    // 否则任何本地连接（调试/探测）都会把真正的扩展挤掉。

    sock.on('message', (raw) => this.onData(sock, raw))
    sock.on('close', () => {
      this.sockets.delete(sock)
      // 这条连接死了，它持有的 tab 归属也失效（tabId 会被复用于别的浏览器）
      for (const [tid, owner] of [...this.tabOwner]) {
        if (owner === sock) this.tabOwner.delete(tid)
      }
      if (this.primary === sock) {
        // 优先挑另一个发过 hello 的连接
        this.primary = null
        for (const s of this.sockets) {
          if (s.readyState === 1 && s.dshHelloAt) { this.primary = s; break }
        }
        if (!this.primary) this.hello = null
      }
      // 该连接上的在途请求立刻失败，别让工具干等超时
      for (const [, p] of this.pending) {
        clearTimeout(p.timer)
        const f = fail(E.disconnected, 'extension closed the connection')
        f.deadSock = sock
        p.resolve(f)
      }
      this.pending.clear()
    })
    sock.on('error', () => { /* close 会跟着来 */ })
  }

  onData(sock, raw) {
    sock.dshBuf += typeof raw === 'string' ? raw : raw.toString('utf8')
    let idx
    while ((idx = sock.dshBuf.indexOf('\n')) >= 0) {
      const line = sock.dshBuf.slice(0, idx).trim()
      sock.dshBuf = sock.dshBuf.slice(idx + 1)
      if (!line) continue
      let msg
      try { msg = JSON.parse(line) } catch { continue }
      this.onMessage(sock, msg)
    }
    // 兼容不带换行的单条 JSON
    const tail = sock.dshBuf.trim()
    if (tail.startsWith('{') && tail.endsWith('}')) {
      try {
        const msg = JSON.parse(tail)
        sock.dshBuf = ''
        this.onMessage(sock, msg)
      } catch { /* 半包，等后续 */ }
    }
  }

  onMessage(sock, msg) {
    // ── 登记 tab 归属 ──
    // 任何回包里出现的 tab 对象，都记下"它属于这条连接"。
    // 这样后续带 tabId 的命令可以精确送达，不管同时连了几个浏览器。
    if (msg.id != null && msg.ok) {
      this._claimTabs(sock, msg.result)
    }
    if (msg.type === 'hello') {
      sock.dshHelloAt = Date.now()
      // 扩展在 hello 里声明支持的命令；旧版扩展开不声明 → capabilities 为空集。
      // commands：取并集而不是覆盖 —— native host 先报 ['*'] 占位，
      // 扩展的真实清单后到；两者合并才不会把已声明的丢掉。
      const incoming = Array.isArray(msg.commands) ? msg.commands.map(String) : []
      if (!sock.dshCaps) sock.dshCaps = new Set()
      for (const c of incoming) sock.dshCaps.add(c)
      sock.dshBrand = String(msg.brand || 'Unknown')
      sock.dshUa = String(msg.ua || '')
      sock.dshWindows = Array.isArray(msg.windows) ? msg.windows : null
      if (msg.pid) sock.dshPid = Number(msg.pid) || sock.dshPid
      if (msg.capabilitiesFrom) sock.dshCapabilitiesFrom = String(msg.capabilitiesFrom)
      // ── connId 修正 ──
      // 第一次 hello 可能还没有窗口指纹（onConnection 阶段拿到的是 undefined），
      // 所以 hello 到达后再用"窗口指纹 > pid > 自增"重算一次。
      // 但如果 connId 已经带了窗口指纹或 pid，就保持不变（避免同一条连接反复改名）。
      {
        const brand = sock.dshBrand || 'Unknown'
        const wfp = sock.dshWindows ? sock.dshWindows.join('-') : ''
        const pidPart = sock.dshPid ? String(sock.dshPid) : ''
        const best = wfp || pidPart
        const cur = sock.dshConnId || ''
        // 判断现有 connId 是否只是 "<brand>:w" 这种占位
        const isPlaceholder = cur === `${brand}:w` || cur === ''
        if (isPlaceholder) {
          sock.dshConnId = best ? `${brand}:${best}` : `${brand}:#${++this.connSeq}`
        } else if (best && !cur.includes(best)) {
          sock.dshConnId = `${brand}:${best}`
        }
      }
      this.hello = {
        version: msg.version || 'unknown',
        browser: msg.browser || 'unknown',
        at: sock.dshHelloAt,
        commands: [...sock.dshCaps],
      }
      // ── sticky primary：已有 primary 就不抢 ──
      // 旧逻辑每次 hello 都无条件 this.primary = sock，导致每新开一个浏览器
      // （或扩展重载）就把主连接切走，正在飞的命令落到切换瞬间的连接上 →
      // extension_disconnected。改成只在"没有 primary 或它已死"时才赋值。
      const cur = this.primary
      const curAlive = cur && cur.readyState === 1 && cur.dshHelloAt
      if (!curAlive) {
        this.primary = sock
      }
      sock.send(JSON.stringify({ type: 'hello-ack', version: '1.0.0' }) + '\n')
      this.log.info(`[session-bridge] 扩展已连接：${this.hello.browser} v${this.hello.version}`)
      return
    }
    if (msg.type === 'pong' || msg.type === 'ping') {
      sock.dshHelloAt = sock.dshHelloAt || Date.now()
      if (msg.type === 'ping') { try { sock.send(JSON.stringify({ type: 'pong' }) + '\n') } catch { /* ignore */ } }
      return
    }
    if (msg.id != null && this.pending.has(msg.id)) {
      const p = this.pending.get(msg.id)
      this.pending.delete(msg.id)
      clearTimeout(p.timer)
      if (msg.ok) {
        p.resolve({ ok: true, ...(msg.result && typeof msg.result === 'object' ? msg.result : { value: msg.result }) })
      } else {
        const err = msg.error || {}
        p.resolve(fail(err.code || E.ext, err.message || 'extension reported failure', err.data ? { data: err.data } : undefined))
      }
    }
  }

  /** 发一条命令，等对应 id 的结果。不抛异常。 */
  async request(cmd, params, opts = {}) {
    if (!this.ready) {
      return fail(E.disconnected, `浏览器扩展未连接。请在 chrome://extensions 加载已解压扩展：${EXT_DIR}`)
    }
    const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : DEFAULT_TIMEOUT
    // 连接在途中断开（新浏览器接入 / 扩展重载）时，自动换一个连接重试一次。
    // 不重试的话用户会看到偶发的 extension_disconnected。
    const run = async () => {
      // 显式指定了 connId 就别重试 —— 用户要的就是那条连接，换一条会答非所问。
      const explicit = opts.connId !== undefined && opts.connId !== null
      const first = await this._send(cmd, params, timeoutMs, opts.brand, opts.connId, null)
      if (first && first.ok) return first

      // 什么情况值得换连接重试：
      //  - disconnected：连接断了
      //  - timeout：多了一条 NativeHost 转发路径后，sticky primary 可能指向
      //    "宿主还活着但那头的扩展已断" 的通道，表现就是一路超时。
      const worthRetry = first && (first.error === E.disconnected || first.error === E.timeout)
      if (!worthRetry || explicit) return first

      const dead = first.deadSock || (first.error === E.timeout ? this.primary : null)
      if (this.primary && this.primary.readyState !== 1) this.primary = null
      // 超时的情况把当前 primary 也跳过，否则重试还是撞同一个
      const retry = await this._send(cmd, params, timeoutMs, opts.brand, opts.connId, dead)
      if (retry && retry.ok) {
        this.log.warn(`[session-bridge] ${cmd} 首次失败(${first.error})，已换连接重试成功`)
      }
      return retry
    }
    // ── 按连接分片排队 ──
    const lane = String(
      opts.connId !== undefined && opts.connId !== null ? opts.connId
        : (opts.brand ? `brand:${String(opts.brand).toLowerCase()}` : '__default__')
    )
    const prev = this.queues.get(lane) || Promise.resolve()
    const p = prev.then(run, run)
    // 链尾只保留"完成信号"，不保留结果，避免内存堆积
    const tail = p.then(() => undefined, () => undefined)
    this.queues.set(lane, tail)
    // 链走完就清掉这一片的记录，Map 不会无限增长
    tail.then(() => {
      if (this.queues.get(lane) === tail) this.queues.delete(lane)
    })
    return p
  }

  /** 挑一个声明支持该命令的连接。多实例混连（旧版扩展残留在别的浏览器/profile）
   *  时，绝不要把 group.* 发给只支持 tabs.list 的旧实例 —— 那会静默失败。
   *  都没有声明过 capabilities（老扩展）才退回 primary。 */
  /** 稳定地挑一个连接。
   *
   * 关键：多个扩展同时连着时（两个 Chrome profile / 两个窗口），
   * 绝不能在它们之间来回跳 —— 那会导致「这次命令发给 A、下次发给 B」，
   * 表现为分组/标签页状态来回横跳（用户看到的"滞后"）。
   *
   * 策略：
   *  1. 显式指定 brand → 只在该品牌里挑
   *  2. 显式指定 connId → 精确命中
   *  3. 否则用 sticky primary：一旦选定就固定，只有它断了才换
   *  4. 所有候选都必须声明支持该命令
   */
  /**
   * 把命令发给原生宿主（不是扩展）。
   *
   * 有些事只有宿主能做：改快捷方式需要 WScript.Shell COM，
   * 扩展的 service worker 没这个能力，只有 Node 能调 PowerShell。
   *
   * 不走 _send —— 它的 socketFor 会优先选真实浏览器，而我们要的恰恰是宿主。
   */
  requestHost(cmd, params, timeoutMs = 70000) {
    const hosts = [...this.sockets].filter(
      (s) => s.readyState === 1 && String(s.dshBrand || '') === 'NativeHost'
    )
    if (hosts.length === 0) {
      return Promise.resolve(fail('native_host_missing',
        '没有原生宿主连接。这个功能需要 native messaging 宿主（install 脚本会装）。'
        + '装上后重启浏览器即可。'))
    }
    const sock = hosts[0]
    const id = ++this.seq
    return new Promise((resolveP) => {
      // 和 _send 保持完全一致的 pending 结构与消息格式，
      // 这样 onData 的响应处理不需要区分来源。
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) {
          resolveP(fail(E.timeout, `宿主命令 ${cmd} 超过 ${timeoutMs}ms 没响应`))
        }
      }, timeoutMs + 500)
      this.pending.set(id, { resolve: resolveP, timer, sock, cmd })
      try {
        sock.send(JSON.stringify({ id, cmd, params: params || {}, timeoutMs }) + '\n')
      } catch (e) {
        this.pending.delete(id)
        clearTimeout(timer)
        resolveP(fail(E.disconnected, `发送给宿主失败：${(e && e.message) || e}`))
      }
    })
  }

  socketFor(cmd, brand, connId, skip) {
    const all = [...this.sockets].filter((s) => s.readyState === 1 && s.dshHelloAt && s !== skip)
    // 优先真实浏览器；中继通道（NativeHost）只做兜底 ——
    // 只有当没有任何真实浏览器能处理这条命令时才用它。
    const real = all.filter((s) => !this._isRelay(s))
    const live = real.length > 0 ? real : all
    if (live.length === 0) return null

    const capable = live.filter((s) => {
      if (!s.dshCaps || s.dshCaps.size === 0) return true   // 老扩展没有 capabilities，别一棍子打死
      return s.dshCaps.has(cmd)
    })
    if (capable.length === 0) return null

    // 1) 指定连接 id
    if (connId !== undefined && connId !== null) {
      const want = String(connId)
      const hit = capable.find((s) => s.dshConnId === want)
      if (hit) return hit
      // 精确没中，允许按前缀匹配（pid 变了的旧 connId、或多窗口追加后缀时有用）。
      // 只有唯一命中才认，避免歧义。
      const prefix = capable.filter((s) => String(s.dshConnId || '').startsWith(want))
      if (prefix.length === 1) return prefix[0]
      // 记下失败原因，让 _send 报准确的错，而不是"不支持命令"
      this._lastRouteMiss = {
        connId: want,
        reason: hit ? 'ok' : (prefix.length > 1 ? 'ambiguous' : 'unknown_conn'),
        known: capable.map((s) => s.dshConnId),
        candidates: prefix.length,
      }
      return null
    }

    // 2) 指定品牌（兼容 qq / qqbrowser / chrome 等写法）
    if (brand) {
      const raw = String(brand).toLowerCase()
      const want = raw === 'qq' ? 'qqbrowser' : raw
      const same = capable.filter((s) => String(s.dshBrand || '').toLowerCase() === want)
      if (same.length === 0) return null
      // sticky：如果当前 primary 就在同品牌里且还没断，继续用它
      if (this.primary && same.includes(this.primary)) return this.primary
      this.primary = same[0]
      return this.primary
    }

    // 3) 没指定：sticky primary
    if (this.primary && this.primary.readyState === 1 && capable.includes(this.primary)) {
      return this.primary
    }
    this.primary = capable[0]
    return this.primary
  }

  _send(cmd, params, timeoutMs, brand, connId, skipSock) {
    // ── 优先按 tabId 归属路由 ──
    // 只要命令带 tabId 且我们知道它属于哪个连接，就直接发给那个连接。
    // 这样即使同时连着 Chrome / QQ浏览器 / Edge / 任何新浏览器，
    // 也不会把命令发错——不需要用户指定品牌，也不需要关掉其他扩展。
    let sock = null
    // 被标记跳过的连接（上一轮刚断的那个）不再选
    const tid = params && (params.tabId !== undefined ? params.tabId : (Array.isArray(params.tabIds) ? params.tabIds[0] : undefined))
    /* tabId 归属 > brand：一个 tabId 唯一属于一个连接，是最精确的路由。
     * 2026-12-11 修：原来这里带 !brand 条件，导致 browser:'qqbrowser' 一传，
     * 明明给了 tabId 却跳过归属路由，硬走 brand → 该 brand 的连接恰好不支持
     * tab.navigate（旧命令集），relay 又被 real 过滤 → 报「无可用目标」。
     * 现在：只要 tabId 归属的连接支持该命令，就走它；brand/connId 显式指定时才优先。
     */
    if (tid !== undefined && tid !== null && connId === undefined) {
      const owner = this.tabOwner.get(Number(tid))
      if (owner && owner !== skipSock && owner.readyState === 1 && owner.dshHelloAt) {
        const supports = !owner.dshCaps || owner.dshCaps.size === 0 || owner.dshCaps.has(cmd)
        // 显式 brand 时：仅当 owner 的品牌匹配才用；owner 不支持该命令则交给 socketFor 兜底
        if (supports) {
          const brandOk = !brand || String(owner.dshBrand || '').toLowerCase()
            === String(brand).toLowerCase().replace(/^qq$/, 'qqbrowser')
          if (brandOk) sock = owner
        }
      }
    }
    if (!sock) sock = this.socketFor(cmd, brand, connId, skipSock)
    if (!sock) {
      const live = [...this.sockets].filter((s) => s.readyState === 1 && s.dshHelloAt)
      const miss = this._lastRouteMiss
      this._lastRouteMiss = null

      if (live.length === 0) return Promise.resolve(fail(E.disconnected, '浏览器扩展已断开'))

      // ── 区分三种失败，别一律说"不支持命令" ──
      if (connId !== undefined && connId !== null && miss && miss.reason === 'unknown_conn') {
        const known = (miss.known || []).join(', ') || '(无)'
        return Promise.resolve(fail(E.badArgs,
          `找不到 connId=${connId} 的连接。现有连接: ${known}。` +
          '（connId 里的 pid 会随 native host 重启变化，改用 brand 或先调 browser_status 看当前列表）'))
      }
      if (connId !== undefined && connId !== null && miss && miss.reason === 'ambiguous') {
        return Promise.resolve(fail(E.badArgs,
          `connId=${connId} 命中 ${miss.candidates} 条连接，无法唯一确定。请给完整 connId。现有: ${(miss.known || []).join(', ')}`))
      }

      // 有连接但没一个支持这条命令 → 明确告知，而不是超时
      const vers = live.map((s) => `${s.dshConnId || s.dshBrand || '?'}(${s.dshCaps ? s.dshCaps.size : 0})`).join(',')
      const anyHas = live.some((s) => s.dshCaps && s.dshCaps.has(cmd))
      if (anyHas) {
        // 有连接声明支持，但 unavailable（可能在别的 brand 下被过滤掉了）
        return Promise.resolve(fail(E.disconnected,
          `命令 ${cmd} 有连接支持，但当前路由条件（brand=${brand || 'any'}）下没有可用目标。连接: [${vers}]`))
      }
      return Promise.resolve(fail(E.ext,
        `当前所有连接都不支持命令 ${cmd}：扩展可能还是旧版，去 chrome://extensions 刷新。连接数=${live.length} [${vers}]`))
    }
    const id = ++this.seq
    return new Promise((resolveP) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) {
          resolveP(fail(E.timeout, `命令 ${cmd} 超过 ${timeoutMs}ms 没有响应`))
        }
      }, timeoutMs + 500)
      this.pending.set(id, { resolve: resolveP, timer, sock, cmd })
      try {
        sock.send(JSON.stringify({ id, cmd, params: params || {}, timeoutMs }) + '\n')
      } catch (e) {
        this.pending.delete(id)
        clearTimeout(timer)
        resolveP(fail(E.disconnected, String((e && e.message) || e)))
      }
    })
  }
}

/* ── 工具定义 ───────────────────────────────────────────────────────── */

const OUT_OBJECT = { type: 'object', additionalProperties: true }

const WHEN = '什么时候用：需要**操作网页**（点击、填表、登录后翻页、抓需要登录态的内容），或要复用用户浏览器里已登录的会话时用它。只读取一个公开网页的文本内容用 web_fetch 更省。'

/** 自动归组：DSH 碰过的标签页会顺手收进「大肥鱼」分组。
 *  归组只是顺带的整理动作，任何异常都吞掉，绝不让它影响主操作的结果。 */
const GROUP_TITLE = '大肥鱼'
const GROUP_COLOR = 'cyan'
const groupTouched = new Set()   // 同一 tab 只归一次，省消息往返

/* ── 自动分组 ──────────────────────────────────────────────────
 *
 * DSH 操作过的标签页收进「大肥鱼」分组，方便用户一眼看出哪些被接管了。
 *
 * 关于焦点：实测证明 chrome.tabs.group() 不会激活标签、不会抢焦点
 *   （操作前 active=[X] → 归组后 active=[X]，完全不变）。
 * 所以分组功能保留。
 *
 * 焦点问题的真正来源是别处（见 resolveTab 的 sticky 逻辑）。
 * 可用 DSH_AUTO_GROUP=0 关掉自动分组。
 */
let autoGroupEnabled = !(typeof process !== 'undefined'
  && process.env
  && process.env.DSH_AUTO_GROUP === '0')

let lastGroupError = null

async function autoGroup(bridge, tabId) {
  if (!autoGroupEnabled) return null
  if (tabId === undefined || tabId === null) return null
  if (groupTouched.has(tabId)) return null
  try {
    const r = await bridge.request('group.ensure', {
      tabId, title: GROUP_TITLE, color: GROUP_COLOR,
    }, { timeoutMs: 8000 })
    if (r && r.ok) { groupTouched.add(tabId); lastGroupError = null; return r }
    lastGroupError = (r && (r.message || r.error)) || 'unknown'
  } catch (e) {
    lastGroupError = String((e && e.message) || e)
  }
  // 归组失败不打断主流程，但把原因留在 bridge 上，让 browser_status 能看到
  bridge.lastGroupError = lastGroupError
  return null
}

/* ── 快照绑定：防止在已导航的页面上用旧 ref 点错位置 ────────────────
 *
 * ref（如 e12）是页面级的，跨页面没有意义。如果：
 *   ① 在 A 页取了快照（e1 = 保存按钮）
 *   ② 页面导航到 B（或者 tabId 传错落到别的页）
 *   ③ 点击 e1
 * 而 B 页恰好也有 e1，就会在完全无关的位置点下去 —— 不报错，静默误操作。
 *
 * 所以记下每个 tabId 最后一次快照的 url，操作前比对。
 */
const snapshots = new Map()   // tabId -> { url, at }

function rememberSnapshot(tabId, url) {
  if (typeof tabId !== 'number') return
  snapshots.set(tabId, { url: String(url || ''), at: Date.now() })
}

/** 校验 ref 是否还能用在这个 tabId 上。返回 null 表示通过，否则返回错误对象。 */
function checkSnapshotFresh(tabId, bridge) {
  if (typeof tabId !== 'number') return null
  const snap = snapshots.get(tabId)
  if (!snap) return null   // 没取过快照 → 不拦（坐标模式等场景不需要）
  // 超过 10 分钟的旧快照一律要求重取
  if (Date.now() - snap.at > 10 * 60 * 1000) {
    snapshots.delete(tabId)
    return fail(E.badArgs,
      `tabId=${tabId} 的快照已超过 10 分钟，ref 可能已失效。请重新调 browser_snapshot。`)
  }
  return null
}

/** 异步版：拉当前 url 与快照时比对。 */
async function verifySnapshotUrl(tabId, bridge) {
  if (typeof tabId !== 'number') return null
  const snap = snapshots.get(tabId)
  if (!snap || !snap.url) return null
  try {
    const r = await bridge.request('tab.info', { tabId }, { timeoutMs: 8000 })
    if (!r || !r.ok) return null   // 拿不到就放行，不阻塞主流程
    const now = String(r.url || '')
    if (now && snap.url && now !== snap.url) {
      return fail(E.badArgs,
        `ref 已失效：快照时页面是 ${snap.url.slice(0, 80)}，`
        + `现在是 ${now.slice(0, 80)}。请重新调 browser_snapshot 取新 ref。`)
    }
  } catch { /* ignore */ }
  return null
}

/* ── 运行时桥代理 ──────────────────────────────────────────────────
 *
 * 工具注册时，cordis 会把第二参数 `bridge` 固定成那一刻的实例。
 * 热重载会 new 一个新的 Bridge，但已注册工具的闭包里仍是旧的 ——
 * 于是 browser_status 永远读到"已停止的旧实例"，显示 extensions: 0，
 * 而扩展其实好端端连着新实例。
 *
 * 解法：注册时不给真实例，给一个代理。每次访问都从 globalThis 取当前的那个。
 * 这样无论重载多少次，工具永远打在活着的桥身上。
 */
function liveBridge(fallback) {
  const get = () => {
    const cur = globalThis.__dshBrowserBridge
    return (cur && typeof cur.status === 'function') ? cur : fallback
  }
  // 只代理 Bridge 上真正会被工具用到的方法/字段
  return new Proxy({}, {
    get(_t, prop) {
      const target = get()
      const v = target[prop]
      return typeof v === 'function' ? v.bind(target) : v
    },
    set(_t, prop, value) {
      get()[prop] = value
      return true
    },
    has(_t, prop) { return prop in get() },
  })
}

/** 本次 apply 注册过的工具 disposer（重载前逐个调用，避免工具重复/残留）。 */
const registeredToolDisposers = []

/** 注销本代注册的所有工具。browser_reload 会先调它。 */
function disposeRegisteredTools() {
  while (registeredToolDisposers.length > 0) {
    const d = registeredToolDisposers.pop()
    try { if (typeof d === 'function') d() } catch { /* ignore */ }
  }
}

const TOOL_SPECS = [
  {
    name: 'browser_status',
    description: `查询浏览器操控桥的状态：WS 端口、已连接的扩展数、扩展版本、是否可用、扩展目录绝对路径。扩展没连上、或浏览器类工具报 extension_disconnected 时，先调这个确认。${WHEN}`,
    parameters: { type: 'object', properties: {}, required: [], additionalProperties: false },
    async run(_args, bridge) {
      const st = bridge.status()   // status() 里已含 codeFresh
      st.canSelfReload = typeof globalThis.__dshBrowserBridgeRestart === 'function'
      return st
    },
  },
  {
    name: 'browser_reload',
    description: `热重载浏览器插件本身（不重启 DSH）。改过 index.js 后调用它就能让改动生效。返回 ok=false 说明当前 cordis 版本不支持 fiber.restart，只能重启 DSH。${WHEN}`,
    parameters: { type: 'object', properties: {}, required: [], additionalProperties: false },
    async run(_args, bridge) {
      const before = bridge.status()
      const fresh = bridge.codeFresh ? bridge.codeFresh() : null

      // ── 真正的热重载 ──
      // 入口（index.js）用 import(`./impl.js?t=<mtime>`) 加载实现，
      // 所以只要换一个 query 就是全新模块 —— TOOL_SPECS 会重新求值，
      // 新加的工具能立刻出现，不需要重启 DSH。
      const reloadImpl = globalThis.__dshBrowserBridgeReloadImpl
      if (typeof reloadImpl !== 'function') {
        return {
          ok: false,
          error: '入口没有暴露重载能力（index.js 可能是旧版）。需要重启 DSH 一次。',
          codeFresh: fresh,
        }
      }

      // 先注销本代工具，避免新实现注册时名字冲突／残留旧定义
      let disposed = 0
      try { disposed = registeredToolDisposers.length } catch { /* ignore */ }
      disposeRegisteredTools()

      let r
      try {
        r = await reloadImpl()
      } catch (e) {
        return {
          ok: false,
          error: String((e && e.message) || e),
          stack: String((e && e.stack) || '').split('\n').slice(0, 6).join(' | '),
          codeFresh: fresh,
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 300))

      const after = globalThis.__dshBrowserBridge ? globalThis.__dshBrowserBridge.status() : null
      return {
        ...r,
        disposedTools: disposed,
        connectionsBefore: before.extensions,
        connectionsAfter: after ? after.extensions : null,
        note: '实现已重新加载（impl.js 用 mtime 破缓存）。新工具应当已可用。',
      }
    },
  },

  {
    name: 'browser_windows',
    description: `列出所有浏览器（Chrome / QQ浏览器 / Edge …）的窗口：窗口 id、品牌、标签数、当前标题、是否前台。多个浏览器同时连着、或一个浏览器开了多个窗口时，先用它看清楚目标，再把 windowId 传给 browser_tabs。${WHEN}`,
    parameters: { type: 'object', properties: {}, required: [], additionalProperties: false },
    async run(_args, bridge) {
      const agg = await bridge.requestAll('windows.list', {}, 8000)
      if (!agg.ok) return agg
      // 去重：WS 和 NativeHost 通道可能各报一遍同一窗口
      const seen = new Set()
      const windows = []
      for (const r of agg.results) {
        if (r.brand === 'NativeHost') continue   // NativeHost 是转发通道，窗口信息以扩展直连为准
        const brand = r.brand || 'Unknown'
        for (const w of (r.windows || [])) {
          const key = String(w.windowId)
          if (seen.has(key)) continue
          seen.add(key)
          windows.push({ ...w, browser: w.brand || brand })
        }
      }
      return {
        ok: true,
        count: windows.length,
        browsers: [...new Set(windows.map((w) => w.browser))],
        windows,
        hint: '同一 browser 出现在多个 windowId = 该浏览器开了多个窗口。把 windowId 传给 browser_tabs 只看那个窗口。',
      }
    },
  },

  {
    name: 'browser_tabs',
    description: `列出用户当前打开的浏览器标签页（id / title / url / active / 所属窗口），用来挑目标标签页。后续 browser_snapshot / browser_click / browser_type 都可以用这里返回的 tabId；不传 tabId 时操作当前活动标签页。${WHEN}`,
    parameters: {
      type: 'object',
      properties: {
        includeChrome: { type: 'boolean', description: '是否包含 chrome:// 等内部页（默认 true，仅列不操作）' },
        windowId: { type: 'number', description: '只看这个窗口的标签（从 browser_windows 拿）。省略=看全部' },
      },
      required: [],
      additionalProperties: false,
    },
    async run(args, bridge) {
      // 合并**所有**已连浏览器的标签：用户开了 Chrome + QQ浏览器，
      // 就该一次看到全部，而不是随机某一个。每条带 browser 标签便于区分。
      const agg = await bridge.requestAll('tabs.list', { includeChrome: args.includeChrome !== false }, 8000)
      if (!agg.ok) return agg
      const tabs = []
      for (const r of agg.results) {
        const brand = (r.brand || 'Unknown')
        for (const t of (Array.isArray(r.tabs) ? r.tabs : [])) {
          tabs.push({ ...t, browser: brand })
        }
      }
      // 同一 tab 多连接重复上报时去重（按 tabId）
      const seen = new Set()
      let uniq = tabs.filter((t) => {
        if (seen.has(t.id)) return false
        seen.add(t.id)
        return true
      })
      if (typeof args.windowId === 'number') {
        uniq = uniq.filter((t) => t.windowId === args.windowId)
      }
      return {
        ok: true,
        count: uniq.length,
        browsers: agg.results.map((r) => r.brand || 'Unknown'),
        activeTabId: (uniq.find((t) => t.active) || {}).id ?? null,
        tabs: uniq,
        hint: '每条带 browser 字段标明来自哪个浏览器。把 tabId 传给其他工具即可精确操作该页，路由会自动找对浏览器。',
      }
    },
  },
  {
    name: 'browser_snapshot',
    description: `取某个标签页的**可交互元素快照**：每个元素拿到一个短 ref（如 e12）以及 role / name / value / bounds，可在 browser_click / browser_type 里直接用 ref 指定目标，不用算坐标。传 text=true 只取页面可视文本（省 token，适合"读内容"）。
跨域 iframe：先 browser_frames 拿 frameId，传进来即可在该 frame 内取 ref（不用坐标）。${WHEN}`,
    parameters: {
      type: 'object',
      properties: {
        tabId: { type: 'number', description: '标签页 id，来自 browser_tabs；省略则用当前活动标签页' },
        text: { type: 'boolean', description: 'true 时主要返回页面可视文本（仍附带元素清单的前若干条）' },
        maxElements: { type: 'number', description: '元素上限，默认 120，最大 400' },
        selector: { type: 'string', description: '只看某个容器内的元素，CSS 选择器，如 "#login-form"' },
        frameId: { type: 'string', description: '在指定 frame 里拍快照（含跨域 iframe）。frameId 来自 browser_frames；不传则为主文档' },
      },
      required: ['tabId'],
      additionalProperties: false,
    },
    async run(args, bridge) {
      const r = await bridge.request('tab.snapshot', {
        tabId: args.tabId,
        text: args.text === true,
        maxElements: clampInt(args.maxElements, 120, 1, 400),
        selector: args.selector,
        frameId: args.frameId,
      }, { timeoutMs: 45000 })
      if (r && r.ok) {
        // 记下这次快照对应哪个页面 —— 后续用 ref 操作前要校验
        rememberSnapshot(r.tabId, r.url)
        await autoGroup(bridge, r.tabId)
      }
      return r
    },
  },
  {
    name: 'browser_network_stop',
    description: `**停止网络捕获并清空数据**。${WHEN}`,
    parameters: {
      type: 'object',
      properties: {
        tabId: { type: 'number', description: '标签页 id' },
        agentWindow: { type: 'boolean', description: '只在任务窗口里找' },
      },
      required: ['tabId'],
      additionalProperties: false,
    },
    async run(args, bridge) {
      const r = await bridge.request('network.stop', {
        tabId: args.tabId,
        agentWindow: args.agentWindow === true,
      }, { timeoutMs: 20000 })
      return r
    },
  },
  {
    name: 'browser_network_detail',
    description: `**读某个捕获请求的详情**（含响应体）。

用 \`browser_network_list\` 拿到的 requestId 查。

返回：请求/响应头（已脱敏）、POST body（已脱敏）、响应结构。

注意：响应体只保留结构预览，超大响应会截断。${WHEN}`,
    parameters: {
      type: 'object',
      properties: {
        tabId: { type: 'number', description: '标签页 id' },
        requestId: { type: 'string', description: '从 network_list 拿到的 requestId' },
        agentWindow: { type: 'boolean', description: '只在任务窗口里找' },
      },
      required: ['tabId', 'requestId'],
      additionalProperties: false,
    },
    async run(args, bridge) {
      const r = await bridge.request('network.detail', {
        tabId: args.tabId,
        requestId: args.requestId,
        agentWindow: args.agentWindow === true,
      }, { timeoutMs: 20000 })
      return r
    },
  },
  {
    name: 'browser_network_list',
    description: `**列出已捕获的网络请求**（按时间倒序）。

返回每个请求的：requestId / method / url / status / mimeType / size / hasBody。

**敏感头已自动脱敏**：Authorization、Cookie、Token、Secret、Session 等
一律替换成 \`<redacted>\`，凭据样式的值（Bearer xxx / JWT / 长 hex）也替换。${WHEN}`,
    parameters: {
      type: 'object',
      properties: {
        tabId: { type: 'number', description: '标签页 id' },
        urlFilter: { type: 'string', description: '只列 URL 含这段文字的' },
        limit: { type: 'number', description: '最多几条，默认 50，上限 300' },
        agentWindow: { type: 'boolean', description: '只在任务窗口里找' },
      },
      required: ['tabId'],
      additionalProperties: false,
    },
    async run(args, bridge) {
      const r = await bridge.request('network.list', {
        tabId: args.tabId,
        urlFilter: args.urlFilter,
        limit: clampInt(args.limit, 50, 1, 300),
        agentWindow: args.agentWindow === true,
      }, { timeoutMs: 20000 })
      return r
    },
  },
  {
    name: 'browser_network_start',
    description: `**开始捕获页面的网络请求**（XHR / fetch）。

用途：读页面自己发的接口，不用从 DOM 里刮数据。

启动后用 \`browser_network_list\` 读结果，用 \`browser_network_detail\` 看响应体。
捕获窗口最长 5 分钟，MV3 SW 回收会丢失数据。

只收 XHR/Fetch 和 URL 含 .json/.do/.action/.api 的请求，静态资源自动跳过。${WHEN}`,
    parameters: {
      type: 'object',
      properties: {
        tabId: { type: 'number', description: '标签页 id' },
        urlFilter: { type: 'string', description: '只捕获 URL 含这段文字的请求' },
        agentWindow: { type: 'boolean', description: '只在任务窗口里找' },
      },
      required: ['tabId'],
      additionalProperties: false,
    },
    async run(args, bridge) {
      const r = await bridge.request('network.start', {
        tabId: args.tabId,
        urlFilter: args.urlFilter,
        agentWindow: args.agentWindow === true,
      }, { timeoutMs: 25000 })
      if (r && r.ok) await autoGroup(bridge, r.tabId ?? args.tabId)
      return r
    },
  },
  {
    name: 'browser_dialogs',
    description: `**列出 / 批量关闭页面上的弹窗与遮罩**。

昨天在 DSM 上要关 5 个层叠弹窗（防火墙通知、文件系统扫描、上传任务、套件中心条款…），
每次都得截图→找坐标→点→再截图确认，十几轮才关完。这个命令一次搞定。

**list（默认）**：列出所有可见弹窗
- 标题文本、类名、id、位置、z-index
- 每个弹窗里的按钮及其坐标
- 自动去重（外层 wrap 与内层 dialog 只留内层）

**close**：批量关闭
- \`keep\`：保留标题匹配这段文字的（不关）
- \`only\`：只关标题匹配这段文字的
- 关闭顺序：ExtJS destroy → 点「取消/关闭/忽略」→ DOM 移除兜底

例子：
\`\`\`js
// 看看有什么挡着
browser_dialogs({ action: 'list' })

// 全关掉
browser_dialogs({ action: 'close' })

// 只关防火墙那个，其它留着
browser_dialogs({ action: 'close', only: '防火墙' })
\`\`\`${WHEN}`,
    parameters: {
      type: 'object',
      properties: {
        tabId: { type: 'number', description: '标签页 id' },
        action: {
          type: 'string',
          enum: ['list', 'close'],
          description: 'list=只看（默认），close=批量关闭',
        },
        keep: { type: 'string', description: 'close 时保留标题含这段文字的弹窗' },
        only: { type: 'string', description: 'close 时只关标题含这段文字的弹窗' },
        agentWindow: { type: 'boolean', description: '只在任务窗口里找' },
      },
      required: ['tabId'],
      additionalProperties: false,
    },
    async run(args, bridge) {
      const r = await bridge.request('tab.dialogs', {
        tabId: args.tabId,
        action: args.action || 'list',
        keep: args.keep,
        only: args.only,
        agentWindow: args.agentWindow === true,
      }, { timeoutMs: 25000 })
      return r
    },
  },
  {
    name: 'browser_wait_for',
    description: `**等页面到达某个状态**（四种模式，用 MutationObserver 不轮询）。

强烈建议在每次点击/导航后用它代替固定 sleep —— 快得多也稳得多。

**模式**
- \`stable\`（默认）：等 DOM 连续 \`quietMs\` 不再变化
- \`selector\`：等选择器出现（配 \`state: "gone"\` 等它消失）
- \`text\`：等文字出现（配 \`state: "gone"\` 等它消失）
- \`url\`：等 URL 包含某段字符串

**返回值**
\`{ reason, elapsedMs }\`，reason ∈ \`found|gone|quiet|capped|timeout\`。
超时会告诉你在等什么，不是只报"超时"。

例子：
\`\`\`js
// 点完查询，等表格重新渲染
browser_click({ text: '查询' })
browser_wait_for({ mode: 'stable', quietMs: 500 })

// 等加载遮罩消失
browser_wait_for({ selector: '.loading-mask', state: 'gone' })

// 等页面出现"共 123 条"
browser_wait_for({ mode: 'text', text: '共 ' })
\`\`\`${WHEN}`,
    parameters: {
      type: 'object',
      properties: {
        tabId: { type: 'number', description: '标签页 id' },
        mode: {
          type: 'string',
          enum: ['stable', 'selector', 'text', 'url'],
          description: '等待模式，默认 stable',
        },
        selector: { type: 'string', description: 'mode=selector 时的选择器' },
        text: { type: 'string', description: 'mode=text 时要等的文字' },
        urlContains: { type: 'string', description: 'mode=url 时要匹配的 URL 片段' },
        state: {
          type: 'string',
          enum: ['present', 'gone'],
          description: 'selector/text 模式：等出现还是等消失，默认 present',
        },
        quietMs: { type: 'number', description: 'stable 模式的静默时长，默认 400ms' },
        timeoutMs: { type: 'number', description: '最长等多久，默认 8000ms，上限 120000' },
        agentWindow: { type: 'boolean', description: '只在任务窗口里找' },
      },
      required: ['tabId'],
      additionalProperties: false,
    },
    async run(args, bridge) {
      const r = await bridge.request('wait.for', {
        tabId: args.tabId,
        mode: args.mode || 'stable',
        selector: args.selector,
        text: args.text,
        urlContains: args.urlContains,
        state: args.state || 'present',
        quietMs: clampInt(args.quietMs, 400, 50, 5000),
        timeoutMs: clampInt(args.timeoutMs, 8000, 100, 120000),
        agentWindow: args.agentWindow === true,
      }, { timeoutMs: 130000 })
      return r
    },
  },
  {
    name: 'browser_stealth',
    description: `**给当前页面打反检测补丁**。

补 6 项（借鉴 OpenCLI stealth）：
- \`navigator.webdriver\` → false（真实 Chrome 返回 false 而非 undefined）
- \`window.chrome\` 补全（headless 缺失，有 runtime/loadTimes/csi）
- \`navigator.plugins\` 补全（空列表在真实浏览器几乎不存在）
- \`navigator.languages\` 补全（默认 zh-CN/zh/en）
- \`Permissions.query\` 归一化（headless 查 notifications 会抛异常）
- 清理 \`__playwright\` / \`__puppeteer\` / \`cdc_\` 前缀痕迹

**注意**：页面已加载完时，补丁只影响后续脚本执行。
要在导航前生效，先开 stealth 再导航。${WHEN}`,
    parameters: {
      type: 'object',
      properties: {
        tabId: { type: 'number', description: '标签页 id' },
        agentWindow: { type: 'boolean', description: '只在任务窗口里找' },
      },
      required: ['tabId'],
      additionalProperties: false,
    },
    async run(args, bridge) {
      const r = await bridge.request('stealth.apply', {
        tabId: args.tabId,
        agentWindow: args.agentWindow === true,
      }, { timeoutMs: 20000 })
      if (r && r.ok) await autoGroup(bridge, r.tabId ?? args.tabId)
      return r
    },
  },
  {
    name: 'browser_compound',
    description: `**展开复杂表单控件的信息**（下拉有哪些选项、日期用什么格式、文件收什么类型）。

snapshot 只能给出 \`{ role: 'combobox', name: 'rc_select_83' }\`，
AI 不知道这是"类目"还是"下架原因"，也不知道有哪些选项。

这个工具补齐：

**原生控件**
- \`input[type=date|time|month|week]\` → 格式 \`YYYY-MM-DD\` + min/max
- \`input[type=file]\` → \`multiple\` + \`accept\` + 已选文件名
- \`select\` → 全部选项 + 当前值 + \`options_total\`

**自绘下拉**（Ant Design / Arco / Element UI / 抖店 ecom-g）
选项在展开时才渲染，静态读不到。传 \`expand: true\` 让我点开再读。

**什么时候用**：遇到 \`role=combobox\` 或日期输入框，信息不够决策时。${WHEN}`,
    parameters: {
      type: 'object',
      properties: {
        tabId: { type: 'number', description: '标签页 id' },
        selector: { type: 'string', description: '目标控件的 CSS 选择器' },
        ref: { type: 'string', description: '或用快照的 ref' },
        expand: { type: 'boolean', description: 'true = 展开自绘下拉再读选项（有副作用）' },
        optionsCap: { type: 'number', description: '最多返回几个选项，默认 50，上限 200' },
        agentWindow: { type: 'boolean', description: '只在任务窗口里找' },
      },
      required: ['tabId'],
      additionalProperties: false,
    },
    async run(args, bridge) {
      const r = await bridge.request('compound.read', {
        tabId: args.tabId,
        selector: args.selector,
        ref: args.ref,
        expand: args.expand === true,
        optionsCap: clampInt(args.optionsCap, 50, 1, 200),
        agentWindow: args.agentWindow === true,
      }, { timeoutMs: 25000 })
      if (r && r.ok) await autoGroup(bridge, r.tabId ?? args.tabId)
      return r
    },
  },
  {
    name: 'browser_listeners_probe',
    description: `**找出「有事件监听器但没有可点特征」的元素**（CDP 兜底）。

针对纯 \`addEventListener\` 的场景：
\`\`\`html
<div id="b9" style="cursor:auto">纯监听器</div>
<script>document.getElementById('b9').addEventListener('click', fn)</script>
\`\`\`
这种元素没有 React/Vue 属性、没有 cursor:pointer、没有 role/tabindex/onclick ——
页面侧所有判据全部失效，只有 CDP 的 \`DOMDebugger.getEventListeners\` 能读。

**什么时候用**：\`browser_snapshot\` 显示某块区域"什么都没有"，
但你肉眼能看到按钮。用 selector 限定范围再跑这个。

**代价**：每个节点一次 CDP 往返（约 1ms），最多扫 maxNodes 个。${WHEN}`,
    parameters: {
      type: 'object',
      properties: {
        tabId: { type: 'number', description: '标签页 id' },
        selector: { type: 'string', description: '限定搜索范围，如 "#form" 或 ".toolbar"；省略则全页' },
        eventFilter: { type: 'string', description: '只要注册了这个事件的，默认 click' },
        maxNodes: { type: 'number', description: '最多扫描多少个节点，默认 300，上限 500' },
        agentWindow: { type: 'boolean', description: '只在任务窗口里找' },
      },
      required: ['tabId'],
      additionalProperties: false,
    },
    async run(args, bridge) {
      const r = await bridge.request('listeners.probe', {
        tabId: args.tabId,
        selector: args.selector,
        eventFilter: args.eventFilter,
        maxNodes: clampInt(args.maxNodes, 300, 10, 500),
        agentWindow: args.agentWindow === true,
      }, { timeoutMs: 40000 })
      if (r && r.ok) await autoGroup(bridge, r.tabId ?? args.tabId)
      return r
    },
  },
  {
    name: 'browser_masks_list',
    description: `**列出页面上所有可能拦截点击的遮罩层**。

借鉴 BrowserSkill 的 \`target_covered\` 处理：它只报告不移除，
恢复建议是 "Inspect or dismiss the covering layer"。这个工具帮你找出该关什么。

判定「可疑遮罩」的条件：
- \`position: fixed\` 或 \`absolute\`
- \`z-index >= 1000\`
- 覆盖面积 > 视口 50%
- \`pointer-events\` 不是 none
- 自身无可见文本（有文本是正常对话框内容）

返回每个遮罩的 selector / 面积占比 / z-index / 祖先链，
并用 \`suspectedStale\` 标记「无文本 + 大面积」的典型残留遮罩。

典型场景：DSM / Vuetify 的 \`v-window-mask\` 在异步操作后忘记移除，
导致整页点不动。用这个工具能立刻定位。${WHEN}`,
    parameters: {
      type: 'object',
      properties: {
        tabId: { type: 'number', description: '标签页 id' },
        agentWindow: { type: 'boolean', description: '只在任务窗口里找' },
      },
      required: ['tabId'],
      additionalProperties: false,
    },
    async run(args, bridge) {
      const r = await bridge.request('masks.list', {
        tabId: args.tabId,
        agentWindow: args.agentWindow === true,
      }, { timeoutMs: 20000 })
      if (r && r.ok) await autoGroup(bridge, r.tabId ?? args.tabId)
      return r
    },
  },
  {
    name: 'browser_masks_unblock',
    description: `**处理拦截点击的遮罩层**（默认预演，不动手）。

代价不对称：解开成功省一次操作，解开错误会破坏正在用的页面。
所以默认 \`dryRun: true\` —— 只报会解哪些，你确认后再真执行。

**只解这两种（最严判据）：**
- \`opacity < 0.05\` 视觉完全透明，不可能承载内容
- \`class\` 含 mask / masking / overlay / scrim / backdrop / veil，
  且不含任何语义子元素（a / button / input / td / tr / li / option / label / form）

**明确排除**（实测误伤过）：
\`div.v-table\` / \`.v-scrollbar\` / \`.v-table-content\` ——
它们 ownText 为空（文本在 td 里）、面积又大，早期用「无文本 + 大面积」
判遮罩时被误解，破坏表格交互。

只改 \`pointer-events\`，不删 DOM、不隐藏元素。
Vue 重渲染会冲掉样式，所以幂等可重试。${WHEN}`,
    parameters: {
      type: 'object',
      properties: {
        tabId: { type: 'number', description: '标签页 id' },
        x: { type: 'number', description: '视口坐标 X（restore 模式下可省略）' },
        y: { type: 'number', description: '视口坐标 Y（restore 模式下可省略）' },
        selector: { type: 'string', description: '可选：目标元素 selector，用于判断是否已到达' },
        dryRun: { type: 'boolean', description: '预演模式，默认 true（只看不动）；确认后传 false' },
        restore: { type: 'boolean', description: 'true = 撤销本次会话解开的层' },
        maxLayers: { type: 'number', description: '最多看几层，默认 6，上限 10' },
        agentWindow: { type: 'boolean', description: '只在任务窗口里找' },
      },
      required: ['tabId'],
      additionalProperties: false,
    },
    async run(args, bridge) {
      const r = await bridge.request('masks.unblock', {
        tabId: args.tabId,
        x: args.x,
        y: args.y,
        selector: args.selector,
        dryRun: args.dryRun !== false,
        restore: args.restore === true,
        maxLayers: clampInt(args.maxLayers, 6, 1, 10),
        agentWindow: args.agentWindow === true,
      }, { timeoutMs: 25000 })
      if (r && r.ok) await autoGroup(bridge, r.tabId ?? args.tabId)
      return r
    },
  },
  {
    name: 'browser_snap_cdp',
    description: `**浏览器判定的结构化快照**（CDP DOMSnapshot + Accessibility）。

和 browser_snapshot 的区别：
- 用浏览器原生的 \`isClickable\` 字段判定可点性，不靠 cursor:pointer 猜
- role / name 来自无障碍树，是浏览器算好的
- 带 \`paintOrder\` / \`zIndex\`，遮挡关系一目了然
- 带 \`coveredBy\`：被谁挡住了，直接告诉你

实测（三层嵌套 div 全有 cursor:pointer）：
- 旧的 cursor 推断 → 3 个候选
- isClickable → 1 个（只有真正处理点击的那层被标）

速度：6~15ms（旧实现 200~600ms）。${WHEN}`,
    parameters: {
      type: 'object',
      properties: {
        tabId: { type: 'number', description: '标签页 id' },
        maxNodes: { type: 'number', description: '返回上限，默认 400' },
        includeAX: { type: 'boolean', description: '是否合并无障碍树（role/name），默认 true' },
        agentWindow: { type: 'boolean', description: '只在任务窗口里找' },
      },
      required: ['tabId'],
      additionalProperties: false,
    },
    async run(args, bridge) {
      const r = await bridge.request('snap.cdp', {
        tabId: args.tabId,
        maxNodes: clampInt(args.maxNodes, 400, 1, 2000),
        includeAX: args.includeAX !== false,
        agentWindow: args.agentWindow === true,
      }, { timeoutMs: 30000 })
      if (r && r.ok) await autoGroup(bridge, r.tabId ?? args.tabId)
      return r
    },
  },
  {
    name: 'browser_hit_cdp',
    description: `**CDP 原生命中检测**（替代 elementFromPoint）。

处理 elementFromPoint 处理不了的情况：
- \`::before\` / \`::after\` 伪元素
- Shadow DOM host
- 跨进程 iframe（OOPIF）

两种用法：
1. 只给坐标 → 返回命中的元素（tag / id / class）
2. 加 \`backendNodeId\` → 判断该点是否属于这个节点（含祖孙关系）

坐标是**视口 CSS 像素**，内部自动换算成文档坐标。${WHEN}`,
    parameters: {
      type: 'object',
      properties: {
        tabId: { type: 'number', description: '标签页 id' },
        x: { type: 'number', description: '视口坐标 X（CSS px）' },
        y: { type: 'number', description: '视口坐标 Y（CSS px）' },
        frameId: { type: 'string', description: '在指定 frame（含跨域 iframe）里点击。frameId 来自 browser_frames；需配合 ref，不支持 x/y' },
        backendNodeId: { type: 'number', description: '可选：判断该点是否属于这个节点' },
        agentWindow: { type: 'boolean', description: '只在任务窗口里找' },
      },
      required: ['tabId', 'x', 'y'],
      additionalProperties: false,
    },
    async run(args, bridge) {
      const r = await bridge.request('hit.cdp', {
        tabId: args.tabId,
        x: args.x,
        y: args.y,
        backendNodeId: args.backendNodeId,
        agentWindow: args.agentWindow === true,
      }, { timeoutMs: 20000 })
      if (r && r.ok) await autoGroup(bridge, r.tabId ?? args.tabId)
      return r
    },
  },
  {
    name: 'browser_click',
    description: `点击元素。三种定位方式（优先级从高到低）：

- \`ref\`：来自 browser_snapshot 的短 id（如 "e12"），最精确
- \`selector\`：CSS 选择器，如 "#submit"、".btn-primary"
- \`text\`：按可见文字找，如 "提交订单"、"更多实例"
- \`near\`：配合 text，先缩到容器再找（rows 场景必用）

**推荐顺序**：selector > text > ref > 坐标。坐标只在三者都不行时才用。

多个元素匹配时**不猜**，返回候选列表让调用方选。

跨域 iframe：传 frameId（来自 browser_frames）+ ref（来自带 frameId 的 snapshot），即可在 iframe 内点击；frameId + x/y 坐标暂不支持。${WHEN}`,
    parameters: {
      type: 'object',
      properties: {
        tabId: { type: 'number', description: '标签页 id；省略则用当前活动标签页' },
        ref: { type: 'string', description: '元素 ref，如 e12' },
        selector: { type: 'string', description: 'CSS 选择器，如 "#submit"' },
        text: { type: 'string', description: '按可见文字精确/包含匹配，如 "更多实例"' },
        near: {
          type: 'string',
          description: '配合 text 用：先找包含这段文字的容器（行/卡片/表单组），'
            + '再在容器内找 text。解决「每行都有同名按钮」的歧义。'
            + '例如 text="管理" + near="www.bohuixuan.top"',
        },
        x: { type: 'number', description: '视口坐标 X（CSS px）' },
        y: { type: 'number', description: '视口坐标 Y（CSS px）' },
        double: { type: 'boolean', description: '双击' },
        waitNavigation: {
          type: 'boolean',
          description: '点击后是否等待导航。true=等满 3s，false=立即返回，默认 auto 智能判断',
        },
        expect: {
          type: 'array',
          description: '输入前的条件校验（最多 16 条）。任一条不满足则拒绝执行。'
            + '每项 {target, field, equals}，field 可选 text/value/checked/exists/attribute',
          items: { type: 'object' },
        },
        snapshot: { type: 'boolean', description: '点击后是否返回新快照，默认 true' },
        maxElements: { type: 'number', description: '返回快照时的元素上限，默认 80' },
        agentWindow: { type: 'boolean', description: '只在任务窗口里找标签' },
      },
      required: ['tabId'],
      additionalProperties: false,
    },
    async run(args, bridge) {
      const hasCoord = args.x != null && args.y != null
      if (!args.ref && !args.selector && !args.text && !hasCoord) {
        return fail(E.badArgs,
          '需要 ref、selector、text，或者同时给 x 和 y。'
          + '推荐用 selector 或 text，比坐标可靠。')
      }

      // 用 ref 就要确认快照还新鲜 —— 否则可能在已导航的页面上点错位置
      // frameId 场景：快照是在 iframe 里拍的，URL 与主文档不同，
      // 主文档级别的新鲜度检查会误判 stale，跳过（ref 本身带 epoch，frame 内会校验）
      if (args.ref && !args.selector && !args.text && !args.frameId) {
        const stale = checkSnapshotFresh(args.tabId, bridge) || await verifySnapshotUrl(args.tabId, bridge)
        if (stale) return stale
      }

      const r = await bridge.request('tab.click', {
        tabId: args.tabId,
        mode: args.mode || 'dom',
        ref: args.ref,
        frameId: args.frameId,
        selector: args.selector,
        text: args.text,
        near: args.near,
        x: args.x,
        y: args.y,
        double: args.double === true,
        waitNavigation: args.waitNavigation,
        expect: args.expect,
        snapshot: args.snapshot !== false,
        maxElements: args.maxElements,
        agentWindow: args.agentWindow === true,
      }, { timeoutMs: 30000 })

      // 多候选：明确告诉调用方，不假装成功
      if (r && r.ok === false && r.error === E.notActionable && r.candidates) {
        return r
      }

      if (r && r.ok) await autoGroup(bridge, r.tabId ?? args.tabId)
      return r
    },
  },
  
{
    name: 'browser_find_click',
    description: `按语义找元素并点击 —— **省掉整个快照往返**。

平时要「snapshot → 读几百行元素 → 挑 ref → click」两轮。这个工具接受
"点那个叫『提交订单』的按钮"，一轮搞定。

**歧义时绝不猜**（这是硬红线）：
  · 唯一高置信匹配 → 直接点，并可选地等页面稳定
  · 匹配到 2 个以上近似候选 → **不点击**，返回 candidates（含 ref 和周围文本）
    让模型选一个。电商后台一屏能有五个「删除」，点错就是数据事故。
  · 零匹配 → 返回 not_found，提示换措辞

点击成功后默认就地等页面稳定（消化掉原本要多一轮的等待）。
跨域 iframe：传 frameId（来自 browser_frames），整个查找+点击都在该 frame 内完成。${WHEN}`,
    parameters: {
      type: 'object',
      properties: {
        tabId: { type: 'number', description: '标签页 id，来自 browser_tabs' },
        text: { type: 'string', description: '要点的文字，如「提交订单」「登录」「下一步」。用按钮上的实际文字命中率最高' },
        role: {
          type: 'string',
          description: '限定元素角色，收窄范围：button / link / checkbox / radio / tab / menuitem 等',
        },
        selector: { type: 'string', description: '限定在某个容器内查找，CSS 选择器，如 "#order-list"' },
        exact: { type: 'boolean', description: '要求完全匹配（默认宽松：前缀/包含都算）' },
        limit: { type: 'number', description: '最多返回几个候选，默认 5，上限 20' },
        threshold: { type: 'number', description: '匹配分下限 0~100，默认 50。调高更严格' },
        waitStable: { type: 'boolean', description: '点击后是否等页面稳定，默认 true' },
        stableTimeoutMs: { type: 'number', description: '等稳定的超时，默认 6000ms' },
        quietMs: { type: 'number', description: '判定稳定的静默时长，默认 250ms' },
        frameId: { type: 'string', description: '在指定 frame（含跨域 iframe）里找并点击。frameId 来自 browser_frames' },
      },
      required: ['tabId', 'text'],
      additionalProperties: false,
    },
    async run(args, bridge) {
      const r = await bridge.request('tab.findAndClick', {
        tabId: args.tabId,
        text: String(args.text || ''),
        role: args.role,
        selector: args.selector,
        exact: args.exact === true,
        limit: clampInt(args.limit, 5, 1, 20),
        threshold: clampInt(args.threshold, 50, 0, 100),
        waitStable: args.waitStable !== false,
        stableTimeoutMs: clampInt(args.stableTimeoutMs, 6000, 500, 30000),
        quietMs: clampInt(args.quietMs, 250, 50, 2000),
        frameId: args.frameId,
      }, { timeoutMs: 45000 })
      if (r && r.ok) rememberSnapshot(r.tabId, null)
      return r
    },
  },

  {
    name: 'browser_wait_stable',
    description: `等页面稳定：连续一段时间 DOM 无变化即返回。

为什么不 sleep：SPA 里固定等 500ms 有时不够、有时白等。
为什么不等 load 事件：路由跳转根本不触发 load。

返回 waitedMs（实际等了多久）和 stable（是否真的稳定了）。
超时返回 timedOut: true，页面可能还在加载或有持续动画。${WHEN}`,
    parameters: {
      type: 'object',
      properties: {
        tabId: { type: 'number', description: '标签页 id' },
        timeoutMs: { type: 'number', description: '最长等待，默认 8000ms，上限 30000' },
        quietMs: { type: 'number', description: '判定稳定的静默时长，默认 250ms' },
      },
      required: ['tabId'],
      additionalProperties: false,
    },
    async run(args, bridge) {
      return bridge.request('tab.waitStable', {
        tabId: args.tabId,
        timeoutMs: clampInt(args.timeoutMs, 8000, 200, 30000),
        quietMs: clampInt(args.quietMs, 250, 50, 2000),
      }, { timeoutMs: 40000 })
    },
  },

  {
    name: 'browser_type',
    description: `往输入框 / textarea / contenteditable 里输入文本。用 ref 指定元素（来自 browser_snapshot）。clear=true 先清空；submit=true 输入后按回车（会尝试提交表单）并返回新快照。${WHEN}`,
    parameters: {
      type: 'object',
      properties: {
        tabId: { type: 'number', description: '标签页 id；省略则用当前活动标签页' },
        ref: { type: 'string', description: '元素 ref，如 e12' },
        text: { type: 'string', description: '要输入的文本' },
        clear: { type: 'boolean', description: '输入前是否清空原值，默认 true' },
        submit: { type: 'boolean', description: '输入后按回车提交，默认 false' },
        snapshot: { type: 'boolean', description: '提交后是否返回新快照，默认与 submit 一致' },
      },
      required: ['tabId', 'ref', 'text'],
      additionalProperties: false,
    },
    async run(args, bridge) {
      if (args.ref) {
        const stale = checkSnapshotFresh(args.tabId, bridge) || await verifySnapshotUrl(args.tabId, bridge)
        if (stale) return stale
      }
      const r = await bridge.request('tab.type', {
        tabId: args.tabId,
        ref: args.ref,
        text: String(args.text == null ? '' : args.text),
        clear: args.clear !== false,
        submit: args.submit === true,
        snapshot: args.snapshot === undefined ? args.submit === true : args.snapshot === true,
      }, { timeoutMs: 25000 })
      if (r && r.ok) await autoGroup(bridge, r.tabId ?? args.tabId)
      return r
    },
  },
  {
    name: 'browser_key',
    description: `按键：单键或组合键。支持 Enter / Escape / Tab / Backspace / ArrowUp / F5 等，也支持 "Control+a"、"Shift+Tab"、"Control+Shift+Enter" 这类组合。不给 ref 就发到当前焦点元素。用于提交表单、关闭弹窗、全选后覆盖输入。${WHEN}`,
    parameters: {
      type: 'object',
      properties: {
        tabId: { type: 'number', description: '标签页 id' },
        key: { type: 'string', description: '键名或组合，如 "Enter" / "Escape" / "Control+a"' },
        mode: { type: 'string', enum: ['dom', 'cdp'], description: 'dom（默认，合成事件）或 cdp（真实按键，能触发 Google 搜索框这类只认 isTrusted 的站点）' },
        ref: { type: 'string', description: '发给哪个元素（省略=当前焦点）' },
        snapshot: { type: 'boolean', description: '按键后是否附带快照，默认 false' },
      },
      required: ['tabId', 'key'],
      additionalProperties: false,
    },
    async run(args, bridge) {
      return bridge.request('tab.key', {
        tabId: args.tabId, key: args.key, ref: args.ref,
        mode: args.mode || 'dom',
        snapshot: args.snapshot === true,
      }, { timeoutMs: 25000 })
    },
  },

  {
    name: 'browser_scroll',
    description: `滚动页面。虚拟滚动列表（Gmail / Twitter / 长表格）里靠后的元素必须靠它进入视口，否则 snapshot 拿不到。mode: by（按屏/像素滚，默认）/ to（滚到 ref 元素）/ top / bottom。${WHEN}`,
    parameters: {
      type: 'object',
      properties: {
        tabId: { type: 'number', description: '标签页 id' },
        mode: { type: 'string', enum: ['by', 'to', 'top', 'bottom'], description: '滚动模式，默认 by' },
        direction: { type: 'string', enum: ['down', 'up', 'left', 'right'], description: '方向，默认 down' },
        amount: { type: 'number', description: '滚几屏（mode=by），默认 1' },
        pixels: { type: 'number', description: '滚多少像素（优先于 amount）' },
        ref: { type: 'string', description: 'mode=to 时要滚到的元素 ref' },
        snapshot: { type: 'boolean', description: '滚完是否附带快照，默认 false' },
      },
      required: ['tabId'],
      additionalProperties: false,
    },
    async run(args, bridge) {
      return bridge.request('tab.scroll', {
        tabId: args.tabId, mode: args.mode, direction: args.direction,
        amount: args.amount, pixels: args.pixels, ref: args.ref,
        snapshot: args.snapshot === true,
      }, { timeoutMs: 30000 })
    },
  },

  {
    name: 'browser_batch',
    description: `一次执行多个动作，只回一次结果。**最快的批量方式**：中间动作不产生往返，最后统一取一次快照。适合"点输入框→打字→回车→看结果"这类固定序列。
actions 每项：{ op: 'click'|'type'|'key'|'scroll'|'wait'|'navigate'|'snapshot', ...对应单命令参数 }。
例：[{op:'click',ref:'e5'},{op:'type',ref:'e7',text:'hello'},{op:'key',key:'Enter',waitAfter:800}]。${WHEN}`,
    parameters: {
      type: 'object',
      properties: {
        tabId: { type: 'number', description: '标签页 id' },
        actions: { type: 'array', description: '动作数组，最多 50 条', items: { type: 'object', additionalProperties: true } },
        snapshot: { type: 'boolean', description: '最后是否取快照，默认 true' },
        maxElements: { type: 'number', description: '最后快照的元素上限，默认 80' },
        continueOnError: { type: 'boolean', description: '出错后继续，默认 false' },
      },
      required: ['tabId', 'actions'],
      additionalProperties: false,
    },
    async run(args, bridge) {
      return bridge.request('tab.batch', {
        tabId: args.tabId,
        actions: args.actions,
        snapshot: args.snapshot !== false,
        maxElements: args.maxElements,
        continueOnError: args.continueOnError === true,
      }, { timeoutMs: 90000 })
    },
  },

  {
    name: 'browser_task_start',
    description: `启动一个页面内长任务 —— **绕开 CDP 8 秒硬限**。

Chrome 的 Runtime.evaluate 配 awaitPromise 时，单个 Promise 超过约 6~8 秒
必然 Detached。这是 Chrome 内部限制，调大超时也没用。

所以长活（批量拉接口、滚动加载几千条）不能写在 browser_evaluate 里：
  ❌ browser_evaluate({ expr: 'await fetch(...); await fetch(...); ...' })  // 8 秒必断
  ✅ browser_task_start({ code: '...' }) + browser_task_poll({ taskId })

用法：
  1. 用 code 传入 async 函数体（可以 await，可以用 onProgress 上报进度）
  2. 立刻返回 taskId
  3. 轮询 browser_task_poll({ tabId, taskId }) 直到 done

例子：
  browser_task_start({
    tabId,
    code: \`
      const ids = [1,2,3,4,5];
      const out = [];
      for (let i = 0; i < ids.length; i++) {
        onProgress(i + 1, ids.length, '拉第 ' + ids[i] + ' 页');
        const r = await fetch('/api/page/' + ids[i]);
        out.push(await r.json());
      }
      return out;
    \`
  })
  → { taskId: 't1abc' }

  browser_task_poll({ tabId, taskId: 't1abc' })
  → { done: false, progress: { current: 3, total: 5, note: '拉第 3 页' } }
  browser_task_poll({ tabId, taskId: 't1abc' })
  → { done: true, result: [...] }

**任何超过 5 秒的页面内操作都用这个，不要用 browser_evaluate。**${WHEN}`,
    parameters: {
      type: 'object',
      properties: {
        tabId: { type: 'number', description: '标签页 id' },
        code: {
          type: 'string',
          description: 'async 函数体（里面可以直接 await 和 return，可以调 onProgress(current, total, note) 上报进度）',
        },
        taskId: { type: 'string', description: '自定义任务 id，默认自动生成' },
      },
      required: ['tabId', 'code'],
      additionalProperties: false,
    },
    async run(args, bridge) {
      return bridge.request('task.start', {
        tabId: args.tabId,
        code: String(args.code || ''),
        taskId: args.taskId,
      }, { timeoutMs: 20000 })
    },
  },

  {
    name: 'browser_task_poll',
    description: `查长任务状态。配合 browser_task_start 使用。

返回：
  done     true 表示跑完了（成功或失败）
  result   成功时的返回值
  error    失败原因
  progress { current, total, note } 进度

轮询间隔 300-500ms 合适。通常 3-8 次轮询能拿到结果。${WHEN}`,
    parameters: {
      type: 'object',
      properties: {
        tabId: { type: 'number', description: '标签页 id' },
        taskId: { type: 'string', description: 'browser_task_start 返回的 taskId' },
      },
      required: ['tabId', 'taskId'],
      additionalProperties: false,
    },
    async run(args, bridge) {
      return bridge.request('task.poll', {
        tabId: args.tabId,
        taskId: String(args.taskId || ''),
      }, { timeoutMs: 15000 })
    },
  },

  {
    name: 'browser_tab_which',
    description: `**告诉我这条命令会操作哪个标签页** —— 多标签环境下的定心丸。

不传 tabId 时工具会自动选一个，但规则你可能不清楚。这个工具直接给出答案：

返回：
  willUse     接下来会操作哪个标签（含 tabId / title / url）
  how         凭什么选的（explicit / sticky / 唯一候选 / 活动标签）
  candidates  所有可注入的候选标签清单
  warning     有多个候选时的提醒

**遇到「每次命中不同标签页」时，先调这个。**

建议流程：
  1. browser_tab_which()  看候选
  2. 选定一个 tabId
  3. 之后所有操作都带上这个 tabId${WHEN}`,
    parameters: {
      type: 'object',
      properties: {
        tabId: { type: 'number', description: '想确认这个 tabId 是否存在（可选）' },
      },
      additionalProperties: false,
    },
    async run(args, bridge) {
      return bridge.request('tab.resolve', {
        tabId: args.tabId,
      }, { timeoutMs: 15000 })
    },
  },

  {
    name: 'browser_download',
    description: `下载文件 —— **自动降级，如实报告**。

按可靠性从高到低尝试：

  ① **静默**：\`chrome.downloads.download({ saveAs: false })\`
     成功 → 返回 \`strategy: 'silent'\` + 真实路径
  ② **回退**：页面 \`<a download>\`（会弹「新建下载任务」框）
     返回 \`strategy: 'manual'\` + 提示用户点确认
  ③ 都失败 → 报 \`downloads_failed\`，建议改用 \`browser_save_file\`

**为什么会降级**：实测 QQ 浏览器会接管 \`chrome.downloads\`，
内容写进 \`Downloads\\<uuid>.tmp\` 但卡在弹框，\`setUiOptions\` 关不掉它。
这种情况下程序化保存无解，只能让用户点一下。

**zero-popup 方案**：用 \`browser_save_file({ path, base64 })\` 由宿主直接写盘，
完全绕过浏览器下载管理器。${WHEN}`,
    parameters: {
      type: 'object',
      properties: {
        tabId: { type: 'number', description: '标签页 id（下载在它的上下文里触发）' },
        url: { type: 'string', description: 'data: 或 blob: URL' },
        filename: { type: 'string', description: '保存文件名' },
      },
      required: ['tabId', 'url', 'filename'],
      additionalProperties: false,
    },
    async run(args, bridge) {
      return bridge.request('download.auto', {
        tabId: args.tabId,
        url: String(args.url || ''),
        filename: String(args.filename || ''),
      }, { timeoutMs: 40000 })
    },
  },

  {
    name: 'browser_window',
    description: `**独立任务窗口** —— 任务在自己的窗口里跑，不碰你的标签栏。

对标 BrowserSkill 的 Agent Window：我开的页面在一个独立窗口里，
你的标签栏一点不受影响。任务结束直接把窗口关掉，不留痕迹。

action:
  create   建任务窗口（默认不抢焦点）
  list     列出所有任务窗口
  addTab   在指定任务窗口里开标签（不碰用户窗口）
  close    关掉任务窗口

**隔离模式**：给任意操作传 \`agentWindow: true\`，
找标签时就只在这个窗口里找，绝不会落到你的标签上。${WHEN}`,
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['create', 'list', 'addTab', 'close'], description: '默认 list' },
        url: { type: 'string', description: 'action=create/addTab 时的初始地址' },
        windowId: { type: 'number', description: 'action=addTab/close 时的窗口 id' },
        purpose: { type: 'string', description: '这个窗口干什么用（便于识别）' },
        focused: { type: 'boolean', description: '是否切到前台，默认 false（不抢焦点）' },
        active: { type: 'boolean', description: 'action=addTab 时新标签是否激活，默认 false' },
        width: { type: 'number' },
        height: { type: 'number' },
      },
      additionalProperties: false,
    },
    async run(args, bridge) {
      const action = args.action || 'list'
      if (action === 'create') {
        return bridge.request('win.agent.create', {
          url: args.url,
          purpose: args.purpose,
          focused: args.focused === true,
          width: args.width,
          height: args.height,
        }, { timeoutMs: 25000 })
      }
      if (action === 'addTab') {
        return bridge.request('win.agent.tab', {
          windowId: args.windowId,
          url: args.url,
          active: args.active === true,
        }, { timeoutMs: 20000 })
      }
      if (action === 'close') {
        return bridge.request('win.agent.close', { windowId: args.windowId }, { timeoutMs: 20000 })
      }
      return bridge.request('win.agent.list', {}, { timeoutMs: 20000 })
    },
  },

  {
    name: 'browser_read',
    description: `**只读字段读取** —— 安全的当前 DOM 取值，不能写、不能点。

和 \`browser_eval\` 的根本区别：
  · \`browser_eval\`  任意 JS，能写能点，页面 hook 全生效
  · \`browser_read\`  固定函数 + 校验参数，**只读不写**

用途：轮播变了、倒计时在跑、列表刷新了 —— 读当前真实值，别再反复截图。

字段规格（每个 item 最多 32 个）：
  { key: 'price', read: 'text' }                         读文本
  { key: 'href', read: 'href' }                          读链接（自动补全相对路径）
  { key: 'val', read: 'value' }                          读表单值
  { key: 'checked', read: 'checked' }                    读勾选状态
  { key: 'exists', read: 'exists' }                      判断存在
  { key: 'sku', read: 'attribute', attribute: 'data-sku' } 读属性
  { key: 'title', selector: 'h3', read: 'text' }         相对选择器

安全：
  · 密码框 / 银行卡 / 隐藏域的值不读，返回 null 并列入 \`redacted\`
  · 相对选择器多匹配时报 ambiguous，不随便挑一个
  · 三重预算：节点数 / 字节数 / 时间${WHEN}`,
    parameters: {
      type: 'object',
      properties: {
        tabId: { type: 'number' },
        selector: { type: 'string', description: '主文档 CSS 选择器' },
        ref: { type: 'string', description: '或用快照 ref' },
        fields: {
          type: 'array',
          items: { type: 'object' },
          description: '字段规格数组，最多 32 个',
        },
        maxNodes: { type: 'number', description: '最多读几个节点，默认 100' },
        timeoutMs: { type: 'number', description: '时间预算，默认 8000' },
        agentWindow: { type: 'boolean', description: '只在任务窗口里找标签' },
      },
      required: ['tabId'],
      additionalProperties: false,
    },
    async run(args, bridge) {
      return bridge.request('read.fields', {
        tabId: args.tabId,
        selector: args.selector,
        ref: args.ref,
        fields: args.fields,
        maxNodes: args.maxNodes,
        timeoutMs: args.timeoutMs,
        agentWindow: args.agentWindow === true,
      }, { timeoutMs: 30000 })
    },
  },

  {
    name: 'browser_sheet_extract',
    description: `**表格深度提取** —— 保留表头层级、合并单元格、完整度声明。

和 \`browser_sheet_read\` 的区别：
  · \`sheet_read\`     适合 Canvas 表格（腾讯文档/飞书/企微），走各家内部 API
  · \`sheet_extract\`  适合原生 <table>，按 HTML 表格模型解析

额外提供（\`sheet_read\` 没有的）：
  · \`columns[].headerPath\`  多级表头路径，如 ["销售额","本月"]
  · \`spans\`                 合并单元格（rowSpan/colSpan），覆盖位置按官方约定置 null
  · \`rowSources\`            每行在 DOM 里的位置（便于溯源）
  · \`coverage.dataset_complete\`  **永不谎报 true** —— 只有 incomplete/unknown

**重要**：返回值里的 \`coverage\` 告诉你数据是否完整。
不要假设拿到的是全量，先看 coverage。${WHEN}`,
    parameters: {
      type: 'object',
      properties: {
        tabId: { type: 'number' },
        selector: { type: 'string', description: '目标表格选择器，不传则选最大的' },
        kind: { type: 'string', enum: ['auto', 'table', 'aria'], description: 'auto=自动识别（默认）' },
        maxRows: { type: 'number', description: '最多几行，默认 500' },
        maxCols: { type: 'number', description: '最多几列，默认 100' },
        timeoutMs: { type: 'number', description: '时间预算，默认 12000' },
        agentWindow: { type: 'boolean' },
      },
      required: ['tabId'],
      additionalProperties: false,
    },
    async run(args, bridge) {
      return bridge.request('sheet.extract', {
        tabId: args.tabId,
        selector: args.selector,
        kind: args.kind,
        maxRows: args.maxRows,
        maxCols: args.maxCols,
        timeoutMs: args.timeoutMs,
        agentWindow: args.agentWindow === true,
      }, { timeoutMs: 40000 })
    },
  },

  {
    name: 'browser_intent',
    description: `**副作用账本** —— 防止重连后重复执行（如下两次单）。

**为什么需要**：CDP 断开时我的重连逻辑会重放操作。
如果第一次「提交订单」已经发出去，重放就是第二次提交。

现在这类操作会记账：
  · 明确成功 → committed（不重复）
  · 明确失败 → failed（可安全重做）
  · **无法判断 → unknown（禁止自动重试，要求人工确认）**

action:
  list     查账本（看有没有 unknown 需要处理）
  confirm  人工标记某条的结果：state='committed' | 'failed'
  clear    清空${WHEN}`,
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'confirm', 'clear'], description: '默认 list' },
        tabId: { type: 'number', description: 'action=list 时只看这个标签' },
        state: { type: 'string', description: 'action=list 时按状态过滤；action=confirm 时是目标状态' },
        unsettledOnly: { type: 'boolean', description: '只看 pending/unknown' },
        id: { type: 'string', description: 'action=confirm 时的记录 id' },
        note: { type: 'string', description: 'action=confirm 时的备注' },
        limit: { type: 'number' },
      },
      additionalProperties: false,
    },
    async run(args, bridge) {
      const action = args.action || 'list'
      if (action === 'confirm') {
        return bridge.request('intent.confirm', {
          id: String(args.id || ''),
          state: String(args.state || ''),
          note: args.note,
        }, { timeoutMs: 15000 })
      }
      if (action === 'clear') {
        return bridge.request('intent.clear', {}, { timeoutMs: 15000 })
      }
      return bridge.request('intent.list', {
        tabId: args.tabId,
        state: args.state,
        unsettledOnly: args.unsettledOnly === true,
        limit: args.limit,
      }, { timeoutMs: 15000 })
    },
  },

  {
    name: 'browser_coop',
    description: `**共享控制** —— 检查用户是否正在操作页面，我在操作前先让开。

对标 BrowserSkill 的「pause it while you edit」：你动鼠标/打字时我不抢，
停手后我再继续。

action:
  install   装探针（每个标签装一次）
  status    看当前用户状态（busy / idle）
  wait      等用户停手（带超时）
  progress  看用户改过哪些字段（部分完成识别）${WHEN}`,
    parameters: {
      type: 'object',
      properties: {
        tabId: { type: 'number' },
        action: { type: 'string', enum: ['install', 'status', 'wait', 'progress'], description: '默认 status' },
        windowMs: { type: 'number', description: '用户操作后多少毫秒算「正在用」，默认 2500' },
        maxWaitMs: { type: 'number', description: 'action=wait 时最多等多久，默认 10000' },
        agentWindow: { type: 'boolean', description: '只在任务窗口里找标签' },
      },
      required: ['tabId'],
      additionalProperties: false,
    },
    async run(args, bridge) {
      const action = args.action || 'status'
      const cmd = action === 'install' ? 'coop.install'
        : action === 'wait' ? 'coop.wait'
        : action === 'progress' ? 'coop.progress'
        : 'coop.status'
      return bridge.request(cmd, {
        tabId: args.tabId,
        windowMs: args.windowMs,
        maxWaitMs: args.maxWaitMs,
        agentWindow: args.agentWindow === true,
      }, { timeoutMs: 70000 })
    },
  },

  {
    name: 'browser_audit',
    description: `**操作审计** —— 记录我每一步做了什么。

只记元数据（命令、参数摘要、成功/失败、耗时），
不记页面内容、表单值、截图 —— 隐私优先。

action:
  list    查日志（可按 tab / 命令 / 时间 / 只看失败过滤）
  stats   统计（成功率、平均耗时、Top 命令）
  clear   清空${WHEN}`,
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'stats', 'clear'], description: '默认 list' },
        tabId: { type: 'number', description: '只看这个标签的' },
        cmd: { type: 'string', description: '按命令名过滤（模糊）' },
        sinceMs: { type: 'number', description: '只看最近 N 毫秒内' },
        failedOnly: { type: 'boolean', description: '只看失败的' },
        limit: { type: 'number', description: '最多返回几条，默认 100' },
      },
      additionalProperties: false,
    },
    async run(args, bridge) {
      const action = args.action || 'list'
      const cmd = action === 'stats' ? 'audit.stats'
        : action === 'clear' ? 'audit.clear' : 'audit.list'
      return bridge.request(cmd, {
        tabId: args.tabId,
        cmd: args.cmd,
        sinceMs: args.sinceMs,
        failedOnly: args.failedOnly === true,
        limit: args.limit,
      }, { timeoutMs: 20000 })
    },
  },

  {
    name: 'browser_sheet_export',
    description: `**表格导出** —— 把表格直接转成 CSV/JSON 文本。

读 + 转换一步完成，配合 browser_save_file 落盘：
  const r = await browser_sheet_export({ tabId, format: 'csv' })
  await browser_save_file({ path: 'C:\\xxx.csv', base64: btoa(...) })

CSV 细节：默认加 BOM（中文 Excel 不乱码），前导 = + - @ 自动加 ' 防公式注入。${WHEN}`,
    parameters: {
      type: 'object',
      properties: {
        tabId: { type: 'number' },
        format: { type: 'string', enum: ['csv', 'tsv', 'json'], description: '默认 csv' },
        sheet: { type: 'string', description: '工作表名或索引' },
        adapter: { type: 'string', description: '强制适配器' },
        maxRows: { type: 'number' },
        maxCols: { type: 'number' },
        fields: { type: 'array', items: { type: 'string' }, description: '只导出这些列' },
        where: { type: 'object', description: '行筛选条件' },
        separator: { type: 'string', description: 'csv 分隔符，默认逗号' },
        bom: { type: 'boolean', description: '是否加 BOM，默认 true' },
        arrayMode: { type: 'boolean', description: 'json 用数组而非对象' },
      },
      required: ['tabId'],
      additionalProperties: false,
    },
    async run(args, bridge) {
      return bridge.request('sheet.export', {
        tabId: args.tabId,
        format: args.format || 'csv',
        sheet: args.sheet,
        adapter: args.adapter,
        maxRows: args.maxRows,
        maxCols: args.maxCols,
        fields: args.fields,
        where: args.where,
        separator: args.separator,
        bom: args.bom,
        arrayMode: args.arrayMode === true,
      }, { timeoutMs: 90000 })
    },
  },

  {
    name: 'browser_long_screenshot',
    description: `**分段长截图** —— 处理超高页面和虚拟滚动列表。

和 browser_screenshot(fullPage) 的区别：
  · fullPage    用 CDP clip 一次截完，快、不改布局
                 但对虚拟滚动列表只能截到第一屏（其余是空白）
  · long_screenshot  逐屏滚动 + 拼接，能拿到虚拟列表的真实全部内容

代价：慢（每屏 220ms 等待），且会短暂滚动页面。

用于：Element Plus 虚拟表格、AG Grid、腾讯文档长表、无限滚动列表。${WHEN}`,
    parameters: {
      type: 'object',
      properties: {
        tabId: { type: 'number' },
        format: { type: 'string', enum: ['png', 'jpeg'], description: '默认 png' },
        quality: { type: 'number', description: 'jpeg 质量 1-100，默认 80' },
        overlap: { type: 'number', description: '相邻屏重叠像素，默认 0' },
      },
      required: ['tabId'],
      additionalProperties: false,
    },
    async run(args, bridge) {
      return bridge.request('page.stitch', {
        tabId: args.tabId,
        format: args.format || 'png',
        quality: args.quality,
        overlap: args.overlap,
      }, { timeoutMs: 180000 })
    },
  },

  {
    name: 'browser_net_capture',
    description: `**开始捕获网络请求和控制台** —— 排查网页问题的核心能力。

BrowserSkill 的核心价值之一是「把操作和请求连起来」。这个工具补上了这块：
点了按钮没反应？现在能看到它到底发了什么请求、返回了什么、报了什么错。

用法：
  1. browser_net_capture({ tabId })            ← 开始
  2. 操作页面（点击/提交）
  3. browser_net_list({ tabId })               ← 看请求
  4. browser_net_body({ tabId, requestId })    ← 看响应体
  5. browser_net_stop({ tabId })               ← 停止

注意事项：
  · 捕获期间该标签保持 attach，会有一条调试横幅
  · 关掉标签或打开 DevTools 会中断捕获
  · 敏感头（Authorization / Cookie）自动脱敏${WHEN}`,
    parameters: {
      type: 'object',
      properties: {
        tabId: { type: 'number', description: '标签页 id' },
        keep: { type: 'boolean', description: '保留上次捕获的数据（默认清空重来）' },
      },
      required: ['tabId'],
      additionalProperties: false,
    },
    async run(args, bridge) {
      return bridge.request('net.capture', {
        tabId: args.tabId,
        keep: args.keep === true,
      }, { timeoutMs: 30000 })
    },
  },

  {
    name: 'browser_net_list',
    description: `列出已捕获的网络请求，支持过滤。

过滤参数：
  urlContains    URL 包含某段文字
  method         只看某个方法（GET/POST）
  statusGte      只看状态码 >= N（如 400 看错误）
  failedOnly     true = 只看失败的（4xx/5xx/网络错误）
  slowMs         只看耗时 >= N 毫秒的
  includeConsole true = 同时返回控制台消息${WHEN}`,
    parameters: {
      type: 'object',
      properties: {
        tabId: { type: 'number' },
        urlContains: { type: 'string' },
        method: { type: 'string' },
        statusGte: { type: 'number' },
        failedOnly: { type: 'boolean' },
        slowMs: { type: 'number' },
        includeConsole: { type: 'boolean' },
        limit: { type: 'number', description: '最多返回几条，默认 50' },
      },
      required: ['tabId'],
      additionalProperties: false,
    },
    async run(args, bridge) {
      return bridge.request('net.list', {
        tabId: args.tabId,
        urlContains: args.urlContains,
        method: args.method,
        statusGte: args.statusGte,
        failedOnly: args.failedOnly === true,
        slowMs: args.slowMs,
        includeConsole: args.includeConsole === true,
        limit: args.limit,
      }, { timeoutMs: 30000 })
    },
  },

  {
    name: 'browser_net_body',
    description: `取某个请求的响应体。

响应体可能已经被浏览器丢弃（请求完成太久 / 页面导航过），
那时会报 body_gone —— 建议在捕获期间尽快取。${WHEN}`,
    parameters: {
      type: 'object',
      properties: {
        tabId: { type: 'number' },
        requestId: { type: 'string', description: '从 browser_net_list 拿到的 requestId' },
      },
      required: ['tabId', 'requestId'],
      additionalProperties: false,
    },
    async run(args, bridge) {
      return bridge.request('net.body', {
        tabId: args.tabId,
        requestId: String(args.requestId || ''),
      }, { timeoutMs: 30000 })
    },
  },

  {
    name: 'browser_net_stop',
    description: `停止捕获，返回完整汇总（所有请求 + 控制台）。${WHEN}`,
    parameters: {
      type: 'object',
      properties: {
        tabId: { type: 'number' },
      },
      required: ['tabId'],
      additionalProperties: false,
    },
    async run(args, bridge) {
      return bridge.request('net.stop', { tabId: args.tabId }, { timeoutMs: 30000 })
    },
  },

  {
    name: 'browser_console',
    description: `读页面控制台消息（含未捕获异常）。

先 browser_net_capture 开始捕获，操作页面后用它看报错。
errorsOnly=true 只看 error 和 exception。${WHEN}`,
    parameters: {
      type: 'object',
      properties: {
        tabId: { type: 'number' },
        errorsOnly: { type: 'boolean', description: '只看错误和异常' },
        level: { type: 'string', description: '按级别过滤：log/warn/error/exception' },
        limit: { type: 'number', description: '最多返回几条，默认 100' },
      },
      required: ['tabId'],
      additionalProperties: false,
    },
    async run(args, bridge) {
      return bridge.request('console.list', {
        tabId: args.tabId,
        errorsOnly: args.errorsOnly === true,
        level: args.level,
        limit: args.limit,
      }, { timeoutMs: 20000 })
    },
  },

  {
    name: 'browser_save_file',
    description: `**宿主侧直接写文件** —— 完全绕开浏览器下载管理器。

**为什么需要**：QQ浏览器的下载管理器会接管所有下载，
内容写进 \`Downloads\\<uuid>.tmp\` 后就停在「新建下载任务」框等你点确认。
\`chrome.downloads.setUiOptions\` 关不掉它（那是 Chrome 原生 UI，QQ 有自己的）。

但 DSH 宿主本来就有完整文件系统权限 —— 下载这件事根本不需要经过浏览器。

参数：
  path     目标绝对路径（如 C:\\Users\\xxx\\Desktop\\报表.xlsx）
  base64   文件内容（base64，可带 data: 前缀）
  mkdir    父目录不存在时自动创建，默认 true
  overwrite 覆盖已有文件，默认 true

返回：
  path     实际写入路径
  bytes    字节数
  created  是否新建（false = 覆盖）${WHEN}`,
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '目标绝对路径' },
        base64: { type: 'string', description: 'base64 内容（可带 data: 前缀）' },
        mkdir: { type: 'boolean', description: '自动建父目录，默认 true' },
        overwrite: { type: 'boolean', description: '覆盖已有文件，默认 true' },
      },
      required: ['path', 'base64'],
      additionalProperties: false,
    },
    async run(args) {
      const rawPath = String(args.path || '').trim()
      if (!rawPath) return fail(E.badArgs, 'path 不能为空')

      // 解析路径（支持 ~ 和环境变量）
      let target = rawPath
      if (target.startsWith('~')) {
        target = join(homedir(), target.slice(1).replace(/^[\\/]/, ''))
      }
      target = resolve(target)

      let b64 = String(args.base64 || '').trim()
      const comma = b64.indexOf(',')
      if (b64.startsWith('data:') && comma > 0) b64 = b64.slice(comma + 1)
      if (!b64) return fail(E.badArgs, 'base64 内容为空')

      let buf
      try {
        buf = Buffer.from(b64, 'base64')
      } catch (e) {
        return fail(E.badArgs, 'base64 解码失败: ' + String(e && e.message || e).slice(0, 120))
      }
      if (!buf.length) return fail(E.badArgs, '解码后内容为 0 字节')

      // 建父目录
      const dir = dirname(target)
      let madeDir = false
      if (!existsSync(dir)) {
        if (args.mkdir === false) {
          return fail(E.badArgs, `父目录不存在: ${dir}`)
        }
        try {
          mkdirSync(dir, { recursive: true })
          madeDir = true
        } catch (e) {
          return fail(E.badArgs, `创建目录失败: ${String(e && e.message || e).slice(0, 120)}`)
        }
      }

      const existed = existsSync(target)
      if (existed && args.overwrite === false) {
        return fail(E.badArgs, `文件已存在且 overwrite=false: ${target}`)
      }

      try {
        writeFileSync(target, buf)
      } catch (e) {
        return fail(E.badArgs, `写入失败: ${String(e && e.message || e).slice(0, 200)}`)
      }

      return {
        ok: true,
        path: target,
        bytes: buf.length,
        kb: Math.round(buf.length / 1024 * 10) / 10,
        created: !existed,
        madeDir,
      }
    },
  },

  {
    name: 'browser_download_blob',
    description: `在页面里触发 \`<a download>\` 下载 —— **兼容性最好**。

**为什么需要**：实测 QQ 浏览器里 \`chrome.downloads.download\` 拿到 data URL
后会卡在 \`in_progress\`，filename 为空，文件不落盘（下载管理器接管了但没写）。

页面里的 \`a[download]\` 走浏览器原生下载路径，实测能正常落盘。
唯一缺点是会弹「新建下载任务」框 —— 但可以用 \`browser_download_ui({ action: 'off' })\` 关掉。

**推荐组合**：
  browser_download_ui({ action: 'off', ttlMs: 60000 })   // 先关框
  browser_download_blob({ tabId, url, filename })        // 再下载
  browser_download_ui({ action: 'on' })                  // 下完恢复

返回真实落盘路径（从 chrome.downloads 反查）。${WHEN}`,
    parameters: {
      type: 'object',
      properties: {
        tabId: { type: 'number', description: '标签页 id（下载在它的上下文里触发）' },
        url: { type: 'string', description: 'data: 或 blob: URL' },
        filename: { type: 'string', description: '保存文件名' },
        waitMs: { type: 'number', description: '等多久后反查路径，默认 2500ms' },
      },
      required: ['tabId', 'url', 'filename'],
      additionalProperties: false,
    },
    async run(args, bridge) {
      return bridge.request('download.blob', {
        tabId: args.tabId,
        url: String(args.url || ''),
        filename: String(args.filename || ''),
        waitMs: clampInt(args.waitMs, 2500, 500, 15000),
      }, { timeoutMs: 30000 })
    },
  },

  {
    name: 'browser_download_save',
    description: `把页面里生成的 data:/blob: URL **静默保存**到磁盘 —— 不弹「新建下载任务」框。

**为什么需要**：浏览器的下载确认弹窗是 chrome 层 UI，页面里的
\`a[download]\` 和 \`showSaveFilePicker()\` 都绕不过它。只有扩展的
\`chrome.downloads.download({ saveAs: false })\` 才能静默保存。

典型用法（配合 browser_task_start 生成长文件）：
  1. 页面里生成 blob，拿到 URL
  2. browser_download_save({ tabId, url, filename })
  3. 返回真实保存路径

参数：
  url              data: 或 blob: URL
  filename         保存文件名
  saveAs           true=弹保存框；false（默认）=直接存到下载目录
  conflictAction   同名处理：uniquify（默认）/ overwrite / prompt${WHEN}`,
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'data: 或 blob: URL' },
        filename: { type: 'string', description: '保存文件名' },
        saveAs: { type: 'boolean', description: '是否弹保存对话框，默认 false（静默）' },
        conflictAction: {
          type: 'string',
          enum: ['uniquify', 'overwrite', 'prompt'],
          description: '同名文件处理方式，默认 uniquify（自动加序号）',
        },
      },
      required: ['url', 'filename'],
      additionalProperties: false,
    },
    async run(args, bridge) {
      return bridge.request('download.save', {
        url: String(args.url || ''),
        filename: String(args.filename || ''),
        saveAs: args.saveAs === true,
        conflictAction: args.conflictAction,
      }, { timeoutMs: 20000 })
    },
  },

  {
    name: 'browser_download_list',
    description: `查最近的下载记录（含真实保存路径、状态、错误）。

用来确认下载是否真的落盘、存到了哪里。${WHEN}`,
    parameters: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: '最多几条，默认 10，上限 50' },
      },
      additionalProperties: false,
    },
    async run(args, bridge) {
      return bridge.request('download.list', {
        limit: clampInt(args.limit, 10, 1, 50),
      }, { timeoutMs: 15000 })
    },
  },

  {
    name: 'browser_download_ui',
    description: `控制浏览器的下载 UI（关掉下载提示框）。

**可控性设计**：
  · 不默认关，必须显式调 action: 'off'
  · 关的时候带 TTL（默认 5 分钟），到期自动恢复
  · 随时可以 action: 'on' 立刻恢复
  · action: 'status' 看当前状态和审计日志

为什么不常开：全局关下载 UI 会影响用户其他下载，用完必须恢复。

action:
  off / disable  关掉（可选 ttlMs、reason）
  on / enable    恢复
  status         查状态（默认）${WHEN}`,
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['off', 'on', 'status', 'disable', 'enable'],
          description: '操作，默认 status',
        },
        ttlMs: { type: 'number', description: '关多久后自动恢复（毫秒），默认 300000（5 分钟）' },
        reason: { type: 'string', description: '记录原因，便于审计' },
      },
      additionalProperties: false,
    },
    async run(args, bridge) {
      return bridge.request('download.ui', {
        action: args.action || 'status',
        ttlMs: args.ttlMs,
        reason: args.reason,
      }, { timeoutMs: 15000 })
    },
  },

  {
    name: 'browser_sheet_probe',
    description: `探测页面上的表格类型 —— **用于 Canvas 渲染的在线表格**。

腾讯文档、飞书、石墨这类表格是 Canvas 画的，DOM 里一个格都没有，
snapshot / click 全部失效。这个工具告诉我们：
  · 这是什么表格（腾讯文档 / Luckysheet / Handsontable / AG Grid / 原生 table）
  · 能不能读、有多少行列、有哪些工作表

**遇到看起来是表格但 snapshot 只有工具栏的情况，先调这个。**${WHEN}`,
    parameters: {
      type: 'object',
      properties: {
        tabId: { type: 'number', description: '标签页 id' },
      },
      required: ['tabId'],
      additionalProperties: false,
    },
    async run(args, bridge) {
      return bridge.request('sheet.probe', { tabId: args.tabId }, { timeoutMs: 30000 })
    },
  },

  {
    name: 'browser_sheet_read',
    description: `读在线表格的数据 —— **走内部 API，不走 DOM**。

支持：飞书多维表格、腾讯文档、Luckysheet、Handsontable、AG Grid、原生 table。

**别一上来就读全表。** 大表（上万行 × 上百列）全读又慢又吃上下文，按这个顺序来：

1. \`mode: 'meta'\` —— 只看表名、记录数、字段名（几毫秒）
2. \`fields: ['日期','销售额']\` —— 只读需要的列（体积降 95%+）
3. \`where: { 店铺名称: '天猫' }\` —— 只读匹配的行
4. \`mode: 'aggregate'\` —— 分组汇总（groupBy + sum/avg/count）

例子：
  // 先看有什么
  browser_sheet_read({ tabId, mode: 'meta' })

  // 再读三列、筛一个店铺、最多 20 行
  browser_sheet_read({ tabId,
    fields: ['日期', '销售额', '利润'],
    where: { 店铺名称: { contains: '天猫' } },
    maxRows: 20 })

  // 按日期汇总销售额
  browser_sheet_read({ tabId,
    mode: 'aggregate',
    aggregate: { groupBy: '日期', sum: ['销售额'], count: true } })${WHEN}`,
    parameters: {
      type: 'object',
      properties: {
        tabId: { type: 'number', description: '标签页 id' },
        mode: {
          type: 'string',
          enum: ['meta', 'rows', 'aggregate'],
          description: 'meta=只看结构；rows=读数据（默认）；aggregate=分组汇总',
        },
        adapter: {
          type: 'string',
          description: '强制适配器（feishu-bitable / tencent-docs / luckysheet / handsontable / ag-grid / html-table），默认自动',
        },
        sheet: { description: '工作表名或索引，默认当前表' },
        fields: {
          type: 'array',
          items: { type: 'string' },
          description: '只读这些列（按表头名字匹配，支持部分匹配）。不传则读全部',
        },
        where: {
          type: 'object',
          description: '行筛选条件：{ 字段名: 值 } 或 { 字段名: { contains|equals|notEquals|regex: ... } }',
        },
        aggregate: {
          type: 'object',
          description: '聚合配置：{ groupBy: 字段名, sum: [字段], avg: [字段], min: [字段], max: [字段] }',
        },
        maxRows: { type: 'number', description: '最多返回几行，默认 100，上限 2000' },
        maxCols: { type: 'number', description: '最多几列，默认 20，上限 100' },
        startRow: { type: 'number', description: '起始行（0 基），默认 0' },
        startCol: { type: 'number', description: '起始列（0 基），默认 0' },
      },
      required: ['tabId'],
      additionalProperties: false,
    },
    async run(args, bridge) {
      const r = await bridge.request('sheet.read', {
        tabId: args.tabId,
        mode: args.mode || 'rows',
        adapter: args.adapter,
        sheet: args.sheet,
        fields: args.fields,
        where: args.where,
        aggregate: args.aggregate,
        maxRows: clampInt(args.maxRows, 100, 1, 2000),
        maxCols: clampInt(args.maxCols, 20, 1, 100),
        startRow: Math.max(0, Number(args.startRow) || 0),
        startCol: Math.max(0, Number(args.startCol) || 0),
      }, { timeoutMs: 60000 })
      return r
    },
  },

  {
    name: 'browser_scroll_probe',
    description: `探测页面上所有可滚动容器，**包括虚拟滚动**。

虚拟列表（Element Plus、Ant Design、AG Grid）不靠原生 overflow 滚动 ——
它们自己画滚动条、监听 wheel。直接设 scrollTop 完全无效。

返回每个容器的位置、类型（native / virtual）、当前滚动位置，
让你知道该滚哪里、用什么方式滚。

**遇到滚动不动、只能看到部分数据时，先调这个。**${WHEN}`,
    parameters: {
      type: 'object',
      properties: {
        tabId: { type: 'number', description: '标签页 id' },
        ref: { type: 'string', description: '只看这个元素内部（可选）' },
        limit: { type: 'number', description: '最多返回几个，默认 10，上限 30' },
      },
      required: ['tabId'],
      additionalProperties: false,
    },
    async run(args, bridge) {
      return bridge.request('scroll.probe', {
        tabId: args.tabId,
        ref: args.ref,
        limit: clampInt(args.limit, 10, 1, 30),
      }, { timeoutMs: 30000 })
    },
  },

  {
    name: 'browser_wheel',
    description: `对指定坐标派发真实 wheel 事件 —— **虚拟列表认这个**。

为什么需要：Element Plus / Ant Design 的虚拟表格没有原生滚动容器，
它们监听 wheel 自己算偏移。设 scrollTop 无效，browser_scroll 也无效。

坐标是视口坐标。不给坐标就用页面上最大的可滚动容器。${WHEN}`,
    parameters: {
      type: 'object',
      properties: {
        tabId: { type: 'number', description: '标签页 id' },
        x: { type: 'number', description: '派发位置 X（视口坐标），默认视口中心' },
        y: { type: 'number', description: '派发位置 Y（视口坐标），默认视口中心' },
        deltaY: { type: 'number', description: '纵向滚动量，正=向下，默认 0' },
        deltaX: { type: 'number', description: '横向滚动量，正=向右，默认 0' },
        times: { type: 'number', description: '连发几次，默认 1，上限 50' },
      },
      required: ['tabId'],
      additionalProperties: false,
    },
    async run(args, bridge) {
      return bridge.request('tab.wheel', {
        tabId: args.tabId,
        x: args.x,
        y: args.y,
        deltaY: Number(args.deltaY) || 0,
        deltaX: Number(args.deltaX) || 0,
        times: clampInt(args.times, 1, 1, 50),
      }, { timeoutMs: 40000 })
    },
  },

  {
    name: 'browser_scroll_until',
    description: `**循环滚动直到找到目标** —— 虚拟列表和懒加载的正确解法。

不是"滚一次就快照"，而是"滚一点 → 等渲染 → 再看"，循环到出现或到底。

参数二选一：
  findText      要找的文字（模糊匹配，如 "条目 500"）
  findSelector  CSS 选择器

找到后返回元素位置和是否在视口内，再用 browser_snapshot 拿 ref 操作。

**虚拟列表里找第 N 项、懒加载列表加载更多，都用这个。**${WHEN}`,
    parameters: {
      type: 'object',
      properties: {
        tabId: { type: 'number', description: '标签页 id' },
        findText: { type: 'string', description: '要找的文字' },
        findSelector: { type: 'string', description: '或者用 CSS 选择器' },
        x: { type: 'number', description: '滚动位置 X，默认视口中心' },
        y: { type: 'number', description: '滚动位置 Y，默认视口中心' },
        px: { type: 'number', description: '每次滚多少像素，默认 400' },
        maxScrolls: { type: 'number', description: '最多滚几次，默认 40，上限 200' },
        settleMs: { type: 'number', description: '每滚一次等多久（让虚拟列表渲染），默认 120ms' },
        direction: {
          type: 'string',
          enum: ['down', 'up'],
          description: '滚动方向，默认 down',
        },
      },
      required: ['tabId'],
      additionalProperties: false,
    },
    async run(args, bridge) {
      if (!args.findText && !args.findSelector) {
        return fail(E.badArgs, '需要 findText 或 findSelector')
      }
      return bridge.request('tab.scrollUntil', {
        tabId: args.tabId,
        findText: args.findText,
        findSelector: args.findSelector,
        x: args.x,
        y: args.y,
        px: clampInt(args.px, 400, 50, 5000),
        maxScrolls: clampInt(args.maxScrolls, 40, 1, 200),
        settleMs: clampInt(args.settleMs, 120, 30, 2000),
        direction: args.direction === 'up' ? 'up' : 'down',
      }, { timeoutMs: 120000 })
    },
  },

  {
    name: 'browser_frames',
    description: `列出标签页里所有 frame，**包括跨域 iframe**。

DOM 的 querySelectorAll('iframe') 只能看到主文档里的 <iframe> 元素本身，
看不到它们内部。而 Cloudflare Turnstile、reCAPTCHA 这类验证码把真正的
控件放在跨域 iframe 里，必须用 CDP 才能看到。

返回每个 frame 的 id / url / name / 父 frame / 嵌套深度。
拿到 frame 信息后，可以用 browser_click_at 按绝对坐标点进去。${WHEN}`,
    parameters: {
      type: 'object',
      properties: {
        tabId: { type: 'number', description: '标签页 id' },
      },
      required: ['tabId'],
      additionalProperties: false,
    },
    async run(args, bridge) {
      return bridge.request('frame.list', { tabId: args.tabId }, { timeoutMs: 30000 })
    },
  },

  {
    name: 'browser_click_at',
    description: `按视口绝对坐标点击，**能穿透 iframe 边界**。

为什么需要：跨域 iframe 内部元素拿不到（同源策略），没有 ref 可点。
但 CDP 的鼠标事件是浏览器层面派发，不经过 DOM，所以能点到 iframe 里的任何位置。

用法：iframe 在主页面里的位置 + 目标在 iframe 里的位置 = 页面绝对坐标。

坐标是视口坐标（CSS px），不含滚动偏移 —— 和 element.getBoundingClientRect() 一致。${WHEN}`,
    parameters: {
      type: 'object',
      properties: {
        tabId: { type: 'number', description: '标签页 id' },
        x: { type: 'number', description: '视口坐标 X（CSS px）' },
        y: { type: 'number', description: '视口坐标 Y（CSS px）' },
        button: {
          type: 'string',
          enum: ['left', 'right', 'middle'],
          description: '鼠标键，默认 left',
        },
        double: { type: 'boolean', description: '双击' },
        clickCount: { type: 'number', description: '连续点击次数，默认 1' },
      },
      required: ['tabId', 'x', 'y'],
      additionalProperties: false,
    },
    async run(args, bridge) {
      const r = await bridge.request('tab.clickAt', {
        tabId: args.tabId,
        x: Number(args.x),
        y: Number(args.y),
        button: args.button || 'left',
        double: args.double === true,
        clickCount: clampInt(args.clickCount, 1, 1, 3),
      }, { timeoutMs: 20000 })
      return r
    },
  },

  {
    name: 'browser_eval',
    description: `在页面里执行一段 JS 表达式并拿到返回值。DOM 操作够不到时的逃生口：读页面自己的状态、调用页面内置 API、触发前端路由跳转（导航历史必须用它，chrome.tabs.update 对同页不同 query 不产生历史）。**谨慎使用**：会执行任意代码。返回值自动 JSON 化，超 2 万字符截断。${WHEN}`,
    parameters: {
      type: 'object',
      properties: {
        tabId: { type: 'number', description: '标签页 id' },
        expr: { type: 'string', description: 'JS 表达式或语句，支持 await。例：location.href 或 document.title' },
      },
      required: ['tabId', 'expr'],
      additionalProperties: false,
    },
    async run(args, bridge) {
      return bridge.request('tab.evaluate', {
        tabId: args.tabId, expr: String(args.expr || ''),
      }, { timeoutMs: 25000 })
    },
  },

  {
    name: 'browser_drag',
    description: `拖拽（CDP 真实鼠标按下→移动→释放）。用于拖拽排序、滑块验证、可视化编辑器。from/to 可以是 ref 或视口坐标。${WHEN}`,
    parameters: {
      type: 'object',
      properties: {
        tabId: { type: 'number', description: '标签页 id' },
        fromRef: { type: 'string', description: '起点元素 ref' },
        fromX: { type: 'number', description: '起点视口 X（无 fromRef 时用）' },
        fromY: { type: 'number', description: '起点视口 Y' },
        toRef: { type: 'string', description: '终点元素 ref' },
        toX: { type: 'number', description: '终点视口 X（无 toRef 时用）' },
        toY: { type: 'number', description: '终点视口 Y' },
        steps: { type: 'number', description: '中间移动步数，默认 10（越大越平滑）' },
      },
      required: ['tabId'],
      additionalProperties: false,
    },
    async run(args, bridge) {
      return bridge.request('tab.drag', {
        tabId: args.tabId,
        fromRef: args.fromRef, fromX: args.fromX, fromY: args.fromY,
        toRef: args.toRef, toX: args.toX, toY: args.toY,
        steps: args.steps,
      }, { timeoutMs: 30000 })
    },
  },

  {
    name: 'browser_mouse',
    description: `鼠标动作：move（移动）/ wheel（滚轮，CDP 真实滚动事件，和 browser_scroll 的 DOM 滚动互补）。x/y 是视口坐标。${WHEN}`,
    parameters: {
      type: 'object',
      properties: {
        tabId: { type: 'number', description: '标签页 id' },
        action: { type: 'string', enum: ['move', 'wheel'], description: '动作，默认 wheel' },
        x: { type: 'number', description: '视口 X' },
        y: { type: 'number', description: '视口 Y' },
        deltaX: { type: 'number', description: '横向滚动量（wheel）' },
        deltaY: { type: 'number', description: '纵向滚动量（wheel，负=向上）' },
      },
      required: ['tabId', 'x', 'y'],
      additionalProperties: false,
    },
    async run(args, bridge) {
      return bridge.request('tab.mouse', {
        tabId: args.tabId, action: args.action || 'wheel',
        x: args.x, y: args.y, deltaX: args.deltaX, deltaY: args.deltaY,
      }, { timeoutMs: 25000 })
    },
  },

  {
    name: 'browser_lease',
    description: `租约：给"这一轮操作新开的标签页/分组"设一个到期时间，到期自动关掉它们。**用户原有的标签永不触碰。**
用来避免跑完流程后标签栏堆一堆临时页。action: open（新建租约）/ renew（续期）/ attach（把 tab/group 挂上去）/ release（立即释放并清理）/ list（看现有租约）。${WHEN}`,
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['open', 'renew', 'attach', 'release', 'list'], description: '动作' },
        leaseId: { type: 'string', description: 'open 后拿到的 id' },
        ttlMs: { type: 'number', description: '租约时长（毫秒），默认 10 分钟，范围 5 秒~1 小时' },
        tabIds: { type: 'array', items: { type: 'number' }, description: 'attach 时要挂上的标签' },
        groupIds: { type: 'array', items: { type: 'number' }, description: 'attach 时要挂上的分组' },
        keepTabs: { type: 'boolean', description: 'release 时保留标签（只释放记录）' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    async run(args, bridge) {
      const a = String(args.action || '')
      const map = {
        open: 'lease.open', renew: 'lease.renew', attach: 'lease.attach',
        release: 'lease.release', list: 'lease.list',
      }
      const cmd = map[a]
      if (!cmd) return { ok: false, error: 'bad_args', message: `未知 action: ${a}` }
      return bridge.request(cmd, {
        leaseId: args.leaseId, ttlMs: args.ttlMs,
        tabIds: args.tabIds, groupIds: args.groupIds, keepTabs: args.keepTabs === true,
      }, { timeoutMs: 30000 })
    },
  },

  {
    name: 'browser_conn',
    description: `管理桥上的连接。多浏览器/多 profile 时会连上多条，出现"旧的连接一直挂着""某个 connId 已经失效"时用它清理。
action: list（列全部连接）/ close（关掉一个 connId）/ drop-native（让所有 native host 退出并重连）/ reap（立即清孤儿连接）。${WHEN}`,
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'close', 'drop-native', 'reap'], description: '动作' },
        connId: { type: 'string', description: 'close 时要关掉的连接 id' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    async run(args, bridge) {
      const a = String(args.action || 'list')
      if (a === 'list') {
        const st = bridge.status()
        return { ok: true, count: (st.connections || []).length, connections: st.connections }
      }
      if (a === 'close') {
        if (!args.connId) return { ok: false, error: 'bad_args', message: 'close 需要 connId' }
        return bridge.closeConn(args.connId)
      }
      if (a === 'drop-native') {
        return bridge.dropNativeHosts('manual')
      }
      if (a === 'reap') {
        return { ok: true, killed: bridge.reapOrphanSockets(0) }
      }
      return { ok: false, error: 'bad_args', message: `未知 action: ${a}` }
    },
  },

  {
    name: 'browser_navigate',
    description: `在用户浏览器里打开一个 URL。newTab=true 新建标签页（默认），否则复用指定 tabId 的标签页；导航完成后返回页面快照（title / url / 元素）。**默认后台打开，不切换你的当前标签页、不抢焦点**（要前台就给 active=true）。复用已登录会话时用它替代 web_fetch。

新开的标签会登记到隐式租约，**默认 10 分钟后自动关闭**，避免标签越堆越多占内存；想长期留着这一页就传 keepAlive=true，或用 leaseTtlMs 调整时长（1 分钟~1 小时）。${WHEN}`,
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: '完整 URL，必须带 scheme，如 https://example.com（用 back/forward/reload 时可不填）' },
        back: { type: 'boolean', description: '后退一页' },
        forward: { type: 'boolean', description: '前进一页' },
        reload: { type: 'boolean', description: '刷新当前页' },
        bypassCache: { type: 'boolean', description: 'reload 时绕过缓存' },
        tabId: { type: 'number', description: '复用这个标签页；省略且 newTab=false 时用当前活动标签页' },
        newTab: { type: 'boolean', description: '是否新开标签页，默认 true' },
        active: { type: 'boolean', description: '新标签页是否切到前台。默认 false（后台打开，不动你的焦点）' },
        waitMs: { type: 'number', description: '导航后额外等待毫秒数（等前端渲染），默认 600' },
        keepAlive: {
          type: 'boolean',
          description: '是否长期保留这个标签页。默认 false —— 插件新开的标签会登记到隐式租约，'
            + '到期（默认 10 分钟）自动关闭，避免越堆越多占内存。想留着就传 true。',
        },
        leaseTtlMs: {
          type: 'number',
          description: '隐式租约时长（毫秒），默认 600000（10 分钟），范围 1 分钟~1 小时',
        },
      },
      required: [],
      additionalProperties: false,
    },
    async run(args, bridge) {
      // ── 导航历史：不需要 url ──
      if (args.back === true || args.forward === true || args.reload === true) {
        const r = await bridge.request('tab.navigate', {
          tabId: args.tabId,
          back: args.back === true,
          forward: args.forward === true,
          reload: args.reload === true,
          bypassCache: args.bypassCache === true,
          waitMs: clampInt(args.waitMs, 600, 0, 10000),
          maxElements: args.maxElements,
        }, { timeoutMs: 40000 })
        if (r && r.ok) await autoGroup(bridge, r.tabId ?? args.tabId)
        return r
      }

      const url = String(args.url || '').trim()
      if (!/^[a-z][a-z0-9+.-]*:/i.test(url)) {
        return fail(E.badArgs, `url 需要带 scheme（如 https://example.com），收到：${url}（或用 back/forward/reload）`)
      }
      const r = await bridge.request('tab.navigate', {
        url,
        tabId: args.tabId,
        newTab: args.newTab !== false,
        active: args.active === true,
        waitMs: clampInt(args.waitMs, 600, 0, 10000),
        // 新开的标签默认纳入隐式租约，到期自动关，避免越堆越多。
        // keepAlive=true 豁免；leaseTtlMs 可调时长（1 分钟~1 小时）。
        keepAlive: args.keepAlive === true,
        leaseTtlMs: clampInt(args.leaseTtlMs, 600000, 60000, 3600000),
      }, { timeoutMs: 40000 })
      if (r && r.ok) await autoGroup(bridge, r.tabId ?? args.tabId)
      return r
    },
  },
  {
    name: 'browser_screenshot',
    description: `给标签页截图并作为图片回传（模型能直接看到）。看页面布局、验证点击结果、读图表/验证码时用。

**默认在后台截图，不切换标签页、不动你的焦点**（走 CDP Page.captureScreenshot）。
需要整页（含滚动区外内容）时传 fullPage=true —— 用 clip 区域截，不改视口、页面不重排。

**默认格式是 JPEG（quality 80）**：PNG 的 Base64 体积是 JPEG 的 3~5 倍，走 stdio + WebSocket
转发慢，回传模型更会吃光上下文。确实需要无损时显式传 format='png'。
返回里带 bytes / kb 字段，可据此判断要不要降 maxWidth。
只有 CDP 不可用时才会考察 keepForeground：false（默认）时宁可报 capture_unavailable 也不切前台。${WHEN}`,
    parameters: {
      type: 'object',
      properties: {
        tabId: { type: 'number', description: '标签页 id；省略则用当前活动标签页' },
        format: { type: 'string', enum: ['png', 'jpeg'], description: '图片格式，默认 png' },
        quality: { type: 'number', description: 'jpeg 质量 1-100，默认 80' },
        keepForeground: { type: 'boolean', description: 'CDP 截图失败时是否允许把标签页切到前台再截。默认 false（不抢焦点）' },
        fullPage: {
          type: 'boolean',
          description: '整页截图（含滚动区外内容）。默认 false 只截可视区。'
            + '原理：临时把视口设成整页高度再截一次，不拼接、不需要额外依赖。'
            + '超长页面会自动降 scale 以适应 Chrome 的纹理上限（约 16000px）。',
        },
        maxHeight: {
          type: 'number',
          description: '整页截图的高度上限（CSS px），默认 16000。超出的部分截断，返回里会标 truncated',
        },
        maxWidth: {
          type: 'number',
          description: '整页截图的宽度上限（CSS px），默认 1280。控制 Base64 体积——'
            + '超宽页面按比例缩到该宽度，避免一张图几 MB 拖慢转发、吃光上下文。',
        },
      },
      required: ['tabId'],
      additionalProperties: false,
    },
    async run(args, bridge, ctx) {
      const r = await bridge.request('tab.screenshot', {
        tabId: args.tabId,
        format: args.format === 'jpeg' ? 'jpeg' : 'png',
        quality: clampInt(args.quality, 80, 1, 100),
        keepForeground: args.keepForeground === true,
        fullPage: args.fullPage === true,
        maxHeight: clampInt(args.maxHeight, 16000, 1000, 16000),
        maxWidth: clampInt(args.maxWidth, 1280, 320, 4096),
      }, { timeoutMs: 60000 })
      if (!r.ok) return r
      await autoGroup(bridge, r.tabId ?? args.tabId)
      return attachImage(ctx, r)
    },
  },
  {
    name: 'browser_close_tabs',
    description: `关掉一个或多个标签页。只关你明确点名的 id，不动其它页面。传 tabIds 批量，或 tabId 单个。返回实际关掉了哪些（含标题）以及哪些 id 本来就不存在。${WHEN}`,
    parameters: {
      type: 'object',
      properties: {
        tabId: { type: 'number', description: '单个标签页 id' },
        tabIds: { type: 'array', items: { type: 'number' }, description: '批量，与 tabId 二选一' },
      },
      required: [],
      additionalProperties: false,
    },
    async run(args, bridge) {
      const ids = Array.isArray(args.tabIds) ? args.tabIds : (typeof args.tabId === 'number' ? [args.tabId] : [])
      if (ids.length === 0) return fail(E.badArgs, '需要 tabId 或 tabIds')
      return bridge.request('tab.close', { tabId: args.tabId, tabIds: args.tabIds }, { timeoutMs: 15000 })
    },
  },

  {
    name: 'browser_theme',
    description: `控制扩展图标主题。mode=auto 跟随系统深浅色（默认，白天蓝鲸 / 夜里纯黑）；light 强制蓝色；dark 强制黑色。系统切换时扩展会自己换，一般不用手动调。`,
    parameters: {
      type: 'object',
      properties: {
        mode: { type: 'string', enum: ['auto', 'light', 'dark'], description: '默认 auto' },
      },
      required: [],
      additionalProperties: false,
    },
    async run(args, bridge) {
      return bridge.request('theme.icon', { mode: args.mode || 'auto' }, { timeoutMs: 8000 })
    },
  },

  /* ── 标签分组：把操作过的页面归到「大肥鱼」组 ───────────────────── */

  {
    name: 'browser_fix_debugger_banner',
    description: `去掉浏览器的「XX 已开始调试此浏览器」提示。

那条提示是 Chrome 对 chrome.debugger.attach() 的强制提示，扩展 API 无法隐藏。
唯一的出口是浏览器启动参数 --silent-debugger-extension-api，
需要改快捷方式（桌面 / 开始菜单 / 任务栏）。

这个工具让原生宿主代劳：它在你本机以用户权限跑，能调 PowerShell 改 .lnk。

**改完需要完全退出浏览器再启动**，参数只在启动时读一次。

dryRun 可以只看会改什么不动手。${WHEN}`,
    parameters: {
      type: 'object',
      properties: {
        dryRun: { type: 'boolean', description: '只看会改哪些快捷方式，不实际修改' },
        restore: { type: 'boolean', description: '还原成原来的参数（用上次的备份）' },
        userShortcuts: {
          type: 'boolean',
          description: '权限不足时，在用户桌面/开始菜单建带开关的副本（不需要管理员）',
        },
      },
      required: [],
      additionalProperties: false,
    },
    async run(args, bridge) {
      const r = await bridge.requestHost('host.fix-silent-debugger', {
        dryRun: args.dryRun === true,
        restore: args.restore === true,
        userShortcuts: args.userShortcuts === true,
      }, 70000)

      if (!r || !r.ok) {
        return {
          ok: false,
          error: (r && r.error) || 'fix_failed',
          message: (r && r.message) || '修复失败',
          output: r && r.output,
          stderr: r && r.stderr,
        }
      }
      return {
        ok: true,
        exitCode: r.exitCode,
        output: r.output || '',
        hint: args.dryRun === true
          ? '这是 dry-run，没有实际修改。去掉 dryRun 再执行一次。'
          : '已修改快捷方式。请完全退出浏览器（所有窗口），再从快捷方式重新启动。',
      }
    },
  },

  {
    name: 'browser_group_ensure',
    description: `把标签页收进 Chrome 标签分组（tab group），组名默认「大肥鱼」：已有同名同色的组就复用，没有就新建再搬进去。**默认折叠**，不占标签栏位置；想看就传 collapsed: false 展开。DSH 每操作一个页面都会自动调用它，于是标签栏上能一眼看出"这些页面正在被它摆弄"。支持 tabIds 批量。${WHEN}`,
    parameters: {
      type: 'object',
      properties: {
        tabId: { type: 'number', description: '单个标签页 id' },
        tabIds: { type: 'array', items: { type: 'number' }, description: '批量，与 tabId 二选一' },
        title: { type: 'string', description: '分组名称，省略时用默认「大肥鱼」' },
        color: { type: 'string', description: '分组颜色：grey / blue / red / yellow / green / pink / purple / cyan / orange，默认 cyan' },
        collapsed: { type: 'boolean', description: '是否折叠分组。默认 true（折叠、省标签栏空间）；传 false 才展开' },
      },
      required: [],
      additionalProperties: false,
    },
    async run(args, bridge) {
      return bridge.request('group.ensure', {
        tabId: args.tabId,
        tabIds: args.tabIds,
        title: args.title || '大肥鱼',
        color: args.color || 'cyan',
        collapsed: args.collapsed !== false,
      }, { timeoutMs: 12000 })
    },
  },

  {
    name: 'browser_group_assign',
    description: `把单个标签页放进指定分组；groupId 传 -1 表示移出分组、恢复独立标签。不给 groupId 时会自动寻找或新建「大肥鱼」组。${WHEN}`,
    parameters: {
      type: 'object',
      properties: {
        tabId: { type: 'number', description: '标签页 id' },
        groupId: { type: 'number', description: '目标分组 id；-1 表示移出分组' },
        title: { type: 'string', description: '不传 groupId 时新建分组用的名称，默认「大肥鱼」' },
        color: { type: 'string', description: '新建分组时的颜色，默认 cyan' },
      },
      required: ['tabId'],
      additionalProperties: false,
    },
    async run(args, bridge) {
      return bridge.request('group.assign', {
        tabId: args.tabId,
        groupId: args.groupId,
        title: args.title || '大肥鱼',
        color: args.color || 'cyan',
      }, { timeoutMs: 12000 })
    },
  },

  {
    name: 'browser_group_list',
    description: `列出浏览器当前所有标签分组：组名、颜色、折叠状态，以及组内每个标签页。想确认「大肥鱼」组里眼下收着哪些页面就用它。${WHEN}`,
    parameters: { type: 'object', properties: {}, required: [], additionalProperties: false },
    async run(_args, bridge) {
      const agg = await bridge.requestAll('group.list', {}, 10000)
      if (!agg.ok) return agg
      // 去重：NativeHost 是转发通道，会把同一批分组再报一遍。
      // 只信扩展直连的结果，并按 groupId 去重（同一浏览器多 profile 时 groupId 也不同）。
      const seen = new Set()
      const groups = []
      for (const r of agg.results) {
        if (r.brand === 'NativeHost') continue
        const brand = r.brand || 'Unknown'
        for (const g of (Array.isArray(r.groups) ? r.groups : [])) {
          const key = `${brand}:${g.groupId}`
          if (seen.has(key)) continue
          seen.add(key)
          groups.push({ ...g, browser: brand })
        }
      }
      return {
        ok: true,
        count: groups.length,
        browsers: [...new Set(agg.results.filter((r) => r.brand !== 'NativeHost').map((r) => r.brand || 'Unknown'))],
        groups,
      }
    },
  },

  {
    name: 'browser_group_update',
    description: `改一个分组的名字 / 颜色 / 折叠状态。想把组名改成别的（比如带任务标识）就用它。${WHEN}`,
    parameters: {
      type: 'object',
      properties: {
        groupId: { type: 'number', description: '分组 id（从 browser_group_list 拿）' },
        title: { type: 'string', description: '新组名' },
        color: { type: 'string', description: '新颜色' },
        collapsed: { type: 'boolean', description: 'true 折叠 / false 展开' },
      },
      required: ['groupId'],
      additionalProperties: false,
    },
    async run(args, bridge) {
      return bridge.request('group.update', {
        groupId: args.groupId, title: args.title, color: args.color, collapsed: args.collapsed,
      }, { timeoutMs: 10000 })
    },
  },

  {
    name: 'browser_group_close',
    description: `关掉整个标签分组的全部页面。任务收尾时清场用，别拿它清用户自己的组。${WHEN}`,
    parameters: {
      type: 'object',
      properties: { groupId: { type: 'number', description: '分组 id' } },
      required: ['groupId'],
      additionalProperties: false,
    },
    async run(args, bridge) {
      return bridge.request('group.close', { groupId: args.groupId }, { timeoutMs: 15000 })
    },
  },

]

function clampInt(v, dflt, min, max) {
  const n = Number(v)
  if (!Number.isFinite(n)) return dflt
  return Math.min(max, Math.max(min, Math.round(n)))
}

/* ── 截图 → 附件（图片块）───────────────────────────────────────────── */

function parseDataUrl(u) {
  const m = /^data:([^;,]+)(;base64)?,(.*)$/s.exec(String(u || ''))
  if (!m) return null
  const mediaType = m[1]
  const isB64 = Boolean(m[2])
  const body = m[3]
  const bytes = isB64 ? Buffer.from(body, 'base64') : Buffer.from(decodeURIComponent(body), 'binary')
  return { mediaType, bytes }
}

async function attachImage(ctx, r) {
  const parsed = parseDataUrl(r.dataUrl)
  if (!parsed) {
    return fail(E.ext, '扩展没有返回可解码的截图 data URL', { result: { tabId: r.tabId } })
  }
  const mediaType = parsed.mediaType === 'image/jpeg' ? 'image/jpeg' : 'image/png'
  const base = {
    ok: true,
    tabId: r.tabId ?? null,
    title: r.title || '',
    url: r.url || '',
    bytes: parsed.bytes.byteLength,
    mediaType,
  }
  let attachments = null
  try { attachments = ctx && typeof ctx.get === 'function' ? ctx.get('attachments') : null } catch { attachments = null }
  if (attachments && typeof attachments.saveImage === 'function') {
    try {
      const ref = await attachments.saveImage({ data: new Uint8Array(parsed.bytes), mediaType, name: `browser-shot-${Date.now()}.${mediaType === 'image/png' ? 'png' : 'jpg'}` })
      return {
        ...base,
        stored: 'attachment',
        image: {
          attachmentId: String(ref.attachmentId),
          mediaType: ref.mediaType || mediaType,
          bytes: Number(ref.bytes) || parsed.bytes.byteLength,
          width: Number(ref.width) || null,
          height: Number(ref.height) || null,
        },
      }
    } catch (e) {
      base.attachError = String((e && e.message) || e)
    }
  }
  // 兜底：落盘，把路径给模型
  try {
    const dir = join(tmpdir(), 'dsh-session-bridge')
    mkdirSync(dir, { recursive: true })
    const file = join(dir, `shot-${Date.now()}.${mediaType === 'image/png' ? 'png' : 'jpg'}`)
    writeFileSync(file, parsed.bytes)
    return { ...base, stored: 'file', path: file }
  } catch (e) {
    return fail(E.ext, `截图已拿到但落盘失败：${String((e && e.message) || e)}`, base)
  }
}

/** 渲染：有 attachment 就回图片块（下一 step 模型能看），否则文本 + 路径。 */
function renderWithImage(_args, value) {
  const head = {
    ok: value.ok !== false,
    tabId: value.tabId ?? null,
    url: value.url || '',
    title: value.title || '',
    bytes: value.bytes ?? null,
    stored: value.stored || null,
    ...(value.path ? { path: value.path } : {}),
    ...(value.error ? { error: value.error, message: value.message } : {}),
  }
  const blocks = [{ type: 'text', text: JSON.stringify(head, null, 2) }]
  if (value && value.image && value.image.attachmentId) {
    blocks.push({
      type: 'image',
      attachment: {
        attachmentId: value.image.attachmentId,
        mediaType: value.image.mediaType,
        bytes: value.image.bytes,
        width: value.image.width || 1,
        height: value.image.height || 1,
      },
    })
  }
  return blocks
}

function renderJson(_args, value) {
  return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
}

/* ── 注册 ───────────────────────────────────────────────────────────── */

function registerTools(ctx, bridge) {
  const disposers = []
  // 品牌路由包装：工具参数里的 browser 决定命令发给谁
  // （"chrome" / "qqbrowser" / "edge" / "auto"）。
  // 这是为了解决"扩展同时装在 Chrome 和 QQ浏览器里，命令发错人"的问题。
  const scoped = (args) => {
    const b = args && args.browser
    if (!b || String(b).toLowerCase() === 'auto') return bridge
    const brand = String(b).toLowerCase() === 'qq' ? 'qqbrowser' : String(b).toLowerCase()
    const origReq = bridge.request.bind(bridge)
    const origAll = bridge.requestAll ? bridge.requestAll.bind(bridge) : null
    return {
      status: () => bridge.status(),
      request: (cmd, params, opts = {}) => origReq(cmd, params, { ...opts, brand }),
      // ── 必须一并转发 requestAll ──
      // 某些工具（browser_tabs / browser_windows / browser_group_list）
      // 用 requestAll 合并所有浏览器。原来这个包装只给了 request，
      // 所以带 browser 参数调用就报 "bridge.requestAll is not a function"。
      requestAll: origAll
        ? (cmd, params, timeoutMs) => origAll(cmd, params, timeoutMs, brand)
        : async () => ({ ok: false, error: E.ext, message: 'requestAll 不可用' }),
      codeFresh: bridge.codeFresh ? bridge.codeFresh.bind(bridge) : undefined,
    }
  }


  if (!ctx.tools || typeof ctx.tools.register !== 'function') return
  for (const spec of TOOL_SPECS) {
    try {
      // 统一注入 browser 参数（不用逐个 spec 改）
      const params = spec.parameters && typeof spec.parameters === 'object'
        ? { ...spec.parameters, properties: { ...(spec.parameters.properties || {}) } }
        : { type: 'object', properties: {} }
      if (!params.properties.browser && spec.name !== 'browser_status') {
        params.properties.browser = {
          type: 'string',
          enum: ['auto', 'chrome', 'qqbrowser', 'edge'],
          description: '在哪个浏览器里执行。默认 auto（谁连着用谁；两个都连着时可能选错）。想锁定 Chrome 就传 chrome',
        }
      }
      const dispose = ctx.tools.register({
        name: spec.name,
        description: spec.description,
        parameters: params,
        output: {
          schema: OUT_OBJECT,
          render: spec.name === 'browser_screenshot' ? renderWithImage : renderJson,
        },
        async execute(args) {
          try {
            const a = args || {}
            const r = await spec.run(a, scoped(a), ctx)
            return r && typeof r === 'object' ? r : { ok: false, error: E.ext, message: 'empty result' }
          } catch (e) {
            return fail(E.ext, String((e && e.message) || e))
          }
        },
      })
      // 收集起来，重载时手动注销（tools.register 的 disposer 挂在 fiber 上，
      // 但动态 import 换模块不会触发 fiber 的 dispose，所以要自己管）。
      if (typeof dispose === 'function') registeredToolDisposers.push(dispose)
    } catch (e) {
      console.warn('[session-bridge] register tool failed:', spec.name, e && e.message)
    }
  }
}

function registerPrompt(ctx, bridge) {
  const section = {
    name: 'session-bridge',
    // 排在 computer-use 之后（数字大 = 更靠后）。
    // 提示词里已经写明「浏览器操作优先 browser_*」，这里靠后不影响那条指令被看到。
    order: 5400,
    content: () => [
      '## 浏览器操控（browser_* 工具）',
      '',
      `本机装了浏览器桥（ws://${HOST}:${bridge.port}）：DSH 可以操控用户**自己**的 Chrome/Edge/QQ浏览器，复用其已登录状态。`,
      '',
      '### ★ 操作浏览器只用 browser_*，不要用 cu_*',
      '',
      '凡是目标是**网页内容**（打开网站、点链接、填表单、读页面、截图网页），一律走 browser_*。',
      '理由：browser_* 走扩展注入 + CDP，不移动鼠标、不抢焦点、能直接读 DOM；',
      'cu_* 是给**非浏览器**的桌面程序（记事本、资源管理器、微信、设置面板）用的，它靠截屏+坐标点，',
      '在浏览器上既慢又容易点错，还会抢走用户正在看的窗口。',
      '',
      '判断口诀：',
      '- 目标在浏览器标签页里 → browser_*',
      '- 目标是一个独立的桌面程序窗口 → cu_*',
      '- 拿不准 → 先 browser_windows 看看目标是不是浏览器；是就用 browser_*',
      '',
      '### 标准循环',
      '',
      'browser_status 看扩展是否连上 → browser_windows 确认目标浏览器 → browser_tabs 挑标签页',
      '→ browser_snapshot 拿 ref → browser_click / browser_type 操作 → browser_screenshot 看结果。',
      '',
      '多浏览器时：browser_windows 列出所有窗口（Chrome/Edge/QQ浏览器各带自己的 windowId），',
      '把 browser 参数设成目标品牌（chrome / edge / qqbrowser），标签页路由会自动精确送达。',
      '**不要为了"专心操作一个浏览器"去关掉别的浏览器** —— 三个可以同时连着互不干扰。',
      '',
      '只读一个公开网页的正文时用 web_fetch；需要登录态、要点击填表、要看到页面渲染时才走 browser_*。',
      '',
      `扩展目录：${EXT_DIR}`,
      '桥报 extension_disconnected / available=false 时，让用户到 chrome://extensions（Edge 是 edge://extensions）打开开发者模式，点"加载已解压的扩展程序"，选上面这个目录；然后重试。',
      '桥不做坐标换算：优先用 snapshot 给的 ref；只有 ref 拿不到时才用 x/y。',
    ].join('\n'),
  }
  for (const holder of [ctx, ctx && ctx.systemPrompt && ctx.systemPrompt.ctx]) {
    try {
      if (holder && holder.systemPrompt && typeof holder.systemPrompt.section === 'function') {
        holder.systemPrompt.section(section)
        return
      }
    } catch { /* 试下一个宿主 */ }
  }
}

/* ── 插件入口 ───────────────────────────────────────────────────────── */

export function apply(ctx, config = {}) {
  const logger = (ctx && ctx.logger) || console
  const log = {
    info: (...a) => { try { (logger.info || console.log).apply(logger, a) } catch { /* ignore */ } },
    warn: (...a) => { try { (logger.warn || console.warn).apply(logger, a) } catch { /* ignore */ } },
  }
  const bridge = new Bridge(log)

  // ── 关键：先把这一代实例挂到 globalThis，再注册工具 ──
  // 工具收到的是 liveBridge 代理而不是真实例，这样热重载之后
  // 已注册的旧工具也会打到新的、活着的桥上。
  try {
    const prev = globalThis.__dshBrowserBridge
    if (prev && prev !== bridge && typeof prev.stop === 'function') prev.stop()
  } catch { /* 旧实例坏了也要继续 */ }
  globalThis.__dshBrowserBridge = bridge

  registerTools(ctx, liveBridge(bridge))
  registerPrompt(ctx, liveBridge(bridge))

  // 启动 WS（异步，失败不阻塞宿主启动）
  const port = clampInt(config && config.port, DEFAULT_PORT, 1024, 65535)
  Promise.resolve()
    .then(() => bridge.start(port))
    .catch((e) => { bridge.lastError = String((e && e.message) || e); log.warn('[session-bridge] start failed:', bridge.lastError) })

  if (ctx && typeof ctx.effect === 'function') {
    try { ctx.effect(() => () => bridge.stop()) } catch { /* ignore */ }
  }
  if (ctx && typeof ctx.on === 'function') {
    try { ctx.on('dispose', () => bridge.stop()) } catch { /* ignore */ }
  }

  // globalThis 接管已在上面 registerTools 之前完成

  // ── 自热重载 ──
  // cordis 的 fiber.restart() 会 dispose 再重新 apply，等于"只重启这个插件"。
  // 改完 index.js 调一次就生效，不用重启整个 DSH。
  // 不同 cordis 版本字段名不同，都试一遍。
  const fiber = ctx && (ctx.fiber || (ctx.scope && ctx.scope.fiber) || ctx)
  if (fiber && typeof fiber.restart === 'function') {
    globalThis.__dshBrowserBridgeRestart = async () => {
      try {
        await fiber.restart()
        return { ok: true }
      } catch (e) {
        return { ok: false, error: String((e && e.message) || e) }
      }
    }
  } else {
    globalThis.__dshBrowserBridgeRestart = async () => ({
      ok: false,
      error: 'fiber.restart 不可用，需要重启 DSH',
    })
  }
}

export const _internals = {
  Bridge, parseDataUrl, attachImage, TOOL_SPECS, E,
  // 安全闸的内部函数，供 test/safety.mjs 验证
  rememberSnapshot, checkSnapshotFresh, verifySnapshotUrl,
  snapshotsForTest: () => snapshots,
}
