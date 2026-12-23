/**
 * 配置校验的单元测试。
 *
 * 理由：`Config` 是本插件唯一由「外部输入」决定行为的地方（profile patch 里手写的
 * 阈值）。它出错的表现最隐蔽——阈值写反了不会报错，只会让护栏永不触发或永远触发。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { Config, DEFAULTS } from '../lib/config.js'

/**
 * 校验一份配置。
 * @param {unknown} input 原始输入。
 * @returns {{value?: object, issues?: object[]}} 结果。
 */
function check(input) {
  return Config['~standard'].validate(input)
}

test('空配置补出完整默认值', () => {
  const result = check({})
  assert.ok(result.value, JSON.stringify(result.issues))
  assert.equal(result.value.enabled, true)
  assert.equal(result.value.warnFreeMemoryMb, DEFAULTS.warnFreeMemoryMb)
  assert.equal(result.value.heavyMinFreeMb, DEFAULTS.heavyMinFreeMb)
  assert.equal(result.value.budgetMode, 'enforce', '0.5.0 默认启用预算/并发主机制')
  assert.equal(result.value.priority, 'on-pressure')
  assert.deepEqual(result.value.heavyTools, [...DEFAULTS.heavyTools])
})

test('undefined / null 等同空对象', () => {
  assert.equal(check(undefined).value.warnFreeMemoryMb, DEFAULTS.warnFreeMemoryMb)
  assert.equal(check(null).value.warnFreeMemoryMb, DEFAULTS.warnFreeMemoryMb)
})

test('非对象输入被拒绝', () => {
  assert.ok(check('nope').issues)
  assert.ok(check([1, 2]).issues)
})

test('阈值写反时拒绝加载（停手线不应高于 warn）', () => {
  const result = check({ warnFreeMemoryMb: 500, criticalFreeMemoryMb: 1000 })
  assert.ok(result.issues, '必须报错而不是静默接受')
  assert.match(result.issues[0].message, /heavyMinFreeMb/)
  assert.deepEqual(result.issues[0].path, ['heavyMinFreeMb'])
})

test('提交量阈值写反时也拒绝', () => {
  const result = check({ warnCommitMb: 1000, criticalCommitMb: 2000 })
  assert.ok(result.issues)
  assert.deepEqual(result.issues[0].path, ['criticalCommitMb'])
})

test('提交量阈值允许全为 0（关闭该项检查）', () => {
  const result = check({ warnCommitMb: 0, criticalCommitMb: 0 })
  assert.ok(result.value)
  assert.equal(result.value.warnCommitMb, 0)
})

test('非法类型被拒绝而不是被强转', () => {
  assert.ok(check({ warnFreeMemoryMb: '2048' }).issues, '字符串不应当被当成数字')
  assert.ok(check({ escalateSamples: 0 }).issues, '采样次数至少 1')
  assert.ok(check({ heavyTools: ['ok', ''] }).issues, '不允许空工具名')
  assert.ok(check({ heavyTools: 'pwsh' }).issues, '必须是数组')
})

test('priority 只接受三个值', () => {
  assert.ok(check({ priority: 'high' }).issues)
  assert.equal(check({ priority: 'unchanged' }).value.priority, 'unchanged')
  assert.equal(check({ priority: 'on-pressure' }).value.priority, 'on-pressure')
  assert.equal(check({ priority: 'below-normal' }).value.priority, 'below-normal')
})

test('显式布尔开关不做隐式强转', () => {
  assert.equal(check({ denyHeavyOnCritical: false }).value.denyHeavyOnCritical, false)
  assert.equal(check({}).value.denyHeavyOnCritical, true, '默认是拦')
  assert.equal(check({ denyHeavyOnWarn: true }).value.denyHeavyOnWarn, true)
  assert.equal(check({ denyHeavyOnWarn: 0 }).value.denyHeavyOnWarn, false, '非 true 值一律 false')
})

test('defaults 常量覆盖全部配置项，且与实际默认值一致', () => {
  const value = check({}).value
  assert.deepEqual(
    Object.keys(DEFAULTS).sort(),
    Object.keys(value).sort(),
    'DEFAULTS 漏了字段就说明它已经和真实默认值漂了',
  )
  for (const [key, expected] of Object.entries(DEFAULTS)) {
    assert.deepEqual(value[key], expected, `${key} 默认值不一致`)
  }
})

