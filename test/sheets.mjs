#!/usr/bin/env node
/**
 * sheets.mjs — Canvas 表格读取适配器
 *
 * 腾讯文档这类表格是 Canvas 渲染的，DOM 里没有单元格。
 * 解法：走各家内部数据 API，按适配器模式分发。
 *
 * 核心不变量：
 *   · 每个适配器自己判断"这是不是我"，不靠调用方指定
 *   · 认不出来时明确失败，不假装成功
 *   · 注入函数必须自包含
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

// ── ① 工具 ──
console.log('\n──── ① 工具 ────')
for (const [name, req] of [
  ['browser_sheet_probe', ['tabId']],
  ['browser_sheet_read', ['tabId']],
]) {
  const t = TOOL_SPECS.find((x) => x.name === name)
  ok(Boolean(t), `${name} 已注册`)
  if (t) {
    const r = t.parameters.required || []
    for (const k of req) ok(r.includes(k), `${name} 要求 ${k}`)
  }
}

{
  const t = TOOL_SPECS.find((x) => x.name === 'browser_sheet_read')
  const p = Object.keys(t.parameters.properties)
  for (const k of ['adapter', 'sheet', 'maxRows', 'maxCols', 'startRow', 'startCol']) {
    ok(p.includes(k), `参数 ${k}`)
  }
  ok(String(t.description).includes('内部 API'), '描述里说明走内部 API')
  ok(String(t.description).includes('别一上来就读全表'), '描述里提醒分层读')

  // 分层读取的四个关键参数
  for (const k of ['mode', 'fields', 'where', 'aggregate']) {
    ok(p.includes(k), `★ 分层参数 ${k}`)
  }
  ok(String(t.parameters.properties.mode.enum).includes('meta'), 'mode 含 meta')
  ok(String(t.parameters.properties.mode.enum).includes('aggregate'), 'mode 含 aggregate')
}

// ── ② 适配器齐全 ──
console.log('\n──── ② 适配器 ────')
{
  ok(BG.includes('function pageSheetProbe'), '有 pageSheetProbe')
  ok(BG.includes('function pageSheetRead'), '有 pageSheetRead')

  const ADAPTERS = [
    ['wecom-smartsheet', 'view-manager-root'],
    ['feishu-bitable', 'faster-view'],
    ['tencent-docs', 'SpreadsheetApp'],
    ['luckysheet', 'luckysheet'],
    ['handsontable', 'handsontable'],
    ['ag-grid', 'ag-grid'],
    ['html-table', 'html-table'],
  ]
  for (const [name, marker] of ADAPTERS) {
    ok(BG.includes(`'${name}'`), `适配器 ${name}`)
    ok(BG.includes(marker), `  识别标记 ${marker}`)
  }
}

// ── ③ 腾讯文档细节（已实测）──
console.log('\n──── ③ 腾讯文档实现 ────')
{
  const i = BG.indexOf('const tryTencent')
  const j = BG.indexOf('const tryLuckysheet')
  const seg = BG.slice(i, j)

  ok(seg.includes('pageSheetRead') || seg.includes('cellDataGrid'), '访问 cellDataGrid')
  ok(seg.includes('getCellData'), '调用 getCellData')
  ok(seg.includes('usedRange'), '读 usedRange 确定范围')
  ok(seg.includes('formattedValue'), '★ 优先用 formattedValue（格式化后的显示值）')
  ok(seg.includes('getSheetNameList'), '支持多工作表')
  ok(seg.includes('getSheetBySheetName'), '支持按名字切表')
}

// ── ③a 企业微信智能表格 ────
console.log('\n──── ③a 企业微信智能表格 ────')
{
  const i = BG.indexOf('const tryWecom')
  const j = BG.indexOf('const tryFeishu')
  const seg = BG.slice(i, j)
  ok(i > 0 && j > i, '有 tryWecom')

  ok(seg.includes('view-manager-root'), '★ 找 view-manager-root')
  ok(seg.includes('__reactContainer'), '★ 从 React 容器起扫')
  ok(seg.includes('getCurrentTable'), '调用 getCurrentTable()')
  ok(seg.includes('fieldsPartial'), '★ 读 fieldsPartial（字段）')
  ok(seg.includes('totalRecordCount'), '读 totalRecordCount')
  ok(seg.includes('fieldOptions'), '★ 选项字段 ID→文字映射')
  ok(seg.includes("ty === 4"), '日期字段时间戳转换')
  ok(seg.includes('visited > 8000'), '遍历有上限（防卡死）')
}

// ── ③b 飞书 Bitable 实现 ────
console.log('\n──── ③b 飞书 Bitable ────')
{
  const i = BG.indexOf('const tryFeishu')
  const j = BG.indexOf('const tryLuckysheet')
  const seg = BG.slice(i, j)

  ok(seg.includes('faster-view'), '★ 找 faster-view 容器')
  ok(seg.includes('__reactFiber'), '★ 从 React fiber 拿 renderer')
  ok(seg.includes('getActiveTable'), '调用 getActiveTable()')
  ok(seg.includes('recordsMap'), '★ 读 recordsMap（记录数据）')
  ok(seg.includes('fieldsMap'), '读 fieldsMap（字段名）')
  ok(seg.includes('visibleFieldFieldIds') || seg.includes('validFieldFieldIds'),
     '按视图字段顺序排列')
  ok(seg.includes('totalRecords'), '返回总记录数')

  // 字段类型识别（公式字段读不到值）
  ok(seg.includes('fieldTypes'), '★ 记录字段类型')
  ok(seg.includes('FORMULA_TYPES'), '★ 识别公式字段类型')
  ok(seg.includes('[公式]'), '公式字段值标注为 [公式]')
  ok(seg.includes('formulaFields'), 'meta 里列出公式字段')
  // 聚合警告在 postProcess 里（不在 tryFeishu）
  ok(BG.includes('是公式字段，值不在数据里'), '聚合时警告公式字段')
  ok(BG.includes('warnings'), '聚合返回 warnings')

  // 关键：fieldsMap 是 Map 不是 Object
  ok(seg.includes('vm instanceof Map'), '★ fieldsMap 兼容 Map 实例')
  ok(seg.includes('for (const [fid, f] of entries)'), 'Map 条目遍历')
  ok(seg.includes('table.fields'), '有 table.fields 兜底')
  ok(seg.includes('f.fieldName'), '字段名多路取（fieldName）')
}

// ── ③c 分层读取实现 ────
console.log('\n──── ③c 分层读取 ────')
{
  ok(BG.includes('function pageSheetRead'), '有 pageSheetRead')
  const i = BG.indexOf('function pageSheetRead')
  const seg = BG.slice(i, i + 30000)

  ok(seg.includes('postProcess'), '★ 有统一后处理')
  ok(seg.includes("mode === 'meta'"), '★ 支持 meta 模式（只看结构）')
  ok(seg.includes('wantFields'), '支持列裁剪')
  ok(seg.includes('where'), '支持行筛选')
  ok(seg.includes('aggregate'), '支持聚合')
  ok(seg.includes('groupBy'), '聚合支持 groupBy')
  ok(seg.includes('SUM('), '聚合输出 SUM')
  ok(seg.includes('AVG('), '聚合输出 AVG')

  // meta 模式：取出它自己的 return 块，检查里面没有 rows
  const metaIdx = seg.indexOf("mode === 'meta'")
  const nextBlock = seg.indexOf('if (!data.length)', metaIdx)
  const metaBlock = metaIdx >= 0 && nextBlock > metaIdx
    ? seg.slice(metaIdx, nextBlock)
    : ''
  ok(metaBlock.includes('fields: header'), '★ meta 模式返回字段名')
  ok(!metaBlock.includes('rows:'), '★ meta 模式不返回数据行', metaBlock.includes('rows:') ? '发现 rows:' : 'clean')
  ok(metaBlock.includes('recordCount'), 'meta 模式返回记录数')
}

// ── ③d 腾讯文档懒加载 ──
console.log('\n──── ③d 腾讯文档懒加载 ────')
{
  ok(BG.includes('function pageSheetActivate'), '★ 有 pageSheetActivate')
  const i = BG.indexOf('function pageSheetActivate')
  const seg = BG.slice(i, i + 2500)
  ok(seg.includes('tab-bar-item-title'), '找工作表标签')
  ok(seg.includes('dispatchEvent'), '派发点击事件')
  ok(seg.includes('switched'), '返回切换状态')

  // cmdSheetRead 里要自动切表
  const i2 = BG.indexOf('async function cmdSheetRead')
  const seg2 = BG.slice(i2, i2 + 3000)
  ok(seg2.includes('pageSheetActivate'), '★ read 时自动切表')
  ok(seg2.includes('isTencent'), '先判断是不是腾讯文档')
  ok(seg2.includes('sleep('), '切完等数据落地')
}

// ── ④ 失败要明确 ──
console.log('\n──── ④ 失败处理 ────')
{
  ok(BG.includes('sheet_read_failed'), '有专门的错误码')
  const i = BG.indexOf('function pageSheetRead')
  const seg = BG.slice(i, i + 30000)
  ok(seg.includes('browser_screenshot'), '★ 失败时建议用截图')
  ok(seg.includes('browser_click_at'), '★ 失败时建议用坐标点击')
  ok(seg.includes('__error'), '返回结构化错误')
}

// ── ⑤ canvas 兜底 ──
console.log('\n──── ⑤ Canvas 兜底 ────')
{
  ok(BG.includes("'canvas-fallback'"), '有 canvas-fallback 适配器')
  const i = BG.indexOf("add('canvas-fallback'")
  const seg = BG.slice(i, i + 30000)
  ok(seg.includes('getBoundingClientRect'), '返回 canvas 位置')
  ok(seg.includes('rect'), '给出坐标（供 click_at 用）')
}

// ── ⑤b MAIN world ────
console.log('\n──── ⑤b MAIN world（关键）────')
{
  // React fiber 属性只存在于页面上下文，ISOLATED world 看不到
  ok(BG.includes("opts.world === 'MAIN'"), '★ inject 支持 world 参数')

  const i1 = BG.indexOf('async function cmdSheetProbe')
  const seg1 = BG.slice(i1, i1 + 500)
  ok(/world: 'MAIN'/.test(seg1), '★ sheet.probe 走 MAIN world')

  const i2 = BG.indexOf('async function cmdSheetRead')
  const seg2 = BG.slice(i2, i2 + 1500)
  ok(/world: 'MAIN'/.test(seg2), '★ sheet.read 走 MAIN world')

  // 其它注入函数应该还是 ISOLATED（安全默认）
  ok(BG.includes("const world = (opts && opts.world === 'MAIN') ? 'MAIN' : 'ISOLATED'"),
     '默认仍是 ISOLATED')
}

// ── ⑥ 自包含 ──
console.log('\n──── ⑥ 自包含 ────')
{
  const topFns = [...BG.matchAll(/^(?:async\s+)?function\s+(\w+)\s*\(/gm)].map((m) => m[1])

  for (const fn of ['pageSheetProbe', 'pageSheetRead']) {
    const start = BG.indexOf(`function ${fn}(`)
    if (start < 0) { ok(false, `${fn} 存在`); continue }
    const nextFn = BG.indexOf('\nfunction ', start + 10)
    const body = BG.slice(start, nextFn > 0 ? nextFn : start + 12000)

    // 内部自己声明的函数名
    const inner = new Set([...body.matchAll(/(?:^|\s)function\s+(\w+)\s*\(/g)].map((m) => m[1]))
    const calls = [...body.matchAll(/\b(\w+)\s*\(/g)].map((m) => m[1])
    const bad = [...new Set(calls)].filter(
      (c) => topFns.includes(c) && c !== fn && !inner.has(c)
    )
    ok(bad.length === 0, `★ ${fn} 不依赖外部函数`, bad.join(',') || 'clean')
  }
}

// ── ⑦ 命令 ──
console.log('\n──── ⑦ 命令 ────')
for (const c of ['sheet.probe', 'sheet.read']) {
  ok(BG.includes(`'${c}'`), `${c} 已注册`)
}

console.log(`\n=== sheets 结果: pass=${pass} fail=${fail} ===`)
process.exit(fail ? 1 : 0)
