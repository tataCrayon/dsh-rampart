/**
 * 客户端 bundle 的契约测试。
 *
 * 这半边没有构建期类型检查，也没有办法在测试里跑真 DOM，所以测的是「契约」：
 *
 *   1. `lib/client.js` 是 loader 认得的形状（`__ModuleLoader__.load({id, factory})`）
 *   2. 导出了客户端插件必须有的 `apply` / `inject`
 *   3. `inject` 里声明了 `slots` 与 `locale`（少一个运行时就不加载）
 *   4. 注册进 `conversation.composer.dock`，且 id 不是内置的 `activity`/`usage`
 *   5. 路由地址是**同源相对路径**（写成宿主绝对地址会被 CORS 拦掉）
 *
 * 最后一条是踩过的坑：桌面 shell 的页面是 `dsh-app://app/`，宿主插件路由不发
 * `Access-Control-Allow-*`，跨源 `fetch` 直接被浏览器拒掉。
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

const bundle = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')

/**
 * 用假的 loader 执行 bundle，取回注册记录。
 *
 * 沙箱里必须带上 `innerWidth` / `innerHeight`：bundle 是 `new Function('window', ...)`
 * 求值的，`window` 在这个函数里是**形参** —— 它会遮蔽 `globalThis.window`，所以
 * 光设全局没用，面板定位会拿到 `undefined` 并算出 NaN。给上尺寸才和真实浏览器一致。
 * @returns {any} 注册记录。
 */
function loadBundle() {
  const captured = []
  const sandbox = {
    __ModuleLoader__: { load: (record) => captured.push(record) },
    innerWidth: 1600,
    innerHeight: 900,
  }
  // eslint-disable-next-line no-new-func
  new Function('window', bundle)(sandbox)
  assert.equal(captured.length, 1, '一个 bundle 应当只注册一个模块')
  return captured[0]
}

/**
 * 用假的 `require` 执行 factory，取回导出。
 * 只替身 react 的入口：真实运行时里它们由宿主提供。
 * @param {{states?: any[], anchorRect?: object}} [options] `useState` 依次返回的值
 *   （默认永远 null）；`anchorRect` 给第一个 ref 一个能返回布局盒的替身。
 * @returns {any} 导出对象。
 */
function materialize(options = {}) {
  const record = loadBundle()
  const states = options.states ?? []
  let call = 0
  let refCall = 0
  const reactStub = {
    useState: (initial) => {
      const value = call < states.length ? states[call] : initial ?? null
      call += 1
      return [value, () => {}]
    },
    useEffect: () => {},
    useRef: () => {
      refCall += 1
      // 第一个 ref 是锚点；有 anchorRect 时让它像真布局过一样能返回盒子。
      if (refCall === 1 && options.anchorRect !== undefined) {
        return { current: { getBoundingClientRect: () => options.anchorRect } }
      }
      return { current: null }
    },
  }
  const jsxStub = {
    Fragment: Symbol.for('react.fragment'),
    jsx: (type, props) => ({ type, props }),
    jsxs: (type, props) => ({ type, props }),
  }
  const require = (id) => {
    if (id === 'react') return reactStub
    if (id === 'react/jsx-runtime') return jsxStub
    // 面板要 portal 到 document.body，所以 react-dom 是硬依赖；给它一个能记账的替身，
    // 让测试能断言「面板确实被搬出祖先子树」而不是留在原地。
    if (id === 'react-dom') return { createPortal: (node, container) => ({ type: 'portal', node, container }) }
    throw new Error(`bundle 不应该 require(${id})`)
  }
  return record.factory(require)
}

/** 一份够用的读数快照，给需要真正渲染组件体的测试用。 */
const SAMPLE_STATS = {
  guard: {
    grade: 'normal',
    summary: 'ok',
    totalMb: 32381,
    availPhysMb: 5207,
    availPhysMbRaw: 6231,
    availCommitMb: 12000,
    availCommitMbRaw: 12633,
    reserveMb: 1024,
    reserveConfiguredMb: 1024,
    reserveCeilingMb: 6231,
    baseReserveMb: 1024,
    heavyDenyBelowMb: 1800,
    deniedCalls: 4,
    delayedCalls: 13,
    capabilities: { win32: true },
  },
  tree: { processCount: 12, commitMb: 1433, cpuPercent: 7, treePercent: 1, top: [] },
  heap: { heapUsedMb: 288, heapLimitMb: 4200 },
  cpuPercent: 12,
}

