# PlanB Relay 兜底・协议与实现规格（设计稿）

> 基线：
>
> `E:\DB\W2M`
>
> ，tag 
>
> `v3.9.3`
>
>  / commit 
>
> `82a01cc`
>
> ，tracked 工作树干净（仓库里仍有历史未跟踪产物，不影响本文只读引用）。本文只读引用代码，
>
> **未改任何实现**
>
> ；文中的行号是本轮在 tag 树上真实读到的位置。
> 一句话：
>
> **relay 只做 PlanB 的控制面邮局；提案正文、评分理由、报告摘要、最终方案正文、代码 /patch/ 产物 / 日志一律走 git 内容面，不过 relay。**
> 协议变更：新增 
>
> `transports`
>
>  capability、
>
> `w2m.joint.relay/1`
>
>  帧族、
>
> `/v1/joint/**`
>
>  端点、
>
> `w2m.joint.content/1`
>
>  内容 schema；P2P 帧 
>
> `fleet-joint`
>
>  v1 
>
> **不变**
>
> 。

## 0. 评审结论先行



| #  | 结论                        | 依据                                                                                      |
| -- | ------------------------- | --------------------------------------------------------------------------------------- |
| C1 | 可行，但**兜底的是控制面，不是内容面**     | P2P 断的是提案 / 评分 / 状态的传输；relay 红线不允许承载正文。把正文放到已有 git 数据面，relay 只传控制帧，才能同时解决可用性与红线         |
| C2 | 这是协议变更，但不是破坏性变更           | 新增 capability 与新帧族；`FLEET_JOINT_VERSION` 实际为 3；旧 peer 继续走 P2P，不加入 relay 轮次               |
| C3 | 不放宽任何红线                   | relay 可见字段只有 id /enum/count /hash/git ref /size/error code /machine id；正文与代码全部在 git 或本机 |
| C4 | 失败必须关闭，不允许 “降级成正文过 relay” | 内容面不可用时 PlanB 拒绝启动；relay 不可用时重试后挂起 / 中止；绝不静默换通道                                         |
| C5 | 最终版本 `v3.9.5`            | 新能力、新端点、新帧族；`v3.9.3` 已冻结，不在 tag 上改协议；按用户 D4 决策取 `3.9.5`                                                    |

### 0.1 必须由用户拍板的决策点

本规格给出可执行的保守默认值；未拍板前按默认值评审。



| #  | 决策点           | 选项                                    | 本文默认                                           | 理由                                                                              |
| -- | ------------- | ------------------------------------- | ---------------------------------------------- | ------------------------------------------------------------------------------- |
| D1 | 内容面           | A. 仅 git／B. git + 额外 ssh 文件通道         | **A 仅 git**                                    | git 已有 ACL、提交、哈希、冲突语义；remote 可用 https 或 ssh，但只走 git 协议；额外的 scp/rsync 文件通道 v1 不做 |
| D2 | 正文放哪          | A. 项目私有 git 远端／B. relay 主机／C. 本机共享盘   | **A**                                          | B 直接违反红线；C 跨网络不可用，等于没兜底。仓库必须私有且全员可读                                             |
| D3 | relay 是否校验帧签名 | A. 要求成员公钥已注册，relay 校验／B. 只做设备鉴权，端到端校验 | **A**                                          | 设备注册已有 `public_key` 字段；relay 拒绝无公钥帧，减少伪造与垃圾帧。若舰队尚未注册公钥，先补注册再启用                  |
| D4 | 版本号           | A. `3.10.0`／B. `3.9.5`                | **B&#x20;**`3.9.5`                            | 新 capability + 新端点 + 新帧族，按 minor 递增；P2P v1 不变，不构成 breaking                      |
| D5 | 默认开关          | A. `off`／B. `auto`／C. `require`       | **B&#x20;**`auto`（用户决策）                         | 默认在 P2P 不就绪时才走 relay；P2P 可用时仍优先 P2P。`off` 保留为显式关闭，`require` 仅测试 / 演练 |
| D6 | 最终审批          | A. 本地审批链不变，relay 只传审批哈希／B. relay 参与审批 | **A**                                          | relay 不能成为审批权威；`plan-store` 的 Ed25519 + TTL + 一次性消耗仍是唯一闸门                       |

**用户已拍板（2026-12-05）**：D1=A 仅 git；D2=A 项目私有 git 远端；D3=A relay 校验成员公钥；D4=B `3.9.5`；D5=B `auto`；D6=A 本地审批链不变。

## 1. 目标、非目标、不变量

### 1.1 目标

P2P 不可用（对称 NAT、TURN 也失败、WebRTC provider 未起、跨网段被墙）时，PlanB 仍能完成：



1. 轮次建立与参与者确认；

2. 提案发布、提案集合同步；

3. 评分 / 投票、 tally；

4. refine 二轮；

5. 最终方案确认与二次审批绑定；

6. 执行进度报告与最终合并结果的**元数据**回收；

7. 全流程可重放、可审计、可判定失败。

### 1.2 非目标



* 不替代 P2P；P2P 可用时仍优先 P2P，relay 只是兜底。

* 不改变 PlanB 的投票算法、quorum、阶段机、审批链。

* 不把 relay 变成内容存储、patch 中转、artifact 仓库、日志收集器。

* 不覆盖 PlanA 的任务派发（PlanA 已有 `/v1/task` + `/v1/result` 控制面）。

* 不做多 relay 复制 / HA；一个轮次绑定一个 relay，relay 日志丢失按失败处理。

* 不在本轮写代码；本文是评审与实施规格。

### 1.3 不变量



| #  | 不变量                                                         | 违反即拒绝                                                   |
| -- | ----------------------------------------------------------- | ------------------------------------------------------- |
| I1 | relay 不接收、不存储、不转发任何用户正文 / 代码 /patch/ 产物 / 截图 / 日志 / 会话 / 记忆 | 帧字段白名单 + 内容扫描 + 负向测试                                    |
| I2 | 正文只在 git 内容面或本机；relay 只拿 hash 与 ref                         | 内容发布器只写 git；relay 不 fetch ref                           |
| I3 | PlanB 语义不变：同一阶段机、同一 quorum、同一审批                             | 传输层替换，不新增投票规则                                           |
| I4 | 最终合并必须有本地审批；relay 只传 `approval_sha256`                      | `plan-store.assertDispatchAllowed` 仍在合并前执行              |
| I5 | 失败关闭：内容面不可用 → 不启动 / 不投票；relay 不可用 → 重试后挂起 / 中止              | 不允许 “正文过 relay” 的降级路径                                   |
| I6 | 帧可重放、幂等、可检测缺口                                               | `frame_id` + `seq` + `prev_sha256` + relay offset + ack |
| I7 | 接收端不信任 relay：签名、哈希、内容重建都在本机验证                               | Ed25519 + blob sha256 + proposal id 重算                  |
| I8 | 任何 “成功” 都必须有可验证的内容哈希与审批哈希                                   | 没有内容哈希 / 审批哈希的结果只能是 `partial`/`blocked`                 |

## 2. 现状证据



| 事实                                                                              | 代码锚点                                                         | 对本设计的约束                                                 |
| ------------------------------------------------------------------------------- | ------------------------------------------------------------ | ------------------------------------------------------- |
| PlanB `open` 硬门：`p2pState().ready && has_on_message`，否则 `JOINT_P2P_UNAVAILABLE` | `src/plugin/fleet-joint/service.mjs:393-398`                 | relay 兜底必须替换这个门，而不是绕过状态机                                |
| 非发起机心跳、提案、提案同步、报告在 `bus===null` 时全部拒绝                                           | `service.mjs:213-214`、`:1359-1366`、`:1471-1472`、`:2410-2411` | 需要统一的 relay bus，而不是逐个打补丁                                |
| 提案正文包含 `sections[].title/content`、`summary`、`content_sha256`，上限 256 KiB / 24 段  | `src/plugin/fleet-joint/protocol.mjs:811-848`、`:135-137`     | 正文不能进 relay；只能进 git，帧里放 manifest                        |
| P2P `PROPOSAL` 帧 body 是 `{proposal: 完整对象}`                                      | `service.mjs:1347-1352`                                      | relay 帧必须换成语义等价的 `proposal_manifest`                    |
| `ROUND_STATE` 帧 body 是 `{round: 完整快照}`，含全部提案正文                                  | `service.mjs:2347`                                           | relay 只能发 `round_state_manifest` 控制投影                   |
| `REPORT` 帧 body 含 `summary` 自由文本                                                | `service.mjs:2391-2435`                                      | relay 只能发 `report_manifest` + git ref                   |
| `TALLY` / `REFINE_TALLY` 帧 body 含 `final_plan` / `refined_final_plan` 正文        | `service.mjs:1714-1750`、`:1957-1965`                         | relay 的 close/tally 只放 `final_plan_ref`                 |
| P2P 总线文件头明确 “没有 relay URL、没有 HTTP fallback”                                     | `src/plugin/fleet-joint/p2p-bus.mjs:1-9`                     | 新增独立 relay bus，不改 P2P 语义                                |
| P2P 帧上限 1 MiB；帧类型 14 种                                                          | `p2p-bus.mjs:14`、`:30-45`                                    | relay 帧另立 16 KiB 上限，不能复用 1 MiB                          |
| 两平面策略：control=relay-tcp，data=webrtc-v1                                          | `src/plugin/teams/transport-policy.mjs:22-31`                | 本设计把 PlanB 控制面也纳入 relay-tcp；data 仍是 git/webrtc，不是 relay |
| relay 已有 `/v1/task`、`/v1/heartbeat`、`/v1/result`、`/v1/devices`；设备 token 鉴权      | `src/relay/server.mjs:1214-1238`、`:1918-1932`、`:1295`        | 新端点复用设备鉴权，但独立命名空间，避免和任务 / 结果语义混淆                        |
| 控制面硬上限 16 KiB                                                                   | `src/util/redline-core.mjs:17`                               | relay 帧直接复用 16 KiB，不新造更大的控制帧                            |
| 结果禁键、任务 body 守卫、结果信封守卫                                                          | `src/relay/redline-guard.mjs:43`、`:57-91`                    | 新增 `guardJointRelayFrame`，与现有守卫同源                       |
| 审批链：Ed25519 + TTL + 级别 + 一次性消耗                                                  | `src/plugin/joint-dev/plan-store.mjs:147-330`                | relay 兜底不碰审批算法，只传 `approval_sha256`                     |
| 派发 fail-closed：版本门、签名、能力、token、回滚 cancel                                        | `src/plugin/joint-dev/relay-dispatch.mjs:61-221`             | relay 帧失败语义沿用 “先本地校验、再发、失败回滚” 的写法                       |

**现状缺口一句话**：PlanB 的 `open / propose / sync / ballot / tally / report / close` 全部挂在 `FleetJointP2PBus` 上；`p2p-bus` 明确无 HTTP fallback；因此 P2P 一断，PlanB 直接不可用。本设计新增一个**语义等价、内容分离**的 relay 控制面绑定。

## 3. 总体架构

### 3.1 三面两通道



```
                    ┌─────────────────────────────────────┐
                    │  relay /v1/joint/**                 │
                    │  只存：控制帧 + offset + ack        │
  控制帧（≤16 KiB） │  不存：正文/代码/patch/日志/产物    │
  ─────────────────▶│                                     │
                    └─────────────────────────────────────┘
        ▲                              ▲
        │                              │
   ┌────┴─────┐                  ┌─────┴─────┐
   │ initiator│                  │  peer(s)  │
   │ 本机     │                  │  本机     │
   └────┬─────┘                  └─────┬─────┘
        │                              │
        │  git push / fetch            │
        ▼                              ▼
   ┌─────────────────────────────────────────────┐
   │ 项目私有 git 远端（内容面，不是 relay 主机） │
   │ proposal / report / rationale / policy blob  │
   └─────────────────────────────────────────────┘

   P2P 通道保留：P2P ready 时仍走原 FleetJointP2PBus，内容仍不过 relay。
```

