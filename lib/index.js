/**
 * DSH 资源护栏插件的入口。
 *
 * ## 它解决什么问题
 *
 * DSH 的宿主进程是 Electron，模型跑长任务时会拉起子代理、pwsh/bash 子进程、
 * 后台 job、workflow 扇出。这些能力各有自己的上限（`maxActiveSubagents` 默认 8、
 * `maxParallelToolCalls` 默认 10），但**没有任何一个上限是按「这台机器还剩多少内存」
 * 来定的**。本机实测：物理 32 GB、可用长期在 2.7~3.3 GB（约 9%），
 * 提交内存同样只剩 3 GB 左右；在这个状态下再叠一层并行重活，整机就进入换页风暴。
 *
 * 内置 304 个包与社区插件里都没有「按机器压力限制 harness」的能力（详见
 * README 的调研结论），所以这里自己补一层**软护栏**：
 *
 *   1. 采样系统可用物理/提交内存，带迟滞地分成 normal / warn / critical 三级
 *   2. 进程级可逆降级：压力到 warn 才降优先级（回 normal 即恢复）、亲和性钉住少数核（子进程继承）
 *   3. 工具门禁：压力大时拦下「重活」（pwsh/bash/workflow/subagent…），轻工具照常
 *   4. 暴露 `resource_guard` 工具，让模型和用户都能查当前等级与被拦次数
 *
 * ## 它做不到什么（必须说清）
 *
 * - **不能给宿主进程加内存硬顶**。Job Object 的限额一旦附加就无法解除
 *   （Windows 没有移出 Job 的 API，实测记录见 `deploy-desktop.md`），
 *   给 Electron 自己套上限等于把整个应用永久锁死。硬顶只能由外层启动器
 *   （`dsh-guarded.cmd` → `scripts/launch.mjs`）在进程创建时施加。
 * - **不能抢占已经跑飞的工具**。`tools/pre-execute` 只能在调用**前**拒绝；
 *   已经在跑的 pwsh 命令只能靠 `freeze()`（可逆冻结）或用户取消。
 * - **不是安全边界**。它防的是「自己把自己卡死」，不是恶意进程。
 */

import os from 'node:os'
import { Config } from './config.js'
import { ResourceGuardian } from './guardian.js'
import { collectGarbage, heapUsage } from './gc.js'
import { ROUTE_PREFIX, MAX_HEAVY_STOP_MB, TreeSampler, createStatsHandler, trustOf } from './host-api.js'
import { describeState } from './pressure.js'
import { clearReserveOverride, loadReserveOverride, resolveReserveFile, saveReserveOverride } from './reserve-store.js'

export const name = 'rampart'

/**
 * 只依赖 `tools`（注册查询工具与 pre-execute 门禁）。
 * 其余能力（jobs / subagents / workflow / webServer / connection）都按「有则用、无则跳过」
 * 处理，因为不同 profile 的组合不同，缺一个不该让护栏整体不加载。
 */
export const inject = ['tools']

export { Config }

/**
 * 安装护栏。
 * @param {any} ctx cordis 上下文。
 * @param {any} config 已校验配置。
 */
