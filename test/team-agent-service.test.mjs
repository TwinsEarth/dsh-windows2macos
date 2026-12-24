import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TEAM_AGENT_CODE, TEAM_AGENT_SCHEMA } from '../src/plugin/team-agent/shared.mjs';
import { createTeamAgentService } from '../src/plugin/team-agent/service.mjs';

function makeService(overrides = {}) {
  const base = mkdtempSync(join(tmpdir(), 'w2m-teamagent-svc-'));
  const repo = join(base, 'repo');
  mkdirSync(repo);
  writeFileSync(join(repo, 'README.md'), '# demo\n');
  const calls = [];
  const service = createTeamAgentService({
    stateDir: join(base, 'state'),
    now: () => '2026-12-24T10:00:00.000Z',
    sandboxMode: 'local',
    repoPath: repo,
    localRunner: { run: async () => ({ ok: true, exitCode: 0, stdout: 'ok', stderr: '', timedOut: false }) },
    runAgent: async ({ role, workspace }) => {
      calls.push(role.id);
      for (const artifact of role.artifacts ?? []) writeFileSync(join(workspace.mountPath, artifact), `# ${artifact}\nproduced by ${role.id}\n`);
      return { ok: true, exitCode: 0, stdout: 'done', stderr: '', timedOut: false };
    },
    ...overrides,
  });
  return { base, repo, calls, service };
}

test('status reports schema, executors, permission modes and live counts', async () => {
  const { service, repo } = makeService();
  const status = await service.dispatch('status');
  assert.equal(status.ok, true);
  assert.equal(status.schema, TEAM_AGENT_SCHEMA);
  assert.equal(status.repoPath, repo);
  assert.equal(status.executors.length, 10);
  assert.deepEqual(status.permissionModes, ['confirm', 'auto-review', 'full-auto']);
  assert.equal(status.sandbox.resolved, 'local');
  assert.equal(status.counts.roles, 7);
  assert.equal(status.counts.sops, 4);
  assert.equal(status.counts.runs, 0);
  const executors = await service.dispatch('executors');
  assert.equal(executors.executors.length, 10);
});

test('dispatch saves roles and SOPs, validates and publishes versions', async () => {
  const { service } = makeService();
  const saved = await service.dispatch('role.save', {
    id: 'security-reviewer',
    name: 'Security Reviewer',
    prompt: 'Review every diff for injection and secret leakage.',
    executor: 'codex',
    model: 'gpt-5-codex',
    rules: ['Never approve plaintext credentials'],
    skills: ['security-review'],
    mcpTools: ['github'],
    artifacts: ['security.md'],
    gates: [{ kind: 'artifact', path: 'security.md' }],
  });
  assert.equal(saved.ok, true);
  assert.equal(saved.role.version, 1);
  const listedRoles = await service.dispatch('role.list');
  assert.equal(listedRoles.roles.length, 8);

  const draft = await service.dispatch('sop.save', {
    id: 'security-audit',
    name: 'Security audit',
    nodes: [
      { id: 'audit', type: 'agent', role: 'security-reviewer', produces: ['security.md'] },
      { id: 'gate', type: 'human_gate', dependsOn: ['audit'], prompt: 'Approve security.md' },
    ],
    publish: false,
  });
  assert.equal(draft.ok, true);
  assert.equal(draft.sop.version, 1);
  const hidden = await service.dispatch('sop.get', { id: 'security-audit', published: true });
  assert.equal(hidden.ok, false);
  assert.equal(hidden.code, TEAM_AGENT_CODE.SOP_NOT_PUBLISHED);
  const published = await service.dispatch('sop.publish', { id: 'security-audit', version: 1 });
  assert.equal(published.ok, true);
  const loaded = await service.dispatch('sop.get', { id: 'security-audit', published: true });
  assert.equal(loaded.sop.status, 'published');
  const invalid = await service.dispatch('sop.validate', { sop: { id: 'bad', nodes: [{ id: 'a', type: 'preview', onFailure: 'b' }] } });
  assert.equal(invalid.ok, false);
});

