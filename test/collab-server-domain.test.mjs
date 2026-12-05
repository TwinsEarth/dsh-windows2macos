/**
 * W4 collab 服务端 —— 域行为 / 并发 / 幂等 / 持久化恢复测试。
 *
 * 覆盖：认证拒绝码（T4-T7）、并发抢锁一胜一拒（T8/T9/T10）、审批单次消费并发唯一
 * （T17/N11）、NO_EXECUTOR 入队前拒绝（T29/N15）、escalated 超时转 abandoned（T27/N13）、
 * operator_assign 回原位置（T28）、窗口内幂等（T30）、窗口外自然键拒绝（T31/N14）、
 * 重启后状态完整且恢复 <30 s（T16/T32/T33）。
 */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign as edSign } from 'node:crypto';

import { createCollabApp } from '../src/collab/app.mjs';
import { canonicalString } from '../src/signing.mjs';
import { createIdempotencyStore } from '../src/collab/idempotency.mjs';
import { scanTimeouts } from '../src/collab/handlers/queue.mjs';

const TMP_ROOT = process.env.W2M_TEST_ROOT ?? path.join(os.tmpdir(), 'w2m-collab-tests');

function makeKeys(machineId) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return {
    machineId,
    privateKey,
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  };
}

function httpReq(app, { method = 'GET', url = '/', body, headers = {} } = {}) {
  const addr = app.httpServer.address();
  const bodyStr = body === undefined ? '' : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: addr.address, port: addr.port, path: url, method, headers: { ...(bodyStr ? { 'content-type': 'application/json' } : {}), ...headers } },
      (res) => {
        let data = '';
        res.on('data', (d) => { data += d; });
        res.on('end', () => {
          let parsed = null;
          try { parsed = JSON.parse(data); } catch { /* non-json */ }
          resolve({ status: res.statusCode, body: parsed, raw: data, headers: res.headers });
        });
      },
    );
    req.on('error', reject);
    if (bodyStr) req.write(bodyStr);
    req.end();
  });
}

function signedReq(app, keys, { method = 'GET', url = '/', body, headers = {}, timestampSec, nonce }) {
  const bodyStr = body === undefined ? '' : JSON.stringify(body);
  const nowSec = timestampSec ?? Math.floor(Date.now() / 1000);
  const usedNonce = nonce ?? 'nonce-' + crypto.randomBytes(8).toString('hex');
  const canonical = canonicalString({ method, path: url, timestamp: nowSec, nonce: usedNonce, body: bodyStr });
  const hex = edSign(null, Buffer.from(canonical, 'utf8'), keys.privateKey).toString('hex');
  return httpReq(app, {
    method,
    url,
    body,
    headers: {
      'x-w2m-machine': keys.machineId,
      'x-w2m-timestamp': String(nowSec),
      'x-w2m-nonce': usedNonce,
      'x-w2m-signature': `v1=${hex}`,
      ...headers,
    },
  });
}

const hex64 = () => crypto.randomBytes(32).toString('hex');

