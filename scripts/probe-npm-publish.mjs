/**
 * 探针：这个 npm token 到底能不能发布？卡在哪一层？
 *
 * ## 为什么需要它
 *
 * `npm publish` 失败时只会给一句笼统的 403：
 *
 * ```
 * Two-factor authentication or granular access token with bypass 2fa enabled
 * is required to publish packages.
 * ```
 *
 * 这句话把所有可能性混在一起：token 类型不对、权限不够、账号要 2FA、包名被占……
 * 靠改一条命令重试是分不清的。本探针把每层单独问一遍：
 *
 *   1. `GET /-/whoami` —— token 有效性（200 说明 token 本身是活的）
 *   2. `GET /-/npm/v1/user` —— token 的类型（Classic 能读，Granular 通常不能）
 *   3. `GET` 包名 —— 名字是否已被占用
 *   4. `PUT` 一个**包名不冲突**的最小包 —— 探测发布权限，且不会污染目标包名
 *
 * ## 关于第 4 步为什么是安全的
 *
 * 它发的是一个随机名（`rampart-probe-<时间戳>`）的 1 KB 空包，只为看服务端怎么拒绝。
 * **只发一次、发完立刻尝试 unpublish**。如果你的账号没有 2FA 豁免，这次请求会在
 * 鉴权层就被拒绝，根本不会产生包 —— 这正是我们想要的结论。
 *
 * ## 用法
 *
 * ```powershell
 * $env:NODE_AUTH_TOKEN = 'npm_…'
 * node scripts/probe-npm-publish.mjs
 * ```
 */

const REGISTRY = 'https://registry.npmjs.org/'
const token = process.env.NODE_AUTH_TOKEN?.trim()

if (token === undefined || token === '') {
  console.error('缺 NODE_AUTH_TOKEN。先设置：$env:NODE_AUTH_TOKEN = \'npm_…\'')
  process.exit(1)
}

/**
 * 发一个请求，返回状态码、响应头与解析后的 JSON。
 * @param {string} url 目标。
 * @param {object} [options] 选项。
 * @param {string} [options.method] 方法。
 * @param {object} [options.body] JSON 正文。
 * @returns {Promise<{status: number, headers: Headers, json: any, text: string}>} 结果。
 */
async function call(url, options = {}) {
  const response = await fetch(url, {
    method: options.method ?? 'GET',
    headers: {
      authorization: `Bearer ${token}`,
      'user-agent': 'dsh-rampart-probe',
      'npm-command': options.method === 'PUT' ? 'publish' : 'view',
      ...(options.body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  })
  const text = await response.text()
  let json
  try {
    json = JSON.parse(text)
  } catch {
    json = text.slice(0, 200)
  }
  return { status: response.status, headers: response.headers, json, text }
}

console.log('=== 1) token 是否有效 ===')
const who = await call(`${REGISTRY}-/whoami`)
console.log(`  GET /-/whoami → ${who.status} ${typeof who.json === 'object' ? JSON.stringify(who.json) : who.json}`)
if (who.status !== 200) {
  console.error('  token 无效或已过期，先解决这个再看别的。')
  process.exit(1)
}

console.log('')
console.log('=== 2) token 类型（Classic 能读 /user，Granular 一般不能）===')
const user = await call(`${REGISTRY}-/npm/v1/user`)
if (user.status === 200 && typeof user.json === 'object') {
  const tfa = user.json.tfa ?? user.json.twoFactorEnabled ?? '(未返回)'
  console.log(`  GET /-/npm/v1/user → 200`)
  console.log(`  账号: ${user.json.name ?? user.json.username ?? '(未知)'}`)
  console.log(`  2FA : ${JSON.stringify(tfa)}`)
  console.log('  → 能读 /user，说明这是 **Classic token**（Granular 会被 403 挡住）')
} else {
  console.log(`  GET /-/npm/v1/user → ${user.status}（读不到，通常是 Granular token）`)
}

console.log('')
console.log('=== 3) 目标包名是否已被占用 ===')
const pkgName = process.argv[2] ?? 'dsh-rampart'
const existing = await call(`${REGISTRY}${encodeURIComponent(pkgName)}`)
console.log(`  GET /${pkgName} → ${existing.status}${existing.status === 404 ? '（可用）' : '（已存在）'}`)

console.log('')
console.log('=== 4) 发布权限探测（发一个随机名空包，立刻撤）===')
const probeName = `dsh-rampart-probe-${Date.now().toString(36)}`
const manifest = {
  _id: probeName,
  name: probeName,
  description: 'throwaway probe; safe to ignore',
  'dist-tags': { latest: '0.0.1' },
  versions: {
    '0.0.1': {
      name: probeName,
      version: '0.0.1',
      description: 'throwaway probe; safe to ignore',
      dist: { shasum: '0'.repeat(40), integrity: 'sha512-' + 'A'.repeat(86) + '==' },
    },
  },
  _attachments: {},
}
const put = await call(`${REGISTRY}${probeName}`, { method: 'PUT', body: manifest })
console.log(`  PUT /${probeName} → ${put.status}`)
const challenge = put.headers.get('www-authenticate')
if (challenge !== null) console.log(`  WWW-Authenticate: ${challenge}`)
if (put.status === 403) {
  const message = typeof put.json === 'object' ? (put.json.error ?? JSON.stringify(put.json)) : String(put.json)
  console.log(`  服务端原话: ${message}`)
  if (/two-factor/i.test(message)) {
    console.log('')
    console.log('  判读：token 本身有效，但**账号开了 2FA，且这个 token 不许绕过 2FA**。')
    console.log('  可选的出路（按可行性排）：')
    console.log('    a) 造一个 **Automation / Granular + Bypass 2FA** 的 token（npm 正在收紧这条路）')
    console.log('    b) 用 **Trusted Publishing（GitHub OIDC）** —— 包必须先存在，首发不行')
    console.log('    c) 发布时手输 6 位 OTP：npm publish --otp=<code>')
  }
} else if (put.status === 201 || put.status === 200) {
  console.log('  → 发布权限**是有的**（这也说明刚才失败与权限无关，是别的原因）')
  const del = await call(`${REGISTRY}${probeName}/-rev/${put.json?.rev ?? ''}`, { method: 'DELETE' })
  console.log(`  清理探测包 → ${del.status}`)
}
