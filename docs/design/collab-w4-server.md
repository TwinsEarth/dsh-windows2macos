# W4 协作服务端 `w2m-collab` 实现规格（可照写代码）

> 基线：仓库 `E:\DB\W2M`，分支 `release/v3.9.2`，HEAD `a8f8138091034538ee4146e1078b2baed2caa220`（任务书记为 `a8f8138`）。
> 读取时间 2026-12-04。工作树另有 3.9.3 Agent 的未提交改动（`git status --short` 实测 84 条），本规格只读引用，不改动其文件。
> 骨架逐节对应 `docs/design/collab-spec-template.md`，节号/节名/表头不改。
> 口径：本包只产出本 Markdown；不实现代码、不改现存文件、不新建代码文件。

---

## 1. 目标与不变量

### 一句话目标

落地后，舰队公共协作面从"不存在"变成"存在"：在目标机上新增独立进程入口 `bin/w2m-collab.mjs`，只挂协作域（锁、房间、引用、评审、队列、计划与审批单次消费、对账、证据、技能元数据、服务契约），与三台既有 relay 在进程、路由表、持久化目录、身份凭据四个维度完全隔离。

### 不变量清单（本包绝不能破坏的既有行为）

| # | 不变量 | 守护方式 / 既有证据 |
| --- | --- | --- |
| I1 | 既有 relay `src/relay/server.mjs` 的路由表一个字都不改；collab 不复用其路由表，也不 import 其 HTTP 装配 | 阶段 B 全部为新增文件；§2.1 给出 relay 全量路径在 collab 上逐个 404 的断言 |
| I2 | 服务端秘密数量为 0：磁盘与内存只存公钥、`fleet_id`、元数据；不持私钥、不持 bearer/device token、不持对称 fleetKey | 红线一（任务交叉约束）；§4 字段级清点；§5 负向断言"磁盘搜不到 `BEGIN PRIVATE KEY` / token 字段" |
| I3 | 绝对不中转用户数据：代码、patch、产物、日志、聊天正文一律不经本服务；落盘字段只允许 sha256/指纹/限长摘要 | 红线二；§4 禁字段表对齐 `src/util/redline-core.mjs:32-36`；§5 断言"锁/队列/评审文件内搜不到 `diff --git`/`stdout`/`blob` 正文键" |
| I4 | 不进 relay 集群：不读 `--cluster-peers`、不写任何 `rabbitUrl`、不挂 cluster HMAC 同步路由、不跑 `w2m-localside` | §9 明确本包不引用 `cluster-sync.mjs`；§5 断言启动日志/配置中无 peer 与 rabbitUrl |
| I5 | 单点 + 快照，不做异地副本；服务不可达时客户端禁止乐观加锁，只进本地 outbox 幂等重放 | D2；§4 恢复判据；§7 降级行为 |
| I6 | 对外只 443；8800 与 8787/8790 只绑回环；不部署 coturn/TURN | §2 端口表；§5 断言 `/metrics` 从非回环不可达、服务不监听 0.0.0.0 |
| I7 | 版本化 API + 客户端版本门禁 + `/healthz` + `/metrics`（仅回环）+ `/status` + 按机限流 + 审计日志 + 维护窗口，全部到位 | D4；§3 符号、§6 测试表覆盖 |

### 明确不做（边界外）

- 不做配对/准入/roster/presence/任务派发/租约/结果回收/SSE 全局信令/STUN/TURN（relay 已有，FLEET-SERVER-PLAN.md:31）。
- 不做合并执行（`git apply` + 跑测试）；不持有仓库镜像、patch 目录、测试命令（FLEET-SERVER-PLAN.md:19-20, 66）。
- 不做代码索引/RAG/聊天记录/共享记忆正文/产物/截图/日志/stdout 落库（FLEET-SERVER-PLAN.md:67-69）。
- 不改 `src/relay/server.mjs`、`src/relay/state.mjs`、`src/relay/report.mjs`（3.9.3 占用，COLLAB-DEV-PLAN.md:31,116）。
- 不做异地副本、不做多舰队接入启用（D5 待决，只留 `fleet_id` 字段不启用）。
- 不做静默自动换人：`escalated` 不自动改派给在线成员；`submitter` 不可用且未配置 `fixed_executor` 时按 `NO_EXECUTOR` 拒绝入队（D6/D7 已决，§3.11）。
- 不执行发布动作（npm publish / git tag / Release / 市场索引）。

---

## 2. 现状证据

| # | 位置 | 现状 | 与目标的差距 |
| --- | --- | --- | --- |
| E1 | `src/relay/server.mjs:1122-2424` | relay 单文件内联了全部控制面路由分发：public 端点 → operator/device 门禁 → 签名校验 → 各域分支；路由与鉴权、状态、持久化耦合在同一类内 | collab 需要一份独立装配：自己的 handler 映射、自己的认证中间件、自己的持久化注入；不能 import `server.mjs`，也不能把其分支复制过来 |
| E2 | `src/relay/project-locks.mjs:32-279` | 纯域模块 `createProjectLocks({now, defaultLeaseMs, limits, onEvent, idPrefix})`，方法 `acquire/renew/release/forceRelease/list/conflicts/expiresAt/sweep/snapshot/restore/size`；错误码 `LOCK_HELD/LOCK_LIMIT/LOCK_NOT_FOUND/LOCK_EXPIRED/LOCK_NOT_OWNER/LOCK_FORCE_DENIED`（:138-202）；租约默认 30 min（:18），每项目 20 把、每持有者 10 把（:19） | 域语义可直接复用；但锁状态当前由 relay 内存 + relay 快照承载，collab 需要自己注入实例并落自己的持久化目录 |
| E3 | `src/relay/project-refs.mjs:25-273` | 纯域模块 `createProjectRefs({now, onEvent, idPrefix})`；`advance`（CAS，`REF_BASE_MISMATCH/REF_UNINITIALIZED/REF_NO_CHANGE`）、`enqueue/claim/release/complete/listQueue/reapExpiredClaims/snapshot/restore/size`；队列项只含 `patch_sha256/base_commit/head_commit` 等元数据，无 patch 字节（:122-134, 185-189） | 引用与队列台账语义可复用；W4 不接 `merge-queue.mjs` 的 git 执行路径（见 E7） |
| E4 | `src/relay/project-reviews.mjs:31-260` | 纯域模块 `createProjectReviews({now, onEvent, idPrefix})`；`create/decide/get/list/approvedFor/snapshot/restore/sweep/counts`；状态枚举 `pending/approved/changes_requested/expired`（:16），决策枚举 `approve/changes_requested/comment`（:17）；错误码 `REVIEW_SELF_NOT_ALLOWED/REVIEW_PERMISSION/REVIEW_NOT_FOUND/REVIEW_EXPIRED/REVIEW_ALREADY_DECIDED/INVALID_DECISION`（:150-190） | 评审裁决语义可复用；collab 路由需要自己做成员角色门禁后再调域方法 |
| E5 | `src/relay/project-room.mjs:43-379` | 纯域模块 `createProjectRoom({now, onEvent})`；角色 `observer/worker/maintainer/owner`（:11），动作→最低角色矩阵 `PROJECT_ACTIONS`（:16-26）；方法 `createProject/addMember/removeMember/setRole/updateSettings/memberOf/mayAct/snapshot/events/listProjects/appendEvent/allEvents/importEvent/importProject/replaceMembers/toSnapshot/restore/size` | 房间成员/权限矩阵可复用；事件负载在 collab 侧须再过红线（summary ≤256 B、禁数据字段，对齐 X3） |
| E6 | `src/relay/project-notifications.mjs:38-278` | 纯域模块 `createProjectNotifications({now, onEvent, limits, idPrefix})`；`notify/list/unread/markRead/readWatermark/snapshot/restore/snapshotReadMarks/restoreReadMarks/size`；项目通知上限常量 `MAX_NOTIFICATIONS_PER_PROJECT=500`（`project-sync.mjs:29`） | 通知水印/去重语义可复用；collab 只暴露只读 + 标记已读，不做广播扇出 |
| E7 | `src/relay/merge-queue.mjs:44-120` | `createMergeQueue` 内部项携带 `patch` 全文（:61），`apply()` 直接 `mkdtempSync` + `git worktree add` + `git apply`（:101-107），冲突时截取 64 KiB diff 进 `conflictArtifact`（:117） | **禁止复用此模块的执行面**：它在服务端落 patch 字节并调用 git，违反红线二与 X1/X2。W4 队列只复用 `project-refs.mjs` 的台账与槽租约语义；执行侧属 W5 `w2m-merge-agent` |
| E8 | `src/relay/merge-plan.mjs:39-270` | 纯函数：`mergePlanSha256`（稳定 JSON 的 sha256）、`buildMergePlan`、`verifyMergePlan`、`mergePlanPatchSeries`；计划只存元数据与 ArtifactRef，patch 字节留在本地 sink（文件头 :10-12） | 审批/计划摘要校验可复用；collab 不落计划正文 |
| E9 | `src/plugin/teams/skill-registry.mjs:227-330` | `loadTeamsSkillRegistry` 读本地 registry.json 并校验；`routeTeamSkill/routeResultSkill/publicTeamsSkill/findTeamsSkill`；注册表条目投影只出元数据 + `body_bytes/body_sha256`，不出正文（`publicTeamsSkill` :310-323） | C8 技能/模板/schema 分发：collab 只镜像注册表元数据与内容 sha，不镜像 SKILL.md 正文 |
| E10 | `src/plugin/joint-dev/plan-store.mjs:283-310` | 既有一次性消费用 `openSync(path, 'wx', 0o600)` + `fsyncSync` 落 `consumed/<approval_sha>.json`，重复命中 `EEXIST` → `APPROVAL_ALREADY_USED`；这是**单机本地**语义，跨机不成立（FLEET-SERVER-PLAN.md:22） | 中心审批消费要在 collab 重做：单进程串行临界区 + 内存去重集合 +  durable append-only `approvals-consumed.jsonl`；本规格 §3.5 给出唯一性裁决 |
| E11 | `src/util/redline-core.mjs:13,32-36,167-217` | 红线常量：`MAX_CONTROL_BYTES=16 KiB`（:13）；`FORBIDDEN_DATA_KEYS`（:32-36）；`createAudit()` 输出 `{v,seq,at,event,plan_sha256,...,prev_sha256,record_sha256}` 哈希链，`verify()` 检出断链/篡改（:172-209） | collab 审计链沿用同一种哈希链格式与 `control_sha256` 语义，但开一条独立链（§3.7）；请求体红线沿用同一张禁字段表 |
| E12 | `src/relay/metrics.mjs:37,197` | `METRICS_CONTENT_TYPE='text/plain; version=0.0.4; charset=utf-8'`；`renderMetrics(state,{nowMs})` 出 Prometheus 文本 | collab `/metrics` 复用文本格式与前缀约定 `METRIC_PREFIX='w2m_'`（:40），数据源换成 collab 自己的计数；绑回环在 collab 装配层强制 |
| E13 | `bin/w2m-rabbit.mjs:31-85,213,242,515-516,582` | relay 启动参数范式：`--host`（默认 127.0.0.1）、`--port`（默认 8787）、`--state`、`--tls-cert/--tls-key` 成对、`--cluster-peers/--cluster-secret/--cluster-node-id`；`0.0.0.0` + 明文 HTTP 有告警/拒绝分支 | collab 启动契约（§3.1）参照同一参数风格，但**不提供** `--cluster-peers/--cluster-secret`；`0.0.0.0` 无 TLS 直接拒绝退出 |
| E14 | `src/relay/join-challenge.mjs:33-91`；`src/util/account-identity.mjs:68-71` | 既有挑战一次性消费与 Ed25519 验签：`verifyChallenge(publicKeyPem, payload, signatureBase64)` 用 `crypto.verify` 验 P-25519 公钥 | W1（身份链）将落地 `src/relay/auth/signature.mjs`、`envelope.mjs`；collab 认证中间件只对接 W1 导出面，不重写验签。W1 未落地前的降级见 §7 |
| E15 | 工作树实测：`src/collab/` 不存在；`bin/w2m-collab.mjs` 不存在；`src/relay/auth/` 不存在 | 目标新入口与新模块目录当前均无文件 | 阶段 B 可立即在新目录动手；无存量迁移包袱 |

### 2.1 附表：relay 全量路由清单（collab 上逐个 404）

> 下表路径逐条从 `src/relay/server.mjs` 当前工作树 grep + 通读得到（锚点为读取时刻行号）；cluster 路由来自 `src/relay/cluster-sync.mjs:40-46`。collab 路由表（§3.3）对下表**一条都不登记**；无论带什么方法/签名/参数，命中下表任一模式在 collab 上的期望响应均为 `404`，body `{ ok:false, error:{ code:'NOT_FOUND' } }`。
>
> 404 条件：路径规范化后不匹配 `routes.mjs` 已登记的任一 collab 模式即 404；不先做鉴权/限流分支判断存在性（避免 401/403 泄露路由存在）。

