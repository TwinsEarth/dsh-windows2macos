/**
 * TeamAgent roles: a reusable agent definition = prompt + executor + model + rules + skills +
 * MCP tools + artifacts + gates. Four builtin roles cover the planning → implementation → test →
 * review chain; every save appends an immutable version so a SOP run can be reproduced against
 * the exact role text it ran with.
 */

import { TEAM_AGENT_CODE, clampText, fail, isPlainObject } from './shared.mjs';
import { isExecutorId, listExecutors } from './executors.mjs';

export const ROLE_ID_PATTERN = /^[a-z][a-z0-9-]{1,47}$/;
export const GATE_KINDS = Object.freeze(['artifact', 'command', 'review']);

function isSafeRelPath(value) {
  if (typeof value !== 'string' || value.trim() === '') return false;
  const cleaned = value.replace(/\\/g, '/');
  if (cleaned.startsWith('/') || /^[A-Za-z]:/.test(cleaned)) return false;
  return !cleaned.split('/').some((part) => part === '' || part === '.' || part === '..');
}

export function validateRole(input, { now } = {}) {
  if (!isPlainObject(input)) return fail(TEAM_AGENT_CODE.ROLE_INVALID, 'role must be an object');
  const id = typeof input.id === 'string' ? input.id.trim() : '';
  if (!ROLE_ID_PATTERN.test(id)) {
    return fail(TEAM_AGENT_CODE.ROLE_INVALID, 'id must match /^[a-z][a-z0-9-]{1,47}$/');
  }
  const name = typeof input.name === 'string' && input.name.trim() !== '' ? input.name.trim() : id;
  const prompt = typeof input.prompt === 'string' ? input.prompt.trim() : '';
  if (prompt === '') return fail(TEAM_AGENT_CODE.ROLE_INVALID, 'prompt is required');
  const executor = typeof input.executor === 'string' && input.executor !== '' ? input.executor : 'codebuddy';
  if (!isExecutorId(executor)) return fail(TEAM_AGENT_CODE.ROLE_INVALID, `unknown executor ${executor}`);
  const model = typeof input.model === 'string' ? input.model.trim() : '';
  const effort = typeof input.effort === 'string' ? input.effort.trim() : '';
  const rules = Array.isArray(input.rules) ? input.rules.map((rule) => String(rule).trim()).filter(Boolean) : [];
  const skills = Array.isArray(input.skills) ? input.skills.map(String) : [];
  const mcpTools = Array.isArray(input.mcpTools) ? input.mcpTools.map(String) : [];
  const artifacts = Array.isArray(input.artifacts) ? input.artifacts.map(String) : [];
  for (const artifact of artifacts) {
    if (!isSafeRelPath(artifact)) {
      return fail(TEAM_AGENT_CODE.ROLE_INVALID, `artifact path is not a safe relative path: ${artifact}`);
    }
  }
  const gates = [];
  for (const gate of Array.isArray(input.gates) ? input.gates : []) {
    if (!isPlainObject(gate) || !GATE_KINDS.includes(gate.kind)) {
      return fail(TEAM_AGENT_CODE.ROLE_INVALID, `gate.kind must be one of ${GATE_KINDS.join('|')}`);
    }
    if (gate.kind === 'artifact' && !isSafeRelPath(gate.path)) {
      return fail(TEAM_AGENT_CODE.ROLE_INVALID, 'artifact gate needs a safe relative path');
    }
    if (gate.kind === 'command' && (typeof gate.cmd !== 'string' || gate.cmd.trim() === '')) {
      return fail(TEAM_AGENT_CODE.ROLE_INVALID, 'command gate needs a cmd string');
    }
    if (gate.kind === 'review' && gate.prompt !== undefined && typeof gate.prompt !== 'string') {
      return fail(TEAM_AGENT_CODE.ROLE_INVALID, 'review gate prompt must be a string');
    }
    gates.push({ ...gate });
  }
  const timestamp = now ?? new Date().toISOString();
  return {
    ok: true,
    role: {
      id,
      name,
      description: typeof input.description === 'string' ? input.description : '',
      prompt: clampText(prompt, 16_000),
      executor,
      model,
      effort,
      rules,
      skills,
      mcpTools,
      artifacts,
      gates,
      tags: Array.isArray(input.tags) ? input.tags.map(String) : [],
      version: Number.isInteger(input.version) && input.version > 0 ? input.version : 0,
      source: input.source === 'builtin' ? 'builtin' : 'custom',
      createdAt: typeof input.createdAt === 'string' ? input.createdAt : timestamp,
      updatedAt: timestamp,
    },
  };
}