test('bundle 的 id 与包名一致（serve 层按它拼 /plugins/<id>/client.js）', () => {
  assert.equal(loadBundle().id, 'dsh-rampart')
})

test('factory 是函数，且只在 factory 里碰 react（顶层不许有副作用）', () => {
  assert.equal(typeof loadBundle().factory, 'function')
  const head = bundle.slice(0, bundle.indexOf('factory:'))
  assert.ok(!head.includes('require('), '顶层不允许 require；否则 loadCache 之前的执行就炸')
})

test('导出 apply 与 inject', () => {
  const exported = materialize()
  assert.equal(typeof exported.apply, 'function')
  assert.ok(Array.isArray(exported.inject))
  assert.deepEqual(exported.inject, ['slots', 'locale'], 'inject 声明变化会直接影响运行时是否加载')
})

test('注册进 conversation.composer.dock，且 id 不与内置的 activity / usage 冲撞', () => {
  const exported = materialize()
  const registrations = []
  const ctx = {
    effect: (factory) => {
      const disposer = factory()
      assert.equal(typeof disposer, 'function', 'effect 回调必须返回 disposer')
      return disposer
    },
    locale: { register: (ns, dicts) => {
      assert.equal(ns, 'guard')
      assert.ok(dicts.zh['guard.title'], '中文词典必须含标题')
      assert.ok(dicts.en['guard.title'], '英文词典必须含标题')
      return () => {}
    } },
    slots: {
      inject: (name, factory) => {
        factory()
        return () => {}
      },
      register: (options, component) => {
        registrations.push({ options, component })
        return () => {}
      },
    },
  }
  exported.apply(ctx, { statusPillIntervalMs: 3000 })
  assert.equal(registrations.length, 1, '应当只注册一个条目')
  const [{ options, component }] = registrations
  assert.equal(options.name, 'conversation.composer.dock')
  assert.equal(options.id, 'rampart')
  assert.ok(options.order >= 2, '必须排在 activity(0) / usage(1) 之后')
  assert.equal(options.locale, 'guard')
  assert.equal(typeof component, 'function')
  assert.equal(typeof options.inject, 'function', '需要 inject 把轮询间隔传进组件')
  assert.deepEqual(options.inject(), { intervalMs: 3000 })
})

test('读数是同源相对路径，不是宿主绝对地址', () => {
  const exported = materialize()
  // apiBase 在非 DOM 环境下返回空串，路由拼出来必须仍是相对路径
  const source = readFileSync(new URL('../client/source.js', import.meta.url), 'utf8')
  assert.ok(source.includes("new URL('rampart/api/stats', apiBase())"), '必须用相对路径拼路由')
  assert.ok(source.includes("new URL('rampart/api/gc', apiBase())"), 'GC 路由同样必须是相对路径')
  assert.ok(source.includes("new URL('rampart/api/reserve', apiBase())"), '预占路由同样必须是相对路径')
  assert.ok(!/https?:\/\/127\.0\.0\.1/.test(source), '不允许硬编码宿主地址（会跨源被拦）')

  // 注释里提到 streamBaseUrl 是在解释「为什么不用它」，所以只查代码行
  const codeLines = source
    .split('\n')
    .filter((line) => !line.trim().startsWith('*') && !line.trim().startsWith('//'))
  assert.ok(
    codeLines.every((line) => !line.includes('streamBaseUrl')),
    '代码里不能用 streamBaseUrl 发 HTTP 请求（跨源）',
  )

  assert.equal(typeof exported.formatMb, 'function')
  assert.equal(exported.formatMb(1024), '1.0 GB')
  assert.equal(exported.formatMb(860), '860 MB')
  assert.equal(exported.formatMb(0), '—')
})