### 3.2 角色



| 角色          | 职责                     | 不做什么                     |
| ----------- | ---------------------- | ------------------------ |
| initiator   | 建轮、汇总、tally、close、驱动审批 | 不把正文发给 relay             |
| participant | 发布提案、投票、报告、拉取内容        | 不信任 relay 的正文；正文只从 git 取 |
| judge       | 评分 / 裁决（如轮次配置）         | 不通过 relay 传评分理由正文        |
| merge agent | 本地执行合并、跑测试、回传元数据       | 不把 diff/log 发给 relay     |
| relay       | 控制帧持久化、排序、分页、ack、配额    | 不 fetch git、不解析正文、不做审批   |
| git remote  | 正文与产物的唯一跨机内容面          | 不在 relay 主机上；必须私有、全员可读   |

### 3.3 relay 模式下一次 PlanB 的时序



1. initiator `open(mode=planB, transport=relay-control)`：**先完成 capability / 版本 / 公钥 / 内容面协商，再创建 round**；任一项不满足则不落本地 round，直接返回对应失败码。协商通过后，`POST /v1/joint/rounds` 提交 `round_open` 控制帧；relay 落盘并返回 `offset=1`。

2. initiator 把 `round.transport=relay-control`、`round.relay={relay_id, offset, head_sha256}` 写入本地 round。

3. peer 通过 `GET /v1/joint/rounds/{id}/frames?since=0` 读到 `round_open`，在本机创建同名 round；若本地已有则幂等跳过。

4. 每个提案者：把 proposal 正文写成 git blob → push 到自己的 per-round ref → 构造 `proposal_manifest`（含 `content_sha256`、`blob_sha256`、`ref`）→ `POST frames`。

5. peer 读到 manifest → `git fetch` 对应 ref → 校验 commit/blob sha → 重建 proposal → `addProposal`；校验失败则拒绝并告警，不投票。

6. initiator 发 `scoring_open`（proposal ids + set hash + deadline），peer 拉齐内容后投票；`ballot` 只传分数 / 维度 / 枚举理由码，理由正文在 git。

7. initiator 汇总 `tally`（计数、winner id、ranking），peer 用本地选票复算；不一致则 `JOINT_RELAY_TALLY_MISMATCH`。

8. refine 二轮重复 4–7；`refine_tally` 只传 candidate id 与计数。

9. 最终方案：`close` / `final_plan` 只传 winner id、`final_plan_ref`、`state_sha256`；peer 拉取正文并复算 state hash。

10. 审批：merge agent 本地执行 `plan-store.assertDispatchAllowed`；`merge_ready` 只传 `approval_id`、`approval_sha256`、`approval_expires_at`、`base_commit`、`patch_commit`。

11. 合并：本地 git merge/rebase + 测试；`merge_result` 只传 status、result commit、测试计数、错误码、artifact hash 列表。

12. close：`close` 帧带 `status`、`winner_proposal_id`、`final_plan_ref`、`state_sha256`、`missing_machines`；所有参与者 ack 后轮次关闭；relay 只留元数据。

### 3.4 为什么不是 “relay 转发 proposal 正文”



| 方案                                 | 结果      | 否决理由                                               |
| ---------------------------------- | ------- | -------------------------------------------------- |
| A. relay 直接转发 proposal 正文（256 KiB） | 违反红线    | 正文过 relay；relay 落盘即持有用户内容；重放 / 审计 / 保留期都不可控        |
| B. 正文加密后过 relay                    | 仍违反红线   | 密文仍是用户数据；relay 持有副本；密钥管理与合规面更大                     |
| C. 正文切 16 KiB 分片过 relay            | 违反红线且更糟 | 16 片 / 提案 × 64 提案 ≈ 1024 帧，配额爆炸；分片重组 / 丢片 / 重放复杂度高 |
| D. relay 只传 hash，正文没有数据面           | 不可用     | peer 无法重建 proposal；等于只传了 “有东西” 的通知                 |
| **E. relay 控制帧 + git 内容面（本设计）**    | 可用且合规   | relay 只有元数据；git 已有 ACL / 哈希 / 冲突 / 保留策略；失败可定位      |

## 4. 协议变更清单



| #   | 变更                      | 变更前                         | 变更后                                                                                                     | 兼容性                                                                  |
| --- | ----------------------- | --------------------------- | ------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| P1  | `transports` capability | 无                           | 设备注册 / 心跳的 `caps.joint_relay` 声明 `{v, transports, content_planes}`；`open`/`invite` 可带 `transports` 作为提示 | 旧 peer 无 `caps.joint_relay`，按不支持处理；新 initiator 不会把旧 peer 拉进 relay 轮次 |
| P2  | `round.transport`       | 无                           | `p2p`（默认）/`relay-control`；轮次内固定                                                                         | 旧 round 无该字段，按 `p2p` 读                                               |
| P3  | `round.relay`           | 无                           | `{relay_id, offset, head_sha256, content_repo}`；无正文                                                     | 仅 relay 轮次有                                                          |
| P4  | relay 帧族                | `fleet-joint` v1（P2P，1 MiB） | 新增 `w2m.joint.relay/1`（HTTP，16 KiB）                                                                     | 两套帧不混用；P2P 帧不改                                                       |
| P5  | relay 端点                | `/v1/task`、`/v1/result` 等   | 新增 `/v1/joint/rounds`、`/frames`、`/head`、`/ack`、`/acks`、`/results`                                       | 旧 relay 无端点 → 404；新 client 映射 `JOINT_RELAY_UNSUPPORTED`              |
| P6  | 内容 schema               | 无                           | `w2m.joint.content/1`：proposal/report/rationale/policy                                                  | 旧 client 不读；新 client 校验 schema                                       |
| P7  | 控制投影                    | 无                           | `round_state_manifest` / `tally` / `close` 只含 id/count/hash/ref                                         | 与 P2P 的完整 round 快照分离                                                 |
| P8  | 错误码                     | 现有 `JOINT_*`                | 新增 `JOINT_RELAY_*`、`JOINT_CONTENT_*`                                                                    | 旧 client 不认识新码时按 `ok:false` 处理                                       |
| P9  | 配置                      | 无                           | `--joint-relay-fallback=auto`（默认）；`off` 回滚                                                          | 新 CLI 默认 auto；旧 relay 无端点时客户端按 `JOINT_RELAY_UNSUPPORTED` 处理 |
| P10 | 版本                      | `3.9.3`                     | 实施 `3.9.5`                                                                                             | `FLEET_JOINT_VERSION` 实际为 3；P2P 线协议不变                                 |

**peer capability 的权威来源**：不靠猜。插件在设备注册 / 心跳的 `caps.joint_relay` 中声明 `{v:1, transports:["p2p","relay-control"], content_planes:["git"], frame_types: 5.3 的 18 种}`；relay 建轮时逐机校验 `participants[]` 对应的 `device.caps.joint_relay`，缺省 / 版本不足 / 不含 `relay-control` 即拒绝并列出 `machine_id`。`invite.transports` 只是提示，不是权威。

**混舰队规则**：relay 轮次要求所有参与者满足 `transports` 含 `relay-control`、插件版本 ≥ 3.9.5、relay `/v1/meta` 声明 `joint_relay.v=1`、成员公钥已注册、git 内容面可读。任一不满足：



* 若 P2P 可用 → 回退 `p2p` 建轮；

* 若 P2P 不可用 → `JOINT_RELAY_PEER_UNSUPPORTED`（列出 machine\_id），不建 relay 轮次。

## 5. 控制面帧规格

### 5.1 信封



```
{
  "v": 1,
  "kind": "w2m.joint.relay",
  "frame_id": "jf_3f2a9c1d7e4b6a80",
  "round_id": "jr_20261204_ab12",
  "type": "proposal_manifest",
  "from": "tof",
  "to": "*",
  "seq": 3,
  "ts": 1764835200000,
  "ttl_ms": 300000,
  "body": {
    "proposal_id": "pr_7c1e5d9a2b3c4d5e",
    "author_machine_id": "tof",
    "revision": 1,
    "sections_count": 4,
    "content_bytes": 48213,
    "blob_bytes": 49502,
    "content_sha256": "8f1c0e6d5b4a39281706f5e4d3c2b1a09f8e7d6c5b4a39281706f5e4d3c2b1a0",
    "blob_sha256": "6a5b4c3d2e1f009182736455463728190a1b2c3d4e5f60718293a4b5c6d7e8f9",
    "platform": "win32",
    "state": "proposed",
    "ref": 0
  },
  "refs": [
    {
      "plane": "git",
      "repo_id": "github:example/w2m-content",
      "ref": "refs/w2m/joint/jr_20261204_ab12/tof",
      "commit": "3c2b1a09f8e7d6c5b4a39281706f5e4d3c2b1a09",
      "path": "joint/jr_20261204_ab12/proposal/pr_7c1e5d9a2b3c4d5e.json",
      "blob_sha256": "6a5b4c3d2e1f009182736455463728190a1b2c3d4e5f60718293a4b5c6d7e8f9",
      "blob_bytes": 49502
    }
  ],
  "prev_sha256": "0d1e2f3a4b5c6d7e8f9012345678abcd9e0f1a2b3c4d5e6f708192a3b4c5d6e7f",
  "sig": {
    "alg": "ed25519",
    "key_id": "tof",
    "value": "5b3c...86chars...9f"
  }
}
```

### 5.2 信封字段



| 字段            | 类型          | 必填 | 上限 / 约束                    | 说明                                  |
| ------------- | ----------- | -- | -------------------------- | ----------------------------------- |
| `v`           | int         | 是  | 必须 `1`                     | relay 帧版本，独立于 `FLEET_JOINT_VERSION` |
| `kind`        | string      | 是  | 固定 `w2m.joint.relay`       | 防混入 P2P 帧                           |
| `frame_id`    | string      | 是  | `^jf_[0-9a-f]{16}$`        | 规范化帧哈希前 16 hex                      |
| `round_id`    | string      | 是  | `^jr_[A-Za-z0-9_-]{1,64}$` | 本地 round id，relay 主键                |
| `type`        | enum        | 是  | 18 种之一                     | 见 5.3                               |
| `from`        | string      | 是  | `^[A-Za-z0-9._:-]{1,128}$` | 必须等于认证设备 `machine_id`               |
| `to`          | string      | 是  | `*` 或 machine\_id          | 广播 / 单播                             |
| `seq`         | int         | 是  | 1..1,000,000，严格 +1         | 每 sender 每 round 独立                 |
| `ts`          | int         | 是  | Unix ms                    | 发送时刻                                |
| `ttl_ms`      | int         | 是  | 1..600000                  | 过期帧 relay 拒绝                        |
| `body`        | object      | 是  | 深度 ≤4，键 ≤24                | 按 type 白名单                          |
| `refs`        | array       | 否  | 0..8；每个 ref ≤512 B         | 只允许 git ref                         |
| `prev_sha256` | string/null | 是  | 64 hex 或 null              | 同一 sender 上一帧的 `frame_sha256`       |
| `sig`         | object      | 是  | `alg`/`key_id`/`value`     | Ed25519，签 `frame_sha256`            |

