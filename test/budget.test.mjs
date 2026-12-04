/**
 * 预算层纯函数的单测。
 *
 * 这一层的每个函数都决定「一次工具调用放不放行」，算错的后果是两种极端：
 * 要么放行过多（机器被压死），要么拒绝过多（harness 被锁死）。
 * 所以每条断言都把输入钉死，不跟本机读数走 —— 跟着环境走的验收会随机通过。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  BUDGET_DEFAULTS,
  TokenBucket,
  budgetOf,
  concurrencyOf,
  rateOf,
  trendGrade,
  trendOf,
  worseGrade,
  worstOf,
} from '../lib/budget.js'

/**
 * 造一份最小配置。
 * @param {object} [overrides] 覆盖项。
 * @returns {object} 配置。
 */
function config(overrides = {}) {
  return { ...BUDGET_DEFAULTS, ...overrides }
}

test('worseGrade / worstOf：按序数取更差的那个，warn+critical 必须是 critical', () => {
  assert.equal(worseGrade('normal', 'warn'), 'warn')
  assert.equal(worseGrade('critical', 'warn'), 'critical')
  assert.equal(worseGrade('normal', 'normal'), 'normal')
  assert.equal(worstOf(['normal', 'warn', 'critical']), 'critical')
  assert.equal(worstOf([]), 'normal')
  assert.equal(worstOf(['normal', 'normal']), 'normal')
})

test('budgetOf：用户设了上限就按上限，没设就按系统余量推导', () => {
  const snapshot = { totalMb: 32768 }
  const derived = budgetOf({ config: config({ dshMemoryCapMb: 0 }), snapshot, treeCommitMb: 2048 })
  // 32768 × 0.35 = 11468.8 → 11469；预算 = 32768 - 11469 = 21299
  assert.equal(derived.systemReserveMb, 11469)
  assert.equal(derived.memoryMb, 21299)
  assert.equal(derived.headroomMb, 21299 - 2048)
  assert.equal(derived.unset, true, '0 表示「没设上限」，面板要说清这是推导值')

  const explicit = budgetOf({ config: config({ dshMemoryCapMb: 8192 }), snapshot, treeCommitMb: 2048 })
  assert.equal(explicit.memoryMb, 8192, '8 GB 小于系统余量允许的 21 GB，按用户的 8 GB')
  assert.equal(explicit.cappedBySystem, false)
  assert.equal(explicit.unset, false)
})

test('budgetOf：用户填的上限超过系统余量时必须夹住，并且如实标记', () => {
  const result = budgetOf({ config: config({ dshMemoryCapMb: 24576 }), snapshot: { totalMb: 32768 } })
  assert.equal(result.memoryMb, 21299, '24 GB 超过「总量 − 系统余量」，只能给 21.3 GB')
  assert.equal(result.cappedBySystem, true, '不标记的话用户会以为 24 GB 生效了')
})

test('budgetOf：headroom 允许为负（已超预算要能被看见，不能夹成 0）', () => {
  const result = budgetOf({
    config: config({ dshMemoryCapMb: 4096 }),
    snapshot: { totalMb: 32768 },
    treeCommitMb: 6000,
  })
  assert.equal(result.headroomMb, -1904, '负余量是「已超 1.9 GB」这个事实，夹成 0 会骗人')
})

test('budgetOf：读不到总量时不把预算算成 0（纯观测环境不该报越线）', () => {
  const result = budgetOf({ config: config({ dshMemoryCapMb: 0 }), snapshot: { totalMb: 0 } })
  assert.equal(result.memoryMb, 0)
  assert.equal(result.headroomMb, 0)
  assert.equal(result.cappedBySystem, false, '总量未知时说「被系统夹了」是假话')
})

test('concurrencyOf：maxConcurrency=0 是「不介入」而不是「不许跑」', () => {
  const result = concurrencyOf({
    grade: 'normal',
    budget: { memoryMb: 8192, headroomMb: 6000 },
    config: config({ maxConcurrency: 0 }),
  })
  assert.equal(result.effective, null, 'null = 别管我；0 = 不许跑，两者不能混')
  assert.equal(result.gated, false)
})

