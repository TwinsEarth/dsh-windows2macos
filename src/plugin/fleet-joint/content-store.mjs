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
export const JOINT_CONTENT_ROUND_MAX_BYTES = 64 * 1024 * 1024;
export const JOINT_CONTENT_RETRY_ATTEMPTS = 3;
export const JOINT_CONTENT_RETRY_BASE_DELAY_MS = 200;
const JOINT_CONTENT_LEDGER_SCHEMA = 'w2m.joint.content-ledger/1';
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

function normalizeHost(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  return trimmed === '' ? null : trimmed;
}

/** Return the host of a URL or scp-like git remote; local paths deliberately have no host. */
function remoteHost(remote) {
  if (typeof remote !== 'string' || remote.trim() === '') return null;
  const value = remote.trim();
  if (/^[A-Za-z]:[\\/]/.test(value) || value.startsWith('/') || value.startsWith('\\\\') || value.startsWith('.')) {
    return null;
  }
  if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(value)) {
    try {
      return normalizeHost(new URL(value).hostname);
    } catch {
      return null;
    }
  }
  const scp = /^(?:[^@/\\]+@)?(\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9._-]+):(.+)$/.exec(value);
  return scp === null ? null : normalizeHost(scp[1]);
}

function forbiddenHost(value) {
  const fromRemote = remoteHost(value);
  if (fromRemote !== null) return fromRemote;
  return normalizeHost(value);
}

function isTransientGitError(error) {
  const message = `${String(error?.code ?? '')} ${String(error?.message ?? error)} ${String(error?.stderr ?? '')}`;
  // Authorization, an absent ref and a rejected non-fast-forward are deterministic. Repeating them
  // only delays the typed failure the caller needs in order to stop before emitting a control frame.
  if (/(?:\b40[13]\b|denied|authentication|permission|unauthorized|forbidden|couldn.t find remote ref|could not find remote ref|non-fast-forward|fetch first)/i.test(message)) {
    return false;
  }
  return /(?:ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|EPIPE|socket|timed? ?out|connection reset|failed to connect|could not resolve|unable to connect|remote end hung up|early EOF|RPC failed|TLS|SSL|\b429\b|\b50[234]\b)/i.test(message);
}

function atomicWriteJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp-${process.pid}-${Date.now().toString(36)}`;
  const fd = fs.openSync(tmp, 'w', 0o600);
  try {
    fs.writeSync(fd, JSON.stringify(value));
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
  try {
    const dirFd = fs.openSync(path.dirname(file), 'r');
    try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
  } catch {
    /* directory fsync is best effort on Windows */
  }
}

export class JointContentStore {
  /**
   * @param {{repoDir?: string, remote?: string, repoId?: string, gitBin?: string, tmpDir?: string,
   *          now?: () => number, forbiddenHosts?: string[], retryAttempts?: number,
   *          retryBaseDelayMs?: number, sleep?: (ms: number) => Promise<void>,
   *          roundMaxBytes?: number, ledgerFile?: string}} options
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
    this.retryAttempts = Number.isSafeInteger(options.retryAttempts)
      ? Math.min(8, Math.max(1, options.retryAttempts))
      : JOINT_CONTENT_RETRY_ATTEMPTS;
    this.retryBaseDelayMs = Number.isSafeInteger(options.retryBaseDelayMs) && options.retryBaseDelayMs >= 0
      ? options.retryBaseDelayMs
      : JOINT_CONTENT_RETRY_BASE_DELAY_MS;
    this.sleep = typeof options.sleep === 'function'
      ? options.sleep
      : (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
    this.roundMaxBytes = Number.isSafeInteger(options.roundMaxBytes) && options.roundMaxBytes > 0
      ? options.roundMaxBytes
      : JOINT_CONTENT_ROUND_MAX_BYTES;
    this.ledgerFile = typeof options.ledgerFile === 'string' && options.ledgerFile !== ''
      ? path.resolve(options.ledgerFile)
      : path.join(this.repoDir ?? process.cwd(), '.w2m-joint-content-ledger.json');
    this._ledger = null;
    this._pending = new Map();
  }

  get enabled() {
    return this.repoDir !== null && this.repoId !== null;
  }

  _emptyLedger() {
    return { schema: JOINT_CONTENT_LEDGER_SCHEMA, rounds: {} };
  }

  _loadLedger() {
    if (this._ledger !== null) return this._ledger;
    let ledger = this._emptyLedger();
    if (fs.existsSync(this.ledgerFile)) {
      const parsed = JSON.parse(fs.readFileSync(this.ledgerFile, 'utf8'));
      if (parsed?.schema !== JOINT_CONTENT_LEDGER_SCHEMA || parsed.rounds === null
        || typeof parsed.rounds !== 'object' || Array.isArray(parsed.rounds)) {
        throw new Error('joint content ledger has an unsupported shape');
      }
      for (const [roundId, round] of Object.entries(parsed.rounds)) {
        if (!ROUND_RE.test(roundId) || !Number.isSafeInteger(round?.bytes) || round.bytes < 0
          || round.objects === null || typeof round.objects !== 'object' || Array.isArray(round.objects)) {
          throw new Error(`joint content ledger round is invalid: ${roundId}`);
        }
        let sum = 0;
        for (const [digest, bytes] of Object.entries(round.objects)) {
          if (!/^[0-9a-f]{64}$/.test(digest) || !Number.isSafeInteger(bytes) || bytes < 0) {
            throw new Error(`joint content ledger object is invalid: ${roundId}`);
          }
          sum += bytes;
        }
        if (sum !== round.bytes) throw new Error(`joint content ledger total is invalid: ${roundId}`);
      }
      ledger = parsed;
    }
    this._ledger = ledger;
    return ledger;
  }

  _pendingBytes(roundId, ledger) {
    let bytes = 0;
    const objects = ledger.rounds[roundId]?.objects ?? {};
    for (const pending of this._pending.values()) {
      if (pending.roundId === roundId && !Object.hasOwn(objects, pending.digest)) bytes += pending.bytes;
    }
    return bytes;
  }

  /** Reserve unique bytes before network I/O so concurrent operations cannot overshoot the round. */
  _reserveBytes(roundId, digest, bytes) {
    let ledger;
    try {
      ledger = this._loadLedger();
    } catch (error) {
      return fail('JOINT_CONTENT_ACCOUNTING_FAILED', { message: String(error?.message ?? error) });
    }
    const round = ledger.rounds[roundId] ?? { bytes: 0, objects: {} };
    if (Object.hasOwn(round.objects, digest)) return { ok: true, key: null };
    const key = `${roundId}:${digest}`;
    const existing = this._pending.get(key);
    if (existing !== undefined) {
      existing.count += 1;
      return { ok: true, key };
    }
    const accounted = round.bytes + this._pendingBytes(roundId, ledger);
    if (accounted + bytes > this.roundMaxBytes) {
      return fail('JOINT_CONTENT_TOO_LARGE', {
        scope: 'round', round_id: roundId, bytes, accounted_bytes: accounted, limit: this.roundMaxBytes,
      });
    }
    this._pending.set(key, { roundId, digest, bytes, count: 1 });
    return { ok: true, key };
  }

  _releaseBytes(key) {
    if (key === null) return;
    const pending = this._pending.get(key);
    if (pending === undefined) return;
    pending.count -= 1;
    if (pending.count <= 0) this._pending.delete(key);
  }

  _commitBytes(key) {
    if (key === null) return { ok: true };
    const pending = this._pending.get(key);
    if (pending === undefined) return { ok: true };
    this._releaseBytes(key);
    let ledger;
    try {
      ledger = this._loadLedger();
      const round = ledger.rounds[pending.roundId] ?? { bytes: 0, objects: {} };
      if (!Object.hasOwn(round.objects, pending.digest)) {
        round.objects[pending.digest] = pending.bytes;
        round.bytes += pending.bytes;
      }
      ledger.rounds[pending.roundId] = round;
      atomicWriteJson(this.ledgerFile, ledger);
      return { ok: true };
    } catch (error) {
      return fail('JOINT_CONTENT_ACCOUNTING_FAILED', { message: String(error?.message ?? error) });
    }
  }

  roundUsage(roundId) {
    const ledger = this._loadLedger();
    const round = ledger.rounds[roundId] ?? { bytes: 0, objects: {} };
    const pending = this._pendingBytes(roundId, ledger);
    return {
      round_id: roundId,
      bytes: round.bytes,
      pending_bytes: pending,
      total_bytes: round.bytes + pending,
      objects: Object.keys(round.objects).length,
      limit: this.roundMaxBytes,
    };
  }

  async _gitWithRetry(args, options = {}) {
    for (let attempt = 1; attempt <= this.retryAttempts; attempt += 1) {
      try {
        const result = await this._git(args, options);
        return { ...result, attempts: attempt };
      } catch (error) {
        error.attempts = attempt;
        if (attempt >= this.retryAttempts || !isTransientGitError(error)) throw error;
        await this.sleep(this.retryBaseDelayMs * (2 ** (attempt - 1)));
      }
    }
    throw new Error('unreachable git retry state');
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
      // A pre-existing checkout may have been cloned from a different URL. Trust the remote git
      // will actually use, not just W2M_JOINT_CONTENT_REPO_URL supplied to this constructor.
      const { stdout: actualStdout } = await this._git(['remote', 'get-url', this.remote]);
      const allowed = this.repoAllowed(this.repoId, actualStdout.trim());
      if (allowed.ok !== true) return allowed;
    } catch (err) {
      return fail('JOINT_CONTENT_PLANE_UNAVAILABLE', { message: String(err?.message ?? err) });
    }
    return { ok: true };
  }

  /** Reject a repo id or actual remote host that points at the relay itself. */
  repoAllowed(repoId, remoteUrl = this.remoteUrl) {
    if (typeof repoId !== 'string' || repoId === '') return fail('JOINT_CONTENT_REPO_FORBIDDEN', { field: 'repo_id' });
    if (!/^(?:github:)?[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repoId)) {
      return fail('JOINT_CONTENT_REPO_FORBIDDEN', { field: 'repo_id' });
    }
    const lower = repoId.toLowerCase();
    const actualHost = remoteHost(remoteUrl);
    const forbidden = this.forbiddenHosts.map(forbiddenHost).filter((host) => host !== null);
    if (forbidden.some((host) => lower.includes(host))
      || (actualHost !== null && forbidden.includes(actualHost))) {
      return fail('JOINT_CONTENT_REPO_FORBIDDEN', {
        field: actualHost !== null && forbidden.includes(actualHost) ? 'remote_url' : 'repo_id',
        ...(actualHost !== null ? { host: actualHost } : {}),
      });
    }
    return { ok: true, host: actualHost };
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
    const relative = contentPath(roundId, kind, id);
    if (relative.length > 256) return fail('JOINT_CONTENT_TOO_LARGE', { field: 'path', limit: 256 });
    const digest = sha256(bytes);
    const reservation = this._reserveBytes(roundId, digest, bytes.length);
    if (reservation.ok !== true) return reservation;

    const ref = `refs/w2m/joint/${roundId}/${machineId}`;
    const tmpRoot = path.join(this.tmpDir, roundId);
    fs.mkdirSync(tmpRoot, { recursive: true, mode: 0o700 });
    const indexFile = path.join(tmpRoot, `${Date.now().toString(36)}-${process.pid}-${Math.random().toString(36).slice(2)}.index`);
    let committed = false;
    try {
      const ensured = await this.ensureRepo();
      if (ensured.ok !== true) return ensured;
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
      const pushed = await this._gitWithRetry(['push', this.remote, `${commit}:${ref}`]);
      const accounting = this._commitBytes(reservation.key);
      if (accounting.ok !== true) return accounting;
      committed = true;
      return {
        ok: true,
        ref: {
          plane: 'git',
          repo_id: effectiveRepo,
          ref,
          commit,
          path: relative,
          blob_sha256: digest,
          blob_bytes: bytes.length,
        },
        content_sha256: digest,
        content_bytes: bytes.length,
        attempts: pushed.attempts,
      };
    } catch (err) {
      return fail('JOINT_CONTENT_PUBLISH_FAILED', {
        message: String(err?.message ?? err),
        ...(Number.isSafeInteger(err?.attempts) ? { attempts: err.attempts } : {}),
      });
    } finally {
      try { fs.unlinkSync(indexFile); } catch { /* temp index */ }
      if (!committed) this._releaseBytes(reservation.key);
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
    const expectedBytes = refObject.blob_bytes;
    const expectedHash = String(refObject.blob_sha256 ?? '');
    if (!Number.isSafeInteger(expectedBytes) || expectedBytes < 0 || !/^[0-9a-f]{64}$/.test(expectedHash)) {
      return fail('JOINT_CONTENT_HASH_MISMATCH', { field: 'ref_blob_proof' });
    }
    const reservation = this._reserveBytes(roundId, expectedHash, expectedBytes);
    if (reservation.ok !== true) return reservation;
    let committed = false;
    try {
      const ensured = await this.ensureRepo();
      if (ensured.ok !== true) return ensured;
      const cacheRef = `refs/w2m/cache/${roundId}/${String(refObject.ref).split('/').pop()}`;
      let fetched;
      try {
        fetched = await this._gitWithRetry(['fetch', '--no-tags', this.remote, `+${ref}:${cacheRef}`]);
      } catch (err) {
        const message = `${String(err?.message ?? err)} ${String(err?.stderr ?? '')}`;
        const detail = Number.isSafeInteger(err?.attempts) ? { attempts: err.attempts } : {};
        if (/denied|authentication|permission|unauthorized|forbidden|\b40[13]\b/i.test(message)) {
          return fail('JOINT_CONTENT_FETCH_DENIED', detail);
        }
        return fail('JOINT_CONTENT_REF_MISSING', { message, ...detail });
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
      if (bytes.length !== expectedBytes) {
        return fail('JOINT_CONTENT_HASH_MISMATCH', { field: 'blob_bytes', got: bytes.length, expected: expectedBytes });
      }
      if (sha256(bytes) !== expectedHash) {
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
      const accounting = this._commitBytes(reservation.key);
      if (accounting.ok !== true) return accounting;
      committed = true;
      return {
        ok: true,
        content: parsed,
        bytes: bytes.length,
        content_sha256: expectedHash,
        attempts: fetched.attempts,
      };
    } finally {
      if (!committed) this._releaseBytes(reservation.key);
    }
  }
}