| # | 方法 | relay 路径模式 | relay 锚点 | collab 期望 |
| --- | --- | --- | --- | --- |
| R1 | GET | `/healthz` | `server.mjs:1122` | 404（collab 自有 `/healthz` 见 §3.10，两者 body 形状不同） |
| R2 | POST | `/v1/pair` | `server.mjs:1125` | 404 |
| R3 | GET/POST | `/v1/cluster/ping` | `cluster-sync.mjs:41` | 404 |
| R4 | GET/POST | `/v1/cluster/snapshot` | `cluster-sync.mjs:42` | 404 |
| R5 | GET/POST | `/v1/cluster/devices` | `cluster-sync.mjs:43` | 404 |
| R6 | GET/POST | `/v1/cluster/chat` | `cluster-sync.mjs:44` | 404 |
| R7 | GET/POST | `/v1/cluster/projects` | `cluster-sync.mjs:45` | 404 |
| R8 | POST | `/v1/tasks/:taskId/cancel` | `server.mjs:1159` | 404 |
| R9 | PUT | `/v1/fleet/members/:machineId` | `server.mjs:1176` | 404 |
| R10 | GET | `/metrics` | `server.mjs:1199` | 404（collab 自有 `/metrics` 仅回环，§3.10） |
| R11 | POST | `/v1/task` | `server.mjs:1218` | 404 |
| R12 | GET | `/v1/fleet/admission/:requestId`（`?poll_token=`） | `server.mjs:1236` | 404 |
| R13 | GET | `/v1/fleet/admission/challenge` | `server.mjs:1243` | 404 |
| R14 | POST | `/v1/fleet/admission/request` | `server.mjs:1248` | 404 |
| R15 | POST | `/v1/runtime/reap` | `server.mjs:1262` | 404 |
| R16 | POST | `/v1/projects` | `server.mjs:1283` | 404（collab 自有 `/v1/projects` 见 §3.11 房间组；属同路径不同服务，部署在不同端口/进程） |
| R17 | POST | `/v1/projects/:projectId/members` | `server.mjs:1283` | 404 |
| R18 | POST | `/v1/projects/:projectId/members/remove` | `server.mjs:1329` | 404 |
| R19 | POST | `/v1/projects/:projectId/members/role` | `server.mjs:1329` | 404 |
| R20 | POST | `/v1/projects/:projectId/settings` | `server.mjs:1329` | 404 |
| R21 | POST | `/v1/projects/:projectId/events` | `server.mjs:1329` | 404 |
| R22 | GET | `/v1/projects/:projectId/reviews` | `server.mjs:1388` | 404 |
| R23 | GET | `/v1/projects/:projectId/reviews/:reviewId` | `server.mjs:1401` | 404 |
| R24 | GET | `/v1/projects/:projectId/reviews/gate` | `server.mjs:1394` | 404 |
| R25 | POST | `/v1/projects/:projectId/reviews` | `server.mjs:1408` | 404 |
| R26 | POST | `/v1/projects/:projectId/reviews/:reviewId/decisions` | `server.mjs:1425` | 404 |
| R27 | GET | `/v1/fleets` | `server.mjs:1453` | 404 |
| R28 | GET | `/v1/grants` | `server.mjs:1468` | 404 |
| R29 | POST | `/v1/grants/revoke` | `server.mjs:1463` | 404 |
| R30 | GET | `/v1/projects/:projectId/refs` | `server.mjs:1486` | 404 |
| R31 | POST | `/v1/projects/:projectId/refs/advance` | `server.mjs:1491` | 404 |
| R32 | GET | `/v1/projects/:projectId/merge-queue` | `server.mjs:1505` | 404 |
| R33 | POST | `/v1/projects/:projectId/merge-queue` | `server.mjs:1520` | 404 |
| R34 | POST | `/v1/projects/:projectId/merge-queue/:queueId/claim` | `server.mjs:1531` | 404 |
| R35 | POST | `/v1/projects/:projectId/merge-queue/:queueId/release` | `server.mjs:1537` | 404 |
| R36 | POST | `/v1/projects/:projectId/merge-queue/:queueId/complete` | `server.mjs:1543` | 404 |
| R37 | GET | `/v1/projects/:projectId/board` | `server.mjs:1597` | 404 |
| R38 | GET | `/v1/projects/:projectId/artifacts` | `server.mjs:1598` | 404 |
| R39 | POST | `/v1/projects/:projectId/artifacts` | `server.mjs:1600` | 404 |
| R40 | GET | `/v1/projects/:projectId/decisions` | `server.mjs:1633` | 404 |
| R41 | POST | `/v1/projects/:projectId/decisions` | `server.mjs:1639` | 404 |
| R42 | GET | `/v1/projects/:projectId/memory` | `server.mjs:1634` | 404 |
| R43 | PUT | `/v1/projects/:projectId/memory` | `server.mjs:1643` | 404 |
| R44 | GET | `/v1/projects/:projectId/notifications` | `server.mjs:1668` | 404 |
| R45 | GET | `/v1/projects/:projectId/notifications/unread` | `server.mjs:1675` | 404 |
| R46 | POST | `/v1/projects/:projectId/notifications/read` | `server.mjs:1676` | 404 |
| R47 | GET | `/v1/projects/:projectId/stream` | `server.mjs:1692` | 404 |
| R48 | GET | `/v1/turn-credentials` | `server.mjs:1739` | 404 |
| R49 | GET | `/v1/projects/:projectId/locks` | `server.mjs:1773` | 404 |
| R50 | POST | `/v1/projects/:projectId/locks` | `server.mjs:1776` | 404 |
| R51 | POST | `/v1/projects/:projectId/locks/:lockId/renew` | `server.mjs:1790` | 404 |
| R52 | DELETE | `/v1/projects/:projectId/locks/:lockId` | `server.mjs:1794` | 404 |
| R53 | GET | `/v1/projects` | `server.mjs:1812` | 404 |
| R54 | GET | `/v1/projects/:projectId` | `server.mjs:1812` | 404 |
| R55 | GET | `/v1/projects/:projectId/events` | `server.mjs:1813` | 404 |
| R56 | GET | `/v1/fleet/members` | `server.mjs:1853` | 404 |
| R57 | GET/PUT | `/v1/fleet/read/:sessionId` | `server.mjs:1861` | 404 |
| R58 | GET | `/v1/stream` | `server.mjs:1897` | 404 |
| R59 | POST | `/v1/heartbeat` | `server.mjs:1900` | 404 |
| R60 | POST | `/v1/result` | `server.mjs:1906` | 404 |
| R61 | GET | `/v1/devices` | `server.mjs:1922` | 404 |
| R62 | GET | `/v1/tasks` | `server.mjs:1946` | 404 |
| R63 | POST | `/v1/peer/announce` | `server.mjs:1976` | 404 |
| R64 | POST | `/v1/peer/invite` | `server.mjs:1994` | 404 |
| R65 | GET | `/v1/peer/invites` | `server.mjs:2018` | 404 |
| R66 | POST | `/v1/peer/invite/:inviteId/accept` | `server.mjs:2040` | 404 |
| R67 | POST | `/v1/peer/invite/:inviteId/decline` | `server.mjs:2053` | 404 |
| R68 | GET | `/v1/peer/invite/:inviteId/status` | `server.mjs:2029` | 404 |
| R69 | GET | `/v1/peer/:machineId` | `server.mjs:2070` | 404 |
| R70 | GET | `/v1/agents/:machineId/status` | `server.mjs:2089` | 404 |
| R71 | GET | `/v1/tasks/:taskId/report` | `server.mjs:2102` | 404 |
| R72 | GET | `/v1/tasks/:taskId` | `server.mjs:2116` | 404 |
| R73 | GET | `/v1/fleet/admission/pending` | `server.mjs:2135` | 404 |
| R74 | POST | `/v1/fleet/admission/:requestId/decide` | `server.mjs:2142` | 404 |
| R75 | POST | `/v1/fleet/members/:machineId/remove` | `server.mjs:2151` | 404 |
| R76 | POST | `/v1/fleet/removals/:removalId/vote` | `server.mjs:2160` | 404 |
| R77 | GET/POST | `/v1/remote/request` | `server.mjs:2178` | 404 |
| R78 | GET/POST | `/v1/remote/ack` | `server.mjs:2204` | 404 |
| R79 | GET/POST | `/v1/remote/frame` | `server.mjs:2249` | 404 |
| R80 | POST | `/v1/fleet/messages` | `server.mjs:2278` | 404 |
| R81 | GET | `/v1/fleet/messages/stream` | `server.mjs:2324` | 404 |
| R82 | GET | `/v1/fleet/messages` | `server.mjs:2365` | 404 |
| R83 | GET/PUT | `/v1/fleet/memory/:doc` | `server.mjs:2395` | 404 |
| R84 | GET/POST | `/v1/fleet/blob-sessions` | `server.mjs:1101` | 404 |
| R85 | GET | `/v1/fleet/blob-latest` | `server.mjs:1102` | 404 |
| R86 | GET/PUT | `/v1/fleet/blobs/*` | `server.mjs:1102` | 404 |

合计 **86** 个路径模式（含 R3-R7 五条 cluster 路由）。collab 自有路径（§3.10、§3.11）不在本表内。

---

## 3. 符号与签名

### 3.1 进程入口 `bin/w2m-collab.mjs`（新增）

**职责**：解析启动参数 → 校验配置组合 → 构造 `createCollabApp()` → 监听端口 → 注册 `SIGTERM/SIGINT` 优雅关闭（停听新连接、落最后一次快照、退出）。本文件不写路由表、不持有域状态。

**启动参数全集**（对照 E13 的 relay 范式，但去掉集群面）：

| 参数 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `--host <addr>` | string | `127.0.0.1` | 绑定地址。只允许 `127.0.0.1` / `::1` / 显式内网地址；`0.0.0.0` 必须同时给 TLS，否则拒绝（见拒绝组合 R-BOOT-1） |
| `--port <n>` | integer | `8800` | 监听端口，0 表示由 OS 分配；合法区间 1..65535 |
| `--state <dir>` | path | `/var/lib/w2m/collab` | 持久化根目录；不存在则创建，不可写则拒绝启动 |
| `--public-url <url>` | string | `https://fleet.geefish.cn` | 对外公开基址，仅用于 `/status` 与日志回显，不参与路由匹配 |
| `--operator-pubkey <pem-file>` | path | 无（可选） | bootstrap 管理员公钥 PEM 文件；用于登记首名操作员，一次性信任锚 |
| `--tls-cert <file>` | path | 无 | TLS 证书；必须与 `--tls-key` 成对出现 |
| `--tls-key <file>` | path | 无 | TLS 私钥；服务端不持久化、不出现在任何响应/日志 |
| `--shadow` | boolean 开关 | `false` | 影子模式：启动后只接受读请求（GET/HEAD），所有写接口返回 `503` + code `SHADOW_MODE_READ_ONLY`；不写盘、不发事件，用于灰度观察 |
| `--metrics-listen <addr>` | string | 同 `--host` | 预留；`/metrics` 回环强制逻辑在装配层（§3.2），本参数不用于放开外网 |

**必须拒绝的启动组合**（退出码见下表）：

- R-BOOT-1：`--host 0.0.0.0` 且未给 `--tls-cert/--tls-key` → 退出码 2。
- R-BOOT-2：`--tls-cert` 与 `--tls-key` 只给其一 → 退出码 2（对齐 `w2m-rabbit.mjs:242` 范式）。
- R-BOOT-3：`--port` 非 1..65535 整数 → 退出码 2（对齐 `w2m-rabbit.mjs:213` 范式）。
- R-BOOT-4：`--state` 指向已存在但不可写的目录，或其父目录不可创建 → 退出码 2。
- R-BOOT-5：`--operator-pubkey` 指向文件但解析不出 Ed25519 公钥 → 退出码 2。
- R-BOOT-6：参数未知/重复定义 → 退出码 2。

**退出码表**：

| 退出码 | 含义 |
| --- | --- |
| 0 | 收到终止信号后优雅关闭完成（快照落盘、连接排空） |
| 1 | 运行期致命错误（未捕获异常、HTTP 服务监听失败外的崩溃） |
| 2 | 启动参数/配置组合非法（上表 R-BOOT-1..6） |
| 3 | 状态目录恢复失败（快照/日志损坏到无法重建域状态，拒绝起服） |
| 4 | 端口/地址已被占用（`EADDRINUSE`） |

**调用方**：暂无（阶段 B 接线；systemd 单元属 W6 部署包）。

