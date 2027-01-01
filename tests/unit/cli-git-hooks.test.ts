import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  HOOK_OWNERSHIP_MARKER,
  getGitHookStatus,
  installGitHooks,
  uninstallGitHooks,
} from '../../src/cli/git-hooks.js';
import { discoverGitRepository } from '../../src/cli/git-repo.js';
import { runCli } from '../../src/cli/index.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function initFakeGitRepo(branch = 'main'): string {
  const root = makeTempDir('ai-pr-cli-git-');
  const hooksDir = path.join(root, '.git', 'hooks');
  fs.mkdirSync(hooksDir, { recursive: true });
  fs.writeFileSync(path.join(root, '.git', 'HEAD'), `ref: refs/heads/${branch}\n`, 'utf8');
  return root;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('Local CLI Git hooks and worktree resolution', () => {
  it('installs, inspects, re-runs idempotently, and safely uninstalls managed hooks', () => {
    const repo = initFakeGitRepo('feat/hooks');

    const initial = getGitHookStatus(repo);
    expect(initial.ok).toBe(true);
    expect(initial.isLinkedWorktree).toBe(false);
    expect(initial.hooks.every((h) => h.state === 'not_installed')).toBe(true);

    const installed = installGitHooks(repo);
    expect(installed.ok).toBe(true);
    expect(installed.hooks.every((h) => h.state === 'installed')).toBe(true);

    const postMerge = fs.readFileSync(path.join(repo, '.git', 'hooks', 'post-merge'), 'utf8');
    const postRewrite = fs.readFileSync(path.join(repo, '.git', 'hooks', 'post-rewrite'), 'utf8');
    expect(postMerge).toContain(HOOK_OWNERSHIP_MARKER);
    expect(postMerge).toContain('ai-pr-reviewer scan');
    expect(postMerge).not.toContain('\r\n');
    expect(postRewrite).toContain(HOOK_OWNERSHIP_MARKER);
    expect(postRewrite).toContain('[ "$1" = "rebase" ]');

    const reinstalled = installGitHooks(repo);
    expect(reinstalled.ok).toBe(true);
    expect(reinstalled.message).toContain('already installed');

    const removed = uninstallGitHooks(repo);
    expect(removed.ok).toBe(true);
    expect(removed.hooks.every((h) => h.state === 'not_installed')).toBe(true);
    expect(fs.existsSync(path.join(repo, '.git', 'hooks', 'post-merge'))).toBe(false);
    expect(fs.existsSync(path.join(repo, '.git', 'hooks', 'post-rewrite'))).toBe(false);
  });

  it('refuses to overwrite or delete existing user-created hooks', () => {
    const repo = initFakeGitRepo();
    const userHookPath = path.join(repo, '.git', 'hooks', 'post-merge');
    const userScript = '#!/bin/sh\necho custom-user-hook\n';
    fs.writeFileSync(userHookPath, userScript, 'utf8');

    const installResult = installGitHooks(repo);
    expect(installResult.ok).toBe(false);
    expect(installResult.message).toContain('post-merge');
    expect(fs.readFileSync(userHookPath, 'utf8')).toBe(userScript);
    expect(fs.existsSync(path.join(repo, '.git', 'hooks', 'post-rewrite'))).toBe(false);

    const status = getGitHookStatus(repo);
    expect(status.hooks.find((h) => h.hookName === 'post-merge')?.state).toBe('conflict');

    const uninstallResult = uninstallGitHooks(repo);
    expect(uninstallResult.ok).toBe(true);
    expect(fs.readFileSync(userHookPath, 'utf8')).toBe(userScript);
  });

  it('resolves linked worktree .git files with commondir and detached HEAD', () => {
    const mainRepo = initFakeGitRepo('main');
    const worktreeDir = makeTempDir('ai-pr-cli-wt-');
    const wtGitDir = path.join(mainRepo, '.git', 'worktrees', 'wt-1');
    fs.mkdirSync(wtGitDir, { recursive: true });
    fs.writeFileSync(path.join(wtGitDir, 'HEAD'), `${'a'.repeat(40)}\n`, 'utf8');
    fs.writeFileSync(path.join(wtGitDir, 'commondir'), '../..\n', 'utf8');
    fs.writeFileSync(path.join(worktreeDir, '.git'), `gitdir: ${wtGitDir}\n`, 'utf8');

    const info = discoverGitRepository(worktreeDir);
    expect(info).not.toBeNull();
    expect(info?.isLinkedWorktree).toBe(true);
    expect(info?.branch).toBe('detached (aaaaaaa)');
    expect(info?.hooksDir).toBe(path.join(fs.realpathSync.native(mainRepo), '.git', 'hooks'));

    const installed = installGitHooks(worktreeDir);
    expect(installed.ok).toBe(true);
    expect(installed.isLinkedWorktree).toBe(true);
    expect(fs.existsSync(path.join(mainRepo, '.git', 'hooks', 'post-merge'))).toBe(true);
  });

  it('executes scan, export, hook commands, and error paths via runCli', () => {
    const repo = initFakeGitRepo('feature/cli-e2e');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(repo, 'src', 'bad.ts'),
      'export function f(x: string) { eval(x); }\n',
      'utf8',
    );

    const out: string[] = [];
    const err: string[] = [];
    const io = {
      stdout: (chunk: string) => {
        out.push(chunk);
      },
      stderr: (chunk: string) => {
        err.push(chunk);
      },
    };

    const previousCwd = process.cwd();
    try {
      process.chdir(repo);
      expect(runCli(['scan', '--no-color'], io)).toBe(0);
      expect(out.join('')).toContain('SEC002');
      expect(out.join('')).toContain('feature/cli-e2e');

      out.length = 0;
      const jsonReportPath = path.join(repo, 'scan-report.json');
      expect(runCli(['scan', '.', '--format', 'json', '--output', jsonReportPath], io)).toBe(0);
      const parsed = JSON.parse(fs.readFileSync(jsonReportPath, 'utf8')) as {
        findings: Array<{ ruleId: string }>;
      };
      expect(parsed.findings.some((f) => f.ruleId === 'SEC002')).toBe(true);

      // Refuses overwrite on second export to same path.
      err.length = 0;
      expect(runCli(['scan', '.', '--format', 'json', '--output', jsonReportPath], io)).toBe(2);
      expect(err.join('')).toContain('Refusing to overwrite');

      out.length = 0;
      expect(runCli(['hook', 'install'], io)).toBe(0);
      expect(runCli(['hook', 'status'], io)).toBe(0);
      expect(runCli(['hook', 'uninstall'], io)).toBe(0);
      expect(runCli(['bogus-cmd'], io)).toBe(2);
    } finally {
      process.chdir(previousCwd);
    }
  });
});
