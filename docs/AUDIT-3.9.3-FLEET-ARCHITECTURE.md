# W2M 3.9.3 只读架构审计报告：联合舰队 / 编队协作 / 核心架构 / 数据流

> **审计基线**：仓库 `E:\DB\W2M`，分支 `release/v3.9.2`，HEAD `a8f8138`（= 已发布 v3.9.2，`package.json:3`），本轮目标版本 3.9.3。读取时间 2026-12-04，读取那一刻的工作树。
> **审计方式**：只读源码与文档，未修改任何 `src/`、`test/`、`package.json`、配置文件；未执行任何 git 写操作。
> **证据分级**：`file:line` = 代码锚点（读取时刻行号）；「无代码证据，属推断」= 未在源码中定位到对应实现；真机数字一律标注来源文档，不当作代码证据。
> **在途改动提示**：读取时刻工作树有 19 个 `src/`、4 个 `test/` 文件被修改尚未提交，另有若干未跟踪目录/临时文件（`git status` 只读核对）。报告中凡基线与在途实现不一致处，均单独标注【基线】/【在途未提交】。
> **§5 重写说明（2026-12-04）**：第 5 节「红线合规」已按当前工作树重新读码核实后整节重写；本轮执行环境 git 不可用，HEAD 哈希、未提交文件清单未复核，结论以源码 `file:line` 为准。其余章节（§2–§4、§6–§8）的非红线结论保持上一轮口径。

---

## 1. 结论先行

1. **维度一（联合舰队 / 编队 / dsh-teams）**：控制面（relay-tcp）链路在代码上闭环——工具入口 → operator token 鉴权 → relay 建租约 → 心跳/结果回收；但 PlanB（hash-merge 修订）与跨机状态同步**只走 WebRTC P2P、无 relay 兜底**，P2P 不可用时整条协作链在代码层即被拒绝（`src/plugin/fleet-joint/service.mjs:393-398`、`:213-214`、`:1471-1472`、`:2412`）。
2. **维度二（架构 / 权限 / 内存 / 网络）**：两平面策略在 `transport-policy.mjs` 落地（control=relay-tcp，data=webrtc-v1，`src/plugin/teams/transport-policy.mjs:22-31`）；审批链在 joint-dev 侧有 Ed25519 签名 + TTL + 级别 + 一次性消耗门禁（`src/plugin/joint-dev/plan-store.mjs:147-331`）；多数写入路径有字节/条数上限。聚合层已把 `unbound` 投影降级（`src/relay/report.mjs:120-126`），但 broadcast 观察者租约由 relay 侧目标集放大。
3. **维度三（服务 / 门禁 / 调用链 / Agent 工作流 / RAG）**：relay 端点表完整、配置中心共 **8 组 / 91 字段 / 90 可写 / 1 只读**（schema 实跑汇总，见 §4.2）；六技能动作有注册表但评审"分裁人数不足"的判定标签在源码中未找到同名常量。**W2M 内不存在向量检索 / embedding / 语义召回，无 RAG；最接近的是本地 append-only 记忆文件 + 全文行读取。**
4. **红线合规（2026-12-04 重写口径，详见 §5）**：六个 relay 入站入口已接控制面断言；结果面守卫默认 enforce；结果信封出机时已剥离 stdout/stderr 头尾、文件清单、差异统计与 argv 回显；落盘前有统一投影。**仍未闭环**：评审评论/发现文字、群聊正文与 E2E 密文仍在 relay 内存与 HTTP 链路中转；决策/项目记忆的 live 文本仍随内存与回读接口流转；通知 subject、COMPARABLE_FIELDS 残留、遗留分片路径、项目 artifact 裸计数键等待协议确认（§5.3、§5.4）。`command_argv` 属指令、允许在派发控制面传输；结果信封不回显 argv 是去冗余，不是"argv 被红线禁止"（§5.1）。

**最关键的风险**

- **P0-1：PlanB 与跨机同步强依赖 P2P，relay 不兜底**，P2P degraded 时联合协作不可用（代码证据 §3.1、§6-P0-1）。
- **P0-R1（已降级为残余项）**：结果输出正文不再随结果信封回传 relay、结果守卫默认 enforce；残余差距在评审文本与群聊正文/密文的链路中转（§5.3-1、§5.3-2）。
- **P0-R2（部分闭环）**：fleet-memory 已摘要化、结果 ledger 已投影、聊天落盘默认 off；relay 仍持有设备对称令牌 `device_token`（`src/relay/state/members.mjs:285`），评审/聊天/决策记忆文本通道未闭环（§5.3、§5.4）。
- **P1-1：broadcast 只指定 executor 时，relay 把全部在线设备建为观察者租约**；基线工具层无目标机守卫，relay 侧也未强制（`src/relay/state/tasks.mjs:345-355`、`:721-734`）。
- **待复核：签名 `unbound` 的外部口径**。relay 聚合层已把 `unbound` 投影为 `unverifiable` 并挡在 Step2 `ok` 之外（`src/relay/report.mjs:120-126`、`:249-258`）；但 raw 状态仍落库（`src/relay/state.mjs:1233`），直读 raw 的视图/工具是否误判需第二轮复核（§6-P2-4）。

---

## 2. 维度一：联合舰队 / 编队 / dsh-teams

### 2.1 模块地图

> 行号为读取那一刻快照；工作树存在在途未提交改动，`fleet-joint/service.mjs` 等文件行号可能随后续提交漂移。方法名/常量名是稳定锚点，行号仅作定位辅助。

