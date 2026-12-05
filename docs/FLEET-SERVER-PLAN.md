# 联合舰队协作服务器（非 Relay）：功能边界、技术框架与开发计划

> 2026-12-04 修订 ｜ 目标机 
>
> `43.166.20.228`
>
> （Debian 12 / 2C2G / 50G SSD / 30 Mbps / 1024 GB 月）
> **来源与口径**
>
> ：目标机的 IP、规格、实例信息由用户在本轮对话直接提供，非仓库来源；端口探测为 2026-12-04 本机只读探测（22 开、80/443/8787 无服务）。架构判断来自仓库静态分析。本文是
>
> **运维 / 部署提案**
>
> ，架构审计结论以同目录 
>
> `AUDIT-3.9.3-FLEET-ARCHITECTURE.md`
>
>  为准。
> **前提更正**
>
> ：本机不承担任何 relay 职责。配对、准入、在线目录、任务与租约、信令由既有三台 relay 负责。**STUN（`3478/udp`）与 TURN 属本机协作面**（P2P 支撑，2026-12-04 由用户界定）；TURN 只允许承载控制元数据，**用户数据仍一律禁止**，见 §7.2、D12、D14。

## 0. 结论

三台 relay 解决 "机器怎么找到彼此、任务怎么发下去"；这台解决 "多台机器怎么不打架地一起改同一个东西"，并且是**舰队公共服务**—— 所有成员长期依赖它，不能当成一次性协调脚本。

它只存**协调元数据**：谁持有哪把写锁、分支头在哪、评审结论是什么、合并队列堵在哪、这份计划与审批是否已被消费、验证证据的摘要、复盘的共享规则。它**不存代码、不存 patch、不存产物、不存密钥**，也不执行合并与测试。

按这条边界对账，现有实现有 **3 处必须改**、**2 处必须裁**：



| 现状                                                                   | 冲突                                     |
| -------------------------------------------------------------------- | -------------------------------------- |
| `merge-worker-service.mjs` 要求服务端有 `repoDir`、`patchDir`、`testCommand` | 服务端要落仓库镜像 + patch 字节 + 跑测试 = 存内容 + 用算力 |
| `merge-queue.mjs` 的队列项在内存里带着 `patch` 全文                              | 队列只需 sha 与文件清单                         |
| `project-room.mjs` 的 artifact /decision/memory 事件带 `summary`         | summary 是用户内容，需限长或改 digest             |
| `plan-store.mjs` 用本地 `O_EXCL` 保证 "一次审批只派发一次"                         | 跨机不成立，必须上移中心裁决                         |
| `teams/evolution.mjs` 的 prompt 候选正文                                  | 只该存 hash + 指标                          |



***

## 1. 职责切分



| 平面      | 谁负责            | 承载                                                                                             | 本机       |
| ------- | -------------- | ---------------------------------------------------------------------------------------------- | -------- |
| 会合 / 控制 | **既有三台 relay** | 配对、准入、roster/presence、`/v1/task`、lease、result、SSE、signaling `:8790`、relay 集群同步；STUN `3478/udp` 两边都有，本机只做无状态反射（D12） | 除 STUN 外**一律不做** |
| 数据      | 成员机之间          | 代码、patch、产物、截图、日志、会话正文                                                                         | **不碰**   |
| 协作      | **本机**         | 锁、引用、评审、合并队列、计划与审批消费、对账、证据索引                                                                   | 唯一权威     |

这台机**不进** `--cluster-peers`，**不写**进任何 `rabbitUrl`，也不跑 `w2m-localside`。对外只有一条入口：`https://fleet.geefish.cn`。



***

## 2. 本机承担的功能（按 "不中心化就会错" 排序）



| 编号      | 功能                    | 为什么必须有一个中心                             | 存什么                                                                                     | 不存什么                     |
| ------- | --------------------- | -------------------------------------- | --------------------------------------------------------------------------------------- | ------------------------ |
| **C1**  | 写锁（branch /file）      | 两个 agent 同时改同一文件时，先吵架再冲突，成本差一个数量级      | `{project, kind, target, holder, lease_until, revision}`                                | 文件内容                     |
| **C2**  | 项目房间（有序事件）            | 所有人必须看到同一顺序的 "发生了什么"                   | `{seq, at, actor, kind, digest, summary≤256B}`                                          | artifact / 决策 /memory 正文 |
| **C3**  | 分支引用                  | 分支头是合并的基线，不能各机各说一套                     | `{branch, head_commit, base_commit, updated_by}`                                        | 提交内容                     |
| **C4**  | 评审与裁决                 | 同一份 patch 的结论要能被所有机器引用                 | `{review_id, target_sha, verdict, reviewer, reasons≤512B}`                              | diff 正文                  |
| **C5**  | 合并队列 + 合并槽            | 一个 `project+branch` 同时只能有一个合并者         | `{queue_id, patch_sha256, changed_files[], base_commit, submitter, executor, state}`    | **patch 字节**             |
| **C6**  | 联合计划注册表 + 审批单次消费      | "同一份 Ed25519 审批只能派发一次" 是分布式唯一性，客户端做不出来 | `{plan_sha256, approver, approval_sha256, consumed_at, consumed_by}`                    | 计划正文、审批签名原文              |
| **C7**  | 对账 claims + 复盘共享规则    | 共享规则要 ≥2 台独立确认才成立，确认集合必须唯一             | `{claim_id, machine, scope, digest, verdict}`、`{rule_id, confirmations[], promoted_at}` | 复盘正文                     |
| **C8**  | 技能 / 模板 /schema/ 预设分发 | 版本一漂移，各机门禁就不同                          | registry 元数据 + 内容 sha + 版本                                                              | 用户数据                     |
| **C9**  | 验证证据索引                | "哪个 commit 在哪台机上跑过什么" 必须可查             | `{commit, suite, machine, started_at, result, counts, evidence_sha}`                    | 日志正文                     |
| **C10** | 协作面板与状态页              | 谁在改什么、锁在谁手上、队列堵在哪                      | 上述状态的投影                                                                                 | ——                       |

