/**
 * The relay is a public task API, so it must not trust the tool-side tier check. This test
 * verifies that a complete tier survives into the task record and ledger summary shape, and that
 * a partial/invalid block is refused before any task is created.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { RabbitState } from '../src/relay/state.mjs';

function pairedState() {
  const state = new RabbitState();
  state.devices.set('m1', {
    machine_id: 'm1',
    machine_name: 'm1',
    platform: { os: 'linux', os_version: '1', arch: 'x64', shell: 'bash', shell_version: null },
    capabilities: { case_sensitive_fs: true, symlinks: true, exec_bit: true, python: null, npm: null, node: 'v20.0.0' },
    index: 0,
  });
  return state;
}

function create(state, over = {}) {
  return state.createTask({
    mode: 'replicate',
    command_argv: ['node', '--version'],
    task_tier: {
      importance: 'critical',
      merge_policy: 'manual_quality_gated',
      cost_mode: 'professional',
    },
    ...over,
  });
}

describe('relay task tier', () => {
  it('keeps a complete tier on the task and in the summary', () => {
    const state = pairedState();
    const events = [];
    state.onEvent((entry) => events.push(entry.event));
    const created = create(state);
    const task = state.getTask(created.task_id);
    assert.deepEqual(task.task_tier, {
      importance: 'critical',
      merge_policy: 'manual_quality_gated',
      cost_mode: 'professional',
    });
    assert.deepEqual(state.taskSummary(task).task_tier, task.task_tier);
    const mark = events.find((event) => event.type === 'task.created' && event.task_id === created.task_id);
    assert.ok(mark, 'an ordinary task must be broadcast with a task.created mark');
    assert.deepEqual(mark.task_tier, task.task_tier);
  });

  it('refuses a partial tier with a named relay code, before creating the task', () => {
    const state = new RabbitState();
    const before = state.tasks.size;
    assert.throws(
      () => create(state, { task_tier: { importance: 'critical' } }),
      (error) => {
        assert.equal(error.code, 'BAD_REQUEST');
        assert.equal(error.detail.task_tier_code, 'TASK_TIER_INCOMPLETE');
        return true;
      },
    );
    assert.equal(state.tasks.size, before, 'a refused tier must not leave a half-created task');
  });

  it('refuses an unknown tier value by field name', () => {
    const state = new RabbitState();
    assert.throws(
      () => create(state, {
        task_tier: {
          importance: 'critical',
          merge_policy: 'freeform',
          cost_mode: 'professional',
        },
      }),
      (error) => {
        assert.equal(error.code, 'BAD_REQUEST');
        assert.equal(error.detail.task_tier_code, 'TASK_TIER_FIELD_INVALID');
        assert.equal(error.detail.field, 'merge_policy');
        return true;
      },
    );
  });
});
