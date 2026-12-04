/**
 * 硬顶层的纯函数测试：缓冲区布局、状态文件归一化、过期判定。
 *
 * ## 为什么布局要单测
 *
 * 偏移差 8 字节**不会报错**：`SetInformationJobObject` 照样返回成功，只是把限额写到了
 * `EndOfJobTimeAction` 之类的字段上，于是限额「设成功了但根本不生效」。
 * 这类 bug 只能靠断言具体偏移来防。
 *
 * 状态文件的过期判定同理：写错方向就会把「守夜进程已死」显示成「墙还在」，
 * 而一个显示绿色的失效保护比不显示更危险。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  CPU_RATE_FLAGS,
  CPU_RATE_SIZE,
  JOB_CPU_RATE_CLASS,
  createCapJob,
  cpuRateBuffer,
  jobLimitBuffer,
  readHardcapState,
  removeHardcapState,
  resolveHardcapFile,
  summarizeHardcap,
  writeHardcapState,
} from '../lib/hardcap.js'

test('jobLimitBuffer：LimitFlags 在偏移 16，JobMemoryLimit 在偏移 120', () => {
  const info = jobLimitBuffer({ jobMemoryMb: 8192 })
  assert.equal(info.length, 144, 'JOBOBJECT_EXTENDED_LIMIT_INFORMATION 必须是 144 字节')
  // JOB_OBJECT_LIMIT_JOB_MEMORY = 0x0200
  assert.equal(info.readUInt32LE(16), 0x0200)
  assert.equal(Number(info.readBigUInt64LE(120)) / 1_048_576, 8192)
})

test('jobLimitBuffer 默认**不**设 KILL_ON_JOB_CLOSE', () => {
  // 这条是安全边界：守夜进程一崩就顺手杀光整棵 DSH 树，是本插件最不能犯的错。
  const info = jobLimitBuffer({ jobMemoryMb: 4096 })
  assert.equal(info.readUInt32LE(16) & 0x2000, 0, '默认不得带 KILL_ON_JOB_CLOSE')
  const withKill = jobLimitBuffer({ jobMemoryMb: 4096, killOnClose: true })
  assert.equal(withKill.readUInt32LE(16) & 0x2000, 0x2000, '显式要求时才允许带')
})

test('cpuRateBuffer：CpuRate 是「百分之一的百分比」，不是百分比', () => {
  const info = cpuRateBuffer(20)
  assert.equal(info.length, CPU_RATE_SIZE)
  assert.equal(info.readUInt32LE(0), CPU_RATE_FLAGS.ENABLE | CPU_RATE_FLAGS.HARD_CAP)
  // 20% -> 2000。写成 20 等于 0.2%，整棵树会慢到像死机。
  assert.equal(info.readUInt32LE(4), 2000)
})

test('cpuRateBuffer 夹在 1~100%：下限是 1%（CpuRate=100），不是 1', () => {
  // 这条原来断言的是 `1`（注释写「下限 1（0.01%）」）—— 那是在 `CpuRate` 的单位里
  // 夹，而不是在**百分比**里夹，于是 `--cpu 0` 会下发 0.01%：DSH 不报错，只是慢到
  // 连界面都刷不动。整个 API 的单位都是「百分之一的百分比」，夹子也必须同单位。
  assert.equal(cpuRateBuffer(0).readUInt32LE(4), 100, '0% 夹到 1%（= CpuRate 100）')
  assert.equal(cpuRateBuffer(300).readUInt32LE(4), 10_000, '上限 100%')
  assert.equal(cpuRateBuffer(1).readUInt32LE(4), 100, '1% = CpuRate 100')
  assert.equal(cpuRateBuffer(0.5).readUInt32LE(4), 100, '不足 1% 也夹到 1%')
})

test('JOB_CPU_RATE_CLASS 必须是 15，不是 10', () => {
  // 10 是 JobObjectJobSetInformation，拿它调 SetInformationJobObject 会返回
  // ERROR_BAD_LENGTH(24)，看起来像结构体长度错，其实是类号错。踩过一次。
  assert.equal(JOB_CPU_RATE_CLASS, 15)
})

test('summarizeHardcap：没文件时一切为假，不报「生效」', () => {
  const state = summarizeHardcap(null)
  assert.equal(state.configured, false)
  assert.equal(state.active, false)
  assert.equal(state.memoryMb, 0)
})

test('summarizeHardcap：心跳新鲜 + 有上限 + 覆盖率非零 才算 active', () => {
  const now = Date.now()
  const fresh = summarizeHardcap(
    { at: new Date(now - 1000).toISOString(), daemonPid: 42, memoryMb: 8192, covered: 5, total: 5 },
    { now },
  )
  assert.equal(fresh.active, true)
  // 三个必要条件缺一不可：只判 memoryMb > 0 会把「守夜进程已死」显示成生效。
  assert.equal(summarizeHardcap({ at: new Date(now).toISOString(), memoryMb: 8192, covered: 0, total: 5 }, { now }).active, false)
  assert.equal(summarizeHardcap({ at: new Date(now).toISOString(), covered: 5, total: 5 }, { now }).active, false)
})

test('summarizeHardcap：心跳过期判 stale 且 active=false', () => {
  const now = Date.now()
  const stale = summarizeHardcap(
    { at: new Date(now - 60_000).toISOString(), daemonPid: 42, memoryMb: 8192, covered: 5, total: 5 },
    { now, staleAfterMs: 15_000 },
  )
  assert.equal(stale.stale, true)
  assert.equal(stale.active, false, '过期的墙不是墙，不能显示成生效')
  assert.ok(stale.ageMs >= 60_000)
})

test('summarizeHardcap：时间戳坏掉时按过期处理，不抛', () => {
  const state = summarizeHardcap({ at: 'not-a-date', memoryMb: 8192, covered: 1, total: 1 })
  assert.equal(state.stale, true)
  assert.equal(state.active, false)
  assert.equal(state.ageMs, null)
})

test('状态文件读写：原子替换、可删、读到坏 JSON 当成「没有硬顶」', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rampart-hardcap-'))
  const env = { DSH_PROFILE_DIR: dir }
  try {
    assert.equal(resolveHardcapFile(env), join(dir, 'rampart.hardcap.json'))
    assert.equal(readHardcapState(env).configured, false, '没有文件时 configured=false')

    const written = writeHardcapState({ at: new Date().toISOString(), memoryMb: 4096, covered: 2, total: 2 }, env)
    assert.equal(written.ok, true)
    assert.equal(readHardcapState(env).memoryMb, 4096)

    assert.equal(removeHardcapState(env), true)
    assert.equal(readHardcapState(env).configured, false)
    assert.equal(removeHardcapState(env), false, '重复删不报错')

    // 写坏一个文件：必须退化成「没有硬顶」，而不是抛异常把 tick() 打断。
    writeFileSync(join(dir, 'rampart.hardcap.json'), '{ not json', 'utf8')
    assert.equal(readHardcapState(env).configured, false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('resolveHardcapFile：没有 profile 目录时返回 undefined', () => {
  assert.equal(resolveHardcapFile({}), undefined)
  assert.equal(writeHardcapState({ at: new Date().toISOString() }, {}).ok, false)
})

test('createCapJob：设置失败时关句柄并抛错，不泄漏 Job 句柄', () => {
  // 假绑定：第二个 SetInformationJobObject 失败（模拟类号写错 / 内核拒绝）。
  const closed = []
  const calls = []
  let count = 0
  const api = {
    createJobObjectW: () => 'job-handle',
    setInformationJobObject: (_job, cls) => {
      calls.push(cls)
      count += 1
      return count === 1 ? 1 : 0
    },
    closeHandle: (handle) => { closed.push(handle) },
  }
  assert.throws(() => createCapJob(api, { memoryMb: 4096, cpuPercent: 50 }), /CPU_RATE_CONTROL/)
  assert.deepEqual(closed, ['job-handle'], '失败时必须关掉 Job，否则句柄泄漏')
  assert.deepEqual(calls, [9, 15], '内存用 EXTENDED_LIMIT(9)，CPU 用 CPU_RATE_CONTROL(15)')
})

test('createCapJob：不传 CPU 时不碰 15 号信息类', () => {
  const calls = []
  const api = {
    createJobObjectW: () => 'job',
    setInformationJobObject: (_job, cls) => { calls.push(cls); return 1 },
    closeHandle: () => {},
  }
  createCapJob(api, { memoryMb: 2048 })
  assert.deepEqual(calls, [9], '只设内存时不该多发一次 syscall')
})

test('cpuRateBuffer：NaN 必须夹到 1%，绝不能写出 CpuRate=0', () => {
  // `writeUInt32LE(NaN)` 写出的是 0，而内核把 `CpuRate=0` 当 1‰ 处理 ——
  // 表现是「DSH 突然慢到像死机」，不是报错。所以非有限值一律夹到下限。
  const nan = cpuRateBuffer(Number.NaN)
  assert.equal(nan.readUInt32LE(4), 100, 'NaN 要变成 1%（CpuRate=100），不是 0')
  assert.equal(cpuRateBuffer(60).readUInt32LE(4), 6000, '20% 写 2000，所以 60% 写 6000')
  assert.equal(cpuRateBuffer(0).readUInt32LE(4), 100, '0 不是「关闭」，是 1‰；夹到 1%')
  assert.equal(cpuRateBuffer(150).readUInt32LE(4), 10_000, '超过 100% 夹到 100%')
  assert.equal(cpuRateBuffer(60).readUInt32LE(0), 0x5, 'ENABLE|HARD_CAP')
  assert.equal(cpuRateBuffer(60, false).readUInt32LE(0), 0x1, '权重模式只 ENABLE')
})

test('summarizeHardcap：覆盖率过低要标 degraded —— 墙在但一大半内存不受限', () => {
  // 真机实测（`npm run probe:attach-coverage`，2026-12-04）：Electron 的事后附加只能
  // 盖住 1/17 ≈ 6%，因为 Chromium 把每个 renderer 放进自己的沙箱 Job，那些 Job 不允许
  // 再被套进来。而 renderer 才是吃内存的那一群。
  //
  // 这种读数如果和「100% 覆盖」显示成同一个绿色，用户会以为「已经兜住了」——
  // 那比不显示更危险。所以 `coverage` 与 `degraded` 必须是独立字段。
  const fresh = new Date().toISOString()
  const low = summarizeHardcap({ at: fresh, memoryMb: 12000, covered: 1, total: 17 })
  assert.equal(low.active, true, '墙确实在（心跳新鲜 + 有上限 + 有覆盖），这部分不能骗人')
  // 覆盖率保留原始精度（1/17），不做四舍五入 —— 展示时再格式化。
  assert.equal(low.coverage, 1 / 17, '覆盖率要按实际分数给，不能四舍五入成 1')
  assert.equal(low.degraded, true, '1/17 必须判退化，否则面板会把 6% 画成绿色')

  const full = summarizeHardcap({ at: fresh, memoryMb: 12000, covered: 17, total: 17 })
  assert.equal(full.coverage, 1)
  assert.equal(full.degraded, false, '全覆盖不该报警')

  // 阈值 80%：留出「一两个新进程还没轮到下一轮重扫」的余量。
  assert.equal(summarizeHardcap({ at: fresh, memoryMb: 1, covered: 8, total: 10 }).degraded, false)
  assert.equal(summarizeHardcap({ at: fresh, memoryMb: 1, covered: 7, total: 10 }).degraded, true)
})

test('summarizeHardcap：心跳过期时不谈「覆盖不足」，第一问题是没有守夜进程', () => {
  // 两个问题同时存在时，先说更严重的那一个：把 stale 的场景标成 degraded，
  // 用户会跑去查「为什么只覆盖了 6 个」，而真正该做的是重新 attach。
  const old = new Date(Date.now() - 60_000).toISOString()
  const state = summarizeHardcap({ at: old, memoryMb: 12000, covered: 1, total: 17 })
  assert.equal(state.stale, true)
  assert.equal(state.active, false)
  assert.equal(state.degraded, false, 'stale 时 degraded 必须是 false，别抢走注意力')
})

test('summarizeHardcap：没有 total 时 coverage=0 但不算退化（还没扫完第一轮）', () => {
  const fresh = new Date().toISOString()
  const empty = summarizeHardcap({ at: fresh, memoryMb: 12000, covered: 0, total: 0 })
  assert.equal(empty.coverage, 0)
  assert.equal(empty.active, false, '零覆盖 = 没有墙在保护任何东西')
  assert.equal(empty.degraded, false, 'total 未知时无从谈覆盖率')
})
