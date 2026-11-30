#!/usr/bin/env node
/**
 * scrolling.mjs — 虚拟列表 / 懒加载 / 滚动容器
 *
 * 核心问题：虚拟列表不靠原生 overflow 滚动，它们自己画滚动条、监听 wheel。
 * 设 scrollTop 无效，window.scrollTo 也无效。
 *
 * 三个能力解决它：
 *   browser_scroll_probe   探测容器类型（native / virtual）
 *   browser_wheel          派发真实 wheel 事件
 *   browser_scroll_until   循环滚到目标出现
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

// ── ① 工具注册 ──
console.log('\n──── ① 工具 ────')
for (const [name, req] of [
  ['browser_scroll_probe', ['tabId']],
  ['browser_wheel', ['tabId']],
  ['browser_scroll_until', ['tabId']],
]) {
  const t = TOOL_SPECS.find((x) => x.name === name)
  ok(Boolean(t), `${name} 已注册`)
  if (t) {
    const r = t.parameters.required || []
    for (const k of req) ok(r.includes(k), `${name} 要求 ${k}`)
  }
}

// scroll_until 必须有 findText 或 findSelector（运行时校验）
{
  const t = TOOL_SPECS.find((x) => x.name === 'browser_scroll_until')
  ok(String(t.description).includes('findText'), '描述里说明 findText')
  ok(String(t.description).includes('虚拟列表'), '描述里点明解决虚拟列表')
}

// ── ② 虚拟滚动识别 ──
console.log('\n──── ② 虚拟滚动容器识别 ────')
{
  ok(BG.includes('function probeScroll'), '有 probeScroll')
  const i = BG.indexOf('function probeScroll')
  const j = BG.indexOf('function wheelScroll')
  const seg = BG.slice(i, j)

  ok(seg.includes('VIRTUAL_HINTS'), '有虚拟滚动特征表')
  for (const h of ['el-vl__wrapper', 'el-virtual-scrollbar', 'ant-table-body', 'ag-body-viewport']) {
    ok(seg.includes(h), `识别特征 ${h}`)
  }
  ok(seg.includes("scrollKind"), '返回 scrollKind')
  ok(/native.*virtual|virtual.*native/.test(seg), '区分 native / virtual')
}

// ── ③ wheel 事件 ──
console.log('\n──── ③ wheel 派发 ────')
{
  ok(BG.includes('function wheelScroll'), '有 wheelScroll')
  const i = BG.indexOf('function wheelScroll')
  const j = BG.indexOf('function pageScroll')
  const seg = BG.slice(i, j)

  ok(seg.includes('new WheelEvent'), '★ 构造真实 WheelEvent')
  ok(seg.includes('dispatchEvent'), '派发到目标元素')
  ok(seg.includes('elementFromPoint'), '按坐标找目标元素')
  ok(seg.includes('bubbles: true'), '事件会冒泡（虚拟列表靠冒泡捕获）')
  ok(seg.includes('cancelable: true'), '可取消')
  // 双保险：也滚原生容器
  ok(seg.includes('scrollTop +='), '同时滚原生容器（双保险）')
}

// ── ④ scroll_until 循环 ──
console.log('\n──── ④ scroll_until 循环逻辑 ────')
{
  ok(BG.includes('async function cmdScrollUntil'), '有 cmdScrollUntil')

  const i = BG.indexOf('async function cmdScrollUntil')
  const j = BG.indexOf('async function cmdClickAt')
  const seg = BG.slice(i, j)

  ok(seg.includes('for (let i = 0; i < maxScrolls'), '有循环')
  ok(seg.includes('await sleep(settleMs)'), '★ 每滚一次等渲染')
  ok(seg.includes('reached_end'), '识别到底')
  ok(seg.includes("direction === 'up'"), '支持反向')
  ok(seg.includes('trail'), '记录滚动轨迹（便于调试）')
}

// ── ⑤ 命令注册 ──
console.log('\n──── ⑤ 命令 ────')
for (const c of ['scroll.probe', 'tab.wheel', 'tab.scrollUntil']) {
  ok(BG.includes(`'${c}'`), `${c} 已注册`)
}

// ── ⑥ 自包含（新注入函数不能引用外部符号）──
console.log('\n──── ⑥ 新注入函数自包含 ────')
{
  for (const fn of ['probeScroll', 'wheelScroll']) {
    const start = BG.indexOf(`function ${fn}(`)
    if (start < 0) { ok(false, `${fn} 存在`); continue }
    // 取到下一个顶层 function
    const nextFn = BG.indexOf('\nfunction ', start + 10)
    const body = BG.slice(start, nextFn > 0 ? nextFn : start + 5000)
    // 不能调用 BG 里其它顶层函数
    const topFns = [...BG.matchAll(/^(?:async\s+)?function\s+(\w+)\s*\(/gm)].map((m) => m[1])
    const calls = [...body.matchAll(/\b(\w+)\s*\(/g)].map((m) => m[1])
    const bad = [...new Set(calls)].filter((c) => topFns.includes(c) && c !== fn)
    ok(bad.length === 0, `★ ${fn} 不依赖外部函数`, bad.join(',') || 'clean')
  }
}

console.log(`\n=== scrolling 结果: pass=${pass} fail=${fail} ===`)
process.exit(fail ? 1 : 0)
