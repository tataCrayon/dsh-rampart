/**
 * 硬顶层：Job Object 的**纯构造**部分 + 状态文件读回。
 *
 * ## 它和 `lib/win32.js` 的分工
 *
 * `win32.js` 回答「这台机器上有哪些 Win32 能力」；这里回答「硬顶该建成什么样、
 * 现在生效没生效」。所有能变成纯函数的部分（缓冲区布局、状态归一化）都在这里，
 * 因为**布局写错是静默的**：偏移差 8 字节不会报错，只会把限额写到
 * `EndOfJobTimeAction` 上去，然后限额「设成功了但根本不生效」。
 *
 * ## 三条实测结论（`npm run probe:cpu` / `scripts/probe-coverage.mjs`）
 *
 *   1. **嵌套 Job 下外层限额依然生效** —— DSH 的工具子进程在它自己的私有 Job 里，
 *      外层 `JOB_MEMORY` 仍然管得住（`probe-coverage` C 段：两者共享 512 MB 预算，
 *      各吃 192 MB 后一起撞墙）。所以「整树硬顶」不是空话。
 *   2. **breakaway 逃不出去** —— 带 `CREATE_BREAKAWAY_FROM_JOB` 起的进程仍在外层 Job 内。
 *   3. **CPU 速率是整机百分比** —— `CpuRate = 100`（1%）实测把单线程压到 0.28×，
 *      而整机口径预期 0.24×、单核口径预期 0.01×。**信息类是 15，不是 10**：
 *      写 10 会得到 `ERROR_BAD_LENGTH(24)`，看起来像结构体长度错，其实是类号错。
 *
 * ## 为什么要单独一个守夜进程
 *
 * Job 的限额跟着**句柄**走：句柄在，限额在；最后一个句柄关掉，限额立即释放
 * （`probe-job-release.mjs` 实测）。所以施加者必须是一个**不被 DSH 杀掉**的进程，
 * 而且**不能设** `KILL_ON_JOB_CLOSE` —— 否则守夜进程一崩就顺手杀光整棵树。
 */

import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { WIN32 } from './win32.js'

/** 状态文件名（放在 profile 根，插件与守夜进程共用）。 */
export const HARDCAP_FILE_NAME = 'rampart.hardcap.json'

/** `JobObjectCpuRateControlInformation` 的信息类（不是 10）。 */
export const JOB_CPU_RATE_CLASS = 15

/** `JOBOBJECT_CPU_RATE_CONTROL_INFORMATION` 长度：flags + union。 */
export const CPU_RATE_SIZE = 8

/** `JOBOBJECT_CPU_RATE_CONTROL_INFORMATION.ControlFlags` 位。 */
export const CPU_RATE_FLAGS = Object.freeze({
  ENABLE: 0x1,
  HARD_CAP: 0x4,
})

/**
 * 造 `JOBOBJECT_EXTENDED_LIMIT_INFORMATION`（144 字节）。
 *
 * 只写两个字段：`LimitFlags`（偏移 16）与 `JobMemoryLimit`（偏移 120）。
 * 其余全是 0 —— 全 0 的含义是「沿用默认行为」，正是我们要的。
 * @param {object} limits 限额。
 * @param {number} [limits.jobMemoryMb] 整树提交内存上限（MB）。
 * @param {boolean} [limits.killOnClose] 关句柄是否杀光成员。**默认 false**。
 * @returns {Buffer} 144 字节缓冲。
 */
export function jobLimitBuffer(limits = {}) {
  const info = Buffer.alloc(WIN32.EXTENDED_LIMIT_SIZE)
  let flags = 0
  if (limits.killOnClose === true) flags |= WIN32.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
  if (limits.jobMemoryMb !== undefined) {
    flags |= WIN32.JOB_OBJECT_LIMIT_JOB_MEMORY
    info.writeBigUInt64LE(BigInt(Math.max(1, Math.floor(limits.jobMemoryMb))) * 1_048_576n, WIN32.JOB_MEMORY_LIMIT_OFFSET)
  }
  info.writeUInt32LE(flags, WIN32.LIMIT_FLAGS_OFFSET)
  return info
}

