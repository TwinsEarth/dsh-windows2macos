/** P2P-only 提案总线：无 relay 回落、帧完整性、部分失败具名、超时。 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  buildFrame,
  createFleetJointP2PBus,
  FRAME_TYPE,
  JOINT_P2P_DEFAULT_SEND_TIMEOUT_MS,
  parseFrame,
} from '../src/plugin/fleet-joint/p2p-bus.mjs';

function frame(from = 'm1') {
  return buildFrame({
    round_id: 'jr_aabbccddeeff001122334455',
    from,
    type: FRAME_TYPE.PROPOSAL,
    body: { proposal: { proposal_id: 'pr_1', machine_id: from } },
    now: 1_000,
  });
}

describe('P2P 提案帧', () => {
  it('构建后可解析；篡改 body 会被 frame_id 校验拒绝', () => {
    const built = frame();
    assert.equal(built.ok, true, JSON.stringify(built));
    const parsed = parseFrame(built.serialized);
    assert.equal(parsed.ok, true, JSON.stringify(parsed));
    const fromBytes = parseFrame(new TextEncoder().encode(built.serialized));
    assert.equal(fromBytes.ok, true, 'real pool payloads are Uint8Array, not just Buffer/string');
    const tampered = JSON.parse(built.serialized);
    tampered.body.proposal.proposal_id = 'pr_tampered';
    const rejected = parseFrame(JSON.stringify(tampered));
    assert.equal(rejected.ok, false);
    assert.equal(rejected.code, 'JOINT_FRAME_ID_MISMATCH');
  });

  it('超过 1 MiB 的帧在发送前拒绝', () => {
    const built = buildFrame({
      round_id: 'jr_aabbccddeeff001122334455',
      from: 'm1',
      type: FRAME_TYPE.PROPOSAL,
      body: { proposal: { text: 'x'.repeat(1024 * 1024 + 10) } },
    });
    assert.equal(built.ok, false);
    assert.equal(built.code, 'JOINT_FRAME_TOO_LARGE');
  });
});

describe('P2P 提案总线', () => {
  it('默认发送窗口覆盖 WebRTC 的 30s 连接窗口，不在建链完成前抢先判超时', () => {
    assert.ok(
      JOINT_P2P_DEFAULT_SEND_TIMEOUT_MS >= 45_000,
      `default send timeout must exceed the 30s transport connect timeout, got ${JOINT_P2P_DEFAULT_SEND_TIMEOUT_MS}`,
    );
  });

  it('没有共享 pool 时 broadcast 返回 JOINT_P2P_UNAVAILABLE，绝不调用任何 relay/HTTP', async () => {
    const bus = createFleetJointP2PBus({ getPool: () => null, selfMachineId: 'm1' });
    const sent = await bus.broadcast({ peers: ['m2', 'm3'], frame: frame().frame });
    assert.equal(sent.ok, false);
    assert.equal(sent.code, 'JOINT_P2P_UNAVAILABLE');
    assert.equal(sent.sent.length, 0);
  });

  it('pool 存在时只调用 pool.send；部分失败具名返回，不静默降级', async () => {
    const calls = [];
    const pool = {
      send: async (peer, payload) => {
        calls.push({ peer, payload });
        if (peer === 'm4') return { ok: false, code: 'WEBRTC_PEER_OFFLINE' };
        return { ok: true, bytes: payload.length };
      },
      onMessage: () => () => {},
    };
    const bus = createFleetJointP2PBus({ getPool: () => pool, selfMachineId: 'm1' });
    const sent = await bus.broadcast({ peers: ['m1', 'm2', 'm3', 'm4'], frame: frame().frame });
    assert.equal(sent.ok, false);
    assert.equal(sent.code, 'JOINT_P2P_PARTIAL');
    assert.deepEqual(sent.sent, ['m2', 'm3']);
    assert.deepEqual(
      sent.failed.map((entry) => entry.peer),
      ['m4'],
    );
    assert.deepEqual(
      calls.map((entry) => entry.peer),
      ['m2', 'm3', 'm4'],
      'self must be filtered, no relay fallback',
    );
  });

  it('attach 后解析入站帧并回调；非本协议帧被忽略', () => {
    let handler = null;
    const pool = {
      send: async () => ({ ok: true }),
      onMessage: (fn) => {
        handler = fn;
        return () => {
          handler = null;
        };
      },
    };
    const received = [];
    const bus = createFleetJointP2PBus({ getPool: () => pool, selfMachineId: 'm1' });
    bus.onFrame = (value, peer) => received.push({ value, peer });
    assert.equal(bus.attach().ok, true);
    handler({ peer: 'm2', payload: Buffer.from(frame('m2').serialized) });
    handler({ peer: 'm3', payload: Buffer.from('{"hello":"world"}') });
    assert.equal(received.length, 1);
    assert.equal(received[0].value.type, FRAME_TYPE.PROPOSAL);
    assert.equal(received[0].peer, 'm2');
    bus.detach();
    assert.equal(handler, null);
  });

  it('共享 pool 被替换后 attach 重新订阅新 pool，不继续监听旧池', () => {
    const handlers = [];
    const unsubscribed = [];
    const makePool = (name) => ({
      send: async () => ({ ok: true }),
      onMessage: (fn) => {
        const entry = { name, fn, active: true };
        handlers.push(entry);
        return () => {
          entry.active = false;
          unsubscribed.push(name);
        };
      },
    });
    let current = makePool('old');
    const received = [];
    const bus = createFleetJointP2PBus({ getPool: () => current, selfMachineId: 'm1' });
    bus.onFrame = (value) => received.push(value);
    assert.equal(bus.attach().attached, true);
    current = makePool('new');
    assert.equal(bus.attach().attached, true);
    assert.deepEqual(unsubscribed, ['old'], 'old subscription must be released');
    const deliver = (name, peer) => {
      const entry = handlers.find((candidate) => candidate.name === name);
      if (entry?.active === true) entry.fn({ peer, payload: Buffer.from(frame(peer).serialized) });
    };
    deliver('new', 'm2');
    assert.equal(received.length, 1);
    deliver('old', 'm3');
    assert.equal(received.length, 1, 'stale pool must not deliver');
  });
});
