/**
 * 联合开发：计划 → 控制面信封 → 分发（R1–R4 的生产接线点）。
 *
 * 只构造"任务指令 + 元数据"：任务 ID、机器、步骤、命令 hash、base commit、写范围。
 * 任何用户代码/文件/输出字节都不允许出现在这里；发送前逐条过 redline.inspectControlMessage，
 * 失败即拒绝并写审计（只记元数据）。本模块不做网络 I/O，sendFn 由调用方注入。
 */
import { createHash } from 'node:crypto';

import { classifyCommandSideEffect } from '../../agent/allowed-commands.mjs';
import { computeCommandHash, normalizeCwdRel, SHELL_ID_DIRECT } from '../../relay/state.mjs';

import { appendAudit } from './audit-file.mjs';
import { createAudit, inspectControlMessage } from './redline.mjs';

export const MAX_STEPS = 16;
const DATA_KEYS = new Set(['data', 'file', 'files', 'content', 'patch', 'diff', 'blob', 'bytes', 'stdout', 'stderr', 'base64', 'text']);
const MERGE_POLICIES = new Set([
  'single',
  'score-fuse',
  // 3.8.x plan schema accepted these names; keep them for already-recorded plans.
  'winner',
  'manual_quality_gated',
  'all_unique',
  'diff-sections-only',
]);

const sha256 = (value) => createHash('sha256').update(String(value), 'utf8').digest('hex');

function scanData(value, path, hits) {
  if (value === null || typeof value !== 'object') return;
  if (Array.isArray(value)) { value.forEach((entry, index) => scanData(entry, path + '[' + index + ']', hits)); return; }
  for (const [key, child] of Object.entries(value)) {
    const keyPath = path === '' ? key : path + '.' + key;
    if (DATA_KEYS.has(key.toLowerCase())) hits.push(keyPath);
    scanData(child, keyPath, hits);
  }
}

function planImportance(value) {
  if (typeof value !== 'string') return null;
  const lower = value.trim().toLowerCase();
  if (lower === 'normal') return 'normal';
  if (['core', 'critical', 'high', 'urgent', 'p0', 'p1'].includes(lower)) return 'critical';
  return null;
}

