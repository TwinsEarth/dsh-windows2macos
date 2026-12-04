/**
 * W5 成员机合并执行器 `bin/w2m-merge-agent.mjs` 测试（规格 `docs/design/collab-w5-merge.md` §3.7 / §4.1 / §4.9）。
 *
 * 边界约束：
 *  - 不访问网络：transport 全部内存注入，远端用本地 bare git 仓库模拟。
 *  - 临时仓库一律落在 `E:\DB\W2M\tmp\2026-12-04\`，测完清理。
 *  - 上报体白名单断言：序列化 JSON 不含 `diff --git`、patch 正文、stdout/stderr 文本。
 *  - 私钥不进任何日志或上报体。
 */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  createHash,
  generateKeyPairSync,
  verify as edVerify,
} from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import {
  AGENT_FAILURE_CODES,
  EXIT_BY_CODE,
  assertNoForbiddenData,
  buildCompleteBody,
  createOutbox,
  loadPrivateKey,
  parseAgentArgs,
  runAgentRound,
  settleOpId,
  signRequestHeaders,
} from '../bin/w2m-merge-agent.mjs';
import { canonicalRequestString } from '../src/relay/auth/signature.mjs';

/* -------------------------------------------------------------------------- */
/* 环境与 git 助手                                                              */
/* -------------------------------------------------------------------------- */

/**
 * 临时仓库根目录。Windows 固定落在仓库 tmp 下（本机红线）；非 Windows 用系统临时目录，
 * 否则 `E:\...` 会被当成一个含反斜杠的字面文件名，git 在干净 checkout 里应用补丁会
 * 报 MERGE_CONFLICT（Linux CI 实测）。
 */
const TEST_ROOT = process.platform === 'win32'
  ? 'E:\\DB\\W2M\\tmp\\2026-12-04'
  : join(tmpdir(), 'w2m-merge-agent-tests');

function findGit() {
  const candidates = [
    'git',
    'D:\\Program Files\\Git\\cmd\\git.exe',
    'C:\\Program Files\\Git\\cmd\\git.exe',
    '/usr/bin/git',
    '/usr/local/bin/git',
  ];
  for (const candidate of candidates) {
    try {
      execFileSync(candidate, ['--version'], { stdio: ['ignore', 'pipe', 'pipe'], timeout: 20_000 });
      return candidate;
    } catch {
      /* try next */
    }
  }
  return null;
}

const GIT = findGit();
const cleanupDirs = [];

before(() => {
  mkdirSync(TEST_ROOT, { recursive: true });
  // 让执行引擎的临时 worktree 也落在本套件临时目录内。
  process.env.TMP = TEST_ROOT;
  process.env.TEMP = TEST_ROOT;
});

after(() => {
  for (const dir of cleanupDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function tmpDir(prefix) {
  const dir = mkdtempSync(join(TEST_ROOT, prefix));
  cleanupDirs.push(dir);
  return dir;
}

function git(cwd, args) {
  return execFileSync(GIT, ['-C', cwd, ...args], {
    encoding: 'utf8',
    timeout: 60_000,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Merge Agent Test',
      GIT_AUTHOR_EMAIL: 'agent-test@local',
      GIT_COMMITTER_NAME: 'Merge Agent Test',
      GIT_COMMITTER_EMAIL: 'agent-test@local',
      GIT_CONFIG_GLOBAL: join(TEST_ROOT, 'w2m-agent-nonexistent-gitconfig'),
      GIT_CONFIG_SYSTEM: join(TEST_ROOT, 'w2m-agent-nonexistent-gitconfig'),
    },
  }).trim();
}

const sha256Hex = (text) => createHash('sha256').update(text, 'utf8').digest('hex');

/** 建一个本地工作仓库：base 提交含 a.txt / b.txt。 */
function initRepo() {
  const dir = tmpDir('agent-repo-');
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'user.email', 'agent-test@local']);
  git(dir, ['config', 'user.name', 'Merge Agent Test']);
  git(dir, ['config', 'commit.gpgsign', 'false']);
  writeFileSync(join(dir, 'a.txt'), 'line one\nline two\n', 'utf8');
  writeFileSync(join(dir, 'b.txt'), 'bee one\n', 'utf8');
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-m', 'base']);
  return { dir, base: git(dir, ['rev-parse', 'HEAD']) };
}

