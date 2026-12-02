# 联合编队修正优先级与真机状态（3.8.3）

原表 P0→P4 的顺序不推翻；在 P0 与 P1 之间插入 P0.5。P0.5 是 P1 合并记录的前置条件，不是可选的“文档补充”。
本文件只记录 3.8.3；版本号不得擅自拔高或自创。

> 2026-11-30 晚闭环汇总见 `docs/W2M-3.8.3-FLEET-CLOSURE-2026-11-30.md`；
> 机器可读证据见 `docs/acceptance/3.8.3/fleet-closure-evidence-2026-11-30.json`。

## 一、协议与契约优先级

| 优先级 | 事项 | 本轮状态 | 依赖 / 证据 |
| --- | --- | --- | --- |
| P-1 | 手工对照实验 | 协议 + harness + 30×4 合成预跑已完成；验收标准补充“下游结果优先（测试/门禁/人工验收）” | `docs/FLEET-FUSION-EXPERIMENT.md`、`docs/FLEET-FUSION-EXPERIMENT-RESULT.md`；合成结果 `gate=false`，默认仍取最优 |
| P0 | 任务分层字段 + 评分 Agent 结构化输出 | 已落地：`w2m_run` 三字段 all-or-none；评分表 schema/CLI 无独立评分工具 | task-tier 5/5、relay 3/3、score-sheet 10/10 |
| **P0.5** | **评分表持久化 + `rubric_version`** | **已落地：`score_sheet_key` 进入 canonical 哈希；本机 `<stateDir>/joint-scoring/<round>/<machine>/<key>.json` 原子写；换 rubric 换键** | `src/plugin/fleet-joint/score-sheet.mjs`；`persistScoreSheet` 10/10；P1 的前置 |
| P1 | 普通任务 append-only + 核心任务合并记录写入 ledger | 普通任务 ledger + `task.created` 事件已完成；**核心任务合并记录已定义 `task.merged` 形状，但尚未接入 tally/refine tally** | 合并记录必须引用 P0.5 的 `score_sheet_key` + `rubric_version`；见 `docs/JOINT-SCORING-AGENT.md` §6 |
| P2 | 评分 Agent 独立部署 | 契约已写明“独立进程/独立 DSH Agent、只读、不派发”；四机实网未验证 | `docs/JOINT-SCORING-AGENT.md` §4 |
| P3 | 专业模式规则路由 | 已落地 `routing_basis`：`cold_start` 时 `critical` 强制多机、其余单机；`history_samples>=5` 后才按 divergent 率阈值 | `negotiateRoute` + `w2m_joint_round action=negotiate`；policy 8/8、joint-tools 2/2 |
| P4 | 经济模式（依赖 artifact sink） | 已显式 `sync_channel_not_ready=true` / `SYNC_CHANNEL_NOT_READY`；不启用生产同步 | artifact sink / 哈希同步协议未闭合 |

## 二、真机缺陷 D7–D13

| ID | 缺陷 | 修复 | 回归 |
| --- | --- | --- | --- |
| D7 | `show_me` 差异行渲染成 `[object Object]` | `diffMarkdown` 统一走 `diffLines({ differences })`，结构化条目输出 `${machine_name}.${field}` 标签 | `test/show-me.test.mjs` 对象差异用例，不出现 `[object Object]` |
| D8 | `broadcast` 观察者未收敛到在线集合 | `createTask` 先算 `onlineIds/allIds/targetIds`，`broadcast` 默认只取在线；`targetsFor` 以 `targetMachines: targetIds` 为权威；其他模式保持 `undefined` 让既有 fleet 过滤生效；`include_offline:true` 可排队全部 | `test/broadcast.test.mjs` 在线窄化 + 离线回退；`chatops-fleet-live` / `chatops-takeover` 防止 scoped dispatch 误拒 |
| D9 | 接收端未配 sink，发送端不可见 | `TeamsDataPlane.status()` 增加 `receive_ready/sink_configured/sink_kind/receive_blocked_by`；四机目录 sink 已配置；TOFUTURE 向 macmini / IM2A / HSD 各发 1 MB，均 `artifact-received` + ACK + 落盘 SHA 一致 | `test/teams-data-plane.test.mjs` 有/无 sink 两态；真机 1 MB 三机 ACK |
| D10 | PlanA 无人在场时无法闭环 | `approvePlan` 接受 `agent_confirmation` 并写入签名体；CLI `approve --agent` / `dispatch --agent`；`markDispatched({allowAgentApproval})` 为显式降级；模型工具面不可设置；默认仍人类，PlanB final 仍 `requireHuman:true` | `test/team-approval-stage.test.mjs`、`test/joint-cli.test.mjs` |
| D11 | PlanB 缺票不可见 | `participationSummary()` 进入 `publicRound().participation`：`quorum_required`、提案/票数、缺失机器、`ready_to_tally`、`blocked_by`、逐机 `needs_active_agent` | `test/fleet-joint-policy.test.mjs` |
| D12 | 窄 PATH 下 `spawn powershell.exe ENOENT`，DPAPI 假失败 | `resolvePowershell()` 优先绝对路径 `%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe`，非常规镜像才回退；两个测试改用绝对路径 | `test/backup-machine-key.test.mjs` 窄 PATH 解析用例；`backup-access`、`backup-run`、`entry-guard`、`dsh-page-boot` 复跑通过 |
| D13 | 模型可通过 `w2m_joint_round.allow_agent_approval` 自行打开审批降级 | 从工具 schema 与调用路径移除该参数；Agent 自签只允许操作员 CLI 显式发起；工具面恢复“不得设置 allow-list/凭据”的暴露边界 | `test/tool-cards.test.mjs` exposure 断言；`tools-surface` digest 回到 D10 前固定值 |

