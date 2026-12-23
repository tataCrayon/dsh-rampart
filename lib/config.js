/**
 * 配置校验：自己实现 StandardSchemaV1，不依赖 `@deepseek-ai/schemastery`。
 *
 * ## 为什么不用 schemastery
 *
 * 用官方 `z` 看起来更「原生」（它能把字段渲染成 Web 设置页的表单），但代价是
 * 插件必须在模块加载时就解析到 `@deepseek-ai/schemastery`。而本插件可以用
 * **绝对 file URL** 插进 profile（见 README 的安装方式 A），Node 会从插件所在
 * 目录向上找 `node_modules` —— 那里没有 DSH 的包。
 *
 * 于是只有两条路：给插件目录建一堆 junction（安装/升级 DSH 后就会断），
 * 或者不依赖。这里选后者：cordis 对 `Config` 的要求只有「有 `~standard`.validate」
 * （见 `cordis/lib/index.js` 的 `resolveConfig`），校验本身只有几十行。
 *
 * 代价说清楚：字段不会出现在 Web 设置表单里，只能改 patch 的 `config`。
 * 对本插件是可接受的 —— 它的参数是「阈值」，改一次管很久。
 */

/**
 * 校验一个可选数字字段。
 * @param {unknown} value 待校验值。
 * @param {number} fallback 缺省值。
 * @param {number} min 允许的最小值。
 * @returns {number} 校验后的数字。
 * @throws {TypeError} 类型错误或越界时。
 */
function numberField(value, fallback, min) {
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError(`expected a finite number, got ${typeof value}`)
  }
  if (value < min) throw new TypeError(`expected a number >= ${min}, got ${value}`)
  return value
}

/**
 * 校验一个非空字符串数组字段。
 * @param {unknown} value 待校验值。
 * @param {readonly string[]} fallback 缺省值。
 * @returns {string[]} 校验后的数组。
 * @throws {TypeError} 类型错误时。
 */
function stringArrayField(value, fallback) {
  if (value === undefined) return [...fallback]
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string' || item.length === 0)) {
    throw new TypeError('expected an array of non-empty strings')
  }
  return [...value]
}

/**
 * 校验一个枚举字段。
 * @param {unknown} value 待校验值。
 * @param {string} fallback 缺省值。
 * @param {readonly string[]} allowed 允许值。
 * @returns {string} 校验后的值。
 * @throws {TypeError} 不在允许集合内时。
 */
function oneOfField(value, fallback, allowed) {
  if (value === undefined) return fallback
  if (typeof value !== 'string' || !allowed.includes(value)) {
    throw new TypeError(`expected one of ${allowed.join(', ')}, got ${JSON.stringify(value)}`)
  }
  return value
}

/**
 * 默认重活名单：只收会拉本地子进程、或会扇出大量并发的工具。
 *
 * `web_fetch` / `web_search` 不再默认算重活：它们的本地内存代价远小于一条
 * `pwsh` / `subagent`，以前一刀切拦掉它们，用户体感是「内存还没耗尽，搜索
 * 也被停了」。需要更严格时仍可显式把它们加回来。
 */
export const DEFAULT_HEAVY_TOOLS = Object.freeze([
  'pwsh',
  'bash',
  'shell',
  'workflow',
  'subagent',
  'subagent_fork',
  'send_message',
])

/**
 * 保命集合：压力再大也**永不拦、永不限速、永不排队**。
 *
 * ## 为什么这张表必须存在，且必须比任何预算逻辑都硬
 *
 * 0.3.0 真出过事：预占画到 2.2 GB 时，`git status` 都被拦下。那次的教训不是
 * 「阈值调错了」，而是**护栏能把 harness 锁死**这件事本身比崩溃更严重 ——
 * 崩溃至少用户知道要重启，锁死时它连「汇报自己被锁住了」都做不到。
 *
 * 所以这里的判定顺序是：先看这张表，命中就直接放行，**不读任何读数、不看任何等级**。
 * 把 `send_message` / `ask_user_question` / `interrupt_agent` 放在里面是刻意的：
 * 压力大时「取消子代理」和「让模型汇报并等用户」都是**降压动作**，
 * 把它们当重活拦掉，等于在着火时锁上消防通道。
 *
 * `resource_guard` 也在表里：模型被拦后要能读到原因，那个工具不能被自己的护栏拦。
 */
export const LIFELINE_TOOLS = Object.freeze([
  'read',
  'grep',
  'glob',
  'write',
  'edit',
  'todo_write',
  'list_agents',
  'send_message',
  'ask_user_question',
  'interrupt_agent',
  'resource_guard',
])

/**
 * 判定一个工具是否属于保命集合。
 * @param {string} toolName 工具名。
 * @returns {boolean} 是否永不拦。
 */
export function isLifelineTool(toolName) {
  return LIFELINE_TOOLS.includes(toolName)
}

/**
 * 插件配置的 StandardSchemaV1 实现。
 *
 * 默认值按本机实测的 32 GB / 可用 3 GB 场景定，且刻意偏保守：
 * 误拦一条重活只是慢一点，漏拦一次重活是整机卡死。
 */
