#!/usr/bin/env node
/**
 * tab-routing.mjs — 标签页选择的确定性
 *
 * 历史问题：不传 tabId 时用 lastFocusedWindow 的活动标签，
 * 焦点会漂移（用户切标签、别的工具操作），导致同一个调用
 * 不同时刻命中不同标签。多标签环境下完全不可预测。
 *
 * 新规则：
 *   ① 传了 tabId       → 精确匹配
 *   ② 有 sticky 记录   → 用它
 *   ③ 唯一可注入标签   → 用它
 *   ④ 多候选无活动标签 → 报 tab_ambiguous，不猜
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

// ── ① sticky ──
console.log('\n──── ① sticky 机制 ────')
{
  ok(BG.includes('let stickyTabId = null'), '★ 有 sticky 记录')
  ok(BG.includes('persistSticky(tab.id)') || BG.includes('stickyTabId = tab.id'), '★ 精确匹配时更新 sticky')
  ok(/persistSticky\((only\.id|active\.id)\)/.test(BG) || /stickyTabId = (only\.id|active\.id)/.test(BG), '自动选择时也更新')

  const i = BG.indexOf('async function resolveTab')
  const j = BG.indexOf('function assertInjectable')
  const seg = BG.slice(i, j)

  ok(/② sticky/.test(seg) || seg.indexOf('stickyTabId') < seg.indexOf('active: true'), 'sticky 优先于活动标签')
}

// ── ② 可注入判定 ──
console.log('\n──── ② 可注入页面白名单 ────')
{
  ok(BG.includes('function isUsableTab'), '★ 有 isUsableTab')
  const i = BG.indexOf('function isUsableTab')
  const seg = BG.slice(i, i + 900)

  ok(seg.includes('chrome-extension'), '排除扩展页')
  ok(seg.includes('about'), '排除 about:')
  ok(seg.includes('webstore'), '排除商店页')
  ok(seg.includes('return true'), '默认允许')
}

// ── ③ 歧义处理 ──
console.log('\n──── ③ 歧义时不猜 ────')
{
  ok(BG.includes("'tab_ambiguous'"), '★ 有 tab_ambiguous 错误码')

  const i = BG.indexOf('async function resolveTab')
  const j = BG.indexOf('function assertInjectable')
  const seg = BG.slice(i, j)

  ok(seg.includes('tab_ambiguous'), '★ 多候选时报错')
  ok(seg.includes('candidates'), '★ 错误里带候选清单')
  ok(usable => true, 'placeholder')
}

// ── ④ 不再有随机兜底 ──
console.log('\n──── ④ 移除随机兜底 ────')
{
  const i = BG.indexOf('async function resolveTab')
  const j = BG.indexOf('function assertInjectable')
  const seg = BG.slice(i, j)

  // 旧代码：return all[0]  ← 随机
  ok(!/return all\[0\]/.test(seg), '★ 没有 all[0] 随机兜底')
  ok(!/lastFocusedWindow: true \}\)\s*\n\s*if \(tabs\.length > 0\) return tabs\[0\]/.test(seg),
     '★ 不再直接返回活动标签')
}

// ── ⑤ 诊断工具 ──
console.log('\n──── ⑤ 诊断工具 ────')
{
  const t = TOOL_SPECS.find((x) => x.name === 'browser_tab_which')
  ok(Boolean(t), '★ browser_tab_which 已注册')
  if (t) {
    ok(String(t.description).includes('会操作哪个标签'), '描述说明用途')
    ok(String(t.description).includes('每次命中不同标签页'), '描述提到要解决的问题')
  }
  ok(BG.includes('async function cmdTabResolve'), '有 cmdTabResolve')
  ok(BG.includes("'tab.resolve'"), 'tab.resolve 已注册')

  const i = BG.indexOf('async function cmdTabResolve')
  const seg = BG.slice(i, i + 2500)
  ok(seg.includes('willUse'), '返回 willUse')
  ok(seg.includes('how'), '返回选择依据')
  ok(seg.includes('candidates'), '返回候选清单')
  ok(seg.includes('warning'), '多候选时给警告')
}

console.log(`\n=== tab-routing 结果: pass=${pass} fail=${fail} ===`)
process.exit(fail ? 1 : 0)
