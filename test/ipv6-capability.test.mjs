/**
 * IPv6 capability detection tests.
 *
 * Every case injects a fake interface list; no real NIC and no outbound probe is involved. The
 * cases pin the prefix boundaries that matter for pairing: IPv4-mapped and documentation/benchmark
 * ranges must not be reported as a clean global, tunneled prefixes stay separate from global, and
 * the advice wording must not carry absolute success claims.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  IPV6_KIND,
  IPV6_VERDICT,
  analyzeNetworkInterfaces,
  buildAdvice,
  classifyAddress,
} from '../src/agent/webrtc/ipv6-capability.mjs';

function iface(address, family = 'IPv6', internal = false) {
  return { address, family, internal };
}

function entriesFor(...list) {
  return { eth0: list };
}

describe('IPv6 address classification', () => {
  it('classifies each prefix boundary correctly', () => {
    assert.equal(classifyAddress('2408:dead:beef::1').kind, IPV6_KIND.GLOBAL);
    assert.equal(classifyAddress('fd00::1').kind, IPV6_KIND.ULA);
    assert.equal(classifyAddress('fe80::1').kind, IPV6_KIND.LINK_LOCAL);
    assert.equal(classifyAddress('::1').kind, IPV6_KIND.LOOPBACK);
    // IPv4-mapped must never be counted as global.
    assert.equal(classifyAddress('::ffff:192.168.1.1').kind, IPV6_KIND.IPV4_MAPPED);
    // 6to4 and Teredo are tunneled, not a clean global.
    assert.equal(classifyAddress('2002:c000:0201::1').kind, IPV6_KIND.TUNNELED);
    assert.equal(classifyAddress('2001:0:1::1').kind, IPV6_KIND.TUNNELED);
    // Documentation and benchmark ranges are excluded from usable global.
    assert.equal(classifyAddress('2001:db8::1').kind, IPV6_KIND.DOCUMENTATION);
    assert.equal(classifyAddress('2001:2::1').kind, IPV6_KIND.BENCHMARK);
  });

  it('keeps the zone suffix on a link-local address', () => {
    const result = classifyAddress('fe80::1%eth0');
    assert.equal(result.kind, IPV6_KIND.LINK_LOCAL);
    assert.equal(result.address, 'fe80::1');
    assert.equal(result.zone, 'eth0');
  });

  it('treats an unrecognised or malformed literal as unknown/invalid', () => {
    assert.equal(classifyAddress('not-an-ip').valid, false);
    assert.equal(classifyAddress('100::1').kind, IPV6_KIND.UNKNOWN);
  });
});

describe('IPv6 verdict over injected interfaces', () => {
  it('an IPv4-only machine reports no IPv6 and the missing-v6 advice', () => {
    const summary = analyzeNetworkInterfaces(
      entriesFor(iface('192.168.1.10', 'IPv4')),
    );
    assert.equal(summary.verdict, IPV6_VERDICT.NO_IPV6);
    assert.equal(summary.has_global, false);
    const advice = buildAdvice(summary);
    assert.equal(advice.code, IPV6_VERDICT.NO_IPV6);
    assert.match(advice.cause, /未上报任何 v6/);
  });

  it('a ULA-only machine reports ULA and the non-globally-routable advice', () => {
    const summary = analyzeNetworkInterfaces(entriesFor(iface('fd00::1')));
    assert.equal(summary.verdict, IPV6_VERDICT.ONLY_ULA);
    const advice = buildAdvice(summary);
    assert.match(advice.cause, /不可在公网全球路由/);
  });

  it('a tunneled-only machine reports tunneled, not global', () => {
    const summary = analyzeNetworkInterfaces(
      entriesFor(iface('2001:0:1::1')),
    );
    assert.equal(summary.verdict, IPV6_VERDICT.ONLY_TUNNELED);
    assert.equal(summary.clean_global, 0);
  });

  it('a clean global mixed with link-local still reports clean global', () => {
    const summary = analyzeNetworkInterfaces(
      entriesFor(iface('2408:dead:beef::1'), iface('fe80::1%eth0')),
    );
    assert.equal(summary.verdict, IPV6_VERDICT.CLEAN_GLOBAL);
    assert.equal(summary.clean_global, 1);
    assert.ok(summary.addresses.some((item) => item.kind === IPV6_KIND.LINK_LOCAL));
  });

  it('IPv4-mapped and documentation addresses do not count toward global', () => {
    const summary = analyzeNetworkInterfaces(
      entriesFor(
        iface('::ffff:192.168.1.1'),
        iface('2001:db8::1'),
      ),
    );
    assert.equal(summary.verdict, IPV6_VERDICT.NO_IPV6);
    assert.equal(summary.clean_global, 0);
  });
});

describe('advice wording boundary', () => {
  it('every advice branch avoids absolute success claims', () => {
    for (const verdict of Object.values(IPV6_VERDICT)) {
      const summary = { verdict, kinds: [], addresses: [], clean_global: 0, has_global: false };
      const advice = buildAdvice(summary);
      const text = [advice.title, advice.cause, ...advice.next_steps].join('\n');
      assert.ok(!text.includes('100%'), `${verdict} must not claim 100%`);
      assert.ok(!text.includes('必然'), `${verdict} must not claim "必然"`);
      assert.ok(!text.includes('一定成功'), `${verdict} must not claim "一定成功"`);
    }
  });

  it('the global branch keeps the inbound-reachability caveat', () => {
    const summary = analyzeNetworkInterfaces(entriesFor(iface('2408:dead:beef::1')));
    const advice = buildAdvice(summary);
    assert.ok(advice.next_steps.some((step) => step.includes('入站可达') || step.includes('防火墙')));
  });
});
