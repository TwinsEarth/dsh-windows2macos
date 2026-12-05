/**
 * relay P0 投影：写入磁盘/ledger/报表前的唯一投影点。
 * V5/V6/V7：去 stdout/stderr 头尾、argv→hash、路径→count+hash。
 * V8：报表去 stdout_head，blob_sha256 恒 null。
 * V12：blob 端点统一拒绝。
 */
import { createHash } from 'node:crypto';

const sha256 = (text) => createHash('sha256').update(text, 'utf8').digest('hex');
const CONTENT_FIELDS = ['stdout_head', 'stdout_tail', 'stderr_head', 'stderr_tail', 'command_argv', 'pipeline_hash_material'];
const REF_FIELDS = ['v', 'object_id', 'plan_sha256', 'approval_sha256', 'task_id', 'step_id', 'machine_id', 'kind', 'sink', 'cipher', 'cipher_bytes', 'plain_bytes', 'enc', 'zip', 'created_at', 'hmac'];
const HEX32 = /^[0-9a-f]{32}$/i;
const HEX64 = /^[0-9a-f]{64}$/i;

/**
 * D6: the relay stores an ArtifactRef as a closed metadata object, never a sink path and never
 * stdout text. A malformed ref is dropped rather than stored, so `content_complete=false` is the
 * honest outcome instead of a ref that points somewhere the relay is not allowed to name.
 */
function projectArtifactRef(ref, name, dropped) {
  if (ref === null || typeof ref !== 'object' || Array.isArray(ref)) {
    dropped.push(name + '_invalid');
    return null;
  }
  if (!HEX32.test(String(ref.object_id ?? '')) || !HEX64.test(String(ref?.cipher?.sha256 ?? ''))) {
    dropped.push(name + '_invalid');
    return null;
  }
  // Counts are numeric metadata. New refs carry `cipher_bytes` / `plain_bytes`; legacy persisted
  // refs may still nest them as `cipher.bytes` / `plain.bytes` — read either, project only the new
  // count keys.
  const cipherBytes = ref?.cipher_bytes ?? ref?.cipher?.bytes;
  const plainBytes = ref?.plain_bytes ?? ref?.plain?.bytes;
  if (ref.v !== 1
      || !['dir', 'lan-git', 'ssh'].includes(ref?.sink?.kind)
      || !Number.isInteger(cipherBytes) || cipherBytes < 0
      || !Number.isInteger(plainBytes) || plainBytes < 0
      || typeof ref?.task_id !== 'string' || ref.task_id === ''
      || typeof ref?.kind !== 'string' || ref.kind === '') {
    dropped.push(name + '_invalid');
    return null;
  }
  const out = {};
  for (const key of REF_FIELDS) {
    if (!(key in ref)) continue;
    if (key === 'sink') {
      if (ref.sink !== null && typeof ref.sink === 'object' && typeof ref.sink.kind === 'string') {
        out.sink = { kind: ref.sink.kind };
      }
      continue;
    }
    if (key === 'cipher') {
      if (ref.cipher !== null && typeof ref.cipher === 'object') {
        out.cipher = { sha256: String(ref.cipher.sha256) };
      }
      continue;
    }
    if (key === 'cipher_bytes') {
      out.cipher_bytes = cipherBytes;
      continue;
    }
    if (key === 'plain_bytes') {
      out.plain_bytes = plainBytes;
      continue;
    }
    out[key] = ref[key];
  }
  // Legacy read-back: a ref persisted under the old nested shape still resolves onto the new
  // count keys; the nested `plain` object itself is never projected.
  if (!('cipher_bytes' in out) && Number.isInteger(cipherBytes)) out.cipher_bytes = cipherBytes;
  if (!('plain_bytes' in out) && Number.isInteger(plainBytes)) out.plain_bytes = plainBytes;
  for (const key of Object.keys(ref)) {
    if (!REF_FIELDS.includes(key)) dropped.push(name + '.' + key);
  }
  return out;
}

function projectPaths(list) {
  if (!Array.isArray(list)) return { count: 0, paths_sha256: sha256('') };
  const normalized = list.map((entry) => String(entry).replace(/\\/g, '/')).sort();
  return { count: normalized.length, paths_sha256: sha256(normalized.join('\n')) };
}

/**
 * 投影结果信封（原地副本，不改入参）。
 * @returns {{projected: object, dropped: string[], argv_hash: string|null}}
 */
