# TeamAgent 3.11.0 施工计划

Status: **完成（2026-12-24）**。基线 v3.10.1（`71c185cb`），目标版本 3.11.0，范围仅限 W2M 仓内新增
TeamAgent 子插件与接线，不改动既有 21 个工具行为、不发布、不 push。

## 1. 目标与边界

- 在 W2M 中提供对标 Tencent LoopForge 的团队级编程智能体协作：10 种 Executor、Role、SOP、
  Docker Socket 沙箱、Human gate、Chat 工作台（三档权限 + 独立审查代批）、会话工作区、需求→交付、
  Needs review 收件箱、AI 定时任务与模板市场、洞察与成本（HTML/SVG 导出）、团队/项目/成员、
  通知与 tracker（GitHub / GitLab / Gitee / 工蜂）、LoopForge Local（装进 7 个宿主）。
- 默认关闭：挂载只注册 11 个工具；不 open socket、不拉镜像、不启动编程 CLI、不发网络请求。
- 不做：Web 可视化画布前端、真实外部服务集成测试、npm 发布、tag、git push。

## 2. 模块拆分

| 文件 | 职责 |
| --- | --- |
| `src/plugin/team-agent/shared.mjs` | 错误码、JSON 文件存储、id、时间 |
| `src/plugin/team-agent/executors.mjs` | 10 个执行器定义与别名归一 |
| `src/plugin/team-agent/roles.mjs` | 角色模型与 7 个单一职责内置角色、红线首行提示词合成 |
| `src/plugin/team-agent/sop.mjs` | SOP 模型、4 个内置 SOP、validate、render |
| `src/plugin/team-agent/sandbox.mjs` | Docker Socket transport、local runner、auto 选择 |
| `src/plugin/team-agent/engine.mjs` | DAG 调度、产物门禁、回退、human gate、sub_sop、pause/resume/takeover |
| `src/plugin/team-agent/chat.mjs` | 会话、`@` 引用解析、风险判定、三档权限、队列与 steer、文件 |
| `src/plugin/team-agent/rsi.mjs` | 健康度复盘与处方应用（幂等） |
| `src/plugin/team-agent/cost.mjs` | Token/成本账本与 HTML/SVG 导出 |
| `src/plugin/team-agent/schedule.mjs` | 模板版本与渲染、本地时区 cron、tick |
| `src/plugin/team-agent/delivery.mjs` | 需求、PR/MR 跟踪、分支合并、tracker 适配 |
| `src/plugin/team-agent/service.mjs` | `dispatch()` 动作路由，唯一业务入口 |
| `src/plugin/team-agent-plugin.mjs` | 插件 ROW、11 工具注册、config 归一 |
| `lib/team-agent.js`、`bin/w2m-team-agent.mjs` | 包导出 seam 与 CLI（`local install`、`status`） |

## 3. 接线清单

- `package.json`：版本 3.11.0、description 53 tools 与 TeamAgent 说明、exports `./dsh-team-agent`、
  bin `w2m-team-agent`、`test:team-agent` 并加入 `scripts.test`。
- `plugin.json`、`.claude-plugin/plugin.json`、`.claude-plugin/marketplace.json`、
  `codex/mcp-servers.toml`：版本 3.11.0。
- `cordis.patch.yml`：追加默认关闭的 `dsh-team-agent` 行。
- `scripts/accepted-orphans.mjs`、`test/claims.test.mjs`、`test/teams-plugin.test.mjs`、`README.md`。
- 文档：`docs/TEAMAGENT.md`、`skills/team-agent/SKILL.md`、本计划、`CHANGELOG.md`、
  `docs/acceptance/3.11.0/W2M-3110-TEAMAGENT.json`。

## 4. 阶段与验收

| 阶段 | 内容 | 验收 |
| --- | --- | --- |
| P1 | 核心模型（shared / executors / roles / sop / sandbox / chat / schedule） | `team-agent-core.test.mjs` 29 通过 |
| P2 | 引擎（DAG、回退、gate 决策包、sub_sop、script、preview、verify 退出码、产物快照） | `team-agent-engine.test.mjs` 18 通过 |
| P3 | 服务层（dispatch、chat 权限与 promote、rsi、schedule 查重/水位、delivery 保护分支、insights） | `team-agent-service.test.mjs` 17 通过 |
| P4 | 插件与 CLI（11 工具、config 归一、patch 行、local install 7 宿主） | `team-agent-plugin.test.mjs` 12 通过 |
| P5 | 接线、文档、发布门禁 | `claims` / `accepted-orphans` / `teams-plugin` / `release-check` 通过 |
| P6 | LoopForge v3.11.0 六条落地经验收尾（chat.promote、单一职责角色、红线首行+合入护栏、tick 查重+水位、verify 0 Token 门禁、gate 决策包） | 全套 76 测试通过；`release-check check` GREEN |

## 5. 测试驱动修掉的缺陷

1. `handleNodeFailure` 把节点失败状态写到 SOP 定义而非节点状态。
2. `advance` 驱动 `sub_sop` 后未重扫父节点，误判 `stuck on nodes`。
3. `createRun` 空 `repoPath` 覆盖了插件默认仓库。
4. `schedule.template.render` 对同步接口调 `.then`。
5. `rsi.applyPrescription` 读 `loaded.value` 而非 `retro`。
6. `chat.saveSession` 索引漏新会话；CLI 入口判断用 URL pathname 不兼容含空格路径。

## 6. 风险与回滚

- 风险：Docker 沙箱在无守护进程环境不可用 → `auto` 回落 local，显式 `docker` 返回
  `SANDBOX_DOCKER_UNAVAILABLE`；真实外部 tracker 不可用 → 返回 `TEAM_AGENT_TRACKER_FAILED`。
- 回滚：子插件行保持 `disabled: true`；不涉及数据库迁移；移除新增文件即可回到 v3.10.1。