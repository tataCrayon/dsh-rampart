# 配置参考

> [README](../README.md) · [为什么要自己写](./RATIONALE.md) · 配置参考 · [模型视角](./MODEL-VIEW.md) · [读数条与面板](./UI.md) · [能力边界](./LIMITS.md) · [实测证据](./EVIDENCE.md) · [踩过的坑](./PITFALLS.md) · [目录](./PROJECT-LAYOUT.md) · [从源码安装](./DEVELOPMENT.md)

全部字段、默认值与调参依据。**只想让它跑起来不用读这一份** —— README 的「快速开始」给了最小可用配置。

---

只能写在 patch 的 `config` 里（`Config` 自己实现 StandardSchemaV1，没有 schemastery 的表单渲染）。
全部字段与默认值见 `lib/config.js`，最常改的是四个阈值：

| 字段 | 默认 | 含义 |
|---|---|---|
| `warnFreeMemoryMb` | 2048 | 可用物理内存低于此值进入 warn（只降速 + 提醒） |
| `criticalFreeMemoryMb` | 1024 | 低于此值进入 critical（**拦**重活） |
| `warnCommitMb` | 3072 | 可用提交内存低于此值进入 warn；`0` 关闭该项 |
| `criticalCommitMb` | 1536 | 低于此值进入 critical；`0` 关闭该项 |
| `reserveMemoryMb` | 1024 | **给轻活留的水位线**：重活拦截线抬到 `max(criticalFreeMemoryMb, 该值)`；`0` 关闭 |
| `priority` | `on-pressure` | 压力到 warn 才降优先级，解除即恢复；可选 `below-normal`（启动即降）/ `unchanged` |
| `limitCores` | 0 | 钉住核数；0 = 不动亲和性 |
| `heavyTools` | pwsh/bash/shell/workflow/subagent/subagent_fork/send_message/web_fetch/web_search | 精确名单 |
| `heavyPatterns` | `['job_*']` | 通配名单 |
| `showStatusPill` | `true` | 是否挂输入框下方的读数条 + `/rampart/api/*` 路由 |
| `statusPillIntervalMs` | 2000 | 读数条轮询间隔；低于 500 会被夹到 500 |

## 预算层（0.4.0）

上面那张表是**水位线**，下面这张才是「上限」。用户只需要理解两个数：

```yaml
- id: rampart
  name: 'dsh-rampart'
  config:
    budgetMode: enforce          # off（0.3.x 行为）/ observe（只算不拦）/ enforce
    dshMemoryCapMb: 8192         # DSH 最多吃 8 GB；0 = 按系统余量推导
    dshCpuPercent: 60            # DSH 最多占整机 60% CPU；0 = 不按自己占比判定
```

| 字段 | 默认 | 含义 |
|---|---|---|
| `budgetMode` | `off` | `off` = 0.3.x 行为；`observe` = 算并显示但不拦；`enforce` = 真拦 |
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
（原因见下面「为什么预算和并发没有滑杆」）。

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

### 从 `observe` 开始，别一上来就 `enforce`

`observe` 会让面板显示全部新读数，但**不启用新的拦截路径**。先开两天，看这两行：

- `DSH 预算`：你自己平时用到几成？读到 5000/6144 就说明 6 GB 定得太紧，`enforce` 会天天拦你；
- `重活并发`：说明行会写清「谁先到底」。三种可能，对策完全不同：
  - 「此刻是 CPU 侧先到底」→ 调 `dshCpuPercent` 或 `cpuCriticalPercent`
  - 「CPU 快吃满预算了，先收窄一半」→ 这是**渐紧**，通常等一会儿就恢复，不必改配置
  - 「此刻是内存侧先到底」→ 调 `dshMemoryCapMb`、`headroomFloorMb` 或 `heavyCostMb`

  **三者都不是「去动 `maxConcurrency`」** —— 它不是那一侧到底的成因，改它只会让治标的地方更糟。

读数看着舒服了再改 `budgetMode: enforce`。反过来（先 enforce 再看读数）的代价是：你会在一堆
本可以跑完的任务上收到 `RESOURCE_GUARD_DENIED`，然后怀疑护栏坏了。

