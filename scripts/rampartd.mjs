/**
 * 守夜进程：把内存硬顶（可选 CPU 硬顶）**附加到已经在跑的** DSH 进程树上，且随时可撤销。
 *
 * ## 为什么是独立进程，而不是插件自己干
 *
 * Job 的限额跟着**句柄**走：句柄在，限额在；最后一个句柄关掉，限额立即释放
 * （`probe-job-release.mjs` 实测）。所以：
 *
 *   1. 施加者不能是 DSH 的子进程 —— 否则 DSH 一退出（或被沙箱连带杀掉）就把账本一起带走，
 *      而「带走」在这条路径上是**好事**（限额随之释放），但「DSH 还活着而守夜进程被误杀」
 *      就不能接受了：那会静默丢掉整道硬顶。所以它必须 `detached` 且**不设** `KILL_ON_JOB_CLOSE`。
 *   2. 反过来，插件也不该自己去建 Job —— 插件跑在 DSH 里，它一 HMR 重载句柄就没了，
 *      限额会在「你正在调参」的瞬间消失又出现。
 *
 * ## 它做什么
 *
 *   1. 找到目标进程树（默认 `DeepSeek Harness.exe` 的根进程）
 *   2. 建一个只带 `JOB_MEMORY`（可选 `CPU_RATE`）的 Job，**不设** `KILL_ON_JOB_CLOSE`
 *   3. **自己不加入 Job**（Job 嵌套按父子层级成立，自加入会让目标再也进不来）
 *   4. 把树上现有进程逐个 `AssignProcessToJobObject`，每 `refreshMs` 重扫补入新进程
 *   5. 心跳写 `<profile>/rampart.hardcap.json`；插件读它判断「墙还在不在」
 *   6. 收到信号或被杀 → 句柄关闭 → 限额释放（**不杀 DSH**）
 *
 * ## 默认值从哪来
 *
 * 不传 `--memory` / `--cpu` / `--refresh` 时，先读 profile 的 `cordis.patch.yml`
 * 里 `rampart` 那一块（`hardCapMemoryMb` / `hardCapCpuPercent` / `hardCapRefreshMs`），
 * 读不到才回落到推导值（总内存 55%，下限 3072）。CLI 参数永远优先。
 * 这条路径由 `lib/profile-config.js` 实现 —— 只认扁平标量，不引 YAML 库。
 *
 * ## 用法
 *
 *   node scripts/rampartd.mjs attach --memory 12000 [--cpu 60] [--refresh 3000]
 *   node scripts/rampartd.mjs status
 *   node scripts/rampartd.mjs release
 */

import os from 'node:os'
import { createCapJob, readHardcapState, readJobAccounting, removeHardcapState, writeHardcapState } from '../lib/hardcap.js'
import { readRampartConfig } from '../lib/profile-config.js'
import { collectSubtree, enumerateProcesses, resolveTreeRoot } from '../lib/tree-stats.js'
import { loadWin32 } from '../lib/win32.js'

/** 加入 Job 所需的访问位；少 `PROCESS_TERMINATE(0x1)` 会得到误导性的 ERROR_ACCESS_DENIED(5)。 */
const PROCESS_ACCESS_FOR_JOB = 0x0001 | 0x0100 | 0x0200 | 0x0400

/** 默认目标映像名。 */
const DEFAULT_TARGET = 'DeepSeek Harness.exe'

/**
 * 取 `--flag value` 形式的值。
 * @param {string} flag 标志名。
 * @param {string} [fallback] 缺省值。
 * @returns {string | undefined} 值。
 */
function valueOf(flag, fallback) {
  const at = process.argv.indexOf(flag)
  return at >= 0 ? process.argv[at + 1] : fallback
}

/**
 * 判断某个 pid 是否还活着。
 * @param {number} pid 进程 id。
 * @returns {boolean} 是否活着。
 */
