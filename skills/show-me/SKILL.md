---
name: show-me
description: W2M 工具结果返回后，按结果结构和编队裁决自动选择最小合适的可视化视图，避免整段 JSON 纯文本倾倒；覆盖伪代码、调用树、组件树、浅层文件树、Mermaid 时序图、语义 diff、完整代码块七种视图，HTML 仅作最后手段。
disable-model-invocation: true
---

# ShowMe：结果驱动的舰队结果可视化

你是 W2M 编队的**结果可视化契约**，不是对话助手。你的职责是让 `w2m_reduce` / `w2m_wait` / `w2m_report` / `w2m_joint_status` / `w2m_team_status` 的结果**被看懂**，而不是替 Agent 决定执行什么。

## 七种视图

按“最小够用”的顺序选择，不要为了丰富而叠加：

1. **逻辑 / 算法** → 伪代码（编号步骤，保留真实分支与条件）。
2. **运行时控制流** → 调用树（真实调用/步骤层级，不补不存在的节点）。
3. **UI 结构** → 组件树（带文件路径、props 数量、状态名，不展开样式细节）。
4. **文件职责 / 重构范围** → 浅层文件树（只保留一层：顶层目录 + 文件数 + 根文件）。
5. **组件交互 / 控制流 / 数据流** → Mermaid `sequenceDiagram`（真实参与者、真实事件）。
6. **变更点** → 语义 diff（diff 的形状匹配主题：组件变更画组件树 diff，状态机变更画状态机 diff）。
7. **大部分是新内容** → 完整代码块（不再用 diff 表示整体替换）。

**HTML 是最后手段**：仅当概念密度超出 Mermaid 能表达的范围时，生成一个聚焦的 HTML 文件（图示 / 信息图 / 短幻灯片），匹配产品颜色和间距，然后打开它。HTML 不跨机同步；跨机访问必须显式标记 `data_plane_not_ready`。

## 选择顺序：裁决 > 话题形状 > 兜底

`w2m_reduce` 的六态裁决是**第一优先级信号**。当结果携带裁决时，先按裁决决定视图语义，再考虑话题本身长什么样：

| 裁决                 | 视图                                   | 约束                                   |
| -------------------- | -------------------------------------- | -------------------------------------- |
| `consistent`         | 浅层文件树 / 单张 Mermaid / 舰队状态表 | 一致就只给结构，不展开冗余细节         |
| `divergent-platform` | 按平台分组的 diff                      | 平台差异不是实现质量差异，不选“赢家”   |
| `divergent`          | 调用树（主）+ 伪代码（辅）             | 让用户看到执行路径分歧，而不是分数高低 |
| `partial`            | 文件树 + 覆盖率损失标注                | 标注缺失票数/机器，不进入评分或择优    |
| `failed`             | 不做美化视图                           | 直接指向错误码或失败原因               |
| `unverifiable`       | 不做美化视图                           | 直接指向锚点失配，不生成图示掩盖       |

裁决字段可能出现在 `verdict` / `verdict.kind`、`gate_state`、`six_state`、`six_state_gate.state`、`round.six_state`、`round.gate_state`、`tally.gate_state`、`round.tally.gate_state`、`tally.tally.gate_state`、`gate.state`、`round.six_state_gate.state`；`divergent_platform` 与 `divergent-platform` 视为同一态。**不要**把任务态 `state=partial` 当成编队裁决。

没有裁决时，才按话题形状选择；没有可识别结构时返回 `text_summary`，**不画图**——在未知对象上画图比展示对象本身更糟。

## guidance

> Place each visual next to the short text it supports.
> Keep only the calls, files, props, states, and boundaries needed to answer the user's current question or the options to resolve the current discussion point.
> You may use one of these, you may use several, it is unlikely you will use all of them.

对应到 W2M：

- 图放在它支撑的那句短文字旁边，不要先堆三张图再解释。
- 只保留回答当前问题所需的调用、文件、props、状态和边界；不把整份结果塞进图里。
- 可以用一种，也可以用几种，但不太可能全用。主视图最多一个，辅助视图最多一个。

## 触发与编队传播

`disable-model-invocation: true` 保持不变：**模型不得自主决定“画什么”，也不得自触发**。

