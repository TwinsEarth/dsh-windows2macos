# 联合编队测试矩阵（2026-11-28）

| ID | 场景 | 入口 | 断言 | 状态 | 证据 |
|---|---|---|---|---|---|
| FJ-01 | PlanA 开轮 | `w2m_joint_round open planA` | round=analysis，参与机≥2，发起机在列 | PASS | `fleet-joint-service.test.mjs` |
| FJ-02 | PlanA 分析/拆解 | `analyze` | 生成 joint-dev 计划；round=planned；`requires_operator_approval:true` | PASS | 同上，含路径断言 |
| FJ-03 | 无审批不派发 | `mark_dispatched` | `JOINT_DISPATCH_NOT_APPROVED` | PASS | 同上 |
| FJ-04 | 审批后运行/进度 | 注入审批门 + `report` | round=running；30 分钟后 `progress.overdue` | PASS | 同上 |
| FJ-05 | PlanB 无 P2P | `open planB` | `JOINT_P2P_UNAVAILABLE`，不落 round | PASS | 同上 |
| FJ-06 | PlanB 开窗邀请 | `open planB` | P2P 发 `invite`；对端落成同 round_id | PASS | 新增 invite 用例 |
| FJ-07 | PlanB 关窗广播 | `close_proposals` | `scoring` + 发 `scoring_open`；对端同步 | PASS | 同上 |
| FJ-08 | 四机四方案 | `propose` ×4 | 4 份方案、每机一份、重复机拒绝 | PASS | 服务层用例 |
| FJ-09 | 四机评分 | `score` ×4 | 每方案分数齐；改票拒绝 | PASS | 服务层用例 |
| FJ-10 | 汇总选优/补全 | `tally` | 冠军 m1；并入 m2 独有段落；partial 标记 | PASS | 服务层用例 |
| FJ-11 | 最终计划仍需审批 | `finalize` | round=planned；`requires_operator_approval:true` | PASS | 服务层用例 |
| FJ-12 | 10 分钟窗口 | `close before deadline` | `JOINT_PROPOSAL_WINDOW_OPEN`；force 才提前 | PASS | 协议/服务测试 |
| FJ-13 | 1 小时弃权 | `tick` | 其余步骤 done 后生成 reassignment；需审批 | PASS | 协议测试 |
| FJ-14 | 审计不泄密 | 完成 open/analyze/propose | audit 无任务正文/方案/评分 | PASS | 服务层用例 |
| FJ-15 | 记忆禁凭据 | `memory` 含 token/私钥 | `JOINT_MEMORY_SECRET_REJECTED` | PASS | 协议测试新增 |
| FJ-16 | P2P 帧上限 | >1 MiB 帧 | `JOINT_FRAME_TOO_LARGE` | PASS | p2p 测试 |
| FJ-17 | P2P 部分失败 | 2 成功 2 失败 | `JOINT_P2P_PARTIAL`，列失败 peer | PASS | p2p 测试 |
| FJ-18 | 真实 Loader 装载 | `test/loader-entry.test.mjs` + `W2M_DSH_ROOT=D:\DSH` | 12 pass / 1 skip；19 工具；client 入口 active | PASS | 本轮 68.1s |
| FJ-19 | 桌面安装检查 | `check-install.mjs -p desktop` | bundle+profile 合并计数；healthy；relay 可达 | PASS | 修复假阴性后 |
| FJ-20 | 四机实网 PlanA | 四机 + operator token | 真派发、真进度、真回归 | PASS（执行完整，聚合法 divergent） | 2026-11-30：`01M8M22H5R3J2JA6C6RZPQVY5V` 四机 `node --version` 全 exit 0；round `jr_c2965d1ec3e65e70295ec5a4` closed；未声明 base_commit |
| FJ-21 | 四机实网 PlanB | 四机 + WebRTC pool | 真 invite/propose/score/tally | PARTIAL | round `jr_618bdcf257ba1254da7ac951` 在 scoring；1 提案 / 1 票 < quorum 2；tally 被 `JOINT_SCORE_QUORUM` 拒绝 |
| FJ-22 | merge 引擎 | `joint-merge-engine` | 5 用例通过 | BLOCKED | Git 缺失 ENOENT |
| FJ-23 | 发布 | `closeout release` | 只到 release_ready，不执行发布 | PASS（设计） | 协议测试 |
| FJ-24 | fleet 记忆 P2P 同步 | `memory scope=fleet` | 发起机广播 `memory` 帧；对端落库 `sync:synced` | PASS | 服务层 invite 用例 |
| FJ-25 | 到点自动关窗 | 发起机 supervisor | 10 分钟到点自动 `scoring` 并广播 | PASS | 服务层 supervisor 用例 |
| FJ-26 | 最终方案同步 | 发起机 `tally` 后 | 广播 `tally` 帧；参与机校验发起机/哈希/winner 后落 `final_plan`，重复幂等 | PASS | 协议 + 服务层用例 |
| FJ-27 | 三模式策略 | `policy` / `resolveCollabPolicy` | tycoon=all、professional=normal single/critical multi、economy=single/fused；economy multi 拒绝 | PASS | `fleet-joint-policy.test.mjs`、`fleet-joint-tools.test.mjs` |
| FJ-28 | 任务分级 | `importance/priority` | high/urgent 归 critical；显式 importance 优先 | PASS | 同上 |
| FJ-29 | 团队/个人同步范围 | `sync_scope/project_id/server` | team 必须有 project_id+server；personal 留发起机；custom 要安全 URL | PASS | 同上 |
| FJ-30 | auto 选 PlanA/B | `open mode=auto` | 普通落 PlanA，关键落 PlanB；策略入 round | PASS | 服务层用例 |
| FJ-31 | 二次评分 | `refine/refine_tally` | 冠军草稿/融合稿/第二名候选；各机评分；peer 校验并落 refined_final_plan | PASS | 协议 + 服务层用例 |
| FJ-32 | 经济模式不做二次评分 | economy round | `collab.refine=false`，不广播 refine | PASS | 策略测试 |
| FJ-33 | 专业模式预算耗尽降级 | `open auto` + `token_budget:0` | 关键任务落 PlanA，strategy=single，不拉起多机 | PASS | 服务层用例 |
| FJ-34 | 3.8.0 打包 | `node scripts/pack.mjs --out dist --check` | 669 files；压缩/内容字节一致；version=3.8.0 | PASS | `dist/twinsearth-w2m-dsh-plugin-3.8.0.tgz` |
| FJ-35 | PlanB 本地先落库 | `propose` / `score` 遇 P2P 部分失败 | 返回 `saved:true`；本机 round 保留 proposal/ballot | PASS | `fleet-joint-service.test.mjs` |
| FJ-36 | tick 归属 | 参与机调用 `tick` | `JOINT_ONLY_INITIATOR_CAN_TICK`；supervisor 跳过非发起机 | PASS | `fleet-joint-service.test.mjs` |
| FJ-37 | 弃权时钟口径 | 滞后机先完成一个步骤 | 1 小时从其他机器全部完成起算 | PASS | `fleet-joint-protocol.test.mjs` |
| FJ-38 | 弃权后迟到结果 | 已 abandoned 机器提交 done | `JOINT_MACHINE_ABANDONED` | PASS | `fleet-joint-protocol.test.mjs` |
| FJ-39 | 重派目标过滤 | 其余机器均 abandoned | `JOINT_NO_REASSIGNMENT_TARGET` | PASS | `fleet-joint-protocol.test.mjs` |
| FJ-40 | Relay 世代守卫 | 旧 attempt 结果 / 已取消任务 | `STALE_ATTEMPT` / `TASK_CANCELLED` | PASS | `relay.test.mjs` |
| FJ-41 | 能力门禁入口 | `w2m_run requirements_json` | 合法 JSON 归一化；非法/超限 `W2M_BAD_REQUIREMENTS` | PASS | `dispatch-requirements.test.mjs` |
| FJ-42 | 3.8.1 打包 | `node scripts/pack.mjs --out dist --check ...3.8.1.tgz` | 669 files；压缩/内容一致；bytes/sha256 见 `dist/*.tgz.sha256` | PASS | `dist/twinsearth-w2m-dsh-plugin-3.8.1.tgz` |
| FJ-43 | 传输策略拒绝 | `w2m_run transport_policy=p2p_only` 无直连 | 返回 `P2P_REQUIRED_UNAVAILABLE`，`transport:none`，`relay_fallback:false`；relay task 被 cancel | PASS | `fleet-joint-contract.test.mjs` helper 用例；`tools.test.mjs` w2m_run cancel 用例 |
| FJ-44 | Relay 抑制 p2p_only | `emitOffer` | 不发布 SSE offer，lease 保持 queued | PASS | `fleet-joint-contract.test.mjs` |
| FJ-45 | Agent 拒绝 relay p2p_only offer | `heartbeat task.offer` | 记录 `P2P_REQUIRED_RELAY_OFFER` 并 break | PARTIAL | 代码路径已加；未单独驱动 heartbeat 用例 |
| FJ-46 | 公开 schema | `w2m_joint_plan action=schema` | plan/proposal/ballot 三 schema 可解析；`side_effect`/`pool_seq` 存在 | PASS | `fleet-joint-contract.test.mjs` |
| FJ-47 | 方案池 seq/补拉 | 两机池 vs 三机期望 | 缺池拒绝评分 `JOINT_PROPOSAL_POOL_INCOMPLETE`；补拉后期望一致 | PASS | `fleet-joint-contract.test.mjs` |
| FJ-48 | 心跳不复位进度 | `recordHeartbeat` + 31 分钟无 report | `progress.overdue` 仍为 true | PASS | `fleet-joint-contract.test.mjs` |
| FJ-49 | 非幂等弃权重派 | `node` 步骤弃权 | `reassigned_steps=0`，`manual_queue_steps=1`，需人工审批 | PASS | `fleet-joint-protocol.test.mjs` |
| FJ-50 | 聊天镜像敏感跳过 | 含 `"kind":"fleet-joint"` 的文本 | 不写入 Relay chat mirror | PARTIAL | 代码已加正则；未补专门镜像用例 |
| FJ-51 | 3.8.2 打包 | `node scripts/pack.mjs --out dist --check dist/twinsearth-w2m-dsh-plugin-3.8.2.tgz` | 673 files；压缩/内容一致；bytes/sha256 见同目录 `.tgz.sha256` | PASS | `dist/twinsearth-w2m-dsh-plugin-3.8.2.tgz` |
| FJ-52 | 四机实网契约链 | 四机 + operator token + WebRTC pool | 真 p2p_only、真 seq 补拉、真 30 分钟心跳、真弃权人工队列 | PARTIAL | operator token 已找到（`~/.w2m/operator-token`），真 `/v1/task` 已派发；P2P pool 仍只在 DSH 进程内，headless 未重放 `sync_state` |
| FJ-53 | 协议版本握手 | `v=2` 的 invite 进入 3.8.2 服务 | 拒绝 `JOINT_PROTOCOL_VERSION_MISMATCH`，期望 3 | PASS | `fleet-joint-service.test.mjs` |
| FJ-54 | 融合 N/N+1 对照 | `scripts/fleet-fusion-experiment.mjs` | 同一 N+1 ballot；配对 delta 可为负；固定 seed 确定；30×4 手工臂 `mean_delta=-0.1121`、gate=false | PASS（合成） | `test/fleet-fusion-experiment.test.mjs`；非生产证据 |
| FJ-55 | 任务分层全三或全无 | `w2m_run importance/merge_policy/cost_mode` | 缺一 `W2M_BAD_TASK_TIER`；未知值带 field；完整 tier 进 payload/return | PASS | `task-tier-contract.test.mjs`、`tools.test.mjs` tier 用例 |
| FJ-56 | 任务分层落库/面板 | Relay `createTask` | task/ledger/summary/projectBoard/`w2m_tasks` 带 `task_tier`；`task.created` 事件只带元数据 | PASS | `task-tier-relay.test.mjs` |
| FJ-57 | 评分表外部文件 | `scripts/joint-score-sheet.mjs` | 合法 sheet 归一化并给出 `scores_json`；未知维度/越界/错 round 具名拒绝 | PASS | `joint-score-sheet.test.mjs`；无独立评分工具 |
| FJ-58 | 执行后三锚漂移 | Agent 信封 `post_tree_fingerprint`/`head_commit` | `clean/head_moved/uncollected/unreadable` 四分类；聚合 `post_anchors`；缺失不冒充 clean | PASS | `anchor-drift.test.mjs`；`relay.test.mjs` 回归 |
| FJ-59 | ArtifactRef 路径脱敏 | ref `sink` | 只带 `kind`；旧 `rel_path/path/...` 返回 `ARTIFACT_PATH_EXPOSED`；webrtc-real-pair 改用 object_id 读回 | PASS | `artifact-ref-dir-sink.test.mjs` |
| FJ-60 | 路由/评分分离 | `resolveCollabPolicy` | `execution_routing`/`scoring_depth`/`saved_token_classes` 分离；`compute`/`scoring_agents` 兼容 | PASS | `fleet-joint-policy.test.mjs` |
| FJ-61 | 经济模式未就绪标记 | `economy` policy | `sync_channel_not_ready=true`、`SYNC_CHANNEL_NOT_READY`，warning 明示 artifact sink 未闭合 | PASS | `fleet-joint-policy.test.mjs` |
| FJ-62 | 3.8.3 打包 | `node scripts/pack.mjs --out dist --check dist/twinsearth-w2m-dsh-plugin-3.8.3.tgz` | 716 files；压缩/内容一致；bytes/sha256 见 `dist/*.tgz.sha256` | PASS | `dist/twinsearth-w2m-dsh-plugin-3.8.3.tgz` |
| FJ-63 | 评分表 rubric 键 | `rubric_version` + canonical sheet | 必填；换 rubric 键变化；缺失/非法具名拒绝 | PASS | `joint-score-sheet.test.mjs` |
| FJ-64 | 评分表持久化 | `persistScoreSheet` + `--persist` | 原子写 round/machine/key；同表复用；不安全 round 拒绝 | PASS | 同上（10 用例） |
| FJ-65 | 冷启动路由 | `negotiate history_samples<5` | `routing_basis.kind=cold_start`；critical 多机、normal 单机 | PASS | `fleet-joint-policy.test.mjs`、`fleet-joint-tools.test.mjs` |
| FJ-66 | 历史率路由 | `history_samples>=5` + rate | rate<0.25 单机；>=0.25 多机；basis=history | PASS | 同上 |
| FJ-67 | P1 合并记录契约 | `task.merged` 形状 | 只引用 score_sheet_key/rubric_version；不内联正文 | CONTRACT | 尚未接入 tally；见 `docs/JOINT-SCORING-AGENT.md` §6 |
| FJ-68 | 3.8.3 打包 | `node scripts/pack.mjs --out dist --check dist/twinsearth-w2m-dsh-plugin-3.8.3.tgz` | 版本 3.8.3；压缩/内容一致；bytes/sha256 见 `.tgz.sha256` | PASS（构建） | `dist/twinsearth-w2m-dsh-plugin-3.8.3.tgz` |
| FJ-69 | 四机实网 PlanA/PlanB | 四机 + operator token + WebRTC pool | 真 `/v1/task`、真 invite/propose/score/tally | PARTIAL | PlanA 已闭环；PlanB 停在 scoring 缺第二票；见 FJ-20/FJ-21 |
| FJ-70 | 桌面 UI 点击 | 桌面 DSH 3.8.3 | 勾选联合舰队、驾驶舱操作、截图/回读 | BLOCKED | 桌面仍 3.7.7；3.8.1/3.8.3 未安装 |
| FJ-71 | 1 小时弃权重派 generation | 真机弃权 + 审批 | 新 generation/新 lease/新 attempt，不只建议 | BLOCKED | 当前仅 `reassignment` 建议，`requires_operator_approval:true` |
| FJ-72 | Git merge 回归 | Git 可用 | `joint-merge-engine` 等 merge 用例通过 | BLOCKED | `spawnSync git ENOENT`（环境缺失，非新代码回归） |
| FJ-73 | Windows 全量 `npm test` | 拆分后的全量脚本 | 全仓全量通过 | PASS | `node scripts/run-declared-tests.mjs`：5053 tests / 1128 suites / pass 5017 / fail 0 / skipped 36（16m48s）；`npm test` 仍受命令行长度限制，必须走该脚本 |
| FJ-74 | 3.8.3 analyze 任务树 | `buildPlan task_tree` + `w2m_joint_plan task_tree_json` | tier/importance/merge_policy/budget_hint 进入 plan/task_tree/steps；旧 steps 形状不变 | PASS | `fleet-joint-p0-383.test.mjs`、`fleet-joint-p0-383-service.test.mjs`、`fleet-joint-entry-383.test.mjs` |
| FJ-75 | 裁判独立性 | `judge_machine_id` + `addProposal/addBallot` | 裁判不得生产候选；执行机票 advisory；仅裁判票进入最终 tally | PASS | 同上 |
| FJ-76 | 六态门分流 | `evaluateSixStateGate` + close/tally | consistent 跳过评分；partial 只记录不评分；failed/unverifiable 排除；divergent-platform 分组且无全局 winner；六态值来自 `chatops/fleet.mjs` | PASS | 同上 |
| FJ-77 | N+1 refine | `buildRefineCandidates/openRefinement` | N=六态过滤后的有效原始候选数；本地保留完整 N 审计；P2P 只传 top3 原始 + 唯一 fused；重复构建/重复 open 不重复融合 | PASS | 同上 |
| FJ-78 | 3.8.3 P0 定向回归 | `node --test` 11 文件 | 115 tests / 25 suites / 115 pass / 0 fail | PASS | 2026-11-29 本轮 |
| FJ-79 | 3.7.9 本地打包（版本号校正） | `node scripts/pack.mjs --out dist --check dist/twinsearth-w2m-dsh-plugin-3.7.9.tgz` | 686 files；bytes/sha256 见 `.tgz.sha256`；compressed/content identical | PASS（构建） | `dist/twinsearth-w2m-dsh-plugin-3.7.9.tgz`、`.sha256` |
| FJ-80 | stateDir 入口 | 真实 `plugin.apply` + `w2m_joint_plan create` | 计划落在 `<stateDir>/joint-dev/plans`（不是 joint-dev/joint-dev）；无 stateDir 时回退 `<DSH_HOME>/xclient`，不再直接 `JOINT_STATE_UNAVAILABLE` | PASS | `fleet-joint-entry-383.test.mjs` |
| FJ-81 | 非六态终态 | `close_proposals gate_state=timeout` | gate 识别 `terminal_verdict`；`scoring_allowed:false`；返回 `JOINT_SIX_STATE_NOT_SCORABLE`，不打开评分 | PASS | `fleet-joint-p0-383.test.mjs`、`fleet-joint-p0-383-service.test.mjs` |
| FJ-82 | `w2m_run` → 联合执行绑定 | service `prepareExecution` + `recordExecution`；tool `joint_round_id` | 未 running 拒绝；未计划命令拒绝；计划外 lease 取消任务；`execution_topology` / `scoring_topology` 分离；judge 不计候选；`execute` 在建 task 前调用 joint 服务 | PASS（service + entry + surface） | `fleet-joint-p0-383-service.test.mjs`、`w2m-run-joint-entry-383.test.mjs`、`tools-surface.test.mjs` |
| FJ-83 | `w2m_wait` → 结果回写与评分拓扑 | service `prepareExecutionResults` + `recordExecutionResults`；tool `joint_round_id` | 未绑定任务/非 running 拒绝；按机器记录 `status/exit_code/stdout_sha256`；成功且非裁判才进候选；partial 不打开评分；`score` 在结果未就绪时返回 `JOINT_SCORING_RESULTS_INCOMPLETE` | PASS（service + entry + surface） | `fleet-joint-p0-383-service.test.mjs`、`w2m-wait-joint-entry-383.test.mjs`、`tools-surface.test.mjs` |
| FJ-84 | 质量增益/返工风险路由 | `negotiateRoute` + tool `open/negotiate` | `history_quality_gain` 与 `history_rework_rate` 独立；高质量增益/高返工风险走多机；负增益/低风险走单机；冷启动忽略历史指标；普通任务仍单机 | PASS | `fleet-joint-policy.test.mjs` |
| FJ-85 | pipeline / mapreduce 执行绑定 | service `prepareExecution stages` + tool `mode=pipeline|mapreduce` | pipeline 按 stage 逐个匹配计划并绑定全部步骤，stage 机器集合不一致返回 `JOINT_EXECUTION_TOPOLOGY_MISMATCH`；mapreduce 绑定 map 步骤、reduce 仍独立；不再返回 `JOINT_EXECUTION_MODE_UNSUPPORTED` | PASS（service） | `fleet-joint-p0-383-service.test.mjs` |
| FJ-86 | 同一 task 多机整篇融合 | `blendExecutionDocuments` + 同 task 两个 `stdout_ref` | variant id 冲突时使用 `task_id:machine_id`；两份独立改动都保留，不返回 `BLEND_VARIANT_DUPLICATE` | PASS | `joint-result-documents.test.mjs` |
| FJ-87 | 联合舰队默认 PTC | 开启联合舰队 → `POST /api/w2m/default-preset {preset:'ptc'}`；关闭 → `{preset:null}` | 写入 DSH `agent-preset-registry.selectedDefault=ptc`；关闭时 unset 恢复部署默认；仅允许 ptc/standard；当前会话不被切换 | PASS（route） | `default-preset-route.test.mjs` |
| FJ-88 | stdout 对象读前尺寸门 | `materializeStdoutRef` + ref 谎报小尺寸、磁盘文件 2 MiB | `stat` 在 `readFileSync` 前拒绝，返回 `ARTIFACT_TOO_LARGE`，不整文件读入 | PASS | `joint-result-documents.test.mjs` |
| FJ-89 | PTC 设置真实 Loader 闭环 | `loader-entry.test.mjs` + 一次性 DSH profile | `connection.fetchRoutes` 调 GET → POST ptc → GET `selected_default=ptc` → POST null 恢复；真实 settings provider 落库 | PASS | `loader-entry.test.mjs`、`dsh-loader-driver.mjs` |
| FJ-90 | D7 结构化差异 | `show_me` 对象差异 | 输出 `${machine_name}.${field}` 标签，不出现 `[object Object]` | PASS | `test/show-me.test.mjs` |
| FJ-91 | D8 broadcast 观察者收敛 | `createTask` 默认目标集 | 仅有在线机成为 observer；`include_offline:true` 回退全部 | PASS | `test/broadcast.test.mjs` |
| FJ-92 | D9 sink 状态可见 | `TeamsDataPlane.status()` | `receive_ready/sink_configured/sink_kind/receive_blocked_by`；显式 `sink:null` 报 `TEAM_DATA_SINK_REQUIRED` | PASS | `test/teams-data-plane.test.mjs` |
| FJ-93 | D10 Agent 自签 | `approve --agent` + CLI `dispatch --agent` | 签名体含 `method:'agent'`、`stage`、`plan_sha256`；无 `--agent` 仍 `HUMAN_CONFIRMATION_REQUIRED`；PlanB final 默认人类；模型工具面不可设置该降级 | PASS | `test/team-approval-stage.test.mjs`、`test/joint-cli.test.mjs`、`test/tool-cards.test.mjs` |
| FJ-94 | D11 PlanB 缺票摘要 | `publicRound().participation` | 1 票 < 2 票门槛；缺失机器、`ready_to_tally=false`、`blocked_by=JOINT_SCORE_QUORUM` 可见 | PASS | `test/fleet-joint-policy.test.mjs` |
| FJ-95 | 四机 artifact sink 配置 | IM2A / macmini / TOFUTURE / HSD | `sink.json` 为 `{kind:'dir',root:...}`；安装版 `TeamsDataPlane` 加载 `sink.kind=dir` | PASS（配置 + 落盘） | 各机 `~/.dsh/xclient/dataplane/sink.json`；1 MB P2P 落盘 SHA 见 FJ-103 |
| FJ-96 | D7–D11 定向回归 | 五文件 `node --test` | 71 tests / 8 suites / 71 pass / 0 fail | PASS | 2026-11-30 |
| FJ-97 | CLI 审批回归 | `joint-cli` + `operator-key-approval` | 21 tests / 5 suites / 21 pass / 0 fail | PASS | 2026-11-30 |
| FJ-98 | fleet-joint 回归 | `npm run test:fleet-joint` | 116 tests / 25 suites / 116 pass / 0 fail | PASS | 2026-11-30 |
| FJ-99 | D12 窄 PATH 下的 PowerShell/DPAPI | 清空 System32 的 PATH + 真实 DPAPI | `resolvePowershell()` 返回绝对 System32 路径；32 字节 protect/unprotect 往返成功；sharing violation 与 8.3 用例不再 `ENOENT` | PASS | `test/backup-machine-key.test.mjs`、`backup-access`、`backup-run`、`entry-guard`、`dsh-page-boot` |
| FJ-100 | D13 工具面审批降级边界 | `w2m_joint_round` schema + `tool-cards` exposure | schema 不含 `allow_agent_approval`；模型无法设置 allow-list/凭据；digest 固定为 `331622ee…` | PASS | `test/tool-cards.test.mjs`、`test/tools-surface.test.mjs` |
| FJ-101 | 3.8.3 三方发布 | npm canonical、GitHub Release、GitHub Packages | npm `latest=3.8.3` 且 tarball SHA256 与本地一致；Release `v3.8.3` 含 tgz + SHA256SUMS；Packages run `46297036644` 成功 | PASS | `https://github.com/TwinsEarth/dsh-windows2macos/releases/tag/v3.8.3`；`npm view @twinsearth/w2m-dsh-plugin@3.8.3` |
| FJ-102 | profile pnpm 实装 3.8.3 | `pnpm add @twinsearth/w2m-dsh-plugin@3.8.3`（pnpm 11.28.5） | `Lockfile passes supply-chain policies`、`exit=0`；package/lock/node_modules 均为 3.8.3 | PASS | `C:\Users\fangw\.dsh\profiles\desktop`、`/Users/fang/.dsh/profiles/desktop`；`EBADF` 未触发，DSH 需重启加载 |
| FJ-103 | PlanB 4/4 tally | `jr_618bdcf257ba1254da7ac951` + 4 张 ballot（各机本地插件服务 + P2P 注入，非 DSH UI 会话） | `status=tallied`；winner `pr_84e4889905a18e79`；sum 356 / avg 89；`final_sha256=ee0bded5…` | PASS（tally；票源不可作会话证据） | initiator + macmini / IM2A / HSD round JSON |
| FJ-104 | `sync_state` 三机 P2P 重放 | 真实 `P2PWebRtcService` + `FleetJointP2PBus` + `publishRoundState` | `ok=true`，sent 三机、failed 0；三条 secure 通道各 7,897 bytes；三台 round `scoring→tallied` 且 `final_sha256` 一致 | PASS（独立进程） | 2026-11-30 晚补测 |
| FJ-105 | 三机 1 MB P2P + 落盘 SHA | `TeamsDataPlane.sendArtifact()` → macmini / IM2A / HSD | 三机 `ok=true`、6 chunks、ACK ok；统一 SHA256 `732212c6…`；三份 sink 文件 SHA 一致 | PASS | `9ad39a05…json` / `eb047218…json` / `d0d98fac…json` |
| FJ-106 | Teams 六技能注册表 | `skills/teams*` + `w2m_team_skills` | 六个 SKILL.md 可独立加载；`user_only` / `event_driven`、`fleet_aware`、`trigger_events` 生效；只读工具面 | PASS | `test/teams-skill-registry.test.mjs`、`test/teams-skills-tool.test.mjs` |
| FJ-107 | PlanB finalize + 审批 + 派发 + 闭环 | `jr_618bdcf257ba1254da7ac951` | final plan `57cfc69f…`；审批 `4897d7a1…`（stage final）；task `01M8MGFZ7KB4M2B73BYXPQS6HD`；IM2A exit 0；round `closed` | PASS | initiator round JSON、plan、approval、relay task |
| FJ-108 | 真实 DSH 会话参与 PlanB（judge 拓扑） | IM2A `session-c74c338c…` + HSD 会话 | IM2A open+propose `pr_ccbbef15…`；HSD score 90（judge=true）；judge 非 null 时仅裁判票为 final，`allow_partial` tally 1 票；task `01M8MGPVH3BG6MY9GYZE2TZKNZ`，round `closed` | PASS（D11 约束复证） | IM2A/HSD round JSON、transcript、task |
| FJ-109 | IM2A pnpm 3.8.3 安装边界 | `pnpm add` in `C:\Users\Administrator\.dsh\profiles\desktop` | `EBADF symlink '.dsh/profiles/desktop' -> pnpm/store/v11/projects/…`；安装未完成，yaml 已回滚 | BLOCKED（本机故障） | 2026-11-30 深夜 |
| FJ-110 | 真实 DSH 会话 2/2 足票 + finalize + closed | `jr_79ad6a4b857377f47f5e35de`，judge=null，IM2A+HSD 各 propose + score | `ballots=2`、`required_ballots=2`、`partial=false`、`missing=[]`、`final_sha256=2fb3ecd7…`；final plan `543610af…`、审批 `0ae3004d…`、task `01M8MKBRJRSRCYF1DHKENA9QQY`、IM2A exit 0、round `closed` | PASS | IM2A/HSD round JSON、plan、approval、relay task |

