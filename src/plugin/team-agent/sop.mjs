/**
 * TeamAgent SOPs: a DAG of nodes that declare artifacts and dependencies, failed nodes that can
 * roll back to an upstream node, and an immutable version history with a published pointer.
 *
 * Five node types mirror LoopForge: agent, script, human_gate, sub_sop and preview.
 */

import { TEAM_AGENT_CODE, clampText, fail, isPlainObject } from './shared.mjs';

export const SOP_NODE_TYPES = Object.freeze(['agent', 'script', 'human_gate', 'sub_sop', 'preview']);
export const SOP_ID_PATTERN = /^[a-z][a-z0-9-]{1,47}$/;
export const NODE_ID_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/;
const ROLE_ID_PATTERN = /^[a-z][a-z0-9-]{1,47}$/;

function isSafeRelPath(value) {
  if (typeof value !== 'string' || value.trim() === '') return false;
  const cleaned = value.replace(/\\/g, '/');
  if (cleaned.startsWith('/') || /^[A-Za-z]:/.test(cleaned)) return false;
  return !cleaned.split('/').some((part) => part === '' || part === '.' || part === '..');
}

/** Dependencies of a node: explicit `dependsOn`, otherwise the previous node in the array. */
function depsOf(nodes, index) {
  const node = nodes[index];
  if (Array.isArray(node.dependsOn) && node.dependsOn.length > 0) return node.dependsOn;
  return index === 0 ? [] : [nodes[index - 1].id];
}

/** Kahn's algorithm, stable against the declaration order. */
export function topoOrder(nodes) {
  if (!Array.isArray(nodes) || nodes.length === 0) return fail(TEAM_AGENT_CODE.SOP_INVALID, 'nodes are required');
  const ids = nodes.map((node) => node.id);
  const indegree = new Map(ids.map((id) => [id, 0]));
  const outgoing = new Map(ids.map((id) => [id, []]));
  nodes.forEach((node, index) => {
    for (const dep of depsOf(nodes, index)) {
      if (!indegree.has(dep)) return;
      indegree.set(node.id, indegree.get(node.id) + 1);
      outgoing.get(dep).push(node.id);
    }
  });
  const ready = ids.filter((id) => indegree.get(id) === 0);
  const order = [];
  while (ready.length > 0) {
    const id = ready.shift();
    order.push(id);
    for (const next of outgoing.get(id)) {
      indegree.set(next, indegree.get(next) - 1);
      if (indegree.get(next) === 0) {
        // Insert keeping declaration order so the graph reads top-to-bottom.
        const at = ready.findIndex((candidate) => ids.indexOf(candidate) > ids.indexOf(next));
        if (at === -1) ready.push(next);
        else ready.splice(at, 0, next);
      }
    }
  }
  if (order.length !== ids.length) {
    return fail(TEAM_AGENT_CODE.SOP_CYCLE, `cycle among: ${ids.filter((id) => !order.includes(id)).join(', ')}`);
  }
  return { ok: true, order };
}

/** Transitive upstream set of `id` (not including `id`). */
export function ancestorsOf(nodes, id) {
  const byId = new Map(nodes.map((node, index) => [node.id, { node, index }]));
  const seen = new Set();
  const stack = [...(byId.get(id) ? depsOf(nodes, byId.get(id).index) : [])];
  while (stack.length > 0) {
    const current = stack.pop();
    if (seen.has(current) || current === id) continue;
    seen.add(current);
    const entry = byId.get(current);
    if (entry) stack.push(...depsOf(nodes, entry.index));
  }
  return seen;
}

/** Transitive downstream set of `id` (not including `id`). */
export function downstreamOf(nodes, id) {
  const children = new Map(nodes.map((node) => [node.id, []]));
  nodes.forEach((node, index) => {
    for (const dep of depsOf(nodes, index)) children.get(dep)?.push(node.id);
  });
  const seen = new Set();
  const stack = [...(children.get(id) ?? [])];
  while (stack.length > 0) {
    const current = stack.pop();
    if (seen.has(current)) continue;
    seen.add(current);
    stack.push(...(children.get(current) ?? []));
  }
  return seen;
}

