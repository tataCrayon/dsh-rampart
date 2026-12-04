/**
 * M0 被观测进程：模拟「DSH 的工具子进程」，然后吃内存 / 跑固定工作量。
 *
 * 由 `probe-nested-job.mjs` / `probe-cpu-rate.mjs` spawn，**不直接运行**。
 * 结论落盘而不是返回：撞上 Job 限额的表现是进程直接死掉（Node 报
 * `FATAL ERROR: Committing semi space failed`，退出码 134），没有返回值可读。
 *
 * 用法：node probe-m0-child.mjs <noinner|inner|busy> <reportPath> <goFile>
 */
import { existsSync, writeFileSync } from 'node:fs'
import { createJob, inJob, joinJob, loadBindings } from './probe-lib.mjs'

const mode = process.argv[2]
const report = process.argv[3]
const goFile = process.argv[4]

const api = await loadBindings()

const state = {
  mode,
  pid: process.pid,
  inAnyJobBefore: inJob(api, process.pid),
  innerJobAssigned: false,
  inAnyJobAfter: false,
  allocMb: 0,
  busyMs: 0,
  crashed: false,
}

if (mode === 'inner') {
  // 复刻 dsh-subprocess-local 的工具子进程：私有 Job + KILL_ON_JOB_CLOSE + 整树内存上限。
  // 句柄故意不关 —— KILL_ON_JOB_CLOSE 要一直生效，这也是 DSH runner 的做法。
  const inner = createJob(api, { killOnClose: true, jobMemoryMb: 4096 })
  state.innerJobAssigned = joinJob(api, inner, process.pid) !== 'failed'
}

state.inAnyJobAfter = inJob(api, process.pid)
writeFileSync(`${report}.ready`, JSON.stringify(state))

// 等父进程把它塞进外层 Job，再开始施压
const deadline = Date.now() + 20_000
while (!existsSync(goFile) && Date.now() < deadline) {
  await new Promise((resolve) => setTimeout(resolve, 50))
}

if (mode === 'busy') {
  // 工作量可用环境变量放大：短突发量不出「硬上限是否收敛」，需要跑够几个调度周期
  const iterations = Number(process.env.RAMPART_BUSY_ITERATIONS ?? 3e8)
  const started = Date.now()
  const cpuStarted = process.cpuUsage()
  let acc = 0
  for (let index = 0; index < iterations; index += 1) acc += Math.sqrt(index)
  const cpu = process.cpuUsage(cpuStarted)
  state.busyMs = Date.now() - started
  // 自己报到 CPU 时间（user + system），父探针用它算「实际用了几核」
  state.cpuMs = (cpu.user + cpu.system) / 1000
  state.acc = Math.round(acc)
  writeFileSync(report, JSON.stringify(state))
  process.exit(0)
}

// 吃内存：每 64 MB 落盘一次，崩了也知道吃到哪一块
const chunks = []
try {
  for (let index = 0; index < 40; index += 1) {
    chunks.push(Buffer.alloc(64 * 1024 * 1024, 1))
    state.allocMb = (index + 1) * 64
    writeFileSync(report, JSON.stringify(state))
  }
} catch (error) {
  state.crashed = true
  state.error = String(error)
  writeFileSync(report, JSON.stringify(state))
  process.exit(3)
}

state.chunks = chunks.length
writeFileSync(report, JSON.stringify(state))
process.exit(0)
