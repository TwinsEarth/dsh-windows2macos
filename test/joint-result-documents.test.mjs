import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { describe, it } from 'node:test';

import { createArtifactRef } from '../src/util/artifact-ref.mjs';
import { materializeStdoutRef } from '../src/plugin/joint-dev/result-documents.mjs';
import { createFleetJointStore } from '../src/plugin/fleet-joint/store.mjs';
import { createFleetJointService } from '../src/plugin/fleet-joint/service.mjs';

const sha = (text) => createHash('sha256').update(text, 'utf8').digest('hex');
const ROUND = 'jr_' + 'a'.repeat(24);
const objectId = (n) => String(n).padStart(32, '0');
const roundBase = () => ({
  reports: [],
  participants: [{ machine_id: 'm1', name: 'm1' }],
  plan_steps: [],
  abandoned_machines: [],
  proposals: [],
  assignments: {},
  ballots: {},
  final_plan: null,
  refine_audit: null,
  opened_at: 1,
  updated_at: 1,
});

function tempSink() {
  const dir = mkdtempSync(join(tmpdir(), 'w2m-result-docs-'));
  const sink = join(dir, 'sink');
  mkdirSync(sink, { recursive: true });
  return { dir, sink };
}

function put(sink, text, n) {
  const id = objectId(n);
  writeFileSync(join(sink, id + '.json'), text, 'utf8');
  return { object_id: id, sha256: sha(text), bytes: Buffer.byteLength(text, 'utf8') };
}

function refFor({ object, taskId, machineId }) {
  const built = createArtifactRef({
    objectId: object.object_id,
    taskId,
    machineId,
    kind: 'stdout',
    relPath: object.object_id + '.json',
    cipherSha256: object.sha256,
    cipherBytes: object.bytes,
    plainBytes: object.bytes,
  });
  assert.equal(built.ok, true, JSON.stringify(built));
  return built.ref;
}

function execution(taskId, machineId, object) {
  return {
    task_id: taskId,
    results: [
      {
        machine_id: machineId,
        status: 'ok',
        outcome: 'ok',
        exit_code: 0,
        stdout_sha256: object.sha256,
        stdout_bytes: object.bytes,
        stdout_ref: refFor({ object, taskId, machineId }),
      },
    ],
    content_complete: true,
  };
}

function serviceWithRound(round) {
  const dir = mkdtempSync(join(tmpdir(), 'w2m-blend-service-'));
  const store = createFleetJointStore({ stateDir: dir });
  const service = createFleetJointService({ store, machineId: 'm1' });
  const saved = store.saveRound(round);
  assert.equal(saved.ok, true, JSON.stringify(saved));
  return { service, dir };
}

