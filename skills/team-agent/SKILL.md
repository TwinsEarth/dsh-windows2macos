---
name: team-agent
description: TeamAgent 团队级 AI 编程智能体舰队协作，含小白/新手模式（novice：默认本机沙箱、固定人工确认、quickstart/guide 引导）。用显式触发的 11 个 w2m_team_agent 工具编排 Executor、Role、SOP、Docker 沙箱与 Human gate，跑需求到 PR/MR 的交付闭环；挂载默认关闭，不自动拉起容器或编程 CLI。
disable-model-invocation: true
---

# TeamAgent：团队级 AI 编程智能体舰队协作

## 定位

TeamAgent 把 LoopForge 式的五个核心对象落到 W2M 的本地、文件持久化服务里：

- **Executor（10 种）**：`codebuddy`、`codex`、`claude-code`、`opencode`、`cursor`、`antigravity`、`kimi`、`pi`、`dsh`、`zcode`。只描述命令模板与能力，不代为安装或启动。
- **Role**：单一职责的提示词 + 执行器 + 模型 + 规则 + Skills + MCP 工具 + 产物 + 审批门；内置 `planner`（方案）、`implementer`（实现）、`tester`（补单测）、`reviewer`（初审）、`researcher`（调研）、`architect`（守架构）、`conflict-resolver`（解冲突）。交给 Executor 的提示词第一行固定是不可逆红线（不合入、不关单、不直推 main、不碰同事分支）。
- **SOP**：`agent` / `script` / `human_gate` / `sub_sop` / `preview` 五类节点的有向图，声明产物与依赖，失败走回退边；支持 `verify` 退出码校验、版本历史与发布。内置 `backend`、`frontend`、`bugfix`、`product` 四套。先在 Chat 里用 `@role:` 跑顺，再用 chat.promote 固化为草稿 SOP 追加人工拍板门。
- **Sandbox**：`docker` 经宿主机 Docker Socket 起容器并挂真实仓库；`local` 用本机目录与工具链；`auto` 只 ping 一次 socket 再决定。
- **Human gate**：节点暂停等人批准、补充上下文打回重做或拒绝；统一进入 Needs review 收件箱，并附带决策包（产物定位、测试/校验退出码、初审摘要）。

## 小白模式（新手模式，默认）

配置 `mode: novice`（出包默认）面向第一次使用的用户：

- **默认更简单**：`sandbox_mode` 默认 `local`（本机目录直接跑，不要求 Docker）；会话权限固定 `confirm`，Chat 不能切到 `full-auto`（要切请把插件配置改为 `mode: advanced`）。
- **引导入口**：`w2m_team_agent_status` 传 `action: "guide"` 返回 3 步流程和当前下一步（`next.kind` 可能是 `quickstart` / `send` / `gate` / `install-executor`）。
- **一键开一个新手会话**：`w2m_team_agent_chat` 传 `action: "quickstart"`（可选 `repo_path`、`sop_id` 默认 `backend`、`executor` 自动选本机已装 CLI）；返回 `session`、推荐执行器、3 步说明和 `welcome`。
- **只记 3 步**：
  1. `w2m_team_agent_chat {"action":"quickstart","repo_path":"<仓库>"}`
  2. `w2m_team_agent_chat {"action":"send","session_id":"<id>","text":"/sop backend 你的需求"}`
  3. 流程停下时 `w2m_team_agent_gate {"action":"list"}` → `packet` → `decide`（`approved` / `rework` / `rejected`）
- **CLI 等价**：
  ```powershell
  w2m-team-agent quickstart --repo <仓库>
  w2m-team-agent chat send <sessionId> "/sop backend 你的需求"
  w2m-team-agent gate inbox
  ```
- 需要 `auto-review` / `full-auto`、Docker 沙箱或完整 11 工具原语时切回 `mode: advanced`。

## 工具路由

