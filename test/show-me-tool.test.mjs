/**
 * The `w2m_show_me` tool's execution contract, not just the selector.
 *
 * The pure selector is covered in `show-me.test.mjs`; this suite checks that the tool writes only
 * under the configured state directory, honours `format=markdown`, and fails closed when disabled.
 */

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';

import * as plugin from '../src/plugin/tools.mjs';
import { registerShowMe } from '../src/plugin/tools/show-me.mjs';

const cleanup = [];
after(() => {
  for (const dir of cleanup) rmSync(dir, { recursive: true, force: true });
});

function makeStateDir() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'w2m-showme-tool-'));
  cleanup.push(dir);
  writeFileSync(
    path.join(dir, 'device.json'),
    JSON.stringify({
      machine_id: '11111111-1111-4111-8111-111111111111',
      machine_name: 'test-machine',
    }),
    'utf8',
  );
  return dir;
}

async function register(config = {}) {
  const tools = new Map();
  const ctx = {
    tools: { register: (tool) => tools.set(tool.name, tool) },
    effect: () => {},
    on: () => {},
    logger: { info: () => {}, warn: () => {} },
  };
  await plugin.apply(ctx, { autoStartAgent: false, rabbitUrl: 'http://127.0.0.1:1', ...config });
  return tools;
}

const result = {
  ok: true,
  complete: true,
  task_id: '01M8MX18LKBD2CE6C3D3BA58',
  state: 'complete',
  machines: [
    {
      machine_id: 'f4ac44d1-ca9f-4ce9-b714-048842804740',
      machine_name: 'HSD',
      outcome: 'ok',
      exit_code: 0,
      transport: 'direct',
      stdout_bytes: 10,
      stdout_sha256: 'ed7de8ea0cd4b667ff55ad318ae19bed3b87fd3e7f1027a7ce127bb04df124c4',
    },
  ],
  differences: [],
};

