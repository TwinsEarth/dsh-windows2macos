#!/usr/bin/env node
/**
 * Single-machine pairing probe for the N×N direct-connection matrix (`w2m-pair-matrix`).
 *
 * The probe deliberately reuses the shipped W2M data plane end to end: it builds the same
 * `WebRtcTransportPool` the agent uses, calls `ensure(peer)`, and reads `peerStatus()` /
 * `diagnostics()` for its verdict. It does not implement ICE, UDP hole-punching or STUN binding
 * of its own; the only things constructed here are configuration, the key resolver and the
 * result mapping.
 *
 * Per attempt: one pool, one `ensure(peer)`, one status snapshot, then `closePeer` + `stop`
 * before the process exits. Nothing is written to the relay: the only relay read is the peer
 * static key the pinned Noise handshake requires (`GET /v1/peer/<machine_id>`).
 *
 * Output is a single JSON line on stdout:
 *
 *   { peer, attempt, result, path_class, local_candidate_type, remote_candidate_type,
 *     rtt_ms, failure_code, candidates_seen }
 *
 * Exit codes: direct=0, degraded=3, fail=4, argument error=2, no local identity=5.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { formatError, isMainModule } from '../src/util/cli.mjs';
import { DeviceKey } from '../src/agent/crypto.mjs';
import { loadIdentity } from '../src/agent/identity.mjs';
import {
  createWebRtcTransportPool,
  createRelayPeerKeyResolver,
} from '../src/agent/webrtc/pool.mjs';
import { classifyAddress } from '../src/agent/webrtc/path-class.mjs';
import { normalizeCandidate } from '../src/agent/webrtc/path.mjs';
import { turnServersFromEnv } from '../src/p2p/config-source.mjs';

/** Process exit codes, per the probe contract. */
export const EXIT_CODE = Object.freeze({
  DIRECT: 0,
  DEGRADED: 3,
  FAIL: 4,
  ARG_ERROR: 2,
  NO_IDENTITY: 5,
});

/**
 * Attribution buckets for a failed pair. `UNATTRIBUTED` is the honest fallback: when the
 * snapshot does not fit a named bucket, the raw `last_error` and stage snapshot are attached
 * instead of guessing a code.
 */
export const PROBE_FAILURE_CODE = Object.freeze({
  /** Signaling layer: never joined the room, or the signaling endpoint was unreachable. */
  SIGNAL_UNREACHABLE: 'PROBE_SIGNAL_UNREACHABLE',
  /** Joined the room but the two sides exchanged no usable candidate pair (peer advertised none). */
  NO_COMMON_CANDIDATE: 'PROBE_NO_COMMON_CANDIDATE',
  /** Candidates were seen but ICE/handshake timed out before the secure channel opened. */
  ICE_TIMEOUT: 'PROBE_ICE_TIMEOUT',
  /** Refused by policy or capability negotiation: peer disabled p2p, declined the invite, or the security boundary rejected the pair. */
  POLICY_REFUSED: 'PROBE_POLICY_REFUSED',
  /** Stage snapshot and raw error do not fit any named bucket; no code was guessed. */
  UNATTRIBUTED: 'PROBE_UNATTRIBUTED',
});

/** Path classes that count as a direct connection once the handshake completed. */
const DIRECT_PATH_CLASSES = new Set(['lan', 'p2p', 'direct']);
/** Path classes that count as a degraded (relay/TURN) connection once the handshake completed. */
const DEGRADED_PATH_CLASSES = new Set(['turn', 'relay']);

/** Signaling-layer failure codes emitted by the shipped transport / signaling client. */
const SIGNAL_FAILURE_CODES = new Set([
  'WEBRTC_SIGNAL_UNAVAILABLE',
  'WEBRTC_SIGNAL_BAD_URL',
  'WEBRTC_SIGNAL_CONNECT_TIMEOUT',
  'WEBRTC_SIGNAL_JOIN_TIMEOUT',
  'WEBRTC_SIGNAL_CLOSED',
  'WEBRTC_SIGNAL_SEND_FAILED',
  'WEBRTC_SIGNAL_SERVER_ERROR',
  'WEBRTC_SIGNAL_PEER_TIMEOUT',
]);

