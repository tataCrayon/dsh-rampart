/**
 * 运行时护栏的行为测试：用假的 win32 能力层驱动真实的 ResourceGuardian。
 *
 * 这里只验证「副作用是否可逆」与「门禁是否按等级动作」——Win32 真实调用
 * 由 `scripts/` 下的探针在真机上验证（`npm run verify` 系列）。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { ResourceGuardian, lowestBitsMask } from '../lib/guardian.js'
import { GradeTracker } from '../lib/pressure.js'

/**
 * 造一份完整的默认配置。
 * @param {object} [overrides] 覆盖项。
 * @returns {object} 配置。
 */
function config(overrides = {}) {
  return {
    enabled: true,
    warnFreeMemoryMb: 2048,
    criticalFreeMemoryMb: 1024,
    warnCommitMb: 3072,
    criticalCommitMb: 1536,
    reserveMemoryMb: 0,
    escalateSamples: 1,
    recoverSamples: 1,
    sampleIntervalMs: 5000,
    priority: 'below-normal',
    limitCores: 2,
    warnDelayMs: 10,
    criticalDelayMs: 0,
    denyHeavyOnWarn: false,
    denyHeavyOnCritical: true,
    heavyTools: ['pwsh'],
    heavyPatterns: ['job_*'],
    ...overrides,
  }
}

/**
 * 造一个可编程的假能力层，记录每一次副作用调用。
 * @param {object} [options] 初始状态。
 * @returns {object} 假能力层。
 */
function fakeWin32(options = {}) {
  const calls = []
  const state = {
    priority: 0x20,
    affinity: 0b1111_1111n,
    systemAffinity: 0b1111_1111n,
    memory: { totalMb: 32768, availPhysMb: 8192, availCommitMb: 8192, loadPercent: 25 },
    ...options,
  }
  return {
    calls,
    state,
    available: true,
    memoryStatus() {
      return { ...state.memory }
    },
    getPriority() {
      return state.priority
    },
    setPriority(cls) {
      calls.push(['setPriority', cls])
      state.priority = cls
      return true
    },
    getAffinity() {
      return { process: state.affinity, system: state.systemAffinity }
    },
    setAffinity(mask) {
      calls.push(['setAffinity', mask])
      state.affinity = mask
      return true
    },
    suspend(pid) {
      calls.push(['suspend', pid])
      return true
    },
    resume(pid) {
      calls.push(['resume', pid])
      return true
    },
    makeJob: () => ({}),
  }
}

test('lowestBitsMask：取最低的 N 个可用核', () => {
  assert.equal(lowestBitsMask(0b1111_1111n, 2), 0b0000_0011n)
  assert.equal(lowestBitsMask(0b0000_1100n, 2), 0b0000_1100n, '只取可用位')
  assert.equal(lowestBitsMask(0b0000_0010n, 8), 0b0000_0010n, '可用核不足时全给')
  assert.equal(lowestBitsMask(0n, 4), 0n)
})

test('start：below-normal 模式启动即降优先级，dispose 后恢复原值', async () => {
  const win32 = fakeWin32()
  const guardian = new ResourceGuardian({ config: config({ priority: 'below-normal', limitCores: 0 }), env: {} })
  guardian.win32 = win32

  await guardian.start()
  assert.equal(win32.state.priority, 0x4000, '降到 BELOW_NORMAL')

  await guardian.dispose()
  assert.equal(win32.state.priority, 0x20, '恢复原优先级')
})

test('on-pressure：压力正常时不动优先级（不白付 2~3 倍 CPU）', async () => {
  const win32 = fakeWin32()
  const guardian = new ResourceGuardian({ config: config({ priority: 'on-pressure', limitCores: 0 }), env: {} })
  guardian.win32 = win32

  await guardian.start()
  assert.equal(win32.state.priority, 0x20, '没压力就保持 NORMAL')
  assert.equal(win32.calls.filter(([name]) => name === 'setPriority').length, 0, '一次 syscall 都不该发生')
})

