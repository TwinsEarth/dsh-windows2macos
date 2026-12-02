/**
 * Automatic merge worker (P0).
 *
 * The relay already owns the queue, the branch CAS and the review gate; the machine already owns
 * worktrees, patch application and tests. What was missing is the loop that joins them:
 *
 *   claim -> apply in an integration worktree -> run tests -> CAS the branch -> write evidence
 *
 * The loop is deliberately a pure orchestration object over injected callbacks. That keeps the
 * ordering testable without a live relay, a real git repository or a test runner, while
 * `createLocalGitExecutor` supplies the real git/test implementation used by the CLI.
 *
 * Every terminal outcome is written back through `complete`, including conflicts and test
 * failures. A worker that applies a patch and then dies silently is the exact failure this module
 * exists to make impossible.
 */
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';

import { abortMerge, advanceTarget, mergePatches } from './merge-engine.mjs';

export const MERGE_WORKER_CODE = Object.freeze({
  QUEUE_REQUIRED: 'MERGE_WORKER_QUEUE_REQUIRED',
  HOLDER_REQUIRED: 'MERGE_WORKER_HOLDER_REQUIRED',
  APPLY_REQUIRED: 'MERGE_WORKER_APPLY_REQUIRED',
  COMPLETE_REQUIRED: 'MERGE_WORKER_COMPLETE_REQUIRED',
  PROMOTE_REQUIRED: 'MERGE_WORKER_PROMOTE_REQUIRED',
  INTERNAL_ERROR: 'MERGE_WORKER_INTERNAL_ERROR',
});

const MESSAGE = (error) => (error instanceof Error ? error.message : String(error));

function tail(text, limit = 8 * 1024) {
  const value = typeof text === 'string' ? text : '';
  return value.length <= limit ? value : value.slice(value.length - limit);
}

function duration(started, now) {
  return Math.max(0, Math.round(now() - started));
}

function classifyApplyFailure(applied) {
  return applied?.code === 'MERGE_CONFLICT' ? 'conflict' : 'failed';
}

/**
 * @param {{
 *   holder: string,
 *   next: () => Promise<object|null>|object|null,
 *   claim: (item: object) => Promise<object>|object,
 *   release?: (item: object) => Promise<object>|object,
 *   gate?: (item: object) => Promise<object>|object,
 *   apply: (item: object) => Promise<object>|object,
 *   runTests?: (item: object, applied: object) => Promise<object>|object,
 *   promote: (item: object, applied: object) => Promise<object>|object,
 *   cleanup?: (item: object, applied: object|null) => Promise<object>|object,
 *   complete: (item: object, outcome: string, fields: object) => Promise<object>|object,
 *   metrics?: {inc: Function, observe: Function},
 *   now?: () => number,
 *   maxItems?: number,
 * }} options
 */
