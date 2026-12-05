/**
 * 房间域 handler（C2，复用 E5 `createProjectRoom` 纯域模块）。
 *
 * 事件自然键 `(project_id, machine_id, client_seq)` 重复 → 409 DUPLICATE_ROOM_EVENT；
 * 事件 summary ≤256 B，超出拒绝（不截断）。事件行追加到 `projects/<id>/room.jsonl`。
 */

import { utf8Len } from '../http-util.mjs';

function holderOf(principal) {
  return { kind: principal.actorKind ?? 'member', id: principal.machineId };
}

export function listProjects(ctx) {
  const listed = ctx.domains.room.listProjects({ member: holderOf(ctx.principal) });
  const projects = listed.projects.map((project) => {
    const membership = ctx.domains.room.memberOf({ projectId: project.project_id, member: holderOf(ctx.principal) });
    return {
      project_id: project.project_id,
      name: project.name,
      role: membership?.role ?? null,
      joined_at: membership?.joined_at ?? null,
    };
  });
  return { status: 200, body: { ok: true, projects } };
}

export function createProject(ctx, body) {
  const name = body?.name;
  if (typeof name !== 'string' || name.trim() === '') {
    return { status: 400, body: { ok: false, error: { code: 'INVALID_PROJECT_NAME' } } };
  }
  if (utf8Len(name) > 128) {
    return { status: 422, body: { ok: false, error: { code: 'PROJECT_NAME_TOO_LONG' } } };
  }
  const origin = body?.origin ?? null;

  let result;
  try {
    result = ctx.domains.room.createProject({
      name: name.trim(),
      origin,
      createdBy: holderOf(ctx.principal),
    });
  } catch (err) {
    return { status: 400, body: { ok: false, error: { code: err?.code ?? 'BAD_REQUEST' } } };
  }
  ctx.audit.append({
    event: 'project.created',
    actor: { kind: holderOf(ctx.principal).kind, id: ctx.principal.machineId },
    machineId: ctx.principal.machineId,
    result: 'ok',
  });
  return { status: 200, body: { ok: true, project: result.project } };
}

export function appendEvent(ctx, body) {
  const { client_seq: clientSeq, type, payload } = body ?? {};

  if (!Number.isInteger(clientSeq) || clientSeq < 0) {
    return { status: 400, body: { ok: false, error: { code: 'INVALID_CLIENT_SEQ' } } };
  }
  if (typeof type !== 'string' || type === '' || utf8Len(type) > 64) {
    return { status: 400, body: { ok: false, error: { code: 'INVALID_EVENT_TYPE' } } };
  }
  const summary = payload?.summary;
  if (summary !== undefined && summary !== null && utf8Len(summary) > 256) {
    return { status: 422, body: { ok: false, error: { code: 'EVENT_SUMMARY_TOO_LONG' } } };
  }

  const key = `${ctx.projectId}\n${ctx.principal.machineId}\n${clientSeq}`;
  if (ctx.state.roomEventKeys.has(key)) {
    return { status: 409, body: { ok: false, error: { code: 'DUPLICATE_ROOM_EVENT' } } };
  }

  // 写面必须和读面用同一把尺子：只有项目成员能往该房间写事件。
  // 之前这里没有成员校验，任何已登记机器都能往任意 project room 里灌事件。
  let membership;
  try {
    membership = ctx.domains.room.memberOf({ projectId: ctx.projectId, member: holderOf(ctx.principal) });
  } catch (err) {
    return { status: 404, body: { ok: false, error: { code: err?.code ?? 'PROJECT_NOT_FOUND' } } };
  }
  if (membership === null) {
    return { status: 403, body: { ok: false, error: { code: 'NOT_A_MEMBER' } } };
  }

  let result;
  try {
    result = ctx.domains.room.appendEvent({
      projectId: ctx.projectId,
      type,
      actor: holderOf(ctx.principal),
      payload: payload ?? {},
    });
  } catch (err) {
    return { status: 404, body: { ok: false, error: { code: err?.code ?? 'PROJECT_NOT_FOUND' } } };
  }

  ctx.state.roomEventKeys.add(key);
  ctx.store.appendLine(`projects/${ctx.projectId}/room.jsonl`, { op: 'event', event: result.event });
  ctx.audit.append({
    event: 'room.event',
    actor: { kind: holderOf(ctx.principal).kind, id: ctx.principal.machineId },
    machineId: ctx.principal.machineId,
    result: 'ok',
  });
  return { status: 200, body: { ok: true, event: result.event } };
}

