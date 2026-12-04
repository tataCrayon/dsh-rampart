/**
 * Job 嵌套的**顺序无关性**实测（PLAN-0.4.0 §7 的补充结论）。
 *
 * ## 它回答什么
 *
 * 「把目标进程塞进新建的 Job」时，谁先进谁后进有没有关系？直觉上「先让新 Job 有个成员
 * （自加入），再拉目标进来」应该更顺 —— 实测正好相反：
 *
 *   先自加入、再 assign 目标 → `failed(5)`
 *   先 assign 目标、再自加入 → 目标进去了，自己 `failed(5)`
 *
 * 也就是说：**顺序无关，自加入本身就是错的**。
 *
 * ## 为什么
 *
 * Windows 的 Job 嵌套按**父子层级**成立，不是「先到先得」。一旦某个进程进了新 Job，
 * 那个 Job 就变成了「该进程原来所在 Job」的子 Job；此时另一端（还留在父 Job 里的目标）
 * 就跨了层级，`AssignProcessToJobObject` 拒绝，返回 `ERROR_ACCESS_DENIED(5)` ——
 * 与「没权限」同一个错误码，所以特别容易误诊成权限问题，去查 ACL、查 token，白查一天。
 *
 * ## 结论（已固化进 `scripts/rampartd.mjs`）
 *
 * 守夜进程**自己绝不 join** 它建的 Job。它只持句柄；覆盖率靠目标树在 Job 内实现
 * （目标一进 Job，它之后 spawn 的子孙自动继承）。
 */

import { spawn } from 'node:child_process'
import { linkSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createCapJob } from '../lib/hardcap.js'
import { loadWin32 } from '../lib/win32.js'

/** 加入 Job 所需的访问位（含 `PROCESS_TERMINATE`，少了会得到误导性的 5）。 */
const ACCESS = 0x0001 | 0x0100 | 0x0200 | 0x0400

const win32 = await loadWin32(process.env)
if (!win32.available) {
  console.log(`跳过：Win32 能力不可用（${win32.error}）`)
  process.exit(0)
}
const api = win32.api

const dir = mkdtempSync(join(tmpdir(), 'rampart-nest-'))
const hostExe = join(dir, 'rampart-nest-host.exe')
linkSync(process.execPath, hostExe)

/**
 * 目标脚本：先自建一个 `KILL_ON_JOB_CLOSE` 私有 Job 把自己放进去（模拟 DSH 的工具子进程），
 * 再长睡。私 Job 的句柄不关，限额才一直生效。
 */
const targetScript = join(dir, 'target.js')
writeFileSync(targetScript, `
import { loadWin32 } from ${JSON.stringify(new URL('../lib/win32.js', import.meta.url).href)}
const win32 = await loadWin32({})
const api = win32.api
const job = api.createJobObjectW(null, null)
const info = Buffer.alloc(144)
info.writeUInt32LE(0x2000, 16)
api.setInformationJobObject(job, 9, info, info.length)
const handle = api.openProcess(${ACCESS}, 0, process.pid)
const joined = api.assignProcessToJobObject(job, handle) !== 0
api.closeHandle(handle)
console.log('PRIVATE_JOB=' + joined)
setTimeout(() => {}, 60000)
`, 'utf8')

/**
 * 判断 pid 是否在指定 Job 内（`job` 省略 = 任意 Job）。
 * @param {any} job Job 句柄。
 * @param {number} pid 进程 id。
 * @returns {boolean} 是否在内。
 */
function inJob(job, pid) {
  if (typeof api.isProcessInJob !== 'function') return false
  const handle = api.openProcess(ACCESS, 0, pid)
  if (!handle) return false
  try {
    const out = Buffer.alloc(4)
    return api.isProcessInJob(handle, job, out) ? out.readInt32LE(0) === 1 : false
  } finally {
    api.closeHandle(handle)
  }
}

/**
 * 把 pid 放进 Job 并返回结果串（失败时带内核错误码）。
 * @param {any} job Job 句柄。
 * @param {number} pid 进程 id。
 * @returns {string} `joined` / `already` / `failed(code)` / `open-failed`。
 */
function put(job, pid) {
  const handle = api.openProcess(ACCESS, 0, pid)
  if (!handle) return 'open-failed'
  try {
    if (inJob(job, pid)) return 'already'
    if (api.assignProcessToJobObject(job, handle) !== 0) return 'joined'
    return typeof api.getLastError === 'function' ? `failed(${api.getLastError()})` : 'failed'
  } finally {
    api.closeHandle(handle)
  }
}

const target = spawn(process.execPath, [targetScript], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
let output = ''
target.stdout.on('data', (chunk) => { output += chunk.toString() })
await new Promise((resolve) => setTimeout(resolve, 2500))

console.log(`逻辑核: ${(await import('node:os')).cpus().length}`)
console.log(`目标 ${target.pid} 自建私有 Job：${output.includes('PRIVATE_JOB=true')}`)
console.log(`目标在任意 Job 内：${inJob(null, target.pid)}`)
console.log('---')

const selfFirst = createCapJob(api, { memoryMb: 2048 })
const a1 = put(selfFirst, process.pid)
const a2 = put(selfFirst, target.pid)
api.closeHandle(selfFirst)
console.log(`顺序 S（先自加入，再拉目标）：自己=${a1}  目标=${a2}`)

const targetFirst = createCapJob(api, { memoryMb: 2048 })
const b1 = put(targetFirst, target.pid)
const b2 = put(targetFirst, process.pid)
api.closeHandle(targetFirst)
console.log(`顺序 T（先拉目标，再自加入）：目标=${b1}  自己=${b2}`)

console.log('---')
const consistent = a2 !== 'joined' && b2 !== 'joined' && b1 === 'joined'
console.log(consistent
  ? 'RESULT: PASS — Job 嵌套按父子层级成立：目标能进、自己进不去；顺序无关，自加入本身就是错的'
  : `RESULT: FAIL — 与既有结论不符（a2=${a2} b1=${b1} b2=${b2}）`)

try {
  target.kill()
} catch {
  /* 已退出 */
}
rmSync(dir, { recursive: true, force: true })
if (!consistent) process.exit(1)
