/**
 * MergePlan v1 and its merge-engine handoff.
 *
 * The plan is metadata: every module carries exactly one ArtifactRef, and the patch text only
 * enters through the resolver at apply time. These tests use a fake git runner so they prove the
 * manifest and the handoff, not the host's git installation.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createArtifactRef } from '../src/util/artifact-ref.mjs';
import { buildMergePlan, mergePlanPatchSeries, verifyMergePlan } from '../src/plugin/joint-dev/merge-plan.mjs';
import { mergePatchesFromPlan } from '../src/plugin/joint-dev/merge-engine.mjs';

const PLAN_SHA = 'a'.repeat(64);
const APPROVAL_SHA = 'b'.repeat(64);
const BASE = 'c'.repeat(40);

function refFor({ taskId = 't_merge', machineId, kind = 'patch', planSha256 = PLAN_SHA, approvalSha256 = APPROVAL_SHA, sha = '1' } = {}) {
  const built = createArtifactRef({
    taskId,
    machineId,
    kind,
    planSha256,
    approvalSha256,
    relPath: 'sink/' + machineId + '.patch',
    cipherSha256: sha.repeat(64),
    cipherBytes: 10,
    plainBytes: 20,
  });
  assert.equal(built.ok, true, JSON.stringify(built));
  return built.ref;
}

function moduleFor({ moduleId, machineId, proposalId, order, patchRef, rationale = null }) {
  return {
    module_id: moduleId,
    source_machine_id: machineId,
    proposal_id: proposalId,
    order,
    patch_ref: patchRef,
    rationale,
  };
}

function builtPlan({ modules, proposalIds = ['p_api', 'p_ui'] } = {}) {
  return buildMergePlan({
    roundId: 'jr_merge_plan',
    taskId: 't_merge',
    planSha256: PLAN_SHA,
    approvalSha256: APPROVAL_SHA,
    baseCommit: BASE,
    modules,
    proposalIds,
    expectedMachineIds: ['m1', 'm2'],
  });
}

describe('MergePlan v1', () => {
  it('orders modules deterministically and keeps patch bytes out of the plan', () => {
    const apiRef = refFor({ machineId: 'm1', sha: '1' });
    const uiRef = refFor({ machineId: 'm2', sha: '2' });
    const plan = builtPlan({
      modules: [
        moduleFor({ moduleId: 'ui', machineId: 'm2', proposalId: 'p_ui', order: 1, patchRef: uiRef }),
        moduleFor({ moduleId: 'api', machineId: 'm1', proposalId: 'p_api', order: 0, patchRef: apiRef }),
      ],
    });
    assert.equal(plan.ok, true, JSON.stringify(plan));
    assert.equal(plan.merge_mode, 'module_graft');
    assert.equal(plan.apply_mode, 'operator_approved_patch_series');
    assert.equal(plan.module_count, 2);
    assert.deepEqual(plan.modules.map((module) => module.module_id), ['api', 'ui']);
    assert.equal(plan.modules[0].patch_ref.object_id, apiRef.object_id);
    assert.equal(JSON.stringify(plan).includes('diff --git'), false, 'the plan is metadata, not patch text');

    const checked = verifyMergePlan(plan);
    assert.equal(checked.ok, true, JSON.stringify(checked));
    assert.equal(checked.merge_plan_sha256, plan.merge_plan_sha256);
  });

  it('refuses duplicate modules instead of silently picking one', () => {
    const ref = refFor({ machineId: 'm1' });
    const plan = builtPlan({
      modules: [
        moduleFor({ moduleId: 'api', machineId: 'm1', proposalId: 'p_api', order: 0, patchRef: ref }),
        moduleFor({ moduleId: 'api', machineId: 'm1', proposalId: 'p_api', order: 1, patchRef: ref }),
      ],
    });
    assert.equal(plan.ok, false);
    assert.equal(plan.code, 'MERGE_PLAN_CONFLICT');
    assert.deepEqual(plan.detail.conflicts, [{ kind: 'duplicate_module', module_id: 'api' }]);
  });

  it('refuses a patch ref that belongs to another task', () => {
    const foreign = refFor({ taskId: 't_other', machineId: 'm1' });
    const plan = builtPlan({
      modules: [moduleFor({ moduleId: 'api', machineId: 'm1', proposalId: 'p_api', order: 0, patchRef: foreign })],
    });
    assert.equal(plan.ok, false);
    assert.equal(plan.code, 'MERGE_PLAN_PATCH_REF_TASK_MISMATCH');
  });

  it('refuses a tampered plan hash before it reaches the engine', () => {
    const ref = refFor({ machineId: 'm1' });
    const plan = builtPlan({
      modules: [moduleFor({ moduleId: 'api', machineId: 'm1', proposalId: 'p_api', order: 0, patchRef: ref })],
    });
    const tampered = { ...plan, base_commit: 'd'.repeat(40) };
    const checked = verifyMergePlan(tampered);
    assert.equal(checked.ok, false);
    assert.equal(checked.code, 'MERGE_PLAN_HASH_MISMATCH');
  });

  it('turns a verified plan into the patch series merge-engine consumes', () => {
    const apiRef = refFor({ machineId: 'm1', sha: '1' });
    const uiRef = refFor({ machineId: 'm2', sha: '2' });
    const plan = builtPlan({
      modules: [
        moduleFor({ moduleId: 'ui', machineId: 'm2', proposalId: 'p_ui', order: 1, patchRef: uiRef }),
        moduleFor({ moduleId: 'api', machineId: 'm1', proposalId: 'p_api', order: 0, patchRef: apiRef }),
      ],
    });
    assert.equal(plan.ok, true);
    const patches = {
      [apiRef.object_id]: 'diff --git a/api.txt b/api.txt\n',
      [uiRef.object_id]: 'diff --git a/ui.txt b/ui.txt\n',
    };
    const series = mergePlanPatchSeries(plan, {
      resolvePatchRef: (ref) => patches[ref.object_id],
    });
    assert.equal(series.ok, true, JSON.stringify(series));
    assert.equal(series.base_commit, BASE);
    assert.deepEqual(series.patches.map((patch) => patch.step_id), ['api', 'ui']);
    assert.deepEqual(series.patches.map((patch) => patch.machine_id), ['m1', 'm2']);
  });

  it('fails closed when the patch resolver is missing or cannot resolve a ref', () => {
    const ref = refFor({ machineId: 'm1' });
    const plan = builtPlan({
      modules: [moduleFor({ moduleId: 'api', machineId: 'm1', proposalId: 'p_api', order: 0, patchRef: ref })],
    });
    assert.equal(plan.ok, true);

    const noResolver = mergePlanPatchSeries(plan);
    assert.equal(noResolver.ok, false);
    assert.equal(noResolver.code, 'MERGE_PATCH_REF_RESOLVER_REQUIRED');

    const unresolved = mergePlanPatchSeries(plan, { resolvePatchRef: () => ({ ok: false, code: 'SINK_MISSING' }) });
    assert.equal(unresolved.ok, false);
    assert.equal(unresolved.code, 'MERGE_PATCH_REF_UNRESOLVED');
    assert.equal(unresolved.detail.code, 'SINK_MISSING');
  });

  it('hands a MergePlan to merge-engine without letting a foreign ref through', () => {
    const apiRef = refFor({ machineId: 'm1', sha: '1' });
    const uiRef = refFor({ machineId: 'm2', sha: '2' });
    const plan = builtPlan({
      modules: [
        moduleFor({ moduleId: 'api', machineId: 'm1', proposalId: 'p_api', order: 0, patchRef: apiRef }),
        moduleFor({ moduleId: 'ui', machineId: 'm2', proposalId: 'p_ui', order: 1, patchRef: uiRef }),
      ],
    });
    assert.equal(plan.ok, true);
    const calls = [];
    const runGit = (args) => {
      calls.push(args);
      if (args[0] === 'cat-file') return 'ok';
      if (args[0] === 'rev-parse') return 'e'.repeat(40);
      return '';
    };
    const patches = {
      [apiRef.object_id]: 'diff --git a/api.txt b/api.txt\n',
      [uiRef.object_id]: 'diff --git a/ui.txt b/ui.txt\n',
    };
    const merged = mergePatchesFromPlan({
      repoDir: process.cwd(),
      plan,
      resolvePatchRef: (ref) => patches[ref.object_id],
      runGit,
    });
    assert.equal(merged.ok, true, JSON.stringify(merged));
    assert.deepEqual(merged.applied, [
      { step_id: 'api', machine_id: 'm1' },
      { step_id: 'ui', machine_id: 'm2' },
    ]);
    assert.equal(calls.some((args) => args[0] === 'apply' && args[1] === '--3way'), true);
  });
});
