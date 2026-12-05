import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';

import { ProviderBridge } from '../src/agent/webrtc/provider.mjs';
import {
  isNodeExecutable,
  selectProviderNode,
  providerNodeCandidates,
} from '../src/agent/webrtc/provider-node.mjs';

const roots = [];

function tempRoot(prefix = 'w2m-provider-node-') {
  const root = mkdtempSync(join(tmpdir(), prefix));
  roots.push(root);
  return root;
}

function fakeProvider(root) {
  mkdirSync(join(root, 'node_modules', 'node-datachannel'), { recursive: true });
  writeFileSync(join(root, 'node_modules', 'node-datachannel', 'package.json'), '{"name":"node-datachannel","main":"index.js"}\n');
  writeFileSync(join(root, 'node_modules', 'node-datachannel', 'index.js'), 'module.exports = {};\n');
  const script = join(root, 'provider.mjs');
  writeFileSync(
    script,
    [
      "process.stdout.write(JSON.stringify({ event: 'ready', provider: 'node-datachannel' }) + '\\n');",
      'process.stdin.resume();',
      '',
    ].join('\n'),
  );
  return script;
}

after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('cross-platform provider Node launcher', () => {
  it('recognises Node executables and ignores native engine binaries', () => {
    const root = tempRoot();
    assert.equal(isNodeExecutable(join(root, 'node')), true);
    assert.equal(isNodeExecutable(join(root, 'node.exe')), true);
    assert.equal(isNodeExecutable('node-v22'), true);
    assert.equal(isNodeExecutable(join(root, 'webrtc-engine')), false);
    assert.equal(isNodeExecutable(''), false);
  });

  it('puts W2M_PROVIDER_NODE and an explicit Node-shaped command first', () => {
    const root = tempRoot();
    const envNode = join(root, 'env', 'node');
    const explicitNode = join(root, 'explicit', 'node');
    // A local absolute path the operator configured must exist on this machine to be kept.
    mkdirSync(join(root, 'explicit'), { recursive: true });
    writeFileSync(explicitNode, '');
    const candidates = providerNodeCandidates({
      env: { W2M_PROVIDER_NODE: envNode, PATH: '' },
      explicitCommand: explicitNode,
      extraCandidates: [{ source: 'test', command: join(root, 'extra', 'node') }],
    });
    assert.equal(candidates[0].command, envNode);
    assert.equal(candidates[0].source, 'env');
    assert.equal(candidates[1].command, explicitNode);
    assert.equal(candidates[1].source, 'provider_command');
    assert.equal(candidates.some((entry) => entry.command === join(root, 'extra', 'node')), true);
  });

  it('finds the Node bundled under a DSH desktop install root', () => {
    const root = tempRoot('w2m-dsh-root-');
    const executable = process.platform === 'win32' ? 'node.exe' : 'node';
    const nodePath = join(root, 'resources', 'runtime', 'primary-runtime', 'dependencies', 'node', 'bin', executable);
    mkdirSync(join(nodePath, '..'), { recursive: true });
    writeFileSync(nodePath, '');
    const candidates = providerNodeCandidates({
      env: { W2M_DSH_ROOT: root, PATH: '', DSH_HOME: join(root, 'home') },
    });
    assert.equal(candidates.some((entry) => entry.command === nodePath), true);
  });

  it('selects the first Node that can actually load the addon', async () => {
    const root = tempRoot();
    const script = fakeProvider(root);
    const selected = await selectProviderNode({
      providerCwd: root,
      env: {},
      candidates: [
        { source: 'test-missing', command: join(root, 'missing-node'), label: 'missing' },
        { source: 'test', command: process.execPath, label: 'host Node' },
      ],
    });
    assert.equal(selected.ok, true);
    assert.equal(selected.command, process.execPath);
    assert.equal(selected.source, 'test');
    assert.equal(selected.candidates[0].ok, false);
    assert.match(selected.candidates[0].reason, /ENOENT|not found|cannot find/i);
    assert.ok(script.length > 0);
  });

  it('returns WEBRTC_PROVIDER_NODE_INCOMPATIBLE with every candidate reason', async () => {
    const root = tempRoot();
    mkdirSync(join(root, 'node_modules'), { recursive: true });
    const selected = await selectProviderNode({
      providerCwd: root,
      env: {},
      candidates: [
        { source: 'a', command: join(root, 'missing-a'), label: 'a' },
        { source: 'b', command: join(root, 'missing-b'), label: 'b' },
      ],
    });
    assert.equal(selected.ok, false);
    assert.equal(selected.code, 'WEBRTC_PROVIDER_NODE_INCOMPATIBLE');
    assert.equal(selected.candidates.length, 2);
    assert.match(selected.detail, /missing-a/);
    assert.match(selected.detail, /missing-b/);
  });

  it('starts a script provider with the selected Node instead of a pinned runtime', async () => {
    const root = tempRoot();
    const script = fakeProvider(root);
    const bridge = new ProviderBridge({
      command: '',
      args: [script],
      cwd: root,
      env: { W2M_PROVIDER_NODE: process.execPath, PATH: process.env.PATH },
      readyTimeoutMs: 10_000,
    });
    try {
      const started = await bridge.start();
      assert.equal(started.ok, true);
      assert.equal(bridge.command, process.execPath);
      assert.equal(bridge.nodeSource, 'env');
      assert.match(bridge.nodeVersion ?? '', /^v\d/);
    } finally {
      await bridge.close();
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  });
});