test('面板的用量条是「一根条多段占比」，且行标记不用 dl/dt/dd', () => {
  const exported = materialize()
  assert.ok(exported.CSS.includes('.RGpill_bar{'), '必须有占比条轨道样式')
  assert.ok(exported.CSS.includes('.RGpill_seg'), '必须有分段填充样式')
  assert.ok(exported.CSS.includes('.RGpill_tintDsh'), 'DSH 那一段必须有独立色（蓝）')
  assert.ok(exported.CSS.includes('.RGpill_tintUsed'), '「其他已用」必须有灰段')
  assert.ok(exported.CSS.includes('backdrop-filter:var(--dsw-menu-backdrop-filter)'), '面板必须有毛玻璃底衬，否则半透明底会透出正文')

  const source = readFileSync(new URL('../client/source.js', import.meta.url), 'utf8')
  // 无障碍：进度条要有 role 与 aria-valuenow，否则读屏软件只能念一个空 div
  assert.ok(source.includes("role: 'progressbar'"), '用量条必须是 progressbar 角色')
  assert.ok(source.includes("'aria-valuenow'"), '用量条必须报 aria-valuenow')

  // 回归：dl 里混装 div 是非法结构，会让行距忽大忽小
  assert.ok(!source.includes("jsxs('dl'"), '不要用 dl 装 div')
  assert.ok(!source.includes("jsx('dt'"), '不要用 dt')
  assert.ok(!source.includes("jsx('dd'"), '不要用 dd')

  // 三条条的分母必须显式给出：只画进度条不写总量等于没说
  assert.ok(source.includes('guard.meterMemory'), '必须有整机物理内存这条')
  assert.ok(source.includes('guard.meterCpu'), '必须有整机 CPU 这条')
  assert.ok(source.includes('guard.meterHeap'), '必须有「JS 堆 / 堆上限」这条')
})

test('DSH 占用与整机用量画进同一根条，且 DSH 段不与「已用」重复计', () => {
  const exported = materialize()

  // 百分比不能夹成整数：0.4% 的 DSH 占用会被丢成 0 段
  assert.equal(exported.shareOf(140, 32000), 0.4)
  assert.equal(exported.shareOf(32000, 32000), 100)
  assert.equal(exported.shareOf(1, 0), 0, '总量为 0 时不能除零')

  const source = readFileSync(new URL('../client/source.js', import.meta.url), 'utf8')
  // 内存：DSH 先夹进「整机已用」，再算「其他已用」，避免同一段被算两次
  assert.ok(source.includes('Math.min(dshMb ?? 0, usedPhysMb)'), 'DSH 占用必须先夹进整机已用')
  assert.ok(source.includes('usedPhysMb - dshPhysMb'), '「其他已用」必须是已用减 DSH')
  // CPU：同理，DSH 忙不能超过整机忙
  assert.ok(source.includes('Math.min(busyPercent, tree?.treePercent ?? 0)'), 'DSH CPU 必须先夹进整机忙')
})

test('预占段从空闲里切出来，不混进「已用」（预占一个字节都没占用）', () => {
  const exported = materialize()
  assert.ok(exported.CSS.includes('.RGpill_tintReserve'), '预占段必须有独立色')

  const source = readFileSync(new URL('../client/source.js', import.meta.url), 'utf8')
  // 画「已用」必须用**原始**可用量：拿扣过预占的数去算已用，会把预占谎报成占用内存
  assert.ok(source.includes('guard.availPhysMbRaw ?? guard.availPhysMb'), '已用/空闲必须按原始读数算')
  assert.ok(source.includes('Math.min(guard.reserveMb ?? 0, freePhysMb)'), '预占段不能超出空闲段')
  assert.ok(source.includes('freePhysMb - reserveMb'), '空闲段要减掉预占，否则总量会超出 100%')
  // 面板要同时给出「重活可用」与「原始可用」，否则用户对不上任务管理器
  assert.ok(source.includes("'guard.heavyFree'"), '必须有一行说明重活可用额度')
  assert.ok(source.includes("'guard.heavyFreeValue'"), '重活可用额度要与原始值并列显示')
  // 「整机可用提交内存」那一行同理：显示扣过预占的数会跟任务管理器对不上
  assert.ok(source.includes('guard.availCommitMbRaw ?? guard.availCommitMb'), '可用提交也按原始读数显示')
})

