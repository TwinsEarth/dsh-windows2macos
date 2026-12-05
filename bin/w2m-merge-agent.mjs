#!/usr/bin/env node
/**
 * W5 成员机侧合并执行器 `bin/w2m-merge-agent.mjs`（规格 `docs/design/collab-w5-merge.md` §3.7）。
 *
 * 定位：成员机进程 —— 认领队列项 → 本地取 patch（submitter 读本机 sink / fixed 从本地仓库 fetch）
 * → 本地 `git apply` + 本地测试 + CAS 推进 → 只向协作面回报元数据。
 *
 * 红线（不可越界）：
 *  - 红线二：patch 字节、diff、stdout/stderr、测试日志一律留在成员机本地；上报体只含
 *    `head_commit` / `result_sha256` / `conflict_sha256` / `base_commit` 与状态元数据。
 *  - 红线一：私钥只从本机文件 / 环境变量读取，绝不打印、绝不写日志、绝不出现在任何上报体。
 *  - 签名基准串一律走 W1 `canonicalRequestString`；本 CLI 不自行拼串、不自行计算 body 摘要。
 *
 * 不依赖、不导入：`src/relay/server.mjs`、旧 `bin/w2m-merge-worker.mjs`。
 */

import {
  createHash,
  createPrivateKey,
  randomBytes,
  sign as edSign,
} from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';

import { canonicalRequestString } from '../src/relay/auth/signature.mjs';
import {
  MACHINE_HEADER,
  TIMESTAMP_HEADER,
  NONCE_HEADER,
  SIGNATURE_HEADER,
} from '../src/relay/auth/envelope.mjs';
import {
  mergePatches,
  advanceTarget,
  abortMerge,
} from '../src/relay/merge-engine.mjs';
import { isMainModule, resolveStateDir } from '../src/util/cli.mjs';

/**
 * 执行侧失败码（规格 §3.7.2 / §4.1 与任务分类对齐）。
 * `FETCH_REF_MISSING` / `FETCH_AUTH_DENIED` / `FETCH_FAILED` / `LOCAL_PATCH_MISSING`
 * 同属取 patch 失败族，对外退出码合并到 `FETCH_FAILED` 一档。
 */
export const AGENT_FAILURE_CODES = Object.freeze({
  PATCH_APPLY_FAILED: 'PATCH_APPLY_FAILED',
  TEST_FAILED: 'TEST_FAILED',
  FETCH_FAILED: 'FETCH_FAILED',
  FETCH_REF_MISSING: 'FETCH_REF_MISSING',
  FETCH_AUTH_DENIED: 'FETCH_AUTH_DENIED',
  LOCAL_PATCH_MISSING: 'LOCAL_PATCH_MISSING',
  BASE_MISMATCH: 'BASE_MISMATCH',
});

/**
 * 退出码对照（规格 §3.7.1 基线：0 merged/empty；1 拒绝；2 用法错误；
 * 3/4/5/6 为本执行器扩展的可辨识失败档，便于运维按码分诊）。
 */
export const EXIT_BY_CODE = Object.freeze({
  MERGED: 0,
  EMPTY: 0,
  DRY_RUN: 0,
  USAGE_ERROR: 2,
  UNAUTHORIZED: 1,
  PRIVATE_KEY_MISSING: 1,
  BAD_PRIVATE_KEY: 1,
  RELAY_UNREACHABLE: 1,
  RELAY_REQUIRED: 1,
  PATCH_APPLY_FAILED: 3,
  TEST_FAILED: 4,
  FETCH_FAILED: 5,
  FETCH_REF_MISSING: 5,
  FETCH_AUTH_DENIED: 5,
  LOCAL_PATCH_MISSING: 5,
  BASE_MISMATCH: 6,
});

/** 上报体禁止出现的数据键（§3.7.2 清单；递归检查）。 */
const FORBIDDEN_DATA_KEYS = Object.freeze([
  'patch',
  'patch_text',
  'diff',
  'content',
  'contents',
  'stdout',
  'stderr',
  'command_argv',
  'blob',
  'artifact',
  'bytes',
  'base64',
  'token',
  'secret',
  'password',
]);

/** 队列项可被本机认领的状态（其余状态不参与认领）。 */
const CLAIMABLE_STATES = Object.freeze(['queued', 'waiting_executor']);

const DEFAULT_INTERVAL_MS = 5_000;
const MIN_INTERVAL_MS = 1_000;
const DEFAULT_CLAIM_TTL_MS = 600_000;
const DEFAULT_CONCURRENCY = 1;
const MAX_CONCURRENCY = 10;
const TEST_TIMEOUT_MS = 300_000;

