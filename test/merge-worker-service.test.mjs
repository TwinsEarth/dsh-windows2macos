import assert from 'node:assert/strict';
import test from 'node:test';
import { createRelayMergeWorkerService } from '../src/relay/merge-worker-service.mjs';

function fakeState(queue = []) {
  const state = {
    metrics: null,
    refs: {
      listQueue: () => queue,
      claim: () => ({ ok: false, code: 'MERGE_ITEM_CLAIMED' }),
      complete: () => ({ ok: true }),
    },
    reviews: {
      approvedFor: () => ({ ok: true }),
    },
  };
  return state;
}

test('a disabled merge worker service is a normal, non-running state', async () => {
  const service = createRelayMergeWorkerService({ state: fakeState(), config: {} });
  assert.equal(service.ok, true);
  assert.equal(service.enabled, false);
  assert.equal(service.status().state, 'disabled');
  assert.deepEqual(await service.start(), { ok: true, started: false, reason: 'disabled' });
  assert.deepEqual(await service.runOnce(), { ok: true, status: 'disabled' });
  assert.deepEqual(await service.stop(), { ok: true, stopped: false, reason: 'disabled' });
});

test('enabled configuration refuses incomplete coordinates instead of starting half a worker', () => {
  const base = { enabled: true, repoDir: 'C:/repo', patchDir: 'C:/patches' };
  for (const missing of ['projectId', 'repoDir', 'patchDir']) {
    const config = { ...base, [missing]: '' };
    const service = createRelayMergeWorkerService({ state: fakeState(), config });
    assert.equal(service.ok, false);
    assert.match(service.code, /MERGE_WORKER_(PROJECT|REPO|PATCH_DIR)_REQUIRED/);
  }
});

test('start runs once immediately, then stop waits for the in-flight pass', async () => {
  const state = fakeState();
  const service = createRelayMergeWorkerService({
    state,
    config: {
      enabled: true,
      projectId: 'prj-1',
      repoDir: 'C:/repo',
      patchDir: 'C:/patches',
      intervalMs: 60_000,
    },
  });
  assert.equal(service.ok, true);
  const started = service.start();
  assert.equal(started.ok, true);
  assert.equal(started.started, true);
  assert.equal(service.status().running, true);
  const stopped = await service.stop();
  assert.equal(stopped.stopped, true);
  const status = service.status();
  assert.equal(status.running, false);
  assert.equal(status.runs, 1);
  assert.equal(status.last_result.status, 'empty');
});

test('the service records a merged result through the worker and keeps its last status', async () => {
  const merged = [];
  const service = createRelayMergeWorkerService({
    state: fakeState(),
    config: {
      enabled: true,
      projectId: 'prj-1',
      repoDir: 'C:/repo',
      patchDir: 'C:/patches',
      intervalMs: 60_000,
      holder: 'relay-worker-test',
    },
    workerFactory: () => ({
      ok: true,
      runOne: async () => {
        merged.push('run');
        return { ok: true, status: 'merged', queue_id: 'q-1', head_commit: 'abc123' };
      },
    }),
  });
  assert.equal(service.ok, true);
  service.start();
  await service.stop();
  assert.deepEqual(merged, ['run']);
  const status = service.status();
  assert.equal(status.runs, 1);
  assert.equal(status.failures, 0);
  assert.equal(status.last_result.status, 'merged');
  assert.equal(status.last_result.queue_id, 'q-1');
  assert.equal(status.last_result.head_commit, 'abc123');
});

test('a throwing worker becomes a recorded service failure, not an unhandled rejection', async () => {
  const service = createRelayMergeWorkerService({
    state: fakeState(),
    config: {
      enabled: true,
      projectId: 'prj-1',
      repoDir: 'C:/repo',
      patchDir: 'C:/patches',
      intervalMs: 60_000,
    },
    workerFactory: () => ({ ok: true, runOne: async () => { throw new Error('boom'); } }),
  });
  service.start();
  await service.stop();
  const status = service.status();
  assert.equal(status.runs, 0);
  assert.equal(status.failures, 1);
  assert.equal(status.last_result.code, 'MERGE_WORKER_SERVICE_ERROR');
  assert.equal(status.last_result.detail, 'boom');
});

test('start is idempotent and a stopped service can be started again', async () => {
  const service = createRelayMergeWorkerService({
    state: fakeState(),
    config: {
      enabled: true,
      projectId: 'prj-1',
      repoDir: 'C:/repo',
      patchDir: 'C:/patches',
      intervalMs: 60_000,
    },
  });
  assert.equal(service.start().started, true);
  assert.deepEqual(service.start(), { ok: true, started: false, reason: 'already-running' });
  await service.stop();
  assert.deepEqual(service.start().started, true);
  await service.stop();
});
