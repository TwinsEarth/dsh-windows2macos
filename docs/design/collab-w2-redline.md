# W2 红线执行层接线 · 实现规格

> 基线：仓库 `E:\DB\W2M`，分支 `release/v3.9.2`，HEAD `a8f8138091034538ee4146e1078b2baed2caa220`（工作树含 3.9.3 未提交改动，只读）。
> 本文件只做只读分析 + 本规格；不实现代码、不改任何现存文件、不新建代码文件。
> 节号/节名/表头逐节对应 `docs/design/collab-spec-template.md`。

## 0. 全局写法约束

| 项 | 约束 |
| --- | --- |
| 粒度 | 每个门函数给出完整签名、参数类型、返回形状、全部 `code` 字面量、挂载层级 |
| 证据 | 每个结论带 `path:line`；行号为本次在工作树实际读到的结果 |
| 现状 | 引用 `release/v3.9.2` @ `a8f8138` 工作树现状；未核实处写 `未核实：<原因>` |
| 禁止 | 不改现存文件；本包唯一交付物是本 Markdown |
| 语言 | 中文技术写作，代码标识符保持原文 |

## 1. 目标与不变量

### 一句话目标

把 `src/util/redline-core.mjs` 已有的 R1–R4 判据（字段白名单 / `FORBIDDEN_DATA_KEYS` / 16 KiB / 数据面目标校验 / 审计哈希链）从"PRIVATE 设计模块、无生产调用方"（`src/util/redline-core.mjs:9`）接到 relay 三条真实写路径上：`POST /v1/task`、`POST /v1/result`、项目房间事件；并让审计哈希链落盘、可校验、保留 90 天。本包**复用** core 的判据，不重写判据本身。

### 不变量清单（绝不能破坏的既有行为）

| # | 不变量 | 守护位置 / 测试 |
| --- | --- | --- |
| I1 | blob 数据面路由一律 403 `DATA_PLANE_REFUSED`，不存任何数据面对象 | 实现 `src/relay/redline-guard.mjs:62-72`；调用 `src/relay/server.mjs:1101-1105`；测试 `test/relay-redline-guard.test.mjs:28-37`（DP-09/10/11）。**本包不得改坏该 403 形状** |
| I2 | `/v1/result` 落盘前投影剥离 `stdout_head/tail`、`stderr_head/tail`、`command_argv`、`pipeline_hash_material` 等内容字段；嵌套递归剥离；artifact ref 收敛为元数据 | 投影 `src/relay/p0-projection.mjs:75-103`、`:117-139`；调用点 `src/relay/state.mjs:1259`。门函数只是入场第一道闸，投影是第二道，**两者并存、不得用门函数替换投影** |
| I3 | `/healthz` 只出计数与存活标志，不出机器名、不出同步载荷 | 路由 `src/relay/server.mjs:1122-1124`；body 装配 `src/relay/server.mjs:2428-2457`。本包不向该 body 加入任何请求面字段 |
| I4 | 门函数对入参**不改写**：拒绝时不触碰 state、不发网络、不写 ledger；放行时返回的是干净副本 | 现有 `guardTaskBody`/`guardResultEnvelope` 语义 `src/relay/redline-guard.mjs:43-60`，新门函数沿用 |
| I5 | joint-dev 既有控制信封链路行为不变：`inspectControlMessage` 已在 `src/plugin/joint-dev/dispatch.mjs:370`、`src/plugin/joint-dev/relay-dispatch.mjs:165` 接线 | 本包不改这两处调用的判定结果 |
| I6 | 服务端持有秘密数量为 0：门函数不得接收、转存、回显任何密钥/口令/私钥字段；`token`/`secret`/`password` 属 `FORBIDDEN_DATA_KEYS` | 表 `src/util/redline-core.mjs:32-36` |

### 明确不做（本包边界外）

- 不做聊天落盘开关、共享记忆正文裁剪、`/v1/remote/frame` 默认关闭、`0.0.0.0` 监听收口（W3，`docs/COLLAB-DEV-PLAN.md:56-64`）。
- 不做合并队列去 patch 正文、不做 merge-worker 降级（W5，`docs/COLLAB-DEV-PLAN.md:77-86`）。
- 不做 Ed25519 签名认证与公钥登记（W1，`docs/COLLAB-DEV-PLAN.md:35-44`）；本包只在 W1 未落地时按 §7 降级运行。
- 不新建协作服务端入口 `bin/w2m-collab.mjs`、不写 `src/collab/**`（W4）；本包只定义被 W4 复用的共享判据与复用关系。
- 不做发布（tag / npm / Release）。

## 2. 现状证据