/* -------------------------------------------------------------------------- */
/* 参数解析                                                                     */
/* -------------------------------------------------------------------------- */

function asString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function asInt(value, fallback, min) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < min) return fallback;
  return n;
}

/**
 * 解析 CLI argv。
 * @param {string[]} argv
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {{ok:true, args: object} | {ok:false, code:string, detail:string}}
 */
export function parseAgentArgs(argv, env = process.env) {
  const raw = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) continue;
    const key = arg.slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith('--')) {
      raw[key] = next;
      i += 1;
    } else {
      raw[key] = true;
    }
  }

  const usage = (detail) => ({ ok: false, code: 'USAGE_ERROR', detail });

  const projectId = asString(raw.project);
  const repoDir = asString(raw.repo);
  const branch = asString(raw.branch) || 'main';
  if (projectId === '') return usage('--project <id> is required');
  if (repoDir === '') return usage('--repo <dir> is required');
  if (branch === '') return usage('--branch <name> must not be empty');

  const policyRaw = asString(raw.policy);
  const policy = policyRaw === '' ? null : policyRaw;
  if (policy !== null && policy !== 'submitter' && policy !== 'fixed') {
    return usage('--policy must be submitter|fixed');
  }

  const concurrency = asInt(
    raw.concurrency ?? raw.slots,
    DEFAULT_CONCURRENCY,
    1,
  );
  const args = {
    projectId,
    branch,
    repoDir,
    relayUrl: asString(raw.relay),
    stateDir: asString(raw.state),
    holder: asString(raw.holder),
    machineId: asString(raw.machine),
    policy,
    fixedExecutor: asString(raw['fixed-executor']),
    patchSource: asString(raw['patch-source']),
    privateKeyFile: asString(raw['private-key-file']),
    remote: asString(raw.remote),
    refspec: asString(raw.refspec),
    logDir: asString(raw['log-dir']),
    outboxFile: asString(raw.outbox),
    testCommand: asString(raw['test-command']),
    once: raw.once === true,
    dryRun: raw['dry-run'] === true,
    json: raw.json === true,
    intervalMs: asInt(raw['interval-ms'], DEFAULT_INTERVAL_MS, MIN_INTERVAL_MS),
    concurrency: Math.min(MAX_CONCURRENCY, Math.max(1, concurrency)),
    claimTtlMs: asInt(raw['claim-ttl-ms'], DEFAULT_CLAIM_TTL_MS, 10_000),
    env,
  };
  return { ok: true, args };
}

/* -------------------------------------------------------------------------- */
/* 身份与私钥（秘密边界：只读取，不回显、不记日志）                                */
/* -------------------------------------------------------------------------- */

function loadIdentity(stateDir) {
  const file = join(stateDir, 'device.json');
  try {
    return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
  } catch {
    return {};
  }
}

function importPrivateKey(pem) {
  try {
    const key = createPrivateKey(pem);
    if (key.asymmetricKeyType !== 'ed25519') {
      return { ok: false, code: 'BAD_PRIVATE_KEY' };
    }
    return { ok: true, privateKey: key };
  } catch {
    return { ok: false, code: 'BAD_PRIVATE_KEY' };
  }
}

/**
 * 私钥来源优先级：`--private-key-file` 文件 → `W2M_AGENT_PRIVATE_KEY` 环境变量（PEM）
 * → 本机身份文件 `private_key_pem` 字段。任一来源都不进入日志或上报体。
 * @param {object} args
 * @param {NodeJS.ProcessEnv} env
 */
export function loadPrivateKey(args, env = process.env) {
  if (args.privateKeyFile !== '') {
    if (!existsSync(args.privateKeyFile)) {
      return { ok: false, code: 'PRIVATE_KEY_MISSING' };
    }
    let pem;
    try {
      pem = readFileSync(args.privateKeyFile, 'utf8');
    } catch {
      return { ok: false, code: 'PRIVATE_KEY_MISSING' };
    }
    return importPrivateKey(pem);
  }
  const envPem = env.W2M_AGENT_PRIVATE_KEY;
  if (typeof envPem === 'string' && envPem.trim() !== '') {
    return importPrivateKey(envPem);
  }
  const identity = loadIdentity(args.stateDir);
  if (typeof identity.private_key_pem === 'string' && identity.private_key_pem !== '') {
    return importPrivateKey(identity.private_key_pem);
  }
  return { ok: false, code: 'UNAUTHORIZED' };
}

/* -------------------------------------------------------------------------- */
/* 签名（W1 基准串复用；不自行拼串、不自行算 body 摘要）                           */
/* -------------------------------------------------------------------------- */

