# 配置参考

> [README](../README.md) · [为什么要自己写](./RATIONALE.md) · 配置参考 · [模型视角](./MODEL-VIEW.md) · [读数条与面板](./UI.md) · [能力边界](./LIMITS.md) · [实测证据](./EVIDENCE.md) · [踩过的坑](./PITFALLS.md) · [目录](./PROJECT-LAYOUT.md) · [从源码安装](./DEVELOPMENT.md)

全部字段、默认值与调参依据。**只想让它跑起来不用读这一份** —— README 的「快速开始」给了最小可用配置。

---

只能写在 patch 的 `config` 里（`Config` 自己实现 StandardSchemaV1，没有 schemastery 的表单渲染）。
全部字段与默认值见 `lib/config.js`，最常改的是这几个阈值：

| 字段 | 默认 | 含义 |
|---|---|---|
| `warnFreeMemoryMb` | 2048 | 可用物理内存低于此值进入 warn（只降速 + 提醒） |
| `heavyMinFreeMb` | 1800 | **重活停手线**：真实可用物理 ≤ 此值进入 critical、暂停重活；`0` 关闭；越往右越保守 |
| `warnCommitMb` | 3072 | 可用提交内存低于此值进入 warn；`0` 关闭该项 |
| `criticalCommitMb` | 1536 | 低于此值进入 critical；`0` 关闭该项 |
| 旧 `criticalFreeMemoryMb` / `reserveMemoryMb` | 兼容 | 只用于迁移：取 max 成为 `heavyMinFreeMb`；显式新字段优先。不再单独生效 |
| `priority` | `on-pressure` | 压力到 warn 才降优先级，解除即恢复；可选 `below-normal`（启动即降）/ `unchanged` |
| `limitCores` | 0 | 钉住核数；0 = 不动亲和性 |
| `heavyTools` | pwsh/bash/shell/workflow/subagent/subagent_fork/send_message | 精确名单；`web_fetch`/`web_search` 默认不再算重活 |
| `heavyPatterns` | `['job_*']` | 通配名单 |
| `showStatusPill` | `true` | 是否挂输入框下方的读数条 + `/rampart/api/*` 路由 |
| `statusPillIntervalMs` | 2000 | 读数条轮询间隔；低于 500 会被夹到 500 |

## 预算层（0.4.0）

上面那张表是**水位线**，下面这张才是「上限」。用户只需要理解两个数：

```yaml
- id: rampart
  name: 'dsh-rampart'
  config:
    budgetMode: enforce          # 默认：预算 / 并发 / 速率 / CPU 合成等级都参与准入
    dshMemoryCapMb: 8192         # DSH 最多吃 8 GB；0 = 按系统余量推导
    dshCpuPercent: 60            # DSH 最多占整机 60% CPU；0 = 不按自己占比判定
```

| 字段 | 默认 | 含义 |
|---|---|---|
| `budgetMode` | `enforce` | **主机制**：预算 / 并发 / 速率 / 资源等级（内存 + CPU）都参与准入；`observe` = 只算显示但不拦预算；`off` = 只留停手线（0.3.x 兼容） |
| `dshMemoryCapMb` | 0 | DSH 整树提交内存预算；`0` = 用 `totalMb − systemReserveMb` |
| `systemReserveMb` | 0 | 固定留给系统的量；`0` = `totalMb × systemReserveRatio` |
| `systemReserveRatio` | 0.35 | 上式里的比例，必须 < 1 |
| `dshCpuPercent` | 0 | DSH 整树占整机的上限（%）；`0` = 不看这个口径 |
| `cpuWarnPercent` | 70 | 整机 CPU 到此进 warn；`0` = 关闭 |
| `cpuCriticalPercent` | 85 | 整机 CPU 到此进 critical；`0` = 关闭 |
| `heavyCostMb` | 512 | 单条重活的预算占用估计，并发闸用它把余量换成条数 |
| `headroomFloorMb` | 1024 | 余量低于此值时**一条也不放**（与 `heavyCostMb` 取较大者） |
| `minConcurrency` / `maxConcurrency` | 1 / 4 | 并发闸的上下限；`maxConcurrency: 0` = 不介入 |
| `queueTimeoutMs` | 30000 | 并发满时最多排队多久，到点按拒绝返回 |
| `warnRatePerSec` / `warnBurst` | 2 / 2 | warn 时的令牌桶；`0` = **关掉限速**（不是禁掉重活） |
| `trendWindowMs` / `trendDropMbPerMin` | 20000 / 512 | 趋势判定：多久内掉多快算越线；后者 `0` = 关闭 |
| `denyCooldownMs` | 30000 | 同因去重窗口（只影响面板计数） |
| `escapeFile` | `rampart.safe` | 这个文件存在即停用强制（相对 profile 根） |
| `hardCapEnabled` | `false` | 是否允许 `rampartd` 施加硬顶（插件自己永不建 Job） |
| `hardCapMemoryMb` | 0 | 整树提交内存硬顶；`0` = 由 `rampartd` 按总内存估 |
| `hardCapCpuPercent` | 0 | CPU 硬限（**整机**百分比）；`0` = 不设 |
| `hardCapRefreshMs` | 3000 | 守夜进程的成员重扫间隔 |
| `hardCapSoftBelowMb` | 512 | 软预算与硬顶之间必须留的余量（跨字段校验用） |

