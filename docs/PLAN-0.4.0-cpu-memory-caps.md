# dsh-rampart 0.4.0 — 可控的 CPU / 内存上限（产品方案）

> 读者：要判断「这个护栏到底敢不敢给全自动 harness 用」的人（本机部署者、插件贡献者）。
> 这一份是**决策与契约**，不是实现手册；实现细则写在代码注释里。
> 现行行为以 `README.md` 为准，本文件只写 0.4.0 要改成的样子与理由。
>
> **状态（2026-12-02）：M0–M5 全部完成并真机验收通过，§7 的待证伪清单已换成实测结论。**
> 刻意不做的两项见 §10（面板上的硬顶开关、真·预占）。

---

## 1. 结论先行

现在这一版（0.3.3）是**被动护栏**：采样 → 分级 → 拦重活。它能让你在被压垮前收到一条错误，
但**没有任何一个字段能表达「DSH 最多用多少内存 / 多少 CPU」**。用户现在的实际感受是：
`reserveMemoryMb` 是一根「水位线」，不是上限；CPU 只画在面板上，不参与任何判定。

0.4.0 要把它变成**主动预算**：

| 能力 | 现状 | 0.4.0 |
|---|---|---|
| 内存上限 | 只有「余额到线就拦」的水位线 | **整树提交内存硬预算**（软闸 + 可选 Job 硬顶） |
| CPU 上限 | 无（只显示） | **整树 CPU 预算**（并发闸 + 速率限制 + 优先级 + 可选 Job CPU 硬限） |
| 并发 | DSH 默认 10 并发工具、8 个子代理，护栏不碰 | **按剩余预算动态窄化并发** |
| 崩溃防护 | 撞上硬顶 = 内核让我方分配失败 → 退出码 134 | **软线永远低于硬顶** + 泄压路径 + 逃逸开关 |
| 死锁防护 | 拦了就只能等压力自己回落 | **保命集合永不拦** + 矛盾自检自动放行 + 逃逸文件 |

三条硬要求（用户原话「控制 DSH，不让电脑崩溃」）：

1. **可表达**：用户能说出「DSH 最多吃 8 GB / 最多占 60% CPU」，而不是理解四个阈值之间怎么取 max。
2. **可控**：到线先减速、再窄化并发、再拒重活，最后才是硬顶拒绝分配；每一级都能被面板看见。
3. **不可死锁**：任何限制都不能让 harness 连「读文件 / 写状态 / 汇报 / 请求用户」都做不了。

---

## 2. 已核实的事实（本方案的输入）

| 事实 | 证据 |
|---|---|
| DSH 没有任何「按机器压力限制 harness」的内置能力；`maxParallelToolCalls` 默认 10、`maxActiveSubagents` 默认 8 都是**固定值** | 安装版 `dsh-agent-loop/lib/index.js:1322`、`dsh-subagent/lib/index.js:1344`；本仓 README「为什么要自己写」 |
| `maxParallelToolCalls` 是 `volatile()` 字段，**语义上可运行时改**，但没有「按压力自动改」的机制 | `dsh-agent-loop/lib/index.js:1322` |
| 每个工具子进程已经被 DSH 放进**私有的、`KILL_ON_JOB_CLOSE` 的 Job**（helper 持有句柄） | `dsh-subprocess-local/README.zh.md:86`、`lib/runner.js:139` |
| Job 的**内存限额随最后一个句柄关闭而释放**，所以「事后附加到正在跑的 DSH」是可撤销的 | `scripts/probe-job-release.mjs` 实测 |
| `AssignProcessToJobObject` 对**已在运行**的进程有效；后代默认继承 Job | `scripts/guard-daemon.mjs`、`probe-job-inherit.mjs` |
| `breakaway` 在未授权时失败（返回 5），嵌套 Job 下直接 assign 反而成功 | 本仓 README「踩过的坑」 |
| Win32 绑定 `extendWin32ProcessBindings` 可从普通 Node 加载（探针可在宿主外跑，不必重启 DSH） | `node.exe` 实际导入 `dsh-win32-process` 成功 |
| Job 支持 `JOBOBJECT_CPU_RATE_CONTROL_INFORMATION`，有 HARD_CAP 与 WEIGHT 两种模式；**信息类是 15，写 10 会返回 `ERROR_BAD_LENGTH(24)`** | Windows SDK + `probe-job-cpu.mjs` 实测（见 §7 P2） |
| 本机基线：物理 32 GB、当前空闲 4.1 GB（占用 87%）、24 逻辑核、DSH 树 10 进程 / 2.1 GB | 本机实测 |
| 整树提交内存与整树 CPU 时间已能采到（Toolhelp + `K32GetProcessMemoryInfo` + `GetProcessTimes`） | `lib/tree-stats.js`，热路径 8.5 ms / 次 |

