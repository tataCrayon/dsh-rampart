/**
 * 资源护栏的纯逻辑层：内存压力采样、分级、迟滞、重活判定。
 *
 * 这一层不接触 cordis，也不接触 Win32 —— 所有输入都是普通对象，
 * 因此可以被 node:test 直接单测（见 test/pressure.test.mjs）。
 *
 * ## 为什么分级要做迟滞
 *
 * 系统可用内存是抖动的：一次 GC、一次浏览器换页，就能让采样值在阈值上下
 * 反复穿越。没有迟滞时，护栏会在一秒内「拦截 → 放行 → 拦截」反复横跳，
 * 模型看到的是随机失败。所以升级要连续 N 次越线、降级也要连续 N 次回到线下。
 */

/** 三级压力。`normal` 放行，`warn` 只提醒，`critical` 拦重活。 */
export const GRADES = Object.freeze(['normal', 'warn', 'critical'])

/**
 * 重活停手线的固定天花板（MB）。
 *
 * 放在这一层而不是 `host-api.js`：HTTP 层与客户端都从这里取同一个上限，
 * 避免两边各写一个魔数。手滑多打一位数（102400 而不是 1024）由它兜住。
 */
export const MAX_HEAVY_STOP_MB = 8192

/**
 * 采样快照归一化：把不同来源（Win32 / Node）的读数压成同一个形状。
 * @param {object} input 原始读数。
 * @param {number} [input.totalMb] 物理内存总量。
 * @param {number} [input.availPhysMb] 可用物理内存。
 * @param {number} [input.availCommitMb] 可用提交内存（0 表示未知）。
 * @param {number} [input.loadPercent] 调用方给定的负载百分比。
 * @returns {{totalMb: number, availPhysMb: number, availCommitMb: number, loadPercent: number, at: number}} 归一化快照。
 */
export function normalizeSnapshot(input) {
  const totalMb = Math.max(0, Math.floor(input.totalMb ?? 0))
  const availPhysMb = Math.max(0, Math.floor(input.availPhysMb ?? 0))
  const availCommitMb = Math.max(0, Math.floor(input.availCommitMb ?? 0))
  const loadPercent = Number.isFinite(input.loadPercent)
    ? Math.round(input.loadPercent)
    : totalMb > 0
      ? Math.round(((totalMb - availPhysMb) / totalMb) * 100)
      : 0
  return { totalMb, availPhysMb, availCommitMb, loadPercent, at: Date.now() }
}

/**
 * 按阈值给一份快照定级，不含迟滞。
 * @param {object} snapshot {@link normalizeSnapshot} 的输出。
 * @param {object} thresholds 阈值集合。
 * @returns {'normal'|'warn'|'critical'} 瞬时等级。
 */
export function gradeOf(snapshot, thresholds) {
  const phys = snapshot.availPhysMb
  const commit = snapshot.availCommitMb
  // 「拿不到」用 totalMb === 0 表示，而不是 phys === 0。写成 `phys > 0` 会漏掉最该
  // 报 critical 的那一刻：可用物理内存真的归零时，判定反而回到 normal。
  const physKnown = snapshot.totalMb > 0
  // commit 为 0 表示这一项拿不到，不能当成「内存耗尽」。
  const commitKnown = commit > 0
  // `heavyMinFreeMb` 是唯一的用户阈值：物理空闲低于它就暂停重活（等级 critical）。
  // 0 表示关闭物理这一条，仍然保留提交内存与 warn 线。
  if (physKnown && thresholds.heavyMinFreeMb > 0 && phys <= thresholds.heavyMinFreeMb) return 'critical'
  if (commitKnown && commit <= thresholds.criticalCommitMb) return 'critical'
  if (physKnown && phys <= thresholds.warnFreeMemoryMb) return 'warn'
  if (commitKnown && commit <= thresholds.warnCommitMb) return 'warn'
  return 'normal'
}