## 三、P0/P1 真机闭环

### PlanA：已关闭

- round `jr_c2965d1ec3e65e70295ec5a4`；plan `1fb2c3a2…d62868`。
- `planned → running` 使用签名 Agent 审批 `e88d5940…`（`method:'agent'`、key `01bbd804fb41fdea`、TTL 10 分钟）。
- 真实 `POST /v1/task` 派发 replicate `01M8M22H5R3J2JA6C6RZPQVY5V`，目标四机：
  ToFuture / macmini / IM2A / HSD。四机 `node --version` 均 `exit 0`，lease 全 `done`。
- 聚合 `divergent`：未声明 `base_commit`，且 Node 大版本不同；`notes` 明确“执行完整不等于树一致”。
- 结果写回 `recordExecutionResults` 后 round 进入 `verifying`；本轮 `report`（ToFuture）与 `closeout` 落库，
  最终 `status=closed`、`checks.release=false`。
- **`sync_state` 已补跑（2026-11-30）**：因 TOFUTURE DSH 应用崩溃，改用独立进程构造真实
  `P2PWebRtcService` + `FleetJointP2PBus` + `FleetJointService`，先通过
  `POST /v1/peer/announce` 重新发布 TOFUTURE 的 `static_key`，再由三台对端各自启动 pool 并
  `ensure(TOFUTURE)`，最后在 TOFUTURE 执行 `publishRoundState({roundId})`。
  结果 `ok=true`，`sent=[macmini, IM2A, HSD]`，`failed=[]`；三条通道均 `secure`，单条 7,897 bytes，
  合计 23,691 bytes。三台远端 round 文件均从 `scoring` 变为 `tallied`，并带有同一
  `final_sha256=ee0bded5…`。该证据是进程级真实 P2P 重放，不再只是本地落库。

### PlanB：已 tally，未 finalize

- round `jr_618bdcf257ba1254da7ac951`；本地方案 `pr_84e4889905a18e79`（3 段）。
- 参与机 4 台，`quorum_required=2`；已收到 4 张 ballot：ToFuture 92、macmini 90、IM2A 88、HSD 86。
- `tally` 成功：`status=tallied`、`winner_proposal_id=pr_84e4889905a18e79`、`sum=356`、`average=89`、
  `ballots=4`、`required_ballots=4`、`partial=false`、`final_sha256=ee0bded5de00282dbb89bfcdbf1268f9d920420147e34dc8fbc998171c00a2ae`。
- 三台远端 round 已通过上面的 `sync_state` 重放收敛到同一 `tallied` 快照。
- `finalize` 仍未执行：默认 `requireHuman:true`，需要操作员二次人工审批；这是策略门禁，不是协议失败。

## 四、artifact sink 与 1 MB P2P 复测

- 已配置：
  - TOFUTURE `C:\Users\fangw\.dsh\xclient\dataplane\sink.json` → `C:/Users/fangw/.dsh/xclient/artifacts-received`
  - IM2A `C:\Users\Administrator\.dsh\xclient\dataplane\sink.json` → `C:/Users/Administrator/.dsh/xclient/artifacts-received`
  - macmini `/Users/fang/.dsh/xclient/dataplane/sink.json` → `/Users/fang/.dsh/xclient/artifacts-received`
  - HSD `C:\Users\AU\.dsh\xclient\dataplane\sink.json` → `C:\Users\AU\.dsh\xclient\dataplane\inbox`
