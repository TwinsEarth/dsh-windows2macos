# 联合编队修正优先级与真机状态（3.8.3）

原表 P0→P4 的顺序不推翻；在 P0 与 P1 之间插入 P0.5。P0.5 是 P1 合并记录的前置条件，不是可选的“文档补充”。
本文件只记录 3.8.3；版本号不得擅自拔高或自创。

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
| D9 | 接收端未配 sink，发送端不可见 | `TeamsDataPlane.status()` 增加 `receive_ready/sink_configured/sink_kind/receive_blocked_by`；IM2A、macmini、TOFUTURE 配置目录 sink，HSD 沿用既有 sink | `test/teams-data-plane.test.mjs` 有/无 sink 两态 |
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
- **未重放**：`sync_state` 的 P2P 广播依赖 DSH 进程内的共享 WebRTC pool；headless CLI 只完成状态落库与本地
  closeout，未在 CLI 进程内发送 `round_state` 帧。下一次在 DSH 会话内执行
  `w2m_joint_round action=sync_state` 才能验证三机接收端收敛。

### PlanB：仍在 scoring

- round `jr_618bdcf257ba1254da7ac951`；本地方案 `pr_84e4889905a18e79`（3 段）。
- 参与机 4 台；当前仅 1 个提案（ToFuture）和 1 张 ballot（ToFuture），`quorum_required=2`。
- `tally` 被 `JOINT_SCORE_QUORUM` 拒绝；`finalize` 被 `JOINT_TALLY_REQUIRED` 拒绝。
- 需要 IM2A 与 HSD 各有一个活跃 DSH agent 参与 propose/score；仅靠 CLI 不能替代对端 agent 投票。

## 四、artifact sink 与 1 MB 复测

- 已配置：
  - TOFUTURE `C:\Users\fangw\.dsh\xclient\dataplane\sink.json` → `C:/Users/fangw/.dsh/xclient/artifacts-received`
  - IM2A `C:\Users\Administrator\.dsh\xclient\dataplane\sink.json` → `C:/Users/Administrator/.dsh/xclient/artifacts-received`
  - macmini `/Users/fang/.dsh/xclient/dataplane/sink.json` → `/Users/fang/.dsh/xclient/artifacts-received`
  - HSD 沿用既有 sink
- 每个 sink 均以 `{kind:'dir', root:...}` 落盘；安装版 3.8.2 的 `TeamsDataPlane` 能加载 `sink.kind=dir`。
- **尚未复测**：1 MB → macmini / 1.7 KB → IM2A 的接收落盘与 SHA 校验仍需在 3.8.3 安装后重跑；
  当前只证明 sink 配置可加载，不证明 1 MB 已写入 `artifacts-received`。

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

**3.8.3 已完成代码修复、全量回归、preflight、npm / GitHub Release / GitHub Packages 三方发布，并在 desktop profile 实装；PlanB、sink 落盘与 DSH 进程内 sync_state 仍未闭环。**

已闭环：

1. D7–D13 代码与定向回归（五文件 71/71、CLI 21/21、fleet-joint 116/116）。
2. 全量 `5053 tests / 1128 suites / pass 5017 / fail 0 / skipped 36`；preflight 16 pass / 0 fail / 1 accepted。
3. PlanA 真机 `planned → running → verifying → closed`，四机 `node --version` 全部 exit 0。
4. 3.8.3 三方发布与 profile 实装（`package.json` / lock / node_modules 均 3.8.3）。

仍阻塞：

1. `sync_state` 未在 headless CLI 重放，P2P 三机接收端状态未复证。
2. PlanB 只有 1 票，`quorum_required=2`，未 tally/finalize。
3. 1 MB → macmini / 1.7 KB → IM2A 未复测落盘与 SHA。
4. DSH 进程仍加载 3.8.2，需重启后才会加载已安装的 3.8.3；桌面 UI 无真实点击证据。
5. 1 小时弃权重派仍只到建议，未生成新 generation。
6. `EBADF` symlink 故障未复现但未关闭。
7. tag 的 `.github/workflows` 未更新（发布 token 无 `workflow` scope），需后续用具备该权限的凭据补推。