### 「重活并发」这三个数分别是什么，怎么调

面板上是**一行值 + 一行说明**：

```
重活并发                     3 条（在飞 0）
上限 3 条，改 cordis.patch.yml 的 maxConcurrency；此刻是 CPU 侧先到底
```

三个数来自三个不同的地方，串在一起最容易看错：

| 数 | 字段 | 谁决定 | 含义 |
|---|---|---|---|
| `3 条` | `concurrency.effective` | 每轮采样现算 | **此刻**真的会放行几条 |
| `上限 3` | `concurrency.max` | `maxConcurrency` | 你给的天花板，也就是这个旋钮调的数 |
| `在飞 0` | `concurrency.inFlight` | 运行时记账 | 现在有几条重活在跑 |

**要调的就是 `maxConcurrency`**，写在 profile 的 `cordis.patch.yml` 里：

```yaml
- id: rampart
  name: 'dsh-rampart'
  config:
    maxConcurrency: 3      # ← 改这个数；0 = 并发闸完全不介入
    minConcurrency: 1      # 再紧也留 1 条（否则极端情况下一条都发不出去）
```

改完保存，HMR 约 2 秒重组，面板上的「上限」直接跟着变。**不需要重启，也没有面板滑杆**
（原因见下面「为什么预算和并发没有面板滑杆」）。

**第一个数不一定等于上限。** 它取三者最小：

```
effective = min(maxConcurrency, 内存侧, CPU 侧)
```

- **内存侧** = `预算余量 ÷ heavyCostMb`（默认 512 MB/条）。余量 1536 MB → 3 条；余量 300 MB → **0 条**（连一条都放不下，放就是赌博）；
- **CPU 侧** = 分两档收：DSH 自己吃到 `dshCpuPercent` 的八成、或整机到 `cpuWarnPercent` 时收窄到一半；真到 `dshCpuPercent` / `cpuCriticalPercent` 才收到 `minConcurrency`。

所以 `3 条` + `上限 3` 的意思是「上限给了 3，而且内存和 CPU 都还允许 3」。
看到 `1 条` 而说明行里写着「CPU 快吃满预算了，先收窄一半」，说明**不是上限在卡**——
这时要判断是「真到线了」还是「只是渐紧」：前者调 `dshCpuPercent` / `cpuCriticalPercent`，
后者通常等一会儿就好。同理写着「内存侧先到底」时该调 `headroomFloorMb` 或 `heavyCostMb`。

> 面板的「谁先到底」用的是宿主给的 `concurrency.reason`（`budget` / `warn` / `cpu` /
> `cpu-warm` / `headroom` / `over-budget` / `critical`），而不是拿 `byCpu <= byMemory`
> 在客户端再猜一次 —— 那两个是**独立的估计**（内存侧可能远大于上限），比大小得出的
> 「谁先到底」经常是错的。

