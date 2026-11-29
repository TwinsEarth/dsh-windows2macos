# 3.8.3 P0 切片：任务树、裁判独立性、六态门、N+1 refine

本轮只做 P0 协议/服务切片，不改变四机部署、operator pin 或发布状态。

## 1. analyze 任务树与 `w2m_joint_plan` 入口

`w2m_joint_round action=analyze` 新增 `task_tree_json`，`service.analyze` 新增 `task_tree` 入参。`w2m_joint_plan action=create` 也接受同一个 `task_tree_json`（以及 `importance`、`budget_hint_json`），所以 P0 任务树不必只走 `w2m_joint_round`。形状：

```json
{
  "tier": "P0",
  "importance": "critical",
  "merge_policy": "score-fuse",
  "budget_hint": { "tokens": 120000, "wall_ms": 3600000 },
  "nodes": [
    { "task_id": "t1", "steps": [
      { "step_id": "s1", "machine_id": "m1", "command_argv": ["git", "status"] }
    ] }
  ]
}
```

- `task_tree` 可以是数组，也可以是上述对象；节点可用 `nodes/tasks/steps/children` 嵌套。
- 父节点元数据向叶子继承，叶子显式字段优先。
- 计划生成 metadata-only 的 `plan.task_tree` 节点，节点含 `step_ids/child_node_ids`，不携带命令输出或数据面字节。
- `plan.steps` 与 `publicRound.steps` 暴露 `task_id/tier/importance/merge_policy/budget_hint`。
- 旧 `steps` 不传这些字段时，计划形状与 3.8.x 保持一致。
- `stateDir` 是 xclient **根目录**，plan-store 自己追加 `joint-dev/plans`。工具与 `w2m-joint` CLI 共享 `<stateDir>/joint-dev/plans`；未显式配置时回退 `<DSH_HOME>/xclient`（或 `~/.dsh/xclient`），不再直接返回 `JOINT_STATE_UNAVAILABLE`。只有目录实际不可写时才返回该错误。
- `merge_policy` 新枚举为 `single|score-fuse`；历史值 `winner/manual_quality_gated/all_unique/diff-sections-only` 仍被接受，避免旧计划判非法。

## 2. 裁判独立性

v1 采用集中式独立裁判，执行机不自评。`open/analyze` 可显式设置 `judge_machine_id`；主机或单独裁判机都可以，但如果主机当裁判，主机就不参与核心候选生产。

- 裁判必须是参与者，否则 `JOINT_JUDGE_NOT_PARTICIPANT`；
- 裁判不能生产候选：`addProposal` 拒绝 `JOINT_JUDGE_CANNOT_PROPOSE`；
- 裁判本身是候选时，评分返回 `JOINT_JUDGE_IS_CANDIDATE`；
- 只有裁判票进入 `ballots/refine_ballots`；其他执行机的结构化结果/自评摘要进入 `advisory_ballots/advisory_refine_ballots`，标记 `advisory:true`，只作参考，不参与最终排名；
- tally 缺裁判票返回 `JOINT_JUDGE_SCORE_REQUIRED`，`allow_partial` 不放宽；
- 无 `judge_machine_id` 的旧 round 仍按 3.8.x 全票参与，保持旧测试/旧数据行为。v1 新轮应显式指定裁判。

代码级评分不在本轮范围：ArtifactRef 尚未闭合，裁判只读方案正文/结构化报告，不假装能读代码产物。

## 3. 六态门

`SIX_STATE`：`consistent/divergent/divergent-platform/partial/failed/unverifiable`。六个判定值现在单点定义在 `src/chatops/fleet.mjs`，`fleet-joint` 直接 import，不再维护第二份列表；`TERMINAL` 仍包含 `timeout/cancelled/degraded` 三个非六态终态。

| 状态 | 动作 |
| --- | --- |
| consistent | 跳过评分，直接结算共识稿 |
| divergent | 进入评分 |
| divergent-platform | 按平台分组评分，不跨平台择优 |
| partial | 只记录，不评分；等待缺失结果 |
| failed / unverifiable | 评分前排除 |

`partial` 不再进入评分；只有 `divergent`（以及分组后的 `divergent-platform`）可以打开评分。`close_proposals` 在关窗后、评分广播前算门；`tally` 也先算门再汇总。`partial` 关窗返回 `JOINT_SIX_STATE_PARTIAL`，保存 gate 但不打开评分，补齐缺失结果后可重试 close。`divergent-platform` 未指定 `preferred_platform` 时，tally 返回 `winner_proposal_id=null`、`final_plan=null`、`requires_platform_choice=true`；指定后才在对应平台组选 winner。

