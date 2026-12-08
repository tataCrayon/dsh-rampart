/**
 * 在**真 DSH web 实例**里给读数条与面板截图，产出 `docs/screenshots/` 里那几张图。
 *
 * ## 为什么要起一个真实例，而不是画一张
 *
 * `preview-hero.mjs` 是手写 DOM + 从源码抽 CSS，只能验「像不像」。它验不出：
 *   - 真实读数文案（`CPU 12% · DSH 1.2 GB` 里的数字是编的）
 *   - 面板在真宿主里的真实分段比例
 *   - 槽位有没有真的插进 `conversation.composer.dock`、CSS 有没有被宿主覆盖
 *
 * ## 为什么不用隔离 DSH_HOME（这条踩了很久）
 *
 * 隔离 home 里没有 `sessions/`，页面停在工作区列表的空会话态，此时
 * `[data-composer-dock]` 是个**空的 `<div>`** —— 连 DSH 内置的 `tok/s` 都不渲染，
 * 我们的读数条自然也没有。表现和「插件坏了」一模一样，但其实是环境问题：
 *
 *     <div class="uV2eYG_dock" data-composer-dock="true"></div>
 *
 * 所以改成在**真 DSH_HOME** 里新开一个一次性 profile `shot`：
 *   - `sessions/`、`.credentials.yaml` 在 home 根下，天然共享
 *   - 只新增 `profiles/shot`，不碰 desktop / web 两个在用的 profile
 *   - 结论：**必须打开一个已有会话**，composer 才会进入会话态并渲染 dock
 *
 * ## 进入会话的三步（三个都踩过）
 *
 *   1. 关掉「预览版说明」遮罩（按钮文案「继续」），否则整页不可交互
 *   2. 点侧边栏的工作区行（`[role="treeitem"][data-row-key]`），会话列表才会展开
 *   3. 点展开出来的会话行，`location` 变成会话页，dock 才有内容
 *
 * ## 出图
 *
 * `Page.captureScreenshot` 的 `clip` 由元素 boundingRect 算出（不是截整个 viewport）：
 * 面板是 `createPortal` 到 `document.body` 的，截全会带满屏无关内容，
 * 截元素又只有面板本身、看不出它从哪弹出来。取「dock + 面板」的并集最合适。
 */

import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, openSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { join, resolve } from 'node:path'

const root = resolve(import.meta.dirname, '..')
const dshHome = process.env.DSH_HOME ?? join(process.env.USERPROFILE, '.dsh')
const profileDir = join(dshHome, 'profiles', 'shot')
const pluginLink = join(profileDir, 'node_modules', 'dsh-rampart')
const outDir = join(root, 'docs', 'screenshots')
const logPath = join(root, '.verify', 'shot-web.log')
const debugPort = 9350

mkdirSync(outDir, { recursive: true })
mkdirSync(join(root, '.verify'), { recursive: true })

/**
 * 让 OS 分配一个空闲端口。
 * @returns {Promise<number>} 端口号。
 */
function freePort() {
  return new Promise((resolvePort, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => resolvePort(port))
    })
  })
}

/**
 * 轮询直到条件成立或超时。
 * @param {() => Promise<boolean>} probe 探测函数。
 * @param {number} timeoutMs 超时毫秒。
 * @returns {Promise<boolean>} 是否成立。
 */
async function until(probe, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await probe()) return true
    await new Promise((r) => setTimeout(r, 400))
  }
  return false
}

// ── 1) 造一次性 profile：继承 web 的 patch，再插入本插件 ──────────────────
//
// 不继承会没有 provider，输入框停在「请选择模型」，dock 依旧不渲染。
rmSync(profileDir, { recursive: true, force: true })
mkdirSync(join(profileDir, 'node_modules'), { recursive: true })
writeFileSync(
  join(profileDir, 'package.json'),
  `${JSON.stringify({
    name: 'dsh-profile-shot',
    private: true,
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'] } },
  }, null, 2)}\n`,
  'utf8',
)

