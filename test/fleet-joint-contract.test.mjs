/**
 * 3.8.2 contract tests: transport policy, schema, proposal pool seq/backfill and the
 * heartbeat/side-effect boundary. These tests assert the contract, not a happy-path run.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { SIDE_EFFECT, classifyCommandSideEffect } from '../src/agent/allowed-commands.mjs';
import { buildPlan } from '../src/plugin/joint-dev/dispatch.mjs';
import { jointSchemaBundle, JOINT_PLAN_SCHEMA, JOINT_BALLOT_SCHEMA } from '../src/plugin/joint-dev/schema.mjs';
import { pushOfferBestPath, pushOffers } from '../src/plugin/tools/dispatch.mjs';
import { emitOffer } from '../src/relay/state/leases.mjs';
import { registerJointTools } from '../src/plugin/tools-joint.mjs';
import {
  addProposal,
  buildReassignment,
  closeProposalWindow,
  createRound,
  normalizeProposal,
  progressOverdue,
  proposalExpectationMet,
  proposalSetSummary,
  recordHeartbeat,
  recordPlan,
  setProposalExpectation,
  validateScores,
} from '../src/plugin/fleet-joint/protocol.mjs';

const MACHINES = [
  { machine_id: 'm1', name: 'ToFuture' },
  { machine_id: 'm2', name: 'macmini' },
  { machine_id: 'm3', name: 'IM2A' },
  { machine_id: 'm4', name: 'HSD' },
];

function planBRound(now = 1_000) {
  const created = createRound({
    mode: 'planB',
    task: { title: 'four machine planB', brief: 'compare proposals', priority: 'high' },
    initiator: MACHINES[0],
    participants: MACHINES,
    now,
    proposal_window_ms: 60_000,
    score_window_ms: 60_000,
  });
  assert.equal(created.ok, true, JSON.stringify(created));
  return created.round;
}

function propose(round, machineId, body, now = 1_500) {
  const normalized = normalizeProposal({ round_id: round.round_id, machine_id: machineId, text: body, now });
  assert.equal(normalized.ok, true, JSON.stringify(normalized));
  return addProposal({ round, proposal: normalized.proposal, now });
}

describe('3.8.2 transport_policy is a refusal contract', () => {
  it('p2p_only never reports relay as a successful delivery path', async () => {
    const frame = { type: 'task.offer', task_id: 't1' };
    const result = await pushOfferBestPath(null, null, frame, {}, 'p2p_only');
    assert.equal(result.ok, false);
    assert.equal(result.transport, 'none');
    assert.equal(result.reason_code, 'P2P_REQUIRED_UNAVAILABLE');
    assert.equal(result.relay_fallback, false);
  });

  it('relay_only skips direct pushes and names the relay ledger', async () => {
    const result = await pushOfferBestPath(null, null, { type: 'task.offer' }, {}, 'relay_only');
    assert.equal(result.ok, true);
    assert.equal(result.transport, 'relay');
    assert.equal(result.relay_fallback, true);
  });

  it('pushOffers marks every lease none/relay_fallback=false under p2p_only', async () => {
    const pushes = await pushOffers(null, {
      taskId: 't1',
      leases: [{ machine_id: 'm2', state: 'queued' }],
      payload: { command_argv: ['node', '--test'] },
      originMachineId: 'm1',
      transportPolicy: 'p2p_only',
    });
    assert.equal(pushes.length, 1);
    assert.equal(pushes[0].ok, false);
    assert.equal(pushes[0].transport, 'none');
    assert.equal(pushes[0].relay_fallback, false);
    assert.equal(pushes[0].reason_code, 'P2P_REQUIRED_UNAVAILABLE');
  });

  it('relay emitOffer stays silent for a p2p_only task', () => {
    const events = [];
    const state = {
      seq: 0,
      emit(type, payload) {
        events.push({ type, payload });
        return { seq: ++this.seq };
      },
      nowMs: () => 1_000,
    };
    const task = {
      task_id: 't1',
      mode: 'replicate',
      index_total: 1,
      p2p: { transport_policy: 'p2p_only', direct_grace_ms: 1_500 },
    };
    const lease = { machine_id: 'm2', index: 0, state: 'queued', attempt: 1 };
    const result = emitOffer(state, task, lease);
    assert.equal(result, undefined);
    assert.equal(events.length, 0);
  });
});

describe('3.8.2 plan/proposal/ballot schema', () => {
  it('exposes a plan schema and stamps side_effect in the canonical plan', () => {
    const built = buildPlan({
      title: 'schema test',
      steps: [
        { step_id: 's1', machine_id: 'm1', command_argv: ['git', 'status'] },
        { step_id: 's2', machine_id: 'm2', command_argv: ['node', '--test'] },
      ],
      acceptance_criteria: ['all four machines report'],
      tier: 'P1',
      merge_policy: 'diff-sections-only',
    });
    assert.equal(built.ok, true, JSON.stringify(built));
    assert.equal(built.plan.steps[0].side_effect, SIDE_EFFECT.READ_ONLY);
    assert.equal(built.plan.steps[1].side_effect, SIDE_EFFECT.UNKNOWN);
    assert.equal(built.plan.acceptance_criteria.length, 1);
    assert.equal(jointSchemaBundle().plans.id, JOINT_PLAN_SCHEMA.$id);
    assert.equal(JOINT_BALLOT_SCHEMA.properties.scores.additionalProperties.oneOf.length, 2);
  });

  it('classifies mutating/unknown commands without guessing', () => {
    assert.equal(classifyCommandSideEffect(['git', 'commit', '-m', 'x']).side_effect, SIDE_EFFECT.MUTATING);
    assert.equal(classifyCommandSideEffect(['node', 'script.mjs']).side_effect, SIDE_EFFECT.UNKNOWN);
    assert.equal(classifyCommandSideEffect(['tsc', '--noEmit']).side_effect, SIDE_EFFECT.READ_ONLY);
    assert.equal(classifyCommandSideEffect(['find', '.', '-delete']).side_effect, SIDE_EFFECT.UNKNOWN);
    assert.equal(classifyCommandSideEffect(['git', 'status', '--output=x']).side_effect, SIDE_EFFECT.MUTATING);
  });

  it('exposes the schema bundle through w2m_joint_plan action=schema without a state dir', async () => {
    const tools = new Map();
    const ctx = { tools: { register: (registered) => { tools.set(registered.name, registered); } } };
    registerJointTools(ctx, {
      defineTool: (shape) => shape,
      stateDir: null,
      machineName: 'm1',
      output: { type: 'json' },
      progress: null,
    });
    const parsed = JSON.parse(await tools.get('w2m_joint_plan').execute({ action: 'schema' }));
    assert.equal(parsed.ok, true, JSON.stringify(parsed));
    assert.equal(parsed.plans.id, JOINT_PLAN_SCHEMA.$id);
    assert.equal(parsed.ballots.id, JOINT_BALLOT_SCHEMA.$id);
    assert.equal(parsed.proposals.schema.properties.pool_seq.type, 'integer');
  });
});

describe('3.8.2 proposal pool seq and backfill gate', () => {
  it('assigns monotonic pool_seq and refuses scoring an incomplete pool', () => {
    let round = planBRound();
    const before = propose(round, 'm1', '## Overview\nfirst proposal', 1_500);
    assert.equal(before.ok, true);
    round = before.round;
    assert.equal(round.proposals[0].pool_seq, 1);
    const second = propose(round, 'm2', '## Overview\nsecond proposal', 1_600);
    round = second.round;
    assert.equal(round.proposals[1].pool_seq, 2);
    assert.equal(typeof round.proposal_set_sha256, 'string');

    // Build the canonical three-proposal pool on a parallel round with the same identity,
    // then pretend this machine missed the third proposal when scoring opened.
    let source = planBRound();
    source = propose(source, 'm1', '## Overview\nfirst proposal', 1_500).round;
    source = propose(source, 'm2', '## Overview\nsecond proposal', 1_600).round;
    const third = propose(source, 'm3', '## Overview\nthird proposal', 1_700);
    source = third.round;
    assert.equal(source.proposals.length, 3);
    const summary = proposalSetSummary(source);

    const expected = setProposalExpectation({ round, from: 'm1', summary, now: 2_000 });
    assert.equal(expected.ok, true);
    round = expected.round;
    const closed = closeProposalWindow({ round, now: 3_000, force: true });
    assert.equal(closed.ok, true);
    round = closed.round;
    const ballot = validateScores({
      round,
      machine_id: 'm1',
      scores: {
        [round.proposals[0].proposal_id]: 90,
        [round.proposals[1].proposal_id]: 80,
      },
    });
    assert.equal(ballot.ok, false);
    assert.equal(ballot.code, 'JOINT_PROPOSAL_POOL_INCOMPLETE');
    assert.equal(proposalExpectationMet(round), false);

    // Backfill over the P2P proposal frame is allowed after scoring_open, and only then does
    // the local pool satisfy the initiator's digest.
    const filled = addProposal({
      round,
      proposal: third.proposal,
      now: 4_000,
      allowClosed: true,
    });
    assert.equal(filled.ok, true, JSON.stringify(filled));
    assert.equal(proposalExpectationMet(filled.round), true);
    assert.equal(filled.round.proposals.length, 3);
    const injected = normalizeProposal({
      round_id: round.round_id,
      machine_id: 'm4',
      text: '## Overview\ninjected after scoring_open',
      now: 5_000,
    });
    const rejected = addProposal({
      round: filled.round,
      proposal: injected.proposal,
      now: 5_000,
      allowClosed: true,
    });
    assert.equal(rejected.ok, false);
    assert.equal(rejected.code, 'JOINT_PROPOSAL_NOT_IN_EXPECTATION');
  });
});

describe('3.8.2 heartbeat is not progress', () => {
  it('records liveness without satisfying the 30-minute report gate', () => {
    let round = planBRound();
    // A heartbeat exists while no machine has reported: the report gate must stay overdue.
    const beat = recordHeartbeat({ round, machine_id: 'm1', state: 'running', step_ids: ['s1'], now: 2_000 });
    assert.equal(beat.ok, true);
    round = beat.round;
    assert.equal(round.heartbeats.m1.at, 2_000);
    assert.equal(progressOverdue(round, 'm1', 2_000 + 31 * 60_000), true);
    round = {
      ...round,
      plan_steps: [{ step_id: 's1', machine_id: 'm1', command_hash: 'h', depends_on: [], write_scope: [] }],
    };
    // No report exists, so even a fresh heartbeat leaves the machine overdue.
    assert.equal(progressOverdue(round, 'm1', 2_000 + 1), true);
  });

  it('reassignment re-derives side_effect from argv and only auto-dispatches read-only steps', () => {
    const created = createRound({
      mode: 'planA',
      task: { title: 'read only reassign', brief: 'x', priority: 'normal' },
      initiator: MACHINES[0],
      participants: MACHINES,
      now: 1_000,
    });
    assert.equal(created.ok, true, JSON.stringify(created));
    const round = created.round;
    const plan = buildPlan({
      title: 'read only reassign',
      steps: [{ step_id: 's1', machine_id: 'm1', command_argv: ['git', 'status'] }],
    });
    assert.equal(plan.ok, true);
    const recorded = recordPlan({
      round,
      analysis: { summary: 'x', approach: 'x', risks: [], workstreams: [] },
      plan: plan.plan,
      steps: plan.plan.steps,
      now: 3_000,
    });
    assert.equal(recorded.ok, true, JSON.stringify(recorded));
    assert.equal(recorded.round.plan_steps[0].side_effect, SIDE_EFFECT.READ_ONLY);
    const reassign = buildReassignment({
      round: { ...recorded.round, status: 'running' },
      candidate: { machine_id: 'm1', pending_steps: ['s1'] },
      now: 4_000,
    });
    assert.equal(reassign.ok, true, JSON.stringify(reassign));
    assert.equal(reassign.reassignment.reassigned_steps.length, 1);
    assert.equal(reassign.reassignment.manual_queue_steps.length, 0);
  });
});
