/**
 * 纯逻辑单测：分级、迟滞、重活判定、决策。不接触 Win32、不接触 cordis。
 *
 * 为什么这些用例值得写：护栏的核心风险不是「拦不住」，而是「乱拦」——
 * 一次抖动就拒绝模型的重活，比没有护栏更糟。所以每条阈值规则都要有
 * Given-When-Then 可判定的断言。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  GradeTracker,
  decideCall,
  gradeOf,
  isHeavyTool,
  normalizeSnapshot,
  wildcardToRegExp,
} from '../lib/pressure.js'

/** 一份可用的默认阈值，与插件默认配置一致。 */
const THRESHOLDS = {
  warnFreeMemoryMb: 2048,
  heavyMinFreeMb: 1024,
  warnCommitMb: 3072,
  criticalCommitMb: 1536,
}

/**
 * 造一份快照。
 * @param {number} availPhysMb 可用物理内存。
 * @param {number} [availCommitMb] 可用提交内存。
 * @returns {object} 归一化快照。
 */
function snap(availPhysMb, availCommitMb = 8192) {
  return normalizeSnapshot({ totalMb: 32768, availPhysMb, availCommitMb })
}

test('gradeOf：可用物理归零必须是最严重的 critical', () => {
  // 早先的实现用 `phys > 0` 当「这一项拿得到」，于是物理内存真的归零时
  // 判定反而退回 normal —— 最该拦的那一刻不拦。
  assert.equal(gradeOf(snap(0, 0), THRESHOLDS), 'critical')
})

test('gradeOf：总量未知（读不到）时才算「拿不到」，不编造等级', () => {
  const unknown = normalizeSnapshot({ availPhysMb: 0, availCommitMb: 0 })
  assert.equal(unknown.totalMb, 0)
  assert.equal(gradeOf(unknown, THRESHOLDS), 'normal')
})

test('normalizeSnapshot：按总量与可用量算出占用百分比', () => {
  const s = normalizeSnapshot({ totalMb: 32768, availPhysMb: 2048, availCommitMb: 4096 })
  assert.equal(s.loadPercent, 94)
  assert.equal(s.totalMb, 32768)
})

test('normalizeSnapshot：总量未知时不编造百分比', () => {
  const s = normalizeSnapshot({ availPhysMb: 1000 })
  assert.equal(s.loadPercent, 0)
})

test('gradeOf：三级阈值按可用物理内存判定', () => {
  assert.equal(gradeOf(snap(8000), THRESHOLDS), 'normal')
  assert.equal(gradeOf(snap(2048), THRESHOLDS), 'warn', '等于阈值也算 warn')
  assert.equal(gradeOf(snap(1500), THRESHOLDS), 'warn')
  assert.equal(gradeOf(snap(1024), THRESHOLDS), 'critical', '等于阈值就算 critical')
  assert.equal(gradeOf(snap(300), THRESHOLDS), 'critical')
})

test('gradeOf：提交内存也能单独触发升级', () => {
  assert.equal(gradeOf(snap(8000, 2000), THRESHOLDS), 'warn')
  assert.equal(gradeOf(snap(8000, 900), THRESHOLDS), 'critical')
})

test('gradeOf：提交量为 0 表示拿不到，不能当成耗尽', () => {
  assert.equal(gradeOf(snap(8000, 0), THRESHOLDS), 'normal')
})

test('gradeOf：commit 阈值为 0 表示关闭该项检查', () => {
  const disabled = { ...THRESHOLDS, warnCommitMb: 0, criticalCommitMb: 0 }
  assert.equal(gradeOf(snap(8000, 10), disabled), 'normal')
})

test('GradeTracker：升级要连续越线，单次抖动不算', () => {
  const tracker = new GradeTracker({ escalateSamples: 2, recoverSamples: 2 })
  assert.equal(tracker.observe('warn'), 'normal', '第一次越线还不升级')
  assert.equal(tracker.observe('warn'), 'warn', '第二次越线才升级')
})

test('GradeTracker：越线后又回线，连续计数要清零', () => {
  const tracker = new GradeTracker({ escalateSamples: 2, recoverSamples: 2 })
  tracker.observe('warn')
  assert.equal(tracker.observe('normal'), 'normal')
  assert.equal(tracker.observe('warn'), 'normal', '计数被重置，需重新攒两次')
})

test('GradeTracker：降级同样要连续回线', () => {
  const tracker = new GradeTracker({ escalateSamples: 1, recoverSamples: 3 })
  assert.equal(tracker.observe('critical'), 'critical')
  assert.equal(tracker.observe('normal'), 'critical')
  assert.equal(tracker.observe('normal'), 'critical')
  assert.equal(tracker.observe('normal'), 'normal')
})

test('GradeTracker：normal → critical 的跳级也要满足次数', () => {
  const tracker = new GradeTracker({ escalateSamples: 3, recoverSamples: 1 })
  assert.equal(tracker.observe('critical'), 'normal')
  assert.equal(tracker.observe('critical'), 'normal')
  assert.equal(tracker.observe('critical'), 'critical')
})

test('wildcardToRegExp：只把 * 当通配，其余元字符按字面量', () => {
  assert.ok(wildcardToRegExp('job_*').test('job_list'))
  assert.ok(!wildcardToRegExp('job_*').test('my_job_list'), '模式是锚定的')
  assert.ok(wildcardToRegExp('a.b').test('a.b'))
  assert.ok(!wildcardToRegExp('a.b').test('axb'), '点号不是任意字符')
})

