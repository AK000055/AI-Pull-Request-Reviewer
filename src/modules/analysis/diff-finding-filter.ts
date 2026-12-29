import type { DiffLineMap } from '../../types/diff.types.js';
import type {
  DiffTokenSpan,
  ParsedDiffSyntaxProvenance,
} from '../../utils/diff-syntax-provenance.js';
import { tryNormalizeRepoRelativePath } from '../../utils/path-safety.js';
import type {
  StaticFindingCandidate,
  StaticFindingProvenanceStatus,
  StaticSyntaxSpan,
} from './analysis.types.js';

export interface DiffValidationResult {
  retained: StaticFindingCandidate[];
  discardedCount: number;
}

interface AnchoredTokenHit {
  line: number;
  column: number;
  endColumn: number;
}

function getZeroBasedLineColumnRange(
  span: StaticSyntaxSpan,
  lineNumber: number,
  startLine: number,
  endLine: number,
): { startCol0: number; endCol0: number } {
  // StaticSyntaxSpan uses 1-based inclusive columns; DiffTokenSpan uses 0-based [start, end).
  const startCol0 = lineNumber === startLine ? Math.max(0, Math.trunc(span.column) - 1) : 0;
  const endCol0 =
    lineNumber === endLine
      ? Math.max(startCol0 + 1, Math.trunc(span.endColumn))
      : Number.MAX_SAFE_INTEGER;
  return { startCol0, endCol0 };
}

function lineSpansOverlap(
  tokenSpans: ReadonlyArray<DiffTokenSpan> | undefined,
  startCol0: number,
  endCol0: number,
): boolean {
  if (!tokenSpans || tokenSpans.length === 0) {
    return false;
  }
  return tokenSpans.some(
    (tok) => !tok.isTrivialDelimiter && tok.startColumn < endCol0 && tok.endColumn > startCol0,
  );
}

function classifySpanOnAddedLine(
  span: StaticSyntaxSpan,
  lineNumber: number,
  startLine: number,
  endLine: number,
  diffProvenance: ParsedDiffSyntaxProvenance | undefined,
): StaticFindingProvenanceStatus {
  if (!diffProvenance || !diffProvenance.isJsTs) {
    return 'uncertain';
  }
  if (
    diffProvenance.ambiguousLines.has(lineNumber) ||
    diffProvenance.fallbackBudgetExceededLines.has(lineNumber)
  ) {
    return 'uncertain';
  }

  const { startCol0, endCol0 } = getZeroBasedLineColumnRange(span, lineNumber, startLine, endLine);
  const hasIntroduced = lineSpansOverlap(
    diffProvenance.introducedSpansByLine.get(lineNumber),
    startCol0,
    endCol0,
  );
  if (hasIntroduced) {
    return 'introduced';
  }

  const hasAmbiguous = lineSpansOverlap(
    diffProvenance.ambiguousSpansByLine.get(lineNumber),
    startCol0,
    endCol0,
  );
  if (hasAmbiguous) {
    return 'uncertain';
  }

  return 'modified_or_relocated';
}

const PROVENANCE_RANK: Readonly<Record<StaticFindingProvenanceStatus, number>> = {
  introduced: 0,
  uncertain: 1,
  modified_or_relocated: 2,
};

function findBestAddedTokenHit(
  spans: ReadonlyArray<StaticSyntaxSpan>,
  lineMap: DiffLineMap,
  diffProvenance: ParsedDiffSyntaxProvenance | undefined,
  preferredRange?: { startLine: number; endLine: number },
): { hit: AnchoredTokenHit; provenanceStatus: StaticFindingProvenanceStatus } | null {
  let bestHit: AnchoredTokenHit | null = null;
  let bestStatus: StaticFindingProvenanceStatus | null = null;
  let aggregateStatus: StaticFindingProvenanceStatus | null = null;

  for (const span of spans) {
    const startLine = Math.trunc(span.line);
    const endLine = Math.max(startLine, Math.trunc(span.endLine));
    if (!Number.isSafeInteger(startLine) || startLine < 1) {
      continue;
    }

    for (let current = startLine; current <= endLine; current += 1) {
      if (!lineMap.validRightSideLines.has(current)) {
        continue;
      }
      if (
        preferredRange !== undefined &&
        (current < preferredRange.startLine || current > preferredRange.endLine)
      ) {
        continue;
      }

      const col = current === startLine ? Math.max(1, Math.trunc(span.column)) : 1;
      const endCol = current === endLine ? Math.max(col, Math.trunc(span.endColumn)) : col;
      const lineStatus = classifySpanOnAddedLine(span, current, startLine, endLine, diffProvenance);

      if (
        aggregateStatus === null ||
        PROVENANCE_RANK[lineStatus] < PROVENANCE_RANK[aggregateStatus]
      ) {
        aggregateStatus = lineStatus;
      }

      const isBetterAnchor =
        bestHit === null ||
        bestStatus === null ||
        PROVENANCE_RANK[lineStatus] < PROVENANCE_RANK[bestStatus] ||
        (lineStatus === bestStatus &&
          (current < bestHit.line || (current === bestHit.line && col < bestHit.column)));

      if (isBetterAnchor) {
        bestHit = { line: current, column: col, endColumn: endCol };
        bestStatus = lineStatus;
      }
    }
  }

  if (bestHit === null || aggregateStatus === null) {
    return null;
  }
  return { hit: bestHit, provenanceStatus: aggregateStatus };
}

