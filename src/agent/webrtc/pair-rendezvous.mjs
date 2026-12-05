/**
 * Control-plane rendezvous for `webrtc-v1`: invite the passive side into the deterministic pair
 * room, verify every field locally, and surface a fast named refusal when the peer declines.
 *
 * ## Why a separate module
 *
 * `pool.mjs` derives the room and role deterministically from the two ids, but until v3.9.3 only the
 * side that called `ensure()` ever connected to that room. This module carries the invite nudge:
 *
 *  1. the active side posts a bounded invite (`{from,to,room,host,nonce,expires_at,protocol}`) to the
 *     relay control plane;
 *  2. the passive side polls pending invites, verifies each one against the locally derived room and
 *     role, accepts only a verified invite, and then dials the peer through the pool;
 *  3. the active side probes the invite status so an explicit decline fails fast instead of waiting
 *     out the 20 s `peerTimeoutMs`.
 *
 * ## Redline boundary (R1 control metadata only)
 *
 * An invite carries no application bytes: no argv, token, path, diff, stdout, env or secret. The
 * keys below are the entire envelope. `validateInviteControlShape` re-checks that against the shared
 * `FORBIDDEN_DATA_KEYS` list and the 16 KiB control-plane cap. The data plane stays a direct P2P
 * channel; there is no relay fallback for bulk traffic.
 */

import { createHash } from 'node:crypto';

import { FORBIDDEN_DATA_KEYS, MAX_CONTROL_BYTES } from '../../util/redline-core.mjs';

/** Named rendezvous refusals. */
export const RENDEZVOUS_CODE = Object.freeze({
  BAD_SHAPE: 'WEBRTC_INVITE_BAD_SHAPE',
  NOT_FOR_SELF: 'WEBRTC_INVITE_NOT_FOR_SELF',
  SELF_INVITE: 'WEBRTC_INVITE_SELF',
  UNKNOWN_PEER: 'WEBRTC_INVITE_UNKNOWN_PEER',
  EXPIRED: 'WEBRTC_INVITE_EXPIRED',
  ROOM_MISMATCH: 'WEBRTC_INVITE_ROOM_MISMATCH',
  ROLE_MISMATCH: 'WEBRTC_INVITE_ROLE_MISMATCH',
  BAD_PROTOCOL: 'WEBRTC_INVITE_BAD_PROTOCOL',
  REPLAYED: 'WEBRTC_INVITE_REPLAYED',
  DECLINED: 'WEBRTC_INVITE_DECLINED',
  WAIT_TIMEOUT: 'WEBRTC_INVITE_WAIT_TIMEOUT',
  RELAY_UNAVAILABLE: 'WEBRTC_INVITE_RELAY_UNAVAILABLE',
});

/** Wire protocol, mirrored from `protocol.mjs` so this module has no agent-department cycle. */
export const RENDEZVOUS_PROTOCOL = 'w2m-webrtc/1';

const FORBIDDEN_SET = new Set(FORBIDDEN_DATA_KEYS.map((key) => key.toLowerCase()));

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Deterministic pair role, mirrored byte-for-byte from `pool.mjs`.
 * @param {string} a
 * @param {string} b
 * @returns {'host'|'client'|null}
 */
export function localPairRole(a, b) {
  if (typeof a !== 'string' || a === '' || typeof b !== 'string' || b === '' || a === b) return null;
  return a < b ? 'host' : 'client';
}

/**
 * Deterministic pair room, mirrored byte-for-byte from `pool.mjs`.
 * @param {string} a
 * @param {string} b
 * @returns {string|null}
 */
export function localPairRoom(a, b) {
  if (typeof a !== 'string' || a === '' || typeof b !== 'string' || b === '' || a === b) return null;
  const [first, second] = a < b ? [a, b] : [b, a];
  const digest = createHash('sha256').update(`${first}\u0000${second}`, 'utf8').digest('hex');
  return `w2m-pair-${digest.slice(0, 24)}`;
}

/**
 * Walk an invite envelope and return any forbidden data-plane key names it carries.
 * @param {unknown} value
 * @param {string} [path]
 * @returns {string[]}
 */
