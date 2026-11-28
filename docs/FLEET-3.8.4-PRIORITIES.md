# 联合编队修正优先级（3.8.4）

原表 P0→P4 的顺序不推翻；在 P0 与 P1 之间插入 P0.5。P0.5 是 P1 合并记录的前置条件，不是可选的“文档补充”。

| 优先级 | 事项 | 本轮状态 | 依赖 / 证据 |
| --- | --- | --- | --- |
| P-1 | 手工对照实验 | 协议 + harness + 30×4 合成预跑已完成；验收标准补充“下游结果优先（测试/门禁/人工验收）” | `docs/FLEET-FUSION-EXPERIMENT.md`、`docs/FLEET-FUSION-EXPERIMENT-RESULT.md`；合成结果 `gate=false`，默认仍取最优 |
| P0 | 任务分层字段 + 评分 Agent 结构化输出 | 已落地：`w2m_run` 三字段 all-or-none；评分表 schema/CLI 无独立评分工具 | task-tier 5/5、relay 3/3、score-sheet 10/10 |
| **P0.5** | **评分表持久化 + `rubric_version`** | **已落地：`score_sheet_key` 进入 canonical 哈希；本机 `<stateDir>/joint-scoring/<round>/<machine>/<key>.json` 原子写；换 rubric 换键** | `src/plugin/fleet-joint/score-sheet.mjs`；`persistScoreSheet` 10/10；P1 的前置 |
| P1 | 普通任务 append-only + 核心任务合并记录写入 ledger | 普通任务 ledger + `task.created` 事件已完成；**核心任务合并记录已定义 `task.merged` 形状，但尚未接入 tally/refine tally** | 合并记录必须引用 P0.5 的 `score_sheet_key` + `rubric_version`；见 `docs/JOINT-SCORING-AGENT.md` §6 |
| P2 | 评分 Agent 独立部署 | 契约已写明“独立进程/独立 DSH Agent、只读、不派发”；四机实网未验证 | `docs/JOINT-SCORING-AGENT.md` §4 |
| P3 | 专业模式规则路由 | 已落地 `routing_basis`：`cold_start` 时 `critical` 强制多机、其余单机；`history_samples>=5` 后才按 divergent 率阈值 | `negotiateRoute` + `w2m_joint_round action=negotiate`；policy 8/8、joint-tools 2/2 |
| P4 | 经济模式（依赖 artifact sink） | 已显式 `sync_channel_not_ready=true` / `SYNC_CHANNEL_NOT_READY`；不启用生产同步 | artifact sink / 哈希同步协议未闭合 |

## P0.5 为什么必须在 P1 之前

没有稳定键，合并记录只能写“某次评分大概是多少”，无法回答：

- 这条合并用的是哪一版 rubric；
- 同一轮、同一机器、同一候选池的评分表能否被重新取回；
- 两条合并记录是不是同一张评分表。

因此 `score_sheet_key` 的哈希域包含 `rubric_version`，且持久化文件以键命名；P1 的 `task.merged` 只引用键，不内联评分表正文。

## P3 冷启动的审计口径

`routing_basis` 现在有三种：

- `cold_start`：`history_samples < 5`，规则退化为“core（critical）强制多机，其余单机”；
- `history`：样本足够，按 `history_divergence_rate` 与 `0.25` 阈值；
- `policy_fixed`：tycoon/economy 的固定策略，不由历史率决定。

复盘时必须区分“规则判断单机是对的”和“没有数据所以默认单机”：前者是 `history` 且低 divergent 率，后者是 `cold_start`。没有这个字段，二者在报告里看起来一样。

## 本轮未完成

- P1 的 `task.merged` 还没有调用方；`w2m_joint_round` 的 tally/refine tally 尚未写入这个 ledger 记录。
- P2 只有部署契约，没有四机独立评分现场证据。
- P3 的历史 divergent 率还没有真实样本；`cold_start` 是当前实际路径。
- P4 的 artifact sink/哈希同步仍未闭合。

## 整体闭环状态：未闭环

3.8.4 的代码、单机协议/服务测试和包已完成，不等于联合编队生产闭环。截至 2026-11-28，以下阻塞仍然成立：

1. **四机实网 PlanA/PlanB 未执行**：四台机器在线，但本机没有 operator token（三处候选路径均不存在，`W2M_OPERATOR_TOKEN` 未设置），共享 WebRTC pool 未 `ready`；真实 `/v1/task` 派发和四机 `invite/propose/score/tally` 无法完成。
2. **桌面 UI 未升级、无真实点击证据**：桌面 DSH 仍为 3.7.7，3.8.1（更不用说 3.8.4）未安装；真实“勾选联合舰队 / 驾驶舱点击”证据没有。
3. **1 小时弃权重派只到建议**：`abandoned + reassignment` 仍是“建议 + `requires_operator_approval:true`”，没有把子任务真正派发成新 generation。
4. **Git 不可用**：`spawnSync git ENOENT` 仍使 `joint-merge-engine` 等 merge 回归无法执行；Git 缺失是环境阻塞，不是新代码回归，但闭环不能记 PASS。
5. **全量 `npm test` 未完成**：Windows 命令行长度限制导致全量脚本没有完整跑完；本轮 85/85 是定向分片，不得表述为“全仓全量通过”。

因此，当前正确结论是：**3.8.4 可安装包已就绪，整体未闭环**；四机实网、桌面点击、真实重派 generation、Git merge 回归、Windows 全量测试仍待补证。