### 3.2 装配 `src/collab/app.mjs`（新增）

签名：

```ts
export interface CollabAppOptions {
  stateDir: string;
  host: string;
  port: number;
  publicUrl: string;
  operatorPubkeyPem: string | null;
  shadow: boolean;
  now?: () => number;
}

export function createCollabApp(options: CollabAppOptions): CollabApp;
// CollabApp 暴露：
//   start(): Promise<{ listenInfo: { host: string, port: number } }>
//   stop(): Promise<void>
//   dispose(): void
//   httpServer: http.Server
```

职责与副作用：

1. 构造持久化层 `createStore({ stateDir })`（§3.6），启动时从磁盘恢复全部域状态。
2. 构造域模块实例并注入同一份 `now`/`onEvent`：
   - `createProjectRoom()`（E5）、`createProjectLocks()`（E2）、`createProjectRefs()`（E3）、`createProjectReviews()`（E4）、`createProjectNotifications()`（E6）。
3. 构造 `createRateLimiter()`（§3.5）、`createCollabAudit()`（§3.7）、`loadTeamsSkillRegistry()` 投影（E9）。
4. 把域模块、store、限流、审计注入路由分发 `createRouter({...})`（§3.3），**不引入** `src/relay/server.mjs` 的任何路由或鉴权类。
5. `start()` 内 `server.listen({ host, port })`；`/metrics` 单独做回环检查中间件（见 §3.3 与 §5 断言）。
6. 定时任务：锁/租约/评审到期清扫（对齐 E2 `sweep()`、E4 `sweep()`）、审计 90 天清理（§3.7）、快照触发（§4）。

**模块依赖方向与无循环证明**：

依赖边（`importers → imported`，只允许自上而下）：

```
bin/w2m-collab.mjs ─→ app.mjs
app.mjs ─→ routes.mjs, store.mjs, ratelimit.mjs, audit.mjs, meta.mjs, auth.mjs, idempotency.mjs
routes.mjs ─→ handlers/*, auth.mjs, ratelimit.mjs, idempotency.mjs
handlers/* ─→ http-util.mjs, store.mjs, audit.mjs, meta.mjs（域模块在 app.mjs 构造后以实例注入，不 import 域模块源码之外的 collab 件）
auth.mjs ─→ http-util.mjs, meta.mjs
idempotency.mjs ─→ 无 collab 内部依赖（仅 node 内置）
ratelimit.mjs ─→ 无 collab 内部依赖（仅 node 内置）
audit.mjs ─→ http-util.mjs
store.mjs ─→ 无 collab 内部依赖（仅 node:fs/path/crypto）
meta.mjs ─→ 无内部依赖（常量导出）
http-util.mjs ─→ 无内部依赖（叶子）
```

无循环判定：把上表边画成有向图，叶子层为 `meta.mjs / http-util.mjs / store.mjs / ratelimit.mjs / audit.mjs / idempotency.mjs`；其上为 `auth.mjs / handlers/*`；再上为 `routes.mjs`；顶为 `app.mjs` 与 `bin/`。每层只依赖更下层，不存在反向边，故无环。域模块（E2-E6、E9）在 `app.mjs` 内构造并以接口实例注入 handler，handler 不反向 import app；W1 验签件只被 `auth.mjs` 单向引用。

### 3.3 路由分发 `src/collab/routes.mjs`（新增）

签名：

```ts
export function createRouter(deps: {
  auth: AuthMiddleware;
  store: CollabStore;
  limiter: RateLimiter;
  audit: CollabAudit;
  handlers: CollabHandlers;
  meta: MetaContract;
}): (req: IncomingMessage, res: ServerResponse) => Promise<void>;
```

路由匹配规则：

- 路径规范化沿用 WHATWG URL 解析后 `normalizePath` 去尾斜杠；签名基准路径用公网路径（与 W1 一致，nginx 不改写前缀）。
- 未命中任何已登记路径 → `404`，body `{ ok:false, error:{ code:'NOT_FOUND' } }`。
- 本文件**只登记** §3.11 列出的 collab 路径；relay 的 86 条模式（§2.1）在此表内一条都不出现。

### 3.4 认证中间件 `src/collab/auth.mjs`（新增，适配层）

签名：

```ts
export interface AuthedPrincipal {
  machineId: string;        // 来自登记公钥指纹反查，不取自 body
  publicKeyPem: string;
  fleetId: string | null;
  role: 'worker' | 'maintainer' | 'owner' | 'operator';
}

export interface AuthResult { ok: true; principal: AuthedPrincipal } | { ok: false; code: AuthCode; status: number }

// 中间件工厂：签名校验**只调用** W1 的 `src/relay/auth/signature.mjs`
// （`canonicalRequestString` 纯函数 + 验签入口，见 collab-w1-identity.md §3.1/§3.2）；
// collab 侧不自己拼基准串、不自己算 body 摘要、不引入第二套签名格式。
export function createAuthMiddleware(deps: {
  members: MemberRegistry;   // 公钥指纹 -> 已登记成员
  requireSignature: boolean; // 读是否强制签名，默认 false（对齐 relay 现状语义 E14）
  skewSeconds?: number;      // 时钟偏移上限，默认 120 s（FLEET-SERVER-PLAN.md:160）
  nonceRetentionMs?: number;
}): AuthMiddleware;
```

签名头（对齐 FLEET-SERVER-PLAN.md:158-160）：`X-W2M-Machine`、`X-W2M-Ts`、`X-W2M-Nonce`、`X-W2M-Sig`。

**签名基准串（唯一权威：W1 函数）**：基准串的构造与 body 摘要一律由 W1 `src/relay/auth/signature.mjs` 导出的 `canonicalRequestString(input)` 生成；本文件**不重述线格式公式**。可读示意（`method|path|ts|nonce|body摘要` 这一形式仅为帮助理解，**以 W1 函数与既有两端实现为准**，不得照此在 collab 侧另写一套）：

- body 摘要算法以 W1 函数内部实现为准（既有实现为零密钥 HMAC-SHA256，见 `src/signing.mjs:128`、`src/chatops/device-signing.mjs:74`；空 body 摘要为 W1 固定值）；collab `auth.mjs` **禁止**自行用 `createHash('sha256')` 计算 body 摘要，也禁止固化任何空 body 摘要期望值。
- collab 侧职责仅限：取请求头与原始 body 字节 → 传入 W1 函数得到基准串 → 调 W1 验签入口比对 `X-W2M-Sig`；中间不缓存、不重算、不改写基准串。

`code` 全枚举（认证拒绝）：

| code | HTTP | 触发条件 |
| --- | --- | --- |
| `UNAUTHORIZED` | 401 | 缺少签名头 / 公钥未登记（对应 relay 现状 `unbound` 的等价拒绝，不落未绑定身份） |
| `SIGNATURE_INVALID` | 401 | 验签失败（对齐 `join-challenge.mjs:87` 的 `SIGNATURE_INVALID`） |
| `NONCE_REPLAYED` | 401 | nonce 在滑窗内重复 |
| `CLOCK_SKEW` | 401 | `|now - ts| > 120 s` |
| `CLIENT_VERSION_TOO_OLD` | 403 | 版本门禁拒绝（§3.8） |

### 3.5 限流 `src/collab/ratelimit.mjs`（新增）

签名：

```ts
export interface RateLimitBuckets { write: number; read: number }
export function createRateLimiter(options: {
  writePerMinute?: number;   // 默认 120
  readPerMinute?: number;    // 默认 600
  now?: () => number;
  maxEntries?: number;       // 内存桶条目上限，默认 4096
}): RateLimiter;

export interface RateLimiter {
  // 返回 { allowed: true } | { allowed: false, retryAfterSec: number }
  check(principal: AuthedPrincipal | { ip: string }, kind: 'write' | 'read'): { allowed: boolean; retryAfterSec: number };
  snapshot(): { entries: number };
}
```

- **计数键**：已认证请求用认证解析出的 `machine_id`（其身份来源是登记公钥指纹，不接受 body 里的 `machine_id` 冒名）；未认证请求（如 `/v1/meta`、`/healthz` 之外的匿名探活）按对端 IP 入匿名桶。不单独按 IP 对认证请求建桶（避免 NAT 误伤）。
- **窗口算法**：固定窗口（60 s 桶，按分钟边界归桶）。理由：实现可测、可断言；固定窗口边界突刺由 120/600 的余量吸收（19 台规模，FLEET-SERVER-PLAN.md:187）。
- **超限响应**：HTTP `429`，body `{ ok:false, error:{ code:'RATE_LIMITED' } }`，响应头 `Retry-After: <秒>`，秒数 = 当前窗口剩余秒数。
- **内存占用上限**：桶条目数达到 `maxEntries` 时淘汰最旧窗口对应的整条桶；不持久化，进程重启后计数器清零（重启不保留，见 §4 说明）。

### 3.5.1 幂等去重 `src/collab/idempotency.mjs`（新增，D8 已决）

签名：

```ts
export interface DedupEntry {
  opId: string;
  machineId: string;
  firstStatus: number;        // 首次响应状态码
  firstBody: unknown;         // 首次响应体（脱敏后的可回放形状）
  insertedAtMs: number;
  expireAtMs: number;         // insertedAtMs + 24h
}

export function createIdempotencyStore(options: {
  now?: () => number;
  ttlMs?: number;             // 默认 24h = 86_400_000
  maxEntries?: number;        // 默认 10_000
}): IdempotencyStore;

export interface IdempotencyStore {
  // 仅窗口内命中：返回 { hit: true, entry }；未见过 / 已过期 / 已被淘汰 / 重启后表已清空：{ hit: false }
  lookup(machineId: string, opId: string): { hit: boolean; entry?: DedupEntry };
  record(machineId: string, opId: string, status: number, body: unknown): DedupEntry;
  snapshot(): { entries: number };
}
```

**最终定义（唯一结论）**：

- **去重键**：`machine_id + '\n' + op_id`；`op_id` 由客户端生成（UUIDv4），随请求体 `idempotency_key` 上送；不接受 body 内自报的 `machine_id` 冒名。
- **窗口口径**：24 h **或** 1 万条，**先到者为准**。任一条件先到即关闭该条目的去重资格：超过 24 h，或全表条目达 1 万条触发淘汰后该条目被挤出。
- **条目上限**：`maxEntries = 10_000`；**淘汰算法：FIFO**（按 `insertedAtMs` 升序，超上限先淘汰最早插入的条目）；TTL 到期在 `lookup` 时惰性判定，另由启动后每 1 h 定时清扫一次过期条目。不使用 LRU——去重只认"首次"，不按访问热度加权。
- **存储位置**：进程内 `Map`，**不持久化、不落盘**；进程重启后去重表清空（重启不保留）。
- **窗口内重放**：命中未过期条目 → 回放首次响应（`firstStatus` + `firstBody`），响应体带 `deduped:true`，不二次改变业务状态。
- **窗口外 / 重启后重放**：去重表**不命中**，请求按**新操作**正常执行；本表不返回任何"曾经来过"的判定。重复性一律由**域自身自然唯一键**兜底拒绝（见下表）。
- **为什么不能声称知道"曾经来过"**：本表是内存态、可被 FIFO 淘汰、重启即清空；窗口外服务端**无从知道**这个 op 是否曾经来过，若仍返回"重复/过期"类响应，就是假装拥有已丢失的记忆。窗口外只能依据域内**持久化**的自然键判定是否重复，不能依赖幂等表。
- **去重表不是唯一性来源（硬结论）**：`op_id` 去重表只承担"窗口内短路重复副作用"的性能/一致性优化；**唯一性来源是各域持久化的自然唯一键，以及审批域的 `approvals-consumed.jsonl`**。去重表清空、重启、淘汰都不影响唯一性判定。
- 未带 `op_id` 的写请求：不进入去重表，按普通请求处理；域自身自然唯一键仍生效。

**各域自然唯一键（唯一性来源）**：

| 域 | 自然唯一键 | 重复时错误码 | 持久化位置 |
| --- | --- | --- | --- |
| 合并队列 | `(patch_sha256, base_commit, submitter_machine_id)` | `DUPLICATE_QUEUE_ENTRY`（409） | `projects/<projectId>/queue.jsonl` |
| 锁 | `(project, scope, holder)` | `LOCK_HELD`（409） | `projects/<projectId>/locks.json` |
| 房间事件 | `(project_id, machine_id, client_seq)` | `DUPLICATE_ROOM_EVENT`（409） | `projects/<projectId>/room.jsonl` |
| 审批消费 | `approval_sha256` | `APPROVAL_ALREADY_USED`（409） | `approvals-consumed.jsonl`（见下方例外说明） |

**持久化例外 vs 常态对照（避免后人改错）**：

