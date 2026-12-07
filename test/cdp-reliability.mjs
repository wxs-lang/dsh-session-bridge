#!/usr/bin/env node
/**
 * cdp-reliability.mjs — CDP 断连自愈
 *
 * "Detached while handling command" 是 chrome.debugger 的常态中断：
 * 导航、DevTools 抢占、SW 回收都会触发。不重试的话调用方频繁看到"断开"。
 *
 * 三层防御：
 *   1. 错误分类 —— 区分可重试 / 目标已消失
 *   2. 自动重连 —— detach 后重新 attach + 重放
 *   3. SW 保活 —— 有租约时定时心跳，防 MV3 回收
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = dirname(HERE)
const BG = readFileSync(join(ROOT, 'extension', 'background.js'), 'utf8')

let pass = 0
let fail = 0
function ok(cond, name, detail) {
  if (cond) { pass += 1; console.log(`  ✓ ${name}${detail ? ' — ' + detail : ''}`) }
  else { fail += 1; console.log(`  ✗ ${name}${detail ? ' — ' + detail : ''}`) }
}

// ── ① 错误分类 ──
console.log('\n──── ① 错误分类 ────')
{
  ok(BG.includes('DBG_RETRYABLE'), '★ 有可重试错误表')
  ok(BG.includes('DBG_TARGET_GONE'), '★ 有目标消失错误表')
  ok(BG.includes('function classifyDbgError'), '★ 有分类函数')

  const i = BG.indexOf('const DBG_RETRYABLE')
  const seg = BG.slice(i, i + 900)
  for (const kw of ['Detached while handling command', 'Debugger is not attached',
                    'Session closed', 'Execution context was destroyed']) {
    ok(seg.includes(kw), `识别可重试: ${kw.slice(0, 30)}`)
  }
  for (const kw of ['No tab with', 'Invalid tab']) {
    ok(seg.includes(kw), `识别目标消失: ${kw.slice(0, 20)}`)
  }

  // 分类返回四种
  for (const t of ['target_gone', 'detached', 'timeout', 'busy']) {
    ok(BG.includes(`'${t}'`), `分类类型 ${t}`)
  }
}

// ── ② 自动重连 ──
console.log('\n──── ② 自动重连 ────')
{
  const i = BG.indexOf('async function withDebugger')
  const j = BG.indexOf('async function cdpClick')
  const seg = BG.slice(i, j)

  ok(seg.includes('classifyDbgError'), '★ 用分类器判断')
  ok(seg.includes("kind === 'target_gone'"), '★ 目标消失不重试')
  ok(seg.includes("kind !== 'detached' && kind !== 'timeout'"), '★ 只对可重试错误重连')
  ok(seg.includes('chrome.debugger.attach'), '★ 重新 attach')
  ok(seg.includes('Runtime.enable'), '重连后重新 enable')
  ok(seg.includes('Page.enable'), '重连后重新 enable Page')
  ok(seg.includes('for (let i = 0; i < 3'), '重连有重试上限')
  ok(seg.includes('const r = await attempt()'), '★ 重放原操作')
  ok(seg.includes('CDP 重连后仍失败'), '重连失败有明确提示')
}

// ── ③ SW 保活 ──
console.log('\n──── ③ SW 保活 ────')
{
  ok(BG.includes('DBG_KEEPALIVE_ALARM'), '★ 有独立的 debugger 保活 alarm')
  ok(BG.includes('function ensureDbgKeepAlive'), '有启动函数')
  ok(BG.includes('function stopDbgKeepAlive'), '有空闲停止函数')
  ok(BG.includes('ensureDbgKeepAlive()'), '租约建立时启动')

  // 常量和 ensureDbgKeepAlive 现在分处（常量被提到 dbgLeases 附近），
  // 改为在函数体内找心跳配置
  const i = BG.indexOf('function ensureDbgKeepAlive')
  const seg = BG.slice(i, i + 2000)
  ok(seg.includes('periodInMinutes: 0.4'), '24 秒心跳（低于 30s 回收线）')
  ok(seg.includes('Runtime.enable'), '心跳用轻量命令')

  // 不能和原有的 WebSocket 保活混淆
  ok(!/function ensureKeepAlive[\s\S]{0,100}DBG_KEEPALIVE/.test(BG), '与原有保活隔离')
}

// ── ④ evaluate 超时 ──
console.log('\n──── ④ evaluate 超时 ────')
{
  const i = BG.indexOf('async function evaluateInPage')
  const seg = BG.slice(i, i + 1500)

  ok(seg.includes('timeoutMs'), '★ 支持超时参数')
  ok(seg.includes('Promise.race'), '★ 用 race 实现超时')
  ok(seg.includes('eval_timeout'), '有专门的超时错误码')
  ok(seg.includes('25000'), '默认 25 秒（低于 SW 30s 回收）')
  ok(seg.includes('请拆分'), '超时提示拆分任务')
}

// ── ⑤ detach 原因记录 ──
console.log('\n──── ⑤ detach 诊断 ────')
{
  ok(BG.includes('dbgDetachInfo'), '★ 记录 detach 原因')
  const i = BG.indexOf('chrome.debugger.onDetach.addListener')
  const seg = BG.slice(i, i + 900)
  ok(seg.includes('reason'), '读取 detach reason')
  ok(seg.includes('dbgDetachInfo.set'), '存下原因')
  ok(seg.includes('size > 50'), '限流防内存泄漏')
}

// ── ⑥ 长任务轮询（绕开 8 秒硬限）──
console.log('\n──── ⑥ 长任务轮询 ────')
{
  ok(BG.includes('async function cmdTaskStart'), '★ 有 cmdTaskStart')
  ok(BG.includes('async function cmdTaskPoll'), '★ 有 cmdTaskPoll')
  ok(BG.includes('async function cmdTaskAbort'), '有 cmdTaskAbort')

  const i = BG.indexOf('async function cmdTaskStart')
  const j = BG.indexOf('async function cmdTabDrag')
  const seg = BG.slice(i, j)

  ok(seg.includes('window.__dshTasks'), '★ 任务状态存 window')
  ok(seg.includes('new Function'), '★ 用 AsyncFunction 构造（支持 await）')
  ok(seg.includes('onProgress'), '★ 支持进度上报')
  ok(seg.includes('Promise.resolve()'), '★ 后台跑不阻塞返回')
  ok(seg.includes('started: true'), '立即返回 started')
  ok(!/await fn\(/.test(seg), '★ 不 await 任务本体（否则又卡 8 秒）')

  // 必须用 MAIN world（能访问页面对象）
  ok(/world: 'MAIN'/.test(seg), '★ 走 MAIN world')
}

// ── ⑦ 页面繁忙（生图时断开）──
console.log('\n──── ⑦ 页面繁忙自愈 ────')
{
  ok(BG.includes('async function waitPageIdle'), '★ 有 waitPageIdle')
  ok(BG.includes("'page_busy'"), '★ 有 page_busy 错误码')

  const i = BG.indexOf('async function waitPageIdle')
  const j = BG.indexOf('// 标记某 tab 的调试会话')
  const seg = i > 0 && j > i ? BG.slice(i, j) : BG.slice(i, i + 3000)

  ok(seg.includes('requestIdleCallback'), '★ 用 requestIdleCallback 探测空闲')
  ok(seg.includes('executeScript'), '★ 用 executeScript（不依赖 debugger）')
  ok(seg.includes('timeRemaining'), '★ 看剩余空闲时间')
  ok(seg.includes('still_busy'), '★ 识别一直不空闲')

  // 重连要等页面空闲
  const wi = BG.indexOf('async function withDebugger')
  const wj = BG.indexOf('async function cdpClick')
  const wseg = BG.slice(wi, wj)

  ok(wseg.includes('waitPageIdle'), '★ 重连前等页面空闲')
  ok(wseg.includes('Math.pow(2, i - 1)'), '★ 指数退避')
  ok(wseg.includes("bridgeError('page_busy'"), '★ 繁忙时给明确错误')
  ok(/页面负载过高/.test(wseg), '错误信息说明了原因')
  ok(/browser_task_start/.test(wseg), '提示拆分任务')
}

console.log(`\n=== cdp-reliability 结果: pass=${pass} fail=${fail} ===`)
process.exit(fail ? 1 : 0)
