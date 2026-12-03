/**
 * Minimal ZIP container (stored + deflate), dependency-free.
 *
 * ## Why this exists, and why it is not a second backup engine
 *
 * The `dsh-backup-plugin` tool surface is defined by the BackUP-dsh-plugin contract
 * (`backup_create` / `backup_verify` / `backup_restore` / `backup_import_session_zip` / `backup_status` /
 * `backup_list`), whose archives are self-contained ZIP files a person can copy to another machine. This
 * module is only the container: the archive schema, the session import and the restore plan live in
 * `zip-archive.mjs` and `session-zip.mjs`, and each entry's digest is recorded in the archive's own
 * `manifest.json` rather than trusted from the ZIP headers.
 *
 * ## What it deliberately does not do
 *
 * No Zip64 (an archive over 4 GiB is refused rather than silently truncated), no encryption (the archive
 * is plaintext by contract; a sealed repository is the scheduled engine's `dsh-backup` row, not this
 * surface), and no in-memory assembly of the whole archive: `writeZipFile` writes one entry's compressed
 * bytes at a time to a temp file, so peak memory is the largest entry rather than the whole selection.
 * Entry names are normalised to forward slashes because Windows archivers write backslashes; a name is
 * otherwise kept verbatim and validated by the caller before it is used as a path.
 *
 * The writer is deterministic: every entry is stamped with a fixed DOS time and CRC-32, so packing the
 * same files twice yields the same bytes. That is what lets `backup_verify` recompute the archive's own
 * SHA-256 and have it mean something.
 *
 * Ported from the sibling `BackUP-dsh-plugin` (`lib/zip.mjs`, MIT, same author) so the two plugins agree
 * on the container; the exported surface is unchanged.
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { crc32, deflateRawSync, inflateRawSync } from 'node:zlib';

const EOCD = 0x06054b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;
/** ZIP's non-Zip64 ceiling: every offset, size and the entry count are 32/16-bit fields. */
const MAX_UINT32 = 0xffffffff;
/** `0xffff` in the EOCD entry count is the Zip64 sentinel, so a non-Zip64 archive can hold at most 65534. */
const MAX_ENTRIES = 0xffff;

/** Named refusals, so a caller can report why an archive was not read or written. */
export const ZIP_CODES = Object.freeze({
  NOT_ZIP: 'BACKUP_ZIP_NOT_ZIP',
  ZIP64: 'BACKUP_ZIP64_UNSUPPORTED',
  CORRUPT: 'BACKUP_ZIP_CORRUPT',
  METHOD: 'BACKUP_ZIP_METHOD_UNSUPPORTED',
  TOO_LARGE: 'BACKUP_ZIP_TOO_LARGE',
  CHANGED: 'BACKUP_ZIP_SOURCE_CHANGED',
});

/** A container refusal with a stable code. */
export class ZipError extends Error {
  constructor(code, detail) {
    super(`${code}: ${detail}`);
    this.name = 'ZipError';
    this.code = code;
    this.detail = detail;
  }
}

/** Find the end-of-central-directory record, scanning backwards over the comment allowance. */
function findEocd(buffer) {
  if (buffer.length < 22) throw new ZipError(ZIP_CODES.NOT_ZIP, 'shorter than an end-of-central-directory record');
  const minimum = Math.max(0, buffer.length - 0xffff - 22);
  for (let offset = buffer.length - 22; offset >= minimum; offset -= 1) {
    if (buffer.readUInt32LE(offset) === EOCD) return offset;
  }
  throw new ZipError(ZIP_CODES.NOT_ZIP, 'end-of-central-directory record not found');
}

/** `dir\file` -> `dir/file`; the writer always emits forward slashes. */
export function normalizeZipName(name) {
  return String(name).replace(/\\/g, '/');
}

/**
 * Enumerate central-directory records without decompressing entry data.
 *
 * @param {Buffer} buffer
 * @returns {Array<{name: string, method: number, compressedSize: number, size: number, dataStart: number}>}
 */
