/**
 * Relay-resident automatic merge worker (P0 follow-up).
 *
 * The standalone `bin/w2m-merge-worker.mjs` proved the loop, but it required an operator to keep a
 * second process alive on a machine that happened to have the repository. The relay already owns
 * the queue, the review gate and the logical branch head; this service lets the same process run
 * the loop when the operator points it at a repository mirror. The standalone CLI remains the
 * portable option.
 *
 * Configuration is explicit and disabled by default:
 *
 *   mergeWorker: {
 *     enabled: true,
 *     projectId: 'prj-...',
 *     repoDir: '/srv/w2m/mirror',
 *     branch: 'main',
 *     patchDir: '/srv/w2m/patches',
 *     testCommand: 'npm test',
 *     holder: 'relay-worker-1',
 *     intervalMs: 5000,
 *     maxItems: 1,
 *   }
 *
 * The loop is single-flight: one item at a time, one timer, and `stop()` waits for the in-flight
 * item instead of abandoning it. Every terminal outcome is written back through the relay queue.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { createLocalGitExecutor, createMergeWorker } from './merge-worker.mjs';

export const MERGE_WORKER_SERVICE_CODE = Object.freeze({
  DISABLED: 'MERGE_WORKER_DISABLED',
  BAD_CONFIG: 'MERGE_WORKER_BAD_CONFIG',
  PROJECT_REQUIRED: 'MERGE_WORKER_PROJECT_REQUIRED',
  REPO_REQUIRED: 'MERGE_WORKER_REPO_REQUIRED',
  PATCH_DIR_REQUIRED: 'MERGE_WORKER_PATCH_DIR_REQUIRED',
  HOLDER_REQUIRED: 'MERGE_WORKER_HOLDER_REQUIRED',
});

const DEFAULT_INTERVAL_MS = 5_000;
const DEFAULT_MAX_ITEMS = 1;
const DEFAULT_CLAIM_TTL_MS = 10 * 60_000;

function readPatch(patchDir, item) {
  const sha = String(item?.patch_sha256 ?? '');
  if (!/^[0-9a-f]{64}$/.test(sha)) return null;
  for (const extension of ['.patch', '.diff']) {
    const file = join(patchDir, sha + extension);
    if (!existsSync(file)) continue;
    const patch = readFileSync(file, 'utf8');
    if (patch.trim() !== '') return patch;
  }
  return null;
}

/**
 * @param {{
 *   state: object,
 *   config?: object,
 *   logger?: ((message: string) => void)|null,
 *   now?: () => number,
 * }} options
 */
