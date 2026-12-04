/**
 * 锁域 handler（C1，复用 E2 `createProjectLocks` 纯域模块）。
 *
 * 域状态由 app.mjs 构造后以实例注入；本文件不构造域单例、不 import relay 路由。
 * 落盘：每次变更后把锁快照写入 `projects/<id>/locks.json`（原子快照）。
 */

import { utf8Len, isValidMachineId } from '../http-util.mjs';

const ROLE_RANK = { observer: 0, worker: 1, maintainer: 2, owner: 3, operator: 4 };

function holderOf(principal) {
  return { kind: principal.actorKind ?? 'member', id: principal.machineId };
}

function mapDomainError(err) {
  // LockError 携带 W4 错误码；校验类失败按 400，冲突类由域方法返回 ok:false。
  const code = err?.code ?? 'LOCK_ERROR';
  return { status: 400, body: { ok: false, error: { code } } };
}

export function listLocks(ctx, _body, _query) {
  const locks = ctx.domains.locks.list({ projectId: ctx.projectId });
  return { status: 200, body: { ok: true, locks } };
}

export function acquireLock(ctx, body) {
  const { kind, target, reason, lease_ms: leaseMs } = body ?? {};

  if (kind !== 'branch' && kind !== 'file') {
    return { status: 400, body: { ok: false, error: { code: 'INVALID_LOCK_KIND' } } };
  }
  if (!target || typeof target !== 'object') {
    return { status: 400, body: { ok: false, error: { code: 'INVALID_TARGET' } } };
  }
  if (kind === 'branch' && (typeof target.branch !== 'string' || target.branch === '')) {
    return { status: 400, body: { ok: false, error: { code: 'INVALID_TARGET' } } };
  }
  if (kind === 'file' && (typeof target.path !== 'string' || target.path === '')) {
    return { status: 400, body: { ok: false, error: { code: 'INVALID_TARGET' } } };
  }
  if (reason !== undefined && reason !== null && utf8Len(reason) > 256) {
    return { status: 422, body: { ok: false, error: { code: 'LOCK_REASON_TOO_LONG' } } };
  }
  if (leaseMs !== undefined && (!Number.isFinite(leaseMs) || leaseMs <= 0)) {
    return { status: 400, body: { ok: false, error: { code: 'INVALID_LEASE' } } };
  }

  let result;
  try {
    result = ctx.domains.locks.acquire({
      projectId: ctx.projectId,
      kind,
      target,
      holder: holderOf(ctx.principal),
      reason: reason ?? null,
      leaseMs: leaseMs ?? undefined,
    });
  } catch (err) {
    return mapDomainError(err);
  }

  if (result.ok !== true) {
    return {
      status: 409,
      body: { ok: false, error: { code: result.code, holder: result.holder, lock_id: result.lock_id, expires_at: result.expires_at } },
    };
  }

  ctx.store.writeSnapshot(`projects/${ctx.projectId}/locks.json`, ctx.domains.locks.snapshot());
  ctx.audit.append({
    event: 'lock.acquired',
    actor: { kind: holderOf(ctx.principal).kind, id: ctx.principal.machineId },
    machineId: ctx.principal.machineId,
    result: 'ok',
  });
  return { status: 200, body: { ok: true, lock: result.lock } };
}

export function renewLock(ctx, body) {
  const leaseMs = body?.lease_ms;
  if (leaseMs !== undefined && (!Number.isFinite(leaseMs) || leaseMs <= 0)) {
    return { status: 400, body: { ok: false, error: { code: 'INVALID_LEASE' } } };
  }
  let result;
  try {
    result = ctx.domains.locks.renew({
      projectId: ctx.projectId,
      lockId: ctx.lockId,
      holder: holderOf(ctx.principal),
      leaseMs: leaseMs ?? undefined,
    });
  } catch (err) {
    return mapDomainError(err);
  }
  if (result.ok !== true) {
    const status = result.code === 'LOCK_NOT_FOUND' ? 404 : 409;
    return { status, body: { ok: false, error: { code: result.code } } };
  }
  ctx.store.writeSnapshot(`projects/${ctx.projectId}/locks.json`, ctx.domains.locks.snapshot());
  ctx.audit.append({
    event: 'lock.renewed',
    actor: { kind: holderOf(ctx.principal).kind, id: ctx.principal.machineId },
    machineId: ctx.principal.machineId,
    result: 'ok',
  });
  return { status: 200, body: { ok: true, lock: result.lock } };
}

export function releaseLock(ctx, _body, query) {
  const force = query?.get?.('force') === '1';
  const reason = query?.get?.('reason') ?? null;

  let result;
  if (force) {
    // owner / operator 强制释放
    if (ROLE_RANK[ctx.principal.role] < ROLE_RANK.owner) {
      return { status: 403, body: { ok: false, error: { code: 'LOCK_FORCE_DENIED' } } };
    }
    try {
      result = ctx.domains.locks.forceRelease({
        projectId: ctx.projectId,
        lockId: ctx.lockId,
        actor: holderOf(ctx.principal),
        actorRole: ctx.principal.role,
        reason,
      });
    } catch (err) {
      return mapDomainError(err);
    }
  } else {
    try {
      result = ctx.domains.locks.release({
        projectId: ctx.projectId,
        lockId: ctx.lockId,
        holder: holderOf(ctx.principal),
      });
    } catch (err) {
      return mapDomainError(err);
    }
  }

  if (result.ok !== true) {
    const status = result.code === 'LOCK_NOT_FOUND' ? 404 : 409;
    return { status, body: { ok: false, error: { code: result.code } } };
  }
  ctx.store.writeSnapshot(`projects/${ctx.projectId}/locks.json`, ctx.domains.locks.snapshot());
  ctx.audit.append({
    event: force ? 'lock.force_released' : 'lock.released',
    actor: { kind: holderOf(ctx.principal).kind, id: ctx.principal.machineId },
    machineId: ctx.principal.machineId,
    result: 'ok',
  });
  return { status: 200, body: { ok: true } };
}

export { isValidMachineId };
