/**
 * `w2m.joint.relay/1` control frames.
 *
 * This module is the single source of truth for the relay-only PlanB control frame: the envelope
 * shape, the per-type body whitelist, the recursive content blacklist, the byte/size limits and
 * the Ed25519 signature over the canonical frame hash. Both the relay and the plugin import it so a
 * frame accepted by the sender is not rejected by a subtly different server-side interpretation.
 *
 * The relay is a control-plane post office. Nothing here accepts proposal text, summaries,
 * rationale, patches, logs or artifacts: those live in the git content plane. The blacklist is
 * exact-key based, so `content_sha256` / `summary_sha256` remain legal while `content` / `summary`
 * do not.
 */
import { createHash, sign, verify } from 'node:crypto';

import { canonicalJson } from './canonical-json.mjs';
import { publicKeyFromBase64 } from './envelope-signature.mjs';

export const JOINT_RELAY_FRAME_VERSION = 1;
export const JOINT_RELAY_KIND = 'w2m.joint.relay';
export const JOINT_RELAY_MAX_FRAME_BYTES = 16 * 1024;
export const JOINT_RELAY_MAX_BODY_BYTES = 9 * 1024;
export const JOINT_RELAY_MAX_REFS = 8;
export const JOINT_RELAY_MAX_REF_BYTES = 512;
export const JOINT_RELAY_MAX_STRING_BYTES = 256;
export const JOINT_RELAY_MAX_DEPTH = 4;
export const JOINT_RELAY_MAX_KEYS = 24;
export const JOINT_RELAY_MAX_SEQ = 1_000_000;
export const JOINT_RELAY_MAX_TTL_MS = 600_000;
export const JOINT_RELAY_DEFAULT_TTL_MS = 300_000;

export const JOINT_RELAY_FRAME_TYPES = Object.freeze([
  'round_open',
  'proposal_manifest',
  'proposal_sync_request',
  'proposal_sync_page',
  'scoring_open',
  'ballot',
  'tally',
  'refine_open',
  'refine_ballot',
  'refine_tally',
  'round_state_manifest',
  'report_manifest',
  'report_ack',
  'merge_ready',
  'merge_result',
  'close',
  'heartbeat',
  'abort',
]);

export const JOINT_RELAY_BODY_FIELDS = Object.freeze({
  round_open: [
    'protocol', 'mode', 'participants', 'judge_machine_id', 'proposal_deadline_at',
    'content_repo', 'content_plane', 'quorum', 'policy_sha256', 'relay_id', 'project_id',
  ],
  proposal_manifest: [
    'proposal_id', 'author_machine_id', 'revision', 'sections_count', 'content_bytes',
    'blob_bytes', 'content_sha256', 'blob_sha256', 'platform', 'state', 'ref',
  ],
  proposal_sync_request: ['proposal_set_sha256', 'have_proposal_ids', 'cursor'],
  proposal_sync_page: ['items', 'next_cursor', 'set_sha256'],
  scoring_open: ['proposal_ids', 'proposal_set_sha256', 'scoring_deadline_at', 'gate_sha256'],
  ballot: ['ballot_id', 'page', 'pages', 'items', 'rationale_ref', 'ballot_sha256'],
  tally: [
    'tally_id', 'proposal_count', 'ballot_count', 'quorum_met', 'winner_proposal_id',
    'ranking', 'tally_sha256', 'state_sha256',
  ],
  refine_open: ['base_proposal_ids', 'candidate_ids', 'scoring_deadline_at', 'policy_sha256'],
  refine_ballot: ['ballot_id', 'page', 'pages', 'items', 'rationale_ref', 'ballot_sha256'],
  refine_tally: [
    'tally_id', 'candidate_count', 'ballot_count', 'quorum_met', 'winner_candidate_id',
    'ranking', 'tally_sha256', 'state_sha256',
  ],
  round_state_manifest: [
    'round_status', 'stage', 'proposal_set_sha256', 'proposal_ids', 'ballot_counts',
    'final_plan_sha256', 'tally_sha256', 'state_sha256', 'offset',
  ],
  report_manifest: [
    'report_id', 'step_id', 'status', 'percent', 'counts', 'error_codes', 'summary_sha256',
    'summary_ref',
  ],
  report_ack: ['report_id', 'ack', 'offset'],
  merge_ready: [
    'merge_id', 'approval_id', 'approval_sha256', 'approval_stage', 'approval_expires_at',
    'base_commit', 'patch_commit', 'final_plan_sha256', 'final_plan_ref',
  ],
  merge_result: [
    'merge_id', 'approval_sha256', 'status', 'result_commit', 'tests', 'error_code',
    'artifact_hashes',
  ],
  close: [
    'status', 'winner_proposal_id', 'final_plan_sha256', 'final_plan_ref', 'state_sha256',
    'missing_machines', 'error_code',
  ],
  heartbeat: ['transport_state', 'stage', 'offset', 'lease_ms'],
  abort: ['reason_code', 'error_code', 'at_offset'],
});

const TOP_KEYS = new Set([
  'v', 'kind', 'frame_id', 'round_id', 'type', 'from', 'to', 'seq', 'ts', 'ttl_ms', 'body',
  'refs', 'prev_sha256', 'sig',
]);

const BLACKLIST = new Set([
  'text', 'content', 'summary', 'rationale', 'comment', 'title', 'body', 'message', 'patch',
  'diff', 'stdout', 'stderr', 'output', 'log', 'prompt', 'completion', 'token', 'secret',
  'password', 'cookie', 'authorization', 'artifact_body',
]);

const SCORE_DIMENSIONS = new Set([
  'correctness', 'feasibility', 'coverage', 'risk', 'cost', 'completeness',
  'maintainability', 'platform_fit',
]);
const BALLOT_VERDICTS = new Set(['approve', 'reject', 'abstain']);
const REASON_CODES = new Set(['QUALITY', 'SCOPE', 'RISK', 'COST', 'PLATFORM', 'EVIDENCE', 'UNKNOWN']);
const PARTICIPANT_ROLES = new Set(['proposer', 'judge', 'executor']);
const MERGE_STATUSES = new Set(['merged', 'conflict', 'failed', 'blocked']);

