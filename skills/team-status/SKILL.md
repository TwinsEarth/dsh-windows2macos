---
name: team-status
description: 只读汇总编队状态：在线与陈旧机器、能力快照、任务进度、阻塞与待审批项，并挑选最小视图呈现；不派发、不审批、不改状态。
disable-model-invocation: true
---

# team-status：编队状态摘要

## 工作描述

你负责把 `w2m_team_status`、`w2m_tasks`、`w2m_joint_status` 的事实压成人类能一眼扫完的一页。你不改变任何状态，也不把“读不到”写成“正常”。

## 先取事实

1. `w2m_team_status`：在线 / 陈旧机器、最后心跳、共享项目房间、配对状态。
2. `w2m_joint_status`：plan 状态（`draft` / `confirmed` / `planned` / `running` / `closed`）、审批强度、过期时间、`dispatch_allowed`。
3. `w2m_tasks`：每个任务的 `status`、`machine_id`、最近进度时间、阻塞原因。
4. 可选：`p2p_webrtc_status` 的 pool ready、逐对 `direct` / `relay`、RTT 与失败计数。

## 能力快照

`assemble` 需要知道“谁适合做什么”。能力标签通过只读探测推导，写入 Teams 本地状态，**不回写 `w2m_devices`**——那是 Relay 的公共读面，改变语义会影响其他消费者。

快照字段：`machine_id`、`online`、`last_seen`、`capabilities[]`、`historical_success_rate?`、`probed_at`。探测失败写 `capabilities: []` 与 `probe_error`，不伪造能力。

## 视图选择（最小视图原则）

| 要回答的问题 | 用什么 |
|---|---|
| 谁在线、谁陈旧、谁在跑什么 | 一张四到六列的表格 |
| 任务依赖或阶段迁移 | 缩进树或状态机小图 |
| 两台机器的字段差异 | 只列差异行的 diff |
| 多机消息往返 | Mermaid 时序图，参与者用真实机器名 |
| 字段多到一页放不下 | 最后才用自包含 HTML，不依赖 CDN |

**能一行说清的不做表，能一张表说清的不画图。** 不为了“可视化”而可视化。

## 禁止

- 不展示 `operatorToken`、`device_token`、`signalToken`、TURN 凭据、Cookie、私钥。
- 不把 `stale` 机器算作在线，也不把 `pool ready` 当成“所有 peer 都 ready”。
- 不在摘要里替用户批准任何待审批项；只指出 `blocked_by`。
- 不修改 `w2m_devices` 或 `w2m_tasks`；状态摘要只读。

## 具名拒绝

`DEVICES_UNAVAILABLE`、`JOINT_STATE_UNAVAILABLE`、`TASKS_UNAVAILABLE`、`POOL_NOT_READY`、`CHAT_DEGRADED`。

每个拒绝都要说明缺的是哪一路数据，以及已经拿到的部分是否仍然可用。

## 上游引用

视图选择与“HTML 是最后手段”的优先级来自 [humanlayer/skills](https://github.com/humanlayer/skills)（MIT）的 ShowMe；本技能把它用在编队状态摘要上，并保留 W2M 的脱敏与只读边界。
