/**
 * MergePlan v1: a deterministic, operator-approved module graft manifest.
 *
 * This is not a merger and it is not the whole-text `blended` candidate. It records which
 * module comes from which machine, in which order, through exactly one ArtifactRef per module.
 * `mergePatchesFromPlan` turns that manifest into the patch series `merge-engine.mjs` applies;
 * the engine still performs `git apply --3way` in a temporary worktree and still refuses on
 * `MERGE_CONFLICT` instead of resolving it.
 *
 * The plan carries metadata only. The patch bytes stay in the local sink; a resolver callback
 * supplies them at apply time. A ref is bound to the same task, machine, plan and (when present)
 * approval as the manifest, so a patch from another execution cannot be grafted silently.
 */
import { createHash } from 'node:crypto';
import { verifyArtifactRef } from '../../util/artifact-ref.mjs';

export const MERGE_PLAN_VERSION = 1;
export const MERGE_PLAN_APPLY_MODE = 'operator_approved_patch_series';
const HEX40 = /^[0-9a-f]{40}$/i;
const HEX64 = /^[0-9a-f]{64}$/i;

function fail(code, detail = null) {
  return { ok: false, code, detail };
}

function text(value, max = 200) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed === '' || trimmed.length > max) return null;
  return trimmed;
}

function stable(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(stable).join(',') + ']';
  return '{' + Object.keys(value).sort().map((key) => JSON.stringify(key) + ':' + stable(value[key])).join(',') + '}';
}

export function mergePlanSha256(value) {
  return createHash('sha256').update(stable(value), 'utf8').digest('hex');
}

function verifyModuleRef(ref, module, { task, machineId, plan, approval, verifyRef }) {
  const verified = verifyRef(ref);
  if (verified?.ok !== true) {
    return fail('MERGE_PLAN_PATCH_REF_INVALID', { module_id: module.module_id, code: verified?.code ?? null });
  }
  if (typeof ref.task_id !== 'string' || ref.task_id !== task) {
    return fail('MERGE_PLAN_PATCH_REF_TASK_MISMATCH', { module_id: module.module_id });
  }
  if (typeof ref.machine_id !== 'string' || ref.machine_id !== machineId) {
    return fail('MERGE_PLAN_PATCH_REF_MACHINE_MISMATCH', { module_id: module.module_id });
  }
  if (typeof ref.plan_sha256 !== 'string' || ref.plan_sha256 !== plan) {
    return fail('MERGE_PLAN_PATCH_REF_PLAN_MISMATCH', { module_id: module.module_id });
  }
  if (approval !== null && ref.approval_sha256 !== approval) {
    return fail('MERGE_PLAN_PATCH_REF_APPROVAL_MISMATCH', { module_id: module.module_id });
  }
  if (ref.kind !== 'patch' && ref.kind !== 'artifact') {
    return fail('MERGE_PLAN_PATCH_REF_KIND_INVALID', { module_id: module.module_id, kind: ref.kind ?? null });
  }
  return { ok: true };
}

/**
 * @param {{roundId: string, taskId: string, planSha256: string, approvalSha256?: string|null,
 *          baseCommit: string, modules: Array<object>, proposalIds?: string[]|null,
 *          expectedMachineIds: string[], verifyRef?: Function}} input
 */
