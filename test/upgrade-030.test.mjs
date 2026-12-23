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
test('engines.dsh 是开放下界 >=0.2.1-rc.1：不设 DSH 上限，兼容未来版本', { skip: appBootPath === undefined }, async () => {
  const { evaluatePluginCompatibility } = await import(appBootPath)
  const fs = await import('node:fs')
  const manifest = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(manifest.engines.dsh, '>=0.2.1-rc.1', '只写下界，不写不存在的 0.4.0 上限')
  assert.equal(evaluatePluginCompatibility(manifest, {}, '0.3.0-rc.3'), undefined)
  assert.equal(evaluatePluginCompatibility(manifest, {}, '0.4.0-rc.1'), undefined, '0.4 预发布也应兼容')
  assert.equal(evaluatePluginCompatibility(manifest, {}, '0.4.3'), undefined, '0.4 正式版也应兼容')
  assert.equal(evaluatePluginCompatibility(manifest, {}, '2.0.0'), undefined, '未来大版本不设上限')
  const tooOld = evaluatePluginCompatibility(manifest, {}, '0.2.0')
  assert.notEqual(tooOld, undefined, '低于下界仍应被拒绝')
})
test('展示元数据：中文介绍要同时讲清解决什么问题、用来干什么，且不再提已删除的预占额度', async () => {
  const fs = await import('node:fs')
  const zh = JSON.parse(fs.readFileSync(new URL('../locale/zh.json', import.meta.url), 'utf8'))
  const en = JSON.parse(fs.readFileSync(new URL('../locale/en.json', import.meta.url), 'utf8'))
  const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  for (const text of [zh.meta.description, en.meta.description, pkg.description]) {
    assert.match(text, /内存|memory/i)
    assert.match(text, /CPU/)
    assert.doesNotMatch(text, /预占|reserve/i, '预占在 0.5.0 已删除，介绍不能再说还能划预占额度')
  }
  // 解决什么问题（扇出重活/崩溃风险）+ 用来干什么（护栏/限流/放行/读数/面板）都要有
  for (const needle of ['扇出', '换页', '护栏', '并发', '限速', '停手线', '读数']) assert.ok(zh.meta.description.includes(needle), `中文介绍缺少「${needle}」`)
  assert.ok(zh.meta.description.length >= 150, '中文介绍要能独立看懂，不能只有一个功能短句')
})