test('面板永远向上展开（与 DSH 上下文面板一致），空间不够只压高度不换方向', () => {
  const exported = materialize()
  assert.equal(typeof exported.panelPlacement, 'function', '定位必须是可单测的纯函数')

  // 锚点上方只剩 180px（不够放整块面板）→ 仍然向上，只是把高度压到 180
  const cramped = exported.panelPlacement({ top: 200, bottom: 240, left: 100 }, 1200, 800)
  assert.equal(cramped.top, undefined, '任何情况下都不从锚点下沿展开：那会盖住输入框')
  assert.equal(cramped.bottom, 800 - 200 + 8, '底边必须贴着锚点上沿 + 8px')
  assert.equal(cramped.maxHeight, 180, '高度 = 上方剩余空间（200 − 8 − 12）')

  // 窗口很高、上方充足：同样向上，高度给满剩余空间
  const roomy = exported.panelPlacement({ top: 700, bottom: 740, left: 100 }, 1200, 1200)
  assert.equal(roomy.top, undefined, '永远不向下')
  assert.equal(roomy.bottom, 1200 - 700 + 8)
  assert.equal(roomy.maxHeight, 680)

  // 左右夹在视口内：靠近右边缘时不能溢出
  const rightEdge = exported.panelPlacement({ top: 300, bottom: 340, left: 1180 }, 1200, 900)
  assert.ok(rightEdge.left + 320 <= 1200 - 12 + 0.001, '面板右边缘必须留出 12px')

  // 面板必须有独立的滚动区，否则压了高度也只能溢出
  assert.ok(exported.CSS.includes('overflow-y:auto'), '面板内容超出 maxHeight 时必须内部滚动')
  assert.ok(exported.CSS.includes('max-height:calc(100vh - 24px)'), 'CSS 侧也要兜一个视口上限')

  // 极端：窗口被压得极扁，上方几乎没空间。不能算出 max-height:0（那等于不可见）。
  const squashed = exported.panelPlacement({ top: 90, bottom: 110, left: 50 }, 800, 120)
  assert.ok(squashed.maxHeight >= 120, `上方再窄也必须给可见高度，实际 ${squashed.maxHeight}`)
})

test('面板 portal 到 document.body：留在原位就会被侧边栏的层叠上下文压住', () => {
  const exported = materialize()
  // z-index 只在**自己所在的**层叠上下文里排序。锚点祖先里至少有两处建了层叠上下文：
  // composerSeat（z-index:9 + will-change:transform）和 better-sidebar 的
  // [data-dsh-panel-host]（z-index:25; position:fixed）。所以无论给面板多高的 z-index，
  // 只要它还在那棵子树里，就永远比不过 25。DSH 上下文面板就是靠 portal 出去的。
  const source = readFileSync(new URL('../client/source.js', import.meta.url), 'utf8')
  assert.ok(source.includes("from 'react-dom'"), '必须从 react-dom 取 createPortal')
  assert.ok(
    source.includes('createPortal(panel, document.body)'),
    '面板必须挂到 document.body，否则受锚点祖先的层叠上下文约束',
  )
  // 面板不能再嵌在读数条那个 span 的 children 里 —— 嵌着就等于没搬出去。
  assert.ok(
    !/className: 'RGpill_anchor'[\s\S]{0,400}RGpill_panel/.test(source),
    '面板不能留在 RGpill_anchor 的子树里',
  )
  // 上下文面板写的是 z-index:1100，我们高一层；两者都在 body 下，这个比较才有意义。
  assert.ok(exported.CSS.includes('z-index:1101'), '面板 z-index 必须高于上下文面板的 1100')
})

test('根节点是 Fragment：flex item 仍是那个 span，portal 不占用 dock 的位子', () => {
  const fakeBody = { tag: 'body' }
  const original = { document: globalThis.document, window: globalThis.window }
  globalThis.document = { body: fakeBody }
  globalThis.window = { innerWidth: 1600, innerHeight: 900 }
  try {
    // useState 依次是：stats → open → 其余（默认值）。第一个必须给快照，否则组件直接
    // `return null`，测不到面板。锚点给一个真实布局盒，定位才有意义。
    const exported = materialize({
      states: [SAMPLE_STATS, true],
      anchorRect: { top: 800, bottom: 836, left: 500, right: 900 },
    })
    const tree = exported.StatusPill({ intervalMs: 2000, t: (key) => key })
    // 根必须是 Fragment（不是 div）：slot 外壳是 display:contents，根节点直接成为 dock 的
    // flex item，靠 CSS `order:1` 越过上下文环。换成 div 会多一层、order 也跟着变。
    assert.equal(tree.type, Symbol.for('react.fragment'), '根节点必须是 Fragment')
    const [anchor, portal] = tree.props.children
    assert.equal(anchor.type, 'span')
    assert.equal(anchor.props.className, 'RGpill_anchor', '锚点仍是唯一的 flex item')
    assert.equal(portal.type, 'portal', '第二个孩子必须是 portal')
    assert.equal(portal.container, fakeBody, 'portal 目标必须是 document.body')
    assert.equal(portal.node.props.className, 'RGpill_panel', 'portal 里装的是面板本身')
    // 面板定位锚 bottom（向上展开），不出现 top ——这是「盖住输入框」那次的回归点。
    const style = portal.node.props.style
    assert.equal(style.top, undefined, '面板不能从上方定位（那会变成向下展开）')
    assert.ok(typeof style.bottom === 'number' && style.bottom > 0, '面板必须锚 bottom 向上展开')
  } finally {
    globalThis.document = original.document
    globalThis.window = original.window
  }
})

