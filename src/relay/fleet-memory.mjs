/**
 * Shared fleet memory: an append-only record log with compare-and-swap.
 *
 * ## What this is for
 *
 * The fleet memory was read/publish only. Two machines writing meant last-writer-wins over a whole document, so a record
 * added by one could vanish because the other had an older copy. Here the unit of change is a RECORD and the guard is a
 * revision number: a writer says which revision it saw, and a stale one is refused with the current revision and a diff
 * summary instead of being applied on top of something it never read.
 *
 * ## Digest-only red line (design §3.4)
 *
 * The relay never stores record plaintext. Each stored record carries a SHA-256 digest the client computed over its local
 * row; the relay does not receive, compute, retain, or echo the source text. Records arrive either as a 64-char lowercase
 * hex digest string, or as an object `{ digest, source_bytes?, label? }`. Anything carrying plaintext keys (text/content/
 * body), a non-digest string, or an oversized label is refused before it enters the in-memory map.
 *
 * ## Refusals are values
 *
 * `REVISION_CONFLICT` is a normal answer, not an error: the caller re-reads, decides, and retries. Automatic retry is
 * deliberately NOT implemented here -- retrying in the transport would turn a visible conflict into a silent overwrite.
 */
export class FleetMemoryConflict extends Error {}

/** All memory refusal/result codes, exported for the route layer to map onto HTTP statuses. */
export const FLEET_MEMORY_CODE = Object.freeze({
  BAD_DOC: 'BAD_DOC',
  BAD_AUTHOR: 'BAD_AUTHOR',
  NO_RECORDS: 'NO_RECORDS',
  BAD_RECORD: 'BAD_RECORD',
  BAD_RECORD_DIGEST: 'BAD_RECORD_DIGEST',
  PLAINTEXT_FORBIDDEN: 'PLAINTEXT_FORBIDDEN',
  RECORD_LABEL_TOO_LONG: 'RECORD_LABEL_TOO_LONG',
  REVISION_CONFLICT: 'REVISION_CONFLICT',
  MEMORY_FULL: 'MEMORY_FULL',
});

const DIGEST_RE = /^[0-9a-f]{64}$/;
/** A digest is fixed 64 hex chars; any incoming string longer than this is treated as plaintext, not a digest. */
const MAX_PLAINTEXT_STRING_CHARS = 128;
/** Optional metadata label: at most 128 Unicode code points, never record plaintext. */
const MAX_LABEL_CHARS = 128;
/** Incoming object keys that would smuggle plaintext past the digest-only contract. */
const PLAINTEXT_KEYS = Object.freeze(['text', 'content', 'body']);

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function codePointCount(value) {
  return Array.from(value).length;
}

/**
 * Validate one incoming record element and split it into a storable digest record or a refusal code.
 *
 * @returns {{empty?: true, code?: string, record?: object}}
 */
function normalizeRecord(element) {
  if (typeof element === 'string') {
    const trimmed = element.trim();
    if (trimmed === '') return { empty: true };
    if (trimmed.length > MAX_PLAINTEXT_STRING_CHARS) return { code: FLEET_MEMORY_CODE.PLAINTEXT_FORBIDDEN };
    if (!DIGEST_RE.test(trimmed)) return { code: FLEET_MEMORY_CODE.BAD_RECORD_DIGEST };
    return { record: { digest: trimmed, source_bytes: 0 } };
  }

  if (!isObject(element)) return { code: FLEET_MEMORY_CODE.BAD_RECORD };
  if (PLAINTEXT_KEYS.some((key) => Object.prototype.hasOwnProperty.call(element, key))) {
    return { code: FLEET_MEMORY_CODE.PLAINTEXT_FORBIDDEN };
  }
  if (typeof element.digest !== 'string' || !DIGEST_RE.test(element.digest)) {
    return { code: FLEET_MEMORY_CODE.BAD_RECORD_DIGEST };
  }

  let sourceBytes = 0;
  if (element.source_bytes !== undefined) {
    if (!Number.isInteger(element.source_bytes) || element.source_bytes < 0) {
      return { code: FLEET_MEMORY_CODE.BAD_RECORD_DIGEST };
    }
    sourceBytes = element.source_bytes;
  }

  let label;
  if (element.label !== undefined) {
    if (typeof element.label !== 'string') return { code: FLEET_MEMORY_CODE.BAD_RECORD };
    if (codePointCount(element.label) > MAX_LABEL_CHARS) {
      return { code: FLEET_MEMORY_CODE.RECORD_LABEL_TOO_LONG };
    }
    label = element.label;
  }

  return {
    record: {
      digest: element.digest,
      source_bytes: sourceBytes,
      ...(label === undefined ? {} : { label }),
    },
  };
}

