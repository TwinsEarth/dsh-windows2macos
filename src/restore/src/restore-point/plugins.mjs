/**
 * Third-party plugin discovery and reinstall.
 *
 * A DSH profile names the bundles it loads in `dsh.profile.bundles` and pins their versions in
 * `dependencies`. A restore point records both, but restores the *code* by installing
 * `<name>@latest` from npm (or a tarball the user explicitly asked to save) and then writes the
 * archived `package.json` / `cordis.patch.yml` back. The plugin list is therefore a reinstall
 * manifest, not a copy of `node_modules`.
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

/** The package doing the restore must never reinstall itself while it is running. */
export const SELF_PLUGIN = '@twinsearth/restore-dsh-plugin';

/** The W2M host plugin owns this subpath; reinstalling it would replace the running host. */
export const W2M_PLUGIN = '@twinsearth/w2m-dsh-plugin';

/** Packages that must never be in a restore point's reinstall list. */
export const SELF_PACKAGES = new Set([SELF_PLUGIN, W2M_PLUGIN]);

/** Official DSH bundles are shipped by the client, not third-party plugins. */
const OFFICIAL_SCOPE = '@deepseek-ai/';

/** A package name that can safely be passed to npm as one argv element. */
export function isSafePackageName(name) {
  return typeof name === 'string'
    && name.length > 0
    && name.length <= 214
    && /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/iu.test(name);
}

/** True for a third-party bundle (not an official or self/host package). */
export function isThirdParty(name) {
  return isSafePackageName(name) && !name.startsWith(OFFICIAL_SCOPE) && !SELF_PACKAGES.has(name);
}

