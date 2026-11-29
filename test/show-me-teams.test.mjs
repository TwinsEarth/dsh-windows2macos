/**
 * Teams sub-plugin results must enter the same ShowMe path as the main plugin. `w2m_team_status`
 * carries `roster.members`, which is a fleet table; it must not stay plain text when ShowMe is on.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { selectShowMe } from '../src/plugin/show-me.mjs';
import { buildTools } from '../src/plugin/teams-plugin.mjs';

const roster = {
  count: 4,
  online: 3,
  stale: 1,
  evaluated_at: '2026-11-29T07:00:00.000Z',
  members: [
    { machine_id: 'aaaa1111', name: 'TOFUTURE', state: 'online', online: true, role: 'lead', source: 'relay' },
    { machine_id: 'bbbb2222', name: 'HSD', state: 'online', online: true, role: 'member', source: 'heartbeat' },
    { machine_id: 'cccc3333', name: 'IM2A', state: 'online', online: true, role: 'member', source: 'relay' },
    { machine_id: 'dddd4444', name: 'macmini', state: 'stale', online: false, role: 'member', source: 'relay' },
  ],
};

describe('ShowMe · Teams roster', () => {
  it('selects a fleet table for roster.members instead of a text summary', () => {
    const selection = selectShowMe({ ok: true, roster }, { enabled: true });
    assert.equal(selection.type, 'fleet_status');
    assert.equal(selection.shouldRender, true);
    assert.match(selection.markdown, /TOFUTURE/);
    assert.match(selection.markdown, /macmini/);
    assert.match(selection.markdown, /online/);
    assert.match(selection.markdown, /stale/);
  });

  it('exposes the ShowMe presentation metadata through the real w2m_team_status tool output', async () => {
    const tools = buildTools({
      service: {
        config: { project_id: 'test-project' },
        status: async () => ({ ok: true, roster, data_plane: { available: true } }),
      },
      defineTool: (value) => value,
      output: (await import('../src/plugin/show-me.mjs')).createJsonOutput({ enabled: true }),
    });
    const status = tools.find((tool) => tool.name === 'w2m_team_status');
    assert.ok(status);
    const raw = await status.execute({});
    const parsed = JSON.parse(raw);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.roster.members.length, 4);
    const meta = status.output.presentationMeta({}, raw);
    assert.equal(meta.show_me.type, 'fleet_status');
  });

  it('keeps Teams status plain-text-safe when ShowMe is disabled', async () => {
    const { createJsonOutput } = await import('../src/plugin/show-me.mjs');
    const tools = buildTools({
      service: { config: {}, status: async () => ({ ok: true, roster }) },
      defineTool: (value) => value,
      output: createJsonOutput({ enabled: false }),
    });
    const status = tools.find((tool) => tool.name === 'w2m_team_status');
    const raw = await status.execute({});
    assert.equal(status.output.presentationMeta({}, raw).show_me, null);
  });
});
