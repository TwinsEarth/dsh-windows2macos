import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';

import {
  CONFIG_FILE_FORMAT,
  readPoolConfigFile,
  resolvePoolConfig,
  turnServersFromEnv,
  writePoolConfigFile,
} from '../src/p2p/config-source.mjs';
import { extractRowConfig, parseYaml } from '../src/p2p/yaml.mjs';
import { runP2pDoctor } from '../src/p2p/doctor.mjs';
import { runP2pSetup } from '../src/p2p/setup.mjs';

const roots = [];

function tempRoot(prefix = 'w2m-p2p-config-') {
  const root = mkdtempSync(join(tmpdir(), prefix));
  roots.push(root);
  return root;
}

after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const BACKUP_BLOCK = `- id: dsh-p2p-webrtc
  disabled: false
  name: '@twinsearth/w2m-dsh-plugin/dsh-p2p-webrtc'
  config:
    mode: 'pool'
    autoStart: true
    signalUrl: 'ws://43.142.74.71:8790/w2m/webrtc'
    signalToken: 'backup-token'
    providerCommand: '/Users/fang/Library/Application
      Support/Doubao/sandbox_runtime/bases/98670218a5f0d8bc9b9ebf3f70881304/bin/node'
    providerArgs: [ '/Users/fang/w2m-webrtc-provider/node-datachannel-provider.mjs' ]
    providerCwd: '/Users/fang/w2m-webrtc-provider'
    iceServers:
      - urls: [ 'stun:stun.l.google.com:19302' ]
    turnServers:
      - urls: [ 'turn:43.142.74.71:3479' ]
        username: 'turn-user'
        credential: 'turn-pass'
    allowRelay: true
- id: another-plugin
  disabled: true
`;

describe('P2P YAML subset parser', () => {
  it('parses the Mac profile row, including a folded quoted path and flow arrays', () => {
    const extracted = extractRowConfig(BACKUP_BLOCK, 'dsh-p2p-webrtc');
    assert.equal(extracted.found, true);
    assert.equal(extracted.config.signalUrl, 'ws://43.142.74.71:8790/w2m/webrtc');
    assert.equal(
      extracted.config.providerCommand,
      '/Users/fang/Library/Application Support/Doubao/sandbox_runtime/bases/98670218a5f0d8bc9b9ebf3f70881304/bin/node',
    );
    assert.deepEqual(extracted.config.providerArgs, [
      '/Users/fang/w2m-webrtc-provider/node-datachannel-provider.mjs',
    ]);
    assert.deepEqual(extracted.config.iceServers, [{ urls: ['stun:stun.l.google.com:19302'] }]);
    assert.deepEqual(extracted.config.turnServers, [
      {
        urls: ['turn:43.142.74.71:3479'],
        username: 'turn-user',
        credential: 'turn-pass',
      },
    ]);
  });

  it('parses a standalone mapping and stops at the next sequence item', () => {
    const parsed = parseYaml('mode: pool\nenabled: true\nnames: [ a, b ]\n');
    assert.deepEqual(parsed, { mode: 'pool', enabled: true, names: ['a', 'b'] });
    const extracted = extractRowConfig(BACKUP_BLOCK, 'another-plugin');
    assert.equal(extracted.found, true);
    assert.equal(extracted.config, null);
  });
});

