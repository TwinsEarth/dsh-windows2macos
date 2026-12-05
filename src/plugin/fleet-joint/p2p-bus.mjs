/**
 * PlanB 提案/评分的 P2P-only 传输。
 *
 * 这是刻意的窄接口：没有 relay URL、没有 HTTP fallback、没有 Teams artifact sink。
 * pool 必须是已挂载的 WebRTC pool（共享 registry 或测试注入）。pool 缺席即 fail-closed，
 * 返回 JOINT_P2P_UNAVAILABLE；部分 peer 失败返回 JOINT_P2P_PARTIAL 并列出失败机器。
 *
 * 帧不包含 token、argv 或本地路径，只有 round/方案/评分元数据和正文。
 *
 * ## 失败预算（有界，快速失败）
 *
 * - 明确不可用的路径立即返回，不等超时：pool 缺席、自机 peer、`pool.send` 同步抛错、
 *   以及 pool 显式报告未就绪（`available === false` 或 `state().ready === false`，
 *   例如 provider 未起 / 对端未入房）。
 * - 只有承诺既不 resolve 也不 reject（建链挂起）时，才进入 `sendTimeoutMs` 硬上限等待；
 *   该上限覆盖 WebRTC 30s 建链窗口，不被下调。
 * - 一轮广播内所有 peer 并行投递（`Promise.all`），轮次级等待是一个 peer 上限窗口，
 *   不是 N 个 peer 串行累加。
 * - 本通道不做任何 relay/HTTP 兜底；正文任何情况下都不离开 P2P。
 */
import { createHash } from 'node:crypto';
import { classifyDeliveryRetryable } from './protocol.mjs';

export const JOINT_FRAME_VERSION = 1;
export const JOINT_FRAME_KIND = 'fleet-joint';
export const JOINT_FRAME_MAX_BYTES = 1024 * 1024;

export const FRAME_TYPE = Object.freeze({
  INVITE: 'invite',
  SCORING_OPEN: 'scoring_open',
  PROPOSAL: 'proposal',
  PROPOSAL_SYNC_REQUEST: 'proposal_sync_request',
  HEARTBEAT: 'heartbeat',
  BALLOT: 'ballot',
  REFINE_OPEN: 'refine_open',
  REFINE_BALLOT: 'refine_ballot',
  REFINE_TALLY: 'refine_tally',
  CLOSE: 'close',
  TALLY: 'tally',
  REPORT: 'report',
  ROUND_STATE: 'round_state',
  MEMORY: 'memory',
});

function digest(value) {
  return createHash('sha256').update(value).digest('hex');
}

export function frameIdFor({ round_id, from, type, body }) {
  return `fr_${digest(JSON.stringify({ round_id, from, type, body })).slice(0, 16)}`;
}

export function buildFrame({ round_id, from, type, body, now = Date.now() }) {
  if (typeof round_id !== 'string' || typeof from !== 'string' || !Object.values(FRAME_TYPE).includes(type)) {
    return { ok: false, code: 'JOINT_FRAME_INVALID' };
  }
  const frame = {
    v: JOINT_FRAME_VERSION,
    kind: JOINT_FRAME_KIND,
    frame_id: frameIdFor({ round_id, from, type, body }),
    round_id,
    from,
    type,
    sent_at: Math.floor(now),
    body,
  };
  const serialized = JSON.stringify(frame);
  if (Buffer.byteLength(serialized, 'utf8') > JOINT_FRAME_MAX_BYTES)
    return { ok: false, code: 'JOINT_FRAME_TOO_LARGE' };
  return { ok: true, frame, serialized, bytes: Buffer.byteLength(serialized, 'utf8') };
}

