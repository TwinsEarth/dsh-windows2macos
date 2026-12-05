# P2P 配对连通矩阵（真机实测）

> 状态：**测量完成（20 / 20 方向）**。P1 为 LAN 内 `direct`；P3（TOF ↔ MAC）在 coturn 上线后首次拿到 `degraded`（`path_class: turn`，两端均 `path_verdict: relay`）；其余 8 对双向 `blocked`（信令握手成功、ICE 40 s 量级失败，未配 TURN 时对称 NAT 打洞不可达）。
> 权威数据文件：`docs/p2p-pair-matrix.json`（机器可读，供调度消费）。
> 决策依据：D13 —— 五台环境全局 IPv6 地址数均为 0，改路由器不可行，IPv6 路线整体放弃。

## 0. 一句话立场

**直连成功率是"对"的属性，不是"舰队"的属性。** 不存在"这个舰队能打洞"这种结论；只存在"A 机 ↔ B 机能直连 / 只能降级 / 不能连"。因此调度器不能读一个舰队级开关，必须读本文件里那一格。

## 1. 为什么不用 NAT 类型推导

NAT 类型（Full Cone / Restricted / Port Restricted / Symmetric）× NAT 类型是经典预测表，但它只覆盖"两端各一个 NAT、无 CGNAT 叠加、无运营商级策略"。本舰队实测已出现：

- 对端在 CGNAT 后面（`100.64/10`），端口预测失效；
- 同一对机器，不同时段结果不同（运营商侧会话超时）；
- 部分网络禁 UDP 出站，任何打洞都不可能成功。

**所以矩阵每一格必须是 `bin/w2m-pair-matrix.mjs` 的实测输出。** 无法测量的格子写 `未测` 并注明原因，**禁止用 NAT 组合推测填表**。

## 2. 测量方法

### 2.1 探针

`bin/w2m-pair-matrix.mjs`，复用 W2M 现有真实链路（`createWebRtcTransportPool` + `transport.mjs` + provider + `signaling.mjs`），不自己实现 ICE。输出一行 JSON：

```json
{"peer":"<machine_id>","attempt":1,"result":"direct|degraded|fail","path_class":"lan|p2p|turn|relay",
 "local_candidate_type":"...","remote_candidate_type":"...","rtt_ms":18,
 "failure_code":null,"candidates_seen":[{"side":"local","address":"...","class":"..."}]}
```

**接的是不是真链路，已用一次真连接证明过**：本机起真实信令服务 + 两个真实 `WebRtcTransportPool` 互相 `ensure`，真实 `node-datachannel` 引擎，最终 `state=ready`、`path_class=lan`、`secure=secure`、`provider_ready=true`（`join_ms≈48ms`、`connect_ms≈306ms`、`handshake_ms≈5.9s`）。

该次连接是**回环/LAN**，只用于证明 "CLI→pool→transport→provider" 这条链是通的，**不作为矩阵任何一格的证据**。

### 2.2 两端协调

房间与角色由两个 `machine_id` 确定性推导（`pairRoom`/`pairRole`），因此**两端各自对同一 peer 调 `ensure()` 就会进同一房间**，角色互补。不需要额外的人工配对动作。

时序（必须严格按此顺序，否则一端会在对端进房前超时）：

| 步骤 | 机器 | 命令 | 说明 |
|---|---|---|---|
| 1 | 全部 5 台 | `node bin/w2m-pair-matrix.mjs --print-identity` | 收集 `machine_id`，不建连 |
| 2 | 等待端 A | `node bin/w2m-pair-matrix.mjs --peer <B> --wait --timeout-ms 60000 --attempts 3` | 先进房等 |
| 3 | 等待 5 秒 | — | 给 A 进房留时间 |
| 4 | 主动端 B | `node bin/w2m-pair-matrix.mjs --peer <A> --timeout-ms 60000 --attempts 3` | 发起 |
| 5 | 两端 | 各自保存 stdout 的 JSON 行 | 每 attempt 一行 |

