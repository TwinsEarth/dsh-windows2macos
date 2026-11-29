#!/usr/bin/env node
/**
 * P-1 offline controlled experiment: take-best vs fused candidate.
 *
 * This is deliberately a *statistical* harness, not a production judge. Each "judge" is a
 * deterministic synthetic scorer over labelled sections, so the experiment can verify the
 * N/N+1 comparability rule and the decision gate without pretending to prove product gain.
 *
 * The actual protocol functions (`createRound`, `normalizeProposal`, `addProposal`,
 * `closeProposalWindow`, `addBallot`, `tallyRound`) are used unchanged. That matters: the
 * experiment must measure the merge candidate the service would actually produce, not a
 * hand-written summary in the script.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

import {
  addBallot,
  addProposal,
  closeProposalWindow,
  createRound,
  normalizeProposal,
  tallyRound,
} from '../src/plugin/fleet-joint/protocol.mjs';

const MACHINES = [
  { machine_id: 'm1', name: 'ToFuture' },
  { machine_id: 'm2', name: 'macmini' },
  { machine_id: 'm3', name: 'IM2A' },
  { machine_id: 'm4', name: 'HSD' },
];

const JUDGE_BIASES = [2, -1, 0, 3];
const PROPOSAL_PENALTIES = [0, 0, -4, -4];

/** Topics and their synthetic quality. The quality is NOT written into the proposal text. */
const TOPIC_QUALITY = Object.freeze({
  overview: 92,
  execution: 86,
  verification: 80,
  observability: 96,
  rollback: 78,
  performance: 72,
});