test('run.start executes agents up to the human gate; inbox lists it; gate approve finishes and auto-retro runs', async () => {
  const { service, calls } = makeService();
  const started = await service.dispatch('run.start', { sopId: 'product', prompt: 'Add team notifications' });
  assert.equal(started.ok, true);
  assert.equal(started.run.status, 'waiting_gate');
  assert.equal(started.run.nodes.approve.status, 'waiting');
  assert.deepEqual(calls, ['planner', 'implementer', 'reviewer']);

  const inbox = await service.dispatch('inbox');
  assert.equal(inbox.items.length, 1);
  assert.equal(inbox.items[0].kind, 'gate');
  assert.equal(inbox.items[0].nodeId, 'approve');
  assert.ok(inbox.items[0].packet, 'inbox gate carries the decision packet');
  assert.ok(inbox.items[0].packet.artifacts.some((item) => item.path === 'review.md'));
  assert.ok(inbox.items[0].packet.review.excerpt.includes('produced by reviewer'));
  const gateId = inbox.items[0].gateId;
  const packet = await service.dispatch('gate.packet', { gateId });
  assert.equal(packet.ok, true);
  assert.equal(packet.packet.runId, started.run.id);
  assert.match(packet.packet.review.excerpt, /produced by reviewer/);
  const gates = await service.dispatch('gate.list', { status: 'pending' });
  assert.equal(gates.gates.length, 1);
  assert.ok(gates.gates[0].packet);

  const approved = await service.dispatch('gate.decide', { gateId, decision: 'approved', by: 'lead', comment: 'LGTM' });
  assert.equal(approved.ok, true);
  const finished = await service.dispatch('run.get', { runId: started.id });
  assert.equal(finished.run.status, 'succeeded');
  assert.equal(finished.run.gates[gateId].status, 'approved');

  const retro = await service.dispatch('retro.get', { runId: started.id });
  assert.equal(retro.ok, true);
  assert.equal(typeof retro.retro.health, 'number');
  const retros = await service.dispatch('retro.list');
  assert.equal(retros.retros.length, 1);

  const inboxAfter = await service.dispatch('inbox');
  assert.equal(inboxAfter.items.length, 1);
  assert.equal(inboxAfter.items[0].kind, 'run_review');
  const acked = await service.dispatch('inbox.ack', { runId: started.id, by: 'lead' });
  assert.equal(acked.ok, true);
  const inboxFinal = await service.dispatch('inbox');
  assert.equal(inboxFinal.items.length, 0);

  const notifications = await service.dispatch('notifications', { limit: 10 });
  const types = notifications.notifications.map((item) => item.type);
  assert.ok(types.includes('gate'));
  assert.ok(types.includes('run_finished'));
});

test('gate rework sends the run back to the onFailure ancestor with feedback', async () => {
  const { service, calls } = makeService();
  const started = await service.dispatch('run.start', { sopId: 'product', prompt: 'Rework me' });
  const gateId = Object.keys(started.run.gates).find((key) => started.run.gates[key].status === 'pending');
  const reworked = await service.dispatch('gate.decide', { gateId, decision: 'rework', comment: 'Add rollback plan' });
  assert.equal(reworked.ok, true);
  assert.equal(reworked.run.status, 'waiting_gate');
  assert.equal(reworked.run.rollbacks.length, 1);
  const newGate = Object.values(reworked.run.gates).find((gate) => gate.status === 'pending');
  assert.notEqual(newGate.id, gateId);
  assert.match(newGate.prompt, /Add rollback plan/);
  assert.deepEqual(calls, ['planner', 'implementer', 'reviewer', 'implementer', 'reviewer']);
});

