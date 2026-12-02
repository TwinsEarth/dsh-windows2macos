/** 联合编队服务层：落库、PlanA 分析→计划、PlanB P2P 收案/评分/汇总、进度与闭环。 */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { describe, it } from 'node:test';

import { createFleetJointStore } from '../src/plugin/fleet-joint/store.mjs';
import { createFleetJointService } from '../src/plugin/fleet-joint/service.mjs';
import { buildFrame, FRAME_TYPE } from '../src/plugin/fleet-joint/p2p-bus.mjs';
import { FLEET_JOINT_VERSION, normalizeProposal, ROUND_STATUS } from '../src/plugin/fleet-joint/protocol.mjs';

const MACHINES = [
  { machine_id: 'm1', name: 'ToFuture' },
  { machine_id: 'm2', name: 'macmini' },
  { machine_id: 'm3', name: 'IM2A' },
  { machine_id: 'm4', name: 'HSD' },
];

function planSteps() {
  return MACHINES.map((machine, index) => ({
    step_id: `s${index + 1}`,
    machine_id: machine.machine_id,
    command_argv: ['node', '-e', `console.log(${index + 1})`],
    write_scope: [],
  }));
}

function makeService({ nowRef, bus = null, approvalGateFn = undefined, planStore = null, machine = MACHINES[0] }) {
  const dir = mkdtempSync(join(tmpdir(), 'fleet-joint-'));
  const store = createFleetJointStore({ stateDir: dir });
  const service = createFleetJointService({
    store,
    machineId: machine.machine_id,
    machineName: machine.name,
    bus,
    now: () => nowRef.value,
    approvalGateFn,
    savePlanFn: planStore?.savePlanFn,
    loadPlanFn: planStore?.loadPlanFn,
  });
  return { dir, store, service };
}

function proposalFrame(round, machineId, body, now) {
  const normalized = normalizeProposal({ round_id: round.round_id, machine_id: machineId, text: body, now });
  assert.equal(normalized.ok, true, JSON.stringify(normalized));
  const built = buildFrame({
    round_id: round.round_id,
    from: machineId,
    type: FRAME_TYPE.PROPOSAL,
    body: { proposal: normalized.proposal },
    now,
  });
  assert.equal(built.ok, true);
  return built.frame;
}

function ballotFrame(round, machineId, scores, now) {
  return buildFrame({
    round_id: round.round_id,
    from: machineId,
    type: FRAME_TYPE.BALLOT,
    body: { scores },
    now,
  }).frame;
}

