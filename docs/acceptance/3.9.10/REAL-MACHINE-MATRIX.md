# v3.9.10 真机验收矩阵（待执行）

本清单只描述必须取得的实测证据，不代表任何一项已经通过。当前前置状态见
`W2M-3910-REAL-MACHINE-PREFLIGHT.json`：两机与五机矩阵均未执行。

## 不可变边界

- 每台机器只在自己的专属 DSH 会话参与；不占其他会话，不为绕故障另建多会话。
- desktop profile 只通过豆包桌面 UI 安装/启停；禁止命令行改 profile，禁止热加载 DSH。
- relay 只传控制元数据。正文、评分理由、方案、报告、patch 和日志只走私有 git 内容面或本机。
- 不改变投票算法、quorum、阶段机或本地审批链；P2P 优先，relay 仅作控制面兜底。
- 不记录 operator token、device token、fleetKey、Cookie、私钥或任何完整凭据。

## 1. 客户端与内容面前置

1. 在 TOFUTURE 构建并核验 `dist/twinsearth-w2m-dsh-plugin-3.9.10.tgz`，记录最终 SHA-256。
2. 操作者在 MacMini、TOFUTURE、HSD、IM2A 和云主机通过桌面 UI 安装同一包并启用 W2M，然后重启客户端。
3. 每机独立运行 w2m-fleet `check-install.mjs -p desktop`：必须看到 `installedVersion=3.9.10`、启用、设备身份和正确 relay；保存脱敏 JSON。
4. 目标 relay 也必须是 3.9.10：先取得独立部署批准，按既有滚动升级 runbook 部署，再读取实时 `/health`、`/v1/meta`，核对版本、最低插件版本和 relay id。当前只读观察到 43.142.74.71 仍为 3.9.9，因此这也是阻断项；源码版本变化不能替代部署证据。
5. 核对五机 capability：`plugin_version >= 3.9.10`、`relay-control`、`content_planes=['git']`、18 种帧能力。记录 `member_keys` 覆盖数，任何缺公钥/换钥冲突都停止。
6. 使用实际私有 git 仓库逐机验证 read/write ACL；remote host 不得等于 relay host。分别记录 publish/fetch 的 commit、blob SHA-256、直接字节数和轮级账本用量。无 ACL 的机器不得靠 relay 传正文替代。

## 2. 两机 relay-only PlanB

参与机建议 MacMini + TOFUTURE；最终按实际在线与专属会话状态确定。

- 建轮：记录 round id、两机版本、transport=`relay-control`、参与者和 relay_id。
- 提案：两机各自发布并 fetch，校验正文 SHA-256、ref owner、offset/since 页推进与 64 MiB 账本；断点恢复后不得重复计费。
- 选票与 tally：两机投票后核对 ballots、required_ballots、ranking、partial=false；缺页时不得 tally。
- refine/close：复核 tally/refine 状态哈希、final plan 哈希、本机审批哈希、report_ack 与 merge_ready/result。
- 恢复：在一次拉取中途停止并恢复，断言 cursor/ack 不越缺口，重试帧幂等。
- abort：使用独立轮次验证发起者 abort 和非发起者拒绝路径，不把 abort 轮冒充成功 close。

通过条件：所有阶段均有真实 round/task id、机器、时间、帧哈希、内容哈希和结果；任何 fail-closed 项未被修复并复测前，不进入五机矩阵。

## 3. 五机 quorum / partial

参与机为 MacMini、TOFUTURE、HSD、IM2A、云主机，全部使用同一 3.9.10 包和同一私有 git 内容仓库。

### 完整 quorum 轮

- 五机各一份提案、五机全部投票；核对 5/5 选票、required=5、partial=false 和排名。
- 完成 report_ack、merge_ready/result 与 close；核对 `success`、无 missing machines、所有接收端状态哈希一致。

### partial 轮

- 五机建轮，仅三台在截止前提交有效选票；另外两台不伪造票、ack 或 heartbeat。
- 截止后核对真实 `partial`、实际 ballots/required、missing machine ids；完整 quorum 不得由 3/5 冒充。
- close 必须保持 3.9.9 的 success/partial/blocked 语义；接收端持有票与 close 声明矛盾时必须拒绝。
- 记录缺票机的存活/ack lag，但不得把 heartbeat 或 ack lag 当作补足 quorum。

## 4. 每轮证据格式

每轮单独新增 acceptance JSON，至少包含：版本、case、task/round id、requirement、五台或两台真实机器、执行时间、实际命令、结果与断言。附：

- relay head/offset/ack 摘要（脱敏）；
- 各机内容 commit/blob/state/final-plan/approval 哈希；
- tally、quorum、partial、missing machines 和 report/merge 结果；
- 失败注入时的精确错误码、停止点和恢复后游标；
- 本轮未覆盖项与后续阻断。

只有两机与五机全部硬门通过、发现的问题已修复并复测后，才能把 `REAL-MACHINE-PREFLIGHT` 的 blocked 状态关闭。生产 relay 部署、push、tag、npm publish、Release、Packages 和市场索引仍需各自独立批准。