- **等待窗口 60 s**，`--attempts 3`：同一对在同一窗口内重试 3 次，取**最好的一次**作为该方向结果，但同时保留三次原始记录（瞬时失败不掩盖偶发成功）。
- 双向都要跑：`A→B` 与 `B→A` 分开记录，**不假设对称**（NAT 与运营商策略经常不对称）。
- **首轮 20 个方向全跑**（这是最小可交付集）。第二轮只对首轮结果**不是 `direct`** 的格子补测（间隔 ≥10 分钟），用于区分"稳定降级"与"时段抖动"；首轮就 `direct` 的格子不需要第二轮。
- 两轮结果不一致时该格记 `unstable`，不取平均。

### 2.3 结果三态

| 值 | 判定条件 | 含义 |
|---|---|---|
| `direct` | `peerStatus().path ∈ {lan, p2p}` 且握手完成 | 可正常调度，走 P2P 数据面 |
| `degraded` | 握手完成但 `path ∈ {turn, relay}` | **连通但不是直连**；只能按第 3 节协议降级处理 |
| `fail` | 未握手成功 | 该方向不可用 |

`degraded` **不得**被写进 `direct`。这是本文件最容易被糊过去的一处：relay 路径也是"连上了"，但它是数据面中转，红线二不允许把它当常态。

## 3. 降级协议（三态，写进协议而非兜底）

> 用户明确要求：**不可连的对要显式降级，不允许偷偷开 TURN 兜底。**

### 3.1 三态定义

| 状态 | 数据面 | 调度 | 释放条件 |
|---|---|---|---|
| `direct` | P2P 直连 | 正常调度 | 连续 3 次失败 → 重测 |
| `degraded` | **无自动数据面** | 只能走人工路径，且**必须操作员确认** | 操作员确认 / 网络变化后重测 |
| `blocked` | 无 | **不可调度**，必须换机或换对 | 换机、换对，或重测转好 |

### 3.2 谁判定

- **单次判定**：探针在本机产出 `result`（一次尝试的结论）。
- **配对判定**：两端结果合并，取**更保守**的一方：
  - 任一端 `fail` → 该对 `blocked`
  - 两端都 `direct` → 该对 `direct`
  - 其余（含一端 `degraded`、一端 `direct`）→ 该对 `degraded`
- **不取平均、不投票**。一端不通就是不通：数据面要双向可用。

### 3.3 判定结果存哪

| 位置 | 内容 | 谁写 | 谁读 |
|---|---|---|---|
| `docs/p2p-pair-matrix.json` | 权威快照，含 `measured_at` / `measured_by` / `raw_attempts` | 人工/CI 跑完探针后合并 | 人、审计 |
| `~/.w2m/pair-matrix.json` | 运行时副本，同 schema | 部署或 `w2m` 命令同步 | **调度器**（本地读，不走网络） |
| 任务记录 | 该任务实际使用的 `pair_state` 与 `pair_state_source` | 调度器写入 | 事后复盘 |

调度器**不得**在运行时临时探测来"试一下能不能连"——探测有副作用（占会话、耗时间、污染矩阵），只在显式重测时跑。

### 3.4 调度器看到 `degraded` 必须做什么

**必须**（缺一即违规）：

1. **不得静默重试**。不允许"失败再试一次""换个 transport 再试"，也不允许自动开 TURN/relay 数据面兜底。
2. **必须**把任务标记为需要人工确认：`requires_operator_ack: true`，并在任务详情里写明 `pair_state: degraded`、原因码、以及可选的三条人工路径。
3. **必须**给出三条明确的人工路径，由操作员选：
   - **人工中转**：操作员把产物拷到目标机（U 盘 / 手工 scp / 聊天工具），系统只记录"已人工转交"；
   - **共享盘**：走双方都能访问的共享存储（NAS / 网盘 / 内部对象存储）；
   - **同址局域网**：把两台机器挪到同一网段，重测后若转 `direct` 再走自动调度。
4. **必须**在等待超过阈值后**告警**（默认 30 分钟），而不是计入任务失败次数。
5. **必须**保留任务 FIFO 位置：降级不等于作废。

**禁止**：把 `degraded` 直接当 `fail` 计入重试预算；把 `degraded` 悄悄记成 `direct`；自动替操作员选路径。

### 3.5 重测触发条件

- 公网出口 IP 变化（探针输出里的 `observed_external_ip` 与矩阵记录不一致）
- 网关/网络切换（换 Wi-Fi、换网线、开 VPN）
- 该对连续 3 次 `fail`
- 定期：每 7 天
- 操作员手动触发

### 3.6 与红线的对齐