/**
 * 按 CPU 阈值给一份 CPU 读数定级。
 *
 * ## 为什么 CPU 单独一条线，而不是并进 `gradeOf`
 *
 * 内存与 CPU 的输入根本不同源：内存是「还剩多少」（绝对值），CPU 是「过去一段时间
 * 用了多少」（差值量，且第一次采样必然为 0）。混进同一个函数会让两边都读不清 ——
 * 而且 `gradeOf` 的入参是内存快照，硬塞 CPU 进去等于让纯函数依赖一个它拿不到的来源。
 *
 * ## 两个口径为什么都要
 *
 *   `cpuPercent`    整机占用 —— 别人忙的时候我们该让位（这是「机器快不行了」）
 *   `dshCpuPercent` DSH 自己占整机多少 —— 这才是「我们的责任」
 *
 * 只设 `cpuPercent` 时，开个视频渲染就会把 DSH 的重活全拦掉，用户会觉得护栏在乱来；
 * 只设 `dshCpuPercent` 时，机器已经被别人打满、DSH 再插一脚才是压垮它的那根稻草。
 * 所以两条可以同时配：任一越线都算数，但默认只启用整机那条（`dshCpuPercent: 0` = 不看）。
 *
 * 阈值为 `0` 表示关闭该项（与内存的 `warnCommitMb: 0` 同一约定）。
 * @param {object} input 读数。
 * @param {number} [input.cpuPercent] 整机 CPU 占用（0~100）。
 * @param {number} [input.dshCpuPercent] DSH 整树占整机的比例（0~100）。
 * @param {object} input.thresholds 阈值（读 `cpuWarnPercent` / `cpuCriticalPercent` / `dshCpuPercent`）。
 * @returns {'normal'|'warn'|'critical'} 瞬时 CPU 等级。
 */
export function cpuGradeOf(input) {
  const cpu = Number.isFinite(input.cpuPercent) ? input.cpuPercent : 0
  const dsh = Number.isFinite(input.dshCpuPercent) ? input.dshCpuPercent : 0
  const warn = Math.max(0, Number(input.thresholds?.cpuWarnPercent ?? 0))
  const critical = Math.max(0, Number(input.thresholds?.cpuCriticalPercent ?? 0))
  const dshBudget = Math.max(0, Number(input.thresholds?.dshCpuPercent ?? 0))

  if (critical > 0 && cpu >= critical) return 'critical'
  if (dshBudget > 0 && dsh >= dshBudget) return 'critical'
  if (warn > 0 && cpu >= warn) return 'warn'
  // DSH 自己的 warn 线取「预算的 80%」而不是另加一个字段：预算本身已经是用户
  // 能理解的那个数，再让人配第三个阈值只会把旋钮变成谜题。
  if (dshBudget > 0 && dsh >= dshBudget * 0.8) return 'warn'
  return 'normal'
}

/**
 * 带迟滞的等级跟踪器：越线要连续 `escalateSamples` 次，回落要连续 `recoverSamples` 次。
 */
export class GradeTracker {
  /**
   * @param {object} [options] 迟滞参数。
   * @param {number} [options.escalateSamples] 升级所需的连续越线次数，至少 1。
   * @param {number} [options.recoverSamples] 降级所需的连续回线次数，至少 1。
   */
  constructor(options = {}) {
    this.escalateSamples = Math.max(1, Math.floor(options.escalateSamples ?? 2))
    this.recoverSamples = Math.max(1, Math.floor(options.recoverSamples ?? 2))
    this.grade = 'normal'
    this.pending = 'normal'
    this.streak = 0
  }

  /**
   * 吃一份快照，返回迟滞后的等级。
   * @param {'normal'|'warn'|'critical'} raw 本轮的瞬时等级。
   * @returns {'normal'|'warn'|'critical'} 迟滞后的等级。
   */
  observe(raw) {
    if (raw === this.grade) {
      this.pending = raw
      this.streak = 0
      return this.grade
    }
    if (raw === this.pending) {
      this.streak += 1
    } else {
      this.pending = raw
      this.streak = 1
    }
    const needed = GRADES.indexOf(raw) > GRADES.indexOf(this.grade)
      ? this.escalateSamples
      : this.recoverSamples
    if (this.streak >= needed) {
      this.grade = raw
      this.streak = 0
    }
    return this.grade
  }
}

/**
 * 把 `*` 通配模式编译成锚定的正则；其余正则元字符按字面量处理。
 * @param {string} pattern 模式串。
 * @returns {RegExp} 锚定正则。
 */
export function wildcardToRegExp(pattern) {
  const escaped = pattern.replace(/[|\\{}()[\]^$+?.]/g, String.raw`\$&`)
  return new RegExp(`^${escaped.replaceAll('*', '.*')}$`)
}

