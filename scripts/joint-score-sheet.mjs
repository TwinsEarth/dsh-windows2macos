#!/usr/bin/env node
/**
 * 评分表校验/持久化 CLI（v3.8.4 P0.5）。
 *
 * 评分 Agent 不是工具面一等公民：它在本机写一份 JSON 文件；本 CLI 校验文件，
 * 可选持久化到本机 stateDir，并输出 `score_sheet_key` 供 P1 合并记录引用。
 *
 * 用法：
 *   node scripts/joint-score-sheet.mjs <sheet.json>
 *   node scripts/joint-score-sheet.mjs <sheet.json> --format scores
 *   node scripts/joint-score-sheet.mjs <sheet.json> --persist <stateDir>
 *   node scripts/joint-score-sheet.mjs <sheet.json> --expect-round jr_... --expect-rubric joint-score-v1
 */
import { readFileSync } from 'node:fs';
import { persistScoreSheet, validateScoreSheet } from '../src/plugin/fleet-joint/score-sheet.mjs';

export { validateScoreSheet, persistScoreSheet };

function argValue(argv, flag) {
  const index = argv.indexOf(flag);
  return index >= 0 ? argv[index + 1] : null;
}

function main(argv) {
  const file = argv.find((arg) => !arg.startsWith('--'));
  if (typeof file !== 'string') {
    process.stderr.write('usage: node scripts/joint-score-sheet.mjs <sheet.json> [--format scores] [--persist <stateDir>] [--expect-round jr_...] [--expect-rubric <version>]\n');
    return 2;
  }
  let sheet;
  try {
    sheet = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    process.stderr.write(JSON.stringify({ ok: false, code: 'SCORE_SHEET_UNREADABLE', detail: error.message }) + '\n');
    return 2;
  }
  const expectRound = argValue(argv, '--expect-round');
  const expectRubric = argValue(argv, '--expect-rubric');
  const persistDir = argValue(argv, '--persist');
  const validated = validateScoreSheet(sheet, { expectRound, expectRubricVersion: expectRubric });
  if (validated.ok !== true) {
    process.stderr.write(JSON.stringify(validated) + '\n');
    return 1;
  }

  let persisted = null;
  if (typeof persistDir === 'string' && persistDir.trim() !== '') {
    persisted = persistScoreSheet({ stateDir: persistDir, sheet, expectRound, expectRubricVersion: expectRubric });
    if (persisted.ok !== true) {
      process.stderr.write(JSON.stringify(persisted) + '\n');
      return 1;
    }
  }

  if (argv.includes('--format') && argValue(argv, '--format') === 'scores') {
    process.stdout.write(validated.scores_json + '\n');
    return 0;
  }
  process.stdout.write(JSON.stringify({
    ok: true,
    score_sheet_key: validated.score_sheet_key,
    rubric_version: validated.rubric_version,
    round_id: validated.round_id,
    machine_id: validated.machine_id,
    stage: validated.stage,
    proposal_count: validated.proposal_count,
    scores: validated.scores,
    scores_json: validated.scores_json,
    persisted,
  }, null, 2) + '\n');
  return 0;
}

if (process.argv[1]?.endsWith('joint-score-sheet.mjs')) {
  process.exitCode = main(process.argv.slice(2));
}
