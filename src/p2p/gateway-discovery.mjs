/**
 * Gateway automatic port-mapping probe (P1, discovery-only).
 *
 * What this module decides, and what it does not:
 *
 *   * It **probes** what the local gateway will expose to the outside world. It is
 *     consulted by the direct-path doctor for evidence only; it never takes part
 *     in a straight-through connection verdict.
 *   * A SOAP `AddPortMapping` that returns 200 is **not** a working mapping. The
 *     honest split the report keeps:
 *       - `mapped_verified`     — SOAP succeeded and an outside observer (STUN) saw
 *                                 the applied external port;
 *       - `mapped_unverified`  — SOAP succeeded but STUN did not confirm the port;
 *       - `refused`            — the gateway answered with an UPnP errorCode;
 *       - `error`              — transport / SOAP failure of another kind;
 *       - `skipped`            — we never tried (no IGD, no capability, `--no-map`).
 *   * NAT-PMP and PCP evidence means "the protocol answered". It never means
 *     "the port is usable"; reachability would need an outside host to call in.
 *
 * Safety: any mapping this probe creates is deleted in a `finally` block. If the
 * delete fails the result carries `mapping_left_behind: true` instead of hiding it.
 * No firewall rule is added, no router setting persists beyond the short lease.
 *
 * Dependencies: Node builtins only. STUN reflexive-address reuse comes from
 * `src/agent/stun.mjs`; no new npm package is introduced.
 */

import dgram from 'node:dgram';
import os from 'node:os';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

import { bindUdpSocket, stunQuery, DEFAULT_STUN_SERVERS } from '../agent/stun.mjs';

// ---------------------------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------------------------

const SSDP_MULTICAST = '239.255.255.250';
const SSDP_PORT = 1900;

/** ST targets probed in the M-SEARCH burst: the gateway device type and its two
 *  connection service types, per the UPnP WANIP/WANPPP profile. */
const SSDP_ST_TARGETS = [
  'urn:schemas-upnp-org:device:InternetGatewayDevice:1',
  'urn:schemas-upnp-org:service:WANIPConnection:1',
  'urn:schemas-upnp-org:service:WANPPPConnection:1',
];

const NAT_PMP_PORT = 5351;
const PCP_PORT = 5351;

const PROTOCOL_UDP = 'UDP';
const DEFAULT_LEASE_SECONDS = 120;
const MAPPING_DESCRIPTION = 'w2m-gateway-probe';

/** Minimum probe budgets. Per-protocol timeouts stay well under the CLI wall clock. */
const DEFAULT_TIMEOUT_MS = 3000;
const PROTOCOL_TIMEOUT_MS = 1500;

const WAN_SERVICE_RE = /WAN(IP|PPP)Connection/i;

// ---------------------------------------------------------------------------------------------
// Small XML text extraction (no XML parser dependency, no third-party package)
// ---------------------------------------------------------------------------------------------

/** First inner text of `<tag>...</tag>` (case-insensitive), trimmed. `null` when absent. */
function extractTag(xml, tag) {
  const match = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'i').exec(xml ?? '');
  if (!match) return null;
  const text = match[1].replace(/<!--[\\s\\S]*?-->/gu, '').trim();
  return text === '' ? null : text;
}

/** Split a description into its `<service>...</service>` blocks and read each one. */
function extractServices(descriptionXml) {
  const blocks = descriptionXml.match(/<service\b[\s\S]*?<\/service>/gi) ?? [];
  return blocks.map((block) => ({
    serviceType: extractTag(block, 'serviceType'),
    controlUrl: extractTag(block, 'controlURL'),
    scpdUrl: extractTag(block, 'SCPDURL'),
  }));
}

/** Action names listed in an SCPD document: `<action><name>X</name></action>`. */
export function extractScpdActions(scpdXml) {
  const blocks = scpdXml.match(/<action\b[\s\S]*?<\/action>/gi) ?? [];
  return blocks
    .map((block) => extractTag(block, 'name'))
    .filter((name) => typeof name === 'string' && name !== '');
}

