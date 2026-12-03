/**
 * The restore subpath (`@twinsearth/w2m-dsh-plugin/restore`) is a first-class export, not an
 * implementation detail of the old backup row. These tests mount its route table through the
 * published entry point and prove the one-click flow writes a restore point and restores it.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { ROUTE_PATHS, RESTORE_CONFIRM_TOKEN, registerRoutes } from '../lib/restore.js';
import { readArchive } from '../src/backup/archive.mjs';
import { encodeStoredSession } from '../src/backup/session-zip.mjs';

function makeHome() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'w2m-restore-subplugin-'));
  const home = path.join(base, 'home');
  const root = path.join(base, 'points');
  const target = path.join(base, 'target');
  const sessionId = 'session-restore-subplugin-0001';
  const slug = '--E-tmp-restore--';
  const sessionDir = path.join(home, 'sessions', slug, sessionId);
  fs.mkdirSync(sessionDir, { recursive: true });
  const header = {
    type: 'session',
    version: 4,
    id: sessionId,
    createdAt: 1,
    cwd: 'E:\\tmp\\restore',
    isSeeded: false,
    delegationDepth: 0,
    agentPreset: 'standard',
  };
  fs.writeFileSync(
    path.join(sessionDir, 'session.v4.jsonl.zstd'),
    encodeStoredSession(header, ['{"type":"user","seq":0,"text":"restore me"}']),
  );
  fs.mkdirSync(path.join(home, 'storages'), { recursive: true });
  fs.writeFileSync(path.join(home, 'storages', 'workspace.json'), JSON.stringify({
    global: { defaultWorkspaceId: 'ws1', workspaceIds: ['ws1'], archivedSessionIds: [], pinnedSessionIds: [] },
    tables: { workspaces: [{ id: 'ws1', path: 'E:\\tmp\\restore', title: 'Restore', sessionIds: [sessionId], createdAt: 1, updatedAt: 2 }] },
  }));
  fs.mkdirSync(path.join(home, 'profiles', 'desktop'), { recursive: true });
  fs.writeFileSync(path.join(home, 'profiles', 'desktop', 'package.json'), JSON.stringify({
    name: 'dsh-profile-desktop',
    private: true,
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@twinsearth/demo-plugin', '@twinsearth/w2m-dsh-plugin'] } },
    dependencies: { '@deepseek-ai/dsh-base': '1.0.0', '@twinsearth/demo-plugin': '0.1.0', '@twinsearth/w2m-dsh-plugin': '3.8.9' },
  }));
  fs.writeFileSync(path.join(home, 'profiles', 'desktop', 'cordis.patch.yml'), "- id: demo\n  name: '@twinsearth/demo-plugin'\n  disabled: false\n  config:\n    signalUrl: wss://signal.example\n    signalToken: w2m-fixture-secret\n");
  fs.mkdirSync(path.join(home, 'llm-deepseek'), { recursive: true });
  fs.writeFileSync(path.join(home, 'llm-deepseek', 'models.json'), '{"models":["x"]}');
  // Machine-local identity that must never travel in a restore point.
  fs.mkdirSync(path.join(home, 'xclient'), { recursive: true });
  fs.writeFileSync(path.join(home, 'xclient', 'device.json'), JSON.stringify({ device_id: 'dev-1', device_token: 'device-secret' }));
  fs.mkdirSync(path.join(home, 'w2m'), { recursive: true });
  fs.writeFileSync(path.join(home, 'w2m', 'webrtc-pool.json'), JSON.stringify({ signalToken: 'pool-secret', signalUrl: 'wss://signal.example' }));
  return { base, home, root, target, config: { root, sessionScope: 'active', includeConfig: true, includePlugins: true, includeSessions: true }, cleanup() { fs.rmSync(base, { recursive: true, force: true }); } };
}

function mount(config, deps) {
  const routes = new Map();
  const ctx = {
    logger: { info() {}, warn() {} },
    inject(list, callback) {
      assert.deepEqual(list, ['connection']);
      callback({ connection: { fetch: { register: (spec) => routes.set(spec.path, spec) } } });
    },
  };
  const status = registerRoutes(ctx, config, deps);
  return { routes, status };
}

async function call(routes, pathname, method = 'GET', body) {
  const spec = routes.get(pathname);
  assert.ok(spec, `route ${pathname} is registered`);
  const response = await spec.fetch(new Request(`http://local${pathname}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  }));
  return { status: response.status, body: await response.json() };
}

test('the client uses the picker keys and create options the server actually accepts', () => {
  const source = fs.readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
  assert.match(source, /picked\.root/u, 'pick-root returns { root }');
  assert.match(source, /picked\.file/u, 'pick-file returns { file }');
  assert.doesNotMatch(source, /picked\.path/u, 'the client must not read a key neither picker returns');
  assert.match(source, /confirm: 'create', \.\.\.draft/u, 'create honors the checkboxes before they are saved');
  assert.match(source, /setTab\('imported'\)/u, 'a successful import switches to the imported tab');
  assert.match(source, /plan\.will\?\.sessions/u, 'the plan reads the will counts the server returns');
  assert.match(source, /location\.reload/u, 'a completed restore reloads the client so the workspace appears');
  assert.match(source, /function RestoreQuickSettingsSection/u, 'the settings tab exists');
  for (const label of ['立即备份', '一键还原', '打开完整面板']) {
    assert.ok(source.includes(label), `the settings tab exposes ${label}`);
  }
  assert.match(source, /data-w2m-restore-settings/u, 'the settings tab has a stable test/mount marker');
});

test('the restore subplugin ships disabled so its sidebar entry is opt-in', () => {
  const lines = fs.readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8').split(/\r?\n/);
  const index = lines.findIndex((line) => line.trim() === '- id: restore');
  assert.notEqual(index, -1, 'the restore row must exist in the shipped config');
  const row = lines.slice(index, index + 6).join('\n');
  assert.match(row, /^\s+disabled: true$/mu, 'restore must not arrive enabled');
});

test('the published restore subpath mounts every route and creates a point', async () => {
  const fixture = makeHome();
  try {
    const { routes, status } = mount(fixture.config, { dshHome: fixture.home, allowStaticValidation: true, harness: null });
    assert.equal(status.mounted, true);
    for (const pathname of Object.values(ROUTE_PATHS)) assert.equal(routes.has(pathname), true, pathname);

    const health = await call(routes, ROUTE_PATHS.health);
    assert.equal(health.body.ok, true);
    const saved = await call(routes, ROUTE_PATHS.settings, 'POST', {
      root: fixture.root,
      keepManual: 2,
      keepAuto: 2,
      sessionScope: 'active',
    });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));

    const cold = mount({}, { dshHome: fixture.home, allowStaticValidation: true, harness: null });
    const coldStatus = await call(cold.routes, ROUTE_PATHS.status);
    assert.equal(coldStatus.body.root, fixture.root, 'the chosen root survives a fresh mount');
    assert.equal(coldStatus.body.keep_manual, 2);

    const created = await call(routes, ROUTE_PATHS.create, 'POST', {});
    assert.equal(created.status, 200, JSON.stringify(created.body));
    assert.equal(created.body.ok, true, created.body.detail);
    assert.equal(created.body.point.counts.sessions, 1);
    assert.equal(created.body.point.counts.plugins, 1, 'the W2M host package is not a reinstall target');

    const archive = readArchive(created.body.file);
    assert.equal(archive.ok, true, archive.detail);
    const names = archive.entries.map((entry) => entry.name);
    assert.equal(names.some((name) => name.startsWith('xclient/')), false, 'machine identity is not archived');
    assert.equal(names.some((name) => name.startsWith('w2m/')), false, 'WebRTC pool state is not archived');
    const patch = archive.entries.find((entry) => entry.name === 'profiles/desktop/cordis.patch.yml');
    assert.notEqual(patch, undefined);
    const patchText = patch.data.toString('utf8');
    assert.equal(patchText.includes('w2m-fixture-secret'), false, 'the signal token value is redacted');
    assert.match(patchText, /signalUrl: wss:\/\/signal\.example/u);
    assert.match(patchText, /signalToken: ''/u);

    const planned = await call(routes, ROUTE_PATHS.plan, 'POST', { file: created.body.file });
    assert.equal(planned.status, 200, JSON.stringify(planned.body));
    assert.equal(planned.body.ok, true, planned.body.detail);
    assert.ok(planned.body.will.sessions >= 1);

    const restored = await call(routes, ROUTE_PATHS.restore, 'POST', {
      file: created.body.file,
      confirm: RESTORE_CONFIRM_TOKEN,
      installPlugins: false,
    });
    assert.equal(restored.status, 200, JSON.stringify(restored.body));
    assert.equal(restored.body.ok, true, restored.body.detail);
    assert.ok(fs.existsSync(path.join(fixture.home, 'sessions', '--E-tmp-restore--', 'session-restore-subplugin-0001')));
  } finally {
    fixture.cleanup();
  }
});