const MACHINE_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const ROUND_RE = /^jr_[A-Za-z0-9_-]{1,64}$/;
const FRAME_ID_RE = /^jf_[0-9a-f]{16}$/;
const HASH_RE = /^[0-9a-f]{64}$/;
const COMMIT_RE = /^[0-9a-f]{40}$/;
const REPO_RE = /^(?:github:)?[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const REF_RE = /^refs\/w2m\/joint\/[A-Za-z0-9_-]+\/[A-Za-z0-9._:-]+$/;
const PATH_RE = /^joint\/[A-Za-z0-9_-]+\/(?:(?:proposal|report|rationale|final_plan)\/[A-Za-z0-9_.-]+\.json|policy\.json)$/;
const BASE64URL_RE = /^[A-Za-z0-9_-]{1,128}$/;
const ERROR_CODE_RE = /^JOINT_[A-Z0-9_]+$/;

function resultError(code, detail = {}) {
  return { ok: false, code, detail };
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function byteLength(value) {
  return Buffer.byteLength(typeof value === 'string' ? value : canonicalJson(value), 'utf8');
}

function checkNoControlCharacters(value) {
  return typeof value === 'string' && !/[\r\n]/.test(value) && !value.includes('\0');
}

function checkString(value, path, { max = JOINT_RELAY_MAX_STRING_BYTES, pattern = null } = {}) {
  if (typeof value !== 'string' || value === '') {
    return resultError('JOINT_RELAY_FRAME_INVALID', { field: path });
  }
  if (byteLength(value) > max) return resultError('JOINT_RELAY_FIELD_LIMIT', { field: path, limit_bytes: max });
  if (!checkNoControlCharacters(value)) return resultError('JOINT_RELAY_FIELD_FORBIDDEN', { field: path });
  if (pattern !== null && !pattern.test(value)) return resultError('JOINT_RELAY_FRAME_INVALID', { field: path });
  return { ok: true };
}

function checkInt(value, path, { min = 0, max = 1_000_000_000 } = {}) {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    return resultError('JOINT_RELAY_FIELD_LIMIT', { field: path, min, max });
  }
  return { ok: true };
}

function checkBool(value, path) {
  if (typeof value !== 'boolean') return resultError('JOINT_RELAY_FRAME_INVALID', { field: path });
  return { ok: true };
}

function checkHash(value, path) {
  return checkString(value, path, { max: 64, pattern: HASH_RE });
}

function checkArray(value, path, { max, min = 0 } = {}) {
  if (!Array.isArray(value)) return resultError('JOINT_RELAY_FRAME_INVALID', { field: path });
  if (value.length < min || value.length > max) {
    return resultError('JOINT_RELAY_FIELD_LIMIT', { field: path, max_items: max });
  }
  return { ok: true };
}

function checkExactKeys(value, allowed, path) {
  if (!isObject(value)) return resultError('JOINT_RELAY_FRAME_INVALID', { field: path });
  const allowedSet = allowed instanceof Set ? allowed : new Set(allowed);
  for (const key of Object.keys(value)) {
    if (!allowedSet.has(key)) return resultError('JOINT_RELAY_FIELD_FORBIDDEN', { field: path + '.' + key });
  }
  return { ok: true };
}

function checkRequired(value, fields, path) {
  for (const field of fields) {
    if (!(field in value)) return resultError('JOINT_RELAY_FRAME_INVALID', { field: path + '.' + field });
  }
  return { ok: true };
}

function checkMachineId(value, path) {
  return checkString(value, path, { max: 128, pattern: MACHINE_RE });
}

function checkErrorCode(value, path) {
  if (value === null || value === undefined) return { ok: true };
  return checkString(value, path, { max: 64, pattern: ERROR_CODE_RE });
}

function checkErrorCodes(value, path) {
  const arr = checkArray(value, path, { max: 8 });
  if (arr.ok !== true) return arr;
  for (let i = 0; i < value.length; i += 1) {
    const checked = checkErrorCode(value[i], path + '[' + i + ']');
    if (checked.ok !== true) return checked;
  }
  return { ok: true };
}

function checkHashArray(value, path, max) {
  const arr = checkArray(value, path, { max });
  if (arr.ok !== true) return arr;
  for (let i = 0; i < value.length; i += 1) {
    const checked = checkHash(value[i], path + '[' + i + ']');
    if (checked.ok !== true) return checked;
  }
  return { ok: true };
}

function checkMachineArray(value, path, max) {
  const arr = checkArray(value, path, { max });
  if (arr.ok !== true) return arr;
  for (let i = 0; i < value.length; i += 1) {
    const checked = checkMachineId(value[i], path + '[' + i + ']');
    if (checked.ok !== true) return checked;
  }
  return { ok: true };
}

function checkIdArray(value, path, max = 64) {
  const arr = checkArray(value, path, { max });
  if (arr.ok !== true) return arr;
  for (let i = 0; i < value.length; i += 1) {
    const checked = checkString(value[i], path + '[' + i + ']', { max: 80 });
    if (checked.ok !== true) return checked;
  }
  return { ok: true };
}

function checkScore(value, path) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 100) {
    return resultError('JOINT_RELAY_FIELD_LIMIT', { field: path, min: 0, max: 100 });
  }
  if (Math.round(value * 100) !== value * 100) {
    return resultError('JOINT_RELAY_FIELD_LIMIT', { field: path, decimals: 2 });
  }
  return { ok: true };
}

function checkDimensions(value, path) {
  const checked = checkExactKeys(value, SCORE_DIMENSIONS, path);
  if (checked.ok !== true) return checked;
  if (Object.keys(value).length > 8) return resultError('JOINT_RELAY_FIELD_LIMIT', { field: path, max_keys: 8 });
  for (const [key, score] of Object.entries(value)) {
    const one = checkScore(score, path + '.' + key);
    if (one.ok !== true) return one;
  }
  return { ok: true };
}

function checkCounts(value, path) {
  if (!isObject(value)) return resultError('JOINT_RELAY_FRAME_INVALID', { field: path });
  const keys = Object.keys(value);
  if (keys.length > 16) return resultError('JOINT_RELAY_FIELD_LIMIT', { field: path, max_keys: 16 });
  for (const key of keys) {
    if (key.length > 32) return resultError('JOINT_RELAY_FIELD_LIMIT', { field: path + '.' + key });
    const checked = checkInt(value[key], path + '.' + key);
    if (checked.ok !== true) return checked;
  }
  return { ok: true };
}

