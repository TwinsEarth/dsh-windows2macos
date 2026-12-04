# W5 合并执行分离 · 实现规格

> 基线：`release/v3.9.2` @ `a8f8138`（读取时刻工作树，含 3.9.3 未提交改动）。
> 依据：`docs/COLLAB-DEV-PLAN.md` §W5、`docs/FLEET-SERVER-PLAN.md` §3/§5、`docs/AUDIT-3.9.3-FLEET-ARCHITECTURE.md` §5、`docs/QUEUE-JOURNAL-COMPAT.md`。
> 本文件只做只读分析与规格落地；**不实现代码、不改任何现存文件、不新建代码文件**。除本 Markdown 外不写任何文件。
> 行号为当前工作树实读值；未核实处显式标注 `未核实：<原因>`。

## 0. 全局写法约束

| 项 | 约束（沿用 `collab-spec-template.md` §0） |
| --- | --- |
| 粒度 | 给到能直接照着写代码：每个新增/改动符号给出完整签名、参数类型、返回形状、抛错条件 |
| 证据 | 每个结论带 `path:line` 或 `path:line-line`；不写"大概在 xxx 里" |
| 现状口径 | 引用基线 `a8f8138` 工作树现状；行号以实读为准 |
| 不确定性 | 未核实写 `未核实：<原因>`，禁止猜行号 |
| 禁止 | 不写原则性口号、不写"建议考虑"、不写与本包无关的改造 |
| 语言 | 中文技术写作，代码标识符保持原文 |

## 1. 目标与不变量

### 1.1 一句话目标

合并**队列持有**与**合并执行**分离：协作面只持有队列、槽位、租约与元数据；`git apply`、测试、分支推进全部回到成员机；服务端不落任何 patch 字节、不存仓库镜像、不跑测试算力。

### 1.2 不变量清单

| # | 不变量 | 守护方式 |
| --- | --- | --- |
| I1 | 服务端队列项与磁盘持久化中**不存在** patch 正文 / `diff --git` 片段 / `stdout` / `stderr` / 命令行参数 | §5 断言 A1/A2/A4/A5；单测用例 T01/T16 |
| I2 | 一个 `project+branch` 同时只有一个合并槽持有者；并发 claim 恰好一胜 | 沿用 `project-refs.mjs:140-158` 的租约校验；并发用例 T03 |
| I3 | `waiting_executor` 不持租约但保留 FIFO 位置；后续入队项不得插队 | 位置由 `created_at` + 单调 `queue_id` 表达；用例 T06/T07/T09 |
| I4 | `escalated` 保留位置供 operator 处理，不自动换人；状态机不存在 `escalated → claimed` 边；`escalated → queued` 只允许经 `operator_assign`；`abandoned → claimed` 边不存在，必须重新提交 | §3.4 允许边表 + `claim()` 首判拒绝；用例 T17/T19/T20/T21 |
| I5 | 冲突 / base 不匹配时分支头不动；只有 `merged` 经 CAS 推进引用 | 沿用 `project-refs.mjs:181-184`；用例 T11/T12/T13 |
| I6 | 服务端秘密数量为 0：队列记录、请求体、告警通道均不下发/留存任何凭据 | §3.6/§3.7；用例 T15 |
| I7 | 服务端时钟是租约与超时判定的唯一权威；客户端时间不参与过期判定 | §3.5；用例 T04/T26 |
| I8 | 终态（`merged`/`conflict`/`base_mismatch`/`abandoned`）队列项只读保留，重启不丢；`abandoned` 出队但审计行留盘 | `restore()` 重建语义沿用；用例 T09/T19 |
| I9 | 执行者解析在**入队前**完成：`submitter` 不可用且无 `fixed_executor` → `NO_EXECUTOR` 拒绝入队，磁盘不产生队列项；禁止"任意在线成员认领" | §4.8；用例 T22/T23 |
| I10 | W4 进程内去重表按 `machine_id+op_id` 在 24 h / 全局 1 万条窗口内先到者为准、仅窗口内回放首条响应；窗口外或重启后视为新操作，由队列自然键 `(patch_sha256, base_commit, submitter_machine_id)` 拒绝 `409 DUPLICATE_QUEUE_ENTRY`，不产生第二条队列项 | §4.9；用例 T24/T25/T27 |

### 1.3 明确不做

- 不新建 relay 路由域、不复用 `server.mjs` 的 relay 路由表（属 W4）。
- 不在服务端落仓库镜像、不读 patch 目录、不执行测试命令（红线二，`FLEET-SERVER-PLAN.md` §3）。
- 不做异地副本、不做第二个 presence 真相源（presence 从 relay/W4 读，`FLEET-SERVER-PLAN.md` §2 C10）。
- 不打 tag、不 `npm publish`、不建 Release（本轮不发布）。
- 不改 DSH 客户端 profile、不碰 `w2m-localside`。
- 不做"任意在线成员认领"执行者集合扩张（D7 已决反模式，§4.8）；不做系统自动改派（D6 已决：换人只能由 operator 经 `operator_assign` 或重新提交完成）。

## 2. 现状证据

| # | 位置 | 现状 | 与目标的差距 |
| --- | --- | --- | --- |
| E1 | `src/relay/merge-worker-service.mjs:78-93` | 服务端服务配置读取 `repoDir`(`:78`)、`patchDir`(`:80`)、`testCommand`(`:93`)；校验 `repoDir`(`:109`)、`patchDir`(`:110`) 必填；`executorOptions` 携带三者(`:112`) | 服务端被要求持有仓库镜像、patch 字节与测试算力，直接违反红线二；三者必须移除，服务降级为槽持有者 |
| E2 | `src/relay/merge-worker-service.mjs:45-55` | `readPatch(patchDir, item)` 按 sha 从服务端 patch 目录读 `.patch`/`.diff` 正文；`:130` 选队列项要求 patch 可读，`:141`/`:143` 把正文塞进 worker 项与 apply 入参 | patch 正文过境服务端；W5 后服务端不存在该目录，此读取路径必须删除 |
| E3 | `src/relay/merge-worker-service.mjs:120-155` | worker 回调链 `next → gate → claim → apply → runTests → promote → cleanup → complete` 全在服务端进程内闭环 | 执行段（apply/runTests/promote/cleanup）迁出成员机；服务端只保留槽位、租约、门禁与计数 |
| E4 | `src/relay/merge-worker-service.mjs:223-224`、`:260-261` | 返回对象与 `status()` 暴露 `repoDir`/`patchDir`（`repo_dir`/`patch_dir`） | 降级后状态面不得再出现这两个字段 |
| E5 | `src/relay/merge-queue.mjs:55-61` | 内存队列 `enqueue({patch, baseCommit, branch, sourceTaskId})`；队列项 `{queueId, patchSha, patch, baseCommit, branch, sourceTaskId, state, createdAt}`，`patch` 正文留在项内 | 队列只该留 `patch_sha256` + `changed_files`；项内不得存在正文字段 |
| E6 | `src/relay/merge-queue.mjs:93-135` | `apply({item, queueId, repoDir, headCommit, git})` 在服务端建临时 worktree、写 patch 文件(`:105-106`)、`git apply --3way`(`:107`)、提交(`:123`)、`git reset --hard` 回仓库(`:127`) | 这是服务端执行链；W5 后该方法不属于服务端，随执行能力迁往成员机 agent |
| E7 | `src/relay/merge-queue.mjs:117` | 冲突时把 worktree diff 文本截到 64 KiB 存为 `conflictArtifact.text` | 冲突证据正文不得回服务端；服务端只留 `conflict_sha256`（哈希） |
| E8 | `src/relay/merge-worker.mjs:89-90`、`:255-256` | 测试尾部 `stdout_tail`/`stderr_tail` 被收进 `evidence.worker.tests`；`runTests` 返回 `stdout_tail`/`stderr_tail` | **第三处红线二越线点**：执行输出片段经 evidence 回传并随队列项落服务端（同族于审计 P0-R1）；W5 后 evidence 只留 `{ok, skipped, exit_code, command}` 元数据，不留头尾文本 |
| E9 | `src/relay/merge-worker.mjs:198-277` | `createLocalGitExecutor`：本地仓库 worktree 应用(`:212-231`)、跑测试(`:232-258`)、CAS 推进(`:259-269`)、清理(`:270-275`) | 这是成员机执行器的完整实现；整体作为 `bin/w2m-merge-agent.mjs` 的本地执行后端复用，不在服务端装配 |
| E10 | `src/relay/merge-engine.mjs:32-86`、`:107-123` | `mergePatches` 在 `repoDir` 上建 worktree 应用系列 patch；`advanceTarget` CAS 推进目标 ref | 纯本地 git 执行原语；定位为成员机侧依赖，服务端不调用 |
| E11 | `src/relay/merge-plan.mjs:270-304` | `mergePlanPatchSeries` 经注入的 `resolvePatchRef` 在应用时才取 patch 字节；plan 本体只持 ref 元数据 | 该"计划只存元数据、字节留本地"的边界与 W5 一致，保留；W5 队列项沿用同一边界 |
| E12 | `src/relay/project-refs.mjs:22` | 现有队列状态集 `['queued', 'merged', 'conflict', 'failed']` | 需扩为 `queued / claimed / waiting_executor / escalated / abandoned / merged / conflict / base_mismatch`（`failed` 作为 `conflict` 的内部别名兼容保留，见 §4.4） |
| E13 | `src/relay/project-refs.mjs:59-85` | `normalizeQueueRow` 重建持久化行；字段含 `claimed_by`/`claimed_until_ms`/`evidence` 等；不含 patch 正文（服务端持久队列现状已无正文） | 新状态集、策略/执行者/告警/放弃字段需纳入 normalize 白名单；加载时发现正文键必须丢弃并计警告（§4.4） |
| E14 | `src/relay/project-refs.mjs:113-135` | `enqueue` 只收 `patchSha256/baseCommit/sourceTaskId`，不入正文 | 与目标一致；W5 增补 `changed_files` 入参与落字段 |
| E15 | `src/relay/project-refs.mjs:140-158` | `claim`：仅 `queued` 可领；租约 `ttlMs` 默认 600_000 ms、上限 24 h(`:152`)；过期再领时发 `merge.claim_expired`(`:149-151`) | 租约机制保留；需补 `waiting_executor` 回捞路径，以及 `escalated`/`abandoned` 拒绝与被指派者校验 |
| E16 | `src/relay/project-refs.mjs:159-171` | `release`：仅 owner 可释放，清除租约字段 | 保留；`waiting_executor` 不经过 release 边 |
| E17 | `src/relay/project-refs.mjs:173-194` | `complete`：仅 `queued` 可结算；`merged` 才 CAS 推进(`:181-184`)；`evidence` 原样存项(`:189`) | 入口状态校验需对齐新状态集；evidence 落盘前必须剥离头尾文本（E8） |
| E18 | `src/relay/project-refs.mjs:204-217` | `reapExpiredClaims` 周期扫过期租约，清字段并发事件 | 保留；等待/超时扫描另设（§3.5） |
| E19 | `src/relay/project-refs.mjs:219-269` | `snapshot()`/`restore()` 序列化与重建；数组形式不清队列(`:239-245`) | 持久化与跨机合并语义保留；新字段随 snapshot 自动带出，restore 走同一 normalize |
| E20 | `src/relay/server.mjs:1500-1573` | 队列路由：GET 列表(`:1505-1509`)、POST 入队(`:1520-1530`，operator)、claim(`:1531-1536`)、release(`:1537-1542`)、complete(`:1543-1571`，含 patch 绑定校验 `:1548-1556`) | 路由属 W4 collab 面；W5 只定义请求/响应字段契约；现有 relay 路由在 W4 落地前按 §7 降级 |
| E21 | `src/relay/server.mjs:94`、`:410-426` | 服务端装配 `createRelayMergeWorkerService`；`service.ok !== true` 时抛 `ProtocolError('BAD_REQUEST')` 阻断启动(`:419-424`) | 降级后装配语义调整：遗留三键被忽略并告警，不再因缺 repo/patch 目录阻断启动 |
| E22 | `bin/w2m-rabbit.mjs:109-123`、`:182-189`、`:385-417` | relay CLI 提供 `--merge-worker-repo/--merge-worker-patches/--merge-worker-test` 等标志并组装 `mergeWorker` 配置(`:406-416`) | 服务端侧这些标志在 W5 后移除/停用；配置对象不再含 repoDir/patchDir/testCommand |
| E23 | `bin/w2m-merge-worker.mjs:50-57`、`:106-117`、`:119-173` | 旧独立成员机 worker CLI：要求本地 `--repo`/`--patch-dir`；`patchFor` 读本地 patch 目录；回调链同 E3 | 保留为独立进程回退路径（`FLEET-SERVER-PLAN.md` §12 风险行）；新 `bin/w2m-merge-agent.mjs` 为默认成员机入口，二者并存 |
| E24 | `src/relay/state.mjs:416`、`:464`、`:1060-1061` | refs 快照随 `projects/objects.json` 持久化；启动 `restore`；`sweepRuntime` 调 `reapExpiredClaims` | 持久化/回收接线保留；W5 新增等待与超时扫描挂到同一 sweep 节奏 |
| E25 | `src/relay/project-notifications.mjs:14-19` | 通知类型表 `NOTIFICATION_KINDS` 无 `merge.escalated` | 需新增 `merge.escalated` 与 `merge.abandoned` 两个类型作为告警通道（§3.8） |
| E26 | `docs/FLEET-SERVER-PLAN.md:90-97` | 项目级策略随项目写入 `projects/<id>/policy.json`，四字段：`merge_executor`（默认 `submitter`）、`fixed_executor`（默认空）、`max_wait_hours`（默认 72）、`escalated_retention_hours`（默认 24） | W5 入队时把策略快照到队列项；`escalated_retention_hours` 是 `escalated → abandoned` 的判定基准 |
| E27 | `docs/FLEET-SERVER-PLAN.md:129`；`collab-w4-server.md` §3.5.1 | 服务端按 `op_id` 去重：窗口 24 h 或全局 1 万条、先到者为准；去重表为 W4 进程内 `Map`、不持久化、重启清空；窗口外/重启后视为新操作，由各域自然键拒绝；客户端 outbox `~/.w2m/collab-outbox.jsonl` | W5 入队接口携带 `op_id` 接入 W4 进程内表；W5 不自建去重存储，队列侧以自有自然键拒绝重复项（§4.9） |

