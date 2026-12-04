/**
 * 关键诊断：事后附加（`rampartd attach`）到底覆盖了 DSH 树的多少？
 *
 * 实测现象（2026-12-04，用户桌面 profile）：
 *   covered 1/21，其余 20 个全是 `assign-failed(5)`；13 个是 DeepSeek Harness.exe
 *   的兄弟进程（renderer / GPU / utility），还有 powershell / python 子进程。
 *   而 Job 记账里的峰值只有 167~263 MB，DSH 整树提交量是 ~2.9 GB —— 差一个数量级。
 *
 * 如果这个诊断成立，结论就很重要：**事后 attach 在 Electron 应用上是基本无效的**。
 * Chromium 把每个子进程放进自己的 Job（沙箱），那些 Job 不允许再被套进来，
 * 于是内存硬顶只看得见根进程，永远数不到真正吃内存的 renderer。
 *
 * 本探针要回答两个问题：
 *   Q1 根进程加入我们的 Job 之后，**新 spawn 的**子进程会不会自动继承？
 *      会 → 硬顶对「后续新起的活」有效，对「已经在跑的 renderer」无效。
 *   Q2 `assign-failed(5)` 是不是因为目标已经在某个 Job 里？
 *      是 → 事后附加这条路在 Electron 上就是死路，只能靠「启动壳」在建 Job 之后
 *           再 spawn DSH（`scripts/verify-launcher-job.mjs` 覆盖的那条路）。
 */

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { resolveWin32Path } from '../scripts/probe-lib.mjs'

const MOD = resolveWin32Path()
assert.ok(existsSync(MOD), `找不到 dsh-win32-process：${MOD}`)
const mod = await import(pathToFileURL(MOD).href)
const api = mod.extendWin32ProcessBindings(({ kernel32 }) => ({
  openProcess: kernel32.func('void *OpenProcess(uint32 access, int inherit, uint32 pid)'),
  closeHandle: kernel32.func('int CloseHandle(void *h)'),
  createJobObjectW: kernel32.func('void *CreateJobObjectW(void *sa, void *name)'),
  setInformationJobObject: kernel32.func('int SetInformationJobObject(void *job, int cls, void *info, uint32 len)'),
  assignProcessToJobObject: kernel32.func('int AssignProcessToJobObject(void *job, void *proc)'),
  isProcessInJob: kernel32.func('int IsProcessInJob(void *proc, void *job, void *out)'),
  getLastError: kernel32.func('uint32 GetLastError()'),
}))

const ACCESS = 0x0001 | 0x0100 | 0x0200 | 0x0400
const statePath = join(
  process.env.DSH_PROFILE_DIR ?? 'D:/Users/zigang.wang/.dsh/profiles/desktop',
  'rampart.hardcap.json',
)
if (!existsSync(statePath)) {
  console.error(`没有硬顶状态文件（${statePath}）—— 先跑 rampartd attach`)
  process.exit(1)
}
const state = JSON.parse(readFileSync(statePath, 'utf8'))

const inAnyJob = (pid) => {
  const handle = api.openProcess(ACCESS, 0, pid)
  if (!handle) return 'open-failed'
  try {
    const out = Buffer.alloc(4)
    return api.isProcessInJob(handle, null, out) ? out.readInt32LE(0) === 1 : 'query-failed'
  } finally {
    api.closeHandle(handle)
  }
}

console.log(`== Q1：状态文件里 ${state.covered}/${state.total} 覆盖 ==`)
const failed = state.members.filter((m) => !m.inJob)
const byName = {}
for (const m of failed) byName[m.name] = (byName[m.name] ?? 0) + 1
console.log('失败成员按映像名:', JSON.stringify(byName))
console.log(`根进程 pid=${state.rootPid} 在任意 Job 里？${inAnyJob(state.rootPid)}`)
for (const m of failed.slice(0, 3)) {
  console.log(`  失败样本 pid=${m.pid} (${m.name}) 在任意 Job 里？${inAnyJob(m.pid)} join=${m.join}`)
}

console.log('')
console.log('== Q2：根进程在一个我们新建的 Job 里时，它新 spawn 的子进程会继承吗 ==')
const job = api.createJobObjectW(null, null)
const rootHandle = api.openProcess(ACCESS, 0, state.rootPid)
if (!rootHandle) {
  console.log('拿不到根进程句柄（权限不足），跳过 Q2')
} else {
  const assigned = api.assignProcessToJobObject(job, rootHandle)
  api.closeHandle(rootHandle)
  if (!assigned) {
    console.log(`根进程也塞不进新 Job（err=${api.getLastError()}）—— 事后附加连根都进不去`)
  } else {
    // 根进程已经在 rampartd 的 Job 里，再塞进我们的 Job 会失败；这里只在成功时继续测。
    const probe = spawn(process.execPath, ['-e', 'setTimeout(()=>{},30000)'], { stdio: 'ignore', windowsHide: true })
    await new Promise((r) => setTimeout(r, 800))
    const out = Buffer.alloc(4)
    const handle = api.openProcess(ACCESS, 0, probe.pid)
    const ours = handle && api.isProcessInJob(handle, job, out)
    console.log(`  新 spawn 的 node（父是本诊断进程，不是根进程）在我们的 Job 里？`
      + `${ours ? out.readInt32LE(0) === 1 : 'query-failed'}`)
    if (handle) api.closeHandle(handle)
    probe.kill()
  }
}
api.closeHandle(job)

console.log('')
console.log('== 结论要点 ==')
console.log(`Job 记账峰值 ${state.peakMb} MB，而 DSH 整树提交量另行读（见 /rampart/api/stats 的 budget.usedMb）`)
console.log(`覆盖率 ${state.covered}/${state.total} = ${(state.covered / Math.max(1, state.total) * 100).toFixed(0)}%`)
