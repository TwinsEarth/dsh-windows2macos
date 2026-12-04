/**
 * Relay-side domain for `w2m.joint.relay/1`.
 *
 * HTTP is intentionally not here: the server owns status codes, this owns what a frame means. Every
 * mutation is authorised twice -- the device token identifies the machine, and the frame signature
 * proves the machine held its registered key when it wrote the frame. A frame is never appended on
 * the strength of the token alone.
 */
import {
  JOINT_RELAY_MAX_FRAME_BYTES,
  validateRelayFrame,
  verifyRelayFrame,
} from '../plugin/fleet-joint/relay-frame.mjs';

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
    return failure('JOINT_RELAY_SIGNATURE_KEY_MISSING', { machine_id: device.machine_id });
  }
  if (!verifyRelayFrame(frame, device.public_key)) {
    return failure('JOINT_RELAY_SIGNATURE_INVALID', { machine_id: device.machine_id });
  }
  if (frame.ts + frame.ttl_ms < now) return failure('JOINT_RELAY_FRAME_EXPIRED', {});
  return { ok: true };
}

export class JointRelay {
  /**
   * @param {{store: import('./joint-store.mjs').JointStore, now?: () => number}} options
   */
  constructor({ store, now = Date.now }) {
    if (!store) throw new Error('JointRelay requires a store');
    this.store = store;
    this._now = now;
  }

  open({ frame, device }) {
    const auth = authenticateFrame(frame, device, { now: this._now() });
    if (auth.ok !== true) return auth;
    if (frame.type !== 'round_open') return failure('JOINT_RELAY_ROUND_OPEN_REQUIRED', { got: frame.type });
    const ids = participantIds({ participants: frame.body.participants });
    if (!ids.includes(frame.from)) return failure('JOINT_RELAY_NOT_PARTICIPANT', { machine_id: frame.from });
    const created = this.store.createRound(frame);
    if (created.ok !== true) return created;
    return ok({
      round_id: frame.round_id,
      offset: created.offset,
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
      head_sha256: appended.head_sha256,
    });
  }

  read({ roundId, afterOffset = -1, limit = 128, device }) {
    const round = this.store.loadRound(roundId);
    if (round === null) return failure('JOINT_RELAY_ROUND_NOT_FOUND', { round_id: roundId });
    if (!participantIds(round).includes(device?.machine_id)) {
      return failure('JOINT_RELAY_NOT_PARTICIPANT', { machine_id: device?.machine_id ?? null });
    }
    return this.store.readFrames(roundId, { afterOffset, limit });
  }

  head({ roundId, device }) {
    const round = this.store.loadRound(roundId);
    if (round === null) return failure('JOINT_RELAY_ROUND_NOT_FOUND', { round_id: roundId });
    if (!participantIds(round).includes(device?.machine_id)) {
      return failure('JOINT_RELAY_NOT_PARTICIPANT', { machine_id: device?.machine_id ?? null });
    }
    return this.store.head(roundId);
  }

  list({ device }) {
    const rounds = this.store.listRounds();
    const visible = rounds.filter((round) => participantIds(round).includes(device?.machine_id));
    return ok({ rounds: visible });
  }

  ack({ roundId, device, offset, reportId = null }) {
    const round = this.store.loadRound(roundId);
    if (round === null) return failure('JOINT_RELAY_ROUND_NOT_FOUND', { round_id: roundId });
    if (!participantIds(round).includes(device?.machine_id)) {
      return failure('JOINT_RELAY_NOT_PARTICIPANT', { machine_id: device?.machine_id ?? null });
    }
    return this.store.recordAck(roundId, device.machine_id, { offset, reportId });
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
    let afterOffset = -1;
    let last = null;
    for (let page = 0; page < 8; page += 1) {
      const read = this.store.readFrames(roundId, { afterOffset, limit: 128 });
      if (read.ok !== true) return read;
      last = read;
      collected.push(...read.frames);
      if (read.frames.length < 128 || read.head_offset <= afterOffset) break;
      afterOffset = read.head_offset;
    }
    let merge = null;
    let close = null;
    for (const entry of collected) {
      if (entry.frame.type === 'merge_result') merge = entry.frame;
      if (entry.frame.type === 'close') close = entry.frame;
    }
    return ok({
      round: last?.round ?? null,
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
  JOINT_RELAY_FIELD_LIMIT: 413,
  JOINT_RELAY_VERSION_UNSUPPORTED: 400,
  JOINT_RELAY_DEVICE_REQUIRED: 401,
  JOINT_RELAY_SIGNER_MISMATCH: 403,
  JOINT_RELAY_SIGNATURE_KEY_MISSING: 401,
  JOINT_RELAY_SIGNATURE_INVALID: 401,
  JOINT_RELAY_FRAME_EXPIRED: 409,
  JOINT_RELAY_ROUND_OPEN_REQUIRED: 400,
  JOINT_RELAY_ROUND_NOT_FOUND: 404,
  JOINT_RELAY_ROUND_EXISTS: 409,
  JOINT_RELAY_ROUND_CLOSED: 409,
  JOINT_RELAY_ROUND_MISMATCH: 400,
  JOINT_RELAY_NOT_PARTICIPANT: 403,
  JOINT_RELAY_DUPLICATE_FRAME: 409,
  JOINT_RELAY_QUOTA_EXCEEDED: 429,
  JOINT_RELAY_RATE_LIMITED: 429,
  JOINT_RELAY_INFLIGHT_LIMIT: 429,
  JOINT_RELAY_SEQ_INVALID: 409,
  JOINT_RELAY_PREV_HASH_MISMATCH: 409,
  JOINT_RELAY_ACK_INVALID: 400,
  JOINT_RELAY_ACK_REGRESSION: 409,
  JOINT_RELAY_REF_INVALID: 422,
  JOINT_RELAY_UNAVAILABLE: 503,
});

export function jointStatusFor(code) {
  return JOINT_ERROR_STATUS[code] ?? 400;
}
