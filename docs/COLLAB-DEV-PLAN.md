# 协作服务器开发计划（多 Agent 并行）

> 2026-12-04 ｜ 基线 `release/v3.9.2` @ `a8f8138` ｜ 目标机 `43.166.20.228`（首尔，非 relay）
> 本文是**开发执行计划**，不是架构提案。架构与边界见 `FLEET-SERVER-PLAN.md`，审计口径见 `AUDIT-3.9.3-FLEET-ARCHITECTURE.md`。

## 0. 范围与前提

**三台既有 relay 已覆盖 P0 的 1–7 项**（配对/准入、设备目录、任务与租约、审批消费、信令、STUN、能力门）。本轮**不新建 relay、不改既有 relay 配置**，只在代码层做红线整改，并在新机上落协作面。

本轮开发范围，四块：

| 块 | 内容 | 与 P0 的关系 |
| --- | --- | --- |
| A | relay 代码红线整改（6 处） | P0 1/2/3/4/7 的合规化，不动拓扑 |
| B | 协作服务端 `w2m-collab` | P1 1/2 的落地 |
| C | 客户端身份迁移（每请求 Ed25519 签名） | P0 7 的客户端侧 |
| D | 部署 / TLS / 验收 | 运维闭环 |

不在本轮：发布（tag / npm / Release）、改三台 relay 的线上配置、碰 DSH 客户端 profile、`w2m-localside`。

## 1. 现状基线

| 项 | 值 |
| --- | --- |
| 分支 / HEAD | `release/v3.9.2` / `a8f8138` |
| 未提交改动 | 约 30 个文件，全部属于 3.9.3（另一 Agent 正在改） |
| 最近提交 | `a8f8138 docs(release): record the two preflight gate fixes in 3.9.2` |
| 测试基线 | 367 个声明套件，带 `GIT_CEILING_DIRECTORIES` 时 4606 tests / 4595 pass / 11 skip / 0 fail |
| 目标机 | Debian 12、2C2G、nginx 1.22.1 + certbot 2.1.0 已装、ufw 只开 22/80/443、443 待证书 |

**硬约束**：3.9.3 的工作目录未提交，且 `src/relay/server.mjs`、`src/relay/state.mjs`、`src/relay/report.mjs` 都在它的改动集里。任何 `checkout` / `reset` / `stash` / `clean` 都会销毁别人的工作 —— 本轮禁止。

## 2. 工作包

### W1 服务端身份链（公钥 only）

| 项 | 内容 |
| --- | --- |
| 目标 | 配对只登记公钥；每请求 Ed25519 签名；撤销 = 删公钥；服务端零秘密 |
| 落点 | 新增 `src/relay/auth/signature.mjs`、`src/relay/auth/envelope.mjs`；改 `src/relay/state/members.mjs`（`newToken()` / `device_token` 段）、`src/relay/join-challenge.mjs`（接入一次性挑战）、`src/relay/server.mjs`（中间件挂载） |
| 关键点 | 签名基准只调用既有 `canonicalString()`：`v1 / METHOD / path / ts / nonce / bodyHash` 六段以 `\n` 连接，`bodyHash = HMAC-SHA256(空密钥, body)`。**不是裸 `sha256(body)`** —— 空 body 是 `b613679a…` 不是 `e3b0c442…`，照示意公式写会全站 401。`path` 必须是**公网路径**，nginx 不得改写前缀；nonce 滑窗 + 时钟偏移 ≤120 s；`signature_status: unbound` 从"没填"变"必须重配对" |
| 前置缺口 | 公钥现在**只在内存**：`members.mjs:284` 收下 `public_key`，但 `persistence.mjs:247-267` 的 `saveDevices()` 不写它，重启即全体回落 `unbound`。W1 必须先补"写盘 + 读回 + 重启后仍能验签"这条往返，否则验收里的"服务端只存公钥"只是内存里的说法 |
| 验收 | 无签名 401；重放 nonce 401；偏移 121 s 拒绝；`devices.json` 里搜不到 32 字节以上 token 字段；两台机用同一份配对码只能成一端；**重启后已配对设备仍能验签**（现状必失败） |
| 判废面 | `operator token` 有**两份**、判废路径不同：relay 侧 `<state>/operator-token.txt`（0600）、客户端 `~/.w2m/operator-token`（`W2M_OPERATOR_TOKEN_FILE` 可覆盖）。两者都要定义退役动作，不能一句"删 token"了事 |
| 依赖 | 无（可与 3.9.3 并行做只读设计） |
| 人日 | 3 |