## 3. 符号与签名

### 3.1 `enqueue`（修改：`src/relay/merge-queue.mjs:55`；持久队列对应 `src/relay/project-refs.mjs:113`）

签名：

```ts
enqueue(input: {
  opId: string;               // 必填，幂等键（§4.9）
  patchSha256: string;        // 64 位小写 hex，必填
  baseCommit: string;          // 7–40 位 hex，必填
  branch?: string;            // 默认 'main'
  sourceTaskId?: string | null;
  changedFiles: string[];      // 由提交方在本地从 patch 解析后传入；服务端不接收 patch 正文
  submitterMachineId: string; // 提交者 machine_id，执行者解析输入（§4.8）
}): { ok: true; alreadyMerged: boolean; item: QueueItem; deduped?: boolean }
  | { ok: false;
      code: 'INVALID_PATCH_SHA' | 'INVALID_BASE_COMMIT' | 'CHANGE_FILES_INVALID'
          | 'NO_EXECUTOR' | 'INVALID_OP_ID' | 'DUPLICATE_QUEUE_ENTRY';
      detail?: { reason: 'SUBMITTER_UNAVAILABLE' | 'NO_FIXED_EXECUTOR' } | { existingQueueId: string } }  // 细分见 §4.8 / §4.9
```

输入：
- `patchSha256`：提交机本地对 patch 字节做 SHA-256（沿用 `patchSha`，`merge-queue.mjs:31-33`）；服务端不再拿到原文。
- `baseCommit`：合并基线 commit；`strict` 策略在结算时与之比对。
- `changedFiles`：仓库相对路径数组，见 §4.2；空数组或条目越界 → `CHANGE_FILES_INVALID`。
- `opId`：幂等键；格式 `op-<scope>-<hex>`，≤128 字符；非法 → `INVALID_OP_ID`。
- `submitterMachineId`：提交者身份；执行者解析在**入队前**完成（§4.8）。
- 缺失行为：`branch` 缺省 `main`；`sourceTaskId` 缺省 `null`。

输出 / 抛错：
- 已合并去重：同 `patchSha256 + branch` 已有 `merged` 项 → `{ok:true, alreadyMerged:true, item}`（沿用 `project-refs.mjs:116-119`）。
- 去重表命中（W4 进程内表，§4.9）：窗口内同一 `machine_id + opId` 重放 → 回放首条响应，`deduped:true`，不产生第二项。
- **自然唯一键拒绝（第二道防线，冲突而非良性重放）**：去重表未命中（含窗口外、进程重启后表已清空、outbox 重放）时，在同一 `project + branch` 内按三元组 `(patchSha256, baseCommit, submitterMachineId)` 查既有**未终态**队列项；命中 → **拒绝**：HTTP `409`，`{ok:false, error:{code:'DUPLICATE_QUEUE_ENTRY', detail:{existingQueueId}}}`；**不新建队列项**、不回放既有项正文，仅回既有 `queue_id` 供排障关联（409 标明冲突，不是 200 良性重放）。终态（`merged`/`conflict`/`base_mismatch`/`abandoned`）项不参与本匹配。
- **`NO_EXECUTOR` 是拒绝入队**：执行者解析失败时**不构造、不写入任何队列项**，磁盘与快照均无新增；错误码与 reason 见 §4.8。这不是"入队后立刻失败"。
- 错误码全集：`INVALID_PATCH_SHA`、`INVALID_BASE_COMMIT`、`CHANGE_FILES_INVALID`、`NO_EXECUTOR`、`INVALID_OP_ID`、`DUPLICATE_QUEUE_ENTRY`。

副作用：仅在 `ok:true` 时写入内存队列 Map；持久队列经 `emit('merge.queued', ...)`（`project-refs.mjs:133`）进房间事件与快照；`NO_EXECUTOR` 路径无任何状态写。

调用方：relay 入队路由（`server.mjs:1528`，W4 迁移）；当前阶段 B 暂无生产接线。

**改前 → 改后最小 diff**：入参删 `patch`，加 `changedFiles`/`opId`/`submitterMachineId`；队列项构造处删 `patch` 字段（对照 `merge-queue.mjs:61`）。

### 3.2 `createMergeQueue`（修改：`src/relay/merge-queue.mjs:44`）

签名：

```ts
createMergeQueue(options?: {
  policy?: 'strict' | 'replay';
  slotTtlMs?: number;
  now?: () => number;
}): MergeQueue
```

变更要点：
- 删除 `apply({item, queueId, repoDir, headCommit, git})` 整个方法（E6）；该执行能力不在服务端对象上。
- 保留 `claim(holder)` / `release(holder)` / `next()` / `finish(queueId, state)` / `status()` 槽位与查询语义。
- `policy` 仅作为结算比对策略记录；服务端不再据此跑 git。

错误码：沿用 `MERGE_SLOT_BUSY`、`MERGE_SLOT_NOT_OWNER`、`ITEM_NOT_FOUND`、`ITEM_NOT_QUEUED`。

调用方：仅既有测试 `test/merge-queue.test.mjs:10`、`test/m3-workflow.test.mjs:15`；无生产消费者（已核实：src 内无 `createMergeQueue` 导入）。

### 3.3 项目策略读取回调 `readProjectPolicy`（新增；注入式，不落盘读取）

签名：

```ts
type ProjectPolicy = {
  merge_executor: 'submitter' | 'fixed';
  fixed_executor: string | null;
  max_wait_hours: number;               // 默认 72；waiting_executor 等待上限
  escalated_retention_hours: number;    // 默认 24；escalated 保留位置时长
};
readProjectPolicy: (projectId: string) => ProjectPolicy;
```

输入：`projectId` 非空字符串。
输出：归一化策略；读取失败/缺配置时回退默认 `{merge_executor:'submitter', fixed_executor:null, max_wait_hours:72, escalated_retention_hours:24}`。
错误码：本回调不抛错；非法值由调用方 clamp（`max_wait_hours` ∈ [1, 24*30]，`escalated_retention_hours` ∈ [1, 24*30]，越界取默认）。

副作用：无直接写盘；W4 落地后从协作面项目记录 `projects/<id>/policy.json` 读（`FLEET-SERVER-PLAN.md:90-97`）；W5 模块不直接打开项目配置文件。

调用方：队列状态机在入队时快照策略到队列项（`executor_kind`/`executor_machine_id`/`fixed_executor`/`max_wait_hours`/`escalated_retention_hours`）。

### 3.4 队列状态机方法（修改：`src/relay/project-refs.mjs:140` / `:159` / `:173`）

#### 3.4.1 `claim({queueId, holder, ttlMs})`

签名：

```ts
claim(input: {
  queueId: string;
  holder: string;
  ttlMs?: number;                 // 默认 600_000；clamp 到 (0, 24*3600_000]
}): { ok: true; item: QueueItem }
  | { ok: false;
      code: 'MERGE_ITEM_NOT_FOUND' | 'MERGE_ITEM_ALREADY_SETTLED' | 'INVALID_HOLDER'
          | 'MERGE_ITEM_CLAIMED' | 'WAITING_EXECUTOR_UNAVAILABLE' | 'ESCALATED_NEEDS_OPERATOR'
          | 'ABANDONED_RESUBMIT_REQUIRED' | 'EXECUTOR_MISMATCH' }
```

状态前置判据（按顺序）：
1. 项不存在 → `MERGE_ITEM_NOT_FOUND`。
2. `state === 'escalated'` → `ESCALATED_NEEDS_OPERATOR`（禁止 `escalated → claimed` 自动边）。
3. `state === 'abandoned'` → `ABANDONED_RESUBMIT_REQUIRED`（禁止 `abandoned → claimed`；必须重新提交生成新项）。
4. `state === 'waiting_executor'` → 非指定执行者拒绝 `WAITING_EXECUTOR_UNAVAILABLE`；指定执行者回捞只走 `executor_online` 边。
5. `state !== 'queued'` → `MERGE_ITEM_ALREADY_SETTLED`。
6. `holder !== item.executor_machine_id` → `EXECUTOR_MISMATCH`（只允许被指派执行者认领；不存在"任意在线成员"通配分支，§4.8）。
7. 租约未过期且 holder 不符 → `MERGE_ITEM_CLAIMED`（沿用 `:146-148`）。

副作用：写 `claimed_by`/`claimed_until_ms`/`claimed_at`；发 `merge.claimed`。

> 注：本租约是合并槽租约，默认 600_000 ms；`FLEET-SERVER-PLAN.md:131` 的 30 min lease 是房间锁租约，两者不混用。

#### 3.4.2 `release({queueId, holder})`

签名沿用现有 `:159-171`；错误码 `MERGE_ITEM_NOT_FOUND`、`MERGE_ITEM_ALREADY_SETTLED`、`MERGE_ITEM_NOT_CLAIMER`。仅 `claimed` 态可释放；`waiting_executor` 不经此边。