export function listZipEntries(buffer) {
  const eocd = findEocd(buffer);
  const count = buffer.readUInt16LE(eocd + 10);
  const centralOffset = buffer.readUInt32LE(eocd + 16);
  if (count === 0xffff || centralOffset === 0xffffffff) {
    throw new ZipError(ZIP_CODES.ZIP64, 'Zip64 archives are not supported');
  }
  if (centralOffset + 46 > buffer.length) throw new ZipError(ZIP_CODES.CORRUPT, 'central directory starts past the file');
  const entries = [];
  let cursor = centralOffset;
  for (let index = 0; index < count; index += 1) {
    if (cursor + 46 > buffer.length || buffer.readUInt32LE(cursor) !== CENTRAL) {
      throw new ZipError(ZIP_CODES.CORRUPT, `bad central header #${index}`);
    }
    const method = buffer.readUInt16LE(cursor + 10);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const size = buffer.readUInt32LE(cursor + 24);
    const nameLength = buffer.readUInt16LE(cursor + 28);
    const extraLength = buffer.readUInt16LE(cursor + 30);
    const commentLength = buffer.readUInt16LE(cursor + 32);
    const localOffset = buffer.readUInt32LE(cursor + 42);
    if (cursor + 46 + nameLength > buffer.length) throw new ZipError(ZIP_CODES.CORRUPT, `bad name length for entry #${index}`);
    const name = normalizeZipName(buffer.subarray(cursor + 46, cursor + 46 + nameLength).toString('utf8'));
    cursor += 46 + nameLength + extraLength + commentLength;
    if (name.endsWith('/')) continue;
    if (localOffset + 30 > buffer.length || buffer.readUInt32LE(localOffset) !== LOCAL) {
      throw new ZipError(ZIP_CODES.CORRUPT, `bad local header for ${name}`);
    }
    const localNameLength = buffer.readUInt16LE(localOffset + 26);
    const localExtraLength = buffer.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    if (dataStart + compressedSize > buffer.length) throw new ZipError(ZIP_CODES.CORRUPT, `entry ${name} runs past the file`);
    entries.push({ name, method, compressedSize, size, dataStart });
  }
  return entries;
}

/** Decompress one entry's data; an unsupported method is a named refusal. */
function readEntryData(buffer, entry) {
  const raw = buffer.subarray(entry.dataStart, entry.dataStart + entry.compressedSize);
  if (entry.method === 0) return Buffer.from(raw);
  if (entry.method === 8) return inflateRawSync(raw);
  throw new ZipError(ZIP_CODES.METHOD, `compression method ${entry.method} for ${entry.name}`);
}

/**
 * Check a decompressed entry against the size its central directory declares.
 *
 * The size is not the archive's integrity check (the manifest's SHA-256 is), but a mismatch means the
 * container itself is inconsistent -- a truncated download, a corrupt central record -- and that must be
 * reported per entry rather than read as valid bytes. A declared size of 0 is accepted: some writers stream
 * with a data descriptor and leave the central field unset, and refusing those would reject valid ZIPs.
 */
function entrySizeProblem(entry, data) {
  return entry.size !== 0 && data.length !== entry.size ? `size mismatch (${data.length} != ${entry.size})` : null;
}

/**
 * Read every entry into memory.
 *
 * A single unreadable entry does not make the whole archive unreadable: it is reported under `skipped`
 * and the caller decides whether that is fatal (restore treats a missing manifest entry as fatal).
 *
 * @param {Buffer} buffer
 * @returns {{entries: Array<{name: string, data: Buffer}>, skipped: Array<{name: string, reason: string}>}}
 */
export function readZip(buffer) {
  const entries = [];
  const skipped = [];
  for (const entry of listZipEntries(buffer)) {
    try {
      const data = readEntryData(buffer, entry);
      const problem = entrySizeProblem(entry, data);
      if (problem !== null) {
        skipped.push({ name: entry.name, reason: problem });
        continue;
      }
      entries.push({ name: entry.name, data });
    } catch (error) {
      skipped.push({ name: entry.name, reason: error instanceof Error ? error.message : String(error) });
    }
  }
  return { entries, skipped };
}

/**
 * Read one entry by name (case-sensitive, forward-slash normalised).
 *
 * @param {Buffer} buffer
 * @param {string} target
 * @returns {Buffer|null}
 */