- **完整 P2P 1 MB 已闭环（2026-11-30）**：TOFUTURE 启动真实 pool，三台对端各自运行
  `TeamsDataPlane` 接收端并 `ensure(TOFUTURE)`；TOFUTURE 用同一数据面依次
  `sendArtifact` 1,048,576 bytes 到 macmini / IM2A / HSD。
  - 三台均 `ok=true`、`chunks=6`、`transport=webrtc-v1`、ACK `ok=true`。
  - 统一 SHA256 `732212c6ec47e11dbb8caabe9a54110cf3297619010e5817ae3c7924a632bd6d`。
  - 三条通道均 `secure`，`path=relay`（WebRTC DataChannel 经 TURN relay，`relay_used=false` 指未回落应用层 Relay）。
  - 落盘文件与 SHA：
    - macmini `/Users/fang/.dsh/xclient/artifacts-received/9ad39a05b0fb85748683b58d869b69b6.json`，1,048,576 bytes，SHA 同上。
    - IM2A `C:\Users\Administrator\.dsh\xclient\artifacts-received\eb04721804be1c578a5a545bea009fde.json`，1,048,576 bytes，SHA 同上。
    - HSD `C:\Users\AU\.dsh\xclient\dataplane\inbox\d0d98fac5d2b2bb62fb04c38b80aa838.json`，1,048,576 bytes，SHA 同上。
- 接收端 `TeamsDataPlane` 事件为 `artifact-received`，ACK 在 `deliverArtifact` 完成且 SHA 校验通过后才发出；
- 这同时验证 D9 的 `receive_ready=true`、`sink_configured=true`、`sink_kind=dir`；不再是“仅配置可加载”。

## 五、pnpm 11.28.5 供应链策略

- `minimumReleaseAge` 默认 24h；profile `package.json` 的 w2m 为 3.8.2，目标 3.8.3 发布不足 24h。
- 已在 `C:\Users\fangw\.dsh\profiles\desktop\pnpm-workspace.yaml` 的 `minimumReleaseAgeExclude`
  加入 `@twinsearth/w2m-dsh-plugin@3.8.3`；`pnpm config get minimumReleaseAgeExclude` 可读到。
- 临时目录验证：加入排除项后 `pnpm add @twinsearth/fang-dsh-plugin@3.10.3` 可解析 6 个包并安装成功，
  说明包、registry、网络都正常。
- **实际 profile 复测（2026-11-30）**：在 `C:\Users\fangw\.dsh\profiles\desktop` 用 pnpm 11.28.5 执行
  `pnpm add @twinsearth/w2m-dsh-plugin@3.8.2 --lockfile-only`，输出
  `Lockfile passes supply-chain policies`，`exit=0`，`pnpm-lock.yaml` 哈希不变；
  resolved 159 packages。此前 `ERR_PNPM_RESOLUTION_POLICY_VIOLATIONS_UNHANDLED` 不再出现。
- **3.8.3 实装（2026-11-30）**：npm 发布后在同一 profile 执行
  `pnpm add @twinsearth/w2m-dsh-plugin@3.8.3`，输出
  `Lockfile passes supply-chain policies`、`+ @twinsearth/w2m-dsh-plugin 3.8.3`，`exit=0`；
  `package.json`、`pnpm-lock.yaml` 与 `node_modules/@twinsearth/w2m-dsh-plugin/package.json` 均为 3.8.3。
  `minimumReleaseAge` 未再阻断，`ERR_PNPM_RESOLUTION_POLICY_VIOLATIONS_UNHANDLED` 未复现。
- **仍未处理**：`EBADF ... symlink '.dsh/profiles/desktop' -> pnpm/store/v11/projects/...`
  是本机符号链接权限故障，与 policy violation 不是同一条；本轮实装 3.8.3 未触发，仍按独立故障保留。
  已安装文件需重启 DSH 才会被进程加载。

## 六、发布口径与 3.8.3 发布结果

- 当前版本：**3.8.3**；`package.json`、`plugin.json`、`.claude-plugin/plugin.json`、
  `.claude-plugin/marketplace.json`、`codex/mcp-servers.toml` 一致。