**由此得出的设计边界**：硬内存在 Windows 上只能是 **Job Object**，且只能是**附加式、可撤销、由独立进程持句柄**；
CPU 在 Windows 上没有与 Job 内存同等可靠的整树硬限，因此 CPU 的主机制必须是**准入 + 并发 + 优先级**，
Job CPU rate control 只作为可选增强（先测量，再承诺）。

---

## 3. 产品形态

三个入口，同一份状态：

1. **一句话目标**（给普通用户）
   面板最上方两句：`DSH 最多用 8.0 GB 内存` / `DSH 最多占 60% CPU`。滑杆 + 数字框，改完 ≤2 秒生效（复用 `reserve-store` 的用户覆盖层：先内存生效，再原子落盘）。
2. **面板诊断**（给要看原因的人）
   在现有分段条上新增一段：`DSH 2.1 GB / 预算 8.0 GB`，并在下面写**当前决策**：
   `并发 4（预算剩 5.9 GB ÷ 单活 0.5 GB）· 工具限速 2 条/秒 · 优先级 Normal`。
3. **`resource_guard` 工具 + CLI**（给模型与运维）
   模型被拦时读到的不是「禁止」，而是「哪一条预算越线、还剩多少、下一分钟会怎样、现在该做什么」。

---

## 4. 机制设计

### 4.1 采样与状态机（在现有三级上扩展）

保留 `normal / warn / critical` 三级与迟滞（`GradeTracker`），但输入从「四个内存阈值」扩展为**预算占比**：

```text
memRatio  = treeCommitMb / budgetMb              // DSH 自己用了预算的几成
freeShare = availPhysMb / totalMb                // 整机还剩几成（系统级底线，0~1）
cpuBusy   = 整机 CPU 占用（GetSystemTimes 差值，任务管理器口径）
dshCpu    = DSH 整树 CPU 占整机的比例（与 cpuBusy 同分母）
```

`freeShare` 只是展示与日志用语；**判定用的是绝对值 `availPhysMb`**，因为「剩 3 GB」比「剩 9%」
更能让人判断该不该继续（同 9% 在 32 GB 与 8 GB 机器上完全不是一回事）。
`memRatio` 用于预算视角，`availPhysMb` 用于系统底线视角，两条一起看。

CPU 取两个口径而不是一个：`cpuBusy` 高说明**这台机器整体忙**（该让位），
`dshCpu` 高说明**是 DSH 自己在忙**（该少发起重活）。前者决定让不让，后者决定是不是我们的错。

分级条件：

| 等级 | 条件（任一条成立） | 动作 |
|---|---|---|
| `normal` | 全部低于 warn 线 | 全速 |
| `warn` | `memRatio ≥ 0.80` 或 `availPhysMb ≤ warnFreeMemoryMb` 或 `cpuBusy ≥ cpuWarnPercent` 或（`dshCpuPercent > 0` 且 `dshCpu ≥ dshCpuPercent`） | 重活 `+warnDelayMs`，并发窄化一档 |
| `critical` | `memRatio ≥ 0.92` 或 `availPhysMb ≤ criticalFreeMemoryMb` 或 `cpuBusy ≥ cpuCriticalPercent` | 拒新重活，并发降到 `minConcurrency`，并允许取消已完成子代理的名额 |

新增两条迟滞之外的**反抖动约束**（当前版本没有，会导致面板与门禁互相打脸）：

- **抑制窗口**：一次 `deny` 之后 `denyCooldownMs`（默认 30 s）内不重复累积 `deniedCalls`，但**仍会拦**——
  计数只用于面板与自检，不用于决策。理由：模型一次扇出 10 个重活时，10 次拒绝是同一个原因。
- **单源判定**：`grade` 只由后台 `tick()` 推进；`gate()` 复用最近一次快照（超过 `staleAfterMs` 才补采）。
  这一条同时修掉「它的连击被调用频率放大」的既有隐患：同一秒 10 条调用不该等于 10 次采样。

### 4.2 预算模型：上限 → 准许

用户的输入只有两个数，其余全是推导：