function seeded(seed) {
  let state = 2166136261 >>> 0;
  for (const char of String(seed)) {
    state ^= char.charCodeAt(0);
    state = Math.imul(state, 16777619) >>> 0;
  }
  return function next() {
    state += 0x6d2b79f5;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function noise(seed, span = 8) {
  return (seeded(seed)() * 2 - 1) * span;
}

function clamp(value) {
  return Math.max(0, Math.min(100, Number(value.toFixed(4))));
}

function section(topic, body) {
  return { title: topic, content: `[${topic}] ${body}` };
}

function qualityOfSection(entry) {
  const match = /^\[([a-z_]+)\]/.exec(String(entry?.content ?? ''));
  return match === null ? 60 : (TOPIC_QUALITY[match[1]] ?? 60);
}

function qualityOfSections(sections) {
  if (!Array.isArray(sections) || sections.length === 0) return 60;
  const sum = sections.reduce((total, entry) => total + qualityOfSection(entry), 0);
  return sum / sections.length;
}

function judgeScore({ sections, judgeIndex, seed, penalty = 0 }) {
  const base = qualityOfSections(sections);
  // The judge sees the same text; bias and noise are the synthetic analogue of calibration.
  return clamp(base + JUDGE_BIASES[judgeIndex] + noise(seed, 5) + penalty);
}

function fixtureTask(index) {
  const winner = [
    section('overview', `Task ${index}: bounded change with rollback plan`),
    section('execution', `Task ${index}: staged edits and deterministic checks`),
    section('verification', `Task ${index}: tests and acceptance evidence`),
  ];
  const runnerUp = [
    section('overview', `Task ${index}: alternative lower-cost route`),
    section('execution', `Task ${index}: alternative implementation`),
    section('observability', `Task ${index}: metrics and trace evidence`),
  ];
  const duplicateA = winner.map((entry) => ({ ...entry }));
  const duplicateB = winner.map((entry) => ({ ...entry }));

  // The duplicate proposals deliberately repeat the winner's bytes. They must not create
  // supplement sections, or the synthetic fixture would be testing duplicate injection.
  return {
    title: `fusion experiment task ${index}`,
    proposals: [
      { machine_id: MACHINES[0].machine_id, sections: winner, penalty: PROPOSAL_PENALTIES[0] },
      { machine_id: MACHINES[1].machine_id, sections: runnerUp, penalty: PROPOSAL_PENALTIES[1] },
      { machine_id: MACHINES[2].machine_id, sections: duplicateA, penalty: PROPOSAL_PENALTIES[2] },
      { machine_id: MACHINES[3].machine_id, sections: duplicateB, penalty: PROPOSAL_PENALTIES[3] },
    ],
  };
}

function createTaskRound(task, index) {
  const created = createRound({
    mode: 'planB',
    task: { title: task.title, brief: 'P-1 fusion experiment fixture', priority: 'high' },
    initiator: MACHINES[0],
    participants: MACHINES,
    now: 1_700_000_000_000 + index * 100_000,
    proposal_window_ms: 10_000,
    score_window_ms: 10_000,
    collab_mode: 'professional',
    importance: 'critical',
  });
  if (created.ok !== true) throw new Error(`createRound failed: ${JSON.stringify(created)}`);

  let round = created.round;
  for (const [proposalIndex, proposal] of task.proposals.entries()) {
    const normalized = normalizeProposal({
      round_id: round.round_id,
      machine_id: proposal.machine_id,
      sections: proposal.sections,
      now: 1_700_000_000_100 + index * 100_000 + proposalIndex,
    });
    if (normalized.ok !== true) throw new Error(`normalizeProposal failed: ${JSON.stringify(normalized)}`);
    const added = addProposal({
      round,
      proposal: normalized.proposal,
      now: 1_700_000_000_200 + index * 100_000 + proposalIndex,
    });
    if (added.ok !== true) throw new Error(`addProposal failed: ${JSON.stringify(added)}`);
    round = added.round;
  }

  const closed = closeProposalWindow({
    round,
    now: 1_700_000_000_900 + index * 100_000,
    force: true,
  });
  if (closed.ok !== true) throw new Error(`closeProposalWindow failed: ${JSON.stringify(closed)}`);
  round = closed.round;

  for (const [judgeIndex, judge] of MACHINES.entries()) {
    const scores = {};
    for (const [proposalIndex, proposal] of round.proposals.entries()) {
      scores[proposal.proposal_id] = judgeScore({
        sections: proposal.sections,
        judgeIndex,
        seed: `initial-${index}-${judgeIndex}-${proposalIndex}`,
        penalty: task.proposals[proposalIndex]?.penalty ?? 0,
      });
    }
    const ballot = addBallot({ round, machine_id: judge.machine_id, scores, now: 1_700_000_001_000 + index * 100_000 });
    if (ballot.ok !== true) throw new Error(`addBallot failed: ${JSON.stringify(ballot)}`);
    round = ballot.round;
  }

  const tallied = tallyRound({
    round,
    now: 1_700_000_001_100 + index * 100_000,
    allow_partial: false,
  });
  if (tallied.ok !== true) throw new Error(`tallyRound failed: ${JSON.stringify(tallied)}`);
  return { round, tallied };
}

function originalCandidates(task, tallied) {
  return tallied.round.proposals.map((proposal, proposalIndex) => ({
    candidate_id: proposal.proposal_id,
    kind: 'original',
    sections: proposal.sections,
    penalty: task.proposals[proposalIndex]?.penalty ?? 0,
  }));
}

/**
 * One arm is one N+1 ballot: the original N candidates plus exactly one merge candidate.
 * The take-best score and the merge score therefore come from the same judge and candidate set.
 */
function scoreArm({ task, tallied, index, label, candidateSections }) {
  const originals = originalCandidates(task, tallied);
  const candidate = {
    candidate_id: label,
    kind: label,
    sections: candidateSections,
    penalty: 0,
  };
  const candidates = [...originals, candidate];
  const perJudge = [];

  for (const [judgeIndex, judge] of MACHINES.entries()) {
    const scores = {};
    for (const [candidateIndex, entry] of candidates.entries()) {
      scores[entry.candidate_id] = judgeScore({
        sections: entry.sections,
        judgeIndex,
        seed: `refine-${label}-${index}-${judgeIndex}-${candidateIndex}`,
        penalty: entry.penalty,
      });
    }
    const originalScores = originals.map((entry) => scores[entry.candidate_id]);
    const takeBest = Math.max(...originalScores);
    const mergeScore = scores[label];
    perJudge.push({
      judge: judge.machine_id,
      take_best_score: takeBest,
      merge_score: mergeScore,
      winner_score: scores[tallied.tally.winner_proposal_id] ?? null,
      // A paired delta may be negative; only individual candidate scores are clamped to 0..100.
      delta: Number((mergeScore - takeBest).toFixed(4)),
    });
  }

  const taskDelta = perJudge.reduce((total, entry) => total + entry.delta, 0) / perJudge.length;
  return {
    label,
    n_candidates: candidates.length,
    n_original: originals.length,
    same_ballot: true,
    take_best_score: Number((perJudge.reduce((total, entry) => total + entry.take_best_score, 0) / perJudge.length).toFixed(4)),
    merge_score: Number((perJudge.reduce((total, entry) => total + entry.merge_score, 0) / perJudge.length).toFixed(4)),
    winner_score: Number((perJudge.reduce((total, entry) => total + (entry.winner_score ?? 0), 0) / perJudge.length).toFixed(4)),
    delta: Number(taskDelta.toFixed(4)),
    judge_deltas: perJudge,
    merged_sections: candidateSections.length,
    supplement_count: candidateSections.filter((entry) => entry.source === 'supplement').length,
    winner_sections: tallied.round.proposals.find((proposal) => proposal.proposal_id === tallied.tally.winner_proposal_id)?.sections.length ?? 0,
  };
}

/**
 * Manual reorg rule for the experiment: keep every winner section, and only add a unique
 * supplement whose standalone quality is at least the winner's own average. This is the
 * operator-side rule the protocol document describes; the service's all-unique-section merge
 * is measured separately as a diagnostic, not as the primary arm.
 */
function manualSections(tallied) {
  const winnerSections = tallied.final_plan.sections.filter((entry) => entry.source === 'winner');
  const winnerQuality = qualityOfSections(winnerSections);
  return tallied.final_plan.sections.filter(
    (entry) => entry.source === 'winner' || (entry.source === 'supplement' && qualityOfSection(entry) >= winnerQuality),
  );
}

function scoreRefinement(task, tallied, index) {
  return {
    manual: scoreArm({ task, tallied, index, label: 'manual', candidateSections: manualSections(tallied) }),
    service: scoreArm({ task, tallied, index, label: 'service', candidateSections: tallied.final_plan.sections }),
  };
}

function bootstrap(taskDeltas, iterations = 10_000, seed = 'fusion-bootstrap') {
  if (taskDeltas.length === 0) return { low: null, high: null };
  const rng = seeded(seed);
  const samples = [];
  for (let iteration = 0; iteration < iterations; iteration++) {
    let sum = 0;
    for (let i = 0; i < taskDeltas.length; i++) sum += taskDeltas[Math.floor(rng() * taskDeltas.length)];
    samples.push(sum / taskDeltas.length);
  }
  samples.sort((left, right) => left - right);
  const low = samples[Math.floor(samples.length * 0.025)];
  const high = samples[Math.floor(samples.length * 0.975) - 1];
  return { low: Number(low.toFixed(4)), high: Number(high.toFixed(4)), iterations };
}

function parseArgs(argv) {
  const values = { tasks: 30, judges: 4, seed: 'fusion-p1', out: resolve('docs/FLEET-FUSION-EXPERIMENT-RESULT.json') };
  for (const arg of argv.slice(2)) {
    if (arg.startsWith('--tasks=')) values.tasks = Number(arg.slice('--tasks='.length));
    else if (arg.startsWith('--judges=')) values.judges = Number(arg.slice('--judges='.length));
    else if (arg.startsWith('--seed=')) values.seed = arg.slice('--seed='.length);
    else if (arg.startsWith('--out=')) values.out = resolve(arg.slice('--out='.length));
    else if (arg === '--help' || arg === '-h') values.help = true;
  }
  if (!Number.isInteger(values.tasks) || values.tasks < 1 || values.tasks > 500) throw new Error('--tasks must be 1..500');
  if (values.judges !== 4) throw new Error('--judges must be 4 for the four-machine fixture');
  return values;
}

function main() {
  const options = parseArgs(process.argv);
  if (options.help) {
    process.stdout.write('node scripts/fleet-fusion-experiment.mjs --tasks=30 --judges=4 --seed=fusion-p1 --out=docs/FLEET-FUSION-EXPERIMENT-RESULT.json\n');
    return;
  }

  const results = [];
  for (let index = 0; index < options.tasks; index++) {
    const task = fixtureTask(index);
    const { tallied } = createTaskRound(task, index);
    const refinement = scoreRefinement(task, tallied, index);
    const winner = tallied.round.proposals.find((proposal) => proposal.proposal_id === tallied.tally.winner_proposal_id);
    results.push({
      task_index: index,
      winner_proposal_id: tallied.tally.winner_proposal_id,
      winner_machine_id: tallied.tally.winner_machine_id,
      winner_sections: winner?.sections.length ?? null,
      supplement_count: tallied.tally.supplements.length,
      initial_winner_score: tallied.tally.ranking[0]?.sum ?? null,
      ...refinement,
    });
  }

  const taskDeltas = results.map((entry) => entry.manual.delta);
  const serviceDeltas = results.map((entry) => entry.service.delta);
  const meanDelta = taskDeltas.reduce((total, value) => total + value, 0) / taskDeltas.length;
  const wins = taskDeltas.filter((value) => value > 0).length;
  const ties = taskDeltas.filter((value) => value === 0).length;
  const ci = bootstrap(taskDeltas, 10_000, `${options.seed}-bootstrap`);
  const serviceCi = bootstrap(serviceDeltas, 10_000, `${options.seed}-service-bootstrap`);
  const winRate = wins / taskDeltas.length;
  const passed = ci.low !== null && ci.low > 0 && winRate >= 0.6;
  const verdict = ci.low !== null && ci.low > 0
    ? 'supported'
    : ci.high !== null && ci.high < 0
      ? 'not_supported'
      : 'inconclusive';


  const fixtureSha = createHash('sha256');
  for (let index = 0; index < options.tasks; index++) {
    const task = fixtureTask(index);
    fixtureSha.update(JSON.stringify({ title: task.title, proposals: task.proposals.map((proposal) => proposal.sections) }));
  }

  const report = {
    schema: 'fleet-fusion-experiment/v1',
    experiment: 'P-1 take-best vs manual reorg (service all-unique merge as diagnostic)',
    generated_at: new Date().toISOString(),
    synthetic_only: true,
    not_production_evidence: true,
    seed: options.seed,
    design: {
      n_tasks: results.length,
      n_judges: options.judges,
      n_original: 4,
      n_plus_1: 5,
      same_ballot: true,
      paired_by: ['task', 'judge'],
      bootstrap_unit: 'task',
      bootstrap_iterations: 10_000,
      primary_metric: 'mean(score(manual_reorg) - max(score(original))) over tasks',
      secondary_metric: 'mean(score(service_all_unique_merge) - max(score(original))) over tasks',
      decision_gate: { ci_low_gt_zero: true, min_win_rate: 0.6 },
    },
    aggregate: {
      mean_delta: Number(meanDelta.toFixed(4)),
      bootstrap_95_ci: ci,
      win_rate: Number(winRate.toFixed(4)),
      tie_rate: Number(ties / taskDeltas.length).toFixed(4),
      wins,
      losses: taskDeltas.filter((value) => value < 0).length,
      verdict,
      passed,
      service_diagnostic: {
        mean_delta: Number((serviceDeltas.reduce((total, value) => total + value, 0) / serviceDeltas.length).toFixed(4)),
        bootstrap_95_ci: serviceCi,
        win_rate: Number((serviceDeltas.filter((value) => value > 0).length / serviceDeltas.length).toFixed(4)),
      },
    },
    fixture_sha256: fixtureSha.digest('hex'),
    tasks: results,
    warnings: [
      'Synthetic judges score labelled sections; this harness proves comparability and statistical wiring, not real-world fusion gain.',
      'Real decision requires four-machine scores or independent human/LLM judges recorded as artifacts; do not cite this report as production evidence.',
    ],
  };

  mkdirSync(dirname(options.out), { recursive: true });
  writeFileSync(options.out, JSON.stringify(report, null, 2) + '\n', 'utf8');
  process.stdout.write(
    `tasks=${report.design.n_tasks} judges=${report.design.n_judges} n_plus_1=${report.design.n_plus_1} ` +
    `mean_delta=${report.aggregate.mean_delta} ci=[${ci.low}, ${ci.high}] ` +
    `win_rate=${report.aggregate.win_rate} verdict=${report.aggregate.verdict} => ${options.out}\n`,
  );
}

main();
