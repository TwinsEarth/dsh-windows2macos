/** PlanB final-plan approval: a second decision bound to the merged plan, not the analysis plan. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { buildPlan } from '../src/plugin/joint-dev/dispatch.mjs';
import {
  approvePlan,
  assertDispatchAllowed,
  loadApproval,
  savePlan,
} from '../src/plugin/joint-dev/plan-store.mjs';
import { createFleetJointStore } from '../src/plugin/fleet-joint/store.mjs';
import { createFleetJointService } from '../src/plugin/fleet-joint/service.mjs';

const sha256 = (value) => createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex');
const stateDir = () => mkdtempSync(join(tmpdir(), 'w2m-stage-'));
const NOW = Date.parse('2026-11-29T10:00:00.000Z');

function planFixture() {
  return buildPlan({
    base_commit: 'a'.repeat(40),
    steps: [
      { step_id: 's1', machine_id: 'm-1', command_argv: ['node', '-v'] },
      { step_id: 's2', machine_id: 'm-2', command_argv: ['node', '--test'] },
    ],
  }).plan;
}

function human(planSha, stage) {
  return {
    method: 'tty',
    tty: true,
    stage,
    challenge_sha256: 'c'.repeat(64),
    confirmed_at: new Date(NOW).toISOString(),
    plan_sha256: planSha,
  };
}

function agent(planSha, stage) {
  return {
    method: 'agent',
    agent: 'w2m-joint/test',
    stage,
    confirmed_at: new Date(NOW).toISOString(),
    plan_sha256: planSha,
  };
}

function approved(dir, plan, stage, overrides = {}) {
  return approvePlan({
    stateDir: dir,
    planSha: plan.plan_sha256,
    approver: 'operator',
    authority: 90,
    stage,
    now: NOW,
    humanConfirmation: human(plan.plan_sha256, stage),
    ...overrides,
  });
}

describe('plan approval stage', () => {
  it('defaults to stage=plan and records it in the signed body', () => {
    const dir = stateDir();
    const plan = planFixture();
    assert.equal(savePlan({ stateDir: dir, plan }).ok, true);
    const result = approvePlan({
      stateDir: dir,
      planSha: plan.plan_sha256,
      approver: 'operator',
      authority: 90,
      now: NOW,
      humanConfirmation: human(plan.plan_sha256, 'plan'),
    });
    assert.equal(result.ok, true, result.code);
    assert.equal(result.approval.stage, 'plan');
    assert.equal(result.approval.v, 3);
    const loaded = loadApproval({ stateDir: dir, planSha: plan.plan_sha256, now: NOW + 1_000 });
    assert.equal(loaded.stage, 'plan');
  });

  it('binds a final approval to the final plan and rejects the wrong expected stage', () => {
    const dir = stateDir();
    const plan = planFixture();
    savePlan({ stateDir: dir, plan });
    const result = approved(dir, plan, 'final');
    assert.equal(result.ok, true, result.code);
    assert.equal(result.approval.stage, 'final');

    const forFinal = assertDispatchAllowed({
      stateDir: dir,
      planSha: plan.plan_sha256,
      now: NOW + 1_000,
      expectedStage: 'final',
    });
    assert.equal(forFinal.ok, true);
    assert.equal(forFinal.stage, 'final');

    const forPlan = assertDispatchAllowed({
      stateDir: dir,
      planSha: plan.plan_sha256,
      now: NOW + 1_000,
      expectedStage: 'plan',
    });
    assert.equal(forPlan.ok, false);
    assert.equal(forPlan.code, 'APPROVAL_STAGE_MISMATCH');
    assert.deepEqual(forPlan.detail, { expected: 'plan', actual: 'final' });
  });

  it('refuses an unknown stage and a human confirmation for a different stage', () => {
    const dir = stateDir();
    const plan = planFixture();
    savePlan({ stateDir: dir, plan });
    const badStage = approved(dir, plan, 'merge');
    assert.equal(badStage.ok, false);
    assert.equal(badStage.code, 'APPROVAL_STAGE_INVALID');

    const mismatch = approved(dir, plan, 'final', { humanConfirmation: human(plan.plan_sha256, 'plan') });
    assert.equal(mismatch.ok, false);
    assert.equal(mismatch.code, 'APPROVAL_HUMAN_CONFIRMATION_STAGE_MISMATCH');

    // A legacy human block without stage means the original plan only; it cannot be reused for final.
    const legacyHuman = human(plan.plan_sha256, 'final');
    delete legacyHuman.stage;
    const unstated = approved(dir, plan, 'final', { humanConfirmation: legacyHuman });
    assert.equal(unstated.ok, false);
    assert.equal(unstated.code, 'APPROVAL_HUMAN_CONFIRMATION_STAGE_MISMATCH');
  });

  it('treats a legacy v2 approval without stage as a plan-stage approval', () => {
    const dir = stateDir();
    const plan = planFixture();
    savePlan({ stateDir: dir, plan });
    const body = {
      v: 2,
      plan_sha256: plan.plan_sha256,
      approver: 'legacy',
      authority: 90,
      note: '',
      approved_at: new Date(NOW).toISOString(),
      expires_at: new Date(NOW + 60_000).toISOString(),
    };
    const record = { ...body, approval_sha256: sha256(body) };
    mkdirSync(join(dir, 'joint-dev', 'approvals'), { recursive: true });
    writeFileSync(join(dir, 'joint-dev', 'approvals', plan.plan_sha256 + '.json'), JSON.stringify(record), 'utf8');

    const loaded = loadApproval({ stateDir: dir, planSha: plan.plan_sha256, now: NOW + 1_000 });
    assert.equal(loaded.ok, true, loaded.code);
    assert.equal(loaded.stage, 'plan');
    const gate = assertDispatchAllowed({
      stateDir: dir,
      planSha: plan.plan_sha256,
      now: NOW + 1_000,
      expectedStage: 'plan',
    });
    assert.equal(gate.ok, true);
  });
  it('records a signed agent confirmation and keeps it distinct from a human one', () => {
    const dir = stateDir();
    const plan = planFixture();
    savePlan({ stateDir: dir, plan });
    const result = approvePlan({
      stateDir: dir,
      planSha: plan.plan_sha256,
      approver: 'agent:operator-01',
      authority: 90,
      stage: 'plan',
      now: NOW,
      agentConfirmation: agent(plan.plan_sha256, 'plan'),
    });
    assert.equal(result.ok, true, result.code);
    assert.equal(result.approval.human_confirmation, undefined);
    assert.equal(result.approval.agent_confirmation.method, 'agent');

    const loaded = loadApproval({ stateDir: dir, planSha: plan.plan_sha256, now: NOW + 1_000 });
    assert.equal(loaded.ok, true, loaded.code);
    assert.equal(loaded.human_confirmed, false);
    assert.equal(loaded.agent_confirmed, true);
    assert.equal(loaded.confirmation_method, 'agent');
  });

  it('does not let an agent confirmation satisfy a human gate unless explicitly allowed', () => {
    const dir = stateDir();
    const plan = planFixture();
    savePlan({ stateDir: dir, plan });
    approvePlan({
      stateDir: dir,
      planSha: plan.plan_sha256,
      approver: 'agent:operator-01',
      authority: 90,
      stage: 'final',
      now: NOW,
      agentConfirmation: agent(plan.plan_sha256, 'final'),
    });

    const blocked = assertDispatchAllowed({
      stateDir: dir,
      planSha: plan.plan_sha256,
      now: NOW + 1_000,
      requireHuman: true,
      expectedStage: 'final',
    });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.code, 'APPROVAL_HUMAN_CONFIRMATION_REQUIRED');

    const allowed = assertDispatchAllowed({
      stateDir: dir,
      planSha: plan.plan_sha256,
      now: NOW + 1_000,
      requireHuman: true,
      allowAgentApproval: true,
      expectedStage: 'final',
    });
    assert.equal(allowed.ok, true, allowed.code);
    assert.equal(allowed.agent_confirmed, true);
    assert.equal(allowed.human_confirmed, false);
  });

  it('rejects an agent confirmation bound to another stage', () => {
    const dir = stateDir();
    const plan = planFixture();
    savePlan({ stateDir: dir, plan });
    const result = approvePlan({
      stateDir: dir,
      planSha: plan.plan_sha256,
      approver: 'agent:operator-01',
      authority: 90,
      stage: 'final',
      now: NOW,
      agentConfirmation: agent(plan.plan_sha256, 'plan'),
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'APPROVAL_AGENT_CONFIRMATION_STAGE_MISMATCH');
  });
});

describe('markDispatched stage gate', () => {
  function serviceWithSpy(dir, calls) {
    const store = createFleetJointStore({ stateDir: dir });
    return createFleetJointService({
      store,
      machineId: 'm1',
      machineName: 'ToFuture',
      now: () => NOW,
      approvalGateFn: (input) => {
        calls.push(input);
        return { ok: true };
      },
    });
  }

  async function preparedRound(service, mode) {
    const opened = await service.open({
      mode: 'planA',
      task: { title: 'stage gate', brief: 'stage gate' },
      participants: [
        { machine_id: 'm1', name: 'ToFuture' },
        { machine_id: 'm2', name: 'macmini' },
      ],
    });
    assert.equal(opened.ok, true, JSON.stringify(opened));
    const analyzed = await service.analyze({
      roundId: opened.round.round_id,
      analysis: { summary: 'x' },
      steps: [
        { step_id: 's1', machine_id: 'm1', command_argv: ['node', '-v'], write_scope: [] },
        { step_id: 's2', machine_id: 'm2', command_argv: ['node', '-v'], write_scope: [] },
      ],
    });
    assert.equal(analyzed.ok, true, JSON.stringify(analyzed));
    if (mode === 'planB') {
      const loaded = service.store.loadRound(opened.round.round_id);
      assert.equal(loaded.ok, true, loaded.code);
      const round = { ...loaded.round, mode: 'planB' };
      assert.equal(service.store.saveRound(round).ok, true);
    }
    return { roundId: opened.round.round_id, planSha: analyzed.plan_sha256 };
  }

  it('requires stage=final and a human confirmation for PlanB', async () => {
    const calls = [];
    const dir = stateDir();
    const service = serviceWithSpy(dir, calls);
    const { roundId, planSha } = await preparedRound(service, 'planB');
    const dispatched = service.markDispatched({ roundId, planSha256: planSha });
    assert.equal(dispatched.ok, true, JSON.stringify(dispatched));
    assert.equal(calls.length, 1);
    assert.equal(calls[0].expectedStage, 'final');
    assert.equal(calls[0].requireHuman, true);
    assert.equal(calls[0].requireSignature, true);
  });

  it('keeps stage=plan for PlanA and surfaces the mismatch detail', async () => {
    const calls = [];
    const service = serviceWithSpy(stateDir(), calls);
    const { roundId, planSha } = await preparedRound(service, 'planA');
    service.markDispatched({ roundId, planSha256: planSha });
    assert.equal(calls[0].expectedStage, 'plan');
    assert.equal(calls[0].requireHuman, false);
  });

  it('forwards the explicit agent-approval opt-in to the gate', async () => {
    const calls = [];
    const service = serviceWithSpy(stateDir(), calls);
    const { roundId, planSha } = await preparedRound(service, 'planB');
    service.markDispatched({ roundId, planSha256: planSha, allowAgentApproval: true });
    assert.equal(calls[0].requireHuman, true);
    assert.equal(calls[0].allowAgentApproval, true);
  });
});
