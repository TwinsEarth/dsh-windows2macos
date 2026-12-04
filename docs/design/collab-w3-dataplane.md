# 协作面实现规格 · W3 数据面收口

> 基线：仓库 `E:\DB\W2M`，分支 `release/v3.9.2`，HEAD `a8f8138`（工作树含 3.9.3 在途未提交改动，本规格只读引用）。
> 读取时间：2026-12-04。行号为本轮在当前工作树真实读到的行号；未核实项显式标注 `未核实：<原因>`。
> 本包边界：只对 relay 数据面四处越线做收口——聊天落盘与跨 relay 同步、共享记忆正文、`/v1/remote/frame` 过境中继、公网明文监听。不实现 W1/W2/W4/W5 的任何符号。

## 0. 全局写法约束

| 项 | 约束 |
| --- | --- |
| 开关形态（全包统一） | **CLI flag**。本包新增开关只走命令行参数；不新增环境变量、不新增配置文件字段。既有 env 兜底（如 `W2M_RELAY_CHAT_SYNC`）属历史遗留，本包不扩展、不镜像新开关 |
| 红线一 | 服务器不存用户私人数据，秘密数量为 0；本包不新增任何密钥/口令/私钥落盘点 |
| 红线二 | 绝对不中转用户数据；代码/patch/产物/日志一律不经服务器 |
| 改动集边界 | `git status --porcelain` 实测：`src/relay/server.mjs`、`src/relay/state.mjs` 属另一 Agent 的在途改动，本包对其只做最小增量 diff，且必须等门禁（见 §9） |
| 线上不动 | 三台既有 relay 的线上配置与地址一律不动；本包只改代码默认值与守卫，不触达目标机 `43.166.20.228` 的部署 |

### 0.1 两个必须由用户裁决的决策点（本规格只给默认可执行的保守方案）

| # | 决策点 | 互斥选项 | 本规格默认值 | 默认理由 |
| --- | --- | --- | --- | --- |
| D1 | 聊天密文处置（三档，已裁决） | A. `off`（默认；磁盘零密文，启动时不创建 `chat/replication.jsonl`）／ B. `memory-only`（只在线内存转发，进程退出即消失；**不是**默认）／ C. `exempt`（落盘 `replication.jsonl` + 跨 relay 同步；**需书面豁免，默认永不启用**） | **A `off`** | 红线一/二的 fail-closed 姿态：落盘即由 relay 持有一份密文副本，跨 relay 同步即把密文副本扩散到多个节点；默认必须是磁盘密文为零的形态。`memory-only` 仍属过境转发，`exempt` 是最不保守项，二者均非缺省 |
| D2 | `/v1/remote/frame` 开关（已裁决） | A. 关闭（默认，回 404）／ B. 显式开关打开后保留 100 KiB + 15 s TTL 内存中继 | **A 关闭**，开关 `--allow-remote-frame` 默认 `false` | 帧密文是用户画面数据，relay 作为 broker 过境违反红线二；默认不注册该能力，operator 显式加开关才开放 |

> D1、D2 已经用户最终裁决：默认 `off`、frame 关闭。下文所有默认行为按裁决写成可执行结论，非默认档只列契约语义，不展开实现 diff。

## 1. 目标与不变量

### 1.1 一句话目标

本包落地后，relay 默认启动状态下：磁盘上不存在聊天复制日志；共享记忆只存摘要 digest 不存正文；远控画面帧路由默认不可达；非回环明文监听被启动守卫拒绝。

### 1.2 不变量清单（本包绝不能破坏的既有行为）

| # | 不变量 | 守护位置/测试 |
| --- | --- | --- |
| I1 | 配对、准入、设备目录、任务/租约、心跳、结果账本、SSE 等控制面路由的既有行为与状态码不变 | `test/relay.test.mjs`、`test/relay-ledger.test.mjs` |
| I2 | `fleet-memory` 的 revision CAS 语义：陈旧写入仍返回 `REVISION_CONFLICT` + 当前 revision，不做静默重试覆盖 | `test/fleet-memory.test.mjs:26-36` |
| I3 | `remote-media` broker 单会话最新帧覆盖、读一次消费、TTL 过期的内部语义不变（仅在开关打开时可达） | `test/remote-media.test.mjs:7-19` |
| I4 | 既有 TLS 成对校验（`--tls-cert`/`--tls-key` 必须同时给）与"TLS 材料读不到不静默降级明文"行为不变 | `src/relay/server.mjs:595-614` |
| I5 | `--no-persist`（纯内存）模式下设备/任务/账本不落盘的既有语义不变 | `test/relay-purge-blobs.test.mjs`、`test/relay.test.mjs` 内存态用例 |
| I6 | 集群同步（任务账本、项目房间）的既有拉取/去重/光标语义不变；本包只切断聊天域的持久化与导出 | `src/relay/cluster-sync.mjs:396,398` |

### 1.3 明确不做

- 不改既有三台 relay 的线上配置、relay URL、fleetKey、设备表。
- 不部署 coturn/TURN、不部署 STUN 到协作目标机、不跑 `w2m-localside`。
- 不做结果信封 `stdout/stderr/argv` 剥离（属 P0-R1，另一工作包）；不处理 decisions / project memory 自由文本（属 W2/其它包）。
- 不改动客户端签名链路、不做 W1 身份链改造。
- 不新增任何磁盘明文字段；不新增配置文件 schema 字段。

## 2. 现状证据

> 行号为 2026-12-04 工作树读取值。"与目标的差距"只写差异本身，解决方案见 §3。

