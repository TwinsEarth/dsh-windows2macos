/**
 * Local IPv6 capability detection and pairing advice.
 *
 * ## Scope and honesty boundary
 *
 * This module only reads the interface list it is given (`os.networkInterfaces()` shaped data,
 * injected for tests). It never opens an outbound connection, does not DNS-resolve a host, and
 * does not probe any public endpoint: reachability of an advertised global address cannot be
 * proven from the local address list alone.
 *
 * A present global unicast address is **not** the same as inbound reachability. A home-router
 * IPv6 firewall or provider-side filtering can still drop inbound packets, so every advice branch
 * that reports a global address keeps that limitation explicit. The wording deliberately avoids
 * "100%", "guaranteed direct" and similar absolute claims.
 *
 * Classification is prefix-based over the 16-byte address:
 *
 *  - `global`        2000::/3, excluding the special-purpose ranges below
 *  - `ula`          fc00::/7 (Unique Local Address)
 *  - `link_local`    fe80::/10, zone id (`%eth0`) preserved on the raw entry
 *  - `loopback`     ::1
 *  - `ipv4_mapped`  ::ffff:0:0/96 (an IPv4 address carried in IPv6 form; never counted as global)
 *  - `tunneled`     2002::/16 (6to4) and 2001::/32 (Teredo); reported separately, not as a
 *                    clean global
 *  - `documentation` 2001:db8::/32 (RFC 3849)
 *  - `benchmark`    2001:2::/48 (RFC 5180)
 *  - `unknown`       syntactically valid but outside the recognised ranges, or invalid
 */

import net from 'node:net';

/** Address category names. */
export const IPV6_KIND = Object.freeze({
  GLOBAL: 'global',
  ULA: 'ula',
  LINK_LOCAL: 'link_local',
  LOOPBACK: 'loopback',
  IPV4_MAPPED: 'ipv4_mapped',
  TUNNELED: 'tunneled',
  DOCUMENTATION: 'documentation',
  BENCHMARK: 'benchmark',
  UNKNOWN: 'unknown',
});

/** Stable verdicts, driven by the highest usable category present. */
export const IPV6_VERDICT = Object.freeze({
  CLEAN_GLOBAL: 'IPV6_CLEAN_GLOBAL',
  ONLY_TUNNELED: 'IPV6_ONLY_TUNNELED',
  ONLY_ULA: 'IPV6_ONLY_ULA',
  ONLY_LINK_LOCAL: 'IPV6_ONLY_LINK_LOCAL',
  ONLY_LOOPBACK: 'IPV6_ONLY_LOOPBACK',
  NO_IPV6: 'IPV6_NO_IPV6',
});

/** Split a zone suffix (`fe80::1%eth0`) off a literal address. */
function splitZone(address) {
  if (typeof address !== 'string') return { core: '', zone: null };
  const marker = address.indexOf('%');
  if (marker === -1) return { core: address, zone: null };
  return { core: address.slice(0, marker), zone: address.slice(marker + 1) || null };
}

/**
 * Expand a syntactically valid IPv6 literal into 16 bytes. Returns null when the literal is not a
 * valid IPv6 address after the zone is removed.
 * @param {string} address
 * @returns {Uint8Array|null}
 */
function parseIPv6Bytes(address) {
  const { core } = splitZone(address);
  if (net.isIP(core) !== 6) return null;

  let segments = core.split(':');
  const last = segments[segments.length - 1];
  // An embedded IPv4 address (e.g. ::ffff:192.168.1.1) replaces two hextets.
  if (last.includes('.')) {
    segments.pop();
    const octets = last.split('.').map((part) => Number.parseInt(part, 10));
    if (octets.length !== 4 || octets.some((oct) => Number.isNaN(oct) || oct < 0 || oct > 255)) {
      return null;
    }
    segments.push(
      ((octets[0] << 8) | octets[1]).toString(16),
      ((octets[2] << 8) | octets[3]).toString(16),
    );
  }

  const doubleColon = segments.indexOf('');
  if (doubleColon !== -1) {
    const left = segments.slice(0, doubleColon);
    const right = segments.slice(doubleColon + 1).filter((part) => part !== '');
    const missing = 8 - left.length - right.length;
    if (missing < 0) return null;
    segments = [...left, ...new Array(missing).fill('0'), ...right];
  }
  if (segments.length !== 8) return null;

  const bytes = new Uint8Array(16);
  for (let i = 0; i < 8; i += 1) {
    const hextet = Number.parseInt(segments[i], 16);
    if (Number.isNaN(hextet)) return null;
    bytes[i * 2] = hextet >> 8;
    bytes[i * 2 + 1] = hextet & 0xff;
  }
  return bytes;
}

