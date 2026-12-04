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
 * 预占额度的固定天花板（MB）。
 *
 * 放在这一层而不是 `host-api.js`：`normalizeCeiling` 需要它做非有限值的回落，
 * 而 `host-api.js` 是 HTTP 层（会 import node:http 的类型），纯函数层不该依赖它。
 * 手滑多打一位数（102400 而不是 1024）由这个数兜住。
 */
export const MAX_RESERVE_MB = 8192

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
 * 算出预占额度的合法上限：**当前可用物理内存**，再受固定天花板约束。
 *
 * ## 为什么上限仍是「当前空闲」
 *
 * 预占线可以高过 `criticalFreeMemoryMb`（那正是它的用途：临时把停重活的水位抬到
 * 3 GB，好让轻活有地方跑）。所以上限不能按 `空闲 − critical` 算 —— 那样在本机
 * （空闲常年 3.5 GB、critical 1800）会把 2 GB 这种完全正当的取值挡在门外。
 *
 * 但它也不该超过**当前空闲**：线画在 5 GB 而机器只有 3.5 GB，等于宣布「此刻重活
 * 已经越线」，读数会显示一个根本不存在的数字。夹到空闲之后含义仍然成立
 * （「现在就不许重活再吃」），只是报出来的数是诚实的。
 *
 * 手滑多打一位数（102400 而不是 1024）由固定天花板 `MAX_RESERVE_MB` 兜住。
 * @param {object} snapshot {@link normalizeSnapshot} 的输出（原始读数）。
 * @param {number} [ceilingMb] 固定天花板，默认不额外限制。
 * @returns {number} 当前允许的最大预占额度（MB）。
 */
export function reserveCeilingMb(snapshot, ceilingMb = Number.POSITIVE_INFINITY) {
  const free = Math.max(0, Math.floor(snapshot?.availPhysMb ?? 0))
  // 总量读不到（非 Windows / 能力层缺失）时没有可信的空闲值，不该把上限压成 0 ——
  // 那会让「调大预占」在所有非 Win32 环境里都失败，而插件在那里本来只是纯观测。
  const known = (snapshot?.totalMb ?? 0) > 0
  return known ? Math.min(free, Math.floor(ceilingMb)) : Math.floor(ceilingMb)
}

/**
 * 把「没有天花板」这种语义压成一个能过 JSON 的有限数。
 *
 * `Infinity` 在 `JSON.stringify` 里变成 `null`，而 DSH 的工具输出校验对
 * 「序列化一次就变样」的值是**整条拒绝**（`value is not lossless JSON`）——
 * 于是 `resource_guard` 不是少一个字段，而是整个工具报错。所以对外读数里
 * 绝不允许出现 `Infinity`：能力层缺失时上限退化成固定天花板
 * `MAX_RESERVE_MB`（8192），语义仍然成立（「此刻允许的最大预占」）。
 *
 * `Infinity` 本身只该出现在**内部**计算里（`Math.min` 的一个中性元），
 * 出现在返回值里就是 bug。
 * @param {number} value 可能是 Infinity 的上限值。
 * @param {number} [fallback] 非有限时用的值。
 * @returns {number} 有限、非负的整数。
 */
export function normalizeCeiling(value, fallback = MAX_RESERVE_MB) {
  if (!Number.isFinite(value)) return Math.max(0, Math.floor(fallback))
  return Math.max(0, Math.floor(value))
}

/**
 * 把「给轻活预占的内存」从一份快照里划出来，得到**展示用**的重活视角。
 *
 * ## 预占是水位线，不是可加在阈值上的量
 *
 * 语义只有一句：**重活不得让可用物理掉到 `reserveMb` 以下**。所以真正的拦截条件是
 * 「空闲 ≤ max(critical, 预占)」，两个参数是**取较大值**，不是相加（见
 * {@link heavyThresholds}）。这个函数只负责算出展示用的「重活还能再吃多少」。
 *
 * 早先的实现把「空闲 − 预占」当成重活读数，再拿它去套**没变过的** `criticalFreeMemoryMb`
 * （本机 1800）。于是拦截线实际变成了 `1800 + 预占`：预占 2262 MB 时，机器还剩 4 GB
 * 空闲就拦下所有 pwsh。用户看到的是「我明明留了 2 GB 出来，结果连 git 都跑不了」。
 *
 * 更糟的是这个错误让**旋钮方向反了**：预占是「我要给轻活留多少」的旋钮，越往安全
 * 一侧拧，可用性掉得越快，最后只能把它关掉 —— 这正是今天真实发生的事。
 *
 * ## 为什么不动真实内存
 *
 * 真去分配 X MB 并常驻，能挡住别人抢，但代价是 DSH 自己常年多吃 X MB、物理页还可能
 * 被系统换出去。要解决的真实问题很窄：**重活把最后一点内存吃光之后，模型连
 * read/write/汇报都做不了。** 这里一个字节都不占，所以永远可逆、随时可调。
 *
 * ## 为什么只动物理内存
 *
 * 提交内存是另一个资源池，预占说的是「留一块物理内存给轻活」。早先一并扣提交量，
 * 会让「可用提交」这个读数凭空缩水，和任务管理器对不上账。
 *
 * ## 为什么保留原始读数
 *
 * 拒绝原因里必须同时给出「剩余」和「真实空闲」。只给前者，模型看到「可用物理 783 MB」
 * 却不知道机器其实还有 3 GB，只会以为护栏坏了然后重试。
 * `reserveMb === 0` 时也照样带上原始字段，让上层不必分两种形状处理。
 * @param {object} snapshot {@link normalizeSnapshot} 的输出。
 * @param {number} [reserveMb] 预占水位线，0 或未给表示不预占。
 * @returns {object} 新的快照对象（原对象不被修改），多出 `reserveMb` 与 `*BeforeReserve`。
 */