/**
 * The machine segment of `refs/w2m/joint/<round_id>/<machine_id>`, or null when the ref does not
 * belong to this round.
 */
function refOwner(refName, roundId) {
  const prefix = `refs/w2m/joint/${roundId}/`;
  if (typeof refName !== 'string' || !refName.startsWith(prefix)) return null;
  const owner = refName.slice(prefix.length);
  return owner === '' ? null : owner;
}

/**
 * A frame may only point at its own machine's ref, with one exception: a `proposal_sync_page`
 * re-announces other authors' manifests, so it may point at the ref of each item's author. The
 * binding is still exact -- see `validateRefIndexes` -- so a page can never attribute a blob to a
 * machine that did not publish it in its own ref.
 */
function allowedRefOwners(frame) {
  const owners = new Set([frame.from]);
  if (frame.type === 'proposal_sync_page' && isObject(frame.body) && Array.isArray(frame.body.items)) {
    for (const item of frame.body.items) {
      if (isObject(item) && typeof item.author_machine_id === 'string') owners.add(item.author_machine_id);
    }
  }
  return owners;
}

function checkRefs(value, frame) {
  const refs = checkArray(value, 'refs', { max: JOINT_RELAY_MAX_REFS });
  if (refs.ok !== true) return refs;
  const owners = allowedRefOwners(frame);
  for (let i = 0; i < value.length; i += 1) {
    const ref = value[i];
    const path = 'refs[' + i + ']';
    const exact = checkExactKeys(ref, ['plane', 'repo_id', 'ref', 'commit', 'path', 'blob_sha256', 'blob_bytes'], path);
    if (exact.ok !== true) return exact;
    if (ref.plane !== 'git') return resultError('JOINT_RELAY_REF_INVALID', { field: path + '.plane' });
    const repo = checkString(ref.repo_id, path + '.repo_id', { max: 256, pattern: REPO_RE });
    if (repo.ok !== true) return resultError('JOINT_RELAY_REF_INVALID', { field: path + '.repo_id' });
    const refName = checkString(ref.ref, path + '.ref', { max: 512, pattern: REF_RE });
    if (refName.ok !== true) return resultError('JOINT_RELAY_REF_INVALID', { field: path + '.ref' });
    const owner = refOwner(ref.ref, frame.round_id);
    if (owner === null || !owners.has(owner)) {
      return resultError('JOINT_RELAY_REF_INVALID', { field: path + '.ref' });
    }
    const commit = checkString(ref.commit, path + '.commit', { max: 40, pattern: COMMIT_RE });
    if (commit.ok !== true) return resultError('JOINT_RELAY_REF_INVALID', { field: path + '.commit' });
    const pathCheck = checkString(ref.path, path + '.path', { max: 256, pattern: PATH_RE });
    if (pathCheck.ok !== true) return resultError('JOINT_RELAY_REF_INVALID', { field: path + '.path' });
    if (ref.path.includes('..') || /^[A-Za-z]:|^\/|^\\\\/.test(ref.path)) {
      return resultError('JOINT_RELAY_REF_INVALID', { field: path + '.path' });
    }
    const hash = checkHash(ref.blob_sha256, path + '.blob_sha256');
    if (hash.ok !== true) return resultError('JOINT_RELAY_REF_INVALID', { field: path + '.blob_sha256' });
    const bytes = checkInt(ref.blob_bytes, path + '.blob_bytes', { min: 0, max: 1_000_000_000 });
    if (bytes.ok !== true) return resultError('JOINT_RELAY_REF_INVALID', { field: path + '.blob_bytes' });
    if (byteLength(ref) > JOINT_RELAY_MAX_REF_BYTES) {
      return resultError('JOINT_RELAY_REF_INVALID', { field: path, limit_bytes: JOINT_RELAY_MAX_REF_BYTES });
    }
  }
  return { ok: true };
}

function checkSig(value) {
  const exact = checkExactKeys(value, ['alg', 'key_id', 'value'], 'sig');
  if (exact.ok !== true) return exact;
  if (value.alg !== 'ed25519') return resultError('JOINT_RELAY_SIGNATURE_INVALID', { field: 'sig.alg' });
  const key = checkString(value.key_id, 'sig.key_id', { max: 128, pattern: MACHINE_RE });
  if (key.ok !== true) return key;
  const sig = checkString(value.value, 'sig.value', { max: 128, pattern: BASE64URL_RE });
  if (sig.ok !== true) return sig;
  return { ok: true };
}

function walkForbidden(value, path, state = { inRefs: false }) {
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      const found = walkForbidden(value[i], path + '[' + i + ']', state);
      if (found.ok !== true) return found;
    }
    return { ok: true };
  }
  if (!isObject(value)) {
    if (typeof value === 'string' && !checkNoControlCharacters(value)) {
      return resultError('JOINT_RELAY_FIELD_FORBIDDEN', { field: path });
    }
    return { ok: true };
  }
  if (Object.keys(value).length > JOINT_RELAY_MAX_KEYS) {
    return resultError('JOINT_RELAY_FIELD_LIMIT', { field: path, max_keys: JOINT_RELAY_MAX_KEYS });
  }
  for (const [key, child] of Object.entries(value)) {
    const childPath = path === '' ? key : path + '.' + key;
    if (BLACKLIST.has(key)) return resultError('JOINT_RELAY_FIELD_FORBIDDEN', { field: childPath });
    if (key === 'body' && path !== '') return resultError('JOINT_RELAY_FIELD_FORBIDDEN', { field: childPath });
    if (key === 'path' && !state.inRefs) return resultError('JOINT_RELAY_FIELD_FORBIDDEN', { field: childPath });
    const found = walkForbidden(child, childPath, path === 'refs' ? { inRefs: true } : state);
    if (found.ok !== true) return found;
  }
  return { ok: true };
}

function checkDepth(value, depth = 0) {
  if (depth > JOINT_RELAY_MAX_DEPTH) return false;
  if (Array.isArray(value)) return value.every((entry) => checkDepth(entry, depth + 1));
  if (isObject(value)) return Object.values(value).every((entry) => checkDepth(entry, depth + 1));
  return true;
}

