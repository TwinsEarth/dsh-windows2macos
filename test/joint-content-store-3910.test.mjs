/**
 * v3.9.10 content-plane resilience: bounded backoff, durable per-round accounting, and validation
 * of the remote actually used by git. These tests use a real local bare repository; only the
 * network fault and the sleep are substituted, so a successful result still proves real git refs,
 * blobs, byte counts and hashes.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  JOINT_CONTENT_ROUND_MAX_BYTES,
  JointContentStore,
} from '../src/plugin/fleet-joint/content-store.mjs';

const GIT = process.env.W2M_GIT_BIN || 'git';
const REPO_ID = 'TwinsEarth/joint-content';

function git(args, cwd = null) {
  return execFileSync(GIT, [...(cwd === null ? [] : ['-C', cwd]), ...args], {
    encoding: 'utf8',
    windowsHide: true,
  });
}

function fixture(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'w2m-content-3910-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const remote = path.join(root, 'remote.git');
  git(['init', '--bare', '--quiet', remote]);
  const repoDir = path.join(root, 'work');
  const store = new JointContentStore({
    repoDir,
    repoId: REPO_ID,
    remoteUrl: remote,
    gitBin: GIT,
    retryBaseDelayMs: 5,
    sleep: async () => {},
    ...options,
  });
  return { root, remote, repoDir, store };
}

function publishInput(id, payload = { value: id }) {
  return { roundId: 'jr_content', machineId: 'tof', kind: 'proposal', id, payload };
}

function failOperation(store, operation, failures, message) {
  const original = store._git.bind(store);
  let attempts = 0;
  store._git = async (args, options) => {
    if (args[0] === operation) {
      attempts += 1;
      if (attempts <= failures) throw new Error(message);
    }
    return original(args, options);
  };
  return () => attempts;
}

describe('v3.9.10 content retry', () => {
  it('retries a transient publish with backoff and stops at the first success', async (t) => {
    const { store } = fixture(t);
    const sleeps = [];
    store.sleep = async (ms) => { sleeps.push(ms); };
    const attempts = failOperation(store, 'push', 2, 'fatal: unable to connect: Connection reset by peer');

    const published = await store.publish(publishInput('p-retry'));
    assert.equal(published.ok, true);
    assert.equal(attempts(), 3);
    assert.deepEqual(sleeps, [5, 10]);
    assert.equal(published.attempts, 3);

    const read = await store.fetch(published.ref, { roundId: 'jr_content', kind: 'proposal', id: 'p-retry' });
    assert.equal(read.ok, true);
    assert.deepEqual(read.content.payload, { value: 'p-retry' });
  });

  it('bounds an exhausted publish and does not account failed bytes', async (t) => {
    const { store } = fixture(t);
    const attempts = failOperation(store, 'push', 20, 'fatal: unable to connect: Connection timed out');

    const published = await store.publish(publishInput('p-down'));
    assert.equal(published.ok, false);
    assert.equal(published.code, 'JOINT_CONTENT_PUBLISH_FAILED');
    assert.equal(published.detail.attempts, 3);
    assert.equal(attempts(), 3);
    assert.equal(store.roundUsage('jr_content').bytes, 0);
  });

  it('does not retry a permanent HTTP 403', async (t) => {
    const { store } = fixture(t);
    const attempts = failOperation(store, 'push', 20, 'fatal: unable to access: The requested URL returned error: 403');

    const published = await store.publish(publishInput('p-forbidden'));
    assert.equal(published.ok, false);
    assert.equal(published.code, 'JOINT_CONTENT_PUBLISH_FAILED');
    assert.equal(published.detail.attempts, 1);
    assert.equal(attempts(), 1);
  });

  it('retries a transient fetch and preserves denial as a permanent typed result', async (t) => {
    const publisher = fixture(t, { rootName: 'publisher' });
    const published = await publisher.store.publish(publishInput('p-fetch'));
    assert.equal(published.ok, true);

    const reader = new JointContentStore({
      repoDir: path.join(publisher.root, 'reader'),
      repoId: REPO_ID,
      remoteUrl: publisher.remote,
      gitBin: GIT,
      retryBaseDelayMs: 5,
      sleep: async () => {},
    });
    const attempts = failOperation(reader, 'fetch', 2, 'fatal: unable to connect: Connection reset by peer');
    const fetched = await reader.fetch(published.ref, { roundId: 'jr_content', kind: 'proposal', id: 'p-fetch' });
    assert.equal(fetched.ok, true);
    assert.equal(attempts(), 3);
    assert.equal(fetched.attempts, 3);

    const deniedReader = new JointContentStore({
      repoDir: path.join(publisher.root, 'denied-reader'),
      repoId: REPO_ID,
      remoteUrl: publisher.remote,
      gitBin: GIT,
      retryBaseDelayMs: 5,
      sleep: async () => {},
    });
    const deniedAttempts = failOperation(deniedReader, 'fetch', 20, 'fatal: unable to access: The requested URL returned error: 403');
    const denied = await deniedReader.fetch(published.ref, { roundId: 'jr_content', kind: 'proposal', id: 'p-fetch' });
    assert.equal(denied.ok, false);
    assert.equal(denied.code, 'JOINT_CONTENT_FETCH_DENIED');
    assert.equal(denied.detail.attempts, 1);
    assert.equal(deniedAttempts(), 1);
  });
});

describe('v3.9.10 content fault verification', () => {
  it('rejects a tampered blob proof and leaves the durable round usage unchanged', async (t) => {
    const { store, remote, root } = fixture(t);
    const published = await store.publish(publishInput('p-authentic'));
    assert.equal(published.ok, true);
    const reader = new JointContentStore({
      repoDir: path.join(root, 'tamper-reader'),
      repoId: REPO_ID,
      remoteUrl: remote,
      gitBin: GIT,
    });
    const tampered = { ...published.ref, blob_sha256: '0'.repeat(64) };
    const fetched = await reader.fetch(tampered, { roundId: 'jr_content', kind: 'proposal', id: 'p-authentic' });
    assert.equal(fetched.ok, false);
    assert.equal(fetched.code, 'JOINT_CONTENT_HASH_MISMATCH');
    assert.equal(fetched.detail.field, 'blob_sha256');
    assert.equal(reader.roundUsage('jr_content').bytes, 0);
  });
});

describe('v3.9.10 content round accounting', () => {
  it('defaults the round ceiling to 64 MiB', () => {
    assert.equal(JOINT_CONTENT_ROUND_MAX_BYTES, 64 * 1024 * 1024);
  });

  it('deduplicates identical bytes, survives restart, and rejects a new object over the ceiling', async (t) => {
    const { store, remote, repoDir } = fixture(t, {
      roundMaxBytes: 1200,
      now: () => 1_700_000_000_000,
    });
    const first = await store.publish(publishInput('p-a'));
    assert.equal(first.ok, true);
    assert.equal(store.roundUsage('jr_content').bytes, first.content_bytes);

    const duplicate = await store.publish(publishInput('p-a'));
    assert.equal(duplicate.ok, true);
    assert.equal(store.roundUsage('jr_content').bytes, first.content_bytes);

    const restarted = new JointContentStore({
      repoDir,
      repoId: REPO_ID,
      remoteUrl: remote,
      gitBin: GIT,
      roundMaxBytes: 1200,
      now: () => 1_700_000_000_000,
    });
    assert.equal(restarted.roundUsage('jr_content').bytes, first.content_bytes);

    const tooLarge = await restarted.publish(publishInput('p-b', { value: 'x'.repeat(1400) }));
    assert.equal(tooLarge.ok, false);
    assert.equal(tooLarge.code, 'JOINT_CONTENT_TOO_LARGE');
    assert.equal(tooLarge.detail.scope, 'round');
    assert.equal(tooLarge.detail.limit, 1200);
    assert.equal(restarted.roundUsage('jr_content').bytes, first.content_bytes);
  });

  it('accounts verified fetch bytes once and refuses a new fetch before network I/O', async (t) => {
    const { store, remote, root } = fixture(t);
    const first = await store.publish(publishInput('p-a'));
    const second = await store.publish(publishInput('p-b', { value: 'second object' }));
    assert.equal(first.ok, true);
    assert.equal(second.ok, true);

    const options = {
      repoDir: path.join(root, 'reader'),
      repoId: REPO_ID,
      remoteUrl: remote,
      gitBin: GIT,
      roundMaxBytes: first.content_bytes,
    };
    const reader = new JointContentStore(options);
    const fetched = await reader.fetch(first.ref, { roundId: 'jr_content', kind: 'proposal', id: 'p-a' });
    assert.equal(fetched.ok, true);
    assert.equal(reader.roundUsage('jr_content').bytes, first.content_bytes);
    const again = await reader.fetch(first.ref, { roundId: 'jr_content', kind: 'proposal', id: 'p-a' });
    assert.equal(again.ok, true);
    assert.equal(reader.roundUsage('jr_content').bytes, first.content_bytes);

    let fetchCalls = 0;
    const original = reader._git.bind(reader);
    reader._git = async (args, gitOptions) => {
      if (args[0] === 'fetch') fetchCalls += 1;
      return original(args, gitOptions);
    };
    const over = await reader.fetch(second.ref, { roundId: 'jr_content', kind: 'proposal', id: 'p-b' });
    assert.equal(over.ok, false);
    assert.equal(over.code, 'JOINT_CONTENT_TOO_LARGE');
    assert.equal(over.detail.scope, 'round');
    assert.equal(fetchCalls, 0);

    const restarted = new JointContentStore(options);
    assert.equal(restarted.roundUsage('jr_content').bytes, first.content_bytes);
  });
});

describe('v3.9.10 actual remote host validation', () => {
  it('rejects HTTP, SSH and scp-like remotes whose actual host is the relay', async (t) => {
    const urls = [
      'http://43.142.74.71:8787/TwinsEarth/joint-content.git',
      'ssh://git@43.142.74.71/TwinsEarth/joint-content.git',
      'git@43.142.74.71:TwinsEarth/joint-content.git',
    ];
    for (const remoteUrl of urls) {
      const { store } = fixture(t, {
        remoteUrl,
        forbiddenHosts: ['http://43.142.74.71:8787'],
      });
      const allowed = store.repoAllowed(REPO_ID);
      assert.equal(allowed.ok, false, remoteUrl);
      assert.equal(allowed.code, 'JOINT_CONTENT_REPO_FORBIDDEN');
      assert.equal(allowed.detail.field, 'remote_url');
      assert.equal(allowed.detail.host, '43.142.74.71');
      const published = await store.publish(publishInput('p-relay'));
      assert.equal(published.code, 'JOINT_CONTENT_REPO_FORBIDDEN');
    }
  });

  it('checks the configured remote already in git instead of trusting the constructor URL', async (t) => {
    const { store, repoDir } = fixture(t, {
      remoteUrl: 'https://git.example.invalid/TwinsEarth/joint-content.git',
      forbiddenHosts: ['43.142.74.71'],
    });
    fs.mkdirSync(repoDir, { recursive: true });
    git(['init', '--quiet'], repoDir);
    git(['remote', 'add', 'origin', 'git@43.142.74.71:TwinsEarth/joint-content.git'], repoDir);

    const ensured = await store.ensureRepo();
    assert.equal(ensured.ok, false);
    assert.equal(ensured.code, 'JOINT_CONTENT_REPO_FORBIDDEN');
    assert.equal(ensured.detail.field, 'remote_url');
  });
});
