/**
 * Zstandard frame primitives (RFC 8878) for the session artifact container.
 *
 * A DSH session log is a sequence of independent, checksummed Zstandard frames:
 * one durable event per frame in the format these tools read. This module walks
 * that container and compresses/decompresses exactly one frame at a time, so a
 * repair appends a new frame instead of rewriting the log.
 *
 * Ported from `dsh-fix-attachments` (MIT, Copyright (c) 2026 xuzhunzhi), whose
 * implementation was written from the specification. Kept dependency-free on
 * purpose: the rest of this package has no runtime dependencies. Node >= 22.15
 * uses the built-in zstd API; older supported Nodes can still write and read
 * standards-compliant raw/RLE frames through the portable path below.
 */

import fs from 'node:fs';
import zlib from 'node:zlib';

export const ZSTD_MAGIC = 0xfd2fb528; // little-endian on disk
export const CHECKSUM_OPTIONS = {
  params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 },
};

/** Whether this Node exposes the synchronous Zstandard API. */
export function hasZstd() {
  return typeof zlib.zstdCompressSync === 'function' && typeof zlib.zstdDecompressSync === 'function';
}

/**
 * Walk the container and return the byte range of every complete frame.
 *
 * A trailing partial frame is reported as `tornStart` instead of throwing: a
 * crash during append can leave one, and callers must not treat it as
 * corruption of the frames that came before. A reserved bit or block type is
 * a real format error and still throws.
 *
 * @param {Buffer} buf
 * @param {number} [maxFrames]
 * @returns {{frames: Array<{start: number, end: number, hasChecksum: boolean}>, tornStart?: number}}
 */
export function scanFrames(buf, maxFrames = Number.POSITIVE_INFINITY) {
  return scanFramesWith(
    {
      length: buf.length,
      readUInt32LE: (offset) => buf.readUInt32LE(offset),
      readUInt8: (offset) => buf.readUInt8(offset),
      readUIntLE: (offset, bytes) => buf.readUIntLE(offset, bytes),
    },
    maxFrames,
  );
}

/**
 * The frame walker over any random-access byte source.
 *
 * `scanFrames` (a Buffer) and `scanFramesFromFile` (a file descriptor) are the same implementation: the walk reads
 * only frame/block **headers**, never payload bytes, so walking a 118 MB log costs kilobytes of reads. That is what
 * lets the streaming store path check for a torn tail without holding the file (v3.5.1).
 *
 * @param {{length: number, readUInt32LE: (offset: number) => number,
 *   readUInt8: (offset: number) => number, readUIntLE: (offset: number, bytes: number) => number}} reader
 * @param {number} [maxFrames]
 * @returns {{frames: Array<{start: number, end: number, hasChecksum: boolean}>, tornStart?: number}}
 */
