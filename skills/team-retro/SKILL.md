---
name: team-retro
description: 编队任务闭环后，把本轮事件收敛成可复用信号：本机 append-only 个体错误本，加上经至少两台机器确认的编队共享规则。
disable-model-invocation: true
---

# team-retro：编队复盘

## 触发

一轮 PlanA / PlanB 进入闭环（closeout 完成，或明确终止）之后。没有闭环事实时不复盘，避免把过程噪音写成结论。

## 工作描述

复盘不是流水账。只记录下一次能改变行为的信号：

1. `ScoreStore` 中的 `insufficient_scorers` / `scoring_incomplete`：说明评分者部署或评分字段有问题。
2. `ReconcileRecord` 中的 `manual_required` / `parallel_retain`：说明冲突类型或平台差异还没被协议覆盖。
3. `RoutingBasis` 中的 `cold_start`：说明下一次同类任务需要历史成功率数据。
4. `w2m_reduce` 的 `partial`：记录覆盖率损失的机器与原因，而不是只记“部分成功”。
5. 审批门禁事件：`PLAN_NOT_CONFIRMED`、`APPROVAL_EXPIRED`、`APPROVAL_STAGE_MISMATCH`，说明流程卡在哪一步。

## 两个输出，物理分开

**个体错误本**：本机 `~/.w2m/retro/<fleet_id>.jsonl`，append-only。每条包含 `error_id`、`task_id`、`symptom`、`root_cause`、`fix_or_rule`、`machine_id`、`recorded_at`。

**编队共享规则**：只收录被 **≥ 2 台机器独立确认**的经验。通过 `w2m_council` 的增量同步通道广播，广播前脱敏：去掉绝对路径、令牌、内网地址和原始 artifact 内容。

## 禁止

- 不把个体错误本全量广播。
- 不把“重试后成功”写成“无问题”；要记录第一次失败的原因。
- 不修改备份仓库；错误本不是灾难恢复快照。
- 不把一次偶发失败上升为编队规则，除非第二台机器独立复现。

## 输出

```json
{
  "ok": true,
  "local_error_book": "~/.w2m/retro/fleet.jsonl",
  "appended": 3,
  "shared_rules_proposed": 1,
  "shared_rules_confirmed": 1,
  "sync": "deferred"
}
```

`sync=deferred` 表示 `w2m_chat` 或 council 通道不可用，本地记录已落盘，但不假装已经同步。

## 上游引用

本地 append-only 迭代记忆的做法参考 [humanlayer/skills](https://github.com/humanlayer/skills)（MIT）中 `build-iterated-agentic-loop` 的 `agent-memory/*.md`；W2M 增加了编队层的多数确认门禁，避免单机经验污染整个编队。
