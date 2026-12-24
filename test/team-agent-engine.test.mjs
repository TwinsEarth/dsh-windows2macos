/**
 * TeamAgent run engine: SOP execution over a local sandbox with an injected agent runner.
 *
 * Covers the five node types (agent, script, human_gate, sub_sop, preview), artifact gates,
 * failure rollback to an upstream node, the rollback limit, human-gate approve / rework / reject,
 * pause / resume / takeover / cancel and the hooks that feed notifications and RSI retrospectives.
 * No coding CLI is spawned and no container is created.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { TEAM_AGENT_CODE, createJsonStore } from '../src/plugin/team-agent/shared.mjs';
import { createRoleRepository, REDLINE_FIRST_LINE } from '../src/plugin/team-agent/roles.mjs';
import { createSopRepository } from '../src/plugin/team-agent/sop.mjs';
import { createSandboxManager } from '../src/plugin/team-agent/sandbox.mjs';
import { createRunEngine, summarizeRun } from '../src/plugin/team-agent/engine.mjs';

const NOW = () => '2026-12-24T10:00:00.000Z';

function makeHarness(options = {}) {
  const base = mkdtempSync(join(tmpdir(), 'w2m-ta-engine-'));
  const repo = join(base, 'repo');
  mkdirSync(repo, { recursive: true });
  writeFileSync(join(repo, 'README.md'), '# demo\n');
  const store = createJsonStore(join(base, 'state'));
  const roleRepo = createRoleRepository({ store, now: NOW });
  const sopRepo = createSopRepository({ store, now: NOW });
  const localCalls = [];
  const localRunner = {
    run: async (spec) => {
      localCalls.push(spec);
      if (options.localRun) return options.localRun(spec);
      return { ok: true, exitCode: 0, stdout: 'ok', stderr: '', timedOut: false };
    },
  };
  const sandboxManager = createSandboxManager({ mode: 'local', localRunner, now: NOW });
  const hooks = {
    gates: [],
    finished: [],
    onGateRequested: (gate, run, node) => hooks.gates.push({ gate, runId: run.id, nodeId: node.id }),
    onRunFinished: (run) => hooks.finished.push(run.id),
  };
  const engine = createRunEngine({
    store,
    sopRepo,
    roleRepo,
    sandboxManager,
    now: NOW,
    repoPath: repo,
    hooks,
    maxRollbacks: options.maxRollbacks ?? 5,
    runAgent: options.runAgent,
  });
  const cleanup = () => rmSync(base, { recursive: true, force: true });
  return { base, repo, store, roleRepo, sopRepo, sandboxManager, engine, hooks, localCalls, cleanup };
}

/** An agent runner that writes every artifact the role declares, with PASS for review gates. */
function passingAgent(log = []) {
  return async ({ role, prompt, workspace }) => {
    log.push({ role: role.id, prompt });
    for (const artifact of role.artifacts ?? []) {
      writeFileSync(join(workspace.mountPath, artifact), `# ${artifact}\n\nPASS\n`);
    }
    return { ok: true, exitCode: 0, stdout: `done by ${role.id}`, stderr: '', timedOut: false };
  };
}

