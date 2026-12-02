# ShowMe：W2M 结果驱动的自动可视化

## 结论先行

ShowMe 不是“再加一种图表格式”，而是把 HumanLayer 上游的**用户驱动**可视化改造成 W2M 的
**结果驱动**可视化，并让编队裁决成为视图选择的第一优先级：

- **选择**：`src/plugin/show-me.mjs` 的纯函数 `selectShowMe()` 根据结果结构选视图，不调用 LLM；
- **裁决优先**：`w2m_reduce` 的六态裁决（`consistent` / `divergent` / `divergent-platform` /
  `partial` / `failed` / `unverifiable`）先于话题形状决定视图语义；
- **呈现**：`src/plugin/tools.mjs` 的共享 `jsonOutput.presentationMeta()` / `presentResult()` 让工具卡
  自动换成选中的视图，而不是原始 JSON；
- **落盘**：`w2m_show_me` 把同一份选择渲染成自包含 HTML，写入 `<stateDir>/show-me`，返回
  `html_path`、`html_url`、`html_sha256`、`html_bytes`，并标记 `html_scope:"local"` /
  `html_cross_machine:"data_plane_not_ready"`；
- **触发**：结果驱动自动执行；用户显式触发可把 `SKILL_INTENT` 意图广播为 `fleet_intent`，模型
  自触发始终拒绝（`disable-model-invocation: true` 不变）；
- **边界**：failed / unverifiable 不画装饰图；partial 只标注覆盖率损失，不进入评分；HTML 不跨机
  同步；不输出任何凭据。

## 上游与引用

本实现改编自 **HumanLayer `skills`**：

- 仓库：<https://github.com/humanlayer/skills>
- 上游技能：`plugins/show-me/skills/show-me/SKILL.md`
- 许可证：MIT，Copyright (c) 2026 HumanLayer
- 完整 MIT 文本：根目录 `THIRD_PARTY_NOTICES.md`
- 安装包内声明：`THIRD_PARTY_NOTICES.md`（`package.json.files` 已包含根目录文件）

上游的核心主张是“用伪代码、调用树、组件树、浅文件树、Mermaid、语义 diff、完整代码块或聚焦
HTML 可视化当前话题，少废话；选最小视图，不为了画而画”。W2M 保留七种词汇和克制，但触发与
决策路径不同：

| 维度     | HumanLayer 上游      | W2M ShowMe                                                       |
| -------- | -------------------- | ---------------------------------------------------------------- |
| 触发     | 用户输入 `/show-me`  | 结果返回后自动；用户显式触发可传播编队意图                       |
| 决策     | Agent 语义判断       | 纯函数：裁决优先，其次结构；可审计、可复现                       |
| 输出     | 对话内文本/临时 HTML | 有界 Markdown + 受控本地 HTML                                    |
| 数量     | 模型可自由选         | 一个主视图，最多一个辅助视图                                     |
| 机器可读 | 无                   | `visual_type` / `verdict` / `secondary` / `reason` / `rationale` |

**没有做字节级复制**，也没有把上游的 `/show-me` 命令搬进 W2M。引用是承认来源，不是声称上游
为 W2M 背书。

## 七种视图

| #   | 话题                       | 视图               | 说明                                     |
| --- | -------------------------- | ------------------ | ---------------------------------------- |
| 1   | 逻辑 / 算法                | `pseudocode`       | 编号伪代码，保留真实分支和条件           |
| 2   | 运行时控制流               | `call_tree`        | 真实调用/步骤层级，不补不存在的节点      |
| 3   | UI 结构                    | `component_tree`   | 带文件路径、props 数量、状态名           |
| 4   | 文件职责 / 重构范围        | `file_tree`        | 只保留一层：顶层目录 + 文件数 + 根文件   |
| 5   | 组件交互 / 控制流 / 数据流 | `mermaid_sequence` | 真实参与者和真实事件                     |
| 6   | 变更点                     | `diff`             | diff 形状匹配主题；组件变更走组件树 diff |
| 7   | 大部分是新内容             | `code_block`       | 完整代码块，不用 diff 表示整体替换       |

**HTML 是最后手段**：仅当 `report` / `text` 超过 240 字符且没有任何更强结构时，才选
`html_infographic`。HTML 自包含、无脚本、无远程 URL，写入本机 artifact 目录。

`file_tree_diff` 和 `component_tree_diff` 作为旧类型保留，用于显式带 `status` / `change` 的变更
列表；新选择优先使用七种规范视图。

## 选择顺序

选择器只匹配结构，不做语义猜测。顺序是固定的：

