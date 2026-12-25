import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { registerRemoteViewRoutes } from '../src/plugin/remote-view-route.mjs';
import { registerDesktop } from '../src/plugin/desktop.mjs';
import { setSharedWebRtcPool } from '../src/plugin/webrtc-pool-registry.mjs';
import { startRelayViewTarget } from '../src/agent/view/relay-target.mjs';
import { createViewSide, sealViewFrame } from '../src/agent/view/session-key.mjs';

function harness(options = {}) {
  const routes = new Map();
  const sent = [];
  let dialed = null;
  let handler = null;
  const node = {
    async start() { return { ok: true }; },
    async dial(machineId) {
      dialed = machineId;
      return { ok: true, channel: { encryption: { encrypted: true }, send: async (frame) => sent.push(JSON.parse(frame)), close() {} } };
    },
    on(event, fn) { if (event === 'message') handler = fn; },
    off() { handler = null; },
  };
  const disposers = [];
  const ctx = {
    inject: (_deps, callback) => callback({ connection: { fetch: { register: (route) => routes.set(route.path, route) } } }),
    effect: (callback) => {
      const dispose = callback();
      if (typeof dispose !== 'function') return undefined;
      const wrapped = async () => {
        const index = disposers.indexOf(wrapped);
        if (index >= 0) disposers.splice(index, 1);
        return dispose();
      };
      disposers.push(wrapped);
      return wrapped;
    },
  };
  const stateDir = mkdtempSync(join(tmpdir(), 'w2m-view-route-'));
  const deps = {
    stateDir,
    p2p: { node },
    platform: 'linux',
    capture: async () => ({ ok: false, error: 'local capture must not run for a remote session' }),
    allowLegacyP2P: options.allowLegacyP2P === true,
  };
  if (Object.hasOwn(options, 'transport')) deps.transport = options.transport;
  registerRemoteViewRoutes(ctx, deps);
  return {
    routes,
    sent,
    node,
    stateDir,
    get dialed() { return dialed; },
    get handler() { return handler; },
    get effectCount() { return disposers.length; },
    dispose: async () => { for (const dispose of disposers.splice(0).reverse()) await dispose(); },
  };
}

const request = (body, method = 'POST') => ({ method, json: async () => body });

