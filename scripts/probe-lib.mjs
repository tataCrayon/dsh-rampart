/**
 * M0 探针共用的 Win32 小工具：绑定加载、Job 句柄、进程枚举、成员列表。
 *
 * 刻意**不** import 本仓的 `lib/win32.js` 的加载逻辑（那是给插件用的、会按 profile 猜路径），
 * 但**复用**它的 `peerRoots`：探针与插件必须找到同一份 `dsh-win32-process`，
 * 否则「探针通过、插件失败」这种事会在换机器时悄悄出现。
 */

import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { peerRoots } from '../lib/win32.js'

/**
 * 候选的 `dsh-win32-process` 入口。
 *
 * 环境变量优先（换安装目录时不必改脚本），其次按插件同一套 `peerRoots` 逐个试。
 */
function moduleCandidates() {
  const candidates = [process.env.RAMPART_WIN32]
  for (const root of peerRoots(process.env)) {
    candidates.push(join(root, '@deepseek-ai', 'dsh-win32-process', 'lib', 'index.js'))
  }
  return candidates.filter((path) => typeof path === 'string' && path.length > 0)
}

/** 常用访问位。少 `PROCESS_TERMINATE(0x1)` 会得到误导性的 ERROR_ACCESS_DENIED(5)。 */
export const ACCESS = 0x0001 | 0x0100 | 0x0200 | 0x0400

/**
 * Job 信息类。
 *
 * ⚠️ `CPU_RATE_CONTROL` 是 **15**，不是 10。10 是 `JobObjectJobSetInformation`，
 * 传 8 字节过去会得到 `ERROR_BAD_LENGTH(24)` —— 看起来像「结构体长度不对」，
 * 实际是「类编号不对」。这个坑在第一次写本探针时真踩到了。
 */
export const JOB_CLASS = Object.freeze({
  BASIC_ACCOUNTING: 1,
  BASIC_PROCESS_ID_LIST: 3,
  EXTENDED_LIMIT: 9,
  JOB_SET: 10,
  LIMIT_VIOLATION: 13,
  CPU_RATE_CONTROL: 15,
})

/** `JOBOBJECT_CPU_RATE_CONTROL_INFORMATION.ControlFlags` 位。 */
export const CPU_RATE = Object.freeze({
  ENABLE: 0x1,
  HARD_CAP: 0x4,
  NOTIFY: 0x8,
})

/**
 * 解析一个可加载的绑定入口。
 * @returns {string} 绝对路径。
 */
export function resolveWin32Path() {
  const tried = moduleCandidates()
  const found = tried.find((candidate) => existsSync(candidate))
  if (found === undefined) {
    throw new Error(`找不到 dsh-win32-process。用 RAMPART_WIN32=<绝对路径> 指定。试过：\n${tried.join('\n')}`)
  }
  return found
}

/**
 * 加载绑定集合。
 * @returns {Promise<any>} 绑定。
 */
export async function loadBindings() {
  const mod = await import(pathToFileURL(resolveWin32Path()).href)
  return mod.extendWin32ProcessBindings(({ kernel32 }) => ({
    getCurrentProcess: kernel32.func('void *GetCurrentProcess()'),
    openProcess: kernel32.func('void *OpenProcess(uint32 access, int inherit, uint32 pid)'),
    isProcessInJob: kernel32.func('int IsProcessInJob(void *proc, void *job, void *result)'),
    queryInformationJobObject: kernel32.func('int QueryInformationJobObject(void *job, int cls, void *info, uint32 len, void *ret)'),
    createToolhelp32Snapshot: kernel32.func('void *CreateToolhelp32Snapshot(uint32 flags, uint32 pid)'),
    process32FirstW: kernel32.func('int Process32FirstW(void *snap, void *entry)'),
    process32NextW: kernel32.func('int Process32NextW(void *snap, void *entry)'),
  }))
}

/**
 * 建一个 Job。
 * @param {any} api 绑定。
 * @param {object} limits 限额。
 * @param {number} [limits.jobMemoryMb] 整树提交内存上限。
 * @param {boolean} [limits.killOnClose] 关句柄是否杀光成员（默认 false）。
 * @returns {any} Job 句柄。
 */
export function createJob(api, limits = {}) {
  const job = api.createJobObjectW(null, null)
  if (!job) throw new Error('CreateJobObjectW failed')
  const info = Buffer.alloc(144)
  let flags = 0
  if (limits.killOnClose === true) flags |= 0x2000
  if (limits.jobMemoryMb !== undefined) {
    flags |= 0x0200
    info.writeBigUInt64LE(BigInt(Math.floor(limits.jobMemoryMb)) * 1_048_576n, 120)
  }
  if (flags !== 0) {
    info.writeUInt32LE(flags, 16)
    if (api.setInformationJobObject(job, JOB_CLASS.EXTENDED_LIMIT, info, info.length) === 0) {
      api.closeHandle(job)
      throw new Error('SetInformationJobObject(EXTENDED_LIMIT) failed')
    }
  }
  return job
}

