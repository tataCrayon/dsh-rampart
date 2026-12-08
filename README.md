<div align="center">
  <img src="https://raw.githubusercontent.com/tataCrayon/dsh-rampart/master/assets/icon-180.png" width="96" alt="dsh-rampart">
  <h1>dsh-rampart</h1>
  <b>让 DSH 知道自己用了这台机器多少 —— 并且在它把机器吃穿之前，先一步减速。</b><br /><br />
  <a href="https://www.npmjs.com/package/dsh-rampart"><img alt="npm version" src="https://img.shields.io/npm/v/dsh-rampart" /></a>
  <a href="https://www.npmjs.com/package/dsh-rampart"><img alt="npm downloads" src="https://img.shields.io/npm/dm/dsh-rampart" /></a>
  <a href="https://opensource.org/licenses/MIT"><img alt="License: MIT" src="https://img.shields.io/badge/License-MIT-yellow.svg" /></a>
  <img alt="Supported DSH versions: 0.2.1-rc.1+" src="https://img.shields.io/badge/DSH-0.2.1--rc.1%2B-4d6bfe" />
  <img alt="Windows" src="https://img.shields.io/badge/platform-Windows-0078d4" />
</div>

> **AI 编码助手最贵的崩法不是报错，是它把自己和你的电脑一起吃穿。**
> 你在等它干活，它在等内存，最后两边都没结果 —— 而且会话没了。

DSH 的并发是**固定值**：`maxParallelToolCalls` 默认 10、`maxActiveSubagents` 默认 8。
它不知道这台机器还剩多少内存，于是机器越紧张，它发得越欢。

这个插件补上那层缺失的反馈：**每轮采样，按实测余量决定还能再放几条重活**，
余量不够时拒掉下一批，而不是等整机掉进换页风暴。

```powershell
dsh plugin --profile web add dsh-rampart
```

<div align="center">
  <img src="https://raw.githubusercontent.com/tataCrayon/dsh-rampart/master/docs/screenshots/panel-light.png" alt="底栏读数条与展开的面板：整机内存按 DSH / 其他已用 / 预占 / 空闲分段" width="560">
  <br />
  <sub>底栏读数条点开就是这块面板 —— 整机被谁吃了，一眼看清。图由 <code>scripts/shot-live-pill.mjs</code> 在真 web 实例里截取</sub>
</div>

---

## 它解决的四个痛点

### 1. 跑到一半整台机器卡死，任务也没了

**症状**：一个任务里扇出 8 个子代理 + 十几个 `pwsh`，可用内存从 4 GB 掉到 200 MB，鼠标开始一顿一顿，
DSH 窗口点不动，最后要么白屏、要么 `FATAL ERROR` 退出。你丢的是一整轮已经跑完的中间结果。

**这道护栏做什么**：每轮采样算「还能再放几条重活」，把并发**动态收窄**到 0~4；
余量不够时不让新重活起跑，而不是等整机掉到红色。

### 2. 卡死的时候，连让它收尾都做不到

**症状**：内存真见底时你让模型「停一下、先汇报、把文件写出来」，它也做不到 ——
`read` / `write` 也被同一个闸门拦了。护栏比崩溃更早地杀死了这次任务。

**这道护栏做什么**：一份**保命集合**（`read` / `write` / `todo_write` / `interrupt_agent` / `resource_guard`）
在任何等级下都短路放行、零延迟。护栏的职责是让 harness **降级**，不是让它闭嘴。

### 3. 不知道到底是谁吃的

**症状**：DSH 说内存不足，任务管理器说还有 3 GB 空闲。是 DSH 自己（Electron 的 renderer）吃的，
还是你开的浏览器和 IDE？没有这个答案，调什么参数都是猜。

**这道护栏做什么**：输入框下方一条读数（`CPU 12% · DSH 1.2 GB`），点开是一根**分段占比条**：
「整机已用 / 这里面 DSH 占了多少 / 还剩多少」共用同一个分母。数据由浏览器直接打宿主本地路由取得，
**不进模型上下文、不花钱、不刷对话**。

### 4. 崩了就崩了，没有任何证据

**症状**：撞上内核硬顶时 Node 只吐一句 `FATAL ERROR: Committing semi space failed`，退出码 134，
**拿不到任何可捕获的异常**，没有任何日志告诉你是在第几个子代理上撞的。