| | `op_id` 去重表（常态） | `approvals-consumed.jsonl`（唯一例外） |
| --- | --- | --- |
| 是否落盘 | 否，进程内 Map | **是**，append-only JSONL 每行 `fsync` |
| 重启后 | 清空，不重建 | `replay` 重建内存集合 |
| 保留期 | 24 h / 1 万条 FIFO 淘汰 | **永久保留，不裁剪** |
| 角色 | 窗口内短路优化，**非唯一性来源** | "一份审批只派发一次"的**唯一来源** |

### 3.6 持久化 `src/collab/store.mjs`（新增）

签名：

```ts
export function createStore(options: { stateDir: string; now?: () => number }): CollabStore;

export interface CollabStore {
  // 快照类原子读
  readSnapshot<T>(name: string): T | null;
  writeSnapshot(name: string, data: unknown): void;          // tmp + rename + fsync
  // append-only 追加
  appendLine(file: string, row: object): number;             // 返回新 seq；fsync 后返回
  replay(file: string): object[];                            // 启动重放；坏行跳过并计数
  // 生命周期
  recoverAll(): { restored: Record<string, number>; skipped: number };
  snapshotAll(): void;
  describe(): { stateDir: string; files: string[] };
}
```

写入原子性、恢复判据、快照策略见 §4。

### 3.7 审计 `src/collab/audit.mjs`（新增）

签名：

```ts
export function createCollabAudit(options: { now?: () => number; retentionDays?: number }): CollabAudit;

export interface CollabAudit {
  append(entry: { event: string; actor: { kind: string; id: string }; target: unknown; result: 'ok' | string; controlBytes?: number; controlSha256?: string; planSha256?: string; approvalSha256?: string; taskId?: string; machineId?: string }): { ok: true; record: AuditRecord } | { ok: false; code: string };
  verify(): { ok: boolean; code?: string; seq?: number; count: number; head: string | null };
  prune(): { removed: number };  // 删除 at 早于 now - retentionDays 的行
  records(): AuditRecord[];
}
```

**90 天保留的执行方式**：`prune()` 删除 `at < Date.now() - 90*86400_000` 的行；触发点有二——① 进程启动 `recoverAll()` 后立即跑一次；② 运行期 `setInterval` 每 24 h 跑一次（随 `stop()` 清掉定时器）。裁剪不重写 `approvals-consumed.jsonl`（§3.11 唯一性来源，永久保留）；`audit.jsonl` 裁剪时同样按哈希链：删去的旧行不影响保留段的链校验起点（保留段首行 `prev_sha256` 原样保留，标记其前驱已归档）。

审计行字段全集见 §4。哈希链：`prev_sha256` 取上一行 `record_sha256`，首行为 `null`；`record_sha256 = sha256(stableJson(去哈希字段后的 body))`，与 `redline-core.mjs:193-196` 同一算法语义。

### 3.8 服务契约 `src/collab/meta.mjs`（新增）

签名：

```ts
export const API_VERSION = '1';
export const MIN_CLIENT_VERSION = '3.9.3';   // 与 package.json:3 对齐；破坏性变更走 /v2
export const FEATURES: readonly string[] = [
  'locks', 'room', 'refs', 'reviews', 'merge_queue',
  'approvals', 'reconcile', 'retro_rules', 'evidence', 'skills_registry',
];

export function buildMeta(): { api_version: string; min_client_version: string; features: string[] };
```

**features 边界（唯一结论）**：`features` 只暴露服务级域能力位；**不**把 `merge_executor` / `fixed_executor` / `escalated_retention_hours` / `max_wait_hours` 这类项目级策略旋钮作为能力位写入 `/v1/meta`。它们是逐项目配置，权威存储为 `projects/<id>/policy.json`（§3.11 队列与策略小节），经项目策略接口读取；`/v1/meta` 与 `/status` 均不回显具体策略取值。

版本门禁判定位置：在 `auth` 之后、handler 之前的中间件链上（`routes.mjs` 装配顺序：body 读取 → 回环检查（仅 `/metrics`）→ 认证 → 版本门禁 → 限流 → 幂等去重 → 域 handler）。客户端版本头 `X-W2M-Client-Version`；低于 `MIN_CLIENT_VERSION` → `403` + code `CLIENT_VERSION_TOO_OLD`，body 带 `min_client_version` 与 `received_client_version`。客户端得知途径：先读 `GET /v1/meta` 取 `min_client_version`；被拒时响应体同样回传阈值。

### 3.9 域 handler（`src/collab/handlers/`，新增）

每个域一个文件，方法签名统一为：

```ts
type Handler = (ctx: HandlerContext, body: unknown, query: URLSearchParams) => Promise<HandlerResponse>;
interface HandlerContext {
  principal: AuthedPrincipal;
  store: CollabStore;
  audit: CollabAudit;
  limiter: RateLimiter;
  shadow: boolean;
}
```

文件与职责：

| 文件 | 复用域模块（证据） | 导出 handler |
| --- | --- | --- |
| `handlers/locks.mjs` | `createProjectLocks`（E2） | `listLocks / acquireLock / renewLock / releaseLock` |
| `handlers/room.mjs` | `createProjectRoom`（E5） | `createProject / addMember / appendEvent / listProjects / projectSnapshot` |
| `handlers/refs.mjs` | `createProjectRefs`（E3） | `listRefs / advanceRef` |
| `handlers/reviews.mjs` | `createProjectReviews`（E4） | `createReview / decideReview / listReviews / getReview / reviewGate` |
| `handlers/queue.mjs` | `createProjectRefs` 队列台账（E3）；**不接** `createMergeQueue`（E7） | `enqueue / claim / release / complete / listQueue / operatorAssign` |
| `handlers/policy.mjs` | 项目策略纯状态（policy.json，§3.11 策略小节） | `getPolicy / updatePolicy` |
| `handlers/approvals.mjs` | 自有消费账本（E10 重做） | `registerPlan / consumeApproval / approvalStatus` |
| `handlers/reconcile.mjs` | 无既有域模块（新增纯状态） | `submitClaim / listClaims / proposeRule / confirmRule / listRules` |
| `handlers/evidence.mjs` | 无既有域模块（新增纯状态） | `recordEvidence / listEvidence` |
| `handlers/registry.mjs` | `loadTeamsSkillRegistry / publicTeamsSkill / findTeamsSkill / routeTeamSkill`（E9） | `listSkills / getSkill / routeAction` |

### 3.10 HTTP 契约（服务内公开端点）

#### `GET /v1/meta`

响应 `200`：

```json
{
  "api_version": "1",
  "min_client_version": "3.9.3",
  "features": ["locks", "room", "refs", "reviews", "merge_queue", "approvals", "reconcile", "retro_rules", "evidence", "skills_registry"]
}
```

字段类型：`api_version: string`（语义化主版本号）；`min_client_version: string`（语义版本 `x.y.z`）；`features: string[]`（固定枚举子集，未知项忽略）。此端点无需签名、不限写流（计入读限流）。

#### `GET /healthz`

响应 `200`（退化时 `503`），body **只出计数与存活标记**，不含路径、配置、机器名、公钥、集群信息（对照 relay `healthBody` E14 现状里 `base_path/relay_id/signing/persistence` 等字段，collab 一律不回）：

```json
{ "ok": true, "degraded": false, "uptime_ms": 12345, "time": "2026-12-04T08:00:00.000Z" }
```

- `ok: boolean`；`degraded: boolean`（持久化追加失败时 true，`ok` 保持 true，语义对齐 relay `healthBody` 注释 FLEET 现状 `server.mjs:2441`）；`uptime_ms: number`；`time: string`(rfc3339)。

#### `GET /metrics`

- 格式：Prometheus 文本 `text/plain; version=0.0.4; charset=utf-8`（对齐 E12 `METRICS_CONTENT_TYPE`）。
- 绑定：**仅回环可达**。装配层在 handler 前检查 `req.socket.remoteAddress`；非 `127.0.0.1`/`::1` 一律 `404 NOT_FOUND`（不暴露端点存在性）。即使 `--host` 绑外网，`/metrics` 也不对外。
- 指标前缀 `w2m_`（对齐 E12 `METRIC_PREFIX`），至少含：请求计数（按 method/path/code 标签）、写/读限流拒绝计数、锁持有数、队列项数、审计断链标记、恢复耗时毫秒。

#### `GET /status`

公开只读，只出运行状态与版本，不出机器名/成员清单/拓扑：

```json
{
  "status": "running",
  "version": "3.9.3",
  "api_version": "1",
  "maintenance_until": null,
  "started_at": "2026-12-04T07:59:00.000Z"
}
```

- `status: 'running' | 'maintenance'`；`maintenance_until: string | null`；维护窗口由 operator 经本地管理动作置位（本包不提供公网写接口改它）。

### 3.11 接口清单（域路径、方法、请求体、响应、错误码）

> 所有写接口都走：认证 → 版本门禁 → 写限流 → 角色/成员门禁 → 域方法 → 审计追加。请求体 JSON 上限 `MAX_CONTROL_BYTES = 16 KiB`（E11）；超限 `413` + code `BODY_TOO_LARGE`。除下述列名字段外，禁止出现 `FORBIDDEN_DATA_KEYS`（E11 :32-36）；命中即 `422` + code `FORBIDDEN_DATA_KEY`。

#### 锁（C1，E2）

| 路径 | 方法 | 请求体字段（上限） | 响应 |
| --- | --- | --- | --- |
| `/v1/projects/:projectId/locks` | GET | — | `200 { ok:true, locks: Lock[] }`；`Lock` = `{lock_id, project_id, kind, target, mode, holder, reason, acquired_at, expires_at, lease_ms, renewed_at, state}` |
| `/v1/projects/:projectId/locks` | POST | `{ kind: 'branch'\|'file', target: {branch?}\|{path?}, reason?: string≤256B, lease_ms?: number }` | `200 { ok:true, lock }`；冲突 `409 { ok:false, code:'LOCK_HELD', holder, lock_id, expires_at }` |
| `/v1/projects/:projectId/locks/:lockId/renew` | POST | `{ lease_ms?: number }` | `200 { ok:true, lock }`；`409` 见 E2 码表 |
| `/v1/projects/:projectId/locks/:lockId` | DELETE | query `?force=1&reason=...`（owner） | `200 { ok:true }`；`409 { ok:false, code:'LOCK_NOT_OWNER' \| 'LOCK_EXPIRED' \| 'LOCK_NOT_FOUND' }` |

锁域错误 `code` 全枚举：`INVALID_PROJECT`、`INVALID_LOCK_KIND`、`INVALID_TARGET`、`INVALID_HOLDER`、`INVALID_LEASE`、`LOCK_HELD`、`LOCK_LIMIT`、`LOCK_NOT_FOUND`、`LOCK_EXPIRED`、`LOCK_NOT_OWNER`、`LOCK_FORCE_DENIED`（逐项对齐 E2 :127-202）。

#### 房间（C2，E5）

| 路径 | 方法 | 请求体字段（上限） | 响应 |
| --- | --- | --- | --- |
| `/v1/projects` | GET | — | `200 { ok:true, projects: [{project_id, name, role, joined_at}] }` |
| `/v1/projects` | POST | `{ name: string≤128B, origin?: object\|null, members?: [{kind,id,name,role}] }` | `200 { ok:true, project }` |
| `/v1/projects/:projectId/events` | POST | `{ client_seq: int≥0, type: string≤64B, payload: { summary?: string≤256B, ...白名单 } }` | `200 { ok:true, event }`；`422` 越线；`409 DUPLICATE_ROOM_EVENT`（自然键 `(project_id, machine_id, client_seq)` 重复） |
| `/v1/projects/:projectId/members` | POST | `{ member: {kind,id,name?}, role }` | `200 { ok:true, member, snapshot }` |
| `/v1/projects/:projectId/members/remove` | POST | `{ member: {kind,id} }` | `200 { ok:true, removed }` |
| `/v1/projects/:projectId/members/role` | POST | `{ member:{kind,id}, role }` | `200 { ok:true, member, changed }` |

房间事件 `summary` 上限 256 B（X3，FLEET-SERVER-PLAN.md:44）；超出处理：拒绝落盘并 `422` + code `EVENT_SUMMARY_TOO_LONG`（不截断，截断会制造不一致视图）。房间事件错误码：`EVENT_SUMMARY_TOO_LONG`、`DUPLICATE_ROOM_EVENT`（自然键重复，409）。

#### 引用（C3，E3）

| 路径 | 方法 | 请求体字段 | 响应 |
| --- | --- | --- | --- |
| `/v1/projects/:projectId/refs` | GET | — | `200 { ok:true, refs: [{project_id, branch, head_commit, version, updated_at}] }` |
| `/v1/projects/:projectId/refs/advance` | POST | `{ branch: string≤128B, from: string\|null, to: string(hex 7-64), reason?: string≤256B }` | `200 { ok:true, head, from }`；`409 { ok:false, code:'REF_BASE_MISMATCH'\|'REF_UNINITIALIZED' }`；`400 { code:'INVALID_BRANCH'\|'INVALID_HEAD' }` |

