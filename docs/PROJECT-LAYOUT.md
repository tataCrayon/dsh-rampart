# 目录与模块职责

> [README](../README.md) · [为什么要自己写](./RATIONALE.md) · [配置参考](./CONFIG.md) · [模型视角](./MODEL-VIEW.md) · [读数条与面板](./UI.md) · [能力边界](./LIMITS.md) · [实测证据](./EVIDENCE.md) · [踩过的坑](./PITFALLS.md) · 目录 · [从源码安装](./DEVELOPMENT.md)

每个文件负责什么、哪些是运行时依赖、哪些只在开发期用。

---

```
lib/pressure.js    纯逻辑：分级、迟滞、预占线（applyReserve / heavyThresholds）、重活判定、决策（无副作用，可单测）
lib/guardian.js    运行时：采样、装/撤可逆限制、门禁（两条迟滞链：原始 / 重活视角）
lib/win32.js       Win32 能力层：内存读数、优先级、亲和性、冻结、Job
lib/config.js      StandardSchemaV1 配置校验
lib/index.js       插件入口：pre-execute 门禁 + resource_guard 工具 + 读数路由
lib/tree-stats.js  整树读数：Toolhelp 枚举、按提交量求和、CPU 按 GetSystemTimes 差值算
lib/budget.js      预算层的纯函数：预算推导、并发额度、速率、趋势、令牌桶（无副作用，可单测）
lib/hardcap.js     硬顶层：Job 缓冲区布局、CPU 速率换算（类 15）、状态文件归一化与过期判定、覆盖率判定
lib/profile-config.js 只给 rampartd 用的小解析器：从 profile 的 cordis.patch.yml 读 hardCap* 三个默认值（只认扁平标量，不引 YAML 库）
lib/workflow-scripts.js workflow 里 run: 脚本的结构检查（只在开发期用，不随包发布）
lib/npm-publish-diagnose.js npm 发布失败的判读：把「一句 403」拆成 token 无效 / 权限不足 / 缺 Bypass 2FA / 版本已存在
lib/host-api.js    /rampart/api 的 HTTP 处理器（stats / gc / reserve / 404 / 405 / 501）
lib/reserve-store.js 预占用户层：读/写/删 `<profile>/rampart.reserve.json`（原子替换，坏文件回落）
lib/gc.js          本进程 V8 堆的强制回收（不需要 --expose-gc 启动参数）
client/source.js   浏览器半边：读数条 + 分段占比面板 + 预占调节（ESM 源码，人读的那份）
lib/client.js      上面那份经 scripts/build-client.mjs 机械转换后的产物（serve 层加载这个）
scripts/build-client.mjs 只改 import/export 的构建脚本，转完会跑一次真语法校验
scripts/make-icon.py 生成 assets/icon-{1024,180}.png（深蓝底 + 白色城垛）
scripts/launch.mjs 启动壳 CLI
scripts/launcher.mjs 启动壳实现（Job 整树硬顶）
scripts/verify-*.mjs 真机验收（可逆性 / Job 内核语义 / 启动壳 / 真 profile / 读数条 / 降级 / 0.4.0 预算层）
scripts/probe-job-cpu.mjs Job CPU 限额三项实测（口径 / 事后附加 / 嵌套 Job）
scripts/probe-coverage.mjs 硬顶覆盖面实测（继承 / breakaway / 嵌套 Job 共享预算）
scripts/probe-job-nesting.mjs Job 嵌套按父子层级而非加入顺序（自加入必然失败）
scripts/probe-attach-cost.mjs 每 3 秒全表重扫的真实开销（330 进程 6.5 ms）
scripts/probe-attach-coverage.mjs 事后附加在真实 Electron 上的覆盖率（实测 1/17，Chromium 沙箱 Job 挡着）
scripts/rampartd.mjs 守夜进程：把内存/CPU 硬顶附加到运行中的整树，随时可撤
scripts/check-workflow-scripts.mjs 校验 .github/workflows 里 run: 脚本的引号与块关键字配对（本机没装 bash，用结构检查兜住编辑失误）
scripts/bench.mjs  热路径性能基准（gate / tick / 整树采样 / 纯函数决策）
scripts/soak.mjs   可靠性浸泡（泄漏、并发门禁、迟滞抖动、dispose 幂等）
scripts/preview-panel.mjs 用无头 Chrome 把面板截成图（验观感，不跑 DSH）
scripts/*-probe.js 只在 .verify profile 里挂载的探针
scripts/probe-*.cjs 一次性诊断探针（错误码、偏移量），留着是因为它们是那些教训的证据
test/              241 条（budget 28 / pressure 32 / tree-stats 16 / guardian 38 / config 15 / host-api 18 / reserve-store 10 / hardcap 17 / profile-config 6 / integration 5 / disabled-sampling 1 / workflow-scripts 12 / npm-publish-diagnose 13 / client 契约 30）
```

发布相关的信息（命名取舍、npm/GitHub/市场三处各要什么、格式 1 索引示例）见
[`PUBLISHING.md`](../PUBLISHING.md)。
