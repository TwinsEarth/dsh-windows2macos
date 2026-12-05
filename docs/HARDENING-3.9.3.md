# W2M 3.9.3 加固报告：缺陷 → 改动 → 证据

> **基线**：仓库 `E:\DB\W2M`，分支 `release/v3.9.2`，HEAD `a8f8138`（= 已发布 v3.9.2），本轮目标版本 **3.9.3**。
> **范围**：本报告只覆盖本轮工作树内的代码加固与其本机套件证据；未执行任何 commit / push / tag / Release / `npm publish`。
> **档位**：3.9.3 为未发布档位；版本号已在 7 处清单文件统一（见 §5.2 与 §6）。
> **证据分级**：
> - 【实测】本机用 Node v24.21.0 跑过对应套件，数字来自测试运行输出。
> - 【代码锚点】只读源码定位到的 `file:line`，未在本机复现运行时行为。
> - 【真机背景】来自 2026-12-04 两份外部真机记录（`REAL-MACHINE-JOINT-FLEET-TEST-2026-12-04.md`、`_work/joint-2026-12-04/REPORT.md`），本轮**未在真机复跑**，不当作已闭环证据。
> - 【未验】本机与真机均未验证，见 §4。
>
> 行号为读取时刻工作树快照；方法名 / 错误码是稳定锚点，行号可能随后续提交漂移。

---

## 1. 结论先行

**一句话结论**：3.9.3 在本机套件层面加固了 P2P 信令会合、代理感知、PlanB 严格 P2P-only、签名可验性判定、显式目标集门禁、Provider 本机路径解析与 ShowMe 形状对齐；本轮另新增 **IPv6 本地能力探测与 authority 处理**（D8），并完成**绝对红线闭环**首轮落地（入站断言、落盘/信封剥离、数据面投影，D9）。**四机真机闭环、代理环境进房、PlanB 真机链路、IPv6 四机真机直连均为 `pending`，未记为通过**。

本轮逐条覆盖 **7 项缺陷**（D1–D7），另加 **2 条加固/新能力条目**（D8 IPv6、D9 红线闭环）。D1–D7 定级：**P0 × 4、P1 × 2、P2 × 1**；D8/D9 为加固轮新增条目，未单列 P 级。

| 编号 | 本轮定级 | 缺陷 / 条目 | 对应审计条目 | 闭环状态 |
|---|---|---|---|---|
| D1 | P0 | 对端不入房，信令 20 s 超时 `WEBRTC_SIGNAL_PEER_TIMEOUT` | 支撑审计 P0-1 / P0-2 的真机归因 | 套件【实测】；真机闭环 pending |
| D2 | P0 | 全局 ProxyAgent 打断信令 WS `WEBRTC_SIGNAL_SEND_FAILED` | 支撑审计 P0-1 / P0-2 的真机归因 | 套件【实测】；代理环境进房 pending |
| D3 | P0 | PlanB / 跨机同步强依赖 P2P，不可达时无界等待、无逐机诊断 | 审计 P0-1 | 套件【实测】；PlanB 真机闭环 pending |
| D4 | P1 | `unbound` 结果被计入 `ok`；判定与对称令牌混在一起 | 审计 P1-R4（部分） | 套件【实测】；非对称进默认路径未做 |
| D5 | P1 | 无显式目标时租约放大到整张 relay 设备表（280 租约） | 审计 P1-1 | 套件【实测】；真机租约复测 pending |
| D6 | P0 | 写死别机绝对路径，远端引擎候选全 `ENOENT` | 审计 P0-2 | 套件【实测】；各机引擎拉起 pending |
| D7 | P2 | ShowMe 入参形状与渲染/返回体形状不一致 | 审计 P2-1 | 回归【实测】 |
| D8 | 新能力（未单列 P 级） | IPv6 本地网卡只读分类、authority 拼装/解析；修正 mDNS `.local` 被误判为 v6 地址 | 支撑 P2P 直连能力面 | 套件【实测】；四机真机 v6 直连【未验】 |
| D9 | 红线加固（未单列 P 级） | 入站平面/控制面断言、relay 落盘剥离、执行端信封剥离、数据面引用投影 | 审计 R1 / R2 | 套件【实测】；残余未闭环见 §3.3 |

> 审计 12 项中本轮**未闭环**的条目见 §3.3 与 §4，不并入上表。

---

## 2. 逐条「缺陷 → 改动 → 证据」

### D1（P0）对端不入房：`WEBRTC_SIGNAL_PEER_TIMEOUT`