/** 生成“把 file 改成 content”的 diff 补丁，工作树随后还原。
 * 注意：必须取未 trim 的原始 diff——末尾换行是补丁格式的一部分，裁掉会被 git 判为 corrupt patch。 */
function makePatch(dir, file, content) {
  writeFileSync(join(dir, file), content, 'utf8');
  const patch = execFileSync(GIT, ['diff'], { cwd: dir, encoding: 'utf8' }).toString();
  git(dir, ['checkout', '--', '.']);
  return patch;
}

/* -------------------------------------------------------------------------- */
/* 测试装配                                                                      */
/* -------------------------------------------------------------------------- */

function buildArgs(overrides = {}) {
  const argv = [
    '--project', 'proj-1',
    '--repo', overrides.repoDir,
    '--branch', 'main',
    '--holder', overrides.holder ?? 'm1',
    '--state', overrides.stateDir,
  ];
  if (overrides.patchSource) argv.push('--patch-source', overrides.patchSource);
  if (overrides.testCommand) argv.push('--test-command', overrides.testCommand);
  if (overrides.policy) argv.push('--policy', overrides.policy);
  if (overrides.remote) argv.push('--remote', overrides.remote);
  if (overrides.dryRun) argv.push('--dry-run');
  const parsed = parseAgentArgs(argv, {});
  assert.equal(parsed.ok, true, JSON.stringify(parsed));
  return parsed.args;
}

function makeItem({
  base,
  patch,
  holder = 'm1',
  state = 'queued',
  executorKind = 'submitter',
  queueId = 'mq-test-0001',
  opId = 'op-test-0001',
  branch = 'main',
}) {
  return {
    queue_id: queueId,
    project_id: 'proj-1',
    branch,
    patch_sha256: sha256Hex(patch),
    base_commit: base,
    changed_files: ['a.txt'],
    op_id: opId,
    state,
    executor_kind: executorKind,
    executor_machine_id: holder,
    submitter_machine_id: holder,
  };
}

/** 内存假 transport：不触网络；记录全部请求与结算上报体。 */
function fakeTransport({ items, completeLog, requests, failComplete = false }) {
  return async function transport({ method, path, body, headers }) {
    requests.push({ method, path, body, headers });
    if (method === 'GET' && path.endsWith('/merge-queue')) {
      return { status: 200, json: { ok: true, items } };
    }
    if (path.endsWith('/claim')) {
      return { status: 200, json: { ok: true, item: items[0] } };
    }
    if (path.endsWith('/complete')) {
      if (failComplete) return { status: 500, json: { ok: false } };
      completeLog.push(body);
      return { status: 200, json: { ok: true } };
    }
    return { status: 404, json: { ok: false } };
  };
}

/** 注入式 git runner：把所有 git 调用限定在临时目录内。raw 取未裁剪原始输出（补丁字节）。 */
function makeRunGit() {
  const calls = [];
  const runEnv = { ...process.env, GIT_CONFIG_GLOBAL: join(TEST_ROOT, 'w2m-agent-nonexistent-gitconfig') };
  const runner = (args, cwd) => {
    calls.push({ args, cwd });
    return execFileSync(GIT, args, {
      cwd,
      encoding: 'utf8',
      timeout: 60_000,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: runEnv,
    }).trim();
  };
  runner.raw = (args, cwd) => execFileSync(GIT, args, {
    cwd,
    encoding: 'utf8',
    timeout: 60_000,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: runEnv,
  }).toString();
  return { runner, calls };
}

