/**
 * P1.5 encrypted relay media broker (in-memory only).
 *
 * The relay never sees a JPEG or a session key:
 *   - payloads are opaque ciphertext, size-capped to fit the relay frame budget;
 *   - one newest frame per session (latest-frame-wins), no history;
 *   - every entry expires; nothing is written to disk or logged.
 *
 * HTTP/agent wiring is a separate slice; this module is the safety contract.
 */
export const REMOTE_MEDIA_CODE = Object.freeze({
  OK: 'REMOTE_MEDIA_OK',
  BAD_SESSION: 'REMOTE_MEDIA_BAD_SESSION',
  BAD_PAYLOAD: 'REMOTE_MEDIA_BAD_PAYLOAD',
  TOO_LARGE: 'REMOTE_MEDIA_TOO_LARGE',
  NOT_FOUND: 'REMOTE_MEDIA_NOT_FOUND',
  EXPIRED: 'REMOTE_MEDIA_EXPIRED',
  TOO_MANY_SESSIONS: 'REMOTE_MEDIA_TOO_MANY_SESSIONS',
  DISABLED: 'REMOTE_MEDIA_DISABLED',
});

/**
 * The relay forwards opaque ciphertext and nothing else, so this cap is stated on the sealed
 * frame — AES-GCM IV and tag included. 100 KiB is the product's floor for a legible 540P still:
 * below roughly 60 KiB text stops being readable and the feature becomes a screenshot of a blur.
 */
export const DEFAULT_REMOTE_MEDIA_MAX_BYTES = 100 * 1024;
export const DEFAULT_REMOTE_MEDIA_TTL_MS = 15_000;
/** Hard ceiling on concurrent broker sessions; worst in-memory ciphertext ≈ 256 × 100 KiB. */
export const DEFAULT_REMOTE_MEDIA_MAX_SESSIONS = 256;

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * Disabled broker: the frame relay is off by default (design §3.7). No session map is instantiated and no frame can be
 * accepted or served; every mutating/reading call refuses with `REMOTE_MEDIA_DISABLED`, and `guard()` returns the 404
 * response shape the route layer sends. A 404 (not 403) reports the capability as absent rather than unauthorized.
 */
function disabledBroker({ maxBytes, ttlMs, maxSessions }) {
  const disabled = () => ({ ok: false, code: REMOTE_MEDIA_CODE.DISABLED });
  return {
    enabled: false,
    maxBytes,
    ttlMs,
    maxSessions,
    open: disabled,
    put: disabled,
    take: disabled,
    close() { /* no sessions exist to close */ },
    stats: () => ({ enabled: false, sessions: 0, maxBytes, ttlMs, maxSessions }),
    guard: () => ({
      status: 404,
      ok: false,
      error: { code: REMOTE_MEDIA_CODE.DISABLED, message: 'remote frame relay is disabled on this relay' },
    }),
  };
}

/**
 * @param {{maxBytes?: number, ttlMs?: number, maxSessions?: number, allowRemoteFrame?: boolean, now?: () => number}} [options]
 *   `allowRemoteFrame` defaults to `false`: the broker is a disabled facade that keeps no session state. When explicitly
 *   `true`, the in-memory broker keeps one newest frame per session under the byte, TTL and session-count caps.
 */