### 5.3 帧类型与 body 白名单



| type                    | 方向                   | body 允许字段（全部）                                                                                                                                                                                                    | 说明                                      |
| ----------------------- | -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------- |
| `round_open`            | initiator → `*`      | `protocol`、`mode`、`participants[]`、`judge_machine_id`、`proposal_deadline_at`、`content_repo{repo_id,default_branch}`、`content_plane`、`quorum{min_votes,min_participants}`、`policy_sha256`、`relay_id`、`project_id` | 建轮；只含配置与 id；`fleet_id` 由认证设备派生，不放进 body |
| `proposal_manifest`     | author → `*`         | `proposal_id`、`author_machine_id`、`revision`、`sections_count`、`content_bytes`、`blob_bytes`、`content_sha256`、`blob_sha256`、`platform`、`state`、`ref`（refs 下标）                                                      | 正文在 git                                 |
| `proposal_sync_request` | peer → initiator     | `proposal_set_sha256`、`have_proposal_ids[]`、`cursor`                                                                                                                                                             | 纯 id/hash                               |
| `proposal_sync_page`    | initiator → peer     | `items[]`（每项同 proposal\_manifest，`ref` 为下标）、`next_cursor`、`set_sha256`                                                                                                                                           | 单帧最多 8 项；不足则分页                          |
| `scoring_open`          | initiator → `*`      | `proposal_ids[]`、`proposal_set_sha256`、`scoring_deadline_at`、`gate_sha256`                                                                                                                                       | 不含提案内容                                  |
| `ballot`                | voter → initiator    | `ballot_id`、`page`、`pages`、`items[]`（`proposal_id`、`total`、`dimensions?`、`verdict`、`reason_code`）、`rationale_ref?`、`ballot_sha256`                                                                               | 分数 / 枚举；理由正文在 git；每页最多 16 项             |
| `tally`                 | initiator → `*`      | `tally_id`、`proposal_count`、`ballot_count`、`quorum_met`、`winner_proposal_id`、`ranking[]`、`tally_sha256`、`state_sha256`                                                                                           | 不含 final\_plan 正文                       |
| `refine_open`           | initiator → `*`      | `base_proposal_ids[]`、`candidate_ids[]`、`scoring_deadline_at`、`policy_sha256`                                                                                                                                    | 二轮候选 id                                 |
| `refine_ballot`         | voter → initiator    | `ballot_id`、`page`、`pages`、`items[]`（`candidate_id`、`total`、`dimensions?`、`verdict`、`reason_code`）、`rationale_ref?`、`ballot_sha256`                                                                              | 同上；每页最多 16 项                            |
| `refine_tally`          | initiator → `*`      | `tally_id`、`candidate_count`、`ballot_count`、`quorum_met`、`winner_candidate_id`、`ranking[]`、`tally_sha256`、`state_sha256`                                                                                         | 不含 refined\_final\_plan 正文              |
| `round_state_manifest`  | initiator → `*`      | `round_status`、`stage`、`proposal_set_sha256`、`proposal_ids[]`、`ballot_counts`、`tally_sha256`、`state_sha256`、`offset`                                                                                             | 控制投影，不含 round 快照                        |
| `report_manifest`       | executor → initiator | `report_id`、`step_id`、`status`、`percent`、`counts`、`error_codes[]`、`summary_sha256`、`summary_ref`                                                                                                                 | 摘要正文在 git                               |
| `report_ack`            | initiator → executor | `report_id`、`ack`（`received`/`content_missing`）、`offset`                                                                                                                                                         | 应用级确认                                   |
| `merge_ready`           | merge agent → `*`    | `merge_id`、`approval_id`、`approval_sha256`、`approval_stage`、`approval_expires_at`、`base_commit`、`patch_commit`、`final_plan_sha256`、`final_plan_ref`                                                              | 审批正文不过 relay                            |
| `merge_result`          | merge agent → `*`    | `merge_id`、`approval_sha256`、`status`、`result_commit`、`tests{total,passed,failed,skipped}`、`error_code`、`artifact_hashes[]`                                                                                      | 无 diff/log                              |
| `close`                 | initiator → `*`      | `status`、`winner_proposal_id`、`final_plan_sha256`、`final_plan_ref`、`state_sha256`、`missing_machines[]`、`error_code`                                                                                              | 最终关闭                                    |
| `heartbeat`             | 任意 → `*`             | `transport_state`、`stage`、`offset`、`lease_ms`                                                                                                                                                                    | 存活 / 水位                                 |
| `abort`                 | initiator → `*`      | `reason_code`、`error_code`、`at_offset`                                                                                                                                                                           | 终止                                      |

**字段规则**：



* `participants[]` 每项只允许 `{machine_id, role}`；`role ∈ proposer|judge|executor`；最多 16。

* `round_open.relay_id` 必须等于当前 relay 的 `relay_id`；不匹配拒绝，防止轮次绑定错 relay。

* `ranking[]` 每项只允许 `{proposal_id|candidate_id, total}`；最多 64。

* `items[]` 在 ballot/refine\_ballot 中最多 16 项 / 页，在 proposal\_sync\_page 中最多 8 项；`ranking[]`/`participants[]` 最多 64/16。`dimensions` 只允许 `correctness|feasibility|coverage|risk|cost|completeness|maintainability|platform_fit`，值 0–100，最多 8 键。

* 同一 `ballot_id` 的所有 `page`（1..`pages`）必须齐全；缺页 → `JOINT_RELAY_BALLOT_INCOMPLETE`，不进入 tally。`ballot_sha256` 覆盖完整选票（所有页），每页重复携带。

* `proposal_set_sha256` = `sha256(canonicalJson(sorted(proposal_ids)))`；`proposal_ids` 按字典序，不含正文。

* `ballot_sha256` = `sha256(canonicalJson(完整选票**去掉 ballot_sha256**))`，覆盖所有页；`tally_sha256` 同理覆盖 tally body 去掉自身。

* `state_sha256` = `sha256(canonicalJson(control_projection))`；投影只含 `round_status/stage/proposal_ids`（字典序）`/ballot_counts/final_plan_sha256`，**不含&#x20;**`tally_sha256`（避免与 tally body 循环），不含任何正文；`round_state_manifest` 与 `close` 必须用同一投影算法。

* `final_plan_sha256` = `sha256(canonicalJson(final_plan.payload))`；与 git blob 的 `blob_sha256` 分开（前者是语义正文哈希，后者是文件字节哈希）。

* `final_plan_ref`/`summary_ref`/`rationale_ref` 都是 `refs` 数组下标；不得是路径或 URL。

* `reason_code` 只允许 `QUALITY|SCOPE|RISK|COST|PLATFORM|EVIDENCE|UNKNOWN`；`verdict` 只允许 `approve|reject|abstain`。

* `status`/`stage`/`transport_state` 使用现有枚举，relay 侧只校验长度 ≤32，不新增语义。

* `error_codes[]` 最多 8 个，每个 ≤64 字符，必须匹配 `^JOINT_[A-Z0-9_]+$`。

* `counts` 只允许整数键值对，最多 16 键；键名 ≤32，值 0..1e9。

### 5.4 签名与规范化



1. `canonical = canonicalJson(frame without frame_id and sig)`：对象键排序、无空白、UTF-8、整数不加小数点。

2. `frame_sha256 = sha256(canonical)`；`frame_id = "jf_" + frame_sha256.slice(0,16)`。

3. `sig.value = base64url(ed25519.sign(frame_sha256, machine_private_key))`。

4. 接收端：查成员公钥 → 验签 → 重算 `frame_id` → 重算 `prev_sha256` 链。

5. relay 端：设备 token 鉴权 + `from===device.machine_id`；若 `device.public_key` 存在则验签，不存在则 `JOINT_RELAY_KEY_UNREGISTERED`（D3=A）。

> `frame_sha256`
>
>  不放在信封里（可由 canonical 重算）；relay 日志记录它用于 hash 链与 
>
> `prev_sha256`
>
>  校验。
> 复用 
>
> `src/relay/project-sync.mjs:63-72`
>
>  的 canonicalJson 思路；实现时抽到共享 util，避免复制两份排序逻辑。

### 5.5 序号、TTL、幂等、去重



| 机制            | 规则                                                                                                                      | 失败码                                                            |
| ------------- | ----------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| `seq`         | 每 sender 每 round 从 1 开始，严格 +1；发送端串行化，单轮单机最多 1 个 in-flight                                                               | `JOINT_RELAY_SEQ_GAP` / `JOINT_RELAY_SEQ_REPLAY`               |
| `prev_sha256` | 第一帧 `null`；后续必须等于同 sender 上一帧 `frame_sha256`                                                                            | `JOINT_RELAY_SEQ_GAP`（分叉 / 丢帧）                                 |
| `frame_id`    | 规范化后确定性生成；重复 `frame_id` 且 `frame_sha256` 相同返回 `200 {duplicate:true, offset}`，不重复落盘；同 `frame_id` 不同 `frame_sha256` → 409 | `JOINT_RELAY_DUPLICATE`（非错误）/ `JOINT_RELAY_FRAME_ID_COLLISION` |
| `ttl_ms`      | `ts + ttl_ms < relay_now` 拒绝；默认 300000，最大 600000                                                                        | `JOINT_RELAY_TTL_EXPIRED`                                      |
| 乱序            | relay 按到达顺序分配 `offset`；`seq` 由接收端校验；缺口时 `GET frames?since=` 补读                                                          | `JOINT_RELAY_SEQ_GAP`                                          |
| 重启            | 发送端从 relay `/head` 读回自己的 `last_seq/last_frame_sha256`；不能恢复则 abort，不伪造序号                                                 | `JOINT_RELAY_HEAD_MISMATCH`                                    |

### 5.6 帧大小与结构上限



| 项            | 上限                                                                           | 失败码                                |
| ------------ | ---------------------------------------------------------------------------- | ---------------------------------- |
| 整帧（含信封 /sig） | **16,384 B**                                                                 | `JOINT_RELAY_FRAME_TOO_LARGE`（413） |
| `body`       | 9,216 B                                                                      | `JOINT_RELAY_FIELD_LIMIT`          |
| `refs`       | 8 个；每个 512 B                                                                 | `JOINT_RELAY_REF_INVALID`          |
| 对象深度         | 4                                                                            | `JOINT_RELAY_FIELD_LIMIT`          |
| 对象键数         | 24 / 层                                                                       | `JOINT_RELAY_FIELD_LIMIT`          |
| 数组长度         | ballot `items` ≤16 / 页；sync page `items` ≤8；`ranking` ≤64；`participants` ≤16 | `JOINT_RELAY_FIELD_LIMIT`          |
| 字符串          | 256 B（hash 64、sig 128、refs 512 例外）                                           | `JOINT_RELAY_FIELD_LIMIT`          |
| 数字           | 整数；分数 0–100，最多 2 位小数                                                         | `JOINT_RELAY_FIELD_LIMIT`          |
| 禁止           | 压缩、multipart、base64 正文、二进制                                                   | `JOINT_RELAY_FRAME_INVALID`        |

## 6. 内容面（git）规格

### 6.1 前置条件

relay 轮次启动前必须全部满足，否则 `JOINT_CONTENT_PLANE_UNAVAILABLE` / `JOINT_CONTENT_REPO_FORBIDDEN`：



1. `content_repo.repo_id` 指向一个**私有** git 远端，所有参与者有读权限，提案者有写权限；可见性无法确认时按不可用处理（fail-closed）。

