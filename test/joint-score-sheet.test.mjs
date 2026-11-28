import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { persistScoreSheet, validateScoreSheet } from '../scripts/joint-score-sheet.mjs';

const base = {
  score_sheet_version: 1,
  rubric_version: 'joint-score-v1',
  round_id: 'jr_0123456789abcdef0123456789abcdef',
  machine_id: 'm1',
  stage: 'initial',
  proposal_set_sha256: 'a'.repeat(64),
  judge: { kind: 'agent', id: 'judge-1' },
  scores: {
    p1: 88,
    p2: { total: 79, dimensions: { correctness: 80, feasibility: 75 }, rationale: 'cheaper path' },
  },
};

test('normalizes a valid sheet and hashes the ballot material with rubric_version', () => {
  const result = validateScoreSheet(base);
  assert.equal(result.ok, true);
  assert.equal(result.proposal_count, 2);
  assert.deepEqual(result.scores.p1, { total: 88, dimensions: {}, rationale: null });
  assert.deepEqual(result.scores.p2, { total: 79, dimensions: { correctness: 80, feasibility: 75 }, rationale: 'cheaper path' });
  assert.match(result.score_sheet_key, /^[0-9a-f]{64}$/);
  assert.equal(result.rubric_version, 'joint-score-v1');
});

test('a different rubric version produces a different key', () => {
  const a = validateScoreSheet(base);
  const b = validateScoreSheet({ ...base, rubric_version: 'joint-score-v2' });
  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
  assert.notEqual(a.score_sheet_key, b.score_sheet_key);
});

test('refuses a missing or malformed rubric_version', () => {
  const missing = validateScoreSheet({ ...base, rubric_version: undefined });
  assert.equal(missing.ok, false);
  assert.equal(missing.code, 'SCORE_SHEET_RUBRIC_VERSION_INVALID');
  const bad = validateScoreSheet({ ...base, rubric_version: 'V1' });
  assert.equal(bad.ok, false);
  assert.equal(bad.code, 'SCORE_SHEET_RUBRIC_VERSION_INVALID');
});

test('refuses an unknown score dimension instead of dropping it', () => {
  const result = validateScoreSheet({ ...base, scores: { p1: { total: 80, dimensions: { speed: 90 } } } });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'SCORE_DIMENSION_UNKNOWN');
  assert.equal(result.detail.dimension, 'speed');
});

test('refuses an out-of-range total', () => {
  const result = validateScoreSheet({ ...base, scores: { p1: 101 } });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'SCORE_OUT_OF_RANGE');
  assert.equal(result.detail.proposal_id, 'p1');
});

test('refuses a sheet for another round', () => {
  const result = validateScoreSheet(base, { expectRound: 'jr_other' });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'SCORE_SHEET_ROUND_MISMATCH');
  assert.equal(result.detail.expected, 'jr_other');
});

test('requires at least one score', () => {
  const result = validateScoreSheet({ ...base, scores: {} });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'SCORE_SHEET_SCORES_INVALID');
});

test('refuses a sheet for another rubric', () => {
  const result = validateScoreSheet(base, { expectRubricVersion: 'joint-score-v2' });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'SCORE_SHEET_RUBRIC_VERSION_MISMATCH');
  assert.equal(result.detail.actual, 'joint-score-v1');
});

test('persists under round/machine/key and reuses the same key file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'w2m-score-sheet-'));
  try {
    const first = persistScoreSheet({ stateDir: dir, sheet: base });
    assert.equal(first.ok, true);
    assert.equal(first.score_sheet_key, validateScoreSheet(base).score_sheet_key);
    assert.equal(first.persisted.reused, false);
    assert.match(first.persisted.file, new RegExp(`${first.score_sheet_key}\\.json$`));
    const second = persistScoreSheet({ stateDir: dir, sheet: base });
    assert.equal(second.ok, true);
    assert.equal(second.persisted.reused, true);
    assert.equal(second.persisted.file, first.persisted.file);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('refuses an unsafe round id before creating a directory', () => {
  const dir = mkdtempSync(join(tmpdir(), 'w2m-score-sheet-'));
  try {
    const result = persistScoreSheet({ stateDir: dir, sheet: { ...base, round_id: '../escape' } });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'SCORE_SHEET_ROUND_ID_UNSAFE');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