```text
// 内存预算
budgetMb      = dshMemoryCapMb > 0
                  ? min(dshMemoryCapMb, totalMb − systemReserveMb)
                  : max(0, totalMb − systemReserveMb)
systemReserveMb = 配置值 > 0 ? 配置值 : round(totalMb × 0.35)
memHeadroomMb = budgetMb − treeCommitMb              // 可为负：说明已越过预算
heavyAllow    = memHeadroomMb ≥ max(headroomFloorMb, heavyCostMb)

// 并发闸（0 = 此刻不放行新重活）
concByCpu = (cpuBusy ≥ cpuCriticalPercent || (dshCpuPercent > 0 && dshCpu ≥ dshCpuPercent))
              ? minConcurrency
              : maxConcurrency
concByMem = max(1, floor(memHeadroomMb / heavyCostMb))   // 原始估计，先不夹上限
concurrency = heavyAllow
  ? min(maxConcurrency, concByCpu, concByMem)
  : 0

// 限速（令牌桶）：压力越大，单位时间放行的重活越少
ratePerSec = grade === 'normal' ? 不限 : grade === 'warn' ? 2 : 0   // 0 = 只放行保命集合
```

`memHeadroomMb` 为负时不夹成 0：面板要显示「已超预算 320 MB」，夹掉会让用户以为还有余量。

**并发闸怎么执行**（决定「排队」还是「拒绝」）：

- `tools/pre-execute` 里取一个令牌：`inFlight < concurrency` 立即放行并 `inFlight += 1`；
  否则排队等待，最长 `queueTimeoutMs`（默认 30 s）。
- `tools/post-execute` 里无条件 `inFlight -= 1`（含失败与取消路径）——
  漏减会永久锁死并发闸，因此这条递减**不得**放在 `try` 的成功分支里。
- `concurrency === 0`（越预算或 critical）时**不排队，直接拒绝**并附原因：
  让模型在一条永远等不到的队列上耗 30 秒，比直接告诉它「现在不能跑」更糟。
- 排队上限本身也是保护：`queueTimeoutMs` 到点即按「拒绝」返回，原因里写明等待了多少毫秒。

关键取舍（写在这里，因为以后一定有人问）：

- **`systemReserveMb` 默认 35%**：本机 32 GB、常驻占用 87% 的环境里，DSH 预算不该按「整机」算，
  否则「上限 20 GB」在系统只剩 4 GB 时毫无意义。
- **`heavyCostMb` 默认 512 MB**：一条 `pwsh`/`subagent` 的真实峰值在这个量级；
  并发闸要防的是「一条重活把预算顶穿」，不是精确记账。
- **CPU 用「窄化并发 + 优先级 + 限速」而不是抢核**：CPU 被打满是「慢」，内存被打满是「死」。
  对着 CPU 硬限容易把交互式 UI 一起限死（`limitCores` 已实测会拖慢 2~3 倍），所以 CPU 的默认策略是
  **让 DSH 自己少发起重活**，而不是让已经在跑的重活变慢。

### 4.3 硬顶（Job Object）：附加式、可撤销、独立进程

`hardCap` 默认 **关闭**；打开后由独立监工进程 `rampartd` 执行（把现有 `scripts/guard-daemon.mjs` 产品化）：

1. 建 Job：`JOB_OBJECT_LIMIT_JOB_MEMORY`（= `hardCap.memoryMb`，默认 `budgetMb + softBelowMb`），**绝不设** `KILL_ON_JOB_CLOSE`。
2. 把 DSH 整树逐个 `AssignProcessToJobObject`；每 `refreshMs`（默认 3000）重扫补入新进程
   （实测：普通 spawn 自动继承、`CREATE_BREAKAWAY_FROM_JOB` 逃不出去，§7 P1/P3）。
   **监工进程自己绝不 join**：Job 嵌套按父子层级成立，监工一旦进 Job，目标树就再也塞不进来
   （`ERROR_ACCESS_DENIED(5)`，与「没权限」同码，极易误诊）。
3. 可选 CPU：`JOBOBJECT_CPU_RATE_CONTROL_INFORMATION`（**信息类 15**，不是 10）——
   `CpuRate` 是**整机百分比**的百分之一（20% 写 2000），已实测（§7 P2），
   不需要再按 `logicalCores` 换算。
4. 心跳：`<profile>/rampart.hardcap.json` 写 `{daemonPid, at, memoryMb, cpuPercent, covered, total, peakMb}`；
   面板超过 `staleAfterMs` 未更新就显示「硬顶已失效」，而不是继续标绿。
5. 撤销：结束监工进程（句柄关闭即释放，已实测）；**释放不杀 DSH**。
   注意 Windows 的 `process.kill()` 是 `TerminateProcess`，目标的信号处理器不会跑 ——
   `release` 必须自己等进程死透再删状态文件。