export function builtinRoles(now) {
  const timestamp = now ?? new Date().toISOString();
  const specs = [
    {
      id: 'planner',
      name: 'Planner',
      description: 'Turns a requirement into an implementation plan with acceptance criteria.',
      prompt:
        'You are the planning role. Read the requirement and the repository, then write plan.md with ' +
        'scope, affected files, step-by-step approach, risks and acceptance criteria. Do not edit code.',
      executor: 'codebuddy',
      artifacts: ['plan.md'],
      gates: [{ kind: 'artifact', path: 'plan.md' }],
    },
    {
      id: 'implementer',
      name: 'Implementer',
      description: 'Implements the plan in the repository and records what changed.',
      prompt:
        'You are the implementation role. Follow plan.md, make the smallest correct change in the ' +
        'repository, then write implementation.md listing every changed file and how it was verified.',
      executor: 'codebuddy',
      artifacts: ['implementation.md'],
      gates: [{ kind: 'artifact', path: 'implementation.md' }],
    },
    {
      id: 'tester',
      name: 'Tester',
      description: 'Runs the project test suite and records an objective test report.',
      prompt:
        'You are the testing role. Run the repository test suite, fix nothing silently, and write ' +
        'test-report.md with the exact commands, pass/fail counts and any failing output.',
      executor: 'codebuddy',
      artifacts: ['test-report.md'],
      gates: [{ kind: 'artifact', path: 'test-report.md' }],
    },
    {
      id: 'reviewer',
      name: 'Reviewer',
      description: 'Reviews the change against the plan and writes a review verdict.',
      prompt:
        'You are the review role. Compare the change with plan.md and the acceptance criteria, then ' +
        'write review.md with blocking findings, non-blocking notes and a PASS/FAIL verdict.',
      executor: 'codebuddy',
      artifacts: ['review.md'],
      gates: [{ kind: 'artifact', path: 'review.md' }],
    },
  ];
  return specs.map((spec) => ({
    ...spec,
    model: '',
    effort: '',
    rules: [],
    skills: [],
    mcpTools: [],
    tags: ['builtin'],
    version: 1,
    source: 'builtin',
    createdAt: timestamp,
    updatedAt: timestamp,
  }));
}

/**
 * Versioned role repository. Builtin roles are seeds: they exist only until a custom version of
 * the same id is saved, after which the stored versions win.
 */
export function createRoleRepository({ store, now, builtins } = {}) {
  if (!store) throw new TypeError('store is required');
  const stamp = () => (typeof now === 'function' ? now() : new Date().toISOString());
  const builtinList = typeof builtins === 'function' ? builtins : () => builtinRoles(stamp());
  const builtinMap = () => new Map(builtinList().map((role) => [role.id, role]));

  function readIndex() {
    const index = store.read('roles/index.json');
    const ids = index.ok && Array.isArray(index.value?.ids) ? index.value.ids.filter((id) => ROLE_ID_PATTERN.test(id)) : [];
    return ids;
  }

  function writeIndex(ids) {
    return store.write('roles/index.json', { ids: [...new Set(ids)].sort() });
  }

  function versionNumbers(id) {
    const listed = store.list(`roles/${id}`);
    if (!listed.ok) return [];
    return listed.entries
      .map((name) => /^(\d+)\.json$/.exec(name))
      .filter(Boolean)
      .map((match) => Number(match[1]))
      .sort((a, b) => a - b);
  }

  function get(id, version) {
    if (typeof id !== 'string' || !ROLE_ID_PATTERN.test(id)) return fail(TEAM_AGENT_CODE.ROLE_INVALID, String(id));
    const versions = versionNumbers(id);
    if (versions.length > 0) {
      const wanted = version === undefined ? versions[versions.length - 1] : Number(version);
      if (!versions.includes(wanted)) return fail(TEAM_AGENT_CODE.NOT_FOUND, `role ${id}@${version}`);
      const loaded = store.read(`roles/${id}/${wanted}.json`);
      if (!loaded.ok) return loaded;
      return { ok: true, role: loaded.value };
    }
    const builtin = builtinMap().get(id);
    if (builtin) {
      if (version !== undefined && Number(version) !== builtin.version) {
        return fail(TEAM_AGENT_CODE.NOT_FOUND, `role ${id}@${version}`);
      }
      return { ok: true, role: builtin };
    }
    return fail(TEAM_AGENT_CODE.NOT_FOUND, `role ${id}`);
  }

  function versions(id) {
    if (typeof id !== 'string' || !ROLE_ID_PATTERN.test(id)) return fail(TEAM_AGENT_CODE.ROLE_INVALID, String(id));
    const stored = versionNumbers(id);
    if (stored.length > 0) return { ok: true, versions: stored };
    const builtin = builtinMap().get(id);
    if (builtin) return { ok: true, versions: [builtin.version] };
    return fail(TEAM_AGENT_CODE.NOT_FOUND, `role ${id}`);
  }

  function list() {
    const ids = new Set([...builtinList().map((role) => role.id), ...readIndex()]);
    const out = [];
    for (const id of [...ids].sort()) {
      const current = get(id);
      if (!current.ok) continue;
      const role = current.role;
      out.push({
        id: role.id,
        name: role.name,
        description: role.description,
        executor: role.executor,
        model: role.model,
        version: role.version,
        artifacts: role.artifacts,
        gates: role.gates.length,
        source: role.source,
      });
    }
    return { ok: true, roles: out, executors: listExecutors().map((executor) => executor.id) };
  }

  function save(input, { actor } = {}) {
    const validated = validateRole({ ...(input ?? {}), version: 0 }, { now: stamp() });
    if (!validated.ok) return validated;
    const role = validated.role;
    const previous = versionNumbers(role.id);
    const previousVersion = previous.length > 0 ? previous[previous.length - 1] : 0;
    role.version = previousVersion + 1;
    role.updatedAt = stamp();
    role.updatedBy = typeof actor === 'string' ? actor : role.updatedBy ?? null;
    const written = store.write(`roles/${role.id}/${role.version}.json`, role);
    if (!written.ok) return written;
    const ids = readIndex();
    if (!ids.includes(role.id)) ids.push(role.id);
    const indexed = writeIndex(ids);
    if (!indexed.ok) return indexed;
    return { ok: true, role, previousVersion };
  }

  return { get, list, save, versions };
}