| 模块 | 职责 | 入口 / 关键锚点 |
|---|---|---|
| `src/plugin/fleet-joint/service.mjs` | 联合轮次（round）状态机：open/analyze/prepareExecution/dispatch/propose/sync/report/closeout/memory；PlanA/PlanB 分叉、P2P 总线接入 | 类定义 `:121`；构造 `:127`；`p2pState` `:170`；`open` `:313`；`markDispatched` `:1271`；`report` `:2392`；`closeout` `:2485`；`memory` `:2549`；工厂 `createFleetJointService` `:2620` |
| `src/plugin/fleet-joint/store.mjs` | 轮次 JSON、审计 JSONL、联合记忆的本机持久化；审计 32 MiB 单代轮转 | `FleetJointStore` `:34`；rounds 目录 `:39`；audit 文件 `:40`；轮转阈值 `:184`；`appendMemory` `:215`；`readMemory` `:228` |
| `src/plugin/fleet-joint/p2p-bus.mjs` | 联合协议 P2P 帧总线；**文件头明确"无 relay URL、无 HTTP fallback"** | 文件头 `:1-9`；帧上限 `JOINT_FRAME_MAX_BYTES=1 MiB` `:14`；帧类型 `:16`；`buildFrame` `:41` |
| `src/plugin/fleet-joint/protocol.mjs` | 联合协议常量：版本、PlanA/PlanB、状态、窗口/超时、评分维度、字节上限 | `FLEET_JOINT_VERSION=3` `:34`；模式 `:35-37`；提案窗口 10 min `:81`；心跳 5 min `:88`；放弃 1 h `:141`；`ROUND_STATUS` `:145`；字节上限 `:160-163` |
| `src/plugin/fleet-joint/collab-policy.mjs` | 协作模式 / 重要度 / 路由策略归一化与路由决策 | `resolveCollabPolicy` `:92`；`normalizeCollabMode` `:103`；`negotiateRoute`（被 service 引用 `service.mjs:64`） |
| `src/plugin/fleet-joint/tools.mjs` | 把联合服务注册成 DSH 工具（`w2m_joint_round` 等） | `registerFleetJointTools` `:22`；`w2m_joint_round` `:26` |
| `src/plugin/fleet-joint/score-sheet.mjs` | 评分表本地契约与持久化（rubric 版本入哈希域） | `DEFAULT_RUBRIC_VERSION` `:15`；分值区间校验 `:42-45` |
| `src/plugin/teams/service.mjs` | Teams 只读服务：花名册在线/stale 判定、dispatch 门禁开关 | stale 阈值 `:336`；花名册 `:355`；门禁 `model_may_approve:false / model_may_dispatch:false` `:450-460`；data plane 懒加载 `:472` |
| `src/plugin/teams/v2-service.mjs` | Teams V2 有状态层：本地文件 + 纯规划/校验/成本/演化；**不持有 dispatch、relay 传输、审批、机器执行** | 文件头 `:1-7`；五支柱装配 `:21-25`；`TEAMS_V2_VERSION=2.0.0` `:27` |
| `src/plugin/teams/orchestrator.mjs` | V2 计划编排：角色、步骤状态、计划状态、依赖图 | 角色 `:14`；步骤状态 `:25`；计划状态 `:26`；`checkGraph` `:74` |
| `src/plugin/teams/verification.mjs` | V2 校验纯函数（被 v2-service 引用 `v2-service.mjs:22`） | — |
| `src/plugin/teams/cost.mjs` | V2 成本台账：quote / record / summarize（`v2-service.mjs:23`） | — |
| `src/plugin/teams/frameworks.mjs` | 框架选择与内置框架清单（`v2-service.mjs:25`） | — |
| `src/plugin/teams/evolution.mjs` | 候选演化：addCandidate / promote / rollback / checkStop（`v2-service.mjs:24`） | — |
| `src/plugin/teams/data-plane.mjs` | Teams 数据面分片/断点续传 | 工件上限 64 MiB `:44`；分片 192 KiB `:47`；ack 30 s `:50`；ack 上限 120 s `:53`；类 `:72` |
| `src/plugin/teams/transport-policy.mjs` | 两平面策略归一化与失败码 | control `relay-tcp` `:22`；data `webrtc-v1` `:25`；`maxAttempts=33` `:28`；下限 `:31`；data 报文类型 `:43` |
| `src/plugin/teams/presence.mjs` | 在线 / stale 判定与花名册汇总 | stale 语义 `:14`；`describeEntry` `:119`；花名册汇总 `:157-171` |
| `src/plugin/teams/skill-registry.mjs` | 六动作 → 技能文件注册表 | `TEAM_ACTIONS` `:29`；`ACTION_SKILL` `:31-38`；`MAX_SKILLS=32` `:39` |
| `src/plugin/teams/registry.json` | 六动作清单（assemble/dispatch/sync/review/reconcile/retro） | `actions` `:19` |
| `src/plugin/teams-plugin.mjs` | Teams 工具装配；V2 五个本地工具注册 | V2 工具名清单 `:58-63`；`w2m_team_orchestrate` `:171`；`w2m_team_verify` `:265`；`w2m_team_cost` `:321` |
| `src/plugin/fleet-binding.mjs` / `fleet-chat-route.mjs` / `fleet-config.mjs` / `fleet-home.mjs` / `fleet-merge.mjs` / `fleet-target.mjs` / `council-fleet.mjs` | 舰队绑定、聊天路由、配置、首页、记忆合并、本机身份/目标选择、议会舰队 | 见 `src/plugin/tools.mjs:102-112` 的装配引用 |
| `src/chatops/fleet.mjs` | 聊天层跑舰队任务并读 verdict（无工具注册表形态） | 文件头 `:1-9` |
| `src/chatops/fleet-join.mjs` | 同账号免配对码入队 | 文件头 `:1-9` |
| `src/chatops/fleet-scope.mjs` | 请求可达设备范围 / 配对码准入舰队 | 文件头 `:1-9` |
| `src/chatops/fleet-wiring.mjs` | 把舰队范围判定接入 relay 决策 | 文件头 `:1-9` |
| `src/relay/server.mjs` | relay HTTP/SSE 服务、鉴权、端点分发 | 鉴权 `authorizeTaskDispatch` `:2571`；端点表见 §4.1 |
| `src/relay/state.mjs` / `state/tasks.mjs` | 设备注册表（`devices` Map `state.mjs:212`）、任务、租约、签名状态、聚合状态 | 签名状态机 `state.mjs:1195-1249`；任务目标集 `state/tasks.mjs:340-364`；观察者租约 `:721-734` |
| `src/relay/peers.mjs` | P2P 候选地址注册表（易失、不持久化、单机只能为自己宣告） | 文件头 `:1-31`；`MAX_CANDIDATES=16` `:35` |
| `src/agent/webrtc/pool.mjs` | WebRTC 会话池：建连、重试退避、peer 上限 | 池失败码 `:59-68`；冷却 60 s `:71`；起始尝试 3 次 `:100`；退避 500 ms `:103`；peer 上限 `:259`；尝试上限 5 次 `:262` |
| `src/agent/webrtc/signaling.mjs` | 信令客户端：WS 建连、offer/answer/ICE、超时 | 信令失败码 `:25-35`；`PEER_TIMEOUT` `:33`；URL 构造 `:52` |
| `src/agent/webrtc/provider-node.mjs` | 外部 WebRTC 引擎进程候选探测与兼容性判定 | 候选顺序文件头 `:11-16`；`PROVIDER_NODE_INCOMPATIBLE` `:28`；探测超时 12 s `:31`；foreign 绝对路径判定 `:63-65`、`:89-91`；Doubao runtime 候选 `doubaoNodeCandidates` `:128` |
| `src/agent/lifecycle/offer.mjs` / `execute.mjs` / `deliver.mjs` / `heartbeat.mjs` | 机器侧生命周期四阶段：接单 → 执行 → 回传 → 心跳 | `createOfferPhase` `offer.mjs:51`；`createExecutePhase` `execute.mjs:49`；`createDeliverPhase` `deliver.mjs:52`；`createHeartbeatPhase` `heartbeat.mjs:107` |

### 2.2 一次联合派发（PlanA，CLI 路径）从入口到租约落定的逐跳链

1. **CLI 建计划**：`bin/w2m-joint.mjs` 解析 `plan create` → `buildPlan`（`src/plugin/joint-dev/dispatch.mjs:197`）→ `savePlan` 落本机 state 目录（`plan-store.mjs` 持久化目录 `:52`）。
2. **操作员审批**：CLI `approve` → `approvePlan`（`plan-store.mjs:147`）；签名/级别/TTL/阶段校验在 `:198-226`；agent 审批降级在 `:253`；人类审批必须交互 TTY，否则 `HUMAN_CONFIRMATION_REQUIRED` `:264`。
3. **派发前门禁**：`assertDispatchAllowed`（`plan-store.mjs:315`）——签名缺失 `SIGNATURE_REQUIRED` `:325`、阶段不符 `STAGE_MISMATCH` `:330`；一次性消耗 `consumeApproval` `:283`，重复使用 `ALREADY_USED` `:297`。
4. **relay 前置能力协商**：`dispatchPlanToRelay`（`src/plugin/joint-dev/relay-dispatch.mjs:61`）；审批缺失 `APPROVAL_REQUIRED` `:70`；operator token 缺失/不符 `:126`；版本门 `:87-115`；签名/能力门 `:117-126`。
5. **审批保留（fail-closed）**：`reserveApproval` `:136-143`；首个 POST 之前的所有拒绝都不消耗审批（注释 `:131-135`）。
6. **逐步建任务**：`orderSteps` `:27`；任务体 `target_machines:[step.machine_id]`、`executor_machine_id:step.machine_id` `:148-160`；`POST {rabbitUrl}/v1/task` `:180`；落定后 `GET /v1/tasks/{id}` `:190`；失败回滚 `cancel` `:221`。
7. **relay 侧鉴权**：`authorizeTaskDispatch`（`server.mjs:2571`）；operator token 缺失/误用 device token → `OPERATOR_REQUIRED` `:2577-2595`。
8. **relay 侧目标集与租约**：目标去重 `state/tasks.mjs:340-342`；broadcast 目标集 `:345-355`；executor 选举 `:360-364`；executor 不在目标集拒绝 `:659`；assignee 收窄 `:712-719`；逐设备建租约、非 executor 标 `observing` `:721-734`。
9. **机器侧接单执行**：offer 阶段 `offer.mjs:51` → 执行 `execute.mjs:49` → 结果回传 `deliver.mjs:52` → 心跳 `heartbeat.mjs:107`；relay 收结果 `server.mjs:1902`，心跳 `:1896`。

### 2.3 PlanA / PlanB 分叉点、fail-closed 点、审批点

- **分叉点**：协议模式常量 `protocol.mjs:35-37`；`open` 时 `resolveCollabPolicy` 预览策略（`service.mjs:336`），`negotiateRoute` 选路（`service.mjs:352`）。PlanB 的合并计划需要**第二次独立审批**，阶段 `final` 进入签名体（`bin/w2m-joint.mjs:119-122`；`plan-store.mjs:29` 阶段定义）。
- **PlanB / 同步的 P2P 硬门**：`open` 对 PlanB 要求 `p2pState().ready && has_on_message`，否则 `JOINT_P2P_UNAVAILABLE`（`service.mjs:393-398`）；`invite` 只经 `bus.broadcast`（`service.mjs:429`）；非发起机心跳 `bus===null` → `JOINT_P2P_UNAVAILABLE`（`service.mjs:213-214`）；`requestProposalSync` 同样拒绝（`service.mjs:1471-1472`）；`report` 回传 `bus===null` → `JOINT_P2P_UNAVAILABLE`（`service.mjs:2412`）。
- **fail-closed 点**：relay 前置能力/签名/token 任一不满足即拒且不消耗审批（`relay-dispatch.mjs:117-143`）；任务 body 缺字段 `PLAN_STEP_INVALID` `:71-75`；assignee 未知设备 relay 侧拒绝（`state/tasks.mjs:712-713`）。
- **审批点**：joint-dev 计划审批（人/签名 agent，`plan-store.mjs:147-264`）；relay 派发 operator token（`server.mjs:2571-2595`）；Teams 门禁开关 `model_may_approve=false / model_may_dispatch=false`（`teams/service.mjs:450-460`）。