function scanFramesWith(reader, maxFrames = Number.POSITIVE_INFINITY) {
  const length = reader.length;
  const frames = [];
  let offset = 0;
  while (offset < length) {
    const start = offset;
    if (length - offset < 4) return { frames, tornStart: start };
    if (reader.readUInt32LE(offset) !== ZSTD_MAGIC) {
      throw new Error(`invalid frame magic at byte ${offset}`);
    }
    offset += 4;
    if (offset === length) return { frames, tornStart: start };

    const descriptor = reader.readUInt8(offset);
    offset += 1;
    if ((descriptor & 24) !== 0) {
      throw new Error(`reserved frame-header bit set at byte ${offset - 1}`);
    }
    const contentSizeFlag = descriptor >>> 6;
    const singleSegment = (descriptor & 32) !== 0;
    const hasChecksum = (descriptor & 4) !== 0;
    const dictionaryFlag = descriptor & 3;
    const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag;
    const contentSizeBytes = contentSizeFlag === 0
      ? (singleSegment ? 1 : 0)
      : 1 << contentSizeFlag;

    const rest = (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes;
    if (length - offset < rest) return { frames, tornStart: start };
    offset += rest;

    for (;;) {
      if (length - offset < 3) return { frames, tornStart: start };
      const blockHeader = reader.readUIntLE(offset, 3);
      offset += 3;
      const lastBlock = (blockHeader & 1) !== 0;
      const blockType = (blockHeader >>> 1) & 3;
      const blockSize = blockHeader >>> 3;
      if (blockType === 3) {
        throw new Error(`reserved block type at byte ${offset - 3}`);
      }
      const payloadBytes = blockType === 1 ? 1 : blockSize;
      if (length - offset < payloadBytes) return { frames, tornStart: start };
      offset += payloadBytes;
      if (lastBlock) break;
    }
    if (hasChecksum) {
      if (length - offset < 4) return { frames, tornStart: start };
      offset += 4;
    }
    frames.push({ start, end: offset, hasChecksum });
    if (frames.length === maxFrames) return { frames };
  }
  return { frames };
}

/**
 * Walk the frames of a file on disk without reading the file's payload into memory.
 *
 * A 256 KiB positional window backs the header reads; frame payloads are skipped by size. Peak memory is the
 * window, not the file. Throws the same format errors as {@link scanFrames} and reports a trailing partial frame
 * as `tornStart`.
 *
 * @param {string} file
 * @param {{windowBytes?: number}} [options]
 * @returns {{frames: Array<{start: number, end: number, hasChecksum: boolean}>, tornStart?: number, file_bytes: number}}
 */
export function scanFramesFromFile(file, options = {}) {
  const windowBytes = Number.isSafeInteger(options.windowBytes) && options.windowBytes >= 4096
    ? options.windowBytes
    : 256 * 1024;
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    let windowStart = -1;
    let window = null;
    /** Make sure [pos, pos+need) is inside the cached window; refill on a miss. */
    const ensure = (pos, need) => {
      if (window !== null && pos >= windowStart && pos + need <= windowStart + window.length) return true;
      const length = Math.min(windowBytes, size - pos);
      if (length < need) return false;
      const buffer = Buffer.allocUnsafe(length);
      const read = fs.readSync(fd, buffer, 0, length, pos);
      window = read === length ? buffer : buffer.subarray(0, read);
      windowStart = pos;
      return window.length >= need;
    };
    const reader = {
      length: size,
      readUInt32LE(pos) {
        if (!ensure(pos, 4)) throw new Error(`short read at byte ${pos}`);
        return window.readUInt32LE(pos - windowStart);
      },
      readUInt8(pos) {
        if (!ensure(pos, 1)) throw new Error(`short read at byte ${pos}`);
        return window.readUInt8(pos - windowStart);
      },
      readUIntLE(pos, bytes) {
        if (!ensure(pos, bytes)) throw new Error(`short read at byte ${pos}`);
        return window.readUIntLE(pos - windowStart, bytes);
      },
    };
    const walked = scanFramesWith(reader);
    return { ...walked, file_bytes: size };
  } finally {
    fs.closeSync(fd);
  }
}

const MASK64 = (1n << 64n) - 1n;
const XXH_PRIME_1 = 0x9e3779b185ebca87n;
const XXH_PRIME_2 = 0xc2b2ae3d27d4eb4fn;
const XXH_PRIME_3 = 0x165667b19e3779f9n;
const XXH_PRIME_4 = 0x85ebca77c2b2ae63n;
const XXH_PRIME_5 = 0x27d4eb2f165667c5n;

/** Rotate one unsigned 64-bit integer left. */
function rotate64(value, bits) {
  return ((value << BigInt(bits)) | (value >> BigInt(64 - bits))) & MASK64;
}

/** One XXH64 accumulation round (RFC 8878 uses XXH64 for the frame checksum). */
function xxhRound(accumulator, lane) {
  return (rotate64((accumulator + lane * XXH_PRIME_2) & MASK64, 31) * XXH_PRIME_1) & MASK64;
}

