import fs from 'node:fs';
import path from 'node:path';
import { ValidationError } from '../utils/errors.js';
import type { GitRepositoryInfo, HookEntryStatus, HookOperationResult } from './cli.types.js';
import { discoverGitRepository } from './git-repo.js';

export const HOOK_OWNERSHIP_MARKER = '# ai-pr-reviewer:local-cli-hook:v1';
const MANAGED_HOOKS = ['post-merge', 'post-rewrite'] as const;
const MAX_HOOK_FILE_BYTES = 16 * 1024;

type ManagedHookName = (typeof MANAGED_HOOKS)[number];

function buildHookScript(hookName: ManagedHookName): string {
  if (hookName === 'post-merge') {
    return [
      '#!/bin/sh',
      HOOK_OWNERSHIP_MARKER,
      '# Local hook installed by ai-pr-reviewer. Not transferred by GitHub.',
      'if command -v ai-pr-reviewer >/dev/null 2>&1; then',
      '  ai-pr-reviewer scan || true',
      'else',
      '  printf "%s\\n" "ai-pr-reviewer is not on PATH; skipping post-merge scan." >&2',
      'fi',
      '',
    ].join('\n');
  }

  return [
    '#!/bin/sh',
    HOOK_OWNERSHIP_MARKER,
    '# Local hook installed by ai-pr-reviewer. Not transferred by GitHub.',
    'if [ "$1" = "rebase" ]; then',
    '  if command -v ai-pr-reviewer >/dev/null 2>&1; then',
    '    ai-pr-reviewer scan || true',
    '  else',
    '    printf "%s\\n" "ai-pr-reviewer is not on PATH; skipping post-rewrite scan." >&2',
    '  fi',
    'fi',
    '',
  ].join('\n');
}

function requireGitRepository(targetPath: string): GitRepositoryInfo {
  const repo = discoverGitRepository(targetPath);
  if (repo === null) {
    throw new ValidationError(
      `No Git repository found at or above "${path.resolve(targetPath)}". Run inside a Git repository.`,
    );
  }
  return repo;
}

function inspectHookEntry(hooksDir: string, hookName: ManagedHookName): HookEntryStatus {
  const hookPath = path.join(hooksDir, hookName);
  let stats: fs.Stats;
  try {
    stats = fs.lstatSync(hookPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      return {
        hookName,
        hookPath,
        state: 'not_installed',
        detail: 'No hook file present',
      };
    }
    return {
      hookName,
      hookPath,
      state: 'conflict',
      detail: `Unable to inspect hook (${code ?? 'ERR_STAT'})`,
    };
  }

  if (stats.isSymbolicLink() || !stats.isFile()) {
    return {
      hookName,
      hookPath,
      state: 'conflict',
      detail: 'Existing entry is a symlink or non-regular file',
    };
  }

  if (stats.size > MAX_HOOK_FILE_BYTES) {
    return {
      hookName,
      hookPath,
      state: 'conflict',
      detail: 'Existing hook file does not match ai-pr-reviewer ownership marker',
    };
  }

  let fd: number | null = null;
  try {
    const flags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
    fd = fs.openSync(hookPath, flags);
    const fdStats = fs.fstatSync(fd);
    if (!fdStats.isFile()) {
      return {
        hookName,
        hookPath,
        state: 'conflict',
        detail: 'Existing entry is not a regular file',
      };
    }
    const content = fs.readFileSync(fd, 'utf8');
    const lines = content.split(/\r?\n/);
    const owned = lines[0]?.trim() === '#!/bin/sh' && lines[1]?.trim() === HOOK_OWNERSHIP_MARKER;

    return owned
      ? {
          hookName,
          hookPath,
          state: 'installed',
          detail: 'Managed by ai-pr-reviewer',
        }
      : {
          hookName,
          hookPath,
          state: 'conflict',
          detail: 'Existing user-managed hook found (preserved untouched)',
        };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code ?? 'ERR_READ';
    return {
      hookName,
      hookPath,
      state: 'conflict',
      detail: `Unable to read existing hook (${code})`,
    };
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close errors on read-only handles.
      }
    }
  }
}

function writeHookExclusive(hookPath: string, content: string): void {
  let fd: number | null = null;
  try {
    const flags =
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW;
    fd = fs.openSync(hookPath, flags, 0o755);
    fs.writeFileSync(fd, content, 'utf8');
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close errors after write.
      }
    }
  }
}

/**
 * Inspects managed `post-merge` and `post-rewrite` hook states without mutating the repository.
 */
export function getGitHookStatus(targetPath: string): HookOperationResult {
  const repo = requireGitRepository(targetPath);
  const hooks = MANAGED_HOOKS.map((name) => inspectHookEntry(repo.hooksDir, name));
  const installedCount = hooks.filter((hook) => hook.state === 'installed').length;
  const conflictCount = hooks.filter((hook) => hook.state === 'conflict').length;

  let message = 'No ai-pr-reviewer Git hooks are installed.';
  if (conflictCount > 0) {
    message = `Detected ${String(conflictCount)} existing non-managed hook(s); no files were modified.`;
  } else if (installedCount === MANAGED_HOOKS.length) {
    message = 'All ai-pr-reviewer Git hooks are installed.';
  } else if (installedCount > 0) {
    message = 'ai-pr-reviewer Git hooks are partially installed.';
  }

  return {
    ok: true,
    repositoryRoot: repo.repositoryRoot,
    hooksDir: repo.hooksDir,
    isLinkedWorktree: repo.isLinkedWorktree,
    hooks,
    message,
  };
}

