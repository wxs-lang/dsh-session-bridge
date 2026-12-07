#!/usr/bin/env node
/**
 * shadow.mjs — Shadow DOM 穿透
 *
 * 问题：document.querySelectorAll 进不了 shadow root。
 * Web Components、Turnstile、部分 UI 库把控件放在里面，快照全漏。
 *
 * 解法：递归遍历 shadow root + 用 Map 存真实元素引用
 * （querySelector 穿不透边界，但 Map 里的引用不受限）。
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

// ── ① 快照递归 shadow root ──
console.log('\n──── ① 快照穿透 ────')
{
  const i = BG.indexOf('function pageSnapshot')
  const j = BG.indexOf('function pageClick')
  const seg = BG.slice(i, j)

  ok(seg.includes('shadowRoot'), '★ 快照里访问 shadowRoot')
  ok(seg.includes('walkRoot'), '有递归遍历函数')
  ok(/depth > 6/.test(seg), '有深度上限（防无限递归）')
  ok(seg.includes("el.shadowRoot"), '检查元素的 shadowRoot')
  ok(seg.includes('shadowPath'), '记录 shadow 路径')
}

// ── ② refMap ──
console.log('\n──── ② ref → 元素 Map ────')
{
  ok(BG.includes('__dshRefMap'), '★ 有全局 refMap')

  // 快照建立 Map
  const i = BG.indexOf('function pageSnapshot')
  const j = BG.indexOf('function pageClick')
  const seg = BG.slice(i, j)
  ok(seg.includes('__dshRefMap = new Map()'), '快照时创建 Map')
  ok(seg.includes('__dshRefMap.set(ref, el)'), '每个元素都存进 Map')
}

// ── ③ resolveRef 优先查 Map ──
console.log('\n──── ③ 定位优先查 Map ────')
{
  const count = (BG.match(/function resolveRef\(ref\) \{/g) || []).length
  // 份数会随新增注入函数增长（executeScript 要求自包含），
  // 这里只校验「下限」和「每份行为一致」，不锁死数字。
  ok(count >= 5, '有 ≥5 份 resolveRef（1 顶层 + 各注入函数内联）', String(count))

  // 每一份都应该先查 Map
  const mapChecks = (BG.match(/window\.__dshRefMap\.has\(raw\)/g) || []).length
  ok(mapChecks >= count, `★ 至少 ${count} 处优先查 Map`, `${mapChecks} 处`)

  // 都要保留 querySelector 兜底
  const fallbacks = (BG.match(/el = document\.querySelector\(selector\)/g) || []).length
  ok(fallbacks >= count, '保留 querySelector 兜底', String(fallbacks))
}

// ── ④ findAndClick 也穿透 ──
console.log('\n──── ④ find_click 穿透 ────')
{
  const i = BG.indexOf('function pageFindElements')
  const j = BG.indexOf('function pageWaitStable')
  const seg = BG.slice(i, j)

  ok(seg.includes('shadowRoot'), '★ findElements 访问 shadowRoot')
  ok(seg.includes('scanRoot'), '有递归扫描')
  ok(seg.includes('__dshRefMap.set'), '候选也存进 Map')
}

// ── ⑤ Map 要清理（防内存泄漏）──
console.log('\n──── ⑤ Map 生命周期 ────')
{
  ok(BG.includes('__dshRefMap.clear()'), '★ 新快照时清空旧 Map')
  ok(BG.includes('__dshRefEpochMap'), '记录 Map 对应的 epoch')
}

// ── ⑥ closed shadow 已知限制 ──
console.log('\n──── ⑥ 已知限制 ────')
{
  // 代码里不该假装能处理 closed shadow
  ok(!/mode:\s*['"]closed['"]/.test(BG), '不尝试打开 closed shadow（规范禁止）')
}

console.log(`\n=== shadow 结果: pass=${pass} fail=${fail} ===`)
process.exit(fail ? 1 : 0)
