<div align="center">
  <img src="https://raw.githubusercontent.com/tataCrayon/dsh-rampart/master/assets/icon-180.png" width="96" alt="dsh-rampart">
  <h1>dsh-rampart</h1>
  <b>给 DSH 做机器资源管理，不让它因为资源不足或用量失控而崩。</b><br /><br />
  <a href="https://www.npmjs.com/package/dsh-rampart"><img alt="npm version" src="https://img.shields.io/npm/v/dsh-rampart" /></a>
  <a href="https://www.npmjs.com/package/dsh-rampart"><img alt="npm downloads" src="https://img.shields.io/npm/dm/dsh-rampart" /></a>
  <a href="https://opensource.org/licenses/MIT"><img alt="License: MIT" src="https://img.shields.io/badge/License-MIT-yellow.svg" /></a>
  <img alt="Supported DSH versions: 0.2.1-rc.1+" src="https://img.shields.io/badge/DSH-%3E%3D0.2.1--rc.1-4d6bfe" />
  <img alt="Windows" src="https://img.shields.io/badge/platform-Windows-0078d4" />
</div>

> DSH 一个任务能起 10 个工具调用、8 个子代理。这两个数字写在配置里，跟机器还剩多少内存没有关系。
> 内存不够的时候它不会自己减速，会继续发下一批，直到整机开始换页、窗口点不动，或者进程直接退出。

这个插件的目标很具体：**不让 DSH 因为资源不足或用量失控而崩掉。** 做法是把它用多少，
从写死的常量换成由机器剩多少决定。管三样东西，可用物理内存、可用提交内存、DSH 整树的 CPU 占用，
每一样都有分级阈值，越过就开始降速和拦活，不等整机掉进红色。

```powershell
dsh plugin --profile web add dsh-rampart
```

<div align="center">
  <img src="https://raw.githubusercontent.com/tataCrayon/dsh-rampart/master/docs/screenshots/panel-light.png" alt="底栏读数条与展开的面板，整机内存按 DSH / 其他已用 / 空闲分段" width="560">
  <br />
  <sub>这是真 web 实例里截的，脚本在 <code>scripts/shot-live-pill.mjs</code></sub>
</div>

---

## 目标

一件事，**让 DSH 不因为资源问题崩掉**。崩法有两种，方向相反。

一种是**资源不足**。机器上还有别的程序在跑，可用内存本来就不多，DSH 按自己的常量照常扇出，
把仅剩的余量也吃掉，然后整机换页、窗口点不动。

另一种是**过量使用**。机器本来很宽裕，但 DSH 一次拉起 8 个子代理加十几个 `pwsh`，
自己把自己撑死。这种情况跟机器大小无关，32 GB 的机器一样会撞上。

两种情况的表现不同，修法却是同一个：**把「用多少」这个决定权从写死的常量挪到实测余量上。**

## 它管什么

管三样资源，每一样都有明确的阈值和对应的动作。

| 资源 | 采什么 | 默认阈值 | 越线做什么 |
|---|---|---|---|
| 可用物理内存 | `GlobalMemoryStatusEx` 的 `ullAvailPhys` | `warnFreeMemoryMb`（2048）分级；`heavyMinFreeMb`（1800）是**重活停手线**：真实可用 ≤ 它时暂停重活 | 拦重活、收窄并发、降优先级 |
| 可用提交内存 | `ullAvailPageFile` | `warnCommitMb` / `criticalCommitMb` | 同上，专门兜住「物理内存看着够、提交已经满了」 |
| DSH 整树 CPU | `GetSystemTimes` 差分，按整机百分比 | `cpuWarnPercent` 70、`cpuCriticalPercent` 85 | 收窄并发、限速 |

提交内存这一项容易被忽略，因为 Windows 上物理内存和提交限额是两套账。这台开发机现在的情况
（`Win32_OperatingSystem` 实测）是物理 31.6 GB、可用 3.7 GB，提交上限 59.9 GB（物理加 28.3 GB
页面文件）、可用 10.1 GB。两个可用数差了三倍，只看物理内存的话读数会很宽松，
然后进程在提交分配上先失败。反过来页面文件配得小的机器，提交会先见底，那时候物理还剩一大截。

还能再往上加一层预算，说清「DSH 最多用多少」：`dshMemoryCapMb` 管 DSH 进程树的提交内存，
`dshCpuPercent` 管 DSH 占整机 CPU 的比例。两个都填 0 就按系统余量推导。

### 并发条数按余量算，不按常量