三条必须写进代码注释的硬规则：

- **软线永远低于硬顶**：软预算 `budgetMb` 与 `critical` 线必须比 `hardCap.memoryMb` 低至少
  `hardCap.softBelowMb`（由 §5.1 的跨字段校验守住）。
  撞上 Job 限额的表现是 Node `FATAL ERROR: Committing semi space failed` + 退出码 134，**拿不到可捕获异常**，
  所以硬顶只能当「最后一道保险」，不能当主机制。
- **不设 `KILL_ON_JOB_CLOSE`**：监工崩了只应该丢限额，不该顺手杀光整棵树。
- **不碰宿主已有的私有 Job**：工具子进程在 DSH 自己的 Job 里（`KILL_ON_JOB_CLOSE`），
  实测外层限额**仍然管得住**它们（§7 P1），所以整树硬顶是真的；但覆盖率必须由重扫如实报出，
  而不是假装「整树已限」。

### 4.4 不可死锁（这一节的优先级高于其它一切）

护栏自己把 harness 锁死，是比崩溃更严重的故障（0.3.0 真发生过：预占 2.2 GB 时 `git status` 都被拦）。

- **保命集合永不拦、永不限速**：`read / grep / glob / write / edit / todo_write / list_agents /
  send_message / ask_user_question / interrupt_agent / resource_guard`。
  `interrupt_agent` 与 `send_message` 从现在的 `heavyTools` 默认名单里**移出**——
  压力大时「取消子代理」和「让模型汇报」都是降压动作。
- **矛盾自检**：`deniedCalls` 在窗口内增长，但 `treeCommitMb` 持续低于 `0.7 × budgetMb` 且
  `availPhysMb` 高于 `criticalFreeMemoryMb` → 判定为「护栏在误拦」，立即降级到 `warn`（只延迟不拒绝），
  写一条 `warn` 日志，并在下一次 `gate` 的返回里明说「已触发自检放行」。防止阈值配错导致永久锁死。
- **必须有出口**：任一文件存在于 profile 根目录即**立即停用强制**（只保留读数）：
  `<profile>/rampart.safe`。运维在无法打开面板时靠这个救命。
- **拒绝原因必须含下一步**：保留现有文案结构，新增「哪一条预算越线 + 预计何时恢复 + 现在可做什么」
  三段。模型被拦时最怕只有一句「禁止」。

### 4.5 与 DSH 自带配置的关系（只诊断，不抢改）

`maxParallelToolCalls`（默认 10）与 `maxActiveSubagents`（默认 8）是 DSH 的自有配置。**本插件不改它们**：

- 抢改别人的 profile 配置，出错面太大（要和 DSH 自己的 patch 写入抢同一个文件）。
- 我们自己的并发闸在 `tools/pre-execute` 上实现（令牌 + 在飞计数），效果等价且完全在插件作用域内。
- 诊断里会写出「当前生效并发 4 / DSH 配置 10」——把「DSH 允许 10 条，当前只放 4 条」说清楚，
  不让用户以为我们篡改了配置。

---

## 5. 契约

### 5.1 新增配置字段（`lib/config.js`，StandardSchemaV1，保持零依赖）

| 字段 | 默认 | 语义 |
|---|---|---|
| `budgetMode` | `off` | `off` 只观测 / `observe` 只算不拦 / `enforce` 真拦 |
| `dshMemoryCapMb` | `0` | DSH 整树提交内存预算；`0` = 由 `systemReserveMb` 推导 |
| `systemReserveMb` | `0` | 留给系统与其它应用的量；`0` = `totalMb × 0.35` |
| `dshCpuPercent` | `0` | DSH 整树 CPU 预算（整机百分比）；`0` = 不设 |
| `cpuWarnPercent` | `70` | 整机 CPU 到此值进入 warn |
| `cpuCriticalPercent` | `85` | 到此值进入 critical |
| `heavyCostMb` | `512` | 单条重活的预算占用估计 |
| `headroomFloorMb` | `1024` | 低于此余量时禁止新重活 |
| `minConcurrency` | `1` | 压力下的并发下限 |
| `maxConcurrency` | `4` | 并发闸上限（`0` = 并发闸整个退出，此时 `effective=null`；**不是**「一条都不许」） |
| `queueTimeoutMs` | `30000` | 并发闸排队上限；到点按拒绝返回 |
| `denyCooldownMs` | `30000` | 同一原因不重复累计计数的窗口 |
| `staleAfterMs` | `15000` | 快照过期阈值；超过则 `gate` 强制补采 |
| `escapeFile` | `rampart.safe` | 存在即停用强制（相对 profile 根） |
| `hardCapEnabled` | `false` | 是否允许 `rampartd` 施加 Job 硬顶（插件自己永不建 Job） |
| `hardCapMemoryMb` | `0` | `0` = 由 `rampartd` 按总内存 55% 估（下限 3072） |
| `hardCapCpuPercent` | `0` | `0` = 不设 CPU 硬限；单位是**整机百分比** |
| `hardCapRefreshMs` | `3000` | 成员重扫间隔 |
| `hardCapSoftBelowMb` | `512` | 软预算与硬顶之间必须留出的余量（校验用） |

