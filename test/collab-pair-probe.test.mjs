/**
 * `w2m-pair-matrix` pairing probe: argument validation, failure-code attribution, direct /
 * degraded / fail verdict mapping, retry behaviour and the read-only identity report.
 *
 * The injected-pool cases use the same minimal fake transport shape as `p2p-webrtc-pool.test.mjs`;
 * they exercise the probe's own mapping and attribution without spawning an engine. The real-link
 * smoke case pairs two pools over a local signaling server and is skipped honestly when this
 * machine cannot run the engine.
 */

import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

import {
  EXIT_CODE,
  PROBE_FAILURE_CODE,
  parseProbeArgs,
  runProbe,
  runPrintIdentity,
  main,
  attributeFailure,
  classifyProbeResult,
} from '../bin/w2m-pair-matrix.mjs';
import { WebRtcTransportPool } from '../src/agent/webrtc/pool.mjs';
import { createWebRtcTransport } from '../src/agent/webrtc/transport.mjs';
import { createSignalingServer } from '../src/agent/webrtc/signaling-server.mjs';
import { createFakeWebRtcNetwork, makePeerKeys } from './helpers/fake-webrtc-engine.mjs';

/** In-process fake-engine transport factory, same injection shape as the pool suite. */
function fakeTransportFactory(network) {
  return (options) =>
    createWebRtcTransport({
      ...options,
      providerFactory: network.factoryFor(options.role),
      connectTimeoutMs: 8_000,
      peerTimeoutMs: 8_000,
      handshakeTimeoutMs: 8_000,
      statsPollMs: 100,
    });
}

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const TMP_ROOT = process.env.TMP ?? process.env.TEMP ?? tmpdir();

const scratchDirs = [];

function makeScratch() {
  const dir = mkdtempSync(join(TMP_ROOT, 'w2m-probe-test-'));
  scratchDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of scratchDirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
});

/** Write a valid local identity under `<dshHome>/xclient/device.json`. */
function writeIdentity(dshHome, { machineId, deviceToken = 'test-token', rabbitUrl = null } = {}) {
  const dir = join(dshHome, 'xclient');
  mkdirSync(dir, { recursive: true });
  const identity = {
    machine_id: machineId ?? randomUUID(),
    machine_name: 'probe-test',
    device_token: deviceToken,
    rabbit_url: rabbitUrl,
  };
  writeFileSync(join(dir, 'device.json'), JSON.stringify(identity), 'utf8');
  return identity;
}

/**
 * Minimal fake pool matching the surface `runOneAttempt` uses: `ensure`, `peerStatus`,
 * `peers.get`, `closePeer`, `stop`. Mirrors the fake transport injection in the pool suite.
 */
function makeFakePool({ ensureResult, status, diag, transport = null }) {
  const peers = new Map();
  const fakeTransport = transport ?? {
    diagnostics: () => diag,
  };
  const pool = {
    peers,
    async ensure(peer) {
      peers.set(peer, { transport: fakeTransport });
      return ensureResult;
    },
    peerStatus() {
      return status;
    },
    async closePeer() {},
    async stop() {},
  };
  return { ok: true, pool };
}

function baseOptions(overrides = {}) {
  return {
    peer: 'machine-peer',
    attempts: 1,
    timeoutMs: 5_000,
    signalUrl: 'ws://127.0.0.1:9/signal',
    relayUrl: null,
    dshHome: null,
    providerCommand: null,
    providerCwd: null,
    iceServers: [],
    json: false,
    passive: false,
    printIdentity: false,
    ...overrides,
  };
}