async function runRound({ args, item, runGit, failComplete = false, outbox }) {
  const items = [item];
  const completeLog = [];
  const requests = [];
  const transport = fakeTransport({ items, completeLog, requests, failComplete });
  const result = await runAgentRound({
    args,
    transport,
    runGit,
    runGitRaw: runGit?.raw,
    outbox,
    now: Date.now,
  });
  return { result, completeLog, requests };
}

/** 递归收集对象键名，供负向断言。 */
function collectKeys(value, acc = []) {
  if (Array.isArray(value)) {
    for (const entry of value) collectKeys(entry, acc);
  } else if (value !== null && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      acc.push(key);
      collectKeys(child, acc);
    }
  }
  return acc;
}

function assertReportBodyClean(body, patchText) {
  const serialized = JSON.stringify(body);
  // 负向断言：上报体序列化后不含 diff 标记 / patch 正文 / 输出文本键。
  assert.ok(!serialized.includes('diff --git'), `body must not carry diff marker: ${serialized}`);
  assert.ok(!serialized.includes('stdout'), 'body must not carry stdout');
  assert.ok(!serialized.includes('stderr'), 'body must not carry stderr');
  if (patchText !== undefined) {
    for (const line of patchText.split('\n')) {
      if (line.startsWith('+') && !line.startsWith('+++')) {
        assert.ok(!serialized.includes(line.slice(1)), `body must not carry patch line: ${line}`);
      }
    }
  }
  const guard = assertNoForbiddenData(body);
  assert.equal(guard.ok, true, `forbidden keys leaked: ${JSON.stringify(guard.leaked)}`);
  const keys = collectKeys(body);
  for (const forbidden of ['patch', 'patch_text', 'diff', 'content', 'contents', 'command_argv', 'blob', 'artifact', 'bytes', 'base64', 'token', 'secret', 'password']) {
    assert.ok(!keys.includes(forbidden), `forbidden key present: ${forbidden}`);
  }
}

/* -------------------------------------------------------------------------- */
/* 用例                                                                        */
/* -------------------------------------------------------------------------- */

describe('w2m-merge-agent: 正向合并', { skip: GIT === null ? 'git is not installed on this machine' : false }, () => {
  it('apply 成功 + 测试通过 → 回报 head_commit 与 result_sha256，分支 CAS 推进', async () => {
    const { dir, base } = initRepo();
    const patch = makePatch(dir, 'a.txt', 'line ONE\nline two\n');
    const stateDir = tmpDir('agent-state-');
    const patchSource = tmpDir('agent-sink-');
    writeFileSync(join(patchSource, `${sha256Hex(patch)}.patch`), patch, 'utf8');

    const args = buildArgs({
      repoDir: dir,
      stateDir,
      patchSource,
      testCommand: 'exit 0',
    });
    const item = makeItem({ base, patch });
    const { runner, calls } = makeRunGit();

    const { result, completeLog } = await runRound({ args, item, runGit: runner });

    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.status, 'merged');
    assert.match(result.headCommit, /^[0-9a-f]{40}$/);
    assert.match(result.resultSha256, /^[0-9a-f]{64}$/);

    assert.equal(completeLog.length, 1);
    const body = completeLog[0];
    assert.equal(body.outcome, 'merged');
    assert.equal(body.holder, 'm1');
    assert.equal(body.head_commit, result.headCommit);
    assert.equal(body.result_sha256, result.resultSha256);
    assert.equal(body.queue_id, item.queue_id);
    assert.equal(body.op_id, item.op_id);
    assertReportBodyClean(body, patch);

    // 分支头已推进到集成提交。
    assert.equal(git(dir, ['rev-parse', 'main']), result.headCommit);
    assert.ok(calls.length > 0);
  });

  it('fixed 模式从本地 bare 远端 fetch 取补丁，不经协作面下载字节', async () => {
    // bare 远端 + 两个克隆：other 推送的变更对 work 是真实远端变更。
    const root = tmpDir('agent-fixed-');
    const remote = join(root, 'remote.git');
    const work = join(root, 'work');
    const other = join(root, 'other');
    mkdirSync(remote, { recursive: true });
    git(root, ['init', '--bare', '--initial-branch=main', remote]);
    git(root, ['clone', remote, work]);
    git(work, ['config', 'user.email', 'agent-test@local']);
    git(work, ['config', 'user.name', 'Merge Agent Test']);
    writeFileSync(join(work, 'a.txt'), 'line one\nline two\n', 'utf8');
    git(work, ['add', '-A']);
    git(work, ['commit', '-m', 'base']);
    git(work, ['push', '-u', 'origin', 'main']);
    const base = git(work, ['rev-parse', 'HEAD']);

    git(root, ['clone', remote, other]);
    git(other, ['config', 'user.email', 'agent-test@local']);
    git(other, ['config', 'user.name', 'Merge Agent Test']);
    writeFileSync(join(other, 'a.txt'), 'line ONE\nline two\n', 'utf8');
    git(other, ['add', '-A']);
    git(other, ['commit', '-m', 'remote change']);
    git(other, ['push', 'origin', 'main']);

    const stateDir = tmpDir('agent-state-');
    const args = buildArgs({
      repoDir: work,
      stateDir,
      policy: 'fixed',
      remote: 'origin',
      testCommand: 'exit 0',
    });
    const item = makeItem({ base, patch: '', executorKind: 'fixed', branch: 'main' });
    const { runner } = makeRunGit();

    const { result, completeLog } = await runRound({ args, item, runGit: runner });

    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.status, 'merged');
    assert.equal(completeLog.length, 1);
    assert.equal(completeLog[0].outcome, 'merged');
    assert.match(completeLog[0].head_commit, /^[0-9a-f]{40}$/);
    assertReportBodyClean(completeLog[0]);
  });
});