export function createMergeWorker(options = {}) {
  if (typeof options.holder !== 'string' || options.holder.trim() === '') {
    return { ok: false, code: MERGE_WORKER_CODE.HOLDER_REQUIRED };
  }
  if (typeof options.next !== 'function') return { ok: false, code: MERGE_WORKER_CODE.QUEUE_REQUIRED };
  if (typeof options.claim !== 'function') return { ok: false, code: MERGE_WORKER_CODE.QUEUE_REQUIRED };
  if (typeof options.apply !== 'function') return { ok: false, code: MERGE_WORKER_CODE.APPLY_REQUIRED };
  if (typeof options.promote !== 'function') return { ok: false, code: MERGE_WORKER_CODE.PROMOTE_REQUIRED };
  if (typeof options.complete !== 'function') return { ok: false, code: MERGE_WORKER_CODE.COMPLETE_REQUIRED };
  const holder = options.holder;
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const maxItems = Number.isInteger(options.maxItems) && options.maxItems > 0 ? options.maxItems : 1;
  const metrics = options.metrics ?? null;
  const inc = (name, labels) => { try { metrics?.inc?.(name, labels); } catch { /* metrics never decide a merge */ } };
  const observe = (name, labels, value) => { try { metrics?.observe?.(name, labels, value); } catch { /* metrics never decide a merge */ } };

  const finish = async (item, outcome, fields, started, tests = null) => {
    const evidence = {
      worker: {
        holder,
        outcome,
        duration_ms: duration(started, now),
        tests: tests === null ? null : { ok: tests.ok === true, skipped: tests.skipped === true, exit_code: tests.exit_code ?? null, command: tests.command ?? null },
      },
      ...(fields.evidence ?? {}),
    };
    if (tests !== null && tests.stdout_tail !== undefined) evidence.worker.tests.stdout_tail = tail(tests.stdout_tail);
    if (tests !== null && tests.stderr_tail !== undefined) evidence.worker.tests.stderr_tail = tail(tests.stderr_tail);
    const written = await options.complete(item, outcome, { ...fields, evidence });
    inc('wm_merge_worker_runs_total', { outcome });
    observe('wm_merge_worker_duration_ms', { outcome }, evidence.worker.duration_ms);
    if (tests !== null && tests.skipped !== true) inc('wm_merge_tests_total', { outcome: tests.ok === true ? 'passed' : 'failed' });
    if (outcome === 'merged') inc('wm_merge_merged_total');
    if (outcome === 'conflict') inc('wm_merge_conflict_total');
    return {
      ok: outcomeOk(outcome) && written?.ok !== false,
      status: written?.ok === false ? 'complete_failed' : outcome,
      queue_id: item?.queue_id ?? null,
      head_commit: fields.head_commit ?? null,
      evidence,
      complete: written,
    };
  };

  const runOne = async () => {
    const pending = await options.next();
    if (pending === null || pending === undefined) return { ok: true, status: 'empty' };
    if (options.gate) {
      const gate = await options.gate(pending);
      if (gate?.ok !== true) {
        return { ok: false, status: 'blocked', queue_id: pending.queue_id ?? null, code: gate?.code ?? 'REVIEW_REQUIRED', gate };
      }
    }
    const claimed = await options.claim(pending);
    if (claimed?.ok !== true) {
      return { ok: false, status: 'busy', queue_id: pending.queue_id ?? null, code: claimed?.code ?? 'MERGE_ITEM_CLAIMED', claim: claimed ?? null };
    }
    const item = claimed.item ?? pending;
    const started = now();
    let applied = null;
    let tests = null;
    try {
      applied = await options.apply(item);
      if (applied?.ok !== true) {
        const outcome = classifyApplyFailure(applied);
        return await finish(item, outcome, {
          head_commit: null,
          conflict_sha256: applied?.conflict_sha256 ?? null,
          evidence: { apply: applied ?? null, error: { code: applied?.code ?? 'MERGE_APPLY_FAILED' } },
        }, started);
      }
      if (options.runTests) {
        tests = await options.runTests(item, applied);
        if (tests?.ok !== true) {
          return await finish(item, 'failed', {
            head_commit: null,
            evidence: { apply: { integration_head: applied.integration_head ?? null }, error: { code: tests?.code ?? 'MERGE_TESTS_FAILED' } },
          }, started, tests);
        }
      }
      const promoted = await options.promote(item, applied);
      if (promoted?.ok !== true) {
        return await finish(item, 'failed', {
          head_commit: null,
          evidence: { apply: { integration_head: applied.integration_head ?? null }, promote: promoted ?? null, error: { code: promoted?.code ?? 'MERGE_PROMOTE_FAILED' } },
        }, started, tests);
      }
      return await finish(item, 'merged', {
        head_commit: promoted.head ?? applied.integration_head ?? null,
        evidence: {
          apply: { integration_head: applied.integration_head ?? null, applied: applied.applied ?? [] },
          promote: promoted,
          review: options.reviewEvidence ?? null,
        },
      }, started, tests);
    } catch (error) {
      try {
        return await finish(item, 'failed', {
          head_commit: null,
          evidence: { error: { code: MERGE_WORKER_CODE.INTERNAL_ERROR, message: MESSAGE(error) } },
        }, started, tests);
      } catch {
        return { ok: false, status: 'failed', queue_id: item?.queue_id ?? null, code: MERGE_WORKER_CODE.INTERNAL_ERROR, detail: MESSAGE(error) };
      }
    } finally {
      try { await options.cleanup?.(item, applied); } catch { /* cleanup never changes the recorded outcome */ }
    }
  };

  return {
    ok: true,
    holder,
    runOne,
    async run() {
      const results = [];
      for (let index = 0; index < maxItems; index += 1) {
        const result = await runOne();
        results.push(result);
        if (result.status === 'empty' || result.status === 'blocked' || result.status === 'busy' || result.status === 'failed') break;
      }
      return { ok: results.every((entry) => entry.ok === true || entry.status === 'empty'), results };
    },
  };
}

