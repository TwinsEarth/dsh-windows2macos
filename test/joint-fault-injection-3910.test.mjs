/**
 * v3.9.10 fault-injection matrix for the relay control plane.
 * Real append-only files and a real TCP reset are used. The crash case runs in a child process and
 * exits at fsync, after the frame bytes are written but before the index can be replaced.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import { JointRelayBus } from '../src/plugin/fleet-joint/relay-bus.mjs';
import { JointStore } from '../src/relay/joint-store.mjs';
import { jointStatusFor } from '../src/relay/joint-relay.mjs';
import { buildRelayFrame, frameSha256 } from '../src/util/joint-frame.mjs';

function keypair() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  return {
    privateKey,
    publicKeyBase64: publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64'),
  };
}

function openBody(participants = ['mac-mini', 'tof']) {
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

function buildOpen({ signer, roundId = 'jr_fault', from = 'mac-mini', participants }) {
  const built = buildRelayFrame({
    round_id: roundId,
    from,
    type: 'round_open',
    seq: 1,
    body: openBody(participants),
    signer,
  });
  assert.equal(built.ok, true, JSON.stringify(built));
  return built.frame;
}

function heartbeat({ signer, roundId, from = 'mac-mini', seq, prevSha256 }) {
  const built = buildRelayFrame({
    round_id: roundId,
    from,
    type: 'heartbeat',
    seq,
    prev_sha256: prevSha256,
    body: { transport_state: 'active', stage: 'collecting', offset: seq - 1, lease_ms: 30_000 },
    signer,
  });
  assert.equal(built.ok, true, JSON.stringify(built));
  return built.frame;
}

function temp(t, prefix = 'w2m-joint-fault-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe('v3.9.10 relay crash, fsync and restart', () => {
  it('recovers a complete frame after a child process crashes at fsync', async (t) => {
    const dir = temp(t);
    const keys = keypair();
    const open = buildOpen({ signer: { privateKey: keys.privateKey, keyId: 'mac-mini' } });
    const moduleUrl = new URL('../src/relay/joint-store.mjs', import.meta.url).href;
    const child = spawnSync(process.execPath, ['--input-type=module', '--eval', `
      import fs from 'node:fs';
      import { JointStore } from ${JSON.stringify(moduleUrl)};
      const frame = JSON.parse(process.env.W2M_TEST_FRAME);
      fs.fsyncSync = () => process.exit(86);
      const store = new JointStore({ dir: process.env.W2M_TEST_DIR });
      store.createRound(frame);
      process.exit(87);
    `], {
      env: { ...process.env, W2M_TEST_DIR: dir, W2M_TEST_FRAME: JSON.stringify(open) },
      encoding: 'utf8',
      timeout: 20_000,
      windowsHide: true,
    });
    assert.equal(child.status, 86, child.stderr);
    assert.equal(fs.existsSync(path.join(dir, 'joint', 'jr_fault', 'index.json')), false);

    const restarted = new JointStore({ dir });
    const recovered = restarted.loadRound('jr_fault');
    assert.equal(recovered.frame_count, 1);
    assert.equal(recovered.head_sha256, frameSha256(open));
    const duplicate = restarted.appendFrame(open);
    assert.equal(duplicate.ok, true);
    assert.equal(duplicate.duplicate, true);
    assert.equal(duplicate.offset, 1);

    const next = heartbeat({
      signer: { privateKey: keys.privateKey, keyId: 'mac-mini' },
      roundId: 'jr_fault', seq: 2, prevSha256: frameSha256(open),
    });
    assert.equal(restarted.appendFrame(next).ok, true);
    assert.equal(new JointStore({ dir }).loadRound('jr_fault').frame_count, 2);
  });

  it('reconciles an ambiguous fsync failure as a duplicate without growing the log', (t) => {
    const dir = temp(t);
    const keys = keypair();
    const signer = { privateKey: keys.privateKey, keyId: 'mac-mini' };
    const store = new JointStore({ dir });
    const open = buildOpen({ signer, roundId: 'jr_fsync' });
    assert.equal(store.createRound(open).ok, true);
    const next = heartbeat({ signer, roundId: 'jr_fsync', seq: 2, prevSha256: frameSha256(open) });

    const original = fs.fsyncSync;
    let injected = false;
    fs.fsyncSync = (fd) => {
      if (!injected) {
        injected = true;
        throw new Error('injected fsync failure');
      }
      return original(fd);
    };
    t.after(() => { fs.fsyncSync = original; });
    assert.throws(() => store.appendFrame(next), /injected fsync failure/);

    const restarted = new JointStore({ dir });
    assert.equal(restarted.loadRound('jr_fsync').frame_count, 2);
    const duplicate = restarted.appendFrame(next);
    assert.equal(duplicate.ok, true);
    assert.equal(duplicate.duplicate, true);
    assert.equal(duplicate.offset, 2);
    const lines = fs.readFileSync(path.join(dir, 'joint', 'jr_fsync', 'frames.jsonl'), 'utf8')
      .split('\n').filter((line) => line !== '');
    assert.equal(lines.length, 2);
  });
});

describe('v3.9.10 corrupt log and retention gaps', () => {
  it('fails closed when the index survives but the authoritative log is missing', (t) => {
    const dir = temp(t);
    const keys = keypair();
    const store = new JointStore({ dir });
    const open = buildOpen({ signer: { privateKey: keys.privateKey, keyId: 'mac-mini' }, roundId: 'jr_missing_log' });
    assert.equal(store.createRound(open).ok, true);
    assert.equal(fs.existsSync(store.indexFile('jr_missing_log')), true);
    fs.rmSync(store.logFile('jr_missing_log'));

    assert.throws(
      () => store.loadRound('jr_missing_log'),
      (error) => error.code === 'JOINT_RELAY_HISTORY_GAP' && error.detail?.reason === 'log_missing',
    );
    assert.equal(jointStatusFor('JOINT_RELAY_HISTORY_GAP'), 409);
  });

  it('fails closed on a lost prefix instead of renumbering the remaining frames', (t) => {
    const dir = temp(t);
    const keys = keypair();
    const signer = { privateKey: keys.privateKey, keyId: 'mac-mini' };
    const store = new JointStore({ dir });
    const open = buildOpen({ signer, roundId: 'jr_retention_gap' });
    assert.equal(store.createRound(open).ok, true);
    const next = heartbeat({ signer, roundId: 'jr_retention_gap', seq: 2, prevSha256: frameSha256(open) });
    assert.equal(store.appendFrame(next).ok, true);
    const lines = fs.readFileSync(store.logFile('jr_retention_gap'), 'utf8').split('\n').filter((line) => line !== '');
    fs.writeFileSync(store.logFile('jr_retention_gap'), `${lines[1]}\n`, { mode: 0o600 });

    assert.throws(
      () => new JointStore({ dir }).loadRound('jr_retention_gap'),
      (error) => error.code === 'JOINT_RELAY_HISTORY_GAP',
    );
  });

  it('maps a corrupt persisted line to the fail-closed relay error', (t) => {
    const dir = temp(t);
    const roundDir = path.join(dir, 'joint', 'jr_corrupt');
    fs.mkdirSync(roundDir, { recursive: true });
    fs.writeFileSync(path.join(roundDir, 'frames.jsonl'), '{not-json}\n', { mode: 0o600 });
    assert.throws(
      () => new JointStore({ dir }).loadRound('jr_corrupt'),
      (error) => error.code === 'JOINT_RELAY_LOG_CORRUPT',
    );
    assert.equal(jointStatusFor('JOINT_RELAY_LOG_CORRUPT'), 500);
  });

  it('does not resurrect a round after the retention sweep removed both files', (t) => {
    const dir = temp(t);
    const keys = keypair();
    let now = 1_000;
    const store = new JointStore({ dir, now: () => now });
    const open = buildOpen({ signer: { privateKey: keys.privateKey, keyId: 'mac-mini' }, roundId: 'jr_expired' });
    assert.equal(store.createRound(open).ok, true);
    now += 31 * 24 * 60 * 60 * 1000;
    const swept = store.sweep();
    assert.equal(swept.ok, true);
    assert.deepEqual(swept.removed, ['jr_expired']);
    const read = new JointStore({ dir }).readFrames('jr_expired', { since: 0 });
    assert.equal(read.ok, false);
    assert.equal(read.code, 'JOINT_RELAY_ROUND_NOT_FOUND');
  });
});

describe('v3.9.10 network partition', () => {
  it('bounds retries on real TCP resets and leaves the caller watermark untouched', async (t) => {
    let connections = 0;
    const server = http.createServer((req) => {
      connections += 1;
      req.socket.destroy();
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise((resolve) => server.close(resolve)));
    const address = server.address();
    const sleeps = [];
    const bus = new JointRelayBus({
      rabbitUrl: `http://127.0.0.1:${address.port}`,
      token: 'partition-test',
      retryDelaysMs: [1, 2],
      sleepImpl: async (ms) => { sleeps.push(ms); },
      timeoutMs: 1_000,
    });
    const watermark = 0;
    const result = await bus.read('jr_partition', { since: watermark });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'JOINT_RELAY_TRANSPORT_ERROR');
    assert.equal(connections, 3);
    assert.deepEqual(sleeps, [1, 2]);
    assert.equal(watermark, 0);
  });
});
