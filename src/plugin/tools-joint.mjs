/**
 * S2-d: the joint-dev tool surface.
 *
 * Only the two inert halves live here: a plan can be created/read/listed, and a status can be read.
 * Approval and dispatch stay in `w2m-joint` (operator CLI) and the settings page — a model can never
 * sign an approval or send a command, which is the decision-2 boundary.
 */
import { mkdirSync } from 'node:fs';

import { buildPlan } from './joint-dev/dispatch.mjs';
import { jointSchemaBundle } from './joint-dev/schema.mjs';
import { assertDispatchAllowed, listPlans, loadApproval, loadPlan, savePlan } from './joint-dev/plan-store.mjs';
import { loadOperatorKey } from './operator-key.mjs';
import { resolveStateDir } from '../util/cli.mjs';

const json = (value) => JSON.stringify(value, null, 2);

export function registerJointTools(ctx, { defineTool, stateDir, machineName, output, progress }) {
  /**
   * `stateDir` here is the xclient ROOT, not a `joint-dev` subdirectory: plan-store appends
   * `joint-dev/plans` itself. Passing the subdirectory (as the old plugin wiring did) made every
   * plan land under `xclient/joint-dev/joint-dev/plans`, so the tool and `w2m-joint` CLI were
   * reading different stores. A missing value now falls back to the documented default layout
   * instead of returning `JOINT_STATE_UNAVAILABLE` before any plan can be created.
   */
  let stateRoot = null;
  try {
    stateRoot =
      typeof stateDir === 'string' && stateDir.trim() !== ''
        ? stateDir
        : resolveStateDir(undefined, '');
  } catch {
    stateRoot = null;
  }
  const requireStateDir = () => {
    if (stateRoot === null) return null;
    try {
      mkdirSync(stateRoot, { recursive: true, mode: 0o700 });
      return stateRoot;
    } catch {
      return null;
    }
  };

  ctx.tools.register(defineTool({
    name: 'w2m_joint_plan',
    description:
      'Joint-dev plan store (metadata only). action=create builds a canonical plan from steps_json ' +
      'or the 3.9.0 task_tree_json (nodes may carry tier/importance/merge_policy/budget_hint), action=list ' +
      'lists saved plans, action=get reads one, action=schema returns the public JSON Schema for plans, ' +
      'proposals and score ballots. Nothing is approved or dispatched by this tool.',
    parameters: {
      action: { type: 'string', enum: ['create', 'list', 'get', 'schema'], description: 'create | list | get | schema (default list)' },
      steps_json: { type: 'string', description: 'action=create: JSON array of steps; omitted when task_tree_json supplies the leaves' },
      task_tree_json: { type: 'string', description: 'action=create: optional 3.9.0 task tree JSON; nodes may carry tier/importance/merge_policy/budget_hint and leaves contain steps' },
      importance: { type: 'string', description: 'action=create: optional plan-level importance (normal|critical)' },
      budget_hint_json: { type: 'string', description: 'action=create: optional JSON object budget hint (metadata only)' },
      base_commit: { type: 'string', description: 'action=create: base commit the plan is anchored to' },
      acceptance_criteria_json: { type: 'string', description: 'action=create: optional JSON array of acceptance criteria (metadata only)' },
      tier: { type: 'string', description: 'action=create: optional task tier metadata' },
      merge_policy: { type: 'string', description: 'action=create: optional merge policy metadata' },
      plan_sha256: { type: 'string', description: 'action=get: the 64-hex plan id' },
    },
    output: output ?? { type: 'json' },
    async execute(args) {
      const action = typeof args?.action === 'string' ? args.action : 'list';
      if (action === 'schema') {
        return json({ ok: true, ...jointSchemaBundle() });
      }
      const dir = requireStateDir();
      if (dir === null) return json({ ok: false, code: 'JOINT_STATE_UNAVAILABLE', detail: { state_dir: stateRoot, reason: 'state directory is not writable' } });
      if (action === 'list') return json({ ok: true, ...listPlans({ stateDir: dir }) });
      if (action === 'get') {
        const loaded = loadPlan({ stateDir: dir, planSha: String(args?.plan_sha256 ?? '') });
        return json(loaded);
      }
      if (action === 'create') {
        let steps = null;
        if (typeof args?.steps_json === 'string' && args.steps_json.trim() !== '') {
          try { steps = JSON.parse(args.steps_json); } catch { return json({ ok: false, code: 'PLAN_STEPS_INVALID' }); }
          if (!Array.isArray(steps)) return json({ ok: false, code: 'PLAN_STEPS_INVALID' });
        }
        let taskTree = null;
        if (typeof args?.task_tree_json === 'string' && args.task_tree_json.trim() !== '') {
          try { taskTree = JSON.parse(args.task_tree_json); } catch { return json({ ok: false, code: 'PLAN_TASK_TREE_INVALID' }); }
          if (taskTree === null || typeof taskTree !== 'object')
            return json({ ok: false, code: 'PLAN_TASK_TREE_INVALID' });
        }
        let budgetHint;
        if (typeof args?.budget_hint_json === 'string' && args.budget_hint_json.trim() !== '') {
          try { budgetHint = JSON.parse(args.budget_hint_json); } catch { return json({ ok: false, code: 'PLAN_BUDGET_HINT_INVALID' }); }
          if (budgetHint === null || typeof budgetHint !== 'object' || Array.isArray(budgetHint))
            return json({ ok: false, code: 'PLAN_BUDGET_HINT_INVALID' });
        }
        let acceptanceCriteria = [];
        if (typeof args?.acceptance_criteria_json === 'string' && args.acceptance_criteria_json.trim() !== '') {
          try {
            acceptanceCriteria = JSON.parse(args.acceptance_criteria_json);
          } catch {
            return json({ ok: false, code: 'PLAN_ACCEPTANCE_INVALID' });
          }
          if (!Array.isArray(acceptanceCriteria)) return json({ ok: false, code: 'PLAN_ACCEPTANCE_INVALID' });
        }
        const built = buildPlan({
          base_commit: typeof args?.base_commit === 'string' ? args.base_commit : undefined,
          steps,
          task_tree: taskTree,
          importance: typeof args?.importance === 'string' ? args.importance : undefined,
          budget_hint: budgetHint,
          acceptance_criteria: acceptanceCriteria,
          tier: typeof args?.tier === 'string' ? args.tier : undefined,
          merge_policy: typeof args?.merge_policy === 'string' ? args.merge_policy : undefined,
        });
        if (built.ok !== true) return json(built);
        let saved;
        try {
          saved = savePlan({ stateDir: dir, plan: built.plan });
        } catch (error) {
          return json({ ok: false, code: 'JOINT_STATE_UNAVAILABLE', detail: { state_dir: dir, reason: String(error?.message ?? error) } });
        }
        if (saved.ok !== true) return json(saved);
        return json({
          ok: true,
          plan_sha256: built.plan.plan_sha256,
          steps: built.plan.steps.length,
          machines: [...new Set(built.plan.steps.map((step) => step.machine_id))],
          task_tree_nodes: Array.isArray(built.plan.task_tree) ? built.plan.task_tree.length : 0,
          tier: built.plan.tier ?? null,
          importance: built.plan.importance ?? null,
          merge_policy: built.plan.merge_policy ?? null,
          budget_hint: built.plan.budget_hint ?? null,
          path: saved.path,
          reused: saved.reused,
          initiator: machineName ?? null,
          schema: jointSchemaBundle().plans.id,
        });
      }
      return json({ ok: false, code: 'PLAN_ACTION_INVALID', detail: { action } });
    },
    presentCall: () => ({ card: 'generic', title: 'joint plan', kind: 'read', rawInput: {} }),
  }));

  ctx.tools.register(defineTool({
    name: 'w2m_joint_status',
    description:
      'Read one joint-dev plan and its approval state (metadata only): approval strength, expiry, ' +
      'whether a signed approval allows dispatch, and the per-step machine/command hash. It never ' +
      'returns argv, output or file bytes, and it cannot approve or dispatch.',
    parameters: {
      plan_sha256: { type: 'string', description: 'the 64-hex plan id' },
      action: { type: 'string', enum: ['status', 'progress'], description: 'status (default) or progress (relay projection; PROGRESS_UNSUPPORTED on an old relay)' },
    },
    output: output ?? { type: 'json' },
    async execute(args) {
      const dir = requireStateDir();
      if (dir === null) return json({ ok: false, code: 'JOINT_STATE_UNAVAILABLE', detail: { state_dir: stateRoot, reason: 'state directory is not writable' } });
      const planSha = String(args?.plan_sha256 ?? '');
      if ((args?.action ?? 'status') === 'progress') {
        if (typeof progress !== 'function') return json({ ok: false, code: 'PROGRESS_UNAVAILABLE' });
        return json(await progress({ planSha }));
      }
      const plan = loadPlan({ stateDir: dir, planSha });
      if (plan.ok !== true) return json(plan);
      const key = loadOperatorKey();
      const trusted = key.ok === true ? [key.key_id] : [];
      const gate = assertDispatchAllowed({ stateDir: dir, planSha, requireSignature: true, requireHuman: true, trustedOperatorKeyIds: trusted });
      const approval = loadApproval({ stateDir: dir, planSha, trustedOperatorKeyIds: trusted });
      return json({
        ok: true,
        plan_sha256: planSha,
        steps: plan.plan.steps.map((step) => ({ step_id: step.step_id, machine_id: step.machine_id, command_hash: step.command_hash, side_effect: step.side_effect ?? 'unknown' })),
        tier: plan.plan.tier ?? null,
        importance: plan.plan.importance ?? null,
        merge_policy: plan.plan.merge_policy ?? null,
        budget_hint: plan.plan.budget_hint ?? null,
        task_tree_nodes: Array.isArray(plan.plan.task_tree) ? plan.plan.task_tree.length : 0,
        approval: approval.ok === true
          ? { strength: approval.strength, approver: approval.approval.approver, expires_at: approval.approval.expires_at, key_id: approval.approval.operator_key?.key_id ?? null, human_confirmed: approval.human_confirmed === true }
          : { state: approval.code },
        dispatch_allowed: gate.ok === true,
        blocked_by: gate.ok === true ? null : gate.code,
        human_confirmed: gate.human_confirmed === true,
      });
    },
    presentCall: () => ({ card: 'generic', title: 'joint status', kind: 'read', rawInput: {} }),
  }));
}
