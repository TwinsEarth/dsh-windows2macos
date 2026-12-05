/**
 * 航线成员注册（舰队自助入网）。
 *
 * 背景：成员公钥原先只能靠 `--operator-pubkey` 单锚引导 + 停服改 `members.json` 种入，
 * 任意机器无法自助加入协作面。本 handler 提供 operator 鉴权的幂等注册口：
 * - 只收公钥（SPKI PEM），不收私钥、不落任何凭据；
 * - 必须 Ed25519（与签名链路一致），指纹 = sha256(SPKI DER) 的 base64；
 * - 同一 machine_id 同钥重复注册幂等返回；换钥 → 409 MEMBER_KEY_CONFLICT（需先吊销）；
 * - 注册即刻写 `members.json` 快照，不依赖重启，也不会被优雅停止覆盖。
 */

import crypto from 'node:crypto';

import { isValidMachineId, utf8Len } from '../http-util.mjs';

export const MEMBER_ROLES = Object.freeze(['observer', 'worker', 'maintainer', 'owner']);

function fingerprintOf(publicKeyPem) {
  const key = crypto.createPublicKey({ key: publicKeyPem, format: 'pem', type: 'spki' });
  const der = key.export({ type: 'spki', format: 'der' });
  return { fingerprint: crypto.createHash('sha256').update(der).digest('base64'), keyType: key.asymmetricKeyType };
}

function isOperator(principal) {
  return principal?.actorKind === 'operator' || principal?.role === 'operator';
}

/** 只回可公开的登记信息，不回公钥正文。 */
function publicView(record) {
  return {
    machine_id: record.machine_id,
    role: record.role,
    public_key_fingerprint: record.public_key_fingerprint ?? null,
    added_at: Number.isFinite(record.added_at_ms) ? new Date(record.added_at_ms).toISOString() : null,
  };
}

export function registerMember(ctx, body) {
  if (!isOperator(ctx.principal)) {
    return { status: 403, body: { ok: false, error: { code: 'OPERATOR_REQUIRED' } } };
  }

  const machineId = typeof body?.machine_id === 'string' ? body.machine_id.trim() : '';
  const publicKeyPem = body?.public_key;
  const role = body?.role ?? 'worker';

  if (!isValidMachineId(machineId)) {
    return { status: 400, body: { ok: false, error: { code: 'INVALID_MACHINE_ID' } } };
  }
  if (typeof publicKeyPem !== 'string' || !publicKeyPem.includes('BEGIN PUBLIC KEY') || utf8Len(publicKeyPem) > 4096) {
    return { status: 400, body: { ok: false, error: { code: 'INVALID_PUBLIC_KEY' } } };
  }
  if (!MEMBER_ROLES.includes(role)) {
    return { status: 400, body: { ok: false, error: { code: 'BAD_ROLE' } } };
  }

  let fingerprint;
  let keyType;
  try {
    ({ fingerprint, keyType } = fingerprintOf(publicKeyPem));
  } catch {
    return { status: 400, body: { ok: false, error: { code: 'INVALID_PUBLIC_KEY' } } };
  }
  if (keyType !== 'ed25519') {
    return { status: 422, body: { ok: false, error: { code: 'UNSUPPORTED_KEY_TYPE', key_type: keyType ?? null } } };
  }

  const existing = ctx.state.members.list().find((row) => row.machine_id === machineId) ?? null;
  if (existing !== null) {
    let currentFingerprint = existing.public_key_fingerprint ?? null;
    if (currentFingerprint === null && typeof existing.public_key === 'string') {
      try {
        currentFingerprint = fingerprintOf(existing.public_key).fingerprint;
      } catch {
        currentFingerprint = null;
      }
    }
    if (currentFingerprint !== fingerprint) {
      return { status: 409, body: { ok: false, error: { code: 'MEMBER_KEY_CONFLICT', machine_id: machineId } } };
    }
    if (existing.role === role) {
      return { status: 200, body: { ok: true, created: false, changed: false, member: publicView(existing) } };
    }
    const updated = { ...existing, role };
    ctx.state.members.register(updated);
    ctx.store.writeSnapshot('members.json', ctx.state.members.list());
    ctx.audit.append({
      event: 'member.role_changed',
      actor: { kind: ctx.principal.actorKind ?? 'operator', id: ctx.principal.machineId },
      machineId: ctx.principal.machineId,
      result: 'ok',
      target: machineId,
    });
    return { status: 200, body: { ok: true, created: false, changed: true, member: publicView(updated) } };
  }

  const record = {
    machine_id: machineId,
    public_key: publicKeyPem,
    public_key_fingerprint: fingerprint,
    role,
    added_at_ms: ctx.now(),
  };
  ctx.state.members.register(record);
  ctx.store.writeSnapshot('members.json', ctx.state.members.list());
  ctx.audit.append({
    event: 'member.registered',
    actor: { kind: ctx.principal.actorKind ?? 'operator', id: ctx.principal.machineId },
    machineId: ctx.principal.machineId,
    result: 'ok',
    target: machineId,
  });
  return { status: 200, body: { ok: true, created: true, changed: true, member: publicView(record) } };
}

/** 只读列出已登记机器（不含公钥正文）。 */
export function listMembers(ctx) {
  return {
    status: 200,
    body: { ok: true, members: ctx.state.members.list().map((row) => publicView(row)) },
  };
}