describe('w2m-merge-agent: 失败分类', { skip: GIT === null ? 'git is not installed on this machine' : false }, () => {
  it('补丁应用失败 → PATCH_APPLY_FAILED，头不动，只回 conflict_sha256', async () => {
    const { dir, base } = initRepo();
    // 上下文与工作树不符的补丁：git apply 必然失败。
    const badPatch = [
      'diff --git a/a.txt b/a.txt',
      '--- a/a.txt',
      '+++ b/a.txt',
      '@@ -1,2 +1,2 @@',
      '-line TOTALLY_WRONG',
      '-line two',
      '+line ONE',
      '+line two',
      '',
    ].join('\n');
    const stateDir = tmpDir('agent-state-');
    const patchSource = tmpDir('agent-sink-');
    writeFileSync(join(patchSource, `${sha256Hex(badPatch)}.patch`), badPatch, 'utf8');

    const args = buildArgs({ repoDir: dir, stateDir, patchSource });
    const item = makeItem({ base, patch: badPatch });
    const { runner } = makeRunGit();

    const { result, completeLog } = await runRound({ args, item, runGit: runner });

    assert.equal(result.ok, false);
    assert.equal(result.code, AGENT_FAILURE_CODES.PATCH_APPLY_FAILED);
    assert.equal(EXIT_BY_CODE[result.code], 3);

    assert.equal(completeLog.length, 1);
    const body = completeLog[0];
    assert.equal(body.outcome, 'conflict');
    assert.match(body.conflict_sha256, /^[0-9a-f]{64}$/);
    assertReportBodyClean(body, badPatch);

    // 分支头保持基线不动。
    assert.equal(git(dir, ['rev-parse', 'main']), base);
  });

  it('测试失败 → TEST_FAILED，evidence 只留元数据，头不动', async () => {
    const { dir, base } = initRepo();
    const patch = makePatch(dir, 'a.txt', 'line ONE\nline two\n');
    const stateDir = tmpDir('agent-state-');
    const patchSource = tmpDir('agent-sink-');
    writeFileSync(join(patchSource, `${sha256Hex(patch)}.patch`), patch, 'utf8');

    // 用 shell 内建 exit 避免依赖外部 node 解析与命令行引号转义。
    const failCmd = 'exit 1';
    const args = buildArgs({ repoDir: dir, stateDir, patchSource, testCommand: failCmd });
    const item = makeItem({ base, patch });
    const { runner } = makeRunGit();

    const { result, completeLog } = await runRound({ args, item, runGit: runner });

    assert.equal(result.ok, false);
    assert.equal(result.code, AGENT_FAILURE_CODES.TEST_FAILED);
    assert.equal(EXIT_BY_CODE[result.code], 4);

    assert.equal(completeLog.length, 1);
    const body = completeLog[0];
    assert.equal(body.outcome, 'conflict');
    assert.match(body.conflict_sha256, /^[0-9a-f]{64}$/);
    assert.equal(body.evidence.worker.tests.exit_code, 1);
    assert.equal(body.evidence.worker.tests.command, failCmd);
    assert.equal(body.evidence.worker.tests.skipped, false);
    assertReportBodyClean(body, patch);

    assert.equal(git(dir, ['rev-parse', 'main']), base);
  });

  it('基线已移动 → BASE_MISMATCH，回传 base_commit 与当前 head_commit，头不动', async () => {
    const { dir, base } = initRepo();
    // 在仓库上再做第二个提交，使当前头离开记录的 base。
    writeFileSync(join(dir, 'b.txt'), 'bee TWO\n', 'utf8');
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-m', 'second']);
    const movedHead = git(dir, ['rev-parse', 'HEAD']);
    assert.notEqual(movedHead, base);

    const patch = makePatch(dir, 'a.txt', 'line ONE\nline two\n');
    const stateDir = tmpDir('agent-state-');
    const patchSource = tmpDir('agent-sink-');
    writeFileSync(join(patchSource, `${sha256Hex(patch)}.patch`), patch, 'utf8');

    const args = buildArgs({ repoDir: dir, stateDir, patchSource });
    const item = makeItem({ base, patch });
    const { runner } = makeRunGit();

    const { result, completeLog } = await runRound({ args, item, runGit: runner });

    assert.equal(result.ok, false);
    assert.equal(result.code, AGENT_FAILURE_CODES.BASE_MISMATCH);
    assert.equal(EXIT_BY_CODE[result.code], 6);

    assert.equal(completeLog.length, 1);
    const body = completeLog[0];
    assert.equal(body.outcome, 'base_mismatch');
    assert.equal(body.base_commit, base);
    assert.equal(body.head_commit, movedHead);
    assertReportBodyClean(body, patch);

    assert.equal(git(dir, ['rev-parse', 'main']), movedHead);
  });

  it('submitter 本地缺补丁 → LOCAL_PATCH_MISSING（取 patch 失败族，退出码 5）', async () => {
    const { dir, base } = initRepo();
    const stateDir = tmpDir('agent-state-');
    const patchSource = tmpDir('agent-sink-empty-');
    const args = buildArgs({ repoDir: dir, stateDir, patchSource });
    const item = makeItem({ base, patch: 'diff --git a/a.txt b/a.txt\n' });
    const { runner } = makeRunGit();

    const { result, completeLog, requests } = await runRound({ args, item, runGit: runner });

    assert.equal(result.ok, false);
    assert.equal(result.code, AGENT_FAILURE_CODES.LOCAL_PATCH_MISSING);
    assert.equal(EXIT_BY_CODE[result.code], 5);
    assert.equal(completeLog.length, 0);
    // 未发出 complete 写请求。
    assert.ok(!requests.some((r) => r.method === 'POST' && r.path.endsWith('/complete')));
  });
});