export function validateSop(input, { now } = {}) {
  if (!isPlainObject(input)) return fail(TEAM_AGENT_CODE.SOP_INVALID, 'sop must be an object');
  const id = typeof input.id === 'string' ? input.id.trim() : '';
  if (!SOP_ID_PATTERN.test(id)) return fail(TEAM_AGENT_CODE.SOP_INVALID, 'id must match /^[a-z][a-z0-9-]{1,47}$/');
  if (!Array.isArray(input.nodes) || input.nodes.length === 0) {
    return fail(TEAM_AGENT_CODE.SOP_INVALID, 'nodes must be a non-empty array');
  }
  const seen = new Set();
  const nodes = [];
  for (const raw of input.nodes) {
    if (!isPlainObject(raw)) return fail(TEAM_AGENT_CODE.SOP_INVALID, 'each node must be an object');
    const nodeId = typeof raw.id === 'string' ? raw.id.trim() : '';
    if (!NODE_ID_PATTERN.test(nodeId)) {
      return fail(TEAM_AGENT_CODE.SOP_INVALID, `node id invalid: ${raw.id}`);
    }
    if (seen.has(nodeId)) return fail(TEAM_AGENT_CODE.SOP_INVALID, `duplicate node id ${nodeId}`);
    seen.add(nodeId);
    const type = raw.type;
    if (!SOP_NODE_TYPES.includes(type)) {
      return fail(TEAM_AGENT_CODE.SOP_INVALID, `node ${nodeId}: type must be one of ${SOP_NODE_TYPES.join('|')}`);
    }
    const node = { id: nodeId, type };
    if (typeof raw.label === 'string') node.label = raw.label;
    if (typeof raw.description === 'string') node.description = raw.description;
    if (type === 'agent') {
      const role = typeof raw.role === 'string' ? raw.role.trim() : '';
      if (!ROLE_ID_PATTERN.test(role)) return fail(TEAM_AGENT_CODE.SOP_INVALID, `node ${nodeId}: role is required`);
      node.role = role;
    }
    if (type === 'script') {
      const script = typeof raw.script === 'string' ? raw.script.trim() : '';
      if (script === '') return fail(TEAM_AGENT_CODE.SOP_INVALID, `node ${nodeId}: script is required`);
      node.script = clampText(script, 8_000);
    }
    if (type === 'preview') {
      if (raw.script !== undefined && (typeof raw.script !== 'string' || raw.script.trim() === '')) {
        return fail(TEAM_AGENT_CODE.SOP_INVALID, `node ${nodeId}: preview script must be a non-empty string`);
      }
      if (typeof raw.script === 'string') node.script = clampText(raw.script.trim(), 8_000);
      if (raw.onFailure !== undefined) {
        return fail(TEAM_AGENT_CODE.SOP_INVALID, `node ${nodeId}: preview nodes cannot declare onFailure`);
      }
    }
    if (type === 'sub_sop') {
      const sop = typeof raw.sop === 'string' ? raw.sop.trim() : '';
      if (!SOP_ID_PATTERN.test(sop)) return fail(TEAM_AGENT_CODE.SOP_INVALID, `node ${nodeId}: sop is required`);
      if (sop === id) return fail(TEAM_AGENT_CODE.SUB_SOP_INVALID, `node ${nodeId}: a sub-SOP cannot reference itself`);
      node.sop = sop;
      if (Number.isInteger(raw.version) && raw.version > 0) node.version = raw.version;
    }
    if (type === 'human_gate') {
      if (typeof raw.prompt === 'string') node.prompt = clampText(raw.prompt, 4_000);
    }
    if (raw.dependsOn !== undefined) {
      if (!Array.isArray(raw.dependsOn) || raw.dependsOn.some((dep) => typeof dep !== 'string')) {
        return fail(TEAM_AGENT_CODE.SOP_INVALID, `node ${nodeId}: dependsOn must be a string array`);
      }
      node.dependsOn = [...raw.dependsOn];
    }
    const produces = raw.produces === undefined ? [] : raw.produces;
    if (!Array.isArray(produces)) return fail(TEAM_AGENT_CODE.SOP_INVALID, `node ${nodeId}: produces must be an array`);
    for (const artifact of produces) {
      if (!isSafeRelPath(artifact)) {
        return fail(TEAM_AGENT_CODE.SOP_INVALID, `node ${nodeId}: produces path is not safe: ${artifact}`);
      }
    }
    node.produces = [...new Set(produces)];
    const maxRetries = raw.maxRetries === undefined ? 0 : raw.maxRetries;
    if (!Number.isInteger(maxRetries) || maxRetries < 0 || maxRetries > 10) {
      return fail(TEAM_AGENT_CODE.SOP_INVALID, `node ${nodeId}: maxRetries must be an integer 0..10`);
    }
    node.maxRetries = maxRetries;
    if (raw.verify !== undefined) {
      if (type !== 'agent' && type !== 'script') {
        return fail(TEAM_AGENT_CODE.SOP_INVALID, `node ${nodeId}: only agent and script nodes can declare verify commands`);
      }
      if (!Array.isArray(raw.verify) || raw.verify.length > 10) {
        return fail(TEAM_AGENT_CODE.SOP_INVALID, `node ${nodeId}: verify must be an array of at most 10 commands`);
      }
      node.verify = [];
      for (const item of raw.verify) {
        const cmd = typeof item === 'string' ? item.trim() : isPlainObject(item) && typeof item.cmd === 'string' ? item.cmd.trim() : '';
        if (cmd === '') return fail(TEAM_AGENT_CODE.SOP_INVALID, `node ${nodeId}: verify command must be a non-empty string`);
        const check = { cmd: clampText(cmd, 2_000) };
        if (isPlainObject(item) && typeof item.name === 'string' && item.name.trim() !== '') check.name = item.name.trim();
        node.verify.push(check);
      }
    }
    if (raw.onFailure !== undefined) {
      if (typeof raw.onFailure !== 'string' || raw.onFailure.trim() === '') {
        return fail(TEAM_AGENT_CODE.SOP_INVALID, `node ${nodeId}: onFailure must be a node id`);
      }
      node.onFailure = raw.onFailure.trim();
    }
    nodes.push(node);
  }
  for (const node of nodes) {
    if (node.dependsOn) {
      for (const dep of node.dependsOn) {
        if (!seen.has(dep)) return fail(TEAM_AGENT_CODE.SOP_INVALID, `node ${node.id}: unknown dependency ${dep}`);
        if (dep === node.id) return fail(TEAM_AGENT_CODE.SOP_INVALID, `node ${node.id}: depends on itself`);
      }
    }
  }
  const ordered = topoOrder(nodes);
  if (!ordered.ok) return ordered;
  for (const node of nodes) {
    if (node.onFailure !== undefined) {
      if (node.type === 'preview') return fail(TEAM_AGENT_CODE.SOP_INVALID, `node ${node.id}: preview cannot roll back`);
      const ancestors = ancestorsOf(nodes, node.id);
      if (!ancestors.has(node.onFailure)) {
        return fail(
          TEAM_AGENT_CODE.SOP_INVALID,
          `node ${node.id}: onFailure ${node.onFailure} is not an upstream ancestor`,
        );
      }
    }
  }
  const timestamp = now ?? new Date().toISOString();
  return {
    ok: true,
    sop: {
      id,
      name: typeof input.name === 'string' && input.name.trim() !== '' ? input.name.trim() : id,
      description: typeof input.description === 'string' ? input.description : '',
      status: input.status === 'published' ? 'published' : 'draft',
      version: Number.isInteger(input.version) && input.version > 0 ? input.version : 0,
      nodes,
      order: ordered.order,
      tags: Array.isArray(input.tags) ? input.tags.map(String) : [],
      createdAt: typeof input.createdAt === 'string' ? input.createdAt : timestamp,
      updatedAt: timestamp,
    },
  };
}

