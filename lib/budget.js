/**
 * 预算层：把「用户说的两句话」翻译成每一次工具调用都能用的数字。
 *
 * 用户只该说两句：`DSH 最多用 8 GB 内存` / `DSH 最多占 60% CPU`。
 * 剩下的（并发放几条、要不要限速、现在算 warn 还是 critical）全部是推导，
 * 推导必须集中在这一个文件里，因为它是唯一能被单测钉死的地方。
 *
 * ## 为什么要有这一层（0.3.x 的真实缺口）
 *
 * 0.3.x 只有「水位线 + 到线就拦重活」。它能让你在被压垮前收到一条错误，
 * 但**没有任何字段能表达上限**，而且它只在「工具调用那一刻」看读数。两个后果：
 *
 *   1. 到线时一切都已经晚了。内存是在**两条工具调用之间**被吃掉的
 *      （一次 `read_image`、一次压缩、一次子代理扇出），等下一次 `gate()` 才反应，
 *      中间已经过去了整段增长。
 *   2. 它只会说「不许」，不会说「慢一点、少几条」。而真实场景里
 *      「8 条并行 pwsh 各吃 500 MB」和「2 条并行」是完全不同的两件事 ——
 *      前者是崩溃，后者只是慢。
 *
 * 这一层补的就是这两件事：**趋势**（在下一次读表之前就看出不对劲）与
 * **并发/速率**（把「同时来多少」变成可调的量）。
 *
 * ## 一条必须写死的边界
 *
 * 这里全是**纯函数**：输入普通对象，输出普通对象，不读系统、不改状态。
 * 判定与副作用分离，才能让「护栏自己算错了」这件事可被测试发现 ——
 * 护栏算错比没有护栏危险得多。
 */

/**
 * 预算推导的缺省参数。
 *
 * 取值理由都写在这里，因为面板上不暴露这些数（它们是「工程判断」，不是「用户选择」）：
 *   - `systemReserveRatio: 0.35` —— 本机 32 GB 常年被其它软件占掉 60~85%。
 *     预算按「整机」算毫无意义：整机 32 GB 时留 35% 给系统，剩 65% 才是 DSH 能动的。
 *   - `heavyCostMb: 512` —— 一条 `pwsh` 起 node/pwsh 再拉构建的真实峰值就在这个量级。
 *     并发闸要防的是「再来一条就顶穿」，不是精确记账。
 *   - `headroomFloorMb: 1024` —— 余量低于 1 GB 时连下一次采样都可能分配失败，
 *     这时放行任何重活都是赌博。
 *   - `maxConcurrency: 4` —— DSH 自带 `maxParallelToolCalls` 默认 10。
 *     10 条并行重活在这台机器上就是崩溃配方；4 条仍能跑满 I/O。
 *   - `queueTimeoutMs: 30000` —— 排队上限。到点按拒绝返回，不让模型在
 *     一条永远等不到的队列上耗着（那比直接说「现在不能跑」更糟）。
 */
export const BUDGET_DEFAULTS = Object.freeze({
  systemReserveRatio: 0.35,
  heavyCostMb: 512,
  headroomFloorMb: 1024,
  maxConcurrency: 4,
  minConcurrency: 1,
  queueTimeoutMs: 30_000,
  cpuWarnPercent: 70,
  cpuCriticalPercent: 85,
  dshCpuPercent: 0,
  trendWindowMs: 20_000,
  trendDropMbPerMin: 512,
})

/** 三级的先后次序，用于「取更差的那个」。 */
const GRADE_ORDER = Object.freeze(['normal', 'warn', 'critical'])

/**
 * 取两个等级里更差的一个。
 *
 * 内存、CPU、趋势三条独立判定必须合成一个等级：任何一条越线都该算数。
 * 写成 `a || b` 或 `Math.max` 之类的捷径会漏掉 `warn + critical → critical`，
 * 所以统一按序数比较。
 * @param {'normal'|'warn'|'critical'} a 等级。
 * @param {'normal'|'warn'|'critical'} b 等级。
 * @returns {'normal'|'warn'|'critical'} 更差的等级。
 */
export function worseGrade(a, b) {
  return GRADE_ORDER.indexOf(a) >= GRADE_ORDER.indexOf(b) ? a : b
}

/**
 * 把一串等级压成一个。
 * @param {Array<'normal'|'warn'|'critical'>} grades 等级列表。
 * @returns {'normal'|'warn'|'critical'} 最差的那个；空列表为 normal。
 */
export function worstOf(grades) {
  return grades.reduce((worst, grade) => worseGrade(worst, grade), 'normal')
}

