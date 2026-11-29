# ShowMe：W2M 结果驱动的自动可视化

## 结论先行

ShowMe 不是“再加一种图表格式”，而是把 HumanLayer 上游的**用户驱动**可视化改造成 W2M 的
**结果驱动**可视化：

- **选择**：`src/plugin/show-me.mjs` 的纯函数 `selectShowMe()` 根据结果结构选视图，不调用 LLM；
- **呈现**：`src/plugin/tools.mjs` 的共享 `jsonOutput.presentationMeta()` / `presentResult()` 让工具卡
  自动换成选中的视图，而不是原始 JSON；
- **落盘**：`w2m_show_me` 把同一份选择渲染成自包含 HTML，写入 `<stateDir>/show-me`，返回
  `html_path`、`html_sha256`、`html_bytes`；
- **触发**：`skills/show-me/SKILL.md` 规定 W2M 结果返回后自动调用 `w2m_show_me`，无需用户输入
  `/show-me`；Teams 子插件的 `w2m_team_status` 也走同一 `createJsonOutput`，`roster.members` 自动选舰队表；
- **边界**：failed / partial / unverifiable 不画装饰图；HTML 不跨机同步；不输出任何凭据。

## 上游与引用

本实现改编自 **HumanLayer `skills`**：

- 仓库：<https://github.com/humanlayer/skills>
- 上游技能：`plugins/show-me/skills/show-me/SKILL.md`
- 许可证：MIT，Copyright (c) 2026 HumanLayer
- 完整 MIT 文本：根目录 `THIRD_PARTY_NOTICES.md`
- 安装包内声明：`THIRD_PARTY_NOTICES.md`（`package.json.files` 已包含根目录文件）

上游的核心主张是“用伪代码、调用树、组件树、浅文件树、Mermaid 或聚焦 HTML 可视化当前话题，
少废话；选最小视图，不为了画而画”。W2M 保留词汇和克制，但触发与决策路径不同：

| 维度 | HumanLayer 上游 | W2M ShowMe |
|---|---|---|
| 触发 | 用户输入 `/show-me` | W2M 工具结果返回后自动 |
| 决策 | Agent 语义判断 | 纯函数按结构判定，可审计、可复现 |
| 输出 | 对话内文本/临时 HTML | 有界 Markdown + 受控本地 HTML |
| 数量 | 模型可自由选 | 一个主视图，最多一个辅助视图 |
| 机器可读 | 无 | `visual_type` / `reason` / `markdown` / `html_sha256` |

**没有做字节级复制**，也没有把上游的 `/show-me` 命令搬进 W2M。引用是承认来源，不是声称上游
为 W2M 背书。

## 文件

| 文件 | 作用 |
|---|---|
| `src/plugin/show-me.mjs` | 纯选择器、Markdown 渲染、自包含 HTML、共享 `jsonOutput` 扩展 |
| `src/plugin/tools/show-me.mjs` | `w2m_show_me` 工具：解析 source、写 HTML、返回 JSON |
| `src/plugin/skill-registry.mjs` | Skill 子插件发现/校验；`skills/` 即注册表 |
| `src/plugin/tools/skills.mjs` | `w2m_skills` 只读列出/读取技能 |
| `skills/show-me/SKILL.md` | Agent 行为契约：何时自动触发、怎么呈现、何时不画 |
| `skills/show-me/scripts/select-visual.mjs` | 无 DSH 工具时的独立 CLI 兜底 |
| `skills/show-me/UPSTREAM.md` | 上游差异简表 |
| `THIRD_PARTY_NOTICES.md` | MIT 归属与完整许可证 |
| `test/show-me.test.mjs` | 选择、渲染、转义、预算、presentResult 定向测试 |

## 选择顺序

选择器只匹配结构，不做语义猜测。顺序是固定的：