#### 3.4.3 `complete({queueId, outcome, headCommit, conflictSha256, holder, evidence})`

签名：

```ts
complete(input: {
  queueId: string;
  outcome: 'merged' | 'conflict' | 'base_mismatch';
  headCommit?: string | null;
  conflictSha256?: string | null;
  holder?: string | null;
  evidence?: { worker: { holder: string; outcome: string; duration_ms: number;
                        tests: { ok: boolean; skipped: boolean; exit_code: number | null; command: string | null } | null } } | null;
}): { ok: true; item: QueueItem }
  | { ok: false;
      code: 'MERGE_ITEM_NOT_FOUND' | 'MERGE_ITEM_ALREADY_SETTLED' | 'MERGE_ITEM_NOT_CLAIMER'
          | 'INVALID_OUTCOME' | 'REF_ADVANCE_REFUSED' }
```

变更要点：
- 入口状态校验对齐新状态集；只有 `claimed` 项可结算（`waiting_executor`/`queued` 直接拒绝）。
- `evidence` 白名单：仅元数据；`stdout_tail`/`stderr_tail`/`stdout_head`/`stderr_head`/`command_argv` 字段在落盘前剥离（E8）。
- `merged` 才经 CAS 推进引用（沿用 `:181-184`）；`conflict`/`base_mismatch` 头不动。
- `outcome: 'failed'` 作为 `conflict` 的内部写入别名兼容既有测试，外部面不暴露。

#### 3.4.4 允许迁移边表（硬约束，代码内以常量表落地）

```ts
const ALLOWED_EDGES: Readonly<Record<State, ReadonlyArray<State>>> = {
  queued:            ['claimed', 'waiting_executor', 'escalated'],
  claimed:           ['queued', 'waiting_executor', 'merged', 'conflict', 'base_mismatch'],
  waiting_executor:  ['claimed', 'escalated'],
  escalated:         ['queued', 'abandoned'],   // queued 仅经 operator_assign；abandoned 仅经 retention_expire
  abandoned:         [],                         // 无出边；必须重新提交
  merged:            [],
  conflict:          [],
  base_mismatch:     [],
};
```

禁止边（代码内显式判拒，不得在表外另写赋值路径）：
- `escalated → claimed`：自动改派禁止；`claim()` 首判 `ESCALATED_NEEDS_OPERATOR`。
- `abandoned → claimed`：必须重新提交；`claim()` 首判 `ABANDONED_RESUBMIT_REQUIRED`。
- `escalated → queued` 只能由 `operator_assign` 触发，reaper/超时扫描/presence 回调都不得写这条边。

#### 3.4.5 完整状态迁移矩阵（8 状态 × 12 事件，无"其余按需处理"）

单元格格式：`→ 新状态；副作用`。拒绝事件在格内标注 code，状态保持原值。

| 状态＼事件 | submit | claim | lease_expire | release | executor_offline | executor_online | merge_ok | merge_conflict | base_moved | max_wait_expire | operator_assign | retention_expire |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `queued` | 拒绝 `MERGE_ITEM_ALREADY_EXISTS`；保持 `queued`；无副作用 | → `claimed`；写 `claimed_by/claimed_until_ms/claimed_at`；emit `merge.claimed` | 不适用；保持 `queued`；无租约可回收 | 拒绝 `MERGE_ITEM_NOT_CLAIMER`；保持 `queued` | → `waiting_executor`；记 `executor_kind/executor_machine_id`；不写租约字段；emit `merge.executor_offline` | 不适用；保持 `queued` | 拒绝 `MERGE_ITEM_NOT_QUEUED`；保持 `queued` | 拒绝 `MERGE_ITEM_NOT_QUEUED`；保持 `queued` | 不适用；保持 `queued` | 超 `max_wait_hours`（自 `created_at` 起算）→ `escalated`：写 `escalated_at`，emit `merge.escalated` + 通知；未超保持 `queued` | 不适用；保持 `queued` | 不适用；保持 `queued` |
| `claimed` | 拒绝 `MERGE_ITEM_ALREADY_SETTLED`；保持 `claimed` | 租约有效：拒绝 `MERGE_ITEM_CLAIMED`；租约已过期：先按 lease_expire 回收，再由新 claim 处理 | → `queued`；清 `claimed_by/claimed_until_ms/claimed_at`；emit `merge.claim_expired` | → `queued`；清租约字段；emit `merge.released`；仅 owner 可释放 | → `waiting_executor`；清租约字段；保留 FIFO 位置；emit `merge.executor_offline` | 不适用；保持 `claimed` | → `merged`；CAS 推进引用；写 `head_commit/settled_at/evidence`；emit `merge.merged` | → `conflict`；写 `conflict_sha256/settled_at`；分支头不动；emit `merge.conflict` | → `base_mismatch`；写 `settled_at`；分支头不动；emit `merge.base_mismatch` | 不适用；保持 `claimed`（持租约期不计等待超时） | 不适用；保持 `claimed` | 不适用；保持 `claimed` |
| `waiting_executor` | 拒绝 `MERGE_ITEM_ALREADY_SETTLED`；保持 `waiting_executor` | 非指定执行者拒绝 `WAITING_EXECUTOR_UNAVAILABLE`；保持 `waiting_executor` | 不适用；保持 `waiting_executor`（本态不持租约） | 不适用；保持 `waiting_executor` | 保持 `waiting_executor`；60 s 去重窗口内不重复 emit | → `claimed`；写新租约 `claimed_by/claimed_until_ms/claimed_at`；emit `merge.claimed` | 不适用；保持 `waiting_executor` | 不适用；保持 `waiting_executor` | 不适用；保持 `waiting_executor` | 超阈值 → `escalated`：写 `escalated_at`，emit `merge.escalated` + 通知；未超保持 `waiting_executor` | 不适用；保持 `waiting_executor` | 不适用；保持 `waiting_executor` |
| `escalated` | 拒绝 `ESCALATED_NEEDS_OPERATOR`；保持 `escalated` | 拒绝 `ESCALATED_NEEDS_OPERATOR`；保持 `escalated`（禁止 `escalated→claimed`） | 不适用；保持 `escalated` | 不适用；保持 `escalated` | 不适用；保持 `escalated` | 不适用；保持 `escalated` | 不适用；保持 `escalated` | 不适用；保持 `escalated` | 不适用；保持 `escalated` | 不适用；保持 `escalated`（等待计时已在进入本态前用完） | → `queued`；回到原 FIFO 位置（`created_at`/`queue_id` 不变）；改写 `executor_kind/executor_machine_id`；记 operator 身份；`escalated_at` 留作审计；emit `merge.reassigned` | 超 `escalated_retention_hours`（自 `escalated_at` 起算）→ `abandoned`：写 `abandoned_at`，释放 FIFO 位置；emit `merge.abandoned` + 通知；未超保持 `escalated` |
| `abandoned` | 拒绝 `ABANDONED_RESUBMIT_REQUIRED`；保持 `abandoned` | 拒绝 `ABANDONED_RESUBMIT_REQUIRED`（禁止 `abandoned→claimed`） | 不适用；保持 `abandoned` | 不适用；保持 `abandoned` | 不适用；保持 `abandoned` | 不适用；保持 `abandoned` | 不适用；保持 `abandoned` | 不适用；保持 `abandoned` | 不适用；保持 `abandoned` | 不适用；保持 `abandoned` | 不适用；保持 `abandoned` | 不适用；保持 `abandoned` |
| `merged` | 拒绝 `MERGE_ITEM_ALREADY_SETTLED`；保持 `merged`；无副作用 | 拒绝 `MERGE_ITEM_ALREADY_SETTLED`；保持 `merged` | 不适用；保持 `merged` | 不适用；保持 `merged` | 不适用；保持 `merged` | 不适用；保持 `merged` | 拒绝 `MERGE_ITEM_ALREADY_SETTLED`；保持 `merged` | 拒绝 `MERGE_ITEM_ALREADY_SETTLED`；保持 `merged` | 不适用；保持 `merged` | 不适用；保持 `merged` | 不适用；保持 `merged` | 不适用；保持 `merged` |
| `conflict` | 拒绝 `MERGE_ITEM_ALREADY_SETTLED`；保持 `conflict`；无副作用 | 拒绝 `MERGE_ITEM_ALREADY_SETTLED`；保持 `conflict` | 不适用；保持 `conflict` | 不适用；保持 `conflict` | 不适用；保持 `conflict` | 不适用；保持 `conflict` | 拒绝 `MERGE_ITEM_ALREADY_SETTLED`；保持 `conflict` | 拒绝 `MERGE_ITEM_ALREADY_SETTLED`；保持 `conflict` | 不适用；保持 `conflict` | 不适用；保持 `conflict` | 不适用；保持 `conflict` | 不适用；保持 `conflict` |
| `base_mismatch` | 拒绝 `MERGE_ITEM_ALREADY_SETTLED`；保持 `base_mismatch`；无副作用 | 拒绝 `MERGE_ITEM_ALREADY_SETTLED`；保持 `base_mismatch` | 不适用；保持 `base_mismatch` | 不适用；保持 `base_mismatch` | 不适用；保持 `base_mismatch` | 不适用；保持 `base_mismatch` | 拒绝 `MERGE_ITEM_ALREADY_SETTLED`；保持 `base_mismatch` | 拒绝 `MERGE_ITEM_ALREADY_SETTLED`；保持 `base_mismatch` | 不适用；保持 `base_mismatch` | 不适用；保持 `base_mismatch` | 不适用；保持 `base_mismatch` | 不适用；保持 `base_mismatch` |

矩阵行数：8；事件列：12。

#### 3.4.6 `operatorAssign({queueId, operator, newExecutor})`（新增；`escalated → queued` 唯一入口）

签名：

```ts
operatorAssign(input: {
  queueId: string;
  operator: { kind: string; id: string };   // 操作员身份，W1 签名校验通过后带入
  newExecutor: { kind: 'submitter' | 'fixed'; machineId: string };
}): { ok: true; item: QueueItem }
  | { ok: false;
      code: 'MERGE_ITEM_NOT_FOUND' | 'NOT_ESCALATED' | 'OPERATOR_REQUIRED'
          | 'EXECUTOR_MISMATCH' | 'INVALID_OPERATOR' }
```

输入：
- `queueId`：目标项。
- `operator`：发起指派的操作员；缺身份 → `OPERATOR_REQUIRED`；身份未通过 W1 校验 → `INVALID_OPERATOR`。
- `newExecutor`：被指定的新执行者；`machineId` 非空且在编队花名册内，否则 `EXECUTOR_MISMATCH`。

输出：
- 前置判据：项存在；`state === 'escalated'`（否则 `NOT_ESCALATED`）；非 escalated 态不得走本方法。
- 成功：状态回 `queued`；**保留原 FIFO 位置**（`created_at`/`queue_id` 不变，不插到队尾）；改写 `executor_kind`/`executor_machine_id`；`escalated_at` 保留为审计字段；`abandoned_at` 置 null；记录指派历史（operator、newExecutor、时刻，进 evidence/历史子键）；emit `merge.reassigned`。
- 错误码全集：`MERGE_ITEM_NOT_FOUND`、`NOT_ESCALATED`、`OPERATOR_REQUIRED`、`EXECUTOR_MISMATCH`、`INVALID_OPERATOR`。

边界：本方法是 operator 动作，不是系统自动改派；系统扫描器（reaper/timeout/presence）不得调用它。重新提交生成新项的路径走 `enqueue`，新项 `retry_of = 原 queue_id`，排在队尾。

### 3.5 等待与超时扫描（修改 + 新增，挂到现有 sweep 节奏 `state.mjs:1060`）