export function createRemoteMediaBroker(options = {}) {
  const enabled = options?.allowRemoteFrame === true;
  const maxBytes = Number.isInteger(options.maxBytes) ? options.maxBytes : DEFAULT_REMOTE_MEDIA_MAX_BYTES;
  const ttlMs = Number.isInteger(options.ttlMs) ? options.ttlMs : DEFAULT_REMOTE_MEDIA_TTL_MS;
  const maxSessions = Number.isInteger(options.maxSessions) && options.maxSessions > 0
    ? options.maxSessions
    : DEFAULT_REMOTE_MEDIA_MAX_SESSIONS;
  const now = typeof options.now === 'function' ? options.now : Date.now;

  if (!enabled) return disabledBroker({ maxBytes, ttlMs, maxSessions });

  const sessions = new Map();

  const prune = () => {
    const at = now();
    for (const [id, entry] of sessions) if (entry.expiresAt <= at) sessions.delete(id);
  };

  return {
    enabled: true,
    maxBytes,
    ttlMs,
    maxSessions,
    /** Open or refresh a session addressed to one target machine. */
    open(sessionId, targetMachineId) {
      if (typeof sessionId !== 'string' || sessionId === '' || typeof targetMachineId !== 'string' || targetMachineId === '') {
        return { ok: false, code: REMOTE_MEDIA_CODE.BAD_SESSION };
      }
      prune();
      if (sessions.size >= maxSessions) {
        return { ok: false, code: REMOTE_MEDIA_CODE.TOO_MANY_SESSIONS };
      }
      sessions.set(sessionId, { target: targetMachineId, frame: null, expiresAt: now() + ttlMs });
      return { ok: true, code: REMOTE_MEDIA_CODE.OK, session_id: sessionId, target: targetMachineId };
    },
    /** Store one opaque ciphertext frame (latest wins). */
    put(sessionId, targetMachineId, ciphertext, publicKey = null) {
      prune();
      const entry = sessions.get(sessionId);
      if (entry === undefined) return { ok: false, code: REMOTE_MEDIA_CODE.NOT_FOUND };
      if (entry.target !== targetMachineId) return { ok: false, code: REMOTE_MEDIA_CODE.BAD_SESSION };
      if (!(ciphertext instanceof Uint8Array) || ciphertext.byteLength === 0) return { ok: false, code: REMOTE_MEDIA_CODE.BAD_PAYLOAD };
      if (ciphertext.byteLength > maxBytes) return { ok: false, code: REMOTE_MEDIA_CODE.TOO_LARGE };
      entry.frame = { ciphertext: Buffer.from(ciphertext), bytes: ciphertext.byteLength, public_key: typeof publicKey === 'string' ? publicKey : null, at: now() };
      entry.expiresAt = now() + ttlMs;
      return { ok: true, code: REMOTE_MEDIA_CODE.OK, bytes: ciphertext.byteLength };
    },
    /** Read and consume the newest frame, or report why not. */
    take(sessionId, targetMachineId) {
      prune();
      const entry = sessions.get(sessionId);
      if (entry === undefined) return { ok: false, code: REMOTE_MEDIA_CODE.EXPIRED };
      if (entry.target !== targetMachineId) return { ok: false, code: REMOTE_MEDIA_CODE.BAD_SESSION };
      if (entry.frame === null) return { ok: false, code: REMOTE_MEDIA_CODE.NOT_FOUND };
      const frame = entry.frame;
      entry.frame = null;
      return { ok: true, code: REMOTE_MEDIA_CODE.OK, ...frame };
    },
    close(sessionId) { sessions.delete(sessionId); },
    stats() { prune(); return { enabled: true, sessions: sessions.size, maxBytes, ttlMs, maxSessions }; },
    guard: () => null,
  };
}

/** Validate the JSON body of a frame write without decoding the ciphertext. */
export function parseRemoteFrame(body) {
  if (!isObject(body)) return { ok: false, code: REMOTE_MEDIA_CODE.BAD_PAYLOAD };
  if (typeof body.session_id !== 'string' || body.session_id === '') return { ok: false, code: REMOTE_MEDIA_CODE.BAD_SESSION };
  if (typeof body.target !== 'string' || body.target === '') return { ok: false, code: REMOTE_MEDIA_CODE.BAD_SESSION };
  if (typeof body.ct !== 'string' || body.ct === '') return { ok: false, code: REMOTE_MEDIA_CODE.BAD_PAYLOAD };
  if (body.public_key !== undefined && (typeof body.public_key !== 'string' || Buffer.from(body.public_key, 'base64').length !== 32)) return { ok: false, code: REMOTE_MEDIA_CODE.BAD_PAYLOAD };
  let ciphertext;
  try { ciphertext = Buffer.from(body.ct, 'base64'); } catch { return { ok: false, code: REMOTE_MEDIA_CODE.BAD_PAYLOAD }; }
  return { ok: true, session_id: body.session_id, target: body.target, ciphertext, public_key: body.public_key ?? null };
}