| # | 位置 | 现状 | 与目标的差距 |
| --- | --- | --- | --- |
| E1 | `src/relay/chat-store.mjs:56-62` | 子目录 `chat/`，文件 `replication.jsonl`（追加日志）、`state.json`（generation/offset）、`applied.json`（去重水位）；记录信封 `{v, origin, offset, at_ms, kind, data}`，`data` 整行保存 fleet-messages 原始行（含 `text`/`enc`），见 `:14`、`:102-109` | relay 磁盘持有聊天密文/明文副本；该目录在持久化开启即创建 |
| E2 | `src/relay/chat-store.mjs:231-237`、`:407-418` | `ensureDir()` 递归建 `chat/`（`mkdirSync recursive` `:232`）；`appendRecordLine()` 经 `appendFileSync` 写 `replication.jsonl`（`:412`） | 写入点无条件落盘，无开关 |
| E3 | `src/relay/chat-store.mjs:491-554`、`:643-696`、`:708-717` | 读取者：`load()` 启动回填内存消息/已读数/墓碑；`exportSlice()` 供 peer 拉取分片；`importRecord()` 应用 peer 记录并再导出 | 落盘日志同时是跨 relay 同步的数据源 |
| E4 | `src/relay/server.mjs:472-477`、`:478`、`:489`、`:497`、`:768`、`:1874` | relay 装配：持久化开启即 `createChatStore` 并 `load()`；消息 `onAppend` → `appendMessage`（`:489`）；会话删除 → `appendSessionDeleted`（`:497`、`:768`）；已读数 → `appendRead`（`:1874`） | 构造与各写入钩子没有"不落盘"分支 |
| E5 | `src/relay/cluster-sync.mjs:352`、`:396`、`:727`、`:1184`、`:1370` | 集群同步持有 `chatStore`；`chatSyncEnabled = enabled && chatStore !== null && chatEnabled`（`:396`）；peer 记录 `importRecord`（`:727`）；导出 `exportSlice`（`:1184`）；状态上报含聊天域（`:1370`） | 聊天域随集群配置默认随开（`bin/w2m-rabbit.mjs:361` `chatEnabled: W2M_RELAY_CHAT_SYNC !== '0'`） |
| E6 | `src/relay/fleet-memory.mjs:21-25` | `createFleetMemory`，`maxRecords` 默认 10_000（`:23`）；`docs: Map<doc, {revision, records}>`，记录形状注释 `{at_ms, author_machine_id, text}`（`:24`）；纯内存，无落盘文件 | 只限制条数，无单条长度上限、无 digest 概念 |
| E7 | `src/relay/fleet-memory.mjs:33-36`、`:45-82` | 读 API `get(doc)` 返回 records 深拷贝（`:35`）；写 API `append({doc, if_revision, author_machine_id, records: string[]})`（`:41`、`:45`）；校验 `BAD_DOC/:47`、`BAD_AUTHOR/:49`、`NO_RECORDS/:51,:53`、`BAD_RECORD/:54`；冲突 `REVISION_CONFLICT/:63`，冲突样本截 `text.slice(0,80)`（`:69`）；满 `MEMORY_FULL/:74`；落库条目 `{at_ms, author_machine_id, text}`（`:78`） | 线格式自由文本；GET 回传正文；冲突明细也带正文片段 |
| E8 | `src/relay/server.mjs:2395-2421` | 路由 `/v1/fleet/memory/<doc>`：GET `:2402` 回传 `get()` 全量 records；PUT `:2406-2411`，`records` 取数组，兜底 `body.text` 单串（`:2410`）；冲突 409（`:2413`），其余 400（`:2414-2417`） | 路由层未做正文剥离或 digest 校验 |
| E9 | `src/plugin/tools/memory.mjs:212-263`、`:914`、`:1027`；`src/plugin/tools/governance.mjs:313` | 客户端写侧：append 把明文行 `records:[line]` PUT 到 relay；读侧视图消费 `records[].text`；议会轨迹把明文决策行写入 `/v1/fleet/memory/fleet` | 客户端当前按"relay 存正文"约定工作；形状变更需客户端跟进（见 §7） |
| E10 | `src/relay/remote-media.mjs:25-26` | 帧上限 `DEFAULT_REMOTE_MEDIA_MAX_BYTES = 100 KiB`（`:25`）；TTL `DEFAULT_REMOTE_MEDIA_TTL_MS = 15_000`（`:26`）；纯内存、不落盘不记日志（文件头 `:1-9`） | 上限与 TTL 是过境中继参数，能力本身违红线二 |
| E11 | `src/relay/remote-media.mjs:33-80` | `createRemoteMediaBroker`：`sessions` Map（`:37`），`open/:48-54`、`put/:56-66`（密文 `Uint8Array`，`:61-62`）、`take/:68-77`（读一次清空帧）、`close/:78`、`stats():{sessions,maxBytes,ttlMs}/:79`；会话数无上限 | 会话条数无界；最坏内存 = 会话数 × 100 KiB，当前无计数封顶 |
| E12 | `src/relay/server.mjs:2249-2276`、`:1114` | 路由精确路径 `POST/GET /v1/remote/frame`（`:2249`）；broker 懒加载 `:2252`；POST 解析 `parseRemoteFrame`（`:2255`），目标机不符 403（`:2259-2261`），`open/:2262`，`put` 超限 413（`:2264-2265`）；GET `take` 不可用 404（`:2271-2272`）；该路由 body 上限 160 KiB（`:1114`，base64 编码余量） | 路由默认挂载，无"能力关闭"分支 |
| E13 | `bin/w2m-rabbit.mjs:515-518`、`:516` | 监听由 `relay.listen({ host: values.host ?? '127.0.0.1', port })` 构造；**代码默认 host 已是 `127.0.0.1`**；端口默认 8787（`:211`） | 默认回环已成立；差距在显式传 `0.0.0.0` 时无 fail-closed 守卫 |
| E14 | `bin/w2m-rabbit.mjs:582-587`、`:634-638` | 显式 `0.0.0.0` + 明文 HTTP 时只打印 NOTE 警告（`:582-587` 提示公网不友好；`:634-638` 提示无 TLS/无额外鉴权），进程照常启动 | 警告不等于拒绝；明文公网监听可被拉起 |
| E15 | `bin/w2m-rabbit.mjs:239-243`；`src/relay/server.mjs:593-618` | TLS：CLI 校验 cert/key 成对（`:241-243`）；服务端记录路径（`:593-594`），成对缺失抛错（`:595-598`）；`readFileSync` 读材料，失败抛 `cannot read TLS material`（`:607-614`），否则 `https.createServer`（`:615`）/ `http.createServer`（`:618`） | 证书文件缺失已 fail-closed；但"公网地址 + 无 TLS"组合在 CLI 层没有前置拒绝 |
| E16 | `bin/w2m-webrtc-signal.mjs:61-63`；`src/agent/webrtc/signaling-server.mjs:214-215`、`:609` | 独立信令服务：host 默认 `127.0.0.1`（`:61`；服务端 `:214`），端口 CLI 默认 `8788`（`:62`），路径 `/w2m/webrtc`（`:63`）；服务端端口默认 0（`215`，测试用临时端口） | 代码中不存在 `8790` 字面量；8790 仅为线上部署覆盖端口（证据矩阵 `ws://host:8790/w2m/webrtc`，未核实：代码无锚点） |
| E17 | `bin/w2m-stun.mjs:111`、`:113`；`src/relay/stun-server.mjs:353-354` | STUN 响应器：host 默认 `0.0.0.0`（`:111`；模块 `:353`，注释说明回环无人应答），UDP 端口默认 3478（`:113`；`:354`） | STUN 本职需公网可达；本包不改其默认绑定 |
| E18 | `src/relay/fleet-messages.mjs:30,32,34,36` | 内存聊天配额：24h 100 MiB（`:30`）、硬顶 200 MiB（`:32`）、保留 7 天（`:34`）、单条 4 KiB（`:36`） | off 模式下这些内存配额仍约束进程内在线消息，不落盘 |

### 2.1 现状前提更正（相对任务描述）

- 任务前提称"`bin/w2m-rabbit.mjs` 默认绑 `0.0.0.0:8787`"。实测代码默认 host 已是 `127.0.0.1`（E13）；真实差距是**显式 `--host 0.0.0.0` 且无 TLS 时仅警告、不拒绝**（E14）。本规格按实测写。

### 2.2 端口矩阵（代码现状默认 → 本包目标）

