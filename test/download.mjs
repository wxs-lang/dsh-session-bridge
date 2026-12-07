#!/usr/bin/env node
/**
 * download.mjs — 下载控制（静默保存 + UI 开关）
 *
 * 问题：浏览器的「新建下载任务」弹窗是 chrome 层 UI，
 * 页面里的 a[download] 和 showSaveFilePicker 都碰不到。
 * 只有扩展的 chrome.downloads 能绕过。
 *
 * 可控性要求：
 *   · 不默认全局关 UI（会影响用户其他下载）
 *   · 关的时候带 TTL，到期自动恢复
 *   · 每次操作留审计记录
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { _internals } from '../impl.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = dirname(HERE)
const BG = readFileSync(join(ROOT, 'extension', 'background.js'), 'utf8')
const MF = readFileSync(join(ROOT, 'extension', 'manifest.json'), 'utf8')
const { TOOL_SPECS } = _internals

let pass = 0
let fail = 0
function ok(cond, name, detail) {
  if (cond) { pass += 1; console.log(`  ✓ ${name}${detail ? ' — ' + detail : ''}`) }
  else { fail += 1; console.log(`  ✗ ${name}${detail ? ' — ' + detail : ''}`) }
}

// ── ① 权限 ──
console.log('\n──── ① manifest 权限 ────')
{
  const mf = JSON.parse(MF)
  const perms = mf.permissions || []
  ok(perms.includes('downloads'), '★ 有 downloads 权限')
  // downloads.ui 不是合法 permission（Chrome 会拒绝整个 manifest）
  ok(!perms.includes('downloads.ui'), '★ 没有非法的 downloads.ui 权限')
  ok(mf.manifest_version === 3, 'MV3')
}

// ── ② 工具 ──
console.log('\n──── ② 工具注册 ────')
for (const name of ['browser_download_save', 'browser_download_list', 'browser_download_ui']) {
  const t = TOOL_SPECS.find((x) => x.name === name)
  ok(Boolean(t), `${name} 已注册`)
  if (t) ok(String(t.description).length > 60, `  ${name} 描述完整`)
}

// ── ③ 命令 ──
console.log('\n──── ③ 命令 ────')
for (const c of ['download.save', 'download.list', 'download.ui']) {
  ok(BG.includes(`'${c}'`), `${c} 已注册`)
}

// ── ④ 静默保存实现 ──
console.log('\n──── ④ 静默保存 ────')
{
  ok(BG.includes('async function cmdDownloadSave'), '有 cmdDownloadSave')
  const i = BG.indexOf('async function cmdDownloadSave')
  const j = BG.indexOf('async function cmdDownloadList')
  const seg = BG.slice(i, j)

  ok(seg.includes('chrome.downloads.download'), '★ 调 chrome.downloads.download')
  ok(seg.includes('saveAs'), '支持 saveAs 参数')
  ok(seg.includes('conflictAction'), '支持 conflictAction')
  ok(seg.includes("'uniquify'"), '★ 默认 uniquify（不覆盖）')
  ok(seg.includes('data:') && seg.includes('blob:'), '★ 只接受 data:/blob: URL')
  ok(seg.includes('.replace('), '文件名安全化')
  ok(seg.includes('chrome.downloads.search'), '保存后查状态')
  ok(seg.includes('filePath'), '返回真实路径')
}

// ── ⑤ UI 可控性 ──
console.log('\n──── ⑤ UI 可控性（关键）────')
{
  ok(BG.includes('async function dlDisableUi'), '有 dlDisableUi')
  ok(BG.includes('async function dlEnableUi'), '有 dlEnableUi')
  ok(BG.includes('chrome.downloads.setUiOptions'), '★ 用 setUiOptions')

  const i = BG.indexOf('async function dlDisableUi')
  const seg = BG.slice(i, i + 2500)

  ok(seg.includes('ttl'), '★ 带 TTL')
  ok(seg.includes('setTimeout'), '★ TTL 到期自动恢复')
  ok(seg.includes('dlEnableUi'), 'TTL 回调里调恢复')

  // 默认 5 分钟
  ok(BG.includes('DL_UI_DEFAULT_TTL_MS = 5 * 60 * 1000'), '默认 TTL 5 分钟')

  // 不能默认关
  const initSeg = BG.slice(BG.indexOf('let dlUiState'), BG.indexOf('let dlUiState') + 200)
  ok(initSeg.includes('disabled: false'), '★ 默认是开的（不自动关）')

  // 不能有启动时自动关的调用
  ok(!/^(?!.*\/\/).*dlDisableUi\(/m.test(BG.slice(0, BG.indexOf('async function dlDisableUi'))),
     '★ 模块加载时不自动关 UI')
}

// ── ⑥ 审计 ──
console.log('\n──── ⑥ 审计日志 ────')
{
  ok(BG.includes('dlAudit'), '有审计数组')
  ok(BG.includes('function dlAuditPush'), '有写入函数')
  const i = BG.indexOf('function dlAuditPush')
  const seg = BG.slice(i, i + 400)
  ok(seg.includes('dlAudit.length > 100'), '★ 审计有上限（防内存泄漏）')
  ok(BG.includes('dlAuditPush(\'ui_off\''), '记录关 UI')
  ok(BG.includes('dlAuditPush(\'ui_on\''), '记录开 UI')
  ok(BG.includes('dlAuditPush(\'download\''), '记录下载')
}

// ── ⑦ 错误处理 ──
console.log('\n──── ⑦ 错误处理 ────')
{
  ok(BG.includes('permission_missing'), '识别权限缺失')
  ok(BG.includes('downloads_failed'), '有下载失败错误码')
  ok(BG.includes('unsupported'), '识别 API 不支持')
  ok(BG.includes('setUiOptions'), 'setUiOptions 不支持时给明确提示')
}

// ── ⑧ 自动降级 ──
console.log('\n──── ⑧ 自动降级（download.auto）────')
{
  ok(BG.includes('async function cmdDownloadAuto'), '★ 有 cmdDownloadAuto')
  ok(BG.includes("'download.auto'"), 'download.auto 已注册')

  const i = BG.indexOf('async function cmdDownloadAuto')
  const j = BG.indexOf('async function cmdDownloadBlob')
  const seg = BG.slice(i, j)

  // 三级策略
  ok(seg.includes("strategy: 'silent'"), "★ 策略 ① silent")
  ok(seg.includes("strategy: 'manual'"), "★ 策略 ② manual")
  ok(seg.includes('downloads_failed'), "★ 策略 ③ 明确失败")

  // 静默失败要清理僵尸下载项
  ok(seg.includes('chrome.downloads.cancel(dlId)'), '★ 取消失败的静默下载')
  ok(seg.includes('chrome.downloads.erase'), '★ 清掉僵尸记录')

  // 真成功的判定必须包含 filename 非空
  ok(/state === 'complete' && (silentState\.)?filename/.test(seg),
     '★ 成功判定要求 filename 非空（防假成功）')

  // 降级时要告诉用户点确定
  ok(/新建下载任务/.test(seg), '★ 提示用户点弹框')
  ok(/browser_save_file/.test(seg), '★ 同时推荐 zero-popup 方案')

  // 不假装成功
  ok(seg.includes('attempts.push'), '★ 记录每次尝试')
  ok(seg.includes('attempts'), '返回 attempts 便于诊断')
}

// ── ⑨ 工具 ──
console.log('\n──── ⑨ 统一入口工具 ────')
{
  const t = TOOL_SPECS.find((x) => x.name === 'browser_download')
  ok(Boolean(t), '★ browser_download 已注册')
  if (t) {
    const p = Object.keys(t.parameters.properties)
    for (const k of ['tabId', 'url', 'filename']) ok(p.includes(k), `  参数 ${k}`)
    ok(String(t.description).includes('自动降级'), '描述说明降级')
    ok(String(t.description).includes('browser_save_file'), '描述推荐 zero-popup')
  }
}

console.log(`\n=== download 结果: pass=${pass} fail=${fail} ===`)
process.exit(fail ? 1 : 0)