DSH 的并发上限是两个常量（`maxParallelToolCalls` 默认 10、`maxActiveSubagents` 默认 8）。
插件每隔 `sampleIntervalMs` 采一次数据，算出此刻还能放几条重活

```
可用条数 = min(maxConcurrency, max(minConcurrency, (DSH 内存预算余量 - headroomFloorMb) ÷ heavyCostMb), CPU 允许条数)
```

算出来是 0 就不再放新重活，是 2 就只放 2 条。已经在跑的不管，也不会去抢占。

`maxConcurrency` 默认取 4，比 DSH 自己的 10 保守很多。理由是 10 条并行重活在这台机器上
就是崩溃配方，而 4 条已经能把这个量级的 I/O 跑满。`heavyCostMb` 默认 512，因为一条 `pwsh`
起 node 再拉构建的真实峰值就在这个量级。这两个数是工程判断，不是精确记账，
要的是「再来一条会不会顶穿」，不是「现在到底用了多少字节」。

### 越线之前就开始降，不等崩

等级分两层：**资源等级** = 内存 / CPU 取最差（决定并发与拒绝）；**风险等级** = 资源等级再并入趋势，只用于优先级让位和读数提示。趋势单独变快不等于资源见底，不会单独拒绝重活。

| 等级 | 触发 | 并发 | 速率 | 其他 |
|---|---|---|---|---|
| `normal` | 余量充足 | 满额 `maxConcurrency` | 不限 | 正常优先级 |
| `warn` | 整机 CPU 到 `cpuWarnPercent`（默认 70），或 DSH 自己吃掉 CPU 预算的八成 | CPU 渐紧时收到一半 | `warnRatePerSec`，默认每秒 2 条 | 进程降到 `BELOW_NORMAL`，每次调用加 400 ms |
| `critical` | 内存 / CPU 越过临界阈值 | 0，新重活全部拒绝 | 0，只留保命集合 | 不加延迟，直接拒 |

取最差而不是加权，因为这三条各自都足以把机器搞死。内存还剩 4 GB 但 CPU 已经 95%，
此刻再起 8 个 node 就是压垮它；内存掉得飞快但绝对值还没越线，此刻放行重活等于等它撞墙。

`warn` 这一档主要靠限速和让位，内存余量充足、只是 CPU 转得紧的时候并发本来就该照放。
CPU 被打满是慢，内存被打满是死，两者的代价差一个数量级，不该用同一档处理。

除了并发还有速率，因为并发管不了「一分钟内起了一百条短命 `pwsh`」。每个只活 200 毫秒，
并发度永远不超限，加起来照样能把磁盘和 CPU 磨穿。触到速率线的那一条被拒，拒绝里带上还要等多少毫秒，
模型照着等就能重试，不会一直撞墙。

趋势预判是单独的一条风险信号。绝对值还没越线、但可用内存或 DSH 整树提交量下降得够快时，它会把风险等级抬到 warn/critical 并让优先级让位；**它不单独拒绝或排队重活**，拒绝仍看资源等级与预算/并发。
现场证据是一次 `read_image` 让 prompt 涨了 589,542 tokens，对应内存在同一秒内就抬上去了，
而等级判定的迟滞要连续 3 次采样，5 秒一轮就是 10 到 15 秒。增长早就完成，护栏才刚确认越线。

### 保命集合永远放行

内存见底的时候，用户最常做的事是让模型停下来汇报。如果 `read`、`write`、`todo_write`
也被同一个闸门拦住，模型连「还剩哪些没做完」都写不出来，这次任务的中间结果就彻底丢了。

所以 `read` / `grep` / `glob` / `write` / `edit` / `todo_write` / `list_agents` / `send_message` /
`ask_user_question` / `interrupt_agent` / `resource_guard` 这 11 个工具在任何等级下都短路放行，
不进任何判定、不排队、不限速。护栏的职责是让 harness 降级，不是让它闭嘴。

`interrupt_agent` 在里面是有意的，压力大时取消子代理是降压动作，拦它等于不让人灭火。
`resource_guard` 也在，模型被拦之后要能读到被拦的原因，那个工具不能被自己的护栏拦。

### 谁吃的内存，界面上有

任务管理器说还有 3 GB，DSH 说内存不足，这两句话可以都不假，因为 DSH 自己（Electron 的 renderer）
也在这台机器上。没有分段数据，调什么参数都是猜。

底栏那条读数点开后画一根占比条，整机已用 / 这里面 DSH 占了多少 / 还剩多少，共用一个分母。
数据由浏览器直接打宿主本地路由（`/rampart/api/stats`）取得，不进模型上下文，不消耗 token。

### 撞上内核硬顶时留了退路

