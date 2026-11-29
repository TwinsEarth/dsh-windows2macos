/**
 * 评分表契约与本地持久化（v3.8.3 P0.5）。
 *
 * 评分 Agent 不是工具面一等公民：它在本机写一份 JSON 文件，CLI/上层 Agent 校验后
 * 用 `score_sheet_key` 作为 append-only ledger 的引用键。这里不做 relay RPC，也不读
 * 远端路径；持久化目录由本机 stateDir 决定。
 *
 * key 的哈希域刻意不含 `score_sheet_key` 自身，否则键无法被计算；`rubric_version`
 * 必须进入哈希域，换 rubric 必须换键，不能让“同分不同尺”的评分表共用一个 id。
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const DEFAULT_RUBRIC_VERSION = 'joint-score-v1';
export const RUBRIC_VERSION_PATTERN = /^[a-z0-9][a-z0-9._-]{0,39}$/;
export const SCORE_SHEET_VERSION = 1;

const DIMENSIONS = new Set([
  'correctness',
  'feasibility',
  'coverage',
  'risk',
  'cost',
  // 3.8.3 refine four-dimension rubric.
  'completeness',
  'maintainability',
  'platform_fit',
]);
const FIELDS = new Set(['total', 'dimensions', 'rationale']);
const HEX64 = /^[0-9a-f]{64}$/;
const SAFE_ID = /^[A-Za-z0-9._-]{1,80}$/;

function fail(code, detail = null) {
  return { ok: false, code, detail };
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function checkScore(proposalId, value) {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 0 || value > 100) return fail('SCORE_OUT_OF_RANGE', { proposal_id: proposalId });
    return { ok: true, score: { total: Math.round(value * 100) / 100, dimensions: {}, rationale: null } };
  }
  if (!isPlainObject(value)) return fail('SCORE_SHAPE_INVALID', { proposal_id: proposalId });
  for (const key of Object.keys(value)) {
    if (!FIELDS.has(key)) return fail('SCORE_FIELD_UNKNOWN', { proposal_id: proposalId, field: key });
  }
  if (typeof value.total !== 'number' || !Number.isFinite(value.total) || value.total < 0 || value.total > 100) {
    return fail('SCORE_TOTAL_INVALID', { proposal_id: proposalId });
  }
  const dimensions = {};
  if (value.dimensions !== undefined) {
    if (!isPlainObject(value.dimensions)) return fail('SCORE_DIMENSIONS_INVALID', { proposal_id: proposalId });
    for (const [dimension, score] of Object.entries(value.dimensions)) {
      if (!DIMENSIONS.has(dimension)) return fail('SCORE_DIMENSION_UNKNOWN', { proposal_id: proposalId, dimension });
      if (typeof score !== 'number' || !Number.isFinite(score) || score < 0 || score > 100) {
        return fail('SCORE_DIMENSION_INVALID', { proposal_id: proposalId, dimension });
      }
      dimensions[dimension] = Math.round(score * 100) / 100;
    }
  }
  if (value.rationale !== undefined && value.rationale !== null) {
    if (typeof value.rationale !== 'string' || value.rationale.length > 500) {
      return fail('SCORE_RATIONALE_INVALID', { proposal_id: proposalId });
    }
  }
  return {
    ok: true,
    score: {
      total: Math.round(value.total * 100) / 100,
      dimensions,
      rationale: typeof value.rationale === 'string' ? value.rationale : null,
    },
  };
}

function canonicalBallot(sheet, scores) {
  return JSON.stringify({
    version: SCORE_SHEET_VERSION,
    rubric_version: sheet.rubric_version,
    round_id: sheet.round_id,
    machine_id: sheet.machine_id,
    stage: sheet.stage,
    proposal_set_sha256: sheet.proposal_set_sha256 ?? null,
    scores,
  });
}

export function scoreSheetKeyOf(sheet, scores = sheet.scores) {
  return createHash('sha256').update(canonicalBallot(sheet, scores)).digest('hex');
}

export function validateScoreSheet(sheet, { expectRound = null, expectRubricVersion = null } = {}) {
  if (!isPlainObject(sheet)) return fail('SCORE_SHEET_INVALID', 'top-level must be an object');
  if (sheet.score_sheet_version !== SCORE_SHEET_VERSION) return fail('SCORE_SHEET_VERSION_UNSUPPORTED', { version: sheet.score_sheet_version });
  if (typeof sheet.rubric_version !== 'string' || !RUBRIC_VERSION_PATTERN.test(sheet.rubric_version)) {
    return fail('SCORE_SHEET_RUBRIC_VERSION_INVALID', { rubric_version: sheet.rubric_version ?? null });
  }
  if (expectRubricVersion !== null && sheet.rubric_version !== expectRubricVersion) {
    return fail('SCORE_SHEET_RUBRIC_VERSION_MISMATCH', { expected: expectRubricVersion, actual: sheet.rubric_version });
  }
  if (typeof sheet.round_id !== 'string' || sheet.round_id.trim() === '') return fail('SCORE_SHEET_ROUND_MISSING');
  if (expectRound !== null && sheet.round_id !== expectRound) {
    return fail('SCORE_SHEET_ROUND_MISMATCH', { expected: expectRound, actual: sheet.round_id });
  }
  if (typeof sheet.machine_id !== 'string' || sheet.machine_id.trim() === '') return fail('SCORE_SHEET_MACHINE_MISSING');
  if (sheet.stage !== 'initial' && sheet.stage !== 'refine') return fail('SCORE_SHEET_STAGE_INVALID', { stage: sheet.stage });
  if (sheet.proposal_set_sha256 !== undefined && sheet.proposal_set_sha256 !== null
    && !HEX64.test(String(sheet.proposal_set_sha256))) {
    return fail('SCORE_SHEET_PROPOSAL_SET_INVALID');
  }
  if (sheet.judge !== undefined) {
    if (!isPlainObject(sheet.judge)) return fail('SCORE_SHEET_JUDGE_INVALID');
    if (sheet.judge.kind !== 'agent' && sheet.judge.kind !== 'human') return fail('SCORE_SHEET_JUDGE_KIND_INVALID');
    if (typeof sheet.judge.id !== 'string' || sheet.judge.id.trim() === '') return fail('SCORE_SHEET_JUDGE_ID_MISSING');
  }
  if (!isPlainObject(sheet.scores) || Object.keys(sheet.scores).length === 0) return fail('SCORE_SHEET_SCORES_INVALID');

  const scores = {};
  for (const [proposalId, value] of Object.entries(sheet.scores)) {
    if (typeof proposalId !== 'string' || proposalId.trim() === '') return fail('SCORE_PROPOSAL_ID_INVALID');
    const checked = checkScore(proposalId, value);
    if (checked.ok !== true) return checked;
    scores[proposalId] = checked.score;
  }
  const scoreSheetKey = scoreSheetKeyOf(sheet, scores);
  if (sheet.score_sheet_key !== undefined && sheet.score_sheet_key !== null) {
    if (!HEX64.test(String(sheet.score_sheet_key))) return fail('SCORE_SHEET_KEY_INVALID');
    if (sheet.score_sheet_key !== scoreSheetKey) {
      return fail('SCORE_SHEET_KEY_MISMATCH', { expected: scoreSheetKey, actual: sheet.score_sheet_key });
    }
  }
  const normalizedSheet = {
    score_sheet_version: SCORE_SHEET_VERSION,
    rubric_version: sheet.rubric_version,
    round_id: sheet.round_id,
    machine_id: sheet.machine_id,
    stage: sheet.stage,
    ...(sheet.proposal_set_sha256 === undefined || sheet.proposal_set_sha256 === null
      ? {}
      : { proposal_set_sha256: sheet.proposal_set_sha256 }),
    ...(sheet.judge === undefined
      ? {}
      : { judge: { kind: sheet.judge.kind, id: sheet.judge.id } }),
    scores,
    score_sheet_key: scoreSheetKey,
  };
  return {
    ok: true,
    score_sheet_key: scoreSheetKey,
    rubric_version: sheet.rubric_version,
    round_id: sheet.round_id,
    machine_id: sheet.machine_id,
    stage: sheet.stage,
    proposal_count: Object.keys(scores).length,
    scores,
    normalized_sheet: normalizedSheet,
    scores_json: JSON.stringify(scores),
  };
}

export function scoreSheetStoragePath({ stateDir, roundId, machineId, scoreSheetKey }) {
  if (typeof stateDir !== 'string' || stateDir.trim() === '') return fail('SCORE_SHEET_STATE_DIR_MISSING');
  if (!SAFE_ID.test(String(roundId ?? ''))) return fail('SCORE_SHEET_ROUND_ID_UNSAFE');
  if (!SAFE_ID.test(String(machineId ?? ''))) return fail('SCORE_SHEET_MACHINE_ID_UNSAFE');
  if (!HEX64.test(String(scoreSheetKey ?? ''))) return fail('SCORE_SHEET_KEY_INVALID');
  return {
    ok: true,
    dir: join(stateDir, 'joint-scoring', roundId, machineId),
    file: join(stateDir, 'joint-scoring', roundId, machineId, `${scoreSheetKey}.json`),
  };
}

/**
 * Persist a validated sheet under `<stateDir>/joint-scoring/<round>/<machine>/<key>.json`.
 * Write is atomic: a crash leaves the previous key file or none, never a truncated JSON.
 */
export function persistScoreSheet({ stateDir, sheet, expectRound = null, expectRubricVersion = null } = {}) {
  const validated = validateScoreSheet(sheet, { expectRound, expectRubricVersion });
  if (validated.ok !== true) return validated;
  const target = scoreSheetStoragePath({
    stateDir,
    roundId: validated.round_id,
    machineId: validated.machine_id,
    scoreSheetKey: validated.score_sheet_key,
  });
  if (target.ok !== true) return target;
  mkdirSync(target.dir, { recursive: true, mode: 0o700 });
  const existed = existsSync(target.file);
  if (!existed) {
    const tmp = `${target.file}.tmp-${process.pid}-${Date.now()}`;
    writeFileSync(tmp, `${JSON.stringify(validated.normalized_sheet, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, target.file);
  }
  return {
    ok: true,
    score_sheet_key: validated.score_sheet_key,
    rubric_version: validated.rubric_version,
    persisted: { file: target.file, reused: existed },
  };
}

export function readPersistedScoreSheet(file) {
  let raw;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    return fail('SCORE_SHEET_UNREADABLE', error.message);
  }
  return validateScoreSheet(raw);
}