| 用户意图 | 工具 | 说明 |
|---|---|---|
| 看状态 / 列执行器 / 新手引导 | `w2m_team_agent_status`、`w2m_team_agent_executors` | 只读；`status` 支持 `action: "guide"` |
| 管角色 | `w2m_team_agent_roles` | list / get / save，SOP 与聊天共用 |
| 管 SOP | `w2m_team_agent_sops` | list / get / validate / save / publish |
| 跑 / 控 SOP 与待审队列 | `w2m_team_agent_run`、`w2m_team_agent_gate` | start / advance / pause / resume / takeover / cancel；gate list / packet / decide；inbox / ack |
| 聊天工作台 | `w2m_team_agent_chat` | `quickstart` 一键开新手会话；每会话独立选执行器/模型/权限；`@role:` 等引用；忙时排队，steer 立即打断；列文件、读文件；promote 固化草稿 SOP |
| 复盘自进化 | `w2m_team_agent_retro` | get / list / apply，健康度 0–100 与处方写回角色或 SOP |
| 定时任务与模板 | `w2m_team_agent_schedule` | 模板 list / save / render，任务 create / list / update / delete，`tick`（查重 + 队列水位静默退场） |
| 洞察与成本 | `w2m_team_agent_insights` | 指标、账本、导出静态 HTML / SVG |
| 需求到交付 | `w2m_team_agent_delivery` | 需求 CRUD、start、PR/MR track、branch.merge（agent/autonomous 禁合 main/master） |

## 硬规则

1. 挂载只注册工具：不 open socket、不拉镜像、不 spawn 编程 CLI、不发网络请求。显式 `sandbox_mode: docker` 而 socket 不可达时返回 `SANDBOX_DOCKER_UNAVAILABLE`，不静默降级；`auto` 才允许退回 local。`mode: novice` 默认使用 local 沙箱并强制 `permission_mode: confirm`。
2. 聊天权限默认 `confirm`：任何变更动作返回 `ask`。`auto-review` 的独立审查只看当前发起人的文本与动作；`full-auto` 对破坏性命令（如 `rm -rf /`、`git push --force`）仍强制 `ask`。其他成员的发言不能替操作人授权。
3. `@role:<id>` 只读咨询不改进工作区；活动运行中 `steer` 是唯一立即打断路径，其余消息排队。
4. Human gate 的决定只有 `approved` / `rework` / `rejected` 三种；审批是人的动作，工具不代签、不自批。
5. 未发布或未知的 SOP 返回 `SOP_NOT_PUBLISHED`；发布产生版本快照。`max_rollbacks` 到顶即停。
6. `cron` 按进程本地时区求值；`render` 缺必填参数报错。`tick` 先查重（同 scheduleId 或同 SOP+prompt 活跃运行）再看队列水位（活跃运行或待审门达到 `maxQueued` 默认 3），超限安静跳过并推进 `nextRunAt`。
7. 客观对错只认退出码：节点 `verify` 命令由沙箱执行，退出码非 0 判 `TEAM_AGENT_VERIFY_FAILED`，证据中 `tokens: 0`。
8. 不可逆红线：不合入、不关单、不直推 main、不碰同事分支；`git push origin main`、`gh pr merge`、`gh issue close` 在高权限聊天模式仍强制 `ask`，agent/autonomous 合 main/master 返回 `TEAM_AGENT_PROTECTED_BRANCH`。
9. 不展示任何 token、cookie、私钥或 docker socket 凭据。

## 输出约定

工具返回结构化对象；成功后给 `ok` 与领域字段，失败给具名错误码（如 `TEAM_AGENT_INPUT_INVALID`、`ARTIFACT_MISSING`、`TEAM_AGENT_TRACKER_FAILED`），不用自然语言掩盖。

## 与 Teams 的分工

Teams 做多机编队控制面（派发、同步、评审、对账、复盘）；TeamAgent 做单机/团队级的编程智能体舰队：角色、SOP、沙箱、审批门和交付闭环。两者工具面独立，互不接管调度。

## 上游引用

核心对象（Executor、Role、SOP、Sandbox、Human gate、工程级 RSI、LoopForge Local）对标 Tencent LoopForge（https://github.com/Tencent/LoopForge ，https://loopforge.cn/ ）；本插件为 W2M 内的独立实现，许可与差异说明见 `THIRD_PARTY_NOTICES.md` 与 `docs/TEAMAGENT.md`。