export function apply(ctx, config) {
  /**
   * 往宿主日志写一行。
   *
   * 统一走 `ctx.logger('rampart')`（具名）而不是 `ctx.logger?.warn?.()`（默认 logger）：
   * 后者能让调用成功，但日志落在宿主默认命名空间下，排查时**看不出是哪个插件说的**。
   * 另外 `ctx.logger` 在 cordis 里是个可调用对象（同时挂着 `.warn` 等方法），
   * 两种写法都能跑，这里选前者只为让来源可辨。
   * @param {string} level 等级。
   * @param {string} message 内容。
   */
  const log = (level, message) => {
    // 兼容只装了 tools、没有 logger 的宿主/测试上下文：缺日志能力不该让护栏启动失败。
    if (typeof ctx.logger !== 'function') return
    const logger = ctx.logger('rampart')
    if (logger?.[level]) logger[level](message)
  }

  const guardian = new ResourceGuardian({ config, log })

  // 用户层覆盖优先于 patch 基线：patch 是「这个 profile 的统一配置」，
  // 覆盖文件是「这台机器/这个人现在的选择」。读失败只回落，不报错。
  const override = loadReserveOverride(process.env)
  if (override !== undefined && override.value !== guardian.heavyMinFreeMb) {
    guardian.setHeavyMinFree(override.value)
    log('info', `rampart: 重活停手线取用户覆盖 ${override.value} MB（patch 基线 ${guardian.baseHeavyMinFreeMb} MB）`)
  }

  // 一切副作用都挂在 effect 上：插件被卸载/HMR 重载时自动撤销限制。
  ctx.effect(() => () => guardian.dispose(), 'rampart: restore reversible limits')

  // 后台采样：等级变化只写日志，真正的决策发生在每次工具调用前（保证读的是最新值）。
  //
  // **`enabled: false` 时也要跑。** 曾经写成 `if (config.enabled && ...)`，结果是
  // 「关掉强制」连带把采样一起关掉：`gate()` 在 disabled 时立刻返回 allow、不再 tick，
  // 于是 `state()` 里那份快照**永久冻结**在启动那一刻。面板照样显示数字，但那些数字
  // 是几个小时前的 —— 一个看起来在工作的假读数，比空白更糟。
  //
  // 采样成本实测 7.9 ms / 轮（`npm run probe:attach-cost`，3 s 间隔 = 整机 0.011%），
  // 没有任何理由为省这点开销去冻掉面板。
  if (config.sampleIntervalMs > 0) {
    ctx.effect(() => {
      const timer = setInterval(() => {
        try {
          guardian.tick()
        } catch (error) {
          log('warn', `rampart: sample failed: ${error.message}`)
        }
      }, config.sampleIntervalMs)
      timer.unref?.()
      return () => clearInterval(timer)
    }, 'rampart: pressure sampling')
  }

  // 启动：装可逆限制。失败只降级，不抛。
  guardian.start().catch((error) => {
    log('warn', `rampart: start failed: ${error.message}`)
  })

  ctx.on('tools/pre-execute', async (exec, next) => {
    try {
      const decision = await guardian.gate(exec.name, exec.signal)
      if (decision.action === 'deny') {
        return {
          kind: 'deny',
          reason: decision.reason,
          info: {
            name: 'ResourceGuardDenied',
            code: 'RESOURCE_GUARD_DENIED',
            // 结构化原因：tool result 的 error 里不带 info（真机日志只落了 name/code），
            // 所以同时写进 reason 文本；这里给能拿到 info 的调用方一份机读原因码。
            ...decision.denialCause === undefined ? {} : { cause: decision.denialCause },
            ...typeof guardian.lastDenial?.detail === 'string' && guardian.lastDenial.detail !== ''
              ? { detail: guardian.lastDenial.detail }
              : {},
            ...decision.queued === true ? { queued: true } : {},
            ...decision.waitedMs === undefined ? {} : { waitedMs: decision.waitedMs },
          },
        }
      }
    } catch (error) {
      // 护栏自身出错时放行：宁可漏拦一次，也不要把模型卡死在一条假错误上。
      log('warn', `rampart: gate failed, allowing ${exec.name}: ${error.message}`)
    }
    return next()
  })

  /**
   * 放行之后必须把在飞名额还回去。
   *
   * ## 为什么这条监听器不能省、也不能加条件
   *
   * 并发闸靠 `inFlight` 记账。名额在 `pre-execute` 里加，就必须在这里减 ——
   * 而且必须**无条件减**（成功、失败、被取消、工具自己抛错都要减）。
   *
   * 漏减一次的后果是少一个名额；漏减到 0 就是永久锁死：`concurrency === 0`
   * 之后所有重活都排队到超时再被拒，而模型会一直重试、一直失败，直到用户重启。
   * 所以这里连「这个工具是不是重活」都不判断（判断就可能判错），直接减。
   *
   * 走 `ctx.on` 而不是 `ctx.waterfall` 的决策路径：`next()` 先跑完，别的插件
   * （spill / repeat-reminder）对结果的改写与我们无关，我们要的只是「这条调用结束了」。
   */
  ctx.on('tools/post-execute', async (exec, result, next) => {
    try {
      return await next()
    } finally {
      // 放在 finally 里：`next()` 自己抛错（别的插件写坏了）也必须把名额还回去，
      // 否则一个第三方插件的异常就能让并发闸永久少一个格子。
      try {
        guardian.releaseSlot()
      } catch (error) {
        log('warn', `rampart: releaseSlot failed: ${error.message}`)
      }
    }
  })

  ctx.tools.register(defineResourceGuardTool(guardian))

  // 底栏读数接口：有 webServer 才挂（CLI-only profile 没有 GUI，不需要）。
  if (config.showStatusPill) {
    installStatsRoute(ctx, config, guardian, log)
  }
}

