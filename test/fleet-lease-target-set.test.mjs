/**
 * v3.9.3 regression: a dispatch's lease set comes from the explicit target set, not from the whole
 * relay device table.
 *
 * # The defects these tests pin
 *
 * 1. A replicate dispatch that named four fleet machines produced 280 leases: the relay's entire
 *    paired table (6 done, 262 expired, 12 refused), and observers mixed in machines that belong to
 *    other fleets on the shared relay (`tencent-relay`, `vultr-relay`, `zzprobe`).
 * 2. The client-side resolver must intersect the explicit ids with the local roster, refuse a named
 *    machine that the roster does not know, and never silently expand a named set to the relay table.
 *
 * The relay already narrows through `targetsFor` when `target_machines` is supplied; this file pins
 * that behaviour on a table polluted with foreign devices, and pins the pure resolver the dispatch
 * gate runs before POSTing the task.
 *
 * Run: `node --test --test-force-exit --test-concurrency=1 test/fleet-lease-target-set.test.mjs`
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { RabbitState } from '../src/relay/state.mjs';
import {
  TARGET_SET_REFUSAL,
  collectExplicitTargetIds,
  resolveTargetSet,
} from '../src/plugin/fleet-target.mjs';

const ARGV = ['node', '--test'];
const TASK_BODY = {
  mode: 'replicate',
  command_argv: ARGV,
  cwd_rel: '.',
  index_total: 1,
  timeout_ms: 300_000,
  write: false,
  base_commit: 'c0ffee1',
  base_tree: 'tree-abc',
  requirements: {},
  compare_policy: { strip_ansi: true, normalize_crlf: true },
  halt: 'never',
  created_by: 'test',
};

const FLEET = ['mac-mini', 'windows-hsd', 'windows-tofuture', 'windows-im2a'];
const FOREIGN = ['tencent-relay', 'vultr-relay', 'zzprobe'];

function bootState() {
  const state = new RabbitState({ now: () => Date.parse('2026-10-07T12:00:00Z') });
  for (const id of FLEET) {
    state.pair({ pairing_code: state.createPairingCode(), machine_id: id, machine_name: id });
  }
  // Foreign devices the shared relay happens to know about: other fleets' machines, probes, relays.
  for (const id of FOREIGN) {
    state.devices.set(id, {
      machine_id: id,
      machine_name: id,
      online: true,
      platform: {},
      caps: {},
      last_seen_at_ms: state.nowMs(),
    });
  }
  // A fat table, mirroring the 280-device evidence: extra foreign probes with no lease of their own.
  for (let i = 0; i < 277; i += 1) {
    const id = `probe-${i}`;
    state.devices.set(id, {
      machine_id: id,
      machine_name: id,
      online: true,
      platform: {},
      caps: {},
      last_seen_at_ms: state.nowMs(),
    });
  }
  return state;
}

function leaseIds(task) {
  return [...task.leases.keys()].sort();
}

describe('collectExplicitTargetIds', () => {
  it('merges the four named sources, de-duplicates, and keeps first-occurrence order', () => {
    const ids = collectExplicitTargetIds({
      targetMachines: ['mac-mini', 'windows-hsd', 'mac-mini'],
      assignee: 'windows-hsd',
      executorMachineId: 'windows-tofuture',
      selectionMachineId: 'windows-im2a',
    });
    assert.deepEqual(ids, ['mac-mini', 'windows-hsd', 'windows-tofuture', 'windows-im2a']);
  });

  it('ignores blanks, non-strings and absent fields', () => {
    assert.deepEqual(collectExplicitTargetIds({ targetMachines: ['  ', 'mac-mini'], assignee: null }), ['mac-mini']);
    assert.deepEqual(collectExplicitTargetIds(), []);
  });
});

describe('resolveTargetSet against the roster', () => {
  const roster = FLEET.map((machine_id) => ({ machine_id }));

  it('intersects the explicit ids with the roster', () => {
    const res = resolveTargetSet({ explicitIds: FLEET, rosterMachines: roster, rosterReadable: true });
    assert.equal(res.ok, true);
    assert.equal(res.relayDefault, false);
    assert.deepEqual(res.targetIds, FLEET);
    assert.deepEqual(res.unknownIds, []);
  });

  it('refuses a named machine that is not in this fleet roster', () => {
    const res = resolveTargetSet({ explicitIds: ['mac-mini', 'zzprobe'], rosterMachines: roster, rosterReadable: true });
    assert.equal(res.ok, false);
    assert.equal(res.code, TARGET_SET_REFUSAL.TARGET_NOT_IN_ROSTER);
    assert.deepEqual(res.unknownIds, ['zzprobe']);
    assert.deepEqual(res.targetIds, ['mac-mini']);
  });

  it('refuses an empty named set by default; the fleet-wide default needs an explicit opt-in', () => {
    const refused = resolveTargetSet({ explicitIds: [], rosterMachines: roster, rosterReadable: true });
    assert.equal(refused.ok, false);
    assert.equal(refused.code, TARGET_SET_REFUSAL.TARGET_SET_REQUIRED);

    const optedIn = resolveTargetSet({ explicitIds: [], rosterMachines: roster, rosterReadable: true, allowFleetDefault: true });
    assert.equal(optedIn.ok, true);
    assert.equal(optedIn.relayDefault, true);
    assert.equal(optedIn.fleetDefaultUsed, true);
  });

  it('refuses when no target is named and the roster could not be read; the roster gap never fail-open', () => {
    const refused = resolveTargetSet({ explicitIds: [], rosterMachines: null, rosterReadable: false });
    assert.equal(refused.ok, false);
    assert.equal(refused.code, TARGET_SET_REFUSAL.TARGET_SET_REQUIRED);
  });

  it('pass explicit ids through when the roster could not be read, and marks the best-effort posture', () => {
    const res = resolveTargetSet({ explicitIds: ['mac-mini'], rosterMachines: null, rosterReadable: false });
    assert.equal(res.ok, true);
    assert.equal(res.rosterUnavailable, true);
    assert.deepEqual(res.targetIds, ['mac-mini']);
  });
});

describe('relay lease set for an explicit replicate dispatch', () => {
  it('books leases only for the named fleet machines, never the foreign table', () => {
    const state = bootState();
    const created = state.createTask({ ...TASK_BODY, target_machines: FLEET });
    const task = state.getTask(created.task_id);

    assert.equal(task.leases.size, FLEET.length, 'one lease per named machine, no foreign device');
    assert.deepEqual(leaseIds(task), [...FLEET].sort());
    for (const foreign of [...FOREIGN, ...Array.from({ length: 277 }, (_, i) => `probe-${i}`)]) {
      assert.equal(task.leases.has(foreign), false, `${foreign} must not hold a lease`);
    }
  });

  it('an assignee narrows the named set to that one machine', () => {
    const state = bootState();
    const created = state.createTask({ ...TASK_BODY, target_machines: FLEET, assignee: 'windows-hsd' });
    const task = state.getTask(created.task_id);
    assert.equal(task.leases.size, 1);
    assert.deepEqual(leaseIds(task), ['windows-hsd']);
  });
});

describe('relay broadcast observer set', () => {
  it('pins the target list to the executor when no explicit targets were sent, so observers never leak to the table', () => {
    const state = bootState();
    const created = state.createTask({
      ...TASK_BODY,
      mode: 'broadcast',
      executor_machine_id: 'mac-mini',
    });
    const task = state.getTask(created.task_id);
    assert.equal(task.leases.size, 1, 'the executor holds the only lease; no observer lease for foreign devices');
    assert.deepEqual(leaseIds(task), ['mac-mini']);
    const executorLease = task.leases.get('mac-mini');
    assert.notEqual(executorLease.state, 'observing');
  });
});