function checkProposalManifestBody(body, path = 'body') {
  const exact = checkExactKeys(body, JOINT_RELAY_BODY_FIELDS.proposal_manifest, path);
  if (exact.ok !== true) return exact;
  const required = checkRequired(body, [
    'proposal_id', 'author_machine_id', 'revision', 'sections_count', 'content_bytes',
    'blob_bytes', 'content_sha256', 'blob_sha256', 'platform', 'state', 'ref',
  ], path);
  if (required.ok !== true) return required;
  const id = checkString(body.proposal_id, path + '.proposal_id', { max: 80 });
  if (id.ok !== true) return id;
  const author = checkMachineId(body.author_machine_id, path + '.author_machine_id');
  if (author.ok !== true) return author;
  for (const field of ['revision', 'sections_count', 'content_bytes', 'blob_bytes', 'ref']) {
    const checked = checkInt(body[field], path + '.' + field, { min: 0, max: 1_000_000_000 });
    if (checked.ok !== true) return checked;
  }
  if (body.sections_count > 24) return resultError('JOINT_RELAY_FIELD_LIMIT', { field: path + '.sections_count', max: 24 });
  for (const field of ['content_bytes', 'blob_bytes']) {
    if (body[field] > 256 * 1024) return resultError('JOINT_RELAY_FIELD_LIMIT', { field: path + '.' + field, max: 256 * 1024 });
  }
  for (const field of ['content_sha256', 'blob_sha256']) {
    const checked = checkHash(body[field], path + '.' + field);
    if (checked.ok !== true) return checked;
  }
  for (const field of ['platform', 'state']) {
    const checked = checkString(body[field], path + '.' + field, { max: 64 });
    if (checked.ok !== true) return checked;
  }
  return { ok: true };
}

function checkBallotItems(items, path, idKey) {
  const arr = checkArray(items, path, { max: 16 });
  if (arr.ok !== true) return arr;
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    const itemPath = path + '[' + i + ']';
    const allowed = [idKey, 'total', 'dimensions', 'verdict', 'reason_code'];
    const exact = checkExactKeys(item, allowed, itemPath);
    if (exact.ok !== true) return exact;
    const required = checkRequired(item, [idKey, 'total', 'verdict', 'reason_code'], itemPath);
    if (required.ok !== true) return required;
    const id = checkString(item[idKey], itemPath + '.' + idKey, { max: 80 });
    if (id.ok !== true) return id;
    const total = checkScore(item.total, itemPath + '.total');
    if (total.ok !== true) return total;
    if ('dimensions' in item) {
      const dims = checkDimensions(item.dimensions, itemPath + '.dimensions');
      if (dims.ok !== true) return dims;
    }
    if (!BALLOT_VERDICTS.has(item.verdict)) {
      return resultError('JOINT_RELAY_FRAME_INVALID', { field: itemPath + '.verdict' });
    }
    if (!REASON_CODES.has(item.reason_code)) {
      return resultError('JOINT_RELAY_FRAME_INVALID', { field: itemPath + '.reason_code' });
    }
  }
  return { ok: true };
}

function checkRanking(value, path, idKey) {
  const arr = checkArray(value, path, { max: 64 });
  if (arr.ok !== true) return arr;
  for (let i = 0; i < value.length; i += 1) {
    const item = value[i];
    const itemPath = path + '[' + i + ']';
    const exact = checkExactKeys(item, [idKey, 'total'], itemPath);
    if (exact.ok !== true) return exact;
    const required = checkRequired(item, [idKey, 'total'], itemPath);
    if (required.ok !== true) return required;
    const id = checkString(item[idKey], itemPath + '.' + idKey, { max: 80 });
    if (id.ok !== true) return id;
    const total = checkScore(item.total, itemPath + '.total');
    if (total.ok !== true) return total;
  }
  return { ok: true };
}