/** Codes that name an explicit policy / security-boundary refusal. */
const POLICY_FAILURE_CODES = new Set([
  'WEBRTC_POOL_INVITE_DECLINED',
  'WEBRTC_POOL_INVITE_EXPIRED',
  'WEBRTC_PEER_KEY_REQUIRED',
]);

/** Codes that place the failure inside the ICE / secure-channel stage after signaling joined. */
const ICE_FAILURE_CODES = new Set([
  'WEBRTC_CONNECT_TIMEOUT',
  'WEBRTC_ICE_FAILED',
  'WEBRTC_ICE_DISCONNECTED',
  'WEBRTC_PROVIDER_CLOSED',
  'WEBRTC_HANDSHAKE_TIMEOUT',
  'WEBRTC_NOT_READY',
]);

/** Default signaling endpoint used when neither `--signal-url` nor the env var names one. */
const DEFAULT_SIGNAL_URL = 'ws://43.142.74.71:8790/w2m/webrtc';

const VALUE_ARGS = new Set([
  '--peer',
  '--peer-key',
  '--attempts',
  '--timeout-ms',
  '--signal-url',
  '--relay',
  '--dsh-home',
  '--provider-command',
  '--provider-cwd',
]);
const REPEATABLE_ARGS = new Set(['--ice-server']);
const FLAG_ARGS = new Set(['--json', '--wait', '--passive', '--print-identity', '--print-key', '--debug']);

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function nonEmpty(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

/**
 * Parse the CLI argument vector. Exported for tests; the parser never touches the process.
 *
 * @param {string[]} argv
 * @returns {{options: object, errors: Array<{message: string}>}}
 */
export function parseProbeArgs(argv) {
  const options = {
    peer: null,
    peerKey: null,
    attempts: 3,
    timeoutMs: 20_000,
    signalUrl: null,
    relayUrl: null,
    dshHome: null,
    providerCommand: null,
    providerCwd: null,
    iceServers: [],
    json: false,
    passive: false,
    debug: false,
    printIdentity: false,
    printKey: false,
  };
  const errors = [];
  const seen = new Set();

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!arg.startsWith('--')) {
      errors.push({ message: `unexpected argument: ${arg}` });
      continue;
    }
    const [key, inlineValue] = arg.split('=', 2);
    if (seen.has(key) && !REPEATABLE_ARGS.has(key)) {
      errors.push({ message: `duplicate argument: ${key}` });
      continue;
    }
    seen.add(key);

    if (FLAG_ARGS.has(key)) {
      if (key === '--wait' || key === '--passive') options.passive = true;
      else if (key === '--debug') options.debug = true;
      else if (key === '--json') options.json = true;
      else if (key === '--print-identity') options.printIdentity = true;
      else if (key === '--print-key') options.printKey = true;
      continue;
    }

    if (!VALUE_ARGS.has(key) && !REPEATABLE_ARGS.has(key)) {
      errors.push({ message: `unknown argument: ${key}` });
      continue;
    }

    let value = inlineValue;
    if (value === undefined) {
      index += 1;
      value = argv[index];
    }
    if (value === undefined || value.startsWith('--')) {
      errors.push({ message: `missing value for ${key}` });
      index -= 1;
      continue;
    }

    switch (key) {
      case '--peer':
        options.peer = value;
        break;
      case '--peer-key':
        options.peerKey = value;
        break;
      case '--attempts':
        options.attempts = value;
        break;
      case '--timeout-ms':
        options.timeoutMs = value;
        break;
      case '--signal-url':
        options.signalUrl = value;
        break;
      case '--relay':
        options.relayUrl = value;
        break;
      case '--dsh-home':
        options.dshHome = value;
        break;
      case '--provider-command':
        options.providerCommand = value;
        break;
      case '--provider-cwd':
        options.providerCwd = value;
        break;
      case '--ice-server':
        options.iceServers.push(value);
        break;
      default:
        errors.push({ message: `unsupported argument: ${key}` });
    }
  }

  // Numeric / URL validation.
  if (typeof options.attempts === 'string') {
    const parsed = Number.parseInt(options.attempts, 10);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 10) {
      errors.push({ message: '--attempts must be an integer in 1..10' });
    } else {
      options.attempts = parsed;
    }
  }
  if (typeof options.timeoutMs === 'string') {
    const parsed = Number.parseInt(options.timeoutMs, 10);
    if (!Number.isInteger(parsed) || parsed < 1_000 || parsed > 300_000) {
      errors.push({ message: '--timeout-ms must be an integer in 1000..300000' });
    } else {
      options.timeoutMs = parsed;
    }
  }
  if (options.signalUrl !== null && !/^(ws|wss):/i.test(options.signalUrl)) {
    errors.push({ message: '--signal-url must start with ws:// or wss://' });
  }
  if (options.relayUrl !== null && !/^https?:/i.test(options.relayUrl)) {
    errors.push({ message: '--relay must start with http:// or https://' });
  }
  for (const iceUrl of options.iceServers) {
    if (!/^(stun|stuns|turn|turns):/i.test(iceUrl)) {
      errors.push({ message: `--ice-server scheme must be stun/stuns/turn/turns: ${iceUrl}` });
    }
  }

  if (!options.printIdentity && nonEmpty(options.peer) === null) {
    errors.push({ message: '--peer <machine_id> is required (unless --print-identity)' });
  }

  return { options, errors };
}

