# Changelog

本文件记录每个版本**用户能感受到的变化**，以及过程中踩过的坑。
格式参考 [Keep a Changelog](https://keepachangelog.com/)。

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