export function parseFrame(payload) {
  let parsed;
  try {
    const text =
      Buffer.isBuffer(payload)
        ? payload.toString('utf8')
        : payload instanceof ArrayBuffer
          ? Buffer.from(payload).toString('utf8')
          : ArrayBuffer.isView(payload)
            ? Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength).toString('utf8')
            : String(payload);
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, code: 'JOINT_FRAME_NOT_JSON' };
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed))
    return { ok: false, code: 'JOINT_FRAME_INVALID' };
  if (parsed.v !== JOINT_FRAME_VERSION || parsed.kind !== JOINT_FRAME_KIND)
    return { ok: false, code: 'JOINT_FRAME_UNKNOWN' };
  if (typeof parsed.round_id !== 'string' || typeof parsed.from !== 'string')
    return { ok: false, code: 'JOINT_FRAME_INVALID' };
  if (!Object.values(FRAME_TYPE).includes(parsed.type))
    return { ok: false, code: 'JOINT_FRAME_TYPE_INVALID' };
  if (typeof parsed.frame_id !== 'string' || parsed.frame_id !== frameIdFor(parsed))
    return { ok: false, code: 'JOINT_FRAME_ID_MISMATCH' };
  return { ok: true, frame: parsed };
}

export const JOINT_P2P_DEFAULT_SEND_TIMEOUT_MS = 45_000;

export class FleetJointP2PBus {
  /**
   * @param {{getPool: () => object|null, onFrame?: (frame: object, peer: string) => void, selfMachineId?: string,
   *   maxFrameBytes?: number, sendTimeoutMs?: number}} options
   */
  constructor({
    getPool,
    onFrame = null,
    selfMachineId = null,
    maxFrameBytes = JOINT_FRAME_MAX_BYTES,
    sendTimeoutMs = JOINT_P2P_DEFAULT_SEND_TIMEOUT_MS,
  }) {
    if (typeof getPool !== 'function') throw new TypeError('FleetJointP2PBus requires getPool');
    this.getPool = getPool;
    this.onFrame = typeof onFrame === 'function' ? onFrame : null;
    this.selfMachineId = selfMachineId;
    this.maxFrameBytes = maxFrameBytes;
    this.sendTimeoutMs = sendTimeoutMs;
    this.unsubscribe = null;
    this.attachedPool = null;
    this.lastState = { ready: false, reason: 'not_attached' };
  }

  pool() {
    try {
      return this.getPool();
    } catch {
      return null;
    }
  }

  state() {
    const pool = this.pool();
    return {
      ready: pool !== null && typeof pool.send === 'function',
      has_on_message: pool !== null && typeof pool.onMessage === 'function',
      reason: pool === null ? 'no shared WebRTC pool (dsh-p2p-webrtc row not mounted or not started)' : null,
    };
  }

  /** 订阅 pool 的入站消息；池被替换时重新挂载，返回是否已挂上。 */
  attach() {
    const pool = this.pool();
    if (
      this.unsubscribe !== null &&
      this.attachedPool === pool &&
      pool !== null &&
      typeof pool.onMessage === 'function'
    )
      return { ok: true, attached: true, reused: true };
    if (this.unsubscribe !== null) this.detach();
    if (pool === null || typeof pool.onMessage !== 'function') {
      this.lastState = { ready: false, reason: 'no_onMessage' };
      return { ok: false, code: 'JOINT_P2P_UNAVAILABLE', detail: this.lastState.reason };
    }
    this.attachedPool = pool;
    this.unsubscribe = pool.onMessage((event) => {
      const parsed = parseFrame(event?.payload);
      if (parsed.ok !== true) {
        this.lastState = { ready: true, reason: parsed.code, at: Date.now(), peer: event?.peer ?? null };
        return;
      }
      if (this.selfMachineId !== null && parsed.frame.from === this.selfMachineId) return;
      if (typeof this.onFrame === 'function') {
        try {
          this.onFrame(parsed.frame, event?.peer ?? null);
        } catch {
          /* one bad frame must not break the pool */
        }
      }
    });
    this.lastState = { ready: true, reason: null };
    return { ok: true, attached: true, reused: false };
  }

  detach() {
    if (this.unsubscribe !== null) {
      try {
        this.unsubscribe();
      } catch {
        /* pool may be stopped */
      }
      this.unsubscribe = null;
    }
    this.attachedPool = null;
    return { ok: true, detached: true };
  }