/**
 * Read the local device identity without writing anything.
 *
 * @param {{dshHome?: string|null, env?: Record<string,string|undefined>}} options
 * @returns {{identity: object|null, deviceFile: string, deviceKeyPresent: boolean, reason: string|null}}
 */
export function resolveIdentityContext({ dshHome, env = process.env } = {}) {
  const dir = nonEmpty(dshHome) !== null ? path.join(nonEmpty(dshHome), 'xclient') : undefined;
  const loaded = loadIdentity({ dir, env });
  const deviceKeyPresent = fs.existsSync(path.join(path.dirname(loaded.path), 'device.key'));
  return {
    identity: loaded.identity,
    deviceFile: loaded.path,
    deviceKeyPresent,
    reason: loaded.reason,
  };
}

/** Resolve relay / signaling URLs from explicit flags, environment, then identity. */
function resolveUrls({ explicitRelay, explicitSignal, identity, env = process.env }) {
  const relayUrl =
    nonEmpty(explicitRelay) ?? nonEmpty(env.W2M_RABBIT_URL) ?? identity?.rabbit_url ?? null;
  const signalUrl = nonEmpty(explicitSignal) ?? nonEmpty(env.W2M_WEBRTC_SIGNAL_URL) ?? DEFAULT_SIGNAL_URL;
  return { relayUrl, signalUrl };
}

/** Default provider: the shipped script under the local `w2m-webrtc-provider` directory. */
function defaultProviderPaths() {
  const providerCwd = path.join(REPO_ROOT, 'w2m-webrtc-provider');
  return {
    providerCommand: '',
    providerArgs: [path.join(providerCwd, 'node-datachannel-provider.mjs')],
    providerCwd,
  };
}

function resolveProvider({ providerCommand, providerCwd }) {
  const fallback = defaultProviderPaths();
  return {
    providerCommand: nonEmpty(providerCommand) ?? fallback.providerCommand,
    providerArgs: fallback.providerArgs,
    providerCwd: nonEmpty(providerCwd) ?? fallback.providerCwd,
  };
}

/**
 * Relay-backed peer key resolver. The relay call is a single `GET`; no relay state is written.
 * When the relay URL or device token is unavailable the resolver reports a named refusal rather
 * than throwing, matching the pool's contract.
 *
 * `explicitKey` (from `--peer-key`) short-circuits the relay entirely. The matrix measures ICE
 * reachability, which does not depend on how the pinned key was obtained; requiring the relay's
 * `GET /v1/peer/<id>` route would make the measurement fail on any deployment that does not serve
 * it, and would report a control-plane gap as a connectivity verdict.
 */
