# 模型看到什么

> [README](../README.md) · [为什么要自己写](./RATIONALE.md) · [配置参考](./CONFIG.md) · 模型视角 · [读数条与面板](./UI.md) · [能力边界](./LIMITS.md) · [实测证据](./EVIDENCE.md) · [踩过的坑](./PITFALLS.md) · [目录](./PROJECT-LAYOUT.md) · [从源码安装](./DEVELOPMENT.md)

被拦住时模型收到的原文、`resource_guard` 工具的完整返回，以及那些字段该怎么读。这一节决定了模型在被拦之后会不会盲目重试，所以措辞是设计过的。

---

被拦时返回一条结构化错误（`RESOURCE_GUARD_DENIED`），**带实测读数与下一步建议**，
而不是一句「禁止」——后者会让模型反复重试同一条命令：

```
资源护栏：pwsh 属于重活，当前重活等级为 critical（可用物理 1807 MB / 总 32381 MB，
占用 94%，可用提交 6530 MB，重活停手线 1800 MB，触发：物理可用 1807 MB ≤ 停手线 1800 MB）。
请先改用轻量动作（read/grep/write/todo_write 等），或调用 resource_guard 查看是停手线
还是提交内存触发的；用户可在面板里临时放行一次，或等内存回升后重试。
```

拒绝文案会写明是物理停手线、提交阈值、CPU 还是预算/并发触发的，并明确「不是 OOM 保证」：
可用提交 6530 MB 时仍然拒绝，是因为用户设的停手线到了，不代表机器马上死。
不让措辞夸大，模型才不会误以为只剩几百 MB，也不会只拿到一句「禁止」就重试。

另有一个 `resource_guard` 工具。**无预占扣减**：`availPhysMb` 与 `availPhysMbRaw` 现在
都是系统真实可用；重活停手线是 `heavyMinFreeMb`（兼容字段 `heavyDenyBelowMb` 同值）：

```json
{
  "grade": "warn", "rawGrade": "critical", "heavyGrade": "critical",
  "summary": "等级 warn（瞬时 critical）；重活等级 critical；可用物理 1807 MB / 总量 32381 MB（占用 94%），重活停手线 1800 MB；可用提交 6530 MB；已拦 2 次，降速 1 次，采样 9 次",
  "totalMb": 32381,
  "availPhysMb": 1807, "availPhysMbRaw": 1807,
  "availCommitMb": 6530, "availCommitMbRaw": 6530,
  "heavyMinFreeMb": 1800, "baseHeavyMinFreeMb": 1800, "onceAllowRemaining": 0, "loadPercent": 94,
  "deniedCalls": 2, "delayedCalls": 1, "samples": 9, "frozenPids": [], "win32": true
}
```

`grade`（= `resourceGrade`）是参与准入的资源等级：内存 + CPU。`heavyGrade` 是内存口径；
`trendGrade` / `combinedGrade` 是风险信号（趋势只进这里），只影响优先级让位与提示，
不会单独把重活拒掉。停手线与提交/CPU 阈值共用一套分级。

> **不要自己拿 `availPhysMb` 再减任何「预占」。** 0.5.0 只有一个阈值 `heavyMinFreeMb`，
> `availPhysMb` 就是真实可用；是否该停重活看 `grade` / `resourceGrade` / `heavyGrade` 与
> `heavyMinFreeMb`（`heavyDenyBelowMb` 为兼容同值），不再有两个数相加或互相覆盖。
> 趋势 `trendGrade` 只作风险提示，不单独拒绝。
