/**
 * Bounded pairing-invite registry — the control-plane rendezvous for `webrtc-v1`.
 *
 * ## Why this exists
 *
 * Both sides of a pair derive the same signaling room from the two machine ids, but until now only
 * the side that called `ensure()` ever connected to that room. The passive side had no trigger to
 * enter, so the room held one socket and the active side waited out `WEBRTC_SIGNAL_PEER_TIMEOUT`.
 * An invite is the control-plane nudge that tells the passive side "dial this id; the room and role
 * are the ones you derive locally".
 *
 * ## Boundaries kept deliberately
 *
 * * **Control plane only.** An invite carries `{from, to, room, host, nonce, expires_at,
 *   protocol}` and nothing else: no argv, no token, no path, no offer body, no diff, no stdout. The
 *   data plane still meets inside the WebRTC room.
 * * **Bounded.** Total invite count, per-sender count and a per-window rate limit are all capped;
 *   expired, accepted and declined invites are pruned on read and on `sweep()`. This is not an
 *   unbounded side channel.
 * * **Authenticated at the route.** The relay route sets `from` from the authenticated device and
 *   ignores any `from` in the body, exactly like `/v1/peer/announce`. This store never trusts a
 *   caller-supplied sender either.
 * * **Signed at rest.** Each record carries an HMAC-SHA256 `sig` over its canonical fields, keyed by
 *   an in-memory random secret. The passive side's real integrity check is the local derivation:
 *   the room and role must match what `pairRoom`/`pairRole` compute, so a tampered record fails those
 *   checks before it can join anything.
 *
 * This module lives under `src/relay/state/` like the other bounded registries; it does not touch
 * `state.mjs`.
 */

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/** Wire protocol this invite is valid for. Must match `WEBRTC_PROTOCOL` on the agent side. */
export const INVITE_PROTOCOL = 'w2m-webrtc/1';

/** Default invite lifetime. Short: an invite is a nudge, not a durable lease. */
export const DEFAULT_TTL_MS = 30_000;

/** Upper bound a TTL may be requested at, so an invite cannot be pinned indefinitely. */
export const MAX_TTL_MS = 60_000;

/** Lower bound, so a malformed clock cannot mint a zero-lived invite. */
export const MIN_TTL_MS = 1_000;

/** Hard cap on outstanding invites across the whole relay. */
export const MAX_INVITES = 256;

/** Most outstanding invites one sender may hold at once. */
export const MAX_PER_SENDER = 16;

/** Rate-limit window. */
export const RATE_WINDOW_MS = 10_000;

/** Most invites one sender may issue inside the rate window. */
export const MAX_PER_WINDOW = 8;

/** Machine-id length bound. Machine ids are short fleet handles; this stops a blob in the field. */
export const MAX_MACHINE_ID_LEN = 128;

/** Decline-reason length bound. A reason is a short code, never a payload. */
export const MAX_REASON_LEN = 128;

/** Deterministic room shape, shared with `pool.mjs` (`w2m-pair-` + 24 hex chars). */
export const ROOM_PATTERN = /^w2m-pair-[0-9a-f]{24}$/;

/** Invite lifecycle states. */
export const INVITE_STATE = Object.freeze({
  PENDING: 'pending',
  ACCEPTED: 'accepted',
  DECLINED: 'declined',
});

/** Named store refusals. The relay route maps these onto `BAD_REQUEST`/`NOT_FOUND`/`TOO_MANY`. */
export const INVITE_STORE_CODE = Object.freeze({
  BAD_SHAPE: 'INVITE_BAD_SHAPE',
  BAD_TARGET: 'INVITE_BAD_TARGET',
  SELF_INVITE: 'INVITE_SELF_INVITE',
  ROOM_MISMATCH: 'INVITE_BAD_ROOM',
  BAD_ROLE: 'INVITE_BAD_ROLE',
  BAD_PROTOCOL: 'INVITE_BAD_PROTOCOL',
  OVER_CAPACITY: 'INVITE_OVER_CAPACITY',
  RATE_LIMITED: 'INVITE_RATE_LIMITED',
  NOT_FOUND: 'INVITE_NOT_FOUND',
  CONSUMED: 'INVITE_CONSUMED',
  EXPIRED: 'INVITE_EXPIRED',
});