#### 3.5.1 `sweepWaiting({now})`（新增）

职责：检测指定执行者离线/上线，驱动 `queued ⇄ waiting_executor ⇄ claimed` 边。
- 输入：`now`（服务端时钟毫秒）；presence 判定由注入回调 `isExecutorOnline(machineId): boolean` 提供（W4/relay 花名册，W5 不自带 presence）。
- 离线：`queued` 项的指定执行者离线 → `waiting_executor`（不写租约字段）；`claimed` 项持有者掉线 → 清租约字段后转 `waiting_executor`；发 `merge.executor_offline`。
- 上线：`waiting_executor` 指定执行者回来 → 经 `claim` 同路径写新租约转 `claimed`；发 `merge.claimed`。
- 副作用：房间事件 + 快照；不返回 patch 字节。

#### 3.5.2 `sweepMaxWait({now})`（新增；`queued/waiting_executor → escalated`）

职责：按 `created_at` 起算等待时长，超 `max_wait_hours` 转 `escalated`。
- 阈值判定：`now - Date.parse(item.created_at) > max_wait_hours * 3600_000`；时钟以服务端 `state.nowMs()` 为唯一权威。
- 仅扫描 `queued` / `waiting_executor`；`claimed` 不计等待超时（租约由 §3.4.1 与 reaper 回收）。
- 转 `escalated`：写 `escalated_at`；发 `merge.escalated` 事件；经通知通道发 `merge.escalated`（§3.8）。
- 不做任何改派动作。

#### 3.5.3 `sweepEscalated({now})`（新增；`escalated → abandoned`）

签名：

```ts
sweepEscalated(input: { now: number }): {
  ok: true;
  expired: Array<{ queueId: string; abandonedAt: string }>;
} | { ok: false; code: 'INTERNAL_ERROR'; detail?: unknown };
```

入参：`now` 服务端时钟毫秒；出参：本次被转 `abandoned` 的项清单。本方法是内部扫描器，不接受外部调用，无操作员/请求级拒绝码；持久化或快照写失败走 `INTERNAL_ERROR` 兜底并由调用方记 warning，不回滚已判定的计时结果。

职责：`escalated` 保留位置超过 `escalated_retention_hours` 后转 `abandoned`，释放 FIFO 位置。
- 阈值判定：`now - Date.parse(item.escalated_at) > escalated_retention_hours * 3600_000`；基准是 `escalated_at`，不是进程启动时间，也不是 `created_at`（重启后计时不漂移，用例 T26）。
- 仅扫描 `escalated`；转 `abandoned`：写 `abandoned_at`；出队（不再参与 active 排序与认领）；emit `merge.abandoned` + 通知 `merge.abandoned`。
- 不自动换人、不回 `queued`；后续只能由人重新提交。

### 3.6 `createRelayMergeWorkerService`（修改：`src/relay/merge-worker-service.mjs:65`，降级为槽持有者）

签名：

```ts
createRelayMergeWorkerService(options: {
  state: { refs: RefDomain; reviews: ReviewDomain; metrics: MetricsDomain | null };
  config?: {
    enabled?: boolean;
    projectId?: string;
    branch?: string;
    holder?: string;
    intervalMs?: number;        // 默认 5000；≥250
    maxItems?: number;          // 默认 1；1..10
    claimTtlMs?: number;        // 默认 600_000
  };
  logger?: ((message: string) => void) | null;
  now?: () => number;
  agentFactory?: null;           // 预留：阶段 B 不接成员机执行器
}):
  | { ok: false; code: 'MERGE_WORKER_BAD_CONFIG' | 'MERGE_WORKER_PROJECT_REQUIRED'; detail?: unknown }
  | { ok: true; enabled: false; code: 'MERGE_WORKER_DISABLED'; start(); stop(); runOnce(); status() }
  | { ok: true; enabled: true; holder: string; projectId: string; branch: string;
      intervalMs: number; maxItems: number;
      start(): {ok:true; started:boolean; reason:string};
      stop(): Promise<{ok:true; stopped:boolean}>;
      runOnce(): Promise<{ok:true; status:string}>;
      status(): ServiceStatus }
```

移除项（对照 E1/E2/E3/E4）：
- 配置读取删 `repoDir`、`patchDir`、`testCommand`；删 `readPatch` 及其全部调用点。
- 删 `createLocalGitExecutor` 装配、`apply`/`runTests`/`promote`/`cleanup` 回调；服务端进程内不再跑 git 与测试。
- `status()` 不再输出 `repo_dir`/`patch_dir`。

保留项：队列项选取（门禁 `approvedFor` 校验，沿用 `:132-137`）、租约登记、运行计数与最后结果、单飞定时器与 `stop()` 等在途轮次。

遗留配置兼容行为（确定性选择：**忽略并告警**，不报错阻断、不自动迁移值）：
- 启动时若在 `config` 中检测到 `repoDir`/`patchDir`/`testCommand`（或 CLI 对应 `--merge-worker-repo/--patches/--test`），记一条启动告警 `MERGE_WORKER_LEGACY_CONFIG_IGNORED`，detail 列出被忽略的键名；取值不进入任何执行路径。
- 不抛 `MERGE_WORKER_REPO_REQUIRED` / `MERGE_WORKER_PATCH_DIR_REQUIRED`；这两个码随字段一并删除。

错误码全集（改后）：`MERGE_WORKER_DISABLED`、`MERGE_WORKER_BAD_CONFIG`、`MERGE_WORKER_PROJECT_REQUIRED`、`MERGE_WORKER_INTERNAL_ERROR`（保留为崩溃兜底）。

调用方：`server.mjs:413` 装配点；W4 落地后改挂 collab 入口。

### 3.7 成员机执行 CLI `bin/w2m-merge-agent.mjs`（新增，阶段 B 可做）

> 新文件；不修改旧 `bin/w2m-merge-worker.mjs`。定位：成员机侧"认领 → 本地取 patch → 本地应用/测试 → CAS 推进 → 只回元数据"的执行进程。

#### 3.7.1 CLI 参数全集

```
node bin/w2m-merge-agent.mjs
  --project <id>            必填：项目 id
  --branch <name>           必填：目标分支
  --relay <url>            必填：协作面基址（缺省读本机 identity 的 rabbit_url）
  --state <dir>            可选：本机身份/状态目录（默认 resolveStateDir 既有口径）
  --holder <id>            可选：认领持有者（缺省本机 machine_id）
  --repo <dir>             必填：本机仓库检出目录
  --policy <submitter|fixed>  可选：覆盖项目策略（缺省服从服务端下发项的 executor_kind）
  --fixed-executor <id>    可选：fixed 策略指定机
  --once                   可选：只跑一轮即退
  --interval-ms <n>        可选：轮询间隔，默认 5000，≥1000
  --test-command <cmd>     可选：本机测试命令；空 = 跳过测试
  --log-dir <dir>           可选：本机日志目录（默认 `~/.w2m/logs/merge-agent/<queue_id>/`）
```

退出码（沿用旧 CLI 口径，`bin/w2m-merge-worker.mjs:14`）：0 = merged/empty；1 = 拒绝；2 = 用法错误。

#### 3.7.2 内部函数签名

```ts
// 解析 argv；非法值抛 CLI 用法错误（退出码 2）
parseAgentArgs(argv: string[]): AgentArgs

// 本地取 patch：
//  - submitter：从本机任务产物本地 sink 读对应 patch（本地路径由任务记录/--patch-source 给定，不经服务端）
//  - fixed：git fetch <git_remote> <refspec> 后取 base..head 系列补丁
// 失败码：FETCH_REF_MISSING | FETCH_AUTH_DENIED | FETCH_FAILED | LOCAL_PATCH_MISSING
resolveLocalPatch(args: AgentArgs, item: QueueItem): Promise<{ ok: true; patch: string } | { ok: false; code: string; detail?: unknown }>

// 单轮：list → gate → claim → 本地应用/测试/推进 → complete；日志只写本机 log-dir
runAgentRound(deps: AgentRoundDeps): Promise<RoundResult>

// 主循环：--once 单轮；否则按 interval-ms 轮询，SIGINT/SIGTERM 优雅退出
main(args: AgentArgs): Promise<number>
```

输入/输出约束：
- **patch 来源**：submitter 模式读本机本地 sink；fixed 模式从 git 远端 fetch。两种途径都**不从协作面下载 patch 字节**。
- **执行日志**：测试头尾、命令输出、worktree 诊断全部写成员机本地 `--log-dir`；不上传服务端，不进 complete 报文。
- **与服务端交换字段（精确清单，不含正文）**：
  - 领 claim 请求：`{ holder: string, ttl_ms?: number }`。
  - 成功结算：`{ outcome: 'merged', head_commit: string, result_sha256: string, holder: string }`。
  - 冲突结算：`{ outcome: 'conflict', conflict_sha256: string, holder: string }`。
  - 基线漂移结算：`{ outcome: 'base_mismatch', base_commit: string, head_commit: string, holder: string }`。
  - 禁止出现的键：`patch`、`patch_text`、`diff`、`content`、`contents`、`stdout`、`stderr`、`command_argv`、`blob`、`artifact`、`bytes`、`base64`、`token`、`secret`、`password`。
- 认证：签名基准串一律调用 W1 `src/relay/auth/signature.mjs` 导出的 `canonicalRequestString`（`collab-w1-identity.md` §3.2）；CLI **不自行拼串、不自行计算 body 摘要**（body 摘要是零密钥 HMAC-SHA256，空 body 固定为 `b613679a…`，禁止换成 `createHash('sha256')` 的 `e3b0c442…`）。W1 未落地前按 §7 降级：写操作拒绝并报 `UNAUTHORIZED`、队列只读；不在本 CLI 内自带对称令牌兜底。

#### 3.7.3 本地执行后端

复用 `src/relay/merge-worker.mjs:198-277` 的 `createLocalGitExecutor` 与 `src/relay/merge-engine.mjs` 原语（E9/E10）；这些模块定位为成员机侧依赖，服务端装配点不再引用。

### 3.8 通知类型 `merge.escalated` / `merge.abandoned`（修改：`src/relay/project-notifications.mjs:14-19`）

- 在 `NOTIFICATION_KINDS` 追加 `'merge.escalated'` 与 `'merge.abandoned'`。
- 告警通道：项目房间事件 + 通知行 `{kind, target:{kind:'broadcast'}, refs:{merge_queue_id, project_id, branch}, requires_action:true}`；`escalated` 需 operator 处理，`abandoned` 提示需重新提交。
- W5 **不引入**邮件/webhook/外发推送；告警只进协作面通知与状态页（C10 投影）。
- 通知去重/限流沿用既有 `project-notifications.mjs:145-165` 口径。

## 4. 数据结构与持久化

### 4.1 磁盘文件