---

## 3. 维度二：核心技术 / 架构 / 代码结构 / 工作流 / 底层逻辑 / 权限 / 内存 / 网络

### 3.1 两平面策略在代码中的落地

- **策略定义**：control=`relay-tcp`、data=`webrtc-v1`，`maxAttempts=33`、下限 1（`teams/transport-policy.mjs:22-31`）；data 报文类型清单 `:43`。
- **任务级策略下发**：工具侧 `transportPolicy` 随任务发布，relay 据此抑制 SSE offer，executor 拒绝自称 `p2p_only` 的 relay offer（`tools/dispatch.mjs:1900-1903` 注释 + `:1906` payload）。
- **控制面端点**：`/v1/task`、`/v1/heartbeat`、`/v1/result`、`/v1/devices` 等（`server.mjs:1214`、`:1896`、`:1902`、`:1918`）。
- **数据面实现**：WebRTC 池 `pool.mjs`、信令 `signaling.mjs`、外部引擎节点 `provider-node.mjs`、发送策略 `send-policy.mjs`、TURN 池 `turn-pool.mjs`、传输路由 `transport-router.mjs`。
- **P2P 总线无兜底**：联合协议数据面 `p2p-bus.mjs` 文件头明确无 relay/HTTP fallback（`p2p-bus.mjs:1-9`）。

### 3.2 权限：Ed25519 审批链、`model_may_approve`、签名状态机、门禁拒绝码

**审批链（joint-dev）**

- 审批记录：审批人、级别（70–100，`plan-store.mjs:153-154`）、阶段（plan/final，`:29`）、TTL（60 s–10 min，`:21-22`）、签名体与签名（`:147-198`）。
- 拒绝码：`APPROVAL_REQUIRED` `:209`；`SIGNATURE_INVALID` `:216`；`APPROVAL_EXPIRED` `:226`；`HUMAN_CONFIRMATION_REQUIRED` `:264`；`ALREADY_USED` `:297`；`SIGNATURE_REQUIRED` `:325`；`STAGE_MISMATCH` `:330`。
- 一次性消耗：`consumeApproval` `:283`，首任务 POST 前不预留（`relay-dispatch.mjs:136-143`）。

**模型审批开关**

- Teams 服务：`model_may_approve:false`、`model_may_dispatch:false`（`teams/service.mjs:458` 附近，`:450-460`）。源码中 `model_may_approve` 仅出现在此处（全仓 grep 唯一命中）。
- 另一套"审批抬取限流"是 GPW 风格网关：`createApprovalGate`（`src/agent/approval-gate.mjs:68`），默认 30 次/分钟 `:49`，限流拒绝 `:96`；它防的是队列洪泛，与 joint-dev 的签名审批不是同一套。

**签名状态机（relay 设备/任务报告）**

- raw 状态：`unsigned` `state.mjs:1216`；`bad_signature` `:1229`、`:1235`、`:1246`；`unsupported_algorithm` `:1231`；`unbound`（信封带签名但配对时未登记公钥、无法绑定）`:1233`；`signed` `:1245-1246`；raw 落字段 `validation.signature_status` `:1273`；有效状态映射见 `report.mjs:120-126`。
- 投影降级：`projectSignatureStatus` 把 `unbound` 投影为外部面的 `unverifiable`、`verified:false`，raw 保留在 `signature_raw`（`report.mjs:120-126`）；聚合构建 machines 时逐记录投影（`report.mjs:157`、`:190`）；Step1 命中 `unverifiable` 即记入 `signature_unverifiable` 与 `violations`，不进 Step2 `ok` 桶（`report.mjs:249-258`）。
- **待复核点**：投影只发生在 `report.mjs` 聚合与 `tools/dispatch.mjs:2788` 两处；任何直读 `state.mjs:1273` raw 值的视图/工具不会自动降级，可能把 `unbound` 误显示为有效。Teams 花名册（`src/plugin/teams/`）不暴露签名字段（grep 无命中）。

**relay 派发鉴权**

- operator token 必需，device token 不可派发（`server.mjs:2571-2595`）；token 可来自配置/持久化恢复/启动生成（`server.mjs:798-829`）。

### 3.3 内存：有界 / 无界实现边界

| 路径 | 上限 | 锚点 |
|---|---|---|
| 本机记忆文件 | 8 MiB 轮转；尾保留 4 KiB；argv 项 64 条 | `src/agent/memory.mjs:53`、`:63`、`:72` |
| 舰队共享记忆 | `maxRecords=10_000`；超界 `MEMORY_FULL` | `src/relay/fleet-memory.mjs:23`、`:73-74` |
| 开放问答台账 | `maxRecords=2_000` | `src/plugin/ask-store.mjs:32`、`:159` |
| 出站消息队列 | 按字节有界（非条数），失败为值不毒化队列 | `src/chatops/outbound-queue.mjs:54`、`:113`、`:166` |
| WebRTC 单行 / stderr | 行 8 MiB；stderr 8 KiB 截断 | `src/agent/webrtc/provider.mjs:51`、`:54`、`:415` |
| WebRTC 协议帧 | 信令 64 KiB；消息 4 MiB；分片 16 KiB；重组条目 8 | `src/agent/webrtc/protocol.mjs:56`、`:59`、`:62`、`:65` |
| 联合 P2P 帧 | 1 MiB | `p2p-bus.mjs:14` |
| 联合协议载荷 | 提案 256 KiB / 24 段；报告 500 条；任务 64 KiB | `protocol.mjs:160-163` |
| 工具历史 / 阶段 / 等待 / 超时 / 报告 | 历史 200；阶段 16；等待 600 s；任务超时 3600 s；报告 2 MiB | `tools/dispatch.mjs:93`、`:102`、`:105`、`:108`、`:124` |
| relay 候选地址 | 单机 16 条 | `peers.mjs:35` |
| Teams 数据面工件 / 分片 | 64 MiB；192 KiB | `teams/data-plane.mjs:44`、`:47` |
| 联合审计日志 | 32 MiB 轮转，**仅保留一代 `.1`** | `fleet-joint/store.mjs:184-191` |
| ShowMe 结果输入 | 16 MiB | `tools/show-me.mjs:19` |

**未发现显式上限的路径（本次未深入审计，列入 §6）**：relay 内存态设备/任务表的总量上限、SSE 订阅缓冲、chatops 各通道历史、merge-worker 合并队列、decision-center 出队缓冲。

### 3.4 网络：WebRTC 池、信令、ICE/TURN、relay 路由、重试与退避

- **池**：起始建连尝试 3 次（`pool.mjs:100`），退避 500 ms 起步（`:103`）；失败后冷却 60 s（`:71`）；单 peer 尝试上限 5 次（`:262`）；peer 上限 `:259`；可重试起始失败 `:121`。
- **信令**：失败码含 `WEBRTC_SIGNAL_PEER_TIMEOUT`（`signaling.mjs:33`）、`WEBRTC_SIGNAL_SEND_FAILED`（`signaling.mjs:35`）；URL 构造 `:52`。
- **ICE / TURN**：发送策略三选 `p2p/turn/relay`（`send-policy.mjs:37`）；TURN 服务器存在性 `:50`；策略推导 `:95`；配置 `turnPolicy=balanced`（`cordis.patch.yml:273`），TURN 服务器清单 `:271` 注释。
- **引擎节点兼容性**：`WEBRTC_PROVIDER_NODE_INCOMPATIBLE`（`provider-node.mjs:28`）；探测超时 12 s `:31`；候选进程顺序 `:11-16`。
- **池自环拒绝**：`WEBRTC_POOL_SELF_PEER`（`pool.mjs:62` 清单）。
- **relay 路由表**：见 §4.1；心跳间隔 10 s、默认任务超时 300 s、RTT 窗口 5（`lifecycle/shared.mjs:36`、`:39`、`:42`）；生命周期退避序列 `[500,1000,2000,4000,8000,10000] ms`（`shared.mjs:33`）。
- **P2P V2（WebTorrent 线）**：`src/agent/webtorrent/` 与 `src/webtorrent/` 目录存在；本次未深入其握手与隧道实现（列入 §6）。

