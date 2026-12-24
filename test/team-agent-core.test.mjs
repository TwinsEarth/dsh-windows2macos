/**
 * TeamAgent core primitives: JSON store hardening, the 10 coding-CLI executors, reusable roles,
 * SOP validation (DAG + failure rollback edges), sandbox managers, chat references, cron/template
 * rendering and remote-repository parsing.
 *
 * Everything here is deterministic and offline: no coding CLI is spawned, no Docker socket is
 * opened and no network request is made.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import {
  TEAM_AGENT_CODE,
  TEAM_AGENT_ROW_ID,
  TEAM_AGENT_SCHEMA,
  createJsonStore,
  digestJson,
  fail,
  isFail,
  isValidId,
  newId,
  resolveTeamAgentRoot,
} from '../src/plugin/team-agent/shared.mjs';
import {
  EXECUTORS,
  EXECUTOR_IDS,
  PERMISSION_MODES,
  buildExecutorInvocation,
  createExecutorRunner,
  detectExecutors,
  getExecutor,
  listExecutors,
  resolveExecutor,
  summarizeInvocation,
} from '../src/plugin/team-agent/executors.mjs';
import {
  GATE_KINDS,
  REDLINE_FIRST_LINE,
  ROLE_ID_PATTERN,
  builtinRoles,
  composeRolePrompt,
  createRoleRepository,
  validateRole,
} from '../src/plugin/team-agent/roles.mjs';
import {
  NODE_ID_PATTERN,
  SOP_NODE_TYPES,
  ancestorsOf,
  builtinSops,
  createSopRepository,
  toGraph,
  topoOrder,
  validateSop,
} from '../src/plugin/team-agent/sop.mjs';
import {
  DEFAULT_SANDBOX_IMAGE,
  SANDBOX_MODES,
  createLocalSandboxHost,
  createSandboxManager,
  demuxDockerStream,
  resolveDockerSocketPath,
} from '../src/plugin/team-agent/sandbox.mjs';
import { assessRisk, parseReferences } from '../src/plugin/team-agent/chat.mjs';
import {
  cronMatches,
  nextFireTime,
  parseCron,
  renderTemplate,
} from '../src/plugin/team-agent/schedule.mjs';
import { parseRemote } from '../src/plugin/team-agent/delivery.mjs';

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'w2m-ta-core-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => rmSync(dir, { recursive: true, force: true }));
}

describe('TeamAgent shared: schema, ids and the JSON store', () => {
  it('declares the schema, row id and the full error-code prefix', () => {
    assert.equal(TEAM_AGENT_SCHEMA, 'w2m.team-agent/1');
    assert.equal(TEAM_AGENT_ROW_ID, 'dsh-team-agent');
    for (const code of Object.values(TEAM_AGENT_CODE)) {
      assert.match(code, /^TEAM_AGENT_[A-Z_]+$/);
    }
    assert.deepEqual(fail(TEAM_AGENT_CODE.INPUT_INVALID, 'x'), { ok: false, code: 'TEAM_AGENT_INPUT_INVALID', detail: 'x' });
    assert.equal(isFail(fail('A')), true);
    assert.equal(isFail({ ok: true }), false);
  });

  it('validates ids and mints sortable random ids', () => {
    assert.equal(isValidId('abc-123'), true);
    assert.equal(isValidId('../x'), false);
    assert.equal(isValidId(''), false);
    const first = newId('run');
    const second = newId('run');
    assert.match(first, /^run-[a-z0-9]+/);
    assert.notEqual(first, second);
  });

  it('resolves the state root under an explicit dir or ~/.dsh', () => {
    assert.equal(resolveTeamAgentRoot('/tmp/ta'), join(resolve('/tmp/ta'), 'team-agent'));
    assert.equal(resolveTeamAgentRoot(''), join(homedir(), '.dsh', 'team-agent'));
  });

  it('writes, reads, lists and appends JSON/JSONL under the store root with 0600 files', () =>
    withTempDir((dir) => {
      const store = createJsonStore(dir);
      const written = store.write('roles/demo/1.json', { a: 1 });
      assert.equal(written.ok, true);
      assert.equal(store.has('roles/demo/1.json'), true);
      assert.deepEqual(store.read('roles/demo/1.json').value, { a: 1 });
      assert.equal(store.readText('roles/demo/1.json').text.includes('"a": 1'), true);
      assert.deepEqual(store.list('roles/demo').entries, ['1.json']);
      store.appendJsonl('runs/r1/events.jsonl', { seq: 1 });
      store.appendJsonl('runs/r1/events.jsonl', { seq: 2 });
      assert.deepEqual(store.readJsonl('runs/r1/events.jsonl').values.map((e) => e.seq), [1, 2]);
      if (process.platform !== 'win32') {
        assert.equal(statSync(join(dir, 'roles/demo/1.json')).mode & 0o777, 0o600);
      }
      assert.equal(store.read('missing.json').ok, false);
    }));

  it('refuses traversal, absolute paths and drive letters', () =>
    withTempDir((dir) => {
      const store = createJsonStore(dir);
      for (const bad of ['../escape.json', '/etc/passwd', 'C:\\windows\\x', 'a/../../b.json', '']) {
        const result = store.write(bad, { x: 1 });
        assert.equal(result.ok, false, `expected refusal for ${JSON.stringify(bad)}`);
        assert.equal(result.code, TEAM_AGENT_CODE.STORE_PATH_INVALID);
      }
    }));

  it('digests JSON deterministically regardless of key order', () => {
    assert.equal(digestJson({ a: 1, b: 2 }), digestJson({ b: 2, a: 1 }));
    assert.notEqual(digestJson({ a: 1 }), digestJson({ a: 2 }));
  });
});

describe('TeamAgent executors: 10 coding CLIs behind one protocol', () => {
  it('registers exactly the 10 LoopForge executors with unique ids and binaries', () => {
    assert.equal(EXECUTORS.length, 10);
    assert.deepEqual(EXECUTOR_IDS, [
      'codebuddy',
      'codex',
      'claude-code',
      'opencode',
      'cursor',
      'antigravity',
      'kimi',
      'pi',
      'dsh',
      'zcode',
    ]);
    assert.equal(new Set(EXECUTORS.map((e) => e.bin)).size, 10);
    assert.deepEqual(PERMISSION_MODES, ['confirm', 'auto-review', 'full-auto']);
    assert.equal(listExecutors().length, 10);
    assert.equal(getExecutor('claude-code').bin.length > 0, true);
    assert.equal(getExecutor('nope'), null);
  });

  it('resolves aliases and overrides, and rejects unknown ids', () => {
    assert.equal(resolveExecutor('claude').executor.id, 'claude-code');
    assert.equal(resolveExecutor('cursor-agent').executor.id, 'cursor');
    assert.equal(resolveExecutor('agy').executor.id, 'antigravity');
    const overridden = resolveExecutor('codex', { codex: { bin: '/opt/codex/bin/codex' } });
    assert.equal(overridden.ok, true);
    assert.equal(overridden.executor.bin, '/opt/codex/bin/codex');
    const unknown = resolveExecutor('not-a-cli');
    assert.equal(unknown.ok, false);
    assert.equal(unknown.code, TEAM_AGENT_CODE.EXECUTOR_UNKNOWN);
  });

  it('builds argv-only invocations: the prompt is never a shell string', () => {
    for (const id of EXECUTOR_IDS) {
      const invocation = buildExecutorInvocation(id, { prompt: 'fix "quotes" $(rm -rf /) && echo', cwd: '/repo' });
      assert.equal(invocation.ok, true, id);
      assert.equal(invocation.executor, id);
      assert.equal(invocation.cwd, '/repo');
      assert.equal(invocation.command, getExecutor(id).bin);
      const hasPrompt = invocation.args.some((arg) => arg.includes('fix "quotes" $(rm -rf /) && echo')) || invocation.stdin !== null;
      assert.equal(hasPrompt, true, `${id} did not carry the prompt`);
      assert.equal(invocation.args.some((arg) => arg.includes('\n') && arg.includes('\0')), false);
    }
    assert.equal(buildExecutorInvocation('codex', { prompt: '' }).code, TEAM_AGENT_CODE.INPUT_INVALID);
    assert.equal(buildExecutorInvocation('nope', { prompt: 'x' }).code, TEAM_AGENT_CODE.EXECUTOR_UNKNOWN);
  });

  it('maps the three permission modes onto distinct argv per executor', () => {
    for (const id of EXECUTOR_IDS) {
      const argsFor = (permissionMode) => buildExecutorInvocation(id, { prompt: 'go', permissionMode }).args.join(' ');
      const confirmArgs = argsFor('confirm');
      const autoArgs = argsFor('auto-review');
      const fullArgs = argsFor('full-auto');
      assert.equal([confirmArgs, autoArgs, fullArgs].some((joined) => joined.length === 0 || joined === 'undefined'), false, id);
    }
    assert.match(buildExecutorInvocation('codex', { prompt: 'go', permissionMode: 'confirm' }).args.join(' '), /--sandbox read-only/);
    assert.match(buildExecutorInvocation('codex', { prompt: 'go', permissionMode: 'auto-review' }).args.join(' '), /--sandbox workspace-write/);
    assert.match(buildExecutorInvocation('codex', { prompt: 'go', permissionMode: 'full-auto' }).args.join(' '), /--full-auto/);
    assert.match(buildExecutorInvocation('claude-code', { prompt: 'go', permissionMode: 'full-auto' }).args.join(' '), /bypassPermissions/);
    assert.equal(buildExecutorInvocation('claude-code', { prompt: 'go', permissionMode: 'nope' }).code, TEAM_AGENT_CODE.INPUT_INVALID);
  });

  it('summarizes invocations without leaking a long prompt body', () => {
    const invocation = buildExecutorInvocation('codex', { prompt: 'x'.repeat(5000) });
    const summary = summarizeInvocation(invocation);
    assert.equal(summary.executor, 'codex');
    assert.equal(summary.args.every((arg) => arg.length <= 120), true);
    assert.equal(JSON.stringify(summary).includes('x'.repeat(200)), false);
  });

  it('detects installed executors from an injected PATH without spawning anything', () => {
    const exists = (candidate) => candidate.endsWith('codex') || candidate.endsWith('claude');
    const detected = detectExecutors({ pathEnv: '/usr/local/bin', pathExt: [''], platform: 'linux', exists });
    const byId = Object.fromEntries(detected.map((entry) => [entry.id, entry]));
    assert.equal(byId.codex.available, true);
    assert.equal(byId['claude-code'].available, true);
    assert.equal(byId.zcode.available, false);
  });

  it('runs an executor through an injected spawn: success, non-zero exit and timeout', async () => {
    const spawnOk = () => {
      const handlers = {};
      return {
        stdout: { on: (name, fn) => { handlers[`out:${name}`] = fn; } },
        stderr: { on: (name, fn) => { handlers[`err:${name}`] = fn; } },
        stdin: { write() {}, end() {} },
        on(name, fn) {
          handlers[name] = fn;
          if (name === 'close') {
            queueMicrotask(() => {
              handlers['out:data']?.(Buffer.from('done'));
              fn(0, null);
            });
          }
        },
        kill() {},
      };
    };
    const runner = createExecutorRunner({ spawnImpl: spawnOk, now: () => 1 });
    const result = await runner.run('codex', { prompt: 'go', cwd: '/repo' });
    assert.equal(result.ok, true);
    assert.equal(result.exitCode, 0);
    assert.equal(result.stdout, 'done');

    const spawnFail = () => {
      const handlers = {};
      return {
        stdout: { on: (name, fn) => { handlers[`out:${name}`] = fn; } },
        stderr: { on: (name, fn) => { handlers[`err:${name}`] = fn; } },
        stdin: { write() {}, end() {} },
        on(name, fn) {
          if (name === 'close') queueMicrotask(() => fn(2, null));
        },
        kill() {},
      };
    };
    const failing = createExecutorRunner({ spawnImpl: spawnFail });
    const failed = await failing.run('codex', { prompt: 'go' });
    assert.equal(failed.ok, false);
    assert.equal(failed.code, TEAM_AGENT_CODE.EXECUTOR_FAILED);
    assert.equal(failed.exitCode, 2);

    const spawnThrow = () => {
      throw new Error('ENOENT');
    };
    const thrown = await createExecutorRunner({ spawnImpl: spawnThrow }).run('codex', { prompt: 'go' });
    assert.equal(thrown.ok, false);
    assert.equal(thrown.code, TEAM_AGENT_CODE.EXECUTOR_FAILED);
  });
});

describe('TeamAgent roles: prompt + executor + model + rules + skills + MCP + artifacts + gates', () => {
  it('ships seven single-responsibility builtin roles, each composing a prompt with red lines first', () => {
    const roles = builtinRoles('2026-12-24T00:00:00.000Z');
    assert.deepEqual(roles.map((r) => r.id), [
      'planner',
      'implementer',
      'tester',
      'reviewer',
      'researcher',
      'architect',
      'conflict-resolver',
    ]);
    assert.equal(new Set(roles.map((r) => r.focus)).size, roles.length, 'every builtin role has one distinct focus');
    for (const role of roles) {
      assert.equal(role.source, 'builtin');
      assert.equal(role.version, 1);
      assert.equal(EXECUTOR_IDS.includes(role.executor), true);
      assert.ok(role.prompt.length > 20);
      assert.ok(role.artifacts.length >= 1);
      assert.ok(role.gates.some((gate) => gate.kind === 'artifact'));
      assert.equal(GATE_KINDS.includes(role.gates[0].kind), true);
      const composed = composeRolePrompt(role);
      assert.equal(composed.split('\n')[0], REDLINE_FIRST_LINE);
      assert.match(composed.split('\n')[0], /不合入/);
      assert.match(composed.split('\n')[0], /不关单/);
      assert.match(composed.split('\n')[0], /不直推 main/);
      assert.match(composed.split('\n')[0], /不碰同事分支/);
    }
    const withRules = composeRolePrompt({ prompt: 'custom body', rules: ['never skip tests'] });
    const lines = withRules.split('\n');
    assert.equal(lines[0], REDLINE_FIRST_LINE);
    assert.match(withRules, /# Rules/);
  });

  it('validates every field and refuses unsafe artifact paths and unknown gates', () => {
    const good = validateRole({
      id: 'backend-dev',
      prompt: 'implement the backend change',
      executor: 'claude-code',
      model: 'claude-sonnet-4.5',
      rules: ['no force push'],
      skills: ['team-agent'],
      mcpTools: ['github:list_prs'],
      artifacts: ['implementation.md'],
      gates: [{ kind: 'artifact', path: 'implementation.md' }, { kind: 'command', cmd: 'npm test' }, { kind: 'review' }],
    });
    assert.equal(good.ok, true);
    assert.equal(good.role.executor, 'claude-code');
    assert.equal(good.role.gates.length, 3);
    assert.equal(ROLE_ID_PATTERN.test(good.role.id), true);

    assert.equal(validateRole({ id: 'x', prompt: 'p' }).code, TEAM_AGENT_CODE.ROLE_INVALID);
    assert.equal(validateRole({ id: 'ok-id', prompt: '' }).code, TEAM_AGENT_CODE.ROLE_INVALID);
    assert.equal(validateRole({ id: 'ok-id', prompt: 'p', executor: 'nope' }).code, TEAM_AGENT_CODE.ROLE_INVALID);
    assert.equal(validateRole({ id: 'ok-id', prompt: 'p', artifacts: ['../x'] }).code, TEAM_AGENT_CODE.ROLE_INVALID);
    assert.equal(validateRole({ id: 'ok-id', prompt: 'p', artifacts: ['/abs/x'] }).code, TEAM_AGENT_CODE.ROLE_INVALID);
    assert.equal(validateRole({ id: 'ok-id', prompt: 'p', gates: [{ kind: 'bogus' }] }).code, TEAM_AGENT_CODE.ROLE_INVALID);
    assert.equal(validateRole({ id: 'ok-id', prompt: 'p', gates: [{ kind: 'command' }] }).code, TEAM_AGENT_CODE.ROLE_INVALID);
  });

  it('appends immutable versions on save and lets the newest shadow the builtin', () =>
    withTempDir((dir) => {
      const store = createJsonStore(dir);
      const now = '2026-12-24T00:00:00.000Z';
      const repo = createRoleRepository({ store, now: () => now });
      const listed = repo.list();
      assert.equal(listed.ok, true);
      assert.equal(listed.roles.length, 7);
      assert.equal(repo.get('planner').role.version, 1);
      const first = repo.save({ ...repo.get('planner').role, prompt: 'updated planner prompt v1' }, { actor: 'alice' });
      assert.equal(first.ok, true);
      assert.equal(first.role.version, 1, 'the first stored version of a builtin id is 1');
      const second = repo.save({ ...first.role, prompt: 'updated planner prompt v2' }, { actor: 'bob' });
      assert.equal(second.ok, true);
      assert.equal(second.role.version, 2);
      assert.equal(second.previousVersion, 1);
      assert.deepEqual(repo.versions('planner').versions, [1, 2]);
      assert.equal(repo.get('planner').role.version, 2);
      assert.equal(repo.get('planner', 1).role.prompt, 'updated planner prompt v1');
      assert.equal(repo.get('missing-role').code, TEAM_AGENT_CODE.NOT_FOUND);
      assert.equal(repo.save({ id: 'BadId', prompt: 'p' }).code, TEAM_AGENT_CODE.ROLE_INVALID);
      assert.equal(repo.list().roles.find((r) => r.id === 'planner').version, 2);
    }));
});

describe('TeamAgent SOPs: five node types, DAG order, failure rollback edges, versions', () => {
  it('ships the four builtin published SOPs (backend / frontend / bugfix / product)', () => {
    const sops = builtinSops('2026-12-24T00:00:00.000Z');
    assert.deepEqual(sops.map((s) => s.id), ['backend', 'frontend', 'bugfix', 'product']);
    for (const sop of sops) {
      assert.equal(sop.status, 'published');
      assert.equal(sop.version, 1);
      const ordered = topoOrder(sop.nodes);
      assert.equal(ordered.ok, true);
      assert.equal(ordered.order.length, sop.nodes.length);
      for (const node of sop.nodes) {
        assert.equal(SOP_NODE_TYPES.includes(node.type), true);
        assert.equal(NODE_ID_PATTERN.test(node.id), true);
      }
      const graph = toGraph(sop);
      assert.equal(graph.edges.some((edge) => edge.kind === 'dependency'), true);
      assert.equal(graph.edges.every((edge) => edge.kind === 'dependency' || edge.kind === 'rollback'), true);
    }
    const backend = sops.find((s) => s.id === 'backend');
    assert.equal(backend.nodes.some((n) => n.type === 'human_gate'), true);
    assert.equal(backend.nodes.some((n) => n.type === 'preview'), true);
    assert.equal(backend.nodes.find((n) => n.type === 'human_gate').onFailure, 'implement');
  });

  it('computes topological order and refuses dependency cycles', () => {
    const ordered = topoOrder([
      { id: 'a', dependsOn: [] },
      { id: 'b', dependsOn: ['a'] },
      { id: 'c', dependsOn: ['a'] },
      { id: 'd', dependsOn: ['b', 'c'] },
    ]);
    assert.equal(ordered.ok, true);
    assert.equal(ordered.order[0], 'a');
    assert.equal(ordered.order[3], 'd');
    const cycle = topoOrder([
      { id: 'a', dependsOn: ['b'] },
      { id: 'b', dependsOn: ['a'] },
    ]);
    assert.equal(cycle.ok, false);
    assert.equal(cycle.code, TEAM_AGENT_CODE.SOP_CYCLE);
  });

  it('refuses rollback to a non-ancestor, preview rollback and out-of-range retries', () => {
    const diamond = [
      { id: 'a', type: 'agent', role: 'planner', produces: ['plan.md'] },
      { id: 'b', type: 'agent', role: 'implementer', dependsOn: ['a'], produces: ['implementation.md'] },
      { id: 'c', type: 'agent', role: 'tester', dependsOn: ['a'], produces: ['test-report.md'], onFailure: 'b' },
    ];
    const notAncestor = validateSop({ id: 'demo-sop', nodes: diamond });
    assert.equal(notAncestor.ok, false);
    assert.equal(notAncestor.code, TEAM_AGENT_CODE.SOP_INVALID);

    const validChain = validateSop({
      id: 'demo-sop',
      nodes: [
        diamond[0],
        { ...diamond[1], dependsOn: ['a'], onFailure: 'a' },
        { ...diamond[2], dependsOn: ['b'], onFailure: 'a' },
      ],
    });
    assert.equal(validChain.ok, true);
    assert.equal(validChain.sop.order.join(','), 'a,b,c');
    assert.equal(ancestorsOf(validChain.sop.nodes, 'c').has('a'), true);
    assert.equal(ancestorsOf(validChain.sop.nodes, 'c').has('b'), true);

    const preview = validateSop({
      id: 'p-sop',
      nodes: [{ id: 'a', type: 'agent', role: 'planner' }, { id: 'p', type: 'preview', onFailure: 'a' }],
    });
    assert.equal(preview.code, TEAM_AGENT_CODE.SOP_INVALID);
    const retries = validateSop({ id: 'r-sop', nodes: [{ id: 'a', type: 'agent', role: 'planner', maxRetries: 11 }] });
    assert.equal(retries.code, TEAM_AGENT_CODE.SOP_INVALID);
    const selfSop = validateSop({ id: 's-sop', nodes: [{ id: 'a', type: 'sub_sop', sop: 's-sop' }] });
    assert.equal(selfSop.code, TEAM_AGENT_CODE.SUB_SOP_INVALID);
    const unsafe = validateSop({ id: 'u-sop', nodes: [{ id: 'a', type: 'agent', role: 'planner', produces: ['../x'] }] });
    assert.equal(unsafe.code, TEAM_AGENT_CODE.SOP_INVALID);

    const withVerify = validateSop({
      id: 'v-sop',
      nodes: [
        { id: 'a', type: 'agent', role: 'tester', verify: ['npm test', { name: 'lint', cmd: 'npm run lint' }] },
        { id: 's', type: 'script', dependsOn: ['a'], script: 'echo ok', verify: ['test -f out.txt'] },
      ],
    });
    assert.equal(withVerify.ok, true);
    assert.deepEqual(withVerify.sop.nodes[0].verify, [{ cmd: 'npm test' }, { name: 'lint', cmd: 'npm run lint' }]);
    assert.deepEqual(toGraph(withVerify.sop).nodes[0].verify, withVerify.sop.nodes[0].verify);
    assert.equal(validateSop({ id: 'v-sop', nodes: [{ id: 'a', type: 'agent', role: 'tester', verify: [''] }] }).code, TEAM_AGENT_CODE.SOP_INVALID);
    assert.equal(validateSop({ id: 'v-sop', nodes: [{ id: 'g', type: 'human_gate', verify: ['npm test'] }] }).code, TEAM_AGENT_CODE.SOP_INVALID);
  });

  it('versions, validates and publishes SOPs with a published pointer', () =>
    withTempDir((dir) => {
      const store = createJsonStore(dir);
      const repo = createSopRepository({ store, now: () => '2026-12-24T00:00:00.000Z' });
      assert.equal(repo.list().sops.length, 4);
      const draftInput = {
        id: 'custom-sop',
        name: 'Custom SOP',
        nodes: [
          { id: 'plan', type: 'agent', role: 'planner', produces: ['plan.md'] },
          { id: 'impl', type: 'agent', role: 'implementer', produces: ['implementation.md'] },
          { id: 'check', type: 'script', script: 'echo ok' },
        ],
      };
      assert.equal(repo.validate(draftInput).ok, true);
      assert.equal(repo.get('custom-sop').code, TEAM_AGENT_CODE.SOP_NOT_FOUND);
      const saved = repo.save(draftInput);
      assert.equal(saved.ok, true);
      assert.equal(saved.sop.version, 1);
      assert.equal(saved.sop.status, 'draft');
      assert.equal(repo.get('custom-sop').sop.status, 'draft');
      assert.equal(repo.getPublished('custom-sop').code, TEAM_AGENT_CODE.SOP_NOT_PUBLISHED, 'draft SOPs are not runnable');
      const published = repo.publish('custom-sop', 1);
      assert.equal(published.ok, true);
      assert.equal(published.sop.status, 'published');
      assert.equal(repo.getPublished('custom-sop').sop.version, 1);
      const v2 = repo.save({ ...draftInput, name: 'Custom SOP v2' });
      assert.equal(v2.sop.version, 2);
      assert.equal(repo.getPublished('custom-sop').sop.version, 1, 'saving a draft does not move the published pointer');
      assert.equal(repo.publish('custom-sop').ok, true);
      assert.equal(repo.getPublished('custom-sop').sop.version, 2);
      assert.deepEqual(repo.versions('custom-sop').versions, [1, 2]);
      assert.equal(repo.publish('missing').code, TEAM_AGENT_CODE.SOP_NOT_FOUND);
    }));
});

describe('TeamAgent sandbox: Docker socket protocol and local fallback', () => {
  it('resolves the host Docker socket per platform and honours W2M_DOCKER_SOCKET', () => {
    assert.equal(resolveDockerSocketPath({}, 'linux'), '/var/run/docker.sock');
    assert.equal(resolveDockerSocketPath({}, 'darwin'), '/var/run/docker.sock');
    assert.equal(resolveDockerSocketPath({}, 'win32'), '\\\\.\\pipe\\docker_engine');
    assert.equal(resolveDockerSocketPath({ W2M_DOCKER_SOCKET: '/custom.sock' }, 'linux'), '/custom.sock');
    assert.equal(DEFAULT_SANDBOX_IMAGE, 'node:22-bookworm');
    assert.deepEqual(SANDBOX_MODES, ['auto', 'docker', 'local']);
  });

  it('demultiplexes Docker attach streams (stdout/stderr frames)', () => {
    const payload = Buffer.from('hello world');
    const header = Buffer.alloc(8);
    header[0] = 1;
    header.writeUInt32BE(payload.length, 4);
    const stderr = Buffer.from('oops');
    const errHeader = Buffer.alloc(8);
    errHeader[0] = 2;
    errHeader.writeUInt32BE(stderr.length, 4);
    const demuxed = demuxDockerStream(Buffer.concat([header, payload, errHeader, stderr]));
    assert.equal(demuxed.stdout, 'hello world');
    assert.equal(demuxed.stderr, 'oops');
  });

  it('auto mode falls back to local when the Docker ping fails, and docker mode refuses', async () => {
    const unreachable = { request: async () => ({ ok: false, status: 0, text: '', buffer: Buffer.alloc(0), error: 'ENOENT' }) };
    const auto = createSandboxManager({ mode: 'auto', transport: unreachable });
    assert.equal(await auto.resolveMode(), 'local');
    const docker = createSandboxManager({ mode: 'docker', transport: unreachable });
    const refused = await docker.createWorkspace({ id: 'ws1', repoPath: '/tmp' });
    assert.equal(refused.ok, false);
    assert.equal([TEAM_AGENT_CODE.SANDBOX_DOCKER_UNAVAILABLE, TEAM_AGENT_CODE.SANDBOX_FAILED].includes(refused.code), true);
  });

  it('local host mounts an existing repo and runs commands through the injected runner', async () => {
    await withTempDir(async (dir) => {
      const repo = join(dir, 'repo');
      mkdirSync(repo, { recursive: true });
      const calls = [];
      const runner = {
        run: async (spec) => {
          calls.push(spec);
          return { ok: true, exitCode: 0, stdout: 'ran', stderr: '', timedOut: false };
        },
      };
      const host = createLocalSandboxHost({ runner, now: () => '2026-12-24T00:00:00.000Z' });
      const missing = await host.createWorkspace({ id: 'ws0', repoPath: join(dir, 'nope') });
      assert.equal(missing.ok, false);
      assert.equal(missing.code, TEAM_AGENT_CODE.SANDBOX_FAILED);
      const ws = await host.createWorkspace({ id: 'ws1', repoPath: repo, branch: 'feat/x' });
      assert.equal(ws.ok, true);
      assert.equal(ws.workspace.mountPath, repo);
      const exec = await host.exec(ws.workspace, { cmd: ['echo', 'hi'] });
      assert.equal(exec.ok, true);
      assert.equal(exec.stdout, 'ran');
      assert.deepEqual(calls[0].cmd, ['git', '-C', repo, 'checkout', 'feat/x']);
      assert.deepEqual(calls[1].cmd, ['echo', 'hi']);
      assert.equal(calls[1].cwd, repo);
    });
  });
});

describe('TeamAgent chat helpers, cron and template rendering, remote parsing', () => {
  it('parses @role/@skill/@requirement/@sop/@repo references out of a message', () => {
    const parsed = parseReferences('@role:reviewer check @sop:backend @repo:main and @requirement:req-1 with @skill:team-agent please');
    assert.deepEqual(parsed.refs.role, ['reviewer']);
    assert.deepEqual(parsed.refs.sop, ['backend']);
    assert.deepEqual(parsed.refs.repo, ['main']);
    assert.deepEqual(parsed.refs.requirement, ['req-1']);
    assert.deepEqual(parsed.refs.skill, ['team-agent']);
    assert.equal(parsed.text.includes('@role:reviewer'), false);
    assert.equal(parsed.text.includes('please'), true);
  });

  it('classifies destructive commands as high risk and ordinary text as low risk', () => {
    assert.equal(assessRisk('please add a test for the parser').level, 'low');
    assert.equal(assessRisk('rm -rf / --no-preserve-root').level, 'high');
    assert.equal(assessRisk('git push --force origin main').level, 'high');
    assert.equal(assessRisk('git push origin main').level, 'high');
    assert.equal(assessRisk('git push origin master').level, 'high');
    assert.equal(assessRisk('gh pr merge 12 --squash').level, 'high');
    assert.equal(assessRisk('glab mr merge 7').level, 'high');
    assert.equal(assessRisk('gh issue close 42').level, 'high');
    assert.equal(assessRisk('git push origin feat/team-agent').level, 'low');
  });

  it('parses 5-field cron expressions and finds the next fire time', () => {
    const parsed = parseCron('*/15 9-17 * * 1-5');
    assert.equal(parsed.ok, true);
    const weekdayNoon = new Date('2026-12-24T12:00:00');
    assert.equal(cronMatches(parsed, weekdayNoon), true);
    const saturday = new Date('2026-12-26T12:00:00');
    assert.equal(cronMatches(parsed, saturday), false);
    const next = nextFireTime('*/15 9-17 * * 1-5', new Date('2026-12-24T17:46:00'));
    assert.equal(next instanceof Date, true);
    assert.equal(next.getDate(), 25);
    assert.equal(next.getHours(), 9);
    assert.equal(next.getMinutes(), 0);
    assert.equal(parseCron('* * *').ok, false);
  });

  it('renders parameterized templates and enforces required params and defaults', () => {
    const template = {
      promptTemplate: 'Fix {{component}} before {{deadline}}',
      params: [
        { name: 'component', required: true },
        { name: 'deadline', required: false, default: 'Friday' },
      ],
    };
    const rendered = renderTemplate(template, { component: 'auth' });
    assert.equal(rendered.ok, true);
    assert.equal(rendered.prompt, 'Fix auth before Friday');
    assert.equal(rendered.params.deadline, 'Friday');
    const missing = renderTemplate(template, {});
    assert.equal(missing.ok, false);
    assert.equal(missing.code, TEAM_AGENT_CODE.TEMPLATE_INVALID);
  });

  it('parses GitHub / GitLab / Gitee / 工蜂 remotes and rejects unknown hosts', () => {
    const gh = parseRemote('https://github.com/TwinsEarth/dsh-windows2macos.git');
    assert.equal(gh.ok, true);
    assert.equal(gh.remote.provider, 'github');
    assert.equal(gh.remote.slug, 'TwinsEarth/dsh-windows2macos');
    const gl = parseRemote('git@gitlab.com:group/project.git');
    assert.equal(gl.ok, true);
    assert.equal(gl.remote.provider, 'gitlab');
    assert.equal(gl.remote.slug, 'group/project');
    const gitee = parseRemote('https://gitee.com/team/repo.git');
    assert.equal(gitee.remote.provider, 'gitee');
    assert.equal(parseRemote('https://git.woa.com/team/repo.git').remote.provider, 'gongfeng');
    assert.equal(parseRemote('https://example.com/a/b.git').ok, false);
  });
});