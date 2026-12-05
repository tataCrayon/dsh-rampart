/**
 * 诊断：`www.npmjs.com` 的「访问暂时受限」到底卡在哪一层？
 *
 * ## 背景
 *
 * 用户想在浏览器里注册 npm 账号，看到 Cloudflare 的「访问暂时受限 / 请完成验证」页。
 * 页面自己写了几条可能原因：浏览速度异常、浏览器拦了 JS、**IP 与网络机器人相同**。
 * 这些原因的处理方式完全不同，混在一起就会瞎试 —— 尤其是「刷新 DNS / 换公共 DNS」
 * 这个在中文网络里被高频推荐的操作，它对本问题**基本无效**，而很多人会先花时间做它。
 *
 * 本探针把能测的都测一遍，给出一句可判定的结论：
 *
 *   1. 域名解析出什么 IP，换公共 DNS 后是否不同（DNS 是否参与）
 *   2. registry.npmjs.org 通不通（发布真正的通道）
 *   3. www.npmjs.com 对**浏览器式请求**回什么（状态码 + 挑战页痕迹 + `cf-mitigated`）
 *   4. Cloudflare 的 Turnstile 组件本身能不能加载（决定浏览器有没有机会过关）
 *   5. 直连与代理两条路的出口 IP
 *
 * ## 它不做什么
 *
 * 不尝试绕过 Cloudflare 的人机校验 —— 那是对方明确设置的访问控制。
 * 这里只把「换 DNS 有没有用」「换 IP 有没有用」变成可判定的结论。
 */

import { spawn } from 'node:child_process'
import { resolve4 } from 'node:dns/promises'

const PROXY = process.env.RAMPART_PROXY ?? 'http://127.0.0.1:7897'
const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
const ALT_DNS = '223.5.5.5'

/**
 * 发一个直连请求，抓状态码、关键响应头与正文特征。
 * @param {string} url 目标。
 * @param {object} [options] 选项。
 * @param {boolean} [options.browserUa] 用浏览器 UA 与 accept 头。
 * @returns {Promise<{status: number, cfMitigated?: string, title?: string, challenged?: boolean, body?: string, error?: string}>} 结果。
 */
async function fetchDirect(url, options = {}) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 25_000)
  try {
    const headers = options.browserUa === true
      ? { 'user-agent': BROWSER_UA, accept: 'text/html,application/xhtml+xml,*/*;q=0.8', 'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8' }
      : { 'user-agent': 'dsh-rampart-probe' }
    const response = await fetch(url, { headers, redirect: 'follow', signal: controller.signal })
    const text = await response.text()
    return {
      status: response.status,
      cfMitigated: response.headers.get('cf-mitigated') ?? undefined,
      title: (/<title>([^<]*)<\/title>/i.exec(text) ?? [])[1]?.trim(),
      challenged: /Just a moment|challenge-platform|cf-challenge/i.test(text),
      body: text,
    }
  } catch (error) {
    return { status: 0, error: error.name === 'AbortError' ? '超时（25s）' : error.message }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 用 curl 走代理发一个请求。
 *
 * Node 的 fetch 不读代理环境变量，要让它走代理得接 undici 的 ProxyAgent；本仓刻意
 * 零运行时依赖，所以走 curl 子进程（Windows 10+ 自带）。好处是还能拿到 curl 自己的
 * 错误信息，区分「代理挂了」与「目标拒绝」。
 * @param {string} url 目标。
 * @param {object} [options] 选项（`browserUa`）。
 * @returns {Promise<{status: number, body: string, error?: string}>} 结果。
 */
function curlViaProxy(url, options = {}) {
  const args = [
    '-sS', '-L', '--max-time', '25',
    '--proxy', PROXY,
    '-H', `user-agent: ${options.browserUa === true ? BROWSER_UA : 'dsh-rampart-probe'}`,
    '-w', '__STATUS__%{http_code}',
    url,
  ]
  return new Promise((resolve) => {
    const child = spawn('curl.exe', args, { windowsHide: true })
    let body = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => { body += chunk })
    child.stderr.on('data', (chunk) => { stderr += chunk })
    child.on('error', (error) => resolve({ status: 0, body: '', error: error.message }))
    child.on('close', () => {
      const status = Number((/__STATUS__(\d+)\s*$/.exec(body) ?? [])[1] ?? 0)
      resolve({ status, body, error: stderr.trim() || undefined })
    })
  })
}