test('chat: confirm mode asks, auto-review consults the isolated reviewer, full-auto blocks destructive commands', async () => {
  const { service } = makeService();
  const created = await service.dispatch('chat.create', { title: 'Team room', actor: 'alice' });
  const id = created.session.id;
  assert.equal(created.session.permissionMode, 'confirm');

  const asked = await service.dispatch('chat.send', { sessionId: id, text: 'please fix login bug', actor: 'alice' });
  assert.equal(asked.ok, true);
  assert.equal(asked.pendingApproval.decision, 'ask');

  await service.dispatch('chat.patch', { sessionId: id, patch: { permissionMode: 'auto-review' } });
  const allowed = await service.dispatch('chat.send', { sessionId: id, text: 'edit src/login.mjs', actor: 'alice' });
  assert.equal(allowed.ok, true);
  assert.match(allowed.reply, /Main Bot/);

  const dangerous = await service.dispatch('chat.send', { sessionId: id, text: 'run rm -rf / now', actor: 'alice' });
  assert.equal(dangerous.pendingApproval.decision, 'ask');
  assert.match(dangerous.pendingApproval.reason, /destructive/);

  await service.dispatch('chat.patch', { sessionId: id, patch: { permissionMode: 'full-auto' } });
  const direct = await service.dispatch('chat.send', { sessionId: id, text: 'refactor the module', actor: 'bob' });
  assert.equal(direct.ok, true);
  assert.match(direct.reply, /Main Bot/);
  const blocked = await service.dispatch('chat.send', { sessionId: id, text: 'git push --force', actor: 'bob' });
  assert.equal(blocked.pendingApproval.decision, 'ask');
  const blockedMain = await service.dispatch('chat.send', { sessionId: id, text: 'git push origin main', actor: 'bob' });
  assert.equal(blockedMain.pendingApproval.decision, 'ask');
  const blockedMerge = await service.dispatch('chat.send', { sessionId: id, text: 'gh pr merge 12', actor: 'bob' });
  assert.equal(blockedMerge.pendingApproval.decision, 'ask');
});

test('chat: reviewer override sees only the initiator text and @role is a read-only consult', async () => {
  const seen = [];
  const { service } = makeService({
    reviewer: (input) => {
      seen.push(input);
      return { approved: true, risk: 'reviewed', reason: 'independent reviewer approved' };
    },
  });
  const created = await service.dispatch('chat.create', { actor: 'alice', permissionMode: 'auto-review' });
  const id = created.session.id;
  const ok = await service.dispatch('chat.send', { sessionId: id, text: 'drop table users', actor: 'alice' });
  assert.equal(ok.ok, true);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].actor, 'alice');
  assert.equal(seen[0].text, 'drop table users');

  const consult = await service.dispatch('chat.send', { sessionId: id, text: '@role:reviewer please review the design', actor: 'bob' });
  assert.equal(consult.ok, true);
  assert.match(consult.reply, /只读咨询/);
  const stored = await service.dispatch('chat.get', { sessionId: id });
  assert.ok(stored.session.messages.some((message) => message.kind === 'role' && message.roleId === 'reviewer'));
});

test('chat: /sop dispatches a run, busy sessions queue messages, steer writes to the run feedback', async () => {
  const { service } = makeService();
  const created = await service.dispatch('chat.create', { title: 'SOP room', actor: 'alice' });
  const id = created.session.id;
  const dispatched = await service.dispatch('chat.send', { sessionId: id, text: '/sop product Build billing portal', actor: 'alice' });
  assert.equal(dispatched.ok, true);
  assert.equal(dispatched.run.status, 'waiting_gate');

  // Simulate an in-flight run by marking the active run running again.
  await service.store.write(`runs/${dispatched.run.id}.json`, { ...dispatched.run, status: 'running' });
  const queued = await service.dispatch('chat.send', { sessionId: id, text: 'follow up question', actor: 'bob' });
  assert.equal(queued.queued, true);
  assert.equal(queued.queueLength, 1);

  const steered = await service.dispatch('chat.steer', { sessionId: id, text: 'focus on the API first', actor: 'alice' });
  assert.equal(steered.steered, true);
  const run = await service.dispatch('run.get', { runId: dispatched.run.id });
  assert.equal(run.run.feedback.length, 1);
  assert.match(run.run.feedback[0], /focus on the API first/);
  assert.ok(run.run.events.some((event) => event.type === 'chat.steer'));

  const files = await service.dispatch('chat.files', { sessionId: id });
  assert.ok(Array.isArray(files.files));
});

test('chat sidebar exposes artifacts for preview and source reading', async () => {
  const { service } = makeService();
  const created = await service.dispatch('chat.create', { actor: 'alice', permissionMode: 'full-auto' });
  const id = created.session.id;
  const dispatched = await service.dispatch('chat.send', { sessionId: id, text: '/sop bugfix fix crash on empty config', actor: 'alice' });
  assert.equal(dispatched.ok, true);
  const files = await service.dispatch('chat.files', { sessionId: id });
  assert.ok(files.files.length >= 4);
  const plan = files.files.find((file) => file.path === 'plan.md');
  assert.ok(plan);
  const read = await service.dispatch('chat.file', { sessionId: id, path: 'plan.md' });
  assert.equal(read.ok, true);
  assert.match(read.text, /produced by planner/);
  const missing = await service.dispatch('chat.file', { sessionId: id, path: 'nope.md' });
  assert.equal(missing.ok, false);
});