> 字段是**扁平**的，不是 `hardCap: { ... }`：DSH 的插件配置走 StandardSchema 的扁平映射，
> 嵌套对象在 patch 里要写成多级 YAML，用户抄错一层就会静默落到默认值。

校验要新增两条**跨字段约束**（比单个阈值写错更重要）：

1. `hardCapMemoryMb ≥ dshMemoryCapMb + hardCapSoftBelowMb`（仅在 `dshMemoryCapMb` 被显式设置时检查；
   否则预算按运行时 `totalMb` 推导，把推导值写进静态校验会让「换一台内存更小的机器」变成加载失败）。
   > 为什么硬顶要**高于**软预算：软预算越线后 DSH 还能挣扎着做收尾，撞上硬顶则是
   > 未经警告的进程死亡（退出码 134）。这一条余量就是两者的缓冲区；反过来把硬顶设在预算之下，
   > 等于让内核先动手。
2. `minConcurrency ≤ maxConcurrency`，且 `maxConcurrency ≥ 1`。

向后兼容：0.3.3 的字段全部保留，默认值不变；`reserveMemoryMb` 在 `budgetMode: off` 下语义不变。

### 5.2 `resource_guard` 工具输出（只增不改）

```jsonc
// 示例输入：totalMb 32382、dshMemoryCapMb 11264（`systemReserveMb` 由 35% 推出 11334，
// 大于它，所以预算就是用户设的 11 GB）、treeCommitMb 2194、cpuWarnPercent 70、
// dshCpuPercent 0（未设）、maxConcurrency 4、logicalCores 24、整机 CPU 12.4%、grade warn。
{
  "grade": "warn", "rawGrade": "warn", "heavyGrade": "warn",
  "budget": {
    "memoryMb": 11264, "systemReserveMb": 11334, "usedMb": 2194, "headroomMb": 9070,
    "cpuPercent": 0, "cpuUsedPercent": 12.4
  },
  // byCpu=4 = maxConcurrency（CPU 未设预算时取上限）；byMemory=17 = 9070 / 512；
  // effective = min(byCpu, byMemory) = 4。critical 时为 minConcurrency；越预算时为 0。
  // inFlight 由 pre-execute 加、post-execute 减，是并发闸自己的记账（≠ DSH 的统计）。
  "concurrency": { "effective": 4, "byMemory": 17, "byCpu": 4, "inFlight": 1, "dshConfigured": 10 },
  "admission": { "heavyAllowed": true, "reason": null, "delayedMs": 400, "nextRecheckMs": 2000 },
  "hardCap": { "enabled": false, "configured": false, "active": false, "stale": false,
               "memoryMb": 0, "cpuPercent": 0, "covered": 0, "total": 0, "peakMb": 0,
               "daemonPid": 0, "ageMs": null },
  "escapes": { "safeMode": false, "selfCheckOpen": false },
  "deniedCalls": 2, "delayedCalls": 1, "samples": 9
}
```

### 5.3 路由

| 方法 + 路径 | 语义 | 状态 |
|---|---|---|
| `GET /rampart/api/stats` | 现有读数，新增 `budget` / `concurrency` / `cpu` / `trend` / `hardcap` | ✅ 已实现 |
| `POST /rampart/api/gc` | 手动回收 JS 堆 | ✅ 0.3.x 已有 |
| `POST /rampart/api/reserve` / `DELETE` | 预占线（面板滑杆） | ✅ 0.3.x 已有 |
| `POST /rampart/api/budget` | `{memoryMb?, cpuPercent?}`，就地生效 → 落盘 `<profile>/rampart.budget.json` | ❌ **未做，也不要** |
| `POST /rampart/api/hardcap` | `{action: "attach"|"release"}`，转发给 `rampartd` | ❌ **未做，刻意不做** |