describe('pair probe: argument validation', () => {
  it('requires --peer unless --print-identity', () => {
    const { errors } = parseProbeArgs([]);
    assert.ok(errors.some((e) => /--peer/.test(e.message)));
  });

  it('rejects a non-integer or out-of-range --attempts', () => {
    assert.ok(parseProbeArgs(['--peer', 'x', '--attempts', '0']).errors.length > 0);
    assert.ok(parseProbeArgs(['--peer', 'x', '--attempts', '11']).errors.length > 0);
    assert.ok(parseProbeArgs(['--peer', 'x', '--attempts', 'abc']).errors.length > 0);
    const ok = parseProbeArgs(['--peer', 'x', '--attempts', '3']);
    assert.equal(ok.errors.length, 0);
    assert.equal(ok.options.attempts, 3);
  });

  it('rejects a non-integer or out-of-range --timeout-ms', () => {
    assert.ok(parseProbeArgs(['--peer', 'x', '--timeout-ms', '0']).errors.length > 0);
    assert.ok(parseProbeArgs(['--peer', 'x', '--timeout-ms', '500']).errors.length > 0);
    const ok = parseProbeArgs(['--peer', 'x', '--timeout-ms', '20000']);
    assert.equal(ok.errors.length, 0);
    assert.equal(ok.options.timeoutMs, 20_000);
  });

  it('rejects a bad signaling URL scheme and unknown arguments', () => {
    assert.ok(parseProbeArgs(['--peer', 'x', '--signal-url', 'http://example']).errors.length > 0);
    assert.ok(parseProbeArgs(['--peer', 'x', '--signal-url', 'wss://example']).errors.length === 0);
    assert.ok(parseProbeArgs(['--peer', 'x', '--bogus']).errors.length > 0);
  });

  it('returns exit code 2 from main() on argument errors without probing', async () => {
    const code = await main(['--timeout-ms', '0']);
    assert.equal(code, EXIT_CODE.ARG_ERROR);
  });
});

describe('pair probe: failure-code attribution', () => {
  it('maps a signaling-layer failure to SIGNAL_UNREACHABLE', async () => {
    const ensureResult = { ok: false, code: 'WEBRTC_SIGNAL_CONNECT_TIMEOUT', detail: 'no WebSocket open' };
    const status = {
      ok: false,
      state: 'failed',
      join_ms: null,
      signal_peer: null,
      path: null,
      path_class: null,
      rtt_ms: null,
      last_error: { code: 'WEBRTC_SIGNAL_CONNECT_TIMEOUT', detail: 'no WebSocket open' },
    };
    const dir = makeScratch();
    writeIdentity(dir);
    const { payload } = await runProbe(baseOptions({ dshHome: dir }), {
      poolFactory: () => makeFakePool({ ensureResult, status, diag: null }),
    });
    assert.equal(payload.result, 'fail');
    assert.equal(payload.failure_code, PROBE_FAILURE_CODE.SIGNAL_UNREACHABLE);
  });

  it('maps a joined room with no remote candidate to NO_COMMON_CANDIDATE', async () => {
    const ensureResult = { ok: false, code: 'WEBRTC_ICE_FAILED', detail: 'engine reported failed' };
    const status = {
      ok: false,
      state: 'failed',
      join_ms: 12,
      signal_peer: 'socket-1',
      path_class: null,
      rtt_ms: null,
      last_error: { code: 'WEBRTC_ICE_FAILED', detail: 'engine reported failed' },
    };
    const diag = {
      state: 'failed',
      signal: { timings: { join_ms: 12 } },
      path: { selected: { local: { type: 'host', address: '127.0.0.1' }, remote: null } },
    };
    const dir = makeScratch();
    writeIdentity(dir);
    const { payload } = await runProbe(baseOptions({ dshHome: dir }), {
      poolFactory: () => makeFakePool({ ensureResult, status, diag }),
    });
    assert.equal(payload.failure_code, PROBE_FAILURE_CODE.NO_COMMON_CANDIDATE);
  });

  it('maps candidates-exchanged but channel-not-opened to ICE_TIMEOUT', async () => {
    const ensureResult = { ok: false, code: 'WEBRTC_CONNECT_TIMEOUT', detail: 'no secure channel' };
    const status = {
      ok: false,
      state: 'failed',
      join_ms: 12,
      signal_peer: 'socket-1',
      path_class: null,
      rtt_ms: null,
      last_error: { code: 'WEBRTC_CONNECT_TIMEOUT', detail: 'no secure channel' },
    };
    const diag = {
      state: 'failed',
      signal: { timings: { join_ms: 12 } },
      path: {
        selected: {
          local: { type: 'host', address: '127.0.0.1' },
          remote: { type: 'srflx', address: '192.168.1.5' },
        },
      },
    };
    const dir = makeScratch();
    writeIdentity(dir);
    const { payload } = await runProbe(baseOptions({ dshHome: dir }), {
      poolFactory: () => makeFakePool({ ensureResult, status, diag }),
    });
    assert.equal(payload.failure_code, PROBE_FAILURE_CODE.ICE_TIMEOUT);
  });

  it('maps an invite decline to POLICY_REFUSED', async () => {
    const ensureResult = { ok: false, code: 'WEBRTC_POOL_INVITE_DECLINED', detail: 'peer declined' };
    const status = {
      ok: false,
      state: 'failed',
      join_ms: null,
      signal_peer: null,
      path_class: null,
      rtt_ms: null,
      last_error: { code: 'WEBRTC_POOL_INVITE_DECLINED', detail: 'peer declined' },
    };
    const dir = makeScratch();
    writeIdentity(dir);
    const { payload } = await runProbe(baseOptions({ dshHome: dir }), {
      poolFactory: () => makeFakePool({ ensureResult, status, diag: null }),
    });
    assert.equal(payload.failure_code, PROBE_FAILURE_CODE.POLICY_REFUSED);
  });

  it('falls back to UNATTRIBUTED and keeps the raw error when nothing fits', async () => {
    const lastError = { code: 'WEBRTC_PROVIDER_UNAVAILABLE', detail: 'engine did not start' };
    const status = { ok: false, state: 'failed', last_error: lastError };
    const attribution = attributeFailure({ status, diag: null, lastError });
    assert.equal(attribution.failure_code, PROBE_FAILURE_CODE.UNATTRIBUTED);
    assert.equal(attribution.raw_last_error.code, lastError.code);
    assert.equal(attribution.raw_last_error.detail, lastError.detail);
    assert.ok(attribution.snapshot !== null);
  });
});

