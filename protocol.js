/**
 * protocol.js — 扩展端与桥接端共享的契约
 *
 * 为什么需要：
 *   命令名和错误码原本散落在 impl.js、background.js、README.md 三处。
 *   改了一端忘了另一端，表现就是"报了个没人认识的错误码"，
 *   或者文档里写的码实际不存在。
 *
 * 用法：
 *   扩展（MV3 service worker，用 importScripts 或直接内联）
 *   桥（ESM，import { CMD, ERR } from './protocol.js'）
 *   测试（import 后逐项校验）
 *
 * 这个文件必须**零依赖、纯数据**，两端都能直接吃。
 */

/* ── 命令名 ──────────────────────────────────────────────────────────
 * 键是语义名，值是线上传的字面量。改字面量要同步改两端。
 */
export const CMD = {
  // 标签页
  TABS_LIST: 'tabs.list',
  TAB_INFO: 'tab.info',
  TAB_SNAPSHOT: 'tab.snapshot',
  TAB_CLICK: 'tab.click',
  // 意图级原语：按语义找元素并点 / 等页面稳定
  TAB_FIND_AND_CLICK: 'tab.findAndClick',
  TAB_WAIT_STABLE: 'tab.waitStable',
  TAB_TYPE: 'tab.type',
  TAB_KEY: 'tab.key',
  TAB_SCROLL: 'tab.scroll',
  TAB_NAVIGATE: 'tab.navigate',
  TAB_EVAL: 'tab.eval',

  TAB_RESOLVE: 'tab.resolve',  TAB_EVALUATE: 'tab.evaluate',   // 主世界 eval（不受 CSP 限制）
  TAB_DRAG: 'tab.drag',
  TAB_MOUSE: 'tab.mouse',
  TAB_SCREENSHOT: 'tab.screenshot',
  TAB_BATCH: 'tab.batch',
  TAB_CLOSE: 'tab.close',
  TABS_CLOSE: 'tabs.close',
  TABS_GROUP: 'tabs.group',

  // 窗口
  WINDOWS_LIST: 'windows.list',

  // 分组
  GROUP_ENSURE: 'group.ensure',
  GROUP_ASSIGN: 'group.assign',
  GROUP_LIST: 'group.list',
  GROUP_UPDATE: 'group.update',
  GROUP_CLOSE: 'group.close',

  // 租约
  LEASE_OPEN: 'lease.open',
  LEASE_RENEW: 'lease.renew',
  LEASE_ATTACH: 'lease.attach',
  LEASE_RELEASE: 'lease.release',
  LEASE_LIST: 'lease.list',

  // 调试
  COOP_PROGRESS: 'coop.progress',
  COOP_INSTALL: 'coop.install',
  COOP_STATUS: 'coop.status',
  COOP_WAIT: 'coop.wait',
  AUDIT_LIST: 'audit.list',
  AUDIT_CLEAR: 'audit.clear',
  AUDIT_STATS: 'audit.stats',
  SHEET_EXPORT: 'sheet.export',
  PAGE_STITCH: 'page.stitch',
  READ_FIELDS: 'read.fields',
  SHEET_EXTRACT: 'sheet.extract',
  WIN_AGENT_CREATE: 'win.agent.create',
  WIN_AGENT_LIST: 'win.agent.list',
  WIN_AGENT_CLOSE: 'win.agent.close',
  WIN_AGENT_TAB: 'win.agent.tab',
  INTENT_LIST: 'intent.list',
  INTENT_CONFIRM: 'intent.confirm',
  INTENT_CLEAR: 'intent.clear',
  NET_CAPTURE: 'net.capture',
  NET_STOP: 'net.stop',
  NET_LIST: 'net.list',
  NET_BODY: 'net.body',
  CONSOLE_LIST: 'console.list',
  CDP_RAW: 'cdp.raw',
  SNAP_CDP: 'snap.cdp',
  HIT_CDP: 'hit.cdp',
  MASKS_LIST: 'masks.list',
  MASKS_UNBLOCK: 'masks.unblock',
  LISTENERS_PROBE: 'listeners.probe',
  COMPOUND_READ: 'compound.read',
  STEALTH_APPLY: 'stealth.apply',
  NETWORK_START: 'network.start',
  NETWORK_LIST: 'network.list',
  NETWORK_DETAIL: 'network.detail',
  NETWORK_STOP: 'network.stop',
  WAIT_FOR: 'wait.for',
  TAB_DIALOGS: 'tab.dialogs',
  DOWNLOAD_AUTO: 'download.auto',
  DOWNLOAD_BLOB: 'download.blob',
  DOWNLOAD_SAVE: 'download.save',
  DOWNLOAD_LIST: 'download.list',
  DOWNLOAD_UI: 'download.ui',
  TASK_START: 'task.start',
  TASK_POLL: 'task.poll',
  TASK_ABORT: 'task.abort',
  SHEET_PROBE: 'sheet.probe',
  SHEET_READ: 'sheet.read',
  SCROLL_PROBE: 'scroll.probe',
  TAB_WHEEL: 'tab.wheel',
  TAB_SCROLL_UNTIL: 'tab.scrollUntil',
  FRAME_LIST: 'frame.list',
  TAB_CLICK_AT: 'tab.clickAt',
  DEBUG_INFO: 'debug.info',
  // 控制台命令（sidePanel 用，不走桥）
  GUARD_STATUS: 'guard.status',
  GUARD_SET_TIER: 'guard.setTier',
  GUARD_SET_KILL: 'guard.setKill',
  GUARD_CLEAR_LOG: 'guard.clearLog',
  GUARD_SET_BLOCKED: 'guard.setBlocked',
  GUARD_SET_TRUST: 'guard.setTrust',
  DEBUG_UA: 'debug.ua',
  THEME_ICON: 'theme.icon',
  DEBUG_DETACH_ALL: 'debug.detachAll',

  // 宿主本地命令（不转发给扩展）
  HOST_FIX_SILENT_DEBUGGER: 'host.fix-silent-debugger',
  HOST_INFO: 'host.info',
  HOST_SHUTDOWN: '__host.shutdown',
}