function validateBody(type, body) {
  const fields = JOINT_RELAY_BODY_FIELDS[type];
  if (fields === undefined) return resultError('JOINT_RELAY_FRAME_INVALID', { field: 'type' });
  const exact = checkExactKeys(body, fields, 'body');
  if (exact.ok !== true) return exact;
  const path = 'body';
  switch (type) {
    case 'round_open': {
      const required = checkRequired(body, ['protocol', 'mode', 'participants', 'content_repo', 'content_plane', 'quorum', 'relay_id'], path);
      if (required.ok !== true) return required;
      const protocol = checkInt(body.protocol, path + '.protocol', { min: 1, max: 1 });
      if (protocol.ok !== true) return protocol;
      const mode = checkString(body.mode, path + '.mode', { max: 32 });
      if (mode.ok !== true) return mode;
      if (body.mode !== 'planB') return resultError('JOINT_RELAY_FRAME_INVALID', { field: path + '.mode' });
      const parts = checkArray(body.participants, path + '.participants', { max: 16, min: 1 });
      if (parts.ok !== true) return parts;
      for (let i = 0; i < body.participants.length; i += 1) {
        const one = body.participants[i];
        const partPath = path + '.participants[' + i + ']';
        const exactPart = checkExactKeys(one, ['machine_id', 'role'], partPath);
        if (exactPart.ok !== true) return exactPart;
        const id = checkMachineId(one.machine_id, partPath + '.machine_id');
        if (id.ok !== true) return id;
        if (!PARTICIPANT_ROLES.has(one.role)) return resultError('JOINT_RELAY_FRAME_INVALID', { field: partPath + '.role' });
      }
      if ('judge_machine_id' in body && body.judge_machine_id !== null) {
        const judge = checkMachineId(body.judge_machine_id, path + '.judge_machine_id');
        if (judge.ok !== true) return judge;
      }
      if ('proposal_deadline_at' in body) {
        const deadline = checkInt(body.proposal_deadline_at, path + '.proposal_deadline_at', { max: Number.MAX_SAFE_INTEGER });
        if (deadline.ok !== true) return deadline;
      }
      const repo = checkExactKeys(body.content_repo, ['repo_id', 'default_branch'], path + '.content_repo');
      if (repo.ok !== true) return repo;
      const repoId = checkString(body.content_repo.repo_id, path + '.content_repo.repo_id', { max: 256, pattern: REPO_RE });
      if (repoId.ok !== true) return resultError('JOINT_RELAY_FRAME_INVALID', { field: path + '.content_repo.repo_id' });
      const branch = checkString(body.content_repo.default_branch, path + '.content_repo.default_branch', { max: 128 });
      if (branch.ok !== true) return branch;
      if (body.content_plane !== 'git') return resultError('JOINT_RELAY_FRAME_INVALID', { field: path + '.content_plane' });
      const quorum = checkExactKeys(body.quorum, ['min_votes', 'min_participants'], path + '.quorum');
      if (quorum.ok !== true) return quorum;
      for (const field of ['min_votes', 'min_participants']) {
        const checked = checkInt(body.quorum[field], path + '.quorum.' + field);
        if (checked.ok !== true) return checked;
      }
      if ('policy_sha256' in body) {
        const hash = checkHash(body.policy_sha256, path + '.policy_sha256');
        if (hash.ok !== true) return hash;
      }
      const relay = checkMachineId(body.relay_id, path + '.relay_id');
      if (relay.ok !== true) return relay;
      if ('project_id' in body) {
        const project = checkString(body.project_id, path + '.project_id', { max: 128 });
        if (project.ok !== true) return project;
      }
      return { ok: true };
    }
    case 'proposal_manifest':
      return checkProposalManifestBody(body);
    case 'proposal_sync_request': {
      const required = checkRequired(body, ['proposal_set_sha256', 'have_proposal_ids', 'cursor'], path);
      if (required.ok !== true) return required;
      const hash = checkHash(body.proposal_set_sha256, path + '.proposal_set_sha256');
      if (hash.ok !== true) return hash;
      const ids = checkIdArray(body.have_proposal_ids, path + '.have_proposal_ids', 64);
      if (ids.ok !== true) return ids;
      const cursor = checkInt(body.cursor, path + '.cursor');
      if (cursor.ok !== true) return cursor;
      return { ok: true };
    }
    case 'proposal_sync_page': {
      const required = checkRequired(body, ['items', 'next_cursor', 'set_sha256'], path);
      if (required.ok !== true) return required;
      const items = checkArray(body.items, path + '.items', { max: 8 });
      if (items.ok !== true) return items;
      for (let i = 0; i < body.items.length; i += 1) {
        const one = checkProposalManifestBody(body.items[i], path + '.items[' + i + ']');
        if (one.ok !== true) return one;
        if (body.items[i].ref !== i) return resultError('JOINT_RELAY_FRAME_INVALID', { field: path + '.items[' + i + '].ref' });
      }
      const next = checkInt(body.next_cursor, path + '.next_cursor');
      if (next.ok !== true) return next;
      const hash = checkHash(body.set_sha256, path + '.set_sha256');
      if (hash.ok !== true) return hash;
      return { ok: true };
    }
    case 'scoring_open': {
      const required = checkRequired(body, ['proposal_ids', 'proposal_set_sha256', 'scoring_deadline_at', 'gate_sha256'], path);
      if (required.ok !== true) return required;
      const ids = checkIdArray(body.proposal_ids, path + '.proposal_ids', 64);
      if (ids.ok !== true) return ids;
      const hash = checkHash(body.proposal_set_sha256, path + '.proposal_set_sha256');
      if (hash.ok !== true) return hash;
      const deadline = checkInt(body.scoring_deadline_at, path + '.scoring_deadline_at', { max: Number.MAX_SAFE_INTEGER });
      if (deadline.ok !== true) return deadline;
      const gate = checkHash(body.gate_sha256, path + '.gate_sha256');
      if (gate.ok !== true) return gate;
      return { ok: true };
    }
    case 'ballot':
    case 'refine_ballot': {
      const required = checkRequired(body, ['ballot_id', 'page', 'pages', 'items', 'ballot_sha256'], path);
      if (required.ok !== true) return required;
      const ballotId = checkString(body.ballot_id, path + '.ballot_id', { max: 80 });
      if (ballotId.ok !== true) return ballotId;
      const page = checkInt(body.page, path + '.page', { min: 1, max: 1_000_000 });
      if (page.ok !== true) return page;
      const pages = checkInt(body.pages, path + '.pages', { min: 1, max: 1_000_000 });
      if (pages.ok !== true) return pages;
      if (body.page > body.pages) return resultError('JOINT_RELAY_FIELD_LIMIT', { field: path + '.page' });
      const items = checkBallotItems(body.items, path + '.items', type === 'ballot' ? 'proposal_id' : 'candidate_id');
      if (items.ok !== true) return items;
      if ('rationale_ref' in body) {
        const rationale = checkInt(body.rationale_ref, path + '.rationale_ref', { min: 0, max: 7 });
        if (rationale.ok !== true) return rationale;
      }
      const hash = checkHash(body.ballot_sha256, path + '.ballot_sha256');
      if (hash.ok !== true) return hash;
      return { ok: true };
    }
    case 'tally':
    case 'refine_tally': {
      const required = checkRequired(body, [
        'tally_id', type === 'tally' ? 'proposal_count' : 'candidate_count', 'ballot_count',
        'quorum_met', type === 'tally' ? 'winner_proposal_id' : 'winner_candidate_id',
        'ranking', 'tally_sha256', 'state_sha256',
      ], path);
      if (required.ok !== true) return required;
      const tallyId = checkString(body.tally_id, path + '.tally_id', { max: 80 });
      if (tallyId.ok !== true) return tallyId;
      const countField = type === 'tally' ? 'proposal_count' : 'candidate_count';
      for (const field of [countField, 'ballot_count']) {
        const checked = checkInt(body[field], path + '.' + field);
        if (checked.ok !== true) return checked;
      }
      const quorum = checkBool(body.quorum_met, path + '.quorum_met');
      if (quorum.ok !== true) return quorum;
      const winnerField = type === 'tally' ? 'winner_proposal_id' : 'winner_candidate_id';
      if (body[winnerField] !== null) {
        const winner = checkString(body[winnerField], path + '.' + winnerField, { max: 80 });
        if (winner.ok !== true) return winner;
      }
      const ranking = checkRanking(body.ranking, path + '.ranking', type === 'tally' ? 'proposal_id' : 'candidate_id');
      if (ranking.ok !== true) return ranking;
      for (const field of ['tally_sha256', 'state_sha256']) {
        const checked = checkHash(body[field], path + '.' + field);
        if (checked.ok !== true) return checked;
      }
      return { ok: true };
    }
    case 'refine_open': {
      const required = checkRequired(body, ['base_proposal_ids', 'candidate_ids', 'scoring_deadline_at', 'policy_sha256'], path);
      if (required.ok !== true) return required;
      for (const field of ['base_proposal_ids', 'candidate_ids']) {
        const checked = checkIdArray(body[field], path + '.' + field, 64);
        if (checked.ok !== true) return checked;
      }
      const deadline = checkInt(body.scoring_deadline_at, path + '.scoring_deadline_at', { max: Number.MAX_SAFE_INTEGER });
      if (deadline.ok !== true) return deadline;
      const policy = checkHash(body.policy_sha256, path + '.policy_sha256');
      if (policy.ok !== true) return policy;
      return { ok: true };
    }
    case 'round_state_manifest': {
      const required = checkRequired(body, ['round_status', 'stage', 'proposal_set_sha256', 'proposal_ids', 'ballot_counts', 'final_plan_sha256', 'tally_sha256', 'state_sha256', 'offset'], path);
      if (required.ok !== true) return required;
      for (const field of ['round_status', 'stage']) {
        const checked = checkString(body[field], path + '.' + field, { max: 32 });
        if (checked.ok !== true) return checked;
      }
      const ids = checkIdArray(body.proposal_ids, path + '.proposal_ids', 64);
      if (ids.ok !== true) return ids;
      const counts = checkCounts(body.ballot_counts, path + '.ballot_counts');
      if (counts.ok !== true) return counts;
      // v3.9.8: `final_plan_sha256` joins the manifest so a subscriber can verify the projection it
      // is told about instead of adopting the relay's word for it.
      for (const field of ['proposal_set_sha256', 'final_plan_sha256', 'state_sha256']) {
        const checked = checkHash(body[field], path + '.' + field);
        if (checked.ok !== true) return checked;
      }
      // A round that has not been tallied has no tally hash; null is a value here, not a missing field.
      if (body.tally_sha256 !== null) {
        const tally = checkHash(body.tally_sha256, path + '.tally_sha256');
        if (tally.ok !== true) return tally;
      }
      const offset = checkInt(body.offset, path + '.offset');
      if (offset.ok !== true) return offset;
      return { ok: true };
    }
    case 'report_manifest': {
      const required = checkRequired(body, ['report_id', 'step_id', 'status', 'percent', 'counts', 'error_codes', 'summary_sha256', 'summary_ref'], path);
      if (required.ok !== true) return required;
      for (const field of ['report_id', 'step_id']) {
        const checked = checkString(body[field], path + '.' + field, { max: 80 });
        if (checked.ok !== true) return checked;
      }
      const status = checkString(body.status, path + '.status', { max: 32 });
      if (status.ok !== true) return status;
      const percent = checkInt(body.percent, path + '.percent', { min: 0, max: 100 });
      if (percent.ok !== true) return percent;
      const counts = checkCounts(body.counts, path + '.counts');
      if (counts.ok !== true) return counts;
      const errors = checkErrorCodes(body.error_codes, path + '.error_codes');
      if (errors.ok !== true) return errors;
      const hash = checkHash(body.summary_sha256, path + '.summary_sha256');
      if (hash.ok !== true) return hash;
      const ref = checkInt(body.summary_ref, path + '.summary_ref', { min: 0, max: 7 });
      if (ref.ok !== true) return ref;
      return { ok: true };
    }
    case 'report_ack': {
      const required = checkRequired(body, ['report_id', 'ack', 'offset'], path);
      if (required.ok !== true) return required;
      const report = checkString(body.report_id, path + '.report_id', { max: 80 });
      if (report.ok !== true) return report;
      if (body.ack !== 'received' && body.ack !== 'content_missing') {
        return resultError('JOINT_RELAY_FRAME_INVALID', { field: path + '.ack' });
      }
      const offset = checkInt(body.offset, path + '.offset');
      if (offset.ok !== true) return offset;
      return { ok: true };
    }
    case 'merge_ready': {
      const required = checkRequired(body, ['merge_id', 'approval_id', 'approval_sha256', 'approval_stage', 'approval_expires_at', 'base_commit', 'patch_commit', 'final_plan_sha256', 'final_plan_ref'], path);
      if (required.ok !== true) return required;
      for (const field of ['merge_id', 'approval_id']) {
        const checked = checkString(body[field], path + '.' + field, { max: 80 });
        if (checked.ok !== true) return checked;
      }
      const approval = checkHash(body.approval_sha256, path + '.approval_sha256');
      if (approval.ok !== true) return approval;
      const stage = checkString(body.approval_stage, path + '.approval_stage', { max: 32 });
      if (stage.ok !== true) return stage;
      const expires = checkInt(body.approval_expires_at, path + '.approval_expires_at');
      if (expires.ok !== true) return expires;
      for (const field of ['base_commit', 'patch_commit']) {
        const checked = checkString(body[field], path + '.' + field, { max: 40, pattern: COMMIT_RE });
        if (checked.ok !== true) return checked;
      }
      const plan = checkHash(body.final_plan_sha256, path + '.final_plan_sha256');
      if (plan.ok !== true) return plan;
      const ref = checkInt(body.final_plan_ref, path + '.final_plan_ref', { min: 0, max: 7 });
      if (ref.ok !== true) return ref;
      return { ok: true };
    }
    case 'merge_result': {
      const required = checkRequired(body, ['merge_id', 'approval_sha256', 'status', 'result_commit', 'tests'], path);
      if (required.ok !== true) return required;
      const merge = checkString(body.merge_id, path + '.merge_id', { max: 80 });
      if (merge.ok !== true) return merge;
      const approval = checkHash(body.approval_sha256, path + '.approval_sha256');
      if (approval.ok !== true) return approval;
      if (!MERGE_STATUSES.has(body.status)) return resultError('JOINT_RELAY_FRAME_INVALID', { field: path + '.status' });
      if (body.result_commit !== null) {
        const commit = checkString(body.result_commit, path + '.result_commit', { max: 40, pattern: COMMIT_RE });
        if (commit.ok !== true) return commit;
      }
      const tests = checkExactKeys(body.tests, ['total', 'passed', 'failed', 'skipped'], path + '.tests');
      if (tests.ok !== true) return tests;
      for (const field of ['total', 'passed', 'failed', 'skipped']) {
        const checked = checkInt(body.tests[field], path + '.tests.' + field);
        if (checked.ok !== true) return checked;
      }
      if ('error_code' in body) {
        const error = checkErrorCode(body.error_code, path + '.error_code');
        if (error.ok !== true) return error;
      }
      if ('artifact_hashes' in body) {
        const hashes = checkHashArray(body.artifact_hashes, path + '.artifact_hashes', 16);
        if (hashes.ok !== true) return hashes;
      }
      return { ok: true };
    }
    case 'close': {
      const required = checkRequired(body, ['status', 'winner_proposal_id', 'final_plan_sha256', 'final_plan_ref', 'state_sha256', 'missing_machines'], path);
      if (required.ok !== true) return required;
      const status = checkString(body.status, path + '.status', { max: 32 });
      if (status.ok !== true) return status;
      if (body.winner_proposal_id !== null) {
        const winner = checkString(body.winner_proposal_id, path + '.winner_proposal_id', { max: 80 });
        if (winner.ok !== true) return winner;
      }
      for (const field of ['final_plan_sha256', 'state_sha256']) {
        const checked = checkHash(body[field], path + '.' + field);
        if (checked.ok !== true) return checked;
      }
      const ref = checkInt(body.final_plan_ref, path + '.final_plan_ref', { min: 0, max: 7 });
      if (ref.ok !== true) return ref;
      const missing = checkMachineArray(body.missing_machines, path + '.missing_machines', 16);
      if (missing.ok !== true) return missing;
      if ('error_code' in body) {
        const error = checkErrorCode(body.error_code, path + '.error_code');
        if (error.ok !== true) return error;
      }
      return { ok: true };
    }
    case 'heartbeat': {
      const required = checkRequired(body, ['transport_state', 'stage', 'offset', 'lease_ms'], path);
      if (required.ok !== true) return required;
      for (const field of ['transport_state', 'stage']) {
        const checked = checkString(body[field], path + '.' + field, { max: 32 });
        if (checked.ok !== true) return checked;
      }
      for (const field of ['offset', 'lease_ms']) {
        const checked = checkInt(body[field], path + '.' + field);
        if (checked.ok !== true) return checked;
      }
      return { ok: true };
    }
    case 'abort': {
      const required = checkRequired(body, ['reason_code'], path);
      if (required.ok !== true) return required;
      const reason = checkString(body.reason_code, path + '.reason_code', { max: 64 });
      if (reason.ok !== true) return reason;
      if ('error_code' in body) {
        const error = checkErrorCode(body.error_code, path + '.error_code');
        if (error.ok !== true) return error;
      }
      if ('at_offset' in body) {
        const offset = checkInt(body.at_offset, path + '.at_offset');
        if (offset.ok !== true) return offset;
      }
      return { ok: true };
    }
    default:
      return resultError('JOINT_RELAY_FRAME_INVALID', { field: 'type' });
  }
}