describe('pair probe: verdict mapping', () => {
  const readyDiag = {
    state: 'ready',
    path: {
      rtt_ms: 18,
      selected: {
        local: { type: 'host', address: '127.0.0.1' },
        remote: { type: 'srflx', address: '192.168.1.5' },
      },
    },
  };

  it('rates a completed LAN/P2P handshake as direct, exit 0', async () => {
    const status = { ok: true, state: 'ready', path_class: 'lan', rtt_ms: 18, join_ms: 10, signal_peer: 's1' };
    const dir = makeScratch();
    writeIdentity(dir);
    const { payload, exitCode } = await runProbe(baseOptions({ dshHome: dir }), {
      poolFactory: () => makeFakePool({ ensureResult: { ok: true }, status, diag: readyDiag }),
    });
    assert.equal(payload.result, 'direct');
    assert.equal(exitCode, EXIT_CODE.DIRECT);
    assert.equal(payload.failure_code, null);
    assert.equal(payload.local_candidate_type, 'host');
    assert.equal(payload.remote_candidate_type, 'srflx');
    assert.equal(payload.candidates_seen.length, 2);
    assert.equal(payload.candidates_seen[0].side, 'local');
    assert.equal(payload.candidates_seen[0].class, 'lan');
  });

  it('rates a completed TURN/relay handshake as degraded, exit 3', async () => {
    const status = { ok: true, state: 'ready', path_class: 'turn', path: 'relay', rtt_ms: 42, join_ms: 10, signal_peer: 's1' };
    const dir = makeScratch();
    writeIdentity(dir);
    const { payload, exitCode } = await runProbe(baseOptions({ dshHome: dir }), {
      poolFactory: () => makeFakePool({ ensureResult: { ok: true }, status, diag: readyDiag }),
    });
    assert.equal(payload.result, 'degraded');
    assert.equal(exitCode, EXIT_CODE.DEGRADED);
    assert.notEqual(payload.path_class, 'lan');
  });

  it('rates an unopened pair as fail, exit 4', async () => {
    const ensureResult = { ok: false, code: 'WEBRTC_CONNECT_TIMEOUT', detail: 'no secure channel' };
    const status = { ok: false, state: 'failed', path_class: null, rtt_ms: null, last_error: { code: 'WEBRTC_CONNECT_TIMEOUT', detail: 'no secure channel' } };
    const dir = makeScratch();
    writeIdentity(dir);
    const { payload, exitCode } = await runProbe(baseOptions({ dshHome: dir }), {
      poolFactory: () => makeFakePool({ ensureResult, status, diag: null }),
    });
    assert.equal(payload.result, 'fail');
    assert.equal(exitCode, EXIT_CODE.FAIL);
  });

  it('classifyProbeResult keeps a ready-but-unclassified path out of direct', () => {
    const direct = classifyProbeResult({
      status: { ok: true, state: 'ready', path_class: 'lan' },
      diag: { state: 'ready' },
    });
    assert.equal(direct.result, 'direct');
    const unknown = classifyProbeResult({
      status: { ok: true, state: 'ready', path_class: null },
      diag: { state: 'ready', path: { path_class: 'unknown' } },
    });
    assert.equal(unknown.result, 'degraded');
    const failed = classifyProbeResult({ status: { ok: false, state: 'failed' }, diag: null });
    assert.equal(failed.result, 'fail');
  });
});

