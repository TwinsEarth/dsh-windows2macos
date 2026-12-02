/**
 * The `dsh-backup-plugin` archive engine: create, list, verify and restore self-contained ZIP backups.
 *
 * ## What an archive is
 *
 * One file a person can copy to another machine. It carries the project tree, the DSH sessions bound to a
 * workspace, and (opt-in) the profile's `package.json` / patch files, with a `manifest.json` that records
 * the size and SHA-256 of every payload entry. `backup_verify` recomputes those digests from the bytes in
 * the ZIP; nothing is trusted from the ZIP headers or from the manifest alone.
 *
 * ## Why this is not the scheduled engine
 *
 * `src/backup/engine.mjs` maintains a content-addressed, optionally sealed *repository* with rotation and
 * a nightly timer, mounted by the `dsh-backup` row. This module is the model-facing archive surface of the
 * `dsh-backup-plugin` row: stateless (every call resolves its configuration, reads or writes one archive
 * and returns a report), plaintext by contract, and bounded by `maxFileBytes` per entry. The two engines
 * share the lower layers instead of re-implementing them: the scan (`scan.mjs`), the durable writer
 * (`atomic.mjs`), the digest (`manifest.mjs`) and the session frames (`fix/zstd.mjs`).
 *
 * ## Failure semantics
 *
 * Every refusal is a named `{ok:false, reason_code, detail}` value, never a throw: a tool call that cannot
 * create a backup must say why (missing project, nothing selected, id conflict, unreadable archive) in
 * terms the model can report, and a restore is refused rather than performed when the archive does not
 * verify. `restore` in `plan` mode writes nothing at all.
 */

import fs from 'node:fs';
import path from 'node:path';

import { writeFileAtomic } from './atomic.mjs';
import { sha256Hex } from './manifest.mjs';
import { scanSessions } from './scan.mjs';
import { attachRootSessions, canonicalPath, decodeStoredSession, isSafeSessionId, rollbackSessionWrites, sessionWorkspaceSlug, storedSessionIds, writeSessionSet } from './session-zip.mjs';
import { readZip, writeZipFile, ZIP_CODES, ZipError } from './zip.mjs';

/** The archive's own manifest format, so a foreign ZIP is refused by name rather than misread. */
export const ZIP_ARCHIVE_FORMAT = 'w2m-dsh-backup/archive';

/** Archive manifest version. */
export const ZIP_ARCHIVE_VERSION = 1;

/** The tool that writes it (named in the manifest). */
export const ZIP_ARCHIVE_TOOL = 'w2m-dsh-backup-plugin';

/** Profile files a backup may carry (only with `includeProfile`). */
export const PROFILE_FILES = Object.freeze(['package.json', 'cordis.patch.yml', 'cordis.yml']);

/** Named refusals. */
export const ZIP_ARCHIVE_CODES = Object.freeze({
  CONFIG_INVALID: 'BACKUP_CONFIG_INVALID',
  PROJECT_MISSING: 'BACKUP_PROJECT_MISSING',
  NOTHING: 'BACKUP_NOTHING_TO_BACK_UP',
  WRITE_FAILED: 'BACKUP_WRITE_FAILED',
  ARCHIVE_MISSING: 'BACKUP_ARCHIVE_MISSING',
  ARCHIVE_UNREADABLE: 'BACKUP_ARCHIVE_UNREADABLE',
  ARCHIVE_VERIFY_FAILED: 'BACKUP_ARCHIVE_VERIFY_FAILED',
  ARCHIVE_TOO_LARGE: 'BACKUP_ARCHIVE_TOO_LARGE',
  SOURCE_CHANGED: 'BACKUP_SOURCE_CHANGED',
  SESSION_UNREADABLE: 'BACKUP_SESSION_UNREADABLE',
  SESSION_ID_CONFLICT: 'BACKUP_SESSION_ID_CONFLICT',
  SESSION_ID_INVALID: 'BACKUP_SESSION_ID_INVALID',
  CONFIRM_REQUIRED: 'BACKUP_RESTORE_CONFIRM_REQUIRED',
  RESTORE_PATH_UNSAFE: 'BACKUP_RESTORE_PATH_UNSAFE',
  RESTORE_ROLLBACK_FAILED: 'BACKUP_RESTORE_ROLLBACK_FAILED',
});

/**
 * Default ceiling for one archive's *uncompressed* payload.
 *
 * The container is not Zip64, so 4 GiB is a hard boundary; 2 GiB leaves room for the manifest, README and
 * ZIP headers while still allowing a project far larger than the per-file cap. A caller may raise it up to
 * just under 4 GiB, but never past what the non-Zip64 writer can represent.
 */
export const DEFAULT_MAX_TOTAL_BYTES = 2 * 1024 * 1024 * 1024;

/** The token `backup_restore` in apply mode must carry (the same spelling the host routes use). */
export const RESTORE_CONFIRM_TOKEN = 'restore';

/**
 * Pre-restore copies live under the home root, outside every scan root.
 *
 * Deliberately the same directory name as `src/backup/scopes.mjs#RESTORE_COPY_ROOT` (the repository restore's
 * root): one home, one recovery area, and the scanners already know to skip it. The value is repeated rather than
 * imported so this stateless archive engine does not load the repository module graph just to read a string.
 */
export const RESTORE_COPY_ROOT = '.w2m-restore-backups';

const PROJECT_PREFIX = 'project/';
const SESSION_PREFIX = 'sessions/';
const PROFILE_PREFIX = 'profile/';

/** `20261121-153000` in local time, the archive-name stamp. */
export function archiveStamp(date = new Date()) {
  const pad = (value) => String(value).padStart(2, '0');
  return (
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-` +
    `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
  );
}

/** The name pattern this engine writes. Retention only ever deletes a file that matches it. */
const ARCHIVE_FILE_RE = /^backup-\d{8}-\d{6}(?:-[A-Za-z0-9._-]{1,48})?(?:-\d+)?\.zip$/;

/** Whether a filename is one this engine produced (used by retention and by list). */
export function isArchiveFileName(name) {
  return ARCHIVE_FILE_RE.test(String(name));
}

/** The first archive path for this stamp/label that does not already exist. */
function nextArchivePath(root, now, label) {
  const suffix = sanitizeLabel(label);
  const stem = `backup-${archiveStamp(now)}${suffix === '' ? '' : `-${suffix}`}`;
  let candidate = path.join(root, `${stem}.zip`);
  for (let ordinal = 2; fs.existsSync(candidate); ordinal += 1) {
    candidate = path.join(root, `${stem}-${ordinal}.zip`);
  }
  return candidate;
}

/** A label reduced to a filename-safe suffix (empty when nothing survives). */
export function sanitizeLabel(label) {
  return String(label ?? '')
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
}

/** POSIX-separated path. */
function toPosix(value) {
  return String(value).split(path.sep).join('/');
}

/**
 * Join an archive-relative path under `root`, refusing traversal.
 *
 * @param {string} root
 * @param {string} rel
 * @returns {string|null} null when the joined path would leave `root`
 */
