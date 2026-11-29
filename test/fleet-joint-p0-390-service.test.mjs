/** 3.9.0 P0 service-layer coverage: analyze tree and close-time gate. */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { createFleetJointService } from '../src/plugin/fleet-joint/service.mjs';
import { createFleetJointStore } from '../src/plugin/fleet-joint/store.mjs';
import { addProposal, normalizeProposal } from '../src/plugin/fleet-joint/protocol.mjs';
import { createArtifactRef } from '../src/util/artifact-ref.mjs';

const MACHINES = [
  { machine_id: 'm1', name: 'ToFuture' },
  { machine_id: 'm2', name: 'macmini' },
  { machine_id: 'm3', name: 'IM2A' },
  { machine_id: 'm4', name: 'HSD' },
];

function serviceAt(nowRef, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'fleet-joint-p0-'));
  const store = createFleetJointStore({ stateDir: dir });
  const bus = {
    state: () => ({ ready: true, has_on_message: true, reason: null }),
    attach: () => ({ ok: true }),
    detach: () => ({ ok: true }),
    broadcast: async ({ peers }) => ({ ok: true, sent: peers, failed: [] }),
  };
  const service = createFleetJointService({
    store,
    machineId: 'm1',
    machineName: 'ToFuture',
    bus,
    now: () => nowRef.value,
    approvalGateFn: options.approvalGateFn,
  });
  return { dir, service, bus };
}

