/**
 * Client side of the `w2m.joint.relay/1` control bus.
 *
 * The bus is a thin, bounded HTTP client. It never builds a frame, never decides what a round
 * means, and never parses content: the caller signs a frame with `joint-frame.mjs` and the bus puts
 * those bytes on the relay. A failure is a value, not an exception, because the PlanB service must
 * be able to say "relay unavailable, fail closed" without a stack trace.
 *
 * Retry policy is the one in the design: five attempts, 0.5/1/2/4/8 s backoff, only for transport
 * errors, 429 and 5xx. A 4xx validation refusal is never retried -- re-sending the same malformed
 * frame would only waste the round's quota.
 */
import { validateRelayFrame } from '../../util/joint-frame.mjs';

const RETRY_DELAYS_MS = Object.freeze([500, 1000, 2000, 4000, 8000]);
const DEFAULT_TIMEOUT_MS = 10_000;

function trimBase(value) {
  return typeof value === 'string' ? value.replace(/\/+$/, '') : '';
}

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function failure(code, detail = {}, status = null) {
  return { ok: false, code, detail, status };
}

function retryableStatus(status) {
  return status === 429 || status >= 500;
}

function parseResponse(response) {
  return response.json().catch(() => ({}));
}

export class JointRelayBus {
  /**
   * @param {{rabbitUrl: string, token: string, fetchImpl?: Function, timeoutMs?: number,
   *          retryDelaysMs?: number[], sleepImpl?: (ms:number)=>Promise<void>}} input
   */
  constructor(input = {}) {
    this.rabbitUrl = trimBase(input.rabbitUrl);
    this.token = typeof input.token === 'string' ? input.token : '';
    this.fetchImpl = input.fetchImpl ?? globalThis.fetch;
    this.timeoutMs = Number.isFinite(input.timeoutMs) ? input.timeoutMs : DEFAULT_TIMEOUT_MS;
    this.retryDelaysMs = Array.isArray(input.retryDelaysMs) ? input.retryDelaysMs : RETRY_DELAYS_MS;
    this.sleepImpl = input.sleepImpl ?? sleep;
  }

  get available() {
    return this.rabbitUrl !== '' && this.token !== '' && typeof this.fetchImpl === 'function';
  }

  async _request(method, path, body = null) {
    if (!this.available) return failure('JOINT_RELAY_BUS_UNAVAILABLE', {});
    let last = failure('JOINT_RELAY_BUS_UNAVAILABLE', {});
    for (let attempt = 0; attempt <= this.retryDelaysMs.length; attempt += 1) {
      if (attempt > 0) await this.sleepImpl(this.retryDelaysMs[attempt - 1]);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);
      try {
        const response = await this.fetchImpl(this.rabbitUrl + path, {
          method,
          headers: {
            authorization: `Bearer ${this.token}`,
            'content-type': 'application/json',
            accept: 'application/json',
          },
          body: body === null ? undefined : JSON.stringify(body),
          signal: controller.signal,
        });
        const doc = await parseResponse(response);
        if (response.ok && doc?.ok !== false) return { ok: true, status: response.status, ...doc };
        const code = doc?.error?.code ?? `JOINT_RELAY_HTTP_${response.status}`;
        last = failure(code, doc?.detail ?? null, response.status);
        if (!retryableStatus(response.status)) return last;
      } catch (err) {
        last = failure('JOINT_RELAY_TRANSPORT_ERROR', { message: err instanceof Error ? err.message : String(err) });
      } finally {
        clearTimeout(timer);
      }
    }
    return last;
  }

  async meta() {
    return this._request('GET', '/v1/meta');
  }

  async health() {
    return this._request('GET', '/healthz');
  }

  async openRound(frame) {
    const checked = validateRelayFrame(frame);
    if (checked.ok !== true) return checked;
    return this._request('POST', '/v1/joint/rounds', { frame });
  }

  async publish(frame) {
    const checked = validateRelayFrame(frame);
    if (checked.ok !== true) return checked;
    const result = await this._request('POST', '/v1/joint/frames', { frame });
    // An earlier attempt may have committed the frame but lost the response. The relay's duplicate
    // answer is the receipt in that case, not a failure to report to the caller.
    if (result.ok !== true && result.code === 'JOINT_RELAY_DUPLICATE_FRAME') {
      return { ok: true, duplicate: true, frame_id: frame.frame_id };
    }
    return result;
  }

  async head(roundId) {
    return this._request('GET', `/v1/joint/head?round_id=${encodeURIComponent(roundId)}`);
  }

  /**
   * Page through a round. `since` is exclusive and lives in the round's own offset base, so a
   * v3.9.7 round is read from the beginning with `since = 0`. `afterOffset` is the pre-3.9.7 name
   * and is still accepted; when neither is given the relay starts at the round's base.
   */
  async read(roundId, { since = null, afterOffset = null, limit = 50 } = {}) {
    const watermark = since !== null && since !== undefined ? since : afterOffset;
    const params = new URLSearchParams({ round_id: String(roundId), limit: String(limit) });
    if (Number.isSafeInteger(watermark)) params.set('since', String(watermark));
    return this._request('GET', `/v1/joint/frames?${params.toString()}`);
  }

  async ack(roundId, offset, frameSha256, reportId = null) {
    return this._request('POST', '/v1/joint/ack', {
      round_id: roundId,
      offset,
      frame_sha256: frameSha256,
      report_id: reportId,
    });
  }

  async acks(roundId) {
    return this._request('GET', `/v1/joint/acks?round_id=${encodeURIComponent(roundId)}`);
  }

  async results(roundId) {
    return this._request('GET', `/v1/joint/results?round_id=${encodeURIComponent(roundId)}`);
  }

  async listRounds() {
    return this._request('GET', '/v1/joint/rounds');
  }
}