| 项 | 内容 |
|---|---|
| 缺陷 | 【真机背景】macmini 报 `WEBRTC_SIGNAL_PEER_TIMEOUT: no peer within 20000 ms (after 3 attempts)`；关闭代理后本机 WS 恢复，但对端 20 s 内不入房（macmini、IM2A 均复现）。旧路径只有 socket 等待，没有控制面会合通道，被动侧无法被显式唤起入房。 |
| 改动 | ① 新增 `src/agent/webrtc/pair-rendezvous.mjs:142` `verifyInvite`：逐项校验 `to` / `from` / known-peer / 协议 / 过期 / room 逐字节 / host 角色。<br>② 新增 `src/relay/state/peer-invites.mjs:134` `PeerInviteStore`：有界邀请（`MAX_INVITES=256`、TTL 1–60 s、发送方速率窗）。<br>③ `src/agent/webrtc/pool.mjs:900-1031` 发起侧邀请 offer + 竞态 `waitAccepted`；`:365-367` 被动侧监听邀请入房。<br>④ `src/relay/server.mjs:1994`（POST `/v1/peer/invite`）、`:2018`（GET `/v1/peer/invites`），device 鉴权后路由。 |
| 证据 | 新套件 `test/p2p-pair-rendezvous.test.mjs`【实测】：<br>· `offers, the passive side verifies and accepts, and the active side sees accepted`：`accepted.length=1`、`declined.length=0`。<br>· `refuses a tampered room, wrong target, self invite, unknown peer, bad protocol, role mismatch and expiry`：7 类篡改逐一枚名拒绝（`NOT_FOR_SELF / SELF_INVITE / UNKNOWN_PEER / ROOM_MISMATCH / ROLE_MISMATCH / BAD_PROTOCOL / EXPIRED`）。<br>· `a declined invite fails the pair fast with a named code, not a 20 s peer timeout`：结果码 `INVITE_DECLINED`，断言 `elapsed < 1_000 ms`（用例 :269），`invite_state='declined'`。<br>· `the invite envelope has no forbidden data-plane key and fits the 16 KiB control cap`：无 forbidden 键、`token` 不入信封、字节 ≤ `MAX_CONTROL_BYTES`。 |
| 未验 | 【未验】四机真实信令会合、对端实际入房；本机套件用内存 `PeerInviteStore`，未触网。 |

### D2（P0）全局 ProxyAgent 打断信令 WS：`WEBRTC_SIGNAL_SEND_FAILED`

| 项 | 内容 |
|---|---|
| 缺陷 | 【真机背景】`dsh-2xray` 以 `takeover=force` 安装全局 undici `ProxyAgent(http://127.0.0.1:20808)`；同一 signal URL，直连 undici WebSocket 为 OPEN，挂 ProxyAgent 报 TypeError / close 1006；手工 RFC6455 升级返回 101，服务器 `/health` 200。即信号服务器没坏，是本机全局 dispatcher 把 WS 打断。旧信令客户端直接复用全局 dispatcher，无法绕开。 |
| 改动 | ① 新增 `src/agent/webrtc/signal-socket-factory.mjs:140` `createSignalSocketFactory`；新码 `WEBRTC_SIGNAL_VIA_PROXY`（:28）、`WEBRTC_SIGNAL_SOCKET_FAILED`（:29）。<br>② 检测到代理时走独立直连 dispatcher，诊断 `dispatcher='direct'`、`bypassed_proxy=true`（:226、:232）；无直连 agent 时 `dispatcher='blocked'` 具名拒绝。<br>③ `src/agent/webrtc/signaling.mjs:426-427` 经工厂建 socket；`src/agent/webrtc/transport.mjs:590` 注入工厂；`src/plugin/p2p-webrtc/pool-runtime.mjs:435` 装配。 |
| 证据 | 新套件 `test/p2p-signal-proxy.test.mjs`【实测】：<br>· `bypasses the global proxy on a direct dispatcher and records the path`：`dispatcher='direct'`、`bypassed_proxy=true`、`proxy_detected=true`。<br>· `refuses with a named code when a proxy is present but no direct dispatcher exists`：码 `VIA_PROXY`、`dispatcher='blocked'`；诊断不含 `user:secret`、不含 `@`（代理 URL 凭据脱敏）。<br>· `reports a socket constructor failure as SOCKET_FAILED instead of throwing`：构造抛错归为 `SOCKET_FAILED`。<br>· `SignalingClient surfaces the factory refusal through its connect result and diagnostics`：拒绝经 connect 结果与诊断面透传。 |
| 未验 | 【未验】真实代理环境（20808 全局 ProxyAgent）下信令 WS 实际进房；套件 dispatcher / WebSocket 均为 fake。 |

### D3（P0）PlanB 不可达：严格 P2P-only、有界快速失败、逐机诊断

