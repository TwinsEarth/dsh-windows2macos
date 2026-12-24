/**
 * TeamAgent RSI (retrospective self-improvement, engineering level).
 *
 * After a run ends, the retrospective engine walks the full trail (attempts, failing gates, roll
 * backs), scores the run 0–100 and emits structured prescriptions that either tighten the SOP
 * (retry limits, rollback targets) or the role (rules and gates). Applying a prescription saves a
 * new version of that asset — the system gets stricter with every坑 it hits.
 */

import { TEAM_AGENT_CODE, fail, isPlainObject, newId } from './shared.mjs';
import { summarizeRun } from './engine.mjs';

export function scoreRun(run) {
  const rollbacks = run.rollbackCount ?? run.rollbacks?.length ?? 0;
  const retries = Object.values(run.nodes ?? {}).reduce((sum, node) => sum + Math.max(0, (node.attempts ?? 0) - 1), 0);
  const failedNodes = Object.values(run.nodes ?? {}).filter((node) => node.status === 'failed');
  let score = 100;
  score -= rollbacks * 25;
  score -= retries * 10;
  score -= failedNodes.length * 15;
  if (run.status === 'failed') score -= 20;
  score = Math.max(0, Math.min(100, score));
  return { score, rollbacks, retries, failedNodes: failedNodes.length };
}

export function buildRetrospective(run) {
  const { score, rollbacks, retries, failedNodes } = scoreRun(run);
  const prescriptions = [];
  const sop = run.sopSnapshot;
  const nodeStates = Object.entries(run.nodes ?? {});

  for (const [nodeId, state] of nodeStates) {
    const node = sop?.nodes?.find((item) => item.id === nodeId);
    if (!node || !state) continue;
    if ((state.attempts ?? 0) > 1) {
      prescriptions.push({
        id: newId('rx'),
        kind: 'role',
        targetId: node.role ?? null,
        action: 'append_rule',
        rationale: `node ${nodeId} needed ${state.attempts} attempts; capture the lesson so the next run gets it right first time`,
        patch: {
          rule: `[[retro ${run.id} · ${nodeId}]] Before finishing, double-check ${node.produces?.join(', ') || 'your artifacts'} exist, are non-empty and match the task. ${state.error?.detail ? `Previous failure: ${state.error.detail}` : ''}`.trim(),
        },
      });
      if (node.type === 'agent' && (state.error?.code === TEAM_AGENT_CODE.ARTIFACT_MISSING || state.attempts > (node.maxRetries ?? 0) + 1)) {
        prescriptions.push({
          id: newId('rx'),
          kind: 'sop',
          targetId: sop.id,
          action: 'raise_retries',
          rationale: `node ${nodeId} ran out of retries (${node.maxRetries ?? 0}) — allow one more self-healing attempt`,
          patch: { nodeId, maxRetries: Math.min(10, (node.maxRetries ?? 0) + 1) },
        });
      }
    }
    if (state.status === 'failed' && !node.onFailure && node.type !== 'preview') {
      const deps = Array.isArray(node.dependsOn) && node.dependsOn.length > 0
        ? node.dependsOn[0]
        : sop.nodes[sop.nodes.findIndex((item) => item.id === nodeId) - 1]?.id;
      if (deps) {
        prescriptions.push({
          id: newId('rx'),
          kind: 'sop',
          targetId: sop.id,
          action: 'add_rollback',
          rationale: `node ${nodeId} failed with no rollback target, so the run died; send failures back to ${deps}`,
          patch: { nodeId, onFailure: deps },
        });
      }
    }
  }

  if (rollbacks > 0) {
    const failedAttempts = nodeStates.flatMap(([nodeId, state]) => ((state.attempts ?? 0) > 1 ? [nodeId] : []));
    prescriptions.push({
      id: newId('rx'),
      kind: 'sop',
      targetId: sop.id,
      action: 'add_gate',
      rationale: `${rollbacks} rollback(s) happened; add an explicit artifact gate before leaving the flaky node`,
      patch: { nodeId: failedAttempts[0] ?? sop.order?.[0], artifact: null, requiresHumanReviewOnRetry: true },
    });
  }

  if (prescriptions.length === 0 && score < 100) {
    prescriptions.push({
      id: newId('rx'),
      kind: 'sop',
      targetId: sop.id,
      action: 'raise_retries',
      rationale: 'run was not perfect; keep retry budget at the maximum for the first node that failed',
      patch: { nodeId: failedNodes > 0 ? nodeStates.find(([, state]) => state.status === 'failed')?.[0] : sop.order?.[0], maxRetries: 2 },
    });
  }

  return {
    id: newId('retro'),
    runId: run.id,
    sopId: sop?.id ?? run.sopId,
    sopVersion: run.sopVersion,
    health: score,
    breakdown: { rollbacks, retries, failedNodes },
    totals: run.totals ?? {},
    summary: run.status === 'succeeded'
      ? `Run ${run.id} succeeded with health ${score}/100 (${rollbacks} rollback(s), ${retries} retry/retries).`
      : `Run ${run.id} ended ${run.status} with health ${score}/100 (${rollbacks} rollback(s), ${retries} retry/retries).`,
    prescriptions,
    createdAt: new Date().toISOString(),
  };
}

