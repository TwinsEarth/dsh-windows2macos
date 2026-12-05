/**
 * 舰队自助入网 —— 成员公钥注册 + 房间事件读回（E2E，进程内真 HTTP）。
 *
 * 覆盖两个缺口：
 * 1) `POST /v1/members`：operator 用引导钥为任意机器登记 Ed25519 公钥，即刻落 members.json，
 *    重复注册幂等、换钥冲突 409、非 operator 403、非 Ed25519 422；
 * 2) `GET /v1/projects/:id/events?since=`：项目成员才能读，非成员 403，分页与 latest_seq 正确。
 *
 * 只用内存密钥对；测试结束删除状态目录，私钥不落盘。
 */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { generateKeyPairSync, sign as edSign } from 'node:crypto';
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';

import { createCollabApp } from '../src/collab/app.mjs';
import { canonicalString } from '../src/signing.mjs';

const TMP_ROOT = process.env.W2M_TEST_ROOT ?? path.join(os.tmpdir(), 'w2m-collab-tests');

function makeKeyPair(machineId) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return { machineId, publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(), privateKey };
}

let nonceCounter = 0;
function signedHeaders(keys, { method, path: urlPath, body = '' }) {
  const timestamp = Math.floor(Date.now() / 1000);
  nonceCounter += 1;
  const nonce = `enroll-${process.pid}-${nonceCounter}`.padEnd(16, 'x');
  const canonical = canonicalString({ method, path: urlPath, timestamp, nonce, body });
  const hex = edSign(null, Buffer.from(canonical, 'utf8'), keys.privateKey).toString('hex');
  return {
    'x-w2m-machine': keys.machineId,
    'x-w2m-timestamp': String(timestamp),
    'x-w2m-nonce': nonce,
    'x-w2m-signature': `v1=${hex}`,
  };
}

function request(app, { method = 'GET', url = '/', body, keys } = {}) {
  const addr = app.httpServer.address();
  const bodyStr = body === undefined ? '' : JSON.stringify(body);
  const headers = {
    ...(bodyStr ? { 'content-type': 'application/json' } : {}),
    ...(keys ? signedHeaders(keys, { method, path: url, body: bodyStr }) : {}),
  };
  return new Promise((resolve, reject) => {
    const req = http.request({ host: addr.address, port: addr.port, path: url, method, headers }, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => {
        let parsed = null;
        try { parsed = JSON.parse(data); } catch { /* non-json */ }
        resolve({ status: res.statusCode, body: parsed, raw: data });
      });
    });
    req.on('error', reject);
    if (bodyStr) req.write(bodyStr);
    req.end();
  });
}

