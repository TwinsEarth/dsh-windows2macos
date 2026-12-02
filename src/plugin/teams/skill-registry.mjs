/**
 * Teams skill registry: the `event_driven` / `fleet_aware` layer that the portable SKILL.md
 * frontmatter cannot express.
 *
 * The generic `src/plugin/skill-registry.mjs` validates what a host loader accepts (name,
 * description, invocation flags). Teams needs three extra facts per skill: whether the user or an
 * event starts it, which W2M tools it may read, and which skill owns each fleet event. Those facts
 * live in `registry.json`, next to this module, because adding an unknown key to SKILL.md would make
 * the same file invalid for DSH and the Agent Skills loader.
 *
 * Failure policy mirrors the generic registry: a malformed entry is reported and omitted, never
 * thrown at mount time. A broken registry must not take the Teams plugin down.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { loadSkill } from '../skill-registry.mjs';

export const DEFAULT_TEAMS_REGISTRY_PATH = fileURLToPath(new URL('./registry.json', import.meta.url));
/** `src/plugin/teams/` is three levels below the package root. */
export const DEFAULT_TEAMS_SKILL_ROOT = fileURLToPath(new URL('../../../skills', import.meta.url));

const NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const EVENT_RE = /^[a-z0-9]+(?:[._:-][a-z0-9]+)*$/;
const TOOL_RE = /^w2m_[a-z0-9_]+$/;
const INVOCATIONS = new Set(['user_only', 'event_driven', 'result_driven']);
/** The umbrella's action vocabulary. `sync` and `assemble` are read-only summaries. */
export const TEAM_ACTIONS = Object.freeze(['assemble', 'dispatch', 'sync', 'review', 'reconcile', 'retro']);
/** Action -> owning skill. A caller never has to guess which file to read. */
export const ACTION_SKILL = Object.freeze({
  assemble: 'teams',
  dispatch: 'team-dispatch',
  sync: 'team-status',
  review: 'team-review',
  reconcile: 'team-reconcile',
  retro: 'team-retro',
});
const MAX_SKILLS = 32;
const MAX_EVENTS = 16;
const MAX_APPLIES = 12;

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = (value) => (typeof value === 'string' ? value.trim() : '');

function stringList(value, { pattern, max, field, problems, name }) {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    problems.push(`${name}: ${field} must be an array`);
    return [];
  }
  const list = [];
  for (const item of value) {
    const entry = text(item);
    if (entry === '' || (pattern !== null && !pattern.test(entry))) {
      problems.push(`${name}: ${field} entry ${JSON.stringify(item)} is invalid`);
      continue;
    }
    if (!list.includes(entry)) list.push(entry);
  }
  if (list.length > max) {
    problems.push(`${name}: ${field} has ${list.length} entries, over the ${max} limit`);
    return list.slice(0, max);
  }
  return list;
}

/**
 * Validate one registry entry against the real SKILL.md on disk.
 *
 * @param {unknown} raw
 * @param {{skillRoot?: string, seenEvents?: Map<string,string>}} context
 * @returns {{ok:true, skill:object}|{ok:false, problem:string}}
 */