| # | 位置 | 现状 | 与目标的差距 |
| --- | --- | --- | --- |
| E1 | `src/util/redline-core.mjs:9` | 文件头自述 "PRIVATE 设计模块：目前无生产调用方；接入 tools.mjs 时再打开 orphan/reachability 门" | R2 `assertPlane` 等仍无运行时强制力；W2 的接线目标就是摘掉这句话的适用范围 |
| E2 | `src/util/redline-core.mjs:13` | `MAX_CONTROL_BYTES = 16*1024`（16384 字节） | 判据常量已存在；relay 侧在 `src/relay/redline-guard.mjs:7` 重复定义了同一常量，应改引用 core |
| E3 | `src/util/redline-core.mjs:22-29` | `BODY_ALLOWED_KEYS`：joint-dev plan/dispatch/merge/verify body 字段并集；`step_ids` 在 `:24` 与 `:27` 重复出现一次 | 该表是 **joint-dev 信封**白名单，不是 relay `/v1/task` body 白名单；relay 任务实际字段面见 E12，两者不能直接套用 |
| E4 | `src/util/redline-core.mjs:32-36` | `FORBIDDEN_DATA_KEYS` 共 22 个：`data, file, files, content, contents, patch, patch_text, diff, blob, blob_sha256, bytes, buffer, base64, tarball, artifact, artifacts, stdout, stderr, script, env, token, secret, password` | 表已齐；relay 守卫 `src/relay/redline-guard.mjs:30-41` 递归扫描复用该表；W5 队列去 patch 也以本表为判定依据（§7） |
| E5 | `src/util/redline-core.mjs:16` | `DATA_PLANES = ['p2p','ssh','git']`，relay 不在允许数据面 | 判据已存在；`assertPlane` 无生产调用方（E7） |
| E6 | `src/util/redline-core.mjs:80-118` | `inspectControlMessage(envelope)`：校验类型化信封（`v`/`type`/body 白名单/禁字段/大块 base64/hex/控制字符），返回 `{ok}` 或 `{ok:false,code,detail}` | 形状是 joint-dev 信封（强制 `v`、`type` ∈ `CONTROL_TYPES`），不能直接套到 relay 裸任务 body；relay 门函数需要自己的白名单，但复用禁字段/大块/字节判据 |
| E7 | `src/util/redline-core.mjs:124-148` | `assertPlane({plane,endpoint,relayBase})`：平面白名单 + endpoint URL 解析 + 与 relay host 比对 | 全 src 无生产调用方；仅 `src/plugin/joint-dev/redline.mjs:14` 再导出。relay 任务里的 `p2p`/传输目标字段当前不走该断言 |
| E8 | `src/util/redline-core.mjs:167-217` | `createAudit(options)`：内存审计，`append/records/verify/head`，哈希链在内存数组里 | 无文件落盘、无 90 天保留、无重启后读链；落盘版本目前只在 joint-dev 插件内 `src/plugin/joint-dev/audit-file.mjs:50-116` |
| E9 | `src/relay/redline-guard.mjs:43-51` | `guardTaskBody(body)`：非对象 400；序列化 UTF-8 字节 >16KiB 413；递归命中禁字段 422；放行 `{ok:true}` | **未做白名单**：未知顶层/嵌套键直接放行（对比 core `inspectControlMessage:107-110` 的 `FIELD_UNKNOWN`）；未复用 core 的大块 base64/hex/控制字符扫描（core `:39-42`、`:112-116`）；未校验数据面目标 |
| E10 | `src/relay/server.mjs:1218-1228` | `/v1/task`：`authorizeTaskDispatch`(`:1219`) → `enforceSignature`(`:1220`) → `takeJson`(`:1221`) → `guardTaskBody`(`:1223`) → `state.createTask`(`:1227`) | 门已挂在落盘/建任务之前，顺序正确；W2 在该门内补白名单/大块/平面校验，挂载层级不变 |
| E11 | `src/relay/server.mjs:1906-1920` | `/v1/result`：`takeJson`(`:1907`)；`guardResultEnvelope` 仅在 `W2M_DATA_PLANE_GUARD=enforce` **且** `allowDataPlaneGuardEnforce===true` 时才执行（`:1909-1916`），注释明示 "enforce is not allowed"；否则直接 `state.submitResult`(`:1917`) | 结果面入场守卫默认关闭；W2 去掉 window/enforce 旁路，门函数无条件挂在 `submitResult` 之前 |
| E12 | `src/relay/state/tasks.mjs:135-513` | relay 任务 body 实际消费字段（逐条来自 `input.*` 读取点）：`task_id, mode, command_argv, stages, cwd_rel, timeout_ms, index_total, reduce_argv, reducer_machine_id, halt, max_attempts, retry_on, task_tier, depends_on, plan_sha256, approval_sha256, step_id, command_hash, include_offline, target_machines, executor_machine_id, base_tree, maintenance, workspace, grant, operator_key, reduce_inputs, cwd_outside_project, write, write_scope, require_exclusive_write, base_commit, requirements, compare_policy, created_by, requester_machine_id, assignee, project_id, reduce_of, capture_stdout_ref, origin_machine_id, p2p` | relay 任务白名单必须以这组真实契约字段为准，不能拿 `BODY_ALLOWED_KEYS` 替代；其中 `workspace` ≤4KiB（`:397`）、`grant` ≤8KiB（`:411`）、`reduce_inputs` ≤16 条（`:450`）、`stages` ≤`MAX_PIPELINE_STAGES=16`（`src/relay/state/shared.mjs:236`）、`origin_machine_id` ≤128 字符（`shared.mjs:245`） |
| E13 | `src/relay/redline-guard.mjs:62-72` | `guardBlobRoute(method)` → 403 `DATA_PLANE_REFUSED` | 已合规（I1），本包不改 |
| E14 | `src/relay/p0-projection.mjs:75-103`、`:117-139`；`src/relay/state.mjs:1259` | 结果信封落盘前投影剥离；嵌套递归；ledger 行投影 `:144-169` | 已合规（I2），本包不改；入场门函数失败时仍走拒绝，不依赖投影兜底 |
| E15 | `src/relay/server.mjs:1122-1124`；`src/relay/server.mjs:2428-2457` | `/healthz` 返回 state/peers 计数、`ok`、`degraded`、版本、uptime 等 | 已合规（I3），本包不加入请求面/内容面字段 |
| E16 | `src/relay/project-room.mjs:199-202` | `appendEvent({projectId,type,actor,payload})`：`payload` 原样进事件；`emit` 在 `:49-55` | 事件 payload 无禁字段扫描、无 summary 长度上限；导入路径 `importEvent` `:214-235` 同样原样拷贝 |
| E17 | `src/relay/server.mjs:1329-1359` | 房间写路由 `/v1/projects/:id/(members/remove|members/role|settings|events)`：鉴权/角色（`:1336-1345`）→ `takeJson`(`:1346`)；`events` 分支把 `body.payload ?? {}` 直接交给 `appendEvent`(`:1352-1357`) | 事件分支未过门；需在 `takeJson` 之后、`appendEvent` 之前挂 `guardRoomEvent` |
| E18 | `src/plugin/joint-dev/audit-file.mjs:50-94`、`:97-116` | 文件版审计：JSONL + 锁 + fsync + 哈希链；`appendAudit` 尾行损坏拒写 `AUDIT_TAIL_CORRUPT`(`:64`)；`verifyAuditFile` 断链 `AUDIT_CHAIN_BROKEN`、篡改 `AUDIT_ENTRY_TAMPERED` | 该实现位于插件目录，relay 与 W4 协作面不能反向依赖 plugin；W2 需在 util 层落一份共享文件审计，字段与链结构对齐 core `:178-196` |
| E19 | `src/relay/server.mjs:274-286` | `parseJsonBody`：buffer 直接 `toString('utf8')` 后 `JSON.parse`；全路由无 `Content-Encoding` 解压/检查 | 压缩炸弹与非身份编码没有入口闸门；16KiB 计量必须在解压后对象上做，编码层需在路由前拒绝 |

### 本包新发现的越线点（基线审计未逐条点名）

| # | 位置 | 新发现 | 归属 |
| --- | --- | --- | --- |
| N1 | `src/relay/redline-guard.mjs:43-51` | `guardTaskBody` 没有白名单：未知键静默放行，与 core `FIELD_UNKNOWN` 语义不一致 | W2 本包 |
| N2 | `src/relay/redline-guard.mjs:30-41` | relay 守卫只扫禁字段，未复用 core 的 base64 大块 / hex 大块 / 控制字符扫描（`src/util/redline-core.mjs:39-42`、`:61-74`） | W2 本包 |
| N3 | `src/relay/server.mjs:1909-1916` | 结果面守卫被环境变量 + 内部开关双重旁路，注释明示 enforce 分支不改变行为 | W2 本包 |
| N4 | `src/relay/server.mjs:1351-1358` | 房间事件 payload 零闸门：禁字段、summary 长度、未知键均不检 | W2 本包 |
| N5 | `src/util/redline-core.mjs:124` | `assertPlane` 零生产调用方，数据面指向 relay 当前靠约定 | W2 本包（任务 `p2p`/传输目标字段接入） |
| N6 | `src/relay/state/tasks.mjs:436-447` | `operator_key` 携带 `public_key_pem`（公钥，非秘密）入任务并写入 `operatorKeys` 与 ledger；门函数白名单需显式放行公钥形状，同时确保私钥/PEM 私钥字段被禁字段表挡住 | W2 本包（白名单显式列名） |
| N7 | 结果信封残留自由文本通道：`warnings`、`refusal_reason`、`toolchain` 不在 `p0-projection.mjs:10` 的 `CONTENT_FIELDS` 剥离清单内（基线审计 §5.2 末行已提示） | 投影后仍可能随结果记录存在 | 跨 W2/W3：W2 入场门先扫禁字段，残留自由文本裁剪归 W3 |
| N8 | `src/relay/server.mjs:1639-1645` | decisions `title`/`text`、memory `text` 自由文本落 relay；不在 W2 三条门路径内 | W3/W5 边界，仅记录，不在本包处置 |

