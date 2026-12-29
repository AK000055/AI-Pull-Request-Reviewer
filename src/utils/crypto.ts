import { createHash, timingSafeEqual } from 'node:crypto';

/**
 * Computes a lowercase hex SHA-256 digest for deterministic fingerprints and keys.
 */
export function sha256Hex(input: string | Buffer): string {
  return createHash('sha256').update(input).digest('hex');
}

/**
 * Constant-time string comparison safe against timing side-channels when lengths match.
 */
export function timingSafeEqualUtf8(left: string, right: string): boolean {
  const leftBuf = Buffer.from(left, 'utf8');
  const rightBuf = Buffer.from(right, 'utf8');
  if (leftBuf.length !== rightBuf.length) {
    return false;
  }
  return timingSafeEqual(leftBuf, rightBuf);
}