export function validateTeamsSkill(raw, context = {}) {
  const { skillRoot = DEFAULT_TEAMS_SKILL_ROOT, seenEvents = new Map() } = context;
  if (!isRecord(raw)) return { ok: false, problem: 'entry is not an object' };
  const name = text(raw.name);
  if (!NAME_RE.test(name))
    return { ok: false, problem: `entry name ${JSON.stringify(raw.name)} is not a skill slug` };
  const problems = [];

  if (text(raw.path) !== `${name}/SKILL.md`) {
    return { ok: false, problem: `${name}: path must be exactly "${name}/SKILL.md"` };
  }
  const invocation = text(raw.invocation);
  if (!INVOCATIONS.has(invocation)) {
    return { ok: false, problem: `${name}: invocation must be user_only, event_driven, or result_driven` };
  }
  if (raw.fleet_aware !== true) {
    return { ok: false, problem: `${name}: fleet_aware must be true for a Teams skill` };
  }

  const appliesTo = stringList(raw.applies_to, {
    pattern: TOOL_RE,
    max: MAX_APPLIES,
    field: 'applies_to',
    problems,
    name,
  });
  if (appliesTo.length === 0) problems.push(`${name}: applies_to must name at least one W2M tool`);

  const triggerEvents = stringList(raw.trigger_events, {
    pattern: EVENT_RE,
    max: MAX_EVENTS,
    field: 'trigger_events',
    problems,
    name,
  });
  if (invocation === 'event_driven' && triggerEvents.length === 0) {
    problems.push(`${name}: an event_driven skill needs at least one trigger event`);
  }
  if (invocation === 'result_driven' && triggerEvents.length > 0) {
    problems.push(`${name}: a result_driven skill must not own trigger events; it runs after a W2M result`);
  }
  if (invocation === 'result_driven' && appliesTo.length === 0) {
    problems.push(`${name}: a result_driven skill must name the W2M result tools it consumes`);
  }
  for (const event of triggerEvents) {
    const owner = seenEvents.get(event);
    if (owner !== undefined && owner !== name) {
      problems.push(`${name}: event ${event} is already routed to ${owner}`);
    }
  }

  let actions = [];
  if (raw.actions !== undefined) {
    actions = stringList(raw.actions, { pattern: null, max: 8, field: 'actions', problems, name });
    for (const action of actions) {
      if (!TEAM_ACTIONS.includes(action))
        problems.push(`${name}: action ${JSON.stringify(action)} is not a Teams action`);
    }
  }

  const loaded = loadSkill(skillRoot, name);
  if (loaded.ok !== true) return { ok: false, problem: `${name}: ${loaded.problem}` };
  if (loaded.skill.model_invocable !== false) {
    return {
      ok: false,
      problem: `${name}: Teams skills must set disable-model-invocation: true; a model may not start dispatch or review`,
    };
  }

  if (problems.length > 0) return { ok: false, problem: problems.join('; ') };
  // Commit routing only after the entry is fully valid: a rejected entry must not reserve its
  // events and make a later, valid entry look like a duplicate.
  for (const event of triggerEvents) seenEvents.set(event, name);
  return {
    ok: true,
    skill: {
      name,
      description: loaded.skill.description,
      invocation,
      fleet_aware: true,
      applies_to: appliesTo,
      trigger_events: triggerEvents,
      actions,
      path: loaded.skill.path,
      body_bytes: loaded.skill.body_bytes,
      body_sha256: loaded.skill.body_sha256,
      skill: loaded.skill,
    },
  };
}

/**
 * Validate a parsed registry document. Never throws.
 *
 * @param {unknown} document
 * @param {{skillRoot?: string}} [options]
 * @returns {{ok:boolean, v:number|null, upstream:string|null, license:string|null, skills:object[], problems:string[], events:Record<string,string>}}
 */
export function validateTeamsRegistry(document, options = {}) {
  const problems = [];
  const skills = [];
  const events = {};
  if (!isRecord(document)) {
    return {
      ok: false,
      v: null,
      upstream: null,
      license: null,
      skills,
      problems: ['registry is not an object'],
      events,
    };
  }
  if (document.v !== 1) problems.push(`registry.v must be 1 (got ${JSON.stringify(document.v)})`);
  const entries = document.skills;
  if (!Array.isArray(entries) || entries.length === 0) {
    problems.push('registry.skills must be a non-empty array');
    return { ok: false, v: document.v ?? null, upstream: null, license: null, skills, problems, events };
  }
  if (entries.length > MAX_SKILLS)
    problems.push(`registry.skills has ${entries.length} entries, over the ${MAX_SKILLS} limit`);

  const seenNames = new Set();
  const seenEvents = new Map();
  for (const raw of entries.slice(0, MAX_SKILLS)) {
    const name = isRecord(raw) ? text(raw.name) : '';
    if (name !== '' && seenNames.has(name)) {
      problems.push(`${name}: duplicate registry entry`);
      continue;
    }
    const validated = validateTeamsSkill(raw, { skillRoot: options.skillRoot, seenEvents });
    if (validated.ok !== true) {
      problems.push(validated.problem);
      continue;
    }
    seenNames.add(name);
    skills.push(validated.skill);
    for (const event of validated.skill.trigger_events) events[event] = name;
  }

  return {
    ok: problems.length === 0,
    v: document.v ?? null,
    upstream: text(document.upstream) || null,
    license: text(document.license) || null,
    skills,
    problems,
    events,
  };
}

