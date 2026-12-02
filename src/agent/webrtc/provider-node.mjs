/**
 * Cross-platform provider Node selection.
 *
 * `node-datachannel` is a native addon. On macOS a Node binary signed by one Team ID cannot load an
 * addon signed ad-hoc by another, so "the host's own Node" is not automatically the right Node: DSH
 * ships a v24 runtime whose hardened signature refuses the provider addon, while an older Doubao
 * runtime allows it. Rather than hard-coding `/Users/<name>/.../bin/node` in every profile, this
 * module builds the candidate list, runs one `require('node-datachannel')` probe per candidate in a
 * child process, and selects the first one that can actually load the addon.
 *
 * Candidate order (v3.8.9 contract):
 *   1. `W2M_PROVIDER_NODE`;
 *   2. an explicit Node-shaped `providerCommand` (kept for profiles migrated before 3.8.9);
 *   3. the newest installed Doubao runtime Node;
 *   4. `node` on PATH;
 *   5. the DSH bundled Node(s), including `process.execPath` when it is a Node binary.
 *
 * If every candidate fails, the caller gets `WEBRTC_PROVIDER_NODE_INCOMPATIBLE` with each candidate's
 * failure reason. A non-Node provider command (a native engine binary) is never probed or replaced.
 */

import { spawn } from 'node:child_process';
import { readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, join } from 'node:path';

export const PROVIDER_NODE_CODE = Object.freeze({
  INCOMPATIBLE: 'WEBRTC_PROVIDER_NODE_INCOMPATIBLE',
});

const PROBE_TIMEOUT_MS = 12_000;
const PROBE_SOURCE = "require('node-datachannel'); process.stdout.write(process.version)";

/** True for `node`, `node.exe`, `nodejs`, including a versioned `node-v24` style name. */
export function isNodeExecutable(command) {
  if (typeof command !== 'string' || command.trim() === '') return false;
  const name = basename(command).toLowerCase();
  return /^node(?:js)?(?:\.exe)?$/.test(name) || /^node-v?\d[\w.-]*(?:\.exe)?$/.test(name);
}

function directories(root) {
  try {
    return readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort()
      .reverse();
  } catch {
    return [];
  }
}

function existing(path) {
  try {
    return statSync(path).isFile() ? path : null;
  } catch {
    return null;
  }
}

function doubaoNodeCandidates(env) {
  const found = [];
  const roots = [];
  if (process.platform === 'darwin') {
    roots.push(join(homedir(), 'Library', 'Application Support', 'Doubao', 'sandbox_runtime', 'bases'));
  } else if (process.platform === 'win32') {
    const local = env?.LOCALAPPDATA ?? process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local');
    roots.push(join(local, 'Doubao', 'sandbox_runtime', 'bases'));
    roots.push(join(local, 'Doubao', 'User Data', 'sandbox_runtime', 'bases'));
  } else {
    roots.push(join(homedir(), '.local', 'share', 'Doubao', 'sandbox_runtime', 'bases'));
    roots.push(join(homedir(), 'Doubao', 'sandbox_runtime', 'bases'));
  }
  const executable = process.platform === 'win32' ? 'node.exe' : 'node';
  for (const root of roots) {
    for (const name of directories(root)) {
      for (const relative of [join('bin', executable), join('node', executable), executable]) {
        const path = existing(join(root, name, relative));
        if (path !== null && !found.includes(path)) found.push(path);
      }
    }
  }
  return found.map((command) => ({ source: 'doubao', command, label: 'Doubao runtime Node' }));
}

function pathNodeCandidates(env) {
  const executable = process.platform === 'win32' ? 'node.exe' : 'node';
  const value = env?.PATH ?? process.env.PATH ?? '';
  const found = [];
  for (const dir of String(value).split(delimiter)) {
    if (dir === '') continue;
    const path = existing(join(dir, executable));
    if (path !== null && !found.includes(path)) found.push(path);
  }
  return found.map((command) => ({ source: 'path', command, label: 'node on PATH' }));
}

function dshNodeCandidates(env) {
  const dshHome = typeof env?.DSH_HOME === 'string' && env.DSH_HOME !== ''
    ? env.DSH_HOME
    : join(homedir(), '.dsh');
  const executable = process.platform === 'win32' ? 'node.exe' : 'node';
  const found = [];
  const runtimeRoot = join(dshHome, 'dsh-runtimes');
  for (const runtime of directories(runtimeRoot)) {
    for (const relative of [
      join('dependencies', 'node', 'bin', executable),
      join('node', 'bin', executable),
      join('dependencies', 'node', executable),
    ]) {
      const path = existing(join(runtimeRoot, runtime, relative));
      if (path !== null && !found.includes(path)) found.push(path);
    }
  }
  const execPath = typeof process.execPath === 'string' ? process.execPath : '';
  if (execPath !== '' && isNodeExecutable(execPath) && !found.includes(execPath)) found.push(execPath);
  return found.map((command) => ({ source: 'dsh', command, label: 'DSH runtime Node' }));
}