/**
 * 构造一次签名请求头。
 * @param {{privateKey: import('node:crypto').KeyObject, machineId: string,
 *   method: string, path: string, body?: string, now?: () => number,
 *   makeNonce?: () => string}} input
 * @returns {Record<string,string>}
 */
export function signRequestHeaders({
  privateKey,
  machineId,
  method,
  path,
  body = '',
  now = Date.now,
  makeNonce = () => randomBytes(16).toString('hex'),
}) {
  const timestamp = Math.floor(now() / 1000);
  const nonce = makeNonce();
  // 基准串（含零密钥 HMAC body 摘要、六段布局）由 W1 模块拥有，这里不重算。
  const canonical = canonicalRequestString({ method, path, timestamp, nonce, body });
  const hex = edSign(null, Buffer.from(canonical, 'utf8'), privateKey).toString('hex');
  return {
    [MACHINE_HEADER]: machineId,
    [TIMESTAMP_HEADER]: String(timestamp),
    [NONCE_HEADER]: nonce,
    [SIGNATURE_HEADER]: `v1=${hex}`,
  };
}

/* -------------------------------------------------------------------------- */
/* 上报体白名单与守卫                                                            */
/* -------------------------------------------------------------------------- */

function collectKeyNames(value, acc = []) {
  if (Array.isArray(value)) {
    for (const entry of value) collectKeyNames(entry, acc);
  } else if (value !== null && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      acc.push(key);
      collectKeyNames(child, acc);
    }
  }
  return acc;
}

/**
 * 递归检查上报体是否混入禁止的数据键。
 * @param {unknown} body
 * @returns {{ok:boolean, leaked: string[]}}
 */
export function assertNoForbiddenData(body) {
  const keys = collectKeyNames(body);
  const leaked = [...new Set(keys.filter((k) => FORBIDDEN_DATA_KEYS.includes(k)))];
  return { ok: leaked.length === 0, leaked };
}

/** 仅保留 evidence 白名单子键（§4.2）；剥离任何头尾文本与 argv。 */
function sanitizeEvidence(evidence) {
  const worker = evidence?.worker;
  if (worker === undefined || worker === null) return null;
  const tests = worker.tests ?? null;
  return {
    worker: {
      holder: typeof worker.holder === 'string' ? worker.holder : null,
      outcome: typeof worker.outcome === 'string' ? worker.outcome : null,
      duration_ms: Number.isFinite(worker.duration_ms)
        ? Math.max(0, Math.round(worker.duration_ms))
        : 0,
      tests: tests === null
        ? null
        : {
            ok: tests.ok === true,
            skipped: tests.skipped === true,
            exit_code: Number.isInteger(tests.exit_code) ? tests.exit_code : null,
            command: typeof tests.command === 'string' ? tests.command : null,
          },
    },
  };
}

/**
 * 构造结算上报体。字段严格按 §3.7.2 白名单；`queue_id` / `op_id` 为元数据。
 * 任何越界数据键在守卫处拒绝（`DATA_PLANE_FORBIDDEN`）。
 *
 * @param {{item: object, outcome: 'merged'|'conflict'|'base_mismatch', holder: string,
 *   fields?: {headCommit?: string|null, resultSha256?: string|null,
 *   conflictSha256?: string|null}, evidence?: object|null}} input
 * @returns {{ok:true, body: object} | {ok:false, code:string, leaked:string[]}}
 */
export function buildCompleteBody({ item, outcome, holder, fields = {}, evidence = null }) {
  const base = {
    outcome,
    holder,
    queue_id: item.queue_id ?? null,
    op_id: item.op_id ?? null,
  };

  let body;
  if (outcome === 'merged') {
    body = {
      ...base,
      head_commit: fields.headCommit ?? null,
      result_sha256: fields.resultSha256 ?? null,
    };
  } else if (outcome === 'conflict') {
    body = {
      ...base,
      conflict_sha256: fields.conflictSha256 ?? null,
    };
  } else if (outcome === 'base_mismatch') {
    body = {
      ...base,
      base_commit: item.base_commit ?? null,
      head_commit: fields.headCommit ?? null,
    };
  } else {
    return { ok: false, code: 'INVALID_OUTCOME', leaked: [] };
  }

  const sanitizedEvidence = sanitizeEvidence(evidence);
  if (sanitizedEvidence !== null) body.evidence = sanitizedEvidence;

  const guard = assertNoForbiddenData(body);
  if (!guard.ok) return { ok: false, code: 'DATA_PLANE_FORBIDDEN', leaked: guard.leaked };
  return { ok: true, body };
}

