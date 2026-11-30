#!/usr/bin/env node
/**
 * humanize.mjs — 拟人化输入 + Actionability + CDP 预算
 *
 * 对标 CloakBrowser 的三项能力：
 *   ① humanize：Bézier 鼠标轨迹、逐字符打字、惯性滚动
 *   ② actionability：可见/可用/稳定/未被遮挡
 *   ③ CDP 节制：命令风暴可感知
 *
 * 但默认全部关闭 —— 拟人化代价是慢（一次点击 300~800ms）。
 * 常规自动化不需要，遇到行为检测才用。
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

// ── ① Bézier 轨迹 ──
console.log('\n──── ① Bézier 鼠标轨迹 ────')
{
  ok(BG.includes('function bezier2'), '★ 有二次贝塞尔求点')
  ok(BG.includes('function easeInOut'), '★ 有 ease-in-out 加减速')
  ok(BG.includes('function humanPath'), '★ 有轨迹生成')
  ok(BG.includes('function humanMoveTo'), '★ 有分步移动')

  const i = BG.indexOf('function humanPath')
  const seg = BG.slice(i, i + 1200)
  ok(seg.includes('Math.random'), '★ 控制点随机偏移（不只一条固定曲线）')
  ok(/bow/.test(seg), '★ 有弧度（垂直偏移）')
  ok(/Math.random\(\) - 0\.5\) \* 2/.test(seg), '★ 每步 ±1px 抖动')
  ok(/Math.random\(\) - 0\.5\) \* 3/.test(seg), '★ 落点 ±1.5px 抖动')

  const j = BG.indexOf('async function humanMoveTo')
  const seg2 = BG.slice(j, j + 900)
  ok(seg2.includes('mouseMoved'), '★ 派发真实鼠标移动')
  ok(/progress/.test(seg2), '★ 越接近终点越慢')
}

// ── ② 逐字符打字 ──
console.log('\n──── ② 逐字符打字 ────')
{
  ok(BG.includes('async function cdpTypeHuman'), '★ 有 cdpTypeHuman')

  const i = BG.indexOf('async function cdpTypeHuman')
  const seg = BG.slice(i, i + 2200)
  ok(seg.includes('dispatchKeyEvent'), '★ 用真实键盘事件（不是 insertText）')
  ok(/Math\.random\(\) < 0\.03/.test(seg), '★ 3% 打错率')
  ok(seg.includes('Backspace'), '★ 打错后退格')
  ok(/ch === ' '/.test(seg), '★ 空格后停顿更久')
  ok(/\[A-Z\]/.test(seg), '★ 大写更慢（要按 Shift）')
  ok(seg.includes('标点后想一下'), '★ 标点后思考停顿')
}

// ── ③ 默认关闭 ──
console.log('\n──── ③ 默认不启用（代价是慢）────')
{
  const i = BG.indexOf('async function cdpType(')
  const seg = BG.slice(i, i + 600)
  ok(/if \(!human\)/.test(seg), '★ cdpType 默认走 insertText')

  const j = BG.indexOf('async function cdpClick(')
  const seg2 = BG.slice(j, j + 900)
  ok(seg2.includes("human = opts.human === true"), '★ cdpClick 需要显式 human:true')
}

// ── ④ Actionability ──
console.log('\n──── ④ Actionability 四项检查 ────')
{
  ok(BG.includes('function pageCheckActionable'), '★ 有检查函数')

  const i = BG.indexOf('function pageCheckActionable')
  const seg = BG.slice(i, i + 3000)

  ok(seg.includes('zero_size'), '① 检查尺寸')
  ok(seg.includes('display_none'), '① 检查 display')
  ok(seg.includes('visibility_hidden'), '① 检查 visibility')
  ok(seg.includes('opacity_zero'), '① 检查 opacity')
  ok(seg.includes('disabled'), '② 检查 disabled')
  ok(seg.includes('aria_disabled'), '② 检查 aria-disabled')
  ok(seg.includes('unstable'), '③ 检查稳定性（两帧对比）')
  ok(seg.includes('covered'), '④ 检查遮挡')
  ok(seg.includes('elementFromPoint'), '④ 用命中测试')
  ok(seg.includes('coveredBy'), '④ 报告被谁遮挡')
}

// ── ⑤ strict 模式 ──
console.log('\n──── ⑤ strict 模式 ────')
{
  ok(BG.includes("params.strict === true"), '★ 支持 strict')
  ok(BG.includes("'not_actionable'"), '★ 有 not_actionable 错误码')
  ok(BG.includes('元素当前不可点击'), '错误信息说清楚原因')
  ok(BG.includes('warning'), '非 strict 时给 warning 而不是阻止')
}

// ── ⑥ CDP 预算 ──
console.log('\n──── ⑥ CDP 命令预算 ────')
{
  ok(BG.includes('function cdpBudgetRecord'), '★ 有计数器')
  ok(BG.includes('CDP_WINDOW_MS'), '★ 有滑动窗口')
  ok(BG.includes('CDP_WARN_PER_WINDOW'), '★ 有阈值')

  const i = BG.indexOf('function cdpBudgetRecord')
  const seg = BG.slice(i, i + 900)
  ok(seg.includes('st.times.shift()'), '★ 窗口内淘汰旧记录')
  ok(seg.includes('warn'), '返回 warn 标记')

  // 必须接在 withDebugger 里
  const j = BG.indexOf('const attempt = async () =>')
  const seg2 = BG.slice(j, j + 400)
  ok(seg2.includes('cdpBudgetRecord(tabId)'), '★ 每条 CDP 都计入')
}

// ── ⑦ 拟人化滚动 ──
console.log('\n──── ⑦ 拟人化滚动 ────')
{
  const i = BG.indexOf("if (action === 'wheel' || action === 'scroll')")
  const seg = BG.slice(i, i + 1600)
  ok(seg.includes('segments'), '★ 拆成多段')
  ok(seg.includes('remaining'), '★ 补齐余量')
  ok(/ratio/.test(seg), '★ 末尾递减（惯性感）')
  ok(/Math\.random\(\) \* 60/.test(seg), '★ 段间随机间隔')
}

console.log(`\n=== humanize 结果: pass=${pass} fail=${fail} ===`)
process.exit(fail ? 1 : 0)
