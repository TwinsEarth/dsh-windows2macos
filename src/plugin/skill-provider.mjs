/**
 * Mounts the W2M `skills/` directory into the host's own skill registry.
 *
 * The `skills/` files are the registry: a new directory is a new skill, and no code change is
 * needed. This module is only the bridge between that directory and DSH's `skills` service.
 *
 * It is optional in the same sense as the browser routes: the plugin declares `skills` with
 * `ctx.inject`, so a host without the service still gets every W2M tool, and a host with it gets
 * the seven (or more) skills in the same catalog the agent already reads. The status object is
 * mutated in place after the service arrives, because Cordis may activate sibling services while
 * this plugin's `apply` is still running.
 */
import path from 'node:path';
import { loadSkillRegistry, readSkill } from './skill-registry.mjs';

/** The provider name the host sees. Stable so a reload replaces rather than duplicates. */
export const SKILL_PROVIDER = 'w2m-plugin';

/**
 * The provider's sort rank. DSH's bundled skills use 600; a plugin contributes below that so a
 * host skill of the same name still wins, and above the user layer's lowest ranks.
 */
export const SKILL_RANK = 500;

function invocationOf(skill) {
  return {
    modelInvocable: skill.model_invocable !== false,
    userInvocable: skill.user_invocable !== false,
  };
}

function candidateOf(skill, root) {
  const directory = path.join(root, skill.name);
  return {
    name: skill.name,
    description: skill.description,
    invocation: invocationOf(skill),
    provider: SKILL_PROVIDER,
    source: 'plugin',
    rank: SKILL_RANK,
    resourceBase: { kind: 'directory', path: directory },
    locator: path.join(directory, 'SKILL.md'),
  };
}

function definitionOf(skill, root) {
  return {
    ...candidateOf(skill, root),
    content: skill.body,
  };
}

/**
 * Register one provider that exposes every valid skill under `root`.
 *
 * @param {object|null|undefined} ctx Cordis context; `ctx.inject(['skills'], …)` is the optional
 *   dependency declaration. A context without `inject` is a headless/test composition and gets no
 *   provider and no warning.
 * @param {object} [deps]
 * @param {string} [deps.root] Skill root; defaults to the package's `skills/` directory.
 * @returns {{supported:boolean,mounted:boolean,provider:string|null,count:number,names:string[],problems:string[],reason:string|null}}
 */
export function registerSkillProvider(ctx, deps = {}) {
  const status = {
    supported: false,
    mounted: false,
    provider: null,
    count: 0,
    names: [],
    problems: [],
    reason: 'the host has no skills service',
  };
  if (typeof ctx?.inject !== 'function') return status;

  ctx.inject(['skills'], (skillCtx) => {
    const skills = skillCtx?.skills;
    if (!skills || typeof skills.registerProvider !== 'function') {
      status.reason = 'the host skills service has no registerProvider()';
      return;
    }
    status.supported = true;
    const root = deps.root ?? loadSkillRegistry().root;
    const initial = loadSkillRegistry(root);
    status.count = initial.skills.length;
    status.names = initial.skills.map((skill) => skill.name);
    status.problems = initial.problems;

    const provider = {
      name: SKILL_PROVIDER,
      async list() {
        // Re-scan on every catalog read. A skill added while the host is running becomes visible
        // on the next read without a second mount, and a removed/malformed skill leaves the
        // catalog rather than lingering as a stale candidate.
        const current = loadSkillRegistry(root);
        return {
          candidates: current.skills.map((skill) => candidateOf(skill, root)),
          complete: current.problems.length === 0,
        };
      },
      async get(candidate) {
        const loaded = readSkill(candidate?.name, root);
        if (loaded.ok !== true) return undefined;
        return definitionOf(loaded.skill, root);
      },
    };

    try {
      const dispose = skills.registerProvider(() => provider);
      status.mounted = true;
      status.provider = SKILL_PROVIDER;
      status.reason = null;
      // The provider is owned by the injected context; no separate effect is needed. Keep the
      // disposer only for a host that returns one and calls us outside a fiber.
      if (typeof dispose === 'function') status.dispose = dispose;
    } catch (error) {
      status.reason = error instanceof Error ? error.message : String(error);
    }
  });
  return status;
}