/* -------------------------------------------------------------------------- */
/* 本地日志（只落成员机本机目录；完整 stdout/stderr 仅写本地文件，不进上报体）       */
/* -------------------------------------------------------------------------- */

function createLocalLogger({ logDir, queueId, sink }) {
  const safeId = String(queueId ?? 'pending').replace(/[^A-Za-z0-9_-]/g, '_') || 'pending';
  const dir = join(logDir, safeId);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'agent.log');
  const write = (line) => {
    try {
      appendFileSync(file, `${new Date().toISOString()} ${line}\n`, 'utf8');
    } catch {
      /* 本地日志失败不阻断执行 */
    }
  };
  return {
    file,
    stage(step, message) {
      write(`[${step}] ${message}`);
    },
    localOutput(label, text) {
      if (typeof text !== 'string' || text === '') return;
      write(`--- ${label} ---`);
      write(text);
    },
    sink,
  };
}

/* -------------------------------------------------------------------------- */
/* Outbox（本机 JSONL；协作面不可达时本地排队，恢复后按同一 op_id 幂等重放）          */
/* -------------------------------------------------------------------------- */

export function settleOpId(item) {
  const digest = createHash('sha256')
    .update(`${item.queue_id ?? ''}\u0000${item.op_id ?? ''}`, 'utf8')
    .digest('hex')
    .slice(0, 16);
  return `op-agent-${item.queue_id ?? 'queue'}-${digest}`;
}

export function createOutbox(file) {
  const records = [];
  return {
    records,
    record(entry) {
      records.push(entry);
      if (file === '') return;
      try {
        mkdirSync(dirname(file), { recursive: true });
        appendFileSync(file, `${JSON.stringify(entry)}\n`, 'utf8');
      } catch {
        /* 本机 outbox 落盘失败不阻断本轮；内存记录仍可重放 */
      }
    },
  };
}

/* -------------------------------------------------------------------------- */
/* 本地取 patch                                                                 */
/* -------------------------------------------------------------------------- */

function defaultRunGit(args, cwd) {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  if (result.status !== 0) {
    const err = new Error(result.stderr || result.error?.message || 'git failed');
    err.stderr = result.stderr ?? '';
    throw err;
  }
  return (result.stdout ?? '').trim();
}

/** 取未裁剪的原始 stdout：补丁字节必须原样落盘，末尾换行是补丁格式的一部分，不能 trim。 */
function defaultRunGitRaw(args, cwd) {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  if (result.status !== 0) {
    const err = new Error(result.stderr || result.error?.message || 'git failed');
    err.stderr = result.stderr ?? '';
    throw err;
  }
  return result.stdout ?? '';
}

/**
 * submitter 模式：从本机本地 sink 按 `patch_sha256` 读取 patch 字节，不经协作面。
 */
function resolveSubmitterPatch(args, item) {
  const sha = String(item.patch_sha256 ?? '');
  const sourceDir = args.patchSource !== ''
    ? args.patchSource
    : join(args.stateDir, 'patch-sink');
  for (const ext of ['.patch', '.diff']) {
    const file = join(sourceDir, `${sha}${ext}`);
    if (!existsSync(file)) continue;
    let patch;
    try {
      patch = readFileSync(file, 'utf8');
    } catch {
      return { ok: false, code: 'LOCAL_PATCH_MISSING' };
    }
    if (patch.trim() === '') return { ok: false, code: 'LOCAL_PATCH_MISSING' };
    return { ok: true, patch };
  }
  return { ok: false, code: 'LOCAL_PATCH_MISSING' };
}

/**
 * fixed 模式：在本地仓库 `git fetch` 远端 refspec，再取 `base..FETCH_HEAD` 补丁；
 * 不传 patch 字节给协作面，也不从协作面拉取。
 */
function resolveFixedPatch(args, item, runGit, runGitRaw) {
  const remote = args.remote !== '' ? args.remote : 'origin';
  const refspec = args.refspec !== '' ? args.refspec : item.branch;
  try {
    runGit(['fetch', remote, String(refspec ?? '')], args.repoDir);
  } catch (error) {
    const stderr = String(error?.stderr ?? error?.message ?? '');
    if (/authentication|denied|permission|403/i.test(stderr)) {
      return { ok: false, code: 'FETCH_AUTH_DENIED' };
    }
    if (/couldn't find|not found|refspec|no such ref/i.test(stderr)) {
      return { ok: false, code: 'FETCH_REF_MISSING' };
    }
    return { ok: false, code: 'FETCH_FAILED' };
  }
  try {
    // 补丁必须取原始字节（不 trim），末尾换行不可裁掉。
    const patch = runGitRaw(['diff', `${item.base_commit}..FETCH_HEAD`], args.repoDir);
    if (patch.trim() === '') return { ok: false, code: 'FETCH_REF_MISSING' };
    return { ok: true, patch };
  } catch {
    return { ok: false, code: 'FETCH_REF_MISSING' };
  }
}