/**
 * Build the ordered, deduplicated candidate list.
 *
 * @param {{env?:object, explicitCommand?:string, extraCandidates?:Array<{source?:string,command:string,label?:string}>}} options
 */
export function providerNodeCandidates({
  env = process.env,
  explicitCommand = '',
  extraCandidates = [],
} = {}) {
  const out = [];
  const seen = new Set();
  const add = (candidate) => {
    if (typeof candidate?.command !== 'string' || candidate.command.trim() === '') return;
    const key = process.platform === 'win32' ? candidate.command.toLowerCase() : candidate.command;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({
      source: typeof candidate.source === 'string' ? candidate.source : 'unknown',
      command: candidate.command,
      label: candidate.label ?? candidate.source ?? 'Node',
    });
  };

  if (typeof env?.W2M_PROVIDER_NODE === 'string' && env.W2M_PROVIDER_NODE !== '') {
    add({ source: 'env', command: env.W2M_PROVIDER_NODE, label: 'W2M_PROVIDER_NODE' });
  }
  if (isNodeExecutable(explicitCommand)) {
    add({ source: 'provider_command', command: explicitCommand, label: 'configured providerCommand' });
  }
  for (const candidate of extraCandidates) add(candidate);
  for (const candidate of doubaoNodeCandidates(env)) add(candidate);
  for (const candidate of pathNodeCandidates(env)) add(candidate);
  for (const candidate of dshNodeCandidates(env)) add(candidate);
  return out;
}

function firstLine(text) {
  return String(text ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line !== '') ?? '';
}

/**
 * Run one `require('node-datachannel')` probe.
 *
 * @returns {Promise<{ok:boolean, command:string, source?:string, version?:string|null,
 *   reason?:string|null, duration_ms:number}>}
 */
export function probeProviderNode(candidate, { providerCwd = '', env = process.env, timeoutMs = PROBE_TIMEOUT_MS } = {}) {
  const startedAt = Date.now();
  return new Promise((resolve) => {
    let settled = false;
    let stdout = '';
    let stderr = '';
    const child = spawn(candidate.command, ['-e', PROBE_SOURCE], {
      cwd: providerCwd === '' ? undefined : providerCwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      shell: false,
    });
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        command: candidate.command,
        source: candidate.source ?? 'unknown',
        duration_ms: Date.now() - startedAt,
        ...value,
      });
    };
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        /* already gone */
      }
      finish({ ok: false, reason: `probe timed out after ${timeoutMs} ms` });
    }, timeoutMs);
    timer.unref?.();
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr?.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', (error) => {
      finish({ ok: false, reason: error.message });
    });
    child.on('close', (code, signal) => {
      if (code === 0) {
        const version = firstLine(stdout);
        finish({ ok: true, version: /^v\d/.test(version) ? version : null, reason: null });
        return;
      }
      const reason = firstLine(stderr) || `probe exited with code=${code} signal=${signal ?? 'none'}`;
      finish({ ok: false, reason: reason.slice(0, 400) });
    });
  });
}

/**
 * Probe candidates in order and return the first compatible Node.
 *
 * @param {{providerCwd?:string, env?:object, explicitCommand?:string, candidates?:Array,
 *   timeoutMs?:number}} options
 * @returns {Promise<{ok:true, command:string, source:string, version:string|null, candidates:Array}
 *   | {ok:false, code:string, detail:string, candidates:Array}>}
 */
export async function selectProviderNode(options = {}) {
  const env = options.env ?? process.env;
  const candidates = Array.isArray(options.candidates)
    ? options.candidates
    : providerNodeCandidates({ env, explicitCommand: options.explicitCommand ?? '' });
  const results = [];
  for (const candidate of candidates) {
    const result = await probeProviderNode(candidate, {
      providerCwd: options.providerCwd ?? '',
      env,
      ...(Number.isFinite(Number(options.timeoutMs)) ? { timeoutMs: Number(options.timeoutMs) } : {}),
    });
    results.push({ ...result, label: candidate.label ?? candidate.source ?? 'Node' });
    if (result.ok === true) {
      return {
        ok: true,
        command: result.command,
        source: result.source,
        version: result.version ?? null,
        candidates: results,
      };
    }
  }
  return {
    ok: false,
    code: PROVIDER_NODE_CODE.INCOMPATIBLE,
    detail:
      `no Node runtime could load node-datachannel from ${options.providerCwd || '(no provider cwd)'}; ` +
      `${results.length} candidate(s) tried: ` +
      results.map((entry) => `${entry.command}: ${entry.reason ?? 'failed'}`).join('; '),
    candidates: results,
  };
}
