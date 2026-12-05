/**
 * v3.9.10 reproducible scale baselines. Measurements are diagnostics, not claims of an improvement
 * over an unmeasured baseline. Every relay frame is built and validated by the production frame
 * builder, including its Ed25519 signature; no illegal padding fields are used to reach a quota.
 */
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { describe, it } from 'node:test';

import {
  addBallot,
  addProposal,
  closeProposalWindow,
  createRound,
  normalizeProposal,
  tallyRound,
} from '../src/plugin/fleet-joint/protocol.mjs';
import {
  JOINT_ROUND_MAX_BYTES,
  JOINT_ROUND_MAX_FRAMES,
  JointStore,
} from '../src/relay/joint-store.mjs';
import { canonicalJson } from '../src/util/canonical-json.mjs';
import {
  buildRelayFrame,
  frameSha256,
  JOINT_RELAY_MAX_FRAME_BYTES,
} from '../src/util/joint-frame.mjs';

function keypair() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  return {
    privateKey,
    publicKeyBase64: publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64'),
  };
}

function relayOpenBody(participants) {
  return {
    protocol: 1,
    mode: 'planB',
    participants: participants.map((machine_id, index) => ({ machine_id, role: index === 0 ? 'judge' : 'proposer' })),
    judge_machine_id: participants[0],
    content_repo: { repo_id: 'TwinsEarth/joint-content', default_branch: 'main' },
    content_plane: 'git',
    quorum: { min_votes: participants.length, min_participants: participants.length },
    relay_id: 'relay-scale',
  };
}

function relayOpen({ roundId, participants, keys }) {
  const from = participants[0];
  const built = buildRelayFrame({
    round_id: roundId,
    from,
    type: 'round_open',
    seq: 1,
    body: relayOpenBody(participants),
    signer: { privateKey: keys.get(from).privateKey, keyId: from },
  });
  assert.equal(built.ok, true, JSON.stringify(built));
  return built.frame;
}

function relayHeartbeat({ roundId, from, seq, prevSha256, keys }) {
  const built = buildRelayFrame({
    round_id: roundId,
    from,
    type: 'heartbeat',
    seq,
    prev_sha256: prevSha256,
    body: { transport_state: 'active', stage: 'collecting', offset: seq - 1, lease_ms: 30_000 },
    signer: { privateKey: keys.get(from).privateKey, keyId: from },
  });
  assert.equal(built.ok, true, JSON.stringify(built));
  return built.frame;
}

function syncPage({ roundId, from, seq, prevSha256, keys }) {
  const items = [];
  const refs = [];
  for (let index = 0; index < 8; index += 1) {
    const stem = `pr_${from}_${seq}_${index}_`;
    const proposalId = `${stem}${'x'.repeat(Math.max(0, 80 - stem.length))}`;
    items.push({
      proposal_id: proposalId,
      author_machine_id: from,
      revision: seq,
      sections_count: 24,
      content_bytes: 256 * 1024,
      blob_bytes: 256 * 1024,
      content_sha256: 'a'.repeat(64),
      blob_sha256: 'b'.repeat(64),
      platform: 'linux',
      state: 'proposed',
      ref: index,
    });
    refs.push({
      plane: 'git',
      repo_id: 'TwinsEarth/joint-content',
      ref: `refs/w2m/joint/${roundId}/${from}`,
      commit: 'c'.repeat(40),
      path: `joint/${roundId}/proposal/${proposalId}.json`,
      blob_sha256: 'b'.repeat(64),
      blob_bytes: 256 * 1024,
    });
  }
  const built = buildRelayFrame({
    round_id: roundId,
    from,
    type: 'proposal_sync_page',
    seq,
    prev_sha256: prevSha256,
    body: { items, next_cursor: seq * 8, set_sha256: 'd'.repeat(64) },
    refs,
    signer: { privateKey: keys.get(from).privateKey, keyId: from },
  });
  assert.equal(built.ok, true, JSON.stringify(built));
  return built.frame;
}