## 3. 符号与签名

### 分层原则（避免循环依赖）

- **`src/util/redline-core.mjs`（纯判据层）**：只导出常量与纯函数，返回 `{ok:true}` 或 `{ok:false,code,detail}`，**不含** HTTP 状态码、`protocol_version`、relay 路由约定。不 import 任何 `src/relay/*`、`src/plugin/*`。
- **`src/relay/redline-guard.mjs`（HTTP 适配层）**：import core 的常量与纯函数，把 `{ok:false,code,detail}` 翻译成 `{status, body:{protocol_version, ok:false, code, reason, detail, error}}`。三个门函数全部放这一层。
- **为什么不放 core**：core 若知道 413/422/415 等 HTTP 状态，util 就反向依赖 relay 协议约定；W4 协作面（`src/collab/**`）需要复用同一判据时会被迫 import relay 模块，形成 `util ↔ relay` 循环风险。core 保持无方向依赖，relay 与 collab 各自写薄适配层。
- **共用边界**：core 的常量与纯函数是 relay 与 collab 共用件；`guard*` HTTP 形状是 relay 专属，collab 不复用，由 W4 按自己的错误形状另写适配。

### 3.1 `RELAY_TASK_ALLOWED_KEYS`（新增，位于 `src/relay/redline-guard.mjs`）

签名：
```
export const RELAY_TASK_ALLOWED_KEYS: ReadonlyArray<string>
```

输入：无（常量）。

内容（逐条对应 `src/relay/state/tasks.mjs:135-513` 实际读取字段，类型与上限来自同文件校验点）：

| 字段 | 类型 | 上限 / 枚举 | 可含自由文本 | 依据 |
| --- | --- | --- | --- | --- |
| `task_id` | string | ≤64 字符；缺省由 `state.nextId()` 生成 | 否（id 形状） | `tasks.mjs:275-278` |
| `mode` | string | `replicate\|split\|broadcast\|pipeline\|compose\|mapreduce` | 否 | `tasks.mjs:159-166` |
| `command_argv` | string[] | 非空；元素非空字符串；整体计入 16KiB | 否（命令参数，控制面） | `tasks.mjs:226-229` |
| `stages` | array | ≤16 条（`MAX_PIPELINE_STAGES`）；每条 `{command_argv:string[], cwd_rel?, timeout_ms?, continue_on_failure?}` | 否 | `tasks.mjs:180-224`；`shared.mjs:236` |
| `cwd_rel` | string | 相对路径；经 `normalizeCwdRel` | 否 | `tasks.mjs:281` |
| `timeout_ms` | integer | 缺省 300000 | 否 | `tasks.mjs:301` |
| `index_total` | integer | ≥1 | 否 | `tasks.mjs:230-231` |
| `reduce_argv` | string[] | 非空；仅 mapreduce | 否 | `tasks.mjs:243-246` |
| `reducer_machine_id` | string | 非空；仅 mapreduce | 否 | `tasks.mjs:248-251` |
| `halt` | string | `never\|now` | 否 | `tasks.mjs:256-257` |
| `max_attempts` | integer | 1..5 | 否 | `tasks.mjs:262-265` |
| `retry_on` | string[] | 子集 `expired\|failed\|partial\|timeout` | 否 | `tasks.mjs:267-273` |
| `task_tier` | 见 `normalizeTaskTier` | 由 task-tier-contract 校验 | 否 | `tasks.mjs:142-149` |
| `depends_on` | string[] | task id 列表 | 否 | `tasks.mjs:152-157` |
| `plan_sha256` | string | 64 位小写 hex | 否 | `tasks.mjs:284-289` |
| `approval_sha256` | string | 64 位小写 hex | 否 | `tasks.mjs:284-289` |
| `step_id` | string | `^[a-z][a-z0-9_-]{0,31}$` | 否 | `tasks.mjs:290-292` |
| `command_hash` | string | 64 位 hex；须与派生哈希一致 | 否 | `tasks.mjs:297-300` |
| `include_offline` | boolean | — | 否 | `tasks.mjs:347` |
| `target_machines` | string[] | machine id 列表；去重 | 否 | `tasks.mjs:340-342` |
| `executor_machine_id` | string | 非空；broadcast 用 | 否 | `tasks.mjs:360-363` |
| `base_tree` | string \| null | — | 否 | `tasks.mjs:282` |
| `maintenance` | object | 形状/大小由下游维护请求校验；计入 16KiB | 否（不透明元数据） | `tasks.mjs:374` |
| `workspace` | object \| null | ≤4KiB；`kind:'worktree'`；`base_commit` 7..64 hex；`produce: patch\|commit\|none` | 否 | `tasks.mjs:394-406` |
| `grant` | object \| null | ≤8KiB；`grant_id` + 64-hex `argv_hash`；可带 `task_id`/`expires_at` | 否 | `tasks.mjs:408-435` |
| `operator_key` | object \| null | `{key_id:string, public_key_pem:string, created_at?}`；**只收公钥** | 否 | `tasks.mjs:436-447` |
| `reduce_inputs` | array | ≤16 条；每条 `{machine_id, sha256:64hex}` | 否 | `tasks.mjs:449-461` |
| `cwd_outside_project` | boolean | — | 否 | `tasks.mjs:471` |
| `write` | boolean | — | 否 | `tasks.mjs:476` |
| `write_scope` | string[] | 路径范围列表 | 否 | `tasks.mjs:477` |
| `require_exclusive_write` | boolean | — | 否 | `tasks.mjs:478` |
| `base_commit` | string \| null | hex commit | 否 | `tasks.mjs:479` |
| `requirements` | object | — | 否 | `tasks.mjs:481` |
| `compare_policy` | object | — | 否 | `tasks.mjs:482` |
| `created_by` | string | machine id | 否 | `tasks.mjs:485` |
| `requester_machine_id` | string | machine id | 否 | `tasks.mjs:491` |
| `assignee` | string \| null | 非空字符串 | 否 | `tasks.mjs:507` |
| `project_id` | string | — | 否 | `tasks.mjs:512` |
| `reduce_of` | string \| null | task id | 否 | `tasks.mjs:513` |
| `capture_stdout_ref` | boolean | — | 否 | `tasks.mjs:554` |
| `origin_machine_id` | string | ≤128 字符 | 否 | `tasks.mjs:86-96`；`shared.mjs:245` |
| `p2p` | object \| null | `{mode: auto\|direct\|relay, transport_policy?: auto\|p2p_only\|relay_only}`；平面断言走 3.5 | 否 | `tasks.mjs:100-114`；`shared.mjs:254` |

