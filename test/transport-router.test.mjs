import assert from 'node:assert/strict';
import test from 'node:test';
import { createTransportRouter, TRANSPORT_ROUTER_CODE } from '../src/agent/webrtc/transport-router.mjs';

function fakeTransport({ name, failTimes = 0, sendResult = null } = {}) {
  const handlers = new Set();
  const state = { sends: 0, starts: 0, stops: 0, last: null };
  return {
    name,
    state,
    async start() {
      state.starts += 1;
      return { ok: true };
    },
    async stop() {
      state.stops += 1;
      return { ok: true };
    },
    async send(peer, payload) {
      state.sends += 1;
      state.last = { peer, bytes: Buffer.byteLength(String(payload ?? '')) };
      if (state.sends <= failTimes) return { ok: false, code: 'FAKE_PATH_DOWN' };
      return sendResult ?? { ok: true, bytes: state.last.bytes, fragments: 1 };
    },
    onMessage(handler) {
      handlers.add(handler);
      return () => handlers.delete(handler);
    },
    emit(event) {
      for (const handler of handlers) handler(event);
    },
    paths() {
      return [{ path: name, state: 'up' }];
    },
    diagnostics() {
      return { name, sends: state.sends };
    },
    probe: async () => ({ ok: true, rtt_ms: 2 }),
  };
}

function plugins() {
  const lan = fakeTransport({ name: 'lan', failTimes: 1 });
  const p2p = fakeTransport({ name: 'p2p', failTimes: 1 });
  const relay = fakeTransport({ name: 'relay' });
  return {
    lan,
    p2p,
    relay,
    list: [
      { id: 'lan-1', kind: 'lan', transport: lan },
      { id: 'p2p-1', kind: 'p2p', transport: p2p },
      { id: 'relay-1', kind: 'relay', transport: relay },
    ],
  };
}

test('the router takes over send and falls through failed paths in order', async () => {
  const fixture = plugins();
  const created = createTransportRouter({ plugins: fixture.list, initial: 'lan-1', maxAttempts: 3 });
  assert.equal(created.ok, true);
  const router = created.router;
  await router.start();

  const result = await router.send('peer-a', 'hello');
  assert.equal(result.ok, true);
  assert.equal(result.via, 'relay-1');
  assert.equal(result.path_kind, 'relay');
  assert.deepEqual(result.attempts.map((attempt) => attempt.plugin), ['lan-1', 'p2p-1', 'relay-1']);
  assert.equal(fixture.lan.state.sends, 1);
  assert.equal(fixture.p2p.state.sends, 1);
  assert.equal(fixture.relay.state.sends, 1);
  assert.equal(router.diagnostics().stats.switches, 2);
  assert.equal(router.active, 'relay-1');
});

test('a failed send switches immediately, without waiting for two probe failures', async () => {
  const fixture = plugins();
  const created = createTransportRouter({ plugins: fixture.list, initial: 'lan-1', maxAttempts: 1 });
  const router = created.router;
  await router.start();

  const first = await router.send('peer-a', 'one');
  assert.equal(first.ok, false);
  assert.equal(first.code, TRANSPORT_ROUTER_CODE.ALL_FAILED);
  assert.deepEqual(first.attempts.map((attempt) => attempt.plugin), ['lan-1']);
  assert.notEqual(router.active, 'lan-1');
  assert.equal(router.diagnostics().pool.paths.find((path) => path.id === 'lan-1').tier, 'cold');
});

test('a healthy active path stays active and receives every send', async () => {
  const lan = fakeTransport({ name: 'lan' });
  const p2p = fakeTransport({ name: 'p2p' });
  const created = createTransportRouter({
    plugins: [
      { id: 'lan-1', kind: 'lan', transport: lan },
      { id: 'p2p-1', kind: 'p2p', transport: p2p },
    ],
    initial: 'lan-1',
  });
  const router = created.router;
  await router.start();
  for (let index = 0; index < 3; index += 1) {
    const result = await router.send('peer-a', `message-${index}`);
    assert.equal(result.ok, true);
    assert.equal(result.via, 'lan-1');
  }
  assert.equal(lan.state.sends, 3);
  assert.equal(p2p.state.sends, 0);
});

test('messages from every plugin are tagged with the path that carried them', async () => {
  const fixture = plugins();
  const created = createTransportRouter({ plugins: fixture.list, initial: 'lan-1' });
  const router = created.router;
  await router.start();
  const seen = [];
  const off = router.onMessage((event) => seen.push(event));
  fixture.p2p.emit({ type: 'data', body: 'p2p' });
  fixture.lan.emit({ type: 'data', body: 'lan' });
  off();
  fixture.relay.emit({ type: 'data', body: 'relay' });
  assert.deepEqual(seen.map((event) => event.via), ['p2p-1', 'lan-1']);
  assert.deepEqual(seen.map((event) => event.path_kind), ['p2p', 'lan']);
});

test('stop stops every transport and refuses further sends', async () => {
  const fixture = plugins();
  const created = createTransportRouter({ plugins: fixture.list, initial: 'lan-1' });
  const router = created.router;
  await router.start();
  await router.stop();
  assert.equal(fixture.lan.state.stops, 1);
  assert.equal(fixture.p2p.state.stops, 1);
  assert.equal(fixture.relay.state.stops, 1);
  const result = await router.send('peer-a', 'after-stop');
  assert.equal(result.ok, false);
  assert.equal(result.code, TRANSPORT_ROUTER_CODE.STOPPED);
});

test('a plugin without the transport shape is refused, and a single usable plugin still works', async () => {
  const lan = fakeTransport({ name: 'lan' });
  const created = createTransportRouter({
    plugins: [
      { id: 'broken', kind: 'p2p', transport: { send() {} } },
      { id: 'lan-1', kind: 'lan', transport: lan },
    ],
    initial: 'lan-1',
  });
  assert.equal(created.ok, true);
  assert.equal(created.refused.length, 1);
  assert.equal(created.refused[0].plugin, 'broken');
  const router = created.router;
  await router.start();
  const result = await router.send('peer-a', 'x');
  assert.equal(result.ok, true);
  assert.equal(result.via, 'lan-1');
});

test('no usable plugin is a typed failure, not an empty router', () => {
  const created = createTransportRouter({ plugins: [{ id: 'broken', kind: 'p2p', transport: {} }] });
  assert.equal(created.ok, false);
  assert.equal(created.code, TRANSPORT_ROUTER_CODE.BAD_PLUGINS);
});

test('probe feeds the pool and a dead active path is switched by policy', async () => {
  const lan = fakeTransport({ name: 'lan' });
  lan.probe = async () => ({ ok: false, code: 'PROBE_DOWN' });
  const p2p = fakeTransport({ name: 'p2p' });
  p2p.probe = async () => ({ ok: true, rtt_ms: 1 });
  const created = createTransportRouter({
    plugins: [
      { id: 'lan-1', kind: 'lan', transport: lan },
      { id: 'p2p-1', kind: 'p2p', transport: p2p },
    ],
    initial: 'lan-1',
  });
  const router = created.router;
  await router.start();
  await router.probe();
  assert.equal(router.active, 'lan-1');
  await router.probe();
  assert.equal(router.active, 'p2p-1');
});