| 端口 | 协议 | 代码现状默认（行号） | 本包目标绑定 | 说明 |
| --- | --- | --- | --- | --- |
| 8787 | TCP，relay HTTP/WS | host `127.0.0.1`，port `8787`（`bin/w2m-rabbit.mjs:516`、`:211`；`src/relay/server.mjs:923`） | **`127.0.0.1:8787`**；公网入口由 nginx 443 TLS 终止后回环接入；禁止 `0.0.0.0` 明文（守卫见 3.8） | 目标协作机不直连开放 8787（`FLEET-SERVER-PLAN.md:151`） |
| 8790 | TCP，WebRTC 信令 WS | host `127.0.0.1`，port CLI 默认 `8788`（`bin/w2m-webrtc-signal.mjs:61-62`；`src/agent/webrtc/signaling-server.mjs:214-215`）；代码无 `8790` 字面量，8790 仅为既有 relay 线上覆盖端口（未核实：代码无锚点） | **只绑回环**：若本机启用信令服务，绑 `127.0.0.1:8790`，不经公网直连；协作目标机不部署该服务（`FLEET-SERVER-PLAN.md:31,151`） | 本包不改信令服务默认端口；8790 属部署配置 |
| 3478 | UDP，STUN 响应 | host `0.0.0.0`，port `3478`（`bin/w2m-stun.mjs:111,113`；`src/relay/stun-server.mjs:353-354`） | 协作目标机**不部署** `w2m-stun`，不监听 3478；3478 由既有 relay 提供，线上配置与地址一律不动；本包不改 STUN 默认绑定 | 不部署 coturn/TURN；不做数据面入口 |

> 矩阵边界：本包只改 relay 代码默认值与启动守卫；8787/8790/3478 在目标机上是否监听、由谁监听，属 W6 部署决策（`FLEET-SERVER-PLAN.md:151` 与对外端口清单对账后定），不在代码层放开公网绑定。

## 3. 符号与签名

> 标注"新增"的符号阶段 B 可落；标注"修改"的符号若位于被占用文件，阶段 B 只改模块本体，接线 diff 等门禁（§9）。

### 3.1 `resolveChatStoreMode(raw: unknown): 'off' | 'memory-only' | 'exempt'`（新增，CLI 解析层，归属 `bin/w2m-rabbit.mjs`）

签名：
```
function resolveChatStoreMode(raw: unknown): 'off' | 'memory-only' | 'exempt'
```

输入：
- `raw`：`--chat-store` flag 字符串；`undefined`（未传）视为默认值。取值集合 `{off, memory-only, exempt}`；大小写敏感，trim 后比较。

输出 / 抛错：
- 合法值原样返回；缺省（`undefined`/`null`/`''`）解析为 `'off'`。
- **缺省值唯一性（可断言）**：`resolveChatStoreMode(undefined) === 'off'`；代码中不存在任何把 `exempt` 或 `memory-only` 解析为缺省值的分支——缺省解析路径必须唯一落在 `off`。
- 非法值抛 `ProtocolError` 风格的用法错误，`code: 'BAD_CHAT_STORE_MODE'`，message：`--chat-store must be one of off|memory-only|exempt, got <raw>`。CLI 层经 `fail()` 退出码 2（复用 `bin/w2m-rabbit.mjs:143-146`）。

`off` 硬语义（可断言，挂 N1）：
- `off` 下**不得调用** `ensureDir()`（`src/relay/chat-store.mjs:231-237`），不得 `mkdirSync` 出 `<state>/chat/` 目录；不创建 `replication.jsonl`/`state.json`/`applied.json`，不写任何聊天落盘字节。
- 该约束在装配侧成立：`off` 模式不构造 `createChatStore` 实例（见 3.2），`ensureDir()` 所在对象根本不被创建；测试断言启动后 `chat/` 子目录不存在（N1）。

`exempt` 启用前提（写死，不可由代码默认绕过）：
- `exempt` 仅在 operator 出具**书面豁免**后启用，豁免必须含三要素：**用途、范围、期限**，并记入审计记录；缺任一要素不得进入 `exempt` 分支。
- `exempt` **默认永不启用**：缺省解析不落 `exempt`；仓库示例配置、文档片段、启动脚本中不得把 `exempt` 写成默认值或推荐值（见下方示例配置红线）。

副作用：无磁盘/网络动作，纯归一化。

调用方：`bin/w2m-rabbit.mjs` 装配段；结果经 `createRelayServer({ chatStoreMode })` 传入（见 3.2）。解析器需具名导出，供测试直调；CLI 启动主体包在 `main()` 守卫内，被导入时不触发 `parseArgs`/监听。

#### 3.1.1 示例配置红线

- 仓库内任何示例配置、文档片段、启动脚本、`deploy/` 样例、`docs/` 示例中，**不得出现把 `exempt` 作为 `--chat-store` 缺省值或推荐值的模板**；示例默认写法必须是 `off`（或不显式传该 flag）。
- 可粘贴守卫扫描（PowerShell，期望两段均无输出）：

```powershell
# 1) 部署/脚本/CLI 样例中，exempt 不得与 chat-store 同现
$hits = Get-ChildItem -Recurse -File deploy,bin,scripts -Include *.md,*.mjs,*.sh,*.ps1,*.service,*.conf,*.example |
  Select-String -Pattern 'exempt' | Where-Object { $_.Line -match 'chat-store|chatStore' }
$hits

# 2) docs 示例（排除 design 规格稿本身）中，不得出现 chat-store 默认/推荐为 exempt 的写法
$hitsDocs = Get-ChildItem -Recurse -File docs -Include *.md |
  Where-Object { $_.FullName -notmatch 'design[\\/]collab-' } |
  Select-String -Pattern 'chat-store.*exempt|exempt.*chat-store|default.*exempt'
$hitsDocs
```

### 3.2 relay 构造选项 `chatStoreMode`（修改：`src/relay/server.mjs` 构造参数对象，阶段 C 接线）

签名（新增选项字段，并入既有 `options`）：
```
options.chatStoreMode: 'off' | 'memory-only' | 'exempt'   // 默认 'off'
```

行为（改前 → 改后最小 diff 描述）：
- 改前：`src/relay/server.mjs:470` `if (this.persistence.enabled)` 内无条件 `createChatStore(...)` 并 `load()`（`:472-478`）。
- 改后：在该条件内再判 `chatStoreMode`：
  - `'off'` / `'memory-only'`：**不构造** `createChatStore`，`this.chatStore = null`（沿用 `:462` 初值）；不调用 `load()`/`prune()`；`fleetMessages` 仍按 `:484-500`/`:505` 创建（进程内在线消息保留）。
  - `'exempt'`：保留现状构造与加载逻辑不变。
- `cluster` 装配处（`:549`）传入的 `chatStore` 随之为 `null`；`cluster-sync.mjs:396` 的 `chatSyncEnabled` 自动为 `false`，不挂 `CHAT_SYNC_FEATURE`（`cluster-sync.mjs:36,403`），不导出/不导入聊天记录。
- `'memory-only'` 与 `'off'` 在 relay 代码层的共同行为：均不落盘、均不挂聊天同步域；二者差异属 D1 用户裁决范围，本包不在代码层为 `memory-only` 新增过境转发分支。两档都**不是**缺省值，缺省解析唯一落 `off`（见 3.1 缺省值唯一性）。

错误码：构造期读到不可读老状态文件的既有行为（`:501-503` `chat starts empty` 启动消息）仅在 `exempt` 下保留；`off`/`memory-only` 不触达该路径。

### 3.3 `createChatStore(options)` 既有契约（不改动签名；off 模式不被实例化）

签名现状（`src/relay/chat-store.mjs:196`）：
```
createChatStore(options?: { dir?: string; now?: () => number; retentionDays?: number;
  hardCapBytes?: number; quota24hBytes?: number }): ChatStore
```