**填几**：本机 24 逻辑核、32 GB。`heavyCostMb: 512` 时，`maxConcurrency: 4` 意味着最坏情况
同时压 2 GB 上下的增量；对 32 GB 机器不算激进，对 16 GB 机器就该降到 2。你的 profile 现在是 3。

> **`maxConcurrency: 0` 是「不介入」，不是「不许跑」。** 写成 0 会让并发闸整个退出
> （`effective` 变 `null`，面板显示「不限制」，说明行改写成「并发闸不介入，DSH 自己的上限说了算」），
> 此时只剩等级闸与速率闸在工作。这和 `effective: 0`（此刻一条都不放）是**相反**的两件事，别混。

### `observe` 是诊断档，默认已经是 `enforce`

`observe` 会让面板显示全部新读数，但**不启用新的拦截路径**。先开两天，看这两行：

- `DSH 预算`：你自己平时用到几成？读到 5000/6144 就说明 6 GB 定得太紧，`enforce` 会天天拦你；
- `重活并发`：说明行会写清「谁先到底」。三种可能，对策完全不同：
  - 「此刻是 CPU 侧先到底」→ 调 `dshCpuPercent` 或 `cpuCriticalPercent`
  - 「CPU 快吃满预算了，先收窄一半」→ 这是**渐紧**，通常等一会儿就恢复，不必改配置
  - 「此刻是内存侧先到底」→ 调 `dshMemoryCapMb`、`headroomFloorMb` 或 `heavyCostMb`

  **三者都不是「去动 `maxConcurrency`」** —— 它不是那一侧到底的成因，改它只会让治标的地方更糟。

0.5.0 起默认 `enforce`：余量够就放行，并发满或余量不够时才排队/拒绝，不再像旧版那样
只要整机空闲掉到停手线以下就一律拒绝所有重活。若某台机器上读数口径还没校准好，
可显式改成 `observe` 观察几天再切回。

> **`observe` 不等于关掉护栏。** 它只关掉**新的**那两条路（预算闸、并发闸），
> 0.3.x 的停手线照旧工作 —— 真实可用掉到 `heavyMinFreeMb` 以下，重活照样被拦。
> 这个语义是刻意的：升级到 `observe` 不该悄悄拿走用户原本就有的保护。
> 想「只读数、完全不拦」用 `enabled: false`（仍然采样，面板照常显示）。
>
> **为什么预算和并发没有面板滑杆，只有停手线有。** 停手线调错了只是「多拦几条」，一步就能滑回来；
> 预算调小了会让 DSH **立刻**越线、`effective` 变成 0，而这个状态会持续到你把它改回去 ——
> 那时模型正在疯狂重试，面板也可能刷不出来。`maxConcurrency` 同理：它是「我允许它多激进」的
> 一个立场声明，不是「今天手痒想试个数」的旋钮。两者都请改 `cordis.patch.yml`。

### 为什么只靠停手线不够，预算 / 并发才是主机制

预算 / 并发之所以是主机制，值得写清楚。

停手线（`heavyMinFreeMb`）是一条**水位线**：它说「真实可用掉到这里以下就停重活」。
问题在于它只在**已经快没内存**时才说话，而 DSH 把自己压死的过程从来不是这样的：

1. **涨得快，采样慢。** 现场证据（session-8365eeab）：一次 `read_image` 让 prompt 涨
   589,542 tokens，对应的内存抬升在同一秒内完成；而迟滞要「连续 3 次采样越线」，
   5 秒一轮就是 10~15 秒 —— 增长早就结束了，护栏才刚确认「确实越线」。
2. **它是整机口径，不是我们的口径。** `heavyMinFreeMb: 1800` 说的是「整机只剩
   1.8 GB 才收手」。DSH 自己已经吃到 7.6 GB / 8 GB 时，整机可能还有 4 GB 空闲
   （另 28 GB 被别人用着），水位线一句话都不说。
3. **只会说「不许」，不会说「少几条」。** 真实事故形态是「8 条并行 pwsh 各吃 500 MB」，
停手线对它的响应是「全部拒绝」，而正确响应是「只放 2 条」。前者让任务失败，
   后者只是慢。

