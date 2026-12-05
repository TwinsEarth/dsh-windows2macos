# 多 Agent 编队超大规模开发计划：3.9.6—3.9.10

基线：v3.9.5 同树提交 `0552c4def36130d826fdb2a139d640dcbc4cd8a0`，开发分支 `feat/joint-relay-fallback`。

## 硬门

- 版本顺序固定为 3.9.6、3.9.7、3.9.8、3.9.9、3.9.10。
- 每版完成实现、自动化测试、文档和本地包核验后立即汇报；只有用户明确批准该版本后，才允许 push、tag、npm publish、GitHub Release、GitHub Packages 或市场索引发布。
- relay 仅承载 PlanB 控制元数据；提案正文、评分理由、报告摘要、最终方案、代码、patch、产物和日志只走私有 git 内容面或本机。
- P2P 优先，relay 是控制面兜底；不改变投票算法、quorum、阶段机或本地审批链。内容面或审批不满足时 fail-closed。
- 沿用已拍板决策：D1/D2/D3/D6=A，D5=Auto（relay 服务端未显式启用时仍不开放端点）。
- 不修改 DSH 客户端 profile，不热加载 DSH；未执行的真机、生产部署和性能验证不得写成已完成。

## 版本切片

### 3.9.6 — 多发送者控制链与建轮准入

- 用交错发送者 + 重启回归测试验证 per-sender `prev_sha256` 链恢复；未复现的缺陷不写成已修复。
- 对齐 seq gap/replay、TTL、未注册公钥、重复帧幂等和 backpressure 的错误语义。
- ack 绑定 `frame_sha256`；head 返回各 sender 的链头。
- relay 建轮逐机校验 fleet、public key、插件版本、18 种帧能力、relay-control 与 git 内容面，并校验 `relay_id`。
- 增加结构化 `GET /v1/meta`，设备 capability 改为 `p2p` + `relay-control`。
- 损坏日志 fail-closed；增加多发送者交错、重启、重复、ack、准入负向测试。

### 3.9.7 — 水位、分页与提案同步

- 规格化 1 起始 offset、`since=0` 排他读取、`next_offset/has_more`，同时明确旧 3.9.5 水位的迁移规则。
- 实现 proposal_sync_request/page 生产与消费、单页 8 项和 64 KiB 响应截断。
- 拉取循环覆盖所有页；ingest 或链校验失败时停在缺口，不越过失败帧推进 cursor。
- head/ack/恢复/保留期缺口形成一致语义。

#### 3.9.7 水位迁移规则（本版拍板）

- 新建轮次一律 1 起始：`JOINT_RELAY_OFFSET_BASE = 1`，日志每条 entry 写入显式 `offset`，首帧 `offset = 1`。
- 旧 3.9.5/3.9.6 日志保持 0 起始且**不重写**：`rebuild()` 由日志自身形状推导基点，缺显式 `offset` 即按 `JOINT_LEGACY_OFFSET_BASE = 0` 读取。
- 同一日志混用两种形状、首条 `offset ≠ 1`、或显式 `offset` 不连续 → `JOINT_RELAY_HISTORY_GAP`（HTTP 409），不做猜测式修复。
- `since` 语义为排他水位，以该轮自身基点表达：低于 `base - 1` 的水位夹到起点，高于 head 返回空页；`after_offset` 仅作为 legacy 客户端回落入口。
- 响应统一返回 `offset_base / since / next_offset / has_more`；读响应上限 64 KiB、默认 50 帧/页、硬上限 128 帧/页。
- `JOINT_RELAY_MIN_PLUGIN_VERSION` 提到 `3.9.7`：0 基客户端不得进入 1 基新轮，避免水位错位。
- 客户端持久化 `relay_cursor` 与 `relay_cursor_base`；基点未知或与 `/head` 不一致时 fail-closed 停止，不发起读取。
- 拉取循环按 `has_more` 翻页（最多 64 页）；链校验或 ingest 失败时停在缺口，cursor 与 ack 都不越过失败帧。
- `proposal_sync_page` 是唯一允许重新指向他人 ref 的帧：`items[i].ref` 必须等于其位置，且该 ref 的 owner 必须等于 `items[i].author_machine_id`；其余帧仍强制 ref 归属 `frame.from`。

### 3.9.8 — 接收端独立验证与阶段机完整性

- 接收端不依赖 relay 的可信声明，本机完成成员公钥验签、frame id 和 prev hash 复核。
- 完成 tally、refine_tally、round_state_manifest、close、abort 的消费与状态机绑定。
- 修正 `round_status` 字段、排序后的 proposal set、canonical state/final-plan hash 和 close 状态复核。
- 内容重建后校验 proposal id/content hash；final plan 与 state hash 不匹配时拒绝 close。

### 3.9.9 — 选票、报告与合并结果闭环

- ballot/refine_ballot 超过 16 项时分页，缺页不得 tally。
- 实现 report_ack、merge_ready、merge_result、heartbeat 的生产与消费。
- merge_ready/result 绑定同一本地审批哈希；缺审批、过期或哈希不匹配不得合并。
- 明确 success/partial/blocked、missing_machines、ack lag 和 quorum 语义。

### 3.9.10 — 内容面韧性、故障注入与真机验收

- 内容 publish/fetch 三次退避重试、单轮 64 MiB 记账和实际 remote host 禁止指向 relay 的校验。
- 完成 relay 崩溃、fsync 失败、重启、日志损坏、git 403/blob 篡改、保留期缺口和网络分区故障注入。
- 执行两机 relay-only PlanB，再执行五机 quorum/partial 矩阵；记录真实机器、版本、配置和结果。
- 建立 64 提案、64 选票、512/513 帧和 2 MiB 配额边界的可复现基线；没有可比测量时不宣称性能收益。

## 当前验收边界

3.9.5 已具备主路径，但不能据此声称上述矩阵已完成。生产 relay 升级、真实私有 git 五机 ACL、成员公钥覆盖、真实多机全阶段闭环及超大规模性能结论，均以 3.9.10 的实际证据为准。任何前置条件不满足都按规格的 fail-closed 路径记录，不用 relay 传正文作为替代。