**这道护栏做什么**：三层设防 —— 软预算（可纠正的拒绝）永远**低于**可选硬顶（不可纠正的杀进程）；
趋势预判在「绝对值还没越线但掉得飞快」时就提前收窄；还有一条 `rampart.safe` 逃逸文件，
出问题一条命令就能让强制全部停手。

---

## 装了之后会变成什么样

同一个任务（扇出 8 个子代理），装上之前 / 之后：

| 时刻 | 没有护栏 | `budgetMode: enforce` |
|---|---|---|
| 起第 1 个：可用内存 4.0 GB | 发 | 发，额度 4 |
| 起第 3 个：可用内存 1.2 GB | 发 | 额度收到 **2**（余量 ÷ `heavyCostMb`），第 3、4 个排队 |
| 可用内存 700 MB | 继续发 | 新重活**被拒**，模型收到一句人话：现在为什么不能跑 |
| 可用内存 300 MB | 整机换页，窗口点不动 | 重活额度 **0**；但 `read`/`write`/`todo_write` 照常，模型能收尾并汇报 |
| 结果 | 会话丢失，中间结果全没了 | 你拿到了已完成部分 + 一句「剩下 5 个没跑」 |

> 那个「一句人话」很重要：拒绝不是抛一个空错误，而是把**当前读数、拦截线、该调哪个参数**
> 一起给模型 —— 它才能改做轻活，而不是原地重试八遍。

