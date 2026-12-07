#!/usr/bin/env node
/**
 * real-world.mjs — 真实页面踩坑复现集
 *
 * 和其他测试的区别：
 *   其他测试用「理想结构」（<button id="btn">点我</button>）
 *   这个用「真实结构」—— 每个 fixture 都对应一个实际踩过的坑
 *
 * 每次改 text/selector 匹配、快照排序、cursor 扫描，
 * 必须跑这个。漏了就是这次的老路：手动改 5 轮才收敛。
 */
export const REAL_SCENES = [
  {
    name: '真实-祖先后代同名',
    page: '/real/nested-text',
    async run(ctx) {
      const { bridge, httpPort, ok } = ctx
  // 统一提取 error code（返回结构是 {code, message, candidates}）
  const errOf = (r) => {
    const e = r && r.error
    if (!e) return { code: '', message: '', candidates: null }
    if (typeof e === 'string') return { code: e, message: String(r.message || ''), candidates: null }
    return {
      code: String(e.code || ''),
      message: String(e.message || ''),
      candidates: Array.isArray(e.candidates) ? e.candidates
        : (Array.isArray(r.candidates) ? r.candidates : null),
    }
  };

      const tl = await bridge.cmd('tabs.list', {}).get ? await bridge.cmd('tabs.list', {}) : await bridge.cmd('tabs.list', {})
      const tab = ((tl.result && tl.result.tabs) || tl.tabs || [])[0]

      /* 新行为：多候选返回清单（不再打分猜）。
       * 断言改成两条路：
       *   a) 唯一命中 → 直接验证点对了
       *   b) 多候选 → 从清单里挑「不在 drawer 里、尺寸像按钮」的那个，
       *      用它的 ref 再点，验证能点对
       */
      const r = await bridge.cmd('tab.click', {
        tabId: tab.id, text: '更多实例', waitNavigation: false,
      })

      if (r.ok === true) {
        ok(true, '★ 唯一命中（不需要候选）')
      } else if (errOf(r).code === 'not_actionable' && errOf(r).candidates) {
        const cands = errOf(r).candidates
        ok(cands.length >= 2, '★ 返回候选清单而非硬猜', `${cands.length} 个`)

        // 候选里应该有主面板那个（宽 56 高 24），和抽屉标题（宽 912 高 22）
        const mainBtn = cands.find((c) => (c.rect.w || 0) < 200 && (c.rect.h || 0) >= 20)
        ok(Boolean(mainBtn), '★ 清单里有「主面板按钮」（宽<200）',
          mainBtn ? `w=${mainBtn.rect.w} h=${mainBtn.rect.h}` : '没找到')

        if (mainBtn && mainBtn.ref) {
          const r2 = await bridge.cmd('tab.click', {
            tabId: tab.id, ref: mainBtn.ref, waitNavigation: false,
          })
          ok(r2.ok === true, '★ 用候选 ref 点中', r2.ok ? 'ok' : String(r2.error))

          if (r2.ok) {
            await ctx.sleep(300)
            const v = await bridge.cmd('tab.evaluate', {
              tabId: tab.id, expr: `document.body.getAttribute('data-clicked')`,
            })
            const val = (v.result && v.result.value) || v.value
            ok(val === 'main', '★ 点的是主面板那个，不是抽屉标题', String(val))
          }
        }
      } else {
        const eo = errOf(r)
        ok(false, '点击失败', `${eo.code}: ${eo.message.slice(0, 120)}`)
      }
    },
  },

  {
    name: '真实-隐藏菜单不占名额',
    page: '/real/hidden-menu',
    async run(ctx) {
      const { bridge, ok } = ctx
  // 统一提取 error code（返回结构是 {code, message, candidates}）
  const errOf = (r) => {
    const e = r && r.error
    if (!e) return { code: '', message: '', candidates: null }
    if (typeof e === 'string') return { code: e, message: String(r.message || ''), candidates: null }
    return {
      code: String(e.code || ''),
      message: String(e.message || ''),
      candidates: Array.isArray(e.candidates) ? e.candidates
        : (Array.isArray(r.candidates) ? r.candidates : null),
    }
  };

      const tl = await bridge.cmd('tabs.list', {})
      const tab = ((tl.result && tl.result.tabs) || tl.tabs || [])[0]

      // 快照应该优先返回视口内的元素
      const r = await bridge.cmd('tab.snapshot', { tabId: tab.id, maxElements: 30 })
      ok(r.ok === true, 'tab.snapshot 成功')
      const els = (r.result && r.result.elements) || []

      /* 关键：这个 fixture 的视口里只有 2 个元素（按钮+链接），
       * 隐藏菜单有 80 个。所以不能断言「前 10 个多数在视口」——
       * 应该断言「顺序性质」：一旦出现 out-of-viewport，后面不应再有 in-viewport。
       *
       * 用 inViewport 字段（快照自己算的），不要用 bounds.x
       * （bounds.x 是文档坐标 rect.left + scrollX，滚动后不等于视口坐标）。
       */
      const flags = els.map((e) => e.inViewport === true)
      const firstOut = flags.indexOf(false)
      const vpCount = flags.filter(Boolean).length
      const trailingInVp = firstOut >= 0 && flags.slice(firstOut).some(Boolean)

      ok(vpCount >= 2, '★ 至少 2 个在视口内', `${vpCount} 个`)
      ok(!trailingInVp, '★ 视口内的排在前面（无交错）',
        firstOut < 0 ? '全部在视口' : `第一个视口外出现在 #${firstOut}`)
      ok(flags.slice(0, 2).every(Boolean), '★ 前 2 个都在视口内',
        flags.slice(0, 2).join(','))

      // 真正的按钮应该能找到
      const hasReal = els.some((e) => String(e.name || '').includes('真正的按钮'))
      ok(hasReal, '★ 找到「真正的按钮」')

      // 点它
      const c = await bridge.cmd('tab.click', {
        tabId: tab.id, text: '真正的按钮', waitNavigation: false,
      })
      ok(c.ok === true, '点击成功', c.ok ? '' : String(c.error))
    },
  },

  {
    name: '真实-DSM cursor:pointer 菜单',
    page: '/real/dsm-menu',
    async run(ctx) {
      const { bridge, ok } = ctx
  // 统一提取 error code（返回结构是 {code, message, candidates}）
  const errOf = (r) => {
    const e = r && r.error
    if (!e) return { code: '', message: '', candidates: null }
    if (typeof e === 'string') return { code: e, message: String(r.message || ''), candidates: null }
    return {
      code: String(e.code || ''),
      message: String(e.message || ''),
      candidates: Array.isArray(e.candidates) ? e.candidates
        : (Array.isArray(r.candidates) ? r.candidates : null),
    }
  };

      const tl = await bridge.cmd('tabs.list', {})
      const tab = ((tl.result && tl.result.tabs) || tl.tabs || [])[0]

      // 这些 <li> 没有 role/tabindex，只能靠 cursor:pointer 补扫
      const snap = await bridge.cmd('tab.snapshot', { tabId: tab.id, maxElements: 40 })
      const els = (snap.result && snap.result.elements) || []
      const hasItems = els.some((e) => ['总览', '项目', '容器'].includes(String(e.name || '')))
      ok(hasItems, '★ 快照能识别 cursor:pointer 菜单项',
        hasItems ? '' : `只有 ${els.length} 个元素`)

      // 点「项目」
      const r = await bridge.cmd('tab.click', {
        tabId: tab.id, text: '项目', waitNavigation: false,
      })

      let clickedRef = null
      if (r.ok === true) {
        ok(true, '★ 点击 cursor:pointer 元素（唯一命中）')
        clickedRef = 'direct'
      } else if (errOf(r).code === 'not_actionable' && errOf(r).candidates && errOf(r).candidates.length) {
        // 多个同名（li + div 都是），选最深的（depth 最大）
        const cl = errOf(r).candidates
        const deepest = cl.reduce((a, b) =>
          (b.depth || 0) > (a.depth || 0) ? b : a, cl[0])
        ok(true, '★ 返回候选清单', `${cl.length} 个，选 ref=${deepest.ref} depth=${deepest.depth}`)
        ok(typeof deepest.ref === 'string' && deepest.ref.length > 0,
          '★ 候选带 ref', String(deepest.ref))

        const r2 = await bridge.cmd('tab.click', {
          tabId: tab.id, ref: deepest.ref, waitNavigation: false,
        })
        const e2 = (() => {
          const e = r2 && r2.error
          if (!e) return ''
          if (typeof e === 'string') return e
          return `${e.code}: ${String(e.message || '').slice(0, 150)}`
        })()
        ok(r2.ok === true, '★ 用候选 ref 点中', r2.ok ? 'ok' : e2)
        clickedRef = r2.ok ? 'ref' : null
      } else {
        const eo = errOf(r)
        ok(false, '点击失败', `${eo.code}: ${eo.message.slice(0, 120)}`)
      }

      if (clickedRef) {
        await ctx.sleep(300)
        const v = await bridge.cmd('tab.evaluate', {
          tabId: tab.id, expr: `document.getElementById('result').textContent`,
        })
        const val = (v.result && v.result.value) || v.value
        ok(val === '项目', '★ 菜单真的选中了', String(val))
      }
    },
  },

  {
    name: '真实-虚拟列表乱序',
    page: '/real/virtual-list',
    async run(ctx) {
      const { bridge, ok } = ctx
  // 统一提取 error code（返回结构是 {code, message, candidates}）
  const errOf = (r) => {
    const e = r && r.error
    if (!e) return { code: '', message: '', candidates: null }
    if (typeof e === 'string') return { code: e, message: String(r.message || ''), candidates: null }
    return {
      code: String(e.code || ''),
      message: String(e.message || ''),
      candidates: Array.isArray(e.candidates) ? e.candidates
        : (Array.isArray(r.candidates) ? r.candidates : null),
    }
  };

      const tl = await bridge.cmd('tabs.list', {})
      const tab = ((tl.result && tl.result.tabs) || tl.tabs || [])[0]

      const r = await bridge.cmd('sheet.extract', {
        tabId: tab.id, kind: 'aria', selector: '#grid',
      })
      ok(r.ok === true, 'ARIA 提取成功')
      if (r.ok) {
        const rows = (r.result && r.result.rows) || []
        ok(rows.length === 3, '3 行数据', String(rows.length))
        const first = (rows[0] || {}).c1
        ok(first === '张三', '★ 按 aria-rowindex 排序（张三在前）', `第一行=${first}`)
        const second = (rows[1] || {}).c1
        ok(second === '李四', '★ 第二行是李四', String(second))
      }
    },
  },

  {
    name: '真实-重复文字消歧',
    page: '/real/dup-text',
    async run(ctx) {
      const { bridge, ok } = ctx
      const tl = await bridge.cmd('tabs.list', {})
      const tab = ((tl.result && tl.result.tabs) || tl.tabs || [])[0]

      /* 「提交订单」在 h2 标题、span 标签、button 按钮上各出现一次。
       *
       * 新设计：**不猜**。
       *   · 唯一 → 直接点
       *   · 多个 → 返回候选清单，调用方用 ref 选
       *
       * 这是 Playwright strict mode 的做法，也是阿里云那些
       * 5 层同名卡片唯一可靠的处理方式。
       */
      const r = await bridge.cmd('tab.click', {
        tabId: tab.id, text: '提交订单', waitNavigation: false,
      })

      const eo = (() => {
        const e = r && r.error
        if (!e) return { code: '', candidates: null }
        if (typeof e === 'string') return { code: e, candidates: null }
        return { code: String(e.code || ''), candidates: e.candidates || null }
      })()

      if (r.ok === true) {
        // 只匹配到 1 个，直接点了
        ok(true, '唯一命中（直接点了）')
        return
      }

      ok(eo.code === 'not_actionable', '★ 多候选时返回候选而非硬猜', eo.code)
      const cands = eo.candidates || []
      ok(cands.length >= 2, '★ 候选清单有多个', `${cands.length} 个`)

      // 清单里应该能区分出 button
      const btn = cands.find((c) => c.tag === 'button')
      ok(Boolean(btn), '★ 清单里能识别出 button',
        btn ? `ref=${btn.ref}` : `tags=${cands.map((c) => c.tag).join(',')}`)

      // 用 ref 精确点 button
      if (btn && btn.ref) {
        const r2 = await bridge.cmd('tab.click', {
          tabId: tab.id, ref: btn.ref, waitNavigation: false,
        })
        ok(r2.ok === true, '★ 用候选 ref 点中 button', r2.ok ? '' : JSON.stringify(r2.error).slice(0, 100))

        if (r2.ok) {
          await ctx.sleep(400)
          const v = await bridge.cmd('tab.evaluate', {
            tabId: tab.id, expr: `document.getElementById('log').textContent`,
          })
          const val = v.value !== undefined ? v.value : (v.result && v.result.value)
          ok(String(val) === 'submitted', '★ 真的点进去了', String(val))
        }
      }
    },
  },

  {
    name: '真实-遮挡检测',
    page: '/real/overlay',
    async run(ctx) {
      const { bridge, ok } = ctx
      const tl = await bridge.cmd('tabs.list', {})
      const tab = ((tl.result && tl.result.tabs) || tl.tabs || [])[0]

      /* 关键场景：按钮被 mask 挡住。
       * 普通 click() 会"成功返回"但实际没点中，
       * Playwright 式检测应该报 intercepted 并指出谁挡住了。
       */
      const r = await bridge.cmd('tab.click', {
        tabId: tab.id, selector: '#target', waitNavigation: false,
      })

      const eo = (() => {
        const e = r && r.error
        if (!e) return { code: '', message: '', extra: {} }
        if (typeof e === 'string') return { code: e, message: '', extra: {} }
        return { code: String(e.code || ''), message: String(e.message || ''), extra: e }
      })()

      ok(r.ok === false, '★ 被遮挡时明确失败（不静默成功）', r.ok ? '竟然成功了' : '')
      ok(eo.code === 'intercepted', '★ 错误码是 intercepted', eo.code)

      /* 报错里要指出遮挡者。
       * 结构可能出现在两个位置：
       *   error.intercepted（bridgeError 的 extra 摊平到 error）
       *   error 本身（直接带 blocker）
       */
      const eobj = (r && r.error && typeof r.error === 'object') ? r.error : {}
      const icpt = eobj.intercepted || eo.extra.intercepted || eobj
      const blocked = String(icpt.blocker || eobj.blocker || '')
      ok(blocked.includes('mask'), '★ 指出是 mask 挡住了',
        blocked || `keys=${Object.keys(eobj).join(',')}`)

      const chain = icpt.chain || eobj.chain
      ok(Array.isArray(chain) && chain.length > 0,
        '★ 给出遮挡者祖先链', (chain || []).slice(0, 3).join(' < '))

      const exp = String(icpt.expected || eobj.expected || '')
      ok(exp.length > 0, '★ 报出预期目标', exp || '(空)')

      // 验证确实没点到（log 还是"未点击"）
      const v = await bridge.cmd('tab.evaluate', {
        tabId: tab.id, expr: `document.getElementById('log').textContent`,
      })
      const val = v.value !== undefined ? v.value : (v.result && v.result.value)
      ok(String(val) === '未点击', '★ 确认真的没点进去', String(val))
    },
  },

  {
    name: '真实-关掉遮罩后能点',
    page: '/real/closable-mask',
    async run(ctx) {
      const { bridge, ok } = ctx
      const tl = await bridge.cmd('tabs.list', {})
      const tab = ((tl.result && tl.result.tabs) || tl.tabs || [])[0]

      // ① 先确认被挡
      const r1 = await bridge.cmd('tab.click', {
        tabId: tab.id, selector: '#target2', waitNavigation: false,
      })
      const code1 = (() => {
        const e = r1 && r1.error
        if (!e) return ''
        return typeof e === 'string' ? e : String(e.code || '')
      })()
      ok(r1.ok === false && code1 === 'intercepted', '① 先被拦（intercepted）', code1)

      // ② 关掉遮罩
      const r2 = await bridge.cmd('tab.click', {
        tabId: tab.id, selector: '#close-mask', waitNavigation: false,
      })
      ok(r2.ok === true, '② 关闭遮罩成功')
      await ctx.sleep(400)

      // ③ 再点，这次应该成功
      const r3 = await bridge.cmd('tab.click', {
        tabId: tab.id, selector: '#target2', waitNavigation: false,
      })
      ok(r3.ok === true, '③ 关掉遮罩后能点', r3.ok ? '' : String(r3.error))

      if (r3.ok) {
        await ctx.sleep(300)
        const v = await bridge.cmd('tab.evaluate', {
          tabId: tab.id, expr: `document.getElementById('log2').textContent`,
        })
        const val = v.value !== undefined ? v.value : (v.result && v.result.value)
        ok(String(val) === 'clicked2', '★ 真的点进去了', String(val))
      }
    },
  },

  {
    name: '真实-行内按钮（near 定位）',
    page: '/real/table-rows',
    async run(ctx) {
      const { bridge, ok } = ctx
      const tl = await bridge.cmd('tabs.list', {})
      const tab = ((tl.result && tl.result.tabs) || tl.tabs || [])[0]

      // ① 不给 near：应该返回候选（3 行 × 2 层 = 6 个「管理」）
      const r1 = await bridge.cmd('tab.click', {
        tabId: tab.id, text: '管理', waitNavigation: false,
      })
      const e1 = (() => {
        const e = r1 && r1.error
        if (!e) return { code: '', candidates: null }
        if (typeof e === 'string') return { code: e, candidates: null }
        return { code: String(e.code || ''), candidates: e.candidates || null }
      })()
      if (r1.ok) {
        ok(false, '★ 无 near 时不该直接点', '竟然点了')
      } else {
        ok(e1.code === 'not_actionable', '① 无 near 返回候选', e1.code)
        ok((e1.candidates || []).length >= 2, '① 候选有多个',
          `${(e1.candidates || []).length} 个`)
      }

      // ② 给 near：应该唯一命中 www 那行的「管理」
      const r2 = await bridge.cmd('tab.click', {
        tabId: tab.id, text: '管理', near: 'www.example.com', waitNavigation: false,
      })
      ok(r2.ok === true, '★ 加 near 后唯一命中', r2.ok ? '' : JSON.stringify(r2.error).slice(0, 120))

      if (r2.ok) {
        await ctx.sleep(400)
        const v = await bridge.cmd('tab.evaluate', {
          tabId: tab.id, expr: `document.getElementById('log').textContent`,
        })
        const val = v.value !== undefined ? v.value : (v.result && v.result.value)
        ok(String(val) === 'www-manage', '★ 点的是 www 行的管理（不是别的行）', String(val))
      }

      // ③ near 指向不存在的行 → 明确报错
      const r3 = await bridge.cmd('tab.click', {
        tabId: tab.id, text: '管理', near: 'nope.example.com', waitNavigation: false,
      })
      ok(r3.ok === false, '③ near 找不到时明确失败', r3.ok ? '竟然成功了' : '')
    },
  },

  {
    name: '真实-深度定位（五项能力）',
    page: '/real/deep-targets',
    async run(ctx) {
      const { bridge, ok } = ctx
      const tl = await bridge.cmd('tabs.list', {})
      const tab = ((tl.result && tl.result.tabs) || tl.tabs || [])[0]
      const TID = tab.id

      const logOf = async () => {
        const v = await bridge.cmd('tab.evaluate', {
          tabId: TID, expr: `document.getElementById('log').textContent`,
        })
        return (v.result && v.result.value) || v.value
      }
      const resetLog = async () => {
        await bridge.cmd('tab.evaluate', {
          tabId: TID, expr: `document.getElementById('log').textContent='-'`,
        })
      }

      /* ① 三级 ref 降级
       *   先拍快照拿 ref，再拍一次让 epoch 过期，用旧 ref 点击
       */
      const s1 = await bridge.cmd('tab.snapshot', { tabId: TID, maxElements: 40 })
      const els1 = (s1.result && s1.result.elements) || []
      const withId = els1.find((e) => e.attrs && e.attrs.id === 'btn1')
      if (withId) {
        await bridge.cmd('tab.snapshot', { tabId: TID, maxElements: 40 })
        await resetLog()
        const r = await bridge.cmd('tab.click', {
          tabId: TID, ref: withId.ref, waitNavigation: false,
        })
        await ctx.sleep(350)
        const l = await logOf()
        ok(r.ok === true && l === 'clicked-btn1', '① 过期 ref 靠指纹找回',
          r.ok ? `log=${l}` : JSON.stringify(r.error).slice(0, 100))
      } else {
        ok(false, '① 快照里找不到 #btn1')
      }

      /* ② 点击重定向：点 svg / span 都应触发 button */
      await resetLog()
      const r2 = await bridge.cmd('tab.click', {
        tabId: TID, selector: '#svg1', waitNavigation: false,
      })
      await ctx.sleep(300)
      const l2 = await logOf()
      ok(l2 === 'clicked-btn1', '② 点 svg 重定向到 button', l2)

      await resetLog()
      await bridge.cmd('tab.click', { tabId: TID, selector: '#span1', waitNavigation: false })
      await ctx.sleep(300)
      const l3 = await logOf()
      ok(l3 === 'clicked-btn1', '② 点 span 重定向到 button', l3)

      /* ③ 6 点采样：中心被小遮罩盖，边缘可点 */
      await resetLog()
      const r4 = await bridge.cmd('tab.click', {
        tabId: TID, selector: '#btn3', waitNavigation: false,
      })
      await ctx.sleep(350)
      const l4 = await logOf()
      ok(l4 === 'clicked-btn3', '③ 中心被遮仍能点（6 点采样）', `log=${l4}`)

      /* ④ select 按 label 匹配 */
      await bridge.cmd('tab.type', {
        tabId: TID, selector: '#sel1', text: '上海', clear: true,
      })
      const v5 = await bridge.cmd('tab.evaluate', {
        tabId: TID, expr: `document.getElementById('sel1').value`,
      })
      const selVal = (v5.result && v5.result.value) || v5.value
      ok(selVal === 'sh', '④ select 按 label 匹配', `value=${selVal}`)

      /* ⑤ 输入写后验证 */
      const r6 = await bridge.cmd('tab.type', {
        tabId: TID, selector: '#inp1', text: 'hello world', clear: true,
      })
      const t6 = r6.result && r6.result.typed
      ok(t6 && t6.verified === true, '⑤ 写入验证 verified=true',
        JSON.stringify(t6 && { v: t6.verified, val: t6.value }))
    },
  },
]