/**
 * 挂上底栏读数路由。
 *
 * 用 `ctx.inject` 而不是顶层 `inject` 声明 `webServer`：桌面与 CLI 两套 profile 的
 * 服务组合不同，把它写成硬依赖会让没 webServer 的 profile 整个插件不加载。
 * @param {any} ctx cordis 上下文。
 * @param {any} config 已校验配置。
 * @param {ResourceGuardian} guardian 护栏实例。
 * @param {(level: string, message: string) => void} log 日志出口。
 */
function installStatsRoute(ctx, config, guardian, log) {
  // 同时声明 webServer 与 connection：前者是硬需求（没有它就没路由），
  // 后者只用于「这个请求可不可信」的判定，缺了会退化成回环判定。
  // 之所以在这里用 ctx.inject 而不是顶层 inject，是因为桌面与 CLI 两套 profile
  // 的服务组合不同，写成硬依赖会让没 webServer 的 profile 整个插件不加载。
  ctx.inject(['webServer'], (webCtx) => {
    const sampler = new TreeSampler({
      win32: () => guardian.init(),
      cores: os.cpus().length,
    })
    let degradedLogged = false
    /** 是否真的处于弱化判定（与「有没有记过日志」是两件事，不能共用一个布尔）。 */
    let trustDegraded = false

    const handler = createStatsHandler({
      sampler,
      guard: () => {
        const state = guardian.state()
        return {
          grade: state.resourceGrade,
          rawGrade: state.rawGrade,
          heavyGrade: state.heavyGrade,
          resourceGrade: state.resourceGrade,
          rawCpuGrade: state.rawCpuGrade,
          trendGrade: state.trendGrade,
          // 读数只给真实物理可用；重活视角不再存在「扣预占后的假读数」。
          availPhysMb: state.snapshot.availPhysMb,
          availPhysMbRaw: state.snapshot.availPhysMb,
          availCommitMb: state.snapshot.availCommitMb,
          availCommitMbRaw: state.snapshot.availCommitMb,
          heavyMinFreeMb: state.heavyMinFreeMb,
          baseHeavyMinFreeMb: state.baseHeavyMinFreeMb,
          heavyDenyBelowMb: guardian.heavyDenyBelowMb(),
          onceAllowRemaining: state.onceAllowRemaining,
          // 覆盖是否真的落盘了：环境里没有 profile/home 目录时只能内存生效，
          // 面板要据此把「重置」和提示文案区分开（否则用户以为设置丢了）。
          persisted: resolveReserveFile(process.env) !== undefined,
          summary: describeState(state),
          totalMb: state.snapshot.totalMb,
          loadPercent: state.snapshot.loadPercent,
          deniedCalls: state.deniedCalls,
          lastDenial: state.lastDenial,
          delayedCalls: state.delayedCalls,
          samples: state.samples,
          priority: config.priority,
          limitCores: config.limitCores,
          enabled: config.enabled,
          win32: state.capabilities.win32,
          // ---- 0.4.0：预算视角 ----
          // 面板要回答的不再是「水位线画在哪」，而是「DSH 用了预算的几成、还能并几条」。
          budgetMode: state.budgetMode,
          budget: state.budget,
          concurrency: state.concurrency,
          rate: state.rate,
          cpu: {
            known: state.cpuKnown,
            percent: state.cpuPercent,
            dshPercent: state.dshCpuPercent,
            grade: state.cpuGrade,
          },
          trend: { dropMbPerMin: state.trend.dropMbPerMin, used: state.trend.used },
          escapes: state.escapes,
          queuedCalls: state.queuedCalls,
          combinedGrade: state.combinedGrade,
          /** 硬顶读数：面板据此画出「有没有墙」与覆盖率。 */
          hardcap: state.hardcap,
        }
      },
      heap: heapUsage,
      collect: () => collectGarbage('ui'),
      log,
      trustDegraded: () => trustDegraded,
      /**
       * 就地改重活停手线：先落盘，再改内存里的生效值。写盘失败时**不改**，
       * 让用户看到失败而不是「当前生效、重启丢失」。返回值里带 persisted，
       * 调用方据此给出真实提示。
       * @param {number} mb 新的停手线。
       * @returns {{applied: number, persisted: boolean, path?: string, error?: string}} 结果。
       */
      setHeavyMinFree: (mb) => {
        const saved = saveReserveOverride(mb, process.env)
        if (!saved.ok) {
          log('warn', `rampart: 停手线 ${mb} MB 未保存（${saved.error}），保持 ${guardian.heavyMinFreeMb} MB`)
          return { applied: guardian.heavyMinFreeMb, persisted: false, error: saved.error }
        }
        const applied = guardian.setHeavyMinFree(mb)
        log('info', `rampart: 重活停手线改为 ${applied} MB（已保存到 ${saved.path}）`)
        return { applied, persisted: true, path: saved.path }
      },
      /** 重置：删掉用户覆盖，回落到 patch 基线。 */
      resetHeavyMinFree: () => {
        const cleared = clearReserveOverride(process.env)
        if (!cleared.ok) {
          log('warn', `rampart: 删除停手线覆盖失败（${cleared.error}）`)
          return { applied: guardian.heavyMinFreeMb, persisted: false, error: cleared.error }
        }
        return { applied: guardian.setHeavyMinFree(guardian.baseHeavyMinFreeMb), persisted: true }
      },
      /** 当前允许的最大停手线。 */
      stopCeiling: () => MAX_HEAVY_STOP_MB,
      allowOnce: () => guardian.allowOnce(),
    })

    webCtx.effect(
      () =>
        webCtx.webServer.register({
          kind: 'prefix',
          path: ROUTE_PREFIX,
          // 0.3 起路由默认 required；显式写出来，让 WebServer 先做 Host/Origin
          // 与凭据校验，再把认证通过的 Peer 作为第三个参数交给 handler。
          // 0.2 的 register 不认识这个字段，会忽略它。
          auth: 'required',
          handler: (req, res, peer) => {
            // 处理函数里抛任何东西都会被 webserver 统一转成 400，看起来像
            // 「路径写错了」。所以这里自己兜住，并留下能定位的日志。
            try {
              const trust = trustOf(webCtx, req, peer)
              // 判定结果每一次请求都要更新：只置 true 不置 false 的话，
              // 后续恢复了 connection 服务，读数里仍然谎报「已弱化」。
              trustDegraded = trust.degraded
              if (trust.degraded && !degradedLogged) {
                degradedLogged = true
                log('warn', 'rampart: 没有 connection 服务，底栏读数路由退化为「只允许本机回环」判定')
              }
              if (!trust.trusted) {
                res.writeHead(403, { 'content-type': 'application/json; charset=utf-8' })
                res.end(JSON.stringify({ ok: false, error: 'forbidden' }))
                return
              }
              return handler(req, res)
            } catch (error) {
              log('warn', `rampart: 读数路由失败（${error.message}）`)
              if (!res.headersSent) {
                res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' })
              }
              res.end(JSON.stringify({ ok: false, error: error.message }))
              return undefined
            }
          },
        }),
      'rampart: status pill route',
    )
  })
}

