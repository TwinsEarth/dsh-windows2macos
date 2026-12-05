/**
 * `w2m.joint.relay/1` control frames, store, domain and HTTP route.
 *
 * The negative cases are the point of this file: a relay fallback that accepts one field of
 * proposal text is worse than no fallback, because it looks available while violating the redline.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { generateKeyPairSync } from 'node:crypto';
import { after, before, describe, it } from 'node:test';

import { createRelayServer } from '../src/relay/server.mjs';
import { JointRelayBus } from '../src/plugin/fleet-joint/relay-bus.mjs';
import { JointStore } from '../src/relay/joint-store.mjs';
import { jointStatusFor } from '../src/relay/joint-relay.mjs';
import { createFleetJointStore } from '../src/plugin/fleet-joint/store.mjs';
import { createFleetJointService } from '../src/plugin/fleet-joint/service.mjs';
import {
  JOINT_RELAY_FRAME_TYPES,
  buildRelayFrame,
  frameSha256,
  validateRelayFrame,
  verifyRelayFrame,
} from '../src/util/joint-frame.mjs';

function keypair() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  return {
    privateKey,
    publicKeyBase64: publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64'),
  };
}

function relayCaps() {
  return {
    // The relay advertises 3.9.10 as the minimum: older peers do not enforce the durable content
    // budget and actual-remote relay-host prohibition required by this version.
    plugin_version: '3.9.10',
    joint_relay: {
      v: 1,
      transports: ['p2p', 'relay-control'],
      content_planes: ['git'],
      frame_types: JOINT_RELAY_FRAME_TYPES,
    },
  };
}

function roundOpenBody(participants = ['mac-mini', 'tof'], relayId = 'relay-1') {
  return {
    protocol: 1,
    mode: 'planB',
    participants: participants.map((machine_id, index) => ({ machine_id, role: index === 0 ? 'judge' : 'proposer' })),
    judge_machine_id: participants[0],
    content_repo: { repo_id: 'TwinsEarth/joint-content', default_branch: 'main' },
    content_plane: 'git',
    quorum: { min_votes: participants.length, min_participants: participants.length },
    relay_id: relayId,
  };
}

function buildOpen({ signer, roundId = 'jr_test1', from = 'mac-mini', body = roundOpenBody(), now }) {
  const built = buildRelayFrame({
    round_id: roundId,
    from,
    type: 'round_open',
    seq: 1,
    body,
    now,
    signer,
  });
  assert.equal(built.ok, true, JSON.stringify(built));
  return built.frame;
}

function heartbeat({ signer, roundId, from, seq, prevSha256, now }) {
  const built = buildRelayFrame({
    round_id: roundId,
    from,
    type: 'heartbeat',
    seq,
    prev_sha256: prevSha256,
    now,
    body: { transport_state: 'active', stage: 'collecting', offset: seq - 1, lease_ms: 30_000 },
    signer,
  });
  assert.equal(built.ok, true, JSON.stringify(built));
  return built.frame;
}

describe('joint relay frames', () => {
  it('builds a signed frame whose id and signature verify', () => {
    const keys = keypair();
    const frame = buildOpen({ signer: { privateKey: keys.privateKey, keyId: 'mac-mini' } });
    assert.equal(validateRelayFrame(frame).ok, true);
    assert.equal(verifyRelayFrame(frame, keys.publicKeyBase64), true);
    assert.match(frame.frame_id, /^jf_[0-9a-f]{16}$/);
  });

  it('rejects a tampered body and a wrong key', () => {
    const keys = keypair();
    const other = keypair();
    const frame = buildOpen({ signer: { privateKey: keys.privateKey, keyId: 'mac-mini' } });
    assert.equal(verifyRelayFrame({ ...frame, body: { ...frame.body, mode: 'planA' } }, keys.publicKeyBase64), false);
    assert.equal(verifyRelayFrame(frame, other.publicKeyBase64), false);
  });

  it('rejects proposal text at any depth', () => {
    const keys = keypair();
    const frame = buildOpen({ signer: { privateKey: keys.privateKey, keyId: 'mac-mini' } });
    for (const payload of [
      { ...frame.body, content: 'proposal body' },
      { ...frame.body, participants: [{ machine_id: 'mac-mini', role: 'judge', summary: 'x' }] },
      { ...frame.body, content_repo: { ...frame.body.content_repo, token: 'secret' } },
      { ...frame.body, content_repo: { ...frame.body.content_repo, body: { text: 'x' } } },
    ]) {
      const checked = validateRelayFrame({ ...frame, body: payload });
      assert.equal(checked.ok, false);
      assert.equal(checked.code, 'JOINT_RELAY_FIELD_FORBIDDEN');
    }
  });

  it('allows exact hash fields while rejecting a top-level path', () => {
    const keys = keypair();
    const frame = buildOpen({ signer: { privateKey: keys.privateKey, keyId: 'mac-mini' } });
    const withHash = { ...frame, body: { ...frame.body, policy_sha256: 'a'.repeat(64) } };
    assert.equal(validateRelayFrame(withHash).ok, true);
    const withPath = { ...frame, body: { ...frame.body, path: 'joint/x' } };
    assert.equal(validateRelayFrame(withPath).code, 'JOINT_RELAY_FIELD_FORBIDDEN');
  });

  it('rejects refs that escape the round or the joint namespace', () => {
    const keys = keypair();
    const frame = buildOpen({ signer: { privateKey: keys.privateKey, keyId: 'mac-mini' } });
    const validRef = {
      plane: 'git',
      repo_id: 'TwinsEarth/joint-content',
      ref: 'refs/w2m/joint/jr_test1/mac-mini',
      commit: 'a'.repeat(40),
      path: 'joint/jr_test1/proposal/pr_x.json',
      blob_sha256: 'b'.repeat(64),
      blob_bytes: 10,
    };
    assert.equal(validateRelayFrame({ ...frame, refs: [validRef] }).ok, true);
    for (const ref of [
      { ...validRef, path: 'joint/jr_test1/proposal/../secret.json' },
      { ...validRef, path: 'C:/secret.json' },
      { ...validRef, ref: 'refs/heads/main' },
      { ...validRef, repo_id: 'https://evil/repo' },
    ]) {
      const checked = validateRelayFrame({ ...frame, refs: [ref] });
      assert.equal(checked.ok, false);
      assert.equal(checked.code, 'JOINT_RELAY_REF_INVALID');
    }
  });

  it('enforces the 9 KiB body ceiling before a frame reaches the relay', () => {
    const keys = keypair();
    const frame = buildOpen({ signer: { privateKey: keys.privateKey, keyId: 'mac-mini' } });
    const long = 'x'.repeat(10 * 1024);
    const checked = validateRelayFrame({ ...frame, body: { ...frame.body, project_id: long } });
    assert.equal(checked.code, 'JOINT_RELAY_FIELD_LIMIT');
    assert.equal(jointStatusFor(checked.code), 422);
  });

  it('binds every proposal sync page item to its own author ref', () => {
    const keys = keypair();
    const manifestBody = (author, proposalId) => ({
      proposal_id: proposalId,
      author_machine_id: author,
      revision: 1,
      sections_count: 2,
      content_bytes: 120,
      blob_bytes: 340,
      content_sha256: 'a'.repeat(64),
      blob_sha256: 'b'.repeat(64),
      platform: 'linux',
      state: 'proposed',
      ref: 0,
    });
    const refFor = (roundId, author, proposalId) => ({
      plane: 'git',
      repo_id: 'TwinsEarth/joint-content',
      ref: `refs/w2m/joint/${roundId}/${author}`,
      commit: 'c'.repeat(40),
      path: `joint/${roundId}/proposal/${proposalId}.json`,
      blob_sha256: 'b'.repeat(64),
      blob_bytes: 340,
    });
    const page = (body, refs) => buildRelayFrame({
      round_id: 'jr_sync',
      from: 'mac-mini',
      type: 'proposal_sync_page',
      seq: 2,
      prev_sha256: 'd'.repeat(64),
      body,
      refs,
      signer: { privateKey: keys.privateKey, keyId: 'mac-mini' },
    });
    const setSha = 'e'.repeat(64);

    const good = page(
      { items: [{ ...manifestBody('tof', 'pr_1'), ref: 0 }], next_cursor: 1, set_sha256: setSha },
      [refFor('jr_sync', 'tof', 'pr_1')],
    );
    assert.equal(good.ok, true, JSON.stringify(good));

    // The item names `tof` as author but points at the sender's own ref: refused.
    const wrongOwner = page(
      { items: [{ ...manifestBody('tof', 'pr_1'), ref: 0 }], next_cursor: 1, set_sha256: setSha },
      [refFor('jr_sync', 'mac-mini', 'pr_1')],
    );
    assert.equal(wrongOwner.ok, false);
    assert.equal(wrongOwner.code, 'JOINT_RELAY_REF_INVALID');

    // An item whose ref is not its own position is a shape error, not a ref error.
    const misplaced = page(
      { items: [{ ...manifestBody('tof', 'pr_1'), ref: 1 }], next_cursor: 1, set_sha256: setSha },
      [refFor('jr_sync', 'tof', 'pr_1')],
    );
    assert.equal(misplaced.ok, false);
    assert.equal(misplaced.code, 'JOINT_RELAY_FRAME_INVALID');

    // Two items but only one ref: the second item has nothing to point at.
    const missingRef = page(
      {
        items: [
          { ...manifestBody('tof', 'pr_1'), ref: 0 },
          { ...manifestBody('tof', 'pr_2'), ref: 1 },
        ],
        next_cursor: 2,
        set_sha256: setSha,
      },
      [refFor('jr_sync', 'tof', 'pr_1')],
    );
    assert.equal(missingRef.ok, false);
    assert.equal(missingRef.code, 'JOINT_RELAY_REF_INVALID');

    // Only a sync page may re-announce another machine's ref; a plain manifest may not.
    const foreignManifest = buildRelayFrame({
      round_id: 'jr_sync',
      from: 'mac-mini',
      type: 'proposal_manifest',
      seq: 2,
      prev_sha256: 'd'.repeat(64),
      body: manifestBody('mac-mini', 'pr_1'),
      refs: [refFor('jr_sync', 'tof', 'pr_1')],
      signer: { privateKey: keys.privateKey, keyId: 'mac-mini' },
    });
    assert.equal(foreignManifest.ok, false);
    assert.equal(foreignManifest.code, 'JOINT_RELAY_REF_INVALID');
  });
});

describe('joint store', () => {
  let dir;
  before(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w2m-joint-store-')); });
  after(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  it('persists interleaved sender chains across a restart', () => {
    const mac = keypair();
    const tof = keypair();
    const store = new JointStore({ dir });
    const open = buildOpen({ roundId: 'jr_restart', signer: { privateKey: mac.privateKey, keyId: 'mac-mini' } });
    assert.equal(store.createRound(open).ok, true);
    const mac2 = heartbeat({
      roundId: 'jr_restart', from: 'mac-mini', seq: 2, prevSha256: frameSha256(open),
      signer: { privateKey: mac.privateKey, keyId: 'mac-mini' },
    });
    const tof1 = heartbeat({
      roundId: 'jr_restart', from: 'tof', seq: 1, prevSha256: null,
      signer: { privateKey: tof.privateKey, keyId: 'tof' },
    });
    assert.equal(store.appendFrame(mac2).ok, true);
    assert.equal(store.appendFrame(tof1).ok, true);

    const restarted = new JointStore({ dir });
    const loaded = restarted.loadRound('jr_restart');
    assert.equal(loaded.frame_count, 3);
    assert.equal(loaded.machines['mac-mini'].last_sha256, frameSha256(mac2));
    assert.equal(loaded.machines.tof.last_sha256, frameSha256(tof1));
    const mac3 = heartbeat({
      roundId: 'jr_restart', from: 'mac-mini', seq: 3, prevSha256: frameSha256(mac2),
      signer: { privateKey: mac.privateKey, keyId: 'mac-mini' },
    });
    assert.equal(restarted.appendFrame(mac3).ok, true);
    assert.equal(restarted.head('jr_restart').senders.length, 2);
  });

  it('distinguishes gap and replay, and makes duplicate append idempotent', () => {
    const keys = keypair();
    const store = new JointStore({ dir });
    const open = buildOpen({ roundId: 'jr_seq', signer: { privateKey: keys.privateKey, keyId: 'mac-mini' } });
    assert.equal(store.createRound(open).ok, true);
    const duplicate = store.appendFrame(open);
    assert.equal(duplicate.ok, true);
    assert.equal(duplicate.duplicate, true);
    // v3.9.7 rounds are 1-based: the opening frame owns offset 1 and `since=0` reads from it.
    assert.equal(duplicate.offset, 1);
    assert.equal(duplicate.offset_base, 1);
    assert.equal(store.loadRound('jr_seq').frame_count, 1);

    const gap = heartbeat({
      roundId: 'jr_seq', from: 'mac-mini', seq: 3, prevSha256: frameSha256(open),
      signer: { privateKey: keys.privateKey, keyId: 'mac-mini' },
    });
    assert.equal(store.appendFrame(gap).code, 'JOINT_RELAY_SEQ_GAP');
    const replay = heartbeat({
      roundId: 'jr_seq', from: 'mac-mini', seq: 1, prevSha256: null,
      signer: { privateKey: keys.privateKey, keyId: 'mac-mini' },
    });
    assert.equal(store.appendFrame(replay).code, 'JOINT_RELAY_SEQ_REPLAY');
  });

  it('binds an ack to the frame hash at its offset', () => {
    const keys = keypair();
    const store = new JointStore({ dir });
    const open = buildOpen({ roundId: 'jr_ack', signer: { privateKey: keys.privateKey, keyId: 'mac-mini' } });
    assert.equal(store.createRound(open).ok, true);
    // Offset 0 does not exist in a 1-based round: it is refused before the hash is even compared.
    assert.equal(store.recordAck('jr_ack', 'tof', { offset: 0, frameSha256: frameSha256(open) }).code, 'JOINT_RELAY_ACK_INVALID');
    assert.equal(store.recordAck('jr_ack', 'tof', { offset: 1 }).code, 'JOINT_RELAY_HASH_INVALID');
    assert.equal(store.recordAck('jr_ack', 'tof', { offset: 1, frameSha256: '0'.repeat(64) }).code, 'JOINT_RELAY_ACK_INVALID');
    const ack = store.recordAck('jr_ack', 'tof', { offset: 1, frameSha256: frameSha256(open) });
    assert.equal(ack.ok, true);
    assert.equal(ack.ack.offset, 1);
    assert.equal(ack.ack.offset_base, 1);
    assert.equal(ack.ack.frame_sha256, frameSha256(open));
  });

  it('pages with since/next_offset/has_more until the head', () => {
    const keys = keypair();
    const store = new JointStore({ dir });
    const roundId = 'jr_paging';
    const open = buildOpen({ roundId, signer: { privateKey: keys.privateKey, keyId: 'mac-mini' } });
    assert.equal(store.createRound(open).ok, true);
    let prev = frameSha256(open);
    for (let seq = 2; seq <= 5; seq += 1) {
      const frame = heartbeat({
        roundId, from: 'mac-mini', seq, prevSha256: prev,
        signer: { privateKey: keys.privateKey, keyId: 'mac-mini' },
      });
      assert.equal(store.appendFrame(frame).ok, true);
      prev = frameSha256(frame);
    }

    const first = store.readFrames(roundId, { since: 0, limit: 2 });
    assert.equal(first.ok, true);
    assert.equal(first.offset_base, 1);
    assert.deepEqual(first.frames.map((entry) => entry.offset), [1, 2]);
    assert.equal(first.next_offset, 2);
    assert.equal(first.has_more, true);

    const second = store.readFrames(roundId, { since: first.next_offset, limit: 2 });
    assert.deepEqual(second.frames.map((entry) => entry.offset), [3, 4]);
    assert.equal(second.has_more, true);

    const third = store.readFrames(roundId, { since: second.next_offset, limit: 2 });
    assert.deepEqual(third.frames.map((entry) => entry.offset), [5]);
    assert.equal(third.next_offset, 5);
    assert.equal(third.has_more, false);
    assert.equal(third.head_offset, 5);

    // A watermark below the base is clamped to the start; one above the head returns an empty page.
    const clamped = store.readFrames(roundId, { since: -1, limit: 1 });
    assert.equal(clamped.frames[0].offset, 1);
    const past = store.readFrames(roundId, { since: 99, limit: 1 });
    assert.equal(past.frames.length, 0);
    assert.equal(past.has_more, false);
  });

  it('keeps a 0-based legacy log readable and refuses a mixed or holed log', () => {
    const roundDir = path.join(dir, 'joint', 'jr_legacy');
    fs.mkdirSync(roundDir, { recursive: true });
    const frame = buildOpen({ roundId: 'jr_legacy', signer: { privateKey: keypair().privateKey, keyId: 'mac-mini' } });
    // A v3.9.5/v3.9.6 entry carries no `offset`; the base is derived as 0 and the log is not rewritten.
    fs.writeFileSync(
      path.join(roundDir, 'frames.jsonl'),
      JSON.stringify({ at_ms: 1, bytes: 10, frame }) + '\n',
    );
    const store = new JointStore({ dir });
    const legacy = store.readFrames('jr_legacy', { afterOffset: -1, limit: 10 });
    assert.equal(legacy.ok, true);
    assert.equal(legacy.offset_base, 0);
    assert.equal(legacy.frames[0].offset, 0);
    assert.equal(legacy.has_more, false);

    const mixedDir = path.join(dir, 'joint', 'jr_mixed');
    fs.mkdirSync(mixedDir, { recursive: true });
    fs.writeFileSync(
      path.join(mixedDir, 'frames.jsonl'),
      JSON.stringify({ at_ms: 1, bytes: 10, frame }) + '\n'
        + JSON.stringify({ at_ms: 2, offset: 2, bytes: 10, frame }) + '\n',
    );
    const mixed = new JointStore({ dir });
    assert.throws(
      () => mixed.loadRound('jr_mixed'),
      (error) => error.code === 'JOINT_RELAY_HISTORY_GAP',
    );

    const holedDir = path.join(dir, 'joint', 'jr_holed');
    fs.mkdirSync(holedDir, { recursive: true });
    fs.writeFileSync(
      path.join(holedDir, 'frames.jsonl'),
      JSON.stringify({ at_ms: 1, offset: 1, bytes: 10, frame }) + '\n'
        + JSON.stringify({ at_ms: 2, offset: 3, bytes: 10, frame }) + '\n',
    );
    const holed = new JointStore({ dir });
    assert.throws(
      () => holed.loadRound('jr_holed'),
      (error) => error.code === 'JOINT_RELAY_HISTORY_GAP',
    );
    assert.equal(jointStatusFor('JOINT_RELAY_HISTORY_GAP'), 409);
  });

  it('fails closed when a persisted frame line is corrupt', () => {
    const roundDir = path.join(dir, 'joint', 'jr_corrupt');
    fs.mkdirSync(roundDir, { recursive: true });
    fs.writeFileSync(path.join(roundDir, 'frames.jsonl'), '{not-json}\n');
    const store = new JointStore({ dir });
    assert.throws(() => store.loadRound('jr_corrupt'), (error) => error.code === 'JOINT_RELAY_LOG_CORRUPT');
  });
});

describe('joint relay HTTP route', () => {
  let relay;
  let base;
  let dir;
  let a;
  let b;
  let tokenA;
  let tokenB;

  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w2m-joint-http-'));
    relay = createRelayServer({
      host: '127.0.0.1',
      port: 0,
      stateDir: dir,
      jointRelayFallback: 'auto',
      logger: null,
      operatorToken: 'op',
    });
    await relay.listen({ host: '127.0.0.1', port: 0 });
    base = `http://127.0.0.1:${relay.port}`;
    a = keypair();
    b = keypair();
    const codeA = relay.state.createPairingCode({});
    const pairedA = await (await fetch(base + '/v1/pair', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pairing_code: codeA, machine_id: 'mac-mini', caps: relayCaps(), public_key: a.publicKeyBase64 }),
    })).json();
    tokenA = pairedA.device_token;
    const codeB = relay.state.createPairingCode({});
    const pairedB = await (await fetch(base + '/v1/pair', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pairing_code: codeB, machine_id: 'tof', caps: relayCaps(), public_key: b.publicKeyBase64 }),
    })).json();
    tokenB = pairedB.device_token;
  });

  after(async () => {
    await relay.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  async function postFrame(pathname, frame, token = tokenA) {
    return fetch(base + pathname, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ frame }),
    });
  }

  it('opens, reads and hash-acks a round for a participant', async () => {
    const frame = buildOpen({
      body: roundOpenBody(['mac-mini', 'tof'], relay.relayId),
      signer: { privateKey: a.privateKey, keyId: 'mac-mini' },
    });
    const opened = await postFrame('/v1/joint/rounds', frame);
    assert.equal(opened.status, 200);
    const openedBody = await opened.json();
    assert.equal(openedBody.ok, true);
    assert.equal(openedBody.offset, 1);
    assert.equal(openedBody.offset_base, 1);

    const head = await (await fetch(base + '/v1/joint/head?round_id=jr_test1', {
      headers: { authorization: `Bearer ${tokenB}` },
    })).json();
    assert.equal(head.frame_count, 1);
    assert.equal(head.offset_base, 1);
    assert.equal(head.head_offset, 1);
    assert.deepEqual(head.senders, [{ machine_id: 'mac-mini', last_seq: 1, last_frame_sha256: frameSha256(frame) }]);

    const read = await (await fetch(base + '/v1/joint/frames?round_id=jr_test1&since=0', {
      headers: { authorization: `Bearer ${tokenB}` },
    })).json();
    assert.equal(read.frames.length, 1);
    assert.equal(read.frames[0].offset, 1);
    assert.equal(read.frames[0].frame.type, 'round_open');
    assert.equal(read.next_offset, 1);
    assert.equal(read.has_more, false);

    // The pre-3.9.7 parameter still reads from the start of this round.
    const legacyRead = await (await fetch(base + '/v1/joint/frames?round_id=jr_test1&after_offset=-1', {
      headers: { authorization: `Bearer ${tokenB}` },
    })).json();
    assert.equal(legacyRead.frames.length, 1);
    assert.equal(legacyRead.frames[0].offset, 1);

    const ackResponse = await fetch(base + '/v1/joint/ack', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${tokenB}` },
      body: JSON.stringify({ round_id: 'jr_test1', offset: 1, frame_sha256: frameSha256(frame) }),
    });
    assert.equal(ackResponse.status, 200);
    const ack = await ackResponse.json();
    assert.equal(ack.ok, true);
    assert.equal(ack.ack.offset, 1);
    assert.equal(ack.ack.frame_sha256, frameSha256(frame));

    const results = await (await fetch(base + '/v1/joint/results?round_id=jr_test1', {
      headers: { authorization: `Bearer ${tokenB}` },
    })).json();
    assert.equal(results.ok, true);
    assert.equal(results.offset_base, 1);
    assert.equal(results.merge_result, null);
  });

  it('accepts a proposal sync page that re-announces another author ref', async () => {
    const open = buildOpen({
      roundId: 'jr_sync_http',
      body: roundOpenBody(['mac-mini', 'tof'], relay.relayId),
      signer: { privateKey: a.privateKey, keyId: 'mac-mini' },
    });
    assert.equal((await postFrame('/v1/joint/rounds', open)).status, 200);
    const page = buildRelayFrame({
      round_id: 'jr_sync_http',
      from: 'mac-mini',
      type: 'proposal_sync_page',
      seq: 2,
      prev_sha256: frameSha256(open),
      body: {
        items: [{
          proposal_id: 'pr_1',
          author_machine_id: 'tof',
          revision: 1,
          sections_count: 1,
          content_bytes: 42,
          blob_bytes: 128,
          content_sha256: 'a'.repeat(64),
          blob_sha256: 'b'.repeat(64),
          platform: 'linux',
          state: 'proposed',
          ref: 0,
        }],
        next_cursor: 1,
        set_sha256: 'e'.repeat(64),
      },
      refs: [{
        plane: 'git',
        repo_id: 'TwinsEarth/joint-content',
        ref: 'refs/w2m/joint/jr_sync_http/tof',
        commit: 'c'.repeat(40),
        path: 'joint/jr_sync_http/proposal/pr_1.json',
        blob_sha256: 'b'.repeat(64),
        blob_bytes: 128,
      }],
      signer: { privateKey: a.privateKey, keyId: 'mac-mini' },
    });
    assert.equal(page.ok, true, JSON.stringify(page));
    const published = await postFrame('/v1/joint/frames', page.frame);
    assert.equal(published.status, 200);
    const read = await (await fetch(base + '/v1/joint/frames?round_id=jr_sync_http&since=1', {
      headers: { authorization: `Bearer ${tokenB}` },
    })).json();
    assert.equal(read.frames.length, 1);
    assert.equal(read.frames[0].frame.type, 'proposal_sync_page');
    assert.equal(read.frames[0].frame.refs[0].ref, 'refs/w2m/joint/jr_sync_http/tof');
  });

  it('uses the same hash-bound ack through the client bus', async () => {
    const frame = buildOpen({
      roundId: 'jr_bus_ack',
      body: roundOpenBody(['mac-mini', 'tof'], relay.relayId),
      signer: { privateKey: a.privateKey, keyId: 'mac-mini' },
    });
    const bus = new JointRelayBus({ rabbitUrl: base, token: tokenA });
    const opened = await bus.openRound(frame);
    assert.equal(opened.ok, true);
    assert.equal(opened.offset, 1);
    const meta = await bus.meta();
    assert.equal(meta.ok, true);
    assert.equal(meta.features.joint_relay.v, 1);
    assert.equal(meta.features.joint_relay.offset_base, 1);
    const ack = await bus.ack('jr_bus_ack', 1, frameSha256(frame));
    assert.equal(ack.ok, true);
    assert.equal(ack.ack.frame_sha256, frameSha256(frame));
  });

  it('returns a duplicate receipt without growing the log', async () => {
    const frame = buildOpen({
      roundId: 'jr_duplicate_http',
      body: roundOpenBody(['mac-mini', 'tof'], relay.relayId),
      signer: { privateKey: a.privateKey, keyId: 'mac-mini' },
    });
    assert.equal((await postFrame('/v1/joint/rounds', frame)).status, 200);
    const next = heartbeat({
      roundId: 'jr_duplicate_http', from: 'mac-mini', seq: 2, prevSha256: frameSha256(frame),
      signer: { privateKey: a.privateKey, keyId: 'mac-mini' },
    });
    assert.equal((await postFrame('/v1/joint/frames', next)).status, 200);
    const duplicate = await postFrame('/v1/joint/frames', next);
    assert.equal(duplicate.status, 200);
    const body = await duplicate.json();
    assert.equal(body.duplicate, true);
    assert.equal(body.offset, 2);
    const head = await (await fetch(base + '/v1/joint/head?round_id=jr_duplicate_http', {
      headers: { authorization: `Bearer ${tokenA}` },
    })).json();
    assert.equal(head.frame_count, 2);
  });

  it('refuses a non-participant, a bad signature and an unsigned request', async () => {
    const frame = heartbeat({
      roundId: 'jr_test1', from: 'mac-mini', seq: 2, prevSha256: frameSha256(buildOpen({
        body: roundOpenBody(['mac-mini', 'tof'], relay.relayId),
        signer: { privateKey: a.privateKey, keyId: 'mac-mini' },
      })), signer: { privateKey: a.privateKey, keyId: 'mac-mini' },
    });
    const unsigned = await fetch(base + '/v1/joint/frames', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ frame }),
    });
    assert.equal(unsigned.status, 401);

    const forged = { ...frame, from: 'tof' };
    const bad = await postFrame('/v1/joint/frames', forged, tokenB);
    assert.equal(bad.status, 401);
  });

  it('rejects an expired frame with the TTL error', async () => {
    const stale = heartbeat({
      roundId: 'jr_test1', from: 'mac-mini', seq: 2,
      prevSha256: frameSha256(buildOpen({
        body: roundOpenBody(['mac-mini', 'tof'], relay.relayId),
        signer: { privateKey: a.privateKey, keyId: 'mac-mini' },
      })),
      now: Date.now() - 600_001,
      signer: { privateKey: a.privateKey, keyId: 'mac-mini' },
    });
    const response = await postFrame('/v1/joint/frames', stale);
    assert.equal(response.status, 410);
    assert.equal((await response.json()).error.code, 'JOINT_RELAY_TTL_EXPIRED');
  });

  it('refuses wrong relay binding and unsupported or unkeyed participants', async () => {
    const wrongRelay = buildOpen({
      roundId: 'jr_wrong_relay',
      body: roundOpenBody(['mac-mini', 'tof'], 'relay-other'),
      signer: { privateKey: a.privateKey, keyId: 'mac-mini' },
    });
    const wrongResponse = await postFrame('/v1/joint/rounds', wrongRelay);
    assert.equal(wrongResponse.status, 409);
    assert.equal((await wrongResponse.json()).error.code, 'JOINT_RELAY_TRANSPORT_MISMATCH');

    const missingKey = buildOpen({
      roundId: 'jr_missing_key',
      body: roundOpenBody(['mac-mini', 'missing-machine'], relay.relayId),
      signer: { privateKey: a.privateKey, keyId: 'mac-mini' },
    });
    const missingResponse = await postFrame('/v1/joint/rounds', missingKey);
    assert.equal(missingResponse.status, 403);
    assert.equal((await missingResponse.json()).error.code, 'JOINT_RELAY_KEY_UNREGISTERED');

    const code = relay.state.createPairingCode({});
    const oldPeer = await (await fetch(base + '/v1/pair', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pairing_code: code, machine_id: 'old-peer', caps: { plugin_version: '3.9.5' }, public_key: keypair().publicKeyBase64 }),
    })).json();
    assert.ok(oldPeer.device_token);
    const unsupported = buildOpen({
      roundId: 'jr_old_peer',
      body: roundOpenBody(['mac-mini', 'old-peer'], relay.relayId),
      signer: { privateKey: a.privateKey, keyId: 'mac-mini' },
    });
    const unsupportedResponse = await postFrame('/v1/joint/rounds', unsupported);
    assert.equal(unsupportedResponse.status, 422);
    const unsupportedBody = await unsupportedResponse.json();
    assert.equal(unsupportedBody.error.code, 'JOINT_RELAY_PEER_UNSUPPORTED');
    assert.deepEqual(unsupportedBody.detail.machine_ids, ['old-peer']);

    // 3.9.6 speaks the 0-based protocol and must not enter a 3.9.7 round.
    const code396 = relay.state.createPairingCode({});
    const peer396 = await (await fetch(base + '/v1/pair', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        pairing_code: code396,
        machine_id: 'peer-396',
        caps: { ...relayCaps(), plugin_version: '3.9.6' },
        public_key: keypair().publicKeyBase64,
      }),
    })).json();
    assert.ok(peer396.device_token);
    const blocked = buildOpen({
      roundId: 'jr_peer_396',
      body: roundOpenBody(['mac-mini', 'peer-396'], relay.relayId),
      signer: { privateKey: a.privateKey, keyId: 'mac-mini' },
    });
    const blockedResponse = await postFrame('/v1/joint/rounds', blocked);
    assert.equal(blockedResponse.status, 422);
    assert.equal((await blockedResponse.json()).error.code, 'JOINT_RELAY_PEER_UNSUPPORTED');
  });

  it('advertises structured relay metadata only when enabled', async () => {
    const health = await (await fetch(base + '/healthz')).json();
    assert.equal(health.features.includes('joint-relay-v1'), true);
    const meta = await (await fetch(base + '/v1/meta')).json();
    assert.equal(meta.features.joint_relay.v, 1);
    assert.equal(meta.features.joint_relay.max_frame_bytes, 16_384);
    assert.deepEqual(meta.features.joint_relay.transports, ['relay-control']);
    assert.equal(meta.features.joint_relay.frame_types.length, 18);
    assert.equal(meta.features.joint_relay.min_plugin_version, '3.9.10');
    assert.equal(meta.features.joint_relay.offset_base, 1);
    assert.equal(meta.features.joint_relay.read.since, 'exclusive');
    assert.equal(meta.features.joint_relay.read.max_frames, 128);
    assert.equal(meta.features.joint_relay.read.max_bytes, 65_536);
    assert.equal(jointStatusFor('JOINT_RELAY_BACKPRESSURE'), 503);
  });

  it('keeps joint routes closed with a 404 when the feature is off', async () => {
    const offDir = fs.mkdtempSync(path.join(os.tmpdir(), 'w2m-joint-off-'));
    const off = createRelayServer({ host: '127.0.0.1', port: 0, stateDir: offDir, jointRelayFallback: 'off', logger: null });
    try {
      await off.listen({ host: '127.0.0.1', port: 0 });
      const offBase = `http://127.0.0.1:${off.port}`;
      const meta = await (await fetch(offBase + '/v1/meta')).json();
      assert.deepEqual(meta.features, {});
      const response = await fetch(offBase + '/v1/joint/rounds');
      assert.equal(response.status, 404);
      assert.equal((await response.json()).error.code, 'JOINT_RELAY_DISABLED');
    } finally {
      await off.close();
      fs.rmSync(offDir, { recursive: true, force: true });
    }
  });
});

describe('joint relay client pull loop (3.9.7)', () => {
  const MACHINES = [
    { machine_id: 'm1', name: 'ToFuture' },
    { machine_id: 'm2', name: 'macmini' },
  ];

  function peerFrame({ roundId, from, seq, prevSha256, signer, type = 'heartbeat' }) {
    const built = buildRelayFrame({
      round_id: roundId,
      from,
      type,
      seq,
      prev_sha256: prevSha256,
      body: { transport_state: 'active', stage: 'collecting', offset: seq - 1, lease_ms: 30_000 },
      signer,
    });
    assert.equal(built.ok, true, JSON.stringify(built));
    return built.frame;
  }

  async function makePullService({ build, offsetBase = 1, pageSize = 2, seed = null, memberKeys = [] }) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w2m-joint-pull-'));
    const store = createFleetJointStore({ stateDir: dir });
    const nowRef = { value: 1_000 };
    const service = createFleetJointService({
      store,
      machineId: 'm1',
      machineName: 'ToFuture',
      bus: {
        state: () => ({ ready: true, has_on_message: true, reason: null }),
        attach: () => ({ ok: true }),
        detach: () => ({ ok: true }),
        broadcast: async ({ peers }) => ({ ok: true, sent: peers, failed: [] }),
      },
      now: () => nowRef.value,
    });
    const opened = await service.open({
      mode: 'planB',
      task: { title: 'relay pull', brief: 'paging and gap stop' },
      participants: MACHINES,
    });
    assert.equal(opened.ok, true, JSON.stringify(opened));
    const roundId = opened.round.round_id;
    if (seed !== null) {
      const loaded = service.requireRound(roundId);
      assert.equal(loaded.ok, true);
      Object.assign(loaded.round, seed);
      service.save(loaded.round);
    }
    const frames = build(roundId);
    const entries = frames.map((frame, index) => ({ offset: offsetBase + index, frame, bytes: 100 }));
    const headOffset = entries.length === 0 ? offsetBase - 1 : entries[entries.length - 1].offset;
    const acks = [];
    const reads = [];
    const bus = {
      head: async () => ({ ok: true, offset_base: offsetBase, head_offset: headOffset, frame_count: entries.length, member_keys: memberKeys }),
      read: async (id, { since = null, limit = 50 } = {}) => {
        reads.push({ id, since, limit });
        const from = Number.isSafeInteger(since) ? since : offsetBase - 1;
        const page = entries.filter((entry) => entry.offset > from).slice(0, pageSize);
        const nextOffset = page.length === 0 ? from : page[page.length - 1].offset;
        return {
          ok: true,
          frames: page,
          offset_base: offsetBase,
          since: from,
          next_offset: nextOffset,
          has_more: nextOffset < headOffset,
          head_offset: headOffset,
          head_sha256: null,
          member_keys: memberKeys,
        };
      },
      ack: async (id, offset, sha) => {
        acks.push({ id, offset, sha });
        return { ok: true, ack: { offset, frame_sha256: sha } };
      },
      listRounds: async () => ({ ok: true, rounds: [{ round_id: roundId }] }),
    };
    service.relayControl = {
      available: true,
      bus,
      relayId: 'relay-1',
      readContent: async () => ({ ok: true, content: { payload: {} } }),
      readRef: async () => ({ ok: true, content: { payload: {} } }),
    };
    return { dir, service, roundId, acks, reads };
  }

  it('pages to the end of the round and acks the last applied offset', async () => {
    const keys = keypair();
    const { dir, service, roundId, acks, reads } = await makePullService({
      memberKeys: [{ device_id: 'm2', public_key: keys.publicKeyBase64 }],
      build: (id) => {
        const frames = [];
        let prev = null;
        for (let seq = 1; seq <= 5; seq += 1) {
          const frame = peerFrame({
            roundId: id, from: 'm2', seq, prevSha256: prev,
            signer: { privateKey: keys.privateKey, keyId: 'm2' },
          });
          frames.push(frame);
          prev = frameSha256(frame);
        }
        return frames;
      },
    });
    try {
      const synced = await service.syncRelayRounds({ roundId });
      assert.equal(synced.ok, true);
      assert.equal(synced.applied.length, 5);
      assert.equal(synced.stopped.length, 0);
      // Three pages of two frames each: the loop followed has_more instead of stopping at a page.
      assert.equal(reads.length, 3);
      assert.equal(acks.length, 1);
      assert.equal(acks[0].offset, 5);
      const stored = service.requireRound(roundId);
      assert.equal(stored.round.relay_cursor, 5);
      assert.equal(stored.round.relay_cursor_base, 1);
      assert.equal(stored.round.relay_sender_heads.m2.seq, 5);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('stops at a rejected frame and never advances the cursor past it', async () => {
    const keys = keypair();
    const { dir, service, roundId, acks } = await makePullService({
      memberKeys: [{ device_id: 'm2', public_key: keys.publicKeyBase64 }],
      build: (id) => {
        const first = peerFrame({
          roundId: id, from: 'm2', seq: 1, prevSha256: null,
          signer: { privateKey: keys.privateKey, keyId: 'm2' },
        });
        const outsider = peerFrame({
          roundId: id, from: 'outsider', seq: 1, prevSha256: null,
          signer: { privateKey: keypair().privateKey, keyId: 'outsider' },
        });
        const third = peerFrame({
          roundId: id, from: 'm2', seq: 2, prevSha256: frameSha256(first),
          signer: { privateKey: keys.privateKey, keyId: 'm2' },
        });
        return [first, outsider, third];
      },
    });
    try {
      const synced = await service.syncRelayRounds({ roundId });
      assert.equal(synced.ok, true);
      assert.equal(synced.applied.length, 1);
      assert.equal(synced.stopped.length, 1);
      assert.equal(synced.stopped[0].code, 'JOINT_FRAME_SENDER_NOT_PARTICIPANT');
      assert.equal(synced.stopped[0].offset, 2);
      const stored = service.requireRound(roundId);
      assert.equal(stored.round.relay_cursor, 1);
      assert.equal(acks.length, 1);
      assert.equal(acks[0].offset, 1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('stops when a sender chain does not continue', async () => {
    const keys = keypair();
    const { dir, service, roundId } = await makePullService({
      memberKeys: [{ device_id: 'm2', public_key: keys.publicKeyBase64 }],
      build: (id) => {
        const first = peerFrame({
          roundId: id, from: 'm2', seq: 1, prevSha256: null,
          signer: { privateKey: keys.privateKey, keyId: 'm2' },
        });
        const broken = peerFrame({
          roundId: id, from: 'm2', seq: 2, prevSha256: 'a'.repeat(64),
          signer: { privateKey: keys.privateKey, keyId: 'm2' },
        });
        return [first, broken];
      },
    });
    try {
      const synced = await service.syncRelayRounds({ roundId });
      assert.equal(synced.applied.length, 1);
      assert.equal(synced.stopped[0].code, 'JOINT_RELAY_CHAIN_GAP');
      assert.equal(synced.stopped[0].offset, 2);
      assert.equal(service.requireRound(roundId).round.relay_cursor, 1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses to map a 0-based watermark onto a 1-based round', async () => {
    const { dir, service, roundId, reads } = await makePullService({
      build: () => [],
      seed: { relay_cursor: 4, relay_cursor_base: 0 },
    });
    try {
      const synced = await service.syncRelayRounds({ roundId });
      assert.equal(synced.applied.length, 0);
      assert.equal(synced.stopped.length, 1);
      assert.equal(synced.stopped[0].code, 'JOINT_RELAY_CURSOR_BASE_MISMATCH');
      assert.equal(reads.length, 0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