<sub>表里的读数是示意值，额度换算规则见 [`docs/CONFIG.md`](https://github.com/tataCrayon/dsh-rampart/blob/master/docs/CONFIG.md)；
真实数值随机器、`dshMemoryCapMb`、`heavyCostMb` 变化。</sub>

---

## 装法

```powershell
dsh plugin --profile web add dsh-rampart
```

已发布到 npm，`npm view dsh-rampart version` → `0.4.2`。

**不想走 npm**（或内网隔离的机器）可以用 GitHub Release 的 tarball，装的是同一份东西
（`shasum` 与 registry 上的 `dist.shasum` 逐位一致）：

```powershell
dsh plugin --profile web add https://github.com/tataCrayon/dsh-rampart/releases/download/v0.4.2/dsh-rampart.tgz
```

> **别用 `add github:tataCrayon/dsh-rampart`。** npm 会把它解析成 `ssh://git@github.com/...`，
> 没配 GitHub SSH 密钥的人直接 `Permission denied (publickey)`。上面两条都走 HTTPS，不需要任何凭证。

> ⚠️ 与 npm 上已存在的 `dsh-resource-guard`（另一个作者的本地模型内存信号量插件）**不是同一个东西**。
> 本插件原名就是那个，为避让而改名。

<details>
<summary><b>刚发的新版装到旧版？（pnpm 的 24 小时冷却期，点开）</b></summary>

**现象**：`npm view dsh-rampart version` 说 `0.4.2`，但 `dsh plugin add dsh-rampart`
装进去的是 `0.4.1`（或者更早）。

**这不是插件的问题，也不是 registry 没更新。** 是 pnpm 的供应链保护 `minimumReleaseAge`：
默认 1440 分钟（24 小时），刚发布的版本先不进候选集，给撤回 / 投毒留一个观察窗。
`npm install` 没有这个逻辑，所以同一个包在两种包管理器下行为不同。

它拦的是**解析**，不只是「挑 latest」—— 所以 `^0.4.0` 范围重装也会停在旧版。三个办法：

```powershell
# A. 钉死版本号（最直接，不动任何全局设置）
dsh plugin --profile web add dsh-rampart@0.4.2
```

```yaml
# B. 只给这一个包开豁免（改 profile 的 pnpm-workspace.yaml）
#    比关掉整条冷却期安全得多：别的包照旧守着那 24 小时
packages:
  - .
minimumReleaseAgeExclude:
  - dsh-rampart
```

```yaml
# C. 彻底关掉冷却期（同样改 pnpm-workspace.yaml）
#    慎用：对所有包都放弃那 24 小时的观察窗
minimumReleaseAge: 0
```

**或者什么都不做，等满 24 小时** —— 冷却期按包的 `time` 字段算，从该版本发布那一刻起
24 小时后自动可装（`npm view dsh-rampart time.<版本>` 查发布时刻）。

想在不装任何东西的前提下自查，用 `pnpm install --lockfile-only` 后看 `pnpm-lock.yaml` 里的
`version:` 那一行。注意 `pnpm add --dry-run` 不存在（打印 usage 后 exit 2），
`pnpm outdated` 也不受冷却期影响，两个都不能当判据。

详细的排除过程见 [`docs/PITFALLS.md`](https://github.com/tataCrayon/dsh-rampart/blob/master/docs/PITFALLS.md)。

</details>

---

## 快速开始：只需要定两个数

默认配置就能用（`budgetMode: off`，等于 0.3.x 的水位线行为）。想真正上限，改 profile 的
`cordis.patch.yml`：

```yaml
- id: rampart
  name: 'dsh-rampart'
  config:
    budgetMode: enforce          # off（默认，只看水位线）/ observe（只算不拦）/ enforce
    dshMemoryCapMb: 8192         # DSH 最多吃 8 GB；0 = 按系统余量推导
    dshCpuPercent: 60            # DSH 最多占整机 60% CPU；0 = 不按自己占比判定
```

保存即生效，HMR 约 2 秒重组，**不用重启**。

> **先跑 `observe` 两天再切 `enforce`。** 它会显示全部读数但不启用新的拦截路径 ——
> 看自己的 `DSH 预算` 平时用到几成，才不会一上来就天天被拦。
> 全部字段与调参依据见 [`docs/CONFIG.md`](https://github.com/tataCrayon/dsh-rampart/blob/master/docs/CONFIG.md)。

---

## 三层能力

| 层 | 干什么 | 在哪 | 默认 |
|---|---|---|---|
| **插件**（软，可纠正） | 采样可用内存 + 整树 CPU → 分 normal / warn / critical → 降优先级、拦重活、按预算收窄并发与速率、给模型读数据 | `lib/` | `budgetMode: off` |
| **启动壳**（硬，启动时施加） | 给整棵 Electron 进程树套 Job Object 内存硬顶，撞上就被内核拒绝 | `scripts/launch.mjs` | 不用就不生效 |
| **`rampartd`**（硬，可事后附加） | 给**已经在跑**的整树附加内存 / CPU 硬顶，句柄一关即撤，**不杀 DSH** | `scripts/rampartd.mjs` | 关 |

> **软层默认开、硬层默认关**，因为两者的错误代价差一个数量级：软层调错了最多「多拦几条」，
> 一步能调回来；硬层撞上了就是不可捕获的退出。所以硬顶必须由你亲手决定。

---

## 能力边界

说清它**做不到**什么，比说它能做什么更有用：

1. **不能给宿主加内存硬顶。** Job Object 的限额一旦附加就**无法解除**（Windows 没有把进程移出 Job 的 API）。
   给 Electron 自己套上限 = 把它永久锁在那个上限里。硬顶只能由启动壳在**创建时**施加。
2. **不能抢占已经跑飞的工具。** `tools/pre-execute` 只能在调用**前**拒绝；已经在跑的 `pwsh`
   只能靠 `freeze()`（`NtSuspendProcess`，可逆冻结）或用户取消。
3. **硬顶撞上是「杀进程」而不是「返回错误」。** 撞上时 Node 表现是 `FATAL ERROR` + 退出码 134，
   **拿不到可捕获的异常**。所以软层阈值必须低于硬顶 —— 撞上硬顶的一方没有纠正机会。
4. **`dshMemoryCapMb` 是准入上限，不是分配上限。** 它做到「余量不够就不再发起重活」，
   做不到「内核拒绝分配」。要内核真的拒绝，仍只能靠启动壳的 Job 硬顶。
5. **CPU 只做准入，不做节流。** 它决定「还发不发新重活」，不限制已经在跑的重活用多少核。
   理由：CPU 被打满是慢，内存被打满是死。
6. **不是安全边界。** 不防恶意进程，也不防 DSH 之外的软件吃内存。

完整的 11 条（含读数延迟、「释放内存」到底释放了什么、`reserveMemoryMb` 为什么不是真占内存）
见 [`docs/LIMITS.md`](https://github.com/tataCrayon/dsh-rampart/blob/master/docs/LIMITS.md)。

---

## 实测证据

不靠「应该没问题」说话，全部输出都是本机真实跑出来的：

| 项 | 结果 |
|---|---|
| 单元 / 集成测试 | **241 条全绿**（14 个文件） |
| 热路径开销 | 门禁判定中位 **3.0~4.1 µs**；整树采样 **8.4~9.2 ms**（410~428 进程，同一天跑两次就差 10%） |
| 可靠性浸泡 | 7000 次调用 heap Δ **0.1 MB**；200 个并发门禁全部放行、`denied=0` |
| Win32 真机探针 | Job 整树硬顶真的会拒绝分配，且不污染父进程 |
| Job CPU 限额 | 限额 1% 实测 **0.301×**，验证单位是「整机百分比」而非单核 |
| 真 DSH profile | 插件按包名挂载、`pwsh` 被拒、错误码 `RESOURCE_GUARD_DENIED`、副作用未发生 |
| 底栏读数条 | 真 web 服务：`/rampart/api/stats` 200、GC 回收 66.7 MB、无 cookie 403 |

```powershell
npm test          # ℹ tests 241   ℹ pass 241   ℹ fail 0
npm run bench     # 热路径基准
npm run soak      # 泄漏与并发浸泡
```

完整输出、判定口径、以及「为什么这个数字是可信的」见 [`docs/EVIDENCE.md`](https://github.com/tataCrayon/dsh-rampart/blob/master/docs/EVIDENCE.md)。

---

## 一个必须改的地方：重活名单

默认名单是 `pwsh / bash / shell / workflow / subagent / subagent_fork / send_message / web_fetch / web_search / job_*`。
判断标准是「会不会拉子进程或扇出并发」。如果你的常用流程里有某个被误伤，在 patch 里覆盖：

```yaml
- id: rampart
  name: 'dsh-rampart'
  config:
    heavyTools: ['pwsh', 'bash']
    heavyPatterns: []
```

注意 `interrupt_agent` **故意不在名单里** —— 压力大时取消子代理是降压动作，不该被拦。

---

## 文档

| 文档 | 里面有什么 |
|---|---|
| [`docs/CONFIG.md`](https://github.com/tataCrayon/dsh-rampart/blob/master/docs/CONFIG.md) | 全部配置字段、默认值、每一个旋钮该往哪调 |
| [`docs/LIMITS.md`](https://github.com/tataCrayon/dsh-rampart/blob/master/docs/LIMITS.md) | 11 条能力边界与背后的取舍理由 |
| [`docs/UI.md`](https://github.com/tataCrayon/dsh-rampart/blob/master/docs/UI.md) | 读数条与面板怎么实现：位置语义、分段占比、浏览器数据通路 |
| [`docs/MODEL-VIEW.md`](https://github.com/tataCrayon/dsh-rampart/blob/master/docs/MODEL-VIEW.md) | 被拦时模型收到什么、`resource_guard` 返回的每个字段怎么读 |
| [`docs/EVIDENCE.md`](https://github.com/tataCrayon/dsh-rampart/blob/master/docs/EVIDENCE.md) | 全部实测输出：单测、基准、浸泡、Win32 探针、端到端 |
| [`docs/PITFALLS.md`](https://github.com/tataCrayon/dsh-rampart/blob/master/docs/PITFALLS.md) | 37 个坑的「现象 → 真相」，含 Windows Job、层叠上下文、pnpm 冷却期 |
| [`docs/RATIONALE.md`](https://github.com/tataCrayon/dsh-rampart/blob/master/docs/RATIONALE.md) | 为什么不用现成的：内置 304 个包 + 社区 7723 条逐条查证 |
| [`docs/DEVELOPMENT.md`](https://github.com/tataCrayon/dsh-rampart/blob/master/docs/DEVELOPMENT.md) | 从源码安装、跑真机验收、挂启动壳 |
| [`docs/PROJECT-LAYOUT.md`](https://github.com/tataCrayon/dsh-rampart/blob/master/docs/PROJECT-LAYOUT.md) | 每个文件的职责，哪些随包发布 |
| [`PUBLISHING.md`](https://github.com/tataCrayon/dsh-rampart/blob/master/PUBLISHING.md) | 发布流程、npm token 实操记录（给维护者） |

---

## 环境要求

- **Windows**（依赖 Win32 的 `GlobalMemoryStatusEx` / Job Object / `GetSystemTimes`）。
  非 Windows 平台会退化为纯观测模式，`win32: false` 如实报告，不假装在工作。
- Node **>= 20**，DSH **>= 0.2.1-rc.1**。

---

<div align="center">
  <sub>MIT License · <a href="https://github.com/tataCrayon/dsh-rampart/issues">Issues</a> · <a href="https://github.com/tataCrayon/dsh-rampart">GitHub</a></sub>
</div>