export function buildMergePlan({
  roundId,
  taskId,
  planSha256,
  approvalSha256 = null,
  baseCommit,
  modules,
  proposalIds = null,
  expectedMachineIds,
  verifyRef = verifyArtifactRef,
}) {
  const round = text(roundId, 200);
  const task = text(taskId, 200);
  const plan = text(planSha256, 64);
  const base = text(baseCommit, 40);
  const approvalProvided = approvalSha256 !== null && approvalSha256 !== undefined;
  const approval = approvalProvided ? text(approvalSha256, 64) : null;
  if (round === null) return fail('MERGE_PLAN_ROUND_INVALID');
  if (task === null) return fail('MERGE_PLAN_TASK_INVALID');
  if (plan === null || !HEX64.test(plan)) return fail('MERGE_PLAN_PLAN_SHA_INVALID');
  if (approvalProvided && (approval === null || !HEX64.test(approval))) {
    return fail('MERGE_PLAN_APPROVAL_SHA_INVALID');
  }
  if (base === null || !HEX40.test(base)) return fail('MERGE_PLAN_BASE_COMMIT_INVALID');
  if (!Array.isArray(modules) || modules.length === 0) return fail('MERGE_PLAN_MODULES_REQUIRED');
  if (!Array.isArray(expectedMachineIds) || expectedMachineIds.length === 0) {
    return fail('MERGE_PLAN_MACHINES_INVALID');
  }
  if (typeof verifyRef !== 'function') return fail('MERGE_PLAN_REF_VERIFIER_REQUIRED');
  const expected = new Set(expectedMachineIds.map((value) => text(value, 200)).filter(Boolean));
  const knownProposals = Array.isArray(proposalIds) ? new Set(proposalIds) : null;

  const seenModules = new Set();
  const seenOrders = new Set();
  const normalized = [];
  const conflicts = [];

  for (const module of modules) {
    if (module === null || typeof module !== 'object' || Array.isArray(module)) {
      return fail('MERGE_PLAN_MODULE_INVALID', { reason: 'module must be an object' });
    }
    const moduleId = text(module.module_id, 80);
    const machineId = text(module.source_machine_id, 200);
    const proposalId = text(module.proposal_id, 200);
    const order = Number.isInteger(module.order) ? module.order : null;
    if (moduleId === null) return fail('MERGE_PLAN_MODULE_INVALID', { reason: 'module_id' });
    if (machineId === null) return fail('MERGE_PLAN_MODULE_INVALID', { reason: 'source_machine_id' });
    if (proposalId === null) return fail('MERGE_PLAN_MODULE_INVALID', { reason: 'proposal_id' });
    if (order === null || order < 0) return fail('MERGE_PLAN_MODULE_INVALID', { reason: 'order' });
    if (!expected.has(machineId)) return fail('MERGE_PLAN_MACHINE_UNPLANNED', { machine_id: machineId });
    if (knownProposals !== null && !knownProposals.has(proposalId)) {
      return fail('MERGE_PLAN_PROPOSAL_UNKNOWN', { proposal_id: proposalId });
    }
    if (seenModules.has(moduleId)) {
      conflicts.push({ kind: 'duplicate_module', module_id: moduleId });
      continue;
    }
    if (seenOrders.has(order)) {
      conflicts.push({ kind: 'duplicate_order', order });
      continue;
    }
    if (module.patch_ref === null || module.patch_ref === undefined) {
      return fail('MERGE_PLAN_PATCH_REF_REQUIRED', { module_id: moduleId });
    }
    const checked = verifyModuleRef(module.patch_ref, { module_id: moduleId }, {
      task,
      machineId,
      plan,
      approval,
      verifyRef,
    });
    if (checked.ok !== true) return checked;
    seenModules.add(moduleId);
    seenOrders.add(order);
    normalized.push({
      module_id: moduleId,
      source_machine_id: machineId,
      proposal_id: proposalId,
      order,
      patch_ref: module.patch_ref,
      required: module.required === true,
      rationale: text(module.rationale, 500),
    });
  }

  if (conflicts.length > 0) return fail('MERGE_PLAN_CONFLICT', { conflicts });
  normalized.sort((left, right) => left.order - right.order);
  const body = {
    v: MERGE_PLAN_VERSION,
    round_id: round,
    task_id: task,
    plan_sha256: plan,
    approval_sha256: approval,
    base_commit: base,
    modules: normalized,
    apply_mode: MERGE_PLAN_APPLY_MODE,
    merge_mode: 'module_graft',
    requires_operator_approval: true,
    release_executed: false,
  };
  return {
    ok: true,
    ...body,
    merge_plan_sha256: mergePlanSha256(body),
    module_count: normalized.length,
  };
}