export function toGraph(sop) {
  const nodes = sop.nodes;
  const edges = [];
  nodes.forEach((node, index) => {
    for (const dep of depsOf(nodes, index)) edges.push({ from: dep, to: node.id, kind: 'dependency' });
    if (node.onFailure) edges.push({ from: node.id, to: node.onFailure, kind: 'rollback' });
  });
  return {
    nodes: nodes.map((node) => ({
      id: node.id,
      type: node.type,
      label: node.label ?? node.id,
      role: node.role ?? null,
      produces: node.produces ?? [],
      maxRetries: node.maxRetries ?? 0,
      verify: node.verify ?? [],
      onFailure: node.onFailure ?? null,
    })),
    edges,
  };
}

export function builtinSops(now) {
  const timestamp = now ?? new Date().toISOString();
  const seeds = [
    {
      id: 'backend',
      name: 'Backend delivery',
      description: 'Plan, implement, test, review, human approval and preview for backend work.',
      tags: ['builtin', 'backend'],
      nodes: [
        { id: 'plan', type: 'agent', role: 'planner', produces: ['plan.md'] },
        { id: 'implement', type: 'agent', role: 'implementer', produces: ['implementation.md'] },
        { id: 'test', type: 'agent', role: 'tester', produces: ['test-report.md'], onFailure: 'implement', maxRetries: 1 },
        { id: 'review', type: 'agent', role: 'reviewer', produces: ['review.md'], onFailure: 'implement' },
        { id: 'approve', type: 'human_gate', prompt: 'Review plan.md, review.md and test-report.md, then approve or rework.', produces: ['approval.json'], onFailure: 'implement' },
        { id: 'preview', type: 'preview', script: 'npm run build', produces: ['preview.json'] },
      ],
    },
    {
      id: 'frontend',
      name: 'Frontend delivery',
      description: 'Plan, implement, test, approve and preview for frontend work.',
      tags: ['builtin', 'frontend'],
      nodes: [
        { id: 'plan', type: 'agent', role: 'planner', produces: ['plan.md'] },
        { id: 'implement', type: 'agent', role: 'implementer', produces: ['implementation.md'] },
        { id: 'test', type: 'agent', role: 'tester', produces: ['test-report.md'], onFailure: 'implement', maxRetries: 1 },
        { id: 'approve', type: 'human_gate', prompt: 'Approve the UI change or send it back to implementation.', onFailure: 'implement', produces: ['approval.json'] },
        { id: 'preview', type: 'preview', script: 'npm run build', produces: ['preview.json'] },
      ],
    },
    {
      id: 'bugfix',
      name: 'Bug fix',
      description: 'Triage, fix, test and review a bug report.',
      tags: ['builtin', 'bugfix'],
      nodes: [
        { id: 'triage', type: 'agent', role: 'planner', produces: ['plan.md'] },
        { id: 'fix', type: 'agent', role: 'implementer', produces: ['implementation.md'] },
        { id: 'test', type: 'agent', role: 'tester', produces: ['test-report.md'], onFailure: 'fix', maxRetries: 1 },
        { id: 'review', type: 'agent', role: 'reviewer', produces: ['review.md'], onFailure: 'fix' },
      ],
    },
    {
      id: 'product',
      name: 'Product proposal',
      description: 'Clarify, write the product spec, review it and wait for human approval.',
      tags: ['builtin', 'product'],
      nodes: [
        { id: 'clarify', type: 'agent', role: 'planner', produces: ['plan.md'] },
        { id: 'spec', type: 'agent', role: 'implementer', produces: ['implementation.md'] },
        { id: 'review', type: 'agent', role: 'reviewer', produces: ['review.md'], onFailure: 'spec' },
        { id: 'approve', type: 'human_gate', prompt: 'Approve the product spec or send it back for rework.', onFailure: 'spec', produces: ['approval.json'] },
      ],
    },
  ];
  return seeds.map((seed) => ({
    ...seed,
    status: 'published',
    version: 1,
    source: 'builtin',
    createdAt: timestamp,
    updatedAt: timestamp,
  }));
}