test('on-pressure：升到 warn 才降，回到 normal 立刻恢复', async () => {
  const win32 = fakeWin32()
  const guardian = new ResourceGuardian({ config: config({ priority: 'on-pressure', limitCores: 0 }), env: {} })
  guardian.win32 = win32
  await guardian.start()

  win32.state.memory = { totalMb: 32768, availPhysMb: 1500, availCommitMb: 8192, loadPercent: 95 }
  guardian.tick()
  assert.equal(win32.state.priority, 0x4000, 'warn 时让位')

  win32.state.memory = { totalMb: 32768, availPhysMb: 8192, availCommitMb: 8192, loadPercent: 25 }
  guardian.tick()
  assert.equal(win32.state.priority, 0x20, '压力解除立刻拿回全速')
})

test('on-pressure：重复 tick 不重复发同一个 syscall', async () => {
  const win32 = fakeWin32({ memory: { totalMb: 32768, availPhysMb: 500, availCommitMb: 8192, loadPercent: 98 } })
  const guardian = new ResourceGuardian({ config: config({ priority: 'on-pressure', limitCores: 0 }), env: {} })
  guardian.win32 = win32
  await guardian.start()
  for (let i = 0; i < 5; i += 1) guardian.tick()
  assert.equal(
    win32.calls.filter(([name]) => name === 'setPriority').length,
    1,
    '持续高压只降一次，不该每 tick 都刷',
  )
})

test('on-pressure：dispose 时若仍处于降级状态，要恢复', async () => {
  const win32 = fakeWin32({ memory: { totalMb: 32768, availPhysMb: 500, availCommitMb: 8192, loadPercent: 98 } })
  const guardian = new ResourceGuardian({ config: config({ priority: 'on-pressure', limitCores: 0 }), env: {} })
  guardian.win32 = win32
  await guardian.start()
  assert.equal(win32.state.priority, 0x4000)

  await guardian.dispose()
  assert.equal(win32.state.priority, 0x20, '卸载也必须还原')
})

test('start：limitCores>0 时钉核，dispose 后恢复原掩码', async () => {
  const win32 = fakeWin32()
  const guardian = new ResourceGuardian({ config: config({ priority: 'unchanged' }), env: {} })
  guardian.win32 = win32

  await guardian.start()
  assert.equal(win32.state.affinity, 0b11n, '只留最低两核')

  await guardian.dispose()
  assert.equal(win32.state.affinity, 0b1111_1111n, '恢复原掩码')
})

test('dispose：幂等，重复调用不再重复恢复', async () => {
  const win32 = fakeWin32()
  const guardian = new ResourceGuardian({ config: config({ limitCores: 0 }), env: {} })
  guardian.win32 = win32
  await guardian.start()
  await guardian.dispose()
  const restores = win32.calls.filter(([name]) => name === 'setPriority').length
  await guardian.dispose()
  assert.equal(
    win32.calls.filter(([name]) => name === 'setPriority').length,
    restores,
    '第二次 dispose 不应再改优先级',
  )
})

test('start：能力层不可用时静默跳过，不抛错', async () => {
  const guardian = new ResourceGuardian({ config: config(), env: {} })
  guardian.win32 = { available: false, error: 'nope' }
  await guardian.start()
  await guardian.dispose()
  assert.equal(guardian.state().capabilities.win32, false)
})

test('gate：normal 等级放行重活且不计数', async () => {
  const win32 = fakeWin32({ memory: { totalMb: 32768, availPhysMb: 8192, availCommitMb: 8192, loadPercent: 25 } })
  const guardian = new ResourceGuardian({ config: config(), env: {} })
  guardian.win32 = win32
  await guardian.gate('pwsh')
  const state = guardian.state()
  assert.equal(state.deniedCalls, 0)
  assert.equal(state.delayedCalls, 0)
})

test('gate：critical 等级拦重活并计数', async () => {
  const win32 = fakeWin32({ memory: { totalMb: 32768, availPhysMb: 500, availCommitMb: 8192, loadPercent: 98 } })
  const guardian = new ResourceGuardian({ config: config(), env: {} })
  guardian.win32 = win32
  const decision = await guardian.gate('pwsh')
  assert.equal(decision.action, 'deny')
  assert.equal(guardian.state().deniedCalls, 1)
})

