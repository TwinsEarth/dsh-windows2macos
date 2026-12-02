/**
 * `w2m_skills` execution contract: list is the default, read returns one body, a missing skill is
 * a value rather than an exception, and the tool is registered by the real plugin apply.
 */

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';

import * as plugin from '../src/plugin/tools.mjs';
import { registerSkills } from '../src/plugin/tools/skills.mjs';

const cleanup = [];
after(() => {
  for (const dir of cleanup) rmSync(dir, { recursive: true, force: true });
});

function stateDir() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'w2m-skills-tool-'));
  cleanup.push(dir);
  return dir;
}

async function applyPlugin() {
  const tools = new Map();
  const ctx = {
    tools: { register: (tool) => tools.set(tool.name, tool) },
    effect: () => {},
    on: () => {},
    logger: { info: () => {}, warn: () => {} },
  };
  await plugin.apply(ctx, { autoStartAgent: false, rabbitUrl: 'http://127.0.0.1:1', stateDir: stateDir() });
  return tools;
}

describe('w2m_skills tool', () => {
  it('lists validated skills without bodies and reports zero problems', async () => {
    const tools = await applyPlugin();
    const tool = tools.get('w2m_skills');
    assert.ok(tool, 'w2m_skills is registered');
    const answer = JSON.parse(await tool.execute({}, {}));
    assert.equal(answer.ok, true);
    assert.equal(answer.action, 'list');
    assert.equal(answer.count, 13);
    assert.equal(answer.problems.length, 0);
    assert.equal(answer.skills.find((skill) => skill.name === 'show-me').body, undefined);
  });

  it('returns one named body and rejects an unknown name as a value', async () => {
    const tools = new Map();
    registerSkills(
      { tools: { register: (tool) => tools.set(tool.name, tool) }, logger: { info() {} } },
      { defineTool: (value) => value },
    );
    const answer = JSON.parse(await tools.get('w2m_skills').execute({ action: 'read', name: 'show-me' }, {}));
    assert.equal(answer.ok, true);
    assert.equal(answer.skill.name, 'show-me');
    assert.match(answer.skill.body, /w2m_show_me/);

    const missing = JSON.parse(await tools.get('w2m_skills').execute({ action: 'read', name: 'no-such-skill' }, {}));
    assert.equal(missing.ok, false);
    assert.equal(missing.code, 'SKILL_NOT_FOUND');
  });
});