/** Read and validate the registry shipped beside this module. Missing file is a problem, not a throw. */
export function loadTeamsSkillRegistry(options = {}) {
  const file = options.file ?? DEFAULT_TEAMS_REGISTRY_PATH;
  let document;
  try {
    document = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    return {
      ok: false,
      v: null,
      upstream: null,
      license: null,
      skills: [],
      problems: [
        `registry unavailable at ${path.basename(file)} (${error?.code ?? error?.message ?? 'parse error'})`,
      ],
      events: {},
      file,
    };
  }
  return { ...validateTeamsRegistry(document, options), file };
}

/**
 * Route one event or one umbrella action to its owning skill.
 *
 * @param {object} registry result of loadTeamsSkillRegistry
 * @param {{event?: string, action?: string}} input
 * @returns {{ok:true, skill:object, matched_by:'event'|'action'}|{ok:false, code:string, detail?:object}}
 */
export function routeTeamSkill(registry, input = {}) {
  const event = text(input.event).toLowerCase();
  const action = text(input.action).toLowerCase();
  if (event === '' && action === '') return { ok: false, code: 'TEAM_SKILL_ROUTE_REQUIRED' };
  if (event !== '') {
    const owner = registry?.events?.[event];
    if (typeof owner !== 'string') return { ok: false, code: 'TEAM_SKILL_NO_MATCH', detail: { event } };
    const skill = registry.skills.find((entry) => entry.name === owner);
    if (skill === undefined) return { ok: false, code: 'TEAM_SKILL_NO_MATCH', detail: { event, owner } };
    return { ok: true, skill, matched_by: 'event' };
  }
  if (!TEAM_ACTIONS.includes(action)) {
    return { ok: false, code: 'TEAM_ACTION_INVALID', detail: { action, allowed: [...TEAM_ACTIONS] } };
  }
  const owner = ACTION_SKILL[action];
  const skill = registry?.skills?.find((entry) => entry.name === owner);
  if (skill === undefined) return { ok: false, code: 'TEAM_SKILL_NOT_REGISTERED', detail: { action, owner } };
  return { ok: true, skill, matched_by: 'action' };
}

/**
 * Route a W2M result tool to the result-driven skill that consumes it.
 *
 * This is deliberately separate from `routeTeamSkill`: an event is a fleet occurrence, while a
 * result tool is a post-processing mount point. Keeping them apart stops ShowMe from stealing a
 * `w2m_reduce.divergent` event from `team-review`.
 *
 * @param {object} registry result of loadTeamsSkillRegistry
 * @param {{result_tool?: string}} input
 */
export function routeResultSkill(registry, input = {}) {
  const tool = text(input.result_tool).toLowerCase();
  if (tool === '' || !TOOL_RE.test(tool)) {
    return {
      ok: false,
      code: 'TEAM_RESULT_TOOL_REQUIRED',
      detail: { result_tool: input.result_tool ?? null },
    };
  }
  const matches = (registry?.skills ?? []).filter(
    (entry) => entry.invocation === 'result_driven' && entry.applies_to.includes(tool),
  );
  if (matches.length === 0) return { ok: false, code: 'TEAM_SKILL_NO_MATCH', detail: { result_tool: tool } };
  if (matches.length > 1) {
    return {
      ok: false,
      code: 'TEAM_SKILL_AMBIGUOUS',
      detail: { result_tool: tool, candidates: matches.map((entry) => entry.name) },
    };
  }
  return { ok: true, skill: matches[0], matched_by: 'result' };
}

/** Tool-safe projection: metadata, no body. */
export function publicTeamsSkill(skill) {
  return {
    name: skill.name,
    description: skill.description,
    invocation: skill.invocation,
    fleet_aware: skill.fleet_aware,
    applies_to: [...skill.applies_to],
    trigger_events: [...skill.trigger_events],
    actions: [...skill.actions],
    path: skill.path,
    body_bytes: skill.body_bytes,
    body_sha256: skill.body_sha256,
  };
}

/** Case-insensitive lookup by name, used by the read action. */
export function findTeamsSkill(registry, name) {
  const slug = text(name).toLowerCase();
  if (!NAME_RE.test(slug)) return null;
  return registry?.skills?.find((entry) => entry.name === slug) ?? null;
}