### W2 红线执行层接线

| 项 | 内容 |
| --- | --- |
| 目标 | 把 `src/util/redline-core.mjs` 的 R1–R4（字段白名单 / `FORBIDDEN_DATA_KEYS` / 16 KiB / 数据面目标校验）接到真实路径上 |
| 落点 | `src/util/redline-core.mjs`（导出面 + 门函数）、`src/relay/redline-guard.mjs`（`guardTaskBody` / `guardResult` / `guardRoomEvent`）、`src/relay/project-room.mjs`（事件 `summary` 限 256 B + 禁字段） |
| 验收 | 往 `/v1/task` 塞 `stdout`/`blob`/`patch` → 422 且带具名 code；房间事件 summary >256 B 被截断并留审计；审计哈希链断链能被检出 |
| 依赖 | W1（签名后可判定 actor） |
| 人日 | 2 |

### W3 数据面收口

| 项 | 内容 |
| --- | --- |
| 目标 | 六处越线的后四项清零：聊天落盘、共享记忆正文、`/v1/remote/frame` 默认开、`0.0.0.0` 监听 |
| 落点 | `src/relay/chat-store.mjs`（三档 `off`(默认) / `memory-only` / `exempt`；`off` 时**不创建** `chat/replication.jsonl`）、`src/relay/fleet-memory.mjs`（只留 digest + 长度上限）、`src/relay/remote-media.mjs`（默认关闭，需显式 `--allow-remote-frame`，关闭时回 **404** 不泄露路由存在性）、`bin/w2m-rabbit.mjs`（默认监听**已经是** `127.0.0.1`，见 `:556`，不要改；要修的是显式 `--host 0.0.0.0` 且无 TLS 时当前只打 NOTE 警告、照常启动） |
| 验收 | 默认启动后磁盘**不存在** `chat/replication.jsonl`；`fleet-memory` 记录不含 >128 字符正文；`/v1/remote/frame` 默认 **404**（不是 403）；`memory-only` 下进程退出后无残留；示例配置里不出现 `exempt` 默认值；`0.0.0.0` + 无 TLS 启动失败并给出可读原因 |
| 依赖 | 无 |
| 人日 | 2 |

### W4 协作服务端 `w2m-collab`

| 项 | 内容 |
| --- | --- |
| 目标 | 只挂协作域的新入口：锁、房间、引用、评审、队列、计划与审批消费、对账、证据、服务契约 |
| 落点 | 新增 `bin/w2m-collab.mjs`、`src/collab/`（装配 + 持久化 + 限流 + 审计）；复用 `src/relay/project-*.mjs`、`merge-queue.mjs`、`src/plugin/teams/skill-registry.mjs` 这些纯域模块，**不复用** `src/relay/server.mjs` 的路由表 |
| 契约 | `/v1/meta`（`api_version` / `min_client_version` / `features`）、`/healthz`、`/metrics`（仅回环）、`/status`、每机限流 120 写 / 600 读每分钟、`audit.jsonl` 保留 90 天；幂等：`op_id` 去重表**进程内 Map、不落盘、重启清空**，FIFO 淘汰 24 h 或 1 万条，靠自然唯一键兜底（队列 `(patch_sha256, base_commit, submitter_machine_id)`、锁 `(project, scope, holder)`、房间事件 `(project_id, machine_id, client_seq)`）；**`approvals-consumed.jsonl` 例外，必须 fsync 落盘** |
| 验收 | relay 路由逐个 404；两机并发抢同一把锁一胜一 `LOCK_HELD`；服务重启 30 s 内状态完整；`/metrics` 外网不可达；重启后重放同一 `op_id` 由自然键挡住、不产生第二个队列项或第二把锁；无自然键的写操作在重启后被重放时**不产生静默重复** |
| 依赖 | W1（认证中间件可复用） |
| 人日 | 5 |

