/**
 * End-to-end for the `dsh-backup-plugin` row: mount the real package entry, then drive the six `backup_*` tools
 * against a throwaway `$DSH_HOME`, a throwaway project and a throwaway archive root.
 *
 * ## What is measured, and why through the tools
 *
 * `test/backup-subplugin.test.mjs` measures shape and wiring. This file measures **behaviour**: that the definitions
 * the row registers actually create, verify, restore and import. Calling `src/backup/zip-archive.mjs` directly would
 * leave the tool layer -- argument coercion, confirmation, result text -- untested, which is where the six-tool
 * contract lives.
 *
 * ## The fixtures are deliberately small and deterministic
 *
 * A few project files, stored sessions and one official-export ZIP per suite. No network, no timers, no real
 * profile: `DSH_HOME` is a `mkdtempSync` home shaped by `test/helpers/backup-fixture.mjs` (its `profiles/desktop`
 * directory is used only as an ordinary temp directory), the archive root is a temp directory that **does not exist
 * until the first `backup_create`**, and the official ZIP is written by the independent stored-ZIP helper
 * (`test/helpers/official-session-zip.mjs`), not by the production writer.
 *
 * ## The two suites and their ordering dependencies
 *
 * The first suite is the six-tool flow: create -> verify -> plan -> confirm -> apply -> overwrite-copy -> import, and
 * each step's output is the next step's input. A case that needs isolation should build its own fixture instead of
 * reordering these.
 *
 * The second suite covers the two branches the first one did not: the profile pre-restore copy (plan -> apply ->
 * overwrite-copy) and `forceRunning`'s replacement of a colliding session id for both `backup_restore` and
 * `backup_import_session_zip`. It owns a separate home/project/archive so those destructive replacements cannot
 * hide behind the first suite's state; it still runs its own cases in declaration order for the same reason.
 */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { apply, TOOL_NAMES } from '../src/plugin/backup-plugin.mjs';
import { encodeStoredSession, isSafeSessionId, projectKey, rollbackSessionWrites, STORED_SESSION_FILE, writeSessionSet } from '../src/backup/session-zip.mjs';
import {
  createZipBackup,
  listZipBackups,
  pruneArchives,
  readZipArchive,
  restoreZipBackup,
  ZIP_ARCHIVE_FORMAT,
  ZIP_ARCHIVE_TOOL,
  ZIP_ARCHIVE_VERSION,
} from '../src/backup/zip-archive.mjs';
import { writeZip, writeZipFile, ZIP_CODES } from '../src/backup/zip.mjs';
import { attachmentId, event, header, makeHome, put, registryDocument, sessionLog, tempDir } from './helpers/backup-fixture.mjs';
import { plaintextSession, writeStoredZip } from './helpers/official-session-zip.mjs';

const SESSION_ID = 'session-e2e-0001';

/** Mount the row against a fake Cordis context that records the registered definitions. */
async function mountPlugin(config) {
  const definitions = [];
  const ctx = {
    logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    tools: { register: (definition) => definitions.push(definition) },
    inject: (_names, callback) => callback(ctx),
  };
  const mounted = await apply(ctx, config);
  return { mounted, tools: new Map(definitions.map((definition) => [definition.name, definition])) };
}

/** Execute one tool and parse its JSON text result (the shape every tool in this row returns). */
async function call(tools, name, args = {}) {
  const tool = tools.get(name);
  assert.ok(tool, `${name} was not mounted`);
  const text = await tool.execute(args);
  assert.equal(typeof text, 'string', `${name} returned no text`);
  return JSON.parse(text);
}

/** A registry document as the client writes it, for one workspace path. */
function registryFor(workspacePath, sessionIds) {
  return registryDocument({ workspace: workspacePath, workspaceId: 'w1', sessionIds });
}

/** The workspace record the client would have for `workspacePath` (or null). */
function workspaceRecord(home, workspacePath) {
  const file = join(home, 'storages', 'workspace.json');
  if (!existsSync(file)) return null;
  const document = JSON.parse(readFileSync(file, 'utf8'));
  return Object.values(document.tables?.workspaces ?? {}).find((record) => record?.path === workspacePath) ?? null;
}