/**
 * Atomically installs `post-merge` and `post-rewrite` hooks using exclusive file creation.
 * Refuses to overwrite any existing user-created hook.
 */
export function installGitHooks(targetPath: string): HookOperationResult {
  const repo = requireGitRepository(targetPath);
  const existing = MANAGED_HOOKS.map((name) => inspectHookEntry(repo.hooksDir, name));
  const conflicts = existing.filter((hook) => hook.state === 'conflict');

  if (conflicts.length > 0) {
    const names = conflicts.map((hook) => hook.hookName).join(', ');
    return {
      ok: false,
      repositoryRoot: repo.repositoryRoot,
      hooksDir: repo.hooksDir,
      isLinkedWorktree: repo.isLinkedWorktree,
      hooks: existing,
      message: `Cannot install hooks because existing hook(s) conflict: ${names}. Existing hooks were left untouched.`,
    };
  }

  if (!fs.existsSync(repo.hooksDir)) {
    fs.mkdirSync(repo.hooksDir, { recursive: true });
  } else {
    const dirStats = fs.lstatSync(repo.hooksDir);
    if (dirStats.isSymbolicLink() || !dirStats.isDirectory()) {
      throw new ValidationError('Git hooks path is not a real directory (symlinks refused).');
    }
  }

  const createdPaths: string[] = [];
  try {
    for (const hook of existing) {
      if (hook.state === 'installed') {
        continue;
      }
      writeHookExclusive(hook.hookPath, buildHookScript(hook.hookName));
      createdPaths.push(hook.hookPath);
    }
  } catch (err) {
    // Roll back only files created during this invocation if a concurrent conflict occurs.
    for (const created of createdPaths) {
      try {
        fs.unlinkSync(created);
      } catch {
        // Best-effort rollback only.
      }
    }
    const code = (err as NodeJS.ErrnoException).code;
    const updated = MANAGED_HOOKS.map((name) => inspectHookEntry(repo.hooksDir, name));
    return {
      ok: false,
      repositoryRoot: repo.repositoryRoot,
      hooksDir: repo.hooksDir,
      isLinkedWorktree: repo.isLinkedWorktree,
      hooks: updated,
      message:
        code === 'EEXIST'
          ? 'A hook file was created concurrently during installation; installation was rolled back safely.'
          : `Failed to install Git hooks (${code ?? 'ERR_WRITE'}).`,
    };
  }

  const finalStatus = MANAGED_HOOKS.map((name) => inspectHookEntry(repo.hooksDir, name));
  return {
    ok: true,
    repositoryRoot: repo.repositoryRoot,
    hooksDir: repo.hooksDir,
    isLinkedWorktree: repo.isLinkedWorktree,
    hooks: finalStatus,
    message:
      createdPaths.length === 0
        ? 'ai-pr-reviewer Git hooks are already installed.'
        : 'Installed ai-pr-reviewer Git hooks for post-merge and post-rewrite (rebase).',
  };
}

/**
 * Safely removes only hooks that still carry the exact ai-pr-reviewer ownership marker.
 * Foreign/user-modified hooks are never deleted.
 */
export function uninstallGitHooks(targetPath: string): HookOperationResult {
  const repo = requireGitRepository(targetPath);
  const existing = MANAGED_HOOKS.map((name) => inspectHookEntry(repo.hooksDir, name));
  let removedCount = 0;

  for (const hook of existing) {
    if (hook.state !== 'installed') {
      continue;
    }
    fs.unlinkSync(hook.hookPath);
    removedCount += 1;
  }

  const finalStatus = MANAGED_HOOKS.map((name) => inspectHookEntry(repo.hooksDir, name));
  const conflicts = finalStatus.filter((hook) => hook.state === 'conflict');

  let message = 'No ai-pr-reviewer Git hooks were installed to remove.';
  if (removedCount > 0 && conflicts.length > 0) {
    message = `Removed ${String(removedCount)} ai-pr-reviewer hook(s); preserved ${String(conflicts.length)} existing non-managed hook(s).`;
  } else if (removedCount > 0) {
    message = `Removed ${String(removedCount)} ai-pr-reviewer Git hook(s).`;
  } else if (conflicts.length > 0) {
    message = `Refused to remove ${String(conflicts.length)} non-managed hook(s); existing hooks were preserved.`;
  }

  return {
    ok: true,
    repositoryRoot: repo.repositoryRoot,
    hooksDir: repo.hooksDir,
    isLinkedWorktree: repo.isLinkedWorktree,
    hooks: finalStatus,
    message,
  };
}
