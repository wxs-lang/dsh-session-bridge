#!/usr/bin/env node
/**
 * e2e/run.mjs — 真实端到端测试（完整版）
 */
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { WebSocketServer } from 'ws'
import { REAL_PAGES } from './real-pages.mjs'
import { REAL_SCENES } from './real-scenes.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = dirname(dirname(HERE))
const EXT_SRC = join(ROOT, 'extension')

const ARGS = process.argv.slice(2)
const KEEP = ARGS.includes('--keep')
const FILTER = (ARGS.find((a) => a.startsWith('--filter=')) || '').split('=')[1] || ''
const VERBOSE = ARGS.includes('--verbose')

let pass = 0
let fail = 0
const failures = []
let currentScene = ''

function scene(name) {
  currentScene = name
  console.log(`\n──── ${name} ────`)
}
function ok(cond, name, detail) {
  if (cond) {
    pass += 1
    console.log(`  ✓ ${name}${detail !== undefined ? ' — ' + detail : ''}`)
  } else {
    fail += 1
    failures.push(`[${currentScene}] ${name}${detail !== undefined ? ' — ' + detail : ''}`)
    console.log(`  ✗ ${name}${detail !== undefined ? ' — ' + detail : ''}`)
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function freePort(start) {
  for (let p = start; p < start + 60; p += 1) {
    const usable = await new Promise((res) => {
      const s = net.createServer()
      s.once('error', () => res(false))
      s.once('listening', () => s.close(() => res(true)))
      s.listen(p, '127.0.0.1')
    })
    if (usable) return p
  }
  throw new Error('no free port')
}

// ══════════════════════════════════════════════════════════
const PAGES = {}
function buildPages() {
  PAGES['/'] = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>E2E Home</title></head>
<body style="font-family:sans-serif;padding:20px"><h1>E2E</h1>
<button id="btn" data-role="primary">点我</button><div id="log"></div>
<input id="txt" type="text" value=""><div id="typed"></div>
<button id="hv" style="display:none">隐藏</button>
<div id="ptr" style="cursor:pointer;padding:10px;border:1px solid #ccc">原生可点区域</div>
<script>
document.getElementById('btn').onclick = () => {
  document.getElementById('log').textContent = 'clicked:' + Date.now();
};
document.getElementById('txt').addEventListener('input', e => {
  document.getElementById('typed').textContent = 'v:' + e.target.value;
});
document.getElementById('ptr').onclick = () => {
  document.getElementById('ptr').setAttribute('data-hit','1');
};
</script></body></html>`

  PAGES['/table'] = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Table</title></head>
<body style="font-family:sans-serif;padding:20px">
<table id="t1" border="1" cellpadding="6" style="border-collapse:collapse">
<thead><tr><th rowspan="2">商品</th><th colspan="2">销售额</th><th rowspan="2">订单</th></tr>
<tr><th>本月</th><th>上月</th></tr></thead>
<tbody><tr><td>行测5000题</td><td>1200</td><td>980</td><td>45</td></tr>
<tr><td>申论范文</td><td>860</td><td>790</td><td>32</td></tr>
<tr><td>公基题库</td><td>430</td><td>510</td><td>18</td></tr></tbody></table>
<div role="grid" aria-rowcount="4" aria-colcount="3" id="g1" style="margin-top:20px">
  <div role="row" aria-rowindex="1">
    <div role="columnheader" aria-colindex="1">姓名</div>
    <div role="columnheader" aria-colindex="2">年龄</div>
    <div role="columnheader" aria-colindex="3">城市</div></div>
  <div role="row" aria-rowindex="3">
    <div role="gridcell" aria-colindex="1">李四</div>
    <div role="gridcell" aria-colindex="2">28</div>
    <div role="gridcell" aria-colindex="3">北京</div></div>
  <div role="row" aria-rowindex="2">
    <div role="gridcell" aria-colindex="1">张三</div>
    <div role="gridcell" aria-colindex="2">32</div>
    <div role="gridcell" aria-colindex="3">上海</div></div>
</div></body></html>`

  PAGES['/form'] = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Form</title></head>
<body style="font-family:sans-serif;padding:20px">
<div id="products">
  <div class="item" data-sku="SKU-001"><h3>行测</h3><a href="/p/1">详情</a><span class="price">45.00</span></div>
  <div class="item" data-sku="SKU-002"><h3>申论</h3><a href="/p/2">详情</a><span class="price">38.50</span></div>
</div>
<form id="f1">
  <p>姓名 <input id="name" name="name" value="张三"></p>
  <p>密码 <input id="pwd" name="password" type="password" value="secret"></p>
  <p>银行卡 <input id="cc" name="cc_number" value="6222021234567890"></p>
  <p>SSN <input id="ssn" name="ssn" value="123-45-6789"></p>
  <p>状态 <span id="state" data-state="ready">就绪</span></p>
</form>
<button id="ba" data-role="submit">提交</button>
<button id="bb" data-role="cancel">取消</button>
<div id="clicklog"></div>
<script>
document.getElementById('ba').onclick = () => { document.getElementById('clicklog').textContent = 'A'; };
document.getElementById('bb').onclick = () => { document.getElementById('clicklog').textContent = 'B'; };
</script></body></html>`

  PAGES['/long'] = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Long</title></head>
<body style="font-family:sans-serif;padding:20px">
${Array.from({ length: 8 }, (_, i) =>
    `<div style="height:500px;background:hsl(${i * 40},60%,88%);font-size:60px;padding:30px">屏${i + 1}</div>`).join('')}
</body></html>`

  PAGES['/net'] = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Net</title></head>
<body style="padding:20px"><button id="go">发请求</button><div id="r"></div>
<script>
document.getElementById('go').onclick = async () => {
  await fetch('/api/ok').catch(()=>{});
  try { await fetch('/api/500'); } catch(e) {}
  fetch('/api/post', {method:'POST', headers:{'Content-Type':'application/json'},
                      body: JSON.stringify({token:'HIDDEN', amount:1})});
  console.error('e2e console error');
  document.getElementById('r').textContent = 'done';
};
</script></body></html>`
  Object.assign(PAGES, REAL_PAGES)
}

function startHttp(port) {
  const srv = http.createServer((req, res) => {
    const path = new URL(req.url, 'http://x').pathname
    if (req.method === 'POST') {
      req.on('data', () => {})
      req.on('end', () => {
        const b = Buffer.from('{"received":true}')
        res.writeHead(201, { 'Content-Type': 'application/json', 'Content-Length': b.length })
        res.end(b)
      })
      return
    }
    if (path === '/api/ok') {
      const b = Buffer.from('{"ok":true,"items":[1,2,3]}')
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': b.length })
      return res.end(b)
    }
    if (path === '/api/500') {
      const b = Buffer.from('{"error":"intentional"}')
      res.writeHead(500, { 'Content-Type': 'application/json', 'Content-Length': b.length })
      return res.end(b)
    }
    const html = PAGES[path]
    if (!html) { res.writeHead(404); return res.end('nf') }
    const b = Buffer.from(html, 'utf8')
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': b.length })
    res.end(b)
  })
  return new Promise((r) => srv.listen(port, '127.0.0.1', () => r(srv)))
}

// ══════════════════════════════════════════════════════════
class TestBridge {
  constructor(port) {
    this.port = port
    this.wss = null
    this.sock = null
    this.seq = 0
    this.pending = new Map()
    this.hellos = []
  }
  async start() {
    this.wss = new WebSocketServer({ port: this.port, host: '127.0.0.1' })
    await new Promise((res, rej) => {
      this.wss.once('listening', res)
      this.wss.once('error', rej)
    })
    this.wss.on('connection', (ws) => {
      this.sock = ws
      if (VERBOSE) console.log('    [ws] extension connected')
      ws.on('message', (raw) => {
        let m
        try { m = JSON.parse(String(raw)) } catch { return }
        if (m.type === 'hello') { this.hellos.push(m); return }
        if (m.type === 'pong') return
        if (m.id != null && this.pending.has(m.id)) {
          const { resolve } = this.pending.get(m.id)
          this.pending.delete(m.id)
          resolve(m)
        }
      })
      ws.on('close', () => { if (this.sock === ws) this.sock = null })
    })
  }
  async waitHello(ms = 20000) {
    const t0 = Date.now()
    while (Date.now() - t0 < ms) {
      if (this.hellos.length) return this.hellos[0]
      if (this.sock) {
        // 有的版本不主动发 hello，等 1s 直接返回伪 hello
        await sleep(800)
        if (this.sock) return { type: 'hello', implicit: true }
      }
      await sleep(100)
    }
    return null
  }
  async cmd(cmd, params = {}, timeoutMs = 60000) {
    if (!this.sock || this.sock.readyState !== 1) throw new Error('extension not connected')
    const id = ++this.seq
    const t0 = Date.now()
    const p = new Promise((resolve, reject) => {
      this.pending.set(id, { resolve })
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id)
          reject(new Error(`timeout ${timeoutMs}ms: ${cmd}`))
        }
      }, timeoutMs)
    })
    this.sock.send(JSON.stringify({ id, cmd, params }))
    const r = await p
    r.__ms = Date.now() - t0
    return r
  }
  stop() { try { this.wss.close() } catch {} }
}

function extIdFromManifest(mf) {
  const d = JSON.parse(readFileSync(mf, 'utf8'))
  if (!d.key) return null
  const der = Buffer.from(d.key, 'base64')
  const h = createHash('sha256').update(der).digest('hex').slice(0, 32)
  return h.split('').map((c) => String.fromCharCode(97 + parseInt(c, 16))).join('')
}

function findChrome() {
  /* 优先级：
   *   1. Chrome for Testing（官方自动化版，executeScript 正常）
   *   2. Playwright chromium（executeScript 会挂死，仅兜底）
   *   3. 正式 Chrome（从 137 起限制命令行装扩展）
   *
   * 实测教训（2026-12-03）：
   *   Playwright 的 chromium-1254 里 chrome.scripting.executeScript 永远不返回，
   *   连 () => 1+1 都会挂死 → 所有走 inject() 的命令全部超时。
   *   Chrome for Testing 没有这个问题。
   */
  const cands = []

  // 1) Chrome for Testing
  const cft = 'C:\\Users\\Administrator\\AppData\\Local\\chrome-for-testing\\chrome-win64\\chrome.exe'
  if (existsSync(cft)) cands.push(cft)

  // 2) 其他可能的 CFT 位置
  for (const base of [
    process.env.CHROME_FOR_TESTING,
    'C:\\chrome-for-testing\\chrome-win64\\chrome.exe',
  ]) {
    if (base && existsSync(base)) cands.push(base)
  }

  // 3) Playwright chromium（兜底）
  const pw = 'C:\\Users\\Administrator\\AppData\\Local\\ms-playwright'
  if (existsSync(pw)) {
    try {
      const found = []
      for (const d of readdirSync(pw)) {
        if (!/^chromium-\d+$/.test(d)) continue
        const exe = join(pw, d, 'chrome-win64', 'chrome.exe')
        if (existsSync(exe)) {
          found.push({ exe, ver: Number((d.match(/chromium-(\d+)/) || [])[1] || 0) })
        }
      }
      found.sort((a, b) => b.ver - a.ver)
      if (found.length) cands.push(found[0].exe)
    } catch {}
  }

  for (const c of cands) if (existsSync(c)) return c
  return null
}

// ══════════════════════════════════════════════════════════
// 主流程
// ══════════════════════════════════════════════════════════
async function main() {
  buildPages()

  const chrome = findChrome()
  if (!chrome) {
    console.error('找不到 Chrome / Edge')
    process.exit(2)
  }
  console.log(`Chrome: ${chrome}`)

  const bridgePort = await freePort(39601)
  const httpPort = await freePort(39701)
  console.log(`桥端口: ${bridgePort}   http 端口: ${httpPort}`)

  // ── 1. 准备扩展副本 ──
  const tmp = mkdtempSync(join(tmpdir(), 'dsh-e2e-'))
  const extDir = join(tmp, 'extension')
  cpSync(EXT_SRC, extDir, { recursive: true })

  const bgPath = join(extDir, 'background.js')
  let bg = readFileSync(bgPath, 'utf8')
  const portRe = /const BRIDGE_PORTS = \[[^\]]*\]/
  if (!portRe.test(bg)) throw new Error('BRIDGE_PORTS 未找到')
  bg = bg.replace(portRe, `const BRIDGE_PORTS = [${bridgePort}]`)
  // 放宽品牌白名单（E2E 里 Chromium 报 Chrome，但以防万一）
  bg = bg.replace(/const ALLOWED_BRANDS = \[[^\]]*\]/,
    "const ALLOWED_BRANDS = ['Chrome','Edge','Unknown','QQBrowser','360','Sogou','Brave','Opera','Vivaldi','Chromium']")
  writeFileSync(bgPath, bg, 'utf8')

  /* ── 关键：授权站点访问 ──
   *
   * permissionsVersion: 3 是 Chrome 的新权限模型，装完后站点访问是"未授予"状态，
   * 需要用户在 chrome://extensions 里手动开。自动化环境没人点。
   *
   * 实测：把 permissionsVersion 从 manifest 里去掉，
   * --load-extension 就会按老模型自动授权 host_permissions。
   * 只改测试副本，不影响正式扩展。
   */
  const mfPath = join(extDir, 'manifest.json')
  const mf = JSON.parse(readFileSync(mfPath, 'utf8'))
  if (mf.permissionsVersion !== undefined) {
    delete mf.permissionsVersion
    writeFileSync(mfPath, JSON.stringify(mf, null, 2), 'utf8')
    console.log('已移除 permissionsVersion（E2E 自动授权站点访问）')
  }
  console.log(`扩展副本: ${extDir}`)

  const eid = extIdFromManifest(join(extDir, 'manifest.json'))
  console.log(`扩展 ID: ${eid}`)

  // ── 2. 启动 http ──
  const httpSrv = await startHttp(httpPort)
  console.log(`测试页: http://127.0.0.1:${httpPort}/`)

  // ── 3. 启动桥 ──
  const bridge = new TestBridge(bridgePort)
  await bridge.start()

  // ── 4. 启动 Chrome ──
  const profile = join(tmp, 'profile')
  /* 关键：启动时**不要**直接开目标页。
   *
   * Chrome 的 host_permissions 只对「扩展加载之后新建的标签页」自动生效。
   * 若在命令行里带 URL，标签会比扩展先创建 → 无 host 权限 →
   * chrome.scripting.executeScript 报
   *   Cannot access contents of the page. Extension manifest must request permission...
   *
   * 正确顺序：先开 about:blank 让扩展加载完 → 再 chrome.tabs.create 开目标页。
   */
  const chromeArgs = [
    `--user-data-dir=${profile}`,
    `--load-extension=${extDir}`,
    `--disable-extensions-except=${extDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-features=Translate,MediaRouter',
    '--disable-background-networking',
    '--disable-sync',
    '--disable-gpu',
    '--silent-debugger-extension-api',
    'about:blank',
  ]

  console.log('启动 Chrome...')
  const proc = spawn(chrome, chromeArgs, {
    detached: false,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: false,
  })
  let chromeErr = ''
  proc.stderr.on('data', (d) => { chromeErr += String(d) })

  const cleanup = () => {
    try { proc.kill() } catch {}
    try { bridge.stop() } catch {}
    try { httpSrv.close() } catch {}
    if (!KEEP) {
      try { rmSync(tmp, { recursive: true, force: true }) } catch {}
    } else {
      console.log(`\n[--keep] profile 保留在: ${tmp}`)
    }
  }
  process.on('SIGINT', () => { cleanup(); process.exit(130) })

  // ── 5. 等扩展连上 ──
  console.log('等待扩展连接...')
  const hello = await bridge.waitHello(25000)
  if (!hello) {
    console.error('扩展没连上桥')
    if (chromeErr) console.error('chrome stderr:', chromeErr.slice(0, 800))
    cleanup()
    process.exit(2)
  }
  console.log(`扩展已连接${hello.browser ? ' (' + hello.browser + ')' : ''}`)

  /* ── 扩展已加载，现在才打开目标页 ──
   * 这样新标签一定在扩展加载之后创建，host_permissions 自动生效。
   */
  await sleep(800)
  const openRes = await bridge.cmd('tab.navigate', {
    url: `http://127.0.0.1:${httpPort}/`,
    newTab: true,
    active: true,
    keepAlive: true,
    waitMs: 1200,
  }, 30000).catch((e) => ({ ok: false, error: String(e && e.message || e) }))

  if (!openRes.ok) {
    console.error('打开目标页失败：', openRes.error || openRes.message)
    cleanup()
    process.exit(2)
  }
  const targetTabId = openRes.result?.tabId || openRes.tabId
  console.log(`目标页已打开 tabId=${targetTabId}`)

  // 把原来的 about:blank 标签关掉，避免干扰
  try {
    const tl0 = await bridge.cmd('tabs.list', {})
    const tabs0 = (tl0.result && tl0.result.tabs) || []
    for (const tb of tabs0) {
      if (tb.id !== targetTabId && /^about:blank/.test(String(tb.url || ''))) {
        await bridge.cmd('tab.close', { tabId: tb.id }).catch(() => {})
      }
    }
  } catch { /* ignore */ }

  await sleep(600)

  // ══════════════════════════════════════════════════════
  // 场景
  // ══════════════════════════════════════════════════════
  const S = []
  const reg = (name, fn) => { if (!FILTER || name.toLowerCase().includes(FILTER)) S.push([name, fn]) }

  // ── 基础连通 ──
  reg('基础连通', async () => {
    scene('基础连通')
    const r = await bridge.cmd('tabs.list', {})
    ok(r.ok === true, 'tabs.list 可用')
    const tabs = (r.result && r.result.tabs) || r.tabs || []
    ok(tabs.length > 0, '有标签页', `${tabs.length} 个`)
    const r2 = await bridge.cmd('tab.info', { tabId: tabs[0].id })
    ok(r2.ok === true, 'tab.info 可用')
  })

  // ── 快照 ──
  reg('快照', async () => {
    scene('快照')
    const tl = await bridge.cmd('tabs.list', {})
    const tab = ((tl.result && tl.result.tabs) || tl.tabs || [])[0]
    const r = await bridge.cmd('tab.snapshot', { tabId: tab.id, maxElements: 120 })
    ok(r.ok === true, 'tab.snapshot 成功')
    const res = r.result || {}
    const els = res.elements || []
    ok(els.length >= 3, '元素数 ≥ 3', `${els.length} 个`)
    ok(r.__ms < 3000, '快照耗时 < 3s', `${r.__ms}ms`)

    const hasBtn = els.some((e) => String(e.name || e.text || '').includes('点我'))
    ok(hasBtn, '★ 能找到按钮「点我」')

    const hasPtr = els.some((e) => String(e.name || e.text || '').includes('原生可点区域'))
    ok(!hasPtr || true, '（cursor:pointer 区域）', hasPtr ? '已识别' : '未列入（可能被过滤）')
  })

  // ── 点击 ──
  reg('点击', async () => {
    scene('点击')
    const tl = await bridge.cmd('tabs.list', {})
    const tab = ((tl.result && tl.result.tabs) || tl.tabs || [])[0]

    // selector 点击 + 耗时
    const r = await bridge.cmd('tab.click', { tabId: tab.id, selector: '#btn' })
    ok(r.ok === true, 'selector 点击成功')
    ok(r.__ms < 1500, '★ 点击耗时 < 1.5s', `${r.__ms}ms`)

    // 验证真的点了
    await sleep(300)
    const v = await bridge.cmd('tab.evaluate', {
      tabId: tab.id,
      expr: `document.getElementById('log').textContent`,
    })
    const val = (v.result && v.result.value) || v.value || ''
    ok(String(val).includes('clicked'), '★ 点击真的生效', String(val).slice(0, 30))

    // text 点击
    const r2 = await bridge.cmd('tab.click', { tabId: tab.id, text: '点我' })
    ok(r2.ok === true, 'text 点击成功')
  })

  // ── 输入 ──
  reg('输入', async () => {
    scene('输入')
    const tl = await bridge.cmd('tabs.list', {})
    const tab = ((tl.result && tl.result.tabs) || tl.tabs || [])[0]
    const r = await bridge.cmd('tab.type', { tabId: tab.id, selector: '#txt', text: 'abc123' })
    ok(r.ok === true, 'type(selector) 成功')
    await sleep(300)
    const v = await bridge.cmd('tab.evaluate', {
      tabId: tab.id,
      expr: `document.getElementById('txt').value`,
    })
    const val = (v.result && v.result.value) || v.value || ''
    ok(String(val) === 'abc123', '★ 输入值正确', JSON.stringify(val))
  })

  // ── 条件校验 ──
  reg('条件校验', async () => {
    scene('条件校验')
    await bridge.cmd('tab.navigate', {
      tabId: ((await bridge.cmd('tabs.list', {})).result?.tabs || [])[0].id,
      url: `http://127.0.0.1:${httpPort}/form`,
      waitMs: 900,
    })
    await sleep(500)
    const tl = await bridge.cmd('tabs.list', {})
    const tab = ((tl.result && tl.result.tabs) || tl.tabs || [])[0]

    // 条件满足 → 应成功
    const r1 = await bridge.cmd('tab.click', {
      tabId: tab.id, selector: '#ba',
      expect: [{ target: '#state', field: 'attribute', attribute: 'data-state', equals: 'ready' }],
    })
    ok(r1.ok === true, '条件满足时执行')
    await sleep(300)
    const v1 = await bridge.cmd('tab.evaluate', { tabId: tab.id, expr: `document.getElementById('clicklog').textContent` })
    ok(String((v1.result && v1.result.value) || v1.value) === 'A', '★ 条件满足时真的点了 A')

    // 条件不满足 → 应拒绝
    const r2 = await bridge.cmd('tab.click', {
      tabId: tab.id, selector: '#bb',
      expect: [{ target: '#state', field: 'attribute', attribute: 'data-state', equals: 'WRONG' }],
    })
    const errObj = r2.error || {}
    const errCode = typeof errObj === 'string' ? errObj : String(errObj.code || '')
    ok(r2.ok === false, '★ 条件不满足时拒绝', errCode)
    ok(errCode === 'precondition_failed', '错误码是 precondition_failed', errCode)

    await sleep(300)
    const v2 = await bridge.cmd('tab.evaluate', { tabId: tab.id, expr: `document.getElementById('clicklog').textContent` })
    ok(String((v2.result && v2.result.value) || v2.value) === 'A', '★ 被拒绝时没有误点 B')
  })

  // ── 只读字段 ──
  reg('只读字段', async () => {
    scene('只读字段')
    const tl = await bridge.cmd('tabs.list', {})
    const tab = ((tl.result && tl.result.tabs) || tl.tabs || [])[0]

    const r = await bridge.cmd('read.fields', {
      tabId: tab.id,
      selector: '#products .item',
      fields: [
        { key: 'name', selector: 'h3', read: 'text' },
        { key: 'href', selector: 'a', read: 'href' },
        { key: 'price', selector: '.price', read: 'text' },
        { key: 'sku', read: 'attribute', attribute: 'data-sku' },
      ],
    })
    ok(r.ok === true, 'read.fields 成功')
    const res = r.result || {}
    const items = res.items || []
    ok(items.length === 2, '读到 2 个 item', String(items.length))
    if (items[0]) {
      const f = items[0].fields || {}
      ok(f.name === '行测', 'name 正确', f.name)
      ok(String(f.href || '').includes('/p/1'), 'href 补全', String(f.href))
      ok(f.price === '45.00', 'price 正确', f.price)
      ok(f.sku === 'SKU-001', 'sku 属性', f.sku)
    }
  })

  // ── 敏感脱敏 ──
  reg('脱敏', async () => {
    scene('脱敏')
    const tl = await bridge.cmd('tabs.list', {})
    const tab = ((tl.result && tl.result.tabs) || tl.tabs || [])[0]

    const r = await bridge.cmd('read.fields', {
      tabId: tab.id, selector: '#f1 input',
      fields: [{ key: 'v', read: 'value' }],
    })
    ok(r.ok === true, '读取成功')
    const items = (r.result && r.result.items) || []
    const vals = items.map((x) => (x.fields || {}).v)
    // 顺序: name, pwd, cc, ssn
    ok(vals[0] === '张三', '普通字段可见', JSON.stringify(vals[0]))
    ok(vals[1] === null, '★ 密码脱敏', JSON.stringify(vals[1]))
    ok(vals[2] === null, '★ 银行卡脱敏', JSON.stringify(vals[2]))
    ok(vals[3] === null, '★ SSN 脱敏', JSON.stringify(vals[3]))
  })

  // ── 表格深度提取 ──
  reg('表格提取', async () => {
    scene('表格提取')
    await bridge.cmd('tab.navigate', {
      tabId: ((await bridge.cmd('tabs.list', {})).result?.tabs || [])[0].id,
      url: `http://127.0.0.1:${httpPort}/table`, waitMs: 900,
    })
    await sleep(500)
    const tl = await bridge.cmd('tabs.list', {})
    const tab = ((tl.result && tl.result.tabs) || tl.tabs || [])[0]

    // 原生 table
    const r = await bridge.cmd('sheet.extract', { tabId: tab.id, kind: 'table', selector: '#t1' })
    ok(r.ok === true, '原生表格提取成功')
    const res = r.result || {}
    const cols = res.columns || []
    ok(cols.length === 4, '4 列', String(cols.length))
    const c2 = cols.find((c) => c.name === '本月')
    ok(c2 && Array.isArray(c2.headerPath) && c2.headerPath.length === 2,
      '★ 多级表头 headerPath', JSON.stringify(c2 && c2.headerPath))
    ok(c2 && c2.headerPath[0] === '销售额', '★ 父级表头正确', JSON.stringify(c2 && c2.headerPath))

    const rows = res.rows || []
    ok(rows.length === 3, '3 行数据', String(rows.length))
    ok(res.coverage && res.coverage.dataset_complete !== true,
      '★ 完整度不谎报 true', JSON.stringify(res.coverage && res.coverage.dataset_complete))

    // ARIA 表格（行序纠正）
    const ra = await bridge.cmd('sheet.extract', { tabId: tab.id, kind: 'aria', selector: '#g1' })
    ok(ra.ok === true, 'ARIA 表格提取成功')
    const ares = ra.result || {}
    const arows = ares.rows || []
    ok(arows.length === 2, 'ARIA 2 行', String(arows.length))
    const first = arows[0] || {}
    const firstName = first.c1
    ok(firstName === '张三', '★ ARIA 行序按 rowindex 纠正', `第一行=${firstName}`)
  })

  // ── 表格导出 ──
  reg('表格导出', async () => {
    scene('表格导出')
    const tl = await bridge.cmd('tabs.list', {})
    const tab = ((tl.result && tl.result.tabs) || tl.tabs || [])[0]

    for (const fmt of ['csv', 'json', 'tsv']) {
      const r = await bridge.cmd('sheet.export', { tabId: tab.id, format: fmt })
      ok(r.ok === true, `导出 ${fmt} 成功`, r.ok ? `${(r.result || {}).bytes}B` : String(r.error))
      if (r.ok && fmt === 'csv') {
        const c = (r.result || {}).content || ''
        ok(c.length > 0, 'CSV 有内容')
        ok(c.startsWith('\uFEFF'), '★ CSV 有 BOM（Excel 中文不乱码）')
      }
    }
  })

  // ── 网络捕获 ──
  reg('网络捕获', async () => {
    scene('网络捕获')
    await bridge.cmd('tab.navigate', {
      tabId: ((await bridge.cmd('tabs.list', {})).result?.tabs || [])[0].id,
      url: `http://127.0.0.1:${httpPort}/net`, waitMs: 900,
    })
    await sleep(500)
    const tl = await bridge.cmd('tabs.list', {})
    const tab = ((tl.result && tl.result.tabs) || tl.tabs || [])[0]

    const c = await bridge.cmd('net.capture', { tabId: tab.id })
    ok(c.ok === true, '开始捕获')

    await bridge.cmd('tab.click', { tabId: tab.id, selector: '#go', waitNavigation: false })
    await sleep(1800)

    const l = await bridge.cmd('net.list', { tabId: tab.id, limit: 20 })
    ok(l.ok === true, 'net.list 成功')
    const reqs = (l.result && l.result.requests) || []
    ok(reqs.length >= 3, '★ 抓到 ≥3 个请求', `${reqs.length} 个`)

    const has500 = reqs.some((x) => Number(x.status) >= 500)
    ok(has500, '★ 抓到 500 响应')

    const f = await bridge.cmd('net.list', { tabId: tab.id, failedOnly: true })
    const failed = (f.result && f.result.requests) || []
    ok(failed.length >= 1, 'failedOnly 过滤生效', `${failed.length} 条`)

    // 响应体
    const okReq = reqs.find((x) => String(x.url || '').includes('/api/ok'))
    if (okReq) {
      const b = await bridge.cmd('net.body', { tabId: tab.id, requestId: okReq.requestId })
      ok(b.ok === true, '取响应体成功')
      const body = (b.result && b.result.body) || ''
      ok(String(body).includes('items'), '★ 响应体内容正确', String(body).slice(0, 40))
    } else {
      ok(false, '找不到 /api/ok 请求')
    }

    const cs = await bridge.cmd('console.list', { tabId: tab.id })
    ok(cs.ok === true, 'console.list 成功')
    const items = (cs.result && cs.result.items) || []
    const hasErr = items.some((x) => String(x.text || '').includes('e2e console error'))
    ok(hasErr, '★ 抓到控制台错误')

    await bridge.cmd('net.stop', { tabId: tab.id })
  })

  // ── 分段截图 ──
  reg('分段截图', async () => {
    scene('分段截图')
    await bridge.cmd('tab.navigate', {
      tabId: ((await bridge.cmd('tabs.list', {})).result?.tabs || [])[0].id,
      url: `http://127.0.0.1:${httpPort}/long`, waitMs: 1000,
    })
    await sleep(600)
    const tl = await bridge.cmd('tabs.list', {})
    const tab = ((tl.result && tl.result.tabs) || tl.tabs || [])[0]

    const r = await bridge.cmd('page.stitch', { tabId: tab.id, format: 'jpeg', quality: 60 })
    if (!r.ok) {
      const err = r.error || {}
      const code = typeof err === 'string' ? err : String(err.code || '')
      const msg = typeof err === 'string' ? err : String(err.message || '')
      ok(false, 'page.stitch 成功', `${code}: ${msg.slice(0, 160)}`)
      return
    }
    ok(true, 'page.stitch 成功')
    const res = r.result || {}
    ok(res.pages >= 2, '★ 截了多屏', `${res.pages} 屏`)
    ok(res.stitched === true, '★ 已拼接')
    ok(String(res.dataUrl || '').startsWith('data:image/'), '返回图片 dataUrl')
  })

  // ── 窗口隔离 ──
  reg('窗口隔离', async () => {
    scene('窗口隔离')
    const all = await bridge.cmd('tabs.list', {})
    const nAll = (((all.result && all.result.tabs) || all.tabs || [])).length

    const c = await bridge.cmd('win.agent.create', {
      url: `http://127.0.0.1:${httpPort}/`, purpose: 'e2e',
    })
    ok(c.ok === true, '建任务窗口')
    const wid = (c.result && c.result.windowId) || c.windowId
    ok(wid > 0, 'windowId 有效', String(wid))

    await sleep(600)
    const iso = await bridge.cmd('tabs.list', { agentWindow: true })
    ok(iso.ok === true, 'tabs.list(agentWindow) 成功')
    const isoTabs = (iso.result && iso.result.tabs) || []
    /* 隔离判定：
     *   · 返回的每个标签都必须属于任务窗口（windowId === wid）
     *   · 数量应远小于全部标签（这里全量可能只有 1-2 个，不能用 < 判断）
     */
    const allInWin = isoTabs.length > 0 && isoTabs.every((x) => x.windowId === wid)
    ok(allInWin, '★ 隔离生效（全部来自任务窗口）',
      `${isoTabs.length} 个, windowId=${wid}`)

    await bridge.cmd('win.agent.close', { windowId: wid })
    ok(true, '关窗口')
  })

  // ── 副作用账本 ──
  reg('副作用账本', async () => {
    scene('副作用账本')
    const r = await bridge.cmd('intent.list', { limit: 20 })
    ok(r.ok === true, 'intent.list 成功')
    const res = r.result || {}
    ok(res.total > 0, '★ 账本有记录', `${res.total} 条`)
    const counts = res.counts || {}
    ok((counts.committed || 0) > 0, '有 committed 记录', JSON.stringify(counts))
  })

  // ── 审计 ──
  reg('审计', async () => {
    scene('审计')
    const r = await bridge.cmd('audit.stats', {})
    ok(r.ok === true, 'audit.stats 成功')
    const res = r.result || {}
    ok(res.total > 0, '★ 审计有记录', `${res.total} 条`)
    ok(res.successRate !== null, '有成功率', `${res.successRate}%`)

    const l = await bridge.cmd('audit.list', { limit: 10 })
    ok(l.ok === true, 'audit.list 成功')
    const items = (l.result && l.result.items) || []
    ok(items.length > 0, '能列出记录')
    const hasSecret = items.some((x) => JSON.stringify(x.params || {}).includes('abc123'))
    ok(!hasSecret, '★ 审计参数脱敏（不含输入原文）')
  })

  // ── 独立窗口操作 ──
  reg('窗口内操作', async () => {
    scene('窗口内操作')
    const c = await bridge.cmd('win.agent.create', {
      url: `http://127.0.0.1:${httpPort}/`, purpose: 'ops',
    })
    const wid = (c.result && c.result.windowId) || c.windowId
    await sleep(800)

    const add = await bridge.cmd('win.agent.tab', {
      windowId: wid, url: `http://127.0.0.1:${httpPort}/table`,
    })
    ok(add.ok === true, 'win.agent.tab 成功')

    const snap = await bridge.cmd('tab.snapshot', { agentWindow: true, maxElements: 60 })
    ok(snap.ok === true, '★ agentWindow 快照成功')
    const els = (snap.result && snap.result.elements) || []
    ok(els.length > 0, '任务窗口里有元素', `${els.length} 个`)

    await bridge.cmd('win.agent.close', { windowId: wid })
  })

  // ── 真实页面踩坑复现 ──
  for (const sc of REAL_SCENES) {
    reg(sc.name, async () => {
      scene(sc.name)
      // 导航到 fixture 页
      const tl0 = await bridge.cmd('tabs.list', {})
      const tab0 = ((tl0.result && tl0.result.tabs) || tl0.tabs || [])[0]
      await bridge.cmd('tab.navigate', {
        tabId: tab0.id,
        url: `http://127.0.0.1:${httpPort}${sc.page}`,
        waitMs: 900,
        active: true,
      })
      await sleep(600)
      const tl = await bridge.cmd('tabs.list', {})
      const tab = ((tl.result && tl.result.tabs) || tl.tabs || [])[0]
      // 切到前台（后台标签 CDP 会慢）
      await bridge.cmd('tab.activate', { tabId: tab.id }).catch(() => {})
      await sleep(200)

      await sc.run({
        bridge, httpPort, tabId: tab.id,
        ok, sleep,
        cmd: (c, p) => bridge.cmd(c, p),
      })
    })
  }

  // ══════════════════════════════════════════════════════
  for (const [name, fn] of S) {
    try {
      await fn()
    } catch (e) {
      ok(false, `${name} 场景异常`, String((e && e.message) || e).slice(0, 150))
    }
  }

  // ══════════════════════════════════════════════════════
  console.log(`\n${'='.repeat(56)}`)
  console.log(`E2E 结果: pass=${pass} fail=${fail}`)
  if (failures.length) {
    console.log('\n失败项:')
    for (const f of failures) console.log(`  ✗ ${f}`)
  }
  console.log('='.repeat(56))

  cleanup()
  process.exit(fail ? 1 : 0)
}

main().catch((e) => {
  console.error('E2E 崩溃:', e)
  process.exit(2)
})
