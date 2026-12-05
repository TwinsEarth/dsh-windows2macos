/**
 * 评审域 handler（C4，复用 E4 `createProjectReviews` 纯域模块）。
 *
 * 评审 comment ≤512 B、finding text ≤256 B，超出拒绝；裁决记录追加到
 * `projects/<id>/reviews.jsonl`（append-only，恢复时按 review_id 取最后态 restore）。
 */

import { utf8Len, isSha256Hex } from '../http-util.mjs';

function holderOf(principal) {
  return { kind: principal.actorKind ?? 'member', id: principal.machineId };
}

export function listReviews(ctx, _body, query) {
  const status = query?.get?.('status') ?? null;
  const reviews = ctx.domains.reviews.list({ projectId: ctx.projectId, status });
  return { status: 200, body: { ok: true, reviews } };
}

export function getReview(ctx) {
  const review = ctx.domains.reviews.get({ reviewId: ctx.reviewId });
  if (review === null || review === undefined) {
    return { status: 404, body: { ok: false, error: { code: 'REVIEW_NOT_FOUND' } } };
  }
  return { status: 200, body: { ok: true, review } };
}

export function reviewGate(ctx, _body, query) {
  const sha256 = query?.get?.('sha256') ?? '';
  if (!isSha256Hex(sha256)) {
    return { status: 400, body: { ok: false, error: { code: 'INVALID_TARGET' } } };
  }
  const result = ctx.domains.reviews.approvedFor({ projectId: ctx.projectId, sha256 });
  if (result.ok) {
    return { status: 200, body: { ok: true, approved: true, review_id: result.review_id } };
  }
  return { status: 200, body: { ok: true, approved: false, error: { code: result.code ?? 'REVIEW_REQUIRED' } } };
}

export function createReview(ctx, body) {
  const target = body?.target;
  const reviewers = body?.reviewers;
  const requiredApprovals = body?.required_approvals ?? 1;
  const dueAt = body?.due_at ?? null;

  if (!target || !isSha256Hex(target.sha256)) {
    return { status: 400, body: { ok: false, error: { code: 'INVALID_TARGET' } } };
  }
  if (!['patch', 'artifact'].includes(target.kind)) {
    return { status: 400, body: { ok: false, error: { code: 'INVALID_TARGET' } } };
  }
  if (!Array.isArray(reviewers) || reviewers.length === 0) {
    return { status: 400, body: { ok: false, error: { code: 'INVALID_REVIEWERS' } } };
  }
  if (!Number.isInteger(requiredApprovals) || requiredApprovals < 1) {
    return { status: 400, body: { ok: false, error: { code: 'INVALID_APPROVALS' } } };
  }

  const roleOf = (reviewer) => {
    const role = ctx.state.members.getRole(reviewer.id);
    return role ?? 'observer';
  };

  let result;
  try {
    result = ctx.domains.reviews.create({
      projectId: ctx.projectId,
      target,
      requestedBy: holderOf(ctx.principal),
      reviewers,
      requiredApprovals,
      dueAt,
      roleOf,
      allowSelfReview: false,
    });
  } catch (err) {
    return { status: 400, body: { ok: false, error: { code: err?.code ?? 'INVALID_REQUEST' } } };
  }

  if (result.ok !== true) {
    const status = result.code === 'REVIEW_SELF_NOT_ALLOWED' || result.code === 'REVIEW_PERMISSION' ? 403 : 409;
    return { status, body: { ok: false, error: { code: result.code } } };
  }

  ctx.store.appendLine(`projects/${ctx.projectId}/reviews.jsonl`, { op: 'review', review: result.review });
  ctx.audit.append({
    event: 'review.requested',
    actor: { kind: holderOf(ctx.principal).kind, id: ctx.principal.machineId },
    machineId: ctx.principal.machineId,
    result: 'ok',
  });
  return { status: 201, body: { ok: true, review: result.review } };
}

export function decideReview(ctx, body) {
  const { decision, comment, findings } = body ?? {};

  if (comment !== undefined && comment !== null && utf8Len(comment) > 512) {
    return { status: 422, body: { ok: false, error: { code: 'REVIEW_COMMENT_TOO_LONG' } } };
  }
  if (Array.isArray(findings)) {
    for (const finding of findings) {
      if (finding?.text !== undefined && finding.text !== null && utf8Len(finding.text) > 256) {
        return { status: 422, body: { ok: false, error: { code: 'FINDING_TEXT_TOO_LONG' } } };
      }
    }
  }

  let result;
  try {
    result = ctx.domains.reviews.decide({
      reviewId: ctx.reviewId,
      reviewer: holderOf(ctx.principal),
      decision,
      comment: comment ?? null,
      findings: findings ?? [],
    });
  } catch (err) {
    return { status: 400, body: { ok: false, error: { code: err?.code ?? 'INVALID_DECISION' } } };
  }

  if (result.ok !== true) {
    if (result.code === 'REVIEW_NOT_FOUND') return { status: 404, body: { ok: false, error: { code: result.code } } };
    const status = result.code === 'REVIEW_PERMISSION' ? 403 : 409;
    return { status, body: { ok: false, error: { code: result.code } } };
  }

  ctx.store.appendLine(`projects/${ctx.projectId}/reviews.jsonl`, { op: 'review', review: result.review });
  ctx.audit.append({
    event: 'review.decided',
    actor: { kind: holderOf(ctx.principal).kind, id: ctx.principal.machineId },
    machineId: ctx.principal.machineId,
    result: 'ok',
  });
  return { status: 200, body: { ok: true, review: result.review, decision: result.decision } };
}