test('insights ledger and exports produce HTML and SVG reports', async () => {
  const { service } = makeService();
  const started = await service.dispatch('run.start', { sopId: 'bugfix', prompt: 'Fix typo' });
  assert.equal(started.run.status, 'succeeded');
  const ledger = await service.dispatch('insights.ledger');
  assert.equal(ledger.ok, true);
  assert.equal(ledger.entries.length, 1);
  const insights = await service.dispatch('insights');
  assert.equal(insights.totals.runs, 1);
  assert.equal(insights.bySop[0].sopId, 'bugfix');
  assert.equal(insights.metrics.successRate, 1);
  const html = await service.dispatch('insights.export', { format: 'html' });
  assert.equal(html.ok, true);
  assert.match(html.html, /TeamAgent 洞察与成本报告/);
  assert.match(html.html, /<svg/);
  const svg = await service.dispatch('insights.export', { format: 'svg' });
  assert.equal(svg.ok, true);
  assert.match(svg.svg, /^<svg xmlns="http:\/\/www.w3.org\/2000\/svg"/);
  assert.match(svg.svg, /bugfix/);
});

test('schedule templates: save, version, render params, and a job fires the rendered SOP on tick', async () => {
  const { service } = makeService();
  const template = await service.dispatch('schedule.template.save', {
    name: 'Nightly dependency audit',
    description: 'Scan dependencies and file fixes',
    sopId: 'bugfix',
    promptTemplate: 'Audit {{repo}} dependencies and fix {{issue}}',
    params: [
      { name: 'repo', required: true },
      { name: 'issue', required: false, default: 'outdated packages' },
    ],
    cron: '0 2 * * *',
    tags: ['security'],
  });
  assert.equal(template.ok, true);
  assert.equal(template.template.id, 'nightly-dependency-audit');
  assert.equal(template.template.version, 1);
  const rendered = await service.dispatch('schedule.template.render', { id: template.template.id, params: { repo: 'w2m' } });
  assert.equal(rendered.ok, true);
  assert.equal(rendered.prompt, 'Audit w2m dependencies and fix outdated packages');
  const missing = await service.dispatch('schedule.template.render', { id: template.template.id, params: {} });
  assert.equal(missing.ok, false);
  const v2 = await service.dispatch('schedule.template.save', { ...template.template, description: 'v2' });
  assert.equal(v2.template.version, 2);

  const job = await service.dispatch('schedule.create', { name: 'Nightly audit', cron: '0 2 * * *', templateId: template.template.id, params: { repo: 'w2m' } });
  assert.equal(job.ok, true);
  const seed = new Date('2026-12-24T10:00:00.000Z');
  const expectedNext = new Date(seed.getTime());
  expectedNext.setSeconds(0, 0);
  do {
    expectedNext.setMinutes(expectedNext.getMinutes() + 1);
  } while (expectedNext.getHours() !== 2 || expectedNext.getMinutes() !== 0);
  assert.equal(job.job.nextRunAt, expectedNext.toISOString());
  const before = await service.dispatch('schedule.tick', { at: new Date(expectedNext.getTime() - 60_000).toISOString() });
  assert.equal(before.fired.length, 0);
  const fired = await service.dispatch('schedule.tick', { at: expectedNext.toISOString() });
  assert.equal(fired.ok, true);
  assert.equal(fired.fired.length, 1);
  const run = await service.dispatch('run.get', { runId: fired.fired[0].runId });
  assert.equal(run.run.prompt, 'Audit w2m dependencies and fix outdated packages');
  assert.equal(run.run.status, 'succeeded');
  const jobs = await service.dispatch('schedule.list');
  assert.equal(jobs.jobs[0].runIds.length, 1);
  const removed = await service.dispatch('schedule.delete', { id: job.job.id });
  assert.equal(removed.ok, true);
});