两条「不做」的理由不一样，但指向同一件事：**能用一条命令改掉、且改错之后自己看不出来的旋钮，不该放在面板上**。

- **预算没有面板滑杆**：预占可以滑，因为它是水位线 —— 调错了最多是「多拦几条」，读数和拦截线在面板上一眼可见、随时能调回来。预算不是：把它从 6 GB 滑到 2 GB 会让 DSH **立刻**越线，
  下一轮采样就把所有重活打进 `effective = 0`，而这个状态会一直持续到你把它滑回去（此时模型在疯狂重试、面板也可能刷不出来）。改预算是一次「重启会话级别」的决策，它属于
  `cordis.patch.yml`，属于你亲手写下来并看得见的那一份配置。
- **硬顶只能 CLI**：套硬顶属于「改这台机器」的动作，一个误点的按钮就能把正在用的会话锁进某个上限里。
  面板只**读**状态（`GET /stats` 里的 `hardcap` 字段）。

全部沿用现有 `connection` 信任围栏；`GET` 写接口一律 `405`（防跨站 `<img>` 改预算）。

### 5.4 监工状态文件 `<profile>/rampart.hardcap.json`

```jsonc
{ "daemonPid": 1234, "at": "…", "target": "DeepSeek Harness.exe", "rootPid": 4242,
  "memoryMb": 11264, "cpuPercent": 0, "refreshMs": 3000, "selfJoin": "skipped",
  "members": [ { "pid": 1, "name": "DeepSeek Harness.exe", "inJob": true, "join": "joined" } ],
  "covered": 10, "total": 10, "joinFailures": 0, "peakMb": 3402 }
```

字段语义上最容易错的两个：

- `join` 而不是布尔：`joined` / `already` / `assign-failed(5)` / `open-failed`。
  早先把「不是 `failed`」当成已覆盖，于是 `assign-failed(5)` 也被算成功 ——
  面板显示 100% 而实际是 0。
- 没有 `releasedAt`：释放时**删文件**。多一个状态值就多一条永远对不上的分支，
  而「文件不存在」本身就是「没有墙」的准确表达。

#### 补充实测（2026-12-04）：事后附加在 Electron 上只能盖住个位数

> **`rampartd attach` 在真实 DSH 上 `covered = 1/17 ≈ 6%`，其余全是 `assign-failed(5)`。**
> 取证脚本：`npm run probe:attach-coverage`。

这不是实现 bug，是 Chromium 的进程拓扑：每个 renderer / GPU / utility 子进程都在
**自己的**沙箱 Job 里，那些 Job 不允许再被套进别人的 Job。而 renderer 才是吃内存的那群，
主进程通常只有几百 MB（Job 记账峰值 167~263 MB，而整树提交量约 2.9 GB —— 差一个数量级）。

结论与对策：

| 场景 | 硬顶有效吗 |
|---|---|
| `attach` 到**正在运行的** DSH | 只有根进程；已在跑的 renderer 一个都进不来 |
| 根进程入 Job 之后 DSH 新 spawn 的子进程 | 继承（但 Chromium 的子进程几乎不走这条路） |
| **启动壳**（先建 Job 再 spawn DSH） | **有效**，整棵树一出生就在墙里（`verify-launcher-job.mjs`） |

所以 `summarizeHardcap` 增加两个字段：`coverage`（0~1）与 `degraded`（覆盖率 < 80%）。
面板在 `degraded` 时**标红**并写明「墙外的进程不受限」—— 一个只盖住 6% 的硬顶如果显示
成绿色，比不显示更危险。这也让「整树硬顶」这个说法在 AFTER-THE-FACT 场景下有了诚实的边界。

---

## 6. 兼容、发布与回滚

- 版本 `0.4.0`（新增能力、默认全关；无破坏性字段变更）。`engines.dsh` 保持 `>=0.2.1-rc.1`。
- 默认 `budgetMode: off`：升级后行为与 0.3.3 完全一致，用户显式打开才生效。
- `hardCap` 默认关闭且必须由用户/运维执行 `rampartd` 才生效——**不允许插件自己悄悄给宿主套硬顶**。
- 回滚：删 `<profile>/rampart.safe` 无关；真正的回滚是 `budgetMode: off` + 杀 `rampartd`（句柄一关限额即释放）。

---

## 7. 待证伪清单 → **已实测（M0 完成，2026-12-02，本机 i7-13700 / 24 逻辑核 / 32 GB）**

