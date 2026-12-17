# 输入框下方那条读数

> [README](../README.md) · [为什么要自己写](./RATIONALE.md) · [配置参考](./CONFIG.md) · [模型视角](./MODEL-VIEW.md) · 读数条与面板 · [能力边界](./LIMITS.md) · [实测证据](./EVIDENCE.md) · [踩过的坑](./PITFALLS.md) · [目录](./PROJECT-LAYOUT.md) · [从源码安装](./DEVELOPMENT.md)

读数条与面板的实现说明：位置语义、分段占比怎么算、为什么某些写法在这里行不通。这一节同时是踩坑记录 —— 每个结论都对应一次线上可见的缺陷。

---

## 它长什么样

读数条本身就一行字（`154 tok/s · 缓存命中 49% · 38% · CPU 16% · DSH 432 MB`），
点开才是面板。下面两张都是**真实例**截图，不是画的。

收起时只看底栏那一行：

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./screenshots/pill-dark.png">
  <img src="./screenshots/pill-light.png" alt="底栏读数条：CPU 16% · DSH 432 MB">
</picture>

点开后是分段占比面板：

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./screenshots/panel-dark.png">
  <img src="./screenshots/panel-light.png" alt="展开的面板：整机物理内存按 DSH / 其他已用 / 预占 / 空闲分段，下接 CPU、堆、进程树与预算">
</picture>

> 出图脚本是 `scripts/shot-live-pill.mjs`：起一个**真 web 实例**、用 CDP 打开页面、
> 真的点开面板再截图。所以图里的数字是那一刻的真实读数，像素与宿主渲染一致。
>
> 它踩过的坑写在脚本头部注释里，两条最贵：**隔着隔离 `DSH_HOME` 截不到**（没有会话时
> `[data-composer-dock]` 是空的 `<div>`，连内置的 `tok/s` 都不渲染），以及**必须点进一个
> 已有会话**（工作区行 `[role="treeitem"]` 要先展开，会话行才会出现）。

---

排在 DSH 自己的 `154 tok/s`、`缓存命中 49%`、上下文占用环**之后**：

```
154 tok/s · 缓存命中 49% · 38% · CPU 12% · DSH 1.2 GB
```

- **normal** → 灰色（与内置统计条同一个 tertiary 前景色）
- **warn** → 变警示色
- **critical** → 前置一个实心点 + 警示色

> **为什么「排在上下文环右边」要靠 CSS 而不是 `order` 选项**：上下文环比 slot 更硬 ——
> 它是 `InputBar` 在 dock 末尾**硬编码**渲染的，不在 `conversation.composer.dock` 里，
> 所以 slot 的 `order` 管不到它。dock 是 flex 容器、slot 外壳是 `display:contents`，
> 我们的根 `<span>` 因此是 dock 的直接 flex item —— 给它 `order:1` 就落到默认 0 的环之后。
> 这个结论来自读 `dsh-client-ui-conversation` 的 bundle，不是猜的。

点开是面板。**面板底与上下文面板完全同源**：`--dsw-specific-menu`（半透明）+
`backdrop-filter: var(--dsw-menu-backdrop-filter)` + `--dsw-elevation-stroke-color` 让阴影带描边 ——
和 DSH 自己的上下文 / 统计 / todo 三块面板是同一组声明。只写 `background` 不写
`backdrop-filter` 会直接透出下面的对话文字，读数根本看不清（这就是上一版的问题）。

**面板永远向上弹，与 DSH 自己的上下文面板同一个方向。** 那是位置语义，不是随便挑的：
它就在 `插件市场 / 上下文环` 这条 dock 上，紧挨着同源的上下文面板（`dsh-client-ui-conversation`
里的 `*_panel`，`z-index:1100`），用户对「点一下从上面弹出」是有预期的。

定位不要只靠「往上平移」：早先写的是 `top: rect.top - 8` + `translateY(-100%)`，
窗口一矮 `top` 就是负数，上半截落在屏幕外，用户看到的是「点了一下什么都没出来」。
现在 `panelPlacement()`（纯函数，有单测）**只锚 `bottom`** —— 面板贴着读数条上沿往上长，
不依赖自身高度，所以「算错高度 → 负坐标」这类 bug 从结构上就不存在。

空间不够时**不换方向，只压高度**：`max-height` 取上方剩余空间，配合
`overflow-y:auto` + `overscroll-behavior:contain` 在面板内部滚动。2026-11-17 那版
一度改成「上方放不下就向下展开」，结果面板一键盖住输入框 —— 那不是位置，是遮挡，
已经改回并写进单测（`test/client-contract.test.mjs`）。

> **面板必须 `createPortal` 到 `document.body`。** 只写 `position:fixed` 是不够的：
> `z-index` 只在**自己所在的层叠上下文**里排序，越不过祖先。锚点上方至少有两处建了
> 层叠上下文 —— `composerSeat`（`z-index:9` + `will-change:transform`）和
> better-sidebar 的 `[data-dsh-panel-host]`（`z-index:25; position:fixed`）。留在原位时，
> 面板上的 `z-index:1101` 只是那个 `9` 里面的 `1101`，跟 `25` 没法比，于是被侧边栏整块盖住
> （2026-11-18 用户实测）。DSH 自己的上下文面板就是 `createPortal(..., document.body)`，
> 我们照做；搬出祖先之后 `position:fixed` + `z-index:1101` 才真的按视口算。

