#!/usr/bin/env node
/**
 * selfcontained.mjs — 注入函数必须自包含
 *
 * 背景：chrome.scripting.executeScript({ func }) 只把 func 的源码注入页面，
 * 函数体里引用的任何外部符号（含同文件的顶层函数）在页面里都不存在。
 *
 * 踩过的坑：resolveRef 定义在顶层，pageType 里调用它 →
 * 运行时报 "resolveRef is not defined"，静态测试全绿但真机必失败。
 *
 * 这个测试把每个 pageXxx 单独抽出来，检查：
 *   1. 能独立解析（语法完整）
 *   2. 没有引用未定义的外部符号
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = dirname(HERE)
const BG = readFileSync(join(ROOT, 'extension', 'background.js'), 'utf8')
const lines = BG.split('\n')

let pass = 0
let fail = 0
function ok(cond, name, detail) {
  if (cond) { pass += 1; console.log(`  ✓ ${name}${detail ? ' — ' + detail : ''}`) }
  else { fail += 1; console.log(`  ✗ ${name}${detail ? ' — ' + detail : ''}`) }
}

/** 抽出顶层函数源码（按括号平衡截断）。 */
function extract(fnName) {
  const start = lines.findIndex((l) => l.startsWith(`function ${fnName}(`))
  if (start < 0) return null
  const body = lines.slice(start).join('\n')
  let depth = 0
  for (let i = 0; i < body.length; i++) {
    if (body[i] === '{') depth++
    else if (body[i] === '}') {
      depth--
      if (depth === 0) return body.slice(0, i + 1)
    }
  }
  return null
}

// ── ① 找出所有注入函数 ──
const INJECTED = [
  'pageFindElements', 'pageWaitStable', 'pageSnapshot',
  'pageClick', 'pageEval', 'pageKey', 'pageScroll', 'pageType',
]

console.log('\n──── ① 注入函数存在 ────')
const bodies = {}
for (const name of INJECTED) {
  const b = extract(name)
  bodies[name] = b
  ok(Boolean(b), `${name} 存在`)
}

// ── ② 每个都能独立解析 ──
console.log('\n──── ② 独立解析 ────')
for (const name of INJECTED) {
  const b = bodies[name]
  if (!b) { ok(false, `${name} 解析`); continue }
  let err = null
  try { new vm.Script(b) } catch (e) { err = e.message }
  ok(err === null, `${name} 语法完整`, err || '')
}

