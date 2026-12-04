/**
 * 护栏状态机的运行时实现：把采样、分级、可逆限制、工具闸拼在一起。
 *
 * 与 `pressure.js` 的分工：那边是纯函数（可单测），这边负责副作用
 * （读系统内存、改优先级、冻结进程），因此它的每个副作用都必须**可逆**，
 * 且必须在 `dispose()` 里被撤销。
 */

import { GradeTracker, applyReserve, cpuGradeOf, decideCall, describeState, gradeOf, heavyThresholds, isHeavyTool, normalizeCeiling, normalizeSnapshot, reserveCeilingMb } from './pressure.js'
import { BUDGET_DEFAULTS, TokenBucket, budgetOf, concurrencyOf, rateOf, trendGrade, trendOf, worstOf } from './budget.js'
import { isLifelineTool } from './config.js'
import { readHardcapState, summarizeHardcap } from './hardcap.js'
import { WIN32, fallbackMemoryStatus, loadWin32 } from './win32.js'
import { computeCpu, sampleTree } from './tree-stats.js'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import os from 'node:os'

/**
 * 矛盾自检要连续多少次「等级 critical 但读数宽松」才动手。
 *
 * 3 次是刻意的：`gate()` 每次调用都会 `tick()`，所以「连续 3 次」在扇出时可能
 * 只跨几百毫秒 —— 足够确认「读数一直宽松」，又不至于让用户等一分钟才发现护栏配错了。
 * 写成常量而不是配置项：这是安全阀，不该让人调。
 */
const CONTRADICTION_SAMPLES = 3

/**
 * 采样并归一化一次系统压力。
 * @param {object | undefined} win32 {@link loadWin32} 的返回值。
 * @returns {object} 归一化快照。
 */
export function sampleOnce(win32) {
  try {
    const raw = win32?.available ? win32.memoryStatus() : fallbackMemoryStatus()
    return normalizeSnapshot(raw)
  } catch {
    return normalizeSnapshot(fallbackMemoryStatus())
  }
}

/**
 * 护栏主体。
 *
 * 生命周期只有三段：`start()` 装可逆限制、`tick()` 采样更新等级、`dispose()` 全部撤销。
 * 任何一步失败都只降级能力、不中断插件（护栏自己崩掉比没有护栏更糟）。
 */
export class ResourceGuardian {
  /**
   * @param {object} options 构造参数。
   * @param {object} options.config 已校验的插件配置。
   * @param {(level: string, message: string) => void} [options.log] 日志回调。
   * @param {NodeJS.ProcessEnv} [options.env] 进程环境，测试时注入。
   */
  constructor(options) {
    this.config = options.config
    this.log = options.log ?? (() => {})
    this.env = options.env ?? process.env
    /** patch 里的基线预占额度。用户没覆盖时就是它生效。 */
    this.baseReserveMb = Math.max(0, Math.floor(options.config.reserveMemoryMb ?? 0))
    /**
     * 当前生效的预占额度（MB）。
     *
     * 单独存一份而不是每次读 `this.config.reserveMemoryMb`：面板上调预占**不能**
     * 走 patch 重载 —— 那会把 guardian 整个重建、清掉迟滞状态与被拦计数，
     * 还会重新装一遍优先级/亲和性。这里就地改一个数字，下一轮采样立即按新值算。
     */
    this.reserveMb = this.baseReserveMb
    this.win32 = undefined
    /** 逻辑核数：CPU 百分比的分母。构造时取一次（运行中不会变）。 */
    this.cores = Math.max(1, options.cores ?? os.cpus().length)
    this.tracker = new GradeTracker({
      escalateSamples: options.config.escalateSamples,
      recoverSamples: options.config.recoverSamples,
    })
    // 重活单独一条迟滞链：它的判定阈值被预占线抬高了，与「整机压力」不是同一个量。
    // 共用一个 tracker 会让两条阈值序列互相打断连击，表现为「明明一直越线却升不了级」。
    this.heavyTracker = new GradeTracker({
      escalateSamples: options.config.escalateSamples,
      recoverSamples: options.config.recoverSamples,
    })
    this.snapshot = normalizeSnapshot({})
    /** 展示用的「重活还能再吃多少」：不参与判定，只给面板与工具读数。 */
    this.heavySnapshot = normalizeSnapshot({})
    this.rawGrade = 'normal'
    this.rawHeavyGrade = 'normal'
    this.heavyGrade = 'normal'

    // ---- 0.4.0 预算层的状态 ----
    /**
     * CPU 那条独立迟滞链。
     *
     * 不与内存共用：CPU 是差值量，第一次采样恒为 0，混进内存那条链会让
     * 「内存已经连越 3 次」被一个假 CPU 读数打断（pending 被反复改写）。
     */
    this.cpuTracker = new GradeTracker({
      escalateSamples: options.config.escalateSamples,
      recoverSamples: options.config.recoverSamples,
    })
    /** 最近一次 CPU 读数；`known=false` 表示能力层拿不到，不该显示成 0%。 */
    this.cpu = { cpuPercent: 0, dshCpuPercent: 0, known: false }
    /** 上一份整树读数，用来算 CPU 差值（CPU 必须两次采样才成立）。 */
    this.previousTree = null
    /** 最近若干次采样，只给趋势判定用（保留长度由时间窗决定，最多 32 条）。 */
    this.history = []
    /** 最近一次趋势读数（`tick()` 更新，`state()` 直接透出）。 */
    this.trend = { dropMbPerMin: 0, spanMs: 0, used: 0 }
    /** DSH 整树提交内存（MB）；`undefined` 表示还没采到（第一轮 CPU 差值不可用）。 */
    this.treeCommitMb = undefined
    /** 预算读数（由 `refreshBudget()` 更新）。 */
    this.budget = budgetOf({ config: this.config, snapshot: this.snapshot, treeCommitMb: 0 })
    /** 合成等级：内存 / CPU / 趋势三条取最差。 */
    this.combinedGrade = 'normal'
    /** 重活的令牌桶。 */
    this.bucket = new TokenBucket({ perSecond: null, burst: 1 })
    /** 在飞的重活数（pre-execute 加、post-execute 减）。漏减会永久锁死并发闸。 */
    this.inFlight = 0
    this.peakInFlight = 0
    /** 自检：连续多少次「等级说很紧张，但读数明明很宽松」。 */
    this.contradictionStreak = 0
    this.selfCheckOpen = false
    /** 逃逸文件的状态（存在即只观测）。每次 tick 重读，删掉就恢复强制。 */
    this.safeMode = false
    /**
     * 硬顶读数（由独立守夜进程 `rampartd` 施加，插件只读状态文件）。
     *
     * 插件**绝不**自己去建这个 Job：Job 限额跟着句柄走，插件一 HMR 重载句柄就没了，
     * 墙会在「你正在调参」的瞬间消失又出现。
     */
    this.hardcap = summarizeHardcap(null)

    this.deniedCalls = 0
    this.delayedCalls = 0
    this.queuedCalls = 0
    this.selfCheckOpens = 0
    this.samples = 0
    this.restore = []
    this.started = false
    this.frozenPids = new Set()
    /** 同因去重：上一次计数的时刻，用来把「一次事故十次拒绝」算成一次。 */
    this.lastDenyAt = 0
    /** @type {boolean} 当前是否已经降过优先级（用于避免重复 syscall）。 */
    this.priorityLowered = false
    /** @type {number | undefined} 降级前的原始优先级类，恢复时用。 */
    this.priorityFull = undefined
    /**
     * 生命周期代号。`start()` 在 `await init()` 之后要回头看这个代号有没有变过：
     * 变了说明中途被 `dispose()`（HMR 重载）打断，此时**不能再装限制**，
     * 否则限制按上去就没人撤了。踩过：热重载恰好落在首次加载的窗口里，
     * 优先级被留在了 BELOW_NORMAL。
     * @type {number}
     */
    this.generation = 0
  }