function validateRefIndexes(body, refs, frame) {
  const type = frame.type;
  if (type === 'proposal_manifest' && body.ref >= refs.length) {
    return resultError('JOINT_RELAY_REF_INVALID', { field: 'body.ref' });
  }
  if (type === 'proposal_sync_page') {
    const items = Array.isArray(body.items) ? body.items : [];
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      const field = 'body.items[' + i + '].ref';
      if (!isObject(item) || !Number.isSafeInteger(item.ref) || item.ref < 0 || item.ref >= refs.length) {
        return resultError('JOINT_RELAY_REF_INVALID', { field });
      }
      // The blob a page points at must live in the ref of the machine the item names as author.
      if (refOwner(refs[item.ref]?.ref, frame.round_id) !== item.author_machine_id) {
        return resultError('JOINT_RELAY_REF_INVALID', { field, expected_owner: item.author_machine_id });
      }
    }
  }
  if ((type === 'ballot' || type === 'refine_ballot') && 'rationale_ref' in body && body.rationale_ref >= refs.length) {
    return resultError('JOINT_RELAY_REF_INVALID', { field: 'body.rationale_ref' });
  }
  if (type === 'report_manifest' && body.summary_ref >= refs.length) {
    return resultError('JOINT_RELAY_REF_INVALID', { field: 'body.summary_ref' });
  }
  if (type === 'merge_ready' && body.final_plan_ref >= refs.length) {
    return resultError('JOINT_RELAY_REF_INVALID', { field: 'body.final_plan_ref' });
  }
  if (type === 'close' && body.final_plan_ref !== null && body.final_plan_ref >= refs.length) {
    return resultError('JOINT_RELAY_REF_INVALID', { field: 'body.final_plan_ref' });
  }
  return { ok: true };
}