export function createSopRepository({ store, now, builtins } = {}) {
  if (!store) throw new TypeError('store is required');
  const stamp = () => (typeof now === 'function' ? now() : new Date().toISOString());
  const builtinList = typeof builtins === 'function' ? builtins : () => builtinSops(stamp());
  const builtinMap = () => new Map(builtinList().map((sop) => [sop.id, sop]));

  function readIndex() {
    const index = store.read('sops/index.json');
    return index.ok && Array.isArray(index.value?.ids) ? index.value.ids.filter((id) => SOP_ID_PATTERN.test(id)) : [];
  }

  function writeIndex(ids) {
    return store.write('sops/index.json', { ids: [...new Set(ids)].sort() });
  }

  function versionNumbers(id) {
    const listed = store.list(`sops/${id}`);
    if (!listed.ok) return [];
    return listed.entries
      .map((name) => /^(\d+)\.json$/.exec(name))
      .filter(Boolean)
      .map((match) => Number(match[1]))
      .sort((a, b) => a - b);
  }

  function get(id, version) {
    if (typeof id !== 'string' || !SOP_ID_PATTERN.test(id)) return fail(TEAM_AGENT_CODE.SOP_INVALID, String(id));
    const versions = versionNumbers(id);
    if (versions.length > 0) {
      const wanted = version === undefined ? versions[versions.length - 1] : Number(version);
      if (!versions.includes(wanted)) return fail(TEAM_AGENT_CODE.NOT_FOUND, `sop ${id}@${version}`);
      const loaded = store.read(`sops/${id}/${wanted}.json`);
      if (!loaded.ok) return loaded;
      return { ok: true, sop: loaded.value };
    }
    const builtin = builtinMap().get(id);
    if (builtin) {
      if (version !== undefined && Number(version) !== builtin.version) {
        return fail(TEAM_AGENT_CODE.NOT_FOUND, `sop ${id}@${version}`);
      }
      return { ok: true, sop: builtin };
    }
    return fail(TEAM_AGENT_CODE.SOP_NOT_FOUND, `sop ${id}`);
  }

  function getPublished(id) {
    if (typeof id !== 'string' || !SOP_ID_PATTERN.test(id)) return fail(TEAM_AGENT_CODE.SOP_INVALID, String(id));
    const pointer = store.read(`sops/${id}/published.json`);
    if (pointer.ok && Number.isInteger(pointer.value?.version)) {
      const loaded = get(id, pointer.value.version);
      if (loaded.ok) return loaded;
    }
    // No pointer: the highest stored version marked published wins.
    const versions = versionNumbers(id);
    for (let index = versions.length - 1; index >= 0; index -= 1) {
      const loaded = store.read(`sops/${id}/${versions[index]}.json`);
      if (loaded.ok && loaded.value?.status === 'published') return { ok: true, sop: loaded.value };
    }
    const builtin = builtinMap().get(id);
    if (builtin) return { ok: true, sop: builtin };
    return fail(TEAM_AGENT_CODE.SOP_NOT_PUBLISHED, `sop ${id} has no published version`);
  }

  function versions(id) {
    if (typeof id !== 'string' || !SOP_ID_PATTERN.test(id)) return fail(TEAM_AGENT_CODE.SOP_INVALID, String(id));
    const stored = versionNumbers(id);
    if (stored.length > 0) return { ok: true, versions: stored };
    const builtin = builtinMap().get(id);
    if (builtin) return { ok: true, versions: [builtin.version] };
    return fail(TEAM_AGENT_CODE.SOP_NOT_FOUND, `sop ${id}`);
  }

  function list() {
    const ids = new Set([...builtinList().map((sop) => sop.id), ...readIndex()]);
    const out = [];
    for (const id of [...ids].sort()) {
      const latest = get(id);
      if (!latest.ok) continue;
      const published = getPublished(id);
      const sop = latest.sop;
      out.push({
        id: sop.id,
        name: sop.name,
        description: sop.description,
        version: sop.version,
        status: sop.status,
        publishedVersion: published.ok ? published.sop.version : null,
        nodes: sop.nodes.length,
        nodeTypes: [...new Set(sop.nodes.map((node) => node.type))],
        tags: sop.tags ?? [],
        source: sop.source ?? 'custom',
      });
    }
    return { ok: true, sops: out };
  }

  function save(input, { actor, publish = false } = {}) {
    const timestamp = stamp();
    const validated = validateSop({ ...(input ?? {}), version: 0 }, { now: timestamp });
    if (!validated.ok) return validated;
    const sop = validated.sop;
    const previous = versionNumbers(sop.id);
    const builtin = builtinMap().get(sop.id);
    const previousVersion = previous.length > 0 ? previous[previous.length - 1] : builtin ? builtin.version : 0;
    sop.version = previousVersion + 1;
    sop.status = publish || input?.status === 'published' ? 'published' : 'draft';
    sop.source = 'custom';
    sop.updatedAt = timestamp;
    sop.updatedBy = typeof actor === 'string' ? actor : null;
    const written = store.write(`sops/${sop.id}/${sop.version}.json`, sop);
    if (!written.ok) return written;
    if (sop.status === 'published') {
      const pointer = store.write(`sops/${sop.id}/published.json`, {
        version: sop.version,
        publishedAt: timestamp,
      });
      if (!pointer.ok) return pointer;
    }
    const ids = readIndex();
    if (!ids.includes(sop.id)) ids.push(sop.id);
    const indexed = writeIndex(ids);
    if (!indexed.ok) return indexed;
    return { ok: true, sop, previousVersion };
  }

  function publish(id, version) {
    if (typeof id !== 'string' || !SOP_ID_PATTERN.test(id)) return fail(TEAM_AGENT_CODE.SOP_INVALID, String(id));
    const versionsList = versions(id);
    if (!versionsList.ok) return versionsList;
    const wanted = version === undefined ? versionsList.versions[versionsList.versions.length - 1] : Number(version);
    if (!versionsList.versions.includes(wanted)) return fail(TEAM_AGENT_CODE.NOT_FOUND, `sop ${id}@${version}`);
    const loaded = get(id, wanted);
    if (!loaded.ok) return loaded;
    const timestamp = stamp();
    const sop = { ...loaded.sop, status: 'published', updatedAt: timestamp };
    if (versionNumbers(id).length > 0) {
      const written = store.write(`sops/${id}/${wanted}.json`, sop);
      if (!written.ok) return written;
    }
    const pointer = store.write(`sops/${id}/published.json`, { version: wanted, publishedAt: timestamp });
    if (!pointer.ok) return pointer;
    const ids = readIndex();
    if (!ids.includes(id)) ids.push(id);
    const indexed = writeIndex(ids);
    if (!indexed.ok) return indexed;
    return { ok: true, sop, version: wanted };
  }

  function validate(input) {
    return validateSop(input, { now: stamp() });
  }

  return { get, getPublished, list, save, publish, versions, validate };
}