| 文件 | 格式 | 谁写 | 何时写 | 保留策略 |
| --- | --- | --- | --- | --- |
| `<state>/projects/objects.json`（既有，`state.mjs:416`/`:424`） | JSON 快照，内含 `refs.queue[]` | 持久化钩子在队列项变更后写 | 每次 enqueue/claim/release/complete/sweep 后 | 原子写（tmp + rename，0600，沿用 `persistence.mjs:655-668`）；W4 落地后协作面状态目录对应 `projects/<id>/queue.jsonl`（`FLEET-SERVER-PLAN.md` §7.4），迁移期双读兼容 |
| `<state>/projects/<id>/policy.json` | JSON 策略块 | W4 项目配置写入；W5 只读 | 项目策略变更时 | 四字段 `merge_executor`/`fixed_executor`/`max_wait_hours`/`escalated_retention_hours`（`FLEET-SERVER-PLAN.md:90-97`）；缺字段按默认值 |
| （无）服务端去重记录文件 | — | — | — | `op_id` 去重表是 W4 进程内 `Map`，**不持久化**，不落 `ops.jsonl`/任何磁盘文件（`collab-w4-server.md` §3.5.1）；服务端数据目录不得出现去重记录文件（断言 A12） |
| `<state>/projects/<id>/approvals-consumed.jsonl`（W4 持有） | append-only JSONL，**必须 fsync 落盘** | W4 审批消费记录写入 | 审批消费时追加 | **落盘例外**：该文件不随进程重启清空，不属于可丢弃的内存表；W5 不得把它与去重 Map 混为一谈（§4.9） |
| `<state>/projects/objects.json.corrupt-<ISO 时间戳>` | 损坏备份 | 加载发现不可解析/不可读时，下次写盘前复制 | 仅损坏场景 | 沿用 `QUEUE-JOURNAL-COMPAT.md` §6 损坏件备份约定；不自动清理，由运维处置 |
| 成员机 `~/.w2m/collab-outbox.jsonl` | 客户端 outbox JSONL | 成员机本地（服务端不读写） | 协作面不可达时本地排队，恢复后幂等重放 | 行格式 `{op_id, method, path, body, signed_headers, enqueued_at}`（`FLEET-SERVER-PLAN.md:129`） |
| 成员机 `<log-dir>/<queue_id>/` | 本地文本日志 | `w2m-merge-agent.mjs` 执行进程 | 应用/测试/推进各阶段 | 留成员机本地；不进服务端任何目录 |

### 4.2 队列项字段级定义（改后）

持久队列项 `QueueItem` 字段全集（共 **26** 个；其中可含用户正文的字段 **0** 个）：

| # | 字段名 | 类型 | 必填 | 上限 / 格式 | 可否含正文 | 说明 |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | `queue_id` | string | 是 | ≤64 字符，`mq-<scope>-<6 位序号>` | 否 | 单调序号，FIFO 次序键之一 |
| 2 | `project_id` | string | 是 | ≤200 字符 | 否 | 项目归属 |
| 3 | `branch` | string | 是 | ≤200 字符 | 否 | 目标分支 |
| 4 | `patch_sha256` | string | 是 | 64 位小写 hex | 否 | patch 正文哈希；服务端不持原文 |
| 5 | `base_commit` | string | 是 | 7–40 位 hex | 否 | 合并基线 |
| 6 | `changed_files` | string[] | 是 | ≤64 条；每条仓库相对路径 ≤256 字节；排序去重 | 否 | 文件清单（非内容） |
| 7 | `source_task_id` | string \| null | 否 | ≤200 字符 | 否 | 来源任务指针 |
| 8 | `op_id` | string | 是 | ≤128 字符，`op-<scope>-<hex>` | 否 | 幂等键（§4.9） |
| 9 | `state` | enum | 是 | `queued`/`claimed`/`waiting_executor`/`escalated`/`abandoned`/`merged`/`conflict`/`base_mismatch` | 否 | 见 §2 E12 |
| 10 | `created_at` | ISO 8601 string | 是 | RFC3339 | 否 | 入队时间；`max_wait_hours` 起算点 |
| 11 | `claimed_by` | string \| null | 否 | ≤200 字符 | 否 | 租约持有者 |
| 12 | `claimed_until_ms` | number \| null | 否 | 有限正整数；≤24h | 否 | 租约截止（服务端时钟） |
| 13 | `claimed_at` | ISO 8601 string \| null | 否 | RFC3339 | 否 | 认领时刻 |
| 14 | `head_commit` | string \| null | 否 | 7–40 位 hex | 否 | 合并后头（仅 `merged`） |
| 15 | `conflict_sha256` | string \| null | 否 | 64 位 hex | 否 | 冲突证据哈希（非文本） |
| 16 | `settled_at` | ISO 8601 string \| null | 否 | RFC3339 | 否 | 结算时刻 |
| 17 | `executor_kind` | `'submitter'` \| `'fixed'` \| null | 否 | 枚举 | 否 | 执行者策略快照 |
| 18 | `executor_machine_id` | string \| null | 否 | ≤200 字符 | 否 | 被指派执行者；claim 唯一合法 holder |
| 19 | `fixed_executor` | string \| null | 否 | ≤200 字符 | 否 | 入队时 `fixed_executor` 配置快照 |
| 20 | `max_wait_hours` | number | 否 | 正整数，默认 72 | 否 | `waiting_executor` 等待上限快照 |
| 21 | `escalated_retention_hours` | number | 否 | 正整数，默认 24 | 否 | `escalated` 保留位置时长快照 |
| 22 | `escalated_at` | ISO 8601 string \| null | 否 | RFC3339 | 否 | 转告警时刻；`retention_expire` 起算点 |
| 23 | `abandoned_at` | ISO 8601 string \| null | 否 | RFC3339 | 否 | 放弃时刻；位置释放时点 |
| 24 | `retry_of` | string \| null | 否 | ≤64 字符，指向原 `queue_id` | 否 | 重新提交时与原项的关系；首提为 null |
| 25 | `submitter_machine_id` | string | 是 | ≤200 字符 | 否 | 提交者 machine_id；队列自然唯一键三元组之一（§4.9） |
| 26 | `evidence` | object \| null | 否 | 仅元数据键（见下） | 否 | 执行证据摘要 |

`evidence` 允许子键（白名单）：
- `worker.holder`（string）、`worker.outcome`（string）、`worker.duration_ms`（number ≥0）。
- `worker.tests`：`{ ok: boolean, skipped: boolean, exit_code: number|null, command: string|null }`。
- **禁止子键**：`stdout_tail`、`stderr_tail`、`stdout_head`、`stderr_head`、`command_argv`、任何自由文本片段。

`changed_files` 结构：
- 数组；元素为仓库相对路径（`a/... b/...` 中的 b 侧路径，解析口径沿用 `merge-queue.mjs:35-42`）。
- 上限 64 条；单条 ≤256 字节；重复路径去重后字典序排序。
- 不存路径之外的任何 hunks / 行号 / 内容。

### 4.3 改前 → 改后字段对照

**A. 内存队列 `merge-queue.mjs` 现状项（`merge-queue.mjs:61`，共 8 字段，含正文字段 1 个）**

| 改前字段 | 类型 | 改后处置 | 改后字段 | 备注 |
| --- | --- | --- | --- | --- |
| `queueId` | string | 改名 | `queue_id` | 命名对齐持久队列 |
| `patchSha` | string | 改名 | `patch_sha256` | 仅哈希 |
| `patch` | string（正文） | **删除** | — | 改后不存在任何 patch 正文字段 |
| `baseCommit` | string | 改名 | `base_commit` | — |
| `branch` | string | 保留 | `branch` | — |
| `sourceTaskId` | string\|null | 改名 | `source_task_id` | — |
| `state` | string | 保留并扩枚举 | `state` | 见 E12 |
| `createdAt` | number(ms) | 改名/改格式 | `created_at` | ISO 字符串 |

**B. 持久队列 `project-refs.mjs` 现状行（`project-refs.mjs:67-84`，共 14 字段，正文字段 0 个）**

| 改前字段 | 改后处置 | 说明 |
| --- | --- | --- |
| `queue_id`/`project_id`/`branch`/`patch_sha256`/`base_commit`/`source_task_id`/`state`/`created_at`/`head_commit`/`conflict_sha256`/`settled_at`/`claimed_by`/`claimed_until_ms`/`evidence` | 保留 | 现状已无正文；`evidence` 按 §4.2 白名单收紧 |
| （缺） | 新增 | `claimed_at`、`executor_kind`、`executor_machine_id`、`submitter_machine_id`、`fixed_executor`、`max_wait_hours`、`escalated_retention_hours`、`escalated_at`、`abandoned_at`、`retry_of`、`op_id` |
| （缺） | 新增 | `changed_files` 数组 |

### 4.4 迁移与兼容

**现存队列文件（含旧形态）一次性处理规则（唯一选择：加载即剥离正文，不拒绝加载、不整文件判废）**：

1. `normalizeQueueRow`（`project-refs.mjs:59-85`）重建行时，若发现 `patch`/`patch_text`/`diff`/`content`/`contents`/`stdout`/`stderr`/`command_argv` 等正文键：**丢弃这些键**，不读入内存；计入 `skippedLegacyFields` 计数并写 persistence warning（`persistence.warn` 口径，`persistence.mjs:142-156`）。
2. 行级格式非法（缺必填、sha 格式不符、未知状态）→ 该行置 null 跳过（现有 `:59-66` 模式扩展到新状态集），计数进 warnings；不阻断其余行加载。
3. 整个快照 JSON 不可读/不可解析：沿用既有损坏口径——空表启动 + warn；在下次原子写盘前把损坏文件复制为 `objects.json.corrupt-<ISO 时间戳>`（`QUEUE-JOURNAL-COMPAT.md` §6）。
4. 已终态旧项（`merged`/`conflict`/`failed`）只读保留；`failed` 读入后映射为 `conflict` 对外口径。

**对照 `QUEUE-JOURNAL-COMPAT.md` 兼容约束逐条落地**：

| 兼容约束（来源章节） | W5 落地方式 |
| --- | --- |
| 显式降级/显式警告，不静默消失（§1/§2） | 剥离的正文字段、跳过的行全部计数并经 warnings / `/healthz` 可见；不允许"悄悄丢掉" |
| 损坏文件先备份再覆盖（§6） | 下次写盘前复制 `.corrupt-<ts>`；损坏件不被原子写直接覆盖 |
| 格式/版本校验，拒绝未知值（§3 测试范围口径） | normalize 白名单校验状态枚举与 sha 格式；未知值跳过而非采信 |
| 不绕过既有 fallback 恢复路径（§5） | `restore()` 数组形式不清队列的语义（`project-refs.mjs:239-245`）保留；新字段随快照带出 |
| 读失败路由回 200 + errors 数组，不 500（§4） | 队列读取路由失败在响应 `errors` 具名报告；不抛 500（W4 路由落地时遵循） |

**用户可见后果**：升级后服务端任何视图/磁盘上都不再出现旧队列项的 patch 正文；处于 `queued`/`claimed` 的旧项可被新状态机接管；终态项历史结论保留。

### 4.5 回滚

- 撤销本包后磁盘残留：`objects.json` 中新增的策略/执行者/告警字段在老版本 `normalizeQueueRow` 下属未识别附加键，按 `...copy(row)` 现状（`:67`）被忽略，不影响老版本读取；老版本不识别的新状态值会被行校验跳过该行（该行在老版本视图不可见，但文件其余部分可读）。
- 本包不写单独的迁移数据库；无外键/索引需回滚。

### 4.6 磁盘明文回答

服务端磁盘允许出现的明文：队列元数据（sha、commit、路径清单、状态、持有者、时间戳、证据哈希、元数据级 tests 摘要）。**不允许出现**：patch/diff 正文、`diff --git` 片段、stdout/stderr 头尾、命令行参数、仓库镜像、测试产物、任何凭据。

### 4.7 三态位置语义（`waiting_executor` / `escalated` / `abandoned`）

| 状态 | 是否持租约 | 是否占 active FIFO 位置 | 位置表达 | 后来者能否前移 |
| --- | --- | --- | --- | --- |
| `waiting_executor` | 否 | 是 | `(created_at, queue_id)` 排序键 | 不能；后续入队项排在其后 |
| `escalated` | 否 | 是（保留窗口内） | 同一排序键；`escalated_at` 只作计时基准，不改变位置 | 不能；operator 指派回 `queued` 时仍回原位置，不插队尾 |
| `abandoned` | 否 | **否，位置已释放** | 行保留在磁盘作审计，但不进 active 排序、不可被认领 | active 队列中后续项自然前移；被放弃项的 `queue_id`/`created_at` **不回收、不复用、不重排** |