  /** 初始化能力层（只做一次，可重复调用）。 */
  async init() {
    if (this.win32 !== undefined) return this.win32
    this.win32 = await loadWin32(this.env)
    if (!this.win32.available) {
      this.log('warn', `资源护栏：Win32 能力不可用（${this.win32.error}），退化为纯观测模式`)
    }
    return this.win32
  }

  /**
   * 装可逆限制：降优先级、钉核。
   *
   * 两项都必须在 `dispose()` 里恢复。实测（本机 Node 24 + Windows）：
   * 子进程会**继承**当前优先级类，所以这一项对 harness 拉起的 pwsh/node 同样生效。
   * @returns {Promise<void>}
   */
  async start() {
    if (this.started) return
    this.started = true
    const generation = this.generation
    const win32 = await this.init()
    // `init()` 里有一次动态 import，可能耗时几十毫秒；这期间插件可能已经被卸载
    // （HMR 重载、profile 切换）。此时再装限制就是泄漏，必须原样返回。
    if (generation !== this.generation || !this.started) return
    if (!win32.available) return

    // 只有 `below-normal`（永远降）在启动时就动手；`on-pressure` 要等 tick 定级。
    if (this.config.priority === 'below-normal') {
      this.applyPriority('warn', '启动即降')
    }

    const cores = this.config.limitCores
    if (cores > 0) {
      try {
        const { process: procMask, system: sysMask } = win32.getAffinity()
        const target = lowestBitsMask(sysMask, cores)
        if (target !== procMask && win32.setAffinity(target)) {
          this.restore.push(() => win32.setAffinity(procMask))
          this.log('info', `资源护栏：亲和性 0x${procMask.toString(16)} → 0x${target.toString(16)}（限 ${cores} 核）`)
        }
      } catch (error) {
        this.log('warn', `资源护栏：设置亲和性失败（${error.message}）`)
      }
    }

    this.tick()
  }

  /**
   * 读逃逸文件：存在即只观测。
   *
   * 每次 `tick()` 重读而不是启动时读一次：运维在打不开面板、模型也被拦死的时候，
   * 唯一能做的就是 `echo > rampart.safe` —— 那时护栏必须立刻放手，而不是等下一次重启。
   * 反过来，删掉文件也要立刻恢复强制，否则「临时救命」会变成「永久关掉」。
   * @returns {boolean} 是否处于安全模式。
   */
  readSafeMode() {
    const file = this.config.escapeFile
    if (typeof file !== 'string' || file.length === 0) return false
    const profileDir = this.env.DSH_PROFILE_DIR
    const on = profileDir !== undefined && existsSync(join(profileDir, file))
    if (on !== this.safeMode) {
      this.log(on ? 'warn' : 'info', on
        ? `资源护栏：发现 ${file}，停用强制（只保留读数）。删掉该文件即恢复。`
        : `资源护栏：${file} 已删除，恢复强制。`)
    }
    return on
  }

  /**
   * 按当前等级把令牌桶调到对应速率。等级没变时是幂等的（不重置已攒令牌）。
   * @returns {void}
   */
  syncRate() {
    const rate = rateOf(this.effectiveGrade(), this.config)
    this.bucket.configure(rate.perSecond, rate.burst)
  }

  /**
   * 实际参与门禁的等级。
   *
   * `budgetMode: off` 时退回 0.3.3 的语义（只看内存那条重活链），
   * `observe` 时算但不拦，`enforce` 时用合成等级拦。
   * 安全模式与矛盾自检都把 `critical` 降成 `warn`：**只延迟、不拒绝**。
   * @returns {'normal'|'warn'|'critical'} 用于决策的等级。
   */
  effectiveGrade() {
    if (this.safeMode) return 'normal'
    const base = this.config.budgetMode === 'enforce' ? this.combinedGrade : this.heavyTracker.grade
    if (this.selfCheckOpen && base === 'critical') return 'warn'
    return base
  }

