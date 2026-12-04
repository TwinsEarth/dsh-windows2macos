/**
 * W2 包 2：可落盘的审计哈希链单元测试。
 *
 * 覆盖：正常追加与校验、断链/篡改定位、半行截断、90 天轮转后保留段可校验、
 * 白名单外字段拒绝、fsync 真实调用、同进程并发追加链完整。
 * 纯文件系统操作，临时目录走 os.tmpdir()（本机 TMP 已指向 E:\DB\W2M\tmp\2026-12-04）。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import {
  appendAuditRecord,
  verifyAuditChain,
  purgeExpiredAudit,
  createFileAudit,
  AUDIT_ALLOWED_KEYS,
} from '../src/util/redline-audit-file.mjs';

const DAY_MS = 86_400_000;

const makeDir = () => mkdtempSync(join(tmpdir(), 'w2m-collab-audit-'));
const readLines = (file) => readFileSync(file, 'utf8').split('\n').filter((line) => line.trim() !== '');

/** 规格 §4 的 17 个审计字段（chain_epoch 为轮转边界可选标记，不在常规记录内）。 */
const EXPECTED_FIELDS = [
  'v', 'seq', 'at', 'event', 'actor_kind', 'actor_id', 'actor_status',
  'plan_sha256', 'step_id', 'task_id', 'machine_id', 'outcome',
  'reason_code', 'control_bytes', 'control_sha256', 'prev_sha256', 'record_sha256',
];

function cleanEvent(overrides = {}) {
  return {
    event: 'task.accepted',
    machine_id: 'm-1',
    outcome: 'accepted',
    control_bytes: 120,
    ...overrides,
  };
}

describe('落盘审计链：追加与校验', () => {
  it('追加两条记录，链校验通过，prev 链接与字段集合正确', () => {
    const file = join(makeDir(), 'audit.jsonl');
    const first = appendAuditRecord(file, cleanEvent({ machine_id: 'm-1' }));
    const second = appendAuditRecord(file, cleanEvent({ event: 'task.refused', machine_id: 'm-2', outcome: 'refused', reason_code: 'GUARD_X' }));

    assert.equal(first.ok, true);
    assert.equal(second.ok, true);
    assert.equal(first.record.prev_sha256, null);
    assert.equal(second.record.prev_sha256, first.record.record_sha256);

    const recordKeys = Object.keys(first.record).sort();
    for (const field of EXPECTED_FIELDS) assert.ok(recordKeys.includes(field), `缺字段 ${field}`);
    assert.deepEqual(recordKeys, EXPECTED_FIELDS.slice().sort(), '记录不得带白名单外字段');

    const verified = verifyAuditChain(file);
    assert.equal(verified.ok, true);
    assert.equal(verified.count, 2);
    assert.equal(verified.head, second.record.record_sha256);
  });

  it('文件不存在时按空链校验通过', () => {
    const verified = verifyAuditChain(join(makeDir(), 'missing.jsonl'));
    assert.deepEqual(verified, { ok: true, count: 0, head: null });
  });

  it('磁盘明文只含元数据，不出现越线内容键', () => {
    const file = join(makeDir(), 'audit.jsonl');
    appendAuditRecord(file, cleanEvent({ machine_id: 'm-1' }));
    appendAuditRecord(file, cleanEvent({ event: 'task.refused', machine_id: 'm-2' }));
    const raw = readFileSync(file, 'utf8');
    for (const forbidden of ['stdout', 'stderr', 'patch', 'diff', 'blob', 'content', 'base64']) {
      assert.equal(raw.includes(forbidden), false, `磁盘记录出现禁键 ${forbidden}`);
    }
  });
});