function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w2m-joint-scale-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe('v3.9.10 protocol scale baseline', () => {
  it('scores and tallies 64 proposals with 64 complete ballots', (t) => {
    const machines = Array.from({ length: 64 }, (_, index) => ({
      machine_id: `m${String(index + 1).padStart(2, '0')}`,
      name: `scale-${index + 1}`,
    }));
    const rssBefore = process.memoryUsage().rss;
    const started = performance.now();
    const created = createRound({
      mode: 'planB',
      task: { title: '64-way scale baseline', brief: 'Measure complete protocol work at the participant ceiling.' },
      initiator: machines[0],
      participants: machines,
      now: 1_000,
    });
    assert.equal(created.ok, true, JSON.stringify(created));
    let round = created.round;
    const proposalStarted = performance.now();
    for (const machine of machines) {
      const normalized = normalizeProposal({
        round_id: round.round_id,
        machine_id: machine.machine_id,
        text: `## Proposal ${machine.machine_id}\nReproducible section from ${machine.machine_id}.`,
        now: 2_000,
      });
      assert.equal(normalized.ok, true, JSON.stringify(normalized));
      const added = addProposal({ round, proposal: normalized.proposal, now: 2_000 });
      assert.equal(added.ok, true, JSON.stringify(added));
      round = added.round;
    }
    const proposalMs = performance.now() - proposalStarted;
    assert.equal(round.proposals.length, 64);
    const closed = closeProposalWindow({ round, now: round.proposal_deadline_at });
    assert.equal(closed.ok, true, JSON.stringify(closed));
    round = closed.round;

    const ballotStarted = performance.now();
    for (let voter = 0; voter < machines.length; voter += 1) {
      const scores = Object.fromEntries(round.proposals.map((proposal, index) => [
        proposal.proposal_id,
        50 + ((index + voter) % 50),
      ]));
      const ballot = addBallot({ round, machine_id: machines[voter].machine_id, scores, now: 3_000 });
      assert.equal(ballot.ok, true, JSON.stringify(ballot));
      round = ballot.round;
    }
    const ballotMs = performance.now() - ballotStarted;
    assert.equal(Object.keys(round.ballots).length, 64);
    const tallyStarted = performance.now();
    const tallied = tallyRound({ round, now: 4_000 });
    const tallyMs = performance.now() - tallyStarted;
    assert.equal(tallied.ok, true, JSON.stringify(tallied));
    assert.equal(tallied.tally.ballots, 64);
    assert.equal(tallied.tally.required_ballots, 64);
    assert.equal(tallied.tally.partial, false);
    assert.equal(tallied.tally.ranking.length, 64);

    t.diagnostic(`SCALE_PROTOCOL ${JSON.stringify({
      participants: 64,
      proposals: 64,
      ballots: 64,
      score_values: 64 * 64,
      proposal_ms: Number(proposalMs.toFixed(3)),
      ballot_ms: Number(ballotMs.toFixed(3)),
      tally_ms: Number(tallyMs.toFixed(3)),
      total_ms: Number((performance.now() - started).toFixed(3)),
      rss_delta_bytes: process.memoryUsage().rss - rssBefore,
    })}`);
  });
});