保留方法：`load / appendMessage / appendRead / appendSessionDeleted / exportSlice / importRecord / prune / stats / dir`（`:854-867`）。本包不为 off 模式新增空实现代理；`this.chatStore === null` 时既有 `this.chatStore?.` 可选链调用点（`:489`、`:497`、`:742`、`:1874`）天然短路。

### 3.4 `createFleetMemory(options)`（修改：`src/relay/fleet-memory.mjs` 模块本体，阶段 B 可改）

签名：
```
createFleetMemory(options?: { now?: () => number; maxRecords?: number }): {
  get: (doc: string) => { ok: true; revision: number; records: MemoryRecord[]; count: number };
  append: (input: { doc: string; if_revision?: number | null; author_machine_id: string;
                     records: Array<string | MemoryRecordInput> })
    => { ok: true; revision: number; appended: number }
       | { ok: false; code: string; detail?: object };
  _docs: Map<string, { revision: number; records: MemoryRecord[] }>;
}
```

输入：
- `doc`：非空 trim 字符串；缺失/空 → `BAD_DOC`（沿用 `:47`）。
- `author_machine_id`：非空字符串；缺失 → `BAD_AUTHOR`（沿用 `:49`）。
- `records`：数组；非数组 → `NO_RECORDS`（沿用 `:51`）；空数组/全空白 → `NO_RECORDS`（沿用 `:53`）。

**记录新形状（存储 + GET 回传一致）**：
```
MemoryRecord = {
  at_ms: number;              // now() 毫秒时间戳，沿用 :77
  author_machine_id: string;
  digest: string;             // sha256 小写 hex，固定 64 字符
  digest_algorithm: 'sha256';
  source_bytes: number;       // 被摘要正文的 UTF-8 字节数，非负整数
  label?: string;             // 可选元数据标签，UTF-8 字符 ≤128；不含正文
}
```

摘要规格：
- 算法：SHA-256（`node:crypto` `createHash('sha256')`），摘要 **32 字节**，线格式小写 hex **64 字符**。
- 摘要域：客户端对本地原始记录行的 UTF-8 字节计算；relay 不接收、不计算正文摘要，不保存正文。
- 入参兼容：`records` 元素允许两种形态——① 64 字符小写 hex 字符串（旧线格式位置传 digest）；② 对象 `{ digest, source_bytes?, label? }`。

校验与新错误码（完整枚举）：
| code | 触发条件 | HTTP（路由层映射，见 3.5） |
| --- | --- | --- |
| `BAD_DOC` | doc 缺失/空 | 400（沿用） |
| `BAD_AUTHOR` | author 缺失/空 | 400（沿用） |
| `NO_RECORDS` | records 非数组或全空白 | 400（沿用） |
| `BAD_RECORD` | 元素既非字符串又非对象 | 400（沿用 `:54`） |
| `BAD_RECORD_DIGEST` | 字符串不匹配 `/^[0-9a-f]{64}$/`；或对象 `digest` 不符该形状；`source_bytes` 非整数 <0 | 422 |
| `PLAINTEXT_FORBIDDEN` | 元素为对象且带 `text`/`content`/`body` 等正文键；或字符串长度 >128 字符（判为明文而非 digest） | 422 |
| `RECORD_LABEL_TOO_LONG` | `label` UTF-8 字符数 >128 | 422 |
| `REVISION_CONFLICT` | `if_revision` 与当前 revision 不符（沿用 `:63`） | 409（沿用） |
| `MEMORY_FULL` | 现有 + 新增 > `maxRecords`（沿用 `:74`，默认 10_000） | 400（沿用） |

> 正文处置唯一结论：**拒绝，不截断、不落正文**。relay 不服务端计算明文 digest；超过 128 字符的入参按明文整批拒绝（`PLAINTEXT_FORBIDDEN`），不进入 `docs`。

副作用：纯内存 Map（`:25`），无磁盘写入；`get()` 回传的记录不含 `text` 键；`REVISION_CONFLICT.detail.sample` 不再携带 `text.slice(0,80)`（删除 `:69` 的正文片段），改为回传 `digest` 列表。

调用方：`src/relay/server.mjs:2176`、`:2400`（懒初始化，阶段 C 接线）；路由 3.5。

### 3.5 记忆路由接线（修改：`src/relay/server.mjs:2395-2421`，阶段 C）

- GET `:2402`：回传 `fleetMemory.get(docKey)`，响应体记录形状随 3.4；不再出现 `text` 字段。
- PUT `:2406-2411`：`records` 原样透传给 `append`；删除 `body.text` 单串兜底（`:2410`）——新线格式只收 digest 形态。
- 状态码映射：`REVISION_CONFLICT` → 409（沿用 `:2413`）；`BAD_RECORD_DIGEST` / `PLAINTEXT_FORBIDDEN` / `RECORD_LABEL_TOO_LONG` → 422；其余既有码 → 400。

### 3.6 `createRemoteMediaBroker(options)`（修改：`src/relay/remote-media.mjs` 模块本体，阶段 B 可改）

签名：
```
createRemoteMediaBroker(options?: {
  maxBytes?: number;            // 默认 100*1024（沿用 :25）
  ttlMs?: number;               // 默认 15_000（沿用 :26）
  maxSessions?: number;         // 新增，默认 256
  now?: () => number;
}): RemoteMediaBroker
```

输入：
- `maxBytes` / `ttlMs`：沿用既有整数校验（`:34-35`）。
- `maxSessions`：正整数；默认 **256**。会话计数 = `sessions.size`（`:37`），`prune()`（`:39-42`）先清过期再计数。

新增错误码（并入 `REMOTE_MEDIA_CODE` 枚举，`:11-18`）：
| code | 触发条件 |
| --- | --- |
| `REMOTE_MEDIA_TOO_MANY_SESSIONS` | `open()` 时 `sessions.size >= maxSessions` 且无可回收过期条目 |

保留码：`OK / BAD_SESSION / BAD_PAYLOAD / TOO_LARGE / NOT_FOUND / EXPIRED`（`:12-17`）语义不变。

行为修改（最小 diff）：
- `open(sessionId, targetMachineId)`（`:48-54`）：在既有校验后、`sessions.set` 前插入会话上限检查；超上限返回 `{ ok:false, code: REMOTE_MEDIA_TOO_MANY_SESSIONS }`。
- `put`/`take`/`close`/`stats` 签名不变；`stats()` 增加 `maxSessions` 字段：`{ sessions, maxBytes, ttlMs, maxSessions }`。

内存上限估算（打开开关前提下）：256 会话 × 100 KiB 帧 ≈ **25.6 MiB** 密文，加每会话条目开销（sessionId/target/at 元数据，估 <1 KiB/条）；帧读一次即清空（`:75`），条目 15 s TTL 过期回收。

### 3.7 远控帧路由开关守卫（修改：`src/relay/server.mjs:2249-2276`，阶段 C）

新增构造选项：`options.allowRemoteFrame: boolean`，默认 `false`。

路由行为：
- 开关 **关闭**（默认）：在 `:2249` 分支入口、broker 懒加载（`:2252`）之前直接响应：
  - 状态码 **404**；体：`{ protocol_version: PROTOCOL_VERSION, ok:false, error:{ code:'REMOTE_MEDIA_DISABLED', message:'remote frame relay is disabled on this relay' } }`。
  - 选 404 而非 403 的理由：403 表示"路由存在但鉴权不足"，会泄露能力存在性；能力在启动期未注册，对客户端应表现为该路由不存在。`/v1/remote/request`（`:2178`）、`/v1/remote/ack`（`:2204`）属控制面会话信令，不在本开关范围内，保持现状。