/* ── 错误码 ──────────────────────────────────────────────────────────
 * 每个码都要在 README 的错误码表里有一行。测试会校验这个一致性。
 */
export const ERR = {
  OUT_OF_VIEWPORT: 'out_of_viewport',
  NOT_VISIBLE: 'not_visible',
  INTERCEPTED: 'intercepted',
  TAB_BACKGROUND: 'tab_background',
  BUDGET_EXCEEDED: 'budget_exceeded',
  PRECONDITION_FAILED: 'precondition_failed',
  TAB_CREATE_FAILED: 'tab_create_failed',
  WINDOW_CLOSE_FAILED: 'window_close_failed',
  WINDOW_CREATE_FAILED: 'window_create_failed',
  NO_AGENT_WINDOW: 'no_agent_window',
  EFFECT_UNKNOWN: 'effect_unknown',
  EMPTY_SHEET: 'empty_sheet',
  SHEET_READ_FAILED: 'sheet_read_failed',
  FIELDS_READ_FAILED: 'read_failed',
  BODY_GONE: 'body_gone',
  NOT_ACTIONABLE: 'not_actionable',
  TAB_AMBIGUOUS: 'tab_ambiguous',
  PAGE_BUSY: 'page_busy',
  CDP_UNSUPPORTED: 'cdp_unsupported',
  DOWNLOADS_FAILED: 'downloads_failed',
  PERMISSION_MISSING: 'permission_missing',
  UNSUPPORTED: 'unsupported',
  EVAL_TIMEOUT: 'eval_timeout',
  // 跨域 frame 执行
  FRAME_CONTEXT_FAILED: 'frame_context_failed',
  FRAME_EVAL_FAILED: 'frame_eval_failed',
  // 连接层
  DISCONNECTED: 'extension_disconnected',
  TIMEOUT: 'timeout',
  NATIVE_HOST_MISSING: 'native_host_missing',

  // 授权
  WRITE_NOT_ALLOWED: 'write_not_allowed',
  DANGER_CONFIRM_REQUIRED: 'danger_confirm_required',

  // 参数
  BAD_ARGS: 'bad_args',
  NO_TAB: 'tab_not_found',
  NO_TAB_LEGACY: 'no_tab',   // 扩展侧旧写法，保留兼容

  // 页面限制（细分，让调用方知道能不能换条路）
  RESTRICTED_PAGE: 'restricted_page',
  RESTRICTED_STORE: 'restricted_store',
  RESTRICTED_PDF: 'restricted_pdf',
  RESTRICTED_EXTENSION: 'restricted_extension',

  // ref / 快照
  STALE_REF: 'stale_ref',
  // 语义查找的结果
  NOT_FOUND: 'not_found',
  AMBIGUOUS: 'ambiguous',
  STALE_SNAPSHOT: 'stale_snapshot',

  // 调试器
  DEBUGGER_BUSY: 'debugger_busy',
  DEBUGGER_FAILED: 'debugger_failed',
  CDP_FAILED: 'cdp_failed',

  // 截图
  CAPTURE_UNAVAILABLE: 'capture_unavailable',
  CAPTURE_FAILED: 'capture_failed',

  // 动作
  INJECT_FAILED: 'inject_failed',
  EVAL_FAILED: 'eval_failed',
  NAVIGATION_INTERRUPTED: 'navigation_interrupted',
  NO_HISTORY: 'no_history',
  CREATE_FAILED: 'create_failed',
  UNKNOWN_COMMAND: 'unknown_command',

  // 通用
  EXT: 'extension_error',
  NO_ATTACHMENTS: 'attachments_unavailable',
  TAB_DISCARDED: 'tab_discarded',
}

