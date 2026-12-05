/**
 * 对账与复盘规则 handler（C7，新增纯状态，无既有域模块）。
 *
 * 规则双独立确认才 promoted：两条来自不同 machine_id 的确认后晋升；已晋升规则
 * 再次确认返回 409 RULE_ALREADY_PROMOTED。只存标识符 / 摘要 / 短描述，不落正文。
 */

import { utf8Len, isSha256Hex, nextId } from '../http-util.mjs';

export function submitClaim(ctx, body) {
  const { machine, scope, digest, verdict } = body ?? {};
  if (!machine || !isValidScope(scope) || !isSha256Hex(digest) || !['agree', 'disagree'].includes(verdict)) {
    return { status: 422, body: { ok: false, error: { code: 'INVALID_CLAIM' } } };
  }
  const claim = {
    claim_id: nextId('claim'),
    machine,
    scope,
    digest,
    verdict,
    submitted_at: new Date(ctx.now()).toISOString(),
  };
  ctx.state.claims.push(claim);
  ctx.store.appendLine('reconcile.jsonl', { op: 'claim', claim });
  return { status: 201, body: { ok: true, claim } };
}

export function listClaims(_ctx, _body, query) {
  const scope = query?.get?.('scope') ?? null;
  const claims = scope === null
    ? [..._ctx.state.claims]
    : _ctx.state.claims.filter((claim) => claim.scope === scope);
  return { status: 200, body: { ok: true, claims } };
}

function isValidScope(scope) {
  return typeof scope === 'string' && scope !== '' && utf8Len(scope) <= 128;
}

export function proposeRule(ctx, body) {
  const { rule_id: ruleId, description, confirmations } = body ?? {};
  if (typeof ruleId !== 'string' || ruleId === '') {
    return { status: 400, body: { ok: false, error: { code: 'INVALID_RULE_ID' } } };
  }
  if (description !== undefined && description !== null && utf8Len(description) > 256) {
    return { status: 422, body: { ok: false, error: { code: 'RULE_DESCRIPTION_TOO_LONG' } } };
  }
  const confirmList = Array.isArray(confirmations) ? confirmations : [];
  for (const entry of confirmList) {
    if (!entry?.machine_id || !isSha256Hex(entry.digest)) {
      return { status: 422, body: { ok: false, error: { code: 'INVALID_CONFIRMATION' } } };
    }
  }
  const rule = {
    rule_id: ruleId,
    description: description ?? null,
    confirmations: confirmList.map((entry) => ({ ...entry })),
    status: confirmList.length >= 2 && new Set(confirmList.map((e) => e.machine_id)).size >= 2 ? 'promoted' : 'proposed',
    created_at: new Date(ctx.now()).toISOString(),
  };
  ctx.state.rules.set(ruleId, rule);
  ctx.store.appendLine('retro-rules.jsonl', { op: 'rule', rule });
  return { status: 201, body: { ok: true, rule } };
}

export function confirmRule(ctx, body) {
  const rule = ctx.state.rules.get(ctx.ruleId);
  if (rule === undefined) {
    return { status: 404, body: { ok: false, error: { code: 'RULE_NOT_FOUND' } } };
  }
  if (rule.status === 'promoted') {
    return { status: 409, body: { ok: false, error: { code: 'RULE_ALREADY_PROMOTED' } } };
  }
  const { machine_id: machineId, digest } = body ?? {};
  if (!machineId || !isSha256Hex(digest)) {
    return { status: 422, body: { ok: false, error: { code: 'INVALID_CONFIRMATION' } } };
  }
  if (!rule.confirmations.some((entry) => entry.machine_id === machineId)) {
    rule.confirmations.push({ machine_id: machineId, digest });
  }
  if (new Set(rule.confirmations.map((entry) => entry.machine_id)).size >= 2) {
    rule.status = 'promoted';
  }
  ctx.store.appendLine('retro-rules.jsonl', { op: 'rule', rule });
  return { status: 200, body: { ok: true, rule, status: rule.status } };
}

export function listRules(ctx) {
  return { status: 200, body: { ok: true, rules: [...ctx.state.rules.values()] } };
}