describe('w2m-merge-agent: 上报体白名单与负向断言', () => {
  const item = { queue_id: 'mq-x-0001', op_id: 'op-x-0001', base_commit: 'a'.repeat(40), patch_sha256: 'c'.repeat(64) };

  it('merged / conflict / base_mismatch 三种结算体字段全部落在白名单内', () => {
    const merged = buildCompleteBody({
      item,
      outcome: 'merged',
      holder: 'm1',
      fields: { headCommit: 'b'.repeat(40), resultSha256: 'd'.repeat(64) },
      evidence: { worker: { holder: 'm1', outcome: 'merged', duration_ms: 12, tests: { ok: true, skipped: false, exit_code: 0, command: 'npm test' } } },
    });
    assert.equal(merged.ok, true);
    assert.deepEqual(Object.keys(merged.body).sort(), ['evidence', 'head_commit', 'holder', 'op_id', 'outcome', 'queue_id', 'result_sha256'].sort());

    const conflict = buildCompleteBody({
      item,
      outcome: 'conflict',
      holder: 'm1',
      fields: { conflictSha256: 'e'.repeat(64) },
    });
    assert.equal(conflict.ok, true);
    assert.deepEqual(Object.keys(conflict.body).sort(), ['conflict_sha256', 'holder', 'op_id', 'outcome', 'queue_id'].sort());

    const mismatch = buildCompleteBody({
      item,
      outcome: 'base_mismatch',
      holder: 'm1',
      fields: { headCommit: 'f'.repeat(40) },
    });
    assert.equal(mismatch.ok, true);
    assert.deepEqual(Object.keys(mismatch.body).sort(), ['base_commit', 'head_commit', 'holder', 'op_id', 'outcome', 'queue_id'].sort());
  });

  it('守卫识别正文键：递归检出 patch / stdout 等禁止键', () => {
    const direct = assertNoForbiddenData({ patch: 'diff --git x', stdout: 'leaked output', nested: { stderr: 'e' } });
    assert.equal(direct.ok, false);
    assert.ok(direct.leaked.includes('patch'));
    assert.ok(direct.leaked.includes('stdout'));
    assert.ok(direct.leaked.includes('stderr'));

    // evidence 内的头尾文本在进入守卫前已被白名单剥离（见下一个用例），不会进入上报体。
    const sanitized = buildCompleteBody({
      item,
      outcome: 'conflict',
      holder: 'm1',
      fields: { conflictSha256: 'e'.repeat(64) },
      evidence: { worker: { tests: { stdout_tail: 'X', stderr_tail: 'Y', command_argv: ['npm', 'test'] } } },
    });
    assert.equal(sanitized.ok, true);
    assertReportBodyClean(sanitized.body);
  });

  it('evidence 剥离头尾文本与 argv，仅保留 tests 元数据键', () => {
    const body = buildCompleteBody({
      item,
      outcome: 'merged',
      holder: 'm1',
      fields: { headCommit: 'b'.repeat(40), resultSha256: 'd'.repeat(64) },
      evidence: {
        worker: {
          holder: 'm1',
          outcome: 'merged',
          duration_ms: 9,
          tests: { ok: false, skipped: false, exit_code: 1, command: 'npm test', stdout_tail: 'X', stderr_tail: 'Y', command_argv: ['npm', 'test'] },
        },
      },
    });
    assert.equal(body.ok, true);
    assert.deepEqual(body.body.evidence.worker.tests, { ok: false, skipped: false, exit_code: 1, command: 'npm test' });
    const keys = collectKeys(body.body);
    for (const forbidden of ['stdout_tail', 'stderr_tail', 'stdout_head', 'stderr_head', 'command_argv']) {
      assert.ok(!keys.includes(forbidden), `${forbidden} must be stripped`);
    }
  });
});