> **`observe` 不等于关掉护栏。** 它只关掉**新的**那两条路（预算闸、并发闸），
> 0.3.x 的水位线照旧工作 —— 空闲掉到 `criticalFreeMemoryMb` 以下，重活照样被拦。
> 这个语义是刻意的：升级到 `observe` 不该悄悄拿走用户原本就有的保护。
> 想「只读数、完全不拦」用 `enabled: false`（仍然采样，面板照常显示）。
>
> **为什么预算和并发没有面板滑杆，只有预占有。** 预占调错了只是「多拦几条」，一步就能滑回来；
> 预算调小了会让 DSH **立刻**越线、`effective` 变成 0，而这个状态会持续到你把它改回去 ——
> 那时模型正在疯狂重试，面板也可能刷不出来。`maxConcurrency` 同理：它是「我允许它多激进」的
> 一个立场声明，不是「今天手痒想试个数」的旋钮。两者都请改 `cordis.patch.yml`。

### 为什么「预占」效果不好，预算能好

这是这次重做的**唯一理由**，值得写清楚。

预占（`reserveMemoryMb`）是一条**水位线**：它说「空闲掉到这里以下就停重活」。
问题在于它只在**已经快没内存**时才说话，而 DSH 把自己压死的过程从来不是这样的：

1. **涨得快，采样慢。** 现场证据（session-8365eeab）：一次 `read_image` 让 prompt 涨
   589,542 tokens，对应的内存抬升在同一秒内完成；而迟滞要「连续 3 次采样越线」，
   5 秒一轮就是 10~15 秒 —— 增长早就结束了，护栏才刚确认「确实越线」。
2. **它是整机口径，不是我们的口径。** `criticalFreeMemoryMb: 1800` 说的是「整机只剩
   1.8 GB 才收手」。DSH 自己已经吃到 7.6 GB / 8 GB 时，整机可能还有 4 GB 空闲
   （另 28 GB 被别人用着），水位线一句话都不说。
3. **只会说「不许」，不会说「少几条」。** 真实事故形态是「8 条并行 pwsh 各吃 500 MB」，
   预占对它的响应是「全部拒绝」，而正确响应是「只放 2 条」。前者让任务失败，
   后者只是慢。

0.4.0 补的正是这三条：**趋势**（在越线之前就发现）、**预算口径**（比的是我们自己）、
**并发与速率**（把「同时来多少」变成可调的量）。

### 合成等级：内存 / CPU / 趋势取最差

`combinedGrade = worst(memory, cpu, trend)`。为什么是取最差而不是加权：这三条各自
都足以把机器搞死，任何一条越线都该算数。加权平均会得出「内存 99% + CPU 5% = 中等」
这种结论，而内存 99% 那一条就足够让下一次分配失败。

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

## 预占额度（`reserveMemoryMb`）

**它不是一个字节都不许动的「内存池」，而是一条水位线：重活不得把可用物理用到这条线以下。**

要解决的真实问题很窄：**重活把最后一点内存吃光之后，模型连 `read`/`write`/汇报都做不了**。
所以「重活能不能跑」看的是两个数里的**较大者**：

```
重活拦截线 = max(criticalFreeMemoryMb, reserveMemoryMb)
```

系统还有 2.6 GB、线画在 2 GB 时，重活在 2.6 GB 照常放行；掉到 2 GB 才停，
剩下的那 2 GB 留给轻活。线画 2262 MB、critical 是 1800 时，以 2262 为准；
线画 1024 MB 时，以 critical 1800 为准。**两个参数不相加。**

> **这里修过一个真事故（0.3.0 → 0.3.1）。** 0.3.0 把「可用物理 − 预占」当成重活读数，
> 再拿去套**没变过的** `criticalFreeMemoryMb`，于是拦截线实际是 `1800 + 预占`。
> 线画 2262 MB 时，机器还剩 **4 GB** 就把所有 `pwsh` 拦了，连 `git status` 都跑不动。
> 更糟的是旋钮方向反了：预占本来是「我要给轻活留多少」，越往安全一侧拧可用性越差，
> 最后只能关掉它。0.3.1 起判定改用上面的 `max`，`availPhysMb` 退化为**展示**用的
> 「重活还能再吃多少」，而 `heavyDenyBelowMb` 才是真正的拦截线。