/**
 * Validate a frame's shape and content rules. It does not verify the signature; call
 * {@link verifyRelayFrame} with the registered public key for that.
 *
 * @param {object} frame
 * @param {{maxFrameBytes?: number}} [options]
 * @returns {{ok:true}|{ok:false,code:string,detail:object}}
 */
export function validateRelayFrame(frame, { maxFrameBytes = JOINT_RELAY_MAX_FRAME_BYTES } = {}) {
  if (!isObject(frame)) return resultError('JOINT_RELAY_FRAME_INVALID', { field: 'frame' });
  for (const key of Object.keys(frame)) {
    if (!TOP_KEYS.has(key)) return resultError('JOINT_RELAY_FIELD_FORBIDDEN', { field: key });
  }
  const required = checkRequired(frame, [
    'v', 'kind', 'frame_id', 'round_id', 'type', 'from', 'to', 'seq', 'ts', 'ttl_ms', 'body',
    'prev_sha256', 'sig',
  ], 'frame');
  if (required.ok !== true) return required;
  if (frame.v !== JOINT_RELAY_FRAME_VERSION) return resultError('JOINT_RELAY_VERSION_UNSUPPORTED', { field: 'v' });
  if (frame.kind !== JOINT_RELAY_KIND) return resultError('JOINT_RELAY_FRAME_INVALID', { field: 'kind' });
  const frameIdCheck = checkString(frame.frame_id, 'frame_id', { max: 20, pattern: FRAME_ID_RE });
  if (frameIdCheck.ok !== true) return frameIdCheck;
  const roundId = checkString(frame.round_id, 'round_id', { max: 70, pattern: ROUND_RE });
  if (roundId.ok !== true) return roundId;
  if (!JOINT_RELAY_FRAME_TYPES.includes(frame.type)) return resultError('JOINT_RELAY_FRAME_INVALID', { field: 'type' });
  const from = checkMachineId(frame.from, 'from');
  if (from.ok !== true) return from;
  if (frame.to !== '*' && checkMachineId(frame.to, 'to').ok !== true) return resultError('JOINT_RELAY_FRAME_INVALID', { field: 'to' });
  const seq = checkInt(frame.seq, 'seq', { min: 1, max: JOINT_RELAY_MAX_SEQ });
  if (seq.ok !== true) return seq;
  const ts = checkInt(frame.ts, 'ts', { min: 1, max: Number.MAX_SAFE_INTEGER });
  if (ts.ok !== true) return ts;
  const ttl = checkInt(frame.ttl_ms, 'ttl_ms', { min: 1, max: JOINT_RELAY_MAX_TTL_MS });
  if (ttl.ok !== true) return ttl;
  if (frame.prev_sha256 !== null) {
    const prev = checkHash(frame.prev_sha256, 'prev_sha256');
    if (prev.ok !== true) return prev;
  }
  if (!isObject(frame.body)) return resultError('JOINT_RELAY_FRAME_INVALID', { field: 'body' });
  const bodyBytes = byteLength(frame.body);
  if (bodyBytes > JOINT_RELAY_MAX_BODY_BYTES) {
    return resultError('JOINT_RELAY_FIELD_LIMIT', { field: 'body', limit_bytes: JOINT_RELAY_MAX_BODY_BYTES });
  }
  if (!checkDepth(frame.body)) return resultError('JOINT_RELAY_FIELD_LIMIT', { field: 'body', max_depth: JOINT_RELAY_MAX_DEPTH });
  const refs = frame.refs ?? [];
  const refsCheck = checkRefs(refs, frame);
  if (refsCheck.ok !== true) return refsCheck;
  const sig = checkSig(frame.sig);
  if (sig.ok !== true) return sig;
  const forbidden = walkForbidden(frame.body, 'body');
  if (forbidden.ok !== true) return forbidden;
  const bodyCheck = validateBody(frame.type, frame.body);
  if (bodyCheck.ok !== true) return bodyCheck;
  const indexCheck = validateRefIndexes(frame.body, refs, frame);
  if (indexCheck.ok !== true) return indexCheck;
  const bytes = byteLength(frame);
  if (bytes > maxFrameBytes) {
    return resultError('JOINT_RELAY_FRAME_TOO_LARGE', { limit_bytes: maxFrameBytes, bytes });
  }
  return { ok: true };
}

