import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { POST_ANCHOR_STATUS, classifyPostAnchor, hasUsablePostAnchor } from '../src/util/anchor-drift.mjs';

const base = 'a'.repeat(40);
const moved = 'b'.repeat(40);
const pre = 'c'.repeat(40);

test('post anchor clean when HEAD still equals base', () => {
  const result = classifyPostAnchor({
    baseCommit: base,
    envelope: { head_commit: base, pre_tree_fingerprint: pre, post_tree_fingerprint: pre, fingerprint_error: null },
  });
  assert.equal(result.status, POST_ANCHOR_STATUS.CLEAN);
  assert.equal(result.worktree_changed, false);
  assert.equal(hasUsablePostAnchor(result), true);
});

test('post anchor reports a moved HEAD without hiding the change', () => {
  const result = classifyPostAnchor({
    baseCommit: base,
    envelope: { head_commit: moved, pre_tree_fingerprint: pre, post_tree_fingerprint: 'd'.repeat(40), fingerprint_error: null },
  });
  assert.equal(result.status, POST_ANCHOR_STATUS.HEAD_MOVED);
  assert.equal(result.code, 'HEAD_MOVED');
  assert.equal(result.worktree_changed, true);
  assert.deepEqual(result.reasons, [`HEAD moved after dispatch: ${base} -> ${moved}`]);
});

test('a missing post fingerprint is uncollected, never clean', () => {
  const result = classifyPostAnchor({
    baseCommit: base,
    envelope: { head_commit: base, pre_tree_fingerprint: pre, post_tree_fingerprint: null, fingerprint_error: null },
  });
  assert.equal(result.status, POST_ANCHOR_STATUS.UNCOLLECTED);
  assert.equal(result.post_anchor_present, false);
  assert.equal(hasUsablePostAnchor(result), false);
});

test('a fingerprint collection error is named, not folded into a fake match', () => {
  const result = classifyPostAnchor({
    baseCommit: base,
    envelope: { head_commit: base, pre_tree_fingerprint: pre, post_tree_fingerprint: null, fingerprint_error: 'ANCHOR_COLLECTION_FAILED' },
  });
  assert.equal(result.status, POST_ANCHOR_STATUS.UNCOLLECTED);
  assert.equal(result.code, 'ANCHOR_COLLECTION_FAILED');
  assert.match(result.reasons[0], /ANCHOR_COLLECTION_FAILED/);
});

test('a usable post anchor with an unreadable HEAD is explicitly unreadable', () => {
  const result = classifyPostAnchor({
    baseCommit: base,
    envelope: { head_commit: null, pre_tree_fingerprint: pre, post_tree_fingerprint: pre, fingerprint_error: null },
  });
  assert.equal(result.status, POST_ANCHOR_STATUS.UNREADABLE);
  assert.equal(result.code, 'POST_HEAD_MISSING');
  assert.equal(result.post_anchor_present, true);
  assert.equal(hasUsablePostAnchor(result), false);
});

test('no envelope is uncollected and does not crash the report', () => {
  const result = classifyPostAnchor({ baseCommit: base, envelope: null });
  assert.equal(result.status, POST_ANCHOR_STATUS.UNCOLLECTED);
  assert.equal(result.code, 'NO_ENVELOPE');
});