export function applyReserve(snapshot, reserveMb) {
  const asked = Math.max(0, Math.floor(reserveMb ?? 0))
  // 水位线不能比真实空闲还高：那等于宣布「此刻已经越线」。夹住是为了让读数诚实
  // （用户填 8 GB 而机器只有 1.7 GB 时，报 1.7 GB 而不是 8 GB）。
  const reserve = Math.min(asked, reserveCeilingMb(snapshot))
  const physBefore = Math.max(0, Math.floor(snapshot.availPhysMb ?? 0))
  const commitBefore = Math.max(0, Math.floor(snapshot.availCommitMb ?? 0))
  // 展示语义：重活还能再吃多少。判定不看这个数，看的是原始空闲与抬高后的阈值。
  const availPhysMb = Math.max(0, physBefore - reserve)
  return {
    ...snapshot,
    reserveMb: reserve,
    reserveConfiguredMb: asked,
    availPhysMbBeforeReserve: physBefore,
    availCommitMbBeforeReserve: commitBefore,
    /** 重活还能再吃多少物理内存（MB）。 */
    availPhysMb,
    loadPercent: snapshot.totalMb > 0
      ? Math.round(((snapshot.totalMb - physBefore) / snapshot.totalMb) * 100)
      : snapshot.loadPercent,
    /** 提交内存不受预占影响，保持真实读数（0 仍表示「拿不到」）。 */
    availCommitMb: commitBefore,
  }
}

/**
 * 重活视角的阈值：把 critical 那条线抬到「预占线」，取较大值而不是相加。
 *
 * 这是整个预占语义的落点。预占 2262 MB、critical 1800 时，重活要空闲掉到 2262 MB
 * 才停；预占 1024 MB 时以 critical 1800 为准。滑杆因此只表达「线画在哪」，
 * 不会因为旋钮拧大而把整体水位一起抬走。
 *
 * `warn` 不动：预占只决定「什么时候停」，不该顺带改变「什么时候降速」。
 * @param {object} config 插件配置（含四个阈值）。
 * @param {number} [reserveMb] 生效的预占线。
 * @returns {object} 只用于重活判定的阈值副本。
 */
export function heavyThresholds(config, reserveMb = 0) {
  const reserve = Math.max(0, Math.floor(reserveMb ?? 0))
  const critical = Math.max(0, Math.floor(config?.criticalFreeMemoryMb ?? 0))
  return { ...config, criticalFreeMemoryMb: Math.max(critical, reserve) }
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
  if (physKnown && phys <= thresholds.criticalFreeMemoryMb) return 'critical'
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
      reason: `资源护栏：${toolName} 属于重活，当前内存压力为 ${grade}${evidenceOf(input)}。${ACTIVITY_ADVICE}`,
    }
  }
  const delayMs = Math.max(0, Math.floor(input.delayMs ?? 0))
  return delayMs > 0 ? { action: 'delay', delayMs } : { action: 'allow' }
}

/** 被拦时给的下一步动作。只写一句「禁止」会让模型立刻重试同一条命令。 */
const ACTIVITY_ADVICE =
  '机器已接近卡死临界点，继续跑会拖垮整台机器。请改用轻量动作（read/grep/write/todo_write 等），'
  + '或调用 resource_guard 查看实时读数后向用户汇报并等待。'

/**
 * 把决策依据拼成一段括号补充：内存读数 + 预占线 + 预算 + CPU。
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
  const reserve = reserveNote(input.reserveSnapshot ?? snapshot)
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
  return `（${parts.join('，')}${reserve}）`
}

/**
 * 把预占额度写成一句括号补充，没有预占时返回空串。
 *
 * 拒绝原因里必须交代「为什么 7923 MB 还叫 critical」—— 模型看到原始读数很宽松
 * 却被告知压力大，唯一合理的解释就是这里写着「其中 X MB 留给了轻活」。
 * @param {object} snapshot 含 `reserveMb` 的快照。
 * @returns {string} 括号补充或空串。
 */
function reserveNote(snapshot) {
  const reserve = Math.max(0, Math.floor(snapshot.reserveMb ?? 0))
  if (reserve === 0) return ''
  return `，其中预占线为 ${reserve} MB（重活不得用掉这一块，原始可用物理 ${snapshot.availPhysMbBeforeReserve} MB）`
}

/**
 * 一份人读的压力摘要，用于工具返回值与日志。
 *
 * 预占打开时**两个数都写**：`900 MB（原始 1924 MB）`。只写前一个数，用户会
 * 以为系统真的只剩这么点，然后在任务管理器里对不上账。
 * 注意 `heavySnapshot.availPhysMb` 在预占线上时是**预占线本身**（取较小值），
 * 不是「真实空闲减预占」—— 那是两套完全不同的语义，别按后者去读。
 * @param {object} state 护栏状态。
 * @returns {string} 摘要文本。
 */
export function describeState(state) {
  // 门禁看的是重活视角，摘要就跟门禁一致；没有那份时退化到原始快照。
  const s = state.heavySnapshot ?? state.snapshot
  const reserve = Math.max(0, Math.floor(s.reserveMb ?? 0))
  const suffix = reserve === 0 ? '' : `（原始 ${s.availPhysMbBeforeReserve} MB，预占线 ${reserve} MB）`
  const commit = s.availCommitMb > 0 ? `${s.availCommitMb} MB` : '未知'
  const parts = [
    `等级 ${state.grade}（瞬时 ${state.rawGrade}）`,
    `重活可用物理 ${s.availPhysMb} MB / 总量 ${s.totalMb} MB（占用 ${s.loadPercent}%）${suffix}`,
    `可用提交 ${commit}`,
  ]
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
