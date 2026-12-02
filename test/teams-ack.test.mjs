import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  TEAM_DATA_ACK_TIMEOUT_MAX_MS,
  TeamsDataPlane,
} from '../src/plugin/teams/data-plane.mjs';

function pool(handler = () => ({ ok: true })) {
  const sent = [];
  const listeners = new Set();
  return {
    sent,
    send: async (peer, payload) => {
      sent.push({ peer, payload });
      return handler(peer, payload, sent.length);
    },
    onMessage: (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    emit: (event) => {
      for (const listener of listeners) listener(event);
    },
  };
}

const entry = { peer: 'IM2A', transfer_id: 't-1', task_id: 'task-1' };
const sha = 'a'.repeat(64);

describe('Teams data plane ACK resilience', () => {
  it('scales the ACK budget with artifact size and caps it', () => {
    const plane = new TeamsDataPlane({ pool: pool() });
    assert.equal(plane._ackBudgetFor(0), 30_000);
    assert.equal(plane._ackBudgetFor(1024 * 1024), 46_000);
    assert.equal(plane._ackBudgetFor(64 * 1024 * 1024), TEAM_DATA_ACK_TIMEOUT_MAX_MS);
    assert.equal(new TeamsDataPlane({ pool: pool(), ackTimeoutMs: 0 })._ackBudgetFor(1024 * 1024), 0);
  });

  it('retries a failed ACK send before reporting failure', async () => {
    let attempts = 0;
    const fake = pool(() => {
      attempts += 1;
      return attempts === 1 ? { ok: false, code: 'WEBRTC_SEND_FAILED' } : { ok: true };
    });
    const plane = new TeamsDataPlane({ pool: fake });
    await plane._sendAck(entry, sha, 5, true, null);
    assert.equal(attempts, 2);
    assert.equal(plane.stats.acks_sent, 1);
  });

  it('answers an ack_request with the cached ACK instead of re-running the sink write', async () => {
    const fake = pool();
    const plane = new TeamsDataPlane({ pool: fake });
    await plane._sendAck(entry, sha, 5, true, null);
    assert.equal(fake.sent.length, 1);
    fake.emit({
      peer: 'IM2A',
      payload: { type: 'team.artifact.ack_request', transfer_id: 't-1', sha256: sha },
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(fake.sent.length, 2);
    assert.equal(fake.sent[1].payload.type, 'team.artifact.ack');
    assert.equal(fake.sent[1].payload.transfer_id, 't-1');
    assert.equal(fake.sent[1].payload.ok, true);
  });

  it('ignores an ack_request for an unknown transfer', async () => {
    const fake = pool();
    new TeamsDataPlane({ pool: fake });
    fake.emit({ peer: 'IM2A', payload: { type: 'team.artifact.ack_request', transfer_id: 'missing' } });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(fake.sent.length, 0);
  });
});