export function projectResultEnvelope(envelope) {
  if (envelope === null || typeof envelope !== 'object') return { projected: envelope, dropped: [], argv_hash: null };
  const projected = JSON.parse(JSON.stringify(envelope));
  const dropped = [];
  let argvHash = null;
  for (const field of CONTENT_FIELDS) {
    if (field in projected) {
      if (field === 'command_argv') argvHash = sha256(JSON.stringify(projected[field]));
      delete projected[field];
      dropped.push(field);
    }
  }
  if (argvHash !== null) projected.command_argv_sha256 = argvHash;
  for (const refField of ['stdout_ref', 'stderr_ref']) {
    if (!(refField in projected)) continue;
    const cleaned = projectArtifactRef(projected[refField], refField, dropped);
    if (cleaned === null) delete projected[refField];
    else projected[refField] = cleaned;
  }
  if ('blob_sha256' in projected) { projected.blob_sha256 = null; dropped.push('blob_sha256'); }
  if ('output_mode' in projected) { delete projected.output_mode; dropped.push('output_mode'); }
  if (projected.workspace !== null && typeof projected.workspace === 'object') {
    if ('patch_sha256' in projected.workspace) projected.workspace.patch_sha256 = null;
    if ('changed_files' in projected.workspace) {
      projected.workspace.files = projectPaths(projected.workspace.changed_files);
      delete projected.workspace.changed_files;
      dropped.push('workspace.changed_files');
    }
  }
  if ('changed_files' in projected) {
    projected.files = projectPaths(projected.changed_files);
    delete projected.changed_files;
    dropped.push('changed_files');
  }
  // V7：其余本地派生路径字段同样只保留 count + paths_sha256
  for (const field of ['untracked', 'untracked_files', 'diff_numstat', 'renames', 'deleted_files', 'deleted']) {
    if (field in projected) {
      projected[field + '_paths'] = projectPaths(Array.isArray(projected[field]) ? projected[field] : []);
      delete projected[field];
      dropped.push(field);
    }
  }
  // NESTED: pipeline.stages[].command_argv and friends are content too. The top-level sweep above
  // cannot see them, and a real ledger line carries exactly that shape.
  const NESTED_CONTENT = [...CONTENT_FIELDS, 'changed_files'];
  const walk = (value, path) => {
    if (value === null || typeof value !== 'object') return;
    if (Array.isArray(value)) { value.forEach((entry, index) => walk(entry, path + '[' + index + ']')); return; }
    for (const key of Object.keys(value)) {
      const keyPath = path === '' ? key : path + '.' + key;
      if (key === 'stdout_ref' || key === 'stderr_ref') {
        const cleaned = projectArtifactRef(value[key], keyPath, dropped);
        if (cleaned === null) delete value[key];
        else value[key] = cleaned;
        continue;
      }
      if (NESTED_CONTENT.includes(key)) {
        delete value[key];
        dropped.push(keyPath);
        continue;
      }
      walk(value[key], keyPath);
    }
  };
  walk(projected, '');
  return { projected, dropped, argv_hash: argvHash };
}

/** 投影 ledger 行（result.stored 等）：只保留元数据。 */
export function projectLedgerLine(line) {
  let record;
  try { record = JSON.parse(line); } catch { return { changed: false, line }; }
  // Real ledger lines nest the envelope one level down: {type:'result.stored', result:{envelope:{...}}}.
  // Handle that shape first, then the flat result, then a bare envelope record.
  // v2 R8: a legacy task record still carries the command itself. Project it to hash + length,
  // so the scrub can bring old ledgers in line with "persist only metadata".
  if (record?.type === 'task.created' && record.task && typeof record.task === 'object') {
    const task = record.task;
    if (!Array.isArray(task.command_argv)) return { changed: false, line };
    task.command_argv_len = task.command_argv.length;
    delete task.command_argv;
    record.projection = { dropped: ['task.command_argv'], at: new Date().toISOString() };
    return { changed: true, line: JSON.stringify(record) };
  }
  let holder = null;
  if (record?.result && typeof record.result === 'object' && record.result.envelope && typeof record.result.envelope === 'object') holder = { parent: record.result, key: 'envelope' };
  else if (record?.result && typeof record.result === 'object') holder = { parent: record, key: 'result' };
  else if (record?.envelope && typeof record.envelope === 'object') holder = { parent: record, key: 'envelope' };
  if (holder === null) return { changed: false, line };
  const { projected, dropped } = projectResultEnvelope(holder.parent[holder.key]);
  if (dropped.length === 0) return { changed: false, line };
  holder.parent[holder.key] = projected;
  record.projection = { dropped, at: new Date().toISOString() };
  return { changed: true, line: JSON.stringify(record) };
}

/** V8：报表聚合投影。 */
export function stripReportAggregate(aggregate) {
  if (aggregate === null || typeof aggregate !== 'object') return aggregate;
  const out = JSON.parse(JSON.stringify(aggregate));
  const dropped = [];
  const machines = Array.isArray(out.machines) ? out.machines : [];
  for (const machine of machines) {
    if ('stdout_head' in machine) delete machine.stdout_head;
    if ('blob_sha256' in machine) machine.blob_sha256 = null;
    for (const refField of ['stdout_ref', 'stderr_ref']) {
      if (!(refField in machine)) continue;
      const cleaned = projectArtifactRef(machine[refField], refField, dropped);
      if (cleaned === null) delete machine[refField];
      else machine[refField] = cleaned;
    }
  }
  if ('stdout_head' in out) delete out.stdout_head;
  if ('blob_sha256' in out) out.blob_sha256 = null;
  for (const refField of ['stdout_ref', 'stderr_ref']) {
    if (!(refField in out)) continue;
    const cleaned = projectArtifactRef(out[refField], refField, dropped);
    if (cleaned === null) delete out[refField];
    else out[refField] = cleaned;
  }
  return out;
}

/** V12：blob 端点统一拒绝。 */
export function blobRefusal(method) {
  return {
    status: 403,
    body: { ok: false, code: 'DATA_PLANE_REFUSED', detail: { method, reason: 'relay never stores data-plane objects' } },
  };
}