describe('w2m-merge-agent: 认证与秘密边界', { skip: GIT === null ? 'git is not installed on this machine' : false }, () => {
  function makeKeyPair() {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    return { publicKey, privateKey };
  }

  it('签名基准串复用 W1 canonicalRequestString，Ed25519 验签通过', () => {
    const { publicKey, privateKey } = makeKeyPair();
    const method = 'POST';
    const path = '/v1/projects/proj-1/merge-queue/mq-x-0001/complete';
    const body = JSON.stringify({ outcome: 'merged' });
    const headers = signRequestHeaders({
      privateKey,
      machineId: 'm1',
      method,
      path,
      body,
      now: () => 1_700_000_000_000,
      makeNonce: () => 'n'.repeat(16),
    });

    assert.equal(headers['x-w2m-machine'], 'm1');
    assert.match(headers['x-w2m-signature'], /^v1=[0-9a-f]+$/);

    const canonical = canonicalRequestString({ method, path, timestamp: 1_700_000_000, nonce: 'n'.repeat(16), body });
    const sigHex = headers['x-w2m-signature'].slice(3);
    const verified = edVerify(null, Buffer.from(canonical, 'utf8'), publicKey, Buffer.from(sigHex, 'hex'));
    assert.equal(verified, true);
  });

  it('私钥只从本机文件/环境读取，不出现在任何输出或上报体', async () => {
    const { privateKey } = makeKeyPair();
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
    const stateDir = tmpDir('agent-state-key-');
    const keyFile = join(stateDir, 'device.key.pem');
    writeFileSync(keyFile, pem, 'utf8');

    const loaded = loadPrivateKey({ privateKeyFile: keyFile, stateDir }, {});
    assert.equal(loaded.ok, true);

    // 环境变量来源同样可加载。
    const loadedEnv = loadPrivateKey({ privateKeyFile: '', stateDir }, { W2M_AGENT_PRIVATE_KEY: pem });
    assert.equal(loadedEnv.ok, true);

    // 捕获进程 stdout，断言不含 PEM 头或私钥体。
    const repo = initRepo();
    const patch = makePatch(repo.dir, 'a.txt', 'line ONE\nline two\n');
    const patchSource = tmpDir('agent-sink-key-');
    writeFileSync(join(patchSource, `${sha256Hex(patch)}.patch`), patch, 'utf8');
    const args = buildArgs({ repoDir: repo.dir, stateDir, patchSource });
    const item = makeItem({ base: repo.base, patch });
    const { runner } = makeRunGit();

    const stdoutChunks = [];
    const originalWrite = process.stdout.write;
    process.stdout.write = (chunk) => { stdoutChunks.push(String(chunk)); return true; };
    try {
      const { completeLog } = await runRound({ args, item, runGit: runner });
      // 触发一次带签名头的传输记录：signRequestHeaders 输出不得含 PEM。
      const headers = signRequestHeaders({ privateKey: loaded.privateKey, machineId: 'm1', method: 'GET', path: '/x', body: '' });
      const headerBlob = JSON.stringify(headers);
      assert.ok(!headerBlob.includes('PRIVATE KEY'), 'signature headers must not carry PEM');
      for (const body of completeLog) {
        assertReportBodyClean(body, patch);
        assert.ok(!JSON.stringify(body).includes('PRIVATE KEY'));
      }
    } finally {
      process.stdout.write = originalWrite;
    }
    const stdoutText = stdoutChunks.join('');
    assert.ok(!stdoutText.includes('PRIVATE KEY'), `stdout must not leak PEM header: ${stdoutText}`);
    assert.ok(!stdoutText.includes(pem.trim().slice(40, 80)), 'stdout must not leak private key bytes');

    // 本机日志文件同样不得含私钥。
    const logDir = join(stateDir, 'logs', 'merge-agent');
    if (existsSync(logDir)) {
      const walk = (dir) => {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          const full = join(dir, entry.name);
          if (entry.isDirectory()) walk(full);
          else {
            const text = readFileSync(full, 'utf8');
            assert.ok(!text.includes('PRIVATE KEY'), `log ${full} must not carry PEM`);
          }
        }
      };
      walk(logDir);
    }
  });
});

