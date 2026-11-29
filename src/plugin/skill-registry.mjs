/**
 * W2M Skill sub-plugin registry.
 *
 * A skill is a directory under `skills/` holding one `SKILL.md`. The host reads the same file; this
 * registry exists so the plugin can validate and expose the set without duplicating the host's
 * parser. It is deliberately zero-dependency: the W2M runtime promises `node:` built-ins only, and
 * a YAML package would be a runtime dependency for a 6 KB file.
 *
 * Validation mirrors `scripts/skill-check.mjs` and the two hosts that load skills: DSH's
 * `@deepseek-ai/dsh-skill` and the Agent Skills specification. A malformed skill is reported as a
 * problem and omitted from the list rather than crashing the plugin at mount time.
 *
 * Adding a skill is one directory plus one `SKILL.md`; no code change is required. A new file
 * becomes visible after the host reloads the package, exactly like a new tool.
 */
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** Absolute package `skills/` directory. `src/plugin/` is two levels below the package root. */
export const DEFAULT_SKILL_ROOT = fileURLToPath(new URL('../../skills', import.meta.url));

/** The only names the DSH loader accepts. Agent Skills requires the same broad shape. */
export const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const NAME_MAX = 64;
export const DESCRIPTION_MAX = 1024;
export const BODY_MIN = 200;
export const MAX_SKILL_BYTES = 256 * 1024;

/** Frontmatter fields the two hosts understand; anything else is a typo rather than metadata. */
const KNOWN = new Set(['name', 'description', 'whenToUse', 'metadata', 'disable-model-invocation', 'user-invocable']);
const PORTABLE = new Set(['name', 'description', 'license', 'compatibility', 'metadata', 'allowed-tools']);
const REJECTED = new Set(['disableModelInvocation', 'modelInvocable', 'userInvocable']);

function unquote(value) {
  const text = String(value).trim();
  if (text.length >= 2 && ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'")))) {
    return text.slice(1, -1);
  }
  return text;
}

function parseBool(value) {
  const text = String(value).trim().toLowerCase();
  if (['true', 'yes', 'on', '1'].includes(text)) return true;
  if (['false', 'no', 'off', '0'].includes(text)) return false;
  return null;
}

/**
 * Parse the small YAML subset a skill frontmatter actually uses: scalar `key: value` lines and
 * folded continuations. Nested mappings are not supported on purpose; a skill needing them should
 * fail here rather than be silently flattened.
 *
 * @param {string} text
 * @returns {{ok:true,data:Record<string,string>,body:string}|{ok:false,code:string,line?:string}}
 */
export function parseSkillFrontmatter(text) {
  if (typeof text !== 'string' || !text.startsWith('---')) {
    return { ok: false, code: 'SKILL_FRONTMATTER_MISSING' };
  }
  const end = text.indexOf('\n---', 3);
  if (end < 0) return { ok: false, code: 'SKILL_FRONTMATTER_UNCLOSED' };
  const data = {};
  let lastKey = null;
  for (const raw of text.slice(3, end).split('\n')) {
    if (raw.trim() === '') continue;
    const match = /^([A-Za-z][A-Za-z0-9_-]*):\s?(.*)$/.exec(raw);
    if (match) {
      lastKey = match[1];
      data[lastKey] = unquote(match[2]);
      continue;
    }
    if (lastKey !== null && /^\s+\S/.test(raw)) {
      data[lastKey] += ` ${raw.trim()}`;
      continue;
    }
    return { ok: false, code: 'SKILL_FRONTMATTER_INVALID', line: raw.slice(0, 80) };
  }
  return { ok: true, data, body: text.slice(end + 4) };
}

function bodyDigest(text) {
  return createHash('sha256').update(text).digest('hex');
}

/**
 * Validate one skill directory.
 *
 * @param {string} root
 * @param {string} name directory name (also the required frontmatter name)
 * @returns {{ok:true,skill:object}|{ok:false,problem:string}}
 */
