/**
 * `w2m p2p doctor --json`: one machine's WebRTC acceptance record.
 *
 * The output is deliberately flat enough to paste into a fleet matrix:
 *
 *   signal_ws_join, token_valid, provider_addon, device_key, peer_key, machine_id,
 *   turn_allocation, nat, pool_ready, peers, backup_found, config_source
 *
 * `nat` is the UDP mapping measurement: when the NAT is endpoint-dependent (symmetric NAT or
 * carrier-grade NAT), the source port a peer is told about is not the port that peer will see, so
 * direct UDP punching cannot work and the data path must use relay or TURN. Reporting that here
 * turns `mappingSupportsPunching` from an unused classification into an actionable diagnosis.
 *
 * `pool_ready` is a local readiness verdict, not a claim that a peer answered: it is true only when
 * config, identity, device key, signaling join and the provider addon all pass. The fleet matrix
 * separately records which pairs actually connected, because the operator's rule is "all machines
 * ready and at least one real pair", not "the object constructed".
 */

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createSocket } from 'node:dgram';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { DeviceKey } from '../agent/crypto.mjs';
import { loadIdentity } from '../agent/identity.mjs';
import { stunServersWithShared } from '../agent/p2p-node.mjs';
import { discoverReflexive, mappingSupportsPunching } from '../agent/stun.mjs';
import { buildSignalingUrl, redactSignalingUrl, SignalingClient, randomPeerId } from '../agent/webrtc/signaling.mjs';
import { classifyProviderCommand, runProviderSelfCheck } from '../agent/webrtc/provider-node.mjs';
import {
  findLatestBackupConfig,
  loadPoolConfig,
  resolveDshHome,
} from './config-source.mjs';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const TURN_PROBE = join(HERE, 'turn-allocate-probe.mjs');

function fingerprint(value) {
  if (typeof value !== 'string' || value === '') return null;
  return createHash('sha256').update(value).digest('hex').slice(0, 16);
}

function providerDirs(config, dshHome, env) {
  const out = [];
  const add = (value) => {
    if (typeof value !== 'string' || value === '') return;
    const resolved = value.startsWith('/') || /^[A-Za-z]:[\\/]/.test(value) ? value : join(process.cwd(), value);
    if (!out.includes(resolved)) out.push(resolved);
  };
  add(config.providerCwd);
  add(env.W2M_PROVIDER_DIR);
  add(join(homedir(), '.w2m', 'webrtc-provider'));
  add(join(dshHome, 'webrtc-provider'));
  add(join(dshHome, '..', 'w2m-webrtc-provider'));
  add(join(homedir(), 'w2m-webrtc-provider'));
  return out;
}

function findProviderDir(config, dshHome, env) {
  for (const dir of providerDirs(config, dshHome, env)) {
    if (existsSync(join(dir, 'node_modules', 'node-datachannel'))) return dir;
  }
  return providerDirs(config, dshHome, env)[0] ?? '';
}

function firstTurnUrl(server) {
  const urls = Array.isArray(server?.urls)
    ? server.urls
    : typeof server?.urls === 'string'
      ? [server.urls]
      : typeof server === 'string'
        ? [server]
        : [];
  const url = urls.find((value) => typeof value === 'string' && /^turns?:/i.test(value));
  if (url === undefined) return null;
  if (url.includes('@') || typeof server?.username !== 'string' || typeof server?.credential !== 'string') {
    return url;
  }
  return url.replace(
    /^(turns?):/i,
    `$1:${encodeURIComponent(server.username)}:${encodeURIComponent(server.credential)}@`,
  );
}

function probeTurn({ node, providerCwd, config, timeoutMs = 20_000 }) {
  const servers = Array.isArray(config.turnServers) ? config.turnServers : [];
  const urls = servers.map(firstTurnUrl).filter((value) => value !== null);
  if (urls.length === 0) {
    return Promise.resolve({ ok: null, checked: false, reason: 'no turnServers configured' });
  }
  if (node === '' || providerCwd === '') {
    return Promise.resolve({ ok: false, checked: true, reason: 'provider Node or provider cwd is unavailable' });
  }
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    const child = spawn(
      node,
      [TURN_PROBE, '--provider-cwd', providerCwd, '--wait-ms', '8000'],
      {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        shell: false,
        env: { ...process.env, W2M_TURN_PROBE_URLS: urls.join(',') },
      },
    );
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        /* already gone */
      }
      finish({ ok: false, checked: true, reason: `TURN probe timed out after ${timeoutMs} ms` });
    }, timeoutMs);
    timer.unref?.();
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr?.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', (error) => finish({ ok: false, checked: true, reason: error.message }));
    child.on('close', () => {
      const line = stdout.trim().split(/\r?\n/).filter(Boolean).pop();
      if (line === undefined) {
        finish({ ok: false, checked: true, reason: stderr.trim().slice(0, 400) || 'TURN probe produced no output' });
        return;
      }
      try {
        const parsed = JSON.parse(line);
        finish({ ...parsed, checked: true });
      } catch {
        finish({ ok: false, checked: true, reason: `TURN probe output was not JSON: ${line.slice(0, 200)}` });
      }
    });
  });
}