  async waitForSend(promise) {
    let timer = null;
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve({ ok: false, code: 'JOINT_P2P_SEND_TIMEOUT' }), this.sendTimeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
    });
    try {
      return await Promise.race([Promise.resolve(promise), timeout]);
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  }

  /** pool 显式报告未就绪（provider 未起 / 对端未入房等）时立即拒绝，不进超时等待。 */
  _providerUnavailable(pool) {
    if (pool === null || typeof pool !== 'object') return false;
    if (pool.available === false) return true;
    if (typeof pool.state === 'function') {
      try {
        const snapshot = pool.state();
        if (snapshot !== null && typeof snapshot === 'object' && snapshot.ready === false) return true;
      } catch {
        /* 状态探针自身失败不影响发送路径 */
      }
    }
    return false;
  }

  async sendTo(peer, frame) {
    const pool = this.pool();
    if (pool === null || typeof pool.send !== 'function')
      return { ok: false, peer, code: 'JOINT_P2P_UNAVAILABLE' };
    if (this._providerUnavailable(pool))
      return {
        ok: false,
        peer,
        code: 'JOINT_P2P_PROVIDER_UNAVAILABLE',
        detail: 'pool reports provider/not-ready; refusing to wait the full send budget',
      };
    const serialized = JSON.stringify(frame);
    if (Buffer.byteLength(serialized, 'utf8') > this.maxFrameBytes)
      return { ok: false, peer, code: 'JOINT_FRAME_TOO_LARGE' };
    let pending;
    try {
      pending = pool.send(peer, serialized);
    } catch (error) {
      return {
        ok: false,
        peer,
        code: 'JOINT_P2P_SEND_FAILED',
        detail: String(error?.message ?? error).slice(0, 160),
      };
    }
    const result = await this.waitForSend(pending);
    return result?.ok === true
      ? { ok: true, peer, bytes: result.bytes ?? Buffer.byteLength(serialized, 'utf8') }
      : { ok: false, peer, code: result?.code ?? 'JOINT_P2P_SEND_FAILED', detail: result?.detail ?? null };
  }

  /**
   * 发给所有 peer（默认不含自己）。0 个成功 → JOINT_P2P_UNAVAILABLE/ALL_FAILED；
   * 部分成功 → ok:false + JOINT_P2P_PARTIAL，让调用方决定是否 fail-closed。
   */
  async broadcast({ peers, frame }) {
    const recipients = [...new Set(peers)].filter(
      (peer) => typeof peer === 'string' && peer !== this.selfMachineId,
    );
    if (recipients.length === 0) {
      return { ok: true, sent: [], failed: [], delivery: [], code: 'JOINT_P2P_NO_PEERS' };
    }
    const results = await Promise.all(recipients.map((peer) => this.sendTo(peer, frame)));
    // One row per named peer, in the order the caller supplied. `sent` and `failed` are convenient
    // projections of this table; when a partial failure becomes normal, the table is what lets an
    // operator see exactly which machine needs a retry without diffing two arrays.
    const delivery = results.map((entry) => ({
      peer: entry.peer,
      ok: entry.ok === true,
      code: entry.ok === true ? null : (entry.code ?? 'JOINT_P2P_SEND_FAILED'),
      detail: entry.ok === true ? null : (entry.detail ?? null),
      bytes: entry.ok === true ? (entry.bytes ?? null) : null,
      retryable: entry.ok === true ? true : classifyDeliveryRetryable(entry.code ?? 'JOINT_P2P_SEND_FAILED'),
    }));
    const sent = results.filter((result) => result.ok === true);
    const failed = results.filter((result) => result.ok !== true);
    if (sent.length === 0) {
      return {
        ok: false,
        code: failed.some((entry) => entry.code === 'JOINT_P2P_UNAVAILABLE')
          ? 'JOINT_P2P_UNAVAILABLE'
          : 'JOINT_P2P_ALL_FAILED',
        sent,
        failed: failed.map(({ peer, code, detail }) => ({ peer, code, detail })),
        delivery,
      };
    }
    if (failed.length > 0) {
      return {
        ok: false,
        code: 'JOINT_P2P_PARTIAL',
        sent: sent.map((entry) => entry.peer),
        failed: failed.map(({ peer, code, detail }) => ({ peer, code, detail })),
        delivery,
      };
    }
    return { ok: true, sent: sent.map((entry) => entry.peer), failed: [], delivery };
  }
}

export function createFleetJointP2PBus(options) {
  return new FleetJointP2PBus(options);
}