/**
 * 把直连结果与代理结果统一成一种描述，便于并排打印。
 * @param {object} result 原始结果。
 * @returns {string} 一行描述。
 */
function describe(result) {
  if (result.error !== undefined) return `✗ ${result.error}`
  const parts = [String(result.status).padEnd(4)]
  if (result.title !== undefined) parts.push(`title="${result.title}"`)
  if (result.cfMitigated !== undefined) parts.push(`cf-mitigated=${result.cfMitigated}`)
  if (result.challenged === true) parts.push('含挑战页痕迹')
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test((result.body ?? '').trim())) parts.push(`出口 ${result.body.trim()}`)
  return parts.join(' · ')
}

/**
 * 解析一个域名，可指定 DNS 服务器。
 * @param {string} hostname 域名。
 * @param {string} [server] DNS 服务器；不传用系统。
 * @returns {Promise<string[]>} IPv4 列表（失败为空数组）。
 */
async function resolveA(hostname, server) {
  const { Resolver } = await import('node:dns/promises')
  try {
    if (server === undefined) return await resolve4(hostname)
    const resolver = new Resolver({ timeout: 5000, tries: 2 })
    resolver.setServers([server])
    return await resolver.resolve4(hostname)
  } catch {
    return []
  }
}

console.log('=== 1) DNS 是不是变量？（「刷新 DNS / 换公共 DNS」有没有用就看这里）===')
for (const hostname of ['www.npmjs.com', 'registry.npmjs.org', 'challenges.cloudflare.com']) {
  const system = await resolveA(hostname)
  const aliyun = await resolveA(hostname, ALT_DNS)
  const same = JSON.stringify([...system].sort()) === JSON.stringify([...aliyun].sort())
  console.log(`${hostname}`)
  console.log(`  系统 DNS     : ${system.slice(0, 3).join(', ') || '(解析失败)'}`)
  console.log(`  阿里 ${ALT_DNS}  : ${aliyun.slice(0, 3).join(', ') || '(解析失败)'}`)
  console.log(`  解析结果相同 : ${same ? '是 → 换 DNS 不会换到另一批 IP' : '否 → 换 DNS 会换 IP，值得一试'}`)
}

console.log('')
console.log('=== 2) registry（发布真正的通道），两条路都该通 ===')
console.log(`直连 registry/-/ping              ${describe(await fetchDirect('https://registry.npmjs.org/-/ping'))}`)
console.log(`直连 registry/dsh-rampart         ${describe(await fetchDirect('https://registry.npmjs.org/dsh-rampart'))}`)
console.log(`代理 registry/-/ping              ${describe(await curlViaProxy('https://registry.npmjs.org/-/ping'))}`)

console.log('')
console.log('=== 3) www.npmjs.com（只有「注册 / 造 token」这一步需要它）===')
console.log(`直连 /signup（浏览器 UA）          ${describe(await fetchDirect('https://www.npmjs.com/signup', { browserUa: true }))}`)
console.log(`代理 /signup（浏览器 UA）          ${describe(await curlViaProxy('https://www.npmjs.com/signup', { browserUa: true }))}`)
console.log(`直连 /login（浏览器 UA）           ${describe(await fetchDirect('https://www.npmjs.com/login', { browserUa: true }))}`)

console.log('')
console.log('=== 4) Turnstile 组件能不能加载（决定浏览器有没有机会过关）===')
console.log(`直连 challenges.cloudflare.com/    ${describe(await fetchDirect('https://challenges.cloudflare.com/'))}`)
console.log(`直连 turnstile api.js             ${describe(await fetchDirect('https://challenges.cloudflare.com/turnstile/v0/api.js'))}`)

console.log('')
console.log('=== 5) 出口 IP ===')
console.log(`直连                              ${describe(await fetchDirect('https://icanhazip.com'))}`)
console.log(`代理 ${PROXY}                     ${describe(await curlViaProxy('https://icanhazip.com'))}`)

console.log('')
console.log('=== 判读 ===')
console.log('DNS 那节「解析结果相同」→ 刷新/更换 DNS 不改变 Cloudflare 看到你的方式，白做。')
console.log('registry 全通 + www 403 → 不是网络不通，只是「注册 / 造 token」这一步被挡。')
console.log('Turnstile 能加载 → 浏览器里那一步**有机会**过（换住宅/手机热点出口最有效）。')
console.log('不想继续折腾 → 让别人代造一个 token，或直接用 GitHub Release 的 tarball 安装。')