- 发布包由 `node scripts/pack.mjs --out dist` 生成；文件数、bytes 与 SHA256 以
  `dist/twinsearth-w2m-dsh-plugin-3.8.3.tgz.sha256` 和 `dist/SHA256SUMS` 为准（这两个文件不写回
  包内文档，避免自引用导致哈希漂移）。旧包 `f2315acd…` 不含 D7–D13，已作废。
- **npm**：`@twinsearth/w2m-dsh-plugin@3.8.3` 已发布到 `registry.npmjs.org`，`latest=3.8.3`；
  从 npm 下载的 tarball SHA256 与本地 `dist/twinsearth-w2m-dsh-plugin-3.8.3.tgz` 一致
  （`5f3bc2c23b3ff52daae58752b711b29145d17888b39056c5093e869af5d71eaa`，3,329,978 bytes）。
- **GitHub Release**：`https://github.com/TwinsEarth/dsh-windows2macos/releases/tag/v3.8.3` 已发布，
  资产为 `twinsearth-w2m-dsh-plugin-3.8.3.tgz`（GitHub digest 同为 `5f3bc2c2…`）与 `SHA256SUMS`。
- **GitHub Packages**：Release published 触发的 `Packages` workflow run `46297036644` 成功，
  `@twinsearth/w2m-dsh-plugin@3.8.3` 已镜像到 `npm.pkg.github.com`。
- **Git 状态**：`release/v3.8.3` 与 tag `v3.8.3` 已推送到 `TwinsEarth/dsh-windows2macos`；
  tag 指向 `aa353cf`。因发布 token 缺少 `workflow` scope，tag 的 `.github/workflows` 保留上一版；
  npm 包不包含 `.github`，包内字节与 `8bd17f8` 源码树打包结果一致，工作流改动仍保留在本地 `8bd17f8`。
- “三方发布”按 `docs/RELEASE-STABLE.md` 与 `.github/workflows/release.yml` 执行：npm、GitHub Release、
  GitHub Packages。账号/token 已核验：npm `twinsearth`、GitHub `TwinsEarth` 且仓库
  `permissions.push=true`。

## 七、整体闭环状态

**3.8.3 已完成代码修复、全量回归、preflight、npm / GitHub Release / GitHub Packages 三方发布，并在 Windows 与 macmini profile 实装；PlanB 已 4/4 tally，`sync_state` 与完整 P2P 1 MB sink 已真机复证。剩余只有 finalize 人工审批、DSH 进程重启加载 3.8.3、弃权重派与 workflow scope 等边界项。**

已闭环：

1. D7–D13 代码与定向回归（五文件 71/71、CLI 21/21、fleet-joint 116/116）。
2. 全量 `5053 tests / 1128 suites / pass 5017 / fail 0 / skipped 36`；preflight 16 pass / 0 fail / 1 accepted。
3. PlanA 真机 `planned → running → verifying → closed`，四机 `node --version` 全部 exit 0。
4. 3.8.3 三方发布与 profile 实装（Windows `package.json` / lock / node_modules 均 3.8.3；macmini profile 也均 3.8.3）。
5. PlanB 4 张 ballot、`tallied`、winner `pr_84e4889905a18e79`、`final_sha256=ee0bded5…`。
6. `sync_state` 真机重放：三台 `sent`、零 `failed`、每条 7,897 bytes，三台 round 均 `tallied`。
7. 完整 P2P 1 MB 到 macmini / IM2A / HSD：三台 ACK、6 chunks、统一 SHA `732212c6…`，落盘文件 SHA 一致。

仍阻塞 / 未做：

1. PlanB `finalize` 未执行；默认 `requireHuman:true`，需操作员二次人工审批。
2. TOFUTURE DSH 应用仍报“无法启动或已意外停止”，当前用独立进程完成 P2P 复证；DSH UI 内调用未验。
3. 四机 DSH 运行进程仍加载升级前代码：Windows 与 macmini profile 均已 3.8.3，但都未重启；
   IM2A / HSD profile 尚未升级到 3.8.3。重启后才能验证 3.8.3 在 DSH 进程内的 Teams 工具面与 `sync_state`。
4. 1 小时弃权重派仍只到建议，未生成新 generation。
5. `EBADF` symlink 故障未复现但未关闭。
6. tag 的 `.github/workflows` 未更新（发布 token 无 `workflow` scope），需后续用具备该权限的凭据补推。
7. Teams 六技能已注册并通过单测/工具面测试，但“用户显式触发 / 事件驱动”在真实 DSH UI 内的加载与触发仍未做 UI 级复证。