test('gate：critical 等级仍放行轻工具', async () => {
  const win32 = fakeWin32({ memory: { totalMb: 32768, availPhysMb: 500, availCommitMb: 8192, loadPercent: 98 } })
  const guardian = new ResourceGuardian({ config: config(), env: {} })
  guardian.win32 = win32
  const decision = await guardian.gate('read')
  assert.equal(decision.action, 'allow')
})

test('gate：enabled=false 时完全不拦，且不采样', async () => {
  const win32 = fakeWin32({ memory: { totalMb: 32768, availPhysMb: 100, availCommitMb: 100, loadPercent: 99 } })
  const guardian = new ResourceGuardian({ config: config({ enabled: false }), env: {} })
  guardian.win32 = win32
  const decision = await guardian.gate('pwsh')
  assert.equal(decision.action, 'allow')
  assert.equal(guardian.state().samples, 0, 'gate 在关闭时立刻返回，不该顺带采样')
})

test('gate：warn 等级按 warnDelayMs 等待后放行', async () => {
  const win32 = fakeWin32({ memory: { totalMb: 32768, availPhysMb: 1500, availCommitMb: 8192, loadPercent: 95 } })
  const guardian = new ResourceGuardian({ config: config({ warnDelayMs: 30 }), env: {} })
  guardian.win32 = win32
  const started = Date.now()
  const decision = await guardian.gate('pwsh')
  const elapsed = Date.now() - started
  assert.equal(decision.action, 'allow')
  assert.ok(elapsed >= 25, `应至少等待 30ms，实际 ${elapsed}ms`)
  assert.equal(guardian.state().delayedCalls, 1)
})

test('gate：降速等待可被 signal 取消', async () => {
  const win32 = fakeWin32({ memory: { totalMb: 32768, availPhysMb: 1500, availCommitMb: 8192, loadPercent: 95 } })
  const guardian = new ResourceGuardian({ config: config({ warnDelayMs: 5000 }), env: {} })
  guardian.win32 = win32
  const controller = new AbortController()
  const pending = guardian.gate('pwsh', controller.signal)
  controller.abort(new Error('user cancelled'))
  await assert.rejects(pending, /user cancelled/)
})

test('freeze/thaw：记录被冻结的 pid 并可在 dispose 时恢复', async () => {
  const win32 = fakeWin32()
  const guardian = new ResourceGuardian({ config: config(), env: {} })
  guardian.win32 = win32
  assert.equal(guardian.freeze(4242), true)
  assert.deepEqual(guardian.state().frozenPids, [4242])
  await guardian.dispose()
  assert.deepEqual(guardian.state().frozenPids, [])
  assert.ok(win32.calls.some(([name, pid]) => name === 'resume' && pid === 4242))
})

test('迟滞：连续两次越线才真正拦截', async () => {
  const win32 = fakeWin32({ memory: { totalMb: 32768, availPhysMb: 500, availCommitMb: 8192, loadPercent: 98 } })
  const guardian = new ResourceGuardian({
    config: config({ escalateSamples: 2 }),
    env: {},
  })
  guardian.win32 = win32
  assert.equal((await guardian.gate('pwsh')).action, 'allow', '第一次越线还不拦')
  assert.equal((await guardian.gate('pwsh')).action, 'deny', '第二次才拦')
})

test('GradeTracker 与 Guardian 共用同一套迟滞参数', () => {
  const tracker = new GradeTracker({ escalateSamples: 4, recoverSamples: 5 })
  assert.equal(tracker.escalateSamples, 4)
  assert.equal(tracker.recoverSamples, 5)
})