/* ── 错误码 → 人类可读的修复建议 ─────────────────────────────────────
 * README 的错误码表从这里生成，避免文档漂移。
 */
export const ERR_HINT = {
  [ERR.TAB_AMBIGUOUS]: '有多个标签可选。先 browser_tab_which 看候选，然后显式传 tabId',
  [ERR.EMPTY_SHEET]: '没读到列名，可能不是表格页面或有虚拟滚动',
  [ERR.FIELDS_READ_FAILED]: '只读字段读取失败，看 message',
  [ERR.SHEET_READ_FAILED]: '表格读取失败，看 message。先 browser_sheet_probe 确认类型',
  [ERR.INTERCEPTED]: '点击点被其他元素挡住（遮罩/蒙层）。先关掉它再点，不要 force',
  [ERR.NOT_VISIBLE]: '目标尺寸为 0，不可见',
  [ERR.OUT_OF_VIEWPORT]: '目标中心不在视口内，可能是 fixed 或裁切',
  [ERR.TAB_BACKGROUND]: '标签在后台被节流，切到前台再操作',
  [ERR.NO_AGENT_WINDOW]: '没有任务窗口。先 browser_window create，再 addTab',
  [ERR.WINDOW_CREATE_FAILED]: '建窗口失败，看 message',
  [ERR.WINDOW_CLOSE_FAILED]: '关窗口失败，可能已经关了',
  [ERR.TAB_CREATE_FAILED]: '建标签失败，看 message',
  [ERR.PRECONDITION_FAILED]: '输入前条件不满足，页面状态已变。重新观察后再决定',
  [ERR.BUDGET_EXCEEDED]: '超出节点/字节/时间预算。降 maxRows/maxCols/maxNodes 或拆小步',
  [ERR.TAB_DISCARDED]: '标签页已休眠，内容不在内存',
  [ERR.EFFECT_UNKNOWN]: '操作可能已生效但没拿到确认。先在页面核对结果，再用 browser_intent confirm 标记状态，避免重复执行',
  [ERR.BODY_GONE]: '响应体已被浏览器丢弃。请求完成太久或页面已导航',
  [ERR.NOT_ACTIONABLE]: '元素不可点击（被遮挡/动画中/禁用）。传 strict:false 可强制尝试',
  [ERR.PAGE_BUSY]: '页面负载过高（生图/渲染/大批量 DOM 更新），等它跑完再试；长活改用 browser_task_start 拆步',
  [ERR.UNSUPPORTED]: '当前浏览器/版本不支持该 API。换 Chrome 120+ 或更新扩展',
  [ERR.PERMISSION_MISSING]: '少了权限。去 chrome://extensions 重载扩展以应用新权限',
  [ERR.DOWNLOADS_FAILED]: 'chrome.downloads 报错，看 message 里的具体原因',
  [ERR.CDP_UNSUPPORTED]: '这个 CDP 方法在当前 target 上不可用（Browser domain 需要 browser target）',
  [ERR.EVAL_TIMEOUT]: '脚本跑太久被中断。拆成小步：每次只做一件事，或分开多次调用',
  [ERR.FRAME_CONTEXT_FAILED]: '无法为该 frame 建执行上下文。先 browser_frames 确认 frameId 还有效（frame 可能已导航）',
  [ERR.FRAME_EVAL_FAILED]: '在指定 frame 里执行失败。确认 frameId 有效；frame 内不支持页面 JS 状态，只能操作 DOM',
  [ERR.DISCONNECTED]: 'browser_status 看连接数；点扩展图标唤醒',
  [ERR.TIMEOUT]: '页面可能卡住；先 browser_snapshot 探状态',
  [ERR.NATIVE_HOST_MISSING]: '重跑 install 脚本装 native messaging 宿主',
  [ERR.WRITE_NOT_ALLOWED]: '在侧边栏把该域名设为「可写」，或本次调用传 allowWrite: true',
  [ERR.DANGER_CONFIRM_REQUIRED]: '确认要执行就再调一次并传 confirmDanger: true',
  [ERR.BAD_ARGS]: '看 message 里的具体字段',
  [ERR.NO_TAB_LEGACY]: '重新 browser_tabs 拿 id（扩展侧旧写法，与 tab_not_found 同义）',
  [ERR.NO_TAB]: '重新 browser_tabs 拿 id',
  [ERR.RESTRICTED_PAGE]: '换普通网页标签',
  [ERR.RESTRICTED_STORE]: '换页面，任何扩展都动不了',
  [ERR.RESTRICTED_PDF]: '先下载原文件',
  [ERR.RESTRICTED_EXTENSION]: '换页面',
  [ERR.NOT_FOUND]: '换个措辞（用按钮上的实际文字），或先 browser_snapshot 看看有什么',
  [ERR.AMBIGUOUS]: '从返回的 candidates 里选一个 ref，或加 role / selector 收窄',
  [ERR.STALE_REF]: '重新 browser_snapshot 取新 ref',
  [ERR.STALE_SNAPSHOT]: '重新 browser_snapshot',
  [ERR.DEBUGGER_BUSY]: '关掉 DevTools 或其他调试扩展再试',
  [ERR.DEBUGGER_FAILED]: '标签可能已被回收；重试',
  [ERR.CDP_FAILED]: '重试；持续失败就换 DOM 模式',
  [ERR.CAPTURE_UNAVAILABLE]: '传 keepForeground: true 或先切到该标签',
  [ERR.CAPTURE_FAILED]: '重试；整页截图可降 maxHeight / maxWidth',
  [ERR.INJECT_FAILED]: '页面可能刚导航；重试',
  [ERR.EVAL_FAILED]: '看 message 里的 JS 错误',
  [ERR.NAVIGATION_INTERRUPTED]: '重新取快照，从剩余动作继续',
  [ERR.NO_HISTORY]: '同文档换 query 不产生历史，属正常',
  [ERR.CREATE_FAILED]: '重试；已内置 3 次兜底',
  [ERR.UNKNOWN_COMMAND]: '扩展版本可能太旧，去 chrome://extensions 刷新',
  [ERR.EXT]: '看 message',
  [ERR.NO_ATTACHMENTS]: 'DSH 的附件服务不可用',
}

/** 所有合法的错误码集合（测试用）。 */
export const ALL_ERROR_CODES = new Set(Object.values(ERR))

/** 所有合法的命令名集合（测试用）。 */
export const ALL_COMMANDS = new Set(Object.values(CMD))
