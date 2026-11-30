#!/usr/bin/env node
/**
 * focus.mjs — 不打扰用户
 *
 * 核心原则：所有后台操作都不该改变用户看到的东西。
 *
 * 实测反馈：
 *   「路由又跳到其他标签页了」
 *   「抢焦点」
 *   「我自己用不了浏览器了吗」
 *
 * 根因：
 *   ① autoGroup 归组会激活标签（chrome.tabs.group 的既定行为）
 *   ② el.focus() 默认会滚动到元素，页面跳位
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = dirname(HERE)
const BG = readFileSync(join(ROOT, 'extension', 'background.js'), 'utf8')
const IMPL = readFileSync(join(ROOT, 'impl.js'), 'utf8')

let pass = 0
let fail = 0
function ok(cond, name, detail) {
  if (cond) { pass += 1; console.log(`  ✓ ${name}${detail ? ' — ' + detail : ''}`) }
  else { fail += 1; console.log(`  ✗ ${name}${detail ? ' — ' + detail : ''}`) }
}

// ── ① 自动归组（保留，不影响焦点）──
console.log('\n──── ① 自动归组 ────')
{
  ok(IMPL.includes('autoGroupEnabled'), '有开关变量')

  const i = IMPL.indexOf('let autoGroupEnabled')
  const seg = IMPL.slice(i, i + 300)
  // 默认开启，DSH_AUTO_GROUP=0 才关
  ok(/DSH_AUTO_GROUP === '0'/.test(seg), '★ 默认开启，DSH_AUTO_GROUP=0 才关')

  const j = IMPL.indexOf('async function autoGroup')
  const seg2 = IMPL.slice(j, j + 300)
  ok(seg2.indexOf('if (!autoGroupEnabled) return null') >= 0, 'autoGroup 检查开关')

  // 实测结论要写进代码注释，防止以后又被误判
  ok(/chrome\.tabs\.group\(\) 不会激活标签/.test(IMPL),
     '★ 代码里记录了实测结论（分组不抢焦点）')
}

// ── ② focus 不滚页面 ──
console.log('\n──── ② focus 不滚页面 ────')
{
  const focusCalls = [...BG.matchAll(/\.focus\(([^)]*)\)/g)]
  const bare = focusCalls.filter((m) => !m[1].includes('preventScroll'))
  ok(bare.length === 0, '★ 所有 focus() 都带 preventScroll', bare.length ? `残留 ${bare.length} 处` : 'clean')
  ok(BG.includes('preventScroll: true'), '有 preventScroll')
}

// ── ③ 自动激活标签必须显式 ──
console.log('\n──── ③ 激活标签必须显式 ────')
{
  // tabs.update active:true 只应该在 keepForeground 分支里
  const i = BG.indexOf("try { await chrome.tabs.update(tab.id, { active: true }) }")
  ok(i > 0, '有 tabs.update active:true')
  if (i > 0) {
    const before = BG.slice(Math.max(0, i - 600), i)
    ok(before.includes('wantActive'), '★ 只在 wantActive 分支内（keepForeground）')
  }

  const w = BG.indexOf("chrome.windows.update(wid, { focused: true })")
  ok(w > 0, '有 windows.update focused')
  if (w > 0) {
    const before = BG.slice(Math.max(0, w - 300), w)
    ok(before.includes('wantActive'), '★ 同样在 wantActive 分支内')
  }
}

// ── ④ 截图默认不切前台 ──
console.log('\n──── ④ 截图默认不抢焦点 ────')
{
  ok(/keepForeground/.test(BG), '有 keepForeground 开关')
  // 默认值应该是 false
  const m = BG.match(/keepForeground[^,;)]{0,60}/)
  ok(Boolean(m), '找到 keepForeground 用法')
  ok(!/keepForeground\s*=\s*true\b/.test(BG.split('function')[1] || ''), '没有默认置 true')
}

// ── ⑧ native 通道重连（MV3 安全）──
console.log('\n──── ⑧ native 通道重连 ────')
{
  ok(BG.includes('function scheduleNativeReconnect'), '有重连函数')
  ok(BG.includes('function installNativeWatchdog'), '★ 有看门狗')

  const i = BG.indexOf('function scheduleNativeReconnect')
  const seg = BG.slice(i, i + 900)

  // 关键：不能用纯 setTimeout（SW 回收后丢失）
  ok(seg.includes('chrome.alarms.create'), '★ 用 alarms（SW 回收后仍触发）')
  ok(seg.includes('NATIVE_WATCHDOG_ALARM'), '★ 有专用 alarm 名')

  const j = BG.indexOf('function installNativeWatchdog')
  const seg2 = BG.slice(j, j + 700)
  ok(seg2.includes('chrome.alarms.onAlarm'), '★ 监听 alarm')
  ok(seg2.includes('if (nativePort) return'), '★ 已连则不重建')
  ok(seg2.includes('connectNative()'), '断了就重连')

  // 顶层必须安装（SW 每次被拉起都会跑到）
  ok(/installNativeWatchdog\(\)\nconnectNative\(\)/.test(BG), '★ 顶层安装看门狗')

  // onInstalled / onStartup 也要
  ok(/onInstalled[^\n]*installNativeWatchdog/.test(BG), 'onInstalled 安装')
  ok(/onStartup[^\n]*installNativeWatchdog/.test(BG), 'onStartup 安装')
}

console.log(`\n=== focus 结果: pass=${pass} fail=${fail} ===`)
process.exit(fail ? 1 : 0)