| 项 | 内容 |
|---|---|
| 缺陷 | 【真机背景】`open(planB)` 直接 `JOINT_P2P_UNAVAILABLE`，round 不落盘；服务内 `sync_state` `sent:0 / failed:3`，三条均 `JOINT_P2P_UNAVAILABLE`；另一轮报 `JOINT_P2P_ALL_FAILED`，3 个 peer 均 `WEBRTC_SIGNAL_SEND_FAILED`。旧实现不可达路径缺乏明确的快速失败预算，失败面也不逐机给出可诊断行。 |
| 改动 | ① `src/plugin/fleet-joint/p2p-bus.mjs:101` 硬上限 `JOINT_P2P_DEFAULT_SEND_TIMEOUT_MS=45_000`；`:205` `_providerUnavailable` 判定；`:219` `sendTo`；`:227` 新码 `JOINT_P2P_PROVIDER_UNAVAILABLE`；`:254` `broadcast` 并行投递；`:271` delivery 行带 `retryable`。<br>② `src/plugin/fleet-joint/protocol.mjs:50` `classifyDeliveryRetryable`：形状 / 协议类失败不可重试，网络 / 不可用 / 超时可重试。<br>③ 服务层不保留 `relayE2E / relayChannel / fleetKey` 自有状态（全仓 `relay_e2e / relayE2E` 检索 0 命中）。 |
| 证据 | 新套件 `test/fleet-joint-p2p-only.test.mjs`【实测】：<br>· `开一轮 PlanB 全程零 relay 调用、零 fetch`：注入即抛错的 relay spy，`postCalls / getJsonCalls / postJsonCalls` 均为 0，拦截后的 `globalThis.fetch` 调用数为 0；`service.relayE2E / relayChannel / fleetKey === undefined`。<br>· `invite 部分失败时，对外返回面携带逐机 delivery 行与 retryable 标注`：m3 `SEND_TIMEOUT` `retryable=true`；m4 `FRAME_TOO_LARGE` `retryable=false`（形状问题不可重试）。<br>· `池缺席：broadcast 整组失败具名 JOINT_P2P_UNAVAILABLE，不触达 relay`。<br>· `pool 显式未就绪 → 立即 JOINT_P2P_PROVIDER_UNAVAILABLE`，`elapsed < 1_000 ms`（不等 45 s 预算）。<br>· `pool.send 同步抛错 → 立即 JOINT_P2P_SEND_FAILED`，`elapsed < 1_000 ms`。<br>· `自机 peer 被过滤，不产生投递行`。 |
| 未验 | 【未验】PlanB 真机全链（propose / close / score / tally / refine / interview）；依赖 P2P 直连就绪，本机无 App 内 pool 挂载。 |

### D4（P1）`unbound` 计入 `ok`：降级 `unverifiable`，判定只看公钥登记

| 项 | 内容 |
|---|---|
| 缺陷 | 【真机背景】IM2A / HSD / macmini 三台 `signature_status: unbound`（relay 无注册公钥，`public_key_present=false`），结果却照样计入 `ok:4`。旧判定把“持有会话令牌”与“签名可验”混在一起。 |
| 改动 | ① `src/relay/state.mjs:1218-1233`：可验性判定只以配对时是否登记 `public_key` 为准，与是否持有 `device_token` 无关；无公钥而信封带签名 → `unbound`；`:1276` 记录 `public_key_present`。<br>② `src/relay/report.mjs:120-125` `projectSignatureStatus`：`unbound → unverifiable`，保留 `signature_raw:'unbound'`、`verified:false`；`:252-259` 挡出 Step2 `ok` 并进 `signature_unverifiable`；`:623` / `:626` counts 新增 `verified`、`signature_unverifiable`。 |
| 证据 | 新套件 `test/signature-unverifiable.test.mjs`（5 例）【实测】：<br>· token 在场但无登记公钥：`signature_status='unverifiable'`、`signature_raw='unbound'`、`verified=false`、`public_key_present=false`；counts `ok=0`、`verified=0`、`signature_unverifiable=1`、`unverifiable=1`。<br>· 登记公钥验过：`signed`、`verified=true`、`ok=1`、`verified=1`。<br>· 外键签名：`bad_signature`、`verified=false`、不计入 `verified`。<br>· 投影纯函数：`unbound→unverifiable`；`signed / bad_signature / unsigned` 语义不变，仅 `signed` 为 verified。 |
| 未验 | 【未验】配对流程强制登记公钥、非对称校验进入启动路径（审计 P1-R4 子项）；本轮只做判定口径解耦。绕过聚合直读 `signature_status` raw 值的视图/工具本轮未覆盖。 |

### D5（P1）280 租约来自整张设备表：显式目标集门禁

