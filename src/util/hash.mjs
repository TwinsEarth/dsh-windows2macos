import { createHash } from 'node:crypto';

/** Lower-case hex SHA-256 of a buffer. Kept in one place so fix/renumber and the
 *  remaining hash users agree on the digest spelling. */
export function sha256Hex(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}