副作用：无。调用方：阶段 B 接线后由 `guardTaskBody` 读取。

### 3.2 `guardTaskBody(body)`（修改：`src/relay/redline-guard.mjs:43`）

签名：
```
guardTaskBody(body: unknown):
  | { ok: true }
  | { ok: false, status: number, body: {
      protocol_version: 1, ok: false, code: string, reason: string,
      detail: object, error: { code: string, message: string, detail: object }
    } }
```

输入：
- `body`：**已解析的 JSON 对象**（`takeJson()` 的返回，`src/relay/server.mjs:1221`），不是原始 buffer、不是 `Content-Length`。缺失/非对象/数组 → 400。
- 本函数不读 headers；`Content-Encoding` 由路由层在调门前拦截（见 3.7）。

输出 / 抛错：不抛错，全部走返回形状。`code` 全枚举：

| code | HTTP status | 触发条件 | detail |
| --- | --- | --- | --- |
| `BAD_REQUEST` | 400 | `body` 为 null、非对象、或数组 | `{}` |
| `CONTROL_TOO_LARGE` | 413 | 序列化后 UTF-8 字节数 > `MAX_CONTROL_BYTES`（16384） | `{bytes, limit_bytes}` |
| `DATA_PLANE_FORBIDDEN` | 422 | 递归命中 `FORBIDDEN_DATA_KEYS` 任一键（大小写不敏感，路径记录到 8 条） | `{fields, paths}` |
| `FIELD_UNKNOWN` | 422 | 顶层或嵌套键不在 `RELAY_TASK_ALLOWED_KEYS`（嵌套白名单：`stages[]`、`p2p`、`workspace`、`grant`、`requirements`、`compare_policy`、`write_scope` 按其内部形状） | `{unknown, allowed}` |
| `CONTROL_CONTENT_SUSPECT` | 422 | 字符串命中 base64 大块 / 512+ hex 串 / 控制字符（复用 core `:39-42`、`:61-74`） | `{paths}` |
| `PLANE_FORBIDDEN` | 422 | `p2p.mode`/传输平面不在 `DATA_PLANES` | `{allowed, got}` |
| `PLANE_ENDPOINT_INVALID` | 422 | 数据面 endpoint 非字符串、空串、或不是合法 URL | `{endpoint?}` |
| `PLANE_POINTS_AT_RELAY` | 422 | endpoint 指向任一已配置 relay 地址 | `{endpoint, relay}` |

副作用：无（不写 state、不发网络、不改入参）。

调用方：`src/relay/server.mjs:1223`（挂载层级见 §8）；`src/relay/guarded-dispatch.mjs:33` 复用同一函数。

计量口径（确定性结论）：
- 字节数 = `Buffer.byteLength(JSON.stringify(body), 'utf8')`（沿用 `src/relay/redline-guard.mjs:45` 与 core `utf8Bytes` `src/util/redline-core.mjs:44-46`）。
- **不**用 `Content-Length` 请求头，**不**用原始 buffer 长度；多字节字符按 UTF-8 编码后的字节数计，不按 JS `string.length` 码点数。
- 超限行为唯一：**拒绝**（413），不拆包、不截断、不落盘。
- 压缩传输：relay 入口不接受 `Content-Encoding: gzip` 等非身份编码；路由层在解析前见到该头即 3.7 的 `UNSUPPORTED_CONTENT_ENCODING`（415）。不存在"先解压再计量"的路径，因为服务端不实现解压。

### 3.3 `guardResult(envelope)`（新增规范名；`guardResultEnvelope` 保留为别名：`src/relay/redline-guard.mjs:53`）

签名：
```
guardResult(envelope: unknown):
  | { ok: true }
  | { ok: false, status: number, body: <同 3.2 拒绝形状> }
```

输入：已解析的结果信封对象（`src/relay/server.mjs:1907` 的 `takeJson()` 返回）。

输出 / 抛错：不抛错。`code` 全枚举：

| code | HTTP status | 触发条件 | detail |
| --- | --- | --- | --- |
| `BAD_REQUEST` | 400 | 非对象 / 数组 / null | `{}` |
| `CONTROL_TOO_LARGE` | 413 | 序列化 UTF-8 字节 > 16384 | `{bytes, limit_bytes}` |
| `DATA_PLANE_FORBIDDEN` | 422 | 显式结果输出字段出现：`stdout_head, stdout_tail, stderr_head, stderr_tail, command_argv, blob_sha256, output_mode`（沿用 `src/relay/redline-guard.mjs:55`），或递归命中 `FORBIDDEN_DATA_KEYS` | `{fields, paths}` |
| `FIELD_UNKNOWN` | 422 | 结果元数据白名单外的顶层键 | `{unknown, allowed}` |
| `CONTROL_CONTENT_SUSPECT` | 422 | base64/hex 大块/控制字符 | `{paths}` |

结果元数据白名单（入场门只放行以下顶层键；其余走投影层 I2 二次剥离）：`task_id, machine_id, verdict, status, attempt, dedupe_key, instance_key, envelope_sha256, command_argv_sha256, plan_sha256, step_id, base_commit, head_commit, target_sha256, changed_files`（投影后形态）, `workspace`, `p2p`, `transport`, `stdout_ref`, `stderr_ref`, `warnings`（N7 标记：本包先不裁剪，记录在案）。

副作用：无。

调用方：`src/relay/server.mjs:1912`（去掉 `:1909-1916` 的 window/enforce 旁路后无条件执行）；`src/relay/guarded-dispatch.mjs:37`。

兼容：`guardResultEnvelope` 保留为 `guardResult` 的同名别名，旧 import 不断裂；别名不再新增分支。

### 3.4 `guardRoomEvent(event)`（新增：`src/relay/redline-guard.mjs`）

签名：
```
guardRoomEvent(event: unknown):
  | { ok: true, value: { type: string, actor: object|null, payload: object,
        summary: string, audit?: { reason_code: 'SUMMARY_TRUNCATED',
        original_bytes: number, truncated_bytes: number } } }
  | { ok: false, status: number, body: <同 3.2 拒绝形状> }
```

输入：已解析对象，形状 `{ type: string, actor?: {kind,id}, payload?: object, summary?: string }`，来自 `/v1/projects/:id/events` 的 `body`（`src/relay/server.mjs:1352-1357`）。

输出 / 抛错：不抛错。`code` 全枚举：

| code | HTTP status | 触发条件 | detail |
| --- | --- | --- | --- |
| `BAD_REQUEST` | 400 | 非对象；或 `type` 缺失/空串 | `{}` |
| `DATA_PLANE_FORBIDDEN` | 422 | `payload`/`summary` 递归命中 `FORBIDDEN_DATA_KEYS` | `{fields, paths}` |
| `FIELD_UNKNOWN` | 422 | 事件允许键之外的顶层键（允许键：`type, actor, payload, summary, digest`） | `{unknown, allowed}` |
| `CONTROL_TOO_LARGE` | 413 | 整事件序列化 UTF-8 字节 > 16384 | `{bytes, limit_bytes}` |

