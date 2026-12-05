/**
 * LAN / P2P / TURN / Relay classification (P0 transport hardening).
 *
 * ICE already chooses a candidate pair. This module answers the product question the operator
 * asked for: which of the four data-plane paths did it choose, and may a large transfer use the
 * LAN accelerator?
 *
 * The important distinction is Tailscale-style overlay addresses. `100.64.0.0/10` is CGNAT and
 * `fd7a:115c:a1e0::/48` is Tailscale's ULA space; both can appear as a `host` candidate, but they
 * are *not* a LAN. Treating them as LAN would try to start the Noise/TCP accelerator across a
 * routed overlay, which is exactly the path that does not have LAN semantics.
 */
import net from 'node:net';

import { classifyAddress as classifyIpv6, IPV6_KIND } from './ipv6-capability.mjs';

export const PATH_CLASS = Object.freeze({
  LAN: 'lan',
  P2P: 'p2p',
  TURN: 'turn',
  RELAY: 'relay',
  UNKNOWN: 'unknown',
});

export const PATH_CLASS_ORDER = Object.freeze([PATH_CLASS.LAN, PATH_CLASS.P2P, PATH_CLASS.TURN, PATH_CLASS.RELAY]);

/** Above this size the LAN path may use the Noise/TCP accelerator instead of DataChannel chunks. */
export const LAN_ACCELERATOR_MIN_BYTES = 1024 * 1024;

function isV4(address) {
  return /^\d{1,3}(?:\.\d{1,3}){3}$/.test(address);
}

function v4Parts(address) {
  return address.split('.').map((part) => Number(part));
}

