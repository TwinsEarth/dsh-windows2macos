# 联合编队协作（Fleet Joint）生产设计

状态：核心模块已落地，真实 Loader 装载通过；四机实网 PlanA/PlanB 联调仍需 operator token 与四机同版本安装。
版本锚点：3.8.2（工作树，未发布）。

## 1. 角色与边界

- **发起机（队长）**：本轮调用 `w2m_joint_round action=open` 的机器。编队内任意机器都可以是发起机，不绑定 ToFuture。
- **参与机**：`participants[]` 中的机器，至少 2 台，最多 64 台；发起机自动补入。
- **模型**：只能提交分析、方案、评分、进度、复盘；**不能签名审批、不能派发命令、不能执行发布**。
- **人类 operator**：审批计划、决定重派、最终验收和发布。

## 2. PlanA：普通联合开发

1. 发起机收到任务/指令/会话，`open(mode=planA|auto)` 建立 `round`（`analysis`）。`auto` 在专业模式下：普通任务落 PlanA，关键任务落 PlanB。
2. `open` 可带 `collab_mode`（`tycoon/professional/economy`）、`importance`（`normal/critical`）、`strategy`（`auto/single/multi`）和 `sync_scope`；策略写入 round，后续 `status` 可见。
3. 普通任务单机执行并记录/复用；关键任务才按模式转 PlanB 多机重算与评分。
4. 发起机用 `analyze(analysis_json, steps_json)` 调既有 `buildPlan`，生成计划写入 **joint-dev** 计划目录，round 进入 `planned`。
5. 计划必须由 operator 用既有审批链签名；`mark_dispatched` 调 `assertDispatchAllowed`，没有有效审批返回 `JOINT_DISPATCH_NOT_APPROVED`。
6. 审批通过后 round 进入 `running`；各机执行并 `report`；发起机汇总。远端机没有本地 round、无法 `report` 时，`w2m_wait` 会按 task_id 找回绑定的 round，并用 relay 的逐机执行结果作为 `stepDone` 的第二证据；`w2m_run`/`w2m_wait` 都不要求调用方额外记住 round id。
7. 超过 30 分钟没有进度，`tick` 标记 `progress.overdue`，不自动失败。
8. 其余机器步骤全部 `done` 后，最后一台超过 1 小时无结果，标记弃权，生成 `reassignment`（`requires_operator_approval: true`），**不自动重派**。

## 3. PlanB：联合舰队（默认关闭）

1. 用户勾选“联合舰队（PlanB）”或在消息中带 `[联合舰队]`，发起机 `open(mode=planB)`。
2. 共享 WebRTC pool 必须 ready 且 `has_on_message===true`；若 pool 未就绪，只有在配置了 PlanB `relay-control` 兜底（私有 git 内容面 + relay 控制面 + 设备签名）时，round 才以 `transport='relay-control'` 打开；两者都没有则返回 `JOINT_P2P_UNAVAILABLE`，**不落假 round**。
3. 发起机通过 P2P 发 `invite` 帧，把同一个任务、参与机、10 分钟窗口交给每台机器；各机本地落成同一 `round_id`。`relay-control` 模式改由 relay 控制帧 `round_open` 携带策略引用，策略正文先发布到 git 内容仓。
4. 每台机器独立分析，`propose` 生成方案并 P2P 广播给所有参与机；每台机器同一时间只接受一份方案，重复 `proposal_id` 幂等。P2P 模式下方案正文只走 P2P `proposal` 帧（单帧 256 KiB、最多 24 section）并先落本机 round；`relay-control` 模式下方案正文发布到 git 内容仓，relay 只传签名的 manifest 控制帧，不承载方案全文。方案池带单调 `pool_seq` 和 `proposal_set_sha256`，断线机器通过 `proposal_sync_request`（relay-control 下为同步控制帧 + git 内容）补拉。
5. 10 分钟到点（或发起机显式 `force`）`close_proposals`，进入 `scoring`，并发 `scoring_open` 帧让其他机器同步窗口；发起机的 supervisor 每 60 秒检查一次，到点会自动关窗，避免停在 collecting。`scoring_open` 带池摘要；本地池不一致的机器先补拉，补拉完成前拒绝评分（`JOINT_PROPOSAL_POOL_INCOMPLETE`）。
6. 每台机器独立给所有方案打 0..100 分；同机改票拒绝；分数必须覆盖所有方案，票数不足默认 `JOINT_SCORE_INCOMPLETE`，`allow_partial` 才降级。
7. 发起机 `tally`：按总分、平均分、票数、到达时间排序；冠军全文 + 第二/第三名独有的 section（最多 8 段）拼成最终方案，标记 `partial`；同时把 `final_plan` + tally 以 `tally` 帧广播给参与机，参与机校验发起机身份、最终文本 sha256 和 winner 后落 `final_plan`。
8. 发起机 `refine`：生成 `冠军草稿`、`融合稿`、`第二名原文`（最多 N+1=3；tycoon 可 4）候选，P2P 广播 `refine_open`；各机 `score stage=refine`，发起机 `refine_tally` 选最高分并广播 `refine_tally`；参与机校验候选/winner/hash 后落 `refined_final_plan`。经济模式不做二次评分。
9. 发起机 `finalize(steps_json)` 走与 PlanA 同一套 `buildPlan`/审批/派发门禁。