describe('TeamAgent engine: agent nodes, artifacts and events', () => {
  it('runs the bugfix SOP end-to-end with all four agent nodes and snapshots every artifact', async () => {
    const log = [];
    const h = makeHarness({ runAgent: passingAgent(log) });
    try {
      const created = await h.engine.createRun({ sopId: 'bugfix', prompt: 'fix the login bug', actor: 'alice' });
      assert.equal(created.ok, true);
      assert.equal(created.run.status, 'running');
      assert.deepEqual(created.run.sopSnapshot.order, ['triage', 'fix', 'test', 'review']);
      assert.equal(created.run.roleSnapshots.planner.id, 'planner');

      const advanced = await h.engine.advance(created.run.id);
      assert.equal(advanced.ok, true);
      const run = advanced.run;
      assert.equal(run.status, 'succeeded');
      assert.deepEqual(log.map((entry) => entry.role), ['planner', 'implementer', 'tester', 'reviewer']);
      assert.deepEqual(run.sopSnapshot.order.map((id) => run.nodes[id].status), ['succeeded', 'succeeded', 'succeeded', 'succeeded']);
      assert.equal(run.totals.executorCalls, 4);
      assert.equal(run.totals.rollbacks, 0);
      assert.equal(run.rollbacks.length, 0);
      assert.equal(run.totals.tokens.input > 0, true);
      assert.equal(run.totals.tokens.output > 0, true);

      const triage = run.nodes.triage;
      assert.equal(triage.artifacts.length, 1);
      assert.equal(triage.artifacts[0].path, 'plan.md');
      const snapshot = readFileSync(join(h.base, 'state', 'runs', run.id, 'artifacts', 'triage', 'plan.md'), 'utf8');
      assert.match(snapshot, /PASS/);
      const ledger = readFileSync(join(h.base, 'state', 'runs', run.id, 'events.jsonl'), 'utf8');
      assert.equal(ledger.trim().split('\n').length >= 8, true);
      assert.equal(h.hooks.finished.includes(run.id), true);

      const summary = summarizeRun(run);
      assert.equal(summary.id, run.id);
      assert.equal(summary.status, 'succeeded');
      assert.equal(summary.sopId, 'bugfix');

      const listed = await h.engine.listRuns({ status: 'succeeded' });
      assert.equal(listed.runs.some((r) => r.id === run.id), true);
    } finally {
      h.cleanup();
    }
  });

  it('fails a run with ARTIFACT_MISSING when the role gate artifact is never produced', async () => {
    const h = makeHarness({
      runAgent: async () => ({ ok: true, exitCode: 0, stdout: 'claimed done', stderr: '', timedOut: false }),
    });
    try {
      const created = await h.engine.createRun({ sopId: 'bugfix', prompt: 'do nothing' });
      const advanced = await h.engine.advance(created.run.id);
      assert.equal(advanced.run.status, 'failed');
      assert.equal(advanced.run.error.code, TEAM_AGENT_CODE.ARTIFACT_MISSING);
      assert.equal(advanced.run.nodes.triage.status, 'failed');
    } finally {
      h.cleanup();
    }
  });

  it('treats a non-zero executor exit as EXECUTOR_FAILED and fails the run with no rollback edge', async () => {
    const h = makeHarness({
      runAgent: async () => ({ ok: false, exitCode: 7, stdout: '', stderr: 'boom', timedOut: false, code: TEAM_AGENT_CODE.EXECUTOR_FAILED }),
    });
    try {
      const created = await h.engine.createRun({ sopId: 'bugfix', prompt: 'explode' });
      const advanced = await h.engine.advance(created.run.id);
      assert.equal(advanced.run.status, 'failed');
      assert.equal(advanced.run.error.code, TEAM_AGENT_CODE.EXECUTOR_FAILED);
    } finally {
      h.cleanup();
    }
  });

  it('rejects a draft SOP and an unknown SOP at run creation', async () => {
    const h = makeHarness({ runAgent: passingAgent() });
    try {
      assert.equal((await h.engine.createRun({ sopId: 'nope', prompt: 'x' })).code, TEAM_AGENT_CODE.SOP_NOT_PUBLISHED);
      h.sopRepo.save({
        id: 'draft-only',
        name: 'Draft',
        nodes: [{ id: 'a', type: 'agent', role: 'planner' }],
      });
      const draft = await h.engine.createRun({ sopId: 'draft-only', prompt: 'x' });
      assert.equal(draft.ok, false);
      assert.equal(draft.code, TEAM_AGENT_CODE.SOP_NOT_PUBLISHED);
    } finally {
      h.cleanup();
    }
  });
});