- 红线二（不中转用户数据）优先于"可用性"：`degraded` 时数据面**就是没有**，不是"走 relay 也能用"。
- TURN 是否存在是**部署事实**，不是本协议的一部分；探针把 `turn` 路径如实记为 `degraded`，不因为"有 TURN 所以算连通"而放宽。

## 4. 矩阵（5 台机器，10 对）

机器清单（`machine_id` 待第 1 步收集）：

| 代号 | 环境 | OS | machine_id |
|---|---|---|---|
| TOF | TOFUTURE | Windows | `14ba0e60-14f5-4ab8-a2fe-d7cd4f51d833` ✅ 已取 |
| HSD | HSD | Windows | `f4ac44d1-ca9f-4ce9-b714-048842804740` ✅ 已取 |
| IM2 | IM2A | Windows | `1d1c0cd2-0268-456d-8ef1-be7116713e8b` ✅ 已取 |
| MAC | MacMini | macOS | 待填 |
| CLD | 云主机 | Linux | 待填 |

| # | 对 | A→B | B→A | 合并态 | RTT(A→B / B→A) | 失败码 | 备注 |
|---|---|---|---|---|---|---|---|
| P1 | TOF ↔ HSD | direct | direct | direct | — | — | LAN：`192.168.0.37:63986 ↔ 192.168.0.53:59189`（host 候选，nominated）。client 侧握手 706 ms；host 侧 16.9 s（含对端启动）。证据 `tdiag_tof11.json` / `tdiag_hsd11.json` / `tap_pair2.log` |
| P2 | TOF ↔ IM2 | blocked | blocked | blocked | — | `WEBRTC_ICE_FAILED` | 同出口不同网段：两端 srflx 同为 `220.196.228.236`（端口 10535 / 10534），host 候选 `192.168.0.37`、`192.168.56.1` ↔ `192.168.199.211`，互相不可达；ICE 40 s 无提名。TOF host 64.8 s 报 failed，IM2 client 40 s 收 peer-left。证据 `tdiag_tof_im2b.json` / `tdiag_im2_tof2.json` / `tap_im2.log` |
| P3 | TOF ↔ MAC | degraded | degraded | degraded | — | — | **TURN 中继**：TOF host 2.48 s 选中 relay 对（`path_class=turn`，`path_verdict=relay`）；MAC client 14.87 s 就绪（含启动），两端 `secure` 均建立。服务器 coturn `43.166.20.228` 在 21:31–21:32 抓到 `49171` relay 口双向 UDP（含 DTLS 握手与应用数据）。无 TURN 时该对为双向 `WEBRTC_ICE_FAILED`（旧证据 `sweep/p3_tof.json` / `sweep/p3_mac.json`）。证据 `sweep/turn_p3_tof.json` / `/Users/fang/W2M/fleet-probe/sweep/turn_p3_mac.json` |
| P4 | TOF ↔ CLD | blocked | blocked | blocked | — | `WEBRTC_PEER_LEFT` / `WEBRTC_ICE_FAILED` | TOF host 402 ms 进房、18.9 s 见对端、58.2 s 收 peer-left（`path_updates=0`）；CLD client 约 40 s 报 ICE failed。云主机是 vefaas 沙箱（内网 `9.101.205.52/32`），出向可连 8790，无公网入向端口。证据 `tdiag_tof_cld.json` / `tdiag_cld_tof.json` |
| P5 | HSD ↔ IM2 | blocked | blocked | blocked | — | `WEBRTC_PEER_LEFT` → `WEBRTC_ICE_FAILED` | 同出口对称 NAT：IM2A host 候选 `192.168.199.211` 与 HSD `192.168.0.53` / `192.168.0.37` 不同网段，srflx 同公网 IP 不同端口。IM2 host 59.6 s 报 ICE failed；HSD client 40.2 s 收 peer-left。证据 `tdiag_im2_hsd.json` / `tdiag_hsd_im2.json` |
| P6 | HSD ↔ MAC | blocked | blocked | blocked | — | `WEBRTC_ICE_FAILED` | HSD client 40.1 s ICE failed；MAC host 13.6 s 见对端、53.2 s ICE failed。证据 `tdiag_hsd_mac.json` / `tdiag_mac_hsd.json` |
| P7 | HSD ↔ CLD | blocked | blocked | blocked | — | `WEBRTC_PEER_LEFT` / `WEBRTC_ICE_FAILED` | HSD client 40.68 s 收 peer-left（peer_seen 820 ms）；CLD host 40.66 s ICE failed（peer_seen 802 ms）。证据 `sweep/p7_hsd2.json` / `sweep/p7_cld.json` |
| P8 | IM2 ↔ MAC | blocked | blocked | blocked | — | `WEBRTC_PEER_LEFT` / `WEBRTC_ICE_FAILED` | IM2 host 40.03 s 收 peer-left（peer_seen 403 ms）；MAC client 40.12 s ICE failed（peer_seen 805 ms）。证据 `sweep/p8_im2.json` / `sweep/p8_mac.json` |
| P9 | IM2 ↔ CLD | blocked | blocked | blocked | — | `WEBRTC_ICE_FAILED` | IM2 host 40.58 s ICE failed（peer_seen 1217 ms）；CLD client 40.43 s ICE failed（peer_seen 801 ms）。首轮两端并发遇信令 WS 抖动（`SEND_FAILED`，无 HTTP 状态码），隔离复测后结论一致。证据 `sweep/p9_im2c.json` / `sweep/p9_cld2.json` |
| P10 | MAC ↔ CLD | blocked | blocked | blocked | — | `WEBRTC_PEER_LEFT` / `WEBRTC_ICE_FAILED` | MAC host 40.93 s 收 peer-left（peer_seen 806 ms）；CLD client 40.70 s ICE failed（peer_seen 802 ms）。证据 `sweep/p10_mac3.json` / `sweep/p10_cld2.json` |

