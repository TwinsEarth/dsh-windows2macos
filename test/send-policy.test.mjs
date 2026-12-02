/**
 * Send-path policy: plan derivation, ICE filtering, mandatory switch on a failed send, and the
 * cooldown probe that steps back up to a preferred path.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_PLAN_COOLDOWN_MS,
  SEND_PLAN_ID,
  SEND_POLICY_CODE,
  createPeerSendPolicy,
  deriveSendPlans,
  filterIceServersForPlan,
  hasTurnServer,
} from '../src/agent/webrtc/send-policy.mjs';

const STUN = { urls: ['stun:stun.example:3478'] };
const TURN = { urls: ['turn:turn.example:3478'], username: 'u', credential: 'p' };
const TURNS = { urls: ['turns:turn.example:5349'], username: 'u', credential: 'p' };

describe('send policy plans', () => {
  it('puts the historical all-ICE plan first and the forced relay second', () => {
    const plans = deriveSendPlans({});
    assert.deepEqual(
      plans.map((plan) => [plan.id, plan.kind, plan.ice]),
      [
        [SEND_PLAN_ID.P2P, 'p2p', 'all'],
        [SEND_PLAN_ID.TURN, 'turn', 'relay'],
      ],
    );
    assert.equal(plans[0].transport.iceTransportPolicy, 'all');
    assert.equal(plans[1].transport.iceTransportPolicy, 'relay');
    assert.equal(plans[1].transport.preferP2p, false);
  });

  it('drops the relay plan when relay is forbidden', () => {
    const plans = deriveSendPlans({ allowRelay: false });
    assert.equal(plans.length, 1);
    assert.equal(plans[0].id, SEND_PLAN_ID.P2P);
    assert.equal(plans[0].transport.allowRelay, false);
  });

  it('keeps TURN servers for a relay plan and drops them for a direct one', () => {
    const servers = [STUN, TURN, TURNS];
    assert.deepEqual(filterIceServersForPlan(servers, 'relay'), [TURN, TURNS]);
    assert.deepEqual(filterIceServersForPlan(servers, 'direct'), [STUN]);
    assert.deepEqual(filterIceServersForPlan(servers, 'all'), servers);
    assert.deepEqual(filterIceServersForPlan([STUN], 'relay'), []);
  });

  it('recognizes TURN servers in both array and string shapes', () => {
    assert.equal(hasTurnServer([TURN]), true);
    assert.equal(hasTurnServer([STUN]), false);
    assert.equal(hasTurnServer([{ urls: 'turns:turn.example:5349' }]), true);
    assert.equal(hasTurnServer([]), false);
    assert.equal(hasTurnServer(null), false);
  });

  it('refuses to build a policy with no plans', () => {
    const policy = createPeerSendPolicy({ plans: [] });
    assert.equal(policy.ok, false);
    assert.equal(policy.code, SEND_POLICY_CODE.NO_PLAN);
  });
});

describe('send policy switching', () => {
  it('starts on the preferred plan and switches only when that plan fails', () => {
    const policy = createPeerSendPolicy({ peer: 'b', plans: deriveSendPlans({}) });
    assert.equal(policy.ok, true);
    assert.equal(policy.activePlan().id, SEND_PLAN_ID.P2P);
    policy.observe({ ok: true, rttMs: 20 });
    assert.equal(policy.activePlan().id, SEND_PLAN_ID.P2P);
    const switched = policy.fail(SEND_PLAN_ID.P2P);
    assert.equal(switched.action, 'switch');
    assert.equal(switched.to, SEND_PLAN_ID.TURN);
    assert.equal(policy.activePlan().id, SEND_PLAN_ID.TURN);
  });

  it('reports exhausted when the last plan fails, and stays there', () => {
    const policy = createPeerSendPolicy({ peer: 'b', plans: deriveSendPlans({}) });
    policy.fail(SEND_PLAN_ID.P2P);
    const second = policy.fail(SEND_PLAN_ID.TURN);
    assert.equal(second.action, 'exhausted');
    assert.equal(policy.activePlan().id, SEND_PLAN_ID.TURN);
    const snapshot = policy.snapshot();
    assert.equal(snapshot.plans.find((plan) => plan.id === SEND_PLAN_ID.TURN).tier, 'cold');
    assert.equal(snapshot.switches, 1);
  });

  it('recovers a probe only after the cooldown, and only back to a preferred plan', () => {
    let now = 1_000;
    const policy = createPeerSendPolicy({ peer: 'b', plans: deriveSendPlans({}), cooldownMs: 500, now: () => now });
    policy.fail(SEND_PLAN_ID.P2P);
    assert.equal(policy.activePlan().id, SEND_PLAN_ID.TURN);

    now += 100;
    assert.deepEqual(policy.maybeRecover(), { action: 'stay' });
    assert.equal(policy.activePlan().id, SEND_PLAN_ID.TURN);

    now += DEFAULT_PLAN_COOLDOWN_MS;
    const recovered = policy.maybeRecover();
    assert.equal(recovered.action, 'switch');
    assert.equal(recovered.to, SEND_PLAN_ID.P2P);
    assert.equal(policy.activePlan().id, SEND_PLAN_ID.P2P);
    // The retired timestamp is cleared, so a second call does not switch again.
    assert.deepEqual(policy.maybeRecover(), { action: 'stay' });
  });

  it('treats a successful send on the active plan as proof that the plan is alive again', () => {
    const policy = createPeerSendPolicy({ peer: 'b', plans: deriveSendPlans({}) });
    policy.observe({ ok: false });
    // A single failed send retires nothing; the tier stays hot until the caller retires the plan.
    policy.fail(SEND_PLAN_ID.P2P);
    policy.fail(SEND_PLAN_ID.TURN);
    const coldBefore = policy.snapshot().plans.find((plan) => plan.id === SEND_PLAN_ID.TURN);
    assert.equal(coldBefore.tier, 'cold');
    policy.observe({ planId: SEND_PLAN_ID.TURN, ok: true, rttMs: 90 });
    const after = policy.snapshot().plans.find((plan) => plan.id === SEND_PLAN_ID.TURN);
    assert.notEqual(after.tier, 'cold');
  });
});
