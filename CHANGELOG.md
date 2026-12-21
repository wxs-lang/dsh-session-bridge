# Changelog

本文件记录每个版本**用户能感受到的变化**，以及过程中踩过的坑。
格式参考 [Keep a Changelog](https://keepachangelog.com/)。

---

## [2.11.3] — 2026-12-21

两处稳定性修复，都来自真实使用中的坑。

### 修复

**快照 text 被 JS 源码淹没**

抖店商品页有大段内联 webpack bundle（27 万字符），`bodyEl.textContent` 把 `<script>`
源码全算进去，text 字段前几千字符全是 JS，正文被挤没。外部扩展注入的 script 同样污染。

修法：取文本前 `cloneNode(true)` 复制 body（不动真实 DOM），删掉
`script/style/noscript/template/svg/canvas/iframe/object/embed` 再取文本。
clone 是纯内存操作，不触发真实页面重排。

实测：修复前 text 开头 `window.gfdatav1={...}`、27 万字符；修复后开头
`反馈 返回首页 巨量千川...`、2586 字符纯正文。

**SW 冷启动后 sticky 丢失**

MV3 Service Worker 闲置被回收，内存里的 `stickyTabId` 清零，多标签路由退回启发式漂移。
修法：sticky 写入 `chrome.storage.session`（跨 SW 生命周期保留），启动时恢复。
storage 不可用时静默降级到纯内存。

### 数字

- 全量测试 876 项 + SW 11 项——全过
- 符号 diff：无缺失

---

## [2.11.2] — 2026-12-11

### 修复

**`browser_navigate` 同时传 `browser` 和 `tabId` 时路由失败**

调用：

```js
browser_navigate({ browser: 'qqbrowser', url: 'https://...', newTab: true })
```

报 `extension_disconnected`：命令有连接支持，但 `brand=qqbrowser` 下没有可用目标。

根因：`_send()` 里 tabId 归属路由带 `!brand` 条件——只要传了 `browser/brand`，
就算明确给了 tabId 也跳过归属路由，硬走 brand 匹配。而 QQBrowser 直连的
capabilities 恰好不含 `tab.navigate`（旧命令集），NativeHost relay 虽支持但被
`real` 过滤排除 → 找不到目标。

tabId 归属是比 brand 更精确的路由（一个 tabId 唯一属于一个连接）。修法：
把 tabId 归属提到 brand 之前——只要归属连接支持该命令就走它，brand 只作兜底
（显式 brand 时要求归属连接品牌匹配）。

复现验证：同样的 `browser:'qqbrowser'` + tabId 导航，修复前报 disconnected，
修复后正常打开页面。

### 数字

- 全量测试 876 项全过
- 版本 2.11.2

---

## [2.11.1] — 2026-12-09

修两处实际问题，都来自一次真实的 NAS 运维（给群晖 DSM 加 SSH 公钥那天）。

### 修复

**`browser_find_click` 和 `browser_snapshot` 的元素集不一致**

DSM Container Manager 的菜单是：

```html
<li class="module-item-option" style="cursor:pointer">
  <div class="module-item-text">容器</div>
</li>
```

没有 `role`、没有 `tabindex`、没有 `onclick`。快照有 cursor:pointer 补扫，能看到它；
`find_click` 的候选选择器只有 `a/button/[role]/[onclick]/[tabindex]`，报 `not_found`。

结果就是：调用方找不到元素 → 退回坐标 → DSM 页面一重载坐标全变 → 点到「日志中心」。

修法：`pageFindElements` 的候选选择器补齐 `li/td/tr/span/div/label`，并加受控的
cursor:pointer 补扫（上限 2000 节点 / 80 个）。

**`browser_dialogs` 认不出 Vuetify 通知**

DSM 右上角那个「管理员帐户安全性 / 默认 admin 容易被暴力破解」提示是
`.v-notification-wrapper`，原来的选择器没有它。已补 `.v-notification`、`.v-snack`、
`.el-notification`、`.ant-notification`、`.toast` 等。

### 新增

**跨域 iframe 的语义定位**

以前跨域 iframe 内部拿不到 ref，只能 `browser_frames` 看结构 + `browser_click_at`
按坐标点。现在四个工具支持 `frameId`：

```js
browser_frames({ tabId })                          // 拿到 iframe 的 frameId
browser_snapshot({ tabId, frameId })               // 在该 frame 内取 ref
browser_click({ tabId, frameId, ref })             // 在该 frame 内点
browser_find_click({ tabId, frameId, text })       // 在该 frame 内找并点
```

底层新增 `injectInFrame()`：CDP `Page.createIsolatedWorld({frameId})` → contextId
→ `Runtime.evaluate({contextId})`。隔离世界能读 DOM（语义定位只要元素），
读不到页面 JS 变量——可接受。同一个 frame 的 contextId 会缓存。

限制：
- `frameId + x/y` 坐标点击不支持（坐标相对主视口，iframe 内需换算），请改用 ref
- `browser_eval` 暂不支持 frameId（读 frame 内 JS 状态留待下一轮）

### 数字

- 工具 69 个不变，新增 2 个错误码（`frame_context_failed` / `frame_eval_failed`）
- 全量测试 876 项 + SW 11 项 + 跨域 E2E 6 项 —— 全过
- E2E 真跨域：`localhost:41301` 嵌 `localhost:41302`（不同端口 = 不同 origin），
  验证 frames 列出 → snapshot 取 ref → click 点中 → find_click 直点，全程零坐标

---

## [2.11.0] — 2026-12-07

三处改动，全部来自一次真实的 NAS 运维：给群晖 DSM 加 SSH 公钥、开 22 端口。
那天在网页上要关 5 个层叠弹窗、要在两个同名元素里选对一个、点完之后不知道点到了什么，
每件事都靠截图猜，绕了一个多小时。

### 新增

**`landedOn` —— 点击结果告诉你实际命中了什么**

以前 `browser_click` 只返回 `clicked: { hit: "ref" }`，点歪了也看不出来。

现在多一个字段：

```json
"landedOn": {
  "tag": "button",
  "id": "btnA",
  "cls": "x-btn-text",
  "text": "应用",
  "relation": "other"
}
```

`relation` 是 `self` / `child` / `ancestor` / `other`。点偏时附 `chain`（命中元素的
祖先链，最多 4 层），一眼能看出真正的可点元素在哪一层。

链接导航型点击（异步 `setTimeout` 里触发）走的是 `deferred` 分支，以前这个分支
直接 return，连 `clicked` 都拿不到，现在同样带 `landedOn` —— 这类最容易被遮罩挡住
却以为点到了。

**`browser_dialogs` —— 一次处理所有弹窗**

```js
browser_dialogs({ tabId, action: 'list' })              // 全部列出
browser_dialogs({ tabId, action: 'close' })             // 全关
browser_dialogs({ tabId, action: 'close', only: '防火墙' })  // 只关匹配的
browser_dialogs({ tabId, action: 'close', keep: '上传' })    // 保留匹配的
```

`list` 给出每个弹窗的标题文本、类名、id、位置、z-index，以及里面每个按钮的文字和坐标。
自动去重：外层 wrap 与内层 dialog 只留内层。

关闭按三级降级：ExtJS `Ext.getCmp(id).destroy()` → 点「取消/关闭/忽略/否」这类安全按钮
→ DOM 移除。不会去点「确定/保存」，避免误提交。

选择器覆盖 ExtJS、Element UI、Ant Design、Arco、Vuetify，加上
`modal/dialog/popup/overlay/mask/scrim/backdrop` 通用类名，以及
`position:fixed` + `z-index` 的兜底匹配。

**`visible` + `nameIndex` —— 同名元素分得清**

DSM 的「任务计划」在 DOM 里有两份，一份 `rect` 全 0（隐藏的菜单副本），一份是真按钮。
以前只给 bounds，看不出哪个是隐藏的。

现在每个元素带 `visible`：computed style 的 `display`/`visibility`/`opacity`，
再加最多 8 层祖先链检查（祖先被 `display:none` 也看不见）。

同名元素自动编号，可见的排前面：

```
e2-2  visible=true  nameIndex=1  nameTotal=2
e2-3  visible=true  nameIndex=2  nameTotal=2
```

配合原有的 `ctx`（在哪个容器里）一起看，基本不会点错。

### 数字

- 工具 69 个，扩展命令 75 条
- 单元/契约测试 977 项，SW 加载 11 项，新增 E2E 15 项 —— 全过
- 完整 E2E 114/115（1 项是已知限制：`cmdTabClick` 的 CDP 路径绕过指纹找回）

---

## [2.10.1] — 2026-12-02

补完 vs BrowserSkill 的最后六项差距。

### 新增

**ARIA 表格支持** —— `browser_sheet_extract` 现在自动识别三种表格：
- 原生 `<table>`
- `role="grid"` / `treegrid` / `table`
- 按面积自动选（也可传 `kind` 强制）

ARIA 特有处理：
- 按 `aria-rowindex` 排序（虚拟列表会复用 DOM 节点，DOM 顺序 ≠ 逻辑顺序）
- 拆分行拼合：固定列容器和滚动列容器靠相同 rowindex 合并
- `aria-rowcount` / `aria-colcount` 对照完整度

**人工介入精细判定** —— 探针从「只记时间戳」升级为状态机：
- `ime_composing` 输入法组合中不打扰
- `dragging` 拖动中不打扰
- `editing` 持续编辑要离开才结束（不是固定 2 秒）
- `recent_input` 单次点击后安静即可继续

**部分完成识别** —— `browser_coop({ action: 'progress' })`
读回用户改过哪些字段、当前值是什么，Agent 可跳过已完成步骤。

### 数字

- 工具 56 个，扩展命令 74 条
- 测试 963 项（连跑 3 次稳定）

---

## [2.10.0] — 2026-12-02

通读 BrowserSkill 官方文档后，补四项能力。

### 新增

**`browser_sheet_extract` —— 表格深度提取**
原生 `<table>` 按 HTML 表格模型解析，补齐旧适配器丢掉的信息：
- `columns[].headerPath` 多级表头路径（如 `["销售额","本月"]`）
- `spans` 合并单元格（rowSpan/colSpan），被覆盖位置按官方约定置 null 而非复制值
- `rowSources` 每行在 DOM 里的位置，便于溯源
- `coverage.dataset_complete` **永不谎报 true** —— 只有 `incomplete` / `unknown`

**`browser_read` —— 只读字段通道**
和 `browser_eval` 分开：这是固定函数+校验参数，只读不写。
- 字段规格：`text` / `value` / `checked` / `exists` / `attribute` / `href`
- 密码框、银行卡、隐藏域的值不读，返回 null 并列入 `redacted`
- 相对选择器多匹配时报 `ambiguous`，不随便挑
- 用原生 `Node.prototype.textContent` getter，不被页面 hook 影响

**输入前条件校验（`expect`）**
给 `click` / `type` / `key` / `clickAt` / `findAndClick` / `drag` 传条件数组，
输入前逐条校验，不满足就报 `precondition_failed` 并给出期望值/实际值，**不执行操作**。
支持 `text` / `value` / `checked` / `exists` / `attribute` 五种条件。

**统一预算**
节点数 / 字节数 / 时间三重上限，超限报 `budget_exceeded`，不返回"看起来成功但数据不全"的结果。

### 数字

- 工具 56 个，扩展命令 78 条
- 测试 930 项

---

## [2.9.4] — 2026-12-02

独立任务窗口 —— 任务不再碰你的标签栏。

### 新增

- **`browser_window`** —— 建独立窗口跑任务。
  `create` / `list` / `addTab` / `close`。
  默认 `focused: false`，不抢焦点。
- **隔离模式** —— 给任意操作传 `agentWindow: true`，
  找标签时只在这个窗口里找，38 处调用点全部支持。
  没有任务窗口时报 `no_agent_window`，不会悄悄落到你的标签上。

### 已知限制（Chrome 公共 API 边界）

- 无法保证零瞬时激活 —— 某些页面弹原生窗口时仍会短暂抢焦点
- 无法把焦点恢复给其他应用
  （BrowserSkill 的 README 也承认这两点）

### 数字

- 工具 54 个，扩展命令 75 条
- 测试 873 项

---

## [2.9.3] — 2026-12-02

修一个会导致**重复下单**的隐患。

### 修复

**副作用账本**（对标 BrowserSkill IntentWal）
CDP 断开时我的重连逻辑会重放操作。如果第一次「提交订单」已经把请求
发出去了，重放就是下第二单。

现在可能产生服务端状态的命令（click / type / key / navigate / drag）
都走账本，三态记录：

- `committed` 明确成功 → 不重做
- `failed` 明确失败 → 可安全重做
- `unknown` 无法判断 → **禁止自动重试**，报 `effect_unknown` 要求人工核对

用 `browser_intent` 查账本、确认状态。

### 数字

- 工具 53 个，扩展命令 71 条
- 测试 854 项

---

## [2.9.2] — 2026-12-02

对标腾讯 BrowserSkill 补四项能力。

### 新增

- **网络证据链** — 点了没反应时能看到它到底发了什么请求。
  `browser_net_capture` / `net_list` / `net_body` / `net_stop` / `browser_console`。
  环形缓冲 500 条，敏感头（Authorization/Cookie）自动脱敏，detach 时标记捕获失效。
- **共享控制** — 你操作时我让开。页面内装探针只认真实输入（`isTrusted`），
  `browser_coop({ action: 'wait' })` 等用户停手再继续。
- **操作审计** — 记录每一步做了什么。只记元数据，不记页面内容和表单值。
- **表格导出** — `browser_sheet_export` 直接产出 CSV/TSV/JSON。
  默认加 BOM（中文 Excel 不乱码），前导 `= + - @` 加 `'` 防公式注入。
- **分段长截图** — `browser_long_screenshot` 逐屏滚动拼接，
  能拿到虚拟列表的真实全部内容（`fullPage` 只能截第一屏）。
  用真实 `scrollY` 定位（虚拟列表会吸附），截完还原滚动位置。

### 数字

- 工具 52 个，扩展命令 67 条
- 测试 835 项

---

## [2.9.1] — 2026-12-01

修三个会让插件「看起来没反应」的问题。

### 修复

- **Service Worker 注册失败** — 加拟人化代码时把 `cmdTabMouse` 写成了
  `cmdMouseMove`，handlers 求值时抛 `ReferenceError`，整个 SW 挂掉，
  `connectNative()` 从未执行，桥永远显示 `connections: 0`。
  新增 `test/sw-load.mjs`：用 chrome stub 真跑一遍 SW 顶层代码，这类错误在提交前就能发现。
- **native host 被反复误杀** — 桥判定「15 秒没收到扩展能力清单 = 孤儿」并 close，
  但 MV3 SW 空闲 30 秒就回收，导致 native host 活了 15 秒就被杀、无限循环。
  graceMs 放宽到 90 秒，且 `brand=NativeHost` 有父进程时直接跳过。
- **重连用 setTimeout 会丢** — MV3 SW 回收后定时器消失，永不重连。
  改用 `chrome.alarms` 看门狗（30 秒周期，浏览器级持久化）。

### 加固

- **扩展 ID 固定** — manifest 加 `key`，以后改代码/换路径 ID 都不变。
  这之前是 native messaging 被拒（ID 与 `allowed_origins` 不匹配）的根因。
- **`allowed_origins` 覆盖所有可能 ID**，无论 Chrome 用哪个都能连。

### 新增

- **拟人化输入**（默认关闭）：Bézier 鼠标轨迹、逐字符打字（3% 打错重打）、
  惯性滚动。`human: true` 开启，代价是一次点击 300~800ms。
- **Actionability 检查**：点之前确认元素可见/可用/稳定/未被遮挡，
  `strict: true` 时被遮挡直接报 `not_actionable` 并说明被谁遮住。
- **CDP 命令预算**：每 tab 记滑动窗口，3 秒内超 40 条标 warn（防命令风暴被行为分析盯上）。

### 数字

- 工具 43 个，扩展命令 54 条
- 测试 723 项

---

## [2.9.0] — 2026-11-29

这一版把「浏览器里那些读不到的数据」和「点了没反应的下载」一起解决了。

### 新增：5 个在线表格适配器

Canvas 渲染的表格（腾讯文档、飞书多维表格、企业微信智能表格）DOM 里一个格都没有，
之前完全读不到。现在走各家内部数据 API：

| 适配器 | 数据路径 | 实测 |
|---|---|---|
| `wecom-smartsheet` | React container → `editor.getCurrentTable()` | 1965 条 |
| `feishu-bitable` | `faster-view` fiber → `renderer.getActiveTable()` | 387 条 |
| `tencent-docs` | `SpreadsheetApp.workbook.cellDataGrid` | 148 行 × 8 列 |
| `luckysheet` | `window.luckysheet` | 通用 |
| `handsontable` | `hotInstance` | 通用 |
| `ag-grid` | `__agComponent` | 通用 |
| `html-table` | DOM `<table>` | 通用 |

配套两个工具：

- **`browser_sheet_probe`** — 认表格类型，告诉你能读什么
- **`browser_sheet_read`** — 分层读取，`mode: meta / rows / aggregate`，
  支持 `fields` 选列、`where` 筛选、`aggregate` 分组汇总

关键修复：`fieldsMap` 是 `Map` 实例不是普通对象；腾讯文档的值是 `{key, value}`
多层包裹；企微的选项字段返回的是选项 ID 要查 `property.options` 转文字。

### 新增：虚拟列表 + 懒加载

虚拟列表不靠原生 overflow 滚动，设 `scrollTop` 无效。

- **`browser_scroll_probe`** — 探测容器类型（native / virtual）
- **`browser_wheel`** — 派发真实 wheel 事件
- **`browser_scroll_until`** — 循环滚动直到目标出现，自动等渲染

### 新增：Shadow DOM 穿透

`document.querySelectorAll` 进不了 shadow root。

改成递归遍历 + 用 `window.__dshRefMap` 存真实元素引用（Map 不受 shadow 边界限制）。
5 份 `resolveRef` 全部改为「先查 Map，再退回 querySelector」。

### 新增：跨域 iframe

- **`browser_frames`** — CDP `Page.getFrameTree` 列出所有 frame（含跨域）
- **`browser_click_at`** — CDP `Input.dispatchMouseEvent` 按坐标点击，能穿 iframe 边界

### 新增：长任务轮询（绕开 CDP 8 秒硬限）

实测 Chrome 的 `Runtime.evaluate` + `awaitPromise` 在 **6~8 秒必断**：

```
sleep 3s → OK
sleep 5s → OK
sleep 8s → FAIL  (Detached while handling command)
```

这是 Chrome 内部限制，调大我们的 timeout 完全无效。

所以把长活拆成「启动 + 轮询」：

- **`browser_task_start`** — 页面自己跑，立刻返回 taskId
- **`browser_task_poll`** — 短命令查进度，不受硬限影响

### 新增：下载控制（静默保存）

浏览器的「新建下载任务」弹窗是 chrome 层 UI，页面里的 `a[download]`
和 `showSaveFilePicker()` 都绕不过。

- **`browser_download_save`** — `chrome.downloads.download({ saveAs: false })` 静默保存
- **`browser_download_list`** — 查下载记录和真实路径
- **`browser_download_ui`** — 开关下载 UI，**带 TTL 自动恢复**

可控性设计：
- 不默认关 UI（会影响用户其他下载）
- 关的时候带 TTL（默认 5 分钟），到期自动开回来
- 所有操作留审计日志

新增权限：`downloads`、`downloads.ui`

### 修复：CDP 断连自愈

`Detached while handling command` 是常态中断（导航 / DevTools 抢占 / SW 回收）。

三层防御：
1. **错误分类** — 区分可重试 / 目标已消失
2. **自动重连** — detach 后重新 attach + 重放原操作
3. **SW 保活** — 有租约时 24 秒心跳，防 MV3 回收

`Runtime.evaluate` 加 25 秒超时（低于 SW 30 秒回收线）。

### 修复：`browser_snapshot` 崩溃

改 Shadow DOM 时删掉了 `candidates` 变量，但 `costMs` 那行还在引用，
导致所有快照报 `candidates is not defined`。

### 修复：`browser_find_click` 从来没工作过

`pageFindElements` 引用了顶层的 `matchScore` / `normText`，
但 `executeScript` 注入只带函数自己的源码，外部符号全是 undefined。

同一个坑还踩了 `resolveRef`。所有 `pageXxx` 函数现在都自包含，
`test/selfcontained.mjs` 专门守这条。

### 数字

- 工具数：34 → **37**
- 扩展命令：47 → **51**
- 测试断言：380 → **620**
- 新增测试文件：`scrolling.mjs` / `shadow.mjs` / `sheets.mjs` /
  `cdp-reliability.mjs` / `download.mjs`

---

## [2.3.1] — 2026-11-23

首个公开版本。

### 它做什么

通过一个 MV3 扩展加 WebSocket 桥，把 DSH 接到**你已经登录的那个浏览器**上：
点击、输入、截图、开关标签、分组、租约。不新开实例，不抢焦点，多浏览器可同时接入。

24 个 `browser_*` 工具，29 个扩展命令，128 项测试断言。

### 安全

桥监听在 `127.0.0.1`，但这不是安全边界 —— 任何网页都能
`new WebSocket('ws://127.0.0.1:39401')`，连上就能借用户已登录的浏览器
发请求、读页面、截屏。三道防线：

- **Origin 校验**：浏览器发 WebSocket 一定带 `Origin` 头，Node 的 `ws` 客户端不带。
  用这个差别区分网页与扩展/宿主，只放行 `chrome-extension://` 与无 Origin。
- **Host 校验**：挡住 DNS rebinding —— 攻击者把 `evil.com` 解析到 `127.0.0.1` 后，
  网页里 `fetch('http://evil.com:39401/')` 就能读到状态。服务端按 `Host` 头拦。
- **`/rpc` 令牌**：调试通道要 32 位随机 token；状态接口默认不返回 token
  （否则 `GET /` 就成了 token 分发器）。

`test/security.mjs` 用 15 项断言覆盖这三条。

### 关键设计

- **后台截图不抢焦点**：CDP `Page.captureScreenshot` 直接向渲染器要一帧，
  而不是 `captureVisibleTab`（后者只能截可见标签，必须先切前台）
- **点导航链接不卡死**：`el.click()` 触发导航会销毁页面 JS 上下文，
  那一行永远不返回。改成先返回结果、下一宏任务再点
- **双引擎输入**：普通点击走 DOM 注入；只认 `isTrusted` 的站点走 CDP
  `Input.dispatchMouseEvent` / `dispatchKeyEvent`
- **多浏览器不串台**：不靠「挑一个连接」，而靠认领 —— `tabId` 全局唯一，
  桥记住每个 tabId 归哪个连接
- **原生宿主保活**：MV3 的 Service Worker 闲置约 30 秒被浏览器卸载，
  WebSocket 跟着断。宿主进程由浏览器负责拉起，扩展醒来即 `connectNative()`
- **热重载**：ESM 模块缓存是进程级、不可清除的，`fiber.restart()` 只重跑
  `apply()`。实现放进 `impl.js`，入口用 mtime 做 query 破坏缓存

### 安装

`install.ps1` 一键安装：复制插件、装 `ws`（按 `.npmrc` → 官方源 → 国内镜像，
90 秒超时）、写原生宿主清单、注册三个浏览器、自动检测已装扩展 ID、
可选自动改 `cordis.patch.yml`。

扩展本身必须手动在 `chrome://extensions` 加载 —— Chrome 137+ 移除了
`--load-extension`，没有绕过的办法。

### 已知边界

只支持 Chromium 系 · `chrome://` 内部页禁止注入 · 快照只覆盖当前视口附近 ·
超 8 万字符页面文本改为粗略提取 · 截图只含可视区 · 原生宿主需按平台注册
（Windows 有 `.cmd` 启动器，macOS / Linux 要写等价脚本）· 需要 DSH，不是独立 CLI

---

## 开发过程中踩过的坑

留在这里，省得后来者重走一遍。

| 坑 | 症状 | 根因 | 解法 |
|---|---|---|---|
| `.zip` 当 tarball | 市场生成脚本报 `must point at a .tgz` | 约定用 `.tgz` | `npm pack` |
| README 没重生成 | PR 的 `READMEs match data/plugins` 失败 | README 由脚本生成 | `node scripts/generate-readme.mjs` |
| 改了代码不生效 | 文件改了行为没变 | DSH 从 `node_modules/` 读物理副本而非 `vendor/` 原件 | 同步两份，或声明 `file:` 依赖 |
| 热重载后工具绑旧实例 | 扩展连着但报 `extensions: 0` | 工具注册时闭包捕获了那刻的 `bridge`；`globalThis` 只在第一代赋值；`reload()` 没停旧监听 | `liveBridge()` 代理 + 无条件覆盖 `globalThis` + reload 前先 `stop()` |
| `fetch` 测 Host | 看着没生效 | `fetch` 不允许伪造 `Host` 头 | 用原始 TCP socket |
| token 泄露 | `GET /` 吐出 `rpcToken` | 状态接口无条件带该字段 | 只在带对 token 时返回 |
| 脚本删自己 | `install.ps1` 跑一半目录没了 | `$PSScriptRoot` 就是目标目录 | 比对 `Resolve-Path` 后跳过 |
| `.ps1` 语法错 | 中文乱码 + 括号不配对 | PowerShell 5.1 无 BOM 时按 GBK 读 | UTF-8 with BOM + CRLF |
