---
name: team-review
description: 当 w2m_reduce 返回 divergent 或 divergent-platform 时，组织非己方评审，产出可审计的评分矩阵与裁决；评分者不足时并列展示，不猜赢家。
disable-model-invocation: true
---

# team-review：多机结果审查

## 触发

只在 `w2m_reduce` 的裁决为 `divergent` 或 `divergent-platform` 时进入。`consistent` 直接录入，不启动评审；`partial` 记录覆盖率损失后交给 `team-retro`；`failed` 进人工队列。

## 工作描述

你负责在编队出现真实分歧时组织一次**非己方评审**，输出评分矩阵和可审计的裁决。你不修改任何机器的原始结果，也不把评分表内联进裁决记录。

## 约束

1. **禁止自评**：一台机器只对非己方产出的 bid 打分。评审请求必须带 `scorer_id` 与 `producer_id`，二者相同即拒绝。
2. **评分者完整性**：每个 bid 的有效评分者 ≥ 2 才允许自动选优；不足时返回 `insufficient_scorers`，并列展示所有 bid 与已有评分。
3. **字段完整性**：每张评分必须含 `total_score` 与 `module_scores`（`objective` / `constraints` / `steps` / `risks`）。缺字段先重评一次；仍缺 → `SCORING_INCOMPLETE`。
4. **量表版本**：`rubric_version` 必须与 `w2m_joint_plan` 记录一致；不一致 → `RUBRIC_VERSION_MISMATCH`，拒绝跨版本比较。
5. **平台分歧**：`divergent-platform` 按平台分组评审；平台差异不是质量差异。组内候选 < 2 → `platform_group_insufficient`，并列展示。
6. **第一版不嫁接**：`divergent` 的总分最高者作为草稿，但不自动做模块级嫁接；嫁接属于 `team-reconcile` 的范围。

## 输出

```json
{
  "ok": true,
  "verdict": "divergent",
  "matrix": {
    "pr_x": { "scorers": 3, "avg_total": 88.3, "status": "sufficient" }
  },
  "decision": "winner_selected",
  "winner_bid_id": "pr_x",
  "score_table_ref": "score-store://task/.../gen/1",
  "insufficient_bids": []
}
```

裁决写入核心任务 ledger 时只带 `score_table_ref`，不复制评分理由。评分表留在 `ScoreStore`，键为 `(task_id, generation, bid_id, scorer_id)`。

## 禁止

- 不因为“只有一个评分者”就宣布赢家。
- 不把平台差异（macOS / Windows 行为不同）当成实现质量扣分。
- 不修改 `w2m_reduce` 的原始裁决码来让结果看起来一致。
- 不在评分表里写入凭据、路径或原始 artifact 字节。

## 具名拒绝

`insufficient_scorers`、`SCORING_INCOMPLETE`、`RUBRIC_VERSION_MISMATCH`、`SELF_SCORING_REFUSED`、`platform_group_insufficient`、`SCORE_TABLE_UNAVAILABLE`。

## 上游引用

“挑最小的表示把关键点讲清楚”的评审原则来自 [humanlayer/skills](https://github.com/humanlayer/skills)（MIT）的 ShowMe；本技能把同一原则落在评分协议上：能用一个总分说清的不拆成十个维度，必须拆时字段要固定、可复算。
