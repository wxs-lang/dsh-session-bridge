#!/usr/bin/env node
/**
 * guard.mjs — 站点授权 / 审计日志 / 急停 / 控制台
 *
 * 这是"敢不敢在主力浏览器里长期开着"的关键。
 * 核心不变量：默认只读，写操作要显式授权，高危要二次确认，急停立即生效。
 */
import { readFileSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = dirname(HERE)

const BG = readFileSync(join(ROOT, 'extension', 'background.js'), 'utf8')
const HTML = readFileSync(join(ROOT, 'extension', 'sidepanel.html'), 'utf8')
const JS = readFileSync(join(ROOT, 'extension', 'sidepanel.js'), 'utf8')
const MF = JSON.parse(readFileSync(join(ROOT, 'extension', 'manifest.json'), 'utf8'))

let pass = 0
let fail = 0
function ok(cond, name, detail) {
  if (cond) { pass += 1; console.log(`  ✓ ${name}${detail ? ' — ' + detail : ''}`) }
  else { fail += 1; console.log(`  ✗ ${name}${detail ? ' — ' + detail : ''}`) }
}

// ── ① 默认信任 + 黑名单 ──
console.log('\n──── ① 默认信任 + 黑名单 ────')
{
  ok(BG.includes('function checkPermission'), '有权限检查函数')
  ok(BG.includes('function guardWrite'), '有写操作守卫')

  const i = BG.indexOf('function checkPermission')
  const seg = BG.slice(i, i + 2200)

  // 只读必须无条件放行
  ok(/need === 'read'[\s\S]{0,120}allowed: true/.test(seg), '★ 只读默认放行')

  // 黑名单优先级最高
  ok(/blockedSites\[d\]/.test(seg), '★ 黑名单检查')
  const blockIdx = seg.indexOf('blockedSites[d]')
  const trustIdx = seg.indexOf('if (trustMode)')
  ok(blockIdx >= 0 && blockIdx < trustIdx, '★ 黑名单在信任模式之前判断')

  // 默认信任
  ok(/if \(trustMode\)[\s\S]{0,80}allowed: true/.test(seg), '★ 信任模式下默认放行写操作')
  ok(BG.includes('trustMode = true'), '信任模式默认开启')
}

// ── ② 急停 ──
console.log('\n──── ② 急停 ────')
{
  ok(BG.includes('killSwitch'), '有急停状态')
  const i = BG.indexOf('function checkPermission')
  const seg = BG.slice(i, i + 1200)
  ok(/if \(killSwitch\)[\s\S]{0,150}allowed: false/.test(seg), '★ 急停时拒绝写操作')

  // 急停不影响只读
  const readIdx = seg.indexOf("need === 'read'")
  const killIdx = seg.indexOf('if (killSwitch)')
  ok(readIdx >= 0 && readIdx < killIdx, '★ 只读检查在急停之前（急停不影响读）')
}

// ── ③ 高危拦截 ──
console.log('\n──── ③ 高危动作 ────')
{
  ok(BG.includes('DANGER_WORDS'), '有高危词表')
  ok(BG.includes('function isDangerText'), '有判定函数')
  ok(BG.includes('function assessDanger'), '有动作评估')

  for (const w of ['支付', '转账', '删除', '退款', 'checkout']) {
    ok(BG.includes(w), `高危词含「${w}」`)
  }

  // 默认策略改为「用户自己负责」：高危只记录不拦截
  ok(BG.includes('danger_ok'), '★ 高危动作标记为 danger_ok（只记录）')
  ok(!BG.includes("error: 'danger_confirm_required'"), '★ 不再拦截高危动作')
  ok(/password/.test(BG), '密码框仍被识别（用于日志标记）')
}

// ── ④ 审计日志 ──
console.log('\n──── ④ 审计日志 ────')
{
  ok(BG.includes('function audit'), '有审计函数')
  ok(BG.includes('AUDIT_MAX'), '有上限（环形缓冲）')
  ok(BG.includes('setBlocked'), '有黑名单操作')
  ok(BG.includes('setTrust'), '有信任模式操作')
  ok(BG.includes('auditLog.splice'), '超限时裁剪')

  // 放行和拒绝都要记
  const i = BG.indexOf('function guardWrite')
  const seg = BG.slice(i, i + 2000)
  ok((seg.match(/audit\(/g) || []).length >= 2, '★ 放行/拒绝都记日志',
     `${(seg.match(/audit\(/g) || []).length} 处`)
}

// ── ⑤ 接入操作路径 ──
console.log('\n──── ⑤ 接入实际路径 ────')
{
  for (const fn of ['cmdTabClick', 'cmdTabType', 'cmdFindAndClick']) {
    const i = BG.indexOf(`async function ${fn}(`)
    const j = BG.indexOf('\nasync function', i + 30)
    const seg = BG.slice(i, j > i ? j : i + 6000)
    ok(seg.includes('guardWrite'), `★ ${fn} 已接入守卫`)
  }
}

// ── ⑥ 控制台命令 ──
console.log('\n──── ⑥ 控制台命令 ────')
{
  for (const c of ['guard.status', 'guard.setTier', 'guard.setKill', 'guard.clearLog']) {
    ok(BG.includes(`'${c}'`), `${c} 已注册`)
  }
  ok(BG.includes('dsh-bridge-cmd'), '有 sidePanel 消息路由')
}

// ── ⑦ 界面 ──
console.log('\n──── ⑦ sidePanel 界面 ────')
{
  ok(HTML.includes('lamp'), '有状态灯')
  ok(HTML.includes('急停'), '有急停区')
  ok(HTML.includes('站点授权'), '有授权区')
  ok(HTML.includes('动作记录'), '有日志区')
  ok(HTML.includes('btn-kill'), '有急停按钮')
  ok(HTML.includes('in-domain'), '有域名输入框')

  ok(JS.includes('setLamp'), '有状态灯逻辑')
  ok(JS.includes('renderSites'), '有授权渲染')
  ok(JS.includes('renderLog'), '有日志渲染')
  ok(JS.includes('renderKill'), '有急停渲染')

  // 指示灯必须能表达"急停中"
  ok(/killed[\s\S]{0,80}急停中/.test(JS), '★ 指示灯显示急停状态')
}

// ── ⑧ storage 权限 ──
console.log('\n──── ⑧ 依赖 ────')
{
  ok(MF.permissions.includes('storage'), '★ 已声明 storage 权限')
  ok(BG.includes('chrome.storage.local'), '用 storage.local 持久化')
  ok(BG.includes('loadGuardState'), '启动时载入状态')
}

console.log(`\n=== guard 结果: pass=${pass} fail=${fail} ===`)
process.exit(fail ? 1 : 0)
