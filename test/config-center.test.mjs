import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

import { registerConfigCenterRoute } from '../src/plugin/config-center-route.mjs';
import { parsePatchDocument, setConfigValue, setRowDisabled } from '../src/plugin/config-center-patch.mjs';

const FIXTURE = `# operator profile: comments must survive a settings write
- id: w2m
  config:
    autoStartAgent: true
    p2pMode: auto
    machineName: 'lab-01'
- id: dsh-desktop
  disabled: true
  config:
    transport: webrtc
    punchAttempts: 3
    punchBackoffMs: 700
- id: dsh-p2p-webrtc
  config:
    mode: 'pool'
    signalToken: 'old-secret'
    iceServers:
      - urls: [ 'stun:stun.example:3478' ]
    turnPolicy: balanced
# a comment between rows
- id: dsh-teams
  config:
    staleAfterMs: 90000
    dataMaxAttempts: 33
`;

function mount(dir) {
  let entry = null;
  const ctx = {
    inject: (names, callback) => callback({ connection: { fetch: { register: (candidate) => { entry = candidate; } } } }),
  };
  return { status: registerConfigCenterRoute(ctx, { profileDir: dir }), entry };
}

function post(entry, body) {
  return entry.fetch(new Request('http://host/api/w2m/config-center', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }));
}

function fixture(name) {
  const dir = join(work, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'cordis.patch.yml'), FIXTURE, 'utf8');
  return dir;
}

let work;
before(() => { work = mkdtempSync(join(tmpdir(), 'w2m-config-center-')); });
after(() => { rmSync(work, { recursive: true, force: true }); });

describe('config-center: the catalogue is the page contract', () => {
  it('lists all groups and fields, redacts secrets, and marks a nested block', async () => {
    const dir = fixture('describe');
    const { status, entry } = mount(dir);
    assert.equal(status.mounted, true);
    const body = await (await entry.fetch(new Request('http://host/api/w2m/config-center'))).json();
    assert.equal(body.ok, true);
    assert.equal(body.summary.groups, 10);
    assert.equal(body.summary.fields, 118);
    assert.equal(body.summary.writable, 117);
    assert.equal(body.groups.some((group) => group.id === 'dsh-p2p-webrtc'), true);
    assert.equal(body.groups.some((group) => group.id === 'dsh-backup'), true);
    assert.equal(body.groups.some((group) => group.id === 'dsh-backup-plugin'), true);
    const showMe = body.groups.find((group) => group.id === 'w2m').fields.find((field) => field.key === 'showMe');
    assert.equal(showMe.type, 'json');
    assert.equal(showMe.value.enabled, true);
    assert.equal(showMe.value.maxMarkdownChars, 20000);

    const desktop = body.groups.find((group) => group.id === 'dsh-desktop');
    assert.equal(desktop.disabled, true);
    assert.equal(desktop.fields.find((field) => field.key === 'punchAttempts').value, 3);

    const webrtc = body.groups.find((group) => group.id === 'dsh-p2p-webrtc');
    const secret = webrtc.fields.find((field) => field.key === 'signalToken');
    assert.equal(secret.secret, true);
    assert.equal(secret.configured, true);
    assert.equal(secret.value, null);
    assert.equal(JSON.stringify(body).includes('old-secret'), false, 'the token must not be returned');

    const ice = webrtc.fields.find((field) => field.key === 'iceServers');
    assert.equal(ice.complex, true);
    assert.equal(ice.value, null);

    const p2pV2 = body.groups.find((group) => group.id === 'dsh-p2p-v2');
    assert.equal(p2pV2.present, false, 'the fixture omits this bundle row');
    const stateDir = p2pV2.fields.find((field) => field.key === 'stateDir');
    assert.equal(stateDir.writable, true, 'a bundle row can still be overridden by a new profile row');
    assert.equal(stateDir.row_present, false);

    const backup = body.groups.find((group) => group.id === 'dsh-backup');
    assert.equal(backup.present, false);
    assert.equal(backup.disabled, true, 'the bundle ships this row disabled; an absent override must not read as enabled');
    const reminder = backup.fields.find((field) => field.key === 'backupOldUsageReminderGb');
    assert.equal(reminder.type, 'number');
    assert.equal(reminder.writable, true);
    assert.equal(backup.fields.find((field) => field.key === 'backupScopes').values.length, 6);
  });
});