/**
 * 本地取 patch 入口。
 * @param {object} args
 * @param {object} item
 * @param {{runGit?: Function}} [deps]
 */
export function resolveLocalPatch(args, item, deps = {}) {
  const runGit = typeof deps.runGit === 'function' ? deps.runGit : defaultRunGit;
  const runGitRaw = typeof deps.runGitRaw === 'function' ? deps.runGitRaw : defaultRunGitRaw;
  const kind = args.policy ?? item.executor_kind ?? 'submitter';
  if (kind === 'fixed') return resolveFixedPatch(args, item, runGit, runGitRaw);
  return resolveSubmitterPatch(args, item);
}

/* -------------------------------------------------------------------------- */
/* 本地测试执行（输出只进本地日志，不进上报体）                                    */
/* -------------------------------------------------------------------------- */

function runLocalTests({ testCommand, worktree, now }) {
  if (testCommand === '') {
    return { ok: true, skipped: true, exit_code: null, command: null, duration_ms: 0, stdout: '', stderr: '' };
  }
  const started = now();
  const shell = process.platform === 'win32'
    ? (process.env.ComSpec || 'cmd.exe')
    : '/bin/sh';
  const argv = process.platform === 'win32'
    ? ['/d', '/s', '/c', testCommand]
    : ['-c', testCommand];
  const result = spawnSync(shell, argv, {
    cwd: worktree,
    encoding: 'utf8',
    timeout: TEST_TIMEOUT_MS,
    windowsHide: true,
    env: { ...process.env },
  });
  return {
    ok: result.status === 0,
    skipped: false,
    exit_code: result.status,
    command: testCommand,
    duration_ms: Math.max(0, Math.round(now() - started)),
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? result.error?.message ?? '',
  };
}

/* -------------------------------------------------------------------------- */
/* 协作面 HTTP 客户端（transport 可注入；测试用内存假客户端，不触网络）              */
/* -------------------------------------------------------------------------- */

function createHttpTransport({ relayUrl, signer }) {
  return async function transport({ method, path, body }) {
    const bodyStr = body === undefined ? '' : JSON.stringify(body);
    const headers = signer !== null ? signer({ method, path, body: bodyStr }) : {};
    headers['content-type'] = 'application/json';
    const response = await fetch(`${relayUrl}${path}`, {
      method,
      headers,
      ...(bodyStr === '' ? {} : { body: bodyStr }),
    });
    let json = null;
    try {
      json = await response.json();
    } catch {
      json = null;
    }
    return { status: response.status, json };
  };
}

const queuePath = (projectId) => `/v1/projects/${encodeURIComponent(projectId)}/merge-queue`;
const claimPath = (projectId, queueId) =>
  `${queuePath(projectId)}/${encodeURIComponent(queueId)}/claim`;
const completePath = (projectId, queueId) =>
  `${queuePath(projectId)}/${encodeURIComponent(queueId)}/complete`;

/* -------------------------------------------------------------------------- */
/* 单轮执行                                                                     */
/* -------------------------------------------------------------------------- */

function classifyApplyFailure(engineResult) {
  switch (engineResult.code) {
    case 'MERGE_CONFLICT':
    case 'MERGE_APPLY_FAILED':
    case 'MERGE_PATCH_INVALID':
      return AGENT_FAILURE_CODES.PATCH_APPLY_FAILED;
    case 'MERGE_BASE_MISMATCH':
      return AGENT_FAILURE_CODES.BASE_MISMATCH;
    default:
      return AGENT_FAILURE_CODES.PATCH_APPLY_FAILED;
  }
}

function conflictEvidenceHash(item, detail) {
  return createHash('sha256')
    .update(`${item.queue_id ?? ''}\u0000${item.patch_sha256 ?? ''}\u0000${JSON.stringify(detail ?? null)}`, 'utf8')
    .digest('hex');
}

/**
 * 执行一轮：list → 选取可认领项 → claim → 本地取 patch / 应用 / 测试 / 推进 → complete。
 *
 * @param {{args: object, transport: Function, logger?: object, outbox?: object,
 *   runGit?: Function, now?: () => number, resolvePatch?: Function}} deps
 * @returns {Promise<{ok:boolean, status:string, code?:string, item?:object,
 *   headCommit?:string, resultSha256?:string, detail?:unknown}>}
 */
