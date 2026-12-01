/** `w2m_team_skills`: the read-only skill entry point on the Teams surface. */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { buildTools } from '../src/plugin/teams-plugin.mjs';

const definitions = () =>
  buildTools({
    service: { config: { project_id: 'default' } },
    defineTool: (definition) => definition,
  });

const tool = () => definitions().find((definition) => definition.name === 'w2m_team_skills');
const json = (value) => JSON.parse(value);

describe('w2m_team_skills', () => {
  it('is registered on the legacy surface without a V2 service', () => {
    const names = definitions().map((definition) => definition.name);
    assert.ok(names.includes('w2m_team_skills'));
    assert.equal(names.length, 5);
  });

  it('lists seven skills, their invocation class, and the event table without bodies', async () => {
    const answer = json(await tool().execute({}));
    assert.equal(answer.ok, true);
    assert.equal(answer.count, 7);
    assert.equal(answer.problems.length, 0);
    assert.equal(answer.upstream, 'https://github.com/humanlayer/skills');
    const dispatch = answer.skills.find((skill) => skill.name === 'team-dispatch');
    assert.equal(dispatch.invocation, 'user_only');
    assert.equal(dispatch.body, undefined);
    const showMe = answer.skills.find((skill) => skill.name === 'show-me');
    assert.equal(showMe.invocation, 'result_driven');
    assert.deepEqual(showMe.trigger_events, []);
    assert.deepEqual(Object.keys(answer.events).sort(), [
      'fleet.status.requested',
      'merge.conflict',
      'task.reassigned',
      'w2m_council.requested',
      'w2m_devices.changed',
      'w2m_reduce.divergent',
      'w2m_reduce.divergent-platform',
    ]);
  });

  it('reads one body and refuses an unknown or traversing name', async () => {
    const read = json(await tool().execute({ action: 'read', name: 'team-dispatch' }));
    assert.equal(read.ok, true);
    assert.equal(read.skill.name, 'team-dispatch');
    assert.match(read.body, /PLAN_NOT_CONFIRMED/);
    assert.ok(read.body.length > 200);

    const missing = json(await tool().execute({ action: 'read', name: 'team-nope' }));
    assert.equal(missing.ok, false);
    assert.equal(missing.code, 'TEAM_SKILL_NOT_FOUND');
    const traversal = json(await tool().execute({ action: 'read', name: '../teams' }));
    assert.equal(traversal.code, 'TEAM_SKILL_NOT_FOUND');
  });

  it('routes an event and an action, and says execution was not performed', async () => {
    const byEvent = json(await tool().execute({ action: 'route', event: 'w2m_reduce.divergent-platform' }));
    assert.equal(byEvent.ok, true);
    assert.equal(byEvent.matched_by, 'event');
    assert.equal(byEvent.skill.name, 'team-review');
    assert.equal(byEvent.execution, 'not-performed');

    const byAction = json(await tool().execute({ action: 'route', team_action: 'retro' }));
    assert.equal(byAction.ok, true);
    assert.equal(byAction.skill.name, 'team-retro');

    const unknownEvent = json(await tool().execute({ action: 'route', event: 'w2m_reduce.nope' }));
    assert.equal(unknownEvent.ok, false);
    assert.equal(unknownEvent.code, 'TEAM_SKILL_NO_MATCH');

    const badAction = json(await tool().execute({ action: 'route', team_action: 'launch' }));
    assert.equal(badAction.ok, false);
    assert.equal(badAction.code, 'TEAM_ACTION_INVALID');
  });

  it('routes a result tool to the result-driven show-me skill without stealing events', async () => {
    const byResult = json(await tool().execute({ action: 'route', result_tool: 'w2m_reduce' }));
    assert.equal(byResult.ok, true);
    assert.equal(byResult.matched_by, 'result');
    assert.equal(byResult.skill.name, 'show-me');
    assert.equal(byResult.skill.invocation, 'result_driven');
    assert.equal(byResult.execution, 'not-performed');

    const eventStillReview = json(await tool().execute({ action: 'route', event: 'w2m_reduce.divergent' }));
    assert.equal(eventStillReview.skill.name, 'team-review');

    const noTool = json(await tool().execute({ action: 'route', result_tool: '../etc/passwd' }));
    assert.equal(noTool.ok, false);
    assert.equal(noTool.code, 'TEAM_RESULT_TOOL_REQUIRED');
  });

  it('refuses an unknown action with a named code', async () => {
    const answer = json(await tool().execute({ action: 'execute' }));
    assert.equal(answer.ok, false);
    assert.equal(answer.code, 'TEAM_SKILL_ACTION_INVALID');
  });
});