#### 评审（C4，E4）

| 路径 | 方法 | 请求体字段 | 响应 |
| --- | --- | --- | --- |
| `/v1/projects/:projectId/reviews` | GET | query `status?` | `200 { ok:true, reviews: Review[] }` |
| `/v1/projects/:projectId/reviews/:reviewId` | GET | — | `200 { ok:true, review }`；`404 REVIEW_NOT_FOUND` |
| `/v1/projects/:projectId/reviews/gate` | GET | query `sha256` | `200` 放行 / `409 { ok:false, code:'REVIEW_REQUIRED' \| 'GATE_BLOCKED' }` |
| `/v1/projects/:projectId/reviews` | POST | `{ target:{kind:'patch'\|'artifact', sha256, source_task_id?, diffstat?}, reviewers:[{kind,id}], required_approvals?:int≥1, due_at?: iso }` | `201`/`200 { ok:true, review }`；`403 { code:'REVIEW_SELF_NOT_ALLOWED'\|'REVIEW_PERMISSION' }` |
| `/v1/projects/:projectId/reviews/:reviewId/decisions` | POST | `{ decision:'approve'\|'changes_requested'\|'comment', comment?: string≤512B, findings?:[{file?,line?,severity?,text?≤256B}] }` | `200 { ok:true, review, decision }`；`403 { code:'REVIEW_PERMISSION' }`；`409 { code:'REVIEW_EXPIRED'\|'REVIEW_ALREADY_DECIDED' }` |

评审 `comment` 上限 512 B（FLEET-SERVER-PLAN.md:46），单条 finding `text` 上限 256 B；超出 `422` + code `REVIEW_COMMENT_TOO_LONG`。评审域其余错误码 `INVALID_PROJECT/INVALID_TARGET/INVALID_REQUESTER/INVALID_REVIEWERS/INVALID_APPROVALS/INVALID_DECISION` 对齐 E4。

#### 合并队列（C5，E3 台账；E7 执行面禁用；D6/D7 已决）

**队列项状态集合（8 态，唯一口径）**：

`queued`、`waiting_executor`、`claimed`、`escalated`、`abandoned`、`merged`、`conflict`、`base_mismatch`。

合法迁移（对齐 FLEET-SERVER-PLAN.md:101-110）：

- `queued → claimed`（执行机认领，持租约心跳续租）
- `claimed → merged | conflict | base_mismatch`
- `claimed → queued`（lease 过期回队，不算失败）
- `queued → waiting_executor`（执行者离线，不占租约、保留 FIFO 位置）
- `waiting_executor → claimed`（执行者上线）
- `waiting_executor → escalated`（超过 `max_wait_hours`，默认 72 h；交 operator 决定，不静默换人）
- `escalated → queued`（operator 指定新执行者，回**原 FIFO 位置**，不插队）
- `escalated → abandoned`（超过 `escalated_retention_hours`，默认 24 h；释放位置，需重新提交）

**显式禁止的迁移**：

- `escalated → claimed`：禁止系统自动改派/自动认领；认领 `escalated` 项返回 `409 ESCALATED_CANNOT_CLAIM`。
- `abandoned → claimed`：`abandoned` 项已释放位置，不能直接认领或继续执行；只能重新提交一条新队列项，返回 `409 ABANDONED_MUST_RESUBMIT`。
- 任何中间态项经非上表路径直接落 `merged/conflict/base_mismatch`：`409 QUEUE_INVALID_STATE`。

| 路径 | 方法 | 请求体字段 | 响应 |
| --- | --- | --- | --- |
| `/v1/projects/:projectId/merge-queue` | GET | query `status?`（可过滤 `abandoned` 等） | `200 { ok:true, items: QueueItem[] }`；`abandoned` 项可查，但不计入活队 FIFO |
| `/v1/projects/:projectId/merge-queue` | POST | `{ branch, patch_sha256(hex64), base_commit(hex7-64), source_task_id?, executor_hint? }`（`submitter_machine_id` 取自认证 principal，不入 body） | 成功 `200/201 { ok:true, already_merged, item }`；`409 REVIEW_REQUIRED`；`409 DUPLICATE_QUEUE_ENTRY`（自然键 `(patch_sha256, base_commit, submitter_machine_id)` 重复）；`400 { code:'INVALID_PATCH_SHA'\|'INVALID_BASE_COMMIT' }`；**`409 NO_EXECUTOR`（见下，入队前拒绝，磁盘无新队列项）** |
| `/v1/projects/:projectId/merge-queue/:queueId/claim` | POST | `{ holder?, ttl_ms? }` | `200 { ok:true, item }`；`409 MERGE_ITEM_CLAIMED`；`409 ESCALATED_CANNOT_CLAIM`；`409 ABANDONED_MUST_RESUBMIT`；`409 QUEUE_INVALID_STATE` |
| `/v1/projects/:projectId/merge-queue/:queueId/release` | POST | `{ holder? }` | `200 { ok:true, item }`；`409 MERGE_ITEM_NOT_CLAIMER` |
| `/v1/projects/:projectId/merge-queue/:queueId/complete` | POST | `{ outcome:'merged'\|'conflict'\|'base_mismatch', head_commit?, conflict_sha256?, holder?, evidence? }` | `200 { ok:true, item }`；`409 { code:'MERGE_ITEM_ALREADY_SETTLED'\|'MERGE_ITEM_NOT_CLAIMER'\|'INVALID_OUTCOME'\|'REF_ADVANCE_REFUSED'\|'QUEUE_INVALID_STATE' }`；`409 MERGE_PATCH_BINDING_MISMATCH`（对齐 `server.mjs:1553`） |
| `/v1/projects/:projectId/merge-queue/:queueId/assign` | POST | `{ executor: machine_id, assigned_by? }` | operator/owner 动作；`200 { ok:true, item, position:'original' }`，`escalated → queued` 回原 FIFO 位置；`404 QUEUE_NOT_FOUND`；`409 QUEUE_INVALID_STATE`（非 `escalated`）；`403 ASSIGN_PERMISSION_DENIED`；`400 ASSIGN_EXECUTOR_UNKNOWN` |

**执行者解析与 `NO_EXECUTOR`（D7，入队前拒绝）**：

1. 按项目策略（§3.11 策略小节）解析执行者：`merge_executor=submitter`（默认）→ 提交者；`submitter` 不可用（不在编队 / 无本地仓库，以成员机上送的能力标记为准）→ 回退 `fixed_executor`。
2. `fixed_executor` 未配置（空）→ **入队前**拒绝：HTTP **`409`**，code `NO_EXECUTOR`；服务端**不产生队列项**，`queue.jsonl` 不追加行，不占 FIFO 位置。
3. **不做"任意在线成员认领"**：不存在"无指定执行者时由任意在线机认领"的兜底路径；`waiting_executor`/`claimed` 的持有者必须是策略解析出的执行者。

**`escalated` 超时扫描（D6，W4 调度器职责）**：`app.mjs` 定时任务（默认每 1 min 扫一次）遍历 `escalated` 项；`now - escalated_at_ms > escalated_retention_hours*3_600_000`（默认 24 h）→ 转 `abandoned`，释放原 FIFO 位置，写 `abandoned_at_ms`；该项不再被 `claim`/`assign` 拾取，只能重新提交。超时扫描不产生对外 POST 路由。

队列项**禁止**出现 `patch`/`patch_text`/`diff`/`blob`/`bytes` 字段（E7、X2）；入参若带这些键直接 `422 FORBIDDEN_DATA_KEY`。

`QueueItem` 响应形状：`{ queue_id, project_id, branch, patch_sha256, base_commit, head_commit, status(8 态), holder, position(活队序号；`escalated` 保留原序号，`abandoned` 墓碑项为 null), source_task_id?, escalated_at?, abandoned_at?, fixed_executor?, created_at, updated_at }`。全部为标识符/哈希/时间戳/整数，无正文。

#### 项目策略（D1/D7，权威存储）

| 路径 | 方法 | 请求体字段 | 响应 |
| --- | --- | --- | --- |
| `/v1/projects/:projectId/policy` | GET | — | `200 { ok:true, policy: { merge_executor, fixed_executor, max_wait_hours, escalated_retention_hours } }`；字段定义见下 |
| `/v1/projects/:projectId/policy` | PUT | `{ merge_executor?: 'submitter'\|'fixed', fixed_executor?: machine_id\|null, max_wait_hours?: int≥1, escalated_retention_hours?: int≥1 }` | operator/owner；`200 { ok:true, policy }`；`403 POLICY_PERMISSION_DENIED`；`400 INVALID_POLICY / INVALID_FIXED_EXECUTOR` |

策略字段（项目级，随项目写入 `projects/<id>/policy.json`，FLEET-SERVER-PLAN.md:90-97）：

| 字段 | 取值 | 默认 | 说明 |
| --- | --- | --- | --- |
| `merge_executor` | `submitter` \| `fixed` | `submitter` | 谁执行合并 |
| `fixed_executor` | `<machine_id>` \| 空 | 空 | `fixed` 策略下执行者；也是 `submitter` 不可用时的回退 |
| `max_wait_hours` | 整数 | `72` | `waiting_executor` 等待上限，超限转 `escalated` |
| `escalated_retention_hours` | 整数 | `24` | `escalated` 保留队列位置时长，超时转 `abandoned` |

**可见性与修改权（唯一结论）**：权威存储是项目 `policy.json`（服务端持久化，§4.1）；`/v1/meta` 与 `/status` **不**回显 `fixed_executor` / 各策略取值；普通成员经项目策略 GET 只读，仅 operator/owner 可经 PUT 修改。策略全为标识符与整数元数据，**不含 patch/仓库地址/正文**。

#### 计划与审批单次消费（C6，E10 重做）

| 路径 | 方法 | 请求体字段 | 响应 |
| --- | --- | --- | --- |
| `/v1/plans` | POST | `{ plan_sha256(hex64), approver: {kind,id}, approval_sha256(hex64), stage:'plan'\|'final', fleet_id? }` | `201 { ok:true, plan }`；`400 PLAN_SHA_INVALID / APPROVAL_SHA_INVALID` |
| `/v1/plans/:planSha/consume` | POST | `{ approval_sha256(hex64), consumed_by: machine_id }` | `200 { ok:true, consumed_at }`；重复消费 `409 { ok:false, code:'APPROVAL_ALREADY_USED' }`；`404 PLAN_NOT_FOUND`；`409 APPROVAL_STAGE_MISMATCH` |
| `/v1/plans/:planSha` | GET | — | `200 { ok:true, plan: { plan_sha256, approver, approval_sha256, stage, consumed_at, consumed_by } }` |

**审批单次消费的分布式唯一性（P0 第 4 项核心）**：

- 部署形态是单点单进程（D2），不做跨机协调；唯一性在本进程内保证， durability 落盘兜底。
- 临界区：Node 事件循环单线程，`consumeApproval` 从"内存查重 → 写盘 → 回写内存集合"全程同步执行，中间不 `await`，因此两个并发 HTTP 请求不可能交错进入临界区。
- 双层去重：
  1. 内存层：`Set<approvalSha256>`，进程内 O(1) 查重；命中即 `APPROVAL_ALREADY_USED`，不碰盘。
  2. 持久层：追加 `approvals-consumed.jsonl`，每行 `{approval_sha256, plan_sha256, consumed_at, consumed_by}`；追加前 `appendLine` 内部先在本进程内存集合复核一次，追加后 `fsync`。
- **`approvals-consumed.jsonl` 是持久化唯一性的唯一例外**：必须每行 `fsync` 落盘、永久保留不裁剪、重启 `replay` 重建内存集合；它是"一份审批只派发一次"的**唯一来源**。这与 `op_id` 去重表正好相反——后者不落盘、重启清空、只做窗口内短路优化（§3.5.1 对照表），不得把审批唯一性挂到内存去重表上。
- 重启恢复：`replay('approvals-consumed.jsonl')` 重建内存集合；重启后重复消费第二次仍判 `APPROVAL_ALREADY_USED`。
- 不用文件锁、不用原子重命名做审批唯一性：单进程串行临界区已满足单点语义；`wx`/rename 只用于快照类文件（§4）。跨机场景在 D2 下不存在，不在本规格承诺范围。

#### 对账与复盘规则（C7，新增纯状态）