/**
 * 由配置与机器总量推导 DSH 的内存预算。
 *
 * ## 两个数怎么合
 *
 * ```
 * systemReserveMb = 配置值 > 0 ? 配置值 : round(totalMb × systemReserveRatio)
 * budgetMb        = dshMemoryCapMb > 0 ? min(dshMemoryCapMb, totalMb − systemReserveMb)
 *                                      : totalMb − systemReserveMb
 * ```
 *
 * 用户填的上限要**再被系统余量夹一次**，但夹这件事必须可见：本机 32 GB、
 * 用户填 24 GB、系统余量要求 11.3 GB 时，真实预算只有 20.7 GB。不报 `cappedBySystem`
 * 的话，用户会在面板上看到一个永远达不到的数，然后怀疑护栏没生效。
 *
 * `headroomMb` **允许为负**。夹成 0 会把「已超预算 320 MB」显示成「刚好用完」，
 * 而前者才是要用户立刻停手的那个事实。
 * @param {object} input 输入。
 * @param {object} input.config 已校验配置（读 `dshMemoryCapMb` / `systemReserveMb` 等）。
 * @param {object} input.snapshot 内存快照（读 `totalMb`）。
 * @param {number} [input.treeCommitMb] DSH 整树提交内存（MB）。
 * @returns {{memoryMb: number, systemReserveMb: number, usedMb: number, headroomMb: number, cappedBySystem: boolean, unset: boolean}} 预算读数。
 */
export function budgetOf(input) {
  const config = input.config ?? {}
  const totalMb = Math.max(0, Math.floor(input.snapshot?.totalMb ?? 0))
  const usedMb = Math.max(0, Math.round(input.treeCommitMb ?? 0))
  const ratio = Number.isFinite(config.systemReserveRatio) && config.systemReserveRatio > 0
    ? config.systemReserveRatio
    : BUDGET_DEFAULTS.systemReserveRatio
  const configuredReserve = Math.max(0, Math.floor(config.systemReserveMb ?? 0))
  const autoReserve = Math.round(totalMb * ratio)
  const systemReserveMb = configuredReserve > 0 ? configuredReserve : autoReserve
  const ceiling = Math.max(0, totalMb - systemReserveMb)
  const asked = Math.max(0, Math.floor(config.dshMemoryCapMb ?? 0))
  // totalMb 读不到（非 Windows / 能力层缺失）时不能把预算算成 0：那会让
  // 「已超预算」在纯观测环境里恒成立，反而制造出假的 critical。
  const unknown = totalMb === 0
  const memoryMb = unknown ? asked : asked > 0 ? Math.min(asked, ceiling) : ceiling
  return {
    memoryMb,
    systemReserveMb,
    usedMb,
    headroomMb: memoryMb - usedMb,
    /** 用户填的上限被系统余量夹过 —— 面板要据此显示「实际按 X 生效」。 */
    cappedBySystem: !unknown && asked > 0 && asked > ceiling,
    /** 根本没设上限（`dshMemoryCapMb: 0`）—— 预算是推导出来的，不是用户选的。 */
    unset: asked === 0,
  }
}

/**
 * 由预算算这一刻的并发额度。
 *
 * ## `effective: null` 的语义
 *
 * `null` 表示**不介入**（配置里 `maxConcurrency: 0`），而不是「额度为 0」。
 * 这两个必须分开：0 是「不许跑」，null 是「别管我」。混成一个 falsy 值，
 * `enforce` 分支就会把「不介入」当成「拒绝一切」，护栏直接锁死 harness ——
 * 这正是 §4.4 明令禁止的故障类型。
 *
 * ## 为什么 critical 一律 0
 *
 * 内存到 critical 时，问题不是「几条并行」，而是「任何一条重活都可能把最后一点
 * 余量吃完」。这时排队等待毫无意义（等不到），必须直接拒绝并让模型收尾。
 * @param {object} input 输入。
 * @param {'normal'|'warn'|'critical'} input.grade 合成后的等级。
 * @param {object} input.budget {@link budgetOf} 的结果。
 * @param {object} input.config 已校验配置。
 * @param {number} [input.inFlight] 当前在飞的重活数。
 * @returns {{effective: number|null, byMemory: number, byCpu: number, max: number, gated: boolean, reason: string}} 并发额度。
 */