| # | 问题 | 实测结论 | 对方案的影响 |
|---|---|---|---|
| P1 | 外层 Job 的 `JOB_MEMORY` 限额，对**已在私有 Job 内**的工具子进程是否生效 | **生效**。`probe-coverage.mjs` C 段：普通子进程与「自建私有 Job 的 DSH 形态子进程」各吃 192 MB，在 512 MB 外层上限下**一起**撞墙（合计 384 MB 是**共享**预算，不是每进程）。`probe-job-cpu.mjs` P3 段同样成立：子进程自建私有 Job 后，外层 1% CPU 限额仍把它压到 0.28× | 硬顶可以覆盖整棵树，不需要降级为「宿主挡板」 |
| P2 | `CPU_RATE_CONTROL` 的 `HARD_CAP` 是「整机百分比」还是「单核百分比」 | **整机百分比**，且**信息类是 15 不是 10**。`probe-job-cpu.mjs`：1% 实测 0.284×（整机口径预期 0.24×、单核口径预期 0.01×）。写 10 会得到 `ERROR_BAD_LENGTH(24)` | CPU 硬限可以直接用「整机百分比」下发；类号 15 写进常量并单测 |
| P3 | 有 DSH 私有 Job 的情况下 `CreateProcess` 的 breakaway 行为 | **逃不出去**。`probe-coverage.mjs` B 段：带 `CREATE_BREAKAWAY_FROM_JOB` 起进程成功，但 `IsProcessInJob` 仍为 true。A 段：普通 spawn 自动继承 | 覆盖率靠「重扫补入」即可保证，不需要处理 breakaway |
| P4 | 每 3 秒一次全表 `IsProcessInJob` 的 CPU 成本 | **可忽略**。`probe-attach-cost.mjs`：330 进程全表中位 6.5 ms/轮，占单核 0.22%、整机 0.009%；其中 85% 是 Toolhelp 枚举本身 | `refreshMs: 3000` 保持不变 |

另外补出两条**方案里写错、实测推翻**的事实：

- **Job 嵌套按父子层级成立，不按加入顺序**（`probe-job-nesting.mjs`）：一旦某进程进了新 Job，那个 Job 就成为「该进程原 Job」的子 Job；此时再把另一端（还留在父 Job 里的目标）塞进来，`AssignProcessToJobObject` 返回 `ERROR_ACCESS_DENIED(5)`。两个方向都只成功一半，说明**顺序无关、自加入本身就是错的**。所以守夜进程**自己绝不 join**——它只持句柄，覆盖率靠目标树在 Job 内实现。
- **`process.kill()` 在 Windows 上是 `TerminateProcess`**，不是 POSIX 信号：目标的 `SIGTERM` 处理器与 `exit` 钩子都不会执行。所以 `rampartd release` 必须自己等进程死透再删状态文件，否则会留下一份「心跳还新鲜」的文件，让面板显示一道已经不存在的墙。

每条都已固化成 `scripts/probe-*.mjs` / `scripts/verify-*.mjs` 里的确定性断言。

---

## 8. 验收（Given-When-Then）

| # | Given | When | Then |
|---|---|---|---|
| A1 | 预算 8 GB，DSH 实际用 2 GB | 调用 `resource_guard` | `budget.headroomMb ≈ 6 GB`；`concurrency.effective > 1` |
| A2 | 同上，`maxConcurrency: 4` | 一次扇出 10 条 `pwsh` | 同时在飞 ≤4，其余排队；`concurrency.byMemory` 可在读数里见到 |
| A3 | 预算 8 GB，DSH 用到 7.9 GB | 调 `pwsh` | `deny`，原因含「内存预算 7.9/8.0 GB」与「先做收尾类动作」 |
| A4 | 同上 | 调 `read` / `write` / `todo_write` / `interrupt_agent` | 全部放行，零延迟 |
| A5 | 整机 CPU 90% | 调 `subagent` | `deny`；`resource_guard` 的 `grade=critical`、原因字段指向 CPU |
| A6 | 阈值被误配成永远 critical | DSH 实际只用 1 GB | 矛盾自检触发，降级到 `warn`（只延迟），日志与工具读数都写明「自检放行」 |
| A7 | profile 根存在 `rampart.safe` | 任何重活调用 | 放行，读数标 `escapes.safeMode=true`，不写入任何限制 |
| A8 | 硬顶 `rampartd attach --memory 6000` 附加在运行中的进程树 | 等 5 s | `rampart.hardcap.json` 的 `covered == total`；`/stats` 的 `hardcap` 显示上限 6000 MB 且 `active=true` ✓ `verify-hardcap.mjs` |
| A9 | 同上 | `rampartd release` | 限额释放（内存分配恢复正常），DSH 不退出（无 `KILL_ON_JOB_CLOSE`），状态文件消失 ✓ `verify-hardcap.mjs` |
| A10 | `hardCapMemoryMb` 小于 `dshMemoryCapMb + hardCapSoftBelowMb` | 加载配置 | 拒绝加载并给出可读原因（不得静默取默认值） ✓ `lib/config.js` 跨字段校验 |
| A11 | 预占/预算覆盖写入失败（无 profile 目录） | 面板保存 | 内存里立即生效，读数 `persisted=false`，不抛错 |
| A12 | 8 个窗口同时轮询 `/stats` | 6 秒 | 全表枚举次数 ≤ 预算（沿用现有 `minIntervalMs` 合并，新增断言覆盖预算字段） |
| A13 | 预算越线中，模型手上还有一条已放行的 `pwsh` 在跑 | 它自己退出 | 在飞计数在 `tools/post-execute` 归零；下一次 `resource_guard` 的 `concurrency.inFlight` 回到 0 |
| A14 | 面板把预算从 8 GB 调到 4 GB，而 DSH 当前已用 6 GB | 下一次采样 | 读数 `headroomMb = −2048`、`concurrency.effective = 0`（不是 1），墙上的活继续跑完 |