/**
 * Turn one `discoverReflexive` result into the doctor's stable, matrix-friendly NAT verdict.
 *
 * Exported so the decision table can be unit-tested without opening a UDP socket.
 *
 * @param {object|null} probe
 * @returns {object}
 */
export function summarizeNatProbe(probe) {
  const ok = probe?.ok === true;
  const mapping = typeof probe?.mapping === 'string' ? probe.mapping : 'unknown';
  const directPossible = ok ? mappingSupportsPunching(mapping) : null;
  const recommended = ok
    ? (mapping === 'endpoint-dependent' ? 'relay' : mapping === 'unknown' ? 'unknown' : 'direct')
    : 'unknown';
  let reason = null;
  if (!ok) reason = probe?.error ?? 'STUN probe failed';
  else if (mapping === 'endpoint-dependent') {
    reason = 'NAT_ENDPOINT_DEPENDENT: symmetric NAT/CGNAT maps one local port to different public ports per destination; UDP hole punching cannot work';
  } else if (mapping === 'unknown') {
    reason = 'NAT_MAPPING_UNKNOWN: fewer than two STUN servers answered; direct is untested and must keep relay fallback';
  }
  return {
    checked: true,
    ok,
    mapping,
    reflexive: probe?.reflexive ?? null,
    local: probe?.local ?? null,
    servers: (Array.isArray(probe?.servers) ? probe.servers : []).map((entry) => ({
      server: entry.server,
      ok: entry.ok === true,
      reflexive: entry.reflexive ?? null,
      rtt_ms: typeof entry.rttMs === 'number' ? entry.rttMs : null,
      error: entry.error ?? null,
    })),
    direct_p2p_possible: directPossible,
    webrtc_requires_turn: ok ? mapping === 'endpoint-dependent' : null,
    recommended_transport: recommended,
    reason,
    error: probe?.error ?? null,
  };
}

/**
 * Measure this machine's UDP NAT mapping against the configured STUN servers.
 *
 * Never throws: a failed probe is a diagnosis (`ok:false`), not a doctor crash.
 *
 * @param {{config?: object, timeoutMs?: number, servers?: string[]}} [options]
 * @returns {Promise<object>}
 */
export async function probeNat(options = {}) {
  const config = options.config ?? {};
  const servers = Array.isArray(options.servers)
    ? options.servers
    : stunServersWithShared(Array.isArray(config.stunServers) ? config.stunServers : []);
  const timeoutMs = Number.isFinite(options.timeoutMs) ? Math.max(200, options.timeoutMs) : 2_000;
  const socket = createSocket('udp4');
  try {
    await new Promise((resolve, reject) => {
      socket.once('error', reject);
      socket.bind(0, '0.0.0.0', () => resolve());
    });
    const probe = await discoverReflexive({ socket, servers, timeoutMs });
    return summarizeNatProbe(probe);
  } catch (error) {
    return summarizeNatProbe({
      ok: false,
      mapping: 'unknown',
      error: error instanceof Error ? error.message : String(error),
      servers: [],
    });
  } finally {
    try {
      socket.close();
    } catch {
      /* already closed */
    }
  }
}

async function probeSignal(config, { timeoutMs = 10_000 } = {}) {
  if (typeof config.signalUrl !== 'string' || config.signalUrl === '') {
    return { ok: false, detail: 'signalUrl is missing' };
  }
  if (typeof globalThis.WebSocket !== 'function') {
    return { ok: false, detail: 'this Node build has no global WebSocket (Node 22+ is required)' };
  }
  const room = `w2m-doctor-${randomPeerId()}`;
  const peerId = randomPeerId();
  let client;
  try {
    const url = buildSignalingUrl(config.signalUrl, {
      room,
      role: 'host',
      peerId,
      token: typeof config.signalToken === 'string' ? config.signalToken : '',
    });
    if (url.ok === false) return { ok: false, detail: url.detail ?? 'signalUrl is invalid' };
    client = new SignalingClient({
      url: url.url,
      room,
      role: 'host',
      peerId,
      connectTimeoutMs: timeoutMs,
      joinTimeoutMs: timeoutMs,
      heartbeatMs: 60_000,
    });
    const joined = await client.connect();
    if (joined.ok === true) {
      client.close('doctor-complete');
      return { ok: true, detail: null, room, peer: joined.peer ?? null };
    }
    client.close('doctor-failed');
    return { ok: false, detail: joined.detail ?? joined.code ?? 'join failed' };
  } catch (error) {
    try {
      client?.close('doctor-error');
    } catch {
      /* already closed */
    }
    return { ok: false, detail: error instanceof Error ? error.message : String(error) };
  }
}

