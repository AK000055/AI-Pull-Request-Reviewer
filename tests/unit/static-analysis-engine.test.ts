import { describe, expect, it } from 'vitest';
import { SUPPORTED_EVENT_TYPES } from '../../src/config/supported-events.js';
import {
  analyzeSelectedReviewFiles,
  analyzeStaticFiles,
  type StaticAnalysisRule,
} from '../../src/modules/analysis/index.js';
import { parseUnifiedDiff } from '../../src/modules/reviews/diff-parser.js';
import { selectAndBudgetReviewFiles } from '../../src/modules/reviews/file-filter.js';
import type {
  PinnedFileContextDto,
  PullRequestChangedFileDto,
} from '../../src/types/review.types.js';

describe('Static Analysis Engine & Pipeline Integration (Milestone 4)', () => {
  it('explicitly skips unsafe paths, unsupported extensions, missing/truncated context, diff mismatches, parse errors, and rule errors cleanly', () => {
    const validDiff = parseUnifiedDiff({
      filePath: 'src/valid.ts',
      status: 'added',
      patch: '@@ -0,0 +1,3 @@\n+export function ok(v: string) {\n+  eval(v);\n+}',
    });
    const wrongDiff = parseUnifiedDiff({
      filePath: 'src/other.ts',
      status: 'added',
      patch: '@@ -0,0 +1,1 @@\n+export const x = 1;',
    });
    const emptyDiff = parseUnifiedDiff({
      filePath: 'src/empty.ts',
      status: 'modified',
      patch: null,
    });

    const throwingRule: StaticAnalysisRule = {
      ruleId: 'SEC002',
      title: 'Test fault rule',
      category: 'security',
      defaultSeverity: 'high',
      confidence: 'high',
      description: 'Fault test',
      recommendation: 'Fix',
      analyze: () => {
        throw new Error('Unexpected rule visitor crash with secret ghp_1234567890abcdef1234');
      },
    };

    const res = analyzeStaticFiles([
      {
        filePath: '../escape.ts',
        sourceContent: 'eval(x);',
        parsedDiff: validDiff,
        contextTruncated: false,
      },
      {
        filePath: 'README.md',
        sourceContent: '# markdown',
        parsedDiff: validDiff,
        contextTruncated: false,
      },
      {
        filePath: 'src/valid.ts',
        sourceContent: null,
        parsedDiff: validDiff,
        contextTruncated: false,
      },
      {
        filePath: 'src/valid.ts',
        sourceContent: 'export function ok(v: string) {\n  eval(v);\n}',
        parsedDiff: validDiff,
        contextTruncated: true,
      },
      {
        filePath: 'src/valid.ts',
        sourceContent: 'export const x = 1;',
        parsedDiff: wrongDiff,
        contextTruncated: false,
      },
      {
        filePath: 'src/empty.ts',
        sourceContent: 'export const x = 1;',
        parsedDiff: emptyDiff,
        contextTruncated: false,
      },
      {
        filePath: 'src/broken.ts',
        sourceContent: 'const broken = ;;;',
        parsedDiff: parseUnifiedDiff({
          filePath: 'src/broken.ts',
          status: 'added',
          patch: '@@ -0,0 +1,1 @@\n+const broken = ;;;',
        }),
        contextTruncated: false,
      },
      {
        filePath: 'src/valid.ts',
        sourceContent: 'export function ok(v: string) {\n  eval(v);\n}',
        parsedDiff: validDiff,
        contextTruncated: false,
      },
    ]);

    expect(res.analyzedFileCount).toBe(1);
    expect(res.skippedFileCount).toBe(7);
    expect(res.fileOutcomes.map((o) => o.status)).toEqual([
      'SKIPPED_UNSAFE_PATH',
      'SKIPPED_UNSUPPORTED',
      'SKIPPED_MISSING_CONTEXT',
      'SKIPPED_TRUNCATED_CONTEXT',
      'SKIPPED_DIFF_MISMATCH',
      'SKIPPED_DIFF_MISMATCH',
      'SKIPPED_PARSE_ERROR',
      'ANALYZED',
    ]);
    expect(res.findings).toHaveLength(1);
    // Ensure result does not embed raw full file content
    expect(JSON.stringify(res)).not.toContain('export function ok(v: string)');

    // Also verify a rule exception isolates that file and sanitizes any error details
    const faultRes = analyzeStaticFiles(
      [
        {
          filePath: 'src/valid.ts',
          sourceContent: 'export function ok(v: string) {\n  eval(v);\n}',
          parsedDiff: validDiff,
          contextTruncated: false,
        },
      ],
      { rules: [throwingRule] },
    );
    expect(faultRes.skippedFileCount).toBe(1);
    expect(faultRes.fileOutcomes[0]?.status).toBe('SKIPPED_RULE_ERROR');
    expect(faultRes.fileOutcomes[0]?.skipReason).not.toContain('1234567890');
  });

  it('integrates seamlessly with Milestone 3 selectAndBudgetReviewFiles and preserves deterministic sorting', () => {
    const fileBCode = ['export function run(x: string) {', '  eval(x);', '}'].join('\n');
    const fileACode = [
      'export function check(n: number) {',
      '  if (n === NaN) { return false; }',
      '  return true;',
      '}',
    ].join('\n');

    const changedFiles: PullRequestChangedFileDto[] = [
      {
        filePath: 'src/z-runner.ts',
        previousFilename: null,
        status: 'added',
        additions: 3,
        deletions: 0,
        changes: 3,
        patch: '@@ -0,0 +1,3 @@\n+export function run(x: string) {\n+  eval(x);\n+}',
        patchBytes: 60,
        patchTruncatedByGitHub: false,
      },
      {
        filePath: 'src/a-validator.ts',
        previousFilename: null,
        status: 'added',
        additions: 4,
        deletions: 0,
        changes: 4,
        patch:
          '@@ -0,0 +1,4 @@\n+export function check(n: number) {\n+  if (n === NaN) { return false; }\n+  return true;\n+}',
        patchBytes: 90,
        patchTruncatedByGitHub: false,
      },
    ];

    const contexts = new Map<string, PinnedFileContextDto>([
      [
        'src/z-runner.ts',
        {
          filePath: 'src/z-runner.ts',
          commitSha: '1111111111111111111111111111111111111111',
          content: fileBCode,
          byteLength: Buffer.byteLength(fileBCode, 'utf8'),
          truncated: false,
        },
      ],
      [
        'src/a-validator.ts',
        {
          filePath: 'src/a-validator.ts',
          commitSha: '1111111111111111111111111111111111111111',
          content: fileACode,
          byteLength: Buffer.byteLength(fileACode, 'utf8'),
          truncated: false,
        },
      ],
    ]);

    const selection = selectAndBudgetReviewFiles({
      files: changedFiles,
      manifestTruncatedByGitHubLimit: false,
      budgets: {
        maxChangedFilesManifest: 3000,
        maxFilesAnalyzed: 50,
        maxPatchBytes: 102400,
        maxFileContextBytes: 204800,
        maxTotalReviewBytes: 524288,
        maxTotalAiInputTokens: 30000,
      },
      pinnedContexts: contexts,
    });

    const result = analyzeSelectedReviewFiles(selection.selectedFiles);
    expect(result.analyzedFileCount).toBe(2);
    expect(result.skippedFileCount).toBe(0);
    expect(result.findings).toHaveLength(2);
    // Deterministic sorting ensures src/a-validator.ts precedes src/z-runner.ts
    expect(result.findings[0]?.filePath).toBe('src/a-validator.ts');
    expect(result.findings[0]?.ruleId).toBe('REL002');
    expect(result.findings[1]?.filePath).toBe('src/z-runner.ts');
    expect(result.findings[1]?.ruleId).toBe('SEC002');
  });

  it('includes PR_REVIEW in SUPPORTED_EVENT_TYPES once Milestone 6 orchestration is enabled', () => {
    expect(SUPPORTED_EVENT_TYPES).toEqual(['PR_REVIEW', 'BRANCH_PUSH', 'BRANCH_PUSH_CONTINUE']);
  });
});
