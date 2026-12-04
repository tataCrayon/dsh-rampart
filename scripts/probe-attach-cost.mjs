/**
 * M0-P4：监工每 `refreshMs` 重扫一遍全表做 `IsProcessInJob`，自己会吃掉多少 CPU？
 *
 * ## 为什么这条能改方案
 *
 * 监工的职责是「把 DSH 后来冒出来的进程补进外层 Job」，靠的是定期全表枚举 +
 * 逐个 `IsProcessInJob`。本机整表 400+ 进程，每个进程要 `OpenProcess` + 查 + `CloseHandle`，
 * 这是**三次 syscall**。如果一轮要 30 ms，那 3 秒一次就是 1% 单核；8 窗口同时看面板
 * 还会再乘 —— 一个「防卡死」的组件不能自己先把机器拖慢。
 *
 * 量三件事：
 *   1. 一轮全表 `IsProcessInJob` 的墙钟耗时（分布：中位 / p95 / 最大）；
 *   2. 只查「同名进程家族」时能省多少（DSH 整树通常只有 6~10 个进程）；
 *   3. 拉长 `refreshMs` 对覆盖率的影响（量化「覆盖率 vs 开销」这条曲线）。
 *
 * 用法：node scripts/probe-attach-cost.mjs
 */

import os from 'node:os'
import { inJob, listProcesses, loadBindings } from './probe-lib.mjs'

const api = await loadBindings()
const ROUNDS = 30
const IMAGE = 'DeepSeek Harness.exe'

/**
 * 跑一轮并计时。
 * @param {() => number} work 待测工作，返回处理了多少项。
 * @returns {{ms: number, items: number}} 读数。
 */
function timeOnce(work) {
  const started = process.hrtime.bigint()
  const items = work()
  const ms = Number(process.hrtime.bigint() - started) / 1e6
  return { ms, items }
}

/**
 * 汇总一组读数。
 * @param {number[]} samples 毫秒样本。
 * @returns {{median: number, p95: number, max: number, min: number}} 分位。
 */
function summarize(samples) {
  const sorted = [...samples].sort((left, right) => left - right)
  const at = (fraction) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * fraction))]
  return {
    min: sorted[0],
    median: at(0.5),
    p95: at(0.95),
    max: sorted[sorted.length - 1],
  }
}

/**
 * 格式化成一行。
 * @param {string} label 标签。
 * @param {{min: number, median: number, p95: number, max: number}} stats 分位。
 * @param {string} extra 附加说明。
 * @returns {string} 一行文本。
 */
function line(label, stats, extra = '') {
  return `  ${label.padEnd(26)} 中位 ${stats.median.toFixed(2)} ms  p95 ${stats.p95.toFixed(2)} ms  最大 ${stats.max.toFixed(2)} ms  ${extra}`
}

const processes = listProcesses(api)
const sameImage = processes.filter((item) => item.name === IMAGE)
console.log(`当前整表 ${processes.length} 个进程，其中 ${IMAGE} 家族 ${sameImage.length} 个`)
console.log(`逻辑核 ${os.cpus().length}\n`)

// ---------- 1. 全表 IsProcessInJob（不带 job 句柄 = 查「任意 Job」） ----------
const allSamples = []
let allItems = 0
for (let round = 0; round < ROUNDS; round += 1) {
  const { ms, items } = timeOnce(() => {
    let count = 0
    for (const item of listProcesses(api)) {
      inJob(api, item.pid)
      count += 1
    }
    return count
  })
  allSamples.push(ms)
  allItems += items
}

// ---------- 2. 只查同名家族（DSH 整树的实际规模） ----------
const familySamples = []
for (let round = 0; round < ROUNDS; round += 1) {
  const { ms } = timeOnce(() => {
    for (const item of listProcesses(api)) {
      if (item.name === IMAGE) inJob(api, item.pid)
    }
    return sameImage.length
  })
  familySamples.push(ms)
}

// ---------- 3. 纯枚举（不含 IsProcessInJob），把成本拆开 ----------
const enumSamples = []
for (let round = 0; round < ROUNDS; round += 1) {
  const { ms } = timeOnce(() => listProcesses(api).length)
  enumSamples.push(ms)
}

const all = summarize(allSamples)
const family = summarize(familySamples)
const enumerating = summarize(enumSamples)

console.log('=== 读数 ===')
console.log(line('全表 IsProcessInJob', all, `（${Math.round(allItems / ROUNDS)} 项/轮）`))
console.log(line('只查同名家族', family, `（${sameImage.length} 项/轮）`))
console.log(line('纯 Toolhelp 枚举', enumerating, '（成本下限）'))

const overheadPerRound = all.median
const refreshMs = 3000
const cores = os.cpus().length
const steadyPercent = (overheadPerRound / refreshMs / cores) * 100
console.log('\n=== 结论 ===')
console.log(`  3 秒一轮全表重扫的常驻成本：${overheadPerRound.toFixed(2)} ms / ${refreshMs} ms = 单核的 ${((overheadPerRound / refreshMs) * 100).toFixed(2)}%，整机的 ${steadyPercent.toFixed(4)}%`)
console.log(`  只查同名家族可降到：${family.median.toFixed(2)} ms / 轮（${((family.median / all.median) * 100).toFixed(0)}% 的全表成本）`)
console.log(`  枚举本身占了 ${((enumerating.median / all.median) * 100).toFixed(0)}%，剩下的是逐个 OpenProcess/查询`)

if (steadyPercent < 0.05) {
  console.log('RESULT: A — 全表重扫可以每 3 秒做，成本可忽略（< 整机 0.05%）')
} else if (steadyPercent < 0.5) {
  console.log('RESULT: B — 全表重扫可接受但要省：优先只扫同名家族，全表扫描降频到 15~30 秒')
} else {
  console.log('RESULT: C — 全表重扫太贵，监工必须改成「只扫同名家族 + 事件补扫」')
}
