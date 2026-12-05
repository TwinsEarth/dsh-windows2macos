/**
 * v3.9.9 receipts: paged ballots, report acknowledgements, merge announcements and transport leases.
 *
 * The version closes four gaps that used to be schema-only: a ballot bigger than one frame, the ack
 * of a report, the approval bound to a merge, and the lease that separates "still pulling" from
 * "gone". Each layer is pinned where it decides something:
 *  1. the pure functions, which own the failure codes;
 *  2. the publisher, which must refuse to emit a frame it cannot justify;
 *  3. the service entry point, which must move state only for a frame it has verified.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, generateKeyPairSync } from 'node:crypto';

import { buildRelayFrame } from '../src/util/joint-frame.mjs';
import { finalPlanSha256 } from '../src/util/joint-canonical.mjs';
import { ROUND_STATUS } from '../src/plugin/fleet-joint/protocol.mjs';
import { JointRelayControl } from '../src/plugin/fleet-joint/relay-control.mjs';
import { createFleetJointService } from '../src/plugin/fleet-joint/service.mjs';
import { createFleetJointStore } from '../src/plugin/fleet-joint/store.mjs';
import {
  JOINT_BALLOT_MAX_PAGES,
  acceptBallotPage,
  ackLag,
  applyReceivedHeartbeat,
  applyReceivedMergeReady,
  applyReceivedMergeResult,
  applyReceivedReportAck,
  assertMergeAllowed,
  canonicalBallotSha256,
  checkCloseMissingMachines,
  chunkBallot,
  clearBallotPages,
  incompleteBallots,
  missingMachinesAtClose,
  peerLiveness,
  quorumState,
  reportAckState,
  roundOutcome,
} from '../src/plugin/fleet-joint/relay-receipts.mjs';

function keypair() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  return {
    privateKey,
    publicKeyBase64: publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64'),
  };
}

const APPROVAL_SHA = 'a'.repeat(64);

function approval(overrides = {}) {
  return {
    approval_sha256: APPROVAL_SHA,
    stage: 'final',
    expires_at: new Date(5_000_000).toISOString(),
    plan_sha256: 'b'.repeat(64),
    ...overrides,
  };
}

function makeRound(overrides = {}) {
  return {
    round_id: 'jr_receipts',
    status: ROUND_STATUS.SCORING,
    stage: 'scoring',
    initiator: { machine_id: 'm1' },
    participants: [{ machine_id: 'm1' }, { machine_id: 'm2' }, { machine_id: 'm3' }],
    quorum: { min_votes: 2, min_participants: 2 },
    judge_machine_id: null,
    proposals: [{ proposal_id: 'p1', machine_id: 'm1' }, { proposal_id: 'p2', machine_id: 'm2' }],
    ballots: {},
    advisory_ballots: {},
    abandoned_machines: [],
    final_plan: { text: 'final plan', winner_proposal_id: 'p1' },
    reports: [],
    events: [],
    updated_at: 0,
    ...overrides,
  };
}

function items(count, prefix = 'p') {
  return Array.from({ length: count }, (_, index) => ({
    proposal_id: `${prefix}${index + 1}`,
    total: 80 - index,
    verdict: 'approve',
    reason_code: 'QUALITY',
  }));
}

/** A 40-hex commit, which is the only shape the relay accepts. */
function commit(seed) {
  return seed.repeat(40).slice(0, 40);
}

/** A content-plane ref in the only shape the relay accepts. */
function gitRef(roundId, name = 'final_plan', seed = 'd') {
  return {
    plane: 'git',
    repo_id: 'TwinsEarth/joint-content',
    ref: `refs/w2m/joint/${roundId}/m1`,
    commit: commit('c'),
    path: `joint/${roundId}/final_plan/${name}.json`,
    blob_sha256: seed.repeat(64).slice(0, 64),
    blob_bytes: 10,
  };
}

/* ------------------------------------------------------------------ ballots */