test('预占上限的文案与代码一致：上限是「此刻可用物理内存」，不是「空闲 − critical」', () => {
  const exported = materialize()
  const zhCap = exported.zh['guard.reserveCeiling']
  const enCap = exported.en['guard.reserveCeiling']
  // 代码里 reserveCeilingMb() 只夹当前空闲（再受 8192 固定天花板），从来没有减过 critical。
  // 文案写成减法时，用户会以为 4.1 GB 空闲只能填 2.3 GB，而实际能填 4.1 GB。
  assert.ok(!/critical/.test(zhCap), `中文上限文案不能提 critical 减法：${zhCap}`)
  assert.ok(!/critical/.test(enCap), `英文上限文案不能提 critical 减法：${enCap}`)
  assert.ok(zhCap.includes('{mb}'), '必须留占位符，否则面板上显示不出具体数')
  assert.ok(enCap.includes('{mb}'), '英文同样要留占位符')
})

// 面板必须把「重活会在空闲 ≤ X 时被停」这个数说出来。0.3.0 的 bug 正是这个数
// 被当成「预占值」悄悄变成了 critical + 预占，用户可以填一个自己都不知道后果的值。
test('预占面板说明里的拦截线来自宿主（heavyDenyBelowMb），不是自己算的', () => {
  const source = readFileSync(new URL('../client/source.js', import.meta.url), 'utf8')
  assert.ok(source.includes('guard.heavyDenyBelowMb ?? 0'), '拦截线必须取宿主给的数')
  assert.ok(source.includes("'guard.reserveDenyBelow'"), '必须有一行说明「空闲 ≤ X 时停重活」')
  // 基线字段名要与宿主返回的一致，否则「重置」提示会永远显示 0
  assert.ok(source.includes('guard.baseReserveMb ?? 0'), 'baseReserveMb 必须与宿主 stats 字段对齐')
})

test('读数条挪到上下文占用环右边（靠 CSS order，不是 slot order）', () => {
  const exported = materialize()
  assert.ok(exported.CSS.includes('.RGpill_anchor{order:1'), '上下文环是 InputBar 硬编码在 dock 末尾的，只能用 CSS order 越过它')
  assert.ok(exported.CSS.includes('display:inline-flex'), '根节点必须是 flex item，否则 order 不生效')
})

/**
 * 在一个干净的全局环境里跑一段异步代码。
 *
 * `fetchStats` 依赖全局 `fetch` 与全局 `document`（用来拼同源地址）。默认环境里
 * `document` 不存在，`new URL(相对路径, '')` 会直接抛错 → 被 catch 成 null，
 * 于是「超时」这条测试会**假通过**。所以必须先把 document 装上。
 * @param {(helpers: object) => Promise<void>} body 测试体。
 * @returns {Promise<void>}
 */
async function withGlobals(body) {
  const original = { fetch: globalThis.fetch, document: globalThis.document }
  const calls = []
  globalThis.document = { baseURI: 'http://127.0.0.1:1/' }
  try {
    await body({
      calls,
      /** 装一个假的 fetch。 */
      setFetch: (impl) => {
        globalThis.fetch = async (url, init) => {
          calls.push({ url: String(url), init })
          return impl(url, init)
        }
      },
    })
  } finally {
    globalThis.fetch = original.fetch
    if (original.document === undefined) delete globalThis.document
    else globalThis.document = original.document
  }
}

test('请求有硬超时：宿主不响应时读数链不会永久停在半路', async () => {
  const exported = materialize()
  await withGlobals(async ({ setFetch }) => {
    setFetch(() => new Promise(() => {})) // 永不 resolve，模拟宿主 / 代理吞掉连接
    const started = Date.now()
    const result = await exported.fetchStats(undefined, 40)
    const elapsed = Date.now() - started
    assert.equal(result, null, '超时后必须返回 null（保持上一份读数），不能挂住')
    assert.ok(elapsed < 2000, `必须在超时后很快返回，实际 ${elapsed}ms`)
  })
})