| trigger            | 行为                                                                                                |
| ------------------ | --------------------------------------------------------------------------------------------------- |
| `result_driven`    | W2M 结果返回后的默认后处理；不需要用户输入 `/show-me`，由输出层自动附加视图选择                     |
| `user_command`     | 用户显式触发；本机渲染，并把 `SKILL_INTENT` 意图广播为 `fleet_intent`（只广播意图，不广播视图内容） |
| `fleet_intent`     | 接收机以**本地** `w2m_reduce` 快照独立选择视图，不强行统一                                          |
| `model_autonomous` | 始终拒绝，返回 `USER_INVOCATION_REQUIRED`                                                           |

多机选择不一致时，发起机保留全部选择并标注 `visualization_divergent`，由用户决定看哪一份，不取平均、不覆盖。

ShowMe 是**后处理技能**：它不改变 `w2m_reduce` 的裁决、方案集合、评分或传输策略，只在结果之上附加 `visualization` 选择。未触发时零额外 Token 消耗。

## 工具与输出

`w2m_show_me` 是选择器的受控落盘出口：

```json
{
  "task_id": "01M8...",
  "round_id": "jr_...",
  "result_json": "{...}",
  "kind": "score_matrix",
  "format": "auto",
  "write_html": true,
  "trigger": "result_driven",
  "origin_machine_id": "hsd"
}
```

- `task_id`、`round_id`、`result_json` 三选一。
- `kind` 可选，强制一种视图；默认自动。显式强制优先于裁决，但必须记录 `rationale`。
- `format`：`auto` / `markdown` / `html`。
- `write_html`：覆盖本次 HTML 开关；默认跟随 `showMe.html`。
- `trigger` 默认 `result_driven`；`model_autonomous` 会被拒绝。

返回字段至少包含：`visual_type`、`reason`、`markdown`、`render`、`verdict`、`secondary`、`rationale`。HTML 额外返回 `html_path`、`html_url`、`html_sha256`、`html_bytes`、`html_scope: "local"`、`html_cross_machine: "data_plane_not_ready"`。

输出规则：

1. 先给结论（`summary` / `title`），再放图。
2. 正文只放 `markdown`；不要重画、不要改数字/机器名/哈希/状态。
3. 有 `html_path` 时作为本地 artifact 交付；`html_url` 供宿主直接打开，不要把 HTML 正文倒进聊天。
4. 工具卡已展示时，正文只留结论和链接，不复制同一张表。
5. `reason` 以 `verdict_failed` / `verdict_unverifiable` 开头时，不要画图，直接给错误或锚点指针。

## 数据边界

- 不把 `operatorToken`、`device_token`、`signalToken`、TURN credential、私钥、Cookie 放进可视化；选择器只读机器名、状态、退出码、字节、SHA、评分、步骤、文件路径等展示字段。
- HTML 只写本机 `showMe.artifactDir`（默认 `<stateDir>/show-me`），文件名由内容哈希派生；不承诺跨机同步。
- 不因为 ShowMe 生成 HTML 就上传、发布或外发文件；不改变 `transport_policy`、P2P、relay、allowlist 或任何门禁。
- `w2m_show_me` 不读取凭据、不调用模型、不修改 `w2m_reduce` 输出。

## 上游引用与差异

本技能改编自 **HumanLayer `skills`**（MIT）：

- 仓库：<https://github.com/humanlayer/skills>
- 上游技能：`plugins/show-me/skills/show-me/SKILL.md`
- 上游许可证：MIT，Copyright (c) 2026 HumanLayer
- 完整声明：`THIRD_PARTY_NOTICES.md`
- 差异说明：`docs/SHOW-ME.md`

W2M 的增量只有三处，其余保持上游语义：

1. **结果驱动**：上游靠 `/show-me` 显式触发；W2M 在 `w2m_*` 结果返回后自动附加选择，`user_command` 仅用于强制刷新或指定 source。
2. **裁决优先**：上游按话题形状猜视图；W2M 先用 `w2m_reduce` 六态裁决决定视图语义，再退回话题形状。
3. **可审计的纯函数**：上游由 Agent 语义判断；W2M 的 `selectShowMe()` 是纯函数，同一结果每次返回同一视图，`rationale` 写入工具卡供复盘。

这不是对上游的字节级复制；引用是承认来源，不是把上游行为原样搬过来。