function createPeerKeyResolver({ relayUrl, deviceToken, explicitKey = null }) {
  if (nonEmpty(explicitKey) !== null) {
    const pinned = nonEmpty(explicitKey);
    return async () => ({ key: pinned, error: null, source: 'argument' });
  }
  if (relayUrl === null || deviceToken === null) {
    return async () => ({
      key: null,
      error: 'WEBRTC_POOL_PEER_KEY_MISSING: relay URL or device token unavailable for key resolution',
      source: 'none',
    });
  }
  const getJson = async (pathname) => {
    const response = await fetch(relayUrl.replace(/\/+$/u, '') + pathname, {
      headers: { authorization: `Bearer ${deviceToken}`, accept: 'application/json' },
      signal: AbortSignal.timeout(4_000),
    });
    if (!response.ok) throw new Error(`relay answered HTTP ${response.status}`);
    return { json: await response.json().catch(() => null) };
  };
  return createRelayPeerKeyResolver({ getJson });
}

/**
 * Extract the real nominated candidate pair from the transport diagnostics and classify each
 * address with the shipped `classifyAddress`. Nothing here invents candidates.
 *
 * @param {object|null} diag
 * @returns {{localType: string|null, remoteType: string|null, candidates: Array<object>}}
 */
export function extractCandidateSnapshot(diag) {
  const selected = diag?.path?.selected ?? null;
  const local = normalizeCandidate(selected?.local ?? null);
  const remote = normalizeCandidate(selected?.remote ?? null);
  const candidates = [];
  for (const [side, candidate] of [
    ['local', local],
    ['remote', remote],
  ]) {
    if (candidate === null || candidate.address === null) continue;
    candidates.push({
      side,
      type: candidate.type,
      address: candidate.address,
      class: classifyAddress(candidate.address),
    });
  }
  return {
    localType: local.address !== null ? local.type : null,
    remoteType: remote.address !== null ? remote.type : null,
    candidates,
  };
}

/**
 * Compact diagnostics snapshot for `--debug`. Reports what the transport itself believed
 * (state, role, selected path, provider status, error) so a failed pair can be attributed
 * without re-reading the engine source on every run.
 *
 * @param {{status: object|null, diag: object|null, ensureResult: object|null}} source
 * @returns {object}
 */
export function summarizeDiagnostics({ status, diag, ensureResult }) {
  return {
    state: status?.state ?? diag?.state ?? null,
    ok: status?.ok ?? null,
    role: diag?.role ?? null,
    room: diag?.room ?? null,
    peer: diag?.peer ?? null,
    path_class: status?.path_class ?? diag?.path?.path_class ?? null,
    path_verdict: status?.path ?? diag?.path?.verdict ?? null,
    path_state: diag?.path?.state ?? null,
    selected: diag?.path?.selected ?? null,
    candidates: diag?.path?.candidates ?? null,
    signal: diag?.signal ?? null,
    provider: diag?.provider ?? null,
    stats: diag?.stats ?? null,
    last_error: status?.last_error ?? null,
    ensure: ensureResult ?? null,
  };
}

/**
 * Map a finished attempt to the `direct` / `degraded` / `fail` verdict.
 *
 * `direct` requires a completed handshake over a LAN/P2P class; `degraded` is a completed
 * handshake that landed on TURN/relay. A completed handshake over an unclassified path is
 * reported degraded rather than called direct.
 *
 * @param {{status: object|null, diag: object|null}} source
 * @returns {{result: 'direct'|'degraded'|'fail', pathClass: string|null, verdict: string|null, rttMs: number|null}}
 */
export function classifyProbeResult({ status, diag }) {
  const handshakeDone = status?.ok === true && (status?.state === 'ready' || diag?.state === 'ready');
  const pathClass = status?.path_class ?? diag?.path?.path_class ?? null;
  const verdict = status?.path ?? diag?.path?.verdict ?? null;
  const rttMs = status?.rtt_ms ?? diag?.path?.rtt_ms ?? null;
  if (!handshakeDone) {
    return { result: 'fail', pathClass, verdict, rttMs };
  }
  const classKey = pathClass ?? verdict;
  if (DIRECT_PATH_CLASSES.has(classKey)) {
    return { result: 'direct', pathClass, verdict, rttMs };
  }
  if (DEGRADED_PATH_CLASSES.has(classKey)) {
    return { result: 'degraded', pathClass, verdict, rttMs };
  }
  return { result: 'degraded', pathClass: pathClass ?? 'unknown', verdict, rttMs };
}