test('delivery: requirement → SOP run → PR created, refreshed and merged', async () => {
  const requests = [];
  const httpJson = async ({ method, url, body }) => {
    requests.push({ method, url, body });
    if (method === 'GET' && url.includes('/pulls?')) return { ok: true, status: 200, json: [] };
    if (method === 'POST' && url.endsWith('/pulls')) return { ok: true, status: 201, json: { number: 12, state: 'open', html_url: 'https://github.com/acme/app/pull/12', title: body.title } };
    if (method === 'GET' && url.includes('/pulls?state=all')) return { ok: true, status: 200, json: [] };
    return { ok: true, status: 200, json: { number: 12, state: 'open', html_url: 'https://github.com/acme/app/pull/12', title: 'Fix' } };
  };
  const { service } = makeService({ httpJson, token: 'test-token' });
  const created = await service.dispatch('delivery.requirement.create', {
    title: 'Fix checkout crash',
    description: 'Crash when cart is empty',
    sopId: 'bugfix',
    remote: 'https://github.com/acme/app.git',
  });
  assert.equal(created.ok, true);
  assert.equal(created.requirement.remote.provider, 'github');
  const started = await service.dispatch('delivery.requirement.start', { id: created.requirement.id });
  assert.equal(started.ok, true);
  assert.equal(started.run.status, 'succeeded');

  const tracked = await service.dispatch('delivery.pull.track', { requirementId: created.requirement.id, head: 'teamagent/fix', base: 'main', title: 'Fix checkout crash' });
  assert.equal(tracked.ok, true);
  assert.equal(tracked.exists, true);
  assert.equal(tracked.delivery.number, 12);
  assert.ok(requests.some((request) => request.method === 'POST' && request.url.endsWith('/repos/acme/app/pulls')));
  assert.equal(requests[0].headers, undefined);

  const blocked = await service.dispatch('delivery.branch.merge', { requirementId: created.requirement.id, head: 'teamagent/fix', base: 'main', title: 'Fix checkout crash', actor: 'agent:scheduler' });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, TEAM_AGENT_CODE.PROTECTED_BRANCH);
  const autonomous = await service.dispatch('delivery.branch.merge', { requirementId: created.requirement.id, head: 'teamagent/fix', base: 'main', title: 'Fix checkout crash', autonomous: true });
  assert.equal(autonomous.ok, false);
  assert.equal(autonomous.code, TEAM_AGENT_CODE.PROTECTED_BRANCH);
  assert.equal(requests.some((request) => request.method === 'PUT' && request.url.endsWith('/pulls/12/merge')), false);
  const merged = await service.dispatch('delivery.branch.merge', { requirementId: created.requirement.id, head: 'teamagent/fix', base: 'main', title: 'Fix checkout crash' });
  assert.equal(merged.ok, true);
  assert.equal(merged.merged, true);
  assert.ok(requests.some((request) => request.method === 'PUT' && request.url.endsWith('/pulls/12/merge')));
  const req = await service.dispatch('delivery.requirement.get', { id: created.requirement.id });
  assert.equal(req.requirement.status, 'delivered');
});

test('delivery: tracker failures surface and parseRemote rejects unknown hosts', async () => {
  const { service } = makeService({ httpJson: async () => ({ ok: false, status: 500 }) });
  const bad = await service.dispatch('delivery.requirement.create', { title: 'x', remote: 'https://example.com/a/b' });
  assert.equal(bad.ok, false);
  assert.equal(bad.code, TEAM_AGENT_CODE.DELIVERY_INVALID);
  const created = await service.dispatch('delivery.requirement.create', { title: 'x', sopId: 'bugfix', remote: 'git@gitee.com:team/app.git' });
  assert.equal(created.requirement.remote.provider, 'gitee');
  const tracked = await service.dispatch('delivery.pull.track', { requirementId: created.requirement.id, head: 'feat/x' });
  assert.equal(tracked.ok, false);
  assert.equal(tracked.code, TEAM_AGENT_CODE.TRACKER_FAILED);
});

test('projects and members enforce role ordering', async () => {
  const { service } = makeService();
  const created = await service.dispatch('project.create', { name: 'W2M', description: 'Plugin project' });
  assert.equal(created.ok, true);
  const projectId = created.project.id;
  const viewer = await service.dispatch('member.add', { projectId, name: 'carol', role: 'viewer' });
  assert.equal(viewer.ok, true);
  assert.equal(viewer.members.length, 1);
  const denied = service.canMember('carol', projectId, 'developer');
  assert.equal(denied.ok, true);
  assert.equal(denied.allowed, false);
  await service.dispatch('member.add', { projectId, name: 'dave', role: 'maintainer' });
  assert.equal(service.canMember('dave', projectId, 'developer').allowed, true);
  const stranger = service.canMember('eve', projectId, 'viewer');
  assert.equal(stranger.ok, false);
  const projects = await service.dispatch('project.list');
  assert.equal(projects.projects.length, 1);
  const members = await service.dispatch('member.list', { projectId });
  assert.equal(members.members.length, 2);
  const bad = await service.dispatch('member.add', { projectId, name: 'x', role: 'admin' });
  assert.equal(bad.ok, false);
});