唯一结论：
- `abandoned` 项是否留磁盘、保留多久：**留**。作为终态审计行与 `merged`/`conflict`/`base_mismatch` 同口径长期保留，W5 不设内部 TTL、不自动清除；项在服务端状态目录内的回收周期归 W6/部署备份策略（快照备份口径见 `FLEET-SERVER-PLAN.md:133`），不在 W5 代码内删除任何终态行。运行期它不计入队列深度、不出现在 `next()` 候选、不参与 FIFO 排序。
- 原 FIFO 序号是否回收：**不回收**。单调序号只增不复用；后来者前移是"active 列表跳过已放弃行"，不是把序号让给别人。
- 重新提交：生成**新队列项**，排在队尾，`retry_of` 指向原 `queue_id`；不是把原项复活回 `queued`。

### 4.8 执行者解析（D7 已决：入队前判定，禁止任意在线成员认领）

**判定条件（写死，不做模糊探测）**：
- `submitter` 可用 = 同时满足：
  1. 提交者 `submitterMachineId` 在 W4 编队花名册内且为活跃成员（花名册来源：W4 member registry，W5 不自带第二份名册）；
  2. 该成员已登记具备本地仓库能力（roster 能力位 `has_local_repo`；成员机上线时上报本机仓库检出状态）。
- 不满足任一条件即 `submitter` 不可用。

**回退决策（发生在入队前，`enqueue` 构造队列项之前）**：
1. 策略 `submitter` 且 submitter 可用 → 执行者 = submitter。
2. 否则回退 `fixed_executor`：配置非空 → 执行者 = `fixed_executor`（其离线由后续 `waiting_executor`/`escalated` 流程处理，不在入队点二次拒绝）。
3. 回退后仍无可指派执行者 → 拒绝入队 `{ok:false, code:'NO_EXECUTOR', detail:{reason}}`；reason 细分：
   - `SUBMITTER_UNAVAILABLE`：策略 `submitter`，submitter 不在花名册或无本地仓库，且回退 `fixed_executor` 为空；
   - `NO_FIXED_EXECUTOR`：策略 `fixed`，但 `fixed_executor` 未配置（空串/null）。
4. **`NO_EXECUTOR` 路径不产生队列项**：内存队列、快照、磁盘均无新增（断言 A11）。

**反模式与代码约束（防止"任意在线成员认领"复发）**：
- 禁止在 claim 路径写"从在线成员里挑一个"的通配分支；`claim()` 唯一合法 holder 是 `item.executor_machine_id`，不符即 `EXECUTOR_MISMATCH`/`WAITING_EXECUTOR_UNAVAILABLE`。
- 执行者集合在入队时锁定到队列项；除 `operator_assign`（operator 动作）外，任何自动流程不得改写 `executor_machine_id`。
- 代码评审/静态检查口径：服务端模块不得出现 roster 遍历选执行者的调用；测试必须覆盖"非被指派者 claim 被拒"（T07/T23）。

### 4.9 幂等与唯一性（D8 已决；去重表归属 W4，自然键拒绝归各域）

**去重表（W4 持有，W5 不自建第二份；仅做窗口内短路，不是唯一性来源）**：
- 实现与存储：W4 `src/collab/idempotency.mjs`（`collab-w4-server.md` §3.5.1），进程内 `Map`，**不持久化、重启清空**；服务端磁盘不落 `ops.jsonl` 或任何去重记录文件。W5 不定义落盘位置、不自设条数上限。
- 去重键：`machine_id + '\n' + op_id`；`op_id` 由客户端生成并随请求体 `idempotency_key` 上送；`machine_id` 取 W1 已校验身份，不接受 body 内自报冒名。
- 窗口口径：24 h **或**全局 `maxEntries = 10_000` 条，**先到者为准**；任一条件先到即关闭该条目去重资格。淘汰算法 **FIFO**（按 `insertedAtMs` 升序，超上限先淘汰最早插入条目）；TTL 到期在 `lookup` 时惰性判定，另由启动后每 1 h 定时清扫；不使用 LRU。
- **窗口内命中**：回放首次响应（`firstStatus` + `firstBody`），响应体带 `deduped:true`，不二次改变业务状态。
- **窗口外或重启后**：条目已过期/被淘汰，或进程重启后表已清空 → 不再具有去重资格，该请求**视为新操作**；是否允许落库由各域自然键判定（见下）。不设过期态专用错误码；客户端也不需要为此换新 `op_id`——重复请求会被自然键挡住。
- 未带 `op_id` 的写请求不进入去重表，按普通请求处理；域自身自然键仍生效。

**条目形状（与 W4 `DedupEntry` 逐字段一致，共 6 个字段；W5 不增删字段）**：

```ts
type OpRecord = {
  opId: string;
  machineId: string;
  firstStatus: number;      // 首次响应状态码
  firstBody: unknown;       // 首次响应体（脱敏后可回放形状，元数据，不含正文）
  insertedAtMs: number;
  expireAtMs: number;       // insertedAtMs + 24h
};
```

**重启语义（必须明确）**：进程重启后去重表清空，重启窗口内的重放不再命中本表。**去重表清空不能导致重复落库**——唯一性由各域自然键承担；W5 队列侧自然键命中即拒绝，不依赖去重表是否在内存中。

**各域自然唯一键（去重表之外的唯一来源；命中即拒绝，不做良性 200 重放）**：

| 域 | 自然键 | 命中拒绝码 | 归属 |
| --- | --- | --- | --- |
| 合并队列（W5） | `(project_id, branch, patch_sha256, base_commit, submitter_machine_id)`，仅匹配既有**未终态**项（`queued`/`claimed`/`waiting_executor`/`escalated`） | `409 DUPLICATE_QUEUE_ENTRY`，`detail.existingQueueId` 回既有队列项 id 供排障；不返回既有项正文、不新建项；终态项不参与匹配 | W5 |
| 锁 | `(project, scope, holder)` | `LOCK_HELD` | 锁域（W2） |
| 房间事件 | `(project_id, machine_id, client_seq)` | 事件域去重码 | W4 事件域 |

**队列侧判定顺序（`enqueue` 内按序）**：① 已合并去重（同 `patch_sha256 + branch` 的 `merged` 项 → `alreadyMerged`）；② W4 去重表窗口内命中（回放首条，`deduped:true`）；③ 队列自然键命中 → `409 DUPLICATE_QUEUE_ENTRY`，不新建、不回放既有项正文。

**落盘例外（W4 持有，勿与可清空内存表混淆）**：`approvals-consumed.jsonl` 必须 **fsync 落盘**，不随进程重启清空；它不是去重 Map，W5 不得把它归入"内存态、重启可丢"的口径。

**客户端 outbox**：`~/.w2m/collab-outbox.jsonl`，行 `{op_id, method, path, body, signed_headers, enqueued_at}`；服务端不读写该文件，仅按 `op_id` 接入 W4 去重表校验（`FLEET-SERVER-PLAN.md:129`）。

## 5. 负向断言（缺一条不算完成）

> 环境前置：`$env:W2M_COLLAB_STATE` 指向协作面状态目录；未设置时命令内回退 `/var/lib/w2m/collab`。下列命令在仓库根 `E:\DB\W2M` 粘贴运行。

| # | 断言 | 检查方式（可执行命令 / node 片段） | 通过判据 |
| --- | --- | --- | --- |
| A1 | 队列数据文件中搜不到 `diff --git` | ```powershell
$state = $env:W2M_COLLAB_STATE; if (-not $state) { $state = '/var/lib/w2m/collab' }
$hits = Get-ChildItem -Path $state -Recurse -File -Include *.json,*.jsonl -ErrorAction SilentlyContinue |
  Select-String -Pattern 'diff --git' -SimpleMatch -ErrorAction SilentlyContinue
($hits | Measure-Object).Count
``` | 输出 `0` |
| A2 | 服务端数据目录不存在 patch/diff 产物文件 | ```powershell
$state = $env:W2M_COLLAB_STATE; if (-not $state) { $state = '/var/lib/w2m/collab' }
(Get-ChildItem -Path $state -Recurse -File -Include *.patch,*.diff -ErrorAction SilentlyContinue | Measure-Object).Count
``` | 输出 `0` |
| A3 | `repoDir`/`patchDir`/`testCommand`（及 `repo_dir`/`patch_dir`/`test_command`）标识符在服务端模块中消失 | ```powershell
Select-String -Path 'src\relay\merge-worker-service.mjs','src\relay\merge-queue.mjs' `
  -Pattern 'repoDir|patchDir|testCommand|repo_dir|patch_dir|test_command'
``` | 无命中（0 行）。注：`merge-worker.mjs`/`merge-engine.mjs` 内的 `repoDir` 属成员机执行器，随 agent CLI 迁出，不在本断言范围 |
| A4 | 队列项 JSON 不含正文键（patch/diff/content/stdout/stderr/argv） | ```powershell
node --input-type=module -e "import { readFileSync } from 'node:fs'; const s=process.env.W2M_COLLAB_STATE||'/var/lib/w2m/collab'; let raw='{}'; try{raw=JSON.parse(readFileSync(s+'/projects/objects.json','utf8'))}catch{}; const items=raw?.refs?.queue??[]; const bad=['patch','patch_text','diff','content','contents','stdout','stderr','command_argv']; const leak=items.filter(it=>bad.some(k=>k in it)); console.log('leak_count='+leak.length)"
``` | 输出 `leak_count=0` |
| A5 | 服务端 evidence 不留测试头尾文本 | ```powershell
Select-String -Path 'src\relay\merge-worker-service.mjs','src\relay\project-refs.mjs' `
  -Pattern 'stdout_tail|stderr_tail|stdout_head|stderr_head'
``` | 无命中（0 行） |
| A6 | `escalated`/`abandoned` 不可被 claim；禁止边显式落地 | ```powershell
Select-String -Path 'src\relay\project-refs.mjs' -Pattern "escalated|abandoned" -Context 0,2
# 人工+单测双判：ALLOWED_EDGES 中无 escalated→claimed、无 abandoned→claimed；
# claim() 对 escalated 返回 ESCALATED_NEEDS_OPERATOR，对 abandoned 返回 ABANDONED_RESUBMIT_REQUIRED
``` | 代码中无 `escalated → claimed`、`abandoned → claimed` 赋值；`escalated → queued` 仅由 `operatorAssign` 写出 |
| A7 | 队列/evidence 路径不出现秘密字段名 | ```powershell
Select-String -Path 'src\relay\project-refs.mjs','src\relay\merge-worker-service.mjs' `
  -Pattern 'token|secret|password|fleetKey|privateKey'
