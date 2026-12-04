/**
 * 合并队列 handler（C5；E3 台账语义，禁用 E7 git 执行面）。
 *
 * 8 态状态机：queued / waiting_executor / claimed / escalated / abandoned / merged /
 * conflict / base_mismatch。唯一性来源是持久化自然键
 * `(patch_sha256, base_commit, submitter_machine_id)`；内存去重表不承担唯一性。
 *
 * 本文件不 import `merge-queue.mjs`；队列项只存摘要 / 标识符 / 时间戳，无 patch 字节。
 */

import { utf8Len, isSha256Hex, isCommitHex, nextId } from '../http-util.mjs';

const TERMINAL_STATUSES = new Set(['merged', 'conflict', 'base_mismatch', 'abandoned']);
const CLAIMABLE = new Set(['queued', 'waiting_executor', 'claimed']);

function holderOf(principal) {
  return { kind: principal.actorKind ?? 'member', id: principal.machineId };
}

function liveItems(ctx, projectId) {
  return [...ctx.state.queues.values()].filter((item) => item.project_id === projectId);
}

function persist(ctx, item) {
  ctx.store.appendLine(`projects/${item.project_id}/queue.jsonl`, { op: 'upsert', item });
}

function publicItem(item) {
  const { claimed_until_ms: _claimedUntil, ...rest } = item;
  return rest;
}

export function getPolicy(ctx, projectId) {
  const stored = ctx.state.policies.get(projectId) ?? {};
  return {
    merge_executor: stored.merge_executor ?? 'submitter',
    fixed_executor: stored.fixed_executor ?? null,
    max_wait_hours: stored.max_wait_hours ?? 72,
    escalated_retention_hours: stored.escalated_retention_hours ?? 24,
  };
}

export function listQueue(ctx, _body, query) {
  const status = query?.get?.('status') ?? null;
  let items = liveItems(ctx, ctx.projectId);
  if (status !== null) items = items.filter((item) => item.status === status);
  return { status: 200, body: { ok: true, items: items.map(publicItem) } };
}

export function enqueue(ctx, body) {
  const { branch, patch_sha256: patchSha256, base_commit: baseCommit, source_task_id: sourceTaskId, executor_hint: executorHint } = body ?? {};

  if (typeof branch !== 'string' || branch === '' || utf8Len(branch) > 128) {
    return { status: 400, body: { ok: false, error: { code: 'INVALID_BRANCH' } } };
  }
  if (!isSha256Hex(patchSha256)) {
    return { status: 400, body: { ok: false, error: { code: 'INVALID_PATCH_SHA' } } };
  }
  if (!isCommitHex(baseCommit)) {
    return { status: 400, body: { ok: false, error: { code: 'INVALID_BASE_COMMIT' } } };
  }

  const policy = getPolicy(ctx, ctx.projectId);

  // 执行者解析（D7）：fixed 策略用 fixed_executor；submitter 策略优先提交者，
  // 回退 fixed_executor。无可用执行者 → 入队前拒绝，磁盘不产生队列项。
  let candidate;
  if (policy.merge_executor === 'fixed') {
    candidate = policy.fixed_executor;
  } else {
    candidate = policy.fixed_executor || ctx.principal.machineId;
  }
  if (executorHint && ctx.state.members.isRegistered(executorHint)) candidate = executorHint;
  if (!candidate) {
    return { status: 409, body: { ok: false, error: { code: 'NO_EXECUTOR' } } };
  }

  // 自然键重复（非终态项）。
  const duplicate = liveItems(ctx, ctx.projectId).find(
    (item) => !TERMINAL_STATUSES.has(item.status)
      && item.patch_sha256 === patchSha256
      && item.base_commit === baseCommit
      && item.submitter_machine_id === ctx.principal.machineId,
  );
  if (duplicate !== undefined) {
    return { status: 409, body: { ok: false, error: { code: 'DUPLICATE_QUEUE_ENTRY' } } };
  }

  const nowMs = ctx.now();
  const position = liveItems(ctx, ctx.projectId).length + 1;
  const item = {
    queue_id: nextId('mq'),
    project_id: ctx.projectId,
    branch,
    patch_sha256: patchSha256,
    base_commit: baseCommit,
    head_commit: null,
    status: 'queued',
    holder: candidate,
    position,
    source_task_id: sourceTaskId ?? null,
    submitter_machine_id: ctx.principal.machineId,
    escalated_at: null,
    escalated_at_ms: null,
    abandoned_at: null,
    abandoned_at_ms: null,
    fixed_executor: policy.fixed_executor,
    assigned_by: null,
    created_at: new Date(nowMs).toISOString(),
    updated_at: new Date(nowMs).toISOString(),
  };

  ctx.state.queues.set(item.queue_id, item);
  persist(ctx, item);
  ctx.audit.append({
    event: 'merge.queued',
    actor: { kind: holderOf(ctx.principal).kind, id: ctx.principal.machineId },
    machineId: ctx.principal.machineId,
    result: 'ok',
  });
  return { status: 201, body: { ok: true, already_merged: false, item: publicItem(item) } };
}