/** RFC 1918, loopback, link-local and the IPv4 broadcast/unspecified edge. */
export function isRfc1918(address) {
  if (typeof address !== 'string' || !isV4(address)) return false;
  const [a, b] = v4Parts(address);
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

export function isLoopback(address) {
  if (typeof address !== 'string') return false;
  if (address === '::1' || address === '0:0:0:0:0:0:0:1') return true;
  if (!isV4(address)) return false;
  return v4Parts(address)[0] === 127;
}

export function isLinkLocal(address) {
  if (typeof address !== 'string') return false;
  if (/^fe[89ab][0-9a-f]:/i.test(address)) return true;
  if (!isV4(address)) return false;
  const [a, b] = v4Parts(address);
  return a === 169 && b === 254;
}

/** CGNAT / Tailscale IPv4 space. Explicitly not LAN. */
export function isCgnat(address) {
  if (typeof address !== 'string' || !isV4(address)) return false;
  const [a, b] = v4Parts(address);
  return a === 100 && b >= 64 && b <= 127;
}

/** Tailscale's IPv6 ULA prefix. Explicitly not LAN. */
export function isTailscaleUla(address) {
  return typeof address === 'string' && /^fd7a:115c:a1e0:/i.test(address);
}

export function isOverlay(address) {
  return isCgnat(address) || isTailscaleUla(address);
}

export function isPrivate(address) {
  return isRfc1918(address) || isLoopback(address) || isLinkLocal(address);
}

/** Capability v6 kind -> transport path class. Link-local/loopback stay LAN; routed v6 goes P2P. */
const V6_PATH_CLASS = Object.freeze({
  [IPV6_KIND.GLOBAL]: PATH_CLASS.P2P,
  [IPV6_KIND.ULA]: PATH_CLASS.P2P,
  [IPV6_KIND.LINK_LOCAL]: PATH_CLASS.LAN,
  [IPV6_KIND.LOOPBACK]: PATH_CLASS.LAN,
  [IPV6_KIND.TUNNELED]: PATH_CLASS.P2P,
});

/**
 * Classify one address without knowing the candidate type. `host` alone is not enough: a host
 * candidate can carry a public address when the machine is directly addressed. A DNS/mDNS name
 * (anything that is not a literal IP) is reported UNKNOWN rather than guessed as an address.
 */
export function classifyAddress(address) {
  if (typeof address !== 'string' || address.trim() === '') return PATH_CLASS.UNKNOWN;
  const value = address.trim();
  if (isOverlay(value)) return PATH_CLASS.P2P;
  if (isPrivate(value)) return PATH_CLASS.LAN;
  const family = net.isIP(value);
  if (family === 4) return PATH_CLASS.P2P;
  if (family === 6) {
    const ipv6 = classifyIpv6(value);
    return V6_PATH_CLASS[ipv6.kind] ?? PATH_CLASS.UNKNOWN;
  }
  return PATH_CLASS.UNKNOWN;
}

function candidateType(candidate) {
  return typeof candidate?.type === 'string' ? candidate.type.toLowerCase() : 'unknown';
}

/**
 * Classify a selected pair. Relay (TURN) wins when either side is a relay candidate, because the
 * bytes really do traverse the TURN server even if the other side is a host candidate.
 *
 * @param {{local?: object|null, remote?: object|null}} pair
 * @returns {{path: string, local: string, remote: string, relay: boolean, lan_accelerator: boolean, reason: string}}
 */
export function classifyCandidatePair(pair = {}) {
  const localType = candidateType(pair.local);
  const remoteType = candidateType(pair.remote);
  const localClass = classifyAddress(pair.local?.address);
  const remoteClass = classifyAddress(pair.remote?.address);
  const relay = localType === 'relay' || remoteType === 'relay';
  if (relay) {
    return { path: PATH_CLASS.TURN, local: localClass, remote: remoteClass, relay: true, lan_accelerator: false, reason: 'relay-candidate' };
  }
  if (localClass === PATH_CLASS.P2P || remoteClass === PATH_CLASS.P2P) {
    return { path: PATH_CLASS.P2P, local: localClass, remote: remoteClass, relay: false, lan_accelerator: false, reason: 'overlay-or-public' };
  }
  if (localClass === PATH_CLASS.LAN || remoteClass === PATH_CLASS.LAN) {
    return { path: PATH_CLASS.LAN, local: localClass, remote: remoteClass, relay: false, lan_accelerator: true, reason: 'private-or-link-local' };
  }
  return { path: PATH_CLASS.UNKNOWN, local: localClass, remote: remoteClass, relay: false, lan_accelerator: false, reason: 'unclassified' };
}

/** Whether a payload may use the LAN Noise/TCP accelerator. */
export function canUseLanAccelerator({ path, bytes, bothSupport = true } = {}) {
  return path === PATH_CLASS.LAN && bothSupport === true && Number.isFinite(bytes) && bytes >= LAN_ACCELERATOR_MIN_BYTES;
}

/**
 * Control-plane capabilities. Both peers advertise these; the negotiation result is the
 * intersection, so an old client that lacks `transport.turn` is never sent a TURN-only plan.
 */
export const TRANSPORT_CAPABILITY_KEYS = Object.freeze([
  'transport.p2p',
  'transport.turn',
  'transport.relay',
  'transport.lan_accelerator',
]);

export function transportCapabilities({ p2p = true, turn = false, relay = true, lanAccelerator = false } = {}) {
  return {
    [TRANSPORT_CAPABILITY_KEYS[0]]: p2p === true,
    [TRANSPORT_CAPABILITY_KEYS[1]]: turn === true,
    [TRANSPORT_CAPABILITY_KEYS[2]]: relay === true,
    [TRANSPORT_CAPABILITY_KEYS[3]]: lanAccelerator === true,
  };
}

/** Intersection of two capability objects; absent is `false`, never an implicit yes. */
export function negotiateTransportCapabilities(local = {}, remote = {}) {
  const keys = new Set([...Object.keys(local), ...Object.keys(remote)]);
  const out = {};
  for (const key of keys) out[key] = local[key] === true && remote[key] === true;
  return out;
}