1. `show_me.type` / `visual_hint` / `kind` 强制类型（显式优先，记录 `rationale`）；
2. `ok:false` / `state=failed|unverifiable` → 硬失败，`text_summary`，不渲染；
3. **编队裁决优先**：读 `verdict` / `verdict.kind`、`gate_state`、`six_state`、`six_state_gate.state`、
   `round.six_state`、`round.gate_state`、`tally.gate_state`、`tally.tally.gate_state`、
   `round.tally.gate_state`、`gate.state`、`round.six_state_gate.state`；
4. 裁决为 `failed` / `unverifiable` → `text_summary`，`shouldRender:false`，summary 指向错误码或锚点失配；
5. 无裁决但 `state=partial` → 旧行为：`text_summary`，`reason:"failed_result"`；
6. `tally` / `ranking` / `scores` 且含 `sum|average|score|weighted_score` → `score_matrix`；
7. `events` / `timeline` 且有 `from|to` → `mermaid_sequence`；
8. `states` / `state_history` / `transitions` → `mermaid_flowchart`；
9. `machines` / `devices` / `tasks` / `proposals` → `fleet_status`；
10. `task_tree` / `tree` / `steps` → `call_tree`；
11. `components` 带 `status|change` → `component_tree_diff`；否则 `components` 带 `children|props|file` → `component_tree`；
12. `files` 带 `status|change|patch|diff` → `file_tree_diff`；否则文件列表 → `file_tree`；
13. `pseudocode` / `algorithm` / `plan_steps` → `pseudocode`；
14. `differences` / `diff` → `diff`；
15. `code` / `full_content` / `new_content`（或 `content` 且 `is_new|mode=new`）→ `code_block`；
16. `report` / `text` 超过 240 字符 → `html_infographic`；
17. 其余 → `text_summary`，不渲染。

`text_summary` 是**失败关闭**，不是兜底图表：没有结构就不画。

## 编队裁决映射

| 裁决                 | 主视图                                            | 辅助         | 约束                                |
| -------------------- | ------------------------------------------------- | ------------ | ----------------------------------- |
| `consistent`         | `file_tree` / `mermaid_sequence` / `fleet_status` | —            | 一致就只给结构，不展开细节          |
| `divergent-platform` | `diff`（按平台分组）                              | —            | 平台差异不是实现质量差异，不选赢家  |
| `divergent`          | `call_tree`                                       | `pseudocode` | 展示执行路径分歧，不展示分数高低    |
| `partial`            | `file_tree` + 覆盖率标注                          | —            | 标注缺失票数/机器，不进入评分或择优 |
| `failed`             | `text_summary`                                    | —            | 直接指向错误码/失败原因，不画图     |
| `unverifiable`       | `text_summary`                                    | —            | 直接指向锚点失配，不画图            |

`divergent_platform` 与 `divergent-platform` 归一为同一态。任务态 `state=partial` 不会被误当成
编队裁决。

## 文件

| 文件                                       | 作用                                                           |
| ------------------------------------------ | -------------------------------------------------------------- |
| `src/plugin/show-me.mjs`                   | 纯选择器、七视图渲染、自包含 HTML、共享 `jsonOutput` 扩展      |
| `src/plugin/show-me/selector.mjs`          | 选择器稳定入口：类型、裁决解析、`selectShowMe`                 |
| `src/plugin/show-me/renderer.mjs`          | 渲染器稳定入口：`renderShowMeView`、HTML、公开投影             |
| `src/plugin/show-me/dispatcher.mjs`        | 触发语义、意图广播、`visualization_divergent` 合并、后处理附加 |
| `src/plugin/tools/show-me.mjs`             | `w2m_show_me` 工具：解析 source、写 HTML、返回 JSON            |
| `src/plugin/skill-registry.mjs`            | Skill 子插件发现/校验；`skills/` 即注册表                      |
| `src/plugin/teams/skill-registry.mjs`      | `result_driven` / `fleet_aware` 注册与结果工具路由             |
| `src/plugin/teams/registry.json`           | `show-me` 注册表条目                                           |
| `skills/show-me/SKILL.md`                  | Agent 行为契约：七视图、裁决优先、触发语义、数据边界           |
| `skills/show-me/scripts/select-visual.mjs` | 无 DSH 工具时的独立 CLI 兜底                                   |
| `skills/show-me/UPSTREAM.md`               | 上游差异简表                                                   |
| `THIRD_PARTY_NOTICES.md`                   | MIT 归属与完整许可证                                           |
| `test/show-me-fleet.test.mjs`              | 七视图、六态裁决、dispatcher、注册表                           |
| `test/show-me.test.mjs`                    | 选择、渲染、转义、预算、presentResult 定向测试                 |
| `test/show-me-tool.test.mjs`               | 工具写盘、trigger 拒绝、裁决优先                               |
| `test/show-me-teams.test.mjs`              | `roster.members` 自动舰队表                                    |

