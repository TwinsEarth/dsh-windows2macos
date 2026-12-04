/**
 * W3 data-plane closure (design collab-w3-dataplane.md §3.1–§3.7, §4):
 *   - chat store defaults to `off`: no `chat/` directory, no replication log, legacy files ignored untouched;
 *   - fleet memory is digest-only: no plaintext stored, conflict samples carry digests only;
 *   - remote frame relay is disabled by default (404 + REMOTE_MEDIA_DISABLED); when enabled, sessions are capped at 256.
 *
 * Pure unit/temp-directory level: no real ports, no network, no process spawning.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, existsSync, statSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import {
  createChatStore,
  resolveChatStoreMode,
  ChatStoreModeError,
  CHAT_DIR,
  CHAT_REPLICATION_FILE,
  CHAT_STATE_FILE,
  CHAT_APPLIED_FILE,
} from '../src/relay/chat-store.mjs';
import { createFleetMemory, FLEET_MEMORY_CODE } from '../src/relay/fleet-memory.mjs';
import {
  createRemoteMediaBroker,
  REMOTE_MEDIA_CODE,
  DEFAULT_REMOTE_MEDIA_MAX_SESSIONS,
} from '../src/relay/remote-media.mjs';

const DIGEST_A = '0'.repeat(64);
const DIGEST_B = 'a'.repeat(64);
const T0 = 1_700_000_000_000;

function tempDir() {
  return mkdtempSync(join(tmpdir(), 'w2m-w3-'));
}

function chatDirOf(stateDir) {
  return join(stateDir, CHAT_DIR);
}

describe('resolveChatStoreMode', () => {
  it('resolves the missing/empty input uniquely to off', () => {
    assert.equal(resolveChatStoreMode(undefined), 'off');
    assert.equal(resolveChatStoreMode(null), 'off');
    assert.equal(resolveChatStoreMode(''), 'off');
  });

  it('passes the three legal values through (trimmed, case-sensitive)', () => {
    assert.equal(resolveChatStoreMode('off'), 'off');
    assert.equal(resolveChatStoreMode('memory-only'), 'memory-only');
    assert.equal(resolveChatStoreMode('exempt'), 'exempt');
    assert.equal(resolveChatStoreMode('  off  '), 'off');
  });

  it('rejects an illegal value with BAD_CHAT_STORE_MODE', () => {
    assert.throws(
      () => resolveChatStoreMode('bogus'),
      (err) => err instanceof ChatStoreModeError && err.code === 'BAD_CHAT_STORE_MODE'
        && err.message.includes('off|memory-only|exempt'),
    );
  });
});

describe('chat store: off mode touches no disk', () => {
  it('does not create the chat/ directory or any persistence file', () => {
    const stateDir = tempDir();
    const store = createChatStore({ dir: stateDir, chatStoreMode: 'off', now: () => T0 });

    assert.equal(store.mode, 'off');
    assert.equal(existsSync(chatDirOf(stateDir)), false);
    for (const name of [CHAT_REPLICATION_FILE, CHAT_STATE_FILE, CHAT_APPLIED_FILE]) {
      assert.equal(existsSync(join(chatDirOf(stateDir), name)), false, `${name} must not be created`);
    }

    const loaded = store.load();
    assert.deepEqual(loaded.messages, []);
    assert.deepEqual(loaded.readMarks, []);
    assert.deepEqual(loaded.deletedSessions, []);
    store.appendMessage({ origin: 'm-1', message: { message_id: 'x', session_id: 's', machine_id: 'm-1', text: 'hi', at_ms: T0 } });
    store.appendRead({ origin: 'm-1', session_id: 's', machine_id: 'm-1' });
    store.appendSessionDeleted({ origin: 'm-1', session_id: 's' });
    assert.equal(existsSync(chatDirOf(stateDir)), false, 'appends must not create the directory either');
  });

  it('ignores a legacy replication log without parsing, backfilling, or modifying it', () => {
    const stateDir = tempDir();
    const legacyDir = chatDirOf(stateDir);
    mkdirSync(legacyDir, { recursive: true });
    const legacyLog = join(legacyDir, CHAT_REPLICATION_FILE);
    const legacyLines = [
      JSON.stringify({ v: 1, origin: 'm-1', offset: 0, at_ms: T0, kind: 'chat.message', data: { message_id: 'old-1', session_id: 's-1', machine_id: 'm-1', text: 'legacy one', at_ms: T0 } }),
      JSON.stringify({ v: 1, origin: 'm-1', offset: 1, at_ms: T0, kind: 'chat.message', data: { message_id: 'old-2', session_id: 's-1', machine_id: 'm-1', text: 'legacy two', at_ms: T0 } }),
    ].join('\n') + '\n';
    writeFileSync(legacyLog, legacyLines, 'utf8');

    const before = statSync(legacyLog);
    const store = createChatStore({ dir: stateDir, chatStoreMode: 'off', now: () => T0 });

    assert.equal(store.load().messages.length, 0, 'legacy rows must not be backfilled into memory');
    const after = statSync(legacyLog);
    assert.equal(after.size, before.size, 'legacy file size must be unchanged');
    assert.equal(after.mtimeMs, before.mtimeMs, 'legacy file mtime must be unchanged');
    assert.equal(readFileSync(legacyLog, 'utf8'), legacyLines, 'legacy file content must be unchanged');
    assert.deepEqual(store.legacyIgnored.files, [CHAT_REPLICATION_FILE]);
  });
});

describe('chat store: memory-only mode also stays off disk', () => {
  it('creates no directory and keeps an empty view', () => {
    const stateDir = tempDir();
    const store = createChatStore({ dir: stateDir, chatStoreMode: 'memory-only', now: () => T0 });

    assert.equal(store.mode, 'memory-only');
    assert.equal(existsSync(chatDirOf(stateDir)), false);
    store.appendMessage({ origin: 'm-1', message: { message_id: 'x', session_id: 's', machine_id: 'm-1', text: 'hi', at_ms: T0 } });
    assert.equal(existsSync(chatDirOf(stateDir)), false);
    assert.deepEqual(store.load().messages, []);
    assert.equal(store.stats().records, 0);
  });
});

describe('chat store: exempt mode keeps the existing durable behavior', () => {
  it('persists the log and reads it back on load', () => {
    const stateDir = tempDir();
    const store = createChatStore({ dir: stateDir, chatStoreMode: 'exempt', now: () => T0 });

    assert.equal(store.mode, 'exempt');
    store.appendMessage({
      origin: 'm-1',
      message: { message_id: 'm-1', session_id: 's-1', machine_id: 'm-1', text: 'durable', at_ms: T0 },
    });
    assert.equal(existsSync(join(chatDirOf(stateDir), CHAT_REPLICATION_FILE)), true);
    const loaded = store.load();
    assert.equal(loaded.messages.length, 1);
    assert.equal(loaded.messages[0].message_id, 'm-1');
    const slice = store.exportSlice();
    assert.equal(slice.records.length, 1);
  });
});

describe('fleet memory: digest-only records', () => {
  it('stores a 64-hex digest and never keeps plaintext fields', () => {
    const m = createFleetMemory({ now: () => T0 });
    const appended = m.append({ doc: 'd', author_machine_id: 'm-1', records: [DIGEST_A] });
    assert.deepEqual(appended, { ok: true, revision: 1, appended: 1 });

    const got = m.get('d');
    assert.equal(got.count, 1);
    const record = got.records[0];
    assert.match(record.digest, /^[0-9a-f]{64}$/);
    assert.equal(record.digest_algorithm, 'sha256');
    assert.equal(record.source_bytes, 0);
    for (const forbidden of ['text', 'content', 'body']) {
      assert.equal(Object.prototype.hasOwnProperty.call(record, forbidden), false, `record must not carry ${forbidden}`);
    }
  });

  it('accepts an object record with digest, source_bytes and label', () => {
    const m = createFleetMemory({ now: () => T0 });
    const appended = m.append({
      doc: 'd',
      author_machine_id: 'm-1',
      records: [{ digest: DIGEST_B, source_bytes: 42, label: 'council-1' }],
    });
    assert.equal(appended.ok, true);
    const record = m.get('d').records[0];
    assert.equal(record.digest, DIGEST_B);
    assert.equal(record.source_bytes, 42);
    assert.equal(record.label, 'council-1');
  });

  it('refuses a >128-char plaintext string with PLAINTEXT_FORBIDDEN and stores nothing', () => {
    const m = createFleetMemory({ now: () => T0 });
    const plaintext = 'x'.repeat(129);
    const refused = m.append({ doc: 'd', author_machine_id: 'm-1', records: [plaintext] });
    assert.equal(refused.code, FLEET_MEMORY_CODE.PLAINTEXT_FORBIDDEN);
    assert.equal(m.get('d').count, 0);
    assert.equal(JSON.stringify(m.get('d').records).includes(plaintext), false);
  });

  it('refuses a non-digest object with BAD_RECORD_DIGEST', () => {
    const m = createFleetMemory({ now: () => T0 });
    const refused = m.append({ doc: 'd', author_machine_id: 'm-1', records: [{ digest: 'zz' }] });
    assert.equal(refused.code, FLEET_MEMORY_CODE.BAD_RECORD_DIGEST);
    assert.equal(m.get('d').count, 0);
  });

  it('refuses an object carrying a plaintext key with PLAINTEXT_FORBIDDEN', () => {
    const m = createFleetMemory({ now: () => T0 });
    const refused = m.append({ doc: 'd', author_machine_id: 'm-1', records: [{ digest: DIGEST_A, text: 'leaked' }] });
    assert.equal(refused.code, FLEET_MEMORY_CODE.PLAINTEXT_FORBIDDEN);
    assert.equal(m.get('d').count, 0);
  });

  it('refuses an over-long label with RECORD_LABEL_TOO_LONG without truncating or storing', () => {
    const m = createFleetMemory({ now: () => T0 });
    const refused = m.append({ doc: 'd', author_machine_id: 'm-1', records: [{ digest: DIGEST_A, label: 'y'.repeat(129) }] });
    assert.equal(refused.code, FLEET_MEMORY_CODE.RECORD_LABEL_TOO_LONG);
    assert.equal(m.get('d').count, 0);
  });

  it('reports BAD_RECORD for a non-string/non-object element', () => {
    const m = createFleetMemory({ now: () => T0 });
    assert.equal(m.append({ doc: 'd', author_machine_id: 'm-1', records: [5] }).code, FLEET_MEMORY_CODE.BAD_RECORD);
  });

  it('conflict samples carry digests only, no plaintext fragment', () => {
    const m = createFleetMemory({ now: () => T0 });
    m.append({ doc: 'd', author_machine_id: 'm-1', records: [DIGEST_A] });
    m.append({ doc: 'd', author_machine_id: 'm-1', records: [DIGEST_B] });
    const refused = m.append({ doc: 'd', author_machine_id: 'm-2', records: [DIGEST_A], if_revision: 1 });
    assert.equal(refused.code, FLEET_MEMORY_CODE.REVISION_CONFLICT);
    assert.equal(refused.detail.revision, 2);
    const sample = refused.detail.sample[0];
    assert.equal(sample.digest, DIGEST_B);
    assert.equal(Object.prototype.hasOwnProperty.call(sample, 'text'), false);
  });
});

describe('remote media: disabled by default', () => {
  it('exposes a 404 guard with REMOTE_MEDIA_DISABLED and keeps no session state', () => {
    const broker = createRemoteMediaBroker();
    assert.equal(broker.enabled, false);

    const guard = broker.guard();
    assert.equal(guard.status, 404);
    assert.equal(guard.ok, false);
    assert.equal(guard.error.code, REMOTE_MEDIA_CODE.DISABLED);

    assert.equal(broker.open('s1', 'm1').code, REMOTE_MEDIA_CODE.DISABLED);
    assert.equal(broker.put('s1', 'm1', Buffer.alloc(8)).code, REMOTE_MEDIA_CODE.DISABLED);
    assert.equal(broker.take('s1', 'm1').code, REMOTE_MEDIA_CODE.DISABLED);
    assert.deepEqual(broker.stats(), { enabled: false, sessions: 0, maxBytes: 100 * 1024, ttlMs: 15_000, maxSessions: DEFAULT_REMOTE_MEDIA_MAX_SESSIONS });
  });
});

describe('remote media: enabled broker keeps frame semantics and caps sessions', () => {
  it('latest-frame-wins, one-shot consume, oversized refusal and TTL expiry', () => {
    let now = 1000;
    const broker = createRemoteMediaBroker({ maxBytes: 47 * 1024, ttlMs: 1000, now: () => now, allowRemoteFrame: true });
    assert.equal(broker.enabled, true);
    assert.equal(broker.open('s1', 'm1').ok, true);
    assert.equal(broker.put('s1', 'm1', Buffer.alloc(2048, 9)).ok, true);
    assert.equal(broker.put('s1', 'm1', Buffer.alloc(1024, 8)).ok, true);
    const taken = broker.take('s1', 'm1');
    assert.equal(taken.ok, true);
    assert.equal(taken.bytes, 1024);
    assert.equal(broker.take('s1', 'm1').code, REMOTE_MEDIA_CODE.NOT_FOUND);
    now += 2000;
    assert.equal(broker.take('s1', 'm1').code, REMOTE_MEDIA_CODE.EXPIRED);
  });

  it('refuses a frame over the byte cap', () => {
    const broker = createRemoteMediaBroker({ maxBytes: 1000, allowRemoteFrame: true });
    broker.open('s1', 'm1');
    assert.equal(broker.put('s1', 'm1', Buffer.alloc(1001)).code, REMOTE_MEDIA_CODE.TOO_LARGE);
  });

  it('rejects the session beyond maxSessions with TOO_MANY_SESSIONS', () => {
    const broker = createRemoteMediaBroker({ maxSessions: 2, allowRemoteFrame: true });
    assert.equal(broker.open('s1', 'm1').ok, true);
    assert.equal(broker.open('s2', 'm1').ok, true);
    const third = broker.open('s3', 'm1');
    assert.equal(third.code, REMOTE_MEDIA_CODE.TOO_MANY_SESSIONS);
    assert.equal(broker.stats().sessions, 2);
  });

  it('reclaims expired sessions before enforcing the session cap', () => {
    let now = 1000;
    const broker = createRemoteMediaBroker({ maxSessions: 1, ttlMs: 1000, now: () => now, allowRemoteFrame: true });
    assert.equal(broker.open('s1', 'm1').ok, true);
    now += 2000;
    assert.equal(broker.open('s2', 'm1').ok, true, 'expired session must be reclaimed so the new one opens');
    assert.equal(broker.stats().sessions, 1);
  });

  it('concurrency: 256+1 opens yield exactly one rejection and no overflow', () => {
    const broker = createRemoteMediaBroker({ allowRemoteFrame: true });
    assert.equal(broker.stats().maxSessions, DEFAULT_REMOTE_MEDIA_MAX_SESSIONS);
    const results = [];
    for (let i = 0; i < DEFAULT_REMOTE_MEDIA_MAX_SESSIONS + 1; i += 1) {
      results.push(broker.open(`s-${i}`, 'm1'));
    }
    const accepted = results.filter((r) => r.ok === true);
    const rejected = results.filter((r) => r.ok !== true);
    assert.equal(accepted.length, DEFAULT_REMOTE_MEDIA_MAX_SESSIONS);
    assert.equal(rejected.length, 1);
    assert.equal(rejected[0].code, REMOTE_MEDIA_CODE.TOO_MANY_SESSIONS);
    assert.equal(broker.stats().sessions, DEFAULT_REMOTE_MEDIA_MAX_SESSIONS);
  });
});