export function safeArchiveTarget(root, rel) {
  let base;
  let target;
  let relative;
  try {
    base = path.resolve(root);
    target = path.resolve(base, rel);
    relative = path.relative(base, target);
  } catch {
    // A NUL byte or a non-string relative path makes path.resolve throw. A caller gets the same
    // refusal as a lexical escape instead of an exception escaping the restore planner.
    return null;
  }
  if (relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))) return target;
  return null;
}

/**
 * Resolve a path through the filesystem, including the not-yet-created tail.
 *
 * `fs.realpathSync` needs every component to exist; a restore target often does not exist yet at plan time.
 * Walking up to the deepest existing prefix and re-attaching the remaining lexical segments gives the path
 * the write would actually have after the parent directories are created.
 */
function realPathDeepest(target) {
  let current;
  try {
    current = path.resolve(target);
  } catch {
    return null;
  }
  const tail = [];
  for (;;) {
    let info = null;
    try {
      info = fs.lstatSync(current);
    } catch (error) {
      // ENOENT is the not-yet-created tail this helper exists to handle. ENOTDIR means an earlier
      // component is a regular file: the child cannot exist, and the write below must fail as a write
      // error (BACKUP_WRITE_FAILED) rather than be misread as an unsafe path. Any other failure
      // (EACCES, ELOOP) is not proof that the path is absent, so the caller must refuse rather than guess.
      if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') return null;
    }
    if (info !== null) {
      try {
        return path.join(fs.realpathSync.native(current), ...tail);
      } catch {
        // lstat saw an entry but realpath cannot resolve it: a dangling symlink (or an unreadable
        // prefix). Returning null makes the containment check refuse the write.
        return null;
      }
    }
    const parent = path.dirname(current);
    if (parent === current) return null;
    tail.unshift(path.basename(current));
    current = parent;
  }
}

/**
 * Whether `target` is under `root` after resolving symlinks/junctions on both sides.
 *
 * `safeArchiveTarget` is a lexical check: it stops `../` but not a directory inside the target that is a
 * junction to somewhere else. A restore must not follow such a junction out of the tree it was told to write.
 */
export function realPathWithin(root, target) {
  const realRoot = realPathDeepest(root);
  const realTarget = realPathDeepest(target);
  if (realRoot === null || realTarget === null) return false;
  const relative = path.relative(realRoot, realTarget);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

/**
 * The directory one apply's pre-restore copies go into.
 *
 * Lives under `$DSH_HOME/.w2m-restore-backups/` -- the same root the repository restore uses, outside every scan
 * root, so a later backup can never pick a recovery copy up as a session. `plan` never creates it.
 *
 * @param {string} dshHome
 * @param {Date} [now]
 * @returns {string}
 */
export function restoreCopyDir(dshHome, now = new Date()) {
  return path.join(path.resolve(dshHome), RESTORE_COPY_ROOT, `archive-${now.toISOString().replace(/[-:.]/g, '')}`);
}

/**
 * Walk regular files under `root`, skipping excluded directory names and symlinks.
 *
 * Symlinks are reported in `skipped` rather than followed: a backup that silently materialises what a
 * link points at is a backup of something the project did not contain.
 *
 * @param {string} root
 * @param {{excludeDirs?: string[], maxFileBytes?: number}} [options]
 * @returns {{files: Array<{rel: string, abs: string, size: number, mtime_ms: number}>, skipped: Array<{path: string, source: string, reason: string}>}}
 */
export function walkProjectFiles(root, options = {}) {
  const excluded = new Set((options.excludeDirs ?? []).map((name) => String(name).toLowerCase()));
  const maxFileBytes = Number.isFinite(options.maxFileBytes) ? options.maxFileBytes : Number.POSITIVE_INFINITY;
  const files = [];
  const skipped = [];
  const visit = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      skipped.push({ path: toPosix(path.relative(root, dir)) || '.', source: 'project', reason: `unreadable directory (${error?.code ?? 'unknown'})` });
      return;
    }
    for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
      const absolute = path.join(dir, entry.name);
      let info;
      try {
        info = fs.lstatSync(absolute);
      } catch {
        continue;
      }
      if (info.isSymbolicLink()) {
        skipped.push({ path: toPosix(path.relative(root, absolute)), source: 'project', reason: 'symlink' });
        continue;
      }
      if (info.isDirectory()) {
        if (excluded.has(entry.name.toLowerCase())) continue;
        visit(absolute);
        continue;
      }
      if (!info.isFile()) continue;
      if (info.size > maxFileBytes) {
        skipped.push({ path: toPosix(path.relative(root, absolute)), source: 'project', reason: `larger than ${maxFileBytes} bytes` });
        continue;
      }
      files.push({ rel: toPosix(path.relative(root, absolute)), abs: absolute, size: info.size, mtime_ms: Math.round(info.mtimeMs) });
    }
  };
  visit(path.resolve(root));
  files.sort((left, right) => left.rel.localeCompare(right.rel));
  return { files, skipped };
}

/**
 * Whether `child` is inside `parent` (the backup root must not back itself up).
 *
 * @param {string} parent
 * @param {string} child
 * @returns {string|null} the first relative segment, or null when outside
 */
function insideSegments(parent, child) {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return toPosix(rel).split('/')[0];
}

/**
 * The README carried in every archive (a human opening the ZIP must not need this repository).
 *
 * @param {object} manifest
 * @returns {string}
 */
function archiveReadme(manifest) {
  return [
    'W2M backup archive (dsh-backup-plugin)',
    `created_at  : ${manifest.created_at}`,
    `label       : ${manifest.label || '(none)'}`,
    `project_root: ${manifest.project_root}`,
    `workspace   : ${manifest.workspace}`,
    `project     : ${manifest.counts.project} file(s)`,
    `sessions    : ${manifest.counts.sessions}`,
    `profile     : ${manifest.counts.profile} file(s)`,
    '',
    'manifest.json lists every payload entry with its size and sha256.',
    'The archive is NOT encrypted: anyone who can read it can read the sessions it carries.',
    'Verify it with backup_verify; restore it with backup_restore (plan first).',
    '',
  ].join('\n');
}

/**
 * Create one archive.
 *
 * @param {{config: object, label?: string, now?: Date, dryRun?: boolean}} input `config` is the resolved tool
 *   configuration (`backupRoot`, `projectRoot`, `workspace`, `profileDir`, `dshHome`, `includeProject`,
 *   `includeSessions`, `includeProfile`, `exclude`, `maxFileBytes`, `keepBackups`, `projectRootSource`).
 *   `dryRun: true` runs the whole planning pass and returns the summary with `dry_run: true` without writing.
 * @returns {object} a summary, or `{ok:false, reason_code, detail}`
 */