1. `show_me.type` / `visual_hint` / `kind` 强制类型（显式优先）；
2. `tally` / `ranking` / `scores` 且含 `sum|average|score|weighted_score` → `score_matrix`；
3. `machines` / `devices` / `tasks` → `fleet_status`；
4. `events` / `timeline` 且有 `from|to` → `mermaid_sequence`；
5. `states` / `state_history` / `transitions` → `mermaid_flowchart`；
6. `task_tree` / `tree` / `steps` → `call_tree`；
7. `files` / `changed_files` / `file_changes` → `file_tree_diff`；
8. `components` / `component_changes` → `component_tree_diff`；
9. `pseudocode` / `algorithm` / `plan_steps` → `pseudocode`；
10. `differences` / `diff` → `diff`；
11. `report` / `text` 超过 240 字符且没有更强结构 → `html_infographic`；
12. 其余 → `text_summary`，不渲染。

`text_summary` 是**失败关闭**，不是兜底图表：没有结构就不画。

## 工具契约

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

- `task_id`：读取 `/v1/tasks/{id}/report?format=json`；
- `round_id`：读取本机 `FleetJointService.status({roundId, includeFinal:true})`；
- `result_json`：直接使用调用方已经拿到的结果，避免重复请求；
- `kind`：强制一种视图，默认自动；
- `format`：`auto` / `markdown` / `html`；
- `write_html`：覆盖本次 `showMe.html` 设置。

成功返回：

```json
{
  "ok": true,
  "visual_type": "score_matrix",
  "visual_label": "评分矩阵",
  "reason": "ranking_present",
  "title": "PlanB 评分 · jr_...",
  "summary": "4 个 proposal · 冠军 HSD · 85.5/100",
  "markdown": "**PlanB 评分...**",
  "render": "markdown",
  "source": "round_id",
  "html_path": "/.../.w2m/show-me/show-me-jr_xxxx-abcd1234.html",
  "html_sha256": "…",
  "html_bytes": 12345
}
```

没有可识别结构时返回 `ok:false` + `code:"SHOW_ME_NO_VISUAL"`，调用方保留原结果，不生成空图。

## 自动工具卡

`createJsonOutput(cfg.showMe)` 返回的 output 仍有：

- `schema`：`{type:"string"}`，模型侧看到的仍是原始 JSON；
- `render`：原样文本，不改任务结果；
- `presentationMeta`：解析结果并选择，返回 `{show_me: publicSelection}`（无结构则 `null`）；
- `presentResult`：只把 `result.meta.show_me` 的 `markdown` 放进 generic 卡片。

这意味着**不需要改每个工具的返回字符串**，也不会改变模型拿到的工具结果。UI 是否消费
`presentResult` 取决于宿主；不支持 `presentResult` 的宿主仍显示原始 JSON，这是安全的降级路径，
不是伪造“已可视化”。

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
5. **不承诺跨机**：`html_path` 是本机 artifact；跨机查看仍走 W2M 自己的数据面。
6. **失败不美化**：`ok:false`、`partial`、`unverifiable` 保留结构化错误/覆盖率。

## 验证

```bash
node --test --test-force-exit test/show-me.test.mjs test/show-me-tool.test.mjs test/show-me-teams.test.mjs
node --test --test-force-exit test/skill-registry.test.mjs test/skills-tool.test.mjs
node skills/show-me/scripts/select-visual.mjs --result result.json --out view.html
node scripts/skill-check.mjs skills
```

`test/show-me.test.mjs` 覆盖：fleet / score / diff / tree 选择、强制类型、disabled、无结构降级、
HTML 自包含与转义、`maxMarkdownChars`、`presentResult` 卡片。
`test/show-me-tool.test.mjs` 覆盖：`result_json` / 异步 `round_id` / HTML 写盘与 SHA / `format=markdown` /
`SHOW_ME_DISABLED` / `SHOW_ME_INPUT_REQUIRED` / `SHOW_ME_NO_VISUAL`。

## 非目标

- 不做 `/show-me` 斜杠命令；
- 不把 HTML 上传到远端或承诺跨机同步；
- 不替代评分、任务执行、P2P 或 relay；
- 不根据用户偏好强行选图；视图由结果结构决定。
