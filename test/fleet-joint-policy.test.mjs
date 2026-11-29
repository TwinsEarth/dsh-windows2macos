/** 联合协作策略：三模式、任务分级、同步范围与 Agent 协商。 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  COLLAB_MODE,
  EXECUTION_STRATEGY,
  SYNC_SCOPE,
  SYNC_SERVER,
  TASK_IMPORTANCE,
  negotiateRoute,
  resolveCollabPolicy,
  resolveImportance,
} from '../src/plugin/fleet-joint/collab-policy.mjs';
import { FLEET_JOINT_VERSION, createRound, participationSummary, publicRound } from '../src/plugin/fleet-joint/protocol.mjs';

const MACHINES = [
  { machine_id: 'm1', name: 'ToFuture' },
  { machine_id: 'm2', name: 'macmini' },
  { machine_id: 'm3', name: 'IM2A' },
  { machine_id: 'm4', name: 'HSD' },
];

describe('协作模式策略', () => {
  it('土豪模式：默认多机重算、结果全量复制、可做二次评分', () => {
    const result = resolveCollabPolicy({ mode: COLLAB_MODE.TYCOON, importance: TASK_IMPORTANCE.NORMAL });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.policy.strategy, EXECUTION_STRATEGY.MULTI);
    assert.equal(result.policy.compute, 'all');
    assert.equal(result.policy.replication, 'all');
    assert.equal(result.policy.refine, true);
    assert.equal(result.policy.max_candidates, 4);
    assert.equal(result.policy.execution_routing, 'all_machines');
    assert.equal(result.policy.scoring_depth, 'all_participants');
    assert.deepEqual(result.policy.saved_token_classes, []);
    assert.equal(result.policy.sync_channel_not_ready, false);
  });

  it('专业模式：普通任务单机，关键任务多机走路由', () => {
    const normal = resolveCollabPolicy({ mode: COLLAB_MODE.PROFESSIONAL, importance: 'normal' });
    assert.equal(normal.ok, true);
    assert.equal(normal.policy.strategy, 'single');
    assert.equal(normal.policy.compute, 'single');
    assert.equal(normal.policy.execution_routing, 'single_machine');
    assert.equal(normal.policy.scoring_depth, 'initiator_only');
    assert.deepEqual(normal.policy.saved_token_classes, ['execution_tokens', 'scoring_tokens']);
    const critical = resolveCollabPolicy({ mode: COLLAB_MODE.PROFESSIONAL, importance: 'critical' });
    assert.equal(critical.ok, true);
    assert.equal(critical.policy.strategy, 'multi');
    assert.equal(critical.policy.compute, 'routed');
    assert.equal(critical.policy.scoring_agents, 'all_participants');
    assert.equal(critical.policy.execution_routing, 'selected_machines');
    assert.equal(critical.policy.scoring_depth, 'all_participants');
    assert.deepEqual(critical.policy.saved_token_classes, ['execution_tokens']);
  });

  it('经济模式：只跑一次、结果融合；显式 multi 被拒绝而不是偷偷降级', () => {
    const economy = resolveCollabPolicy({ mode: COLLAB_MODE.ECONOMY, importance: 'critical' });
    assert.equal(economy.ok, true);
    assert.equal(economy.policy.strategy, 'single');
    assert.equal(economy.policy.execution_routing, 'single_machine');
    assert.equal(economy.policy.scoring_depth, 'initiator_only');
    assert.deepEqual(economy.policy.saved_token_classes, ['execution_tokens', 'scoring_tokens']);
    assert.equal(economy.policy.replication, 'fused');
    assert.equal(economy.policy.sync_channel_not_ready, true);
    assert.equal(economy.policy.sync.channel_not_ready, true);
    assert.equal(economy.policy.sync_channel_code, 'SYNC_CHANNEL_NOT_READY');
    assert.match(economy.policy.warnings.join(' '), /sync_channel_not_ready/);
    assert.equal(economy.policy.reuse_single_result, true);
    const rejected = resolveCollabPolicy({ mode: COLLAB_MODE.ECONOMY, strategy: 'multi' });
    assert.equal(rejected.ok, false);
    assert.equal(rejected.code, 'COLLAB_ECONOMY_REQUIRES_SINGLE');
  });

  it('priority=high 自动归为 critical；显式 importance 优先', () => {
    assert.equal(resolveImportance({ priority: 'high' }), 'critical');
    assert.equal(resolveImportance({ priority: 'high', importance: 'normal' }), 'normal');
    const policy = resolveCollabPolicy({ mode: 'professional', priority: 'high' });
    assert.equal(policy.policy.importance, 'critical');
    assert.equal(policy.policy.strategy, 'multi');
  });

  it('team 同步必须有 project_id 与服务端；personal 留在发起机', () => {
    const missing = resolveCollabPolicy({ mode: 'professional', scope: SYNC_SCOPE.TEAM });
    assert.equal(missing.ok, false);
    assert.equal(missing.code, 'COLLAB_PROJECT_ID_REQUIRED');
    const relay = resolveCollabPolicy({ mode: 'tycoon', scope: 'team', project_id: 'proj-1' });
    assert.equal(relay.ok, true);
    assert.equal(relay.policy.sync.server, SYNC_SERVER.RELAY);
    assert.equal(relay.policy.sync.mode, 'all');
    const personal = resolveCollabPolicy({ mode: 'economy' });
    assert.equal(personal.ok, true);
    assert.equal(personal.policy.sync.scope, 'personal');
    assert.equal(personal.policy.sync.server, 'none');
  });

  it('custom 同步地址只保留 origin/path，不带 userinfo/query', () => {
    const custom = resolveCollabPolicy({
      mode: 'professional',
      scope: 'team',
      project_id: 'proj-sync',
      server: 'custom',
      sync_url: 'https://sync.example/base?token=should-not-be-stored',
    });
    assert.equal(custom.ok, true, JSON.stringify(custom));
    assert.equal(custom.policy.sync.sync_url, 'https://sync.example/base');
    const unsafe = resolveCollabPolicy({
      mode: 'professional',
      scope: 'team',
      project_id: 'proj-sync',
      server: 'custom',
      sync_url: 'https://user:pass@sync.example/',
    });
    assert.equal(unsafe.ok, false);
    assert.equal(unsafe.code, 'COLLAB_SYNC_URL_REQUIRED');
  });

  it('Agent 协商：冷启动静态规则有 routing_basis，历史率才决定关键任务多机', () => {
    const coldNormal = negotiateRoute({ mode: 'professional', importance: 'normal' });
    assert.equal(coldNormal.route, 'single');
    assert.equal(coldNormal.reason, 'normal_task');
    assert.equal(coldNormal.routing_basis.kind, 'cold_start');
    assert.equal(coldNormal.routing_basis.rule, 'core_force_multi_else_single');
    assert.equal(coldNormal.routing_basis.history_samples, 0);

    const coldCritical = negotiateRoute({ mode: 'professional', importance: 'core', token_budget_remaining: 10 });
    assert.equal(coldCritical.route, 'multi');
    assert.equal(coldCritical.routing_basis.kind, 'cold_start');

    assert.equal(
      negotiateRoute({ mode: 'professional', importance: 'critical', token_budget_remaining: 0 }).route,
      'single',
    );
    assert.equal(
      negotiateRoute({ mode: 'professional', importance: 'critical', bandwidth_class: 'poor' }).route,
      'single',
    );
    assert.equal(negotiateRoute({ mode: 'tycoon', importance: 'normal' }).route, 'multi');
    assert.equal(negotiateRoute({ mode: 'economy', importance: 'critical' }).route, 'single');

    const lowHistory = negotiateRoute({
      mode: 'professional',
      importance: 'critical',
      token_budget_remaining: 10,
      history_samples: 20,
      history_divergence_rate: 0.1,
    });
    assert.equal(lowHistory.route, 'single');
    assert.equal(lowHistory.reason, 'history_divergence_low');
    assert.equal(lowHistory.routing_basis.kind, 'history');

    const highHistory = negotiateRoute({
      mode: 'professional',
      importance: 'critical',
      token_budget_remaining: 10,
      history_samples: 20,
      history_divergence_rate: 0.4,
    });
    assert.equal(highHistory.route, 'multi');
    assert.equal(highHistory.reason, 'history_divergence_high');
    assert.equal(highHistory.routing_basis.kind, 'history');
  });

  it('质量增益与返工风险分开路由，不把两个信号合成一个分数', () => {
    const highGain = negotiateRoute({
      mode: 'professional',
      importance: 'critical',
      token_budget_remaining: 10,
      history_samples: 20,
      history_quality_gain: 0.2,
    });
    assert.equal(highGain.route, 'multi');
    assert.equal(highGain.reason, 'quality_gain_high');
    assert.equal(highGain.quality_gain_estimate, 0.2);
    assert.equal(highGain.rework_risk_estimate, null);
    assert.equal(highGain.routing_basis.rule, 'quality_gain_and_rework_risk');

    const highRisk = negotiateRoute({
      mode: 'professional',
      importance: 'critical',
      token_budget_remaining: 10,
      history_samples: 20,
      history_quality_gain: 0.01,
      history_rework_rate: 0.5,
    });
    assert.equal(highRisk.route, 'multi');
    assert.equal(highRisk.reason, 'rework_risk_high');

    const moderateRisk = negotiateRoute({
      mode: 'professional',
      importance: 'critical',
      token_budget_remaining: 10,
      history_samples: 20,
      history_quality_gain: 0.01,
      history_rework_rate: 0.15,
    });
    assert.equal(moderateRisk.route, 'multi');
    assert.equal(moderateRisk.reason, 'rework_risk_moderate');

    const lowGainLowRisk = negotiateRoute({
      mode: 'professional',
      importance: 'critical',
      token_budget_remaining: 10,
      history_samples: 20,
      history_quality_gain: 0.01,
      history_rework_rate: 0.05,
    });
    assert.equal(lowGainLowRisk.route, 'single');
    assert.equal(lowGainLowRisk.reason, 'quality_gain_low');

    const negativeGain = negotiateRoute({
      mode: 'professional',
      importance: 'critical',
      token_budget_remaining: 10,
      history_samples: 20,
      history_quality_gain: -0.1,
      history_rework_rate: 0.05,
    });
    assert.equal(negativeGain.route, 'single');
    assert.equal(negativeGain.reason, 'quality_gain_negative');

    // Cold-start samples do not get to use quality/rework metrics as if they were history.
    const coldWithSignals = negotiateRoute({
      mode: 'professional',
      importance: 'critical',
      token_budget_remaining: 10,
      history_samples: 2,
      history_quality_gain: 0.9,
      history_rework_rate: 0.9,
    });
    assert.equal(coldWithSignals.route, 'multi');
    assert.equal(coldWithSignals.reason, 'critical_task_budget_ok');
    assert.equal(coldWithSignals.routing_basis.kind, 'cold_start');

    // Normal tasks stay single; high risk does not silently promote routine work.
    const normalWithRisk = negotiateRoute({
      mode: 'professional',
      importance: 'normal',
      history_samples: 20,
      history_quality_gain: 0.2,
      history_rework_rate: 0.5,
    });
    assert.equal(normalWithRisk.route, 'single');
    assert.equal(normalWithRisk.reason, 'normal_task');

    const blocked = negotiateRoute({
      mode: 'professional',
      importance: 'critical',
      token_budget_remaining: 0,
      history_samples: 20,
      history_rework_rate: 0.5,
    });
    assert.equal(blocked.route, 'single');
    assert.equal(blocked.reason, 'token_budget_exhausted');
  });

  it('round 持久化策略，并在 publicRound 暴露 importance/strategy/sync', () => {
    const created = createRound({
      mode: 'planB',
      task: { title: '核心支付链路', brief: '要求四机独立出方案', priority: 'high' },
      initiator: { machine_id: 'm1', name: 'ToFuture' },
      participants: MACHINES,
      now: 1_000,
      collab_mode: 'professional',
      importance: 'critical',
      project_id: 'proj-pay',
      scope: 'team',
      server: 'relay',
    });
    assert.equal(created.ok, true, JSON.stringify(created));
    assert.equal(created.round.collab.mode, 'professional');
    assert.equal(created.round.collab.importance, 'critical');
    assert.equal(created.round.collab.strategy, 'multi');
    assert.equal(created.round.collab.sync.project_id, 'proj-pay');
    assert.equal(created.round.collab.sync.server, 'relay');
    assert.equal(created.round.v, FLEET_JOINT_VERSION);
  });

  it('exposes which PlanB machines still need an active agent for proposal or scoring', () => {
    const round = {
      participants: MACHINES,
      abandoned_machines: [],
      judge_machine_id: null,
      proposals: [{ machine_id: 'm1', proposal_id: 'pr_1' }],
      ballots: { m1: { machine_id: 'm1', scores: { pr_1: 90 } } },
    };

    const blocked = participationSummary(round);
    assert.equal(blocked.quorum_required, 2);
    assert.equal(blocked.proposals_received, 1);
    assert.equal(blocked.ballots_received, 1);
    assert.equal(blocked.ready_to_tally, false);
    assert.equal(blocked.blocked_by, 'JOINT_SCORE_QUORUM');
    assert.deepEqual(blocked.proposals_missing_machine_ids, ['m2', 'm3', 'm4']);
    assert.deepEqual(blocked.ballots_missing_machine_ids, ['m2', 'm3', 'm4']);
    assert.equal(blocked.machines.length, 4);
    assert.equal(blocked.machines[0].needs_active_agent, false);
    assert.equal(blocked.machines[1].needs_active_agent, true);

    const ready = participationSummary({
      ...round,
      proposals: MACHINES.map((machine, index) => ({ machine_id: machine.machine_id, proposal_id: `pr_${index}` })),
      ballots: Object.fromEntries(MACHINES.map((machine) => [machine.machine_id, { machine_id: machine.machine_id, scores: {} }])),
    });
    assert.equal(ready.ready_to_tally, true);
    assert.equal(ready.blocked_by, null);
    assert.deepEqual(ready.ballots_missing_machine_ids, []);

    const scored = createRound({
      mode: 'planB',
      task: { title: 'participation', brief: 'participation' },
      initiator: { machine_id: 'm1', name: 'ToFuture' },
      participants: MACHINES,
      now: 1_000,
    });
    assert.equal(scored.ok, true, JSON.stringify(scored));
    assert.equal(publicRound(scored.round).participation.blocked_by, 'JOINT_PROPOSAL_REQUIRED');
  });
});