export function forbiddenKeysIn(value, path = '') {
  const hits = [];
  if (!isRecord(value)) return hits;
  for (const [key, child] of Object.entries(value)) {
    const keyPath = path === '' ? key : `${path}.${key}`;
    if (FORBIDDEN_SET.has(key.toLowerCase())) hits.push(keyPath);
    hits.push(...forbiddenKeysIn(child, keyPath));
  }
  return hits;
}

/**
 * R1 check for an invite envelope: no forbidden data-plane key, and within the 16 KiB control cap.
 * @param {object} invite
 * @returns {{ok: true} | {ok: false, code: string, detail: object}}
 */
export function validateInviteControlShape(invite) {
  if (!isRecord(invite)) return { ok: false, code: RENDEZVOUS_CODE.BAD_SHAPE, detail: { reason: 'not an object' } };
  const bytes = Buffer.byteLength(JSON.stringify(invite), 'utf8');
  if (bytes > MAX_CONTROL_BYTES) {
    return {
      ok: false,
      code: RENDEZVOUS_CODE.BAD_SHAPE,
      detail: { reason: 'control envelope too large', bytes, limit_bytes: MAX_CONTROL_BYTES },
    };
  }
  const forbidden = forbiddenKeysIn(invite);
  if (forbidden.length > 0) {
    return { ok: false, code: RENDEZVOUS_CODE.BAD_SHAPE, detail: { reason: 'data-plane key in control envelope', keys: forbidden.slice(0, 8) } };
  }
  return { ok: true };
}

/**
 * Normalize a known-peer source: a Set/array of ids, a predicate, or null (accept all — tests only).
 * @param {unknown} knownPeers
 * @returns {(id: string) => boolean}
 */
function toKnownPredicate(knownPeers) {
  if (typeof knownPeers === 'function') return knownPeers;
  if (knownPeers instanceof Set) return (id) => knownPeers.has(id);
  if (Array.isArray(knownPeers)) {
    const set = new Set(knownPeers);
    return (id) => set.has(id);
  }
  return () => true;
}

/**
 * Verify one invite against local derivation. Every check is named; a failure never joins a room.
 *
 * @param {object} invite
 * @param {object} options
 * @param {string} options.selfId This machine's id.
 * @param {Iterable<string>|Set<string>|((id: string) => boolean)} [options.knownPeers]
 * @param {() => number} [options.now]
 * @returns {{ok: true, invite: object} | {ok: false, code: string, detail: string}}
 */
export function verifyInvite(invite, { selfId, knownPeers = null, now = Date.now } = {}) {
  const shape = validateInviteControlShape(invite);
  if (shape.ok !== true) return { ok: false, code: shape.code, detail: shape.detail.reason };

  if (typeof invite.id !== 'string' || invite.id === '') {
    return { ok: false, code: RENDEZVOUS_CODE.BAD_SHAPE, detail: 'invite.id is required' };
  }
  if (typeof invite.from !== 'string' || invite.from === '') {
    return { ok: false, code: RENDEZVOUS_CODE.BAD_SHAPE, detail: 'invite.from is required' };
  }
  if (invite.to !== selfId) {
    return { ok: false, code: RENDEZVOUS_CODE.NOT_FOR_SELF, detail: `invite is addressed to ${String(invite.to)}` };
  }
  if (invite.from === selfId) {
    return { ok: false, code: RENDEZVOUS_CODE.SELF_INVITE, detail: 'an invite from this machine to itself is invalid' };
  }
  const isKnown = toKnownPredicate(knownPeers);
  if (isKnown(invite.from) !== true) {
    return { ok: false, code: RENDEZVOUS_CODE.UNKNOWN_PEER, detail: `${invite.from} is not a known fleet peer` };
  }
  if (invite.protocol !== RENDEZVOUS_PROTOCOL) {
    return {
      ok: false,
      code: RENDEZVOUS_CODE.BAD_PROTOCOL,
      detail: `unsupported protocol ${String(invite.protocol)}`,
    };
  }
  const expiresAtMs = typeof invite.expires_at === 'string' ? Date.parse(invite.expires_at) : NaN;
  if (!Number.isFinite(expiresAtMs) || now() >= expiresAtMs) {
    return { ok: false, code: RENDEZVOUS_CODE.EXPIRED, detail: 'invite has expired' };
  }
  const expectedRoom = localPairRoom(selfId, invite.from);
  if (invite.room !== expectedRoom) {
    return {
      ok: false,
      code: RENDEZVOUS_CODE.ROOM_MISMATCH,
      detail: `room ${String(invite.room)} does not match derived ${String(expectedRoom)}`,
    };
  }
  const localRole = localPairRole(selfId, invite.from);
  const senderRole = localPairRole(invite.from, selfId);
  if (localRole === null || senderRole === null || invite.host !== senderRole) {
    return {
      ok: false,
      code: RENDEZVOUS_CODE.ROLE_MISMATCH,
      detail: `host ${String(invite.host)} does not match derived role ${String(senderRole)}`,
    };
  }
  return { ok: true, invite: { ...invite, local_role: localRole } };
}