| 路径 | 方法 | 请求体字段 | 响应 |
| --- | --- | --- | --- |
| `/v1/reconcile/claims` | POST | `{ machine, scope: string≤128B, digest: string(hex64), verdict: 'agree'\|'disagree' }` | `201 { ok:true, claim }`；`422` 缺字段 |
| `/v1/reconcile/claims` | GET | query `scope?` | `200 { ok:true, claims: Claim[] }` |
| `/v1/retro-rules` | POST | `{ rule_id, description?: string≤256B, confirmations: [{machine_id, digest}] }` | `201 { ok:true, rule }` |
| `/v1/retro-rules/:ruleId/confirm` | POST | `{ machine_id, digest }` | `200 { ok:true, rule, status:'proposed'\|'promoted' }`；双独立确认才 `promoted`（FLEET-SERVER-PLAN.md:49）；`409 RULE_ALREADY_PROMOTED` |
| `/v1/retro-rules` | GET | — | `200 { ok:true, rules }` |

#### 证据索引（C9，新增纯状态）

| 路径 | 方法 | 请求体字段 | 响应 |
| --- | --- | --- | --- |
| `/v1/evidence` | POST | `{ commit(hex7-64), suite: string≤128B, machine, started_at: iso, result:'pass'\|'fail'\|'flaky', counts?: {passed:int, failed:int, skipped:int}, evidence_sha: string(hex64) }` | `201 { ok:true, evidence }` |
| `/v1/evidence` | GET | query `commit?` | `200 { ok:true, evidence: Evidence[] }` |

证据只存索引与摘要，不落日志正文（FLEET-SERVER-PLAN.md:51）。

#### 技能/模板/schema 分发（C8，E9）

| 路径 | 方法 | 请求体字段 | 响应 |
| --- | --- | --- | --- |
| `/v1/skills` | GET | — | `200 { ok:true, skills: SkillMeta[] }`；`SkillMeta` 经 `publicTeamsSkill` 投影（E9 :310-323），只出元数据 + `body_bytes/body_sha256` |
| `/v1/skills/:name` | GET | — | `200 { ok:true, skill }`；`404 SKILL_NOT_REGISTERED` |
| `/v1/skills/route` | POST | `{ event? \| action? \| result_tool? }` | `200 { ok:true, skill, matched_by }`；`404 TEAM_SKILL_NO_MATCH`；`400 TEAM_SKILL_ROUTE_REQUIRED / TEAM_ACTION_INVALID / TEAM_RESULT_TOOL_REQUIRED` |

---

## 4. 数据结构与持久化

### 4.1 磁盘文件清单（`<stateDir>`，默认 `/var/lib/w2m/collab`）

| 相对路径 | 格式 | 谁写 | 何时写 | 保留策略 |
| --- | --- | --- | --- | --- |
| `members.json` | 原子快照 JSON | store | 成员登记/撤销后；关闭前快照 | 永久（单舰队） |
| `projects/<projectId>/room.jsonl` | append-only JSONL | room handler 经 store | 每次事件追加 | 随项目生命周期；归档超 90 天旧事件由清理任务标记 |
| `projects/<projectId>/refs.json` | 原子快照 JSON | store | ref advance 后；关闭前 | 永久 |
| `projects/<projectId>/locks.json` | 原子快照 JSON | store | 锁获取/续租/释放后；关闭前 | 永久（活锁+历史态） |
| `projects/<projectId>/reviews.jsonl` | append-only JSONL | review handler | 每次裁决追加 | 永久 |
| `projects/<projectId>/queue.jsonl` | append-only JSONL | queue handler | 入队/状态迁移追加 | 永久（无 patch 字节；`abandoned` 项按 90 天墓碑保留，见 4.2） |
| `projects/<projectId>/policy.json` | 原子快照 JSON | policy handler 经 store | 策略变更后；关闭前快照 | 永久（项目策略元数据） |
| `plans.jsonl` | append-only JSONL | approvals handler | 计划登记追加 | 永久 |
| `approvals-consumed.jsonl` | append-only JSONL + 每行 fsync | approvals handler | 审批单次消费追加 | **唯一持久化例外**：永久保留、不裁剪；重启 replay 重建（§3.11） |
| `reconcile.jsonl` | append-only JSONL | reconcile handler | 对账 claim 追加 | 90 天 |
| `retro-rules.jsonl` | append-only JSONL | reconcile handler | 规则提议/确认追加 | 90 天 |
| `evidence.jsonl` | append-only JSONL | evidence handler | 证据索引追加 | 90 天 |
| `audit.jsonl` | append-only JSONL + 哈希链 | audit 模块 | 每次变更追加 | 90 天（§3.7 `prune`） |
| `snapshots/<yyyy-mm-dd>/<file>` | 全量快照副本 | store.snapshotAll | 触发条件见 4.4 | 7 天日备 + 4 周周备（D2） |

### 4.2 字段级定义（落盘明文清点）

| 字段 | 类型 | 必填 | 上限（UTF-8 字节） | 可含用户正文？ | 超出处理 |
| --- | --- | --- | --- | --- | --- |
| `machine_id` | string | 是 | 128 B | 否（标识符） | 400 `INVALID_MACHINE` |
| `public_key` | string(PEM) | 是 | 4 KiB | 否（公钥，非秘密） | 400 `INVALID_PUBKEY` |
| `fleet_id` | string | 否 | 128 B | 否 | 400 |
| `role` | enum | 是 | — | 否 | 400 `BAD_ROLE` |
| `kind`(lock) | `branch`\|`file` | 是 | — | 否 | 400 `INVALID_LOCK_KIND` |
| `target.branch` / `target.path` | string | 是 | 256 B | 否（路径/分支名） | 400 `INVALID_TARGET` |
| `reason`(lock) | string | 否 | 256 B | 是（短备注） | 422 `LOCK_REASON_TOO_LONG` |
| 事件 `summary` | string | 否 | **256 B** | 是（限长摘要） | 422 `EVENT_SUMMARY_TOO_LONG`，不截断 |
| 评审 `comment` | string | 否 | **512 B** | 是（限长备注） | 422 `REVIEW_COMMENT_TOO_LONG` |
| finding `text` | string | 否 | 256 B | 是 | 422 `FINDING_TEXT_TOO_LONG` |
| `sha256` / `patch_sha256` / `head_commit` / `base_commit` / `evidence_sha` | string(hex) | 条件必填 | 64 / 40 hex | 否（摘要） | 400 对应 `INVALID_*` |
| `branch` | string | 是 | 128 B | 否 | 400 `INVALID_BRANCH` |
| 队列 `status` | enum（8 态） | 是 | — | 否 | 否 | `queued/waiting_executor/claimed/escalated/abandoned/merged/conflict/base_mismatch`；越态迁移 `409 QUEUE_INVALID_STATE` |
| `escalated_at_ms` / `escalated_at` | number(ms) / iso | 否 | — | 否（时间戳） | 否 | 进入 `escalated` 的时刻；超时扫描以此为基准（§3.11） |
| `abandoned_at_ms` / `abandoned_at` | number(ms) / iso | 否 | — | 否（时间戳） | 否 | 进入 `abandoned` 的时刻；墓碑保留起算点 |
| `fixed_executor` | machine_id | 否 | 128 B | 否（标识符） | 否 | 项目策略回退执行者；纯元数据，不含仓库地址/正文 |
| 策略 `max_wait_hours` / `escalated_retention_hours` | 整数 | 否 | ≥1 | 否（数值） | 否 | 越界 `400 INVALID_POLICY` |
| 禁字段（`data/file/files/content/contents/patch/patch_text/diff/blob/blob_sha256/bytes/buffer/base64/tarball/artifact/artifacts/stdout/stderr/script/env/token/secret/password`） | — | — | — | — | 出现即 422 `FORBIDDEN_DATA_KEY`（E11 :32-36） |

**磁盘上会出现哪些明文**：成员公钥与标识符、锁/引用/评审/队列/对账/证据的元数据与摘要哈希、审计元数据。**不出现**：私钥、bearer/device token、fleetKey、patch/diff/产物、stdout/stderr、聊天正文、记忆正文。

**`abandoned` 项保留与可见性（唯一结论）**：`abandoned` 项作为墓碑保留在 `queue.jsonl`，随审计/队列元数据 90 天清理；`GET /merge-queue?status=abandoned` 可查；**不计入活队 FIFO 位置**，不参与认领/分配/超时扫描；重新提交是一条新队列项，不复用旧 `queueId`。

### 4.3 写入原子性与重启恢复

- **快照类文件**（`members.json`、`refs.json`、`locks.json`）：写 `<name>.tmp` → `renameSync` 覆盖正式文件 → `fsync` 目录句柄；进程崩溃在 rename 前后都不会留下半截正式文件。
- **append-only JSONL**：`appendLine` 写一行后 `fsyncSync(fd)` 再返回；`approvals-consumed.jsonl` 每行强制 fsync（FLEET-SERVER-PLAN.md:179）。
- **恢复流程**（启动 `recoverAll()`）：
  1. 读最新快照类 JSON 载入域模块 `restore(snapshot)`（E2/E3/E4/E6 均有 `restore`）。
  2. 重放对应 JSONL（`replay`），坏行跳过并计数，不抛异常（对齐各模块 `normalize*Row` 容错语义 E2 :261-277）。
  3. 重建审批消费内存集合（§3.11 唯一性）。
  3a. 重建队列 `escalated` 项的超时计时基准：`escalated_at_ms` 取自落盘记录，重启后超时扫描以该时刻为起点，**不漂移、不从重启时刻重算**；重启前已超 `escalated_retention_hours` 的项在恢复后首次扫描即转 `abandoned`。
  4. 恢复完成才 `listen()`；任一必需文件损坏到无法重建 → 退出码 3（§3.1）。

**"30 s 内状态完整"的可断言定义**：

- 判据 A（数据完整）：重启前最后一次成功写入对应的可观测状态（锁持有者、ref head、队列项状态、评审裁决、已消费审批集合、证据条目），重启后通过对应 GET 能读到同一份值。
- 判据 B（时间预算）：从进程 `listen()` 前的 `recoverAll()` 开始计时，到 `start()`  resolve；本机 19 台 × 0.6 MB/天规模（FLEET-SERVER-PLAN.md:187）下恢复耗时应 < 30 s；测试用 `Date.now()` 包裹 `recoverAll()` 断言 `< 30_000 ms`。
- 判据 C（RPO≈0）：重启前 `fsync` 落盘的行，重启后必须可重放出来；未 fsync 的在途写不承诺。

### 4.4 快照触发与保留（D2）

- 触发条件：① 进程收到 SIGTERM/SIGINT 优雅关闭；② 每 N 次写操作（默认 500 次，可配）增量落一次快照；③ 启动恢复完成后可选做一次基线快照。
- 保留份数：日备保留 7 份、周备保留 4 份（对齐 FLEET-SERVER-PLAN.md:127 "7 天日备 + 4 周周备"）；超期在下次快照任务时清理。
- 不做异地副本、不上传对象存储（D2）。

### 4.5 迁移与回滚

- **迁移**：本包为新目录、新格式；无老数据兼容义务。读兼容：域模块 `restore` 接受内部 `projectId` 与线上 `project_id` 两种拼写（E2 :70-72 已有此容错），新写盘统一用线上拼写。一次性重写：不需要。直接判废：不适用。
- **回滚**：撤销本包后，`<stateDir>` 内文件保留；老版本 relay 不读这些目录，互不影响。`members.json` 内公钥在 relay 侧另有登记，删除 collab 目录不影响 relay 既有配对。

---

## 5. 负向断言（缺一条不算完成）

> 下列命令在仓库根 `E:\DB\W2M` 下可直接粘贴运行；node 路径按任务环境 `D:\DSH\resources\runtime\primary-runtime\dependencies\node\bin\node.exe`。断言检查的是"越线的东西不存在"。