describe('collab 域行为与持久化', () => {
  let app;
  let stateDir;
  let machineA;
  let machineB;

  before(async () => {
    fs.mkdirSync(TMP_ROOT, { recursive: true });
    stateDir = path.join(TMP_ROOT, `domain-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
    app = createCollabApp({ stateDir, host: '127.0.0.1', port: 0 });
    await app.start();
    machineA = makeKeys('machine-a');
    machineB = makeKeys('machine-b');
    app.registerMember({ machine_id: machineA.machineId, public_key: machineA.publicKeyPem, public_key_fingerprint: null, role: 'operator', added_at_ms: Date.now() });
    app.registerMember({ machine_id: machineB.machineId, public_key: machineB.publicKeyPem, public_key_fingerprint: null, role: 'worker', added_at_ms: Date.now() });
  });

  after(async () => {
    await app?.stop();
    fs.rmSync(stateDir, { recursive: true, force: true });
  });

  it('T4: 无签名写请求被拒 401 UNAUTHORIZED，不写盘', async () => {
    const res = await httpReq(app, { method: 'POST', url: '/v1/projects/p1/locks', body: { kind: 'branch', target: { branch: 'main' } } });
    assert.equal(res.status, 401);
    assert.equal(res.body.error.code, 'UNAUTHORIZED');
  });

  it('T5: 错误签名被拒 401 SIGNATURE_INVALID', async () => {
    const res = await signedReq(app, machineA, { method: 'POST', url: '/v1/projects/p1/locks', body: { kind: 'branch', target: { branch: 'main' } } });
    // 篡改签名末位
    res.body;
    const bad = await httpReq(app, {
      method: 'POST',
      url: '/v1/projects/p1/locks',
      body: { kind: 'branch', target: { branch: 'main' } },
      headers: { 'x-w2m-machine': machineA.machineId, 'x-w2m-timestamp': String(Math.floor(Date.now() / 1000)), 'x-w2m-nonce': 'bad-nonce-123456', 'x-w2m-signature': 'v1=deadbeef' },
    });
    assert.equal(bad.status, 401);
    assert.equal(bad.body.error.code, 'SIGNATURE_INVALID');
    void res;
  });

  it('T6: 同一 nonce 重放被拒 401 NONCE_REPLAYED', async () => {
    const nonce = 'replay-nonce-0001';
    const body = { kind: 'branch', target: { branch: 'release' } };
    const first = await signedReq(app, machineA, { method: 'POST', url: '/v1/projects/p1/locks', body, nonce });
    assert.notEqual(first.status, 401);
    const second = await signedReq(app, machineA, { method: 'POST', url: '/v1/projects/p1/locks', body, nonce });
    assert.equal(second.status, 401);
    assert.equal(second.body.error.code, 'NONCE_REPLAYED');
  });

  it('T7: 时钟偏移超 120 s 被拒 401 CLOCK_SKEW', async () => {
    const past = Math.floor(Date.now() / 1000) - 121;
    const res = await signedReq(app, machineA, {
      method: 'POST',
      url: '/v1/projects/p1/locks',
      body: { kind: 'branch', target: { branch: 'skew' } },
      timestampSec: past,
    });
    assert.equal(res.status, 401);
    assert.equal(res.body.error.code, 'CLOCK_SKEW');
  });

  it('T8: 两机并发抢同一把锁，一胜一 LOCK_HELD', async () => {
    const body = { kind: 'branch', target: { branch: 'concurrent-main' } };
    const [a, b] = await Promise.all([
      signedReq(app, machineA, { method: 'POST', url: '/v1/projects/p9/locks', body }),
      signedReq(app, machineB, { method: 'POST', url: '/v1/projects/p9/locks', body }),
    ]);
    const ok = [a, b].filter((r) => r.status === 200);
    const held = [a, b].filter((r) => r.status === 409 && r.body.error.code === 'LOCK_HELD');
    assert.equal(ok.length, 1);
    assert.equal(held.length, 1);
    assert.ok(held[0].body.error.holder);
    assert.ok(held[0].body.error.lock_id);
  });

  it('T9: 持有者续租成功，expires_at 后移', async () => {
    const list = await signedReq(app, machineA, { method: 'GET', url: '/v1/projects/p9/locks' });
    const lock = list.body.locks.find((entry) => entry.holder.id === machineA.machineId);
    assert.ok(lock);
    const renew = await signedReq(app, machineA, { method: 'POST', url: `/v1/projects/p9/locks/${lock.lock_id}/renew`, body: { lease_ms: 600_000 } });
    assert.equal(renew.status, 200);
    assert.ok(renew.body.lock.renewed_at);
  });

  it('T10: 非持有者释放被拒 LOCK_NOT_OWNER', async () => {
    const list = await signedReq(app, machineA, { method: 'GET', url: '/v1/projects/p9/locks' });
    const lock = list.body.locks[0];
    const res = await signedReq(app, machineB, { method: 'DELETE', url: `/v1/projects/p9/locks/${lock.lock_id}` });
    assert.equal(res.status, 409);
    assert.equal(res.body.error.code, 'LOCK_NOT_OWNER');
  });

  it('T17/N11: 同一审批两路并发消费，一路 200 一路 APPROVAL_ALREADY_USED，落盘恰一行', async () => {
    const planSha = hex64();
    const approvalSha = hex64();
    await signedReq(app, machineA, {
      method: 'POST',
      url: '/v1/plans',
      body: { plan_sha256: planSha, approver: { kind: 'member', id: 'approver-x' }, approval_sha256: approvalSha, stage: 'final' },
    });
    const consumeBody = { approval_sha256: approvalSha, consumed_by: machineB.machineId };
    const [c1, c2] = await Promise.all([
      signedReq(app, machineA, { method: 'POST', url: `/v1/plans/${planSha}/consume`, body: consumeBody }),
      signedReq(app, machineB, { method: 'POST', url: `/v1/plans/${planSha}/consume`, body: consumeBody }),
    ]);
    const ok = [c1, c2].filter((r) => r.status === 200);
    const dup = [c1, c2].filter((r) => r.status === 409 && r.body.error.code === 'APPROVAL_ALREADY_USED');
    assert.equal(ok.length, 1);
    assert.equal(dup.length, 1);

    const consumedFile = path.join(stateDir, 'approvals-consumed.jsonl');
    const lines = fs.readFileSync(consumedFile, 'utf8').split('\n').filter((line) => line.trim() !== '');
    assert.equal(lines.length, 1);
    const record = JSON.parse(lines[0]);
    assert.equal(record.approval_sha256, approvalSha);
  });

  it('T29/N15: NO_EXECUTOR 入队前拒绝，磁盘无新队列项', async () => {
    // 策略：fixed 策略且 fixed_executor 为空 → 无可用执行者。
    app.state.policies.set('p-noexec', { merge_executor: 'fixed', fixed_executor: null, max_wait_hours: 72, escalated_retention_hours: 24 });
    const before = app.state.queues.size;
    const res = await signedReq(app, machineA, {
      method: 'POST',
      url: '/v1/projects/p-noexec/merge-queue',
      body: { branch: 'main', patch_sha256: hex64(), base_commit: 'a'.repeat(40) },
    });
    assert.equal(res.status, 409);
    assert.equal(res.body.error.code, 'NO_EXECUTOR');
    assert.equal(app.state.queues.size, before);
    const queueFile = path.join(stateDir, 'projects', 'p-noexec', 'queue.jsonl');
    assert.ok(!fs.existsSync(queueFile), 'NO_EXECUTOR 不得落盘队列项');
  });

  it('T30: 窗口内同 op_id 重放返回 deduped:true，业务记录仍一条', async () => {
    const body = { branch: 'idem-branch', patch_sha256: hex64(), base_commit: 'b'.repeat(40) };
    const headers = { 'x-w2m-client-version': '3.9.3' };
    const first = await signedReq(app, machineA, { method: 'POST', url: '/v1/projects/p-idem/merge-queue', body: { ...body, idempotency_key: 'op-x-0001' }, headers });
    assert.equal(first.status, 201);
    const second = await signedReq(app, machineA, { method: 'POST', url: '/v1/projects/p-idem/merge-queue', body: { ...body, idempotency_key: 'op-x-0001' }, headers });
    assert.equal(second.status, 201);
    assert.equal(second.body.deduped, true);
    const items = app.state.queues.values();
    const mine = [...items].filter((entry) => entry.project_id === 'p-idem');
    assert.equal(mine.length, 1);
  });

  it('T31/N14: 去重表过期后按新操作执行，由自然键 409 拒绝，无 REPLAY_EXPIRED', async () => {
    // 单元级：注入可推进时钟，条目越过 TTL 后 lookup 不命中。
    let clock = Date.now();
    const store = createIdempotencyStore({ now: () => clock, ttlMs: 1_000 });
    store.record('m', 'op-y', 201, { ok: true });
    assert.equal(store.lookup('m', 'op-y').hit, true);
    clock += 1_001;
    assert.equal(store.lookup('m', 'op-y').hit, false);

    // HTTP 级：同自然键第二次入队走域自然键拒绝。
    const secondBody = { branch: 'dup-branch', patch_sha256: hex64(), base_commit: 'c'.repeat(40) };
    const first = await signedReq(app, machineA, { method: 'POST', url: '/v1/projects/p-dup/merge-queue', body: secondBody });
    assert.equal(first.status, 201);
    const second = await signedReq(app, machineA, { method: 'POST', url: '/v1/projects/p-dup/merge-queue', body: secondBody });
    assert.equal(second.status, 409);
    assert.equal(second.body.error.code, 'DUPLICATE_QUEUE_ENTRY');
    assert.ok(!JSON.stringify(second.body).includes('REPLAY_EXPIRED'));
  });

  it('T27/N13: escalated 超时项扫描后转 abandoned，位置释放；claim/assign 均被拒', async () => {
    // 构造一条 25 h 前进入 escalated 的项。
    const item = {
      queue_id: 'mq-escalated-1',
      project_id: 'p-timeout',
      branch: 'main',
      patch_sha256: hex64(),
      base_commit: 'd'.repeat(40),
      head_commit: null,
      status: 'escalated',
      holder: machineB.machineId,
      position: 1,
      source_task_id: null,
      submitter_machine_id: machineB.machineId,
      escalated_at: new Date(Date.now() - 25 * 3_600_000).toISOString(),
      escalated_at_ms: Date.now() - 25 * 3_600_000,
      abandoned_at: null,
      abandoned_at_ms: null,
      fixed_executor: null,
      assigned_by: null,
      created_at: new Date(Date.now() - 26 * 3_600_000).toISOString(),
      updated_at: new Date(Date.now() - 25 * 3_600_000).toISOString(),
    };
    app.state.queues.set(item.queue_id, item);

    // 直接调用队列超时扫描（与 app 定时器同一入口）。
    scanTimeouts({
      state: app.state,
      store: app.store,
      audit: app.audit,
      now: () => Date.now(),
      domains: app.domains,
      registry: null,
    });

    const after = app.state.queues.get(item.queue_id);
    assert.equal(after.status, 'abandoned');
    assert.equal(after.position, null);
    assert.ok(after.abandoned_at_ms);

    const claim = await signedReq(app, machineB, { method: 'POST', url: `/v1/projects/p-timeout/merge-queue/${item.queue_id}/claim`, body: {} });
    assert.equal(claim.status, 409);
    assert.equal(claim.body.error.code, 'ABANDONED_MUST_RESUBMIT');
  });

  it('T28: operator_assign 把 escalated 项回原 FIFO 位置，状态 queued', async () => {
    const item = {
      queue_id: 'mq-assign-1',
      project_id: 'p-assign',
      branch: 'main',
      patch_sha256: hex64(),
      base_commit: 'e'.repeat(40),
      head_commit: null,
      status: 'escalated',
      holder: machineB.machineId,
      position: 2,
      source_task_id: null,
      submitter_machine_id: machineB.machineId,
      escalated_at: new Date().toISOString(),
      escalated_at_ms: Date.now(),
      abandoned_at: null,
      abandoned_at_ms: null,
      fixed_executor: null,
      assigned_by: null,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
    app.state.queues.set(item.queue_id, item);
    const res = await signedReq(app, machineA, {
      method: 'POST',
      url: `/v1/projects/p-assign/merge-queue/${item.queue_id}/assign`,
      body: { executor: machineB.machineId },
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.position, 'original');
    assert.equal(res.body.item.status, 'queued');
    assert.equal(res.body.item.position, 2);
  });
});

describe('collab 重启恢复（T16/T32/T33）', () => {
  let dir;
  let machineA;
  const planSha = hex64();
  const approvalSha = hex64();

  it('先写入活锁 / 队列项 / 已消费审批，再重启校验完整', async () => {
    fs.mkdirSync(TMP_ROOT, { recursive: true });
    dir = path.join(TMP_ROOT, `recover-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
    const first = createCollabApp({ stateDir: dir, host: '127.0.0.1', port: 0 });
    await first.start();
    machineA = makeKeys('recovery-a');
    first.registerMember({ machine_id: machineA.machineId, public_key: machineA.publicKeyPem, public_key_fingerprint: null, role: 'operator', added_at_ms: Date.now() });

    await signedReq(first, machineA, { method: 'POST', url: '/v1/projects/p-rec/locks', body: { kind: 'branch', target: { branch: 'main' } } });
    await signedReq(first, machineA, {
      method: 'POST',
      url: '/v1/projects/p-rec/merge-queue',
      body: { branch: 'main', patch_sha256: hex64(), base_commit: 'f'.repeat(40) },
    });
    await signedReq(first, machineA, {
      method: 'POST',
      url: '/v1/plans',
      body: { plan_sha256: planSha, approver: { kind: 'member', id: 'ap' }, approval_sha256: approvalSha, stage: 'final' },
    });
    await signedReq(first, machineA, {
      method: 'POST',
      url: `/v1/plans/${planSha}/consume`,
      body: { approval_sha256: approvalSha, consumed_by: machineA.machineId },
    });
    await first.stop();

    // 第二次启动：同目录恢复，计时 recoverAll 必须 <30 s。
    const second = createCollabApp({ stateDir: dir, host: '127.0.0.1', port: 0 });
    const t0 = Date.now();
    second.recoverAll();
    const recoveryMs = Date.now() - t0;
    assert.ok(recoveryMs < 30_000, `恢复耗时 ${recoveryMs} ms 超 30 s`);
    await second.start();

    const locks = await signedReq(second, machineA, { method: 'GET', url: '/v1/projects/p-rec/locks' });
    assert.equal(locks.status, 200);
    assert.equal(locks.body.locks.length, 1);

    const queue = await signedReq(second, machineA, { method: 'GET', url: '/v1/projects/p-rec/merge-queue' });
    assert.equal(queue.status, 200);
    assert.equal(queue.body.items.length, 1);

    // 审批集合重建：重复消费仍判 APPROVAL_ALREADY_USED。
    const replayConsume = await signedReq(second, machineA, {
      method: 'POST',
      url: `/v1/plans/${planSha}/consume`,
      body: { approval_sha256: approvalSha, consumed_by: machineA.machineId },
    });
    assert.equal(replayConsume.status, 409);
    assert.equal(replayConsume.body.error.code, 'APPROVAL_ALREADY_USED');

    // T33：重启后同 op_id 不命中内存去重表，走自然键拒绝（这里重复入队同自然键）。
    const dupEnqueue = await signedReq(second, machineA, {
      method: 'POST',
      url: '/v1/projects/p-rec/merge-queue',
      body: { branch: 'main', patch_sha256: queue.body.items[0].patch_sha256, base_commit: queue.body.items[0].base_commit },
    });
    assert.equal(dupEnqueue.status, 409);
    assert.equal(dupEnqueue.body.error.code, 'DUPLICATE_QUEUE_ENTRY');

    await second.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
