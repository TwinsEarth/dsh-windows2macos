/**
 * 证据索引 handler（C9，新增纯状态）。只存索引与摘要，不落日志正文 / 产物。
 */

import { utf8Len, isCommitHex, isSha256Hex, nextId } from '../http-util.mjs';

export function recordEvidence(ctx, body) {
  const { commit, suite, machine, started_at: startedAt, result, counts, evidence_sha: evidenceSha } = body ?? {};

  if (!isCommitHex(commit)) {
    return { status: 400, body: { ok: false, error: { code: 'INVALID_COMMIT' } } };
  }
  if (typeof suite !== 'string' || suite === '' || utf8Len(suite) > 128) {
    return { status: 400, body: { ok: false, error: { code: 'INVALID_SUITE' } } };
  }
  if (!machine || !['pass', 'fail', 'flaky'].includes(result)) {
    return { status: 422, body: { ok: false, error: { code: 'INVALID_RESULT' } } };
  }
  if (!isSha256Hex(evidenceSha)) {
    return { status: 400, body: { ok: false, error: { code: 'INVALID_EVIDENCE_SHA' } } };
  }
  if (startedAt !== undefined && startedAt !== null && !Number.isFinite(Date.parse(startedAt))) {
    return { status: 400, body: { ok: false, error: { code: 'INVALID_STARTED_AT' } } };
  }

  const evidence = {
    evidence_id: nextId('ev'),
    commit,
    suite,
    machine,
    started_at: startedAt ?? null,
    result,
    counts: counts ?? null,
    evidence_sha: evidenceSha,
    recorded_at: new Date(ctx.now()).toISOString(),
  };
  ctx.state.evidence.push(evidence);
  ctx.store.appendLine('evidence.jsonl', { op: 'evidence', evidence });
  return { status: 201, body: { ok: true, evidence } };
}

export function listEvidence(ctx, _body, query) {
  const commit = query?.get?.('commit') ?? null;
  const evidence = commit === null ? [...ctx.state.evidence] : ctx.state.evidence.filter((entry) => entry.commit === commit);
  return { status: 200, body: { ok: true, evidence } };
}
