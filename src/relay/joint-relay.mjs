/**
 * Relay-side domain for `w2m.joint.relay/1`.
 *
 * HTTP is intentionally not here: the server owns status codes, this owns what a frame means. Every
 * mutation is authorised twice -- the device token identifies the machine, and the frame signature
 * proves the machine held its registered key when it wrote the frame. A frame is never appended on
 * the strength of the token alone.
 */
import {
  JOINT_RELAY_FRAME_TYPES,
  JOINT_RELAY_MAX_FRAME_BYTES,
  validateRelayFrame,
  verifyRelayFrame,
} from '../util/joint-frame.mjs';
import { JOINT_READ_DEFAULT_FRAMES, JOINT_READ_MAX_FRAMES } from './joint-store.mjs';

export const JOINT_RELAY_MIN_PLUGIN_VERSION = '3.9.10';

function versionParts(value) {
  if (typeof value !== 'string') return null;
  const match = value.trim().match(/^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/);
  return match === null ? null : match.slice(1, 4).map(Number);
}

function versionAtLeast(actual, minimum = JOINT_RELAY_MIN_PLUGIN_VERSION) {
  const left = versionParts(actual);
  const right = versionParts(minimum);
  if (left === null || right === null) return false;
  for (let index = 0; index < 3; index += 1) {
    if (left[index] !== right[index]) return left[index] > right[index];
  }
  return true;
}

function peerCapability(device) {
  const cap = device?.caps?.joint_relay;
  return isObject(cap)
    && cap.v === 1
    && Array.isArray(cap.transports)
    && cap.transports.includes('relay-control')
    && Array.isArray(cap.content_planes)
    && cap.content_planes.includes('git')
    && Array.isArray(cap.frame_types)
    && JOINT_RELAY_FRAME_TYPES.every((type) => cap.frame_types.includes(type))
    && versionAtLeast(device?.caps?.plugin_version);
}

function failure(code, detail = {}) {
  return { ok: false, code, detail };
}

