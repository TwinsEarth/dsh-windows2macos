/**
 * 项目策略 handler（D1/D7）。权威存储 `projects/<id>/policy.json`；
 * `/v1/meta` 与 `/status` 不回显策略取值。仅 operator / owner 可修改。
 */

import { isValidMachineId } from '../http-util.mjs';
import { getPolicy } from './queue.mjs';

export function getPolicyHandler(ctx) {
  return { status: 200, body: { ok: true, policy: getPolicy(ctx, ctx.projectId) } };
}

export function updatePolicy(ctx, body) {
  if (ctx.principal.role !== 'operator' && ctx.principal.role !== 'owner') {
    return { status: 403, body: { ok: false, error: { code: 'POLICY_PERMISSION_DENIED' } } };
  }

  const next = { ...getPolicy(ctx, ctx.projectId) };
  const input = body ?? {};

  if (input.merge_executor !== undefined) {
    if (!['submitter', 'fixed'].includes(input.merge_executor)) {
      return { status: 400, body: { ok: false, error: { code: 'INVALID_POLICY', field: 'merge_executor' } } };
    }
    next.merge_executor = input.merge_executor;
  }
  if (input.fixed_executor !== undefined) {
    if (input.fixed_executor !== null && !isValidMachineId(input.fixed_executor)) {
      return { status: 400, body: { ok: false, error: { code: 'INVALID_FIXED_EXECUTOR' } } };
    }
    next.fixed_executor = input.fixed_executor;
  }
  for (const field of ['max_wait_hours', 'escalated_retention_hours']) {
    if (input[field] !== undefined) {
      if (!Number.isInteger(input[field]) || input[field] < 1) {
        return { status: 400, body: { ok: false, error: { code: 'INVALID_POLICY', field } } };
      }
      next[field] = input[field];
    }
  }

  ctx.state.policies.set(ctx.projectId, next);
  ctx.store.writeSnapshot(`projects/${ctx.projectId}/policy.json`, next);
  ctx.audit.append({
    event: 'policy.updated',
    actor: { kind: ctx.principal.actorKind ?? 'member', id: ctx.principal.machineId },
    machineId: ctx.principal.machineId,
    result: 'ok',
  });
  return { status: 200, body: { ok: true, policy: next } };
}
