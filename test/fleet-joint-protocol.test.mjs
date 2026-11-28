/** 联合编队协议：PlanA/PlanB、评分补全、30 分钟进度、1 小时弃权与闭环门禁。 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  addBallot,
  addMemory,
  addProposal,
  addRefineBallot,
  addReport,
  applyReceivedTally,
  applyReceivedRefineOpen,
  applyReceivedRefineTally,
  buildRefineCandidates,
  openRefinement,
  tallyRefinement,
  abandonmentCandidates,
  buildReassignment,
  closeProposalWindow,
  createRound,
  markRunning,
  normalizeProposal,
  progressSnapshot,
  recordCloseout,
  recordPlan,
  tallyRound,
  tickRound,
  ROUND_STATUS,
  PROPOSAL_WINDOW_MS,
  PROGRESS_INTERVAL_MS,
  ABANDON_AFTER_MS,
} from '../src/plugin/fleet-joint/protocol.mjs';

const MACHINES = [
  { machine_id: 'm1', name: 'ToFuture' },
  { machine_id: 'm2', name: 'macmini' },
  { machine_id: 'm3', name: 'IM2A' },
  { machine_id: 'm4', name: 'HSD' },
];

function task(overrides = {}) {
  return {
    title: '联合编队测试',
    brief: '四台机器联合开发一个模块，要求真机闭环。',
    priority: 'high',
    ...overrides,
  };
}

function fakePlan(assignments = { m1: 's1', m2: 's2', m3: 's3', m4: 's4' }) {
  return {
    plan_sha256: 'a'.repeat(64),
    steps: Object.entries(assignments).map(([machine_id, step_id]) => ({
      step_id,
      machine_id,
      command_hash: `cmd-${step_id}`,
      depends_on: [],
      write_scope: [`${step_id}.txt`],
    })),
  };
}

function opened(mode = 'planA', now = 1_000) {
  const created = createRound({ mode, task: task(), initiator: MACHINES[0], participants: MACHINES, now });
  assert.equal(created.ok, true);
  return created.round;
}

describe('PlanA 发起-分析-拆解', () => {
  it('四机 round 进入 analysis；发起机可记录分析与步骤并生成 planned', () => {
    const round = opened('planA');
    assert.equal(round.status, ROUND_STATUS.ANALYSIS);
    assert.equal(round.participants.length, 4);
    const recorded = recordPlan({
      round,
      analysis: {
        summary: '按模块拆分',
        approach: '四机并行',
        risks: ['P2P 不可用'],
        workstreams: ['协议', '测试'],
      },
      plan: fakePlan(),
      steps: fakePlan().steps,
      now: 2_000,
    });
    assert.equal(recorded.ok, true, JSON.stringify(recorded));
    assert.equal(recorded.round.status, ROUND_STATUS.PLANNED);
    assert.deepEqual(recorded.round.assignments, { m1: ['s1'], m2: ['s2'], m3: ['s3'], m4: ['s4'] });
  });

  it('非参与机器上的步骤被拒绝，不能把任务偷偷发给编队外机器', () => {
    const round = opened('planA');
    const recorded = recordPlan({
      round,
      analysis: { summary: 'x' },
      plan: fakePlan({ m1: 's1', outsider: 's2' }),
      steps: [],
      now: 2_000,
    });
    assert.equal(recorded.ok, false);
    assert.equal(recorded.code, 'JOINT_STEP_MACHINE_NOT_PARTICIPANT');
  });

  it('planned 才能进入 running；无计划不允许启动', () => {
    const round = opened('planA');
    const blocked = markRunning({ round, now: 1_500 });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.code, 'JOINT_ROUND_NOT_PLANNED');
    const recorded = recordPlan({
      round,
      analysis: { summary: 'x' },
      plan: fakePlan(),
      steps: [],
      now: 2_000,
    });
    const running = markRunning({
      round: recorded.round,
      now: 3_000,
      dispatch_evidence: { task_ids: ['t1'] },
    });
    assert.equal(running.ok, true);
    assert.equal(running.round.status, ROUND_STATUS.RUNNING);
  });
});

describe('PlanB 10 分钟收案', () => {
  it('开窗后接受参与机器方案；到点关窗后拒绝新方案', () => {
    const round = opened('planB');
    assert.equal(round.status, ROUND_STATUS.COLLECTING);
    const proposal = normalizeProposal({
      round_id: round.round_id,
      machine_id: 'm1',
      text: '## 方案\n先写协议再联调',
      now: 2_000,
    });
    assert.equal(proposal.ok, true);
    const first = addProposal({ round, proposal: proposal.proposal, now: 2_000 });
    assert.equal(first.ok, true);
    const late = normalizeProposal({
      round_id: round.round_id,
      machine_id: 'm2',
      text: '## 晚到方案\n不应该收',
      now: round.proposal_deadline_at + 1,
    });
    const rejected = addProposal({
      round: first.round,
      proposal: late.proposal,
      now: round.proposal_deadline_at + 1,
    });
    assert.equal(rejected.ok, false);
    assert.equal(rejected.code, 'JOINT_PROPOSAL_WINDOW_CLOSED');
    const closed = closeProposalWindow({ round: first.round, now: round.proposal_deadline_at });
    assert.equal(closed.ok, true);
    assert.equal(closed.round.status, ROUND_STATUS.SCORING);
    assert.equal(round.proposal_window_ms, PROPOSAL_WINDOW_MS);
  });

  it('同机第二份方案被拒绝；同一方案重复到达幂等', () => {
    const round = opened('planB');
    const first = normalizeProposal({
      round_id: round.round_id,
      machine_id: 'm1',
      text: '## 方案\nA',
      now: 2_000,
    });
    const second = normalizeProposal({
      round_id: round.round_id,
      machine_id: 'm1',
      text: '## 方案\nB',
      now: 2_100,
    });
    const added = addProposal({ round, proposal: first.proposal, now: 2_000 });
    assert.equal(added.ok, true);
    const duplicate = addProposal({ round: added.round, proposal: first.proposal, now: 2_500 });
    assert.equal(duplicate.ok, true);
    assert.equal(duplicate.reused, true);
    const other = addProposal({ round: added.round, proposal: second.proposal, now: 2_500 });
    assert.equal(other.ok, false);
    assert.equal(other.code, 'JOINT_PROPOSAL_DUPLICATE_MACHINE');
  });
});

describe('PlanB 评分-选优-差异补全', () => {
  function collected() {
    const round = opened('planB');
    const bodies = {
      m1: '## 架构\n冠军方案：统一状态机 + 审批门\n## 测试\n端到端测试',
      m2: '## 架构\n第二方案：分层队列\n## 独有补充\n第二方案独有的可观测面板',
      m3: '## 架构\n第三方案：事件总线\n## 第三补充\n第三方案独有的回放与审计',
      m4: '## 架构\n与冠军相同的方向\n## 冠军重复段\n冠军已有',
    };
    let current = round;
    for (const [machine_id, body] of Object.entries(bodies)) {
      const normalized = normalizeProposal({ round_id: round.round_id, machine_id, text: body, now: 2_000 });
      assert.equal(normalized.ok, true);
      const added = addProposal({ round: current, proposal: normalized.proposal, now: 2_000 });
      assert.equal(added.ok, true);
      current = added.round;
    }
    const closed = closeProposalWindow({ round: current, now: round.proposal_deadline_at });
    current = closed.round;
    const ids = Object.fromEntries(
      current.proposals.map((proposal) => [proposal.machine_id, proposal.proposal_id]),
    );
    const votes = {
      m1: { [ids.m1]: 95, [ids.m2]: 80, [ids.m3]: 70, [ids.m4]: 50 },
      m2: { [ids.m1]: 92, [ids.m2]: 85, [ids.m3]: 72, [ids.m4]: 48 },
      m3: { [ids.m1]: 90, [ids.m2]: 82, [ids.m3]: 75, [ids.m4]: 55 },
      m4: { [ids.m1]: 88, [ids.m2]: 79, [ids.m3]: 71, [ids.m4]: 60 },
    };
    for (const [machine_id, scores] of Object.entries(votes)) {
      const ballot = addBallot({ round: current, machine_id, scores, now: 2_500 });
      assert.equal(ballot.ok, true, JSON.stringify(ballot));
      current = ballot.round;
    }
    return { round: current, ids };
  }

  it('冠军按总分选出；第二/第三名的独有段落补进最终方案', () => {
    const { round } = collected();
    const tallied = tallyRound({ round, now: 3_000 });
    assert.equal(tallied.ok, true, JSON.stringify(tallied));
    assert.equal(tallied.tally.winner_machine_id, 'm1');
    assert.ok(tallied.final_plan.text.includes('统一状态机'));
    assert.ok(tallied.final_plan.text.includes('第二方案独有的可观测面板'));
    assert.ok(tallied.final_plan.text.includes('第三方案独有的回放与审计'));
    assert.equal(tallied.final_plan.text.includes('冠军已有'), false);
    assert.equal(tallied.round.status, ROUND_STATUS.TALLIED);
  });

  it('参与机只接受发起机 tally，并校验最终文本哈希；重复 tally 幂等', () => {
    const { round } = collected();
    const tally = tallyRound({ round, now: 3_000 });
    assert.equal(tally.ok, true, JSON.stringify(tally));
    const applied = applyReceivedTally({
      round,
      from: 'm1',
      final_plan: tally.final_plan,
      tally: tally.tally,
      now: 3_100,
    });
    assert.equal(applied.ok, true, JSON.stringify(applied));
    assert.equal(applied.round.status, ROUND_STATUS.TALLIED);
    assert.equal(applied.round.final_plan.text, tally.final_plan.text);
    const again = applyReceivedTally({
      round: applied.round,
      from: 'm1',
      final_plan: tally.final_plan,
      tally: tally.tally,
      now: 3_200,
    });
    assert.equal(again.ok, true);
    assert.equal(again.reused, true);
    const spoofed = applyReceivedTally({
      round,
      from: 'm2',
      final_plan: tally.final_plan,
      tally: tally.tally,
      now: 3_100,
    });
    assert.equal(spoofed.ok, false);
    assert.equal(spoofed.code, 'JOINT_TALLY_NOT_INITIATOR');
    const tampered = {
      ...tally.tally,
      final_sha256: '0'.repeat(64),
    };
    const bad = applyReceivedTally({
      round,
      from: 'm1',
      final_plan: tally.final_plan,
      tally: tampered,
      now: 3_100,
    });
    assert.equal(bad.ok, false);
    assert.equal(bad.code, 'JOINT_TALLY_HASH_MISMATCH');
  });

  it('二次评分：冠军草稿、融合稿、第二名三选一；只接受完整候选票', () => {
    const { round } = collected();
    const tallied = tallyRound({ round, now: 3_000 });
    assert.equal(tallied.ok, true, JSON.stringify(tallied));
    const built = buildRefineCandidates({ round: tallied.round, max_candidates: 3 });
    assert.equal(built.ok, true, JSON.stringify(built));
    assert.equal(built.candidates.length, 3);
    assert.equal(built.candidates[0].kind, 'winner_draft');
    assert.equal(built.candidates[1].kind, 'blended');
    assert.equal(built.candidates[1].merge_mode, 'whole_text_blended');
    const opened = openRefinement({
      round: tallied.round,
      candidates: built.candidates,
      now: 3_100,
    });
    assert.equal(opened.ok, true, JSON.stringify(opened));
    assert.equal(opened.round.refine_candidates.length, 3);
    const ids = opened.round.refine_candidates.map((candidate) => candidate.candidate_id);
    const scores = {
      m1: { [ids[0]]: 99, [ids[1]]: 98, [ids[2]]: 70 },
      m2: { [ids[0]]: 70, [ids[1]]: 96, [ids[2]]: 80 },
      m3: { [ids[0]]: 65, [ids[1]]: 97, [ids[2]]: 85 },
      m4: { [ids[0]]: 60, [ids[1]]: 95, [ids[2]]: 90 },
    };
    let current = opened.round;
    for (const [machine, ballot] of Object.entries(scores)) {
      const added = addRefineBallot({ round: current, machine_id: machine, scores: ballot, now: 3_200 });
      assert.equal(added.ok, true, JSON.stringify(added));
      current = added.round;
    }
    const refined = tallyRefinement({ round: current, now: 3_300 });
    assert.equal(refined.ok, true, JSON.stringify(refined));
    assert.equal(refined.refined_final_plan.kind, 'blended');
    assert.equal(refined.refined_final_plan.merge_mode, 'whole_text_blended');
    assert.ok(refined.refined_final_plan.text.includes('第二方案独有的可观测面板'));
    const missing = tallyRefinement({
      round: { ...current, refine_ballots: { m1: current.refine_ballots.m1 } },
      now: 3_400,
    });
    assert.equal(missing.ok, false);
    assert.equal(missing.code, 'JOINT_SCORE_INCOMPLETE');
    const peerOpen = applyReceivedRefineOpen({
      round: tallied.round,
      from: 'm1',
      candidates: built.candidates,
      now: 3_500,
    });
    assert.equal(peerOpen.ok, true, JSON.stringify(peerOpen));
    const peerTally = applyReceivedRefineTally({
      round: peerOpen.round,
      from: 'm1',
      refine_tally: refined.refine_tally,
      refined_final_plan: refined.refined_final_plan,
      now: 3_600,
    });
    assert.equal(peerTally.ok, true, JSON.stringify(peerTally));
    assert.equal(peerTally.round.refined_final_plan.text, refined.refined_final_plan.text);
  });

  it('评分未到齐默认拒绝；显式 allow_partial 才汇总并标记 partial', () => {
    const { round } = collected();
    // 重新构造一个只有 3 张票的 round：删掉 m4 的票，验证默认拒绝。
    const withoutM4 = { ...round, ballots: { ...round.ballots } };
    delete withoutM4.ballots.m4;
    const strict = tallyRound({ round: withoutM4, now: 3_000 });
    assert.equal(strict.ok, false);
    assert.equal(strict.code, 'JOINT_SCORE_INCOMPLETE');
    const partial = tallyRound({ round: withoutM4, now: 3_000, allow_partial: true });
    assert.equal(partial.ok, true);
    assert.equal(partial.tally.partial, true);
    assert.deepEqual(partial.tally.missing_machine_ids, ['m4']);
  });

  it('低于两票不汇总；同一评分机器改票被拒绝', () => {
    const { round } = collected();
    const one = { ...round, ballots: { m1: round.ballots.m1 } };
    const quorum = tallyRound({ round: one, now: 3_000, allow_partial: true });
    assert.equal(quorum.ok, false);
    assert.equal(quorum.code, 'JOINT_SCORE_QUORUM');
    const changed = addBallot({
      round,
      machine_id: 'm1',
      scores: { ...round.ballots.m1.scores, [round.proposals[0].proposal_id]: 100 },
      now: 3_100,
    });
    assert.equal(changed.ok, false);
    assert.equal(changed.code, 'JOINT_BALLOT_DUPLICATE_CHANGED');
  });
});

describe('进度与弃权重派', () => {
  it('30 分钟无汇报产生 overdue；不自动把机器判失败', () => {
    const round = opened('planA');
    const planned = recordPlan({
      round,
      analysis: { summary: 'x' },
      plan: fakePlan(),
      steps: [],
      now: 2_000,
    }).round;
    const running = markRunning({ round: planned, now: 3_000 }).round;
    const now = 3_000 + PROGRESS_INTERVAL_MS + 1;
    const snapshot = progressSnapshot(running, now);
    assert.equal(
      snapshot.machines.every((machine) => machine.overdue),
      true,
    );
    const ticked = tickRound({ round: running, now });
    assert.equal(ticked.ok, true);
    assert.ok(ticked.events.some((event) => event.type === 'progress.overdue'));
    assert.equal(ticked.round.status, ROUND_STATUS.RUNNING);
  });

  it('其他机器都完成 1 小时后，最后一台被标记弃权并生成需审批的重派建议', () => {
    const round = opened('planA');
    const planned = recordPlan({
      round,
      analysis: { summary: 'x' },
      plan: fakePlan(),
      steps: [],
      now: 2_000,
    }).round;
    const running = markRunning({ round: planned, now: 3_000 }).round;
    let current = running;
    const doneAt = 10_000;
    for (const [machine_id, step_id] of [
      ['m2', 's2'],
      ['m3', 's3'],
      ['m4', 's4'],
    ]) {
      const added = addReport({
        round: current,
        machine_id,
        step_id,
        status: 'done',
        percent: 100,
        summary: '完成',
        now: doneAt,
      });
      assert.equal(added.ok, true);
      current = added.round;
    }
    const candidateAt = doneAt + ABANDON_AFTER_MS + 1;
    const candidates = abandonmentCandidates(current, candidateAt);
    assert.equal(candidates.length, 1);
    assert.equal(candidates[0].machine_id, 'm1');
    const built = buildReassignment({ round: current, candidate: candidates[0], now: candidateAt });
    assert.equal(built.ok, true);
    assert.equal(built.reassignment.requires_operator_approval, true);
    // 3.8.2: node is `unknown`, not proven read-only, so it must not be auto-redispatched.
    assert.equal(built.reassignment.reassigned_steps.length, 0);
    assert.equal(built.reassignment.manual_queue_steps.length, 1);
    assert.equal(built.reassignment.manual_queue_steps[0].step_id, 's1');
    assert.notEqual(built.reassignment.manual_queue_steps[0].side_effect, 'read_only');
    const ticked = tickRound({ round: current, now: candidateAt });
    assert.equal(ticked.round.status, ROUND_STATUS.REASSIGNMENT_REQUIRED);
    assert.deepEqual(ticked.round.abandoned_machines, ['m1']);
    assert.equal(ticked.round.reassignment.requires_operator_approval, true);
    const late = addReport({
      round: ticked.round,
      machine_id: 'm1',
      step_id: 's1',
      status: 'done',
      percent: 100,
      summary: '迟到的完成',
      now: candidateAt + 5_000,
    });
    assert.equal(late.ok, false);
    assert.equal(late.code, 'JOINT_MACHINE_ABANDONED');
    const noTarget = buildReassignment({
      round: { ...current, abandoned_machines: ['m2', 'm3', 'm4'] },
      candidate: candidates[0],
      now: candidateAt,
    });
    assert.equal(noTarget.ok, false);
    assert.equal(noTarget.code, 'JOINT_NO_REASSIGNMENT_TARGET');
  });

  it('最后一台机器自己先完成一个步骤，不能把 1 小时弃权时钟往后推', () => {
    const round = opened('planA');
    const plan = fakePlan({ m1: 's1a', m2: 's2', m3: 's3', m4: 's4' });
    plan.steps.push({
      step_id: 's1b',
      machine_id: 'm1',
      command_hash: 'cmd-s1b',
      depends_on: [],
      write_scope: ['s1b.txt'],
    });
    const planned = recordPlan({
      round,
      analysis: { summary: 'm1 两个步骤' },
      plan,
      steps: plan.steps,
      now: 2_000,
    }).round;
    const running = markRunning({ round: planned, now: 3_000 }).round;
    let current = running;
    // Other machines finish at 10s.
    for (const [machine_id, step_id] of [
      ['m2', 's2'],
      ['m3', 's3'],
      ['m4', 's4'],
    ]) {
      current = addReport({
        round: current,
        machine_id,
        step_id,
        status: 'done',
        percent: 100,
        now: 10_000,
      }).round;
    }
    // The lagging machine reports one of its two steps much later; s1b is still pending.
    current = addReport({
      round: current,
      machine_id: 'm1',
      step_id: 's1a',
      status: 'done',
      percent: 100,
      now: 50_000,
    }).round;
    const candidates = abandonmentCandidates(current, 10_000 + ABANDON_AFTER_MS + 1);
    assert.equal(candidates.length, 1);
    assert.equal(candidates[0].machine_id, 'm1');
    assert.equal(candidates[0].since_last_other_done_ms, ABANDON_AFTER_MS + 1);
  });

  it('所有步骤 done 后进入 verifying，不能直接宣称发布完成', () => {
    const round = opened('planA');
    const planned = recordPlan({
      round,
      analysis: { summary: 'x' },
      plan: fakePlan(),
      steps: [],
      now: 2_000,
    }).round;
    const running = markRunning({ round: planned, now: 3_000 }).round;
    let current = running;
    for (const [machine_id, step_id] of [
      ['m1', 's1'],
      ['m2', 's2'],
      ['m3', 's3'],
      ['m4', 's4'],
    ]) {
      current = addReport({
        round: current,
        machine_id,
        step_id,
        status: 'done',
        percent: 100,
        summary: '完成',
        now: 10_000,
      }).round;
    }
    const ticked = tickRound({ round: current, now: 10_001 });
    assert.equal(ticked.round.status, ROUND_STATUS.VERIFYING);
  });
});

describe('队长闭环与记忆', () => {
  it('缺任一硬门禁就拒绝闭环', () => {
    const round = opened('planA');
    const missing = recordCloseout({
      round,
      checks: { tests: true, real_machine: true, package: false, gate: true, deploy: true },
    });
    assert.equal(missing.ok, false);
    assert.equal(missing.code, 'JOINT_CLOSEOUT_INCOMPLETE');
    assert.deepEqual(missing.detail.missing, ['package']);
  });

  it('全部门禁通过只到 release_ready，release_executed 永远 false', () => {
    const round = opened('planA');
    const closed = recordCloseout({
      round,
      checks: { tests: true, real_machine: true, package: true, gate: true, deploy: true, release: true },
      retrospective: '四机联调完成',
    });
    assert.equal(closed.ok, true);
    assert.equal(closed.round.status, ROUND_STATUS.RELEASE_READY);
    assert.equal(closed.closeout.release_executed, false);
  });

  it('记忆写入拒绝私钥、token 和密钥赋值，不保存半脱敏内容', () => {
    const round = opened('planA');
    for (const text of [
      '-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----',
      'operatorToken=0123456789abcdef',
      'ghp_0123456789abcdefghij',
    ]) {
      const added = addMemory({ round, scope: 'individual', text, now: 10_000 });
      assert.equal(added.ok, false, text);
      assert.equal(added.code, 'JOINT_MEMORY_SECRET_REJECTED');
    }
    const safe = addMemory({ round, scope: 'fleet', text: '四机联调后先跑回归再打包', now: 10_000 });
    assert.equal(safe.ok, true);
    assert.equal(safe.memory.sync, 'pending');
  });
});
