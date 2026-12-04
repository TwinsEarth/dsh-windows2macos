/**
 * Per-peer lifecycle for `webrtc-v1`.
 *
 * The transport in `transport.mjs` is deliberately 1:1: one room, one peer, one ICE generation,
 * one Noise session. A fleet is many pairs, so something has to own the map from peer id to
 * transport and the decision every pair must make identically:
 *
 *   - which side is `host` and which is `client`;
 *   - which signaling room the two sides meet in;
 *   - where the peer's pinned Noise key comes from;
 *   - when a failed pair is allowed to reconnect instead of being reused;
 *   - how a caller sees the state of every pair without opening one socket per status call.
 *
 * That is this module. It is not a dispatcher and it does not decide delivery policy: it turns
 * `(peerMachineId)` into a started `webrtc-v1` transport, and `send()` is a thin wrapper over the
 * transport's own send. `deliver.mjs` and the dispatcher still decide whether to use it.
 *
 * ## Deterministic room and role
 *
 * Both machines derive the same values from the same two machine ids. There is no negotiation
 * field to disagree about and no relay round trip before the handshake:
 *
 *   room = `w2m-pair-` + sha256(sorted(machine_a, machine_b))[0:24]
 *   host = the lexicographically smaller machine id
 *
 * A string comparison is used rather than a locale-aware one because the two machines may run
 * different locales and the result must be identical byte-for-byte. The room is a hash rather than
 * the ids themselves so a signaling server log does not disclose the fleet topology.
 *
 * ## Key resolution
 *
 * The peer's static key is read from `GET /v1/peer/<machine_id>` (`peer.static_key`), which is the
 * same record the UDP P2P path already trusts for its Noise handshake. The key is cached briefly:
 * a key rotation is rare, and a dispatch that resolves the same peer five times must not make five
 * relay reads. A missing key is a named refusal; the pool never substitutes a fresh key, because
 * pinning is the entire point.
 *
 * ## Failure and reconnect
 *
 * A failed pair stays visible in `diagnostics()` but is not reused. The next `ensure()` closes the
 * dead transport and starts a new one. That is the smallest useful retry model and leaves the
 * "33 attempts, then give up" decision where it belongs: in the Teams data-plane policy, not in
 * the transport pool.
 */

import { createHash } from 'node:crypto';

import { createWebRtcTransport } from './transport.mjs';
import { assertTurnMetadata, describeTurnPolicy } from './turn-content-guard.mjs';
import { redactSignalingUrl } from './signaling.mjs';
import { RENDEZVOUS_CODE } from './pair-rendezvous.mjs';
import {
  SEND_POLICY_CODE,
  createPeerSendPolicy,
  deriveSendPlans,
  filterIceServersForPlan,
  hasTurnServer,
} from './send-policy.mjs';

/** Named pool failures. */
export const WEBRTC_POOL_CODE = Object.freeze({
  BAD_CONFIG: 'WEBRTC_POOL_BAD_CONFIG',
  SELF_PEER: 'WEBRTC_POOL_SELF_PEER',
  PEER_KEY_MISSING: 'WEBRTC_POOL_PEER_KEY_MISSING',
  START_FAILED: 'WEBRTC_POOL_START_FAILED',
  NOT_READY: 'WEBRTC_POOL_NOT_READY',
  SEND_FAILED: 'WEBRTC_POOL_SEND_FAILED',
  CLOSED: 'WEBRTC_POOL_CLOSED',
  PLAN_UNAVAILABLE: 'WEBRTC_POOL_PLAN_UNAVAILABLE',
  INVITE_DECLINED: 'WEBRTC_POOL_INVITE_DECLINED',
  INVITE_EXPIRED: 'WEBRTC_POOL_INVITE_EXPIRED',
  INVITE_UNAVAILABLE: 'WEBRTC_POOL_INVITE_UNAVAILABLE',
});

/** Default cooldown before a send may probe a previously retired plan again. */
export const DEFAULT_SEND_PLAN_COOLDOWN_MS = 60_000;

/**
 * Send failures that say the *path* is bad. A frame error (`WEBRTC_FRAME_TOO_LARGE`) would fail
 * identically on every plan, so switching would only hide the real cause.
 */
export const PATH_FAILURE_CODES = Object.freeze([
  'WEBRTC_NOT_READY',
  'WEBRTC_UNKNOWN_PEER',
  'WEBRTC_CLOSED',
  'WEBRTC_STOPPED',
  'WEBRTC_SEND_FAILED',
  'WEBRTC_CONNECT_TIMEOUT',
  'WEBRTC_SIGNAL_UNAVAILABLE',
  'WEBRTC_PROVIDER_UNAVAILABLE',
  'WEBRTC_POOL_SEND_FAILED',
  'WEBRTC_POOL_START_FAILED',
  'WEBRTC_POOL_NOT_READY',
]);

/** Whether a failure is worth retrying on a different plan. */
export function isPathFailureCode(code) {
  return typeof code === 'string' && PATH_FAILURE_CODES.includes(code);
}

/** How long a resolved peer key is reused before the relay is asked again. */
export const PEER_KEY_CACHE_TTL_MS = 5 * 60 * 1000;

/** A transient signaling failure is retried this many times inside one `ensure()`. */
export const DEFAULT_START_ATTEMPTS = 3;

/** Linear backoff between start attempts. Short enough for a dispatch, long enough to clear a blip. */
export const DEFAULT_RETRY_BACKOFF_MS = 500;

const sleep = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/**
 * Whether a start failure may succeed on a second attempt.
 *
 * A missing peer key, a bad config and a provider that is not installed are facts about this
 * machine, not a blip; retrying them only delays the caller's error. Signaling codes are the
 * opposite: a WebSocket that was rejected before join (proxy, DNS, server restart, a brief 5xx) is
 * exactly what the 2026-11-30 fleet run produced, and one retry would have kept the round alive.
 *
 * @param {string} code
 * @returns {boolean}
 */
