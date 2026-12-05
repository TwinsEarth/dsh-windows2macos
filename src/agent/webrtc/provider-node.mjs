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
import { basename, delimiter, join, resolve } from 'node:path';

export const PROVIDER_NODE_CODE = Object.freeze({
  INCOMPATIBLE: 'WEBRTC_PROVIDER_NODE_INCOMPATIBLE',
  SELFCHECK_FAILED: 'WEBRTC_PROVIDER_SELFCHECK_FAILED',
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

/**
 * Whether the command string names an absolute path: a Windows drive letter, a UNC share, or a
 * POSIX root path. A bare name (`node`, `webrtc-engine`) resolves through PATH and is not absolute.
 * A POSIX path copied from another machine is still absolute even on Windows.
 */
export function isAbsoluteCommand(command) {
  if (typeof command !== 'string' || command.trim() === '') return false;
  const value = command.trim();
  if (/^[A-Za-z]:[\\/]/.test(value)) return true;
  if (value.startsWith('//') || value.startsWith('\\\\')) return true;
  if (value.startsWith('/')) return true;
  return false;
}

/** True only when the named file exists as a regular file on THIS machine. */
export function commandFileExists(command, { cwd = '' } = {}) {
  if (typeof command !== 'string' || command.trim() === '') return false;
  const value = command.trim();
  const resolved = isAbsoluteCommand(value) || cwd === '' ? value : resolve(cwd, value);
  return existing(resolved) !== null;
}

/**
 * Classify a configured `providerCommand` against the machine that is reading it.
 *
 * - `empty`  : nothing configured;
 * - `bare`   : a bare command name resolved later through PATH;
 * - `local`  : an absolute path that exists on this machine (keep it);
 * - `foreign`: an absolute path that does not exist here -- the shape copied from another machine's
 *   profile. It must not be probed as a viable Node and must not be persisted back into config.
 */
export function classifyProviderCommand(command, { cwd = '' } = {}) {
  const value = typeof command === 'string' ? command.trim() : '';
  if (value === '') return { kind: 'empty', absolute: false, exists: false, command: '' };
  const absolute = isAbsoluteCommand(value);
  if (!absolute) return { kind: 'bare', absolute: false, exists: commandFileExists(value, { cwd }), command: value };
  const exists = commandFileExists(value, { cwd });
  return { kind: exists ? 'local' : 'foreign', absolute: true, exists, command: value };
}

/**
 * Strip a pinned absolute path that does not exist on THIS machine before a config is persisted.
 *
 * A local absolute path the operator deliberately configured is kept; a bare command (`node`) is
 * kept for PATH resolution. A foreign absolute path is replaced by `''` plus a machine-local hint
 * that carries no drive-letter path. The hint records where the value came from and that the
 * launcher re-resolves locally; it never copies the foreign path back.
 *
 * @param {string} command
 * @param {{cwd?:string, source?:string}} [options]
 * @returns {{command:string, hint:object|null}}
 */
export function sanitizeForeignProviderCommand(command, { cwd = '', source = 'setup' } = {}) {
  const classified = classifyProviderCommand(command, { cwd });
  if (classified.kind !== 'foreign') return { command: classified.command, hint: null };
  return {
    command: '',
    hint: {
      source,
      resolved_by: 'machine_local',
      reason: 'foreign_absolute_path',
      original_basename: basename(classified.command),
    },
  };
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

/**
 * Directories a DSH install may live in.
 *
 * `DSH_HOME` holds per-user state (`dsh-runtimes`), not the desktop install itself. The desktop
 * bundle keeps its runtime under `<install>/resources/runtime/<channel>/dependencies/node/bin`, and
 * that is the path a profile may have pinned in `providerCommand` on the machine that produced the
 * config. On any other machine the same pinned path is an ENOENT, so the launcher has to be able to
 * find the equivalent Node from the install root it actually runs from.
 *
 * Only roots the caller or the platform names are probed; nothing is searched recursively and no
 * installer is invoked.
 */
function dshInstallRoots(env) {
  const roots = [];
  const add = (value) => {
    if (typeof value !== 'string' || value.trim() === '') return;
    const resolved = value.trim();
    const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    if (!roots.some((entry) => (process.platform === 'win32' ? entry.toLowerCase() : entry) === key)) {
      roots.push(resolved);
    }
  };
  add(env?.W2M_DSH_ROOT);
  add(env?.DSH_ROOT);
  add(env?.DSH_INSTALL_ROOT);
  if (process.platform === 'win32') {
    const local = env?.LOCALAPPDATA ?? process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local');
    const programFiles = env?.ProgramFiles ?? process.env.ProgramFiles ?? 'C:\\Program Files';
    const programFilesX86 =
      env?.['ProgramFiles(x86)'] ?? process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)';
    add(join(local, 'Programs', 'DSH'));
    add(join(local, 'DSH'));
    add(join(programFiles, 'DSH'));
    add(join(programFilesX86, 'DSH'));
    add('D:\\DSH');
    add('C:\\DSH');
  } else if (process.platform === 'darwin') {
    add('/Applications/DSH.app');
    add(join(homedir(), 'Applications', 'DSH.app'));
  } else {
    add('/opt/DSH');
    add('/usr/local/DSH');
    add(join(homedir(), '.local', 'share', 'DSH'));
  }
  return roots;
}

function dshNodeCandidates(env) {
  const dshHome = typeof env?.DSH_HOME === 'string' && env.DSH_HOME !== ''
    ? env.DSH_HOME
    : join(homedir(), '.dsh');
  const executable = process.platform === 'win32' ? 'node.exe' : 'node';
  const found = [];
  const add = (path) => {
    if (path !== null && !found.includes(path)) found.push(path);
  };
  const runtimeRoot = join(dshHome, 'dsh-runtimes');
  for (const runtime of directories(runtimeRoot)) {
    for (const relative of [
      join('dependencies', 'node', 'bin', executable),
      join('node', 'bin', executable),
      join('dependencies', 'node', executable),
    ]) {
      add(existing(join(runtimeRoot, runtime, relative)));
    }
  }

  // Desktop install layout. `<root>/resources/runtime/<channel>/...` is the current shape; older
  // builds used `<root>/runtime/<channel>/...`, and a portable build may put Node one level up.
  // `DSH.app/Contents/Resources` is the macOS equivalent.
  for (const root of dshInstallRoots(env)) {
    const resourceRoots = process.platform === 'darwin' && /\.app$/i.test(root)
      ? [join(root, 'Contents', 'Resources')]
      : [join(root, 'resources'), join(root, 'runtime'), root];
    for (const resourceRoot of resourceRoots) {
      for (const runtime of directories(join(resourceRoot, 'runtime'))) {
        add(existing(join(resourceRoot, 'runtime', runtime, 'dependencies', 'node', 'bin', executable)));
        add(existing(join(resourceRoot, 'runtime', runtime, 'node', 'bin', executable)));
      }
      for (const runtime of directories(resourceRoot)) {
        add(existing(join(resourceRoot, runtime, 'dependencies', 'node', 'bin', executable)));
      }
    }
  }

  const execPath = typeof process.execPath === 'string' ? process.execPath : '';
  if (execPath !== '' && isNodeExecutable(execPath)) add(execPath);
  return found.map((command) => ({ source: 'dsh', command, label: 'DSH runtime Node' }));
}

/**
 * Build the ordered, deduplicated candidate list.
 *
 * Resolution order (machine-local only; no relay, no other machine's config):
 *   1. `W2M_PROVIDER_NODE`;
 *   2. an explicit Node-shaped `providerCommand` that exists on this machine (a foreign absolute
 *      path copied from another profile is not added as a viable candidate);
 *   3. `extraCandidates`;
 *   4. the newest installed Doubao runtime Node;
 *   5. `node` on PATH;
 *   6. the DSH bundled Node(s), including `process.execPath`.
 *
 * @param {{env?:object, explicitCommand?:string, extraCandidates?:Array<{source?:string,command:string,label?:string}>, providerCwd?:string}} options
 */
export function providerNodeCandidates({
  env = process.env,
  explicitCommand = '',
  extraCandidates = [],
  providerCwd = '',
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
  const explicitClass = classifyProviderCommand(explicitCommand, { cwd: providerCwd });
  if (isNodeExecutable(explicitCommand) && explicitClass.kind !== 'foreign') {
    add({ source: 'provider_command', command: explicitCommand, label: 'configured providerCommand' });
  }
  for (const candidate of extraCandidates) add(candidate);
  for (const candidate of doubaoNodeCandidates(env)) add(candidate);
  for (const candidate of dshNodeCandidates(env)) add(candidate);
  for (const candidate of pathNodeCandidates(env)) add(candidate);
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
    : providerNodeCandidates({
        env,
        explicitCommand: options.explicitCommand ?? '',
        providerCwd: options.providerCwd ?? '',
      });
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
      `no Node runtime could load node-datachannel from ${basename(options.providerCwd || '(no provider cwd)')}; ` +
      `${results.length} candidate(s) tried: ` +
      results.map((entry) => `${basename(entry.command)}: ${entry.reason ?? 'failed'}`).join('; '),
    candidates: results,
  };
}

/**
 * Local roots worth naming in a diagnostic. Only source labels are reported -- never a resolved
 * absolute path: the diagnostics face can travel to the fleet status view, and a local drive
 * path is private to this machine.
 */
function localRoots(env) {
  const dshHomeSource =
    typeof env?.DSH_HOME === 'string' && env.DSH_HOME !== '' ? 'DSH_HOME' : 'default';
  const dshRootSources = ['W2M_DSH_ROOT', 'DSH_ROOT', 'DSH_INSTALL_ROOT']
    .filter((name) => typeof env?.[name] === 'string' && env[name] !== '');
  return { dsh_home_source: dshHomeSource, dsh_root_sources: dshRootSources };
}

function resolveScriptPath(script, cwd) {
  return isAbsoluteCommand(script) || cwd === '' ? script.trim() : resolve(cwd, script.trim());
}

/**
 * Reportable view of one probed candidate: source label + basename + reason, no absolute path.
 * The full command stays on the local process; the diagnostics face only carries what the fleet
 * status view needs to name the failure.
 */
function redactCandidate(entry) {
  if (entry === null || typeof entry !== 'object') return entry;
  const command = typeof entry.command === 'string' ? entry.command : '';
  const out = {
    source: entry.source ?? 'unknown',
    label: entry.label ?? entry.source ?? 'Node',
    basename: command !== '' ? basename(command) : null,
    ok: entry.ok ?? null,
    reason: entry.reason ?? null,
  };
  if (entry.version !== undefined) out.version = entry.version ?? null;
  return out;
}

/**
 * Pre-start / pre-pair provider self-check, evaluated against THIS machine only.
 *
 * Checks, in order:
 *   1. every provider script referenced by `args` (or `providerScript`) exists on disk;
 *   2. the provider executable exists and can spawn;
 *   3. the selected Node can load `node-datachannel` (version/addon compatibility).
 *
 * It never reads the relay or another machine's config. On failure it returns
 * `WEBRTC_PROVIDER_SELFCHECK_FAILED` with the tried candidates, each carrying its reason (ENOENT,
 * version/addon incompatible, non-Node, foreign path), plus this machine's local roots.
 *
 * @param {{command?:string, args?:string[], cwd?:string, providerCwd?:string, env?:object,
 *   providerScript?:string, timeoutMs?:number}} options
 * @returns {Promise<{ok:true, command:string, source:string, version:string|null, candidates:Array,
 *   checks:Array} | {ok:false, code:string, detail:string, candidates:Array, local_root:object,
 *   checks:Array}>}
 */
export async function runProviderSelfCheck(options = {}) {
  const env = options.env ?? process.env;
  const cwd = options.providerCwd ?? options.cwd ?? '';
  const command = typeof options.command === 'string' ? options.command : '';
  const args = Array.isArray(options.args) ? options.args : [];
  const checks = [];
  const local_root = localRoots(env);

  // 1. Provider script file existence.
  const scriptArgs = args.filter((arg) => typeof arg === 'string' && /\.(?:cjs|mjs|js)$/i.test(arg));
  const scriptPaths = [...scriptArgs];
  if (typeof options.providerScript === 'string' && options.providerScript !== '') {
    scriptPaths.push(options.providerScript);
  }
  const missingResolved = [];
  for (const script of scriptPaths) {
    const resolved = resolveScriptPath(script, cwd);
    if (!commandFileExists(resolved)) missingResolved.push(resolved);
  }
  // Report basenames only; the resolved local path stays on this machine.
  const missingScripts = missingResolved.map((resolved) => basename(resolved));
  checks.push({ check: 'provider_script', ok: missingResolved.length === 0, missing: missingScripts });

  // 2/3. Executable existence, spawnability and addon compatibility.
  const classified = classifyProviderCommand(command, { cwd });
  let providerResult;
  if (classified.kind === 'foreign') {
    providerResult = {
      ok: false,
      code: PROVIDER_NODE_CODE.INCOMPATIBLE,
      detail: `configured providerCommand is an absolute path absent on this machine (${basename(classified.command)}); re-resolve locally`,
      candidates: [
        {
          source: 'provider_command',
          command: classified.command,
          label: 'configured providerCommand',
          ok: false,
          reason: 'foreign absolute path: file does not exist on this machine',
        },
      ],
    };
  } else if (isNodeExecutable(command) || (command.trim() === '' && scriptPaths.length > 0)) {
    providerResult = await selectProviderNode({
      providerCwd: cwd,
      env,
      explicitCommand: command,
      ...(Number.isFinite(Number(options.timeoutMs)) ? { timeoutMs: Number(options.timeoutMs) } : {}),
    });
  } else if (command.trim() !== '') {
    providerResult = classified.exists
      ? {
          ok: true,
          command,
          source: 'native',
          version: null,
          candidates: [{ source: 'native', command, label: 'native engine binary', ok: true, reason: null }],
        }
      : {
          ok: false,
          code: PROVIDER_NODE_CODE.INCOMPATIBLE,
          detail: `native provider binary not found: ${basename(command)}`,
          candidates: [
            { source: 'native', command, label: 'native engine binary', ok: false, reason: 'ENOENT: file does not exist' },
          ],
        };
  } else {
    providerResult = {
      ok: false,
      code: PROVIDER_NODE_CODE.INCOMPATIBLE,
      detail: 'no providerCommand and no provider script argument',
      candidates: [],
    };
  }
  const executableCheck = {
    check: 'provider_executable',
    ok: providerResult.ok === true,
    source: providerResult.source ?? null,
    version: providerResult.version ?? null,
  };
  if (providerResult.ok === true) executableCheck.basename = basename(providerResult.command ?? '');
  else executableCheck.reason = providerResult.detail ?? 'provider unavailable';
  checks.push(executableCheck);

  const candidates = providerResult.candidates ?? [];
  const reportCandidates = candidates.map(redactCandidate);
  if (missingResolved.length > 0 || providerResult.ok !== true) {
    const tried = reportCandidates
      .map((entry) => `${entry.source} ${entry.basename ?? entry.label}: ${entry.reason ?? (entry.ok ? 'ok' : 'failed')}`)
      .join('; ');
    const installRoots = local_root.dsh_root_sources.length > 0
      ? `, install root sources: ${local_root.dsh_root_sources.join(', ')}`
      : '';
    const detail =
      `provider self-check failed on this machine; ` +
      `script_missing=[${missingScripts.join(', ')}]; ` +
      `candidates tried: ${tried || '(none)'}; ` +
      `local root source: ${local_root.dsh_home_source}${installRoots}`;
    return {
      ok: false,
      code: PROVIDER_NODE_CODE.SELFCHECK_FAILED,
      detail,
      candidates: reportCandidates,
      local_root,
      checks,
    };
  }
  return {
    ok: true,
    command: providerResult.command,
    source: providerResult.source,
    version: providerResult.version ?? null,
    candidates: reportCandidates,
    checks,
  };
}