/** Parse the `<errorCode>` out of an UPnP error / SOAP fault body. */
export function parseUpnpErrorCode(body) {
  const match = /<errorCode>\s*(\d+)\s*<\/errorCode>/i.exec(body ?? '');
  return match ? Number(match[1]) : null;
}

// ---------------------------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------------------------

async function httpGetText(url, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      signal: controller.signal,
      headers: { 'User-Agent': 'w2m-gateway-discovery/1.0' },
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return await response.text();
  } finally {
    clearTimeout(timer);
  }
}

/**
 * One SOAP call to a UPnP control endpoint.
 *
 * @param {object} args
 * @param {string} args.controlUrl Absolute control URL.
 * @param {string} args.serviceType Full UPnP service type (namespace for the action).
 * @param {string} args.action Action name, e.g. `AddPortMapping`.
 * @param {Record<string,string>} args.soapArgs Action arguments, name → text value.
 * @param {number} args.timeoutMs
 * @returns {Promise<{ok:boolean, errorCode:number|null, status:number, body:string}>}
 */
async function soapCall({ controlUrl, serviceType, action, soapArgs, timeoutMs }) {
  const argXml = Object.entries(soapArgs)
    .map(([name, value]) => `      <${name}>${escapeXml(String(value))}</${name}>`)
    .join('\n');
  const body = `<?xml version="1.0"?>
<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">
  <s:Body>
    <u:${action} xmlns:u="${serviceType}">
${argXml}
    </u:${action}>
  </s:Body>
</s:Envelope>`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let status = 0;
  try {
    const response = await fetch(controlUrl, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        'Content-Type': 'text/xml; charset="utf-8"',
        'SOAPACTION': `"${serviceType}#${action}"`,
        'User-Agent': 'w2m-gateway-discovery/1.0',
      },
      body,
    });
    status = response.status;
    const responseBody = await response.text();
    const errorCode = parseUpnpErrorCode(responseBody);
    const ok = response.ok && errorCode === null && !/<UPnPError/i.test(responseBody);
    return { ok, errorCode, status, body: responseBody };
  } finally {
    clearTimeout(timer);
  }
}