`summary` 处理（行为唯一，不做第二种）：
- 上限 **256 字节 UTF-8**。计量同 3.2：`Buffer.byteLength(summary,'utf8')`。
- 超限时**截断**到 256 字节：先按 UTF-8 编码取 ≤256 字节前缀，若末尾是不完整多字节序列则丢弃该残片，再解码回字符串。**不拒绝该事件**。
- 截断后在返回 `audit` 字段记 `reason_code:'SUMMARY_TRUNCATED'`、`original_bytes`、`truncated_bytes`；该审计记录随 §3.6 审计链落盘。
- `summary` 之外的自由文本通道不在本门放行；`payload` 内禁字段一律 422，不截断。

禁字段清单（房间事件递归扫描，复用 `FORBIDDEN_DATA_KEYS` 全表，`src/util/redline-core.mjs:32-36`）：`data, file, files, content, contents, patch, patch_text, diff, blob, blob_sha256, bytes, buffer, base64, tarball, artifact, artifacts, stdout, stderr, script, env, token, secret, password`。

副作用：返回的 `value` 是干净副本；不直接写房间、不写审计文件（审计落盘由调用方在事件接受后调 3.6）。

调用方：`src/relay/server.mjs:1351-1358` 的 `events` 分支，挂在 `takeJson`(`:1346`) 之后、`appendEvent`(`:1352`) 之前。

### 3.5 `assertPlane` 接线（修改调用方，不改函数：`src/util/redline-core.mjs:124-148`）

签名（既有，不改动）：
```
assertPlane({ plane: string, endpoint: string, relayBase?: string }):
  | { ok: true }
  | { ok: false, code: 'PLANE_FORBIDDEN'|'PLANE_ENDPOINT_INVALID'|'PLANE_POINTS_AT_RELAY', detail: object }
```

数据面目标校验判据（确定性结论）：
- 平面白名单：仅 `p2p | ssh | git`（`DATA_PLANES`，`src/util/redline-core.mjs:16`）；其余一律 `PLANE_FORBIDDEN`。
- 地址判定：**host 精确比对**（`URL.host`，含端口；小写化后比较），不用黑名单、不按端口段放行。relay 地址集合由配置注入：`relayBase` 可传多个（既有签名只收一个字符串，W2 接线时按调用方循环比对三台 relay；core 函数签名不变）。
- endpoint 必须是可 `new URL()` 解析的非空字符串；解析失败 `PLANE_ENDPOINT_INVALID`。
- 目标 host 与任一 relay host 相等 → `PLANE_POINTS_AT_RELAY`。
- 判定在门函数内对任务的 `p2p`/传输目标字段执行；不做 DNS 反查、不做端口连通探测。

副作用：无。调用方：`guardTaskBody` 内对 `p2p` 字段调用（3.2 的 `PLANE_*` code 由它映射为 422）。

### 3.6 文件版审计链（新增模块：`src/util/redline-audit-file.mjs`）

> 拆分理由：既有文件版实现在插件内 `src/plugin/joint-dev/audit-file.mjs:50-116`，relay 与 W4 不能反向依赖 plugin；本模块在 util 层提供共享落盘件，字段与链结构对齐 core `createAudit`（`src/util/redline-core.mjs:178-196`）。

#### 3.6.1 `appendAuditRecord(file: string, event: object, options?: {now?: ()=>number, prev?: string, seq?: number})`

返回：
```
| { ok: true, record: AuditRecord }
| { ok: false, code: 'AUDIT_EVENT_INVALID' | 'AUDIT_CONTENT_FORBIDDEN'
                 | 'AUDIT_TAIL_CORRUPT' | 'AUDIT_BUSY', detail?: object }
```

- 事件对象非对象/数组 → `AUDIT_EVENT_INVALID`。
- 递归命中审计禁字段集合 `content, data, file, files, patch, stdout, stderr, diff, blob, bytes, text, base64`（对齐 `src/plugin/joint-dev/audit-file.mjs:8`）→ `AUDIT_CONTENT_FORBIDDEN`。
- 写盘：取尾行 `record_sha256` 作为 `prev_sha256`；尾行 JSON 损坏 → `AUDIT_TAIL_CORRUPT`（拒写，不重置链，沿用 `audit-file.mjs:62-64`）；文件锁竞争 50 次 → `AUDIT_BUSY`。
- 写后 `fsync`（沿用 `audit-file.mjs:85-91`）。

#### 3.6.2 `verifyAuditChain(file: string)`

返回：
```
| { ok: true, count: number, head: string|null }
| { ok: false, code: 'AUDIT_CHAIN_BROKEN' | 'AUDIT_ENTRY_TAMPERED' | 'AUDIT_JSON_BROKEN',
    detail: { seq: number, line?: number } }
```

断链定位算法：逐行解析；第 1 条 `prev_sha256` 必须为 `null`；之后每条 `prev_sha256` 必须等于上一条 `record_sha256`，不等 → `AUDIT_CHAIN_BROKEN`，`detail.seq` 为断点序号；重算 `sha256(stableJson(body))` 与存储 `record_sha256` 不符 → `AUDIT_ENTRY_TAMPERED`；JSON 解析失败 → `AUDIT_JSON_BROKEN` 带行号。第一条被检出的问题即返回，不继续扫。

#### 3.6.3 `purgeExpiredAudit(file: string, options?: {retentionDays?: number, now?: ()=>number})`

- 保留期 **90 天**（架构要求，`docs/FLEET-SERVER-PLAN.md:205`）；按记录 `at` 时间戳判定。
- 过期记录不逐条原地删除（会断链且重写全文）：按代轮转，保留最近 90 天；被裁掉的旧代整体归档后删除。新首条记录 `prev_sha256=null` 并写 `chain_epoch` 字段标记链边界。
- 返回 `{ ok: true, retained: number, purged: number, epoch: string }`。

### 3.7 路由前编码闸门（新增小函数：`src/relay/redline-guard.mjs`）

#### `guardContentEncoding(headers: object)`

返回 `{ ok: true }` 或 `{ ok: false, status: 415, body: {…code:'UNSUPPORTED_CONTENT_ENCODING'…} }`。
- 判定：`headers['content-encoding']` 缺省或为 `identity` 放行；其余取值（`gzip`/`deflate`/`br` 等）一律 415。
- 挂载：路由分发前、`readRawBody` 之前（`src/relay/server.mjs:1115` 之前）。

## 4. 数据结构与持久化

| 项 | 内容 |
| --- | --- |
| 新增磁盘文件 | `<stateDir>/audit.jsonl`（relay 与协作面各自状态目录下），JSONL，每条一行；由 `appendAuditRecord` 在写操作接受/拒绝后追加；启动时与每日定时跑 `purgeExpiredAudit` |
| 字段级定义 | 见下表 |
| 迁移 | 老数据：既有 joint-dev `audit.jsonl`（插件目录）格式与本结构同构（`audit-file.mjs:69-84`），读兼容；relay 此前无审计落盘件，首跑即空链，`prev_sha256=null` |
| 回滚 | 撤销本包后：`audit.jsonl` 为纯追加只读件，老版本不读它也不受影响；门函数回退后恢复既有 window 行为；无 schema 迁移需回滚 |