describe('w2m-merge-agent: dry-run 与幂等', { skip: GIT === null ? 'git is not installed on this machine' : false }, () => {
  it('--dry-run 不触发任何 git 写操作，也不发 claim/complete 写请求', async () => {
    const { dir, base } = initRepo();
    const stateDir = tmpDir('agent-state-dry-');
    const args = buildArgs({ repoDir: dir, stateDir, dryRun: true });
    const item = makeItem({ base, patch: 'diff --git a/a.txt b/a.txt\n' });

    const gitCalls = [];
    const blockingRunner = (argsList, cwd) => {
      gitCalls.push({ argsList, cwd });
      throw new Error('dry-run must not invoke git');
    };

    const { result, requests } = await runRound({ args, item, runGit: blockingRunner });

    assert.equal(result.ok, true);
    assert.equal(result.status, 'dry_run');
    assert.equal(result.plan.queue_id, item.queue_id);
    assert.equal(gitCalls.length, 0);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].method, 'GET');
    assert.ok(!requests.some((r) => r.method === 'POST'));
  });

  it('同一队列项重试生成同一 op_id；outbox 记录携带幂等键与白名单体', async () => {
    const item = { queue_id: 'mq-x-0007', op_id: 'op-retry-0007', base_commit: 'a'.repeat(40), patch_sha256: 'c'.repeat(64) };
    assert.equal(settleOpId(item), settleOpId(item));

    const outbox = createOutbox('');
    const bodyResult = buildCompleteBody({ item, outcome: 'merged', holder: 'm1', fields: { headCommit: 'b'.repeat(40), resultSha256: 'd'.repeat(64) } });
    outbox.record({ op_id: settleOpId(item), method: 'POST', path: '/complete', body: bodyResult.body, signed_headers: null, enqueued_at: new Date().toISOString() });

    assert.equal(outbox.records.length, 1);
    const record = outbox.records[0];
    assert.equal(record.op_id, settleOpId(item));
    assertReportBodyClean(record.body);
  });

  it('协作面 500 时结算体进本机 outbox，不丢弃、不回传正文', async () => {
    const { dir, base } = initRepo();
    const patch = makePatch(dir, 'a.txt', 'line ONE\nline two\n');
    const stateDir = tmpDir('agent-state-outbox-');
    const patchSource = tmpDir('agent-sink-outbox-');
    writeFileSync(join(patchSource, `${sha256Hex(patch)}.patch`), patch, 'utf8');
    const args = buildArgs({ repoDir: dir, stateDir, patchSource, testCommand: 'exit 0' });
    const item = makeItem({ base, patch });
    const { runner } = makeRunGit();
    const outbox = createOutbox('');

    const { result } = await runRound({ args, item, runGit: runner, failComplete: true, outbox });
    assert.equal(result.ok, true); // 本地执行完成；上报失败留 outbox 待重放
    assert.equal(outbox.records.length, 1);
    const record = outbox.records[0];
    assert.equal(record.method, 'POST');
    assert.ok(record.path.endsWith('/complete'));
    assertReportBodyClean(record.body, patch);
  });
});