describe('PlanA 服务层：分析→计划→审批门控→进度', () => {
  it('auto：普通任务落 planA，关键任务落 planB；策略写入 round', async () => {
    const nowRef = { value: 1_000 };
    const bus = {
      state: () => ({ ready: true, has_on_message: true, reason: null }),
      attach: () => ({ ok: true }),
      detach: () => ({ ok: true }),
      broadcast: async ({ peers }) => ({ ok: true, sent: peers, failed: [] }),
    };
    const { dir, service } = makeService({ nowRef, bus });
    try {
      const normal = await service.open({
        mode: 'auto',
        task: { title: '普通改动', brief: '单机即可', priority: 'normal' },
        participants: MACHINES,
        collab_mode: 'professional',
      });
      assert.equal(normal.ok, true, JSON.stringify(normal));
      assert.equal(normal.round.mode, 'planA');
      assert.equal(normal.round.collab.strategy, 'single');
      const broke = await service.open({
        mode: 'auto',
        task: { title: '核心支付', brief: '预算耗尽', priority: 'high', token_budget: 0 },
        participants: MACHINES,
        collab_mode: 'professional',
      });
      assert.equal(broke.ok, true, JSON.stringify(broke));
      assert.equal(broke.round.mode, 'planA');
      assert.equal(broke.round.collab.strategy, 'single');
      const critical = await service.open({
        mode: 'auto',
        task: { title: '核心支付', brief: '四机独立方案', priority: 'high' },
        participants: MACHINES,
        collab_mode: 'professional',
      });
      assert.equal(critical.ok, true, JSON.stringify(critical));
      assert.equal(critical.round.mode, 'planB');
      assert.equal(critical.round.collab.strategy, 'multi');
      assert.equal(critical.round.collab.importance, 'critical');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('open 消费质量增益/返工风险：高返工风险优先多机，负增益且低风险回落单机', async () => {
    const nowRef = { value: 1_000 };
    const bus = {
      state: () => ({ ready: true, has_on_message: true, reason: null }),
      attach: () => ({ ok: true }),
      detach: () => ({ ok: true }),
      broadcast: async ({ peers }) => ({ ok: true, sent: peers, failed: [] }),
    };
    const { dir, service } = makeService({ nowRef, bus });
    try {
      const highRisk = await service.open({
        mode: 'auto',
        task: { title: '高风险核心改动', brief: '单机历史返工率高' },
        participants: MACHINES,
        collab_mode: 'professional',
        importance: 'critical',
        token_budget_remaining: 100000,
        history_samples: 20,
        history_quality_gain: -0.2,
        history_rework_rate: 0.45,
      });
      assert.equal(highRisk.ok, true, JSON.stringify(highRisk));
      assert.equal(highRisk.round.collab.strategy, 'multi');
      assert.equal(highRisk.round.mode, 'planB');

      const negativeGain = await service.open({
        mode: 'auto',
        task: { title: '低风险核心改动', brief: '多机历史质量更差' },
        participants: MACHINES,
        collab_mode: 'professional',
        importance: 'critical',
        token_budget_remaining: 100000,
        history_samples: 20,
        history_quality_gain: -0.2,
        history_rework_rate: 0.05,
      });
      assert.equal(negativeGain.ok, true, JSON.stringify(negativeGain));
      assert.equal(negativeGain.round.collab.strategy, 'single');
      assert.equal(negativeGain.round.mode, 'planA');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('analyze 写入本地 round 与 joint-dev 计划；mark_dispatched 没有审批时拒绝', async () => {
    const nowRef = { value: 1_000 };
    const { dir, service } = makeService({ nowRef });
    try {
      const opened = await service.open({
        mode: 'planA',
        task: { title: '联合计划', brief: '四机任务' },
        participants: MACHINES,
      });
      assert.equal(opened.ok, true, JSON.stringify(opened));
      const analyzed = service.analyze({
        roundId: opened.round.round_id,
        analysis: { summary: '拆分四个步骤' },
        steps: planSteps(),
      });
      assert.equal(analyzed.ok, true, JSON.stringify(analyzed));
      assert.equal(analyzed.requires_operator_approval, true);
      assert.equal(analyzed.round.status, ROUND_STATUS.PLANNED);
      assert.equal(analyzed.plan_sha256.length, 64);
      assert.ok(String(analyzed.path).includes(`${join(dir, 'joint-dev')}`), 'plan must live in joint-dev, not fleet-joint');
      // 没有真实审批（默认 gate 不会放行），不能把模型自己的调用当成派发完成。
      const gateDenied = service.markDispatched({
        roundId: opened.round.round_id,
        planSha256: analyzed.plan_sha256,
      });
      assert.equal(gateDenied.ok, false);
      assert.equal(gateDenied.code, 'JOINT_DISPATCH_NOT_APPROVED');
      const files = readFileSync(join(dir, 'audit.jsonl'), 'utf8').trim().split('\n').filter(Boolean);
      assert.ok(files.length >= 2);
      assert.equal(
        files.some((line) => /联合计划|四机任务/.test(line)),
        false,
        'audit must not contain task text',
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('带审批门（测试注入）后才进入 running；报告写入 round 并触发 30 分钟标记', async () => {
    const nowRef = { value: 1_000 };
    const { dir, service } = makeService({ nowRef, approvalGateFn: () => ({ ok: true }) });
    try {
      const opened = await service.open({
        mode: 'planA',
        task: { title: '进度', brief: '任务' },
        participants: MACHINES,
      });
      const analyzed = service.analyze({
        roundId: opened.round.round_id,
        analysis: { summary: 'x' },
        steps: planSteps(),
      });
      const running = service.markDispatched({
        roundId: opened.round.round_id,
        planSha256: analyzed.plan_sha256,
        dispatchEvidence: { task_ids: ['t1'] },
      });
      assert.equal(running.ok, true, JSON.stringify(running));
      assert.equal(running.round.status, ROUND_STATUS.RUNNING);
      nowRef.value = 1_000 + 31 * 60 * 1000;
      const reported = await service.report({
        roundId: opened.round.round_id,
        stepId: 's1',
        status: 'progress',
        percent: 10,
        summary: '已开始',
      });
      assert.equal(reported.ok, true, JSON.stringify(reported));
      const ticked = service.tick({ roundId: opened.round.round_id });
      assert.equal(ticked.ok, true);
      assert.ok(ticked.events.some((event) => event.type === 'progress.overdue'));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('PlanB 服务层：P2P 收案/评分/汇总/最终计划', () => {
  it('所有 invite 都失败时不留下可被列出的 collecting 假 round，失败尝试移入 aborted', async () => {
    const nowRef = { value: 1_000 };
    const bus = {
      state: () => ({ ready: true, has_on_message: true, reason: null }),
      attach: () => ({ ok: true }),
      detach: () => ({ ok: true }),
      broadcast: async ({ peers }) => ({
        ok: false,
        code: 'JOINT_P2P_ALL_FAILED',
        sent: [],
        failed: peers.map((peer) => ({ peer, code: 'JOINT_P2P_SEND_TIMEOUT', detail: null })),
      }),
    };
    const { dir, store, service } = makeService({ nowRef, bus });
    try {
      const opened = await service.open({
        mode: 'planB',
        task: { title: '冷启动失败', brief: '四机都不在' },
        participants: MACHINES,
      });
      assert.equal(opened.ok, false);
      assert.equal(opened.code, 'JOINT_P2P_ALL_FAILED');
      assert.equal(opened.round, undefined, 'no live round in the failure response');
      assert.equal(opened.aborted, true, JSON.stringify(opened));
      assert.equal(store.loadRound(opened.round_id).code, 'JOINT_ROUND_NOT_FOUND');
      const listed = store.listRounds();
      assert.equal(listed.rounds.length, 0, 'listRounds must not advertise the aborted round');
      const abortedPath = join(dir, 'rounds', 'aborted', `${opened.round_id}.json`);
      assert.equal(JSON.parse(readFileSync(abortedPath, 'utf8')).round.round_id, opened.round_id);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('发起机开窗、收四机方案、四机评分、汇总并只到 planned（仍需审批）', async () => {
    const nowRef = { value: 1_000 };
    const sentFrames = [];
    const bus = {
      state: () => ({ ready: true, has_on_message: true, reason: null }),
      attach: () => ({ ok: true }),
      detach: () => ({ ok: true }),
      broadcast: async ({ peers, frame }) => {
        sentFrames.push({ peers, frame });
        return { ok: true, sent: peers, failed: [] };
      },
    };
    const { dir, service } = makeService({ nowRef, bus });
    try {
      const opened = await service.open({
        mode: 'planB',
        task: { title: '联合舰队', brief: '要求最优方案' },
        participants: MACHINES,
      });
      assert.equal(opened.ok, true, JSON.stringify(opened));
      const roundId = opened.round.round_id;
      assert.equal(opened.p2p.ready, true);
      assert.equal(opened.round.proposal_deadline_at, 1_000 + 600_000);

      nowRef.value = 2_000;
      const own = await service.propose({ roundId, text: '## 架构\n统一状态机\n## 测试\n四机回归' });
      assert.equal(own.ok, true, JSON.stringify(own));
      assert.equal(
        sentFrames.filter((entry) => entry.frame.type === FRAME_TYPE.PROPOSAL).length,
        1,
        'leader proposal must be broadcast over P2P',
      );
      assert.equal(
        sentFrames.filter((entry) => entry.frame.type === FRAME_TYPE.INVITE).length,
        1,
        'PlanB open must hand the task to every machine over P2P',
      );
      // A repeated propose is the repair path for a broadcast that reached only some peers: the
      // stored proposal is reused, but it must go onto the wire again.
      const repaired = await service.propose({ roundId, text: '## 架构\n统一状态机\n## 测试\n四机回归' });
      assert.equal(repaired.ok, true, JSON.stringify(repaired));
      assert.equal(repaired.reused, true);
      assert.equal(
        sentFrames.filter((entry) => entry.frame.type === FRAME_TYPE.PROPOSAL).length,
        2,
        'a repeated proposal must be rebroadcast, not silently swallowed',
      );
      const loaded = service.status({ roundId }).round;
      const spoofed = service.ingestFrame(
        proposalFrame(loaded, 'm2', '## 架构\n伪造 peer', 3_000),
        'm4',
      );
      assert.equal(spoofed.ok, false);
      assert.equal(spoofed.code, 'JOINT_FRAME_PEER_MISMATCH');
      for (const machine of ['m2', 'm3', 'm4']) {
        const frame = proposalFrame(
          loaded,
          machine,
          `## 架构\n${machine} 方案\n## ${machine} 独有\n独有段落`,
          3_000,
        );
        const ingested = service.ingestFrame(frame, machine);
        assert.equal(ingested.ok, true, JSON.stringify(ingested));
      }
      nowRef.value = 1_000 + 600_000;
      const closed = await service.closeProposals({ roundId });
      assert.equal(closed.ok, true, JSON.stringify(closed));
      assert.equal(closed.round.status, ROUND_STATUS.SCORING);
      assert.equal(closed.round.proposals.length, 4);

      const proposals = closed.round.proposals;
      const ids = Object.fromEntries(
        proposals.map((proposal) => [proposal.machine_id, proposal.proposal_id]),
      );
      const scores = {
        m1: { [ids.m1]: 95, [ids.m2]: 80, [ids.m3]: 70, [ids.m4]: 60 },
        m2: { [ids.m1]: 92, [ids.m2]: 85, [ids.m3]: 72, [ids.m4]: 55 },
        m3: { [ids.m1]: 91, [ids.m2]: 83, [ids.m3]: 75, [ids.m4]: 58 },
        m4: { [ids.m1]: 90, [ids.m2]: 81, [ids.m3]: 74, [ids.m4]: 60 },
      };
      const ownBallot = await service.score({ roundId, scores: scores.m1 });
      assert.equal(ownBallot.ok, true, JSON.stringify(ownBallot));
      for (const machine of ['m2', 'm3', 'm4']) {
        const ingested = service.ingestFrame(
          ballotFrame(
            { ...service.status({ roundId }).round, proposals },
            machine,
            scores[machine],
            nowRef.value,
          ),
          machine,
        );
        assert.equal(ingested.ok, true, JSON.stringify(ingested));
      }
      const tallied = await service.tally({ roundId });
      assert.equal(tallied.ok, true, JSON.stringify(tallied));
      assert.equal(tallied.tally.winner_machine_id, 'm1');
      assert.ok(tallied.final_plan.text.includes('m2 独有'));
      assert.equal(tallied.round.status, ROUND_STATUS.TALLIED);
      assert.ok(
        sentFrames.some((entry) => entry.frame.type === FRAME_TYPE.TALLY),
        'tally must distribute the merged final plan over P2P',
      );
      const refined = await service.refine({ roundId });
      assert.equal(refined.ok, true, JSON.stringify(refined));
      assert.equal(refined.candidates.length, 3);
      assert.ok(sentFrames.some((entry) => entry.frame.type === FRAME_TYPE.REFINE_OPEN));
      const refineIds = refined.candidates.map((candidate) => candidate.candidate_id);
      const refineScores = {
        m1: { [refineIds[0]]: 99, [refineIds[1]]: 97, [refineIds[2]]: 70 },
        m2: { [refineIds[0]]: 70, [refineIds[1]]: 96, [refineIds[2]]: 80 },
        m3: { [refineIds[0]]: 65, [refineIds[1]]: 95, [refineIds[2]]: 85 },
        m4: { [refineIds[0]]: 60, [refineIds[1]]: 94, [refineIds[2]]: 90 },
      };
      const leaderRefineBallot = await service.score({
        roundId,
        stage: 'refine',
        scores: refineScores.m1,
      });
      assert.equal(leaderRefineBallot.ok, true, JSON.stringify(leaderRefineBallot));
      for (const machine of ['m2', 'm3', 'm4']) {
        const built = buildFrame({
          round_id: roundId,
          from: machine,
          type: FRAME_TYPE.REFINE_BALLOT,
          body: { scores: refineScores[machine] },
          now: nowRef.value,
        });
        assert.equal(built.ok, true);
        const ingested = service.ingestFrame(built.frame, machine);
        assert.equal(ingested.ok, true, JSON.stringify(ingested));
      }
      const refinedTally = await service.refineTally({ roundId });
      assert.equal(refinedTally.ok, true, JSON.stringify(refinedTally));
      assert.equal(refinedTally.refined_final_plan.kind, 'blended');
      assert.ok(sentFrames.some((entry) => entry.frame.type === FRAME_TYPE.REFINE_TALLY));
      const finalized = service.finalize({
        roundId,
        analysis: { summary: '按最终方案拆解' },
        steps: planSteps(),
      });
      assert.equal(finalized.ok, true, JSON.stringify(finalized));
      assert.equal(finalized.round.status, ROUND_STATUS.PLANNED);
      assert.equal(finalized.requires_operator_approval, true);
      assert.equal(sentFrames.filter((entry) => entry.frame.type === FRAME_TYPE.BALLOT).length, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('P2P 不可用时 PlanB open 直接 fail-closed，不落一个假 round', async () => {
    const nowRef = { value: 1_000 };
    const bus = { state: () => ({ ready: false, reason: 'no pool' }), attach: () => ({ ok: false }) };
    const { dir, service } = makeService({ nowRef, bus });
    try {
      const opened = await service.open({
        mode: 'planB',
        task: { title: '无 P2P', brief: '任务' },
        participants: MACHINES,
      });
      assert.equal(opened.ok, false);
      assert.equal(opened.code, 'JOINT_P2P_UNAVAILABLE');
      assert.equal(service.list().rounds.length, 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('P2P 部分失败时，本机 proposal/ballot 先落库，不丢本地状态', async () => {
    const nowRef = { value: 1_000 };
    let failBroadcast = false;
    const bus = {
      state: () => ({ ready: true, has_on_message: true, reason: null }),
      attach: () => ({ ok: true }),
      broadcast: async ({ peers }) =>
        failBroadcast
          ? { ok: false, code: 'JOINT_P2P_PARTIAL', sent: [peers[0]], failed: peers.slice(1) }
          : { ok: true, sent: peers, failed: [] },
    };
    const { dir, service } = makeService({ nowRef, bus });
    try {
      const opened = await service.open({
        mode: 'planB',
        task: { title: '本地落库', brief: 'P2P 部分失败' },
        participants: MACHINES,
      });
      assert.equal(opened.ok, true, JSON.stringify(opened));
      const roundId = opened.round.round_id;
      failBroadcast = true;
      const proposal = await service.propose({ roundId, text: '## 架构\n本机方案' });
      assert.equal(proposal.ok, false);
      assert.equal(proposal.code, 'JOINT_P2P_PARTIAL');
      assert.equal(proposal.saved, true);
      const afterProposal = service.status({ roundId }).round;
      assert.equal(afterProposal.proposals.length, 1, 'proposal must survive a partial P2P failure');

      failBroadcast = false;
      const peerProposal = proposalFrame(afterProposal, 'm2', '## 架构\n对端方案', 2_000);
      assert.equal(service.ingestFrame(peerProposal, 'm2').ok, true);
      const closed = await service.closeProposals({ roundId, force: true });
      assert.equal(closed.ok, true);
      const ids = Object.fromEntries(
        closed.round.proposals.map((entry) => [entry.machine_id, entry.proposal_id]),
      );
      failBroadcast = true;
      const ballot = await service.score({
        roundId,
        scores: { [ids.m1]: 90, [ids.m2]: 80 },
      });
      assert.equal(ballot.ok, false);
      assert.equal(ballot.code, 'JOINT_P2P_PARTIAL');
      assert.equal(ballot.saved, true);
      const afterBallot = service.status({ roundId }).round;
      assert.ok(
        afterBallot.ballots.some((ballot) => ballot.machine_id === 'm1'),
        'ballot must survive a partial P2P failure',
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('tick 只能由发起机推进，参与机不能本地改写弃权状态', async () => {
    const nowRef = { value: 1_000 };
    const { dir, store, service } = makeService({ nowRef, machine: MACHINES[0] });
    const participant = createFleetJointService({
      store,
      machineId: 'm2',
      machineName: 'macmini',
      now: () => nowRef.value,
    });
    try {
      const opened = await service.open({
        mode: 'planA',
        task: { title: 'tick 归属', brief: '发起机' },
        participants: MACHINES,
      });
      assert.equal(opened.ok, true, JSON.stringify(opened));
      const denied = participant.tick({ roundId: opened.round.round_id });
      assert.equal(denied.ok, false);
      assert.equal(denied.code, 'JOINT_ONLY_INITIATOR_CAN_TICK');
      const accepted = service.tick({ roundId: opened.round.round_id });
      assert.equal(accepted.ok, true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('发起机的 invite 在其他机器落成同一 round；scoring_open 让其他机器同步关窗', async () => {
    const nowRef = { value: 1_000 };
    const sent = [];
    const bus = {
      state: () => ({ ready: true, has_on_message: true, reason: null }),
      attach: () => ({ ok: true }),
      broadcast: async ({ peers, frame }) => {
        sent.push({ peers, frame });
        return { ok: true, sent: peers, failed: [] };
      },
    };
    const leader = makeService({ nowRef, bus });
    const peer = makeService({ nowRef, bus: null, machine: MACHINES[1] });
    try {
      const opened = await leader.service.open({
        mode: 'planB',
        task: { title: '四机竞选', brief: 'P2P 收案' },
        participants: MACHINES,
      });
      assert.equal(opened.ok, true, JSON.stringify(opened));
      const invite = sent.find((entry) => entry.frame.type === FRAME_TYPE.INVITE);
      assert.ok(invite, 'leader must send an invite');
      const ingested = peer.service.ingestFrame(invite.frame, 'm1');
      assert.equal(ingested.ok, true, JSON.stringify(ingested));
      assert.equal(ingested.round.round_id, opened.round.round_id);
      assert.equal(ingested.round.status, ROUND_STATUS.COLLECTING);
      assert.equal(ingested.round.task.title, '四机竞选');

      nowRef.value = 1_000 + 600_000;
      const closed = await leader.service.closeProposals({ roundId: opened.round.round_id });
      assert.equal(closed.ok, true, JSON.stringify(closed));
      const scoring = sent.find((entry) => entry.frame.type === FRAME_TYPE.SCORING_OPEN);
      assert.ok(scoring, 'leader must announce the scoring window');
      const synced = peer.service.ingestFrame(scoring.frame, 'm1');
      assert.equal(synced.ok, true, JSON.stringify(synced));
      assert.equal(synced.round.status, ROUND_STATUS.SCORING);

      const remembered = await leader.service.memory({
        roundId: opened.round.round_id,
        scope: 'fleet',
        text: '四机联调：先回归再打包',
      });
      assert.equal(remembered.ok, true, JSON.stringify(remembered));
      const memoryFrame = sent.find((entry) => entry.frame.type === FRAME_TYPE.MEMORY);
      assert.ok(memoryFrame, 'fleet memory must be sent over P2P');
      const receivedMemory = peer.service.ingestFrame(memoryFrame.frame, 'm1');
      assert.equal(receivedMemory.ok, true, JSON.stringify(receivedMemory));
      const peerMemory = peer.service.readMemory({ limit: 10 }).memory;
      assert.equal(peerMemory.length, 1);
      assert.equal(peerMemory[0].sync, 'synced');
      assert.equal(peerMemory[0].text, '四机联调：先回归再打包');
    } finally {
      rmSync(leader.dir, { recursive: true, force: true });
      rmSync(peer.dir, { recursive: true, force: true });
    }
  });

  it('发起机 supervisor 在 10 分钟窗口到点后自动关窗，不需要人工点 close', async () => {
    const nowRef = { value: 1_000 };
    const sent = [];
    const bus = {
      state: () => ({ ready: true, has_on_message: true, reason: null }),
      attach: () => ({ ok: true }),
      detach: () => ({ ok: true }),
      broadcast: async ({ peers, frame }) => {
        sent.push({ peers, frame });
        return { ok: true, sent: peers, failed: [] };
      },
    };
    const { dir, service } = makeService({ nowRef, bus });
    try {
      const opened = await service.open({
        mode: 'planB',
        task: { title: '自动关窗', brief: '到点收案' },
        participants: MACHINES,
      });
      assert.equal(opened.ok, true, JSON.stringify(opened));
      nowRef.value = 1_000 + 600_000;
      service.startSupervisor({ intervalMs: 5 });
      await new Promise((resolve) => {
        setTimeout(resolve, 80);
      });
      const status = service.status({ roundId: opened.round.round_id }).round;
      assert.equal(status.status, ROUND_STATUS.SCORING);
      assert.ok(sent.some((entry) => entry.frame.type === FRAME_TYPE.SCORING_OPEN));
    } finally {
      service.stopSupervisor();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('发起机在派发时下发 round 快照，执行机据此可以真实上报进度', async () => {
    const nowRef = { value: 1_000 };
    const delivered = [];
    const bus = {
      state: () => ({ ready: true, has_on_message: true, reason: null }),
      attach: () => ({ ok: true }),
      broadcast: async ({ peers, frame }) => {
        delivered.push({ peers, frame });
        return { ok: true, sent: peers, failed: [] };
      },
    };
    const leader = makeService({ nowRef, bus });
    const peer = makeService({ nowRef, bus, machine: MACHINES[1] });
    try {
      const opened = await leader.service.open({
        mode: 'planA',
        task: { title: '派发快照', brief: '执行机上报' },
        participants: MACHINES,
      });
      assert.equal(opened.ok, true, JSON.stringify(opened));
      const analyzed = await leader.service.analyze({
        roundId: opened.round.round_id,
        analysis: { summary: '四机并行' },
        steps: planSteps(),
      });
      assert.equal(analyzed.ok, true, JSON.stringify(analyzed));
      const raw = leader.store.loadRound(opened.round.round_id).round;
      const snapshot = { ...raw, status: ROUND_STATUS.RUNNING, updated_at: nowRef.value + 10 };
      const pushed = buildFrame({
        round_id: opened.round.round_id,
        from: 'm1',
        type: FRAME_TYPE.ROUND_STATE,
        body: { round: snapshot },
        now: nowRef.value,
      });
      assert.equal(pushed.ok, true, JSON.stringify(pushed));
      const adopted = peer.service.ingestFrame(pushed.frame, 'm1');
      assert.equal(adopted.ok, true, JSON.stringify(adopted));
      assert.equal(adopted.accepted, true);

      const reported = await peer.service.report({
        roundId: opened.round.round_id,
        stepId: 's2',
        status: 'done',
        percent: 100,
        summary: 'node --version ok',
      });
      assert.equal(reported.ok, true, JSON.stringify(reported));
      assert.equal(reported.delivered.ok, true, JSON.stringify(reported.delivered));
      const reportFrame = delivered.find((entry) => entry.frame.type === FRAME_TYPE.REPORT);
      assert.ok(reportFrame, 'participant report must go to the initiator over P2P');
      const received = leader.service.ingestFrame(reportFrame.frame, 'm2');
      assert.equal(received.ok, true, JSON.stringify(received));
      const progress = leader.service
        .status({ roundId: opened.round.round_id })
        .round.progress.find((entry) => entry.machine_id === 'm2');
      assert.equal(progress.last_status, 'done');
      assert.equal(progress.last_at, nowRef.value);
    } finally {
      rmSync(leader.dir, { recursive: true, force: true });
      rmSync(peer.dir, { recursive: true, force: true });
    }
  });

  it('refuses an invite from a different fleet-joint protocol version', () => {
    const nowRef = { value: 1_000 };
    const { dir, service } = makeService({ nowRef });
    try {
      const built = buildFrame({
        round_id: 'jr_' + '0'.repeat(24),
        from: 'm1',
        type: FRAME_TYPE.INVITE,
        body: { v: 2, initiator: MACHINES[0], participants: MACHINES },
        now: 1_000,
      });
      assert.equal(built.ok, true, JSON.stringify(built));
      const ingested = service.ingestFrame(built.frame, 'm1');
      assert.equal(ingested.ok, false);
      assert.equal(ingested.code, 'JOINT_PROTOCOL_VERSION_MISMATCH');
      assert.equal(ingested.detail.expected, FLEET_JOINT_VERSION);
      assert.equal(ingested.detail.received, 2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('closeout 与进入 verifying 都向参与者下发 round 快照，参与者不会永远停在 tallied/running', async () => {
    const nowRef = { value: 1_000 };
    const delivered = [];
    const bus = {
      state: () => ({ ready: true, has_on_message: true, reason: null }),
      attach: () => ({ ok: true }),
      broadcast: async ({ peers, frame }) => {
        delivered.push({ peers, frame });
        return { ok: true, sent: peers, failed: [] };
      },
    };
    const { dir, service } = makeService({ nowRef, bus, approvalGateFn: () => ({ ok: true }) });
    const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
    const pushedStatuses = () =>
      delivered
        .filter((entry) => entry.frame.type === FRAME_TYPE.ROUND_STATE)
        .map((entry) => entry.frame.body.round.status);
    try {
      const opened = await service.open({
        mode: 'planA',
        task: { title: '闭环状态可见', brief: '参与者必须看到 closed' },
        participants: MACHINES,
      });
      assert.equal(opened.ok, true, JSON.stringify(opened));
      const analyzed = await service.analyze({
        roundId: opened.round.round_id,
        analysis: { summary: '双机执行' },
        steps: [
          { step_id: 's1', machine_id: 'm1', command_argv: ['node', '--version'] },
          { step_id: 's2', machine_id: 'm2', command_argv: ['node', '--version'] },
        ],
      });
      assert.equal(analyzed.ok, true, JSON.stringify(analyzed));
      const running = service.markDispatched({
        roundId: opened.round.round_id,
        planSha256: analyzed.plan_sha256,
        dispatchEvidence: { task_ids: ['t_closed'] },
      });
      assert.equal(running.ok, true, JSON.stringify(running));
      await settle();
      assert.deepEqual(pushedStatuses(), ['running'], 'markDispatched pushes the running snapshot');

      const bound = service.recordExecution({
        roundId: opened.round.round_id,
        taskId: 't_closed',
        command_argv: ['node', '--version'],
        mode: 'replicate',
        leases: [
          { machine_id: 'm1', state: 'done' },
          { machine_id: 'm2', state: 'done' },
        ],
      });
      assert.equal(bound.ok, true, JSON.stringify(bound));
      nowRef.value = 2_000;
      const results = service.recordExecutionResults({
        roundId: opened.round.round_id,
        taskId: 't_closed',
        results: [
          { machine_id: 'm1', status: 'ok', exit_code: 0, stdout_sha256: 'a'.repeat(64), stdout_bytes: 10 },
          { machine_id: 'm2', status: 'ok', exit_code: 0, stdout_sha256: 'b'.repeat(64), stdout_bytes: 10 },
        ],
        state: 'divergent',
      });
      assert.equal(results.ok, true, JSON.stringify(results));
      assert.equal(results.round.status, 'verifying');
      await settle();
      assert.deepEqual(pushedStatuses(), ['running', 'verifying'], 'entering verifying pushes once');

      nowRef.value = 3_000;
      const closed = service.closeout({
        roundId: opened.round.round_id,
        checks: { tests: true, real_machine: true, package: true, gate: true, deploy: true },
        retrospective: 'node --version 在两台机器上都返回 0',
      });
      assert.equal(closed.ok, true, JSON.stringify(closed));
      assert.equal(closed.round.status, ROUND_STATUS.CLOSED);
      await settle();
      assert.deepEqual(pushedStatuses(), ['running', 'verifying', 'closed'], 'closeout pushes the closed snapshot');
      const closedFrame = delivered
        .filter((entry) => entry.frame.type === FRAME_TYPE.ROUND_STATE)
        .at(-1);
      assert.equal(closedFrame.frame.body.round.closeout.checks.tests, true);
      assert.deepEqual(
        [...closedFrame.peers].sort(),
        MACHINES.map((machine) => machine.machine_id).filter((id) => id !== 'm1').sort(),
        'the snapshot goes to every other participant',
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});