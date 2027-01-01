import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { formatCliHelp, parseCliArgs } from '../../src/cli/args.js';
import type { LocalScanResult } from '../../src/cli/cli.types.js';
import {
  formatScanResultAsJson,
  formatScanResultAsMarkdown,
  formatScanResultAsText,
  shouldUseAnsiColor,
} from '../../src/cli/formatters.js';
import { writeReportSafely } from '../../src/cli/report-writer.js';
import { getStaticRuleById } from '../../src/modules/analysis/rule-registry.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-pr-cli-fmt-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

function buildSampleScanResult(secretSentinel: string): LocalScanResult {
  const sec001 = getStaticRuleById('SEC001');
  const rel001 = getStaticRuleById('REL001');

  return {
    tool: 'ai-pr-reviewer',
    version: '0.1.0',
    mode: 'local-static',
    scope: 'repository-wide',
    timestamp: '2027-01-01T12:00:00.000Z',
    repository: {
      name: 'sample-app',
      branch: 'feat/test',
    },
    summary: {
      filesDiscovered: 5,
      filesAnalyzed: 3,
      filesSkipped: 2,
      totalFindings: 2,
      syntaxDiagnostics: 1,
      duplicateFindingsRemoved: 0,
      aggregateBytesRead: 1024,
      bySeverity: { critical: 1, high: 0, medium: 1, low: 0 },
    },
    limits: {
      maxFileBytes: 2 * 1024 * 1024,
      maxFiles: 1000,
      maxTotalBytes: 50 * 1024 * 1024,
    },
    findings: [
      {
        ruleId: 'SEC001',
        title: sec001.title,
        category: sec001.category,
        severity: sec001.defaultSeverity,
        confidence: sec001.confidence,
        filePath: 'src/config.ts',
        line: 4,
        endLine: 4,
        column: 1,
        endColumn: 30,
        description: sec001.description,
        evidence: `const token = "${secretSentinel}"; // \`\`\`fence\`\`\``,
        recommendation: sec001.recommendation,
        fingerprint: 'a'.repeat(64),
        source: 'static',
        scope: 'repository-wide',
      },
      {
        ruleId: 'REL001',
        title: rel001.title,
        category: rel001.category,
        severity: rel001.defaultSeverity,
        confidence: rel001.confidence,
        filePath: 'src/worker.ts',
        line: 12,
        endLine: 14,
        column: 3,
        endColumn: 4,
        description: rel001.description,
        evidence: 'catch (err) {}',
        recommendation: rel001.recommendation,
        fingerprint: 'b'.repeat(64),
        source: 'static',
        scope: 'repository-wide',
      },
    ],
    syntaxDiagnostics: [
      {
        filePath: 'src/broken.ts',
        code: 1005,
        line: 1,
        column: 10,
        message: `';' expected near ${secretSentinel}`,
      },
    ],
    skippedFiles: [
      { path: 'node_modules', reason: 'excluded_directory', detail: 'Skipped excluded directory' },
      { path: 'src/broken.ts', reason: 'parse_error', detail: 'Syntax parsing failed' },
    ],
    limitations: ['Offline syntax-only static analysis MVP.'],
    aiMode: { enabled: false, provider: 'none', reason: 'offline_static_only_mvp' },
  };
}

describe('CLI argument parsing', () => {
  it('parses help and version commands', () => {
    expect(parseCliArgs([])).toEqual({ kind: 'help' });
    expect(parseCliArgs(['--help'])).toEqual({ kind: 'help' });
    expect(parseCliArgs(['-h'])).toEqual({ kind: 'help' });
    expect(parseCliArgs(['--version'])).toEqual({ kind: 'version' });
    expect(parseCliArgs(['-v'])).toEqual({ kind: 'version' });
    expect(formatCliHelp()).toContain('ai-pr-reviewer scan');
    expect(formatCliHelp()).toContain('not transferred by GitHub');
  });

  it('parses scan arguments with defaults and explicit flags', () => {
    expect(parseCliArgs(['scan'])).toEqual({
      kind: 'scan',
      targetPath: '.',
      format: 'text',
      outputPath: null,
      noColor: false,
    });

    expect(
      parseCliArgs([
        'scan',
        './app',
        '--format',
        'markdown',
        '--output',
        'report.md',
        '--no-color',
      ]),
    ).toEqual({
      kind: 'scan',
      targetPath: './app',
      format: 'markdown',
      outputPath: 'report.md',
      noColor: true,
    });

    expect(parseCliArgs(['scan', '--format=json', '--output=out.json', 'pkg'])).toEqual({
      kind: 'scan',
      targetPath: 'pkg',
      format: 'json',
      outputPath: 'out.json',
      noColor: false,
    });
  });

  it('parses hook subcommands and rejects invalid input', () => {
    expect(parseCliArgs(['hook', 'install'])).toEqual({
      kind: 'hook',
      action: 'install',
      targetPath: '.',
    });
    expect(parseCliArgs(['hook', 'status', './repo'])).toEqual({
      kind: 'hook',
      action: 'status',
      targetPath: './repo',
    });
    expect(parseCliArgs(['hook', 'uninstall', './repo'])).toEqual({
      kind: 'hook',
      action: 'uninstall',
      targetPath: './repo',
    });

    expect(() => parseCliArgs(['unknown'])).toThrow(/Unknown command/i);
    expect(() => parseCliArgs(['scan', '--format', 'xml'])).toThrow(/Invalid --format/i);
    expect(() => parseCliArgs(['scan', '--output'])).toThrow(/Missing value/i);
    expect(() => parseCliArgs(['scan', 'a', 'b'])).toThrow(/extra positional/i);
    expect(() => parseCliArgs(['hook'])).toThrow(/Missing hook subcommand/i);
    expect(() => parseCliArgs(['hook', 'reset'])).toThrow(/Unknown hook subcommand/i);
    expect(() => parseCliArgs(['scan', '--bogus'])).toThrow(/Unknown option/i);
  });
});