以上每条都必须落成 `test/*.test.mjs` 或 `scripts/verify-*.mjs` 里的**确定性断言**（输入钉死，不跟环境走）。

---

## 9. 里程碑

| 阶段 | 内容 | 产出 | 状态 |
|---|---|---|---|
| M0 | §7 四条探针 | `probe-job-cpu.mjs` / `probe-coverage.mjs` / `probe-attach-cost.mjs` / `probe-lib.mjs` | ✅ 全部 PASS |
| M1 | 预算纯函数（`budgetOf / concurrencyOf / rateOf / TokenBucket / trendOf`）+ 单测 | `lib/budget.js`、`test/budget.test.mjs` | ✅ |
| M2 | 门禁改造：并发闸、令牌桶、保命集合、矛盾自检、逃逸文件 | `lib/guardian.js`、`lib/pressure.js` | ✅ |
| M3 | CPU 护栏：整树采样、`cpuGradeOf`、合成等级、并发/速率窄化 | `lib/guardian.js`、`lib/pressure.js`、`lib/tree-stats.js` | ✅ |
| M4 | 硬顶：`rampartd` 守夜进程、`lib/hardcap.js`、状态文件、`verify-hardcap.mjs` | `scripts/rampartd.mjs`、`lib/hardcap.js`、`test/hardcap.test.mjs` | ✅ （面板上的 `POST /api/hardcap` 未做，刻意只用 CLI） |
| M5 | 验收与文档：GWT、bench、soak、README 更新 | `test/`、`scripts/`、`README.md` | ✅ 241 单测 + 7 个真机验收 + soak 全 PASS |

---

## 10. 明确不做（以及为什么）

- **不做 cgroup / 容器化**：Windows 上没有等价物；Job Object 已经是系统给的同一层能力。
- **不接管 DSH 的 `maxParallelToolCalls` / `maxActiveSubagents`**：见 §4.5。
- **不改写工具参数**（`exec.arguments` 不可改写，只能拦）。
- **不杀宿主进程**：任何「超限就杀 DSH」的行为都会让用户丢会话。泄压只允许发生在**工具子进程树**上
  （`terminals.kill` / Job 终止），且默认关闭——这一步不在 M0~M5 里，等前五阶段跑稳再单独提案。
- **不是安全边界**：不防恶意进程，不防 DSH 之外的软件吃资源。
- **不做跨平台控制**：macOS/Linux 保持「只观测」，因为没有可撤销的等价机制。
- **不提供「预设档位」（省电/均衡/性能）**：两句话能说清的事，不该包装成四档让人猜。
- **不给硬顶做面板开关按钮**：套硬顶是「改这台机器」的动作，只留 CLI（`rampartd attach / release`）。
  面板只读状态。一个误点的按钮就能把用户正在用的会话锁进某个上限里，不值得为省一条命令冒这个险。
- **不给预算做面板滑杆**：见 §5.3 —— 预占能滑是因为它只是一条水位线，调错了「多拦几条」而已；
  预算调小了会让 DSH 立刻越线并持续 `effective = 0`，那是重启会话级别的决策，只能写在 patch 里。
- **不做「真·预占」（分配真实内存再释放）**：见 §1 与 README —— 那部分内存会被换页出去，
  换来的是「DSH 永久白吃 X MB」，而护不住任何东西。