/**
 * Attribute a failed attempt to one named bucket, or `UNATTRIBUTED` with the raw error and
 * stage snapshot. The ordering matters: policy refusals are recognized before signaling,
 * signaling before candidate presence, and candidate presence before the ICE timeout bucket.
 *
 * @param {{status: object|null, diag: object|null, lastError: object|null}} source
 * @returns {{failure_code: string, detail: string|null, snapshot: object, raw_last_error: object|null}}
 */
export function attributeFailure({ status, diag, lastError }) {
  const raw = lastError ?? status?.last_error ?? null;
  const code = typeof raw?.code === 'string' ? raw.code : null;
  const detail = typeof raw?.detail === 'string' ? raw.detail : null;
  const snapshot = {
    state: status?.state ?? diag?.state ?? null,
    signal_peer: status?.signal_peer ?? diag?.signal?.peer ?? null,
    join_ms: status?.join_ms ?? diag?.signal?.timings?.join_ms ?? null,
    connect_ms: status?.connect_ms ?? diag?.signal?.timings?.connect_ms ?? null,
    negotiated_capabilities:
      diag?.negotiated_capabilities ?? diag?.signal?.negotiatedCapabilities ?? null,
    path_class: status?.path_class ?? diag?.path?.path_class ?? null,
    selected: diag?.path?.selected ?? null,
  };

  // 4. Policy / security-boundary refusal, recognized before anything stage-related.
  if (code !== null && POLICY_FAILURE_CODES.has(code)) {
    return { failure_code: PROBE_FAILURE_CODE.POLICY_REFUSED, detail, snapshot, raw_last_error: raw };
  }
  const caps = snapshot.negotiated_capabilities;
  if (
    caps !== null &&
    caps !== undefined &&
    caps['transport.p2p'] === false &&
    snapshot.path_class === null
  ) {
    return {
      failure_code: PROBE_FAILURE_CODE.POLICY_REFUSED,
      detail: 'peer negotiated without p2p capability',
      snapshot,
      raw_last_error: raw,
    };
  }

  // 1. Signaling layer: unreachable endpoint, join never confirmed, or signaling socket closed.
  //    Only an explicit signaling-layer code maps here; a provider/start failure with no join
  //    evidence is left for the unattributed bucket instead of being guessed as signaling.
  if (code !== null && SIGNAL_FAILURE_CODES.has(code)) {
    return { failure_code: PROBE_FAILURE_CODE.SIGNAL_UNREACHABLE, detail, snapshot, raw_last_error: raw };
  }

  // 2. Joined, but the two sides produced no usable candidate pair.
  const joined = snapshot.join_ms !== null;
  const localAddress = snapshot.selected?.local?.address ?? null;
  const remoteAddress = snapshot.selected?.remote?.address ?? null;
  if (joined && (localAddress === null || remoteAddress === null)) {
    return {
      failure_code: PROBE_FAILURE_CODE.NO_COMMON_CANDIDATE,
      detail: detail ?? 'no nominated candidate pair: one side advertised no candidate',
      snapshot,
      raw_last_error: raw,
    };
  }

  // 3. Candidates were seen, but ICE / secure-channel setup timed out or dropped.
  if (code !== null && ICE_FAILURE_CODES.has(code)) {
    return { failure_code: PROBE_FAILURE_CODE.ICE_TIMEOUT, detail, snapshot, raw_last_error: raw };
  }
  if (joined && (localAddress !== null || remoteAddress !== null)) {
    return {
      failure_code: PROBE_FAILURE_CODE.ICE_TIMEOUT,
      detail: detail ?? 'candidates were exchanged but the secure channel did not open',
      snapshot,
      raw_last_error: raw,
    };
  }

  // 5. Honest fallback: do not guess.
  return {
    failure_code: PROBE_FAILURE_CODE.UNATTRIBUTED,
    detail,
    snapshot,
    raw_last_error: raw,
  };
}