describe('落盘审计链：断链定位', () => {
  it('篡改中间行 prev_sha256 → AUDIT_CHAIN_BROKEN，断点定位到第 2 行', () => {
    const file = join(makeDir(), 'audit.jsonl');
    const first = appendAuditRecord(file, cleanEvent());
    const second = appendAuditRecord(file, cleanEvent({ machine_id: 'm-2' }));
    assert.equal(second.ok, true);

    const lines = readLines(file);
    const broken = JSON.parse(lines[1]);
    broken.prev_sha256 = 'deadbeef';
    fs.writeFileSync(file, lines.map((line, i) => (i === 1 ? JSON.stringify(broken) : line)).join('\n') + '\n', 'utf8');

    const result = verifyAuditChain(file);
    assert.equal(result.ok, false);
    assert.equal(result.code, 'AUDIT_CHAIN_BROKEN');
    assert.equal(result.detail.seq, 2);
    assert.equal(result.detail.line, 2);
    assert.equal(result.detail.expected, first.record.record_sha256);
    assert.equal(result.detail.actual, 'deadbeef');
  });

  it('篡改中间行内容 → AUDIT_ENTRY_TAMPERED，定位到第 2 行', () => {
    const file = join(makeDir(), 'audit.jsonl');
    appendAuditRecord(file, cleanEvent());
    const second = appendAuditRecord(file, cleanEvent({ machine_id: 'm-2' }));
    assert.equal(second.ok, true);

    const lines = readLines(file);
    const tampered = JSON.parse(lines[1]);
    tampered.machine_id = 'm-evil';
    fs.writeFileSync(file, lines.map((line, i) => (i === 1 ? JSON.stringify(tampered) : line)).join('\n') + '\n', 'utf8');

    const result = verifyAuditChain(file);
    assert.equal(result.ok, false);
    assert.equal(result.code, 'AUDIT_ENTRY_TAMPERED');
    assert.equal(result.detail.seq, 2);
    assert.equal(result.detail.line, 2);
    assert.equal(result.detail.expected, second.record.record_sha256);
    assert.equal(typeof result.detail.actual, 'string');
    assert.notEqual(result.detail.actual, second.record.record_sha256);
  });

  it('末行半行截断 → AUDIT_JSON_BROKEN，不抛崩溃', () => {
    const file = join(makeDir(), 'audit.jsonl');
    appendAuditRecord(file, cleanEvent());
    appendAuditRecord(file, cleanEvent({ machine_id: 'm-2' }));

    const raw = readFileSync(file, 'utf8');
    const truncated = raw + '{"v":1,"seq":3,"machine_id":"m';
    fs.writeFileSync(file, truncated, 'utf8');

    let result;
    assert.doesNotThrow(() => { result = verifyAuditChain(file); });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'AUDIT_JSON_BROKEN');
    assert.equal(result.detail.line, 3);
    assert.equal(result.detail.seq, 3);
  });

  it('尾行损坏时拒写（AUDIT_TAIL_CORRUPT），不重置链', () => {
    const file = join(makeDir(), 'audit.jsonl');
    appendAuditRecord(file, cleanEvent());
    fs.writeFileSync(file, readFileSync(file, 'utf8').trimEnd() + '\n{not-json\n', 'utf8');

    const rejected = appendAuditRecord(file, cleanEvent({ machine_id: 'm-3' }));
    assert.equal(rejected.ok, false);
    assert.equal(rejected.code, 'AUDIT_TAIL_CORRUPT');
    assert.equal(readLines(file).length, 2);
  });
});

describe('落盘审计链：字段白名单与禁字段', () => {
  it('白名单外顶层字段被拒绝（FIELD_UNKNOWN），文件不追加', () => {
    const file = join(makeDir(), 'audit.jsonl');
    const rejected = appendAuditRecord(file, cleanEvent({ bogus_field: 1 }));
    assert.equal(rejected.ok, false);
    assert.equal(rejected.code, 'FIELD_UNKNOWN');
    assert.deepEqual(rejected.detail.unknown, ['bogus_field']);
    assert.ok(AUDIT_ALLOWED_KEYS.includes(rejected.detail.allowed[0]));
    assert.equal(fs.existsSync(file), false);
  });

  it('递归命中禁字段 → AUDIT_CONTENT_FORBIDDEN，路径可定位', () => {
    const file = join(makeDir(), 'audit.jsonl');
    const rejected = appendAuditRecord(file, cleanEvent({ payload: { stdout: 'SECRET LOG' } }));
    assert.equal(rejected.ok, false);
    assert.equal(rejected.code, 'AUDIT_CONTENT_FORBIDDEN');
    assert.ok(rejected.detail.keys.includes('payload.stdout'));
    assert.equal(fs.existsSync(file), false);
  });

  it('非对象事件 → AUDIT_EVENT_INVALID', () => {
    const rejected = appendAuditRecord(join(makeDir(), 'audit.jsonl'), 'not-an-object');
    assert.equal(rejected.ok, false);
    assert.equal(rejected.code, 'AUDIT_EVENT_INVALID');
  });

  it('非法 actor_status 枚举被拒绝', () => {
    const rejected = appendAuditRecord(join(makeDir(), 'audit.jsonl'), cleanEvent({ actor_status: 'superuser' }));
    assert.equal(rejected.ok, false);
    assert.equal(rejected.code, 'AUDIT_EVENT_INVALID');
    assert.equal(rejected.detail.field, 'actor_status');
  });
});

describe('落盘审计链：fsync 持久化', () => {
  it('追加时 fsyncSync 被真实调用（spy 替换并计数）', () => {
    const file = join(makeDir(), 'audit.jsonl');
    const original = fs.fsyncSync;
    let calls = 0;
    let syncedFd = null;
    fs.fsyncSync = (fd) => { calls += 1; syncedFd = fd; return original(fd); };
    try {
      const result = appendAuditRecord(file, cleanEvent());
      assert.equal(result.ok, true);
      assert.equal(calls, 1);
      assert.ok(typeof syncedFd === 'number' && syncedFd >= 0);
    } finally {
      fs.fsyncSync = original;
    }
    // 进程退出后文件内容完整、链可复核。
    const verified = verifyAuditChain(file);
    assert.equal(verified.ok, true);
    assert.equal(verified.count, 1);
  });
});