**C10 的 presence 从 relay 读，不自己维护**：relay 已经有 roster 与 heartbeat，这台再存一份就是第二个真相源。

现有落点（多数模块已写好，缺的是 "只挂协作域" 的入口与持久化）：`src/relay/project-locks.mjs`、`project-room.mjs`、`project-refs.mjs`、`project-reviews.mjs`、`project-notifications.mjs`、`merge-queue.mjs`、`src/plugin/joint-dev/plan-store.mjs`、`src/plugin/teams/skill-registry.mjs`、`docs/schemas/*`。



***

## 3. 本机明确不承担



| 不做                                       | 原因                    |
| ---------------------------------------- | --------------------- |
| 配对 / 准入 /roster/task /lease/result / SSE | 三台 relay 已有，重复即分裂     |
| WebRTC 信令                                  | 信令归 relay。**STUN / TURN 归本机协作面**：STUN 只答反射；TURN 只准承载控制元数据（指令/状态/计数/哈希/错误码/机器标识），**不承载用户数据**，见 D12 / D14 |
| 合并执行（`git apply` + 测试）                   | 需要仓库与算力，且 patch 是用户数据 |
| 代码索引 / RAG 语料 / 聊天记录 / 共享记忆正文            | 内容型数据，一律不落            |
| 产物、截图、日志、stdout                          | 数据面                   |
| 任何密钥、口令、私钥、fleetKey                      | 红线                    |

### 3.1 数据面开关口径（D9 / D10 已决）

| 开关 | 默认 | 取值 | 行为 |
| --- | --- | --- | --- |
| 聊天密文 | **`off`** | `off` / `memory-only` / `exempt` | `off`：不落盘、不跨 relay 同步，启动时不创建 `chat/replication.jsonl`（磁盘上该文件不存在，不是 0 字节）；`memory-only`：只在在线连接的内存里转发，进程退出即消失；`exempt`：保留落盘 + 跨 relay 同步，**需书面豁免，默认永不启用** |
| `/v1/remote/frame` | **关闭** | `--allow-remote-frame` | 关闭时返回 **404**（不是 403）——403 等于承认"这里有路由"，404 不泄露存在性。开启后仍只转 100 KiB 密文、15 s TTL |

两条实施约束：**缺省即最严**（不写配置就是 `off` / 关闭，不允许"忘了配所以开着"）；**配置里不得出现把 `exempt` 当默认值的模板**，示例配置只能写 `off`。



***

## 4. 红线对账（协作面）



| 编号     | 项             | 处置                                                                                                                                    | 人日  |
| ------ | ------------- | ------------------------------------------------------------------------------------------------------------------------------------- | --- |
| **X1** | 合并执行搬到成员机     | `merge-worker-service.mjs` 降级为 "队列与槽的持有者"；执行侧 `w2m-merge-agent` 在成员机跑 `git apply` + `testCommand`，只回报 `head_commit` 与 `result_sha256` | 4   |
| **X2** | 队列不持 patch 全文 | `enqueue` 只收 `patch_sha256 + changed_files + 提交机指针`；`strict` 用 `base_commit` 判定                                                       | 1.5 |
| **X3** | 房间事件去内容       | `summary` 限 256 B，禁 `FORBIDDEN_DATA_KEYS`（沿用 `src/util/redline-core.mjs` 原表）                                                          | 1   |
| **X4** | 审批消费上移        | `plan-store.mjs` 的 `O_EXCL` 语义改为中心 `approvals-consumed.jsonl` 原子追加；本地只留只读缓存                                                           | 2   |
| **X5** | 认证不用 bearer   | 成员用 Ed25519 请求签名，服务端只存公钥；首次登记复用 `join-challenge.mjs` 的一次性挑战。**前置**：`saveDevices()` 当前不写 `public_key`，要先补写盘/读回（见 §7.4、§15-3）        | 3   |
| **X6** | 只走 TLS        | `127.0.0.1:8800` + nginx 443；不对外暴露明文端口                                                                                                | 1   |



***

## 5. 合并执行策略（D1 已决）

**决议**：默认由提交者在自己机器上合并；需要"就那一台机来合"时切 `fixed`，并把那台机写进 `fixed_executor`（它同时是 `submitter` 不可用时的回退）。执行者掉线时队列等它上线再继续。

配置（项目级策略，随项目写入 `projects/<id>/policy.json`）：



| 字段                          | 取值                     | 默认          | 说明                                       |
| --------------------------- | ---------------------- | ----------- | ---------------------------------------- |
| `merge_executor`            | `submitter` \| `fixed` | `submitter` | 谁执行合并                                    |
| `fixed_executor`            | `<machine_id>`         | 空           | `fixed` 策略下的执行者；也是 `submitter` 不可用时的回退   |
| `max_wait_hours`            | 整数                     | `72`        | `waiting_executor` 的等待上限，超限转 `escalated` |
| `escalated_retention_hours` | 整数                     | `24`        | `escalated` 保留队列位置的时长，超时转 `abandoned`    |

