import type {
  DiffFileStatus,
  DiffHunk,
  DiffLine,
  DiffParseStatus,
  ParsedFileDiff,
} from '../../types/diff.types.js';
import type { PullRequestChangedFileDto } from '../../types/review.types.js';
import { tryNormalizeRepoRelativePath } from '../../utils/path-safety.js';
import { buildDiffLineMap } from './diff-line-map.js';

const HUNK_HEADER_REGEX = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?:.*)?$/;
const BINARY_PATCH_REGEX = /(?:^Binary files .+ differ$|^GIT binary patch$)/m;
const METADATA_HEADER_PREFIXES = [
  'diff --git ',
  'index ',
  '--- ',
  '+++ ',
  'new file mode ',
  'deleted file mode ',
  'old mode ',
  'new mode ',
  'similarity index ',
  'dissimilarity index ',
  'rename from ',
  'rename to ',
  'copy from ',
  'copy to ',
];

interface ActiveHunkState {
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  header: string;
  lines: DiffLine[];
  hasNoNewlineMarker: boolean;
  currentOldLine: number;
  currentNewLine: number;
  observedOldLines: number;
  observedNewLines: number;
}

export interface ParseUnifiedDiffInput {
  filePath: string;
  previousFilename?: string | null;
  status: DiffFileStatus;
  patch: string | null;
  patchTruncatedByGitHub?: boolean;
}

function isMetadataLine(line: string): boolean {
  return METADATA_HEADER_PREFIXES.some((prefix) => line.startsWith(prefix));
}

function finalizeActiveHunk(
  active: ActiveHunkState,
  hunks: DiffHunk[],
  warnings: string[],
): { truncated: boolean; malformed: boolean } {
  let truncated = false;
  let malformed = false;

  if (active.observedOldLines < active.oldCount || active.observedNewLines < active.newCount) {
    truncated = true;
    warnings.push(
      `Hunk "${active.header}" incomplete: expected (${String(active.oldCount)}, ${String(active.newCount)}) lines, parsed (${String(active.observedOldLines)}, ${String(active.observedNewLines)})`,
    );
  } else if (
    active.observedOldLines > active.oldCount ||
    active.observedNewLines > active.newCount
  ) {
    malformed = true;
    warnings.push(
      `Hunk "${active.header}" line count overflow: expected (${String(active.oldCount)}, ${String(active.newCount)}), parsed (${String(active.observedOldLines)}, ${String(active.observedNewLines)})`,
    );
  }

  hunks.push({
    oldStart: active.oldStart,
    oldCount: active.oldCount,
    newStart: active.newStart,
    newCount: active.newCount,
    header: active.header,
    lines: active.lines,
    hasNoNewlineMarker: active.hasNoNewlineMarker,
  });

  return { truncated, malformed };
}

/**
 * Pure deterministic unified diff parser supporting multi-hunk non-continuous line jumps,
 * renames, additions, deletions, no-newline markers, binary detection, truncation, and
 * malformed hunk headers.
 */
