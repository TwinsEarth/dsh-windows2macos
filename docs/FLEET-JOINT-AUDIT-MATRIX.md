# 联合编队协作审计矩阵（3.8.1 → 3.8.3）

审计范围是“联合编队协作”生产链路，不是对整包逐文件重读。下表把核心模块、子插件、门禁和证据分开，避免把“有实现”写成“已生产验证”。

## 1. 核心文件

| 文件 | 责任 | 本轮改动 | 证据 |
| --- | --- | --- | --- |
| `src/plugin/fleet-joint/collab-policy.mjs` | 三模式、任务分级、同步范围、Agent 路由协商 | 新增；economy 拒绝 multi；custom URL 去凭据 | 策略 8 项 |
| `src/plugin/fleet-joint/protocol.mjs` | 状态机、窗口、评分、补全、弃权、闭环、tally 落地、记忆密钥门、二次评分 | round v2 策略字段；refine 候选/投票/汇总/接收校验 | 协议 16 项 |
| `src/plugin/fleet-joint/store.mjs` | round 原子写、hash、audit、memory | 无结构改动；round 内嵌 `collab` | 服务/协议用例 |
| `src/plugin/fleet-joint/p2p-bus.mjs` | 仅 P2P 的帧、广播、池订阅 | 新增 refine_open/refine_ballot/refine_tally | P2P 6 项 |
| `src/plugin/fleet-joint/service.mjs` | 编排服务 | auto 选 PlanA/B；invite 带策略；refine/refineTally；status 脱敏 | 服务 7 项 |
| `src/plugin/fleet-joint/tools.mjs` | `w2m_joint_round` 工具面 | policy/negotiate/refine/refine_tally；score stage | tools-surface 3 + 工具动作 2 |
| `src/plugin/tools.mjs` | 插件装配 | 注入 service/bus/supervisor/planStateDir/参与机名册 | tools-surface、loader |
| `lib/client.js` | TargetSelect 联合舰队勾选 | 未新增三模式选择器；预算只剩约 900 bytes | bundle/budget/target 158 项 |
| `test/fleet-joint-*.test.mjs` | 定向回归 | 新增策略、auto、二次评分、工具动作 | 42 项 |
| `docs/FLEET-JOINT.md` | 设计与边界 | PlanA/B、窗口、P2P、二次评分、UI、限制 | 文档 |
| `docs/FLEET-COLLABORATION-MODES.md` | 三模式/分级/同步设计 | 7 点需求、三档模式、二次评分协议 | 文档 |
| `docs/FLEET-JOINT-TEST-MATRIX.md` | 测试矩阵 | FJ-1..FJ-34 | 文档 |

## 2. 编排链路逐段核对

### PlanA

1. `open(planA)` 记录本机为 initiator，状态 `analysis`；没有绑定固定发起机。
2. `analyze(analysis_json, steps_json)` 生成 joint-dev 计划，产物落在 `<stateDir>/joint-dev`，与既有 CLI/审批链同目录。
3. 计划进入签名审批；模型不能自签。`mark_dispatched` 先过 `assertDispatchAllowed`，未审批返回 `JOINT_DISPATCH_NOT_APPROVED`。
4. 派发由既有 joint-dev/relay 链路执行；2026-11-30 已用 `C:\Users\fangw\.w2m\operator-token` 真实派发
   replicate `01M8M22H5R3J2JA6C6RZPQVY5V`，四机 `node --version` 全 exit 0；未声明 `base_commit`，聚合
   `divergent`，round 已 closeout。`sync_state` 的 P2P 帧未在 headless CLI 重放。

### PlanB