2. 该远端**不是 relay 主机**：客户端解析 remote URL，校验 host 不等于 relay 的 `--public-host`/`--public-ip`，也不得是 relay 的本地路径；relay 侧只检查 `repo_id` 字符串不含自己的 host/IP（relay 不做出站请求）。

3. 本机 git 可用（`git` 在 PATH 或显式配置），凭据由现有 credential helper/SSH agent 提供；**不把 token 写进命令行 / 日志**。

4. 仓库允许 `refs/w2m/joint/**` 的 push/fetch；不允许 force-push 该命名空间。

5. 内容分类允许：提案正文、评分理由、报告摘要、策略文件。若业务不允许这些内容进入 git 远端，则 relay 兜底**不可用**，不能改用 relay 承载。

### 6.2 ref /path/commit 布局



```
refs/w2m/joint/<round_id>/<machine_id>          # 每机每轮一个 append-only ref
joint/<round_id>/proposal/<proposal_id>.json
joint/<round_id>/report/<report_id>.json
joint/<round_id>/rationale/<ballot_id>.json
joint/<round_id>/policy.json
```



* 每个 blob 一个 commit；commit 的 parent 是该 ref 的上一 commit；只 fast-forward。

* **commit message 固定**：`w2m joint content <round_id> <kind> <id>`；不含标题、摘要、文件名、diff。

* path 只用 id，不含用户文件名；`..`、绝对路径、盘符、URL 一律拒绝。

* 每机一个 ref，避免并发 push 冲突；relay `refs[].ref` 必须匹配 `^refs/w2m/joint/<round_id>/<machine_id>$`。

### 6.3 发布流程



1. 序列化内容 schema（见 6.5）→ UTF-8 bytes；检查 kind 上限。