function readResidencyPeers(dshHome) {
  const file = join(dshHome, 'p2p-residency.json');
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    return {
      file,
      peers: Array.isArray(parsed?.peers) ? parsed.peers : [],
      updated_at: typeof parsed?.updated_at === 'string' ? parsed.updated_at : null,
    };
  } catch {
    return { file, peers: [], updated_at: null };
  }
}

function parseArgs(argv) {
  const out = { json: false, dshHome: '', profile: '', skipNetwork: false, timeoutMs: 10_000 };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const next = () => {
      const value = argv[index + 1];
      if (value === undefined) throw new Error(`${arg} needs a value`);
      index += 1;
      return value;
    };
    switch (arg) {
      case '--json':
        out.json = true;
        break;
      case '--skip-network':
        out.skipNetwork = true;
        break;
      case '--dsh-home':
        out.dshHome = next();
        break;
      case '--profile':
        out.profile = next();
        break;
      case '--timeout-ms':
        out.timeoutMs = Number(next());
        break;
      case '--help':
      case '-h':
        out.help = true;
        break;
      default:
        throw new Error(`unknown argument: ${arg}`);
    }
  }
  return out;
}

/**
 * @param {string[]} argv
 * @param {{env?:object, stdout?:(s:string)=>void, stderr?:(s:string)=>void}} [io]
 */