/** Read a relay `{ok, json, error}` envelope. */
function envelopePayload(answer) {
  if (isRecord(answer) && answer.ok === false) {
    return { ok: false, error: answer.error ?? `relay status ${answer.status ?? '?'}` };
  }
  const json = isRecord(answer) ? answer.json ?? answer : answer;
  return { ok: true, json };
}

/**
 * Client-side rendezvous against the relay invite routes.
 *
 * @param {object} options
 * @param {string} options.machineId
 * @param {(path: string) => Promise<object>} options.getJson
 * @param {(path: string, body: object) => Promise<object>} options.postJson
 * @param {Iterable<string>|Set<string>|((id: string) => boolean)} [options.knownPeers]
 * @param {() => number} [options.now]
 * @param {(ms: number) => Promise<void>} [options.sleep]
 * @param {number} [options.pollIntervalMs]
 * @param {number} [options.ttlMs]
 */
export function createInviteClient({
  machineId,
  getJson,
  postJson,
  knownPeers = null,
  now = Date.now,
  sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); }),
  pollIntervalMs = 5_000,
  ttlMs = 30_000,
} = {}) {
  if (typeof machineId !== 'string' || machineId === '') {
    throw new TypeError('createInviteClient: machineId is required');
  }
  if (typeof getJson !== 'function' || typeof postJson !== 'function') {
    throw new TypeError('createInviteClient: getJson and postJson are required');
  }
  let pollTimer = null;
  let stopped = false;

  /**
   * Post one invite for a peer. The room/role are derived locally; the relay only records them.
   * @param {string} peerMachineId
   */
  async function offer(peerMachineId) {
    const room = localPairRoom(machineId, peerMachineId);
    const host = localPairRole(machineId, peerMachineId);
    if (room === null || host === null) {
      return { ok: false, code: RENDEZVOUS_CODE.BAD_SHAPE, detail: 'peer id is invalid', peer: peerMachineId };
    }
    try {
      const answer = await postJson('/v1/peer/invite', {
        to: peerMachineId,
        room,
        host,
        protocol: RENDEZVOUS_PROTOCOL,
        ttl_ms: ttlMs,
      });
      const payload = envelopePayload(answer);
      if (payload.ok !== true) {
        return { ok: false, code: RENDEZVOUS_CODE.RELAY_UNAVAILABLE, detail: String(payload.error), peer: peerMachineId };
      }
      const invite = payload.json?.invite ?? null;
      if (!isRecord(invite)) {
        return { ok: false, code: RENDEZVOUS_CODE.BAD_SHAPE, detail: 'relay returned no invite record', peer: peerMachineId };
      }
      return { ok: true, invite, peer: peerMachineId };
    } catch (error) {
      return {
        ok: false,
        code: RENDEZVOUS_CODE.RELAY_UNAVAILABLE,
        detail: error instanceof Error ? error.message : String(error),
        peer: peerMachineId,
      };
    }
  }

  /**
   * Pull pending invites, verify each, accept the verified ones and decline the rest.
   * @returns {Promise<{accepted: object[], declined: object[]}>}
   */
  async function pollOnce() {
    const accepted = [];
    const declined = [];
    let answer;
    try {
      answer = await getJson('/v1/peer/invites');
    } catch (error) {
      return {
        accepted,
        declined,
        error: { code: RENDEZVOUS_CODE.RELAY_UNAVAILABLE, detail: error instanceof Error ? error.message : String(error) },
      };
    }
    const payload = envelopePayload(answer);
    if (payload.ok !== true) return { accepted, declined, error: { code: RENDEZVOUS_CODE.RELAY_UNAVAILABLE, detail: String(payload.error) } };
    const invites = Array.isArray(payload.json?.invites) ? payload.json.invites : [];
    for (const invite of invites) {
      const verified = verifyInvite(invite, { selfId: machineId, knownPeers, now });
      if (verified.ok === true) {
        try {
          await postJson(`/v1/peer/invite/${encodeURIComponent(invite.id)}/accept`, {});
          accepted.push(verified.invite);
        } catch (error) {
          declined.push({ invite, code: RENDEZVOUS_CODE.RELAY_UNAVAILABLE, detail: error instanceof Error ? error.message : String(error) });
        }
      } else {
        try {
          await postJson(`/v1/peer/invite/${encodeURIComponent(invite.id)}/decline`, { reason: verified.code });
        } catch {
          /* decline is best-effort; the verification refusal is already recorded below */
        }
        declined.push({ invite, code: verified.code, detail: verified.detail });
      }
    }
    return { accepted, declined };
  }

  /**
   * Probe one invite until it is accepted, declined or expired. A decline resolves fast; the
   * timeout here is the slow backstop, not the main path.
   *
   * @param {string} inviteId
   * @param {{timeoutMs?: number, intervalMs?: number}} [options]
   */
  async function waitAccepted(inviteId, { timeoutMs = 5_000, intervalMs = 250 } = {}) {
    const deadline = now() + timeoutMs;
    for (;;) {
      let answer;
      try {
        answer = await getJson(`/v1/peer/invite/${encodeURIComponent(inviteId)}/status`);
      } catch (error) {
        return {
          ok: false,
          code: RENDEZVOUS_CODE.RELAY_UNAVAILABLE,
          detail: error instanceof Error ? error.message : String(error),
        };
      }
      const payload = envelopePayload(answer);
      if (payload.ok !== true) {
        return { ok: false, code: RENDEZVOUS_CODE.RELAY_UNAVAILABLE, detail: String(payload.error) };
      }
      const status = payload.json?.invite ?? payload.json ?? null;
      if (isRecord(status)) {
        if (status.state === 'accepted') return { ok: true, invite: status };
        if (status.state === 'declined') {
          return {
            ok: false,
            code: RENDEZVOUS_CODE.DECLINED,
            detail: status.reason ?? 'peer declined the invite',
            reason: status.reason ?? null,
          };
        }
        if (status.state === 'expired') return { ok: false, code: RENDEZVOUS_CODE.EXPIRED, detail: 'invite expired' };
      }
      if (now() >= deadline) {
        return { ok: false, code: RENDEZVOUS_CODE.WAIT_TIMEOUT, detail: `no invite resolution within ${timeoutMs} ms` };
      }
      await sleep(intervalMs);
    }
  }

  /**
   * Start the passive-side poll loop. Each verified invite is handed to `onInvite`.
   * @param {(invite: object) => void} onInvite
   */
  function start(onInvite) {
    if (stopped) return;
    if (typeof onInvite !== 'function') return;
    pollTimer = setInterval(() => {
      void pollOnce().then(({ accepted }) => {
        for (const invite of accepted) onInvite(invite);
      }).catch(() => { /* a poll blip must not tear down the pool */ });
    }, pollIntervalMs);
    pollTimer.unref?.();
  }

  function stop() {
    stopped = true;
    if (pollTimer !== null) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  return { offer, pollOnce, waitAccepted, start, stop, machineId };
}

export default createInviteClient;