export function createZipBackup(input) {
  const config = input.config;
  const now = input.now ?? new Date();
  const includeProject = config.includeProject === true;
  const includeSessions = config.includeSessions === true;
  const includeProfile = config.includeProfile === true;
  if (!includeProject && !includeSessions && !includeProfile) {
    return { ok: false, reason_code: ZIP_ARCHIVE_CODES.NOTHING, detail: 'includeProject, includeSessions and includeProfile are all off' };
  }
  const projectRoot = path.resolve(config.projectRoot);
  if (includeProject && !fs.existsSync(projectRoot)) {
    return { ok: false, reason_code: ZIP_ARCHIVE_CODES.PROJECT_MISSING, detail: `project root does not exist: ${projectRoot}` };
  }
  const configuredTotal = Number(config.maxTotalBytes);
  const maxTotalBytes =
    Number.isFinite(configuredTotal) && configuredTotal > 0
      ? Math.min(Math.trunc(configuredTotal), 0xffffffff)
      : DEFAULT_MAX_TOTAL_BYTES;

  const manifest = {
    format: ZIP_ARCHIVE_FORMAT,
    version: ZIP_ARCHIVE_VERSION,
    tool: ZIP_ARCHIVE_TOOL,
    created_at: now.toISOString(),
    label: String(input.label ?? ''),
    dsh_home: path.resolve(config.dshHome),
    project_root: projectRoot,
    project_root_source: config.projectRootSource ?? 'config',
    workspace: path.resolve(config.workspace),
    profile_dir: path.resolve(config.profileDir),
    include: { project: includeProject, sessions: includeSessions, profile: includeProfile },
    limits: { max_file_bytes: config.maxFileBytes ?? null, max_total_bytes: maxTotalBytes },
    counts: { project: 0, sessions: 0, profile: 0, skipped: 0, bytes: 0 },
    files: [],
    skipped: [],
  };
  const payload = [];

  if (includeProject) {
    const exclude = [...(config.exclude ?? [])];
    const backupSegment = insideSegments(projectRoot, config.backupRoot);
    if (backupSegment !== null) exclude.push(backupSegment);
    const walk = walkProjectFiles(projectRoot, { excludeDirs: exclude, maxFileBytes: config.maxFileBytes });
    for (const file of walk.files) {
      if (manifest.counts.bytes + file.size > maxTotalBytes) {
        return {
          ok: false,
          reason_code: ZIP_ARCHIVE_CODES.ARCHIVE_TOO_LARGE,
          detail: `the selected project exceeds ${maxTotalBytes} uncompressed bytes at project/${file.rel}; raise maxTotalBytes (non-Zip64 ceiling) or narrow the project`,
          bytes: manifest.counts.bytes,
          limit: maxTotalBytes,
        };
      }
      let data;
      try {
        data = fs.readFileSync(file.abs);
      } catch (error) {
        manifest.skipped.push({ path: `${PROJECT_PREFIX}${file.rel}`, source: 'project', reason: `unreadable: ${error?.code ?? 'unknown'}` });
        continue;
      }
      const digest = sha256Hex(data);
      manifest.files.push({
        rel: `${PROJECT_PREFIX}${file.rel}`,
        kind: 'project',
        size: data.length,
        mtime_ms: file.mtime_ms,
        sha256: digest,
      });
      payload.push({ name: `${PROJECT_PREFIX}${file.rel}`, file: file.abs, sha256: digest });
      manifest.counts.project += 1;
      manifest.counts.bytes += data.length;
    }
    manifest.skipped.push(...walk.skipped);
  }

  if (includeSessions) {
    const workspace = canonicalPath(config.workspace);
    const scan = scanSessions({ dshHome: manifest.dsh_home });
    const wantedSlug = sessionWorkspaceSlug(workspace).toLowerCase();
    for (const row of scan.sessions) {
      const cwd = row.header?.cwd ?? null;
      const matches =
        cwd !== null
          ? canonicalPath(cwd) === workspace || sessionWorkspaceSlug(cwd).toLowerCase() === wantedSlug
          : row.workspace.toLowerCase() === wantedSlug;
      if (!matches) continue;
      if (row.ok !== true) {
        manifest.skipped.push({ path: row.rel, source: 'session', reason: row.detail ?? 'unreadable session header' });
        continue;
      }
      let data;
      try {
        const info = fs.lstatSync(row.file);
        if (info.isSymbolicLink()) {
          manifest.skipped.push({ path: row.rel, source: 'session', reason: 'symlink' });
          continue;
        }
        if (info.size > config.maxFileBytes) {
          manifest.skipped.push({ path: row.rel, source: 'session', reason: `larger than ${config.maxFileBytes} bytes` });
          continue;
        }
        if (manifest.counts.bytes + info.size > maxTotalBytes) {
          return {
            ok: false,
            reason_code: ZIP_ARCHIVE_CODES.ARCHIVE_TOO_LARGE,
            detail: `the selected sessions exceed ${maxTotalBytes} uncompressed bytes at ${row.rel}; raise maxTotalBytes (non-Zip64 ceiling) or select fewer sessions`,
            bytes: manifest.counts.bytes,
            limit: maxTotalBytes,
          };
        }
        data = fs.readFileSync(row.file);
      } catch (error) {
        manifest.skipped.push({ path: row.rel, source: 'session', reason: `unreadable: ${error?.code ?? 'unknown'}` });
        continue;
      }
      const rel = `${SESSION_PREFIX}${row.workspace}/${row.session_id}/${path.basename(row.file)}`;
      const digest = sha256Hex(data);
      manifest.files.push({
        rel,
        kind: 'session',
        size: data.length,
        mtime_ms: row.mtime_ms,
        sha256: digest,
        session_id: row.session_id,
        workspace: row.workspace,
        parent_session: null,
      });
      payload.push({ name: rel, file: row.file, sha256: digest });
      manifest.counts.sessions += 1;
      manifest.counts.bytes += data.length;
    }
  }

  if (includeProfile) {
    for (const name of PROFILE_FILES) {
      const file = path.join(manifest.profile_dir, name);
      if (!fs.existsSync(file)) continue;
      let info;
      try {
        // `statSync` would follow a symlink and silently archive a file outside the profile; lstat keeps the
        // backup to the bytes the profile actually contains.
        info = fs.lstatSync(file);
      } catch (error) {
        manifest.skipped.push({ path: `${PROFILE_PREFIX}${name}`, source: 'profile', reason: `unreadable: ${error?.code ?? 'unknown'}` });
        continue;
      }
      if (info.isSymbolicLink()) {
        manifest.skipped.push({ path: `${PROFILE_PREFIX}${name}`, source: 'profile', reason: 'symlink' });
        continue;
      }
      if (!info.isFile()) {
        manifest.skipped.push({ path: `${PROFILE_PREFIX}${name}`, source: 'profile', reason: 'not a regular file' });
        continue;
      }
      if (info.size > config.maxFileBytes) {
        manifest.skipped.push({ path: `${PROFILE_PREFIX}${name}`, source: 'profile', reason: `larger than ${config.maxFileBytes} bytes` });
        continue;
      }
      if (manifest.counts.bytes + info.size > maxTotalBytes) {
        return {
          ok: false,
          reason_code: ZIP_ARCHIVE_CODES.ARCHIVE_TOO_LARGE,
          detail: `the selected profile files exceed ${maxTotalBytes} uncompressed bytes at profile/${name}`,
          bytes: manifest.counts.bytes,
          limit: maxTotalBytes,
        };
      }
      let data;
      try {
        data = fs.readFileSync(file);
      } catch (error) {
        manifest.skipped.push({ path: `${PROFILE_PREFIX}${name}`, source: 'profile', reason: `unreadable: ${error?.code ?? 'unknown'}` });
        continue;
      }
      const digest = sha256Hex(data);
      manifest.files.push({ rel: `${PROFILE_PREFIX}${name}`, kind: 'profile', size: data.length, sha256: digest });
      payload.push({ name: `${PROFILE_PREFIX}${name}`, data, sha256: digest });
      manifest.counts.profile += 1;
      manifest.counts.bytes += data.length;
    }
  }

  manifest.counts.skipped = manifest.skipped.length;
  if (payload.length === 0) {
    return {
      ok: false,
      reason_code: ZIP_ARCHIVE_CODES.NOTHING,
      detail: `nothing to back up under ${projectRoot} with the selected sources`,
      skipped: manifest.skipped,
    };
  }

  const root = path.resolve(config.backupRoot);
  const archive = nextArchivePath(root, now, input.label);
  // `dryRun` is the same planning pass the panel's archive tab asks for: the scan, the manifest and the
  // planned path are all real, and the only thing skipped is the write (and the prune that follows it).
  // It is an option on this function rather than a second planner so the two cannot disagree about what
  // a create would do.
  if (input.dryRun === true) {
    return {
      ok: true,
      dry_run: true,
      archive,
      would_write: true,
      files: manifest.counts.project,
      sessions: manifest.counts.sessions,
      profile_files: manifest.counts.profile,
      skipped: manifest.counts.skipped,
      skipped_entries: manifest.skipped,
      bytes: manifest.counts.bytes,
      max_total_bytes: maxTotalBytes,
      workspace: manifest.workspace,
      project_root: manifest.project_root,
      project_root_source: manifest.project_root_source,
    };
  }
  let written;
  try {
    written = writeZipFile(
      archive,
      [
        { name: 'manifest.json', data: `${JSON.stringify(manifest, null, 2)}\n` },
        { name: 'README.txt', data: archiveReadme(manifest) },
        ...payload,
      ],
      { maxTotalBytes },
    );
  } catch (error) {
    const oversized = error instanceof ZipError && (error.code === ZIP_CODES.TOO_LARGE || error.code === ZIP_CODES.ZIP64);
    const changed = error instanceof ZipError && error.code === ZIP_CODES.CHANGED;
    return {
      ok: false,
      reason_code: oversized
        ? ZIP_ARCHIVE_CODES.ARCHIVE_TOO_LARGE
        : changed
          ? ZIP_ARCHIVE_CODES.SOURCE_CHANGED
          : ZIP_ARCHIVE_CODES.WRITE_FAILED,
      detail: error?.detail ?? String(error instanceof Error ? error.message : error),
      bytes: manifest.counts.bytes,
      limit: maxTotalBytes,
    };
  }

  const warnings = [];
  let pruned = [];
  try {
    pruned = pruneArchives(config.backupRoot, config.keepBackups, archive);
  } catch (error) {
    warnings.push(`retention skipped after the archive was written: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (manifest.project_root_source === 'cwd') {
    warnings.push('projectRoot came from the Host working directory; set projectRoot in the row config or pass projectRoot explicitly');
  }
  return {
    ok: true,
    archive,
    size: written.size,
    sha256: written.sha256,
    files: manifest.counts.project,
    sessions: manifest.counts.sessions,
    profile_files: manifest.counts.profile,
    skipped: manifest.counts.skipped,
    skipped_entries: manifest.skipped,
    workspace: manifest.workspace,
    project_root: manifest.project_root,
    project_root_source: manifest.project_root_source,
    pruned,
    warnings,
  };
}

/**
 * Keep only the newest `keep` archives; `0` (or anything non-positive) keeps everything.
 *
 * `protect` is the archive this create just wrote. File mtimes can tie at one-second resolution, so without
 * it a prune could sort the new archive behind an older one and delete the backup that just succeeded.
 *
 * @param {string} backupRoot
 * @param {number} keep
 * @param {string|null} [protect]
 * @returns {string[]} the archives removed
 */
export function pruneArchives(backupRoot, keep, protect = null) {
  if (!(Number.isSafeInteger(keep) && keep > 0)) return [];
  const root = path.resolve(backupRoot);
  if (!fs.existsSync(root)) return [];
  const archives = fs
    .readdirSync(root)
    .filter((name) => isArchiveFileName(name))
    .map((name) => {
      const file = path.join(root, name);
      try {
        const info = fs.lstatSync(file);
        return info.isFile() && !info.isSymbolicLink() ? { file, mtime_ms: info.mtimeMs } : null;
      } catch {
        return null;
      }
    })
    .filter((entry) => entry !== null)
    .sort((left, right) => right.mtime_ms - left.mtime_ms || left.file.localeCompare(right.file));
  const protectedPath = protect === null ? null : path.resolve(protect);
  const keepPaths = new Set(archives.slice(0, keep).map((entry) => path.resolve(entry.file)));
  if (protectedPath !== null) keepPaths.add(protectedPath);
  const removed = [];
  for (const entry of archives) {
    if (keepPaths.has(path.resolve(entry.file))) continue;
    try {
      fs.rmSync(entry.file, { force: true });
      removed.push(entry.file);
    } catch {
      /* best effort: one undeletable archive must not fail the backup that succeeded */
    }
  }
  return removed;
}

/**
 * List archives newest first, with their manifest summary.
 *
 * An archive that cannot be read is still listed, with an `error` field: hiding it would make the archive
 * count disagree with what is on disk.
 *
 * @param {{backupRoot: string, limit?: number, offset?: number}} input
 * @returns {{ok: true, backup_root: string, total: number, offset: number, limit: number, truncated: boolean,
 *   archives: Array<object>}}
 */
export function listZipBackups(input) {
  const root = path.resolve(input.backupRoot);
  const limit = Number.isFinite(input.limit) ? Math.max(1, Math.min(500, Math.trunc(input.limit))) : 50;
  const offset = Number.isFinite(input.offset) ? Math.max(0, Math.trunc(input.offset)) : 0;
  if (!fs.existsSync(root)) {
    return { ok: true, backup_root: root, total: 0, offset, limit, truncated: false, archives: [] };
  }
  const all = fs
    .readdirSync(root)
    .filter((name) => isArchiveFileName(name))
    .map((name) => {
      const file = path.join(root, name);
      try {
        const info = fs.lstatSync(file);
        return info.isFile() && !info.isSymbolicLink() ? { file, size: info.size, mtime_ms: info.mtimeMs } : null;
      } catch {
        return null;
      }
    })
    .filter((entry) => entry !== null)
    .sort((left, right) => right.mtime_ms - left.mtime_ms || left.file.localeCompare(right.file));
  const archives = all
    .slice(offset, offset + limit)
    .map((entry) => {
      let manifest = null;
      let error = null;
      try {
        const read = readZipArchive(entry.file);
        if (read.ok === true) manifest = read.manifest;
        else error = read.detail ?? read.reason_code ?? 'unreadable archive';
      } catch (problem) {
        error = problem instanceof Error ? problem.message : String(problem);
      }
      return {
        archive: entry.file,
        name: path.basename(entry.file),
        size: entry.size,
        mtime: new Date(entry.mtime_ms).toISOString(),
        created_at: manifest?.created_at ?? null,
        label: manifest?.label ?? null,
        project_root: manifest?.project_root ?? null,
        workspace: manifest?.workspace ?? null,
        files: manifest?.counts?.project ?? null,
        sessions: manifest?.counts?.sessions ?? null,
        profile_files: manifest?.counts?.profile ?? null,
        error,
      };
    });
  return {
    ok: true,
    backup_root: root,
    total: all.length,
    offset,
    limit,
    truncated: offset + archives.length < all.length,
    archives,
  };
}

/**
 * Validate the manifest's file table before any entry is treated as a destination.
 *
 * A manifest is archive-controlled input. The restore path already refuses traversal and symlink escapes,
 * but a `rel` that does not carry the prefix for its `kind` (for example `kind: "project"` with
 * `rel: "profile/package.json"`) would silently make the caller slice the wrong path. This check keeps the
 * two in lockstep and rejects duplicate destinations, missing digests and empty path segments up front.
 *
 * @param {object} manifest
 * @returns {string|null} a refusal detail, or null when the table is structurally valid
 */
function manifestFilesProblem(manifest) {
  const allowed = new Map([
    ['project', PROJECT_PREFIX],
    ['session', SESSION_PREFIX],
    ['profile', PROFILE_PREFIX],
  ]);
  if (!Array.isArray(manifest.files)) return 'manifest.files is not an array';
  const seen = new Set();
  for (const file of manifest.files) {
    if (file === null || typeof file !== 'object') return 'manifest.files contains a non-object entry';
    const prefix = allowed.get(file.kind);
    if (prefix === undefined) return `manifest entry has an unknown kind: ${JSON.stringify(file.kind)}`;
    if (typeof file.rel !== 'string' || !file.rel.startsWith(prefix) || file.rel.length <= prefix.length) {
      return `manifest entry ${JSON.stringify(file.rel)} does not start with ${prefix}`;
    }
    if (file.rel.includes('\0')) return `manifest entry ${JSON.stringify(file.rel)} contains a NUL byte`;
    const segments = file.rel.slice(prefix.length).split('/');
    if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
      return `manifest entry ${file.rel} contains an empty or traversal segment`;
    }
    if (seen.has(file.rel)) return `manifest lists the same entry twice: ${file.rel}`;
    seen.add(file.rel);
    if (!Number.isSafeInteger(file.size) || file.size < 0) return `manifest entry ${file.rel} has an invalid size`;
    if (typeof file.sha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(file.sha256)) {
      return `manifest entry ${file.rel} has an invalid sha256`;
    }
  }
  return null;
}

/**
 * Read one archive's bytes and manifest.
 *
 * @param {string} archive
 * @returns {{ok: true, archive: string, size: number, sha256: string, manifest: object, entries: Map<string, Buffer>}
 *   | {ok: false, reason_code: string, detail: string}}
 */
export function readZipArchive(archive) {
  const file = path.resolve(archive);
  if (!fs.existsSync(file)) return { ok: false, reason_code: ZIP_ARCHIVE_CODES.ARCHIVE_MISSING, detail: `archive not found: ${file}` };
  let buffer;
  try {
    buffer = fs.readFileSync(file);
  } catch (error) {
    return {
      ok: false,
      reason_code: ZIP_ARCHIVE_CODES.ARCHIVE_UNREADABLE,
      detail: `archive could not be read: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  let zip;
  try {
    zip = readZip(buffer);
  } catch (error) {
    return { ok: false, reason_code: ZIP_ARCHIVE_CODES.ARCHIVE_UNREADABLE, detail: error instanceof Error ? error.message : String(error) };
  }
  const manifestEntry = zip.entries.find((entry) => entry.name === 'manifest.json');
  if (manifestEntry === undefined) {
    return { ok: false, reason_code: ZIP_ARCHIVE_CODES.ARCHIVE_UNREADABLE, detail: 'the archive has no manifest.json' };
  }
  const names = zip.entries.map((entry) => entry.name);
  if (new Set(names).size !== names.length) {
    return { ok: false, reason_code: ZIP_ARCHIVE_CODES.ARCHIVE_UNREADABLE, detail: 'the archive contains duplicate entry names' };
  }
  let manifest;
  try {
    manifest = JSON.parse(manifestEntry.data.toString('utf8'));
  } catch (error) {
    return { ok: false, reason_code: ZIP_ARCHIVE_CODES.ARCHIVE_UNREADABLE, detail: `manifest.json is not JSON: ${error instanceof Error ? error.message : String(error)}` };
  }
  if (manifest?.format !== ZIP_ARCHIVE_FORMAT || manifest?.tool !== ZIP_ARCHIVE_TOOL) {
    return {
      ok: false,
      reason_code: ZIP_ARCHIVE_CODES.ARCHIVE_UNREADABLE,
      detail: `unsupported archive: format=${JSON.stringify(manifest?.format)} tool=${JSON.stringify(manifest?.tool)}`,
    };
  }
  if (manifest.version !== ZIP_ARCHIVE_VERSION) {
    return {
      ok: false,
      reason_code: ZIP_ARCHIVE_CODES.ARCHIVE_UNREADABLE,
      detail: `unsupported archive version ${JSON.stringify(manifest.version)}; this reader supports ${ZIP_ARCHIVE_VERSION}`,
    };
  }
  const filesProblem = manifestFilesProblem(manifest);
  if (filesProblem !== null) {
    return { ok: false, reason_code: ZIP_ARCHIVE_CODES.ARCHIVE_UNREADABLE, detail: filesProblem };
  }
  for (const key of ['project_root', 'workspace', 'profile_dir']) {
    const value = manifest[key];
    if (value !== undefined && value !== null && (typeof value !== 'string' || value.includes('\0'))) {
      return {
        ok: false,
        reason_code: ZIP_ARCHIVE_CODES.ARCHIVE_UNREADABLE,
        detail: `manifest.${key} is not a valid path`,
      };
    }
  }
  return {
    ok: true,
    archive: file,
    size: buffer.length,
    sha256: sha256Hex(buffer),
    manifest,
    entries: new Map(zip.entries.map((entry) => [entry.name, entry.data])),
    skipped: zip.skipped,
  };
}

/**
 * Recompute every recorded digest from an archive already read into memory.
 *
 * `restore` needs the entries anyway; verifying them through a second `readZipArchive` doubled both the read
 * and the inflation of a large archive. One read, one verification.
 *
 * @param {object} read a successful `readZipArchive` value
 * @returns {object}
 */
function verifyLoadedArchive(read) {
  const { manifest, entries } = read;
  const missing = [];
  const mismatched = [];
  const checked = [];
  for (const file of manifest.files ?? []) {
    const data = entries.get(file.rel);
    if (data === undefined) {
      missing.push(file.rel);
      continue;
    }
    const actual = sha256Hex(data);
    if (data.length !== file.size || actual !== file.sha256) {
      mismatched.push({ rel: file.rel, expected_sha256: file.sha256, actual_sha256: actual, expected_size: file.size, actual_size: data.length });
      continue;
    }
    checked.push(file.rel);
  }
  const referenced = new Set(['manifest.json', 'README.txt', ...(manifest.files ?? []).map((file) => file.rel)]);
  const extras = [...entries.keys()].filter((name) => !referenced.has(name)).sort();
  return {
    ok: missing.length === 0 && mismatched.length === 0,
    archive: read.archive,
    size: read.size,
    sha256: read.sha256,
    created_at: manifest.created_at ?? null,
    checked: checked.length,
    missing,
    mismatched,
    extras,
    totals: {
      files: manifest.counts?.project ?? 0,
      sessions: manifest.counts?.sessions ?? 0,
      profile_files: manifest.counts?.profile ?? 0,
      skipped: manifest.counts?.skipped ?? 0,
    },
  };
}

/**
 * Recompute every recorded digest from the archive's own bytes.
 *
 * @param {{archive: string}} input
 * @returns {object} `{ok, archive, sha256, created_at, checked, missing, mismatched, extras, totals}`
 */
export function verifyZipBackup(input) {
  const read = readZipArchive(input.archive);
  if (read.ok !== true) return { ok: false, ...read };
  return verifyLoadedArchive(read);
}

/**
 * Undo the project/profile files an apply wrote before a later step failed.
 *
 * Created files are removed; overwritten files are copied back from the pre-restore directory made before
 * the first write. Best effort by design: every failure is listed, and the caller reports `rollback.ok:false`
 * rather than claiming the tree is clean.
 *
 * @param {{created: string[], overwritten: Array<{target: string, scope: string, rel: string}>, preRestoreDir: string|null}} input
 * @returns {{ok: boolean, removed: number, restored: number, failures: Array<{path: string, reason: string}>}}
 */
function rollbackFileWrites(input) {
  const failures = [];
  let removed = 0;
  let restored = 0;
  for (const target of [...(input.created ?? [])].reverse()) {
    try {
      fs.rmSync(target, { force: true });
      removed += 1;
    } catch (error) {
      failures.push({ path: target, reason: error instanceof Error ? error.message : String(error) });
    }
  }
  for (const entry of input.overwritten ?? []) {
    if (input.preRestoreDir === null) {
      failures.push({ path: entry.target, reason: 'no pre-restore directory' });
      continue;
    }
    const backup = path.join(input.preRestoreDir, entry.scope, entry.rel);
    try {
      if (!fs.existsSync(backup)) throw new Error(`missing pre-restore copy: ${backup}`);
      writeFileAtomic(entry.target, fs.readFileSync(backup));
      restored += 1;
    } catch (error) {
      failures.push({ path: entry.target, reason: error instanceof Error ? error.message : String(error) });
    }
  }
  return { ok: failures.length === 0, removed, restored, failures };
}

/**
 * Plan or apply a restore from one archive.
 *
 * `plan` writes nothing. `apply` must carry `confirm: "restore"` and makes a **pre-restore copy** of every file it
 * would overwrite before writing anything; a failed copy refuses the restore with nothing touched. A restore that
 * does not verify is refused before a single file is planned, and an archive whose stored sessions cannot be decoded
 * is refused by name rather than restored without them.
 *
 * `keepSessionIds` collides by refusal (`BACKUP_SESSION_ID_CONFLICT`); `forceRunning` is the explicit way past that
 * collision: the existing session directory is copied to
 * `<DSH_HOME>/.w2m-restore-backups/sessions-<UTC>/<projectKey>/<id>/` and replaced, and every replacement is
 * reported in `replaced` (`{session_id, backup, file}`). Without `keepSessionIds` new ids are allocated, so
 * `forceRunning` changes nothing there.
 *
 * @param {{archive: string, config: object, mode?: 'plan'|'apply', confirm?: string, targetProject?: string,
 *   overwrite?: boolean, includeSessions?: boolean, includeProfile?: boolean, keepSessionIds?: boolean,
 *   forceRunning?: boolean, skipVerify?: boolean, now?: Date}} input
 * @returns {object} a plan (mode=plan) or a plan plus what was written (mode=apply)
 */
export function restoreZipBackup(input) {
  const mode = input.mode === 'apply' ? 'apply' : 'plan';
  const config = input.config;
  const read = readZipArchive(input.archive);
  if (read.ok !== true) return { ok: false, mode, ...read };
  const verification = input.skipVerify === true ? null : verifyLoadedArchive(read);
  if (verification !== null && verification.ok !== true) {
    return { ok: false, mode, reason_code: ZIP_ARCHIVE_CODES.ARCHIVE_VERIFY_FAILED, detail: 'the archive does not verify; refusing to restore it', verification };
  }
  if (mode === 'apply' && input.confirm !== RESTORE_CONFIRM_TOKEN) {
    return {
      ok: false,
      mode,
      reason_code: ZIP_ARCHIVE_CODES.CONFIRM_REQUIRED,
      detail:
        `mode="apply" requires confirm: "${RESTORE_CONFIRM_TOKEN}" -- a restore writes over files in ` +
        `${path.resolve(input.targetProject ?? read.manifest.project_root ?? config.projectRoot)}; run mode="plan" first`,
      verification,
    };
  }
  const { manifest, entries } = read;
  const projectTarget = path.resolve(input.targetProject ?? manifest.project_root ?? config.projectRoot);
  if (fs.existsSync(projectTarget)) {
    let targetInfo;
    try {
      targetInfo = fs.statSync(projectTarget);
    } catch (error) {
      return {
        ok: false,
        mode,
        reason_code: ZIP_ARCHIVE_CODES.WRITE_FAILED,
        detail: `cannot inspect the project target: ${error instanceof Error ? error.message : String(error)}`,
        verification,
      };
    }
    if (!targetInfo.isDirectory()) {
      return { ok: false, mode, reason_code: ZIP_ARCHIVE_CODES.WRITE_FAILED, detail: `the project target is not a directory: ${projectTarget}`, verification };
    }
  }
  const includeSessions = input.includeSessions !== false;
  const includeProfile = input.includeProfile === true;
  const overwrite = input.overwrite === true;
  const keepSessionIds = input.keepSessionIds === true;
  const forceRunning = input.forceRunning === true;

  const plan = {
    archive: read.archive,
    mode,
    created_at: manifest.created_at ?? null,
    project_target: projectTarget,
    project: { create: 0, same: 0, conflicts: [], unreadable: [], blocked: 0 },
    sessions: { included: includeSessions, planned: 0, roots: 0, existing_ids: [], replace_existing: false },
    profile: { files: 0, conflicts: [] },
    // Filled below: what `apply` would copy to `<DSH_HOME>/.w2m-restore-backups/` before touching the target.
    pre_restore: { dir: null, files: [] },
  };

  const projectFiles = [];
  for (const file of manifest.files ?? []) {
    if (file.kind !== 'project') continue;
    const rel = file.rel.slice(PROJECT_PREFIX.length);
    const target = safeArchiveTarget(projectTarget, rel);
    if (target === null) {
      return { ok: false, mode, reason_code: ZIP_ARCHIVE_CODES.ARCHIVE_UNREADABLE, detail: `refusing to write outside the target: ${file.rel}` };
    }
    if (!realPathWithin(projectTarget, target)) {
      return {
        ok: false,
        mode,
        reason_code: ZIP_ARCHIVE_CODES.RESTORE_PATH_UNSAFE,
        detail: `refusing to follow a symlink/junction out of the target: ${rel}`,
      };
    }
    const entry = { file, rel, target, exists: false, same: false, blocked: false, reason: null };
    let targetInfo = null;
    try {
      targetInfo = fs.lstatSync(target);
    } catch (error) {
      // ENOTDIR means a parent component is a regular file. The target cannot exist, so plan it as a
      // create and let apply report BACKUP_WRITE_FAILED with rollback, rather than skipping it as
      // "blocked" and returning a successful restore that silently omitted the file.
      if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') {
        entry.blocked = true;
        entry.reason = `unreadable target (${error?.code ?? 'unknown'})`;
      }
    }
    if (targetInfo === null) {
      if (entry.blocked) {
        plan.project.blocked += 1;
        plan.project.conflicts.push(rel);
        plan.project.unreadable.push({ rel, reason: entry.reason });
      } else {
        plan.project.create += 1;
      }
    } else {
      entry.exists = true;
      if (targetInfo.isSymbolicLink() || !targetInfo.isFile()) {
        // lstat, not stat: a symlink to a file (including a dangling one) is not a regular target.
        // Restoring through it would either replace the link or follow it outside the tree.
        entry.blocked = true;
        entry.reason = targetInfo.isSymbolicLink() ? 'target is a symlink' : 'target is not a regular file';
      }
      if (!entry.blocked) {
        try {
          entry.same = sha256Hex(fs.readFileSync(target)) === file.sha256;
        } catch (error) {
          entry.blocked = true;
          entry.reason = `unreadable target (${error?.code ?? 'unknown'})`;
        }
      }
      if (entry.blocked) {
        plan.project.blocked += 1;
        plan.project.conflicts.push(rel);
        plan.project.unreadable.push({ rel, reason: entry.reason });
      } else if (entry.same) plan.project.same += 1;
      else if (overwrite) plan.project.create += 1;
      else plan.project.conflicts.push(rel);
    }
    projectFiles.push(entry);
  }

  const profileTargets = [];
  if (includeProfile) {
    for (const file of manifest.files ?? []) {
      if (file.kind !== 'profile') continue;
      const data = entries.get(file.rel);
      if (data === undefined) {
        return { ok: false, mode, reason_code: ZIP_ARCHIVE_CODES.ARCHIVE_UNREADABLE, detail: `${file.rel} is missing from the archive` };
      }
      const rel = file.rel.slice(PROFILE_PREFIX.length);
      const target = safeArchiveTarget(config.profileDir, rel);
      if (target === null) {
        return { ok: false, mode, reason_code: ZIP_ARCHIVE_CODES.RESTORE_PATH_UNSAFE, detail: `refusing to write outside the profile: ${file.rel}` };
      }
      if (!realPathWithin(config.profileDir, target)) {
        return {
          ok: false,
          mode,
          reason_code: ZIP_ARCHIVE_CODES.RESTORE_PATH_UNSAFE,
          detail: `refusing to follow a symlink/junction out of the profile: ${rel}`,
        };
      }
      let exists = false;
      let targetInfo = null;
      try {
        targetInfo = fs.lstatSync(target);
      } catch (error) {
        if (error?.code !== 'ENOENT') {
          return {
            ok: false,
            mode,
            reason_code: ZIP_ARCHIVE_CODES.WRITE_FAILED,
            detail: `cannot inspect the profile target ${target}: ${error instanceof Error ? error.message : String(error)}`,
          };
        }
      }
      if (targetInfo !== null) {
        // lstat sees a dangling symlink as an entry, unlike existsSync. Refuse it instead of letting
        // writeFileAtomic follow the link to a target outside the profile.
        if (targetInfo.isSymbolicLink() || !targetInfo.isFile()) {
          return {
            ok: false,
            mode,
            reason_code: ZIP_ARCHIVE_CODES.WRITE_FAILED,
            detail: `refusing to replace a non-file profile target: ${target}`,
          };
        }
        exists = true;
      }
      profileTargets.push({ file, target, data, exists, rel });
      plan.profile.files += 1;
    }
  }

  // Everything apply would overwrite gets a copy first. A conflicting file that `overwrite:false` leaves alone is
  // not going to be touched, so it is not in the list.
  const preRestoreCandidates = [];
  for (const entry of projectFiles) {
    if (entry.exists && !entry.blocked && !entry.same && overwrite) {
      preRestoreCandidates.push({ scope: 'project', rel: entry.rel, source: entry.target });
    }
  }
  for (const entry of profileTargets) {
    if (entry.exists) preRestoreCandidates.push({ scope: 'profile', rel: entry.rel, source: entry.target });
  }
  plan.pre_restore.files = preRestoreCandidates.map((entry) => `${entry.scope}/${entry.rel}`);

  const sessionRecords = [];
  if (includeSessions) {
    const existing = storedSessionIds(config.dshHome);
    for (const file of manifest.files ?? []) {
      if (file.kind !== 'session') continue;
      const data = entries.get(file.rel);
      if (data === undefined) {
        return { ok: false, mode, reason_code: ZIP_ARCHIVE_CODES.ARCHIVE_UNREADABLE, detail: `${file.rel} is missing from the archive` };
      }
      const decoded = decodeStoredSession(data);
      if (decoded.ok !== true) {
        return { ok: false, mode, reason_code: ZIP_ARCHIVE_CODES.SESSION_UNREADABLE, detail: `${file.rel}: ${decoded.detail}` };
      }
      const headerId = typeof decoded.header.id === 'string' ? decoded.header.id : file.session_id;
      if (keepSessionIds && !isSafeSessionId(headerId)) {
        return {
          ok: false,
          mode,
          reason_code: ZIP_ARCHIVE_CODES.SESSION_ID_INVALID,
          detail: `keepSessionIds cannot use ${JSON.stringify(headerId)} as a directory name`,
        };
      }
      sessionRecords.push({ header: decoded.header, events: decoded.events, rel: file.rel, headerId });
      plan.sessions.planned += 1;
      if (decoded.header.parentSession === undefined || decoded.header.parentSession === null) plan.sessions.roots += 1;
      if (keepSessionIds && existing.has(headerId)) plan.sessions.existing_ids.push(headerId);
    }
  } else {
    // A project-only restore must not fail because an unrelated archived session is corrupt, and it must not
    // scan the home for id collisions it will never use.
    plan.sessions.planned = (manifest.files ?? []).filter((file) => file.kind === 'session').length;
    plan.sessions.decode_skipped = true;
  }
  if (keepSessionIds && plan.sessions.existing_ids.length > 0) {
    if (!forceRunning) {
      return {
        ok: false,
        mode,
        reason_code: ZIP_ARCHIVE_CODES.SESSION_ID_CONFLICT,
        detail: `keepSessionIds was requested but these ids already exist: ${plan.sessions.existing_ids.join(', ')}; pass forceRunning=true to back each one up and replace it`,
        plan,
        verification,
      };
    }
    plan.sessions.replace_existing = true;
  }
  if (mode === 'plan') return { ok: true, mode: 'plan', plan, verification, force_running: forceRunning };

  // The way back exists BEFORE the first write. A copy that cannot be made refuses the restore rather than leaving a
  // half-restored tree with no recovery material.
  const preRestoreDir = preRestoreCandidates.length === 0 ? null : restoreCopyDir(config.dshHome, input.now ?? new Date());
  const preRestoreFiles = [];
  if (preRestoreDir !== null) {
    try {
      for (const entry of preRestoreCandidates) {
        const dest = path.join(preRestoreDir, entry.scope, entry.rel);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.copyFileSync(entry.source, dest);
        preRestoreFiles.push(`${entry.scope}/${entry.rel}`);
      }
    } catch (error) {
      return {
        ok: false,
        mode,
        reason_code: ZIP_ARCHIVE_CODES.WRITE_FAILED,
        detail: `could not make the pre-restore copy: ${error instanceof Error ? error.message : String(error)}`,
        plan,
        verification,
      };
    }
  }
  plan.pre_restore.dir = preRestoreDir;

  let restoredFiles = 0;
  let skippedConflicts = 0;
  const createdTargets = [];
  const overwrittenTargets = [];
  const rollbackFiles = () =>
    rollbackFileWrites({ created: createdTargets, overwritten: overwrittenTargets, preRestoreDir });
  const failFiles = (reason_code, detail) => {
    const rollback = rollbackFiles();
    return {
      ok: false,
      mode,
      reason_code: rollback.ok ? reason_code : ZIP_ARCHIVE_CODES.RESTORE_ROLLBACK_FAILED,
      cause_reason_code: rollback.ok ? undefined : reason_code,
      detail: rollback.ok ? detail : `${detail}; rollback incomplete (${rollback.failures.length} path(s))`,
      plan,
      verification,
      rolled_back: rollback.ok,
      rollback,
    };
  };

  // Profile first: it is the smallest set, so a failure there happens before any project file is touched.
  let profileFiles = 0;
  for (const entry of profileTargets) {
    try {
      writeFileAtomic(entry.target, entry.data);
      profileFiles += 1;
      if (entry.exists) overwrittenTargets.push({ target: entry.target, scope: 'profile', rel: entry.rel });
      else createdTargets.push(entry.target);
    } catch (error) {
      return failFiles(ZIP_ARCHIVE_CODES.WRITE_FAILED, error?.detail ?? String(error instanceof Error ? error.message : error));
    }
  }

  for (const entry of projectFiles) {
    if (entry.blocked) continue;
    if (entry.exists && entry.same) continue;
    if (entry.exists && !overwrite) {
      skippedConflicts += 1;
      continue;
    }
    // A file created between plan and apply was not in the pre-restore list; refusing is safer than
    // overwriting bytes this apply never saw.
    if (!entry.exists && fs.existsSync(entry.target)) {
      skippedConflicts += 1;
      continue;
    }
    const data = entries.get(entry.file.rel);
    if (data === undefined) return failFiles(ZIP_ARCHIVE_CODES.ARCHIVE_UNREADABLE, `${entry.file.rel} is missing from the archive`);
    try {
      writeFileAtomic(entry.target, data);
      restoredFiles += 1;
      if (entry.exists) overwrittenTargets.push({ target: entry.target, scope: 'project', rel: entry.rel });
      else createdTargets.push(entry.target);
    } catch (error) {
      return failFiles(ZIP_ARCHIVE_CODES.WRITE_FAILED, error?.detail ?? String(error instanceof Error ? error.message : error));
    }
  }

  let sessionRestore = null;
  if (includeSessions && sessionRecords.length > 0) {
    const written = writeSessionSet(sessionRecords, {
      dshHome: config.dshHome,
      workspace: projectTarget,
      keepIds: keepSessionIds,
      replaceExisting: forceRunning,
      now: input.now,
    });
    if (written.ok !== true) {
      const sessionRollback = rollbackSessionWrites({
        dshHome: config.dshHome,
        written: written.written,
        replaced: written.replaced,
      });
      const fileRollback = rollbackFiles();
      const rollback = { sessions: sessionRollback, files: fileRollback, ok: sessionRollback.ok && fileRollback.ok };
      return {
        ok: false,
        mode,
        reason_code: rollback.ok ? written.reason_code : ZIP_ARCHIVE_CODES.RESTORE_ROLLBACK_FAILED,
        cause_reason_code: rollback.ok ? undefined : written.reason_code,
        detail: rollback.ok ? written.detail : `${written.detail}; rollback incomplete`,
        plan,
        verification,
        rolled_back: rollback.ok,
        rollback,
      };
    }
    let attach;
    try {
      attach = attachRootSessions({ dshHome: config.dshHome, workspacePath: projectTarget, written: written.written });
    } catch (error) {
      attach = {
        ok: false,
        reason_code: ZIP_ARCHIVE_CODES.WRITE_FAILED,
        detail: `the workspace registry threw while attaching the restored sessions: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    if (attach.ok !== true) {
      const sessionRollback = rollbackSessionWrites({
        dshHome: config.dshHome,
        written: written.written,
        replaced: written.replaced,
      });
      const fileRollback = rollbackFiles();
      const rollback = { sessions: sessionRollback, files: fileRollback, ok: sessionRollback.ok && fileRollback.ok };
      return {
        ok: false,
        mode,
        reason_code: rollback.ok ? (attach.reason_code ?? ZIP_ARCHIVE_CODES.WRITE_FAILED) : ZIP_ARCHIVE_CODES.RESTORE_ROLLBACK_FAILED,
        cause_reason_code: rollback.ok ? undefined : (attach.reason_code ?? ZIP_ARCHIVE_CODES.WRITE_FAILED),
        detail: `the sessions were written but could not be attached to the workspace registry: ${attach.detail ?? attach.reason ?? 'unknown reason'}${rollback.ok ? '' : '; rollback incomplete'}`,
        plan,
        verification,
        attach,
        rolled_back: rollback.ok,
        rollback,
      };
    }
    sessionRestore = { written: written.written, replaced: written.replaced, attach };
  }

  return {
    ok: true,
    mode: 'apply',
    plan,
    verification,
    restored: {
      files: restoredFiles,
      skipped_conflicts: skippedConflicts,
      sessions: sessionRestore?.written?.length ?? 0,
      profile_files: profileFiles,
      pre_restore_files: preRestoreFiles.length,
      replaced: sessionRestore?.replaced?.length ?? 0,
    },
    pre_restore: { dir: preRestoreDir, files: preRestoreFiles },
    force_running: forceRunning,
    replaced: sessionRestore?.replaced ?? [],
    sessions: sessionRestore,
  };
}

/** A one-line digest of an archive, for `backup_status`. */
export function summarizeZipArchive(archive) {
  const read = readZipArchive(archive);
  if (read.ok !== true) return read;
  return {
    ok: true,
    archive: read.archive,
    size: read.size,
    sha256: read.sha256,
    created_at: read.manifest.created_at ?? null,
    label: read.manifest.label ?? null,
    project_root: read.manifest.project_root ?? null,
    workspace: read.manifest.workspace ?? null,
    counts: read.manifest.counts ?? null,
  };
}