const webPatch = join(dshHome, 'profiles', 'web', 'cordis.patch.yml')
const inherited = existsSync(webPatch) ? readFileSync(webPatch, 'utf8') : ''
writeFileSync(
  join(profileDir, 'cordis.patch.yml'),
  `${inherited}
# ── 以下是截图脚本追加的：把护栏插件插进这个一次性 profile ──
- insert:
    - id: rampart
      name: 'dsh-rampart'
      config:
        showStatusPill: true
        statusPillIntervalMs: 2000
        sampleIntervalMs: 5000
`,
  'utf8',
)
// Windows 上 junction 不需要管理员权限；比 `mklink /J` 走 cmd 少一层引号转义。
symlinkSync(root, pluginLink, 'junction')
console.log(`profile 就绪：${profileDir}（继承 web 的 ${inherited.split(/\r?\n/).length} 行配置）`)

// ── 2) 起服务（真 DSH_HOME，只换 profile）─────────────────────────────────
const port = await freePort()
rmSync(logPath, { force: true })
const logFd = openSync(logPath, 'w')
const server = spawn(
  process.env.ComSpec ?? 'cmd.exe',
  ['/d', '/s', '/c', `"dsh" --profile shot --no-open --port ${port}`],
  {
    cwd: root,
    env: { ...process.env, DSH_HOME: dshHome, DSH_PROFILE: 'shot' },
    stdio: ['ignore', logFd, logFd],
    windowsVerbatimArguments: true,
  },
)

/**
 * 读日志文件（可能还不存在）。
 * @returns {string} 日志内容。
 */
function readLog() {
  try {
    return readFileSync(logPath, 'utf8')
  } catch {
    return ''
  }
}

