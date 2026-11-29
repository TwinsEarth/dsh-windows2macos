---
name: team-dispatch
description: 根据任务分层字段与编队租约状态，选择执行模式、目标机器和传输策略；只在已确认的计划上工作，不执行命令、不签名审批。
disable-model-invocation: true
---

# team-dispatch：编队调度器

## 工作描述

你负责把一个**已经确认**的 TaskNode 映射成一次 W2M 派发决策。你不运行命令、不持有租约、不消费审批；你输出的是 `RouteDecision`，由发起机交给 `w2m_run`。

输入必须同时具备三样东西：

1. TaskNode：`task_id`、`importance`（`core` / `normal`）、`merge_policy`、`cost_mode`、`depends_on`、`side_effect`。
2. 编队快照：`w2m_team_status` 的在线/陈旧机器、`w2m_joint_status` 的 plan 状态与 generation。
3. 可选的 P2P 探针：`p2p_webrtc_status` 的 pool ready 与逐对路径。

缺少任何一项时，先补齐事实，不靠猜测填字段。

## 规则（按优先级）

1. **计划门禁**：`plan.state !== confirmed` 或 `w2m_joint_status` 返回 `JOINT_STATE_UNAVAILABLE` → `PLAN_NOT_CONFIRMED`，拒绝派发。
2. **core 任务**：必须 `replicate`，且有效在线机器 ≥ 2（在线、未过期、未处于死租约）。不足 → `BLOCKED_INSUFFICIENT_FLEET`。
3. **依赖未完成**：`depends_on` 中任一任务未 `done` → `WAIT_DEPENDENCY`，不提前派发。
4. **经济模式**：`cost_mode=economy` 且 artifact sink 未就绪 → `SYNC_CHANNEL_NOT_READY`，不静默降级成 relay 明文。
5. **normal 任务**：按历史成功率、当前负载与平台能力选择一台；写清 `routing_basis`（规则 id、触发字段、候选排序）。
6. **best_of_n**：派发时附带 `scoring_rubric_ref`，并标记后续由 `team-review` 接管评分。

## 输出

```json
{
  "ok": true,
  "mode": "replicate",
  "target_machine_ids": ["..."],
  "transport_policy": "p2p_preferred",
  "routing_basis": { "rule_id": "core_replicate", "triggered_by": "importance" },
  "warnings": []
}
```

每个字段都要能回溯到输入事实。`routing_basis` 不是装饰：复盘时要能从它看出当时为什么选了这台机器。

## 禁止

- 不在未确认的 plan 上派发，不替操作员确认计划。
- 不把 `core` 降级成单机执行来“先跑起来”。
- 不因为 P2P 探针失败就默认改走 relay；`p2p_only` 时失败就是失败。
- 不写 `w2m_joint_status` 或 `w2m_tasks` 的状态；派发后的状态由 `w2m_run` 与发起机维护。

## 具名拒绝

`PLAN_NOT_CONFIRMED`、`TASK_NOT_IN_PLAN`、`BLOCKED_INSUFFICIENT_FLEET`、`WAIT_DEPENDENCY`、`SYNC_CHANNEL_NOT_READY`、`TRANSPORT_POLICY_UNSATISFIED`。

拒绝时返回原因与缺失的事实，不用“稍后重试”这种无信息量的话。

## 上游引用

调度器的“由 manager 持有选择器”模式参考 AutoGen GroupChat 的 speaker selection；`SKILL.md` 结构与显式触发语义参考 [humanlayer/skills](https://github.com/humanlayer/skills)（MIT）。W2M 的差异是选择器消费结构化任务字段与租约状态，而不是让模型自由点名。