  /**
   * 按当前等级决定要不要降优先级。
   *
   * ## 为什么必须是「按需降」而不是「启动就降」
   *
   * 本机实测（i7-13700，8 P 核 + 8 E 核；6 轮交错取中位）：
   *
   * | 场景 | NORMAL | BELOW_NORMAL | 倍数 |
   * |---|---|---|---|
   * | 单线程计算 | 94 ms | 300 ms | **×3.18** |
   * | CPU 密集子进程（工具形态） | 8051 ms | 18237 ms | **×2.27** |
   * | 4 个并行 CPU 子进程 | 1664 ms | 3571 ms | **×2.15** |
   * | I/O 密集子进程 | 295 ms | 322 ms | ×1.09 |
   *
   * 原因不是「同一个核上跑得慢」——钉在 P 核上两者都是 111 ms，钉在 E 核上都是 347 ms。
   * 是**调度器把低优先级线程优先放到 E 核**：8 个 E 核单线程性能只有 P 核的 1/3。
   * 所以这是一笔「用 2~3 倍 CPU 时间换前台响应」的交易，只在真的缺内存时才划算。
   *
   * 恢复是**即时且彻底**的（实测切回 NORMAL 立刻回到 94 ms，1.00×，不需要等待迁移），
   * 所以动态升降是安全的 —— 平时拿回全部速度，压力上来再让位。
   * @param {string} grade 当前等级。
   * @param {string} [reason] 日志里说明为什么动。
   * @returns {void}
   */
  applyPriority(grade, reason = '') {
    const mode = this.config.priority
    if (mode === 'unchanged') return
    if (!this.win32?.available) return

    const shouldLower = mode === 'below-normal' || grade !== 'normal'
    if (shouldLower === this.priorityLowered) return

    try {
      if (shouldLower) {
        this.priorityFull = this.win32.getPriority()
        if (!this.win32.setPriority(WIN32.BELOW_NORMAL_PRIORITY_CLASS)) {
          this.log('warn', '资源护栏：SetPriorityClass 失败，继续使用默认优先级')
          return
        }
        this.priorityLowered = true
        const suffix = reason === '' ? '' : `（${reason}）`
        this.log('info', `资源护栏：优先级 0x${this.priorityFull.toString(16)} → BELOW_NORMAL${suffix}`)
        return
      }
      if (this.win32.setPriority(this.priorityFull)) {
        this.priorityLowered = false
        this.log('info', `资源护栏：优先级恢复 0x${this.priorityFull.toString(16)}（压力解除）`)
      }
    } catch (error) {
      this.log('warn', `资源护栏：设置优先级失败（${error.message}）`)
    }
  }

  /**
   * 采样一次并按迟滞更新等级。
   *
   * 迟滞数的是**采样次数**，而 `gate()` 每次工具调用都会真采一次（3 µs 量级，
   * 与一次 pwsh 冷启动的 200 ms 相比是噪声）。所以模型一口气发 N 个工具调用会
   * 推进 N 次迟滞 —— 这是刻意的：判定用的永远是**此刻**的读数，而不是最多 5 秒前
   * 的旧值。突发扇出时升级快一点不是误拦，因为那时内存确实正被它们吃掉。
   *
   * ## 预占只抬高「重活 critical 线」，不动整体等级
   *
   * `snapshot` 保留**原始**读数；`heavySnapshot` 只是展示用的「重活还能再吃多少」
   * （空闲 − 预占）。真正参与判定的是 `heavyThresholds(...)`：把 critical 那条线抬到
   * `max(critical, 预占)`，再拿**原始**读数去套。
   *
   * 这两件事必须分开：如果直接拿「空闲 − 预占」去套没变过的 critical，拦截线就变成
   * 「critical + 预占」，旋钮越大可用性越差 —— 0.3.0 的 bug 正是这个。
   * 而整体等级（以及降优先级这类全局副作用）仍按原始读数走：预占的语义是「给轻活留一块」，
   * 不是「假装机器更紧张」。等级也虚高的话，底栏会长期报 warn，用户只会去调阈值压它。
   * @returns {{grade: string, snapshot: object}} 当前状态。
   */
  tick() {
    this.samples += 1
    this.snapshot = sampleOnce(this.win32)
    this.heavySnapshot = applyReserve(this.snapshot, this.reserveMb)
    this.rawGrade = gradeOf(this.snapshot, this.config)
    const before = this.tracker.grade
    const grade = this.tracker.observe(this.rawGrade)
    if (grade !== before) {
      const level = grade === 'normal' ? 'info' : 'warn'
      this.log(level, `资源护栏：等级 ${before} → ${grade}（${describeState(this.state())}）`)
    }
    // 重活那条链跟着**同一串采样**推进：后台定时器与 gate() 都走这里，所以两条链
    // 拿到的是完全相同的采样序列。若改成「只在 gate() 里喂重活链」，后台 tick 与
    // gate 会交替喂不同读数，`pending` 被反复改写、连击永远攒不满 —— 表现是
    // 「预占开着时升级再也不触发」。两条链各自完整，才谈得上互不打扰。
    this.rawHeavyGrade = this.heavyGradeNow()
    this.heavyGrade = this.heavyTracker.observe(this.rawHeavyGrade)

    const cpuGrade = this.refreshCpu()
    const trend = this.refreshTrend()
    const trendedGrade = trendGrade(trend, this.config)
    this.refreshBudget()
    // 合成等级：内存、CPU、趋势三条取最差。
    //
    // 为什么必须是「取最差」而不是「加权」：这三条各自都足以把机器搞死。
    // 内存还剩 4 GB 但 CPU 已经 95%，此刻再起 8 个 node 就是压垮它；
    // 内存掉得飞快（趋势 warn）但绝对值还没越线，此刻放行重活就等于等它撞墙。
    this.combinedGrade = worstOf([grade, this.cpuTracker.grade, trendedGrade])
    this.refreshHardcap()
    this.checkContradiction(trend)

    const priorityGrade = this.combinedGrade === 'normal' ? 'normal' : this.combinedGrade
    this.applyPriority(priorityGrade)
    return { grade: this.combinedGrade, snapshot: this.snapshot }
  }