/** Canonical bytes for the frame hash; `frame_id` and `sig` are deliberately excluded. */
export function canonicalFrame(frame) {
  const { frame_id: _frameId, sig: _sig, ...rest } = frame;
  return canonicalJson(rest);
}

export function frameSha256(frame) {
  return createHash('sha256').update(canonicalFrame(frame), 'utf8').digest('hex');
}

export function frameIdFor(frame) {
  return 'jf_' + frameSha256(frame).slice(0, 16);
}

export function signRelayFrame(frame, privateKey, keyId) {
  const sha = frameSha256(frame);
  const value = sign(null, Buffer.from(sha, 'utf8'), privateKey).toString('base64url');
  const next = {
    ...frame,
    frame_id: 'jf_' + sha.slice(0, 16),
    sig: { alg: 'ed25519', key_id: String(keyId), value },
  };
  return next;
}

export function verifyRelayFrame(frame, publicKeyBase64) {
  if (!isObject(frame) || !isObject(frame.sig) || frame.sig.alg !== 'ed25519') return false;
  if (frame.frame_id !== frameIdFor(frame)) return false;
  const key = publicKeyFromBase64(publicKeyBase64);
  if (key === null) return false;
  try {
    return verify(
      null,
      Buffer.from(frameSha256(frame), 'utf8'),
      key,
      Buffer.from(String(frame.sig.value ?? ''), 'base64url'),
    );
  } catch {
    return false;
  }
}

/**
 * Build and (when a signer is supplied) sign one relay frame.
 *
 * The frame is validated before it is returned; a caller never gets a shape the relay would
 * reject for a reason it could have caught locally.
 *
 * @param {{round_id:string,from:string,type:string,seq:number,body:object,refs?:object[],prev_sha256?:string|null,now?:number,ttl_ms?:number,to?:string,signer?:{privateKey:import('node:crypto').KeyObject,keyId:string}|null}} input
 */
export function buildRelayFrame(input) {
  const {
    round_id: roundId,
    from,
    type,
    seq,
    body,
    refs = [],
    prev_sha256: prevSha = null,
    now = Date.now(),
    ttl_ms: ttlMs = JOINT_RELAY_DEFAULT_TTL_MS,
    to = '*',
    signer = null,
  } = input ?? {};
  let frame = {
    v: JOINT_RELAY_FRAME_VERSION,
    kind: JOINT_RELAY_KIND,
    frame_id: 'jf_0000000000000000',
    round_id: roundId,
    type,
    from,
    to,
    seq,
    ts: now,
    ttl_ms: ttlMs,
    body,
    refs,
    prev_sha256: prevSha,
    sig: { alg: 'ed25519', key_id: String(from ?? ''), value: 'A' },
  };
  frame = { ...frame, frame_id: frameIdFor(frame) };
  if (signer !== null) frame = signRelayFrame(frame, signer.privateKey, signer.keyId ?? from);
  const checked = validateRelayFrame(frame);
  if (checked.ok !== true) return checked;
  return { ok: true, frame, bytes: byteLength(frame) };
}

export function parseRelayFrame(payload) {
  let parsed;
  try {
    const text = Buffer.isBuffer(payload) ? payload.toString('utf8') : String(payload ?? '');
    parsed = JSON.parse(text);
  } catch {
    return resultError('JOINT_RELAY_FRAME_NOT_JSON', {});
  }
  const checked = validateRelayFrame(parsed);
  if (checked.ok !== true) return checked;
  return { ok: true, frame: parsed };
}