export function claim(ctx, body) {
  const item = ctx.state.queues.get(ctx.queueId);
  if (item === undefined || item.project_id !== ctx.projectId) {
    return { status: 404, body: { ok: false, error: { code: 'QUEUE_NOT_FOUND' } } };
  }
  if (item.status === 'escalated') {
    return { status: 409, body: { ok: false, error: { code: 'ESCALATED_CANNOT_CLAIM' } } };
  }
  if (item.status === 'abandoned') {
    return { status: 409, body: { ok: false, error: { code: 'ABANDONED_MUST_RESUBMIT' } } };
  }
  if (TERMINAL_STATUSES.has(item.status)) {
    return { status: 409, body: { ok: false, error: { code: 'MERGE_ITEM_ALREADY_SETTLED' } } };
  }
  if (!CLAIMABLE.has(item.status)) {
    return { status: 409, body: { ok: false, error: { code: 'QUEUE_INVALID_STATE' } } };
  }
  const nowMs = ctx.now();
  if (item.claimed_until_ms !== null && item.claimed_until_ms > nowMs && item.holder !== (body?.holder ?? ctx.principal.machineId)) {
    return { status: 409, body: { ok: false, error: { code: 'MERGE_ITEM_CLAIMED', claimed_by: item.holder } } };
  }

  const ttlMs = body?.ttl_ms ?? 600_000;
  item.holder = body?.holder ?? ctx.principal.machineId;
  item.status = 'claimed';
  item.claimed_at = new Date(nowMs).toISOString();
  item.claimed_until_ms = nowMs + (Number.isFinite(ttlMs) && ttlMs > 0 ? Math.min(ttlMs, 86_400_000) : 600_000);
  item.updated_at = new Date(nowMs).toISOString();

  persist(ctx, item);
  ctx.audit.append({
    event: 'merge.claimed',
    actor: { kind: holderOf(ctx.principal).kind, id: ctx.principal.machineId },
    machineId: ctx.principal.machineId,
    result: 'ok',
  });
  return { status: 200, body: { ok: true, item: publicItem(item) } };
}

export function release(ctx, body) {
  const item = ctx.state.queues.get(ctx.queueId);
  if (item === undefined || item.project_id !== ctx.projectId) {
    return { status: 404, body: { ok: false, error: { code: 'QUEUE_NOT_FOUND' } } };
  }
  if (item.status !== 'claimed') {
    return { status: 409, body: { ok: false, error: { code: 'MERGE_ITEM_ALREADY_SETTLED', state: item.status } } };
  }
  const holder = body?.holder ?? ctx.principal.machineId;
  if (item.holder !== holder) {
    return { status: 409, body: { ok: false, error: { code: 'MERGE_ITEM_NOT_CLAIMER', claimed_by: item.holder } } };
  }
  item.status = 'queued';
  item.claimed_until_ms = null;
  item.claimed_at = null;
  item.updated_at = new Date(ctx.now()).toISOString();
  persist(ctx, item);
  return { status: 200, body: { ok: true, item: publicItem(item) } };
}

