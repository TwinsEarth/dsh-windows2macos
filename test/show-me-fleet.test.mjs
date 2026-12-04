/**
 * The ShowMe fleet layer: seven views, verdict-first selection, trigger propagation, and the
 * `result_driven` registry entry. These are the behaviours that distinguish W2M's ShowMe from the
 * upstream user-command-only skill.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  FLEET_VERDICTS,
  SHOW_ME_TYPES,
  SHOW_ME_VIEW_KINDS,
  renderShowMeView,
  resolveFleetVerdict,
  selectShowMe,
} from '../src/plugin/show-me.mjs';
import {
  attachVisualization,
  mergeFleetSelections,
  resolveShowMeTrigger,
} from '../src/plugin/show-me/dispatcher.mjs';
import {
  loadTeamsSkillRegistry,
  routeResultSkill,
  routeTeamSkill,
} from '../src/plugin/teams/skill-registry.mjs';

const files = [
  { path: 'src/App.tsx' },
  { path: 'src/components/Header.tsx' },
  { path: 'test/App.test.tsx' },
  { path: 'package.json' },
];

const proposals = [
  { proposal_id: 'pr_a', machine_id: 'hsd', platform: 'windows', state: 'verified', score: 91 },
  { proposal_id: 'pr_b', machine_id: 'mac', platform: 'darwin', state: 'verified', score: 89 },
];

describe('ShowMe seven-view vocabulary', () => {
  it('keeps the seven named views and the legacy aliases addressable', () => {
    for (const kind of [
      'pseudocode',
      'call_tree',
      'component_tree',
      'file_tree',
      'mermaid_sequence',
      'diff',
      'code_block',
    ]) {
      assert.ok(SHOW_ME_VIEW_KINDS.includes(kind), kind);
      assert.ok(SHOW_ME_TYPES.includes(kind), kind);
    }
    assert.ok(SHOW_ME_TYPES.includes('file_tree_diff'));
    assert.ok(SHOW_ME_TYPES.includes('component_tree_diff'));
    assert.ok(SHOW_ME_TYPES.includes('html_infographic'));
  });

  it('selects pseudocode, call tree, component tree, shallow file tree, sequence, diff, and code block', () => {
    assert.equal(selectShowMe({ pseudocode: '01 read\n02 write' }).type, 'pseudocode');
    assert.equal(selectShowMe({ steps: [{ title: 'plan' }, { title: 'run' }] }).type, 'call_tree');
    assert.equal(
      selectShowMe({
        components: [
          { name: 'App', file: 'src/App.tsx', props: { title: 1 }, children: [{ name: 'Header' }] },
        ],
      }).type,
      'component_tree',
    );
    assert.equal(selectShowMe({ files }).type, 'file_tree');
    assert.equal(
      selectShowMe({
        machines: [{ machine_id: 'hsd' }],
        events: [{ from: 'Controller', to: 'HSD', label: 'dispatch' }],
      }).type,
      'mermaid_sequence',
    );
    assert.equal(selectShowMe({ differences: [{ field: 'x', left: 1, right: 2 }] }).type, 'diff');
    assert.equal(
      selectShowMe({ mode: 'new', content: 'export const x = 1;', language: 'js' }).type,
      'code_block',
    );
  });

  it('keeps HTML as the last resort only for dense prose', () => {
    assert.equal(selectShowMe({ report: 'x'.repeat(300) }).type, 'html_infographic');
    assert.equal(selectShowMe({ report: 'short' }).type, 'text_summary');
    assert.equal(selectShowMe({ report: 'short', show_me: { type: 'html' } }).type, 'html_infographic');
  });

  it('renders a shallow file tree with only one level below the root', () => {
    const selected = selectShowMe({ files });
    assert.equal(selected.type, 'file_tree');
    assert.match(selected.markdown, /src\/: 2 files/);
    assert.match(selected.markdown, /test\/: 1 files/);
    assert.match(selected.markdown, /package\.json: file/);
    assert.doesNotMatch(selected.markdown, /components\/Header\.tsx/);
  });

  it('renders a component tree with file and prop counts', () => {
    const selected = selectShowMe({
      components: [
        {
          name: 'App',
          file: 'src/App.tsx',
          props: { a: 1, b: 2 },
          children: [{ name: 'Header', file: 'src/Header.tsx' }],
        },
      ],
    });
    assert.equal(selected.type, 'component_tree');
    assert.match(selected.markdown, /App/);
    assert.match(selected.markdown, /file: src\/App\.tsx/);
    assert.match(selected.markdown, /props: 2/);
    assert.match(selected.markdown, /Header/);
  });
});

describe('ShowMe verdict-first selection', () => {
  it('exposes the six gate states and normalizes divergent_platform', () => {
    assert.deepEqual(
      [...FLEET_VERDICTS],
      ['consistent', 'divergent', 'divergent-platform', 'partial', 'failed', 'unverifiable'],
    );
    assert.equal(resolveFleetVerdict({ gate_state: 'divergent_platform' }).kind, 'divergent-platform');
    assert.equal(resolveFleetVerdict({ round: { six_state: 'divergent' } }).source, 'round.six_state');
    assert.equal(resolveFleetVerdict({ tally: { gate_state: 'partial' } }).source, 'tally.gate_state');
    assert.equal(
      resolveFleetVerdict({ tally: { tally: { gate_state: 'failed' } } }).source,
      'tally.tally.gate_state',
    );
    assert.equal(resolveFleetVerdict({ state: 'partial' }), null);
  });

  it('lets consistent stay minimal: shallow file tree, one Mermaid, or a fleet table', () => {
    const withFiles = selectShowMe({ verdict: 'consistent', machines: [{ machine_id: 'hsd' }], files });
    assert.equal(withFiles.type, 'file_tree');
    assert.equal(withFiles.verdict, 'consistent');

    const fleetOnly = selectShowMe({ verdict: 'consistent', machines: [{ machine_id: 'hsd' }] });
    assert.equal(fleetOnly.type, 'fleet_status');

    const directMembers = selectShowMe({
      verdict: 'consistent',
      members: [
        { machine_id: 'hsd', machine_name: 'HSD', online: true },
        { machine_id: 'macmini', machine_name: 'macmini', online: false },
      ],
    });
    assert.equal(directMembers.type, 'fleet_status');
    assert.match(directMembers.markdown, /HSD/);
    assert.match(directMembers.markdown, /macmini/);
    assert.equal(directMembers.body, directMembers.markdown, 'the body is the text to print');
    assert.equal(directMembers.render_mode, 'markdown');

    const nothing = selectShowMe({ verdict: 'consistent', report: 'x'.repeat(300) });
    assert.equal(nothing.type, 'text_summary');
    assert.equal(nothing.reason, 'verdict_consistent');
    assert.equal(nothing.shouldRender, false);
  });

  it('turns divergent-platform into a platform-grouped diff, even when scores exist', () => {
    const selected = selectShowMe({
      verdict: 'divergent-platform',
      proposals,
      tally: {
        tally: {
          ranking: proposals.map((proposal) => ({
            proposal_id: proposal.proposal_id,
            average: proposal.score,
          })),
        },
      },
    });
    assert.equal(selected.type, 'diff');
    assert.equal(selected.reason, 'verdict_divergent_platform');
    assert.match(selected.markdown, /\[windows\]/);
    assert.match(selected.markdown, /\[darwin\]/);
    assert.doesNotMatch(selected.markdown, /评分矩阵/);
  });

  it('turns divergent into a call tree plus pseudocode, not a score matrix', () => {
    const selected = selectShowMe({
      round: { round_id: 'jr_1', six_state: 'divergent', proposals },
      differences: [{ field: 'x', left: 1, right: 2 }],
    });
    assert.equal(selected.type, 'call_tree');
    assert.equal(selected.verdict, 'divergent');
    assert.equal(selected.secondary, 'pseudocode');
    assert.match(selected.markdown, /jr_1/);
    assert.match(selected.markdown, /hsd/);
    assert.match(selected.markdown, /辅助视图 · 伪代码/);
  });

  it('labels partial coverage loss and never scores it', () => {
    const selected = selectShowMe({
      tally: { gate_state: 'partial', ballots: 2, required_ballots: 4 },
      files,
    });
    assert.equal(selected.type, 'file_tree');
    assert.equal(selected.verdict, 'partial');
    assert.match(selected.markdown, /覆盖率损失：2\/4 票/);
    assert.match(selected.markdown, /不进入评分或择优/);
    assert.doesNotMatch(selected.markdown, /评分矩阵/);
  });

  it('does not decorate failed or unverifiable, and points at the reason', () => {
    const failed = selectShowMe({ tally: { gate_state: 'failed', gate: { reason: 'quorum_lost' } } });
    assert.equal(failed.type, 'text_summary');
    assert.equal(failed.reason, 'verdict_failed');
    assert.equal(failed.shouldRender, false);
    assert.match(failed.summary, /quorum_lost/);

    const unverifiable = selectShowMe({ verdict: 'unverifiable' });
    assert.equal(unverifiable.reason, 'verdict_unverifiable');
    assert.equal(unverifiable.shouldRender, false);
    assert.equal(unverifiable.htmlEligible, false);

    const anchored = selectShowMe({
      verdict: 'unverifiable',
      anchor_mismatch: { code: 'ANCHOR_DRIFT' },
    });
    assert.match(anchored.summary, /ANCHOR_DRIFT/);
  });

  it('does not mistake a task-level partial for a fleet verdict', () => {
    const selected = selectShowMe({ state: 'partial', files });
    assert.equal(selected.reason, 'failed_result');
    assert.equal(selected.shouldRender, false);
  });

  it('renders an explicit view through the renderer entry', () => {
    const selected = renderShowMeView('file_tree', { files });
    assert.equal(selected.type, 'file_tree');
    assert.match(selected.markdown, /src\/: 2 files/);
    assert.equal(renderShowMeView('not-a-view', {}), null);
  });
});

describe('ShowMe trigger propagation', () => {
  it('allows result_driven and fleet_intent, refuses model_autonomous', () => {
    assert.equal(resolveShowMeTrigger({ trigger: 'result_driven' }).ok, true);
    assert.equal(resolveShowMeTrigger({ trigger: 'fleet_intent' }).ok, true);
    assert.equal(resolveShowMeTrigger({ trigger: 'model_autonomous' }).code, 'USER_INVOCATION_REQUIRED');
    assert.equal(resolveShowMeTrigger({ trigger: 'nope' }).code, 'SHOW_ME_TRIGGER_INVALID');
  });

  it('broadcasts intent, never view bytes, for a user command', () => {
    const resolved = resolveShowMeTrigger({
      trigger: 'user_command',
      originMachine: 'hsd',
      fleetId: 'fleet-1',
    });
    assert.equal(resolved.ok, true);
    assert.equal(resolved.action, 'render_and_propagate');
    assert.equal(resolved.broadcast, true);
    assert.equal(resolved.intent.type, 'SKILL_INTENT');
    assert.equal(resolved.intent.trigger, 'fleet_intent');
    assert.equal(resolved.intent.origin, 'hsd');
    assert.equal(resolved.intent.markdown, undefined);
  });

  it('attaches a selection without rewriting the reduce result', () => {
    const reduce = { tally: { gate_state: 'divergent-platform' }, proposals };
    const before = JSON.stringify(reduce);
    const attached = attachVisualization(reduce);
    assert.equal(attached.ok, true);
    assert.equal(attached.public.type, 'diff');
    assert.equal(attached.enriched.visualization.selection.type, 'diff');
    assert.equal(attached.enriched.tally.gate_state, 'divergent-platform');
    assert.equal(JSON.stringify(reduce), before, 'the raw reduce result must not be mutated');
    assert.equal(attached.enriched.visualization.intent, null);
    assert.equal(typeof attached.enriched.visualization.selection.markdown, 'string');
    assert.equal(attached.enriched.visualization.selection.raw, undefined);
  });

  it('skips cleanly when ShowMe is disabled', () => {
    const attached = attachVisualization({ verdict: 'divergent' }, { enabled: false });
    assert.equal(attached.skipped, true);
    assert.equal(attached.selection, null);
    assert.equal(attached.enriched.verdict, 'divergent');
  });

  it('merges disagreeing machine selections as visualization_divergent', () => {
    const same = mergeFleetSelections([
      { machine_id: 'hsd', selection: { type: 'diff' } },
      { machine_id: 'mac', selection: { type: 'diff' } },
    ]);
    assert.equal(same.visualization_divergent, false);
    assert.equal(same.type, 'diff');

    const different = mergeFleetSelections([
      { machine_id: 'hsd', selection: { type: 'diff' } },
      { machine_id: 'mac', selection: { type: 'call_tree' } },
    ]);
    assert.equal(different.visualization_divergent, true);
    assert.equal(different.type, null);
    assert.deepEqual(
      different.selections.map((entry) => entry.machine_id),
      ['hsd', 'mac'],
    );
    assert.match(different.note, /由用户决定/);

    assert.equal(mergeFleetSelections([]).code, 'SHOW_ME_SELECTION_REQUIRED');
  });
});

describe('ShowMe fleet-aware registry entry', () => {
  it('registers show-me as result_driven, fleet_aware, with no trigger events', () => {
    const registry = loadTeamsSkillRegistry();
    assert.equal(registry.ok, true, registry.problems.join('\n'));
    const showMe = registry.skills.find((skill) => skill.name === 'show-me');
    assert.ok(showMe, 'show-me is registered');
    assert.equal(showMe.invocation, 'result_driven');
    assert.equal(showMe.fleet_aware, true);
    assert.deepEqual(showMe.trigger_events, []);
    assert.equal(showMe.skill.model_invocable, false);
    assert.ok(showMe.applies_to.includes('w2m_reduce'));
    assert.ok(showMe.applies_to.includes('w2m_joint_status'));
  });

  it('routes a result tool to show-me while leaving events with team-review', () => {
    const registry = loadTeamsSkillRegistry();
    const routed = routeResultSkill(registry, { result_tool: 'w2m_reduce' });
    assert.equal(routed.ok, true);
    assert.equal(routed.matched_by, 'result');
    assert.equal(routed.skill.name, 'show-me');

    const event = routeTeamSkill(registry, { event: 'w2m_reduce.divergent' });
    assert.equal(event.ok, true);
    assert.equal(event.skill.name, 'team-review');

    assert.equal(routeResultSkill(registry, {}).code, 'TEAM_RESULT_TOOL_REQUIRED');
    assert.equal(routeResultSkill(registry, { result_tool: 'w2m_nope' }).code, 'TEAM_SKILL_NO_MATCH');
  });
});