状态机：



```
queued ──execute──▶ claimed(lease, 心跳续租) ──▶ merged | conflict | base_mismatch
                      │
                      └─ lease 过期 ──▶ queued（不是失败）
queued ──执行者离线──▶ waiting_executor（不占租约，保留 FIFO 位置）
waiting_executor ──执行者上线──▶ claimed
waiting_executor ──超过 max_wait_hours──▶ escalated（要 operator 决定，不静默换人）
escalated ──operator 指定新执行者──▶ queued（回到原 FIFO 位置，不插队）
escalated ──超过 escalated_retention_hours──▶ abandoned（释放位置，需重新提交）
```

三个关键设计：



1. **"掉线等待" 和 "死锁防护" 分开**：`waiting_executor` 不持租约（所以不会因为心跳缺失被系统判死），但保留队列位置（所以别人不能插队）。这两个属性过去是同一个 lease，必须拆开。

2. `fixed`**&#x20;模式不传 patch 字节**：固定合并机从 **git 远端 fetch 分支**，协作服务器只记 `patch_sha256` 与 `head_commit`。这样 "固定合并机" 不需要服务器中转任何内容。

3. **不静默换执行者**：`escalated` 只告警，换人意味着另一台机得重新拿到内容，必须是 operator 动作。

两个衍生规则（补 D1 的空白）：



1. `escalated`**&#x20;不是终点，是闸门**（D6）：保留位置 24 h 供 operator 处理；超时转 `abandoned` 释放位置，要求重新提交。重新提交时由人指定新执行者，**这不算静默换人** —— 静默换人是系统自己改派，这里是操作员重新下单。这样既不会让一台关机一周的机器把分支永久堵死，也不违反关键设计 3。

2. `submitter`**&#x20;不可用时的回退**（D7）：提交者不在编队、或本机没有仓库时，回退到 `fixed_executor`；没有配置 `fixed_executor` 则拒绝入队并报 `NO_EXECUTOR`，**不做 "任意在线成员认领"** —— 认领要求认领者能拿到正确基线，随意扩大执行者集合等于把内容分发问题塞回服务器。

## 6. 离线、单点与恢复（D2 已决）

**决议**：不做异地副本，单点 + 快照；掉线等待上线后继续。



| 场景          | 行为                                                                                                                                                                                 |
| ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 协作服务不可达     | 读：用最近一次成功响应缓存（5 min TTL，带 `stale` 标记）。写：进本地 outbox（`~/.w2m/collab-outbox.jsonl`，带 `op_id`），服务恢复后重放。服务端去重表**只在进程内**（Map + FIFO 淘汰，24 h 或 1 万条，先到者为准），**不落盘、重启即空**（D11）；重启后的幂等由**自然唯一键**兜底：队列 `(patch_sha256, base_commit, submitter_machine_id)`、锁 `(project, scope, holder)`、房间事件 `(project_id, machine_id, client_seq)`。**没有自然键的写操作不享受跨重启幂等**，客户端不得自动重放，必须先读后写 |
| **不允许**乐观加锁 | 锁只能由中心授予。服务不可达时 "以为拿到了锁" 是最贵的错误，一律拒绝开工                                                                                                                                             |
| 成员机掉线       | 它持有的锁在中心按 lease（默认 30 min）过期；回来继续要重新申请，被别人拿走就显式冲突                                                                                                                                  |
| 协作服务重启      | append-only 重放，30 s 内状态完整；`fsync` 保证 RPO≈0                                                                                                                                         |
| 磁盘 / 误删     | 每日全量快照 `/var/backups/w2m-collab/`，7 天日备 + 4 周周备                                                                                                                                    |

可用性预算：单点意味着 99.5%/ 月 ≈ 3.6 小时停机额度，计划内维护（升级）计入其中，提前在状态页公告。

## 7. 技术框架

### 7.1 进程与入口

新增 `bin/w2m-collab.mjs`：只挂协作域，复用 `project-*` / `merge-queue` / `skill-registry` 这些**纯域模块**（本来就是 "无网络、状态注入" 的设计），**不复用** `src/relay/server.mjs` 的 relay 路由。同一份代码库、同一套测试、两个入口。



```
w2m-collab --host 127.0.0.1 --port 8800 --state /var/lib/w2m/collab \
           --operator-pubkey <pem> --public-url https://fleet.geefish.cn
```

### 7.2 端口



| 端口   | 协议  | 暴露      | 角色                           |
| ---- | --- | ------- | ---------------------------- |
| 443  | tcp | 公网      | nginx TLS → `127.0.0.1:8800` |
| 8800 | tcp | **仅回环** | 协作服务                         |
| 80   | tcp | 公网      | ACME 校验 + 301 → 443          |
| 22   | tcp | 公网      | 仅密钥、禁密码（已生效）；fail2ban 待装      |
| 3478 | udp | 公网      | **STUN only**（coturn，`no-udp-relay` + 无 TCP/TLS/DTLS，见下） |

不开放：8787、8790、任何数据面端口。49152–65535 当前零监听；若按 D14 部署 TURN，只放开受配额约束的中继段，且必须同时满足：`external-ip` 正确、按机配额、每会话字节与速率上限、无匿名分配。

**3478 的边界（2026-12-04 决定，D12）**：只答 "世界看到你是谁"，**不转发一个用户字节**。