**当前状态：20 / 20 个方向已测（P1 direct/LAN；P3 degraded/TURN；P2、P4–P10 共 8 对双向 blocked）。** 每格取值 `direct` / `degraded` / `blocked` / `unstable` / `未测（原因）`。跨网络配对未配 TURN 时一律在 peer_seen 0.4–4.4 s 后 ICE failed，说明信令面正常、媒体面打洞失败 —— 舰队协作未上 TURN 时必须走协作服务器面（relay / 协作服务器），不能依赖 P2P 直连；P3 已证明配上可用 coturn 后同一对可落到 `degraded`。

## 5. 失败码字典

| 码 | 含义 | 下一步 |
|---|---|---|
| `SIGNAL_UNREACHABLE` | 信令端点连不上 | 查信令服务与端口 |
| `SIGNAL_NOT_JOINED` | 已连上信令但未进房（超时/被拒） | 查房间名、角色、token |
| `NO_COMMON_CANDIDATE` | 双方候选无交集 | 检查是否全是对称 NAT / 禁 UDP |
| `PUNCH_TIMEOUT` | 有候选但打洞超时 | 重试；两轮都超时判 `blocked` |
| `POLICY_REFUSED` | 被策略/能力协商拒绝 | 查对端 `p2p` 配置、安全边界 |
| `PROVIDER_MISSING` | 本机无 WebRTC 引擎 | 装 provider 再测 |
| `NO_IDENTITY` | 本机无身份（未配对） | 先配对 |
| `UNATTRIBUTED` | 无法归因 | **保留原始 `last_error`**，人工查，不许猜 |

## 6. 每台机器跑表（操作员用）

> 每台机器只需要两条命令。**不要并发跑**，一次只测一对。

### 6.0 公共准备（每台各做一次）

PowerShell（Windows）：
```powershell
Set-Location E:\DB\W2M
$node = 'D:\DSH\resources\runtime\primary-runtime\dependencies\node\bin\node.exe'
$env:TMP = $env:TEMP = 'E:\DB\W2M\tmp\2026-12-04'
```
bash（macOS / Linux）：
```bash
cd /path/to/W2M
node -v   # 需与舰队其余机器同大版本
```

### 6.1 第一步：取 machine_id（不建连、不写 relay）

```powershell
& $node bin\w2m-pair-matrix.mjs --print-identity
```

期望输出（一行 JSON）：
```json
{"machine_id":"<uuid>","relay_url":"http://...","signal_url":"ws://...","provider_command":"...","provider_ready":true,"device_key_present":true,"has_device_token":true,"failure_code":null}
```