function outcomeOk(outcome) {
  return outcome === 'merged';
}

/**
 * Real git/test executor for the worker.
 *
 * `apply` only builds an integration worktree. `promote` is a separate CAS on the target ref, and
 * cleanup always runs, so a failed test never leaves a branch advanced or a worktree behind.
 */
export function createLocalGitExecutor(options = {}) {
  const repoDir = typeof options.repoDir === 'string' ? options.repoDir : '';
  const targetRef = typeof options.targetRef === 'string' ? options.targetRef : '';
  if (repoDir === '') return { ok: false, code: 'MERGE_REPO_REQUIRED' };
  if (!/^refs\/heads\/[\w./-]+$/.test(targetRef)) return { ok: false, code: 'MERGE_TARGET_INVALID' };
  const runGit = typeof options.runGit === 'function' ? options.runGit : undefined;
  const testCommand = typeof options.testCommand === 'string' ? options.testCommand.trim() : '';
  const testTimeoutMs = Number.isInteger(options.testTimeoutMs) && options.testTimeoutMs > 0 ? options.testTimeoutMs : 300_000;
  const now = typeof options.now === 'function' ? options.now : () => Date.now();

  return {
    ok: true,
    repoDir,
    targetRef,
    apply(item) {
      if (typeof item?.patch !== 'string' || item.patch.trim() === '') {
        return { ok: false, code: 'MERGE_PATCH_REQUIRED', detail: { queue_id: item?.queue_id ?? null } };
      }
      const merged = mergePatches({
        repoDir,
        baseCommit: item.base_commit,
        patches: [{ step_id: String(item.queue_id ?? 'queue'), patch: item.patch, machine_id: item.requested_by ?? null }],
        ...(runGit === undefined ? {} : { runGit }),
      });
      if (merged.ok !== true) {
        return {
          ...merged,
          conflict_sha256: merged.code === 'MERGE_CONFLICT'
            ? conflictEvidenceSha(item, merged.detail)
            : null,
        };
      }
      return { ok: true, worktree: merged.worktree, integration_head: merged.integration_head, applied: merged.applied };
    },
    runTests(item, applied) {
      if (testCommand === '') return { ok: true, skipped: true, command: null, exit_code: null };
      if (typeof applied?.worktree !== 'string' || applied.worktree === '') {
        return { ok: false, code: 'MERGE_WORKTREE_MISSING', command: testCommand };
      }
      const started = now();
      const windows = process.platform === 'win32';
      const command = windows ? (process.env.ComSpec || 'cmd.exe') : '/bin/sh';
      const argv = windows ? ['/d', '/s', '/c', testCommand] : ['-c', testCommand];
      const result = spawnSync(command, argv, {
        cwd: applied.worktree,
        encoding: 'utf8',
        timeout: testTimeoutMs,
        maxBuffer: 16 * 1024 * 1024,
        windowsHide: true,
        env: { ...process.env },
      });
      return {
        ok: result.status === 0,
        code: result.status === 0 ? null : 'MERGE_TESTS_FAILED',
        command: testCommand,
        exit_code: result.status,
        duration_ms: Math.max(0, Math.round(now() - started)),
        stdout_tail: tail(result.stdout),
        stderr_tail: tail(result.stderr ?? result.error?.message ?? ''),
      };
    },
    promote(item, applied) {
      const rollbackRef = 'refs/w2m/rollback/' + String(item.queue_id ?? 'queue').replace(/[^A-Za-z0-9_-]/g, '_');
      return advanceTarget({
        repoDir,
        targetRef,
        expectedOld: item.base_commit,
        newCommit: applied.integration_head,
        rollbackRef,
        ...(runGit === undefined ? {} : { runGit }),
      });
    },
    cleanup(item, applied) {
      if (typeof applied?.worktree === 'string' && applied.worktree !== '') {
        return abortMerge({ repoDir, worktree: applied.worktree, ...(runGit === undefined ? {} : { runGit }) });
      }
      return { ok: true, skipped: true };
    },
  };
}

/** Deterministic evidence id for a conflict; the relay only accepts 64 lowercase hex. */
function conflictEvidenceSha(item, detail) {
  // The same conflict on the same queue item must name the same evidence, so this is a hash of
  // stable fields rather than a timestamp.
  return createHash('sha256')
    .update(`${item.queue_id}\u0000${item.patch_sha256}\u0000${JSON.stringify(detail ?? null)}`, 'utf8')
    .digest('hex');
}