0.4.0 补的正是这三条：**趋势**（在越线之前就发现）、**预算口径**（比的是我们自己）、
**并发与速率**（把「同时来多少」变成可调的量）。

### 资源等级与风险等级：趋势不单独决定拒绝

- **资源等级 `resourceGrade` / 准入用 `grade`** = `worst(memory, cpu)`；`budgetMode: enforce` 下的并发与拒绝以它为准。
- **风险等级 `combinedGrade` / `trendGrade`** = `worst(memory, cpu, trend)`；只驱动优先级让位与面板风险提示。

为什么拆分：2026-12-23 真机现场，DSH 预算只用了 2240 / 6144 MB（余 3904 MB）、
系统可用物理 4791 MB、CPU 15.1%，但两次采样间几百 MB 的正常波动（文件写入 / 读图 / GC 回落）
算出 `dropMbPerMin` 超过 1024 的临界倍率，单凭趋势把并发归零，`pwsh` 被拒。
趋势只说明「还在动」，不能说明资源已经见底；把确定性的资源门槛和预警信号混在一个等级里，
就是这种大量误拦的来源。

`trendDropMbPerMin` 控制 warn 线（`>= 1×` 为 warn，`>= 2×` 为 critical 风险提示）；`0` = 关闭趋势。

### CPU 预算：能表达，但不是靠抢核

`dshCpuPercent` 只参与**准入**（少发起重活、收窄并发），**不做** Job 级 CPU 节流。
原因是实测出来的（`npm run probe:cpu`，i7 架构 24 逻辑核）：

| 测的东西 | 结果 |
|---|---|
| `JOBOBJECT_CPU_RATE_CONTROL_INFORMATION` 的 `CpuRate` 口径 | **整机百分比**：1% 限额实测 0.30× 吞吐，而整机口径预期 0.24×、单核口径预期 0.01× |
| 事后 `AssignProcessToJobObject`（300 ms 后才附加） | 生效（0.40×），不必在创建时施加 |
| 子进程自建私有 Job 后，外层再套 CPU 限额 | **仍然生效**（0.28×）—— 嵌套 Job 的 CPU 限额会叠加 |
| Job 类号 | **15** 才是 `JobObjectCpuRateControlInformation`；文档里数成 10 会直接 `SetInformationJobObject` 失败 |

那为什么不默认开 CPU 硬限：`limitCores` 实测会把 CPU 密集工具拖慢 2~3 倍
（见下文「below-normal 会让工具慢 2~3 倍」），CPU 硬限是同一类交易。
**CPU 被打满是「慢」，内存被打满是「死」** —— 所以 CPU 侧只做准入，
硬限留给 `rampartd` 作为可选增强，不默认开。

`dshCpuPercent` 的作用曲线是**两级**的（0.4.0 修过一次断崖）：

| DSH 自己占整机 | 等级 | 并发 | 你在面板上看到 |
|---|---|---|---|
| 10% | normal | 满额 | `4 条（上限 4）` |
| 37%（= 预算 45% 的 82%） | warn | 收窄到一半 | `2 条`，备注「CPU 快吃满预算了，先收窄一半」 |
| 45%（= 预算线） | critical | **0** | `0 条`，备注「CPU 侧先到底」 |

> **早先这里只有一级**：`dshCpu >= 45` 才动作，44% 时并发还是满额 4，45% 一到直接归零。
> 而 44% 那一点上再并发两条 CPU 密集 `pwsh` 就足以越过 45% —— 护栏在**最该收窄的时刻**
> 什么都没做，然后一次性把闸门关死。现在多了「预算的 80% 起收窄一半」这一档，
> 与 `cpuGradeOf` 同源，两处阈值不会互相矛盾。

## 内存硬顶（`rampartd`，默认关）

预算层是**软**的：它决定「放不放这条重活」。硬顶是**最后一道墙**：内核真的拒绝分配。
两者都必须有，因为它们是不同量级的事：