test('超时之外，正常响应仍然照常解析（证明上一条不是空过）', async () => {
  const exported = materialize()
  await withGlobals(async ({ setFetch, calls }) => {
    setFetch(() => ({ ok: true, json: async () => ({ ok: true, guard: { grade: 'warn' } }) }))
    const result = await exported.fetchStats(undefined, 40)
    assert.deepEqual(result, { ok: true, guard: { grade: 'warn' } })
    assert.equal(calls.length, 1)
    assert.ok(calls[0].url.endsWith('/rampart/api/stats'), `请求地址不对：${calls[0].url}`)
    assert.ok(calls[0].init.signal instanceof AbortSignal, '必须带可取消信号')
  })
})

test('组件卸载时立刻取消在途请求，不等超时', async () => {
  const exported = materialize()
  await withGlobals(async ({ setFetch }) => {
    let observed = null
    setFetch((_url, init) => {
      observed = init.signal
      return new Promise(() => {})
    })
    const controller = new AbortController()
    const pending = exported.fetchStats(controller.signal, 60_000)
    // 让 fetch 先启动，再模拟卸载
    await new Promise((resolve) => setTimeout(resolve, 10))
    controller.abort()
    const started = Date.now()
    assert.equal(await pending, null)
    assert.ok(Date.now() - started < 500, '卸载后必须立刻返回，而不是等 60 秒超时')
    assert.equal(observed?.aborted, true, '在途请求应当被 abort')
  })
})

test('「释放内存」也受超时保护，卡住时按钮不会永远停在处理中', async () => {
  const exported = materialize()
  await withGlobals(async ({ setFetch }) => {
    setFetch(() => new Promise(() => {}))
    const result = await exported.requestGc(40)
    assert.equal(result.ok, false, '超时必须回一个失败对象，好让界面收尾')
    assert.match(result.error, /abort|timeout/i)
  })
})

test('ensureStyles 在 HMR 后会用新内容替换旧样式标签，而不是「有就跳过」', () => {
  const exported = materialize()
  const tags = []
  const original = { document: globalThis.document }
  globalThis.document = {
    querySelector: () => tags[0] ?? null,
    createElement: () => ({ dataset: {}, textContent: '' }),
    head: { appendChild: (tag) => tags.push(tag) },
  }
  try {
    exported.ensureStyles()
    assert.equal(tags.length, 1, '第一次应当插入一份')
    const first = tags[0].textContent
    // 模拟 HMR：标签还在，但内容已经过期
    tags[0].textContent = 'stale'
    exported.ensureStyles()
    assert.equal(tags.length, 1, '不应重复插入标签')
    assert.equal(tags[0].textContent, first, '过期内容必须被就地换回新 CSS')
  } finally {
    if (original.document === undefined) delete globalThis.document
    else globalThis.document = original.document
  }
})

test('预占调节走 POST /reserve，重置走 DELETE，且都受超时保护', async () => {
  const exported = materialize()
  assert.equal(typeof exported.requestReserve, 'function')
  await withGlobals(async ({ setFetch, calls }) => {
    setFetch(() => ({ ok: true, json: async () => ({ ok: true, reserveMb: 1536 }) }))
    const saved = await exported.requestReserve(2048, 40)
    // 客户端把「填的值」带回来：面板要据此判断是否被上限夹过。
    assert.deepEqual(saved, { ok: true, reserveMb: 1536, requestedMb: 2048 })
    assert.equal(calls[0].init.method, 'POST')
    assert.deepEqual(JSON.parse(calls[0].init.body), { reserveMemoryMb: 2048 })
    assert.ok(calls[0].url.endsWith('/rampart/api/reserve'))

    await exported.requestReserve(undefined, 40)
    assert.equal(calls[1].init.method, 'DELETE', '重置是 DELETE，不是 POST 0')
    assert.equal(calls[1].init.body, undefined)
  })
})

test('预占保存失败时返回失败对象（带状态码，界面才能说清是哪一层拦的）', async () => {
  const exported = materialize()
  await withGlobals(async ({ setFetch }) => {
    setFetch(() => ({ ok: false, status: 405, json: async () => ({ ok: false, error: 'method-not-allowed' }) }))
    const denied = await exported.requestReserve(1024, 40)
    assert.equal(denied.ok, false)
    assert.equal(denied.error, 'method-not-allowed')
    assert.equal(denied.status, 405, '必须带状态码：面板要据此区分围栏 403 / 路由缺失 404 / 能力缺失 501')

    setFetch(() => new Promise(() => {}))
    const timedOut = await exported.requestReserve(1024, 40)
    assert.equal(timedOut.ok, false, '超时也必须是失败对象，否则按钮永远停在「保存中」')
    assert.match(timedOut.error, /abort|timeout/i)
  })
})