describe('TeamAgent engine: failure rollback and the rollback limit', () => {
  it('rolls a failed test node back to its onFailure ancestor, then succeeds on the next pass', async () => {
    let testerCalls = 0;
    const log = [];
    const baseAgent = passingAgent(log);
    const h = makeHarness({
      runAgent: async (ctx) => {
        if (ctx.role.id === 'tester') {
          testerCalls += 1;
          if (testerCalls <= 2) {
            log.push({ role: 'tester', failed: true });
            return { ok: true, exitCode: 0, stdout: 'tests failed', stderr: '', timedOut: false };
          }
        }
        return baseAgent(ctx);
      },
    });
    try {
      const created = await h.engine.createRun({ sopId: 'bugfix', prompt: 'rollback me' });
      const advanced = await h.engine.advance(created.run.id);
      const run = advanced.run;
      assert.equal(run.status, 'succeeded');
      assert.equal(testerCalls, 3, 'the test node used its own retry once, then failed and rolled back once');
      assert.equal(run.rollbacks.length, 1);
      assert.equal(run.rollbacks[0].from, 'test');
      assert.equal(run.rollbacks[0].to, 'fix');
      assert.equal(run.totals.rollbacks, 1);
      assert.equal(log.filter((entry) => entry.role === 'implementer').length, 2, 'fix ran twice');
      assert.equal(run.nodes.fix.attempts, 1, 'rollback resets the target node state before it runs again');
      const rollbackEvent = run.events.some((event) => event.type === 'run.rollback' && event.from === 'test' && event.to === 'fix');
      assert.equal(rollbackEvent, true);
    } finally {
      h.cleanup();
    }
  });

  it('stops the run with ROLLBACK_LIMIT once the configured rollback budget is spent', async () => {
    const h = makeHarness({
      maxRollbacks: 1,
      runAgent: async (ctx) => {
        if (ctx.role.id === 'tester') return { ok: true, exitCode: 0, stdout: 'still red', stderr: '', timedOut: false };
        return passingAgent()(ctx);
      },
    });
    try {
      const created = await h.engine.createRun({ sopId: 'bugfix', prompt: 'never passes' });
      const advanced = await h.engine.advance(created.run.id);
      assert.equal(advanced.run.status, 'failed');
      assert.equal(advanced.run.error.code, TEAM_AGENT_CODE.ROLLBACK_LIMIT);
      assert.equal(advanced.run.rollbackCount, 2);
    } finally {
      h.cleanup();
    }
  });

  it('retries an agent node in place up to maxRetries before failing it', async () => {
    let testerCalls = 0;
    const h = makeHarness({
      runAgent: async (ctx) => {
        if (ctx.role.id === 'tester') {
          testerCalls += 1;
          if (testerCalls === 1) {
            return { ok: true, exitCode: 0, stdout: 'flaky', stderr: '', timedOut: false };
          }
        }
        return passingAgent()(ctx);
      },
    });
    try {
      const created = await h.engine.createRun({ sopId: 'bugfix', prompt: 'flaky test once' });
      const advanced = await h.engine.advance(created.run.id);
      assert.equal(advanced.run.status, 'succeeded');
      assert.equal(advanced.run.rollbacks.length, 0, 'the node retried in place instead of rolling back');
      assert.equal(advanced.run.nodes.test.attempts, 2);
      const retried = advanced.run.events.some((event) => event.type === 'node.retry' && event.nodeId === 'test');
      assert.equal(retried, true);
    } finally {
      h.cleanup();
    }
  });
});