test('rsi: failed run produces a retrospective whose prescription can be applied to the SOP', async () => {
  const { service } = makeService({ localRunner: { run: async () => ({ ok: false, exitCode: 1, stdout: '', stderr: 'boom', timedOut: false }) } });
  const saved = await service.dispatch('sop.save', {
    id: 'flaky-flow',
    name: 'Flaky flow',
    nodes: [
      { id: 'plan', type: 'agent', role: 'planner', produces: ['plan.md'] },
      { id: 'build', type: 'agent', role: 'implementer', produces: ['implementation.md'] },
      { id: 'verify', type: 'script', dependsOn: ['build'], script: 'exit 1' },
    ],
  });
  assert.equal(saved.ok, true);
  const started = await service.dispatch('run.start', { sopId: 'flaky-flow', prompt: 'Trigger a failing script' });
  assert.equal(started.run.status, 'failed');
  const retro = await service.dispatch('retro.get', { runId: started.id });
  assert.equal(retro.ok, true);
  assert.ok(retro.retro.health < 100);
  assert.ok(retro.retro.prescriptions.length >= 1);
  const prescription = retro.retro.prescriptions.find((item) => item.kind === 'sop' && item.action === 'add_rollback');
  assert.ok(prescription, 'expected an add_rollback prescription for the unguarded script failure');
  const applied = await service.dispatch('retro.apply', { runId: started.id, prescriptionId: prescription.id });
  assert.equal(applied.ok, true);
  assert.equal(applied.version, 2);
  const sop = await service.dispatch('sop.get', { id: 'flaky-flow' });
  assert.equal(sop.sop.nodes.find((node) => node.id === 'verify').onFailure, 'build');
  const again = await service.dispatch('retro.apply', { runId: started.id, prescriptionId: prescription.id });
  assert.equal(again.alreadyApplied, true);
});

test('chat.promote freezes the roles consulted in chat into a draft SOP with a human gate', async () => {
  const { service } = makeService();
  const created = await service.dispatch('chat.create', { title: 'Research room', actor: 'alice' });
  const id = created.session.id;
  const empty = await service.dispatch('chat.promote', { sessionId: id });
  assert.equal(empty.ok, false);
  assert.equal(empty.code, TEAM_AGENT_CODE.CHAT_INVALID);

  await service.dispatch('chat.send', { sessionId: id, text: '@role:researcher inspect the parser', actor: 'alice' });
  await service.dispatch('chat.send', { sessionId: id, text: '@role:architect check module boundaries', actor: 'alice' });
  const promoted = await service.dispatch('chat.promote', { sessionId: id, sopId: 'research-flow', name: 'Research flow', actor: 'alice' });
  assert.equal(promoted.ok, true);
  assert.equal(promoted.draft, true);
  assert.equal(promoted.sop.id, 'research-flow');
  assert.equal(promoted.sop.status, 'draft');
  assert.deepEqual(promoted.roles, ['researcher', 'architect']);
  assert.deepEqual(promoted.sop.nodes.map((node) => node.id), ['researcher', 'architect', 'approve']);
  assert.equal(promoted.sop.nodes[0].type, 'agent');
  assert.equal(promoted.sop.nodes[0].role, 'researcher');
  assert.deepEqual(promoted.sop.nodes[0].produces, ['research.md']);
  assert.equal(promoted.sop.nodes[1].onFailure, 'researcher');
  assert.equal(promoted.sop.nodes[2].type, 'human_gate');
  assert.equal(promoted.sop.nodes[2].onFailure, 'architect');
  assert.match(promoted.sop.nodes[2].prompt, /测试\/校验退出码|拍板/);
  assert.equal(promoted.session.promotedSopId, 'research-flow');

  const notPublished = await service.dispatch('run.start', { sopId: 'research-flow', prompt: 'go' });
  assert.equal(notPublished.ok, false);
  assert.equal(notPublished.code, TEAM_AGENT_CODE.SOP_NOT_PUBLISHED);
  await service.dispatch('sop.publish', { id: 'research-flow', version: 1 });
  const started = await service.dispatch('run.start', { sopId: 'research-flow', prompt: 'go' });
  assert.equal(started.ok, true);
  assert.equal(started.run.status, 'waiting_gate');
  const plan = await service.dispatch('gate.packet', { gateId: Object.keys(started.run.gates).find((key) => started.run.gates[key].status === 'pending') });
  assert.equal(plan.ok, true);
  assert.ok(plan.packet.artifacts.some((item) => item.path === 'research.md'));
  assert.ok(plan.packet.artifacts.some((item) => item.path === 'architecture.md'));
});