| # | 断言 | 检查方式（可执行命令 / node 片段） | 通过判据 |
| --- | --- | --- | --- |
| N1 | relay 全部路由在 collab 上逐个 404（清单见 §2.1 全 86 条；`:id` 占位替换为 `p1`/`rv-000001`/`q-000001`/`m-1`） | 启动 collab 测试实例后，对 §2.1 表内每条路径、用其 relay 登记方法（未登记方法再补一轮 GET）发请求；PowerShell 循环：`$paths = @('/v1/task','/v1/pair','/v1/devices','/v1/heartbeat','/v1/result','/v1/stream','/v1/peer/announce','/v1/fleet/messages','/v1/remote/frame','/v1/cluster/ping','/v1/turn-credentials','/v1/projects/abc/locks'); foreach ($p in $paths) { foreach ($m in @('GET','POST','PUT','DELETE')) { $r = Invoke-WebRequest -Uri "http://127.0.0.1:8800$p" -SkipHttpErrorCheck -Method $m; if ($r.StatusCode -ne 404) { "LEAK $m $p -> $($r.StatusCode)" } } }` | 无 `LEAK` 输出；每条路径每种方法状态码均为 404，body `code: NOT_FOUND`；不返回 401/403/405 泄露路由存在 |
| N2 | `/metrics` 从非回环地址不可达 | 在另一台机/非回环网卡地址请求：`Invoke-WebRequest -Uri "http://<本机内网IP>:8800/metrics" -SkipHttpErrorCheck`；node 片段：`const srv = app.httpServer; // 装配后取 remoteAddress 非 127.0.0.1/::1 的连接，断言走 404 分支` | 非回环请求 404；回环 `127.0.0.1:8800/metrics` 200 且 `content-type` 为 Prometheus 文本 |
| N3 | `/healthz` 响应体不含路径/配置/机器名 | `$h = Invoke-RestMethod http://127.0.0.1:8800/healthz; ($h | ConvertTo-Json -Depth 5) -notmatch '/var/lib|/v1/|relay_id|base_path|operator|signing|persistence|\.json'` | 布尔为 `True`；body 仅含 `ok/degraded/uptime_ms/time` |
| N4 | 锁文件内不含用户正文 | 启动后获取/释放一把锁，检查落盘：`Select-String -Path "$env:W2M_TEST_STATE\projects\*\locks.json" -Pattern 'stdout|stderr|diff --git|base64|BEGIN PRIVATE KEY'`；node 片段：`const rows = store.replay('projects/x/locks.json'); JSON.stringify(rows).match(/patch|diff|blob|stdout/) === null` | 无命中；锁记录只有标识符/目标/持有者/租约时间 |
| N5 | 队列文件不含 patch 字节 | 入队一条后：`Select-String -Path "$env:W2M_TEST_STATE\projects\*\queue.jsonl" -Pattern 'diff --git|^@@|patch_text'`；`JSON.stringify(queueItems).includes('patch') === false` | 无命中；队列项只含 sha256/base_commit/head_commit/状态 |
| N6 | 服务端磁盘搜不到秘密/私钥 | `Get-ChildItem -Recurse -File "$env:W2M_TEST_STATE" | Select-String -Pattern 'BEGIN PRIVATE KEY|device_token|fleet_key|secret\s*[:=]'` | 无命中（`public_key` 字段除外，公钥非秘密） |
| N7 | 未登记公钥 / 缺签名请求被拒 | node 片段：构造缺 `X-W2M-Sig` 的 POST；断言 `401` + `code: UNAUTHORIZED`；带错误签名断言 `401 SIGNATURE_INVALID` | 两类均 401，不改变任何状态 |
| N8 | 限流超限返回 429 且带 Retry-After | node 片段：同一 `machine_id` 连发 121 次写（或 601 次读）；断言第 121/601 次 `429`、`code: RATE_LIMITED`、响应头 `Retry-After` 为正整数 | 超限即 429；窗口内后续请求持续 429 |
| N9 | 低版本客户端被门禁拒绝 | 带 `X-W2M-Client-Version: 3.8.9` 写请求；断言 `403 CLIENT_VERSION_TOO_OLD`，body 回传 `min_client_version` | 拒绝且不写盘；读 `/v1/meta` 可拿到阈值 |
| N10 | 不进集群/不写 relay 拓扑 | 检查进程参数与日志：`w2m-collab` 启动项无 `--cluster-peers`、无 `--cluster-secret`、无 `rabbitUrl`；node 片段：`app` 构造函数不接收 peers 字段；`'cluster' in app === false` | 启动帮助文本无集群参数；运行期不向任何 peer 发同步请求 |
| N11 | 审批重复消费恰好一次 | 两机并发/顺序两次 `POST /v1/plans/:sha/consume`；node 片段：第一次 `ok:true`，第二次 `409 APPROVAL_ALREADY_USED`；重读 `approvals-consumed.jsonl` 只有一行 | 恰好一次落盘；第二次不产生新行 |
| N12 | 数据面键被拒 | 请求体含 `{ stdout: 'x' }` / `{ blob: {...} }`；断言 `422 FORBIDDEN_DATA_KEY` | 不落盘、不审计正文 |
| N13 | `escalated` 项不能被自动认领 | 队列项处于 `escalated`；node 片段：`POST .../merge-queue/:id/claim`；断言响应**不是** 200，状态码 `409`、`code: ESCALATED_CANNOT_CLAIM`；再对 `abandoned` 项 claim 断言 `409 ABANDONED_MUST_RESUBMIT` | 两次认领均被拒；队列项状态不变；`queue.jsonl` 不新增迁移行 |
| N14 | 窗口外重放按新操作处理，由自然键拒绝 | 先用 `op_id=op-1` 入队一条（记下自然键 K）；把去重条目 TTL 人为拨到过期（测试桩把 `expireAtMs` 置为过去）；node 片段：同一 `machine_id + op-1`、带**相同自然键**第二次 POST；断言 `409`、`code: DUPLICATE_QUEUE_ENTRY`（对应域自然键码）；重读业务文件记录数与首次一致，无第二条；断言响应 body **不含** `REPLAY_EXPIRED`，也不含任何表示"曾经来过"的去重码 | 不产生重复业务记录；去重表未为本轮写新条目；服务端不假装保有已丢失的记忆 |
| N15 | `NO_EXECUTOR` 入队前拒绝、磁盘无新项 | 项目策略 `merge_executor=fixed` 且 `fixed_executor` 为空；node 片段：`POST /merge-queue`；断言 `409 NO_EXECUTOR`；检查 `queue.jsonl` 无新行、FIFO 位置未占用 | 服务端不产生队列项；不回退到任意在线成员认领 |

> 不适用项：本包不适用"聊天正文落盘""SSE 扇出""TURN 凭证"断言——这些面本包不实现（§1 明确不做）。

---

## 6. 测试用例表

> 每行可写成一个 `node --test` 用例；运行方式对齐 COLLAB-DEV-PLAN.md:156：`node --test --test-force-exit --test-concurrency=1 <新增套件>`。
>
> 签名相关用例约束：凡涉及基准串 / body 摘要 / 空 body 摘要期望值的断言，一律以 W1 `canonicalRequestString`（`src/relay/auth/signature.mjs`）的输出为准；collab 测试套件内不得固化独立拼出的基准串或裸 `sha256` 摘要期望值。T5/N7 只断言拒绝码，不比对基准串。

| # | 用例名 | 前置状态 | 动作 | 期望（精确到 code / 状态码 / 文件是否存在） | 守护断言# |
| --- | --- | --- | --- | --- | --- |
| T1 | meta 形状正确 | 服务启动 | `GET /v1/meta` | 200；`api_version==='1'`；`min_client_version==='3.9.3'`；`features` 为 §3.8 枚举子集 | N9 |
| T2 | healthz 只出计数 | 服务启动 | `GET /healthz` | 200；body 键集合 ⊆ `{ok,degraded,uptime_ms,time}`；无路径/配置字段 | N3 |
| T3 | status 不含拓扑 | 服务启动 | `GET /status` | 200；含 `status/version/api_version/maintenance_until/started_at`；无机器名/成员清单 | N3 |
| T4 | 无签名写锁被拒 | 已登记一台机 | 不带签名头 `POST /v1/projects/p1/locks` | 401 `UNAUTHORIZED`；`locks.json` 不存在或无新行 | N7 |
| T5 | 签名无效被拒 | 已登记一台机 | 带错误 `X-W2M-Sig` 写请求 | 401 `SIGNATURE_INVALID`；状态不变 | N7 |
| T6 | nonce 重放被拒 | 同一 nonce 第二次请求 | 重放首包 | 401 `NONCE_REPLAYED` | N7 |
| T7 | 时钟偏移超限被拒 | `X-W2M-Ts` 超前 121 s | 发签名写请求 | 401 `CLOCK_SKEW` | N7 |
| T8 | 并发抢锁一胜一拒 | 项目 `p1`，机器 A、B 均登记 | 两机同时 `POST /v1/projects/p1/locks` 同 `{kind:'branch', target:{branch:'main'}}` | 恰好一方 `200 ok:true`；另一方 `409 LOCK_HELD`，响应带 `holder/lock_id/expires_at`；`locks.json` 只有一条 held 记录 | N1,N4 |
| T9 | 锁续租成功 | A 持锁 | `POST .../locks/:id/renew` | 200；`renewed_at` 更新，`expires_at` 后移 | N4 |
| T10 | 非持有者释放被拒 | A 持锁，B 释放 | `DELETE .../locks/:id` | 409 `LOCK_NOT_OWNER`；锁仍 held | N4 |
| T11 | 锁租约过期可接手 | 锁 `expires_at_ms` 已过 | B 获取同目标锁 | 200 成功；旧锁事件记 `lock.expired` | N4 |
| T12 | 评审创建与裁决 | 项目成员就绪 | `POST /reviews` → `POST /reviews/:id/decisions` approve | 201 → 200；review `approved`；`reviews.jsonl` 有两条记录 | N5 |
| T13 | 评审自检拒绝 | 请求者在 reviewers 内 | `POST /reviews` 未带 `allow_self_review` | 403 `REVIEW_SELF_NOT_ALLOWED` | — |
| T14 | 队列入队只存摘要 | 评审门禁通过 | `POST /merge-queue` 带 `patch_sha256/base_commit` | 200；`queue.jsonl` 行内无 `patch/diff/bytes` 键 | N5 |
| T15 | 完成合并推进 ref | 队列项 queued | `POST .../complete {outcome:'merged', head_commit}` | 200；`refs.json` head 推进；再次 claim `MERGE_ITEM_ALREADY_SETTLED` | N5 |
| T16 | **重启后状态完整** | 写入：1 把活锁、1 条 ref head、1 个已入队项、1 条已消费审批；记录重启前观测值 `before` | 关闭进程 → 重新 `createStore` + `recoverAll()` → 启动服务 | 重启后对应 GET 与 `before` 逐项相等；`recoverAll()` 耗时 `< 30_000 ms`；审批重复消费仍 `APPROVAL_ALREADY_USED` | N11, §4.3 |
| T17 | 审批单次消费并发唯一 | 同一 `approval_sha256` | 两路并发 `POST /v1/plans/:sha/consume` | 一路 `200 ok:true`；另一路 `409 APPROVAL_ALREADY_USED`；`approvals-consumed.jsonl` 恰一行 | N11 |
| T18 | 写限流 120/min | 同一 `machine_id` | 连发 120 次写后第 121 次 | 前 120 次通过；第 121 次 `429 RATE_LIMITED`，头 `Retry-After` > 0 | N8 |
| T19 | 读限流 600/min | 同一 `machine_id` | 连发 600 次读后第 601 次 | 第 601 次 `429 RATE_LIMITED` | N8 |
| T20 | 低版本客户端门禁 | 客户端版本头 `3.8.9` | 任一写请求 | 403 `CLIENT_VERSION_TOO_OLD`；body 含 `min_client_version` | N9 |
| T21 | 数据面字段被拒 | 任意写接口 | body 带 `stdout`/`blob`/`patch` 键 | 422 `FORBIDDEN_DATA_KEY`；不落盘 | N12 |
| T22 | 事件摘要超长拒绝 | 房间事件 | `summary` 257 B | 422 `EVENT_SUMMARY_TOO_LONG`；不截断、无事件行 | N4 |
| T23 | 影子模式只读 | `--shadow` 启动 | 任意 POST/PUT/DELETE | 503 `SHADOW_MODE_READ_ONLY`；GET 正常；无写盘 | N10 |
| T24 | 版本/拓扑隔离 | 服务启动 | 遍历 §2.1 relay 路径抽样 12 条 | 全部 404 `NOT_FOUND` | N1 |
| T25 | 审计链可校验 | 若干写操作后 | `audit.verify()` | `ok:true`；断链注入一行篡改后 `ok:false` + `AUDIT_CHAIN_BROKEN`/`AUDIT_ENTRY_TAMPERED` | N6 |
| T26 | 快照落盘与保留 | 触发快照任务 | 检查 `snapshots/` 目录 | 快照文件存在；超出 7 日备/4 周备的旧份被清理 | §4.4 |
| T27 | `escalated` 超时转 `abandoned` 并释放位置 | 队列项 `escalated`，`escalated_at_ms` 拨到 25 h 前 | 跑一次超时扫描 | 项状态 `abandoned`，写 `abandoned_at_ms`；原 FIFO 位置释放；后续 `claim`/`assign` 均被拒（N13）；`queue.jsonl` 有迁移行 | N13 |
| T28 | `operator_assign` 回原 FIFO 位置不插队 | 队列原有 queued 项 A、B；项 C 进入 `escalated`；operator 指定新执行者 | `POST .../queue/:C/assign {executor}` | 200；C 回到**原 FIFO 位置**（排在 A、B 之后/原序，不插到队首）；状态 `queued`；`assigned_by` 为 operator | §3.11 |
| T29 | `NO_EXECUTOR` 不入队、磁盘无新项 | 策略 `fixed` 且 `fixed_executor` 为空 | `POST /merge-queue` | `409 NO_EXECUTOR`；`queue.jsonl` 无新行；GET 队列不含该项；不出现任意成员被自动认领 | N15 |
| T30 | 窗口内同 `op_id` 幂等返回 | 已用 `op_id=op-x` 成功写一条 | 同 `machine_id + op-x` 重放 | 第二次返回首次结果，`deduped:true`；业务记录仍一条；去重表命中同一 `entry` | N14 |
| T31 | 窗口外重放视为新操作，自然键拒绝 | `op_id=op-y` 条目已过期/被淘汰；同自然键再次入队 | 不命中去重表、按新操作执行；`409 DUPLICATE_QUEUE_ENTRY`；业务文件无第二条记录；响应无 `REPLAY_EXPIRED` | N14 |
| T32 | 重启后去重表与 `escalated` 基准不漂移 | 重启前：一条 `escalated` 项（记录 `escalated_at_ms`）、一条去重条目 | 关闭 → `recoverAll()` → 起服 | `escalated_at_ms` 与重启前一致；超时扫描剩余时长按原基准计算；去重表清空（重启不保留），不报错；审批消费集合仍重建成功 | §3.5.1, §4.3 |
| T33 | 重启后同 op_id 重放不命中去重表 | 重启前用 `op_id=op-z` 成功写一条（记下自然键） | 关闭 → 起服；同 `machine_id + op-z`、带相同自然键重放 | 响应**不是** `deduped:true`；去重表已清空，走域自然键判定：队列 `409 DUPLICATE_QUEUE_ENTRY`（锁域 `LOCK_HELD` / 房间域 `DUPLICATE_ROOM_EVENT`）；业务记录不产生第二条 | N14, §3.5.1 |