- 开关 **打开**：保留 100 KiB 上限与 15 s TTL（E10），会话上限按 3.6 封顶；既有 POST/GET/405 响应码不变（`:2257` 400、`:2260` 403、`:2265` 413、`:2272` 404、`:2275` 405）。

CLI flag：`--allow-remote-frame`（boolean，`parseArgs` boolean default `false`，登记进 `bin/w2m-rabbit.mjs` options 表，`:151-198` 段），透传 `createRelayServer({ allowRemoteFrame })`。

### 3.8 公网明文监听守卫 `assertPublicBindTls(host, tlsCert, tlsKey)`（新增，归属 `bin/w2m-rabbit.mjs`）

签名：
```
function assertPublicBindTls(host: string|null|undefined, tlsCert: string|null|undefined,
                             tlsKey: string|null|undefined): void
```

输入：
- `host`：归一化后的绑定地址；回环集合 `{'127.0.0.1', '::1', 'localhost'}`。
- `tlsCert` / `tlsKey`：CLI `--tls-cert` / `--tls-key` 值（`:239-240`）；TLS 激活 ⟺ 二者均为非空字符串。

判定与抛错：
- 非回环通配/公网地址（`0.0.0.0`、`::`，以及任何非回环单播地址）且 TLS 未激活 → 拒绝启动。
- 退出码 **2**（用法/配置错误，与既有 `fail()` 默认一致，`bin/w2m-rabbit.mjs:143-146`；USAGE 退出码表 `:137-140`）。
- stderr 确切文本（可断言，逐字）：
  ```
  w2m-rabbit: refusing to bind <host> without TLS: a plaintext listener on a public interface would expose pairing codes, device tokens and fleet traffic. Provide --tls-cert and --tls-key, or bind --host 127.0.0.1 behind a TLS-terminating proxy.
  ```
- 回环地址无 TLS：放行（既有本机/反代回环场景）。
- **回溯兼容（唯一结论）**：既有配置/启动命令显式写了 `0.0.0.0` 但没有 TLS，启动**失败，不降级到回环**。不静默改绑 `127.0.0.1`——静默降级会让 operator 误判实际暴露姿态；用户在 stderr 看到上述拒绝文本与退出码 2，必须显式改为回环绑定或补齐 TLS 后重启。
- 调用点：在 `createRelayServer(...)` 之前（`bin/w2m-rabbit.mjs:463` 之前），先于任何 socket 监听；拒绝时不创建服务、不监听端口。

TLS 材料缺失行为（既有，保留并明确）：
- 给了 `--tls-cert`/`--tls-key` 但证书或密钥文件不存在/不可读：`src/relay/server.mjs:607-614` 抛 `cannot read TLS material: <err.message>`；CLI `catch`（`:520-521`）经 `fail(formatError, 3)` 退出 **3**；**绝不静默回退明文 HTTP**（`:610` 注释语义）。错误体点名缺失路径（`:612`）。
- 本包在 CLI 前置一次 `fs.existsSync` 检查 cert/key 路径，缺失即按上述退出码 3 拒绝，message 前缀 `cannot read TLS material:`，与服务端错误文本对齐。

### 3.9 既有 `--host` 解析（修改：`bin/w2m-rabbit.mjs:516`）

- 现状：`host: values.host ?? '127.0.0.1'`。
- 改后：默认值不变；`values.host` 经 3.8 守卫校验后传入 `relay.listen`。不新增 `W2M_HOST` 之类环境变量（实测代码当前也不存在，grep 无 `W2M_HOST`/`W2M_BIND`/`W2M_RELAY_HOST` 命中）。

### 3.10 诊断可见性（运维一眼确认 off/on）

| 开关/姿态 | 启动日志行（stdout/stderr，可断言） | `/healthz` 响应字段（`src/relay/server.mjs:2428` `healthBody`） |
| --- | --- | --- |
| 聊天落盘与同步（`--chat-store`） | `Chat store: off`（`memory-only`/`exempt` 同值打印）；老文件被忽略时附 4.1 告警行 | `data_plane.chat_store: 'off' \| 'memory-only' \| 'exempt'`；`features` 不含 `relay-cluster-chat-v1`（off/memory-only 时） |
| 远控帧中继（`--allow-remote-frame`） | `Remote frame relay: disabled` / `Remote frame relay: enabled (max 256 sessions, 100 KiB, 15s TTL)` | `data_plane.remote_frame: boolean`；`data_plane.remote_frame_sessions` 当前会话数（来自 `stats()`） |
| 记忆 digest-only（强制，无开关） | `Fleet memory: digest-only (sha256)` | `data_plane.memory_digest_only: true` |
| 监听姿态 | 既有 `Bound <host>:<port> (<scheme>)` 行（沿用 `bin/w2m-rabbit.mjs:524-529`） | `host`/`effective_scheme` 既有字段（`server.mjs:2456`）不变 |

> 约束：诊断字段只报开关姿态与计数，不回显任何正文、密文、摘要原像；`data_plane` 段为新增只读字段，不进入集群同步导出。

## 4. 数据结构与持久化

| 项 | 内容 |
| --- | --- |
| 新增磁盘文件 | **无**。默认 `off` 模式下本包不创建任何新文件、新目录 |
| 既有聊天目录（off 模式处置） | `<state>/chat/replication.jsonl`、`state.json`、`applied.json`（`chat-store.mjs:56-62`）。off/memory-only 模式：不创建、不写入、不读取、不重写；启动时若老文件已存在，**忽略**（不回填内存、不 prune、不删除），启动日志一行告警（见 4.1）。文件保留在磁盘原位，由 operator 手动清理 |
| 记忆记录字段（新形状） | `at_ms: number`（必填，毫秒）；`author_machine_id: string`（必填，非空）；`digest: string`（必填，64 字符小写 hex，SHA-256，32 字节摘要）；`digest_algorithm: 'sha256'`（必填常量）；`source_bytes: number`（必填，非负整数，被摘要正文 UTF-8 字节数）；`label?: string`（可选，UTF-8 字符 ≤128，不含正文）。**无 `text`/`content`/`body` 正文字段** |
| 帧中继条目（打开开关时，纯内存） | `{ target: string; frame: { ciphertext: Buffer; bytes: number; public_key: string|null; at: number } | null; expiresAt: number }`（沿用 `remote-media.mjs:52,63`）；密文 ≤100 KiB；条目 15 s 过期；会话数 ≤256；不落盘、不记日志 |
| 迁移 | 老内存态记录（旧形状带 `text`）：随进程重启自然清空，不回填 digest；老磁盘 `replication.jsonl` 判废忽略，不做一次性重写、不读兼容进内存 |
| 回滚 | 撤销本包后：老版本可按既有格式读回老 `replication.jsonl`；本包默认 off 不写新格式文件，磁盘无新残留；记忆新形状（digest-only）若已写入内存，回滚后老客户端读到缺 `text` 的记录属预期降级，不影响老版本落盘格式 |

### 4.1 off 模式启动诊断行（确切文本）