/**
 * 编译后的重活判定规则，按 policy 对象缓存。
 *
 * `isHeavyTool` 在**每次工具调用**前都会被调一次；早先的实现每次现编译一遍正则，
 * 于是每个工具调用都要付一次 `new RegExp` 的分配与解析成本。policy 是配置对象，
 * 一个插件实例只有一份，天然适合按对象缓存。
 *
 * 约定：**policy 里的名单视为不可变**（配置文件在插件生命周期内不会原地改），
 * 需要改就换一个新对象 —— cordis 热重载正是这么做的。
 * @type {WeakMap<object, {exact: Set<string>, patterns: RegExp[]}>}
 */
const heavyRulesCache = new WeakMap()

/**
 * 取一份 policy 编译后的规则（必要时现编译并缓存）。
 * @param {object} policy 判定策略。
 * @returns {{exact: Set<string>, patterns: RegExp[]}} 编译结果。
 */
function heavyRulesOf(policy) {
  const cached = heavyRulesCache.get(policy)
  if (cached !== undefined) return cached
  const rules = {
    exact: new Set(policy.heavyTools ?? []),
    patterns: (policy.heavyPatterns ?? []).map(wildcardToRegExp),
  }
  heavyRulesCache.set(policy, rules)
  return rules
}

/**
 * 判定一个工具是否算「重活」：默认名单 + 通配模式。
 * @param {string} toolName 工具名。
 * @param {object} policy 判定策略。
 * @param {readonly string[]} policy.heavyTools 精确名单。
 * @param {readonly string[]} [policy.heavyPatterns] 通配模式。
 * @returns {boolean} 是否重活。
 */
export function isHeavyTool(toolName, policy) {
  const rules = heavyRulesOf(policy)
  if (rules.exact.has(toolName)) return true
  return rules.patterns.some((pattern) => pattern.test(toolName))
}

/**
 * 决定一次工具调用要不要被拦。
 *
 * 三种结果：
 *   `allow`  —— 放行
 *   `deny`   —— 直接拒绝（返回给模型的是一条可读的原因）
 *   `delay`  —— 先等 `delayMs` 再放行（压力没那么大时，用慢一点换稳一点）
 *
 * 拒绝原因里刻意带上**当前读数**与**下一步动作**：模型被拦住时最怕的是
 * 只拿到一句「禁止」，那会让它反复重试同一条命令。带上证据它才会改策略。
 *
 * @param {object} input 决策输入。
 * @param {string} input.grade 当前等级。
 * @param {string} input.toolName 工具名。
 * @param {object} input.policy 判定策略。
 * @param {number} [input.delayMs] 降速毫秒数，0 表示不降速。
 * @param {object} [input.snapshot] 当前内存快照，用于把读数写进拒绝原因。
 * @returns {{action: 'allow'|'deny'|'delay', reason?: string, delayMs?: number}} 决策。
 */
export function decideCall(input) {
  const { grade, toolName, policy, snapshot } = input
  if (grade === 'normal') return { action: 'allow' }
  if (!isHeavyTool(toolName, policy)) return { action: 'allow' }

  const denyNow = grade === 'critical'
    ? policy.denyHeavyOnCritical !== false
    : policy.denyHeavyOnWarn === true
  if (denyNow) {
    return {
      action: 'deny',
      reason: `资源护栏：${toolName} 属于重活，当前重活等级为 ${grade}${evidenceOf(input)}。${ACTIVITY_ADVICE}`,
    }
  }
  const delayMs = Math.max(0, Math.floor(input.delayMs ?? 0))
  return delayMs > 0 ? { action: 'delay', delayMs } : { action: 'allow' }
}

/** 被拦时给的下一步动作。只写一句「禁止」会让模型立刻重试同一条命令。 */
const ACTIVITY_ADVICE =
  '请先改用轻量动作（read/grep/write/todo_write 等），或调用 resource_guard 查看是停手线还是提交内存触发的；'
  + '用户可在面板里临时放行一次，或等内存回升后重试。'

/**
 * 把决策依据拼成一段括号补充：真实内存读数 + 停手线 + 预算 + CPU。
 *
 * 抽成一个函数是因为它有四个调用点（压力闸、预算闸、排队超时、限速），
 * 分别手写一遍的结果一定是四个版本各自漂移 —— 而这段文本是模型判断
 * 「该不该换个策略」的唯一依据。
 * @param {object} input 决策输入（`snapshot` / `budget` / `cpu`）。
 * @returns {string} 括号补充或空串。
 */
