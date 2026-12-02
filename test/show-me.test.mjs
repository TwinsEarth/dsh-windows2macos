/**
 * ShowMe contract tests.
 *
 * The selector is the part that must not drift: it is the only thing deciding which visual a result
 * gets, and it must be deterministic and safe for replay. The HTML is separately asserted to be
 * self-contained (no script, no remote URL), because "focused HTML" is exactly where a CDN or an
 * inline `<script>` would turn a local view into a network or injection surface.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  buildShowMeHtml,
  createJsonOutput,
  createShowMeToolOutput,
  normalizeShowMeConfig,
  selectShowMe,
} from '../src/plugin/show-me.mjs';

const fleet = {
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
    {
      machine_id: '1d1c0cd2-0268-456d-8ef1-be7116713e8b',
      machine_name: 'IM2A',
      outcome: 'refused',
      exit_code: null,
      transport: 'relay',
      refusal_reason: 'P2P_NO_CANDIDATES',
    },
  ],
  differences: ['HSD vs IM2A: transport differs'],
};

const planb = {
  ok: true,
  round_id: 'jr_86ca729c400e4ce269683a4b',
  proposals: [{ proposal_id: 'pr_c93d8c9c2e812ba6', machine_id: 'f4ac44d1-ca9f-4ce9-b714-048842804740' }],
  tally: {
    tally: {
      winner_proposal_id: 'pr_c93d8c9c2e812ba6',
      ranking: [
        {
          proposal_id: 'pr_c93d8c9c2e812ba6',
          machine_id: 'f4ac44d1-ca9f-4ce9-b714-048842804740',
          sum: 342,
          average: 85.5,
        },
        {
          proposal_id: 'pr_4dd8b75012cdb41b',
          machine_id: '1d1c0cd2-0268-456d-8ef1-be7116713e8b',
          sum: 336,
          average: 84,
        },
        {
          proposal_id: 'pr_8d069b94e5927dd0',
          machine_id: '14ba0e60-14f5-4ab8-a2fe-d7cd4f51d833',
          sum: 330,
          average: 82.5,
        },
        {
          proposal_id: 'pr_615ef36b8a6e4db1',
          machine_id: 'b1b19d49-20f1-4cdc-986e-f5630a5cd6f2',
          sum: 324,
          average: 81,
        },
      ],
      final_sha256: 'ede882f44cd31fa348f5c573769bedd01d37b6ae94a224f3e65746a7681f35a2',
    },
    final_plan: { text: 'final plan body' },
  },
};

describe('ShowMe selector', () => {
  it('selects the score matrix for a PlanB ranking and keeps the tally hash', () => {
    const selected = selectShowMe(planb);
    assert.equal(selected.type, 'score_matrix');
    assert.equal(selected.reason, 'ranking_present');
    assert.equal(selected.shouldRender, true);
    assert.match(selected.markdown, /342/);
    assert.match(selected.markdown, /ede882f44cd31fa348f5c573769bedd01d37b6ae94a224f3e65746a7681f35a2/);
    assert.match(selected.markdown, /★/);
  });

  it('selects a fleet table and appends the diff without inventing a second visual', () => {
    const selected = selectShowMe(fleet);
    assert.equal(selected.type, 'fleet_status');
    assert.equal(selected.reason, 'fleet_rows_present');
    assert.match(selected.markdown, /HSD/);
    assert.match(selected.markdown, /IM2A/);
    assert.match(selected.markdown, /refused/);
    assert.match(selected.markdown, /差异/);
    assert.equal(selected.shouldRender, true);
  });

  it('renders structured fleet differences instead of [object Object]', () => {
    const selected = selectShowMe({
      ...fleet,
      differences: [
        { machine_id: 'm2', machine_name: 'IM2A', field: 'transport', left: 'direct', right: 'relay' },
        { machine_id: 'm2', machine_name: 'IM2A', field: 'exit_code', left: 0, right: null },
      ],
    });
    assert.equal(selected.type, 'fleet_status');
    assert.doesNotMatch(selected.markdown, /\[object Object\]/);
    assert.match(selected.markdown, /IM2A\.transport: "direct"/);
    assert.match(selected.markdown, /IM2A\.transport: "relay"/);
    assert.match(selected.markdown, /IM2A\.exit_code: 0/);
  });

  it('selects a diff when only differences are present', () => {
    const selected = selectShowMe({ ok: true, differences: ['left != right'] });
    assert.equal(selected.type, 'diff');
    assert.match(selected.markdown, /```diff/);
  });

  it('selects a Mermaid sequence for multi-machine events', () => {
    const selected = selectShowMe({
      machines: [{ machine_name: 'HSD' }, { machine_name: 'IM2A' }],
      events: [
        { from: 'controller', to: 'HSD', label: 'dispatch' },
        { from: 'HSD', to: 'controller', label: 'ok' },
      ],
    });
    assert.equal(selected.type, 'mermaid_sequence');
    assert.match(selected.markdown, /sequenceDiagram/);
    assert.match(selected.markdown, /dispatch/);
  });

  it('selects a call tree and a file tree diff', () => {
    const tree = selectShowMe({ steps: [{ title: 'resolve' }, { title: 'dispatch' }] });
    assert.equal(tree.type, 'call_tree');
    assert.match(tree.markdown, /resolve/);

    const files = selectShowMe({ files: [{ path: 'src/a.mjs', status: 'added' }] });
    assert.equal(files.type, 'file_tree_diff');
    assert.match(files.markdown, /src\/a\.mjs/);
  });

  it('honours a forced kind, but still refuses text_summary', () => {
    const forced = selectShowMe({ ok: true, value: 1 }, { forcedType: 'pseudocode' });
    assert.equal(forced.type, 'pseudocode');
    const forcedText = selectShowMe(fleet, { forcedType: 'text_summary' });
    assert.equal(forcedText.type, 'text_summary');
    assert.equal(forcedText.reason, 'forced_text_summary');
    assert.equal(forcedText.shouldRender, false);
    const none = selectShowMe({ ok: true, value: 1 });
    assert.equal(none.type, 'text_summary');
    assert.equal(none.shouldRender, false);
  });

  it('respects enabled=false and invalid JSON without throwing', () => {
    const disabled = selectShowMe(fleet, { enabled: false });
    assert.equal(disabled.type, 'text_summary');
    assert.equal(disabled.reason, 'disabled');
    const invalid = selectShowMe('{not json');
    assert.equal(invalid.type, 'text_summary');
    assert.equal(invalid.reason, 'invalid_json');
    assert.equal(invalid.shouldRender, false);
  });

  it('does not decorate a failed or partial result', () => {
    for (const value of [
      { ...fleet, ok: false },
      { ...fleet, state: 'failed' },
      { ...fleet, state: 'partial' },
    ]) {
      const selected = selectShowMe(value);
      assert.equal(selected.type, 'text_summary');
      assert.equal(selected.reason, 'failed_result');
      assert.equal(selected.shouldRender, false);
    }
    const unverifiable = selectShowMe({ ...fleet, verdict: 'unverifiable' });
    assert.equal(unverifiable.type, 'text_summary');
    assert.equal(unverifiable.reason, 'verdict_unverifiable');
    assert.equal(unverifiable.verdict, 'unverifiable');
    assert.equal(unverifiable.shouldRender, false);
  });

  it('never carries a credential even when the result does', () => {
    const selected = selectShowMe({
      ...fleet,
      operatorToken: 'LEAK-CANARY-OPERATOR',
      device_token: 'LEAK-CANARY-DEVICE',
      signalToken: 'LEAK-CANARY-SIGNAL',
    });
    assert.doesNotMatch(selected.markdown, /LEAK-CANARY/);
  });

  it('normalizes booleans and bounds', () => {
    assert.equal(normalizeShowMeConfig(false).enabled, false);
    assert.equal(normalizeShowMeConfig(true).enabled, true);
    const normalized = normalizeShowMeConfig({
      enabled: false,
      html: false,
      maxMarkdownChars: 10,
      maxHtmlBytes: 10,
    });
    assert.equal(normalized.enabled, false);
    assert.equal(normalized.html, false);
    assert.equal(normalized.maxMarkdownChars, 20_000);
    assert.equal(normalized.maxHtmlBytes, 262_144);
  });
});

describe('ShowMe HTML and presentation', () => {
  it('builds self-contained HTML, escapes labels, and never includes a script or remote URL', () => {
    const malicious = {
      ...fleet,
      machines: [{ ...fleet.machines[0], machine_name: '<script>alert(1)</script>' }],
    };
    const selected = selectShowMe(malicious);
    const html = buildShowMeHtml(selected, malicious).html;
    assert.match(html, /<!doctype html>/);
    assert.doesNotMatch(html, /<script/i);
    assert.doesNotMatch(html, /https?:\/\//i);
    assert.doesNotMatch(html, /@import/i);
    assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  });

  it('truncates markdown to the configured budget', () => {
    const selected = selectShowMe(fleet, { maxMarkdownChars: 120 });
    assert.ok(selected.markdown.length <= 120, `expected <=120, got ${selected.markdown.length}`);
    assert.match(selected.markdown, /…$/);
  });

  it('projects the selected view onto a generic tool card', () => {
    const output = createJsonOutput(true);
    const meta = output.presentationMeta({}, JSON.stringify(fleet));
    assert.equal(meta.show_me.type, 'fleet_status');
    const view = output.presentResult({}, { meta, isError: false, content: [] });
    assert.equal(view.card, 'generic');
    assert.ok(view.title.includes('舰队'));
    assert.ok(view.content[0].text.includes('HSD'));

    const none = output.presentationMeta({}, JSON.stringify({ ok: true, value: 1 }));
    assert.equal(none.show_me, null);
    assert.equal(output.presentResult({}, { meta: none, isError: false, content: [] }), undefined);
  });

  it('projects w2m_show_me output without re-classifying the envelope', () => {
    const output = createShowMeToolOutput(true);
    const value = JSON.stringify({
      ok: true,
      visual_type: 'fleet_status',
      visual_label: '舰队状态表',
      title: '舰队执行',
      summary: '2 台',
      markdown: '| 机器 | 状态 |\n| --- | --- |\n| HSD | ok |',
      render: 'markdown',
    });
    const meta = output.presentationMeta({}, value);
    assert.equal(meta.show_me.type, 'fleet_status');
    const view = output.presentResult({}, { meta, isError: false, content: [] });
    assert.ok(view.content[0].text.includes('HSD'));
  });
});