export function concurrencyOf(input) {
  const config = input.config ?? {}
  const budget = input.budget ?? { memoryMb: 0, headroomMb: 0 }
  const heavyCost = Math.max(1, Math.floor(config.heavyCostMb ?? BUDGET_DEFAULTS.heavyCostMb))
  const floor = Math.max(0, Math.floor(config.headroomFloorMb ?? BUDGET_DEFAULTS.headroomFloorMb))
  const max = Math.max(0, Math.floor(config.maxConcurrency ?? BUDGET_DEFAULTS.maxConcurrency))
  const min = Math.max(1, Math.floor(config.minConcurrency ?? BUDGET_DEFAULTS.minConcurrency))

  if (max === 0) {
    return { effective: null, byMemory: 0, byCpu: 0, max, gated: false, reason: 'disabled', heavyAllowed: true }
  }
  if (input.grade === 'critical') {
    return { effective: 0, byMemory: 0, byCpu: 0, max, gated: true, reason: 'critical', heavyAllowed: false }
  }

  // 余量闸：连「一条重活 + 下一次采样」都放不下时，一条也不放。
  //
  // 这一条是 0.4.0 里最像「上限」的地方：0.3.x 只在**可用物理**低于 critical 线时才停，
  // 而 critical 线是整机口径（本机 1800 MB）—— 也就是说 DSH 可以用到把整机余量吃到
  // 1.8 GB 才收手。预算口径换成了「我自己还剩多少」：预算 8 GB、已用 7.6 GB 时，
  // 剩余 400 MB 连一次整树采样都不够，此刻放行任何重活都是赌博。
  //
  // 用 `max(floor, heavyCost)` 而不是只看 floor：`floor: 0` 是合法配置（用户明确
  // 只要 heavyCost 那条线），写成 `headroom < floor` 会让 0 变成一个「永不拦」的魔数。
  const needMb = Math.max(floor, heavyCost)
  if (budget.memoryMb > 0 && budget.headroomMb < needMb) {
    return {
      effective: 0,
      byMemory: 0,
      byCpu: 0,
      max,
      gated: true,
      reason: budget.headroomMb < 0 ? 'over-budget' : 'headroom',
      heavyAllowed: false,
    }
  }

  // 内存侧：余量除以单活成本。负数（已超预算）上面已经拦掉了。
  const byMemory = Math.max(min, Math.min(max, Math.floor(budget.headroomMb / heavyCost)))

  // CPU 侧：整机已经很忙时收窄到下限。这里不看「是谁忙」——
  // 别人忙的时候我们更该让位，这正是这台机器 95% 占用时的真实诉求。
  //
  // ## 为什么 DSH 自己的预算也要有「渐紧」这一档
  //
  // 早先只有 `dshCpu >= dshCpuPercent` 一个条件，是**断崖**：DSH 占 44%/45% 时
  // 并发还是满额 4，45% 一到直接掉到 0（全部重活被拒）。而 44% 那一点上，
  // 再并发两条 CPU 密集 pwsh 就足以越过 45% —— 也就是说护栏在**最该收窄的时刻**
  // 什么都没做，然后一次性把闸门关死。实测（`.scratch/probe-cpu-cap-severity`）：
  //
  //   DSH 37% / 整机 40%  → 等级 warn，并发 4（warn 没影响并发）
  //   DSH 45% / 整机 50%  → 等级 critical，并发 0
  //
  // 中间没有任何过渡。现在补上一条与 `cpuGradeOf` 一致的 80% 规则：
  // 预算的 80% 起收窄到一半，到预算才归零。两处阈值必须同源，否则会出现
  // 「等级说 warn、并发说没事」这种自相矛盾的读数。
  const cpuBusy = Number.isFinite(input.cpuPercent) ? input.cpuPercent : 0
  const cpuCritical = config.cpuCriticalPercent ?? BUDGET_DEFAULTS.cpuCriticalPercent
  const cpuWarn = config.cpuWarnPercent ?? BUDGET_DEFAULTS.cpuWarnPercent
  const dshBudget = Math.max(0, Number(config.dshCpuPercent ?? 0))
  const dshBusy = Number.isFinite(input.dshCpuPercent) ? input.dshCpuPercent : 0
  const cpuHot = (cpuCritical > 0 && cpuBusy >= cpuCritical)
    || (dshBudget > 0 && dshBusy >= dshBudget)
  // 「渐紧」= 整机到 warn 线，或 DSH 自己吃掉了预算的八成。
  const cpuWarm = (cpuWarn > 0 && cpuBusy >= cpuWarn)
    || (dshBudget > 0 && dshBusy >= dshBudget * 0.8)
  const byCpu = cpuHot ? min : cpuWarm ? Math.max(min, Math.ceil(max / 2)) : max

  const effective = Math.max(0, Math.min(byMemory, byCpu))
  return {
    effective,
    byMemory,
    byCpu,
    max,
    gated: true,
    heavyAllowed: effective > 0,
    // `cpu` 只在真的撞到硬线时才算「因 CPU 归零」；渐紧那一档如实说是 `cpu-warm`，
    // 因为这时候还有名额，把它说成 CPU 到底会让模型误以为必须停手。
    reason: effective === 0 ? (cpuHot ? 'cpu' : 'no-slot') : cpuHot ? 'cpu' : cpuWarm ? 'cpu-warm' : input.grade === 'warn' ? 'warn' : 'budget',
  }
}

