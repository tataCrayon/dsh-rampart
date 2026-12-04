/**
 * M0-P3：硬顶的「覆盖率」到底能不能保证？
 *
 * ## 三个必须分开量的问题
 *
 *   1. **继承**：宿主进外层 Job 后，它**后来** spawn 的子进程是不是一出生就是成员？
 *      （P1 验的是「先出生、后 assign」的事后附加路径，不是这条）
 *   2. **逃逸**：子进程能不能用 `CREATE_BREAKAWAY_FROM_JOB` 跑出外层 Job？
 *      能逃，覆盖率就只是「尽力而为」，面板必须如实显示，不能标绿。
 *   3. **DSH 形态**：子进程自建私有 Job（`dsh-subprocess-local` 的做法）之后，
 *      外层 Job 的**内存限额**是否仍然约束它？
 *
 * ## 为什么逃逸必须真测
 *
 * `CREATE_BREAKAWAY_FROM_JOB` 的行为有一条容易记反的规则：
 *   - Job **允许** breakaway（`JOB_OBJECT_LIMIT_BREAKAWAY_OK` / `SILENT_BREAKAWAY_OK`）→ 能逃
 *   - Job **不允许** → `CreateProcess` 直接**失败**（ERROR_ACCESS_DENIED），不是「逃出去但没限额」
 * 两种结局对我们都重要：前者意味着覆盖率无法保证，后者意味着「想逃的进程根本起不来」——
 * 而 DSH 若依赖 breakaway，那就是我们会把它的工具进程**弄坏**。所以必须实测。
 *
 * 用法：node scripts/probe-coverage.mjs
 */

import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createJob, inJob, joinJob, jobAccounting, loadBindings, resolveWin32Path, sleep } from './probe-lib.mjs'

const CHILD = fileURLToPath(new URL('./probe-m0-child.mjs', import.meta.url))
const OUTER_CAP_MB = 512

/** `CreateProcess` 标志。 */
const CREATE_FLAGS = Object.freeze({
  BREAKAWAY_FROM_JOB: 0x0100_0000,
  NO_WINDOW: 0x0800_0000,
  NEW_PROCESS_GROUP: 0x0000_0200,
})

const api = await loadBindings()
const dir = mkdtempSync(join(tmpdir(), 'rampart-m0-p3-'))

/**
 * 读报告。
 * @param {string} path 路径。
 * @returns {object | null} 报告。
 */
function readReport(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
}

/**
 * 起一个子进程并等它就绪。
 * @param {string} tag 标记。
 * @param {string} mode 子进程模式。
 * @returns {Promise<{child: import('node:child_process').ChildProcess, reportPath: string, goFile: string}>} 句柄。
 */
async function startChild(tag, mode) {
  const reportPath = join(dir, `${tag}.json`)
  const goFile = join(dir, `${tag}.go`)
  const child = spawn(process.execPath, [CHILD, mode, reportPath, goFile], { stdio: 'ignore', windowsHide: true })
  const deadline = Date.now() + 20_000
  while (Date.now() < deadline) {
    if (readReport(`${reportPath}.ready`) !== null) break
    await sleep(50)
  }
  return { child, reportPath, goFile }
}

/**
 * 等子进程退出，超时就杀。
 * @param {import('node:child_process').ChildProcess} child 子进程。
 * @param {number} timeoutMs 上限。
 * @returns {Promise<object>} 退出信息。
 */
function waitExit(child, timeoutMs = 90_000) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      child.kill()
      resolve({ code: null, signal: 'timeout' })
    }, timeoutMs)
    child.on('exit', (code, signal) => {
      clearTimeout(timer)
      resolve({ code, signal })
    })
  })
}

/**
 * 用 `CreateProcessW` 起一个子进程，可选择带 `CREATE_BREAKAWAY_FROM_JOB`。
 *
 * 不定义 `STARTUPINFOW` 结构体，直接给一块零填充的 104 字节缓冲（x64 的 sizeof）：
 * 我们只需要 `cb` 正确，其余字段留 0 就是「用默认值」。`PROCESS_INFORMATION` 24 字节同理。
 * @param {string} commandLine 完整命令行。
 * @param {number} flags 创建标志。
 * @returns {{ok: boolean, pid?: number, error?: string}} 结果。
 */
async function createProcess(commandLine, flags) {
  const koffi = await importKoffi()
  const kernel32 = koffi.load('kernel32.dll')
  const CreateProcessW = kernel32.func(
    'int CreateProcessW(void *app, void *cmd, void *pa, void *ta, int inherit, uint32 flags, void *env, void *cwd, void *si, void *pi)',
  )
  const startup = Buffer.alloc(104)
  startup.writeUInt32LE(104, 0)
  const info = Buffer.alloc(24)
  const command = Buffer.from(`${commandLine}\0`, 'utf16le')
  const ok = CreateProcessW(null, command, null, null, 0, flags, null, null, startup, info)
  if (ok === 0) return { ok: false, error: 'CreateProcessW failed' }
  return { ok: true, pid: info.readUInt32LE(16) }
}