| | 越线后发生什么 | 能不能纠正 |
|---|---|---|
| 软预算（`budgetMode: enforce`） | 重活被拒 / 排队 / 降速，DSH 还在跑 | 能，模型可以改做轻活、收尾、汇报 |
| 硬顶（Job Object） | Node 报 `FATAL ERROR: Committing semi space failed`，退出码 134 | **不能**，拿不到可捕获异常 |

所以硬顶永远比软线高至少 `hardCapSoftBelowMb`（默认 512 MB），而且**默认不开**。

```powershell
node scripts\rampartd.mjs attach                          # 全部按 patch 的 hardCap* 生效
node scripts\rampartd.mjs attach --memory 12000           # 整树提交内存上限 12 GB
node scripts\rampartd.mjs attach --memory 12000 --cpu 60  # 再叠一个 CPU 硬限（整机 60%）
node scripts\rampartd.mjs attach --verbose                # 先看「到底按什么值生效」再决定
node scripts\rampartd.mjs status                          # 覆盖率、峰值、守夜进程还活着吗
node scripts\rampartd.mjs release                         # 释放（关句柄即撤，不杀 DSH）
```

**默认值的三级回落：命令行 → patch → 推导值。**

| 项 | 命令行 | patch 字段 | 都没写时 |
|---|---|---|---|
| 内存硬顶 | `--memory` | `hardCapMemoryMb` | 总内存 55%（下限 3072） |
| CPU 硬限 | `--cpu` | `hardCapCpuPercent` | 不设 |
| 重扫间隔 | `--refresh` | `hardCapRefreshMs` | 3000 ms |

> **命令行写错不会变成「悄悄用错误的默认值」。** `--cpu abc` / `--refresh abc`
> 这类非数字会被当作「没传」，按三级回落到 patch 或推导值，并在 `--verbose` 里写明。
> 这条是补上去的：早先 `Number('abc')` 得到 `NaN`，`--refresh NaN` 让
> `setInterval(fn, NaN)` 变成 **1 ms**（每秒千次全表枚举，守墙的进程自己成了负载源），
> `--cpu NaN` 则让 `CpuRate=0` —— 内核按 1‰ 处理，表现是「DSH 突然极慢」而不是报错。

> **`--cpu 0` 与「不传 `--cpu`」不是一回事。** 不传 = 不调用 `SetInformationJobObject`，
> 完全不设 CPU 限；`0` 会被夹到 1%，那是**把 DSH 冻住**。所以 CPU 的下限是 1，
> 「关闭」只能靠不传。`cpuRateBuffer` 里也留了同样的夹子。

它必须是一个**独立进程**、而不是插件自己建 Job，理由只有一条但足够：

> **Job 的限额跟着句柄走。** 句柄在，墙在；最后一个句柄关掉，墙立刻消失（实测见
> `scripts/probe-job-release.mjs`）。插件跑在 DSH 里，一 HMR 重载句柄就没了 ——
> 于是墙会在「你正在调参」的瞬间消失又出现，而面板还在显示「已保护」。

三条实现上的硬规则（每条都是踩出来的）：

- **不设 `KILL_ON_JOB_CLOSE`**：守夜进程崩了只该丢限额，不该顺手杀光整棵树。
- **守夜进程自己绝不 join 这个 Job**：Windows 的 Job 嵌套按**父子层级**成立。
  一旦它先进 Job，新 Job 就成了它原 Job 的子 Job，目标树（还在父 Job 里）就**再也塞不进来**，
  `AssignProcessToJobObject` 返回 `ERROR_ACCESS_DENIED(5)` —— 与「没权限」同一个错误码，
  极易误诊。它只持句柄，覆盖率靠目标树自己在 Job 内实现。
- **`release` 必须自己等进程死透再删状态文件**：Windows 的 `process.kill()` 是
  `TerminateProcess`，目标的信号处理器与 `exit` 钩子都不会执行。提前删文件的话，
  宽限期里守夜进程的下一轮心跳又会把它写回来，留下一条「心跳还新鲜」的假绿。