### W5 合并执行分离

| 项 | 内容 |
| --- | --- |
| 目标 | 队列与执行分离；服务端零 patch 字节；掉线等待不占租约但保留 FIFO |
| 落点 | `src/relay/merge-queue.mjs`（`enqueue` 去 `patch` 正文，只留 `patch_sha256` + `changed_files`）、`src/relay/merge-worker-service.mjs`（降级为槽持有者，移除 `repoDir`/`patchDir`/`testCommand`）、新增 `bin/w2m-merge-agent.mjs`（成员机侧执行） |
| 状态机 | `queued → claimed(lease) → merged/conflict/base_mismatch`；`queued → waiting_executor`（不持租约、保留位置）→ 上线回 `claimed`；超 `max_wait_hours`(72) → `escalated`（只告警，不换人）；`escalated` 超 `escalated_retention_hours`(24) → `abandoned`（释放位置，需重新提交）；operator 指定新执行者 → 回原 FIFO 位置 |
| 策略 | `merge_executor` 项目级：`submitter`（默认）/ `fixed`；`submitter` 不可用（提交者不在编队或无本地仓库）→ 回退 `fixed_executor`，未配置则 `NO_EXECUTOR` **拒绝入队**，不做"任意在线成员认领" |
| 验收 | 队列文件里搜不到 `diff --git`；`submitter` 离线后位置不变、他人无法插队；`escalated` 24 h 后转 `abandoned` 且不自动改派；`submitter` 不可用且无 `fixed_executor` 时返回 `NO_EXECUTOR` 而非入队 |
| 依赖 | W4（队列归属协作面） |
| 人日 | 6 |

### W6 部署与验收

| 项 | 内容 |
| --- | --- |
| 目标 | 证书、443、systemd、快照、压测、runbook |
| 落点 | `deploy/collab/install.sh`、`w2m-collab.service`、`runbook.md`、nginx 站点 |
| 验收 | `https://fleet.geefish.cn/healthz` 200；`http` 301；证书 SAN 匹配；外部只 22/80/443；19 台并发写锁无丢失；重启 30 s 恢复 |
| 依赖 | W4（域名与证书已于 2026-12-04 完成：`fleet.geefish.cn` A 记录已生效、Let's Encrypt 证书到期 2027-03-04、80→301、8787 外部不可达；只剩 `/healthz` 要等 W4 服务落地） |
| 人日 | 2 |

合计 **20 人日**。

## 3. 文件所有权（与 3.9.3 的硬边界）

**禁止触碰**（属于正在运行的 3.9.3 Agent，改动会被它的保存覆盖或反向覆盖）：

```
src/agent/lifecycle/deliver.mjs
src/agent/webrtc/{pool,provider-node,provider,signaling,transport}.mjs
src/p2p/{config-source,doctor,setup}.mjs
src/plugin/config-center-schema.mjs
src/plugin/fleet-joint/{p2p-bus,protocol,service}.mjs
src/plugin/fleet-target.mjs
src/plugin/p2p-webrtc-plugin.mjs
src/plugin/p2p-webrtc/pool-runtime.mjs
src/plugin/show-me.mjs
src/plugin/tools/dispatch.mjs
src/relay/{report,server,state}.mjs
package.json  cordis.patch.yml  .claude-plugin/*  codex/mcp-servers.toml
test/*（除 W1–W5 自己新增的文件）
```

**本轮只写**：

```
src/collab/**            新增
src/relay/auth/**        新增
bin/w2m-collab.mjs       新增
bin/w2m-merge-agent.mjs  新增
deploy/collab/**         新增
docs/**                  新增
tmp/<日期>/**            日志与临时件
```

