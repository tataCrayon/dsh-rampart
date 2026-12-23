window.__ModuleLoader__.load({
	tagId: "dsh-rampart/client",
	id: "dsh-rampart",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
		/**
		 * 浏览器侧：输入框下方那条内存 / CPU 读数。
		 *
		 * ## 位置与观感
		 *
		 * 挂在 `conversation.composer.dock` —— DSH 自己把那几个统计 pill（`154 tok/s`、
		 * `缓存命中 49%`）放在这里。但 DSH 的**上下文占用环**（`38%`）不经过 slot，它是
		 * `InputBar` 在 dock 末尾硬编码渲染的，排在所有 slot 条目之后。
		 *
		 * 所以「排到上下文环右边」不能靠 `order` 选项（那只管 slot 内部排序），只能用
		 * CSS：dock 是 flex 容器，slot 外壳是 `display:contents`，我们的根 `<span>` 因此
		 * 是 dock 的直接 flex item —— 给它 `order:1` 就落到默认 0 的上下文环之后。
		 *
		 * 字号、前景色、`tabular-nums` 都跟着内置统计条走，让人一眼看出「这是同一类东西」。
		 *
		 * ## 面板为什么与上下文面板同底
		 *
		 * `--dsw-specific-menu` 是**半透明**的（浅色主题 `#f8f9fa94`），只配 `background`
		 * 不配 `backdrop-filter` 会直接看到下面的对话文字，读数根本看不清。DSH 自己那三块
		 * 面板（上下文 / 统计 / todo）都是「半透明底 + `backdrop-filter: var(--dsw-menu-backdrop-filter)`
		 * + 用 `--dsw-elevation-stroke-color` 让阴影带描边」。这里照抄同一组声明，
		 * 不去发明新配色。
		 *
		 * ## 为什么自己轮询，而不是走 `slots.register` 的 `hooks`
		 *
		 * `hooks` 只能拿到 DSH 已投影好的会话数据，拿不到「读机器状态」。所以用 `fetch`
		 * 打宿主路由（`/rampart/api/stats`）—— 与 dsh-better-sidebar 取数同一个路子，
		 * 不经过模型、不花钱、不刷对话。
		 *
		 * ## 为什么这里写 ESM 而不是直接写成品 bundle
		 *
		 * 成品必须是 `window.__ModuleLoader__.load({id, factory})` 包起来的 CJS。
		 * 手写那个壳子能跑，但改一行要人肉维护两份。所以这里写 ESM，由
		 * `scripts/build-client.mjs` 做「只改 import/export」的机械转换，转完还要过语法校验 ——
		 * 不是靠约定。
		 */

		const { useEffect, useRef, useState } = require("react");
		const { Fragment, jsx, jsxs } = require("react/jsx-runtime");
		const { createPortal } = require("react-dom");
		/** 与 DSH 内置统计条一致的样式；行内写死是为了免掉一次 CSS 构建。 */
		const CSS = `
		.RGpill_anchor{order:1;min-width:0;font-size:calc(var(--dsh-content-font-size-secondary,13px) - 1px);line-height:calc(20px + var(--dsh-content-font-delta-secondary,0px));display:inline-flex}
		.RGpill_pill{box-sizing:border-box;border-radius:var(--dsw-radius-sm);max-width:100%;color:var(--dsw-alias-label-tertiary);font:inherit;font-variant-numeric:tabular-nums;line-height:inherit;white-space:nowrap;background:0 0;border:none;align-items:center;gap:6px;padding:1px 8px;display:inline-flex}
		.RGpill_pill svg{flex:none;width:14px;height:14px}
		button.RGpill_pill{cursor:pointer}
		button.RGpill_pill:hover,button.RGpill_pill[aria-expanded=true]{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary)}
		.RGpill_label{text-overflow:ellipsis;min-width:0;overflow:hidden}
		.RGpill_warn{color:var(--dsw-alias-state-warning-primary,#b8860b)}
		.RGpill_critical{color:var(--dsw-alias-state-error-primary,#d33)}
		.RGpill_dot{flex:none;width:6px;height:6px;border-radius:50%;background:currentColor}
		.RGpill_panel{position:fixed;z-index:1101;box-sizing:border-box;width:320px;max-width:calc(100vw - 24px);max-height:calc(100vh - 24px);overflow-y:auto;overscroll-behavior:contain;border-radius:var(--dsw-radius-lg);background:var(--dsw-specific-menu);backdrop-filter:var(--dsw-menu-backdrop-filter);--dsw-elevation-stroke-color:var(--dsw-alias-border-l1);box-shadow:var(--dsw-elevation-prominent);color:var(--dsw-alias-label-secondary);cursor:default;border:0;padding:12px;font-size:12px;line-height:20px}
		.RGpill_row{display:flex;justify-content:space-between;gap:12px;padding:2px 0}
		.RGpill_stack{display:block}
		.RGpill_row .RGpill_key{color:var(--dsw-alias-label-tertiary)}
		.RGpill_row .RGpill_val{font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-primary)}
		.RGpill_row .RGpill_val.RGpill_alarm{color:var(--dsw-alias-state-warning-primary,#b8860b)}
		.RGpill_title{display:flex;align-items:center;justify-content:space-between;font-weight:600;color:var(--dsw-alias-label-primary)}
		.RGpill_badge{border-radius:var(--dsw-radius-sm);padding:0 6px;font-weight:500;font-size:11px}
		.RGpill_rule{height:1px;background:var(--dsw-alias-border-l1);margin:10px 0}
		.RGpill_meter{margin:10px 0 0}
		.RGpill_meterHead{display:flex;justify-content:space-between;gap:12px;color:var(--dsw-alias-label-tertiary)}
		.RGpill_meterHead b{color:var(--dsw-alias-label-primary);font-weight:500;font-variant-numeric:tabular-nums}
		.RGpill_bar{corner-shape:round;display:flex;gap:1px;height:6px;margin-top:6px;border-radius:999px;background:var(--dsw-alias-interactive-bg-hover);overflow:hidden}
		.RGpill_seg{flex:none;min-width:2px;height:100%;border-radius:1px;background:var(--meter-tint,var(--dsw-alias-label-tertiary));transition:width .3s ease}
		.RGpill_legend{display:flex;flex-wrap:wrap;gap:2px 10px;margin-top:4px;color:var(--dsw-alias-label-tertiary);font-size:11px;line-height:16px}
		.RGpill_legendItem{display:inline-flex;align-items:center;gap:4px;font-variant-numeric:tabular-nums}
		.RGpill_swatch{vertical-align:baseline;display:inline-block;width:8px;height:8px;border-radius:2px;background:var(--meter-tint)}
		.RGpill_tintDsh{--meter-tint:var(--dsw-static-blue-450)}
		.RGpill_tintUsed{--meter-tint:var(--dsw-static-neutral-bluish-400)}
		.RGpill_tintFree{--meter-tint:var(--dsw-alias-interactive-bg-hover)}
		.RGpill_action{box-sizing:border-box;width:100%;margin-top:10px;padding:5px 10px;border-radius:var(--dsw-radius-sm);border:.5px solid var(--dsw-alias-border-l2);background:var(--dsw-specific-menu);color:var(--dsw-alias-label-secondary);font:inherit;cursor:pointer}
		.RGpill_action:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}
		.RGpill_action:disabled{opacity:.55;cursor:default}
		.RGpill_note{margin-top:6px;color:var(--dsw-alias-label-tertiary);font-size:11px;line-height:16px}
		.RGpill_stop{margin-top:2px}
		.RGpill_stop b{font-variant-numeric:tabular-nums;font-weight:500}
		.RGpill_once{margin-top:6px}
		.RGpill_presets{display:flex;flex-wrap:wrap;gap:4px;margin-top:6px}
		.RGpill_range{box-sizing:border-box;width:100%;margin:6px 0 2px;accent-color:var(--dsw-alias-state-warning-primary,#b8860b)}
		.RGpill_controls{display:flex;align-items:center;gap:6px;margin-top:2px}
		.RGpill_number{box-sizing:border-box;width:72px;padding:2px 6px;border-radius:var(--dsw-radius-sm);border:.5px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font:inherit;font-variant-numeric:tabular-nums}
		.RGpill_unit{color:var(--dsw-alias-label-tertiary);font-size:11px}
		.RGpill_mini{box-sizing:border-box;padding:2px 8px;border-radius:var(--dsw-radius-sm);border:.5px solid var(--dsw-alias-border-l2);background:var(--dsw-specific-menu);color:var(--dsw-alias-label-secondary);font:inherit;font-size:11px;cursor:pointer}
		.RGpill_mini:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}
		.RGpill_mini:disabled{opacity:.55;cursor:default}
		`

		const STYLE_TAG_ID = 'rampart/StatusPill.css'

		/**
		 * 即便上方快没空间，面板也至少给这么高（像素）。
		 *
		 * 窗口被压得极扁时 `max-height` 会算到接近 0，那等于「面板不可见」——
		 * 症状和当初的负数坐标一模一样。宁可顶部略微贴边，也要保证读得到。
		 */
		const MIN_PANEL_VISIBLE = 120

		/** 面板宽度（与 CSS 的 `width:320px` 保持一致）。 */
		const PANEL_WIDTH = 320

		/** 面板与锚点之间的间距。 */
		const PANEL_GAP = 8

		/** 面板与视口边缘的最小边距。 */
		const PANEL_MARGIN = 12

		/** 依赖的客户端服务。 */
		const inject = ['slots', 'locale']

		/**
		 * 算浮层的定位与最大高度（纯函数，便于单测）。
		 *
		 * ## 为什么不能只用 `top` + `translateY(-100%)`
		 *
		 * 早先的实现是 `{ top: rect.top - 8, transform: 'translateY(-100%)' }`：面板从锚点
		 * 上沿往上长。窗口够高时没问题，但面板本身有 700~780px 高 —— 窗口一矮，`top` 减完
		 * 就是负数，上半截直接落到视口以外，用户看到的是「点了一下，什么也没出来」。
		 *
		 * ## 方向由谁决定
		 *
		 * **永远是向上**。这个插件是 DSH 的第二个「上下文占用环」：紧挨着它、同一根 dock 上
		 * 的上下文面板（`dsh-client-ui-conversation` 的 `*_panel`）就是向上弹的。改成向下会
		 * 一键盖住输入框和它自己的读数条，用户的直觉是「坏了」—— 2026-11-17 那版就是这样
		 * 翻的车（我的判断错了：当时以为「下方更宽敞」是更好的选择，实际上那不是这个面板
		 * 的位置语义）。
		 *
		 * 空间不够时**不换方向，只压高度**：`max-height` = 上方剩余空间，配合 CSS 的
		 * `overflow-y:auto` 在面板内部滚动。这样无论窗口多矮，面板的底边永远贴着读数条，
		 * 顶边永远不越过视口 —— 和上下文面板的行为一致，只是多了滚动。
		 *
		 * 左右同理夹在视口内，四周固定留 {@link PANEL_MARGIN} 边距。
		 * @param {{top: number, bottom: number, left: number}} rect 锚点的视口坐标。
		 * @param {number} viewportWidth 视口宽。
		 * @param {number} viewportHeight 视口高。
		 * @returns {{left: number, bottom: number, maxHeight: number}} 定位于最大高度。
		 */
		function panelPlacement(rect, viewportWidth, viewportHeight) {
		  const left = Math.max(PANEL_MARGIN, Math.min(rect.left, viewportWidth - PANEL_WIDTH - PANEL_MARGIN))
		  // 锚 `bottom` 而不是 `top`：面板贴着读数条上沿往上长，不依赖自身高度，
		  // 所以「算错高度 → 负坐标」这整类 bug 从结构上就不存在。
		  const bottom = Math.max(PANEL_MARGIN, viewportHeight - rect.top + PANEL_GAP)
		  const spaceAbove = Math.max(0, rect.top - PANEL_GAP - PANEL_MARGIN)
		  // 只剩几十像素时也给个能读的下限，宁可顶部略微贴边，也不要 max-height:0。
		  const maxHeight = Math.max(MIN_PANEL_VISIBLE, spaceAbove)
		  return { left, bottom, maxHeight }
		}

		/**
		 * 把 MB 变成人读的字符串。
		 * @param {number} mb 兆字节。
		 * @returns {string} 例如 `1.0 GB` / `860 MB`。
		 */
		function formatMb(mb) {
		  if (!Number.isFinite(mb) || mb <= 0) return '—'
		  return mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${Math.round(mb)} MB`
		}

		/**
		 * 把一段占用量换算成占整机的百分比（0~100，一位小数）。
		 *
		 * 刻意**不**夹到整数：0.4% 的 DSH 占用夹成 0 会被 `filter(share > 0)` 整段丢掉，
		 * 于是「DSH 在用」这件事在图上直接消失，而它恰恰是最该被看见的那一段。
		 * @param {number} part 部分量。
		 * @param {number} whole 总量。
		 * @returns {number} 百分比。
		 */
		function shareOf(part, whole) {
		  if (!Number.isFinite(part) || !Number.isFinite(whole) || whole <= 0 || part <= 0) return 0
		  return Math.round(Math.min(100, (part / whole) * 100) * 10) / 10
		}

		/**
		 * 取路由基址：页面自己的 base。
		 *
		 * 桌面 shell 把 `dsh-app://app/` 下的非静态路径同源转发到宿主，所以 HTTP 必须落在
		 * 页面的 base 上。用 `__DSH_TRANSPORT__.streamBaseUrl`（宿主真实地址）会因为跨源
		 * 被浏览器直接拒掉 —— 插件路由不发 CORS 头。
		 * @returns {string} 基址；非 DOM 环境返回空串。
		 */
		function apiBase() {
		  return typeof document !== 'undefined' && typeof document.baseURI === 'string' ? document.baseURI : ''
		}

		/**
		 * 注入样式（幂等：同 id 只插一次，内容变了就地更新）。
		 *
		 * ## 为什么不是「有就跳过」
		 *
		 * 因为 HMR。改样式时模块会重新求值、组件重新挂载，但上一份 `<style>` 标签还挂在
		 * `document.head` 里，而这里如果只判断「存在就 return」，改完 CSS 刷新页面**看不到
		 * 任何变化** —— 排查半天才发现是被旧标签顶了。所以存在时还要比对内容，不一样就换掉。
		 * @returns {void}
		 */
		function ensureStyles() {
		  if (typeof document === 'undefined') return
		  const selector = `style[data-plugin-css="${STYLE_TAG_ID}"]`
		  const existing = document.querySelector(selector)
		  if (existing !== null) {
		    if (existing.textContent !== CSS) existing.textContent = CSS
		    return
		  }
		  const tag = document.createElement('style')
		  tag.dataset.plugin = 'dsh-rampart'
		  tag.dataset.pluginCss = STYLE_TAG_ID
		  tag.textContent = CSS
		  document.head.appendChild(tag)
		}

		/**
		 * 一次读数的最长等待时间（毫秒）。
		 *
		 * 轮询是「上一次拿到结果之后才排下一次」的自调度链（见 `StatusPill`），这样不会
		 * 堆积请求。代价是：**只要有一次 fetch 永不返回，整条链就停在那儿**，底栏从此
		 * 冻在最后一个数上，而且看不出是坏的。宿主重启、路由挂掉、代理吞掉连接都会这样。
		 */
		const FETCH_TIMEOUT_MS = 8000

		/**
		 * 带硬超时地拉一次 URL。
		 *
		 * 不直接用 `AbortSignal.timeout` + `AbortSignal.any`：那需要两个 API 都存在，
		 * 而且 `any` 缺失时还得退化 —— 三条路径里两条是死的。这里一个 controller
		 * 加一个定时器，所有浏览器都一样。
		 *
		 * ## 为什么还要 race 一次
		 *
		 * 光靠 `abort()` 只是**请求发出方的意图**：它保证不了对端一定把 promise 结掉。
		 * 宿主重启、连接被中间层吃掉、某些 fetch 实现忽略 signal 时，`await fetch(...)`
		 * 会一直悬着。而 `StatusPill` 的轮询是自调度链（拿到结果才排下一次），一次悬住
		 * 就是底栏永久冻死。所以这里不指望 fetch 守约：超时和外部取消都各自 reject
		 * 一个 promise，与 fetch 赛跑。
		 * @param {string} url 地址。
		 * @param {RequestInit} init 请求参数。
		 * @param {AbortSignal} [outer] 调用方信号（组件卸载时用它提前取消）。
		 * @param {number} [timeoutMs] 超时毫秒数，只给测试缩短用。
		 * @returns {Promise<Response>} 响应。
		 */
		async function fetchWithTimeout(url, init, outer, timeoutMs = FETCH_TIMEOUT_MS) {
		  const controller = new AbortController()
		  let timer
		  let onOuterAbort
		  const stopped = new Promise((_resolve, reject) => {
		    timer = setTimeout(() => {
		      controller.abort()
		      reject(new Error(`timeout after ${timeoutMs}ms`))
		    }, timeoutMs)
		    onOuterAbort = () => {
		      controller.abort()
		      reject(new Error('aborted'))
		    }
		    if (outer?.aborted === true) onOuterAbort()
		    else outer?.addEventListener('abort', onOuterAbort, { once: true })
		  })
		  // 输了比赛也要把这个 rejection 消化掉，否则未处理的 rejection 会冒到控制台。
		  stopped.catch(() => {})
		  try {
		    return await Promise.race([fetch(url, { ...init, signal: controller.signal }), stopped])
		  } finally {
		    clearTimeout(timer)
		    outer?.removeEventListener('abort', onOuterAbort)
		  }
		}

		/**
		 * 拉一次读数。
		 * @param {AbortSignal} [signal] 取消信号。
		 * @param {number} [timeoutMs] 超时毫秒数，只给测试缩短用。
		 * @returns {Promise<object | null>} 读数；失败时 null。
		 */
		async function fetchStats(signal, timeoutMs) {
		  try {
		    const response = await fetchWithTimeout(
		      new URL('rampart/api/stats', apiBase()).href,
		      { method: 'GET', headers: { accept: 'application/json' } },
		      signal,
		      timeoutMs,
		    )
		    if (!response.ok) return null
		    const payload = await response.json()
		    return payload?.ok === true ? payload : null
		  } catch {
		    return null
		  }
		}

		/**
		 * 触发一次「释放内存」。
		 * @param {number} [timeoutMs] 超时毫秒数，只给测试缩短用。
		 * @returns {Promise<object>} 结果（失败也返回对象，便于直接显示）。
		 */
		async function requestGc(timeoutMs) {
		  try {
		    // GC 要等同步回收跑完才返回，可以慢，但不能没有上限：一个卡住的请求会让
		    // 按钮永远停在「处理中」。
		    const response = await fetchWithTimeout(
		      new URL('rampart/api/gc', apiBase()).href,
		      { method: 'POST', headers: { accept: 'application/json' }, body: '' },
		      undefined,
		      timeoutMs,
		    )
		    return await response.json()
		  } catch (error) {
		    return { ok: false, error: String(error) }
		  }
		}

		/**
		 * 改预占额度。
		 *
		 * 传 `undefined` 表示「重置」—— 删掉用户层覆盖、回落到 patch 基线。两个动作共用一个
		 * 函数，因为它们的失败处理完全一样（超时/403/写盘失败都要让界面能收尾）。
		 * @param {number | undefined} mb 新的额度（MB）；`undefined` 表示重置。
		 * @param {number} [timeoutMs] 超时毫秒数，只给测试缩短用。
		 * @returns {Promise<object>} 结果（失败也返回对象，便于直接显示）。
		 */
		async function requestStopLine(mb, timeoutMs) {
		  const reset = mb === undefined
		  try {
		    const response = await fetchWithTimeout(
		      new URL('rampart/api/stop', apiBase()).href,
		      {
		        method: reset ? 'DELETE' : 'POST',
		        headers: { accept: 'application/json', 'content-type': 'application/json' },
		        body: reset ? undefined : JSON.stringify({ heavyMinFreeMb: mb }),
		      },
		      undefined,
		      timeoutMs,
		    )
		    const payload = await response.json().catch(() => ({}))
		    return response.ok
		      ? { ...payload, requestedMb: mb }
		      : { ok: false, status: response.status, error: payload?.error ?? `HTTP ${response.status}` }
		  } catch (error) {
		    return { ok: false, error: String(error) }
		  }
		}

		/**
		 * 兼容旧导出名；0.4.4 起走 `/stop`，payload 是 `heavyMinFreeMb`。
		 */
		const requestReserve = requestStopLine

		/**
		 * 临时放行下一次重活：只生效一次，不改停手线、不落盘。
		 * @param {number} [timeoutMs] 超时毫秒数，只给测试缩短用。
		 * @returns {Promise<object>} 结果。
		 */
		async function requestAllowOnce(timeoutMs) {
		  try {
		    const response = await fetchWithTimeout(
		      new URL('rampart/api/allow-once', apiBase()).href,
		      { method: 'POST', headers: { accept: 'application/json' }, body: '' },
		      undefined,
		      timeoutMs,
		    )
		    const payload = await response.json().catch(() => ({}))
		    return response.ok ? payload : { ok: false, status: response.status, error: payload?.error ?? `HTTP ${response.status}` }
		  } catch (error) {
		    return { ok: false, error: String(error) }
		  }
		}

		/**
		 * 算百分比，夹在 0~100。
		 * @param {number} used 已用。
		 * @param {number} total 总量。
		 * @returns {number} 0~100 的整数。
		 */
		function percentOf(used, total) {
		  if (!Number.isFinite(used) || !Number.isFinite(total) || total <= 0) return 0
		  return Math.max(0, Math.min(100, Math.round((used / total) * 100)))
		}

		/**
		 * 造「DSH 预算用了多少」这一行。
		 *
		 * 为什么单独一个函数：预算有三个必须分开说的状态，混在一段字符串里必然写糊。
		 *   1. 没设上限（`unset`）—— 预算是按「总量 − 系统余量」推出来的，
		 *      用户没选过这个数，文案必须说清楚，否则他会以为 21 GB 是自己配的。
		 *   2. 被系统余量夹过（`cappedBySystem`）—— 填了 24 GB 只有 21 GB 生效，
		 *      不解释的话用户会怀疑护栏没生效。
		 *   3. 已超预算（负余量）—— 这是唯一需要用户立刻停手的状态，必须显眼。
		 *   4. 不是 `enforce`（`observe` / `off`）—— 数字照样算，但**一条都不会拦**。
		 *      这个必须写出来：否则用户看到「已超 2048 MB」会立刻去关插件找原因，
		 *      而实际此刻护栏只是没在干活，机器运转完全正常。
		 * @param {(key: string) => string} translate 本地化函数。
		 * @param {object} guard 护栏读数。
		 * @returns {any} React 节点。
		 */
		function budgetRow(translate, guard) {
		  const budget = guard?.budget
		  if (budget === undefined || !Number.isFinite(budget.memoryMb) || budget.memoryMb <= 0) return null
		  const used = Math.max(0, Math.round(budget.usedMb ?? 0))
		  const cap = Math.round(budget.memoryMb)
		  const headroom = Math.round(budget.headroomMb ?? 0)
		  const over = headroom < 0
		  // 默认 enforce 是主机制：显式写出“预算与并发会拦截”，否则用户看不出 5030/6144 时能不能再开一条。
		  const modeNote = guard?.budgetMode === 'enforce'
		    ? translate('guard.budgetEnforce')
		    : ''
		  const text = translate('guard.budgetValue')
		    .replace('{used}', formatMb(used))
		    .replace('{cap}', formatMb(cap))
		    .replace('{pct}', String(percentOf(used, cap)))
		    // 只留 `{size}`：`formatMb` 自己带单位（`3.6 GB` / `860 MB`），
		    // 模板里再写一个 `MB` 就变成「6.0 GB MB」。
		    .replace('{size}', formatMb(Math.abs(headroom)))
		    .replace('{over}', over ? translate('guard.budgetOver') : translate('guard.budgetLeft'))
		  const notes = []
		  if (budget.unset === true) {
		    notes.push(translate('guard.budgetDerived').replace('{reserve}', formatMb(budget.systemReserveMb ?? 0)))
		  } else if (budget.cappedBySystem === true) {
		    notes.push(translate('guard.budgetCapped').replace('{cap}', formatMb(cap)))
		  }
		  // 模式：`enforce` 是唯一会真的拦的模式，所以只有它**不需要**标注。
		  if (guard?.budgetMode === 'observe') notes.push(translate('guard.budgetObserve'))
		  else if (guard?.budgetMode === 'off') notes.push(translate('guard.budgetOff'))
		  // 备注必须**单占一行**。塞在 `RGpill_val` 里时它跟着值走：值一长，
		  // 左边那个标签（「DSH 预算」）就被挤成两行，而备注在右边折成一小坨 ——
		  // 截图里就是这个样子，读起来像两列错位。
		  return jsxs('div', {
		    className: 'RGpill_stack',
		    children: [
		      jsxs('div', {
		        className: 'RGpill_row',
		        children: [
		          jsx('span', { className: 'RGpill_key', children: translate('guard.budget') }),
		          jsx('span', { className: 'RGpill_val', children: text }),
		        ],
		      }),
		      notes.length === 0 ? null : jsx('div', { className: 'RGpill_note', children: notes.join('；') }),
		    ].filter(Boolean),
		  })
		}

		/**
		 * 造「重活并发」这一行。
		 *
		 * ## 为什么要拆成一行值 + 一行来源
		 *
		 * 面板原先写 `3 条（上限 3，在飞 0）`，三个数挤在一行里，而它们的**来源完全不同**：
		 *
		 *   effective = min(maxConcurrency, 内存侧, CPU 侧)   —— 每轮采样现算
		 *   max       = maxConcurrency                        —— 用户配的天花板
		 *   inFlight  = 运行时记账                             —— 现在有几条在跑
		 *
		 * 用户看到 `1 条（上限 3）` 时第一反应是「上限没生效」，于是去拧 `maxConcurrency` ——
		 * 而真实原因几乎总是内存侧或 CPU 侧先到底了。所以必须把「谁先卡的」直接给出来：
		 * 括号里标出到底的是哪一侧，值本身才可解释。
		 *
		 * `effective === null`（`maxConcurrency: 0`）与 `=== 0`（此刻一条不放）必须分开说：
		 * 前者是「不介入」，后者是「最紧」，混成一句「并发 0」会让人以为护栏坏了。
		 * @param {(key: string) => string} translate 本地化函数。
		 * @param {object} guard 护栏读数。
		 * @returns {any} React 节点。
		 */
		function concurrencyRow(translate, guard) {
		  const conc = guard?.concurrency
		  if (conc === undefined || conc === null) return null
		  const effective = conc.effective
		  const max = conc.max ?? 0
		  const inFlight = conc.inFlight ?? 0
		  // 谁先到底：只在真的被卡住时才说（effective < max 且 effective 不是「不介入」）。
		  //
		  // 优先用宿主给的 `reason`（`budget` / `warn` / `cpu` / `cpu-warm` / `headroom` /
		  // `over-budget` / `critical`）：它是**决策时**算出来的，与 effective 出自同一次
		  // `concurrencyOf` 调用。早先这里是拿 `byCpu <= byMemory` 自己再判一遍，而
		  // `byMemory`/`byCpu` 是两条独立的估计（内存侧 = 余量÷单活成本，可能远大于上限），
		  // 于是「上限 3、有效 2、内存侧 17、CPU 侧 2」时它会说是「CPU 先到底」——
		  // 而真实原因可能是余量闸（`headroom`）已经把 effective 摁到 0 又抬回来。
		  let bound = ''
		  const reason = guard?.concurrency?.reason ?? ''
		  if (typeof effective === 'number' && effective > 0 && max > 0 && effective < max) {
		    if (reason === 'cpu-warm') bound = translate('guard.concurrencyCpuWarm')
		    else if (reason === 'cpu') bound = translate('guard.concurrencyCpuBound')
		    else if (reason === 'headroom' || reason === 'over-budget' || reason === 'no-slot') {
		      bound = translate('guard.concurrencyMemoryBound')
		    } else if (reason === 'warn') bound = translate('guard.concurrencyWarnBound')
		    else {
		      // 没有 reason（老版本宿主）时退回按两条估计比大小，并如实说这只是猜测。
		      bound = (conc.byCpu ?? max) <= (conc.byMemory ?? max)
		        ? translate('guard.concurrencyCpuBound')
		        : translate('guard.concurrencyMemoryBound')
		    }
		  }
		  // 「条」这个量词只属于数字分支。`不限制` / `0（…）` 那两句本身就是完整句子，
		  // 再拼一个「条」会变成「不限制 条」—— 早期模板把 `{effective} 条` 写死就是这个结果。
		  const text = typeof effective !== 'number'
		    ? translate('guard.concurrencyOff')
		    : effective === 0
		      ? translate('guard.concurrencyZero')
		      : translate('guard.concurrencyValue')
		          .replace('{effective}', String(effective))
		          .replace('{inFlight}', String(inFlight))
		  // `不限制` 这个分支里 max 没有意义（并发闸整个退出了），别再写「上限 0」。
		  const note = effective === null
		    ? translate('guard.concurrencyOffNote')
		    : translate('guard.concurrencyNote')
		        .replace('{max}', String(max))
		        .replace('{bound}', bound)
		  return jsxs('div', {
		    className: 'RGpill_stack',
		    children: [
		      jsxs('div', {
		        className: 'RGpill_row',
		        children: [
		          jsx('span', { className: 'RGpill_key', children: translate('guard.concurrency') }),
		          jsx('span', { className: 'RGpill_val', children: text }),
		        ],
		      }),
		      jsxs('div', {
		        className: 'RGpill_presets',
		        children: [
		          jsx('button', { type: 'button', className: 'RGpill_mini', disabled: busy, onClick: () => onDraft(1024), children: translate('guard.presetCalm') }),
		          jsx('button', { type: 'button', className: 'RGpill_mini', disabled: busy, onClick: () => onDraft(1800), children: translate('guard.presetBalanced') }),
		          jsx('button', { type: 'button', className: 'RGpill_mini', disabled: busy, onClick: () => onDraft(3072), children: translate('guard.presetSmooth') }),
		        ],
		      }),
		      jsx('div', { className: 'RGpill_note', children: note }),
		    ],
		  })
		}

		/**
		 * 造「硬顶」这一行。
		 *
		 * ## 为什么这一行必须单独存在、且四种状态分开说
		 *
		 * 硬顶是本插件唯一「显示绿色但其实已经没了」也不会有人发现的东西：
		 * 守夜进程被误杀后状态文件还在，里面写着「上限 8 GB」。把它显示成「已保护」，
		 * 用户就会在没有墙的情况下继续加压。所以四个状态必须各自有话说：
		 *
		 *   1. 没配（`enabled=false` 且无状态文件）→ 不显示。没启用不是异常。
		 *   2. 配了但没跑起来（`enabled=true`、`active=false`）→ 明确说「未生效」，别标绿。
		 *   3. 心律过期（`stale=true`）→ 说「守夜进程可能已退出」。
		 *   4. 生效中 → 报上限与覆盖率。覆盖率不满必须显示分数，不能显示「已覆盖」。
		 * @param {(key: string) => string} translate 本地化函数。
		 * @param {object} guard 护栏读数。
		 * @returns {any} React 节点。
		 */
		function hardcapRow(translate, guard) {
		  const hardcap = guard?.hardcap
		  if (hardcap === undefined || typeof hardcap !== 'object') return null
		  const enabled = hardcap.enabled === true
		  if (!enabled && hardcap.configured !== true) return null

		  let value
		  if (hardcap.active === true) {
		    value = translate('guard.hardcapActive')
		      .replace('{cap}', formatMb(hardcap.memoryMb ?? 0))
		      .replace('{covered}', String(hardcap.covered ?? 0))
		      .replace('{total}', String(hardcap.total ?? 0))
		  } else if (hardcap.stale === true) {
		    value = translate('guard.hardcapStale')
		  } else {
		    value = translate('guard.hardcapInactive')
		  }
		  // 覆盖率不满只是「没盖全」（新进程还没轮到下一轮重扫），仍然在保护之内；
		  // 但心律过期 / 未生效就是真的没有墙，必须换颜色示警。
		  //
		  // `degraded` 是第四种：墙在、心跳新鲜，但树的大多数成员在墙外。真机实测
		  // Electron 的事后附加只能盖住 1/17 ≈ 6%（Chromium 把每个 renderer 放进自己的
		  // 沙箱 Job，那些 Job 不允许再被套进来），而 renderer 才是吃内存的那一群。
		  // 这种读数如果标绿，用户会以为「已经兜住了」，比不显示更危险。
		  const alarm = hardcap.active !== true || hardcap.degraded === true
		  if (hardcap.degraded === true) {
		    value = translate('guard.hardcapDegraded')
		      .replace('{cap}', formatMb(hardcap.memoryMb ?? 0))
		      .replace('{covered}', String(hardcap.covered ?? 0))
		      .replace('{total}', String(hardcap.total ?? 0))
		  }
		  return jsxs('div', {
		    className: 'RGpill_row',
		    children: [
		      jsx('span', { className: 'RGpill_key', children: translate('guard.hardcap') }),
		      jsx('span', {
		        className: alarm ? 'RGpill_val RGpill_alarm' : 'RGpill_val',
		        children: value,
		      }),
		    ],
		  })
		}

		/**
		 * 造一条「整机总量 = 多段占用」的占比条。
		 *
		 * 为什么不给每项各画一条：DSH 占用、整机已用、整机可用三个数共用**同一个分母**
		 * （整机物理内存 / 整机 CPU）。分开画会让人以为这是三件独立的事，实际它们是同一根
		 * 尺子上的三段。画成一根条之后，「这台机器还剩多少」是一眼的事。
		 *
		 * 语义是**已经用掉的灰、DSH 自己在用的蓝、剩下的留白**：灰就是「不可用」，
		 * 蓝是「这里面有我」，留白是「还能再吃」。
		 *
		 * @param {object} input 参数。
		 * @param {string} input.title 左侧说明（已翻译）。
		 * @param {string} input.right 右侧总数读数。
		 * @param {Array<{key: string, label: string, tint: 'Dsh'|'Used'|'Free', share: number, text: string}>} input.segments 分段（free 段只进图例，不画）。
		 * @param {boolean} [input.legend] 是否显示图例，默认显示。
		 * @returns {any} React 节点。
		 */
		function stackedMeter(input) {
		  const used = input.segments
		    .filter((segment) => segment.tint !== 'Free')
		    .reduce((sum, segment) => sum + segment.share, 0)
		  const drawn = input.segments.filter((segment) => segment.tint !== 'Free' && segment.share > 0)
		  return jsxs('div', {
		    className: 'RGpill_meter',
		    children: [
		      jsxs('div', {
		        className: 'RGpill_meterHead',
		        children: [
		          jsx('span', { children: input.title }),
		          jsx('b', { children: input.right }),
		        ],
		      }),
		      jsxs('div', {
		        className: 'RGpill_bar',
		        role: 'progressbar',
		        'aria-label': input.title,
		        'aria-valuenow': Math.round(Math.min(100, used)),
		        'aria-valuemin': 0,
		        'aria-valuemax': 100,
		        'aria-valuetext': input.segments.map((segment) => `${segment.label} ${segment.text}`).join('，'),
		        children: drawn.map((segment) =>
		          jsx(
		            'span',
		            {
		              className: `RGpill_seg RGpill_tint${segment.tint}`,
		              style: { width: `${segment.share}%` },
		            },
		            segment.key,
		          ),
		        ),
		      }),
		      input.legend === false
		        ? null
		        : jsx('div', {
		            className: 'RGpill_legend',
		            children: input.segments.map((segment) =>
		              jsxs(
		                'span',
		                {
		                  className: 'RGpill_legendItem',
		                  children: [
		                    jsx('i', {
		                      className: `RGpill_swatch RGpill_tint${segment.tint}`,
		                      'aria-hidden': true,
		                    }),
		                    `${segment.label} ${segment.text}`,
		                  ],
		                },
		                `legend-${segment.key}`,
		              ),
		            ),
		          }),
		    ],
		  })
		}

		/**
		 * 主组件：一行读数 + 可展开的面板。
		 * @param {object} props 属性。
		 * @param {number} [props.intervalMs] 轮询间隔。
		 * @param {(key: string) => string} [props.t] 本地化函数。
		 * @returns {any} React 节点。
		 */
		function StatusPill({ intervalMs = 2000, t }) {
		  const [stats, setStats] = useState(null)
		  const [open, setOpen] = useState(false)
		  const [busy, setBusy] = useState(false)
		  const [gcResult, setGcResult] = useState(null)
		  const [reserveBusy, setReserveBusy] = useState(false)
		  const [reserveResult, setReserveResult] = useState(null)
		  /** 输入框里的临时值（MB）。null = 跟随服务端读数，不覆盖。 */
		  const [draftReserve, setDraftReserve] = useState(null)
		  const anchorRef = useRef(null)
		  const panelRef = useRef(null)
		  const translate = typeof t === 'function' ? t : (key) => key

		  useEffect(() => {
		    ensureStyles()
		    const controller = new AbortController()
		    let timer
		    const tick = async () => {
		      const next = await fetchStats(controller.signal)
		      if (controller.signal.aborted) return
		      if (next !== null) setStats(next)
		      timer = setTimeout(tick, intervalMs)
		    }
		    tick()
		    return () => {
		      controller.abort()
		      clearTimeout(timer)
		    }
		  }, [intervalMs])

		  useEffect(() => {
		    if (!open) return undefined
		    const onPointerDown = (event) => {
		      if (anchorRef.current?.contains?.(event.target) === true) return
		      if (panelRef.current?.contains?.(event.target) === true) return
		      setOpen(false)
		    }
		    const onKeyDown = (event) => {
		      if (event.key === 'Escape') setOpen(false)
		    }
		    document.addEventListener('pointerdown', onPointerDown, true)
		    document.addEventListener('keydown', onKeyDown)
		    return () => {
		      document.removeEventListener('pointerdown', onPointerDown, true)
		      document.removeEventListener('keydown', onKeyDown)
		    }
		  }, [open])

		  if (stats === null) return null

		  const tree = stats.tree
		  const guard = stats.guard ?? {}
		  const grade = String(guard.grade ?? 'normal')
		  // 趋势只作为风险提示单独展示，不混进徽章等级（否则用户会以为「已经到了危险线」）。
		  const trendNote = guard.trendGrade === 'critical' || guard.trendGrade === 'warn'
		    ? translate('guard.trendNote')
		        .replace('{grade}', String(guard.trendGrade))
		        .replace('{rate}', String(Math.round(guard.trend?.dropMbPerMin ?? 0)))
		    : ''
		  const cpuPercent = tree === null || tree === undefined ? null : Math.round(tree.cpuPercent)
		  const dshMb = tree === null || tree === undefined ? null : tree.commitMb

		  const parts = []
		  if (cpuPercent !== null) parts.push(`CPU ${cpuPercent}%`)
		  if (dshMb !== null) parts.push(`DSH ${formatMb(dshMb)}`)
		  if (parts.length === 0) return null

		  const readout = parts.join(' · ')
		  const warned = grade === 'warn'
		  const critical = grade === 'critical'
		  const ariaLabel = `${translate('guard.aria')}：${readout}`

		  const panelPosition = () => {
		    const rect = anchorRef.current?.getBoundingClientRect?.()
		    // 锚点还没布局（首次渲染 / 测试环境）时给一个安全值：贴着左上角，至少看得见。
		    if (rect === undefined) return { left: PANEL_MARGIN, top: PANEL_MARGIN }
		    return panelPlacement(rect, window.innerWidth, window.innerHeight)
		  }

		  /**
		   * 造一行「键 → 值」。
		   *
		   * 用 `span` 而不是 `dt`/`dd`：`dl` 里混装 `div` 是非法结构，浏览器会重新排布，
		   * 表现是行距忽大忽小。全部用 `span` + flex 就没有这个问题。
		   * @param {string} labelKey 词典键。
		   * @param {string} value 值文本。
		   * @returns {any} React 节点。
		   */
		  const row = (labelKey, value) =>
		    jsxs('div', {
		      className: 'RGpill_row',
		      children: [
		        jsx('span', { className: 'RGpill_key', children: translate(labelKey) }),
		        jsx('span', { className: 'RGpill_val', children: value }),
		      ],
		    })

		  // ── 内存：整机物理 = DSH 提交 + 其他已用 + 空闲 ─────────────────────────
		  // DSH 的「提交量」可能大于「整机已用物理」（有换页、有共享页），所以先夹一次；
		  // 夹完仍然可能出现 DSH > 已用（提交比物理占用高），那是正常的，别让蓝色溢出轨道。
		  //
		  // 停手线是阈值，不是占用：分段条里不能多出一段「预占」，
		  // 否则用户会以为那块内存已经被扣掉了。
		  const totalMb = Math.max(0, guard.totalMb ?? 0)
		  const freePhysMb = Math.max(0, guard.availPhysMbRaw ?? guard.availPhysMb ?? 0)
		  const usedPhysMb = Math.max(0, totalMb - freePhysMb)
		  const dshPhysMb = Math.max(0, Math.min(dshMb ?? 0, usedPhysMb))
		  const otherPhysMb = Math.max(0, usedPhysMb - dshPhysMb)

		  // ── CPU：整机忙 = DSH 忙 + 其他忙，剩下是空闲 ──────────────────────────
		  const busyPercent = Math.max(0, Math.min(100, cpuPercent ?? 0))
		  const dshCpuPercent = Math.max(0, Math.min(busyPercent, tree?.treePercent ?? 0))
		  const otherCpuPercent = Math.max(0, busyPercent - dshCpuPercent)

		  const heapUsedMb = stats.heap?.heapUsedMb ?? 0
		  const heapLimitMb = stats.heap?.heapLimitMb ?? 0

		  /**
		   * 面板本身（未挂载）。用 portal 挂到 `document.body`，见下面 `return` 处的说明。
		   *
		   * 之所以抽成变量而不是继续写在读条 `<span>` 的 children 里：portal 必须和锚点是
		   * 兄弟关系，不能嵌套 —— 嵌在锚点里等于没搬出去。
		   */
		  const panel = open
		    ? jsx('div', {
		        ref: panelRef,
		        className: 'RGpill_panel',
		        role: 'dialog',
		        'aria-label': ariaLabel,
		        style: panelPosition(),
		        children: jsxs('div', {
		              children: [
		                jsxs('div', {
		                  className: 'RGpill_title',
		                  children: [
		                    jsx('span', { children: translate('guard.title') }),
		                    jsx('span', { className: 'RGpill_badge', children: grade }),
		                    trendNote === '' ? null : jsx('span', { className: 'RGpill_note', children: trendNote }),
		                  ],
		                }),
		                jsx('div', { className: 'RGpill_rule' }),
		                stackedMeter({
		                  title: translate('guard.meterMemory'),
		                  right: `${formatMb(usedPhysMb)} / ${formatMb(totalMb)} · ${percentOf(usedPhysMb, totalMb)}%`,
		                  segments: [
		                    {
		                      key: 'dsh',
		                      label: translate('guard.legendDsh'),
		                      tint: 'Dsh',
		                      share: shareOf(dshPhysMb, totalMb),
		                      text: formatMb(dshPhysMb),
		                    },
		                    {
		                      key: 'other',
		                      label: translate('guard.legendUsed'),
		                      tint: 'Used',
		                      share: shareOf(otherPhysMb, totalMb),
		                      text: formatMb(otherPhysMb),
		                    },
		                    {
		                      key: 'free',
		                      label: translate('guard.legendFree'),
		                      tint: 'Free',
		                      share: shareOf(freePhysMb, totalMb),
		                      text: formatMb(freePhysMb),
		                    },
		                  ],
		                }),
		                tree === null || tree === undefined
		                  ? null
		                  : stackedMeter({
		                      title: translate('guard.meterCpu'),
		                      right: `${Math.round(busyPercent)}%`,
		                      segments: [
		                        {
		                          key: 'dsh',
		                          label: translate('guard.legendDsh'),
		                          tint: 'Dsh',
		                          share: dshCpuPercent,
		                          text: `${Math.round(dshCpuPercent)}%`,
		                        },
		                        {
		                          key: 'other',
		                          label: translate('guard.legendUsed'),
		                          tint: 'Used',
		                          share: otherCpuPercent,
		                          text: `${Math.round(otherCpuPercent)}%`,
		                        },
		                        {
		                          key: 'free',
		                          label: translate('guard.legendFree'),
		                          tint: 'Free',
		                          share: Math.max(0, 100 - busyPercent),
		                          text: `${Math.round(Math.max(0, 100 - busyPercent))}%`,
		                        },
		                      ],
		                    }),
		                stackedMeter({
		                  title: translate('guard.meterHeap'),
		                  right: `${formatMb(heapUsedMb)} / ${formatMb(heapLimitMb)} · ${percentOf(heapUsedMb, heapLimitMb)}%`,
		                  legend: false,
		                  segments: [
		                    {
		                      key: 'used',
		                      label: translate('guard.legendUsed'),
		                      tint: 'Used',
		                      share: shareOf(heapUsedMb, heapLimitMb),
		                      text: formatMb(heapUsedMb),
		                    },
		                  ],
		                }),
		                jsx('div', { className: 'RGpill_rule' }),
		                jsxs('div', {
		                  style: { margin: 0 },
		                  children: [
		                    row(
		                      'guard.heavyFree',
		                      formatMb(guard.availPhysMbRaw ?? guard.availPhysMb ?? 0),
		                    ),
		                    row('guard.commit', formatMb(guard.availCommitMbRaw ?? guard.availCommitMb)),
		                    row(
		                      'guard.tree',
		                      translate('guard.treeValue')
		                        .replace('{count}', String(tree?.processCount ?? 0))
		                        .replace('{size}', formatMb(dshMb ?? 0)),
		                    ),
		                    row('guard.denied', `${guard.deniedCalls ?? 0} / ${guard.delayedCalls ?? 0}`),
		                    // ---- 0.4.0：预算与准入 ----
		                    // 用户要的是一句话「DSH 最多用 8 GB」，所以这里先给「用了几成」，
		                    // 再给「还能并几条重活」—— 这两个数才是「会不会把自己压死」的直接答案。
		                    budgetRow(translate, guard),
		                    // 并发：`effective`（此刻放几条）与 `max`（天花板 / 可调的那个数）
		                    // 是两件事。三个来源各自列出来，用户才知道该拧哪个旋钮：
		                    // 内存侧到底了就去调 headroomFloorMb，而不是 maxConcurrency。
		                    concurrencyRow(translate, guard),
		                    guard.cpu?.known === true
		                      ? row('guard.cpu', translate('guard.cpuValue')
		                          .replace('{percent}', String(Math.round(guard.cpu.percent ?? 0)))
		                          .replace('{dsh}', String(Math.round(guard.cpu.dshPercent ?? 0)))
		                          .replace('{grade}', String(guard.cpu.grade ?? 'normal')))
		                      : null,
		                    // 硬顶：只有真的有一道墙时才该是绿色。四种状态在 hardcapRow 里分开说。
		                    hardcapRow(translate, guard),
		                    // 逃逸与自检：这两个为 true 时「等级」不再代表强制，
		                    // 不写出来的话用户会以为护栏在拦，实际早就放手了。
		                    guard.escapes?.safeMode === true
		                      ? row('guard.safeMode', translate('guard.safeModeValue'))
		                      : null,
		                    guard.escapes?.selfCheckOpen === true
		                      ? row('guard.selfCheck', translate('guard.selfCheckValue'))
		                      : null,
		                  ].filter((node) => node !== null),
		                }),
		                jsx('button', {
		                  type: 'button',
		                  className: 'RGpill_action',
		                  disabled: busy,
		                  onClick: async () => {
		                    setBusy(true)
		                    const result = await requestGc()
		                    setBusy(false)
		                    setGcResult(result)
		                  },
		                  children: busy ? translate('guard.collecting') : translate('guard.collect'),
		                }),
		                jsx('div', {
		                  className: 'RGpill_note',
		                  children:
		                    gcResult === null
		                      ? translate('guard.note')
		                      : gcResult.ok === true
		                        ? translate('guard.done')
		                            .replace('{freed}', String(gcResult.freedMb))
		                            .replace('{ms}', String(gcResult.tookMs))
		                        : `${translate('guard.failed')}：${gcResult.error ?? 'unknown'}`,
		                }),
		                jsx('div', { className: 'RGpill_rule' }),
		                stopEditor({
		                  translate,
		                  guard,
		                  busy: reserveBusy,
		                  result: reserveResult,
		                  draft: draftReserve,
		                  onDraft: setDraftReserve,
		                  onSubmit: async (mb) => {
		                    setReserveBusy(true)
		                    const result = await requestStopLine(mb)
		                    setReserveBusy(false)
		                    setReserveResult(result)
		                    if (result.ok === true) setDraftReserve(null)
		                  },
		                  onAllowOnce: async () => {
		                    const result = await requestAllowOnce()
		                    setReserveResult(result)
		                  },
		                }),
		              ],
		            }),
		      })
		    : null

		  // ## 为什么面板要 portal 到 `document.body`
		  //
		  // 面板虽然是 `position:fixed`，但只要它留在 DOM 原位，就仍然受**祖先的层叠上下文**
		  // 约束 —— `z-index` 只在自己所在的层叠上下文里排序，越不过祖先。
		  //
		  // 实测两处祖先都在建层叠上下文：
		  //   - `composerSeat` 带 `z-index:9` + `will-change:transform`（transform 必然建层叠上下文）
		  //   - `better-sidebar` 的 `[data-dsh-panel-host]` 是 `z-index:25; position:fixed`
		  //
		  // 结果就是面板被侧边栏整块盖住，`z-index:1101` 完全不起作用（它只是 9 这个上下文里的
		  // 1101，跟 25 没法比）。DSH 上下文面板之所以不被盖，是因为它 `createPortal` 到
		  // `document.body` —— 只有搬出祖先，`position:fixed` + `z-index` 才按视口算。
		  return jsxs(Fragment, {
		    children: [
		      jsx('span', {
		        ref: anchorRef,
		        className: 'RGpill_anchor',
		        'data-composer-stat': 'rampart',
		        children: jsx('button', {
		          type: 'button',
		          className: `RGpill_pill${critical ? ' RGpill_critical' : warned ? ' RGpill_warn' : ''}`,
		          'aria-label': ariaLabel,
		          'aria-haspopup': 'dialog',
		          'aria-expanded': open,
		          title: guard.summary ?? readout,
		          onClick: () => setOpen(!open),
		          children: [
		            critical ? jsx('span', { className: 'RGpill_dot' }) : null,
		            jsx('span', { className: 'RGpill_label', children: readout }),
		          ],
		        }),
		      }),
		      panel === null || typeof document === 'undefined' ? null : createPortal(panel, document.body),
		    ],
		  })
		}

		/**
		 * 重活停手线的调节区：一个滑杆 + 数字框 + 保存/重置 + 临时放行一次。
		 *
		 * 只有一个数值：物理可用 ≤ 它时暂停重活。滑杆方向直白——越高越保守。
		 * @param {object} props 属性。
		 * @returns {any} React 节点。
		 */
		function stopEditor({ translate, guard, busy, result, draft, onDraft, onSubmit, onAllowOnce }) {
		  const current = Math.round(guard.heavyMinFreeMb ?? guard.heavyDenyBelowMb ?? 0)
		  const baseline = Math.round(guard.baseHeavyMinFreeMb ?? 0)
		  const ceiling = 8192
		  const value = draft ?? current
		  const raw = Math.round(guard.availPhysMbRaw ?? guard.availPhysMb ?? 0)
		  const note = stopNoteText({ translate, result, baseline, current, raw })
		  return jsxs('div', {
		    className: 'RGpill_stop',
		    children: [
		      jsxs('div', {
		        className: 'RGpill_row',
		        children: [
		          jsx('span', { className: 'RGpill_key', children: translate('guard.reserveLabel') }),
		          jsx('span', { className: 'RGpill_val', children: formatMb(current) }),
		        ],
		      }),
		      jsx('input', {
		        type: 'range',
		        className: 'RGpill_range',
		        min: 0,
		        max: ceiling,
		        step: 128,
		        value: Math.min(ceiling, value),
		        'aria-label': translate('guard.reserveLabel'),
		        disabled: busy,
		        onChange: (event) => onDraft(Number(event.target.value)),
		      }),
		      jsxs('div', {
		        className: 'RGpill_controls',
		        children: [
		          jsx('input', {
		            type: 'number',
		            className: 'RGpill_number',
		            min: 0,
		            max: ceiling,
		            step: 64,
		            value,
		            'aria-label': translate('guard.reserveInput'),
		            disabled: busy,
		            onChange: (event) => {
		              const text = event.target.value
		              onDraft(text === '' ? Number.NaN : Number(text))
		            },
		          }),
		          jsx('span', { className: 'RGpill_unit', children: 'MB' }),
		          jsx('button', {
		            type: 'button',
		            className: 'RGpill_mini',
		            disabled: busy || !Number.isFinite(value) || value < 0 || value > ceiling,
		            onClick: () => onSubmit(value),
		            children: busy ? translate('guard.saving') : translate('guard.reserveSave'),
		          }),
		          jsx('button', {
		            type: 'button',
		            className: 'RGpill_mini',
		            disabled: busy || current === baseline,
		            title: translate('guard.reserveResetHint').replace('{base}', String(baseline)),
		            onClick: () => onSubmit(undefined),
		            children: translate('guard.reserveReset'),
		          }),
		        ],
		      }),
		      jsx('div', { className: 'RGpill_note', children: note }),
		      jsx('button', {
		        type: 'button',
		        className: 'RGpill_mini RGpill_once',
		        disabled: busy,
		        onClick: onAllowOnce,
		        children: translate('guard.allowOnce'),
		      }),
		      jsx('div', { className: 'RGpill_note', children: translate('guard.allowOnceNote') }),
		    ],
		  })
		}

		/**
		 * 生成停手线区下面那行说明。保存失败 → 明确报错；成功 → 报新线；
		 * 默认 → 解释「这是阈值，不是占用」，并写出方向上哪边更保守。
		 * @param {object} input 参数。
		 * @returns {string} 说明文本。
		 */
		function stopNoteText({ translate, result, baseline, current, raw }) {
		  if (result !== null && result !== undefined) {
		    if (result.ok !== true) return `${translate('guard.reserveFailed')}：${describeFailure(result)}`
		    if (result.onceAllowRemaining !== undefined) {
		      return translate('guard.allowOnceDone').replace('{n}', String(result.onceAllowRemaining))
		    }
		    if (result.clamped === true) {
		      return translate('guard.reserveClamped')
		        .replace('{asked}', String(result.requestedMb))
		        .replace('{mb}', String(result.heavyMinFreeMb))
		    }
		    return translate('guard.reserveSaved').replace('{mb}', String(result.heavyMinFreeMb))
		  }
		  const soft = baseline !== current
		    ? translate('guard.reserveOverridden').replace('{base}', String(baseline))
		    : translate('guard.reserveNote').replace('{mb}', formatMb(current))
		  const state = translate('guard.stopNow')
		    .replace('{raw}', formatMb(raw))
		    .replace('{mb}', formatMb(current))
		  return [soft, state].filter((part) => part !== '').join(' ')
		}

		/**
		 * 把一次失败的响应翻译成人能看懂的一句话。
		 *
		 * ## 为什么不能直接把 `error` 原样贴出来
		 *
		 * 面板上曾经显示过「保存失败：not found」—— 那句话是**别的层**的措辞：
		 * 桌面 shell 把 `dsh-app://app/` 下的未知路径交给宿主 fallback，而 fallback
		 * 对没认领的路径回的就是 `not found`。用户看到的结论会是「插件坏了」，
		 * 真相却是「这个请求没走到我们的路由上」。
		 *
		 * 所以这里按状态码把自己能确定的事说清楚，并把「可能是哪一层拦的」写出来：
		 * 403 是围栏（cookie/同源），404 是路由没挂上（多数是宿主没重载新代码），
		 * 501 是宿主版本太老、还没有这个能力。
		 * @param {object} result 失败响应体（可能只有 `error`，也可能连 error 都没有）。
		 * @returns {string} 说明文本。
		 */
		function describeFailure(result) {
		  const raw = typeof result?.error === 'string' ? result.error : ''
		  const status = Number(result?.status)
		  if (status === 403) return '请求被围栏拒绝（页面不是同源，或 cookie 丢了）'
		  if (status === 404) return '宿主没有这个接口：多半是宿主还在跑旧代码，需要重载插件'
		  if (status === 501) return '宿主版本不支持改停手线（缺少 stop-line 能力）'
		  if (status === 405) return '请求方法不对（改值用 POST，重置用 DELETE）'
		  return raw === '' ? '未知错误' : raw
		}

		/** 中文词典。 */
		const zh = {
		  'guard.title': '资源护栏',
		  'guard.aria': '资源护栏读数',
		  'guard.meterMemory': '整机物理内存',
		  'guard.meterCpu': '整机 CPU',
		  'guard.meterHeap': '本进程 JS 堆',
		  'guard.legendDsh': 'DSH',
		  'guard.legendUsed': '其他已用',
		  'guard.legendFree': '空闲',
		  'guard.heavyFree': '系统真实可用物理',
		  'guard.heavyFreeValue': '{heavy}（原始 {total}）',
		  'guard.commit': '整机可用提交内存',
		  'guard.tree': 'DSH 进程树',
		  'guard.treeValue': '{count} 进程 · {size}',
		  'guard.denied': '已拦 / 降速',
		  'guard.budget': 'DSH 预算',
		  'guard.budgetValue': '{used} / {cap}，{over} {size}（已用 {pct}%）',
		  'guard.budgetLeft': '余',
		  'guard.budgetOver': '已超',
		  // 注意：`{reserve}` 由 `formatMb` 填入，它**自带单位**（`11.1 GB` / `620 MB`）。
		  // 模板里再写一个 `MB` 就会渲染成「系统余量 11.1 GB MB」—— 真机上出现过。
		  'guard.budgetDerived': '按「总量 − 系统余量 {reserve}」推导（未设上限）',
		  'guard.budgetCapped': '填的上限超过系统余量允许值，实际按 {cap} 生效',
		  'guard.budgetObserve': 'observe 模式：只算不拦',
		  'guard.budgetOff': 'off 模式：预算未参与判定',
		  'guard.budgetEnforce': 'enforce 模式：预算/并发/CPU 是主闸，余量不够会排队或拒绝；停手线仍兜底',
		  'guard.concurrency': '重活并发',
		  'guard.concurrencyValue': '{effective} 条（在飞 {inFlight}）',
		  'guard.concurrencyNote': '上限 {max} 条，改 cordis.patch.yml 的 maxConcurrency{bound}',
		  'guard.concurrencyCpuBound': '；此刻是 CPU 侧先到底',
		  'guard.concurrencyCpuWarm': '；CPU 快吃满预算了，先收窄一半',
		  'guard.concurrencyWarnBound': '；压力等级为 warn，按等级收窄',
		  'guard.concurrencyMemoryBound': '；此刻是内存侧先到底',
		  'guard.concurrencyOffNote': 'maxConcurrency=0：并发闸不介入，DSH 自己的上限说了算',
		  'guard.concurrencyOff': '不限制',
		  'guard.concurrencyZero': '0（此刻不放行，等余量回升）',
		  'guard.cpu': 'CPU 分级',
		  'guard.cpuValue': '整机 {percent}% · DSH {dsh}% · {grade}',
		  'guard.hardcap': '内存硬顶',
		  'guard.hardcapActive': '{cap}，已覆盖 {covered}/{total} 个进程',
		  'guard.hardcapInactive': '已配置但未生效（用 rampartd attach 施加）',
		  'guard.hardcapStale': '心跳过期，守夜进程可能已退出',
		  'guard.hardcapDegraded': '{cap}，但只覆盖 {covered}/{total} 个进程（墙外的进程不受限）',
		  'guard.safeMode': '安全模式',
		  'guard.safeModeValue': '检测到 rampart.safe，强制已停用（只保留读数）',
		  'guard.selfCheck': '矛盾自检',
		  'guard.selfCheckValue': '读数宽松但等级为 critical，已降级为只延迟不拒绝；请检查阈值',
		  'guard.collect': '释放内存',
		  'guard.collecting': '回收中…',
		  'guard.note': '只回收本进程 JS 堆，不动 renderer 与系统缓存。',
		  'guard.done': '回收 {freed} MB（{ms}ms）。任务管理器里不一定有变化，这是正常的。',
		  'guard.failed': '回收失败',
		  'guard.reserveLabel': '重活停手线',
		  'guard.reserveInput': '重活停手线（MB）',
		  'guard.reserveSave': '保存',
		  'guard.saving': '保存中…',
		  'guard.reserveReset': '重置',
		  'guard.reserveResetHint': '回落到 patch 基线 {base} MB',
		  'guard.reserveNote': '这是重活停手线，不是占用的内存。物理可用 ≤ {mb} 时暂停重活（pwsh/subagent 等）；read/write 与汇报照常。越往右越保守。',
		  'guard.reserveOverridden': '当前 {base} 来自 patch 基线；面板保存后会覆盖它并落盘。',
		  'guard.reserveBase': '基线 {mb} MB。',
		  'guard.reserveCeiling': '上限 {mb} MB（= 此刻的可用物理内存）。',
		  'guard.stopNow': '此刻系统真实可用 {raw}；低于 {mb} 时暂停重活。',
		  'guard.reserveHeld': '填的值超过上限，实际按 {mb} 生效（空闲回升后会自动用满）。',
		  'guard.reserveClamped': '已保存，但超过上限被夹到 {mb} MB（填的是 {asked} MB）。',
		  'guard.reserveSaved': '已保存并落盘：重活停手线 {mb} MB，重启后保持。',
		  'guard.reserveFailed': '保存失败',
		  'guard.allowOnce': '临时放行一次',
		  'guard.trendNote': '趋势 {grade}（{rate} MB/min）：只作风险提示，不单独拒绝重活',
		  'guard.presetCalm': '少打扰 1.0 GB',
		  'guard.presetBalanced': '均衡 1.8 GB',
		  'guard.presetSmooth': '保流畅 3.0 GB',
		  'guard.allowOnceNote': '只影响下一次重活；不改停手线、不落盘。用完即失效。',
		  'guard.allowOnceDone': '已放行下一次重活（剩余 {n} 次）。',
		}

		/** 英文词典。 */
		const en = {
		  'guard.title': 'Resource guard',
		  'guard.aria': 'Resource guard readout',
		  'guard.meterMemory': 'Machine memory',
		  'guard.meterCpu': 'Machine CPU',
		  'guard.meterHeap': 'This process · JS heap',
		  'guard.legendDsh': 'DSH',
		  'guard.legendUsed': 'Used',
		  'guard.legendFree': 'Free',
		  'guard.heavyFree': 'Actually free physical memory',
		  'guard.heavyFreeValue': '{heavy} (raw {total})',
		  'guard.commit': 'Free commit memory',
		  'guard.tree': 'DSH process tree',
		  'guard.treeValue': '{count} processes · {size}',
		  'guard.denied': 'Denied / delayed',
		  'guard.budget': 'DSH budget',
		  'guard.budgetValue': '{used} / {cap}, {over} {size} ({pct}% used)',
		  'guard.budgetLeft': 'left',
		  'guard.budgetOver': 'over',
		  'guard.budgetDerived': 'Derived as total minus a {reserve} system reserve (no cap set)',
		  'guard.budgetCapped': 'The requested cap exceeded what the system reserve allows; {cap} applies',
		  'guard.budgetObserve': 'observe mode: computed, never enforced',
		  'guard.budgetOff': 'off mode: the budget does not take part in any decision',
		  'guard.budgetEnforce': 'enforce mode: budget/concurrency/CPU gate; queues or denies when short. Stop line still backstops',
		  'guard.concurrency': 'Heavy concurrency',
		  'guard.concurrencyValue': '{effective} (in flight {inFlight})',
		  'guard.concurrencyNote': 'cap {max}; change maxConcurrency in cordis.patch.yml{bound}',
		  'guard.concurrencyCpuBound': '; CPU is what binds right now',
		  'guard.concurrencyCpuWarm': '; CPU is closing on its budget, so the cap narrows to half',
		  'guard.concurrencyWarnBound': "; grade is warn, so the cap narrows by grade",
		  'guard.concurrencyMemoryBound': '; memory headroom is what binds right now',
		  'guard.concurrencyOffNote': 'maxConcurrency=0: this gate stands down and DSH\'s own limit applies',
		  'guard.concurrencyOff': 'unlimited',
		  'guard.concurrencyZero': '0 (nothing admitted until headroom recovers)',
		  'guard.cpu': 'CPU grade',
		  'guard.cpuValue': 'machine {percent}% · DSH {dsh}% · {grade}',
		  'guard.hardcap': 'Memory hard cap',
		  'guard.hardcapActive': '{cap}, covering {covered}/{total} processes',
		  'guard.hardcapInactive': 'Configured but not applied (run rampartd attach)',
		  'guard.hardcapStale': 'Heartbeat expired; the daemon probably exited',
		  'guard.hardcapDegraded': '{cap}, but only {covered}/{total} processes are covered (the rest are unconstrained)',
		  'guard.safeMode': 'Safe mode',
		  'guard.safeModeValue': 'rampart.safe found; enforcement disabled (readout only)',
		  'guard.selfCheck': 'Self-check',
		  'guard.selfCheckValue': 'Readings are relaxed but the grade says critical; enforcement downgraded to delay-only. Check the thresholds.',
		  'guard.collect': 'Free memory',
		  'guard.collecting': 'Collecting…',
		  'guard.note': 'Collects this process JS heap only; renderers and OS cache are untouched.',
		  'guard.done': 'Freed {freed} MB in {ms} ms. Task Manager may not change; that is expected.',
		  'guard.failed': 'Collect failed',
		  'guard.reserveLabel': 'Heavy-tool stop line',
		  'guard.reserveInput': 'Heavy-tool stop line (MB)',
		  'guard.reserveSave': 'Save',
		  'guard.saving': 'Saving…',
		  'guard.reserveReset': 'Reset',
		  'guard.reserveResetHint': 'Falls back to the patch baseline of {base} MB',
		  'guard.reserveNote': 'This is a threshold, not reserved memory. Physical free ≤ {mb} pauses heavy tools (pwsh/subagent etc.); read/write and reporting stay available. More to the right = more conservative.',
		  'guard.reserveOverridden': 'The current {base} comes from the patch baseline; saving from the panel overrides it and persists.',
		  'guard.reserveBase': 'Baseline {mb} MB.',
		  'guard.reserveCeiling': 'Cap {mb} MB (= free physical memory right now).',
		  'guard.stopNow': 'Actually free now: {raw}; heavy tools pause below {mb}.',
		  'guard.reserveHeld': 'Above the cap, so {mb} is used instead (the full value applies once more is free).',
		  'guard.reserveClamped': 'Saved, but clamped to {mb} MB by the cap (asked {asked} MB).',
		  'guard.reserveSaved': 'Saved and persisted: heavy-tool stop line {mb} MB; survives restart.',
		  'guard.reserveFailed': 'Save failed',
		  'guard.allowOnce': 'Allow once',
		  'guard.trendNote': 'Trend {grade} ({rate} MB/min): risk hint only, does not deny by itself',
		  'guard.presetCalm': 'Calm 1.0 GB',
		  'guard.presetBalanced': 'Balanced 1.8 GB',
		  'guard.presetSmooth': 'Smooth 3.0 GB',
		  'guard.allowOnceNote': 'Affects only the next heavy call; does not change the line or persist.',
		  'guard.allowOnceDone': 'Next heavy call allowed once ({n} left).',
		}

		/**
		 * 客户端插件体。
		 * @param {any} ctx 客户端上下文。
		 * @param {object} [config] 插件配置（来自同一条 patch 的 `config` 块）。
		 * @returns {void}
		 */
		function apply(ctx, config) {
		  const intervalMs = Number(config?.statusPillIntervalMs ?? 2000)
		  ctx.effect(() => ctx.locale.register('guard', { zh, en }), 'rampart: dictionaries')
		  ctx.effect(
		    () =>
		      ctx.slots.inject('conversation.composer.dock', () =>
		        ctx.slots.register(
		          {
		            name: 'conversation.composer.dock',
		            id: 'rampart',
		            // 排在 activity(0) / usage(1) 之后；上下文环不经过 slot，靠 CSS `order` 越过它，
		            // 见文件头的「位置与观感」。
		            order: 2,
		            locale: 'guard',
		            inject: () => ({ intervalMs }),
		          },
		          StatusPill,
		        ),
		      ),
		    'rampart: composer dock pill',
		  )
		}

		exports.CSS = CSS;
		exports.STYLE_TAG_ID = STYLE_TAG_ID;
		exports.MIN_PANEL_VISIBLE = MIN_PANEL_VISIBLE;
		exports.PANEL_WIDTH = PANEL_WIDTH;
		exports.PANEL_GAP = PANEL_GAP;
		exports.PANEL_MARGIN = PANEL_MARGIN;
		exports.inject = inject;
		exports.panelPlacement = panelPlacement;
		exports.formatMb = formatMb;
		exports.shareOf = shareOf;
		exports.apiBase = apiBase;
		exports.ensureStyles = ensureStyles;
		exports.FETCH_TIMEOUT_MS = FETCH_TIMEOUT_MS;
		exports.fetchWithTimeout = fetchWithTimeout;
		exports.fetchStats = fetchStats;
		exports.requestGc = requestGc;
		exports.requestStopLine = requestStopLine;
		exports.requestReserve = requestReserve;
		exports.requestAllowOnce = requestAllowOnce;
		exports.percentOf = percentOf;
		exports.budgetRow = budgetRow;
		exports.concurrencyRow = concurrencyRow;
		exports.hardcapRow = hardcapRow;
		exports.stackedMeter = stackedMeter;
		exports.StatusPill = StatusPill;
		exports.stopEditor = stopEditor;
		exports.stopNoteText = stopNoteText;
		exports.describeFailure = describeFailure;
		exports.zh = zh;
		exports.en = en;
		exports.apply = apply;
		return module.exports;
	}
});