---

## 7. 与其它包的接口

| 对端包 | 我依赖它什么 | 它依赖我什么 | 谁先落地 | 未落地时的降级行为 |
| --- | --- | --- | --- | --- |
| W1 服务端身份链（`src/relay/auth/signature.mjs`、`envelope.mjs`，COLLAB-DEV-PLAN.md:40） | 复用其 `canonicalRequestString` 基准串构造、body 摘要、Ed25519 验签、nonce 滑窗、时钟偏移判定；collab `auth.mjs` 只做中间件适配，不自己拼串、不自己算摘要、不另起签名格式 | W1 不依赖 collab | W1 先行；W4 阶段 B 先用本地 stub 验签接口签名对齐 | W1 未落地：`createAuthMiddleware` 以 `principal=anonymous` 运行，所有写接口返回 `501 AUTH_NOT_READY`；审计 `actor.kind='anonymous'` 标记；不放开任何写 |
| W2 红线执行层（`src/util/redline-core.mjs`、`redline-guard.mjs`） | 复用 `FORBIDDEN_DATA_KEYS`、`MAX_CONTROL_BYTES` 常量与字段扫描思路（E11） | W2 不依赖 collab | 并行 | 红线表缺失时，collab 内联同一份常量副本并在注释标注来源；不阻塞装配 |
| W5 合并执行分离（`bin/w2m-merge-agent.mjs`、`merge-worker-service` 降级） | W4 提供队列台账、状态机、`operator_assign` 路由、`escalated` 超时扫描、持久化；W5 成员机只消费 `queued/claimed` 项并回传 `complete` 结果 | W5 执行侧回调 collab `/complete`；不维护队列状态机、不改队列状态、不跑超时扫描 | W4 先行，W5 后接 | W5 未落地：队列可入队/认领，`complete` 可被 operator 手动结算；不影响锁/评审/引用面 |
| relay 既有域模块（E2-E6、E9） | 复用纯域模块的状态机、错误码、`snapshot/restore`；不 import `server.mjs` 路由表 | relay 不读 collab 目录 | 并行（只读引用其导出面） | 域模块若被 3.9.3 修改，以其当前导出签名为准；collab 只依赖方法名与返回 `{ok,code}` 形状 |
| W6 部署包（`deploy/collab/**`） | 提供 systemd 单元、nginx 站点、快照 cron、runbook；collab 进程只暴露 8800 回环 | W6 不依赖 collab 内部实现 | W4 先行 | 部署未完成不影响单测与本地 `--state` 跑通 |
| 客户端（成员机） | 服务端定义幂等键语义（§3.11、§7 末）；服务不可达时客户端 outbox 重放 | 客户端不在本包交付 | — | 服务不可达：客户端读用最近缓存（5 min TTL + `stale` 标记，FLEET-SERVER-PLAN.md:123）；写进本地 outbox，**禁止乐观加锁** |

**幂等键语义（服务端定义，供客户端 outbox 对齐；D8 已决，细则见 §3.5.1）**：

- 每个写操作在客户端生成 `op_id`（UUIDv4），随请求体 `idempotency_key` 上送；服务端在去重窗口内对同一 `machine_id + op_id` 的重放回放首次结果（响应带 `deduped:true`），不二次改变状态。
- 去重窗口：**24 h 或 1 万条，先到者为准**；去重表为进程内内存态，重启清空（§3.5.1）。窗口内命中返回首次结果；**窗口外或重启后表不命中，请求按新操作处理**，重复性由域自然唯一键拒绝（队列 `DUPLICATE_QUEUE_ENTRY` / 锁 `LOCK_HELD` / 房间事件 `DUPLICATE_ROOM_EVENT` / 审批 `APPROVAL_ALREADY_USED`）；不存在 `REPLAY_EXPIRED` 类"曾经来过"的判定。
- 重放顺序：客户端按 outbox 文件顺序串行重放；服务端不保证乱序重放成功。
- outbox 本地路径（客户端契约，服务端不读写）：`~/.w2m/collab-outbox.jsonl`；每行 `{op_id, method, path, body, signed_headers, enqueued_at}`（FLEET-SERVER-PLAN.md:129）。

---

## 8. 风险与停止条件

| 风险 | 触发信号（可观测） | 处置 |
| --- | --- | --- |
| 与 3.9.3 改动集碰撞 | `git status --porcelain` 出现本 Agent 未写的 `src/`/`test/` 文件；或阶段 C 需要改 `server.mjs/state.mjs/report.mjs` 时这三处仍非干净 | 立即停手、不重试；按 COLLAB-DEV-PLAN.md:139-149 机械判据确认 3.9.3 有提交且目标文件干净后再做最小增量 diff；本包阶段 B 新文件不受影响 |
| 误复用 relay 执行面（`merge-queue.mjs` 带 patch / git 调用） | 代码引用 `createMergeQueue`/`apply`/`defaultGit`；队列落盘出现 `patch` 字段 | 改为只用 `project-refs.mjs` 台账；评审套件 N5 必须通过 |
| 审批唯一性在并发下被打破 | 压测中同一审批出现两条 consumed 记录，或两次都返回成功 | 回到 §3.11：临界区保持全程同步、内存集合与 JSONL 双写；不得引入跨文件锁假设 |
| 重启恢复超时 / 状态丢行 | T16 恢复耗时 ≥30 s；重启前后状态比对不一致 | 先查快照触发频率与 JSONL 体量；超大项目加分页/压缩；RPO 不满足时追加 fsync 策略复核 |
| `/metrics` 意外外网可达 | 非回环请求拿到 200 指标文本；N2 失败 | 装配层回环检查前置到路由匹配之前；补 `remoteAddress` 白名单测试 |
| 域模块导出面被上游改动 | 单测 import 失败 / 返回形状与 E2-E6 证据不符 | 暂停 W4 接线，核对 3.9.3 提交后的导出签名；不反向改上游域模块 |
| 单点不可用导致协作阻塞 | `/healthz` 503、客户端 outbox 积压增长 | 属 D2 已知代价；按 FLEET-SERVER-PLAN.md:275 快照 + `collabUrl` 可切；不临时加异地副本 |
| D6 `escalated` 闸门（已决） | 需求被改成"系统自动把 escalated 项改派给在线成员"；或超时扫描未把超 24 h 项转 `abandoned` | 落点：§3.11 队列状态机 + `app.mjs` 超时扫描；`escalated → queued` 只能经 operator `assign`；`escalated → claimed` 显式禁止（N13/T27）；超时基准取落盘 `escalated_at_ms`，重启不漂移（T32） |
| D7 执行者回退与 `NO_EXECUTOR`（已决） | 出现"无指定执行者时任意在线成员认领"；或 `NO_EXECUTOR` 仍落了队列项 | 落点：§3.11 执行者解析 + §4.1；`submitter` 不可用回退 `fixed_executor`，未配置则入队前 `409 NO_EXECUTOR`，磁盘无新项（N15/T29）；禁止任意成员认领兜底 |
| D8 幂等去重（已决） | **误把内存去重表当作唯一性来源**；窗口外/重启后重放产生第二条业务记录；或把去重表持久化导致重启后陈旧命中 | 落点：§3.5.1；去重表只做窗口内短路优化、不落盘、FIFO 淘汰；唯一性来源是各域自然键 + `approvals-consumed.jsonl`；窗口外按新操作执行，由自然键 `DUPLICATE_QUEUE_ENTRY` / `LOCK_HELD` / `DUPLICATE_ROOM_EVENT` 拒绝（N14/T31/T33） |

---

## 9. 工作量与拆分建议

### 9.1 人日估算（拆分到 0.5 人日；对齐 COLLAB-DEV-PLAN.md:75 W4 = 5 人日）

| 子项 | 人日 |
| --- | --- |
| 装配 + 进程入口 + 启动参数/退出码（§3.1-3.2） | 0.5 |
| 路由分发 + 认证中间件适配 + 版本门禁（§3.3-3.4, §3.8） | 0.75 |
| 持久化 store + 快照/恢复（§3.6, §4） | 1.0 |
| 限流 + 审计链 + 清理任务（§3.5, §3.7） | 0.75 |
| 域 handler：锁/房间/引用/评审（§3.11 前四组） | 1.0 |
| 域 handler：队列/审批/对账/证据/注册表（§3.11 后五组） | 0.75 |
| 负向断言 + 测试表 T1-T33 落地 | 0.25 |
| 合计 | **5.0** |

### 9.2 建议提交切分（按依赖排序）

1. `feat(collab): 进程入口与启动契约（app/boot 参数/退出码）`
2. `feat(collab): store 持久化层与快照恢复`
3. `feat(collab): 认证适配、版本门禁、限流、审计链`
4. `feat(collab): 锁/房间/引用/评审 handler`
5. `feat(collab): 队列/审批消费/对账/证据/注册表 handler`
6. `test(collab): 负向断言与重启/并发/拒绝用例`

### 9.3 新增 vs 被占用文件

**阶段 B 可立即动手（全为新增文件，不碰冲突面）**：

- `bin/w2m-collab.mjs`
- `src/collab/app.mjs`
- `src/collab/routes.mjs`
- `src/collab/auth.mjs`
- `src/collab/store.mjs`
- `src/collab/ratelimit.mjs`
- `src/collab/idempotency.mjs`
- `src/collab/audit.mjs`
- `src/collab/meta.mjs`
- `src/collab/http-util.mjs`
- `src/collab/handlers/locks.mjs`
- `src/collab/handlers/room.mjs`
- `src/collab/handlers/refs.mjs`
- `src/collab/handlers/reviews.mjs`
- `src/collab/handlers/queue.mjs`
- `src/collab/handlers/policy.mjs`
- `src/collab/handlers/approvals.mjs`
- `src/collab/handlers/reconcile.mjs`
- `src/collab/handlers/evidence.mjs`
- `src/collab/handlers/registry.mjs`
- 对应新增测试套件（`test/collab-*.test.mjs`，阶段 B 末补）

**阶段 C 才需要的被占用文件**：本包 W4 自身**不改动**任何 `src/relay/` 现存文件。唯一接缝依赖：W1 的 `src/relay/auth/signature.mjs`、`src/relay/auth/envelope.mjs` 属 W1 新增件；若 W1 延后，W4 先用 stub（§7 降级行为），不反向修改 W1 文件。`src/relay/server.mjs`、`src/relay/state.mjs`、`src/relay/report.mjs` 即使阶段 C 也不在 W4 改动清单内（3.9.3 占用，COLLAB-DEV-PLAN.md:115）。

### 9.4 越界需求核查（必须改 relay 才能做到的事项）

- 本规格范围内**未发现**必须修改 relay 现存代码才能满足 W4 目标的需求。
- 需注意：relay 侧既有项目对象/房间/队列路由（§2.1 清单）在 relay 进程内继续服务；collab 不接管、不复制。若后续产品要求"collab 与 relay 项目数据互通/互相订阅事件"，则属于跨进程同步改造，超出 W4 边界，需单独立项并评估 cluster-sync 改动——当前不实现。