function planBudgetHint(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  try {
    const encoded = JSON.stringify(value);
    if (Buffer.byteLength(encoded, 'utf8') > 4096) return null;
    const parsed = JSON.parse(encoded);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function stepMeta(step) {
  const result = {};
  if (typeof step?.tier === 'string' && step.tier.trim() !== '') result.tier = step.tier.trim().slice(0, 40);
  const importance = planImportance(step?.importance);
  if (importance !== null) result.importance = importance;
  if (typeof step?.merge_policy === 'string' && MERGE_POLICIES.has(step.merge_policy))
    result.merge_policy = step.merge_policy;
  const budget = planBudgetHint(step?.budget_hint);
  if (budget !== null) result.budget_hint = budget;
  if (typeof step?.task_id === 'string' && step.task_id.trim() !== '')
    result.task_id = step.task_id.trim().slice(0, 80);
  return result;
}

function validateTaskTreeMeta(tree) {
  if (tree === null || tree === undefined) return null;
  const entries = Array.isArray(tree)
    ? tree
    : Array.isArray(tree.nodes)
      ? tree.nodes
      : Array.isArray(tree.tasks)
        ? tree.tasks
        : Array.isArray(tree.steps)
          ? tree.steps
          : [];
  const queue = [tree, ...entries];
  while (queue.length > 0) {
    const node = queue.shift();
    if (node === null || typeof node !== 'object' || Array.isArray(node)) continue;
    if (node.merge_policy !== undefined && node.merge_policy !== null && !MERGE_POLICIES.has(node.merge_policy))
      return { ok: false, code: 'PLAN_MERGE_POLICY_INVALID', detail: { merge_policy: node.merge_policy } };
    if (node.importance !== undefined && node.importance !== null && planImportance(node.importance) === null)
      return { ok: false, code: 'PLAN_IMPORTANCE_INVALID', detail: { importance: node.importance } };
    if (node.budget_hint !== undefined && node.budget_hint !== null && planBudgetHint(node.budget_hint) === null)
      return { ok: false, code: 'PLAN_BUDGET_HINT_INVALID' };
    for (const key of ['nodes', 'tasks', 'steps', 'children'])
      if (Array.isArray(node[key])) queue.push(...node[key]);
  }
  return null;
}

/**
 * 把 analyze 的 task_tree 归一成“可执行步骤 + 元数据节点”。
 *
 * 兼容两种形状：
 * - 旧 `steps`：每个 step 直接带 command_argv；
 * - 新 `task_tree`：节点可带 tier/importance/merge_policy/budget_hint，叶子用 `steps` 或
 *   直接就是 step 对象。父节点元数据向叶子继承，叶子显式字段优先。
 */
function normalizeTaskTree(input) {
  const tree = input?.task_tree;
  if (tree === null || tree === undefined) return null;
  const rootMeta = {};
  if (!Array.isArray(tree) && typeof tree === 'object') {
    if (typeof tree.tier === 'string' && tree.tier.trim() !== '') rootMeta.tier = tree.tier.trim().slice(0, 40);
    if (planImportance(tree.importance) !== null) rootMeta.importance = planImportance(tree.importance);
    if (typeof tree.merge_policy === 'string' && MERGE_POLICIES.has(tree.merge_policy))
      rootMeta.merge_policy = tree.merge_policy;
    const budget = planBudgetHint(tree.budget_hint);
    if (budget !== null) rootMeta.budget_hint = budget;
  }
  const steps = [];
  const nodes = [];
  let nodeSeq = 0;
  const walk = (node, parentId, inherited) => {
    if (node === null || typeof node !== 'object' || Array.isArray(node)) return;
    const merged = { ...inherited, ...stepMeta(node) };
    const children = Array.isArray(node.steps)
      ? node.steps
      : Array.isArray(node.children)
        ? node.children
        : Array.isArray(node.nodes)
          ? node.nodes
          : Array.isArray(node.tasks)
            ? node.tasks
            : null;
    if (Array.isArray(node.command_argv) && typeof node.step_id === 'string') {
      const leaf = { ...node };
      for (const key of ['tier', 'importance', 'merge_policy', 'budget_hint', 'task_id'])
        if (leaf[key] === undefined && merged[key] !== undefined) leaf[key] = merged[key];
      steps.push(leaf);
      nodeSeq += 1;
      nodes.push({
        node_id:
          typeof node.node_id === 'string' && node.node_id.trim() !== ''
            ? node.node_id.trim().slice(0, 80)
            : node.step_id,
        parent_id: parentId,
        ...(typeof node.title === 'string' && node.title.trim() !== '' ? { title: node.title.trim().slice(0, 200) } : {}),
        ...merged,
        step_ids: [node.step_id],
        child_node_ids: [],
      });
      return;
    }
    if (children === null) return;
    nodeSeq += 1;
    const nodeId =
      typeof node.node_id === 'string' && node.node_id.trim() !== ''
        ? node.node_id.trim().slice(0, 80)
        : typeof node.task_id === 'string' && node.task_id.trim() !== ''
          ? node.task_id.trim().slice(0, 80)
          : `node_${nodeSeq}`;
    const childStepsBefore = steps.length;
    const childNodesBefore = nodes.length;
    for (const child of children) walk(child, nodeId, merged);
    const entry = {
      node_id: nodeId,
      parent_id: parentId,
      ...(typeof node.title === 'string' && node.title.trim() !== '' ? { title: node.title.trim().slice(0, 200) } : {}),
      ...merged,
      step_ids: steps.slice(childStepsBefore).map((step) => step.step_id),
      child_node_ids: nodes.slice(childNodesBefore).filter((child) => child.parent_id === nodeId).map((child) => child.node_id),
    };
    nodes.push(entry);
  };
  if (Array.isArray(tree)) {
    for (const entry of tree) walk(entry, null, rootMeta);
  } else {
    const children = Array.isArray(tree?.nodes)
      ? tree.nodes
      : Array.isArray(tree?.tasks)
        ? tree.tasks
        : Array.isArray(tree?.steps)
          ? tree.steps
          : null;
    if (children === null) return null;
    for (const entry of children) walk(entry, null, rootMeta);
  }
  if (steps.length === 0) return null;
  return { steps, nodes, meta: rootMeta };
}

/**
 * 校验计划：步骤唯一、依赖存在、无环、无数据字段、机器 ID 合法。
 * @returns {{ok: true, plan: object} | {ok: false, code: string, detail: object}}
 */
export function buildPlan(input) {
  if (input === null || typeof input !== 'object') return { ok: false, code: 'PLAN_INVALID', detail: {} };
  const treeMetaError = validateTaskTreeMeta(input.task_tree);
  if (treeMetaError !== null) return treeMetaError;
  const tree = normalizeTaskTree(input);
  const steps = tree?.steps ?? (Array.isArray(input.steps) ? input.steps : null);
  if (steps === null || steps.length === 0 || steps.length > MAX_STEPS) {
    return { ok: false, code: 'PLAN_STEPS_INVALID', detail: { count: steps === null ? null : steps.length } };
  }
  if (input.merge_policy !== undefined && input.merge_policy !== null && !MERGE_POLICIES.has(input.merge_policy)) {
    return { ok: false, code: 'PLAN_MERGE_POLICY_INVALID', detail: { merge_policy: input.merge_policy } };
  }
  if (
    input.importance !== undefined &&
    input.importance !== null &&
    planImportance(input.importance) === null
  ) {
    return { ok: false, code: 'PLAN_IMPORTANCE_INVALID', detail: { importance: input.importance } };
  }
  if (input.budget_hint !== undefined && input.budget_hint !== null && planBudgetHint(input.budget_hint) === null) {
    return { ok: false, code: 'PLAN_BUDGET_HINT_INVALID' };
  }
  const hits = [];
  scanData(input, '', hits);
  if (hits.length > 0) return { ok: false, code: 'DATA_PLANE_FORBIDDEN', detail: { paths: hits.slice(0, 8) } };

  const ids = new Set();
  for (const step of steps) {
    if (typeof step?.step_id !== 'string' || !/^[a-z][a-z0-9_-]{0,31}$/.test(step.step_id)) {
      return { ok: false, code: 'PLAN_STEP_ID_INVALID', detail: { step_id: step?.step_id ?? null } };
    }
    if (ids.has(step.step_id)) return { ok: false, code: 'PLAN_STEP_DUPLICATE', detail: { step_id: step.step_id } };
    ids.add(step.step_id);
    if (typeof step.machine_id !== 'string' || step.machine_id === '') {
      return { ok: false, code: 'PLAN_MACHINE_INVALID', detail: { step_id: step.step_id } };
    }
    if (step.merge_policy !== undefined && step.merge_policy !== null && !MERGE_POLICIES.has(step.merge_policy))
      return { ok: false, code: 'PLAN_MERGE_POLICY_INVALID', detail: { step_id: step.step_id, merge_policy: step.merge_policy } };
    if (step.importance !== undefined && step.importance !== null && planImportance(step.importance) === null)
      return { ok: false, code: 'PLAN_IMPORTANCE_INVALID', detail: { step_id: step.step_id, importance: step.importance } };
    if (step.budget_hint !== undefined && step.budget_hint !== null && planBudgetHint(step.budget_hint) === null)
      return { ok: false, code: 'PLAN_BUDGET_HINT_INVALID', detail: { step_id: step.step_id } };
    if (!Array.isArray(step.command_argv) || step.command_argv.length === 0) {
      return { ok: false, code: 'PLAN_ARGV_INVALID', detail: { step_id: step.step_id } };
    }
  }
  const graph = new Map(steps.map((step) => [step.step_id, Array.isArray(step.depends_on) ? step.depends_on : []]));
  for (const [id, deps] of graph) {
    for (const dep of deps) {
      if (!ids.has(dep)) return { ok: false, code: 'PLAN_DEP_UNKNOWN', detail: { step_id: id, dep } };
    }
  }
  const visiting = new Set();
  const done = new Set();
  const visit = (id) => {
    if (done.has(id)) return true;
    if (visiting.has(id)) return false;
    visiting.add(id);
    for (const dep of graph.get(id) ?? []) if (!visit(dep)) return false;
    visiting.delete(id);
    done.add(id);
    return true;
  };
  for (const id of ids) if (!visit(id)) return { ok: false, code: 'PLAN_CYCLE', detail: { step_id: id } };

  const treeMetaByStep = new Map();
  for (const node of tree?.nodes ?? []) {
    const meta = stepMeta(node);
    for (const stepId of node.step_ids ?? []) if (!treeMetaByStep.has(stepId)) treeMetaByStep.set(stepId, meta);
  }
  const effectiveTier =
    typeof input.tier === 'string' && input.tier !== ''
      ? input.tier.slice(0, 40)
      : tree?.meta?.tier ?? tree?.nodes?.[0]?.tier ?? null;
  const effectiveImportance =
    input.importance !== undefined && input.importance !== null
      ? planImportance(input.importance)
      : tree?.meta?.importance ?? tree?.nodes?.[0]?.importance ?? null;
  const effectiveMergePolicy =
    typeof input.merge_policy === 'string' && input.merge_policy !== ''
      ? input.merge_policy.slice(0, 80)
      : tree?.meta?.merge_policy ?? tree?.nodes?.[0]?.merge_policy ?? null;
  const effectiveBudget =
    input.budget_hint !== undefined && input.budget_hint !== null
      ? planBudgetHint(input.budget_hint)
      : tree?.meta?.budget_hint ?? tree?.nodes?.[0]?.budget_hint ?? null;

  const canonical = {
    v: 1,
    title: typeof input.title === 'string' ? input.title.slice(0, 200) : '',
    base_commit: typeof input.base_commit === 'string' ? input.base_commit : null,
    // Optional plan-level contract fields. They are metadata only (never command output), and
    // omitted when the caller did not supply them so plans that use none of them keep one
    // stable shape. `side_effect` below is always included: 3.8.2 plans are a new hash domain,
    // and every plan created here must carry its dispatch classification under the hash.
    ...(Array.isArray(input.acceptance_criteria)
      ? {
          acceptance_criteria: input.acceptance_criteria
            .filter((entry) => typeof entry === 'string' && entry.trim() !== '')
            .map((entry) => entry.slice(0, 400))
            .slice(0, 16),
        }
      : {}),
    ...(effectiveTier === null ? {} : { tier: effectiveTier }),
    ...(effectiveImportance === null ? {} : { importance: effectiveImportance }),
    ...(effectiveMergePolicy === null ? {} : { merge_policy: effectiveMergePolicy }),
    ...(effectiveBudget === null ? {} : { budget_hint: effectiveBudget }),
    ...(tree === null ? {} : { task_tree: tree.nodes }),
    steps: steps.map((step) => {
      const writeScope = Array.isArray(step.write_scope) ? step.write_scope.slice(0, 8) : [];
      const classified = classifyCommandSideEffect(step.command_argv);
      const metadata = {
        ...(effectiveTier === null ? {} : { tier: effectiveTier }),
        ...(effectiveImportance === null ? {} : { importance: effectiveImportance }),
        ...(effectiveMergePolicy === null ? {} : { merge_policy: effectiveMergePolicy }),
        ...(effectiveBudget === null ? {} : { budget_hint: effectiveBudget }),
        ...(treeMetaByStep.get(step.step_id) ?? {}),
        ...stepMeta(step),
      };
      return {
        step_id: step.step_id,
        machine_id: step.machine_id,
        command_argv: step.command_argv.slice(0, 32),
        cwd_rel: normalizeCwdRel(step.cwd_rel),
        command_hash: computeCommandHash(step.command_argv, SHELL_ID_DIRECT, normalizeCwdRel(step.cwd_rel)),
        write_scope: writeScope,
        // A non-empty write scope always outranks the executable classifier: the plan itself
        // declared this step writes, so it must never be auto-redispatched after an abandonment.
        side_effect: writeScope.length > 0 ? 'mutating' : classified.side_effect,
        side_effect_reason: writeScope.length > 0 ? 'write_scope declared' : classified.reason,
        depends_on: Array.isArray(step.depends_on) ? step.depends_on.slice(0, 8) : [],
        timeout_ms: Number.isInteger(step.timeout_ms) ? step.timeout_ms : null,
        ...(Object.keys(metadata).length === 0 ? {} : metadata),
      };
    }),
  };
  return { ok: true, plan: { ...canonical, plan_sha256: sha256(JSON.stringify(canonical)) } };
}

/** 计划 → 控制面信封（每个步骤一条 joint.dispatch，只含元数据）。 */
export function buildControlEnvelopes(plan) {
  return plan.steps.map((step) => ({
    v: 1,
    type: 'joint.dispatch',
    body: {
      plan_sha256: plan.plan_sha256,
      step_id: step.step_id,
      machine_id: step.machine_id,
      base_commit: plan.base_commit,
      command_argv: step.command_argv,
      command_hash: step.command_hash,
      cwd_rel: step.cwd_rel ?? '.',
      write_scope: step.write_scope,
      side_effect: step.side_effect ?? 'unknown',
      depends_on: step.depends_on,
      ...(step.timeout_ms === null ? {} : { timeout_ms: step.timeout_ms }),
    },
  }));
}

/**
 * 分发：逐条过红线 → 审计 → sendFn。失败即停，返回已完成与失败原因。
 * @param {{plan: object, sendFn: Function, dryRun?: boolean, audit?: object}} input
 */
export async function dispatchPlan({ plan, sendFn, dryRun = false, audit = null, auditFile = null }) {
  if (plan === null || typeof plan !== 'object' || typeof plan.plan_sha256 !== 'string') {
    return { ok: false, code: 'PLAN_NOT_BUILT', sent: [], audits: [] };
  }
  const auditLog = audit ?? createAudit();
  const envelopes = buildControlEnvelopes(plan);
  const sent = [];
  const audits = [];
  for (const envelope of envelopes) {
    const check = inspectControlMessage(envelope);
    const bytes = Buffer.byteLength(JSON.stringify(envelope), 'utf8');
    if (check.ok !== true) {
      const record = { event: 'joint.dispatch.refused', plan_sha256: plan.plan_sha256, step_id: envelope.body.step_id, machine_id: envelope.body.machine_id, outcome: 'denied', reason_code: check.code, control_bytes: bytes, control_sha256: sha256(JSON.stringify(envelope)) };
      auditLog.append(record);
      audits.push(record);
      return { ok: false, code: check.code, detail: check.detail, sent, audits };
    }
    if (dryRun) { sent.push({ step_id: envelope.body.step_id, bytes, dispatched: false }); continue; }
    if (typeof auditFile === 'string') {
      let written;
      try { written = appendAudit(auditFile, { event: 'joint.dispatch.sending', plan_sha256: plan.plan_sha256, step_id: envelope.body.step_id, machine_id: envelope.body.machine_id, control_bytes: bytes, control_sha256: sha256(JSON.stringify(envelope)) }); } catch (error) { written = { ok: false, detail: String(error) }; }
      if (written.ok !== true) return { ok: false, code: 'AUDIT_UNAVAILABLE', detail: written, sent, audits };
    }
    let response;
    try {
      response = await sendFn(envelope, { stepId: envelope.body.step_id, machineId: envelope.body.machine_id, bytes });
    } catch (error) {
      const record = { event: 'joint.dispatch.failed', plan_sha256: plan.plan_sha256, step_id: envelope.body.step_id, machine_id: envelope.body.machine_id, outcome: 'error', reason_code: 'SEND_FAILED', control_bytes: bytes, control_sha256: sha256(JSON.stringify(envelope)) };
      auditLog.append(record);
      audits.push(record);
      return { ok: false, code: 'SEND_FAILED', detail: { step_id: envelope.body.step_id, error: String(error).slice(0, 120) }, sent, audits };
    }
    const record = { event: 'joint.dispatch.sent', plan_sha256: plan.plan_sha256, step_id: envelope.body.step_id, machine_id: envelope.body.machine_id, outcome: response?.ok === true ? 'ok' : 'rejected', reason_code: response?.code ?? null, control_bytes: bytes, control_sha256: sha256(JSON.stringify(envelope)) };
    auditLog.append(record);
    audits.push(record);
    sent.push({ step_id: envelope.body.step_id, bytes, dispatched: true });
    if (response?.ok !== true) return { ok: false, code: response?.code ?? 'DISPATCH_REJECTED', detail: { step_id: envelope.body.step_id }, sent, audits };
  }
  return { ok: true, sent, audits, auditHead: auditLog.head(), dryRun };
}