test('预占：重活线抬高只影响重活视角，整机等级与降优先级时机仍按真实读数', async () => {
  // 可用 2600 MB、预占线 2300：原始读数在 normal（> warn 2048），重活线抬到 2300 后
  // 2600 仍高于线 → 也不会被拦。这一条守的是「抬线 ≠ 假装机器更紧张」：
  // 整机等级、降优先级时机都不许被预占带着走。
  const win32 = fakeWin32({ memory: { totalMb: 32768, availPhysMb: 2600, availCommitMb: 8192, loadPercent: 92 } })
  const guardian = new ResourceGuardian({
    config: config({ reserveMemoryMb: 2300, warnDelayMs: 0, priority: 'on-pressure' }),
    env: {},
  })
  guardian.win32 = win32
  await guardian.start()

  assert.equal(guardian.state().grade, 'normal', '整机等级不该被预占抬高')
  assert.equal(win32.state.priority, 0x20, '也就不会因为预占去降优先级')
  assert.equal(guardian.state().heavyGrade, 'normal', '2600 > 线 2300，重活也不该紧张')
  assert.equal((await guardian.gate('pwsh')).action, 'allow')
})

test('预占：线画得比 critical 高时，重活 critical 提前到「原始读数还是 normal」的时候', async () => {
  // 可用 2600、预占线 2600（> critical 1024 也 > warn 2048 之外仍 normal）。
  // 空闲 2600 正好压线 → 重活视角 critical，而整机等级仍是 normal。
  const win32 = fakeWin32({ memory: { totalMb: 32768, availPhysMb: 2600, availCommitMb: 8192, loadPercent: 92 } })
  const guardian = new ResourceGuardian({ config: config({ reserveMemoryMb: 2600 }), env: {} })
  guardian.win32 = win32
  await guardian.start()

  assert.equal(guardian.state().grade, 'normal', '原始读数 2600 > warn 2048')
  const decision = await guardian.gate('pwsh')
  assert.equal(decision.action, 'deny', '空闲正好等于预占线 → 重活停')
  assert.match(decision.reason, /预占线为 2600 MB/)
})

test('预占：轻工具不受重活线影响，照常放行', async () => {
  const win32 = fakeWin32({ memory: { totalMb: 32768, availPhysMb: 2500, availCommitMb: 8192, loadPercent: 94 } })
  const guardian = new ResourceGuardian({ config: config({ reserveMemoryMb: 2600 }), env: {} })
  guardian.win32 = win32
  await guardian.start()
  assert.equal((await guardian.gate('read')).action, 'allow')
  assert.equal((await guardian.gate('write')).action, 'allow')
})

test('预占：两条迟滞链互不打断（后台 tick 与 gate 交替喂不同等级也能升级）', async () => {
  // 这是最容易写错的地方：共用一个 tracker 时，后台每 5 秒喂一次原始等级、
  // 每次 gate 再喂一次重活等级，两者的 pending 不同就会反复清零连击，
  // 表现为「预占开着时 critical 永远不触发」。
  const win32 = fakeWin32({ memory: { totalMb: 32768, availPhysMb: 2600, availCommitMb: 8192, loadPercent: 94 } })
  const guardian = new ResourceGuardian({
    config: config({ reserveMemoryMb: 2600, escalateSamples: 3, recoverSamples: 3 }),
    env: {},
  })
  guardian.win32 = win32
  await guardian.start()

  for (let round = 0; round < 3; round += 1) {
    guardian.tick() // 原始读数正常（2600 > warn），喂的是「重活该升级」那一侧的连击
    await guardian.gate('read')
  }
  const decision = await guardian.gate('pwsh')
  assert.equal(decision.action, 'deny', '连续 3 次重活视角 critical 后必须拦住')
})

test('预占：reserveMemoryMb=0 时行为与未加该选项前完全一致', async () => {
  const win32 = fakeWin32({ memory: { totalMb: 32768, availPhysMb: 2000, availCommitMb: 8192, loadPercent: 94 } })
  const guardian = new ResourceGuardian({ config: config({ reserveMemoryMb: 0 }), env: {} })
  guardian.win32 = win32
  await guardian.start()
  assert.equal(guardian.state().grade, guardian.state().heavyGrade, '不开预占时两条链结果必须相同')
  assert.equal(guardian.state().reserveMb, 0)
  const shifted = guardian.state().heavySnapshot
  assert.equal(shifted.availPhysMb, shifted.availPhysMbBeforeReserve)
})

