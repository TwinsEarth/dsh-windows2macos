/**
 * The host-side skill mount: the same `skills/` registry, exposed through DSH's `skills` service.
 *
 * The fake context models the real Cordis shape: `ctx.inject(['skills'], callback)` is how an
 * optional service is declared, and the callback receives a context that carries `skills`.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { registerSkillProvider, SKILL_PROVIDER, SKILL_RANK } from '../src/plugin/skill-provider.mjs';

function makeRoot() {
  return mkdtempSync(path.join(os.tmpdir(), 'w2m-skill-provider-'));
}

function writeSkill(root, name, description = `Use ${name} when testing the mount.`) {
  const dir = path.join(root, name);
  mkdirSync(dir, { recursive: true });
  const body = `# ${name}\n\n${'This is a deliberately long skill body for the registry floor. '.repeat(8)}`;
  writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}\n`);
  return dir;
}

function makeCtx({ withService = true, registerProvider } = {}) {
  const providers = [];
  const warnings = [];
  const service = {
    registerProvider(factory) {
      if (registerProvider) return registerProvider(factory, providers);
      const provider = factory({ signal: new AbortController().signal });
      providers.push(provider);
      return () => {};
    },
  };
  const ctx = {
    logger: { warn: (message) => warnings.push(String(message)), info: () => {} },
    inject(names, callback) {
      assert.deepEqual(names, ['skills']);
      callback(withService ? { skills: service } : {});
    },
  };
  return { ctx, providers, warnings };
}

describe('registerSkillProvider', () => {
  it('mounts one provider with every valid skill and a full candidate contract', () => {
    const root = makeRoot();
    writeSkill(root, 'alpha-skill');
    writeSkill(root, 'beta-skill');
    const { ctx, providers } = makeCtx();
    const status = registerSkillProvider(ctx, { root });

    assert.equal(status.supported, true);
    assert.equal(status.mounted, true);
    assert.equal(status.provider, SKILL_PROVIDER);
    assert.equal(status.count, 2);
    assert.deepEqual(status.names, ['alpha-skill', 'beta-skill']);
    assert.deepEqual(status.problems, []);
    assert.equal(status.reason, null);
    assert.equal(providers.length, 1);

    const provider = providers[0];
    assert.equal(provider.name, SKILL_PROVIDER);
    return provider.list().then(async (observation) => {
      assert.equal(observation.complete, true);
      assert.equal(observation.candidates.length, 2);
      const alpha = observation.candidates[0];
      assert.equal(alpha.name, 'alpha-skill');
      assert.equal(alpha.provider, SKILL_PROVIDER);
      assert.equal(alpha.source, 'plugin');
      assert.equal(alpha.rank, SKILL_RANK);
      assert.equal(alpha.resourceBase.kind, 'directory');
      assert.equal(alpha.resourceBase.path, path.join(root, 'alpha-skill'));
      assert.equal(alpha.locator, path.join(root, 'alpha-skill', 'SKILL.md'));
      assert.equal(alpha.invocation.modelInvocable, true);
      assert.equal(alpha.invocation.userInvocable, true);

      const loaded = await provider.get({ name: 'alpha-skill' });
      assert.equal(loaded.name, 'alpha-skill');
      assert.equal(loaded.source, 'plugin');
      assert.equal(loaded.rank, SKILL_RANK);
      assert.match(loaded.content, /deliberately long skill body/);
      assert.equal(await provider.get({ name: '../escape' }), undefined);
      assert.equal(await provider.get({ name: 'missing-skill' }), undefined);
    });
  });

  it('re-scans the directory on every list, so a new skill needs no remount', async () => {
    const root = makeRoot();
    writeSkill(root, 'first-skill');
    const { ctx, providers } = makeCtx();
    const status = registerSkillProvider(ctx, { root });
    assert.equal(status.count, 1);
    writeSkill(root, 'second-skill');
    const observation = await providers[0].list();
    assert.deepEqual(observation.candidates.map((candidate) => candidate.name), ['first-skill', 'second-skill']);
  });

  it('reports malformed directories as problems and keeps the valid ones', () => {
    const root = makeRoot();
    writeSkill(root, 'good-skill');
    const bad = path.join(root, 'bad-skill');
    mkdirSync(bad, { recursive: true });
    writeFileSync(path.join(bad, 'SKILL.md'), '---\nname: bad-skill\n---\nshort\n');
    const { ctx } = makeCtx();
    const status = registerSkillProvider(ctx, { root });
    assert.equal(status.count, 1);
    assert.equal(status.names[0], 'good-skill');
    assert.equal(status.problems.length, 1);
    assert.match(status.problems[0], /bad-skill/);
  });

  it('stays unmounted, with a named reason, when the host has no skills service', () => {
    const root = makeRoot();
    const { ctx } = makeCtx({ withService: false });
    const status = registerSkillProvider(ctx, { root });
    assert.equal(status.supported, false);
    assert.equal(status.mounted, false);
    assert.match(status.reason, /registerProvider/);
  });

  it('stays unmounted when there is no ctx.inject at all', () => {
    const status = registerSkillProvider({ logger: {} });
    assert.equal(status.supported, false);
    assert.equal(status.mounted, false);
    assert.match(status.reason, /host has no skills service/);
  });

  it('reports a duplicate provider instead of claiming a mount', () => {
    const { ctx } = makeCtx({
      registerProvider() {
        throw new Error('skill provider "w2m-plugin" already registered');
      },
    });
    const status = registerSkillProvider(ctx, { root: makeRoot() });
    assert.equal(status.supported, true);
    assert.equal(status.mounted, false);
    assert.match(status.reason, /already registered/);
  });
});