function readJson(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

/**
 * Parse the subset of `cordis.patch.yml` this feature needs: each row's id, package name, and
 * `disabled` flag. It is not a YAML parser; it deliberately reads only the row headers.
 *
 * @param {string} text
 * @returns {Array<{id: string|null, name: string|null, disabled: boolean|null}>}
 */
export function parsePluginRows(text) {
  const rows = [];
  let current = null;
  for (const raw of String(text ?? '').split(/\r?\n/u)) {
    const line = raw.trim();
    const id = /^-\s+id:\s*['"]?([^'"\s]+)['"]?\s*$/u.exec(line);
    if (id !== null) {
      if (current !== null) rows.push(current);
      current = { id: id[1], name: null, disabled: null };
      continue;
    }
    if (current === null) continue;
    const name = /^name:\s*['"]?([^'"\s]+)['"]?\s*$/u.exec(line);
    if (name !== null) {
      current.name = name[1];
      continue;
    }
    const disabled = /^disabled:\s*(true|false)\s*$/iu.exec(line);
    if (disabled !== null) current.disabled = disabled[1].toLowerCase() === 'true';
  }
  if (current !== null) rows.push(current);
  return rows;
}

/**
 * Read the third-party install list of a DSH profile.
 *
 * @param {{dshHome: string, profile?: string}} input
 * @returns {{
 *   ok: boolean, profile_dir: string|null, bundles: string[], dependencies: Record<string,string>,
 *   plugins: Array<{name: string, version: string|null, enabled: boolean|null, row_id: string|null, source: string}>,
 *   rows: Array<object>, reason_code?: string, detail?: string
 * }}
 */
export function readProfilePlugins(input) {
  const dshHome = path.resolve(input.dshHome);
  const profile = typeof input.profile === 'string' && input.profile !== '' ? input.profile : 'desktop';
  const profileDir = path.join(dshHome, 'profiles', profile);
  const packageFile = path.join(profileDir, 'package.json');
  if (!fs.existsSync(packageFile)) {
    return {
      ok: false,
      reason_code: 'RESTORE_PROFILE_NOT_FOUND',
      detail: `${packageFile} does not exist`,
      profile_dir: profileDir,
      bundles: [],
      dependencies: {},
      plugins: [],
      rows: [],
    };
  }
  const pkg = readJson(packageFile, {});
  const bundles = Array.isArray(pkg?.dsh?.profile?.bundles)
    ? pkg.dsh.profile.bundles.filter((value) => typeof value === 'string' && value !== '')
    : [];
  const dependencies = {};
  for (const [name, version] of Object.entries(pkg?.dependencies ?? {})) {
    if (typeof version === 'string') dependencies[name] = version;
  }
  const patchFile = path.join(profileDir, 'cordis.patch.yml');
  let patchText = '';
  try {
    patchText = fs.readFileSync(patchFile, 'utf8');
  } catch {
    patchText = '';
  }
  const rows = parsePluginRows(patchText);
  const byName = new Map();
  for (const row of rows) {
    if (typeof row.name === 'string' && isSafePackageName(row.name)) byName.set(row.name, row);
  }
  const names = new Set(bundles);
  for (const row of rows) {
    if (typeof row.name === 'string' && isSafePackageName(row.name)) names.add(row.name);
  }
  const plugins = [];
  for (const name of names) {
    if (!isThirdParty(name)) continue;
    const row = byName.get(name) ?? null;
    plugins.push({
      name,
      version: dependencies[name] ?? null,
      // A bundle is loaded unless a patch row explicitly disables it. A row-only plugin has no
      // bundle declaration, so its enabled state is unknown rather than invented.
      enabled: row?.disabled === null || row?.disabled === undefined ? (bundles.includes(name) ? true : null) : row.disabled !== true,
      row_id: row?.id ?? null,
      source: bundles.includes(name) ? 'bundle' : 'row',
    });
  }
  plugins.sort((a, b) => a.name.localeCompare(b.name));
  return {
    ok: true,
    profile_dir: profileDir,
    bundles,
    dependencies,
    plugins,
    rows,
  };
}

/** A compact, filesystem-safe package folder name for a tarball. */
export function packageFileStem(name) {
  return String(name).replace(/^@/u, '').replace(/[\\/]/gu, '-').replace(/[^a-z0-9._-]/giu, '_');
}

/**
 * Run a child process with a bounded output buffer.
 *
 * @param {string} command
 * @param {string[]} args
 * @param {{cwd: string, env?: Record<string,string>, timeout_ms?: number}} options
 * @returns {Promise<{code: number|null, stdout: string, stderr: string, timed_out: boolean, error?: string}>}
 */
export function runProcess(command, args, options) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(command, args, {
        cwd: options.cwd,
        env: { ...process.env, npm_config_yes: 'true', npm_config_fund: 'false', npm_config_audit: 'false', ...options.env },
        shell: process.platform === 'win32',
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      resolve({ code: null, stdout: '', stderr: '', timed_out: false, error: error instanceof Error ? error.message : String(error) });
      return;
    }
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const cap = 128 * 1024;
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk) => { if (stdout.length < cap) stdout += String(chunk); });
    child.stderr?.on('data', (chunk) => { if (stderr.length < cap) stderr += String(chunk); });
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
    }, options.timeout_ms ?? 180_000);
    timer.unref?.();
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({ code: null, stdout, stderr, timed_out: timedOut, error: error.message });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, timed_out: timedOut });
    });
  });
}

/** npm's argv prefix; Windows needs the `.cmd` shim. */
function npmCommand() {
  return process.platform === 'win32' ? 'npm.cmd' : 'npm';
}

/**
 * Install the restore point's third-party plugins.
 *
 * @param {{
 *   profileDir: string,
 *   plugins: Array<{name: string, version?: string|null}>,
 *   packages?: Record<string, string>,
 *   runner?: typeof runProcess,
 *   timeout_ms?: number,
 *   onProgress?: (event: object) => void,
 * }} input
 * @returns {Promise<{ok: boolean, installed: object[], failed: object[], skipped: object[], reason_code?: string, detail?: string}>}
 */
