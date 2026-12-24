# 模型看到什么

> [README](../README.md) · [为什么要自己写](./RATIONALE.md) · [配置参考](./CONFIG.md) · 模型视角 · [读数条与面板](./UI.md) · [能力边界](./LIMITS.md) · [实测证据](./EVIDENCE.md) · [踩过的坑](./PITFALLS.md) · [目录](./PROJECT-LAYOUT.md) · [从源码安装](./DEVELOPMENT.md)

被拦住时模型收到的原文、`resource_guard` 工具的完整返回，以及那些字段该怎么读。这一节决定了模型在被拦之后会不会盲目重试，所以措辞是设计过的。

---

被拦时返回一条结构化错误（`RESOURCE_GUARD_DENIED`），**带实测读数与下一步建议**，
而不是一句「禁止」——后者会让模型反复重试同一条命令。0.5.1 起开头一句直接点名
是哪条线（不再是笼统的「由预算/并发闸拒绝」）：

```
资源护栏：pwsh 属于重活，当前重活等级 critical，系统可用物理已到停手线。DSH 内存预算 3292 / 6144 MB（余 2852 MB）；系统可用物理 1544 MB（重活停手线 1800 MB），可用提交 8189 MB；CPU 整机 9.6%（DSH 7%）；并发 0（此刻不放行重活），在飞 0；触发：物理可用 1544 MB ≤ 停手线 1800 MB。这是准入阈值，不是系统 OOM 预测；轻活仍然可用。请改用轻量动作（read/grep/write/todo_write），或调用 resource_guard 查看读数、先用 interrupt_agent 收掉子代理，再向用户汇报并等待。
```

开头一句按原因码变化，其余读数与建议固定：

| 原因码 `denialCause` | 开头一句 | 什么时候出现 |
|---|---|---|
| `physical-stop-line` | 系统可用物理已到停手线 | 可用物理 ≤ `heavyMinFreeMb`，且内存等级已生效为 critical |
| `commit-critical` | 可用提交内存已到临界线 | 可用提交 ≤ `criticalCommitMb` |
| `cpu-critical` | CPU 到达临界线 | 整机 ≥ `cpuCriticalPercent` 或 DSH ≥ `dshCpuPercent` |
| `memory-hysteresis` / `cpu-hysteresis` | 读数已回落但仍在迟滞保持 | 瞬时读数已回线，但 `recoverSamples` 次确认还没攒够；触发串会写「回线确认 1/3，尚需 2 次采样」 |
| `headroom` / `over-budget` | 预算余量不足 / DSH 已超内存预算 | 余量 < max(`headroomFloorMb`, `heavyCostMb`)；与停手线无关，grade 可以是 normal |
| `concurrency` | （沿用原排队文案） | 并发已满且排队超时；`denialCause: 'concurrency'` |
| `rate` | （沿用原限速文案） | 令牌桶取不到令牌；`denialCause: 'rate'` |

拒绝文案始终明确「这是准入阈值，不是系统 OOM 预测」：可用提交 8189 MB 时仍然拒绝，
是因为用户设的停手线到了，不代表机器马上死。不让措辞夸大，模型才不会误以为只剩
几百 MB，也不会只拿到一句「禁止」就重试。

**迟滞保持不是 bug**：2026-12-24 08:41:25 真机出现过「可用物理 3060 MB、预算余 2852 MB、
CPU 16% 却仍被 critical 拒绝」——那是上一次停手线越线后的 critical 还在等回线确认
（`recoverSamples: 3`）。现在这种拒绝会写明 `memory-hysteresis` 与还差几次采样，
不再是一句没有触发的拒绝。

另有一个 `resource_guard` 工具。**无预占扣减**：`availPhysMb` 与 `availPhysMbRaw` 现在
都是系统真实可用；重活停手线是 `heavyMinFreeMb`（兼容字段 `heavyDenyBelowMb` 同值）：

```json
{
  "grade": "warn", "rawGrade": "critical", "heavyGrade": "critical", "rawCpuGrade": "normal",
  "summary": "等级 warn（瞬时 critical）；重活等级 critical；可用物理 1807 MB / 总量 32381 MB（占用 94%），重活停手线 1800 MB；可用提交 6530 MB；已拦 2 次，降速 1 次，采样 9 次",
  "totalMb": 32381,
  "availPhysMb": 1807, "availPhysMbRaw": 1807,
  "availCommitMb": 6530, "availCommitMbRaw": 6530,
  "heavyMinFreeMb": 1800, "baseHeavyMinFreeMb": 1800, "onceAllowRemaining": 0, "loadPercent": 94,
  "deniedCalls": 2, "delayedCalls": 1, "samples": 9, "frozenPids": [], "win32": true,
  "lastDenial": {
    "at": 1798084500901, "tool": "pwsh", "cause": "physical-stop-line", "grade": "critical",
    "detail": "物理可用 1544 MB ≤ 停手线 1800 MB", "headroomMb": 2852,
    "availPhysMb": 1544, "heavyMinFreeMb": 1800, "inFlight": 0, "effective": 0
  }
}
```

`grade`（= `resourceGrade`）是参与准入的资源等级：内存 + CPU。`heavyGrade` 是内存口径；
`trendGrade` / `combinedGrade` 是风险信号（趋势只进这里），只影响优先级让位与提示，
不会单独把重活拒掉。停手线与提交/CPU 阈值共用一套分级。

`rawCpuGrade` 是 CPU 的瞬时等级（迟滞前），与 `cpu.grade` 对比能看出 CPU 是否在迟滞保持。
`lastDenial` 是**最近一次**拒绝的结构化原因（`null` = 本进程还没拒绝过）：`cause` 是上表的
原因码，`detail` 与拒绝文案里的「触发：」同源；`headroomMb` / `availPhysMb` /
`heavyMinFreeMb` / `effective` / `inFlight` 是拒绝当时的读数。`deniedCalls` 仍按
`denyCooldownMs` 合并计数，`lastDenial` 却永远指向最新那一条（即使计数被合并）。

> **不要自己拿 `availPhysMb` 再减任何「预占」。** 0.5.0 只有一个阈值 `heavyMinFreeMb`，
> `availPhysMb` 就是真实可用；是否该停重活看 `grade` / `resourceGrade` / `heavyGrade` 与
> `heavyMinFreeMb`（`heavyDenyBelowMb` 为兼容同值），不再有两个数相加或互相覆盖。
> 趋势 `trendGrade` 只作风险提示，不单独拒绝。