export async function runAgentRound(deps) {
  const { args, transport, now = Date.now } = deps;
  const logger = deps.logger ?? createLocalLogger({
    logDir: args.logDir !== '' ? args.logDir : join(args.stateDir, 'logs', 'merge-agent'),
    queueId: 'round',
  });
  const outbox = deps.outbox ?? createOutbox(args.outboxFile !== '' ? args.outboxFile : '');
  const runGit = typeof deps.runGit === 'function' ? deps.runGit : defaultRunGit;
  const runGitRaw = typeof deps.runGitRaw === 'function' ? deps.runGitRaw : defaultRunGitRaw;
  const resolvePatch = typeof deps.resolvePatch === 'function'
    ? deps.resolvePatch
    : (item) => resolveLocalPatch(args, item, { runGit, runGitRaw });

  const listResp = await transport({ method: 'GET', path: queuePath(args.projectId) });
  if (listResp.status === undefined || listResp.status >= 500) {
    return { ok: false, status: 'unreachable', code: 'RELAY_UNREACHABLE', detail: listResp.json };
  }
  const items = Array.isArray(listResp.json?.items) ? listResp.json.items : [];
  const mine = items.filter((item) => {
    if (!CLAIMABLE_STATES.includes(item?.state)) return false;
    const expected = item.executor_machine_id ?? args.holder;
    return expected === args.holder;
  });
  if (mine.length === 0) {
    return { ok: true, status: 'empty' };
  }

  const item = mine[0];
  logger.stage('claim', `queue_id=${item.queue_id} state=${item.state}`);

  // dry-run：不发任何写请求、不做任何 git 写操作，只回传执行计划。
  if (args.dryRun) {
    return {
      ok: true,
      status: 'dry_run',
      plan: {
        queue_id: item.queue_id,
        op_id: item.op_id ?? null,
        project_id: args.projectId,
        branch: args.branch,
        executor_kind: item.executor_kind ?? args.policy ?? 'submitter',
        holder: args.holder,
        test_command: args.testCommand === '' ? null : args.testCommand,
      },
    };
  }

  const claimResp = await transport({
    method: 'POST',
    path: claimPath(args.projectId, item.queue_id),
    body: { holder: args.holder, ttl_ms: args.claimTtlMs },
  });
  if (claimResp.status === undefined || claimResp.status >= 500) {
    return { ok: false, status: 'unreachable', code: 'RELAY_UNREACHABLE', detail: claimResp.json };
  }
  if (claimResp.json?.ok !== true) {
    return {
      ok: false,
      status: 'claim_refused',
      code: claimResp.json?.error?.code ?? claimResp.json?.code ?? 'CLAIM_REFUSED',
      detail: claimResp.json,
    };
  }

  const settled = await executeItem({ args, item, logger, outbox, runGit, resolvePatch, transport, now });
  return settled;
}