/** Build the pool options the shipped agent data plane expects. */
function buildPoolOptions({
  identity,
  deviceFile,
  relayUrl,
  deviceToken,
  peerKey,
  signalUrl,
  provider,
  iceServers,
  timeoutMs,
  env,
}) {
  // `W2M_TURN_URL` (+ user/pass) lets a measured run use a real TURN server without editing the
  // desktop app's profile; `--ice-server` keeps carrying STUN-style entries that need no credential.
  const envTurn = turnServersFromEnv(env);
  const measuredIceServers = [
    ...iceServers.map((urls) => ({ urls: [urls] })),
    ...(envTurn === null ? [] : [envTurn]),
  ];
  return {
    machineId: identity.machine_id,
    signalUrl,
    signalToken: nonEmpty(env.W2M_WEBRTC_SIGNAL_TOKEN) ?? '',
    resolvePeerKey: createPeerKeyResolver({ relayUrl, deviceToken, explicitKey: peerKey }),
    deviceKeyDir: path.dirname(deviceFile),
    providerCommand: provider.providerCommand,
    providerArgs: provider.providerArgs,
    providerCwd: provider.providerCwd,
    iceServers: measuredIceServers,
    ...(envTurn === null ? {} : { allowRelay: true }),
    connectTimeoutMs: timeoutMs,
    handshakeTimeoutMs: timeoutMs,
    peerTimeoutMs: timeoutMs,
  };
}

/**
 * Run one attempt against the target peer through the real pool.
 *
 * @param {object} args
 * @returns {Promise<object>} Result snapshot for this attempt.
 */
async function runOneAttempt({ options, context, urls, provider, deps }) {
  const poolFactory = typeof deps.poolFactory === 'function' ? deps.poolFactory : createWebRtcTransportPool;
  const poolOptions = buildPoolOptions({
    identity: context.identity,
    deviceFile: context.deviceFile,
    relayUrl: urls.relayUrl,
    deviceToken: context.identity?.device_token ?? null,
    peerKey: options.peerKey,
    signalUrl: urls.signalUrl,
    provider,
    iceServers: options.iceServers,
    timeoutMs: options.timeoutMs,
    env: deps.env ?? process.env,
  });

  let built;
  try {
    built = poolFactory(poolOptions);
  } catch (error) {
    built = { ok: false, code: 'PROBE_POOL_THREW', detail: formatError(error) };
  }
  if (built.ok !== true) {
    const attribution = attributeFailure({
      status: null,
      diag: null,
      lastError: { code: built.code, detail: built.detail },
    });
    return {
      result: 'fail',
      path_class: null,
      local_candidate_type: null,
      remote_candidate_type: null,
      rtt_ms: null,
      failure_code: attribution.failure_code,
      failure_detail: attribution.detail ?? null,
      candidates_seen: [],
      attribution,
    };
  }

  const pool = built.pool;
  let ensureResult = null;
  try {
    ensureResult = await pool.ensure(options.peer);
  } catch (error) {
    ensureResult = { ok: false, code: 'PROBE_ENSURE_THREW', detail: formatError(error) };
  }

  const status = pool.peerStatus(options.peer);
  const record = typeof pool.peers?.get === 'function' ? pool.peers.get(options.peer) : null;
  const transport = record?.transport ?? null;
  const diag = typeof transport?.diagnostics === 'function' ? transport.diagnostics() : null;

  const candidateSnapshot = extractCandidateSnapshot(diag);
  const verdict = classifyProbeResult({ status, diag });

  let failureCode = null;
  let attribution = null;
  if (verdict.result === 'fail') {
    const lastError =
      ensureResult?.ok === false
        ? { code: ensureResult.code ?? null, detail: ensureResult.detail ?? null }
        : status?.last_error ?? null;
    attribution = attributeFailure({ status, diag, lastError });
    failureCode = attribution.failure_code;
  }

  // Teardown: close the pair and stop the pool before the next attempt / exit.
  try {
    await pool.closePeer(options.peer, 'probe-attempt');
  } catch {
    /* teardown best effort; the failure is already recorded */
  }
  try {
    await pool.stop();
  } catch {
    /* teardown best effort */
  }

  return {
    result: verdict.result,
    path_class: verdict.pathClass,
    local_candidate_type: candidateSnapshot.localType,
    remote_candidate_type: candidateSnapshot.remoteType,
    rtt_ms: verdict.rttMs,
    failure_code: failureCode,
    failure_detail: attribution?.detail ?? null,
    candidates_seen: candidateSnapshot.candidates,
    attribution,
    ...(options.debug ? { debug: summarizeDiagnostics({ status, diag, ensureResult }) } : {}),
  };
}

