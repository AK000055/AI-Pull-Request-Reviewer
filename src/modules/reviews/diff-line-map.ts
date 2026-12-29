import type { DiffHunk, DiffLine, DiffLineMap } from '../../types/diff.types.js';

/**
 * Builds deterministic line lookup structures from parsed unified diff hunks.
 * Populates added lines, deleted old lines, hunk ranges, and eligible RIGHT-side
 * inline comment locations (added and modified lines on the new revision).
 */
export function buildDiffLineMap(filePath: string, hunks: ReadonlyArray<DiffHunk>): DiffLineMap {
  const changedNewLines = new Set<number>();
  const addedNewLines = new Set<number>();
  const deletedOldLines = new Set<number>();
  const validRightSideLines = new Map<number, DiffLine>();
  const hunkRanges: Array<{
    oldStart: number;
    oldEnd: number;
    newStart: number;
    newEnd: number;
  }> = [];

  for (const hunk of hunks) {
    const oldEnd = hunk.oldCount > 0 ? hunk.oldStart + hunk.oldCount - 1 : hunk.oldStart;
    const newEnd = hunk.newCount > 0 ? hunk.newStart + hunk.newCount - 1 : hunk.newStart;
    hunkRanges.push({
      oldStart: hunk.oldStart,
      oldEnd,
      newStart: hunk.newStart,
      newEnd,
    });

    for (const line of hunk.lines) {
      if (line.type === 'add' && line.newLineNumber !== null) {
        addedNewLines.add(line.newLineNumber);
        changedNewLines.add(line.newLineNumber);
        validRightSideLines.set(line.newLineNumber, line);
      } else if (line.type === 'delete' && line.oldLineNumber !== null) {
        deletedOldLines.add(line.oldLineNumber);
      }
    }
  }

  return {
    filePath,
    changedNewLines,
    addedNewLines,
    deletedOldLines,
    validRightSideLines,
    hunkRanges,
  };
}

/**
 * Returns true if the specified RIGHT-side line number is eligible for an inline review comment
 * under the parsed diff hunks for this file.
 */
export function isValidRightSideCommentLine(lineMap: DiffLineMap, newLineNumber: number): boolean {
  return lineMap.validRightSideLines.has(newLineNumber);
}
