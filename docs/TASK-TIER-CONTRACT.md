# 任务分层字段契约（3.8.3）

状态：`w2m_run` 与 Relay 的字段/持久化/回放已落地；**尚未改变执行路由**。`cost_mode` 目前只作为 planning metadata 记录，真正的单机/多机路由留给 P2 的 `execution_routing` / `scoring_depth` 分离。

## 1. 三个字段，一起出现或一起缺席

`w2m_run` 新增三个可选参数：

| 字段 | 允许值 | 含义 |
| --- | --- | --- |
| `importance` | `normal` / `critical` | 任务丢失或歧义是否可接受 |
| `merge_policy` | `winner` / `manual_quality_gated` / `all_unique` | 结果合并规则 |
| `cost_mode` | `tycoon` / `professional` / `economy` | Token/复制/带宽档位 |

契约是 **all-three-or-none**：

- 三个都不传：旧 wire shape，`task_tier:null`，行为不变。
- 任传一个：必须三个都给；缺一个返回 `W2M_BAD_TASK_TIER`，Relay 侧返回 `BAD_REQUEST` + `detail.task_tier_code=TASK_TIER_INCOMPLETE`。
- 值不在枚举内：返回 `TASK_TIER_FIELD_INVALID`，`detail.field` 指名是哪个字段。

不允许“只写 critical，让 Relay 自己猜 merge policy”，因为猜出来的策略会变成不可审计的默认行为。

## 2. 线上形状

```json
{
  "task_tier": {
    "importance": "critical",
    "merge_policy": "manual_quality_gated",
    "cost_mode": "professional"
  }
}
```

- `w2m_run` 只在声明时把它放进 `POST /v1/task`，默认 dispatch 的字节形状不变。
- Relay 的 task record 始终有 `task_tier` 字段（未声明为 `null`），用于区分“没声明”和“声明后归一化”。
- `taskSummary` / `projectBoard` / `w2m_tasks` 都暴露 `task_tier`，任务面板可直接标记。
- `task.created` ledger 行携带 `task_tier`，Relay 重启/集群导入后从 ledger 恢复；`_applyLedgerEntry` 同步恢复。
- 普通任务现在还会广播一条 `task.created` 事件（仅元数据：`task_id/mode/project_id/task_tier/created_at/leases`），不广播命令正文。

## 3. 代码位置

- 共享契约：`src/util/task-tier-contract.mjs`（plugin 与 relay 都从这里读，避免两份枚举漂移）。
- 工具面：`src/plugin/tools/dispatch.mjs` 的 `w2m_run` schema + `normalizeTaskTier`。
- Relay：`src/relay/state/tasks.mjs` 的 `createTask` 校验、task literal、ledger；`src/relay/state.mjs` 的 `_applyLedgerEntry`。
- 测试：`test/task-tier-contract.test.mjs`、`test/task-tier-relay.test.mjs`、`test/tools.test.mjs` 的 task-tier 用例。

## 4. 当前边界

- `merge_policy=manual_quality_gated` 只是声明，尚未被 `w2m_run` 用来过滤/合并结果；真正的 section 级合并在 PlanB 的 `tallyRound`，而 P-1 实验显示“全收独有 section”是负增益，手工质量门槛也未过门禁。不要把字段声明当成融合已上线。
- `cost_mode=economy` 目前不阻止 `mode=split/pipeline`，也不改变 `transport_policy`；P3 的 `sync_channel_not_ready` 落地前，不应把 economy 当成可用的数据面承诺。
- `importance=critical` 不会自动把 `mode` 改成 replicate；它只是让上层计划/面板知道这是关键任务。

这三条是刻意的：本轮只闭合“字段可被 w2m_run 消费并进入 append-only 记录”，没有偷偷改变既有执行语义。
