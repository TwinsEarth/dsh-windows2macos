/** `w2m_joint_round` 工具面：策略预览与 Agent 协商的参数透传。 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { registerFleetJointTools } from '../src/plugin/fleet-joint/tools.mjs';

function makeTool({ service = {}, machineId = 'm1', participants = () => [] } = {}) {
  let tool = null;
  const ctx = { tools: { register: (registered) => { tool = registered; } } };
  registerFleetJointTools(ctx, {
    defineTool: (shape) => shape,
    service,
    output: { type: 'json' },
    machineId,
    participants,
  });
  assert.ok(tool, 'tool was registered');
  return tool;
}

describe('w2m_joint_round tool: policy/negotiate', () => {
  it('policy 透传三模式、重要性、同步范围和错误码', async () => {
    const tool = makeTool();
    const economy = JSON.parse(await tool.execute({
      action: 'policy',
      collab_mode: 'economy',
      importance: 'critical',
      strategy: 'multi',
    }));
    assert.equal(economy.ok, false);
    assert.equal(economy.code, 'COLLAB_ECONOMY_REQUIRES_SINGLE');

    const critical = JSON.parse(await tool.execute({
      action: 'policy',
      collab_mode: 'professional',
      importance: 'critical',
      sync_scope: 'team',
      project_id: 'proj-tool',
      server: 'relay',
    }));
    assert.equal(critical.ok, true, JSON.stringify(critical));
    assert.equal(critical.policy.strategy, 'multi');
    assert.equal(critical.policy.sync.project_id, 'proj-tool');
    assert.equal(critical.local_machine_id, 'm1');
  });

  it('negotiate 在预算耗尽/带宽差时建议单机，预算足才建议多机', async () => {
    const tool = makeTool();
    const broke = JSON.parse(await tool.execute({
      action: 'negotiate',
      collab_mode: 'professional',
      importance: 'critical',
      token_budget_remaining: 0,
    }));
    assert.equal(broke.route, 'single');
    assert.equal(broke.reason, 'token_budget_exhausted');

    const rich = JSON.parse(await tool.execute({
      action: 'negotiate',
      collab_mode: 'professional',
      importance: 'critical',
      token_budget_remaining: 100000,
      bandwidth_class: 'good',
    }));
    assert.equal(rich.route, 'multi');
    assert.equal(rich.reason, 'critical_task_budget_ok');
    assert.equal(rich.routing_basis.kind, 'cold_start');
    assert.equal(rich.routing_basis.history_samples, 0);

    const history = JSON.parse(await tool.execute({
      action: 'negotiate',
      collab_mode: 'professional',
      importance: 'critical',
      token_budget_remaining: 100000,
      history_samples: 20,
      history_divergence_rate: 0.1,
    }));
    assert.equal(history.route, 'single');
    assert.equal(history.reason, 'history_divergence_low');
    assert.equal(history.routing_basis.kind, 'history');
  });

  it('negotiate 透传质量增益与返工风险，并按风险优先多机', async () => {
    const tool = makeTool();
    const rework = JSON.parse(await tool.execute({
      action: 'negotiate',
      collab_mode: 'professional',
      importance: 'critical',
      token_budget_remaining: 100000,
      history_samples: 20,
      history_quality_gain: -0.2,
      history_rework_rate: 0.45,
    }));
    assert.equal(rework.route, 'multi');
    assert.equal(rework.reason, 'rework_risk_high');
    assert.equal(rework.quality_gain_estimate, -0.2);
    assert.equal(rework.rework_risk_estimate, 0.45);
    assert.equal(rework.routing_basis.rule, 'quality_gain_and_rework_risk');

    const quality = JSON.parse(await tool.execute({
      action: 'negotiate',
      collab_mode: 'professional',
      importance: 'critical',
      token_budget_remaining: 100000,
      history_samples: 20,
      history_quality_gain: 0.2,
      history_rework_rate: 0.05,
    }));
    assert.equal(quality.route, 'multi');
    assert.equal(quality.reason, 'quality_gain_high');

    const low = JSON.parse(await tool.execute({
      action: 'negotiate',
      collab_mode: 'professional',
      importance: 'critical',
      token_budget_remaining: 100000,
      history_samples: 20,
      history_quality_gain: -0.2,
      history_rework_rate: 0.05,
    }));
    assert.equal(low.route, 'single');
    assert.equal(low.reason, 'quality_gain_negative');
  });
});