`timeout/cancelled/degraded` 不是六态评分值：门先识别它们（来源同为 `chatops/fleet.mjs` 的 `TERMINAL`），返回 `not_six_state:true`，`close_proposals` 以 `JOINT_SIX_STATE_NOT_SCORABLE` 落库并拒绝打开评分；其中 `timeout` 标记 `requires_more_results:true`。这样不会把“终态但不可评分”误当成“没有门”。

## 4. N+1 refine

`merge_policy=score-fuse`、`merge_policy=single`（3.8.3 新计划）、显式 `judge_machine_id`、`refine_mode=n+1` 或 `task_tree` 中任一声明 `merge_policy=score-fuse` 时：

- N 的定义是“六态过滤后真正进入评分的原始候选数”，不是机器数或迭代轮次；
- 本地保留全部有效原始候选的哈希、初始排名和淘汰理由；融合稿只生成一次，作为唯一第 N+1 个本地候选；
- 当前 P2P 帧/完整候选上限只允许 4 个，所以传输层先发 **top3 原始 + 融合稿**；完整 N 的审计留在本地 `refine_audit`，不把传输截断说成 N+1；
- 重复构建/重复 `openRefinement` 复用同一候选集，不递归融合；
- 未声明 3.8.3 新字段的旧 round 仍走原 3 候选路径，避免历史 round 语义漂移。

refine 评分维度：`correctness/completeness/maintainability/platform_fit`。评分对象可给裸数字或 `{total, dimensions, rationale}`；四维均分进入 refine tally。

## 5. `w2m_run` / `w2m_wait` 执行拓扑与评分拓扑

`w2m_run` 新增可选 `joint_round_id`。它不是“跑完再说”的标记，而是执行前的门：

- round 必须是 `running`（即已经过 `mark_dispatched` 的签名审批），且已有 approved plan；
- `command_argv + cwd_rel + shell` 必须匹配计划中的至少一个 `command_hash`，否则 `JOINT_EXECUTION_STEP_NOT_FOUND`，不创建 task；
- 任务 POST 成功后，relay 返回的 leases 必须是该步骤分配机器的子集；出现计划外机器时取消 task，返回 `JOINT_EXECUTION_TOPOLOGY_MISMATCH`；
- 执行机与观察机分开记录：`execution_topology` 包含 `planned/executing/observer/missing` 四组机器，不再把“谁执行”和“谁可评分”塞进同一个列表；
- `scoring_topology` 单独记录 `candidate_machine_ids / excluded_machine_ids / judge_machine_id / final_scorer_machine_ids / advisory_scorer_machine_ids`；
- `task_id` 写回 round 的匹配步骤与 `executions[]`；`w2m_joint_round status` 可见。

`w2m_wait` 新增可选 `joint_round_id`，用于把终态结果写回执行记录：

- 预检在第一次轮询之前执行：round 必须是发起机、任务必须已被该 round 绑定，否则 `JOINT_EXECUTION_RESULTS_TASK_NOT_BOUND`；
- 结果按机器归一化为 `status/exit_code/stdout_sha256/stdout_bytes/refusal_reason`；
- 只有“实际执行、不是裁判、成功退出、且有 64 位 stdout sha256”的机器进入 `candidate_machine_ids`；其余写入 `excluded_machine_ids`，原因包括 `missing_result / judge / status:* / refusal:* / stdout_sha256_missing`；
- 结果齐全时 `scoring_topology.state=ready`，否则 `partial`；未齐全时不打开评分。

评分门禁：

- `execution_binding` 阶段调用 `score` 返回 `JOINT_SCORING_RESULTS_INCOMPLETE`，不能用未回写的结果集评分；
- `execution_results` 阶段结果不齐同样拒绝；
- 非 `final_scorer/advisory_scorer` 的机器返回 `JOINT_SCORING_TOPOLOGY_MISMATCH`；
- 已绑定执行的 round，如果候选方案来自未执行机器，返回 `JOINT_SCORING_CANDIDATE_MISMATCH`。

`pipeline` / `mapreduce` 的执行绑定：