---

## 4. 维度三：服务 / 门禁 / 参数 / 逻辑链 / 调用链 / Agent 工作流 / RAG / 数据流

### 4.1 relay 服务清单与路由表（`src/relay/server.mjs`）

| 端点 | 方法 | 锚点 |
|---|---|---|
| `/healthz` | GET | `:1118` |
| `/v1/pair` | POST | `:1121` |
| `/metrics` | GET | `:1195` |
| `/v1/task` | POST（operator token） | `:1214`；鉴权 `:2571` |
| `/v1/fleet/admission/challenge` | GET | `:1239` |
| `/v1/fleet/admission/request` | POST | `:1244` |
| `/v1/runtime/reap` | POST | `:1258` |
| `/v1/projects`、项目成员 | POST | `:1279` |
| 房间写 | POST/PUT | `:1326` |
| reviews | GET / POST | `:1384`、`:1421` |
| `/v1/fleets` | GET | `:1449` |
| grants | GET / POST | `:1456`、`:1464` |
| queue | GET / POST / DELETE | `:1501`、`:1519`、`:1539` |
| artifacts / decisions / memory | GET / POST | `:1596`、`:1618`、`:1639` |
| notifications | GET / POST | `:1664`、`:1672` |
| 项目流 SSE | GET | `:1688` |
| `/v1/turn-credentials` | GET | `:1735` |
| 项目锁 | POST / DELETE | `:1769`、`:1790` |
| `/v1/projects` | GET | `:1808` |
| `/v1/fleet/members` | GET / PUT | `:1849`、`:1860` |
| `/v1/stream` | GET（SSE） | `:1893` |
| `/v1/heartbeat` | POST | `:1896` |
| `/v1/result` | POST | `:1902` |
| `/v1/devices` | GET | `:1918` |
| `/v1/tasks` | GET | `:1942` |
| `/v1/peer/announce` | POST；候选读取 GET | `:1972`、`:1988` |
| agent status / report / task | GET | `:2007`、`:2020`、`:2034` |
| 准入 pending / decide / 成员移除 / 移除投票 | GET / POST | `:2053`、`:2060`、`:2069`、`:2078` |
| `/v1/remote/request|ack|frame` | POST / GET | `:2096`、`:2135`、`:2186` |
| `/v1/fleet/messages` | POST / GET 流 / GET 列表 | `:2196`、`:2242`、`:2283` |
| `/v1/fleet/memory/...` | GET / POST | `:2395-2396` |

### 4.2 参数面：配置中心组数 / 字段数 / 可写数 / 关键默认值

- 组清单：`src/plugin/config-center-schema.mjs:28`；字段表 `:184`；汇总函数 `:190`；校验 `:209`；字符串上限 8192 `:216`；数组上限 200 `:236`。
- **实跑汇总（Node 导入 schema 计算，非估算）**：**8 组、91 字段、90 可写、1 只读**。唯一只读字段为 `w2m.fleetKey`（`config-center-schema.mjs:44`，`writable:false`）。
- 路由写入门禁：只读字段被写 → 拒绝（`config-center-route.mjs:106`）；路由注册 `:115`，方法 GET/POST `:126`。
- 关键默认值（`cordis.patch.yml`，与 schema 一致）：
  - WebRTC 模式 `mode: 'pool'` `:245`；`providerCommand: ''` `:266`；`turnPolicy: balanced` `:273`；`maxRttMs=350` `:276`；`connectTimeoutMs=30000` `:277`；`handshakeTimeoutMs=15000` `:278`；**`peerTimeoutMs=20000`** `:279`；`statsPollMs=2000` `:280`；`maxFragmentBytes=16384` `:281`。
  - Teams：`staleAfterMs=90000` `:361`；`dataMaxAttempts=33` `:363`。

### 4.3 端到端调用链（3 条）

**链 A：普通派发 `w2m_run`（broadcast/replicate/split/pipeline）**

1. 工具注册 `registerRun`（`tools/dispatch.mjs:1120`）。
2. operator token 必需，无 device token 兜底：`requireOperatorToken` `:816-822`，调用点 `:1871`。
3. 命令允许清单预检：`checkAllowedCommand` `:868`，调用点 `:1749`。
4. 构建 payload（含 `transport_policy`、锚点、requirements）：`:1906-1929`。
5. `POST /v1/task`：客户端 `:2184`（另一路径 `:3316`）；relay 鉴权 `server.mjs:2571`；目标集/租约 `state/tasks.mjs:340-364`、`:721-734`。
6. 机器侧 offer → execute → deliver → heartbeat（§2.1 生命周期四阶段）；relay 收结果 `server.mjs:1902`；聚合 `report.mjs`。

**链 B：联合协作（PlanA/PlanB round）**

CLI `bin/w2m-joint.mjs` → `buildPlan` / `approvePlan` / `assertDispatchAllowed` → `dispatchPlanToRelay`（§2.2 全链）→ relay 租约；服务内 `open` → `analyze` → `prepareExecution` → `propose` → `report` → `closeout`（`service.mjs:313`、`:470`、`:537`、`:1321`、`:2392`、`:2485`）；PlanB/同步帧只走 `p2p-bus.mjs`。

**链 C：ShowMe 选择与渲染**

1. 工具 `registerShowMe`（`tools/show-me.mjs:36` 附近，注册于 skills 装配 `tools/skills.mjs:36`）；结果输入上限 16 MiB（`tools/show-me.mjs:19`）。
2. 选择器 `looksLikeFleet`（`plugin/show-me.mjs:334`）：基线同时接受 `roster.members` 与顶层 `members`（`:337-341`）。
3. 行提取 `fleetRows`（`plugin/show-me.mjs:455`）；**基线只读 `roster.members`**（在途 diff 补顶层 `members` 读取，未提交）。
4. `makeSelection`（`plugin/show-me.mjs:1166`）：基线返回 `markdown` 正文 `:1192`，`render` 是模式串 `:1193-1200`；在途 diff 增补 `body` / `render_mode` 别名（`:1205-1213` 注释说明历史形状）。

### 4.4 Agent 工作流：六技能 `/teams` 六动作

- 动作清单：`registry.json:19`；注册表 `skill-registry.mjs:29-39`。
- 动作 → 技能文件映射：`assemble`/`dispatch`/`sync`/`review`/`reconcile`/`retro`（`skill-registry.mjs:31-38`）。
- 失败语义（源码可证）：
  - 技能未注册/缺失：注册表查不到即走默认失败分支（`skill-registry.mjs` 导出 `resolveTeamSkill` 等，`teams-plugin.mjs:32` 引用）。
  - V2 工具失败：本地纯函数返回 `{ok:false, code}` 状态 JSON（`teams-plugin.mjs:309` `statusJson(v2.verify(args))`）；服务内失败码前缀 `TEAMS_V2_CODE`（`v2-service.mjs:11` 引入）。
  - 评审分裁人数不足：**真机产物中出现 `insufficient_scorers` / `effective_scorers_per_candidate` 标签；全仓源码 grep 未找到同名常量或判定函数**。源码侧仅有 scorer 拓扑字段 `final_scorer_machine_ids` / `advisory_scorer_machine_ids`（`service.mjs:759-760`、`:1003-1004`、`:2026-2033`）。该判定标签归属【无代码证据，属推断】，需上层工具或测试夹具确认。

### 4.5 RAG / 数据流核实

- **结论：本仓库不存在向量数据库、embedding 模型、语义相似度召回、KNN 索引或任何检索式 RAG。** 全仓 grep `vector / embedding / embed / retrieval / cosine / knn / chroma / pinecone / lancedb / sqlite-vec` 无业务命中。
- **最接近"记忆/知识复用"的实现**：
  - 本机单行记忆：`src/agent/memory.mjs`（append + 8 MiB 轮转 + 最新优先行读取，`:53`、`:63`、`:72`）。
  - 舰队共享记忆：`src/relay/fleet-memory.mjs`（append-only 记录 + revision CAS，上限 10 000，`:23`、`:73-74`）。
  - 开放问答台账：`src/plugin/ask-store.mjs`（JSONL append + 原子 compact，上限 2 000，`:32`）。
  - 联合记忆：`fleet-joint/store.mjs:215-233`。
  - 议会记录 / 决策中心 / 问答块：`src/agent/` 与 `src/plugin/council-*`、`decision-center*`（本次未逐一定界，列入 §6）。
- 数据流形态：**文件（JSON/JSONL）+ relay HTTP/SSE + WebRTC 帧**；没有"先检索上下文再生成"的链路。

---

## 5. 红线合规审计（2026-12-04 按当前工作树重写）