describe('P2P config sources', () => {
  it('merges profile, independent file and environment with field-level precedence', () => {
    const resolved = resolvePoolConfig({
      profileConfig: {
        mode: 'pool',
        signalUrl: 'ws://profile.example/ws',
        autoStart: false,
      },
      fileConfig: {
        signalUrl: 'ws://file.example/ws',
        signalToken: 'file-token',
        providerCwd: '/srv/provider',
        allowRelay: false,
      },
      env: {
        W2M_WEBRTC_SIGNAL_URL: 'ws://env.example/ws',
        W2M_WEBRTC_SIGNAL_TOKEN: 'env-token',
      },
    });
    assert.equal(resolved.config.signalUrl, 'ws://profile.example/ws');
    assert.equal(resolved.config.signalToken, 'file-token');
    assert.equal(resolved.config.providerCwd, '/srv/provider');
    assert.equal(resolved.config.autoStart, false);
    assert.equal(resolved.config.allowRelay, false);
    assert.equal(resolved.config_source, 'profile');
  });

  it('treats autoStart as an enable switch across sources', () => {
    const resolved = resolvePoolConfig({
      profileConfig: { autoStart: false, signalUrl: 'ws://profile.example/ws' },
      fileConfig: { autoStart: true, signalToken: 'file-token' },
      env: {},
    });
    assert.equal(resolved.config.autoStart, true);
    assert.equal(resolved.config.signalUrl, 'ws://profile.example/ws');
  });

  it('falls back to the file and then the environment', () => {
    const file = resolvePoolConfig({
      fileConfig: { signalUrl: 'ws://file.example/ws' },
      env: { W2M_WEBRTC_SIGNAL_URL: 'ws://env.example/ws' },
    });
    assert.equal(file.config.signalUrl, 'ws://file.example/ws');
    assert.equal(file.config_source, 'config_file');

    const env = resolvePoolConfig({
      env: {
        W2M_WEBRTC_SIGNAL_URL: 'ws://env.example/ws',
        W2M_WEBRTC_SIGNAL_TOKEN: 'env-token',
      },
    });
    assert.equal(env.config.signalUrl, 'ws://env.example/ws');
    assert.equal(env.config.signalToken, 'env-token');
    assert.equal(env.config_source, 'env');

    const none = resolvePoolConfig({ env: {} });
    assert.equal(none.config_source, 'none');
    assert.equal(none.signal_url_present, false);
  });

  it('writes and reads the independent file as a JSON object with a stable format', () => {
    const root = tempRoot();
    const written = writePoolConfigFile(
      { signalUrl: 'ws://file.example/ws', signalToken: 'secret', autoStart: true },
      { dshHome: root, now: () => new Date('2026-12-02T00:00:00.000Z') },
    );
    assert.equal(written.ok, true);
    assert.equal(written.mode, '0600');
    const parsed = JSON.parse(readFileSync(written.path, 'utf8'));
    assert.equal(parsed.format, CONFIG_FILE_FORMAT);
    assert.equal(parsed.signalUrl, 'ws://file.example/ws');
    assert.equal(parsed.signalToken, 'secret');
    if (process.platform !== 'win32') {
      assert.equal(statSync(written.path).mode & 0o777, 0o600);
    }
    const read = readPoolConfigFile(written.path);
    assert.equal(read.present, true);
    assert.equal(read.error, null);
    assert.equal(read.config.signalUrl, 'ws://file.example/ws');
    assert.equal(read.config.autoStart, true);
  });
});

describe('w2m p2p setup migration', () => {
  it('restores the newest complete backup and drops the pinned old Node', async () => {
    const root = tempRoot('w2m-p2p-setup-');
    const profileDir = join(root, 'profiles', 'desktop');
    mkdirSync(profileDir, { recursive: true });
    writeFileSync(join(profileDir, 'cordis.patch.yml'), '- id: dsh-p2p-webrtc\n  disabled: false\n');
    writeFileSync(join(profileDir, 'cordis.patch.yml.bak-1796122136047'), BACKUP_BLOCK);

    let output = '';
    const run = await runP2pSetup(['--from-backup', '--dsh-home', root, '--json'], {
      env: {},
      stdout: (text) => {
        output += text;
      },
      stderr: () => {},
    });
    assert.equal(run.exitCode, 0);
    const result = JSON.parse(output);
    assert.equal(result.ok, true);
    assert.equal(result.source, 'backup');
    assert.equal(result.config.signalUrl, 'ws://43.142.74.71:8790/w2m/webrtc');
    assert.equal(result.config.providerCommand, undefined);
    assert.deepEqual(result.config.providerArgs, [
      '/Users/fang/w2m-webrtc-provider/node-datachannel-provider.mjs',
    ]);

    const written = JSON.parse(readFileSync(join(root, 'w2m', 'webrtc-pool.json'), 'utf8'));
    assert.equal(written.signalToken, 'backup-token');
    assert.equal(written.providerCommand, undefined);
    assert.equal(written.format, CONFIG_FILE_FORMAT);
  });

  it('accepts an explicit URL and token from stdin without echoing the token', async () => {
    const root = tempRoot('w2m-p2p-setup-explicit-');
    const { Readable } = await import('node:stream');
    let output = '';
    const run = await runP2pSetup(
      ['--signal-url', 'ws://signal.example/ws', '--token-stdin', '--dsh-home', root, '--json'],
      {
        env: {},
        stdin: Readable.from(['stdin-token\n']),
        stdout: (text) => {
          output += text;
        },
        stderr: () => {},
      },
    );
    assert.equal(run.exitCode, 0);
    assert.equal(output.includes('stdin-token'), false);
    const result = JSON.parse(output);
    assert.equal(result.config.signalToken, '<redacted>');
    const written = JSON.parse(readFileSync(join(root, 'w2m', 'webrtc-pool.json'), 'utf8'));
    assert.equal(written.signalToken, 'stdin-token');
  });

  it('returns a named error when no backup exists and no URL is supplied', async () => {
    const root = tempRoot('w2m-p2p-setup-missing-');
    mkdirSync(join(root, 'profiles', 'desktop'), { recursive: true });
    writeFileSync(join(root, 'profiles', 'desktop', 'cordis.patch.yml'), '- id: other\n');
    let output = '';
    const run = await runP2pSetup(['--from-backup', '--dsh-home', root, '--json'], {
      env: {},
      stdout: (text) => {
        output += text;
      },
      stderr: () => {},
    });
    assert.equal(run.exitCode, 3);
    const result = JSON.parse(output);
    assert.equal(result.code, 'W2M_P2P_BACKUP_NOT_FOUND');
    assert.match(result.next, /--token-stdin/);
  });
});