function escapeXml(text) {
  return text
    .replace(/&/gu, '&amp;')
    .replace(/</gu, '&lt;')
    .replace(/>/gu, '&gt;')
    .replace(/"/gu, '&quot;');
}

// ---------------------------------------------------------------------------------------------
// SSDP discovery
// ---------------------------------------------------------------------------------------------

/** Pull the LOCATION header out of one raw SSDP response datagram (headers are case-insensitive). */
export function parseSsdpLocation(datagramText) {
  for (const line of datagramText.split(/\r?\n/u)) {
    const idx = line.indexOf(':');
    if (idx === -1) continue;
    if (line.slice(0, idx).trim().toLowerCase() === 'location') {
      return line.slice(idx + 1).trim();
    }
  }
  return null;
}

/**
 * Send the M-SEARCH burst and collect every LOCATION answered before the deadline.
 *
 * @param {object} options
 * @param {number} options.timeoutMs
 * @param {typeof dgram.Socket} [options.socket] Test-injected socket (loopback fakes).
 * @returns {Promise<string[]>} Deduplicated LOCATION URLs.
 */
export async function ssdpDiscover({ timeoutMs, socket: injectedSocket } = {}) {
  const locations = new Map();
  const socket = injectedSocket ?? dgram.createSocket('udp4');
  const owned = injectedSocket === undefined;

  const answered = new Promise((resolve) => {
    const timer = setTimeout(() => resolve(), timeoutMs);
    socket.on('message', (datagram) => {
      const location = parseSsdpLocation(datagram.toString('utf8'));
      if (location && !locations.has(location)) locations.set(location, true);
    });
    socket.on('error', () => resolve());
    // Resolve the timer first; the message handler above keeps collecting until then.
    timer.unref?.();
  });

  try {
    if (owned) {
      await new Promise((resolve) => {
        socket.bind(0, '0.0.0.0', resolve);
      });
    }
    for (const target of SSDP_ST_TARGETS) {
      const request = [
        'M-SEARCH * HTTP/1.1',
        `HOST: ${SSDP_MULTICAST}:${SSDP_PORT}`,
        'MAN: "ssdp:discover"',
        `MX: ${Math.max(1, Math.round(timeoutMs / 1000))}`,
        `ST: ${target}`,
        '',
        '',
      ].join('\r\n');
      await new Promise((resolve) => {
        socket.send(request, SSDP_PORT, SSDP_MULTICAST, () => resolve());
      });
    }
    await answered;
  } catch {
    // Network unavailable / send denied: no IGD found, not a crash.
  } finally {
    if (owned) {
      try { socket.close(); } catch { /* already closed */ }
    }
  }
  return [...locations.keys()];
}

// ---------------------------------------------------------------------------------------------
// Default gateway detection (three platforms; this machine runs Windows)
// ---------------------------------------------------------------------------------------------

function parseIPv4(text) {
  return /^\d{1,3}(?:\.\d{1,3}){3}$/.test(text) ? text : null;
}

function detectGatewayWindows() {
  const probe = spawnSync('route', ['print', '-4'], { encoding: 'utf8', timeout: 4000 });
  const lines = `${probe.stdout ?? ''}\n${probe.stderr ?? ''}`.split(/\r?\n/u);
  for (const line of lines) {
    const cols = line.trim().split(/\s+/u);
    const dest = cols[0];
    const netmask = cols[1];
    const gateway = cols[2];
    if (dest === '0.0.0.0' && netmask === '0.0.0.0' && gateway) {
      const ip = parseIPv4(gateway);
      if (ip) return ip;
    }
  }
  return null;
}

function detectGatewayLinux() {
  let routeText = '';
  try {
    routeText = readFileSync('/proc/net/route', 'utf8');
  } catch {
    return null;
  }
  for (const line of routeText.split(/\r?\n/u).slice(1)) {
    const cols = line.trim().split(/\s+/u);
    if (cols[1] === '00000000' && cols[2]) {
      // /proc/net/route stores the gateway as a little-endian 32-bit hex word.
      const gw = parseInt(cols[2], 16);
      const octets = [0, 8, 16, 24].map((shift) => (gw >>> shift) & 0xff);
      if (Number.isInteger(gw)) return octets.join('.');
    }
  }
  return null;
}

function detectGatewayDarwin() {
  const probe = spawnSync('route', ['-n', 'get', 'default'], { encoding: 'utf8', timeout: 4000 });
  const match = /^\s*gateway:\s*(\S+)/m.exec(`${probe.stdout ?? ''}`);
  return match ? parseIPv4(match[1]) : null;
}

/**
 * Resolve the local default gateway IPv4 address.
 *
 * Windows: `route print -4`; Linux: `/proc/net/route`; macOS: `route -n get default`.
 * Any failure degrades to `null` — the PMP/PCP probes then simply report "no response".
 *
 * @returns {Promise<string|null>}
 */
export async function detectDefaultGateway() {
  try {
    if (process.platform === 'win32') return detectGatewayWindows();
    if (process.platform === 'linux') return detectGatewayLinux();
    if (process.platform === 'darwin') return detectGatewayDarwin();
    return null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------------------------
// NAT-PMP (RFC 6886) and PCP (RFC 6887) probes
// ---------------------------------------------------------------------------------------------

function socketQuery(socket, targetHost, targetPort, request, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (response) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.removeListener('message', onMessage);
      socket.removeListener('error', onError);
      resolve(response);
    };
    const onMessage = (datagram) => finish(datagram);
    const onError = () => finish(null);
    const timer = setTimeout(() => finish(null), timeoutMs);
    socket.on('message', onMessage);
    socket.on('error', onError);
    socket.send(request, targetPort, targetHost, (error) => {
      if (error) finish(null);
    });
  });
}