- `pipeline` 的 offer 携带整条 stage 链，计划仍把每个 stage 记为独立步骤。`w2m_run` 在派发前按 stage 顺序逐个匹配 `command_hash`，只有所有 stage 都命中计划且所有 stage 的机器集合一致时才绑定；任一步缺失返回 `JOINT_EXECUTION_STEP_NOT_FOUND`，机器集合不一致返回 `JOINT_EXECUTION_TOPOLOGY_MISMATCH`。绑定后同一 task 会写回它覆盖的全部 stage 步骤；`w2m_wait` 仍按执行机集合回写结果。
- `mapreduce` 绑定 map 命令（与 `replicate` 同一哈希域）；reduce 不在同一 task 内自动启动，仍由调用方在 map 结果齐全后作为第二个任务派发，因此 reduce 的审批/绑定是独立的一次执行。
- 这两种模式不再返回 `JOINT_EXECUTION_MODE_UNSUPPORTED`；但它们仍只建立“执行结果→候选机/评分机”的链路。stdout 哈希不是方案正文，执行输出不会自动生成 proposal/ballot。真正把执行结果转成评分候选仍需要 ArtifactRef 闭合后的入口。

## 6. 质量增益 / 返工风险路由

`negotiateRoute` 在原有 `history_divergence_rate` 之外新增两个独立信号，不合成一个“综合分”：

- `history_quality_gain`：多机相对单机的历史质量增益，范围 `[-1,1]`；`>=0.05` 时按质量收益路由；
- `history_rework_rate`：单机任务的历史返工率，范围 `[0,1]`；`>=0.30` 时按返工风险优先多机，`0.10~0.30` 为中等风险。

决策顺序：

1. `economy` 固定单机；`tycoon` 固定多机；
2. `normal` 固定单机，高返工风险不会把普通任务静默升成多机；
3. `token_budget_remaining <= 0` 或 `bandwidth_class=poor` 先降级单机；
4. `history_samples < 5` 仍是 `cold_start`，质量/返工信号不当作历史使用；
5. 有足够历史时：返工风险 `>=0.30` 先判多机；质量增益为负判单机；质量增益 `>=0.05` 判多机；返工风险 `0.10~0.30` 判多机；质量增益低且返工风险低判单机；两个信号都缺失才回落到原 divergent 率规则。

输出新增 `quality_gain_estimate`、`rework_risk_estimate`，并在 `routing_basis.rule` 标记 `quality_gain_and_rework_risk` 或 `divergence_rate_threshold`。`w2m_joint_round action=open/negotiate` 都可传入这两个历史值；但只有 `mode=auto` 时 `open` 才走 `negotiateRoute`，显式 `mode=planA/planB` 以指定模式为准，不会因为历史指标被静默改模式。

边界：本轮只做“路由消费”，没有从 `score-sheet`/返工记录自动汇总历史指标；调用方必须提供已核验的样本数、质量增益和返工率，不能把缺失值当 0。

## 7. 验证

定向组合：

```powershell
Set-Location E:\DB\W2M
node --test test/fleet-joint-policy.test.mjs test/fleet-joint-protocol.test.mjs test/fleet-joint-service.test.mjs `
  test/fleet-joint-contract.test.mjs test/fleet-joint-tools.test.mjs `
  test/joint-score-sheet.test.mjs test/fleet-joint-p0-383.test.mjs `
  test/fleet-joint-p0-383-service.test.mjs test/fleet-joint-entry-383.test.mjs `
  test/w2m-run-joint-entry-383.test.mjs test/w2m-wait-joint-entry-383.test.mjs
```

结果：**87 tests / 21 suites / 87 pass / 0 fail**。

本地校正后 3.7.9 包：`dist/twinsearth-w2m-dsh-plugin-3.7.9.tgz`，686 files；bytes/sha256 见同名 `.tgz.sha256`（包内文档不写自身 hash，避免自引用导致每次打包都变化）。`pack.mjs --check` 的 compressed/content 均一致。

## 7. 未闭环

- 四机实网 PlanA/PlanB 未执行：operator token 缺失、共享 WebRTC pool 未 ready；
- 桌面 UI 仍非 3.8.3，无真实点击证据；
- 全量 Windows `npm test` 仍受命令行长度限制，未完整执行；
- 3.8.3 本地包已构建，但未 `npm publish`、未打 tag、未发布 Release/市场索引。