describe('TeamAgent engine: human gates', () => {
  it('pauses at the human gate, exposes it in the inbox query, and continues to preview on approval', async () => {
    const h = makeHarness({ runAgent: passingAgent() });
    try {
      const created = await h.engine.createRun({ sopId: 'backend', prompt: 'add endpoint' });
      const stopped = await h.engine.advance(created.run.id);
      assert.equal(stopped.ok, true);
      assert.equal(stopped.waitingGate, true);
      assert.equal(stopped.run.status, 'waiting_gate');
      assert.equal(stopped.gate.nodeId, 'approve');
      assert.equal(h.hooks.gates.length, 1);
      assert.equal(h.hooks.gates[0].nodeId, 'approve');

      const pending = await h.engine.listGates({ status: 'pending' });
      assert.equal(pending.gates.some((gate) => gate.gateId === stopped.gate.id), true);
      assert.equal(existsSync(join(h.base, 'state', 'gates', `${stopped.gate.id}.json`)), true);

      const decided = await h.engine.decideGate(stopped.gate.id, { decision: 'approved', by: 'alice', comment: 'looks good' });
      assert.equal(decided.ok, true);
      assert.equal(decided.run.status, 'succeeded', 'preview script ran green through the local runner');
      assert.equal(decided.run.nodes.approve.status, 'succeeded');
      assert.equal(decided.run.nodes.preview.status, 'succeeded');
      assert.equal(h.localCalls.some((call) => call.cmd.includes('npm run build')), true);
      assert.equal(existsSync(join(h.base, 'state', 'runs', decided.run.id, 'preview', 'preview.json')), true);
      assert.equal(h.hooks.finished.length >= 1, true);

      const again = await h.engine.decideGate(stopped.gate.id, { decision: 'approved', by: 'alice' });
      assert.equal(again.ok, false);
      assert.equal(again.code, TEAM_AGENT_CODE.GATE_NOT_PENDING);
      assert.equal((await h.engine.decideGate('gate-missing', { decision: 'approved' })).code, TEAM_AGENT_CODE.GATE_NOT_FOUND);
    } finally {
      h.cleanup();
    }
  });

  it('rework rolls back to the gate onFailure node with the comment as feedback, then re-asks', async () => {
    const log = [];
    const h = makeHarness({ runAgent: passingAgent(log) });
    try {
      const created = await h.engine.createRun({ sopId: 'backend', prompt: 'add endpoint' });
      const first = await h.engine.advance(created.run.id);
      const firstGate = first.gate.id;
      const reworked = await h.engine.decideGate(firstGate, { decision: 'rework', by: 'bob', comment: 'cover the 404 case' });
      assert.equal(reworked.ok, true);
      assert.equal(reworked.run.rollbacks.some((r) => r.target === 'implement' || r.to === 'implement'), true);
      assert.equal(reworked.run.feedback.some((line) => line.includes('cover the 404 case')), true);
      assert.equal(reworked.run.status, 'waiting_gate', 'the pipeline ran again and hit a fresh human gate');
      assert.notEqual(reworked.gate.id, firstGate);
      assert.equal(reworked.gate.prompt.includes('cover the 404 case'), true, 'gate prompt carries the latest feedback');
      assert.equal(log.filter((entry) => entry.role === 'implementer').length, 2);
    } finally {
      h.cleanup();
    }
  });

  it('reject fails the run with GATE_REJECTED', async () => {
    const h = makeHarness({ runAgent: passingAgent() });
    try {
      const created = await h.engine.createRun({ sopId: 'backend', prompt: 'add endpoint' });
      const stopped = await h.engine.advance(created.run.id);
      const rejected = await h.engine.decideGate(stopped.gate.id, { decision: 'rejected', by: 'carol', comment: 'wrong direction' });
      assert.equal(rejected.ok, true);
      assert.equal(rejected.run.status, 'failed');
      assert.equal(rejected.run.error.code, TEAM_AGENT_CODE.GATE_REJECTED);
      assert.equal(rejected.run.nodes.approve.status, 'failed');
    } finally {
      h.cleanup();
    }
  });

  it('welds the irreversible red lines to the literal first line of every agent prompt', async () => {
    const log = [];
    const h = makeHarness({ runAgent: passingAgent(log) });
    try {
      h.roleRepo.save({ id: 'custom-dev', prompt: 'custom body only', artifacts: ['custom.md'], rules: ['keep diffs small'] });
      h.sopRepo.save(
        {
          id: 'redline-demo',
          name: 'Redline demo',
          nodes: [
            { id: 'triage', type: 'agent', role: 'planner', produces: ['plan.md'] },
            { id: 'custom', type: 'agent', role: 'custom-dev', dependsOn: ['triage'], produces: ['custom.md'] },
          ],
        },
        { publish: true },
      );
      const created = await h.engine.createRun({ sopId: 'redline-demo', prompt: 'do the thing' });
      const advanced = await h.engine.advance(created.run.id);
      assert.equal(advanced.run.status, 'succeeded');
      assert.equal(log.length, 2);
      for (const entry of log) {
        assert.equal(entry.prompt.split('\n')[0], REDLINE_FIRST_LINE, `${entry.role} prompt must start with red lines`);
      }
      const customPrompt = log.find((entry) => entry.role === 'custom-dev').prompt;
      assert.match(customPrompt, /custom body only/);
      assert.match(customPrompt, /keep diffs small/);
    } finally {
      h.cleanup();
    }
  });

  it('assembles a human gate decision packet with artifacts, review excerpt and objective exit codes', async () => {
    const log = [];
    const h = makeHarness({
      runAgent: passingAgent(log),
      localRun: (spec) => {
        if (spec.cmd.join(' ').includes('npm test')) {
          return { ok: true, exitCode: 0, stdout: '12 passing', stderr: '', timedOut: false };
        }
        return { ok: true, exitCode: 0, stdout: 'ok', stderr: '', timedOut: false };
      },
    });
    try {
      h.sopRepo.save(
        {
          id: 'packet-demo',
          name: 'Packet demo',
          nodes: [
            { id: 'check', type: 'agent', role: 'tester', produces: ['test-report.md'], verify: [{ name: 'unit', cmd: 'npm test' }] },
            { id: 'review', type: 'agent', role: 'reviewer', dependsOn: ['check'], produces: ['review.md'], onFailure: 'check' },
            { id: 'approve', type: 'human_gate', dependsOn: ['review'], prompt: 'Approve the packet', onFailure: 'review' },
          ],
        },
        { publish: true },
      );
      const created = await h.engine.createRun({ sopId: 'packet-demo', prompt: 'ship the packet' });
      const stopped = await h.engine.advance(created.run.id);
      assert.equal(stopped.run.status, 'waiting_gate');
      const gate = stopped.gate;
      assert.ok(gate.packet, 'gate carries the decision packet');
      assert.equal(gate.packet.runId, created.run.id);
      assert.equal(gate.packet.gateNodeId, 'approve');
      assert.ok(gate.packet.artifacts.some((item) => item.nodeId === 'check' && item.path === 'test-report.md'));
      assert.ok(gate.packet.changedFiles.includes('review/review.md'));
      assert.match(gate.packet.review.excerpt, /PASS/);
      const verifyEvidence = gate.packet.tests.find((item) => item.cmd === 'npm test');
      assert.ok(verifyEvidence, 'verify command appears in packet evidence');
      assert.equal(verifyEvidence.exitCode, 0);
      assert.equal(verifyEvidence.ok, true);
      assert.equal(verifyEvidence.tokens, 0);
      assert.equal(stopped.run.totals.scriptCalls, 1);
      assert.equal(stopped.run.nodes.check.verify[0].stdout, '12 passing');

      const listed = await h.engine.listGates({ status: 'pending' });
      assert.equal(listed.gates.length, 1);
      assert.equal(listed.gates[0].packet.tests[0].cmd, 'npm test');
      const fetched = await h.engine.getGatePacket(gate.id);
      assert.equal(fetched.ok, true);
      assert.equal(fetched.packet.runId, created.run.id);
      assert.equal(fetched.packet.review.path, 'review.md');
    } finally {
      h.cleanup();
    }
  });
});

