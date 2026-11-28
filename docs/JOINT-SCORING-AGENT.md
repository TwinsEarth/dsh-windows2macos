# 评分 Agent 的部署位置与评分表契约（v3.8.4 P0/P0.5/P2）

状态：已定义部署位置、外部文件格式和校验 CLI；**没有新增独立评分工具**。评分表是任务附件/外部存储，提交仍走既有的 `w2m_joint_round action=score`。

## 1. 部署位置

| 角色 | 谁运行评分 Agent | 读什么 | 写什么 |
| --- | --- | --- | --- |
| 参与机 | 本机 DSH Agent（可以是独立子 agent），在 round 的 `scoring_open` 后启动 | 本机 round 文件里的完整 proposal pool；不读 relay 投影 | 本机 `score-sheet.json` |
| 发起机 | 如果发起机也是评分者，同样跑一个本机评分 Agent | 同上 | 同上 |
| Relay | **不运行评分 Agent** | 只保存 ballot 的分数/元数据，不保存评分表正文 | 不写评分表 |
| 控制面 | 不代替评分，不聚合评分表 | 只读 `w2m_joint_round status` 的公开投影 | 不写原始路径 |

评分 Agent 的输入是**同一张 N+1 ballot 的全部候选**。每台评分机对同一批候选打分；不允许“手工重组臂看一套候选、取最优臂看另一套候选”，否则差值不可比。

## 2. 输出文件

默认位置（本机，不进 relay）：

```
<stateDir>/joint-scoring/<round_id>/<machine_id>/<score_sheet_key>.json
```

键由 `rubric_version + round_id + machine_id + stage + proposal_set_sha256 + scores` 的 canonical JSON 算出；换 rubric 必须换键，不能复用旧键。

也可以作为任务附件挂在项目里，但控制面只传对象 id / 摘要，不传原始路径。文件符合 `docs/schemas/joint-score-sheet-1.json`：

```json
{
  "score_sheet_version": 1,
  "rubric_version": "joint-score-v1",
  "round_id": "jr_...",
  "machine_id": "m1",
  "stage": "initial",
  "proposal_set_sha256": "<64 hex>",
  "judge": { "kind": "agent", "id": "judge-1" },
  "scores": {
    "pr_...": {
      "total": 88,
      "dimensions": { "correctness": 90, "feasibility": 86, "coverage": 80, "risk": 70, "cost": 60 },
      "rationale": "最短路径，但回滚成本高"
    }
  }
}
```

`proposal_set_sha256` 可选但建议填：它把评分表钉在评分时看到的候选池上。没有它时，只能靠 round 文件里的 `proposal_set_sha256` 对齐；两者不一致时不得计票。

## 3. 从文件到 ballot

```bash
node scripts/joint-score-sheet.mjs score-sheet.json \
  --expect-round "$ROUND_ID" --expect-rubric joint-score-v1 \
  --persist "$STATE_DIR"
# 校验通过并持久化后输出 score_sheet_key、rubric_version 和 scores_json；
# 再把 scores_json 交给既有工具：
# w2m_joint_round action=score round_id=... stage=initial scores_json=<输出的 scores_json>
```

CLI 只做形状/范围/rubric/round 校验和本机持久化，不读 relay、不发布、不写 round。它拒绝：

- 未知维度（`SCORE_DIMENSION_UNKNOWN`）
- 越界分数（`SCORE_OUT_OF_RANGE` / `SCORE_TOTAL_INVALID`）
- 非本轮的评分表（`SCORE_SHEET_ROUND_MISMATCH`）
- 非本 rubric 的评分表（`SCORE_SHEET_RUBRIC_VERSION_MISMATCH`）
- 空评分表（`SCORE_SHEET_SCORES_INVALID`）
- 不安全的 round/machine id（`SCORE_SHEET_ROUND_ID_UNSAFE` / `SCORE_SHEET_MACHINE_ID_UNSAFE`）
- 持久化文件被篡改（`SCORE_SHEET_KEY_MISMATCH`）

## 4. 独立部署（P2）

评分 Agent 必须是**独立部署**，不能复用执行机上的主 Agent 会话：

- 独立进程或独立 DSH Agent 会话，拥有自己的上下文与预算，不继承执行 Agent 的对话/记忆；
- 只读 round 文件中的候选正文，不调用 `w2m_run`、不派发命令、不写 workspace；
- 评分结果写到上一节的 score-sheet，由操作者/上层 Agent 用既有 `w2m_joint_round action=score` 提交；
- 同一台机器上执行 Agent 与评分 Agent 都失败时，不能互相“代打”；评分表里的 `judge.id` 必须能对应到一个独立评分者；
- 四机实网还没验证“独立评分者是否真正独立”，本文件只定义部署边界，不给出已完成的现场证据。

## 5. 为什么不是工具面一等公民

- 没有独立评分工具；工具面只保留 `w2m_joint_round` 的 `score` 动作，避免模型把“评分”当成可随意调用的远程能力。
- 评分 Agent 是**本机进程/子 agent**，不能通过 relay 在别的机器上执行；它读的是本机 round 文件，不是网络服务。
- 评分表正文可以留档、人工复核、作为任务附件；relay 只接收归一化后的 ballot 分数。这样“评分证据”和“评分结果”是两层，不是把整张表塞进 SSE。

## 6. 持久化键与 P1 合并记录

`score_sheet_key` 是 P0.5 的输出，也是 P1 核心任务合并记录的唯一引用键：

```json
{
  "type": "task.merged",
  "task_id": "t_...",
  "merge_policy": "manual_quality_gated",
  "score_sheet_key": "<64 hex>",
  "rubric_version": "joint-score-v1",
  "proposal_set_sha256": "<64 hex>",
  "result_sha256": "<64 hex>"
}
```

合并记录不能内联评分表正文；它只引用已持久化的键。键指向的文件在参与机本机，控制面/relay 不持有原始路径。P1 的 ledger 写入当前仍是契约层，尚未接入 `w2m_joint_round` 的 tally/refine tally 路径。

## 7. 当前边界

- `refine` 阶段的评分表也适用同一格式，`stage=refine`；候选 id 是 `rc_...`，不是 `pr_...`。
- 评分表目前不会被 `w2m_joint_round` 自动读取；必须由操作者/上层 Agent 先跑 CLI，再把 `scores_json` 传入。没有隐式文件路径。
- 评分 Agent 的真实部署（哪台机器、用哪个模型、如何保证独立评分）尚未在四机实网验证；本文件定义的是契约，不是已完成的现场证据。