/**
 * NAT-PMP external-address request (op 0). A reply means the gateway speaks
 * NAT-PMP; it does not mean any port we mapped would be reachable.
 *
 * @param {string|null} gateway
 * @param {{timeoutMs?:number}} [options]
 * @returns {Promise<{responded:boolean, external_ip:string|null, result_code:number|null}>}
 */
export async function probeNatPmp(gateway, options = {}) {
  const timeoutMs = options.timeoutMs ?? PROTOCOL_TIMEOUT_MS;
  const port = options.port ?? NAT_PMP_PORT;
  const empty = { responded: false, external_ip: null, result_code: null };
  if (!gateway) return empty;

  const socket = dgram.createSocket('udp4');
  try {
    // Version 0, op 0 (address request), reserved 0, epoch 0 (4 zero bytes).
    const request = Buffer.alloc(8);
    request.writeUInt8(0, 0);
    request.writeUInt8(0, 1);
    const reply = await socketQuery(socket, gateway, port, request, timeoutMs);
    if (!reply || reply.length < 12 || reply[0] !== 0 || reply[1] !== 128) return empty;
    const resultCode = reply.readUInt16BE(2);
    const ip = `${reply[8]}.${reply[9]}.${reply[10]}.${reply[11]}`;
    return { responded: true, external_ip: ip, result_code: resultCode };
  } catch {
    return empty;
  } finally {
    try { socket.close(); } catch { /* already closed */ }
  }
}

/**
 * PCP MAP request (version 2, opcode 1, UDP). A reply means the gateway speaks PCP;
 * external usability is not inferred from the reply.
 *
 * @param {string|null} gateway
 * @param {{timeoutMs?:number, internalPort?:number}} [options]
 * @returns {Promise<{responded:boolean, external_ip:string|null, result_code:number|null}>}
 */
export async function probePcp(gateway, options = {}) {
  const timeoutMs = options.timeoutMs ?? PROTOCOL_TIMEOUT_MS;
  const port = options.port ?? PCP_PORT;
  const empty = { responded: false, external_ip: null, result_code: null };
  if (!gateway) return empty;

  const socket = dgram.createSocket('udp4');
  try {
    // Common header: version, opcode, reserved, lifetime, client IP (16, IPv4-mapped).
    const request = Buffer.alloc(56);
    request.writeUInt8(2, 0); // version 2
    request.writeUInt8(1, 1); // MAP opcode
    request.writeUInt32BE(0, 3); // lifetime
    // Bytes 7..22 client IP: zero family prefix, IPv4 in the last 4 octets.
    const lan = localLanAddress();
    const octets = lan.split('.').map(Number);
    for (let i = 0; i < 4; i += 1) request.writeUInt8(octets[i], 20 + i);
    // MAP payload: protocol, reserved(3), internal port, external port, requested IP(16).
    request.writeUInt8(17, 24); // UDP
    request.writeUInt16BE(options.internalPort ?? 0, 28);
    request.writeUInt16BE(0, 30); // requested external port: gateway picks
    const reply = await socketQuery(socket, gateway, port, request, timeoutMs);
    if (!reply || reply.length < 8 || reply[0] !== 2 || reply[1] !== 129) return empty;
    const resultCode = reply.readUInt16BE(2);
    let externalIp = null;
    // Assigned IP sits in the last 16 bytes; read the embedded IPv4 if v4-mapped.
    if (reply.length >= 48) {
      const ipStart = reply.length - 4;
      externalIp = `${reply[ipStart]}.${reply[ipStart + 1]}.${reply[ipStart + 2]}.${reply[ipStart + 3]}`;
    }
    return { responded: true, external_ip: externalIp, result_code: resultCode };
  } catch {
    return empty;
  } finally {
    try { socket.close(); } catch { /* already closed */ }
  }
}