test('setReserve：改了立刻生效，不等下一轮采样', async () => {
  const win32 = fakeWin32({ memory: { totalMb: 32768, availPhysMb: 2400, availCommitMb: 8192, loadPercent: 93 } })
  const guardian = new ResourceGuardian({ config: config({ reserveMemoryMb: 256 }), env: {} })
  guardian.win32 = win32
  await guardian.start()
  assert.equal(guardian.state().heavySnapshot.availPhysMb, 2144)

  // 面板是 2 秒轮询的：只改字段、等下一轮 tick 才重算的话，用户点完什么都看不见。
  const applied = guardian.setReserve(1500)
  assert.equal(applied, 1500)
  assert.equal(guardian.state().heavySnapshot.availPhysMb, 900, '必须当场重算')
  assert.equal(guardian.state().reserveMb, 1500)
  assert.equal(guardian.state().grade, 'normal', '整机等级仍按原始读数（2400 > warn 2048），不被预占抬高')
  assert.equal(guardian.state().baseReserveMb, 256, '基线要留着，重置时回落用')
})

test('setReserve：预占超过当前空闲时，生效值被夹住并把上限报出来', async () => {
  // 空闲 1.7 GB 想画 2 GB 的线：多出来的 0.3 GB 不存在。夹到空闲而不是照报 2 GB。
  const win32 = fakeWin32({ memory: { totalMb: 32768, availPhysMb: 1700, availCommitMb: 8192, loadPercent: 95 } })
  const guardian = new ResourceGuardian({ config: config({ reserveMemoryMb: 512 }), env: {} })
  guardian.win32 = win32
  await guardian.start()

  guardian.setReserve(2048)
  const state = guardian.state()
  assert.equal(state.reserveCeilingMb, 1700, '上限就是当前空闲')
  assert.equal(state.reserveMb, 1700, '生效值被夹到空闲')
  assert.equal(state.reserveConfiguredMb, 2048, '填的值要留着，面板才能解释「为什么不是 2 GB」')
  assert.equal(state.heavySnapshot.availPhysMb, 0, '夹到空闲后没有剩余')
  assert.equal(guardian.reserveCeiling(8192), 1700, '固定天花板比空闲大时仍取空闲')
})

test('setReserve：非法输入夹到 0，不留下 NaN', async () => {
  const win32 = fakeWin32()
  const guardian = new ResourceGuardian({ config: config({ reserveMemoryMb: 1024 }), env: {} })
  guardian.win32 = win32
  await guardian.start()
  assert.equal(guardian.setReserve(Number.NaN), 0)
  assert.equal(guardian.state().reserveMb, 0)
  assert.equal(guardian.setReserve(-5), 0)
})

test('setReserve：把线抬到当前空闲之上，重活立刻被拦下（不需要重启/重载）', async () => {
  // 空闲 2600：线画到 2600 就是「现在就不许重活再吃」，而整机等级仍是 original normal。
  const win32 = fakeWin32({ memory: { totalMb: 32768, availPhysMb: 2600, availCommitMb: 8192, loadPercent: 92 } })
  const guardian = new ResourceGuardian({
    config: config({ reserveMemoryMb: 0, criticalFreeMemoryMb: 1024 }),
    env: {},
  })
  guardian.win32 = win32
  await guardian.start()
  assert.equal((await guardian.gate('pwsh')).action, 'allow', '不预占时系统还够用')

  guardian.setReserve(2600) // 线 = 当前空闲
  const decision = await guardian.gate('pwsh')
  assert.equal(decision.action, 'deny')
  assert.match(decision.reason, /预占线为 2600 MB/)
})

test('setReserve：重置回基线后，重活重新放行', async () => {
  const win32 = fakeWin32({ memory: { totalMb: 32768, availPhysMb: 2600, availCommitMb: 8192, loadPercent: 92 } })
  const guardian = new ResourceGuardian({
    config: config({ reserveMemoryMb: 0, criticalFreeMemoryMb: 1024 }),
    env: {},
  })
  guardian.win32 = win32
  await guardian.start()
  guardian.setReserve(2600)
  assert.equal((await guardian.gate('pwsh')).action, 'deny')

  guardian.setReserve(guardian.baseReserveMb)
  assert.equal((await guardian.gate('pwsh')).action, 'allow', '回落到基线后重活应当可用')
})