export function evidenceOf(input) {
  const snapshot = input.snapshot
  if (snapshot === undefined) return ''
  const parts = [
    `可用物理 ${snapshot.availPhysMb} MB / 总 ${snapshot.totalMb} MB，占用 ${snapshot.loadPercent}%`,
  ]
  if (snapshot.availCommitMb > 0) parts.push(`可用提交 ${snapshot.availCommitMb} MB`)
  const stop = stopNote(input)
  const budget = input.budget
  // 只有「真的测到 DSH 用了多少」时才写预算那一行。第一轮采样拿不到整树提交量
  // （CPU 是差值量，至少要两次），此时报「预算 0 / 21299 MB」会让人以为 DSH 没占内存。
  if (budget !== undefined && budget.memoryMb > 0 && budget.usedMb > 0) {
    parts.push(`DSH 预算 ${budget.usedMb} / ${budget.memoryMb} MB（余 ${budget.headroomMb} MB）`)
  }
  const cpu = input.cpu
  if (cpu !== undefined) {
    parts.push(`CPU 整机 ${cpu.cpuPercent}%（DSH ${cpu.dshCpuPercent}%）`)
  }
  return `（${parts.join('，')}${stop}）`
}

/**
 * 把停手线和触发原因写成人能读的一小段。只讲用户设定的那条线，不讲「预占」。
 * @param {object} input 决策输入（可能含 `stopLine` / `trigger`）。
 * @returns {string} 括号补充或空串。
 */
function stopNote(input) {
  const line = Math.max(0, Math.floor(input.stopLine ?? 0))
  const trigger = typeof input.trigger === 'string' && input.trigger.length > 0 ? `，触发：${input.trigger}` : ''
  return line > 0 ? `，重活停手线 ${line} MB${trigger}` : trigger
}

/**
 * 一份人读的压力摘要，用于工具返回值与日志。
 * @param {object} state 护栏状态。
 * @returns {string} 摘要文本。
 */
export function describeState(state) {
  const s = state.snapshot
  const stop = Math.max(0, Math.floor(state.heavyMinFreeMb ?? 0))
  const suffix = stop > 0 ? `，重活停手线 ${stop} MB` : ''
  const commit = s.availCommitMb > 0 ? `${s.availCommitMb} MB` : '未知'
  const parts = [
    `等级 ${state.grade}（瞬时 ${state.rawGrade}）`,
    `重活等级 ${state.heavyGrade}；可用物理 ${s.availPhysMb} MB / 总量 ${s.totalMb} MB（占用 ${s.loadPercent}%）${suffix}`,
    `可用提交 ${commit}`,
  ]
  // 趋势只作风险提示：单独到 warn/critical 不等于资源见底，读数里单独说明。
  if (typeof state.trendGrade === 'string' && state.trendGrade !== 'normal') {
    parts.push(`趋势 ${state.trendGrade}（${Math.round(state.trend?.dropMbPerMin ?? 0)} MB/min；只影响让位与风险读数，不单独拒绝）`)
  }
  // CPU 只在真的拿到读数时才写进去。缺能力层的环境里 `cpuPercent` 恒为 0，
  // 写一行「CPU 0%」会让人以为机器很闲 —— 那是比不写更糟的误导。
  if (Number.isFinite(state.cpuPercent) && state.cpuKnown === true) {
    parts.push(`CPU ${state.cpuPercent}%（DSH ${Number.isFinite(state.dshCpuPercent) ? state.dshCpuPercent : 0}%，等级 ${state.cpuGrade ?? 'normal'}）`)
  }
  // 预算只在「测到了用量」时才写：第一轮采样没有整树提交量，报「0 / 21299 MB」
  // 会让人以为 DSH 没占内存（真机验证脚本抓过这个措辞）。
  if (state.budget !== undefined && state.budget.memoryMb > 0 && state.budget.usedMb > 0) {
    parts.push(`预算 ${state.budget.usedMb} / ${state.budget.memoryMb} MB（余 ${state.budget.headroomMb} MB）`)
  }
  parts.push(`已拦 ${state.deniedCalls} 次，降速 ${state.delayedCalls} 次，采样 ${state.samples} 次`)
  return parts.join('；')
}