export function isRetryableStartCode(code) {
  return typeof code === 'string' && (code.startsWith('WEBRTC_SIGNAL_') || code === 'WEBRTC_POOL_START_FAILED');
}

/**
 * Which side of a pair is the signaling host.
 *
 * @param {string} machineId
 * @param {string} peerMachineId
 * @returns {'host'|'client'|null} Null when either id is unusable or the two are equal.
 */
export function pairRole(machineId, peerMachineId) {
  if (typeof machineId !== 'string' || machineId === '') return null;
  if (typeof peerMachineId !== 'string' || peerMachineId === '') return null;
  if (machineId === peerMachineId) return null;
  return machineId < peerMachineId ? 'host' : 'client';
}

/**
 * The deterministic signaling room for one pair.
 *
 * The ordering is fixed (`a` then `b`, after sorting) so `pairRoom(a, b) === pairRoom(b, a)`.
 *
 * @param {string} machineId
 * @param {string} peerMachineId
 * @returns {string|null} Null when either id is unusable.
 */
export function pairRoom(machineId, peerMachineId) {
  if (typeof machineId !== 'string' || machineId === '') return null;
  if (typeof peerMachineId !== 'string' || peerMachineId === '') return null;
  if (machineId === peerMachineId) return null;
  const [first, second] = machineId < peerMachineId ? [machineId, peerMachineId] : [peerMachineId, machineId];
  const digest = createHash('sha256').update(`${first}\u0000${second}`, 'utf8').digest('hex');
  return `w2m-pair-${digest.slice(0, 24)}`;
}

/**
 * A relay-backed peer-key resolver with a bounded cache.
 *
 * The resolver returns `{key, error}` rather than throwing: the pool's caller needs a named
 * refusal it can report, and a 404 from the relay is an ordinary state ("this peer has not
 * announced"), not an exception.
 *
 * @param {object} options
 * @param {(path: string) => Promise<object>} options.getJson The agent's relay client.
 * @param {number} [options.ttlMs]
 * @param {() => number} [options.now] Test seam.
 * @returns {(peerMachineId: string) => Promise<{key: string|null, error: string|null, source: string}>}
 */
export function createRelayPeerKeyResolver({ getJson, ttlMs = PEER_KEY_CACHE_TTL_MS, now = Date.now } = {}) {
  if (typeof getJson !== 'function') {
    return async () => ({
      key: null,
      error: 'WEBRTC_POOL_PEER_KEY_MISSING: no getJson client, so the peer key cannot be read',
      source: 'none',
    });
  }
  /** @type {Map<string, {key: string, at: number}>} */
  const cache = new Map();
  return async (peerMachineId) => {
    const cached = cache.get(peerMachineId);
    if (cached !== undefined && now() - cached.at < ttlMs) {
      return { key: cached.key, error: null, source: 'cache' };
    }
    try {
      const answer = await getJson(`/v1/peer/${encodeURIComponent(peerMachineId)}`);
      const key = answer?.json?.peer?.static_key;
      if (typeof key !== 'string' || key === '') {
        return {
          key: null,
          error: `WEBRTC_POOL_PEER_KEY_MISSING: ${peerMachineId} has announced no static_key`,
          source: 'relay',
        };
      }
      cache.set(peerMachineId, { key, at: now() });
      return { key, error: null, source: 'relay' };
    } catch (error) {
      return {
        key: null,
        error: `WEBRTC_POOL_PEER_KEY_MISSING: ${error instanceof Error ? error.message : String(error)}`,
        source: 'relay',
      };
    }
  };
}

/**
 * Owns one `webrtc-v1` transport per peer.
 *
 * The pool is deliberately not an EventEmitter: `onMessage()` is the only push surface, matching
 * the transport contract, and `diagnostics()` is a snapshot the plugin can serialise into a tool
 * result without subscribing to anything.
 */