- `no-udp-relay` + `no-tcp` + `no-tls` + `no-dtls` + `no-cli`：UDP 中继被禁用，TCP/TLS/DTLS 监听器全部不存在，且没有 `realm`/`user`/`use-auth-secret`，所以 Allocate 无路可走。coturn 不允许 `no-udp-relay` 与 `no-tcp-relay` 同时出现（启动即 CONFIG ERROR），所以是"禁 UDP 中继 + 关掉所有其它传输"而非"两条都禁"。
- 验收证据：`ss -lunp` 只有 `10.8.0.5:3478`，`ss -ltnp` 无 turnserver，49152–65535 零监听；外部 Allocate 探测无成功应答。
- **公网可达性：已通（2026-12-04）**。腾讯云安全组加入站 `UDP:3478` 源 `0.0.0.0/0` 后，外部探测结果：Binding **成功**（`39.144.46.153:7201`）；Allocate 回 **`442 UDP Transport is not allowed by the TURN Server configuration`** —— 这是"只做 STUN"最直接的证据，比 401 更强，因为它证明中继传输被配置层拒绝，而不是"没带凭据"。放行后再查 `ss`：仍只有 `10.8.0.5:3478` 两个 UDP socket、无 TCP 监听、49152–65535 零监听，即 Allocate 尝试没有开出任何中继端口。
- **单 IP 限制**：coturn 启动时报 `WARNING: I cannot support STUN CHANGE_REQUEST functionality because only one IP address is provided` —— 意味着 RFC 5780 的 NAT 类型探测（CHANGE-REQUEST/OTHER-ADDRESS）在这台单 IP 机上**做不了**。doctor 想输出 "NAT 类型" 必须换判据（见 §7.7）。
- **保留，不做源 IP 白名单（2026-12-04 决定）**。理由：舰队做 P2P 需要自建反射源，且 STUN 不接触用户数据，保留的边际风险为零；而按源 IP 收敛会把"成员出口 IP 变动"变成新的故障源——移动宽带、办公网、DHCP 续租都会换地址，白名单一旦失配，表现是"P2P 突然大面积不可用"，且现场极难归因为 STUN 被拒。保持 `UDP:3478` 对 `0.0.0.0/0` 开放，不做收敛。

### 7.3 认证（服务端没有密码）



```
bootstrap：operator 公钥写进配置文件（部署时一次性）
登记：机器 POST /v1/members {machine_id, public_key} + operator 签名信封
请求：X-W2M-Machine / X-W2M-Ts / X-W2M-Nonce / X-W2M-Sig
校验：公钥验签 + nonce 滑窗 + 时钟偏移 ≤120 s
撤销：删公钥即失去一切
```

**签名基准（已对既有实现核实，2026-12-04）**

```
canonicalString = [ SIGNATURE_VERSION, METHOD, path, timestamp, nonce, bodyHash ].join('\n')
bodyHash        = HMAC-SHA256(key = 空 Buffer, data = body bytes).hex
Sig             = Ed25519(canonicalString)          # 用设备私钥
```

两处必须注意，写错会全站 401：

- **不是裸 `sha256(body)`**。既有实现是**零密钥 HMAC-SHA256**（`src/signing.mjs:128`、`src/chatops/device-signing.mjs:94`）。空 body 的摘要固定是 `b613679a…`，不是 `e3b0c442…` —— 两者差在 HMAC 的密钥填充，验签端不会给出可读原因，只会一律 401。
- **只调用既有函数，不要在规格里复制公式**：服务端 `canonicalString()`（`src/signing.mjs`），客户端同名实现（`src/chatops/device-signing.mjs`），两者已被互相校验过。本方案的 W1 只做"挂载 + 校验"，不重写摘要。


服务端持有的秘密数量：**0**。持有的是公钥与 fleet\_id，两者都不是秘密。

### 7.4 状态目录

`/var/lib/w2m/collab/`



| 文件                                      | 内容                                                   | 形态                    |
| --------------------------------------- | ---------------------------------------------------- | --------------------- |
| `members.json`                          | `{machine_id, public_key, fleet_id, role, added_at}` | 原子快照                  |
| `projects/<id>/room.jsonl`              | 有序事件（digest + 限长 summary）                            | append-only           |
| `projects/<id>/refs.json`               | 分支头                                                  | 原子快照                  |
| `projects/<id>/locks.json`              | 锁与租约                                                 | 原子快照                  |
| `projects/<id>/reviews.jsonl`           | 评审裁决                                                 | append-only           |
| `projects/<id>/queue.jsonl`             | 合并队列（无 patch 字节）                                     | append-only           |
| `plans.jsonl`                           | 计划登记（sha 级）                                          | append-only           |
| `approvals-consumed.jsonl`              | 审批消费（唯一性来源）                                          | append-only + `fsync` |
| `reconcile.jsonl` / `retro-rules.jsonl` | 对账与共享规则                                              | append-only           |
| `evidence.jsonl`                        | 验证证据索引                                               | append-only           |

**`members.json` 的公钥落盘是待补项，不是既成事实**（2026-12-04 核实）：配对时 `src/relay/state/members.mjs:284` 确实接收 `public_key` 并放进内存设备记录，但 `src/relay/persistence.mjs:247-267` 的 `saveDevices()` 只序列化 `machine_name / platform / caps / user_id / device_token / paired_at / re_paired / fleet_id / fleet_source`，**没有 `public_key`**。后果是 relay 一重启，设备全部回落 `unbound`，签名校验失去依据。**持久 vs 易失，两张表不能混**（D11）：