``` | 无命中（0 行） |
| A8 | 服务端不新增监听端口 / 路由 | 本包不适用：W5 不新建 HTTP 监听；端口归 W4/W6。断言以 W4 路由表 diff 为准，本包不引入 listen 调用 | — |
| A9 | 成员机日志不经服务端目录 | ```powershell
$state = $env:W2M_COLLAB_STATE; if (-not $state) { $state = '/var/lib/w2m/collab' }
(Get-ChildItem -Path $state -Recurse -Directory -Filter 'merge-agent' -ErrorAction SilentlyContinue | Measure-Object).Count
``` | 输出 `0`（执行日志只在成员机本地） |
| A10 | `escalated` 超 `escalated_retention_hours`（默认 24 h）后转 `abandoned` 且位置释放 | ```powershell
node --input-type=module -e "import { readFileSync, readdirSync } from 'node:fs'; const s=process.env.W2M_COLLAB_STATE||'/var/lib/w2m/collab'; let items=[]; try{const raw=JSON.parse(readFileSync(s+'/projects/objects.json','utf8')); items=raw?.refs?.queue??[]}catch{}; const stale=items.filter(i=>i.state==='escalated'&&Date.now()-Date.parse(i.escalated_at)>24*3600_000); const abandoned=items.filter(i=>i.state==='abandoned'); console.log('stale_escalated='+stale.length+'; abandoned='+abandoned.length); if(abandoned.some(i=>!i.abandoned_at)) process.exit(1)"
``` | `stale_escalated=0`；每条 `abandoned` 均有 `abandoned_at`；`abandoned` 行不在 active `next()` 候选内（单测 T19 复核） |
| A11 | `submitter` 不可用且无 `fixed_executor` 时磁盘无新增队列项（`NO_EXECUTOR` 核心断言） | ```powershell
node --input-type=module -e "import { readFileSync } from 'node:fs'; const s=process.env.W2M_COLLAB_STATE||'/var/lib/w2m/collab'; const count=()=>{try{return (JSON.parse(readFileSync(s+'/projects/objects.json','utf8'))?.refs?.queue??[]).length}catch{return 0}}; const before=count(); // 触发一次 NO_EXECUTOR 入队请求后再读：
const after=count(); console.log('before='+before+'; after='+after); if(before!==after) process.exit(1)"
``` | `before == after`；`NO_EXECUTOR` 路径队列项计数零增长，快照/磁盘无新行 |
| A12 | 服务端数据目录不存在去重记录文件（去重表为 W4 进程内 `Map`，不持久化） | ```powershell
$state = $env:W2M_COLLAB_STATE; if (-not $state) { $state = '/var/lib/w2m/collab' }
$hits = Get-ChildItem -Path $state -Recurse -File -ErrorAction SilentlyContinue |
  Where-Object { $_.Name -match 'ops|idempot|dedup' -and $_.Extension -in '.jsonl','.json' }