| 项 | 内容 |
|---|---|
| 缺陷 | 【真机背景】broadcast 仅指定 executor 时产生 **280 租约 / 279 observing**，观察者混入 `tencent-relay`、`vultr-relay`、`zzprobe` 等非本编队设备；另一轮 replicate 全表派发 262 个 expired 僵尸租约。旧工具层无目标机守卫，relay 侧在无显式目标时按全在线表放大。 |
| 改动 | ① `src/plugin/fleet-target.mjs:1096` `collectExplicitTargetIds`（合并 `target_machines / assignee / executor / 选择机` 去重保序）；`:1143` `resolveTargetSet`（与花名册求交、未知机 / 空集门禁）；`:1080-1081` 新码 `W2M_TARGET_SET_REQUIRED`、`W2M_TARGET_NOT_IN_ROSTER`。<br>② `src/plugin/tools/dispatch.mjs:2012-2100` 工具侧门禁：未知机拒 `TARGET_NOT_IN_ROSTER`，空目标集拒 `TARGET_SET_REQUIRED`；`:2142` 仅具名目标进任务 payload。全编队默认需显式 `allow_fleet_default` opt-in。 |
| 证据 | 新套件 `test/fleet-lease-target-set.test.mjs`【实测】：<br>· 脏表（4 编队 + 3 外队 + 277 probe）下，具名 replicate 租约数 = 4，无 foreign / probe 租约。<br>· `assignee` 把目标集收窄到 1 台。<br>· broadcast 无显式目标：仅 executor 1 条租约、无 observing。<br>· 未知机 → `TARGET_NOT_IN_ROSTER` 并列出 `unknownIds`；空集 → `TARGET_SET_REQUIRED`；花名册不可读且无显式目标 fail-closed（不 fail-open）。 |
| 前后对比 | 真机前：280 租约（全表放大）。套件内：具名派发租约数 = 具名编队机数。真机租约复测【未验】。 |
| 未验 | 【未验】绕过工具直连 relay 的路径：relay 侧放大逻辑本轮未改，外部直连是否仍可复现需第二轮复核（见 §3.3 第 8 项）。 |

### D6（P0）别机绝对路径致引擎 `ENOENT`：本机解析 + `providerHint` + 自检

| 项 | 内容 |
|---|---|
| 缺陷 | 【真机背景】`providerCommand` 写死 `D:/DSH/resources/runtime/.../node.exe`，该路径只在发起机存在；IM2A 4 个候选、HSD 3 个候选全 `ENOENT`，报 `WEBRTC_PROVIDER_NODE_INCOMPATIBLE`。旧候选探测不区分“本机存在的绝对路径”与“别机绝对路径”，foreign 路径会被原样带到写入侧与诊断面。 |
| 改动 | ① `src/agent/webrtc/provider-node.mjs:67` `isAbsoluteCommand`；`:93` `classifyProviderCommand`（`empty / bare / local / foreign`）；`:114` `sanitizeForeignProviderCommand`；`:472` `runProviderSelfCheck`；`:571` 失败码 `WEBRTC_PROVIDER_SELFCHECK_FAILED`。<br>② `src/agent/webrtc/provider.mjs:152-172` start 前自检；`:347-359` 诊断面 `command / cwd` 只出 basename。<br>③ `src/p2p/config-source.mjs:171-188` 写入侧剥离 foreign 路径并记 `providerHint`；`src/p2p/doctor.mjs:293-307` 具名 `W2M_PROVIDER_PATH_FOREIGN`；`src/p2p/setup.mjs:216-218` setup 路径同步提示。 |
| 证据 | 新套件 `test/p2p-provider-selfcheck.test.mjs`（13 例）【实测】：<br>· 分类：跨平台绝对路径识别，裸命令名单列；存在的绝对路径判 `local`，缺失的判 `foreign`。<br>· foreign 剥离：`command=''`，`hint.resolved_by='machine_local'`、`reason='foreign_absolute_path'`、`original_basename`；序列化结果不含 `E:` 与外目录名。<br>· 落盘：foreign `providerCommand` 不持久化；local 绝对路径与裸命令保留。<br>· 自检：可执行 + 脚本存在 → `ok`；缺脚本 / 缺引擎 → `SELFCHECK_FAILED`，逐候选 `reason`（ENOENT 类）与本机根；诊断面无盘符绝对路径。<br>· doctor 对遗留 foreign 路径报 `W2M_PROVIDER_PATH_FOREIGN`；setup 拒绝 foreign `--provider-command`；bridge 自检失败进 `diagnostics()` 且 `command` 为 basename。 |
| 未验 | 【未验】各真机机器上引擎进程能否实际拉起、provider 脚本能否 `ready`；套件用临时目录 fake 引擎。 |

### D7（P2）ShowMe 入参与渲染形状不一致

| 项 | 内容 |
|---|---|
| 缺陷 | 【真机背景】选择器 `looksLikeFleet` 接受顶层 `members[]`，但行提取 `fleetRows()` 只读 `roster.members`，导致选 `fleet_status` 渲染出 `unknown · 0 台` 空表；返回体 `render` 是模式串（`markdown`），正文在 `markdown` 字段，调用方易把模式串当正文写出空文件（首版导出 8 字节）。 |
| 改动 | ① `src/plugin/show-me.mjs:337-344` 选择器兼容顶层 `members`；`:470-478` 行提取按 `roster.members → 顶层 members` 同优先级读取。<br>② `:1201-1213` 返回体显式暴露 `body`（待打印正文）与 `render_mode`；`render` 保留为历史模式串，注释标明二者区别。 |
| 证据 | 回归套件 `test/show-me-fleet.test.mjs`【实测】：七视图词汇、verdict-first 选择、触发传播、fleet-aware 注册等用例在改动回归组内通过（系统临时目录复跑 96/96 组内）。 |
| 未验 | 【未验】真实舰队快照（顶层 `members[]` 形状）端到端导出非空文件。 |

