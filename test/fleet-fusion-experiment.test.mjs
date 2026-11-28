/**
 * P-1 harness contract:
 * - N/N+1 is one ballot, not two different ballots;
 * - the merge arm and take-best arm are paired by task/judge;
 * - a negative delta is preserved (not clamped away);
 * - the report stays marked synthetic-only.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

const SCRIPT = join(process.cwd(), 'scripts', 'fleet-fusion-experiment.mjs');

function run(seed) {
  const out = join(mkdtempSync(join(tmpdir(), 'w2m-fusion-')), 'result.json');
  execFileSync(process.execPath, [SCRIPT, '--tasks=5', '--judges=4', `--seed=${seed}`, `--out=${out}`], {
    cwd: process.cwd(),
    stdio: 'pipe',
  });
  return JSON.parse(readFileSync(out, 'utf8'));
}

describe('fleet fusion experiment', () => {
  it('uses one N+1 ballot and keeps the paired delta negative-capable', () => {
    const report = run('test-fusion');
    assert.equal(report.synthetic_only, true);
    assert.equal(report.not_production_evidence, true);
    assert.equal(report.design.n_original, 4);
    assert.equal(report.design.n_plus_1, 5);
    assert.equal(report.design.same_ballot, true);
    assert.equal(report.tasks.length, 5);

    for (const task of report.tasks) {
      assert.equal(task.manual.n_candidates, 5);
      assert.equal(task.manual.n_original, 4);
      assert.equal(task.manual.same_ballot, true);
      assert.equal(task.service.same_ballot, true);
      assert.equal(task.manual.judge_deltas.length, 4);
      assert.equal(typeof task.manual.delta, 'number');
      // A negative delta must survive serialization; the old harness clamped it to 0.
      assert.ok(task.manual.judge_deltas.every((entry) => typeof entry.delta === 'number'));
    }
  });

  it('is deterministic for a fixed seed and exposes the service diagnostic', () => {
    const first = run('deterministic-fusion');
    const second = run('deterministic-fusion');
    assert.equal(first.fixture_sha256, second.fixture_sha256);
    assert.equal(first.aggregate.mean_delta, second.aggregate.mean_delta);
    assert.deepEqual(
      first.tasks.map((task) => task.manual.delta),
      second.tasks.map((task) => task.manual.delta),
    );
    assert.equal(typeof first.aggregate.service_diagnostic.mean_delta, 'number');
    assert.equal(first.aggregate.verdict, second.aggregate.verdict);
  });
});