export const Config = {
  '~standard': {
    version: 1,
    vendor: 'dsh-rampart',
    /**
     * 校验并补默认值。
     * @param {unknown} input 原始配置。
     * @returns {{value: object} | {issues: Array<{path: string[], message: string}>}} 校验结果。
     */
    validate(input) {
      const raw = input === undefined || input === null ? {} : input
      if (typeof raw !== 'object' || Array.isArray(raw)) {
        return { issues: [{ path: [], message: 'config must be an object' }] }
      }
      try {
        const source = /** @type {Record<string, unknown>} */ (raw)
        const warnFree = numberField(source.warnFreeMemoryMb, 2048, 1)
        // 一个用户阈值：重活停手线。旧的 `criticalFreeMemoryMb` / `reserveMemoryMb`
        // 仍接受，迁移时取二者较大值（旧版的真实拦截线正是 max）；显式新字段优先。
        const legacyCritical = numberField(source.criticalFreeMemoryMb, 1024, 0)
        const legacyReserve = numberField(source.reserveMemoryMb, 0, 0)
        const hasLegacy = source.criticalFreeMemoryMb !== undefined || source.reserveMemoryMb !== undefined
        const legacyStop = source.heavyMinFreeMb === undefined && hasLegacy
          ? Math.max(legacyCritical, legacyReserve)
          : undefined
        const heavyMinFree = legacyStop ?? numberField(source.heavyMinFreeMb, 1800, 0)
        if (heavyMinFree > warnFree) {
          return {
            issues: [{
              path: ['heavyMinFreeMb'],
              message: `heavyMinFreeMb (${heavyMinFree}) must not exceed warn (${warnFree})`,
            }],
          }
        }
        const warnCommit = numberField(source.warnCommitMb, 3072, 0)
        const criticalCommit = numberField(source.criticalCommitMb, 1536, 0)
        if (warnCommit > 0 && criticalCommit > warnCommit) {
          return {
            issues: [{
              path: ['criticalCommitMb'],
              message: `critical commit (${criticalCommit}) must not exceed warn commit (${warnCommit})`,
            }],
          }
        }
        // CPU 两条线的次序与内存同一条道理：写反了不会报错，只会让 CPU 分级永不触发。
        const cpuWarn = numberField(source.cpuWarnPercent, 70, 0)
        const cpuCritical = numberField(source.cpuCriticalPercent, 85, 0)
        if (cpuWarn > 0 && cpuCritical > 0 && cpuCritical < cpuWarn) {
          return {
            issues: [{
              path: ['cpuCriticalPercent'],
              message: `cpu critical (${cpuCritical}) must not be below cpu warn (${cpuWarn})`,
            }],
          }
        }
        // 并发下限不得高于上限：`minConcurrency: 4` + `maxConcurrency: 2` 会让
        // 「压力下收窄」变成「越压越松」，是一个静默的语义反转。
        const minConcurrency = Math.floor(numberField(source.minConcurrency, 1, 1))
        const maxConcurrency = Math.floor(numberField(source.maxConcurrency, 4, 0))
        if (maxConcurrency > 0 && minConcurrency > maxConcurrency) {
          return {
            issues: [{
              path: ['minConcurrency'],
              message: `minConcurrency (${minConcurrency}) must not exceed maxConcurrency (${maxConcurrency})`,
            }],
          }
        }
        const systemReserveRatio = numberField(source.systemReserveRatio, 0.35, 0)
        if (systemReserveRatio >= 1) {
          return {
            issues: [{
              path: ['systemReserveRatio'],
              message: `systemReserveRatio (${systemReserveRatio}) must be below 1`,
            }],
          }
        }
        // 硬顶必须**高于**软预算。这条校验不是洁癖：撞上 Job 硬顶的后果是
        // `FATAL ERROR: Committing semi space failed` + 退出码 134，拿不到可捕获的异常，
        // node 没有机会降级 —— 软层必须在硬顶之前就把重活拦住。
        // 只在软预算被显式钉住（`dshMemoryCapMb > 0`）时才检查：否则预算按当前总内存
        // 推导，把它写进配置校验会让「换一台内存更小的机器」变成一次加载失败。
        const hardCapMemoryMb = Math.floor(numberField(source.hardCapMemoryMb, 0, 0))
        const hardCapSoftBelowMb = Math.floor(numberField(source.hardCapSoftBelowMb, 512, 0))
        if (hardCapMemoryMb > 0 && source.dshMemoryCapMb !== undefined) {
          const softCap = Math.floor(numberField(source.dshMemoryCapMb, 0, 0))
          if (softCap > 0 && hardCapMemoryMb < softCap + hardCapSoftBelowMb) {
            return {
              issues: [{
                path: ['hardCapMemoryMb'],
                message: `hardCapMemoryMb (${hardCapMemoryMb}) must be at least dshMemoryCapMb (${softCap})`
                  + ` + hardCapSoftBelowMb (${hardCapSoftBelowMb}) = ${softCap + hardCapSoftBelowMb}`,
              }],
            }
          }
        }
        return {
          value: {
            enabled: source.enabled === undefined ? true : Boolean(source.enabled),
            warnFreeMemoryMb: warnFree,
            heavyMinFreeMb: heavyMinFree,
            warnCommitMb: warnCommit,
            criticalCommitMb: criticalCommit,
            // 旧名字只保留在 d.ts 注释里，不再进入已校验配置；写进配置的用户由
            // `validate` 迁移到 heavyMinFreeMb，避免出现「两个值都能改」的假象。
            escalateSamples: Math.floor(numberField(source.escalateSamples, 2, 1)),
            recoverSamples: Math.floor(numberField(source.recoverSamples, 3, 1)),
            sampleIntervalMs: Math.floor(numberField(source.sampleIntervalMs, 5000, 0)),
            priority: oneOfField(source.priority, 'on-pressure', ['unchanged', 'on-pressure', 'below-normal']),
            limitCores: Math.floor(numberField(source.limitCores, 0, 0)),
            warnDelayMs: Math.floor(numberField(source.warnDelayMs, 400, 0)),
            criticalDelayMs: Math.floor(numberField(source.criticalDelayMs, 0, 0)),
            denyHeavyOnWarn: source.denyHeavyOnWarn === true,
            denyHeavyOnCritical: source.denyHeavyOnCritical === undefined
              ? true
              : Boolean(source.denyHeavyOnCritical),
            heavyTools: stringArrayField(source.heavyTools, DEFAULT_HEAVY_TOOLS),
            heavyPatterns: stringArrayField(source.heavyPatterns, ['job_*']),
            showStatusPill: source.showStatusPill === undefined ? true : Boolean(source.showStatusPill),
            statusPillIntervalMs: Math.floor(numberField(source.statusPillIntervalMs, 2000, 500)),

            // ---- 0.4.0 预算层 ----
            // `off` 时行为与 0.3.3 完全一致：升级不该改变任何人的既有体验。
            // 0.5.0：默认就启用预算/并发准入（原 observe 只算不拦，用户实测体感是
            // 「内存有余量也一律停」）。off/observe 仍保留为显式降级开关。
            budgetMode: oneOfField(source.budgetMode, 'enforce', ['off', 'observe', 'enforce']),
            dshMemoryCapMb: Math.floor(numberField(source.dshMemoryCapMb, 0, 0)),
            systemReserveMb: Math.floor(numberField(source.systemReserveMb, 0, 0)),
            systemReserveRatio,
            dshCpuPercent: numberField(source.dshCpuPercent, 0, 0),
            cpuWarnPercent: cpuWarn,
            cpuCriticalPercent: cpuCritical,
            heavyCostMb: Math.floor(numberField(source.heavyCostMb, 512, 1)),
            headroomFloorMb: Math.floor(numberField(source.headroomFloorMb, 1024, 0)),
            minConcurrency,
            maxConcurrency,
            queueTimeoutMs: Math.floor(numberField(source.queueTimeoutMs, 30_000, 0)),
            warnRatePerSec: numberField(source.warnRatePerSec, 2, 0),
            warnBurst: Math.floor(numberField(source.warnBurst, 2, 1)),
            trendWindowMs: Math.floor(numberField(source.trendWindowMs, 20_000, 2000)),
            trendDropMbPerMin: Math.floor(numberField(source.trendDropMbPerMin, 512, 0)),
            // 同因去重窗口：一次扇出 10 条重活会有 10 次拒绝，但那是同一个原因。
            // 计数只用于面板与自检，不参与决策 —— 但它必须存在，否则面板会把
            // 「一次事故」显示成「十次事故」。
            denyCooldownMs: Math.floor(numberField(source.denyCooldownMs, 30_000, 0)),
            staleAfterMs: Math.floor(numberField(source.staleAfterMs, 15_000, 0)),
            // 存在即停用强制，只保留读数。运维在打不开面板时靠这个救命。
            escapeFile: typeof source.escapeFile === 'string' && source.escapeFile.length > 0
              ? source.escapeFile
              : 'rampart.safe',

            // ---- 0.4.0 硬顶层（由独立守夜进程 rampartd 执行）----
            // 默认关闭，且**插件自己永远不会**去建这个 Job：Job 的限额跟着句柄走，
            // 插件一 HMR 重载句柄就没了，墙会在「你正在调参」的瞬间消失又出现。
            hardCapEnabled: source.hardCapEnabled === true,
            hardCapMemoryMb,
            hardCapCpuPercent: numberField(source.hardCapCpuPercent, 0, 0),
            hardCapRefreshMs: Math.floor(numberField(source.hardCapRefreshMs, 3000, 500)),
            hardCapSoftBelowMb,
          },
        }
      } catch (error) {
        return { issues: [{ path: [], message: /** @type {Error} */ (error).message }] }
      }
    },
  },
}

/**
 * 插件实际生效的默认配置，供测试与文档引用。
 *
 * 直接从 `Config` 校验一份空配置得到，而不是手抄一份常量：手抄的那份一定会漂
 * （少 fields 时测试看不出来，读者却以为那就是全部默认值）。
 */
export const DEFAULTS = Object.freeze({ ...Config['~standard'].validate({}).value })
