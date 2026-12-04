/**
 * 真机验收：守夜进程能不能把硬顶**附加到已经在跑的进程树上**、如实报覆盖率、并且随时能撤销。
 *
 * ## 为什么不用 DSH 自己当靶子
 *
 * 拿正在跑的 `DeepSeek Harness.exe` 试硬顶，一次失误就是把人正在用的会话锁在
 * 一个上限里。所以这里做一个**替身目标**：把 `node.exe` 硬链接成
 * `rampart-test-host.exe`（硬链接不占额外空间），起一棵子进程树当靶子。
 * 映像名唯一，`pickTreeRoot` 就不会误命中别的 node 进程。
 *
 * ## 验什么（与 PLAN 的 A8 / A9 对应）
 *
 *   1. `attach` 之后状态文件的 `covered == total`，且进度是真的（不是写完就算）
 *   2. 目标树里**后来**冒出来的子进程也被纳进来（重扫生效）
 *   3. `release` 之后状态文件消失 → 插件据此显示「未生效」，而不是留着一条假绿
 *   4. 守夜进程被强杀也不会带走目标树（没设 KILL_ON_JOB_CLOSE）
 */

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, linkSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { summarizeHardcap } from '../lib/hardcap.js'
import { enumerateProcesses } from '../lib/tree-stats.js'
import { loadWin32 } from '../lib/win32.js'

const win32 = await loadWin32(process.env)
if (!win32.available) {
  console.log(`跳过：Win32 能力不可用（${win32.error}）`)
  process.exit(0)
}

const RAMPARTD = fileURLToPath(new URL('./rampartd.mjs', import.meta.url))
const IMAGE = 'rampart-test-host.exe'
const CAP_MB = 4096

const dir = mkdtempSync(join(tmpdir(), 'rampart-verify-cap-'))
const hostExe = join(dir, IMAGE)

/**
 * 等一个条件成立，超时就抛。
 * @param {() => boolean} predicate 条件。
 * @param {number} timeoutMs 上限。
 * @param {string} label 用于报错。
 * @returns {Promise<void>} 完成。
 */
async function waitFor(predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error(`等待超时：${label}`)
}

/**
 * 跑一次 rampartd 子命令并取回输出。
 * @param {string[]} args 参数。
 * @returns {Promise<{code: number, out: string}>} 结果。
 */
function runDaemon(args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [RAMPARTD, ...args], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    let out = ''
    child.stdout.on('data', (chunk) => { out += chunk.toString() })
    child.stderr.on('data', (chunk) => { out += chunk.toString() })
    child.on('exit', (code) => resolve({ code: code ?? 0, out }))
  })
}

/**
 * 起一棵替身进程树：父进程再 spawn 一个孙子进程，两者都长睡。
 *
 * 父进程负责**按需**再 spawn 一个后代（看到 `late.flag` 就起）：这样「后冒出来的
 * 后代」确实在替身树里 —— 由验证脚本自己直接 spawn 的话，它的父进程是验证脚本，
 * 根本不在替身树内，测不到重扫。
 * @returns {{root: import('node:child_process').ChildProcess, scriptPath: string}} 句柄。
 */
function spawnFakeTree() {
  const scriptPath = join(dir, 'host.js')
  writeFileSync(scriptPath, `
    const { spawn } = require('node:child_process')
    const { existsSync, writeFileSync } = require('node:fs')
    const grand = spawn(process.execPath, ['-e', 'setTimeout(()=>{}, 120000)'], { stdio: 'ignore' })
    writeFileSync(${JSON.stringify(join(dir, 'tree.json'))}, JSON.stringify({ root: process.pid, grand: grand.pid }))
    const timer = setInterval(() => {
      if (!existsSync(${JSON.stringify(join(dir, 'late.flag'))})) return
      clearInterval(timer)
      const late = spawn(process.execPath, ['-e', 'setTimeout(()=>{}, 120000)'], { stdio: 'ignore' })
      writeFileSync(${JSON.stringify(join(dir, 'late.json'))}, JSON.stringify({ pid: late.pid }))
    }, 100)
    setTimeout(() => {}, 120000)
  `, 'utf8')
  const root = spawn(hostExe, [scriptPath], { stdio: 'ignore', windowsHide: true })
  return { root, scriptPath }
}

