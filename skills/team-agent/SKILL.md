---
name: team-agent
description: TeamAgent 团队级 AI 编程智能体舰队协作。用显式触发的 11 个 w2m_team_agent 工具编排 Executor、Role、SOP、Docker 沙箱与 Human gate，跑需求到 PR/MR 的交付闭环；挂载默认关闭，不自动拉起容器或编程 CLI。
disable-model-invocation: true
---

# TeamAgent：团队级 AI 编程智能体舰队协作

## 定位

TeamAgent 把 LoopForge 式的五个核心对象落到 W2M 的本地、文件持久化服务里：

- **Executor（10 种）**：`codebuddy`、`codex`、`claude-code`、`opencode`、`cursor`、`antigravity`、`kimi`、`pi`、`dsh`、`zcode`。只描述命令模板与能力，不代为安装或启动。
- **Role**：提示词 + 执行器 + 模型 + 规则 + Skills + MCP 工具 + 产物 + 审批门；内置 `planner`、`implementer`、`tester`、`reviewer`。
- **SOP**：`agent` / `script` / `human_gate` / `sub_sop` / `preview` 五类节点的有向图，声明产物与依赖，失败走回退边；支持校验、版本历史与发布。内置 `backend`、`frontend`、`bugfix`、`product` 四套。
- **Sandbox**：`docker` 经宿主机 Docker Socket 起容器并挂真实仓库；`local` 用本机目录与工具链；`auto` 只 ping 一次 socket 再决定。
- **Human gate**：节点暂停等人批准、补充上下文打回重做或拒绝；统一进入 Needs review 收件箱。

## 工具路由

| 用户意图 | 工具 | 说明 |
|---|---|---|
| 看状态 / 列执行器 | `w2m_team_agent_status`、`w2m_team_agent_executors` | 只读 |
| 管角色 | `w2m_team_agent_roles` | list / get / save，SOP 与聊天共用 |
| 管 SOP | `w2m_team_agent_sops` | list / get / validate / save / publish |
| 跑 / 控 SOP 与待审队列 | `w2m_team_agent_run`、`w2m_team_agent_gate` | start / advance / pause / resume / takeover / cancel；gate list / decide；inbox / ack |
| 聊天工作台 | `w2m_team_agent_chat` | 每会话独立选执行器/模型/权限；`@role:` 等引用；忙时排队，steer 立即打断；列文件、读文件 |
| 复盘自进化 | `w2m_team_agent_retro` | get / list / apply，健康度 0–100 与处方写回角色或 SOP |
| 定时任务与模板 | `w2m_team_agent_schedule` | 模板 list / save / render，任务 create / list / update / delete，`tick` |
| 洞察与成本 | `w2m_team_agent_insights` | 指标、账本、导出静态 HTML / SVG |
| 需求到交付 | `w2m_team_agent_delivery` | 需求 CRUD、start、PR/MR track、branch.merge |

## 硬规则

1. 挂载只注册工具：不 open socket、不拉镜像、不 spawn 编程 CLI、不发网络请求。显式 `sandbox_mode: docker` 而 socket 不可达时返回 `SANDBOX_DOCKER_UNAVAILABLE`，不静默降级；`auto` 才允许退回 local。
2. 聊天权限默认 `confirm`：任何变更动作返回 `ask`。`auto-review` 的独立审查只看当前发起人的文本与动作；`full-auto` 对破坏性命令（如 `rm -rf /`、`git push --force`）仍强制 `ask`。其他成员的发言不能替操作人授权。
3. `@role:<id>` 只读咨询不改进工作区；活动运行中 `steer` 是唯一立即打断路径，其余消息排队。
4. Human gate 的决定只有 `approved` / `rework` / `rejected` 三种；审批是人的动作，工具不代签、不自批。
5. 未发布或未知的 SOP 返回 `SOP_NOT_PUBLISHED`；发布产生版本快照。`max_rollbacks` 到顶即停。
6. `cron` 按进程本地时区求值；`render` 缺必填参数报错。
7. 不展示任何 token、cookie、私钥或 docker socket 凭据。

## 输出约定

工具返回结构化对象；成功后给 `ok` 与领域字段，失败给具名错误码（如 `TEAM_AGENT_INPUT_INVALID`、`ARTIFACT_MISSING`、`TEAM_AGENT_TRACKER_FAILED`），不用自然语言掩盖。

## 与 Teams 的分工

Teams 做多机编队控制面（派发、同步、评审、对账、复盘）；TeamAgent 做单机/团队级的编程智能体舰队：角色、SOP、沙箱、审批门和交付闭环。两者工具面独立，互不接管调度。

## 上游引用

核心对象（Executor、Role、SOP、Sandbox、Human gate、工程级 RSI、LoopForge Local）对标 Tencent LoopForge（https://github.com/Tencent/LoopForge ，https://loopforge.cn/ ）；本插件为 W2M 内的独立实现，许可与差异说明见 `THIRD_PARTY_NOTICES.md` 与 `docs/TEAMAGENT.md`。