describe('config-center: line-preserving writes', () => {
  it('sets a scalar, keeps comments and other rows, and leaves a backup', async () => {
    const dir = fixture('save');
    const file = join(dir, 'cordis.patch.yml');
    const { entry } = mount(dir);
    const response = await post(entry, { action: 'save', changes: [{ row: 'dsh-desktop', key: 'punchAttempts', value: 5 }] });
    const body = await response.json();
    assert.equal(body.ok, true, JSON.stringify(body));
    assert.equal(body.restart_required, true);
    assert.ok(body.backup !== null && existsSync(body.backup));
    const text = readFileSync(file, 'utf8');
    assert.match(text, /punchAttempts: 5/);
    assert.match(text, /# operator profile: comments must survive a settings write/);
    assert.match(text, /# a comment between rows/);
    assert.match(text, /machineName: 'lab-01'/);
    assert.match(text, /staleAfterMs: 90000/);
  });

  it('writes the ShowMe JSON field as a real w2m config object', async () => {
    const dir = fixture('showme');
    const file = join(dir, 'cordis.patch.yml');
    const { entry } = mount(dir);
    const response = await post(entry, {
      action: 'save',
      changes: [{ row: 'w2m', key: 'showMe', value: { enabled: false, html: false, maxMarkdownChars: 5000, maxHtmlBytes: 65536, artifactDir: '' } }],
    });
    assert.equal(response.status, 200, await response.clone().text());
    const body = await response.json();
    assert.equal(body.ok, true, JSON.stringify(body));
    assert.match(readFileSync(file, 'utf8'), /showMe:/);
    const after = await (await entry.fetch(new Request('http://host/api/w2m/config-center'))).json();
    const field = after.groups.find((group) => group.id === 'w2m').fields.find((candidate) => candidate.key === 'showMe');
    assert.equal(field.value.enabled, false);
    assert.equal(field.value.maxMarkdownChars, 5000);
  });

  it('refuses an out-of-bounds value without touching the file', async () => {
    const dir = fixture('bounds');
    const file = join(dir, 'cordis.patch.yml');
    const beforeText = readFileSync(file, 'utf8');
    const { entry } = mount(dir);
    const response = await post(entry, { action: 'save', changes: [{ row: 'dsh-desktop', key: 'punchAttempts', value: 11 }] });
    assert.equal(response.status, 400);
    const body = await response.json();
    assert.equal(body.code, 'CONFIG_CENTER_BAD_VALUE');
    assert.equal(readFileSync(file, 'utf8'), beforeText);
  });

  it('refuses a read-only field and an unknown field', async () => {
    const dir = fixture('readonly');
    const { entry } = mount(dir);
    const locked = await post(entry, { action: 'save', changes: [{ row: 'w2m', key: 'fleetKey', value: 'x' }] });
    assert.equal(locked.status, 400);
    assert.match((await locked.json()).error, /read-only/);
    const unknown = await post(entry, { action: 'save', changes: [{ row: 'w2m', key: 'noSuchKey', value: 1 }] });
    assert.equal(unknown.status, 400);
    assert.match((await unknown.json()).error, /not a field/);
  });

  it('accepts a fractional backup number and refuses an unknown backup scope', async () => {
    const dir = fixture('backup-number');
    const file = join(dir, 'cordis.patch.yml');
    const { entry } = mount(dir);
    const accepted = await post(entry, {
      action: 'save',
      changes: [{ row: 'dsh-backup', key: 'backupOldUsageReminderGb', value: 0.5 }],
    });
    assert.equal(accepted.status, 200, await accepted.clone().text());
    assert.match(readFileSync(file, 'utf8'), /backupOldUsageReminderGb: 0.5/);

    const beforeText = readFileSync(file, 'utf8');
    const refused = await post(entry, {
      action: 'save',
      changes: [{ row: 'dsh-backup', key: 'backupScopes', value: ['sessions', 'bogus'] }],
    });
    assert.equal(refused.status, 400);
    assert.equal(readFileSync(file, 'utf8'), beforeText);
  });

  it('writes a replacement secret without echoing it', async () => {
    const dir = fixture('secret');
    const file = join(dir, 'cordis.patch.yml');
    const { entry } = mount(dir);
    const response = await post(entry, { action: 'save', changes: [{ row: 'dsh-p2p-webrtc', key: 'signalToken', value: 'new-secret' }] });
    const body = await response.json();
    assert.equal(body.ok, true, JSON.stringify(body));
    assert.equal(JSON.stringify(body).includes('new-secret'), false);
    assert.match(readFileSync(file, 'utf8'), /signalToken: 'new-secret'/);
  });

  it('replaces a nested block with a flow value', async () => {
    const dir = fixture('block');
    const file = join(dir, 'cordis.patch.yml');
    const { entry } = mount(dir);
    const response = await post(entry, {
      action: 'save',
      changes: [{ row: 'dsh-p2p-webrtc', key: 'iceServers', value: [{ urls: ['stun:new.example:3478'] }] }],
    });
    assert.equal(response.status, 200);
    const text = readFileSync(file, 'utf8');
    assert.match(text, /iceServers: \[\{"urls":\["stun:new\.example:3478"\]\}\]/);
    assert.equal(text.includes('stun:stun.example:3478'), false);
    assert.equal(parsePatchDocument(text).rows.find((row) => row.id === 'dsh-p2p-webrtc').fields.get('iceServers').value[0].urls[0], 'stun:new.example:3478');
  });

  it('resets only present, writable, non-secret fields in a row', async () => {
    const dir = fixture('reset');
    const file = join(dir, 'cordis.patch.yml');
    const { entry } = mount(dir);
    const response = await post(entry, { action: 'reset', rows: ['dsh-desktop'] });
    const body = await response.json();
    assert.equal(body.ok, true, JSON.stringify(body));
    assert.match(readFileSync(file, 'utf8'), /punchAttempts: 3/);
    assert.match(readFileSync(file, 'utf8'), /transport: 'webrtc'/);
  });

  it('creates an override row when the bundle row is absent from the profile', async () => {
    const dir = fixture('create-row');
    const file = join(dir, 'cordis.patch.yml');
    const { entry } = mount(dir);
    const response = await post(entry, { action: 'save', changes: [{ row: 'dsh-p2p-v2', key: 'stateDir', value: '/tmp/p2p-v2' }] });
    const body = await response.json();
    assert.equal(body.ok, true, JSON.stringify(body));
    const text = readFileSync(file, 'utf8');
    assert.match(text, /\n- id: dsh-p2p-v2\n {2}config:\n {4}stateDir: '\/tmp\/p2p-v2'\n$/);
    const row = parsePatchDocument(text).rows.find((candidate) => candidate.id === 'dsh-p2p-v2');
    assert.equal(row.fields.get('stateDir').value, '/tmp/p2p-v2');
  });

  it('toggles a row without duplicating disabled:', async () => {
    const dir = fixture('toggle');
    const file = join(dir, 'cordis.patch.yml');
    const { entry } = mount(dir);
    const response = await post(entry, { action: 'toggle', row: 'dsh-desktop', disabled: false });
    const body = await response.json();
    assert.equal(body.ok, true, JSON.stringify(body));
    const text = readFileSync(file, 'utf8');
    assert.equal((text.match(/^\s*disabled:/gm) ?? []).length, 1);
    assert.match(text, /disabled: false/);
  });
});

describe('config-center: patch primitives', () => {
  it('inserts an absent field inside the existing config block', () => {
    const text = setConfigValue(FIXTURE, 'dsh-teams', 'dataRetryDelayMs', 250);
    const row = parsePatchDocument(text).rows.find((candidate) => candidate.id === 'dsh-teams');
    assert.equal(row.fields.get('dataRetryDelayMs').value, 250);
    assert.equal(text.includes('dataMaxAttempts: 33'), true);
  });

  it('creates a top-level override row for a bundle row absent from this profile', () => {
    const text = setConfigValue(FIXTURE, 'dsh-p2p-v2', 'stateDir', '/tmp/p2p-v2');
    const row = parsePatchDocument(text).rows.find((candidate) => candidate.id === 'dsh-p2p-v2');
    assert.ok(row, 'the override row must be appended');
    assert.equal(row.indent, 0);
    assert.equal(row.fields.get('stateDir').value, '/tmp/p2p-v2');
  });

  it('creates a disabled-only override row when the row is absent', () => {
    const text = setRowDisabled(FIXTURE, 'dsh-p2p-v2', true);
    const row = parsePatchDocument(text).rows.find((candidate) => candidate.id === 'dsh-p2p-v2');
    assert.equal(row.disabled, true);
    assert.equal(text.includes('- id: dsh-p2p-v2'), true);
  });
});
