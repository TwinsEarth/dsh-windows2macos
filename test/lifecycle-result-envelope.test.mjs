/**
 * v3.9.3 red-line: the executor-side result envelope must already be a control-plane envelope
 * before it reaches the relay. The relay default-enforces `guardResultEnvelope`; a body field that
 * still carries command argv, output heads/tails, untracked files, diff stats, a blob pointer or an
 * output mode is answered 422 and the result is held in the spool.
 *
 * These tests pin the assembled envelope shape the lifecycle `deliver` phase produces:
 *  - a clean control envelope (status, exit code, hashes, byte counts, optional ArtifactRef) passes;
 *  - every relay-explicit forbidden field is refused before a second hop;
 *  - the local memory outcome reports only a write verdict, never the local file name/path.
 *
 * Run: `node --test --test-force-exit --test-concurrency=1 test/lifecycle-result-envelope.test.mjs`
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { guardResultEnvelope } from '../src/relay/redline-guard.mjs';

const HEX64 = 'a'.repeat(64);

/** Mirror of the plain-replicate envelope the deliver phase assembles in `lifecycle/deliver.mjs`. */
function cleanEnvelope(overrides = {}) {
  return {
    envelope_version: '1.0',
    authorization: null,
    workspace: null,
    task_id: '01J-TEST',
    attempt: 1,
    dedupe_key: 'dk-test',
    machine_id: 'm-1',
    machine_name: 'state1',
    platform: 'windows',
    caps: { python: '3.13.18' },
    index: 0,
    index_total: 1,
    mode: 'replicate',
    cwd_rel: '.',
    base_commit: '',
    base_tree: null,
    pre_tree_fingerprint: null,
    post_tree_fingerprint: null,
    fingerprint_algo: 'tree-v1',
    fingerprint_error: null,
    head_commit: null,
    dirty_before: false,
    command_hash: HEX64,
    shell_id: 'direct-exec',
    started_at: new Date().toISOString(),
    ended_at: new Date().toISOString(),
    duration_ms: 12,
    exit_code: 0,
    status: 'ok',
    refusal_reason: null,
    stdout_sha256: HEX64,
    stdout_bytes: 12,
    stderr_sha256: HEX64,
    stderr_bytes: 0,
    warnings: [],
    stdout_normalized_sha256: HEX64,
    toolchain: null,
    transport: 'relay',
    p2p: {
      mode: 'auto',
      offer_path: 'relay',
      encrypted: false,
      rtt_ms: null,
      peer: null,
      session: null,
      mapping: null,
    },
    memory: { written: true, rotated: false },
    signature: { alg: 'ed25519', value: 'Y29udHJvbC1wbGFuZS1zaWduYXR1cmU', public_key: 'cHVibGljLWtleS1iYXNlNjQ', ts: new Date().toISOString() },
    ...overrides,
  };
}

const FORBIDDEN_EXPLICIT = [
  'stdout_head', 'stdout_tail', 'stderr_head', 'stderr_tail',
  'command_argv', 'untracked', 'diff_numstat',
  'blob_sha256', 'blob_url', 'output_mode',
];

describe('executor result envelope against the relay red-line guard', () => {
  it('accepts a clean control-plane envelope', () => {
    const result = guardResultEnvelope(cleanEnvelope());
    assert.equal(result.ok, true, JSON.stringify(result.body ?? result));
  });

  for (const field of FORBIDDEN_EXPLICIT) {
    it(`refuses a relay-forbidden field: ${field}`, () => {
      const body = cleanEnvelope({ [field]: field === 'command_argv' ? ['node', '-e', 'x'] : 'SECRET' });
      const result = guardResultEnvelope(body);
      assert.equal(result.status, 422);
      assert.equal(result.body.ok, false);
      assert.equal(result.body.error.code, 'DATA_PLANE_FORBIDDEN');
      const detail = result.body.detail;
      const present = (detail.fields ?? []).includes(field) || (detail.paths ?? []).includes(field);
      assert.ok(present, `expected ${field} in refusal detail ${JSON.stringify(detail)}`);
    });
  }

  it('does not leak the local memory file name into the envelope', () => {
    const withFile = cleanEnvelope({ memory: { written: true, file: 'memory.jsonl', rotated: false } });
    const refused = guardResultEnvelope(withFile);
    assert.equal(refused.status, 422);
    assert.equal(refused.body.ok, false);
    assert.equal(refused.body.error.code, 'DATA_PLANE_FORBIDDEN');
    assert.ok(refused.body.detail.paths.includes('memory.file'));

    const clean = guardResultEnvelope(cleanEnvelope());
    assert.equal(clean.ok, true);
  });

  it('keeps only hashes, counts and a reference where the body lives', () => {
    const env = cleanEnvelope();
    const serialized = JSON.stringify(env);
    for (const field of FORBIDDEN_EXPLICIT) {
      assert.equal(serialized.includes(`"${field}"`), false, `clean envelope must not carry ${field}`);
    }
    assert.equal(typeof env.stdout_sha256, 'string');
    assert.equal(typeof env.stdout_bytes, 'number');
    assert.equal(typeof env.stderr_sha256, 'string');
    assert.equal(typeof env.stderr_bytes, 'number');
  });
});