`AuditRecord` 字段全集（在 core `:178-192` 基础上补 actor 与路由元数据）：

| 字段 | 类型 | 必填 | 上限（字节） | 可含用户正文 |
| --- | --- | --- | --- | --- |
| `v` | integer | 是 | 固定 `1` | 否 |
| `seq` | integer | 是 | 递增 | 否 |
| `at` | string ISO8601 | 是 | — | 否 |
| `event` | string | 是 | ≤64 字符 | 否（事件名，如 `task.accepted`/`task.refused`/`room.event.truncated`） |
| `actor_kind` | string \| null | 是 | ≤16 | 否 |
| `actor_id` | string \| null | 是 | ≤128 | 否 |
| `actor_status` | string | 是 | `bound\|anonymous` | 否（W1 未落地时 `anonymous`，见 §7） |
| `plan_sha256` | string \| null | 是 | 64 hex | 否 |
| `step_id` | string \| null | 是 | ≤32 | 否 |
| `task_id` | string \| null | 是 | ≤64 | 否 |
| `machine_id` | string \| null | 是 | ≤128 | 否 |
| `outcome` | string \| null | 是 | `accepted\|refused\|truncated\|null` | 否 |
| `reason_code` | string \| null | 是 | ≤64 | 否（拒绝/截断的 code 字面量） |
| `control_bytes` | integer \| null | 是 | — | 否 |
| `control_sha256` | string \| null | 是 | 64 hex | 否（受控对象哈希，非正文） |
| `prev_sha256` | string \| null | 是 | 64 hex | 否 |
| `record_sha256` | string | 是 | 64 hex | 否（本记录哈希，链锚点） |
| `chain_epoch` | string \| null | 否 | 64 hex | 否（90 天轮转后的链边界标记） |

磁盘上允许出现的明文：仅上表元数据；`control_sha256`/`plan_sha256` 等为摘要，不是正文。`audit.jsonl` 内不得出现 `content/data/file/files/patch/stdout/stderr/diff/blob/bytes/text/base64` 键（3.6.1 递归拦截）。

房间事件落盘形状（`project-room` 既有事件结构 `src/relay/project-room.mjs:51` 之上）：`{ seq, project_id, type, actor, at, payload, summary, summary_digest }`；`summary` ≤256 字节（截断后），`summary_digest` = sha256(截断后 summary)；不存原始超长正文。

## 5. 负向断言（缺一条不算完成）

> 命令在仓库根 `E:\DB\W2M` 下执行；`node` 用环境给定运行时 `D:\DSH\resources\runtime\primary-runtime\dependencies\node\bin\node.exe`。

| # | 断言 | 检查方式（可直接粘贴运行） | 通过判据 |
| --- | --- | --- | --- |
| A1 | 往 `/v1/task` 塞 `stdout` → 422 且具名 code | `node -e "import('./src/relay/redline-guard.mjs').then(m=>{const r=m.guardTaskBody({mode:'replicate',command_argv:['node','x'],stdout:'SECRET'});console.log(r.status,r.body.code)})"` | 输出 `422 DATA_PLANE_FORBIDDEN` |
| A2 | 往 `/v1/task` 塞 `blob` → 422 | `node -e "import('./src/relay/redline-guard.mjs').then(m=>{const r=m.guardTaskBody({mode:'replicate',blob:'a'.repeat(100)});console.log(r.status,r.body.code)})"` | `422 DATA_PLANE_FORBIDDEN` |
| A3 | 往 `/v1/task` 塞 `patch` → 422 | `node -e "import('./src/relay/redline-guard.mjs').then(m=>{const r=m.guardTaskBody({mode:'replicate',patch:'diff --git a b'});console.log(r.status,r.body.code)})"` | `422 DATA_PLANE_FORBIDDEN` |
| A4 | 嵌套越线字段（`payload.stdout`）→ 422 | `node -e "import('./src/relay/redline-guard.mjs').then(m=>{const r=m.guardTaskBody({mode:'replicate',payload:{stdout:'x'}});console.log(r.status,r.body.code,JSON.stringify(r.body.detail.paths))})"` | `422 DATA_PLANE_FORBIDDEN`，paths 含 `payload.stdout` |
| A5 | 房间事件 summary >256 B 被截断并留审计标记 | `node -e "import('./src/relay/redline-guard.mjs').then(m=>{const s='汉'.repeat(120);const r=m.guardRoomEvent({type:'note',payload:{},summary:s});console.log(r.ok,Buffer.byteLength(r.value.summary,'utf8'),r.value.audit&&r.value.audit.reason_code)})"` | `true`，截断后字节 ≤256，`reason_code=SUMMARY_TRUNCATED` |
| A6 | 房间事件携带禁字段 → 422，不截断放行 | `node -e "import('./src/relay/redline-guard.mjs').then(m=>{const r=m.guardRoomEvent({type:'note',payload:{patch:'diff --git'}});console.log(r.status,r.body.code)})"` | `422 DATA_PLANE_FORBIDDEN` |
| A7 | 审计哈希链断链能被检出（定位 seq） | `node -e "import('./src/util/redline-core.mjs').then(async m=>{const a=m.createAudit();a.append({event:'e1',machine_id:'m1'});a.append({event:'e2',machine_id:'m2'});const rec=a.records();rec[1].prev_sha256='deadbeef';const {verify}=m.createAudit();const v=verify();console.log('in-memory tamper check skipped');const fs=await import('node:fs/promises');const os=await import('node:os');const path=await import('node:path');const f=path.join(os.tmpdir(),'audit-chain-test.jsonl');const{appendAuditRecord,verifyAuditChain}=await import('./src/util/redline-audit-file.mjs');appendAuditRecord(f,{event:'e1',machine_id:'m1'});appendAuditRecord(f,{event:'e2',machine_id:'m2'});let lines=(await fs.readFile(f,'utf8')).trim().split('\n');const j=JSON.parse(lines[1]);j.prev_sha256='deadbeef';lines[1]=JSON.stringify(j);await fs.writeFile(f,lines.join('\n')+'\n');const r=verifyAuditChain(f);console.log(r.code,r.detail.seq);await fs.unlink(f)})"` | 输出 `AUDIT_CHAIN_BROKEN 2`（`redline-audit-file.mjs` 落地后可跑；未落地前以 core `createAudit().verify()` 同构断言替代） |
| A8 | 审计记录被篡改（内容改动、哈希不符）→ `AUDIT_ENTRY_TAMPERED` | 同 A7 骨架，改 `lines[1]` 的 `machine_id` 后重算前不改 `record_sha256` | `AUDIT_ENTRY_TAMPERED`，`detail.seq=2` |
| A9 | `redline-core.mjs` 不再处于"无生产调用方"：被 relay 与插件路径 import | `rg -n "redline-core.mjs" src --glob "*.mjs"` | 命中至少：`src/relay/redline-guard.mjs`、`src/relay/guarded-dispatch.mjs`（经 guard 间接）、`src/plugin/joint-dev/redline.mjs`、`src/agent/webrtc/pair-rendezvous.mjs`；`assertPlane` 至少被 `src/relay/redline-guard.mjs` 引用 |
| A10 | 磁盘审计/状态件中搜不到越线正文键 | `rg -n "\"(stdout|stderr|patch|diff|blob|content|base64)\"" <stateDir>/audit.jsonl` | 无命中（审计禁字段集拦截） |
| A11 | 数据面目标指向 relay → `PLANE_POINTS_AT_RELAY` | `node -e "import('./src/util/redline-core.mjs').then(m=>{const r=m.assertPlane({plane:'ssh',endpoint:'https://202.182.123.154:8787/x',relayBase:'https://202.182.123.154:8787'});console.log(r.code)})"` | `PLANE_POINTS_AT_RELAY` |
| A12 | 非 p2p/ssh/git 平面 → `PLANE_FORBIDDEN` | `node -e "import('./src/util/redline-core.mjs').then(m=>{console.log(m.assertPlane({plane:'webrtc',endpoint:'https://1.2.3.4/x'}).code)})"` | `PLANE_FORBIDDEN` |
| A13 | 本包不适用：监听地址收口 | 本包不绑定监听端口；地址相关归 W3 / W6 | — |

