/**
 * 实测 Job Object 的 CPU 限额语义（PLAN-0.4.0 §7 的 P1 / P2 / P3）。
 *
 * 三个问题，每个都只能用测量回答，不能靠文档推断：
 *
 *   P2  `JOBOBJECT_CPU_RATE_CONTROL_INFORMATION` 的 `CpuRate` 是「整机百分比」
 *       还是「单核百分比」？本机 24 逻辑核，1% 在两种口径下差 24 倍。
 *   P1  事后 `AssignProcessToJobObject` 附加到**已在运行**的进程是否生效。
 *   P3  工具子进程被 DSH 放进**自己的私有 Job**（`KILL_ON_JOB_CLOSE`）后，外层再套一个
 *       带 CPU 限额的 Job 还能不能约束它？不能的话，「整树 CPU 上限」就是假的。
 *
 * 判据统一用「固定墙钟时间内完成多少轮忙循环」：限额生效则轮数显著下降。
 * 不用 CPU 时间来判 —— 限流进程的 CPU 时间本身就被压低了，两个变量会一起变小。
 */

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import os from 'node:os'
import { pathToFileURL } from 'node:url'
import { resolveWin32Path } from './probe-lib.mjs'

/**
 * 绑定路径。
 *
 * 以前这里写死 `D:/DevEnv/node-v24.18.0-win-x64/node_global/...`，换一台机器/换安装方式
 * 就静默走「跳过」分支 —— 一个永远 PASS 的探针比没有探针更糟。现在走与插件同一套
 * `peerRoots` 解析，找不到就明确失败（而不是跳过）。
 */
const MOD = resolveWin32Path()

assert.ok(existsSync(MOD), `找不到 dsh-win32-process：${MOD}`)

const mod = await import(pathToFileURL(MOD).href)
const api = mod.extendWin32ProcessBindings(({ kernel32 }) => ({
  openProcess: kernel32.func('void *OpenProcess(uint32 access, int inherit, uint32 pid)'),
  createJobObjectW: kernel32.func('void *CreateJobObjectW(void *sa, void *name)'),
  setInformationJobObject: kernel32.func('int SetInformationJobObject(void *job, int cls, void *info, uint32 len)'),
  assignProcessToJobObject: kernel32.func('int AssignProcessToJobObject(void *job, void *proc)'),
  queryInformationJobObject: kernel32.func('int QueryInformationJobObject(void *job, int cls, void *info, uint32 len, void *ret)'),
  closeHandle: kernel32.func('int CloseHandle(void *h)'),
}))

/** 打开进程所需：TERMINATE | SET_QUOTA | SET_INFORMATION | QUERY_INFORMATION。 */
const ACCESS = 0x0001 | 0x0100 | 0x0200 | 0x0400

/**
 * `JOBOBJECTINFOCLASS` 里 CPU 限速那个枚举值。
 *
 * 踩过：按文档里的「class 10」去调，`SetInformationJobObject` 直接返回 0。
 * 10 其实是 `JobObjectJobSetInformation`；CPU 限速是 **15**
 * （`JobObjectCpuRateControlInformation`，前面还夹着 NotificationLimit / GroupInformationEx 等）。
 * 枚举值数错一位的表现不是报错，是「设置限额失败」和「限额根本不生效」两种完全不同的事，
 * 所以这里把类号写成常量并注明来源。
 */
const CPU_RATE_CLASS = 15
const CPU_FLAG_ENABLE = 0x1
const CPU_FLAG_HARD_CAP = 0x4
const CPU_STRUCT_SIZE = 8

/**
 * 建一个带 CPU 硬限的 Job。
 * @param {number} hundredthsOfPercent `CpuRate`，100 = 1%。
 * @returns {any} Job 句柄。
 */
function makeCpuJob(hundredthsOfPercent) {
  const job = api.createJobObjectW(null, null)
  const info = Buffer.alloc(CPU_STRUCT_SIZE)
  info.writeUInt32LE(CPU_FLAG_ENABLE | CPU_FLAG_HARD_CAP, 0)
  info.writeUInt32LE(hundredthsOfPercent, 4)
  if (api.setInformationJobObject(job, CPU_RATE_CLASS, info, CPU_STRUCT_SIZE) === 0) {
    throw new Error(`SetInformationJobObject(class ${CPU_RATE_CLASS}) 失败`)
  }
  return job
}

/**
 * 读回 Job 的 CPU 限额，确认内核真的接受了这个值（而不是被静默夹过）。
 * @param {any} job Job 句柄。
 * @returns {{flags: number, rate: number} | null} 读数。
 */
function readCpuJob(job) {
  const info = Buffer.alloc(CPU_STRUCT_SIZE)
  if (api.queryInformationJobObject(job, CPU_RATE_CLASS, info, CPU_STRUCT_SIZE, null) === 0) return null
  return { flags: info.readUInt32LE(0), rate: info.readUInt32LE(4) }
}

/**
 * 把 pid 附加进 Job（失败时把错误码打出来，不用布尔掩盖原因）。
 * @param {any} job Job 句柄。
 * @param {number} pid 目标进程。
 * @returns {boolean} 是否成功。
 */
function attach(job, pid) {
  const handle = api.openProcess(ACCESS, 0, pid)
  if (!handle) {
    console.log(`    attach: OpenProcess 失败，err=${api.getLastError()}`)
    return false
  }
  try {
    const ok = api.assignProcessToJobObject(job, handle) !== 0
    if (!ok) console.log(`    attach: AssignProcessToJobObject 失败，err=${api.getLastError()}`)
    return ok
  } finally {
    api.closeHandle(handle)
  }
}

