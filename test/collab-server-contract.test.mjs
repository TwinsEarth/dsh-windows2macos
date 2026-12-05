/**
 * W4 collab 服务端 —— 契约面 / 路由隔离 / 回环指标测试。
 *
 * 覆盖：T1 meta 形状、T2 healthz 只出计数、T3 status 不含拓扑、/metrics 仅回环、
 * §2.1 全 86 条 relay 路由表驱动（relay 独有路径必须 404；collab 自有同路径豁免并单独断言）。
 *
 * 测试端口 0（OS 分配），不连接任何真实 relay；状态目录在 tmp/2026-12-04 下，测完清理。
 */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';

import { createCollabApp } from '../src/collab/app.mjs';

const TMP_ROOT = process.env.W2M_TEST_ROOT ?? path.join(os.tmpdir(), 'w2m-collab-tests');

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

class FakeRes {
  constructor() { this.statusCode = 200; this.headers = {}; this.body = ''; this.done = false; }
  setHeader(k, v) { this.headers[k] = v; }
  writeHead(s) { this.statusCode = s; }
  end(data) { this.body = data ?? ''; this.done = true; }
}

/** §2.1 全 86 条 relay 路由。overlap=true 表示 collab 自有同路径（不同服务），不参与 404 断言。 */
const RELAY_ROUTES = [
  { method: 'GET', path: '/healthz', overlap: true }, // R1 collab 自有 /healthz
  { method: 'POST', path: '/v1/pair' },
  { method: 'GET', path: '/v1/cluster/ping' },
  { method: 'GET', path: '/v1/cluster/snapshot' },
  { method: 'GET', path: '/v1/cluster/devices' },
  { method: 'GET', path: '/v1/cluster/chat' },
  { method: 'GET', path: '/v1/cluster/projects' },
  { method: 'POST', path: '/v1/tasks/t-1/cancel' },
  { method: 'PUT', path: '/v1/fleet/members/m-1' },
  { method: 'GET', path: '/metrics', overlap: true }, // R10 collab 自有 /metrics（仅回环）
  { method: 'POST', path: '/v1/task' },
  { method: 'GET', path: '/v1/fleet/admission/req-1' },
  { method: 'GET', path: '/v1/fleet/admission/challenge' },
  { method: 'POST', path: '/v1/fleet/admission/request' },
  { method: 'POST', path: '/v1/runtime/reap' },
  { method: 'POST', path: '/v1/projects', overlap: true }, // R16 collab 自有 POST /v1/projects
  { method: 'POST', path: '/v1/projects/p1/members', overlap: true },
  { method: 'POST', path: '/v1/projects/p1/members/remove', overlap: true },
  { method: 'POST', path: '/v1/projects/p1/members/role', overlap: true },
  { method: 'POST', path: '/v1/projects/p1/settings' },
  { method: 'POST', path: '/v1/projects/p1/events', overlap: true },
  { method: 'GET', path: '/v1/projects/p1/reviews', overlap: true },
  { method: 'GET', path: '/v1/projects/p1/reviews/rv-000001', overlap: true },
  { method: 'GET', path: '/v1/projects/p1/reviews/gate', overlap: true },
  { method: 'POST', path: '/v1/projects/p1/reviews', overlap: true },
  { method: 'POST', path: '/v1/projects/p1/reviews/rv-000001/decisions', overlap: true },
  { method: 'GET', path: '/v1/fleets' },
  { method: 'GET', path: '/v1/grants' },
  { method: 'POST', path: '/v1/grants/revoke' },
  { method: 'GET', path: '/v1/projects/p1/refs', overlap: true },
  { method: 'POST', path: '/v1/projects/p1/refs/advance', overlap: true },
  { method: 'GET', path: '/v1/projects/p1/merge-queue', overlap: true },
  { method: 'POST', path: '/v1/projects/p1/merge-queue', overlap: true },
  { method: 'POST', path: '/v1/projects/p1/merge-queue/mq-000001/claim', overlap: true },
  { method: 'POST', path: '/v1/projects/p1/merge-queue/mq-000001/release', overlap: true },
  { method: 'POST', path: '/v1/projects/p1/merge-queue/mq-000001/complete', overlap: true },
  { method: 'GET', path: '/v1/projects/p1/board' },
  { method: 'GET', path: '/v1/projects/p1/artifacts' },
  { method: 'POST', path: '/v1/projects/p1/artifacts' },
  { method: 'GET', path: '/v1/projects/p1/decisions' },
  { method: 'POST', path: '/v1/projects/p1/decisions' },
  { method: 'GET', path: '/v1/projects/p1/memory' },
  { method: 'PUT', path: '/v1/projects/p1/memory' },
  { method: 'GET', path: '/v1/projects/p1/notifications' },
  { method: 'GET', path: '/v1/projects/p1/notifications/unread' },
  { method: 'POST', path: '/v1/projects/p1/notifications/read' },
  { method: 'GET', path: '/v1/projects/p1/stream' },
  { method: 'GET', path: '/v1/turn-credentials' },
  { method: 'GET', path: '/v1/projects/p1/locks', overlap: true },
  { method: 'POST', path: '/v1/projects/p1/locks', overlap: true },
  { method: 'POST', path: '/v1/projects/p1/locks/lk-000001/renew', overlap: true },
  { method: 'DELETE', path: '/v1/projects/p1/locks/lk-000001', overlap: true },
  { method: 'GET', path: '/v1/projects', overlap: true },
  { method: 'GET', path: '/v1/projects/p1' },
  { method: 'GET', path: '/v1/projects/p1/events', overlap: true }, // collab 自有 GET /v1/projects/:id/events
  { method: 'GET', path: '/v1/fleet/members' },
  { method: 'GET', path: '/v1/fleet/read/s-1' },
  { method: 'GET', path: '/v1/stream' },
  { method: 'POST', path: '/v1/heartbeat' },
  { method: 'POST', path: '/v1/result' },
  { method: 'GET', path: '/v1/devices' },
  { method: 'GET', path: '/v1/tasks' },
  { method: 'POST', path: '/v1/peer/announce' },
  { method: 'POST', path: '/v1/peer/invite' },
  { method: 'GET', path: '/v1/peer/invites' },
  { method: 'POST', path: '/v1/peer/invite/inv-1/accept' },
  { method: 'POST', path: '/v1/peer/invite/inv-1/decline' },
  { method: 'GET', path: '/v1/peer/invite/inv-1/status' },
  { method: 'GET', path: '/v1/peer/m-1' },
  { method: 'GET', path: '/v1/agents/m-1/status' },
  { method: 'GET', path: '/v1/tasks/t-1/report' },
  { method: 'GET', path: '/v1/tasks/t-1' },
  { method: 'GET', path: '/v1/fleet/admission/pending' },
  { method: 'POST', path: '/v1/fleet/admission/req-1/decide' },
  { method: 'POST', path: '/v1/fleet/members/m-1/remove' },
  { method: 'POST', path: '/v1/fleet/removals/rm-1/vote' },
  { method: 'GET', path: '/v1/remote/request' },
  { method: 'GET', path: '/v1/remote/ack' },
  { method: 'GET', path: '/v1/remote/frame' },
  { method: 'POST', path: '/v1/fleet/messages' },
  { method: 'GET', path: '/v1/fleet/messages/stream' },
  { method: 'GET', path: '/v1/fleet/messages' },
  { method: 'GET', path: '/v1/fleet/memory/d1' },
  { method: 'GET', path: '/v1/fleet/blob-sessions' },
  { method: 'GET', path: '/v1/fleet/blob-latest' },
  { method: 'GET', path: '/v1/fleet/blobs/x' },
];

