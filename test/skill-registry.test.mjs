/**
 * Skill sub-plugin registry contract: discovery, validation, traversal safety and the real
 * `skills/` set. A new skill is one directory + one `SKILL.md`; the registry must see it without a
 * code change.
 */

import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';

import {
  DEFAULT_SKILL_ROOT,
  loadSkill,
  loadSkillRegistry,
  parseSkillFrontmatter,
  readSkill,
} from '../src/plugin/skill-registry.mjs';

const cleanup = [];
after(() => {
  for (const dir of cleanup) rmSync(dir, { recursive: true, force: true });
});

function tempRoot() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'w2m-skills-'));
  cleanup.push(root);
  return root;
}

function writeSkill(root, name, extra = '') {
  const dir = path.join(root, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    path.join(dir, 'SKILL.md'),
    `---\nname: ${name}\ndescription: A test skill for the registry.\n${extra}---\n\n# ${name}\n\n${'body '.repeat(60)}\n`,
    'utf8',
  );
}

describe('skill registry', () => {
  it('discovers every immediate skill directory and reports no problems', () => {
    const registry = loadSkillRegistry(DEFAULT_SKILL_ROOT);
    assert.equal(registry.problems.length, 0, registry.problems.join('\n'));
    assert.ok(registry.skills.length >= 14);
    assert.deepEqual(
      registry.skills.map((skill) => skill.name),
      [
        'fleet-control',
        'fleet-retro',
        'memory-sync',
        'resource-schedule',
        'session-ref',
        'show-me',
        'team-agent',
        'team-dispatch',
        'team-reconcile',
        'team-retro',
        'team-review',
        'team-status',
        'teams',
        'visual-pr',
      ],
    );
    const showMe = registry.skills.find((skill) => skill.name === 'show-me');
    assert.equal(showMe.model_invocable, false);
    assert.equal(showMe.user_invocable, true);
    assert.match(showMe.body_sha256, /^[a-f0-9]{64}$/);
    const visualPr = registry.skills.find((skill) => skill.name === 'visual-pr');
    assert.equal(visualPr.model_invocable, false);
    assert.equal(visualPr.user_invocable, true);
  });

  it('reads one skill body and refuses a path traversal name', () => {
    const loaded = readSkill('show-me', DEFAULT_SKILL_ROOT);
    assert.equal(loaded.ok, true);
    assert.match(loaded.skill.body, /w2m_wait/);
    const escaped = readSkill('../show-me', DEFAULT_SKILL_ROOT);
    assert.equal(escaped.ok, false);
    assert.equal(escaped.code, 'SKILL_NAME_INVALID');
  });

  it('rejects a name that does not match its directory', () => {
    const root = tempRoot();
    writeSkill(root, 'alpha');
    const dir = path.join(root, 'alpha');
    writeFileSync(
      path.join(dir, 'SKILL.md'),
      `---\nname: beta\ndescription: mismatch\n---\n\n${'body '.repeat(60)}\n`,
      'utf8',
    );
    const loaded = loadSkill(root, 'alpha');
    assert.equal(loaded.ok, false);
    assert.match(loaded.problem, /does not match its directory/);
  });

  it('rejects unknown frontmatter fields and non-boolean invocation flags', () => {
    const root = tempRoot();
    writeSkill(root, 'alpha', 'colour: blue\n');
    const unknown = loadSkill(root, 'alpha');
    assert.equal(unknown.ok, false);
    assert.match(unknown.problem, /colour/);

    writeSkill(root, 'beta', 'disable-model-invocation: maybe\n');
    const flag = loadSkill(root, 'beta');
    assert.equal(flag.ok, false);
    assert.match(flag.problem, /must be a boolean/);
  });

  it('parses folded description continuations without losing the body', () => {
    const parsed = parseSkillFrontmatter(
      '---\nname: alpha\ndescription: line one\n  line two\n---\n\nBODY\n',
    );
    assert.equal(parsed.ok, true);
    assert.equal(parsed.data.description, 'line one line two');
    assert.equal(parsed.body.trim(), 'BODY');
  });

  it('reports a bad directory as a problem instead of throwing', () => {
    const root = tempRoot();
    mkdirSync(path.join(root, 'empty'), { recursive: true });
    const registry = loadSkillRegistry(root);
    assert.equal(registry.skills.length, 0);
    assert.match(registry.problems[0], /cannot read SKILL\.md/);
  });
});