Windows 的内存硬顶撞上时没有可捕获的异常，Node 只吐一句 `FATAL ERROR` 然后退出码 134，
事后没有日志能告诉你在第几个子代理上撞的。所以软层的阈值永远压在硬顶下面，
另外留了一个 `rampart.safe` 逃逸文件，出问题建一下就能让所有强制路径停手，只留读数。

---

## 装上之后的行为差别

同一个任务（扇出 8 个子代理），装上之前和之后会差成什么样

| 时刻 | 没有护栏 | `budgetMode: enforce` |
|---|---|---|
| 起第 1 个，可用内存 4.0 GB | 发 | 发，额度 4 |
| 起第 3 个，可用内存 1.2 GB | 发 | 额度收到 **2**（余量 ÷ `heavyCostMb`），第 3、4 个排队 |
| 可用内存 700 MB | 继续发 | 新重活**被拒**，模型收到一句人话说明为什么不能跑 |
| 可用内存 300 MB | 整机换页，窗口点不动 | 重活额度 **0**，但 `read`/`write`/`todo_write` 照常，模型能收尾并汇报 |
| 结果 | 会话丢失，中间结果全没了 | 已完成部分保住，模型能说清剩下几个没跑 |

拒绝的时候要给出可操作的信息，不能只抛一个空错误。模型收到的是当前读数、拦截线、
以及该调哪个参数，它才能改成做轻活。

