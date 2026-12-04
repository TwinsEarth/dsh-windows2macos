/**
 * Offer journal (v2 R8): narrow, short-lived control-plane store for an in-flight task.
 *
 * Red line: the relay never persists command argv / pipeline stages / reduce argv — those are user
 * instruction content. The journal keeps reference metadata only (count, byte length, SHA-256 digest)
 * so a restart can verify a recovered task's command without the relay ever holding the body. The
 * actual command lives on the data plane; the relay stores a reference/digest, not the payload.
 *
 * One 0600 file per task, written before the task is announced, removed when the task settles or is
 * cancelled. It is not an artifact and carries no task output.
 */
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, unlinkSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

const journalDir = (stateDir) => join(stateDir, 'offers');
const journalPath = (stateDir, taskId) => join(journalDir(stateDir), String(taskId).replace(/[^A-Za-z0-9._-]/g, '_') + '.json');

const digest = (value) => createHash('sha256').update(JSON.stringify(value ?? null), 'utf8').digest('hex');
const argvBytes = (argv) => (Array.isArray(argv) ? argv.reduce((n, entry) => n + Buffer.byteLength(String(entry), 'utf8'), 0) : 0);

export function writeOfferJournal(stateDir, taskId, payload) {
  if (typeof stateDir !== 'string' || stateDir === '' || typeof taskId !== 'string' || taskId === '') {
    return { ok: false, code: 'JOURNAL_INPUT_INVALID' };
  }
  const argv = Array.isArray(payload?.argv) ? payload.argv : [];
  const stages = Array.isArray(payload?.stages) ? payload.stages : null;
  const reduceArgv = Array.isArray(payload?.reduce_argv) ? payload.reduce_argv : [];
  mkdirSync(journalDir(stateDir), { recursive: true });
  const path = journalPath(stateDir, taskId);
  const tmp = path + '.tmp-' + process.pid;
  // Metadata only: no argv strings, no stage bodies, no reduce argv survive on disk.
  const text = JSON.stringify({
    v: 2,
    task_id: taskId,
    argv_count: argv.length,
    argv_bytes: argvBytes(argv),
    argv_sha256: digest(argv),
    stages_count: Array.isArray(stages) ? stages.length : 0,
    stages_sha256: Array.isArray(stages) ? digest(stages) : null,
    reduce_argv_count: reduceArgv.length,
    reduce_argv_bytes: argvBytes(reduceArgv),
    reduce_argv_sha256: digest(reduceArgv),
    written_at: new Date().toISOString(),
  });
  const fd = openSync(tmp, 'w', 0o600);
  try {
    writeSync(fd, text);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, path);
  return { ok: true, path };
}

export function readOfferJournal(stateDir, taskId) {
  const path = journalPath(stateDir, taskId);
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    if (parsed?.task_id !== taskId) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function deleteOfferJournal(stateDir, taskId) {
  try { unlinkSync(journalPath(stateDir, taskId)); return true; } catch { return false; }
}

/** Remove journals whose task no longer exists (settled, cancelled, or lost). */
export function pruneOfferJournals(stateDir, liveTaskIds) {
  const dir = journalDir(stateDir);
  if (!existsSync(dir)) return 0;
  const live = liveTaskIds instanceof Set ? liveTaskIds : new Set(liveTaskIds ?? []);
  let removed = 0;
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.json')) continue;
    const taskId = name.slice(0, -5);
    if (live.has(taskId)) continue;
    try { unlinkSync(join(dir, name)); removed += 1; } catch { /* best effort */ }
  }
  return removed;
}