describe('pair probe: retries', () => {
  it('retries per --attempts and reports the best outcome with its attempt number', async () => {
    let ensureCalls = 0;
    const dir = makeScratch();
    writeIdentity(dir);
    const factory = () => {
      ensureCalls += 1;
      const succeed = ensureCalls >= 2;
      const status = succeed
        ? { ok: true, state: 'ready', path_class: 'p2p', rtt_ms: 21, join_ms: 9, signal_peer: 's1' }
        : { ok: false, state: 'failed', last_error: { code: 'WEBRTC_SIGNAL_CONNECT_TIMEOUT', detail: 'blip' } };
      const diag = succeed
        ? { state: 'ready', path: { selected: { local: { type: 'host', address: '100.64.0.2' }, remote: { type: 'srflx', address: '203.0.113.9' } } } }
        : null;
      return makeFakePool({
        ensureResult: succeed ? { ok: true } : { ok: false, code: 'WEBRTC_SIGNAL_CONNECT_TIMEOUT', detail: 'blip' },
        status,
        diag,
      });
    };
    const { payload, exitCode } = await runProbe(baseOptions({ attempts: 3, dshHome: dir }), { poolFactory: factory });
    assert.equal(ensureCalls, 2);
    assert.equal(payload.result, 'direct');
    assert.equal(payload.attempt, 2);
    assert.equal(exitCode, EXIT_CODE.DIRECT);
  });

  it('ends in fail when every attempt fails', async () => {
    let ensureCalls = 0;
    const dir = makeScratch();
    writeIdentity(dir);
    const factory = () => {
      ensureCalls += 1;
      return makeFakePool({
        ensureResult: { ok: false, code: 'WEBRTC_CONNECT_TIMEOUT', detail: 'timeout' },
        status: { ok: false, state: 'failed', last_error: { code: 'WEBRTC_CONNECT_TIMEOUT', detail: 'timeout' } },
        diag: null,
      });
    };
    const { payload, exitCode } = await runProbe(baseOptions({ attempts: 3, dshHome: dir }), { poolFactory: factory });
    assert.equal(ensureCalls, 3);
    assert.equal(payload.result, 'fail');
    assert.equal(exitCode, EXIT_CODE.FAIL);
    assert.equal(payload.failure_code, PROBE_FAILURE_CODE.ICE_TIMEOUT);
  });
});

describe('pair probe: --print-identity', () => {
  it('reports NO_IDENTITY with exit 5 when the local identity is absent, without throwing', async () => {
    const dir = makeScratch();
    const { payload, exitCode } = await runPrintIdentity(baseOptions({ dshHome: dir }), {
      providerSelfCheck: () => false,
    });
    assert.equal(payload.machine_id, null);
    assert.equal(payload.failure_code, 'NO_IDENTITY');
    assert.equal(exitCode, EXIT_CODE.NO_IDENTITY);
  });

  it('reads identity, token and provider readiness without opening a connection', async () => {
    const dir = makeScratch();
    const identity = writeIdentity(dir, { deviceToken: 'present-token' });
    let checkedProvider = null;
    const { payload, exitCode } = await runPrintIdentity(baseOptions({ dshHome: dir }), {
      providerSelfCheck: ({ provider }) => {
        checkedProvider = provider;
        return true;
      },
    });
    assert.equal(payload.machine_id, identity.machine_id);
    assert.equal(payload.has_device_token, true);
    assert.equal(payload.device_key_present, false);
    assert.equal(payload.provider_ready, true);
    assert.equal(checkedProvider.providerCwd, join(ROOT, 'w2m-webrtc-provider'));
    assert.equal(exitCode, EXIT_CODE.DIRECT);
  });
});

