#!/usr/bin/env node
/**
 * Standalone automatic merge worker (P0).
 *
 * Operator-run process. It reads the project merge queue from a relay, claims one item at a time,
 * applies the patch in a temporary worktree, runs the project's tests, advances the branch with a
 * CAS, and writes the evidence back to the relay. It never enqueues and never approves a review.
 *
 * Usage:
 *   node bin/w2m-merge-worker.mjs --project <id> --repo <dir> --branch main --patch-dir <dir>
 *        [--relay <url>] [--state <dir>] [--holder <id>] [--test-command "<cmd>"]
 *        [--once] [--interval-ms 5000] [--max-items 10]
 *
 * Exit codes: 0 merged or empty, 1 refusal, 2 usage error.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { deviceFilePath } from '../src/agent/identity.mjs';
import { resolveStateDir } from '../src/util/cli.mjs';
import { request } from '../src/plugin/tools/shared.mjs';
import { createLocalGitExecutor, createMergeWorker } from '../src/relay/merge-worker.mjs';

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) { out[key] = next; i += 1; }
      else out[key] = true;
    } else out._.push(arg);
  }
  return out;
}

const print = (value) => process.stdout.write(JSON.stringify(value, null, 2) + '\n');
const fail = (code, detail) => { print({ ok: false, code, detail: detail ?? null }); process.exit(1); };

const args = parseArgs(process.argv.slice(2));
if (args.help === true) {
  print({
    ok: true,
    usage: 'node bin/w2m-merge-worker.mjs --project <id> --repo <dir> --branch <name> --patch-dir <dir> [--relay url] [--once]',
  });
  process.exit(0);
}

const projectId = typeof args.project === 'string' ? args.project.trim() : '';
const repoDir = typeof args.repo === 'string' ? args.repo.trim() : '';
const branch = typeof args.branch === 'string' ? args.branch.trim() : 'main';
const patchDir = typeof args['patch-dir'] === 'string' ? args['patch-dir'].trim() : '';
if (projectId === '') fail('PROJECT_REQUIRED', 'pass --project <id>');
if (repoDir === '') fail('REPO_REQUIRED', 'pass --repo <dir>');
if (branch === '') fail('BRANCH_REQUIRED', 'pass --branch <name>');
if (patchDir === '') fail('PATCH_DIR_REQUIRED', 'pass --patch-dir <dir>');

const stateDir = resolveStateDir(typeof args.state === 'string' ? args.state : null, '');
let identity = null;
try {
  const file = deviceFilePath({ stateDir });
  identity = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null;
} catch {
  identity = null;
}
const relayUrl = typeof args.relay === 'string'
  ? args.relay.trim()
  : (typeof identity?.rabbit_url === 'string' && identity.rabbit_url !== '' ? identity.rabbit_url : '');
const token = typeof args['device-token-file'] === 'string'
  ? readFileSync(args['device-token-file'], 'utf8').trim()
  : (typeof identity?.device_token === 'string' ? identity.device_token : '');
const holder = typeof args.holder === 'string' && args.holder !== ''
  ? args.holder
  : (typeof identity?.machine_id === 'string' ? identity.machine_id : '');
if (relayUrl === '') fail('RELAY_REQUIRED', 'pass --relay <url>, or pair this machine so device.json has rabbit_url');
if (token === '') fail('DEVICE_TOKEN_REQUIRED', 'pair this machine, or pass --device-token-file');
if (holder === '') fail('HOLDER_REQUIRED', 'pass --holder <id>');

const base = String(relayUrl).replace(/\/+$/, '');
const once = args.once === true;
const maxItems = Number.isInteger(Number(args['max-items'])) && Number(args['max-items']) > 0 ? Number(args['max-items']) : 1;
const intervalMs = Number.isInteger(Number(args['interval-ms'])) && Number(args['interval-ms']) >= 1000 ? Number(args['interval-ms']) : 5000;
const testCommand = typeof args['test-command'] === 'string' ? args['test-command'] : '';

const relay = async (method, pathname, body) => {
  const response = await request({
    rabbitUrl: base,
    token,
    method,
    pathname,
    ...(body === undefined ? {} : { body }),
  });
  if (response?.ok !== true) {
    return {
      ok: false,
      status: response?.status ?? null,
      code: response?.error?.code ?? 'RELAY_HTTP_ERROR',
      detail: response?.error ?? null,
      data: response?.json ?? null,
    };
  }
  return { ok: true, status: response.status ?? 200, data: response.json ?? null };
};

function patchFor(item) {
  const sha = String(item?.patch_sha256 ?? '');
  if (!/^[0-9a-f]{64}$/.test(sha)) return null;
  for (const extension of ['.patch', '.diff']) {
    const file = join(patchDir, sha + extension);
    if (!existsSync(file)) continue;
    const patch = readFileSync(file, 'utf8');
    if (patch.trim() === '') return null;
    return patch;
  }
  return null;
}

const listQueue = async () => {
  const read = await relay('GET', `/v1/projects/${encodeURIComponent(projectId)}/merge-queue`);
  if (read.ok !== true) return read;
  return { ok: true, items: Array.isArray(read.data?.items) ? read.data.items : [] };
};

const worker = createMergeWorker({
  holder,
  maxItems,
  next: async () => {
    const listed = await listQueue();
    if (listed.ok !== true) return null;
    const at = Date.now();
    return listed.items.find((item) => item?.state === 'queued'
      && (item.claimed_until_ms === undefined || item.claimed_until_ms <= at)
      && patchFor(item) !== null) ?? null;
  },
  gate: async (item) => {
    const read = await relay('GET', `/v1/projects/${encodeURIComponent(projectId)}/reviews/gate?sha256=${encodeURIComponent(item.patch_sha256)}`);
    if (read.ok === true) return { ok: true, required: read.data?.required === true, review_id: read.data?.review_id ?? null };
    if (read.status === 409) return { ok: false, code: read.data?.code ?? 'REVIEW_REQUIRED', review_id: read.data?.review_id ?? null };
    return { ok: false, code: read.code ?? 'REVIEW_GATE_UNREACHABLE' };
  },
  claim: async (item) => {
    const claimed = await relay('POST', `/v1/projects/${encodeURIComponent(projectId)}/merge-queue/${encodeURIComponent(item.queue_id)}/claim`, { holder });
    if (claimed.ok !== true) return claimed;
    return { ok: true, item: { ...(claimed.data?.item ?? item), patch: patchFor(item) } };
  },
  apply: async (item) => {
    const executor = createLocalGitExecutor({ repoDir, targetRef: `refs/heads/${branch}`, testCommand });
    if (executor.ok !== true) return executor;
    return executor.apply({ ...item, patch: item.patch ?? patchFor(item) });
  },
  runTests: testCommand === '' ? null : async (item, applied) => {
    const executor = createLocalGitExecutor({ repoDir, targetRef: `refs/heads/${branch}`, testCommand });
    return executor.runTests(item, applied);
  },
  promote: async (item, applied) => {
    const executor = createLocalGitExecutor({ repoDir, targetRef: `refs/heads/${branch}`, testCommand });
    return executor.promote(item, applied);
  },
  cleanup: async (item, applied) => {
    const executor = createLocalGitExecutor({ repoDir, targetRef: `refs/heads/${branch}`, testCommand });
    return executor.cleanup(item, applied);
  },
  complete: async (item, outcome, fields) => {
    const settled = await relay('POST', `/v1/projects/${encodeURIComponent(projectId)}/merge-queue/${encodeURIComponent(item.queue_id)}/complete`, {
      outcome,
      head_commit: fields.head_commit ?? null,
      conflict_sha256: fields.conflict_sha256 ?? null,
      evidence: fields.evidence ?? null,
      holder,
    });
    return settled;
  },
});

if (worker.ok !== true) fail(worker.code, worker);

if (once) {
  const result = await worker.runOne();
  print({ ok: result.ok === true, result });
  process.exit(result.ok === true ? 0 : 1);
}

let stopping = false;
process.on('SIGINT', () => { stopping = true; });
process.on('SIGTERM', () => { stopping = true; });
while (!stopping) {
  const batch = await worker.run();
  print({ ok: batch.ok, at: new Date().toISOString(), results: batch.results });
  if (stopping) break;
  await new Promise((resolve) => { setTimeout(resolve, intervalMs); });
}
process.exit(0);