/**
 * @param {{now?: () => number, maxRecords?: number}} [options]
 */
export function createFleetMemory(options = {}) {
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const maxRecords = Number.isInteger(options.maxRecords) && options.maxRecords > 0 ? options.maxRecords : 10_000;
  /** doc -> { revision, records: [{ at_ms, author_machine_id, digest, digest_algorithm, source_bytes, label? }] } */
  const docs = new Map();

  const stateOf = (doc) => docs.get(doc) ?? { revision: 0, records: [] };

  /**
   * @param {string} doc
   * @returns {{ok: true, revision: number, records: object[], count: number}}
   */
  function get(doc) {
    const state = stateOf(doc);
    return { ok: true, revision: state.revision, records: state.records.map((r) => ({ ...r })), count: state.records.length };
  }

  /**
   * Append records, guarded by the revision the caller saw.
   *
   * @param {{doc: string, if_revision?: number|null, author_machine_id: string,
   *          records: Array<string | { digest: string, source_bytes?: number, label?: string }>}} input
   * @returns {{ok: true, revision: number, appended: number} |
   *           {ok: false, code: string, detail?: object}}
   */
  function append(input) {
    const doc = typeof input?.doc === 'string' && input.doc.trim() !== '' ? input.doc.trim() : null;
    if (doc === null) return { ok: false, code: FLEET_MEMORY_CODE.BAD_DOC };
    const author = typeof input?.author_machine_id === 'string' && input.author_machine_id !== '' ? input.author_machine_id : null;
    if (author === null) return { ok: false, code: FLEET_MEMORY_CODE.BAD_AUTHOR };
    const incoming = Array.isArray(input?.records) ? input.records : null;
    if (incoming === null) return { ok: false, code: FLEET_MEMORY_CODE.NO_RECORDS };

    const parsed = [];
    for (const element of incoming) {
      const norm = normalizeRecord(element);
      if (norm.empty) continue;
      if (norm.code) return { ok: false, code: norm.code };
      parsed.push(norm.record);
    }
    if (parsed.length === 0) return { ok: false, code: FLEET_MEMORY_CODE.NO_RECORDS };

    const state = stateOf(doc);
    const seen = Number.isInteger(input?.if_revision) ? input.if_revision : null;
    if (seen !== null && seen !== state.revision) {
      // The diff is what the caller needs to decide: how far ahead the document is, and what it has not read yet.
      // The sample carries digests only -- never plaintext fragments.
      const missing = state.records.slice(Math.max(0, seen < 0 ? 0 : seen));
      return {
        ok: false,
        code: FLEET_MEMORY_CODE.REVISION_CONFLICT,
        detail: {
          if_revision: seen,
          revision: state.revision,
          behind_by: state.revision - seen,
          unread_records: missing.length,
          sample: missing.slice(0, 3).map((r) => ({ author: r.author_machine_id, digest: r.digest })),
        },
      };
    }
    if (state.records.length + parsed.length > maxRecords) {
      return { ok: false, code: FLEET_MEMORY_CODE.MEMORY_FULL, detail: { count: state.records.length, maxRecords } };
    }

    const at = now();
    const added = parsed.map((record) => ({
      at_ms: at,
      author_machine_id: author,
      digest_algorithm: 'sha256',
      ...record,
    }));
    const next = { revision: state.revision + 1, records: [...state.records, ...added] };
    docs.set(doc, next);
    return { ok: true, revision: next.revision, appended: added.length };
  }

  return { get, append, _docs: docs };
}