describe('dsh-backup-plugin end to end: six tools against a temp home', () => {
  /** @type {object} */
  let fx;

  before(async () => {
    const project = tempDir('w2m-e2e-project-');
    const restoreTarget = tempDir('w2m-e2e-restore-');
    const archiveParent = tempDir('w2m-e2e-archives-');
    const home = makeHome({
      sessions: [{ workspace: '--w2m-e2e--', id: SESSION_ID }],
      registry: registryFor(project.dir, [SESSION_ID]),
    });
    // The fixture's default header cwd is `E:\GPT`; this session is bound to the temp project instead.
    put(home.files[SESSION_ID], sessionLog(SESSION_ID, [event(0), event(1)], { cwd: project.dir }));
    put(join(project.dir, 'README.md'), '# e2e fixture\n');
    put(join(project.dir, 'src', 'app.txt'), 'console.log("one")\n');
    put(join(project.dir, 'node_modules', 'junk.txt'), 'must not be archived\n');

    const backupRoot = join(archiveParent.dir, 'archives');
    const { mounted, tools } = await mountPlugin({
      dshHome: home.home,
      backupRoot,
      projectRoot: project.dir,
      workspace: project.dir,
      includeProject: true,
      includeSessions: true,
      includeProfile: false,
      keepBackups: 0,
      maxFileBytes: 1024 * 1024,
    });
    fx = {
      home: home.home,
      homeCleanup: home.cleanup,
      project: project.dir,
      projectCleanup: project.cleanup,
      restoreTarget: restoreTarget.dir,
      restoreTargetCleanup: restoreTarget.cleanup,
      archiveParent: archiveParent.dir,
      archiveParentCleanup: archiveParent.cleanup,
      backupRoot,
      mounted,
      tools,
      archive: null,
      restoredSessionId: null,
    };
  });

  after(() => {
    for (const cleanup of [
      fx?.homeCleanup,
      fx?.projectCleanup,
      fx?.restoreTargetCleanup,
      fx?.archiveParentCleanup,
    ]) {
      if (typeof cleanup === 'function') cleanup();
    }
  });

  it('mounts exactly the six contract tools', () => {
    assert.equal(fx.mounted.ok, true);
    assert.equal(fx.mounted.mounted, true);
    assert.deepEqual([...fx.tools.keys()].sort(), [...TOOL_NAMES].sort());
    assert.equal(fx.tools.size, 6);
  });

  it('backup_status is read-only: it reports resolved paths and creates no archive directory', async () => {
    const status = await call(fx.tools, 'backup_status');
    assert.equal(status.plugin, 'w2m-dsh-backup-plugin');
    assert.equal(status.config.backup_root, fx.backupRoot);
    assert.equal(status.config.project_root, fx.project);
    assert.equal(status.config.include_project, true);
    assert.equal(status.config.include_sessions, true);
    assert.equal(status.config.include_profile, false);
    assert.equal(status.archive_count, 0);
    assert.equal(status.latest, null);
    assert.equal(status.health.archive_root_exists, false);
    assert.equal(status.health.archive_total, 0);
    assert.equal(status.health.max_total_bytes, 2 * 1024 * 1024 * 1024);
    assert.deepEqual(status.tools, [...TOOL_NAMES]);
    assert.equal(existsSync(fx.backupRoot), false, 'backup_status must not create the archive root');
    assert.equal(existsSync(join(fx.home, '.w2m-restore-backups')), false, 'backup_status must not create recovery copies');
  });

  it('backup_list reports an empty, not-yet-created archive root as a state', async () => {
    const listed = await call(fx.tools, 'backup_list');
    assert.equal(listed.ok, true);
    assert.deepEqual(listed.archives, []);
    assert.equal(existsSync(fx.backupRoot), false, 'backup_list must not create the archive root');
  });

  it('backup_create writes one archive carrying the project files and the bound session', async () => {
    const created = await call(fx.tools, 'backup_create', { label: 'e2e first' });
    assert.equal(created.ok, true, created.detail);
    assert.equal(created.files, 2, 'README.md and src/app.txt');
    assert.equal(created.sessions, 1);
    assert.equal(created.skipped, 0, 'node_modules is excluded, not skipped-and-counted');
    assert.match(created.archive, /backup-\d{8}-\d{6}-e2e-first\.zip$/u);
    assert.equal(existsSync(created.archive), true);
    assert.equal(created.project_root, fx.project);
    fx.archive = created.archive;
  });

  it('backup_list reports the full total and a bounded page with offset', async () => {
    const listed = await call(fx.tools, 'backup_list', { limit: 1, offset: 0 });
    assert.equal(listed.ok, true);
    assert.equal(listed.total, 1);
    assert.equal(listed.offset, 0);
    assert.equal(listed.archives.length, 1);
    assert.equal(listed.truncated, false);
  });

  it('backup_verify recomputes every recorded digest from the archive bytes', async () => {
    const verified = await call(fx.tools, 'backup_verify', { archive: fx.archive });
    assert.equal(verified.ok, true, JSON.stringify(verified.missing));
    assert.equal(verified.checked, 3, 'two project files plus one session log');
    assert.deepEqual(verified.missing, []);
    assert.deepEqual(verified.mismatched, []);
    assert.deepEqual(verified.extras, []);
  });

  it('backup_restore plan writes nothing, and apply without confirm is refused by name', async () => {
    const plan = await call(fx.tools, 'backup_restore', {
      archive: fx.archive,
      mode: 'plan',
      targetProject: fx.restoreTarget,
    });
    assert.equal(plan.ok, true, plan.detail);
    assert.equal(plan.mode, 'plan');
    assert.equal(plan.plan.project.create, 2);
    assert.deepEqual(plan.plan.project.conflicts, []);
    assert.equal(plan.plan.sessions.planned, 1);
    assert.deepEqual(plan.plan.pre_restore.files, [], 'nothing exists in the target yet, so there is nothing to copy');
    assert.deepEqual(readdirSync(fx.restoreTarget), [], 'plan must write no project file');

    const refused = await call(fx.tools, 'backup_restore', {
      archive: fx.archive,
      mode: 'apply',
      targetProject: fx.restoreTarget,
    });
    assert.equal(refused.ok, false);
    assert.equal(refused.reason_code, 'BACKUP_RESTORE_CONFIRM_REQUIRED');
    assert.deepEqual(readdirSync(fx.restoreTarget), [], 'a refused apply must write no project file');
    assert.equal(existsSync(join(fx.home, 'sessions', projectKey(fx.restoreTarget))), false, 'a refused apply must write no session');
    assert.equal(existsSync(join(fx.home, '.w2m-restore-backups')), false, 'a refused apply must make no recovery copy');
  });

  it('backup_restore apply (confirm:"restore") restores the project and registers the new session', async () => {
    const applied = await call(fx.tools, 'backup_restore', {
      archive: fx.archive,
      mode: 'apply',
      confirm: 'restore',
      targetProject: fx.restoreTarget,
    });
    assert.equal(applied.ok, true, applied.detail);
    assert.equal(applied.restored.files, 2);
    assert.equal(applied.restored.sessions, 1);
    assert.equal(applied.restored.skipped_conflicts, 0);
    assert.equal(applied.pre_restore.dir, null, 'a fresh target has nothing to back up first');
    assert.equal(readFileSync(join(fx.restoreTarget, 'README.md'), 'utf8'), '# e2e fixture\n');
    assert.equal(readFileSync(join(fx.restoreTarget, 'src', 'app.txt'), 'utf8'), 'console.log("one")\n');

    const written = applied.sessions?.written ?? [];
    assert.equal(written.length, 1);
    assert.notEqual(written[0].session_id, SESSION_ID, 'a restore allocates a new session id by default');
    assert.equal(written[0].old_id, SESSION_ID);
    const sessionFile = join(fx.home, 'sessions', projectKey(fx.restoreTarget), written[0].session_id, STORED_SESSION_FILE);
    assert.equal(existsSync(sessionFile), true);
    assert.equal(applied.sessions.attach.ok, true, JSON.stringify(applied.sessions.attach));
    fx.restoredSessionId = written[0].session_id;

    const record = workspaceRecord(fx.home, fx.restoreTarget);
    assert.ok(record, 'the restored session must be attached to a workspace record');
    assert.ok(record.sessionIds.includes(fx.restoredSessionId));
  });

  it('backup_restore copies every file it overwrites, before writing it', async () => {
    writeFileSync(join(fx.restoreTarget, 'README.md'), 'locally edited after the first restore\n');
    const plan = await call(fx.tools, 'backup_restore', {
      archive: fx.archive,
      mode: 'plan',
      targetProject: fx.restoreTarget,
      overwrite: true,
      includeSessions: false,
    });
    assert.equal(plan.ok, true, plan.detail);
    assert.equal(plan.plan.project.create, 1, 'only the edited file differs');
    assert.equal(plan.plan.project.same, 1, 'the untouched file is already identical');
    assert.deepEqual(plan.plan.pre_restore.files, ['project/README.md']);
    assert.equal(plan.plan.pre_restore.dir, null, 'plan names the copy but creates none');

    const applied = await call(fx.tools, 'backup_restore', {
      archive: fx.archive,
      mode: 'apply',
      confirm: 'restore',
      targetProject: fx.restoreTarget,
      overwrite: true,
      includeSessions: false,
    });
    assert.equal(applied.ok, true, applied.detail);
    assert.equal(applied.restored.files, 1);
    assert.equal(applied.restored.pre_restore_files, 1);
    assert.ok(applied.pre_restore.dir, 'apply reports where the way back lives');
    assert.equal(
      readFileSync(join(applied.pre_restore.dir, 'project', 'README.md'), 'utf8'),
      'locally edited after the first restore\n',
      'the pre-restore copy holds the pre-write bytes',
    );
    assert.equal(readFileSync(join(fx.restoreTarget, 'README.md'), 'utf8'), '# e2e fixture\n', 'the archive bytes were restored');
  });

  it('backup_import_session_zip imports an official export under a new id, with attachments', async () => {
    const exportedId = 'session-99999999-8888-7777-6666-555555555555';
    const digest = attachmentId(7);
    const zip = writeStoredZip([
      {
        name: 'session.v4.jsonl',
        data: plaintextSession(header(exportedId, { cwd: fx.project }), [event(0), event(1)]),
      },
      { name: `media/sha256:${digest}.png`, data: Buffer.from('png-bytes', 'utf8') },
      { name: `files/${digest.slice(0, 2)}/${digest}/note.txt`, data: 'attachment note\n' },
    ]);
    const zipFile = join(fx.archiveParent, 'dsh-session-e2e.zip');
    writeFileSync(zipFile, zip);

    const imported = await call(fx.tools, 'backup_import_session_zip', { zip: zipFile, workspace: fx.project });
    assert.equal(imported.ok, true, imported.detail);
    assert.equal(imported.written.length, 1);
    assert.equal(imported.written[0].old_id, exportedId);
    assert.match(imported.written[0].session_id, /^session-[0-9a-f-]{36}$/u);
    assert.notEqual(imported.written[0].session_id, exportedId, 'the import allocates a new session id');
    assert.equal(imported.roots, 1);
    assert.equal(imported.attachments.media, 1);
    assert.equal(imported.attachments.files, 1);
    assert.deepEqual(imported.attachments.skipped, []);
    assert.equal(imported.attach.ok, true, JSON.stringify(imported.attach));

    const sessionFile = join(fx.home, 'sessions', projectKey(fx.project), imported.written[0].session_id, STORED_SESSION_FILE);
    assert.equal(existsSync(sessionFile), true, 'the imported session is written in the stored zstd shape');
    assert.equal(
      existsSync(join(fx.home, 'attachments', 'v1', 'objects', digest.slice(0, 2), digest)),
      true,
      'the media attachment landed in the content-addressed object store',
    );
    assert.equal(
      readFileSync(join(fx.home, 'attachments', 'v1', 'files', digest.slice(0, 2), digest, 'note.txt'), 'utf8'),
      'attachment note\n',
      'the files/ attachment landed under its fan-out directory',
    );
    const record = workspaceRecord(fx.home, fx.project);
    assert.ok(record, 'the import target workspace must exist in the registry');
    assert.ok(record.sessionIds.includes(imported.written[0].session_id), 'the imported root session is registered');
  });
});