**线的上限是当前可用物理内存。** 线画在 5 GB 而机器只有 3.5 GB，等于宣布「此刻重活
已经越线」，读数还会显示一个根本不存在的数 —— 所以生效值被夹住，同时把「填的值」
与「上限」都报出来（见下面「怎么调」）。另有 8192 MB 固定天花板防手滑多打一位数。

三条边界必须说清：

1. **不动系统内存。** 它不是 `VirtualAlloc` 垫付，任务管理器里看不到任何变化。
   要让 DSH 真的少占内存，得用启动壳的 Job 硬顶（见「装法」）。
2. **只抬高「重活 critical 线」。** `grade`/`rawGrade`（整机压力等级、降优先级时机）
   仍按系统真实读数走，`warn` 线也不动。若整机等级也被预占抬高，底栏会长期报 warn，
   用户只会去调阈值把它压掉 —— 那预占就白加了。
3. **两条迟滞链各自独立。** 原始读数一条、重活读数一条（同一串采样，两份 `GradeTracker`）。
   共用一个 tracker 会互相清零连击：后台每 5 秒喂一次原始等级、每次 `gate` 再喂一次
   重活等级，只要两者不同级，`pending` 就被反复改写，`escalateSamples` 永远攒不满 ——
   症状是「开了预占之后 critical 再也不触发」。`reserveMemoryMb: 0` 时两条链输入完全相同，
   行为与引入预占之前一致。

调参经验：**线画在「轻活真正需要的那点」之上一点就够了，别再叠加 critical。**
本机实测轻活（读文件、写待办、跑一次 GC）峰值不到 300 MB。如果装完发现 `deniedCalls`
在不该拦的时候涨，先看 `heavyDenyBelowMb` 是多少 —— 它比预占值本身更能说明问题。

### 怎么调：面板上直接改，不用改配置

点开底栏读数条，面板最下方就是**预占线**：一个滑杆 + 一个数字框（精确到 MB）+
「保存」「重置」，并直接写出当前 `重活会在空闲 ≤ X 时被停`。改完点「保存」，
**下一轮采样（≤5 秒）就生效**，不需要重启、不需要改 patch、也不会重建护栏
（迟滞状态与被拦计数都保留）。

**上限就是你此刻的可用物理内存。** 面板会把当前值写成 `1.0 GB / 3.8 GB` 的样子，
滑杆的刻度也跟着它走 —— 空闲 1.7 GB 时滑杆就到 1.7 GB 为止。理由很直白：线画在
1.7 GB 就是「现在就不许重活再吃」，这仍然是个合法选择；但画到 2 GB 就说不通了，
那多出来的 0.3 GB 根本不存在。所以生效值被夹住，并把上限如实报出来。

> **注意上限里没有减 critical。** 它只是「当前空闲」，再受 8192 MB 固定天花板约束
> （`lib/pressure.js` 的 `reserveCeilingMb()`）。0.3.1 的面板文案一度写成
> 「空闲 − critical 阈值」，那是更早那版错误公式的残留：本机空闲 4.1 GB、critical
> 1.8 GB 时，文案说上限 2.3 GB，实际能填 4.1 GB —— 想调到 3 GB 的人会以为自己越界了。
> 现在文案与代码一致（有专门的单测守着，见 `test/client-contract.test.mjs`）。

面板同时会写出 `重活会在空闲 ≤ X 时被停`（= `heavyDenyBelowMb`）。**这个数才是
用户要判断的东西** —— 「预占填了 2 GB」本身不说明任何后果。

两层配置是分开的，优先级从低到高：

| 层 | 在哪 | 谁改 | 作用 |
|---|---|---|---|
| schema 默认 | `lib/config.js` | 插件作者 | 1024 |
| **基线** | profile 的 `cordis.patch.yml` 里 `reserveMemoryMb` | 部署/团队 | 这个 profile 的统一值 |
| **用户覆盖** | `<profile>/rampart.reserve.json` | 面板上的滑杆 | 这台机器现在想要的 |