2. `sha256(bytes)`；写入临时目录 `<repo>/tmp/<YYYY-MM-DD>/joint-content/...`（Windows 本项目即 `E:\DB\W2M\tmp\<YYYY-MM-DD>\joint-content\`；遵守写入红线，不写系统临时目录）。

3. `git hash-object -w --stdin` 写入对象库（不碰工作树 /index）。

4. 用临时 `GIT_INDEX_FILE` 构造 tree（只含目标 path）→ `git commit-tree` → `git update-ref refs/w2m/joint/<round>/<machine> <commit>`；固定 `GIT_AUTHOR_NAME/EMAIL` 与 `GIT_COMMITTER_NAME/EMAIL` 为 `w2m-joint <joint@w2m.local>`，不读取用户 git 身份。

5. `git push <remote> <commit>:<ref>`；失败按 6.7 处理，不 force。

6. 返回 `{repo_id, ref, commit, path, blob_sha256, blob_bytes}`；构造 `proposal_manifest` 帧。

> 实现时优先复用仓库已有 git 封装；若没有，新增 
>
> `src/plugin/fleet-joint/content-store.mjs`
>
> ，不要在每个调用点拼 git 命令。

### 6.4 拉取与校验



1. 从帧 `refs[0]` 取 `repo_id/ref/commit/path/blob_sha256/blob_bytes`。

2. `git fetch --no-tags <remote> +<ref>:refs/w2m/cache/<round>/<machine>`。

3. 校验 `commit` 等于 fetch 到的 ref head（或可达祖先）；不可达 → `JOINT_CONTENT_REF_MISSING`。

4. `git cat-file blob <commit>:<path>`；长度必须等于 `blob_bytes`；`sha256` 必须等于 `blob_sha256`。

5. 解析 `w2m.joint.content/1`；校验 `round_id`/`kind`/`id` 与帧一致。

6. Proposal：重建 `sections` → `normalizeProposal` → 校验 `proposal_id`、`content_sha256`、`content_bytes`；不一致 → `JOINT_PROPOSAL_HASH_MISMATCH`。

7. 只有 1–6 全过，才 `addProposal`/ 计票；否则不投票、不 ack 内容成功。

### 6.5 内容 schema

Proposal blob：



```
{
  "schema": "w2m.joint.content/1",
  "kind": "proposal",
  "round_id": "jr_20261204_ab12",
  "id": "pr_7c1e5d9a2b3c4d5e",
  "created_at": 1764835100000,
  "payload": {
    "sections": [
      { "title": "方案概览", "content": "……正文……" }
    ],
    "platform": "win32",
    "state": "proposed"
  }
}
```

Report blob：



```
{
  "schema": "w2m.joint.content/1",
  "kind": "report",
  "round_id": "jr_20261204_ab12",
  "id": "rp_1a2b3c4d5e6f7081",
  "created_at": 1764836100000,
  "payload": {
    "summary": "……报告正文……",
    "steps": [{ "step_id": "s1", "status": "done", "note": "……" }]
  }
}
```

Rationale blob：



```
{
  "schema": "w2m.joint.content/1",
  "kind": "rationale",
  "round_id": "jr_20261204_ab12",
  "id": "bl_9f8e7d6c5b4a3928",
  "created_at": 1764836200000,
  "payload": { "text": "……评分理由……" }
}
```

Policy blob：`kind:"policy"`，payload 为现有策略字段；上限 64 KiB。

Final plan blob：`kind:"final_plan"`，payload 为最终方案对象（`sections`/`platform`/`state` 等，不含 relay 元数据）；上限 256 KiB。`close.final_plan_ref` 与 `merge_ready.final_plan_ref` 指向它。

### 6.6 内容上限



| 内容               | 上限      | 说明                                                                                                                                                   |
| ---------------- | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| proposal blob    | 256 KiB | 与 `PROPOSAL_MAX_BYTES` 对齐；正文超限在发布前拒绝                                                                                                                 |
| proposal 段数      | 24      | 与 `PROPOSAL_MAX_SECTIONS` 对齐                                                                                                                         |
| rationale blob   | 8 KiB   | 评分理由，单条                                                                                                                                              |
| report blob      | 256 KiB | 进度 / 结果摘要；大日志走 CI / 产物面，不在这里                                                                                                                         |
| final\_plan blob | 256 KiB | 最终方案正文；只在 git                                                                                                                                        |
| policy blob      | 64 KiB  | 轮次策略                                                                                                                                                 |
| 单轮内容总量           | 64 MiB  | 其中 1 MiB 预留 `final_plan`/`policy`；其余按 64 提案 ×256 KiB + 64 报告 ×256 KiB + 2,048 理由 ×8 KiB ≈ 48 MiB 估算，留有余量；超过拒绝新内容；由 content-store/leader 记账，relay 不可见 |
| blob path        | 256 B   | 只含 id                                                                                                                                                |

### 6.7 内容失败语义



| 场景               | 码                                                             | 行为                                         |
| ---------------- | ------------------------------------------------------------- | ------------------------------------------ |
| git 不可用 / 认证失败   | `JOINT_CONTENT_PUBLISH_FAILED` / `JOINT_CONTENT_FETCH_FAILED` | 不发布帧；重试 3 次（0.5/2/8s）；仍失败则该提案 / 该机不可用      |
| 无读权限             | `JOINT_CONTENT_FETCH_DENIED`                                  | 不投票；标记该机 `content_unavailable`；按 quorum 处理 |
| ref 不存在 / 不可达    | `JOINT_CONTENT_REF_MISSING`                                   | 拒绝该提案；不 ack                                |
| 长度 /hash 不匹配     | `JOINT_CONTENT_HASH_MISMATCH`                                 | 拒绝；告警；不投票                                  |
| schema 不识别       | `JOINT_CONTENT_SCHEMA_UNSUPPORTED`                            | 拒绝；不投票                                     |
| repo 指向 relay 主机 | `JOINT_CONTENT_REPO_FORBIDDEN`                                | 建轮前拒绝；不得改用 relay                           |
| 内容超限             | `JOINT_CONTENT_TOO_LARGE`                                     | 发布前拒绝；不截断                                  |

## 7. 严格限制：传什么、什么内容、多大

### 7.1 允许的数据类别（relay 可见）



| 类别      | 字段示例                                                                           | 约束                                 |
| ------- | ------------------------------------------------------------------------------ | ---------------------------------- |
| 指令      | `type`、`to`、`stage`                                                            | 枚举 / 长度 ≤32                        |
| 状态      | `status`、`transport_state`、`ack`                                               | 枚举 / 长度 ≤32                        |
| 计数      | `proposal_count`、`ballot_count`、`tests{...}`、`bytes`                           | 整数 0..1e9                          |
| 哈希      | `content_sha256`、`blob_sha256`、`state_sha256`、`frame_sha256`、`approval_sha256` | 64 hex                             |
| git ref | `repo_id`、`ref`、`commit`、`path`                                                | 只允许 `refs/w2m/joint/**`、`joint/**` |
| 机器标识    | `machine_id`、`relay_id`、`key_id`                                               | 1..128，字符集受限                       |
| 错误码     | `error_code`、`error_codes[]`                                                   | `^JOINT_[A-Z0-9_]+$`，≤64           |
| 版本 / 时间 | `v`、`protocol`、`ts`、`ttl_ms`、`deadline_at`                                     | 整数 / 短枚举                           |
| 签名      | `sig.alg`、`sig.key_id`、`sig.value`                                             | Ed25519，base64url ≤128             |

### 7.2 禁止的内容类别（relay 绝不可见）



| 类别        | 例子                                                   | 检测                 |
| --------- | ---------------------------------------------------- | ------------------ |
| 提案正文      | `sections[].title/content`、`summary`、Markdown        | 字段名 + 递归扫描         |
| 评分理由      | `rationale`、`comment`、`findings`                     | 字段名 + 长度 / 字符集     |
| 代码 /patch | `patch`、`diff`、`hunk`、`+++`/`---`                    | 字段名 + 内容特征         |
| 产物        | `artifact` 正文、`base64`、二进制                           | 字段名 + base64 长度    |
| 日志        | `stdout`、`stderr`、`log`、`output`                     | 字段名                |
| 会话 / 记忆   | `message`、`content`、`prompt`、`completion`            | 字段名                |
| 凭据        | `token`、`secret`、`password`、`cookie`、`authorization` | 字段名 + 值模式          |
| 本地路径      | `C:\...`、`/Users/...`、`\\server\...`                 | 路径模式；`ref.path` 例外 |
| 自由文本      | 任意长字符串、带换行的字段                                        | 长度 + 换行 + 字段白名单    |

### 7.3 字段级白名单 / 黑名单



* 顶层只允许：`v/kind/frame_id/round_id/type/from/to/seq/ts/ttl_ms/body/refs/prev_sha256/sig`。

* `body` 按 type 精确白名单（5.3）；多一个字段即 `JOINT_RELAY_FIELD_FORBIDDEN`。

* `refs[]` 只允许：`plane/repo_id/ref/commit/path/blob_sha256/blob_bytes`；`plane` 只能 `git`。

* 递归黑名单（任意层级）：`text/content/summary/rationale/comment/title/body/message/patch/diff/stdout/stderr/output/log/prompt/completion/token/secret/password/cookie/authorization/artifact_body`。


  * 按**字段名精确匹配**，不做子串匹配；`content_sha256`、`summary_sha256` 等哈希字段允许，不因包含 `content`/`summary` 被误杀。

  * 顶层 `body` 是信封字段，允许；嵌套 `body` 不允许。

* `path` 只允许在 `refs[].path`；顶层 /body 内出现 `path` 即拒绝。

* `repo_id` 只允许 `^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$` 或 `^github:[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$`；不允许 `://`、`@`、`?`、`#`。

* 字符串禁止 CR/LF/NUL；除 `sig.value` 外禁止 base64 长串；`refs[].path` 禁止 `..`、绝对路径。

### 7.4 尺寸与配额预算



| 项               | 上限                             | 执行点                          |
| --------------- | ------------------------------ | ---------------------------- |
| 单帧              | 16,384 B                       | relay `readRawBody` + 客户端发送前 |
| body            | 9,216 B                        | relay                        |
| refs            | 8 个 × 512 B                    | relay                        |
| 单轮帧数            | 512                            | relay 配额                     |
| 单轮元数据字节         | 2 MiB                          | relay 配额                     |
| 单计划（含 refine）帧数 | 1,024                          | relay 配额                     |
| 单计划元数据字节        | 4 MiB                          | relay 配额                     |
| 单机单轮帧数          | 128                            | relay 配额                     |
| 单机单轮字节          | 64 KiB                         | relay 配额                     |
| 速率              | 120 帧 / 分 / 机；1,200 帧 / 分 / 舰队 | 令牌桶，burst 20                 |
| in-flight       | 8 / 机；64 / 轮                   | relay                        |
| TTL             | 默认 300s，最大 600s                | relay                        |
| 保留              | 关闭后 7 天；未关闭 30 天               | 定时 sweep                     |
| 轮次参与者           | 16                             | 建轮                           |
| 单轮提案            | 64                             | 建轮 / 提案                      |
| 单提案选票           | 64                             | tally                        |

> 帧数与字节数是
>
> **双上限**
>
> ，任一先到即拒绝；2 MiB / 轮不是 “512×16 KiB” 的承诺，而是更严格的字节闸门。按 manifest ~700 B 估算，512 帧约 350 KiB，2 MiB 足够覆盖并留有 5× 余量。
> 64 个提案的 manifest 约 64 × 700 B ≈ 45 KiB，远低于 2 MiB 单轮预算；正文 64 × 256 KiB = 16 MiB 全部在 git，不进 relay。这就是 “控制面兜底” 的体量依据。

### 7.5 relay 侧校验顺序



1. `content-length` / 读取字节 ≤16,384；否则 413。

2. JSON 解析；失败 400。

3. 信封字段精确匹配；版本 /kind/type 校验。

4. `from === device.machine_id`；否则 403。

5. round 存在、未关闭、调用者是参与者；否则 403/409。

6. `sig` 验签（公钥存在）；否则 401/403。

7. `ttl`、`seq`、`prev_sha256`、`frame_id` 重复检查。

8. `body` 白名单 + 递归黑名单 + 长度 / 数组 / 深度。

9. `refs` 白名单 + 路径 / 仓库 /commit 形状。

10. 配额 / 速率。

11. 追加日志 + fsync + 更新 index。

12. 返回 `{ok:true, offset, head_sha256}`。

任何一步失败：**不落盘、不返回 offset**；错误响应只含 code / 字段名 / 上限，不回显 body。

### 7.6 客户端发送前校验



* `assertRelayFrame(frame)` 与 relay 同源（共享 schema），但更严：发送端先检查 “没有正文” 再发布内容。

* 顺序：`assertRelayFrame` → `contentStore.publish` → `relay.publish(frame)`。

* 若内容已发布、帧未发布：保留 orphan blob，重试同一帧；不重新生成内容（避免 hash 变）。

* 若帧已发布、内容不可达：接收端会 `JOINT_CONTENT_REF_MISSING`；发送端必须修复 push，不能重发新内容替换（否则 hash 变，需新 revision）。

### 7.7 负向断言（缺一条不算完成）



```
# 1. relay 状态目录中不存在哨兵正文
$sentinel = 'SENTINEL_DO_NOT_LEAK_7f3a'
$hits = Select-String -Path "$state\joint\**\frames.jsonl" -Pattern $sentinel -SimpleMatch
if ($hits) { throw "relay stored content: $($hits.Path)" }

# 2. 所有落盘帧 ≤ 16384 B
Get-Content "$state\joint\**\frames.jsonl" | ForEach-Object {
  $rec = $_ | ConvertFrom-Json
  $bytes = [Text.Encoding]::UTF8.GetByteCount(($rec.frame | ConvertTo-Json -Depth 20 -Compress))
  if ($bytes -gt 16384) { throw "frame too large: $bytes" }
}

# 3. relay 日志不含哨兵
$logHits = Select-String -Path "$state\logs\*.log" -Pattern $sentinel -SimpleMatch
if ($logHits) { throw "relay log leaked content" }

# 4. 第 513 帧被拒
# 期望 HTTP 429 / code=JOINT_RELAY_QUOTA_EXCEEDED，且 offset 不再增长
```

### 7.8 背压



* 单机 in-flight > 8：`JOINT_RELAY_BACKPRESSURE` 503 + `Retry-After: 1`。

* 轮次配额 > 80%：`heartbeat` 返回 `quota_warn:true`（只加布尔 / 计数，不新增正文）。

* 配额 100%：`JOINT_RELAY_QUOTA_EXCEEDED` 429；不再接受新帧；已落盘帧仍可读。

* 背压不改变状态机；发送端退避重试，超过 TTL / 截止时间按失败语义处理。

## 8. 结果回收

### 8.1 两类结果



| 类型   | 内容                  | 通道            | 回收方式                                 |
| ---- | ------------------- | ------------- | ------------------------------------ |
| 控制结果 | 状态、计数、哈希、错误码、ack    | relay 帧       | `GET /frames` / `/results` / `/acks` |
| 内容结果 | 报告摘要、最终方案正文、测试日志、产物 | git / CI / 本机 | 按 `ref` 拉取；relay 不存                  |

**原则**：relay 的 “结果” 永远只是**索引与状态**；正文必须从内容面取。取不到就显示 `content_unavailable`，不伪造摘要。

### 8.2 `report_manifest` / `report_ack`

`report_manifest` body：



```
{
  "report_id": "rp_1a2b3c4d5e6f7081",
  "step_id": "s3",
  "status": "done",
  "percent": 100,
  "counts": { "steps_total": 5, "steps_done": 5, "tests_total": 42 },
  "error_codes": [],
  "summary_sha256": "…64hex…",
  "summary_ref": 0
}
```



* `summary` 正文在 `report` blob（6.5）；relay 只有 hash + ref。`summary_sha256 = sha256(summary UTF-8 bytes)`，不是 blob 文件哈希。

* initiator 收到后：校验 manifest → 可选拉取 summary → 发 `report_ack{ack:"received"}`；拉取失败发 `ack:"content_missing"`，executor 重推内容（不重发帧，帧幂等）。

* executor 未收到 ack：60s 后重发同一 `frame_id`；最多 5 次；仍无 ack → `JOINT_RELAY_ACK_MISSING` 警告并记入 `close.missing_machines`；不阻塞其他机器，但该轮 `close.status` 不能是 `success`（只能是 `partial` 或 `blocked`）。

### 8.3 offset、ack、补读



| 机制       | 规则                                                                                                                                                                                                          |
| -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `offset` | relay 每轮全局递增，从 1 开始；落盘顺序即 offset 顺序                                                                                                                                                                         |
| `head`   | `GET /head` 返回 `{offset, head_sha256, senders:[{machine_id,last_seq,last_frame_sha256}], frames, bytes}`；`head_sha256` 是 offset 处帧的 `frame_sha256`，`senders[].last_frame_sha256` 是各 sender 链头               |
| 拉取       | `GET /frames?since=<offset>&limit=50`；`since` 是排他水位（返回 `offset > since`，`since=0` 从 1 开始）；`limit` 是上限，服务器同时按 **64 KiB 响应**截断；`has_more`/`next_offset`，`next_offset` 是本次最后返回的 offset（下次 `since=next_offset`） |
| 本地水位     | round 文件持久化 `relay.offset`、`relay.head_sha256`、`relay.applied_frame_ids`（LRU 1024）                                                                                                                          |
| ack      | `POST /ack {offset, frame_sha256}`；`offset` 表示 “已应用到的 offset”（含）；`frame_sha256` 必须是该 offset 帧的哈希；relay 记录 per-machine ack；offset 不得大于 head                                                                  |
| 缺口       | 本地 `last_frame_sha256` 与帧 `prev_sha256` 不匹配 → 停止应用 → `GET frames?since=last_offset` 补读 → 仍不匹配 `JOINT_RELAY_SEQ_GAP`                                                                                         |
| 重启       | relay 从 `frames.jsonl` + `index.json` 恢复；客户端从本地 offset 续读；不重放已应用帧                                                                                                                                           |
| 超保留期     | `JOINT_RELAY_HISTORY_GAP`；从 peer 拉 `round_state_manifest` + 内容 refs 重建；不能重建则新开轮次                                                                                                                            |

> `/ack`
>
>  是
>
> **传输水位**
>
> （读到哪个 offset）；
>
> `report_ack`
>
>  是
>
> **应用级回执**
>
> （报告内容是否收到 / 可取）。两者不互相替代；关闭轮次要求两者都满足。

### 8.4 最终合并结果

`merge_result` body：



```
{
  "merge_id": "mg_5e4d3c2b1a09f8e7",
  "approval_sha256": "…64hex…",
  "status": "merged",
  "result_commit": "9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c4d3e2f1a0b",
  "tests": { "total": 42, "passed": 42, "failed": 0, "skipped": 0 },
  "error_code": null,
  "artifact_hashes": ["…64hex…"]
}
```



* `status ∈ merged|conflict|failed|blocked`。

* 冲突只传 `JOINT_MERGE_CONFLICT` + `tests` 计数；冲突文件列表、diff、日志在 git/CI，不进 relay。

* `artifact_hashes` 最多 16 个；产物本体在数据面；relay 不存。

* `merge_ready` 必须先有本地审批；`merge_result` 必须绑定同一 `approval_sha256`，否则 `JOINT_APPROVAL_MISMATCH`。

### 8.5 丢失、部分成功、quorum



| 场景                     | 结果                                        | 是否可合并                      |
| ---------------------- | ----------------------------------------- | -------------------------- |
| 所有参与者 ack + 内容校验通过     | `success`                                 | 是（审批通过后）                   |
| 部分参与者未 ack，但 quorum 满足 | `partial` + `missing_machines`            | 仅当审批与 quorum 都满足；UI 明示缺失机器 |
| quorum 不满足             | `JOINT_RELAY_QUORUM_LOST` → `aborted`     | 否                          |
| 某提案内容 hash 失败          | 该提案拒绝；不计数                                 | 其他提案可继续                    |
| 最终方案内容取不到              | `blocked` / `content_unavailable`         | 否                          |
| relay 日志损坏 / 缺口不可补     | `JOINT_RELAY_LOG_CORRUPT` / `HISTORY_GAP` | 否；需恢复或新轮                   |

### 8.6 操作员审计视图



* `GET /results`：只返回 `reports[]`、`merge`、`close`、`missing_machines`、`head`；无正文。

* `GET /frames`：operator token 可读，用于审计；响应仍只有控制帧。

* `w2m joint relay export <round>`：导出 JSONL 元数据；不导出内容。

* `w2m joint relay verify <round>`：校验 hash 链、签名、offset 连续性；不拉内容。

* `w2m joint content fetch <round>`：显式从 git 拉正文；这是数据面动作，不是 relay 动作。

## 9. 失败语义

### 9.1 错误信封



```
{
  "protocol_version": "…",
  "ok": false,
  "error": {
    "code": "JOINT_RELAY_FIELD_FORBIDDEN",
    "retryable": false,
    "retry_after_ms": null,
    "detail": { "field": "body.text", "limit_bytes": 16384 }
  }
}
```



* `detail` 只允许字段名 / 上限 / 枚举 / 机器 id；不允许回显原值。

* 用户可见文案由客户端按 code 生成，relay 不返回自由文本 `message`。

### 9.2 错误码表



| code                               | HTTP | 可重试 | 终态 | 含义 / 动作                                      |
| ---------------------------------- | ---- | --- | -- | -------------------------------------------- |
| `JOINT_RELAY_UNSUPPORTED`          | 404  | 否   | 是  | relay 未启用 / 旧版本；回退 P2P 或升级                   |
| `JOINT_RELAY_DISABLED`             | 404  | 否   | 是  | 开关 off；不暴露端点存在性                              |
| `JOINT_RELAY_VERSION_UNSUPPORTED`  | 400  | 否   | 是  | 帧 / 端点版本不匹配；升级                               |
| `JOINT_RELAY_NOT_PARTICIPANT`      | 403  | 否   | 是  | 非参与者；检查成员表                                   |
| `JOINT_RELAY_ROUND_NOT_FOUND`      | 404  | 否   | 是  | round 不存在 / 已清理                              |
| `JOINT_RELAY_ROUND_CLOSED`         | 409  | 否   | 是  | 已关闭；只读                                       |
| `JOINT_RELAY_TRANSPORT_MISMATCH`   | 409  | 否   | 是  | round 已绑定另一 transport；新轮或恢复                  |
| `JOINT_RELAY_FRAME_TOO_LARGE`      | 413  | 否   | 是  | 帧 >16 KiB；改 manifest / 分页                    |
| `JOINT_RELAY_FRAME_NOT_JSON`       | 400  | 否   | 是  | 非 JSON；修复发送端                                 |
| `JOINT_RELAY_FRAME_INVALID`        | 400  | 否   | 是  | 信封 / 类型 / 字段形状错误                             |
| `JOINT_RELAY_FIELD_FORBIDDEN`      | 422  | 否   | 是  | 出现正文 / 黑名单字段；删除后重发                           |
| `JOINT_RELAY_FIELD_LIMIT`          | 422  | 否   | 是  | 超长 / 数组 / 深度；缩小                              |
| `JOINT_RELAY_REF_INVALID`          | 422  | 否   | 是  | ref/path/commit 形状错误                         |
| `JOINT_RELAY_HASH_INVALID`         | 422  | 否   | 是  | hash 非 64 hex                                |
| `JOINT_RELAY_SIGNATURE_INVALID`    | 401  | 否   | 是  | 验签失败；检查密钥                                    |
| `JOINT_RELAY_KEY_UNREGISTERED`     | 403  | 否   | 是  | 成员公钥未注册；先注册                                  |
| `JOINT_RELAY_SEQ_REPLAY`           | 409  | 否   | 是  | seq 回退 / 分叉；从 head 恢复                        |
| `JOINT_RELAY_SEQ_GAP`              | 409  | 是   | 否  | 缺帧；补读后重试                                     |
| `JOINT_RELAY_TTL_EXPIRED`          | 410  | 否   | 是  | 帧过期；重发新帧（新 seq）                              |
| `JOINT_RELAY_DUPLICATE`            | 200  | —   | 否  | 幂等重复；用返回 offset                              |
| `JOINT_RELAY_FRAME_ID_COLLISION`   | 409  | 否   | 是  | 同 `frame_id` 不同 `frame_sha256`；拒绝并告警         |
| `JOINT_RELAY_QUOTA_EXCEEDED`       | 429  | 否   | 是  | 轮次 / 计划配额满；新轮或提额（需改常量）                       |
| `JOINT_RELAY_RATE_LIMITED`         | 429  | 是   | 否  | 退避 `Retry-After`                             |
| `JOINT_RELAY_BACKPRESSURE`         | 503  | 是   | 否  | in-flight 满；退避                               |
| `JOINT_RELAY_STORE_UNAVAILABLE`    | 503  | 是   | 否  | fsync / 磁盘失败；恢复后重试                           |
| `JOINT_RELAY_LOG_CORRUPT`          | 500  | 否   | 是  | hash 链断；恢复备份                                 |
| `JOINT_RELAY_HEAD_MISMATCH`        | 409  | 否   | 是  | 本地水位 > relay head；需人工                        |
| `JOINT_RELAY_HISTORY_GAP`          | 410  | 否   | 是  | 超保留期；从 peer 重建或新轮                            |
| `JOINT_RELAY_PARTIAL`              | 200  | —   | 否  | 部分 ack；结果状态 `partial`                        |
| `JOINT_RELAY_ACK_MISSING`          | 200  | —   | 否  | 应用级 ack 缺失；只告警，不伪造成功                         |
| `JOINT_RELAY_QUORUM_LOST`          | 409  | 否   | 是  | quorum 不足；abort                              |
| `JOINT_RELAY_TIMEOUT`              | 504  | 是   | 否  | 截止时间到；可恢复 / 中止                               |
| `JOINT_RELAY_TALLY_MISMATCH`       | 409  | 否   | 是  | 复算不一致；停止 close                               |
| `JOINT_RELAY_BALLOT_INCOMPLETE`    | 409  | 是   | 否  | 选票分页缺页；补发缺失页后再 tally                         |
| `JOINT_RELAY_STATE_MISMATCH`       | 409  | 否   | 是  | `state_sha256` 不一致；停止 close                  |
| `JOINT_CONTENT_PLANE_UNAVAILABLE`  | —    | 是   | 否  | git 不可达；修复后重试                                |
| `JOINT_CONTENT_PUBLISH_FAILED`     | —    | 是   | 否  | push 失败；重试 / 检查权限                            |
| `JOINT_CONTENT_FETCH_FAILED`       | —    | 是   | 否  | fetch 失败；重试                                  |
| `JOINT_CONTENT_FETCH_DENIED`       | —    | 否   | 是  | 无读权限；加 ACL                                   |
| `JOINT_CONTENT_REF_MISSING`        | —    | 是   | 否  | ref/commit 不可达；重推                            |
| `JOINT_CONTENT_HASH_MISMATCH`      | —    | 否   | 是  | 内容被改 / 错 ref；拒绝                              |
| `JOINT_CONTENT_SCHEMA_UNSUPPORTED` | —    | 否   | 是  | schema 版本不识别                                 |
| `JOINT_CONTENT_REPO_FORBIDDEN`     | —    | 否   | 是  | repo 指向 relay；换私有仓库                          |
| `JOINT_CONTENT_TOO_LARGE`          | —    | 否   | 是  | 超内容上限；拆分 / 精简                                |
| `JOINT_PROPOSAL_HASH_MISMATCH`     | —    | 否   | 是  | 重建后的 proposal\_id/content\_sha256 与帧不一致；拒绝投票 |
| `JOINT_TRANSPORT_UNAVAILABLE`      | —    | 否   | 是  | P2P 与 relay 都不可用；不建轮                         |
| `JOINT_RELAY_PEER_UNSUPPORTED`     | —    | 否   | 是  | 有 peer 无 capability / 版本；列 id                |
| `JOINT_APPROVAL_REQUIRED`          | —    | 否   | 否  | 缺最终审批；不合并                                    |
| `JOINT_APPROVAL_EXPIRED`           | —    | 否   | 是  | 审批过期；重新审批                                    |
| `JOINT_APPROVAL_MISMATCH`          | —    | 否   | 是  | 审批哈希与最终方案不匹配                                 |
| `JOINT_MERGE_CONFLICT`             | —    | 否   | 否  | 合并冲突；人工处理                                    |
| `JOINT_MERGE_FAILED`               | —    | 是   | 否  | 测试 / 构建失败；看内容面日志                             |

### 9.3 传输状态机



```
negotiating ──ok──▶ active
     │                 ├──relay timeout──▶ suspended ──resume──▶ active
     │                 ├──quota/terminal──▶ aborted
     │                 └──close──▶ draining ──all ack──▶ closed
     └──fail──▶ rejected（终态）
```



* `JOINT_RELAY_BACKPRESSURE`（503）只表示 in-flight 满，**不改变状态**；退避后重试。

* `suspended`：本地 round 保留，`relay.offset/head_sha256` 保留；恢复条件 = relay head 与本地水位一致或可补齐；否则 `JOINT_RELAY_HEAD_MISMATCH` → 人工。

* `aborted`：终态；不自动续跑；内容仍在 git，可审计；新轮需新 `round_id`。

* `closed`：只读；保留 7 天元数据。

### 9.4 重试与退避



| 操作         | 重试     | 退避                    | 幂等                    |
| ---------- | ------ | --------------------- | --------------------- |
| 发布帧        | 最多 5 次 | 0.5/1/2/4/8s + jitter | `frame_id` 去重         |
| 拉取帧        | 最多 5 次 | 1/2/4/8/16s           | offset 只读             |
| 内容 publish | 最多 3 次 | 0.5/2/8s              | commit/ref 幂等；不 force |
| 内容 fetch   | 最多 3 次 | 1/2/4s                | 只读                    |
| ack        | 最多 3 次 | 1/2/4s                | offset 幂等             |
| 审批校验       | 不重试    | —                     | 失败即 blocked           |

超过重试 / 截止时间：按 9.5/9.6 进入 `suspended`/`aborted`/`partial`；不无限重试。

### 9.5 部分成功与 quorum



* 沿用现有 PlanB quorum，不因 relay 改变。

* `partial` 只在 “quorum 满足、但部分参与者未确认 / 内容不可用” 时出现；`missing_machines` 明列。

* `partial` 可合并的前提：审批通过 + quorum 满足 + 最终方案内容 hash 校验通过。

* 任何 “最终方案内容取不到” 都不是 `partial`，而是 `blocked`。

### 9.6 fail-closed 清单

以下任一成立，**不建轮 / 不合并 / 不 close 成功**：



1. 内容面不可用或 repo 指向 relay；

2. 任一参与者无 `relay-control` capability / 版本不足；

3. relay 未声明 `joint_relay.v=1`；

4. 成员公钥未注册（D3=A）；

5. 帧出现正文 / 黑名单字段；

6. 内容 hash /proposal id /state hash 不一致；

7. 审批缺失 / 过期 / 哈希不匹配；

8. relay 日志 hash 链断或历史缺口不可补；

9. quorum 不足；

10. 帧超过 16 KiB 或配额满。

### 9.7 恢复与回滚



* **恢复**：`suspended` 时，先 `GET /head` 对齐 offset；补读缺口；校验 `head_sha256`；再恢复发送。不能对齐 → 人工。

* **回滚**：`--joint-relay-fallback=off` + 重启；进行中的 relay 轮次标记 `suspended`，不自动转 P2P；内容仍在 git；新轮走 P2P。

* **不删除**：relay 元数据按保留期清理；不提供 “删轮” 快捷操作，避免误删审计证据（如确需，operator 单独审批）。

### 9.8 用户可见文案原则



| 场景                     | 文案                                                    |
| ---------------------- | ----------------------------------------------------- |
| P2P 断、relay 未启用        | “P2P 不可用，relay 控制面未启用；PlanB 未启动。请开启 relay 兜底或修复 P2P。” |
| P2P 断、relay 可用、git 不可用 | “relay 可用，但 git 内容面不可访问；为避免正文过 relay，PlanB 已拒绝启动。”    |
| quorum 不足              | “Relay 控制面未达到 quorum（缺少：…）；本轮已中止，未合并。”                |
| 审批缺失                   | “最终方案缺少二次审批；未合并。”                                     |
| 内容 hash 失败             | “方案正文哈希不匹配，已拒绝该方案；未计入投票。”                             |
| 历史缺口                   | “本机离线超过 relay 保留期，无法补齐控制帧；请从 peer 重建或新开轮次。”           |

## 10. 安全与红线

### 10.1 威胁模型



| 威胁                     | 影响                 | 缓解                                                       |
| ---------------------- | ------------------ | -------------------------------------------------------- |
| relay 运营方读取元数据         | 可见机器 id、hash、计数、时间 | 可接受；正文不在 relay；元数据保留 7 天                                 |
| relay 篡改 / 重排帧         | 状态错乱               | Ed25519 + `seq` + `prev_sha256` + `state_sha256` + 接收端复算 |
| 恶意成员发大帧 / 垃圾帧          | DoS / 配额耗尽         | 16 KiB + 字段白名单 + per-machine 配额 + 速率限制                   |
| 恶意成员发伪造正文              | 投票被误导              | 内容 hash + proposal id 重算 + git ACL；不信任 relay             |
| relay 被指向为内容仓库         | 正文落到 relay         | `content_repo` host 检查 + `JOINT_CONTENT_REPO_FORBIDDEN`  |
| git 仓库公开               | 正文泄露               | 私有仓库；建轮前检查可见性；不满足则拒绝兜底                                   |
| commit message/path 泄露 | 标题 / 文件名泄露         | 固定 commit message；path 只用 id                             |
| 日志 / 错误回显正文            | 旁路泄露               | 只记 code / 字段 / 上限；负向测试哨兵                                 |
| 重放旧帧                   | 重复投票 / 关闭          | `frame_id` + `seq` + TTL + round\_id 绑定                  |
| 跨轮重放                   | 状态污染               | 签名含 round\_id；relay 主键 round\_id                         |
| 审批伪造                   | 未授权合并              | 本地 `plan-store` 验签；relay 只传 hash                         |

### 10.2 relay 可见 / 不可见矩阵



| 数据                                             | relay 可见 | 说明                       |
| ---------------------------------------------- | -------- | ------------------------ |
| machine\_id / relay\_id / key\_id              | 是        | 路由与审计必需                  |
| proposal\_id / report\_id / merge\_id          | 是        | 索引                       |
| content\_sha256 / blob\_sha256 / state\_sha256 | 是        | 哈希，用户明确允许                |
| git ref / commit / path                        | 是        | 只含 round/kind/id；不含用户文件名 |
| 分数 / 维度 / 计数 / 状态 / 错误码                        | 是        | 控制元数据                    |
| 提案标题 / 正文 / 段落                                 | 否        | 只在 git                   |
| 评分理由 / 评论                                      | 否        | 只在 git                   |
| 报告摘要 / 步骤说明                                    | 否        | 只在 git                   |
| 最终方案正文                                         | 否        | 只在 git                   |
| 代码 /patch/diff                                 | 否        | git 数据面                  |
| 产物 / 截图 / 日志 /stdout/stderr                    | 否        | CI / 数据面                 |
| 会话 / 记忆 / 审批正文                                 | 否        | 本机 /git                  |
| token / 密钥 / 密码                                | 否        | 永不入帧                     |

### 10.3 重放 / 篡改 / 伪造



* 发送端签名覆盖 `round_id/from/type/seq/body/refs/prev_sha256`；relay 改任何字段都会验签失败。

* `frame_id` 由规范化内容生成；relay 不能改 `frame_id` 而不改内容。

* `prev_sha256` 形成每 sender 链；relay 插入 / 删除帧会导致后续链断。

* `state_sha256` 绑定控制投影；close 时全员复算，单点篡改无法 close。

* 审批哈希绑定最终方案内容；relay 不能替换最终方案而不被发现。

### 10.4 内容泄露面清单



| 面                    | 检查                                        |
| -------------------- | ----------------------------------------- |
| relay `frames.jsonl` | 负向哨兵测试；字段白名单                              |
| relay 日志             | 只记 frame\_id/type/from/size/offset/code   |
| relay 错误响应           | 不回显 body；只字段名 / 上限                        |
| relay metrics        | 不把 round\_id/proposal\_id 放标签；只 type/code |
| git commit message   | 固定模板；不含标题 / 摘要                            |
| git path             | 只 id；不含用户文件名                              |
| 客户端日志                | 不打印 proposal 正文；审计只记 hash/count           |
| 导出命令                 | 只导出元数据；正文需显式 `content fetch`              |

### 10.5 准入与权限



* 建轮：initiator 设备 token + 签名；operator 只审计，不代建（代建会破坏 `from` 绑定）。

* 发帧：参与者设备 token；`from` 必须匹配；非参与者 403。

* 读帧：参与者；operator 可审计。

* ack：参与者本人；不能代 ack。

* 成员公钥：注册时写入 `public_key`；relay 帧要求存在（D3=A）。

* 项目 / 舰队边界：`fleet_id` 由认证设备派生，不接受 body 声明；`project_id` 从 `round_open` 读取并校验调用者属于该项目；跨舰队 / 项目不可见。

## 11. 兼容、版本、发布

### 11.1 capability 协商

`GET /v1/meta` 增加：



```
{
  "features": {
    "joint_relay": {
      "v": 1,
      "max_frame_bytes": 16384,
      "content_planes": ["git"],
      "frame_types": ["round_open", "proposal_manifest", "proposal_sync_request", "proposal_sync_page", "scoring_open", "ballot", "tally", "refine_open", "refine_ballot", "refine_tally", "round_state_manifest", "report_manifest", "report_ack", "merge_ready", "merge_result", "close", "heartbeat", "abort"],
      "retention_days": 7
    }
  }
}
```

`open`/`invite` 增加：



```
{
  "transports": ["p2p", "relay-control"],
  "relay_id": "relay-43-166-20-228",
  "content_repo": { "repo_id": "github:example/w2m-content", "default_branch": "main" }
}
```

设备注册 / 心跳的 `caps` 增加（peer 侧权威能力）：



```
{
  "joint_relay": {
    "v": 1,
    "transports": ["p2p", "relay-control"],
    "content_planes": ["git"],
    "frame_types": ["round_open", "proposal_manifest", "proposal_sync_request", "proposal_sync_page", "scoring_open", "ballot", "tally", "refine_open", "refine_ballot", "refine_tally", "round_state_manifest", "report_manifest", "report_ack", "merge_ready", "merge_result", "close", "heartbeat", "abort"]
  }
}
```

### 11.2 混舰队矩阵



| initiator     | peer                | relay      | 结果                                       |
| ------------- | ------------------- | ---------- | ---------------------------------------- |
| 3.10+ / relay | 3.10+ / relay       | 3.10+      | relay 轮次可用                               |
| 3.10+ / relay | 3.9.x/ 无 capability | 3.10+      | `JOINT_RELAY_PEER_UNSUPPORTED`；P2P 可用则回退 |
| 3.10+ / relay | 3.10+ / relay       | 3.9.x（无端点） | `JOINT_RELAY_UNSUPPORTED`；P2P 可用则回退      |
| 3.10+ / p2p   | 任意                  | 任意         | 原 P2P 行为不变                               |
| 3.9.x         | 3.10+ / relay       | 任意         | 旧 peer 不加入 relay 轮次；P2P 可用则 P2P          |

### 11.3 版本建议



* 目标版本：`v3.9.5`（新 capability + 新端点 + 新帧族；P2P v1 不变）。

* `v3.9.3` 已 tag，不改；relay 3.9.5 先部署，插件 3.9.5 后发。

* 用户 D4 已选 patch `3.9.5`；release note 必须明确 “新增协议能力”，避免舰队误以为只是修 bug。

### 11.4 发布与灰度



1. 部署 relay 3.9.5：CLI 默认 `auto`，端点可用；回滚用 `--joint-relay-fallback=off`（404），验证不影响旧路由；`off` 时客户端即使显式 `transport=relay-control` 也必须失败（`JOINT_RELAY_DISABLED`），不能用参数绕过运维开关。

2. 发布插件 3.9.5：默认 `auto`；P2P 可用时行为不变，P2P 不就绪才走 relay。

3. 选 2 台（TOF + Mac）开 `auto`；禁用 P2P（防火墙 / 不挂 pool）跑一轮 PlanB；验证 relay 只含元数据、git 内容 hash 一致。

4. 扩到 3 台（+HSD）；再扩到 5 台。

5. 观察 24h：帧大小、配额、ack lag、内容失败率、relay 日志哨兵。

6. 舰队配置切 `auto`；`require` 只用于演练。

### 11.5 回滚



* 配置回 `off` + 重启；进行中轮次 `suspended`，不自动转 P2P；新轮 P2P。

* relay 端点可回 404（不删数据）；保留 7 天。

* 插件回滚到 3.9.3：旧插件不读 relay 轮次；本地 round 保留，但无法继续 relay 轮；需新轮。

* 内容不回滚：git 中的 blob 是审计证据；不 force-push。

## 12. 实现落点（文件级，不含代码）

### 12.1 新增



| 文件                                            | 职责                                                                    |
| --------------------------------------------- | --------------------------------------------------------------------- |
| `src/util/joint-frame.mjs`                    | 帧 schema、canonical、frame\_id、签名 / 验签、字段白名单、递归黑名单（relay 与 plugin 共享，避免 relay→plugin 上行依赖） |
| `src/plugin/fleet-joint/relay-bus.mjs`        | `/v1/joint/**` 客户端：publish/read/head/ack/results；重试 / 退避；只接受控制帧       |
| `src/plugin/fleet-joint/content-store.mjs`    | git blob 发布 / 拉取 / 校验；repo host 检查；固定 commit message                  |
| `src/plugin/fleet-joint/relay-projection.mjs` | 完整 round → 控制投影；`state_sha256`；禁止正文                                   |
| `src/relay/joint-relay.mjs`                   | relay 侧纯域：限额、校验、append/read、ack、配额、hash 链                             |
| `src/relay/joint-store.mjs`                   | `<state>/joint/<round>/frames.jsonl` + `index.json`；fsync / 恢复 /sweep |
| `src/util/canonical-json.mjs`                 | 共享 canonicalJson（从 `project-sync.mjs` 抽取，保持行为一致）                      |

### 12.2 修改



| 文件                                    | 修改点                                                                                                                              | 约束                       |
| ------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- | ------------------------ |
| `src/plugin/fleet-joint/service.mjs`  | `open` 增加 transport 协商；`propose`/`report`/`sync`/`close` 在 `round.transport==='relay-control'` 时走 relay 分支；新增 `ingestRelayFrame` | P2P 分支不改语义；只在入口分叉        |
| `src/plugin/fleet-joint/protocol.mjs` | 增加 content schema、控制投影、relay 类型常量；不改 P2P `PROPOSAL` 结构                                                                           | 旧 round 可读               |
| `src/plugin/fleet-joint/p2p-bus.mjs`  | **不改**                                                                                                                           | 保持 “无 relay fallback” 声明 |
| `src/relay/server.mjs`                | 新增 `/v1/joint/**` 路由；复用设备鉴权；`readRawBody(req, 16384)`；建轮按 `participants[].machine_id` 校验 `device.caps.joint_relay`；开关 off 时 404  | 最小增量 diff；不碰任务 / 结果路由    |
| `src/relay/redline-guard.mjs`         | 新增 `guardJointRelayFrame`，复用 `redline-core` 常量                                                                                   | 不复制一套限额                  |
| `src/util/redline-core.mjs`           | 增加 joint 帧字段白名单 / 黑名单常量（若共享更合适）                                                                                                  | 保持 16 KiB 单一来源           |
| `bin/w2m-rabbit.mjs`                  | 增加 \`--joint-relay-fallback=off                                                                                                  | auto                     |
| `src/relay/state.mjs`                 | 如状态目录 / 时钟注入需要，增加 joint store 装配                                                                                                 | 不改变现有状态机                 |

### 12.3 接口签名（设计级）



```
buildRelayFrame({ round_id, from, type, seq, body, refs, prev_sha256, now, ttl_ms })
  -> { ok:true, frame, bytes } | { ok:false, code, detail }

parseRelayFrame(payload)
  -> { ok:true, frame } | { ok:false, code }

validateRelayFrame(frame)
  -> { ok:true } | { ok:false, code, detail }

canonicalFrame(frame) -> string
frameSha256(frame) -> hex64
signRelayFrame(frame, privateKey) -> frame
verifyRelayFrame(frame, publicKey) -> boolean

class FleetJointRelayBus {
  ensureRound(openFrame) -> {ok, offset, head_sha256}
  publish(frame) -> {ok, offset, duplicate}
  read({since, limit}) -> {frames[], next_offset, head_sha256}
  head() -> {offset, head_sha256, senders[]}
  ack({offset, frame_sha256}) -> {ok}
  results() -> {reports[], merge, close, missing_machines[]}
}

class JointContentStore {
  publish({roundId, machineId, kind, id, payload}) -> {ref, commit, path, blob_sha256, blob_bytes}
  fetch(ref) -> {payload, blob_sha256, blob_bytes}
  verify(ref) -> {ok} | {ok:false, code}
}
```

### 12.4 集成点（按现有行号）



* `service.mjs:393-398`：`open` 的 PlanB 硬门改为 `negotiateTransport()`；`transport=p2p` 或 `auto` 且 P2P ready → 原 P2P 逻辑；`transport=relay-control` 或 `auto` 且 P2P 未就绪 → relay 条件满足则 `ensureRound`。

* `service.mjs:1321-1389`：`propose` 在 relay 模式改为 `contentStore.publish` + `proposal_manifest`；P2P 分支原样保留。

* `service.mjs:1449-1472`：`requestProposalSync` 在 relay 模式发 `proposal_sync_request`；不再依赖 `bus.sendTo`。

* `service.mjs:2391-2435`：`report` 在 relay 模式发 `report_manifest`；`summary` 正文走 git。

* `service.mjs:2347`：`ROUND_STATE` 仅 P2P；relay 模式发 `round_state_manifest`。

* `server.mjs:1295` 之后：设备鉴权区新增 `/v1/joint/**`；`readRawBody` 上限 16 KiB。

* `redline-guard.mjs:57-91`：新增 joint 守卫，复用 `guardDeclaredPlane` 思路；不允许 `data` plane。

* `plan-store.mjs:315`：合并前仍调用 `assertDispatchAllowed`；relay 帧只提供 `approval_sha256`。

### 12.5 不碰



* 不改 `p2p-bus.mjs` 的 “无 fallback” 语义；relay 是新 bus，不是 P2P 内部 fallback。

* 不改现有 `/v1/task`、`/v1/result`、`/v1/heartbeat` 行为。

* 不改 DSH 客户端 profile、不热加载 DSH。

* 不在 `release/v3.9.3` 上实现；新分支 `feat/joint-relay-fallback`，目标 `3.9.5`。

## 13. 测试与验收

### 13.1 单测



| 用例                                           | 断言                               |
| -------------------------------------------- | -------------------------------- |
| 最小 `proposal_manifest`                       | 通过；字节 ≤16 KiB                    |
| 16,383 / 16,384 / 16,385 B                   | 前两者过，16,385 拒绝 413               |
| `body.text` / `summary` / `patch` / `stdout` | 全部 `JOINT_RELAY_FIELD_FORBIDDEN` |
| base64 1 KiB / 绝对路径 / `repo_id` 含 `://`      | 全部拒绝                             |
| `seq` 跳号 / 回退 / `prev_sha256` 断链             | 对应 `SEQ_GAP` / `SEQ_REPLAY`      |
| 重复 `frame_id`                                | 200 duplicate，offset 不变          |
| 同 `frame_id` 不同 payload                      | 409 `FRAME_ID_COLLISION`，不落盘     |
| TTL 过期                                       | 410                              |
| 512/513 帧                                    | 第 513 帧 429，offset 不增长           |
| 未注册公钥                                        | 403                              |
| 签名篡改                                         | 401                              |

### 13.2 合同测试



* 用假 relay HTTP server + 假 git bare repo，跑 `FleetJointRelayBus` 与 `JointContentStore` 的请求 / 响应形状。

* 用同一组帧分别走 P2P 与 relay，比较 `publicRound` 控制字段（忽略正文 / 传输元数据）一致。

* `state_sha256` 在 P2P/relay 两种绑定下应一致（控制投影相同）。

### 13.3 两机 e2e（无 P2P）



1. 临时 bare git repo；两台 in-process service；`bus=null`；relay 用内存 / 临时目录。

2. A `open(transport=relay-control)`；B `GET frames` 建 round。

3. A/B 各发 1 个 proposal（正文进 git）；互拉、校验、投票。

4. A tally、close；B 复算 state hash；双方 `close` ack。

5. 断言：relay store 无正文；所有帧 ≤16 KiB；proposal hash 一致；round `closed`。

### 13.4 负向 / 红线



* 发送端尝试 `body.summary`：客户端 `assertRelayFrame` 直接拒绝，不 publish 内容。

* relay 收到哨兵正文：422，且 `frames.jsonl`/ 日志无哨兵。

* `content_repo` 指向 relay host：建轮前 `JOINT_CONTENT_REPO_FORBIDDEN`。

* 内容 hash 篡改：接收端 `JOINT_CONTENT_HASH_MISMATCH`，不投票。

* 审批缺失 / 过期：`merge_ready` 拒绝；不合并。

* 非参与者读 / 写：403。

### 13.5 故障注入



| 注入                     | 期望                                                |
| ---------------------- | ------------------------------------------------- |
| relay 在 append 后、响应前崩溃 | 客户端重试 duplicate；offset 不重复                        |
| fsync 失败               | 503；不返回 offset；客户端重试                              |
| relay 重启               | 从 jsonl 恢复；客户端从 offset 续读                         |
| 删除中间一行                 | `JOINT_RELAY_LOG_CORRUPT`；拒绝继续                    |
| git push 403           | `JOINT_CONTENT_FETCH_DENIED`/`PUBLISH_FAILED`；不投票 |
| git blob 被改            | `HASH_MISMATCH`；拒绝                                |
| 一台机器离线超过保留期            | `HISTORY_GAP`；从 peer 重建或新轮                        |
| 网络分区 30s               | 重试后恢复；seq/offset 对齐                               |

### 13.6 验收断言（实现后执行）



```
# A. 两机 relay-only PlanB 成功
# 期望：round.status=closed, close.status=success, relay 元数据 ≤2 MiB, 所有帧 ≤16384 B

# B. relay 状态目录无正文哨兵
$sentinel = 'SENTINEL_DO_NOT_LEAK_7f3a'
if (Select-String -Path "$state\joint\**\frames.jsonl" -Pattern $sentinel -SimpleMatch) { throw 'leak' }

# C. 内容 hash 一致
# 对每个 proposal：git cat-file blob <commit>:<path> | sha256 == frame.body.blob_sha256
# 重建 sections 后 proposal_id == frame.body.proposal_id

# D. 审批门
# 删除 approval 后 merge_ready 必须 JOINT_APPROVAL_REQUIRED

# E. 配额
# 第 513 帧必须 429，offset 不增长

# F. 重放
# 从 offset=0 重放，state_sha256 与 close.state_sha256 一致
```

### 13.7 真机矩阵



| 场景                           | 机器        | 期望                            |
| ---------------------------- | --------- | ----------------------------- |
| P2P 全断，relay + git 可用        | TOF + Mac | success                       |
| P2P 全断，relay 可用，Mac 无 git 权限 | TOF + Mac | partial/blocked，不伪造           |
| P2P 全断，relay 不可用             | TOF + Mac | `JOINT_TRANSPORT_UNAVAILABLE` |
| P2P 可用                       | 任意        | 走 P2P，relay 帧为 0              |
| relay 重启                     | TOF + Mac | 恢复后继续，无重复                     |
| 5 台舰队                        | 5 机       | quorum/partial 正确             |

## 14. 风险、开放问题、工作量

### 14.1 风险



| 风险                     | 等级 | 缓解                                               |
| ---------------------- | -- | ------------------------------------------------ |
| git 内容面成为新的单点          | 高  | 建轮前检查；失败关闭；不把 relay 当备胎                          |
| 成员公钥未注册导致 relay 轮次不可用  | 中  | D3 先补注册；建轮前逐机检查成员表 `public_key`                  |
| 16 KiB 帧对 64 提案的同步分页复杂 | 中  | `proposal_sync_page` 每帧 8 项；客户端分页                |
| relay 单点无 HA           | 中  | 一轮一 relay；日志损坏即失败；内容仍在 git                       |
| 元数据侧信道（hash 相等）        | 低  | hash 是允许项；可选 per-round salt（后续）                  |
| 旧 peer 误入 relay 轮次     | 中  | capability 硬门 + 混舰队矩阵                            |
| relay 存储增长             | 低  | 512 帧 / 轮、2 MiB / 轮、7 天保留                        |
| 审批哈希绑定错误               | 高  | `final_plan_sha256` + `approval_sha256` 双绑定；本地校验 |

### 14.2 开放问题



1. **D1–D6 需拍板**（见 0.1）。

2. git 远端具体仓库：用现有 W2M 私有仓库，还是新建专用内容仓库？需确认私有可见性与五机 ACL；示例 `github:example/w2m-content` 只是占位，不代表要新建仓库。

3. 成员公钥注册覆盖率：五机是否都已 `public_key`？未注册则 D3=A 不可启用。

4. `repo_id` 的规范化：`github:owner/repo` 是否足够，还是要支持自建 git host？自建 host 需 allowlist，仍不得是 relay。

5. 保留期 7 天是否满足审计？如需 30 天，只改常量，不改变协议。

6. 是否允许 operator 读帧做审计？默认允许（元数据），需在权限模型确认。

### 14.3 工作量（粗估）



| 工作                                         | 人日            |
| ------------------------------------------ | ------------- |
| 帧 schema / 签名 / 校验 + 单测                    | 3             |
| relay store/routes/ 配额 / 恢复 + 单测           | 4             |
| git content store + 校验 + 失败语义              | 3             |
| service 集成（open/propose/sync/report/close） | 4             |
| 两机 e2e + 故障注入 + 真机                         | 3             |
| 文档 / 发布 / 灰度                               | 1             |
| **合计**                                     | **18 人日（±3）** |

### 14.4 停止条件

出现以下任一，停止实现并回到用户裁决：



* 用户要求 “正文也走 relay”；

* git 远端必须放在 relay 主机；

* 五机无法获得私有 git 读权限；

* 成员公钥无法注册且不接受 D3=B；

* relay 无法持久化 /fsync；

* 旧 peer 必须无条件加入 relay 轮次；

* 16 KiB 帧无法容纳控制投影（需重新设计分页，而不是放大帧）。

### 14.5 评审检查清单



* [ ] 是否明确 “relay 只传元数据、正文走 git”？

* [ ] 是否列出 18 种帧的 body 白名单与 16 KiB 上限？

* [ ] 是否给出结果回收（offset/ack/ 补读 /merge\_result）？

* [ ] 是否给出失败语义（错误码 / 重试 /quorum/fail-closed）？

* [ ] 是否明确协议变更点与兼容矩阵？

* [ ] 是否明确审批链不变？

* [ ] 是否给出可执行的负向断言与验收断言？

* [ ] 是否明确版本 `3.9.5` 与灰度 / 回滚？