const PROFILE_SESSION_ID = 'session-e2e-profile-0001';
const IMPORT_SESSION_ID = 'session-e2e-import-force-0001';

describe('dsh-backup-plugin end to end: profile pre-restore copy and forceRunning replacement', () => {
  /** @type {object} */
  let fx;

  before(async () => {
    const project = tempDir('w2m-e2e-profile-project-');
    const restoreTarget = tempDir('w2m-e2e-profile-restore-');
    const forceTarget = tempDir('w2m-e2e-force-restore-');
    const importTarget = tempDir('w2m-e2e-import-force-');
    const archiveParent = tempDir('w2m-e2e-profile-archives-');
    const home = makeHome({
      sessions: [{ workspace: '--w2m-e2e--', id: PROFILE_SESSION_ID }],
      registry: registryFor(project.dir, [PROFILE_SESSION_ID]),
    });
    // The session is bound to the temp project (the fixture's default header cwd is `E:\GPT`).
    put(home.files[PROFILE_SESSION_ID], sessionLog(PROFILE_SESSION_ID, [event(0), event(1)], { cwd: project.dir }));
    put(join(project.dir, 'README.md'), '# profile fixture\n');
    // A profile file inside the throwaway home: the mount is pointed at this directory explicitly, so the test
    // never depends on DSH_PROFILE / DSH_PROFILE_DIR in the test process.
    const profileDir = join(home.home, 'profiles', 'desktop');
    put(join(profileDir, 'cordis.patch.yml'), 'plugins:\n  - id: fixture\n');

    const backupRoot = join(archiveParent.dir, 'archives');
    const { tools } = await mountPlugin({
      dshHome: home.home,
      backupRoot,
      projectRoot: project.dir,
      workspace: project.dir,
      profileDir,
      includeProject: true,
      includeSessions: true,
      includeProfile: false,
      keepBackups: 0,
      maxFileBytes: 1024 * 1024,
    });
    fx = {
      home: home.home,
      homeCleanup: home.cleanup,
      project: project.dir,
      projectCleanup: project.cleanup,
      restoreTarget: restoreTarget.dir,
      restoreTargetCleanup: restoreTarget.cleanup,
      forceTarget: forceTarget.dir,
      forceTargetCleanup: forceTarget.cleanup,
      importTarget: importTarget.dir,
      importTargetCleanup: importTarget.cleanup,
      archiveParent: archiveParent.dir,
      archiveParentCleanup: archiveParent.cleanup,
      backupRoot,
      profileDir,
      homeSessionFile: home.files[PROFILE_SESSION_ID],
      tools,
      archive: null,
      forceSessionFile: null,
      importSessionFile: null,
      importZip: null,
    };
  });

  after(() => {
    for (const cleanup of [
      fx?.homeCleanup,
      fx?.projectCleanup,
      fx?.restoreTargetCleanup,
      fx?.forceTargetCleanup,
      fx?.importTargetCleanup,
      fx?.archiveParentCleanup,
    ]) {
      if (typeof cleanup === 'function') cleanup();
    }
  });

  /** The `sessions-*` directories a forced replacement would create under the recovery root. */
  function sessionReplacementDirs() {
    const root = join(fx.home, '.w2m-restore-backups');
    if (!existsSync(root)) return [];
    return readdirSync(root).filter((name) => name.startsWith('sessions-'));
  }

  it('backup_create with includeProfile=true records the profile file in the manifest', async () => {
    const created = await call(fx.tools, 'backup_create', { label: 'profile-e2e', includeProfile: true });
    assert.equal(created.ok, true, created.detail);
    assert.equal(created.files, 1, 'README.md');
    assert.equal(created.sessions, 1);
    assert.equal(created.profile_files, 1);
    const verified = await call(fx.tools, 'backup_verify', { archive: created.archive });
    assert.equal(verified.ok, true, JSON.stringify(verified.missing));
    assert.equal(verified.totals.profile_files, 1, 'the profile file is a manifest entry with its own kind');
    fx.archive = created.archive;
  });

  it('clears the source profile file and session log, the state a fresh-machine restore starts from', () => {
    rmSync(join(fx.profileDir, 'cordis.patch.yml'), { force: true });
    rmSync(dirname(fx.homeSessionFile), { recursive: true, force: true });
    assert.equal(existsSync(join(fx.profileDir, 'cordis.patch.yml')), false);
    assert.equal(existsSync(dirname(fx.homeSessionFile)), false);
  });

  it('backup_restore plan with includeProfile reports the profile file and writes nothing', async () => {
    const plan = await call(fx.tools, 'backup_restore', {
      archive: fx.archive,
      mode: 'plan',
      targetProject: fx.restoreTarget,
      includeProfile: true,
      includeSessions: false,
    });
    assert.equal(plan.ok, true, plan.detail);
    assert.equal(plan.plan.profile.files, 1);
    assert.equal(plan.plan.project.create, 1);
    assert.deepEqual(plan.plan.pre_restore.files, [], 'nothing exists yet, so there is nothing to copy');
    assert.equal(existsSync(join(fx.restoreTarget, 'README.md')), false, 'plan writes no project file');
    assert.equal(existsSync(join(fx.profileDir, 'cordis.patch.yml')), false, 'plan writes no profile file');
    assert.deepEqual(sessionReplacementDirs(), [], 'plan makes no recovery copy');
  });

  it('backup_restore apply writes the archive profile file into the temp home', async () => {
    const applied = await call(fx.tools, 'backup_restore', {
      archive: fx.archive,
      mode: 'apply',
      confirm: 'restore',
      targetProject: fx.restoreTarget,
      includeProfile: true,
      includeSessions: false,
    });
    assert.equal(applied.ok, true, applied.detail);
    assert.equal(applied.restored.files, 1);
    assert.equal(applied.restored.profile_files, 1);
    assert.equal(applied.pre_restore.dir, null, 'a fresh target and a missing profile file have nothing to back up first');
    assert.equal(readFileSync(join(fx.restoreTarget, 'README.md'), 'utf8'), '# profile fixture\n');
    assert.equal(
      readFileSync(join(fx.profileDir, 'cordis.patch.yml'), 'utf8'),
      'plugins:\n  - id: fixture\n',
      'the profile file was written into the temp home, not the real profile',
    );
  });

  it('a second apply with overwrite copies the pre-existing profile file before replacing it', async () => {
    writeFileSync(join(fx.profileDir, 'cordis.patch.yml'), 'plugins:\n  - id: locally-edited\n');
    const plan = await call(fx.tools, 'backup_restore', {
      archive: fx.archive,
      mode: 'plan',
      targetProject: fx.restoreTarget,
      overwrite: true,
      includeProfile: true,
      includeSessions: false,
    });
    assert.equal(plan.ok, true, plan.detail);
    assert.equal(plan.plan.project.create, 0);
    assert.equal(plan.plan.project.same, 1, 'the project file is already identical');
    assert.deepEqual(plan.plan.pre_restore.files, ['profile/cordis.patch.yml']);
    assert.equal(plan.plan.pre_restore.dir, null, 'plan names the copy but creates none');

    const applied = await call(fx.tools, 'backup_restore', {
      archive: fx.archive,
      mode: 'apply',
      confirm: 'restore',
      targetProject: fx.restoreTarget,
      overwrite: true,
      includeProfile: true,
      includeSessions: false,
    });
    assert.equal(applied.ok, true, applied.detail);
    assert.equal(applied.restored.files, 0, 'only the profile file differed');
    assert.equal(applied.restored.pre_restore_files, 1);
    assert.ok(applied.pre_restore.dir, 'apply reports where the way back lives');
    assert.match(applied.pre_restore.dir, /[\\/]\.w2m-restore-backups[\\/]archive-\d{8}T\d{9}Z$/u);
    assert.equal(
      readFileSync(join(applied.pre_restore.dir, 'profile', 'cordis.patch.yml'), 'utf8'),
      'plugins:\n  - id: locally-edited\n',
      'the pre-restore copy holds the pre-write profile bytes',
    );
    assert.equal(
      readFileSync(join(fx.profileDir, 'cordis.patch.yml'), 'utf8'),
      'plugins:\n  - id: fixture\n',
      'the archive profile bytes were restored',
    );
  });

  it('a first keepSessionIds restore writes the archived session id', async () => {
    const applied = await call(fx.tools, 'backup_restore', {
      archive: fx.archive,
      mode: 'apply',
      confirm: 'restore',
      targetProject: fx.forceTarget,
      keepSessionIds: true,
    });
    assert.equal(applied.ok, true, applied.detail);
    assert.equal(applied.sessions.written.length, 1);
    assert.equal(applied.sessions.written[0].session_id, PROFILE_SESSION_ID);
    assert.deepEqual(applied.replaced, [], 'nothing collided, so nothing was replaced');
    assert.equal(applied.force_running, false);
    fx.forceSessionFile = applied.sessions.written[0].file;
    assert.equal(existsSync(fx.forceSessionFile), true);
    // A file only the old session directory holds: the replacement copy must keep it, the restored directory must not
    // inherit it.
    put(join(dirname(fx.forceSessionFile), 'replaced-marker.txt'), 'old session directory\n');
  });

  it('a second keepSessionIds restore is refused by name without forceRunning', async () => {
    const refused = await call(fx.tools, 'backup_restore', {
      archive: fx.archive,
      mode: 'apply',
      confirm: 'restore',
      targetProject: fx.forceTarget,
      keepSessionIds: true,
    });
    assert.equal(refused.ok, false);
    assert.equal(refused.reason_code, 'BACKUP_SESSION_ID_CONFLICT');
    assert.deepEqual(refused.plan.sessions.existing_ids, [PROFILE_SESSION_ID]);
    assert.equal(existsSync(join(dirname(fx.forceSessionFile), 'replaced-marker.txt')), true, 'the refusal touched nothing');
    assert.deepEqual(sessionReplacementDirs(), [], 'a refusal makes no session copy');
  });

  it('forceRunning replaces the colliding session after preserving its directory', async () => {
    const before = readFileSync(fx.forceSessionFile);
    const applied = await call(fx.tools, 'backup_restore', {
      archive: fx.archive,
      mode: 'apply',
      confirm: 'restore',
      targetProject: fx.forceTarget,
      keepSessionIds: true,
      forceRunning: true,
    });
    assert.equal(applied.ok, true, applied.detail);
    assert.equal(applied.force_running, true);
    assert.equal(applied.restored.replaced, 1);
    assert.equal(applied.replaced.length, 1);
    const [entry] = applied.replaced;
    assert.equal(entry.session_id, PROFILE_SESSION_ID);
    assert.match(entry.backup, /[\\/]\.w2m-restore-backups[\\/]sessions-\d{8}T\d{6}Z[\\/]/u);
    assert.equal(entry.file, fx.forceSessionFile, 'the restored log is written in place of the old one');
    assert.equal(existsSync(entry.file), true);
    assert.equal(
      readFileSync(join(entry.backup, STORED_SESSION_FILE)).equals(before),
      true,
      'the preserved copy holds the old log bytes',
    );
    assert.equal(
      readFileSync(join(entry.backup, 'replaced-marker.txt'), 'utf8'),
      'old session directory\n',
      'the whole old session directory was copied, not only the log',
    );
    assert.equal(
      existsSync(join(dirname(entry.file), 'replaced-marker.txt')),
      false,
      'the restored directory replaced the old one instead of merging into it',
    );
  });

  it('backup_import_session_zip with keepIds=true imports the exported id', async () => {
    const zip = writeStoredZip([
      {
        name: 'session.v4.jsonl',
        data: plaintextSession(header(IMPORT_SESSION_ID, { cwd: fx.importTarget }), [event(0), event(1)]),
      },
    ]);
    fx.importZip = join(fx.archiveParent, 'dsh-session-force.zip');
    writeFileSync(fx.importZip, zip);

    const imported = await call(fx.tools, 'backup_import_session_zip', {
      zip: fx.importZip,
      workspace: fx.importTarget,
      keepIds: true,
    });
    assert.equal(imported.ok, true, imported.detail);
    assert.equal(imported.written.length, 1);
    assert.equal(imported.written[0].session_id, IMPORT_SESSION_ID);
    assert.deepEqual(imported.replaced, [], 'nothing collided, so nothing was replaced');
    assert.equal(imported.force_running, false);
    fx.importSessionFile = imported.written[0].file;
    assert.equal(existsSync(fx.importSessionFile), true);
    put(join(dirname(fx.importSessionFile), 'import-marker.txt'), 'old import\n');
  });

  it('a second keepIds import is refused by name without forceRunning', async () => {
    const replacementsBefore = sessionReplacementDirs().length;
    const refused = await call(fx.tools, 'backup_import_session_zip', {
      zip: fx.importZip,
      workspace: fx.importTarget,
      keepIds: true,
    });
    assert.equal(refused.ok, false);
    assert.equal(refused.reason_code, 'BACKUP_SESSION_ID_CONFLICT');
    assert.match(refused.detail, new RegExp(IMPORT_SESSION_ID, 'u'));
    assert.equal(existsSync(join(dirname(fx.importSessionFile), 'import-marker.txt')), true, 'the refusal touched nothing');
    assert.equal(sessionReplacementDirs().length, replacementsBefore, 'a refusal makes no session copy');
  });

  it('forceRunning replaces the imported session after preserving its directory', async () => {
    const before = readFileSync(fx.importSessionFile);
    const imported = await call(fx.tools, 'backup_import_session_zip', {
      zip: fx.importZip,
      workspace: fx.importTarget,
      keepIds: true,
      forceRunning: true,
    });
    assert.equal(imported.ok, true, imported.detail);
    assert.equal(imported.force_running, true);
    assert.equal(imported.replaced.length, 1);
    const [entry] = imported.replaced;
    assert.equal(entry.session_id, IMPORT_SESSION_ID);
    assert.match(entry.backup, /[\\/]\.w2m-restore-backups[\\/]sessions-\d{8}T\d{6}Z[\\/]/u);
    assert.equal(existsSync(entry.file), true);
    assert.equal(
      readFileSync(join(entry.backup, STORED_SESSION_FILE)).equals(before),
      true,
      'the preserved copy holds the old imported log bytes',
    );
    assert.equal(readFileSync(join(entry.backup, 'import-marker.txt'), 'utf8'), 'old import\n');
    assert.equal(existsSync(join(dirname(entry.file), 'import-marker.txt')), false);
    assert.equal(imported.attach.ok, true, JSON.stringify(imported.attach));
  });
});

