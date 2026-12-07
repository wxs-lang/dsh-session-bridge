#!/usr/bin/env node
/**
 * sw-load.mjs — 验证 background.js 能被当作 SW 完整加载
 *
 * 为什么需要：Service Worker 里任何 ReferenceError 都会导致
 *   "Service worker registration failed. Status code: 15"
 * 整个 SW 挂掉 → connectNative 不执行 → 桥永远 connections: 0。
 *
 * 2026-12-01 真实踩坑：插入拟人化代码时把 cmdTabMouse 的函数名
 * 写成了 cmdMouseMove，handlers 里仍引用 cmdTabMouse，
 * 求值 handlers 对象时抛 ReferenceError，SW 注册失败。
 * 浏览器里只看到一行红字，外面完全不知道为什么连不上。
 *
 * 这个测试用最小 chrome stub 真跑一遍顶层代码，能在 CI 就发现。
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = dirname(HERE)
const BG = join(ROOT, 'extension', 'background.js')
const src = readFileSync(BG, 'utf8')

let pass = 0
let fail = 0
function ok(cond, name, detail) {
  if (cond) { pass += 1; console.log(`  ✓ ${name}${detail ? ' — ' + detail : ''}`) }
  else { fail += 1; console.log(`  ✗ ${name}${detail ? ' — ' + detail : ''}`) }
}

// ── chrome API stub ──
const noop = () => {}
const listener = { addListener: noop, removeListener: noop, hasListener: () => false }
const portStub = { postMessage: noop, onMessage: listener, onDisconnect: listener, disconnect: noop, name: 'x' }

globalThis.chrome = {
  runtime: {
    onInstalled: listener, onStartup: listener, onMessage: listener, onConnect: listener,
    connectNative: () => portStub, lastError: null, id: 'test',
    getURL: (p) => 'chrome-extension://x/' + p,
    getManifest: () => ({ version: '2.9.0' }),
  },
  tabs: {
    query: async () => [], get: async () => ({}), update: async () => ({}),
    reload: async () => {}, create: async () => ({}), sendMessage: async () => {},
    onUpdated: listener, onRemoved: listener, onActivated: listener,
    group: async () => 1, ungroup: async () => {},
    captureVisibleTab: async () => '',
  },
  windows: { update: async () => ({}), getAll: async () => [], getCurrent: async () => ({}), onFocusChanged: listener },
  alarms: { create: noop, clear: async () => true, get: async () => null, getAll: async () => [], onAlarm: listener },
  storage: {
    local: { get: async () => ({}), set: async () => {}, remove: async () => {} },
    session: { get: async () => ({}), set: async () => {} },
    onChanged: listener,
  },
  action: { onClicked: listener, setIcon: async () => {}, setBadgeText: async () => {} },
  contextMenus: { create: noop, update: noop, removeAll: noop, onClicked: listener },
  debugger: { attach: async () => {}, detach: async () => {}, sendCommand: async () => ({}), onDetach: listener, onEvent: listener },
  scripting: { executeScript: async () => [] },
  tabGroups: { query: async () => [], get: async () => ({}), update: async () => ({}), TAB_GROUP_ID_NONE: -1 },
  sidePanel: { setPanelBehavior: async () => {} },
  permissions: { contains: async () => true, request: async () => true },
  downloads: {
    download: async () => 1, search: async () => [], cancel: async () => {},
    erase: async () => {}, setUiOptions: async () => {}, onChanged: listener,
  },
}
globalThis.self = globalThis
globalThis.fetch = async () => ({ ok: true, text: async () => '', json: async () => ({}) })
globalThis.WebSocket = class { constructor() { this.readyState = 0 } send() {} close() {} addEventListener() {} }
try { Object.defineProperty(globalThis, 'navigator', { value: { userAgent: 'test' }, configurable: true }) } catch {}

// ── 求值 ──
let loadErr = null
try {
  new Function(src)()
} catch (e) {
  loadErr = e
}

console.log('\n──── ① Service Worker 能完整加载 ────')
ok(loadErr === null, '★ SW 顶层代码无 ReferenceError', loadErr ? loadErr.message : 'clean')

// ── handlers 完整性（静态检查，双保险）──
console.log('\n──── ② handlers 引用的函数都存在 ────')
{
  const m = src.match(/const handlers\s*=\s*\{([\s\S]*?)\n\}/)
  ok(Boolean(m), '找到 handlers 定义')
  if (m) {
    const pairs = [...m[1].matchAll(/'([a-z]+\.[a-zA-Z]+)':\s*(\w+)/g)].map((x) => [x[1], x[2]])
    ok(pairs.length > 30, `注册了 ${pairs.length} 条命令`)

    const missing = pairs.filter(([, fn]) =>
      !new RegExp(`(async\\s+)?function\\s+${fn}\\s*\\(`).test(src) &&
      !new RegExp(`const\\s+${fn}\\s*=`).test(src))
    ok(missing.length === 0, '★ 所有 handler 都有函数定义',
       missing.length ? missing.map((p) => p.join('→')).join(', ') : 'clean')
  }
}

// ── ③ 关键函数都存在（防"只写调用不写定义"）──
console.log('\n──── ③ 关键函数定义完整性 ────')
{
  // 这些函数被 handlers / handleCommand 在主路径上调用，
  // 只写调用不写定义会导致运行时 ReferenceError（2026-12-02 的 withIntent 就是）
  const MUST_DEFINE = [
    'withIntent', 'describeTarget', 'intentBegin', 'intentSettle', 'settleOnError',
    'checkExpectations', 'injectWithBudget', 'checkBudget',
    'pageExtractTable', 'pageExtractAriaTable', 'pageReadFields', 'pageCheckExpect',
    'pageInstallUserProbe', 'pageUserActivity', 'pageReadTouchedFields',
    'pageStitchImages', 'stitchFullPage',
    'handleCdpEvent', 'redactHeaders', 'oplogRecord',
    'csvEscape', 'toCsv', 'toJson',
    'cmdNetCapture', 'cmdCoopStatus', 'cmdCoopProgress', 'cmdOplogList',
    'cmdIntentList', 'cmdSheetExtract', 'cmdSheetExport', 'cmdReadFields',
    'cmdWinAgentCreate', 'cmdPageStitch',
  ]
  const missing = []
  for (const fn of MUST_DEFINE) {
    // function 声明 或 const/let 赋值
    const has = new RegExp(`(async\\s+)?function\\s+${fn}\\s*\\(`).test(src) ||
                new RegExp(`const\\s+${fn}\\s*=`).test(src)
    if (!has) missing.push(fn)
  }
  ok(missing.length === 0, '★ 关键函数全部有定义', missing.length ? missing.join(', ') : 'clean')

  // 反向：所有 cmdXxx 引用都要有定义
  const refs = new Set()
  for (const m of src.matchAll(/['"][a-z]+\\.[a-zA-Z]+['"]\\s*:\\s*(cmd\\w+)/g)) {
    refs.add(m[1])
  }
  const undef = []
  for (const fn of refs) {
    const has = new RegExp(`(async\\s+)?function\\s+${fn}\\s*\\(`).test(src)
    if (!has) undef.push(fn)
  }
  ok(undef.length === 0, '★ 所有 cmd* 引用都有定义', undef.length ? undef.join(', ') : `检查了 ${refs.size} 个`)
}

// ── ④ 关键函数必须真的被调用（不只定义）──
console.log('\n──── ④ 关键函数调用点 ────')
{
  // 这些函数「只写定义不写调用」会导致功能静默失效
  // （2026-12-02 的 oplogRecord 就是这样，审计一直是空的）
  const MUST_CALL = {
    oplogRecord: /oplogRecord\(\{/g,
    intentBegin: /intentBegin\(/g,
    intentSettle: /intentSettle\(/g,
    checkExpectations: /checkExpectations\(tab\.id/g,
    withIntent: /withIntent\(cmd/g,
  }
  for (const [fn, re] of Object.entries(MUST_CALL)) {
    const n = (src.match(re) || []).length
    ok(n > 0, `★ ${fn} 有调用点`, `${n} 处`)
  }
}

console.log(`\n=== sw-load 结果: pass=${pass} fail=${fail} ===`)
process.exit(fail ? 1 : 0)