export class WebRtcTransportPool {
  /**
   * @param {object} options
   * @param {string} options.machineId This machine's id; the signaling peer id and the Noise identity.
   * @param {string} options.signalUrl `ws:`/`wss:` signaling server.
   * @param {string} [options.signalToken]
   * @param {object|null} [options.deviceKey] This machine's `DeviceKey`.
   * @param {string} [options.deviceKeyFile]
   * @param {string} [options.deviceKeyDir]
   * @param {boolean} [options.allowCreateDeviceKey]
   * @param {(peerMachineId: string) => Promise<{key: string|null, error: string|null}>} options.resolvePeerKey
   * @param {Function} [options.transportFactory] Test seam; defaults to `createWebRtcTransport`.
   * @param {number} [options.maxPeers] Refuse new pairs beyond this bound; existing pairs keep working.
   * @param {number} [options.maxRttMs]
   * @param {boolean} [options.preferP2p]
   * @param {boolean} [options.allowRelay]
   * @param {Array} [options.iceServers]
   * @param {(peerMachineId: string) => Array} [options.iceServersForPeer] Per-pair ICE override.
   * @param {string} [options.providerCommand]
   * @param {string[]} [options.providerArgs]
   * @param {string} [options.providerCwd]
   * @param {object} [options.providerEnv]
   * @param {number} [options.connectTimeoutMs]
   * @param {number} [options.handshakeTimeoutMs]
   * @param {number} [options.peerTimeoutMs]
   * @param {number} [options.statsPollMs]
   * @param {number} [options.maxFragmentBytes]
   */
  constructor(options = {}) {
    const machineId = typeof options.machineId === 'string' ? options.machineId : '';
    const signalUrl = typeof options.signalUrl === 'string' ? options.signalUrl : '';
    if (machineId === '' || signalUrl === '') {
      throw new TypeError(
        `${WEBRTC_POOL_CODE.BAD_CONFIG}: machineId and signalUrl are required (got machineId=${JSON.stringify(machineId)}, signalUrl=${JSON.stringify(signalUrl)})`,
      );
    }
    if (typeof options.resolvePeerKey !== 'function') {
      throw new TypeError(`${WEBRTC_POOL_CODE.BAD_CONFIG}: resolvePeerKey must be a function`);
    }
    this.machineId = machineId;
    this.signalUrl = signalUrl;
    this.signalToken = typeof options.signalToken === 'string' ? options.signalToken : '';
    this.resolvePeerKey = options.resolvePeerKey;
    this.inviteClient = options.inviteClient ?? null;
    this.inviteListenerStarted = false;
    this.inviteAckTimeoutMs =
      Number.isFinite(Number(options.inviteAckTimeoutMs)) && Number(options.inviteAckTimeoutMs) > 0
        ? Number(options.inviteAckTimeoutMs)
        : 5_000;
    this.signalSocketFactory = options.signalSocketFactory ?? null;
    this.transportFactory =
      typeof options.transportFactory === 'function' ? options.transportFactory : createWebRtcTransport;
    this.maxPeers =
      Number.isInteger(options.maxPeers) && options.maxPeers > 0 ? options.maxPeers : Number.MAX_SAFE_INTEGER;
    this.deviceKey = options.deviceKey ?? null;
    this.startAttempts =
      Number.isInteger(options.startAttempts) && options.startAttempts > 0
        ? Math.min(options.startAttempts, 5)
        : DEFAULT_START_ATTEMPTS;
    this.retryBackoffMs =
      Number.isFinite(Number(options.retryBackoffMs)) && Number(options.retryBackoffMs) >= 0
        ? Number(options.retryBackoffMs)
        : DEFAULT_RETRY_BACKOFF_MS;
    this.iceServersForPeer =
      typeof options.iceServersForPeer === 'function' ? options.iceServersForPeer : null;
    this.transportOptions = {
      signalUrl,
      signalToken: this.signalToken,
      machineId,
      ...(this.deviceKey === null ? {} : { deviceKey: this.deviceKey }),
      ...(typeof options.deviceKeyFile === 'string' && options.deviceKeyFile !== ''
        ? { deviceKeyFile: options.deviceKeyFile }
        : {}),
      ...(typeof options.deviceKeyDir === 'string' && options.deviceKeyDir !== ''
        ? { deviceKeyDir: options.deviceKeyDir }
        : {}),
      ...(options.allowCreateDeviceKey === true ? { allowCreateDeviceKey: true } : {}),
      ...(this.signalSocketFactory === null ? {} : { signalSocketFactory: this.signalSocketFactory }),
      ...(Array.isArray(options.iceServers) ? { iceServers: options.iceServers } : {}),
      ...(Number.isFinite(Number(options.maxRttMs)) ? { maxRttMs: Number(options.maxRttMs) } : {}),
      ...(options.preferP2p === false ? { preferP2p: false } : {}),
      ...(options.allowRelay === false ? { allowRelay: false } : {}),
      ...(typeof options.providerCommand === 'string' && options.providerCommand !== ''
        ? { providerCommand: options.providerCommand }
        : {}),
      ...(Array.isArray(options.providerArgs) ? { providerArgs: options.providerArgs.map(String) } : {}),
      ...(typeof options.providerCwd === 'string' && options.providerCwd !== ''
        ? { providerCwd: options.providerCwd }
        : {}),
      ...(options.providerEnv !== undefined ? { providerEnv: options.providerEnv } : {}),
      ...(Number.isFinite(Number(options.connectTimeoutMs)) && Number(options.connectTimeoutMs) > 0
        ? { connectTimeoutMs: Number(options.connectTimeoutMs) }
        : {}),
      ...(Number.isFinite(Number(options.handshakeTimeoutMs)) && Number(options.handshakeTimeoutMs) > 0
        ? { handshakeTimeoutMs: Number(options.handshakeTimeoutMs) }
        : {}),
      ...(Number.isFinite(Number(options.peerTimeoutMs)) && Number(options.peerTimeoutMs) > 0
        ? { peerTimeoutMs: Number(options.peerTimeoutMs) }
        : {}),
      ...(Number.isFinite(Number(options.statsPollMs)) ? { statsPollMs: Number(options.statsPollMs) } : {}),
      ...(Number.isFinite(Number(options.maxFragmentBytes)) && Number(options.maxFragmentBytes) >= 64
        ? { maxFragmentBytes: Number(options.maxFragmentBytes) }
        : {}),
    };
    /** @type {Map<string, object>} */
    this.peers = new Map();
    /** @type {Set<(event: object) => void>} */
    this.handlers = new Set();
    this.closed = false;
    this.createdAt = new Date().toISOString();
    this.stats = {
      sends: 0,
      send_failures: 0,
      send_attempts: 0,
      send_switches: 0,
      start_failures: 0,
      bytes_sent: 0,
      // D14: frames refused because the chosen path was TURN and the payload was not metadata.
      turn_policy_refusals: 0,
    };
    // Send routing: one policy per peer, plans shared. `turnAvailable` starts from static config and
    // is raised the first time a peer resolves a TURN server, so a fleet with dynamic short-lived
    // credentials does not have to declare TURN twice.
    this.metrics = options.metrics ?? null;
    this.sendPlanCooldownMs =
      Number.isFinite(Number(options.sendPlanCooldownMs)) && Number(options.sendPlanCooldownMs) >= 0
        ? Number(options.sendPlanCooldownMs)
        : DEFAULT_SEND_PLAN_COOLDOWN_MS;
    this.sendPlans =
      Array.isArray(options.sendPlans) && options.sendPlans.length > 0
        ? options.sendPlans
        : deriveSendPlans({
            allowRelay: options.allowRelay !== false,
            preferP2p: options.preferP2p !== false,
          });
    this.turnAvailable = hasTurnServer(this.transportOptions.iceServers ?? []);
    /** @type {Map<string, object>} */
    this.sendPolicies = new Map();
  }