/**
 * 由等级算重活的放行速率（令牌桶）。
 *
 * ## 为什么除了并发还要有速率
 *
 * 并发闸管的是「同一时刻几条」，管不了「一分钟内起了一百条短命 pwsh」。
 * 后者每个都只活 200 ms，并发度永远不超限，但加起来能把磁盘和 CPU 磨穿。
 * 速率是唯一能表达「单位时间内的总量」的量。
 *
 * ## 三个值必须分清
 *
 *   `perSecond: null`  不限（normal，以及用户把 `warnRatePerSec` 配成 0「关掉限速」）
 *   `perSecond: 0`     **一条都不放**（critical，只留保命集合）
 *   `perSecond: n > 0` 每秒 n 条
 *
 * 把 `warnRatePerSec: 0` 解释成「一条都不放」是一个会很痛的错误：用户按内存那套
 * 惯例（`warnCommitMb: 0` = 关闭该项）写下 0，本意是「别限速」，结果被当成
 * 「warn 时禁掉所有重活」。这套配置里 0 一律是「关闭」，只有 critical 是硬性归零。
 * @param {'normal'|'warn'|'critical'} grade 等级。
 * @param {object} [config] 已校验配置（读 `warnRatePerSec` / `warnBurst`）。
 * @returns {{perSecond: number|null, burst: number}} 速率参数。
 */
export function rateOf(grade, config = {}) {
  if (grade === 'normal') return { perSecond: null, burst: 0 }
  if (grade === 'critical') return { perSecond: 0, burst: 0 }
  const configured = Number(config.warnRatePerSec ?? 2)
  // 0 或负数 = 关掉限速（不是「禁掉重活」）。
  if (!Number.isFinite(configured) || configured <= 0) return { perSecond: null, burst: 0 }
  const burst = Math.max(1, Math.floor(config.warnBurst ?? Math.max(2, configured)))
  return { perSecond: configured, burst }
}

/**
 * 算采样窗口内的内存下降速率。
 *
 * ## 为什么这是这一版最重要的一条
 *
 * 现场证据（session-8365eeab）：一次 `read_image` 让 prompt 涨 589,542 tokens，
 * 对应的内存抬升在同一秒内就发生了。而护栏的迟滞要「连续 3 次采样越线」，
 * 5 秒一轮就是 10~15 秒 —— **增长早就完成了，护栏才刚确认「确实越线」**。
 *
 * 绝对值判定天生慢一拍，趋势判定不需要等越线：只要下降得够快，就当作已经越线。
 * 用「首尾斜率」而不是线性回归：采样点最多 5 个，回归的收益抵不上它对
 * 一个异常点（比如采样本身触发的 GC）的敏感。
 * @param {Array<{at: number, availPhysMb?: number, treeCommitMb?: number}>} samples 采样历史（旧→新）。
 * @param {number} [windowMs] 只看这么久以内的样本。
 * @returns {{dropMbPerMin: number, spanMs: number, used: number, from: number, to: number}} 趋势。
 */