export function loadSkill(root, name) {
  if (!SKILL_NAME.test(name) || name.length > NAME_MAX) {
    return { ok: false, problem: `${name}: directory name is not a valid skill slug` };
  }
  const dir = path.join(root, name);
  const file = path.join(dir, 'SKILL.md');
  let text;
  try {
    const stat = statSync(file);
    if (!stat.isFile()) return { ok: false, problem: `${name}: SKILL.md is not a file` };
    if (stat.size > MAX_SKILL_BYTES) return { ok: false, problem: `${name}: SKILL.md exceeds ${MAX_SKILL_BYTES} bytes` };
    text = readFileSync(file, 'utf8');
  } catch (error) {
    return { ok: false, problem: `${name}: cannot read SKILL.md (${error.code || error.message})` };
  }

  const parsed = parseSkillFrontmatter(text);
  if (parsed.ok !== true) {
    return { ok: false, problem: `${name}: ${parsed.code}${parsed.line ? ` at ${JSON.stringify(parsed.line)}` : ''}` };
  }
  const { data, body } = parsed;

  for (const required of ['name', 'description']) {
    if (typeof data[required] !== 'string' || data[required].trim() === '') {
      return { ok: false, problem: `${name}: frontmatter is missing a non-empty "${required}"` };
    }
  }
  if (!SKILL_NAME.test(data.name)) return { ok: false, problem: `${name}: name is not lowercase kebab-case` };
  if (data.name.length > NAME_MAX) return { ok: false, problem: `${name}: name is over ${NAME_MAX} characters` };
  if (data.name !== name) return { ok: false, problem: `${name}: name does not match its directory` };
  if (data.description.length > DESCRIPTION_MAX) {
    return { ok: false, problem: `${name}: description is over ${DESCRIPTION_MAX} characters` };
  }
  if (body.trim().length < BODY_MIN) {
    return { ok: false, problem: `${name}: body is ${body.trim().length} chars, under the ${BODY_MIN}-char floor` };
  }

  const fields = {};
  for (const key of Object.keys(data)) {
    if (REJECTED.has(key)) return { ok: false, problem: `${name}: field "${key}" was renamed and is rejected by the loader` };
    if (!KNOWN.has(key) && !PORTABLE.has(key)) return { ok: false, problem: `${name}: field "${key}" is read by neither host` };
    if (key === 'disable-model-invocation' || key === 'user-invocable') {
      const value = parseBool(data[key]);
      if (value === null) return { ok: false, problem: `${name}: "${key}" must be a boolean` };
      fields[key] = value;
    }
  }

  return {
    ok: true,
    skill: {
      name,
      description: data.description.trim(),
      when_to_use: typeof data.whenToUse === 'string' ? data.whenToUse.trim() : null,
      license: typeof data.license === 'string' ? data.license.trim() : null,
      model_invocable: fields['disable-model-invocation'] !== true,
      user_invocable: fields['user-invocable'] !== false,
      body: body.trim(),
      body_bytes: Buffer.byteLength(text, 'utf8'),
      body_sha256: bodyDigest(body.trim()),
      path: `${name}/SKILL.md`,
    },
  };
}

/**
 * Discover and validate every immediate child directory under `root`.
 *
 * @param {string} [root]
 * @returns {{root:string,skills:object[],problems:string[]}}
 */
export function loadSkillRegistry(root = DEFAULT_SKILL_ROOT) {
  const skills = [];
  const problems = [];
  let entries;
  try {
    entries = readdirSync(root).sort();
  } catch (error) {
    return { root, skills, problems: [`skills directory unavailable (${error.code || error.message})`] };
  }
  for (const entry of entries) {
    let isDirectory = false;
    try {
      isDirectory = statSync(path.join(root, entry)).isDirectory();
    } catch {
      isDirectory = false;
    }
    if (!isDirectory) {
      problems.push(`${entry}: not a directory -- a skill is a directory holding SKILL.md`);
      continue;
    }
    const loaded = loadSkill(root, entry);
    if (loaded.ok !== true) {
      problems.push(loaded.problem);
      continue;
    }
    skills.push(loaded.skill);
  }
  return { root, skills, problems };
}

/**
 * Locate one skill by name and return its body for an explicit read. The body is package content,
 * not user content; still, the name is validated before any path join so `../` cannot escape.
 *
 * @param {string} name
 * @param {string} [root]
 * @returns {{ok:true,skill:object}|{ok:false,code:string,message:string}}
 */
export function readSkill(name, root = DEFAULT_SKILL_ROOT) {
  const slug = String(name ?? '').trim();
  if (!SKILL_NAME.test(slug)) return { ok: false, code: 'SKILL_NAME_INVALID', message: 'name must be lowercase kebab-case' };
  const loaded = loadSkill(root, slug);
  if (loaded.ok !== true) return { ok: false, code: 'SKILL_NOT_FOUND', message: loaded.problem };
  return loaded;
}