describe('TeamAgent engine: script, preview and sub-SOP nodes', () => {
  it('runs script and preview nodes through the sandbox and records the preview output', async () => {
    const h = makeHarness({
      localRun: (spec) => {
        if (spec.cmd.join(' ').includes('npm run build')) {
          return { ok: true, exitCode: 0, stdout: 'built dist/', stderr: '', timedOut: false };
        }
        return { ok: true, exitCode: 0, stdout: 'script-ok', stderr: '', timedOut: false };
      },
    });
    try {
      h.sopRepo.save(
        {
          id: 'script-demo',
          name: 'Script demo',
          nodes: [
            { id: 'lint', type: 'script', script: 'npm run lint', produces: [] },
            { id: 'build', type: 'preview', script: 'npm run build' },
          ],
        },
        { publish: true },
      );
      const created = await h.engine.createRun({ sopId: 'script-demo', prompt: 'build it' });
      const advanced = await h.engine.advance(created.run.id);
      assert.equal(advanced.run.status, 'succeeded');
      assert.equal(advanced.run.nodes.lint.status, 'succeeded');
      assert.equal(advanced.run.nodes.build.preview.stdout, 'built dist/');
      assert.equal(advanced.run.totals.scriptCalls, 2);
    } finally {
      h.cleanup();
    }
  });

  it('fails a script node with SCRIPT_FAILED when the command exits non-zero', async () => {
    const h = makeHarness({
      localRun: () => ({ ok: false, exitCode: 1, stdout: '', stderr: 'lint error', timedOut: false }),
    });
    try {
      h.sopRepo.save({ id: 'script-fail', name: 'Fail', nodes: [{ id: 'lint', type: 'script', script: 'npm run lint' }] }, { publish: true });
      const created = await h.engine.createRun({ sopId: 'script-fail', prompt: 'x' });
      const advanced = await h.engine.advance(created.run.id);
      assert.equal(advanced.run.status, 'failed');
      assert.equal(advanced.run.error.code, TEAM_AGENT_CODE.SCRIPT_FAILED);
      assert.match(advanced.run.error.detail, /lint error/);
    } finally {
      h.cleanup();
    }
  });

  it('judges node verify commands only by exit code: non-zero fails, retry feeds the evidence back and passes', async () => {
    let mode = 'reject';
    let verifyCalls = 0;
    const prompts = [];
    const h = makeHarness({
      runAgent: async ({ role, prompt, workspace }) => {
        prompts.push(prompt);
        for (const artifact of role.artifacts ?? []) writeFileSync(join(workspace.mountPath, artifact), '# report\n');
        return { ok: true, exitCode: 0, stdout: 'done', stderr: '', timedOut: false };
      },
      localRun: (spec) => {
        if (spec.cmd.join(' ').includes('npm test')) {
          verifyCalls += 1;
          if (mode === 'reject') return { ok: false, exitCode: 3, stdout: '', stderr: '3 tests failed', timedOut: false };
          if (mode === 'flaky' && verifyCalls === 1) return { ok: false, exitCode: 2, stdout: '', stderr: 'flaky test', timedOut: false };
          return { ok: true, exitCode: 0, stdout: 'all green', stderr: '', timedOut: false };
        }
        return { ok: true, exitCode: 0, stdout: 'ok', stderr: '', timedOut: false };
      },
    });
    try {
      h.sopRepo.save(
        {
          id: 'verify-demo',
          name: 'Verify demo',
          nodes: [{ id: 'check', type: 'agent', role: 'tester', produces: ['test-report.md'], verify: ['npm test'] }],
        },
        { publish: true },
      );
      const failing = await h.engine.createRun({ sopId: 'verify-demo', prompt: 'verify it' });
      const failed = await h.engine.advance(failing.run.id);
      assert.equal(failed.run.status, 'failed');
      assert.equal(failed.run.error.code, TEAM_AGENT_CODE.VERIFY_FAILED);
      assert.equal(failed.run.nodes.check.verify[0].exitCode, 3);
      assert.equal(failed.run.nodes.check.verify[0].ok, false);
      assert.equal(failed.run.testEvidence[0].tokens, 0);
      assert.equal(failed.run.totals.scriptCalls, 1);
      assert.match(prompts[0], /# Objective verification/);
      assert.match(prompts[0], /npm test/);

      mode = 'flaky';
      verifyCalls = 0;
      prompts.length = 0;
      h.sopRepo.save(
        {
          id: 'verify-retry',
          name: 'Verify retry',
          nodes: [{ id: 'check', type: 'agent', role: 'tester', produces: ['test-report.md'], verify: ['npm test'], maxRetries: 1 }],
        },
        { publish: true },
      );
      const retrying = await h.engine.createRun({ sopId: 'verify-retry', prompt: 'verify and heal' });
      const healed = await h.engine.advance(retrying.run.id);
      assert.equal(healed.run.status, 'succeeded');
      assert.equal(healed.run.nodes.check.attempts, 2);
      assert.equal(healed.run.nodes.check.verify[0].ok, true);
      assert.equal(healed.run.nodes.check.verify[0].exitCode, 0);
      assert.equal(healed.run.totals.scriptCalls, 2);
      assert.equal(healed.run.testEvidence.length, 2);
      assert.equal(healed.run.testEvidence[0].ok, false);
      assert.equal(healed.run.testEvidence[1].ok, true);
      assert.match(prompts[1], /# Previous attempt failed/);
      assert.match(prompts[1], /TEAM_AGENT_VERIFY_FAILED/);
    } finally {
      h.cleanup();
    }
  });

  it('runs a sub-SOP node as a child run that inherits the parent workspace', async () => {
    const log = [];
    const h = makeHarness({ runAgent: passingAgent(log) });
    try {
      h.sopRepo.save(
        {
          id: 'parent-demo',
          name: 'Parent',
          nodes: [
            { id: 'plan', type: 'agent', role: 'planner', produces: ['plan.md'] },
            { id: 'child', type: 'sub_sop', sop: 'bugfix', dependsOn: ['plan'] },
          ],
        },
        { publish: true },
      );
      const created = await h.engine.createRun({ sopId: 'parent-demo', prompt: 'parent prompt' });
      const advanced = await h.engine.advance(created.run.id);
      assert.equal(advanced.run.status, 'succeeded');
      const childId = advanced.run.nodes.child.childRunId;
      assert.ok(childId);
      const child = await h.engine.loadRun(childId);
      assert.equal(child.ok, true);
      assert.equal(child.run.parentRunId, created.run.id);
      assert.equal(child.run.parentNodeId, 'child');
      assert.equal(child.run.status, 'succeeded');
      assert.equal(child.run.workspace.mountPath, advanced.run.workspace.mountPath);
      assert.equal(log.filter((entry) => entry.role === 'planner').length, 2, 'parent plan + child triage');
    } finally {
      h.cleanup();
    }
  });
});

describe('TeamAgent engine: pause, resume, takeover and cancel', () => {
  it('pauses a waiting run, resumes it without losing the gate, then lets a human take it over', async () => {
    const h = makeHarness({ runAgent: passingAgent() });
    try {
      const created = await h.engine.createRun({ sopId: 'backend', prompt: 'pause me' });
      const stopped = await h.engine.advance(created.run.id);
      const paused = await h.engine.pauseRun(created.run.id, { by: 'alice' });
      assert.equal(paused.ok, true);
      assert.equal(paused.run.status, 'paused');
      assert.equal(paused.run.pausedFrom, 'waiting_gate');
      const resumed = await h.engine.resumeRun(created.run.id, { by: 'alice' });
      assert.equal(resumed.ok, true);
      assert.equal(resumed.run.status, 'waiting_gate');
      assert.equal(resumed.gate.id, stopped.gate.id);

      const taken = await h.engine.takeoverRun(created.run.id, { by: 'alice' });
      assert.equal(taken.ok, true);
      assert.equal(taken.run.status, 'taken_over');
      assert.equal(taken.run.takeover.by, 'alice');
      assert.equal(taken.run.gates[stopped.gate.id].status, 'superseded');
      assert.equal(taken.run.workspace.takeover.by, 'alice');
      const gateIndex = JSON.parse(readFileSync(join(h.base, 'state', 'gates', `${stopped.gate.id}.json`), 'utf8'));
      assert.equal(gateIndex.status, 'superseded');

      const afterTerminal = await h.engine.pauseRun(created.run.id);
      assert.equal(afterTerminal.ok, false);
      assert.equal(afterTerminal.code, TEAM_AGENT_CODE.RUN_STATE_INVALID);
    } finally {
      h.cleanup();
    }
  });

  it('cancels a waiting run and supersedes its pending gate', async () => {
    const h = makeHarness({ runAgent: passingAgent() });
    try {
      const created = await h.engine.createRun({ sopId: 'backend', prompt: 'cancel me' });
      const stopped = await h.engine.advance(created.run.id);
      const cancelled = await h.engine.cancelRun(created.run.id, { by: 'bob', reason: 'no longer needed' });
      assert.equal(cancelled.ok, true);
      assert.equal(cancelled.run.status, 'cancelled');
      assert.equal(cancelled.run.error.detail, 'no longer needed');
      assert.equal(cancelled.run.gates[stopped.gate.id].status, 'superseded');
      const pending = await h.engine.listGates({ status: 'pending' });
      assert.equal(pending.gates.some((gate) => gate.runId === created.run.id), false);
    } finally {
      h.cleanup();
    }
  });
});