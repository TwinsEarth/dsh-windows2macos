/**
 * v3.9.8 receiver-side verification and canonical control-state hashes.
 *
 * Three layers are pinned here:
 *  1. the canonical projection itself (order independence, derived stage, no tally in the state hash);
 *  2. the protocol functions that consume tally / close / abort summaries;
 *  3. the service entry point, which must reject a tampered frame before any state moves.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { generateKeyPairSync } from 'node:crypto';

import { buildRelayFrame } from '../src/util/joint-frame.mjs';
import {
  canonicalStage,
  finalPlanSha256,
  proposalSetSha256ForIds,
  sortedProposalIds,
  stateSha256For,
} from '../src/util/joint-canonical.mjs';
import {
  applyReceivedAbort,
  applyReceivedTallySummary,
  applyRelayClose,
  ROUND_STATUS,
} from '../src/plugin/fleet-joint/protocol.mjs';
import { createFleetJointService } from '../src/plugin/fleet-joint/service.mjs';
import { createFleetJointStore } from '../src/plugin/fleet-joint/store.mjs';

function keypair() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  return {
    privateKey,
    publicKeyBase64: publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64'),
  };
}

function makeRound(overrides = {}) {
  return {
    round_id: 'jr_receiver',
    status: ROUND_STATUS.SCORING,
    stage: 'scoring',
    initiator: { machine_id: 'm1' },
    participants: [{ machine_id: 'm1' }, { machine_id: 'm2' }],
    quorum: { min_votes: 2, min_participants: 2 },
    proposals: [
      { proposal_id: 'p1', machine_id: 'm1' },
      { proposal_id: 'p2', machine_id: 'm2' },
    ],
    ballots: {},
    events: [],
    updated_at: 0,
    ...overrides,
  };
}

describe('canonical control projection (joint-state-v2)', () => {
  it('hashes the proposal set independently of arrival order and duplicates', () => {
    assert.deepEqual(sortedProposalIds([{ proposal_id: 'b' }, { proposal_id: 'a' }, { proposal_id: 'b' }]), ['a', 'b']);
    assert.equal(proposalSetSha256ForIds(['p2', 'p1']), proposalSetSha256ForIds(['p1', 'p2']));
    const first = makeRound();
    const second = makeRound({ proposals: [...makeRound().proposals].reverse() });
    assert.equal(stateSha256For(first), stateSha256For(second));
  });

  it('derives the stage from the status instead of trusting the local stage field', () => {
    assert.equal(canonicalStage(ROUND_STATUS.TALLIED), 'tally');
    assert.equal(canonicalStage(ROUND_STATUS.RELEASE_READY), 'closed');
    const local = makeRound({ status: ROUND_STATUS.RUNNING, stage: 'verifying' });
    const remote = makeRound({ status: ROUND_STATUS.RUNNING, stage: 'execute' });
    assert.equal(stateSha256For(local), stateSha256For(remote));
  });

  it('keeps the tally out of the state hash so a tally can carry that hash', () => {
    const round = makeRound();
    const withTally = { ...round, relay_tally: { tally_id: 'tl_1' }, tally_sha256: 'f'.repeat(64) };
    assert.equal(stateSha256For(round), stateSha256For(withTally));
    const tallied = stateSha256For(round, { status: ROUND_STATUS.TALLIED, finalPlanSha256: null });
    assert.notEqual(tallied, stateSha256For(round));
  });

  it('hashes the final plan semantically, not by key order', () => {
    assert.equal(finalPlanSha256({ text: 'plan', winner: 'p1' }), finalPlanSha256({ winner: 'p1', text: 'plan' }));
    assert.notEqual(finalPlanSha256(null), finalPlanSha256({ text: 'plan' }));
  });
});

describe('received tally summary', () => {
  function tallyFor(round, overrides = {}) {
    return {
      tally_id: 'tl_1',
      winner_proposal_id: 'p1',
      ranking: [{ proposal_id: 'p1', total: 10 }],
      ballot_count: 2,
      quorum_met: true,
      state_sha256: stateSha256For(round, { status: ROUND_STATUS.TALLIED, finalPlanSha256: null }),
      ...overrides,
    };
  }

  it('accepts the initiator tally and never rebuilds a final plan from the winner', () => {
    const round = makeRound();
    const applied = applyReceivedTallySummary({ round, from: 'm1', tally: tallyFor(round), now: 1000 });
    assert.equal(applied.ok, true, JSON.stringify(applied));
    assert.equal(applied.round.relay_tally.winner_proposal_id, 'p1');
    assert.equal(applied.round.final_plan ?? null, null);
  });

  it('refuses a tally from a non-initiator', () => {
    const round = makeRound();
    const applied = applyReceivedTallySummary({ round, from: 'm2', tally: tallyFor(round) });
    assert.equal(applied.ok, false);
    assert.equal(applied.code, 'JOINT_TALLY_NOT_INITIATOR');
  });

  it('refuses a quorum claim the ballot count cannot support', () => {
    const round = makeRound();
    const applied = applyReceivedTallySummary({ round, from: 'm1', tally: tallyFor(round, { ballot_count: 0 }) });
    assert.equal(applied.ok, false);
    assert.equal(applied.code, 'JOINT_TALLY_QUORUM_MISMATCH');
  });

  it('refuses a tally whose state hash does not match the local projection', () => {
    const round = makeRound();
    const applied = applyReceivedTallySummary({ round, from: 'm1', tally: tallyFor(round, { state_sha256: 'a'.repeat(64) }) });
    assert.equal(applied.ok, false);
    assert.equal(applied.code, 'JOINT_RELAY_STATE_MISMATCH');
  });

  it('refuses a winner that is not in the local proposal pool', () => {
    const round = makeRound();
    const applied = applyReceivedTallySummary({ round, from: 'm1', tally: tallyFor(round, { winner_proposal_id: 'ghost' }) });
    assert.equal(applied.ok, false);
    assert.equal(applied.code, 'JOINT_TALLY_WINNER_UNKNOWN');
  });
});

describe('received close frame', () => {
  function closeFor(round, plan, overrides = {}) {
    const planSha = finalPlanSha256(plan);
    return {
      status: ROUND_STATUS.CLOSED,
      winner_proposal_id: 'p1',
      final_plan: plan,
      final_plan_sha256: planSha,
      state_sha256: stateSha256For(round, { status: ROUND_STATUS.CLOSED, finalPlanSha256: planSha }),
      ...overrides,
    };
  }

  it('accepts a close whose plan hash and state hash both match', () => {
    const round = makeRound({ status: ROUND_STATUS.TALLIED });
    const plan = { text: 'final plan' };
    const applied = applyRelayClose({ round, from: 'm1', ...closeFor(round, plan), now: 1000 });
    assert.equal(applied.ok, true, JSON.stringify(applied));
    assert.equal(applied.round.status, ROUND_STATUS.CLOSED);
    assert.equal(applied.round.final_plan.text, 'final plan');
  });

  it('refuses a plan that is not the one the close declares', () => {
    const round = makeRound({ status: ROUND_STATUS.TALLIED });
    const applied = applyRelayClose({ round, from: 'm1', ...closeFor(round, { text: 'final plan' }, { final_plan_sha256: 'b'.repeat(64) }) });
    assert.equal(applied.ok, false);
    assert.equal(applied.code, 'JOINT_RELAY_PLAN_HASH_MISMATCH');
  });

  it('refuses a close over a control state this machine cannot reproduce', () => {
    const round = makeRound({ status: ROUND_STATUS.TALLIED });
    const applied = applyRelayClose({ round, from: 'm1', ...closeFor(round, { text: 'final plan' }, { state_sha256: 'c'.repeat(64) }) });
    assert.equal(applied.ok, false);
    assert.equal(applied.code, 'JOINT_RELAY_STATE_MISMATCH');
  });

  it('refuses a close from a non-initiator', () => {
    const round = makeRound({ status: ROUND_STATUS.TALLIED });
    const applied = applyRelayClose({ round, from: 'm2', ...closeFor(round, { text: 'final plan' }) });
    assert.equal(applied.ok, false);
    assert.equal(applied.code, 'JOINT_CLOSE_NOT_INITIATOR');
  });

  it('closes a round that has no final plan with the canonical null hash', () => {
    const round = makeRound({ status: ROUND_STATUS.TALLIED });
    const applied = applyRelayClose({
      round,
      from: 'm1',
      status: ROUND_STATUS.CLOSED,
      winner_proposal_id: null,
      final_plan: null,
      final_plan_sha256: finalPlanSha256(null),
      state_sha256: stateSha256For(round, { status: ROUND_STATUS.CLOSED, finalPlanSha256: finalPlanSha256(null) }),
    });
    assert.equal(applied.ok, true, JSON.stringify(applied));
    assert.equal(applied.round.final_plan, null);
  });
});

describe('received abort frame', () => {
  it('cancels only on the initiator word', () => {
    const round = makeRound();
    const refused = applyReceivedAbort({ round, from: 'm2', reason_code: 'operator_abort' });
    assert.equal(refused.ok, false);
    assert.equal(refused.code, 'JOINT_ABORT_NOT_INITIATOR');
    const applied = applyReceivedAbort({ round, from: 'm1', reason_code: 'operator_abort', now: 1000 });
    assert.equal(applied.ok, true, JSON.stringify(applied));
    assert.equal(applied.round.status, ROUND_STATUS.CANCELLED);
  });
});

describe('service entry point verification', () => {
  const MACHINES = [
    { machine_id: 'm1', name: 'ToFuture' },
    { machine_id: 'm2', name: 'macmini' },
  ];

  async function makeService() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w2m-joint-398-'));
    const service = createFleetJointService({
      store: createFleetJointStore({ stateDir: dir }),
      machineId: 'm1',
      machineName: 'ToFuture',
      bus: {
        state: () => ({ ready: true, has_on_message: true, reason: null }),
        attach: () => ({ ok: true }),
        detach: () => ({ ok: true }),
        broadcast: async ({ peers }) => ({ ok: true, sent: peers, failed: [] }),
      },
      now: () => 1000,
    });
    const opened = await service.open({
      mode: 'planB',
      task: { title: 'receiver verification', brief: 'reject tampered frames' },
      participants: MACHINES,
    });
    assert.equal(opened.ok, true, JSON.stringify(opened));
    service.relayControl = {
      available: true,
      bus: {},
      relayId: 'relay-1',
      readContent: async () => ({ ok: true, content: { payload: {} } }),
      readRef: async () => ({ ok: true, content: { payload: {} } }),
    };
    return { dir, service, roundId: opened.round.round_id };
  }

  function heartbeat(roundId, keys, seq = 1) {
    const built = buildRelayFrame({
      round_id: roundId,
      from: 'm2',
      type: 'heartbeat',
      seq,
      body: { transport_state: 'active', stage: 'collecting', offset: seq - 1, lease_ms: 30_000 },
      signer: { privateKey: keys.privateKey, keyId: 'm2' },
    });
    assert.equal(built.ok, true, JSON.stringify(built));
    return built.frame;
  }

  it('applies a properly signed frame and rejects the same frame after tampering', async () => {
    const keys = keypair();
    const { dir, service, roundId } = await makeService();
    try {
      service.rememberRelayMemberKeys({ member_keys: [{ device_id: 'm2', public_key: keys.publicKeyBase64 }] });
      const frame = heartbeat(roundId, keys);
      const accepted = await service.ingestRelayFrame(frame);
      assert.equal(accepted.ok, true, JSON.stringify(accepted));
      const tampered = { ...frame, body: { ...frame.body, offset: 99 } };
      const rejected = await service.ingestRelayFrame(tampered);
      assert.equal(rejected.ok, false);
      assert.equal(rejected.code, 'JOINT_RELAY_FRAME_ID_MISMATCH');
      const forgedValue = (frame.sig.value[0] === 'A' ? 'B' : 'A') + frame.sig.value.slice(1);
      const forged = { ...frame, sig: { ...frame.sig, value: forgedValue } };
      const forgedResult = await service.ingestRelayFrame(forged);
      assert.equal(forgedResult.ok, false);
      assert.equal(forgedResult.code, 'JOINT_RELAY_SIGNATURE_INVALID');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses a participant frame when no author key is registered', async () => {
    const keys = keypair();
    const { dir, service, roundId } = await makeService();
    try {
      const rejected = await service.ingestRelayFrame(heartbeat(roundId, keys));
      assert.equal(rejected.ok, false);
      assert.equal(rejected.code, 'JOINT_RELAY_KEY_UNREGISTERED');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('pins the first key and refuses every frame after a key substitution', async () => {
    const keys = keypair();
    const { dir, service, roundId } = await makeService();
    try {
      service.rememberRelayMemberKeys({ member_keys: [{ device_id: 'm2', public_key: keys.publicKeyBase64 }] });
      service.rememberRelayMemberKeys({ member_keys: [{ device_id: 'm2', public_key: keypair().publicKeyBase64 }] });
      const rejected = await service.ingestRelayFrame(heartbeat(roundId, keys));
      assert.equal(rejected.ok, false);
      assert.equal(rejected.code, 'JOINT_RELAY_KEY_CONFLICT');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('adopts a terminal projection only when its state hash matches the declared status', async () => {
    const keys = keypair();
    const { dir, service, roundId } = await makeService();
    try {
      service.rememberRelayMemberKeys({ member_keys: [{ device_id: 'm2', public_key: keys.publicKeyBase64 }] });
      const stored = service.requireRound(roundId).round;
      // m2 is a participant but not the initiator; the projection is advisory metadata, so any
      // participant may carry it. The body uses `round_status`, the field the publisher writes.
      const body = {
        round_status: ROUND_STATUS.CLOSED,
        stage: 'closed',
        proposal_set_sha256: proposalSetSha256ForIds(stored.proposals.map((p) => p.proposal_id)),
        proposal_ids: sortedProposalIds(stored.proposals),
        ballot_counts: {},
        final_plan_sha256: finalPlanSha256(stored.final_plan ?? null),
        tally_sha256: null,
        state_sha256: stateSha256For(stored, { status: ROUND_STATUS.CLOSED }),
        offset: 0,
      };
      const built = buildRelayFrame({
        round_id: roundId,
        from: 'm2',
        type: 'round_state_manifest',
        seq: 1,
        body,
        signer: { privateKey: keys.privateKey, keyId: 'm2' },
      });
      assert.equal(built.ok, true, JSON.stringify(built));
      const applied = await service.ingestRelayFrame(built.frame);
      assert.equal(applied.ok, true, JSON.stringify(applied));
      assert.equal(applied.accepted, true);
      assert.equal(service.requireRound(roundId).round.status, ROUND_STATUS.CLOSED);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