describe('CLI formatters and safe report writer', () => {
  it('controls ANSI colors according to TTY and environment flags', () => {
    expect(shouldUseAnsiColor({ isTTY: true, noColor: false, env: {} })).toBe(true);
    expect(shouldUseAnsiColor({ isTTY: false, noColor: false, env: {} })).toBe(false);
    expect(shouldUseAnsiColor({ isTTY: true, noColor: true, env: {} })).toBe(false);
    expect(shouldUseAnsiColor({ isTTY: true, env: { NO_COLOR: '1' } })).toBe(false);
    expect(shouldUseAnsiColor({ isTTY: true, env: { TERM: 'dumb' } })).toBe(false);
    expect(shouldUseAnsiColor({ isTTY: false, env: { FORCE_COLOR: '1' } })).toBe(true);
  });

  it('renders terminal text, JSON, and Markdown while redacting credentials and sizing fences', () => {
    const fakeSecret = ['ghp', '1234567890abcdef1234567890abcdef1234'].join('_');
    const result = buildSampleScanResult(fakeSecret);

    const text = formatScanResultAsText(result, { isTTY: false });
    expect(text).toContain('AI PULL REQUEST REVIEWER');
    expect(text).toContain('Repository: sample-app');
    expect(text).toContain('Branch:     feat/test');
    expect(text).toContain('Files discovered:   5');
    expect(text).toContain('Files analyzed:     3');
    expect(text).toContain('CRITICAL: 1');
    expect(text).toContain('SEC001');
    expect(text).toContain('REL001');
    expect(text).toContain('[REDACTED_SECRET]');
    expect(text).toContain('SCAN COMPLETED');
    expect(text).not.toContain(fakeSecret);
    expect(text).not.toContain('\u001b[');

    const colored = formatScanResultAsText(result, { isTTY: true, env: {} });
    expect(colored).toContain('\u001b[');

    const jsonText = formatScanResultAsJson(result);
    const parsed = JSON.parse(jsonText) as LocalScanResult;
    expect(parsed.repository.name).toBe('sample-app');
    expect(parsed.summary.totalFindings).toBe(2);
    expect(parsed.syntaxDiagnostics).toHaveLength(1);
    expect(parsed.limitations).toHaveLength(1);

    const markdown = formatScanResultAsMarkdown(result);
    expect(markdown).toContain('# Local Repository Scan Report');
    expect(markdown).toContain('````'); // dynamic fence > 3 backticks
    expect(markdown).toContain('[REDACTED_SECRET]');
    expect(markdown).not.toContain(fakeSecret);
    expect(markdown).toContain('## Syntax Diagnostics');
    expect(markdown).toContain('## Scope & Limitations');
  });

  it('writes reports safely and refuses overwrites, source files, and .git paths', () => {
    const dir = makeTempDir();
    const outPath = path.join(dir, 'review-report.md');
    const written = writeReportSafely(outPath, '# Report\n');
    expect(written).toBe(path.resolve(outPath));
    expect(fs.readFileSync(outPath, 'utf8')).toBe('# Report\n');

    expect(() => writeReportSafely(outPath, 'overwrite')).toThrow(/Refusing to overwrite/i);
    expect(() => writeReportSafely(path.join(dir, 'index.ts'), 'nope')).toThrow(/source file/i);
    expect(() => writeReportSafely(path.join(dir, 'types.d.ts'), 'nope')).toThrow(/source file/i);
    expect(() => writeReportSafely(path.join(dir, '.git', 'report.md'), 'nope')).toThrow(/\.git/i);
    expect(() => writeReportSafely(path.join(dir, 'missing', 'report.md'), 'nope')).toThrow(
      /does not exist/i,
    );
    expect(() => writeReportSafely('   ', 'nope')).toThrow(/non-empty/i);
    expect(() => writeReportSafely(`bad\0name.md`, 'nope')).toThrow(/control characters/i);
    expect(() => writeReportSafely(`${dir}${path.sep}`, 'nope')).toThrow(/not a directory|file/i);
  });
});