- `approvals-consumed.jsonl` **必须 fsync 落盘** —— 它是"同一份 Ed25519 审批只能派发一次"的唯一来源。做成内存表，重启就能重复派发，等于没做。
- `op_id` 去重表**是进程内 Map，不落盘**，重启清空，靠上面 §6 的自然唯一键兜底。

W1 必须先把这条往返补齐（写盘 + 读回 + 重启后仍能验签），否则"服务端只存公钥"只是内存里的说法。

**协作服务器侧已补齐（2026-12-04 二次部署验证）**：`POST /v1/members` 登记即 `writeSnapshot('members.json', …)`，`recoverAll()` 启动时读回并补齐缺失的 `public_key_fingerprint`；五台机器重启后仍能签名读写同一 project room，说明这条往返在 collab 侧已成立。**relay 侧 `saveDevices()` 不含 `public_key` 的问题不在本次范围**，仍未修。

### 7.5 容量



| 维度  | 估算                                      | 结论                 |
| --- | --------------------------------------- | ------------------ |
| 事件量 | 19 台 × 每天～2000 条 × \~300 B ≈ 0.6 MB / 天 | 一年 < 250 MB        |
| 内存  | 锁 + 队列 + 事件索引，19 台约 50–80 MB RSS        | 2 GB 富余 20 倍       |
| 带宽  | 请求都是 KB 级、低频                            | 1024 GB / 月 用不到 1% |

瓶颈不是容量，是**单点**。

### 7.6 服务契约（D4：公共服务）

因为它是舰队公共服务，而不只是四台机的协调脚本，下列是交付物的一部分：

> 注意：版本门禁这一整块在仓库里**当前是 0 命中**——`git grep -E 'client_version|min_client_version|api_version' -- src bin` 无结果。九项里前两项是**从零做**，不是接线，工作量已计入 V7。



| 项     | 内容                                                                                                      |
| ----- | ------------------------------------------------------------------------------------------------------- |
| 版本化   | 路径带 `/v1`；`GET /v1/meta` 返回 `{api_version, min_client_version, features[]}`；破坏性变更走 `/v2`，`v1` 至少保留两个小版本 |
| 客户端门禁 | 客户端启动读 `/v1/meta`，低于 `min_client_version` 拒绝写入并显式提示（避免旧客户端写坏新结构）                                        |
| 健康    | `GET /healthz` 只出 200/503 与计数，不含任何状态内容                                                                  |
| 指标    | `GET /metrics`（Prometheus 文本），**仅回环**，经 nginx 不对外                                                       |
| 状态页   | `GET /status` 公开只读，只出 "运行中 / 维护中" 与版本，不出机器名                                                             |
| 限流    | 每 `machine_id` 每分钟写操作 120 次，读 600 次；超限 429 + `Retry-After`                                              |
| 审计    | 所有变更写 `audit.jsonl`（actor /op/target /result），保留 90 天                                                   |
| 维护窗口  | 升级走 "替换二进制 + 重启"，目标 30 s 内恢复；提前在 `/status` 公告                                                           |
| 多舰队隔离 | 若将来接入他人舰队，按 `fleet_id` 分目录分区，公钥表隔离；默认单舰队                                                                |

### 7.7 运维与安全基线

`w2m-collab.service`（`User=w2m`、`ProtectSystem=full`、`ProtectHome=true`、`ReadWritePaths=/var/lib/w2m`、`Restart=always`）；`logrotate`；每日快照；`ufw default deny` 只放 22/80/443；`unattended-upgrades`；chrony。



***

## 8. 域名与 TLS（`geefish.cn`）

现状（2026-12-04 解析）：`NS = misty.dnspod.net / hilary.dnspod.net`（**DNSPod 免费版**，SOA 为 `freednsadmin.dnspod.com`）。apex A → `202.182.123.154`（现有 relay），`www` A → `106.53.197.47`。



| 记录      | 类型 | 线路 | 值               | TTL | 状态                       |
| ------- | -- | -- | --------------- | --- | ------------------------ |
| `fleet` | A  | 默认 | `43.166.20.228` | 600 | **已添加（2026-12-04，用户操作）** |

**已完成（2026-12-04 15:1x，实测）**



| 项    | 结果                                                                                                                  |
| ---- | ------------------------------------------------------------------------------------------------------------------- |
| 权威解析 | `fleet.geefish.cn` A → `43.166.20.228`（`misty.dnspod.net` 直查、`8.8.8.8` 一致）                                          |
| 证书   | Let's Encrypt，`CN=fleet.geefish.cn`，SAN 单域名，`2026-12-04 → 2027-03-04`                                               |
| 签发方式 | `certbot certonly --webroot -w /var/www/html`（HTTP-01），无邮箱注册（`--register-unsafely-without-email`），续期靠 systemd timer |
| 续期钩子 | `/etc/letsencrypt/renewal-hooks/deploy/reload-nginx.sh`（`nginx -t && systemctl reload nginx`）                       |
| 站点   | `/etc/nginx/sites-available/collab`：80 → ACME + 301；443 → 静态占位页 + HSTS/nosniff/DENY/no-referrer                     |
| 验证   | `https://fleet.geefish.cn/` 200；`http://` 301 到 https；`8787` 外部不可达                                                  |

注意：443 目前只返回静态占位页，**没有&#x20;**`/healthz` —— 占位阶段挂一个静态 200 会让运维误判服务健康，等 `w2m-collab` 落地再接。



