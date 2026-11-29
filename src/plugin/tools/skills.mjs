/**
 * `w2m_skills` — the model-facing window onto the Skill sub-plugin registry.
 *
 * A skill is discovered from `skills/<name>/SKILL.md` at mount time. This tool is read-only: it
 * lists validated skills or returns one skill body to the caller. It does not execute a skill, and
 * it does not let a caller pass a filesystem path. New skills are installed by adding a directory,
 * not by editing the plugin.
 */
import { DEFAULT_SKILL_ROOT, loadSkillRegistry, readSkill } from '../skill-registry.mjs';

const json = (value) => JSON.stringify(value, null, 2);

function publicSkill(skill) {
  return {
    name: skill.name,
    description: skill.description,
    when_to_use: skill.when_to_use,
    model_invocable: skill.model_invocable,
    user_invocable: skill.user_invocable,
    license: skill.license,
    path: skill.path,
    body_bytes: skill.body_bytes,
    body_sha256: skill.body_sha256,
  };
}

/**
 * Register the registry tool and return the validated snapshot. The snapshot is intentionally
 * static for the plugin lifetime: adding a skill is a package change and needs a host restart,
 * which is the same rule that applies to a new tool.
 *
 * @param {object} ctx
 * @param {{defineTool:Function, output?:object, root?:string}} deps
 * @returns {{root:string,skills:object[],problems:string[]}}
 */
export function registerSkills(ctx, deps) {
  const { defineTool, output, root = DEFAULT_SKILL_ROOT } = deps;
  const registry = loadSkillRegistry(root);
  ctx.logger?.info?.(`w2m: skill registry loaded ${registry.skills.length} skill(s), ${registry.problems.length} problem(s)`);

  ctx.tools.register(
    defineTool({
      name: 'w2m_skills',
      description:
        'List or read W2M Skill sub-plugins. A skill is a validated skills/<name>/SKILL.md package file. ' +
        'action=list returns names, descriptions, invocation policy and body hashes; action=read returns the ' +
        'body of one named skill. Read-only: this tool does not execute a skill or accept a filesystem path.',
      parameters: {
        action: {
          type: 'string',
          enum: ['list', 'read'],
          description: 'list (default) or read one skill body',
        },
        name: {
          type: 'string',
          description: 'action=read: lowercase kebab-case skill name from action=list',
        },
      },
      output: output ?? {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value }],
      },
      presentCall: (args) => ({
        card: 'generic',
        title: 'w2m skills ' + (args?.action === 'read' ? 'read' : 'list'),
        kind: 'read',
        rawInput: { action: args?.action ?? 'list', name: args?.name },
      }),
      async execute(args = {}) {
        const action = args?.action === 'read' ? 'read' : 'list';
        if (action === 'list') {
          return json({
            ok: true,
            action: 'list',
            count: registry.skills.length,
            skills: registry.skills.map(publicSkill),
            problems: registry.problems,
          });
        }

        const loaded = readSkill(args?.name, root);
        if (loaded.ok !== true) {
          return json({ ok: false, action: 'read', code: loaded.code, message: loaded.message });
        }
        return json({
          ok: true,
          action: 'read',
          skill: {
            ...publicSkill(loaded.skill),
            body: loaded.skill.body,
          },
        });
      },
    }),
  );

  return registry;
}