export function createRelayMergeWorkerService({
  state,
  config = {},
  logger = null,
  now = Date.now,
  executorFactory = null,
  workerFactory = null,
} = {}) {
  if (state === null || typeof state !== 'object') {
    return { ok: false, code: MERGE_WORKER_SERVICE_CODE.BAD_CONFIG, detail: 'state is required' };
  }
  const enabled = config.enabled === true;
  const projectId = typeof config.projectId === 'string' ? config.projectId.trim() : '';
  const repoDir = typeof config.repoDir === 'string' ? config.repoDir.trim() : '';
  const branch = typeof config.branch === 'string' && config.branch.trim() !== '' ? config.branch.trim() : 'main';
  const patchDir = typeof config.patchDir === 'string' ? config.patchDir.trim() : '';
  const holder = typeof config.holder === 'string' && config.holder.trim() !== ''
    ? config.holder.trim()
    : `relay-merge-worker-${process.pid}`;
  const intervalMs = Number.isFinite(Number(config.intervalMs)) && Number(config.intervalMs) >= 250
    ? Math.floor(Number(config.intervalMs))
    : DEFAULT_INTERVAL_MS;
  const maxItems = Number.isInteger(Number(config.maxItems)) && Number(config.maxItems) > 0
    ? Math.min(10, Number(config.maxItems))
    : DEFAULT_MAX_ITEMS;
  const claimTtlMs = Number.isFinite(Number(config.claimTtlMs)) && Number(config.claimTtlMs) > 0
    ? Math.floor(Number(config.claimTtlMs))
    : DEFAULT_CLAIM_TTL_MS;
  const testCommand = typeof config.testCommand === 'string' ? config.testCommand.trim() : '';

  // A disabled service is a normal state, not a half-built one. Validate the rest only when the
  // operator asked for it, so a config file can carry `enabled: false` with empty fields.
  if (!enabled) {
    return {
      ok: true,
      enabled: false,
      code: MERGE_WORKER_SERVICE_CODE.DISABLED,
      start() { return { ok: true, started: false, reason: 'disabled' }; },
      stop() { return Promise.resolve({ ok: true, stopped: false, reason: 'disabled' }); },
      runOnce() { return Promise.resolve({ ok: true, status: 'disabled' }); },
      status() { return { enabled: false, running: false, state: 'disabled' }; },
    };
  }
  if (projectId === '') return { ok: false, code: MERGE_WORKER_SERVICE_CODE.PROJECT_REQUIRED };
  if (repoDir === '') return { ok: false, code: MERGE_WORKER_SERVICE_CODE.REPO_REQUIRED };
  if (patchDir === '') return { ok: false, code: MERGE_WORKER_SERVICE_CODE.PATCH_DIR_REQUIRED };

  const executorOptions = { repoDir, targetRef: `refs/heads/${branch}`, testCommand };
  const executor = typeof executorFactory === 'function'
    ? executorFactory(executorOptions)
    : createLocalGitExecutor(executorOptions);
  if (executor.ok !== true) {
    return { ok: false, code: executor.code ?? MERGE_WORKER_SERVICE_CODE.BAD_CONFIG, detail: executor };
  }

  const workerOptions = {
    holder,
    maxItems,
    metrics: state.metrics ?? null,
    now,
    next: () => {
      const items = state.refs.listQueue({ projectId, branch });
      const at = now();
      return items.find((item) => item?.state === 'queued'
        && (item.claimed_until_ms === undefined || item.claimed_until_ms <= at)
        && readPatch(patchDir, item) !== null) ?? null;
    },
    gate: (item) => {
      const gate = state.reviews.approvedFor({ projectId, sha256: item.patch_sha256 });
      return gate.ok === true
        ? { ok: true, required: gate.required === true, review_id: gate.review_id ?? null }
        : { ok: false, code: gate.code ?? 'REVIEW_REQUIRED', review_id: gate.review_id ?? null };
    },
    claim: (item) => {
      const claimed = state.refs.claim({ queueId: item.queue_id, holder, ttlMs: claimTtlMs });
      if (claimed.ok !== true) return claimed;
      return { ok: true, item: { ...claimed.item, patch: readPatch(patchDir, claimed.item ?? item) } };
    },
    apply: (item) => executor.apply({ ...item, patch: item.patch ?? readPatch(patchDir, item) }),
    runTests: testCommand === '' ? null : (item, applied) => executor.runTests(item, applied),
    promote: (item, applied) => executor.promote(item, applied),
    cleanup: (item, applied) => executor.cleanup(item, applied),
    complete: (item, outcome, fields) => state.refs.complete({
      queueId: item.queue_id,
      outcome,
      headCommit: fields.head_commit ?? null,
      conflictSha256: fields.conflict_sha256 ?? null,
      holder,
      evidence: fields.evidence ?? null,
    }),
  };
  const worker = typeof workerFactory === 'function'
    ? workerFactory(workerOptions)
    : createMergeWorker(workerOptions);
  if (worker.ok !== true) return worker;

  let running = false;
  let busy = false;
  let timer = null;
  let inflight = null;
  let lastResult = null;
  let startedAt = null;
  let stoppedAt = null;
  let runs = 0;
  let failures = 0;

  const log = (message) => {
    if (typeof logger === 'function') logger(message);
  };

  const runOnce = async () => {
    if (!running || busy) return lastResult ?? { ok: true, status: 'busy' };
    busy = true;
    const started = now();
    try {
      const result = await worker.runOne();
      runs += 1;
      lastResult = { ...result, at: new Date(now()).toISOString(), duration_ms: Math.max(0, now() - started) };
      if (result.ok !== true && result.status !== 'empty' && result.status !== 'busy' && result.status !== 'blocked') {
        failures += 1;
        log(`[w2m-rabbit] merge worker ${holder}: ${result.status} ${result.code ?? ''} ${result.detail ?? ''}`.trim());
      } else if (result.status === 'merged') {
        log(`[w2m-rabbit] merge worker ${holder}: merged ${result.queue_id}`);
      }
      return lastResult;
    } catch (error) {
      failures += 1;
      lastResult = {
        ok: false,
        status: 'failed',
        code: 'MERGE_WORKER_SERVICE_ERROR',
        detail: error instanceof Error ? error.message : String(error),
        at: new Date(now()).toISOString(),
        duration_ms: Math.max(0, now() - started),
      };
      log(`[w2m-rabbit] merge worker ${holder} crashed: ${lastResult.detail}`);
      return lastResult;
    } finally {
      busy = false;
    }
  };

  const schedule = () => {
    if (!running) return;
    timer = setTimeout(async () => {
      timer = null;
      await runOnce();
      if (running) schedule();
    }, intervalMs);
    timer.unref?.();
  };

  return {
    ok: true,
    enabled: true,
    holder,
    projectId,
    branch,
    repoDir,
    patchDir,
    intervalMs,
    maxItems,
    start() {
      if (running) return { ok: true, started: false, reason: 'already-running' };
      running = true;
      startedAt = new Date(now()).toISOString();
      stoppedAt = null;
      log(`[w2m-rabbit] merge worker ${holder} started project=${projectId} branch=${branch} interval=${intervalMs}ms`);
      // Run immediately, then settle into the interval. The first run is not awaited: `listen()`
      // must not block on a git worktree or a test suite.
      inflight = runOnce().finally(() => { inflight = null; });
      schedule();
      return { ok: true, started: true, holder, projectId, branch, intervalMs };
    },
    async stop() {
      if (!running) return { ok: true, stopped: false, reason: 'not-running' };
      running = false;
      if (timer !== null) clearTimeout(timer);
      timer = null;
      stoppedAt = new Date(now()).toISOString();
      if (inflight !== null) {
        try { await inflight; } catch { /* already recorded */ }
      }
      log(`[w2m-rabbit] merge worker ${holder} stopped`);
      return { ok: true, stopped: true, holder };
    },
    runOnce,
    status() {
      return {
        enabled: true,
        running,
        state: running ? 'running' : 'stopped',
        holder,
        project_id: projectId,
        branch,
        repo_dir: repoDir,
        patch_dir: patchDir,
        interval_ms: intervalMs,
        max_items: maxItems,
        started_at: startedAt,
        stopped_at: stoppedAt,
        runs,
        failures,
        busy,
        last_result: lastResult,
      };
    },
  };
}