  /**
   * 采样一次 CPU 并推进 CPU 那条迟滞链。
   *
   * ## 为什么要整树采样
   *
   * `GetSystemTimes` 只给「整机忙不忙」，说不出「是不是我们在忙」。而护栏要做的是
   * 「DSH 自己少发起重活」—— 那必须知道这棵树占了多少。整树采样是同步 Win32 全表枚举，
   * 本机 400+ 进程实测 17 ms，所以只在 `tick()` 里做（后台 5 秒一轮），
   * 不在 `gate()` 里做（那是每次工具调用）。
   *
   * 第一次采样拿不到差值（需要两次），所以 `known` 在第二轮回才为 true。
   * 这里**不重算内存**：`sampleTree` 也会读提交量，但内存判定用的是
   * `GlobalMemoryStatusEx` 的整机可用量，两个口径不该互相覆盖。
   * @returns {'normal'|'warn'|'critical'} CPU 瞬时等级。
   */
  refreshCpu() {
    if (!this.win32?.available) {
      this.cpu = { cpuPercent: 0, dshCpuPercent: 0, known: false }
      return 'normal'
    }
    let current
    try {
      current = sampleTree(this.win32.api, process.pid, Math.max(1, this.cores))
    } catch {
      this.cpu = { cpuPercent: 0, dshCpuPercent: 0, known: false }
      return 'normal'
    }
    if (this.previousTree !== null) {
      const cpu = computeCpu(this.previousTree, current)
      this.cpu = { cpuPercent: cpu.cpuPercent, dshCpuPercent: cpu.treePercent, known: true }
      // 整树提交量给预算用：它与「整机可用」是两个不同的数，预算比的是**我们自己**。
      this.treeCommitMb = current.commitMb
    }
    this.previousTree = current
    const raw = cpuGradeOf({
      cpuPercent: this.cpu.cpuPercent,
      dshCpuPercent: this.cpu.dshCpuPercent,
      thresholds: this.config,
    })
    const before = this.cpuTracker.grade
    const grade = this.cpuTracker.observe(raw)
    if (grade !== before) {
      this.log(grade === 'normal' ? 'info' : 'warn',
        `资源护栏：CPU 等级 ${before} → ${grade}（整机 ${this.cpu.cpuPercent}%，DSH ${this.cpu.dshCpuPercent}%）`)
    }
    return raw
  }

  /**
   * 把本次采样记进历史并算趋势。
   *
   * 历史只保留时间窗内的样本（另加 32 条硬上限）：`gate()` 每次调用都会 `tick()`，
   * 一次扇出就是十几条记录，不设上限的数组会稳定泄漏。
   * @returns {{dropMbPerMin: number, spanMs: number, used: number}} 趋势。
   */
  refreshTrend() {
    const windowMs = Math.max(2000, this.config.trendWindowMs ?? BUDGET_DEFAULTS.trendWindowMs)
    this.history.push({
      at: Date.now(),
      availPhysMb: this.snapshot.availPhysMb,
      treeCommitMb: Number.isFinite(this.treeCommitMb) ? this.treeCommitMb : undefined,
    })
    const cutoff = Date.now() - windowMs * 2
    while (this.history.length > 32 || (this.history.length > 2 && this.history[0].at < cutoff)) {
      this.history.shift()
    }
    this.trend = trendOf(this.history, windowMs)
    return this.trend
  }

  /**
   * 用最新的整树提交量刷新预算读数。
   * @returns {void}
   */
  refreshBudget() {
    this.budget = budgetOf({
      config: this.config,
      snapshot: this.snapshot,
      treeCommitMb: this.treeCommitMb ?? 0,
    })
  }

  /**
   * 读一次硬顶状态文件。
   *
   * ## 为什么每次都重读，而不是启动时读一次
   *
   * 硬顶随时可能被加上或撤销（`rampartd attach` / `release`），这两种动作都不经过插件。
   * 缓存一次的结果就是：用户刚 `attach` 完，面板还要等重启才肯承认墙存在；
   * 用户刚 `release`，面板却继续显示一道不存在的墙。
   *
   * 读文件是微秒级的（小于一次 `sampleTree` 的千分之一），放在 3~5 秒一轮的
   * `tick()` 里完全不值得优化。
   *
   * `staleAfterMs` 用配置里的值：守夜进程每 `refreshMs` 写心跳，
   * 判定过期要留够余量，否则一次 GC 停顿就会让面板闪一下「未生效」。
   * @returns {void}
   */
  refreshHardcap() {
    this.hardcap = readHardcapState(this.env, { staleAfterMs: this.config.staleAfterMs })
  }