## 6. 测试用例表

> 每行可写成一个 `node --test` 用例；断言直接取 §3 的 code 字面量与状态码。

| # | 用例名 | 前置状态 | 动作 | 期望（精确到 code / 状态码 / 文件是否存在） | 守护的断言# |
| --- | --- | --- | --- | --- | --- |
| T1 | 干净任务放行 | 空 state | `guardTaskBody({mode:'replicate',command_argv:['node','x.mjs'],machine_id:'m1',write:false})` | `{ok:true}` | A1-A4 反向 |
| T2 | 任务携带 `stdout` 拒绝 | — | body 加 `stdout:'log'` | 422 `DATA_PLANE_FORBIDDEN`，`detail.fields` 含 `stdout` | A1 |
| T3 | 任务携带 `blob` 拒绝 | — | body 加 `blob:'x'` | 422 `DATA_PLANE_FORBIDDEN` | A2 |
| T4 | 任务携带 `patch` 拒绝 | — | body 加 `patch:'diff --git'` | 422 `DATA_PLANE_FORBIDDEN` | A3 |
| T5 | 嵌套禁字段拒绝 | — | `payload:{stderr:'x'}` | 422 `DATA_PLANE_FORBIDDEN`，paths 记录嵌套路径 | A4 |
| T6 | 超 16KiB 拒绝 | — | `note` 类自由串拼到 >16384 UTF-8 字节 | 413 `CONTROL_TOO_LARGE`，`detail.bytes>16384`；不落 ledger | A10 |
| T7 | 压缩炸弹（`Content-Encoding: gzip`）拒绝 | 构造带该头的请求 | 路由前 `guardContentEncoding(headers)` | 415 `UNSUPPORTED_CONTENT_ENCODING`；body 未被读取 | N2/A5 编码层 |
| T8 | 未知顶层键拒绝 | — | body 加 `bogus_field:1` | 422 `FIELD_UNKNOWN` | N1 |
| T9 | 结果信封带 `command_argv` 拒绝 | — | `guardResult({task_id:'t1',command_argv:['node','--token=x']})` | 422 `DATA_PLANE_FORBIDDEN` | N3 |
| T10 | 结果面默认 enforce：旧 window 旁路移除 | 起 relay，不设 `W2M_DATA_PLANE_GUARD` | POST `/v1/result` 带 `stdout_head` | 422，不进入 `submitResult`；ledger 无该信封 | N3/I2 |
| T11 | 房间事件 summary 超长截断 | — | `guardRoomEvent({type:'note',summary:<120 个汉字>})` | `ok:true`，summary ≤256 UTF-8 字节，`audit.reason_code=SUMMARY_TRUNCATED` | A5 |
| T12 | 房间事件禁字段拒绝 | — | `payload:{patch:'...'}` | 422 `DATA_PLANE_FORBIDDEN`；事件未入房间 | A6 |
| T13 | 并发唯一性：同一 task 两路同时提交 | 两并发请求带同一 `task_id`，body 均过门 | 双路 `createTask` | 恰好一路 200；另一路 `TASK_EXISTS`（既有 `tasks.mjs:277`）；ledger 仅一条任务记录 | §8 顺序风险 |
| T14 | 重启后审计链仍可校验 | 追加 3 条审计后退出进程 | 重新加载 `audit.jsonl` 跑 `verifyAuditChain` | `{ok:true,count:3,head:<末条哈希>}`；断链标记不出现 | A7 |
| T15 | 重启后房间事件序列不丢 | 事件写入后重启 restore | 读 `events` | 事件 seq 连续；截断 summary 保持 ≤256 字节 | T11 持久化 |
| T16 | 平面非法值拒绝 | — | `p2p:{mode:'webrtc'}` | 422 `PLANE_FORBIDDEN` | A12 |
| T17 | 平面目标指向 relay 拒绝 | — | `endpoint` 取 relay host | 422 `PLANE_POINTS_AT_RELAY` | A11 |
| T18 | 审计禁字段拒绝落盘 | — | `appendAuditRecord(f,{event:'x',stdout:'secret'})` | `{ok:false,code:'AUDIT_CONTENT_FORBIDDEN'}`；文件未追加该行 | A10 |
| T19 | 90 天轮转 | 构造 91 天前记录 + 今天记录 | `purgeExpiredAudit` | 旧代被裁， retained=1；新首条 `prev_sha256=null` 且带 `chain_epoch`；链可校验 | §4 保留策略 |
| T20 | 既有合规件不回归：blob 403 | — | `guardBlobRoute('PUT')` | 403 `DATA_PLANE_REFUSED` | I1 |
| T21 | 既有合规件不回归：结果投影仍剥离 | 过门后的信封仍带输出字段（兼容路径） | `projectResultEnvelope` | 输出字段在投影后删除，`dropped` 列出 | I2 |
| T22 | `/healthz` 不泄露请求面字段 | — | GET `/healthz` | body 仅计数/存活/版本类；无 task body、无事件 payload | I3 |

## 7. 与其它包的接口

