# 踩过的坑

> [README](../README.md) · [为什么要自己写](./RATIONALE.md) · [配置参考](./CONFIG.md) · [模型视角](./MODEL-VIEW.md) · [读数条与面板](./UI.md) · [能力边界](./LIMITS.md) · [实测证据](./EVIDENCE.md) · 踩过的坑 · [目录](./PROJECT-LAYOUT.md) · [从源码安装](./DEVELOPMENT.md)

写给下一个要改这个插件的人。每一条都是「现象 → 真相」的形式，其中多数现象的错误方向指向完全无关的地方，所以值得逐条读。

---

| 坑 | 表现 | 真相 |
|---|---|---|
| Job 内存限额偏移 | `SetInformationJobObject` 返回 0 | x64 上 `ProcessMemoryLimit` 在 **112**、`JobMemoryLimit` 在 **120**（`BasicLimitInfo` 是 64 字节，不是 48）。写在 64/72 会被内核拒绝 |
| `AssignProcessToJobObject` | `ERROR_ACCESS_DENIED(5)` | 少 `PROCESS_TERMINATE(0x1)`。这个错误码完全指错方向，看起来像「没权限」 |
| 本进程已在 Job 里 | `CREATE_BREAKAWAY_FROM_JOB` 也返回 5 | DSH 的沙箱已把进程放进 Job。**不 breakaway 直接 assign 反而成功**（Windows 8+ 嵌套 Job） |
| 短命进程采样 | 峰值报 2 MB | 0.3 秒就结束的命令一次都采不到；要读 Job 的 `PeakProcessMemoryUsed` |
| schemastery 依赖 | `file://` 加载时报 `Cannot find module` | Node 从插件目录向上找 `node_modules`，那里没有 DSH 的包 |
| 加了 `dsh.client` 却看不到读数条 | 插件在跑，底栏什么都没有 | `dsh-client-modules` 把「这个包不是客户端包」这个**否定结论按 Loader specifier 缓存到进程结束**（`pkgMeta` 从不清理）。**第一次加 `dsh.client` 必须重启 Electron**，HMR 救不了 |
| 手拼 `/plugins/??<id>/client.js` 拿到 404 | 连内置包也 404 | 该路由只认识**已组合好的批次 URL**：`bundleResource` 用完整的 `pathname+search` 去 `responses` / `batchResponses` 查表。要从首页 HTML 里取真实 combo URL |
| 客户端 `fetch` 报 `Failed to fetch` | 宿主路由明明在，浏览器就是打不通 | 桌面 shell 的页面是 `dsh-app://app/`。用宿主真实地址（`streamBaseUrl`）就是跨源，而插件路由不发 CORS 头。必须用**页面同源的相对路径** |
| 路由返回 400 而不是 404/403 | 看起来像路径写错 | 在 `trustOf` 里直接写 `ctx.connection` —— cordis 里**访问未声明服务的属性本身会抛**，被 webserver 统一转成 400。要用 `ctx.get('connection')` 并包在 try 里 |
| 升到 0.3 后底栏读数条消失、`/stats` 拿不到数 | 路由明明在，但请求被 401 挡住；或者 handler 降级成回环判定后放过不该放的请求 | 0.3 删除了 `connection.requestRejection`，路由准入改为 `webServer.register` 的 `auth: 'required'` + handler 第三参 `peer`。插件的 `trustOf` 必须认 `peer`、路由必须显式写 `auth: 'required'`；没有 `peer` 时不能回退回环放行。0.2 保留旧 `requestRejection` 分支 |
| 改了插件的 `lib/*.js` 却像没生效 | HMR 没反应 | HMR 只监视 profile 的 `cordis.patch.yml` / `package.json`。改插件代码后要 touch 一下 patch 才会重新 `import` |
| 插件「装好了」但一行都没跑 | `/rampart/api/stats` 404、`resource_guard` 工具不存在、patch 里那段 config 被静默忽略 | `dependencies` 只让包能被 import；**真正决定它进不进组合的是 `dsh.profile.bundles`**。少那一项时没有任何报错，只在 Config 目录里少一行 —— 所以装完必须验 `/stats` |
| Job CPU 限速「设置失败」 | `SetInformationJobObject` 返回 0，错误码 `ERROR_BAD_LENGTH(24)` | 信息类写成了 **10**（那是 `JobObjectJobSetInformation`）；CPU 限速是 **15**。这个错误码看起来像「结构体长度错」，其实是类号错 —— 当时把长度从 1 扫到 48 才发现 |
| `CpuRate` 设 20 结果整棵树慢到像死机 | 服务直接不可用 | 单位是**百分之一的百分比**：20% 要写 **2000**。写 20 等于 0.2% |
| 守夜进程启动即退出 | 日志只有 `Detected unsettled top-level await`，硬顶消失但状态文件还说生效 | `setInterval` 加了 `unref()`，加上顶层 `await new Promise(() => {})`，Node 判定「没有活要干」。撑住事件循环的正是那个定时器 |
| 守夜进程 100% 覆盖却一个都没进 Job | 面板显示绿色，实际没有墙 | `joinJob` 的失败串是 `assign-failed(5)`，而判定写的是 `!== 'failed'` —— 每个失败都算成功。终值必须**正向枚举**（`joined` / `already`） |
| 先让守夜进程 join 自己，目标树就再也进不来 | `assign-failed(5)`，看着像没权限 | Windows 的 Job 嵌套按**父子层级**成立：守夜进程一进 Job，新 Job 就成了它原 Job 的子 Job，另一端（还在父 Job 里的目标）就跨层了。顺序无关，**自加入本身就是错的** |
| `rampartd release` 之后状态文件还在 | 面板继续显示「硬顶生效中」 | Windows 的 `process.kill()` 是 `TerminateProcess`，目标的信号处理器与 `exit` 钩子都不跑。`release` 必须自己等进程死透，再删文件 |
| 把阈值叫「预占」，用户以为内存被占了一块 | 面板说预占 2 GB，任务管理器对不上，还以为是插件把内存吃掉了 | 0.5.0 改成唯一的 **重活停手线** `heavyMinFreeMb`：只是「可用 ≤ X 就停重活」的阈值，分段条不再画假的预占段，工具读数只给真实可用 |
| 两个阈值「critical + 预占」互相解释，0.3.0 甚至变成相加 | 还剩 4 GB 却连 git 都跑不了 | 只保留一个用户字段 `heavyMinFreeMb`；旧字段升级时取 `max(critical, reserve)` 迁移，显式新字段优先 |
| 面板保存显示成功，重启后值又变回去 | 以为保存了，实际只在内存里生效 | 保存先写 `rampart.reserve.json`（新字段 `heavyMinFreeMb`），写盘失败返回 500 且不改内存值；只有落盘成功才报「已保存并落盘」 |
| 低物理内存时拒绝文案说「机器已接近卡死临界点」 | 实际提交还剩十几 GB，只是到了用户设的停手线 | 拒绝文案分开写「重活等级 / 停手线 / 提交内存 / 预算 / CPU」，明确这是重活准入阈值，不是 OOM 预测 |
| 重活停手线把 `web_fetch` / `web_search` 也拦了 | 本地内存没耗尽，搜索却停了 | 网络工具默认不再算重活；本地重活名单只保留拉子进程或扇出并发的工具 |
| 升级桌面版后读数全是 0、CPU/整树/预算全空（Win32 不可用） | 护栏还在拦，但读数来自 Node 的粗粒度兜底；预算 6144 却没 used | `lib/win32.js` 只找 `app.asar.unpacked/dsh/node_modules`，新版纯 JS 的 `dsh-win32-process` 实际在 `app.asar/dsh/node_modules`。Electron 的 fs 能直接读 asar 路径；补上这条候选根后真机读数恢复 |
| 内存还剩 4 GB、预算只用 2.4/6.1 GB，却因为「趋势 critical」把所有重活拒了（2026-12-23） | 截图里 `DSH 内存预算 2240 / 6144 MB（余 3904 MB）` 同时 `并发 0`，模型反复被拒 | 趋势 `dropMbPerMin` 被并进唯一的 `combinedGrade`，两三次相邻采样间几百 MB 的正常波动（文件写入、读图、GC 回落）就会超 `trendDropMbPerMin × 2`、把 `effective=0` 直接拒。**趋势是风险信号，不是资源见底**：现在 `resourceGrade = worst(内存, CPU)` 决定并发/拒绝，`combinedGrade` 才包含趋势、只影响优先级让位与读数提示；回归用例在 `test/guardian.test.mjs`「趋势单独变 critical 不拒绝重活」 |
| 插件卡片写着 `DSH >=0.2.1-rc.1 <0.4.0-0`，可 DSH 根本没有 4.0 版本（2026-12-23） | 市场页兼容性标签显示一个不存在的上限，像在拒绝未来的 DSH | `engines.dsh` 在 0.4.3 为了「拒绝 0.4 预发布」写死了 `<0.4.0-0`，但这个上限本身没有产品依据。0.5.0 改成开放下界 `>=0.2.1-rc.1`（与多数插件一致），只设最低版本；`test/upgrade-030.test.mjs` 用真宿主 `evaluatePluginCompatibility` 钉住 0.3 / 0.4 / 2.0 都接受、0.2.0 仍拒绝 |
| 插件卡片介绍只说「按内存/CPU 分级、到线就拦」，新用户看不出它解决什么问题 | 市场卡片读起来像在描述内部机制，而不是痛点与用途；还残留已删除的「预占额度」 | 0.5.0 把 `package.json`、`locale/*.json`、`market/*.yml` 的介绍统一成「先讲解决什么问题（扇出重活把整机拖到换页/卡死/会话丢失），再讲用来干什么（按预算/内存/CPU 收窄并发、限速、拦重活；保命工具放行；读数条与停手线面板）」。`test/upgrade-030.test.mjs` 的「展示元数据」用例钉住三段文案同源、含痛点与功能关键词、不再出现「预占」 |
| 面板半透明、读数看不清 | 数字后面透出对话正文 | `--dsw-specific-menu` 本身是半透明的（浅色 `#f8f9fa94` / 深色 `#43454a73`）。只写 `background` 不够，必须同时给 `backdrop-filter: var(--dsw-menu-backdrop-filter)` —— DSH 自己那三块面板都这么写 |
| 读数值想着「排在上下文环右边」，改 `order` 没用 | 还是在最左边 | 上下文环**不经过 slot**，是 `InputBar` 在 dock 末尾硬编码渲染的。slot 的 `order` 只在 slot 内部排序；要越过它得给自己加 CSS `order`（slot 外壳是 `display:contents`，我们的根节点就是 dock 的 flex item） |
| DSH 的占比在图上「消失」 | 明明在用，条里看不见蓝 | 百分比被夹成整数：0.4% → 0 → 被 `filter(share > 0)` 丢掉。占比要保留一位小数 |
| 「其他已用」算出负数 | 蓝段溢出轨道 | DSH 的提交量可能**大于**整机已用物理（换页 / 共享页）。必须先把 DSH 夹进「整机已用」，再算「其他 = 已用 − DSH」 |
| 验收脚本「全 PASS 却退出码 1」 | PowerShell 把 stderr 当失败 | `spawnSync(cmd, args, { shell: true })` 会发 DEP0190 警告到 stderr。改成把整条命令行交给 ComSpec、参数数组留空 |
| 门禁验收**随机**通过或失败 | 机器空闲时等级是 normal | 阈值跟着本机实测内存走，护栏就不触发。**验收的输入要钉死**：设成不可能达到的值，`critical` 才是确定状态 |
| 面板上「保存失败：not found」 | 看起来像插件坏了 | `not found` 是宿主 webserver 的 **fallback** 文案：说明请求没走到我们的路由（宿主还在跑没这条路由的旧代码）。现在失败文案带状态码并按层解释（403 围栏 / 404 路由缺失 / 501 能力缺失 / 405 方法），不再原样回显底层措辞 |
| **点读数条「没反应」/ 面板只露出下半截**（0.3.2 修） | 窗口一矮，点开像什么都没发生 | 定位是 `top: rect.top - 8` + `translateY(-100%)`：面板高 700~780px，窗口不够高时 `top` 变成负数，上半截跑到视口外，且 CSS 没有 `max-height`/`overflow`。现在由 `panelPlacement()` 只锚 `bottom` 向上、`max-height` 取上方剩余空间、四周留 12px，内容超出面板内部滚动 |
| 面板说明写「上限 = 空闲 − critical」，实际能填更多 | 以为超过文案的数就是越界 | 那是 0.3.1 之前错误公式的残留文案。`reserveCeilingMb()` 的上限就是**当前空闲**（再受 8192 MB 天花板）。文案已改，并有单测断言它不再提 critical 减法 |
| **面板向下弹出，盖住输入框和读数条**（0.3.2 走了一次弯路） | 想点开看读数，结果整块挡住输入框 | 修「负坐标」时顺手加了个「下方更宽敞就向下展开」的分支 —— 方向判断错了。同一条 dock 上的 DSH 上下文面板永远向上，遮挡不是位置语义。改成**只锚 `bottom` 向上**，空间不够只压 `max-height` 并在面板内部滚动；单测直接断言「任何输入都不出现 `top`」 |
| **面板被侧边栏整块盖住**（0.3.3 修） | 点开面板，右半边被侧边栏压住 | `z-index:1101` 没生效不是数值不够，是**层叠上下文**：面板留在 `composerSeat`（`z-index:9` + `will-change:transform`）和 better-sidebar 宿主（`z-index:25`）的子树里，1101 只是那个 9 内部的排序。DSH 上下文面板不中招是因为它 `createPortal` 到 `document.body`。改成 portal 出去，`position:fixed` + `z-index:1101` 才按视口算 |
| **关掉强制后读数永远停在启动那一刻**（0.4.0 修） | `enabled: false` 时面板还显示数字，但那些数字是几小时前的 | 两处一起不采样：`gate()` 在关闭时立刻返回 allow、不再 `tick()`，而后台定时器当年也是 `if (config.enabled && …)` 才装。看起来在工作的假读数比空白更糟。现在定时器只看 `sampleIntervalMs`，采样照跑、只是不拦 |
| **`enabled: false` 时 `resource_guard` 直接报错**（0.4.0 修） | `tool "resource_guard" returned invalid output: value is not lossless JSON` | `reserveCeiling()` 无参时以 `Infinity` 当「没有天花板」，而能力层不可用时快照里没有 `totalMb`，上限真的返回了 `Infinity`。`JSON.stringify(Infinity)` → `null`，DSH 的工具输出校验对「序列化一次就变样」的值是**整条拒绝**。现在对外边界一律过 `normalizeCeiling()` |
| **`--cpu 0` 让 DSH 慢到像死机**（0.4.0 修） | 不报错，只是卡 | `cpuRateBuffer` 的下限写成了 `Math.max(1, …)`，那是在 `CpuRate` 的单位里夹 —— 1 等于 **0.01%**，不是 1%。整个 API 的单位都是「百分之一的百分比」，夹子必须同单位（下限 `100`）。`NaN` 同理：`writeUInt32LE(NaN)` 写 0，内核按 0.01% 处理 |
| **`rampartd attach --refresh abc` 把守夜进程变成负载源**（0.4.0 修） | 一个参数打错，机器反而更卡 | `Number('abc')` 是 `NaN`，`setInterval(fn, NaN)` 被 Node 当成 **1 ms** —— 每秒上千次全表枚举。现在所有数值参数过 `positiveInt()`：非数字一律当「没传」，按「命令行 → patch → 推导值」三级回落 |
| **硬顶显示绿色但只盖住 6%**（0.4.0 修） | 以为整棵树都在墙里 | Electron 的每个 renderer/GPU/utility 都在**自己的**沙箱 Job 里，那些 Job 不允许再被套进来，事后 `attach` 只能拿到根进程（实测 1/17）。新增 `coverage` / `degraded` 读数，覆盖率 < 80% 时面板标红并写明「墙外的进程不受限」 |

| **拒绝文案只说「由预算/并发闸拒绝」，看不出是哪条线**（0.5.1 修） | 2026-12-24 08:41:25 真机：可用物理 3060 MB、预算余 2852 MB、CPU 16.1%，却被 critical 拒绝且没有「触发：…」；另一批 27 条趋势误判同样无法从文案区分 | 原因有两个：① denyReason() 不管哪种闸都写「由预算/并发闸拒绝」，预算/并发/限速/停手线/CPU 全混成一句；② 	riggerOf() 只看瞬时读数，迟滞保持（critical 已生效、瞬时已回 normal、ecoverSamples: 3 还没攒够）时给不出任何触发串 —— 08:41:25 那条就是回线确认未满。现在 	riggerInfo() 只描述**已生效等级**的来源并区分 physical-stop-line / commit-critical / cpu-critical / memory-hysteresis / cpu-hysteresis / headroom / over-budget / concurrency / ate，迟滞保持会写「回线确认 1/3，尚需 2 次采样」；gate() 返回值带 denialCause，state() 与 esource_guard 输出新增 lastDenial（最近一次拒绝的结构化原因 + 当时读数）与 awCpuGrade。回归用例在 	est/guardian.test.mjs「拒绝原因码」五条与「迟滞保持」一条 |