test('失败文案不把底层措辞直接贴出来（「not found」会被误读成插件坏了）', async () => {
  const exported = materialize()
  // 桌面 shell 的 fallback 对未认领路径回的就是 "not found"；面板上照抄这句
  // 会让用户以为插件坏了，真相是宿主没重载新代码。
  assert.equal(typeof exported.describeFailure, 'function')
  const notFound = exported.describeFailure({ ok: false, status: 404, error: 'not found' })
  assert.ok(!/^not found$/.test(notFound), '不能原样回显')
  assert.match(notFound, /宿主|旧代码|重载/)
  assert.match(exported.describeFailure({ ok: false, status: 403, error: 'forbidden' }), /围栏/)
  assert.match(exported.describeFailure({ ok: false, status: 501 }), /版本不支持/)
  assert.equal(exported.describeFailure({ ok: false }), '未知错误')
})

// ---------------------------------------------------------------------------
// 0.4.0 预算面板：这三段文案回答的是「DSH 会不会把自己压死」，
// 而 0.3.x 的面板只能回答「水位线画在哪」。写错的表现不是崩溃，是误导。
// ---------------------------------------------------------------------------

test('面板必须给出「预算用了几成」与「还能并几条重活」', () => {
  const source = readFileSync(new URL('../client/source.js', import.meta.url), 'utf8')
  assert.ok(source.includes('guard.budget'), '必须有 DSH 预算这一行')
  assert.ok(source.includes('guard.concurrency'), '必须有重活并发这一行')
  assert.ok(source.includes('guard.cpuValue'), '必须有 CPU 分级这一行（整机与 DSH 两个口径）')
  assert.ok(source.includes('guard.budgetDerived'), '「按系统余量推导」与「用户设了上限」必须分开说')
  assert.ok(source.includes('guard.budgetCapped'), '被系统余量夹住时必须解释，否则用户以为配置没生效')
  assert.ok(source.includes('guard.budgetOver'), '已超预算必须显眼报出来')
})

test('预算行必须标出「只算不拦」：observe / off 下数字是真的，拦截是不存在的', () => {
  const source = readFileSync(new URL('../client/source.js', import.meta.url), 'utf8')
  // 没有这一句时最坏的情况是这样：用户把模式设成 observe，看到「已超 2048 MB」，
  // 以为护栏坏了或者机器要炸，然后去关插件 —— 而实际上那一刻什么都没拦。
  // 数字和「会不会拦」是两件事，必须分开说。
  assert.ok(source.includes('guard.budgetObserve'), 'observe 模式要有「只算不拦」的标注')
  assert.ok(source.includes('guard.budgetOff'), 'off 模式要说清预算没参与判定')
  assert.ok(
    source.includes("guard?.budgetMode === 'observe'"),
    '模式判定要读 guard.budgetMode（宿主的真实配置），不能在客户端猜',
  )
})

test('预算值不自带 MB 单位：formatMb 已经带单位了，模板里再写一个是「6.0 GB MB」', () => {
  const source = readFileSync(new URL('../client/source.js', import.meta.url), 'utf8')
  // `formatMb` 对 <1024 返回 `860 MB`、对 ≥1024 返回 `3.6 GB`。
  // 所以模板里只能有 `{size}`，不能再拼 `MB` —— 这条是真看截图发现的：
  // 面板当时显示「2.4 GB / 6.0 GB MB（41%）」。
  const zh = /'guard\.budgetValue': '([^']*)'/.exec(source)
  assert.ok(zh !== null, '中文模板必须存在')
  assert.ok(zh[1].includes('{size}'), '要用 {size} 占位符承接 formatMb 的输出')
  // `used` / `cap` / `size` 全都是 `formatMb` 的输出，本身已带单位，
  // 所以整条模板里不该出现任何裸 `MB`。
  assert.equal(zh[1].includes('MB'), false, `模板里不该再写 MB（现在：${zh[1]}）`)
})

test('预算行的备注另占一行（塞进值里会把左边的标签挤成两行）', () => {
  const source = readFileSync(new URL('../client/source.js', import.meta.url), 'utf8')
  // 截图里「DSH 预算」被挤成两行、备注在右边折成一小坨，就是因为它跟值同处一个
  // flex 行。备注是解释性文本，本来就该独占一行。
  assert.ok(source.includes('RGpill_stack'), '要有能堆叠「一行值 + 一行备注」的容器')
  assert.ok(source.includes("className: 'RGpill_stack'"), '预算行要用这个容器')
  assert.ok(source.includes('.RGpill_stack{display:block}'), '它是块级容器，不是 flex 行')
})