/** Pick the best outcome across attempts: direct > degraded > fail. */
function pickBest(attempts) {
  const rank = { direct: 2, degraded: 1, fail: 0 };
  let best = attempts[0];
  let bestIndex = 1;
  attempts.forEach((attempt, index) => {
    if (rank[attempt.result] > rank[best.result]) {
      best = attempt;
      bestIndex = index + 1;
    }
  });
  return { best, bestIndex };
}

/**
 * Run the probe: `--attempts` attempts against one peer, then return the payload and exit code.
 *
 * @param {object} options Parsed CLI options.
 * @param {{poolFactory?: Function, env?: object}} [deps] Test seams.
 * @returns {Promise<{payload: object, exitCode: number}>}
 */
export async function runProbe(options, deps = {}) {
  const context = resolveIdentityContext({ dshHome: options.dshHome, env: deps.env ?? process.env });
  if (context.identity === null) {
    return {
      payload: {
        peer: options.peer,
        attempt: 0,
        result: 'fail',
        path_class: null,
        local_candidate_type: null,
        remote_candidate_type: null,
        rtt_ms: null,
        failure_code: 'NO_IDENTITY',
        candidates_seen: [],
      },
      exitCode: EXIT_CODE.NO_IDENTITY,
    };
  }
  const urls = resolveUrls({
    explicitRelay: options.relayUrl,
    explicitSignal: options.signalUrl,
    identity: context.identity,
    env: deps.env ?? process.env,
  });
  const provider = resolveProvider(options);

  const attempts = [];
  for (let index = 1; index <= options.attempts; index += 1) {
    const attempt = await runOneAttempt({ options, context, urls, provider, deps });
    attempts.push(attempt);
    if (attempt.result === 'direct') break;
  }
  const { best, bestIndex } = pickBest(attempts);

  const exitCode =
    best.result === 'direct'
      ? EXIT_CODE.DIRECT
      : best.result === 'degraded'
        ? EXIT_CODE.DEGRADED
        : EXIT_CODE.FAIL;

  const payload = {
    peer: options.peer,
    attempt: bestIndex,
    result: best.result,
    path_class: best.path_class,
    local_candidate_type: best.local_candidate_type,
    remote_candidate_type: best.remote_candidate_type,
    rtt_ms: best.rtt_ms,
    failure_code: best.failure_code,
    failure_detail: best.failure_detail ?? null,
    signal_token_present: nonEmpty((deps.env ?? process.env).W2M_WEBRTC_SIGNAL_TOKEN) !== null,
    candidates_seen: best.candidates_seen,
    ...(options.debug ? { debug: best.debug ?? null } : {}),
  };
  return { payload, exitCode };
}

/**
 * Provider readiness across released and in-flight builds.
 *
 * The probe runs on operator machines that still carry the shipped package, so it must not hard
 * import a symbol that only exists on the current development line: a missing export is a module
 * load error (`SyntaxError: does not provide an export named ...`), which would make the probe
 * unrunnable on exactly the machines it is meant to measure. Resolve the module dynamically and
 * use whichever readiness API the installed build provides:
 *
 *   - `runProviderSelfCheck` (current line) spawns the provider command and reports `ok`;
 *   - `selectProviderNode` (3.9.2 and earlier) probes `node-datachannel` loadability from the
 *     provider cwd and returns `{ ok, command, source }`.
 *
 * Both answer the same question - can this machine load the WebRTC engine - so mapping them is
 * faithful, not a placeholder. When neither exists the answer is `false` (no engine proven).
 *
 * @param {{providerCommand: string, providerArgs: string[], providerCwd: string}} provider
 * @returns {Promise<boolean>}
 */
/**
 * This machine's static public key, base64. Read-only: `DeviceKey.load` does not mint a key, so a
 * machine without one reports `null` rather than silently gaining a new identity.
 */
function readPublicKey(dir) {
  try {
    const loaded = DeviceKey.load({ dir });
    return loaded?.key?.publicKeyBase64 ?? null;
  } catch {
    return null;
  }
}

