import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createRequire } from 'node:module'
import { ROUTE_PREFIX, trustOf } from '../lib/host-api.js'
import * as guardPlugin from '../lib/index.js'

const peer = { id: 'peer-1', principal: { kind: 'owner' } }

test('trustOf：0.3 有 WebServer 准入的 peer 就可信，不依赖已删除的 requestRejection', () => {
  const ctx = {
    get: (name) => (name === 'connection' ? { admit: () => ({ peer }) } : undefined),
  }
  assert.deepEqual(trustOf(ctx, {}, peer), { trusted: true, degraded: false })
})

test('trustOf：0.3 的 connection 已无 requestRejection；handler 没拿到 peer 时放行是致命回归', () => {
  const ctx = {
    get: (name) => (name === 'connection' ? { admit: () => ({ peer }) } : undefined),
  }
  assert.deepEqual(trustOf(ctx, {}, undefined), { trusted: false, degraded: false })
  assert.deepEqual(trustOf(ctx, { socket: { remoteAddress: '127.0.0.1' } }), { trusted: false, degraded: false })
})

test('trustOf：0.2 仍走 connection.requestRejection，行为不变', () => {
  const req = { socket: { remoteAddress: '127.0.0.1' } }
  const ctx = { get: (name) => (name === 'connection' ? { requestRejection: (r) => (r === req ? undefined : { code: 'origin' }) } : undefined) }
  assert.deepEqual(trustOf(ctx, req), { trusted: true, degraded: false })
  assert.deepEqual(trustOf(ctx, { ...req }), { trusted: false, degraded: false })
})

test('trustOf：既无 connection 服务又无 peer 才退化为回环判定，并标记 degraded', () => {
  assert.deepEqual(trustOf({}, { socket: { remoteAddress: '127.0.0.1' } }), { trusted: true, degraded: true })
  assert.deepEqual(trustOf({}, { socket: { remoteAddress: '10.0.0.9' } }), { trusted: false, degraded: true })
})

test('apply：路由注册显式声明 auth: required，且 handler 接收 peer 作为第三个参数', async () => {
  const registered = []
  const ctx = {
    get: () => undefined,
    effect: (fn) => {
      const dispose = fn()
      assert.equal(typeof dispose, 'function')
      return dispose
    },
    on: () => {},
    inject: (deps, cb) => {
      assert.deepEqual(deps, ['webServer'])
      cb({
        get: () => undefined,
        effect: (fn) => fn(),
        webServer: { register: (route) => { registered.push(route); return () => {} } },
      })
    },
    tools: { register: () => () => {} },
  }
  await guardPlugin.apply(ctx, {
    sampleIntervalMs: 0,
    showStatusPill: true,
    warnFreeMemoryMb: 999_999_999,
    criticalFreeMemoryMb: 999_999_999,
  })
  const route = registered[0]
  assert.ok(route, '应当注册统计路由')
  assert.equal(route.kind, 'prefix')
  assert.equal(route.path, ROUTE_PREFIX)
  assert.equal(route.auth, 'required', '0.3 路由准入必须显式声明 required')
  assert.ok(route.handler.length >= 3, 'handler 必须接收第三个参数 peer')
})

// 可选的真宿主解析检查：仅当当前 Node 能解析到已安装的 0.3 运行时才有意义。
// 用真实 DSH 的 evaluatePluginCompatibility 验证 engines.dsh，而不是手写 semver。
let appBootPath
try {
  appBootPath = createRequire(import.meta.url).resolve('@deepseek-ai/dsh-app-boot')
} catch {
  appBootPath = undefined
}
test('engines.dsh 按 0.3 真实兼容性检查器接受 0.3.0-rc.3、拒绝 0.4 预发布', { skip: appBootPath === undefined }, async () => {
  const { evaluatePluginCompatibility } = await import(appBootPath)
  const fs = await import('node:fs')
  const manifest = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(evaluatePluginCompatibility(manifest, {}, '0.3.0-rc.3'), undefined)
  assert.notEqual(evaluatePluginCompatibility(manifest, {}, '0.4.0-rc.1'), undefined)
})
