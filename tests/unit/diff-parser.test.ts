import { describe, expect, it } from 'vitest';
import {
  buildDiffLineMap,
  isValidRightSideCommentLine,
} from '../../src/modules/reviews/diff-line-map.js';
import { parseChangedFileDiff, parseUnifiedDiff } from '../../src/modules/reviews/diff-parser.js';

describe('Unified Diff Parser & DiffLineMap (Phase 2)', () => {
  it('parses newly added files cleanly and maps every RIGHT-side added line', () => {
    const parsed = parseUnifiedDiff({
      filePath: 'src/new-feature.ts',
      status: 'added',
      patch: [
        '@@ -0,0 +1,3 @@',
        '+export function greet(name: string): string {',
        '+  return `Hello, ${name}`;',
        '+}',
      ].join('\n'),
    });

    expect(parsed.parseStatus).toBe('parsed');
    expect(parsed.status).toBe('added');
    expect(parsed.additions).toBe(3);
    expect(parsed.deletions).toBe(0);
    expect(parsed.hunks).toHaveLength(1);
    expect(parsed.hunks[0]?.lines.map((l) => [l.type, l.oldLineNumber, l.newLineNumber])).toEqual([
      ['add', null, 1],
      ['add', null, 2],
      ['add', null, 3],
    ]);
    expect(isValidRightSideCommentLine(parsed.lineMap, 1)).toBe(true);
    expect(isValidRightSideCommentLine(parsed.lineMap, 2)).toBe(true);
    expect(isValidRightSideCommentLine(parsed.lineMap, 3)).toBe(true);
    expect(isValidRightSideCommentLine(parsed.lineMap, 4)).toBe(false);
  });

  it('parses deleted files cleanly with empty valid RIGHT-side lines and populated deletedOldLines', () => {
    const parsed = parseUnifiedDiff({
      filePath: 'src/deprecated.ts',
      status: 'removed',
      patch: [
        '@@ -1,2 +0,0 @@',
        '-export const OLD_FLAG = true;',
        '-export function legacy() {}',
      ].join('\n'),
    });

    expect(parsed.parseStatus).toBe('parsed');
    expect(parsed.status).toBe('removed');
    expect(parsed.additions).toBe(0);
    expect(parsed.deletions).toBe(2);
    expect([...parsed.lineMap.deletedOldLines]).toEqual([1, 2]);
    expect(parsed.lineMap.validRightSideLines.size).toBe(0);
    expect(isValidRightSideCommentLine(parsed.lineMap, 1)).toBe(false);
  });

  it('preserves non-continuous line jumps across multiple hunks in modified files', () => {
    const parsed = parseUnifiedDiff({
      filePath: 'src/service/auth.ts',
      status: 'modified',
      patch: [
        '@@ -10,3 +10,4 @@ import { hash } from "./crypto";',
        ' const a = 1;',
        '-const b = 2;',
        '+const b = 3;',
        '+const c = 4;',
        ' const d = 5;',
        '@@ -80,3 +81,3 @@ export function verify() {',
        '   const ok = check();',
        '-  return false;',
        '+  return ok;',
        ' }',
      ].join('\n'),
    });

    expect(parsed.parseStatus).toBe('parsed');
    expect(parsed.hunks).toHaveLength(2);
    expect(parsed.lineMap.hunkRanges).toEqual([
      { oldStart: 10, oldEnd: 12, newStart: 10, newEnd: 13 },
      { oldStart: 80, oldEnd: 82, newStart: 81, newEnd: 83 },
    ]);

    expect([...parsed.lineMap.addedNewLines]).toEqual([11, 12, 82]);
    expect([...parsed.lineMap.deletedOldLines]).toEqual([11, 81]);
    // Context lines (10, 13, 81, 83) MUST NOT be treated as RIGHT-side added comment lines
    expect(isValidRightSideCommentLine(parsed.lineMap, 10)).toBe(false);
    expect(isValidRightSideCommentLine(parsed.lineMap, 11)).toBe(true);
    expect(isValidRightSideCommentLine(parsed.lineMap, 12)).toBe(true);
    expect(isValidRightSideCommentLine(parsed.lineMap, 13)).toBe(false);
    expect(isValidRightSideCommentLine(parsed.lineMap, 50)).toBe(false);
    expect(isValidRightSideCommentLine(parsed.lineMap, 82)).toBe(true);
  });

  it('tracks previousFilename for renamed files with and without hunks', () => {
    const pureRename = parseUnifiedDiff({
      filePath: 'src/core/renamed.ts',
      previousFilename: 'src/legacy/old.ts',
      status: 'renamed',
      patch: null,
    });
    expect(pureRename.parseStatus).toBe('empty_patch');
    expect(pureRename.previousFilename).toBe('src/legacy/old.ts');

    const modifiedRename = parseChangedFileDiff({
      filePath: 'src/core/renamed.ts',
      previousFilename: 'src/legacy/old.ts',
      status: 'renamed',
      additions: 1,
      deletions: 1,
      changes: 2,
      patch: ['@@ -1,1 +1,1 @@', '-export const x = 1;', '+export const x = 2;'].join('\n'),
      patchBytes: 50,
      patchTruncatedByGitHub: false,
    });
    expect(modifiedRename.parseStatus).toBe('parsed');
    expect(modifiedRename.previousFilename).toBe('src/legacy/old.ts');
    expect(isValidRightSideCommentLine(modifiedRename.lineMap, 1)).toBe(true);
  });

  it('handles GitHub metadata prefixes, CRLF line endings, and no-newline markers cleanly', () => {
    const parsed = parseUnifiedDiff({
      filePath: 'src/crlf.ts',
      status: 'modified',
      patch: [
        'diff --git a/src/crlf.ts b/src/crlf.ts',
        'index 1111111..2222222 100644',
        '--- a/src/crlf.ts',
        '+++ b/src/crlf.ts',
        '@@ -1 +1,2 @@',
        '-const oldVal = 1;',
        '\\ No newline at end of file',
        '+const newVal = 1;',
        '+const addedVal = 2;',
        '\\ No newline at end of file',
      ].join('\r\n'),
    });

    expect(parsed.parseStatus).toBe('parsed');
    expect(parsed.hunks).toHaveLength(1);
    expect(parsed.hunks[0]?.hasNoNewlineMarker).toBe(true);
    expect([...parsed.lineMap.addedNewLines]).toEqual([1, 2]);
    expect([...parsed.lineMap.deletedOldLines]).toEqual([1]);
  });

  it('detects empty patches, binary markers, malformed hunk headers, and truncated patches without crashing', () => {
    const emptyPatch = parseUnifiedDiff({
      filePath: 'src/empty.ts',
      status: 'modified',
      patch: '   ',
    });
    expect(emptyPatch.parseStatus).toBe('empty_patch');

    const binaryPatch = parseUnifiedDiff({
      filePath: 'assets/logo.png',
      status: 'modified',
      patch: 'Binary files a/assets/logo.png and b/assets/logo.png differ',
    });
    expect(binaryPatch.parseStatus).toBe('binary');

    const malformedHeader = parseUnifiedDiff({
      filePath: 'src/broken.ts',
      status: 'modified',
      patch: ['@@ -abc +def @@', '+broken'].join('\n'),
    });
    expect(malformedHeader.parseStatus).toBe('malformed');
    expect(malformedHeader.parseWarnings.length).toBeGreaterThan(0);

    const truncatedByCount = parseUnifiedDiff({
      filePath: 'src/partial.ts',
      status: 'modified',
      patch: ['@@ -1,4 +1,4 @@', ' line 1', '+added line 2'].join('\n'),
    });
    expect(truncatedByCount.parseStatus).toBe('truncated');
    expect(truncatedByCount.hunks).toHaveLength(1);
    expect(isValidRightSideCommentLine(truncatedByCount.lineMap, 2)).toBe(true);

    const truncatedFlag = parseUnifiedDiff({
      filePath: 'src/github-truncated.ts',
      status: 'modified',
      patch: ['@@ -1,1 +1,1 @@', '-a', '+b'].join('\n'),
      patchTruncatedByGitHub: true,
    });
    expect(truncatedFlag.parseStatus).toBe('truncated');

    // Also verifies standalone buildDiffLineMap helper directly
    const lineMap = buildDiffLineMap('src/sample.ts', parsedHunksSample());
    expect(lineMap.changedNewLines.has(5)).toBe(true);
    expect(isValidRightSideCommentLine(lineMap, 5)).toBe(true);
  });
});

function parsedHunksSample() {
  return [
    {
      oldStart: 4,
      oldCount: 2,
      newStart: 4,
      newCount: 3,
      header: '@@ -4,2 +4,3 @@',
      hasNoNewlineMarker: false,
      lines: [
        { type: 'context' as const, oldLineNumber: 4, newLineNumber: 4, content: 'a' },
        { type: 'add' as const, oldLineNumber: null, newLineNumber: 5, content: 'b' },
        { type: 'context' as const, oldLineNumber: 5, newLineNumber: 6, content: 'c' },
      ],
    },
  ];
}