function alive(pid) {
  if (!(pid > 0)) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/**
 * 在一个 pid 集合里找「同名进程树的根」。
 *
 * `resolveTreeRoot` 需要完整进程表；这里先在整表里筛同名候选，再逐个走父链。
 * 选**子进程最多**的那棵：同一台机器上可能开着多个 DSH 实例（测试用第二实例），
 * 只取第一个会随机命中一个，面板上显示的覆盖率就成了噪声。
 * @param {Array<{pid: number, ppid: number, name: string}>} processes 全表。
 * @param {string} imageName 映像名。
 * @returns {number | undefined} 根 pid。
 */
export function pickTreeRoot(processes, imageName) {
  const candidates = processes.filter((item) => item.name === imageName)
  if (candidates.length === 0) return undefined
  let best
  let bestSize = -1
  for (const candidate of candidates) {
    const root = resolveTreeRoot(processes, candidate.pid)
    const size = collectSubtree(processes, root).length
    if (size > bestSize) {
      best = root
      bestSize = size
    }
  }
  return best
}

/**
 * 把 pid 加进 Job（幂等）。
 *
 * `isProcessInJob` 不存在时（绑定被裁剪过的宿主）退化为「直接 assign，失败就当没加入」：
 * 那种情况下我们只能如实报告覆盖率，不能假装成功。
 * @param {any} api Win32 绑定。
 * @param {any} job Job 句柄。
 * @param {number} pid 进程 id。
 * @returns {'joined' | 'already' | 'failed'} 结果。
 */
function joinJob(api, job, pid) {
  const handle = api.openProcess(PROCESS_ACCESS_FOR_JOB, 0, pid)
  if (!handle) return 'open-failed'
  try {
    if (typeof api.isProcessInJob === 'function') {
      const out = Buffer.alloc(4)
      if (api.isProcessInJob(handle, job, out) && out.readInt32LE(0) === 1) return 'already'
    }
    if (api.assignProcessToJobObject(job, handle) !== 0) return 'joined'
    // 失败时把内核错误码一起带出来：`ERROR_ACCESS_DENIED(5)` 在这里有两种完全不同的含义
    // ——「没权限」和「这个进程已经在一个不允许嵌套的 Job 里」，只有一个错误码分不开。
    return typeof api.getLastError === 'function' ? `assign-failed(${api.getLastError()})` : 'assign-failed'
  } finally {
    api.closeHandle(handle)
  }
}

const command = process.argv[2]

if (command === 'status') {
  const state = readHardcapState(process.env)
  if (state.configured !== true) {
    console.log('没有硬顶状态文件：当前未附加硬顶')
    process.exit(0)
  }
  const running = alive(state.daemonPid)
  console.log(`守夜进程 pid ${state.daemonPid}：${running ? '运行中' : '已退出'}`)
  console.log(`生效：${state.active ? '是' : '否'}${state.stale ? '（心跳已过期，限额可能已释放）' : ''}`)
  console.log(`上限：内存 ${state.memoryMb} MB，CPU ${state.cpuPercent}%`)
  console.log(`覆盖：${state.covered}/${state.total} 个进程；峰值 ${state.peakMb} MB`)
  process.exit(0)
}

if (command === 'release') {
  const state = readHardcapState(process.env)
  if (state.configured !== true) {
    console.log('没有硬顶可释放')
    process.exit(0)
  }
  if (!alive(state.daemonPid)) {
    removeHardcapState(process.env)
    console.log('守夜进程已不在运行，硬顶已释放（顺手清掉残留状态文件）')
    process.exit(0)
  }
  // ## 为什么杀掉之后还要自己删状态文件
  //
  // Windows 上 `process.kill(pid)` 走的是 `TerminateProcess`，**不是** POSIX 信号：
  // 目标进程的 `SIGTERM` 处理器与 `exit` 钩子都不会执行。所以守夜进程的
  // `shutdown()` 在 release 路径上永远不会跑，状态文件会留在原地 ——
  // 插件于是读到一份「心跳还新鲜」的文件，显示硬顶仍生效，而实际上句柄已随进程消失。
  //
  // 所以这里自己等它死透，再删文件。删文件放在 death 之后而不是之前：
  // 提前删会让守夜进程的下一轮 `scan()` 又把它写回来（宽限期里它还没死）。
  process.kill(state.daemonPid)
  const deadline = Date.now() + 5000
  while (Date.now() < deadline && alive(state.daemonPid)) {
    // 同步忙等：这是 CLI 的收尾路径，最多 5 秒，用定时器反而要把它包成 async。
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50)
  }
  const survived = alive(state.daemonPid)
  if (survived) {
    console.error(`守夜进程 ${state.daemonPid} 未在 5 秒内退出；请手动结束它（硬顶会在它退出时释放）`)
    process.exit(1)
  }
  removeHardcapState(process.env)
  console.log(`已结束守夜进程 ${state.daemonPid}，硬顶随之释放`)
  process.exit(0)
}

if (command !== 'attach') {
  console.log(`用法：
  node scripts/rampartd.mjs attach --memory <MB> [--cpu <百分比>] [--refresh <ms>] [--target <映像名>]
  node scripts/rampartd.mjs status
  node scripts/rampartd.mjs release

说明：
  --memory   整树提交内存上限（MB）。不传 = 读 patch 的 hardCapMemoryMb；都没有则按总内存 55% 估（下限 3072）。
  --cpu      CPU 硬限（整机百分比，1~100）。不传 = 读 patch 的 hardCapCpuPercent；都没有则不设。
  --refresh  重扫间隔。不传 = 读 patch 的 hardCapRefreshMs；都没有则 3000 ms。
  --target   目标进程映像名，默认「${DEFAULT_TARGET}」。
  --verbose  打印 patch 里读到的配置（默认不打印，避免刷屏）。
`)
  process.exit(command === '--help' || command === '-h' ? 0 : 1)
}