async function probeProviderReadiness(provider) {
  let module;
  try {
    module = await import('../src/agent/webrtc/provider-node.mjs');
  } catch {
    return false;
  }
  if (typeof module.runProviderSelfCheck === 'function') {
    try {
      const check = await module.runProviderSelfCheck({
        command: provider.providerCommand,
        args: provider.providerArgs,
        providerCwd: provider.providerCwd,
      });
      return check?.ok === true;
    } catch {
      return false;
    }
  }
  if (typeof module.selectProviderNode === 'function') {
    try {
      const selection = await module.selectProviderNode({ providerCwd: provider.providerCwd });
      return selection?.ok === true;
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * Read-only identity report: no connection, no room join, no relay write.
 *
 * @param {object} options Parsed CLI options.
 * @param {{providerSelfCheck?: Function, env?: object}} [deps] Test seams.
 * @returns {Promise<{payload: object, exitCode: number}>}
 */
export async function runPrintIdentity(options, deps = {}) {
  const context = resolveIdentityContext({ dshHome: options.dshHome, env: deps.env ?? process.env });
  const urls = resolveUrls({
    explicitRelay: options.relayUrl,
    explicitSignal: options.signalUrl,
    identity: context.identity,
    env: deps.env ?? process.env,
  });
  const provider = resolveProvider(options);

  // Real provider readiness: script exists and the engine addon can be required, probed in a
  // child process the same way the bridge does. A test seam may substitute this check.
  let providerReady = false;
  if (typeof deps.providerSelfCheck === 'function') {
    providerReady = deps.providerSelfCheck({ provider }) === true;
  } else {
    providerReady = await probeProviderReadiness(provider);
  }

  const payload = {
    machine_id: context.identity?.machine_id ?? null,
    relay_url: urls.relayUrl,
    signal_url: urls.signalUrl,
    provider_command: provider.providerCommand || provider.providerArgs[0] || null,
    provider_ready: providerReady,
    device_key_present: context.deviceKeyPresent,
    has_device_token: Boolean(context.identity?.device_token),
  };

  // `--print-key` exists so a pair can be measured without the relay's peer-key route: the
  // operator reads this value on one machine and passes it to the other as `--peer-key`.
  if (options.printKey) {
    payload.public_key_base64 = readPublicKey(path.dirname(context.deviceFile));
  }

  if (context.identity === null) {
    payload.failure_code = 'NO_IDENTITY';
    return { payload, exitCode: EXIT_CODE.NO_IDENTITY };
  }
  return { payload, exitCode: EXIT_CODE.DIRECT };
}

/**
 * Entry wrapper. Returns the exit code instead of calling `process.exit` directly so tests can
 * drive the module through its exported functions.
 *
 * @param {string[]} argv
 * @param {{poolFactory?: Function, providerSelfCheck?: Function, env?: object}} [deps]
 * @returns {Promise<number>}
 */
export async function main(argv, deps = {}) {
  const { options, errors } = parseProbeArgs(argv);
  if (errors.length > 0) {
    for (const error of errors) process.stderr.write(`w2m-pair-matrix: ${error.message}\n`);
    process.stderr.write(
      'usage: w2m-pair-matrix.mjs --peer <machine_id> [--peer-key <base64>] [--attempts 3] [--timeout-ms 20000] ' +
        '[--signal-url ws://...] [--relay http(s)://...] [--dsh-home <dir>] ' +
        '[--ice-server stun:...] [--provider-command <cmd>] [--provider-cwd <dir>] [--wait|--passive]\n' +
        '       w2m-pair-matrix.mjs --print-identity [--print-key]\n',
    );
    return EXIT_CODE.ARG_ERROR;
  }

  const outcome = options.printIdentity
    ? await runPrintIdentity(options, deps)
    : await runProbe(options, deps);
  process.stdout.write(`${JSON.stringify(outcome.payload)}\n`);
  return outcome.exitCode;
}

if (isMainModule(import.meta.url)) {
  main(process.argv.slice(2))
    .then((exitCode) => process.exit(exitCode))
    .catch((error) => {
      process.stderr.write(`w2m-pair-matrix: ${formatError(error)}\n`);
      process.exit(EXIT_CODE.FAIL);
    });
}
