/**
 * The product service behind the UI and the tools.
 *
 * It owns the two restore-point stores (manual/auto), the imported store, the automatic schedule,
 * the restore transaction, and the plugin reinstall step. The lower-level archive and restore
 * modules stay unaware of "manual" vs "auto"; this file is where those product words live.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { applyRestore, planRestoreFromArchive } from '../backup/restore.mjs';
import { readArchive } from '../backup/archive.mjs';
import {
  RESTORE_POINT_SCHEMA,
  categoryDir,
  chooseRestorePointFile,
  chooseRoot,
  createRestorePoint,
  defaultRoot,
  estimateRestorePoint,
  importRestorePoint,
  listCategory,
  readRestorePoint,
  resolveRoot,
  rootIsDefaultable,
  sidecarPath,
} from './archive.mjs';
import { readProfilePlugins, reinstallPlugins } from './plugins.mjs';

export const DEFAULT_CONFIG = Object.freeze({
  root: '',
  autoEnabled: false,
  autoTime: '22:00',
  keepManual: 2,
  keepAuto: 2,
  sessionScope: 'active',
  includeConfig: true,
  includePlugins: true,
  includeSessions: true,
  includePluginPackages: false,
  profile: 'desktop',
  advanced: { enabled: false },
});

/** Normalize the row config; unknown keys are dropped rather than reflected into the service. */
export function normalizeConfig(raw) {
  const value = raw !== null && typeof raw === 'object' ? raw : {};
  const scope = value.sessionScope === 'all' || value.sessionScope === 'archived' ? value.sessionScope : 'active';
  const keep = (input, fallback) => (Number.isSafeInteger(input) && input > 0 && input <= 20 ? input : fallback);
  const time = typeof value.autoTime === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/u.test(value.autoTime) ? value.autoTime : '22:00';
  return {
    root: typeof value.root === 'string' ? value.root.trim() : '',
    autoEnabled: value.autoEnabled === true,
    autoTime: time,
    keepManual: keep(value.keepManual, 2),
    keepAuto: keep(value.keepAuto, 2),
    sessionScope: scope,
    includeConfig: value.includeConfig !== false,
    includePlugins: value.includePlugins !== false,
    includeSessions: value.includeSessions !== false,
    includePluginPackages: value.includePluginPackages === true,
    profile: typeof value.profile === 'string' && value.profile !== '' ? value.profile : 'desktop',
    advanced: { enabled: value.advanced?.enabled === true },
  };
}

/** Where this DSH home lives. `DSH_HOME` wins; the default is the desktop client's home. */
export function resolveDshHome(explicit) {
  if (typeof explicit === 'string' && explicit !== '') return path.resolve(explicit);
  if (typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME !== '') return path.resolve(process.env.DSH_HOME);
  return path.join(os.homedir(), '.dsh');
}

function stateFile(root) {
  return path.join(root, 'state.json');
}

/**
 * The chosen root cannot live only inside that root: after a restart the service would not know
 * where to look. This tiny pointer sits in the DSH home, so it survives a root change and a
 * machine-local folder pick on macOS/Linux.
 */
function rootPointerFile(dshHome) {
  return path.join(dshHome, '.w2m-restore-root.json');
}

function readRootPointer(dshHome) {
  try {
    const parsed = JSON.parse(fs.readFileSync(rootPointerFile(dshHome), 'utf8'));
    return typeof parsed?.root === 'string' ? parsed.root.trim() : '';
  } catch {
    return '';
  }
}

