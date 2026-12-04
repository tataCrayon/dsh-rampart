/**
 * 插件入口的公开类型。实现全部是 JS（无构建步骤），这里只声明对外契约，
 * 供 TypeScript 使用者与 IDE 补全。
 */

/** 插件名，cordis 用它做 fiber 诊断与日志名。 */
export declare const name: 'rampart'

/** 依赖的服务：只要求 tools。 */
export declare const inject: readonly ['tools']

/** StandardSchemaV1 形态的配置校验器。 */
export declare const Config: {
  '~standard': {
    version: 1
    vendor: string
    validate(input: unknown):
      | { value: GuardConfig }
      | { issues: Array<{ path: string[]; message: string }> }
  }
}

/** 已校验的插件配置。 */
export interface GuardConfig {
  /** 总开关；关掉只保留查询工具。 */
  enabled: boolean
  /** 可用物理内存低于此值进入 warn（只降速 + 提醒）。 */
  warnFreeMemoryMb: number
  /** 可用物理内存低于此值进入 critical（拦重活）。 */
  criticalFreeMemoryMb: number
  /** 可用提交内存低于此值进入 warn；0 表示不检查。 */
  warnCommitMb: number
  /** 可用提交内存低于此值进入 critical；0 表示不检查。 */
  criticalCommitMb: number
  /**
   * 为轻活预占的内存额度（MB），默认 1024，0 表示关闭。
   *
   * 语义是**额度划拨**，不是真实占用：它从「重活准入」的读数里扣掉这么多可用量
   * （`availPhysMb - reserveMemoryMb`），于是重活会在系统还剩这一块时就先被拦，
   * 把最后一块留给 `read`/`grep`/`write`/汇报。进程本身一个字节都不多占，
   * 因此永远可逆、也不会因为预占本身导致 OOM。
   *
   * 只影响 `gate()` 的重活判定与读数展示：`grade`/`rawGrade`（整机压力等级、
   * 降优先级时机）仍按系统真实读数走。
   *
   * 这个字段是**基线**：面板上调整的值存在用户层（profile 目录下的
   * `rampart.reserve.json`），优先级高于它；面板「重置」即回落到这里的值。
   */
  reserveMemoryMb: number
  /** 连续多少轮采样越线才升级。 */
  escalateSamples: number
  /** 连续多少轮采样回线才降级。 */
  recoverSamples: number
  /** 后台采样间隔；0 表示只在工具调用前采样。 */
  sampleIntervalMs: number
  /**
   * 进程优先级策略。
   *
   * - `on-pressure`（默认）：平时保持原优先级，进入 warn/critical 才降，
   *   压力解除立刻恢复。**这是默认值**，因为降优先级在混合核 CPU 上是拿
   *   2~3 倍 CPU 时间换前台响应，没压力时白花。
   * - `below-normal`：启动即永久降级，退出时才恢复。
   * - `unchanged`：从不碰优先级。
   */
  priority: 'unchanged' | 'on-pressure' | 'below-normal'
  /** 钉住的核数；0 表示不动亲和性。 */
  limitCores: number
  /** warn 等级下重活的额外等待。 */
  warnDelayMs: number
  /** critical 等级下重活被放行时的等待。 */
  criticalDelayMs: number
  /** warn 等级是否也直接拦重活。 */
  denyHeavyOnWarn: boolean
  /** critical 等级是否拦重活。 */
  denyHeavyOnCritical: boolean
  /** 精确的重活工具名单。 */
  heavyTools: string[]
  /** 通配匹配的重活工具名。 */
  heavyPatterns: string[]

  // ---- 0.4.0 预算层 ----