判读：
- `provider_ready:false` → 这台的 WebRTC 引擎没装好，**先装再测**，否则矩阵里它只能记 `PROVIDER_MISSING`；
- `machine_id:null` + `failure_code:"NO_IDENTITY"` → 这台还没配对，先配对；
- 五台的 `machine_id` 收集齐后回填到第 4 节表。

### 6.2 第二步：测一对（两端都要起进程）

**必须先起等待端，再起主动端。**

| 顺序 | 机器 | 命令 |
|---|---|---|
| ① | 等待端 A | `& $node bin\w2m-pair-matrix.mjs --peer <B的machine_id> --wait --timeout-ms 60000 --attempts 3` |
| ② | 等 5 秒 | — |
| ③ | 主动端 B | `& $node bin\w2m-pair-matrix.mjs --peer <A的machine_id> --timeout-ms 60000 --attempts 3` |

两端各输出 3 行 JSON（每 attempt 一行）。**两端都要留存**，贴回时标明是 A 端还是 B 端。

期望输出（每行）：
```json
{"peer":"<uuid>","attempt":1,"result":"direct","path_class":"p2p","local_candidate_type":"srflx","remote_candidate_type":"srflx","rtt_ms":18,"failure_code":null,"candidates_seen":[{"side":"local","address":"x.x.x.x:port","class":"public"},{"side":"remote","address":"y.y.y.y:port","class":"public"}]}
```

判读速查：
- `result:"direct"` + `path_class:"p2p"` → 该方向可直连；
- `result:"degraded"` + `path_class:"relay"|"turn"` → 连通但不是直连，记 `degraded`；
- `result:"fail"` → 看 `failure_code` 对照第 5 节字典。

### 6.3 双向与两轮

- 把 A/B 对调再跑一遍（20 个方向都要有记录）。
- 间隔 ≥10 分钟跑第二轮；两轮不一致 → 该格记 `unstable`。

### 6.4 回贴格式（照抄，别整理）

```
[机器] HSD
[方向] TOF -> HSD  (等待端=HSD, 主动端=TOF)
[round 1]
<第1行 JSON 原文>
<第2行 JSON 原文>
<第3行 JSON 原文>
[round 2]
...
```

JSON 原文不要手工改字段、不要重排、不要省略 `candidates_seen`。

## 7. 未测格子与原因


待测量后回填。已知无法测量的情形（若发生）应在表格"备注"列写明：

- 某台机器离线 / 无法启动 provider
- 信令端点在该机器侧不可达（出站被拦）
- 该机器与其它机器不在同一舰队（未配对，`NO_IDENTITY`）

## 8. 附：网关自动映射探测（P1）

工具：`bin/w2m-gateway-discover.mjs`（`src/p2p/gateway-discovery.mjs`）。**只探测能力，不参与直连判定**；映射申请后 `finally` 必删，不留长期映射。

已测：

| 机器 | 日期 | igd_found | AddPortMapping | mapping_result | NAT-PMP | PCP | mapping_left_behind |
|---|---|---|---|---|---|---|---|
| TOFUTURE | 2026-12-04 | false | — | skipped | 无响应 | 无响应 | false |

TOFUTURE 侧原始输出：
```json
{"igd_found":false,"igd_location":null,"igd_device_type":null,"supports_add_port_mapping":false,"mapping_attempted":false,"mapping_result":"skipped","mapping_refused_code":null,"external_port_verified":false,"observed_external_port":null,"natpmp":{"responded":false,"external_ip":null,"result_code":null},"pcp":{"responded":false,"external_ip":null,"result_code":null},"elapsed_ms":3925.44,"failure_code":"NO_IGD","mapping_left_behind":false}
```

判读：TOFUTURE 所在网段没有可用 IGD，NAT-PMP/PCP 也不响应 —— **这台机器无法靠自动映射改善连通性**，它的格子只能靠打洞或降级。其余四台待测（同一命令，`--print-identity` 之后顺手跑一次即可）。

注意：即使某台探测到 `mapped_verified`，也**不改变**矩阵的三态判定 —— 映射成功只提高打洞概率，不能替代实测。

## 9. 变更纪律


- 本文件与 `p2p-pair-matrix.json` **必须同批更新**，不得只改其一。
- 每次矩阵更新必须带 `measured_at`、`measured_by`（哪台机器发起的）、`probe_version`。
- 不得手工编辑某一格为 `direct` 而不留原始 attempt 记录。