1. `open(mode=planB|auto)` 默认关闭；只有用户勾选“联合舰队”或明确要求竞选时才应调用。`auto` 在专业模式把关键任务落到 PlanB。服务要求共享 WebRTC pool `ready` 且 `has_on_message===true`；若 pool 未就绪，v3.9.4+ 的 `relay-control`（私有 git 内容面 + relay 控制面）配置完整时改走 `transport='relay-control'`，否则返回 `JOINT_P2P_UNAVAILABLE`，不落假 round。
2. 发起机广播 `invite`；对端校验 initiator/participant/round_id/deadline 后落同一 round，开始独立出方案。invite 带 `collab` 策略，对端按同一策略重建，round_id 不漂移。
3. 10 分钟 `collecting`；发起机 supervisor 每 60 秒检查，到点自动 `closeProposals` 并广播 `scoring_open`；也可 `force` 提前收案。
4. 每台机器独立对全部方案打 0..100 分；同机改票拒绝。票数不足默认 `JOINT_SCORE_INCOMPLETE`，`allow_partial:true` 才降级。
5. 发起机 `tally`：总分 → 平均分 → 票数 → 到达时间；冠军全文 + 第二/第三名独有 section（最多 8 段）。
6. `tally` 同时广播 `tally` 帧；参与机校验“发起机身份、最终文本 sha256、winner 已收到”后落 `final_plan`，重复 tally 幂等。
7. `refine` 生成冠军草稿/融合稿/第二名原文候选（最多 3，tycoon 4），广播 `refine_open`；各机 `score stage=refine`，发起机按总分/平均/票数选最高并广播 `refine_tally`；参与机校验候选、winner/hash 后落 `refined_final_plan`。
8. `finalize(steps_json)` 走同一 `buildPlan`/审批/派发门禁；仍未自动派发。

### 进度、弃权、闭环

- 30 分钟无汇报标 `overdue`；tick 只标记，不自动判失败。
- 其余参与机步骤全 `done` 后，最后一台超过 1 小时无结果才生成 `abandoned` + `reassignment`，且 `requires_operator_approval:true`，不自动派发。
- closeout 要求 `tests/real_machine/package/gate/deploy` 全 true；`release:true` 只到 `release_ready`，`release_executed` 永远 false。
- fleet 记忆写后 P2P 同步；P2P 不可用保持 `pending`，不回落 Relay；`hasMemorySecret()` 拒绝私钥/token/密钥赋值。

## 3. 本轮发现并修复的缺陷

| 缺陷 | 影响 | 修复 |
| --- | --- | --- |
| PlanB 只在发起机本地开窗，其他机器不知道任务 | 竞选无法开始 | 新增 `invite` 帧并在对端落同一 round |
| 关窗后其他机器仍停在 collecting | 评分窗口不同步 | 新增 `scoring_open` 帧 |
| 到点无自动关窗 | 方案被截止时间拒绝、评分永不开始 | supervisor 自动关窗 |
| P2P 入站 `String(Uint8Array)` | 字节数组变成逗号串，帧解析失败 | 统一 UTF-8 解析 Buffer/String/Uint8Array/ArrayBuffer |
| pool 替换后旧订阅未释放 | 继续监听死池 | `attach()` 比较池并 detach 旧订阅 |
| `appendMemory` 直接抛异常 | closeout 静默丢记忆 | 返回 `JOINT_MEMORY_WRITE_FAILED` 并统计 |
| 记忆可写入私钥/token | 凭据泄漏 | `hasMemorySecret()` 统一拒绝 |
| `planStateDir` 指向 fleet-joint | 计划与既有审批链不同目录 | 注入 `resolveStateDir(cfg.stateDir,'joint-dev')` |
| 入站 proposal 可冒用他人 `from` | 同机可伪造提案/投票 | `peer === frame.from` 强绑定，缺 peer 直接拒绝 |
| tally 只在发起机本地 | 其他机器拿不到最终方案 | `tally` 广播 + 参与机 `applyReceivedTally` + 哈希校验/幂等 |
| `check-install.mjs` 漏读 bundle patch | 误报 `w2mRowCount:0/degraded` | 合并 profile patch + bundle patch，分别检查重复/禁用 |
| 空 `rabbitUrl` 不透传 | `Failed to parse URL from /healthz` | 回退 `device.json`/env/默认 |
| FJ 单测数字写成 25 | 文档与实测不符 | 改为 27 |
| 二次评分读 `winner.text` 但 proposal 只有 `sections` | `Buffer.byteLength(undefined)`，候选只生成 1 个 | 新增 `proposalText()` 从 sections 重建正文 |
| `propose` / `score` 先广播后落库 | P2P 部分失败时本机丢方案/评分，对端已收到，状态分叉 | 先 `save` 再广播；失败返回 `saved:true` |
| 入站 proposal 的 `save` 结果被丢弃 | 磁盘写失败被当作成功接收 | 检查 `save`，失败直接返回 |
| 1 小时弃权把滞后机自己的部分完成计入 `latestDoneAt` | 滞后机可用自己的局部进度无限推迟弃权 | 只取“无 pending 步骤的机器”的完成时间 |
| 弃权机迟到 `done` 仍被接收 | 僵尸结果可能覆盖重派决策 | `addReport` 拒绝 `abandoned_machines` |
| 重派目标包含已弃权机器 | 任务在机器间打转 | `buildReassignment` 过滤 abandoned；无目标返回 `JOINT_NO_REASSIGNMENT_TARGET` |
| `tick` / supervisor 不校验发起机 | 参与机本地各自推进弃权，状态分叉 | 非 initiator 返回 `JOINT_ONLY_INITIATOR_CAN_TICK`，supervisor 跳过 |
| Relay `submitResult` 不校验 attempt | 旧 lease 的僵尸结果可覆盖新 generation | `STALE_ATTEMPT` / `TASK_CANCELLED` 拒绝 |
| `w2m_run` 硬编码空 `requirements` | 计划的能力要求无法在派发前生效 | 新增 `requirements_json`，接 §6.1 `platform/toolchain` 门禁 |

