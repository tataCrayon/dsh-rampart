# 模型看到什么

> [README](../README.md) · [为什么要自己写](./RATIONALE.md) · [配置参考](./CONFIG.md) · 模型视角 · [读数条与面板](./UI.md) · [能力边界](./LIMITS.md) · [实测证据](./EVIDENCE.md) · [踩过的坑](./PITFALLS.md) · [目录](./PROJECT-LAYOUT.md) · [从源码安装](./DEVELOPMENT.md)

被拦住时模型收到的原文、`resource_guard` 工具的完整返回，以及那些字段该怎么读。这一节决定了模型在被拦之后会不会盲目重试，所以措辞是设计过的。

---

被拦时返回一条结构化错误（`RESOURCE_GUARD_DENIED`），**带实测读数与下一步建议**，
而不是一句「禁止」——后者会让模型反复重试同一条命令：

```
资源护栏：pwsh 属于重活，当前内存压力为 critical（可用物理 1807 MB / 总 32381 MB，
占用 97%，可用提交 1530 MB，其中预占线为 2262 MB（重活不得用掉这一块，原始可用物理 1807 MB））。
机器已接近卡死临界点，继续跑会拖垮整台机器。
请改用轻量动作（read/grep/write/todo_write 等），或调用 resource_guard 查看实时读数后
向用户汇报并等待。
```

那段「其中预占线为 2262 MB（原始可用物理 …）」是刻意的：没有它，模型看到
「可用物理 1807 MB」却被告知 critical，只会以为护栏坏了然后重试。

另有一个 `resource_guard` 工具。**两组数都给**：`availPhysMb` 是重活还能再吃多少
（已扣预占），`availPhysMbRaw` 是系统真实可用；`heavyDenyBelowMb` 是真正决定拦不拦的
那条线（= `max(critical, reserveMb)`）：

```json
{
  "grade": "warn", "rawGrade": "warn", "heavyGrade": "critical",
  "summary": "等级 warn（瞬时 warn）；重活可用物理 783 MB / 总量 32381 MB（占用 97%）（原始 1807 MB，预占线 1024 MB）；可用提交 1530 MB；已拦 2 次，降速 1 次，采样 9 次",
  "totalMb": 32381,
  "availPhysMb": 783, "availPhysMbRaw": 1807,
  "availCommitMb": 1530, "availCommitMbRaw": 2554,
  "reserveMb": 1024, "heavyDenyBelowMb": 1024, "loadPercent": 94,
  "deniedCalls": 2, "delayedCalls": 1, "samples": 9, "frozenPids": [], "win32": true
}
```

`grade` 是整机等级（`warn`），`heavyGrade` 是重活视角（`critical`）—— 这两个不一致
正是预占在起作用：机器还没到卡死线，但重活已经该停了。

> **别拿 `availPhysMb` 去跟 `criticalFreeMemoryMb` 比对。** 那是 0.3.0 的错误读法，
> 也正是那个 bug 的来源。判断「现在该不该跑重活」只看等级，判断「什么时候会停」
> 只看 `heavyDenyBelowMb`。

