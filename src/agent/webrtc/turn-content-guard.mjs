/**
 * D14 — the TURN path may carry control metadata only.
 *
 * Direct P2P is dead across networks and TURN is the only path that still connects, so the relay
 * becomes attractive for bulk payloads (patches, artifacts, blobs, logs, screenshots). That is
 * exactly what the operator forbade: over TURN only commands, API/SDK metadata, state, counters,
 * hashes, error codes and machine identity may travel.
 *
 * The check runs on the *plaintext* payload inside the pool, after ICE has already told us the
 * chosen path is `turn`, and before the frame is sealed and sent:
 *   1. the frame must be JSON (a control message, not a binary blob);
 *   2. the frame must be <= 16 KiB (`MAX_CONTROL_BYTES`, same ceiling as the relay control plane);
 *   3. no data-plane field names and no embedded base64/hex bulk blocks.
 *
 * Sizes and durations stay in the caller; this module is pure so both the pool and tests agree.
 */
import { FORBIDDEN_DATA_KEYS, MAX_CONTROL_BYTES } from '../../util/redline-core.mjs';

export const TURN_GUARD_CODE = Object.freeze({
  /** Not JSON, or JSON that carries a data-plane field / embedded bulk block. */
  TURN_METADATA_ONLY: 'TURN_METADATA_ONLY',
  /** A control frame is still a control frame: 16 KiB is the hard ceiling. */
  TURN_FRAME_TOO_LARGE: 'TURN_FRAME_TOO_LARGE',
});

export const TURN_MAX_FRAME_BYTES = MAX_CONTROL_BYTES;

const BASE64_BLOCK = /(?:[A-Za-z0-9+/]{256,}={0,2})/;
const HEX_BLOCK = /(?:[0-9a-fA-F]{512,})/;
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR = /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/;

// `bytes` is a forbidden *key* for blobs but a legitimate *counter* in control frames; only the
// numeric form is allowed through.
const NUMERIC_COUNTER_KEYS = new Set(['bytes']);

function bytesOf(value) {
  if (Buffer.isBuffer(value)) return value.length;
  if (value instanceof Uint8Array) return value.byteLength;
  if (typeof value === 'string') return Buffer.byteLength(value, 'utf8');
  try {
    return Buffer.byteLength(JSON.stringify(value ?? ''), 'utf8');
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

function asObject(payload) {
  if (Buffer.isBuffer(payload) || payload instanceof Uint8Array) {
    const text = Buffer.from(payload).toString('utf8');
    try {
      return { ok: true, value: JSON.parse(text), text };
    } catch {
      return { ok: false, reason: 'not-json' };
    }
  }
  if (typeof payload === 'string') {
    try {
      return { ok: true, value: JSON.parse(payload), text: payload };
    } catch {
      return { ok: false, reason: 'not-json' };
    }
  }
  if (payload !== null && typeof payload === 'object') {
    let text;
    try {
      text = JSON.stringify(payload);
    } catch {
      return { ok: false, reason: 'not-serialisable' };
    }
    return { ok: true, value: payload, text };
  }
  return { ok: false, reason: 'not-json' };
}

function forbiddenPaths(value) {
  const hits = [];
  const walk = (node, path) => {
    if (node === null || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      node.forEach((entry, index) => walk(entry, `${path}[${index}]`));
      return;
    }
    for (const [key, child] of Object.entries(node)) {
      const keyPath = path === '' ? key : `${path}.${key}`;
      const lower = key.toLowerCase();
      const numericCounter = NUMERIC_COUNTER_KEYS.has(lower) && typeof child === 'number';
      if (FORBIDDEN_DATA_KEYS.includes(lower) && !numericCounter) hits.push(keyPath);
      walk(child, keyPath);
    }
  };
  walk(value, '');
  return hits;
}

/**
 * Decide whether one payload may cross the TURN relay.
 *
 * @param {Buffer|Uint8Array|string|object} payload
 * @param {{maxBytes?: number}} [options]
 * @returns {{ok: true, bytes: number} | {ok: false, code: string, detail: object}}
 */
export function assertTurnMetadata(payload, options = {}) {
  const maxBytes = Number.isInteger(options.maxBytes) && options.maxBytes > 0 ? options.maxBytes : TURN_MAX_FRAME_BYTES;
  const bytes = bytesOf(payload);
  if (bytes > maxBytes) {
    return {
      ok: false,
      code: TURN_GUARD_CODE.TURN_FRAME_TOO_LARGE,
      detail: { bytes, limit_bytes: maxBytes },
    };
  }
  const parsed = asObject(payload);
  if (parsed.ok !== true) {
    return { ok: false, code: TURN_GUARD_CODE.TURN_METADATA_ONLY, detail: { reason: parsed.reason, bytes } };
  }
  const value = parsed.value;
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, code: TURN_GUARD_CODE.TURN_METADATA_ONLY, detail: { reason: 'not-an-object', bytes } };
  }
  const fields = [...new Set(forbiddenPaths(value))];
  if (fields.length > 0) {
    return {
      ok: false,
      code: TURN_GUARD_CODE.TURN_METADATA_ONLY,
      detail: { reason: 'data-plane-field', fields: fields.slice(0, 8), bytes },
    };
  }
  const text = parsed.text;
  // Hex first: a hex digest is also valid base64 alphabet, and the more specific verdict is the
  // useful one when the operator reads the refusal.
  if (HEX_BLOCK.test(text)) {
    return { ok: false, code: TURN_GUARD_CODE.TURN_METADATA_ONLY, detail: { reason: 'hex-block', bytes } };
  }
  if (BASE64_BLOCK.test(text)) {
    return { ok: false, code: TURN_GUARD_CODE.TURN_METADATA_ONLY, detail: { reason: 'base64-block', bytes } };
  }
  if (CONTROL_CHAR.test(text)) {
    return { ok: false, code: TURN_GUARD_CODE.TURN_METADATA_ONLY, detail: { reason: 'control-characters', bytes } };
  }
  return { ok: true, bytes };
}

/** Stable description for status surfaces; never echoes payload content. */
export function describeTurnPolicy() {
  return {
    path: 'turn',
    max_frame_bytes: TURN_MAX_FRAME_BYTES,
    requires_json: true,
    forbidden_keys: FORBIDDEN_DATA_KEYS.slice(),
    numeric_counter_exceptions: [...NUMERIC_COUNTER_KEYS],
    on_violation: Object.values(TURN_GUARD_CODE),
  };
}