`status` 的输出与面板上那一行读的是同一份文件 `<profile>/rampart.hardcap.json`：
心跳超过 `staleAfterMs` 没更新就判 `stale`，面板换成示警色并写明「守夜进程可能已退出」。
覆盖率报的是**分数**（`covered/total`）而不是「已覆盖」—— 新进程还没轮到下一轮重扫时，
一个笼统的「已覆盖」就是在撒谎。

### 一个必须说清的实测结论：事后 attach 对 Electron 只能盖住个位数

> **`rampartd attach` 在真实的 DSH（Electron）上覆盖率只有 1/17 ≈ 6%，其余全是
> `assign-failed(5)`。** 这不是 bug，是 Chromium 的沙箱结构决定的：
> 每个 renderer / GPU / utility 子进程都被放进**自己的 Job**，而那些 Job 不允许再被
> 套进别人的 Job。而 renderer 才是吃内存的那一群，主进程通常只有几百 MB。
>
> 取证：`npm run probe:attach-coverage`（会读当前状态文件，逐个报「在任意 Job 里吗」）。

所以对**已经在跑的** DSH 事后附加，正确的预期是：

| 场景 | 硬顶有效吗 |
|---|---|
| `attach` 到正在运行的 DSH | **只有根进程**。已在跑的 renderer 一个都进不来 |
| 根进程加入之后，DSH 新 spawn 的子进程 | 会继承（但 Chromium 的子进程几乎都不是这个路径） |
| 用启动壳在建 Job 之后**再** spawn DSH | **有效**，整棵树一出生就在墙里（`scripts/verify-launcher-job.mjs` 覆盖） |

这也是面板把 `degraded`（覆盖率 < 80%）标红的原因：墙确实在，但它在墙外看着一大半
内存。**一个只盖住 6% 的硬顶如果显示成绿色，比不显示更危险。**

要真的限住整棵树，两条路：

1. **启动壳**（推荐）：**先建 Job 再 spawn**，整棵树从第一个进程起就在墙里 ——
   这条路实测有效（`scripts/verify-launcher-job.mjs` 覆盖，`npm run launch`）：

   ```powershell
   node scripts\launch.mjs --dry-run                 # 先看会施加多大的墙
   node scripts\launch.mjs --cap 12000               # 以 12 GB 硬顶启动 DSH
   node scripts\launch.mjs --cap-percent 55 --low-priority
   ```

   > **代价要说清**：DSH 必须**从启动壳启动**。已经在跑的那份实例不会被追加上限，
   > 你需要先退出它再从启动壳进。这是「创建时施加」的固有限制，不是实现偷懒。

2. **给 renderer 单独设限**：Chromium 有自己的内存策略（`--js-flags=--max-old-space-size`），
   那是 DSH 那侧的事，本插件不接管。

## 重活停手线（`heavyMinFreeMb`）

**它是一条阈值，不是占用的内存，也不是保证。** 系统真实可用物理内存 ≤ 它时，暂停会拉本地子进程 / 扇出并发的重活（默认 `pwsh`、`bash`、`shell`、`workflow`、`subagent`、`subagent_fork`）。`read` / `write` / `edit` / `grep` 等轻活，以及 `web_fetch` / `web_search` 这类网络工具，不受这条线影响。

默认 **1800 MB**。滑杆越往右 = 越保守 = 更容易停重活；越往左 = 越少打扰。`0` 关闭物理这条线（提交内存阈值仍在）。

### 一个阈值，不再有第二层「预占」

0.5.0 起只有 `heavyMinFreeMb` 一个物理阈值。升级时旧配置自动迁移：

- 同时写了旧 `criticalFreeMemoryMb` 和 `reserveMemoryMb`：取 **max**，因为那才是旧版真正生效的拦截线；
- 只写旧 `criticalFreeMemoryMb`：以它为准；
- 显式写了 `heavyMinFreeMb`：新字段优先，旧字段被忽略；
- 什么都没写：默认 1800（旧版默认 `critical` 1024 与 `reserve` 1024 的 `max` 是 1024，但旧版 `reserve` 实际没有抬高线；新默认取当时用户机器上真实生效的 1800，保证升级后行为不突然放宽）。