* 记录加在 **DNSPod / 腾讯云解析控制台**（NS 指向它）。

* **不要动** apex（指向现有 relay `202.182.123.154`）与 `www`（`106.53.197.47`）。

* 不加泛解析 `*`；不加 AAAA（服务器无 IPv6，加了会让客户端优先走 v6 超时）。

* 服务器在首尔（腾讯云国际 AS132203），**不需要 ICP 备案**；`.cn` 实名已通过（当前可正常解析）。

* 证书：Let's Encrypt，`HTTP-01` 走 80；若 80 不可达改 `DNS-01`（DNSPod 有 API，可配 acme.sh 自动续）。

* 客户端固定证书时 pin **ISRG Root X1**，不要 pin 叶子证书（90 天轮换会全断）。



***

## 9. 工作包



| 包      | 目标                                            | 验收                                                                 | 依赖    | 人日  |
| ------ | --------------------------------------------- | ------------------------------------------------------------------ | ----- | --- |
| **V1** | 角色拆分，新增 `bin/w2m-collab.mjs`                  | `/v1/task`、`/v1/pair`、`/v1/peer/*` 全部 404                          | —     | 2   |
| **V2** | 认证（`collab-auth.mjs`，复用 `join-challenge.mjs`） | 无签名 401；重放 401；时钟偏移 121 s 拒绝                                       | V1    | 3   |
| **V3** | 房间 / 锁 / 引用 / 评审上线                            | 两机并发抢锁：一胜一 `LOCK_HELD`；过期锁可接手                                      | V2    | 2   |
| **V4** | 合并队列与执行分离（含 §5 状态机）                           | 队列里搜不到 `diff --git`；`waiting_executor` 不占租约但保留位置；`escalated` 不静默换人 | V3    | 6   |
| **V5** | 审批消费上移                                        | 两机同用一份审批：一次成功                                                      | V2    | 2   |
| **V6** | 对账 / 复盘账本                                     | 双机独立确认才 `promoted`                                                 | V2    | 1.5 |
| **V7** | 技能、证据索引、服务契约（meta/health/metrics/status/ 限流）  | 四机 registry 版本一致；`min_client_version` 生效                           | V2    | 2.5 |
| **V8** | 部署 / 压测 /runbook（含域名与证书）                      | 外部只能经 443；重启 30 s 恢复；19 台并发无丢失                                     | V1–V7 | 2   |

合计 **约 21 人日**。V1/V2 可与 3.9.3 并行。

## 10. 排期



| 周     | 主线                             | 并行             |
| ----- | ------------------------------ | -------------- |
| 第 1 周 | V1 角色拆分 + V2 认证 + 域名 / 证书（可先做） | 3.9.3 收尾       |
| 第 2 周 | V3 房间 / 锁 / 引用 / 评审            | V7 服务契约骨架      |
| 第 3 周 | V4 合并队列与执行分离（最大块）              | V5 审批上移        |
| 第 4 周 | V4 收尾（离线 / 升级 / 回退路径）          | V6 对账、V7 技能与证据 |
| 第 5 周 | V8 部署 + 压测 + 灰度                | —              |

关键路径：**V2 → V3 → V4**。域名与证书不依赖任何代码包，第一天就能做完。

## 11. 验收口径



1. `w2m-collab` 上不存在 relay 路由（逐个 404），也不出现在任何 `rabbitUrl` / `--cluster-peers` 里。

2. 服务端磁盘上搜不到 `diff --git`、`BEGIN PRIVATE KEY`、`stdout`、patch 正文字段。

3. 同一份审批被两台机同时使用：恰好一次成功。

4. 两机并发抢同一把写锁：恰好一台拿到，另一台拿到具名拒绝。

5. `submitter` 策略下提交者离线：队列项转 `waiting_executor`，位置保留，上线后自动继续；超过 72 h 转 `escalated` 且不换人。

6. 合并由成员机执行，服务端只记 `head_commit` 与 `result_sha256`；冲突时头不动。

7. 拔电源重启：30 s 内状态完整。

8. `https://fleet.geefish.cn/healthz` 返回 200，证书 SAN 匹配，`http://` 301 到 `https://`。

9. 公网只开 22/80/443；8800、8787、8790 外网不可达。

## 12. 风险



| 风险          | 影响                     | 缓解                                                   |
| ----------- | ---------------------- | ---------------------------------------------------- |
| 协作面单点       | 挂掉时无法协调（可继续各自干活，但不能合入） | 快照 + `collabUrl` 可切；写操作 outbox 排队                    |
| 提交者离线堵分支    | 一个分支被一台关机堵住            | `max_wait_hours` + `escalated` 告警；或该分支临时改 `fixed` 策略 |
| V4 改动面大     | 合并链路回归                 | 保留 `bin/w2m-merge-worker.mjs` 作为独立进程回退路径             |
| 合并执行机需要仓库凭据 | 凭据落在成员机（可接受）           | 用各机本地 git 凭据，服务端不持有                                  |

## 13. 已决 / 待决

### 13.1 决议落点



