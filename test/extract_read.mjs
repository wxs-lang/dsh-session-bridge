#!/usr/bin/env node
/**
 * extract_read.mjs — 表格深度提取 + 只读字段 + 条件校验 + 预算
 *
 * 四项对齐 BrowserSkill：
 *   ① tool.extract   分层表头 / 合并单元格 / 完整度声明
 *   ② bsk read       字段化只读，与 evaluate 分离
 *   ③ --expect       输入前条件校验
 *   ④ 预算           节点 / 字节 / 时间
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

// ── ① 表格深度提取 ──
console.log('\n──── ① 表格深度提取 ────')
{
  ok(BG.includes('function pageExtractTable'), '★ 有深度提取器')

  const i = BG.indexOf('function pageExtractTable')
  const seg = BG.slice(i, i + 8000)

  // 网格铺开（处理 rowspan/colspan）
  ok(seg.includes('grid['), '★ 建逻辑网格')
  ok(seg.includes('rowSpan') && seg.includes('colSpan'), '★ 处理合并单元格')
  ok(seg.includes('while (grid[r] && grid[r][c]) c += 1'), '★ 跳过被 rowspan 占用的位置')

  // 多级表头
  ok(seg.includes('headerPath'), '★ 有表头路径')
  ok(seg.includes('headerRowCount'), '★ 识别表头行数')
  ok(seg.includes('thead'), '优先用 thead 判定表头')

  // 完整度：绝不谎报
  ok(seg.includes('dataset_complete'), '★ 有完整度声明')
  ok(seg.includes("'incomplete' : 'unknown'"), '★ 只有 incomplete/unknown，没有 true')

  // 行溯源
  ok(seg.includes('rowSources'), '★ 有行溯源')
  ok(seg.includes('rowKind'), '★ 区分行类型')

  // 合并信息
  ok(seg.includes('spans.push'), '★ 记录合并信息')
  ok(seg.includes('rowSpan: cell.rowSpan'), '记录 rowSpan 值')

  // 被合并覆盖的位置置 null
  ok(seg.includes('被合并覆盖的位置'), '★ 覆盖位置置 null 不复制值')
}

// ── ② 只读字段 ──
console.log('\n──── ② 只读字段读取 ────')
{
  ok(BG.includes('function pageReadFields'), '★ 有只读读取器')

  const i = BG.indexOf('function pageReadFields')
  const _j = BG.indexOf('\nasync function', i + 30)
  const seg = BG.slice(i, _j > i ? _j : i + 12000)

  // 字段类型
  for (const t of ['text', 'value', 'checked', 'exists', 'attribute', 'href']) {
    ok(seg.includes(`'${t}'`) || seg.includes(`read === '${t}'`), `支持 read=${t}`)
  }

  // 敏感脱敏
  ok(seg.includes('isSensitive'), '★ 有敏感判定')
  ok(seg.includes("'password'"), '密码框不读')
  ok(seg.includes("'hidden'"), '隐藏域不读')
  ok(seg.includes('redacted'), '★ 标记被脱敏的字段')
  ok(seg.includes('cc-'), '识别银行卡 autocomplete')

  // 原生属性（不被页面 hook）
  ok(seg.includes('Node.prototype'), '★ 用原生 textContent getter')
  ok(seg.includes('HTMLInputElement.prototype'), '★ 用原生 value getter')

  // 歧义处理
  ok(seg.includes('ambiguous'), '★ 多匹配报 ambiguous 不随便挑')
}

// ── ③ 条件校验 ──
console.log('\n──── ③ 输入前条件校验 ────')
{
  ok(BG.includes('function pageCheckExpect'), '★ 有校验器')
  ok(BG.includes('async function checkExpectations'), '★ 有校验入口')

  const i = BG.indexOf('async function checkExpectations')
  const seg = BG.slice(i, i + 2500)
  ok(seg.includes('precondition_failed'), '★ 有 precondition_failed')
  ok(seg.includes('期望') && seg.includes('实际'), '★ 报错带 expected/actual')
  ok(seg.includes('未执行操作'), '明确说明没执行')

  // 接到写操作
  const cnt = (BG.match(/checkExpectations\(tab\.id, params\.expect\)/g) || []).length
  ok(cnt >= 6, `★ ${cnt} 处写操作已接校验`)

  const j = BG.indexOf('function pageCheckExpect')
  const seg2 = BG.slice(j, j + 3500)
  for (const f of ['text', 'value', 'checked', 'exists', 'attribute']) {
    ok(seg2.includes(`c.field === '${f}'`), `支持 field=${f}`)
  }
}

// ── ④ 预算 ──
console.log('\n──── ④ 预算 ────')
{
  ok(BG.includes('const BUDGET = {'), '★ 有统一预算表')
  ok(BG.includes('function checkBudget'), '★ 有字节检查')
  ok(BG.includes('async function injectWithBudget'), '★ 有时间预算')
  ok(BG.includes('budget_exceeded'), '★ 有 budget_exceeded 错误码')

  const i = BG.indexOf('async function injectWithBudget')
  const seg = BG.slice(i, i + 1500)
  ok(seg.includes('Promise.race'), '★ 用 race 实现超时')
  ok(seg.includes('__timeout'), '识别超时')

  // 预算键
  for (const k of ['readNodes', 'readBytes', 'extractBytes', 'sheetBytes', 'workMs']) {
    ok(BG.includes(`${k}:`), `预算项 ${k}`)
  }
}

// ── ⑤ 工具注册 ──
console.log('\n──── ⑤ 工具注册 ────')
for (const name of ['browser_read', 'browser_sheet_extract']) {
  const t = TOOL_SPECS.find((x) => x.name === name)
  ok(Boolean(t), `★ ${name} 已注册`)
  if (t) ok(String(t.description).length > 200, `  ${name} 描述完整`)
}

// ── ⑥ 命令注册 ──
console.log('\n──── ⑥ 命令注册 ────')
for (const c of ['read.fields', 'sheet.extract']) {
  ok(BG.includes(`'${c}'`), `${c} 已注册`)
}

// ── ⑦ ARIA 表格 ──
console.log('\n──── ⑦ ARIA 表格解析 ────')
{
  ok(BG.includes('function pageExtractAriaTable'), '★ 有 ARIA 解析器')

  const i = BG.indexOf('function pageExtractAriaTable')
  const seg = BG.slice(i, i + 7000)

  ok(seg.includes('role="grid"') || seg.includes('grid'), '识别 role=grid')
  ok(seg.includes('treegrid'), '识别 treegrid')
  ok(seg.includes('aria-rowindex') || seg.includes('rowindex'), '★ 读 aria-rowindex')
  ok(seg.includes('colindex'), '★ 读 aria-colindex')
  ok(seg.includes('rowspan') || seg.includes('colspan'), '读 aria span')

  // 行序重排（虚拟表格关键）
  ok(seg.includes('aria_rows_reordered'), '★ 检测行序重排')
  ok(/sort\(\(a, b\)/.test(seg), '★ 按 aria-rowindex 排序')

  // 拆分行拼合
  ok(seg.includes('parts'), '★ 支持拆分行的多分片')
  ok(seg.includes('groups'), '按 rowindex 分组拼合')

  // 完整度对照 aria 声明
  ok(seg.includes('declaredAriaRows'), '★ 对照 aria 声明的行数')
  ok(seg.includes('aria_declared_more_rows'), '声明行数更多时告警')
}

// ── ⑧ 自动识别 kind ──
console.log('\n──── ⑧ 自动识别表格类型 ────')
{
  const i = BG.indexOf('async function cmdSheetExtract')
  const seg = BG.slice(i, i + 3000)
  ok(seg.includes("kind === 'auto'"), '★ 支持 auto 识别')
  ok(seg.includes('tableArea') && seg.includes('ariaArea'), '★ 按面积比较')
  ok(seg.includes("kind === 'aria' ? pageExtractAriaTable"), '★ 按类型选解析器')
  ok(seg.includes('kind,'), '返回值带 kind')
}

// ── ⑨ 人工介入状态机 ──
console.log('\n──── ⑨ 人工介入精细判定 ────')
{
  const i = BG.indexOf('function pageInstallUserProbe')
  const seg = BG.slice(i, i + 6000)

  ok(seg.includes('composing'), '★ 跟踪 IME 组合')
  ok(seg.includes('dragging'), '★ 跟踪拖动')
  ok(seg.includes('editing'), '★ 跟踪持续编辑')
  ok(seg.includes('compositionstart'), '监听 compositionstart')
  ok(seg.includes('focusout'), '监听 focusout（编辑结束）')
  ok(seg.includes('touchedFields'), '★ 记录用户改过的字段')

  const j = BG.indexOf('function pageUserActivity')
  const seg2 = BG.slice(j, j + 3000)
  ok(seg2.includes("'ime_composing'"), '★ 状态：IME 组合中')
  ok(seg2.includes("'dragging'"), '★ 状态：拖动中')
  ok(seg2.includes("'editing'"), '★ 状态：持续编辑')
  ok(seg2.includes("'recent_input'"), '★ 状态：刚输入')
  ok(seg2.includes('editing_idle_long'), '编辑闲置够久才算结束')
}

// ── ⑩ 部分完成识别 ──
console.log('\n──── ⑩ 部分完成识别 ────')
{
  ok(BG.includes('async function cmdCoopProgress'), '★ 有 coop.progress')
  ok(BG.includes('function pageReadTouchedFields'), '★ 有字段值读回')

  const i = BG.indexOf('async function cmdCoopProgress')
  const seg = BG.slice(i, i + 3000)
  ok(seg.includes('touched'), '返回 touched 列表')
  ok(seg.includes('filledCount'), '统计已填数量')
  ok(seg.includes('不必要求用户重填'), '给 Agent 明确指引')

  // 工具支持
  const tool = TOOL_SPECS.find((x) => x.name === 'browser_coop')
  if (tool) {
    const p = tool.parameters.properties.action
    ok(p && p.enum && p.enum.includes('progress'), '★ browser_coop 支持 progress')
  }
}

console.log(`\n=== extract_read 结果: pass=${pass} fail=${fail} ===`)
process.exit(fail ? 1 : 0)
