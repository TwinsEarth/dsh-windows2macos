# 执行后锚点漂移检测（v3.8.3）

状态：纯分类模块 + Relay 聚合字段已落地；**检测会进入报告，但不单独改变 six-state 判定**。

## 1. 为什么需要第三锚

派发前，Relay 只能校验“任务对应哪棵树”：`base_commit`、`base_tree` 和每台机器的 `pre_tree_fingerprint`。这回答的是“发出去的活是否基于同一棵树”。

执行后，结果信封还有：

- `post_tree_fingerprint`：命令跑完后工作树的指纹；
- `head_commit`：命令跑完后的 HEAD；
- `fingerprint_error`：采集失败原因。

如果只校验前两锚，一个在运行中 `git commit` / `checkout` / `reset` 的机器仍然会以 `consistent` 通过，即使它交回的结果对应的是另一棵树。第三锚就是回答“回来的结果对应哪棵树”。

## 2. 分类

`src/util/anchor-drift.mjs` 的 `classifyPostAnchor({ baseCommit, envelope })` 返回：

| status | 含义 | 是否可用作证据 |
| --- | --- | --- |
| `clean` | post 指纹存在，HEAD 仍等于声明的 `base_commit` | 是 |
| `head_moved` | post 指纹存在，但 HEAD 已从 `base_commit` 移走 | 是，但带漂移标记 |
| `uncollected` | 没有 `post_tree_fingerprint`（旧信封或采集失败） | 否 |
| `unreadable` | 有 post 指纹，但读不到 HEAD | 否 |

`worktree_changed` 是 `pre_tree_fingerprint !== post_tree_fingerprint` 的布尔值。它只说明工作树变了，不等于漂移：写任务本来就会改文件。真正需要人看的是 `head_moved`。

## 3. Relay 输出

`src/relay/report.mjs` 现在在 Step 1 为每台有信封的机器计算 `anchor_drift`，聚合结果新增：

```json
{
  "post_anchors": {
    "clean": ["m1"],
    "head_moved": ["m2"],
    "uncollected": [],
    "unreadable": []
  },
  "machines": [
    { "machine_id": "m1", "anchor_drift": { "status": "clean", "head_commit": "...", "post_tree_fingerprint": "...", "worktree_changed": false } }
  ]
}
```

`uncollected` 不会被写成 `clean`：旧信封没有第三锚时，报告明确说“没有证据”，而不是“没有漂移”。

## 4. 为什么不是硬门禁

一个合法的 `git commit` 步骤也会让 HEAD 移动。把它直接判 `unverifiable` 会把正确执行写成缺陷。因此本轮：

- `post_tree_fingerprint` 缺失 / HEAD 不可读：在 `post_anchors` 里显式分桶，供调用方拒绝；
- `head_moved`：报告为漂移，但不改 six-state verdict；
- 需要硬门禁的调用方按 `post_anchors.head_moved.length > 0` 自行拒绝。

这符合“检测”而不是“替用户决定”的边界。等真实任务里出现“运行中 commit”是否允许的明确策略，再把它升级为任务级 `anchor_policy`。

## 5. 当前边界

- 只有 Agent 信封采集到 `post_tree_fingerprint` 时才有 `clean`；`fingerprint_error` 非空一律按 `uncollected`。
- 远程/离线机器的旧信封不会被伪造为 `clean`。
- 尚未在四机实网验证“执行中 checkout / commit / reset”的真实信封；本轮只有纯函数测试和 Relay 回归。