/** Fold one accumulator into the XXH64 root hash. */
function xxhMerge(hash, accumulator) {
  return ((hash ^ xxhRound(0n, accumulator)) * XXH_PRIME_1 + XXH_PRIME_4) & MASK64;
}

/** Dependency-free XXH64, used only when Node has no native zstd implementation. */
function xxhash64(buffer) {
  const length = buffer.length;
  let offset = 0;
  let hash;
  if (length >= 32) {
    let v1 = (XXH_PRIME_1 + XXH_PRIME_2) & MASK64;
    let v2 = XXH_PRIME_2;
    let v3 = 0n;
    let v4 = (-XXH_PRIME_1) & MASK64;
    while (offset <= length - 32) {
      v1 = xxhRound(v1, buffer.readBigUInt64LE(offset));
      v2 = xxhRound(v2, buffer.readBigUInt64LE(offset + 8));
      v3 = xxhRound(v3, buffer.readBigUInt64LE(offset + 16));
      v4 = xxhRound(v4, buffer.readBigUInt64LE(offset + 24));
      offset += 32;
    }
    hash = (rotate64(v1, 1) + rotate64(v2, 7) + rotate64(v3, 12) + rotate64(v4, 18)) & MASK64;
    hash = xxhMerge(hash, v1);
    hash = xxhMerge(hash, v2);
    hash = xxhMerge(hash, v3);
    hash = xxhMerge(hash, v4);
  } else {
    hash = XXH_PRIME_5;
  }
  hash = (hash + BigInt(length)) & MASK64;
  while (offset <= length - 8) {
    hash = (rotate64(hash ^ xxhRound(0n, buffer.readBigUInt64LE(offset)), 27) * XXH_PRIME_1 + XXH_PRIME_4) & MASK64;
    offset += 8;
  }
  if (offset <= length - 4) {
    hash = (hash ^ BigInt(buffer.readUInt32LE(offset)) * XXH_PRIME_1) & MASK64;
    hash = (rotate64(hash, 23) * XXH_PRIME_2 + XXH_PRIME_3) & MASK64;
    offset += 4;
  }
  while (offset < length) {
    hash = (rotate64((hash ^ BigInt(buffer[offset]) * XXH_PRIME_5) & MASK64, 11) * XXH_PRIME_1) & MASK64;
    offset += 1;
  }
  hash ^= hash >> 33n;
  hash = (hash * XXH_PRIME_2) & MASK64;
  hash ^= hash >> 29n;
  hash = (hash * XXH_PRIME_3) & MASK64;
  return (hash ^ (hash >> 32n)) & MASK64;
}

/**
 * Encode a checksummed frame with raw blocks. This is intentionally a portability
 * fallback, not a compressor: every Node with native zstd keeps using it, while
 * Node 20 can exchange these frames with any RFC 8878 decoder.
 */
function compressRawFrame(payload) {
  const wideSize = payload.length > 0xffffffff;
  const descriptor = (wideSize ? 0xc0 : 0x80) | 0x20 | 0x04;
  const header = Buffer.alloc(wideSize ? 13 : 9);
  header.writeUInt32LE(ZSTD_MAGIC, 0);
  header.writeUInt8(descriptor, 4);
  if (wideSize) header.writeBigUInt64LE(BigInt(payload.length), 5);
  else header.writeUInt32LE(payload.length, 5);

  const parts = [header];
  let offset = 0;
  do {
    const size = Math.min(128 * 1024, payload.length - offset);
    const last = offset + size === payload.length;
    const blockHeader = Buffer.alloc(3);
    blockHeader.writeUIntLE((size << 3) | (last ? 1 : 0), 0, 3);
    parts.push(blockHeader, payload.subarray(offset, offset + size));
    offset += size;
  } while (offset < payload.length);
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32LE(Number(xxhash64(payload) & 0xffffffffn), 0);
  parts.push(checksum);
  return Buffer.concat(parts);
}