  /**
   * 矛盾自检：等级说很紧张，读数却明明很宽松 —— 那就是阈值配错了。
   *
   * ## 为什么这条比任何阈值都重要
   *
   * 阈值是手写的，手写就会错（本仓 0.3.0 真把预占写成了「critical + 预占」，
   * 机器还剩 4 GB 就拦下一切）。护栏配错的后果不是慢，是**harness 被永久锁死**：
   * 模型连汇报都做不了，用户只能重启。所以必须有第二条独立证据来推翻阈值。
   *
   * 判定用「连续 N 次」而不是「一次」：采样抖动时偶尔一次宽松是正常的。
   * 一旦确认矛盾，就把强制降级成 `warn`（只延迟不拒绝），并写日志说明。
   * @param {object} trend 本次趋势读数。
   * @returns {void}
   */
  checkContradiction(trend) {
    const budgetMb = this.budget.memoryMb
    // 「宽松」的两个独立证据：预算还剩三成以上，且整机可用物理也在 warn 线之上。
    // 只用一个证据不够 —— 预算按整树提交量算，读不到时会退化成 0（纯观测环境），
    // 那时「预算宽松」恒成立，自检就会在真 critical 时把护栏废掉。
    const budgetRelaxed = budgetMb === 0 || this.budget.headroomMb >= budgetMb * 0.3
    const memoryRelaxed = this.snapshot.totalMb === 0
      || this.snapshot.availPhysMb > this.config.warnFreeMemoryMb
    const trendCalm = (trend?.dropMbPerMin ?? 0) < (this.config.trendDropMbPerMin ?? BUDGET_DEFAULTS.trendDropMbPerMin)
    const relaxed = budgetRelaxed && memoryRelaxed && trendCalm
    if (!relaxed || this.combinedGrade !== 'critical') {
      this.contradictionStreak = 0
      // 压力真的上来了就关掉自检，恢复强制；否则自检会把护栏永久废掉。
      if (this.selfCheckOpen) {
        this.selfCheckOpen = false
        this.log('info', '资源护栏：读数重新变紧张，自检关闭，恢复强制。')
      }
      return
    }
    this.contradictionStreak += 1
    if (this.contradictionStreak < CONTRADICTION_SAMPLES) return
    if (!this.selfCheckOpen) {
      this.selfCheckOpen = true
      this.selfCheckOpens += 1
      this.log('warn', `资源护栏：矛盾自检触发 —— 等级 critical 但读数宽松（${describeState(this.state())}），`
        + '已降级为只延迟不拒绝。请检查阈值配置。')
    }
  }

  /**
   * 用当前的原始读数与预占线算一次「重活视角」的瞬时等级（无副作用、不推进迟滞）。
   *
   * 判定输入是**原始空闲**，阈值是抬高后的那条线 —— 见 `tick()` 里的说明。
   * @returns {'normal'|'warn'|'critical'} 瞬时等级。
   */
  heavyGradeNow() {
    const thresholds = heavyThresholds(this.config, this.heavySnapshot?.reserveMb ?? this.reserveMb)
    return gradeOf(this.snapshot, thresholds)
  }

  /**
   * 取「重活视角」的等级与读数：等级走它自己那条迟滞链，读数是展示用的剩余量。
   *
   * 只读不推进状态。预占为 0 时两条链的输入完全一致，因此两个等级永远相等，
   * 行为与引入预占之前等价。
   * @returns {{grade: string, snapshot: object}} 重活视角。
   */
  heavyView() {
    return { grade: this.heavyTracker.grade, snapshot: this.heavySnapshot }
  }

  /**
   * 就地改预占额度（面板上的旋钮用它）。
   *
   * 改完**立即**用上一次的原始重新算一遍重活快照，不等下一轮 `tick()`：
   * 面板是 2 秒轮询的，等下一轮只是把「点了没反应」延长两秒；而这里必须
   * 立刻能看出效果，否则用户会以为按钮坏了、连点几次。
   *
   * 存的是**填进去的值**，不是夹过的值：空闲是浮动的，今天 1.7 GB 就只存 1.7 GB
   * 的话，明天机器空了也回不到用户想要的 2 GB。夹只发生在算重活额度那一步
   * （`applyReserve`），并由 `state()` 同时报出生效值与填写值。
   *
   * 不重置迟滞：`heavyTracker` 保持原样，只是下一轮喂进去的瞬时等级变了。
   * 重置会让「调大预占」变成一次瞬时的判定跳变，反而更抖。
   * @param {number} mb 新的预占额度（MB），负数按 0 处理。
   * @returns {number} 记下的额度（可能大于当前空闲，生效值见 `state()`）。
   */
  setReserve(mb) {
    this.reserveMb = Math.max(0, Math.floor(Number.isFinite(mb) ? mb : 0))
    this.heavySnapshot = applyReserve(this.snapshot, this.reserveMb)
    this.rawHeavyGrade = this.heavyGradeNow()
    this.heavyGrade = this.heavyTracker.observe(this.rawHeavyGrade)
    return this.reserveMb
  }

  /**
   * 当前允许设定的最大预占额度：**当前可用物理**（再受固定天花板约束）。
   *
   * 线可以高过 critical 阈值（那正是它的用途），但不能高过当前空闲：画在 5 GB 而机器
   * 只有 3.5 GB，等于宣布「此刻重活已经越线」，还报出一个不存在的数。
   * @param {number} [ceilingMb] 固定天花板。
   * @returns {number} 上限（MB）。
   */
  reserveCeiling(ceilingMb = Number.POSITIVE_INFINITY) {
    return reserveCeilingMb(this.snapshot, ceilingMb)
  }

  /**
   * 重活真正的拦截线（MB）：`max(criticalFreeMemoryMb, 预占线)`。
   *
   * 这是给面板与工具读的唯一权威数字。用户要判断的从来不是「预占填了多少」，
   * 而是「空闲剩多少时重活会被停」。0.3.0 的 bug 就藏在这两个数被说成同一个的
   * 地方 —— 那时它其实是 `critical + 预占`。
   * @returns {number} 拦截线（MB）。
   */
  heavyDenyBelowMb() {
    return heavyThresholds(this.config, this.reserveMb).criticalFreeMemoryMb
  }

