/**
 * ArtifactRef v1 (S4): the control-plane reference to an artifact that lives in a USER sink.
 *
 * Invariants:
 *   · `object_id` is random (32 hex), never derived from the content;
 *   · the control plane carries no plaintext hash — only `cipher.sha256` and the numeric
 *     counts `cipher_bytes` / `plain_bytes`;
 *   · the control plane carries no sink path: the reader resolves `<object_id>` against its own
 *     local sink configuration. `sink.kind` is the only sink fact that travels;
 *   · a ref is metadata-only (≤ 4 KiB) and its fields are a closed set;
 *   · with a fleet key, `hmac` binds every field (HMAC-SHA-256 over canonical JSON).
 *
 * v3.9.3: the count keys are `cipher_bytes` / `plain_bytes`, not a nested `bytes` key. The bare
 * key `bytes` is a relay forbidden data-plane key; a byte *count* is a number (allowed metadata),
 * so it travels under an explicit count-key name instead of colliding with the forbidden set.
 * Reads accept the legacy nested shape `cipher.bytes` / `plain.bytes` for old persisted refs;
 * writes only emit the new count keys.
 */
import { createHash, createHmac, randomBytes } from 'node:crypto';

export const ARTIFACT_REF_VERSION = 1;
export const MAX_REF_BYTES = 4096;
export const ARTIFACT_KINDS = Object.freeze(['stdout', 'stderr', 'patch', 'commit', 'reduce-input', 'file', 'image', 'artifact', 'blob', 'data_sync']);
const HEX64 = /^[0-9a-f]{64}$/;
const HEX32 = /^[0-9a-f]{32}$/;

const stable = (value) => {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(stable).join(',') + ']';
  return '{' + Object.keys(value).sort().map((key) => JSON.stringify(key) + ':' + stable(value[key])).join(',') + '}';
};

const digest = (value) => createHash('sha256').update(stable(value), 'utf8').digest('hex');

function hmacOf(ref, hmacKey) {
  return createHmac('sha256', hmacKey).update(stable(ref), 'utf8').digest('base64url');
}

/**
 * @param {{objectId?: string, planSha256?: string|null, approvalSha256?: string|null, taskId: string,
 *          stepId?: string|null, machineId: string, kind: string, sinkKind?: 'dir'|'lan-git'|'ssh',
 *          relPath: string, cipherSha256: string, cipherBytes: number, plainBytes: number,
 *          enc?: object, zip?: object, hmacKey?: string}} input
 */
export function createArtifactRef(input) {
  const objectId = typeof input?.objectId === 'string' && input.objectId !== '' ? input.objectId : randomBytes(16).toString('hex');
  if (!HEX32.test(objectId)) return { ok: false, code: 'ARTIFACT_OBJECT_ID_INVALID' };
  if (typeof input?.taskId !== 'string' || input.taskId === '') return { ok: false, code: 'ARTIFACT_TASK_REQUIRED' };
  if (typeof input?.machineId !== 'string' || input.machineId === '') return { ok: false, code: 'ARTIFACT_MACHINE_REQUIRED' };
  if (!ARTIFACT_KINDS.includes(input?.kind)) return { ok: false, code: 'ARTIFACT_KIND_INVALID' };
  if (typeof input?.relPath !== 'string' || input.relPath === '' || input.relPath.includes('..')) return { ok: false, code: 'ARTIFACT_PATH_INVALID' };
  if (!HEX64.test(String(input?.cipherSha256 ?? ''))) return { ok: false, code: 'ARTIFACT_CIPHER_SHA_INVALID' };
  if (!Number.isInteger(input?.cipherBytes) || input.cipherBytes < 0) return { ok: false, code: 'ARTIFACT_CIPHER_BYTES_INVALID' };
  if (!Number.isInteger(input?.plainBytes) || input.plainBytes < 0) return { ok: false, code: 'ARTIFACT_PLAIN_BYTES_INVALID' };
  const ref = {
    v: ARTIFACT_REF_VERSION,
    object_id: objectId,
    plan_sha256: HEX64.test(String(input?.planSha256 ?? '')) ? input.planSha256 : null,
    approval_sha256: HEX64.test(String(input?.approvalSha256 ?? '')) ? input.approvalSha256 : null,
    task_id: input.taskId,
    step_id: typeof input?.stepId === 'string' && input.stepId !== '' ? input.stepId : null,
    machine_id: input.machineId,
    kind: input.kind,
    sink: { kind: input?.sinkKind ?? 'dir' },
    cipher: { sha256: input.cipherSha256 },
    cipher_bytes: input.cipherBytes,
    plain_bytes: input.plainBytes,
    enc: input?.enc ?? null,
    zip: input?.zip ?? null,
    created_at: new Date().toISOString(),
  };
  if (Buffer.byteLength(JSON.stringify(ref), 'utf8') > MAX_REF_BYTES) return { ok: false, code: 'ARTIFACT_REF_TOO_LARGE' };
  if (typeof input?.hmacKey === 'string' && input.hmacKey !== '') ref.hmac = hmacOf(ref, input.hmacKey);
  return { ok: true, ref };
}