「重置」= 删掉用户覆盖，回落到 patch 基线。这样面板调过之后改 patch 仍然有意义，
而 patch 重载也不会把用户在面板上的选择悄悄冲掉（覆盖值优先）。

> **存的是你填的值，不是夹过的值。** 空闲是浮动的：今天只剩 1.7 GB 时你填 2 GB，
> 存下来的是 2 GB，只是**此刻按 1.7 GB 生效**；等机器空下来，它自动用满 2 GB。
> 面板会明说「填的值超过当前空闲，实际按 X 生效」，不会让这个差额无声无息地消失。
> 读数里因此有三组数：`reserveMb`（生效）、`reserveConfiguredMb`（填的）、
> `reserveCeilingMb`（当前上限 = 空闲），外加 `heavyDenyBelowMb`
> （= `max(criticalFreeMemoryMb, reserveMb)`，真正决定「什么时候停」的那个数）。

> **为什么覆盖值不写回 `cordis.patch.yml`**：那样要重排注释与缩进，还得跟 DSH 自己的
> patch 写入抢同一个文件。一个护栏插件去改宿主的配置文件，出错面太大。独立一个
> 只装一个数字的小 JSON，坏了也只是「回到基线」，不会让 profile 起不来。
> 写盘是**原子替换**（`.tmp` + rename）：面板上的连点会频繁写，写一半被杀不能留下半个文件。

> **为什么「先改内存再落盘」**：没有 profile 目录的环境（`file://` 直挂、CLI 单文件）
> 里落盘会失败，但用户点的意图是「调预占」，不是「调并持久化」。所以先让改动生效，
> 落盘失败只写一条 warn，并在读数里如实给出 `reservePersisted: false`。

接口是 `POST /rampart/api/reserve`（`{"reserveMemoryMb": 2048}`）与
`DELETE /rampart/api/reserve`（重置）。两者都走与读数同一道 `connection` 围栏，
`GET` 一律 405 —— 否则一个跨站 `<img>` 就能改掉护栏的额度。

还有一道固定天花板 8192 MB：手滑把 1024 打成 102400 会让重活线永久高过空闲，
护栏之后就拦下一切重活，看起来像坏了。真实上限取「固定天花板」与「当前空闲」的较小值。

## 分级依据（只有内存，没有 CPU）

`gradeOf()` 只读四个内存阈值，**CPU 不参与任何判定**：

| 输入 | 参与分级？ | 用在哪 |
|---|---|---|
| 可用物理内存 | ✅ | `warnFreeMemoryMb` / `criticalFreeMemoryMb` |
| 可用提交内存 | ✅ | `warnCommitMb` / `criticalCommitMb` |
| 预占线 | ✅ | 只把**重活**的 critical 线抬到 `max(critical, reserve)`，见上节 |
| 整机 CPU 占比 | ❌ | 只画进读数条与面板 |
| DSH 进程树 CPU | ❌ | 只画进读数条与面板 |

这不是漏了，是刻意的：CPU 高只是慢，内存见底是整机进入换页风暴、连 shell 都拉不起来。
护栏要挡的是后者。Kubernetes 的节点压力驱逐也是同一个取舍 —— 宁可慢，不可死。
若确实要按 CPU 拦，把 `workflow` 之类的工具移出 `heavyTools` 名单是当前唯一的手段。

**为什么默认值这么保守**：本机实测物理 32 GB、可用长期 2.7~3.3 GB（约 9%），提交内存同量级。
误拦一条重活只是慢一点；漏拦一次重活是整机卡死。所以宁可早拦。

**但装的时候一定要按本机实测重定阈值。** 实测教训（详见 `deploy-desktop.md`）：
第一版用 `warnCommitMb: 4096` 装上去，`delayedCalls` 一路涨——因为这台机器**每一个**
采样点的可用提交都在 4 GB 以下，那不是「压力大」，那是正常水位。
改成低于实测最小值（2200）后，才只在真异常时才响。

调参口诀：**阈值要压在「常态低谷」之下**，留 1 GB 左右的余量给真正的突发。

**为什么「轻工具永不拦」**：压力大时更不该阻止模型 `read`/`grep`/`write`/`todo_write` —— 收尾、汇报、保存状态都是轻活。