  /**
   * 工具调用前的门禁。
   *
   * 决策顺序是有严格先后的，任何一步顺序错都会造成「锁死 harness」这类故障：
   *
   *   1. **保命集合**先行短路 —— 不读读数、不看等级。`read`/`write`/`send_message`
   *      这些是泄压与汇报通道，永远不能被自己的护栏拦住（0.3.0 真拦过 `git status`）。
   *   2. **非重活**直接放行，连采样都省了（`sampleTree` 是 17 ms 的同步全表枚举）。
   *   3. **预算闸**：`budgetMode` 不是 `enforce` 时跳过（0.3.3 兼容），
   *      否则按并发、速率、等级三重判定。
   *   4. **等级闸**：沿 0.3.x 的 `decideCall`（拒绝原因里带读数与下一步动作）。
   *
   * 返回的 `action` 除 `allow`/`deny` 外还有 `queue`：并发已满时排队等一个名额，
   * 最长 `queueTimeoutMs`；等不到按「拒绝」返回并写明等了多久 —— 让模型在一条
   * 永远等不到的队列上耗 30 秒，比直接告诉它「现在不能跑」更糟。
   * @param {string} toolName 工具名。
   * @param {AbortSignal} [signal] 调用方取消信号。
   * @returns {Promise<{action: 'allow'|'deny', reason?: string, waitedMs?: number, queued?: boolean}>} 决策。
   */
  async gate(toolName, signal) {
    if (!this.config.enabled) return { action: 'allow' }
    this.tick()
    this.safeMode = this.readSafeMode()
    this.syncRate()

    // 1. 保命集合：永不拦、永不限速、永不排队。
    if (isLifelineTool(toolName)) return { action: 'allow' }

    // 2. 非重活：直接放行。
    if (!isHeavyTool(toolName, this.config)) return { action: 'allow' }

    const grade = this.effectiveGrade()

    // 3. 预算闸（只在 enforce 下生效）。
    if (this.config.budgetMode === 'enforce' && !this.safeMode) {
      const budgetDecision = await this.admit(toolName, grade, signal)
      if (budgetDecision.action !== 'allow') return budgetDecision
      // 放行时记账：在飞 +1，post-execute 里减回去。
      this.inFlight += 1
      this.peakInFlight = Math.max(this.peakInFlight, this.inFlight)
      return { action: 'allow' }
    }

    // 4. 等级闸（0.3.x 语义）。`observe` 与 `off` 都走这里 —— 两者的区别在
    //    **预算与并发**，不在水位线：`observe` 只是「不算预算、不加并发闸」，
    //    0.3.x 那套「空闲掉到 critical 线以下就拦重活」照旧生效（否则升级到
    //    observe 会悄悄关掉用户原来就有的保护，那是行为倒退而不是新功能）。
    const heavy = this.heavyView()
    const decision = decideCall({
      grade,
      toolName,
      policy: this.config,
      delayMs: grade === 'warn' ? this.config.warnDelayMs : this.config.criticalDelayMs,
      // 传重活视角的快照：它带着预占线，拒绝原因里才能交代「为什么读数还很宽松却被拦」。
      snapshot: heavy.snapshot,
      reserveSnapshot: heavy.snapshot,
      budget: this.config.budgetMode === 'off' ? undefined : this.budget,
      cpu: this.cpu.known ? this.cpu : undefined,
    })
    if (decision.action === 'delay') {
      this.delayedCalls += 1
      await sleep(decision.delayMs, signal)
      return { action: 'allow' }
    }
    if (decision.action === 'deny') {
      this.countDenial()
      return { action: 'deny', reason: decision.reason }
    }
    // 0.3.x 语义下也记在飞：面板要能看到「有几条重活正在跑」，
    // 否则用户看到并发读数恒为 0 会以为记账坏了。
    this.inFlight += 1
    this.peakInFlight = Math.max(this.peakInFlight, this.inFlight)
    return { action: 'allow' }
  }

  /**
   * 预算闸的一次准入判定：并发 → 速率 → 等级。
   *
   * 顺序刻意是「先并发后速率」：并发满了说明**现在**就没有余量（等一会儿可能就有），
   * 排队是对的；速率不够说明**这一分钟内**已经没有配额，排队也白排，直接拒绝更省时间。
   * @param {string} toolName 工具名。
   * @param {'normal'|'warn'|'critical'} grade 生效等级。
   * @param {AbortSignal} [signal] 取消信号。
   * @returns {Promise<{action: 'allow'|'deny', reason?: string}>} 判定。
   */
  async admit(toolName, grade, signal) {
    const conc = concurrencyOf({
      grade,
      budget: this.budget,
      config: this.config,
      cpuPercent: this.cpu.cpuKnown ? this.cpu.cpuPercent : 0,
      dshCpuPercent: this.cpu.dshCpuPercent,
      inFlight: this.inFlight,
    })

    // critical 一律直接拒：此刻排队等不到，必须让模型去收尾。
    if (conc.effective === 0) {
      this.countDenial()
      return { action: 'deny', reason: this.denyReason(toolName, grade, 'budget', conc) }
    }

    if (conc.effective !== null && this.inFlight >= conc.effective) {
      const waited = await this.waitForSlot(conc.effective, signal)
      if (waited.timedOut) {
        this.queuedCalls += 1
        this.countDenial()
        return {
          action: 'deny',
          reason: `资源护栏：${toolName} 排队 ${waited.waitedMs} ms 仍未拿到名额（并发上限 ${conc.effective}，`
            + `当前在飞 ${this.inFlight}）。${this.advice()}`,
          waitedMs: waited.waitedMs,
          queued: true,
        }
      }
    }

    // 速率：把「一分钟内起了一百条短命 pwsh」这种总量问题挡住。
    const ticket = this.bucket.take()
    if (!ticket.ok) {
      this.queuedCalls += 1
      this.countDenial()
      return {
        action: 'deny',
        reason: `资源护栏：${toolName} 触发限速（当前 ${this.bucket.perSecond} 条/秒，`
          + `约 ${ticket.retryAfterMs} ms 后可重试）。${this.advice()}`,
        queued: true,
      }
    }

    // 等级闸：warn 时按配置决定延迟还是拒绝。
    const decision = decideCall({
      grade,
      toolName,
      policy: this.config,
      delayMs: grade === 'warn' ? this.config.warnDelayMs : this.config.criticalDelayMs,
      snapshot: this.heavySnapshot,
      reserveSnapshot: this.heavySnapshot,
      budget: this.budget,
      cpu: this.cpu.known ? this.cpu : undefined,
    })
    if (decision.action === 'deny') {
      this.countDenial()
      return { action: 'deny', reason: decision.reason }
    }
    if (decision.action === 'delay') {
      this.delayedCalls += 1
      await sleep(decision.delayMs, signal)
    }
    return { action: 'allow' }
  }