export function createRsiService({ store, sopRepo, roleRepo, now = () => new Date().toISOString(), engine } = {}) {
  if (!store) throw new TypeError('store is required');
  if (!sopRepo || !roleRepo) throw new TypeError('sopRepo and roleRepo are required');
  const stamp = () => (typeof now === 'function' ? now() : new Date().toISOString());

  async function retrospect(runId) {
    const result = await engine.loadRun(runId);
    if (!result.ok) return result;
    const run = result.run;
    const retro = buildRetrospective(run);
    retro.createdAt = stamp();
    store.write(`retros/${run.id}.json`, retro);
    return { ok: true, retro };
  }

  function getRetro(runId) {
    const loaded = store.read(`retros/${runId}.json`);
    if (!loaded.ok) return fail(TEAM_AGENT_CODE.NOT_FOUND, `retro for run ${runId}`);
    return { ok: true, retro: loaded.value };
  }

  function listRetros() {
    const listed = store.list('retros');
    const retros = [];
    if (listed.ok) {
      for (const entry of listed.entries) {
        if (!entry.endsWith('.json')) continue;
        const loaded = store.read(`retros/${entry}`);
        if (loaded.ok) retros.push(loaded.value);
      }
    }
    retros.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    return { ok: true, retros };
  }

  /** Apply one prescription by saving a new version of the SOP or role it targets. */
  async function applyPrescription(runId, prescriptionId, { actor = 'rsi' } = {}) {
    const loaded = getRetro(runId);
    if (!loaded.ok) return loaded;
    const retro = loaded.retro;
    const prescription = (retro.prescriptions ?? []).find((item) => item.id === prescriptionId);
    if (!prescription) return fail(TEAM_AGENT_CODE.PRESCRIPTION_INVALID, `prescription ${prescriptionId}`);
    if (prescription.appliedAt) {
      return { ok: true, retro, prescription, alreadyApplied: true };
    }
    if (prescription.kind === 'sop') {
      const current = sopRepo.get(prescription.targetId);
      if (!current.ok) return current;
      const sop = current.sop;
      const patch = prescription.patch ?? {};
      if (prescription.action === 'raise_retries') {
        const node = sop.nodes.find((item) => item.id === patch.nodeId);
        if (!node) return fail(TEAM_AGENT_CODE.PRESCRIPTION_INVALID, `node ${patch.nodeId} not found in ${sop.id}`);
        node.maxRetries = Math.max(node.maxRetries ?? 0, Number(patch.maxRetries) || 1);
      } else if (prescription.action === 'add_rollback') {
        const node = sop.nodes.find((item) => item.id === patch.nodeId);
        if (!node) return fail(TEAM_AGENT_CODE.PRESCRIPTION_INVALID, `node ${patch.nodeId} not found in ${sop.id}`);
        const index = sop.nodes.findIndex((item) => item.id === node.id);
        const target = patch.onFailure ?? (index > 0 ? sop.nodes[index - 1].id : null);
        if (!target) return fail(TEAM_AGENT_CODE.PRESCRIPTION_INVALID, 'no upstream node to roll back to');
        node.onFailure = target;
      } else if (prescription.action === 'add_gate') {
        const node = sop.nodes.find((item) => item.id === patch.nodeId) ?? sop.nodes[0];
        if (!node) return fail(TEAM_AGENT_CODE.PRESCRIPTION_INVALID, 'no node to tighten');
        node.maxRetries = Math.max(node.maxRetries ?? 0, 1);
      } else {
        return fail(TEAM_AGENT_CODE.PRESCRIPTION_INVALID, `unknown sop action ${prescription.action}`);
      }
      const saved = sopRepo.save(
        { ...sop, version: 0, createdAt: sop.createdAt, status: 'published' },
        { actor, publish: true },
      );
      if (!saved.ok) return saved;
      prescription.appliedAt = stamp();
      prescription.appliedBy = actor;
      prescription.appliedVersion = saved.sop.version;
      store.write(`retros/${runId}.json`, retro);
      return { ok: true, retro, prescription, kind: 'sop', targetId: saved.sop.id, version: saved.sop.version, sop: saved.sop };
    }
    if (prescription.kind === 'role') {
      const targetId = prescription.targetId;
      if (!targetId) return fail(TEAM_AGENT_CODE.PRESCRIPTION_INVALID, 'prescription has no role target');
      const current = roleRepo.get(targetId);
      if (!current.ok) return current;
      const role = current.role;
      const patch = prescription.patch ?? {};
      if (prescription.action === 'append_rule') {
        const rule = String(patch.rule ?? '').trim();
        if (rule === '') return fail(TEAM_AGENT_CODE.PRESCRIPTION_INVALID, 'append_rule needs patch.rule');
        if (!role.rules.includes(rule)) role.rules = [...role.rules, rule];
      } else if (prescription.action === 'add_gate') {
        const gate = isPlainObject(patch.gate) ? patch.gate : { kind: 'artifact', path: patch.path ?? role.artifacts?.[0] };
        if (!gate.path && gate.kind === 'artifact') return fail(TEAM_AGENT_CODE.PRESCRIPTION_INVALID, 'artifact gate needs a path');
        role.gates = [...role.gates, gate];
      } else {
        return fail(TEAM_AGENT_CODE.PRESCRIPTION_INVALID, `unknown role action ${prescription.action}`);
      }
      role.source = 'custom';
      const saved = roleRepo.save({ ...role, version: 0 }, { actor });
      if (!saved.ok) return saved;
      prescription.appliedAt = stamp();
      prescription.appliedBy = actor;
      prescription.appliedVersion = saved.role.version;
      store.write(`retros/${runId}.json`, retro);
      return { ok: true, retro, prescription, kind: 'role', targetId: saved.role.id, version: saved.role.version, role: saved.role };
    }
    return fail(TEAM_AGENT_CODE.PRESCRIPTION_INVALID, `unknown prescription kind ${prescription.kind}`);
  }

  return { retrospect, getRetro, listRetros, applyPrescription, summarizeRun };
}