export function trendOf(samples, windowMs = BUDGET_DEFAULTS.trendWindowMs) {
  const list = Array.isArray(samples) ? samples.filter((item) => Number.isFinite(item?.at)) : []
  const empty = { dropMbPerMin: 0, spanMs: 0, used: 0, from: 0, to: 0 }
  if (list.length < 2) return empty

  const newest = list[list.length - 1]
  const cutoff = newest.at - Math.max(1000, windowMs)
  const window = list.filter((item) => item.at >= cutoff)
  if (window.length < 2) return empty

  const first = window[0]
  const spanMs = newest.at - first.at
  if (spanMs <= 0) return empty

  // 口径必须**整条序列统一**，不能逐点择优。
  //
  // 踩过（`scripts/verify-budget-live.mjs` 抓到的真 bug）：第一轮采样拿不到整树提交量
  // （CPU 是差值量，至少要两次），于是首点用「−可用物理」、末点用「整树提交」，
  // 两个不同的量相减，算出 289,971 MB/min 这种荒谬值，直接把等级顶成 critical，
  // 然后并发归零、所有重活被拒 —— 一个量纲错误就能让护栏自己把 harness 关掉。
  //
  // 所以：只要窗口里有一个点缺整树读数，整段就退回「整机可用物理」口径。
  const treeComplete = window.every((item) => Number.isFinite(item.treeCommitMb))
  const pick = treeComplete
    ? (item) => item.treeCommitMb
    : (item) => -Number(item.availPhysMb ?? 0)
  const deltaMb = pick(newest) - pick(first)
  return {
    dropMbPerMin: Math.round((deltaMb / spanMs) * 60_000),
    spanMs,
    used: window.length,
    from: Math.round(pick(first)),
    to: Math.round(pick(newest)),
  }
}

/**
 * 把趋势换算成一个等级。
 *
 * 这是**风险提示**等级，不是准入等级：掉得快只说明「还在变化」，不能单独说明资源见底。
 * 只有真正持久、绝对值越线（内存/提交/CPU）才进准入等级；否则几百 MB 的正常波动
 * 就会被放大成 critical 并误拒重活（2026-12-23 真机复现）。
 * @param {{dropMbPerMin: number}} trend {@link trendOf} 的结果。
 * @param {object} [config] 已校验配置（读 `trendDropMbPerMin`）。
 * @returns {'normal'|'warn'|'critical'} 趋势等级。
 */
export function trendGrade(trend, config = {}) {
  const limit = Math.max(0, Number(config.trendDropMbPerMin ?? BUDGET_DEFAULTS.trendDropMbPerMin))
  if (limit <= 0) return 'normal'
  const drop = Math.max(0, trend?.dropMbPerMin ?? 0)
  if (drop >= limit * 2) return 'critical'
  if (drop >= limit) return 'warn'
  return 'normal'
}

/**
 * 令牌桶：按时间补齐令牌，取一个就减一个。
 *
 * 为什么自己写而不引依赖：整个插件坚持零运行时依赖（`file://` 直挂也能跑），
 * 而令牌桶只有二十行。状态存在调用方，`consume()` 无副作用地返回新状态，
 * 这样它能被单测直接驱动，不需要假的计时器。
 */
export class TokenBucket {
  /**
   * @param {object} [options] 参数。
   * @param {number|null} [options.perSecond] 每秒补多少；`null` 表示不限。
   * @param {number} [options.burst] 桶容量。
   * @param {number} [options.now] 初始时刻。
   */
  constructor(options = {}) {
    this.perSecond = options.perSecond ?? null
    this.burst = Math.max(1, Math.floor(options.burst ?? 1))
    // 桶默认是**满的**：正常压力下第一条重活不该被罚站。
    // 唯一的例外是 `perSecond === 0`（critical）—— 这时起始令牌必须是 0，
    // 否则「归零」就等于「还送一次」，第一条重活照样能跑出去，而它恰恰是最危险的
    // 那一条（内存已经在 critical 了）。
    this.tokens = this.perSecond === 0 ? 0 : this.burst
    this.at = options.now ?? Date.now()
  }

  /**
   * 换一组参数。已经攒下的令牌不清零 —— 那会在等级刚变化时造成一次假拒绝。
   * @param {number|null} perSecond 每秒补给。
   * @param {number} burst 桶容量。
   * @returns {void}
   */
  configure(perSecond, burst) {
    this.perSecond = perSecond
    this.burst = Math.max(1, Math.floor(burst || 1))
    this.tokens = Math.min(this.tokens, this.burst)
    if (perSecond === 0) this.tokens = 0
  }

  /**
   * 用掉一个令牌。
   * @param {number} [now] 当前时刻。
   * @returns {{ok: boolean, retryAfterMs: number}} 是否放行，以及被拒时建议等待多久。
   */
  take(now = Date.now()) {
    if (this.perSecond === null) return { ok: true, retryAfterMs: 0 }
    const elapsed = Math.max(0, now - this.at)
    this.at = now
    this.tokens = Math.min(this.burst, this.tokens + (elapsed / 1000) * this.perSecond)
    if (this.tokens >= 1) {
      this.tokens -= 1
      return { ok: true, retryAfterMs: 0 }
    }
    const missing = 1 - this.tokens
    const retryAfterMs = this.perSecond > 0 ? Math.ceil((missing / this.perSecond) * 1000) : 0
    return { ok: false, retryAfterMs }
  }
}