> 完整的三模式、普通/关键任务分流、同步范围见 `docs/FLEET-COLLABORATION-MODES.md`。

## 4. 进度、弃权与闭环

- `PROGRESS_INTERVAL_MS = 1 800 000`（30 分钟）：`tick` 只标记 overdue，不改变执行状态。
- 新增 `HEARTBEAT_INTERVAL_MS = 300 000`（5 分钟）：服务定时器发 P2P `heartbeat` 帧，只写 `heartbeats`/`last_heartbeat_at`；它不写 `reports`，因此不能让 30 分钟进度门禁或弃权时钟复位。
- `ABANDON_AFTER_MS = 3 600 000`（1 小时）：仅在其余参与机步骤全部 done 后生效；生成重派建议，需 operator 审批。自动重派只接受 `read_only` 步骤；`mutating`/`unknown` 进入 `manual_queue_steps`，需人工处理。
- `closeout` 硬门禁：`tests/real_machine/package/gate/deploy` 必须全 true；`release: true` 只进入 `release_ready`，`release_executed` 永远 false。
- 记忆分 `individual` / `fleet`；fleet 条目写入后立即通过 P2P `memory` 帧同步给参与机（`sync: synced`），P2P 失败保持 `pending`，不回落 Relay。

## 5. 安全与传输

- P2P 只调用共享 WebRTC pool 的 `send`/`onMessage`；没有 Relay URL、没有 HTTP fallback、没有 Teams sink。
- `relay-control`（v3.9.4+，opt-in）只承载签名控制元数据（round/policy ref、proposal/ballot/tally/report/close 等 manifest、hash 链）；方案、报告和最终计划正文只通过 git 内容仓同步，relay 不接收正文。`W2M_JOINT_CONTENT_REPO_ID` 与 `W2M_JOINT_CONTENT_REPO_URL` 必须同时配置，且 `w2m_status.fleet_joint` 会报告是否就绪及缺失项。
- 帧类型：`invite`、`scoring_open`、`proposal`、`ballot`、`close`、`tally`、`report`、`memory`、`proposal_sync_request`、`heartbeat`；最大帧 1 MiB，proposal 256 KiB、最多 24 section。
- 入站 proposal 重新计算 proposal id/content hash/section id，不一致拒绝；`from` 必须等于 WebRTC 传输层认证的 peer，防止同一参与者冒用他人身份投票/提案；入站 invite 校验发起机、参与机、round_id、deadline。
- 审计只写白名单元数据（round id/mode/status/plan hash/数量/machine/step），不写任务正文、方案正文、评分明细、token、argv。
- round 文件带 `round_sha256`，临时文件 + rename 原子写；审计超过 32 MiB 轮转。

## 6. 工具面

`w2m_joint_round` 动作：`open/list/status/analyze/mark_dispatched/propose/close_proposals/score/tally/refine/refine_tally/finalize/policy/negotiate/report/tick/candidates/closeout/memory/memory_list/audit`。

关键参数：
- `mode=auto|planA|planB`，`collab_mode`，`importance`，`strategy`，`sync_scope/server/project_id/sync_url`，`title`/`brief`/`priority`/`token_budget`，`participants_json`。
- `analysis_json` + `steps_json`（analyze/finalize）。
- `plan_sha256` + `dispatch_evidence_json`（mark_dispatched）。
- `text` 或 `sections_json`（propose）；`scores_json` + `stage=initial|refine`（score）；`allow_partial`（tally/refine_tally）；`force`（close_proposals）。
- `checks_json`、`retrospective`、`rules_json`、`errors_json`（closeout）。

工具只返回状态投影，不回传 argv、文件字节、token、本地路径。

## 7. UI 入口

