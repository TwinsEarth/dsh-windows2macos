# 联合协作模式与流程（3.8.0 设计）

本文把“主机规划 → 任务分级 → 单机/多机执行 → 评分择优/二次评分 → 同步/合并 → 团队/个人项目 → 三档网络模式”落成可执行规则。它描述当前代码实际能做什么，以及哪些仍是预留边界。

## 1. 主流程

1. **发起机规划**：任意机器收到任务后可成为发起机（不绑定固定机器）。PlanA 先 `open` → `analyze`，提交分析、风险、工作流和 steps；计划落到 `<stateDir>/joint-dev`，走既有签名审批。
2. **任务分级**：`importance=normal` 的普通任务默认单机执行；`importance=critical` 或 `priority=high/urgent` 的关键任务默认多机独立执行。
3. **执行**：
   - 普通任务：发起机单机完成，结果录入 round/记忆，后续复用；不做多机重算。
   - 关键任务：PlanB 由发起机广播 `invite`，四机在 10 分钟窗口内独立出方案；关窗后各机独立评分。
4. **评分与二次评分**：
   - 初评：每台机器对每个方案打 0..100；按总分 → 平均分 → 票数 → 到达时间选出冠军。
   - 融合：冠军全文 + 第二/第三名的“冠军没有的 section”（最多 8 段），形成融合稿。
   - 二次评分：候选为 `冠军草稿`、`融合稿`、`第二名原文`（最多 N+1=3；土豪模式可 4），每台机器再独立打分，取最高分作为最终稿。
5. **合并/派发**：最终稿由发起机 `finalize(steps_json)` 转成同一套 joint-dev 计划，再走审批和派发；模型不能自签、不能自动派发。
6. **回报**：各机有结果立即 `report`，无最终结果每 30 分钟一次；发起机汇总。其余机器都完成后，最后一台超过 1 小时无结果则生成 `reassignment` 建议，必须人工审批，不自动重派。
7. **闭环**：发起机（队长）做回归、真机验证、打包、门禁、部署闭环和复盘；`closeout` 只到 `release_ready`，不执行发布。

## 2. 三种协作模式

| 模式 | 产品口径 | 默认策略 | execution_routing | scoring_depth | 省哪类 Token |
| --- | --- | --- | --- | --- | --- |
| `tycoon` 土豪 | 不考虑 Token/带宽/存储，全都要 | 所有任务 multi | `all_machines` | `all_participants` | 不省（全量重算 + 全员评分） |
| `professional` 专业 | Token 充足但有限额，带宽折中 | 普通 single；关键 multi | 普通 `single_machine`；关键 `selected_machines` | 普通 `initiator_only`；关键 `all_participants` | 普通省执行+评分；关键只省执行，评分仍全员 |
| `economy` 经济 | 带宽可接受，Token 要省 | 所有任务 single | `single_machine` | `initiator_only` | 省执行+评分；融合稿复用 |

规则：

- `collab_mode` 默认 `professional`；`strategy` 省略时按模式 + 重要性推导。
- `economy` 显式 `strategy=multi` 会被拒绝（`COLLAB_ECONOMY_REQUIRES_SINGLE`），不偷偷降级。
- `professional` 关键任务走 `execution_routing=selected_machines`，Agent 可用 `action=negotiate` 根据剩余预算/带宽决定单机或多机；预算耗尽或带宽差时降级单机。
- `tycoon` 默认 `execution_routing=all_machines`、`scoring_depth=all_participants`、`replication=all`，但派发仍需审批。
- `compute`（`single|routed|all`）和 `scoring_agents`（`all_participants|initiator`）是兼容别名；新调用方应读 `execution_routing` 与 `scoring_depth`，不要再用一个字段同时表达“在哪跑”和“谁来评”。
- `saved_token_classes` 是显式预算说明：`tycoon` 空数组；`professional` 关键任务只写 `execution_tokens`（评分仍全员，不能声称省了评分 Token）；单机模式写 `execution_tokens` + `scoring_tokens`。
- **专业模式规则路由的冷启动（P3）**：`negotiate` 的 `routing_basis` 必须记录判断依据。`history_samples < 5` 时 `routing_basis.kind='cold_start'`，规则退化为“`importance=critical`（路线图里的 core）强制多机，其余单机”；这不是历史 divergent 率的结论，不能写成“规则判断单机是对的”。有足够样本后 `kind='history'`，按 `history_divergence_rate` 与阈值 `0.25` 决定；预算耗尽/带宽差仍可降级单机，但 `routing_basis` 保留。
- `importance=core` 是路线图术语，进入策略时按 `critical` 处理；工具面 wire 值仍是 `critical`，避免两套枚举漂移。