test('isHeavyTool：精确名单与通配模式都生效', () => {
  const policy = { heavyTools: ['pwsh', 'bash'], heavyPatterns: ['job_*'] }
  assert.equal(isHeavyTool('pwsh', policy), true)
  assert.equal(isHeavyTool('job_kill', policy), true)
  assert.equal(isHeavyTool('read', policy), false)
  assert.equal(isHeavyTool('todo_write', policy), false)
})

test('decideCall：normal 等级放行一切', () => {
  const policy = { heavyTools: ['pwsh'], denyHeavyOnCritical: true }
  assert.deepEqual(decideCall({ grade: 'normal', toolName: 'pwsh', policy }), { action: 'allow' })
})

test('decideCall：warn 默认只降速不拦', () => {
  const policy = { heavyTools: ['pwsh'], denyHeavyOnCritical: true }
  assert.deepEqual(
    decideCall({ grade: 'warn', toolName: 'pwsh', policy, delayMs: 400 }),
    { action: 'delay', delayMs: 400 },
  )
})

test('decideCall：warn 下开了 denyHeavyOnWarn 就拦', () => {
  const policy = { heavyTools: ['pwsh'], denyHeavyOnWarn: true }
  const d = decideCall({ grade: 'warn', toolName: 'pwsh', policy })
  assert.equal(d.action, 'deny')
  assert.match(d.reason, /pwsh/)
})

test('decideCall：critical 默认拦重活，且原因可读', () => {
  const policy = { heavyTools: ['pwsh'], denyHeavyOnCritical: true }
  const d = decideCall({ grade: 'critical', toolName: 'pwsh', policy })
  assert.equal(d.action, 'deny')
  assert.match(d.reason, /pwsh/)
  assert.match(d.reason, /内存/)
})

test('decideCall：critical 但显式关掉拦截时放行', () => {
  const policy = { heavyTools: ['pwsh'], denyHeavyOnCritical: false }
  assert.deepEqual(decideCall({ grade: 'critical', toolName: 'pwsh', policy }), { action: 'allow' })
})

test('decideCall：轻工具在任何等级都不受影响', () => {
  const policy = { heavyTools: ['pwsh'], denyHeavyOnCritical: true }
  for (const grade of ['normal', 'warn', 'critical']) {
    assert.deepEqual(decideCall({ grade, toolName: 'read', policy }), { action: 'allow' })
  }
})

test('gradeOf：可用物理零、等于阈值、低于阈值都必须判 critical（不能当未知）', () => {
  assert.equal(gradeOf(snap(0, 0), THRESHOLDS), 'critical')
  assert.equal(gradeOf(snap(1024, 8192), THRESHOLDS), 'critical')
  assert.equal(gradeOf(snap(500, 8192), THRESHOLDS), 'critical')
})

test('gradeOf：读不到总量与可用量时不编造等级', () => {
  assert.equal(gradeOf(normalizeSnapshot({ availPhysMb: 0, availCommitMb: 0 }), THRESHOLDS), 'normal')
})

test('normalizeSnapshot：总量与可用量算出占用百分比；总量未知不造百分比', () => {
  const s = normalizeSnapshot({ totalMb: 32768, availPhysMb: 2048, availCommitMb: 4096 })
  assert.equal(s.loadPercent, 94)
  assert.equal(s.totalMb, 32768)
  assert.equal(normalizeSnapshot({ availPhysMb: 1000 }).loadPercent, 0)
})

test('gradeOf：提交内存未知（0）不被当成耗尽', () => {
  assert.equal(gradeOf(snap(9000, 0), THRESHOLDS), 'normal')
})

// ── 唯一阈值 heavyMinFreeMb ────────────────────────────────────────────────

test('heavyMinFreeMb 是唯一物理水位线：低于它才是 critical，不再叠加第二层预占', () => {
  const real = { ...THRESHOLDS, heavyMinFreeMb: 1800, warnFreeMemoryMb: 3000 }
  assert.equal(gradeOf(snap(1801), real), 'warn')
  assert.equal(gradeOf(snap(1800), real), 'critical')
  assert.equal(gradeOf(snap(1024), real), 'critical')
})

test('heavyMinFreeMb=0 关闭物理线，但仍按提交内存定级', () => {
  const off = { ...THRESHOLDS, heavyMinFreeMb: 0 }
  assert.notEqual(gradeOf(snap(300, 8192), off), 'critical')
  assert.equal(gradeOf(snap(8192, 800), off), 'critical')
})

test('decideCall：拒绝原因写停手线与触发原因，不再出现「预占」', () => {
  const policy = { heavyTools: ['pwsh'], denyHeavyOnCritical: true }
  const decision = decideCall({
    grade: 'critical', toolName: 'pwsh', policy, snapshot: snap(1400, 8192),
    stopLine: 1800, trigger: '物理可用 1400 MB ≤ 停手线 1800 MB',
  })
  assert.equal(decision.action, 'deny')
  assert.match(decision.reason, /重活停手线 1800 MB/)
  assert.match(decision.reason, /物理可用 1400 MB ≤ 停手线 1800 MB/)
  assert.ok(!decision.reason.includes('预占'))
})

test('web_fetch/web_search 不再默认算重活；显式加进 heavyTools 仍然拦', () => {
  const policy = { heavyTools: ['pwsh'], heavyPatterns: ['job_*'], denyHeavyOnCritical: true }
  for (const tool of ['web_fetch', 'web_search']) {
    assert.equal(decideCall({ grade: 'critical', toolName: tool, policy }).action, 'allow')
    assert.equal(decideCall({ grade: 'critical', toolName: tool, policy: { ...policy, heavyTools: ['pwsh', tool] } }).action, 'deny')
  }
})