## 4. 测试结果

| 套件 | 结果 |
| --- | --- |
| `fleet-joint-protocol` | 17/17（新增弃权时钟口径） |
| `fleet-joint-service` | 9/9（新增本地先落库、tick 归属） |
| `fleet-joint-p2p` | 6/6 |
| `fleet-joint-policy` | 8/8 |
| `fleet-joint-tools` | 2/2（policy/negotiate 参数透传） |
| `tools-surface` | 3/3；digest `331622ee9866db627f1f2c9fb28b437d9f03f8c641c0c87f27a5003bd33fca84` |
| `dispatch-requirements` | 4/4 |
| 定向组合（含 tools-surface/client-budget/client-bundle/target-policy） | 254/254 |
| 3.8.1 定向 fleet-joint 全组 | 45/45 |
| 3.8.2 定向 fleet-joint + joint-dev + p2p + tools | 82/82 |
| `tools.test`（含 w2m_run p2p_only cancel） | 141/142；唯一失败 `spawn git ENOENT` |
| 3.8.2 relay + chat mirror 回归 | 217/217 |
| 真实 Loader（3.8.1 基线 `W2M_DSH_ROOT=D:\DSH`） | 12 pass / 1 skip |
| 真实 Loader（3.8.2 工作树） | 12 pass / 1 skip；未安装到桌面 profile |
| `joint-*` + tools 联合回归 | 194 项，193 pass，1 fail（`spawnSync git ENOENT`，Git 未安装） |
| 打包 | `dist/twinsearth-w2m-dsh-plugin-3.8.1.tgz`，669 files；`--check` 压缩/内容一致；bytes/sha256 见同目录 `.tgz.sha256` 旁证 |

## 5. 未完成 / 未验证

- 四机真实 PlanA：缺 operator token，`/v1/task` 未执行。
- 四机真实 PlanB：只有 fake pool 单测，没有真实四机 invite/propose/score/refine/tally 证据。
- 桌面 UI：代码与 bundle/loader 测试通过，但没有真实 DSH 桌面截图/点击证据；桌面仍装 3.7.7，未装 3.8.1。
- 三模式 UI 选择器未实现；只有“联合舰队（PlanB）”勾选，`lib/client.js` 预算只剩约 900 bytes。
- 团队独立同步服务器未实现：`sync_scope=team` 只记录 `project_id/server=relay|custom`，实际仍是 relay project room；`custom` 的认证/上传/拉取/冲突合并未做。
- 个人任务跨机按需访问未实现：round 默认留在发起机（`sync_scope=personal`），没有跨机个人任务索引。
- Git 缺失：merge engine/approval/CLI 回归失败，打包/合并/门禁真机闭环未完成。
- 发布：未执行；按约束不自动发布。
- 全插件其余子插件（参数中心、远程桌面等）本轮只做接口/回归级别核对，未逐行重读全部源码。

