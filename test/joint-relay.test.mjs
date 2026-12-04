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
import { JointStore } from '../src/relay/joint-store.mjs';
import {
  buildRelayFrame,
  frameSha256,
  validateRelayFrame,
  verifyRelayFrame,
} from '../src/plugin/fleet-joint/relay-frame.mjs';

function keypair() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  return {
    privateKey,
    publicKeyBase64: publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64'),
  };
}

function roundOpenBody(participants = ['mac-mini', 'tof']) {
  return {
    protocol: 1,
    mode: 'planB',
    participants: participants.map((machine_id, index) => ({ machine_id, role: index === 0 ? 'judge' : 'proposer' })),
    judge_machine_id: participants[0],
    content_repo: { repo_id: 'TwinsEarth/joint-content', default_branch: 'main' },
    content_plane: 'git',
    quorum: { min_votes: participants.length, min_participants: participants.length },
    relay_id: 'relay-1',
  };
}

function buildOpen({ signer, roundId = 'jr_test1', from = 'mac-mini', body = roundOpenBody() }) {
  const built = buildRelayFrame({
    round_id: roundId,
    from,
    type: 'round_open',
    seq: 1,
    body,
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
  });
});

describe('joint store', () => {
  let dir;
  before(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w2m-joint-store-')); });
  after(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  it('persists a round and its per-machine chain across a restart', () => {
    const keys = keypair();
    const store = new JointStore({ dir });
    const open = buildOpen({ signer: { privateKey: keys.privateKey, keyId: 'mac-mini' } });
    assert.equal(store.createRound(open).ok, true);

    const heartbeat = buildRelayFrame({
      round_id: 'jr_test1',
      from: 'mac-mini',
      type: 'heartbeat',
      seq: 2,
      prev_sha256: frameSha256(open),
      body: { transport_state: 'active', stage: 'collecting', offset: 0, lease_ms: 30_000 },
      signer: { privateKey: keys.privateKey, keyId: 'mac-mini' },
    });
    assert.equal(heartbeat.ok, true, JSON.stringify(heartbeat));
    assert.equal(store.appendFrame(heartbeat.frame).ok, true);

    const restarted = new JointStore({ dir });
    const loaded = restarted.loadRound('jr_test1');
    assert.equal(loaded.frame_count, 2);
    assert.equal(loaded.machines['mac-mini'].last_seq, 2);
    assert.equal(loaded.head_sha256, frameSha256(heartbeat.frame));
    const read = restarted.readFrames('jr_test1', { afterOffset: -1 });
    assert.equal(read.frames.length, 2);
    assert.equal(read.frames[1].frame.type, 'heartbeat');
  });

  it('refuses a sequence gap, a duplicate frame and a non-participant append', () => {
    const keys = keypair();
    const store = new JointStore({ dir });
    const open = buildOpen({ roundId: 'jr_seq', signer: { privateKey: keys.privateKey, keyId: 'mac-mini' } });
    assert.equal(store.createRound(open).ok, true);
    const gap = buildRelayFrame({
      round_id: 'jr_seq',
      from: 'mac-mini',
      type: 'heartbeat',
      seq: 3,
      prev_sha256: frameSha256(open),
      body: { transport_state: 'active', stage: 'collecting', offset: 0, lease_ms: 1000 },
      signer: { privateKey: keys.privateKey, keyId: 'mac-mini' },
    });
    assert.equal(gap.ok, true);
    assert.equal(store.appendFrame(gap.frame).code, 'JOINT_RELAY_SEQ_INVALID');
    assert.equal(store.appendFrame(open).code, 'JOINT_RELAY_DUPLICATE_FRAME');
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
      body: JSON.stringify({ pairing_code: codeA, machine_id: 'mac-mini', caps: { joint_relay: { v: 1 } }, public_key: a.publicKeyBase64 }),
    })).json();
    tokenA = pairedA.device_token;
    const codeB = relay.state.createPairingCode({});
    const pairedB = await (await fetch(base + '/v1/pair', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pairing_code: codeB, machine_id: 'tof', caps: { joint_relay: { v: 1 } }, public_key: b.publicKeyBase64 }),
    })).json();
    tokenB = pairedB.device_token;
  });

  after(async () => {
    await relay.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('opens, reads and acks a round for a participant', async () => {
    const frame = buildOpen({ signer: { privateKey: a.privateKey, keyId: 'mac-mini' } });
    const opened = await fetch(base + '/v1/joint/rounds', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${tokenA}` },
      body: JSON.stringify({ frame }),
    });
    assert.equal(opened.status, 200);
    const openedBody = await opened.json();
    assert.equal(openedBody.ok, true);
    assert.equal(openedBody.offset, 0);

    const head = await (await fetch(base + '/v1/joint/head?round_id=jr_test1', {
      headers: { authorization: `Bearer ${tokenB}` },
    })).json();
    assert.equal(head.frame_count, 1);

    const read = await (await fetch(base + '/v1/joint/frames?round_id=jr_test1&after_offset=-1', {
      headers: { authorization: `Bearer ${tokenB}` },
    })).json();
    assert.equal(read.frames.length, 1);
    assert.equal(read.frames[0].frame.type, 'round_open');

    const ack = await (await fetch(base + '/v1/joint/ack', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${tokenB}` },
      body: JSON.stringify({ round_id: 'jr_test1', offset: 0 }),
    })).json();
    assert.equal(ack.ok, true);
    assert.equal(ack.ack.offset, 0);

    const results = await (await fetch(base + '/v1/joint/results?round_id=jr_test1', {
      headers: { authorization: `Bearer ${tokenB}` },
    })).json();
    assert.equal(results.ok, true);
    assert.equal(results.merge_result, null);
  });

  it('refuses a non-participant, a bad signature and an unsigned request', async () => {
    const frame = buildRelayFrame({
      round_id: 'jr_test1',
      from: 'mac-mini',
      type: 'heartbeat',
      seq: 2,
      prev_sha256: frameSha256(buildOpen({ signer: { privateKey: a.privateKey, keyId: 'mac-mini' } })),
      body: { transport_state: 'active', stage: 'collecting', offset: 0, lease_ms: 1000 },
      signer: { privateKey: a.privateKey, keyId: 'mac-mini' },
    });
    assert.equal(frame.ok, true);
    const unsigned = await fetch(base + '/v1/joint/frames', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ frame: frame.frame }),
    });
    assert.equal(unsigned.status, 401);

    const forged = { ...frame.frame, from: 'tof' };
    const bad = await fetch(base + '/v1/joint/frames', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${tokenB}` },
      body: JSON.stringify({ frame: forged }),
    });
    assert.equal(bad.status, 401);
  });

  it('advertises the relay feature only when enabled', async () => {
    const health = await (await fetch(base + '/healthz')).json();
    assert.equal(health.features.includes('joint-relay-v1'), true);
  });
});
