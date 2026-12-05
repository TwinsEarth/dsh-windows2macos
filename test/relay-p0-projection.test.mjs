/** relay P0 投影正式测试（V5/V6/V7/V8/V12 纯函数层）。 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  blobRefusal,
  projectLedgerLine,
  projectResultEnvelope,
  stripReportAggregate,
} from '../src/relay/p0-projection.mjs';

const envelope = () => ({
  task_id: 't1',
  stdout_head: 'SECRET-OUT',
  stderr_tail: 'SECRET-ERR',
  command_argv: ['node', '--token=SECRET-ARGV'],
  blob_sha256: 'b'.repeat(64),
  output_mode: 'blob',
  changed_files: ['b.txt', 'a.txt'],
  workspace: { changed_files: ['y.txt', 'x.txt'], patch_sha256: 'a'.repeat(64) },
  stdout_sha256: 'c'.repeat(64),
  stdout_bytes: 1234,
});

describe('V5/V6/V7 结果信封投影', () => {
  it('去 head/tail/argv，argv→hash，路径→count+hash', () => {
    const { projected, dropped } = projectResultEnvelope(envelope());
    const text = JSON.stringify(projected);
    assert.equal(text.includes('SECRET'), false);
    assert.deepEqual(dropped.sort(), ['blob_sha256', 'changed_files', 'command_argv', 'output_mode', 'stderr_tail', 'stdout_head', 'workspace.changed_files'].sort());
    assert.equal(projected.command_argv_sha256.length, 64);
    assert.equal(projected.blob_sha256, null);
    assert.equal(projected.files.count, 2);
    assert.equal(projected.workspace.files.count, 2);
    assert.equal(projected.workspace.patch_sha256, null);
    assert.equal(projected.stdout_sha256, 'c'.repeat(64));
    assert.equal(projected.stdout_bytes, 1234);
  });

  it('不改入参（纯函数）', () => {
    const input = envelope();
    projectResultEnvelope(input);
    assert.equal(input.stdout_head, 'SECRET-OUT');
  });
});

describe('V5/V6 ledger 投影', () => {
  it('result.stored 行被投影并记录 dropped', () => {
    const line = JSON.stringify({ type: 'result.stored', result: envelope() });
    const { changed, line: projected } = projectLedgerLine(line);
    assert.equal(changed, true);
    assert.equal(projected.includes('SECRET'), false);
    const record = JSON.parse(projected);
    assert.ok(record.projection.dropped.includes('stdout_head'));
    assert.equal(record.result.command_argv_sha256.length, 64);
  });
  it('无内容字段的行保持不变', () => {
    const line = JSON.stringify({ type: 'task.created', task: { id: 't1' } });
    assert.equal(projectLedgerLine(line).changed, false);
  });
});

describe('V8 报表投影', () => {
  it('删除 stdout_head，blob_sha256 置 null', () => {
    const report = stripReportAggregate({ machines: [{ machine_id: 'm', stdout_head: 'SECRET', blob_sha256: 'c'.repeat(64) }], stdout_head: 'SECRET' });
    assert.equal(JSON.stringify(report).includes('SECRET'), false);
    assert.equal(report.machines[0].blob_sha256, null);
  });
});

describe('D6 stdout 契约：ref 是闭集元数据，正文不进 relay', () => {
  const ref = () => ({
    v: 1,
    object_id: 'a'.repeat(32),
    task_id: 't1',
    step_id: 's1',
    machine_id: 'm1',
    kind: 'stdout',
    sink: { kind: 'dir', path: '/secret/sink' },
    cipher: { sha256: 'd'.repeat(64) },
    cipher_bytes: 10,
    plain_bytes: 10,
    rel_path: '/secret/sink/object',
    body: 'SECRET-STDOUT',
  });

  it('keeps the closed ref fields and drops path/text fields', () => {
    const { projected, dropped } = projectResultEnvelope({ ...envelope(), stdout_ref: ref() });
    assert.equal(projected.stdout_ref.object_id, 'a'.repeat(32));
    assert.equal(projected.stdout_ref.cipher.sha256, 'd'.repeat(64));
    assert.equal(projected.stdout_ref.cipher_bytes, 10);
    assert.equal(projected.stdout_ref.plain_bytes, 10);
    assert.deepEqual(projected.stdout_ref.sink, { kind: 'dir' });
    assert.equal('rel_path' in projected.stdout_ref, false);
    assert.equal('body' in projected.stdout_ref, false);
    assert.equal('plain' in projected.stdout_ref, false);
    assert.equal('bytes' in projected.stdout_ref, false);
    assert.equal(JSON.stringify(projected).includes('SECRET-STDOUT'), false);
    assert.equal(dropped.includes('stdout_ref.rel_path'), true);
    assert.equal(projected.stdout_sha256, 'c'.repeat(64));
    assert.equal(projected.stdout_bytes, 1234);
  });

  it('normalizes a legacy nested-count ref onto the new count keys', () => {
    const legacy = {
      ...ref(),
      cipher: { sha256: 'd'.repeat(64), bytes: 10 },
      plain: { bytes: 10 },
    };
    const { projected } = projectResultEnvelope({ ...envelope(), stdout_ref: legacy });
    assert.equal(projected.stdout_ref.cipher_bytes, 10);
    assert.equal(projected.stdout_ref.plain_bytes, 10);
    assert.equal('plain' in projected.stdout_ref, false);
    assert.equal('bytes' in projected.stdout_ref, false);
  });

  it('drops a malformed ref instead of storing it', () => {
    const { projected, dropped } = projectResultEnvelope({
      ...envelope(),
      stdout_ref: { ...ref(), object_id: 'not-hex' },
    });
    assert.equal('stdout_ref' in projected, false);
    assert.equal(dropped.includes('stdout_ref_invalid'), true);
  });

  it('drops a ref with an unsupported sink kind', () => {
    const { projected, dropped } = projectResultEnvelope({
      ...envelope(),
      stdout_ref: { ...ref(), sink: { kind: 'ftp' } },
    });
    assert.equal('stdout_ref' in projected, false);
    assert.equal(dropped.includes('stdout_ref_invalid'), true);
  });

  it('keeps the ref metadata in the report while dropping stdout_head', () => {
    const report = stripReportAggregate({
      machines: [{ machine_id: 'm', stdout_head: 'SECRET', stdout_ref: ref() }],
      stdout_ref: ref(),
    });
    assert.equal(JSON.stringify(report).includes('SECRET'), false);
    assert.equal(report.machines[0].stdout_ref.object_id, 'a'.repeat(32));
    assert.equal(report.stdout_ref.object_id, 'a'.repeat(32));
    assert.equal('rel_path' in report.stdout_ref, false);
  });
});

describe('V12 blob 端点拒绝', () => {
  it('PUT/GET/POST 一律 403 DATA_PLANE_REFUSED', () => {
    for (const method of ['PUT', 'GET', 'POST']) {
      const result = blobRefusal(method);
      assert.equal(result.status, 403);
      assert.equal(result.body.code, 'DATA_PLANE_REFUSED');
      assert.equal(result.body.detail.method, method);
    }
  });
});
