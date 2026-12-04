/**
 * Git content plane for PlanB relay fallback.
 *
 * The relay never sees proposal text, rationale, reports or the final plan. This module publishes
 * those bytes as a single blob on a per-round/per-machine ref and returns only the ref metadata a
 * `proposal_manifest` / `report_manifest` frame is allowed to carry. Reading is the reverse:
 * fetch the ref, check that the frame's commit is reachable, read the exact path, and verify both
 * the byte count and SHA-256 before parsing.
 *
 * Git identity is fixed (`w2m-joint <joint@w2m.local>`) and no credential is ever placed on a
 * command line: the caller's credential helper / SSH agent supplies authentication. A failed git
 * operation is a typed value; the caller must not publish a control frame when content failed.
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const JOINT_CONTENT_SCHEMA = 'w2m.joint.content/1';
export const JOINT_CONTENT_LIMITS = Object.freeze({
  proposal: 256 * 1024,
  rationale: 8 * 1024,
  report: 256 * 1024,
  final_plan: 256 * 1024,
  policy: 64 * 1024,
});
const ID_RE = /^[A-Za-z0-9_-]{1,80}$/;
const ROUND_RE = /^jr_[A-Za-z0-9_-]{1,64}$/;
const MACHINE_RE = /^[A-Za-z0-9._:-]{1,128}$/;

function fail(code, detail = {}) {
  return { ok: false, code, detail };
}

function contentPath(roundId, kind, id) {
  if (kind === 'policy') return `joint/${roundId}/policy.json`;
  return `joint/${roundId}/${kind}/${id}.json`;
}

function gitEnv(extra = {}) {
  return {
    ...process.env,
    GIT_AUTHOR_NAME: 'w2m-joint',
    GIT_AUTHOR_EMAIL: 'joint@w2m.local',
    GIT_COMMITTER_NAME: 'w2m-joint',
    GIT_COMMITTER_EMAIL: 'joint@w2m.local',
    GIT_TERMINAL_PROMPT: '0',
    ...extra,
  };
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

export class JointContentStore {
  /**
   * @param {{repoDir?: string, remote?: string, repoId?: string, gitBin?: string, tmpDir?: string,
   *          now?: () => number, forbiddenHosts?: string[]}} options
   */
  constructor(options = {}) {
    this.repoDir = typeof options.repoDir === 'string' && options.repoDir !== '' ? path.resolve(options.repoDir) : null;
    this.remote = typeof options.remote === 'string' ? options.remote : 'origin';
    this.repoId = typeof options.repoId === 'string' ? options.repoId : null;
    /** The actual fetch/push URL. `repoId` is the relay-visible stable id, not necessarily a URL. */
    this.remoteUrl = typeof options.remoteUrl === 'string' && options.remoteUrl !== '' ? options.remoteUrl : this.repoId;
    this.gitBin = typeof options.gitBin === 'string' && options.gitBin !== '' ? options.gitBin : (process.env.W2M_GIT_BIN || 'git');
    this.tmpDir = typeof options.tmpDir === 'string' && options.tmpDir !== ''
      ? path.resolve(options.tmpDir)
      : path.join(this.repoDir ?? process.cwd(), 'tmp', 'joint-content');
    this.now = options.now ?? Date.now;
    this.forbiddenHosts = Array.isArray(options.forbiddenHosts) ? options.forbiddenHosts : [];
  }

  get enabled() {
    return this.repoDir !== null && this.repoId !== null;
  }

  async _git(args, { input = null, env = {} } = {}) {
    return new Promise((resolve, reject) => {
      const child = execFile(this.gitBin, ['-C', this.repoDir, ...args], {
        env: gitEnv(env),
        maxBuffer: 8 * 1024 * 1024,
        windowsHide: true,
        encoding: 'utf8',
      }, (error, stdout, stderr) => {
        if (error !== null) {
          error.stderr = stderr;
          reject(error);
          return;
        }
        resolve({ stdout, stderr });
      });
      if (input !== null) child.stdin.end(input);
      else child.stdin.end();
    });
  }

  async ensureRepo() {
    if (!this.enabled) return fail('JOINT_CONTENT_PLANE_UNAVAILABLE', {});
    fs.mkdirSync(this.repoDir, { recursive: true, mode: 0o700 });
    if (!fs.existsSync(path.join(this.repoDir, '.git'))) {
      try {
        await this._git(['init', '--quiet']);
      } catch (err) {
        return fail('JOINT_CONTENT_PLANE_UNAVAILABLE', { message: String(err?.message ?? err) });
      }
    }
    try {
      const { stdout } = await this._git(['remote']);
      const names = stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
      if (!names.includes(this.remote)) {
        await this._git(['remote', 'add', this.remote, this.remoteUrl]);
      }
    } catch (err) {
      return fail('JOINT_CONTENT_PLANE_UNAVAILABLE', { message: String(err?.message ?? err) });
    }
    return { ok: true };
  }

  /** Reject a repo id that points at the relay itself; relay never makes outbound requests. */
  repoAllowed(repoId) {
    if (typeof repoId !== 'string' || repoId === '') return fail('JOINT_CONTENT_REPO_FORBIDDEN', { field: 'repo_id' });
    if (!/^(?:github:)?[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repoId)) {
      return fail('JOINT_CONTENT_REPO_FORBIDDEN', { field: 'repo_id' });
    }
    const lower = repoId.toLowerCase();
    for (const host of this.forbiddenHosts) {
      if (typeof host === 'string' && host !== '' && lower.includes(host.toLowerCase())) {
        return fail('JOINT_CONTENT_REPO_FORBIDDEN', { field: 'repo_id' });
      }
    }
    return { ok: true };
  }

  /**
   * Serialize and publish one content object.
   *
   * @param {{roundId:string, machineId:string, kind:string, id:string, payload:object,
   *          maxBytes?:number, repoId?:string}} input
   */
  async publish({ roundId, machineId, kind, id, payload, maxBytes = null, repoId = null }) {
    if (!this.enabled) return fail('JOINT_CONTENT_PLANE_UNAVAILABLE', {});
    if (!ROUND_RE.test(String(roundId ?? ''))) return fail('JOINT_CONTENT_PUBLISH_FAILED', { field: 'round_id' });
    if (!MACHINE_RE.test(String(machineId ?? ''))) return fail('JOINT_CONTENT_PUBLISH_FAILED', { field: 'machine_id' });
    if (!Object.prototype.hasOwnProperty.call(JOINT_CONTENT_LIMITS, kind)) {
      return fail('JOINT_CONTENT_SCHEMA_UNSUPPORTED', { kind });
    }
    if (kind !== 'policy' && !ID_RE.test(String(id ?? ''))) return fail('JOINT_CONTENT_PUBLISH_FAILED', { field: 'id' });
    if (kind === 'policy') id = 'policy';
    const effectiveRepo = repoId ?? this.repoId;
    const allowed = this.repoAllowed(effectiveRepo);
    if (allowed.ok !== true) return allowed;

    const object = {
      schema: JOINT_CONTENT_SCHEMA,
      kind,
      round_id: roundId,
      id,
      created_at: this.now(),
      payload: payload ?? {},
    };
    const bytes = Buffer.from(JSON.stringify(object), 'utf8');
    const limit = maxBytes ?? JOINT_CONTENT_LIMITS[kind];
    if (bytes.length > limit) return fail('JOINT_CONTENT_TOO_LARGE', { kind, bytes: bytes.length, limit });

    const ensured = await this.ensureRepo();
    if (ensured.ok !== true) return ensured;
    const relative = contentPath(roundId, kind, id);
    if (relative.length > 256) return fail('JOINT_CONTENT_TOO_LARGE', { field: 'path', limit: 256 });
    const ref = `refs/w2m/joint/${roundId}/${machineId}`;
    const tmpRoot = path.join(this.tmpDir, roundId);
    fs.mkdirSync(tmpRoot, { recursive: true, mode: 0o700 });
    const indexFile = path.join(tmpRoot, `${Date.now().toString(36)}-${process.pid}.index`);
    try {
      const { stdout: blobOut } = await this._git(['hash-object', '-w', '--stdin'], { input: bytes });
      const blobHash = blobOut.trim();
      if (!/^[0-9a-f]{40}$/.test(blobHash)) throw new Error('git hash-object returned no blob hash');

      let parent = null;
      try {
        const { stdout } = await this._git(['rev-parse', '--verify', '--quiet', ref]);
        parent = stdout.trim();
      } catch {
        parent = null;
      }

      const env = { GIT_INDEX_FILE: indexFile };
      await this._git(['read-tree', '--empty'], { env });
      await this._git(['update-index', '--add', '--cacheinfo', `100644,${blobHash},${relative}`], { env });
      const { stdout: treeOut } = await this._git(['write-tree'], { env });
      const tree = treeOut.trim();
      const message = `w2m joint content ${roundId} ${kind} ${id}`;
      const commitArgs = ['commit-tree', tree];
      if (parent !== null) commitArgs.push('-p', parent);
      commitArgs.push('-m', message);
      const { stdout: commitOut } = await this._git(commitArgs);
      const commit = commitOut.trim();
      if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error('git commit-tree returned no commit');
      await this._git(['update-ref', ref, commit, ...(parent === null ? [] : [parent])]);
      await this._git(['push', this.remote, `${commit}:${ref}`]);
      try { fs.unlinkSync(indexFile); } catch { /* temp index */ }
      return {
        ok: true,
        ref: {
          plane: 'git',
          repo_id: effectiveRepo,
          ref,
          commit,
          path: relative,
          blob_sha256: sha256(bytes),
          blob_bytes: bytes.length,
        },
        content_sha256: sha256(bytes),
        content_bytes: bytes.length,
      };
    } catch (err) {
      try { fs.unlinkSync(indexFile); } catch { /* temp index */ }
      return fail('JOINT_CONTENT_PUBLISH_FAILED', { message: String(err?.message ?? err) });
    }
  }

  /**
   * Fetch and verify the content a manifest points at. `commit` must be the ref head or an
   * ancestor of it; anything else is `JOINT_CONTENT_REF_MISSING`.
   */
  async fetch(refObject, { roundId, kind, id }) {
    if (!this.enabled) return fail('JOINT_CONTENT_PLANE_UNAVAILABLE', {});
    const checked = this.repoAllowed(refObject?.repo_id);
    if (checked.ok !== true) return checked;
    const ref = String(refObject?.ref ?? '');
    if (!/^refs\/w2m\/joint\/[A-Za-z0-9_-]+\/[A-Za-z0-9._:-]+$/.test(ref)) {
      return fail('JOINT_CONTENT_REF_MISSING', { field: 'ref' });
    }
    const commit = String(refObject?.commit ?? '');
    const relative = String(refObject?.path ?? '');
    if (!/^[0-9a-f]{40}$/.test(commit) || relative === '' || relative.length > 256) {
      return fail('JOINT_CONTENT_REF_MISSING', { field: 'commit_or_path' });
    }
    if (relative.includes('..') || /^[A-Za-z]:|^\/|^\\\\/.test(relative)) {
      return fail('JOINT_CONTENT_REF_MISSING', { field: 'path' });
    }
    const ensured = await this.ensureRepo();
    if (ensured.ok !== true) return ensured;
    const cacheRef = `refs/w2m/cache/${roundId}/${String(refObject.ref).split('/').pop()}`;
    try {
      await this._git(['fetch', '--no-tags', this.remote, `+${ref}:${cacheRef}`]);
    } catch (err) {
      const message = String(err?.message ?? err);
      if (/denied|authentication|permission/i.test(message)) return fail('JOINT_CONTENT_FETCH_DENIED', {});
      return fail('JOINT_CONTENT_REF_MISSING', { message });
    }
    try {
      await this._git(['merge-base', '--is-ancestor', commit, cacheRef]);
    } catch {
      return fail('JOINT_CONTENT_REF_MISSING', { field: 'commit' });
    }
    let bytes;
    try {
      const { stdout } = await this._git(['cat-file', 'blob', `${commit}:${relative}`], { env: {} });
      bytes = Buffer.from(stdout, 'utf8');
    } catch (err) {
      return fail('JOINT_CONTENT_REF_MISSING', { message: String(err?.message ?? err) });
    }
    if (bytes.length !== Number(refObject.blob_bytes)) {
      return fail('JOINT_CONTENT_HASH_MISMATCH', { field: 'blob_bytes', got: bytes.length, expected: refObject.blob_bytes });
    }
    if (sha256(bytes) !== refObject.blob_sha256) {
      return fail('JOINT_CONTENT_HASH_MISMATCH', { field: 'blob_sha256' });
    }
    let parsed;
    try {
      parsed = JSON.parse(bytes.toString('utf8'));
    } catch {
      return fail('JOINT_CONTENT_SCHEMA_UNSUPPORTED', { field: 'json' });
    }
    if (parsed?.schema !== JOINT_CONTENT_SCHEMA || parsed?.kind !== kind || parsed?.round_id !== roundId) {
      return fail('JOINT_CONTENT_SCHEMA_UNSUPPORTED', { field: 'schema' });
    }
    if (parsed?.id !== id) return fail('JOINT_CONTENT_SCHEMA_UNSUPPORTED', { field: 'id' });
    return { ok: true, content: parsed, bytes: bytes.length, content_sha256: sha256(bytes) };
  }
}