test('start 与 dispose 竞争：init 还没回来就被卸载，不得留下限制', async () => {
  // 真实场景：HMR 热重载恰好落在插件首次加载的窗口里。早先的实现会在 dispose
  // 之后继续往下跑，把优先级/亲和性按上去，而再没有人来撤 —— 「一切可逆」的
  // 承诺在这里断掉。实测过一次（.scratch/probe-dispose-race.mjs）。
  const win32 = fakeWin32()
  const guardian = new ResourceGuardian({ config: config({ priority: 'below-normal' }), env: {} })
  guardian.init = async () => {
    await new Promise((resolve) => setTimeout(resolve, 50))
    guardian.win32 = win32
    return win32
  }

  const starting = guardian.start()
  await new Promise((resolve) => setTimeout(resolve, 10))
  await guardian.dispose()
  await starting

  assert.equal(win32.state.priority, 0x20, '优先级不该被按下去')
  assert.equal(win32.state.affinity, 0b1111_1111n, '亲和性也不该被改')
  assert.deepEqual(
    win32.calls.filter(([name]) => name === 'setPriority' || name === 'setAffinity'),
    [],
    '一次副作用调用都不该留下',
  )
})

// ---------------------------------------------------------------------------
// 0.4.0 预算层：保命集合、并发闸、记账、自检、逃逸文件
// ---------------------------------------------------------------------------

/**
 * 造一份启用 enforce 预算的配置。
 * @param {object} [overrides] 覆盖项。
 * @returns {object} 配置。
 */
function budgetConfig(overrides = {}) {
  return config({
    budgetMode: 'enforce',
    priority: 'unchanged',
    limitCores: 0,
    warnRatePerSec: 0,
    ...overrides,
  })
}

test('observe：不启用预算闸与并发闸，但 0.3.x 的水位线照旧生效', async () => {
  // 这条守的是「observe 到底是什么」这个最容易说错的语义。
  // 它不是「什么都不拦」（那是 enabled=false），而是「不算预算、不加并发闸」——
  // 升级到 observe 不该悄悄拿走用户原本就有的保护，那是行为倒退。
  const win32 = fakeWin32({ memory: { totalMb: 32768, availPhysMb: 8192, availCommitMb: 8192, loadPercent: 25 } })
  const guardian = new ResourceGuardian({
    config: budgetConfig({ budgetMode: 'observe', maxConcurrency: 1, minConcurrency: 1 }),
    env: {},
  })
  guardian.win32 = win32
  await guardian.start()

  // 余量充裕时连开两条重活：enforce 下第二条会被并发闸拦，observe 下必须放行。
  assert.equal((await guardian.gate('pwsh')).action, 'allow')
  const second = await guardian.gate('pwsh')
  assert.equal(second.action, 'allow', 'observe 不加并发闸，第二条重活不该被拦')
  // 在飞仍然照记 —— 但那是**展示用**的（面板要能说「现在有几条重活在跑」），
  // 不参与判定。所以这里断言 2 而不是 0：把记账和判决混在一起是另一个坑。
  assert.equal(guardian.inFlight, 2, 'observe 仍记账（面板要显示在飞），但这些数不参与拦截')

  // 但水位线仍然在：把可用物理调到 critical 线以下，重活必须被拦。
  win32.state.memory = { totalMb: 32768, availPhysMb: 300, availCommitMb: 8192, loadPercent: 99 }
  const denied = await guardian.gate('pwsh')
  assert.equal(denied.action, 'deny', 'observe 只关掉新路径，0.3.x 的 critical 拦截必须还在')
  assert.match(denied.reason, /资源护栏/)
})