> **判据基准（用户两条绝对红线原话）**：
> 1. 服务器端不能中继用户数据（文件、音频、视频、文本、资料等）；
> 2. 只能传输文字&数字&字符（指令&API&SDK 元数据）。
>
> **口径纠正（对上一版的更正）**：`command_argv` 属于"指令"，允许在任务派发控制面传输（否则无法派发任务）；`stdout`/`stderr`/文件内容/差异/聊天正文/资料正文属于"用户数据"，禁止中继与落盘。结果信封不再回显 argv 是**去冗余 / 减小攻击面**，不是"argv 被红线禁止"。把过严当成合规是错误结论，本节不沿用。
> 守卫常量来源：`src/util/redline-core.mjs`；`DATA_PLANES=['p2p','ssh','git']`（`:20`，relay 不在允许数据面）；`FORBIDDEN_DATA_KEYS`（`:36-40`）；`BODY_ALLOWED_KEYS`（`:26-33`，含 `command_argv` `:30`）；`MAX_CONTROL_BYTES=16 KiB`（`:17`）。
> 判定分：**已闭环 / 部分闭环 / 未闭环（违规残留）/ 未核实**。

### 5.1 红线口径：指令 vs 用户数据

| 类别 | 内容 | 代码锚点 |
|---|---|---|
| 允许（控制面元数据） | 任务指令 argv、命令哈希、cwd、退出码、状态、引用 sha256 / 字节计数、设备/任务/步骤标识等 | `command_argv` 在 `BODY_ALLOWED_KEYS` 白名单内 `redline-core.mjs:30`；`assertControlEnvelope` 禁键表不含 argv `redline-core.mjs:36-40` |
| 禁止（用户数据） | stdout/stderr 头尾与正文、文件/补丁/差异、未跟踪清单、工件正文、聊天正文、资料正文 | `FORBIDDEN_DATA_KEYS` `redline-core.mjs:36-40`；落盘剥离清单 `CONTENT_FIELDS` `p0-projection.mjs:10` |
| 实现侧一处偏严（注明，不当合规结论） | relay 结果守卫 `FORBIDDEN_RESULT_FIELDS` 仍把 `command_argv` 列入拒绝 | `redline-guard.mjs:43`。按字面红线 argv 是指令；该拒绝属偏严的纵深防御，**不构成"argv 违反红线"的结论** |

### 5.2 已闭环项（逐条读码核实）

| # | 闭环内容 | 代码锚点 |
|---|---|---|
| 1 | **六个入站入口已接平面/内容断言**：`POST /v1/task`（`guardTaskBody` + `assertControlEnvelope`）、`POST /v1/result`（`guardResultEnvelope`）、`PUT /v1/fleet/read/:session`、`POST /v1/remote/request`、`POST /v1/remote/ack`、`POST /v1/fleet/messages` | 任务 `server.mjs:1225`、`:1229`；结果 `server.mjs:1931`；已读标记 `server.mjs:1876`；remote/request `server.mjs:2204`；remote/ack `server.mjs:2244`；群聊 `server.mjs:2336`。守卫实现 `redline-guard.mjs:68-78`、`:80-91`；内容/体积断言 `redline-core.mjs:145-165`；平面断言 `guardDeclaredPlane` `redline-guard.mjs:57-66` → `assertPlane` `redline-core.mjs:171-195` |
| 2 | **`guardResultEnvelope` 默认 enforce 拒绝**；窗口需显式开启并留痕，无静默旁路 | 默认模式 `server.mjs:1930`；显式窗口 `W2M_DATA_PLANE_GUARD=window` `server.mjs:1928`、`:1932`；窗口写入留痕日志 `server.mjs:1936`；响应标注 `data_plane_guard:'window'` `server.mjs:1940`；守卫实现 `redline-guard.mjs:80-91` |
| 3a | **relay 落盘剥离 — offer journal**：argv / stages / reduce_argv 只留 count / bytes / sha256 | `offer-journal.mjs:33-45`；任务账本 `task.created` 只存 `command_argv_len` `state/tasks.mjs:831`；offer 入 journal 调用 `state/tasks.mjs:800-805` |
| 3b | **relay 落盘剥离 — 决策 / 记忆快照**：决策 `title/text` → 长度 + 摘要；记忆 `text` → 字节数 + 摘要；账本回放不再恢复命令正文，`offer_unavailable=true` | 决策 `state.mjs:413-421`；记忆 `state.mjs:422-429`；快照对象清单 `state.mjs:433-434`；回放 `offer_unavailable` `state.mjs:756-758` |
| 3c | **relay 落盘剥离 — 合并队列**：冲突 diff 片段 → sha256 + bytes | `merge-queue.mjs:117-120` |
| 3d | **聊天落盘默认 off**：未显式配置即不落盘；`exempt` 才整行（含密文）落盘 | 模式归一化默认 `'off'` `chat-store.mjs:99-102`；三模式 `:80`；非 exempt 走非持久化存储 `:277-278`；exempt 整行落盘 `:645-660` |
| 3e | **群聊入站过滤**：媒体/二进制字段拒绝；relay 不持有 E2E 密钥、不解读正文；SSE 推送不带正文 | 媒体字段拒绝 `fleet-messages.mjs:181-183`；不持密钥声明 `:200-202`；订阅事件不带 text `:116-132`；SSE 载荷 `server.mjs:2373-2401` |
| 3f | **结果 ledger 落盘前统一投影**：剥离 stdout/stderr 头尾、argv、`pipeline_hash_material`、未跟踪/差异统计；嵌套字段递归剥离；artifact ref 收敛为元数据 | `projectResultEnvelope` `p0-projection.mjs:88-154`；argv → `command_argv_sha256` `:95-100`；嵌套递归 `:132-152`；submitResult 落盘前投影 `state.mjs:1282-1286` |
| 4 | **执行端结果信封已剥离**：顶层只带 `command_hash`，不带 argv；输出以 `stdout_sha256/stdout_bytes/stdout_ref`、`stderr_sha256/stderr_bytes` 替身；memory 只报写入结果，不带本地文件路径 | argv 不回显 `deliver.mjs:1216-1225`；stdout 摘要/计数/引用 `:1238-1242`；stderr 摘要/计数 `:1243-1244`；归一化摘要 `:1248`；memory outcome-only `:1331-1334`；正文留在本机 sink `:1240-1241`、`:1299-1304` |
| 5 | **artifact ref 计数键改名**：嵌套 `bytes` 撞守卫禁键，写入侧改 `cipher_bytes`/`plain_bytes`；读侧兼容旧嵌套键 | 写入 `artifact-ref.mjs:66-67`；旧键兼容读取 `:91-92`；校验 `:88-90`；投影侧 `p0-projection.mjs:32-33`、`:58-64`、`:70-71` |
| 6 | **插件侧投影**：正文不再经 relay，投影记录返回 `RESULT_BODY_REQUIRES_DATA_PLANE` | `projectBodyAvailability` `dispatch.mjs:1074-1100`；常量 `:1093`；调用点 `:3013`、`:3083`；投影记录只留 `stdout_bytes/stdout_ref/stderr_ref` `:3006-3013` |
| 7 | **R2 平面断言已接线**：声明 `plane/endpoint` 的信封必须是 p2p/ssh/git，且端点不得指向 relay | `guardDeclaredPlane` `redline-guard.mjs:57-66`（`assertPlane` 调用 `:61`）；接入 `guardTaskBody` `:75`、`guardResultEnvelope` `:88`；插件侧 `dispatch.mjs:1165`；允许平面 `redline-core.mjs:20`；指向 relay 拒绝 `:184-190`。**边界**：仅当信封声明了 plane/endpoint 才校验，无声明则放行 `redline-guard.mjs:60` |
| 8 | **fleet-memory 已改为摘要-only**：禁止 `text/content/body` 明文键，记录只存 digest / source_bytes / label | 禁键表 `fleet-memory.mjs:44`；拒绝 `:67-69`；记录形态 `:91-97`；路由 `server.mjs:2451-2455`。上一版 P0-R2 称此处存自由文本，**已过时** |

**4 项范围注明（避免把未复核写成结论）**：
- `pipeline_hash_material` 嵌套携带分段 argv（`deliver.mjs:1183-1187`、`:1230`）；relay 落盘投影的嵌套递归会剥离该 argv（`p0-projection.mjs:144-146`）。出机 HTTP 链路是否仍携带该嵌套字段，本轮未在网络层复核（见 §5.7）。
- `warnings`、`refusal_reason`、`toolchain` 等短状态字段未列入 `CONTENT_FIELDS`，投影后仍随结果记录存在；本轮未逐一定性其是否构成用户数据。
- 决策 / 项目记忆的落盘快照已剥离（见 3b），但其 live 内存、HTTP 回读与集群同步口径见 §5.4。