/**
 * 设 CPU 速率控制。
 *
 * `JOBOBJECT_CPU_RATE_CONTROL_INFORMATION` 只有 8 字节：
 * `DWORD ControlFlags; union { DWORD CpuRate; DWORD Weight; }`。
 * 两个经典坑都在这里：
 *   1. 信息类是 **15**（见 {@link JOB_CLASS}），写 10 会得到 `ERROR_BAD_LENGTH(24)`；
 *   2. `CpuRate` 单位是**百分之一的百分比**（20% 写 2000），写 20 等于 0.2%。
 * @param {any} api 绑定。
 * @param {any} job Job 句柄。
 * @param {number} percent 目标百分比（0~100，可带小数）。
 * @param {boolean} [hardCap] true = 硬上限，false = 权重（只在争抢时生效）。
 * @returns {boolean} 是否设置成功。
 */
export function setCpuRate(api, job, percent, hardCap = true) {
  const info = Buffer.alloc(8)
  const flags = CPU_RATE.ENABLE | (hardCap ? CPU_RATE.HARD_CAP : 0)
  info.writeUInt32LE(flags, 0)
  info.writeUInt32LE(Math.max(1, Math.round(percent * 100)), 4)
  return api.setInformationJobObject(job, JOB_CLASS.CPU_RATE_CONTROL, info, info.length) !== 0
}

/**
 * 读 Job 里当前有哪些 pid。
 * @param {any} api 绑定。
 * @param {any} job Job 句柄。
 * @returns {number[]} pid 列表。
 */
export function jobPids(api, job) {
  const buffer = Buffer.alloc(8 + 8 * 256)
  if (api.queryInformationJobObject(job, JOB_CLASS.BASIC_PROCESS_ID_LIST, buffer, buffer.length, null) === 0) return []
  const count = buffer.readUInt32LE(4)
  const pids = []
  for (let index = 0; index < Math.min(count, 256); index += 1) {
    pids.push(Number(buffer.readBigUInt64LE(8 + index * 8)))
  }
  return pids
}

/**
 * 读 Job 记账 + 限额。
 * @param {any} api 绑定。
 * @param {any} job Job 句柄。
 * @returns {{activeProcesses: number, limitMb: number, peakJobMb: number}} 记账。
 */
export function jobAccounting(api, job) {
  const basic = Buffer.alloc(48)
  api.queryInformationJobObject(job, JOB_CLASS.BASIC_ACCOUNTING, basic, 48, null)
  const ext = Buffer.alloc(144)
  api.queryInformationJobObject(job, JOB_CLASS.EXTENDED_LIMIT, ext, 144, null)
  return {
    activeProcesses: basic.readUInt32LE(40),
    limitMb: Number(ext.readBigUInt64LE(120)) / 1_048_576,
    peakJobMb: Number(ext.readBigUInt64LE(136)) / 1_048_576,
  }
}

/**
 * 把一个 pid 加进 Job。
 * @param {any} api 绑定。
 * @param {any} job Job 句柄。
 * @param {number} pid 进程 id。
 * @returns {'joined' | 'already' | 'failed'} 结果。
 */
export function joinJob(api, job, pid) {
  const handle = api.openProcess(ACCESS, 0, pid)
  if (!handle) return 'failed'
  try {
    const out = Buffer.alloc(4)
    if (api.isProcessInJob(handle, job, out) && out.readInt32LE(0) === 1) return 'already'
    return api.assignProcessToJobObject(job, handle) !== 0 ? 'joined' : 'failed'
  } finally {
    api.closeHandle(handle)
  }
}

/**
 * 判断 pid 是否在某个 Job 内（省略 job = 任意 Job）。
 * @param {any} api 绑定。
 * @param {number} pid 进程 id。
 * @param {any} [job] Job 句柄。
 * @returns {boolean} 是否在内。
 */
export function inJob(api, pid, job) {
  const handle = api.openProcess(ACCESS, 0, pid)
  if (!handle) return false
  try {
    const out = Buffer.alloc(4)
    return api.isProcessInJob(handle, job ?? null, out) ? out.readInt32LE(0) === 1 : false
  } finally {
    api.closeHandle(handle)
  }
}

/**
 * 枚举全部进程（Toolhelp，和 lib/tree-stats.js 同一口径）。
 * @param {any} api 绑定。
 * @returns {Array<{pid: number, ppid: number, name: string}>} 进程表。
 */
export function listProcesses(api) {
  const snapshot = api.createToolhelp32Snapshot(0x0002, 0)
  if (!snapshot) return []
  const entry = Buffer.alloc(568)
  entry.writeUInt32LE(568, 0)
  const processes = []
  try {
    let ok = api.process32FirstW(snapshot, entry)
    while (ok) {
      const bytes = entry.subarray(44, 44 + 260 * 2)
      let end = 0
      while (end + 1 < bytes.length && (bytes[end] !== 0 || bytes[end + 1] !== 0)) end += 2
      processes.push({
        pid: entry.readUInt32LE(8),
        ppid: entry.readUInt32LE(32),
        name: bytes.subarray(0, end).toString('utf16le'),
      })
      ok = api.process32NextW(snapshot, entry)
    }
  } finally {
    api.closeHandle(snapshot)
  }
  return processes
}

/**
 * 等一段时间。
 * @param {number} ms 毫秒。
 * @returns {Promise<void>} 完成。
 */
export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