对 `src/relay/server.mjs`、`src/relay/state/mjs` 这类**必须改但被占用**的文件，一律等到 3.9.3 提交后再改，且只做最小增量 diff。

## 4. 并行编排

| 阶段 | 触发条件 | 内容 | 并行度 |
| --- | --- | --- | --- |
| **A 只读设计** | 立即 | W1/W2/W3/W4/W5 各出一份实现规格（file:line、函数签名、负向断言、测试用例表），写入 `docs/design/collab-*.md` | 5 个子 Agent 并行 |
| **B 新增件实现** | 阶段 A 完成 | W4 的 `src/collab/**`、W1 的 `src/relay/auth/**`、W5 的 `bin/w2m-merge-agent.mjs` —— 全是新文件，不碰冲突面 | 3 路并行 |
| **C 接缝改造** | `git status` 中 3.9.3 的文件全部干净，且存在 3.9.3 提交 | 改 `server.mjs` / `state/*.mjs` / `merge-queue.mjs`，逐个包做，每包一提交 | 串行 |
| **D 部署验收** | 阶段 B/C 完成 + DNS 生效 | 证书、443、systemd、压测 | 1 路 |

放行条件写成机械判据，避免"以为干净"：

```powershell
# 条件 1：目标文件没有未提交改动（必须为空）
& 'D:\Program Files\Git\cmd\git.exe' status --porcelain -- src/relay/server.mjs src/relay/state.mjs src/relay/report.mjs

# 条件 2：存在触及 server.mjs 的新提交（必须比 41aae96 新）
& 'D:\Program Files\Git\cmd\git.exe' log --oneline -1 -- src/relay/server.mjs
```

**不要用 `git log --grep='3.9.3'` 当判据**：它命中的是 `525ecfe feat(backup): 300 MB cap…`，与 3.9.3 无关，会假放行。`server.mjs` 当前最后一次提交仍是 `41aae96`（v3.8.8），只有当它之上出现新提交、且 porcelain 为空，才算 3.9.3 真的落盘。

## 5. 验收门

每个包必须过三层，缺一层不算完成：

1. **单测**：`node --test --test-force-exit --test-concurrency=1 <新增套件>`，0 fail。
2. **负向断言**：越线的东西**不存在**才算过 —— 磁盘无明文 token、队列无 patch 正文、`+0.0.0.0` 无 TLS 启动失败、relay 路由在 collab 上 404。
3. **全量回归**：367 文件套件，`GIT_CEILING_DIRECTORIES=E:\DB\W2M\tmp`，滑动窗口内 0 fail。

## 6. 环境

```powershell
$env:PATH = 'D:\Program Files\Git\cmd;' + $env:PATH
$env:W2M_DSH_ROOT = 'D:\DSH'
$env:TMP = $env:TEMP = 'E:\DB\W2M\tmp\2026-12-04'
$node = 'D:\DSH\resources\runtime\primary-runtime\dependencies\node\bin\node.exe'
```

- 全量套件用 `E:\DB\W2M\tmp\2026-12-03\run-declared-suite.mjs` 跑（`npm.cmd test` 会撞 cmd.exe 8191 字符上限）。
- `scripts/preflight.mjs` 单套件超时 30 min，本机跑不完完整 preflight。

## 7. 风险与停止条件

| 风险 | 触发信号 | 处置 |
| --- | --- | --- |
| 两 Agent 抢同一文件 | `git status` 出现本 Agent 未写的改动 | 立即停手，报告，不重试 |
| 3.9.3 迟迟不落盘 | 阶段 A 完成 2 h 后仍未提交 | 暂停阶段 C，先把 W4 新文件做完 |
| 破坏性 git 操作 | 任何 `reset --hard` / `clean -fd` / `stash` | **禁止**，无例外 |
| 证书签不下来 | `NXDOMAIN` / `Timeout during connect` | 只报错，不改 DNS、不动防火墙 |

单点卡住 20 分钟或失败 5 次即暂停并汇报，不反复重试。