## 3. 普通任务 / 关键任务

| 类型 | 判定 | 执行 | 评分 | 记录 |
| --- | --- | --- | --- | --- |
| 普通 | `importance=normal`，priority 非 high/urgent | 单机一次 | 不需要 | 结果写入 round/记忆，后续复用 |
| 关键 | `importance=critical` 或 priority=high/urgent | 多机各跑一遍 | 初评 + 二次评分 | 选优结果 + 各机评分/差异段保留 |
| 经济模式 | 所有任务 | 单机一次 | 不评分 | 结果融合/缓存 |

`reuse_single_result=true` 表示单机结果可直接复用，不再为同一任务重复消耗 Token。

## 4. 二次评分协议

1. `tally` 初评后 round 进入 `tallied`，保存冠军、排名、融合稿 `final_plan`。
2. 发起机 `refine`：
   - 候选 = 冠军原文（`winner_draft`）、融合稿（`blended`）、第二名原文（`runner_up`），必要时第三名；
   - 候选按 sha256 去重，单候选/总量有上限，避免超过 P2P 帧 1 MiB；
   - 广播 `refine_open`，对端校验发起机身份和候选哈希后落库。
3. 每台机器 `score stage=refine`，对候选打 0..100；同机改票拒绝。
4. 发起机 `refine_tally`：按总分/平均/票数/顺序选最高；广播 `refine_tally`；对端校验 winner 在候选内、最终文本 sha256 一致后落 `refined_final_plan`。
5. `finalize` 使用二次评分后的最终稿拆 steps；如果评分未齐，默认 `JOINT_SCORE_INCOMPLETE`，`allow_partial` 才降级。

## 5. 同步与项目边界

- `sync_scope=personal`：round 留在发起机（personal source machine），按需访问；不复制到团队。
- `sync_scope=team`：必须提供 `project_id`；默认同步服务器为 `relay` 的项目房间（`/v1/projects/:id` 与 SSE），任务/制品/决策/记忆由既有 relay 项目对象承载。
- `sync_server=custom`：策略和 URL 会被记录，但**独立的自建同步服务器尚未实现**；不能把预留说成已上线。
- 三种模式的复制口径：tycoon=all，professional=selected，economy=fused；team 项目仍受 relay 项目成员权限约束。

## 6. 工具面

`w2m_joint_round` 新增：

- `action=policy`：预览策略（模式/重要性/单机或多机/同步范围/警告），不落 round。
- `action=negotiate`：按 `token_budget_remaining`、`bandwidth_class` 给出 `single|multi` 路由建议。
- `open` 新增 `mode=auto`、`collab_mode`、`importance`、`strategy`、`sync_scope`、`server`、`project_id`、`sync_url`。
- `action=refine`、`action=refine_tally`；`score` 新增 `stage=initial|refine`。

安全边界不变：模型不能签名审批、不能派发命令、不能发布；`closeout` 不自动执行发布。

## 7. 当前验证与未完成

- 策略单测：三种模式、优先级归类、team/personal、custom URL 去凭据、协商降级、round 持久化。
- PlanB 单测：invite、10 分钟关窗、初评、二次评分候选、refine 广播/接收、tally 广播；3.8.0 定向 42/42。
- 四机真实 PlanA/PlanB 仍未执行：缺 operator token、桌面仍 3.7.7、DSH/共享 WebRTC pool 未启动。
- Git 缺失导致 merge 回归 6 个用例失败；四机合并/打包门禁未闭环。
- custom 同步服务器未实现；team 同步复用 relay project room。



