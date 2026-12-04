/**
 * IPv6 authority formatting/parsing tests.
 *
 * Pins the bracket rule so later wiring cannot re-derive it by hand: IPv6 literals are bracketed
 * in a host:port authority, IPv4 is never bracketed, and a zone suffix survives a round trip.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  authorityFromUrl,
  formatAuthority,
  formatHost,
  formatOrigin,
  isIPv6Literal,
  parseAuthority,
} from '../src/agent/webrtc/ipv6-authority.mjs';

describe('host classification', () => {
  it('recognises IPv6 literals and tolerates a zone suffix', () => {
    assert.equal(isIPv6Literal('2408:dead:beef::1'), true);
    assert.equal(isIPv6Literal('fe80::1%eth0'), true);
    assert.equal(isIPv6Literal('192.0.2.10'), false);
    assert.equal(isIPv6Literal('host.example'), false);
  });
});

describe('authority formatting', () => {
  it('brackets an IPv6 literal but never an IPv4 address', () => {
    assert.equal(formatHost('2408:dead:beef::1'), '[2408:dead:beef::1]');
    assert.equal(formatHost('192.0.2.10'), '192.0.2.10');
    assert.equal(formatHost('host.example'), 'host.example');
  });

  it('builds host:port with the IPv6 brackets in place', () => {
    assert.equal(formatAuthority('2408:dead:beef::1', 8787), '[2408:dead:beef::1]:8787');
    assert.equal(formatAuthority('192.0.2.10', 8787), '192.0.2.10:8787');
    assert.equal(formatAuthority('::1', null), '[::1]');
  });

  it('builds a ws/wss origin', () => {
    assert.equal(formatOrigin('ws', '::1', 8787), 'ws://[::1]:8787');
  });
});

describe('authority parsing', () => {
  it('parses a bracketed IPv6 authority with a port', () => {
    const parsed = parseAuthority('[2408:dead:beef::1]:8787');
    assert.equal(parsed.host, '2408:dead:beef::1');
    assert.equal(parsed.port, 8787);
    assert.equal(parsed.family, 6);
    assert.equal(parsed.bracketed, true);
  });

  it('parses [::1]:0 and keeps a zero port', () => {
    const parsed = parseAuthority('[::1]:0');
    assert.equal(parsed.host, '::1');
    assert.equal(parsed.port, 0);
    assert.equal(parsed.family, 6);
  });

  it('accepts a bare IPv6 literal without a port', () => {
    const parsed = parseAuthority('2408:dead:beef::1');
    assert.equal(parsed.host, '2408:dead:beef::1');
    assert.equal(parsed.port, null);
    assert.equal(parsed.family, 6);
  });

  it('preserves a zone suffix inside brackets', () => {
    const parsed = parseAuthority('[fe80::1%eth0]:8787');
    assert.equal(parsed.host, 'fe80::1%eth0');
    assert.equal(parsed.address, 'fe80::1');
    assert.equal(parsed.zone, 'eth0');
    assert.equal(parsed.port, 8787);
    assert.equal(parsed.family, 6);
  });

  it('parses an IPv4 authority without adding brackets', () => {
    const parsed = parseAuthority('192.0.2.10:8787');
    assert.equal(parsed.host, '192.0.2.10');
    assert.equal(parsed.port, 8787);
    assert.equal(parsed.family, 4);
    assert.equal(parsed.bracketed, false);
  });

  it('round trips a parsed authority back to its canonical form', () => {
    for (const raw of [
      '[2408:dead:beef::1]:8787',
      '[fe80::1%eth0]:8787',
      '192.0.2.10:8787',
    ]) {
      const parsed = parseAuthority(raw);
      assert.equal(formatAuthority(parsed.host, parsed.port), raw);
    }
  });

  it('reports an unclosed bracket as an invalid result', () => {
    const parsed = parseAuthority('[fe80::1:8787');
    assert.equal(parsed.family, 0);
    assert.equal(parsed.host, '');
  });
});

describe('URL authority extraction', () => {
  it('reads host and port from an https URL with a bracketed v6 literal', () => {
    const parsed = authorityFromUrl('https://[2408:dead:beef::1]:8787/path');
    assert.equal(parsed.host, '2408:dead:beef::1');
    assert.equal(parsed.port, 8787);
    assert.equal(parsed.family, 6);
  });

  it('reads a ws URL with loopback v6', () => {
    const parsed = authorityFromUrl('ws://[::1]:8787');
    assert.equal(parsed.host, '::1');
    assert.equal(parsed.port, 8787);
    assert.equal(parsed.family, 6);
  });

  it('returns null for a malformed URL', () => {
    assert.equal(authorityFromUrl('not a url'), null);
  });
});
