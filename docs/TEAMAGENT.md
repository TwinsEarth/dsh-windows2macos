# TeamAgent：团队级 AI 编程智能体舰队协作

Status: **implemented slice in 3.11.2 (2026-12-25)**. TeamAgent is an opt-in sub-plugin (`dsh-team-agent`,
package subpath `./dsh-team-agent`, CLI `w2m-team-agent`), disabled by default. It is modelled on
Tencent LoopForge (https://github.com/Tencent/LoopForge, https://loopforge.cn/) and brings its five
core objects — Executor, Role, SOP, Sandbox, Human gate — into W2M as a local-first, file-backed
service on top of the existing team tool surface.

Mounting the sub-plugin only registers tools. It does not open a Docker socket, pull an image, spawn
any coding CLI, or touch the network. Every side effect happens on an explicit tool call for a state
directory the operator configured.

## 1. Core objects

| object | what it is | where it lives |
| --- | --- | --- |
| Executor | one of ten executor adapters (`codebuddy`, `codex`, `claude-code`, `opencode`, `cursor`, `antigravity`, `kimi`, `pi`, `dsh`, `zcode`), each with a command template and capability flags. `dsh` (DeepSeek Harness) runs natively in-process through the DSH desktop client's built-in subagent runtime when that host is present — no external `dsh` CLI is needed there | `src/plugin/team-agent/executors.mjs`, `src/plugin/team-agent/dsh-native.mjs` |
| Role | reusable single-responsibility agent definition = prompt + executor + model + rules + skills + MCP tools + artifacts + approval gates; every composed prompt has the irreversible red lines welded to its literal first line; built-ins: `planner`, `implementer`, `tester`, `reviewer`, `researcher`, `architect`, `conflict-resolver` | `src/plugin/team-agent/roles.mjs` |
| SOP | ordered graph of typed nodes (`agent`, `script`, `human_gate`, `sub_sop`, `preview`) with declared artifacts, `dependsOn`, `verify` exit-code commands, failure rollback edge, validation, version history and publish/draft state; built-ins: `backend`, `frontend`, `bugfix`, `product` | `src/plugin/team-agent/sop.mjs`, `engine.mjs` |
| Sandbox | workspace host: `docker` spawns a container through the host Docker socket with the real repository bind-mounted; `local` runs against a local directory with the host toolchain; `auto` pings the socket once and falls back to local | `src/plugin/team-agent/sandbox.mjs` |
| Human gate | a node that pauses the run, yields a `needs_review` item and attaches a decision packet (changed artifact/source pointers, verify/test exit codes, review excerpt); a human approves, reworks (with extra context, sent back to an upstream node) or rejects | `engine.mjs`, `service.mjs` |

## 1.1 Novice mode (小白模式 / 新手模式)

`mode: novice` is the shipped default and is meant for a first run:

- **Simpler defaults**: `sandbox_mode` defaults to `local` (no Docker required); chat
  sessions are fixed to `permissionMode: confirm` (trying to patch to `full-auto` returns
  `TEAM_AGENT_CHAT_INVALID`). Switch to `mode: advanced` to use `auto-review` / `full-auto`,
  `auto`/`docker` sandboxes and the full advanced surface.
- **Guided entry**: `w2m_team_agent_status` with `action: "guide"` returns the 3-step
  walkthrough and the single `next` action for the current state (`quickstart`, `send`,
  `gate`, or `install-executor`).
- **One-call quickstart**: `w2m_team_agent_chat` with `action: "quickstart"` creates a
  ready session with the first executor found on PATH (or `codebuddy` as fallback), keeps
  `confirm` permission, and returns `session`, `executor`, `detectedExecutors`, `welcome`
  and the 3-step guide. `sop_id` defaults to `backend`; `repo_path` is optional if the
  plugin already has one configured. Inside the DSH desktop client, the built-in `dsh`
  executor is detected as available and preferred even when no coding CLI is on PATH: each
  SOP role runs as an in-process child Agent of the live DSH session, in the workspace
  directory, through the host `subagents` service. Outside DSH the detection falls back to
  the regular PATH scan.
- **Three steps to remember**:
  1. `w2m_team_agent_chat {"action":"quickstart","repo_path":"<repo>"}` (or CLI
     `w2m-team-agent quickstart --repo <repo>`)
  2. `w2m_team_agent_chat {"action":"send","session_id":"<id>","text":"/sop backend 你的需求"}`
     (or `w2m-team-agent chat send <id> "/sop backend 你的需求"`)
  3. `w2m_team_agent_gate {"action":"list"}` → `packet` → `decide` with `approved`,
     `rework` or `rejected` (or CLI `w2m-team-agent gate inbox` / `gate approve <id>`)
- `w2m-team-agent quickstart` validates the repo directory exists before creating the
  session; `w2m-team-agent local install` records `"mode": "novice"` in
  `.team-agent/team-agent.json`.

## 2. Tool surface

Eleven tools, registered only when the `dsh-team-agent` row is enabled:

| tool | capability |
| --- | --- |
| `w2m_team_agent_status` | state-dir summary: mode, runs, inbox count, chat sessions, schedules, config; `action=guide` returns the novice 3-step walkthrough and current `next` action |
| `w2m_team_agent_executors` | list the ten executors and their aliases |
| `w2m_team_agent_roles` | list / get / save roles (SOP and chat share the same definitions) |
| `w2m_team_agent_sops` | list / get / validate / save / publish SOPs, including version history |
| `w2m_team_agent_run` | start / advance / get / list / pause / resume / takeover / cancel a SOP run; gate list & decide; needs-review inbox and ack |
| `w2m_team_agent_gate` | dedicated entry for the Needs review inbox: list items, fetch the decision packet (`packet`), approve / rework / reject a gate, acknowledge an item |
| `w2m_team_agent_chat` | Chat workbench sessions: `quickstart` for a novice-ready session, create / list / get / patch (executor, model, permission mode), send, steer, list files, read a file, `promote` (freeze consulted roles into a draft SOP + human gate) |
| `w2m_team_agent_retro` | per-run retrospective (`health` 0–100, prescriptions), list, apply a prescription back to a role or SOP as a new version |
| `w2m_team_agent_schedule` | AI scheduled tasks over parameterized templates, template list / save / render, create / list / update / delete, and `tick` |
| `w2m_team_agent_insights` | engineering metrics, business-domain report, token / cost ledger at list prices, export as static HTML or SVG |
| `w2m_team_agent_delivery` | requirement → delivery loop: requirement CRUD and start, PR/MR tracking and refresh, direct branch merge |

All tools go through `service.dispatch()`; an invalid or unknown action returns a structured error
code (`TEAM_AGENT_INPUT_INVALID`, `TEAM_AGENT_TRACKER_FAILED`, `SANDBOX_DOCKER_UNAVAILABLE`, …)
instead of throwing.

## 3. Chat workbench and permissions

`@` references are parsed by `chat.mjs`: `@role:<id>`, `@skill:<id>`, `@requirement:<id>`,
`@sop:<id>`, `@repo:<path>`. A `/sop <id> ...` message dispatches a SOP run from the chat.
While a session is busy, a new message is queued; a `steer` bypasses the queue, is appended to the
active run's feedback, and records a `chat.steer` event.

Three permission modes on each chat session:

| mode | behaviour |
| --- | --- |
| `confirm` (default) | any mutating action returns `ask` and waits for a human |
| `auto-review` | an independent reviewer (no tools, no credentials) sees only the current initiator's text and the action; routine operations pass, high-risk or unauthorised ones return `ask` |
| `full-auto` | runs in order without prompts; destructive commands such as `rm -rf /` or `git push --force` still return `ask` |

A read-only `@role:<id>` mention is an advisory consult and never mutates the workspace. The reviewer
never sees other room members' messages, so a third party cannot authorise an operator's action.

## 4. SOP engine semantics

- A run starts in `running`; every node carries its own state (`attempts`, `status`, `error`,
  artifacts snapshot).
- `dependsOn` is honoured; a `sub_sop` node drives a child run and the parent re-scans its order
  after each child step instead of treating the child as stuck.
- A node with an artifact contract that produces nothing fails with `ARTIFACT_MISSING`.
- A failed node walks its rollback edge; `max_rollbacks` caps the loop and resets the target node's
  attempts so a rework is a fresh attempt.
- `human_gate` decisions are `approved`, `rework` (with context) or `rejected`; a decision writes an
  inbox item, and approval resumes or finishes the run.
- Draft SOPs and unknown ids fail with `SOP_NOT_PUBLISHED` rather than `NOT_FOUND`; publishing
  snapshots a version.

### 4.1 Six engineering rules from LoopForge v3.11.0

1. **Chat first, then freeze into SOP**: `chat.promote` takes the roles consulted with `@role:` in a
   session (plus the active run's agent roles) and writes a draft SOP of single-purpose agent nodes
   followed by a `human_gate`; publish only after the flow has been proven in chat.
2. **Single responsibility**: builtin roles are `planner` (方案), `implementer` (实现), `tester` (补单测),
   `reviewer` (初审), `researcher` (调研), `architect` (守架构), `conflict-resolver` (解冲突); each has one
   `focus` and one artifact contract.
3. **Irreversible red lines on the literal first line**: `composeRolePrompt` / `buildAgentPrompt` put
   `REDLINE_FIRST_LINE` (不合入、不关单、不直推 main、不碰同事分支) as line 1 of every executor prompt;
   `assessRisk` flags `git push … main|master`, `gh/glab pr|mr merge`, `gh/glab issue close` as
   destructive (`ask` even in `full-auto`); `delivery.branch.merge` refuses `agent:`/`autonomous`
   actors merging into `main`/`master` with `TEAM_AGENT_PROTECTED_BRANCH`.
4. **Dedupe and queue watermark before acting**: every `schedule.tick` checks active runs for the same
   `scheduleId` or the same SOP + prompt (`duplicate_in_flight`) and the active-run / pending-gate
   ceiling (`maxInFlight`, per-job `maxQueued`, default 3). A skipped job records
   `lastSkippedAt`/`lastSkipReason`, appears in `tick.skipped`, and still advances `nextRunAt`.
5. **Objective truth belongs to scripts**: agent/script nodes accept `verify: ['npm test', {name,cmd}]`;
   the sandbox runs them with `sh -c`, pass/fail is exit code 0 only, each result is recorded in
   `node.verify` / `run.testEvidence` with `tokens: 0`, `totals.scriptCalls` increments, and a
   non-zero exit fails with `TEAM_AGENT_VERIFY_FAILED` (retry feeds the evidence back to the agent).
6. **Spend human attention on the decision only**: every human gate carries a `packet` — changed
   artifacts with source pointers, objective test/verify exit codes, review excerpt, requirement and
   branch — exposed on the gate, `gate.list`, `inbox`, and `gate.packet`.

## 5. RSI retrospective

After a run ends, a retrospective is built: `health` is 0–100 and reflects rollbacks, failed gates
and rework. When health is below 100 the engine emits structured prescriptions (for example
`add_rollback` for a node that failed without a rollback edge). `apply` writes the prescription back to
the role or SOP as a new version and is idempotent (`alreadyApplied` on a second call).

## 6. Schedules, delivery, trackers

- Cron expressions are evaluated in the process local timezone (Asia/Shanghai on the maintainer's
  machines): `0 2 * * *` evaluated at `2026-12-24T10:00Z` yields `2026-12-24T18:00:00.000Z`.
- Templates are versioned and parameterized; a parameter with a `default` is not `required`, and
  `render` rejects a missing required parameter.
- `parseRemote` accepts GitHub, GitLab, Gitee and 工蜂 (gongfeng) remotes and rejects unknown hosts.
- Tracker failures surface as `TEAM_AGENT_TRACKER_FAILED`; `delivery.pull.track` and
  `delivery.branch.merge` update the requirement state up to `delivered`.

## 7. Configuration

`cordis.patch.yml` ships the row disabled:

```yaml
- id: dsh-team-agent
  name: "@twinsearth/w2m-dsh-plugin/dsh-team-agent"
  disabled: true
  config:
    mode: novice
    state_dir: ''
    repo_path: ''
    default_branch: ''
    sandbox_mode: local
    image: 'node:22-bookworm'
    docker_socket: ''
    permission_mode: confirm
    actor: human
    max_rollbacks: 5
```

`normalizePluginConfig` rejects unknown enum values. In `novice` mode the defaults are
`sandbox_mode=local` and `permission_mode=confirm` (forced even if `full-auto` is supplied);
in `advanced` mode the defaults are `auto` / `confirm` and `auto-review`/`full-auto` are
honoured. Unknown mode values fall back to `novice`. The row carries no token, secret or password field.

## 8. LoopForge Local equivalent

`w2m-team-agent quickstart [--repo <dir>] [--state-dir <dir>] [--sop <id>] [--executor <id>]`
creates a novice chat session (defaulting to the `backend` SOP), detects installed executors
and prints the 3-step guide as JSON.
`w2m-team-agent local install --state-dir <dir> [--hosts ...]` writes the `/start-devflow`
delivery flow into the seven supported hosts (Claude Code, CodeBuddy, Codex, Cursor, Pi, DeepSeek
Harness, Hermes Agent) and records `.team-agent/team-agent.json` (including `"mode": "novice"`);
no server is required.
`w2m-team-agent status --state-dir <dir>` prints the state summary as JSON (including `mode`).

## 9. Verification boundary

- `npm run test:team-agent` — 78 tests across 4 files (core 29, engine 18, service 17, plugin 14),
  all passing on Windows with Node 22 (also verified on macOS in the first pass).
- What was **not** exercised: a real Docker daemon (the Docker transport is covered with an injected
  socket transport; `auto`/`docker` fallback logic is tested but no container was spawned), real
  coding-CLI binaries, real GitHub/GitLab/Gitee/工蜂 network calls, and the interactive web UI. Those
  boundaries are recorded in `docs/acceptance/3.11.2/`.

## 10. Upstream

Design concepts (Executor, Role, SOP, Sandbox, Human gate, RSI retrofit, LoopForge Local) follow
Tencent LoopForge. TeamAgent is an independent implementation inside W2M; see
`THIRD_PARTY_NOTICES.md` for the notice text.