/**
 * The hardening pass: bounded writes, collision-safe names, retention that only deletes our archives, and a
 * restore that refuses path escapes and leaves no half-written tree when a later file fails.
 *
 * Crafted archives are built with the production `writeZip` but their manifest is written by the test: that
 * is the only way to exercise an archive an attacker (or a corrupted tool) could hand the restore path.
 */
describe('dsh-backup-plugin hardening: bounds, collision, traversal and rollback', () => {
  let root;
  let project;
  let target;
  let home;
  let profile;
  let archiveRoot;
  let cleanup;

  const sha = (buffer) => createHash('sha256').update(buffer).digest('hex');
  const config = (overrides = {}) => ({
    dshHome: home,
    backupRoot: archiveRoot,
    projectRoot: project,
    workspace: project,
    profileDir: profile,
    includeProject: true,
    includeSessions: false,
    includeProfile: false,
    exclude: [],
    maxFileBytes: 1024 * 1024,
    maxTotalBytes: 2 * 1024 * 1024,
    keepBackups: 0,
    projectRootSource: 'config',
    ...overrides,
  });

  /** Write a manifest-first archive whose entries are supplied by the case. */
  function crafted(file, files, entries) {
    mkdirSync(dirname(file), { recursive: true });
    const manifest = {
      format: ZIP_ARCHIVE_FORMAT,
      version: ZIP_ARCHIVE_VERSION,
      tool: ZIP_ARCHIVE_TOOL,
      created_at: new Date().toISOString(),
      project_root: target,
      workspace: target,
      profile_dir: profile,
      counts: {
        project: files.filter((entry) => entry.kind === 'project').length,
        sessions: files.filter((entry) => entry.kind === 'session').length,
        profile: files.filter((entry) => entry.kind === 'profile').length,
        skipped: 0,
        bytes: files.reduce((sum, entry) => sum + entry.size, 0),
      },
      files,
      skipped: [],
    };
    writeFileSync(file, writeZip([{ name: 'manifest.json', data: JSON.stringify(manifest) }, ...entries]));
    return file;
  }

  before(() => {
    const base = tempDir('w2m-hardening-');
    root = base.dir;
    cleanup = base.cleanup;
    project = join(root, 'project');
    target = join(root, 'target');
    home = join(root, 'home');
    profile = join(root, 'profile');
    archiveRoot = join(root, 'archives');
    for (const dir of [project, target, home, profile]) mkdirSync(dir, { recursive: true });
    put(join(project, 'README.md'), '# hardening\n');
  });

  after(() => cleanup?.());

  it('refuses a selection over maxTotalBytes before writing an archive', () => {
    put(join(project, 'big.txt'), '0123456789');
    const refused = createZipBackup({ config: config({ maxTotalBytes: 4 }), label: 'too-big' });
    assert.equal(refused.ok, false);
    assert.equal(refused.reason_code, 'BACKUP_ARCHIVE_TOO_LARGE');
    assert.equal(existsSync(archiveRoot), false, 'a refused create must not leave an archive root behind');
  });

  it('never overwrites an archive created in the same second with the same label', () => {
    const now = new Date('2026-11-30T12:00:00+08:00');
    const first = createZipBackup({ config: config(), label: 'same-second', now });
    const second = createZipBackup({ config: config(), label: 'same-second', now });
    assert.equal(first.ok, true, first.detail);
    assert.equal(second.ok, true, second.detail);
    assert.notEqual(first.archive, second.archive);
    assert.match(first.archive, /same-second\.zip$/u);
    assert.match(second.archive, /same-second-2\.zip$/u);
    assert.equal(readZipArchive(first.archive).ok, true);
    assert.equal(readZipArchive(second.archive).ok, true);
  });

  it('retention deletes only names this engine wrote, never a foreign ZIP in the root', () => {
    writeFileSync(join(archiveRoot, 'notes.zip'), 'not a backup archive');
    const removed = pruneArchives(archiveRoot, 1);
    assert.equal(removed.length, 1);
    assert.match(removed[0], /backup-\d{8}-\d{6}-same-second(?:-\d+)?\.zip$/u);
    assert.equal(existsSync(join(archiveRoot, 'notes.zip')), true);
    assert.equal(readdirSync(archiveRoot).filter((name) => /^backup-.*\.zip$/u.test(name)).length, 1);
  });

  it('lists a bounded page while reporting the total and truncation', () => {
    const now = new Date('2026-11-30T12:10:00+08:00');
    for (const label of ['page-a', 'page-b', 'page-c']) {
      assert.equal(createZipBackup({ config: config(), label, now }).ok, true);
    }
    const page = listZipBackups({ backupRoot: archiveRoot, limit: 1, offset: 1 });
    assert.equal(page.total, 4, 'three page archives plus the retained same-second one');
    assert.equal(page.archives.length, 1);
    assert.equal(page.offset, 1);
    assert.equal(page.truncated, true);
  });

  it('lists an unreadable archive with its error instead of hiding it', () => {
    const broken = join(archiveRoot, 'backup-20260101-000000-broken.zip');
    writeFileSync(broken, 'not a zip at all');
    const listed = listZipBackups({ backupRoot: archiveRoot, limit: 500 });
    const entry = listed.archives.find((archive) => archive.name === 'backup-20260101-000000-broken.zip');
    assert.ok(entry, 'the broken archive is still listed');
    assert.match(entry.error, /BACKUP_ARCHIVE_UNREADABLE|not a zip|end-of-central-directory/u);
  });

  it('returns a structured refusal when the archive path is a directory', () => {
    const directory = join(archiveRoot, 'backup-20260101-000000-directory.zip');
    mkdirSync(directory, { recursive: true });
    const read = readZipArchive(directory);
    assert.equal(read.ok, false);
    assert.equal(read.reason_code, 'BACKUP_ARCHIVE_UNREADABLE');
    assert.match(read.detail, /could not be read/u);
  });

  it('protects the archive just written from its own retention pass', () => {
    const protectRoot = join(root, 'protect-archives');
    const now = new Date('2026-11-30T13:00:00+08:00');
    const first = createZipBackup({ config: config({ backupRoot: protectRoot, includeSessions: false, keepBackups: 1 }), label: 'protect', now });
    assert.equal(first.ok, true, first.detail);
    // Make the already-existing archive sort as newer. Without the protected path, the just-written second
    // archive would be the one retention removes.
    utimesSync(first.archive, new Date('2030-01-01T00:00:00Z'), new Date('2030-01-01T00:00:00Z'));
    const second = createZipBackup({ config: config({ backupRoot: protectRoot, includeSessions: false, keepBackups: 1 }), label: 'protect', now });
    assert.equal(second.ok, true, second.detail);
    assert.equal(existsSync(first.archive), true);
    assert.equal(existsSync(second.archive), true);
    assert.equal(readdirSync(protectRoot).filter((name) => /^backup-.*\.zip$/u.test(name)).length, 2);
  });

  it('rejects a manifest whose kind and rel prefix disagree', () => {
    const body = 'package.json';
    const file = join(archiveRoot, 'backup-20260101-000000-kind.zip');
    crafted(
      file,
      [{ rel: 'profile/package.json', kind: 'project', size: Buffer.byteLength(body), sha256: createHash('sha256').update(body).digest('hex') }],
      [{ name: 'profile/package.json', data: body }],
    );
    const refused = restoreZipBackup({ archive: file, config: config({ includeSessions: false }), mode: 'plan' });
    assert.equal(refused.ok, false);
    assert.equal(refused.reason_code, 'BACKUP_ARCHIVE_UNREADABLE');
    assert.match(refused.detail, /does not start with project\//u);
  });

  it('rejects a manifest rel containing a NUL byte before the filesystem sees it', () => {
    const body = Buffer.from('nul');
    const rel = 'project/a\u0000b';
    const file = crafted(
      join(archiveRoot, 'backup-20260101-000000-nul.zip'),
      [{ rel, kind: 'project', size: body.length, sha256: sha(body) }],
      [{ name: rel, data: body }],
    );
    const refused = restoreZipBackup({ archive: file, config: config({ includeSessions: false }), mode: 'plan', targetProject: target });
    assert.equal(refused.ok, false);
    assert.equal(refused.reason_code, 'BACKUP_ARCHIVE_UNREADABLE');
    assert.match(refused.detail, /NUL byte/u);
  });

  it('classifies a source that vanished before the ZIP write as a source change', () => {
    const missing = join(root, 'vanished-source.txt');
    assert.equal(existsSync(missing), false);
    assert.throws(
      () => writeZipFile(join(root, 'vanished.zip'), [{ name: 'project/vanished.txt', file: missing }]),
      (error) => error?.code === ZIP_CODES.CHANGED,
    );
    assert.equal(existsSync(join(root, 'vanished.zip')), false);
  });

  it('rolls project files back when a later target cannot be written', () => {
    // Keep the writable file ahead of the blocker in manifest order: the archive is sorted by rel, so
    // "a-rollback.txt" is written first and "z-blocked/b.txt" is the later failure that must undo it.
    put(join(project, 'a-rollback.txt'), 'A');
    put(join(project, 'z-blocked', 'b.txt'), 'B');
    const blocker = join(target, 'z-blocked');
    const readOnlyDirectory = process.platform !== 'win32';
    if (readOnlyDirectory) {
      // POSIX has no "file blocks a child path" write failure: lstat reports ENOTDIR, which the restore
      // planner correctly classifies as a blocked target before any write. A read-only parent reaches
      // the same rollback path through an actual EACCES at write time, on both Linux CI and macOS.
      rmSync(blocker, { recursive: true, force: true });
      mkdirSync(blocker, { recursive: true });
      chmodSync(blocker, 0o555);
    } else {
      writeFileSync(blocker, 'this is a file, so the child directory cannot be created');
    }
    try {
      const built = createZipBackup({ config: config(), label: 'rollback' });
      assert.equal(built.ok, true, built.detail);
      const applied = restoreZipBackup({
        archive: built.archive,
        config: config(),
        mode: 'apply',
        confirm: 'restore',
        targetProject: target,
      });
      assert.equal(applied.ok, false);
      assert.equal(applied.reason_code, 'BACKUP_WRITE_FAILED');
      assert.equal(applied.rolled_back, true, JSON.stringify(applied.rollback));
      assert.equal(existsSync(join(target, 'a-rollback.txt')), false, 'the file written before the failure was removed');
      if (readOnlyDirectory) {
        assert.equal(statSync(blocker).isDirectory(), true);
        assert.equal(existsSync(join(blocker, 'b.txt')), false, 'the blocked child was not created');
      } else {
        assert.equal(readFileSync(blocker, 'utf8'), 'this is a file, so the child directory cannot be created');
      }
    } finally {
      if (readOnlyDirectory) chmodSync(blocker, 0o755);
    }
  });

  it('refuses a profile entry that traverses out of the profile directory', () => {
    const data = Buffer.from('evil');
    const file = crafted(join(root, 'profile-traversal.zip'), [
      { rel: 'profile/../../evil.txt', kind: 'profile', size: data.length, sha256: sha(data) },
    ], [{ name: 'profile/../../evil.txt', data }]);
    const refused = restoreZipBackup({ archive: file, config: config(), mode: 'plan', targetProject: target, includeProfile: true });
    assert.equal(refused.ok, false);
    assert.equal(refused.reason_code, 'BACKUP_ARCHIVE_UNREADABLE');
    assert.match(refused.detail, /traversal segment/u);
    assert.equal(existsSync(join(root, 'evil.txt')), false);
  });

  it('refuses a junction inside the target that points outside it', (t) => {
    const outside = join(root, 'outside');
    mkdirSync(outside, { recursive: true });
    try {
      writeFileSync(join(outside, 'keep.txt'), 'outside bytes');
      const link = join(target, 'link');
      if (existsSync(link)) rmSync(link, { recursive: true, force: true });
      // A junction is the Windows equivalent of a directory symlink and does not need Developer Mode.
      const type = process.platform === 'win32' ? 'junction' : 'dir';
      symlinkSync(outside, link, type);
    } catch (error) {
      t.skip(`directory link unavailable: ${error?.code ?? error?.message}`);
      return;
    }
    const data = Buffer.from('escape');
    const file = crafted(join(root, 'junction.zip'), [
      { rel: 'project/link/evil.txt', kind: 'project', size: data.length, sha256: sha(data) },
    ], [{ name: 'project/link/evil.txt', data }]);
    const refused = restoreZipBackup({ archive: file, config: config(), mode: 'plan', targetProject: target });
    assert.equal(refused.ok, false);
    assert.equal(refused.reason_code, 'BACKUP_RESTORE_PATH_UNSAFE');
    assert.equal(existsSync(join(outside, 'evil.txt')), false);
  });

  it('does not decode archived sessions when includeSessions is false', () => {
    const projectData = Buffer.from('P');
    const sessionData = Buffer.from('not a zstd session');
    const file = crafted(join(root, 'corrupt-session.zip'), [
      { rel: 'project/a.txt', kind: 'project', size: projectData.length, sha256: sha(projectData) },
      {
        rel: 'sessions/ws/session-aaaaaaaa-0001/session.v4.jsonl.zstd',
        kind: 'session',
        size: sessionData.length,
        sha256: sha(sessionData),
        session_id: 'session-aaaaaaaa-0001',
        workspace: 'ws',
      },
    ], [
      { name: 'project/a.txt', data: projectData },
      { name: 'sessions/ws/session-aaaaaaaa-0001/session.v4.jsonl.zstd', data: sessionData },
    ]);
    const withSessions = restoreZipBackup({ archive: file, config: config(), mode: 'plan', targetProject: target, includeSessions: true });
    assert.equal(withSessions.ok, false);
    assert.equal(withSessions.reason_code, 'BACKUP_SESSION_UNREADABLE');
    const withoutSessions = restoreZipBackup({ archive: file, config: config(), mode: 'plan', targetProject: target, includeSessions: false });
    assert.equal(withoutSessions.ok, true, withoutSessions.detail);
    assert.equal(withoutSessions.plan.sessions.decode_skipped, true);
    assert.equal(withoutSessions.plan.project.create, 1);
  });

  it('rejects an unsafe archived session id when keepSessionIds would make it a directory name', () => {
    const data = encodeStoredSession(header('../../evil', { cwd: target }), [event(0)]);
    const rel = 'sessions/ws/session-aaaaaaaa-0001/session.v4.jsonl.zstd';
    const file = crafted(join(root, 'unsafe-id.zip'), [
      { rel, kind: 'session', size: data.length, sha256: sha(data), session_id: 'session-aaaaaaaa-0001', workspace: 'ws' },
    ], [{ name: rel, data }]);
    const refused = restoreZipBackup({
      archive: file,
      config: config(),
      mode: 'plan',
      targetProject: target,
      includeSessions: true,
      keepSessionIds: true,
    });
    assert.equal(refused.ok, false);
    assert.equal(refused.reason_code, 'BACKUP_SESSION_ID_INVALID');
    assert.equal(isSafeSessionId('../../evil'), false);
    assert.equal(isSafeSessionId('CON.txt'), false, 'Windows device names are reserved with an extension');
    assert.equal(isSafeSessionId('session-a.'), false, 'Windows drops a trailing dot');
  });

  it('rolls back a partially written session set', () => {
    const workspace = join(root, 'session-workspace');
    mkdirSync(workspace, { recursive: true });
    const key = projectKey(workspace);
    const firstId = 'session-aaaaaaaa-1001';
    const secondId = 'session-bbbbbbbb-1002';
    const blocker = join(home, 'sessions', key, secondId);
    mkdirSync(dirname(blocker), { recursive: true });
    writeFileSync(blocker, 'a file where the session directory should be');
    const record = (id) => ({
      header: header(id, { cwd: workspace }),
      events: [JSON.stringify(event(0))],
    });
    const written = writeSessionSet([record(firstId), record(secondId)], {
      dshHome: home,
      workspace,
      keepIds: true,
    });
    assert.equal(written.ok, false);
    assert.equal(written.reason_code, 'BACKUP_SESSION_WRITE_FAILED');
    assert.equal(written.written.length, 1, 'the first session was written before the second failed');
    const rollback = rollbackSessionWrites({ dshHome: home, written: written.written, replaced: written.replaced });
    assert.equal(rollback.ok, true, JSON.stringify(rollback.failures));
    assert.equal(existsSync(join(home, 'sessions', key, firstId)), false);
  });

  it('rollback removes only the new log from a pre-existing session directory', () => {
    const workspace = join(root, 'session-marker-workspace');
    mkdirSync(workspace, { recursive: true });
    const key = projectKey(workspace);
    const id = 'session-aaaaaaaa-1501';
    const dir = join(home, 'sessions', key, id);
    const marker = join(dir, 'client-marker.txt');
    mkdirSync(dir, { recursive: true });
    writeFileSync(marker, 'keep me\n');
    const written = writeSessionSet(
      [{ header: header(id, { cwd: workspace }), events: [JSON.stringify(event(0))] }],
      { dshHome: home, workspace, keepIds: true },
    );
    assert.equal(written.ok, true, written.detail);
    assert.equal(written.written[0].created_dir, false);
    assert.equal(existsSync(join(dir, STORED_SESSION_FILE)), true);
    const rollback = rollbackSessionWrites({ dshHome: home, written: written.written, replaced: written.replaced });
    assert.equal(rollback.ok, true, JSON.stringify(rollback.failures));
    assert.equal(readFileSync(marker, 'utf8'), 'keep me\n');
    assert.equal(existsSync(join(dir, STORED_SESSION_FILE)), false, 'the log written by this set is removed');
  });

  it('restores a forceRunning replacement when a later write rolls back', () => {
    const workspace = join(root, 'replace-workspace');
    mkdirSync(workspace, { recursive: true });
    const key = projectKey(workspace);
    const id = 'session-cccccccc-2001';
    const record = () => ({ header: header(id, { cwd: workspace }), events: [JSON.stringify(event(0))] });
    const first = writeSessionSet([record()], { dshHome: home, workspace, keepIds: true });
    assert.equal(first.ok, true, first.detail);
    const marker = join(home, 'sessions', key, id, 'old-marker.txt');
    put(marker, 'old session bytes\n');
    const second = writeSessionSet([record()], { dshHome: home, workspace, keepIds: true, replaceExisting: true });
    assert.equal(second.ok, true, second.detail);
    assert.equal(second.replaced.length, 1);
    assert.equal(existsSync(marker), false, 'the replacement directory does not carry the old marker');
    const rollback = rollbackSessionWrites({ dshHome: home, written: second.written, replaced: second.replaced });
    assert.equal(rollback.ok, true, JSON.stringify(rollback.failures));
    assert.equal(rollback.restored.length, 1);
    assert.equal(readFileSync(marker, 'utf8'), 'old session bytes\n');
  });

  it('restores every workspace when one keepIds replacement spans projects', () => {
    const workspaceA = join(root, 'span-workspace-a');
    const workspaceB = join(root, 'span-workspace-b');
    mkdirSync(workspaceA, { recursive: true });
    mkdirSync(workspaceB, { recursive: true });
    const id = 'session-dddddddd-3001';
    const record = (cwd) => ({ header: header(id, { cwd }), events: [JSON.stringify(event(0))] });
    const first = writeSessionSet([record(workspaceA)], { dshHome: home, workspace: workspaceA, keepIds: true });
    assert.equal(first.ok, true, first.detail);
    const markerA = join(home, 'sessions', projectKey(workspaceA), id, 'workspace-a-marker.txt');
    put(markerA, 'workspace A\n');
    const second = writeSessionSet([record(workspaceB)], { dshHome: home, workspace: workspaceB, keepIds: true, replaceExisting: true });
    assert.equal(second.ok, true, second.detail);
    assert.equal(second.replaced.length, 1, 'the existing workspace-A copy is the one replaced');
    assert.equal(second.written.length, 1, 'workspace-B copy is newly written');
    assert.notEqual(second.written[0].file, second.replaced[0].occupant_file);
    const rollback = rollbackSessionWrites({ dshHome: home, written: second.written, replaced: second.replaced });
    assert.equal(rollback.ok, true, JSON.stringify(rollback.failures));
    assert.equal(readFileSync(markerA, 'utf8'), 'workspace A\n');
    assert.equal(
      existsSync(join(home, 'sessions', projectKey(workspaceB), id)),
      false,
      'the newly written workspace-B copy is removed by the rollback',
    );
  });
});