## 工具契约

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

- `task_id`：读取 `/v1/tasks/{id}/report?format=json`；
- `round_id`：读取本机 `FleetJointService.status({roundId, includeFinal:true})`；
- `result_json`：直接使用调用方已经拿到的结果，避免重复请求；
- `kind`：强制一种视图，默认自动；
- `format`：`auto` / `markdown` / `html`；
- `write_html`：覆盖本次 `showMe.html` 设置；
- `trigger`：`result_driven`（默认）/ `user_command` / `fleet_intent` / `model_autonomous`；
- `origin_machine_id`：`user_command` 的意图来源，仅写入 `intent.origin`，不用于授权。

成功返回：

```json
{
  "ok": true,
  "visual_type": "call_tree",
  "visual_label": "调用/步骤树",
  "reason": "verdict_divergent",
  "title": "步骤树",
  "summary": "4 行 · 辅助：伪代码",
  "markdown": "**步骤树** ...",
  "render": "markdown",
  "verdict": "divergent",
  "secondary": "pseudocode",
  "secondary_label": "伪代码",
  "rationale": "round.six_state=divergent: 用调用树展示执行路径分歧，伪代码补充关键逻辑",
  "trigger": "result_driven",
  "source": "result_json",
  "html_path": "/.../.w2m/show-me/show-me-jr_xxxx-abcd1234.html",
  "html_url": "file:///.../.w2m/show-me/show-me-jr_xxxx-abcd1234.html",
  "html_sha256": "…",
  "html_bytes": 12345,
  "html_scope": "local",
  "html_cross_machine": "data_plane_not_ready"
}
```

没有可识别结构时返回 `ok:false` + `code:"SHOW_ME_NO_VISUAL"`，调用方保留原结果，不生成空图。
对于 `failed` / `unverifiable`，同一返回体会带 `verdict` 与指向错误/锚点的 `summary`，但
`visual_type` 仍是 `text_summary`，不渲染。

`trigger="model_autonomous"` 直接抛出 `USER_INVOCATION_REQUIRED`，对应
`disable-model-invocation: true`。`trigger="user_command"` 返回：

```json
{
  "intent": {
    "type": "SKILL_INTENT",
    "skill": "show-me",
    "origin": "hsd",
    "fleet_id": "fleet-1",
    "trigger": "fleet_intent"
  }
}
```

意图里没有 `markdown` / `html_path`，避免把某一台机器的视图内容当成全网事实。

## 编队内传播

`src/plugin/show-me/dispatcher.mjs` 区分三种允许的触发源：

| trigger            | 行为                                                                |
| ------------------ | ------------------------------------------------------------------- |
| `result_driven`    | 结果返回后自动后处理；每台机器独立选择                              |
| `user_command`     | 本机渲染，并生成 `SKILL_INTENT` 控制事件供上层广播为 `fleet_intent` |
| `fleet_intent`     | 接收机以本地 `w2m_reduce` 快照独立选择，不接收发起机的视图字节      |
| `model_autonomous` | 拒绝，`USER_INVOCATION_REQUIRED`                                    |

多机选择不一致时，`mergeFleetSelections()` 返回 `visualization_divergent:true`，保留每台机器的
`machine_id` / `type` / `reason` / `verdict`，不取平均、不覆盖、不强行统一。

`attachVisualization()` 是**后处理**：返回 `{...result, visualization}` 的新对象，原
`w2m_reduce` 结果不被修改；`enabled:false` 时原样返回并标记 `skipped`。

## 自动工具卡

`createJsonOutput(cfg.showMe)` 返回的 output 仍有：

- `schema`：`{type:"string"}`，模型侧看到的仍是原始 JSON；
- `render`：原样文本，不改任务结果；
- `presentationMeta`：解析结果并选择，返回 `{show_me: publicSelection}`（无结构或不可渲染则 `null`）；
- `presentResult`：只把 `result.meta.show_me` 的 `markdown` 放进 generic 卡片。

`publicSelection` 只投影 `type/label/reason/title/summary/markdown/render/secondary/
secondary_label/verdict/rationale`，不携带原始结果，也不携带凭据。