describe('舰队自助入网：成员注册 + 事件读回', () => {
  const operator = makeKeyPair('bootstrap-operator');
  const hsd = makeKeyPair('m-hsd-0001');
  const im2a = makeKeyPair('m-im2a-0002');
  const stranger = makeKeyPair('m-stranger-0003');
  const rsa = makeKeyPair('m-rsa-0004');
  const rsaKeys = generateKeyPairSync('rsa', { modulusLength: 2048 });
  rsa.publicKeyPem = rsaKeys.publicKey.export({ type: 'spki', format: 'pem' }).toString();

  let app;
  let stateDir;
  let projectId;

  before(async () => {
    fs.mkdirSync(TMP_ROOT, { recursive: true });
    stateDir = path.join(TMP_ROOT, `enroll-${process.pid}-${Math.random().toString(36).slice(2, 8)}`);
    app = createCollabApp({ stateDir, host: '127.0.0.1', port: 0, operatorPubkeyPem: operator.publicKeyPem });
    await app.start();
    const created = await request(app, { method: 'POST', url: '/v1/projects', keys: operator, body: { name: 'fleet-enroll' } });
    assert.equal(created.status, 200, created.raw);
    projectId = created.body.project.project.project_id;
  });

  after(async () => {
    await app?.stop();
    fs.rmSync(stateDir, { recursive: true, force: true });
  });

  it('operator 为 HSD 登记公钥：created:true，响应不含私钥与公钥正文', async () => {
    const res = await request(app, {
      method: 'POST',
      url: '/v1/members',
      keys: operator,
      body: { machine_id: hsd.machineId, public_key: hsd.publicKeyPem, role: 'worker' },
    });
    assert.equal(res.status, 200, res.raw);
    assert.equal(res.body.created, true);
    assert.equal(res.body.member.machine_id, hsd.machineId);
    assert.match(res.body.member.public_key_fingerprint, /^[A-Za-z0-9+/=]{40,}$/);
    assert.ok(!res.raw.includes('PRIVATE'));
    assert.ok(!res.raw.includes('BEGIN PUBLIC KEY'));
  });

  it('注册即刻落盘：members.json 里能读到该机器（无需重启）', () => {
    const rows = JSON.parse(fs.readFileSync(path.join(stateDir, 'members.json'), 'utf8'));
    const row = rows.find((entry) => entry.machine_id === hsd.machineId);
    assert.ok(row, 'members.json 缺少新登记机器');
    assert.equal(row.role, 'worker');
    assert.ok(row.public_key.includes('BEGIN PUBLIC KEY'));
  });

  it('重复注册同一把公钥是幂等的（created:false）', async () => {
    const res = await request(app, {
      method: 'POST',
      url: '/v1/members',
      keys: operator,
      body: { machine_id: hsd.machineId, public_key: hsd.publicKeyPem, role: 'worker' },
    });
    assert.equal(res.status, 200, res.raw);
    assert.equal(res.body.created, false);
    assert.equal(res.body.changed, false);
  });

  it('同一机器换一把公钥 → 409 MEMBER_KEY_CONFLICT', async () => {
    const other = makeKeyPair(hsd.machineId);
    const res = await request(app, {
      method: 'POST',
      url: '/v1/members',
      keys: operator,
      body: { machine_id: hsd.machineId, public_key: other.publicKeyPem, role: 'worker' },
    });
    assert.equal(res.status, 409, res.raw);
    assert.equal(res.body.error.code, 'MEMBER_KEY_CONFLICT');
  });

  it('非 Ed25519（RSA）公钥 → 422 UNSUPPORTED_KEY_TYPE', async () => {
    const res = await request(app, {
      method: 'POST',
      url: '/v1/members',
      keys: operator,
      body: { machine_id: rsa.machineId, public_key: rsa.publicKeyPem, role: 'worker' },
    });
    assert.equal(res.status, 422, res.raw);
    assert.equal(res.body.error.code, 'UNSUPPORTED_KEY_TYPE');
  });

  it('member 身份不能注册成员（403 OPERATOR_REQUIRED）', async () => {
    const res = await request(app, {
      method: 'POST',
      url: '/v1/members',
      keys: hsd,
      body: { machine_id: im2a.machineId, public_key: im2a.publicKeyPem, role: 'worker' },
    });
    assert.equal(res.status, 403, res.raw);
    assert.equal(res.body.error.code, 'OPERATOR_REQUIRED');
  });

  it('已登记机器可直接签名写入 project room（不重启、不手工改文件）', async () => {
    const added = await request(app, {
      method: 'POST',
      url: `/v1/projects/${projectId}/members`,
      keys: operator,
      body: { member: { kind: 'machine', id: hsd.machineId }, role: 'worker' },
    });
    assert.equal(added.status, 200, added.raw);

    const wrote = await request(app, {
      method: 'POST',
      url: `/v1/projects/${projectId}/events`,
      keys: hsd,
      body: { client_seq: 1, type: 'fleet.hsd', payload: { summary: 'HSD 入网写入' } },
    });
    assert.equal(wrote.status, 200, wrote.raw);
    assert.equal(wrote.body.event.actor.id, hsd.machineId);
  });

  it('成员可读回房间事件：latest_seq 覆盖自己刚写的那条', async () => {
    const res = await request(app, { url: `/v1/projects/${projectId}/events`, keys: hsd });
    assert.equal(res.status, 200, res.raw);
    assert.equal(res.body.role, 'worker');
    const types = res.body.events.map((event) => event.type);
    assert.ok(types.includes('project.created'));
    assert.ok(types.includes('fleet.hsd'));
    const last = res.body.events.at(-1);
    assert.equal(last.actor.id, hsd.machineId);
    assert.equal(res.body.latest_seq, last.seq);
    assert.equal(res.body.truncated, false);
  });

  it('since 严格大于该 seq：只返回增量', async () => {
    const all = await request(app, { url: `/v1/projects/${projectId}/events`, keys: hsd });
    const lastSeq = all.body.latest_seq;
    const res = await request(app, { url: `/v1/projects/${projectId}/events?since=${lastSeq}`, keys: hsd });
    assert.equal(res.status, 200, res.raw);
    assert.deepEqual(res.body.events, []);
    assert.equal(res.body.next_seq, lastSeq);
    assert.equal(res.body.latest_seq, lastSeq);
  });

  it('非法 since 参数 → 400 INVALID_SINCE', async () => {
    const res = await request(app, { url: `/v1/projects/${projectId}/events?since=-1`, keys: hsd });
    assert.equal(res.status, 400, res.raw);
    assert.equal(res.body.error.code, 'INVALID_SINCE');
  });

  it('已登记但不是项目成员的机器读房间 → 403 NOT_A_MEMBER', async () => {
    const reg = await request(app, {
      method: 'POST',
      url: '/v1/members',
      keys: operator,
      body: { machine_id: stranger.machineId, public_key: stranger.publicKeyPem, role: 'worker' },
    });
    assert.equal(reg.status, 200, reg.raw);
    const res = await request(app, { url: `/v1/projects/${projectId}/events`, keys: stranger });
    assert.equal(res.status, 403, res.raw);
    assert.equal(res.body.error.code, 'NOT_A_MEMBER');
  });

  it('已登记但不是项目成员的机器写房间 → 403 NOT_A_MEMBER（写面不能绕过成员校验）', async () => {
    const res = await request(app, {
      method: 'POST',
      url: `/v1/projects/${projectId}/events`,
      keys: stranger,
      body: { client_seq: 1, type: 'fleet.stranger', payload: { summary: '不该写进来' } },
    });
    assert.equal(res.status, 403, res.raw);
    assert.equal(res.body.error.code, 'NOT_A_MEMBER');
    const room = await request(app, { url: `/v1/projects/${projectId}/events`, keys: hsd });
    assert.ok(!room.body.events.some((event) => event.type === 'fleet.stranger'));
  });

  it('历史口径 kind:"member" 登记的成员仍可用（machine/member 同族）', async () => {
    const added = await request(app, {
      method: 'POST',
      url: `/v1/projects/${projectId}/members`,
      keys: operator,
      body: { member: { kind: 'member', id: im2a.machineId }, role: 'worker' },
    });
    assert.equal(added.status, 200, added.raw);
    const reg = await request(app, {
      method: 'POST',
      url: '/v1/members',
      keys: operator,
      body: { machine_id: im2a.machineId, public_key: im2a.publicKeyPem, role: 'worker' },
    });
    assert.equal(reg.status, 200, reg.raw);
    const wrote = await request(app, {
      method: 'POST',
      url: `/v1/projects/${projectId}/events`,
      keys: im2a,
      body: { client_seq: 1, type: 'fleet.im2a', payload: { summary: 'IM2A 写入' } },
    });
    assert.equal(wrote.status, 200, wrote.raw);
    const room = await request(app, { url: `/v1/projects/${projectId}/events`, keys: im2a });
    assert.equal(room.status, 200, room.raw);
    assert.ok(room.body.events.some((event) => event.type === 'fleet.im2a'));
  });

  it('注册后重启（stop→start）成员仍在：公私钥登记不依赖热启动', async () => {
    await app.stop();
    app = createCollabApp({ stateDir, host: '127.0.0.1', port: 0, operatorPubkeyPem: operator.publicKeyPem });
    await app.start();
    const res = await request(app, {
      method: 'POST',
      url: '/v1/members',
      keys: operator,
      body: { machine_id: hsd.machineId, public_key: hsd.publicKeyPem, role: 'worker' },
    });
    assert.equal(res.status, 200, res.raw);
    assert.equal(res.body.created, false, '重启后应识别为已登记');
    const room = await request(app, { url: `/v1/projects/${projectId}/events`, keys: hsd });
    assert.equal(room.status, 200, room.raw);
    assert.ok(room.body.events.some((event) => event.type === 'fleet.hsd'));
  });
});