($hits | Measure-Object).Count
``` | 输出 `0`；服务端不落 `ops.jsonl`/任何去重记录文件。窗口内回放以 T24 为准；窗口外/重启后由自然键拒绝，以 T25/T27 为准（W4 去重表口径，§4.9） |
| A13 | 进程重启后 outbox 重放不增加队列项数（自然键兜底） | ```powershell
node --input-type=module -e "import { readFileSync } from 'node:fs'; const s=process.env.W2M_COLLAB_STATE||'/var/lib/w2m/collab'; const count=()=>{try{return (JSON.parse(readFileSync(s+'/projects/objects.json','utf8'))?.refs?.queue??[]).length}catch{return 0}}; const before=count(); // 重启协作面进程后重放同一条 outbox 记录，再读：
const after=count(); console.log('before='+before+'; after='+after); if(before!==after) process.exit(1)"
``` | `before == after`；去重表重启清空后，重放被自然键 `(patch_sha256, base_commit, submitter_machine_id)` 拒绝，响应 `409 DUPLICATE_QUEUE_ENTRY`，不产生第二条队列项（单测 T27 复核） |

## 6. 测试用例表

> 每条可写成一个 `node --test` 用例；新增套件建议 `test/collab-w5-merge.test.mjs`（阶段 B 新增，不改动既有 `test/*`）。环境变量 `GIT_CEILING_DIRECTORIES=E:\DB\W2M\tmp`。

| # | 用例名 | 前置状态 | 动作 | 期望（精确到 code / 状态 / 文件是否存在） | 守护断言# |
| --- | --- | --- | --- | --- | --- |
| T01 | 入队只留 sha 与文件清单，快照无正文 | 空队列 | enqueue 一个带 patch 的变更 | 项含 `patch_sha256`、`changed_files`；`snapshot()` 输出无 `patch`/`patch_text`/`diff` 键；`changed_files` 去重排序 ≤64 条 | A1/A4 |
| T02 | 首 claim 成功，第二持有者被拒 | T01 队列项 `queued` | holder-A claim；holder-B 再 claim | A: `ok:true`，写 `claimed_by/claimed_until_ms`；B: `ok:false`，`code:'MERGE_ITEM_CLAIMED'` | A6 |
| T03 | 并发 claim 同一项恰好一胜 | T01 队列项 `queued` | 两 executor 并发 POST claim（同一 `queue_id`） | 恰好一个 `ok:true`；另一个 `MERGE_ITEM_CLAIMED`；队列项 `claimed_by` 唯一 | A6 |
| T04 | 租约过期回收回 `queued`，可被他人认领 | 项 `claimed`，`claimed_until_ms` 已过 | sweep/reap；随后 holder-C claim | 过期清理租约字段，状态回 `queued`；C claim `ok:true`；过期事件 `merge.claim_expired` 发出 | I7 |
| T05 | release 仅 owner 可释放 | 项 `claimed`，holder-A 持有 | holder-B release；holder-A release | B: `MERGE_ITEM_NOT_CLAIMER`；A: `ok:true`，清租约字段，回 `queued` | — |
| T06 | submitter 离线转 `waiting_executor`，位置保留 | 项 `queued`，指定 submitter 离线 | sweepWaiting 检测离线 | 状态 `waiting_executor`；无租约字段；`created_at`/`queue_id` 不变；后续入队项排序在其后 | I3 |
| T07 | `waiting_executor` 他人不可插队认领 | T06 状态 | 另一在线 executor claim 该项 | `ok:false`，`code:'WAITING_EXECUTOR_UNAVAILABLE'`；状态不变 | I3/A6 |
| T08 | 执行者上线回捞转 `claimed` | T06 状态 | 指定执行者上线，sweepWaiting | 状态 `claimed`；写新租约；发 `merge.claimed` | I3 |
| T09 | 重启后 FIFO 位置不变 | 队列含先入队 A（`waiting_executor`）与后入队 B（`queued`） | `snapshot()` → 新实例 `restore()` → 列队 | A 仍在 B 前；A 的 `created_at`/`queue_id`/状态与重启前一致；无正文泄露 | I8/A1/A4 |
| T10 | 超 72h 转 `escalated`，只告警不改派 | 项 `waiting_executor`，`created_at` 超 `max_wait_hours` | sweepMaxWait | 状态 `escalated`，写 `escalated_at`；通知 `merge.escalated` 发出；无任何新 holder 被指派 | I4/A6 |
| T11 | base 已移动 → `base_mismatch`，头不动 | 项 `claimed`，记录 `base_commit` 与当前 head 不符 | complete `outcome:'base_mismatch'` | 状态 `base_mismatch`；引用 head 不变；`settled_at` 写入 | I5 |
| T12 | 应用冲突 → `conflict`，只留哈希 | 项 `claimed` | complete `outcome:'conflict'`，带 `conflict_sha256` | 状态 `conflict`；head 不动；项内无冲突文本，仅 `conflict_sha256` | I5/A5 |
| T13 | 合并成功 → `merged`，CAS 推进 | 项 `claimed`，base 与当前 head 匹配 | complete `outcome:'merged'`，带 `head_commit`/`result_sha256` | 状态 `merged`；引用 CAS 成功；`head_commit` 落项；重复同 sha 入队答 `already_merged` | I5 |
| T14 | 认领期间 submitter 掉线 → `waiting_executor`，上线回 `claimed` | 项 `claimed`，持有者掉线 | sweepWaiting 离线分支；再上线分支 | 离线：清租约、转 `waiting_executor`；上线：回 `claimed` 并写新租约；位置未变 | I3 |
| T15 | fixed 策略 fetch 不取服务端凭据；鉴权失败具名码 | fixed 策略项，本机 git 凭据拒绝远端 | agent `resolveLocalPatch` | 失败 `code:'FETCH_AUTH_DENIED'`；请求/项内无 token/secret；远端 ref 未登记 → `FETCH_REF_MISSING`；网络失败 → `FETCH_FAILED` | I6/A7 |
| T16 | 旧快照携带 patch 正文：加载剥离且告警，不拒绝 | 构造含 `patch` 键的旧队列行快照 | `restore()` 加载 | 该项入内存后无 `patch` 键；warnings 含遗留字段计数；其余行正常重建；不抛异常 | A1/A4 |
| T17 | `escalated` 项对 lease_expire/online/max_wait 扫描全免疫 | 项 `escalated` | 依次触发 lease_expire、executor_online、max_wait_expire 扫描 | 状态始终 `escalated`；`escalated_at` 不变；无自动出边；`escalated→claimed` 被拒 `ESCALATED_NEEDS_OPERATOR` | I4/A6 |
| T18 | 终态项拒绝一切变更 | 项 `merged`/`conflict`/`base_mismatch`/`abandoned` | 重复 claim/release/complete | 前三者 `MERGE_ITEM_ALREADY_SETTLED`；`abandoned` 为 `ABANDONED_RESUBMIT_REQUIRED`；终态字段不被改写 | I8 |
| T19 | `escalated` 超 24h 转 `abandoned`，位置释放且不自动改派 | 项 `escalated`，`escalated_at` 超 `escalated_retention_hours` | sweepEscalated | 状态 `abandoned`；写 `abandoned_at`；不在 active 候选；无新 holder；通知 `merge.abandoned` 发出 | I4/I8/A10 |
| T20 | `escalated` 被 claim 拒绝，禁止自动改派 | 项 `escalated` | 任意 executor claim | `ok:false`，`code:'ESCALATED_NEEDS_OPERATOR'`；状态与 `escalated_at` 不变 | I4/A6 |
| T21 | `operator_assign` 把 `escalated` 项送回原 FIFO 位置 | 队列含先项 A（`escalated`）与后项 B（`queued`）；operator 为 A 指定新执行者 | operatorAssign(A, newExecutor) | A 回 `queued`；A 仍排在 B 前（`created_at`/`queue_id` 未变）；`executor_machine_id` 改写；emit `merge.reassigned` | I4 |
| T22 | submitter 不在编队 → 回退 `fixed_executor` 生效 | 策略默认；submitter 不在花名册；`fixed_executor` 已配置 | enqueue | `ok:true`；项 `executor_kind='fixed'`、`executor_machine_id=fixed_executor`；队列项产生 | I9 |
| T23 | 无 `fixed_executor` → `NO_EXECUTOR` 且磁盘无队列项 | submitter 不可用；策略未配 `fixed_executor` | enqueue | `ok:false`，`code:'NO_EXECUTOR'`；内存/快照/磁盘队列计数零增长；无第二项 | I9/A11 |
| T24 | W4 去重表窗口内重放回放首条响应 | 项已入队，W4 表内有同 `machine_id+op_id` 条目 | 同 `op_id` 同请求体再 enqueue | 响应 `deduped:true`，回放首条 `firstStatus`/`firstBody`，`queue_id` 与首条一致；不产生第二项、不改写原项 | I10/A12 |
| T25 | 窗口外同 `op_id` 重放视为新操作，自然键拒绝 | 既有未终态项 A；首条去重条目已超 24h 或被 FIFO 淘汰 | 同 `op_id`、同三元组再 enqueue | 视为新操作；HTTP `409`，body `{ok:false, error:{code:'DUPLICATE_QUEUE_ENTRY', detail:{existingQueueId}}}`；队列项计数零增长；不产生第二项 | I10/A12 |
| T26 | 重启后 `escalated` 计时基准不漂移 | 项 `escalated`，记录 `escalated_at`；进程重启 | `snapshot()` → 新实例 `restore()` → sweepEscalated | 计时仍从 `escalated_at` 起算，不用进程启动时间；未超阈值不转 `abandoned`；`escalated_at` 与重启前一致 | I7/I8 |
| T27 | 重启清空去重表后，outbox 重放被自然键拒绝，不产生第二项 | 既有未终态项 A；进程重启（W4 去重表已清空）；重放同一条 outbox 记录 | 重启后以相同 `patch_sha256/base_commit/submitter_machine_id` 再 enqueue | HTTP `409 DUPLICATE_QUEUE_ENTRY`；队列项计数零增长；不依赖去重表命中；无第二条合并 | I10/A13 |

## 7. 与其它包的接口

| 对端包 | 我依赖它什么 | 它依赖我什么 | 谁先落地 | 未落地时的降级行为 |
| --- | --- | --- | --- | --- |
| W1 服务端身份链 | 签名基准串走 W1 `src/relay/auth/signature.mjs` 的 `canonicalRequestString`（`collab-w1-identity.md` §3.2）；公钥绑定 | W1 不依赖 W5 | W1 先于 W5 接线 | W1 未落地：agent CLI 不自带对称令牌兜底；写操作拒绝并报 `UNAUTHORIZED`，队列只读；不在 W5 内实现旧式 token 回退；CLI 不自行拼串或自算 body 摘要 |
| W4 协作服务端 `w2m-collab` | 队列域装配点、项目策略读取源、通知/事件落库、presence/花名册回调 `isExecutorOnline`、进程内 `op_id` 去重表（不持久化、重启清空，§4.9） | W4 复用 W5 的纯域状态机、字段契约、队列自然唯一键与迁移规则；W4 事件域自持 `(project_id, machine_id, client_seq)` 自然键 | W4 先落地装配；W5 域模块可先以纯函数存在 | **归属切分（唯一结论）**：W5 提供状态机语义、纯域方法（`claim/release/complete/operatorAssign/sweepWaiting/sweepMaxWait/sweepEscalated`）、字段与错误码契约（含队列自然键拒绝码 `DUPLICATE_QUEUE_ENTRY`）；W4 提供持久化、HTTP 路由、进程内去重表、花名册/presence 来源与通知投影。去重表不写盘、不设 W5 侧独立条数上限；`approvals-consumed.jsonl` 是 fsync 落盘例外，不得按可清空内存表处理；`operatorAssign` 与 `sweepEscalated` 的**状态迁移规则在 W5 域模块内实现**，**路由接线、定时触发与落库在 W4**；两边不得各写一套状态判断。W4 未落地：队列逻辑回退挂 legacy relay `state.refs` 与既有路由；新状态 `waiting_executor`/`escalated`/`abandoned` 在 legacy 存储不被识别时按 `queued` 处理，审计事件标 `degraded:true`；agent CLI 只发既有 claim/release/complete 字段 |
| W2 红线执行层接线 |  complete/claim 报文过字段守卫（`FORBIDDEN_DATA_KEYS`、16 KiB，`redline-core.mjs:32-36`、`redline-guard.mjs:43-51`） | W2 不依赖 W5 | 并行；接线在阶段 C | 守卫未接线：W5 模块在入队/结算入口自行做正文键白名单校验，拒绝越界键 `422 DATA_PLANE_FORBIDDEN` |
| W3 数据面收口 | 无直接依赖；W3 关闭聊天/记忆/远控落盘，不影响队列元数据 | — | — | 不适用 |
| 旧 `bin/w2m-merge-worker.mjs` | 作为独立进程回退路径保留（`FLEET-SERVER-PLAN.md` §12）；其本地执行思路被 agent CLI 复用 | 旧 CLI 不被服务端装配引用 | 并存 | 新 agent 不可用时，运维可手动跑旧 CLI 回退；旧 CLI 不接入 collab 服务端路径 |
| W6 部署验收 | 状态目录、日志路径、外部端口口径对齐 | W6 不依赖 W5 内部实现 | W6 最后 | 不适用 |

## 8. 风险与停止条件

| 风险 | 触发信号（可观测） | 处置 |
| --- | --- | --- |
| 与 3.9.3 在途改动集碰撞 | `git status --porcelain -- src/relay/server.mjs src/relay/state.mjs` 非空；3.9.3 提交尚未出现（放行判据见 `COLLAB-DEV-PLAN.md` §4） | W5 的接缝改造（服务端装配、state 接线）一律等到 3.9.3 干净且有对应提交后再做；阶段 B 只写新增件（`bin/w2m-merge-agent.mjs`、新测试套件）；碰撞时不 `checkout/reset/stash/clean` 覆盖他人改动，暂停并上报 |
| 服务端残留 patch 正文或测试头尾 | §5 断言 A1/A2/A4/A5 任一非 0；单测 T01/T12/T16 失败 | 阻断合入；先剥离字段再继续；不得放宽断言口径 |
| `escalated`/`abandoned` 被自动改派 | T17/T19/T20 观察到状态离开 `escalated`/`abandoned`，或出现 `escalated→claimed`、`abandoned→claimed` 赋值 | 移除该出边；补边表单测；`escalated→queued` 只能由 `operatorAssign` 写出；自动扫描器不得调用该方法 |
| 等待位置被插队 | T06/T07/T09/T21 中后入队项排到先入队项之前 | 检查 FIFO 排序键是否同时使用 `created_at` + `queue_id`；`operator_assign` 回队不得改位置；修复后回归重启用例 |
| 执行者集合被扩张为"任意在线成员" | 代码出现 roster 遍历选执行者分支；T07/T23 非被指派者 claim 未被拒 | 删除通配认领路径；claim 唯一 holder 为 `executor_machine_id`；补 §4.8 代码约束评审项 |
| `NO_EXECUTOR` 误产生队列项 | A11 前后队列计数不一致；T23 磁盘出现新行 | 回到 §4.8：解析失败路径不构造、不写入队列项；补计数零增长断言 |
| 误把内存去重表当唯一性来源，或误把自然键冲突当良性重放返回 200 | T27 重启重放后队列计数增长；T24 出现第二项；窗口外/重启后重放返回 2xx；自然键命中却走了 200 良性回放分支 | 按 §4.9：去重表只做窗口内短路、不是唯一性来源；窗口外/重启后视为新操作，由自然键拒绝 `409 DUPLICATE_QUEUE_ENTRY`；队列自然键 `(patch_sha256, base_commit, submitter_machine_id)` 命中不回放既有项正文；补 A13 重启重放零增长 + 409 断言 |
| fixed 模式凭据泄露到服务端 | T15 报文/项内出现 token/secret；A7 命中 | 立即移除该字段；fixed fetch 只允许成员机本机凭据/SSH agent，服务端不持有不下发 |
| 旧队列文件加载误伤 | T16 之外出现整文件判废、启动失败或历史项丢失 | 回到 §4.4 唯一规则：剥离正文键、行级跳过、损坏件备份；不整文件拒绝 |
| 执行日志经服务端过境 | A9 在服务端状态目录发现 `merge-agent` 日志目录 | 修正 agent CLI 日志路径；日志仅落成员机本地 |
| 超过 20 分钟/失败 5 次的环节卡住 | 单测连续失败 5 次或单环节耗时 >20 min | 按既定红线暂停并上报，不反复重试、不绕过门禁 |

> D6（`escalated` 闸门与 `abandoned` 释放）、D7（submitter 不可用回退与 `NO_EXECUTOR`）、D8（`op_id` 幂等窗口）均已按上游 `FLEET-SERVER-PLAN.md` §5/§6 与 `COLLAB-DEV-PLAN.md` W5 拍板，落点分别为 §3.4.6/§3.5.3、§4.8、§4.9；本文不再保留"待决"口径。

## 9. 工作量与拆分建议

### 9.1 人日估算（拆分到 0.5 人日，合计 6 人日，对齐 `COLLAB-DEV-PLAN.md` §W5）

| 块 | 内容 | 人日 |
| --- | --- | --- |
| W5-1 | 队列字段去正文：`merge-queue.mjs` 项字段裁剪、`changed_files` 落盘、`project-refs` normalize 白名单扩展 | 1.5 |
| W5-2 | 状态机落地：新状态集、`claim/release/complete/operatorAssign` 前置判据、允许边表、`sweepWaiting`/`sweepMaxWait`/`sweepEscalated` | 1.5 |
| W5-3 | 服务端服务降级：`merge-worker-service.mjs` 删三键与执行链、遗留配置忽略告警、状态面裁剪 | 1.0 |
| W5-4 | 成员机 agent CLI：`bin/w2m-merge-agent.mjs` 参数、本地取 patch、执行后端复用、只回元数据 | 1.5 |
| W5-5 | 迁移兼容 + 负向断言 + 测试套件（T01–T27） | 0.5 |

### 9.2 建议提交切分（按依赖排序，每提交一句话）

1. `refactor(merge): strip patch body from in-memory queue item and carry changed_files`（W5-1，纯域模块）
2. `feat(merge): add waiting_executor/escalated/abandoned states, operator assign and sweeps`（W5-2）
3. `refactor(relay): downgrade merge worker service to slot holder, drop repo/patch/test config`（W5-3，接缝改动，等 3.9.3 门禁）
4. `feat(agent): add w2m-merge-agent member-side merge executor CLI`（W5-4，新增件，阶段 B 可先行）
5. `test(merge): cover W5 state machine, restart FIFO, concurrency, escalation/abandoned guards and op_id idempotency`（W5-5）

### 9.3 文件归属与占用集核实（`git status --porcelain -- <path>` 实读结论）

核实时刻：基线 `release/v3.9.2` @ `a8f8138`；`git status --porcelain` 实读共 90 条记录（含未跟踪临时目录/产物）。

| 文件 | 类型 | porcelain 实读 | 结论 |
| --- | --- | --- | --- |
| `bin/w2m-merge-agent.mjs` | **新增** | 路径不存在（未跟踪/未创建） | 阶段 B 可立即做；不与任何在途改动冲突 |
| `src/relay/merge-queue.mjs` | **改动** | `git status --porcelain -- src/relay/merge-queue.mjs` 输出为空 | 文件本身干净、不在 3.9.3 修改集；但其服务端接线依赖被占用的 `server.mjs`/`state.mjs`，接缝改动按阶段 C 门禁执行 |
| `src/relay/merge-worker-service.mjs` | **改动** | `git status --porcelain -- src/relay/merge-worker-service.mjs` 输出为空 | 同上：文件干净；装配点 `server.mjs:413` 属占用集，改造等门禁 |
| `src/relay/merge-worker.mjs` | 成员机执行器（迁移复用，不改服务端装配） | 输出为空 | 随 agent CLI 引用；不在服务端路径新增调用 |
| `src/relay/merge-engine.mjs` | 成员机执行原语 | 输出为空 | 同上 |
| `src/relay/merge-plan.mjs` | 元数据计划模块 | 输出为空 | 本包不改 |
| `src/relay/project-refs.mjs` | 持久队列域（改动面） | 输出为空 | 域逻辑可先写；持久化接线经 `state.mjs`，属占用集 |
| `bin/w2m-merge-worker.mjs` | 旧 CLI，保留回退 | 输出为空 | 不删除、不改服务端装配 |
| `src/relay/server.mjs` | **3.9.3 占用** | ` M src/relay/server.mjs` | 禁止在门禁前改动；W5 接缝 diff 留到阶段 C |
| `src/relay/state.mjs` | **3.9.3 占用** | ` M src/relay/state.mjs` | 同上 |
| `src/relay/report.mjs` | **3.9.3 占用** | ` M src/relay/report.mjs` | 本包不涉及 |

> 备注：`test/merge-queue.test.mjs`、`test/m3-workflow.test.mjs` 现有用例依赖将被移除的 `apply`/`patch` 入参；迁移到新契约的改动属阶段 C，本包阶段 B 不修改既有 `test/*`。