/**
 * 造 `JOBOBJECT_CPU_RATE_CONTROL_INFORMATION`（8 字节）。
 *
 * `CpuRate` 单位是**百分之一的百分比**：20% 写 2000。写 20 等于 0.2%，
 * 那会让整棵树慢到像死机 —— 这是这个 API 最经典的坑，所以换算写在这里一次。
 * @param {number} percent 目标百分比（整机口径，0~100）。
 * @param {boolean} [hardCap] true = 硬上限；false = 权重（只在争抢时生效）。
 * @returns {Buffer} 8 字节缓冲。
 */
export function cpuRateBuffer(percent, hardCap = true) {
  const info = Buffer.alloc(CPU_RATE_SIZE)
  const flags = CPU_RATE_FLAGS.ENABLE | (hardCap ? CPU_RATE_FLAGS.HARD_CAP : 0)
  info.writeUInt32LE(flags, 0)
  // 上限 100%：超过会被内核拒绝（ERROR_INVALID_PARAMETER），而「不限制」
  // 的正确表达是**不调用这个 API**，不是写个大数。
  //
  // 下限是 **1%（CpuRate=100）**，不是 1 —— 这两个数差 100 倍，而内核都接受。
  // 早先写成 `Math.max(1, ...)`，那是在 `CpuRate` 的单位里夹，于是 `--cpu 0`
  // 得到 `CpuRate=1` = **0.01%**：DSH 不会报错，只是慢到连界面都刷不动。
  // 一个「写错了也看不出来」的夹子比没有夹子更糟，所以下限必须与单位对齐。
  //
  // `NaN` 也要先挡掉：`Math.max` / `Math.min` 会把 NaN 一路传下去，
  // `writeUInt32LE(NaN)` 写出 **0**，内核同样按 0.01% 处理。
  const safe = Number.isFinite(percent) ? percent : 1
  info.writeUInt32LE(Math.min(10_000, Math.max(100, Math.round(safe * 100))), CPU_RATE_SIZE / 2)
  return info
}

/**
 * 解析状态文件位置。
 * @param {NodeJS.ProcessEnv} [env] 进程环境。
 * @returns {string | undefined} 绝对路径，或 undefined 表示没有可写位置。
 */
export function resolveHardcapFile(env = process.env) {
  if (env.DSH_PROFILE_DIR) return join(env.DSH_PROFILE_DIR, HARDCAP_FILE_NAME)
  if (env.DSH_HOME) return join(env.DSH_HOME, 'storages', HARDCAP_FILE_NAME)
  return undefined
}

/**
 * 把状态文件归一化成插件要的形状。
 *
 * ## 为什么必须判「过期」
 *
 * 守夜进程被杀之后，状态文件仍然躺在那儿，里面写着「已附加、上限 8 GB」。
 * 如果插件照着它显示「硬顶生效中」，用户会以为有一道墙，其实墙已经没了 ——
 * 一个显示绿色的失效保护，比不显示更危险。
 * @param {object | null | undefined} raw 文件内容。
 * @param {object} [options] 选项。
 * @param {number} [options.now] 当前时刻，默认 `Date.now()`。
 * @param {number} [options.staleAfterMs] 超过多久算过期，默认 15000。
 * @returns {object} 归一化读数。
 */