/** Re-check a plan loaded from disk before it reaches the engine. */
export function verifyMergePlan(plan, { verifyRef = verifyArtifactRef } = {}) {
  if (plan === null || typeof plan !== 'object' || Array.isArray(plan)) {
    return fail('MERGE_PLAN_INVALID', { reason: 'plan must be an object' });
  }
  if (plan.v !== MERGE_PLAN_VERSION) return fail('MERGE_PLAN_VERSION_UNSUPPORTED', { v: plan.v ?? null });
  const round = text(plan.round_id, 200);
  const task = text(plan.task_id, 200);
  const planSha = text(plan.plan_sha256, 64);
  const approval = plan.approval_sha256 === null || plan.approval_sha256 === undefined
    ? null
    : text(plan.approval_sha256, 64);
  const base = text(plan.base_commit, 40);
  if (round === null) return fail('MERGE_PLAN_ROUND_INVALID');
  if (task === null) return fail('MERGE_PLAN_TASK_INVALID');
  if (planSha === null || !HEX64.test(planSha)) return fail('MERGE_PLAN_PLAN_SHA_INVALID');
  if (plan.approval_sha256 !== null && plan.approval_sha256 !== undefined && (approval === null || !HEX64.test(approval))) {
    return fail('MERGE_PLAN_APPROVAL_SHA_INVALID');
  }
  if (base === null || !HEX40.test(base)) return fail('MERGE_PLAN_BASE_COMMIT_INVALID');
  if (plan.apply_mode !== MERGE_PLAN_APPLY_MODE) return fail('MERGE_PLAN_APPLY_MODE_INVALID', { apply_mode: plan.apply_mode ?? null });
  if (plan.merge_mode !== 'module_graft') return fail('MERGE_PLAN_MERGE_MODE_INVALID', { merge_mode: plan.merge_mode ?? null });
  if (plan.requires_operator_approval !== true) return fail('MERGE_PLAN_APPROVAL_REQUIRED');
  if (plan.release_executed !== false) return fail('MERGE_PLAN_ALREADY_RELEASED');
  if (!Array.isArray(plan.modules) || plan.modules.length === 0) return fail('MERGE_PLAN_MODULES_REQUIRED');
  if (typeof verifyRef !== 'function') return fail('MERGE_PLAN_REF_VERIFIER_REQUIRED');

  const body = {
    v: plan.v,
    round_id: round,
    task_id: task,
    plan_sha256: planSha,
    approval_sha256: approval,
    base_commit: base,
    modules: plan.modules,
    apply_mode: plan.apply_mode,
    merge_mode: plan.merge_mode,
    requires_operator_approval: plan.requires_operator_approval,
    release_executed: plan.release_executed,
  };
  const digest = mergePlanSha256(body);
  if (typeof plan.merge_plan_sha256 !== 'string' || plan.merge_plan_sha256 !== digest) {
    return fail('MERGE_PLAN_HASH_MISMATCH', { expected: digest, actual: plan.merge_plan_sha256 ?? null });
  }

  const seenModules = new Set();
  const seenOrders = new Set();
  let previousOrder = -1;
  for (const module of plan.modules) {
    if (module === null || typeof module !== 'object' || Array.isArray(module)) {
      return fail('MERGE_PLAN_MODULE_INVALID', { reason: 'module must be an object' });
    }
    const moduleId = text(module.module_id, 80);
    const machineId = text(module.source_machine_id, 200);
    const proposalId = text(module.proposal_id, 200);
    const order = Number.isInteger(module.order) ? module.order : null;
    if (moduleId === null) return fail('MERGE_PLAN_MODULE_INVALID', { reason: 'module_id' });
    if (machineId === null) return fail('MERGE_PLAN_MODULE_INVALID', { reason: 'source_machine_id' });
    if (proposalId === null) return fail('MERGE_PLAN_MODULE_INVALID', { reason: 'proposal_id' });
    if (order === null || order < 0 || order < previousOrder) return fail('MERGE_PLAN_MODULE_INVALID', { reason: 'order' });
    if (seenModules.has(moduleId)) return fail('MERGE_PLAN_CONFLICT', { conflicts: [{ kind: 'duplicate_module', module_id: moduleId }] });
    if (seenOrders.has(order)) return fail('MERGE_PLAN_CONFLICT', { conflicts: [{ kind: 'duplicate_order', order }] });
    if (module.patch_ref === null || module.patch_ref === undefined) {
      return fail('MERGE_PLAN_PATCH_REF_REQUIRED', { module_id: moduleId });
    }
    const checked = verifyModuleRef(module.patch_ref, { module_id: moduleId }, {
      task,
      machineId,
      plan: planSha,
      approval,
      verifyRef,
    });
    if (checked.ok !== true) return checked;
    seenModules.add(moduleId);
    seenOrders.add(order);
    previousOrder = order;
  }
  return {
    ok: true,
    ...body,
    merge_plan_sha256: digest,
    module_count: plan.modules.length,
  };
}

/**
 * Turn a verified plan into the patch series `mergePatches` accepts.
 *
 * `resolvePatchRef(ref, module)` returns the patch text or `{ok:true, patch}`. It is supplied by
 * the caller because only that caller knows the local sink; the plan itself never carries bytes.
 */
export function mergePlanPatchSeries(plan, { resolvePatchRef } = {}) {
  const checked = verifyMergePlan(plan);
  if (checked.ok !== true) return checked;
  if (typeof resolvePatchRef !== 'function') return fail('MERGE_PATCH_REF_RESOLVER_REQUIRED');
  const patches = [];
  for (const module of checked.modules) {
    let resolved;
    try {
      resolved = resolvePatchRef(module.patch_ref, module);
    } catch (error) {
      return fail('MERGE_PATCH_REF_UNRESOLVED', {
        module_id: module.module_id,
        message: error instanceof Error ? error.message : String(error),
      });
    }
    const patch = typeof resolved === 'string' ? resolved : resolved?.patch;
    if (typeof patch !== 'string' || patch === '') {
      return fail('MERGE_PATCH_REF_UNRESOLVED', {
        module_id: module.module_id,
        code: resolved?.code ?? null,
      });
    }
    patches.push({
      step_id: module.module_id,
      machine_id: module.source_machine_id,
      patch,
    });
  }
  return {
    ok: true,
    merge_plan_sha256: checked.merge_plan_sha256,
    base_commit: checked.base_commit,
    patches,
  };
}