// ---------------------------------------------------------------------------------------------
// Local address
// ---------------------------------------------------------------------------------------------

/** First non-internal IPv4 address on this host, used as NewInternalClient. */
export function localLanAddress() {
  const interfaces = os.networkInterfaces();
  for (const addrs of Object.values(interfaces)) {
    for (const addr of addrs ?? []) {
      if (addr.family === 'IPv4' && !addr.internal) return addr.address;
    }
  }
  return '127.0.0.1';
}

// ---------------------------------------------------------------------------------------------
// Device description + capability
// ---------------------------------------------------------------------------------------------

/**
 * Resolve the first reachable IGD: LOCATION → description → WAN service → SCPD actions.
 *
 * @param {string[]} locations
 * @param {number} timeoutMs
 * @returns {Promise<{location:string, deviceType:string|null, service:object|null,
 *   actions:string[], failureCode:string|null}>}
 */
async function inspectIgd(locations, timeoutMs) {
  for (const location of locations) {
    let description;
    try {
      description = await httpGetText(location, timeoutMs);
    } catch {
      continue; // try the next advertised device
    }
    const deviceType = extractTag(description, 'deviceType');
    const services = extractServices(description)
      .filter((service) => typeof service.serviceType === 'string'
        && WAN_SERVICE_RE.test(service.serviceType));
    if (services.length === 0) {
      return { location, deviceType, service: null, actions: [], failureCode: 'NO_WAN_SERVICE' };
    }
    const service = services[0];
    let actions = [];
    if (service.scpdUrl) {
      try {
        const scpdUrl = new URL(service.scpdUrl, location).href;
        const scpd = await httpGetText(scpdUrl, timeoutMs);
        actions = extractScpdActions(scpd);
      } catch {
        return { location, deviceType, service, actions: [], failureCode: 'SCPD_UNREACHABLE' };
      }
    }
    const controlUrl = service.controlUrl ? new URL(service.controlUrl, location).href : null;
    return {
      location,
      deviceType,
      service: { ...service, controlUrl },
      actions,
      failureCode: actions.includes('AddPortMapping') ? null : 'NO_ADD_ACTION',
    };
  }
  return { location: null, deviceType: null, service: null, actions: [], failureCode: 'DESCRIPTION_UNREACHABLE' };
}

// ---------------------------------------------------------------------------------------------
// Main probe
// ---------------------------------------------------------------------------------------------

/**
 * Run the full gateway probe and return one flat evidence record.
 *
 * @param {object} [options]
 * @param {number} [options.timeoutMs=3000] Whole-discovery budget.
 * @param {boolean} [options.noMap=false] Discover capabilities only; never AddPortMapping.
 * @param {boolean} [options.verbose=false] Emit diagnostics (CLI routes these to stderr).
 * @param {string[]} [options.locations] Test injection: skip SSDP, use these LOCATION URLs.
 * @param {string} [options.gateway] Test injection: default gateway address.
 * @param {string[]} [options.stunServers] STUN overrides for external verification.
 * @param {number} [options.stunTimeoutMs] Per-STUN-server timeout.
 * @param {number} [options.externalPort] Force the requested external port.
 * @param {(line:string)=>void} [options.log] Verbose diagnostics sink.
 * @returns {Promise<object>} The report record described in the module header.
 */
