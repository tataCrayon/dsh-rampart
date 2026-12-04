/**
 * 真机带护栏跑一遍：验证 0.4.0 的 CPU 采样、预算推导、并发闸在真实宿主里成立。
 *
 * 与 `test/*.test.mjs` 的分工：那边的 win32 是假的（只证逻辑），
 * 这边用真的 `dsh-win32-process`（证「真的能读到数」）。两条缺一不可 ——
 * 上一版就有过单测全绿但真机 `sampleTree` 返回空表的情况（x64 偏移写错）。
 */

import assert from 'node:assert/strict'

import { ResourceGuardian } from '../lib/guardian.js'
import { DEFAULTS } from '../lib/config.js'
import { describeState } from '../lib/pressure.js'
import { loadWin32 } from '../lib/win32.js'

const win32 = await loadWin32({})
if (!win32.available) {
  console.log(`跳过：Win32 能力不可用（${win32.error}）`)
  process.exit(0)
}

/**
 * 造一份启用预算的可配置护栏。
 * @param {object} overrides 配置覆盖。
 * @returns {ResourceGuardian} 护栏。
 */
function makeGuardian(overrides) {
  return new ResourceGuardian({
    config: { ...DEFAULTS, budgetMode: 'enforce', ...overrides },
    log: () => {},
    env: {},
  })
}

const guardian = makeGuardian({})
guardian.win32 = win32

// 第一次 tick 只建立 CPU 差值基准（`computeCpu` 需要两份读数）。
guardian.tick()
assert.equal(guardian.state().cpuKnown, false, '第一轮拿不到 CPU 差值，必须如实报 known=false')

await new Promise((resolve) => setTimeout(resolve, 1200))
guardian.tick()

const state = guardian.state()
console.log(`CPU: 整机 ${state.cpuPercent}% / DSH ${state.dshCpuPercent}%（known=${state.cpuKnown}, 等级 ${state.cpuGrade}）`)
console.log(`预算: 用 ${state.budget.usedMb} / ${state.budget.memoryMb} MB（系统留 ${state.budget.systemReserveMb}，未设上限=${state.budget.unset}）`)
console.log(`并发: 生效 ${state.concurrency.effective}（内存侧 ${state.concurrency.byMemory} / CPU 侧 ${state.concurrency.byCpu} / 上限 ${state.concurrency.max}），在飞 ${state.concurrency.inFlight}`)
console.log(`趋势: ${state.trend.dropMbPerMin} MB/min（用 ${state.trend.used} 个样本）`)
console.log(`摘要: ${describeState(state)}`)

assert.equal(state.cpuKnown, true, '第二轮必须拿到 CPU 读数')
assert.ok(state.cpuPercent >= 0 && state.cpuPercent <= 100, `整机 CPU 应在 0~100，实际 ${state.cpuPercent}`)
assert.ok(state.dshCpuPercent >= 0 && state.dshCpuPercent <= 100, `DSH 占比应在 0~100，实际 ${state.dshCpuPercent}`)
assert.ok(state.budget.memoryMb > 0, '预算必须推导出正数')
assert.ok(state.budget.usedMb > 0, '整树提交量必须 > 0（读不到就是偏移量又写错了）')
assert.ok(state.trend.dropMbPerMin < 60_000,
  `趋势不能是荒谬值（量纲混算过：289971 MB/min）。实际 ${state.trend.dropMbPerMin}`)
assert.match(describeState(state), /等级/, '摘要必须能生成（字段齐全）')

// 并发闸的记账：放行时 +1，释放时 -1。漏减会让它永久卡住。
const before = guardian.inFlight
const decision = await guardian.gate('pwsh')
assert.equal(decision.action, 'allow', `当前压力正常，pwsh 应放行，实际 ${decision.reason ?? ''}`)
assert.equal(guardian.inFlight, before + 1, '放行必须记在飞')
guardian.releaseSlot()
assert.equal(guardian.inFlight, before, '释放必须减回去')

// 保命集合在同样条件下必须零延迟放行，且**不**占并发名额。
const lifelineBefore = guardian.inFlight
for (const tool of ['read', 'write', 'todo_write', 'send_message', 'resource_guard', 'interrupt_agent']) {
  const result = await guardian.gate(tool)
  assert.equal(result.action, 'allow', `${tool} 属于保命集合，永不被拦`)
}
assert.equal(guardian.inFlight, lifelineBefore, '保命集合不占重活名额')

// 严重越预算时必须拒绝，且原因里带预算读数与下一步动作。
const starved = makeGuardian({ dshMemoryCapMb: 1 })
starved.win32 = win32
starved.tick()
await new Promise((resolve) => setTimeout(resolve, 60))
starved.tick()
const denied = await starved.gate('pwsh')
assert.equal(denied.action, 'deny', `预算 1 MB 时重活必须被拒，实际放行`)
assert.match(denied.reason, /资源护栏/)
assert.match(denied.reason, /MB/, '原因里必须带读数')
assert.match(denied.reason, /轻量动作|收尾|resource_guard/, '原因里必须带下一步动作')

console.log('---')
console.log('RESULT: PASS — 真机 CPU 采样、预算推导、并发记账、保命集合短路、越预算拒绝全部成立')
await guardian.dispose()
await starved.dispose()