- 老聊天文件存在但被忽略时，stderr 启动行：
  ```
  [w2m-rabbit] !! legacy chat/<file> ignored: chat persistence is off; remove the directory manually if it is no longer needed
  ```
  其中 `<file>` 为探测到的文件名之一；探测仅 `existsSync`，不读取内容。
- off 模式不创建 `<state>/chat/` 目录：`ensureDir()`（`chat-store.mjs:231-237`）所在实例根本不被构造。

### 4.2 磁盘上会出现哪些明文（默认姿态）

| 位置 | 是否出现用户正文/密文 |
| --- | --- |
| `<state>/chat/` 任一文件 | 不创建；老文件保留但不被读取 |
| 共享记忆 | 纯内存，无磁盘文件；内存中无正文，只有 digest |
| 远控帧 | 纯内存密文；开关默认关闭，无条目 |
| 设备/任务账本 | 不在本包改动范围；既有投影规则不变 |

## 5. 负向断言（缺一条不算完成）

> 运行环境：`$env:PATH = 'D:\Program Files\Git\cmd;' + $env:PATH`；`$env:TMP = $env:TEMP = 'E:\DB\W2M\tmp\2026-12-04'`；`$node = 'D:\DSH\resources\runtime\primary-runtime\dependencies\node\bin\node.exe'`。测试进程一律用端口 0（OS 临时端口）避免端口冲突；state 目录放 tmp 日期目录下。

| # | 断言 | 检查方式（可执行的命令或 node 片段） | 通过判据 |
| --- | --- | --- | --- |
| N1 | 默认启动后磁盘无 `chat/replication.jsonl`（3.1 off 硬语义：未调用 `ensureDir()`，未 `mkdirSync` 出 `chat/`） | 见下方 N1 脚本：用临时 state 目录默认启动 relay，停止后枚举该目录 | `Get-ChildItem -Recurse -File $state` 结果中无 `replication.jsonl`、无 `state.json`、无 `applied.json`；`chat` 子目录不存在 |
| N2 | `fleet-memory` 记录不含 >128 字符正文，且无 `text` 字段 | node 片段：`createFleetMemory` append 一条 digest，`get()` 结果断言 | `records[0]` 无 `text` 键；`digest` 匹配 `/^[0-9a-f]{64}$/`；传入 129 字符明文串返回 `PLAINTEXT_FORBIDDEN`，`get()` 记录数不变 |
| N3 | `/v1/remote/frame` 默认关闭返回 404 | node 片段起默认 relay（端口 0），`fetch` 该路由 GET/POST | 状态码 404；body `error.code === 'REMOTE_MEDIA_DISABLED'`；broker 未实例化（无会话条目） |
| N4 | `0.0.0.0` + 无 TLS 启动失败 | 命令行直接起 CLI：`& $node bin/w2m-rabbit.mjs --host 0.0.0.0 --state <tmp> --no-persist` | 进程退出码 **2**；stderr 含 3.8 节确切拒绝文本；`Get-NetTCPConnection` 无该进程监听条目 |
| N5 | 默认进程实际监听回环地址 | 默认启动后查 TCP 连接 | `Get-NetTCPConnection -State Listen` 中该进程本地地址为 `127.0.0.1`（或 `::1`），无 `0.0.0.0` 条目 |
| N6 | 老 `replication.jsonl` 存在时 off 启动不读取、不复活消息 | node 片段：预置一个含合法历史行的 state 目录，以 off 模式构造服务，读 `fleetMessages` 历史 | 内存消息列表为空；老文件内容未被解析进内存；文件本身未被修改（mtime/长度不变） |
| N7 | 记忆冲突明细不带正文片段 | node 片段：两次 append 后第三方陈旧写 | `REVISION_CONFLICT.detail.sample` 元素含 `digest`，不含 `text` 键 |
| N8 | 帧开关打开前 body 上限路由不被挂载 | 静态/运行态双查：默认实例路由表无 frame 能力标记；`/healthz` 的 `data_plane.remote_frame === false` | 标记为 false；N3 的 404 复现 |
| N9 | 非回环单播地址 + 无 TLS 同样拒绝 | `--host 10.0.0.5 --no-persist` 启动 | 退出码 2，同 3.8 文本；不监听 |
| N10 | TLS 证书文件缺失不回退明文 | `--host 127.0.0.1 --tls-cert <tmp/不存在.pem> --tls-key <tmp/不存在.key>` 启动 | 退出码 3；stderr 含 `cannot read TLS material`；无 http 监听 |
| N11 | 缺省解析唯一落 `off`；示例配置无 `exempt` 默认/推荐模板 | ① `node -e` 直调：`import('./bin/w2m-rabbit.mjs').then(m => { if (m.resolveChatStoreMode(undefined) !== 'off') process.exit(1) })`；② 跑 3.1.1 两段 PowerShell 扫描（`$hits`、`$hitsDocs`） | ① 进程退出码 0，返回值为 `'off'`（既不是 `exempt` 也不是 `memory-only`）；② 两段扫描均无输出 |

### N1 可执行脚本（PowerShell）

```powershell
$env:PATH = 'D:\Program Files\Git\cmd;' + $env:PATH
$env:TMP = $env:TEMP = 'E:\DB\W2M\tmp\2026-12-04'
$node = 'D:\DSH\resources\runtime\primary-runtime\dependencies\node\bin\node.exe'
$state = 'E:\DB\W2M\tmp\2026-12-04\w3-n1-state'
if (Test-Path $state) { Remove-Item -Recurse -Force $state }
New-Item -ItemType Directory -Force $state | Out-Null

# 默认启动（不显式给 --chat-store / --allow-remote-frame），端口 0，纯内存态之外仅给 state 目录
$proc = Start-Process -FilePath $node -ArgumentList @(
  'E:\DB\W2M\bin\w2m-rabbit.mjs', '--state', $state, '--port', '0', '--no-persist'
) -PassThru -RedirectStandardError (Join-Path $env:TEMP 'w3-n1.err') -WindowStyle Hidden
Start-Sleep -Seconds 2
Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue

# 断言 1：聊天三件套不存在
Get-ChildItem -Recurse -File $state |
  Where-Object { $_.Name -in 'replication.jsonl','state.json','applied.json' } |
  Select-Object FullName   # 期望：无输出
# 断言 2：chat 子目录不存在
Test-Path (Join-Path $state 'chat')   # 期望：False
```

> 注：`--no-persist` 用于 N1 排除设备账本落盘干扰；聊天目录断言在持久化开启的集成用例（§6 T2）中再复跑一次。

### N5 可执行断言（PowerShell）

```powershell
# $proc 为默认启动的 relay 进程（端口 0）
$conns = Get-NetTCPConnection -State Listen -OwningProcess $proc.Id -ErrorAction SilentlyContinue
$conns | Select-Object LocalAddress, LocalPort
# 期望：LocalAddress 仅 127.0.0.1 / ::1；不存在 0.0.0.0
($conns | Where-Object { $_.LocalAddress -eq '0.0.0.0' }).Count   # 期望：0
```

## 6. 测试用例表

> 每条可写成 `node --test --test-force-exit --test-concurrency=1` 用例。真实启进程的用例一律端口 0；state 目录用 `os.tmpdir()` 下独立子目录，用后清理。新增套件建议：`test/relay-w3-dataplane.test.mjs`（新文件，阶段 B）。

