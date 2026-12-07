#!/usr/bin/env node
/**
 * aci.mjs — 意图级原语的静态验证
 *
 * 核心红线：find_and_click 在歧义时**绝不猜**。
 * 电商后台一屏能有五个「删除」，点错就是数据事故。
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
{
  const f = TOOL_SPECS.find((t) => t.name === 'browser_find_click')
  ok(Boolean(f), 'browser_find_click 已注册')
  if (f) {
    const p = Object.keys(f.parameters.properties)
    for (const k of ['tabId', 'text', 'role', 'selector', 'exact', 'limit', 'threshold', 'waitStable']) {
      ok(p.includes(k), `参数 ${k}`)
    }
    ok(f.parameters.required.includes('tabId'), 'tabId 必填')
    ok(f.parameters.required.includes('text'), 'text 必填')
    ok(f.description.includes('绝不猜') || f.description.includes('不点击'), '描述里强调歧义保护')
  }

  const w = TOOL_SPECS.find((t) => t.name === 'browser_wait_stable')
  ok(Boolean(w), 'browser_wait_stable 已注册')
  if (w) {
    ok(w.parameters.required.includes('tabId'), 'tabId 必填')
    ok(w.description.includes('SPA') || w.description.includes('load'), '描述里解释为什么不用 sleep')
  }
}

// ── ② 歧义保护（核心） ──
console.log('\n──── ② 歧义保护 ────')
{
  ok(BG.includes('function pageFindElements'), '有 pageFindElements')
  ok(BG.includes('function matchScore'), '有匹配打分')
  ok(BG.includes('confident'), '有置信判定')
  ok(BG.includes('candidateCount'), '返回候选数')
  ok(BG.includes("error: 'ambiguous'"), '多候选返回 ambiguous')
  ok(BG.includes("error: 'not_found'"), '零候选返回 not_found')

  // 关键：ambiguous 分支必须 clicked: false
  const i = BG.indexOf("error: 'ambiguous'")
  const seg = BG.slice(i, i + 500)
  ok(seg.includes('clicked: false'), '★ ambiguous 时明确 clicked: false')

  // 置信条件：唯一 或 (最高分 >= 85 且领先次高 >= 15)
  ok(/score >= 85/.test(BG), '高置信阈值 85')
  ok(/score - hits\[1\]\.score >= 15/.test(BG), '★ 要求领先次高 15 分')
}

// ── ③ 候选带上下文 ──
console.log('\n──── ③ 候选可区分 ────')
{
  ok(BG.includes('closest('), '找所在行（tr/li/.item）')
  ok(BG.includes('context:'), '候选带周围文本')
  ok(BG.includes('ref,'), '候选带 ref')
}

// ── ④ wait_for_stable ──
console.log('\n──── ④ 等稳定 ────')
{
  ok(BG.includes('function pageWaitStable'), '有 pageWaitStable')
  ok(BG.includes('MutationObserver'), '用 MutationObserver')
  ok(BG.includes('quietMs'), '有静默判定')
  ok(BG.includes('readyState'), '考虑文档加载状态')
  ok(BG.includes('timedOut'), '超时明确上报')

  // find_and_click 成功后应就地等稳定
  const i = BG.indexOf('async function cmdFindAndClick')
  const seg = BG.slice(i, i + 3000)
  ok(seg.includes('pageWaitStable'), '★ 点击后就地等稳定（不占一轮往返）')
}

// ── ④b epoch 与 ref 编号隔离 ──
console.log('\n──── ④b epoch 复用与编号隔离 ────')
{
  // pageFindElements 不能递增 epoch（否则之前的 ref 全失效）
  const i = BG.indexOf('function pageFindElements')
  const j = BG.indexOf('function pageWaitStable')
  const seg = BG.slice(i, j)

  ok(!/const epoch = prevEpoch \+ 1/.test(seg),
     '★ pageFindElements 不递增 epoch')
  // epoch 读取已升级为「window 优先 + DOM 属性回退」，
  // 解决跨 world（MAIN/ISOLATED）读到 0 的问题。
  ok(/let epoch = \(Number\(window\.__dshRefEpoch\)/.test(seg)
    || /let epoch = Number\(window\.__dshRefEpoch\)/.test(seg),
    '★ pageFindElements 复用当前 epoch')

  // 候选编号要从 1001 起，避开快照的 1..400
  ok(/1001 \+ i/.test(seg) || /seq = 1001/.test(seg),
     '★ 候选编号从 1001 起（避开快照区间）')
}

// ── ⑤ 命令注册 ──
console.log('\n──── ⑤ 命令 ────')
{
  ok(BG.includes("'tab.findAndClick'"), '命令已注册')
  ok(BG.includes("'tab.waitStable'"), '命令已注册')
}

console.log(`\n=== aci 结果: pass=${pass} fail=${fail} ===`)
process.exit(fail ? 1 : 0)