  /**
   * 等一个并发名额。
   *
   * 用 50 ms 轮询而不是事件：名额由 `releaseSlot()` 释放，而它发生在
   * `tools/post-execute` 里 —— 那可能是任意线程时序。加一个事件广播要把
   * 「漏广播」变成新的死锁来源，轮询几十毫秒反而更稳（这也是本插件唯一
   * 可以接受的轮询：等待上限 30 秒，且只在真的排队时发生）。
   * @param {number} limit 并发上限。
   * @param {AbortSignal} [signal] 取消信号。
   * @returns {Promise<{timedOut: boolean, waitedMs: number}>} 结果。
   */
  async waitForSlot(limit, signal) {
    const timeout = Math.max(0, this.config.queueTimeoutMs ?? BUDGET_DEFAULTS.queueTimeoutMs)
    const started = Date.now()
    if (timeout === 0) return { timedOut: true, waitedMs: 0 }
    for (;;) {
      if (signal?.aborted) return { timedOut: true, waitedMs: Date.now() - started }
      if (this.inFlight < limit) return { timedOut: false, waitedMs: Date.now() - started }
      if (Date.now() - started >= timeout) return { timedOut: true, waitedMs: Date.now() - started }
      await sleep(Math.min(50, Math.max(1, timeout - (Date.now() - started))), signal)
    }
  }

  /**
   * 释放一个在飞名额。**必须在 post-execute 里无条件调用**（含失败与取消路径）。
   *
   * 漏减一次，并发闸就会永久少一个名额；漏减到 0 就是永久锁死 —— 这是本文件里
   * 唯一一处「写错就等于把 harness 关掉」的地方，所以它不做任何条件判断。
   * @returns {number} 释放后的在飞数。
   */
  releaseSlot() {
    this.inFlight = Math.max(0, this.inFlight - 1)
    return this.inFlight
  }

  /**
   * 记一次拒绝。同一原因在 `denyCooldownMs` 内只算一次。
   *
   * 模型一次扇出 10 条重活会拿到 10 条拒绝，但那是**同一个事故**。
   * 不合并的话面板会显示「已拦 34 次」，人会以为护栏在乱来，从而把它关掉。
   * @returns {void}
   */
  countDenial() {
    const now = Date.now()
    const cooldown = Math.max(0, this.config.denyCooldownMs ?? 30_000)
    if (now - this.lastDenyAt >= cooldown) {
      this.deniedCalls += 1
      this.lastDenyAt = now
    }
  }

  /**
   * 造一条可执行的拒绝原因。
   *
   * 结构固定三段：**哪一条预算越线 + 现在的读数 + 现在该做什么**。
   * 只给一句「禁止」会让模型立刻重试同一条命令（实测如此），
   * 而带上「先做收尾」它才会改变策略。
   * @param {string} toolName 工具名。
   * @param {string} grade 等级。
   * @param {string} gate 哪道闸拦的。
   * @param {object} conc 并发读数。
   * @returns {string} 原因文本。
   */
  denyReason(toolName, grade, gate, conc) {
    const b = this.budget
    const memory = b.memoryMb > 0
      ? `内存预算 ${b.usedMb} / ${b.memoryMb} MB（余 ${b.headroomMb} MB）`
      : `可用物理 ${this.snapshot.availPhysMb} / ${this.snapshot.totalMb} MB`
    const cpu = this.cpu.known
      ? `；CPU 整机 ${this.cpu.cpuPercent}%（DSH ${this.cpu.dshCpuPercent}%）`
      : ''
    const concurrency = conc?.effective === 0 ? '并发 0（不再放行重活）' : `并发 ${conc?.effective ?? '不限'}`
    return `资源护栏：${toolName} 属于重活，当前等级 ${grade}，第 ${gate} 道闸拒绝。`
      + `${memory}${cpu}；${concurrency}，在飞 ${this.inFlight}。${this.advice()}`
  }

  /**
   * 拒绝时的建议动作。抽出来是为了「同一句建议」不会在五个地方各写一遍、各漂一点。
   * @returns {string} 建议。
   */
  advice() {
    return '请改用轻量动作（read/grep/write/todo_write），或调用 resource_guard 查看读数、'
      + '先用 interrupt_agent 收掉子代理，再向用户汇报并等待。'
  }

  /**
   * 冻结一个进程（可逆，不杀）。
   * @param {number} pid 目标进程。
   * @returns {boolean} 是否成功。
   */
  freeze(pid) {
    if (!this.win32?.available) return false
    const ok = this.win32.suspend(pid)
    if (ok) this.frozenPids.add(pid)
    return ok
  }

  /**
   * 恢复一个被冻结的进程。
   * @param {number} pid 目标进程。
   * @returns {boolean} 是否成功。
   */
  thaw(pid) {
    if (!this.win32?.available) return false
    const ok = this.win32.resume(pid)
    if (ok) this.frozenPids.delete(pid)
    return ok
  }

