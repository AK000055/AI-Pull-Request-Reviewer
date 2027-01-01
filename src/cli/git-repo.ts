import fs from 'node:fs';
import path from 'node:path';
import { ValidationError } from '../utils/errors.js';
import type { GitRepositoryInfo } from './cli.types.js';

const MAX_GIT_METADATA_BYTES = 16 * 1024;
const GIT_BRANCH_REF_PREFIX = 'ref: refs/heads/';
const GIT_REF_PREFIX = 'ref: ';
const HEX_SHA_REGEX = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i;

function readRegularFileBounded(filePath: string, maxBytes: number): string | null {
  let stats: fs.Stats;
  try {
    stats = fs.lstatSync(filePath);
  } catch {
    return null;
  }
  if (!stats.isFile() || stats.isSymbolicLink() || stats.size > maxBytes) {
    return null;
  }

  let fd: number | null = null;
  try {
    const flags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
    fd = fs.openSync(filePath, flags);
    const fdStats = fs.fstatSync(fd);
    if (!fdStats.isFile()) {
      return null;
    }

    const buf = Buffer.alloc(maxBytes + 1);
    let total = 0;
    while (total < maxBytes + 1) {
      const read = fs.readSync(fd, buf, total, maxBytes + 1 - total, null);
      if (read === 0) {
        break;
      }
      total += read;
    }
    if (total > maxBytes) {
      return null;
    }
    return buf.subarray(0, total).toString('utf8');
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close errors on read-only metadata handles.
      }
    }
  }
}

function readBranchFromGitDir(gitDir: string): string | null {
  const headText = readRegularFileBounded(path.join(gitDir, 'HEAD'), MAX_GIT_METADATA_BYTES);
  if (headText === null) {
    return null;
  }
  const trimmed = headText.trim();
  if (trimmed.length === 0) {
    return null;
  }
  if (trimmed.startsWith(GIT_BRANCH_REF_PREFIX)) {
    const branch = trimmed.slice(GIT_BRANCH_REF_PREFIX.length).trim();
    return branch.length > 0 ? branch : null;
  }
  if (trimmed.startsWith(GIT_REF_PREFIX)) {
    const refName = trimmed.slice(GIT_REF_PREFIX.length).trim();
    return refName.length > 0 ? refName : null;
  }
  if (HEX_SHA_REGEX.test(trimmed)) {
    return `detached (${trimmed.slice(0, 7)})`;
  }
  return null;
}

function parseGitDirFile(dotGitFilePath: string, repoRoot: string): string {
  const content = readRegularFileBounded(dotGitFilePath, MAX_GIT_METADATA_BYTES);
  if (content === null) {
    throw new ValidationError('Unable to read .git file safely (must be a small regular file).');
  }

  const firstLine = content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (firstLine === undefined || !firstLine.toLowerCase().startsWith('gitdir:')) {
    throw new ValidationError('Malformed .git file: expected "gitdir: <path>" entry.');
  }

  const rawTarget = firstLine.slice('gitdir:'.length).trim();
  if (rawTarget.length === 0 || rawTarget.includes('\0')) {
    throw new ValidationError('Malformed .git file: invalid gitdir path.');
  }

  const resolvedGitDir = path.resolve(repoRoot, rawTarget);
  let stats: fs.Stats;
  try {
    stats = fs.lstatSync(resolvedGitDir);
  } catch {
    throw new ValidationError(
      'Resolved gitdir target from .git file does not exist or is unreadable.',
    );
  }

  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw new ValidationError(
      'Resolved gitdir target from .git file must be a real directory (symlinks refused).',
    );
  }

  return fs.realpathSync.native(resolvedGitDir);
}

function resolveCommonDir(gitDir: string): string {
  const commonDirFile = path.join(gitDir, 'commondir');
  let stats: fs.Stats;
  try {
    stats = fs.lstatSync(commonDirFile);
  } catch {
    return gitDir;
  }
  if (stats.isSymbolicLink() || !stats.isFile()) {
    throw new ValidationError('Git commondir file must be a regular non-symlink file.');
  }
  const rawCommonDir = readRegularFileBounded(commonDirFile, MAX_GIT_METADATA_BYTES);
  if (rawCommonDir === null) {
    throw new ValidationError('Unable to read Git commondir metadata safely.');
  }
  const trimmed = rawCommonDir.trim();
  if (trimmed.length === 0 || trimmed.includes('\0')) {
    throw new ValidationError('Malformed Git commondir file.');
  }
  const resolved = path.resolve(gitDir, trimmed);
  const resolvedStats = fs.lstatSync(resolved);
  if (resolvedStats.isSymbolicLink() || !resolvedStats.isDirectory()) {
    throw new ValidationError('Resolved Git commondir target must be a real directory.');
  }
  return fs.realpathSync.native(resolved);
}

function assertHooksDirNotSymlink(hooksDir: string): void {
  try {
    const stats = fs.lstatSync(hooksDir);
    if (stats.isSymbolicLink() || !stats.isDirectory()) {
      throw new ValidationError(
        'Git hooks path exists but is not a real directory (symlinks refused).',
      );
    }
  } catch (err) {
    if (err instanceof ValidationError) {
      throw err;
    }
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') {
      throw new ValidationError('Unable to inspect Git hooks directory safely.');
    }
  }
}

/**
 * Resolves a Git repository root at or above `startDirectory`, supporting both standard `.git`
 * directories and linked worktree `.git` files (`gitdir:` + `commondir`). Refuses symlinked `.git`,
 * `gitdir`, `commondir`, and `hooks` paths without invoking `child_process`.
 */
export function discoverGitRepository(startDirectory: string): GitRepositoryInfo | null {
  const realStart = fs.realpathSync.native(path.resolve(startDirectory));
  let current = realStart;

  for (;;) {
    const dotGitPath = path.join(current, '.git');
    let dotGitStats: fs.Stats | null;
    try {
      dotGitStats = fs.lstatSync(dotGitPath);
    } catch {
      dotGitStats = null;
    }

    if (dotGitStats !== null) {
      if (dotGitStats.isSymbolicLink()) {
        throw new ValidationError('Refusing to follow symlinked .git entry.');
      }

      if (dotGitStats.isDirectory()) {
        const gitDir = fs.realpathSync.native(dotGitPath);
        const hooksDir = path.join(gitDir, 'hooks');
        assertHooksDirNotSymlink(hooksDir);
        return {
          repositoryRoot: current,
          gitDir,
          commonDir: gitDir,
          hooksDir,
          isLinkedWorktree: false,
          branch: readBranchFromGitDir(gitDir),
        };
      }

      if (dotGitStats.isFile()) {
        const gitDir = parseGitDirFile(dotGitPath, current);
        const commonDir = resolveCommonDir(gitDir);
        const hooksDir = path.join(commonDir, 'hooks');
        assertHooksDirNotSymlink(hooksDir);
        return {
          repositoryRoot: current,
          gitDir,
          commonDir,
          hooksDir,
          isLinkedWorktree: true,
          branch: readBranchFromGitDir(gitDir),
        };
      }

      throw new ValidationError('Unsupported .git entry type.');
    }

    const parent = path.dirname(current);
    if (parent === current) {
      return null;
    }
    current = parent;
  }
}

/**
 * Best-effort branch lookup for scan headers. Never throws on malformed or absent Git metadata.
 */
export function detectCurrentBranchSafe(startDirectory: string): string | null {
  try {
    return discoverGitRepository(startDirectory)?.branch ?? null;
  } catch {
    return null;
  }
}