### D8（新能力）IPv6 本地能力分类与 authority 处理

| 项 | 内容 |
|---|---|
| 背景 | 旧 `path-class.mjs` 用松散正则猜 v6，会把 mDNS `.local` 名字误判成 v6 地址；此前也没有统一的本地 v6 能力分类与 host:port authority 拼装/解析实现。本轮在**只读本地网卡**的前提下补齐 v6 能力面，不做任何入站可达性推断。 |
| 改动 | ① 新增 `src/agent/webrtc/ipv6-capability.mjs`：本地网卡只读分类 `global / ula / link_local / loopback / ipv4_mapped / tunneled(6to4+Teredo) / documentation / benchmark / unknown`，输出稳定 verdict 与 zh-CN 建议；判定与文案分离（`classifyAddress` / `analyzeNetworkInterfaces` / `buildAdvice`）。<br>② 新增 `src/agent/webrtc/ipv6-authority.mjs`：authority 拼装/解析，v6 自动方括号、v4 不加、zone id（`%eth0`）可往返（`formatAuthority` / `formatOrigin` / `parseAuthority` / `authorityFromUrl`）。<br>③ 改 `src/agent/webrtc/path-class.mjs:102`：用 `net.isIP` 取代松散正则猜 v6（原实现会把 mDNS `.local` 名字误判成 v6 地址）。<br>④ 改 `src/agent/webrtc/path.mjs:127` `candidateAuthority`：经 `ipv6-authority.mjs` 提供带方括号的展示串，不改 candidate 原始 `address/port`。<br>⑤ 改 `src/plugin/p2p-webrtc/pool-runtime.mjs:533` `#ipv6Status()`、`:586` `status().ipv6`：只读本地网卡，**不回带原始地址列表**；输出 verdict / `has_global` / `clean_global` / `kinds` / advice / `source='local-interfaces'`。<br>⑥ 改 `src/plugin/p2p-webrtc-plugin.mjs:783`：状态面透传 `ipv6`。 |
| 证据 | 【实测】IPv6 相关回归 **18 套件 192/192**；定版轮定向 19 套件中 `ipv6-capability` **10**、`ipv6-authority` **14** 全绿（见 §5.2）。 |
| 边界（必须连同本条目一起读，不淡化） | 【未验/边界】<br>· 入站可达性无法从本地地址判定；CPE IPv6 防火墙与运营商过滤仍可能阻断。<br>· 四机真机 v6 直连**未验证**。<br>· mDNS 仍 IPv4-only（未补 `ff02::fb`）。<br>· link-local zone 不可跨机。<br>· single 模式状态面未挂 `ipv6` 块。<br>· **NAT 消失 ≠ 防火墙放行，不承诺 100% 直连**。 |

### D9（红线加固）绝对红线闭环：入站断言、落盘/信封剥离、数据面投影

| 项 | 内容 |
|---|---|
| 背景 | 审计 R1（不存私人数据）/ R2（不中转用户数据）在 3.9.2 状态下的主要缺口：结果片段随 `/v1/result` 过 relay、结果面入场守卫默认放行、relay 持久化决策/记忆/聊天等自由文本、`assertPlane` 未接生产调用点。本轮做首轮闭环落地，残余项见 §3.3。 |
| 改动 · 入站断言 | relay 六个入站入口接平面/控制面断言：`/v1/task`、`/v1/result`、`/v1/fleet/read/:session`、`/v1/remote/request`、`/v1/remote/ack`、`/v1/fleet/messages`。<br>【代码锚点】`src/relay/redline-guard.mjs:61` `guardDeclaredPlane` 内 `assertPlane(...)`；`src/plugin/tools/dispatch.mjs:1165` 另一处生产 `assertPlane(...)` 调用点。 |
| 改动 · 守卫默认值 | `guardResultEnvelope` 从“默认放行”改为**默认 enforce 拒绝**；`window` 需显式开启并留痕（响应面回写 `data_plane_guard:'window'`）。`FORBIDDEN_RESULT_FIELDS` 命中即 422 `DATA_PLANE_FORBIDDEN`。 |
| 改动 · relay 落盘剥离 | · `src/relay/offer-journal.mjs`：argv / stages / reduce_argv → 只留 count / bytes / sha256，命令正文不落盘。<br>· `src/relay/state.mjs`：决策 `title/text`、memory `text` → 长度 + 摘要；账本回放不再恢复命令正文，`offer_unavailable=true`。<br>· `src/relay/merge-queue.mjs`：冲突 diff 片段 → sha256 + bytes。<br>· `src/relay/chat-store.mjs`：默认 `chatStoreMode='off'`（不落盘密文）。<br>· `src/relay/fleet-messages.mjs`：同步做正文剥离。 |
| 改动 · 执行端信封剥离 | `src/agent/lifecycle/deliver.mjs` 信封移出 `blob_sha256` / `output_mode` / `stdout_head|tail` / `stderr_head|tail` / `untracked` / `diff_numstat` / `memory.file`；替身字段 `stdout_sha256` / `stdout_bytes` / `stdout_ref` / `command_hash`；`memory` 只回写写入结果（`written / rotated / reason_code`），不带记忆正文。 |
| 改动 · 引用键改名 | `src/util/artifact-ref.mjs` 计数键从嵌套 `bytes` 改名 `cipher_bytes` / `plain_bytes`（原键撞守卫禁键，会让带填充引用结果被 422）；读侧兼容旧键（`cipher.bytes` / `plain.bytes`）。 |
| 改动 · 插件投影 | 插件投影 `RESULT_BODY_REQUIRES_DATA_PLANE`：正文不再经 relay，只给哈希 / 计数 / 数据面引用；relay-only 部署下降级为“只能看到状态与哈希”。**该降级已由用户确认接受**。【代码锚点】`src/plugin/tools/dispatch.mjs:1067` / `:1093` / `:3083`。 |
| 证据 | 【实测】定版轮定向 19 套件全绿，红线相关：`result-envelope-control-plane` **7**、`lifecycle-result-envelope` **13**、`signature-unverifiable` **5**、`fleet-lease-target-set` **10**、`fleet-target` **60**、`p2p-transport-fields` **28**、`collab-merge-agent` **17**、`collab-server-contract` **7**、`stress` **9**、`collab-pair-probe` **20**（完整清单见 §5.2）。验收证据双校验：`validateEvidence()` 实调 `{ok:true, errors:[]}` exit 0；`test/evidence.test.mjs` **6/6** pass。 |
| 未验 | 【未验/残余】§3.3 列出的 8 条本轮未闭环；relay 内存与 HTTP 链路上的明文/密文中转属协议级改造，见 §3.3 第 2 项。 |