test('concurrencyOf：按余量除以单活成本收窄，并夹在 [min, max]', () => {
  const budget = { memoryMb: 8192, headroomMb: 6000 }
  const wide = concurrencyOf({ grade: 'normal', budget, config: config({ heavyCostMb: 512 }) })
  assert.equal(wide.byMemory, 4, '6000/512 = 11，被 max 4 夹住')
  assert.equal(wide.effective, 4)

  const tight = concurrencyOf({ grade: 'warn', budget: { memoryMb: 8192, headroomMb: 1400 }, config: config() })
  assert.equal(tight.byMemory, 2, '1400/512 = 2')
  assert.equal(tight.effective, 2)

  // 再低一档：1100 MB 只够两条，但下面余量闸的 1024 MB 线仍然通过。
  const tighter = concurrencyOf({ grade: 'warn', budget: { memoryMb: 8192, headroomMb: 1100 }, config: config() })
  assert.equal(tighter.byMemory, 2)
})

test('concurrencyOf：critical 一律 0 —— 此时排队等不到，必须直接拒绝', () => {
  const result = concurrencyOf({ grade: 'critical', budget: { memoryMb: 8192, headroomMb: 7000 }, config: config() })
  assert.equal(result.effective, 0)
  assert.equal(result.reason, 'critical')
})

test('concurrencyOf：整机 CPU 高时收窄到下限，超过 critical 线直接到 min', () => {
  const budget = { memoryMb: 8192, headroomMb: 8000 }
  const warm = concurrencyOf({ grade: 'normal', budget, config: config(), cpuPercent: 72 })
  assert.equal(warm.byCpu, 2, 'warn 线以上的 4 条收到一半')
  assert.equal(warm.effective, 2)

  const hot = concurrencyOf({ grade: 'normal', budget, config: config(), cpuPercent: 90 })
  assert.equal(hot.byCpu, 1)
  assert.equal(hot.reason, 'cpu')
})

test('concurrencyOf：dshCpuPercent 只看 DSH 自己，别人忙不该算到我们头上', () => {
  const budget = { memoryMb: 8192, headroomMb: 8000 }
  // 整机 30%（不热），但 DSH 自己占 50% 且预算 40% → 到下限。
  const result = concurrencyOf({
    grade: 'normal',
    budget,
    config: config({ dshCpuPercent: 40 }),
    cpuPercent: 30,
    dshCpuPercent: 50,
  })
  assert.equal(result.byCpu, 1)
})

test('concurrencyOf：余量连「一条重活 + 下一次采样」都不够时，一条也不放', () => {
  // heavyCost 512 / headroomFloor 1024 → 需要 1024 MB 余量才准放第一条。
  const budget = { memoryMb: 8192, headroomMb: 400 }
  const result = concurrencyOf({ grade: 'normal', budget, config: config() })
  assert.equal(result.effective, 0, '剩 400 MB 时放行一条 512 MB 的重活就是赌博')
  assert.equal(result.reason, 'headroom')
  assert.equal(result.heavyAllowed, false)
})

test('concurrencyOf：已超预算时标记 over-budget（与「刚好用完」区分开）', () => {
  const result = concurrencyOf({ grade: 'warn', budget: { memoryMb: 8192, headroomMb: -300 }, config: config() })
  assert.equal(result.effective, 0)
  assert.equal(result.reason, 'over-budget')
})

test('concurrencyOf：headroomFloorMb=0 时不该变成「永不拦」的魔数', () => {
  // 用户明确只想要 heavyCost 那条线：余量 400 < 512 仍然要拦。
  const result = concurrencyOf({
    grade: 'normal',
    budget: { memoryMb: 8192, headroomMb: 400 },
    config: config({ headroomFloorMb: 0 }),
  })
  assert.equal(result.effective, 0, 'floor=0 不等于「关掉余量闸」')
})

test('concurrencyOf：余量够一条时按 min 放行，不会因为除法算出 0', () => {
  const result = concurrencyOf({
    grade: 'normal',
    budget: { memoryMb: 8192, headroomMb: 1100 },
    config: config(),
  })
  assert.equal(result.byMemory, 2, '1100/512 = 2')
  assert.ok(result.effective >= 1)
})