| # | 用例名 | 前置状态 | 动作 | 期望（精确到 code / 状态码 / 文件是否存在） | 守护的断言# |
| --- | --- | --- | --- | --- | --- |
| T1 | 默认记忆 append 只存 digest | 新建 `createFleetMemory` | append `records:['<64-hex>']`，再 `get` | 200 语义 `ok:true, revision:1, appended:1`；记录含 `digest/digest_algorithm/source_bytes`，无 `text` | N2 |
| T2 | 持久化开启 + 默认 chat off 不落盘 | 独立临时 state 目录，persist 开启，不传 `--chat-store` | 启动 relay，POST 一条聊天消息，停止进程，枚举 state 目录 | 无 `chat/replication.jsonl`/`state.json`/`applied.json`；进程内在线消息在重启后不回填 | N1, N6 |
| T3 | 老聊天日志被忽略不复活 | state 目录预置含 2 条历史行的 `chat/replication.jsonl` | off 模式构造 relay，读 `fleetMessages.list` | 内存消息为空；磁盘文件未被改写；不抛 IO 错误 | N6 |
| T4 | 明文正文被记忆接口拒绝 | 新建 memory | append 一条 129 字符普通字符串 | `code: PLAINTEXT_FORBIDDEN`；`get` 记录数 0 | N2 |
| T5 | 非 digest 形状拒绝 | 新建 memory | append 对象 `{ digest:'zz' }` | `code: BAD_RECORD_DIGEST` | N2 |
| T6 | 标签超长拒绝且不截断 | 新建 memory | append `{ digest:'<64-hex>', label:<129 字符> }` | `code: RECORD_LABEL_TOO_LONG`；记录未入库 | N2 |
| T7 | 陈旧写冲突明细不含正文 | 新建 memory，revision=2 | 以 `if_revision:1` 写入 | `code: REVISION_CONFLICT`；`detail.sample[0]` 无 `text`，有 `digest` | N7 |
| T8 | frame 路由默认 404 | 默认 relay 实例（`allowRemoteFrame=false`） | GET 与 POST `/v1/remote/frame` | 均 404；`error.code=REMOTE_MEDIA_DISABLED`；broker 会话数 0 | N3, N8 |
| T9 | frame 开关打开后帧中继语义保持 | 实例 `allowRemoteFrame=true`，自定义小 `maxBytes/ttlMs` | open → put 两帧 → take | 最新帧覆盖；take 一次后 `NOT_FOUND`；TTL 后 `EXPIRED`；100 KiB/15 s 默认值常量不变 | N3 |
| T10 | 会话数封顶 | broker `maxSessions:2` | open 3 个不同 session | 第 3 个 `code=REMOTE_MEDIA_TOO_MANY_SESSIONS`；前两个条目存在 | N8 |
| T11 | 拒绝用例：0.0.0.0 无 TLS 启动失败 | 无占用端口 | CLI `--host 0.0.0.0 --no-persist` | 退出码 2；stderr 含 3.8 拒绝文本；进程无 Listen 条目 | N4, N5 |
| T12 | 拒绝用例：非回环单播无 TLS | — | CLI `--host 10.0.0.5 --no-persist` | 退出码 2；同拒绝文本 | N9 |
| T13 | 拒绝用例：TLS 证书缺失不降级 | 临时目录放 key 不放 cert（反之亦然） | CLI `--host 127.0.0.1 --tls-cert <缺> --tls-key <有>` | 退出码 3；stderr 含 `cannot read TLS material`；无 http 监听 | N10 |
| T14 | 重启后开关状态仍生效 | 首次以默认配置启动并断言 frame 404、无聊天目录；停止后第二次同配置启动 | 二次启动后重复 N1/N3 | 两次结果一致；off 状态不随重启漂移为 on | N1, N3 |
| T15 | 并发：两路并发记忆 append 一胜一冲突 | 新建 memory，revision=1 | 两路同 `if_revision:1` 并发 append | 恰好一路 `ok:true`，另一路 `REVISION_CONFLICT`；最终 revision 只 +1 | N7 |
| T16 | 并发：两路并发 frame put 同会话 | broker 打开会话 | 两路并发 put 不同密文 | 单会话最新帧唯一；take 回退其中一帧，不出现两帧拼接；条目数不超 1 | N8 |
| T17 | 集群聊天域随 chatStore=null 关闭 | 构造 `chatStore=null` 的 cluster 配置 | 读 `chatSyncEnabled` / feature bits | `chatSyncEnabled===false`；feature bits 不含 `relay-cluster-chat-v1`；不发起聊天分片导出 | N1, N8 |
| T18 | 回环明文启动放行 | CLI `--host 127.0.0.1 --port 0 --no-persist` | 启动并查监听 | 退出码 0；监听地址 `127.0.0.1`；无 0.0.0.0 | N5 |
| T19 | `--chat-store` 未传：缺省解析为 off 且不落盘 | 独立临时 state 目录；不显式传 `--chat-store` | 直调 `resolveChatStoreMode(undefined)`；启动 relay（端口 0）后停止，枚举 state 目录 | 解析值 `'off'`；无 `chat/` 子目录，无 `replication.jsonl`/`state.json`/`applied.json`。本用例只测缺省解析；持久化开启时的落盘断言见 T2 | N1, N11 |

端口冲突避免：所有真实进程用 `--port 0`（OS 分配临时端口）；STUN/信令辅助用例用模块工厂注入端口 0；同套件内串行（`--test-concurrency=1`）。

## 7. 与其它包的接口

| 对端包 | 我依赖它什么 | 它依赖我什么 | 谁先落地 | 未落地时的降级行为 |
| --- | --- | --- | --- | --- |
| W1 服务端身份链 | 路由前置设备/签名判定（既有 device gate，`server.mjs:2171-2174` 注释）；W1 落地后 actor 判定可复用于记忆/帧路由 | W1 不依赖本包的内存结构 | W1 先行 | W1 未落地时，本包按既有对称 device token 鉴权运行；记忆/帧路由的 actor 仍记 `machine_id`，不改鉴权结论 |
| W2 红线执行层 | 可复用 `FORBIDDEN_DATA_KEYS`/16 KiB 控制面守卫口径（`src/util/redline-core.mjs:13,32-36`）做记忆字段白名单参照 | W2 不依赖本包符号 | W2 并行 | W2 未接线时，本包记忆侧按 §3.4 自有校验拒绝明文，不等待 W2 门函数 |
| W4 协作服务端 `w2m-collab` | 无直接代码依赖；W4 不复用 relay 路由表（`FLEET-SERVER-PLAN.md:135`） | W4 的 `/healthz`/`/status` 姿态参考本包诊断字段命名 | W4 后行 | 不影响 relay 侧收口 |
| 客户端工具 `memory.mjs` / `governance.mjs` | 线格式变为 digest-only；GET 不再回 `text` | 客户端 append 前在本机算 SHA-256；读视图改渲染 digest，正文取本机 `fleet-memory.md`；议会轨迹行改为先摘要再上报 | 客户端改动随下一客户端版本 | 旧客户端继续发明文：relay 返回 `PLAINTEXT_FORBIDDEN`/`BAD_RECORD_DIGEST`，不静默存正文；旧客户端读视图遇缺 `text` 显示摘要占位 |
| 既有 relay 集群同步 | `cluster-sync.mjs` 消费 `chatStore` 可空（`:352,:396` 既有判空） | 本包不改动其账本/项目房间同步域 | 同包 | `chatStore=null` 时聊天域自动关闭，账本域不受影响 |