## 面板里的条：一根条回答「整机被谁吃了」

不是「DSH 一条、整机一条」两条并列 —— 那会让人以为是两件独立的事，而它们其实是
**同一根尺子上的四段**：

```
整机物理内存            18.4 GB / 31.6 GB · 58%
████████░░░░░░░░░░░░░░░░░░░░░░░░░░░░
● DSH 5.1 GB   ● 其他已用 13.3 GB   ● 轻活预占 1.0 GB   ● 空闲 12.2 GB
```

- **蓝 = DSH 在用**（`--dsw-static-blue-450`，与 DSH 上下文面板同一个蓝）
- **灰 = 已经用掉、不可用**（`--dsw-static-neutral-bluish-400`）
- **橙 = 轻活预占**（`--dsw-alias-state-warning-primary`）：**从空闲里切出来的一段**，
  不是「已用」。预占一个字节都没占用，把它画进已用等于对用户谎报内存
- **留白 = 重活还能再吃**

> 「已用/空闲」按**原始**可用量算（`availPhysMbRaw`），预占只影响那一段橙色与
> 「重活可用物理」那一行。所以条的总长仍等于整机内存，不会因为预占而超 100%。

整机 CPU 同理：`DSH 忙 / 其他忙 / 空闲`，分母是「所有逻辑核跑满」。
本进程 JS 堆单独一条（它有自己的上限，不是整机的分母）。

两个防错细节，都是踩出来的：

1. **百分比不夹成整数**（`shareOf` 保留一位小数）。0.4% 的 DSH 占用夹成 0 会被
   `filter(share > 0)` 整段丢掉 —— 「DSH 在用」这件事在图里直接消失，而它恰恰最该被看见。
2. **DSH 段先夹进整机已用再算「其他」**。DSH 的提交量可能**大于**整机已用物理
   （有换页、有共享页），不夹的话蓝色会溢出轨道，「其他已用」还会变成负数。

## 两个数分别是什么

| 显示 | 来源 | 含义 |
|---|---|---|
| `CPU 12%` | 宿主 `GetSystemTimes` 差值 ÷ (经过时间 × 核数) | 整机 CPU 占用，不是单核 |
| `DSH 1.2 GB` | 沿 `ppid` 找到同名的树根，把**每个成员的 `PagefileUsage`** 加起来 | 用提交量而不是工作集：与任务管理器"内存"列一致，被换页时不会塌成 0 |

树根是走出来的：从 `process.pid` 往上爬，只在父进程**映像名相同**且 pid 未访问时继续，
否则就停在当前进程。所以 Electron 的 main/GPU/renderer/tool 会自然形成一棵树。

## 「调节预占」到底改了什么

面板最下方那组滑杆 + 数字框，改的是**用户层覆盖值**：内存里立刻生效（下一轮采样
≤5 秒读到新值），同时写进 `<profile>/rampart.reserve.json`；点「重置」就删掉这个文件、
回落到 patch 基线。**不重启、不改 patch、不重建护栏** —— 迟滞状态与被拦计数全都保留。

这也是它没有走官方设置表单（schemastery `.volatile()`）的原因：那条路要把 `Config`
换成 schemastery 并引入 peer 依赖，而本插件坚持零依赖加载（`file://` 直挂时也能跑）。
两条路都能做到「改完不重启」，这里选了不增加依赖的那条。

## 「释放内存」到底做了什么

只对本进程的 **V8 堆**做一次强制 GC（`v8.setFlagsFromString('--expose-gc')` +
`vm.runInNewContext('gc')`，不需要启动参数）。实测：一次 ~3 ms，`heapUsed 33.2 → 4.4 MB`，
而 `rss` 只降 `96.6 → 95.0 MB`。

所以文案刻意分开写：**「只回收本进程 JS 堆；renderer 堆、Electron native 内存与系统缓存不动，
所以任务管理器里不一定看到变化」**，`freedMb` 也只报 `heapUsed` 的差，不报 RSS —— 报 RSS 会骗人。

## 数据怎么到浏览器

```
浏览器 ──GET /rampart/api/stats──▶ 宿主 webServer 路由 ──▶ GetSystemTimes / Toolhelp32 / GetProcessMemoryInfo
        ◀── { grade, guard, heap, tree } ──
```

- **不经过模型**，不花 token，不刷对话。
- 0.3 起路由显式声明 `auth: 'required'`，由 DSH WebServer 先做 Host/Origin 与凭据准入，
  再把认证通过的 `peer` 传给 handler；`trustOf` 有 `peer` 即可信，不再调用 0.3 已删除的
  `ctx.connection.requestRejection(req)`。0.2 仍走旧版的 `requestRejection`。
  两者都没有（既无 peer 也无 connection）才退化为「只允许本机回环」并写一条 warn；
  0.3 的 connection 只有 `admit`、handler 却没收到的情形一律拒绝，不回退回环放行。
- 请求 URL 必须是**页面同源的相对路径**：桌面 shell 的页面是 `dsh-app://app/`，
  `protocol.handle` 会把非静态路径同源转发到宿主；用宿主真实地址（`__DSH_TRANSPORT__.streamBaseUrl`）
  会跨源，而插件路由不发 CORS 头 → `Failed to fetch`。
- 路由取不到数时组件渲染 `null`，不是占位符 —— 宿主半边挂掉不该把编辑器底栏弄坏。