/** Verify shape, size, the absence of a plaintext hash or a sink path, and the HMAC when a key is supplied. */
export function verifyArtifactRef(ref, options = {}) {
  if (ref === null || typeof ref !== 'object') return { ok: false, code: 'ARTIFACT_REF_INVALID' };
  if (ref.v !== ARTIFACT_REF_VERSION) return { ok: false, code: 'ARTIFACT_VERSION_UNSUPPORTED' };
  if (Buffer.byteLength(JSON.stringify(ref), 'utf8') > MAX_REF_BYTES) return { ok: false, code: 'ARTIFACT_REF_TOO_LARGE' };
  if (!HEX32.test(String(ref.object_id ?? ''))) return { ok: false, code: 'ARTIFACT_OBJECT_ID_INVALID' };
  if (!HEX64.test(String(ref?.cipher?.sha256 ?? ''))) return { ok: false, code: 'ARTIFACT_CIPHER_SHA_INVALID' };
  if (ref.sink === null || typeof ref.sink !== 'object') return { ok: false, code: 'ARTIFACT_SINK_INVALID' };
  if (typeof ref.sink.kind !== 'string' || !['dir', 'lan-git', 'ssh'].includes(ref.sink.kind)) {
    return { ok: false, code: 'ARTIFACT_SINK_KIND_INVALID' };
  }
  // Counts are numbers (allowed metadata). New refs use `cipher_bytes` / `plain_bytes`; legacy
  // persisted refs may still carry the nested `cipher.bytes` / `plain.bytes`, which we read but
  // never re-emit.
  const cipherBytes = ref?.cipher_bytes ?? ref?.cipher?.bytes;
  const plainBytes = ref?.plain_bytes ?? ref?.plain?.bytes;
  if (!Number.isInteger(cipherBytes) || cipherBytes < 0) return { ok: false, code: 'ARTIFACT_CIPHER_BYTES_INVALID' };
  if (!Number.isInteger(plainBytes) || plainBytes < 0) return { ok: false, code: 'ARTIFACT_PLAIN_BYTES_INVALID' };
  // v3.8.3: the control plane never carries a path. A ref built by an older plugin is refused
  // rather than silently accepted, because accepting it is exactly how a path leaks back in.
  for (const key of ['rel_path', 'path', 'local_path', 'remote_path', 'root', 'dir', 'sink_path']) {
    if (key in ref) return { ok: false, code: 'ARTIFACT_PATH_EXPOSED', detail: { field: key } };
    if (key in ref.sink) return { ok: false, code: 'ARTIFACT_PATH_EXPOSED', detail: { field: 'sink.' + key } };
  }
  if (ref?.plain !== undefined && ref.plain !== null && typeof ref.plain === 'object' && 'sha256' in ref.plain) {
    return { ok: false, code: 'ARTIFACT_PLAINTEXT_HASH_FORBIDDEN' };
  }
  for (const key of ['plain_sha256', 'sha256_plain', 'content_sha256']) {
    if (key in ref) return { ok: false, code: 'ARTIFACT_PLAINTEXT_HASH_FORBIDDEN' };
  }
  if (typeof options.hmacKey === 'string' && options.hmacKey !== '') {
    if (typeof ref.hmac !== 'string') return { ok: false, code: 'ARTIFACT_HMAC_MISSING' };
    const { hmac: _ignored, ...body } = ref;
    const expected = hmacOf(body, options.hmacKey);
    if (expected !== ref.hmac) return { ok: false, code: 'ARTIFACT_HMAC_INVALID' };
  }
  return { ok: true, digest: digest(ref) };
}