## 6. 安全边界

- 发起机不绑定机器；PlanB 默认 P2P，pool 未就绪时仅允许 opt-in 的 `relay-control` 兜底（relay 只传签名控制元数据，正文走私有 git 内容仓）；默认关闭。
- 模型不能自签审批、不能自行派发；重派建议必须人工审批。
- 凭据、token、私钥不入 round/audit/memory；不打印 operator token。
- 发布动作不自动执行，只到 `release_ready`。

## 7. 3.8.2 契约补齐审计

| 优先级 | 缺口 | 3.8.2 修复面 | 证据/边界 |
| --- | --- | --- | --- |
| P0 | Relay 结果通道不回传 stdout | PlanB 方案正文默认由 `fleet-joint/p2p-bus.mjs` 的 `proposal` P2P 帧承载（单帧 256 KiB、最多 24 section）；v3.9.4+ 的 `relay-control` 模式下正文改由私有 git 内容仓承载，relay 只存签名 manifest。Relay 结果投影仍剥离 stdout/stderr/argv/blob，不承载方案池 | `fleet-joint-p2p`、`fleet-joint-contract`；artifact sink 仍未接入 |
| P0 | `transport_policy` 不存在 | `w2m_run` 增加 `auto|p2p_only|relay_only`；`p2p_only` 时 Relay `emitOffer` 直接不发布 SSE，Agent 拒绝 Relay 来源的 p2p_only offer；无直连送达则 cancel + `P2P_REQUIRED_UNAVAILABLE` | `dispatch` 单测、`emitOffer` 单测、`relay.test` |
| P1 | `w2m_joint_plan` 无公开 schema | `src/plugin/joint-dev/schema.mjs` + `docs/schemas/*.json`；工具 `action=schema`；step `side_effect`；ballot 五维评分 | `fleet-joint-contract` 工具动作用例 |
| P1 | 协议版本无握手 | `FLEET_JOINT_VERSION=3`；invite 必须带 `v=3`，否则 `JOINT_PROTOCOL_VERSION_MISMATCH` | `fleet-joint-service` 版本拒绝用例 |
| P1 | 心跳与命令执行未解耦 | 服务定时器 5 分钟发 `heartbeat`；只写 `heartbeats/last_heartbeat_at`，不写 `reports`；`progress.overdue` 仍按 `reports` 算 | `fleet-joint-contract` 心跳用例；未做 30 分钟长稳 |
| P1 | 白名单无 side_effect | `classifyCommandSideEffect` + `buildPlan` 标注；弃权只自动重派 `read_only`，`mutating/unknown` 进 `manual_queue` | `fleet-joint-contract`、`fleet-joint-protocol` |
| P2 | 聊天镜像明文 | `fleet-chat-route` 跳过含 joint 帧标识/proposal_id/round_id 的消息 | 需补专门镜像回归；当前按字符串门禁 |
| P2 | 方案池无 seq/补拉 | 单调 `pool_seq`、`proposal_set_sha256`、`proposal_expectation`、`proposal_sync_request`；缺池时 `JOINT_PROPOSAL_POOL_INCOMPLETE`；补拉只接受期望池内的 `proposal_id` | `fleet-joint-contract` seq/补拉用例 |

**结论**：3.8.2 把三个契约落到代码和门禁；但“四机实网闭环”仍未完成。当前证据只能证明单机协议/服务/Relay 抑制路径，不能证明四机真实 WebRTC 送达、30 分钟长稳和弃权人工队列在桌面 DSH 中执行。

## 8. 3.8.3 用户优先级落地审计