旧的「预占」概念在面板和工具输出里已移除：不再把空闲切成「重活可用 / 留给轻活」，`availPhysMb` 就是系统真实可用，分段条也只画真实占用。拒绝文案会说清是物理停手线、提交阈值还是 CPU 触发，并写明「不是 OOM 保证」。

> 历史事故（0.3.0）：把「可用物理 − 预占」再套没变过的 critical，实际拦截线成了两者相加；0.3.1 改为 `max`，0.5.0 直接合并成一个字段，从根上消除两个数相加或互相覆盖的可能。

### 主机制是预算 / 并发，停手线只是最后兜底

`budgetMode: enforce` 时，重活先过并发、速率、等级三道预算闸：余量够就放行多条，不够就排队或拒绝；CPU 与内存按 `heavyCostMb` 换算并发额度。物理停手线仍然是 `critical` 的硬边界，不会因为预算看起来有余量就放行。

`observe` 只计算并显示预算/并发，不做预算拦截，但停手线照旧生效；`off` 完全跳过预算计算。

### 怎么调：面板上直接改，落盘失败不会假装成功

点开底栏读数条，最下方是**重活停手线**：一个滑杆 + 数字框 + 「保存」「重置」+「临时放行一次」。面板同时显示**系统真实可用**与这条线，避免把阈值误读成「已占用」。

- 保存 = 先写 `<profile>/rampart.reserve.json`，成功后才改内存里的生效值；写盘失败返回 500，界面明确显示「保存失败」，护栏保持旧值。**不会出现「当前生效、重启丢失」的假成功。**
- 重置 = 删掉用户覆盖，回落到 patch 里的 `heavyMinFreeMb` 基线。
- 「临时放行一次」= 只让下一次重活越过停手线一次（预算/并发/速率仍照常判定），不改停手线、不落盘；用完即失效。

接口：`POST /rampart/api/stop`，body `{"heavyMinFreeMb": 2048}`；`DELETE /rampart/api/stop` 重置；`POST /rampart/api/allow-once` 临时放行。`GET` 一律 405，全部走与读数同一道 `connection` 围栏。固定天花板 8192 MB。

旧版本写出的覆盖文件（`reserveMemoryMb`）仍能读入并迁移；新写入用 `heavyMinFreeMb`。

## 分级依据（内存分级 + enforce 下的合成等级）

`gradeOf()` 只读四个内存阈值，**CPU 不参与任何判定**：

| 输入 | 参与分级？ | 用在哪 |
|---|---|---|
| 可用物理内存 | ✅ | `warnFreeMemoryMb` / `heavyMinFreeMb` |
| 可用提交内存 | ✅ | `warnCommitMb` / `criticalCommitMb` |
| 整机 CPU 占比 | enforce 时 ✅ | `cpuWarnPercent` / `cpuCriticalPercent` 进入 `combinedGrade`，并收窄并发 |
| DSH 进程树 CPU | enforce 时 ✅ | `dshCpuPercent` 进入 `combinedGrade`，并收窄并发 |

`off` / `observe` 下 CPU 只显示不参与准入；`enforce`（默认）下内存、CPU 取最差作为资源等级，
再由并发闸决定放几条；趋势只进入风险等级/优先级和读数提示，不单独拒绝。CPU 高不会直接杀进程，它只是让新重活收窄或排队。

**为什么默认值这么保守**：本机实测物理 32 GB、可用长期 2.7~3.3 GB（约 9%），提交内存同量级。
误拦一条重活只是慢一点；漏拦一次重活是整机卡死。所以宁可早拦。

**但装的时候一定要按本机实测重定阈值。** 实测教训（详见 `deploy-desktop.md`）：
第一版用 `warnCommitMb: 4096` 装上去，`delayedCalls` 一路涨——因为这台机器**每一个**
采样点的可用提交都在 4 GB 以下，那不是「压力大」，那是正常水位。
改成低于实测最小值（2200）后，才只在真异常时才响。

调参口诀：**阈值要压在「常态低谷」之下**，留 1 GB 左右的余量给真正的突发。

**为什么「轻工具永不拦」**：压力大时更不该阻止模型 `read`/`grep`/`write`/`todo_write` —— 收尾、汇报、保存状态都是轻活。