test('rateOf：normal 不限，warn 限速，critical 归零', () => {
  assert.equal(rateOf('normal').perSecond, null)
  assert.equal(rateOf('critical').perSecond, 0)
  const warn = rateOf('warn', { warnRatePerSec: 2, warnBurst: 3 })
  assert.equal(warn.perSecond, 2)
  assert.equal(warn.burst, 3)
})

test('rateOf：warnRatePerSec=0 是「关掉限速」而不是「禁掉重活」', () => {
  // 这套配置里 0 一律表示「关闭」（与 warnCommitMb: 0 同一约定）。
  // 把 0 当成「一秒放 0 条」，会让用户在 warn 时把重活全禁掉，却以为自己关了限速。
  assert.equal(rateOf('warn', { warnRatePerSec: 0 }).perSecond, null)
  assert.equal(rateOf('warn', { warnRatePerSec: -1 }).perSecond, null)
  assert.equal(rateOf('critical', { warnRatePerSec: 0 }).perSecond, 0, 'critical 仍然是硬性归零')
})

test('trendOf：用首尾斜率算下降速度，窗口外的旧样本不参与', () => {
  const now = 1_000_000
  const samples = [
    { at: now - 60_000, treeCommitMb: 1000 }, // 窗口外
    { at: now - 20_000, treeCommitMb: 2000 },
    { at: now - 10_000, treeCommitMb: 2600 },
    { at: now, treeCommitMb: 3200 },
  ]
  const trend = trendOf(samples, 20_000)
  // 窗口内：(3200 - 2000) / 20s = 60 MB/s → 3600 MB/min
  assert.equal(trend.dropMbPerMin, 3600)
  assert.equal(trend.used, 3, '窗口外的样本被排除')
})

test('trendOf：样本不足或时间倒流时给 0，不抛错', () => {
  assert.equal(trendOf([]).dropMbPerMin, 0)
  assert.equal(trendOf([{ at: 1, treeCommitMb: 1 }]).dropMbPerMin, 0)
  assert.equal(trendOf([{ at: 5, treeCommitMb: 10 }, { at: 1, treeCommitMb: 99 }]).dropMbPerMin, 0)
})

test('trendOf：没有整树读数时退回整机可用物理内存', () => {
  const now = 1_000_000
  const trend = trendOf([
    { at: now - 10_000, availPhysMb: 6000 },
    { at: now, availPhysMb: 5000 },
  ], 20_000)
  assert.equal(trend.dropMbPerMin, 6000, '10 秒掉 1000 MB → 6000 MB/min')
})

test('trendOf：窗口里混着「有/没有整树读数」时不许混算两种量纲', () => {
  // 真事故（真机验证脚本抓到的）：第一轮 tick 拿不到整树提交量（CPU 是差值量，
  // 要两次采样），于是首点 -availPhys、末点 treeCommit，两个不同的量相减，
  // 算出 289,971 MB/min，等级直接 critical → 并发归零 → 所有重活被拒。
  // 一个量纲错误就能让护栏自己把 harness 关掉，所以这条断言必须存在。
  const now = 1_000_000
  const trend = trendOf([
    { at: now - 1200, availPhysMb: 5000 },                  // 没有 treeCommitMb
    { at: now, availPhysMb: 5000, treeCommitMb: 2 },        // 有，但只有 2 MB
  ], 20_000)
  assert.ok(Math.abs(trend.dropMbPerMin) < 1000,
    `混合量纲必须整段退回可用物理口径，不能报出 289971 这种数，实际 ${trend.dropMbPerMin}`)
  assert.equal(trend.dropMbPerMin, 0, '两点的可用物理没变，就该是 0')
})

test('trendOf：全部点都有整树读数时才用整树口径', () => {
  const now = 1_000_000
  const trend = trendOf([
    { at: now - 10_000, availPhysMb: 9000, treeCommitMb: 1000 },
    { at: now, availPhysMb: 8000, treeCommitMb: 1500 },
  ], 20_000)
  assert.equal(trend.dropMbPerMin, 3000, 'DSH 自己 10 秒涨 500 MB → 3000 MB/min')
})

