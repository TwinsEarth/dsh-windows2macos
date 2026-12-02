import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { createMergeWorker } from '../src/relay/merge-worker.mjs';
import { createMetrics } from '../src/relay/reliability-metrics.mjs';

const ITEM = {
  queue_id: 'mq-000001',
  project_id: 'prj-1',
  branch: 'main',
  patch_sha256: 'a'.repeat(64),
  base_commit: 'b'.repeat(40),
  patch: 'diff --git a/x b/x\n--- a/x\n+++ b/x\n@@\n-a\n+b\n',
};

function harness(overrides = {}) {
  const calls = [];
  let completeArgs = null;
  const worker = createMergeWorker({
    holder: 'm-worker',
    next: () => ITEM,
    gate: () => ({ ok: true }),
    claim: (item) => { calls.push(['claim', item.queue_id]); return { ok: true, item }; },
    apply: (item) => { calls.push(['apply', item.queue_id]); return { ok: true, worktree: '/tmp/wt', integration_head: 'c'.repeat(40) }; },
    runTests: (item) => { calls.push(['tests', item.queue_id]); return { ok: true, command: 'node --test', exit_code: 0 }; },
    promote: (item) => { calls.push(['promote', item.queue_id]); return { ok: true, head: 'c'.repeat(40) }; },
    cleanup: (item) => { calls.push(['cleanup', item.queue_id]); return { ok: true }; },
    complete: (item, outcome, fields) => {
      calls.push(['complete', outcome]);
      completeArgs = { item, outcome, fields };
      return { ok: true };
    },
    now: (() => { let t = 100; return () => { t += 5; return t; }; })(),
    ...overrides,
  });
  return { worker, calls, get completeArgs() { return completeArgs; } };
}

describe('automatic merge worker', () => {
  it('claims, applies, tests, promotes and writes merged evidence in order', async () => {
    const h = harness();
    const result = await h.worker.runOne();
    assert.equal(result.ok, true);
    assert.equal(result.status, 'merged');
    assert.deepEqual(h.calls.map((entry) => entry[0]), ['claim', 'apply', 'tests', 'promote', 'complete', 'cleanup']);
    assert.equal(h.completeArgs.outcome, 'merged');
    assert.equal(h.completeArgs.fields.head_commit, 'c'.repeat(40));
    assert.equal(h.completeArgs.fields.evidence.worker.outcome, 'merged');
    assert.equal(h.completeArgs.fields.evidence.worker.tests.ok, true);
  });

  it('records a conflict and never promotes the branch', async () => {
    const h = harness({
      apply: () => ({ ok: false, code: 'MERGE_CONFLICT', detail: { files: ['src/a.mjs'] }, conflict_sha256: 'd'.repeat(64) }),
    });
    const result = await h.worker.runOne();
    assert.equal(result.status, 'conflict');
    assert.equal(h.calls.some((entry) => entry[0] === 'promote'), false);
    assert.equal(h.completeArgs.outcome, 'conflict');
    assert.equal(h.completeArgs.fields.conflict_sha256, 'd'.repeat(64));
    assert.equal(h.completeArgs.fields.evidence.apply.code, 'MERGE_CONFLICT');
  });

  it('records a test failure and never promotes the branch', async () => {
    const h = harness({
      runTests: () => ({ ok: false, code: 'MERGE_TESTS_FAILED', command: 'node --test', exit_code: 1, stdout_tail: '1 failing' }),
    });
    const result = await h.worker.runOne();
    assert.equal(result.status, 'failed');
    assert.equal(h.calls.some((entry) => entry[0] === 'promote'), false);
    assert.equal(h.completeArgs.outcome, 'failed');
    assert.equal(h.completeArgs.fields.evidence.worker.tests.ok, false);
    assert.equal(h.completeArgs.fields.evidence.error.code, 'MERGE_TESTS_FAILED');
  });

  it('does not claim an item the review gate refuses', async () => {
    const h = harness({ gate: () => ({ ok: false, code: 'REVIEW_REQUIRED' }) });
    const result = await h.worker.runOne();
    assert.equal(result.ok, false);
    assert.equal(result.status, 'blocked');
    assert.equal(result.code, 'REVIEW_REQUIRED');
    assert.equal(h.calls.length, 0);
  });

  it('does not run a second worker on a claimed item', async () => {
    const h = harness({ claim: () => ({ ok: false, code: 'MERGE_ITEM_CLAIMED' }) });
    const result = await h.worker.runOne();
    assert.equal(result.status, 'busy');
    assert.equal(h.calls.some((entry) => entry[0] === 'apply'), false);
  });

  it('increments the P0 worker metrics once per terminal outcome', async () => {
    const metrics = createMetrics();
    const h = harness({ metrics });
    await h.worker.runOne();
    const snapshot = metrics.snapshot();
    const runs = Object.values(snapshot.counters.wm_merge_worker_runs_total);
    assert.equal(runs.length, 1);
    assert.equal(runs[0].labels.outcome, 'merged');
    assert.equal(runs[0].value, 1);
    assert.ok(Object.values(snapshot.histograms.wm_merge_worker_duration_ms).length === 1);
    assert.equal(Object.values(snapshot.counters.wm_merge_tests_total)[0].labels.outcome, 'passed');
    const rendered = metrics.renderPrometheus();
    assert.match(rendered, /^wm_merge_worker_runs_total\{outcome="merged"\} 1$/m);
    assert.match(rendered, /^wm_merge_worker_duration_ms_count\{outcome="merged"\} 1$/m);
    assert.match(rendered, /^wm_merge_tests_total\{outcome="passed"\} 1$/m);
  });

  it('refuses to construct without a holder and queue callbacks', () => {
    assert.equal(createMergeWorker({}).code, 'MERGE_WORKER_HOLDER_REQUIRED');
    assert.equal(createMergeWorker({ holder: 'm' }).code, 'MERGE_WORKER_QUEUE_REQUIRED');
  });
});