describe('w2m-merge-agent: 参数校验', () => {
  it('缺 project / repo → USAGE_ERROR，退出码 2', () => {
    const noProject = parseAgentArgs(['--repo', 'x'], {});
    assert.equal(noProject.ok, false);
    assert.equal(noProject.code, 'USAGE_ERROR');
    assert.equal(EXIT_BY_CODE.USAGE_ERROR, 2);

    const noRepo = parseAgentArgs(['--project', 'p'], {});
    assert.equal(noRepo.ok, false);
    assert.equal(noRepo.code, 'USAGE_ERROR');
  });

  it('--policy 非 submitter|fixed → USAGE_ERROR', () => {
    const bad = parseAgentArgs(['--project', 'p', '--repo', 'x', '--policy', 'anyone'], {});
    assert.equal(bad.ok, false);
    assert.equal(bad.code, 'USAGE_ERROR');
  });

  it('默认值：interval 5000、concurrency 1、ttl 600000、branch main', () => {
    const parsed = parseAgentArgs(['--project', 'p', '--repo', 'x'], {});
    assert.equal(parsed.ok, true);
    assert.equal(parsed.args.intervalMs, 5_000);
    assert.equal(parsed.args.concurrency, 1);
    assert.equal(parsed.args.claimTtlMs, 600_000);
    assert.equal(parsed.args.branch, 'main');
  });
});