test('enabled=false：不拦任何东西，但读数照算（面板还能看出压力）', async () => {
  // 与 observe 的区别要能用一句话说清：
  //   observe     = 新路径关掉，老路径还在（升级后的默认过渡档）
  //   enabled:false = 全部关掉，但采样还在（只是没人拿它做决策）
  const win32 = fakeWin32({ memory: { totalMb: 32768, availPhysMb: 300, availCommitMb: 8192, loadPercent: 99 } })
  const guardian = new ResourceGuardian({ config: budgetConfig({ enabled: false }), env: {} })
  guardian.win32 = win32
  await guardian.start()

  assert.equal((await guardian.gate('pwsh')).action, 'allow', '关掉之后什么都不该拦')
  const state = guardian.state()
  assert.equal(state.snapshot.totalMb, 32768, '采样要继续跑，否则面板会显示成「读不到」')
  assert.equal(state.samples > 0, true)
})

test('保命集合：critical 且预算耗尽时 read/write/send_message 仍然零延迟放行', async () => {
  // 这一条是本插件最重要的不变式。0.3.0 真把 `git status` 拦下过 ——
  // 护栏锁死 harness 比崩溃更严重，因为连「汇报自己被锁住了」都做不到。
  const win32 = fakeWin32({ memory: { totalMb: 32768, availPhysMb: 300, availCommitMb: 8192, loadPercent: 99 } })
  const guardian = new ResourceGuardian({
    config: budgetConfig({ dshMemoryCapMb: 1024, warnDelayMs: 5000 }),
    env: {},
  })
  guardian.win32 = win32
  await guardian.start()

  for (const tool of ['read', 'grep', 'glob', 'write', 'edit', 'todo_write', 'list_agents',
    'send_message', 'ask_user_question', 'interrupt_agent', 'resource_guard']) {
    const decision = await guardian.gate(tool)
    assert.equal(decision.action, 'allow', `${tool} 属于保命集合，任何压力下都必须放行`)
  }
  assert.equal(guardian.delayedCalls, 0, '保命集合也不许被降速')
})

test('并发闸：被拦是因为在飞已满，且排队超时后按「拒绝」返回并写明等了多久', async () => {
  const win32 = fakeWin32({ memory: { totalMb: 32768, availPhysMb: 8192, availCommitMb: 8192, loadPercent: 25 } })
  const guardian = new ResourceGuardian({
    config: budgetConfig({ maxConcurrency: 1, minConcurrency: 1, queueTimeoutMs: 80 }),
    env: {},
  })
  guardian.win32 = win32
  await guardian.start()

  assert.equal((await guardian.gate('pwsh')).action, 'allow', '第一个名额应放行')
  assert.equal(guardian.inFlight, 1)

  const second = await guardian.gate('pwsh')
  assert.equal(second.action, 'deny', '名额已满且排队超时，必须拒绝')
  assert.equal(second.queued, true, '要标记这是「排队等不到」而不是「等级不够」')
  assert.ok(second.waitedMs >= 60, `要报出实际等了多久，实际 ${second.waitedMs}`)
  assert.match(second.reason, /排队/)
  assert.match(second.reason, /在飞 1/)

  guardian.releaseSlot()
  assert.equal((await guardian.gate('pwsh')).action, 'allow', '名额放出来后应立刻可用')
})

test('并发记账：releaseSlot 无条件减，且减到 0 就不再往下走（不会变成负数）', () => {
  const guardian = new ResourceGuardian({ config: budgetConfig(), env: {} })
  guardian.inFlight = 1
  assert.equal(guardian.releaseSlot(), 0)
  assert.equal(guardian.releaseSlot(), 0, '多减一次也不能变成 -1，否则并发闸会把「负在飞」当成有余额')
})

test('同因去重：一次扇出的 10 条拒绝只算一次事故（面板不该显示 10 次）', async () => {
  const win32 = fakeWin32({ memory: { totalMb: 32768, availPhysMb: 300, availCommitMb: 8192, loadPercent: 99 } })
  const guardian = new ResourceGuardian({ config: budgetConfig({ dshMemoryCapMb: 1024 }), env: {} })
  guardian.win32 = win32
  await guardian.start()

  for (let i = 0; i < 10; i += 1) await guardian.gate('pwsh')
  assert.equal(guardian.deniedCalls, 1, '同一个冷却窗口内的连续拒绝只计一次')

  // 冷却过去后再拒一次，才该是第二次事故。
  guardian.lastDenyAt = Date.now() - 60_000
  await guardian.gate('pwsh')
  assert.equal(guardian.deniedCalls, 2)
})

