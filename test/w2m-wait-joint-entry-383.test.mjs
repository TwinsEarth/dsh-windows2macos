/**
 * 3.8.3 `w2m_wait` joint entry: the result-binding preflight runs before the first relay poll.
 *
 * The service tests prove the topology rule; this file proves the tool actually calls
 * `prepareExecutionResults` from `execute()` and refuses before any status request. A fake
 * service is enough because the failure under test is on the preflight path.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { describe, it } from 'node:test';

import { registerWait } from '../src/plugin/tools/dispatch.mjs';
import { createArtifactRef } from '../src/util/artifact-ref.mjs';

function harness(fleetJointService) {
  const tools = new Map();
  const ctx = {
    tools: {
      register(definition) {
        tools.set(definition.name, definition);
        return definition;
      },
    },
  };
  const dir = mkdtempSync(join(tmpdir(), 'w2m-wait-joint-'));
  registerWait(ctx, {
    cfg: {
      rabbitUrl: 'http://127.0.0.1:8787',
      projectDir: process.cwd(),
      stateDir: dir,
      operatorToken: 'test-token',
    },
    defineTool: (definition) => definition,
    jsonOutput: (schema) => schema,
    fleetJointService,
  });
  return { dir, tools };
}

describe('3.8.3 w2m_wait joint entry', () => {
  it('consults the execution result binding before polling the relay', async () => {
    const calls = [];
    const { dir, tools } = harness({
      prepareExecutionResults(input) {
        calls.push(input);
        return {
          ok: false,
          code: 'JOINT_EXECUTION_RESULTS_TASK_NOT_BOUND',
          detail: { task_id: input.taskId, bound_task_ids: ['t_other'] },
        };
      },
    });
    try {
      await assert.rejects(
        tools.get('w2m_wait').execute({
          task_id: 't_unbound',
          joint_round_id: 'jr_wait_entry',
        }),
        (error) => {
          assert.equal(error.code, 'JOINT_EXECUTION_RESULTS_TASK_NOT_BOUND');
          assert.match(error.message, /JOINT_EXECUTION_RESULTS_REFUSED/);
          return true;
        },
      );
      assert.deepEqual(calls, [{ roundId: 'jr_wait_entry', taskId: 't_unbound' }]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('says result binding is unavailable instead of silently waiting without a round', async () => {
    const { dir, tools } = harness(null);
    try {
      await assert.rejects(
        tools.get('w2m_wait').execute({
          task_id: 't_unbound',
          joint_round_id: 'jr_wait_entry',
        }),
        (error) => {
          assert.equal(error.code, 'JOINT_EXECUTION_RESULTS_UNAVAILABLE');
          return true;
        },
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('locates a bound joint round when the caller waits without joint_round_id', async () => {
    const calls = [];
    const { dir, tools } = harness({
      findExecutionByTask(input) {
        calls.push({ located: input.taskId });
        return { ok: true, round_id: 'jr_auto_located' };
      },
      prepareExecutionResults(input) {
        calls.push(input);
        return { ok: true, round: {}, execution: { task_id: input.taskId, executing_machine_ids: ['m1'] } };
      },
      recordExecutionResults(input) {
        calls.push(input);
        return {
          ok: true,
          scoring_topology: { state: 'ready', result_complete: true, content_complete: false },
          execution: { result_complete: true, content_complete: false, results_recorded_at: 5 },
        };
      },
    });
    const previousFetch = globalThis.fetch;
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      headers: { get: () => null },
      arrayBuffer: async () =>
        Buffer.from(
          JSON.stringify({
            task: { task_id: 't_auto' },
            aggregate: {
              status: 'consistent',
              machines: [{ machine_id: 'm1', status: 'ok', outcome: 'ok', exit_code: 0 }],
            },
          }),
        ),
    });
    try {
      const value = JSON.parse(
        await tools.get('w2m_wait').execute({ task_id: 't_auto', wait_ms: 100, poll_ms: 25 }, {}),
      );
      assert.deepEqual(calls[0], { located: 't_auto' });
      assert.equal(calls[1].roundId, 'jr_auto_located');
      assert.equal(value.joint_results.round_id, 'jr_auto_located');
    } finally {
      globalThis.fetch = previousFetch;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('drops broadcast observer rows before binding execution results', async () => {
    const calls = [];
    const { dir, tools } = harness({
      prepareExecutionResults(input) {
        return {
          ok: true,
          round: {},
          execution: {
            task_id: input.taskId,
            executing_machine_ids: ['m_exec'],
          },
        };
      },
      recordExecutionResults(input) {
        calls.push(input);
        return {
          ok: true,
          scoring_topology: { state: 'ready', result_complete: true, content_complete: false },
          execution: { result_complete: true, content_complete: false, results_recorded_at: 9 },
        };
      },
    });
    const previousFetch = globalThis.fetch;
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      headers: { get: () => null },
      arrayBuffer: async () =>
        Buffer.from(
          JSON.stringify({
            task: { task_id: 't_observer' },
            aggregate: {
              status: 'consistent',
              machines: [
                { machine_id: 'm_exec', status: 'ok', outcome: 'ok', exit_code: 0 },
                { machine_id: 'm_offline_observer', status: 'ok', outcome: 'ok', exit_code: 0 },
              ],
            },
          }),
        ),
    });
    try {
      const value = JSON.parse(
        await tools.get('w2m_wait').execute(
          {
            task_id: 't_observer',
            joint_round_id: 'jr_wait_entry',
            wait_ms: 100,
            poll_ms: 25,
          },
          {},
        ),
      );
      assert.equal(calls.length, 1);
      assert.deepEqual(
        calls[0].results.map((row) => row.machine_id),
        ['m_exec'],
      );
      assert.equal(value.joint_results.ok, true);
    } finally {
      globalThis.fetch = previousFetch;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('forwards a raw stdout_ref from the relay result without inlining the body', async () => {
    const stdoutRef = createArtifactRef({
      taskId: 't_ref',
      machineId: 'm1',
      kind: 'stdout',
      relPath: 'sink/stdout.txt',
      cipherSha256: 'a'.repeat(64),
      cipherBytes: 4,
      plainBytes: 8,
    });
    assert.equal(stdoutRef.ok, true, JSON.stringify(stdoutRef));
    const calls = [];
    const { dir, tools } = harness({
      prepareExecutionResults(input) {
        return { ok: true, round: {}, execution: { task_id: input.taskId } };
      },
      recordExecutionResults(input) {
        calls.push(input);
        return {
          ok: true,
          scoring_topology: { state: 'ready', result_complete: true, content_complete: true },
          execution: { result_complete: true, content_complete: true, results_recorded_at: 7 },
        };
      },
    });
    const previousFetch = globalThis.fetch;
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      headers: { get: () => null },
      arrayBuffer: async () =>
        Buffer.from(
          JSON.stringify({
            task: { task_id: 't_ref' },
            aggregate: {
              status: 'consistent',
              machines: [
                {
                  machine_id: 'm1',
                  status: 'ok',
                  outcome: 'ok',
                  exit_code: 0,
                  envelope: {
                    stdout_sha256: 'a'.repeat(64),
                    stdout_bytes: 8,
                    stdout_ref: stdoutRef.ref,
                  },
                },
              ],
            },
          }),
        ),
    });
    try {
      const value = JSON.parse(
        await tools.get('w2m_wait').execute(
          {
            task_id: 't_ref',
            joint_round_id: 'jr_wait_entry',
            wait_ms: 100,
            poll_ms: 25,
          },
          {},
        ),
      );
      assert.equal(calls.length, 1);
      assert.equal(calls[0].results[0].stdout_ref.object_id, stdoutRef.ref.object_id);
      assert.equal(calls[0].results[0].stdout_ref.cipher.sha256, 'a'.repeat(64));
      assert.equal(Object.prototype.hasOwnProperty.call(calls[0].results[0], 'stdout_text'), false);
      assert.equal(value.joint_results.execution.content_complete, true);
    } finally {
      globalThis.fetch = previousFetch;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
