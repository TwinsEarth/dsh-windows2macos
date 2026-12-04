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
    plugin_version: '3.9.6',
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
    assert.equal(duplicate.offset, 0);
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
    assert.equal(store.recordAck('jr_ack', 'tof', { offset: 0 }).code, 'JOINT_RELAY_HASH_INVALID');
    assert.equal(store.recordAck('jr_ack', 'tof', { offset: 0, frameSha256: '0'.repeat(64) }).code, 'JOINT_RELAY_ACK_INVALID');
    const ack = store.recordAck('jr_ack', 'tof', { offset: 0, frameSha256: frameSha256(open) });
    assert.equal(ack.ok, true);
    assert.equal(ack.ack.frame_sha256, frameSha256(open));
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
    assert.equal(openedBody.offset, 0);

    const head = await (await fetch(base + '/v1/joint/head?round_id=jr_test1', {
      headers: { authorization: `Bearer ${tokenB}` },
    })).json();
    assert.equal(head.frame_count, 1);
    assert.deepEqual(head.senders, [{ machine_id: 'mac-mini', last_seq: 1, last_frame_sha256: frameSha256(frame) }]);

    const read = await (await fetch(base + '/v1/joint/frames?round_id=jr_test1&after_offset=-1', {
      headers: { authorization: `Bearer ${tokenB}` },
    })).json();
    assert.equal(read.frames.length, 1);
    assert.equal(read.frames[0].frame.type, 'round_open');

    const ackResponse = await fetch(base + '/v1/joint/ack', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${tokenB}` },
      body: JSON.stringify({ round_id: 'jr_test1', offset: 0, frame_sha256: frameSha256(frame) }),
    });
    assert.equal(ackResponse.status, 200);
    const ack = await ackResponse.json();
    assert.equal(ack.ok, true);
    assert.equal(ack.ack.offset, 0);
    assert.equal(ack.ack.frame_sha256, frameSha256(frame));

    const results = await (await fetch(base + '/v1/joint/results?round_id=jr_test1', {
      headers: { authorization: `Bearer ${tokenB}` },
    })).json();
    assert.equal(results.ok, true);
    assert.equal(results.merge_result, null);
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
    const meta = await bus.meta();
    assert.equal(meta.ok, true);
    assert.equal(meta.features.joint_relay.v, 1);
    const ack = await bus.ack('jr_bus_ack', 0, frameSha256(frame));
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
    assert.equal(body.offset, 1);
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
  });

  it('advertises structured relay metadata only when enabled', async () => {
    const health = await (await fetch(base + '/healthz')).json();
    assert.equal(health.features.includes('joint-relay-v1'), true);
    const meta = await (await fetch(base + '/v1/meta')).json();
    assert.equal(meta.features.joint_relay.v, 1);
    assert.equal(meta.features.joint_relay.max_frame_bytes, 16_384);
    assert.deepEqual(meta.features.joint_relay.transports, ['relay-control']);
    assert.equal(meta.features.joint_relay.frame_types.length, 18);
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
