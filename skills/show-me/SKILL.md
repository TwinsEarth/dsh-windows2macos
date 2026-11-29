---
name: show-me
description: 在 W2M 舰队、PlanA/PlanB、任务聚合或 reduce 结果返回后，自动选择并渲染最小合适的可视化，而不是把结果原样当纯文本倾倒。支持舰队状态表、评分矩阵、diff、步骤树、文件树、伪代码、Mermaid 时序/流程图和聚焦 HTML 信息图。
---

# ShowMe：结果驱动的自动可视化

## 这个技能解决什么

上游 `humanlayer/skills` 的 ShowMe 是**用户驱动**的：用户输入 `/show-me`，Agent 再判断当前话题该画什么。W2M 需要的是**结果驱动**：W2M 工具已经返回了结构化结果，插件在结果返回后自动判断是否需要可视化、用哪一种，而不是等用户再喊一次。

**默认行为：只要本轮有 W2M 结果，就先调用 `w2m_show_me`，再用它返回的 `markdown` / `html_path` 组织答复。** 不要先输出一大段原始 JSON，再补一张图；原始 JSON 只在用户明确要求、或没有可用视觉结构时保留。

## 触发时机

以下工具**成功返回后**，在给用户的最终答复之前触发：

| 结果来源 | 调用方式 |
|---|---|
| `w2m_wait` | `w2m_show_me({ task_id })`，或把 `w2m_wait` 的 JSON 放进 `result_json` |
| `w2m_report`（`format=json`） | `w2m_show_me({ task_id })` 或 `result_json` |
| `w2m_reduce` | `w2m_show_me({ result_json })`，优先用 reduce 的聚合结果 |
| `w2m_joint_status` / `w2m_joint_round` | `w2m_show_me({ round_id })`，或 `result_json` |
| `w2m_devices` / `w2m_tasks` | `w2m_show_me({ result_json })` |
| 任意已经带有 `visual_type` / `markdown` 的 W2M 结果 | 直接使用该结果，不重复生成 |

**不要触发的情况：**

- `ok:false`、`state=failed`、`partial`、`unverifiable`：这些结果应展示结构化错误、覆盖率、阻断原因，不要用装饰性图表掩盖失败。
- 只有一个标量（例如 `ok:true` 和一个数字）：没有可比较的结构，保留原文即可。
- `showMe.enabled=false`：尊重配置，不调用。
- 用户明确要求“原样 JSON / 不要可视化”。

## 调用后的输出规则

1. **先给结论**：用 `summary` 或 `title` 一句话说明结果，再放可视化。
2. **正文只放 `markdown`**：`w2m_show_me` 返回的 `markdown` 已经是最小视图，不要再自己重画一份。可以对它做轻微裁剪，但不能改数字、机器名、哈希或状态。
3. **HTML**：如果返回了 `html_path`，把它作为可打开的本地 artifact 交付；不要把 HTML 正文直接倒进聊天。若当前 UI 不支持文件卡，明确给出绝对路径。
4. **最多两种视图**：一个主视图 + 一个辅助视图（例如舰队表 + 差异 diff）。不要为了“丰富”把六种图都放上。
5. **不重复**：工具卡已经展示了可视化时，正文只保留结论和链接，不再把同一张表复制一遍。

## 选择原则

**由结果的内容决定，不由用户偏好决定。** 目标是用最小的视图让关键点变清楚，不是为了有图而有图。

| 结果特征 | 首选 | 说明 |
|---|---|---|
| 多台机器、退出码、传输、字节、SHA | `fleet_status` | 舰队状态表；有差异时附 diff |
| proposal / ranking / 总分 / 均分 / 冠军 | `score_matrix` | 评分矩阵和强度条；不要用 Mermaid 画密集数值 |
| 两台或多台机器的字段不一致 | `diff` | 只展示差异行，不重抄全量 |
| 任务树、步骤、调用链 | `call_tree` | 缩进树，保留真实步骤名 |
| 目录/文件增删 | `file_tree_diff` | 只展示变更层级 |
| 组件结构变化 | `component_tree_diff` | 组件树 + 变更标记 |
| 算法/控制流/执行计划 | `pseudocode` | 编号伪代码 |
| 多机消息、dispatch、回传 | `mermaid_sequence` | 真实参与者和真实事件 |
| 状态机、阶段迁移 | `mermaid_flowchart` | 真实状态和迁移 |
| 概念密集、字段很多、需要一页看完 | `html_infographic` | 自包含 HTML，不依赖 CDN |
| 没有可识别结构 | `text_summary` | 不强行画图 |

选择器是纯函数：`src/plugin/show-me.mjs` 的 `selectShowMe()`。它不调用 LLM，不消耗评分 Token；同一份结果每次选择同一个视图，便于审计和复现。

## 工具参数

```json
{
  "task_id": "01M8...",
  "round_id": "jr_...",
  "result_json": "{...}",
  "kind": "score_matrix",
  "format": "auto",
  "write_html": true
}
```

- `task_id`、`round_id`、`result_json` 三选一。
- `kind` 可选，强制一种视图；默认自动。
- `format`：`auto` / `markdown` / `html`。
- `write_html`：覆盖本次的 HTML 开关；默认跟随 `showMe.html`。

## 数据边界

- 不把 `operatorToken`、`device_token`、`signalToken`、TURN credential、私钥、Cookie 放进可视化。选择器只读取结果中的机器名、状态、退出码、字节、SHA、评分、步骤等展示字段。
- `html_path` 只写在本机 `showMe.artifactDir`（默认 `<stateDir>/show-me`），不承诺跨机同步；跨机查看仍走 W2M 自己的 artifact / P2P 数据面。
- 不因为 ShowMe 生成 HTML 就上传、发布或外发任何文件。

## 上游引用与差异

本技能改编自 **HumanLayer `skills`**（MIT）：

- 仓库：<https://github.com/humanlayer/skills>
- 上游技能：`plugins/show-me/skills/show-me/SKILL.md`
- 上游许可证：MIT，Copyright (c) 2026 HumanLayer
- 完整声明：`THIRD_PARTY_NOTICES.md`
- 差异说明：`docs/SHOW-ME.md`

**差异必须显式保留：**

1. 上游是 `/show-me` 显式触发；W2M 是结果返回后自动触发。
2. 上游由 Agent 语义判断；W2M 先用纯函数按结构选择，模型只负责把选中的视图呈现出来。
3. 上游的 HTML 通过 shell 打开临时文件；W2M 写入受控 `stateDir/show-me`，并返回 `html_sha256` 和字节数。
4. W2M 不承诺跨机可视化同步，直到 artifact sink 的数据面闭合。

这不是对上游的字节级复制；引用是承认来源，不是把上游行为原样搬过来。