---

## 3. 红线对齐（R1 不存私人数据 / R2 不中转用户数据）

### 3.1 本轮为红线做的改动

- **联合帧严格 P2P-only**：PlanB / 同步帧只走 WebRTC P2P；服务层不持有 relay / 密钥自有状态；负向断言 relay 三方法零调用、`fetch` 零触达（D3）。
- **邀请信封属控制面**：无 forbidden 数据键、≤16 KiB、信令 token 不入信封（D1 套件断言）。
- **可验性与对称令牌解耦**：`device_token` 只证明会话，不证明结果可验；无登记公钥的签名结果不进 `ok` / `verified`（D4）。
- **诊断面不外带本机绝对路径**：foreign 盘符路径不落盘、诊断只出 basename（D6）。
- **入站断言与落盘/信封剥离（D9）**：六个 relay 入站入口接平面/控制面断言；结果守卫默认 enforce；relay 落盘与执行端信封只留哈希/计数/摘要/数据面引用；artifact-ref 计数键改名避开禁键；relay-only 投影降级为状态 + 哈希（用户已确认接受该降级）。

### 3.2 口径纠正（避免后人误读 `command_argv` 定性）

- `command_argv` 属**指令**，按用户红线允许在派发控制面传输。
- 结果信封不回显 argv 是**去冗余 / 减小攻击面**，**不是**“argv 违反红线”。
- relay 结果守卫仍把 argv 列入拒绝字段，属实现偏严；定性上不应据此把“派发携带 argv”判为违规。

### 3.3 还没做到（照实引用审计未决项，不美化）

> 以下条目本轮**未闭环**；本机未做网络抓包或落盘字段清点复核。条目顺序与定版轮回执一致。

1. **评审自由文本仍落盘并跨 relay 同步**：`comment`、`findings[].text` 仍在 `project-reviews.mjs` 落盘并随集群同步。
2. **群聊明文与 E2E 密文仍在 relay 内存与 HTTP 链路流转**：默认 `off` 只解决不落盘，**中继本身还在**；彻底合规需迁到 `p2p` / `ssh` / `git`，属协议级改造。
3. **通知 `subject` 自由文本随快照持久化**：定性待定。
4. **`COMPARABLE_FIELDS` 残留数据面字段**：`diff_numstat` / `artifacts` / `tests` / `semantic_counts` 仍在可比字段清单内（`src/relay/state/shared.mjs:103`、`src/plugin/tools/dispatch.mjs:1014`）。
5. **`message-shards.mjs` 遗留分片路径仍带正文**：分片 `{bytes, body:base64}`（`src/relay/message-shards.mjs:74`），不在受守卫入口。
6. **`state/tasks.mjs` 项目 artifact 记录裸 `bytes` 计数**：operator 端点未接守卫。
7. **远控画面密文在显式开启后经 relay 内存过境**（默认关闭）。
8. **relay `createTask` 在 operator token 且无 `target_machines` 时仍可对全设备表 fan-out**：插件侧 POST 前已硬拒；relay 侧属协议契约变更，本轮未动。