describe('remote-view host routes', () => {
  it('mounts the remote routes under the default state directory when none is configured', () => {
    const routes = new Map();
    const ctx = { inject: (_deps, callback) => callback({ connection: { fetch: { register: (route) => routes.set(route.path, route) } } }) };
    const previous = process.env.DSH_HOME;
    process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'w2m-view-default-'));
    try {
      const status = registerRemoteViewRoutes(ctx, { stateDir: '' });
      assert.equal(status.mounted, true);
      assert.equal(status.reason, null);
      assert.ok(routes.has('/api/w2m/remote/config'));
      assert.ok(routes.has('/api/w2m/remote/start'));
      assert.ok(routes.has('/api/w2m/remote/frame'));
    } finally {
      if (previous === undefined) delete process.env.DSH_HOME;
      else process.env.DSH_HOME = previous;
    }
  });

  it('starts a P2P session only when the row opts into legacy, caches one frame, and stops it', async () => {
    const h = harness({ allowLegacyP2P: true });
    await h.routes.get('/api/w2m/remote/config').fetch(request({ enabled: true, transport: 'auto' }));
    const started = await h.routes.get('/api/w2m/remote/start').fetch(request({ machine_id: 'm-1' }));
    assert.equal(started.status, 200);
    const startedBody = await started.json();
    assert.equal(startedBody.channel, 'p2p');
    assert.equal(startedBody.preferred, 'webrtc');
    assert.equal(startedBody.relay_used, false);
    assert.equal(typeof startedBody.webrtc.attempted, 'boolean');
    assert.equal(h.dialed, 'm-1');
    assert.equal(h.sent[0].type, 'view.hello');
    assert.equal(h.sent[0].session_id.startsWith('view-'), true);

    const waiting = await h.routes.get('/api/w2m/remote/frame').fetch(request({}));
    assert.equal(waiting.status, 202);

    const targetSide = createViewSide();
    const vk = targetSide.finish(h.sent[0].public_key).key;
    h.handler({ payload: JSON.stringify({ type: 'view.hello_ack', session_id: h.sent[0].session_id, public_key: targetSide.public_key }) });
    assert.equal(h.sent[1].type, 'view.request');
    h.handler({ payload: JSON.stringify({ type: 'view.frame', session_id: h.sent[0].session_id, seq: 1, mime: 'image/jpeg', ct: sealViewFrame(vk, Buffer.alloc(2048, 1)) }) });
    const frame = await h.routes.get('/api/w2m/remote/frame').fetch(request({}));
    assert.equal(frame.status, 200);
    const body = await frame.json();
    assert.equal(body.ok, true);
    assert.equal(body.bytes, 2048);
    assert.equal(body.encrypted, true);

    const stopped = await h.routes.get('/api/w2m/remote/stop').fetch(request({}));
    assert.equal(stopped.status, 200);
    assert.equal(h.sent.some((frame) => frame.type === 'view.stop'), true);
  });

  it('does not dial the legacy UDP path from auto unless the row opts in', async () => {
    const h = harness();
    await h.routes.get('/api/w2m/remote/config').fetch(request({ enabled: true }));
    const started = await h.routes.get('/api/w2m/remote/start').fetch(request({ machine_id: 'm-legacy' }));
    assert.equal(started.status, 502);
    assert.equal(h.dialed, null, 'auto must not treat the presence of a p2p node as consent');
  });

  it('stops the live channel when the requested transport mode changes', async () => {
    const h = harness({ allowLegacyP2P: true });
    await h.routes.get('/api/w2m/remote/config').fetch(request({ enabled: true, transport: 'auto' }));
    const started = await h.routes.get('/api/w2m/remote/start').fetch(request({ machine_id: 'm-mode' }));
    assert.equal(started.status, 200);
    assert.equal(h.sent[0].type, 'view.hello');

    const switched = await h.routes.get('/api/w2m/remote/config').fetch(request({ enabled: true, transport: 'relay' }));
    assert.equal(switched.status, 200);
    const switchedBody = await switched.json();
    assert.equal(switchedBody.transport, 'relay');
    assert.equal(h.sent.some((frame) => frame.type === 'view.stop'), true, 'changing mode must stop the old channel');
    const after = await h.routes.get('/api/w2m/remote/config').fetch(request({}, 'GET'));
    const afterBody = await after.json();
    assert.equal(afterBody.transport, 'relay');
    assert.equal(afterBody.session, null);
  });

  it('stops the live channel when the row is disposed', async () => {
    const h = harness({ allowLegacyP2P: true });
    await h.routes.get('/api/w2m/remote/config').fetch(request({ enabled: true, transport: 'auto' }));
    const started = await h.routes.get('/api/w2m/remote/start').fetch(request({ machine_id: 'm-dispose' }));
    assert.equal(started.status, 200);
    assert.equal(h.sent[0].type, 'view.hello');

    await h.dispose();
    assert.equal(h.sent.some((frame) => frame.type === 'view.stop'), true, 'unloading the row must close the live session');
    assert.equal(h.handler, null, 'unloading the row must unsubscribe from the peer');
  });

  it('registers no effect until a session exists, and releases it when the session stops', async () => {
    const h = harness({ allowLegacyP2P: true });
    assert.equal(h.effectCount, 0, 'a row that never opens a view owns nothing');
    await h.routes.get('/api/w2m/remote/config').fetch(request({ enabled: true, transport: 'auto' }));
    const started = await h.routes.get('/api/w2m/remote/start').fetch(request({ machine_id: 'm-effect' }));
    assert.equal(started.status, 200);
    assert.equal(h.effectCount, 1, 'the live session is owned for the row lifetime');
    const stopped = await h.routes.get('/api/w2m/remote/stop').fetch(request({}));
    assert.equal(stopped.status, 200);
    assert.equal(h.effectCount, 0, 'the disposer is released when the live session ends');
  });

  it('reports row transport defaults and the live pool in /config, and lets json win', async () => {
    const { writeFileSync } = await import('node:fs');
    const routes = new Map();
    const ctx = { inject: (_deps, callback) => callback({ connection: { fetch: { register: (route) => routes.set(route.path, route) } } }) };
    const stateDir = mkdtempSync(join(tmpdir(), 'w2m-view-row-config-'));
    const mounted = registerDesktop(ctx, { stateDir, p2p: null, transport: 'webrtc', allowLegacyP2P: false });
    assert.equal(mounted.mounted, true);
    const before = await routes.get('/api/w2m/remote/config').fetch(request({}, 'GET'));
    const beforeBody = await before.json();
    assert.equal(beforeBody.transport, 'webrtc');
    assert.equal(beforeBody.transport_source, 'row');
    assert.equal(beforeBody.transport_warning, null);
    assert.equal(beforeBody.punch_attempts, 3, 'the built-in retry count is visible');
    assert.equal(beforeBody.punch_backoff_ms, 700, 'the built-in backoff is visible');
    assert.equal(beforeBody.legacy_p2p, false);
    assert.equal(beforeBody.pool_available, false);
    assert.equal(beforeBody.pool_owner, null);

    writeFileSync(join(stateDir, 'remote-view.json'), JSON.stringify({ enabled: true, transport: 'relay' }));
    const after = await routes.get('/api/w2m/remote/config').fetch(request({}, 'GET'));
    const afterBody = await after.json();
    assert.equal(afterBody.transport, 'relay', 'the on-disk file always wins over row defaults');
    assert.equal(afterBody.transport_source, 'json');
    assert.equal(afterBody.enabled, true);
  });

  it('persists punch retry settings and rejects values outside the bounds', async () => {
    const routes = new Map();
    const ctx = { inject: (_deps, callback) => callback({ connection: { fetch: { register: (route) => routes.set(route.path, route) } } }) };
    const stateDir = mkdtempSync(join(tmpdir(), 'w2m-view-punch-config-'));
    registerDesktop(ctx, { stateDir, p2p: null });

    const saved = await routes.get('/api/w2m/remote/config').fetch(request({
      enabled: true,
      punch_attempts: 5,
      punch_backoff_ms: 1200,
    }));
    assert.equal(saved.status, 200);
    const savedBody = await saved.json();
    assert.equal(savedBody.punch_attempts, 5);
    assert.equal(savedBody.punch_backoff_ms, 1200);

    const readBack = await routes.get('/api/w2m/remote/config').fetch(request({}, 'GET'));
    const readBackBody = await readBack.json();
    assert.equal(readBackBody.punch_attempts, 5, 'the value survives a later toggle');
    assert.equal(readBackBody.punch_backoff_ms, 1200);
    assert.equal(readBackBody.punch_source, 'json');

    const tooMany = await routes.get('/api/w2m/remote/config').fetch(request({
      enabled: true,
      punch_attempts: 99,
    }));
    assert.equal(tooMany.status, 400);
    const tooFast = await routes.get('/api/w2m/remote/config').fetch(request({
      enabled: true,
      punch_backoff_ms: 1,
    }));
    assert.equal(tooFast.status, 400);
  });

  it('reports an invalid row transport instead of silently accepting it', async () => {
    const routes = new Map();
    const ctx = { inject: (_deps, callback) => callback({ connection: { fetch: { register: (route) => routes.set(route.path, route) } } }) };
    const stateDir = mkdtempSync(join(tmpdir(), 'w2m-view-bad-transport-'));
    registerDesktop(ctx, { stateDir, p2p: null, transport: 'webRTC' });
    const config = await routes.get('/api/w2m/remote/config').fetch(request({}, 'GET'));
    const body = await config.json();
    assert.equal(body.transport, 'webrtc', 'the safe fallback is still applied');
    assert.equal(body.transport_source, 'row');
    assert.equal(body.transport_warning.code, 'W2M_DESKTOP_TRANSPORT_INVALID');
    assert.equal(body.transport_warning.configured, 'webRTC');
    assert.equal(body.transport_warning.fallback, 'webrtc');
  });

  it('clamps out-of-range punch settings from the desktop row', async () => {
    const routes = new Map();
    const ctx = { inject: (_deps, callback) => callback({ connection: { fetch: { register: (route) => routes.set(route.path, route) } } }) };
    const stateDir = mkdtempSync(join(tmpdir(), 'w2m-view-row-clamp-'));
    registerDesktop(ctx, { stateDir, p2p: null, punchAttempts: 99, punchBackoffMs: 50 });
    const config = await routes.get('/api/w2m/remote/config').fetch(request({}, 'GET'));
    const body = await config.json();
    assert.equal(body.punch_attempts, 10);
    assert.equal(body.punch_backoff_ms, 100);
  });

  it('forwards punch retry settings from the desktop row', async () => {
    const routes = new Map();
    const ctx = { inject: (_deps, callback) => callback({ connection: { fetch: { register: (route) => routes.set(route.path, route) } } }) };
    const stateDir = mkdtempSync(join(tmpdir(), 'w2m-view-row-punch-'));
    registerDesktop(ctx, { stateDir, p2p: null, punchAttempts: 4, punchBackoffMs: 900 });
    const config = await routes.get('/api/w2m/remote/config').fetch(request({}, 'GET'));
    const body = await config.json();
    assert.equal(body.punch_attempts, 4);
    assert.equal(body.punch_backoff_ms, 900);
    assert.equal(body.punch_source, 'row');
  });

  it('uses the default transport when the row supplies none', async () => {
    const routes = new Map();
    const ctx = { inject: (_deps, callback) => callback({ connection: { fetch: { register: (route) => routes.set(route.path, route) } } }) };
    const stateDir = mkdtempSync(join(tmpdir(), 'w2m-view-default-config-'));
    registerDesktop(ctx, { stateDir, p2p: null });
    const config = await routes.get('/api/w2m/remote/config').fetch(request({}, 'GET'));
    const body = await config.json();
    assert.equal(body.transport, 'webrtc');
    assert.equal(body.transport_source, 'default');
    assert.equal(body.legacy_p2p, false);
  });

  it('explicit relay mode never probes WebRTC and keeps WebRTC as the policy preference', async () => {
    const { writeFileSync } = await import('node:fs');
    const h = harness();
    writeFileSync(join(h.stateDir, 'device.json'), JSON.stringify({
      machine_id: 'viewer-1',
      rabbit_url: 'http://relay.invalid',
      device_token: 't',
    }));
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
      if (String(url).includes('/v1/remote/request')) {
        return { ok: true, status: 200, json: async () => ({ ok: true, ttl_ms: 15000 }) };
      }
      return { ok: false, status: 404, json: async () => ({ ok: false }) };
    };
    try {
      await h.routes.get('/api/w2m/remote/config').fetch(request({ enabled: true, transport: 'relay' }));
      const started = await h.routes.get('/api/w2m/remote/start').fetch(request({ machine_id: 'm-relay' }));
      assert.equal(started.status, 200);
      const body = await started.json();
      assert.equal(body.channel, 'relay');
      assert.equal(body.preferred, 'webrtc', 'the policy preference stays WebRTC even when relay is forced');
      assert.equal(body.fallback_reason, null);
      assert.equal(body.relay_used, true);
      assert.equal(body.webrtc.attempted, false);
      assert.equal(h.dialed, null);
    } finally {
      globalThis.fetch = originalFetch;
      await h.routes.get('/api/w2m/remote/stop').fetch(request({}));
    }
  });

  it('reports P2P_UNAVAILABLE instead of falling back to local capture', async () => {
    const h = harness();
    await h.routes.get('/api/w2m/remote/config').fetch(request({ enabled: true, transport: 'auto' }));
    h.node.dial = async () => ({ ok: false, error: 'P2P_PUNCH_TIMEOUT' });
    const started = await h.routes.get('/api/w2m/remote/start').fetch(request({ machine_id: 'm-2' }));
    assert.equal(started.status, 502);
    const body = await started.json();
    assert.equal(body.code, 'P2P_UNAVAILABLE');
  });

  it('fetches a fresh relay frame on each 1 Hz viewer poll', async () => {
    const h = harness();
    h.node.dial = async () => ({ ok: false, error: 'P2P_PUNCH_TIMEOUT' });
    const { writeFileSync } = await import('node:fs');
    writeFileSync(join(h.stateDir, 'device.json'), JSON.stringify({ rabbit_url: 'http://relay.invalid', device_token: 't' }));
    const originalFetch = globalThis.fetch;
    const targetSide = createViewSide();
    let viewerKey = null;
    let targetKey = null;
    let frameSeq = 0;
    globalThis.fetch = async (url, options = {}) => {
      if (String(url).includes('/v1/remote/request')) {
        viewerKey = JSON.parse(options.body).viewer_public_key;
        return { ok: true, status: 200, json: async () => ({ ok: true, ttl_ms: 15000 }) };
      }
      if (String(url).includes('/v1/remote/frame')) {
        targetKey ??= targetSide.finish(viewerKey).key;
        frameSeq += 1;
        const plaintext = Buffer.alloc(2048, frameSeq);
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: true, ct: sealViewFrame(targetKey, plaintext), public_key: targetSide.public_key }),
        };
      }
      return { ok: false, status: 404, json: async () => ({ ok: false }) };
    };
    try {
      await h.routes.get('/api/w2m/remote/config').fetch(request({ enabled: true, transport: 'auto' }));
      const started = await h.routes.get('/api/w2m/remote/start').fetch(request({ machine_id: 'm-relay' }));
      assert.equal(started.status, 200);
      const first = await h.routes.get('/api/w2m/remote/frame').fetch(request({}));
      assert.equal(first.status, 200);
      const firstBody = await first.json();
      await new Promise((resolve) => setTimeout(resolve, 950));
      const second = await h.routes.get('/api/w2m/remote/frame').fetch(request({}));
      const secondBody = await second.json();
      assert.equal(second.status, 200);
      assert.notEqual(secondBody.data_base64, firstBody.data_base64, 'the second poll carries a new frame');
      const diagnostics = await h.routes.get('/api/w2m/remote/diagnostics').fetch(request({}, 'GET'));
      const diagnosticsBody = await diagnostics.json();
      assert.equal(diagnosticsBody.session.channel, 'relay');
      assert.equal(diagnosticsBody.session.direct, false);
      assert.equal(diagnosticsBody.counters.relay_frame_calls, 2);
      assert.equal(diagnosticsBody.counters.relay_frames, 2);
      assert.equal(diagnosticsBody.counters.ack_polls, 0, 'relay-only start must not poll a WebRTC ack');
    } finally {
      globalThis.fetch = originalFetch;
      await h.routes.get('/api/w2m/remote/stop').fetch(request({}));
    }
  });

  it('uses the shared WebRTC pool by default and keeps frames off the relay', async () => {
    const { writeFileSync } = await import('node:fs');
    const h = harnessWithPool();
    writeFileSync(join(h.stateDir, 'device.json'), JSON.stringify({
      machine_id: 'viewer-1',
      rabbit_url: 'http://relay.invalid',
      device_token: 't',
    }));
    const originalFetch = globalThis.fetch;
    const relayCalls = [];
    let targetSide = null;
    globalThis.fetch = async (url, options = {}) => {
      const text = String(url);
      relayCalls.push({ url: text, method: options.method ?? 'GET', body: options.body });
      if (text.includes('/v1/remote/request')) {
        return { ok: true, status: 200, json: async () => ({ ok: true, ttl_ms: 15000 }) };
      }
      if (text.includes('/v1/remote/ack')) {
        return { ok: true, status: 200, json: async () => ({ ok: true, prepared: true, code: 'WEBRTC_PREPARED', pool_owner: 'dsh-target' }) };
      }
      throw new Error('unexpected relay call: ' + text);
    };
    try {
      await h.routes.get('/api/w2m/remote/config').fetch(request({ enabled: true, transport: 'webrtc' }));
      const cfg = await h.routes.get('/api/w2m/remote/config').fetch(request({}, 'GET'));
      const cfgBody = await cfg.json();
      assert.equal(cfgBody.pool_available, true);
      assert.equal(cfgBody.pool_owner, 'dsh-p2p-webrtc');
      assert.equal(cfgBody.transport_source, 'json');
      assert.equal(cfgBody.legacy_p2p, false);
      const started = await h.routes.get('/api/w2m/remote/start').fetch(request({ machine_id: 'target-1' }));
      assert.equal(started.status, 200);
      const startedBody = await started.json();
      assert.equal(startedBody.channel, 'webrtc');
      assert.equal(startedBody.preferred, 'webrtc');
      assert.equal(startedBody.fallback_reason, null);
      assert.equal(startedBody.relay_used, false);
      assert.equal(startedBody.webrtc.ok, true);
      assert.equal(startedBody.webrtc.pool_owner, 'dsh-p2p-webrtc', 'the viewer reports which pool owner served it');
      assert.equal(startedBody.webrtc.pool_machine_id, 'viewer-1');
      assert.equal(startedBody.webrtc.ack_code, 'WEBRTC_PREPARED');
      assert.equal(startedBody.webrtc.ack_pool_owner, 'dsh-target');
      assert.equal(Number.isInteger(startedBody.webrtc.prepare_ms), true);
      assert.equal(startedBody.encrypted, true);
      assert.equal(h.dialed, null, 'strict webrtc must not touch the legacy UDP dial');
      assert.equal(relayCalls.filter((call) => call.url.includes('/v1/remote/frame')).length, 0);
      const diagnostics = await h.routes.get('/api/w2m/remote/diagnostics').fetch(request({}, 'GET'));
      const diagnosticsBody = await diagnostics.json();
      assert.equal(diagnosticsBody.session.channel, 'webrtc');
      assert.equal(diagnosticsBody.session.encrypted, true);
      assert.equal(diagnosticsBody.counters.ack_polls >= 1, true);
      assert.equal(diagnosticsBody.counters.ack_count, 1);
      assert.equal(diagnosticsBody.counters.last_ack_code, 'WEBRTC_PREPARED');
      assert.equal(diagnosticsBody.counters.relay_frames, 0);

      const hello = h.sent[0];
      assert.equal(hello.type, 'view.hello');
      assert.equal(relayCalls[0].body.includes('"transport":"webrtc"'), true);
      assert.equal(relayCalls[0].body.includes('"viewer_machine_id":"viewer-1"'), true);

      const waiting = await h.routes.get('/api/w2m/remote/frame').fetch(request({}));
      assert.equal(waiting.status, 202);
      assert.equal((await waiting.json()).channel, 'webrtc');

      targetSide = createViewSide();
      const vk = targetSide.finish(hello.public_key).key;
      h.emit({
        peer: 'target-1',
        payload: JSON.stringify({ type: 'view.hello_ack', session_id: hello.session_id, public_key: targetSide.public_key }),
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
      assert.equal(h.sent[1].type, 'view.request');

      h.emit({
        peer: 'target-1',
        payload: JSON.stringify({
          type: 'view.frame',
          session_id: hello.session_id,
          seq: 1,
          mime: 'image/jpeg',
          ct: sealViewFrame(vk, Buffer.alloc(4096, 9)),
        }),
      });
      const frame = await h.routes.get('/api/w2m/remote/frame').fetch(request({}));
      assert.equal(frame.status, 200);
      const frameBody = await frame.json();
      assert.equal(frameBody.channel, 'webrtc');
      assert.equal(frameBody.bytes, 4096);
      assert.equal(relayCalls.filter((call) => call.url.includes('/v1/remote/frame')).length, 0);

      const stopped = await h.routes.get('/api/w2m/remote/stop').fetch(request({}));
      assert.equal(stopped.status, 200);
      assert.equal(h.sent.some((item) => item.type === 'view.stop'), true);
      assert.equal(h.pool.closed, false, 'stop must not closePeer on a shared transport');
      assert.equal(h.listeners.size, 0, 'stop must unsubscribe the desktop listener');
    } finally {
      globalThis.fetch = originalFetch;
      await h.routes.get('/api/w2m/remote/stop').fetch(request({}));
    }
  });

  it('retries transient ack failures inside the warm-up budget instead of failing the first WebRTC start', async () => {
    const { writeFileSync } = await import('node:fs');
    const h = harnessWithPool();
    writeFileSync(join(h.stateDir, 'device.json'), JSON.stringify({
      machine_id: 'viewer-1',
      rabbit_url: 'http://relay.invalid',
      device_token: 't',
    }));
    const originalFetch = globalThis.fetch;
    let ackPolls = 0;
    globalThis.fetch = async (url) => {
      const text = String(url);
      if (text.includes('/v1/remote/request')) {
        return { ok: true, status: 200, json: async () => ({ ok: true, ttl_ms: 15000 }) };
      }
      if (text.includes('/v1/remote/ack')) {
        ackPolls += 1;
        if (ackPolls === 1) throw new Error('socket hang up');
        if (ackPolls === 2) return { ok: false, status: 503, json: async () => ({ ok: false }) };
        return { ok: true, status: 200, json: async () => ({ ok: true, prepared: true, code: 'WEBRTC_PREPARED', pool_owner: 'dsh-target' }) };
      }
      throw new Error('unexpected relay call: ' + text);
    };
    try {
      await h.routes.get('/api/w2m/remote/config').fetch(request({ enabled: true, transport: 'webrtc' }));
      const started = await h.routes.get('/api/w2m/remote/start').fetch(request({ machine_id: 'target-1' }));
      assert.equal(started.status, 200);
      const body = await started.json();
      assert.equal(body.channel, 'webrtc');
      assert.equal(body.webrtc.ok, true);
      assert.equal(body.webrtc.ack_code, 'WEBRTC_PREPARED');
      assert.equal(ackPolls >= 3, true, 'a network reset and a 503 are retried until the target answers');
      const diagnostics = await h.routes.get('/api/w2m/remote/diagnostics').fetch(request({}, 'GET'));
      const diagBody = await diagnostics.json();
      assert.equal(diagBody.counters.ack_count, 1);
      assert.equal(diagBody.counters.ack_polls >= 3, true);
    } finally {
      globalThis.fetch = originalFetch;
      await h.routes.get('/api/w2m/remote/stop').fetch(request({}));
    }
  });

  it('desktop row mounted before the pool exists still borrows the shared registry at request time', async () => {
    const { writeFileSync } = await import('node:fs');
    const routes = new Map();
    const sent = [];
    const listeners = new Set();
    const pool = {
      machineId: 'viewer-1',
      ensureStarted: false,
      closed: false,
      async ensure() { this.ensureStarted = true; return { ok: true, role: 'client' }; },
      async send(_peer, payload) { sent.push(JSON.parse(payload)); return { ok: true }; },
      onMessage(fn) { listeners.add(fn); return () => listeners.delete(fn); },
      closePeer() { this.closed = true; },
    };
    const ctx = { inject: (_deps, callback) => callback({ connection: { fetch: { register: (route) => routes.set(route.path, route) } } }) };
    const stateDir = mkdtempSync(join(tmpdir(), 'w2m-view-registry-'));
    writeFileSync(join(stateDir, 'device.json'), JSON.stringify({
      machine_id: 'viewer-1',
      rabbit_url: 'http://relay.invalid',
      device_token: 't',
    }));
    const mounted = registerDesktop(ctx, { stateDir, p2p: null });
    assert.equal(mounted.mounted, true);
    // The root row mounts first in production; the pool arrives later from the agent's shared surface.
    setSharedWebRtcPool(pool);
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
      const text = String(url);
      if (text.includes('/v1/remote/request')) {
        return { ok: true, status: 200, json: async () => ({ ok: true, ttl_ms: 15000 }) };
      }
      if (text.includes('/v1/remote/ack')) {
        return { ok: true, status: 200, json: async () => ({ ok: true, prepared: true }) };
      }
      throw new Error('unexpected relay call: ' + text);
    };
    try {
      await routes.get('/api/w2m/remote/config').fetch(request({ enabled: true, transport: 'webrtc' }));
      const started = await routes.get('/api/w2m/remote/start').fetch(request({ machine_id: 'target-1' }));
      assert.equal(started.status, 200);
      const body = await started.json();
      assert.equal(body.channel, 'webrtc');
      assert.equal(pool.ensureStarted, true);
      assert.equal(sent[0].type, 'view.hello');
      await routes.get('/api/w2m/remote/stop').fetch(request({}));
      assert.equal(pool.closed, false);
    } finally {
      globalThis.fetch = originalFetch;
      setSharedWebRtcPool(null);
      await routes.get('/api/w2m/remote/stop').fetch(request({}));
    }
  });

  it('starts the viewer half before waiting for the target ack, so two sides cannot deadlock', async () => {
    const { writeFileSync } = await import('node:fs');
    const h = harnessWithPool();
    writeFileSync(join(h.stateDir, 'device.json'), JSON.stringify({
      machine_id: 'viewer-1',
      rabbit_url: 'http://relay.invalid',
      device_token: 't',
    }));
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
      if (String(url).includes('/v1/remote/request')) {
        return { ok: true, status: 200, json: async () => ({ ok: true, ttl_ms: 15000 }) };
      }
      if (String(url).includes('/v1/remote/ack')) {
        // The target cannot answer until a peer is in the room; this test fails if the viewer waits
        // for the ack before it starts its half of the pair.
        await new Promise((resolve, reject) => {
          const deadline = Date.now() + 150;
          const check = () => {
            if (h.pool.ensureStarted === true) resolve();
            else if (Date.now() > deadline) reject(new Error('viewer ensure never started'));
            else setTimeout(check, 5);
          };
          check();
        });
        return { ok: true, status: 200, json: async () => ({ ok: true, prepared: true }) };
      }
      return { ok: false, status: 404, json: async () => ({ ok: false }) };
    };
    try {
      await h.routes.get('/api/w2m/remote/config').fetch(request({ enabled: true, transport: 'webrtc' }));
      const started = await h.routes.get('/api/w2m/remote/start').fetch(request({ machine_id: 'target-1' }));
      assert.equal(started.status, 200, await started.text());
      assert.equal(h.pool.ensureStarted, true);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('falls back to encrypted relay when the target refuses warm-up, and says why', async () => {
    const { writeFileSync } = await import('node:fs');
    const h = harnessWithPool({ ack: { ok: true, prepared: false, reason: 'WEBRTC_POOL_UNAVAILABLE' } });
    h.node.dial = async () => ({ ok: false, error: 'P2P_PUNCH_TIMEOUT' });
    writeFileSync(join(h.stateDir, 'device.json'), JSON.stringify({
      machine_id: 'viewer-1',
      rabbit_url: 'http://relay.invalid',
      device_token: 't',
    }));
    const originalFetch = globalThis.fetch;
    let requests = 0;
    globalThis.fetch = async (url) => {
      const text = String(url);
      if (text.includes('/v1/remote/request')) {
        requests += 1;
        return { ok: true, status: 200, json: async () => ({ ok: true, ttl_ms: 15000 }) };
      }
      if (text.includes('/v1/remote/ack')) {
        return { ok: true, status: 200, json: async () => ({ ok: true, prepared: false, reason: 'WEBRTC_POOL_UNAVAILABLE' }) };
      }
      return { ok: false, status: 404, json: async () => ({ ok: false }) };
    };
    try {
      await h.routes.get('/api/w2m/remote/config').fetch(request({ enabled: true, transport: 'auto' }));
      const started = await h.routes.get('/api/w2m/remote/start').fetch(request({ machine_id: 'target-1' }));
      assert.equal(started.status, 200);
      const body = await started.json();
      assert.equal(body.channel, 'relay');
      assert.equal(body.preferred, 'webrtc');
      assert.equal(body.fallback_reason, 'WEBRTC_POOL_UNAVAILABLE');
      assert.equal(body.relay_used, true);
      assert.equal(body.webrtc.ok, false);
      assert.equal(body.webrtc.code, 'WEBRTC_POOL_UNAVAILABLE');
      assert.equal(body.webrtc_error, 'WEBRTC_POOL_UNAVAILABLE');
      assert.equal(requests >= 2, true, 'a relay request follows the refused warm-up');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('reports a named WEBRTC_UNAVAILABLE instead of silently using relay in strict mode', async () => {
    const h = harnessWithPool({ ack: { ok: true, prepared: false, reason: 'WEBRTC_PREPARE_FAILED' }, poolAvailable: false });
    const { writeFileSync } = await import('node:fs');
    writeFileSync(join(h.stateDir, 'device.json'), JSON.stringify({
      machine_id: 'viewer-1',
      rabbit_url: 'http://relay.invalid',
      device_token: 't',
    }));
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
      if (String(url).includes('/v1/remote/request')) return { ok: true, status: 200, json: async () => ({ ok: true, ttl_ms: 15000 }) };
      return { ok: false, status: 404, json: async () => ({ ok: false }) };
    };
    try {
      await h.routes.get('/api/w2m/remote/config').fetch(request({ enabled: true, transport: 'webrtc' }));
      const started = await h.routes.get('/api/w2m/remote/start').fetch(request({ machine_id: 'target-1' }));
      assert.equal(started.status, 502);
      const body = await started.json();
      assert.equal(body.code, 'WEBRTC_UNAVAILABLE');
      assert.equal(body.channel, null);
      assert.equal(body.preferred, 'webrtc');
      assert.equal(body.fallback_reason, null, 'strict mode never falls back, so it names no fallback');
      assert.equal(body.relay_used, false);
      assert.equal(body.webrtc.attempted, true);
      assert.equal(body.webrtc.ok, false);
      assert.equal(body.detail.code, 'WEBRTC_POOL_UNAVAILABLE');
      assert.equal(h.dialed, null, 'strict mode must not fall back to UDP p2p either');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe('remote-view target warm-up', () => {
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  function targetHarness({ requestBody, prepare, capture }) {
    const calls = [];
    let stopped = false;
    let requests = 0;
    const fetchImpl = async (url, options = {}) => {
      calls.push({ url: String(url), method: options.method ?? 'GET', body: options.body });
      if (String(url).includes('/v1/remote/request')) {
        requests += 1;
        if (requests > 1) return { ok: false, status: 404, json: async () => ({ ok: false }) };
        return { ok: true, status: 200, json: async () => requestBody };
      }
      if (String(url).includes('/v1/remote/ack')) {
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      }
      if (String(url).includes('/v1/remote/frame')) {
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      }
      return { ok: false, status: 404, json: async () => ({ ok: false }) };
    };
    const target = startRelayViewTarget({
      rabbitUrl: 'http://relay.invalid',
      token: () => 't',
      machineId: 'target-1',
      allow: () => true,
      intervalMs: 20,
      capture: capture ?? (() => ({ ok: true, data: Buffer.alloc(1024, 3) })),
      prepareWebRtc: prepare,
      fetchImpl,
    });
    return { calls, target, stop() { if (!stopped) { stopped = true; target.stop(); } } };
  }

  it('prepares the target pool for a WebRTC intent and never starts a relay frame stream', async () => {
    const prepared = [];
    const h = targetHarness({
      requestBody: {
        ok: true,
        session_id: 's-web',
        target: 'target-1',
        viewer_public_key: createViewSide().public_key,
        viewer_machine_id: 'viewer-1',
        transport: 'webrtc',
      },
      prepare: async (viewerMachineId) => {
        prepared.push(viewerMachineId);
        return { ok: true, code: 'WEBRTC_PREPARED', pool_owner: 'dsh-p2p-webrtc' };
      },
    });
    try {
      await sleep(80);
      assert.deepEqual(prepared, ['viewer-1']);
      assert.equal(h.calls.some((call) => call.method === 'POST' && call.url.includes('/v1/remote/frame')), false);
      const ack = h.calls.find((call) => call.method === 'POST' && call.url.includes('/v1/remote/ack'));
      assert.ok(ack);
      const body = JSON.parse(ack.body);
      assert.equal(body.ok, true);
      assert.equal(body.viewer_machine_id, 'viewer-1');
      assert.equal(body.session_id, 's-web');
      assert.equal(body.pool_owner, 'dsh-p2p-webrtc');
    } finally {
      h.stop();
    }
  });

  it('sends ok:false when warm-up fails so the viewer can fall back immediately', async () => {
    const h = targetHarness({
      requestBody: {
        ok: true,
        session_id: 's-fail',
        target: 'target-1',
        viewer_public_key: createViewSide().public_key,
        viewer_machine_id: 'viewer-1',
        transport: 'webrtc',
      },
      prepare: async () => ({ ok: false, code: 'WEBRTC_POOL_UNAVAILABLE' }),
    });
    try {
      await sleep(80);
      const ack = h.calls.find((call) => call.method === 'POST' && call.url.includes('/v1/remote/ack'));
      const body = JSON.parse(ack.body);
      assert.equal(body.ok, false);
      assert.equal(body.code, 'WEBRTC_POOL_UNAVAILABLE');
      assert.equal(body.pool_owner, null);
      assert.equal(h.calls.some((call) => call.url.includes('/v1/remote/frame')), false);
    } finally {
      h.stop();
    }
  });

  it('keeps the relay frame stream for an old viewer that sends no transport', async () => {
    const h = targetHarness({
      requestBody: {
        ok: true,
        session_id: 's-old',
        target: 'target-1',
        viewer_public_key: createViewSide().public_key,
      },
    });
    try {
      await sleep(80);
      assert.equal(h.calls.some((call) => call.method === 'POST' && call.url.includes('/v1/remote/frame')), true);
    } finally {
      h.stop();
    }
  });

  it('serializes request polls so a slow relay never piles up overlapping polls', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    let requests = 0;
    const fetchImpl = async (url) => {
      if (String(url).includes('/v1/remote/request')) {
        requests += 1;
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await sleep(60);
        inFlight -= 1;
        return { ok: false, status: 404, json: async () => ({ ok: false }) };
      }
      return { ok: false, status: 404, json: async () => ({ ok: false }) };
    };
    const target = startRelayViewTarget({
      rabbitUrl: 'http://relay.invalid',
      token: () => 't',
      machineId: 'target-1',
      allow: () => true,
      intervalMs: 10,
      fetchImpl,
    });
    try {
      await sleep(110);
      assert.equal(maxInFlight, 1, 'only one relay request poll may be in flight');
      assert.ok(requests >= 2, 'polling continues after the slow poll finishes');
    } finally {
      target.stop();
    }
  });
});

function harnessWithPool(options = {}) {
  const routes = new Map();
  const sent = [];
  const listeners = new Set();
  let dialed = null;
  let handler = null;
  const node = {
    async start() { return { ok: true }; },
    async dial(machineId) {
      dialed = machineId;
      return { ok: true, channel: { encryption: { encrypted: true }, send: async (frame) => sent.push(JSON.parse(frame)), close() {} } };
    },
    on(event, fn) { if (event === 'message') handler = fn; },
    off() { handler = null; },
  };
  const pool = {
    machineId: 'viewer-1',
    closed: false,
    ensureStarted: false,
    async ensure() { this.ensureStarted = true; return options.poolAvailable === false ? { ok: false, code: 'WEBRTC_POOL_UNAVAILABLE' } : { ok: true, role: 'client' }; },
    async send(_peer, payload) { sent.push(JSON.parse(payload)); return { ok: true }; },
    onMessage(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    closePeer() { this.closed = true; },
    diagnostics() {
      return {
        ok: true,
        name: 'fake-pool',
        machine_id: 'viewer-1',
        signal_url: options.signalUrl ?? 'wss://signal.example/ws?token=signal-secret',
        signal_token: options.signalToken ?? 'signal-secret',
        closed: false,
        max_peers: 8,
        peer_count: (options.peers ?? []).length,
        peers: options.peers ?? [],
        stats: { sends: 3, send_failures: 1, start_failures: 0, bytes_sent: 2048 },
      };
    },
  };
  const ctx = { inject: (_deps, callback) => callback({ connection: { fetch: { register: (route) => routes.set(route.path, route) } } }) };
  const stateDir = mkdtempSync(join(tmpdir(), 'w2m-view-webrtc-'));
  registerRemoteViewRoutes(ctx, {
    stateDir,
    p2p: { node },
    getPool: () => (options.poolAvailable === false ? null : pool),
    getPoolState: () => (options.poolAvailable === false
      ? { pool: null, owner: null, ready: false, epoch: 0 }
      : { pool, owner: 'dsh-p2p-webrtc', ready: true, epoch: 1 }),
    allowLegacyP2P: options.allowLegacyP2P === true,
    platform: 'linux',
    prepareTimeoutMs: 200,
    ackPollMs: 10,
    capture: async () => ({ ok: false, error: 'local capture must not run for a remote session' }),
  });
  return {
    routes,
    sent,
    listeners,
    pool,
    node,
    stateDir,
    get dialed() { return dialed; },
    get handler() { return handler; },
    emit(event) { for (const listener of listeners) listener(event); },
    ack: options.ack ?? { ok: true, prepared: true },
  };
}

describe('remote-view diagnostics', () => {
  it('serves a read-only pool/session snapshot without signaling credentials', async () => {
    const h = harnessWithPool({
      peers: [{
        peer: 'm-secret',
        role: 'client',
        state: 'ready',
        path: 'direct',
        path_reason: 'wss://signal.example/ws?token=signal-secret',
        rtt_ms: 12,
        secure: true,
        last_error: { code: 'HANDSHAKE_FAILED', detail: 'connect wss://signal.example/ws?token=signal-secret with Bearer signal-secret' },
      }],
    });
    const response = await h.routes.get('/api/w2m/remote/diagnostics').fetch(request({}, 'GET'));
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.ok, true);
    assert.equal(body.pool_available, true);
    assert.equal(body.pool_owner, 'dsh-p2p-webrtc');
    assert.equal(body.pool.available, true);
    assert.equal(body.pool.machine_id, 'viewer-1');
    assert.equal(body.pool.peer_count, 1);
    assert.equal(body.pool.peers[0].peer, 'm-secret');
    assert.equal(body.pool.peers[0].path, 'direct');
    assert.equal(body.pool.stats.sends, 3);
    assert.equal(body.session, null);
    assert.equal(typeof body.counters.ack_polls, 'number');
    assert.equal(typeof body.counters.relay_frames, 'number');
    const text = JSON.stringify(body);
    assert.equal(text.includes('signal-secret'), false);
    assert.equal(text.includes('wss://'), false);
    assert.equal(text.includes('signal_token'), false);
    assert.equal(text.includes('signal_url'), false);
  });

  it('records the last start failure and keeps it readable after a failed attempt', async () => {
    const h = harness();
    await h.routes.get('/api/w2m/remote/config').fetch(request({ enabled: true }));
    const started = await h.routes.get('/api/w2m/remote/start').fetch(request({ machine_id: 'm-1' }));
    assert.equal(started.status, 502);
    const diagnostics = await h.routes.get('/api/w2m/remote/diagnostics').fetch(request({}, 'GET'));
    const body = await diagnostics.json();
    assert.equal(body.ok, true);
    assert.equal(body.pool_available, false);
    assert.equal(body.session, null);
    assert.notEqual(body.last_error, null);
    assert.equal(typeof body.last_error.code, 'string');
    assert.equal(typeof body.last_error.at, 'string');
  });
});