describe('collab 契约面', () => {
  let app;
  let stateDir;

  before(async () => {
    fs.mkdirSync(TMP_ROOT, { recursive: true });
    stateDir = path.join(TMP_ROOT, `contract-${process.pid}-${Math.random().toString(36).slice(2, 8)}`);
    app = createCollabApp({ stateDir, host: '127.0.0.1', port: 0 });
    await app.start();
  });

  after(async () => {
    await app?.stop();
    fs.rmSync(stateDir, { recursive: true, force: true });
  });

  it('T1: /v1/meta 形状正确，不含隐藏策略旋钮', async () => {
    const res = await httpReq(app, { url: '/v1/meta' });
    assert.equal(res.status, 200);
    assert.equal(res.body.api_version, '1');
    assert.equal(res.body.min_client_version, '3.9.3');
    assert.ok(Array.isArray(res.body.features));
    for (const feature of res.body.features) {
      assert.ok(!['fixed_executor', 'escalated_retention_hours', 'max_wait_hours', 'merge_executor'].includes(feature));
    }
  });

  it('T2: /healthz 只出计数与存活标记，无路径/配置/机器名', async () => {
    const res = await httpReq(app, { url: '/healthz' });
    assert.equal(res.status, 200);
    const keys = Object.keys(res.body).sort();
    assert.deepEqual(keys, ['degraded', 'ok', 'time', 'uptime_ms'].sort());
    const serialized = JSON.stringify(res.body);
    for (const leak of ['/var/lib', '/v1/', 'relay_id', 'base_path', 'operator', 'signing', 'persistence', '.json', 'hostname']) {
      assert.ok(!serialized.includes(leak), `healthz 泄露 ${leak}`);
    }
  });

  it('T3: /status 报告包版本，且不含机器名 / 成员清单 / 拓扑', async () => {
    const res = await httpReq(app, { url: '/status' });
    assert.equal(res.status, 200);
    const packageVersion = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
    assert.equal(res.body.version, packageVersion, '/status 必须报告当前包版本，不能保留旧硬编码');
    for (const field of ['status', 'version', 'api_version', 'maintenance_until', 'started_at']) {
      assert.ok(field in res.body);
    }
    const serialized = JSON.stringify(res.body);
    for (const leak of ['members', 'peers', 'topology', 'rabbit', 'cluster']) {
      assert.ok(!serialized.includes(leak));
    }
  });

  it('/metrics 回环可达且为 Prometheus 文本', async () => {
    const res = await httpReq(app, { url: '/metrics' });
    assert.equal(res.status, 200);
    assert.match(res.headers['content-type'], /text\/plain/);
    assert.ok(res.raw.includes('w2m_requests_total'));
  });

  it('/metrics 非回环地址被拒（404，不暴露端点存在性）', async () => {
    const fakeReq = { method: 'GET', url: '/metrics', headers: {}, socket: { remoteAddress: '203.0.113.9' } };
    const fakeRes = new FakeRes();
    await app.router.handle(fakeReq, fakeRes);
    assert.equal(fakeRes.statusCode, 404);
    const body = JSON.parse(fakeRes.body);
    assert.equal(body.error.code, 'NOT_FOUND');
  });

  it('§2.1 全 86 条表驱动：relay 独有路径全部 404 NOT_FOUND', async () => {
    assert.equal(RELAY_ROUTES.length, 86, '附表必须保持 86 条');
    const leaks = [];
    let checked = 0;
    for (const route of RELAY_ROUTES) {
      if (route.overlap === true) continue; // collab 自有同路径，单独断言
      checked += 1;
      const res = await httpReq(app, { method: route.method, url: route.path });
      if (res.status !== 404 || res.body?.error?.code !== 'NOT_FOUND') {
        leaks.push(`${route.method} ${route.path} -> ${res.status}`);
      }
    }
    assert.equal(leaks.length, 0, `路由泄露:\n${leaks.join('\n')}`);
    assert.ok(checked > 0, '应至少校验一批 relay 独有路径');
  });

  it('未登记方法访问 relay 路径同样 404（不返回 405 泄露）', async () => {
    for (const route of RELAY_ROUTES.filter((r) => !r.overlap)) {
      const res = await httpReq(app, { method: 'GET', url: route.path });
      assert.equal(res.status, 404, `${route.path} 应为 404`);
    }
  });
});