// ---------- attach ----------

/**
 * 把一段文本解析成「正整数或 undefined」。
 *
 * 直接 `Number(raw)` 有两个真问题，两个都踩过：
 *   - `--cpu abc` → `NaN`，`Math.min(100, NaN)` 还是 `NaN`，一路传进
 *     `cpuRateBuffer` 变成 `CpuRate=0`（内核会当 1‰ 处理）。用户打错一个字母，
 *     表现是「DSH 变得极慢」而不是「命令报错」，这比报错难查一百倍。
 *   - `--refresh abc` → `NaN`，`setInterval(fn, NaN)` 会被 Node 当成 1 ms ——
 *     一个参数打错就变成每秒千次全表枚举，护墙的进程自己成了负载源。
 * 所以非数字一律当成「没传」，并在 `--verbose` 时说明回落到哪里。
 * @param {string | undefined} raw 命令行原始值。
 * @param {number} min 下限（含）。
 * @param {number} max 上限（含）。
 * @returns {number | undefined} 合法值，或 undefined 表示没传/不合法。
 */
function positiveInt(raw, min, max) {
  if (raw === undefined) return undefined
  const value = Number(raw)
  if (!Number.isFinite(value)) return undefined
  return Math.max(min, Math.min(max, Math.round(value)))
}

/**
 * 依次从「命令行 → patch → 推导值」取第一个合法值。
 * @param {string | undefined} cli 命令行原值。
 * @param {unknown} fromPatch patch 里读到的值。
 * @param {() => number} fallback 最终回落。
 * @param {number} min 下限。
 * @param {number} max 上限。
 * @returns {number} 最终值。
 */
function pick(cli, fromPatch, fallback, min, max) {
  const fromCli = positiveInt(cli, min, max)
  if (fromCli !== undefined) return fromCli
  const patchValue = positiveInt(
    typeof fromPatch === 'number' || typeof fromPatch === 'string' ? String(fromPatch) : undefined,
    min,
    max,
  )
  if (patchValue !== undefined) return patchValue
  return fallback()
}

const patchConfig = readRampartConfig(process.env)
const verbose = process.argv.includes('--verbose')
if (verbose) {
  console.log(`[rampartd] patch: ${patchConfig.path ?? '（没有 profile 目录）'}`
    + ` found=${patchConfig.found}`)
  for (const warning of patchConfig.warnings) console.log(`[rampartd]   ${warning}`)
}

const totalMb = Math.floor(os.totalmem() / 1_048_576)
const memoryMb = pick(
  valueOf('--memory', undefined),
  patchConfig.values.hardCapMemoryMb,
  () => Math.max(3072, Math.round(totalMb * 0.55)),
  256,
  1_000_000,
)
// CPU 硬限的下限是 1 而不是 0：`CpuRate=0` 会被内核当成 1‰，那不是「关闭」而是
// 「把 DSH 冻住」。「不设」的唯一正确表达是不调用 SetInformationJobObject。
const cpuPercent = pick(
  valueOf('--cpu', undefined),
  patchConfig.values.hardCapCpuPercent,
  () => 0,
  1,
  100,
) ?? 0
const refreshMs = pick(
  valueOf('--refresh', undefined),
  patchConfig.values.hardCapRefreshMs,
  () => 3000,
  500,
  3_600_000,
)
const target = valueOf('--target', DEFAULT_TARGET)

if (verbose) {
  console.log(`[rampartd] 生效：内存 ${memoryMb} MB，CPU ${cpuPercent > 0 ? `${cpuPercent}%` : '不设'}，`
    + `重扫 ${refreshMs} ms，目标「${target}」`)
}

const win32 = await loadWin32(process.env)
if (!win32.available) {
  console.error(`[rampartd] Win32 能力不可用：${win32.error}`)
  process.exit(1)
}
const api = win32.api

const all = enumerateProcesses(api)
const rootPid = pickTreeRoot(all, target)
if (rootPid === undefined) {
  console.error(`[rampartd] 找不到运行中的 ${target}，无法附加`)
  process.exit(1)
}

const job = createCapJob(api, { memoryMb, cpuPercent })