describe('ballot paging', () => {
  it('splits a 40-item ballot into frame-sized pages that share one digest', () => {
    const all = items(40);
    const pages = chunkBallot('bl_1', all);
    assert.equal(pages.length, 3);
    assert.deepEqual(pages.map((page) => page.page), [1, 2, 3]);
    assert.deepEqual(pages.map((page) => page.pages), [3, 3, 3]);
    assert.equal(pages[0].items.length, 16);
    assert.equal(pages[2].items.length, 8);
    const digest = canonicalBallotSha256('bl_1', all);
    assert.deepEqual(pages.map((page) => page.ballot_sha256), [digest, digest, digest]);
    // The digest covers the full list, so a page cannot commit to a different ballot.
    assert.notEqual(digest, canonicalBallotSha256('bl_1', all.slice(0, 16)));
  });

  it('splits on the payload budget as well as the item count', () => {
    // Real ballot items are small, so this uses padded items to drive the size guard directly: the
    // contract is that the summed item bytes on one page stay inside the page budget.
    const fat = Array.from({ length: 10 }, (_, index) => ({
      proposal_id: `p${index + 1}`,
      total: 50,
      verdict: 'approve',
      reason_code: 'QUALITY',
      pad: 'x'.repeat(1000),
    }));
    const pages = chunkBallot('bl_fat', fat);
    assert.ok(pages.length > 1, 'the size budget must page before the item cap is reached');
    assert.equal(pages.reduce((sum, page) => sum + page.items.length, 0), fat.length);
    const byteOf = (item) => Buffer.byteLength(JSON.stringify(item), 'utf8');
    for (const page of pages) {
      const total = page.items.reduce((sum, item) => sum + byteOf(item), 0);
      assert.ok(total <= 4096, `page ${page.page} carries ${total} bytes`);
    }
  });

  it('returns no page for an empty ballot instead of publishing an empty one', () => {
    assert.deepEqual(chunkBallot('bl_empty', []), []);
  });

  it('accumulates pages until the last one and refuses a page that changed', () => {
    const all = items(20);
    const pages = chunkBallot('bl_p', all);
    const round = makeRound();
    const first = acceptBallotPage({ round, from: 'm2', body: pages[0], now: 1000 });
    assert.equal(first.ok, true);
    assert.equal(first.complete, false);
    assert.deepEqual(first.waiting_for, [2]);
    // The same page, byte-identical, is a retry and not a conflict.
    const retried = acceptBallotPage({ round: first.round, from: 'm2', body: pages[0], now: 1001 });
    assert.equal(retried.ok, true);
    assert.equal(retried.complete, false);
    // The same page with one score changed is a second vote for one ballot id.
    const tamperedBody = { ...pages[0], items: [{ ...pages[0].items[0], total: 1 }, ...pages[0].items.slice(1)] };
    const tampered = acceptBallotPage({ round: first.round, from: 'm2', body: tamperedBody, now: 1002 });
    assert.equal(tampered.ok, false);
    assert.equal(tampered.code, 'JOINT_BALLOT_PAGE_CONFLICT');
    const last = acceptBallotPage({ round: retried.round, from: 'm2', body: pages[1], now: 1003 });
    assert.equal(last.ok, true);
    assert.equal(last.complete, true);
    assert.deepEqual(last.items, all);
    assert.deepEqual(last.round.relay_ballot_pages, {});
  });

  it('refuses an assembled ballot whose pages do not hash to the declared digest', () => {
    const pages = chunkBallot('bl_h', items(20));
    const round = makeRound();
    const first = acceptBallotPage({ round, from: 'm2', body: pages[0], now: 1000 });
    // Page 2 carries page 1's digest but different bytes: the ballot was never committed to.
    const forged = { ...pages[1], items: [{ ...pages[1].items[0], total: 3 }] };
    const refused = acceptBallotPage({ round: first.round, from: 'm2', body: forged, now: 1001 });
    assert.equal(refused.ok, false);
    assert.equal(refused.code, 'JOINT_BALLOT_PAGE_HASH_MISMATCH');
    // The whole ballot is dropped, not half kept.
    assert.deepEqual(refused.detail.round.relay_ballot_pages, {});
  });

  it('refuses a page count beyond the receiver budget and holds an out-of-order page', () => {
    const body = chunkBallot('bl_x', items(1))[0];
    const tooMany = acceptBallotPage({
      round: makeRound(),
      from: 'm2',
      body: { ...body, pages: JOINT_BALLOT_MAX_PAGES + 1 },
    });
    assert.equal(tooMany.ok, false);
    assert.equal(tooMany.code, 'JOINT_BALLOT_PAGE_LIMIT');
    // Page 2 arriving first is ordinary reordering: it is held, not refused.
    const early = acceptBallotPage({ round: makeRound(), from: 'm2', body: { ...body, page: 2, pages: 2 }, now: 1000 });
    assert.equal(early.ok, true, JSON.stringify(early));
    assert.equal(early.complete, false);
    assert.deepEqual(early.waiting_for, [1]);
  });

  it('still accepts a single-page ballot hashed the 3.9.8 way', () => {
    const single = items(2);
    const round = makeRound();
    const legacyDigest = sha256Of(JSON.stringify({ ballot_id: 'bl_old', page: 1, pages: 1, items: single }));
    const accepted = acceptBallotPage({
      round,
      from: 'm2',
      body: { ballot_id: 'bl_old', page: 1, pages: 1, items: single, ballot_sha256: legacyDigest },
      now: 1000,
    });
    assert.equal(accepted.ok, true, JSON.stringify(accepted));
    assert.equal(accepted.complete, true);
  });

  it('lists an incomplete ballot so a tally can refuse it, and forgets it once applied', () => {
    const pages = chunkBallot('bl_inc', items(20));
    const first = acceptBallotPage({ round: makeRound(), from: 'm2', body: pages[0], now: 1000 });
    const pending = incompleteBallots(first.round);
    assert.equal(pending.length, 1);
    assert.equal(pending[0].ballot_id, 'bl_inc');
    assert.deepEqual(pending[0].missing_pages, [2]);
    const cleared = clearBallotPages({ round: first.round, from: 'm2', ballotId: 'bl_inc' });
    assert.equal(cleared.cleared, true);
    assert.deepEqual(incompleteBallots(cleared.round), []);
  });
});

