import test from 'node:test';
import assert from 'node:assert/strict';

import { summarizeNatProbe } from '../src/p2p/doctor.mjs';

test('doctor NAT verdict: endpoint-dependent NAT requires relay or TURN', () => {
  const verdict = summarizeNatProbe({
    ok: true,
    mapping: 'endpoint-dependent',
    reflexive: { address: '39.144.46.107', port: 8692 },
    local: { address: '0.0.0.0', port: 52063 },
    servers: [
      { server: '43.166.20.228:3478', ok: true, reflexive: { address: '39.144.46.107', port: 8692 }, rttMs: 20, error: null },
      { server: 'stun.l.google.com:19302', ok: true, reflexive: { address: '39.144.46.107', port: 8519 }, rttMs: 30, error: null },
    ],
    error: null,
  });
  assert.equal(verdict.mapping, 'endpoint-dependent');
  assert.equal(verdict.direct_p2p_possible, false);
  assert.equal(verdict.webrtc_requires_turn, true);
  assert.equal(verdict.recommended_transport, 'relay');
  assert.match(verdict.reason, /NAT_ENDPOINT_DEPENDENT/);
  assert.equal(verdict.servers[0].rtt_ms, 20);
});

test('doctor NAT verdict: endpoint-independent and none mappings stay direct', () => {
  for (const mapping of ['none', 'endpoint-independent']) {
    const verdict = summarizeNatProbe({
      ok: true,
      mapping,
      reflexive: { address: '203.0.113.5', port: 40000 },
      local: { address: '0.0.0.0', port: 40000 },
      servers: [{ server: '43.166.20.228:3478', ok: true, reflexive: { address: '203.0.113.5', port: 40000 }, rttMs: 12, error: null }],
      error: null,
    });
    assert.equal(verdict.mapping, mapping);
    assert.equal(verdict.direct_p2p_possible, true);
    assert.equal(verdict.webrtc_requires_turn, false);
    assert.equal(verdict.recommended_transport, 'direct');
  }
});

test('doctor NAT verdict: one answer is unknown and keeps relay fallback', () => {
  const verdict = summarizeNatProbe({
    ok: true,
    mapping: 'unknown',
    reflexive: { address: '203.0.113.5', port: 40000 },
    local: { address: '0.0.0.0', port: 40000 },
    servers: [{ server: '43.166.20.228:3478', ok: true, reflexive: { address: '203.0.113.5', port: 40000 }, rttMs: 12, error: null }],
    error: null,
  });
  assert.equal(verdict.mapping, 'unknown');
  assert.equal(verdict.direct_p2p_possible, true);
  assert.equal(verdict.recommended_transport, 'unknown');
  assert.match(verdict.reason, /NAT_MAPPING_UNKNOWN/);
});

test('doctor NAT verdict: unreachable STUN is a reported diagnosis, not a throw', () => {
  const verdict = summarizeNatProbe({
    ok: false,
    mapping: 'unknown',
    reflexive: null,
    local: { address: '0.0.0.0', port: 52063 },
    servers: [],
    error: 'STUN_UNREACHABLE: no configured STUN server answered',
  });
  assert.equal(verdict.ok, false);
  assert.equal(verdict.mapping, 'unknown');
  assert.equal(verdict.direct_p2p_possible, null);
  assert.equal(verdict.webrtc_requires_turn, null);
  assert.equal(verdict.recommended_transport, 'unknown');
  assert.match(verdict.reason, /STUN_UNREACHABLE/);
});