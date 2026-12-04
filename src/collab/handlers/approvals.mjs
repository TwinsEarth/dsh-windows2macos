/**
 * 计划与审批单次消费 handler（C6，E10 在中心侧重做）。
 *
 * 唯一性双层：
 * 1. 内存 Set O(1) 查重，命中即拒，不碰盘；
 * 2. 持久层追加 `approvals-consumed.jsonl`，每行 fsync；追加后回写内存集合。
 * 单进程事件循环内临界区全程同步、不 await，两个并发请求不可能交错进入。
 * `approvals-consumed.jsonl` 是"一份审批只派发一次"的唯一持久化来源，永久保留不裁剪。
 */

import { isSha256Hex } from '../http-util.mjs';

export function registerPlan(ctx, body) {
  const { plan_sha256: planSha256, approver, approval_sha256: approvalSha256, stage, fleet_id: fleetId } = body ?? {};

  if (!isSha256Hex(planSha256)) {
    return { status: 400, body: { ok: false, error: { code: 'PLAN_SHA_INVALID' } } };
  }
  if (!isSha256Hex(approvalSha256)) {
    return { status: 400, body: { ok: false, error: { code: 'APPROVAL_SHA_INVALID' } } };
  }
  if (!approver || typeof approver.kind !== 'string' || typeof approver.id !== 'string') {
    return { status: 400, body: { ok: false, error: { code: 'INVALID_APPROVER' } } };
  }
  if (!['plan', 'final'].includes(stage)) {
    return { status: 400, body: { ok: false, error: { code: 'INVALID_STAGE' } } };
  }

  const plan = {
    plan_sha256: planSha256,
    approver: { ...approver },
    approval_sha256: approvalSha256,
    stage,
    fleet_id: fleetId ?? null,
    consumed_at: null,
    consumed_by: null,
  };
  ctx.state.plans.set(planSha256, plan);
  ctx.store.appendLine('plans.jsonl', { op: 'plan', plan });
  return { status: 201, body: { ok: true, plan } };
}

export function consumeApproval(ctx, body) {
  const approvalSha256 = body?.approval_sha256;
  const consumedBy = body?.consumed_by;

  if (!isSha256Hex(approvalSha256)) {
    return { status: 400, body: { ok: false, error: { code: 'APPROVAL_SHA_INVALID' } } };
  }

  // 临界区：内存查重 → 写盘 fsync → 回写集合，全程同步。
  if (ctx.state.consumed.has(approvalSha256)) {
    return { status: 409, body: { ok: false, error: { code: 'APPROVAL_ALREADY_USED' } } };
  }

  const plan = [...ctx.state.plans.values()].find((entry) => entry.approval_sha256 === approvalSha256);
  if (plan === undefined) {
    return { status: 404, body: { ok: false, error: { code: 'PLAN_NOT_FOUND' } } };
  }

  const consumedAt = new Date(ctx.now()).toISOString();
  const record = {
    approval_sha256: approvalSha256,
    plan_sha256: plan.plan_sha256,
    consumed_at: consumedAt,
    consumed_by: consumedBy ?? ctx.principal.machineId,
  };
  // 每行强制 fsync（store.appendLine 内部 fsyncSync）。
  ctx.store.appendLine('approvals-consumed.jsonl', record);
  ctx.state.consumed.add(approvalSha256);

  plan.consumed_at = consumedAt;
  plan.consumed_by = record.consumed_by;
  ctx.store.appendLine('plans.jsonl', { op: 'plan', plan });

  ctx.audit.append({
    event: 'approval.consumed',
    actor: { kind: ctx.principal.actorKind ?? 'member', id: ctx.principal.machineId },
    machineId: ctx.principal.machineId,
    approvalSha256,
    planSha256: plan.plan_sha256,
    result: 'ok',
  });
  return { status: 200, body: { ok: true, consumed_at: consumedAt } };
}

export function approvalStatus(ctx) {
  const plan = ctx.state.plans.get(ctx.planSha);
  if (plan === undefined) {
    return { status: 404, body: { ok: false, error: { code: 'PLAN_NOT_FOUND' } } };
  }
  return { status: 200, body: { ok: true, plan } };
}
