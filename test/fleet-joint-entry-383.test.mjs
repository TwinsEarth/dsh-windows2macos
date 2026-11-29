/**
 * 3.8.3 entry-point regressions: the state root and the task-tree surface.
 *
 * These drive `plugin.apply()` rather than `registerJointTools()` directly, because the bug
 * being fixed lived in the wiring between them: `tools.mjs` passed `<xclient>/joint-dev` where
 * plan-store already appends `joint-dev`, so the tool and the CLI read different plan stores.
 */
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';

import * as plugin from '../src/plugin/tools.mjs';

const cleanup = [];
after(() => {
  for (const entry of cleanup) rmSync(entry, { recursive: true, force: true });
});

function tempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanup.push(dir);
  return dir;
}

function makeCtx() {
  const tools = new Map();
  const warnings = [];
  const ctx = {
    tools: {
      register(definition) {
        assert.ok(definition && typeof definition.name === 'string');
        assert.ok(!tools.has(definition.name), `tool \`${definition.name}\` registered twice`);
        tools.set(definition.name, definition);
        return definition;
      },
    },
    logger: { warn: (message) => warnings.push(String(message)), info: () => {} },
    inject(_names, callback) {
      callback(ctx);
    },
  };
  return { ctx, tools, warnings };
}

async function applyAt(config) {
  const { ctx, tools } = makeCtx();
  await plugin.apply(ctx, { autoStartAgent: false, p2pMode: 'relay', ...config });
  return tools;
}

const TASK_TREE = {
  tier: 'P0',
  importance: 'critical',
  merge_policy: 'score-fuse',
  budget_hint: { tokens: 1000 },
  nodes: [
    {
      task_id: 't1',
      steps: [
        { step_id: 's1', machine_id: 'm1', command_argv: ['git', 'status'] },
        { step_id: 's2', machine_id: 'm2', command_argv: ['node', '--test'] },
      ],
    },
  ],
};

async function createTreePlan(tools) {
  const parsed = JSON.parse(
    await tools.get('w2m_joint_plan').execute({
      action: 'create',
      task_tree_json: JSON.stringify(TASK_TREE),
      base_commit: 'abc',
    }),
  );
  assert.equal(parsed.ok, true, JSON.stringify(parsed));
  return parsed;
}

describe('3.8.3 joint plan entry', () => {
  it('persists a task-tree plan under <stateDir>/joint-dev/plans and reads it back', async () => {
    const stateDir = tempDir('w2m-joint-entry-');
    const tools = await applyAt({ rabbitUrl: 'http://127.0.0.1:8787', stateDir });
    const created = await createTreePlan(tools);

    assert.equal(created.task_tree_nodes, 3);
    assert.equal(created.tier, 'P0');
    assert.equal(created.importance, 'critical');
    const file = join(stateDir, 'joint-dev', 'plans', `${created.plan_sha256}.json`);
    assert.equal(existsSync(file), true, `plan must be under the CLI store, not joint-dev/joint-dev: ${file}`);

    const stored = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(stored.plan.task_tree.length, 3);
    assert.equal(stored.plan.importance, 'critical');
    assert.equal(stored.plan.steps[0].tier, 'P0');

    const status = JSON.parse(
      await tools.get('w2m_joint_status').execute({ plan_sha256: created.plan_sha256, action: 'status' }),
    );
    assert.equal(status.ok, true, JSON.stringify(status));
    assert.equal(status.task_tree_nodes, 3);
    assert.equal(status.tier, 'P0');
    assert.equal(status.steps.length, 2);

    const got = JSON.parse(
      await tools.get('w2m_joint_plan').execute({ action: 'get', plan_sha256: created.plan_sha256 }),
    );
    assert.equal(got.ok, true, JSON.stringify(got));
    assert.equal(got.plan.importance, 'critical');
  });

  it('uses the documented default state root when stateDir is not configured', async () => {
    const home = tempDir('w2m-joint-home-');
    const previous = process.env.DSH_HOME;
    process.env.DSH_HOME = home;
    try {
      const tools = await applyAt({ rabbitUrl: 'http://127.0.0.1:8787' });
      const created = await createTreePlan(tools);
      const file = join(home, 'xclient', 'joint-dev', 'plans', `${created.plan_sha256}.json`);
      assert.equal(existsSync(file), true, `default state root must be <DSH_HOME>/xclient: ${file}`);
    } finally {
      if (previous === undefined) delete process.env.DSH_HOME;
      else process.env.DSH_HOME = previous;
    }
  });
});