export function summarizeHardcap(raw, options = {}) {
  const now = options.now ?? Date.now()
  const staleAfterMs = Math.max(1000, Math.floor(options.staleAfterMs ?? 15_000))
  const empty = {
    configured: false,
    active: false,
    stale: false,
    memoryMb: 0,
    cpuPercent: 0,
    covered: 0,
    total: 0,
    peakMb: 0,
    daemonPid: 0,
    ageMs: null,
    at: null,
    /** 覆盖率（0~1）。0 表示没有树可覆盖。 */
    coverage: 0,
    /**
     * 覆盖率过低：墙**存在**，但树的大多数成员在墙外。
     *
     * 这不是「覆盖不全」这种小瑕疵，而是「以为有墙、其实没有」。真机实测
     * （`npm run probe:attach-coverage`，2026-12-04）：Electron 应用的事后附加
     * 只能拿到 1/17 ≈ 6%，因为 Chromium 把每个 renderer/utility 都放进了自己的
     * 沙箱 Job，那些 Job 不允许再被套进来（`assign-failed(5)`）。而 renderer 才是
     * 真正吃内存的那一群，于是「硬顶生效中」这句话在真机上是**假的**。
     *
     * 阈值取 0.8：留下「有一两个新进程还没来得及补入」的余量，但一份覆盖率
     * 只有个位数的读数必须被标红。
     */
    degraded: false,
  }
  if (raw === null || raw === undefined || typeof raw !== 'object') return empty
  const at = typeof raw.at === 'string' ? Date.parse(raw.at) : Number.NaN
  const ageMs = Number.isFinite(at) ? Math.max(0, now - at) : null
  const stale = ageMs === null ? true : ageMs > staleAfterMs
  const covered = Math.max(0, Math.floor(raw.covered ?? 0))
  const total = Math.max(0, Math.floor(raw.total ?? 0))
  const coverage = total > 0 ? Math.min(1, covered / total) : 0
  return {
    ...empty,
    configured: true,
    // 「生效」= 有上限 + 守夜进程心跳还新鲜 + 覆盖率非零。
    // 只判 `memoryMb > 0` 会把「守夜进程已死」显示成「生效中」。
    active: stale === false && (Number(raw.memoryMb ?? 0) > 0 || Number(raw.cpuPercent ?? 0) > 0) && covered > 0,
    stale,
    memoryMb: Math.max(0, Math.floor(raw.memoryMb ?? 0)),
    cpuPercent: Math.max(0, Number(raw.cpuPercent ?? 0)),
    covered,
    total,
    coverage,
    // 心跳过期时不谈「覆盖不足」：那时候第一问题是没有守夜进程。
    degraded: stale === false && total > 0 && coverage < COVERAGE_DEGRADED_BELOW,
    peakMb: Math.max(0, Math.round(raw.peakMb ?? 0)),
    daemonPid: Math.max(0, Math.floor(raw.daemonPid ?? 0)),
    ageMs,
    at: Number.isFinite(at) ? new Date(at).toISOString() : null,
  }
}

/** 覆盖率低于这个比例就判「退化」：墙在，但树的大多数成员在墙外。 */
export const COVERAGE_DEGRADED_BELOW = 0.8

/**
 * 读状态文件并归一化。任何异常都当成「没有硬顶」。
 * @param {NodeJS.ProcessEnv} [env] 进程环境。
 * @param {object} [options] 选项（见 {@link summarizeHardcap}）。
 * @returns {object} 归一化读数。
 */
export function readHardcapState(env = process.env, options = {}) {
  const path = resolveHardcapFile(env)
  if (path === undefined || !existsSync(path)) return summarizeHardcap(null, options)
  try {
    return summarizeHardcap(JSON.parse(readFileSync(path, 'utf8')), options)
  } catch {
    return summarizeHardcap(null, options)
  }
}

/**
 * 原子写状态文件（`.tmp` + rename）。
 *
 * 守夜进程每 `refreshMs` 写一次，插件每 2 秒读一次 —— 两边频率都不低，
 * 写一半被杀留下半个 JSON 的话，插件会读到解析失败并显示「硬顶未生效」，
 * 而实际上墙还在。原子替换让「读到旧值」与「读到新值」成为仅有的两种可能。
 * @param {object} state 状态。
 * @param {NodeJS.ProcessEnv} [env] 进程环境。
 * @returns {{ok: true, path: string} | {ok: false, error: string}} 结果。
 */
