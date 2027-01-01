import fs from 'node:fs';
import path from 'node:path';
import { ValidationError } from '../utils/errors.js';

const PROTECTED_SOURCE_EXTENSIONS = new Set([
  '.js',
  '.jsx',
  '.ts',
  '.tsx',
  '.mjs',
  '.cjs',
  '.mts',
  '.cts',
]);

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function isInsideGitMetadataDir(resolvedPath: string): boolean {
  const parts = resolvedPath.split(path.sep).map((segment) => segment.toLowerCase());
  return parts.includes('.git');
}

/**
 * Writes a CLI report atomically to a brand-new file using `O_CREAT | O_EXCL` so existing files,
 * source files, `.git` internals, and symlinks can never be overwritten silently.
 */
export function writeReportSafely(rawOutputPath: string, content: string): string {
  const trimmed = rawOutputPath.trim();
  if (trimmed.length === 0) {
    throw new ValidationError('Report output path must be non-empty.');
  }
  if (hasControlChars(trimmed)) {
    throw new ValidationError(
      'Report output path must not contain control characters or null bytes.',
    );
  }
  if (trimmed.endsWith('/') || trimmed.endsWith('\\')) {
    throw new ValidationError('Report output path must reference a file, not a directory.');
  }

  const resolvedPath = path.resolve(trimmed);
  const baseName = path.basename(resolvedPath).toLowerCase();
  const ext = path.extname(baseName);

  if (PROTECTED_SOURCE_EXTENSIONS.has(ext) || baseName.endsWith('.d.ts')) {
    throw new ValidationError(
      `Refusing to write report to source file path "${rawOutputPath}". Choose a non-source path (for example .md, .json, or .txt).`,
    );
  }

  if (isInsideGitMetadataDir(resolvedPath)) {
    throw new ValidationError('Refusing to write report inside a .git directory.');
  }

  const parentDir = path.dirname(resolvedPath);
  let parentStats: fs.Stats;
  try {
    parentStats = fs.lstatSync(parentDir);
  } catch {
    throw new ValidationError(
      `Report output directory does not exist or is inaccessible: ${parentDir}`,
    );
  }
  if (!parentStats.isDirectory() || parentStats.isSymbolicLink()) {
    throw new ValidationError(
      `Report output directory must be a real non-symlink directory: ${parentDir}`,
    );
  }

  let fd: number | null = null;
  try {
    const flags =
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW;
    fd = fs.openSync(resolvedPath, flags, 0o600);
    fs.writeFileSync(fd, content, 'utf8');
    return resolvedPath;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'EEXIST') {
      throw new ValidationError(
        `Refusing to overwrite existing file "${resolvedPath}". Choose a different --output path or remove the existing file first.`,
      );
    }
    throw new ValidationError(`Failed to write report file (${code ?? 'ERR_WRITE'}).`);
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close errors after write attempt.
      }
    }
  }
}