test('并发额度的三个状态必须分开说：不限制 / 0 / n', () => {
  const source = readFileSync(new URL('../client/source.js', import.meta.url), 'utf8')
  // `null` = 没开并发闸（用户可以并行跑）；0 = 此刻一条不放。混成一句「并发 0」，
  // 用户会以为护栏坏了。这条断言守的就是这个区分。
  assert.ok(source.includes('guard.concurrencyOff'), 'null 必须有「不限制」的说法')
  assert.ok(source.includes('guard.concurrencyZero'), '0 必须说清「此刻不放行，等余量回升」')
  // 判据是 `typeof effective !== 'number'`：它同时排掉 `null`/`undefined`/其它非数字，
  // 比 `effective === null || effective === undefined` 更严 —— 关键是**不能靠 falsy 合并**
  // （`!effective` 会把 0 也吞掉，那正是「并发 0」被说成「不限制」的来源）。
  assert.ok(
    source.includes("typeof effective !== 'number'"),
    'null 与 0 必须在代码里就被分开判断，不能靠 falsy 合并',
  )
  assert.ok(
    !/if \(!effective\)/.test(source) && !/effective \|\|/.test(source),
    '不许出现 `!effective` / `effective ||` 这类把 0 当空的写法',
  )
  // `null` 分支里不能再写「上限 0」—— 并发闸退出时 max 这个数没有意义。
  assert.ok(source.includes('guard.concurrencyOffNote'), '不介入时要有专门的说明，不能复用带上限那句')
})

test('并发行必须说出「谁先到底」：否则用户会去拧一个没生效的旋钮', () => {
  const source = readFileSync(new URL('../client/source.js', import.meta.url), 'utf8')
  // 面板原先只写 `1 条（上限 3）`，用户的第一反应是「上限没生效」，
  // 于是去改 maxConcurrency —— 而真实原因几乎总是内存或 CPU 先到底。
  assert.ok(source.includes('function concurrencyRow'), '并发行要单独一个函数')
  assert.ok(source.includes('guard.concurrencyCpuBound'), 'CPU 侧到底要明说')
  assert.ok(source.includes('guard.concurrencyMemoryBound'), '内存侧到底要明说')
  assert.ok(
    source.includes('effective < max'),
    '只有在真的被卡住时才提示「谁先到底」（effective ≥ max 说明还有余量）',
  )
  assert.ok(
    source.includes('maxConcurrency'),
    '备注里要写出可调的那个字段名，用户才知道改哪儿',
  )
})

test('逃逸与自检状态必须画在面板上（否则用户以为护栏在拦，实际早放手了）', () => {
  const source = readFileSync(new URL('../client/source.js', import.meta.url), 'utf8')
  assert.ok(source.includes('guard.safeModeValue'), '安全模式要有文案')
  assert.ok(source.includes('guard.selfCheckValue'), '矛盾自检要有文案')
  assert.ok(source.includes('escapes?.safeMode === true'), '安全模式为 true 时才显示这一行')
  assert.ok(source.includes('escapes?.selfCheckOpen === true'), '自检打开时才显示这一行')
})

test('硬顶的四种状态必须分开说：没配 / 未生效 / 心跳过期 / 生效中', () => {
  const source = readFileSync(new URL('../client/source.js', import.meta.url), 'utf8')
  // 硬顶是本插件唯一「显示绿色但其实已经没了」也不会有人发现的东西：
  // 守夜进程被误杀后状态文件还在，里面写着上限。四态混成一句就是误导。
  assert.ok(source.includes('guard.hardcapActive'), '生效中要报上限与覆盖率')
  assert.ok(source.includes('guard.hardcapInactive'), '配了但没跑起来必须明说「未生效」')
  assert.ok(source.includes('guard.hardcapStale'), '心跳过期必须说「守夜进程可能已退出」')
  assert.ok(
    source.includes("hardcap.stale === true"),
    '过期判定要在代码里显式分支，不能与 active 合并成 falsy',
  )
  assert.ok(
    source.includes('RGpill_alarm'),
    '未生效/过期时必须换颜色示警 —— 与「生效中」同一个颜色等于没告警',
  )
  // 覆盖率必须报分子分母：「已覆盖」这种说法在新进程还没轮到重扫时会撒谎。
  assert.ok(source.includes('{covered}/{total}'), '覆盖率必须报分数，不能只说「已覆盖」')
})
