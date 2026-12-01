import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  LAN_ACCELERATOR_MIN_BYTES,
  PATH_CLASS,
  canUseLanAccelerator,
  classifyAddress,
  classifyCandidatePair,
  isCgnat,
  isRfc1918,
  isTailscaleUla,
  negotiateTransportCapabilities,
  transportCapabilities,
} from '../src/agent/webrtc/path-class.mjs';

const host = (address) => ({ type: 'host', address });
const relay = (address) => ({ type: 'relay', address });

describe('LAN / P2P / TURN classification', () => {
  it('recognises RFC1918, loopback and link-local as LAN', () => {
    for (const address of ['10.0.0.7', '172.16.4.2', '192.168.1.5', '127.0.0.1', '169.254.2.2', 'fe80::1']) {
      assert.equal(classifyAddress(address), PATH_CLASS.LAN, address);
    }
    assert.equal(isRfc1918('192.168.1.5'), true);
    assert.equal(isRfc1918('8.8.8.8'), false);
  });

  it('classifies Tailscale CGNAT and ULA as P2P even when ICE calls them host candidates', () => {
    for (const address of ['100.64.0.1', '100.127.255.254', 'fd7a:115c:a1e0::1']) {
      assert.equal(classifyAddress(address), PATH_CLASS.P2P, address);
    }
    assert.equal(isCgnat('100.64.0.1'), true);
    assert.equal(isCgnat('100.128.0.1'), false);
    assert.equal(isTailscaleUla('fd7a:115c:a1e0::1'), true);
    assert.equal(classifyCandidatePair({ local: host('100.64.0.1'), remote: host('100.64.0.2') }).path, PATH_CLASS.P2P);
  });

  it('classifies a selected relay candidate as TURN even when the other side is a host', () => {
    const result = classifyCandidatePair({ local: host('192.168.1.5'), remote: relay('203.0.113.9') });
    assert.equal(result.path, PATH_CLASS.TURN);
    assert.equal(result.relay, true);
    assert.equal(result.lan_accelerator, false);
  });

  it('only calls a pair LAN when neither side is a routed overlay or public address', () => {
    assert.equal(classifyCandidatePair({ local: host('192.168.1.5'), remote: host('192.168.1.9') }).path, PATH_CLASS.LAN);
    assert.equal(classifyCandidatePair({ local: host('192.168.1.5'), remote: host('8.8.8.8') }).path, PATH_CLASS.P2P);
    assert.equal(classifyCandidatePair({ local: host('192.168.1.5'), remote: host('100.64.0.9') }).path, PATH_CLASS.P2P);
  });

  it('allows the LAN accelerator only for a LAN pair at or above 1 MiB and when both sides agree', () => {
    assert.equal(LAN_ACCELERATOR_MIN_BYTES, 1024 * 1024);
    assert.equal(canUseLanAccelerator({ path: PATH_CLASS.LAN, bytes: LAN_ACCELERATOR_MIN_BYTES }), true);
    assert.equal(canUseLanAccelerator({ path: PATH_CLASS.LAN, bytes: LAN_ACCELERATOR_MIN_BYTES - 1 }), false);
    assert.equal(canUseLanAccelerator({ path: PATH_CLASS.P2P, bytes: LAN_ACCELERATOR_MIN_BYTES }), false);
    assert.equal(canUseLanAccelerator({ path: PATH_CLASS.LAN, bytes: LAN_ACCELERATOR_MIN_BYTES, bothSupport: false }), false);
  });

  it('negotiates capabilities as an intersection, never an implicit yes', () => {
    const local = transportCapabilities({ p2p: true, turn: false, relay: true, lanAccelerator: true });
    const remote = transportCapabilities({ p2p: true, turn: true, relay: true });
    assert.deepEqual(negotiateTransportCapabilities(local, remote), {
      'transport.p2p': true,
      'transport.turn': false,
      'transport.relay': true,
      'transport.lan_accelerator': false,
    });
  });
});