---

## 4. 未验证项（必须单列）

| # | 未验项 | 为什么没验 | 要验需要什么 |
|---|---|---|---|
| 1 | 四机真机 P2P 闭环 | 本轮只跑本机套件；无四机在线会话，App 内 pool 未挂载。真机 0/4 结论来自 12-04 外部文档，未复跑。 | 四机同一条 relay，各机 `p2p_webrtc_start` 后核对 `ready_peers>0`，逐机 `offer_path=direct`，记录逐机 `p2p.result_error`。 |
| 2 | 代理环境实际进房 | 套件用 fake dispatcher / fake WebSocket；本机未注入 20808 全局 ProxyAgent。 | 在带全局 ProxyAgent（或 `HTTPS_PROXY`）的环境起信令 WS，核对诊断 `bypassed_proxy=true` 并实际入房。 |
| 3 | PlanB 真机闭环 | 依赖 P2P 直连就绪；本机服务实例注入空池，`JOINT_P2P_UNAVAILABLE` 是确定成立的空池结果，不能外推 App 内行为。 | P2P 就绪后四机 `open planB`，走完 propose / score / tally / closeout；操作员在 TTY 完成 Ed25519 审批。 |
| 4 | Teams 1 MB 数据面 | 代码常量为工件 64 MiB / 分片 192 KiB；“1 MB”阈值来源在源码中未定位，本轮未跨网传大工件。 | 跨机传接近阈值工件，核对分片、断点续传、ack 上限与实际吞吐；先确认阈值口径。 |
| 5 | Teams V2 五支柱 | orchestrate / verify / cost / frameworks / skills 仅核对本机纯函数装配与签名，未跑真实计划流转。 | 本机 + 跨机跑一条 V2 计划全链，核对五支柱状态与成本台账。 |
| 6 | 完整 `scripts/preflight.mjs` 本机未跑 | 本机 `SUITE_TIMEOUT_MS=30min` 约束下未跑完整 preflight；打包 / claims / CHANGELOG / 证据工作流留 Linux release workflow 执行。 | `.github/workflows/release.yml` 在 Linux 上对 tag 跑完整 preflight 全绿后才发布。 |
| 7 | IPv6 四机真机直连 | 本轮只在本机对注入网卡数据跑分类/解析套件；未跨机发起 v6 直连。 | 四机各自上报 v6 verdict，核对是否存在可达全球单播前缀，并在真实配对中验证入站连通性；同时核对 CPE 防火墙与运营商过滤。 |
| 8 | `report.mjs:596` 聚合视图是否被二次落盘 | 未核实：该聚合视图路径是否另有二次持久化写入，本轮未沿落盘链路追踪。 | 沿 `report.mjs:596` 视图生成路径核对下游是否有写盘/同步调用。 |
| 9 | `merge-worker.mjs` 组装的 tests tail 是否持久化 | 未核实：组装的 tests tail 经注入 `complete()` 后是否进入持久化存储，本轮未核实。 | 构造合并 worker 用例，核对 `complete()` 注入后 tests tail 的落盘/同步去向。 |

> 补充：审计 P1-2（expired 租约缺机器侧原因码）为部分推断项，本轮未定位到填充 `refusal_reason` / 原因码的路径，也未修；真机 `refusal_reason:null` 现象待第二轮沿超时回收路径复核。

---

## 5. 复现方式

### 5.1 本机定向套件（可重跑）

环境：Node `D:\DSH\resources\runtime\primary-runtime\dependencies\node\bin\node.exe`（v24.21.0）；`PATH` 前置 `D:\Program Files\Git\cmd`；`W2M_DSH_ROOT=D:\DSH`。

> 临时目录注意：若把 `TMP/TEMP` 指到仓库工作树内，“非仓库锚点”用例会向上解析到仓库 HEAD 而误败；锚点相关用例建议用系统临时目录（不设 `TMP/TEMP` 覆盖）。
>
> **PATH 注意（定版轮实测）**：e2e 用例依赖 `git` 可执行文件；harness 漏把 `D:\Program Files\Git\cmd` 加进 `PATH` 时会报 `git executable not found`。补齐 PATH 后该类失败全部消失——这是环境夹具遗漏，不是产品回归。

```powershell
# 版本钉死 / 清单一致性
node --test --test-force-exit --test-concurrency=1 test/portable-plugins.test.mjs

# 本轮 6 个新套件
node --test --test-force-exit --test-concurrency=1 test/p2p-pair-rendezvous.test.mjs
node --test --test-force-exit --test-concurrency=1 test/p2p-signal-proxy.test.mjs
node --test --test-force-exit --test-concurrency=1 test/fleet-joint-p2p-only.test.mjs
node --test --test-force-exit --test-concurrency=1 test/signature-unverifiable.test.mjs
node --test --test-force-exit --test-concurrency=1 test/fleet-lease-target-set.test.mjs
node --test --test-force-exit --test-concurrency=1 test/p2p-provider-selfcheck.test.mjs

# IPv6 两套件
node --test --test-force-exit --test-concurrency=1 test/ipv6-capability.test.mjs
node --test --test-force-exit --test-concurrency=1 test/ipv6-authority.test.mjs

# 改动回归 5 套件
node --test --test-force-exit --test-concurrency=1 test/fleet-target.test.mjs
node --test --test-force-exit --test-concurrency=1 test/p2p-provider-node.test.mjs
node --test --test-force-exit --test-concurrency=1 test/p2p-webrtc-deliver.test.mjs
node --test --test-force-exit --test-concurrency=1 test/show-me-fleet.test.mjs
node --test --test-force-exit --test-concurrency=1 test/tools.test.mjs
```