async function executeItem({ args, item, logger, outbox, runGit, resolvePatch, transport, now }) {
  // 1) 本地取 patch（submitter 本机 sink / fixed 本地仓库 fetch）。
  const patchResult = resolvePatch(item);
  if (patchResult.ok !== true) {
    logger.stage('resolve_patch', `code=${patchResult.code}`);
    outbox.record({
      op_id: settleOpId(item),
      method: 'POST',
      path: claimPath(args.projectId, item.queue_id),
      body: { holder: args.holder, outcome: 'patch_unavailable' },
      signed_headers: null,
      enqueued_at: new Date().toISOString(),
    });
    return { ok: false, status: 'patch_unavailable', code: patchResult.code, item };
  }
  const patch = patchResult.patch;

  // 2) 基线预检：目标分支头必须等于记录的 base_commit，否则 BASE_MISMATCH。
  let currentHead;
  try {
    currentHead = runGit(['rev-parse', `refs/heads/${args.branch}`], args.repoDir);
  } catch {
    currentHead = null;
  }
  if (currentHead !== null && currentHead !== item.base_commit) {
    logger.stage('base_check', `current=${currentHead} base=${item.base_commit}`);
    const bodyResult = buildCompleteBody({
      item,
      outcome: 'base_mismatch',
      holder: args.holder,
      fields: { headCommit: currentHead },
    });
    await reportComplete({ args, item, bodyResult, transport, outbox });
    return { ok: false, status: 'base_mismatch', code: AGENT_FAILURE_CODES.BASE_MISMATCH, item, headCommit: currentHead };
  }

  // 3) 本地应用补丁到集成 worktree。
  const merged = mergePatches({
    repoDir: args.repoDir,
    baseCommit: item.base_commit,
    patches: [{ step_id: String(item.queue_id ?? 'queue'), patch, machine_id: args.holder }],
    runGit,
  });
  if (merged.ok !== true) {
    const code = classifyApplyFailure(merged);
    logger.stage('apply', `code=${merged.code}`);
    const conflictSha = conflictEvidenceHash(item, merged.detail);
    const bodyResult = buildCompleteBody({
      item,
      outcome: 'conflict',
      holder: args.holder,
      fields: { conflictSha256: conflictSha },
    });
    await reportComplete({ args, item, bodyResult, transport, outbox });
    return { ok: false, status: 'apply_failed', code, item, detail: merged.detail };
  }

  // 4) 本地测试；完整 stdout/stderr 只写本地日志。
  const tests = runLocalTests({ testCommand: args.testCommand, worktree: merged.worktree, now });
  logger.localOutput('test stdout', tests.stdout);
  logger.localOutput('test stderr', tests.stderr);

  if (!tests.ok) {
    const conflictSha = conflictEvidenceHash(item, { exit_code: tests.exit_code });
    const bodyResult = buildCompleteBody({
      item,
      outcome: 'conflict',
      holder: args.holder,
      fields: { conflictSha256: conflictSha },
      evidence: {
        worker: { holder: args.holder, outcome: 'conflict', duration_ms: tests.duration_ms, tests },
      },
    });
    await reportComplete({ args, item, bodyResult, transport, outbox });
    abortMerge({ repoDir: args.repoDir, worktree: merged.worktree, runGit });
    return { ok: false, status: 'test_failed', code: AGENT_FAILURE_CODES.TEST_FAILED, item, detail: { exit_code: tests.exit_code } };
  }

  // 5) CAS 推进目标分支。
  let treeOid;
  try {
    treeOid = runGit(['rev-parse', 'HEAD^{tree}'], merged.worktree);
  } catch {
    treeOid = null;
  }
  const promotion = advanceTarget({
    repoDir: args.repoDir,
    targetRef: `refs/heads/${args.branch}`,
    expectedOld: item.base_commit,
    newCommit: merged.integration_head,
    rollbackRef: `refs/w2m/rollback/${String(item.queue_id).replace(/[^A-Za-z0-9_-]/g, '_')}`,
    runGit,
  });
  if (promotion.ok !== true) {
    if (promotion.code === 'MERGE_BASE_MISMATCH') {
      const bodyResult = buildCompleteBody({
        item,
        outcome: 'base_mismatch',
        holder: args.holder,
        fields: { headCommit: promotion.detail?.current ?? currentHead },
      });
      await reportComplete({ args, item, bodyResult, transport, outbox });
      abortMerge({ repoDir: args.repoDir, worktree: merged.worktree, runGit });
      return { ok: false, status: 'base_mismatch', code: AGENT_FAILURE_CODES.BASE_MISMATCH, item };
    }
    abortMerge({ repoDir: args.repoDir, worktree: merged.worktree, runGit });
    return { ok: false, status: 'promote_failed', code: AGENT_FAILURE_CODES.PATCH_APPLY_FAILED, item, detail: promotion };
  }

  const resultSha256 = createHash('sha256')
    .update(`${merged.integration_head}\u0000${treeOid ?? ''}`, 'utf8')
    .digest('hex');

  const bodyResult = buildCompleteBody({
    item,
    outcome: 'merged',
    holder: args.holder,
    fields: { headCommit: merged.integration_head, resultSha256 },
    evidence: {
      worker: { holder: args.holder, outcome: 'merged', duration_ms: tests.duration_ms, tests },
    },
  });
  await reportComplete({ args, item, bodyResult, transport, outbox });
  abortMerge({ repoDir: args.repoDir, worktree: merged.worktree, runGit });

  return {
    ok: true,
    status: 'merged',
    item,
    headCommit: merged.integration_head,
    resultSha256,
  };
}

/** 上报结算；传输失败写入本机 outbox，按同一 op_id 待重放。 */
async function reportComplete({ args, item, bodyResult, transport, outbox }) {
  if (!bodyResult.ok) {
    return { ok: false, code: bodyResult.code, leaked: bodyResult.leaked };
  }
  const body = bodyResult.body;
  const resp = await transport({
    method: 'POST',
    path: completePath(args.projectId, item.queue_id),
    body,
  });
  if (resp.status === undefined || resp.status >= 500) {
    outbox.record({
      op_id: settleOpId(item),
      method: 'POST',
      path: completePath(args.projectId, item.queue_id),
      body,
      signed_headers: null,
      enqueued_at: new Date().toISOString(),
    });
    return { ok: false, code: 'RELAY_UNREACHABLE' };
  }
  if (resp.json?.ok !== true) {
    outbox.record({
      op_id: settleOpId(item),
      method: 'POST',
      path: completePath(args.projectId, item.queue_id),
      body,
      signed_headers: null,
      enqueued_at: new Date().toISOString(),
    });
    return { ok: false, code: resp.json?.error?.code ?? resp.json?.code ?? 'COMPLETE_REFUSED' };
  }
  return { ok: true };
}