function sha256Of(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/* ------------------------------------------------------- report receipt */

describe('report acknowledgements', () => {
  const report = { report_id: 'rp_1', machine_id: 'm1', status: 'running' };

  it('refuses an ack for a report this machine never saw', () => {
    const refused = applyReceivedReportAck({
      round: makeRound(),
      from: 'm2',
      body: { report_id: 'rp_unknown', ack: 'received', offset: 3 },
    });
    assert.equal(refused.ok, false);
    assert.equal(refused.code, 'JOINT_REPORT_ACK_UNKNOWN');
  });

  it('records an ack once and refuses a machine that flips its answer', () => {
    const round = makeRound({ reports: [report] });
    const first = applyReceivedReportAck({
      round,
      from: 'm2',
      body: { report_id: 'rp_1', ack: 'received', offset: 4 },
      now: 1000,
    });
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.equal(first.round.relay_report_acks.rp_1.m2.ack, 'received');
    const replay = applyReceivedReportAck({
      round: first.round,
      from: 'm2',
      body: { report_id: 'rp_1', ack: 'received', offset: 4 },
      now: 1001,
    });
    assert.equal(replay.ok, true);
    assert.equal(replay.reused, true);
    const flipped = applyReceivedReportAck({
      round: first.round,
      from: 'm2',
      body: { report_id: 'rp_1', ack: 'content_missing', offset: 4 },
      now: 1002,
    });
    assert.equal(flipped.ok, false);
    assert.equal(flipped.code, 'JOINT_REPORT_ACK_CONFLICT');
  });

  it('refuses a non-participant and never moves the round status', () => {
    const round = makeRound({ reports: [report] });
    const refused = applyReceivedReportAck({
      round,
      from: 'm9',
      body: { report_id: 'rp_1', ack: 'received', offset: 0 },
    });
    assert.equal(refused.ok, false);
    assert.equal(refused.code, 'JOINT_REPORT_ACK_NOT_PARTICIPANT');
    const applied = applyReceivedReportAck({
      round,
      from: 'm2',
      body: { report_id: 'rp_1', ack: 'received', offset: 0 },
      now: 1000,
    });
    assert.equal(applied.round.status, round.status);
  });

  it('separates pending, partial and complete instead of rounding up', () => {
    const round = makeRound({ reports: [report] });
    const pending = reportAckState({ round, report_id: 'rp_1' });
    assert.deepEqual(pending.expected, ['m2', 'm3']);
    assert.equal(pending.state, 'pending');
    assert.deepEqual(pending.missing, ['m2', 'm3']);

    const one = applyReceivedReportAck({
      round,
      from: 'm2',
      body: { report_id: 'rp_1', ack: 'received', offset: 1 },
      now: 1000,
    });
    const partial = reportAckState({ round: one.round, report_id: 'rp_1' });
    assert.equal(partial.state, 'partial');
    assert.deepEqual(partial.received, ['m2']);
    assert.deepEqual(partial.missing, ['m3']);

    const other = applyReceivedReportAck({
      round: one.round,
      from: 'm3',
      body: { report_id: 'rp_1', ack: 'content_missing', offset: 1 },
      now: 1001,
    });
    const missingContent = reportAckState({ round: other.round, report_id: 'rp_1' });
    // Everyone answered, but one of them could not read the content: that is not "complete".
    assert.equal(missingContent.state, 'partial');
    assert.deepEqual(missingContent.content_missing, ['m3']);
  });
});

/* ------------------------------------------------------------ merge gate */

describe('merge announcement and result', () => {
  const body = {
    merge_id: 'mg_1',
    approval_id: APPROVAL_SHA,
    approval_sha256: APPROVAL_SHA,
    approval_stage: 'final',
    approval_expires_at: 5_000_000,
    base_commit: commit('1'),
    patch_commit: commit('2'),
  };

  it('refuses an announcement from a machine that is not the initiator', () => {
    const refused = applyReceivedMergeReady({
      round: makeRound(),
      from: 'm2',
      body: { ...body, final_plan_sha256: finalPlanSha256(makeRound().final_plan) },
      localApproval: approval(),
    });
    assert.equal(refused.ok, false);
    assert.equal(refused.code, 'JOINT_MERGE_NOT_INITIATOR');
  });

  it('binds the announcement to this machine plan, approval hash, stage and expiry', () => {
    const round = makeRound();
    const planSha = finalPlanSha256(round.final_plan);
    const base = { round, from: 'm1', body: { ...body, final_plan_sha256: planSha } };

    const wrongPlan = applyReceivedMergeReady({
      ...base,
      body: { ...body, final_plan_sha256: finalPlanSha256({ other: true }) },
      localApproval: approval(),
    });
    assert.equal(wrongPlan.code, 'JOINT_MERGE_PLAN_MISMATCH');

    const noApproval = applyReceivedMergeReady({ ...base, localApproval: null });
    assert.equal(noApproval.code, 'JOINT_MERGE_APPROVAL_MISSING');

    const otherApproval = applyReceivedMergeReady({
      ...base,
      localApproval: approval({ approval_sha256: 'c'.repeat(64) }),
    });
    assert.equal(otherApproval.code, 'JOINT_MERGE_APPROVAL_MISMATCH');

    const analysisStage = applyReceivedMergeReady({ ...base, localApproval: approval({ stage: 'plan' }) });
    assert.equal(analysisStage.code, 'JOINT_MERGE_APPROVAL_STAGE');

    const otherExpiry = applyReceivedMergeReady({
      ...base,
      localApproval: approval({ expires_at: new Date(6_000_000).toISOString() }),
    });
    assert.equal(otherExpiry.code, 'JOINT_MERGE_APPROVAL_EXPIRY_MISMATCH');

    const expired = applyReceivedMergeReady({
      ...base,
      now: 5_000_001,
      localApproval: approval({ expires_at: new Date(5_000_000).toISOString() }),
    });
    assert.equal(expired.code, 'JOINT_MERGE_APPROVAL_EXPIRED');
  });

  it('records a valid announcement without merging anything', () => {
    const round = makeRound();
    const applied = applyReceivedMergeReady({
      round,
      from: 'm1',
      body: { ...body, final_plan_sha256: finalPlanSha256(round.final_plan) },
      localApproval: approval(),
      now: 1000,
    });
    assert.equal(applied.ok, true, JSON.stringify(applied));
    assert.equal(applied.round.relay_merge_ready.merge_id, 'mg_1');
    assert.equal(applied.round.relay_merge_ready.approval_expires_at, 5_000_000);
    assert.equal(applied.round.status, round.status);
    const gate = assertMergeAllowed({ round: applied.round, merge_id: 'mg_1', localApproval: approval(), now: 2000 });
    assert.equal(gate.ok, true, JSON.stringify(gate));
  });

  it('refuses a result for a merge that was never announced, or under another approval', () => {
    const unknown = applyReceivedMergeResult({
      round: makeRound(),
      from: 'm1',
      body: { merge_id: 'mg_9', approval_sha256: APPROVAL_SHA, status: 'merged', result_commit: commit('3'), tests: { total: 1, passed: 1, failed: 0, skipped: 0 } },
    });
    assert.equal(unknown.code, 'JOINT_MERGE_UNKNOWN');

    const round = makeRound();
    const ready = applyReceivedMergeReady({
      round,
      from: 'm1',
      body: { ...body, final_plan_sha256: finalPlanSha256(round.final_plan) },
      localApproval: approval(),
      now: 1000,
    });
    const mismatch = applyReceivedMergeResult({
      round: ready.round,
      from: 'm1',
      body: { merge_id: 'mg_1', approval_sha256: 'c'.repeat(64), status: 'merged', result_commit: commit('3'), tests: { total: 1, passed: 1, failed: 0, skipped: 0 } },
    });
    assert.equal(mismatch.code, 'JOINT_MERGE_APPROVAL_MISMATCH');
  });

  it('refuses "merged" without a commit or with a failing test run', () => {
    const round = makeRound();
    const ready = applyReceivedMergeReady({
      round,
      from: 'm1',
      body: { ...body, final_plan_sha256: finalPlanSha256(round.final_plan) },
      localApproval: approval(),
      now: 1000,
    });
    const noCommit = applyReceivedMergeResult({
      round: ready.round,
      from: 'm1',
      body: { merge_id: 'mg_1', approval_sha256: APPROVAL_SHA, status: 'merged', result_commit: null, tests: { total: 1, passed: 1, failed: 0, skipped: 0 } },
    });
    assert.equal(noCommit.code, 'JOINT_MERGE_RESULT_INVALID');
    const failing = applyReceivedMergeResult({
      round: ready.round,
      from: 'm1',
      body: { merge_id: 'mg_1', approval_sha256: APPROVAL_SHA, status: 'merged', result_commit: commit('3'), tests: { total: 9, passed: 8, failed: 1, skipped: 0 } },
    });
    assert.equal(failing.code, 'JOINT_MERGE_RESULT_INVALID');
    const conflict = applyReceivedMergeResult({
      round: ready.round,
      from: 'm1',
      body: { merge_id: 'mg_1', approval_sha256: APPROVAL_SHA, status: 'conflict', result_commit: null, tests: { total: 0, passed: 0, failed: 0, skipped: 0 } },
      now: 2000,
    });
    assert.equal(conflict.ok, true, JSON.stringify(conflict));
    assert.equal(conflict.round.relay_merge_result.status, 'conflict');
    const replayChanged = applyReceivedMergeResult({
      round: conflict.round,
      from: 'm1',
      body: { merge_id: 'mg_1', approval_sha256: APPROVAL_SHA, status: 'merged', result_commit: commit('3'), tests: { total: 1, passed: 1, failed: 0, skipped: 0 } },
      now: 3000,
    });
    assert.equal(replayChanged.code, 'JOINT_MERGE_RESULT_CONFLICT');
  });

  it('closes the local gate when the approval has expired since the announcement', () => {
    const round = makeRound();
    const ready = applyReceivedMergeReady({
      round,
      from: 'm1',
      body: { ...body, final_plan_sha256: finalPlanSha256(round.final_plan) },
      localApproval: approval(),
      now: 1000,
    });
    const late = assertMergeAllowed({
      round: ready.round,
      merge_id: 'mg_1',
      localApproval: approval({ expires_at: new Date(1_500).toISOString() }),
      now: 2000,
    });
    assert.equal(late.ok, false);
    assert.equal(late.code, 'JOINT_MERGE_APPROVAL_EXPIRED');
    const notReady = assertMergeAllowed({ round: makeRound(), localApproval: approval() });
    assert.equal(notReady.code, 'JOINT_MERGE_NOT_READY');
  });
});

/* ------------------------------------------------- heartbeat and outcome */

describe('heartbeat lease and liveness', () => {
  it('records a lease without touching the round status', () => {
    const round = makeRound({ status: ROUND_STATUS.RUNNING });
    const applied = applyReceivedHeartbeat({
      round,
      from: 'm2',
      body: { transport_state: 'pulling', stage: 'execute', offset: 7, lease_ms: 30_000 },
      now: 1000,
    });
    assert.equal(applied.ok, true, JSON.stringify(applied));
    assert.equal(applied.round.relay_heartbeats.m2.offset, 7);
    assert.equal(applied.round.status, ROUND_STATUS.RUNNING);
  });

  it('never rewinds a newer lease with a late frame', () => {
    const first = applyReceivedHeartbeat({
      round: makeRound(),
      from: 'm2',
      body: { transport_state: 'pulling', stage: 'scoring', offset: 9, lease_ms: 30_000 },
      now: 2000,
    });
    const late = applyReceivedHeartbeat({
      round: first.round,
      from: 'm2',
      body: { transport_state: 'pulling', stage: 'scoring', offset: 3, lease_ms: 30_000 },
      now: 1000,
    });
    assert.equal(late.reused, true);
    assert.equal(late.round.relay_heartbeats.m2.offset, 9);
  });

  it('refuses a lease from outside the round', () => {
    const refused = applyReceivedHeartbeat({
      round: makeRound(),
      from: 'm9',
      body: { transport_state: 'pulling', stage: 'scoring', offset: 0, lease_ms: 1000 },
    });
    assert.equal(refused.code, 'JOINT_HEARTBEAT_NOT_PARTICIPANT');
  });

  it('separates alive, stale and terminal peers and never reports the reader itself', () => {
    const base = applyReceivedHeartbeat({
      round: makeRound(),
      from: 'm2',
      body: { transport_state: 'pulling', stage: 'scoring', offset: 1, lease_ms: 30_000 },
      now: 1000,
    });
    const fresh = peerLiveness({ round: base.round, self: 'm1', now: 30_000 });
    assert.deepEqual(fresh.alive, ['m2']);
    assert.deepEqual(fresh.stale, []);
    assert.deepEqual(fresh.peers.map((peer) => peer.machine_id), ['m2', 'm3']);
    // 61 s later with a 30 s lease and a 2x grace: stale, not dead.
    const stale = peerLiveness({ round: base.round, self: 'm1', now: 63_000 });
    assert.deepEqual(stale.stale, ['m2']);
    assert.equal(stale.peers.find((peer) => peer.machine_id === 'm3').state, 'unknown');
    const terminal = peerLiveness({
      round: { ...base.round, status: ROUND_STATUS.CLOSED },
      self: 'm1',
      now: 63_000,
    });
    assert.deepEqual(terminal.stale, []);
    assert.equal(terminal.peers.every((peer) => peer.state === 'terminal'), true);
  });

  it('measures ack lag against the head and flags machines that never acked', () => {
    const lag = ackLag({
      acks: { m1: { offset: 10 }, m2: { offset: 7 } },
      headOffset: 10,
      participants: ['m1', 'm2', 'm3'],
    });
    assert.equal(lag.max_lag, 10);
    assert.deepEqual(lag.behind, ['m2', 'm3']);
    assert.deepEqual(lag.rows.find((row) => row.machine_id === 'm3').never_acked, true);
  });
});

describe('outcome semantics', () => {
  it('reports blocked when the pool is too short to stand on two votes', () => {
    const round = makeRound({ ballots: { m1: { machine_id: 'm1', scores: {} } } });
    const outcome = roundOutcome({ round });
    assert.equal(outcome.verdict, 'blocked');
    assert.equal(outcome.quorum_met, false);
    assert.deepEqual(outcome.missing_required, ['m2', 'm3']);
  });

  it('does not call a short pool a decision unless the round was tallied partial', () => {
    const ballots = { m1: { machine_id: 'm1', scores: {} }, m2: { machine_id: 'm2', scores: {} } };
    // Two votes clear the quorum rule, but a required machine is missing: tallyRound would refuse
    // this pool unless the closer asked for a partial tally.
    const untallied = makeRound({ ballots });
    assert.equal(roundOutcome({ round: untallied }).quorum_met, true);
    assert.deepEqual(roundOutcome({ round: untallied }).missing_required, ['m3']);
    assert.equal(roundOutcome({ round: untallied }).verdict, 'blocked');
    // With the partial tally on record it is a real, if short, decision.
    const tallied = makeRound({ ballots, tally: { partial: true } });
    const outcome = roundOutcome({ round: tallied });
    assert.equal(outcome.verdict, 'partial');
    assert.deepEqual(outcome.missing_machines, ['m3']);
  });

  it('counts an advisory ballot as participation but not as a deciding vote', () => {
    const round = makeRound({
      judge_machine_id: 'm1',
      ballots: { m1: { machine_id: 'm1', scores: {}, judge: true } },
      advisory_ballots: { m2: { machine_id: 'm2', scores: {}, advisory: true } },
    });
    const outcome = roundOutcome({ round });
    // m1 is the only required machine and it voted; m3 answered nothing, so the close is partial.
    assert.equal(outcome.verdict, 'partial');
    assert.deepEqual(outcome.missing_machines, ['m3']);
    assert.deepEqual(quorumState({ round }).missing_required, []);
  });

  it('reports success when every participant answered', () => {
    const round = makeRound({
      ballots: {
        m1: { machine_id: 'm1', scores: {} },
        m2: { machine_id: 'm2', scores: {} },
        m3: { machine_id: 'm3', scores: {} },
      },
    });
    assert.equal(roundOutcome({ round }).verdict, 'success');
    assert.deepEqual(missingMachinesAtClose({ round }), []);
  });

  it('refuses a close that calls a machine missing while we hold its ballot', () => {
    const round = makeRound({
      ballots: { m1: { machine_id: 'm1', scores: {} } },
      advisory_ballots: { m2: { machine_id: 'm2', scores: {}, advisory: true } },
    });
    const contradicted = checkCloseMissingMachines({ round, declared: ['m2', 'm3'] });
    assert.equal(contradicted.ok, false);
    assert.equal(contradicted.code, 'JOINT_CLOSE_MISSING_MACHINES_MISMATCH');
    assert.deepEqual(contradicted.detail.contradicted, ['m2']);
    // Declaring only the machine we also lack is honest, and a machine the closer saw but we did not
    // is lag, not a lie.
    const honest = checkCloseMissingMachines({ round, declared: ['m3'] });
    assert.equal(honest.ok, true);
    assert.deepEqual(honest.lagging, []);
  });
});

/* ----------------------------------------------------------- producers */

function makeControl(overrides = {}) {
  const frames = [];
  const control = new JointRelayControl({
    bus: {
      publish: async (frame) => {
        frames.push(frame);
        return { ok: true, offset: frames.length, head_sha256: 'f'.repeat(64) };
      },
    },
    contentStore: {
      enabled: true,
      publish: async ({ roundId, kind, id }) => ({
        ok: true,
        ref: gitRef(roundId ?? 'jr_pub', `${kind}_${id}`),
        content: { content_sha256: 'e'.repeat(64), payload: {} },
      }),
      fetch: async () => ({ ok: true, content: { payload: {} } }),
    },
    signer: { privateKey: keypair().privateKey, keyId: 'm1' },
    machineId: 'm1',
    relayId: 'relay-1',
    repoId: 'repo-1',
    now: () => 1000,
    ...overrides,
  });
  return { control, frames };
}

describe('publishers emit only frames they can justify', () => {
  it('publishes one frame per ballot page on the same chain', async () => {
    const { control, frames } = makeControl();
    const round = { ...makeRound(), round_id: 'jr_pub', relay_seq: 0, relay_prev_sha256: null };
    const published = await control.publishBallot(round, { ballot_id: 'bl_pub', scores: items(17) });
    assert.equal(published.ok, true, JSON.stringify(published));
    assert.equal(published.pages, 2);
    assert.equal(frames.length, 2);
    assert.equal(frames[0].body.page, 1);
    assert.equal(frames[0].body.pages, 2);
    assert.equal(frames[0].body.items.length, 16);
    assert.equal(frames[1].body.items.length, 1);
    assert.equal(frames[0].body.ballot_sha256, frames[1].body.ballot_sha256);
    assert.deepEqual(published.published.map((entry) => entry.relay_seq), [1, 2]);
    assert.equal(published.relay_seq, 2);
  });

  it('refuses a tally while a ballot is missing a page', async () => {
    const { control } = makeControl();
    const pages = chunkBallot('bl_wait', items(17));
    const partial = acceptBallotPage({ round: { ...makeRound(), round_id: 'jr_wait' }, from: 'm2', body: pages[0] });
    const refused = await control.publishTally(partial.round, {
      tally_id: 'tl_1',
      proposal_count: 1,
      ballot_count: 1,
      quorum_met: true,
      winner_proposal_id: 'p1',
      ranking: [{ proposal_id: 'p1', total: 1 }],
    });
    assert.equal(refused.ok, false);
    assert.equal(refused.code, 'JOINT_BALLOT_INCOMPLETE');
  });

  it('publishes an ack, a lease and a close that states the machines it is missing', async () => {
    const { control, frames } = makeControl();
    const round = { ...makeRound(), round_id: 'jr_cls', relay_seq: 0, relay_prev_sha256: null, status: ROUND_STATUS.RUNNING, relay_offset: 4 };
    const ack = await control.publishReportAck(round, { reportId: 'rp_1', ack: 'received', offset: 4 });
    assert.equal(ack.ok, true, JSON.stringify(ack));
    const beat = await control.publishHeartbeat({ ...round, relay_seq: ack.relay_seq, relay_prev_sha256: ack.relay_prev_sha256 }, { transportState: 'pulling' });
    assert.equal(beat.ok, true, JSON.stringify(beat));
    const close = await control.publishClose(
      { ...round, relay_seq: beat.relay_seq, relay_prev_sha256: beat.relay_prev_sha256, ballots: { m1: { machine_id: 'm1', scores: {} } } },
      { status: 'closed', winnerProposalId: 'p1', finalPlan: makeRound().final_plan },
    );
    assert.equal(close.ok, true, JSON.stringify(close));
    const closeFrame = frames[frames.length - 1];
    assert.deepEqual(closeFrame.body.missing_machines, ['m2', 'm3']);
    assert.equal(closeFrame.body.final_plan_sha256, finalPlanSha256(makeRound().final_plan));
    assert.equal(frames[1].body.lease_ms, 30_000);
  });

  it('refuses to announce a merge under an expired approval', async () => {
    const { control } = makeControl();
    const round = { ...makeRound(), round_id: 'jr_mg', relay_seq: 0, relay_prev_sha256: null };
    const expired = await control.publishMergeReady(round, {
      mergeId: 'mg_1',
      approval: approval({ expires_at: new Date(500).toISOString() }),
      baseCommit: commit('1'),
      patchCommit: commit('2'),
    });
    assert.equal(expired.ok, false);
    assert.equal(expired.code, 'JOINT_MERGE_APPROVAL_EXPIRED');
  });

  it('publishes a merge announcement bound to the plan and the approval', async () => {
    const { control, frames } = makeControl();
    const round = { ...makeRound(), round_id: 'jr_mg2', relay_seq: 0, relay_prev_sha256: null };
    const published = await control.publishMergeReady(round, {
      mergeId: 'mg_2',
      approval: approval(),
      baseCommit: commit('1'),
      patchCommit: commit('2'),
    });
    assert.equal(published.ok, true, JSON.stringify(published));
    const body = frames[0].body;
    assert.equal(body.merge_id, 'mg_2');
    assert.equal(body.approval_sha256, APPROVAL_SHA);
    assert.equal(body.approval_stage, 'final');
    assert.equal(body.approval_expires_at, 5_000_000);
    assert.equal(body.final_plan_sha256, finalPlanSha256(round.final_plan));
    assert.equal(frames[0].refs.length, 1);
  });

  it('refuses to report "merged" without a commit or with a failing run', async () => {
    const { control } = makeControl();
    const round = { ...makeRound(), round_id: 'jr_mr', relay_seq: 0, relay_prev_sha256: null };
    const noCommit = await control.publishMergeResult(round, {
      mergeId: 'mg_3',
      approval: approval(),
      status: 'merged',
      tests: { total: 1, passed: 1, failed: 0, skipped: 0 },
    });
    assert.equal(noCommit.code, 'JOINT_MERGE_RESULT_INVALID');
    const failing = await control.publishMergeResult(round, {
      mergeId: 'mg_3',
      approval: approval(),
      status: 'merged',
      resultCommit: commit('3'),
      tests: { total: 2, passed: 1, failed: 1, skipped: 0 },
    });
    assert.equal(failing.code, 'JOINT_MERGE_RESULT_INVALID');
    const ok = await control.publishMergeResult(round, {
      mergeId: 'mg_3',
      approval: approval(),
      status: 'merged',
      resultCommit: commit('3'),
      tests: { total: 2, passed: 2, failed: 0, skipped: 0 },
    });
    assert.equal(ok.ok, true, JSON.stringify(ok));
  });
});

/* ------------------------------------------------------------- service */

describe('service wiring', () => {
  const MACHINES = [{ machine_id: 'm1', name: 'ToFuture' }, { machine_id: 'm2', name: 'macmini' }, { machine_id: 'm3', name: 'IM2A' }];

  async function makeWorld() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w2m-joint-399-'));
    const store = createFleetJointStore({ stateDir: dir });
    const bus = {
      state: () => ({ ready: true, has_on_message: true, reason: null }),
      attach: () => ({ ok: true }),
      detach: () => ({ ok: true }),
      broadcast: async ({ peers }) => ({ ok: true, sent: peers, failed: [] }),
    };
    const serviceA = createFleetJointService({ store, machineId: 'm1', machineName: 'ToFuture', bus, now: () => 1000 });
    const opened = await serviceA.open({
      mode: 'planB',
      task: { title: 'receipts', brief: 'paged ballots and merge gates' },
      participants: MACHINES,
    });
    assert.equal(opened.ok, true, JSON.stringify(opened));
    const roundId = opened.round.round_id;
    serviceA.relayControl = {
      available: true,
      bus: {},
      relayId: 'relay-1',
      readContent: async () => ({ ok: true, content: { payload: {} } }),
      readRef: async () => ({ ok: true, content: { payload: {} } }),
    };
    const serviceB = createFleetJointService({
      store,
      machineId: 'm2',
      machineName: 'macmini',
      bus: null,
      now: () => 1000,
      loadApprovalFn: () => ({ ok: true, approval: approval(), stage: 'final' }),
    });
    serviceB.relayControl = {
      available: true,
      bus: {},
      relayId: 'relay-1',
      readContent: async () => ({ ok: true, content: { payload: { text: 'final' } } }),
      readRef: async () => ({ ok: true, content: { payload: { text: 'final' } } }),
    };
    return { dir, serviceA, serviceB, roundId };
  }

  function frame(roundId, keys, type, body, seq = 1, refs = []) {
    const built = buildRelayFrame({
      round_id: roundId,
      from: 'm1',
      type,
      seq,
      body,
      refs,
      signer: { privateKey: keys.privateKey, keyId: 'm1' },
    });
    assert.equal(built.ok, true, JSON.stringify(built));
    return built.frame;
  }

  it('holds a page, then applies the ballot when the last page lands', async () => {
    const keys = keypair();
    const { dir, serviceB, roundId } = await makeWorld();
    try {
      serviceB.rememberRelayMemberKeys({ member_keys: [{ device_id: 'm1', public_key: keys.publicKeyBase64 }] });
      // The round must be scoring with a known pool before a ballot can be applied.
      const stored = serviceB.requireRound(roundId).round;
      serviceB.save({
        ...stored,
        status: ROUND_STATUS.SCORING,
        judge_machine_id: null,
        proposals: [
          { proposal_id: 'p1', machine_id: 'm1', sections: [], summary: '', received_at: 0 },
          { proposal_id: 'p2', machine_id: 'm1', sections: [], summary: '', received_at: 0 },
        ],
      });
      const all = [
        { proposal_id: 'p1', total: 90, verdict: 'approve', reason_code: 'QUALITY' },
        { proposal_id: 'p2', total: 70, verdict: 'approve', reason_code: 'QUALITY' },
      ];
      const digest = canonicalBallotSha256('bl_svc', all);
      const first = await serviceB.ingestRelayFrame(frame(roundId, keys, 'ballot', {
        ballot_id: 'bl_svc', page: 1, pages: 2, items: [all[0]], ballot_sha256: digest,
      }));
      assert.equal(first.ok, true, JSON.stringify(first));
      assert.equal(first.accepted, false);
      assert.deepEqual(first.ballot_page.waiting_for, [2]);
      assert.equal(Object.keys(serviceB.requireRound(roundId).round.ballots ?? {}).length, 0);

      const second = await serviceB.ingestRelayFrame(frame(roundId, keys, 'ballot', {
        ballot_id: 'bl_svc', page: 2, pages: 2, items: [all[1]], ballot_sha256: digest,
      }, 2));
      assert.equal(second.ok, true, JSON.stringify(second));
      const after = serviceB.requireRound(roundId).round;
      assert.equal(after.relay_ballot_pages === undefined || Object.keys(after.relay_ballot_pages).length === 0, true);
      const ballots = after.ballots ?? {};
      const advisory = after.advisory_ballots ?? {};
      const voted = ballots.m1 ?? advisory.m1;
      assert.ok(voted !== undefined, 'the assembled ballot must be applied');
      assert.deepEqual(Object.keys(voted.scores).sort(), ['p1', 'p2']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('records a report ack, a merge announcement and a lease from a peer', async () => {
    const keys = keypair();
    const { dir, serviceB, roundId } = await makeWorld();
    try {
      serviceB.rememberRelayMemberKeys({ member_keys: [{ device_id: 'm1', public_key: keys.publicKeyBase64 }] });
      const stored = serviceB.requireRound(roundId).round;
      serviceB.save({
        ...stored,
        plan_sha256: 'b'.repeat(64),
        final_plan: { text: 'final plan', winner_proposal_id: 'p1' },
        reports: [{ report_id: 'rp_svc', machine_id: 'm1', status: 'running' }],
      });

      const ack = await serviceB.ingestRelayFrame(frame(roundId, keys, 'report_ack', {
        report_id: 'rp_svc', ack: 'received', offset: 2,
      }));
      assert.equal(ack.ok, true, JSON.stringify(ack));
      assert.equal(serviceB.requireRound(roundId).round.relay_report_acks.rp_svc.m1.ack, 'received');

      const ready = await serviceB.ingestRelayFrame(frame(roundId, keys, 'merge_ready', {
        merge_id: 'mg_svc',
        approval_id: APPROVAL_SHA,
        approval_sha256: APPROVAL_SHA,
        approval_stage: 'final',
        approval_expires_at: 5_000_000,
        base_commit: commit('1'),
        patch_commit: commit('2'),
        final_plan_sha256: finalPlanSha256(stored.final_plan ?? { text: 'final plan', winner_proposal_id: 'p1' }),
        final_plan_ref: 0,
      }, 2, [gitRef(roundId)]));
      assert.equal(ready.ok, true, JSON.stringify(ready));
      assert.equal(serviceB.requireRound(roundId).round.relay_merge_ready.merge_id, 'mg_svc');

      const before = serviceB.requireRound(roundId).round.status;
      const beat = await serviceB.ingestRelayFrame(frame(roundId, keys, 'heartbeat', {
        transport_state: 'pulling', stage: 'execute', offset: 5, lease_ms: 30_000,
      }, 3));
      assert.equal(beat.ok, true, JSON.stringify(beat));
      const after = serviceB.requireRound(roundId).round;
      assert.equal(after.relay_heartbeats.m1.offset, 5);
      assert.equal(after.status, before, 'a lease is not a status change');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses a merge announcement this machine cannot back with its own approval', async () => {
    const keys = keypair();
    const { dir, serviceB, roundId } = await makeWorld();
    try {
      serviceB.rememberRelayMemberKeys({ member_keys: [{ device_id: 'm1', public_key: keys.publicKeyBase64 }] });
      serviceB.loadApprovalFn = () => ({ ok: false, code: 'APPROVAL_REQUIRED' });
      const stored = serviceB.requireRound(roundId).round;
      serviceB.save({ ...stored, final_plan: { text: 'p' }, plan_sha256: 'b'.repeat(64) });
      const refused = await serviceB.ingestRelayFrame(frame(roundId, keys, 'merge_ready', {
        merge_id: 'mg_no',
        approval_id: APPROVAL_SHA,
        approval_sha256: APPROVAL_SHA,
        approval_stage: 'final',
        approval_expires_at: 5_000_000,
        base_commit: commit('1'),
        patch_commit: commit('2'),
        final_plan_sha256: finalPlanSha256({ text: 'p' }),
        final_plan_ref: 0,
      }, 2, [gitRef(roundId)]));
      assert.equal(refused.ok, false);
      assert.equal(refused.code, 'JOINT_MERGE_APPROVAL_MISSING');
      assert.equal(serviceB.requireRound(roundId).round.relay_merge_ready ?? null, null);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses a close that calls a machine missing while this machine holds its ballot', async () => {
    const keys = keypair();
    const { dir, serviceB, roundId } = await makeWorld();
    try {
      serviceB.rememberRelayMemberKeys({ member_keys: [{ device_id: 'm1', public_key: keys.publicKeyBase64 }] });
      const stored = serviceB.requireRound(roundId).round;
      serviceB.save({
        ...stored,
        status: ROUND_STATUS.TALLIED,
        judge_machine_id: null,
        proposals: [{ proposal_id: 'p1', machine_id: 'm1', sections: [], summary: '', received_at: 0 }],
        ballots: { m2: { machine_id: 'm2', scores: { p1: 10 } } },
        final_plan: { text: 'final', winner_proposal_id: 'p1', sections: [] },
      });
      // The close names m2 as missing, but this machine holds m2's ballot: a contradiction.
      const { stateSha256For } = await import('../src/util/joint-canonical.mjs');
      const current = serviceB.requireRound(roundId).round;
      const refused = await serviceB.ingestRelayFrame(frame(roundId, keys, 'close', {
        status: 'closed',
        winner_proposal_id: 'p1',
        final_plan_sha256: finalPlanSha256(current.final_plan),
        final_plan_ref: 0,
        state_sha256: stateSha256For(current, { status: 'closed', finalPlanSha256: finalPlanSha256(current.final_plan) }),
        missing_machines: ['m2'],
      }, 2, [gitRef(roundId)]));
      assert.equal(refused.ok, false);
      assert.equal(refused.code, 'JOINT_CLOSE_MISSING_MACHINES_MISMATCH');
      assert.equal(serviceB.requireRound(roundId).round.status, ROUND_STATUS.TALLIED);

      // The same close, honest about who answered, is accepted: the contradiction was the only
      // thing standing in its way, and the refusal left no state behind.
      serviceB.relayControl.readContent = async () => ({ ok: true, content: { payload: current.final_plan } });
      const planSha = finalPlanSha256(current.final_plan);
      const accepted = await serviceB.ingestRelayFrame(frame(roundId, keys, 'close', {
        status: 'closed',
        winner_proposal_id: 'p1',
        final_plan_sha256: planSha,
        final_plan_ref: 0,
        state_sha256: stateSha256For(current, { status: 'closed', finalPlanSha256: planSha }),
        missing_machines: [],
      }, 3, [gitRef(roundId)]));
      assert.equal(accepted.ok, true, JSON.stringify(accepted));
      const closed = serviceB.requireRound(roundId).round;
      assert.equal(closed.status, ROUND_STATUS.CLOSED);
      // The closer named nobody missing, but this machine only holds m2's ballot. That is lag, not a
      // contradiction, so the close lands -- and the recorded outcome tells the truth about it.
      assert.deepEqual(closed.relay_close_outcome.declared_missing, []);
      assert.deepEqual(closed.relay_close_outcome.lagging, ['m1', 'm3']);
      assert.deepEqual(closed.relay_close_outcome.missing_machines, ['m1', 'm3']);
      assert.equal(closed.relay_close_outcome.verdict, 'blocked');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