describe('v3.9.10 relay scale baseline', () => {
  it('persists exactly 512 signed frames and refuses frame 513 after restart', (t) => {
    const dir = temp(t);
    const participants = ['m1', 'm2', 'm3', 'm4'];
    const keys = new Map(participants.map((machine) => [machine, keypair()]));
    const store = new JointStore({ dir });
    const roundId = 'jr_scale_512';
    const open = relayOpen({ roundId, participants, keys });
    const rssBefore = process.memoryUsage().rss;
    const started = performance.now();
    assert.equal(store.createRound(open).ok, true);
    const seq = new Map(participants.map((machine) => [machine, machine === participants[0] ? 1 : 0]));
    const prev = new Map(participants.map((machine) => [machine, null]));
    prev.set(participants[0], frameSha256(open));
    for (let index = 1; index < JOINT_ROUND_MAX_FRAMES; index += 1) {
      const from = participants[index % participants.length];
      const nextSeq = seq.get(from) + 1;
      const frame = relayHeartbeat({ roundId, from, seq: nextSeq, prevSha256: prev.get(from), keys });
      const appended = store.appendFrame(frame);
      assert.equal(appended.ok, true, JSON.stringify(appended));
      seq.set(from, nextSeq);
      prev.set(from, frameSha256(frame));
    }
    const appendMs = performance.now() - started;
    const restarted = new JointStore({ dir });
    const head = restarted.head(roundId);
    assert.equal(head.ok, true);
    assert.equal(head.frame_count, 512);
    assert.equal(head.head_offset, 512);
    for (const machine of participants) assert.equal(head.senders.find((sender) => sender.machine_id === machine).last_seq, 128);

    const from = participants[0];
    const frame513 = relayHeartbeat({ roundId, from, seq: 129, prevSha256: prev.get(from), keys });
    const rejected = restarted.appendFrame(frame513);
    assert.equal(rejected.ok, false);
    assert.equal(rejected.code, 'JOINT_RELAY_QUOTA_EXCEEDED');
    assert.equal(rejected.detail.scope, 'round_frames');
    assert.equal(rejected.detail.limit, 512);
    assert.equal(restarted.loadRound(roundId).frame_count, 512);

    t.diagnostic(`SCALE_FRAMES ${JSON.stringify({
      accepted_frames: 512,
      rejected_frame: 513,
      senders: 4,
      frames_per_sender: 128,
      append_ms: Number(appendMs.toFixed(3)),
      canonical_round_bytes: restarted.loadRound(roundId).bytes,
      log_file_bytes: fs.statSync(restarted.logFile(roundId)).size,
      rss_delta_bytes: process.memoryUsage().rss - rssBefore,
    })}`);
  });

  it('stops a new valid signed page at the JointStore 2 MiB round-byte boundary', (t) => {
    const dir = temp(t);
    // The HTTP round_open schema allows 16 participants and each sender has a 64 KiB ceiling, so
    // route-admissible traffic cannot reach 2 MiB. This is deliberately a JointStore quota probe
    // with 64 schema-valid signed senders, not an HTTP/participant acceptance claim.
    const participants = Array.from({ length: 64 }, (_, index) => `m${String(index + 1).padStart(2, '0')}`);
    const keys = new Map(participants.map((machine) => [machine, keypair()]));
    const store = new JointStore({ dir });
    const roundId = 'jr_scale_bytes';
    const open = relayOpen({ roundId, participants: participants.slice(0, 16), keys });
    const rssBefore = process.memoryUsage().rss;
    const started = performance.now();
    assert.equal(store.createRound(open).ok, true);
    const seq = new Map(participants.map((machine) => [machine, machine === participants[0] ? 1 : 0]));
    const prev = new Map(participants.map((machine) => [machine, machine === participants[0] ? frameSha256(open) : null]));
    let accepted = 1;
    let rejection = null;
    let rejectedBytes = 0;
    for (let index = 1; index < JOINT_ROUND_MAX_FRAMES; index += 1) {
      const from = participants[index % participants.length];
      const nextSeq = seq.get(from) + 1;
      const frame = syncPage({ roundId, from, seq: nextSeq, prevSha256: prev.get(from), keys });
      const result = store.appendFrame(frame);
      if (result.ok !== true) {
        rejection = result;
        rejectedBytes = Buffer.byteLength(canonicalJson(frame), 'utf8');
        break;
      }
      accepted += 1;
      seq.set(from, nextSeq);
      prev.set(from, frameSha256(frame));
    }
    const appendMs = performance.now() - started;
    assert.ok(rejection !== null, 'the byte ceiling must be reached before the frame ceiling');
    assert.equal(rejection.code, 'JOINT_RELAY_QUOTA_EXCEEDED');
    assert.equal(rejection.detail.scope, 'round_bytes');
    assert.equal(rejection.detail.limit_bytes, JOINT_ROUND_MAX_BYTES);
    const before = store.loadRound(roundId);
    assert.ok(before.bytes <= JOINT_ROUND_MAX_BYTES);
    assert.ok(before.bytes > JOINT_ROUND_MAX_BYTES - JOINT_RELAY_MAX_FRAME_BYTES);
    assert.ok(before.bytes + rejectedBytes > JOINT_ROUND_MAX_BYTES);
    assert.ok(accepted < JOINT_ROUND_MAX_FRAMES);
    assert.equal(before.frame_count, accepted);
    assert.equal(new JointStore({ dir }).loadRound(roundId).bytes, before.bytes);

    t.diagnostic(`SCALE_BYTES ${JSON.stringify({
      http_round_participants: 16,
      store_senders: 64,
      admission: 'JointStore direct quota injection; not an HTTP participant acceptance claim',
      accepted_frames: accepted,
      canonical_round_bytes: before.bytes,
      rejected_frame_bytes: rejectedBytes,
      limit_bytes: JOINT_ROUND_MAX_BYTES,
      append_ms: Number(appendMs.toFixed(3)),
      log_file_bytes: fs.statSync(store.logFile(roundId)).size,
      rss_delta_bytes: process.memoryUsage().rss - rssBefore,
    })}`);
  });
});