/**
 * 读回房间事件（缺口的补口）。
 *
 * 事件日志此前只写不读：客户端能 append，却没有任何 HTTP 面把同一 project 的历史事件读回来，
 * 跨机协作只能到服务器上看 `room.jsonl`。这里按 `since`（严格大于该 seq）增量分页返回，
 * 仅项目成员可读，非成员 403 NOT_A_MEMBER（不返回 404，避免把「存在但无权」伪装成「不存在」）。
 */
export function listEvents(ctx, _body, query) {
  const projectId = ctx.projectId;
  let membership;
  try {
    membership = ctx.domains.room.memberOf({ projectId, member: holderOf(ctx.principal) });
  } catch (err) {
    return { status: 404, body: { ok: false, error: { code: err?.code ?? 'PROJECT_NOT_FOUND' } } };
  }
  if (membership === null) {
    return { status: 403, body: { ok: false, error: { code: 'NOT_A_MEMBER' } } };
  }

  const sinceRaw = query?.get?.('since') ?? null;
  const limitRaw = query?.get?.('limit') ?? null;
  let sinceSeq = 0;
  if (sinceRaw !== null && sinceRaw !== '') {
    const parsed = Number(sinceRaw);
    if (!Number.isInteger(parsed) || parsed < 0) {
      return { status: 400, body: { ok: false, error: { code: 'INVALID_SINCE' } } };
    }
    sinceSeq = parsed;
  }
  let limit = 200;
  if (limitRaw !== null && limitRaw !== '') {
    const parsed = Number(limitRaw);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 500) {
      return { status: 400, body: { ok: false, error: { code: 'INVALID_LIMIT' } } };
    }
    limit = parsed;
  }

  const page = ctx.domains.room.events({ projectId, sinceSeq, limit });
  return {
    status: 200,
    body: {
      ok: true,
      project_id: projectId,
      role: membership.role ?? null,
      events: page.events,
      next_seq: page.next_seq,
      latest_seq: page.latest_seq,
      truncated: page.truncated,
      remaining: page.remaining,
    },
  };
}

export function addMember(ctx, body) {
  const member = body?.member;
  const role = body?.role;
  if (!member || typeof member.kind !== 'string' || typeof member.id !== 'string') {
    return { status: 400, body: { ok: false, error: { code: 'INVALID_MEMBER' } } };
  }
  let result;
  try {
    result = ctx.domains.room.addMember({ projectId: ctx.projectId, member, role });
  } catch (err) {
    const status = err?.code === 'DUPLICATE_MEMBER' ? 409 : 400;
    return { status, body: { ok: false, error: { code: err?.code ?? 'BAD_REQUEST' } } };
  }
  ctx.audit.append({
    event: 'member.added',
    actor: { kind: holderOf(ctx.principal).kind, id: ctx.principal.machineId },
    machineId: ctx.principal.machineId,
    result: 'ok',
  });
  return { status: 200, body: { ok: true, member: result.member, snapshot: ctx.domains.room.snapshot({ projectId: ctx.projectId }) } };
}

export function removeMember(ctx, body) {
  const member = body?.member;
  if (!member || typeof member.kind !== 'string' || typeof member.id !== 'string') {
    return { status: 400, body: { ok: false, error: { code: 'INVALID_MEMBER' } } };
  }
  try {
    ctx.domains.room.removeMember({ projectId: ctx.projectId, member });
  } catch (err) {
    const status = err?.code === 'MEMBER_NOT_FOUND' ? 404 : 400;
    return { status, body: { ok: false, error: { code: err?.code ?? 'BAD_REQUEST' } } };
  }
  ctx.audit.append({
    event: 'member.removed',
    actor: { kind: holderOf(ctx.principal).kind, id: ctx.principal.machineId },
    machineId: ctx.principal.machineId,
    result: 'ok',
  });
  return { status: 200, body: { ok: true, removed: member } };
}

export function setRole(ctx, body) {
  const member = body?.member;
  const role = body?.role;
  if (!member || typeof member.kind !== 'string' || typeof member.id !== 'string') {
    return { status: 400, body: { ok: false, error: { code: 'INVALID_MEMBER' } } };
  }
  let result;
  try {
    result = ctx.domains.room.setRole({ projectId: ctx.projectId, member, role });
  } catch (err) {
    const status = err?.code === 'MEMBER_NOT_FOUND' ? 404 : 400;
    return { status, body: { ok: false, error: { code: err?.code ?? 'BAD_REQUEST' } } };
  }
  ctx.audit.append({
    event: 'member.role_changed',
    actor: { kind: holderOf(ctx.principal).kind, id: ctx.principal.machineId },
    machineId: ctx.principal.machineId,
    result: 'ok',
  });
  return { status: 200, body: { ok: true, member: result.member, changed: result.changed } };
}