function bytesEqual(bytes, expected) {
  return expected.every((value, index) => bytes[index] === value);
}

/**
 * Classify one IPv6 literal.
 * @param {string} address raw address, may carry a `%zone` suffix
 * @returns {{kind: string, address: string, zone: string|null, valid: boolean}}
 */
export function classifyAddress(address) {
  const { core, zone } = splitZone(address);
  const bytes = parseIPv6Bytes(address);
  if (bytes === null) {
    return { kind: IPV6_KIND.UNKNOWN, address: core, zone, valid: false };
  }

  // Loopback ::1
  if (bytesEqual(bytes, [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1])) {
    return { kind: IPV6_KIND.LOOPBACK, address: core, zone, valid: true };
  }
  // IPv4-mapped ::ffff:0:0/96
  if (bytes[10] === 0xff && bytes[11] === 0xff && bytes.slice(0, 10).every((b) => b === 0)) {
    return { kind: IPV6_KIND.IPV4_MAPPED, address: core, zone, valid: true };
  }
  // fe80::/10
  if (bytes[0] === 0xfe && (bytes[1] & 0xc0) === 0x80) {
    return { kind: IPV6_KIND.LINK_LOCAL, address: core, zone, valid: true };
  }
  // fc00::/7
  if ((bytes[0] & 0xfe) === 0xfc) {
    return { kind: IPV6_KIND.ULA, address: core, zone, valid: true };
  }
  // 6to4 2002::/16
  if (bytes[0] === 0x20 && bytes[1] === 0x02) {
    return { kind: IPV6_KIND.TUNNELED, address: core, zone, valid: true };
  }
  // 2001:db8::/32 documentation
  if (bytes[0] === 0x20 && bytes[1] === 0x01 && bytes[2] === 0x0d && bytes[3] === 0xb8) {
    return { kind: IPV6_KIND.DOCUMENTATION, address: core, zone, valid: true };
  }
  // 2001:2::/48 benchmarking
  if (bytes[0] === 0x20 && bytes[1] === 0x01 && bytes[2] === 0x00 && bytes[3] === 0x02) {
    return { kind: IPV6_KIND.BENCHMARK, address: core, zone, valid: true };
  }
  // Teredo 2001::/32
  if (bytes[0] === 0x20 && bytes[1] === 0x01) {
    return { kind: IPV6_KIND.TUNNELED, address: core, zone, valid: true };
  }
  // 2000::/3 global unicast
  if ((bytes[0] & 0xe0) === 0x20) {
    return { kind: IPV6_KIND.GLOBAL, address: core, zone, valid: true };
  }
  return { kind: IPV6_KIND.UNKNOWN, address: core, zone, valid: true };
}

/**
 * Flatten an `os.networkInterfaces()`-shaped object into a list of entries. The family label is
 * accepted as either the modern `'IPv6'` or the numeric `6`, matching Node's own historical range.
 * @param {Record<string, Array<{address: string, family: string|number, internal?: boolean}>>} entries
 */
function flatten(entries) {
  if (entries === null || typeof entries !== 'object') return [];
  const out = [];
  for (const group of Object.values(entries)) {
    for (const entry of group ?? []) out.push(entry);
  }
  return out;
}

/**
 * Analyse the local interface list. Pure over the injected entries; no network read happens here.
 * @param {Record<string, Array<{address: string, family: string|number, internal?: boolean}>>} entries
 * @returns {{
 *   verdict: string,
 *   kinds: string[],
 *   addresses: Array<{kind: string, address: string, zone: string|null, internal: boolean}>,
 *   clean_global: number,
 *   has_global: boolean
 * }}
 */