describe('w2m_show_me tool', () => {
  it('writes a bounded, self-contained HTML artifact under stateDir/show-me', async () => {
    const stateDir = makeStateDir();
    const tools = await register({ stateDir });
    const tool = tools.get('w2m_show_me');
    assert.ok(tool, 'w2m_show_me is registered');
    const raw = await tool.execute(
      { result_json: JSON.stringify(result) },
      { signal: new AbortController().signal },
    );
    const answer = JSON.parse(raw);
    assert.equal(answer.ok, true);
    assert.equal(answer.visual_type, 'fleet_status');
    assert.match(answer.markdown, /HSD/);
    assert.ok(typeof answer.html_path === 'string');
    assert.ok(answer.html_path.startsWith(path.join(stateDir, 'show-me')));
    assert.ok(answer.html_url.startsWith('file://'));
    assert.ok(answer.html_bytes > 0);
    assert.equal(answer.html_scope, 'local');
    assert.equal(answer.html_cross_machine, 'data_plane_not_ready');
    assert.ok(statSync(answer.html_path).size === answer.html_bytes);
    const html = readFileSync(answer.html_path, 'utf8');
    assert.match(html, /<!doctype html>/);
    assert.doesNotMatch(html, /<script/i);
    assert.doesNotMatch(html, /https?:\/\//i);
  });

  it('does not write HTML for format=markdown', async () => {
    const tools = await register({ stateDir: makeStateDir() });
    const answer = JSON.parse(
      await tools
        .get('w2m_show_me')
        .execute(
          { result_json: JSON.stringify(result), format: 'markdown' },
          { signal: new AbortController().signal },
        ),
    );
    assert.equal(answer.ok, true);
    assert.equal(answer.html_path, undefined);
    assert.equal(answer.html_url, undefined);
    assert.equal(answer.html_sha256, undefined);
  });

  it('fails closed when showMe is disabled or the source is missing', async () => {
    const disabled = await register({ stateDir: makeStateDir(), showMe: { enabled: false } });
    await assert.rejects(
      disabled
        .get('w2m_show_me')
        .execute({ result_json: JSON.stringify(result) }, { signal: new AbortController().signal }),
      (error) => error.code === 'SHOW_ME_DISABLED' || error.reason_code === 'SHOW_ME_DISABLED',
    );

    const enabled = await register({ stateDir: makeStateDir() });
    await assert.rejects(
      enabled.get('w2m_show_me').execute({}, { signal: new AbortController().signal }),
      (error) => error.code === 'SHOW_ME_INPUT_REQUIRED' || error.reason_code === 'SHOW_ME_INPUT_REQUIRED',
    );
  });

  it('returns SHOW_ME_NO_VISUAL instead of drawing an unknown object', async () => {
    const tools = await register({ stateDir: makeStateDir() });
    const answer = JSON.parse(
      await tools
        .get('w2m_show_me')
        .execute(
          { result_json: JSON.stringify({ ok: true, value: 42 }) },
          { signal: new AbortController().signal },
        ),
    );
    assert.equal(answer.ok, false);
    assert.equal(answer.code, 'SHOW_ME_NO_VISUAL');
    assert.equal(answer.visual_type, 'text_summary');
  });

  it('awaits an async round status and never projects a pending promise', async () => {
    const tools = new Map();
    registerShowMe(
      { tools: { register: (value) => tools.set(value.name, value) } },
      {
        cfg: { stateDir: makeStateDir(), showMe: { enabled: true } },
        defineTool: (value) => value,
        fleetJointService: { status: async () => result },
      },
    );
    assert.ok(tools.has('w2m_show_me'));
    const answer = JSON.parse(
      await tools
        .get('w2m_show_me')
        .execute({ round_id: 'jr_86ca729c400e4ce269683a4b' }, { signal: new AbortController().signal }),
    );
    assert.equal(answer.ok, true);
    assert.equal(answer.source, 'round_id');
    assert.equal(answer.visual_type, 'fleet_status');
  });

  it('rejects model self-triggering and propagates a user intent instead of view bytes', async () => {
    const tools = await register({ stateDir: makeStateDir() });
    const tool = tools.get('w2m_show_me');
    await assert.rejects(
      tool.execute(
        { result_json: JSON.stringify(result), trigger: 'model_autonomous' },
        { signal: new AbortController().signal },
      ),
      (error) =>
        error.code === 'USER_INVOCATION_REQUIRED' || error.reason_code === 'USER_INVOCATION_REQUIRED',
    );

    const answer = JSON.parse(
      await tool.execute(
        {
          result_json: JSON.stringify(result),
          trigger: 'user_command',
          origin_machine_id: 'hsd',
          format: 'markdown',
        },
        { signal: new AbortController().signal },
      ),
    );
    assert.equal(answer.ok, true);
    assert.equal(answer.trigger, 'user_command');
    assert.equal(answer.intent.type, 'SKILL_INTENT');
    assert.equal(answer.intent.skill, 'show-me');
    assert.equal(answer.intent.origin, 'hsd');
    assert.equal(answer.intent.trigger, 'fleet_intent');
    assert.equal(answer.intent.markdown, undefined);
  });

  it('lets the fleet verdict pick the view before the topic shape', async () => {
    const tools = await register({ stateDir: makeStateDir() });
    const answer = JSON.parse(
      await tools.get('w2m_show_me').execute(
        {
          result_json: JSON.stringify({
            ok: true,
            round: {
              round_id: 'jr_verdict',
              six_state: 'divergent',
              proposals: [
                { proposal_id: 'pr_a', machine_id: 'hsd', state: 'verified' },
                { proposal_id: 'pr_b', machine_id: 'mac', state: 'verified' },
              ],
            },
            differences: [{ field: 'path', values: ['a', 'b'] }],
          }),
          format: 'markdown',
        },
        { signal: new AbortController().signal },
      ),
    );
    assert.equal(answer.ok, true);
    assert.equal(answer.visual_type, 'call_tree');
    assert.equal(answer.verdict, 'divergent');
    assert.equal(answer.secondary, 'pseudocode');
    assert.match(answer.markdown, /辅助视图 · 伪代码/);
  });
});
