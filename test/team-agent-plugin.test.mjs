/**
 * TeamAgent sub-plugin: package wiring, inert mount, the 11 tools, and the LoopForge Local CLI.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  apply,
  buildTools,
  DEFAULT_IMAGE,
  DEFAULT_NOVICE_SANDBOX_MODE,
  DEFAULT_PERMISSION_MODE,
  DEFAULT_SANDBOX_MODE,
  DEFAULT_TEAM_AGENT_MODE,
  describeConfig,
  normalizePluginConfig,
  ROW_ID,
  TEAM_AGENT_COMMAND_NAME,
  TEAM_AGENT_GUIDE_PATH,
  parseSopCommandInput,
  executeTeamAgentSopCommand,
  TEAM_AGENT_HEALTH_PATH,
  TEAM_AGENT_QUICKSTART_PATH,
  TEAM_AGENT_MODES,
  TOOL_NAMES,
} from '../src/plugin/team-agent-plugin.mjs';
import { createTeamAgentService } from '../src/plugin/team-agent/service.mjs';
import { createDshNativeExecutor, detectExecutorsWithHost } from '../src/plugin/team-agent/dsh-native.mjs';
import { TOOL_NAMES as P2P_TOOL_NAMES } from '../src/plugin/p2p-webrtc-plugin.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
const pluginPkg = JSON.parse(readFileSync(join(ROOT, 'plugin.json'), 'utf8'));
const patch = readFileSync(join(ROOT, 'cordis.patch.yml'), 'utf8');
const NOW = '2026-12-24T10:00:00.000Z';

function patchRow(id) {
  const lines = patch.split(/\r?\n/);
  const start = lines.findIndex((line) => line.trim() === `- id: ${id}`);
  assert.ok(start >= 0, `row ${id} is missing from cordis.patch.yml`);
  const block = [];
  for (let index = start; index < lines.length; index += 1) {
    const line = lines[index];
    if (index > start && /^ {4}- id:/.test(line)) break;
    block.push(line);
  }
  return block.join('\n');
}

function fakeContext() {
  const registered = [];
  const effects = [];
  const ctx = {
    logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    tools: {
      register(definition) {
        registered.push(definition.name);
      },
    },
    effect(setup) {
      effects.push(setup);
    },
  };
  return { ctx, registered, effects };
}

function json(value) {
  return JSON.parse(value);
}

function makeTools(overrides = {}) {
  const base = mkdtempSync(join(tmpdir(), 'w2m-teamagent-plugin-'));
  const repo = join(base, 'repo');
  mkdirSync(repo);
  const service = createTeamAgentService({
    stateDir: join(base, 'state'),
    now: () => NOW,
    sandboxMode: 'local',
    repoPath: repo,
    localRunner: { run: async () => ({ ok: true, exitCode: 0, stdout: 'ok', stderr: '', timedOut: false }) },
    runAgent: async ({ role, workspace }) => {
      const { writeFileSync } = await import('node:fs');
      for (const artifact of role.artifacts ?? []) writeFileSync(join(workspace.mountPath, artifact), `# ${artifact}\n`);
      return { ok: true, exitCode: 0, stdout: 'ok', stderr: '', timedOut: false };
    },
    ...overrides,
  });
  const definitions = buildTools({ service, defineTool: (definition) => definition });
  const byName = Object.fromEntries(definitions.map((definition) => [definition.name, definition]));
  return { base, repo, service, definitions, byName };
}

describe('dsh-team-agent wiring', () => {
  it('declares the export, lib seam, bin entry, test script and 53-tool package description', () => {
    assert.equal(pkg.version, '3.13.1');
    assert.equal(pkg.version, pluginPkg.version);
    assert.equal(pkg.exports['./dsh-team-agent'], './lib/team-agent.js');
    assert.ok(existsSync(join(ROOT, 'lib/team-agent.js')));
    assert.ok(existsSync(join(ROOT, 'src/plugin/team-agent-plugin.mjs')));
    assert.equal(pkg.bin['w2m-team-agent'], 'bin/w2m-team-agent.mjs');
    assert.ok(existsSync(join(ROOT, 'bin/w2m-team-agent.mjs')));
    assert.match(pkg.description, /53 tools/);
    assert.match(pkg.description, /TeamAgent/);
    assert.equal(
      pkg.scripts['test:team-agent'],
      'node --test --test-force-exit test/team-agent-core.test.mjs test/team-agent-engine.test.mjs test/team-agent-service.test.mjs test/team-agent-plugin.test.mjs',
    );
    for (const file of [
      'test/team-agent-core.test.mjs',
      'test/team-agent-engine.test.mjs',
      'test/team-agent-service.test.mjs',
      'test/team-agent-plugin.test.mjs',
    ]) {
      assert.ok(pkg.scripts.test.includes(file), `${file} must be part of npm test`);
    }
    for (const dir of ['lib', 'bin', 'src', 'docs', 'skills']) assert.ok(pkg.files.includes(dir), `files must include ${dir}`);
  });

  it('ships the patch row disabled with novice defaults and no secrets', () => {
    const row = patchRow(ROW_ID);
    assert.equal(ROW_ID, 'dsh-team-agent');
    assert.match(row, /name: '@twinsearth\/w2m-dsh-plugin\/dsh-team-agent'/);
    assert.match(row, /disabled: true/);
    assert.match(row, /mode: novice/);
    assert.match(row, /sandbox_mode: local/);
    assert.match(row, /image: 'node:22-bookworm'/);
    assert.match(row, /permission_mode: confirm/);
    assert.match(row, /max_rollbacks: 5/);
    assert.equal(/token|secret|password/i.test(row), false);
  });

  it('mounts 11 tools and touches no state directory at mount time', async () => {
    const { ctx, registered, effects } = fakeContext();
    const stateDir = join(mkdtempSync(join(tmpdir(), 'w2m-teamagent-mount-')), 'never-created');
    const dispose = await apply(
      ctx,
      { stateDir, sandboxMode: 'local', permissionMode: 'confirm' },
      { defineTool: (definition) => definition },
    );
    assert.equal(typeof dispose, 'function');
    assert.equal(dispose.ok, true);
    assert.equal(dispose.mounted, true);
    assert.deepEqual(registered, [...TOOL_NAMES]);
    assert.equal(TOOL_NAMES.length, 11);
    assert.equal(effects.length, 1);
    assert.equal(existsSync(stateDir), false, 'mounting must not create the state directory');
    assert.equal(dispose.config.permission_mode, 'confirm');
  });

  it('never reuses a main-plugin or Teams tool name', () => {
    const existing = ['w2m_joint_plan', 'w2m_joint_status', 'w2m_run', 'w2m_council', 'w2m_tasks', 'w2m_devices', 'w2m_status', ...P2P_TOOL_NAMES];
    for (const name of TOOL_NAMES) {
      assert.equal(existing.includes(name), false, `${name} collides with the main plugin`);
      assert.match(name, /^w2m_team_agent_/);
    }
  });

  it('normalizes camelCase and snake_case config, and never echoes a token', () => {
    const defaults = normalizePluginConfig({});
    assert.deepEqual([...TEAM_AGENT_MODES], ['novice', 'advanced']);
    assert.equal(defaults.mode, DEFAULT_TEAM_AGENT_MODE);
    assert.equal(defaults.mode, 'novice');
    assert.equal(defaults.sandbox_mode, DEFAULT_NOVICE_SANDBOX_MODE);
    assert.equal(defaults.image, DEFAULT_IMAGE);
    assert.equal(defaults.permission_mode, DEFAULT_PERMISSION_MODE);
    assert.equal(defaults.actor, 'human');
    const noviceForced = normalizePluginConfig({ mode: 'novice', permissionMode: 'full-auto', sandboxMode: 'docker' });
    assert.equal(noviceForced.permission_mode, 'confirm');
    assert.equal(noviceForced.sandbox_mode, 'docker');
    const advancedDefaults = normalizePluginConfig({ mode: 'advanced' });
    assert.equal(advancedDefaults.sandbox_mode, DEFAULT_SANDBOX_MODE);
    const camel = normalizePluginConfig({
      stateDir: 'C:/state',
      repoPath: 'C:/repo',
      sandboxMode: 'docker',
      socketPath: '/var/run/docker.sock',
      maxRollbacks: 3,
    });
    assert.equal(camel.state_dir, 'C:/state');
    assert.equal(camel.repo_path, 'C:/repo');
    assert.equal(camel.sandbox_mode, 'docker');
    assert.equal(camel.docker_socket, '/var/run/docker.sock');
    assert.equal(camel.max_rollbacks, 3);
    const fallback = normalizePluginConfig({ sandboxMode: 'weird', permissionMode: 'yolo' });
    assert.equal(fallback.mode, 'novice');
    assert.equal(fallback.sandbox_mode, 'local');
    assert.equal(fallback.permission_mode, 'confirm');
    const described = describeConfig({ stateDir: '/tmp/x' });
    assert.equal(JSON.stringify(described).includes('token'), false);
    assert.equal(described.state_dir, '/tmp/x');
    assert.equal(described.mode, 'novice');
    const describedAdvanced = describeConfig({ mode: 'advanced', permissionMode: 'full-auto' });
    assert.equal(describedAdvanced.mode, 'advanced');
    assert.equal(describedAdvanced.permission_mode, 'full-auto');
  });
});

describe('dsh-team-agent tools', () => {
  it('exposes executors, roles and SOPs', async () => {
    const { byName } = makeTools();
    const executors = json(await byName.w2m_team_agent_executors.execute({ action: 'list' }));
    assert.equal(executors.ok, true);
    assert.equal(executors.executors.length, 10);
    assert.deepEqual(executors.executors.map((item) => item.id).slice(0, 3), ['codebuddy', 'codex', 'claude-code']);

    const roles = json(await byName.w2m_team_agent_roles.execute({}));
    assert.equal(roles.ok, true);
    assert.equal(roles.roles.length, 7);
    const saved = json(
      await byName.w2m_team_agent_roles.execute({
        action: 'save',
        role: { id: 'security', name: 'Security', prompt: 'Audit dependencies', executor: 'codex', artifacts: ['security.md'] },
      }),
    );
    assert.equal(saved.ok, true);
    assert.equal(saved.role.version, 1);
    const versions = json(await byName.w2m_team_agent_roles.execute({ action: 'versions', id: 'security' }));
    assert.deepEqual(versions.versions, [1]);

    const sops = json(await byName.w2m_team_agent_sops.execute({}));
    assert.equal(sops.ok, true);
    assert.equal(sops.sops.length, 4);
    const get = json(await byName.w2m_team_agent_sops.execute({ action: 'get', id: 'bugfix', published: true }));
    assert.equal(get.sop.id, 'bugfix');
    const rendered = json(await byName.w2m_team_agent_sops.execute({ action: 'validate', sop: get.sop }));
    assert.equal(rendered.ok, true);
  });

  it('runs a SOP to a human gate, lists the gate in Needs review, and approves it', async () => {
    const { byName } = makeTools();
    const started = json(await byName.w2m_team_agent_run.execute({ action: 'start', sop_id: 'product', prompt: 'Ship notifications' }));
    assert.equal(started.ok, true);
    assert.equal(started.run.status, 'waiting_gate');

    const gates = json(await byName.w2m_team_agent_gate.execute({ action: 'list' }));
    assert.equal(gates.gates.length, 1);
    const gateId = gates.gates[0].gateId;
    assert.ok(gates.gates[0].packet, 'gate list carries the decision packet');

    const inbox = json(await byName.w2m_team_agent_status.execute({ action: 'inbox' }));
    assert.equal(inbox.count, 1);
    assert.equal(inbox.items[0].kind, 'gate');
    assert.ok(inbox.items[0].packet);
    const packet = json(await byName.w2m_team_agent_gate.execute({ action: 'packet', gate_id: gateId }));
    assert.equal(packet.ok, true);
    assert.ok(packet.packet.artifacts.some((item) => item.path === 'plan.md'));
    assert.ok(packet.packet.artifacts.some((item) => item.path === 'review.md'));

    const bad = json(await byName.w2m_team_agent_gate.execute({ action: 'decide', gate_id: gateId, decision: 'maybe' }));
    assert.equal(bad.ok, false);

    const approved = json(await byName.w2m_team_agent_gate.execute({ action: 'decide', gate_id: gateId, decision: 'approved', by: 'lead' }));
    assert.equal(approved.ok, true);
    const run = json(await byName.w2m_team_agent_run.execute({ action: 'get', run_id: started.run.id }));
    assert.equal(run.run.status, 'succeeded');

    const retro = json(await byName.w2m_team_agent_retro.execute({ action: 'get', run_id: started.run.id }));
    assert.equal(retro.ok, true);
    assert.equal(typeof retro.retro.health, 'number');

    const acked = json(await byName.w2m_team_agent_status.execute({ action: 'ack', run_id: started.run.id, by: 'lead' }));
    assert.equal(acked.ok, true);
    const after = json(await byName.w2m_team_agent_status.execute({ action: 'inbox' }));
    assert.equal(after.count, 0);
  });

  it('chat tool: create, send, patch permission mode, and list files', async () => {
    const { byName } = makeTools();
    const created = json(await byName.w2m_team_agent_chat.execute({ action: 'create', title: 'Fleet room' }));
    assert.equal(created.ok, true);
    const sessionId = created.session.id;

    const asked = json(await byName.w2m_team_agent_chat.execute({ action: 'send', session_id: sessionId, text: 'fix a crash' }));
    assert.equal(asked.ok, true);
    assert.equal(asked.pendingApproval.decision, 'ask');

    const patched = json(await byName.w2m_team_agent_chat.execute({ action: 'patch', session_id: sessionId, permission_mode: 'full-auto' }));
    assert.equal(patched.session.permissionMode, 'full-auto');
    const dispatched = json(await byName.w2m_team_agent_chat.execute({ action: 'send', session_id: sessionId, text: '/sop bugfix fix crash on empty input' }));
    assert.equal(dispatched.ok, true);
    assert.equal(dispatched.run.status, 'succeeded');

    const files = json(await byName.w2m_team_agent_chat.execute({ action: 'files', session_id: sessionId }));
    assert.ok(files.files.some((file) => file.path === 'plan.md'));
    const read = json(await byName.w2m_team_agent_chat.execute({ action: 'file', session_id: sessionId, path: 'plan.md' }));
    assert.equal(read.ok, true);
    const listed = json(await byName.w2m_team_agent_chat.execute({ action: 'list' }));
    assert.equal(listed.sessions.length, 1);
    const promoted = json(
      await byName.w2m_team_agent_chat.execute({ action: 'promote', session_id: sessionId, sop_id: 'promoted-from-chat', name: 'Promoted flow' }),
    );
    assert.equal(promoted.ok, true);
    assert.equal(promoted.sop.status, 'draft');
    assert.equal(promoted.sop.nodes[promoted.sop.nodes.length - 1].type, 'human_gate');
    assert.ok(promoted.sop.nodes.some((node) => node.role === 'planner' && node.type === 'agent'));
  });

  it('novice mode: guide, quickstart, forced confirm and one-sentence SOP dispatch', async () => {
    const { byName, repo } = makeTools({
      mode: 'novice',
      executorDetector: () => [
        { id: 'codex', available: true },
        { id: 'claude-code', available: false },
      ],
    });
    const guide = json(await byName.w2m_team_agent_status.execute({ action: 'guide' }));
    assert.equal(guide.ok, true);
    assert.equal(guide.mode, 'novice');
    assert.equal(guide.steps.length, 3);
    assert.equal(guide.executor, 'codex');
    assert.deepEqual(guide.detectedExecutors, ['codex']);
    assert.equal(guide.next.kind, 'quickstart');

    const quick = json(await byName.w2m_team_agent_chat.execute({ action: 'quickstart', repo_path: repo, sop_id: 'bugfix', title: '我的第一个需求' }));
    assert.equal(quick.ok, true);
    assert.equal(quick.mode, 'novice');
    assert.equal(quick.executor, 'codex');
    assert.equal(quick.executorAvailable, true);
    assert.equal(quick.session.permissionMode, 'confirm');
    assert.equal(quick.session.repoPath, repo);
    assert.match(quick.welcome, /\/sop bugfix/);
    assert.equal(quick.steps.length, 3);
    assert.equal(quick.next.kind, 'send');
    assert.equal(quick.next.sessionId, quick.session.id);

    const forced = json(await byName.w2m_team_agent_chat.execute({ action: 'create', title: 'x', permission_mode: 'full-auto' }));
    assert.equal(forced.session.permissionMode, 'confirm');
    const refused = json(await byName.w2m_team_agent_chat.execute({ action: 'patch', session_id: quick.session.id, permission_mode: 'full-auto' }));
    assert.equal(refused.ok, false);
    assert.equal(refused.code, 'TEAM_AGENT_CHAT_INVALID');

    const sent = json(await byName.w2m_team_agent_chat.execute({ action: 'send', session_id: quick.session.id, text: '/sop bugfix fix crash' }));
    assert.equal(sent.ok, true);
    assert.equal(sent.run.status, 'succeeded');
    const after = json(await byName.w2m_team_agent_status.execute({ action: 'guide' }));
    assert.equal(after.next.kind, 'send');
    assert.equal(typeof after.next.sessionId, 'string');
    assert.ok(after.next.args.text.startsWith('/sop backend '));

    const gated = json(await byName.w2m_team_agent_run.execute({ action: 'start', sop_id: 'product', prompt: '写一份方案' }));
    assert.equal(gated.run.status, 'waiting_gate');
    const waiting = json(await byName.w2m_team_agent_status.execute({ action: 'guide' }));
    assert.equal(waiting.next.kind, 'gate');
    assert.ok(waiting.next.gateId);
  });

  it('DSH host mode: built-in executor is detected without any PATH CLI and runs SOP roles in-process', async () => {
    const base = mkdtempSync(join(tmpdir(), 'w2m-teamagent-dsh-host-'));
    const repo = join(base, 'repo');
    mkdirSync(repo, { recursive: true });
    const calls = [];
    const parent = { id: 'sess-parent', name: 'lead' };
    const artifactByRole = {
      planner: 'plan.md',
      implementer: 'implementation.md',
      tester: 'test-report.md',
      reviewer: 'review.md',
    };
    const runtime = {
      getProvider: (name) => (name === 'spawn' ? { name: 'spawn' } : undefined),
      startActivation: async (spec) => {
        calls.push(spec);
        const roleId = String(spec.label ?? '').replace(/^TeamAgent /, '');
        const artifact = artifactByRole[roleId];
        if (artifact && spec.cwd) writeFileSync(join(spec.cwd, artifact), `# ${artifact}\nproduced by ${roleId}\n`);
        return {
          childId: `child-${calls.length}`,
          name: `agent-${calls.length}`,
          result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: `done ${roleId}` }] }),
          dispose: async () => {},
        };
      },
    };
    const agents = {
      list: () => [parent],
      get: (id) => (id === parent.id ? parent : undefined),
      currentInitiator: () => parent,
    };
    const registeredTools = [];
    const ctx = {
      logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
      tools: { register: (definition) => registeredTools.push(definition) },
      effect: () => {},
      get: (name) => (name === 'subagents' ? runtime : name === 'agents' ? agents : undefined),
    };

    const native = createDshNativeExecutor(ctx);
    assert.equal(native.isAvailable(), true);
    const detected = detectExecutorsWithHost(native);
    assert.equal(detected[0].id, 'dsh');
    assert.equal(detected[0].available, true);
    assert.equal(detected[0].native, true);

    const dispose = await apply(
      ctx,
      { mode: 'novice', stateDir: join(base, 'state'), repoPath: repo, sandboxMode: 'local' },
      { defineTool: (definition) => definition },
    );
    assert.equal(dispose.config.mode, 'novice');
    const byName = Object.fromEntries(registeredTools.map((definition) => [definition.name, definition]));

    const execs = json(await byName.w2m_team_agent_executors.execute({ action: 'detect' }));
    assert.equal(execs.dshNative, true);
    assert.equal(execs.detected[0].id, 'dsh');

    const guide = json(await byName.w2m_team_agent_status.execute({ action: 'guide' }));
    assert.equal(guide.executor, 'dsh');
    assert.deepEqual(guide.detectedExecutors, ['dsh']);
    assert.equal(guide.next.kind, 'quickstart');

    const quick = json(await byName.w2m_team_agent_chat.execute({ action: 'quickstart', repo_path: repo, sop_id: 'bugfix' }));
    assert.equal(quick.ok, true);
    assert.equal(quick.executor, 'dsh');
    assert.equal(quick.executorAvailable, true);
    assert.equal(quick.next.kind, 'send');

    const sent = json(
      await byName.w2m_team_agent_chat.execute(
        { action: 'send', session_id: quick.session.id, text: '/sop bugfix fix crash' },
        { agent: parent, signal: new AbortController().signal },
      ),
    );
    assert.equal(sent.ok, true);
    assert.equal(sent.run.status, 'succeeded');
    assert.equal(sent.run.executor, 'dsh');
    assert.equal(sent.run.roleSnapshots.planner.executor, 'dsh');
    assert.equal(calls.length, 4);
    for (const spec of calls) {
      assert.equal(spec.provider, 'spawn');
      assert.equal(spec.parent, parent);
      assert.equal(spec.cwd, repo);
      assert.equal(spec.delivery, 'caller');
      assert.equal(spec.prompt[0].type, 'text');
      assert.ok(spec.prompt[0].text.length > 20);
      assert.match(spec.label, /^TeamAgent /);
    }
    assert.match(calls[0].prompt[0].text, /You are the planning role/);

    const commands = [];
    ctx.inject = (deps, callback) => {
      if (deps.includes('commands')) {
        callback({ commands: { register: (definition) => { commands.push(definition); return () => {}; } } });
      }
    };
    const disposeWithCommands = await apply(
      ctx,
      { mode: 'novice', stateDir: join(base, 'state-cmd'), repoPath: repo, sandboxMode: 'local' },
      { defineTool: (definition) => definition },
    );
    assert.equal(disposeWithCommands.mounted, true);
    const sopCommand = commands.find((definition) => definition.name === TEAM_AGENT_COMMAND_NAME);
    assert.ok(sopCommand, 'the DSH host /sop command must be registered');
    const commandResult = await sopCommand.handler({
      agent: parent,
      rawInput: ' bugfix fix crash again',
      signal: new AbortController().signal,
    });
    assert.equal(commandResult.kind, 'success');
    assert.match(commandResult.text, /SOP bugfix@v1 已完成/);
    assert.equal(calls.length, 8, 'the /sop command drives the same in-process DSH executor');
    assert.equal(calls[4].parent, parent);
  });

  it('DSH native executor stays inert outside a host and fails with an explicit detail', async () => {
    const native = createDshNativeExecutor({ get: () => undefined });
    assert.equal(native.isAvailable(), false);
    const result = await native.run({
      role: { id: 'planner' },
      prompt: 'write plan.md',
      workspace: { node: 'local', mountPath: process.cwd() },
    });
    assert.equal(result.ok, false);
    assert.equal(result.executor, 'dsh');
    assert.match(result.detail, /DSH 内置执行器不可用/);
    assert.equal(detectExecutorsWithHost(native).some((item) => item.native === true), false);
  });

  it('schedule, insights and delivery tools round-trip through the service', async () => {
    const requests = [];
    const httpJson = async ({ method, url, body }) => {
      requests.push({ method, url });
      if (method === 'GET') return { ok: true, status: 200, json: [] };
      return { ok: true, status: 200, json: { number: 7, state: 'open', html_url: 'https://github.com/acme/app/pull/7', title: body?.title ?? 'x' } };
    };
    const { byName } = makeTools({ httpJson });
    const template = json(
      await byName.w2m_team_agent_schedule.execute({
        action: 'template_save',
        name: 'Daily audit',
        sop_id: 'bugfix',
        prompt: 'Audit {{repo}}',
        template_params: [{ name: 'repo', required: true }],
        cron: '0 3 * * *',
      }),
    );
    assert.equal(template.ok, true);
    const rendered = json(await byName.w2m_team_agent_schedule.execute({ action: 'template_render', id: template.template.id, params: { repo: 'w2m' } }));
    assert.equal(rendered.prompt, 'Audit w2m');
    const job = json(await byName.w2m_team_agent_schedule.execute({ action: 'create', name: 'Daily audit', cron: '0 3 * * *', template_id: template.template.id, params: { repo: 'w2m' }, max_queued: 2 }));
    assert.equal(job.ok, true);
    assert.equal(job.job.maxQueued, 2);
    const listed = json(await byName.w2m_team_agent_schedule.execute({ action: 'list' }));
    assert.equal(listed.jobs.length, 1);

    const started = json(await byName.w2m_team_agent_run.execute({ action: 'start', sop_id: 'bugfix', prompt: 'Fix crash' }));
    assert.equal(started.run.status, 'succeeded');
    const insights = json(await byName.w2m_team_agent_insights.execute({}));
    assert.equal(insights.ok, true);
    assert.equal(insights.totals.runs, 1);
    const html = json(await byName.w2m_team_agent_insights.execute({ action: 'export', format: 'html' }));
    assert.equal(html.format, 'html');
    assert.match(html.html, /<svg/);

    const requirement = json(
      await byName.w2m_team_agent_delivery.execute({
        action: 'requirement_create',
        title: 'Fix crash',
        sop_id: 'bugfix',
        remote: 'https://github.com/acme/app.git',
      }),
    );
    assert.equal(requirement.ok, true);
    const tracked = json(
      await byName.w2m_team_agent_delivery.execute({
        action: 'pull_track',
        requirement_id: requirement.requirement.id,
        head: 'teamagent/fix',
        base: 'main',
        title: 'Fix crash',
      }),
    );
    assert.equal(tracked.ok, true);
    assert.equal(tracked.delivery.number, 7);
    assert.ok(requests.some((request) => request.method === 'POST' && request.url.endsWith('/pulls')));
    const agentMerge = json(
      await byName.w2m_team_agent_delivery.execute({
        action: 'branch_merge',
        requirement_id: requirement.requirement.id,
        head: 'teamagent/fix',
        base: 'main',
        actor: 'agent:scheduler',
      }),
    );
    assert.equal(agentMerge.ok, false);
    assert.equal(agentMerge.code, 'TEAM_AGENT_PROTECTED_BRANCH');
    const bad = json(await byName.w2m_team_agent_delivery.execute({ action: 'pull_track', requirement_id: 'missing', head: 'x' }));
    assert.equal(bad.ok, false);
    const unknown = json(await byName.w2m_team_agent_delivery.execute({ action: 'nonsense' }));
    assert.equal(unknown.ok, true, 'unknown delivery actions fall back to requirement_list');
  });

  it('reports a structured failure when a tool throws', async () => {
    const { byName } = makeTools();
    const original = byName.w2m_team_agent_status.execute;
    assert.equal(typeof original, 'function');
    const broken = buildTools({
      service: { dispatch: async () => { throw new Error('boom'); } },
      defineTool: (definition) => definition,
    });
    const result = json(await broken.find((definition) => definition.name === 'w2m_team_agent_status').execute({}));
    assert.equal(result.ok, false);
    assert.equal(result.code, 'TEAM_AGENT_INPUT_INVALID');
    assert.match(result.detail, /boom/);
  });
});

describe('LoopForge Local CLI', () => {
  it('local install writes the /start-devflow host files and team-agent.json', () => {
    const target = mkdtempSync(join(tmpdir(), 'w2m-teamagent-cli-'));
    const result = spawnSync(
      process.execPath,
      [join(ROOT, 'bin/w2m-team-agent.mjs'), 'local', 'install', '--target', target],
      { encoding: 'utf8' },
    );
    assert.equal(result.status, 0, result.stderr);
    const payload = json(result.stdout);
    assert.equal(payload.ok, true);
    assert.deepEqual(payload.hosts, ['claude', 'codex', 'cursor', 'codebuddy', 'pi', 'dsh', 'hermes']);
    for (const file of [
      '.claude/commands/start-devflow.md',
      '.codex/prompts/start-devflow.md',
      '.cursor/commands/start-devflow.md',
      '.codebuddy/commands/start-devflow.md',
      '.pi/commands/start-devflow.md',
      '.dsh/skills/start-devflow/SKILL.md',
      '.hermes/skills/start-devflow/SKILL.md',
      '.team-agent/team-agent.json',
    ]) {
      assert.ok(existsSync(join(target, file)), `${file} should be written`);
    }
    const body = readFileSync(join(target, '.claude/commands/start-devflow.md'), 'utf8');
    assert.match(body, /\/start-devflow/);
    const config = json(readFileSync(join(target, '.team-agent/team-agent.json'), 'utf8'));
    assert.equal(config.schema, 'w2m.team-agent/1');
    assert.equal(config.trigger, '/start-devflow');
    assert.equal(config.defaultSop, 'backend');
    assert.equal(config.mode, 'novice');
    assert.equal(config.repoPath, target);
    const bad = spawnSync(process.execPath, [join(ROOT, 'bin/w2m-team-agent.mjs'), 'local', 'install', '--target', target, '--hosts', 'nope'], { encoding: 'utf8' });
    assert.equal(json(bad.stdout).ok, false);
  });

  it('quickstart command creates a novice chat session and prints the 3-step guide', () => {
    const target = mkdtempSync(join(tmpdir(), 'w2m-teamagent-quickstart-'));
    const stateDir = join(target, 'state');
    const result = spawnSync(
      process.execPath,
      [join(ROOT, 'bin/w2m-team-agent.mjs'), 'quickstart', '--repo', target, '--state-dir', stateDir, '--sop', 'bugfix', '--executor', 'codex'],
      { encoding: 'utf8' },
    );
    assert.equal(result.status, 0, result.stderr);
    const payload = json(result.stdout);
    assert.equal(payload.ok, true);
    assert.equal(payload.mode, 'novice');
    assert.equal(payload.executor, 'codex');
    assert.equal(payload.session.permissionMode, 'confirm');
    assert.equal(payload.session.repoPath, resolve(target));
    assert.equal(payload.steps.length, 3);
    assert.match(payload.welcome, /\/sop bugfix/);

    const status = spawnSync(process.execPath, [join(ROOT, 'bin/w2m-team-agent.mjs'), 'status', '--state-dir', stateDir], { encoding: 'utf8' });
    assert.equal(status.status, 0, status.stderr);
    const statusPayload = json(status.stdout);
    assert.equal(statusPayload.mode, 'novice');
    assert.equal(statusPayload.counts.chats, 1);

    const bad = spawnSync(process.execPath, [join(ROOT, 'bin/w2m-team-agent.mjs'), 'quickstart', '--repo', join(target, 'missing')], { encoding: 'utf8' });
    assert.equal(bad.status, 1);
    assert.equal(json(bad.stdout).ok, false);
    assert.equal(json(bad.stdout).code, 'TEAM_AGENT_INPUT_INVALID');
  });

  it('status command runs against a state dir and prints the schema', () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'w2m-teamagent-status-'));
    const result = spawnSync(process.execPath, [join(ROOT, 'bin/w2m-team-agent.mjs'), 'status', '--state-dir', stateDir], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    const payload = json(result.stdout);
    assert.equal(payload.ok, true);
    assert.equal(payload.schema, 'w2m.team-agent/1');
    assert.equal(payload.counts.roles, 7);
  });
});

describe('dsh-team-agent novice floating-window routes', () => {
  function routeContext() {
    const routes = new Map();
    return {
      routes,
      ctx: {
        tools: { register() {} },
        inject(deps, callback) {
          if (deps.includes('connection')) callback({ connection: { fetch: { register: (route) => routes.set(route.path, route) } } });
        },
      },
    };
  }

  it('registers health, guide and quickstart routes only through the connection service', async () => {
    const calls = [];
    const service = {
      async dispatch(action, payload) {
        calls.push({ action, payload });
        if (action === 'guide') return { ok: true, mode: 'novice', next: { step: 1, kind: 'quickstart' } };
        return { ok: true, session: { id: 's-1' }, next: { step: 2, kind: 'send', sessionId: 's-1' }, executorAvailable: true, welcome: 'ok' };
      },
    };
    const { ctx, routes } = routeContext();
    await apply(ctx, { mode: 'novice', sandboxMode: 'local', permissionMode: 'confirm' }, { defineTool: (definition) => definition, service });
    assert.deepEqual([...routes.keys()], [TEAM_AGENT_HEALTH_PATH, TEAM_AGENT_GUIDE_PATH, TEAM_AGENT_QUICKSTART_PATH]);

    const health = await routes.get(TEAM_AGENT_HEALTH_PATH).fetch(new Request('http://host/api/w2m/team-agent/health'));
    assert.equal(health.status, 200);
    assert.equal(health.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await health.json(), {
      ok: true,
      row: 'dsh-team-agent',
      mounted: true,
      mode: 'novice',
      sandbox_mode: 'local',
      permission_mode: 'confirm',
      novice: true,
    });

    const guide = await routes.get(TEAM_AGENT_GUIDE_PATH).fetch(new Request('http://host/api/w2m/team-agent/guide'));
    assert.equal(guide.status, 200);
    assert.equal((await guide.json()).next.kind, 'quickstart');
    assert.deepEqual(calls[0], { action: 'guide', payload: {} });

    const quickstart = await routes.get(TEAM_AGENT_QUICKSTART_PATH).fetch(new Request('http://host/api/w2m/team-agent/quickstart', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sop_id: 'bugfix' }),
    }));
    assert.equal(quickstart.status, 200);
    assert.equal((await quickstart.json()).session.id, 's-1');
    assert.deepEqual(calls[1], { action: 'chat.quickstart', payload: { actor: 'w2m-ui', sopId: 'bugfix' } });

    const bad = await routes.get(TEAM_AGENT_QUICKSTART_PATH).fetch(new Request('http://host/api/w2m/team-agent/quickstart', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{bad',
    }));
    assert.equal(bad.status, 400);
    assert.equal((await bad.json()).code, 'BAD_REQUEST');
  });

  it('reports novice=false for an advanced row and mounts no routes without connection', async () => {
    const { ctx, routes } = routeContext();
    await apply(ctx, { mode: 'advanced' }, { defineTool: (definition) => definition, service: { dispatch: async () => ({ ok: true }) } });
    const health = await routes.get(TEAM_AGENT_HEALTH_PATH).fetch(new Request('http://host/api/w2m/team-agent/health'));
    assert.equal((await health.json()).novice, false);

    const effects = [];
    const bare = { tools: { register() {} }, effect(setup) { effects.push(setup); } };
    await apply(bare, { mode: 'novice' }, { defineTool: (definition) => definition, service: { dispatch: async () => ({ ok: true }) } });
    assert.equal(effects.length, 1, 'no extra effect is registered for absent connection routes');
  });

  it('parses and runs the host /sop command, reusing an available chat session', async () => {
    assert.deepEqual(parseSopCommandInput(' backend 修复登录问题'), { ok: true, sopId: 'backend', prompt: '修复登录问题' });
    assert.deepEqual(parseSopCommandInput(' 修复登录问题'), { ok: true, sopId: 'backend', prompt: '修复登录问题' });
    assert.equal(parseSopCommandInput('').ok, false);
    assert.match(parseSopCommandInput('').detail, /用法/);
    assert.equal(parseSopCommandInput(' backend').ok, false);
    assert.match(parseSopCommandInput(' backend').detail, /缺少需求/);

    const calls = [];
    const service = {
      async dispatch(action, payload = {}) {
        calls.push({ action, payload });
        if (action === 'sop.get') return { ok: true };
        if (action === 'chat.list') return { ok: true, sessions: [{ id: 'chat-old', executor: 'dsh' }] };
        if (action === 'executors') return { ok: true, detected: ['dsh'] };
        if (action === 'chat.send') return { ok: true, run: { id: 'run-1', status: 'waiting_gate' }, reply: '等待人工门' };
        return { ok: true };
      },
    };
    const result = await executeTeamAgentSopCommand(service, ' backend 修复登录问题');
    assert.equal(result.kind, 'success');
    assert.match(result.text, /等待人工门/);
    assert.match(result.text, /run-1/);
    assert.equal(calls.some((call) => call.action === 'chat.quickstart'), false, 'an available existing session is reused');
    assert.deepEqual(calls.find((call) => call.action === 'chat.send').payload, {
      sessionId: 'chat-old',
      text: '/sop backend 修复登录问题',
      author: '你',
      actor: 'dsh-command',
    });

    const invalid = await executeTeamAgentSopCommand(service, '');
    assert.equal(invalid.kind, 'error');
    assert.match(invalid.text, /用法/);
    const missing = await executeTeamAgentSopCommand({ dispatch: async () => ({ ok: false, code: 'TEAM_AGENT_NOT_FOUND', detail: 'missing' }) }, ' nope 修一下');
    assert.equal(missing.kind, 'error');
    assert.match(missing.text, /未找到或尚未发布/);
  });

  it('registers /sop in the commands service and ignores hosts without it', async () => {
    const registered = [];
    const service = {
      async dispatch(action) {
        if (action === 'sop.get') return { ok: true };
        if (action === 'chat.list') return { ok: true, sessions: [] };
        if (action === 'executors') return { ok: true, detected: ['dsh'] };
        if (action === 'chat.quickstart') return { ok: true, session: { id: 'chat-new', executor: 'dsh' } };
        if (action === 'chat.send') return { ok: true, run: { id: 'run-2', status: 'succeeded' }, reply: 'SOP backend@v1 已完成。' };
        return { ok: true };
      },
    };
    const ctx = {
      tools: { register() {} },
      logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
      effect() {},
      inject(deps, callback) {
        if (deps.includes('commands')) {
          callback({
            commands: { register: (definition) => { registered.push(definition); return () => {}; } },
            effect() {},
          });
        }
      },
    };
    await apply(ctx, { mode: 'novice' }, { defineTool: (definition) => definition, service });
    assert.equal(registered.length, 1);
    assert.equal(registered[0].name, 'sop');
    assert.match(registered[0].description, /\/sop backend/);
    assert.equal(typeof registered[0].input?.hint, 'string');
    const result = await registered[0].handler({ rawInput: ' bugfix 修崩溃', signal: new AbortController().signal });
    assert.equal(result.kind, 'success');
    assert.match(result.text, /已完成/);

    const bare = { tools: { register() {} }, effect() {} };
    await apply(bare, { mode: 'novice' }, { defineTool: (definition) => definition, service });
    assert.equal(registered.length, 1, 'a host without commands keeps the tool-only mount');
  });
});