  /**
   * 供工具与日志使用的状态快照。
   * @returns {object} 状态快照。
   */
  state() {
    // 并发额度一次算好，下面几处都用它：`concurrencyNow()` 会走一遍
    // `concurrencyOf`，连调三次不只是浪费，还可能因为 `cpuPercent` 在两次调用之间
    // 被后台 tick 刷新而给出**互相矛盾**的一组数（byCpu=2 却 effective=3）。
    const conc = this.concurrencyNow()
    return {
      grade: this.tracker.grade,
      rawGrade: this.rawGrade,
      // 重活视角：扣过预占额度，且有自己的迟滞链。底栏与 resource_guard 都要显示它 ——
      // 否则会出现「工具被拦了，但读数说 normal」这种自相矛盾的画面。
      heavyGrade: this.heavyTracker.grade,
      rawHeavyGrade: this.rawHeavyGrade,
      snapshot: this.snapshot,
      heavySnapshot: this.heavySnapshot,
      /** 生效值：被当前空闲夹过，真正参与判定的那个数。 */
      reserveMb: this.heavySnapshot.reserveMb ?? this.reserveMb,
      /** 填进去的值（可能大于当前空闲）。两者不同即说明被夹住了。 */
      reserveConfiguredMb: this.reserveMb,
      /**
       * 上限：当前允许设定的最大预占额度。
       *
       * 一律夹成**有限值**：`reserveCeiling()` 无参时以 `Infinity` 作固定天花板
       * （「不额外限制」），而 `Infinity` 一旦原样流到 `JSON.stringify` 就变成 `null`，
       * DSH 的工具输出校验会以 `value is not lossless JSON` 整条拒绝 —— 表现是
       * `resource_guard` 直接报错，而不是某个数字不好看。踩过一次：能力层不可用时
       * 快照里没有 `totalMb`，上限就退化成 `Infinity`，于是「观测模式」下这个工具
       * 完全不可用。
       */
      reserveCeilingMb: normalizeCeiling(this.reserveCeiling()),
      baseReserveMb: this.baseReserveMb,
      deniedCalls: this.deniedCalls,
      delayedCalls: this.delayedCalls,
      samples: this.samples,
      frozenPids: [...this.frozenPids],
      priorityLowered: this.priorityLowered,
      // ---- 0.4.0 预算层读数 ----
      /** CPU 读数；`cpuKnown=false` 表示能力层拿不到，面板不该显示成 0%。 */
      cpuPercent: this.cpu.cpuPercent,
      dshCpuPercent: this.cpu.dshCpuPercent,
      cpuKnown: this.cpu.known,
      cpuGrade: this.cpuTracker.grade,
      /** 内存 / CPU / 趋势三条合成的等级（`budgetMode: enforce` 时用它决策）。 */
      combinedGrade: this.combinedGrade,
      budget: this.budget,
      budgetMode: this.config.budgetMode,
      trend: this.trend,
      concurrency: {
        effective: conc.effective,
        byMemory: conc.byMemory,
        byCpu: conc.byCpu,
        max: this.config.maxConcurrency,
        inFlight: this.inFlight,
        peak: this.peakInFlight,
        /** 受限原因（见 `concurrencyOf`）：面板据此说清「该等一等」还是「该换轻活」。 */
        reason: conc.reason,
      },
      rate: { perSecond: this.bucket.perSecond, burst: this.bucket.burst, tokens: Math.round(this.bucket.tokens * 10) / 10 },
      /** 逃逸与自检：这两个为 true 时「等级」不再代表强制。 */
      escapes: { safeMode: this.safeMode, selfCheckOpen: this.selfCheckOpen, selfCheckOpens: this.selfCheckOpens },
      queuedCalls: this.queuedCalls,
      /** 硬顶（Job Object）读数：`enabled` 是配置，`active` 是**真的**有一道墙。 */
      hardcap: { ...this.hardcap, enabled: this.config.hardCapEnabled === true },
      capabilities: {
        win32: this.win32?.available === true,
        suspend: typeof this.win32?.suspend === 'function',
        jobLimit: typeof this.win32?.makeJob === 'function',
        cpu: this.cpu.known,
      },
    }
  }

  /**
   * 当前并发额度（只读，不改状态）。
   * @returns {{effective: number|null, byMemory: number, byCpu: number}} 并发读数。
   */
  concurrencyNow() {
    return concurrencyOf({
      grade: this.effectiveGrade(),
      budget: this.budget,
      config: this.config,
      cpuPercent: this.cpu.cpuKnown ? this.cpu.cpuPercent : 0,
      dshCpuPercent: this.cpu.dshCpuPercent,
      inFlight: this.inFlight,
    })
  }

  /**
   * 撤销所有可逆限制。幂等；必须能重复调用而不出错。
   * @returns {Promise<void>}
   */
  async dispose() {
    this.generation += 1
    if (this.priorityLowered) {
      try {
        this.win32?.setPriority(this.priorityFull)
      } catch (error) {
        this.log('warn', `资源护栏：恢复优先级失败（${error.message}）`)
      }
      this.priorityLowered = false
    }
    for (const pid of [...this.frozenPids]) this.thaw(pid)
    for (const undo of this.restore.reverse()) {
      try {
        undo()
      } catch (error) {
        this.log('warn', `资源护栏：恢复失败（${error.message}）`)
      }
    }
    this.restore = []
    this.started = false
  }
}

/**
 * 从系统掩码里取最低的 N 个核。
 *
 * 「最低」是刻意的：高编号核在部分本子上是超线程的兄弟核，低编号核先占用
 * 更不容易和前台程序抢。母项目的资源护栏用的是同一策略。
 * @param {bigint} sysMask 系统可用掩码。
 * @param {number} cores 需要的核数。
 * @returns {bigint} 目标掩码。
 */
export function lowestBitsMask(sysMask, cores) {
  let chosen = 0n
  let picked = 0
  for (let bit = 0n; bit < 64n; bit += 1n) {
    if ((sysMask & (1n << bit)) === 0n) continue
    chosen |= 1n << bit
    picked += 1
    if (picked >= cores) break
  }
  return chosen
}

/**
 * 可被取消的等待。
 * @param {number} ms 等待毫秒数。
 * @param {AbortSignal} [signal] 取消信号。
 * @returns {Promise<void>} 等待完成或被取消。
 */
function sleep(ms, signal) {
  if (!(ms > 0)) return Promise.resolve()
  if (signal?.aborted) return Promise.reject(signal.reason ?? new Error('aborted'))
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal.reason ?? new Error('aborted'))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}
