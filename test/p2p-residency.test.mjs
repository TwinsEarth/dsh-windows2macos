/** P2P residency: pin on start, unpin on stop, and restore what survived a restart. */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { createResidencyStore } from '../src/plugin/p2p-webrtc/residency.mjs';
import { P2PWebRtcService, normalizePluginConfig } from '../src/plugin/p2p-webrtc-plugin.mjs';

const tempFile = () => join(mkdtempSync(join(tmpdir(), 'w2m-res-')), 'p2p-residency.json');

function clock(start = 1_000) {
  const ref = { value: start };
  return { ref, now: () => ref.value };
}

function fakeRuntime() {
  const ensures = [];
  const failFor = new Set();
  const pool = {
    async ensure(peer) {
      ensures.push(peer);
      if (failFor.has(peer)) return { ok: false, code: 'PEER_UNREACHABLE', peer };
      return { ok: true, peer, state: 'ready', transport: null };
    },
    peerStatus: (peer) => (ensures.includes(peer) ? { state: 'ready' } : null),
    async closePeer(peer) {
      return { ok: true, closed: true, peer };
    },
  };
  const runtime = {
    ensures,
    failFor,
    pool,
    async ensure() {
      return { ok: true, owner: 'test', pool, reused: true };
    },
    status() {
      return { ready: true, owner: 'test', diagnostics: { peers: ensures.map((peer) => ({ peer })) } };
    },
    async stop() {
      return { ok: true };
    },
  };
  return runtime;
}

function serviceWith(store, runtime) {
  const cfg = normalizePluginConfig(
    { mode: 'pool', machineId: 'm1', peerTimeoutMs: 50, providerCommand: 'fake-webrtc-engine' },
    { dshHome: join(tmpdir(), 'w2m-res-home'), poolRuntime: runtime },
  );
  return new P2PWebRtcService(cfg, { residency: store, poolRuntime: runtime });
}

describe('residency store', () => {
  it('pins once, preserves the original pinned_at, and unpins idempotently', () => {
    const file = tempFile();
    const { now, ref } = clock();
    const store = createResidencyStore({ file, now });
    assert.equal(store.pin('m2').ok, true);
    ref.value = 2_000;
    assert.equal(store.pin('m2').ok, true);
    const snapshot = store.snapshot();
    assert.equal(snapshot.count, 1);
    assert.equal(snapshot.peers[0].pinned_at, new Date(1_000).toISOString());
    assert.equal(snapshot.peers[0].last_ok_at, new Date(2_000).toISOString());

    assert.equal(store.unpin('m2').removed, true);
    assert.equal(store.unpin('m2').removed, false);
    assert.equal(store.snapshot().count, 0);
  });

  it('enforces the peer cap and keeps the file free of credentials', () => {
    const file = tempFile();
    const store = createResidencyStore({ file, maxPeers: 2 });
    assert.equal(store.pin('m1').ok, true);
    assert.equal(store.pin('m2').ok, true);
    const third = store.pin('m3');
    assert.equal(third.ok, false);
    assert.equal(third.code, 'P2P_RESIDENCY_LIMIT');
    const body = readFileSync(file, 'utf8');
    assert.equal(body.includes('token'), false);
    assert.equal(body.includes('secret'), false);
  });

  it('treats a corrupt file as empty instead of throwing, and reports it', () => {
    const file = tempFile();
    writeFileSync(file, '{ not json', 'utf8');
    const store = createResidencyStore({ file });
    assert.deepEqual(store.peers(), []);
    const snapshot = store.snapshot();
    assert.equal(snapshot.corrupt, true);
    assert.equal(snapshot.count, 0);
    assert.equal(store.pin('m1').ok, true);
    assert.equal(store.snapshot().corrupt, false);
  });

  it('clears the resident set', () => {
    const store = createResidencyStore({ file: tempFile() });
    store.pin('m1');
    store.pin('m2');
    assert.equal(store.clear().ok, true);
    assert.equal(store.peers().length, 0);
  });
});

describe('service residency lifecycle', () => {
  it('pins a prepared peer on start, unpins it on stop, and keeps it on dispose', async () => {
    const store = createResidencyStore({ file: tempFile() });
    const runtime = fakeRuntime();
    const service = serviceWith(store, runtime);

    const started = await service.start({ peer_machine_id: 'm3' });
    assert.equal(started.ok, true, JSON.stringify(started));
    assert.deepEqual(store.peers(), ['m3']);
    assert.equal(service.status().residency.count, 1);
    assert.equal(service.status().active_peer, 'm3');

    const stopped = await service.stop({ peer_machine_id: 'm3' });
    assert.equal(stopped.ok, true);
    assert.deepEqual(store.peers(), []);
    assert.equal(service.status().active_peer, null);

    await service.start({ peer_machine_id: 'm4' });
    await service.dispose();
    assert.deepEqual(store.peers(), ['m4'], 'dispose must leave the resident set for the next mount');
  });

  it('does not pin when the caller passes pin:false', async () => {
    const store = createResidencyStore({ file: tempFile() });
    const runtime = fakeRuntime();
    const service = serviceWith(store, runtime);
    await service.start({ peer_machine_id: 'm3', pin: false });
    assert.deepEqual(store.peers(), []);
  });

  it('rehydrates with bounded concurrency and records per-peer failures', async () => {
    const store = createResidencyStore({ file: tempFile() });
    store.pin('m2');
    store.pin('m3');
    const runtime = fakeRuntime();
    runtime.failFor.add('m3');
    const service = serviceWith(store, runtime);

    const restored = await service.rehydrate({ concurrency: 1 });
    assert.equal(restored.ok, false);
    assert.equal(restored.attempted, 2);
    assert.equal(restored.restored, 1);
    assert.equal(restored.failed, 1);
    assert.deepEqual(restored.results.map((entry) => entry.peer), ['m2', 'm3']);
    assert.deepEqual(service.status().rehydrate.results.map((entry) => entry.code ?? null), [null, 'PEER_UNREACHABLE']);
    const m3 = store.snapshot().peers.find((peer) => peer.machine_id === 'm3');
    assert.equal(m3.last_error, 'PEER_UNREACHABLE');
  });
});

describe('residency configuration', () => {
  it('defaults to <dshHome>/p2p-residency.json and autoRestore=true', () => {
    const cfg = normalizePluginConfig({ mode: 'pool' }, { dshHome: join(tmpdir(), 'w2m-res-home') });
    assert.equal(cfg.auto_restore, true);
    assert.ok(cfg.residency_file.endsWith('p2p-residency.json'));
    const off = normalizePluginConfig({ autoRestore: false }, { dshHome: join(tmpdir(), 'w2m-res-home') });
    assert.equal(off.auto_restore, false);
  });
});