### 5.3 仍未闭环项（如实记录，不按"本轮已完成"淡化）

| # | 未闭环内容 | 代码锚点 | 定性 |
|---|---|---|---|
| 1 | **评审自由文本仍跨 relay**：`comment`、`findings[].text` 落盘并随集群同步；属用户资料 | 入参 `project-reviews.mjs:180`、`:197`、`:198`；入记录 `:201`；快照 `:227-235`；恢复归一化 `:108-109`；事件 `:204`；HTTP 路由 `server.mjs:1439-1444`；集群同步归一化 `project-sync.mjs:429-434`；合并恢复 `:917-941` | **未闭环**：relay 内存、HTTP 链路与集群同步均流转该文本；该路由未接 `guardTaskBody`/`assertControlEnvelope` |
| 2 | **群聊正文 / E2E 密文仍在 relay 内存与 HTTP 链路中转**：默认 off 只解决"不落盘"，中继本身仍在 | 行记录存 `text` `fleet-messages.mjs:308`；会话表 `:82-83`；POST 入参 `text/enc` `server.mjs:2350-2362`；GET 列表 `:2410-2425`；enc v1/v2 仅载 iv/tag/aad `fleet-messages.mjs:211-226`（密文载于 `text`） | **未闭环（协议级）**：彻底合规需把聊天迁到 `p2p`/`ssh`/`git` 直连数据面；relay 不持密钥但仍转发密文与明文 |
| 3 | **通知 `subject` 自由文本**：契约接受任意 subject 字符串并随快照持久化；定性待定 | 入参 `project-notifications.mjs:145`；存行 `:173`；快照 `:227-230`；恢复 `:238-256`；同步归一化 `project-sync.mjs:498`。本轮所见 relay 调用路径 subject 取自固定文案表 `state.mjs:242-247`、`:308` | **定性待定**：是否存在外部写入或集群导入行携带自由文本 subject，本轮未追踪到边界 |
| 4 | **`COMPARABLE_FIELDS` 残留**：`diff_numstat`/`artifacts`/`tests`/`semantic_counts` 仍在可比字段表 | relay 侧 `state/shared.mjs:103-109`（`artifacts`/`diff_numstat`/`tests`/`semantic_counts` `:108`）；插件侧 `tools/dispatch.mjs:1014-1039`（`artifacts` `:1035`、`tests` `:1036`、`semantic_counts` `:1037`，无 `diff_numstat`） | **待协议确认**：是否收紧、哪些字段允许参与一致性判定，需协议层拍板 |
| 5 | **遗留分片路径仍携带正文**：分片 `{bytes, body:base64}` 同时带密文正文 | `message-shards.mjs:72-75`（`body: body.toString('base64')` `:74`） | **遗留复制路径**：src 内无生产调用方（grep 仅模块自引用与 `test/message-shards.test.mjs:8`），不在受守卫入口清单内；日后接线须先过同一套断言 |
| 6 | **项目 artifact 记录裸 `bytes` 计数**：走 operator 注册端点，不在守卫清单内 | `state/tasks.mjs:1021-1028`（裸 `bytes` `:1026`）；事件载荷带 `bytes` `:1028`；路由 `server.mjs:1610-1615`，operator 门禁 `:1611-1612`，未接 `guardTaskBody`/`assertControlEnvelope` | **待接线**：日后接守卫需同 `artifact-ref` 改名法处理计数键（避免裸 `bytes` 撞禁键表） |

### 5.4 边界观察（非直接违规，记录口径）

- **决策 / 项目记忆：存储轴已闭环，内存/链路/同步轴未闭环**。落盘快照已把 `title/text`、记忆 `text` 剥离为长度 + 摘要（`state.mjs:413-429`）；但 live 内存与 HTTP 回读仍带原文：写入 `server.mjs:1650`（decisions）、`:1654`（memory），GET 回读 `:1643-1644`；集群同步归一化仍保留 `title/text`（`project-sync.mjs:305-310`）与记忆 `text`（`:319-324`）。
- **远控画面中继默认关闭**：broker `allowRemoteFrame` 默认 `false`，disabled 门面拒绝一切存取（`remote-media.mjs:65`、`:73`）；显式开启后纯内存、每会话最新一帧、15 s TTL、100 KiB 上限（`:27-30`、`:106-107`）；路由 `server.mjs:2286-2312`。开启态下画面密文仍属数据面过境。
- **设备对称令牌由 relay 持有**：`device_token` 存于设备表 `members.mjs:285`（`:361`）；`public_key` 为公钥 `:284`；公开设备视图不泄漏令牌 `:650`；`fleet_key` 不入持久化，只存派生 `fleet_id`/`fleet_source` `:670`、`:674-675`。属服务端凭据台账项，与"用户数据"分开计数。

### 5.5 密钥与身份可验性（本轮复核范围有限，未逐行重验的沿用上一轮口径）

- **本轮已复核**：`device_token` 由 relay 颁发并持有 `members.mjs:285`；`fleet_id` 为派生截断哈希 `:670`、`:674`；relay 不落原始 `fleet_key`。
- **沿用上一轮、本轮未逐行复核**：Ed25519 设备私钥本机生成、未发现上送 relay（原锚点 `chatops/auth.mjs`、`agent/identity.mjs`）；joint-dev 审批链路上送 `approval_sha256` 摘要。该项未做网络抓包复核，见 §7 #10。
- **`unbound` 成因（沿用 §3.2 口径）**：设备信封带签名但 relay 未登记该机器公钥 → 无法绑定身份 → raw `unbound`；聚合层投影为外部面 `unverifiable`。默认对称令牌、非对称验证未进启动路径的判断来自上一轮审计，本轮未重跑身份链路。

### 5.6 IPv6 模块诚实评估（本轮新增）

本轮新增 `src/agent/webrtc/ipv6-capability.mjs`、`src/agent/webrtc/ipv6-authority.mjs`，改动 `path-class.mjs`、`path.mjs`、`src/plugin/p2p-webrtc/pool-runtime.mjs`、`src/plugin/p2p-webrtc-plugin.mjs`。

**已解决**

- **本地 v6 地址分类**：global / ULA / link-local / loopback / ipv4-mapped / tunneled / documentation / benchmark / unknown 区分。分类 `ipv6-capability.mjs:117-161`；裁决 `:209-220`；网卡列表接入 `:188-229`。
- **authority 方括号拼装与解析**：`formatHost`/`formatAuthority`/`formatOrigin` `ipv6-authority.mjs:42-68`；`parseAuthority` `:105-132`；从 URL 读取 `:140-156`；zone 后缀保留 `:20-25`。
- **`path-class` 用 `net.isIP` 取代松散正则**：`path-class.mjs:102-108`；非 IP 名（含 mDNS `.local`）归 `UNKNOWN`，不再被误判为 v6 地址（注释 `:93-96`，分支 `:108`）。
- **诊断面 `status().ipv6` 可见，且不回带原始地址列表**：`pool-runtime.mjs` `#ipv6Status` `:533-555`，输出仅 `verdict/has_global/clean_global/kinds/advice/source` `:542-554`；状态面挂载 `:586`；插件 pool 状态透出 `:783`；结果只留本进程诊断，不进 invite 信封、不过 relay（注释 `:528-531`）。

**未解决 / 边界**

- **入站可达性无法从本地地址列表判定**：模块不开外连、不 DNS 解析、不探活（`ipv6-capability.mjs:6-9`）；存在 global 地址不等于入站可达（`:11-14`、`:246`）。
- **CPE IPv6 防火墙与运营商过滤仍可能阻断入站**：`:11-13`、`:246`。
- **四机真机 v6 直连未验证**：仓内无真机 v6 配对证据；本轮未跑真机（见 §7 #7）。
- **mDNS 仍 IPv4-only**：`src/agent/mdns.mjs:40` 注释明确 IPv4 only，`MDNS_GROUP=224.0.0.251` `:75`；src 内未补 `ff02::fb` 组播地址。
- **link-local 的 zone 不可跨机复用**：zone 切分 `ipv6-capability.mjs:56-61`；链路本地裁决建议 `:269-275`。
- **single 模式状态面未挂 `ipv6` 块**：`p2p-webrtc-plugin.mjs:1125-1137`；`#singlePoolStatus` `:789-799`。

**明确否掉的表述**

