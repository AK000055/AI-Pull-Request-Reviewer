export type DiffLineType = 'context' | 'add' | 'delete';

export type DiffFileStatus = 'added' | 'removed' | 'modified' | 'renamed' | 'copied' | 'changed';

export type DiffParseStatus = 'parsed' | 'empty_patch' | 'binary' | 'truncated' | 'malformed';

export interface DiffLine {
  type: DiffLineType;
  oldLineNumber: number | null;
  newLineNumber: number | null;
  content: string;
}

export interface DiffHunk {
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  header: string;
  lines: ReadonlyArray<DiffLine>;
  hasNoNewlineMarker: boolean;
}

export interface DiffLineMap {
  filePath: string;
  changedNewLines: ReadonlySet<number>;
  addedNewLines: ReadonlySet<number>;
  deletedOldLines: ReadonlySet<number>;
  /**
   * Maps eligible RIGHT-side line numbers (added lines in GitHub PR diffs) to their parsed DiffLine.
   */
  validRightSideLines: ReadonlyMap<number, DiffLine>;
  hunkRanges: ReadonlyArray<{
    oldStart: number;
    oldEnd: number;
    newStart: number;
    newEnd: number;
  }>;
}

export interface ParsedFileDiff {
  filePath: string;
  previousFilename: string | null;
  status: DiffFileStatus;
  parseStatus: DiffParseStatus;
  hunks: ReadonlyArray<DiffHunk>;
  lineMap: DiffLineMap;
  additions: number;
  deletions: number;
  patchBytes: number;
  parseWarnings: ReadonlyArray<string>;
}
