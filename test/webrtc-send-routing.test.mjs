/**
 * The multi-path pool takes over the live `send()`: a path-level failure retires the active plan,
 * hot-switches to the forced-relay plan, rebuilds the pair and retries inside one call. Frame-level
 * errors do not switch, because every plan would fail them the same way.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { WebRtcTransportPool } from '../src/agent/webrtc/pool.mjs';

const TURN = { urls: ['turn:turn.example:3478'], username: 'u', credential: 'p' };
const STUN = { urls: ['stun:stun.example:3478'] };

function makeFakeFactory(behaviour = {}) {
  const builds = [];
  const factory = (options) => {
    const plan = options.iceTransportPolicy === 'relay' ? 'turn' : 'p2p';
    const build = { plan, options, sends: 0 };
    builds.push(build);
    const handlers = new Set();
    return {
      ok: true,
      transport: {
        name: 'webrtc-v1',
        async start() {
          return { ok: true, transport: 'webrtc-v1' };
        },
        async stop() {
          return { ok: true };
        },
        async send() {
          build.sends += 1;
          const decision = behaviour[plan];
          if (decision === 'fail') return { ok: false, code: 'WEBRTC_NOT_READY', detail: `fake ${plan} dead` };
          if (decision === 'frame') return { ok: false, code: 'WEBRTC_FRAME_TOO_LARGE', detail: 'too big' };
          return { ok: true, fragments: 2 };
        },
        onMessage(handler) {
          handlers.add(handler);
          return () => handlers.delete(handler);
        },
        diagnostics() {
          return {
            state: 'ready',
            path: {
              verdict: plan === 'turn' ? 'relay' : 'direct',
              path_class: plan === 'turn' ? 'turn' : 'p2p',
              rtt_ms: plan === 'turn' ? 40 : 12,
            },
          };
        },
      },
    };
  };
  return { factory, builds };
}

function makePool({ behaviour = {}, iceServers = [TURN], cooldownMs = 60_000, metrics = null } = {}) {
  const { factory, builds } = makeFakeFactory(behaviour);
  const pool = new WebRtcTransportPool({
    machineId: 'machine-a',
    signalUrl: 'ws://signal.invalid/w2m',
    resolvePeerKey: async () => ({ key: 'pk', error: null }),
    transportFactory: factory,
    iceServers,
    sendPlanCooldownMs: cooldownMs,
    metrics,
  });
  return { pool, builds };
}

describe('multi-path send routing', () => {
  it('hot-switches a failed send to the forced-relay plan and retries inside the same call', async () => {
    const { pool, builds } = makePool({ behaviour: { p2p: 'fail' } });
    const sent = await pool.send('machine-b', '{"type":"p2p.ping","v":1}');

    assert.equal(sent.ok, true, JSON.stringify(sent));
    assert.equal(sent.via, 'turn');
    assert.equal(sent.path_kind, 'turn');
    assert.equal(sent.switched, true);
    assert.equal(sent.attempts, 2);
    assert.deepEqual(sent.tried, [{ plan: 'p2p', code: 'WEBRTC_NOT_READY' }]);

    assert.equal(builds.length, 2);
    assert.equal(builds[0].plan, 'p2p');
    assert.equal(builds[0].options.iceTransportPolicy, 'all');
    assert.equal(builds[1].plan, 'turn');
    assert.equal(builds[1].options.iceTransportPolicy, 'relay');
    assert.deepEqual(builds[1].options.iceServers, [TURN], 'relay plan must carry TURN only');

    const status = pool.diagnostics();
    assert.equal(status.peers[0].via, 'turn');
    assert.equal(status.peers[0].path_class, 'turn');
    assert.equal(status.send_policy.plans.length, 2);
    assert.equal(status.send_policy.turn_available, true);
    assert.equal(status.send_policy.switches, 1);
    assert.equal(status.peers[0].send_policy.active, 'turn');
    assert.equal(status.stats.send_switches, 1);
    assert.equal(status.stats.send_attempts, 2);
  });

  it('does not switch away from a frame-level failure', async () => {
    const { pool, builds } = makePool({ behaviour: { p2p: 'frame' } });
    const sent = await pool.send('machine-b', '{"type":"p2p.ping","v":1}');

    assert.equal(sent.ok, false);
    assert.equal(sent.code, 'WEBRTC_FRAME_TOO_LARGE');
    assert.equal(sent.switched, false);
    assert.equal(sent.attempts, 1);
    assert.equal(builds.length, 1);
    assert.equal(pool.diagnostics().peers[0].send_policy.active, 'p2p');
  });

  it('returns the last real failure once every plan has failed', async () => {
    const { pool, builds } = makePool({ behaviour: { p2p: 'fail', turn: 'fail' } });
    const sent = await pool.send('machine-b', '{"type":"p2p.ping","v":1}');

    assert.equal(sent.ok, false);
    assert.equal(sent.code, 'WEBRTC_NOT_READY');
    assert.equal(sent.attempts, 2);
    assert.deepEqual(
      sent.tried.map((entry) => entry.plan),
      ['p2p', 'turn'],
    );
    assert.equal(builds.length, 2);
    const policy = pool.diagnostics().peers[0].send_policy;
    assert.equal(policy.plans.every((plan) => plan.tier === 'cold'), true);
  });

  it('keeps its single usable plan when no TURN server is configured', async () => {
    const { pool, builds } = makePool({ behaviour: { p2p: 'fail' }, iceServers: [STUN] });
    const sent = await pool.send('machine-b', '{"type":"p2p.ping","v":1}');

    assert.equal(sent.ok, false);
    // The honest headline is the send failure, not "this plan needs TURN".
    assert.equal(sent.code, 'WEBRTC_NOT_READY');
    assert.equal(sent.switched, false);
    assert.equal(sent.attempts, 1);
    assert.equal(builds.length, 1);
    assert.deepEqual(
      sent.tried.map((entry) => entry.code),
      ['WEBRTC_NOT_READY', 'WEBRTC_POOL_PLAN_UNAVAILABLE'],
    );
    assert.equal(pool.diagnostics().send_policy.turn_available, false);
  });

  it('probes the preferred plan again after the cooldown, and stays on relay if it still fails', async () => {
    const { pool, builds } = makePool({ behaviour: { p2p: 'fail' }, cooldownMs: 0 });
    const first = await pool.send('machine-b', '{"type":"p2p.ping","seq":1}');
    assert.equal(first.ok, true);
    assert.equal(first.via, 'turn');

    const second = await pool.send('machine-b', '{"type":"p2p.ping","seq":2}');
    assert.equal(second.ok, true);
    assert.equal(second.via, 'turn');
    assert.equal(second.switched, true, 'the probe retries p2p, fails, and switches back');
    assert.equal(second.attempts, 2);
    assert.deepEqual(
      builds.map((build) => build.plan),
      ['p2p', 'turn', 'p2p', 'turn'],
    );
  });

  it('reports the selected plan to the metrics registry without letting metrics decide it', async () => {
    const counts = [];
    const metrics = { inc: (name, labels) => counts.push({ name, labels }) };
    const { pool } = makePool({ behaviour: { p2p: 'fail' }, metrics });
    await pool.send('machine-b', '{"type":"p2p.ping","v":1}');
    assert.deepEqual(
      counts.filter((entry) => entry.name === 'wm_transport_send_route_total').map((entry) => entry.labels),
      [
        { plan: 'p2p', path: 'unknown', result: 'fail' },
        { plan: 'turn', path: 'turn', result: 'ok' },
      ],
    );
    // The per-peer policy must not write the global pool-size gauge once per peer.
    assert.equal(counts.some((entry) => entry.name === 'wm_transport_path_pool_size'), false);
  });
});