export async function reinstallPlugins(input) {
  const runner = input.runner ?? runProcess;
  const packages = input.packages ?? {};
  const installed = [];
  const failed = [];
  const skipped = [];
  const plugins = Array.isArray(input.plugins) ? input.plugins : [];
  if (plugins.length === 0) return { ok: true, installed, failed, skipped };
  if (!fs.existsSync(input.profileDir)) {
    return {
      ok: false,
      reason_code: 'RESTORE_PROFILE_NOT_FOUND',
      detail: input.profileDir,
      installed,
      failed,
      skipped,
    };
  }
  for (const plugin of plugins) {
    const name = plugin?.name;
    if (!isSafePackageName(name)) {
      skipped.push({ name: String(name), reason: 'unsafe package name' });
      continue;
    }
    if (SELF_PACKAGES.has(name)) {
      skipped.push({ name, reason: 'the running restore/host plugin is not reinstalled' });
      continue;
    }
    const tarball = packages[name];
    const spec = typeof tarball === 'string' && tarball !== ''
      ? tarball
      : `${name}@latest`;
    const args = ['install', '--no-save', '--package-lock=false', '--omit=dev', '--prefer-online', spec];
    input.onProgress?.({ phase: 'install', name, spec });
    const result = await runner(npmCommand(), args, {
      cwd: input.profileDir,
      timeout_ms: input.timeout_ms ?? 180_000,
    });
    const row = {
      name,
      spec,
      code: result.code,
      timed_out: result.timed_out === true,
      stdout_tail: String(result.stdout ?? '').slice(-2000),
      stderr_tail: String(result.stderr ?? '').slice(-2000),
    };
    if (result.code === 0) {
      installed.push(row);
    } else {
      failed.push({ ...row, error: result.error ?? null });
      // Stop at the first failure: the profile is half-updated, and continuing would make the
      // failure set larger without improving the chance of a clean restore.
      input.onProgress?.({ phase: 'install-failed', name });
      return {
        ok: false,
        reason_code: 'RESTORE_PLUGIN_INSTALL_FAILED',
        detail: `${name}: npm exited ${String(result.code)}${result.timed_out === true ? ' (timeout)' : ''}`,
        installed,
        failed,
        skipped,
      };
    }
  }
  return { ok: true, installed, failed, skipped };
}

/**
 * Save plugin tarballs for a restore point. Only called when the user ticks "also save install
 * packages"; the default restore point never contains them.
 *
 * @param {{
 *   profileDir: string,
 *   plugins: Array<{name: string, version?: string|null}>,
 *   destination: string,
 *   runner?: typeof runProcess,
 *   timeout_ms?: number,
 * }} input
 * @returns {Promise<{ok: boolean, packages: Record<string,string>, files: Array<{name: string, file: string, bytes: number}>, failed: object[]}>}
 */
export async function packPluginTarballs(input) {
  const runner = input.runner ?? runProcess;
  const packages = {};
  const files = [];
  const failed = [];
  fs.mkdirSync(input.destination, { recursive: true });
  for (const plugin of input.plugins ?? []) {
    if (!isSafePackageName(plugin.name) || SELF_PACKAGES.has(plugin.name)) continue;
    const spec = `${plugin.name}@${typeof plugin.version === 'string' && plugin.version !== '' ? plugin.version : 'latest'}`;
    const result = await runner(npmCommand(), ['pack', spec, '--pack-destination', input.destination, '--json'], {
      cwd: input.profileDir,
      timeout_ms: input.timeout_ms ?? 180_000,
    });
    if (result.code !== 0) {
      failed.push({ name: plugin.name, spec, stderr_tail: String(result.stderr ?? '').slice(-2000) });
      continue;
    }
    const found = findPackedFile(result.stdout, input.destination, plugin.name);
    if (found === null) {
      failed.push({ name: plugin.name, spec, detail: 'npm pack produced no tarball' });
      continue;
    }
    const bytes = fs.statSync(found).size;
    packages[plugin.name] = found;
    files.push({ name: plugin.name, file: found, bytes });
  }
  return { ok: failed.length === 0, packages, files, failed };
}

function findPackedFile(stdout, destination, name) {
  let parsed = null;
  try {
    parsed = JSON.parse(String(stdout));
  } catch {
    parsed = null;
  }
  if (Array.isArray(parsed) && typeof parsed[0]?.filename === 'string') {
    const candidate = path.join(destination, parsed[0].filename);
    if (fs.existsSync(candidate)) return candidate;
  }
  const stem = packageFileStem(name);
  for (const entry of fs.existsSync(destination) ? fs.readdirSync(destination) : []) {
    if (entry.startsWith(`${stem}-`) && entry.endsWith('.tgz')) return path.join(destination, entry);
  }
  return null;
}