describe('w2m p2p doctor', () => {
  it('emits the fleet matrix fields and refuses readiness without config', async () => {
    const root = tempRoot('w2m-p2p-doctor-');
    let output = '';
    const run = await runP2pDoctor(['--json', '--skip-network', '--dsh-home', root], {
      env: {},
      stdout: (text) => {
        output += text;
      },
      stderr: () => {},
    });
    assert.equal(run.exitCode, 1);
    const result = JSON.parse(output);
    assert.equal(result.version, '3.8.9');
    assert.equal(result.config_source, 'none');
    assert.equal(result.config_file_present, false);
    assert.equal(result.signal_ws_join, false);
    assert.equal(result.token_valid, false);
    assert.equal(typeof result.provider_addon, 'boolean');
    assert.equal(result.pool_ready, false);
    assert.equal(result.device_key_present, false);
    assert.equal(result.backup_found, false);
    assert.deepEqual(result.peers, []);
    assert.equal(Object.hasOwn(result, 'signal_token'), false);
  });

  it('reports a present independent file as the config source', async () => {
    const root = tempRoot('w2m-p2p-doctor-file-');
    const written = writePoolConfigFile(
      { signalUrl: 'ws://file.example/ws', signalToken: 'secret' },
      { dshHome: root },
    );
    assert.equal(written.ok, true);
    let output = '';
    await runP2pDoctor(['--json', '--skip-network', '--dsh-home', root], {
      env: {},
      stdout: (text) => {
        output += text;
      },
      stderr: () => {},
    });
    const result = JSON.parse(output);
    assert.equal(result.config_source, 'config_file');
    assert.equal(result.config_file_present, true);
    assert.equal(result.signal_token_present, true);
  });
});

describe('operator TURN override from the environment', () => {
  it('parses a comma-separated turn URL list and keeps credentials out of the URL', () => {
    assert.equal(turnServersFromEnv({}), null);
    assert.equal(turnServersFromEnv({ W2M_TURN_URL: '   ' }), null);
    assert.equal(turnServersFromEnv({ W2M_TURN_URL: 'stun:1.2.3.4:3478' }), null);
    assert.deepEqual(
      turnServersFromEnv({
        W2M_TURN_URL: 'stun:1.2.3.4:3478, turn:5.6.7.8:3478?transport=udp',
        W2M_TURN_USER: 'w2m-tof',
        W2M_TURN_PASS: 'unit-pass',
      }),
      {
        urls: ['turn:5.6.7.8:3478?transport=udp'],
        username: 'w2m-tof',
        credential: 'unit-pass',
      },
    );
  });

  it('lets the environment replace a stale profile TURN row', () => {
    const resolved = resolvePoolConfig({
      profileConfig: {
        signalUrl: 'ws://profile.example/ws',
        signalToken: 'profile-token',
        turnServers: [{ urls: ['turn:43.142.74.71:3479'], username: 'old', credential: 'old' }],
        allowRelay: true,
      },
      fileConfig: {},
      env: {
        W2M_TURN_URL: 'turn:43.166.20.228:3478?transport=udp',
        W2M_TURN_USER: 'w2m-tof',
        W2M_TURN_PASS: 'unit-pass',
      },
    });
    assert.equal(resolved.turn_source, 'env');
    assert.deepEqual(resolved.config.turnServers, [
      { urls: ['turn:43.166.20.228:3478?transport=udp'], username: 'w2m-tof', credential: 'unit-pass' },
    ]);
    // The signal pair keeps profile precedence: its URL and token are a pair.
    assert.equal(resolved.config.signalUrl, 'ws://profile.example/ws');
    assert.equal(resolved.config_source, 'profile');
    assert.equal(resolved.config.allowRelay, true);
  });

  it('leaves the profile TURN row alone when the environment is silent', () => {
    const resolved = resolvePoolConfig({
      profileConfig: { turnServers: [{ urls: ['turn:43.142.74.71:3479'] }], allowRelay: false },
      fileConfig: {},
      env: {},
    });
    assert.equal(resolved.turn_source, 'none');
    assert.deepEqual(resolved.config.turnServers, [{ urls: ['turn:43.142.74.71:3479'] }]);
    assert.equal(resolved.config.allowRelay, false);
  });
});
