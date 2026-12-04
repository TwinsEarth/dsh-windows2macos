/**
 * P0 红线回归：PlanB 联合帧严格 P2P-only。
 *
 * - 默认/唯一传输就是 P2P；不存在 relay_e2e 选项，joint 服务层不得触达任何 relay/HTTP 通道。
 * - 失败具名且逐机一行（peer / code / detail / retryable）。
 * - 明确不可用（池缺席、自机、provider 未就绪、同步抛错）立即失败，不空等超时预算。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { describe, it } from 'node:test';

import { createFleetJointStore } from '../src/plugin/fleet-joint/store.mjs';
import { createFleetJointService } from '../src/plugin/fleet-joint/service.mjs';
import { createFleetJointP2PBus } from '../src/plugin/fleet-joint/p2p-bus.mjs';

const MACHINES = [
  { machine_id: 'm1', name: 'ToFuture' },
  { machine_id: 'm2', name: 'macmini' },
  { machine_id: 'm3', name: 'IM2A' },
  { machine_id: 'm4', name: 'HSD' },
];

function makeService({ bus = null, nowRef = { value: 1_000 }, extra = {} }) {
  const dir = mkdtempSync(join(tmpdir(), 'fleet-joint-p2p-'));
  const store = createFleetJointStore({ stateDir: dir });
  const service = createFleetJointService({
    store,
    machineId: MACHINES[0].machine_id,
    machineName: MACHINES[0].name,
    bus,
    now: () => nowRef.value,
    ...extra,
  });
  return { dir, store, service };
}

function readyBus() {
  return {
    state: () => ({ ready: true, has_on_message: true, reason: null }),
    attach: () => ({ ok: true }),
    detach: () => ({ ok: true }),
    broadcast: async ({ peers }) => ({ ok: true, sent: peers, failed: [], delivery: [] }),
  };
}

describe('P2P-only 负向断言：联合帧永不经过 relay', () => {
  it('开一轮 PlanB 全程零 relay 调用、零 fetch；残留 relay 选项不被服务层存储', async () => {
    const relaySpy = {
      postCalls: 0,
      getJsonCalls: 0,
      postJsonCalls: 0,
      post() {
        this.postCalls += 1;
        throw new Error('relay post must not be called');
      },
      getJson() {
        this.getJsonCalls += 1;
        throw new Error('relay getJson must not be called');
      },
      postJson() {
        this.postJsonCalls += 1;
        throw new Error('relay postJson must not be called');
      },
    };
    const fetchCalls = { count: 0 };
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (...args) => {
      fetchCalls.count += 1;
      throw new Error(`fetch must not be called: ${String(args[0])}`);
    };
    const { dir, service } = makeService({
      bus: readyBus(),
      extra: { relayChannel: relaySpy, fleetKey: 'stray-fleet-key', relayE2E: relaySpy },
    });
    try {
      const opened = await service.open({
        mode: 'planB',
        task: { title: '四机联合方案', brief: 'P2P-only 回归' },
        participants: MACHINES,
      });
      assert.equal(opened.ok, true, JSON.stringify(opened));
      assert.equal(relaySpy.postCalls, 0, 'relay post 零调用');
      assert.equal(relaySpy.getJsonCalls, 0, 'relay getJson 零调用');
      assert.equal(relaySpy.postJsonCalls, 0, 'relay postJson 零调用');
      assert.equal(fetchCalls.count, 0, 'fetch 零调用');
      // 服务层不得保留任何 relay/密钥类自有状态。
      assert.equal(service.relayE2E, undefined);
      assert.equal(service.fleetKey, undefined);
      assert.equal(service.relayChannel, undefined);
    } finally {
      globalThis.fetch = originalFetch;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('失败诊断：逐机一行，code/detail/retryable 可观察', () => {
  it('invite 部分失败时，对外返回面携带逐机 delivery 行与 retryable 标注', async () => {
    const bus = {
      state: () => ({ ready: true, has_on_message: true, reason: null }),
      attach: () => ({ ok: true }),
      detach: () => ({ ok: true }),
      broadcast: async () => ({
        ok: false,
        code: 'JOINT_P2P_PARTIAL',
        sent: ['m2'],
        failed: [
          { peer: 'm3', code: 'JOINT_P2P_SEND_TIMEOUT', detail: 'ice 未连通' },
          { peer: 'm4', code: 'JOINT_FRAME_TOO_LARGE', detail: null },
        ],
        delivery: [
          { peer: 'm2', ok: true, code: null, detail: null, bytes: 12, retryable: true },
          { peer: 'm3', ok: false, code: 'JOINT_P2P_SEND_TIMEOUT', detail: 'ice 未连通', bytes: null, retryable: true },
          { peer: 'm4', ok: false, code: 'JOINT_FRAME_TOO_LARGE', detail: null, bytes: null, retryable: false },
        ],
      }),
    };
    const { dir, service } = makeService({ bus });
    try {
      const opened = await service.open({
        mode: 'planB',
        task: { title: '部分失败轮', brief: '逐机诊断' },
        participants: MACHINES,
      });
      assert.equal(opened.ok, false);
      assert.equal(opened.code, 'JOINT_P2P_PARTIAL');
      const delivery = opened.detail.delivery;
      assert.equal(delivery.length, 3);
      const byPeer = Object.fromEntries(delivery.map((row) => [row.peer, row]));
      assert.equal(byPeer.m3.code, 'JOINT_P2P_SEND_TIMEOUT');
      assert.equal(byPeer.m3.detail, 'ice 未连通');
      assert.equal(byPeer.m3.retryable, true);
      assert.equal(byPeer.m4.code, 'JOINT_FRAME_TOO_LARGE');
      assert.equal(byPeer.m4.retryable, false, '形状问题不可重试');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('池缺席：broadcast 整组失败具名 JOINT_P2P_UNAVAILABLE，不触达 relay', async () => {
    const { dir, service } = makeService({ bus: null });
    try {
      const opened = await service.open({
        mode: 'planB',
        task: { title: '无池轮', brief: 'fail-closed' },
        participants: MACHINES,
      });
      assert.equal(opened.ok, false);
      assert.equal(opened.code, 'JOINT_P2P_UNAVAILABLE');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('快速失败：明确不可用不空等超时预算', () => {
  it('pool 显式未就绪 → 立即 JOINT_P2P_PROVIDER_UNAVAILABLE，远早于发送上限', async () => {
    const bus = createFleetJointP2PBus({
      getPool: () => ({ available: false, send: async () => ({ ok: true }) }),
      selfMachineId: 'm1',
      sendTimeoutMs: 45_000,
    });
    const started = Date.now();
    const result = await bus.broadcast({ peers: ['m2', 'm3'], frame: { round_id: 'r1', from: 'm1' } });
    const elapsed = Date.now() - started;
    assert.equal(result.ok, false);
    assert.ok(result.delivery.every((row) => row.code === 'JOINT_P2P_PROVIDER_UNAVAILABLE'));
    assert.ok(elapsed < 1_000, `不应等待 45s 预算，实际 ${elapsed}ms`);
  });

  it('pool.send 同步抛错 → 立即 JOINT_P2P_SEND_FAILED，不进超时等待', async () => {
    const bus = createFleetJointP2PBus({
      getPool: () => ({
        available: true,
        state: () => ({ ready: true }),
        send: () => {
          throw new Error('provider spawn failed');
        },
      }),
      selfMachineId: 'm1',
      sendTimeoutMs: 45_000,
    });
    const started = Date.now();
    const result = await bus.sendTo('m2', { round_id: 'r1', from: 'm1' });
    const elapsed = Date.now() - started;
    assert.equal(result.ok, false);
    assert.equal(result.code, 'JOINT_P2P_SEND_FAILED');
    assert.match(result.detail, /provider spawn failed/);
    assert.ok(elapsed < 1_000, `不应等待超时预算，实际 ${elapsed}ms`);
  });

  it('自机 peer 被过滤，不产生投递行', async () => {
    const bus = createFleetJointP2PBus({
      getPool: () => ({ available: true, send: async () => ({ ok: true }) }),
      selfMachineId: 'm1',
    });
    const result = await bus.broadcast({ peers: ['m1', 'm2'], frame: { round_id: 'r1', from: 'm1' } });
    assert.equal(result.ok, true);
    assert.deepEqual(result.sent, ['m2']);
    assert.equal(result.delivery.length, 1);
    assert.equal(result.delivery[0].peer, 'm2');
  });
});