<sub>表里的读数是示意值，额度换算规则见 [`docs/CONFIG.md`](https://github.com/tataCrayon/dsh-rampart/blob/master/docs/CONFIG.md)，
真实数值随机器、`dshMemoryCapMb`、`heavyCostMb` 变化。</sub>

---

## 装法

```powershell
dsh plugin --profile web add dsh-rampart
```

已发布到 npm，`npm view dsh-rampart version` → `0.5.1`。

**不想走 npm**（或内网隔离的机器）可以用 GitHub Release 的 tarball，装的是同一份东西
（`shasum` 与 registry 上的 `dist.shasum` 逐位一致）：

```powershell
dsh plugin --profile web add https://github.com/tataCrayon/dsh-rampart/releases/download/v0.5.1/dsh-rampart.tgz
```

> **别用 `add github:tataCrayon/dsh-rampart`。** npm 会把它解析成 `ssh://git@github.com/...`，
> 没配 GitHub SSH 密钥的人直接 `Permission denied (publickey)`。上面两条都走 HTTPS，不需要任何凭证。

> ⚠️ 与 npm 上已存在的 `dsh-resource-guard`（另一个作者的本地模型内存信号量插件）**不是同一个东西**。
> 本插件原名就是那个，为避让而改名。

<details>
<summary><b>刚发的新版装到旧版？（pnpm 的 24 小时冷却期，点开）</b></summary>

**现象**：`npm view dsh-rampart version` 说 `0.5.1`，但 `dsh plugin add dsh-rampart`
装进去的是 `0.4.3`（或者更早）。

**这不是插件的问题，也不是 registry 没更新。** 是 pnpm 的供应链保护 `minimumReleaseAge`。
默认 1440 分钟（24 小时），刚发布的版本先不进候选集，给撤回和投毒留一个观察窗。
`npm install` 没有这个逻辑，所以同一个包在两种包管理器下行为不同。

它拦的是**解析**，不只是「挑 latest」，所以 `^0.5.1` 范围重装也会停在旧版。三个办法：

```powershell
# A. 钉死版本号（最直接，不动任何全局设置）
dsh plugin --profile web add dsh-rampart@0.5.1
```

```yaml
# B. 只给这一个包开豁免（改 profile 的 pnpm-workspace.yaml）
#    比关掉整条冷却期安全得多，别的包照旧守着那 24 小时
packages:
  - .
minimumReleaseAgeExclude:
  - dsh-rampart
```

```yaml
# C. 彻底关掉冷却期（同样改 pnpm-workspace.yaml）
#    慎用，对所有包都放弃那 24 小时的观察窗
minimumReleaseAge: 0
```

**或者什么都不做，等满 24 小时。** 冷却期按包的 `time` 字段算，从该版本发布那一刻起
24 小时后自动可装（`npm view dsh-rampart time.<版本>` 查发布时刻）。

想在不装任何东西的前提下自查，用 `pnpm install --lockfile-only` 后看 `pnpm-lock.yaml` 里的
`version:` 那一行。注意 `pnpm add --dry-run` 不存在（打印 usage 后 exit 2），
`pnpm outdated` 也不受冷却期影响，两个都不能当判据。

详细的排除过程见 [`docs/PITFALLS.md`](https://github.com/tataCrayon/dsh-rampart/blob/master/docs/PITFALLS.md)。

</details>

---

## 快速开始

默认配置就能用：`budgetMode` 默认是 `enforce`，预算 / 并发 / 速率是主机制，停手线是最后兜底。想显式调整，改 profile 的
`cordis.patch.yml`：

```yaml
- id: rampart
  name: 'dsh-rampart'
  config:
    budgetMode: enforce          # 默认；observe（只算不拦）/ off（只看停手线）为降级档
    dshMemoryCapMb: 8192         # DSH 最多吃 8 GB，填 0 表示按系统余量推导
    dshCpuPercent: 60            # DSH 最多占整机 60% CPU，填 0 表示不按自己占比判定
```

保存即生效，HMR 大约 2 秒重组，不用重启。

> 建议先跑 `observe` 两天再切 `enforce`。它会显示全部读数但不启用新的拦截路径，
> 你可以先看看自己的 `DSH 预算` 平时用到几成，才不会一上来就天天被拦。
> 全部字段与调参依据见 [`docs/CONFIG.md`](https://github.com/tataCrayon/dsh-rampart/blob/master/docs/CONFIG.md)。

---

## 三层能力

资源管理的目标只有一个，就是不让机器因为资源不够而崩。三者是一个梯子，从「还能纠正」到「已经没救」。

| 层 | 干什么 | 在哪 | 默认 |
|---|---|---|---|
| **插件**（软，可纠正） | 采样可用内存和整树 CPU，分 normal / warn / critical，降优先级、拦重活、按预算收窄并发与速率、给模型读数据 | `lib/` | `budgetMode: enforce` |
| **启动壳**（硬，启动时施加） | 给整棵 Electron 进程树套 Job Object 内存硬顶，撞上就被内核拒绝 | `scripts/launch.mjs` | 不用就不生效 |
| **`rampartd`**（硬，可事后附加） | 给已经在跑的整树附加内存和 CPU 硬顶，句柄一关即撤，不杀 DSH | `scripts/rampartd.mjs` | 关 |

软层默认开、硬层默认关。软层调错了最多多拦几条，一步能调回来；硬层撞上了就是不可捕获的退出，
没有纠正机会。所以硬顶必须由你亲手决定。

硬层的价值在于它管得住「软层来不及管」的那一段。软层每 `sampleIntervalMs`（默认 5 秒）采一次，
中间这几秒里一个工具可以把内存一口气拉走好几 GB。硬顶由内核执行，不依赖采样周期。

---

## 能力边界

下面这些它做不到，碰到这些场景别指望它。

1. **不能给宿主加内存硬顶。** Job Object 的限额一旦附加就无法解除（Windows 没有把进程移出 Job 的 API）。
   给 Electron 自己套上限等于把它永久锁在那个上限里。硬顶只能由启动壳在创建时施加。
2. **不能抢占已经跑飞的工具。** `tools/pre-execute` 只能在调用前拒绝，已经在跑的 `pwsh`
   只能靠 `freeze()`（`NtSuspendProcess`，可逆冻结）或用户取消。
3. **撞上硬顶是杀进程，不是返回错误。** Node 表现是 `FATAL ERROR` 加退出码 134，
   拿不到可捕获的异常。所以软层阈值必须低于硬顶，撞上硬顶的一方没有纠正机会。
4. **`dshMemoryCapMb` 是准入上限，不是分配上限。** 它做到「余量不够就不再发起重活」，
   做不到「内核拒绝分配」。要内核真的拒绝，仍只能靠启动壳的 Job 硬顶。
5. **CPU 只做准入，不做节流。** 它决定还发不发新重活，不限制已经在跑的重活用多少核。
   CPU 被打满是慢，内存被打满是死，两个代价不一样。
6. **不是安全边界。** 不防恶意进程，也不防 DSH 之外的软件吃内存。

剩下的 5 条（读数延迟有多大、「释放内存」到底释放了什么、`heavyMinFreeMb` 为什么不是占用的内存）
见 [`docs/LIMITS.md`](https://github.com/tataCrayon/dsh-rampart/blob/master/docs/LIMITS.md)。

---

## 实测数据

下面这些数字都在本机跑出来，命令附在后面，可以自己复现。

| 项 | 结果 |
|---|---|
| 单元 / 集成测试 | **241 条全绿**（14 个文件） |
| 热路径开销 | 门禁判定中位 **3.0~4.1 µs**；整树采样 **8.4~9.2 ms**（410~428 进程，同一天跑两次差 10%） |
| 可靠性浸泡 | 7000 次调用 heap 增长 **0.1 MB**；200 个并发门禁全部放行、`denied=0` |
| Win32 真机探针 | Job 整树硬顶真的会拒绝分配，且不污染父进程 |
| Job CPU 限额 | 限额 1% 实测 **0.301×**，验证单位是「整机百分比」而非单核 |
| 真 DSH profile | 插件按包名挂载、`pwsh` 被拒、错误码 `RESOURCE_GUARD_DENIED`、副作用未发生 |
| 底栏读数条 | 真 web 服务：`/rampart/api/stats` 200、GC 回收 66.7 MB、无 cookie 403 |

```powershell
npm test          # ℹ tests 241   ℹ pass 241   ℹ fail 0
npm run bench     # 热路径基准
npm run soak      # 泄漏与并发浸泡
```

完整输出、判定口径、以及每个数字的口径分析见 [`docs/EVIDENCE.md`](https://github.com/tataCrayon/dsh-rampart/blob/master/docs/EVIDENCE.md)。

---

## 重活名单

默认名单是 `pwsh / bash / shell / workflow / subagent / subagent_fork / send_message / job_*`，
判断标准是会不会拉本地子进程或扇出并发。`web_fetch` / `web_search` 默认**不算**重活（网络工具不跟 `pwsh` 一起停）；
`job_*` 里的只读查询在 0.5.0 仍是既定模式，可按需覆盖。如果你的常用流程里有某个被误伤，在 patch 里覆盖：

```yaml
- id: rampart
  name: 'dsh-rampart'
  config:
    heavyTools: ['pwsh', 'bash']
    heavyPatterns: []
```

`interrupt_agent` 故意不在名单里，压力大时取消子代理是降压动作，不该被拦。

---

## 文档

| 文档 | 里面有什么 |
|---|---|
| [`docs/CONFIG.md`](https://github.com/tataCrayon/dsh-rampart/blob/master/docs/CONFIG.md) | 全部配置字段、默认值、每个旋钮该往哪调 |
| [`docs/LIMITS.md`](https://github.com/tataCrayon/dsh-rampart/blob/master/docs/LIMITS.md) | 11 条能力边界与背后的取舍理由 |
| [`docs/UI.md`](https://github.com/tataCrayon/dsh-rampart/blob/master/docs/UI.md) | 读数条与面板怎么实现，位置语义、分段占比、浏览器数据通路 |
| [`docs/MODEL-VIEW.md`](https://github.com/tataCrayon/dsh-rampart/blob/master/docs/MODEL-VIEW.md) | 被拦时模型收到什么，`resource_guard` 返回的每个字段怎么读 |
| [`docs/EVIDENCE.md`](https://github.com/tataCrayon/dsh-rampart/blob/master/docs/EVIDENCE.md) | 全部实测输出，单测、基准、浸泡、Win32 探针、端到端 |
| [`docs/PITFALLS.md`](https://github.com/tataCrayon/dsh-rampart/blob/master/docs/PITFALLS.md) | 37 个坑的现象与真相，含 Windows Job、层叠上下文、pnpm 冷却期 |
| [`docs/RATIONALE.md`](https://github.com/tataCrayon/dsh-rampart/blob/master/docs/RATIONALE.md) | 为什么不用现成的，内置 304 个包加社区 7723 条逐条查证 |
| [`docs/DEVELOPMENT.md`](https://github.com/tataCrayon/dsh-rampart/blob/master/docs/DEVELOPMENT.md) | 从源码安装、跑真机验收、挂启动壳 |
| [`docs/PROJECT-LAYOUT.md`](https://github.com/tataCrayon/dsh-rampart/blob/master/docs/PROJECT-LAYOUT.md) | 每个文件的职责，哪些随包发布 |
| [`PUBLISHING.md`](https://github.com/tataCrayon/dsh-rampart/blob/master/PUBLISHING.md) | 发布流程、npm token 实操记录（给维护者） |

---

## 环境要求

- **Windows**。依赖 Win32 的 `GlobalMemoryStatusEx` / Job Object / `GetSystemTimes`，
  非 Windows 平台会退化为纯观测模式，`win32: false` 如实报告。
- Node **>= 20**，DSH **>= 0.2.1-rc.1**（只设下界，不设上限；0.3、0.4 及更新版本都应能装）。

---

<div align="center">
  <sub>MIT License · <a href="https://github.com/tataCrayon/dsh-rampart/issues">Issues</a> · <a href="https://github.com/tataCrayon/dsh-rampart">GitHub</a></sub>
</div>