describe('3.9.0 service P0', () => {
  it('analyze accepts task_tree metadata and keeps old steps_json working', async () => {
    const nowRef = { value: 1_000 };
    const { dir, service } = serviceAt(nowRef);
    try {
      const opened = await service.open({
        mode: 'planA',
        task: { title: 'tree service', brief: 'x' },
        participants: MACHINES,
      });
      assert.equal(opened.ok, true, JSON.stringify(opened));
      const analyzed = service.analyze({
        roundId: opened.round.round_id,
        analysis: { summary: 'x', approach: 'x', risks: [], workstreams: [] },
        task_tree: {
          tier: 'P0',
          importance: 'critical',
          merge_policy: 'score-fuse',
          budget_hint: { tokens: 1000 },
          nodes: [
            {
              task_id: 't1',
              steps: [
                { step_id: 's1', machine_id: 'm1', command_argv: ['git', 'status'] },
                { step_id: 's2', machine_id: 'm2', command_argv: ['node', '--test'] },
              ],
            },
          ],
        },
        base_commit: 'abc',
      });
      assert.equal(analyzed.ok, true, JSON.stringify(analyzed));
      assert.equal(analyzed.round.tier, 'P0');
      assert.equal(analyzed.round.importance, 'critical');
      assert.equal(analyzed.round.merge_policy, 'score-fuse');
      assert.equal(analyzed.round.task_tree.length, 3);
      assert.equal(analyzed.round.steps[0].tier, 'P0');

      const opened2 = await service.open({
        mode: 'planA',
        task: { title: 'old steps', brief: 'x' },
        participants: MACHINES,
      });
      assert.equal(opened2.ok, true);
      const old = service.analyze({
        roundId: opened2.round.round_id,
        analysis: { summary: 'x', approach: 'x', risks: [], workstreams: [] },
        steps: [{ step_id: 's1', machine_id: 'm1', command_argv: ['git', 'status'] }],
      });
      assert.equal(old.ok, true, JSON.stringify(old));
      assert.equal(old.round.tier, null);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('close_proposals applies consistent gate and skips score collection', async () => {
    const nowRef = { value: 1_000 };
    const { dir, service } = serviceAt(nowRef);
    try {
      const opened = await service.open({
        mode: 'planB',
        task: { title: 'consistent', brief: 'x', priority: 'high' },
        participants: MACHINES,
        collab_mode: 'tycoon',
      });
      assert.equal(opened.ok, true, JSON.stringify(opened));
      // Seed proposals without going through the network; the close path is what is under test.
      const store = service.store;
      const loaded = store.loadRound(opened.round.round_id);
      assert.equal(loaded.ok, true);
      let round = loaded.round;
      for (const [machineId, body] of [
        ['m2', '## Overview\nsame'],
        ['m3', '## Overview\nsame'],
      ]) {
        const normalized = normalizeProposal({ round_id: round.round_id, machine_id: machineId, text: body, now: 1_500 });
        assert.equal(normalized.ok, true);
        const added = addProposal({ round, proposal: normalized.proposal, now: 1_500 });
        assert.equal(added.ok, true);
        round = added.round;
      }
      assert.equal(store.saveRound(round).ok, true);
      nowRef.value = 3_000;
      const closed = await service.closeProposals({
        roundId: round.round_id,
        force: true,
        gate_state: 'consistent',
      });
      assert.equal(closed.ok, true, JSON.stringify(closed));
      assert.equal(closed.scoring_skipped, true);
      assert.equal(closed.round.status, 'tallied');
      assert.equal(closed.round.tally.skipped_scoring, true);
      assert.equal(closed.round.final_plan.text.includes('same'), true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('records partial without opening scoring or dropping the round', async () => {
    const nowRef = { value: 1_000 };
    const { dir, service } = serviceAt(nowRef);
    try {
      const opened = await service.open({
        mode: 'planB',
        task: { title: 'partial', brief: 'x', priority: 'high' },
        participants: MACHINES,
        collab_mode: 'tycoon',
      });
      assert.equal(opened.ok, true, JSON.stringify(opened));
      let round = service.store.loadRound(opened.round.round_id).round;
      const normalized = normalizeProposal({
        round_id: round.round_id,
        machine_id: 'm2',
        text: '## Overview\npartly available',
        now: 1_500,
      });
      assert.equal(normalized.ok, true);
      const added = addProposal({ round, proposal: normalized.proposal, now: 1_500 });
      assert.equal(added.ok, true, JSON.stringify(added));
      round = added.round;
      assert.equal(service.store.saveRound(round).ok, true);
      nowRef.value = 3_000;
      const closed = await service.closeProposals({
        roundId: round.round_id,
        force: true,
        gate_state: 'partial',
      });
      assert.equal(closed.ok, false);
      assert.equal(closed.code, 'JOINT_SIX_STATE_PARTIAL');
      assert.equal(closed.gate.action, 'record');
      assert.equal(closed.gate.requires_more_results, true);
      const reloaded = service.store.loadRound(round.round_id);
      assert.equal(reloaded.ok, true);
      assert.equal(reloaded.round.six_state, 'partial');
      assert.equal(reloaded.round.six_state_gate.requires_more_results, true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('records a terminal non-six verdict without opening scoring', async () => {
    const nowRef = { value: 1_000 };
    const { dir, service } = serviceAt(nowRef);
    try {
      const opened = await service.open({
        mode: 'planB',
        task: { title: 'timed out', brief: 'x', priority: 'high' },
        participants: MACHINES,
        collab_mode: 'tycoon',
      });
      assert.equal(opened.ok, true, JSON.stringify(opened));
      let round = service.store.loadRound(opened.round.round_id).round;
      const normalized = normalizeProposal({
        round_id: round.round_id,
        machine_id: 'm2',
        text: '## Overview\nnot all results arrived',
        now: 1_500,
      });
      assert.equal(normalized.ok, true);
      round = addProposal({ round, proposal: normalized.proposal, now: 1_500 }).round;
      assert.equal(service.store.saveRound(round).ok, true);
      nowRef.value = 3_000;
      const closed = await service.closeProposals({
        roundId: round.round_id,
        force: true,
        gate_state: 'timeout',
      });
      assert.equal(closed.ok, false);
      assert.equal(closed.code, 'JOINT_SIX_STATE_NOT_SCORABLE');
      assert.equal(closed.gate.terminal_verdict, 'timeout');
      assert.equal(closed.gate.scoring_allowed, false);
      const reloaded = service.store.loadRound(round.round_id);
      assert.equal(reloaded.ok, true);
      assert.equal(reloaded.round.six_state_gate.terminal_verdict, 'timeout');
      assert.equal(reloaded.round.six_state_gate.scoring_allowed, false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('divergent-platform close and tally expose groups without a global winner', async () => {
    const nowRef = { value: 1_000 };
    const { dir, service } = serviceAt(nowRef);
    try {
      const opened = await service.open({
        mode: 'planB',
        task: { title: 'grouped', brief: 'x', priority: 'high' },
        participants: MACHINES,
        collab_mode: 'tycoon',
        judge_machine_id: 'm1',
      });
      assert.equal(opened.ok, true, JSON.stringify(opened));
      let round = service.store.loadRound(opened.round.round_id).round;
      for (const [machineId, platform] of [
        ['m2', 'platform-a'],
        ['m3', 'platform-b'],
      ]) {
        const normalized = normalizeProposal({
          round_id: round.round_id,
          machine_id: machineId,
          text: `## Overview\n${platform}`,
          platform,
          now: 1_500,
        });
        assert.equal(normalized.ok, true);
        const added = addProposal({ round, proposal: normalized.proposal, now: 1_500 });
        assert.equal(added.ok, true);
        round = added.round;
      }
      assert.equal(service.store.saveRound(round).ok, true);
      nowRef.value = 3_000;
      const closed = await service.closeProposals({
        roundId: round.round_id,
        force: true,
        gate_state: 'divergent-platform',
      });
      assert.equal(closed.ok, true, JSON.stringify(closed));
      assert.equal(closed.round.status, 'scoring');
      assert.equal(closed.round.gate.grouped, true);

      const scores = Object.fromEntries(round.proposals.map((proposal) => [proposal.proposal_id, 90]));
      nowRef.value = 4_000;
      const scored = await service.score({ roundId: round.round_id, scores });
      assert.equal(scored.ok, true, JSON.stringify(scored));
      const tallied = await service.tally({ roundId: round.round_id });
      assert.equal(tallied.ok, true, JSON.stringify(tallied));
      assert.equal(tallied.tally.grouped, true);
      assert.equal(tallied.tally.winner_proposal_id, null);
      assert.equal(tallied.final_plan, null);
      assert.equal(tallied.tally.requires_platform_choice, true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('failed gate closes the round before any ballot can be scored', async () => {
    const nowRef = { value: 1_000 };
    const { dir, service } = serviceAt(nowRef);
    try {
      const opened = await service.open({
        mode: 'planB',
        task: { title: 'failed gate', brief: 'x', priority: 'high' },
        participants: MACHINES,
        collab_mode: 'tycoon',
      });
      assert.equal(opened.ok, true, JSON.stringify(opened));
      let round = service.store.loadRound(opened.round.round_id).round;
      for (const machineId of ['m2', 'm3']) {
        const normalized = normalizeProposal({
          round_id: round.round_id,
          machine_id: machineId,
          text: `## Overview\n${machineId}`,
          now: 1_500,
        });
        assert.equal(normalized.ok, true);
        const added = addProposal({ round, proposal: normalized.proposal, now: 1_500 });
        assert.equal(added.ok, true);
        round = added.round;
      }
      assert.equal(service.store.saveRound(round).ok, true);
      nowRef.value = 3_000;
      const closed = await service.closeProposals({
        roundId: round.round_id,
        force: true,
        gate_state: 'failed',
      });
      assert.equal(closed.ok, true, JSON.stringify(closed));
      assert.equal(closed.round.status, 'failed');
      assert.equal(closed.excluded, true);
      assert.equal(closed.scoring_skipped, true);
      assert.equal(closed.round.final_plan, null);
      assert.equal(closed.round.gate.excluded_all, true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('binds a w2m_run task to the approved plan and keeps execution and scoring topology apart', async () => {
    const nowRef = { value: 1_000 };
    const { dir, service } = serviceAt(nowRef, { approvalGateFn: () => ({ ok: true }) });
    try {
      const opened = await service.open({
        mode: 'planA',
        task: { title: 'bound execution', brief: 'x' },
        participants: MACHINES,
        judge_machine_id: 'm2',
      });
      assert.equal(opened.ok, true, JSON.stringify(opened));
      const analyzed = service.analyze({
        roundId: opened.round.round_id,
        analysis: { summary: 'x', approach: 'x', risks: [], workstreams: [] },
        steps: [
          { step_id: 's1', machine_id: 'm1', command_argv: ['node', '--test'] },
          { step_id: 's2', machine_id: 'm2', command_argv: ['node', '--test'] },
          { step_id: 's3', machine_id: 'm3', command_argv: ['git', 'status'] },
        ],
        base_commit: 'abc',
      });
      assert.equal(analyzed.ok, true, JSON.stringify(analyzed));

      const notRunning = service.prepareExecution({
        roundId: opened.round.round_id,
        command_argv: ['node', '--test'],
        mode: 'replicate',
      });
      assert.equal(notRunning.ok, false);
      assert.equal(notRunning.code, 'JOINT_EXECUTION_ROUND_NOT_RUNNING');

      const running = service.markDispatched({
        roundId: opened.round.round_id,
        planSha256: analyzed.plan_sha256,
        dispatchEvidence: { task_ids: [] },
      });
      assert.equal(running.ok, true, JSON.stringify(running));

      const prepared = service.prepareExecution({
        roundId: opened.round.round_id,
        command_argv: ['node', '--test'],
        mode: 'replicate',
      });
      assert.equal(prepared.ok, true, JSON.stringify(prepared));
      assert.deepEqual(prepared.step_ids, ['s1', 's2']);
      assert.deepEqual(prepared.planned_machine_ids, ['m1', 'm2']);
      // The judge may execute, but its output is not a scored candidate.
      assert.deepEqual(prepared.scoring_eligible_machine_ids, ['m1']);

      nowRef.value = 2_000;
      const bound = service.recordExecution({
        roundId: opened.round.round_id,
        taskId: 't_bound',
        command_argv: ['node', '--test'],
        mode: 'replicate',
        leases: [
          { machine_id: 'm1', state: 'queued' },
          { machine_id: 'm2', state: 'offered' },
          { machine_id: 'm3', state: 'observing' },
        ],
      });
      assert.equal(bound.ok, true, JSON.stringify(bound));
      assert.deepEqual(bound.execution.executing_machine_ids, ['m1', 'm2']);
      assert.deepEqual(bound.execution.observer_machine_ids, ['m3']);
      assert.deepEqual(bound.execution.scoring_eligible_machine_ids, ['m1']);
      assert.deepEqual(bound.execution.judge_machine_id, 'm2');
      assert.deepEqual(bound.step_ids, ['s1', 's2']);
      assert.equal(bound.round.execution.task_id, 't_bound');
      assert.equal(bound.round.executions.length, 1);
      const step1 = bound.round.steps.find((step) => step.step_id === 's1');
      const step2 = bound.round.steps.find((step) => step.step_id === 's2');
      const step3 = bound.round.steps.find((step) => step.step_id === 's3');
      assert.equal(step1.task_id, 't_bound');
      assert.equal(step2.task_id, 't_bound');
      assert.equal(step3.task_id, undefined);

      const mismatch = service.recordExecution({
        roundId: opened.round.round_id,
        taskId: 't_bad',
        command_argv: ['node', '--test'],
        mode: 'replicate',
        leases: [{ machine_id: 'm3', state: 'queued' }],
      });
      assert.equal(mismatch.ok, false);
      assert.equal(mismatch.code, 'JOINT_EXECUTION_TOPOLOGY_MISMATCH');
      assert.deepEqual(mismatch.detail.executing, ['m3']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('binds a pipeline task to every stage step and refuses stages on different machine sets', async () => {
    const nowRef = { value: 1_000 };
    const { dir, service } = serviceAt(nowRef, { approvalGateFn: () => ({ ok: true }) });
    try {
      const opened = await service.open({
        mode: 'planA',
        task: { title: 'pipeline binding', brief: 'x' },
        participants: MACHINES,
        judge_machine_id: 'm2',
      });
      assert.equal(opened.ok, true, JSON.stringify(opened));
      const analyzed = service.analyze({
        roundId: opened.round.round_id,
        analysis: { summary: 'x', approach: 'x', risks: [], workstreams: [] },
        steps: [
          { step_id: 's1', machine_id: 'm1', command_argv: ['node', 'stage-one.mjs'] },
          { step_id: 's2', machine_id: 'm1', command_argv: ['node', 'stage-two.mjs'] },
          { step_id: 's3', machine_id: 'm2', command_argv: ['node', 'stage-three.mjs'] },
        ],
        base_commit: 'abc',
      });
      assert.equal(analyzed.ok, true, JSON.stringify(analyzed));
      const running = service.markDispatched({
        roundId: opened.round.round_id,
        planSha256: analyzed.plan_sha256,
        dispatchEvidence: { task_ids: [] },
      });
      assert.equal(running.ok, true, JSON.stringify(running));

      const stages = [
        { command_argv: ['node', 'stage-one.mjs'] },
        { command_argv: ['node', 'stage-two.mjs'] },
      ];
      const prepared = service.prepareExecution({
        roundId: opened.round.round_id,
        stages,
        mode: 'pipeline',
      });
      assert.equal(prepared.ok, true, JSON.stringify(prepared));
      assert.deepEqual(prepared.step_ids, ['s1', 's2']);
      assert.deepEqual(prepared.planned_machine_ids, ['m1']);
      assert.equal(prepared.stage_hashes.length, 2);

      nowRef.value = 2_000;
      const bound = service.recordExecution({
        roundId: opened.round.round_id,
        taskId: 't_pipeline',
        stages,
        mode: 'pipeline',
        leases: [
          { machine_id: 'm1', state: 'queued' },
          { machine_id: 'm2', state: 'observing' },
        ],
      });
      assert.equal(bound.ok, true, JSON.stringify(bound));
      assert.deepEqual(bound.execution.executing_machine_ids, ['m1']);
      assert.deepEqual(bound.execution.observer_machine_ids, ['m2']);
      assert.deepEqual(bound.step_ids, ['s1', 's2']);

      const splitStages = [
        { command_argv: ['node', 'stage-one.mjs'] },
        { command_argv: ['node', 'stage-three.mjs'] },
      ];
      const split = service.prepareExecution({
        roundId: opened.round.round_id,
        stages: splitStages,
        mode: 'pipeline',
      });
      assert.equal(split.ok, false);
      assert.equal(split.code, 'JOINT_EXECUTION_TOPOLOGY_MISMATCH');
      assert.deepEqual(split.detail.stage_machine_ids, [['m1'], ['m2']]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('accepts a mapreduce dispatch as a map task and keeps the reduce as a separate step', async () => {
    const nowRef = { value: 1_000 };
    const { dir, service } = serviceAt(nowRef, { approvalGateFn: () => ({ ok: true }) });
    try {
      const opened = await service.open({
        mode: 'planA',
        task: { title: 'mapreduce binding', brief: 'x' },
        participants: MACHINES,
        judge_machine_id: 'm2',
      });
      assert.equal(opened.ok, true, JSON.stringify(opened));
      const analyzed = service.analyze({
        roundId: opened.round.round_id,
        analysis: { summary: 'x', approach: 'x', risks: [], workstreams: [] },
        steps: [
          { step_id: 'map', machine_id: 'm1', command_argv: ['node', 'map.mjs'] },
          { step_id: 'reduce', machine_id: 'm3', command_argv: ['node', 'reduce.mjs'], depends_on: ['map'] },
        ],
        base_commit: 'abc',
      });
      assert.equal(analyzed.ok, true, JSON.stringify(analyzed));
      const running = service.markDispatched({
        roundId: opened.round.round_id,
        planSha256: analyzed.plan_sha256,
        dispatchEvidence: { task_ids: [] },
      });
      assert.equal(running.ok, true, JSON.stringify(running));

      const prepared = service.prepareExecution({
        roundId: opened.round.round_id,
        command_argv: ['node', 'map.mjs'],
        mode: 'mapreduce',
      });
      assert.equal(prepared.ok, true, JSON.stringify(prepared));
      assert.deepEqual(prepared.step_ids, ['map']);
      assert.deepEqual(prepared.planned_machine_ids, ['m1']);

      nowRef.value = 2_000;
      const bound = service.recordExecution({
        roundId: opened.round.round_id,
        taskId: 't_map',
        command_argv: ['node', 'map.mjs'],
        mode: 'mapreduce',
        leases: [
          { machine_id: 'm1', state: 'queued' },
          { machine_id: 'm2', state: 'observing' },
        ],
      });
      assert.equal(bound.ok, true, JSON.stringify(bound));
      assert.deepEqual(bound.step_ids, ['map']);
      assert.equal(bound.round.steps.find((step) => step.step_id === 'reduce').task_id, undefined);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps execution topology, scoring topology, and result completeness separate', async () => {
    const nowRef = { value: 1_000 };
    const { dir, service } = serviceAt(nowRef, { approvalGateFn: () => ({ ok: true }) });
    try {
      const opened = await service.open({
        mode: 'planA',
        task: { title: 'result topology', brief: 'x' },
        participants: MACHINES,
        judge_machine_id: 'm2',
      });
      assert.equal(opened.ok, true, JSON.stringify(opened));
      const analyzed = service.analyze({
        roundId: opened.round.round_id,
        analysis: { summary: 'x', approach: 'x', risks: [], workstreams: [] },
        steps: [
          { step_id: 's1', machine_id: 'm1', command_argv: ['node', '--test'] },
          { step_id: 's2', machine_id: 'm2', command_argv: ['node', '--test'] },
        ],
        base_commit: 'abc',
      });
      assert.equal(analyzed.ok, true, JSON.stringify(analyzed));
      const running = service.markDispatched({
        roundId: opened.round.round_id,
        planSha256: analyzed.plan_sha256,
        dispatchEvidence: { task_ids: [] },
      });
      assert.equal(running.ok, true, JSON.stringify(running));

      nowRef.value = 2_000;
      const bound = service.recordExecution({
        roundId: opened.round.round_id,
        taskId: 't_results',
        command_argv: ['node', '--test'],
        mode: 'replicate',
        leases: [
          { machine_id: 'm1', state: 'queued' },
          { machine_id: 'm2', state: 'offered' },
          { machine_id: 'm3', state: 'observing' },
        ],
      });
      assert.equal(bound.ok, true, JSON.stringify(bound));
      assert.deepEqual(bound.execution.execution_topology, {
        planned_machine_ids: ['m1', 'm2'],
        executing_machine_ids: ['m1', 'm2'],
        observer_machine_ids: ['m3'],
        missing_machine_ids: [],
        complete: true,
      });
      assert.equal(bound.execution.scoring_topology.source, 'execution_binding');
      assert.deepEqual(bound.execution.scoring_topology.candidate_machine_ids, ['m1']);
      assert.deepEqual(bound.execution.scoring_topology.final_scorer_machine_ids, ['m2']);
      assert.deepEqual(bound.execution.scoring_topology.advisory_scorer_machine_ids, ['m1', 'm3', 'm4']);

      const prematureScore = await service.score({
        roundId: opened.round.round_id,
        scores: { p1: { total: 1 } },
      });
      assert.equal(prematureScore.ok, false);
      assert.equal(prematureScore.code, 'JOINT_SCORING_RESULTS_INCOMPLETE');
      assert.equal(prematureScore.detail.task_id, 't_results');

      nowRef.value = 3_000;
      const partial = service.recordExecutionResults({
        roundId: opened.round.round_id,
        taskId: 't_results',
        results: [
          { machine_id: 'm1', status: 'ok', exit_code: 0, stdout_sha256: 'a'.repeat(64), stdout_bytes: 10 },
        ],
        state: 'partial',
      });
      assert.equal(partial.ok, true, JSON.stringify(partial));
      assert.equal(partial.round.status, 'running');
      assert.equal(service.findExecutionByTask({ taskId: 't_results' }).ok, true);
      assert.equal(service.findExecutionByTask({ taskId: 't_results' }).round_id, opened.round.round_id);
      assert.equal(partial.scoring_topology.source, 'execution_results');
      assert.equal(partial.scoring_topology.result_complete, false);
      assert.equal(partial.scoring_topology.content_complete, false, 'a hash is not a delivered body');
      assert.equal(partial.scoring_topology.state, 'partial');
      assert.deepEqual(partial.scoring_topology.candidate_machine_ids, ['m1']);
      assert.deepEqual(partial.scoring_topology.excluded_machine_ids, [
        { machine_id: 'm2', reason: 'missing_result' },
      ]);

      nowRef.value = 4_000;
      const complete = service.recordExecutionResults({
        roundId: opened.round.round_id,
        taskId: 't_results',
        results: [
          { machine_id: 'm1', status: 'ok', exit_code: 0, stdout_sha256: 'a'.repeat(64), stdout_bytes: 10 },
          { machine_id: 'm2', status: 'ok', exit_code: 0, stdout_sha256: 'b'.repeat(64), stdout_bytes: 11 },
        ],
        state: 'divergent',
      });
      assert.equal(complete.ok, true, JSON.stringify(complete));
      assert.equal(complete.round.status, 'verifying', 'all task results are step evidence, not only local reports');
      assert.equal(complete.scoring_topology.result_complete, true);
      assert.equal(complete.scoring_topology.content_complete, false, 'hash-only results stay body-incomplete');
      assert.equal(complete.execution.content_complete, false);
      assert.equal(complete.scoring_topology.state, 'ready');
      assert.deepEqual(complete.scoring_topology.candidate_machine_ids, ['m1']);
      assert.deepEqual(complete.scoring_topology.excluded_machine_ids, [
        { machine_id: 'm2', reason: 'judge' },
      ]);
      assert.equal(complete.execution.scoring_eligible_machine_ids.length, 1);

      const unplanned = service.recordExecutionResults({
        roundId: opened.round.round_id,
        taskId: 't_results',
        results: [{ machine_id: 'm3', status: 'ok', exit_code: 0, stdout_sha256: 'c'.repeat(64) }],
      });
      assert.equal(unplanned.ok, false);
      assert.equal(unplanned.code, 'JOINT_EXECUTION_RESULTS_MACHINE_UNPLANNED');
      const closed = service.closeout({
        roundId: opened.round.round_id,
        checks: { tests: true, real_machine: true, package: true, gate: true, deploy: true },
      });
      assert.equal(closed.ok, true, JSON.stringify(closed));
      assert.notEqual(closed.code, 'JOINT_NOT_VERIFYING');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('binds a stdout ArtifactRef without inlining the body and refuses a foreign ref', async () => {
    const nowRef = { value: 1_000 };
    const { dir, service } = serviceAt(nowRef, { approvalGateFn: () => ({ ok: true }) });
    try {
      const opened = await service.open({
        mode: 'planA',
        task: { title: 'stdout ref', brief: 'x' },
        participants: MACHINES,
        judge_machine_id: 'm2',
      });
      const analyzed = service.analyze({
        roundId: opened.round.round_id,
        analysis: { summary: 'x', approach: 'x', risks: [], workstreams: [] },
        steps: [
          { step_id: 's1', machine_id: 'm1', command_argv: ['node', '--test'] },
          { step_id: 's2', machine_id: 'm2', command_argv: ['node', '--test'] },
        ],
        base_commit: 'abc',
      });
      assert.equal(analyzed.ok, true, JSON.stringify(analyzed));
      const running = service.markDispatched({
        roundId: opened.round.round_id,
        planSha256: analyzed.plan_sha256,
        dispatchEvidence: { task_ids: [] },
      });
      assert.equal(running.ok, true, JSON.stringify(running));
      const bound = service.recordExecution({
        roundId: opened.round.round_id,
        taskId: 't_ref',
        command_argv: ['node', '--test'],
        mode: 'replicate',
        leases: [
          { machine_id: 'm1', state: 'queued' },
          { machine_id: 'm2', state: 'offered' },
        ],
      });
      assert.equal(bound.ok, true, JSON.stringify(bound));

      const stdoutRef = createArtifactRef({
        taskId: 't_ref',
        stepId: 's1',
        machineId: 'm1',
        kind: 'stdout',
        planSha256: analyzed.plan_sha256,
        relPath: 'sink/stdout.txt',
        cipherSha256: 'c'.repeat(64),
        cipherBytes: 12,
        plainBytes: 20,
      });
      assert.equal(stdoutRef.ok, true, JSON.stringify(stdoutRef));

      const recorded = service.recordExecutionResults({
        roundId: opened.round.round_id,
        taskId: 't_ref',
        results: [
          {
            machine_id: 'm1',
            status: 'ok',
            exit_code: 0,
            stdout_sha256: 'a'.repeat(64),
            stdout_bytes: 10,
            stdout_ref: stdoutRef.ref,
          },
          { machine_id: 'm2', status: 'ok', exit_code: 0, stdout_sha256: 'b'.repeat(64), stdout_bytes: 11 },
        ],
      });
      assert.equal(recorded.ok, true, JSON.stringify(recorded));
      assert.equal(recorded.execution.content_complete, true);
      assert.equal(recorded.scoring_topology.content_complete, true);
      assert.equal(recorded.scoring_topology.content_ref_count, 1);
      assert.equal(recorded.execution.results[0].content_available, true);
      assert.deepEqual(recorded.execution.results[0].stdout_ref, stdoutRef.ref);
      assert.equal(Object.prototype.hasOwnProperty.call(recorded.execution.results[0], 'stdout_text'), false);

      const foreignTask = createArtifactRef({
        taskId: 't_other',
        machineId: 'm1',
        kind: 'stdout',
        relPath: 'sink/stdout.txt',
        cipherSha256: 'd'.repeat(64),
        cipherBytes: 12,
        plainBytes: 20,
      });
      assert.equal(foreignTask.ok, true, JSON.stringify(foreignTask));
      const refused = service.recordExecutionResults({
        roundId: opened.round.round_id,
        taskId: 't_ref',
        results: [
          {
            machine_id: 'm1',
            status: 'ok',
            exit_code: 0,
            stdout_sha256: 'a'.repeat(64),
            stdout_ref: foreignTask.ref,
          },
        ],
      });
      assert.equal(refused.ok, false);
      assert.equal(refused.code, 'JOINT_EXECUTION_RESULTS_REF_TASK_MISMATCH');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