let chrome
try {
  const started = await until(() => Promise.resolve(/\?token=/.test(readLog())), 180_000)
  if (!started) throw new Error(`web 服务没起来：\n${readLog().slice(-3000)}`)

  const base = `http://127.0.0.1:${port}`
  const tokenUrl = readLog().match(/http:\/\/127\.0\.0\.1:\d+\/\?token=[A-Za-z0-9_-]+/)[0]
  const cookie = (await fetch(tokenUrl, { redirect: 'manual' })).headers
    .getSetCookie().map((c) => c.split(';')[0]).join('; ')

  const stats = await (await fetch(`${base}/rampart/api/stats`, { headers: { cookie } })).json()
  console.log(`宿主读数：等级 ${stats.guard?.grade} · 整机 ${stats.guard?.totalMb} MB · ` +
    `可用 ${stats.guard?.availPhysMb} MB · 整树 ${stats.tree?.processCount} 进程 ${stats.tree?.commitMb} MB`)

  // ── 3) Chrome + CDP ──────────────────────────────────────────────────
  const chromePath = [
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  ].find((p) => existsSync(p))
  if (chromePath === undefined) throw new Error('找不到 Chrome / Edge')

  const userDataDir = join(root, '.verify', 'chrome-shot')
  rmSync(userDataDir, { recursive: true, force: true })
  const chromeFd = openSync(join(root, '.verify', 'chrome-shot.log'), 'w')
  chrome = spawn(chromePath, [
    `--remote-debugging-port=${debugPort}`,
    `--user-data-dir=${userDataDir}`,
    '--headless=new',
    '--disable-gpu',
    '--hide-scrollbars',
    '--no-first-run',
    '--no-default-browser-check',
    '--window-size=1440,960',
    'about:blank',
  ], { stdio: ['ignore', chromeFd, chromeFd] })

  const ready = await until(async () => {
    try {
      const v = await (await fetch(`http://127.0.0.1:${debugPort}/json/version`)).json()
      return typeof v.webSocketDebuggerUrl === 'string'
    } catch {
      return false
    }
  }, 30_000)
  if (!ready) throw new Error('Chrome CDP 没起来')

  const target = await (await fetch(`http://127.0.0.1:${debugPort}/json/new?about:blank`, { method: 'PUT' })).json()
  const ws = new WebSocket(target.webSocketDebuggerUrl)
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j })

  let seq = 0
  const pending = new Map()
  const consoleLines = []
  ws.onmessage = (event) => {
    const msg = JSON.parse(event.data)
    const waiter = pending.get(msg.id)
    if (waiter !== undefined) {
      pending.delete(msg.id)
      if (msg.error !== undefined) waiter.reject(new Error(JSON.stringify(msg.error)))
      else waiter.resolve(msg.result)
      return
    }
    if (msg.method === 'Runtime.exceptionThrown') {
      consoleLines.push(`[exception] ${msg.params?.exceptionDetails?.exception?.description ?? ''}`.slice(0, 800))
    }
    if (msg.method === 'Runtime.consoleAPICalled') {
      const text = (msg.params?.args ?? []).map((a) => a.value ?? a.description ?? '').join(' ')
      if (/rampart|RGpill/i.test(text)) consoleLines.push(`[console] ${text}`.slice(0, 500))
    }
  }

  /**
   * 发一条 CDP 命令并等结果。
   * @param {string} method 方法名。
   * @param {object} [params] 参数。
   * @returns {Promise<any>} 结果。
   */
  const send = (method, params = {}) => new Promise((res, rej) => {
    const id = ++seq
    pending.set(id, { resolve: res, reject: rej })
    ws.send(JSON.stringify({ id, method, params }))
  })

  await send('Page.enable')
  await send('Runtime.enable')
  await send('Network.enable')
  await send('Network.setCookie', {
    name: cookie.split('=')[0],
    value: cookie.slice(cookie.indexOf('=') + 1).split(';')[0],
    domain: '127.0.0.1',
    path: '/',
  })
  await send('Emulation.setDeviceMetricsOverride', {
    width: 1440,
    height: 960,
    deviceScaleFactor: 2,
    mobile: false,
  })
  await send('Page.navigate', { url: `${base}/` })

  /**
   * 在页面里跑一段表达式，返回 JSON 值。
   * @param {string} expression 表达式。
   * @returns {Promise<any>} 值。
   */
  const evaluate = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
    if (r.exceptionDetails !== undefined) return `EXCEPTION: ${r.exceptionDetails.text}`
    return r.result?.value
  }

  // ── 4) 三步进入会话 ──────────────────────────────────────────────────
  const dismissed = await until(() => evaluate(`(() => {
    const b = [...document.querySelectorAll('button')].find((x) => x.textContent.trim() === '继续')
    if (!b) return false
    b.click()
    return true
  })()`), 40_000)
  console.log(dismissed ? '① 已关掉「预览版说明」遮罩' : '① 无遮罩')

  // 侧边栏的工作区行是 treeitem；点它才会展开会话列表。
  const workspace = await evaluate(`(() => {
    const row = [...document.querySelectorAll('[role="treeitem"][data-row-key]')]
      .find((n) => n.textContent.includes('dsh-resource-guard'))
    return row === undefined ? null : row.getAttribute('data-row-key')
  })()`)
  if (workspace === null) throw new Error('侧边栏里找不到 dsh-resource-guard 工作区行')

  await evaluate(`(() => {
    const row = [...document.querySelectorAll('[role="treeitem"][data-row-key]')]
      .find((n) => n.textContent.includes('dsh-resource-guard'))
    row.click()
  })()`)
  await new Promise((r) => setTimeout(r, 1500))
  console.log(`② 已展开工作区 ${workspace}`)

  // 展开后会出现会话行。点「DSH插件CPU内存限额方案」，它下面有 20 分钟的运行时长。
  const sessionClicked = await until(() => evaluate(`(() => {
    const rows = [...document.querySelectorAll('[role="treeitem"]')]
      .filter((n) => !n.textContent.includes('dsh-resource-guard'))
    const target = rows.find((n) => /DSH插件CPU内存限额方案/.test(n.textContent)) ?? rows.at(0)
    if (target === undefined) return false
    target.click()
    return true
  })()`), 20_000)
  if (!sessionClicked) throw new Error('展开后没有可点的会话行')
  console.log('③ 已点进会话')

  // ── 5) 等读数条出现并填上读数 ────────────────────────────────────────
  const mounted = await until(
    () => evaluate(`Boolean(document.querySelector('[data-composer-stat="rampart"]'))`),
    60_000,
  )
  if (!mounted) {
    const dock = await evaluate(`document.querySelector('[data-composer-dock="true"]')?.outerHTML.slice(0, 600) ?? '(no dock)'`)
    throw new Error(`读数条没挂出来。dock：\n${dock}`)
  }

  await until(() => evaluate(`(() => {
    const el = document.querySelector('[data-composer-stat="rampart"] .RGpill_label')
    return Boolean(el && /DSH/.test(el.textContent) && /CPU/.test(el.textContent))
  })()`), 30_000)

  const readout = await evaluate(
    `document.querySelector('[data-composer-stat="rampart"] .RGpill_label')?.textContent ?? ''`,
  )
  console.log(`读数条文案：${readout}`)

  /**
   * 按元素包围盒（可并上另一个元素）截一张 PNG。
   * @param {string} file 输出文件名。
   * @param {string} selector 主元素选择器。
   * @param {number} pad 四周留白（CSS 像素）。
   * @param {string|null} alsoInclude 一起纳入裁切的第二个元素选择器。
   */
  async function shoot(file, selector, pad, alsoInclude = null) {
    const rect = await evaluate(`(() => {
      const main = document.querySelector(${JSON.stringify(selector)})
      if (main === null) return null
      const rects = [main.getBoundingClientRect()]
      const extra = ${alsoInclude === null ? 'null' : `document.querySelector(${JSON.stringify(alsoInclude)})`}
      if (extra !== null) rects.push(extra.getBoundingClientRect())
      const left = Math.min(...rects.map((r) => r.left))
      const right = Math.max(...rects.map((r) => r.right))
      const top = Math.min(...rects.map((r) => r.top))
      const bottom = Math.max(...rects.map((r) => r.bottom))
      return { left, top, width: right - left, height: bottom - top }
    })()`)
    if (rect === null) throw new Error(`截不到 ${selector}（元素不存在）`)

    // 圆角外留白 + 底部再留一点，避免贴边
    const clip = {
      x: Math.max(0, Math.round(rect.left - pad)),
      y: Math.max(0, Math.round(rect.top - pad)),
      width: Math.round(rect.width + pad * 2),
      height: Math.round(rect.height + pad * 2),
      scale: 2,
    }
    const shot = await send('Page.captureScreenshot', {
      format: 'png',
      captureBeyondViewport: true,
      clip,
    })
    writeFileSync(join(outDir, file), Buffer.from(shot.data, 'base64'))
    console.log(`   已写出 docs/screenshots/${file}  (${clip.width}×${clip.height} @2x)`)
  }

  const pillSelector = '[data-composer-stat="rampart"]'
  const dockSelector = '[data-composer-dock="true"]'

  // 浅色：只截底栏那一行（含上下文，看得出它在输入框下方）
  await shoot('pill-light.png', dockSelector, 18)

  // ── 6) 点开面板 ──────────────────────────────────────────────────────
  const opened = await evaluate(`(() => {
    const btn = document.querySelector('${pillSelector} button')
    if (btn === null) return false
    btn.click()
    return true
  })()`)
  if (opened !== true) throw new Error('点不开读数条按钮')

  const panelReady = await until(
    () => evaluate(`Boolean(document.querySelector('[role="dialog"].RGpill_panel'))`),
    15_000,
  )
  if (!panelReady) throw new Error('面板没出现')
  await new Promise((r) => setTimeout(r, 600))

  const panelText = await evaluate(`document.querySelector('[role="dialog"].RGpill_panel')?.innerText ?? ''`)
  writeFileSync(join(root, '.verify', 'panel-text.txt'), panelText, 'utf8')
  console.log('面板正文已存 .verify/panel-text.txt')

  await shoot('panel-light.png', dockSelector, 14, '[role="dialog"].RGpill_panel')

  // ── 7) 深色版：宿主靠 body 上的 data-ds-dark-theme 切 token ──────────
  await evaluate(`(() => {
    document.documentElement.dataset.dsThemeSource = 'dark'
    document.body.setAttribute('data-ds-dark-theme', '')
  })()`)
  await new Promise((r) => setTimeout(r, 800))

  await shoot('panel-dark.png', dockSelector, 14, '[role="dialog"].RGpill_panel')

  // 关掉面板再拍深色底栏
  await evaluate(`(() => {
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    document.body.click()
  })()`)
  await new Promise((r) => setTimeout(r, 600))
  await evaluate(`(() => {
    const btn = document.querySelector('${pillSelector} button')
    if (btn !== null && document.querySelector('[role="dialog"].RGpill_panel') !== null) btn.click()
  })()`)
  await new Promise((r) => setTimeout(r, 500))
  await shoot('pill-dark.png', dockSelector, 18)

  if (consoleLines.length > 0) {
    writeFileSync(join(root, '.verify', 'shot-console.txt'), consoleLines.join('\n'), 'utf8')
    console.log(`页面日志 ${consoleLines.length} 条 → .verify/shot-console.txt`)
  }
  ws.close()
} finally {
  if (chrome !== undefined) spawn('cmd', ['/c', `taskkill /T /F /PID ${chrome.pid}`], { stdio: 'ignore' })
  spawn('cmd', ['/c', `taskkill /T /F /PID ${server.pid}`], { stdio: 'ignore' })
  await new Promise((r) => setTimeout(r, 2000))
}