export async function runP2pDoctor(argv, io = {}) {
  const env = io.env ?? process.env;
  const stdout = io.stdout ?? ((text) => process.stdout.write(text));
  const stderr = io.stderr ?? ((text) => process.stderr.write(text));
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    const result = { ok: false, code: 'W2M_P2P_DOCTOR_BAD_ARGUMENT', detail: error.message };
    if (argv.includes('--json')) stdout(`${JSON.stringify(result, null, 2)}\n`);
    else stderr(`w2m p2p doctor: ${result.detail}\n`);
    return { exitCode: 2, result };
  }
  if (options.help === true) {
    stdout('usage: w2m p2p doctor [--json] [--skip-network] [--dsh-home <dir>] [--profile <name>]\n');
    return { exitCode: 0, result: { ok: true, help: true } };
  }

  const dshHome = resolveDshHome(options.dshHome, env);
  const loaded = loadPoolConfig({ dshHome, env, profile: options.profile || 'desktop' });
  const config = loaded.config;
  const warnings = [...(loaded.warnings ?? [])];
  const identityFile = join(dshHome, 'xclient', 'device.json');
  const identityLoaded = loadIdentity({ dir: join(dshHome, 'xclient') });
  const identity = identityLoaded.identity;
  const machineId = typeof identity?.machine_id === 'string' ? identity.machine_id : null;

  let deviceKey = null;
  let deviceKeyError = null;
  if (existsSync(join(dshHome, 'xclient', 'device.key'))) {
    try {
      deviceKey = DeviceKey.load({ dir: join(dshHome, 'xclient') }).key.publicKeyBase64;
    } catch (error) {
      deviceKeyError = error instanceof Error ? error.message : String(error);
    }
  }
  const configuredPeerKey =
    typeof config.peerPublicKey === 'string' && config.peerPublicKey !== ''
      ? config.peerPublicKey
      : config.peerKeys && typeof config.peerKeys === 'object'
        ? Object.values(config.peerKeys).find((value) => typeof value === 'string') ?? null
        : null;

  const providerCwd = findProviderDir(config, dshHome, env);
  const providerClass = classifyProviderCommand(
    typeof config.providerCommand === 'string' ? config.providerCommand : '',
    { cwd: providerCwd },
  );
  let providerPath = null;
  if (providerClass.kind === 'foreign') {
    providerPath = {
      code: 'W2M_PROVIDER_PATH_FOREIGN',
      detail:
        'providerCommand pins an absolute path that does not exist on this machine; it belongs to ' +
        'another machine and must be re-resolved locally',
      original_basename: providerClass.command !== '' ? basename(providerClass.command) : null,
    };
    warnings.push(`${providerPath.code}: ${providerPath.detail}`);
  }
  let provider = { ok: false, candidates: [], checks: [] };
  if (providerCwd !== '') {
    provider = await runProviderSelfCheck({
      command:
        providerClass.kind === 'foreign'
          ? ''
          : typeof config.providerCommand === 'string'
            ? config.providerCommand
            : '',
      args: Array.isArray(config.providerArgs) ? config.providerArgs : [],
      providerCwd,
      env,
      timeoutMs: Math.min(options.timeoutMs, 5_000),
    });
  }

  const signal = options.skipNetwork === true
    ? { ok: false, skipped: true, detail: 'network probes skipped' }
    : await probeSignal(config, { timeoutMs: options.timeoutMs });
  const turn = options.skipNetwork === true
    ? { ok: null, checked: false, reason: 'network probes skipped' }
    : await probeTurn({ node: provider.ok === true ? provider.command : '', providerCwd, config });
  const nat = options.skipNetwork === true
    ? {
      checked: false,
      skipped: true,
      ok: false,
      mapping: null,
      reflexive: null,
      local: null,
      servers: [],
      direct_p2p_possible: null,
      webrtc_requires_turn: null,
      recommended_transport: null,
      reason: 'network probes skipped',
      error: null,
    }
    : await probeNat({ config, timeoutMs: Math.min(options.timeoutMs, 2_000) });

  const residency = readResidencyPeers(dshHome);
  const backup = findLatestBackupConfig({ dshHome, ...(options.profile ? { profile: options.profile } : {}) });
  const providerAddon = provider.ok === true;
  const poolReady =
    typeof config.signalUrl === 'string' &&
    config.signalUrl !== '' &&
    machineId !== null &&
    deviceKey !== null &&
    signal.ok === true &&
    providerAddon;

  const result = {
    ok: poolReady,
    version: '3.8.9',
    generated_at: new Date().toISOString(),
    host: { platform: process.platform, arch: process.arch, node: process.version },
    dsh_home: dshHome,
    profile: options.profile || 'desktop',
    config_source: loaded.config_source,
    config_file: loaded.config_file,
    config_file_present: loaded.config_file_present,
    profile_config_present: loaded.profile_config_present,
    signal_url: typeof config.signalUrl === 'string' ? redactSignalingUrl(config.signalUrl) : null,
    signal_token_present: typeof config.signalToken === 'string' && config.signalToken !== '',
    signal_ws_join: signal.ok === true,
    signal_detail: signal.ok === true ? null : signal.detail ?? signal.reason ?? null,
    token_valid: signal.ok === true,
    provider_addon: providerAddon,
    provider_node: provider.ok === true ? provider.command : null,
    provider_node_source: provider.ok === true ? provider.source : null,
    provider_node_version: provider.ok === true ? provider.version : null,
    provider_candidates: provider.candidates ?? [],
    provider_detail: provider.ok === true ? null : provider.detail ?? 'provider addon could not be loaded',
    provider_selfcheck: provider,
    provider_path: providerPath,
    provider_cwd: providerCwd || null,
    machine_id: machineId,
    device_key: fingerprint(deviceKey),
    device_key_present: deviceKey !== null,
    device_key_error: deviceKeyError,
    peer_key: fingerprint(configuredPeerKey),
    peer_key_configured: configuredPeerKey !== null,
    turn_allocation: turn,
    nat,
    nat_mapping: nat.mapping,
    direct_p2p_possible: nat.direct_p2p_possible,
    webrtc_requires_turn: nat.webrtc_requires_turn,
    recommended_transport: nat.recommended_transport,
    pool_ready: poolReady,
    peers: residency.peers,
    peer_count: residency.peers.length,
    residency_file: residency.file,
    residency_updated_at: residency.updated_at,
    backup_found: backup.ok === true,
    backup_file: backup.ok === true ? backup.file : null,
    backup_candidates: backup.candidates,
    warnings,
    identity_file: identityFile,
  };

  // `ok` is the local readiness gate. TURN is reported separately: a P2P pair may connect without
  // it, and a failed allocation is evidence for the fleet matrix rather than a config failure.
  result.ok = poolReady;
  if (options.json) stdout(`${JSON.stringify(result, null, 2)}\n`);
  else {
    stdout(`w2m p2p doctor: pool_ready=${result.pool_ready} signal=${result.signal_ws_join} ` +
      `provider=${result.provider_addon} config=${result.config_source} peers=${result.peer_count}\n`);
    stdout(`  nat_mapping=${result.nat_mapping ?? 'skipped'} recommended_transport=${result.recommended_transport ?? 'unknown'}\n`);
    if (result.nat.reason) stdout(`  nat: ${result.nat.reason}\n`);
    if (result.signal_detail) stdout(`  signal: ${result.signal_detail}\n`);
    if (result.provider_detail) stdout(`  provider: ${result.provider_detail}\n`);
  }
  return { exitCode: result.ok === true ? 0 : 1, result };
}