export function parseUnifiedDiff(input: ParseUnifiedDiffInput): ParsedFileDiff {
  const safePath = tryNormalizeRepoRelativePath(input.filePath) ?? input.filePath;
  const safePrev =
    input.previousFilename !== undefined && input.previousFilename !== null
      ? (tryNormalizeRepoRelativePath(input.previousFilename) ?? input.previousFilename)
      : null;

  const warnings: string[] = [];
  const patch = input.patch;
  const patchBytes = patch !== null ? Buffer.byteLength(patch, 'utf8') : 0;

  if (patch === null || patch.trim().length === 0) {
    return {
      filePath: safePath,
      previousFilename: safePrev,
      status: input.status,
      parseStatus: input.patchTruncatedByGitHub ? 'truncated' : 'empty_patch',
      hunks: [],
      lineMap: buildDiffLineMap(safePath, []),
      additions: 0,
      deletions: 0,
      patchBytes,
      parseWarnings: [],
    };
  }

  if (patch.includes('\0') || BINARY_PATCH_REGEX.test(patch)) {
    return {
      filePath: safePath,
      previousFilename: safePrev,
      status: input.status,
      parseStatus: 'binary',
      hunks: [],
      lineMap: buildDiffLineMap(safePath, []),
      additions: 0,
      deletions: 0,
      patchBytes,
      parseWarnings: ['Binary patch content omitted from diff line map'],
    };
  }

  const rawLines = patch.split('\n');
  // Ignore final empty element produced by a trailing newline
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') {
    rawLines.pop();
  }

  const hunks: DiffHunk[] = [];
  let active: ActiveHunkState | null = null;
  let additions = 0;
  let deletions = 0;
  let hasTruncated = Boolean(input.patchTruncatedByGitHub);
  let hasMalformed = false;
  let seenOnlyMetadata = true;

  for (const rawLine of rawLines) {
    const line = rawLine.replace(/\r$/, '');

    if (line.startsWith('@@')) {
      seenOnlyMetadata = false;
      if (active) {
        const res = finalizeActiveHunk(active, hunks, warnings);
        if (res.truncated) hasTruncated = true;
        if (res.malformed) hasMalformed = true;
        active = null;
      }

      const match = HUNK_HEADER_REGEX.exec(line);
      if (!match?.[1] || !match[3]) {
        hasMalformed = true;
        warnings.push(`Malformed hunk header: "${line.slice(0, 80)}"`);
        continue;
      }

      const oldStart = Number.parseInt(match[1], 10);
      const oldCount = match[2] !== undefined ? Number.parseInt(match[2], 10) : 1;
      const newStart = Number.parseInt(match[3], 10);
      const newCount = match[4] !== undefined ? Number.parseInt(match[4], 10) : 1;

      active = {
        oldStart,
        oldCount,
        newStart,
        newCount,
        header: line,
        lines: [],
        hasNoNewlineMarker: false,
        currentOldLine: oldStart,
        currentNewLine: newStart,
        observedOldLines: 0,
        observedNewLines: 0,
      };
      continue;
    }

    if (!active) {
      if (isMetadataLine(line) || line.length === 0) {
        continue;
      }
      seenOnlyMetadata = false;
      if (line === '...' || line === '[truncated]') {
        hasTruncated = true;
        warnings.push('Patch contains explicit truncation marker outside hunk');
        continue;
      }
      hasMalformed = true;
      warnings.push(`Unexpected content outside hunk: "${line.slice(0, 80)}"`);
      continue;
    }

    seenOnlyMetadata = false;

    if (line.startsWith('+')) {
      active.lines.push({
        type: 'add',
        oldLineNumber: null,
        newLineNumber: active.currentNewLine,
        content: line.slice(1),
      });
      active.currentNewLine += 1;
      active.observedNewLines += 1;
      additions += 1;
      continue;
    }

    if (line.startsWith('-')) {
      active.lines.push({
        type: 'delete',
        oldLineNumber: active.currentOldLine,
        newLineNumber: null,
        content: line.slice(1),
      });
      active.currentOldLine += 1;
      active.observedOldLines += 1;
      deletions += 1;
      continue;
    }

    if (line.startsWith(' ')) {
      active.lines.push({
        type: 'context',
        oldLineNumber: active.currentOldLine,
        newLineNumber: active.currentNewLine,
        content: line.slice(1),
      });
      active.currentOldLine += 1;
      active.currentNewLine += 1;
      active.observedOldLines += 1;
      active.observedNewLines += 1;
      continue;
    }

    if (line === '\\ No newline at end of file') {
      active.hasNoNewlineMarker = true;
      continue;
    }

    if (line === '...' || line === '[truncated]') {
      hasTruncated = true;
      warnings.push(`Patch truncated inside hunk "${active.header}"`);
      continue;
    }

    if (
      line === '' &&
      active.observedOldLines < active.oldCount &&
      active.observedNewLines < active.newCount
    ) {
      active.lines.push({
        type: 'context',
        oldLineNumber: active.currentOldLine,
        newLineNumber: active.currentNewLine,
        content: '',
      });
      active.currentOldLine += 1;
      active.currentNewLine += 1;
      active.observedOldLines += 1;
      active.observedNewLines += 1;
      continue;
    }

    hasMalformed = true;
    warnings.push(`Malformed diff line inside hunk "${active.header}": "${line.slice(0, 80)}"`);
  }

  if (active) {
    const res = finalizeActiveHunk(active, hunks, warnings);
    if (res.truncated) hasTruncated = true;
    if (res.malformed) hasMalformed = true;
  }

  let parseStatus: DiffParseStatus = 'parsed';
  if (hunks.length === 0) {
    if (hasTruncated) {
      parseStatus = 'truncated';
    } else if (hasMalformed || !seenOnlyMetadata) {
      parseStatus = 'malformed';
    } else {
      parseStatus = 'empty_patch';
    }
  } else if (hasMalformed) {
    parseStatus = 'malformed';
  } else if (hasTruncated) {
    parseStatus = 'truncated';
  }

  return {
    filePath: safePath,
    previousFilename: safePrev,
    status: input.status,
    parseStatus,
    hunks,
    lineMap: buildDiffLineMap(safePath, hunks),
    additions,
    deletions,
    patchBytes,
    parseWarnings: warnings,
  };
}

/**
 * Convenience wrapper parsing a GitHub changed-file DTO directly.
 */
export function parseChangedFileDiff(file: PullRequestChangedFileDto): ParsedFileDiff {
  return parseUnifiedDiff({
    filePath: file.filePath,
    previousFilename: file.previousFilename,
    status: file.status,
    patch: file.patch,
    patchTruncatedByGitHub: file.patchTruncatedByGitHub,
  });
}