export function readZipEntry(buffer, target) {
  const wanted = normalizeZipName(target);
  const entry = listZipEntries(buffer).find((candidate) => candidate.name === wanted);
  if (entry === undefined) return null;
  const data = readEntryData(buffer, entry);
  const problem = entrySizeProblem(entry, data);
  if (problem !== null) throw new ZipError(ZIP_CODES.CORRUPT, `${wanted}: ${problem}`);
  return data;
}

/** A byte sink that also computes the archive digest, so a caller need not re-read the file. */
class DigestSink {
  constructor(writeChunk) {
    this.writeChunk = writeChunk;
    this.size = 0;
    this.hash = createHash('sha256');
  }

  write(buffer) {
    if (buffer.length === 0) return;
    this.writeChunk(buffer);
    this.size += buffer.length;
    this.hash.update(buffer);
  }

  digest() {
    return this.hash.digest('hex');
  }
}

/** Describe one entry's bytes without reading a file into memory yet. */
function entrySource(item) {
  if (item !== null && typeof item === 'object' && typeof item.file === 'string') {
    let info;
    try {
      info = fs.lstatSync(item.file);
    } catch (error) {
      if (error?.code === 'ENOENT') {
        throw new ZipError(ZIP_CODES.CHANGED, `entry source disappeared before it was written: ${item.file}`);
      }
      throw error;
    }
    if (!info.isFile() || info.isSymbolicLink()) throw new ZipError(ZIP_CODES.CORRUPT, `entry source is not a regular file: ${item.file}`);
    return { file: item.file, size: info.size };
  }
  const data = item?.data;
  const buffer = Buffer.isBuffer(data) ? data : Buffer.from(String(data ?? ''), 'utf8');
  return { data: buffer, size: buffer.length };
}

/** Read one source file, keeping the distinction between a vanished source and a generic write failure. */
function readSourceFile(file) {
  try {
    return fs.readFileSync(file);
  } catch (error) {
    if (error?.code === 'ENOENT') throw new ZipError(ZIP_CODES.CHANGED, `entry source disappeared before it was written: ${file}`);
    throw error;
  }
}

/**
 * Write every entry to `sink`, then the central directory and EOCD.
 *
 * The write is sequential: one entry's compressed bytes exist at a time. That is what bounds a create's
 * memory by the largest file rather than by the whole project, and it is also why a >4 GiB archive is
 * refused **before** a corrupt 32-bit offset is emitted (this container has no Zip64 support).
 *
 * @param {Array<{name: string, data?: Buffer|string, file?: string}>} entries
 * @param {DigestSink} sink
 * @param {{maxTotalBytes?: number}} [options]
 * @returns {{entries: number, bytes: number}}
 */
