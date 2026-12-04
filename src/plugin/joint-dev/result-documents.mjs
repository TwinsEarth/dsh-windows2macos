/**
 * Resolve stdout ArtifactRefs produced by a real execution into document text.
 *
 * This is the bridge between the execution chain and the whole-document blend: the ref is
 * metadata, the bytes live in the configured dir sink, and the body is accepted only when its
 * sha256 and byte count match the ref. A missing object, an encrypted/zipped object or any
 * mismatch is a refusal, never a silent empty document.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

const OBJECT_ID = /^[0-9a-f]{32,64}$/;
const sha256 = (buffer) => createHash('sha256').update(buffer).digest('hex');

export function materializeStdoutRef(ref, { sinkRoot, maxBytes = 1_048_576 } = {}) {
  if (typeof sinkRoot !== 'string' || sinkRoot === '') return { ok: false, code: 'SINK_ROOT_REQUIRED' };
  if (ref === null || typeof ref !== 'object') return { ok: false, code: 'ARTIFACT_REF_REQUIRED' };
  if (ref.kind !== 'stdout')
    return { ok: false, code: 'ARTIFACT_KIND_MISMATCH', detail: { kind: ref.kind ?? null } };
  if (ref.sink?.kind !== 'dir')
    return { ok: false, code: 'ARTIFACT_SINK_UNSUPPORTED', detail: { sink: ref.sink?.kind ?? null } };
  if (ref.enc !== null && ref.enc !== undefined) return { ok: false, code: 'ARTIFACT_ENCRYPTED_UNSUPPORTED' };
  if (ref.zip !== null && ref.zip !== undefined) return { ok: false, code: 'ARTIFACT_ZIPPED_UNSUPPORTED' };
  if (typeof ref.object_id !== 'string' || !OBJECT_ID.test(ref.object_id))
    return { ok: false, code: 'ARTIFACT_OBJECT_ID_INVALID' };
  const expectedSha = ref.cipher?.sha256;
  const expectedBytes = ref.cipher_bytes ?? ref.cipher?.bytes;
  if (typeof expectedSha !== 'string' || !/^[a-f0-9]{64}$/i.test(expectedSha))
    return { ok: false, code: 'ARTIFACT_REF_SHA_INVALID' };
  if (!Number.isFinite(expectedBytes) || expectedBytes < 0)
    return { ok: false, code: 'ARTIFACT_REF_BYTES_INVALID' };
  if (expectedBytes > maxBytes)
    return { ok: false, code: 'ARTIFACT_TOO_LARGE', detail: { bytes: expectedBytes, max: maxBytes } };
  const path = join(sinkRoot, ref.object_id + '.json');
  if (!existsSync(path))
    return { ok: false, code: 'ARTIFACT_OBJECT_NOT_FOUND', detail: { path: ref.object_id + '.json' } };
  // Refuse from metadata before readFileSync: a ref that under-reports its size must not turn into
  // an unbounded allocation. The length is checked again after the read for the TOCTOU window.
  let stat;
  try {
    stat = statSync(path);
  } catch {
    return { ok: false, code: 'ARTIFACT_OBJECT_UNREADABLE', detail: { path: ref.object_id + '.json' } };
  }
  if (!stat.isFile())
    return { ok: false, code: 'ARTIFACT_OBJECT_NOT_REGULAR', detail: { path: ref.object_id + '.json' } };
  if (stat.size > maxBytes)
    return { ok: false, code: 'ARTIFACT_TOO_LARGE', detail: { bytes: stat.size, max: maxBytes } };
  if (stat.size !== expectedBytes)
    return {
      ok: false,
      code: 'ARTIFACT_BYTES_MISMATCH',
      detail: { expected: expectedBytes, actual: stat.size },
    };
  let bytes;
  try {
    bytes = readFileSync(path);
  } catch {
    return { ok: false, code: 'ARTIFACT_OBJECT_UNREADABLE', detail: { path: ref.object_id + '.json' } };
  }
  if (bytes.length !== expectedBytes)
    return {
      ok: false,
      code: 'ARTIFACT_BYTES_MISMATCH',
      detail: { expected: expectedBytes, actual: bytes.length },
    };
  const actualSha = sha256(bytes);
  if (actualSha !== expectedSha.toLowerCase())
    return { ok: false, code: 'ARTIFACT_SHA_MISMATCH', detail: { expected: expectedSha, actual: actualSha } };
  return {
    ok: true,
    object_id: ref.object_id,
    sha256: actualSha,
    bytes: bytes.length,
    text: bytes.toString('utf8'),
  };
}

export function materializeStdoutResults({ results, sinkRoot } = {}) {
  if (!Array.isArray(results) || results.length === 0) return { ok: false, code: 'RESULTS_REQUIRED' };
  const documents = [];
  for (const [index, result] of results.entries()) {
    const materialized = materializeStdoutRef(result?.stdout_ref ?? null, { sinkRoot });
    if (materialized.ok !== true) {
      return {
        ok: false,
        code: materialized.code,
        detail: { index, machine_id: result?.machine_id ?? null, ...materialized.detail },
      };
    }
    documents.push({
      id:
        typeof result?.id === 'string' && result.id !== ''
          ? result.id
          : (result?.machine_id ?? `doc-${index + 1}`),
      machine_id: result?.machine_id ?? null,
      task_id: result?.task_id ?? null,
      ref: result.stdout_ref,
      sha256: materialized.sha256,
      bytes: materialized.bytes,
      text: materialized.text,
    });
  }
  return { ok: true, documents };
}