// ── ③ 不引用未定义的外部符号（核心）──
console.log('\n──── ③ 自包含（不引用外部符号）────')
{
  // 这些是页面里本来就有的全局
  const PAGE_GLOBALS = new Set([
    'document', 'window', 'location', 'history', 'navigator', 'console',
    'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval',
    'MutationObserver', 'Promise', 'JSON', 'Math', 'Date', 'Number',
    'String', 'Boolean', 'Array', 'Object', 'RegExp', 'Error', 'Symbol',
    'Map', 'Set', 'WeakMap', 'WeakSet', 'URL', 'URLSearchParams',
    'parseInt', 'parseFloat', 'isNaN', 'isFinite', 'encodeURIComponent',
    'decodeURIComponent', 'getComputedStyle', 'requestAnimationFrame',
    'Element', 'Node', 'Event', 'KeyboardEvent', 'MouseEvent', 'Function',
    'encodeURI', 'decodeURI', 'undefined', 'null', 'true', 'false',
    'async', 'await', 'return', 'if', 'else', 'for', 'while', 'try', 'catch',
    'finally', 'function', 'const', 'let', 'var', 'new', 'typeof', 'in', 'of',
    'instanceof', 'delete', 'void', 'this', 'throw', 'switch', 'case',
    'default', 'break', 'continue', 'do', 'class', 'extends', 'super',
    'yield', 'static', 'get', 'set', 'import', 'export', 'from', 'as',
  ])

  // 收集文件里所有顶层函数名（这些是"外部符号"，注入后不存在）
  const topLevel = new Set()
  for (const l of lines) {
    const m = /^(?:async\s+)?function\s+(\w+)\s*\(/.exec(l)
    if (m) topLevel.add(m[1])
  }

  for (const name of INJECTED) {
    const b = bodies[name]
    if (!b) continue

    // 本函数自己声明的内部函数
    const inner = new Set()
    for (const m of b.matchAll(/(?:^|\s)function\s+(\w+)\s*\(/g)) {
      inner.add(m[1])
    }
    // 本函数的参数名
    const paramMatch = new RegExp(`function ${name}\\(([^)]*)\\)`).exec(b)
    const params = new Set()
    if (paramMatch) {
      for (const p of paramMatch[1].split(',')) {
        const n = p.trim().split('=')[0].trim()
        if (n) params.add(n)
      }
    }

    // 找所有被调用的顶层函数
    const missing = []
    for (const m of b.matchAll(/\b(\w+)\s*\(/g)) {
      const callee = m[1]
      if (PAGE_GLOBALS.has(callee)) continue
      if (inner.has(callee)) continue
      if (params.has(callee)) continue
      if (!topLevel.has(callee)) continue   // 不是文件里的顶层函数，可能是方法调用
      missing.push(callee)
    }

    const uniq = [...new Set(missing)]
    ok(uniq.length === 0, `${name} 不依赖外部函数`,
       uniq.length ? '★ 引用: ' + uniq.join(',') : '')
  }
}

// ── ④ 顶层 resolveRef 必须保留（cmdTabXxx 用）──
console.log('\n──── ④ 顶层 resolveRef ────')
{
  const hasTop = lines.some((l) => l.startsWith('function resolveRef(ref) {'))
  ok(hasTop, '★ 顶层 resolveRef 存在（供 cmdTabXxx 用）')

  // 每个 pageXxx 里如果调用 resolveRef，必须自带定义
  for (const name of INJECTED) {
    const b = bodies[name]
    if (!b) continue
    if (!b.includes('resolveRef(')) continue
    const hasOwn = b.includes('function resolveRef(ref) {')
    ok(hasOwn, `${name} 自带 resolveRef 副本`)
  }
}

// ── ⑤ pageSnapshot 自包含 ──
console.log('\n──── ⑤ pageSnapshot 自包含 ────')
{
  const src = readFileSync(join(ROOT, 'extension', 'background.js'), 'utf8')
  const i = src.indexOf('function pageSnapshot')
  if (i < 0) {
    ok(false, 'pageSnapshot 存在')
  } else {
    /* 找函数结束：用大括号配对，不能靠 "\nfunction "。
     *
     * 为什么改：pageSnapshot 内部有嵌套的函数声明
     * （hasFrameworkListener / isClickableElement / accessibleName），
     * 它们写成顶格缩进，旧逻辑会在此截断 body，
     * 导致后面的 collectCursorPointer / walkRoot 被误判为「不在函数内」。
     */
    let depth = 0
    let started = false
    let j = i
    for (; j < src.length; j += 1) {
      const c = src[j]
      if (c === '{') { depth += 1; started = true }
      else if (c === '}') {
        depth -= 1
        if (started && depth === 0) break
      }
    }
    const body = src.slice(i, j + 1)
    ok(true, 'pageSnapshot 存在')

    // ★ 关键：不能引用外部定义的函数/常量
    // 定义形式可能是 const / let / function，都要认
    for (const dep of ['collectCursorPointer', 'CURSOR_POINTER_MAX', 'CURSOR_SCAN_MAX_NODES', 'walkRoot']) {
      const patterns = [
        `const ${dep}`,
        `let ${dep}`,
        `function ${dep}`,
        `async function ${dep}`,
      ]
      const declaredInside = patterns.some((p) => body.indexOf(p) >= 0)
      ok(declaredInside, `★ ${dep} 定义在函数内（executeScript 只注入自身源码）`)
    }

    // 新增依赖也要自包含
    for (const dep of ['hasFrameworkListener', 'isClickableElement', 'accessibleName']) {
      const patterns = [`function ${dep}`, `const ${dep}`, `let ${dep}`]
      const declaredInside = patterns.some((p) => body.indexOf(p) >= 0)
      ok(declaredInside, `★ ${dep} 定义在 pageSnapshot 内`)
    }
  }
}

console.log(`\n=== selfcontained 结果: pass=${pass} fail=${fail} ===`)
process.exit(fail ? 1 : 0)
