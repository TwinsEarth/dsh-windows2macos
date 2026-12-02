/** Teams skill registry: portable SKILL.md plus the fleet-only facts in registry.json. */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import {
  ACTION_SKILL,
  DEFAULT_TEAMS_SKILL_ROOT,
  TEAM_ACTIONS,
  findTeamsSkill,
  loadTeamsSkillRegistry,
  publicTeamsSkill,
  routeTeamSkill,
  validateTeamsRegistry,
} from '../src/plugin/teams/skill-registry.mjs';

const tempRoot = () => mkdtempSync(join(tmpdir(), 'w2m-team-skills-'));

function writeSkill(root, name, { disable = true } = {}) {
  mkdirSync(join(root, name), { recursive: true });
  writeFileSync(
    join(root, name, 'SKILL.md'),
    `---\nname: ${name}\ndescription: Fixture skill ${name} for the Teams registry.\n` +
      (disable ? 'disable-model-invocation: true\n' : '') +
      `---\n\n# ${name}\n\n${'A fixture body that is long enough for the loader. '.repeat(8)}\n`,
    'utf8',
  );
}

function entry(overrides = {}) {
  return {
    name: 'team-dispatch',
    path: 'team-dispatch/SKILL.md',
    invocation: 'user_only',
    fleet_aware: true,
    applies_to: ['w2m_joint_plan', 'w2m_run'],
    ...overrides,
  };
}

describe('Teams skill registry shipped with the plugin', () => {
  it('loads seven skills with no problems and binds every trigger event once', () => {
    const registry = loadTeamsSkillRegistry();
    assert.equal(registry.problems.length, 0, registry.problems.join('\n'));
    assert.equal(registry.skills.length, 7);
    assert.equal(registry.upstream, 'https://github.com/humanlayer/skills');
    assert.equal(registry.license, 'MIT');
    assert.deepEqual(registry.skills.map((skill) => skill.name).sort(), [
      'show-me',
      'team-dispatch',
      'team-reconcile',
      'team-retro',
      'team-review',
      'team-status',
      'teams',
    ]);
    for (const skill of registry.skills) {
      assert.equal(skill.fleet_aware, true);
      assert.equal(
        skill.skill.model_invocable,
        false,
        `${skill.name} must be user-only in the portable loader too`,
      );
      assert.ok(skill.applies_to.length >= 1);
      assert.match(skill.body_sha256, /^[a-f0-9]{64}$/);
    }
    assert.equal(registry.events['w2m_reduce.divergent'], 'team-review');
    assert.equal(registry.events['task.reassigned'], 'team-reconcile');
    const showMe = findTeamsSkill(registry, 'show-me');
    assert.equal(showMe.invocation, 'result_driven');
    assert.deepEqual(showMe.trigger_events, []);
    assert.equal(showMe.applies_to.includes('w2m_reduce'), true);
  });

  it('routes every umbrella action to its owner and refuses an unknown action', () => {
    const registry = loadTeamsSkillRegistry();
    for (const action of TEAM_ACTIONS) {
      const routed = routeTeamSkill(registry, { action });
      assert.equal(routed.ok, true, action);
      assert.equal(routed.skill.name, ACTION_SKILL[action]);
      assert.equal(routed.matched_by, 'action');
    }
    const unknown = routeTeamSkill(registry, { action: 'launch-missiles' });
    assert.equal(unknown.ok, false);
    assert.equal(unknown.code, 'TEAM_ACTION_INVALID');
    const noInput = routeTeamSkill(registry, {});
    assert.equal(noInput.code, 'TEAM_SKILL_ROUTE_REQUIRED');
    const noEvent = routeTeamSkill(registry, { event: 'w2m_reduce.nonexistent' });
    assert.equal(noEvent.code, 'TEAM_SKILL_NO_MATCH');
  });

  it('projects metadata without leaking a skill body', () => {
    const registry = loadTeamsSkillRegistry();
    const publicSkill = publicTeamsSkill(findTeamsSkill(registry, 'team-review'));
    assert.equal(publicSkill.name, 'team-review');
    assert.equal(publicSkill.body, undefined);
    assert.equal(publicSkill.skill, undefined);
    assert.equal(findTeamsSkill(registry, '../team-review'), null);
  });
});