test('DEFAULTS 是冻结的副本，改它不会污染后续校验', () => {
  assert.throws(() => {
    DEFAULTS.priority = 'unchanged'
  }, TypeError)
  assert.equal(check({}).value.priority, 'on-pressure')
})

test('重活停手线默认 1800 MB，0 表示关闭物理线，负数被拒', () => {
  assert.equal(check({}).value.heavyMinFreeMb, 1800)
  assert.equal(check({ heavyMinFreeMb: 0 }).value.heavyMinFreeMb, 0)
  assert.equal(check({ heavyMinFreeMb: 2000 }).value.heavyMinFreeMb, 2000)
  assert.ok(check({ heavyMinFreeMb: 4096 }).issues, '停手线不能高于 warn 默认 2048')
  assert.ok(check({ heavyMinFreeMb: -1 }).issues)
  assert.ok(check({ heavyMinFreeMb: '1024' }).issues)
})

test('旧字段迁移：max(critical, reserve) 成为唯一停手线；新字段显式优先', () => {
  assert.equal(check({ criticalFreeMemoryMb: 1800, reserveMemoryMb: 1024 }).value.heavyMinFreeMb, 1800)
  assert.equal(check({ criticalFreeMemoryMb: 1024, reserveMemoryMb: 2600, warnFreeMemoryMb: 3000 }).value.heavyMinFreeMb, 2600)
  assert.equal(check({ criticalFreeMemoryMb: 1800, reserveMemoryMb: 2600, heavyMinFreeMb: 1200, warnFreeMemoryMb: 3000 }).value.heavyMinFreeMb, 1200)
  assert.equal(check({ reserveMemoryMb: 0 }).value.heavyMinFreeMb, 1024, '只写旧字段时用旧默认 critical')
})

test('默认重活名单不包含 web_fetch / web_search（网络工具不跟本地重活一起停）', () => {
  const tools = check({}).value.heavyTools
  assert.ok(!tools.includes('web_fetch'))
  assert.ok(!tools.includes('web_search'))
  assert.ok(tools.includes('pwsh'))
})

test('硬顶配置默认全关，且新装的用户不会被它影响', () => {
  const value = check({}).value
  assert.equal(value.hardCapEnabled, false, '硬顶默认必须关闭')
  assert.equal(value.hardCapMemoryMb, 0)
  assert.equal(value.hardCapCpuPercent, 0)
  assert.equal(value.hardCapSoftBelowMb, 512, '默认留 512 MB 缓冲')
  assert.equal(value.hardCapRefreshMs, 3000)
})

test('硬顶必须高于软预算：低了就拒绝加载，不是静默取默认值', () => {
  // 撞上 Job 硬顶 = `FATAL ERROR: Committing semi space failed` + 退出码 134，
  // 拿不到可捕获异常。所以「硬顶低于软线」必须在加载期就说出来 ——
  // 静默改成默认值会让用户以为配置生效了。
  const bad = check({ dshMemoryCapMb: 8000, hardCapMemoryMb: 8200 })
  assert.ok(bad.issues !== undefined, '8200 < 8000 + 512 必须被拒')
  assert.equal(bad.issues[0].path[0], 'hardCapMemoryMb')
  assert.match(bad.issues[0].message, /8512/, '错误消息要写出算出来的下界，人才知道该填多少')

  assert.ok(check({ dshMemoryCapMb: 8000, hardCapMemoryMb: 8512 }).issues === undefined, '正好等于下界要放行')
  assert.ok(check({ dshMemoryCapMb: 8000, hardCapMemoryMb: 12_000 }).issues === undefined)
})

test('没显式设软预算时不做硬顶交叉校验（否则换台小内存机器就加载失败）', () => {
  // `dshMemoryCapMb: 0` 表示「按运行时 totalMb 推导」，推导值写进静态校验
  // 会让同一份配置在不同机器上表现不同 —— 那比不校验更糟。
  assert.ok(check({ hardCapMemoryMb: 2048 }).issues === undefined)
  assert.ok(check({ dshMemoryCapMb: 0, hardCapMemoryMb: 2048 }).issues === undefined)
})
