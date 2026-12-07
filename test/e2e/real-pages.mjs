#!/usr/bin/env node
/**
 * 把真实页面踩过的坑做成 E2E fixture。
 *
 * 每个 fixture 都是「真实页面结构的简化复刻」，专门测那些
 * 我手动调试时才发现的边界情况。
 *
 * 已收录：
 *   /real/nested-text   text 匹配的祖先冗余（阿里云控制台）
 *   /real/drawer-title  抽屉标题同名（阿里云控制台）
 *   /real/hidden-menu   隐藏菜单占满快照名额（阿里云控制台）
 *   /real/dsm-menu      cursor:pointer 无 role（Synology DSM）
 *   /real/virtual-list  虚拟列表行序错乱
 */

export const REAL_PAGES = {
  /* ── 阿里云控制台复刻 ──
   * 踩过的坑：
   *   text='更多实例' 精确命中 7 个
   *     - 4 个是同一条 DOM 链的嵌套层
   *     - 3 个在右侧抽屉标题里
   *   旧逻辑无法收敛 → 调用方只能猜坐标
   */
  '/real/nested-text': `<!DOCTYPE html><html><head><meta charset="utf-8">
<title>nested-text</title></head><body style="font-family:sans-serif;padding:20px">
<div id="app">
  <div class="panel" style="border:1px solid #ccc;padding:12px;width:800px">
    <div class="swas-space swas-space-horizontal" style="cursor:pointer;display:inline-block">
      <div class="swas-space-item" style="cursor:pointer">
        <div style="cursor:pointer;padding:2px 8px">更多实例</div>
      </div>
    </div>
  </div>
  <div class="swas-drawer" style="margin-top:20px;border:1px solid #999;width:600px">
    <div class="swas-drawer-header">
      <div class="swas-drawer-header-title">
        <div class="swas-drawer-title">更多实例</div>
      </div>
    </div>
    <div class="swas-drawer-body">抽屉内容</div>
  </div>
</div>
<script>
// 只有主面板那个真的能点
document.querySelector('.swas-space-item').parentElement.addEventListener('click', () => {
  document.body.setAttribute('data-clicked', 'main');
});
</script>
</body></html>`,

  /* ── 隐藏菜单占满快照名额 ──
   * 踩过的坑：
   *   SEL 匹配 667 个，前 588 个是左侧隐藏菜单（x=-2124）
   *   快照按 DOM 顺序取前 120 → 全是隐藏的，真正按钮轮不到
   */
  '/real/hidden-menu': `<!DOCTYPE html><html><head><meta charset="utf-8">
<title>hidden-menu</title>
<style>
  .offscreen { position: absolute; left: -3000px; top: 0; width: 200px; }
</style></head><body style="padding:20px">
<div class="offscreen" id="hidden-menu">
${Array.from({ length: 80 }, (_, i) =>
    `<a href="#m${i}" role="menuitem">隐藏项 ${i}</a>`).join('')}
</div>
<div id="main">
  <button id="real-btn">真正的按钮</button>
  <a href="/x" role="link">真实链接</a>
</div>
<script>
document.getElementById('real-btn').onclick = () => {
  document.body.setAttribute('data-clicked', 'real');
};
</script>
</body></html>`,

  /* ── DSM 式菜单：cursor:pointer 但无 role/tabindex ──
   * 踩过的坑：
   *   <li style="cursor:pointer"><div>项目</div></li>
   *   CSS 选择器选不到，只能靠 cursor:pointer 补扫
   */
  '/real/dsm-menu': `<!DOCTYPE html><html><head><meta charset="utf-8">
<title>dsm-menu</title></head><body style="padding:20px">
<ul id="nav" style="list-style:none;padding:0;width:200px">
  <li class="module-item-option" style="cursor:pointer;padding:8px">
    <div class="module-item-text">总览</div></li>
  <li class="module-item-option" style="cursor:pointer;padding:8px">
    <div class="module-item-text">项目</div></li>
  <li class="module-item-option" style="cursor:pointer;padding:8px">
    <div class="module-item-text">容器</div></li>
</ul>
<div id="result">未选中</div>
<script>
document.querySelectorAll('.module-item-option').forEach((li) => {
  li.addEventListener('click', () => {
    document.getElementById('result').textContent =
      li.querySelector('.module-item-text').textContent.trim();
  });
});
</script>
</body></html>`,

  /* ── 虚拟列表：DOM 顺序与逻辑顺序不一致 ──
   * 踩过的坑：
   *   aria-rowindex=3 的节点排在 aria-rowindex=2 前面
   *   不按 aria-rowindex 排序 → 读出来行是乱的
   */
  '/real/virtual-list': `<!DOCTYPE html><html><head><meta charset="utf-8">
<title>virtual-list</title></head><body style="padding:20px">
<div role="grid" aria-rowcount="5" aria-colcount="3" id="grid" style="width:500px">
  <div role="row" aria-rowindex="1">
    <div role="columnheader" aria-colindex="1">姓名</div>
    <div role="columnheader" aria-colindex="2">年龄</div>
    <div role="columnheader" aria-colindex="3">城市</div>
  </div>
  <!-- 故意乱序 -->
  <div role="row" aria-rowindex="3">
    <div role="gridcell" aria-colindex="1">李四</div>
    <div role="gridcell" aria-colindex="2">28</div>
    <div role="gridcell" aria-colindex="3">北京</div>
  </div>
  <div role="row" aria-rowindex="2">
    <div role="gridcell" aria-colindex="1">张三</div>
    <div role="gridcell" aria-colindex="2">32</div>
    <div role="gridcell" aria-colindex="3">上海</div>
  </div>
  <div role="row" aria-rowindex="4">
    <div role="gridcell" aria-colindex="1">王五</div>
    <div role="gridcell" aria-colindex="2">25</div>
    <div role="gridcell" aria-colindex="3">广州</div>
  </div>
</div>
</body></html>`,

  /* ── 重复文字的真按钮 vs 假标题 ──
   * 踩过的坑：
   *   同一个词既是按钮又是标题，靠文字无法区分
   *   需要语义降权（title/header → 降权，cursor:pointer → 加权）
   */
  '/real/dup-text': `<!DOCTYPE html><html><head><meta charset="utf-8">
<title>dup-text</title></head><body style="padding:20px">
<h2 class="section-title">提交订单</h2>
<div class="card">
  <span class="card-label">提交订单</span>
  <button id="real-submit">提交订单</button>
</div>
<div id="log"></div>
<script>
document.getElementById('real-submit').onclick = () => {
  document.getElementById('log').textContent = 'submitted';
};
</script>
</body></html>`,

  /* ── 遮挡场景 ──
   * Playwright actionability 里最有价值的一项：receives events。
   * 按钮被 mask 挡住时，普通 click() 会"成功返回"但什么也没发生。
   */
  '/real/overlay': `<!DOCTYPE html><html><head><meta charset="utf-8">
<title>overlay</title></head><body style="padding:20px">
<div style="position:relative;height:100px;">
  <button id="target" style="position:absolute;top:30px;left:30px;width:120px;height:40px">被挡住的按钮</button>
  <div id="mask" style="position:absolute;top:0;left:0;width:300px;height:100px;
       background:rgba(0,0,0,.2);z-index:10"></div>
</div>
<div id="log">未点击</div>
<script>
document.getElementById('target').onclick = () => {
  document.getElementById('log').textContent = 'clicked';
};
</script></body></html>`,

  /* ── 可关闭遮罩 ──
   * 验证「先关掉遮罩再点」这条路径。
   */
  '/real/closable-mask': `<!DOCTYPE html><html><head><meta charset="utf-8">
<title>closable</title></head><body style="padding:20px">
<button id="close-mask" onclick="document.getElementById('mask').remove()"
        style="position:relative;z-index:20">关闭遮罩</button>
<div style="position:relative;height:100px;margin-top:10px;">
  <button id="target2" style="position:absolute;top:30px;left:30px;width:120px;height:40px">真按钮</button>
  <div id="mask" style="position:absolute;top:0;left:0;width:300px;height:100px;
       background:rgba(0,0,0,.2);z-index:10"></div>
</div>
<div id="log2">未点击</div>
<script>
document.getElementById('target2').onclick = () => {
  document.getElementById('log2').textContent = 'clicked2';
};
</script></body></html>`,

  /* ── 多行同名按钮 ──
   * 火山引擎 DNS 记录页复刻：
   *   7 行记录，每行都有「管理」「删除」，且是 span 套 span。
   *   text='管理' 匹配 14 个，只能猜坐标。
   *   near='www.example.com' + text='管理' → 唯一命中。
   */
  '/real/table-rows': `<!DOCTYPE html><html><head><meta charset="utf-8">
<title>table-rows</title>
<style>
  body{font-family:sans-serif;padding:20px}
  table{border-collapse:collapse;width:800px}
  td{border:1px solid #ddd;padding:8px;font-size:13px}
  .op{display:flex;gap:8px}
  .op > span > .link{cursor:pointer;color:#165dff}
</style></head><body>
<table id="tbl"><tbody>
  <tr data-domain="www.example.com">
    <td>www.example.com</td><td>A</td><td>1.1.1.1</td>
    <td class="op"><span><span class="link" onclick="pick('www-manage')">管理</span></span>
        <span><span class="link" onclick="pick('www-del')">删除</span></span></td>
  </tr>
  <tr data-domain="app.example.com">
    <td>app.example.com</td><td>A</td><td>2.2.2.2</td>
    <td class="op"><span><span class="link" onclick="pick('app-manage')">管理</span></span>
        <span><span class="link" onclick="pick('app-del')">删除</span></span></td>
  </tr>
  <tr data-domain="mail.example.com">
    <td>mail.example.com</td><td>A</td><td>3.3.3.3</td>
    <td class="op"><span><span class="link" onclick="pick('mail-manage')">管理</span></span>
        <span><span class="link" onclick="pick('mail-del')">删除</span></span></td>
  </tr>
</tbody></table>
<div id="log">-</div>
<script>
function pick(id){ document.getElementById('log').textContent = id; }
</script></body></html>`,

  /* ── 深度定位场景（借鉴 OpenCLI 的五项能力）──
   *   ① 图标在按钮里（点击重定向）
   *   ② 装饰容器 cursor:pointer 但无 handler
   *   ③ 中心被小遮罩盖住（6 点采样）
   *   ④ select 按 label 匹配
   *   ⑤ 输入写后验证
   */
  '/real/deep-targets': `<!DOCTYPE html><html><head><meta charset="utf-8">
<title>deep-targets</title>
<style>
  body{font-family:sans-serif;padding:20px;line-height:2}
</style></head><body>
<button id="btn1" onclick="pick('btn1')">
  <svg id="svg1" width="20" height="20"><circle cx="10" cy="10" r="9" fill="#333"/></svg>
  <span id="span1">按钮文字</span>
</button>
<div id="deco" style="cursor:pointer;padding:8px;background:#eee;display:inline-block">
  <span id="deco-inner">装饰容器</span>
</div>
<div style="position:relative;display:inline-block">
  <button id="btn3" onclick="pick('btn3')" style="padding:12px 40px">边缘可点按钮</button>
  <div style="position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);
              width:20px;height:20px;background:rgba(255,0,0,.9);z-index:10"></div>
</div>
<select id="sel1">
  <option value="">请选择</option>
  <option value="bj">北京</option>
  <option value="sh">上海</option>
</select>
<input id="inp1" placeholder="普通输入">
<div id="log">-</div>
<script>
function pick(id){ document.getElementById('log').textContent = 'clicked-' + id; }
</script></body></html>`,
}