| 对端包 | 我依赖它什么 | 它依赖我什么 | 谁先落地 | 未落地时的降级行为 |
| --- | --- | --- | --- | --- |
| W1 服务端身份链 | 门函数需要可判定的 `actor`（`machine_id` / operator）写进审计 `actor_*` | W1 的签名中间件在门函数之前给出 principal | W1 可先于或并行 W2 | **可执行降级**：拿不到签名身份时，`actor={kind:'anonymous',id:'anonymous'}`，审计记 `actor_status:'anonymous'`；门函数的字段/字节/平面/禁字段判定**不依赖** actor，照常运行。拒绝原因码不受影响 |
| W4 协作服务端 | 复用 core 常量与纯函数（`FORBIDDEN_DATA_KEYS`、`BODY_ALLOWED_KEYS`、`MAX_CONTROL_BYTES`、`inspectControlMessage`、`assertPlane`、`createAudit`/文件审计） | W4 的锁/房间/引用/评审/队列写路径调同一套判据；HTTP 错误形状由 W4 自写适配，不 import `src/relay/redline-guard.mjs` | W2 先落 core 接线与共享文件审计，W4 后接 | W4 未落地时，relay 三条路径独立合规；core 不感知 W4 |
| W5 合并执行分离 | W5 队列不留 patch 正文，判定依据复用本包 `FORBIDDEN_DATA_KEYS`（`src/util/redline-core.mjs:32-36`）与队列项白名单 | W5 的 `enqueue` 以 `patch_sha256 + changed_files` 入队，禁字段表不得另造副本 | W2 先定表，W5 引用 | W5 未落地时，本包不读队列结构；`patch`/`diff`/`blob` 等键在本包门路径内已被拒 |
| W3 数据面收口 | 本包不依赖 W3；N7 残留自由文本通道（`warnings`/`refusal_reason`/`toolchain`）与聊天/记忆/远控帧归 W3 | W3 复用本包禁字段表与 16KiB 口径 | 并行 | W3 未落地时，本包入场门照常拒绝已知越线键；N7 字段保留在案不裁剪 |
| 3.9.3 在途改动 | 无代码依赖；只读其工作树 | 本包不占用其改动文件（见 §9） | 3.9.3 先提交，本包接缝改造后行 | 阶段 B 只写新文件；阶段 C 等占用文件干净后再做最小增量 diff |

## 8. 风险与停止条件

| 风险 | 触发信号（可观测） | 处置 |
| --- | --- | --- |
| 门挂太晚，越线 body 先落盘 | 测试 T10：带 `stdout_head` 的 result 进入 ledger；`ledger.jsonl` 出现禁字段键 | 三条路径门函数必须在 state 写方法之前调用：`/v1/task` 在 `createTask`(`src/relay/server.mjs:1227`) 前；`/v1/result` 在 `submitResult`(`:1917`) 前；房间事件在 `appendEvent`(`:1352`) 前。投影层（I2）是第二道，不能代替入场门 |
| 与 3.9.3 改动集碰撞 | `git status --short` 中 `src/relay/server.mjs`、`src/relay/state.mjs`、`src/relay/report.mjs` 仍为 `M`；本包接缝 diff 无法干净落到工作树 | 阶段 B 只新增文件（§9）；阶段 C 等上述文件全部 clean 且存在 3.9.3 提交后，逐包做最小增量 diff，一包一提交；碰撞时停止，不 `reset --hard`/`stash`/`checkout --` 覆盖对方改动 |
| 结果面门误杀兼容旧信封 | T1/T21 之外：干净元数据信封被 422；既有 `test/relay-redline-guard.test.mjs:43-48` 失败 | 白名单与显式禁字段清单对齐既有投影 `p0-projection.mjs:10`；放行形状回归旧测试；有分歧先保 I2 投影不变 |
| 审计轮转断链 | `verifyAuditChain` 报 `AUDIT_CHAIN_BROKEN`，断点恰在轮转首条 | 轮转首条必须 `prev_sha256=null` + `chain_epoch` 标记；校验器把带新 epoch 的首条视为合法链起点 |
| 压缩炸弹经编码绕过计量 | 请求带 `Content-Encoding` 且 body 解码后超限 | 入口 415 拒绝非身份编码（3.7）；服务端不实现解压，计量对象恒为解压后 JSON |
| core 被 relay 协议约定污染形成循环依赖 | `src/util/redline-core.mjs` 出现 `import '../relay/...'` | 评审卡死：core 只 import `node:crypto`；HTTP 形状全部留在 guard 适配层 |
| 卡住超 20 分钟 / 失败 5 次 | 单次改造或测试反复失败 | 暂停并汇报，交用户决断，不反复重试 |

## 9. 工作量与拆分建议

### 人日估算（拆分到 0.5）

| 阶段 | 内容 | 人日 |
| --- | --- | --- |
| B1 | core 小补：relay 守卫改引用 core 常量；复用大块/控制字符扫描；补 relay 任务白名单常量 | 0.5 |
| B2 | `guardTaskBody` 补强白名单/大块/平面校验；`guardResult` 规范命名 + 去旁路；`guardRoomEvent` 新增；编码闸门 | 1 |
| B3 | `src/util/redline-audit-file.mjs`：append/verify/purge 三函数 + 90 天轮转 | 1 |
| C1 | `server.mjs` 三条路径挂载（占用文件，等 3.9.3 干净后最小 diff） | 0.5 |
| 合计 | — | **3**（与 `docs/COLLAB-DEV-PLAN.md:54` 的 2 人日相比，含文件审计落盘 1 人日；若审计件复用 joint-dev 既有实现可压回 2） |

### 建议提交切分（按依赖排序）

1. `feat(redline): reuse core constants and content-block scan in relay guard`（B1）
2. `feat(redline): task/result/room-event gates with named refusal codes`（B2）
3. `feat(redline): shared file-backed audit chain with 90-day retention`（B3）
4. `feat(relay): wire redline gates ahead of task/result/room persistence`（C1，接缝改造）
5. `test(redline): W2 gate unit cases and audit chain tamper cases`（随 2/3 附带）

### 新增文件（阶段 B 可立即做，不碰冲突面）

| 文件 | 说明 |
| --- | --- |
| `src/util/redline-audit-file.mjs` | 共享文件审计链：`appendAuditRecord` / `verifyAuditChain` / `purgeExpiredAudit`（§3.6） |
| `test/relay-w2-redline.test.mjs` | §6 全部用例（T1–T22） |
| `docs/design/collab-w2-redline.md` | 本规格（唯一本次交付物） |

### 改动被占用 / 需等门禁的文件

`git status --short` 本次实测（84 项改动，含未跟踪件）；与本包相关的已跟踪修改：

| 文件 | git 状态 | 结论 |
| --- | --- | --- |
| `src/relay/server.mjs` | **M（3.9.3 在途占用）** | C1 接缝唯一必须改的路由文件；阶段 B 不动，等其 clean 后做最小增量 diff（挂三门 + 编码闸门） |
| `src/relay/state.mjs` | **M（占用）** | 本包原则上不改；投影调用点 `:1259` 保持不动（I2） |
| `src/relay/report.mjs` | **M（占用）** | 本包不改 |
| `src/util/redline-core.mjs` | 未修改（clean） | 可在 B1 做非破坏性增补（导出面/常量引用），不重写既有判据 |
| `src/relay/redline-guard.mjs` | 未修改（clean） | B2 门函数落点 |
| `src/relay/project-room.mjs` | 未修改（clean） | 房间事件形状增强的落点；若 C1 期间被 3.9.3 触动则让位门禁 |
| `src/relay/p0-projection.mjs` | 未修改（clean） | **不改**（I2 守护件） |
| `src/relay/guarded-dispatch.mjs` | 未修改（clean） | 复用既有包装，别名对齐即可 |
| `test/relay-redline-guard.test.mjs` | 未修改（clean） | 旧用例保持通过；新用例放新测试文件 |

未核实：`src/relay/state.mjs` 内是否还有本包需要挂载的第二结果落盘点（除 `:1259` 投影外），本次未逐行展开 246 行结果段；阶段 C 接线前需复核 `submitResult` 内全部持久化分支。
