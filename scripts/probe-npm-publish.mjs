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
 * 这句话把所有可能性混在一起。判读逻辑在 `lib/npm-publish-diagnose.js`（有单测），
 * 这里只负责发请求与打印。
 *
 * ## 一条重要的设计约束：不做有副作用的事
 *
 * 早先的版本用**随机名空包**去试探发布权限 —— 结果被 npm 风控判成垃圾包
 * （`Package name triggered spam detection`），既探不到真实权限，又可能留下垃圾。
 *
 * 现在改用一条**零副作用**的判据：把**已经发布过的版本**再 PUT 一次。服务端会在
 * 「鉴权 + 版本冲突」阶段就拒绝，不写任何东西，而三种情况的回答互不相同
 * （详见 `classifyPublishResponse` 的注释）。
 *
 * ## 用法
 *
 * ```powershell
 * # token 从环境变量拿，或自动读 ~/.npmrc
 * node scripts/probe-npm-publish.mjs [包名]
 * ```
 *
 * 不给包名时默认 `dsh-rampart`。
 */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'

import {
  classifyPublishResponse,
  classifyTokenType,
  explainFirstPublish,
  VERDICTS,
} from '../lib/npm-publish-diagnose.js'

const REGISTRY = 'https://registry.npmjs.org/'

/**
 * 取 token：优先环境变量，退回落盘的用户级 `.npmrc`。
 *
 * 支持回落是有意的 —— 本机已经把 token 配进 `~/.npmrc`，不该为了跑探针
 * 再手工 export 一遍；而同理，也不能把 token 打在命令行里（会进 shell 历史）。
 * @returns {string} token 原文。
 */
function readToken() {
  const fromEnv = process.env.NODE_AUTH_TOKEN?.trim()
  if (fromEnv !== undefined && fromEnv !== '') return fromEnv

  const npmrc = join(homedir(), '.npmrc')
  try {
    const text = readFileSync(npmrc, 'utf8')
    const match = /^\s*\/\/registry\.npmjs\.org\/:_authToken\s*=\s*(\S+)\s*$/m.exec(text)
    if (match !== null) {
      console.log(`（token 来自 ${npmrc}）`)
      return match[1]
    }
  } catch {
    // 文件不存在就继续往下走，交给调用方报错。
  }
  return ''
}

const token = readToken()
if (token === '') {
  console.error('找不到 npm token。')
  console.error('设置环境变量：$env:NODE_AUTH_TOKEN = \'npm_…\'')
  console.error('或写进用户级 .npmrc：//registry.npmjs.org/:_authToken=npm_…')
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

/**
 * 打印判读结论。
 * @param {{verdict: string, detail: string, advice: string}} result 判读结果。
 * @returns {void}
 */
function report(result) {
  const mark = result.verdict === VERDICTS.PERMISSION_OK || result.verdict === VERDICTS.PUBLISHED ? '✔' : '✗'
  console.log(`  ${mark} 结论: ${result.verdict}`)
  console.log(`    依据: ${result.detail}`)
  console.log(`    下一步: ${result.advice}`)
}

console.log('=== 1) token 是否有效 ===')
const who = await call(`${REGISTRY}-/whoami`)
const whoName = typeof who.json === 'object' ? (who.json.username ?? '') : ''
console.log(`  GET /-/whoami → ${who.status}${whoName === '' ? '' : ` (${whoName})`}`)
if (who.status !== 200) {
  report(classifyPublishResponse({ status: 404, body: 'whoami failed' }))
  process.exit(1)
}

console.log('')
console.log('=== 2) token 类型 ===')
const user = await call(`${REGISTRY}-/npm/v1/user`)
const tokenType = classifyTokenType(user.status)
console.log(`  GET /-/npm/v1/user → ${user.status}`)
console.log(`  类型: ${tokenType.type}`)
console.log(`  依据: ${tokenType.detail}`)

console.log('')
console.log('=== 3) 目标包名 ===')
const pkgName = process.argv[2] ?? 'dsh-rampart'
const existing = await call(`${REGISTRY}${encodeURIComponent(pkgName)}`)
const versions = existing.status === 200 && typeof existing.json === 'object'
  ? Object.keys(existing.json.versions ?? {})
  : []
console.log(`  GET /${pkgName} → ${existing.status}`)
if (versions.length > 0) {
  const latest = existing.json['dist-tags']?.latest ?? '(none)'
  console.log(`  已有版本: ${versions.join(', ')}`)
  console.log(`  latest  : ${latest}`)
} else {
  console.log('  还没有已发布版本（首发）')
}

console.log('')
if (versions.length === 0) {
  console.log('=== 4) 发布权限 ===')
  console.log(`  ${explainFirstPublish().split('\n').join('\n  ')}`)
  console.log('')
  console.log('  首发就用 `npm publish`，然后按它回的那句话对照 PUBLISHING.md §3.5。')
} else {
  console.log('=== 4) 发布权限（零副作用判据：重发已有版本）===')
  const probeVersion = existing.json['dist-tags']?.latest ?? versions[versions.length - 1]
  const manifest = {
    _id: pkgName,
    name: pkgName,
    'dist-tags': { [existing.json['dist-tags']?.latest === probeVersion ? 'latest' : 'probe']: probeVersion },
    versions: {
      [probeVersion]: {
        name: pkgName,
        version: probeVersion,
        dist: { shasum: '0'.repeat(40), integrity: `sha512-${'A'.repeat(86)}==` },
      },
    },
    _attachments: {},
  }
  const put = await call(`${REGISTRY}${encodeURIComponent(pkgName)}`, { method: 'PUT', body: manifest })
  console.log(`  PUT /${pkgName}（重发 ${probeVersion}）→ ${put.status}`)
  const errorField = typeof put.json === 'object' ? (put.json.error ?? put.json.message ?? '') : ''
  if (errorField !== '') console.log(`  服务端原话: ${errorField}`)
  report(classifyPublishResponse({ status: put.status, error: errorField, body: put.text }))
  console.log('')
  console.log('  （这条判据不会写入任何东西：版本已存在，服务端在鉴权/冲突阶段就拒绝。）')
}

console.log('')
console.log('=== 备注 ===')
console.log('  想确认能不能发**新版本**，唯一的办法是升版本号后真发一次。')
console.log('  缺 Bypass 2FA 会在鉴权层被拒，不会留下半个包，所以试的成本很低。')