export function writeHardcapState(state, env = process.env) {
  const path = resolveHardcapFile(env)
  if (path === undefined) return { ok: false, error: 'no-profile-dir' }
  const temp = `${path}.tmp`
  try {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(temp, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
    renameSync(temp, path)
    return { ok: true, path }
  } catch (error) {
    try {
      if (existsSync(temp)) unlinkSync(temp)
    } catch {
      /* 清理失败不影响主流程 */
    }
    return { ok: false, error: /** @type {Error} */ (error).message }
  }
}

/**
 * 删状态文件（释放后调用）。
 *
 * 刻意**不留**「已释放」的墓碑：插件判 `existsSync` 就知道有没有硬顶，
 * 多一个状态值就多一条永远对不上的分支。
 * @param {NodeJS.ProcessEnv} [env] 进程环境。
 * @returns {boolean} 是否删掉了文件。
 */
export function removeHardcapState(env = process.env) {
  const path = resolveHardcapFile(env)
  if (path === undefined || !existsSync(path)) return false
  try {
    unlinkSync(path)
    return true
  } catch {
    return false
  }
}

/**
 * 建一个带内存上限、可选 CPU 上限的 Job。
 *
 * **不设** `KILL_ON_JOB_CLOSE`：守夜进程被杀只应该丢限额，不该顺手杀光 DSH。
 * @param {any} api Win32 绑定（需 `createJobObjectW` / `setInformationJobObject` / `closeHandle`）。
 * @param {object} limits 限额。
 * @param {number} [limits.memoryMb] 整树提交内存上限。
 * @param {number} [limits.cpuPercent] CPU 上限（整机百分比）。
 * @returns {any} Job 句柄。
 */
export function createCapJob(api, limits = {}) {
  const job = api.createJobObjectW(null, null)
  if (!job) throw new Error('CreateJobObjectW failed')
  try {
    if (limits.memoryMb !== undefined && limits.memoryMb > 0) {
      const info = jobLimitBuffer({ jobMemoryMb: limits.memoryMb })
      if (api.setInformationJobObject(job, WIN32.JOBOBJECT_EXTENDED_LIMIT_INFORMATION_CLASS, info, info.length) === 0) {
        throw new Error('SetInformationJobObject(EXTENDED_LIMIT) failed')
      }
    }
    if (limits.cpuPercent !== undefined && limits.cpuPercent > 0) {
      const info = cpuRateBuffer(limits.cpuPercent)
      if (api.setInformationJobObject(job, JOB_CPU_RATE_CLASS, info, info.length) === 0) {
        throw new Error('SetInformationJobObject(CPU_RATE_CONTROL) failed')
      }
    }
  } catch (error) {
    api.closeHandle(job)
    throw error
  }
  return job
}

/**
 * 读 Job 记账。
 * @param {any} api Win32 绑定（需 `queryInformationJobObject`）。
 * @param {any} job Job 句柄。
 * @returns {{activeProcesses: number, limitMb: number, peakJobMb: number}} 记账。
 */
export function readJobAccounting(api, job) {
  const basic = Buffer.alloc(48)
  // 查询失败时缓冲保持全 0，返回「0 个成员 / 0 MB」而不是抛错：
  // 记账是展示用的，读不到不该让守夜进程崩掉（它一崩硬顶就没了）。
  api.queryInformationJobObject(job, 1, basic, basic.length, null)
  const ext = Buffer.alloc(WIN32.EXTENDED_LIMIT_SIZE)
  api.queryInformationJobObject(job, WIN32.JOBOBJECT_EXTENDED_LIMIT_INFORMATION_CLASS, ext, ext.length, null)
  return {
    activeProcesses: basic.readUInt32LE(40),
    limitMb: Number(ext.readBigUInt64LE(WIN32.JOB_MEMORY_LIMIT_OFFSET)) / 1_048_576,
    peakJobMb: Number(ext.readBigUInt64LE(136)) / 1_048_576,
  }
}