这意味着**不需要改每个工具的返回字符串**，也不会改变模型拿到的工具结果。UI 是否消费
`presentResult` 取决于宿主；不支持 `presentResult` 的宿主仍显示原始 JSON，这是安全的降级路径，
不是伪造“已可视化”。

## 技能注册表

`src/plugin/teams/registry.json` 新增第 7 条：

```json
{
  "name": "show-me",
  "path": "show-me/SKILL.md",
  "invocation": "result_driven",
  "fleet_aware": true,
  "applies_to": ["w2m_reduce", "w2m_joint_status", "w2m_team_status", "w2m_report", "w2m_wait", "w2m_tasks"]
}
```

约束：

- `invocation:"result_driven"` 表示它在 W2M 结果产出后运行，不拥有 `trigger_events`；
- `fleet_aware:true` 表示它消费编队裁决；
- `applies_to` 限定挂载点，避免在派发前或执行中误触发；
- SKILL.md 仍必须 `disable-model-invocation: true`，否则注册表校验失败。

`w2m_team_skills({action:"route", result_tool:"w2m_reduce"})` 路由到 `show-me`；
`w2m_team_skills({action:"route", event:"w2m_reduce.divergent"})` 仍路由到 `team-review`。
结果工具与事件是两套路由，ShowMe 不抢 `team-review` 的事件。

## 配置

`showMe` 是插件顶层配置，默认：

```yaml
showMe:
  enabled: true
  html: true
  maxMarkdownChars: 20000
  maxHtmlBytes: 262144
  artifactDir: ''
```

设置页主插件 `w2m` 分组里的 `ShowMe 结果可视化` JSON 字段可改这些值（JSON 对象，不是独立 Cordis 行）。`enabled:false` 时：

- `w2m_show_me` 抛出 `SHOW_ME_DISABLED`；
- 共享 `jsonOutput.presentationMeta` 返回 `null`，工具卡保持原始结果；
- SKILL.md 不再自动触发。

ShowMe 不改变 `transport_policy`、P2P、relay、allowlist、operator token 或 grant 门禁。

## 安全边界

1. **不输出凭据**：选择器只读展示字段；`publicSelection` 不携带原始结果；测试含 token canary。
2. **路径受限**：默认 `<stateDir>/show-me`，文件名由 `safeId()` 生成，不允许调用方传路径。
3. **HTML 自包含**：内联 CSS，无 CDN、无脚本、无远程字体；机器名等字段 HTML 转义。
4. **预算**：`maxMarkdownChars` 截断 Markdown；`maxHtmlBytes` 超限返回 `html_skipped`，不写半成品。
5. **不承诺跨机**：`html_path` 是本机 artifact；返回 `html_scope:"local"` 与
   `html_cross_machine:"data_plane_not_ready"`，跨机查看仍走 W2M 自己的数据面。
6. **失败不美化**：`failed` / `unverifiable` / 任务态 `partial` 保留结构化错误/覆盖率。

## 验证

```bash
node --test --test-force-exit test/show-me-fleet.test.mjs test/show-me.test.mjs test/show-me-tool.test.mjs test/show-me-teams.test.mjs
node --test --test-force-exit test/teams-skill-registry.test.mjs test/teams-skills-tool.test.mjs
node skills/show-me/scripts/select-visual.mjs --result result.json --out view.html
node scripts/skill-check.mjs skills
```

`test/show-me-fleet.test.mjs` 覆盖：七视图、六态裁决优先级、`divergent_platform` 归一、
`visualization_divergent` 合并、`model_autonomous` 拒绝、`result_driven` 注册与结果工具路由。
`test/show-me.test.mjs` 覆盖：结构选择、强制类型、disabled、无结构降级、HTML 自包含与转义、
`maxMarkdownChars`、`presentResult` 卡片。
`test/show-me-tool.test.mjs` 覆盖：`result_json` / 异步 `round_id` / HTML 写盘与 SHA /
`format=markdown` / `SHOW_ME_DISABLED` / `SHOW_ME_INPUT_REQUIRED` / `SHOW_ME_NO_VISUAL` /
`USER_INVOCATION_REQUIRED` / HTML 跨机标记。

## 非目标

- 不注册 `/show-me` 斜杠命令；`user_command` 由工具参数表达；
- 不把 HTML 上传到远端或承诺跨机同步；
- 不替代评分、任务执行、P2P 或 relay；
- 不根据用户偏好强行选图；视图由编队裁决和结果结构决定；
- 不让模型自触发，也不让 ShowMe 改写 `w2m_reduce` 的输出。