test('逃逸文件：存在即只观测（任意重活放行），删掉立刻恢复强制', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rg-safe-'))
  const win32 = fakeWin32({ memory: { totalMb: 32768, availPhysMb: 300, availCommitMb: 8192, loadPercent: 99 } })
  const guardian = new ResourceGuardian({
    config: budgetConfig({ dshMemoryCapMb: 1024, escapeFile: 'rampart.safe' }),
    log: () => {},
    env: { DSH_PROFILE_DIR: dir },
  })
  guardian.win32 = win32
  await guardian.start()

  assert.equal((await guardian.gate('pwsh')).action, 'deny', '没有逃逸文件时按预算拦')

  writeFileSync(join(dir, 'rampart.safe'), '', 'utf8')
  assert.equal((await guardian.gate('pwsh')).action, 'allow', '逃逸文件存在时必须放手')
  assert.equal(guardian.state().escapes.safeMode, true, '读数里要如实报安全模式')

  rmSync(join(dir, 'rampart.safe'), { force: true })
  assert.equal((await guardian.gate('pwsh')).action, 'deny', '删掉逃逸文件立刻恢复强制')
})

test('矛盾自检：等级说 critical 但读数宽松时降级为只延迟不拒绝', async () => {
  // 阈值写错（提交量门槛配成 9.5 GB，而本机提交量常年 8 GB）的现场：
  // 内存明明宽松，等级却恒为 critical。没有自检的话，护栏会永久拦下所有重活，
  // 用户只能重启 —— 这正是「护栏自己把 harness 锁死」的那类故障。
  const win32 = fakeWin32({ memory: { totalMb: 32768, availPhysMb: 8192, availCommitMb: 8192, loadPercent: 25 } })
  const guardian = new ResourceGuardian({
    config: budgetConfig({
      warnCommitMb: 9500,
      criticalCommitMb: 9000,
      escalateSamples: 1,
      recoverSamples: 1,
      queueTimeoutMs: 0,
    }),
    log: () => {},
    env: {},
  })
  guardian.win32 = win32
  await guardian.start()
  assert.equal(guardian.combinedGrade, 'critical', '前提：瞬时等级确实是 critical')

  for (let i = 0; i < 6; i += 1) {
    await guardian.gate('read')
    guardian.tick()
  }
  assert.equal(guardian.state().escapes.selfCheckOpen, true, '连续三次矛盾后必须开自检')
  assert.equal(guardian.effectiveGrade(), 'warn', '自检打开后 critical 降为 warn（只延迟）')

  const decision = await guardian.gate('pwsh')
  assert.equal(decision.action, 'allow', '自检打开后不再直接拒绝（warn 且 denyHeavyOnWarn=false 时只延迟）')
})

test('矛盾自检：压力真的上来就关掉自检，恢复强制（不能永久废掉护栏）', async () => {
  const win32 = fakeWin32({ memory: { totalMb: 32768, availPhysMb: 8192, availCommitMb: 8192, loadPercent: 25 } })
  const guardian = new ResourceGuardian({
    config: budgetConfig({
      warnCommitMb: 9500,
      criticalCommitMb: 9000,
      escalateSamples: 1,
      recoverSamples: 1,
      queueTimeoutMs: 0,
    }),
    log: () => {},
    env: {},
  })
  guardian.win32 = win32
  await guardian.start()
  for (let i = 0; i < 6; i += 1) {
    await guardian.gate('read')
    guardian.tick()
  }
  assert.equal(guardian.state().escapes.selfCheckOpen, true)

  // 内存真的掉到 warn 线以下：宽松证据消失，自检必须关闭。
  win32.state.memory = { totalMb: 32768, availPhysMb: 1200, availCommitMb: 8192, loadPercent: 96 }
  guardian.tick()
  guardian.tick()
  assert.equal(guardian.state().escapes.selfCheckOpen, false, '真紧张时必须恢复强制')
})