export async function discoverGateway(options = {}) {
  const timeoutMs = Number(options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const noMap = Boolean(options.noMap);
  const log = options.log ?? (() => {});

  const result = {
    igd_found: false,
    igd_location: null,
    igd_device_type: null,
    supports_add_port_mapping: false,
    mapping_attempted: false,
    mapping_result: 'skipped',
    mapping_refused_code: null,
    external_port_verified: false,
    observed_external_port: null,
    natpmp: { responded: false, external_ip: null, result_code: null },
    pcp: { responded: false, external_ip: null, result_code: null },
    elapsed_ms: 0,
    failure_code: null,
    mapping_left_behind: false,
  };

  const startedAt = process.hrtime.bigint();
  const finish = () => {
    result.elapsed_ms = Number(process.hrtime.bigint() - startedAt) / 1e6;
    result.elapsed_ms = Math.round(result.elapsed_ms * 100) / 100;
    return result;
  };

  try {
    // --- Default gateway: drives NAT-PMP / PCP. Failure there is not an IGD failure.
    const gateway = options.gateway ?? await detectDefaultGateway();
    log(`gateway=${gateway ?? 'null'}`);

    const protocolTimeoutMs = options.protocolTimeoutMs ?? PROTOCOL_TIMEOUT_MS;
    const [natpmp, pcp] = await Promise.all([
      probeNatPmp(gateway, { timeoutMs: protocolTimeoutMs, port: options.natpmpPort }),
      probePcp(gateway, { timeoutMs: protocolTimeoutMs, port: options.pcpPort }),
    ]);
    result.natpmp = natpmp;
    result.pcp = pcp;

    // --- IGD discovery: injected locations in tests, otherwise an SSDP M-SEARCH burst.
    let locations = options.locations;
    if (locations === undefined) {
      locations = await ssdpDiscover({ timeoutMs });
    }
    if (!Array.isArray(locations) || locations.length === 0) {
      result.failure_code = 'NO_IGD';
      return finish();
    }

    const inspected = await inspectIgd(locations, timeoutMs);
    if (!inspected.location) {
      result.failure_code = inspected.failureCode ?? 'DESCRIPTION_UNREACHABLE';
      return finish();
    }

    result.igd_found = true;
    result.igd_location = inspected.location;
    result.igd_device_type = inspected.deviceType;
    result.supports_add_port_mapping = inspected.actions.includes('AddPortMapping');

    if (!inspected.service?.controlUrl) {
      result.failure_code = inspected.failureCode ?? 'NO_WAN_SERVICE';
      return finish();
    }
    if (!result.supports_add_port_mapping) {
      result.failure_code = inspected.failureCode ?? 'NO_ADD_ACTION';
      return finish();
    }
    if (noMap) {
      result.failure_code = null;
      return finish();
    }

    // --- Real mapping, with guaranteed cleanup.
    const mapping = await attemptMapping({
      service: inspected.service,
      timeoutMs,
      externalPort: options.externalPort,
      stunServers: options.stunServers,
      stunTimeoutMs: options.stunTimeoutMs,
      log,
    });

    result.mapping_attempted = mapping.attempted;
    result.mapping_result = mapping.result;
    result.mapping_refused_code = mapping.refusedCode;
    result.external_port_verified = mapping.verified;
    result.observed_external_port = mapping.observedPort;
    result.mapping_left_behind = mapping.leftBehind;
    if (mapping.result === 'mapped_unverified' && mapping.stunUnreachable) {
      result.failure_code = 'STUN_UNREACHABLE';
    }
    return finish();
  } catch (error) {
    // Network unavailable / unexpected failure: report an honest empty record, not a crash.
    result.failure_code = `FATAL:${error?.code ?? error?.name ?? 'UNKNOWN'}`;
    log(`fatal: ${error?.message ?? String(error)}`);
    return finish();
  }
}

/**
 * Apply one temporary mapping, verify it against STUN, and delete it in `finally`.
 *
 * @param {object} args
 * @param {object} args.service Resolved WAN service (controlUrl, serviceType).
 * @param {number} args.timeoutMs
 * @param {number} [args.externalPort]
 * @param {string[]} [args.stunServers]
 * @param {number} [args.stunTimeoutMs]
 * @param {(line:string)=>void} args.log
 * @returns {Promise<object>} Mapping portion of the report.
 */
async function attemptMapping({ service, timeoutMs, externalPort, stunServers, stunTimeoutMs, log }) {
  const out = {
    attempted: false,
    result: 'skipped',
    refusedCode: null,
    verified: false,
    observedPort: null,
    leftBehind: false,
    stunUnreachable: false,
  };

  let stunSocket = null;
  let internalPort = 0;
  let appliedExternalPort = externalPort ?? 0;
  let mappingAdded = false;

  try {
    const { socket, local } = await bindUdpSocket({ port: 0 });
    stunSocket = socket;
    internalPort = local.port;
    if (!appliedExternalPort) appliedExternalPort = internalPort;

    const lanAddress = localLanAddress();
    const soapArgs = {
      NewRemoteHost: '',
      NewExternalPort: appliedExternalPort,
      NewProtocol: PROTOCOL_UDP,
      NewInternalPort: internalPort,
      NewInternalClient: lanAddress,
      NewEnabled: '1',
      NewPortMappingDescription: MAPPING_DESCRIPTION,
      NewLeaseDuration: DEFAULT_LEASE_SECONDS,
    };

    out.attempted = true;
    log(`AddPortMapping external=${appliedExternalPort} internal=${internalPort} client=${lanAddress}`);
    const add = await soapCall({
      controlUrl: service.controlUrl,
      serviceType: service.serviceType,
      action: 'AddPortMapping',
      soapArgs,
      timeoutMs,
    });

    if (!add.ok) {
      if (add.errorCode !== null) {
        out.result = 'refused';
        out.refusedCode = add.errorCode;
      } else {
        out.result = 'error';
      }
      log(`AddPortMapping failed: status=${add.status} code=${add.errorCode ?? 'none'}`);
      return out;
    }

    mappingAdded = true;
    log('AddPortMapping accepted by SOAP; verifying against STUN');

    // External verification: the same UDP socket, asked of public STUN servers.
    const servers = stunServers ?? DEFAULT_STUN_SERVERS;
    let observed = null;
    let stunAnswered = false;
    for (const server of servers) {
      const query = await stunQuery(stunSocket, server, { timeoutMs: stunTimeoutMs ?? PROTOCOL_TIMEOUT_MS });
      if (query.ok && query.reflexive) {
        observed = query.reflexive.port;
        stunAnswered = true;
        break;
      }
    }
    out.observedPort = observed;
    out.verified = stunAnswered && observed === appliedExternalPort;
    out.stunUnreachable = !stunAnswered;
    out.result = out.verified ? 'mapped_verified' : 'mapped_unverified';
    log(`STUN observed port=${observed ?? 'none'} applied=${appliedExternalPort} verified=${String(out.verified)}`);
    return out;
  } catch (error) {
    out.result = 'error';
    out.refusedCode = null;
    log(`mapping error: ${error?.message ?? String(error)}`);
    return out;
  } finally {
    // Guaranteed cleanup: delete whatever was added, whether verification passed or not.
    if (mappingAdded) {
      try {
        const del = await soapCall({
          controlUrl: service.controlUrl,
          serviceType: service.serviceType,
          action: 'DeletePortMapping',
          soapArgs: {
            NewRemoteHost: '',
            NewExternalPort: appliedExternalPort,
            NewProtocol: PROTOCOL_UDP,
            NewInternalPort: internalPort,
          },
          timeoutMs,
        });
        if (!del.ok) {
          out.leftBehind = true;
          log(`DeletePortMapping did not confirm: status=${del.status} code=${del.errorCode ?? 'none'}`);
        } else {
          log('DeletePortMapping confirmed');
        }
      } catch (error) {
        out.leftBehind = true;
        log(`DeletePortMapping threw: ${error?.message ?? String(error)}`);
      }
    }
    if (stunSocket) {
      try { stunSocket.close(); } catch { /* already closed */ }
    }
  }
}
