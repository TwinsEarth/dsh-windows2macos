/**
 * TeamAgent run engine: executes a published SOP against a workspace.
 *
 * One `advance(runId)` call drives the run as far as it can go without a human: it walks the
 * topological order, runs agent / script / preview / sub_sop nodes, stops on a human gate, and
 * returns. Every state transition is persisted before the next step, so a crash or a restart can
 * always resume from the last completed node.
 *
 * Failure handling: a node retries up to `maxRetries`, then either rolls the run back to its
 * declared upstream `onFailure` target (bounded by `maxRollbacks`) or fails the run.
 */

import { existsSync as fsExistsSync, readFileSync as fsReadFileSync } from 'node:fs';
import { join } from 'node:path';
import { TEAM_AGENT_CODE, TEAM_AGENT_SCHEMA, clampText, fail, isFail, newId } from './shared.mjs';
import { buildExecutorInvocation, isExecutorId } from './executors.mjs';
import { composeRolePrompt } from './roles.mjs';
import { downstreamOf, topoOrder } from './sop.mjs';

const MAX_EVENTS = 500;
const TERMINAL = new Set(['succeeded', 'failed', 'cancelled', 'taken_over']);

function estimateTokens(text) {
  return Math.ceil((typeof text === 'string' ? text.length : 0) / 4);
}

function posixJoin(base, rel) {
  return `${String(base).replace(/\/+$/, '')}/${String(rel).replace(/^\/+/, '')}`;
}

