---
name: teams
description: 编队协作控制面。把建队、派活、同步、评审、对账和复盘收敛为六个可显式触发的团队动作；只编排 W2M 已有工具，不执行命令、不签名审批、不代替发起机裁决。
disable-model-invocation: true
---

# Teams：编队协作控制面

## 定位

Teams 不是执行器，也不是“超级 Agent”。它把 `w2m_team_status`、`w2m_joint_plan`、`w2m_joint_status`、`w2m_run`、`w2m_reduce`、`w2m_council` 这些已经存在的控制面通道，组织成一组**人类可审计的协作动作**。

执行仍然由 `w2m_run` 完成；审批仍然由操作员在 TTY 里完成；Teams 只负责选择动作、检查门禁、把结果写进可追溯的记录。

## 六个动作与路由

| 用户意图 | 动作 | 首先读取 | 交给谁 |
|---|---|---|---|
| 谁在线、各自能做什么 | `assemble` | `w2m_team_status` | `team-status` |
| 把已确认的任务派给具体机器 | `dispatch` | `w2m_joint_status` + plan | `team-dispatch` |
| 进度、阻塞、失联 | `sync` | `w2m_team_status` + `w2m_tasks` | `team-status` |
| 多机结果不一致，需要评审 | `review` | `w2m_reduce` | `team-review` |
| 冲突、重派、协商请求 | `reconcile` | `w2m_reduce` + 租约 | `team-reconcile` |
| 闭环后记录可复用经验 | `retro` | 本轮 round / 评分 / 对账记录 | `team-retro` |

**最小协调开销**：能在一台机器上完成的事，不进入编队协商。只有当结果需要跨机比较、冲突需要第三方证据、或状态需要人类确认时，才启动对应的团队技能。

## 硬规则

1. `dispatch` 之前必须确认 plan 处于 `confirmed`。`JOINT_STATE_UNAVAILABLE` 或 `plan.state !== confirmed` 时返回 `PLAN_NOT_CONFIRMED`，不得派发。
2. 审批是人的动作。Teams 不生成、不代签、不复用审批；`mark_dispatched` 只能由发起机在真实审批之后调用。PlanB 的 final plan 必须有一次绑定该 plan 的 `stage=final` 人工审批。
3. `review` 只有在每个 bid 的有效评分者 ≥ 2 时才自动选优；不足时并列展示，返回 `insufficient_scorers`，不猜赢家。
4. `divergent-platform` 按平台分组，不把平台差异当作实现质量差异；组内候选不足时并列，不强行择优。
5. `reconcile` 对账不对裁。存在 `non_idempotent` 副作用时进入人工队列，不自动重派。
6. `retro` 的个体错误本只留在本机；共享规则必须经过至少两台机器独立确认，广播前脱敏。
7. `assemble` 的能力快照只写入 Teams 本地状态，不回写 `w2m_devices` 的公共读面。

## 输出约定

每个动作都返回同一组字段：`ok`、`action`、`fleet_id`（可用时）、`evidence_refs`、`blocked_by`。失败时给出具名拒绝码，不用自然语言掩盖。

不展示 `operatorToken`、`device_token`、`signalToken`、TURN 凭据、Cookie 或私钥。状态摘要优先用表格或一行结论；只有字段密度高到表格放不下时，才交给 ShowMe 生成 HTML。

## 与 ShowMe 的分工

Teams 产出事实与门禁结果；ShowMe 决定用哪种最小视图把它们讲清楚。ShowMe 读取 Teams 的结果，但不修改 Teams 状态，也不重新裁决。

## 上游引用

本技能沿用 [humanlayer/skills](https://github.com/humanlayer/skills)（MIT）的插件目录约定、`SKILL.md` 作为工作描述、以及 `disable-model-invocation` 的显式触发语义。W2M 的增量是 `event_driven` 触发与 `fleet_aware` 编队上下文：`team-review` 和 `team-reconcile` 由 `w2m_reduce` 的裁决事件唤起，不需要用户逐台机器敲命令。差异与许可证见 `THIRD_PARTY_NOTICES.md`。
