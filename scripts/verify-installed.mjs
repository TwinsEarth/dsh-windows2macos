/**
 * Verify the *installed* plugin loads and registers its tools.
 *
 * "It installed" is not "it loads": the earlier DSH plugin in this workspace
 * shipped with peer-only dependencies and failed at import time, after a
 * successful install. So this probe imports the copy that pnpm actually placed
 * in the profile, calls `apply()` against a stub tools registry, and asserts the
 * registered tool count -- the same check the docs tell users to run.
 *
 * Usage: node verify-installed.mjs <profile-node_modules-path>
 */

import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';

const root = process.argv[2];
if (!root) {
  process.stderr.write('usage: node verify-installed.mjs <node_modules/@twinsearth/w2m-dsh-plugin>\n');
  process.exit(2);
}

const entry = join(root, 'lib', 'tools.js');
if (!existsSync(entry)) {
  process.stderr.write(`missing entry: ${entry}\n`);
  process.exit(2);
}

// The fleet-joint tool surface is mounted only when a device identity is readable.
// A fresh CI checkout has none, and that used to make this probe report 18 tools while
// the package legitimately ships 21 on a paired machine. Use a throwaway identity when
// the caller did not provide one, so the probe measures the installed artifact rather
// than the runner's pairing state.
let fixtureDir = null;
if (process.env.DSH_DEVICE_FILE === undefined || !existsSync(process.env.DSH_DEVICE_FILE)) {
  fixtureDir = mkdtempSync(join(tmpdir(), 'w2m-verify-'));
  process.env.DSH_DEVICE_FILE = join(fixtureDir, 'device.json');
  writeFileSync(process.env.DSH_DEVICE_FILE, JSON.stringify({
    machine_id: '00000000-0000-4000-8000-000000000001',
    machine_name: 'verify-installed',
    device_token: 'verify-installed-token',
    rabbit_url: 'http://127.0.0.1:8787',
  }));
}

const mod = await import(pathToFileURL(entry).href);

process.stdout.write(`inject        : ${JSON.stringify(mod.inject)}\n`);
process.stdout.write(`apply         : ${typeof mod.apply}\n`);

const registered = [];
const warnings = [];
const ctx = {
  tools: { register: (definition) => registered.push(definition) },
  logger: {
    info: (m) => warnings.push(`info: ${m}`),
    warn: (m) => warnings.push(`warn: ${m}`),
    error: (m) => warnings.push(`error: ${m}`),
  },
  // The plugin only needs `tools` for registration; services it resolves lazily
  // (connection, agents) are absent here on purpose, which is also the case in a
  // minimal profile.
  get: () => undefined,
};

await mod.apply(ctx, { rabbitUrl: 'http://127.0.0.1:8787', stateDir: '/tmp/w2m-verify' });

const names = registered.map((d) => d.name).sort();
process.stdout.write(`registered    : ${registered.length}\n`);
for (const name of names) process.stdout.write(`  - ${name}\n`);
if (warnings.length > 0) {
  process.stdout.write(`warnings:\n${warnings.map((w) => `  ${w}`).join('\n')}\n`);
}

const expected = [
  'w2m_devices',
  'w2m_run',
  'w2m_wait',
  'w2m_report',
  'w2m_status',
  'w2m_tasks', 'w2m_update',
  'w2m_history',
  'w2m_stats',
  'w2m_memory',
  'w2m_approvals',
  'w2m_cancel', 'w2m_chat',
  'w2m_intent', 'w2m_council',
  'w2m_joint_plan', 'w2m_joint_status', 'w2m_joint_round',
  'w2m_reduce',
  'w2m_show_me',
  'w2m_skills',
];
const ok = registered.length === expected.length && expected.every((e) => names.includes(e));
process.stdout.write(
  ok
    ? `\nPASS: ${expected.length} tools registered\n`
    : `\nFAIL: expected ${expected.length} tools (${expected.join(', ')}), got ${names.join(', ')}\n`,
);
if (fixtureDir !== null) rmSync(fixtureDir, { recursive: true, force: true });
process.exit(ok ? 0 : 1);