### 5.2 最终门禁计数（2026-12-04 定版轮 GREEN）

> 下列数字为定版轮门禁实测口径；未在本机二次加总或推算。

| 指标 | 实测值 | 取数方式 |
|---|---|---|
| 声明套件全量 | **4622 tests / 4608 pass / 0 fail / 14 skip**；cancelled 0 / todo 0；**exit 0**（367 文件 / 370 argv） | 门禁实测 |
| lint | **0 errors / 328 warnings**，exit 0 | 门禁实测 |
| entrypoints | **8/8 PASS** | 门禁实测 |
| mojibake | **clean**；阳性对照有效：同一规则集能检出故意构造的乱码样本，干净 ASCII+CJK 不误伤 | 门禁实测 |
| 验收证据双校验 | `validateEvidence()` 实调 **`{ok:true, errors:[]}`** exit 0；`test/evidence.test.mjs` **6/6** pass | 门禁实测 |

**定向 19 套件全绿（逐项计数，门禁实测）**：

| 套件 | tests |
|---|---|
| `ipv6-capability` | 10 |
| `ipv6-authority` | 14 |
| `result-envelope-control-plane` | 7 |
| `lifecycle-result-envelope` | 13 |
| `pair-rendezvous` | 6 |
| `signal-proxy` | 7 |
| `joint-p2p-only` | 6 |
| `lease-target-set` | 10 |
| `signature-unverifiable` | 5 |
| `provider-selfcheck` | 13 |
| `provider-node` | 6 |
| `webrtc-deliver` | 10 |
| `show-me-fleet` | 20 |
| `fleet-target` | 60 |
| `transport-fields` | 28 |
| `stress` | 9 |
| `merge-agent` | 17 |
| `pair-probe` | 20 |
| `server-contract` | 7 |

**过程说明（必须留痕）**：中途曾出现 **75 fail**，根因是测试 harness 漏把 `D:\Program Files\Git\cmd` 加进 `PATH`，e2e 用例报 `git executable not found`；补齐 PATH 后 75 个全部消失。**这是环境夹具遗漏，不是产品回归。**

**版本一致性**：版本号 **3.9.3** 已在 7 处统一：`package.json`、`plugin.json`、`.claude-plugin/plugin.json`、`.claude-plugin/marketplace.json`（三处）、`codex/mcp-servers.toml`。

### 5.3 真机复测操作员步骤要点

- **模型不得代签审批**：Teams / joint-dev 门禁 `model_may_approve=false`、`model_may_dispatch=false`；计划审批须操作员在 TTY 完成 Ed25519 签名。不带 `--agent` 的 `approve` 会要求交互式 TTY，否则 `HUMAN_CONFIRMATION_REQUIRED`；`--authority` 取值 70–100 整数。
- **派发用显式目标集**：以 `assignee=<machine_id>` 或 `target_machines=[...]` 显式指定；不要全花名册 `replicate`，避免僵尸租约放大。
- **配对前处理代理**：先停全局代理，或给信令主机加 dispatcher 豁免，再 `p2p_webrtc_start`。
- **先自检再开 PlanB**：各机先跑 provider 自检 / 引擎探测，确认 pool `ready` 后再开 PlanB；否则必然 `JOINT_P2P_UNAVAILABLE` / `JOINT_P2P_ALL_FAILED`。
- **留证**：记录 `task_id` / `round_id`、逐机 `p2p.result_error`、租约数与观察者数，作为下一轮回归对照。

---

## 6. 证据边界与免责说明

- 本报告定版轮套件数字来自 2026-12-04 门禁运行输出；完整 `scripts/preflight.mjs`（含打包 / claims / CHANGELOG / 证据工作流）本机未跑，留 Linux release workflow；未做真机复现，未做网络抓包。
- 标注【真机背景】的数字（0/4 P2P、280 租约、3 台 `unbound`、19 花名册 3 在线等）来自外部文档，本轮未在本机或真机复核。
- 未在源码中定位到实现的判断，已在 §3.3 / §4 标明为未决或推断，未当作已合规结论；本报告不使用“100%”“完全合规”等绝对结论。
- **发布状态**：本轮未执行任何发布动作（无 push / tag / Release / npm publish），只到“发布准备完毕”。
