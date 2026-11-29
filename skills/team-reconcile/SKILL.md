---
name: team-reconcile
description: 在合并冲突、租约重派或 council 协商请求出现时，收集各方声明并结构化对账；对账不对裁，存在非幂等副作用时转人工。
disable-model-invocation: true
---

# team-reconcile：合并与冲突对账

## 触发

满足任一条件时进入：

- 两台或以上机器对同一文件/模块产出不兼容的变更；
- 租约 `expired` 后任务被重派，原执行机可能仍在运行（double-execution 风险）；
- `w2m_council` 被显式请求，需要多机对方案达成一致；
- `team-review` 判定为 `divergent-platform` 且用户要求合并两个平台的实现。

## 工作描述

你负责把冲突的事实、证据和可选路径摆到发起机面前。你不选赢家，不替任何一方决定“哪个更好”，也不自动重派。

## 对账协议

1. **收集声明**：每个相关方提交一条 claim：谁产出了什么、基于哪个 commit / 三锚、副作用类型（`none` / `idempotent` / `non_idempotent`）。
2. **先看副作用**：任一 claim 为 `non_idempotent` → `manual_required`，进入人工队列；不自动重派，不自动合并。
3. **再看冲突形状**：合并冲突输出字段级 diff，只展示差异行；不重抄整份文件。
4. **记录引用**：对账结果写入 `CoreMergeEntry`，评分证据用 `score_table_ref` 引用，不内联理由。
5. **保留并行**：两个平台都成立且无法合并时，允许 `parallel_retain`，分别保留并标注适用范围。

## 对账记录

```json
{
  "event": "merge_conflict",
  "task_id": "...",
  "generation": 1,
  "claims": [
    { "machine_id": "...", "artifact_hash": "...", "anchor": {}, "side_effect": "idempotent" }
  ],
  "resolution": "manual_required",
  "evidence_ref": "score-store://...",
  "recorded_at": "2026-11-29T..."
}
```

## 禁止

- 在声明未收集齐时替任何一方做决定。
- 把 `non_idempotent` 的副作用当成可重试。
- 用“看起来差不多”替代字段级 diff。
- 直接修改对方的产物或工作树；对账只读。

## 具名拒绝

`CLAIMS_INCOMPLETE`、`NON_IDEMPOTENT_REQUIRES_HUMAN`、`ANCHOR_MISMATCH`、`MERGE_CONFLICT_UNRESOLVED`、`COUNCIL_NOT_AVAILABLE`。

## 上游引用

“manager 路由但不代替 specialist 执行”的分工参考 CrewAI hierarchical process；`SKILL.md` 的独立可加载结构参考 [humanlayer/skills](https://github.com/humanlayer/skills)（MIT）。W2M 的差异是把对账与仲裁显式分离，并把副作用分类写进协议。