/** 忙循环子进程源码：固定墙钟时长，打印轮数。 */
function busySource(ms) {
  return `
    const end = Date.now() + ${ms}
    let n = 0
    while (Date.now() < end) { for (let i = 0; i < 20000; i += 1) n += i % 3 }
    console.log('ITER ' + n)
  `
}

/**
 * 让子进程先把自己放进一个私有的 `KILL_ON_JOB_CLOSE` Job，再开始忙循环。
 *
 * 这就是 `dsh-subprocess-local` 的真实形态：工具子进程一出生就在 DSH 自己的 Job 里。
 * @param {number} ms 忙循环时长。
 * @param {string} dshMod 用于加载 Win32 绑定的模块路径。
 * @returns {string} 子进程源码。
 */
function selfJobSource(ms, dshMod) {
  return `
    const mod = await import(${JSON.stringify(pathToFileURL(dshMod).href)})
    const api = mod.extendWin32ProcessBindings(({ kernel32 }) => ({
      getCurrentProcess: kernel32.func('void *GetCurrentProcess()'),
      createJobObjectW: kernel32.func('void *CreateJobObjectW(void *sa, void *name)'),
      setInformationJobObject: kernel32.func('int SetInformationJobObject(void *job, int cls, void *info, uint32 len)'),
      assignProcessToJobObject: kernel32.func('int AssignProcessToJobObject(void *job, void *proc)'),
    }))
    const job = api.createJobObjectW(null, null)
    const info = Buffer.alloc(144)
    info.writeUInt32LE(0x2000, 16)
    api.setInformationJobObject(job, 9, info, 144)
    const ok = api.assignProcessToJobObject(job, api.getCurrentProcess()) !== 0
    console.log('SELFJOB ' + ok)
    const end = Date.now() + ${ms}
    let n = 0
    while (Date.now() < end) { for (let i = 0; i < 20000; i += 1) n += i % 3 }
    console.log('ITER ' + n)
  `
}

/**
 * 跑一个忙循环子进程并返回轮数。
 * @param {string} source 子进程源码（ESM）。
 * @param {object} [options] 选项。
 * @param {any} [options.job] 启动后立即附加的 Job。
 * @param {number} [options.attachAfterMs] 延迟多少毫秒再附加（测 P1 的事后附加）。
 * @returns {Promise<{iter: number, ms: number, attached: boolean, out: string}>} 结果。
 */
function runBusy(source, options = {}) {
  return new Promise((resolve, reject) => {
    const started = Date.now()
    const child = spawn(process.execPath, ['--input-type=module', '-e', source], { stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    let attached = false
    child.stdout.on('data', (d) => { out += d.toString() })
    child.stderr.on('data', (d) => { out += d.toString() })
    const doAttach = () => {
      if (options.job) attached = attach(options.job, child.pid)
    }
    if (options.job && options.attachAfterMs === undefined) doAttach()
    else if (options.job) setTimeout(doAttach, options.attachAfterMs)
    child.on('exit', () => {
      const match = /ITER (\d+)/.exec(out)
      if (match === null) {
        reject(new Error(`子进程没有输出轮数：${out.slice(0, 400)}`))
        return
      }
      resolve({ iter: Number(match[1]), ms: Date.now() - started, attached, out })
    })
    child.on('error', reject)
  })
}

const cores = os.cpus().length
console.log(`逻辑核: ${cores}`)
console.log('---')

const base = await runBusy(busySource(2000))
console.log(`基线（无 Job CPU 限额）: ${base.iter} 轮 / ${base.ms}ms`)

// ---- P2：口径 ----
const job1 = makeCpuJob(100)
const read1 = readCpuJob(job1)
const capped1 = await runBusy(busySource(2000), { job: job1 })
console.log(`限额 1%（CpuRate=100，读回 ${JSON.stringify(read1)}）: ${capped1.iter} 轮，附加=${capped1.attached}，${(capped1.iter / base.iter).toFixed(3)}×`)

const job10 = makeCpuJob(1000)
const capped10 = await runBusy(busySource(2000), { job: job10 })
console.log(`限额 10%（CpuRate=1000）: ${capped10.iter} 轮，附加=${capped10.attached}，${(capped10.iter / base.iter).toFixed(3)}×`)

const ratio1 = capped1.iter / base.iter
const perMachine = Math.min(1, 0.01 * cores)
const perCore = 0.01
const verdict = Math.abs(ratio1 - perMachine) < Math.abs(ratio1 - perCore) ? '整机百分比' : '单核百分比'
console.log(`P2 判定: ${verdict}（实测 ${ratio1.toFixed(3)}×；整机口径预期 ≈${perMachine.toFixed(2)}×，单核口径预期 ≈${perCore}×）`)
console.log('---')

// ---- P1：事后附加 ----
const jobLate = makeCpuJob(100)
const late = await runBusy(busySource(2000), { job: jobLate, attachAfterMs: 300 })
console.log(`P1 事后附加（300ms 后才 assign）: ${late.iter} 轮，附加=${late.attached}，${(late.iter / base.iter).toFixed(3)}×`)
console.log('---')

// ---- P3：子进程已有私有 Job 时，外层限额是否仍生效 ----
const nested = await runBusy(selfJobSource(2000, MOD), { job: makeCpuJob(100) })
const selfJob = /SELFJOB (\w+)/.exec(nested.out)
console.log(`P3 子进程自建私有 Job（成功=${selfJob?.[1]}）+ 外层 1% 限额: ${nested.iter} 轮，附加=${nested.attached}，${(nested.iter / base.iter).toFixed(3)}×`)

for (const job of [job1, job10, jobLate]) api.closeHandle(job)
console.log('---')
console.log('RESULT: 探测完成')