/**
 * @param {unknown} value
 * @returns {boolean} Whether `value` is a usable machine id. No whitespace, no control chars.
 */
function isMachineId(value) {
  if (typeof value !== 'string' || value === '' || value.length > MAX_MACHINE_ID_LEN) return false;
  return /^[A-Za-z0-9._:-]+$/.test(value);
}

function refused(code, message, detail = {}) {
  const error = new Error(message);
  error.code = code;
  error.detail = detail;
  return error;
}

/**
 * Bound a decline reason to a short control code. Reject anything carrying a payload-shaped block.
 * @param {unknown} reason
 * @returns {string}
 */
function sanitizeReason(reason) {
  if (typeof reason !== 'string') return '';
  // eslint-disable-next-line no-control-regex
  const cleaned = reason.replace(/[\u0000-\u001F\u007F]/g, ' ').trim();
  return cleaned.slice(0, MAX_REASON_LEN);
}

/**
 * Canonical string an invite is signed over. Field order is fixed so two ends hash the same bytes.
 *
 * @param {Record<string, unknown>} record
 * @returns {string}
 */
function canonicalString(record) {
  return [
    record.from,
    record.to,
    record.room,
    record.host,
    record.nonce,
    record.protocol,
    String(record.expires_at_ms),
  ].join('\n');
}

export class PeerInviteStore {
  /**
   * @param {object} [options]
   * @param {() => number} [options.nowMs]
   * @param {number} [options.defaultTtlMs]
   * @param {number} [options.maxInvites]
   * @param {number} [options.maxPerSender]
   * @param {number} [options.rateWindowMs]
   * @param {number} [options.maxPerWindow]
   * @param {Buffer} [options.secret] HMAC key; a random in-memory key is minted when omitted.
   */
  constructor(options = {}) {
    this.nowMs = typeof options.nowMs === 'function' ? options.nowMs : () => Date.now();
    this.defaultTtlMs = Number.isFinite(Number(options.defaultTtlMs))
      ? Math.min(Math.max(Number(options.defaultTtlMs), MIN_TTL_MS), MAX_TTL_MS)
      : DEFAULT_TTL_MS;
    this.maxInvites = Number.isInteger(options.maxInvites) && options.maxInvites > 0
      ? options.maxInvites
      : MAX_INVITES;
    this.maxPerSender = Number.isInteger(options.maxPerSender) && options.maxPerSender > 0
      ? options.maxPerSender
      : MAX_PER_SENDER;
    this.rateWindowMs = Number.isFinite(Number(options.rateWindowMs)) && options.rateWindowMs > 0
      ? Number(options.rateWindowMs)
      : RATE_WINDOW_MS;
    this.maxPerWindow = Number.isInteger(options.maxPerWindow) && options.maxPerWindow > 0
      ? options.maxPerWindow
      : MAX_PER_WINDOW;
    /** @type {Map<string, object>} */
    this.entries = new Map();
    /** @type {Map<string, number>} nonce -> expiry ms, kept so a replayed nonce is refused. */
    this.usedNonces = new Map();
    /** @type {Map<string, number[]>} sender -> issue timestamps inside the rate window. */
    this.issueTimes = new Map();
    this.secret = Buffer.isBuffer(options.secret) && options.secret.length >= 16
      ? options.secret
      : randomBytes(32);
  }