  /** The room this machine would use for a peer, without creating anything. */
  roomFor(peerMachineId) {
    return pairRoom(this.machineId, peerMachineId);
  }

  /** The role this machine would take for a peer, without creating anything. */
  roleFor(peerMachineId) {
    return pairRole(this.machineId, peerMachineId);
  }

  /**
   * Start the passive-side invite poll once. A verified accepted invite dials the sender through
   * `ensure()`, which is how the side with no outgoing task learns to join the deterministic room.
   * Idempotent; a pool without an invite client stays a pure active-side pool.
   */
  #ensureInviteListener() {
    if (this.inviteClient === null || this.inviteListenerStarted) return;
    this.inviteListenerStarted = true;
    this.inviteClient.start((invite) => {
      const from = invite?.from;
      if (typeof from === 'string' && from !== '' && from !== this.machineId) {
        void this.ensure(from).catch(() => {
          /* the pair failure is recorded on the peer record; a listener blip never throws */
        });
      }
    });
  }

  /** The per-peer send policy, created on first use and kept for the pool's lifetime. */
  #policyFor(peerMachineId) {
    const existing = this.sendPolicies.get(peerMachineId);
    if (existing !== undefined) return existing;
    // Counters only: `createTransportPool` would otherwise write a global pool-size gauge once per
    // peer, and the last peer would overwrite every other peer's numbers.
    const inc = this.metrics?.inc ?? this.metrics?.increment;
    const policyMetrics =
      typeof inc === 'function'
        ? {
            inc: (name, labels, value) => {
              try {
                inc(name, labels, value);
              } catch {
                /* metrics never decide a switch */
              }
            },
          }
        : null;
    const policy = createPeerSendPolicy({
      peer: peerMachineId,
      plans: this.sendPlans,
      cooldownMs: this.sendPlanCooldownMs,
      metrics: policyMetrics,
    });
    this.sendPolicies.set(peerMachineId, policy);
    return policy;
  }

  /** The plan a `send()` would use for this peer right now. */
  #activePlanFor(peerMachineId) {
    const policy = this.#policyFor(peerMachineId);
    if (policy?.ok === true) {
      const plan = typeof policy.activePlan === 'function' ? policy.activePlan() : null;
      if (plan !== null && plan !== undefined) return plan;
    }
    return this.sendPlans[0];
  }

  /** A relay-only plan is useless until this pool has seen a TURN server for any peer. */
  #planEligible(plan) {
    if (plan === null || plan === undefined) return false;
    if (plan.ice !== 'relay') return true;
    return this.turnAvailable === true;
  }

  /** Count one send attempt in the metrics registry without letting metrics decide a send. */
  #countSendRoute(plan, pathKind, result) {
    const increment = this.metrics?.inc ?? this.metrics?.increment;
    if (typeof increment !== 'function') return;
    try {
      increment('wm_transport_send_route_total', {
        plan: plan?.id ?? 'none',
        path: pathKind ?? 'unknown',
        result,
      });
    } catch {
      /* metrics never decide a send */
    }
  }

  /**
   * Start a pair if it is not already up, and return its transport.
   *
   * Concurrent callers share one start. A failed start is NOT cached: the next caller retries, which
   * is what makes "prepare at dispatch, retry at result time" work without a timer.
   *
   * @param {string} peerMachineId
   * @returns {Promise<object>} `{ok:true, transport, peer, role, room}` or `{ok:false, code, detail, peer}`
   */
  async ensure(peerMachineId) {
    if (this.closed)
      return { ok: false, code: WEBRTC_POOL_CODE.CLOSED, detail: 'pool is stopped', peer: peerMachineId };
    this.#ensureInviteListener();
    const role = pairRole(this.machineId, peerMachineId);
    if (role === null) {
      return {
        ok: false,
        code: peerMachineId === this.machineId ? WEBRTC_POOL_CODE.SELF_PEER : WEBRTC_POOL_CODE.BAD_CONFIG,
        detail:
          peerMachineId === this.machineId
            ? 'a peer cannot be this machine'
            : 'peerMachineId is empty or invalid',
        peer: peerMachineId ?? null,
      };
    }
    const current = this.peers.get(peerMachineId);
    if (current?.ok === true && current.transport !== null) {
      const wanted = this.#activePlanFor(peerMachineId);
      if (current.plan === wanted.id) {
        return {
          ok: true,
          transport: current.transport,
          peer: peerMachineId,
          role: current.role,
          room: current.room,
          plan: current.plan,
        };
      }
      // The policy moved to another plan (a failure switch or a cooldown probe). Reusing the old
      // transport would send over the path the policy just abandoned, and would report the wrong
      // `via`; rebuild on the requested plan instead.
      await this.closePeer(peerMachineId, 'plan-change', { keep: true });
    }
    if (current?.inflight instanceof Promise) return current.inflight;
    if (current === undefined && this.peers.size >= this.maxPeers) {
      return {
        ok: false,
        code: WEBRTC_POOL_CODE.NOT_READY,
        detail: `maxPeers=${this.maxPeers} reached; existing pairs keep working and this new pair was refused`,
        peer: peerMachineId,
      };
    }

    const record = {
      peer: peerMachineId,
      role,
      room: pairRoom(this.machineId, peerMachineId),
      transport: null,
      ok: null,
      inflight: null,
      last_error: null,
      last_started_at: null,
      last_used_at: null,
      plan: null,
      starts: 0,
      sends: 0,
      bytes_sent: 0,
      invite_id: null,
      invite_state: null,
      invite_reason: null,
    };
    this.peers.set(peerMachineId, record);
    record.inflight = this.#startPairWithRetry(record);
    const result = await record.inflight;
    record.inflight = null;
    return result;
  }

  /**
   * Start a pair without sending anything. Used by a dispatcher right after it hands a task to a
   * peer, so the peer's result path has a live transport to land on.
   *
   * @param {string} peerMachineId
   */
  async prepare(peerMachineId) {
    const ready = await this.ensure(peerMachineId);
    return ready.ok === true
      ? { ok: true, peer: peerMachineId, role: ready.role, room: ready.room }
      : { ok: false, code: ready.code, detail: ready.detail, peer: peerMachineId };
  }

  /**
   * Send one payload to one peer, starting the pair if needed.
   *
   * This is where the multi-path policy takes over a live send: the attempt starts on the policy's
   * active plan (`p2p` = LAN/P2P/TURN as ICE prefers, or `turn` = forced relay), and a path-level
   * failure retires that plan, hot-switches to the next one, rebuilds the pair and retries — all
   * inside this call. Frame-level errors do not switch, because every plan would fail them.
   *
   * @param {string} peerMachineId
   * @param {Buffer|string|Uint8Array} payload
   * @returns {Promise<{ok:boolean, peer:string, bytes?:number, fragments?:number, code?:string,
   *   detail?:string, via?:string, path_kind?:string|null, attempts?:number,
   *   tried?:Array<{plan:string, code:string}>, switched?:boolean}>}
   */
  async send(peerMachineId, payload) {
    const bytes = Buffer.isBuffer(payload)
      ? payload.length
      : payload instanceof Uint8Array
        ? payload.byteLength
        : typeof payload === 'string'
          ? Buffer.byteLength(payload, 'utf8')
          : Buffer.byteLength(JSON.stringify(payload ?? ''), 'utf8');
    if (this.closed) {
      this.stats.send_failures += 1;
      return {
        ok: false,
        peer: peerMachineId,
        code: WEBRTC_POOL_CODE.CLOSED,
        detail: 'pool is stopped',
        bytes,
        attempts: 0,
        tried: [],
      };
    }
    const policy = this.#policyFor(peerMachineId);
    const policyReady = policy?.ok === true;
    if (policyReady && typeof policy.maybeRecover === 'function') policy.maybeRecover();

    /** @type {Array<{plan:string, code:string}>} */
    const tried = [];
    let last = null;
    let sendAttempts = 0;
    let switchedPlan = false;
    const maxAttempts = this.sendPlans.length + 1;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const plan = this.#activePlanFor(peerMachineId);
      if (tried.some((entry) => entry.plan === plan.id)) break;
      if (!this.#planEligible(plan)) {
        tried.push({ plan: plan.id, code: SEND_POLICY_CODE.PLAN_UNAVAILABLE });
        // Keep the first real failure: "this plan needs TURN" is only the headline when no send
        // was attempted at all.
        if (last === null) {
          last = {
            code: SEND_POLICY_CODE.PLAN_UNAVAILABLE,
            detail: `plan ${plan.id} needs TURN servers and none are configured`,
            plan: plan.id,
          };
        }
        const next = policyReady ? policy.fail(plan.id) : { action: 'exhausted' };
        if (next.action !== 'switch') break;
        continue;
      }
      // Reaching a second usable plan is the hot switch itself.
      if (sendAttempts > 0) {
        switchedPlan = true;
        this.stats.send_switches += 1;
      }

      const ready = await this.ensure(peerMachineId);
      if (ready.ok !== true) {
        sendAttempts += 1;
        tried.push({ plan: plan.id, code: ready.code ?? WEBRTC_POOL_CODE.START_FAILED });
        last = { code: ready.code ?? WEBRTC_POOL_CODE.START_FAILED, detail: ready.detail ?? null, plan: plan.id };
        this.stats.send_attempts += 1;
        const retryable = isPathFailureCode(last.code) || last.code === SEND_POLICY_CODE.PLAN_UNAVAILABLE;
        if (!retryable) break;
        this.#countSendRoute(plan, null, 'start-failed');
        const next = policyReady ? policy.fail(plan.id) : { action: 'exhausted' };
        if (next.action !== 'switch') break;
        await this.closePeer(peerMachineId, 'switch', { keep: true });
        continue;
      }

      // D14: once ICE has settled, the chosen path decides what may travel. TURN carries control
      // metadata only, so a bulk frame is refused here — before sealing, before the wire, before
      // any byte is billed to the relay.
      const livePathKind = ready.transport?.diagnostics?.()?.path?.path_class ?? null;
      if (livePathKind === 'turn') {
        const verdict = assertTurnMetadata(payload);
        if (verdict.ok !== true) {
          this.stats.turn_policy_refusals += 1;
          return {
            ok: false,
            peer: peerMachineId,
            code: verdict.code,
            detail: verdict.detail ?? null,
            bytes,
            via: plan.id,
            path_kind: livePathKind,
            plan: plan.id,
            switched: switchedPlan,
            attempts: sendAttempts,
            tried,
          };
        }
      }

      sendAttempts += 1;
      this.stats.send_attempts += 1;
      let result;
      try {
        result = await ready.transport.send(peerMachineId, payload);
      } catch (error) {
        result = {
          ok: false,
          code: WEBRTC_POOL_CODE.SEND_FAILED,
          detail: error instanceof Error ? error.message : String(error),
        };
      }
      const record = this.peers.get(peerMachineId);
      this.stats.sends += 1;
      if (record !== undefined) {
        record.sends += 1;
        record.last_used_at = new Date().toISOString();
      }

      if (result?.ok === true) {
        this.stats.bytes_sent += bytes;
        if (record !== undefined) record.bytes_sent += bytes;
        const pathDiagnostics = ready.transport?.diagnostics?.()?.path ?? null;
        const pathKind = pathDiagnostics?.path_class ?? null;
        if (policyReady) policy.observe({ planId: plan.id, ok: true, rttMs: pathDiagnostics?.rtt_ms ?? null });
        this.#countSendRoute(plan, pathKind, 'ok');
        return {
          ok: true,
          peer: peerMachineId,
          bytes,
          fragments: result.fragments ?? null,
          via: plan.id,
          path_kind: pathKind,
          plan: plan.id,
          switched: switchedPlan,
          attempts: sendAttempts,
          tried,
        };
      }

      const code = result?.code ?? WEBRTC_POOL_CODE.SEND_FAILED;
      tried.push({ plan: plan.id, code });
      last = { code, detail: result?.detail ?? null, plan: plan.id };
      if (record !== undefined) record.last_error = { code, detail: last.detail };
      this.#countSendRoute(plan, null, 'fail');
      if (policyReady) policy.observe({ planId: plan.id, ok: false });

      // A transport that is no longer ready must not be reused: the next call should build a new
      // pair rather than send into a dead DataChannel forever. A frame error leaves it intact.
      const pathLevel = isPathFailureCode(code);
      if (pathLevel) await this.closePeer(peerMachineId, 'switch', { keep: true });
      if (!pathLevel) break;
      const next = policyReady ? policy.fail(plan.id) : { action: 'exhausted' };
      if (next.action !== 'switch') break;
    }

    this.stats.send_failures += 1;
    return {
      ok: false,
      peer: peerMachineId,
      code: last?.code ?? WEBRTC_POOL_CODE.SEND_FAILED,
      detail: last?.detail ?? null,
      bytes,
      attempts: sendAttempts,
      tried,
      via: tried.at(-1)?.plan ?? null,
      switched: switchedPlan,
    };
  }

  /**
   * Observe every frame from every current and future pair.
   *
   * Handler exceptions are contained: one tool's callback must not tear down the DataChannel or
   * starve the other handlers. The exception is recorded in the pair's `last_error` instead.
   *
   * @param {(event: {peer: string, payload: Buffer, transport: string, role: string, room: string}) => void} handler
   * @returns {() => void} Unsubscribe.
   */
  onMessage(handler) {
    if (typeof handler !== 'function') return () => {};
    this.handlers.add(handler);
    return () => this.handlers.delete(handler);
  }

  /**
   * Close one pair and remove it from the map.
   *
   * @param {string} peerMachineId
   * @param {string} [reason]
   * @param {{keep?: boolean}} [options] `keep` leaves a failed record in the map so the status tool
   *   still shows which plan failed and why; `ensure()` replaces it on the next start.
   */
  async closePeer(peerMachineId, reason = 'close', { keep = false } = {}) {
    const record = this.peers.get(peerMachineId);
    if (record === undefined) return { ok: true, peer: peerMachineId, closed: false };
    this.peers.delete(peerMachineId);
    const transport = record.transport;
    record.transport = null;
    record.ok = false;
    record.inflight = null;
    if (keep) this.peers.set(peerMachineId, record);
    if (transport !== null) {
      try {
        await transport.stop?.();
      } catch (error) {
        record.last_error = {
          code: WEBRTC_POOL_CODE.SEND_FAILED,
          detail: `stop failed (${reason}): ${error instanceof Error ? error.message : String(error)}`,
        };
      }
    }
    return { ok: true, peer: peerMachineId, closed: transport !== null };
  }

  /** Close every pair. Idempotent. */
  async stop() {
    if (this.closed) return { ok: true, peers: 0 };
    this.closed = true;
    try {
      this.inviteClient?.stop?.();
    } catch {
      /* listener teardown must not block pair teardown */
    }
    const peers = [...this.peers.keys()];
    await Promise.all(peers.map((peer) => this.closePeer(peer, 'pool-stop')));
    return { ok: true, peers: peers.length };
  }

  /** A diagnostics snapshot for one peer, or null. Every field is safe to serialise. */
  peerStatus(peerMachineId) {
    const record = this.peers.get(peerMachineId);
    if (record === undefined) return null;
    const diagnostics = record.transport?.diagnostics?.() ?? null;
    const policy = this.sendPolicies.get(peerMachineId) ?? null;
    return {
      peer: peerMachineId,
      role: record.role,
      room: record.room,
      ok: record.ok === true,
      state: diagnostics?.state ?? (record.inflight === null ? 'failed' : 'starting'),
      path: diagnostics?.path?.verdict ?? null,
      path_class: diagnostics?.path?.path_class ?? null,
      path_reason: diagnostics?.path?.reason ?? null,
      rtt_ms: diagnostics?.path?.rtt_ms ?? null,
      via: record.plan,
      send_policy: policy?.ok === true ? policy.snapshot() : null,
      secure: diagnostics?.secure?.state ?? null,
      provider_ready: diagnostics?.provider?.ready ?? null,
      signal_peer: diagnostics?.signal_peer ?? null,
      invite_state: record.invite_state,
      invite_reason: record.invite_reason,
      invite_id: record.invite_id,
      connect_ms: diagnostics?.signal?.timings?.connect_ms ?? null,
      join_ms: diagnostics?.signal?.timings?.join_ms ?? null,
      handshake_ms:
        typeof diagnostics?.started_at === 'number' && typeof diagnostics?.secure_at === 'number'
          ? Math.max(0, diagnostics.secure_at - diagnostics.started_at)
          : null,
      started_at: record.last_started_at,
      last_used_at: record.last_used_at,
      starts: record.starts,
      sends: record.sends,
      bytes_sent: record.bytes_sent,
      // A transport can fail after `start()` returned ok (ICE drops, provider closes). Keep the
      // record-level error, but fall back to the transport's own last_error so the real cause is
      // visible instead of collapsing to null.
      last_error: record.last_error ?? diagnostics?.last_error ?? null,
    };
  }

  /** A diagnostics snapshot for the whole pool. */
  diagnostics() {
    const peers = [...this.peers.keys()]
      .sort()
      .map((peer) => this.peerStatus(peer))
      .filter((entry) => entry !== null);
    const readyPeers = peers.filter((entry) => entry.ok === true && entry.state === 'ready').length;
    const failedPeers = peers.filter((entry) => entry.state === 'failed').length;
    const ready = !this.closed && peers.length > 0 && readyPeers === peers.length;
    const state = this.closed ? 'closed' : peers.length === 0 ? 'empty' : ready ? 'ready' : 'degraded';
    const policies = [...this.sendPolicies.values()].filter((policy) => policy?.ok === true);
    return {
      ok: !this.closed,
      ready,
      state,
      ready_peers: readyPeers,
      failed_peers: failedPeers,
      name: 'webrtc-v1-pool',
      machine_id: this.machineId,
      send_policy: {
        plans: this.sendPlans.map((plan) => ({ id: plan.id, kind: plan.kind, ice: plan.ice })),
        turn_available: this.turnAvailable === true,
        cooldown_ms: this.sendPlanCooldownMs,
        peers: policies.length,
        switches: policies.reduce((total, policy) => total + (policy.snapshot().switches ?? 0), 0),
      },
      signal_url: this.signalUrl === '' ? '' : redactSignalingUrl(this.signalUrl),
      // D14: what the relay is allowed to carry, so a status reader never has to guess.
      turn_policy: describeTurnPolicy(),
      signal_token: this.signalToken === '' ? null : '<redacted>',
      closed: this.closed,
      created_at: this.createdAt,
      max_peers: this.maxPeers === Number.MAX_SAFE_INTEGER ? null : this.maxPeers,
      peer_count: this.peers.size,
      peers,
      stats: { ...this.stats },
    };
  }

  /**
   * Start one pair, retrying only the failures that can clear on their own.
   *
   * `#startPair` already stops a half-built transport before returning a failure, so a retry starts
   * from a clean provider and a fresh room connection. `record.starts` is the attempt count the
   * status tool shows; `last_error.attempts` says how many were spent.
   *
   * @param {object} record
   * @returns {Promise<object>}
   */
  async #startPairWithRetry(record) {
    let last = null;
    for (let attempt = 1; attempt <= this.startAttempts; attempt += 1) {
      last = await this.#startPair(record);
      if (last.ok === true) {
        if (attempt > 1) record.last_error = null;
        return last;
      }
      const retryable = isRetryableStartCode(last.code);
      if (!retryable || attempt >= this.startAttempts) break;
      await sleep(this.retryBackoffMs * attempt);
    }
    if (last !== null && last.ok !== true) {
      last = {
        ...last,
        detail: `${last.detail ?? 'start failed'} (after ${Math.max(1, record.starts)} attempts)`,
        attempts: Math.max(1, record.starts),
      };
      record.last_error = {
        code: last.code,
        detail: last.detail,
        attempts: last.attempts,
      };
    }
    return last;
  }

  /**
   * Build and start one transport. Never throws; every failure becomes a named result.
   *
   * @param {object} record
   * @returns {Promise<object>}
   */
  async #startPair(record) {
    record.starts += 1;
    let key;
    try {
      const resolved = await this.resolvePeerKey(record.peer);
      key = typeof resolved?.key === 'string' && resolved.key !== '' ? resolved.key : null;
      if (key === null) {
        record.ok = false;
        record.last_error = {
          code: WEBRTC_POOL_CODE.PEER_KEY_MISSING,
          detail: resolved?.error ?? `no static_key for ${record.peer}`,
        };
        this.stats.start_failures += 1;
        return {
          ok: false,
          code: WEBRTC_POOL_CODE.PEER_KEY_MISSING,
          detail: record.last_error.detail,
          peer: record.peer,
        };
      }
    } catch (error) {
      record.ok = false;
      record.last_error = {
        code: WEBRTC_POOL_CODE.PEER_KEY_MISSING,
        detail: error instanceof Error ? error.message : String(error),
      };
      this.stats.start_failures += 1;
      return {
        ok: false,
        code: WEBRTC_POOL_CODE.PEER_KEY_MISSING,
        detail: record.last_error.detail,
        peer: record.peer,
      };
    }

    const peerKeys = new Map([[record.peer, key]]);
    let offerResult = null;
    if (this.inviteClient !== null) {
      offerResult = await this.inviteClient.offer(record.peer);
      if (offerResult?.ok !== true) {
        record.ok = false;
        record.invite_state = 'offered';
        record.invite_reason = offerResult?.detail ?? 'invite offer failed';
        record.last_error = {
          code: WEBRTC_POOL_CODE.INVITE_UNAVAILABLE,
          detail: record.invite_reason,
        };
        this.stats.start_failures += 1;
        return {
          ok: false,
          code: WEBRTC_POOL_CODE.INVITE_UNAVAILABLE,
          detail: record.invite_reason,
          peer: record.peer,
        };
      }
      record.invite_id = offerResult.invite?.id ?? null;
      record.invite_state = 'pending';
    }
    let perPeerIce = null;
    if (this.iceServersForPeer !== null) {
      try {
        // A TURN credential is short-lived, so the resolver is allowed to be async and to fetch
        // from the relay on every new pair build. A stale credential in a cached transport is a
        // reconnect that cannot allocate; this is the one place a fresh one is cheap.
        const candidate = await this.iceServersForPeer(record.peer);
        if (Array.isArray(candidate)) perPeerIce = candidate;
      } catch (error) {
        record.ok = false;
        record.last_error = {
          code: WEBRTC_POOL_CODE.START_FAILED,
          detail: `iceServersForPeer failed: ${error instanceof Error ? error.message : String(error)}`,
        };
        this.stats.start_failures += 1;
        return {
          ok: false,
          code: record.last_error.code,
          detail: record.last_error.detail,
          peer: record.peer,
        };
      }
    }
    const plan = this.#activePlanFor(record.peer);
    record.plan = plan.id;
    const baseIce =
      perPeerIce ?? (Array.isArray(this.transportOptions.iceServers) ? this.transportOptions.iceServers : []);
    if (hasTurnServer(baseIce)) this.turnAvailable = true;
    let planIce = perPeerIce;
    if (plan.ice === 'relay') {
      // A forced-relay transport with no TURN server cannot allocate; refusing by name lets the
      // caller switch back instead of waiting out a connect timeout.
      planIce = filterIceServersForPlan(baseIce, 'relay');
      if (planIce.length === 0) {
        record.ok = false;
        record.last_error = {
          code: SEND_POLICY_CODE.PLAN_UNAVAILABLE,
          detail: `plan ${plan.id} needs TURN servers and this peer resolved none`,
        };
        this.stats.start_failures += 1;
        return {
          ok: false,
          code: record.last_error.code,
          detail: record.last_error.detail,
          peer: record.peer,
          plan: plan.id,
        };
      }
    }
    const options = {
      ...this.transportOptions,
      ...(plan.transport ?? {}),
      ...(planIce === null ? {} : { iceServers: planIce }),
      role: record.role,
      room: record.room,
      peerId: this.machineId,
      peerMachineId: record.peer,
      ...(record.role === 'client' ? { peerPublicKey: key, peerKeys: null } : { peerKeys }),
    };
    let built;
    try {
      built = this.transportFactory(options);
    } catch (error) {
      record.ok = false;
      record.last_error = {
        code: WEBRTC_POOL_CODE.START_FAILED,
        detail: error instanceof Error ? error.message : String(error),
      };
      this.stats.start_failures += 1;
      return {
        ok: false,
        code: WEBRTC_POOL_CODE.START_FAILED,
        detail: record.last_error.detail,
        peer: record.peer,
      };
    }
    if (built?.ok !== true || built.transport === null || built.transport === undefined) {
      record.ok = false;
      record.last_error = {
        code: built?.code ?? WEBRTC_POOL_CODE.START_FAILED,
        detail: built?.detail ?? 'transport factory refused',
      };
      this.stats.start_failures += 1;
      return { ok: false, code: record.last_error.code, detail: record.last_error.detail, peer: record.peer };
    }

    const transport = built.transport;
    record.transport = transport;
    transport.onMessage((event) => {
      for (const handler of this.handlers) {
        try {
          handler({
            peer: record.peer,
            payload: event?.payload,
            transport: 'webrtc-v1',
            role: record.role,
            room: record.room,
          });
        } catch (error) {
          record.last_error = {
            code: WEBRTC_POOL_CODE.SEND_FAILED,
            detail: `message handler threw: ${error instanceof Error ? error.message : String(error)}`,
          };
        }
      }
    });

    const startPromise = transport.start();
    const invitePromise =
      this.inviteClient !== null && offerResult !== null
        ? this.inviteClient.waitAccepted(offerResult.invite.id, { timeoutMs: this.inviteAckTimeoutMs })
        : null;

    if (invitePromise !== null) {
      let inviteOutcome;
      try {
        inviteOutcome = await invitePromise;
      } catch (error) {
        inviteOutcome = { ok: false, code: RENDEZVOUS_CODE.RELAY_UNAVAILABLE, detail: error instanceof Error ? error.message : String(error) };
      }
      if (inviteOutcome?.ok !== true) {
        const declined = inviteOutcome?.code === RENDEZVOUS_CODE.DECLINED;
        const expired = inviteOutcome?.code === RENDEZVOUS_CODE.EXPIRED;
        if (declined || expired) {
          // Fast named refusal: do not wait out the 20 s peer timeout. Drain the concurrent start
          // so a provider process is not left running, then record the invite reason.
          record.invite_state = declined ? 'declined' : 'expired';
          record.invite_reason = inviteOutcome.reason ?? inviteOutcome.detail ?? null;
          record.ok = false;
          record.last_error = {
            code: declined ? WEBRTC_POOL_CODE.INVITE_DECLINED : WEBRTC_POOL_CODE.INVITE_EXPIRED,
            detail: record.invite_reason,
          };
          this.stats.start_failures += 1;
          await startPromise.catch(() => {});
          try {
            await transport.stop?.();
          } catch {
            /* the failure is already recorded */
          }
          record.transport = null;
          return {
            ok: false,
            code: record.last_error.code,
            detail: record.invite_reason,
            peer: record.peer,
          };
        }
        // WAIT_TIMEOUT / RELAY_UNAVAILABLE are not a peer refusal: keep the transport outcome as
        // the slow backstop instead of failing the pair on the probe alone.
        record.invite_state = 'pending';
        record.invite_reason = inviteOutcome?.detail ?? null;
      } else {
        record.invite_state = 'accepted';
      }
    }

    let started;
    try {
      started = await startPromise;
    } catch (error) {
      started = {
        ok: false,
        code: WEBRTC_POOL_CODE.START_FAILED,
        detail: error instanceof Error ? error.message : String(error),
      };
    }
    if (started?.ok !== true) {
      record.ok = false;
      record.last_error = {
        code: started?.code ?? WEBRTC_POOL_CODE.START_FAILED,
        detail: started?.detail ?? null,
      };
      this.stats.start_failures += 1;
      try {
        await transport.stop?.();
      } catch {
        /* the failure is already recorded */
      }
      record.transport = null;
      return { ok: false, code: record.last_error.code, detail: record.last_error.detail, peer: record.peer };
    }
    record.ok = true;
    record.last_started_at = new Date().toISOString();
    record.last_error = null;
    return { ok: true, transport, peer: record.peer, role: record.role, room: record.room, plan: plan.id };
  }
}

/**
 * Convenience constructor for callers that do not want the `new`-and-validate shape.
 *
 * @param {ConstructorParameters<typeof WebRtcTransportPool>[0]} options
 * @returns {{ok:true, pool:WebRtcTransportPool} | {ok:false, code:string, detail:string}}
 */
export function createWebRtcTransportPool(options = {}) {
  try {
    return { ok: true, pool: new WebRtcTransportPool(options) };
  } catch (error) {
    return {
      ok: false,
      code: error?.code ?? WEBRTC_POOL_CODE.BAD_CONFIG,
      detail: error instanceof Error ? error.message : String(error),
    };
  }
}