/** Decode the raw/RLE subset emitted by {@link compressRawFrame}. */
function decompressRawFrame(slice) {
  let offset = 0;
  const take = (size) => {
    if (!Number.isSafeInteger(size) || size < 0 || offset + size > slice.length) {
      throw new Error('truncated zstd frame');
    }
    const start = offset;
    offset += size;
    return start;
  };
  if (slice.length < 4 || slice.readUInt32LE(take(4)) !== ZSTD_MAGIC) {
    throw new Error('invalid frame magic');
  }
  const descriptor = slice.readUInt8(take(1));
  if ((descriptor & 24) !== 0) throw new Error('reserved frame-header bit set');
  const sizeFlag = descriptor >>> 6;
  const singleSegment = (descriptor & 32) !== 0;
  const hasChecksum = (descriptor & 4) !== 0;
  const dictionaryFlag = descriptor & 3;
  const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag;
  if (dictionaryBytes !== 0) throw new Error('zstd dictionaries require the native zstd API');
  if (!singleSegment) take(1); // Window descriptor; raw blocks do not use the window.
  const contentSizeBytes = sizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << sizeFlag;
  let expectedSize = null;
  if (contentSizeBytes === 8) expectedSize = Number(slice.readBigUInt64LE(take(8)));
  else if (contentSizeBytes > 0) expectedSize = slice.readUIntLE(take(contentSizeBytes), contentSizeBytes);
  if (sizeFlag === 1) expectedSize += 256;

  const chunks = [];
  let decodedBytes = 0;
  for (;;) {
    const blockHeader = slice.readUIntLE(take(3), 3);
    const lastBlock = (blockHeader & 1) !== 0;
    const blockType = (blockHeader >>> 1) & 3;
    const blockSize = blockHeader >>> 3;
    if (blockType === 0) {
      chunks.push(slice.subarray(take(blockSize), offset));
    } else if (blockType === 1) {
      chunks.push(Buffer.alloc(blockSize, slice.readUInt8(take(1))));
    } else if (blockType === 2) {
      throw new Error('compressed zstd blocks require the native zstd API (Node >= 22.15)');
    } else {
      throw new Error('reserved zstd block type');
    }
    decodedBytes += blockSize;
    if (!Number.isSafeInteger(decodedBytes)) throw new Error('zstd frame is too large');
    if (lastBlock) break;
  }
  const output = Buffer.concat(chunks, decodedBytes);
  if (expectedSize !== null && output.length !== expectedSize) {
    throw new Error('zstd frame content size mismatch');
  }
  if (hasChecksum) {
    const expected = slice.readUInt32LE(take(4));
    const actual = Number(xxhash64(output) & 0xffffffffn);
    if (actual !== expected) throw new Error('zstd frame checksum mismatch');
  }
  if (offset !== slice.length) throw new Error('trailing bytes after zstd frame');
  return output;
}

/**
 * Compress one independently decodable, checksummed frame.
 *
 * The round trip is verified here rather than trusted: the bytes this returns
 * are appended to a user's durable session log, and a silent compressor defect
 * would corrupt it one frame later.
 *
 * @param {Buffer} payload
 * @returns {Buffer}
 */
export function compressFrame(payload) {
  const frame = hasZstd() ? zlib.zstdCompressSync(payload, CHECKSUM_OPTIONS) : compressRawFrame(payload);
  if (frame.readUInt32LE(0) !== ZSTD_MAGIC) throw new Error('compressed frame has wrong magic');
  if ((frame.readUInt8(4) & 4) === 0) throw new Error('compressed frame lacks the checksum flag');
  const back = (hasZstd() ? zlib.zstdDecompressSync(frame) : decompressRawFrame(frame)).toString('utf8');
  if (back !== payload.toString('utf8')) throw new Error('compressed frame failed roundtrip');
  return frame;
}

/**
 * Decompress exactly one complete frame, validating its checksum.
 *
 * @param {Buffer} slice
 * @returns {string}
 */
export function decompressFrame(slice) {
  return (hasZstd() ? zlib.zstdDecompressSync(slice) : decompressRawFrame(slice)).toString('utf8');
}