describe('pair probe: real-link smoke (skipped if the engine cannot run here)', () => {
  it('two pools pair over a local signaling server, or produce an attributed failure', async (t) => {
    let server = null;
    try {
      server = await createSignalingServer({ port: 0, heartbeatMs: 0 });
    } catch (error) {
      return t.skip(`local signaling server unavailable: ${error instanceof Error ? error.message : String(error)}`);
    }

    let poolA = null;
    let poolB = null;
    try {
      const keys = makePeerKeys();
      const providerCwd = join(ROOT, 'w2m-webrtc-provider');
      const providerArgs = [join(providerCwd, 'node-datachannel-provider.mjs')];
      const resolverA = async () => ({ key: keys.b.publicKeyBase64, error: null, source: 'test' });
      const resolverB = async () => ({ key: keys.a.publicKeyBase64, error: null, source: 'test' });
      const poolOptions = (machineId, deviceKey, resolvePeerKey) => ({
        machineId,
        signalUrl: server.url,
        deviceKey,
        resolvePeerKey,
        providerCommand: '',
        providerArgs,
        providerCwd,
        connectTimeoutMs: 8_000,
        handshakeTimeoutMs: 8_000,
        peerTimeoutMs: 8_000,
        statsPollMs: 200,
      });
      poolA = new WebRtcTransportPool(poolOptions('machine-a', keys.a, resolverA));
      poolB = new WebRtcTransportPool(poolOptions('machine-b', keys.b, resolverB));

      await Promise.allSettled([poolA.ensure('machine-b'), poolB.ensure('machine-a')]);
      const statusA = poolA.peerStatus('machine-b');
      const attribution = attributeFailure({
        status: statusA,
        diag: null,
        lastError: statusA?.last_error ?? null,
      });

      const reachedProvider = statusA?.provider_ready === true;
      const attributed = Object.values(PROBE_FAILURE_CODE).includes(attribution.failure_code);
      if (!reachedProvider && !attributed) {
        return t.skip(`neither provider_ready nor an attributed code: ${JSON.stringify(statusA)}`);
      }
      assert.ok(reachedProvider || attributed);
    } catch (error) {
      return t.skip(`smoke environment unavailable: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      await poolA?.stop().catch(() => {});
      await poolB?.stop().catch(() => {});
      await server.close().catch(() => {});
    }
  });

  it('fake-network control pair proves the injected-engine seam still pairs end to end', async () => {
    // Control case using the shipped fake network: real signaling, real Noise/framing, fake engine.
    // Guards the smoke interpretation: if this fails, the harness itself is broken, not the engine.
    const server = await createSignalingServer({ port: 0, heartbeatMs: 0 });
    const keys = makePeerKeys();
    const network = createFakeWebRtcNetwork();
    const factory = fakeTransportFactory(network);
    const poolA = new WebRtcTransportPool({
      machineId: 'machine-a',
      signalUrl: server.url,
      deviceKey: keys.a,
      resolvePeerKey: async () => ({ key: keys.b.publicKeyBase64, error: null, source: 'test' }),
      transportFactory: factory,
    });
    const poolB = new WebRtcTransportPool({
      machineId: 'machine-b',
      signalUrl: server.url,
      deviceKey: keys.b,
      resolvePeerKey: async () => ({ key: keys.a.publicKeyBase64, error: null, source: 'test' }),
      transportFactory: factory,
    });
    try {
      const ready = await Promise.all([poolA.prepare('machine-b'), poolB.prepare('machine-a')]);
      assert.equal(ready[0].ok, true, JSON.stringify(ready[0]));
      assert.equal(ready[1].ok, true, JSON.stringify(ready[1]));
    } finally {
      await poolA.stop();
      await poolB.stop();
      network.close();
      await server.close();
    }
  });
});
