/**
 * Session-repair compatibility entry point.
 *
 * The codec lives in the util layer so read-only session validation can use it
 * without creating an upward util -> fix dependency. Existing repair imports
 * keep this stable path.
 */
export {
  ZSTD_MAGIC,
  CHECKSUM_OPTIONS,
  hasZstd,
  scanFrames,
  scanFramesFromFile,
  compressFrame,
  decompressFrame,
} from '../util/zstd.mjs';
