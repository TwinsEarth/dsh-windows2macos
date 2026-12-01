import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  DEFAULT_SCTP_CONFIG,
  PATH_TIER,
  createTransportPool,
  normalizeSctpConfig,
} from '../src/agent/webrtc/transport-pool.mjs';
import { PATH_CLASS } from '../src/agent/webrtc/path-class.mjs';

function pool(overrides = {}) {
  return createTransportPool({
    plugins: [
      { id: 'lan', kind: PATH_CLASS.LAN },
      { id: 'p2p', kind: PATH_CLASS.P2P },
      { id: 'turn', kind: PATH_CLASS.TURN },
    ],
    now: () => 0,
    ...overrides,
  });
}

describe('schedulable transport pool', () => {
  it('starts with LAN hot and the rest warm', () => {
    const created = pool();
    assert.equal(created.active, 'lan');
    const tiers = Object.fromEntries(created.snapshot().paths.map((entry) => [entry.id, entry.tier]));
    assert.deepEqual(tiers, { lan: PATH_TIER.HOT, p2p: PATH_TIER.WARM, turn: PATH_TIER.WARM });
  });

  it('switches immediately when the active path is dead', () => {
    const created = pool();
    created.observe({ id: 'p2p', ok: true, rttMs: 20, at: 100 });
    created.observe({ id: 'lan', ok: false, at: 200 });
    const second = created.observe({ id: 'lan', ok: false, at: 300 });
    assert.equal(created.active, 'p2p');
    assert.equal(second.active, 'p2p');
    assert.equal(created.snapshot().paths.find((entry) => entry.id === 'lan').tier, PATH_TIER.COLD);
  });

  it('waits out the hysteresis window before a discretionary switch', () => {
    const created = pool({ k: 1.5, dMs: 5_000 });
    created.observe({ id: 'lan', ok: true, rttMs: 100, at: 0 });
    created.observe({ id: 'p2p', ok: true, rttMs: 10, at: 0 });
    assert.deepEqual(created.choose({ at: 0 }), {
      action: 'stay',
      reason: 'hysteresis',
      active: 'lan',
      best: 'p2p',
      pending_ms: 5_000,
    });
    assert.equal(created.choose({ at: 4_999 }).action, 'stay');
    assert.deepEqual(created.choose({ at: 5_000 }), {
      action: 'switch',
      mode: 'discretionary',
      from: 'lan',
      to: 'p2p',
      reason: 'better-path',
      active: 'lan',
    });
  });

  it('does not flap for a small improvement inside the K threshold', () => {
    const created = pool({ k: 1.5, dMs: 5_000 });
    created.observe({ id: 'lan', ok: true, rttMs: 50, at: 0 });
    created.observe({ id: 'p2p', ok: true, rttMs: 40, at: 0 });
    assert.equal(created.choose({ at: 10_000 }).action, 'stay');
    assert.equal(created.choose({ at: 10_000 }).reason, 'within-threshold');
  });

  it('exposes hot/warm/cold gauges and probe counters through the metrics port', () => {
    const counters = [];
    const gauges = [];
    const metrics = {
      increment: (name, labels) => counters.push([name, labels]),
      setGauge: (name, labels, value) => gauges.push([name, labels, value]),
    };
    const created = pool({ metrics });
    created.observe({ id: 'lan', ok: true, rttMs: 5, at: 1 });
    created.observe({ id: 'p2p', ok: false, at: 2 });
    assert.ok(counters.some(([name, labels]) => name === 'wm_transport_path_probe_total' && labels.path === 'lan' && labels.result === 'ok'));
    assert.ok(counters.some(([name, labels]) => name === 'wm_transport_path_probe_total' && labels.path === 'p2p' && labels.result === 'fail'));
    assert.ok(gauges.some(([name, labels]) => name === 'wm_transport_path_pool_size' && labels.tier === 'hot'));
  });

  it('normalizes SCTP/DataChannel options without disabling backpressure', () => {
    assert.deepEqual(normalizeSctpConfig({}), { ...DEFAULT_SCTP_CONFIG });
    assert.deepEqual(normalizeSctpConfig({ maxBufferedAmount: 1024, maxFragmentBytes: 4096, ordered: false }), {
      max_buffered_amount: DEFAULT_SCTP_CONFIG.max_buffered_amount,
      max_fragment_bytes: 4096,
      partial_reliability: true,
      ordered: false,
    });
    assert.equal(normalizeSctpConfig({ max_buffered_amount: 8 * 1024 * 1024 }).max_buffered_amount, 8 * 1024 * 1024);
  });

  it('rejects duplicate ids and unknown kinds instead of silently dropping a path', () => {
    assert.equal(createTransportPool({ plugins: [{ id: 'lan', kind: PATH_CLASS.LAN }, { id: 'lan', kind: PATH_CLASS.P2P }] }).code, 'TRANSPORT_PLUGIN_DUPLICATE');
    assert.equal(createTransportPool({ plugins: [{ id: 'x', kind: 'carrier-pigeon' }] }).code, 'TRANSPORT_PLUGIN_KIND_INVALID');
  });
});