- "两端有 global v6 就 100% 直连"**不成立**：NAT 消失 ≠ 防火墙放行；模块文案刻意避免 `100%`/`guaranteed` 类绝对表述（`ipv6-capability.mjs:13-14`）。
- 与信令侧 `WEBRTC_SIGNAL_PEER_TIMEOUT` **不是同一个问题**：后者是"被动侧未进房间"的会合问题（`signaling.mjs:34`、`:481`；由邀请注册表机制修复 `state/peer-invites.mjs:6-10`），与 IPv6 入站可达性无关，本节不混写。

### 5.7 结论：当前 3.9.3 树服务端还会中继 / 存储哪些用户数据

以用户两条红线为标准，按可核查口径回答：

- **结果输出正文**：不落 relay 磁盘（落盘前投影 `state.mjs:1282-1286` / `p0-projection.mjs:88-154`）；结果信封出机时不带 stdout/stderr 头尾、文件清单、差异统计（`deliver.mjs:1238-1248`）。未在 relay 存储面发现执行输出正文。
- **仍在 relay 中继 / 存储的用户数据**（对应 §5.3、§5.4）：
  1. 评审 `comment` 与 `findings[].text`：内存、HTTP 链路、集群同步均在流转（§5.3-1）；
  2. 群聊正文与 E2E 密文：内存 + HTTP 中转，默认不落盘（§5.3-2）；
  3. 通知 `subject`：契约可带自由文本并持久化，当前调用路径为固定文案，定性待定（§5.3-3）；
  4. 决策 / 项目记忆 `title/text`：live 内存、HTTP 回读、集群同步仍带原文；落盘快照已剥离（§5.4）；
  5. 遗留分片 `message-shards`：仍带 base64 密文正文，当前无生产调用方（§5.3-5）；
  6. 远控画面密文：默认关闭；开启后在 relay 内存过境（§5.4）。
- **尚未闭环的协议级改造**：群聊、评审、资料类正文需迁到 `p2p`/`ssh`/`git` 直连数据面，relay 只保留指令、哈希、计数与标识类元数据。

---

## 6. 缺陷清单（仅列有代码证据者）

> 真机观测结论（0/4 P2P、280 租约、19 花名册 3 在线等）来自 `docs/REAL-MACHINE-JOINT-FLEET-TEST-2026-12-04.md` 与 `E:\DSH\DS\_work\joint-2026-12-04\REPORT.md`，作为触发背景引用；每条缺陷的代码根因锚点见下。

### P0

**P0-1　PlanB 与跨机同步强依赖 WebRTC P2P；基线 HEAD 无 relay 兜底**
- 证据（读取时刻行号）：PlanB 要求 `p2pState().ready && has_on_message`，否则 `JOINT_P2P_UNAVAILABLE`（`service.mjs:393-398`）；非发起机心跳 `bus===null` → `JOINT_P2P_UNAVAILABLE`（`:213-214`）；`requestProposalSync` 同步拒绝（`:1471-1472`）；`report` 回传时 `bus===null` 降级 `JOINT_P2P_UNAVAILABLE`（`:2412`）；`p2p-bus.mjs:1-9`（文件头声明无 HTTP fallback）。
- 触发条件：数据面 degraded / `ready_peers=0`，任一轮次以 PlanB 发起、或非发起机尝试心跳/同步/上报。
- 影响面：联合协作（提案同步、修订、跨机状态一致）整体不可用；控制面能派发但协作帧无法回传。
- 备注：与真机观测"webrtc-v1 degraded, ready_peers=0"相互印证；degraded 本身的引擎兼容性根因见 P0-2。

**P0-2　外部 WebRTC 引擎候选集基线不含通用 DSH 安装根，写死别机绝对路径即远端 ENOENT**
- 证据：候选进程顺序见文件头 `provider-node.mjs:11-16`；不兼容拒绝码 `:28`；探测超时 12 s `:31`；foreign 绝对路径识别 `:63-65`、`:89-91`；Doubao runtime 候选 `:128`；`providerCommand` 默认为空串（`cordis.patch.yml:266`），schema 标注为危险可写字段（`config-center-schema.mjs:84`）。
- 触发条件：profile 把 `providerCommand` 写成另一台机器的绝对路径；或候选集未覆盖本机 DSH runtime 实际位置。
- 影响面：引擎进程拉不起来 → 候选探测全部 `PROVIDER_NODE_INCOMPATIBLE` → 池无可用 peer。
- 备注：【在途未提交】`provider-node.mjs` 的工作树 diff 新增了 DSH 安装根候选；基线 HEAD 不含该逻辑。真机"0/4"的具体机器级根因属外部文档结论，本审计未在本机复现引擎进程。

**P0-R1　结果输出片段已剥离、结果守卫默认 enforce；残余差距在评审文本与聊天正文/密文的链路中转（2026-12-04 复核）**
- 证据：结果信封顶层只带 `command_hash`、不回显 argv（`deliver.mjs:1216-1225`）；输出以 `stdout_sha256/stdout_bytes/stdout_ref`、`stderr_sha256/stderr_bytes` 替身（`:1238-1248`）；结果守卫默认 `enforce`，窗口需 `W2M_DATA_PLANE_GUARD=window` 显式开启并留痕（`server.mjs:1930-1940`；守卫 `redline-guard.mjs:80-91`）。
- 残余：评审 `comment`/`findings[].text` 与群聊正文/E2E 密文仍在 relay 内存与 HTTP 链路中转（§5.3-1、§5.3-2）；这是当前结果面之外仍未闭环的红线差距。
- 口径纠正：`command_argv` 属指令、允许在派发控制面传输；结果信封不回显 argv 是去冗余/减小攻击面，不是"argv 被红线禁止"（§5.1）。
- 备注：relay 落盘前由 `p0-projection.mjs:88-154` 投影剥离；存储面不保留白名单内容。

**P0-R2　部分闭环：共享文本通道仍有残留；relay 持有对称设备令牌**
- 已闭环：fleet-memory 改为摘要-only（`fleet-memory.mjs:44`、`:67-69`、`:91-97`）；结果 ledger 落盘投影（`p0-projection.mjs:88-154`）；聊天落盘默认 off（`chat-store.mjs:99-102`）。
- 残留：决策/项目记忆 `title/text` 在 live 内存、HTTP 回读与集群同步仍带原文（`server.mjs:1643-1644`、`:1650`、`:1654`；`project-sync.mjs:305-310`、`:319-324`）；聊天正文/密文中继未迁出 relay（§5.3-2）；评审文本未闭环（§5.3-1）；设备表 `device_token` 由 relay 持有（`members.mjs:285`）。
- 建议方向：明确哪些共享对象允许落 relay；自由文本是否强制 E2E 加密或迁出 relay；`device_token` 改为短时或派生凭据。

### P1

**P1-1　broadcast 仅指定 executor 时，relay 把全部在线设备建为观察者租约；基线工具层无目标机守卫**
- 证据：目标集解析——无显式 `target_machines` 时 broadcast 取全部在线设备（`state/tasks.mjs:345-355`）；executor 选举 `:360-364`；非 executor 逐设备建 `observing` 租约（`:721-734`）。基线工具侧：`tools/dispatch.mjs` 中 broadcast 目标/executor 校验在 `:1663-1671` 附近。
- 触发条件：broadcast 任务只带 `executor_machine_id`、不带 `target_machines`；relay 上在线设备越多，观察者租约越多。
- 影响面：租约表膨胀、无效观察者回调与 SSE 扩散；与真机"280 租约、观察者含 tencent/vultr/zzprobe"现象方向一致（外部文档数字）。
- 备注：【在途未提交】`tools/dispatch.mjs:1692-1703` 新增 `W2M_BROADCAST_TARGET_REQUIRED` 工具侧拒绝；**relay 侧目标集放大逻辑本身未改**，绕过工具直连 relay 仍可复现。

**P1-2　租约过期（expired）缺少机器侧可诊断的原因码**
- 证据：【部分推断】本次在源码中未定位到 expired 租约填充 `refusal_reason` / 原因码的路径；真机报告显示过期租约 `refusal_reason:null`（外部文档）。租约状态机位于 `state/tasks.mjs:721-734` 与 `state.mjs:739` 附近。
- 触发条件：executor 未在超时窗内接单/回传，租约转 expired。
- 影响面：排障只能看到"过期"，无法区分无人在线、P2P 失败、命令被拒、进程崩溃。
- 备注：缺陷定级依赖真机观测；代码侧原因码缺口需第二轮沿超时回收路径复核后确认。