function ok(value = {}) {
  return { ok: true, ...value };
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function participantIds(round) {
  return Array.isArray(round?.participants)
    ? round.participants.map((entry) => entry?.machine_id).filter((id) => typeof id === 'string')
    : [];
}

/**
 * Validate a frame and its signature for one authenticated device. Kept separate so the route can
 * answer 401 (no key), 403 (wrong signer) and 400 (shape) distinctly.
 */
export function authenticateFrame(frame, device, { now = Date.now() } = {}) {
  if (!isObject(frame)) return failure('JOINT_RELAY_FRAME_INVALID', { field: 'frame' });
  if (!isObject(device) || typeof device.machine_id !== 'string') {
    return failure('JOINT_RELAY_DEVICE_REQUIRED', {});
  }
  const checked = validateRelayFrame(frame, { maxFrameBytes: JOINT_RELAY_MAX_FRAME_BYTES });
  if (checked.ok !== true) return checked;
  if (frame.from !== device.machine_id) {
    return failure('JOINT_RELAY_SIGNER_MISMATCH', { expected: device.machine_id, got: frame.from });
  }
  if (typeof device.public_key !== 'string' || device.public_key === '') {
    return failure('JOINT_RELAY_KEY_UNREGISTERED', { machine_id: device.machine_id });
  }
  if (!verifyRelayFrame(frame, device.public_key)) {
    return failure('JOINT_RELAY_SIGNATURE_INVALID', { machine_id: device.machine_id });
  }
  if (frame.ts + frame.ttl_ms < now) return failure('JOINT_RELAY_TTL_EXPIRED', {});
  return { ok: true };
}

export class JointRelay {
  /**
   * @param {{store: import('./joint-store.mjs').JointStore, now?: () => number}} options
   */
  constructor({ store, now = Date.now, relayId = null, resolveDevice = null }) {
    if (!store) throw new Error('JointRelay requires a store');
    this.store = store;
    this._now = now;
    this.relayId = relayId;
    this._resolveDevice = typeof resolveDevice === 'function' ? resolveDevice : () => null;
  }

  open({ frame, device }) {
    const auth = authenticateFrame(frame, device, { now: this._now() });
    if (auth.ok !== true) return auth;
    if (frame.type !== 'round_open') return failure('JOINT_RELAY_ROUND_OPEN_REQUIRED', { got: frame.type });
    const ids = participantIds({ participants: frame.body.participants });
    if (!ids.includes(frame.from)) return failure('JOINT_RELAY_NOT_PARTICIPANT', { machine_id: frame.from });
    if (this.relayId === null || frame.body.relay_id !== this.relayId) {
      return failure('JOINT_RELAY_TRANSPORT_MISMATCH', { field: 'relay_id' });
    }
    const participants = ids.map((machineId) => this._resolveDevice(machineId));
    const missingKeys = ids.filter((machineId, index) => (
      typeof participants[index]?.public_key !== 'string' || participants[index].public_key === ''
    ));
    if (missingKeys.length > 0) {
      return failure('JOINT_RELAY_KEY_UNREGISTERED', { machine_ids: missingKeys });
    }
    const unsupported = ids.filter((machineId, index) => (
      participants[index] === null
      || participants[index] === undefined
      || (participants[index].fleet_id ?? null) !== (device.fleet_id ?? null)
      || !peerCapability(participants[index])
    ));
    if (unsupported.length > 0) {
      return failure('JOINT_RELAY_PEER_UNSUPPORTED', { machine_ids: unsupported });
    }
    const created = this.store.createRound(frame);
    if (created.ok !== true) return created;
    return ok({
      round_id: frame.round_id,
      offset: created.offset,
      offset_base: created.offset_base ?? null,
      head_offset: created.head_offset ?? created.offset,
      head_sha256: created.head_sha256,
      participants: frame.body.participants,
    });
  }

  append({ roundId, frame, device }) {
    const auth = authenticateFrame(frame, device, { now: this._now() });
    if (auth.ok !== true) return auth;
    if (frame.round_id !== roundId) {
      return failure('JOINT_RELAY_ROUND_MISMATCH', { expected: roundId, got: frame.round_id });
    }
    const round = this.store.loadRound(roundId);
    if (round === null) return failure('JOINT_RELAY_ROUND_NOT_FOUND', { round_id: roundId });
    if (round.state !== 'open') return failure('JOINT_RELAY_ROUND_CLOSED', { round_id: roundId });
    if (!participantIds(round).includes(frame.from)) {
      return failure('JOINT_RELAY_NOT_PARTICIPANT', { machine_id: frame.from });
    }
    if (frame.type === 'round_open') return failure('JOINT_RELAY_ROUND_EXISTS', { round_id: roundId });
    const appended = this.store.appendFrame(frame);
    if (appended.ok !== true) return appended;
    // A close frame is the round's terminal control state. It is stored after the append so a
    // failed append can never leave a closed round with no close frame.
    if (frame.type === 'close') {
      this.store.closeRound(roundId, { status: frame.body.status });
    }
    return ok({
      round_id: roundId,
      offset: appended.offset,
      offset_base: appended.offset_base ?? null,
      head_offset: appended.head_offset ?? appended.offset,
      duplicate: appended.duplicate === true,
      head_sha256: appended.head_sha256,
    });
  }

  /**
   * Page through a round. `since` is exclusive and expressed in the round's own offset base;
   * `afterOffset` is the pre-3.9.7 name for the same watermark and is still accepted so a client
   * that has not upgraded keeps reading a legacy 0-based round.
   */
  read({ roundId, since = null, afterOffset = null, limit = JOINT_READ_DEFAULT_FRAMES, device }) {
    const round = this.store.loadRound(roundId);
    if (round === null) return failure('JOINT_RELAY_ROUND_NOT_FOUND', { round_id: roundId });
    if (!participantIds(round).includes(device?.machine_id)) {
      return failure('JOINT_RELAY_NOT_PARTICIPANT', { machine_id: device?.machine_id ?? null });
    }
    return { ...this.store.readFrames(roundId, { since, afterOffset, limit }), ...this.memberKeys(round) };
  }

  /**
   * v3.9.8: the participants' registered public keys travel with every read/head response, so a
   * receiver can verify each frame against its AUTHOR's key instead of trusting the relay's store
   * result. The keys are the ones registered at device enrolment -- the same source the relay itself
   * verifies writes against -- so this detects a relay that rewrites stored frames. A relay that
   * substitutes the key list itself is out of scope here; pinning keys out of band stays possible.
   */
  memberKeys(round) {
    const keys = participantIds(round)
      .map((machineId) => ({ device_id: machineId, public_key: this._resolveDevice(machineId)?.public_key ?? null }))
      .filter((entry) => typeof entry.public_key === 'string' && entry.public_key !== '');
    return keys.length > 0 ? { member_keys: keys } : {};
  }

  head({ roundId, device }) {
    const round = this.store.loadRound(roundId);
    if (round === null) return failure('JOINT_RELAY_ROUND_NOT_FOUND', { round_id: roundId });
    if (!participantIds(round).includes(device?.machine_id)) {
      return failure('JOINT_RELAY_NOT_PARTICIPANT', { machine_id: device?.machine_id ?? null });
    }
    return { ...this.store.head(roundId), ...this.memberKeys(round) };
  }

  list({ device }) {
    const rounds = this.store.listRounds();
    const visible = rounds.filter((round) => participantIds(round).includes(device?.machine_id));
    return ok({ rounds: visible });
  }

  ack({ roundId, device, offset, frameSha256 = null, reportId = null }) {
    const round = this.store.loadRound(roundId);
    if (round === null) return failure('JOINT_RELAY_ROUND_NOT_FOUND', { round_id: roundId });
    if (!participantIds(round).includes(device?.machine_id)) {
      return failure('JOINT_RELAY_NOT_PARTICIPANT', { machine_id: device?.machine_id ?? null });
    }
    return this.store.recordAck(roundId, device.machine_id, { offset, frameSha256, reportId });
  }

  acks({ roundId, device }) {
    const round = this.store.loadRound(roundId);
    if (round === null) return failure('JOINT_RELAY_ROUND_NOT_FOUND', { round_id: roundId });
    if (!participantIds(round).includes(device?.machine_id)) {
      return failure('JOINT_RELAY_NOT_PARTICIPANT', { machine_id: device?.machine_id ?? null });
    }
    return this.store.listAcks(roundId);
  }

  /**
   * Return only the terminal/merge control metadata. This is deliberately not a general frame
   * search: `/results` is what an executor asks when it needs "did the plan merge", not a way to
   * enumerate the round.
   */
  results({ roundId, device }) {
    const round = this.store.loadRound(roundId);
    if (round === null) return failure('JOINT_RELAY_ROUND_NOT_FOUND', { round_id: roundId });
    if (!participantIds(round).includes(device?.machine_id)) {
      return failure('JOINT_RELAY_NOT_PARTICIPANT', { machine_id: device?.machine_id ?? null });
    }
    const collected = [];
    let since = null;
    let last = null;
    for (let page = 0; page < 64; page += 1) {
      const read = this.store.readFrames(roundId, { since, limit: JOINT_READ_MAX_FRAMES });
      if (read.ok !== true) return read;
      last = read;
      collected.push(...read.frames);
      if (read.has_more !== true) break;
      const previous = since === null ? read.offset_base - 1 : since;
      if (read.next_offset <= previous) {
        return failure('JOINT_RELAY_HISTORY_GAP', { round_id: roundId, since: previous, next_offset: read.next_offset });
      }
      since = read.next_offset;
    }
    let merge = null;
    let close = null;
    for (const entry of collected) {
      if (entry.frame.type === 'merge_result') merge = entry.frame;
      if (entry.frame.type === 'close') close = entry.frame;
    }
    return ok({
      round: last?.round ?? null,
      offset_base: last?.offset_base ?? round.offset_base ?? null,
      merge_result: merge === null ? null : { frame_id: merge.frame_id, body: merge.body, ts: merge.ts },
      close: close === null ? null : { frame_id: close.frame_id, body: close.body, ts: close.ts },
      head_offset: last?.head_offset ?? round.head_offset,
      head_sha256: last?.head_sha256 ?? round.head_sha256,
    });
  }

  sweep() {
    return this.store.sweep();
  }
}

export const JOINT_ERROR_STATUS = Object.freeze({
  JOINT_RELAY_FRAME_TOO_LARGE: 413,
  JOINT_RELAY_FRAME_NOT_JSON: 400,
  JOINT_RELAY_FRAME_INVALID: 400,
  JOINT_RELAY_FIELD_FORBIDDEN: 422,
  JOINT_RELAY_FIELD_LIMIT: 422,
  JOINT_RELAY_VERSION_UNSUPPORTED: 400,
  JOINT_RELAY_DEVICE_REQUIRED: 401,
  JOINT_RELAY_SIGNER_MISMATCH: 403,
  JOINT_RELAY_KEY_UNREGISTERED: 403,
  JOINT_RELAY_SIGNATURE_INVALID: 401,
  JOINT_RELAY_TTL_EXPIRED: 410,
  JOINT_RELAY_ROUND_OPEN_REQUIRED: 400,
  JOINT_RELAY_ROUND_NOT_FOUND: 404,
  JOINT_RELAY_ROUND_EXISTS: 409,
  JOINT_RELAY_ROUND_CLOSED: 409,
  JOINT_RELAY_ROUND_MISMATCH: 400,
  JOINT_RELAY_TRANSPORT_MISMATCH: 409,
  JOINT_RELAY_NOT_PARTICIPANT: 403,
  JOINT_RELAY_PEER_UNSUPPORTED: 422,
  JOINT_RELAY_QUOTA_EXCEEDED: 429,
  JOINT_RELAY_RATE_LIMITED: 429,
  JOINT_RELAY_BACKPRESSURE: 503,
  JOINT_RELAY_SEQ_REPLAY: 409,
  JOINT_RELAY_SEQ_GAP: 409,
  JOINT_RELAY_ACK_INVALID: 400,
  JOINT_RELAY_ACK_REGRESSION: 409,
  JOINT_RELAY_HISTORY_GAP: 409,
  JOINT_RELAY_REF_INVALID: 422,
  JOINT_RELAY_HASH_INVALID: 422,
  JOINT_RELAY_LOG_CORRUPT: 500,
  JOINT_RELAY_STORE_UNAVAILABLE: 503,
  JOINT_RELAY_UNAVAILABLE: 503,
});

export function jointStatusFor(code) {
  return JOINT_ERROR_STATUS[code] ?? 400;
}