| 优先级 | 事项 | 本轮落地 | 证据 | 边界 |
| --- | --- | --- | --- | --- |
| P-1 | 手工重组 vs 取最优对照 + N/N+1 可比性 | `docs/FLEET-FUSION-EXPERIMENT.md`、`scripts/fleet-fusion-experiment.mjs`、2 个协议级用例；30×4 合成预跑 | 手工臂 `mean_delta=-0.1121`, CI `[-0.8795,0.605]`, win 53.3%，gate=false；服务全量补全 `mean_delta=-3.5597` | 合成校准，非四机/人工评分证据；默认仍取最优 |
| P0 | 评分 Agent 部署契约 | `docs/JOINT-SCORING-AGENT.md`、`docs/schemas/joint-score-sheet-1.json`、`scripts/joint-score-sheet.mjs` | `joint-score-sheet.test.mjs` 5/5；无独立评分工具 | 尚未四机真实部署；评分表需人工/上层 Agent 跑 CLI 后提交 |
| P0 | 执行后三锚漂移检测 | `src/util/anchor-drift.mjs`；`report.mjs` 每机 `anchor_drift` + 聚合 `post_anchors` | `anchor-drift.test.mjs` 6/6；`relay.test.mjs` 197/197 | `head_moved` 只报告，不单独翻转 verdict；旧/缺 post 锚标 `uncollected` |
| P0 | 任务分层字段进入 `w2m_run` | `task-tier-contract.mjs`；`w2m_run` schema/handler/payload/return；Relay task/ledger/summary/board；`task.created` 事件 | 纯函数 5/5、Relay 3/3、tools tier 1/1、surface 3/3 | 不改变执行路由；`manual_quality_gated` 未上线为默认 |
| P1 | 普通任务 append-only 录入 | ledger `task.created` 仍为恢复源；新增 `task.created` 事件广播（仅元数据） | `task-tier-relay.test.mjs` 断言事件与 `task_tier` | 是事件 + ledger，不是完整 UI 时间线 |
| P1 | ArtifactRef 路径脱敏 | `sink` 只保留 `kind`；旧路径字段 `ARTIFACT_PATH_EXPOSED`；读方用 `object_id` | `artifact-ref-dir-sink.test.mjs` 5/5 | `object-store` 本机 meta 仍留 `rel_path`，不跨控制面 |
| P2 | `execution_routing` / `scoring_depth` 分离 | 新增两字段 + `saved_token_classes`；`compute`/`scoring_agents` 兼容 | `fleet-joint-policy.test.mjs` 8/8 | 策略输出层，不改变实际派发 |
| P3 | economy `sync_channel_not_ready` | `economy` 显式 `true` + `SYNC_CHANNEL_NOT_READY` warning | 同上 | artifact sink/哈希同步仍未闭合，不启用 |

3.8.3 的定向回归：fleet-joint 全组 + P-1 + task-tier + scoring-sheet + anchor + artifact + policy + tools-surface = **80/80**；`tools.test` **142/143**（唯一 `spawn git ENOENT`）；`relay.test` **197/197**。3.8.3 包已重打：683 files，`--check` 压缩/内容一致；bytes/sha256 见 `dist/twinsearth-w2m-dsh-plugin-3.8.3.tgz.sha256`。

## 9. 3.8.3 优先级修正审计（P0.5 / P1 / P2 / P3）

| 优先级 | 事项 | 本轮落地 | 证据 | 边界 |
| --- | --- | --- | --- | --- |
| P-1 | 手工对照实验验收标准 | `docs/FLEET-FUSION-EXPERIMENT.md` 明确下游结果优先；评分 CI 只是辅助，不能替代测试/门禁/人工验收 | 文档 | 尚无真实下游结果；合成预跑 gate=false |
| P0.5 | 评分表持久化 + rubric_version | `src/plugin/fleet-joint/score-sheet.mjs`：`rubric_version` 必填；键含 rubric/round/machine/stage/pool/scores；原子写 `<stateDir>/joint-scoring/<round>/<machine>/<key>.json` | `joint-score-sheet.test.mjs` 10/10 | 本机持久化；relay 不存正文/路径 |
| P0.5 | 键用于 P1 | `task.merged` 形状引用 `score_sheet_key` + `rubric_version` | `docs/JOINT-SCORING-AGENT.md` §6 | tally/refine tally 尚未写入该记录 |
| P2 | 独立部署 | 评分 Agent 独立进程/独立 DSH Agent；只读、不派发 | 文档 | 四机实网未验证 |
| P3 | 冷启动路由 | `routing_basis` 三种：`cold_start/history/policy_fixed`；样本 <5 时静态 core 规则 | policy 8/8、joint-tools 2/2 | 真实历史样本未采集 |
| P3 | 工具面参数 | `history_samples` / `history_divergence_rate` 透传 | tools-surface 3/3；digest `8c434dfb…` | 只影响 negotiate，不改变 open |

