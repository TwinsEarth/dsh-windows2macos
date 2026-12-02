/**
 * 3.8.3 `w2m_run` entry: a joint round is consulted before anything reaches the relay.
 *
 * The service tests prove the topology rule; this file proves the tool actually calls it from
 * `execute()` and refuses before POSTing. A fake joint service is enough because the failure
 * under test happens on the preflight path, before `request()` is reached at all.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { describe, it } from 'node:test';

import { registerRun } from '../src/plugin/tools/dispatch.mjs';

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
  const dir = mkdtempSync(join(tmpdir(), 'w2m-run-joint-'));
  registerRun(ctx, {
    approvalGate: null,
    approvalQueue: null,
    cfg: {
      projectDir: process.cwd(),
      rabbitUrl: 'http://127.0.0.1:8787',
      stateDir: dir,
      operatorToken: 'test-token',
    },
    defineTool: (definition) => definition,
    jsonOutput: (schema) => schema,
    p2p: {},
    pluginVersion: '3.8.3',
    fleetJointService,
  });
  return { dir, tools };
}

describe('3.8.3 w2m_run joint entry', () => {
  it('consults the joint round before dispatch and refuses on its verdict', async () => {
    const calls = [];
    const { dir, tools } = harness({
      prepareExecution(input) {
        calls.push(input);
        return { ok: false, code: 'JOINT_EXECUTION_STEP_NOT_FOUND', detail: { command_hash: 'not-planned' } };
      },
    });
    try {
      await assert.rejects(
        tools.get('w2m_run').execute({
          command_argv: ['node', '--test'],
          mode: 'replicate',
          cwd_rel: '.',
          joint_round_id: 'jr_entry',
        }),
        (error) => {
          assert.equal(error.code, 'JOINT_EXECUTION_STEP_NOT_FOUND');
          assert.match(error.message, /JOINT_EXECUTION_REFUSED/);
          return true;
        },
      );
      assert.equal(calls.length, 1);
      assert.equal(calls[0].roundId, 'jr_entry');
      assert.deepEqual(calls[0].command_argv, ['node', '--test']);
      assert.equal(calls[0].mode, 'replicate');
      assert.equal(calls[0].cwd_rel, '.');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('says the joint service is unavailable instead of silently dispatching without a round', async () => {
    const { dir, tools } = harness(null);
    try {
      await assert.rejects(
        tools.get('w2m_run').execute({
          command_argv: ['node', '--test'],
          joint_round_id: 'jr_entry',
        }),
        (error) => {
          assert.equal(error.code, 'JOINT_EXECUTION_UNAVAILABLE');
          return true;
        },
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});