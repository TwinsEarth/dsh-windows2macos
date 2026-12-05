/**
 * Durable storage for `w2m.joint.relay/1` control frames.
 *
 * A round is one directory under `<state>/joint/`; `frames.jsonl` is the append-only log and
 * `index.json` is a materialised head/count index. The log is appended with `fsync` before the index
 * is replaced, so a crash can only leave a complete frame line with a stale index, never a torn
 * index that hides a frame. On restart the log is the source of truth and the index is rebuilt.
 *
 * Frames are already validated and signature-checked by the caller. This class owns persistence,
 * per-round/per-machine quotas, sequence/prev-hash continuity, and bounded reads.
 */
import fs from 'node:fs';
import path from 'node:path';

import { canonicalJson } from '../util/canonical-json.mjs';
import { frameSha256 } from '../util/joint-frame.mjs';

export const JOINT_STORE_DIR_NAME = 'joint';
export const JOINT_ROUND_MAX_FRAMES = 512;
export const JOINT_ROUND_MAX_BYTES = 2 * 1024 * 1024;
export const JOINT_MACHINE_MAX_FRAMES = 128;
export const JOINT_MACHINE_MAX_BYTES = 64 * 1024;
export const JOINT_READ_MAX_FRAMES = 128;
export const JOINT_READ_DEFAULT_FRAMES = 50;
export const JOINT_READ_MAX_BYTES = 64 * 1024;
export const JOINT_CLOSED_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
export const JOINT_OPEN_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
/**
 * Offset base of a round. v3.9.7 rounds start at 1 and every log entry carries its own `offset`,
 * so `since=0` reads from the beginning and a missing prefix is detectable. Logs written by
 * v3.9.5/v3.9.6 carry no `offset` and stay 0-based; they are never rewritten.
 */
export const JOINT_RELAY_OFFSET_BASE = 1;
export const JOINT_LEGACY_OFFSET_BASE = 0;

function nowMsOf(now) {
  try {
    const value = Number(now());
    return Number.isFinite(value) ? value : Date.now();
  } catch {
    return Date.now();
  }
}

