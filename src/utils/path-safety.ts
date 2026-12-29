import { ValidationError } from './errors.js';

export const MAX_REPO_PATH_LENGTH = 512;
const WINDOWS_DRIVE_REGEX = /^[a-zA-Z]:/;
const ENCODED_TRAVERSAL_REGEX = /%2e|%2f|%5c/i;
const UNICODE_SPOOF_CHARS_REGEX = /[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/;

function hasControlCharacters(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

/**
 * Validates and normalizes untrusted repository-relative file paths into canonical POSIX form
 * without ever resolving against or touching the local host filesystem.
 */
export function normalizeRepoRelativePath(rawPath: string): string {
  if (typeof rawPath !== 'string' || rawPath.length === 0) {
    throw new ValidationError('Repository file path must be a non-empty string');
  }

  if (rawPath.length > MAX_REPO_PATH_LENGTH) {
    throw new ValidationError(
      `Repository file path exceeds maximum length of ${String(MAX_REPO_PATH_LENGTH)} characters`,
    );
  }

  if (hasControlCharacters(rawPath) || UNICODE_SPOOF_CHARS_REGEX.test(rawPath)) {
    throw new ValidationError(
      'Repository file path contains unsafe control characters, BIDI overrides, or null byte',
    );
  }

  if (rawPath.startsWith('/') || rawPath.startsWith('\\') || WINDOWS_DRIVE_REGEX.test(rawPath)) {
    throw new ValidationError(
      'Repository file path must be relative, never absolute or drive-qualified',
    );
  }

  if (ENCODED_TRAVERSAL_REGEX.test(rawPath)) {
    throw new ValidationError(
      'Repository file path must not contain percent-encoded dot or slash sequences',
    );
  }

  const normalizedSlashes = rawPath.replace(/\\/g, '/');
  if (normalizedSlashes.endsWith('/')) {
    throw new ValidationError('Repository file path must reference a file, not a directory');
  }

  const segments = normalizedSlashes.split('/');
  for (const segment of segments) {
    if (segment.length === 0 || segment === '.' || segment === '..') {
      throw new ValidationError('Repository file path contains invalid or traversal segment');
    }
  }

  return segments.join('/');
}

/**
 * Non-throwing wrapper returning null if a repository path fails lexical safety checks.
 */
export function tryNormalizeRepoRelativePath(rawPath: string): string | null {
  try {
    return normalizeRepoRelativePath(rawPath);
  } catch {
    return null;
  }
}

/**
 * Confirms an untrusted path is lexically safe AND explicitly present in the retrieved PR manifest.
 */
export function assertSafeManifestPath(
  rawPath: string,
  manifestPaths: ReadonlySet<string>,
): string {
  const normalized = normalizeRepoRelativePath(rawPath);
  if (!manifestPaths.has(normalized)) {
    throw new ValidationError(
      `File path "${normalized}" is not present in the PR changed-files manifest`,
    );
  }
  return normalized;
}