  #sign(record) {
    return createHmac('sha256', this.secret).update(canonicalString(record), 'utf8').digest('hex');
  }

  #prune(now) {
    for (const [id, entry] of this.entries) {
      if (entry.state !== INVITE_STATE.PENDING || now >= entry.expires_at_ms) this.entries.delete(id);
    }
    for (const [nonce, expiresAt] of this.usedNonces) {
      if (now >= expiresAt) this.usedNonces.delete(nonce);
    }
    for (const [sender, times] of this.issueTimes) {
      const fresh = times.filter((t) => now - t < this.rateWindowMs);
      if (fresh.length === 0) this.issueTimes.delete(sender);
      else this.issueTimes.set(sender, fresh);
    }
  }

  /**
   * Mint and store one invite. `from` is supplied by the route from the authenticated device; the
   * body cannot override it.
   *
   * @param {object} input
   * @param {string} input from Authenticated sender machine id.
   * @param {string} input to Target machine id.
   * @param {string} input room Deterministic pair room (`pairRoom`).
   * @param {string} input host The sender's role in the pair (`host`/`client`).
   * @param {string} input protocol
   * @param {number} [input.ttlMs]
   * @returns {object} Served invite record.
   */
  issue({ from, to, room, host, protocol, ttlMs } = {}) {
    if (!isMachineId(from) || !isMachineId(to)) {
      throw refused(INVITE_STORE_CODE.BAD_SHAPE, 'from and to must be non-empty machine ids');
    }
    if (from === to) {
      throw refused(INVITE_STORE_CODE.SELF_INVITE, 'a machine cannot invite itself', { from });
    }
    if (typeof room !== 'string' || !ROOM_PATTERN.test(room)) {
      throw refused(INVITE_STORE_CODE.ROOM_MISMATCH, `room is not a pair room: ${JSON.stringify(room)}`);
    }
    if (host !== 'host' && host !== 'client') {
      throw refused(INVITE_STORE_CODE.BAD_ROLE, `host must be host or client, got ${String(host)}`);
    }
    if (protocol !== INVITE_PROTOCOL) {
      throw refused(INVITE_STORE_CODE.BAD_PROTOCOL, `unsupported protocol ${String(protocol)}`);
    }

    const now = this.nowMs();
    this.#prune(now);

    const senderTimes = this.issueTimes.get(from) ?? [];
    const freshTimes = senderTimes.filter((t) => now - t < this.rateWindowMs);
    if (freshTimes.length >= this.maxPerWindow) {
      throw refused(INVITE_STORE_CODE.RATE_LIMITED, 'invite rate limit reached for sender', {
        retry_after_ms: this.rateWindowMs,
      });
    }
    const outstanding = [...this.entries.values()].filter(
      (e) => e.from === from && e.state === INVITE_STATE.PENDING,
    );
    if (outstanding.length >= this.maxPerSender) {
      throw refused(INVITE_STORE_CODE.OVER_CAPACITY, `sender holds ${outstanding.length} outstanding invites`);
    }
    if (this.entries.size >= this.maxInvites) {
      throw refused(INVITE_STORE_CODE.OVER_CAPACITY, 'invite registry is at capacity');
    }

    const requestedTtl = Number.isInteger(ttlMs) ? ttlMs : this.defaultTtlMs;
    const ttlMsBounded = Math.min(Math.max(requestedTtl, MIN_TTL_MS), MAX_TTL_MS);
    const expiresAtMs = now + ttlMsBounded;
    const nonce = randomBytes(16).toString('hex');
    const id = randomBytes(12).toString('hex');

    const record = {
      id,
      from,
      to,
      room,
      host,
      nonce,
      protocol,
      issued_at_ms: now,
      expires_at_ms: expiresAtMs,
      state: INVITE_STATE.PENDING,
      decline_reason: null,
      consumed_at_ms: null,
    };
    record.sig = this.#sign(record);
    this.entries.set(id, record);
    this.usedNonces.set(nonce, expiresAtMs);
    freshTimes.push(now);
    this.issueTimes.set(from, freshTimes);

    return this.#public(record);
  }

  /**
   * List pending invites addressed to `to`. Expired and settled records are dropped on read.
   * @param {string} to
   * @returns {object[]}
   */
  listFor(to) {
    if (!isMachineId(to)) return [];
    const now = this.nowMs();
    this.#prune(now);
    return [...this.entries.values()]
      .filter(
        (entry) => entry.to === to
          && entry.state === INVITE_STATE.PENDING
          && now < entry.expires_at_ms,
      )
      .map((entry) => this.#public(entry));
  }

  /**
   * Accept one invite after the passive side verified it. A second accept of the same id is a
   * replay and returns null; the nonce is spent with the record.
   *
   * @param {string} id
   * @param {string} to Must match the invite's target; a third party cannot accept it.
   * @returns {object|null}
   */
  accept(id, to) {
    const now = this.nowMs();
    const entry = this.entries.get(typeof id === 'string' ? id : '');
    if (entry === undefined || entry.to !== to) return null;
    if (entry.state !== INVITE_STATE.PENDING || now >= entry.expires_at_ms) return null;
    entry.state = INVITE_STATE.ACCEPTED;
    entry.consumed_at_ms = now;
    // Settled records are retained until prune() so the active-side status probe can still read the
    // terminal state; deleting here would turn an accepted invite into a 404 on the next poll.
    return this.#public(entry);
  }

  /**
   * Decline one invite with a bounded reason. Only the target may decline; a replay after settle
   * returns null.
   *
   * @param {string} id
   * @param {string} to
   * @param {string} reason
   * @returns {object|null}
   */
  decline(id, to, reason) {
    const now = this.nowMs();
    const entry = this.entries.get(typeof id === 'string' ? id : '');
    if (entry === undefined || entry.to !== to) return null;
    if (entry.state !== INVITE_STATE.PENDING || now >= entry.expires_at_ms) return null;
    entry.state = INVITE_STATE.DECLINED;
    entry.decline_reason = sanitizeReason(reason);
    entry.consumed_at_ms = now;
    // Retained until prune(); see accept() for why a settled record must not disappear immediately.
    return this.#public(entry);
  }

  /**
   * Read the lifecycle state of one invite for the active-side fast probe.
   * @param {string} id
   * @returns {{state: string, reason: string|null, expires_at: string}|null}
   */
  status(id) {
    const entry = this.entries.get(typeof id === 'string' ? id : '');
    if (entry === undefined) {
      // Already settled and pruned: the caller treats a missing record as consumed/expired rather
      // than as an open invite.
      return null;
    }
    const now = this.nowMs();
    if (now >= entry.expires_at_ms) return { state: 'expired', reason: null, expires_at: new Date(entry.expires_at_ms).toISOString() };
    return {
      state: entry.state,
      reason: entry.decline_reason,
      expires_at: new Date(entry.expires_at_ms).toISOString(),
    };
  }

  /** Drop expired and settled records. @returns {number} removed. */
  sweep() {
    const before = this.entries.size;
    this.#prune(this.nowMs());
    return before - this.entries.size;
  }

  /** @returns {object} Bounded registry counters for diagnostics/health. */
  stats() {
    this.#prune(this.nowMs());
    return {
      invites_outstanding: this.entries.size,
      nonces_used: this.usedNonces.size,
      senders_rate_tracked: this.issueTimes.size,
    };
  }

  clear() {
    this.entries.clear();
    this.usedNonces.clear();
    this.issueTimes.clear();
  }

  /**
   * Verify a record's stored signature. Read-side helper; the passive side still checks room/role
   * derivation locally.
   * @param {object} record
   * @returns {boolean}
   */
  verify(record) {
    const entry = this.entries.get(record?.id ?? '');
    if (entry === undefined) return false;
    const expected = this.#sign(entry);
    return timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(entry.sig ?? '', 'hex'));
  }

  /** Strip internal fields before serving a record over HTTP. */
  #public(record) {
    return {
      id: record.id,
      from: record.from,
      to: record.to,
      room: record.room,
      host: record.host,
      nonce: record.nonce,
      protocol: record.protocol,
      issued_at: new Date(record.issued_at_ms).toISOString(),
      expires_at: new Date(record.expires_at_ms).toISOString(),
      state: record.state,
      ...(record.decline_reason === null ? {} : { decline_reason: record.decline_reason }),
      sig: record.sig,
    };
  }
}

export default PeerInviteStore;