## 8. 风险与停止条件

| 风险 | 触发信号（可观测） | 处置 |
| --- | --- | --- |
| 与 3.9.3 改动集碰撞：`server.mjs`/`state.mjs` 在对方在途改动中 | 开工前 `git status --porcelain -- src/relay/server.mjs src/relay/state.mjs` 非空；或编辑时发现函数签名与本规格锚点漂移 | 立即停手，不覆盖对方改动；模块本体（fleet-memory/remote-media/chat-store/bin）可先做，server.mjs 接线 diff 等门禁输出为空且存在 3.9.3 提交后再落（判据见 `COLLAB-DEV-PLAN.md:145-150`） |
| 老 `replication.jsonl` 被误读复活历史聊天 | off 启动后 `fleetMessages.list` 返回历史行；或日志出现 chat load 记录 | 回查 3.2 条件分支是否漏接；off 路径不得调用 `load()`；N6 回归失败即阻断提交 |
| 客户端旧版本大面积收到 `PLAINTEXT_FORBIDDEN` |  relay 422 计数上升；客户端报记忆 append 失败 | 属预期不兼容；发布说明标注 digest-only 迁移；不在 relay 侧回退存正文 |
| 帧中继打开后内存被会话打爆 | `remoteMedia.stats().sessions` 接近 `maxSessions`；RSS 持续上涨 | 会话封顶 256；超限返回 `REMOTE_MEDIA_TOO_MANY_SESSIONS`；不动态放开上限 |
| TLS 材料路径在部署机上缺失/权限不足 | 启动退出码 3，`cannot read TLS material` | 不降级明文；operator 修正证书路径后重启；对应排障写进 runbook（W6） |
| 聊天 D1 最终裁决为 `exempt` | 用户书面确认豁免落盘与跨 relay 同步；豁免须含用途、范围、期限三要素并记入审计 | 仅在此前提下保留 `exempt` 分支代码；默认值与其它两选项不动；缺任一要素不得启用 `exempt`；示例配置仍不得把 `exempt` 写成默认/推荐 |
| 端口矩阵与部署包（W6）口径冲突 | 部署文档要求目标机监听 3478/8790 公网 | 本包不改 STUN/信令默认绑定；公网暴露属 W6 部署决策，回到架构文档对账后再定，不在代码层放开 |

## 9. 工作量与拆分建议

### 9.1 人日估算

合计 **2 人日**（对齐 `COLLAB-DEV-PLAN.md:64`）：

| 子项 | 人日 |
| --- | --- |
| fleet-memory digest-only 改造（模块本体 + 校验码） | 0.5 |
| remote-media 会话封顶 + 开关守卫模块侧 | 0.5 |
| chat-store off 分支与 relay 接线守卫 | 0.5 |
| CLI 公网绑定/TLS 守卫 + 诊断字段 | 0.25 |
| 测试套件（§6 19 条）+ 负向断言复跑 | 0.25 |

### 9.2 建议提交切分（按依赖排序）

1. `feat(relay): fleet-memory stores sha256 digests only, reject plaintext records` —— 仅 `fleet-memory.mjs` + 新测试。
2. `feat(relay): cap remote-media sessions and gate the frame broker behind a flag` —— `remote-media.mjs` + 模块测试。
3. `feat(relay): chat store defaults to off, no disk log and no chat sync export` —— `chat-store` 接线条件 + cluster 判空复核。
4. `feat(rabbit): refuse public plaintext bind without TLS; report data-plane posture on startup` —— `bin/w2m-rabbit.mjs` 守卫 + 诊断行。
5. `test(relay): W3 dataplane negative assertions and restart/concurrency cases` —— 新套件收尾。

### 9.3 文件所有权（2026-12-04 `git status --porcelain -- <path>` 实测）

| 文件 | 跟踪状态 | 占用情况 | 3.9.3 改动集内？ | 阶段动作 |
| --- | --- | --- | --- | --- |
| `src/relay/chat-store.mjs` | 已跟踪 | porcelain 空（干净） | 否 | 阶段 B 可直接改模块本体；`server.mjs` 内接线等门禁 |
| `src/relay/fleet-memory.mjs` | 已跟踪 | porcelain 空（干净） | 否 | 阶段 B 可直接改 |
| `src/relay/remote-media.mjs` | 已跟踪 | porcelain 空（干净） | 否 | 阶段 B 可直接改 |
| `bin/w2m-rabbit.mjs` | 已跟踪 | porcelain 空（干净） | 否 | 阶段 B 可直接改（CLI 守卫/flag 登记） |
| `src/relay/server.mjs` | 已跟踪 | **`M`（在途改动，占用）** | 是 | **阶段 C 门禁后**做最小增量 diff：chatStoreMode 接线、记忆路由形状、frame 开关守卫、诊断字段 |
| `src/relay/state.mjs` | 已跟踪 | **`M`（在途改动，占用）** | 是 | 本包不直接改；若记忆状态需入 state，门禁后最小增量 |
| `src/relay/cluster-sync.mjs` | 已跟踪 | porcelain 空（干净） | 否 | 阶段 B 可复核判空；原则上不改其账本/项目域逻辑 |
| `src/relay/fleet-messages.mjs` | 已跟踪 | porcelain 空（干净） | 否 | 不改；仅复用其内存配额常量 |
| `src/relay/persistence.mjs` | 已跟踪 | porcelain 空（干净） | 否 | 不改 |
| `src/agent/webrtc/signaling-server.mjs` | 已跟踪 | porcelain 空（干净） | 否 | 不改；8790 绑定属部署配置 |
| `bin/w2m-webrtc-signal.mjs` | 已跟踪 | porcelain 空（干净） | 否 | 不改 |
| 测试文件 | — | `test/*` 除本包新增套件外均属占用 | 是（既有套件） | 阶段 B 只新增 `test/relay-w3-dataplane.test.mjs`；不改既有测试文件 |

### 9.4 阶段 B 可动手清单（不碰占用文件）

- `src/relay/fleet-memory.mjs`：记录新形状、digest 校验、新错误码、冲突明细去正文。
- `src/relay/remote-media.mjs`：`maxSessions` 封顶、`REMOTE_MEDIA_TOO_MANY_SESSIONS`、`stats()` 增字段。
- `src/relay/chat-store.mjs`：本包不需要改其内部逻辑；off 分支在装配侧（`server.mjs`，门禁后）。
- `bin/w2m-rabbit.mjs`：`--chat-store` / `--allow-remote-frame` flag 登记、`assertPublicBindTls` 守卫、启动诊断行。
- 新增 `test/relay-w3-dataplane.test.mjs`。

### 9.5 必须等门禁的接缝（阶段 C）

- `src/relay/server.mjs`：chatStore 构造条件、记忆 GET/PUT 形状与状态码、frame 路由 404 守卫、`/healthz` 的 `data_plane` 诊断段、`allowRemoteFrame` 选项透传。
- 既有 `test/` 套件中受形状影响的断言（`fleet-memory.test.mjs` 等）的回归调整，待 3.9.3 提交后进行。