export function complete(ctx, body) {
  const item = ctx.state.queues.get(ctx.queueId);
  if (item === undefined || item.project_id !== ctx.projectId) {
    return { status: 404, body: { ok: false, error: { code: 'QUEUE_NOT_FOUND' } } };
  }
  if (item.status !== 'claimed') {
    return { status: 409, body: { ok: false, error: { code: 'MERGE_ITEM_ALREADY_SETTLED', state: item.status } } };
  }
  const holder = body?.holder ?? ctx.principal.machineId;
  if (item.holder !== holder) {
    return { status: 409, body: { ok: false, error: { code: 'MERGE_ITEM_NOT_CLAIMER', claimed_by: item.holder } } };
  }
  const outcome = body?.outcome;
  if (!['merged', 'conflict', 'base_mismatch'].includes(outcome)) {
    return { status: 400, body: { ok: false, error: { code: 'INVALID_OUTCOME' } } };
  }

  if (outcome === 'merged') {
    const headCommit = body?.head_commit;
    if (!isCommitHex(headCommit)) {
      return { status: 400, body: { ok: false, error: { code: 'INVALID_HEAD' } } };
    }
    const moved = ctx.domains.refs.advance({
      projectId: item.project_id,
      branch: item.branch,
      from: null,
      to: headCommit,
      actor: holder,
    });
    if (moved.ok !== true) {
      return { status: 409, body: { ok: false, error: { code: 'REF_ADVANCE_REFUSED', ref: moved } } };
    }
    item.head_commit = headCommit;
  } else if (outcome === 'conflict') {
    item.conflict_sha256 = isSha256Hex(body?.conflict_sha256) ? body.conflict_sha256 : null;
  }

  item.status = outcome;
  item.settled_at = new Date(ctx.now()).toISOString();
  item.claimed_until_ms = null;
  item.updated_at = new Date(ctx.now()).toISOString();

  persist(ctx, item);
  ctx.store.writeSnapshot(`projects/${item.project_id}/refs.json`, ctx.domains.refs.snapshot().refs);
  ctx.audit.append({
    event: `merge.${outcome}`,
    actor: { kind: holderOf(ctx.principal).kind, id: ctx.principal.machineId },
    machineId: ctx.principal.machineId,
    result: 'ok',
  });
  return { status: 200, body: { ok: true, item: publicItem(item) } };
}

export function operatorAssign(ctx, body) {
  const item = ctx.state.queues.get(ctx.queueId);
  if (item === undefined || item.project_id !== ctx.projectId) {
    return { status: 404, body: { ok: false, error: { code: 'QUEUE_NOT_FOUND' } } };
  }
  if (ctx.principal.role !== 'operator' && ctx.principal.role !== 'owner') {
    return { status: 403, body: { ok: false, error: { code: 'ASSIGN_PERMISSION_DENIED' } } };
  }
  if (item.status !== 'escalated') {
    return { status: 409, body: { ok: false, error: { code: 'QUEUE_INVALID_STATE', state: item.status } } };
  }
  const executor = body?.executor;
  if (typeof executor !== 'string' || executor === '') {
    return { status: 400, body: { ok: false, error: { code: 'ASSIGN_EXECUTOR_UNKNOWN' } } };
  }
  if (!ctx.state.members.isRegistered(executor)) {
    return { status: 400, body: { ok: false, error: { code: 'ASSIGN_EXECUTOR_UNKNOWN', executor } } };
  }

  // 回到原 FIFO 位置（保留 position 不插队）。
  item.status = 'queued';
  item.holder = executor;
  item.assigned_by = body?.assigned_by ?? ctx.principal.machineId;
  item.escalated_at = null;
  item.escalated_at_ms = null;
  item.updated_at = new Date(ctx.now()).toISOString();

  persist(ctx, item);
  ctx.audit.append({
    event: 'merge.assigned',
    actor: { kind: holderOf(ctx.principal).kind, id: ctx.principal.machineId },
    machineId: ctx.principal.machineId,
    result: 'ok',
  });
  return { status: 200, body: { ok: true, item: publicItem(item), position: 'original' } };
}

/**
 * 超时扫描（app.mjs 定时调用）：
 * - waiting_executor 超过 max_wait_hours → escalated；
 * - escalated 超过 escalated_retention_hours → abandoned，释放位置。
 * 重启后基准取落盘 escalated_at_ms，不从重启时刻重算。
 */
export function scanTimeouts(ctx) {
  const nowMs = ctx.now();
  const changed = [];
  for (const item of ctx.state.queues.values()) {
    const policy = getPolicy(ctx, item.project_id);
    if (item.status === 'waiting_executor') {
      const waitedMs = nowMs - Date.parse(item.created_at).getTime();
      if (waitedMs > policy.max_wait_hours * 3_600_000) {
        item.status = 'escalated';
        item.escalated_at = new Date(nowMs).toISOString();
        item.escalated_at_ms = nowMs;
        item.updated_at = new Date(nowMs).toISOString();
        persist(ctx, item);
        changed.push(item.queue_id);
      }
    } else if (item.status === 'escalated') {
      const escalatedMs = item.escalated_at_ms ?? Date.parse(item.escalated_at ?? item.created_at).getTime();
      if (nowMs - escalatedMs > policy.escalated_retention_hours * 3_600_000) {
        item.status = 'abandoned';
        item.position = null;
        item.abandoned_at = new Date(nowMs).toISOString();
        item.abandoned_at_ms = nowMs;
        item.updated_at = new Date(nowMs).toISOString();
        persist(ctx, item);
        changed.push(item.queue_id);
      }
    }
  }
  return changed;
}
