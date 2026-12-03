/**
 * Restore-point archives.
 *
 * A restore point is a single self-contained `.tar.zst`:
 *
 *   manifest.json                         the file list and digests
 *   README.txt                            how to inspect it by hand
 *   RESTORE-POINT.json                    product metadata the UI and importer read
 *   sessions/<workspace>/<session-id>/... session logs, one folder per Session ID
 *   sessions/<workspace>/<session-id>/RESTORE-GUIDE.json
 *   attachments/v1/objects/...            attachment objects
 *   profiles/... cordis.patch.yml ...     config/state files (same relative paths as the home)
 *   plugin-packages/*.tgz                 optional, only when the user ticks "save install packages"
 *
 * The old backup line's repository, encryption, rotation and GC are not involved. This module writes
 * a plain pack directly from the live home and reads it back with the same archive reader a restore
 * uses, so "create" and "restore" cannot disagree about the format.
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

import { ARCHIVE_FORMAT, ARCHIVE_VERSION, readArchive } from '../backup/archive.mjs';
import { scanHome } from '../backup/scan.mjs';
import { collectScopeFiles, sanitizeScopeBuffer } from '../backup/scopes.mjs';
import { writeTar } from '../backup/tar.mjs';
import { readProfilePlugins, packPluginTarballs, packageFileStem } from './plugins.mjs';

export const RESTORE_POINT_SCHEMA = 'twinsearth-restore-point/1';
export const RESTORE_GUIDE_SCHEMA = 'twinsearth-restore-guide/1';
export const RESTORE_POINT_EXT = '.tar.zst';
export const WINDOWS_DEFAULT_ROOT = 'D:\\ToFuture';

/** Per-file ceiling for a session log: larger than this is refused with an actionable size. */
export const MAX_SESSION_BYTES = 1024 * 1024 * 1024;
/** Total pack ceiling; tar itself is 4 GiB, so refuse before the writer loses the last byte. */
export const MAX_POINT_BYTES = 3 * 1024 * 1024 * 1024;

export const RESTORE_POINT_CODES = Object.freeze({
  ROOT_REQUIRED: 'RESTORE_POINT_ROOT_REQUIRED',
  ROOT_UNWRITABLE: 'RESTORE_POINT_ROOT_UNWRITABLE',
  NO_SESSION: 'RESTORE_POINT_NO_SESSION',
  FILE_TOO_LARGE: 'RESTORE_POINT_FILE_TOO_LARGE',
  TOTAL_TOO_LARGE: 'RESTORE_POINT_TOTAL_TOO_LARGE',
  WRITE_FAILED: 'RESTORE_POINT_WRITE_FAILED',
  ARCHIVE_INVALID: 'RESTORE_POINT_ARCHIVE_INVALID',
  IMPORT_FAILED: 'RESTORE_POINT_IMPORT_FAILED',
});

/** The default root for this platform, or `''` when the user must pick one. */
export function defaultRoot(platform = process.platform) {
  return platform === 'win32' ? WINDOWS_DEFAULT_ROOT : '';
}

/** Whether a root is usable for automatic restore points without a picker. */
export function rootIsDefaultable(platform = process.platform) {
  return platform === 'win32';
}

/** Resolve and expand the configured root; `''` means "not chosen yet". */
export function resolveRoot(value, platform = process.platform) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (text === '') return defaultRoot(platform);
  return path.resolve(text.replace(/^~(?=$|[\\/])/u, os.homedir()));
}

/** The three visually separate stores. */
export function categoryDir(root, kind) {
  const folder = kind === 'auto' ? 'auto' : kind === 'imported' ? 'imported' : 'manual';
  return path.join(root, folder);
}