/**
 * 加载 koffi（与 DSH 用的是同一份）。
 * @returns {Promise<any>} koffi 模块。
 */
async function importKoffi() {
  const win32 = resolveWin32Path()
  const base = win32.replace(/[\\/]@deepseek-ai[\\/]dsh-win32-process[\\/].*$/, '')
  const koffiPath = join(base, 'koffi', 'index.js')
  const mod = await import(pathToFileURL(koffiPath).href)
  return mod.default ?? mod
}

console.log('=== A：普通 spawn 的子进程是否自动继承外层 Job ===')
const outer = createJob(api, { jobMemoryMb: OUTER_CAP_MB })
const selfJoin = joinJob(api, outer, process.pid)
console.log(`  探针自己进外层 Job：${selfJoin}`)

const plain = await startChild('plain', 'noinner')
const plainInherited = inJob(api, plain.child.pid, outer)
console.log(`  普通 spawn 的子进程 ${plain.child.pid} 自动在外层 Job 内：${plainInherited}（应为 true）`)

console.log('\n=== B：带 CREATE_BREAKAWAY_FROM_JOB 的子进程能不能逃出去 ===')
const breakawayReport = join(dir, 'breakaway.json')
const breakawayCommand = `"${process.execPath}" -e "require('node:fs').writeFileSync(${JSON.stringify(breakawayReport)}, JSON.stringify({pid:process.pid}));setTimeout(()=>{},3000)"`
const breakaway = await createProcess(breakawayCommand, CREATE_FLAGS.BREAKAWAY_FROM_JOB | CREATE_FLAGS.NO_WINDOW)
let breakawayConclusion = '未能发起'
/** 逃逸与否必须在这里定下来：`outer` 句柄下面就要关掉，关了之后 `IsProcessInJob` 只会答 false。 */
let escaped = false
if (breakaway.ok) {
  await sleep(800)
  const inOuter = inJob(api, breakaway.pid, outer)
  escaped = !inOuter
  breakawayConclusion = inOuter
    ? `发起成功，但进程 ${breakaway.pid} 仍在外层 Job 内（限额仍在，等于逃不出去）`
    : `发起成功，进程 ${breakaway.pid} 已在外层 Job **之外**（逃逸成功）`
} else {
  breakawayConclusion = `CreateProcess 被内核拒绝（${breakaway.error}）→ 想逃的进程根本起不来`
}
console.log(`  ${breakawayConclusion}`)

console.log('\n=== C：自建私有 Job 的子进程（DSH 形态）还在外层限额之下吗 ===')
const dshLike = await startChild('dshlike', 'inner')
const dshInOuter = inJob(api, dshLike.child.pid, outer)
console.log(`  子进程 ${dshLike.child.pid} 仍在外层 Job 内：${dshInOuter}`)

writeFileSync(plain.goFile, '1')
writeFileSync(dshLike.goFile, '1')
await Promise.all([waitExit(plain.child), waitExit(dshLike.child)])
await sleep(300)

const plainReport = readReport(plain.reportPath)
const dshReport = readReport(dshLike.reportPath)
const accounting = jobAccounting(api, outer)
const plainMb = plainReport?.allocMb ?? 0
const dshMb = dshReport?.allocMb ?? 0
console.log(`  普通子进程吃到 ${plainMb} MB，撞墙=${plainReport?.crashed === true}`)
console.log(`  DSH 形态吃到 ${dshMb} MB，撞墙=${dshReport?.crashed === true}`)
console.log(`  两者合计 ${plainMb + dshMb} MB（外层上限 ${OUTER_CAP_MB} MB —— 这是**共享**预算，不是每进程）`)
console.log(`  外层 Job 记账：${JSON.stringify(accounting)}`)
// ⚠️ 顺序有讲究：`escaped` 在 B 段就算好了。一旦在这里关掉 `outer`，
// `IsProcessInJob(pid, outer)` 只会答 false（Job 都销毁了），逃逸判定会假阳性。
api.closeHandle(outer)

console.log('\n=== 结论 ===')
const inherited = plainInherited === true
const sharedBudgetHeld = plainMb + dshMb <= OUTER_CAP_MB * 1.1
const nestedCovered = dshInOuter === true && sharedBudgetHeld

if (!inherited) {
  console.log('RESULT: FAIL — 普通 spawn 都不继承外层 Job，硬顶只能靠事后重扫补 assign')
} else if (escaped) {
  console.log('RESULT: FAIL — 子进程能 breakaway 逃出外层 Job，覆盖率无法保证；面板必须显示真实覆盖')
} else if (!nestedCovered) {
  console.log('RESULT: FAIL — 自建私有 Job 的子进程不受外层限额约束，硬顶只能当「宿主挡板」')
} else {
  console.log('RESULT: PASS — 后代自动继承、breakaway 不成立、嵌套 Job 下限额仍生效：硬顶能覆盖整树')
}

rmSync(dir, { recursive: true, force: true })