export function analyzeNetworkInterfaces(entries) {
  const addresses = [];
  const kinds = new Set();

  for (const entry of flatten(entries)) {
    const family = entry?.family;
    if (family !== 'IPv6' && family !== 6) continue;
    const classified = classifyAddress(entry.address);
    if (!classified.valid) continue;
    kinds.add(classified.kind);
    addresses.push({
      kind: classified.kind,
      address: classified.address,
      zone: classified.zone,
      internal: entry.internal === true,
    });
  }

  const cleanGlobal = addresses.filter((item) => item.kind === IPV6_KIND.GLOBAL);
  const hasGlobal = cleanGlobal.length > 0;

  let verdict = IPV6_VERDICT.NO_IPV6;
  if (hasGlobal) {
    verdict = IPV6_VERDICT.CLEAN_GLOBAL;
  } else if (kinds.has(IPV6_KIND.TUNNELED)) {
    verdict = IPV6_VERDICT.ONLY_TUNNELED;
  } else if (kinds.has(IPV6_KIND.ULA)) {
    verdict = IPV6_VERDICT.ONLY_ULA;
  } else if (kinds.has(IPV6_KIND.LINK_LOCAL)) {
    verdict = IPV6_VERDICT.ONLY_LINK_LOCAL;
  } else if (kinds.has(IPV6_KIND.LOOPBACK)) {
    verdict = IPV6_VERDICT.ONLY_LOOPBACK;
  }

  return {
    verdict,
    kinds: [...kinds],
    addresses,
    clean_global: cleanGlobal.length,
    has_global: hasGlobal,
  };
}

/**
 * Build the zh-CN advice for a summary. Verdict and wording are separated so a later diagnostics
 * surface can render its own copy while reusing the classification.
 * @param {ReturnType<typeof analyzeNetworkInterfaces>} summary
 * @returns {{code: string, title: string, cause: string, next_steps: string[]}}
 */
export function buildAdvice(summary) {
  switch (summary?.verdict) {
    case IPV6_VERDICT.CLEAN_GLOBAL:
      return {
        code: IPV6_VERDICT.CLEAN_GLOBAL,
        title: '检测到全球单播 IPv6 地址',
        cause:
          '本机存在 2000::/3 范围内的全球 v6 地址（已排除文档段、基准段、IPv4 映射与隧道前缀）。',
        next_steps: [
          '地址存在不等于入站可达：路由器防火墙或运营商侧过滤仍可能丢弃入站连接，需在实际配对时验证。',
          '跨设备直连前确认对端也持有可用的全球 v6 地址，且本机未把该地址强制走代理。',
        ],
      };
    case IPV6_VERDICT.ONLY_TUNNELED:
      return {
        code: IPV6_VERDICT.ONLY_TUNNELED,
        title: '仅检测到隧道前缀 IPv6 地址',
        cause: '6to4（2002::/16）或 Teredo（2001::/32）地址依赖中间封装，不应视为干净的原生直连地址。',
        next_steps: [
          '确认网络是否下发了原生全球 v6 前缀；隧道路径的可达性需要在实际配对时单独验证。',
        ],
      };
    case IPV6_VERDICT.ONLY_ULA:
      return {
        code: IPV6_VERDICT.ONLY_ULA,
        title: '仅检测到 ULA 私有 IPv6 地址',
        cause: 'fc00::/7 的 ULA 不可在公网全球路由，跨公网设备无法依靠它直连。',
        next_steps: [
          '检查路由器或上游是否为本机下发了全球 v6 前缀；未下发时需在网络侧确认 IPv6 开通情况。',
          '当前 ULA 仅可在同一网段内使用。',
        ],
      };
    case IPV6_VERDICT.ONLY_LINK_LOCAL:
      return {
        code: IPV6_VERDICT.ONLY_LINK_LOCAL,
        title: '仅检测到链路本地 IPv6 地址',
        cause: 'fe80::/10 的链路本地地址只在同一二层链路上有效，不能跨路由通信。',
        next_steps: ['确认网络是否下发全球 v6 前缀；未下发时跨机连接沿用既有 IPv4 打洞路径。'],
      };
    case IPV6_VERDICT.ONLY_LOOPBACK:
      return {
        code: IPV6_VERDICT.ONLY_LOOPBACK,
        title: '仅检测到回环地址 ::1',
        cause: '::1 只指向本机，不能用于跨设备连接。',
        next_steps: ['检查网卡与路由器是否启用了真实的 v6 连接。'],
      };
    default:
      return {
        code: IPV6_VERDICT.NO_IPV6,
        title: '未检测到可用 IPv6 地址',
        cause: '本机网卡未上报任何 v6 地址，或上报的全部属于被排除的特殊用途段。',
        next_steps: ['确认网卡与路由器已启用 IPv6；未开通 v6 时跨机连接沿用既有 IPv4 打洞路径。'],
      };
  }
}