3.8.3 的定向回归：fleet-joint 全组 + P-1 + task-tier + scoring-sheet + anchor + artifact + policy + tools-surface = **85/85**；`tools.test` **142/143**（唯一 `spawn git ENOENT`）；`relay.test` 沿用 197/197。D7–D13 定向五文件 **71/71**（D12/D13 另计 53/53 组合复跑）；CLI 审批 **21/21**；`npm run test:fleet-joint` **116/116**。3.8.3 包在本轮修复后重打，bytes/sha256 见 `dist/twinsearth-w2m-dsh-plugin-3.8.3.tgz.sha256`。

## 10. 3.8.3 整体闭环状态：发布完成，四机执行面闭环，仅剩人工/重启项

**结论：3.8.3 的单机代码、契约测试、D7–D13 修复、可安装包、npm / GitHub Release / GitHub Packages 三方发布均已完成；PlanA 真机执行、PlanB 4/4 tally 与 finalize/派发/闭环、真实 DSH 会话 2/2 足票 round、`sync_state` 三机 P2P 重放、三机 1 MB P2P + 落盘 SHA 均已闭环。剩余仅四机 DSH 重启后加载 3.8.3、PlanB `closed` 状态向 HSD 传播、重派 generation 与工作流补推。**

| # | 项目 | 现场证据 | 判定 |
| --- | --- | --- | --- |
| 1 | 四机实网 PlanA | `01M8M22H5R3J2JA6C6RZPQVY5V` 四机全 exit 0；round `jr_c2965d1ec3e65e70295ec5a4` 经 planned→running→verifying→closed；签名 Agent 审批 `e88d5940…` | **PASS（执行）/ 部分（一致性）**：未声明 base_commit，聚合 divergent |
| 2 | 四机实网 PlanB（本机插件票） | round `jr_618bdcf257ba1254da7ac951` 已 `closed`：4 ballots，winner `pr_84e4889905a18e79`，sum 356 / avg 89，`final_sha256=ee0bded5…`；final plan `57cfc69f…`、审批 `4897d7a1…`、task `01M8MGFZ7KB4M2B73BYXPQS6HD` | **PASS（流程闭环）/ 票源不可作会话证据**：三张远端 ballot 由本地插件服务生成 |
| 2b | 真实 DSH 会话 PlanB 足票（`jr_79ad`） | judge=null；IM2A+HSD 各 propose + score；`ballots=2`、`required=2`、`partial=false`、`final_sha256=2fb3ecd7…`；final plan `543610af…`、审批 `0ae3004d…`、task `01M8MKBRJRSRCYF1DHKENA9QQY`、round `closed` | **PASS**：两张 final ballot 均来自真实 DSH 会话 |
| 3 | `sync_state` P2P 广播 | TOFUTURE 独立真实 P2P 进程 `publishRoundState`：`ok=true`，sent 三机、failed 0，三条 secure 通道各 7,897 bytes；三台远端 round 由 `scoring` 收敛 `tallied`，`final_sha256` 一致 | **PASS**（独立进程，非 DSH 进程内） |
| 4 | artifact sink 与 1 MB | TOFUTURE 经 `TeamsDataPlane.sendArtifact` 向 macmini / IM2A / HSD 各发 1,048,576 bytes；三机 `ok=true`、6 chunks、ACK ok、落盘 SHA 均 `732212c6…` | **PASS**（真实 P2P 数据面 + 落盘） |
| 5 | 桌面 UI 真实点击 | Windows profile + macmini profile 均已实装 3.8.3（package/lock/node_modules）；四机 DSH 进程仍加载旧代码，未重启；TOFUTURE DSH 当前无法启动 | **PARTIAL**：安装完成，进程与 UI 未复证 |
| 6 | 1 小时弃权重派 | 协议生成 `abandoned + reassignment`，但 `requires_operator_approval:true`，仅建议 | **BLOCKED**：无新 generation/lease/attempt |
| 7 | Git merge 回归 | `spawnSync git ENOENT`；`joint-merge-engine` 等用例失败 | **BLOCKED（环境）** |
| 8 | Windows 全量 `npm test` | `full-test-3.8.3-git2.log`：5053 tests / 1128 suites / pass 5017 / fail 0 / skipped 36；`node scripts/run-declared-tests.mjs` 16m48s | **PASS** |
| 9 | pnpm 11.28.5 policy | 3.8.3 已在 `minimumReleaseAgeExclude`；Windows/macmini profile 均实装成功，`Lockfile passes supply-chain policies`、`exit=0` | **PASS**（`EBADF` 未复现但未关闭） |
| 10 | 三方发布 | npm `latest=3.8.3` 且 tarball SHA256 与本地一致；GitHub Release `v3.8.3` 含 tgz + SHA256SUMS；Packages run `46297036644` 成功 | **PASS**（tag `.github/workflows` 因 token scope 保留上一版） |