/* -------------------------------------------------------------------------- */
/* 主循环                                                                        */
/* -------------------------------------------------------------------------- */

function exitFor(code) {
  return EXIT_BY_CODE[code] ?? 1;
}

/**
 * 进程入口。
 * @param {string[]} [argv]
 * @param {NodeJS.ProcessEnv} [env]
 * @param {{transport?: Function, now?: () => number}} [deps]
 * @returns {Promise<number>} exit code
 */
export async function main(argv = process.argv.slice(2), env = process.env, deps = {}) {
  const parsed = parseAgentArgs(argv, env);
  if (!parsed.ok) {
    process.stdout.write(`${JSON.stringify({ ok: false, code: parsed.code, detail: parsed.detail })}\n`);
    return exitFor(parsed.code);
  }
  const args = parsed.args;
  args.stateDir = resolveStateDir(args.stateDir === '' ? null : args.stateDir, '');

  const identity = loadIdentity(args.stateDir);
  args.machineId = args.machineId || identity.machine_id || '';
  args.holder = args.holder || args.machineId;
  const relayUrl = args.relayUrl || identity.rabbit_url || '';
  args.relayUrl = relayUrl;

  if (relayUrl === '') {
    process.stdout.write(`${JSON.stringify({ ok: false, code: 'RELAY_REQUIRED', detail: 'pass --relay <url> or pair this machine' })}\n`);
    return exitFor('RELAY_REQUIRED');
  }
  if (args.holder === '') {
    process.stdout.write(`${JSON.stringify({ ok: false, code: 'HOLDER_REQUIRED', detail: 'pass --holder <id> or pair this machine' })}\n`);
    return exitFor('UNAUTHORIZED');
  }

  const key = loadPrivateKey(args, env);
  let signer = null;
  if (!key.ok) {
    if (!args.dryRun) {
      process.stdout.write(`${JSON.stringify({ ok: false, code: key.code, detail: 'agent requires an Ed25519 private key; write operations are refused' })}\n`);
      return exitFor(key.code);
    }
  } else {
    signer = ({ method, path, body }) => signRequestHeaders({
      privateKey: key.privateKey,
      machineId: args.holder,
      method,
      path,
      body,
      now: deps.now ?? Date.now,
    });
  }

  const transport = deps.transport ?? createHttpTransport({ relayUrl, signer });
  const outbox = createOutbox(args.outboxFile !== '' ? args.outboxFile : '');
  const now = deps.now ?? Date.now;

  const runOnce = async () => {
    const logger = createLocalLogger({
      logDir: args.logDir !== '' ? args.logDir : join(args.stateDir, 'logs', 'merge-agent'),
      queueId: 'round',
    });
    return runAgentRound({ args, transport, logger, outbox, now });
  };

  if (args.once || args.dryRun) {
    const result = await runOnce();
    process.stdout.write(`${JSON.stringify({ ok: result.ok, status: result.status, code: result.code ?? null })}\n`);
    return exitFor(result.code ?? (result.ok ? 'MERGED' : 'RELAY_UNREACHABLE'));
  }

  let stopping = false;
  const onSignal = () => { stopping = true; };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  try {
    while (!stopping) {
      const result = await runOnce();
      if (args.json) {
        process.stdout.write(`${JSON.stringify({ ok: result.ok, status: result.status, code: result.code ?? null })}\n`);
      }
      if (stopping) break;
      await new Promise((resolve) => { setTimeout(resolve, args.intervalMs); });
    }
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
  }
  return 0;
}

// 直接运行时启动 main；被测试导入时不自动执行。
// 入口判定必须走共享 `isMainModule`：它比较 realpath，能同时处理 `~`/`#` 编码差异、软链接与
// Windows 8.3 短名。手工拼 `file://${process.argv[1]}` 会在这三种情况下静默判否——进程退出码 0
// 却什么都没做（仓库 `test/entry-guard.test.mjs` 正是为此设的闸）。
const invokedDirectly = isMainModule(import.meta.url);

if (invokedDirectly) {
  main().catch((error) => {
    process.stdout.write(`${JSON.stringify({ ok: false, code: 'AGENT_INTERNAL_ERROR', detail: error?.message ?? String(error) })}\n`);
    process.exit(1);
  });
}
