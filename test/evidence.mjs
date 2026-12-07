#!/usr/bin/env node
/**
 * evidence.mjs — 网络与控制台证据链
 *
 * 对标 BrowserSkill 的核心能力：把「操作」和「请求/报错」连起来。
 *
 * 设计要点：
 *   · CDP Network domain 事件 → 环形缓冲
 *   · 敏感头脱敏（Authorization / Cookie）
 *   · 捕获期间保持 attach（否则事件断）
 *   · detach 时自动标记捕获失效
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { _internals } from '../impl.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = dirname(HERE)
const BG = readFileSync(join(ROOT, 'extension', 'background.js'), 'utf8')
const { TOOL_SPECS } = _internals

let pass = 0
let fail = 0
function ok(cond, name, detail) {
  if (cond) { pass += 1; console.log(`  ✓ ${name}${detail ? ' — ' + detail : ''}`) }
  else { fail += 1; console.log(`  ✗ ${name}${detail ? ' — ' + detail : ''}`) }
}

// ── ① CDP 事件订阅 ──
console.log('\n──── ① CDP 事件订阅 ────')
{
  ok(BG.includes('chrome.debugger.onEvent.addListener'), '★ 注册了 onEvent')
  ok(BG.includes('function handleCdpEvent'), '★ 有事件分发器')

  const i = BG.indexOf('function handleCdpEvent')
  const seg = BG.slice(i, i + 3000)
  ok(seg.includes('Network.requestWillBeSent'), '处理请求开始')
  ok(seg.includes('Network.responseReceived'), '处理响应')
  ok(seg.includes('Network.loadingFinished'), '处理完成')
  ok(seg.includes('Network.loadingFailed'), '处理失败')
  ok(seg.includes('Runtime.consoleAPICalled'), '处理控制台')
  ok(seg.includes('Runtime.exceptionThrown'), '处理未捕获异常')

  // 顺序：定义必须在注册之前（否则 ReferenceError）
  const iDef = BG.indexOf('function handleCdpEvent')
  const iReg = BG.indexOf('chrome.debugger.onEvent.addListener')
  ok(iDef < iReg, '★ 分发器定义在注册之前')
}

// ── ② 脱敏 ──
console.log('\n──── ② 敏感信息脱敏 ────')
{
  ok(BG.includes('function redactHeaders'), '★ 有脱敏函数')
  const i = BG.indexOf('function redactHeaders')
  const seg = BG.slice(i, i + 800)
  ok(seg.includes("'authorization'"), '脱敏 Authorization')
  ok(seg.includes("'cookie'"), '脱敏 Cookie')
  ok(seg.includes("'set-cookie'"), '脱敏 Set-Cookie')
  ok(seg.includes('[REDACTED'), '替换为标记而非删除（保留长度信息）')
}

// ── ③ 环形缓冲 ──
console.log('\n──── ③ 内存上限 ────')
{
  ok(BG.includes('NET_MAX_RECORDS'), '★ 请求数上限')
  ok(BG.includes('CONSOLE_MAX_RECORDS'), '★ 控制台上限')
  ok(BG.includes('NET_MAX_BODY'), '★ 响应体上限')

  const i = BG.indexOf('function pushNetRecord')
  const seg = BG.slice(i, i + 600)
  ok(seg.includes('c.order.shift()'), '★ 超限时淘汰最旧')
}

// ── ④ 捕获生命周期 ──
console.log('\n──── ④ 捕获生命周期 ────')
{
  ok(BG.includes('async function cmdNetCapture'), '有 cmdNetCapture')
  ok(BG.includes('async function cmdNetStop'), '有 cmdNetStop')
  ok(BG.includes('async function cmdNetList'), '有 cmdNetList')
  ok(BG.includes('async function cmdNetBody'), '有 cmdNetBody')
  ok(BG.includes('async function cmdConsoleList'), '有 cmdConsoleList')

  const i = BG.indexOf('async function cmdNetCapture')
  const seg = BG.slice(i, i + 1500)
  ok(seg.includes("send('Network.enable'"), '★ 开启 Network 域')
  ok(seg.includes("send('Runtime.enable'"), '★ 开启 Runtime 域')
  ok(seg.includes('touchDbgLease'), '★ 保持租约（否则事件断）')

  // detach 时标记失效
  ok(BG.includes('chrome.debugger.onDetach.addListener'), '★ 监听 detach')
  ok(BG.includes('detachedReason'), 'detach 时记录原因')
}

// ── ⑤ 过滤能力 ──
console.log('\n──── ⑤ 过滤能力 ────')
{
  const i = BG.indexOf('async function cmdNetList')
  const seg = BG.slice(i, i + 2000)
  ok(seg.includes('urlContains'), '按 URL 过滤')
  ok(seg.includes('statusGte'), '按状态码过滤')
  ok(seg.includes('failedOnly'), '只看失败')
  ok(seg.includes('slowMs'), '只看慢请求')
  ok(seg.includes('method'), '按方法过滤')
}

// ── ⑥ 工具注册 ──
console.log('\n──── ⑥ 工具注册 ────')
for (const name of ['browser_net_capture', 'browser_net_list', 'browser_net_body',
                    'browser_net_stop', 'browser_console']) {
  const t = TOOL_SPECS.find((x) => x.name === name)
  ok(Boolean(t), `★ ${name} 已注册`)
  if (t) ok(String(t.description).length > 80, `  ${name} 描述完整`)
}

// ── ⑦ 命令注册 ──
console.log('\n──── ⑦ 命令注册 ────')
for (const c of ['net.capture', 'net.stop', 'net.list', 'net.body', 'console.list']) {
  ok(BG.includes(`'${c}'`), `${c} 已注册`)
}

console.log(`\n=== evidence 结果: pass=${pass} fail=${fail} ===`)
process.exit(fail ? 1 : 0)