test('trendGrade：只有掉得快才算数，涨回去不给奖励', () => {
  const config = { trendDropMbPerMin: 512 }
  assert.equal(trendGrade({ dropMbPerMin: 0 }, config), 'normal')
  assert.equal(trendGrade({ dropMbPerMin: 600 }, config), 'warn')
  assert.equal(trendGrade({ dropMbPerMin: 2000 }, config), 'critical')
  assert.equal(trendGrade({ dropMbPerMin: -5000 }, config), 'normal', '回涨不降级')
  assert.equal(trendGrade({ dropMbPerMin: 99999 }, { trendDropMbPerMin: 0 }), 'normal', '0 = 关闭')
})

test('TokenBucket：perSecond=null 时无限放行', () => {
  const bucket = new TokenBucket({ perSecond: null })
  for (let i = 0; i < 100; i += 1) assert.equal(bucket.take().ok, true)
})

test('TokenBucket：按时间补令牌，补不满时给出重试等待', () => {
  let now = 0
  const bucket = new TokenBucket({ perSecond: 2, burst: 2, now })
  assert.equal(bucket.take(now).ok, true)
  assert.equal(bucket.take(now).ok, true)
  const denied = bucket.take(now)
  assert.equal(denied.ok, false)
  assert.equal(denied.retryAfterMs, 500, '2 条/秒，缺 1 个令牌要等 500ms')

  now += 500
  assert.equal(bucket.take(now).ok, true, '等够了就放行')
})

test('TokenBucket：perSecond=0 时永远拒绝（critical 只放行保命集合）', () => {
  const bucket = new TokenBucket({ perSecond: 0, burst: 1 })
  assert.equal(bucket.take(0).ok, false)
})

test('TokenBucket：改参数不把已攒的令牌清掉（否则等级刚变就假拒绝）', () => {
  const bucket = new TokenBucket({ perSecond: 1, burst: 5, now: 0 })
  bucket.configure(1, 3)
  assert.equal(bucket.tokens, 3, '被夹到新容量，但不清零')
})

test('concurrencyOf：DSH 自己的 CPU 预算在 80% 时先收窄，到线才归零（不许断崖）', () => {
  // 早先只有「到线就归零」一条，实测出来是这样的断崖：
  //   DSH 44% / 上限 45% → 等级 normal，并发满额
  //   DSH 45% / 上限 45% → 等级 critical，并发 0
  // 而 44% 那一点上再并发两条 CPU 密集 pwsh 就足以越过 45% —— 护栏在最该收窄的
  // 时刻什么都没做，然后一次把闸门关死。现在补一条与 `cpuGradeOf` 同源的 80% 规则。
  const cfg = config({ dshCpuPercent: 45, maxConcurrency: 4, minConcurrency: 1 })
  const budget = { memoryMb: 6144, headroomMb: 4500 }

  const idle = concurrencyOf({ grade: 'normal', budget, config: cfg, cpuPercent: 20, dshCpuPercent: 10 })
  assert.equal(idle.effective, 4, '预算用不到八成时不收窄')

  const warm = concurrencyOf({ grade: 'warn', budget, config: cfg, cpuPercent: 40, dshCpuPercent: 37 })
  assert.equal(warm.effective, 2, '吃到预算八成时先收窄到一半，而不是继续满额')
  assert.equal(warm.reason, 'cpu-warm', '要说清这是「渐紧」而不是「到底了」')

  const hot = concurrencyOf({ grade: 'critical', budget, config: cfg, cpuPercent: 50, dshCpuPercent: 45 })
  assert.equal(hot.effective, 0, '到线才归零')
  assert.equal(hot.reason, 'critical')
})

test('concurrencyOf：渐紧那一档有名字，不与「CPU 到底」混成一个 reason', () => {
  // `cpu` 表示「因为 CPU 到硬线所以归零」，`cpu-warm` 表示「还有名额但先少放一半」。
  // 混成一个，面板就没法告诉用户「该等一等」还是「该换轻活」。
  const cfg = config({ dshCpuPercent: 45, maxConcurrency: 4, minConcurrency: 2 })
  const warm = concurrencyOf({
    grade: 'normal',
    budget: { memoryMb: 6144, headroomMb: 4500 },
    config: cfg,
    cpuPercent: 10,
    dshCpuPercent: 40,
  })
  assert.equal(warm.effective, 2, 'minConcurrency 是 2，收窄也不能低于它')
  assert.equal(warm.reason, 'cpu-warm')
  assert.notEqual(warm.reason, 'cpu')
})