/**
 * 构造 `resource_guard` 工具定义。
 *
 * 这个工具同时是护栏的「取证接口」：模型在压力大时被拦住，可以调它拿到
 * 具体读数，再用这条读数决定是继续、降级还是停下汇报。
 * @param {ResourceGuardian} guardian 护栏实例。
 * @returns {object} 工具定义。
 */
export function defineResourceGuardTool(guardian) {
  return {
    name: 'resource_guard',
    description:
      'Read the local resource guard: current memory pressure grade, the exact free physical/commit memory, and how many heavy tool calls have been denied or delayed. Call it when a heavy tool was refused, or before starting a batch of heavy work, to decide whether the machine can take it.',
    parameters: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          grade: { type: 'string' },
          rawGrade: { type: 'string' },
          heavyGrade: { type: 'string' },
          combinedGrade: { type: 'string' },
          resourceGrade: { type: 'string' },
          rawCpuGrade: { type: 'string' },
          trendGrade: { type: 'string' },
          summary: { type: 'string' },
          totalMb: { type: 'integer' },
          availPhysMb: { type: 'integer' },
          availPhysMbRaw: { type: 'integer' },
          availCommitMb: { type: 'integer' },
          availCommitMbRaw: { type: 'integer' },
          heavyMinFreeMb: { type: 'integer' },
          baseHeavyMinFreeMb: { type: 'integer' },
          onceAllowRemaining: { type: 'integer' },
          onceAllowUsed: { type: 'integer' },
          heavyDenyBelowMb: { type: 'integer' },
          loadPercent: { type: 'integer' },
          deniedCalls: { type: 'integer' },
          // 最近一次拒绝的结构化原因；null = 本进程还没拒绝过。
          lastDenial: {
            oneOf: [
              { type: 'null' },
              {
                type: 'object',
                additionalProperties: false,
                properties: {
                  at: { type: 'integer' },
                  tool: { type: 'string' },
                  cause: { type: 'string' },
                  grade: { type: 'string' },
                  detail: { type: 'string' },
                  headroomMb: { type: 'integer' },
                  availPhysMb: { type: 'integer' },
                  heavyMinFreeMb: { type: 'integer' },
                  inFlight: { type: 'integer' },
                  effective: { oneOf: [{ type: 'integer' }, { type: 'null' }] },
                  waitedMs: { type: 'integer' },
                },
              },
            ],
          },
          delayedCalls: { type: 'integer' },
          queuedCalls: { type: 'integer' },
          samples: { type: 'integer' },
          frozenPids: { type: 'array', items: { type: 'integer' } },
          win32: { type: 'boolean' },
          budgetMode: { type: 'string' },
          budget: {
            type: 'object',
            additionalProperties: false,
            properties: {
              memoryMb: { type: 'integer' },
              systemReserveMb: { type: 'integer' },
              usedMb: { type: 'integer' },
              headroomMb: { type: 'integer' },
              cappedBySystem: { type: 'boolean' },
              unset: { type: 'boolean' },
            },
          },
          concurrency: {
            type: 'object',
            additionalProperties: false,
            properties: {
              // `null` = 不介入（配置关掉了并发闸）。必须保留 null 语义，
              // 报 0 会让模型以为「现在一条都不许跑」。
              //
              // DSH 的 JSON Schema 子集**不接受 type 数组**（`['integer','null']`
              // 会在 tools.register 时直接抛 UNSUPPORTED_SCHEMA），所以可空字段
              // 只能写成 `oneOf: [integer, null]`。
              effective: { oneOf: [{ type: 'integer' }, { type: 'null' }] },
              byMemory: { type: 'integer' },
              byCpu: { type: 'integer' },
              max: { type: 'integer' },
              inFlight: { type: 'integer' },
              /** 受限原因；`cpu-warm` 与 `cpu` 的区别见 `lib/budget.js` 的 `concurrencyOf`。 */
              reason: { type: 'string' },
            },
          },
          rate: {
            type: 'object',
            additionalProperties: false,
            properties: {
              perSecond: { oneOf: [{ type: 'number' }, { type: 'null' }] },
              burst: { type: 'integer' },
            },
          },
          cpu: {
            type: 'object',
            additionalProperties: false,
            properties: {
              known: { type: 'boolean' },
              percent: { type: 'number' },
              dshPercent: { type: 'number' },
              grade: { type: 'string' },
            },
          },
          trend: {
            type: 'object',
            additionalProperties: false,
            properties: {
              dropMbPerMin: { type: 'integer' },
              used: { type: 'integer' },
            },
          },
          escapes: {
            type: 'object',
            additionalProperties: false,
            properties: {
              safeMode: { type: 'boolean' },
              selfCheckOpen: { type: 'boolean' },
            },
          },
          hardcap: {
            type: 'object',
            additionalProperties: false,
            properties: {
              // `enabled` 是配置意图，`active` 是**真的**有一道墙（守夜进程心跳新鲜 + 覆盖率非零）。
              // 两者必须分开：只报 enabled 会让「配了但没跑起来」显示成「已保护」。
              enabled: { type: 'boolean' },
              configured: { type: 'boolean' },
              active: { type: 'boolean' },
              stale: { type: 'boolean' },
              memoryMb: { type: 'integer' },
              cpuPercent: { type: 'number' },
              covered: { type: 'integer' },
              total: { type: 'integer' },
              /** 覆盖率（0~1）。`degraded` 就是按它判的，模型能自己算阈值。 */
              coverage: { type: 'number' },
              /**
               * 覆盖率低于 80%：墙在，但树的大多数成员在墙外。
               *
               * 真机实测 Electron 的事后附加只能盖住 1/17 ≈ 6%（Chromium 把每个
               * renderer 放进自己的沙箱 Job，那些 Job 不允许再被套进来）。
               * 这个字段让模型知道「别把 covered 少的读数当成有保护」。
               */
              degraded: { type: 'boolean' },
              peakMb: { type: 'integer' },
              daemonPid: { type: 'integer' },
              ageMs: { oneOf: [{ type: 'integer' }, { type: 'null' }] },
            },
          },
        },
      },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
    },
    execute: async () => {
      const state = guardian.state()
      return {
        grade: state.resourceGrade,
        rawGrade: state.rawGrade,
        heavyGrade: state.heavyGrade,
        resourceGrade: state.resourceGrade,
        rawCpuGrade: state.rawCpuGrade,
        combinedGrade: state.combinedGrade,
        trendGrade: state.trendGrade,
        summary: describeState(state),
        totalMb: state.snapshot.totalMb,
        // 两个名字保留兼容，但现在都是同一份真实物理可用，不再扣任何假额度。
        availPhysMb: state.snapshot.availPhysMb,
        availPhysMbRaw: state.snapshot.availPhysMb,
        availCommitMb: state.snapshot.availCommitMb,
        availCommitMbRaw: state.snapshot.availCommitMb,
        heavyMinFreeMb: state.heavyMinFreeMb,
        // 重活真正的拦截线（= 用户设定的停手线）。
        heavyDenyBelowMb: guardian.heavyDenyBelowMb(),
        // 基线（patch 里写的那个）。
        baseHeavyMinFreeMb: state.baseHeavyMinFreeMb,
        onceAllowRemaining: state.onceAllowRemaining,
        onceAllowUsed: state.onceAllowUsed,
        loadPercent: state.snapshot.loadPercent,
        deniedCalls: state.deniedCalls,
        lastDenial: state.lastDenial,
        delayedCalls: state.delayedCalls,
        queuedCalls: state.queuedCalls,
        samples: state.samples,
        frozenPids: state.frozenPids,
        win32: state.capabilities.win32,
        budgetMode: state.budgetMode,
        budget: state.budget,
        concurrency: {
          effective: state.concurrency.effective,
          byMemory: state.concurrency.byMemory,
          byCpu: state.concurrency.byCpu,
          max: state.concurrency.max,
          inFlight: state.concurrency.inFlight,
          // 受限原因（`budget` / `warn` / `cpu` / `cpu-warm` / `headroom` / `over-budget` /
          // `critical` / `disabled`）：模型据此判断「该等一等」还是「该换轻活」。
          // 只有数字没有原因时，`effective: 2` 到底是内存紧还是 CPU 紧，没人说得清。
          reason: state.concurrency.reason,
        },
        rate: { perSecond: state.rate.perSecond, burst: state.rate.burst },
        cpu: {
          known: state.cpuKnown,
          percent: state.cpuPercent,
          dshPercent: state.dshCpuPercent,
          grade: state.cpuGrade,
        },
        trend: { dropMbPerMin: state.trend.dropMbPerMin, used: state.trend.used },
        escapes: { safeMode: state.escapes.safeMode, selfCheckOpen: state.escapes.selfCheckOpen },
        hardcap: {
          enabled: state.hardcap.enabled,
          configured: state.hardcap.configured,
          active: state.hardcap.active,
          stale: state.hardcap.stale,
          memoryMb: state.hardcap.memoryMb,
          cpuPercent: state.hardcap.cpuPercent,
          covered: state.hardcap.covered,
          total: state.hardcap.total,
          coverage: state.hardcap.coverage,
          degraded: state.hardcap.degraded,
          peakMb: state.hardcap.peakMb,
          daemonPid: state.hardcap.daemonPid,
          ageMs: state.hardcap.ageMs,
        },
      }
    },
    isConcurrencySafe: () => true,
  }
}