| 决策   | 落点                                                                              |
| ---- | ------------------------------------------------------------------------------- |
| D1-1 | §5 配置块（`merge_executor` / `fixed_executor` / `max_wait_hours`）+ 状态机             |
| D1-2 | §5 关键设计 1（`waiting_executor` 不持租约、保留 FIFO 位置）                                   |
| D1-3 | §5 关键设计 2（`fixed` 走 git fetch，不传 patch）                                         |
| D1-4 | §5 关键设计 3 + 状态机末端 `escalated`                                                   |
| D2   | §6 五条场景表（含 "禁止乐观加锁"）+ 可用性预算                                                     |
| D4   | §7.6 服务契约九项（版本化 / 门禁 / `healthz` / `metrics` / `status` / 限流 / 审计 / 维护窗口 / 多舰队） |
| D6   | §5 衍生规则 4（`escalated` 保留 24 h → `abandoned`）                                    |
| D7   | §5 衍生规则 5（回退 `fixed_executor`，否则 `NO_EXECUTOR`）                                 |
| D8   | §6 第一行（24 h 或 1 万条，先到者为准）                                                       |
| D9   | §3.1 聊天密文开关（`off` 默认 / `memory-only` / `exempt`）                                    |
| D10  | §3.1 `/v1/remote/frame`（默认关、回 404）                                                |
| D11  | §6 + §7.4 幂等表不落盘（进程内、重启清空、自然键兜底）                                             |

### 13.2 决议表



| 编号 | 决议                                                                             |
| -- | ------------------------------------------------------------------------------ |
| D1 | **已决**：默认 `submitter`（提交者自合并），需要固定合并机时切 `fixed` + `fixed_executor`；执行者掉线 → `waiting_executor` 等上线继续。四个子项落 §5，见 13.1 |
| D2 | **已决**：不做异地副本，单点 + 快照，掉线等待恢复；服务不可达禁止乐观加锁                                       |
| D3 | **已决**：`fleet.geefish.cn` → `43.166.20.228`，Let's Encrypt（已签发，2027-03-04 到期）   |
| D4 | **已决**：是舰队公共服务，不是纯协调组件 → 版本化、门禁、指标、状态页、限流、审计，见 §7.6                            |
| D5 | **待决**：是否接入他人舰队（多 `fleet_id` 隔离）？当前按单舰队实现，留隔离字段但不启用                            |
| D6 | **已决**：`escalated` 保留 24 h → 转 `abandoned` 释放位置，要求重新提交（新执行者由人指定，不算静默换人）        |
| D7 | **已决**：`submitter` 不可用 → 回退 `fixed_executor`；未配置则 `NO_EXECUTOR` 拒绝入队           |
| D8 | **已决**：去重窗口 24 h 或 1 万条，先到者为准。窗口**内**重复返回首次结果；窗口**外**或重启后一律视为新操作，由自然唯一键拒绝（`DUPLICATE_QUEUE_ENTRY` / `LOCK_HELD`），**不存在 `REPLAY_EXPIRED`** —— 表已清空时服务端无法知道"你曾经来过"，声称知道就是假装 |
| D9 | **已决**：聊天密文默认 `off`（磁盘零密文）；`memory-only` 只在线内存转发；`exempt` 需书面豁免，默认不启用     |
| D10 | **已决**：`/v1/remote/frame` 默认关闭，开关 `--allow-remote-frame`；关闭时回 **404** 不泄露路由存在性         |
| D11 | **已决**：`op_id` 去重表不落盘，进程内 Map、重启清空，靠队列/锁/房间事件的自然唯一键兜底；审批消费表仍必须 fsync 落盘 |
| D12 | **已决（2026-12-04）**：`3478/udp` 的 STUN **属协作面（P2P 支撑）**，不是越界部署；只做 STUN，不做 TURN。coturn `no-udp-relay` + 关 TCP/TLS/DTLS + 无 realm/user，中继端口段 49152–65535 零监听。判据是"答出反射地址"而不是"能建 relay"，`ss` 出现中继端口即视为配置错 |
| D13 | **已决（2026-12-04）**：**IPv6 不作为舰队能力路线**。实测 5 台环境（TOFUTURE / HSD / IM2A / Mac mini / 云主机）全局 v6 全为 0，Windows `DisabledComponents` 未设置、`ms_tcpip6` 全绑定，缺的是上游 RA 前缀。开 v6 必须逐台改光猫/路由器，成员机不在同一网络且用户无权改动所有用户的路由器 → 收益（对称 NAT 直连）无法在可控成本内拿到。后果：对称型 NAT 那一类**不再有任何地址层解法**，只能靠"按对测量 + 绕行"，见 §7.7。本机也不为 v6 付公网带宽费 |
| D14 | **已决（2026-12-04）**：**TURN 属协作面**，但**只允许承载控制元数据**——指令、API/SDK 的元数据（状态、计数、哈希、错误码、机器标识）；**用户数据（代码、patch、产物、截图、日志、会话正文）仍然一律禁止过 TURN**。执行边界必须落在**应用层**：TURN 是透明传输层，看不到也管不了里面的字节，所以"只准元数据"不能由 TURN 自己保证。可执行的三道闸：① 发送侧只允许白名单消息类型过 relay 路径（`send-policy` 拒绝 bulk）；② 单帧 ≤16 KiB 且与 `redline-core` 同一上限；③ coturn 按机配额 + 每会话字节/速率硬上限，使误发的大对象**传不完**。未部署，待配对矩阵结果决定是否需要 |

## 14. 已做 / 未做（2026-12-04 收尾核对）

**已在目标机&#x20;**`43.166.20.228`**&#x20;落地**（全部加法，无一处覆盖既有配置）：