describe('stdout ArtifactRef materialization', () => {
  it('reads the exact body back from the dir sink and verifies sha/bytes', () => {
    const { dir, sink } = tempSink();
    try {
      const object = put(sink, 'HEADER\nALPHA\n', 1);
      const ref = refFor({ object, taskId: 't1', machineId: 'm1' });
      const read = materializeStdoutRef(ref, { sinkRoot: sink });
      assert.equal(read.ok, true, JSON.stringify(read));
      assert.equal(read.text, 'HEADER\nALPHA\n');
      assert.equal(read.sha256, object.sha256);
      assert.equal(read.bytes, object.bytes);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses a body whose bytes no longer match the ref', () => {
    const { dir, sink } = tempSink();
    try {
      const object = put(sink, 'original\n', 2);
      const ref = refFor({ object, taskId: 't1', machineId: 'm1' });
      writeFileSync(join(sink, object.object_id + '.json'), 'tampered\n', 'utf8');
      const read = materializeStdoutRef(ref, { sinkRoot: sink });
      assert.equal(read.ok, false);
      assert.equal(read.code, 'ARTIFACT_SHA_MISMATCH');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses an oversized file from stat before reading it, even when the ref under-reports bytes', () => {
    const { dir, sink } = tempSink();
    try {
      const id = objectId(4);
      writeFileSync(join(sink, id + '.json'), 'x'.repeat(2 * 1024 * 1024), 'utf8');
      const object = { object_id: id, sha256: sha('x'), bytes: 1 };
      const ref = refFor({ object, taskId: 't1', machineId: 'm1' });
      const read = materializeStdoutRef(ref, { sinkRoot: sink, maxBytes: 1024 });
      assert.equal(read.ok, false);
      assert.equal(read.code, 'ARTIFACT_TOO_LARGE');
      assert.equal(read.detail.bytes, 2 * 1024 * 1024);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses an encrypted or non-dir ref instead of pretending to have text', () => {
    const { dir, sink } = tempSink();
    try {
      const object = put(sink, 'x\n', 3);
      const ref = refFor({ object, taskId: 't1', machineId: 'm1' });
      const encrypted = materializeStdoutRef({ ...ref, enc: { alg: 'aes-256-gcm' } }, { sinkRoot: sink });
      assert.equal(encrypted.ok, false);
      assert.equal(encrypted.code, 'ARTIFACT_ENCRYPTED_UNSUPPORTED');
      const git = materializeStdoutRef({ ...ref, sink: { kind: 'lan-git' } }, { sinkRoot: sink });
      assert.equal(git.ok, false);
      assert.equal(git.code, 'ARTIFACT_SINK_UNSUPPORTED');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('fleet-joint whole-document blend from real execution refs', () => {
  it('blends three recorded stdout bodies and saves the full document', () => {
    const { dir: sinkDir, sink } = tempSink();
    const docs = {
      base: put(sink, 'HEADER\nALPHA\nBETA\nGAMMA\nFOOTER\n', 11),
      a: put(sink, 'HEADER\nALPHA-A\nBETA\nGAMMA\nFOOTER\n', 12),
      b: put(sink, 'HEADER\nALPHA\nBETA\nGAMMA-B\nFOOTER\n', 13),
    };
    const round = {
      ...roundBase(),
      round_id: ROUND,
      mode: 'planA',
      status: 'running',
      plan_sha256: 'b'.repeat(64),
      executions: [
        execution('t1', 'm1', docs.base),
        execution('t2', 'm1', docs.a),
        execution('t3', 'm1', docs.b),
      ],
    };
    const { service, dir } = serviceWithRound(round);
    try {
      const blended = service.blendExecutionDocuments({
        roundId: ROUND,
        base: { task_id: 't1', machine_id: 'm1' },
        variants: [
          { task_id: 't2', machine_id: 'm1' },
          { task_id: 't3', machine_id: 'm1' },
        ],
        sinkRoot: sink,
        conflictPolicy: 'fail',
      });
      assert.equal(blended.ok, true, JSON.stringify(blended));
      assert.equal(blended.complete, true);
      assert.equal(blended.merged_text, 'HEADER\nALPHA-A\nBETA\nGAMMA-B\nFOOTER\n');
      assert.equal(blended.saved, true);
      assert.equal(existsSync(blended.path), true);
      assert.equal(readFileSync(blended.path, 'utf8'), blended.merged_text);
      assert.equal(blended.source_refs.length, 3);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(sinkDir, { recursive: true, force: true });
    }
  });

  it('fails closed on a conflict, marks it without saving, then saves only a full resolution', () => {
    const { dir: sinkDir, sink } = tempSink();
    const docs = {
      base: put(sink, 'HEADER\nALPHA\nBETA\nGAMMA\nFOOTER\n', 21),
      a: put(sink, 'HEADER\nALPHA-A\nBETA-A\nGAMMA\nFOOTER\n', 22),
      b: put(sink, 'HEADER\nALPHA\nBETA-B\nGAMMA-B\nFOOTER\n', 23),
    };
    const round = {
      ...roundBase(),
      round_id: ROUND,
      mode: 'planA',
      status: 'running',
      plan_sha256: 'c'.repeat(64),
      executions: [
        execution('t1', 'm1', docs.base),
        execution('t2', 'm1', docs.a),
        execution('t3', 'm1', docs.b),
      ],
    };
    const { service, dir } = serviceWithRound(round);
    try {
      const failed = service.blendExecutionDocuments({
        roundId: ROUND,
        base: { task_id: 't1', machine_id: 'm1' },
        variants: [
          { task_id: 't2', machine_id: 'm1' },
          { task_id: 't3', machine_id: 'm1' },
        ],
        sinkRoot: sink,
        conflictPolicy: 'fail',
      });
      assert.equal(failed.ok, false);
      assert.equal(failed.code, 'BLEND_CONFLICT');
      assert.equal(failed.detail.conflicts[0].base[0], 'BETA');

      const markers = service.blendExecutionDocuments({
        roundId: ROUND,
        base: { task_id: 't1', machine_id: 'm1' },
        variants: [
          { task_id: 't2', machine_id: 'm1' },
          { task_id: 't3', machine_id: 'm1' },
        ],
        sinkRoot: sink,
        conflictPolicy: 'markers',
      });
      assert.equal(markers.ok, true, JSON.stringify(markers));
      assert.equal(markers.complete, false);
      assert.equal(markers.saved, false);
      assert.match(markers.merged_text, /<<<<<<< base/);

      const resolved = service.blendExecutionDocuments({
        roundId: ROUND,
        base: { task_id: 't1', machine_id: 'm1' },
        variants: [
          { task_id: 't2', machine_id: 'm1' },
          { task_id: 't3', machine_id: 'm1' },
        ],
        sinkRoot: sink,
        conflictPolicy: 'markers',
        resolutions: { cf_0001: { variant_id: 't2' } },
      });
      assert.equal(resolved.ok, true, JSON.stringify(resolved));
      assert.equal(resolved.complete, true);
      assert.equal(resolved.merged_text, 'HEADER\nALPHA-A\nBETA-A\nGAMMA-B\nFOOTER\n');
      assert.equal(existsSync(resolved.path), true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(sinkDir, { recursive: true, force: true });
    }
  });

  it('blends two machines that share one task id without a duplicate-variant refusal', () => {
    const { dir: sinkDir, sink } = tempSink();
    const docs = {
      base: put(sink, 'HEADER\nALPHA\nBETA\nGAMMA\nFOOTER\n', 41),
      a: put(sink, 'HEADER\nALPHA-A\nBETA\nGAMMA\nFOOTER\n', 42),
      b: put(sink, 'HEADER\nALPHA\nBETA\nGAMMA-B\nFOOTER\n', 43),
    };
    const round = {
      ...roundBase(),
      round_id: ROUND,
      mode: 'planA',
      status: 'running',
      plan_sha256: 'e'.repeat(64),
      executions: [
        execution('t1', 'm1', docs.base),
        {
          task_id: 't2',
          results: [
            { machine_id: 'm1', status: 'ok', exit_code: 0, stdout_sha256: docs.a.sha256, stdout_bytes: docs.a.bytes, stdout_ref: refFor({ object: docs.a, taskId: 't2', machineId: 'm1' }) },
            { machine_id: 'm2', status: 'ok', exit_code: 0, stdout_sha256: docs.b.sha256, stdout_bytes: docs.b.bytes, stdout_ref: refFor({ object: docs.b, taskId: 't2', machineId: 'm2' }) },
          ],
          content_complete: true,
        },
      ],
    };
    const { service, dir } = serviceWithRound(round);
    try {
      const blended = service.blendExecutionDocuments({
        roundId: ROUND,
        base: { task_id: 't1', machine_id: 'm1' },
        variants: [
          { task_id: 't2', machine_id: 'm1' },
          { task_id: 't2', machine_id: 'm2' },
        ],
        sinkRoot: sink,
        conflictPolicy: 'fail',
      });
      assert.equal(blended.ok, true, JSON.stringify(blended));
      assert.equal(blended.complete, true);
      assert.equal(blended.merged_text, 'HEADER\nALPHA-A\nBETA\nGAMMA-B\nFOOTER\n');
      assert.equal(blended.source_refs.length, 3);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(sinkDir, { recursive: true, force: true });
    }
  });

  it('refuses a source whose ref no longer matches the sink body', () => {
    const { dir: sinkDir, sink } = tempSink();
    const docs = {
      base: put(sink, 'base\n', 31),
      a: put(sink, 'a\n', 32),
      b: put(sink, 'b\n', 33),
    };
    const round = {
      ...roundBase(),
      round_id: ROUND,
      mode: 'planA',
      status: 'running',
      plan_sha256: 'd'.repeat(64),
      executions: [
        execution('t1', 'm1', docs.base),
        execution('t2', 'm1', docs.a),
        execution('t3', 'm1', docs.b),
      ],
    };
    writeFileSync(join(sink, docs.b.object_id + '.json'), 'c\n', 'utf8');
    const { service, dir } = serviceWithRound(round);
    try {
      const blended = service.blendExecutionDocuments({
        roundId: ROUND,
        base: { task_id: 't1', machine_id: 'm1' },
        variants: [
          { task_id: 't2', machine_id: 'm1' },
          { task_id: 't3', machine_id: 'm1' },
        ],
        sinkRoot: sink,
      });
      assert.equal(blended.ok, false);
      assert.equal(blended.code, 'ARTIFACT_SHA_MISMATCH');
      assert.equal(blended.detail.role, 'variant');
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(sinkDir, { recursive: true, force: true });
    }
  });
});
