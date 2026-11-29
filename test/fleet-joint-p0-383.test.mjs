/**
 * 3.8.3 P0 slice regressions.
 *
 * These tests assert the four new boundaries that must not be left to convention:
 * 1. analyze task-tree metadata is persisted while old `steps` still works;
 * 2. the judge is independent and only its ballot is final;
 * 3. the six-state gate decides skip / group / exclude before scoring;
 * 4. refine N is the six-state-scored original count; the P2P subset is top3 originals + one fused draft.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { buildPlan } from '../src/plugin/joint-dev/dispatch.mjs';
import {
  addBallot,
  addProposal,
  addRefineBallot,
  buildRefineCandidates,
  closeProposalWindow,
  createRound,
  evaluateSixStateGate,
  normalizeProposal,
  normalizeSixState,
  normalizeTerminalVerdict,
  openRefinement,
  recordPlan,
  REFINE_SCORE_DIMENSIONS,
  SIX_STATES,
  tallyRefinement,
  tallyRound,
} from '../src/plugin/fleet-joint/protocol.mjs';
import { SIX_STATES as CHATOPS_SIX_STATES, TERMINAL } from '../src/chatops/fleet.mjs';

const MACHINES = [
  { machine_id: 'm1', name: 'ToFuture' },
  { machine_id: 'm2', name: 'macmini' },
  { machine_id: 'm3', name: 'IM2A' },
  { machine_id: 'm4', name: 'HSD' },
  { machine_id: 'm5', name: 'judge' },
];

function roundOf({ participants = MACHINES.slice(0, 4), judge_machine_id = null, merge_policy = null } = {}) {
  const created = createRound({
    mode: 'planB',
    task: { title: 'p0 slice', brief: 'compare', priority: 'high' },
    initiator: participants[0],
    participants,
    now: 1_000,
    proposal_window_ms: 60_000,
    score_window_ms: 60_000,
    judge_machine_id,
    merge_policy,
  });
  assert.equal(created.ok, true, JSON.stringify(created));
  return created.round;
}

function propose(round, machineId, body, extra = {}) {
  const normalized = normalizeProposal({
    round_id: round.round_id,
    machine_id: machineId,
    text: body,
    now: 1_500,
    ...extra,
  });
  assert.equal(normalized.ok, true, JSON.stringify(normalized));
  const added = addProposal({ round, proposal: normalized.proposal, now: 1_500 });
  assert.equal(added.ok, true, JSON.stringify(added));
  return added.round;
}

function close(round) {
  const closed = closeProposalWindow({ round, now: 3_000, force: true });
  assert.equal(closed.ok, true, JSON.stringify(closed));
  return closed.round;
}

function scoresFor(round, values) {
  return Object.fromEntries(
    round.proposals.map((proposal, index) => [proposal.proposal_id, values[index] ?? 80]),
  );
}

describe('3.8.3 analyze task tree metadata', () => {
  it('carries tier/importance/merge_policy/budget_hint into the plan and recordPlan', () => {
    const built = buildPlan({
      title: 'tree',
      base_commit: 'abc',
      task_tree: {
        tier: 'P0',
        importance: 'critical',
        merge_policy: 'score-fuse',
        budget_hint: { tokens: 120000, wall_ms: 3600000 },
        nodes: [
          {
            task_id: 't1',
            title: 'first branch',
            steps: [
              { step_id: 's1', machine_id: 'm1', command_argv: ['git', 'status'] },
              { step_id: 's2', machine_id: 'm2', command_argv: ['node', '--test'] },
            ],
          },
        ],
      },
    });
    assert.equal(built.ok, true, JSON.stringify(built));
    assert.equal(built.plan.tier, 'P0');
    assert.equal(built.plan.importance, 'critical');
    assert.equal(built.plan.merge_policy, 'score-fuse');
    assert.deepEqual(built.plan.budget_hint, { tokens: 120000, wall_ms: 3600000 });
    assert.equal(built.plan.task_tree.length, 3);
    assert.equal(built.plan.steps[0].tier, 'P0');
    assert.equal(built.plan.steps[0].importance, 'critical');
    assert.equal(built.plan.steps[0].merge_policy, 'score-fuse');

    const created = createRound({
      mode: 'planA',
      task: { title: 'tree', brief: 'x', priority: 'normal' },
      initiator: MACHINES[0],
      participants: MACHINES.slice(0, 4),
      now: 1_000,
    });
    assert.equal(created.ok, true);
    const recorded = recordPlan({
      round: created.round,
      analysis: { summary: 'x', approach: 'x', risks: [], workstreams: [] },
      plan: built.plan,
      steps: null,
      now: 2_000,
    });
    assert.equal(recorded.ok, true, JSON.stringify(recorded));
    assert.equal(recorded.round.tier, 'P0');
    assert.equal(recorded.round.importance, 'critical');
    assert.equal(recorded.round.merge_policy, 'score-fuse');
    assert.equal(recorded.round.task_tree.length, 3);
  });

  it('keeps the old steps shape byte-compatible when no new metadata is supplied', () => {
    const built = buildPlan({
      title: 'legacy',
      steps: [{ step_id: 's1', machine_id: 'm1', command_argv: ['git', 'status'] }],
    });
    assert.equal(built.ok, true);
    assert.equal(Object.hasOwn(built.plan, 'tier'), false);
    assert.equal(Object.hasOwn(built.plan, 'importance'), false);
    assert.equal(Object.hasOwn(built.plan, 'task_tree'), false);
    assert.equal(Object.hasOwn(built.plan.steps[0], 'tier'), false);
  });
});

describe('3.8.3 judge independence and advisory self-report', () => {
  it('refuses a candidate from the judge and never counts a producer score as final', () => {
    let round = roundOf({ judge_machine_id: 'm4', merge_policy: 'score-fuse' });
    assert.equal(round.judge_machine_id, 'm4');

    const judgeProposal = normalizeProposal({
      round_id: round.round_id,
      machine_id: 'm4',
      text: '## Overview\njudge should not compete',
      now: 1_500,
    });
    assert.equal(judgeProposal.ok, true);
    const refused = addProposal({ round, proposal: judgeProposal.proposal, now: 1_500 });
    assert.equal(refused.ok, false);
    assert.equal(refused.code, 'JOINT_JUDGE_CANNOT_PROPOSE');

    round = propose(round, 'm2', '## Overview\ncandidate two');
    round = propose(round, 'm3', '## Overview\ncandidate three');
    round = close(round);
    const advisory = addBallot({
      round,
      machine_id: 'm2',
      scores: scoresFor(round, [100, 10]),
      now: 4_000,
    });
    assert.equal(advisory.ok, true, JSON.stringify(advisory));
    assert.equal(advisory.advisory, true);
    assert.equal(advisory.round.ballots.m2, undefined);
    assert.equal(advisory.round.advisory_ballots.m2.advisory, true);

    const final = addBallot({
      round: advisory.round,
      machine_id: 'm4',
      scores: scoresFor(round, [20, 100]),
      now: 4_100,
    });
    assert.equal(final.ok, true, JSON.stringify(final));
    assert.equal(final.advisory, false);
    const tallied = tallyRound({ round: final.round, now: 5_000 });
    assert.equal(tallied.ok, true, JSON.stringify(tallied));
    assert.equal(tallied.tally.judge_machine_id, 'm4');
    assert.equal(tallied.tally.advisory_ballots, 1);
    assert.equal(Object.keys(tallied.tally.final_ballot_machine_ids).length, 1);
    assert.equal(tallied.tally.winner_machine_id, 'm3');
  });

  it('requires the judge ballot even when advisory reports exist', () => {
    let round = roundOf({ judge_machine_id: 'm4' });
    round = propose(round, 'm2', '## Overview\na');
    round = propose(round, 'm3', '## Overview\nb');
    round = close(round);
    const advisory = addBallot({ round, machine_id: 'm2', scores: scoresFor(round, [90, 80]), now: 4_000 });
    assert.equal(advisory.ok, true);
    const result = tallyRound({ round: advisory.round, now: 5_000, allow_partial: true });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'JOINT_JUDGE_SCORE_REQUIRED');
  });

  it('routes by judge identity instead of trusting a peer advisory flag', () => {
    let round = roundOf({ judge_machine_id: 'm4' });
    round = propose(round, 'm2', '## Overview\na');
    round = propose(round, 'm3', '## Overview\nb');
    round = close(round);
    const producer = addBallot({
      round,
      machine_id: 'm2',
      scores: scoresFor(round, [100, 10]),
      advisory: false,
      now: 4_000,
    });
    assert.equal(producer.ok, true, JSON.stringify(producer));
    assert.equal(producer.advisory, true);
    assert.equal(producer.round.ballots.m2, undefined);
    assert.equal(producer.round.advisory_ballots.m2.advisory, true);

    const judge = addBallot({
      round: producer.round,
      machine_id: 'm4',
      scores: scoresFor(round, [10, 100]),
      advisory: true,
      now: 4_100,
    });
    assert.equal(judge.ok, true, JSON.stringify(judge));
    assert.equal(judge.advisory, false);
    assert.equal(judge.round.ballots.m4.judge, true);
    assert.equal(judge.round.advisory_ballots.m4, undefined);
  });
});

describe('3.8.3 six-state gate', () => {
  it('consistent skips scoring and settles the consensus draft', () => {
    let round = roundOf();
    round = propose(round, 'm2', '## Overview\nsame');
    round = propose(round, 'm3', '## Overview\nsame');
    round = close(round);
    const gate = evaluateSixStateGate({ round, state: 'consistent' });
    assert.equal(gate.action, 'skip');
    const tallied = tallyRound({ round: { ...round, six_state_gate: gate }, now: 4_000, gate });
    assert.equal(tallied.ok, true, JSON.stringify(tallied));
    assert.equal(tallied.tally.skipped_scoring, true);
    assert.equal(tallied.tally.ballots, 0);
    assert.equal(tallied.tally.consensus_count, 2);
    assert.equal(tallied.final_plan.text.includes('same'), true);
  });

  it('excludes failed and unverifiable candidates before comparing the rest', () => {
    let round = roundOf({ judge_machine_id: 'm1' });
    round = propose(round, 'm2', '## Overview\nfailed candidate', { state: 'failed' });
    round = propose(round, 'm3', '## Overview\nunverifiable candidate', { state: 'unverifiable' });
    round = propose(round, 'm4', '## Overview\nvalid candidate', { state: 'divergent' });
    round = close(round);
    const gate = evaluateSixStateGate({ round });
    assert.equal(gate.excluded_all, false);
    assert.equal(gate.action, 'score');
    assert.equal(gate.valid_count, 1);
    const valid = round.proposals.find((proposal) => proposal.state === 'divergent');
    const judge = addBallot({ round, machine_id: 'm1', scores: { [valid.proposal_id]: 90 }, now: 4_000 });
    assert.equal(judge.ok, true, JSON.stringify(judge));
    const tallied = tallyRound({ round: { ...judge.round, six_state_gate: gate }, now: 5_000, gate });
    assert.equal(tallied.ok, true, JSON.stringify(tallied));
    assert.equal(tallied.tally.winner_proposal_id, valid.proposal_id);
  });

  it('records partial without opening scoring; only divergent may be scored', () => {
    let round = roundOf({ judge_machine_id: 'm1' });
    round = propose(round, 'm2', '## Overview\npartly available');
    round = close(round);
    const gate = evaluateSixStateGate({ round, state: 'partial' });
    assert.equal(gate.action, 'record');
    assert.equal(gate.scoring_allowed, false);
    assert.equal(gate.requires_more_results, true);
    const tallied = tallyRound({ round: { ...round, six_state_gate: gate }, now: 4_000, gate });
    assert.equal(tallied.ok, false);
    assert.equal(tallied.code, 'JOINT_SIX_STATE_PARTIAL');
    assert.equal(tallied.detail.requires_more_results, true);
  });

  it('uses the chatops six-state vocabulary and refuses terminal extras before scoring', () => {
    assert.deepEqual(SIX_STATES, CHATOPS_SIX_STATES);
    assert.equal(normalizeSixState('timeout'), null);
    assert.equal(normalizeTerminalVerdict('timeout'), 'timeout');
    assert.equal(TERMINAL.includes('degraded'), true);

    let round = roundOf();
    round = propose(round, 'm2', '## Overview\nincomplete', { state: 'divergent' });
    round = close(round);
    const timedOut = evaluateSixStateGate({ round, state: 'timeout' });
    assert.equal(timedOut.not_six_state, true);
    assert.equal(timedOut.terminal_verdict, 'timeout');
    assert.equal(timedOut.scoring_allowed, false);
    assert.equal(timedOut.requires_more_results, true);
    assert.equal(timedOut.action, 'record');

    const cancelled = evaluateSixStateGate({ round, state: 'cancelled' });
    assert.equal(cancelled.not_six_state, true);
    assert.equal(cancelled.terminal_verdict, 'cancelled');
    assert.equal(cancelled.scoring_allowed, false);
    assert.equal(cancelled.requires_more_results, false);
  });

  it('divergent-platform votes inside platform groups and never picks a global winner', () => {
    let round = roundOf({ participants: MACHINES.slice(0, 4), judge_machine_id: 'm1' });
    round = propose(round, 'm2', '## Overview\nplatform A', { platform: 'platform-a' });
    round = propose(round, 'm3', '## Overview\nplatform B', { platform: 'platform-b' });
    round = close(round);
    const gate = evaluateSixStateGate({ round, state: 'divergent-platform' });
    assert.equal(gate.grouped, true);
    assert.equal(gate.platform_groups.length, 2);
    const judge = addBallot({
      round: { ...round, six_state_gate: gate },
      machine_id: 'm1',
      scores: scoresFor(round, [95, 90]),
      now: 4_000,
    });
    const tallied = tallyRound({ round: judge.round, now: 5_000, gate });
    assert.equal(tallied.ok, true, JSON.stringify(tallied));
    assert.equal(tallied.tally.grouped, true);
    assert.equal(tallied.tally.winner_proposal_id, null);
    assert.equal(tallied.final_plan, null);
    assert.equal(tallied.tally.groups.length, 2);
    const winners = tallied.tally.groups.map((group) => group.winner_proposal_id);
    assert.equal(winners.every((id) => typeof id === 'string'), true);

    const selected = tallyRound({
      round: judge.round,
      now: 5_100,
      gate,
      preferred_platform: 'platform-b',
    });
    assert.equal(selected.ok, true, JSON.stringify(selected));
    assert.equal(selected.tally.selected_platform, 'platform-b');
    assert.equal(selected.tally.winner_proposal_id, tallied.tally.groups.find((group) => group.platform === 'platform-b').winner_proposal_id);
  });
});

describe('3.8.3 N+1 refine', () => {
  it('keeps N originals plus exactly one fused draft and fuses only once', () => {
    let round = roundOf({
      participants: MACHINES,
      judge_machine_id: 'm5',
      merge_policy: 'score-fuse',
    });
    round = propose(round, 'm1', '## Overview\none');
    round = propose(round, 'm2', '## Overview\ntwo');
    round = propose(round, 'm3', '## Overview\nthree');
    round = propose(round, 'm4', '## Overview\nfour');
    round = close(round);
    const judge = addBallot({
      round,
      machine_id: 'm5',
      scores: scoresFor(round, [70, 90, 75, 65]),
      now: 4_000,
    });
    assert.equal(judge.ok, true, JSON.stringify(judge));
    const tallied = tallyRound({ round: judge.round, now: 5_000 });
    assert.equal(tallied.ok, true, JSON.stringify(tallied));
    assert.equal(tallied.tally.supplements.length, 0);

    const built = buildRefineCandidates({ round: tallied.round });
    assert.equal(built.ok, true, JSON.stringify(built));
    // Full local N+1 exists, but the P2P-visible set is top3 originals + fused. Do not label
    // the truncated transmission as N+1.
    assert.equal(built.n_plus_one, false);
    assert.equal(built.local_n_plus_one, true);
    assert.equal(built.candidates.length, 4);
    assert.equal(built.original_count, 4);
    assert.equal(built.transported_original_count, 3);
    assert.equal(built.local_original_count, 4);
    assert.equal(built.transport_truncated, true);
    assert.equal(built.audit.entries.length, 5);
    assert.equal(built.audit.entries.find((entry) => entry.rank === 4).selected_for_transport, false);
    assert.equal(built.audit.entries.find((entry) => entry.rank === 4).elimination_reason, 'transport_top3_limit');
    assert.equal(built.candidates.filter((candidate) => candidate.kind === 'fused').length, 1);

    const again = buildRefineCandidates({ round: tallied.round });
    assert.deepEqual(
      again.candidates.map((candidate) => candidate.candidate_id),
      built.candidates.map((candidate) => candidate.candidate_id),
    );

    const opened = openRefinement({ round: tallied.round, candidates: built.candidates, audit: built.audit, now: 5_100 });
    assert.equal(opened.ok, true, JSON.stringify(opened));
    const reopened = openRefinement({ round: opened.round, candidates: built.candidates, now: 5_200 });
    assert.equal(reopened.reused, true);
    assert.equal(reopened.round.refine_candidates.length, 4);
    assert.equal(reopened.round.refine_candidates.filter((candidate) => candidate.kind === 'fused').length, 1);
    assert.equal(reopened.round.refine_audit.local_original_count, 4);
  });

  it('uses only six-state scoring candidates as N', () => {
    let round = roundOf({
      participants: MACHINES,
      judge_machine_id: 'm5',
      merge_policy: 'score-fuse',
    });
    round = propose(round, 'm1', '## Overview\nfailed original', { state: 'failed' });
    round = propose(round, 'm2', '## Overview\nvalid one');
    round = propose(round, 'm3', '## Overview\nvalid two');
    round = propose(round, 'm4', '## Overview\nvalid three');
    round = close(round);
    const gate = evaluateSixStateGate({ round, state: 'divergent' });
    assert.equal(gate.scoring_allowed, true);
    assert.equal(gate.valid_count, 3);
    const scoreById = Object.fromEntries(
      round.proposals
        .filter((proposal) => proposal.state !== 'failed')
        .map((proposal, index) => [proposal.proposal_id, [80, 70, 60][index] ?? 80]),
    );
    const judge = addBallot({
      round: { ...round, six_state_gate: gate },
      machine_id: 'm5',
      scores: scoreById,
      now: 4_000,
    });    assert.equal(judge.ok, true, JSON.stringify(judge));
    const tallied = tallyRound({
      round: { ...judge.round, six_state_gate: gate },
      now: 5_000,
      gate,
    });
    assert.equal(tallied.ok, true, JSON.stringify(tallied));
    assert.equal(tallied.tally.ranking.length, 3);
    const built = buildRefineCandidates({ round: tallied.round });
    assert.equal(built.ok, true, JSON.stringify(built));
    assert.equal(built.original_count, 3);
    assert.equal(built.local_original_count, 3);
    assert.equal(built.n_plus_one, true);
    assert.equal(built.audit.entries.length, 4);
  });

  it('scores refine on the four P0 dimensions and uses only the judge ballot', () => {
    let round = roundOf({
      participants: MACHINES,
      judge_machine_id: 'm5',
      merge_policy: 'score-fuse',
    });
    round = propose(round, 'm1', '## Overview\none');
    round = propose(round, 'm2', '## Overview\ntwo');
    round = propose(round, 'm3', '## Overview\nthree');
    round = close(round);
    const judge = addBallot({ round, machine_id: 'm5', scores: scoresFor(round, [90, 70, 60]), now: 4_000 });
    const tallied = tallyRound({ round: judge.round, now: 5_000 });
    assert.equal(tallied.ok, true);
    const built = buildRefineCandidates({ round: tallied.round });
    assert.equal(built.ok, true, JSON.stringify(built));
    const opened = openRefinement({ round: tallied.round, candidates: built.candidates, now: 5_050 });
    assert.equal(opened.ok, true, JSON.stringify(opened));

    const makeScores = (offset) =>
      Object.fromEntries(
        built.candidates.map((candidate, index) => [
          candidate.candidate_id,
          {
            total: 70 + index * 3 + offset,
            dimensions: Object.fromEntries(REFINE_SCORE_DIMENSIONS.map((dimension) => [dimension, 70 + offset])),
          },
        ]),
      );
    const advisory = addRefineBallot({
      round: opened.round,
      machine_id: 'm1',
      scores: makeScores(20),
      now: 5_100,
    });
    assert.equal(advisory.advisory, true);
    const final = addRefineBallot({
      round: advisory.round,
      machine_id: 'm5',
      scores: makeScores(0),
      now: 5_200,
    });
    assert.equal(final.advisory, false);
    const refined = tallyRefinement({ round: final.round, now: 6_000 });
    assert.equal(refined.ok, true, JSON.stringify(refined));
    assert.equal(refined.refine_tally.n_plus_one, true);
    assert.equal(refined.refine_tally.advisory_ballots, 1);
    assert.equal(refined.refine_tally.final_ballot_machine_ids.length, 1);
    assert.equal(
      Object.keys(refined.refine_tally.ranking[0].dimensions).every((dimension) =>
        REFINE_SCORE_DIMENSIONS.includes(dimension),
      ),
      true,
    );
  });
});