describe('落盘审计链：90 天轮转', () => {
  it('过期旧代被裁剪，保留段重链后仍可校验并带 chain_epoch', () => {
    const now = Date.now();
    const file = join(makeDir(), 'audit.jsonl');
    const oldAt = new Date(now - 91 * DAY_MS).toISOString();
    const recentAt = new Date(now - 1 * DAY_MS).toISOString();

    appendAuditRecord(file, cleanEvent({ at: oldAt, machine_id: 'm-old' }));
    appendAuditRecord(file, cleanEvent({ at: recentAt, machine_id: 'm-new' }));

    const purged = purgeExpiredAudit(file, { retentionDays: 90, now: () => now });
    assert.equal(purged.ok, true);
    assert.equal(purged.retained, 1);
    assert.equal(purged.purged, 1);
    assert.match(purged.epoch, /^[0-9a-f]{64}$/);

    const verified = verifyAuditChain(file);
    assert.equal(verified.ok, true);
    assert.equal(verified.count, 1);

    const retained = JSON.parse(readLines(file)[0]);
    assert.equal(retained.machine_id, 'm-new');
    assert.equal(retained.prev_sha256, null);
    assert.equal(retained.chain_epoch, purged.epoch);
    assert.equal(verified.head, retained.record_sha256);
  });

  it('全部未过期时裁剪为空操作，链不被重写', () => {
    const now = Date.now();
    const file = join(makeDir(), 'audit.jsonl');
    appendAuditRecord(file, cleanEvent({ at: new Date(now - 1 * DAY_MS).toISOString() }));
    appendAuditRecord(file, cleanEvent({ at: new Date(now - 2 * DAY_MS).toISOString(), machine_id: 'm-2' }));

    const purged = purgeExpiredAudit(file, { retentionDays: 90, now: () => now });
    assert.equal(purged.ok, true);
    assert.equal(purged.retained, 2);
    assert.equal(purged.purged, 0);

    const verified = verifyAuditChain(file);
    assert.equal(verified.ok, true);
    assert.equal(verified.count, 2);
  });

  it('轮转后再追加，新记录挂在保留段链尾', () => {
    const now = Date.now();
    const file = join(makeDir(), 'audit.jsonl');
    appendAuditRecord(file, cleanEvent({ at: new Date(now - 91 * DAY_MS).toISOString(), machine_id: 'm-old' }));
    appendAuditRecord(file, cleanEvent({ at: new Date(now - 1 * DAY_MS).toISOString(), machine_id: 'm-new' }));
    purgeExpiredAudit(file, { retentionDays: 90, now: () => now });

    const third = appendAuditRecord(file, cleanEvent({ at: new Date(now).toISOString(), machine_id: 'm-3' }));
    assert.equal(third.ok, true);
    const verified = verifyAuditChain(file);
    assert.equal(verified.ok, true);
    assert.equal(verified.count, 2);
    assert.equal(third.record.prev_sha256, JSON.parse(readLines(file)[0]).record_sha256);
  });
});

describe('落盘审计链：并发与兼容接口', () => {
  it('同进程并发追加 50 条，链完整、条数与 seq 连续', async () => {
    const file = join(makeDir(), 'audit.jsonl');
    const N = 50;
    const results = await Promise.all(
      Array.from({ length: N }, (_, index) => new Promise((resolve) => {
        setImmediate(() => resolve(appendAuditRecord(file, cleanEvent({
          machine_id: `m-${index}`,
          control_bytes: index,
        }))));
      })),
    );

    for (const result of results) assert.equal(result.ok, true);

    const verified = verifyAuditChain(file);
    assert.equal(verified.ok, true);
    assert.equal(verified.count, N);

    const lines = readLines(file);
    const seqs = lines.map((line) => JSON.parse(line).seq);
    assert.deepEqual(seqs, Array.from({ length: N }, (_, i) => i + 1));
  });

  it('createFileAudit 保持 append/records/verify/head 同名接口', () => {
    const file = join(makeDir(), 'audit.jsonl');
    const audit = createFileAudit(file);
    const appended = audit.append(cleanEvent());
    assert.equal(appended.ok, true);
    assert.equal(audit.records().length, 1);
    assert.deepEqual(audit.verify(), { ok: true, count: 1, head: appended.record.record_sha256 });
    assert.equal(audit.head(), appended.record.record_sha256);
  });
});
