/**
 * 执行后锚点漂移分类（v3.8.3）。
 *
 * 派发前只能证明“发出去的活对应这棵树”；执行后还得回答“回来的结果对应哪棵树”。
 * 本模块只做纯分类，不改聚合判定：
 *
 *   clean          post 锚可用，HEAD 未动
 *   head_moved     post 锚可用，但执行后的 HEAD 已不是派发时的 base_commit
 *   uncollected    Agent 没有产出 post_tree_fingerprint（旧 envelope / 采集失败）
 *   unreadable     Agent 产出了 post 锚，但读不到 HEAD
 *
 * 为什么 head_moved 不直接判 unverifiable：合法命令也可能提交（比如一个显式的 git commit 步骤）。
 * 那是需要让操作者看见的漂移，不是“结果一定是错的”。Report 把它作为每机字段和聚合摘要暴露；
 * 需要硬门禁的调用方可以按 `status === 'head_moved'` 自行拒绝。
 */

export const POST_ANCHOR_STATUS = Object.freeze({
  CLEAN: 'clean',
  HEAD_MOVED: 'head_moved',
  UNCOLLECTED: 'uncollected',
  UNREADABLE: 'unreadable',
});

function text(value) {
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}

/**
 * @param {object} input
 * @param {string|null} input.baseCommit 派发时声明的 base_commit
 * @param {object|null} input.envelope    执行机返回的信封
 * @returns {{status:string, code:string|null, base_commit:string|null, head_commit:string|null,
 *   post_tree_fingerprint:string|null, post_anchor_present:boolean, worktree_changed:boolean|null,
 *   reasons:string[]}}
 */
export function classifyPostAnchor({ baseCommit = null, envelope = null } = {}) {
  const base = text(baseCommit);
  const env = envelope !== null && typeof envelope === 'object' ? envelope : null;
  const post = env === null ? null : text(env.post_tree_fingerprint);
  const pre = env === null ? null : text(env.pre_tree_fingerprint);
  const head = env === null ? null : text(env.head_commit);
  const fingerprintError = env === null ? null : text(env.fingerprint_error);

  const baseOut = {
    base_commit: base,
    head_commit: head,
    post_tree_fingerprint: post,
    post_anchor_present: post !== null,
    worktree_changed: pre !== null && post !== null ? pre !== post : null,
    reasons: [],
  };

  if (env === null) {
    return { ...baseOut, status: POST_ANCHOR_STATUS.UNCOLLECTED, code: 'NO_ENVELOPE', reasons: ['no result envelope'] };
  }
  if (post === null) {
    const reason = fingerprintError !== null ? `post anchor unavailable: ${fingerprintError}` : 'post anchor unavailable';
    return { ...baseOut, status: POST_ANCHOR_STATUS.UNCOLLECTED, code: fingerprintError ?? 'POST_ANCHOR_MISSING', reasons: [reason] };
  }
  if (base !== null && head === null) {
    return { ...baseOut, status: POST_ANCHOR_STATUS.UNREADABLE, code: 'POST_HEAD_MISSING', reasons: ['post HEAD unavailable'] };
  }
  if (base !== null && head !== null && head !== base) {
    return {
      ...baseOut,
      status: POST_ANCHOR_STATUS.HEAD_MOVED,
      code: 'HEAD_MOVED',
      reasons: [`HEAD moved after dispatch: ${base} -> ${head}`],
    };
  }
  return { ...baseOut, status: POST_ANCHOR_STATUS.CLEAN, code: null, reasons: [] };
}

/** True when the post anchor can be used as evidence at all. */
export function hasUsablePostAnchor(classification) {
  return classification?.post_anchor_present === true
    && classification?.status !== POST_ANCHOR_STATUS.UNREADABLE;
}