// 硬链接而不是复制：IMAGE 是同一个可执行文件的另一个名字，不占额外空间，
// 但映像名唯一（`pickTreeRoot` 靠它定位）。
try {
  linkSync(process.execPath, hostExe)
} catch {
  // 跨卷等场景硬链接会失败，退化为复制（慢一点但一样能用）
  writeFileSync(hostExe, readFileSync(process.execPath))
}

const { root } = spawnFakeTree()
await waitFor(() => existsSync(join(dir, 'tree.json')), 20_000, '替身树起来')
const tree = JSON.parse(readFileSync(join(dir, 'tree.json'), 'utf8'))
console.log(`替身目标：映像 ${IMAGE}，根 ${tree.root}，孙 ${tree.grand}`)

/** 守夜进程句柄，收尾时要杀掉。 */
let daemon = null

try {
  // ---- 1. attach ----
  daemon = spawn(process.execPath, [RAMPARTD, 'attach', '--memory', String(CAP_MB), '--refresh', '800', '--target', IMAGE], {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })
  let daemonOut = ''
  daemon.stdout.on('data', (chunk) => { daemonOut += chunk.toString() })
  daemon.stderr.on('data', (chunk) => { daemonOut += chunk.toString() })

  const statePath = join(process.env.DSH_PROFILE_DIR ?? '', 'rampart.hardcap.json')
  await waitFor(
    () => existsSync(statePath),
    20_000,
    `守夜进程落状态文件（输出：${daemonOut.trim()}）`,
  )
  await waitFor(
    () => {
      try {
        const raw = JSON.parse(readFileSync(statePath, 'utf8'))
        return raw.total >= 2 && raw.covered === raw.total
      } catch {
        return false
      }
    },
    20_000,
    '覆盖率到位',
  )
  const state = summarizeHardcap(JSON.parse(readFileSync(statePath, 'utf8')))
  console.log(`  覆盖率 ${state.covered}/${state.total}，上限 ${state.memoryMb} MB，峰值 ${state.peakMb} MB`)
  assert.equal(state.active, true, '有新鲜心跳 + 上限 + 非零覆盖，必须判为 active')
  assert.ok(state.covered === state.total && state.total >= 2, `覆盖必须完整（${state.covered}/${state.total}）`)

  // ---- 2. 后冒出来的后代也要纳入 ----
  //
  // 让**替身树里的孙子进程**去起这个后代（写 flag 文件），而不是验证脚本自己 spawn：
  // 自己 spawn 的进程父链不在替身树内，测不到「重扫补入新成员」。
  writeFileSync(join(dir, 'late.flag'), '1')
  await waitFor(() => existsSync(join(dir, 'late.json')), 20_000, '替身树里冒出后代')
  const late = JSON.parse(readFileSync(join(dir, 'late.json'), 'utf8'))
  await waitFor(
    () => {
      const raw = JSON.parse(readFileSync(statePath, 'utf8'))
      const hit = raw.members.find((member) => member.pid === late.pid)
      return hit !== undefined && hit.inJob === true
    },
    20_000,
    '新冒出的后代被纳入',
  )
  console.log(`  替身树里新起的 ${late.pid} 在一轮重扫内被纳入`)
  try {
    process.kill(late.pid)
  } catch {
    /* 可能已退出 */
  }

  // ---- 3. release ----
  const released = await runDaemon(['release'])
  console.log(`  release 输出：${released.out.trim().split('\n')[0]}`)
  await waitFor(() => !existsSync(statePath), 20_000, '状态文件消失')
  assert.equal(existsSync(statePath), false, 'release 后状态文件必须消失，插件才不会显示假绿')

  // ---- 4. 目标树没被连带杀掉 ----
  const stillAlive = enumerateProcesses(win32.api).some((item) => item.pid === tree.root)
  assert.equal(stillAlive, true, '释放硬顶不许顺手杀目标树（没设 KILL_ON_JOB_CLOSE）')
  console.log('  目标树在释放后仍存活')
} finally {
  try {
    daemon?.kill()
  } catch {
    /* 已退出 */
  }
  try {
    root.kill()
  } catch {
    /* 已退出 */
  }
  try {
    if (existsSync(hostExe)) unlinkSync(hostExe)
  } catch {
    /* 可能还被占用，临时目录整个删掉即可 */
  }
  rmSync(dir, { recursive: true, force: true })
}

console.log('RESULT: PASS — 硬顶可事后附加、覆盖整树、新后代自动纳入、释放即消失且不杀目标')