function writeEntries(entries, sink, options = {}) {
  if (!Array.isArray(entries)) throw new ZipError(ZIP_CODES.CORRUPT, 'entries must be an array');
  if (entries.length >= MAX_ENTRIES) {
    throw new ZipError(ZIP_CODES.ZIP64, `${entries.length} entries reach the ${MAX_ENTRIES}-entry Zip64 boundary`);
  }
  const maxTotalBytes = Number.isFinite(options.maxTotalBytes) ? options.maxTotalBytes : Number.POSITIVE_INFINITY;
  const names = new Set();
  const centrals = [];
  let offset = 0;
  let uncompressedTotal = 0;
  for (const item of entries) {
    const name = normalizeZipName(item?.name ?? '');
    if (name === '') throw new ZipError(ZIP_CODES.CORRUPT, 'an entry name is empty');
    if (names.has(name)) throw new ZipError(ZIP_CODES.CORRUPT, `duplicate zip entry: ${name}`);
    names.add(name);
    const source = entrySource(item);
    uncompressedTotal += source.size;
    if (uncompressedTotal > maxTotalBytes) {
      throw new ZipError(
        ZIP_CODES.TOO_LARGE,
        `the archive would exceed ${maxTotalBytes} uncompressed bytes at ${name}`,
      );
    }
    const data = source.file === undefined ? source.data : readSourceFile(source.file);
    if (data.length !== source.size) {
      // The file grew or shrank between `stat` and `read`; account for the bytes actually read before the
      // cap is trusted. A caller that supplied a digest also catches this as CHANGED below.
      uncompressedTotal += data.length - source.size;
      if (uncompressedTotal > maxTotalBytes) {
        throw new ZipError(
          ZIP_CODES.TOO_LARGE,
          `the archive would exceed ${maxTotalBytes} uncompressed bytes at ${name}`,
        );
      }
    }
    if (typeof item?.sha256 === 'string') {
      const actual = createHash('sha256').update(data).digest('hex');
      if (actual !== item.sha256) {
        throw new ZipError(ZIP_CODES.CHANGED, `${name} changed between hashing and writing; retry the backup`);
      }
    }
    const nameBytes = Buffer.from(name, 'utf8');
    if (nameBytes.length > 0xffff) {
      throw new ZipError(ZIP_CODES.CORRUPT, `entry name is longer than the 16-bit ZIP name field: ${name.length} characters`);
    }
    const compressed = deflateRawSync(data, { level: 9 });
    if (data.length >= MAX_UINT32 || compressed.length >= MAX_UINT32) {
      throw new ZipError(ZIP_CODES.ZIP64, `${name} reaches the 4 GiB non-Zip64 boundary`);
    }
    const local = Buffer.alloc(30);
    local.writeUInt32LE(LOCAL, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 name
    local.writeUInt16LE(8, 8); // deflate
    local.writeUInt32LE(0, 10); // fixed DOS time: deterministic bytes
    local.writeUInt32LE(crc32(data), 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    const next = offset + local.length + nameBytes.length + compressed.length;
    if (next >= MAX_UINT32) {
      throw new ZipError(ZIP_CODES.ZIP64, `the archive reaches the 4 GiB non-Zip64 boundary at ${name}`);
    }
    sink.write(local);
    sink.write(nameBytes);
    sink.write(compressed);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(CENTRAL, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(0, 12);
    central.writeUInt32LE(crc32(data), 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBytes);
    offset = next;
  }
  const centralStart = offset;
  let centralSize = 0;
  for (const part of centrals) {
    sink.write(part);
    centralSize += part.length;
  }
  if (centralStart + centralSize >= MAX_UINT32) {
    throw new ZipError(ZIP_CODES.ZIP64, 'the central directory reaches the 4 GiB non-Zip64 boundary');
  }
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(EOCD, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(centralStart, 16);
  sink.write(eocd);
  return { entries: entries.length, bytes: sink.size };
}

/**
 * Build a ZIP from `{ name, data }` entries in memory.
 *
 * Kept for callers that already hold the bytes (tests, small fixtures). A backup create uses
 * {@link writeZipFile}, which streams one entry at a time and returns the archive digest.
 *
 * @param {Array<{name: string, data: Buffer|string, file?: string}>} entries
 * @param {{maxTotalBytes?: number}} [options]
 * @returns {Buffer}
 */
export function writeZip(entries, options = {}) {
  const chunks = [];
  const sink = new DigestSink((buffer) => chunks.push(buffer));
  writeEntries(entries, sink, options);
  return Buffer.concat(chunks);
}

/**
 * Write a ZIP to `file` atomically, one entry at a time, and return its size and SHA-256.
 *
 * The temp file is created beside the target and renamed only after `fsync`, so a failed create leaves no
 * archive that `backup_list` would count. The digest is computed as the bytes are written; a caller does not
 * need to read the archive back to report `sha256`.
 *
 * @param {string} file
 * @param {Array<{name: string, data?: Buffer|string, file?: string}>} entries
 * @param {{maxTotalBytes?: number}} [options]
 * @returns {{file: string, size: number, sha256: string, entries: number}}
 */
export function writeZipFile(file, entries, options = {}) {
  const target = path.resolve(file);
  const dir = path.dirname(target);
  const tmp = path.join(
    dir,
    `.${path.basename(target)}.tmp-${process.pid}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
  );
  let fd = null;
  try {
    fs.mkdirSync(dir, { recursive: true });
    fd = fs.openSync(tmp, 'wx', 0o600);
    const sink = new DigestSink((buffer) => {
      let written = 0;
      while (written < buffer.length) {
        written += fs.writeSync(fd, buffer, written, buffer.length - written);
      }
    });
    const result = writeEntries(entries, sink, options);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmp, target);
    return { file: target, size: sink.size, sha256: sink.digest(), entries: result.entries };
  } catch (error) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        /* the write failure is the error worth reporting */
      }
    }
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      /* a leaked temp is visible in the directory; do not hide the real failure */
    }
    throw error;
  }
}