function byteLength(value) {
  return Buffer.byteLength(typeof value === 'string' ? value : canonicalJson(value), 'utf8');
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function failure(code, detail = {}) {
  return { ok: false, code, detail };
}

function corruptLog(roundId, message, detail = {}) {
  const error = new Error(`joint log unusable for ${roundId}: ${message}`);
  error.code = 'JOINT_RELAY_LOG_CORRUPT';
  error.round_id = roundId;
  error.detail = detail;
  return error;
}

function historyGap(roundId, detail = {}) {
  const error = new Error(`joint log has a history gap for ${roundId}`);
  error.code = 'JOINT_RELAY_HISTORY_GAP';
  error.round_id = roundId;
  error.detail = detail;
  return error;
}

function emptyRound(roundId, now, offsetBase = JOINT_RELAY_OFFSET_BASE) {
  return {
    round_id: roundId,
    created_at_ms: now,
    updated_at_ms: now,
    state: 'open',
    closed_at_ms: null,
    close_status: null,
    frame_count: 0,
    bytes: 0,
    offset_base: offsetBase,
    head_sha256: null,
    head_offset: offsetBase - 1,
    frame_ids: [],
    machines: {},
    participants: [],
    relay_id: null,
    project_id: null,
    content_repo: null,
    content_plane: 'git',
    quorum: null,
    round_open: null,
    acks: {},
  };
}

function atomicWriteJson(file, value) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = file + '.tmp-' + process.pid + '-' + Date.now().toString(36);
  const fd = fs.openSync(tmp, 'w', 0o600);
  try {
    fs.writeSync(fd, JSON.stringify(value));
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
  try {
    const dirFd = fs.openSync(dir, 'r');
    try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
  } catch {
    /* directory fsync is best effort on Windows */
  }
}

export class JointStore {
  /**
   * @param {{dir?: string|null, now?: () => number}} options `dir` is the relay state directory.
   */
  constructor({ dir = null, now = Date.now } = {}) {
    this.root = dir ? path.join(path.resolve(dir), JOINT_STORE_DIR_NAME) : null;
    this._now = now;
    this.warnings = [];
  }

  get enabled() {
    return this.root !== null;
  }

  roundDir(roundId) {
    return this.root ? path.join(this.root, roundId) : null;
  }

  logFile(roundId) {
    return this.roundDir(roundId) ? path.join(this.roundDir(roundId), 'frames.jsonl') : null;
  }

  indexFile(roundId) {
    return this.roundDir(roundId) ? path.join(this.roundDir(roundId), 'index.json') : null;
  }

  ensureRoot() {
    if (!this.enabled) return false;
    fs.mkdirSync(this.root, { recursive: true, mode: 0o700 });
    return true;
  }

  warn(message) {
    if (this.warnings.some((entry) => entry.message === message)) return;
    this.warnings.push({ message, at_ms: nowMsOf(this._now) });
  }

  loadIndex(roundId) {
    const file = this.indexFile(roundId);
    if (file === null || !fs.existsSync(file)) return null;
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!isObject(parsed) || parsed.round_id !== roundId) throw new Error('index does not match round');
      return parsed;
    } catch (err) {
      this.warn(`joint index unreadable for ${roundId}: ${err.message}`);
      return null;
    }
  }

  /**
   * Rebuild a round from its append-only log.
   *
   * The offset base is derived from the log itself: a v3.9.7 log carries an explicit `offset` on
   * every entry and is 1-based; a v3.9.5/v3.9.6 log carries none and is 0-based. Mixing the two
   * shapes, losing the first entry, or leaving a hole in the explicit offsets is a history gap and
   * fails closed instead of silently renumbering frames.
   */
  rebuild(roundId) {
    const log = this.logFile(roundId);
    if (log === null || !fs.existsSync(log)) return null;
    const lines = fs.readFileSync(log, 'utf8').split('\n').filter((line) => line.trim() !== '');
    let round = null;
    let explicit = null;
    for (let index = 0; index < lines.length; index += 1) {
      let entry;
      try {
        entry = JSON.parse(lines[index]);
      } catch (err) {
        throw corruptLog(roundId, `line ${index} unreadable: ${err.message}`, { index });
      }
      if (!isObject(entry) || !isObject(entry.frame)) {
        throw corruptLog(roundId, `line ${index} is not a frame entry`, { index });
      }
      const hasOffset = Object.hasOwn(entry, 'offset');
      if (explicit === null) explicit = hasOffset;
      else if (explicit !== hasOffset) {
        throw historyGap(roundId, { index, reason: 'mixed_offset_shape' });
      }
      const base = explicit ? JOINT_RELAY_OFFSET_BASE : JOINT_LEGACY_OFFSET_BASE;
      if (round === null) round = emptyRound(roundId, nowMsOf(this._now), base);
      if (hasOffset) {
        const expected = base + index;
        if (entry.offset !== expected) {
          throw historyGap(roundId, { index, expected, actual: entry.offset });
        }
      }
      applyToIndex(
        round,
        entry.frame,
        Number(entry.bytes) || byteLength(entry.frame),
        Number(entry.at_ms) || round.created_at_ms,
      );
    }
    if (round === null) round = emptyRound(roundId, nowMsOf(this._now));
    return round;
  }

  loadRound(roundId) {
    if (!this.enabled) return null;
    const index = this.loadIndex(roundId);
    if (index !== null) {
      const log = this.logFile(roundId);
      // A materialized index must never resurrect a round whose authoritative log was removed by
      // retention, operator error or partial storage loss. That is a history gap, not an empty log.
      if (log === null || !fs.existsSync(log)) {
        throw historyGap(roundId, { reason: 'log_missing' });
      }
      const rebuilt = this.rebuild(roundId);
      if (rebuilt !== null) {
        // The log is authoritative for counts; the index supplies metadata the log does not carry.
        return {
          ...rebuilt,
          created_at_ms: index.created_at_ms ?? rebuilt.created_at_ms,
          state: index.state ?? rebuilt.state,
          closed_at_ms: index.closed_at_ms ?? rebuilt.closed_at_ms,
          close_status: index.close_status ?? rebuilt.close_status,
          participants: Array.isArray(index.participants) ? index.participants : rebuilt.participants,
          relay_id: index.relay_id ?? rebuilt.relay_id,
          project_id: index.project_id ?? rebuilt.project_id,
          content_repo: index.content_repo ?? rebuilt.content_repo,
          quorum: index.quorum ?? rebuilt.quorum,
          round_open: index.round_open ?? rebuilt.round_open,
          acks: isObject(index.acks) ? index.acks : {},
        };
      }
      return index;
    }
    return this.rebuild(roundId);
  }

  saveIndex(round) {
    if (!this.enabled) return false;
    atomicWriteJson(this.indexFile(round.round_id), round);
    return true;
  }

  listRounds() {
    if (!this.enabled || !fs.existsSync(this.root)) return [];
    const out = [];
    for (const name of fs.readdirSync(this.root, { withFileTypes: true })) {
      if (!name.isDirectory() || !/^jr_[A-Za-z0-9_-]{1,64}$/.test(name.name)) continue;
      const round = this.loadRound(name.name);
      if (round !== null) out.push(summary(round));
    }
    return out.sort((a, b) => b.updated_at_ms - a.updated_at_ms);
  }

  /**
   * Open a round and append its `round_open` frame in one step.
   *
   * @param {object} frame
   * @returns {{ok:true, offset:number, head_sha256:string}|{ok:false,code:string,detail:object}}
   */
  createRound(frame) {
    if (!this.enabled) return failure('JOINT_RELAY_UNAVAILABLE', {});
    if (frame.type !== 'round_open') return failure('JOINT_RELAY_ROUND_NOT_FOUND', { field: 'type' });
    const existing = this.loadRound(frame.round_id);
    if (existing !== null) return failure('JOINT_RELAY_ROUND_EXISTS', { round_id: frame.round_id });
    const now = nowMsOf(this._now);
    const round = emptyRound(frame.round_id, now, JOINT_RELAY_OFFSET_BASE);
    round.participants = frame.body.participants;
    round.relay_id = frame.body.relay_id;
    round.project_id = frame.body.project_id ?? null;
    round.content_repo = frame.body.content_repo;
    round.quorum = frame.body.quorum;
    round.round_open = frame.body;
    fs.mkdirSync(this.roundDir(frame.round_id), { recursive: true, mode: 0o700 });
    fs.writeFileSync(this.logFile(frame.round_id), '', { encoding: 'utf8', mode: 0o600 });
    const appended = this.appendFrame(frame);
    if (appended.ok !== true) {
      try { fs.rmSync(this.roundDir(frame.round_id), { recursive: true, force: true }); } catch { /* best effort */ }
      return appended;
    }
    this.saveIndex(this.loadRound(frame.round_id));
    return appended;
  }

  /**
   * Append a validated frame. Enforces per-round/per-machine frame and byte ceilings and
   * per-machine seq/prev-hash continuity before touching the log.
   *
   * @param {object} frame
   * @returns {{ok:true, offset:number, head_sha256:string}|{ok:false,code:string,detail:object}}
   */
  appendFrame(frame) {
    if (!this.enabled) return failure('JOINT_RELAY_UNAVAILABLE', {});
    const round = this.loadRound(frame.round_id);
    if (round === null) return failure('JOINT_RELAY_ROUND_NOT_FOUND', { round_id: frame.round_id });
    if (round.state !== 'open') return failure('JOINT_RELAY_ROUND_CLOSED', { round_id: frame.round_id });
    const base = round.offset_base ?? JOINT_RELAY_OFFSET_BASE;
    const duplicateIndex = round.frame_ids.indexOf(frame.frame_id);
    if (duplicateIndex >= 0) {
      return {
        ok: true,
        duplicate: true,
        offset: base + duplicateIndex,
        offset_base: base,
        head_offset: round.head_offset,
        head_sha256: round.head_sha256,
      };
    }
    const bytes = byteLength(frame);
    if (round.frame_count >= JOINT_ROUND_MAX_FRAMES) {
      return failure('JOINT_RELAY_QUOTA_EXCEEDED', { scope: 'round_frames', limit: JOINT_ROUND_MAX_FRAMES });
    }
    if (round.bytes + bytes > JOINT_ROUND_MAX_BYTES) {
      return failure('JOINT_RELAY_QUOTA_EXCEEDED', { scope: 'round_bytes', limit_bytes: JOINT_ROUND_MAX_BYTES });
    }
    const machine = round.machines[frame.from] ?? { frames: 0, bytes: 0, last_seq: 0, last_sha256: null };
    if (machine.frames >= JOINT_MACHINE_MAX_FRAMES) {
      return failure('JOINT_RELAY_QUOTA_EXCEEDED', { scope: 'machine_frames', limit: JOINT_MACHINE_MAX_FRAMES });
    }
    if (machine.bytes + bytes > JOINT_MACHINE_MAX_BYTES) {
      return failure('JOINT_RELAY_QUOTA_EXCEEDED', { scope: 'machine_bytes', limit_bytes: JOINT_MACHINE_MAX_BYTES });
    }
    if (frame.seq <= machine.last_seq) {
      return failure('JOINT_RELAY_SEQ_REPLAY', { expected: machine.last_seq + 1, actual: frame.seq });
    }
    if (frame.seq !== machine.last_seq + 1) {
      return failure('JOINT_RELAY_SEQ_GAP', { expected: machine.last_seq + 1, actual: frame.seq });
    }
    if (frame.prev_sha256 !== machine.last_sha256) {
      return failure('JOINT_RELAY_SEQ_GAP', { field: 'prev_sha256' });
    }

    // The offset is written into the entry so a later rebuild can prove the log is contiguous
    // instead of trusting line order alone.
    const entry = { at_ms: nowMsOf(this._now), offset: base + round.frame_count, bytes, frame };
    const log = this.logFile(frame.round_id);
    const fd = fs.openSync(log, 'a', 0o600);
    try {
      fs.writeSync(fd, JSON.stringify(entry) + '\n');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    applyToIndex(round, frame, bytes, entry.at_ms);
    this.saveIndex(round);
    return {
      ok: true,
      offset: round.head_offset,
      offset_base: base,
      head_offset: round.head_offset,
      head_sha256: round.head_sha256,
    };
  }

  /**
   * Read frames strictly after `since`, with a hard response cap. `since` is exclusive and lives in
   * the round's own offset base, so `since = offset_base - 1` (0 for a v3.9.7 round, -1 for a
   * legacy one) reads from the beginning. A watermark below the base is clamped up to the start; a
   * watermark above the head returns an empty page. The response carries `next_offset` and
   * `has_more` so a client pages until `has_more === false` instead of guessing from a frame count.
   */
  readFrames(roundId, { since = null, afterOffset = null, limit = JOINT_READ_DEFAULT_FRAMES } = {}) {
    if (!this.enabled) return failure('JOINT_RELAY_UNAVAILABLE', {});
    const round = this.loadRound(roundId);
    if (round === null) return failure('JOINT_RELAY_ROUND_NOT_FOUND', { round_id: roundId });
    const base = round.offset_base ?? JOINT_RELAY_OFFSET_BASE;
    const requested = since !== null && since !== undefined ? since : afterOffset;
    let from = Number.isSafeInteger(requested) ? requested : base - 1;
    if (from < base - 1) from = base - 1;
    if (from > round.head_offset) from = round.head_offset;
    const capped = Math.min(
      Math.max(1, Number.isSafeInteger(limit) ? limit : JOINT_READ_DEFAULT_FRAMES),
      JOINT_READ_MAX_FRAMES,
    );
    const log = this.logFile(roundId);
    const lines = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter((line) => line.trim() !== '') : [];
    const frames = [];
    let bytes = 0;
    let nextOffset = from;
    for (let index = 0; index < lines.length; index += 1) {
      const offset = base + index;
      if (offset <= from) continue;
      if (frames.length >= capped) break;
      let entry;
      try {
        entry = JSON.parse(lines[index]);
      } catch {
        return failure('JOINT_RELAY_LOG_CORRUPT', { round_id: roundId, offset });
      }
      if (!isObject(entry) || !isObject(entry.frame)) {
        return failure('JOINT_RELAY_LOG_CORRUPT', { round_id: roundId, offset });
      }
      const frameBytes = Number(entry.bytes) || byteLength(entry.frame);
      if (bytes + frameBytes > JOINT_READ_MAX_BYTES && frames.length > 0) break;
      frames.push({ offset, frame: entry.frame, bytes: frameBytes });
      bytes += frameBytes;
      nextOffset = offset;
    }
    return {
      ok: true,
      round: summary(round),
      frames,
      offset_base: base,
      since: from,
      next_offset: nextOffset,
      has_more: nextOffset < round.head_offset,
      head_offset: round.head_offset,
      head_sha256: round.head_sha256,
    };
  }

  head(roundId) {
    const round = this.loadRound(roundId);
    if (round === null) return failure('JOINT_RELAY_ROUND_NOT_FOUND', { round_id: roundId });
    return {
      ok: true,
      round: summary(round),
      offset_base: round.offset_base ?? JOINT_RELAY_OFFSET_BASE,
      head_offset: round.head_offset,
      head_sha256: round.head_sha256,
      frame_count: round.frame_count,
      senders: Object.entries(round.machines).map(([machine_id, sender]) => ({
        machine_id,
        last_seq: sender.last_seq,
        last_frame_sha256: sender.last_sha256,
      })).sort((a, b) => a.machine_id.localeCompare(b.machine_id)),
    };
  }

  closeRound(roundId, { status = 'closed' } = {}) {
    const round = this.loadRound(roundId);
    if (round === null) return failure('JOINT_RELAY_ROUND_NOT_FOUND', { round_id: roundId });
    if (round.state === 'closed') return { ok: true, already: true, round: summary(round) };
    round.state = 'closed';
    round.closed_at_ms = nowMsOf(this._now);
    round.close_status = String(status).slice(0, 64);
    round.updated_at_ms = round.closed_at_ms;
    this.saveIndex(round);
    return { ok: true, round: summary(round) };
  }

  /**
   * Record a machine's acknowledgement of a read offset. Acks are control metadata: they say "I
   * have this point", never "this is the content". The ack is keyed by machine and overwritten as
   * the machine advances.
   */
  recordAck(roundId, machineId, { offset, frameSha256: expectedFrameSha256 = null, reportId = null } = {}) {
    const round = this.loadRound(roundId);
    if (round === null) return failure('JOINT_RELAY_ROUND_NOT_FOUND', { round_id: roundId });
    const base = round.offset_base ?? JOINT_RELAY_OFFSET_BASE;
    if (!Number.isSafeInteger(offset) || offset < base || offset > round.head_offset) {
      return failure('JOINT_RELAY_ACK_INVALID', { field: 'offset', min: base, max: round.head_offset });
    }
    if (typeof expectedFrameSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(expectedFrameSha256)) {
      return failure('JOINT_RELAY_HASH_INVALID', { field: 'frame_sha256' });
    }
    const log = this.logFile(roundId);
    const lines = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter((line) => line.trim() !== '') : [];
    const index = offset - base;
    if (index < 0 || index >= lines.length) {
      return failure('JOINT_RELAY_ACK_INVALID', { field: 'offset', max: round.head_offset });
    }
    let acknowledged;
    try {
      acknowledged = JSON.parse(lines[index]);
    } catch {
      return failure('JOINT_RELAY_LOG_CORRUPT', { round_id: roundId, offset });
    }
    if (!isObject(acknowledged?.frame) || frameSha256(acknowledged.frame) !== expectedFrameSha256) {
      return failure('JOINT_RELAY_ACK_INVALID', { field: 'frame_sha256', offset });
    }
    const previous = round.acks[machineId];
    if (isObject(previous) && Number(previous.offset) > offset) {
      return failure('JOINT_RELAY_ACK_REGRESSION', { previous: previous.offset, got: offset });
    }
    round.acks[machineId] = {
      offset,
      offset_base: base,
      frame_sha256: expectedFrameSha256,
      report_id: reportId === null ? null : String(reportId).slice(0, 80),
      at_ms: nowMsOf(this._now),
    };
    round.updated_at_ms = round.acks[machineId].at_ms;
    this.saveIndex(round);
    return { ok: true, ack: round.acks[machineId] };
  }

  listAcks(roundId) {
    const round = this.loadRound(roundId);
    if (round === null) return failure('JOINT_RELAY_ROUND_NOT_FOUND', { round_id: roundId });
    return { ok: true, round: summary(round), acks: round.acks };
  }

  /**
   * Apply the retention table. Closed rounds are kept seven days; open rounds thirty. A sweep never
   * touches a round directory whose id does not match the joint shape.
   */
  sweep() {
    if (!this.enabled || !fs.existsSync(this.root)) return { ok: true, removed: [] };
    const now = nowMsOf(this._now);
    const removed = [];
    for (const entry of fs.readdirSync(this.root, { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^jr_[A-Za-z0-9_-]{1,64}$/.test(entry.name)) continue;
      const round = this.loadRound(entry.name);
      if (round === null) continue;
      const closed = round.state === 'closed';
      const since = closed ? (round.closed_at_ms ?? round.updated_at_ms) : round.updated_at_ms;
      const ttl = closed ? JOINT_CLOSED_RETENTION_MS : JOINT_OPEN_RETENTION_MS;
      if (now - since > ttl) {
        try {
          fs.rmSync(this.roundDir(entry.name), { recursive: true, force: true });
          removed.push(entry.name);
        } catch (err) {
          this.warn(`joint sweep failed for ${entry.name}: ${err.message}`);
        }
      }
    }
    return { ok: true, removed };
  }
}

function applyToIndex(round, frame, bytes, atMs) {
  round.frame_count += 1;
  round.bytes += bytes;
  round.updated_at_ms = atMs;
  round.head_offset = (round.offset_base ?? JOINT_RELAY_OFFSET_BASE) + round.frame_count - 1;
  round.head_sha256 = frameSha256(frame);
  round.frame_ids.push(frame.frame_id);
  if (round.frame_ids.length > 1024) round.frame_ids = round.frame_ids.slice(-1024);
  const machine = round.machines[frame.from] ?? { frames: 0, bytes: 0, last_seq: 0, last_sha256: null };
  machine.frames += 1;
  machine.bytes += bytes;
  machine.last_seq = frame.seq;
  machine.last_sha256 = round.head_sha256;
  round.machines[frame.from] = machine;
  if (frame.type === 'round_open') {
    round.participants = frame.body.participants;
    round.relay_id = frame.body.relay_id;
    round.project_id = frame.body.project_id ?? null;
    round.content_repo = frame.body.content_repo;
    round.quorum = frame.body.quorum;
    round.round_open = frame.body;
  }
}

function summary(round) {
  return {
    round_id: round.round_id,
    state: round.state,
    frame_count: round.frame_count,
    bytes: round.bytes,
    offset_base: round.offset_base ?? JOINT_RELAY_OFFSET_BASE,
    head_offset: round.head_offset,
    head_sha256: round.head_sha256,
    created_at_ms: round.created_at_ms,
    updated_at_ms: round.updated_at_ms,
    closed_at_ms: round.closed_at_ms ?? null,
    close_status: round.close_status ?? null,
    relay_id: round.relay_id ?? null,
    project_id: round.project_id ?? null,
    participants: round.participants ?? [],
  };
}

