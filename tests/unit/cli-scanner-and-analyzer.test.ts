import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { scanLocalRepositoryFiles } from '../../src/cli/file-scanner.js';
import { analyzeLocalRepository } from '../../src/cli/local-analyzer.js';
import { tryNormalizeRepoRelativePath } from '../../src/utils/path-safety.js';

const tempDirs: string[] = [];

function createTempRepo(files: Record<string, string | Buffer>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-pr-cli-scan-'));
  tempDirs.push(root);
  for (const [relPath, content] of Object.entries(files)) {
    const full = path.join(root, relPath);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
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

describe('Local CLI file scanner and static analyzer', () => {
  it('scans nested JS/TS files, skips excluded dirs/artifacts/binary/.d.ts, and preserves offline mode', () => {
    const root = createTempRepo({
      '.git/HEAD': 'ref: refs/heads/feature/local-cli\n',
      'src/app.ts': 'export const ok = 1;\n',
      'src/nested/ui.tsx': 'export const View = () => null;\n',
      'src/legacy.js': 'export function legacy() { return 2; }\n',
      'src/widget.jsx': 'export function Widget() { return null; }\n',
      'src/types.d.ts': 'export declare const ignored: string;\n',
      'src/app.min.js': 'const x=1;\n',
      'src/binary.ts': Buffer.from([0x63, 0x6f, 0x6e, 0x73, 0x74, 0x00, 0x78]),
      'node_modules/pkg/index.js': 'eval("x");\n',
      'dist/index.js': 'eval("y");\n',
      'build/out.js': 'eval("z");\n',
      'coverage/report.js': 'eval("w");\n',
      'package-lock.json': '{}',
      'README.md': '# Hello\n',
      'image.png': Buffer.from([0x89, 0x50, 0x4e, 0x47]),
    });

    const discovery = scanLocalRepositoryFiles(root);
    expect(discovery.branch).toBe('feature/local-cli');
    expect(discovery.files.map((f) => f.relativePath)).toEqual([
      'src/app.ts',
      'src/legacy.js',
      'src/nested/ui.tsx',
      'src/widget.jsx',
    ]);

    const reasons = new Set(discovery.skippedFiles.map((s) => s.reason));
    expect(reasons.has('excluded_directory')).toBe(true);
    expect(reasons.has('declaration_file')).toBe(true);
    expect(reasons.has('generated_or_minified')).toBe(true);
    expect(reasons.has('binary_content')).toBe(true);
    expect(reasons.has('binary_extension')).toBe(true);
    expect(reasons.has('lockfile')).toBe(true);
    expect(reasons.has('unsupported_extension')).toBe(true);

    const result = analyzeLocalRepository(discovery, { version: '0.1.0' });
    expect(result.summary.filesAnalyzed).toBe(4);
    expect(result.summary.totalFindings).toBe(0);
    expect(result.scope).toBe('repository-wide');
    expect(result.aiMode).toEqual({
      enabled: false,
      provider: 'none',
      reason: 'offline_static_only_mvp',
    });
  });

  it('detects all eight existing static rules, redacts secrets, reports syntax diagnostics, and generates deterministic fingerprints', () => {
    const fakeGh = ['ghp', '1234567890abcdef1234567890abcdef1234'].join('_');
    const fakeStripe = ['sk', 'live', '51TestFixtureOnly0000000000'].join('_');

    const root = createTempRepo({
      'src/sec.ts': [
        `import { exec } from 'node:child_process';`,
        `import crypto from 'node:crypto';`,
        `export const gh = "${fakeGh}";`,
        `export const st = "${fakeStripe}";`,
        `export function run(input: string, db: { query: (sql: string) => unknown }, el: HTMLElement) {`,
        `  eval(input);`,
        `  exec(\`ls \${input}\`);`,
        `  db.query(\`SELECT * FROM users WHERE name = '\${input}'\`);`,
        `  el.innerHTML = input;`,
        `  return crypto.createHash('md5').update(input).digest('hex');`,
        `}`,
      ].join('\n'),
      'src/rel.ts': [
        'export function check(a: number, b: number): boolean {',
        '  try {',
        '    if (a = b) {',
        '      return a === NaN;',
        '    }',
        '  } catch {}',
        '  return false;',
        '}',
      ].join('\n'),
      'src/broken.ts': `export const bad = "${fakeGh}"; const broken = (;\n`,
    });

    const discovery = scanLocalRepositoryFiles(root);
    const fixedDate = new Date('2027-01-01T00:00:00.000Z');
    const run1 = analyzeLocalRepository(discovery, { version: '0.1.0', now: fixedDate });
    const run2 = analyzeLocalRepository(discovery, { version: '0.1.0', now: fixedDate });

    const ruleIds = new Set(run1.findings.map((f) => f.ruleId));
    expect(ruleIds).toEqual(
      new Set(['SEC001', 'SEC002', 'SEC003', 'SEC004', 'SEC005', 'SEC006', 'REL001', 'REL002']),
    );

    // Deterministic fingerprints and ordering across repeated runs.
    expect(run1.findings.map((f) => f.fingerprint)).toEqual(
      run2.findings.map((f) => f.fingerprint),
    );
    expect(run1.findings[0]?.severity).toBe('critical');

    // Zero raw secret leakage anywhere in serialized result.
    const serialized = JSON.stringify(run1);
    expect(serialized).not.toContain(fakeGh);
    expect(serialized).not.toContain(fakeStripe);
    expect(serialized).toContain('[REDACTED_SECRET]');

    // Syntax diagnostics reported and file counted skipped.
    expect(run1.syntaxDiagnostics.length).toBeGreaterThan(0);
    expect(run1.syntaxDiagnostics[0]?.filePath).toBe('src/broken.ts');
    expect(
      run1.skippedFiles.some((s) => s.path === 'src/broken.ts' && s.reason === 'parse_error'),
    ).toBe(true);
  });

  it('enforces per-file size, file-count, and aggregate-size limits deterministically', () => {
    const root = createTempRepo({
      'src/a.ts': Array.from(
        { length: 80 },
        (_, idx) => `export const a${String(idx)} = ${String(idx)};`,
      ).join('\n'),
      'src/b.ts': 'export const b = 1;\n',
      'src/c.ts': 'export const c = 2;\n',
      'src/d.ts': 'export const d = 3;\n',
    });

    const perFileLimited = scanLocalRepositoryFiles(root, { maxFileBytes: 1024 });
    expect(perFileLimited.files.map((f) => f.relativePath)).toEqual([
      'src/b.ts',
      'src/c.ts',
      'src/d.ts',
    ]);
    expect(
      perFileLimited.skippedFiles.some(
        (s) => s.path === 'src/a.ts' && s.reason === 'file_too_large',
      ),
    ).toBe(true);

    const countLimited = scanLocalRepositoryFiles(root, { maxFiles: 2 });
    expect(countLimited.files).toHaveLength(2);
    expect(countLimited.skippedFiles.filter((s) => s.reason === 'file_count_limit')).toHaveLength(
      2,
    );

    const totalLimitedRoot = createTempRepo({
      'src/f1.ts': `export const x1 = "${'a'.repeat(700)}";\n`,
      'src/f2.ts': `export const x2 = "${'b'.repeat(700)}";\n`,
    });
    const totalLimited = scanLocalRepositoryFiles(totalLimitedRoot, {
      maxFileBytes: 2048,
      maxTotalBytes: 1024,
    });
    expect(totalLimited.files).toHaveLength(1);
    expect(totalLimited.skippedFiles.some((s) => s.reason === 'aggregate_size_limit')).toBe(true);
  });

  it('rejects symbolic links and Windows/traversal paths without escaping repository root', () => {
    const root = createTempRepo({ 'src/safe.ts': 'export const safe = true;\n' });
    const outside = createTempRepo({ 'secret.ts': 'eval("escape");\n' });

    // Windows traversal and drive-letter lexical protections reused from path-safety.
    expect(tryNormalizeRepoRelativePath('../outside.ts')).toBeNull();
    expect(tryNormalizeRepoRelativePath('C:\\Users\\demo\\secret.ts')).toBeNull();
    expect(tryNormalizeRepoRelativePath('src\\ok.ts')).toBe('src/ok.ts');

    let symlinkCreated = false;
    try {
      const linkType = process.platform === 'win32' ? 'junction' : 'dir';
      fs.symlinkSync(outside, path.join(root, 'linked-outside'), linkType);
      symlinkCreated = true;
    } catch {
      // Unprivileged environments may block symlink creation.
    }

    const discovery = scanLocalRepositoryFiles(root);
    expect(discovery.files.map((f) => f.relativePath)).toEqual(['src/safe.ts']);
    if (symlinkCreated) {
      expect(
        discovery.skippedFiles.some(
          (s) => s.path === 'linked-outside' && s.reason === 'symlink_or_reparse',
        ),
      ).toBe(true);
    }
  });
});
