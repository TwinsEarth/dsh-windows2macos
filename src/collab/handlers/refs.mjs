/**
 * 引用域 handler（C3，复用 E3 `createProjectRefs` 的 ref 台账语义）。
 *
 * 注意：本文件只接 ref head 推进；合并队列状态机见 `queue.mjs`，不接 relay
 * `merge-queue.mjs` 的 git 执行面。
 */

import { utf8Len, isCommitHex } from '../http-util.mjs';

export function listRefs(ctx) {
  const refs = ctx.domains.refs.listRefs({ projectId: ctx.projectId });
  return { status: 200, body: { ok: true, refs } };
}

export function advanceRef(ctx, body) {
  const { branch, from, to, reason } = body ?? {};

  if (typeof branch !== 'string' || branch === '' || utf8Len(branch) > 128) {
    return { status: 400, body: { ok: false, error: { code: 'INVALID_BRANCH' } } };
  }
  if (!isCommitHex(to)) {
    return { status: 400, body: { ok: false, error: { code: 'INVALID_HEAD' } } };
  }
  if (reason !== undefined && reason !== null && utf8Len(reason) > 256) {
    return { status: 422, body: { ok: false, error: { code: 'REASON_TOO_LONG' } } };
  }

  let result;
  try {
    result = ctx.domains.refs.advance({
      projectId: ctx.projectId,
      branch,
      from: from ?? null,
      to,
      actor: ctx.principal.machineId,
      reason: reason ?? null,
    });
  } catch (err) {
    return { status: 400, body: { ok: false, error: { code: err?.code ?? 'INVALID_REQUEST' } } };
  }

  if (result.ok !== true) {
    const status = result.code === 'REF_NO_CHANGE' ? 400 : 409;
    return { status, body: { ok: false, error: { code: result.code } } };
  }

  ctx.store.writeSnapshot(`projects/${ctx.projectId}/refs.json`, ctx.domains.refs.snapshot().refs);
  ctx.audit.append({
    event: 'ref.advanced',
    actor: { kind: ctx.principal.actorKind ?? 'member', id: ctx.principal.machineId },
    machineId: ctx.principal.machineId,
    result: 'ok',
  });
  return { status: 200, body: { ok: true, head: result.head, from: result.from } };
}
