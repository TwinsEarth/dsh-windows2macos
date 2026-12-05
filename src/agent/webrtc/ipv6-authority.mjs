/**
 * IPv6 host:port (authority) formatting and parsing helpers.
 *
 * An IPv6 literal in an authority must be wrapped in brackets (`[2408:db8::1]:8787`) because its
 * own colons would otherwise be confused with the host/port separator. This module keeps that rule
 * in one place so later wiring (signal socket factory, rendezvous, provider address validation,
 * peer status display) does not re-derive it by hand.
 *
 * Only syntactic handling is done here: this module does not open connections, resolve names or
 * judge whether an address is reachable.
 */

import net from 'node:net';

/**
 * Split an optional zone suffix (`fe80::1%eth0`) off a host literal.
 * @param {string} host
 * @returns {{address: string, zone: string|null}}
 */
export function splitZone(host) {
  if (typeof host !== 'string') return { address: '', zone: null };
  const marker = host.indexOf('%');
  if (marker === -1) return { address: host, zone: null };
  return { address: host.slice(0, marker), zone: host.slice(marker + 1) || null };
}

/**
 * Whether `host` is an IPv6 literal (zone suffix tolerated). Hostnames and IPv4 return false.
 * @param {string} host
 * @returns {boolean}
 */
export function isIPv6Literal(host) {
  const { address } = splitZone(host);
  return net.isIP(address) === 6;
}

/**
 * Wrap an IPv6 literal in brackets for use in an authority; leave IPv4 and hostnames untouched.
 * @param {string} host
 * @returns {string}
 */
export function formatHost(host) {
  if (isIPv6Literal(host)) return `[${host}]`;
  return host;
}

/**
 * Build a host:port authority. IPv6 literals are bracketed; IPv4 is never bracketed.
 * @param {string} host
 * @param {number|string|null} [port]
 * @returns {string}
 */
export function formatAuthority(host, port) {
  const formatted = formatHost(host);
  if (port === null || port === undefined || port === '') return formatted;
  return `${formatted}:${port}`;
}

/**
 * Build a scheme origin (`ws://[::1]:8787`).
 * @param {string} scheme `ws`, `wss`, `http` or `https`
 * @param {string} host
 * @param {number|string|null} [port]
 * @returns {string}
 */
export function formatOrigin(scheme, host, port) {
  return `${scheme}://${formatAuthority(host, port)}`;
}

function parsePort(raw) {
  if (raw === '') return null;
  if (!/^\d+$/.test(raw)) return null;
  const port = Number.parseInt(raw, 10);
  if (port < 0 || port > 65535) return null;
  return port;
}

function buildResult(rawHost, port, bracketed) {
  const { address, zone } = splitZone(rawHost);
  return {
    host: rawHost,
    address,
    zone,
    port,
    family: net.isIP(address),
    bracketed,
  };
}

/**
 * Parse an authority into host, optional zone, port and family.
 *
 * Accepted forms:
 *  - `[2408:db8::1]:8787` and `[2408:db8::1]`
 *  - `[fe80::1%eth0]:8787` (zone preserved)
 *  - a bare IPv6 literal (`2408:db8::1`) without a port
 *  - `192.0.2.10:8787` and `host.example:8787`
 *
 * The returned `host` keeps any zone suffix verbatim; `address` is the bare literal and `zone`
 * the suffix.
 *
 * @param {string} input
 * @returns {{host: string, address: string, zone: string|null, port: number|null, family: number, bracketed: boolean}}
 */
export function parseAuthority(input) {
  if (typeof input !== 'string') {
    return { host: '', address: '', zone: null, port: null, family: 0, bracketed: false };
  }
  const raw = input.trim();

  if (raw.startsWith('[')) {
    const close = raw.indexOf(']');
    if (close === -1) return { host: '', address: '', zone: null, port: null, family: 0, bracketed: false };
    const inner = raw.slice(1, close);
    const rest = raw.slice(close + 1);
    let port = null;
    if (rest !== '') {
      if (!rest.startsWith(':')) return { host: '', address: '', zone: null, port: null, family: 0, bracketed: false };
      port = parsePort(rest.slice(1));
    }
    return buildResult(inner, port, true);
  }

  // A bare IPv6 literal has multiple colons; treat the whole string as the host when it validates.
  if (isIPv6Literal(raw)) return buildResult(raw, null, false);

  const colon = raw.lastIndexOf(':');
  if (colon === -1) return buildResult(raw, null, false);
  const host = raw.slice(0, colon);
  const port = parsePort(raw.slice(colon + 1));
  return buildResult(host, port, false);
}

/**
 * Read the host and port out of a full URL. Brackets are already handled by the URL parser; the
 * returned `host` is the bare literal without brackets.
 * @param {string} urlString
 * @returns {{host: string, zone: string|null, port: number|null, family: number}|null}
 */
export function authorityFromUrl(urlString) {
  let url;
  try {
    url = new URL(urlString);
  } catch {
    return null;
  }
  const rawHostname = url.hostname.replace(/^\[|\]$/g, '');
  const { address, zone } = splitZone(rawHostname);
  return {
    host: address,
    address,
    zone,
    port: url.port === '' ? null : Number.parseInt(url.port, 10),
    family: net.isIP(address),
  };
}