- 输入框左侧目标菜单新增“联合舰队（PlanB）”勾选项，默认关闭；勾选写入 localStorage，并在草稿开头插入 `[联合舰队]` 标记。
- 该标记是显式意图，不是自动执行：模型看到标记/“不差 Token 要最优结果”时用 `mode=planB` 开窗。
- `lib/client.js` 预算剩余约 0.9 KB；新增 UI 必须先处理预算，不得继续堆叠。

## 8. 生产一致性（3.8.1）

- **本地先落库**：`propose` / `score` 在 P2P 广播前保存本地 round；部分 peer 失败时返回 `saved:true`，本机不会丢失自己刚提交的方案/评分。
- **发起机时钟唯一**：`tick` 和 supervisor 只推进本机作为 `initiator` 的 round；参与机本地调用返回 `JOINT_ONLY_INITIATOR_CAN_TICK`。
- **弃权时钟**：1 小时从“其他机器全部完成”开始，不把滞后机器自己的部分完成步骤计入；弃权后拒绝该机器的迟到 `done` 帧，重派目标排除已弃权机器。
- **Relay 世代**：`submitResult` 校验 envelope `attempt` 与 lease `attempt`；旧 generation 返回 `STALE_ATTEMPT`，已取消任务返回 `TASK_CANCELLED`。
- **能力门禁**：`w2m_run` 可选 `requirements_json`（`platform` / `toolchain`），Relay 在派发前按 §6.1 拒绝不满足的机器；省略时保持旧的空门禁语义。

## 8.1 契约补齐（3.8.2）

- **方案正文物理路径**：P2P 模式下 PlanB 方案正文只走 P2P `proposal` 帧并落到本机 round 文件；`relay-control` 模式下正文走 git 内容仓，relay 只存签名 manifest。Relay 的 `/v1/result` 持久化仍经 `p0-projection` 剥离 stdout/stderr/argv/blob，不承载方案池。`artifact sink` 目前不是方案池的落点。
- **传输策略**：`w2m_run transport_policy` 取 `auto|p2p_only|relay_only`。`p2p_only` 不发布 Relay SSE offer；无直连送达即 cancel + `P2P_REQUIRED_UNAVAILABLE`。Agent 侧若收到声称 `p2p_only` 但由 Relay 送达的 offer，记录 `P2P_REQUIRED_RELAY_OFFER` 并拒绝。
- **schema 与评分**：`docs/schemas/joint-plan-1.json`、`joint-proposal-1.json`、`joint-ballot-1.json` 是公开契约；`w2m_joint_plan action=schema` 返回同一 bundle。评分维度为 `correctness/feasibility/coverage/risk/cost`，总票仍为 0..100。
- **副作用边界**：`buildPlan` 为每个 step 写 `side_effect`；只读命令白名单可自动重派，其它进入人工队列。
- **协议版本**：`FLEET_JOINT_VERSION=3`。`invite` 必须带 `v=3`；3.8.1/2 或无 `v` 的 invite 被 `JOINT_PROTOCOL_VERSION_MISMATCH` 拒绝，避免新旧帧类型被半理解。
- **聊天镜像**：含 joint 帧标识、`proposal_id`、`round_id` 的文本不进入 Relay chat mirror；这是短期字符串门禁，不是端到端加密替代。

## 9. 已知限制

- 四机真实 PlanB 尚未执行：需要四台同版本安装、共享 WebRTC pool ready、operator token 可用。
- 真实 PlanA 派发需要已有签名审批；模型不能自签。
- Git 缺失时 `joint-merge-engine` 的 5 个用例失败（`spawnSync git ENOENT`），阻断 merge/打包真机闭环。
- `p2p_only` 目前约束的是**任务 offer 的交付路径**；任务结果仍走 Agent 既有 direct→Relay 路径，Relay 结果投影会剥离 stdout。结果通道若也要 p2p_only，需要任务级结果策略，尚未实现。
- 方案正文默认（P2P 模式）尚未落到 artifact sink；`relay-control` 模式的跨机持久化依赖私有 git 内容仓，需每台机器配置 `W2M_JOINT_CONTENT_REPO_ID`/`W2M_JOINT_CONTENT_REPO_URL` 并具备可签名的设备密钥与 device token；缺失时 `w2m_status.fleet_joint.missing` 会列出缺项，PlanB 在 pool 未就绪时返回 `JOINT_P2P_UNAVAILABLE`。
- `manual_queue` 是记录，不会自动生成新 generation 子任务；需要 operator 处理。
- `closeout` 仍信任调用方证据，没有自动回归/真机验证。
- `closeout` 只记录证据和 `release_ready`，不执行 npm publish/tag/Release/市场索引。