**复盘口径**：3.8.3 可以交付“可安装包 + D7–D13 修复 + PlanA 真机执行闭环 + PlanB 4/4 插件票流程闭环 + 真实 DSH 会话 2/2 足票 round + sync_state 三机重放 + 三机 1 MB 落盘 + 三方发布 + 双平台 profile 实装”；不能交付“四机 DSH 重启后的桌面点击、PlanB `closed` 状态向 HSD 自动传播、重派 generation、工作流补推与 `EBADF` 关闭”。这些是剩余待办，不是已知缺陷。

### 10.1 2026-11-30 晚补测证据

- **PlanB tally**：initiator `C:\Users\fangw\.dsh\xclient\rounds\jr_618bdcf257ba1254da7ac951.json`
  `status=tallied`、`ballots=4`、`required_ballots=4`、`winner=pr_84e4889905a18e79`、`sum=356`、
  `average=89`、`final_sha256=ee0bded5…`；macmini / IM2A / HSD 三份 round 文件均同步为 `tallied`。
- **sync_state**：独立进程启动 `P2PWebRtcService` + `FleetJointP2PBus` + `FleetJointService`；
  TOFUTURE 先 `announce`，三对端 `ensure(TOFUTURE)` 后 `publishRoundState` 返回
  `{ok:true, sent:[macmini,IM2A,HSD], failed:[]}`；每条通道 `secure`、7,897 bytes、合计 23,691 bytes。
- **1 MB**：`TeamsDataPlane.sendArtifact()` 发 1,048,576 bytes，三机均 `chunks=6`、ACK `ok`；
  统一 SHA256 `732212c6ec47e11dbb8caabe9a54110cf3297619010e5817ae3c7924a632bd6d`；
  落盘 `9ad39a05b0fb85748683b58d869b69b6.json`（macmini）、
  `eb04721804be1c578a5a545bea009fde.json`（IM2A）、
  `d0d98fac5d2b2bb62fb04c38b80aa838.json`（HSD），SHA 全部一致。
- **传输路径**：三条通道 `path=relay` 指 WebRTC DataChannel 经 TURN relay；应用层 W2M Relay
  `/v1/task` 未承载 artifact 数据。`relay_used=false` 的旧口径应改为“应用层 Relay 未承载”，
  不能表述为“完全不经过任何 relay”。
