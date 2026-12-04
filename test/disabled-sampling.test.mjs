/**
 * 关掉强制之后面板还在刷新吗？
 *
 * 这条是真机上踩出来的：`enabled: false` 时 `gate()` 立刻返回 allow、不再 `tick()`，
 * 而后台定时器当年也是 `if (config.enabled && ...)` 才装的 —— 两边一起不采样，
 * `state()` 里那份快照就**永久冻结**在启动那一刻。面板照样显示数字，
 * 但那些数字是几小时前的。
 *
 * 这里用真插件 + 真 cordis 走一遍「enabled=false 的宿主」，断言采样计数会涨。
 * 比单测更靠得住：它证明的是**挂载那一层**没把定时器关掉，而不是某个函数算得对。
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'

let Context
let SystemPrompt
let ToolRuntime
let hostSkip = false

try {
  ;({ Context } = await import('@deepseek-ai/cordis'))
  ;({ default: SystemPrompt } = await import('@deepseek-ai/dsh-system-prompt'))
  ;({ default: ToolRuntime } = await import('@deepseek-ai/dsh-tools'))
} catch (error) {
  if (error?.code !== 'ERR_MODULE_NOT_FOUND') throw error
  hostSkip = `需要宿主依赖：${error.message.split('\n')[0]}`
}

test('enabled=false 时后台采样仍在跑（否则面板显示的是冻结的旧读数）', { skip: hostSkip }, async () => {
  const guardPlugin = await import('../lib/index.js')
  const ctx = new Context()
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime, { mode: 'native' })
  await ctx.plugin(guardPlugin, {
    enabled: false,
    sampleIntervalMs: 20,
    escalateSamples: 1,
    recoverSamples: 1,
  })

  // 从 `resource_guard` 的读数里取采样计数：它是插件对外的唯一读数出口，
  // 拿它当探针等于同时验证了「工具还能用」。
  const read = async () => {
    const result = await ctx.tools.execute({
      callId: `c-${Math.random().toString(16).slice(2)}`,
      name: 'resource_guard',
      arguments: {},
      signal: new AbortController().signal,
    })
    const text = (result.content ?? []).map((block) => block.text ?? '').join('\n')
    return JSON.parse(text)
  }

  // `start()` 是异步的（里面有动态 import），第一轮 tick 要等它回来；定时器也要一轮。
  // 等够两轮再读，否则测的是「测试跑得太快」而不是「采样有没有在跑」。
  await new Promise((resolve) => setTimeout(resolve, 120))

  const first = await read()
  await new Promise((resolve) => setTimeout(resolve, 120))
  const second = await read()

  assert.ok(first.samples >= 1, `启动后至少采过一次，实际 ${first.samples}`)
  assert.ok(
    second.samples > first.samples,
    `关掉强制不等于关掉采样：${first.samples} → ${second.samples} 没有增长，面板会停在旧读数`,
  )
  await ctx.dispose?.()
})