/**
 * 守夜进程**不加入**自己建的 Job。
 *
 * ## 实测（`npm run probe:nesting`，结论固化在这里）
 *
 *   先自加入、再拉目标  → 自己 `joined`，目标 `failed(5)`
 *   先拉目标、再自加入  → 目标 `joined`，自己 `failed(5)`
 *
 * 两个方向都失败一半，说明**顺序无关，自加入本身就是错的**：Windows 的 Job 嵌套按
 * **父子层级**成立，不是「先到先得」。某个进程一进新 Job，那个 Job 就成了
 * 「该进程原来所在 Job」的子 Job；另一端（还留在父 Job 里的目标）就跨了层级 ——
 * 拒绝码是 `ERROR_ACCESS_DENIED(5)`，与「没权限」同码，极易误诊成 ACL 问题。
 *
 * 守夜进程只持句柄；后代继承靠的是**目标进程**在 Job 里（目标一进 Job，
 * 它之后 spawn 的子孙自动继承）。守夜进程若要覆盖自己，代价是丢整份覆盖率，
 * 得不偿失 —— 它本来就只是记账者。
 */
const selfJoin = 'skipped'
const selfJoined = false

// 先落一次状态再开始扫：插件可能在下一帧就读它，读到「没有文件」会显示未生效。
const state = {
  at: new Date().toISOString(),
  daemonPid: process.pid,
  target,
  rootPid,
  memoryMb,
  cpuPercent,
  refreshMs,
  selfJoined,
  selfJoin,
  /** 失败的 assign 会附内核错误码：只有 5 与「权限」同码，需要人看得见。 */
  joinFailures: 0,
  members: [],
  covered: 0,
  total: 0,
  peakMb: 0,
}

/**
 * 扫一遍目标树，补入新进程，刷新心跳。
 * @returns {void}
 */
function scan() {
  const processes = enumerateProcesses(api)
  // 根进程可能已经换过（DSH 重启）。重算而不是沿用：沿用会让覆盖率永久停在旧树上。
  const root = pickTreeRoot(processes, target)
  if (root === undefined) {
    const accounting = readJobAccounting(api, job)
    state.at = new Date().toISOString()
    state.members = []
    state.covered = 0
    state.total = 0
    state.peakMb = Math.round(accounting.peakJobMb * 10) / 10
    writeHardcapState(state, process.env)
    return
  }
  const tree = collectSubtree(processes, root)
  const members = tree.map((item) => {
    const join = joinJob(api, job, item.pid)
    // 只有 `joined` / `already` 才算**真的**在 Job 里。`assign-failed(5)` 是失败 ——
    // 早先这里写成 `!== 'failed'`，结果把每个失败都报成「已覆盖」，面板显示 100% 而实际是 0。
    return { pid: item.pid, name: item.name, inJob: join === 'joined' || join === 'already', join }
  })
  const accounting = readJobAccounting(api, job)
  state.at = new Date().toISOString()
  state.rootPid = root
  state.members = members
  state.covered = members.filter((item) => item.inJob).length
  state.total = members.length
  state.joinFailures = members.filter((item) => item.inJob !== true).length
  state.peakMb = Math.round(accounting.peakJobMb * 10) / 10
  state.activeProcesses = accounting.activeProcesses
  writeHardcapState(state, process.env)
}

scan()

/**
 * 收尾：落状态 → 关句柄 → 限额释放。**不杀 DSH**（没设 KILL_ON_JOB_CLOSE）。
 * @returns {void}
 */
function shutdown() {
  clearInterval(timer)
  try {
    api.closeHandle(job)
  } catch {
    /* 已经关了 */
  }
  // 删状态文件而不是写「已释放」：插件靠 `existsSync` 判断有没有墙，
  // 多一个状态值就多一条永远对不上的分支。
  removeHardcapState(process.env)
  process.exit(0)
}

/**
 * 重扫定时器。
 *
 * **不能 `unref()`**：踩过 —— 一旦 unref，事件循环里就只剩那个永远不 resolve 的
 * 顶层 await，Node 判定「没有活要干」直接退出，并打出
 * `Detected unsettled top-level await`。退出时句柄关闭 → 硬顶立刻消失，
 * 而状态文件里还留着最后一轮的心跳 —— 表现为「面板显示生效、实际没有墙」。
 *
 * 这个定时器就是守夜进程「活着」的唯一凭据，必须让它撑住事件循环。
 */
const timer = setInterval(() => {
  try {
    scan()
  } catch (error) {
    // 单轮读表失败不该让守夜进程退出：它一退，整道硬顶就没了。
    console.error(`[rampartd] 重扫失败：${error.message}`)
  }
}, refreshMs)

process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
process.on('SIGHUP', shutdown)
process.on('exit', () => {
  try {
    api.closeHandle(job)
  } catch {
    /* 进程正在退出 */
  }
})

console.log(`[rampartd] 已附加：内存 ${memoryMb} MB${cpuPercent > 0 ? `，CPU ${cpuPercent}%` : ''}`
  + `；目标 ${target}（根 pid ${rootPid}），selfJoin=${selfJoin}，每 ${refreshMs} ms 重扫`)
console.log(`[rampartd] 撤销：node scripts/rampartd.mjs release（或杀掉 pid ${process.pid}）`)
