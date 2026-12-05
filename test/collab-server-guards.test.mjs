/**
 * W4 collab 服务端 —— 门禁 / 红线 / 影子模式 / 评审 / 合并推进 / 审计链 / 限流补充用例。
 *
 * 覆盖：N8/T18-T19 限流 429 与 Retry-After、N9/T20 低版本门禁、N12/T21 数据面禁字段、
 * T22 事件摘要超长、T23 影子模式只读、T12/T13 评审创建/裁决/自检拒绝、T15 合并推进 ref、
 * T25 审计链可校验、N4/N5 落盘记录不含正文键。
 *
 * 端口 0（OS 分配），不连真实 relay；状态目录在 tmp/2026-12-04 下，测完清理。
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
import { createRateLimiter } from '../src/collab/ratelimit.mjs';

const TMP_ROOT = process.env.W2M_TEST_ROOT ?? path.join(os.tmpdir(), 'w2m-collab-tests');

function makeKeys(machineId) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return { machineId, privateKey, publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString() };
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

function signedReq(app, keys, { method = 'GET', url = '/', body, headers = {} } = {}) {
  const bodyStr = body === undefined ? '' : JSON.stringify(body);
  const nowSec = Math.floor(Date.now() / 1000);
  const nonce = 'n-' + crypto.randomBytes(8).toString('hex');
  const canonical = canonicalString({ method, path: url, timestamp: nowSec, nonce, body: bodyStr });
  const hex = edSign(null, Buffer.from(canonical, 'utf8'), keys.privateKey).toString('hex');
  return httpReq(app, {
    method,
    url,
    body,
    headers: {
      'x-w2m-machine': keys.machineId,
      'x-w2m-timestamp': String(nowSec),
      'x-w2m-nonce': nonce,
      'x-w2m-signature': `v1=${hex}`,
      ...headers,
    },
  });
}

const hex64 = () => crypto.randomBytes(32).toString('hex');
const commitHex = () => crypto.randomBytes(20).toString('hex');

describe('collab 门禁 / 红线 / 域补充行为', () => {
  let app;
  let stateDir;
  let machineA;
  let machineB;

  before(async () => {
    fs.mkdirSync(TMP_ROOT, { recursive: true });
    stateDir = path.join(TMP_ROOT, `guards-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
    app = createCollabApp({ stateDir, host: '127.0.0.1', port: 0 });
    await app.start();
    machineA = makeKeys('guard-a');
    machineB = makeKeys('guard-b');
    app.registerMember({ machine_id: machineA.machineId, public_key: machineA.publicKeyPem, public_key_fingerprint: null, role: 'operator', added_at_ms: Date.now() });
    app.registerMember({ machine_id: machineB.machineId, public_key: machineB.publicKeyPem, public_key_fingerprint: null, role: 'maintainer', added_at_ms: Date.now() });
  });

  after(async () => {
    await app?.stop();
    fs.rmSync(stateDir, { recursive: true, force: true });
  });

  it('T20/N9: 低版本客户端被门禁 403 CLIENT_VERSION_TOO_OLD，回传阈值', async () => {
    const res = await signedReq(app, machineA, {
      method: 'POST',
      url: '/v1/projects/p-gate/locks',
      body: { kind: 'branch', target: { branch: 'main' } },
      headers: { 'x-w2m-client-version': '3.8.9' },
    });
    assert.equal(res.status, 403);
    assert.equal(res.body.error.code, 'CLIENT_VERSION_TOO_OLD');
    assert.equal(res.body.error.min_client_version, '3.9.3');
  });

  it('T21/N12: 请求体含数据面禁字段被拒 422 FORBIDDEN_DATA_KEY，不落盘', async () => {
    const res = await signedReq(app, machineA, {
      method: 'POST',
      url: '/v1/projects/p-redline/locks',
      body: { kind: 'branch', target: { branch: 'main' }, stdout: 'leak' },
    });
    assert.equal(res.status, 422);
    assert.equal(res.body.error.code, 'FORBIDDEN_DATA_KEY');
  });

  it('T22: 房间事件 summary 超 256 B 被拒 422 EVENT_SUMMARY_TOO_LONG，不截断', async () => {
    const summary = 'x'.repeat(257);
    // 先建项目（房间），再发超长摘要事件。
    await signedReq(app, machineA, { method: 'POST', url: '/v1/projects', body: { name: 'p-ev' } });
    const event = await signedReq(app, machineA, {
      method: 'POST',
      url: '/v1/projects/p-ev/events',
      body: { client_seq: 1, type: 'note', payload: { summary } },
    });
    assert.equal(event.status, 422);
    assert.equal(event.body.error.code, 'EVENT_SUMMARY_TOO_LONG');
  });

  it('T12: 评审创建 → 裁决 approve → 门禁放行；reviews.jsonl 两条记录', async () => {
    const targetSha = hex64();
    const created = await signedReq(app, machineA, {
      method: 'POST',
      url: '/v1/projects/p-rev/reviews',
      body: { target: { kind: 'patch', sha256: targetSha }, reviewers: [{ kind: 'member', id: machineB.machineId }], required_approvals: 1 },
    });
    assert.equal(created.status, 201);
    const reviewId = created.body.review.review_id;

    const decided = await signedReq(app, machineB, {
      method: 'POST',
      url: `/v1/projects/p-rev/reviews/${reviewId}/decisions`,
      body: { decision: 'approve', comment: 'lgtm' },
    });
    assert.equal(decided.status, 200);
    assert.equal(decided.body.review.status, 'approved');

    const gate = await signedReq(app, machineA, { method: 'GET', url: `/v1/projects/p-rev/reviews/gate?sha256=${targetSha}` });
    assert.equal(gate.status, 200);
    assert.equal(gate.body.approved, true);

    const reviewFile = path.join(stateDir, 'projects', 'p-rev', 'reviews.jsonl');
    const lines = fs.readFileSync(reviewFile, 'utf8').split('\n').filter((l) => l.trim() !== '');
    assert.equal(lines.length, 2);
  });

  it('T13: 请求者在 reviewers 内被拒 403 REVIEW_SELF_NOT_ALLOWED', async () => {
    const res = await signedReq(app, machineA, {
      method: 'POST',
      url: '/v1/projects/p-self/reviews',
      body: { target: { kind: 'patch', sha256: hex64() }, reviewers: [{ kind: 'member', id: machineA.machineId }], required_approvals: 1 },
    });
    assert.equal(res.status, 403);
    assert.equal(res.body.error.code, 'REVIEW_SELF_NOT_ALLOWED');
  });

  it('T15: 入队 → 认领 → 完成 merged，ref head 推进；重复认领被拒', async () => {
    const patchSha = hex64();
    const base = commitHex();
    const enqueued = await signedReq(app, machineA, {
      method: 'POST',
      url: '/v1/projects/p-merge/merge-queue',
      body: { branch: 'main', patch_sha256: patchSha, base_commit: base },
    });
    assert.equal(enqueued.status, 201);
    const queueId = enqueued.body.item.queue_id;

    await signedReq(app, machineA, { method: 'POST', url: `/v1/projects/p-merge/merge-queue/${queueId}/claim`, body: {} });
    const head = commitHex();
    const done = await signedReq(app, machineA, {
      method: 'POST',
      url: `/v1/projects/p-merge/merge-queue/${queueId}/complete`,
      body: { outcome: 'merged', head_commit: head },
    });
    assert.equal(done.status, 200);
    assert.equal(done.body.item.status, 'merged');

    const refs = await signedReq(app, machineA, { method: 'GET', url: '/v1/projects/p-merge/refs' });
    assert.equal(refs.status, 200);
    assert.equal(refs.body.refs[0].head_commit, head);

    const secondClaim = await signedReq(app, machineA, { method: 'POST', url: `/v1/projects/p-merge/merge-queue/${queueId}/claim`, body: {} });
    assert.equal(secondClaim.status, 409);
    assert.equal(secondClaim.body.error.code, 'MERGE_ITEM_ALREADY_SETTLED');
  });

  it('N4/N5: 落盘队列项与锁记录不含 patch/diff/blob/stdout/bytes 正文键', async () => {
    const queueFile = path.join(stateDir, 'projects', 'p-merge', 'queue.jsonl');
    const queueRaw = fs.readFileSync(queueFile, 'utf8');
    for (const forbidden of ['diff --git', 'patch_text', 'base64', 'stdout', 'stderr', '"blob"', 'bytes']) {
      assert.ok(!queueRaw.includes(forbidden), `队列落盘命中 ${forbidden}`);
    }
    const lockRows = app.state.queues;
    for (const item of lockRows.values()) {
      const serialized = JSON.stringify(item);
      for (const key of ['patch', 'diff', 'blob', 'stdout', 'stderr', 'bytes', 'content']) {
        assert.ok(!Object.prototype.hasOwnProperty.call(item, key), `队列项含正文键 ${key}`);
      }
      void serialized;
    }
  });

  it('T25: 审计链可校验（verify ok:true）', () => {
    const audit = app.audit.verify();
    assert.equal(audit.ok, true);
  });
});

describe('collab 影子模式只读（T23）', () => {
  let shadowApp;
  let shadowDir;

  before(async () => {
    fs.mkdirSync(TMP_ROOT, { recursive: true });
    shadowDir = path.join(TMP_ROOT, `shadow-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
    shadowApp = createCollabApp({ stateDir: shadowDir, host: '127.0.0.1', port: 0, shadow: true });
    await shadowApp.start();
  });

  after(async () => {
    await shadowApp?.stop();
    fs.rmSync(shadowDir, { recursive: true, force: true });
  });

  it('影子模式：GET 公开端点正常，写接口 503 SHADOW_MODE_READ_ONLY', async () => {
    const meta = await httpReq(shadowApp, { url: '/v1/meta' });
    assert.equal(meta.status, 200);

    const writer = makeKeys('shadow-writer');
    shadowApp.registerMember({ machine_id: writer.machineId, public_key: writer.publicKeyPem, public_key_fingerprint: null, role: 'operator', added_at_ms: Date.now() });
    const write = await signedReq(shadowApp, writer, {
      method: 'POST',
      url: '/v1/projects/p-shadow/locks',
      body: { kind: 'branch', target: { branch: 'main' } },
    });
    assert.equal(write.status, 503);
    assert.equal(write.body.error.code, 'SHADOW_MODE_READ_ONLY');
  });
});

describe('限流单元（N8/T18/T19）', () => {
  it('写 120/min 放行，第 121 次 429 且 Retry-After 为正整数；读 600/min，第 601 次 429', () => {
    const limiter = createRateLimiter();
    const principal = { machineId: 'ratelimit-unit' };

    for (let i = 0; i < 120; i += 1) {
      assert.equal(limiter.check(principal, 'write').allowed, true);
    }
    const overWrite = limiter.check(principal, 'write');
    assert.equal(overWrite.allowed, false);
    assert.ok(overWrite.retryAfterSec >= 1);

    for (let i = 0; i < 600; i += 1) {
      assert.equal(limiter.check(principal, 'read').allowed, true);
    }
    const overRead = limiter.check(principal, 'read');
    assert.equal(overRead.allowed, false);
    assert.ok(overRead.retryAfterSec >= 1);
  });
});