/**
 * Validates and anchors static finding candidates strictly against eligible added
 * RIGHT-side syntax tokens in the file's `DiffLineMap`, classifying deleted-vs-added
 * provenance via the shared syntax-only `src/utils/diff-syntax-provenance.ts` engine.
 *
 * - Discards candidates whose file path does not match the supplied diff map.
 * - Requires at least one participating non-trivia syntax token span to intersect
 *   `lineMap.validRightSideLines` (so inserted blank lines, comments, whitespace-only
 *   changes, or unrelated options/statements elsewhere in an AST node cannot trigger).
 * - Never claims an existing/relocated or ambiguous finding was newly introduced:
 *   - `introduced`: participating non-trivia token demonstrably introduced by the PR.
 *   - `modified_or_relocated`: participating tokens matched deleted lines (e.g. reordered code).
 *   - `uncertain`: ambiguous/duplicate optimal alignment, budget exhaustion, or no diff provenance supplied.
 * - Anchors deterministically to the earliest preferred added token inside `[line, endLine]`,
 *   falling back to external participating spans (e.g. modified same-block variable initializers).
 */
export function filterAndAnchorFindingsToDiff(
  candidates: ReadonlyArray<StaticFindingCandidate>,
  lineMap: DiffLineMap,
  diffProvenance?: ParsedDiffSyntaxProvenance,
): DiffValidationResult {
  const normalizedMapPath = tryNormalizeRepoRelativePath(lineMap.filePath);
  if (normalizedMapPath === null || lineMap.validRightSideLines.size === 0) {
    return {
      retained: [],
      discardedCount: candidates.length,
    };
  }

  const retained: StaticFindingCandidate[] = [];
  let discardedCount = 0;

  for (const candidate of candidates) {
    const normalizedCandidatePath = tryNormalizeRepoRelativePath(candidate.filePath);
    if (normalizedCandidatePath === null || normalizedCandidatePath !== normalizedMapPath) {
      discardedCount += 1;
      continue;
    }

    const startLine = Math.trunc(candidate.line);
    const endLine = Math.max(startLine, Math.trunc(candidate.endLine));
    if (!Number.isSafeInteger(startLine) || startLine < 1) {
      discardedCount += 1;
      continue;
    }

    // When explicit non-trivia syntax provenance spans are supplied (including `[]`), enforce them strictly.
    // Fallback to candidate line bounds only for manually constructed unit-test candidates omitting `provenanceSpans`.
    const effectiveSpans: ReadonlyArray<StaticSyntaxSpan> =
      candidate.provenanceSpans !== undefined
        ? candidate.provenanceSpans
        : [
            {
              line: startLine,
              endLine,
              column: candidate.column,
              endColumn: candidate.endColumn,
            },
          ];

    const best =
      findBestAddedTokenHit(effectiveSpans, lineMap, diffProvenance, { startLine, endLine }) ??
      findBestAddedTokenHit(effectiveSpans, lineMap, diffProvenance);
    if (best === null || !lineMap.validRightSideLines.has(best.hit.line)) {
      discardedCount += 1;
      continue;
    }

    const anchorWithinCandidateRange = best.hit.line >= startLine && best.hit.line <= endLine;
    const anchoredEndLine = anchorWithinCandidateRange
      ? Math.max(best.hit.line, endLine)
      : best.hit.line;

    retained.push({
      ...candidate,
      filePath: normalizedCandidatePath,
      line: best.hit.line,
      endLine: anchoredEndLine,
      column: best.hit.column,
      endColumn: best.hit.endColumn,
      provenanceStatus: best.provenanceStatus,
    });
  }

  return {
    retained,
    discardedCount,
  };
}
