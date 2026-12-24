/**
 * 护栏状态机的运行时实现：把采样、分级、可逆限制、工具闸拼在一起。
 *
 * 与 `pressure.js` 的分工：那边是纯函数（可单测），这边负责副作用
 * （读系统内存、改优先级、冻结进程），因此它的每个副作用都必须**可逆**，
 * 且必须在 `dispose()` 里被撤销。
 */

import { GRADES, GradeTracker, cpuGradeOf, decideCall, describeState, gradeOf, isHeavyTool, normalizeSnapshot } from './pressure.js'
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
    /** patch 里的基线重活停手线。用户没覆盖时就是它生效。 */
    this.baseHeavyMinFreeMb = Math.max(0, Math.floor(options.config.heavyMinFreeMb ?? 0))
    /**
     * 当前生效的重活停手线（MB）：物理可用 ≤ 它时暂停重活。
     *
     * 单独存一份而不是每次读 `this.config.heavyMinFreeMb`：面板上调线**不能**
     * 走 patch 重载 —— 那会把 guardian 整个重建、清掉迟滞状态与被拦计数，
     * 还会重新装一遍优先级/亲和性。这里就地改一个数字，下一轮采样立即按新值算。
     */
    this.heavyMinFreeMb = this.baseHeavyMinFreeMb
    this.win32 = undefined
    /** 逻辑核数：CPU 百分比的分母。构造时取一次（运行中不会变）。 */
    this.cores = Math.max(1, options.cores ?? os.cpus().length)
    this.tracker = new GradeTracker({
      escalateSamples: options.config.escalateSamples,
      recoverSamples: options.config.recoverSamples,
    })
    this.snapshot = normalizeSnapshot({})
    /** 兼容旧读数字段：现在与原始快照完全同一份（不再有「扣预占后的假读数」）。 */
    this.heavySnapshot = this.snapshot
    this.rawGrade = 'normal'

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
    /** 最近一次 CPU 瞬时等级（迟滞前）。与 cpuTracker.grade 分开，文案要能看出是瞬时越线还是迟滞保持。 */
    this.rawCpuGrade = 'normal'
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
    /** 风险等级：内存 / CPU / 趋势三条取最差；只用于读数与优先级，不直接决定预算/并发。 */
    this.combinedGrade = 'normal'
    /** 资源等级：内存 / CPU 两条取最差；enforce 下的准入（并发、拒绝）用它。 */
    this.resourceGrade = 'normal'
    /** 重活的令牌桶。 */
    this.bucket = new TokenBucket({ perSecond: null, burst: 1 })
    /** 在飞的重活数（pre-execute 加、post-execute 减）。漏减会永久锁死并发闸。 */
    this.inFlight = 0
    this.peakInFlight = 0
    /** 自检：连续多少次「等级说很紧张，但读数明明很宽松」。 */
    this.contradictionStreak = 0
    this.selfCheckOpen = false
    /** 用户在面板上点的「临时放行一次」：只生效一次，不落盘。 */
    this.onceAllowRemaining = 0
    this.onceAllowUsed = 0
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
    /**
     * 最近一次拒绝的结构化原因（工具名 / 原因码 / 触发说明 / 当时的读数）。
     * 拒绝文案可能随版本改，原因码与字段是给面板、模型和排查脚本读的契约。
     * @type {{at: number, tool: string, cause: string, grade: string, detail: string, headroomMb: number, availPhysMb: number, heavyMinFreeMb: number, inFlight: number} | null}
     */
    this.lastDenial = null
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
  syncRate(grade = this.effectiveGrade()) {
    const rate = rateOf(grade, this.config)
    this.bucket.configure(rate.perSecond, rate.burst)
  }

  /**
   * 实际参与门禁的等级。
   *
   * `budgetMode: off` 时退回 0.3.3 的语义（只看内存那条重活链），
   * `observe` 时算但不拦，`enforce` 时用资源等级（内存 + CPU；趋势只进风险读数）拦。
   * 安全模式与矛盾自检都把 `critical` 降成 `warn`：**只延迟、不拒绝**。
   * @returns {'normal'|'warn'|'critical'} 用于决策的等级。
   */
  effectiveGrade() {
    if (this.safeMode) return 'normal'
    // enforce 时预算/并发用"资源等级"（内存 + CPU，不含趋势）；off/observe 只看内存那条线。
    // 趋势只是风险信号，不能直接当 critical：本地正常波动（GC/读图/文件写入）几分钟内
    // 就能触发 -1000 MB/min 量级的回落，把余额充足的重活全拦下。
    const base = this.config.budgetMode === 'enforce' ? this.resourceGrade : this.tracker.grade
    if (this.selfCheckOpen && base === 'critical') return 'warn'
    return base
  }

  /**
   * 临时放行只越过物理停手线：把它设为 0 后重算等级。
   * 提交内存、CPU 触发的 critical 仍然保留；趋势不是准入等级（只影响风险读数/优先级）。
   * 预算/并发/速率闸照常走。
   * @returns {'normal'|'warn'|'critical'} 忽略停手线后的等级。
   */
  gradeIgnoringStopLine() {
    if (this.safeMode) return 'normal'
    const memoryGrade = gradeOf(this.snapshot, { ...this.thresholdsNow(), heavyMinFreeMb: 0, warnFreeMemoryMb: 0 })
    let base = memoryGrade
    if (this.config.budgetMode === 'enforce') {
      base = worstOf([memoryGrade, this.cpuTracker.grade])
    }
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
   * 只有一个物理水位线：`heavyMinFreeMb`。可用物理 ≤ 它时进入 critical、暂停重活。
   * 不再维护第二条「扣预占后的重活读数」——那条链和整体等级混在一起时，历史事故
   * 是把两侧当成相加，导致空闲很多也拦。
   *
   * 趋势只进 `combinedGrade`（风险等级）与优先级让位，不进 `resourceGrade`：
   * 单次几百 MB 的正常回落就能让 `dropMbPerMin` 超临界，不能据此拒绝重活。
   * @returns {{grade: string, snapshot: object}} 当前状态。
   */
  tick() {
    this.samples += 1
    this.snapshot = sampleOnce(this.win32)
    this.rawGrade = gradeOf(this.snapshot, this.thresholdsNow())
    const before = this.tracker.grade
    const grade = this.tracker.observe(this.rawGrade)
    if (grade !== before) {
      const level = grade === 'normal' ? 'info' : 'warn'
      this.log(level, `资源护栏：等级 ${before} → ${grade}（${describeState(this.state())}）`)
    }
    const cpuGrade = this.refreshCpu()
    const trend = this.refreshTrend()
    const trendedGrade = trendGrade(trend, this.config)
    this.refreshBudget()
    // 风险等级：内存、CPU、趋势三条取最差，只影响读数与优先级让位。
    // 资源等级：内存、CPU 两条取最差，这才是 enforce 下并发/拒绝的依据。
    // 趋势只表示「还在快速变化」，单独不足以判定资源已经见底：两次相邻采样里
    // 文件写入、读图、GC 回落都会给出几百 MB/min 的斜率，把它当 critical 会
    // 在剩余 3~4 GB、预算也充足时把重活全拦下（2026-12-23 真机复现）。
    this.combinedGrade = worstOf([grade, this.cpuTracker.grade, trendedGrade])
    this.resourceGrade = worstOf([grade, this.cpuTracker.grade])
    this.refreshHardcap()
    this.checkContradiction(trend)

    // 优先级可以按风险等级让位（趋势 warn/critical 时给前台让路），
    // 但"要不要拒绝/排队重活"只由资源等级决定；预算/并发另有自己的闸。
    const priorityGrade = this.combinedGrade === 'normal' ? 'normal' : this.combinedGrade
    this.applyPriority(priorityGrade)
    return { grade: this.resourceGrade, snapshot: this.snapshot }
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
      this.rawCpuGrade = 'normal'
      return 'normal'
    }
    let current
    try {
      current = sampleTree(this.win32.api, process.pid, Math.max(1, this.cores))
    } catch {
      this.cpu = { cpuPercent: 0, dshCpuPercent: 0, known: false }
      this.rawCpuGrade = 'normal'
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
    this.rawCpuGrade = raw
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
    if (!relaxed || this.resourceGrade !== 'critical') {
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
      this.log('warn', `资源护栏：矛盾自检触发 —— 资源等级 critical 但读数宽松（${describeState(this.state())}），`
        + '已降级为只延迟不拒绝。请检查阈值配置。')
    }
  }

  /**
   * 就地改重活停手线（面板上的旋钮用它）。
   *
   * 改完**立即**用上一次的原始快照重算等级，不等下一轮 `tick()`：
   * 面板是 2 秒轮询的，等下一轮只是把「点了没反应」延长两秒；而这里必须
   * 立刻能看出效果，否则用户会以为按钮坏了、连点几次。
   *
   * 存的是**填进去的值**：用户选的是「低于 2 GB 就停」，不会因为今天空闲只有
   * 1.7 GB 就悄悄变成 1.7 GB。生效语义就是与真实空闲比较。
   *
   * @param {number} mb 新的停手线（MB），负数按 0 处理。
   * @returns {number} 记下的值。
   */
  setHeavyMinFree(mb) {
    this.heavyMinFreeMb = Math.max(0, Math.floor(Number.isFinite(mb) ? mb : 0))
    this.snapshot = sampleOnce(this.win32)
    this.rawGrade = gradeOf(this.snapshot, this.thresholdsNow())
    this.tracker.grade = this.rawGrade
    this.tracker.pending = this.rawGrade
    this.tracker.streak = 0
    return this.heavyMinFreeMb
  }

  /**
   * 重活真正的拦截线（MB）。现在只有一个来源：用户设的 `heavyMinFreeMb`。
   * @returns {number} 拦截线（MB）。
   */
  heavyDenyBelowMb() {
    return this.heavyMinFreeMb
  }

  /**
   * 当前生效阈值：配置里的基线可能被面板值覆盖，分级必须用覆盖后的值。
   * @returns {object} 阈值副本。
   */
  thresholdsNow() {
    return { ...this.config, heavyMinFreeMb: this.heavyMinFreeMb }
  }

  /**
   * 触发原因：给拒绝文案用，不参与判定。
   *
   * 必须把**所有**能产出 resourceGrade / cpuTracker 的路径都说到，包括迟滞保持：
   * 真机 2026-12-24 08:41:25 出现过一次「瞬时读数已回到 normal、可用物理 3060 MB，
   * 却还是被 critical 拒绝、且没有任何触发串」。按代码只有一种可能：内存等级还在
   * 迟滞回线确认中（上一次停手线越线的 critical 尚未满足 recoverSamples）。旧实现
   * 只看瞬时值，于是文案给不出任何原因。现在必须说出「是迟滞保持，还差几次确认」。
   * @returns {string} 例如「物理可用 1400 MB ≤ 停手线 1800 MB」。
   */
  triggerOf() {
    return this.triggerInfo().detail
  }

  /**
   * 触发原因的结构化版本：`cause` 是给程序读的原因码，`detail` 是给人读的说明。
   * 只描述**已经生效**的等级（tracker.grade / cpuTracker.grade）的来源，不拿瞬时值
   * 冒充来源 —— 否则迟滞保持期间会给出与判定不一致的原因。
   * @returns {{cause: string, detail: string}} 原因；等级为 normal 时两者皆空。
   */
  triggerInfo() {
    const s = this.snapshot
    const memoryCritical = this.tracker.grade === 'critical'
    const cpuCritical = this.cpuTracker.grade === 'critical'
    if (memoryCritical && s.totalMb > 0 && this.heavyMinFreeMb > 0 && s.availPhysMb <= this.heavyMinFreeMb) {
      return { cause: 'physical-stop-line', detail: `物理可用 ${s.availPhysMb} MB ≤ 停手线 ${this.heavyMinFreeMb} MB` }
    }
    if (memoryCritical && s.availCommitMb > 0 && this.config.criticalCommitMb > 0
      && s.availCommitMb <= this.config.criticalCommitMb) {
      return { cause: 'commit-critical', detail: `可用提交 ${s.availCommitMb} MB ≤ ${this.config.criticalCommitMb} MB` }
    }
    if (cpuCritical && this.rawCpuGrade === 'critical') {
      return { cause: 'cpu-critical', detail: this.cpuTriggerText('critical') }
    }
    // 到了这里等级还是 critical、瞬时却已回线：只可能是迟滞保持（recoverSamples 未满）。
    if (memoryCritical) {
      return { cause: 'memory-hysteresis', detail: this.hysteresisOf(this.tracker, this.rawGrade) }
    }
    if (cpuCritical) {
      return { cause: 'cpu-hysteresis', detail: `CPU ${this.hysteresisOf(this.cpuTracker, this.rawCpuGrade)}` }
    }
    if (this.tracker.grade === 'warn') {
      if (this.rawGrade === 'warn' && s.totalMb > 0 && this.config.warnFreeMemoryMb > 0
        && s.availPhysMb <= this.config.warnFreeMemoryMb) {
        return { cause: 'memory-warn', detail: `物理可用 ${s.availPhysMb} MB ≤ warn 线 ${this.config.warnFreeMemoryMb} MB` }
      }
      if (this.rawGrade === 'warn') {
        return { cause: 'commit-warn', detail: `可用提交 ${s.availCommitMb} MB ≤ warn 线 ${this.config.warnCommitMb} MB` }
      }
      return { cause: 'memory-hysteresis', detail: this.hysteresisOf(this.tracker, this.rawGrade) }
    }
    if (this.cpuTracker.grade === 'warn') {
      if (this.rawCpuGrade === 'warn') return { cause: 'cpu-warn', detail: this.cpuTriggerText('warn') }
      return { cause: 'cpu-hysteresis', detail: `CPU ${this.hysteresisOf(this.cpuTracker, this.rawCpuGrade)}` }
    }
    return { cause: '', detail: '' }
  }

  /**
   * 一个迟滞跟踪器目前「卡在旧等级」时的解释；等级已对齐就返回空串。
   * @param {GradeTracker} tracker 跟踪器。
   * @param {string} raw 本轮的瞬时等级。
   * @returns {string} 例如「等级 critical 仍在迟滞保持（瞬时 normal，回线确认 1/3）」。
   */
  hysteresisOf(tracker, raw) {
    if (tracker.grade === raw) return ''
    const up = GRADES.indexOf(raw) > GRADES.indexOf(tracker.grade)
    const needed = Math.max(1, up ? tracker.escalateSamples : tracker.recoverSamples)
    const streak = tracker.pending === raw ? tracker.streak : 0
    const kind = up ? '升级' : '回线'
    return `等级 ${tracker.grade} 仍在迟滞保持（瞬时 ${raw}，${kind}确认 ${streak}/${needed}，尚需 ${Math.max(0, needed - streak)} 次采样）`
  }

  /**
   * 把 CPU 瞬时等级翻译成具体是哪条线越了（整机还是 DSH 自己的预算）。
   * @param {'normal'|'warn'|'critical'} raw CPU 瞬时等级。
   * @returns {string} 触发文本。
   */
  cpuTriggerText(raw) {
    const c = this.config
    const pct = this.cpu.cpuPercent
    const dsh = this.cpu.dshCpuPercent
    if (raw === 'critical') {
      if (c.cpuCriticalPercent > 0 && pct >= c.cpuCriticalPercent) {
        return `CPU 整机 ${pct}% ≥ critical 线 ${c.cpuCriticalPercent}%`
      }
      if (c.dshCpuPercent > 0 && dsh >= c.dshCpuPercent) {
        return `DSH CPU ${dsh}% ≥ 预算线 ${c.dshCpuPercent}%`
      }
    }
    if (raw === 'warn') {
      if (c.cpuWarnPercent > 0 && pct >= c.cpuWarnPercent) {
        return `CPU 整机 ${pct}% ≥ warn 线 ${c.cpuWarnPercent}%`
      }
      if (c.dshCpuPercent > 0 && dsh >= c.dshCpuPercent * 0.8) {
        return `DSH CPU ${dsh}% ≥ warn 线 ${Math.round(c.dshCpuPercent * 0.8)}%（预算的 80%）`
      }
    }
    return `CPU 整机 ${pct}%（DSH ${dsh}%，瞬时等级 ${raw}）`
  }

  /**
   * 小按钮「临时放行一次」：只允许下一次重活越过停手线，不改变任何持久化值。
   * @returns {boolean} 本次是否消耗掉一次临时放行。
   */
  takeOnceAllow() {
    if (this.onceAllowRemaining <= 0) return false
    this.onceAllowRemaining -= 1
    this.onceAllowUsed += 1
    return true
  }

  /**
   * 用户在面板上点「临时放行一次」。
   * @returns {number} 当前剩余次数。
   */
  allowOnce() {
    this.onceAllowRemaining = 1
    return this.onceAllowRemaining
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
    this.safeMode = this.readSafeMode()
    this.syncRate()

    // 1. 保命集合：永不拦、永不限速、永不排队。
    if (isLifelineTool(toolName)) return { action: 'allow' }

    // 2. 非重活：直接放行，连采样都省了。
    if (!isHeavyTool(toolName, this.config)) return { action: 'allow' }

    // 只有真正的重活才推进迟滞链：轻活扇出不该把重活等级「刷」到 critical。
    this.tick()
    this.syncRate()

    // 用户手动「临时放行一次」：只越过物理停手线一次；提交/CPU/预算/并发/速率仍照常判定。
    // 先占住这个令牌，若预算闸拒绝就还回去，避免被白白消耗。
    const once = this.takeOnceAllow()
    const grade = once ? this.gradeIgnoringStopLine() : this.effectiveGrade()
    // 令牌桶速率也要按「越过停手线后」的等级取；否则停手线把速率归零，放行仍会被限速拒。
    this.syncRate(grade)

    // 3. 预算闸（只在 enforce 下生效）。
    if (this.config.budgetMode === 'enforce' && !this.safeMode) {
      const budgetDecision = await this.admit(toolName, grade, signal)
      if (budgetDecision.action !== 'allow') {
        if (once) this.onceAllowRemaining += 1
        return budgetDecision
      }
      // 放行时记账：在飞 +1，post-execute 里减回去。
      this.inFlight += 1
      this.peakInFlight = Math.max(this.peakInFlight, this.inFlight)
      return once ? { action: 'allow', temporary: true } : { action: 'allow' }
    }

    // 4. 等级闸：stopLine 是唯一物理水位线；observe/off 只跳过预算与并发。
    const decision = decideCall({
      grade,
      toolName,
      policy: this.config,
      delayMs: grade === 'warn' ? this.config.warnDelayMs : this.config.criticalDelayMs,
      snapshot: this.snapshot,
      stopLine: this.heavyDenyBelowMb(),
      trigger: this.triggerOf(),
      budget: this.config.budgetMode === 'off' ? undefined : this.budget,
      cpu: this.cpu.known ? this.cpu : undefined,
    })
    if (decision.action === 'delay') {
      this.delayedCalls += 1
      await sleep(decision.delayMs, signal)
      return once ? { action: 'allow', temporary: true } : { action: 'allow' }
    }
    if (decision.action === 'deny') {
      if (once) this.onceAllowRemaining += 1
      const cause = this.triggerInfo().cause || 'grade'
      this.recordDenial(toolName, grade, cause)
      return { action: 'deny', denialCause: cause, reason: decision.reason }
    }
    // 0.3.x 语义下也记在飞：面板要能看到「有几条重活正在跑」，
    // 否则用户看到并发读数恒为 0 会以为记账坏了。
    this.inFlight += 1
    this.peakInFlight = Math.max(this.peakInFlight, this.inFlight)
    return once ? { action: 'allow', temporary: true } : { action: 'allow' }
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
      const cause = this.zeroSlotCause(conc)
      this.recordDenial(toolName, grade, cause, conc)
      return { action: 'deny', denialCause: cause, reason: this.denyReason(toolName, grade, 'budget', conc) }
    }

    if (conc.effective !== null && this.inFlight >= conc.effective) {
      const waited = await this.waitForSlot(conc.effective, signal)
      if (waited.timedOut) {
        this.queuedCalls += 1
        this.recordDenial(toolName, grade, 'concurrency', conc, waited.waitedMs)
        return {
          action: 'deny',
          denialCause: 'concurrency',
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
      this.recordDenial(toolName, grade, 'rate', conc)
      return {
        action: 'deny',
        denialCause: 'rate',
        reason: `资源护栏：${toolName} 触发限速（当前 ${this.bucket.perSecond} 条/秒，`
          + `约 ${ticket.retryAfterMs} ms 后可重试）。${this.advice()}`,
        queued: true,
      }
    }

    // 等级闸：warn 时按配置决定延迟还是拒绝。
    // 临时放行只越过物理停手线：grade 已用 gradeIgnoringStopLine，这里若再把
    // 原始 stopLine 传进去，物理线仍会把这一条拒掉。
    const decision = decideCall({
      grade,
      toolName,
      policy: this.config,
      delayMs: grade === 'warn' ? this.config.warnDelayMs : this.config.criticalDelayMs,
      snapshot: this.snapshot,
      stopLine: grade === 'normal' ? 0 : this.heavyDenyBelowMb(),
      trigger: this.triggerOf(),
      budget: this.budget,
      cpu: this.cpu.known ? this.cpu : undefined,
    })
    if (decision.action === 'deny') {
      const cause = this.triggerInfo().cause || 'grade'
      this.recordDenial(toolName, grade, cause, conc)
      return { action: 'deny', denialCause: cause, reason: decision.reason }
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
   * 记一次拒绝的结构化原因。`countDenial()` 仍负责按冷却窗口计数；
   * 这里只更新「最近一次拒绝」——它永远指向最新的一条，即使计数被合并。
   * @param {string} toolName 工具名。
   * @param {string} grade 当前等级。
   * @param {string} cause 原因码。
   * @param {object} [conc] 并发读数（并发/速率拒绝时给出）。
   * @param {number} [waitedMs] 排队等待毫秒。
   * @returns {void}
   */
  recordDenial(toolName, grade, cause, conc, waitedMs) {
    this.countDenial()
    this.lastDenial = {
      at: Date.now(),
      tool: toolName,
      cause,
      grade,
      detail: this.denialDetail(cause, conc, waitedMs),
      headroomMb: this.budget.headroomMb,
      availPhysMb: this.snapshot.availPhysMb,
      heavyMinFreeMb: this.heavyMinFreeMb,
      inFlight: this.inFlight,
      ...(conc?.effective === undefined ? {} : { effective: conc.effective }),
      ...(waitedMs === undefined ? {} : { waitedMs }),
    }
  }

  /**
   * 一条拒绝的原因说明（结构化 `lastDenial.detail` 与 `info.detail` 用）。
   * 资源类拒绝复用 `triggerInfo`；预算/并发/速率这类非等级原因要自己写清。
   * @param {string} cause 原因码。
   * @param {object} [conc] 并发读数。
   * @param {number} [waitedMs] 排队等待毫秒。
   * @returns {string} 人读说明。
   */
  denialDetail(cause, conc, waitedMs) {
    const b = this.budget
    if (cause === 'headroom') {
      const floor = this.config.headroomFloorMb ?? BUDGET_DEFAULTS.headroomFloorMb
      const cost = this.config.heavyCostMb ?? BUDGET_DEFAULTS.heavyCostMb
      return `DSH 预算余 ${b.headroomMb} MB < 放行所需 ${Math.max(floor, cost)} MB（余量线 ${floor} MB 与单活成本 ${cost} MB 取较大者）`
    }
    if (cause === 'over-budget') {
      return `DSH 已用 ${b.usedMb} MB / 预算 ${b.memoryMb} MB（超出 ${Math.abs(b.headroomMb)} MB）`
    }
    if (cause === 'rate') {
      return `触发限速：${this.bucket.perSecond} 条/秒`
    }
    if (cause === 'concurrency') {
      return `并发上限 ${conc?.effective}，在飞 ${this.inFlight}，排队 ${waitedMs ?? 0} ms 仍未拿到名额`
    }
    return this.triggerInfo().detail
  }

  /**
   * 并发额度为 0 时到底是哪条线归零的。`concurrencyOf` 的 reason 把「等级 critical」
   * 归成一种，但 critical 自己又有物理停手线 / 提交 / CPU / 迟滞四种来源 ——
   * 文案必须拆到这一层，否则又会变成一句「由预算/并发闸拒绝」。
   * @param {object} conc `concurrencyOf` 的读数。
   * @returns {string} 原因码。
   */
  zeroSlotCause(conc) {
    if (conc?.reason === 'critical') return this.triggerInfo().cause || 'grade'
    if (conc?.reason === 'headroom' || conc?.reason === 'over-budget') return conc.reason
    return typeof conc?.reason === 'string' && conc.reason !== '' ? conc.reason : 'grade'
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
    const cause = this.zeroSlotCause(conc)
    const info = this.triggerInfo()
    const memory = b.memoryMb > 0
      ? `DSH 内存预算 ${b.usedMb} / ${b.memoryMb} MB（余 ${b.headroomMb} MB）`
      : `可用物理 ${this.snapshot.availPhysMb} / ${this.snapshot.totalMb} MB`
    const physical = `系统可用物理 ${this.snapshot.availPhysMb} MB（重活停手线 ${this.heavyDenyBelowMb()} MB）`
    const commit = this.snapshot.availCommitMb > 0
      ? `可用提交 ${this.snapshot.availCommitMb} MB`
      : ''
    const cpu = this.cpu.known
      ? `CPU 整机 ${this.cpu.cpuPercent}%（DSH ${this.cpu.dshCpuPercent}%）`
      : ''
    const concurrency = conc?.effective === 0 ? '并发 0（此刻不放行重活）' : `并发 ${conc?.effective ?? '不限'}`
    const trigger = info.detail
    return `资源护栏：${toolName} 属于重活，${this.denialLead(cause, grade, info, conc)}。`
      + `${memory}；${physical}${commit === '' ? '' : `，${commit}`}${cpu === '' ? '' : `；${cpu}`}；`
      + `${concurrency}，在飞 ${this.inFlight}${trigger === '' ? '' : `；触发：${trigger}`}。`
      + `这是准入阈值，不是系统 OOM 预测；轻活仍然可用。${this.advice()}`
  }

  /**
   * 拒绝原因的开头一句：说清到底是哪一道闸、哪一条线。
   * @param {string} cause 原因码。
   * @param {string} grade 当前等级。
   * @param {{cause: string, detail: string}} info 触发信息。
   * @param {object} conc 并发读数。
   * @returns {string} 开头一句（不含句号）。
   */
  denialLead(cause, grade, info, conc) {
    const b = this.budget
    switch (cause) {
      case 'physical-stop-line':
        return `当前重活等级 ${grade}，系统可用物理已到停手线`
      case 'commit-critical':
        return `当前重活等级 ${grade}，可用提交内存已到临界线`
      case 'cpu-critical':
        return `当前重活等级 ${grade}，CPU 到达临界线`
      case 'memory-hysteresis':
      case 'cpu-hysteresis':
        return `当前重活等级 ${grade}，读数已回落但仍在迟滞保持`
      case 'headroom': {
        const floor = this.config.headroomFloorMb ?? BUDGET_DEFAULTS.headroomFloorMb
        const cost = this.config.heavyCostMb ?? BUDGET_DEFAULTS.heavyCostMb
        return `当前重活等级 ${grade}，预算余量不足：DSH 预算余 ${b.headroomMb} MB < 放行所需 ${Math.max(floor, cost)} MB`
          + `（余量线 ${floor} MB 与单活成本 ${cost} MB 取较大者）`
      }
      case 'over-budget':
        return `当前重活等级 ${grade}，DSH 已超内存预算：已用 ${b.usedMb} MB / 预算 ${b.memoryMb} MB（超出 ${Math.abs(b.headroomMb)} MB）`
      case 'memory-warn':
      case 'commit-warn':
      case 'cpu-warn':
        return `当前重活等级 ${grade}，${info.detail || 'warn 等级配置为拒绝重活（denyHeavyOnWarn）'}`
      default:
        return `当前重活等级 ${grade}${conc?.reason ? `（并发闸：${conc.reason}）` : ''}，由等级闸拒绝`
    }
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
      /** 内存等级（整机视角）：与 heavyGrade 同源。 */
      grade: this.tracker.grade,
      rawGrade: this.rawGrade,
      /** 重活等级与整机等级同源；保留字段名兼容旧消费者。 */
      heavyGrade: this.tracker.grade,
      rawHeavyGrade: this.rawGrade,
      /** 实际参与 enforce 准入的等级：内存 + CPU（不含趋势）。 */
      resourceGrade: this.effectiveGrade(),
      snapshot: this.snapshot,
      heavySnapshot: this.heavySnapshot,
      /** 唯一的重活停手线：物理可用 ≤ 它时暂停重活。 */
      heavyMinFreeMb: this.heavyMinFreeMb,
      baseHeavyMinFreeMb: this.baseHeavyMinFreeMb,
      /** 兼容旧客户端/探针的字段名，语义就是停手线（不再扣数字）。 */
      heavyDenyBelowMb: this.heavyMinFreeMb,
      onceAllowRemaining: this.onceAllowRemaining,
      onceAllowUsed: this.onceAllowUsed,
      deniedCalls: this.deniedCalls,
      /** 最近一次拒绝的结构化原因（与拒绝文案同源，但保留原因码便于程序判定）。 */
      lastDenial: this.lastDenial,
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
      /** CPU 瞬时等级（迟滞前）；与 cpuGrade 对比能看出是否在迟滞保持。 */
      rawCpuGrade: this.rawCpuGrade,
      /** 内存 / CPU 两条合成为资源等级：`budgetMode: enforce` 时用它决定并发和拒绝。 */
      resourceGrade: this.resourceGrade,
      /** 风险等级：内存 / CPU / 趋势三条取最差；趋势只进这里，不单独拒绝重活。 */
      combinedGrade: this.combinedGrade,
      /** 趋势等级：读数用，0=normal。 */
      trendGrade: trendGrade(this.trend, this.config),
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