  /**
   * 预算模式。升级后默认 `off`，行为与 0.3.3 完全一致。
   *
   * - `off`：只看「水位线 + 等级」，不算预算、不做并发闸（0.3.x 语义）
   * - `observe`：算预算与并发额度并显示，但**不拦**
   * - `enforce`：预算、并发闸、限速、CPU 分级全部生效
   */
  budgetMode: 'off' | 'observe' | 'enforce'
  /** DSH 整树提交内存预算（MB）；0 = 由 `systemReserveMb` / `systemReserveRatio` 推导。 */
  dshMemoryCapMb: number
  /** 留给系统与其它应用的固定量（MB）；0 = 按 `systemReserveRatio` 推导。 */
  systemReserveMb: number
  /** `systemReserveMb` 为 0 时按总内存取的比例，默认 0.35（必须 < 1）。 */
  systemReserveRatio: number
  /** DSH 整树 CPU 预算（整机百分比）；0 = 不按「我们自己占了多少」判定。 */
  dshCpuPercent: number
  /** 整机 CPU 到此刻进入 warn；0 = 关闭这一项。 */
  cpuWarnPercent: number
  /** 整机 CPU 到此刻进入 critical（并发收到下限）；0 = 关闭。 */
  cpuCriticalPercent: number
  /** 单条重活的预算占用估计（MB），并发闸用它把余量换算成条数。 */
  heavyCostMb: number
  /** 余量低于此值时一条重活也不放（与 `heavyCostMb` 取较大者）。 */
  headroomFloorMb: number
  /** 压力下的并发下限（必须 >= 1 且 <= maxConcurrency）。 */
  minConcurrency: number
  /** 并发闸上限；0 = 不介入（`effective` 报 null，而不是「不许跑」）。 */
  maxConcurrency: number
  /** 并发满时排队上限（ms），到点按拒绝返回；0 = 不排队直接拒。 */
  queueTimeoutMs: number
  /** warn 等级下每秒放行几条重活；0 = 关掉限速（**不是**禁掉重活）。 */
  warnRatePerSec: number
  /** 令牌桶容量。 */
  warnBurst: number
  /** 趋势判定的观察窗口（ms）。 */
  trendWindowMs: number
  /** 内存下降多快算 warn（MB/分钟）；0 = 关闭趋势判定。 */
  trendDropMbPerMin: number
  /** 同一原因的连续拒绝在这个窗口内只计一次（面板计数用）。 */
  denyCooldownMs: number
  /** 快照过期阈值（ms）。 */
  staleAfterMs: number
  /** 逃逸文件名（相对 profile 根）：存在即停用强制、只保留读数。 */
  escapeFile: string
  /** 是否允许独立守夜进程 `rampartd` 施加 Job 硬顶（插件自己永不建 Job）。 */
  hardCapEnabled: boolean
  /** 整树提交内存硬顶（MB）；0 = 由 `rampartd` 按总内存估算。 */
  hardCapMemoryMb: number
  /** CPU 硬限（整机百分比）；0 = 不设。信息类 15，`CpuRate` 单位是百分之一百分比。 */
  hardCapCpuPercent: number
  /** 守夜进程的成员重扫间隔（ms）。 */
  hardCapRefreshMs: number
  /** 软预算与硬顶之间必须留出的余量（MB），跨字段校验用。 */
  hardCapSoftBelowMb: number
}

/**
 * 永不被拦、永不被限速、永不排队的保命工具。
 *
 * 顺序在门禁里是**第一**判据：命中就直接放行，不读读数、不看等级。
 * 压力大时「取消子代理」和「让模型汇报」都是降压动作，不能被自己的护栏挡住。
 */
export declare const LIFELINE_TOOLS: readonly string[]

/** 默认重活名单。 */
export declare const DEFAULT_HEAVY_TOOLS: readonly string[]

/** 判定一个工具是否属于保命集合。 */
export declare function isLifelineTool(toolName: string): boolean

/** 压力等级。 */
export type Grade = 'normal' | 'warn' | 'critical'

/** 插件安装函数。 */
export declare function apply(ctx: unknown, config: GuardConfig): void

/** 导出 `resource_guard` 工具的构造函数，供测试替换护栏实例。 */
export declare function defineResourceGuardTool(guardian: unknown): object