export function createRunEngine(deps = {}) {
  const {
    store,
    sopRepo,
    roleRepo,
    sandboxManager = deps.sandbox,
    now = () => new Date().toISOString(),
    repoPath = '',
    defaultBranch = '',
    permissionMode = 'confirm',
    executorOverrides,
    maxRollbacks = 5,
    maxSteps = 400,
    hooks = {},
    artifactProbe,
    runAgent,
    dshRunner,
    defaultExecutor,
    exists = fsExistsSync,
    readArtifactText,
  } = deps;
  if (!store) throw new TypeError('store is required');
  if (!sopRepo) throw new TypeError('sopRepo is required');
  if (!roleRepo) throw new TypeError('roleRepo is required');
  if (!sandboxManager) throw new TypeError('sandboxManager is required');

  const stamp = () => (typeof now === 'function' ? now() : new Date().toISOString());

  // ---------------------------------------------------------------- persistence

  async function saveRun(run) {
    run.updatedAt = stamp();
    const written = store.write(`runs/${run.id}.json`, run);
    if (!written.ok) return written;
    return { ok: true, run };
  }

  async function loadRun(runId) {
    if (typeof runId !== 'string' || runId === '') return fail(TEAM_AGENT_CODE.RUN_NOT_FOUND, String(runId));
    const loaded = store.read(`runs/${runId}.json`);
    if (!loaded.ok) return fail(TEAM_AGENT_CODE.RUN_NOT_FOUND, String(runId));
    return { ok: true, run: loaded.value };
  }

  function pushEvent(run, type, data = {}) {
    const event = { seq: (run.events?.length ?? 0) + 1, at: stamp(), type, ...data };
    run.events = run.events ?? [];
    run.events.push(event);
    if (run.events.length > MAX_EVENTS) run.events.splice(0, run.events.length - MAX_EVENTS);
    store.appendJsonl(`runs/${run.id}/events.jsonl`, event);
    return event;
  }

  // ---------------------------------------------------------------- artifacts

  async function defaultProbe(workspace, relPath) {
    if (workspace.node === 'local') {
      const target = join(workspace.mountPath, relPath);
      try {
        if (!exists(target)) return { ok: false, detail: `missing: ${relPath}` };
        if (typeof readArtifactText === 'function') {
          const text = readArtifactText(target);
          return typeof text === 'string' ? { ok: true, text } : { ok: false, detail: `unreadable: ${relPath}` };
        }
        return { ok: true, text: fsReadFileSync(target, 'utf8') };
      } catch (error) {
        return { ok: false, detail: error.message };
      }
    }
    const docker = sandboxManager.docker();
    const result = await docker.execRaw(workspace.containerId, { cmd: ['cat', posixJoin(workspace.mountPath, relPath)] });
    if (!result.ok || result.exitCode !== 0) return { ok: false, detail: result.detail ?? result.stderr ?? 'missing' };
    return { ok: true, text: result.stdout };
  }

  const probe = typeof artifactProbe === 'function' ? artifactProbe : defaultProbe;

  async function snapshotArtifacts(run, node, workspace, paths) {
    const collected = [];
    for (const relPath of paths) {
      const probed = await probe(workspace, relPath);
      if (!probed.ok) continue;
      const text = clampText(probed.text ?? '', 200_000);
      const written = store.writeText(`runs/${run.id}/artifacts/${node.id}/${relPath}`, text);
      if (written.ok) collected.push({ path: relPath, bytes: text.length });
    }
    return collected;
  }

  // ---------------------------------------------------------------- executor

  async function runExecutor(role, prompt, workspace, run) {
    if (typeof runAgent === 'function') {
      return runAgent({ role, prompt, workspace, run });
    }
    if (role.executor === 'dsh' && typeof dshRunner === 'function') {
      return dshRunner({ role, prompt, workspace, run });
    }
    const invocation = buildExecutorInvocation(role.executor, {
      prompt,
      model: role.model,
      permissionMode: run.permissionMode ?? permissionMode,
      overrides: executorOverrides,
      cwd: workspace.mountPath,
    });
    if (!invocation.ok) return invocation;
    if (invocation.stdin === null) {
      return sandboxManager.exec(workspace, { cmd: [invocation.command, ...invocation.args], cwd: workspace.mountPath });
    }
    // stdin prompt: hand the text through the environment so the shell never parses it.
    const argv = invocation.args.map((arg) => `'${String(arg).replace(/'/g, `'\\''`)}'`).join(' ');
    const res = await sandboxManager.exec(workspace, {
      cmd: ['sh', '-c', `printf '%s' "$W2M_TEAM_AGENT_PROMPT" | ${invocation.command} ${argv}`],
      cwd: workspace.mountPath,
      env: { W2M_TEAM_AGENT_PROMPT: invocation.stdin },
    });
    return res;
  }

  /** Objective pass/fail: a command passes only when its exit code is 0 (never model opinion). */
  function exitCodeOk(ran) {
    if (!ran) return false;
    if (typeof ran.exitCode === 'number') return ran.exitCode === 0;
    return ran.ok === true;
  }

  function buildAgentPrompt(role, node, run, lastFailure = null) {
    // Rule one of TeamAgent: irreversible red lines are welded to the literal first line.
    const lines = [composeRolePrompt(role)];
    if (role.skills?.length) lines.push('', '# Skills', ...role.skills.map((skill) => `- ${skill}`));
    if (role.mcpTools?.length) lines.push('', '# MCP tools', ...role.mcpTools.map((tool) => `- ${tool}`));
    lines.push('', '# Task', run.prompt);
    if (node.label) lines.push('', `# Current step: ${node.label}`);
    if (node.produces?.length) lines.push('', '# Artifacts you must write', ...node.produces.map((item) => `- ${item}`));
    if (node.verify?.length) {
      lines.push('', '# Objective verification (must exit 0)', ...node.verify.map((check) => `- ${check.name ? `${check.name}: ` : ''}${check.cmd}`));
    }
    if (run.feedback?.length) lines.push('', '# Feedback to address', ...run.feedback.slice(-5).map((item) => `- ${item}`));
    if (lastFailure) {
      lines.push('', '# Previous attempt failed', `${lastFailure.code ?? 'FAILED'}: ${clampText(lastFailure.detail ?? '', 1_500)}`);
    }
    return lines.join('\n');
  }

  // ---------------------------------------------------------------- node execution

  async function handleNodeFailure(run, node, failure) {
    // `node` is the SOP definition (it carries `onFailure`); the runtime state lives in run.nodes.
    const state = run.nodes?.[node.id] ?? node;
    state.status = 'failed';
    state.error = { code: failure.code ?? TEAM_AGENT_CODE.EXECUTOR_FAILED, detail: failure.detail ?? null };
    pushEvent(run, 'node.failed', { nodeId: node.id, code: state.error.code, detail: state.error.detail });
    if (node.onFailure) {
      run.rollbackCount = (run.rollbackCount ?? 0) + 1;
      if (run.rollbackCount > maxRollbacks) {
        run.status = 'failed';
        run.error = { code: TEAM_AGENT_CODE.ROLLBACK_LIMIT, detail: `exceeded ${maxRollbacks} rollbacks` };
        run.finishedAt = stamp();
        pushEvent(run, 'run.failed', { code: run.error.code, detail: run.error.detail });
        return finishRun(run);
      }
      rollbackTo(run, node, node.onFailure, state.error.code);
      return { ok: true, rolledBack: true };
    }
    run.status = 'failed';
    run.error = { code: state.error.code, detail: state.error.detail };
    run.finishedAt = stamp();
    pushEvent(run, 'run.failed', { code: run.error.code, detail: run.error.detail });
    return finishRun(run);
  }

  function rollbackTo(run, fromNode, targetId, reason) {
    const sop = run.sopSnapshot;
    const resetIds = new Set([targetId, ...downstreamOf(sop.nodes, targetId)]);
    run.pendingChildCancels = run.pendingChildCancels ?? [];
    for (const id of resetIds) {
      const nodeState = run.nodes[id];
      if (!nodeState) continue;
      if (nodeState.childRunId) {
        // Cancellation is async; advance()/decideGate() flush this list before going on.
        run.pendingChildCancels.push({ nodeId: id, childRunId: nodeState.childRunId });
      }
      if (nodeState.gateId) {
        const gate = run.gates?.[nodeState.gateId];
        if (gate && gate.status === 'pending') gate.status = 'superseded';
        if (gate && gate.status === 'superseded') {
          store.write(`gates/${gate.id}.json`, { gateId: gate.id, runId: run.id, nodeId: gate.nodeId, status: 'superseded', createdAt: gate.createdAt, packet: gate.packet ?? null });
        }
      }
      nodeState.status = 'pending';
      nodeState.attempts = 0;
      nodeState.error = null;
      nodeState.artifacts = [];
      nodeState.verify = [];
      nodeState.output = null;
      nodeState.startedAt = null;
      nodeState.finishedAt = null;
      nodeState.childRunId = null;
      nodeState.gateId = null;
    }
    run.rollbacks = run.rollbacks ?? [];
    run.rollbacks.push({ at: stamp(), from: fromNode.id, to: targetId, reason });
    pushEvent(run, 'run.rollback', { from: fromNode.id, to: targetId, reason });
  }

  async function flushPendingChildCancels(run) {
    if (!run.pendingChildCancels?.length) return;
    for (const entry of run.pendingChildCancels.splice(0)) {
      const child = await loadRun(entry.childRunId);
      if (child.ok && !TERMINAL.has(child.run.status)) {
        await cancelRun(entry.childRunId, { by: 'engine:rollback', reason: 'parent rolled back' });
      }
    }
  }

  async function checkGates(run, node, role, workspace, producedPaths) {
    const gates = [];
    for (const relPath of producedPaths) gates.push({ kind: 'artifact', path: relPath });
    if (Array.isArray(role?.gates)) gates.push(...role.gates);
    for (const gate of gates) {
      if (gate.kind === 'artifact') {
        const probed = await probe(workspace, gate.path);
        if (!probed.ok) {
          return fail(TEAM_AGENT_CODE.ARTIFACT_MISSING, `${node.id}: missing artifact ${gate.path}`);
        }
      } else if (gate.kind === 'command') {
        const ran = await sandboxManager.exec(workspace, { cmd: ['sh', '-c', gate.cmd], cwd: workspace.mountPath });
        run.totals.scriptCalls = (run.totals.scriptCalls ?? 0) + 1;
        const ok = exitCodeOk(ran);
        run.testEvidence = run.testEvidence ?? [];
        run.testEvidence.push({
          nodeId: node.id,
          name: gate.cmd,
          cmd: gate.cmd,
          exitCode: ran?.exitCode ?? null,
          ok,
          stdout: clampText(ran?.stdout ?? '', 2_000),
          stderr: clampText(ran?.stderr ?? '', 2_000),
          tokens: 0,
          at: stamp(),
        });
        if (!ok) {
          return fail(
            TEAM_AGENT_CODE.GATE_REJECTED,
            `command gate failed: ${gate.cmd}: exit ${ran?.exitCode ?? 'null'} ${clampText(ran?.stderr || ran?.stdout || '', 400)}`.trim(),
          );
        }
      } else if (gate.kind === 'review') {
        const target = gate.path ?? producedPaths[0];
        if (target) {
          const probed = await probe(workspace, target);
          if (!probed.ok) {
            return fail(TEAM_AGENT_CODE.ARTIFACT_MISSING, `${node.id}: missing artifact ${target}`);
          }
          if (!/\bPASS\b/i.test(probed.text ?? '')) {
            return fail(TEAM_AGENT_CODE.GATE_REJECTED, `review gate on ${target} did not report PASS`);
          }
        }
      }
    }
    return { ok: true };
  }

  /**
   * Zero-token objective verification: run the node's `verify` scripts in the sandbox and judge
   * them only by exit code 0. Results are attached to the node state and to the run evidence that
   * later fills the human gate packet.
   */
  async function executeVerify(run, node, state, workspace) {
    const checks = Array.isArray(node.verify) ? node.verify : [];
    if (checks.length === 0) return { ok: true };
    const results = [];
    let firstFailure = null;
    for (const check of checks) {
      const cmd = typeof check === 'string' ? check : check.cmd;
      const name = typeof check === 'object' && check.name ? check.name : cmd;
      pushEvent(run, 'node.verify', { nodeId: node.id, cmd });
      const ran = await sandboxManager.exec(workspace, { cmd: ['sh', '-c', cmd], cwd: workspace.mountPath });
      run.totals.scriptCalls = (run.totals.scriptCalls ?? 0) + 1;
      const ok = exitCodeOk(ran);
      const exitCode = ran?.exitCode ?? null;
      const entry = {
        nodeId: node.id,
        name,
        cmd,
        exitCode,
        ok,
        stdout: clampText(ran?.stdout ?? '', 2_000),
        stderr: clampText(ran?.stderr ?? '', 2_000),
        tokens: 0,
        at: stamp(),
      };
      results.push(entry);
      run.testEvidence = run.testEvidence ?? [];
      run.testEvidence.push(entry);
      if (!ok && !firstFailure) firstFailure = entry;
    }
    state.verify = results;
    const passed = results.filter((entry) => entry.ok).map((entry) => entry.cmd);
    pushEvent(run, 'node.verified', { nodeId: node.id, passed, failed: results.filter((entry) => !entry.ok).map((entry) => entry.cmd) });
    if (firstFailure) {
      return fail(
        TEAM_AGENT_CODE.VERIFY_FAILED,
        `verify command failed: ${firstFailure.cmd} (exit ${firstFailure.exitCode}): ${clampText(firstFailure.stderr || firstFailure.stdout || '', 400)}`.trim(),
      );
    }
    return { ok: true, results };
  }

  async function executeAgentNode(run, node, state, workspace) {
    const role = run.roleSnapshots?.[node.role];
    if (!role) return { status: 'failed', failure: { code: TEAM_AGENT_CODE.ROLE_INVALID, detail: `role ${node.role} missing from snapshot` } };
    const maxAttempts = (node.maxRetries ?? 0) + 1;
    let lastFailure = null;
    let totalIn = 0;
    let totalOut = 0;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      state.attempts = (state.attempts ?? 0) + 1;
      state.startedAt = state.startedAt ?? stamp();
      pushEvent(run, 'node.attempt', { nodeId: node.id, attempt, executor: role.executor, role: role.id });
      const prompt = buildAgentPrompt(role, node, run, attempt > 1 ? lastFailure : null);
      const ran = await runExecutor(role, prompt, workspace, run);
      totalIn += estimateTokens(prompt);
      totalOut += estimateTokens(`${ran?.stdout ?? ''}${ran?.stderr ?? ''}`);
      run.totals.executorCalls = (run.totals.executorCalls ?? 0) + 1;
      run.totals.steps = (run.totals.steps ?? 0) + 1;
      state.lastRun = {
        executor: role.executor,
        exitCode: ran?.exitCode ?? null,
        timedOut: ran?.timedOut ?? false,
        stdout: clampText(ran?.stdout ?? '', 4_000),
        stderr: clampText(ran?.stderr ?? '', 2_000),
      };
      if (ran?.ok) {
        const gates = await checkGates(run, node, role, workspace, node.produces ?? []);
        if (gates.ok) {
          const verified = await executeVerify(run, node, state, workspace);
          if (verified.ok) {
            const artifacts = await snapshotArtifacts(run, node, workspace, [...new Set([...(node.produces ?? []), ...(role.artifacts ?? [])])]);
            state.artifacts = artifacts;
            state.status = 'succeeded';
            state.finishedAt = stamp();
            state.error = null;
            state.output = { exitCode: ran.exitCode ?? 0, tokensIn: totalIn, tokensOut: totalOut };
            run.totals.tokens = run.totals.tokens ?? { input: 0, output: 0 };
            run.totals.tokens.input += totalIn;
            run.totals.tokens.output += totalOut;
            pushEvent(run, 'node.succeeded', { nodeId: node.id, artifacts: artifacts.map((item) => item.path) });
            return { status: 'succeeded' };
          }
          lastFailure = verified;
          if (attempt < maxAttempts) {
            pushEvent(run, 'node.retry', { nodeId: node.id, attempt, code: lastFailure.code });
            continue;
          }
          break;
        }
        lastFailure = gates;
      } else {
        lastFailure = {
          code: ran?.code ?? TEAM_AGENT_CODE.EXECUTOR_FAILED,
          detail: ran?.detail ?? ran?.stderr ?? `executor ${role.executor} exited with ${ran?.exitCode}`,
        };
      }
      if (attempt < maxAttempts) {
        pushEvent(run, 'node.retry', { nodeId: node.id, attempt, code: lastFailure.code });
      }
    }
    run.totals.tokens = run.totals.tokens ?? { input: 0, output: 0 };
    run.totals.tokens.input += totalIn;
    run.totals.tokens.output += totalOut;
    return { status: 'failed', failure: lastFailure };
  }

  async function executeScriptNode(run, node, state, workspace) {
    const maxAttempts = (node.maxRetries ?? 0) + 1;
    let lastFailure = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      state.attempts = (state.attempts ?? 0) + 1;
      state.startedAt = state.startedAt ?? stamp();
      pushEvent(run, 'node.attempt', { nodeId: node.id, attempt, script: node.script });
      const ran = await sandboxManager.exec(workspace, { cmd: ['sh', '-c', node.script], cwd: workspace.mountPath });
      run.totals.scriptCalls = (run.totals.scriptCalls ?? 0) + 1;
      run.totals.steps = (run.totals.steps ?? 0) + 1;
      state.lastRun = { exitCode: ran?.exitCode ?? null, stdout: clampText(ran?.stdout ?? '', 4_000), stderr: clampText(ran?.stderr ?? '', 2_000) };
      if (exitCodeOk(ran)) {
        const verified = await executeVerify(run, node, state, workspace);
        if (!verified.ok) {
          lastFailure = verified;
          if (attempt < maxAttempts) pushEvent(run, 'node.retry', { nodeId: node.id, attempt, code: lastFailure.code });
          continue;
        }
        const artifacts = await snapshotArtifacts(run, node, workspace, node.produces ?? []);
        state.artifacts = artifacts;
        state.status = 'succeeded';
        state.finishedAt = stamp();
        state.error = null;
        pushEvent(run, 'node.succeeded', { nodeId: node.id, exitCode: 0 });
        return { status: 'succeeded' };
      }
      lastFailure = { code: TEAM_AGENT_CODE.SCRIPT_FAILED, detail: clampText(ran?.stderr || ran?.stdout || `exit ${ran?.exitCode}`, 400) };
      if (attempt < maxAttempts) pushEvent(run, 'node.retry', { nodeId: node.id, attempt, code: lastFailure.code });
    }
    return { status: 'failed', failure: lastFailure };
  }

  async function executePreviewNode(run, node, state, workspace) {
    const script = node.script ?? 'ls -la';
    state.startedAt = state.startedAt ?? stamp();
    state.attempts = (state.attempts ?? 0) + 1;
    pushEvent(run, 'node.attempt', { nodeId: node.id, attempt: state.attempts, preview: script });
    const ran = await sandboxManager.exec(workspace, { cmd: ['sh', '-c', script], cwd: workspace.mountPath });
    run.totals.scriptCalls = (run.totals.scriptCalls ?? 0) + 1;
    run.totals.steps = (run.totals.steps ?? 0) + 1;
    const preview = {
      nodeId: node.id,
      script,
      exitCode: ran?.exitCode ?? null,
      ok: exitCodeOk(ran),
      stdout: clampText(ran?.stdout ?? '', 8_000),
      stderr: clampText(ran?.stderr ?? '', 2_000),
      at: stamp(),
    };
    store.write(`runs/${run.id}/preview/${node.id}.json`, preview);
    state.preview = preview;
    if (exitCodeOk(ran)) {
      state.status = 'succeeded';
      state.finishedAt = stamp();
      state.error = null;
      state.artifacts = [...(node.produces ?? []).map((relPath) => ({ path: relPath, bytes: 0 }))];
      pushEvent(run, 'node.succeeded', { nodeId: node.id, preview: true });
      return { status: 'succeeded' };
    }
    return {
      status: 'failed',
      failure: { code: TEAM_AGENT_CODE.SCRIPT_FAILED, detail: clampText(ran?.stderr || ran?.stdout || `exit ${ran?.exitCode}`, 400) },
    };
  }

  /**
   * Assemble everything a human needs at the moment of decision: artifact pointers (source
   * location), objective test/verify exit codes and the review verdict excerpt, so the human
   * only spends attention on the actual go/no-go call.
   */
  function buildGatePacket(run, node) {
    const artifacts = [];
    let review = null;
    for (const [nodeId, state] of Object.entries(run.nodes ?? {})) {
      for (const artifact of state.artifacts ?? []) {
        const path = typeof artifact === 'string' ? artifact : artifact.path;
        const entry = {
          nodeId,
          path,
          bytes: typeof artifact === 'object' ? artifact.bytes ?? null : null,
          previewPath: `runs/${run.id}/artifacts/${nodeId}/${path}`,
        };
        artifacts.push(entry);
        if (!review && /review/i.test(path)) {
          const text = store.readText(entry.previewPath);
          if (text.ok) review = { nodeId, path, excerpt: clampText(text.text ?? '', 1_200) };
        }
      }
    }
    const tests = (run.testEvidence ?? []).map((entry) => ({
      nodeId: entry.nodeId ?? null,
      name: entry.name ?? entry.cmd ?? null,
      cmd: entry.cmd ?? null,
      exitCode: entry.exitCode ?? null,
      ok: entry.ok === true,
      tokens: 0,
    }));
    const scriptNodes = (run.sopSnapshot?.nodes ?? []).filter((item) => item.type === 'script' && run.nodes?.[item.id]?.lastRun);
    for (const item of scriptNodes) {
      const lastRun = run.nodes[item.id].lastRun;
      tests.push({
        nodeId: item.id,
        name: 'script',
        cmd: item.script,
        exitCode: lastRun.exitCode ?? null,
        ok: typeof lastRun.exitCode === 'number' ? lastRun.exitCode === 0 : false,
        tokens: 0,
      });
    }
    if (!review) {
      const reviewerState = run.nodes?.review;
      if (reviewerState?.artifacts?.length) {
        const last = reviewerState.artifacts[reviewerState.artifacts.length - 1];
        const path = typeof last === 'string' ? last : last.path;
        const text = store.readText(`runs/${run.id}/artifacts/review/${path}`);
        if (text.ok) review = { nodeId: 'review', path, excerpt: clampText(text.text ?? '', 1_200) };
      }
    }
    return {
      generatedAt: stamp(),
      runId: run.id,
      sopId: run.sopId,
      sopVersion: run.sopVersion,
      branch: run.branch ?? null,
      gateNodeId: node.id,
      requirement: clampText(run.prompt ?? '', 1_000),
      changedFiles: artifacts.map((item) => `${item.nodeId}/${item.path}`),
      artifacts,
      tests,
      review,
      rollbacks: (run.rollbacks ?? []).length,
    };
  }

  async function executeHumanGate(run, node, state) {
    const prior = run.feedback?.length ? `\n\nLatest feedback: ${run.feedback[run.feedback.length - 1]}` : '';
    const gate = {
      id: newId('gate'),
      runId: run.id,
      nodeId: node.id,
      prompt: `${node.prompt ?? node.description ?? node.label ?? node.id}${prior}`,
      status: 'pending',
      createdAt: stamp(),
      packet: buildGatePacket(run, node),
    };
    run.gates = run.gates ?? {};
    run.gates[gate.id] = gate;
    run.gateIndex = run.gateIndex ?? {};
    run.gateIndex[gate.id] = gate.id;
    state.gateId = gate.id;
    state.status = 'waiting';
    store.write(`gates/${gate.id}.json`, { gateId: gate.id, runId: run.id, nodeId: node.id, status: 'pending', createdAt: gate.createdAt, packet: gate.packet });
    pushEvent(run, 'gate.requested', { nodeId: node.id, gateId: gate.id });
    if (typeof hooks.onGateRequested === 'function') {
      try {
        await hooks.onGateRequested(gate, run, node);
      } catch {
        // A notification hook must never break the run.
      }
    }
    return { status: 'waiting', gate };
  }

  async function executeSubSop(run, node, state, workspace) {
    // A gate on a sub-SOP node is evaluated by the child run; the child shares the workspace.
    const child = await createRun({
      sopId: node.sop,
      version: node.version,
      prompt: run.prompt,
      requirementId: run.requirementId,
      title: `${run.title ?? run.id} / ${node.label ?? node.id}`,
      repoPath: workspace.repoPath,
      workspace,
      parentRunId: run.id,
      parentNodeId: node.id,
      actor: run.actor,
      permissionMode: run.permissionMode,
      sandboxWorkspace: 'inherit',
      executor: typeof run.executor === 'string' ? run.executor : null,
    });
    if (!child.ok) {
      return { status: 'failed', failure: { code: child.code === TEAM_AGENT_CODE.SOP_NOT_PUBLISHED ? TEAM_AGENT_CODE.SUB_SOP_FAILED : child.code ?? TEAM_AGENT_CODE.SUB_SOP_FAILED, detail: child.detail ?? `sub-SOP ${node.sop} failed to start` } };
    }
    state.childRunId = child.run.id;
    state.status = 'waiting';
    pushEvent(run, 'sub_sop.started', { nodeId: node.id, childRunId: child.run.id, sop: node.sop, version: child.run.sopVersion });
    return { status: 'waiting', childRunId: child.run.id };
  }

  // ---------------------------------------------------------------- run creation

  async function createRun(options = {}) {
    const {
      sopId,
      version,
      prompt,
      requirementId = null,
      title,
      repoPath: runRepo = '',
      branch = defaultBranch,
      workspace: inheritedWorkspace,
      parentRunId = null,
      parentNodeId = null,
      actor = 'system',
      permissionMode: runPermissionMode,
      scheduleId = null,
      executor = null,
    } = options;
    let executorOverride = typeof executor === 'string' && executor.trim() !== '' ? executor.trim() : null;
    if (executorOverride === null && typeof defaultExecutor === 'function') {
      const fallback = defaultExecutor();
      if (typeof fallback === 'string' && fallback.trim() !== '') executorOverride = fallback.trim();
    }
    if (executorOverride !== null && !isExecutorId(executorOverride)) {
      return fail(TEAM_AGENT_CODE.EXECUTOR_UNKNOWN, executorOverride);
    }
    const loadedSop = version === undefined ? sopRepo.getPublished(sopId) : sopRepo.get(sopId, version);
    if (!loadedSop.ok) return loadedSop;
    const sop = loadedSop.sop;
    if (typeof prompt !== 'string' || prompt.trim() === '') {
      return fail(TEAM_AGENT_CODE.INPUT_INVALID, 'prompt is required');
    }
    // Snapshot every role the SOP references so the run is reproducible after a role edit.
    const roleSnapshots = {};
    for (const node of sop.nodes) {
      if (node.type !== 'agent') continue;
      if (roleSnapshots[node.role]) continue;
      const role = roleRepo.get(node.role);
      if (!role.ok) return fail(TEAM_AGENT_CODE.SOP_INVALID, `node ${node.id}: role ${node.role} not found`);
      roleSnapshots[node.role] = executorOverride ? { ...role.role, executor: executorOverride } : role.role;
    }
    for (const node of sop.nodes) {
      if (node.type !== 'sub_sop') continue;
      const target = node.version === undefined ? sopRepo.getPublished(node.sop) : sopRepo.get(node.sop, node.version);
      if (!target.ok) return fail(TEAM_AGENT_CODE.SUB_SOP_INVALID, `node ${node.id}: sub-SOP ${node.sop} not found`);
      if (target.sop.id === sop.id) return fail(TEAM_AGENT_CODE.SUB_SOP_INVALID, `node ${node.id}: self reference`);
    }
    // An explicit empty string (e.g. a chat session without a repo) must fall back to the engine default.
    const effectiveRepoPath = typeof runRepo === 'string' && runRepo.trim() !== '' ? runRepo : repoPath;
    let workspace;
    if (inheritedWorkspace) {
      workspace = inheritedWorkspace;
    } else {
      const created = await sandboxManager.createWorkspace({ id: newId('ws'), repoPath: effectiveRepoPath, branch: branch || undefined });
      if (isFail(created)) return created;
      workspace = created.workspace;
    }
    const id = newId('run');
    const createdAt = stamp();
    const order = Array.isArray(sop.order) && sop.order.length === sop.nodes.length ? sop.order : topoOrder(sop.nodes).order;
    const nodes = {};
    for (const node of sop.nodes) {
      nodes[node.id] = {
        id: node.id,
        type: node.type,
        status: 'pending',
        attempts: 0,
        artifacts: [],
        startedAt: null,
        finishedAt: null,
        error: null,
        childRunId: null,
        gateId: null,
      };
    }
    const run = {
      schema: TEAM_AGENT_SCHEMA,
      id,
      sopId: sop.id,
      sopVersion: sop.version,
      sopSnapshot: { id: sop.id, name: sop.name, version: sop.version, nodes: sop.nodes, order },
      roleSnapshots,
      executor: executorOverride,
      requirementId,
      title: typeof title === 'string' && title.trim() !== '' ? title.trim() : `${sop.name}: ${prompt.slice(0, 60)}`,
      prompt,
      repoPath: workspace.repoPath,
      branch: workspace.branch ?? null,
      workspace,
      permissionMode: runPermissionMode ?? permissionMode,
      parentRunId,
      parentNodeId,
      scheduleId: typeof scheduleId === 'string' && scheduleId !== '' ? scheduleId : null,
      status: 'running',
      pausedFrom: null,
      nodes,
      gates: {},
      rollbacks: [],
      rollbackCount: 0,
      events: [],
      feedback: [],
      totals: { executorCalls: 0, scriptCalls: 0, steps: 0, rollbacks: 0, tokens: { input: 0, output: 0 } },
      actor,
      createdAt,
      updatedAt: createdAt,
      finishedAt: null,
      error: null,
    };
    pushEvent(run, 'run.created', { sopId: sop.id, sopVersion: sop.version, parentRunId, nodes: sop.nodes.length });
    const saved = await saveRun(run);
    if (!saved.ok) return saved;
    return { ok: true, run };
  }

  // ---------------------------------------------------------------- scheduling

  function depsOfNode(sop, node) {
    if (Array.isArray(node.dependsOn) && node.dependsOn.length > 0) return node.dependsOn;
    const index = sop.nodes.indexOf(node);
    return index > 0 ? [sop.nodes[index - 1].id] : [];
  }

  function nextRunnable(run) {
    const sop = run.sopSnapshot;
    for (const nodeId of sop.order) {
      const node = sop.nodes.find((item) => item.id === nodeId);
      const state = run.nodes[nodeId];
      if (!node || !state || state.status !== 'pending') continue;
      const deps = depsOfNode(sop, node);
      if (deps.every((dep) => run.nodes[dep]?.status === 'succeeded')) return node;
    }
    return null;
  }

  function pendingGate(run) {
    for (const gate of Object.values(run.gates ?? {})) {
      if (gate.status === 'pending') return gate;
    }
    return null;
  }

  async function finishRun(run) {
    const pending = pendingGate(run);
    if (run.status === 'succeeded') {
      if (pending) {
        run.status = 'waiting_gate';
        return { ok: true, run, waitingGate: true };
      }
      run.finishedAt = run.finishedAt ?? stamp();
      run.totals.rollbacks = run.rollbackCount ?? 0;
      run.totals.durationMs = Math.max(0, Date.parse(run.finishedAt) - Date.parse(run.createdAt));
      pushEvent(run, 'run.finished', { status: run.status, totals: run.totals });
      await saveRun(run);
      if (typeof hooks.onRunFinished === 'function') {
        try {
          await hooks.onRunFinished(run);
        } catch {
          // hook errors are not run errors
        }
      }
      return { ok: true, run, done: true };
    }
    pushEvent(run, 'run.finished', { status: run.status, error: run.error });
    await saveRun(run);
    if (typeof hooks.onRunFinished === 'function') {
      try {
        await hooks.onRunFinished(run);
      } catch {
        // hook errors are not run errors
      }
    }
    return { ok: true, run, done: true };
  }

  // ---------------------------------------------------------------- advance

  async function advance(runId, _options = {}) {
    const loaded = await loadRun(runId);
    if (!loaded.ok) return loaded;
    const run = loaded.run;
    if (TERMINAL.has(run.status)) return { ok: true, run, done: true };
    if (run.status === 'paused') return { ok: true, run, paused: true };

    let steps = 0;
    while (steps < maxSteps) {
      steps += 1;
      if (run.status === 'paused') return { ok: true, run, paused: true };
      if (run.pendingChildCancels?.length) await flushPendingChildCancels(run);

      // 1. Finish waiting sub-SOP nodes whose child reached a terminal state.
      const sop = run.sopSnapshot;
      let waitingOnChild = null;
      let droveChild = false;
      for (const nodeId of sop.order) {
        const state = run.nodes[nodeId];
        if (!state || state.status !== 'waiting' || !state.childRunId) continue;
        const childLoaded = await loadRun(state.childRunId);
        if (!childLoaded.ok) {
          const failed = await handleNodeFailure(run, sop.nodes.find((item) => item.id === nodeId), {
            code: TEAM_AGENT_CODE.SUB_SOP_FAILED,
            detail: `child run ${state.childRunId} is missing`,
          });
          if (failed.done) return failed;
          continue;
        }
        const child = childLoaded.run;
        if (child.status === 'succeeded') {
          state.status = 'succeeded';
          state.finishedAt = stamp();
          state.output = { childRunId: child.id, totals: child.totals };
          state.artifacts = child.artifacts ?? [];
          pushEvent(run, 'sub_sop.finished', { nodeId, childRunId: child.id, status: 'succeeded' });
          continue;
        }
        if (child.status === 'paused') {
          run.status = 'paused';
          run.pausedFrom = 'running';
          run.pausedBy = 'sub_sop';
          run.pausedAt = stamp();
          await saveRun(run);
          return { ok: true, run, paused: true };
        }
        if (TERMINAL.has(child.status)) {
          const failed = await handleNodeFailure(run, sop.nodes.find((item) => item.id === nodeId), {
            code: TEAM_AGENT_CODE.SUB_SOP_FAILED,
            detail: `child run ${child.id} ended ${child.status}${child.error?.detail ? `: ${child.error.detail}` : ''}`,
          });
          if (failed.done) return failed;
          continue;
        }
        if (child.status === 'waiting_gate') {
          waitingOnChild = pendingGate(child);
          if (waitingOnChild) break;
        }
        // Child still running (or a resumed child with no gate): drive it one step, then re-scan
        // from the top of the loop so a child that just finished is observed before anything else.
        const childAdvanced = await advance(child.id);
        if (!childAdvanced.ok) return childAdvanced;
        droveChild = true;
        break;
      }
      if (droveChild) continue;
      if (waitingOnChild) {
        run.status = 'waiting_gate';
        await saveRun(run);
        return { ok: true, run, waitingGate: true, gate: waitingOnChild, childRunId: waitingOnChild.runId };
      }

      // 2. A pending gate on this run blocks further progress.
      const gate = pendingGate(run);
      if (gate) {
        run.status = 'waiting_gate';
        await saveRun(run);
        return { ok: true, run, waitingGate: true, gate };
      }

      // 3. Pick the next runnable node.
      const node = nextRunnable(run);
      if (!node) {
        const unfinished = sop.order.filter((id) => run.nodes[id]?.status !== 'succeeded');
        if (unfinished.length === 0) {
          run.status = 'succeeded';
          return finishRun(run);
        }
        const failedNode = unfinished.find((id) => run.nodes[id]?.status === 'failed');
        if (failedNode) {
          const state = run.nodes[failedNode];
          if (state.error?.code === TEAM_AGENT_CODE.GATE_REJECTED) {
            run.status = 'failed';
            run.error = state.error;
            run.finishedAt = stamp();
            return finishRun(run);
          }
        }
        run.status = 'failed';
        run.error = run.error ?? { code: TEAM_AGENT_CODE.RUN_STATE_INVALID, detail: `stuck on nodes: ${unfinished.join(', ')}` };
        run.finishedAt = stamp();
        return finishRun(run);
      }

      const state = run.nodes[node.id];
      state.status = 'running';
      state.startedAt = state.startedAt ?? stamp();
      await saveRun(run);

      let outcome;
      if (node.type === 'agent') {
        outcome = await executeAgentNode(run, node, state, run.workspace);
      } else if (node.type === 'script') {
        outcome = await executeScriptNode(run, node, state, run.workspace);
      } else if (node.type === 'preview') {
        outcome = await executePreviewNode(run, node, state, run.workspace);
      } else if (node.type === 'human_gate') {
        outcome = await executeHumanGate(run, node, state);
      } else if (node.type === 'sub_sop') {
        outcome = await executeSubSop(run, node, state, run.workspace);
      } else {
        outcome = { status: 'failed', failure: { code: TEAM_AGENT_CODE.SOP_INVALID, detail: `unknown node type ${node.type}` } };
      }

      if (outcome.status === 'succeeded') {
        await saveRun(run);
        continue;
      }
      if (outcome.status === 'waiting') {
        if (outcome.gate) {
          run.status = 'waiting_gate';
          await saveRun(run);
          return { ok: true, run, waitingGate: true, gate: outcome.gate };
        }
        // sub-SOP started: loop to drive the child.
        await saveRun(run);
        continue;
      }
      const failed = await handleNodeFailure(run, node, outcome.failure ?? {});
      if (failed.done) return failed;
      await saveRun(run);
      if (run.status === 'failed') return finishRun(run);
    }
    run.status = 'failed';
    run.error = { code: TEAM_AGENT_CODE.RUN_STATE_INVALID, detail: `step limit ${maxSteps} exceeded` };
    run.finishedAt = stamp();
    return finishRun(run);
  }

  // ---------------------------------------------------------------- gate decisions

  async function decideGate(gateId, { decision, by = 'human', comment = '' } = {}) {
    if (typeof gateId !== 'string' || gateId === '') return fail(TEAM_AGENT_CODE.GATE_NOT_FOUND, String(gateId));
    if (!['approved', 'rework', 'rejected'].includes(decision)) {
      return fail(TEAM_AGENT_CODE.INPUT_INVALID, 'decision must be approved|rework|rejected');
    }
    const index = store.read(`gates/${gateId}.json`);
    if (!index.ok) return fail(TEAM_AGENT_CODE.GATE_NOT_FOUND, gateId);
    const loaded = await loadRun(index.value.runId);
    if (!loaded.ok) return loaded;
    const run = loaded.run;
    const gate = run.gates?.[gateId];
    if (!gate) return fail(TEAM_AGENT_CODE.GATE_NOT_FOUND, gateId);
    if (gate.status !== 'pending') return fail(TEAM_AGENT_CODE.GATE_NOT_PENDING, gate.status);
    gate.status = decision;
    gate.decidedAt = stamp();
    gate.decidedBy = typeof by === 'string' ? by : 'human';
    gate.comment = typeof comment === 'string' ? clampText(comment, 2_000) : '';
    store.write(`gates/${gateId}.json`, { gateId, runId: run.id, nodeId: gate.nodeId, status: decision, createdAt: gate.createdAt, decidedAt: gate.decidedAt, decidedBy: gate.decidedBy, packet: gate.packet ?? null });
    pushEvent(run, 'gate.decided', { gateId, nodeId: gate.nodeId, decision, by: gate.decidedBy });

    const node = run.sopSnapshot.nodes.find((item) => item.id === gate.nodeId);
    const state = run.nodes[gate.nodeId];
    if (decision === 'approved') {
      state.status = 'succeeded';
      state.finishedAt = stamp();
      state.error = null;
      run.status = 'running';
      if (gate.comment) run.feedback.push(`[${node.id} approved] ${gate.comment}`);
      await saveRun(run);
    } else if (decision === 'rework') {
      if (gate.comment) run.feedback.push(`[${node.id} rework] ${gate.comment}`);
      const target = node.onFailure ?? depsOfNode(run.sopSnapshot, node)[0];
      if (target) {
        rollbackTo(run, { id: node.id }, target, 'gate_rework');
      } else {
        state.status = 'pending';
        state.gateId = null;
      }
      run.status = 'running';
      await flushPendingChildCancels(run);
      await saveRun(run);
    } else {
      state.status = 'failed';
      state.error = { code: TEAM_AGENT_CODE.GATE_REJECTED, detail: gate.comment || 'rejected at human gate' };
      run.status = 'failed';
      run.error = state.error;
      run.finishedAt = stamp();
      await saveRun(run);
      return finishRun(run);
    }
    return advanceUp(run.id);
  }

  /** Advance a run, then walk up the parent chain so a sub-SOP completion unlocks its parent. */
  async function advanceUp(runId) {
    let current = runId;
    let last = null;
    for (let depth = 0; depth < 16; depth += 1) {
      const res = await advance(current);
      last = res;
      if (!res.ok) return res;
      const parent = res.run?.parentRunId;
      if (!parent) break;
      const parentLoaded = await loadRun(parent);
      if (!parentLoaded.ok) break;
      // Only nudge the parent when the child is terminal or waiting; otherwise return as is.
      if (!TERMINAL.has(res.run.status) && res.run.status !== 'waiting_gate') break;
      if (res.waitingGate) {
        // Child is still waiting for a human: the parent stays blocked on it.
        return { ok: true, run: parentLoaded.run, waitingGate: true, gate: res.gate, childRunId: res.run.id };
      }
      current = parent;
    }
    return last;
  }

  // ---------------------------------------------------------------- pause / resume / takeover / cancel

  async function pauseRun(runId, { by = 'human' } = {}) {
    const loaded = await loadRun(runId);
    if (!loaded.ok) return loaded;
    const run = loaded.run;
    if (TERMINAL.has(run.status)) return fail(TEAM_AGENT_CODE.RUN_STATE_INVALID, `run is ${run.status}`);
    if (run.status === 'paused') return { ok: true, run, paused: true };
    run.pausedFrom = run.status;
    run.status = 'paused';
    run.pausedBy = by;
    run.pausedAt = stamp();
    pushEvent(run, 'run.paused', { by });
    await saveRun(run);
    return { ok: true, run, paused: true };
  }

  async function resumeRun(runId, { by = 'human' } = {}) {
    const loaded = await loadRun(runId);
    if (!loaded.ok) return loaded;
    const run = loaded.run;
    if (run.status !== 'paused' && run.status !== 'waiting_child') {
      if (run.status === 'waiting_gate') return advance(runId);
      return fail(TEAM_AGENT_CODE.RUN_STATE_INVALID, `run is ${run.status}, not paused`);
    }
    run.status = run.pausedFrom && run.pausedFrom !== 'paused' ? run.pausedFrom : 'running';
    if (run.status === 'waiting_gate' && !pendingGate(run)) run.status = 'running';
    run.pausedFrom = null;
    pushEvent(run, 'run.resumed', { by });
    await saveRun(run);
    if (run.status === 'waiting_gate') return { ok: true, run, waitingGate: true, gate: pendingGate(run) ?? undefined };
    return advanceUp(run.id);
  }

  async function takeoverRun(runId, { by = 'human' } = {}) {
    const loaded = await loadRun(runId);
    if (!loaded.ok) return loaded;
    const run = loaded.run;
    if (TERMINAL.has(run.status)) return fail(TEAM_AGENT_CODE.RUN_STATE_INVALID, `run is ${run.status}`);
    run.status = 'taken_over';
    run.takeover = { by, at: stamp() };
    run.finishedAt = run.takeover.at;
    for (const gate of Object.values(run.gates ?? {})) {
      if (gate.status === 'pending') {
        gate.status = 'superseded';
        store.write(`gates/${gate.id}.json`, { gateId: gate.id, runId: run.id, nodeId: gate.nodeId, status: 'superseded', createdAt: gate.createdAt, packet: gate.packet ?? null });
      }
    }
    if (run.workspace && typeof sandboxManager.takeover === 'function') {
      const taken = sandboxManager.takeover(run.workspace, { by });
      if (taken.ok) run.workspace = taken.workspace;
    }
    pushEvent(run, 'run.taken_over', { by });
    await saveRun(run);
    return { ok: true, run };
  }

  async function cancelRun(runId, { by = 'human', reason = '' } = {}) {
    const loaded = await loadRun(runId);
    if (!loaded.ok) return loaded;
    const run = loaded.run;
    if (TERMINAL.has(run.status)) return { ok: true, run };
    run.status = 'cancelled';
    run.finishedAt = stamp();
    run.error = { code: 'TEAM_AGENT_CANCELLED', detail: reason || `cancelled by ${by}` };
    for (const gate of Object.values(run.gates ?? {})) {
      if (gate.status === 'pending') {
        gate.status = 'superseded';
        store.write(`gates/${gate.id}.json`, { gateId: gate.id, runId: run.id, nodeId: gate.nodeId, status: 'superseded', createdAt: gate.createdAt, packet: gate.packet ?? null });
      }
    }
    for (const state of Object.values(run.nodes)) {
      if (state.childRunId) {
        const child = await loadRun(state.childRunId);
        if (child.ok && !TERMINAL.has(child.run.status)) await cancelRun(state.childRunId, { by, reason: 'parent cancelled' });
      }
    }
    pushEvent(run, 'run.cancelled', { by, reason });
    await saveRun(run);
    return { ok: true, run };
  }

  // ---------------------------------------------------------------- queries

  async function listRuns({ status, limit } = {}) {
    const listed = store.list('runs');
    const runs = [];
    if (listed.ok) {
      for (const entry of listed.entries) {
        if (!entry.endsWith('.json')) continue;
        const loaded = store.read(`runs/${entry}`);
        if (!loaded.ok) continue;
        if (status && loaded.value.status !== status) continue;
        runs.push(summarizeRun(loaded.value));
      }
    }
    runs.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    return { ok: true, runs: limit ? runs.slice(0, limit) : runs };
  }

  async function listGates({ status = 'pending' } = {}) {
    const listed = store.list('gates');
    const gates = [];
    if (listed.ok) {
      for (const entry of listed.entries) {
        if (!entry.endsWith('.json')) continue;
        const loaded = store.read(`gates/${entry}`);
        if (!loaded.ok) continue;
        if (status && loaded.value.status !== status) continue;
        gates.push(loaded.value);
      }
    }
    gates.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    return { ok: true, gates };
  }

  async function getGatePacket(gateId) {
    if (typeof gateId !== 'string' || gateId === '') return fail(TEAM_AGENT_CODE.GATE_NOT_FOUND, String(gateId));
    const index = store.read(`gates/${gateId}.json`);
    if (!index.ok) return fail(TEAM_AGENT_CODE.GATE_NOT_FOUND, gateId);
    const loaded = await loadRun(index.value.runId);
    if (!loaded.ok) return loaded;
    const run = loaded.run;
    const gate = run.gates?.[gateId];
    if (!gate) return fail(TEAM_AGENT_CODE.GATE_NOT_FOUND, gateId);
    const packet = gate.packet ?? index.value.packet ?? null;
    return {
      ok: true,
      gateId: gate.id ?? gateId,
      runId: run.id,
      nodeId: gate.nodeId,
      status: gate.status,
      prompt: gate.prompt,
      packet,
    };
  }

  return {
    createRun,
    loadRun,
    advance,
    advanceUp,
    decideGate,
    pauseRun,
    resumeRun,
    takeoverRun,
    cancelRun,
    listRuns,
    listGates,
    getGatePacket,
    summarizeRun,
    pendingGate,
  };
}

export function summarizeRun(run) {
  const nodes = run.sopSnapshot?.order?.map((id) => ({
    id,
    type: run.nodes[id]?.type,
    status: run.nodes[id]?.status,
    attempts: run.nodes[id]?.attempts ?? 0,
    artifacts: (run.nodes[id]?.artifacts ?? []).map((item) => (typeof item === 'string' ? item : item.path)),
  })) ?? [];
  return {
    id: run.id,
    title: run.title,
    sopId: run.sopId,
    sopVersion: run.sopVersion,
    requirementId: run.requirementId ?? null,
    parentRunId: run.parentRunId ?? null,
    scheduleId: run.scheduleId ?? null,
    promptPreview: typeof run.prompt === 'string' ? run.prompt.slice(0, 200) : '',
    status: run.status,
    workspace: run.workspace ? { id: run.workspace.id, node: run.workspace.node, repoPath: run.workspace.repoPath, branch: run.workspace.branch ?? null } : null,
    nodes,
    totals: run.totals,
    rollbackCount: run.rollbackCount ?? 0,
    error: run.error ?? null,
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
    finishedAt: run.finishedAt ?? null,
  };
}