test('schedule tick dedupes in-flight runs and backs off quietly at the queue watermark', async () => {
  const { service } = makeService();
  const job = await service.dispatch('schedule.create', { name: 'Product heartbeat', cron: '* * * * *', sopId: 'product', prompt: 'Review roadmap', maxQueued: 2 });
  assert.equal(job.ok, true);
  assert.equal(job.job.maxQueued, 2);
  const firstAt = job.job.nextRunAt;
  assert.ok(firstAt);
  const first = await service.dispatch('schedule.tick', { at: firstAt });
  assert.equal(first.ok, true);
  assert.equal(first.fired.length, 1);
  assert.equal(first.fired[0].status, 'waiting_gate');
  assert.equal(first.skipped.length, 0);

  const afterFirst = await service.dispatch('schedule.list');
  const persisted1 = afterFirst.jobs.find((item) => item.id === job.job.id);
  const nextAt = persisted1.nextRunAt;
  assert.ok(nextAt > firstAt);
  assert.equal(persisted1.runIds.length, 1);

  const second = await service.dispatch('schedule.tick', { at: nextAt });
  assert.equal(second.ok, true);
  assert.equal(second.fired.length, 0);
  assert.equal(second.skipped.length, 1);
  assert.equal(second.skipped[0].jobId, job.job.id);
  assert.equal(second.skipped[0].reason, 'duplicate_in_flight');
  assert.equal(typeof second.skipped[0].activeRunId, 'string');
  const afterSecond = await service.dispatch('schedule.list');
  const persisted2 = afterSecond.jobs.find((item) => item.id === job.job.id);
  assert.equal(persisted2.runIds.length, 1, 'a skipped duplicate never starts another run');
  assert.equal(persisted2.lastSkipReason, 'duplicate_in_flight');
  assert.equal(persisted2.lastError, null);
  assert.ok(persisted2.nextRunAt > nextAt, 'nextRunAt still advances so it never refires the same minute');

  const other = await service.dispatch('schedule.create', { name: 'Bug sweep', cron: '* * * * *', sopId: 'bugfix', prompt: 'Fix flaky test', maxQueued: 1 });
  assert.equal(other.ok, true);
  const water = await service.dispatch('schedule.tick', { at: other.job.nextRunAt });
  assert.equal(water.ok, true);
  assert.equal(water.fired.length, 0);
  assert.equal(water.skipped.length, 1);
  assert.equal(water.skipped[0].jobId, other.job.id);
  assert.equal(water.skipped[0].reason, 'queue_watermark');
  assert.equal(water.skipped[0].activeRuns, 1);
  assert.equal(water.skipped[0].pendingGates, 1);
  assert.equal(water.skipped[0].maxQueued, 1);

  const invalid = await service.dispatch('schedule.create', { name: 'Bad watermark', cron: '* * * * *', sopId: 'bugfix', prompt: 'x', maxQueued: 0 });
  assert.equal(invalid.ok, false);
  assert.equal(invalid.code, TEAM_AGENT_CODE.SCHEDULE_INVALID);
});

test('unknown dispatch actions return a structured failure instead of throwing', async () => {
  const { service } = makeService();
  const result = await service.dispatch('does.not.exist', {});
  assert.equal(result.ok, false);
  assert.equal(result.code, TEAM_AGENT_CODE.INPUT_INVALID);
  const badMode = await service.dispatch('chat.create', { permissionMode: 'yolo' });
  assert.equal(badMode.ok, false);
});