| 项      | 状态                                                                                                        |
| ------ | --------------------------------------------------------------------------------------------------------- |
| SSH 登录 | 仅公钥（`Teams.pem`，指纹 `SHA256:N3JZo5AG…jPUU`）；口令登录本来就关闭，无口令可轮换                                               |
| 只读体检   | Debian 12 / 2C2G / 50G，`eth0 10.8.0.5` 走 NAT，原本只开 22/123/68，`ufw` 未装                                      |
| 软件     | nginx 1.22.1、certbot 2.1.0、python3-certbot-nginx、ufw、node v22.14.0（`/usr/local`）                        |
| 账户与目录  | `w2m`（uid 999）、`/opt/w2m-collab`（`w2m:w2m`）、`/var/lib/w2m/collab` 0750、`/etc/w2m` 0750 组 `w2m`            |
| 服务     | `w2m-collab.service`（`User=w2m`、`127.0.0.1:8800`、`ProtectSystem=strict`、`ReadWritePaths=/var/lib/w2m/collab`）enabled+active |
| 站点     | `/etc/nginx/sites-available/collab`（80 ACME + 301；443 TLS：`= /healthz`、`= /status`、`/v1/` 反代；`/` 静态落地页）        |
| 信任锚    | `/etc/w2m/operator-public.pem`（`root:w2m` 0640），经 `--operator-pubkey` 注入 bootstrap operator                  |
| 防火墙    | `ufw` active，默认 deny in /allow out，放行 22/80/443（v4+v6）                                                    |
| DNS    | `fleet` A → `43.166.20.228`，TTL 600（用户操作）；apex、`www`、NS 均未动                                               |
| 证书     | Let's Encrypt，`2026-12-04 → 2027-03-04`，HTTP-01 webroot，续期钩子 `reload-nginx.sh`                            |

**已实现（`src/collab/*` + `bin/w2m-collab.mjs`）**：项目/房间事件、锁、评审、合并队列、审批、`POST/GET /v1/members`、`GET /v1/projects/:id/events`，`/healthz`、`/status`、`/v1/meta` 对外。

**五机实测（2026-12-04 21:00 CST，`prj-0001-mx8z8ayf`）**：TOFUTURE(operator) / HSD / IM2A / Mac mini / 云主机 五台各自 Ed25519 身份、operator 登记入册、各自签名写入并读回，seq 1–12 连续；`systemctl restart` 后事件与成员表仍在；`GET /v1/members` 5 条全带指纹。期间修复两个只有多机才现形的 Bug（成员 `kind` 口径 `machine`/`member` 不一致导致 403、写面缺成员校验），细节见 `docs/COLLAB-SERVER-DEPLOY.md` §5。

**仍然没有做**：TURN(coturn) 未部署（D14 三道闸未落）；压测、fail2ban、`unattended-upgrades`、状态快照备份、`/metrics` 采集未上；三台既有 relay 未动；DSH 客户端 profile 未动。`min_client_version=3.9.3` 与线网 3.9.2 的门槛对齐仍待决。

## 15. 实现事实基线（2026-12-04 逐条核实）

下面七条是规格编写时推翻了原假设的地方，逐条都在代码里对过。后续任何实现、审计、复述都以本节为准；与上文叙述冲突时，以本节为准并回头改上文。

| # | 事实 | 证据 | 影响 |
| --- | --- | --- | --- |
| 1 | 请求签名摘要**不是裸 `sha256(body)`**，是**零密钥 HMAC-SHA256**；空 body 摘要是 `b613679a…` 而非 `e3b0c442…` | `src/signing.mjs:128`、`src/chatops/device-signing.mjs:94` | 照示意公式实现会全站 401 且无提示。规格只能调用既有 `canonicalString()`，禁止复制公式 |
| 2 | `bin/w2m-rabbit.mjs` 默认监听**已经是 `127.0.0.1`** | `bin/w2m-rabbit.mjs:556`（`values.host ?? '127.0.0.1'`） | 真正要修的是"显式 `--host 0.0.0.0` + 无 TLS 只警告、不拒绝启动"，不是改默认值 |
| 3 | 设备公钥**在内存里有、落盘没有** | 收 `members.mjs:284`；`persistence.mjs:247-267` 的 `saveDevices()` 不含 `public_key` | relay 重启后全体回落 `unbound`。"服务端只存公钥"目前只是内存里的说法，W1 必须先补往返 |
| 4 | `operator token` **有两份**，判废路径不同 | relay `<state>/operator-token.txt`（0600）与客户端 `~/.w2m/operator-token`（`W2M_OPERATOR_TOKEN_FILE` 可覆盖） | 不能一句"删掉 token"了事，退役动作要分别定义 |
| 5 | 版本门禁在仓库里 **0 命中** | `git grep -E 'client_version\|min_client_version\|api_version' -- src bin` 无结果 | §7.6 前两项是从零做，不是接线；工作量计入 V7 |
| 6 | 原放行判据第二条**会假放行** | `git log --grep='3.9.3'` 只命中 `525ecfe feat(backup): 300 MB cap…`，与 3.9.3 无关；`server.mjs` 最后一次提交仍是 `41aae96`(v3.8.8) | 放行只认两条：`git status --porcelain` 对目标文件为空 **且** 存在触及 `server.mjs` 的新提交 |
| 7 | 两处租约不是同一个数 | 房间锁 lease 30 min（§6）；合并槽 lease 600 s | 规格与实现都不得混用 |

补充两条同批次核对到的口径：**3478 已按 §7.2 改为 STUN-only 开放**（2026-12-04 拍板，D12；早期"保持不开放"的写法作废，公网可达性待安全组放行）；`w2m-collab` 不复用 relay 路由表，relay 实测 86 条路由要在 collab 上逐条 404。