function writeRootPointer(dshHome, root) {
  try {
    fs.mkdirSync(dshHome, { recursive: true });
    const file = rootPointerFile(dshHome);
    const tmp = `${file}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, `${JSON.stringify({ root, updated_at: new Date().toISOString() }, null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, file);
  } catch {
    // The root's own state.json still carries the root; a pointer failure must not block a save.
  }
}

/** Runtime settings that outlive a plugin reload: the auto switch and last run. */
export function readState(root) {
  try {
    const parsed = JSON.parse(fs.readFileSync(stateFile(root), 'utf8'));
    return parsed !== null && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

export function writeState(root, patch) {
  const current = readState(root);
  const next = { ...current, ...patch, updated_at: new Date().toISOString() };
  fs.mkdirSync(root, { recursive: true });
  const tmp = `${stateFile(root)}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, stateFile(root));
  return next;
}

function effectiveConfig(raw, dshHome) {
  const config = normalizeConfig(raw);
  const home = resolveDshHome(dshHome);
  const pinnedRoot = config.root === '' ? readRootPointer(home) : '';
  const seedRoot = resolveRoot(config.root || pinnedRoot);
  const state = seedRoot === '' ? {} : readState(seedRoot);
  const storedRoot = typeof state.root === 'string' && state.root !== '' ? resolveRoot(state.root) : '';
  const root = config.root !== ''
    ? seedRoot
    : pinnedRoot !== ''
      ? seedRoot
      : storedRoot || seedRoot;
  return {
    ...config,
    root,
    autoEnabled: state.autoEnabled === undefined ? config.autoEnabled : state.autoEnabled === true,
    autoTime: typeof state.autoTime === 'string' ? state.autoTime : config.autoTime,
    keepManual: Number.isSafeInteger(state.keepManual) && state.keepManual > 0 && state.keepManual <= 20 ? state.keepManual : config.keepManual,
    keepAuto: Number.isSafeInteger(state.keepAuto) && state.keepAuto > 0 && state.keepAuto <= 20 ? state.keepAuto : config.keepAuto,
    sessionScope: state.sessionScope === 'all' || state.sessionScope === 'archived' || state.sessionScope === 'active' ? state.sessionScope : config.sessionScope,
    includeConfig: state.includeConfig === undefined ? config.includeConfig : state.includeConfig !== false,
    includePlugins: state.includePlugins === undefined ? config.includePlugins : state.includePlugins !== false,
    includeSessions: state.includeSessions === undefined ? config.includeSessions : state.includeSessions !== false,
    includePluginPackages: state.includePluginPackages === undefined ? config.includePluginPackages : state.includePluginPackages === true,
    last_auto_at: typeof state.last_auto_at === 'string' ? state.last_auto_at : null,
    last_auto_file: typeof state.last_auto_file === 'string' ? state.last_auto_file : null,
    last_auto_error: typeof state.last_auto_error === 'string' ? state.last_auto_error : null,
  };
}

/** Build the product status object the panel and the settings section both render. */
export function getStatus(raw, options = {}) {
  const config = effectiveConfig(raw, options.dshHome);
  const dshHome = resolveDshHome(options.dshHome);
  const profile = config.profile;
  const profileInfo = readProfilePlugins({ dshHome, profile });
  const manual = config.root === '' ? [] : listCategory(config.root, 'manual');
  const auto = config.root === '' ? [] : listCategory(config.root, 'auto');
  const imported = config.root === '' ? [] : listCategory(config.root, 'imported');
  return {
    ok: true,
    schema: RESTORE_POINT_SCHEMA,
    platform: process.platform,
    platform_label: process.platform === 'win32' ? 'Windows' : process.platform === 'darwin' ? 'macOS' : 'Linux',
    dsh_home: dshHome,
    profile,
    profile_ok: profileInfo.ok,
    plugin_count: profileInfo.ok ? profileInfo.plugins.length : 0,
    root: config.root,
    root_default: defaultRoot(),
    root_is_default: config.root === defaultRoot(),
    root_chosen: config.root !== '',
    root_defaultable: rootIsDefaultable(),
    root_writable: config.root !== '' && canWrite(config.root),
    auto_enabled: config.autoEnabled,
    auto_time: config.autoTime,
    last_auto_at: config.last_auto_at,
    last_auto_file: config.last_auto_file,
    last_auto_error: config.last_auto_error,
    keep_manual: config.keepManual,
    keep_auto: config.keepAuto,
    session_scope: config.sessionScope,
    include_config: config.includeConfig,
    include_plugins: config.includePlugins,
    include_sessions: config.includeSessions,
    include_plugin_packages: config.includePluginPackages,
    counts: {
      manual: manual.length,
      auto: auto.length,
      imported: imported.length,
      plugins: profileInfo.ok ? profileInfo.plugins.length : 0,
    },
    stores: {
      manual: { dir: config.root === '' ? null : categoryDir(config.root, 'manual'), points: manual },
      auto: { dir: config.root === '' ? null : categoryDir(config.root, 'auto'), points: auto },
      imported: { dir: config.root === '' ? null : categoryDir(config.root, 'imported'), points: imported },
    },
    plugins: profileInfo.ok ? profileInfo.plugins : [],
    advanced: { enabled: config.advanced.enabled, visible: false },
  };
}

function canWrite(root) {
  try {
    fs.mkdirSync(root, { recursive: true });
    const probe = path.join(root, `.probe-${process.pid}`);
    fs.writeFileSync(probe, 'ok');
    fs.rmSync(probe, { force: true });
    return true;
  } catch {
    return false;
  }
}

/** Estimate before creating, so "一键设置" is not a blind button. */
export function getEstimate(raw, options = {}) {
  const config = effectiveConfig(raw, options.dshHome);
  const dshHome = resolveDshHome(options.dshHome);
  return estimateRestorePoint({
    dshHome,
    profile: config.profile,
    sessionScope: config.sessionScope,
  });
}

/** Create a manual restore point from the current live home. */
export async function createManual(raw, options = {}) {
  const config = effectiveConfig(raw, options.dshHome);
  const dshHome = resolveDshHome(options.dshHome);
  const root = resolveRoot(config.root);
  if (root === '') {
    return { ok: false, reason_code: 'RESTORE_POINT_ROOT_REQUIRED', detail: 'choose a restore point folder first' };
  }
  return createRestorePoint({
    dshHome,
    root,
    kind: 'manual',
    profile: config.profile,
    sessionScope: config.sessionScope,
    includeConfig: config.includeConfig,
    includePlugins: config.includePlugins,
    includeSessions: config.includeSessions,
    includePluginPackages: config.includePluginPackages,
    keep: config.keepManual,
    runner: options.runner,
    onProgress: options.onProgress,
  });
}

/** Create an automatic restore point. The scheduler calls this; so can a tool. */
export async function createAuto(raw, options = {}) {
  const config = effectiveConfig(raw, options.dshHome);
  const dshHome = resolveDshHome(options.dshHome);
  const root = resolveRoot(config.root);
  if (root === '') {
    return { ok: false, reason_code: 'RESTORE_POINT_ROOT_REQUIRED', detail: 'choose a restore point folder first' };
  }
  const result = await createRestorePoint({
    dshHome,
    root,
    kind: 'auto',
    profile: config.profile,
    sessionScope: config.sessionScope,
    includeConfig: config.includeConfig,
    includePlugins: config.includePlugins,
    includeSessions: config.includeSessions,
    includePluginPackages: config.includePluginPackages,
    keep: config.keepAuto,
    runner: options.runner,
    onProgress: options.onProgress,
  });
  try {
    writeState(root, result.ok
      ? { last_auto_at: new Date().toISOString(), last_auto_file: result.file, last_auto_error: null }
      : { last_auto_at: new Date().toISOString(), last_auto_error: result.detail ?? result.reason_code });
  } catch {
    // The restore point itself is the artifact; a state write failure must not hide it.
  }
  return result;
}

/** Validate a restore point and return what a restore would do, without writing anything. */
export function planRestore(raw, file, options = {}) {
  const config = effectiveConfig(raw, options.dshHome);
  const dshHome = resolveDshHome(options.dshHome);
  const point = readRestorePoint(file);
  if (!point.ok) return point;
  const scopes = restoreScopesFor(config);
  const plan = planRestoreFromArchive({
    file,
    dshHome,
    scopes,
    allowLiveHome: true,
    allowStaticValidation: options.allowStaticValidation !== false,
    // A restore point can contain sessions from a workspace that was never written to the live registry (DSH's
    // default workspace is the common case). A clean target still needs a directory to attach them to; the other
    // archived workspaces keep their recorded paths.
    workspacePath: options.workspacePath ?? path.join(dshHome, 'restored-workspace'),
    harness: options.harness,
    platform: process.platform,
  });
  if (!plan.ok) return plan;
  const plugins = config.includePlugins ? (point.point.plugins ?? []) : [];
  return {
    ok: true,
    file,
    point: point.point,
    counts: point.counts,
    plan,
    plugins,
    plugin_packages: options.includePluginPackages === true ? (point.point.plugin_package_files ?? {}) : {},
    will: {
      sessions: plan.candidates?.length ?? 0,
      attachments: plan.attachments?.length ?? 0,
      config_files: (plan.files ?? []).filter((row) => row.kind === 'config').length,
      state_files: (plan.files ?? []).filter((row) => row.kind === 'state').length,
      registry: plan.registry_from_backup_document === true || plan.registry?.changed === true,
      plugins: plugins.length,
      restart_required: true,
    },
    warnings: [
      '还原会覆盖当前配置与会话；覆盖前会在 DSH home 的 .w2m-restore-backups/ 下写一份可回滚副本。',
      '第三方插件会联网安装 npm latest；如果本机没有网络，还原会在写入任何文件前停止。',
      '还原完成后需要重启 DSH 客户端，工作区才会完整显示。',
    ],
  };
}

function restoreScopesFor(config) {
  const scopes = [];
  if (config.includeSessions) scopes.push('sessions', 'attachments');
  if (config.includeConfig) scopes.push('config', 'state');
  // Registry is not optional: it is how the archived session ids are attached to a workspace.
  scopes.push('registry');
  return scopes;
}

/**
 * Restore a point:
 *   1. read and plan (no writes)
 *   2. reinstall third-party plugins (network); abort before touching the home on failure
 *   3. apply the file restore (pre-restore copies first)
 *   4. return the workspace hint; the UI reloads the page
 */
export async function restorePoint(raw, input, options = {}) {
  const config = effectiveConfig(raw, options.dshHome);
  const dshHome = resolveDshHome(options.dshHome);
  const file = path.resolve(input.file);
  const point = readRestorePoint(file);
  if (!point.ok) return point;
  const scopes = restoreScopesFor(config);
  const plan = planRestoreFromArchive({
    file,
    dshHome,
    scopes,
    allowLiveHome: true,
    allowStaticValidation: options.allowStaticValidation !== false,
    // A restore point can contain sessions from a workspace that was never written to the live registry (DSH's
    // default workspace is the common case). A clean target still needs a directory to attach them to; the other
    // archived workspaces keep their recorded paths.
    workspacePath: options.workspacePath ?? path.join(dshHome, 'restored-workspace'),
    harness: options.harness,
    platform: process.platform,
  });
  if (!plan.ok) return plan;

  const plugins = input.installPlugins === false || !config.includePlugins ? [] : (point.point.plugins ?? []);
  let install = null;
  if (plugins.length > 0) {
    const profileDir = path.join(dshHome, 'profiles', config.profile);
    // A restore point is also the disaster-recovery path onto a clean machine: the profile directory may not
    // exist yet, but npm needs a cwd for the reinstall. applyRestore writes the archived package.json after this.
    fs.mkdirSync(profileDir, { recursive: true });
    let packages = {};
    let temp = null;
    if (input.useSavedPackages === true && point.point.plugin_package_files !== undefined) {
      temp = fs.mkdtempSync(path.join(os.tmpdir(), 'restore-dsh-packages-'));
      try {
        packages = extractPluginPackages(file, point.point.plugin_package_files, temp);
      } catch (error) {
        fs.rmSync(temp, { recursive: true, force: true });
        return {
          ok: false,
          reason_code: 'RESTORE_PLUGIN_PACKAGE_INVALID',
          detail: error instanceof Error ? error.message : String(error),
        };
      }
    }
    try {
      install = await reinstallPlugins({
        profileDir,
        plugins,
        packages,
        runner: options.runner,
        onProgress: options.onProgress,
      });
    } finally {
      if (temp !== null) fs.rmSync(temp, { recursive: true, force: true });
    }
    if (!install.ok) {
      return {
        ok: false,
        reason_code: install.reason_code,
        detail: install.detail,
        stage: 'plugin-install',
        plugins: install,
        plan_ready: true,
      };
    }
  }

  const applied = applyRestore({ plan, dshHome });
  if (!applied.ok) {
    return {
      ...applied,
      stage: 'file-restore',
      plugins: install,
    };
  }
  return {
    ok: true,
    file,
    point: point.point,
    stage: 'restored',
    plugins: install,
    restore: applied,
    workspace: plan.registry?.workspace ?? null,
    display_hint: 'DSH 工作区已写入注册表。刷新或重启客户端后，在左侧工作区列表即可看到还原的会话。账户与机器身份不会还原；使用了令牌的插件（如 W2M、IM、fang 桥）可能需要重新登录或配对。',
    pre_restore_dir: applied.pre_restore_dir ?? null,
  };
}

function extractPluginPackages(file, mapping, destination) {
  const archive = readArchive(file);
  if (archive.ok !== true) throw new Error(archive.detail ?? 'archive unreadable');
  const byRel = new Map(archive.entries.map((entry) => [entry.name, entry.data]));
  const packages = {};
  for (const [name, rel] of Object.entries(mapping)) {
    const data = byRel.get(rel);
    if (data === undefined) throw new Error(`${rel}: plugin package is missing`);
    const target = path.join(destination, path.basename(rel));
    fs.writeFileSync(target, data);
    packages[name] = target;
  }
  return packages;
}

/** Import a restore point from another machine into the imported store. */
export function importPoint(raw, input, options = {}) {
  const config = effectiveConfig(raw, options.dshHome);
  return importRestorePoint({ root: resolveRoot(config.root), file: input.file, dshHome: resolveDshHome(options.dshHome) });
}

/** Persist the user's restore-point options (root, schedule, scope, retention). */
export function saveSettings(raw, patch, options = {}) {
  const current = effectiveConfig(raw, options.dshHome);
  const root = resolveRoot(typeof patch.root === 'string' ? patch.root : current.root);
  if (root === '') {
    return { ok: false, reason_code: 'RESTORE_POINT_ROOT_REQUIRED', detail: 'choose a folder first' };
  }
  const keep = (value, fallback) => (Number.isSafeInteger(value) && value > 0 && value <= 20 ? value : fallback);
  const scope = patch.sessionScope === 'all' || patch.sessionScope === 'archived' || patch.sessionScope === 'active'
    ? patch.sessionScope
    : current.sessionScope;
  const next = {
    root,
    autoEnabled: patch.autoEnabled === undefined ? current.autoEnabled : patch.autoEnabled === true,
    autoTime: typeof patch.autoTime === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/u.test(patch.autoTime) ? patch.autoTime : current.autoTime,
    keepManual: keep(patch.keepManual, current.keepManual),
    keepAuto: keep(patch.keepAuto, current.keepAuto),
    sessionScope: scope,
    includeConfig: patch.includeConfig === undefined ? current.includeConfig : patch.includeConfig !== false,
    includePlugins: patch.includePlugins === undefined ? current.includePlugins : patch.includePlugins !== false,
    includeSessions: patch.includeSessions === undefined ? current.includeSessions : patch.includeSessions !== false,
    includePluginPackages: patch.includePluginPackages === undefined ? current.includePluginPackages : patch.includePluginPackages === true,
  };
  writeState(root, next);
  writeRootPointer(resolveDshHome(options.dshHome), root);
  return { ok: true, root, ...next };
}

/** Open the OS folder picker; only macOS/Linux need it, Windows has a default. */
export async function pickRoot(raw, options = {}) {
  const config = effectiveConfig(raw, options.dshHome);
  return chooseRoot(config.root !== '' ? config.root : defaultRoot());
}

/** Open the OS file picker for a restore point from another machine. */
export async function pickImportFile(raw) {
  const config = normalizeConfig(raw);
  return chooseRestorePointFile(config.root !== '' ? config.root : defaultRoot());
}

/**
 * A tiny local-time scheduler. It fires once per matching minute, records the slot in state.json,
 * and reschedules itself. It stops when the plugin is disposed.
 */
export function startAutoScheduler(input) {
  let timer = null;
  let stopped = false;
  const tick = async () => {
    if (stopped) return;
    const config = effectiveConfig(input.getConfig(), input.dshHome);
    try {
      if (!config.autoEnabled || config.root === '') {
        timer = setTimeout(tick, 30_000);
        timer.unref?.();
        return;
      }
      const now = new Date();
      const hhmm = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
      const slot = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')} ${hhmm}`;
      const state = readState(config.root);
      if (hhmm === config.autoTime && state.last_auto_slot !== slot) {
        writeState(config.root, { last_auto_slot: slot });
        await input.onRun(config);
      }
    } catch (error) {
      input.onError?.(error);
    } finally {
      if (!stopped) {
        timer = setTimeout(tick, 30_000);
        timer.unref?.();
      }
    }
  };
  timer = setTimeout(tick, 2_000);
  timer.unref?.();
  return () => {
    stopped = true;
    if (timer !== null) clearTimeout(timer);
  };
}

export { createRestorePoint, listCategory, readRestorePoint, resolveRoot, sidecarPath };