- **证据边界**：`jr_618` 的三张远端 ballot 由各机本地插件服务生成后经 P2P `BALLOT` 帧入口注入，
  不是 DSH UI 会话。2026-11-30 深夜真实 DSH 会话复证分两步：`jr_69809e0f…` 中 IM2A
  `session-c74c338c…` open+propose、HSD score 90（`judge=true`），但 judge 拓扑只允许 1 张 final ballot；
  随后 `jr_79ad6a4b857377f47f5e35de` 改为 **judge=null**，IM2A+HSD 各 propose + score，
  `tally` 得到 `ballots=2 / required=2 / partial=false / final_sha256=2fb3ecd7…`，final plan
  `543610af…` 经 Agent 签名审批、relay 任务 `01M8MKBRJRSRCYF1DHKENA9QQY` 执行并 `closed`。
  因此“2 人 PlanB 永远不够 quorum”应纠正为“judge 非 null 时 only judge is final；judge=null 时两个参与者即可”。
  PlanA 使用 Agent 签名审批，人类 TTY 路径未单独重放。`sync_state` 为独立进程真实 P2P 重放，
  DSH 进程内仍待重启后复证。

## 11. D7–D13 现场记录（2026-11-30）

| ID | 现场现象 | 根因 | 修复落点 | 回归 |
| --- | --- | --- | --- | --- |
| D7 | `show_me` 差异行是 `[object Object]` | `diffMarkdown` 对对象数组做了 `String()` | `src/plugin/show-me.mjs#diffMarkdown/diffLines` | 对象差异用例 1 条 |
| D8 | broadcast 观察者包含大量离线机 | 目标集在 `targetsFor` 前未窄化到在线 | `src/relay/state/tasks.mjs#createTask`；其他模式保持 `undefined`，避免把 fleetless 在线机误当显式目标 | 在线窄化 + `include_offline` 2 条；fleet-live/takeover 4 条 |
| D9 | 接收端帧到达但 ACK 后 `DATA_PLANE_SINK_REQUIRED` | 本机无 sink，发送端不可见 | `src/plugin/teams/data-plane.mjs#status` | 有/无 sink 2 条；三机 1 MB 真实 ACK + 落盘 SHA |
| D10 | PlanA 审批必须人类 TTY，无人时不能闭环 | 没有 agent 确认路径 | `plan-store.mjs`、`bin/w2m-joint.mjs`、`service.mjs`；`tools.mjs` 不暴露该开关 | agent/人类/阶段 4 条 + CLI 2 条 |
| D11 | PlanB 1 票时只报 `JOINT_SCORE_QUORUM`，看不到缺谁 | `publicRound` 无参与摘要 | `src/plugin/fleet-joint/protocol.mjs#participationSummary` | 1 票/全票/空提案 3 条 |
| D12 | 全量测试里 DPAPI、sharing violation、8.3 短路径均报 `spawn powershell.exe ENOENT` | 测试/备份传输只按名称找 PowerShell，DSH 窄 PATH 不含 System32 | `src/backup/machine-key.mjs#resolvePowershell`；`dsh-page-boot`/`entry-guard` 改用绝对路径 | machine-key 真实 DPAPI 往返 + 窄 PATH 用例；4 个相关套件复跑通过 |
| D13 | `w2m_joint_round` 暴露 `allow_agent_approval`，模型可自行打开审批降级 | 把操作员级降级开关误放进工具 schema | `src/plugin/fleet-joint/tools.mjs` 移除参数与透传；CLI 保留 | `tool-cards` exposure 断言；digest 回到 `331622ee…` |

- 真机 relay：`http://43.142.74.71:8787`；`/healthz` 返回 `devices=270`、`tasks=1718`；在线四机
  `ToFuture 14ba0e60…`、`macmini b1b19d49…`、`IM2A 1d1c0cd2…`、`HSD f4ac44d1…`。
  Windows 与 macmini profile 已实装 3.8.3，但四机运行进程仍加载 3.8.2 代码（`plugin_version=3.8.2`）。
- 四机 `node --version` 输出不同（macmini 9 bytes，其余 10 bytes），且三台没有 git/仓库锚点，
  聚合 `differences` 含 `base_commit/pre_tree_fingerprint/head_commit/stdout_sha256/warnings`。
  这不是传输失败：四台 lease 均 `done`，`counts.ok=4`。
- 限定：`show_me` 差异修复只在单测层验证，尚未用新的真机 `show_me` HTML 复看；`broadcast` 的
  `consistent` 仍只是聚合口径，不是多机内容一致证明。