function stamp(now) {
  const pad = (value) => String(value).padStart(2, '0');
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

function safeRead(file, maxBytes) {
  const stat = fs.statSync(file);
  if (!stat.isFile()) return { ok: false, reason: 'not a regular file' };
  if (stat.size > maxBytes) return { ok: false, reason: 'too large', size: stat.size };
  return { ok: true, buffer: fs.readFileSync(file), size: stat.size };
}

function ensureWritableRoot(root) {
  try {
    fs.mkdirSync(root, { recursive: true });
    const probe = path.join(root, `.restore-point-write-${process.pid}`);
    fs.writeFileSync(probe, 'ok');
    fs.rmSync(probe, { force: true });
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/** Choose the sessions a restore point carries. Archived sessions are excluded by default. */
export function selectSessions(sessions, scope) {
  if (scope === 'all') return [...sessions];
  if (scope === 'archived') return sessions.filter((row) => row.flags?.archived === true);
  return sessions.filter((row) => row.flags?.archived !== true);
}

function workspaceFor(registry, session) {
  const id = session.session_id;
  for (const workspace of registry?.workspaces ?? []) {
    if (Array.isArray(workspace.sessionIds) && workspace.sessionIds.includes(id)) {
      return { id: workspace.id ?? null, path: workspace.path ?? null, title: workspace.title ?? null };
    }
  }
  return { id: null, path: session.header?.cwd ?? null, title: null };
}

function guideFor(input) {
  return {
    schema: RESTORE_GUIDE_SCHEMA,
    session_id: input.session.session_id,
    workspace_slug: input.session.workspace,
    workspace_id: input.workspace.id,
    workspace_path: input.workspace.path,
    workspace_title: input.workspace.title,
    source_machine: input.source_machine,
    source_dsh_home: input.dsh_home,
    created_at: input.created_at,
    session_file: input.session.rel,
    size: input.size,
    sha256: input.digest,
    archived: input.session.flags?.archived === true,
    pinned: input.session.flags?.pinned === true,
    restore_hint:
      'Import this restore point in DSH 左侧边栏 -> 一键还原点, then press 还原. ' +
      'The session is written back to this Session ID folder and re-registered in the workspace registry; restart DSH if the workspace does not appear immediately.',
  };
}

/**
 * Create one restore point.
 *
 * @param {{
 *   dshHome: string, root: string, kind?: 'manual'|'auto', profile?: string,
 *   sessionScope?: 'active'|'all'|'archived',
 *   includeConfig?: boolean, includePlugins?: boolean, includeSessions?: boolean,
 *   includePluginPackages?: boolean, keep?: number, now?: Date, sourceMachine?: string,
 *   runner?: Function, onProgress?: (event: object) => void,
 * }} input
 */
export async function createRestorePoint(input) {
  const now = input.now ?? new Date();
  const dshHome = path.resolve(input.dshHome);
  const root = resolveRoot(input.root);
  if (root === '') {
    return {
      ok: false,
      reason_code: RESTORE_POINT_CODES.ROOT_REQUIRED,
      detail: 'macOS/Linux needs a folder chosen by the user; Windows defaults to D:\\ToFuture',
    };
  }
  const writable = ensureWritableRoot(root);
  if (writable !== null) {
    return { ok: false, reason_code: RESTORE_POINT_CODES.ROOT_UNWRITABLE, detail: `${root}: ${writable}` };
  }
  const kind = input.kind === 'auto' ? 'auto' : 'manual';
  const profile = typeof input.profile === 'string' && input.profile !== '' ? input.profile : 'desktop';
  const includeSessions = input.includeSessions !== false;
  const includeConfig = input.includeConfig !== false;
  const includePlugins = input.includePlugins !== false;
  const sessionScope = input.sessionScope === 'all' || input.sessionScope === 'archived' ? input.sessionScope : 'active';
  const keep = Number.isSafeInteger(input.keep) && input.keep > 0 ? input.keep : 2;
  const sourceMachine = input.sourceMachine ?? os.hostname();
  const createdAt = now.toISOString();
  const scan = scanHome({ dshHome });
  const selected = includeSessions ? selectSessions(scan.sessions, sessionScope) : [];
  if (includeSessions && selected.length === 0) {
    return {
      ok: false,
      reason_code: RESTORE_POINT_CODES.NO_SESSION,
      detail: `no ${sessionScope} session under ${dshHome}`,
    };
  }

  const entries = [];
  const files = [];
  const guides = [];
  let total = 0;
  const add = (rel, data, mtimeMs) => {
    total += data.length;
    if (total > MAX_POINT_BYTES) {
      const error = new Error(`restore point exceeds ${MAX_POINT_BYTES} bytes`);
      error.code = RESTORE_POINT_CODES.TOTAL_TOO_LARGE;
      throw error;
    }
    entries.push({ name: rel, data, mtimeMs });
  };

  try {
    for (const session of selected) {
      const read = safeRead(session.file, MAX_SESSION_BYTES);
      if (read.ok !== true) {
        return {
          ok: false,
          reason_code: read.reason === 'too large' ? RESTORE_POINT_CODES.FILE_TOO_LARGE : RESTORE_POINT_CODES.WRITE_FAILED,
          detail: `${session.rel}: ${read.reason}${read.size ? ` (${read.size} bytes)` : ''}`,
        };
      }
      const digest = sha256(read.buffer);
      add(session.rel, read.buffer, session.mtime_ms);
      files.push({
        rel: session.rel,
        kind: 'session',
        scope: 'sessions',
        reason: 'session log selected for the restore point',
        size: read.size,
        sha256: digest,
        session_id: session.session_id,
        attachment_id: null,
        flags: session.flags ?? null,
        mtime_ms: session.mtime_ms,
      });
      const workspace = workspaceFor(scan.registry, session);
      const guide = guideFor({ session, workspace, source_machine: sourceMachine, dsh_home: dshHome, created_at: createdAt, size: read.size, digest });
      const guideRel = `${path.posix.dirname(session.rel)}/RESTORE-GUIDE.json`;
      const guideBuffer = Buffer.from(`${JSON.stringify(guide, null, 2)}\n`, 'utf8');
      add(guideRel, guideBuffer, now.getTime());
      files.push({
        rel: guideRel,
        kind: 'guide',
        scope: 'sessions',
        reason: 'restore guide written next to the session log',
        size: guideBuffer.length,
        sha256: sha256(guideBuffer),
        session_id: session.session_id,
        attachment_id: null,
        flags: null,
        mtime_ms: now.getTime(),
      });
      guides.push({ session_id: session.session_id, rel: guideRel });
    }

    if (includeSessions && input.includeAttachments !== false) {
      for (const attachment of scan.attachments) {
        const read = safeRead(attachment.file, MAX_SESSION_BYTES);
        if (read.ok !== true) continue;
        const digest = sha256(read.buffer);
        add(attachment.rel, read.buffer, attachment.mtime_ms);
        files.push({
          rel: attachment.rel,
          kind: 'attachment',
          scope: 'attachments',
          reason: 'attachment object referenced by the selected sessions',
          size: read.size,
          sha256: digest,
          session_id: null,
          attachment_id: attachment.attachment_id ?? null,
          flags: null,
          mtime_ms: attachment.mtime_ms,
        });
      }
    }

    if (includeConfig) {
      const scopeFiles = collectScopeFiles({
        dshHome,
        scopes: ['registry', 'config', 'state'],
        includeSecrets: false,
        excludeRoots: [root],
      });
      if (scopeFiles.ok !== true) {
        return { ok: false, reason_code: RESTORE_POINT_CODES.WRITE_FAILED, detail: scopeFiles.detail ?? 'config collection failed' };
      }
      for (const row of scopeFiles.files) {
        // A restore point carries the profile's package.json, cordis.patch.yml and the state that
        // holds custom models. Credentials are excluded by collectScopeFiles; the remaining JSON/YAML
        // is value-redacted because a useful config can still contain a token field (for example the
        // W2M `signalToken` inside cordis.patch.yml).
        const read = safeRead(row.file, MAX_SESSION_BYTES);
        if (read.ok !== true) continue;
        const sanitized = sanitizeScopeBuffer(row.rel, read.buffer);
        const buffer = sanitized.buffer;
        const digest = sha256(buffer);
        add(row.rel, buffer, fs.statSync(row.file).mtimeMs);
        files.push({
          rel: row.rel,
          kind: row.kind,
          scope: row.scope,
          reason: row.reason ?? 'configuration/state selected for the restore point',
          size: buffer.length,
          sha256: digest,
          session_id: null,
          attachment_id: null,
          flags: sanitized.redacted ? 'credential-values-redacted' : null,
          mtime_ms: fs.statSync(row.file).mtimeMs,
        });
      }
    }

    const profileInfo = readProfilePlugins({ dshHome, profile });
    if (!profileInfo.ok) {
      return { ok: false, reason_code: 'RESTORE_PROFILE_NOT_FOUND', detail: profileInfo.detail };
    }
    const plugins = includePlugins ? profileInfo.plugins : [];
    const packages = {};
    if (includePlugins && input.includePluginPackages === true) {
      const temp = path.join(root, `.pack-${process.pid}-${Date.now()}`);
      try {
        const packed = await packPluginTarballs({
          profileDir: profileInfo.profile_dir,
          plugins,
          destination: temp,
          runner: input.runner,
        });
        for (const file of packed.files) {
          const read = fs.readFileSync(file.file);
          add(`plugin-packages/${path.basename(file.file)}`, read, now.getTime());
          packages[file.name] = `plugin-packages/${path.basename(file.file)}`;
        }
        if (packed.failed.length > 0 && packed.files.length === 0) {
          return {
            ok: false,
            reason_code: 'RESTORE_PLUGIN_PACK_FAILED',
            detail: `npm pack failed for ${packed.failed.map((row) => row.name).join(', ')}`,
          };
        }
      } finally {
        fs.rmSync(temp, { recursive: true, force: true });
      }
    }

    const point = {
      schema: RESTORE_POINT_SCHEMA,
      kind,
      created_at: createdAt,
      source_machine: sourceMachine,
      source_dsh_home: dshHome,
      profile,
      session_scope: sessionScope,
      options: {
        include_config: includeConfig,
        include_plugins: includePlugins,
        include_sessions: includeSessions,
        include_plugin_packages: input.includePluginPackages === true,
      },
      counts: {
        sessions: files.filter((file) => file.kind === 'session').length,
        attachments: files.filter((file) => file.kind === 'attachment').length,
        config: files.filter((file) => file.kind === 'config').length,
        state: files.filter((file) => file.kind === 'state').length,
        registry: files.filter((file) => file.kind === 'registry').length,
        plugins: plugins.length,
        guides: guides.length,
      },
      plugins,
      plugin_packages: Object.keys(packages),
      plugin_package_files: packages,
      guides,
    };
    const manifest = {
      format: ARCHIVE_FORMAT,
      version: ARCHIVE_VERSION,
      created_at: createdAt,
      dsh_home: dshHome,
      scope: sessionScope,
      counts: point.counts,
      files,
      notes: [
        'Plaintext tar + zstd restore point. It contains session logs, attachments and DSH configuration.',
        'Credentials (.credentials.yaml, .anonymous-user-id, device keys and similar) are excluded.',
        'Machine-local identity (xclient/, w2m/, fang/, ds-harness-remote/, storages/dsh-context/) is excluded.',
        'Secret fields left in JSON/YAML (token/secret/password/apiKey...) are saved as empty strings; affected plugins may need re-login or re-pairing.',
        'Extract with: zstd -d <file>.tar.zst && tar -xf <file>.tar',
        'Each file digest is recorded in manifest.json and in the source file list.',
      ],
      restore_point: point,
    };
    const readme = [
      'DSH one-click restore point',
      `created_at : ${createdAt}`,
      `kind       : ${kind}`,
      `source     : ${sourceMachine}`,
      `dsh_home   : ${dshHome}`,
      `sessions   : ${point.counts.sessions}`,
      `config     : ${point.counts.config}`,
      `state      : ${point.counts.state}`,
      `plugins    : ${point.counts.plugins}`,
      '',
      'Every session lives under sessions/<workspace>/<Session ID>/ and has a RESTORE-GUIDE.json.',
      'Import this file in DSH 左侧边栏 -> 一键还原点.',
      '',
    ].join('\n');
    add('manifest.json', Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8'), now.getTime());
    add('README.txt', Buffer.from(readme, 'utf8'), now.getTime());
    add('RESTORE-POINT.json', Buffer.from(`${JSON.stringify(point, null, 2)}\n`, 'utf8'), now.getTime());

    const tar = writeTar(entries);
    const zst = zlib.zstdCompressSync(tar);
    const folder = categoryDir(root, kind);
    fs.mkdirSync(folder, { recursive: true });
    let file = path.join(folder, `restore-${stamp(now)}${RESTORE_POINT_EXT}`);
    for (let n = 2; fs.existsSync(file); n += 1) {
      file = path.join(folder, `restore-${stamp(now)}-${n}${RESTORE_POINT_EXT}`);
    }
    const tmp = `${file}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, zst, { flag: 'wx' });
    fs.renameSync(tmp, file);
    writeSidecar(file, {
      point,
      counts: point.counts,
      sha256: sha256(zst),
      bytes: zst.length,
    });
    const pruned = pruneCategory(folder, keep, file);
    input.onProgress?.({ phase: 'created', file, bytes: zst.length });
    return {
      ok: true,
      file,
      kind,
      bytes: zst.length,
      sha256: sha256(zst),
      point,
      counts: point.counts,
      pruned,
    };
  } catch (error) {
    if (error?.code === RESTORE_POINT_CODES.TOTAL_TOO_LARGE) {
      return { ok: false, reason_code: error.code, detail: error.message };
    }
    return {
      ok: false,
      reason_code: RESTORE_POINT_CODES.WRITE_FAILED,
      detail: error instanceof Error ? error.message : String(error),
    };
  }
}

/** Keep the newest `keep` files this module owns; never touch a foreign file. */
export function pruneCategory(folder, keep, keepFile = null) {
  let names;
  try {
    names = fs.readdirSync(folder).filter((name) => /^restore-.*\.tar\.zst$/u.test(name));
  } catch {
    return [];
  }
  const rows = names
    .map((name) => {
      const file = path.join(folder, name);
      try {
        return { file, mtime_ms: fs.statSync(file).mtimeMs };
      } catch {
        return null;
      }
    })
    .filter((row) => row !== null)
    // File names carry the creation stamp, so two points created in the same
    // filesystem timestamp tick still prune in the right order.
    .sort((a, b) => path.basename(b.file).localeCompare(path.basename(a.file)));
  const pruned = [];
  for (const row of rows.slice(keep)) {
    if (keepFile !== null && path.resolve(row.file) === path.resolve(keepFile)) continue;
    try {
      fs.rmSync(row.file, { force: true });
      fs.rmSync(sidecarPath(row.file), { force: true });
      pruned.push(row.file);
    } catch {
      // A failed prune is reported by the next list; it must not fail the restore point itself.
    }
  }
  return pruned;
}

/** The small JSON sidecar that makes the UI list cheap: no need to decompress a 200 MB pack to draw a row. */
export function sidecarPath(file) {
  return `${file}.json`;
}

/** Write the sidecar next to a restore point. A sidecar is a cache; the archive stays authoritative. */
export function writeSidecar(file, value) {
  const target = sidecarPath(file);
  const tmp = `${target}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify({ schema: 'twinsearth-restore-point-sidecar/1', ...value }, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, target);
  return target;
}

function readSidecar(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(sidecarPath(file), 'utf8'));
    if (parsed?.schema !== 'twinsearth-restore-point-sidecar/1') return null;
    if (parsed?.point?.schema !== RESTORE_POINT_SCHEMA) return null;
    return parsed;
  } catch {
    return null;
  }
}

/** Read just the product metadata of a restore point, with its real file digest. */
export function readRestorePoint(file) {
  const archive = readArchive(file);
  if (archive.ok !== true) {
    return { ok: false, reason_code: RESTORE_POINT_CODES.ARCHIVE_INVALID, detail: archive.detail ?? 'not a restore point' };
  }
  const manifestPoint = archive.manifest?.restore_point;
  if (manifestPoint?.schema !== RESTORE_POINT_SCHEMA) {
    return { ok: false, reason_code: RESTORE_POINT_CODES.ARCHIVE_INVALID, detail: 'manifest.restore_point is missing or has an unknown schema' };
  }
  let bytes = 0;
  let sha = null;
  try {
    bytes = fs.statSync(file).size;
    sha = sha256(fs.readFileSync(file));
  } catch {
    // The archive was readable a moment ago; a missing stat is reported as zero rather than throwing.
  }
  return {
    ok: true,
    file,
    bytes,
    sha256: sha,
    point: manifestPoint,
    counts: archive.manifest.counts ?? manifestPoint.counts,
    manifest: archive.manifest,
  };
}

/** List one category, newest first. Unreadable files are rows with `ok:false`, not omissions. */
export function listCategory(root, kind) {
  const folder = categoryDir(root, kind);
  if (!fs.existsSync(folder)) return [];
  return fs.readdirSync(folder)
    .filter((name) => /^restore-.*\.tar\.zst$/u.test(name))
    .map((name) => {
      const file = path.join(folder, name);
      const bytes = fs.statSync(file).size;
      const sidecar = readSidecar(file);
      if (sidecar !== null && sidecar.bytes === bytes) {
        return {
          ok: true,
          kind,
          file,
          bytes,
          sha256: sidecar.sha256,
          point: sidecar.point,
          counts: sidecar.counts ?? sidecar.point.counts,
          metadata_source: 'sidecar',
        };
      }
      const row = readRestorePoint(file);
      if (!row.ok) return { ok: false, kind, file, bytes, error: row.detail };
      // A restore point copied from another machine has no sidecar yet. Writing it here means the
      // next list is cheap; a read-only folder simply leaves the fallback in place.
      try {
        writeSidecar(file, { point: row.point, counts: row.counts, sha256: row.sha256, bytes: row.bytes });
      } catch {
        // not fatal
      }
      return { ...row, kind, metadata_source: 'archive' };
    })
    .sort((a, b) => (b.point?.created_at ?? '').localeCompare(a.point?.created_at ?? ''));
}

/** Read the original restore-point digest without trusting the manifest. */
export function verifyRestorePoint(file) {
  return readRestorePoint(file);
}

/** Import a restore point produced on another machine. The source file is copied, never moved. */
export function importRestorePoint(input) {
  const root = resolveRoot(input.root);
  if (root === '') {
    return { ok: false, reason_code: RESTORE_POINT_CODES.ROOT_REQUIRED, detail: 'choose a restore point folder first' };
  }
  const source = path.resolve(input.file);
  const row = readRestorePoint(source);
  if (!row.ok) return row;
  const writable = ensureWritableRoot(root);
  if (writable !== null) return { ok: false, reason_code: RESTORE_POINT_CODES.ROOT_UNWRITABLE, detail: writable };
  const folder = categoryDir(root, 'imported');
  fs.mkdirSync(folder, { recursive: true });
  const base = path.basename(source).replace(/[^a-z0-9._-]/giu, '_');
  let target = path.join(folder, base.startsWith('restore-') ? base : `restore-imported-${base}`);
  for (let n = 2; fs.existsSync(target); n += 1) {
    target = path.join(folder, `${path.basename(target, RESTORE_POINT_EXT)}-${n}${RESTORE_POINT_EXT}`);
  }
  try {
    fs.copyFileSync(source, target, fs.constants.COPYFILE_EXCL);
    const sourceSidecar = readSidecar(source);
    if (sourceSidecar !== null) {
      writeSidecar(target, {
        point: sourceSidecar.point ?? row.point,
        counts: sourceSidecar.counts ?? row.counts,
        sha256: sourceSidecar.sha256 ?? row.sha256,
        bytes: sourceSidecar.bytes ?? row.bytes,
      });
    } else {
      writeSidecar(target, { point: row.point, counts: row.counts, sha256: row.sha256, bytes: row.bytes });
    }
  } catch (error) {
    return { ok: false, reason_code: RESTORE_POINT_CODES.IMPORT_FAILED, detail: error instanceof Error ? error.message : String(error) };
  }
  return { ok: true, file: target, source, point: row.point, bytes: row.bytes, sha256: row.sha256 };
}

/** A folder-picker result used by the server route. Electron's dialog is the only native option. */
export async function chooseRoot(defaultPath = '') {
  let electron;
  try {
    const { createRequire } = await import('node:module');
    const require = createRequire(import.meta.url);
    electron = require('electron');
  } catch {
    return { ok: false, reason_code: 'RESTORE_FOLDER_PICKER_UNAVAILABLE', detail: 'the DSH host did not expose Electron dialog' };
  }
  const dialog = electron?.dialog;
  if (dialog === undefined || typeof dialog.showOpenDialog !== 'function') {
    return { ok: false, reason_code: 'RESTORE_FOLDER_PICKER_UNAVAILABLE', detail: 'electron.dialog.showOpenDialog is not available' };
  }
  try {
    const result = await dialog.showOpenDialog({
      title: '选择 DSH 还原点保存文件夹',
      defaultPath: defaultPath !== '' ? defaultPath : os.homedir(),
      properties: ['openDirectory', 'createDirectory'],
    });
    if (result.canceled || !Array.isArray(result.filePaths) || result.filePaths.length === 0) {
      return { ok: false, reason_code: 'RESTORE_FOLDER_PICKER_CANCELLED' };
    }
    return { ok: true, root: path.resolve(result.filePaths[0]) };
  } catch (error) {
    return { ok: false, reason_code: 'RESTORE_FOLDER_PICKER_FAILED', detail: error instanceof Error ? error.message : String(error) };
  }
}

/** A restore-point file picker for manual import. */
export async function chooseRestorePointFile(defaultPath = '') {
  let electron;
  try {
    const { createRequire } = await import('node:module');
    const require = createRequire(import.meta.url);
    electron = require('electron');
  } catch {
    return { ok: false, reason_code: 'RESTORE_FILE_PICKER_UNAVAILABLE', detail: 'the DSH host did not expose Electron dialog' };
  }
  const dialog = electron?.dialog;
  if (dialog === undefined || typeof dialog.showOpenDialog !== 'function') {
    return { ok: false, reason_code: 'RESTORE_FILE_PICKER_UNAVAILABLE', detail: 'electron.dialog.showOpenDialog is not available' };
  }
  try {
    const result = await dialog.showOpenDialog({
      title: '选择要导入的 DSH 还原点',
      defaultPath: defaultPath !== '' ? defaultPath : os.homedir(),
      properties: ['openFile'],
      filters: [{ name: 'DSH restore point', extensions: ['zst'] }],
    });
    if (result.canceled || !Array.isArray(result.filePaths) || result.filePaths.length === 0) {
      return { ok: false, reason_code: 'RESTORE_FILE_PICKER_CANCELLED' };
    }
    return { ok: true, file: path.resolve(result.filePaths[0]) };
  } catch (error) {
    return { ok: false, reason_code: 'RESTORE_FILE_PICKER_FAILED', detail: error instanceof Error ? error.message : String(error) };
  }
}

/** A compact estimate before creating a point, so the UI can show what will be written. */
export function estimateRestorePoint(input) {
  const dshHome = path.resolve(input.dshHome);
  const scan = scanHome({ dshHome, hash: false });
  const all = scan.sessions;
  const sessions = selectSessions(all, input.sessionScope ?? 'active');
  const profile = typeof input.profile === 'string' && input.profile !== '' ? input.profile : 'desktop';
  const plugins = readProfilePlugins({ dshHome, profile });
  return {
    ok: true,
    sessions: sessions.length,
    session_bytes: sessions.reduce((sum, row) => sum + row.size, 0),
    archived: all.filter((row) => row.flags?.archived === true).length,
    attachments: scan.attachments.length,
    attachment_bytes: scan.attachments.reduce((sum, row) => sum + (row.size ?? 0), 0),
    plugins: plugins.ok ? plugins.plugins.length : 0,
    plugin_list: plugins.ok ? plugins.plugins : [],
    registry_workspaces: scan.registry?.workspaces?.length ?? 0,
  };
}