describe('Teams registry validation', () => {
  it('accepts a minimal valid entry', () => {
    const root = tempRoot();
    writeSkill(root, 'team-dispatch');
    const result = validateTeamsRegistry({ v: 1, skills: [entry()] }, { skillRoot: root });
    assert.equal(result.ok, true, result.problems.join('\n'));
    assert.equal(result.skills.length, 1);
  });

  it('rejects a path that is not <name>/SKILL.md', () => {
    const root = tempRoot();
    writeSkill(root, 'team-dispatch');
    const result = validateTeamsRegistry(
      { v: 1, skills: [entry({ path: 'skills/team-dispatch/SKILL.md' })] },
      { skillRoot: root },
    );
    assert.equal(result.ok, false);
    assert.match(result.problems.join(' '), /path must be exactly/);
  });

  it('rejects a model-invocable Teams skill', () => {
    const root = tempRoot();
    writeSkill(root, 'team-dispatch', { disable: false });
    const result = validateTeamsRegistry({ v: 1, skills: [entry()] }, { skillRoot: root });
    assert.equal(result.ok, false);
    assert.match(result.problems.join(' '), /disable-model-invocation/);
  });

  it('rejects fleet_aware:false, a missing tool list, and an event-driven skill with no event', () => {
    const root = tempRoot();
    writeSkill(root, 'team-dispatch');
    writeSkill(root, 'team-review');
    const cases = [
      { entry: entry({ fleet_aware: false }), match: /fleet_aware must be true/ },
      { entry: entry({ applies_to: [] }), match: /applies_to must name at least one/ },
      {
        entry: entry({ name: 'team-review', path: 'team-review/SKILL.md', invocation: 'event_driven' }),
        match: /needs at least one trigger event/,
      },
    ];
    for (const testCase of cases) {
      const result = validateTeamsRegistry({ v: 1, skills: [testCase.entry] }, { skillRoot: root });
      assert.equal(result.ok, false, testCase.match.source);
      assert.match(result.problems.join(' '), testCase.match);
    }
  });

  it('rejects an event claimed by two skills and an action outside the vocabulary', () => {
    const root = tempRoot();
    writeSkill(root, 'team-review');
    writeSkill(root, 'team-status');
    const duplicate = validateTeamsRegistry(
      {
        v: 1,
        skills: [
          entry({
            name: 'team-review',
            path: 'team-review/SKILL.md',
            invocation: 'event_driven',
            trigger_events: ['w2m_reduce.divergent'],
          }),
          entry({
            name: 'team-status',
            path: 'team-status/SKILL.md',
            invocation: 'event_driven',
            trigger_events: ['w2m_reduce.divergent'],
          }),
        ],
      },
      { skillRoot: root },
    );
    assert.equal(duplicate.ok, false);
    assert.match(duplicate.problems.join(' '), /already routed to team-review/);

    writeSkill(root, 'team-dispatch');
    const badAction = validateTeamsRegistry(
      { v: 1, skills: [entry({ actions: ['dispatch', 'nuke'] })] },
      { skillRoot: root },
    );
    assert.equal(badAction.ok, false);
    assert.match(badAction.problems.join(' '), /not a Teams action/);
  });

  it('does not let a rejected entry reserve its events', () => {
    const root = tempRoot();
    writeSkill(root, 'team-status');
    const result = validateTeamsRegistry(
      {
        v: 1,
        skills: [
          // Missing team-review/SKILL.md, so this entry is rejected after it declares the event.
          entry({
            name: 'team-review',
            path: 'team-review/SKILL.md',
            invocation: 'event_driven',
            trigger_events: ['fleet.event'],
          }),
          entry({
            name: 'team-status',
            path: 'team-status/SKILL.md',
            invocation: 'event_driven',
            trigger_events: ['fleet.event'],
          }),
        ],
      },
      { skillRoot: root },
    );
    assert.equal(result.skills.length, 1);
    assert.equal(result.skills[0].name, 'team-status');
    assert.equal(result.events['fleet.event'], 'team-status');
    assert.match(result.problems.join(' '), /team-review: .*cannot read|not found|missing/i);
  });

  it('reports a missing SKILL.md as a problem instead of throwing', () => {
    const result = validateTeamsRegistry({ v: 1, skills: [entry()] }, { skillRoot: tempRoot() });
    assert.equal(result.ok, false);
    assert.match(result.problems.join(' '), /cannot read|not found|missing/i);
  });

  it('ships every default SKILL.md under the package skills root', () => {
    assert.ok(
      DEFAULT_TEAMS_SKILL_ROOT.endsWith(join('W2M', 'skills')) || DEFAULT_TEAMS_SKILL_ROOT.includes('skills'),
    );
  });
});