**P1-R3　R2 平面断言已接入两个守卫；边界：仅在信封声明 plane/endpoint 时校验（2026-12-04 复核）**
- 证据：`assertPlane` 定义 `redline-core.mjs:171-195`；`guardDeclaredPlane` 调用 `assertPlane`（`redline-guard.mjs:57-66`，`:61`），接入 `guardTaskBody` `:75` 与 `guardResultEnvelope` `:88`；插件侧 `dispatch.mjs:1165`；允许平面 `p2p/ssh/git` `redline-core.mjs:20`，端点指向 relay 拒绝 `:184-190`。
- 残余边界：信封未声明 `plane/endpoint` 时不做平面校验（`redline-guard.mjs:60`）；plaintext 聊天/评审通道不走平面声明校验。建议方向：补无声明信封的默认平面约束，orphan/reachability 门继续跟进。

**P1-R4　非对称签名验证未进启动路径，默认对称令牌；未登记公钥的机器签名只能落 `unbound`**
- 证据：admission 注释"fallback, nothing on any startup path yet"（`admission.mjs:14`）；挑战校验 `join-challenge.mjs:87`；默认 `device_token` 对称凭据 `members.mjs:285`；公钥可选且配对不校验 `members.mjs:279-284`；`unbound` 置位 `state.mjs:1233`。
- 触发条件：机器未在配对时登记/同步公钥，但其结果信封带签名。
- 影响面：relay 侧无法绑定签名身份；身份可验性依赖对称共享令牌。建议方向：配对强制登记公钥、非对称校验进入默认路径。

### P2

**P2-1　ShowMe 选择器接受顶层 `members`，基线渲染只读 `roster.members`；返回体 `render` 为模式串，易被当成正文写出空文件**
- 证据：`looksLikeFleet` 接受顶层 `members`（`plugin/show-me.mjs:337-341`）；`fleetRows` 基线只读 `roster.members`（`:455`）；`makeSelection` 基线正文在 `markdown`（`:1192`），`render` 是 `text/mermaid/html/markdown` 模式串（`:1193-1200`）。
- 触发条件：输入为顶层 `members` 的舰队快照；或渲染调用方误读 `render` 字段作为文档正文。
- 影响面：成员行丢失 / 导出空文件。
- 备注：【在途未提交】工作树 diff 同时补了顶层 `members` 读取与 `body`/`render_mode` 别名；基线 HEAD 均不含。

**P2-2　CLI 计划状态与服务内 round 状态两套存储互不可见**
- 证据：joint-dev 计划存本机 plans 目录（`plan-store.mjs:52`）；联合轮次存另一份 rounds 目录（`fleet-joint/store.mjs:39`）；两模块无交叉读取（本次 grep 未发现互相 import）。
- 触发条件：经 CLI 审批派发的计划，在 Teams/联合服务侧花名册或轮次视图中查询。
- 影响面：同一计划在两套视图里状态不一致，排障需要分别翻两个目录。
- 备注：架构上属"工具面状态 vs 服务内状态"分离；是否算缺陷取决于产品预期，列 P2 供复核。

**P2-3　联合审计日志单代轮转，旧代直接删除**
- 证据：`fleet-joint/store.mjs:184-191`：超 32 MiB 改名 `.1`，已存在的 `.1` 先 `unlinkSync`。
- 触发条件：长时间运行、审计日志多次越过 32 MiB。
- 影响面：历史审计只留最近一代，更长周期的追溯链断裂。

**P2-4　签名投影只在聚合层两处生效，直读 raw 状态的视图存在误判口径风险**
- 证据：投影函数 `projectSignatureStatus`（`report.mjs:120-126`）；调用点仅 `report.mjs:157`、`:190` 与 `tools/dispatch.mjs:2788`；raw 状态仍落库 `state.mjs:1273`。
- 触发条件：某视图/工具绕过聚合直接读 `signature_status` raw 值并据此判有效。
- 影响面：`unbound` 在该视图下可能被显示为有效参与者；relay 主聚合链路本身已正确降级。
- 备注：真机"3/4 `unbound` 却计入 ok"的观测口径需先确认来自哪个视图；代码层未在主聚合链路复现该缺陷。

---

## 7. 未覆盖 / 未验证

1. **未跑测试套件**：本次为只读静态审计，未执行 `test/fleet-joint-*.test.mjs`、`test/p2p-*.test.mjs`、`test/relay.test.mjs` 等；契约结论以源码为准，未用测试反推补充。
2. **未深入模块**：`src/agent/webtorrent/`、`src/webtorrent/`（P2P V2 / WebTorrent 线）；`src/relay/merge-worker*`、`decision-center*`、`queue-journal*`；`src/plugin/council-*`、`auto-update`、`exec-capability-route`、`dataplane-sink-route`；`src/chatops/` 各通道历史与缓冲。
3. **内存总量上限未核实**：relay 内存态设备/任务/租约表、SSE 订阅缓冲、队列缓冲的全局条数/字节上限，本次未逐一定界（§3.3 末节）。
4. **Teams 1 MB 数据面说法未在代码中证实**：背景提到"Teams 1 MB 数据面"，但代码常量为工件 64 MiB / 分片 192 KiB（`teams/data-plane.mjs:44`、`:47`）；1 MB 阈值来源未定位。
5. **Teams V2 五支柱端到端未实测**：orchestrate/verify/cost/frameworks/skills 的本机纯函数逻辑只读了装配与签名，未跑真实计划流转。
6. **PlanB 全流程子动作**：propose / close / score / tally / refine / interview 的完整状态迁移只锚定了服务方法位置，未逐分支复核失败语义。
7. **真机结果未复现**：0/4 P2P、280 租约、19 花名册 3 在线、3 台 `unbound`、macmini 3.8.9 版本缺口等均来自两份外部文档；本报告未在真机上重放。**IPv6 四机真机 v6 直连同样未验证**：仓内无真机 v6 配对证据，本地地址分类与 authority 拼装不等同于入站可达性（§5.6）。
8. **依赖与供应链**：`package.json` 依赖版本、引擎要求（Node ≥20.19.0，`package.json:72`）未做漏洞或许可证审计。
9. **落盘字段全量比对未做**：未逐文件展开 relay 持久化目录（`devices.json`、项目对象快照、ledger、聊天/记忆记录）做字段级清点；自由文本通道以路由写入点与投影代码为准。
10. **未做线上抓包/凭据流向实测**："私钥未出机"结论来自源码检索，未在网络层验证；fleet_key 与 device_token 的实际线上形态未抓包复核。
11. **部署目标机与容量方案不在本次审计范围**：本报告不含任何目标主机 IP、机型规格、带宽/磁盘/内存定量结论；仓内 `git grep` 未检索到某外部目标 IP 的来源。心跳默认间隔实测为 10 s（`src/relay/state/shared.mjs:124`），其他草案引用的 60 s 口径未核实，未采信。

---

## 8. 推断 / 无证据条目清单

| # | 条目 | 性质 |
|---|---|---|
| 1 | 评审 `insufficient_scorers` / `effective_scorers_per_candidate` 判定标签与 required:2 阈值 | 源码未找到同名常量/函数；【无代码证据，属推断】，疑在上层工具或测试夹具 |
| 2 | expired 租约无原因码（P1-2） | 代码路径未定位完成；【部分推断】，依据真机 `refusal_reason:null` |
| 3 | "P2P 0/4 不可用"的机器级根因（具体哪台机器、哪个进程） | 外部文档结论；代码只证明候选集/路径结构，未本机复现 |
| 4 | 280 租约、19 花名册 3 在线、3 台 unbound 等数字 | 外部真机产物，非代码证据；主聚合链路已把 unbound 降级（report.mjs:120-126、:249-258） |
| 5 | Teams 数据面"1 MB"阈值 | 代码未证实；【无代码证据】 |
| 6 | P2-2 两套状态存储是否应合并 | 架构观察，是否为缺陷待产品决策 |
| 7 | Ed25519 私钥"未出机" | 基于源码未发现上送路径；未做全量网络抓包证明，属【代码检索层面合规】 |
| 8 | 共享文本通道（评审评论/发现、群聊正文、决策/记忆 live 文本、通知 subject）是否属产品预期内允许落 relay 的协作上下文 | 代码事实已锚定（§5.3、§5.4）；按用户两条红线口径均属待迁出 relay 的用户数据，【待协议确认收紧范围】 |
| 9 | 结果记录客户端投影 | 已落地：插件侧 `projectBodyAvailability` 返回 `RESULT_BODY_REQUIRES_DATA_PLANE`，投影记录只留哈希/计数/引用（`dispatch.mjs:1074-1100`、`:3013`、`:3083`）；出机网络层是否仍带 `pipeline_hash_material` 嵌套 argv 未抓包复核（§5.2 范围注明） |
| 10 | "服务器能否承载全量同步 / 内存余量是否充足"等容量判断 | 依赖未核实的目标机规格与带宽；本报告不下定量结论，相关条件句仅作待核实提案 |
