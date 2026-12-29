import ts from 'typescript';
import type { DiffLine, ParsedFileDiff } from '../types/diff.types.js';

export const MAX_LCS_CELLS = 250_000;
export const DEFAULT_MAX_MYERS_EDIT_DISTANCE = 256;
export const DEFAULT_MAX_LCS_OPERATIONS = 1_500_000;
const MAX_MYERS_UNIQUENESS_STATES = 25_000;
/**
 * Legacy alias retained for option/test compatibility. Bounds exact DP and exact Myers operations;
 * approximate greedy matching has been completely removed in Milestone 5.1.5.
 */
export const DEFAULT_MAX_LCS_FALLBACK_OPERATIONS = DEFAULT_MAX_LCS_OPERATIONS;

const TRIVIAL_DELIMITER_KINDS = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.SemicolonToken,
  ts.SyntaxKind.CommaToken,
  ts.SyntaxKind.OpenBraceToken,
  ts.SyntaxKind.CloseBraceToken,
]);

// Punctuation excluded from Stage 1b line-similarity scoring so boilerplate syntax like `();`
// cannot force unrelated call statements (`eval(alpha, 1);` vs `eval(brandNewSink);`) to pair or tie.
const LINE_PAIR_PUNCTUATION_KINDS = new Set<ts.SyntaxKind>([
  ...TRIVIAL_DELIMITER_KINDS,
  ts.SyntaxKind.OpenParenToken,
  ts.SyntaxKind.CloseParenToken,
  ts.SyntaxKind.OpenBracketToken,
  ts.SyntaxKind.CloseBracketToken,
  ts.SyntaxKind.DotToken,
]);

export type LcsAlignmentAlgorithm = 'trivial' | 'exact_dp' | 'exact_myers' | 'ambiguous';

export interface LcsMatchStats {
  exactDpInvocations: number;
  exactMyersInvocations: number;
  myersOperations: number;
  totalOperations: number;
  ambiguousGroups: number;
  /** Always `0`: approximate greedy fallback was eliminated in Milestone 5.1.5. */
  fallbackInvocations: number;
  fallbackOperations: number;
  fallbackBudgetExceeded: boolean;
  lcsMatrixCellsUsed: number;
}

export interface BoundedLcsResult {
  readonly matchedLeftIndices: Set<number>;
  readonly matchedRightIndices: Set<number>;
  readonly ambiguousRightIndices: Set<number>;
  readonly hasNonUniqueOptimalAlignment: boolean;
  readonly algorithm: LcsAlignmentAlgorithm;
  readonly isExact: boolean;
  readonly ambiguous: boolean;
  readonly editDistance: number | null;
  readonly operations: number;
  readonly usedFallback: boolean;
  readonly fallbackOperations: number;
  readonly budgetExceeded: boolean;
}

export interface DiffTokenSpan {
  readonly kind: ts.SyntaxKind;
  readonly semanticKey: string;
  readonly lineNumber: number;
  readonly startColumn: number;
  readonly endColumn: number;
  readonly isTrivialDelimiter: boolean;
}

export interface ParsedDiffSyntaxProvenance {
  readonly isJsTs: boolean;
  readonly isAddedFile: boolean;
  readonly introducedSpansByLine: ReadonlyMap<number, ReadonlyArray<DiffTokenSpan>>;
  readonly ambiguousSpansByLine: ReadonlyMap<number, ReadonlyArray<DiffTokenSpan>>;
  readonly allTokensByAddedLine: ReadonlyMap<number, ReadonlyArray<DiffTokenSpan>>;
  readonly ambiguousLines: ReadonlySet<number>;
  readonly fallbackBudgetExceededLines: ReadonlySet<number>;
  readonly stats: LcsMatchStats;
}

export interface BuildDiffProvenanceOptions {
  /** Per-replacement-group exact DP + Myers operation cap. */
  readonly maxOperationsPerGroup?: number;
  /** Optional file-wide exact operation ceiling (defaults to max(maxOperationsPerGroup, 1_500_000)). */
  readonly maxFileOperations?: number;
  /** Maximum edit distance `D` for exact Myers O((m+n)D) LCS before marking group ambiguous. */
  readonly maxEditDistance?: number;
  /** Maximum DP cell count for Tier-1 exact 2D DP LCS. */
  readonly maxDpCells?: number;
  /** Backward-compatible alias for `maxOperationsPerGroup`. */
  readonly maxFallbackOperations?: number;
}

interface ReplacementGroup {
  readonly deletedLines: DiffLine[];
  readonly addedLines: DiffLine[];
}

interface LineOffsetEntry {
  readonly lineNumber: number;
  readonly startOffset: number;
  readonly endOffset: number;
}

interface ScannedGroupToken {
  readonly kind: ts.SyntaxKind;
  readonly semanticKey: string;
  readonly lineNumber: number;
  readonly startColumn: number;
  readonly endColumn: number;
  readonly isTrivialDelimiter: boolean;
  readonly rawStartOffset: number;
  readonly rawEndOffset: number;
}

export function isJsTsFilePath(filePath: string): boolean {
  const lower = filePath.toLowerCase();
  return (
    lower.endsWith('.js') ||
    lower.endsWith('.jsx') ||
    lower.endsWith('.ts') ||
    lower.endsWith('.tsx') ||
    lower.endsWith('.mjs') ||
    lower.endsWith('.cjs') ||
    lower.endsWith('.mts') ||
    lower.endsWith('.cts')
  );
}

export function getLanguageVariantForPath(filePath: string): ts.LanguageVariant {
  const lower = filePath.toLowerCase();
  if (lower.endsWith('.jsx') || lower.endsWith('.tsx')) {
    return ts.LanguageVariant.JSX;
  }
  return ts.LanguageVariant.Standard;
}

const SYNTAX_KIND_PREFIX_CACHE = new Map<ts.SyntaxKind, string>();

function getSyntaxKindPrefix(kind: ts.SyntaxKind): string {
  let prefix = SYNTAX_KIND_PREFIX_CACHE.get(kind);
  if (prefix === undefined) {
    prefix = `${String(kind)}:`;
    SYNTAX_KIND_PREFIX_CACHE.set(kind, prefix);
  }
  return prefix;
}

function buildSemanticTokenKey(
  kind: ts.SyntaxKind,
  tokenText: string,
  scanner: ts.Scanner,
): string {
  // Normalize string literal quotes ('...' vs "..." vs no-substitution `...`) cleanly.
  if (
    kind === ts.SyntaxKind.StringLiteral ||
    kind === ts.SyntaxKind.NoSubstitutionTemplateLiteral
  ) {
    return `STR:${scanner.getTokenValue()}`;
  }
  if (
    kind === ts.SyntaxKind.TemplateHead ||
    kind === ts.SyntaxKind.TemplateMiddle ||
    kind === ts.SyntaxKind.TemplateTail
  ) {
    return `TPL:${getSyntaxKindPrefix(kind)}${scanner.getTokenValue()}`;
  }
  if (kind === ts.SyntaxKind.NumericLiteral) {
    return `NUM:${tokenText}`;
  }
  return `${getSyntaxKindPrefix(kind)}${tokenText}`;
}

function scanDiffLineGroupTokens(
  lines: ReadonlyArray<DiffLine>,
  isAddedSide: boolean,
  languageVariant: ts.LanguageVariant,
): { tokens: ScannedGroupToken[]; lineEntries: LineOffsetEntry[] } {
  if (lines.length === 0) {
    return { tokens: [], lineEntries: [] };
  }

  const lineEntries: LineOffsetEntry[] = [];
  const parts: string[] = [];
  let cursor = 0;

  for (const line of lines) {
    const lineNumber = isAddedSide ? line.newLineNumber : line.oldLineNumber;
    const text = line.content;
    const startOffset = cursor;
    const endOffset = startOffset + text.length;
    if (lineNumber !== null) {
      lineEntries.push({ lineNumber, startOffset, endOffset });
    }
    parts.push(text);
    cursor = endOffset + 1;
  }

  if (lineEntries.length === 0) {
    return { tokens: [], lineEntries: [] };
  }

  const joinedText = parts.join('\n');
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, true, languageVariant, joinedText);
  const tokens: ScannedGroupToken[] = [];
  const templateBraceDepthStack: number[] = [];
  let currentLineIdx = 0;

  let kind = scanner.scan();
  while (kind !== ts.SyntaxKind.EndOfFileToken) {
    if (kind === ts.SyntaxKind.CloseBraceToken && templateBraceDepthStack.length > 0) {
      const topIdx = templateBraceDepthStack.length - 1;
      const topDepth = templateBraceDepthStack[topIdx] ?? 0;
      if (topDepth === 0) {
        templateBraceDepthStack.pop();
        kind = scanner.reScanTemplateToken(false);
      } else {
        templateBraceDepthStack[topIdx] = topDepth - 1;
      }
    }

    if (kind === ts.SyntaxKind.TemplateHead || kind === ts.SyntaxKind.TemplateMiddle) {
      templateBraceDepthStack.push(0);
    } else if (kind === ts.SyntaxKind.OpenBraceToken && templateBraceDepthStack.length > 0) {
      const topIdx = templateBraceDepthStack.length - 1;
      templateBraceDepthStack[topIdx] = (templateBraceDepthStack[topIdx] ?? 0) + 1;
    }

    const rawStart = scanner.getTokenStart();
    const rawEnd = scanner.getTokenEnd();
    const tokenText = scanner.getTokenText();
    const semanticKey = buildSemanticTokenKey(kind, tokenText, scanner);
    const isTrivialDelimiter = TRIVIAL_DELIMITER_KINDS.has(kind);

    while (currentLineIdx + 1 < lineEntries.length) {
      const curEntry = lineEntries[currentLineIdx];
      if (!curEntry || rawStart <= curEntry.endOffset) {
        break;
      }
      currentLineIdx += 1;
    }
    const startLineIdx = currentLineIdx;
    for (let idx = startLineIdx; idx < lineEntries.length; idx += 1) {
      const entry = lineEntries[idx];
      if (!entry) {
        continue;
      }
      if (entry.startOffset >= rawEnd && idx > startLineIdx) {
        break;
      }
      if (rawEnd <= entry.startOffset && entry.startOffset > rawStart) {
        break;
      }
      const clampedStart = Math.max(entry.startOffset, rawStart);
      const clampedEnd = Math.min(entry.endOffset, rawEnd);
      tokens.push({
        kind,
        semanticKey,
        lineNumber: entry.lineNumber,
        startColumn: Math.max(0, clampedStart - entry.startOffset),
        endColumn: Math.max(0, clampedEnd - entry.startOffset),
        isTrivialDelimiter,
        rawStartOffset: rawStart,
        rawEndOffset: rawEnd,
      });
      if (rawEnd <= entry.endOffset) {
        break;
      }
    }

    kind = scanner.scan();
  }

  return { tokens, lineEntries };
}

function buildLineTokenSignature(tokens: ReadonlyArray<ScannedGroupToken>): Map<number, string> {
  const byLine = new Map<number, string[]>();
  for (const token of tokens) {
    let arr = byLine.get(token.lineNumber);
    if (!arr) {
      arr = [];
      byLine.set(token.lineNumber, arr);
    }
    arr.push(token.semanticKey);
  }
  const signatures = new Map<number, string>();
  for (const [lineNumber, keys] of byLine.entries()) {
    signatures.set(lineNumber, keys.join('\u0001'));
  }
  return signatures;
}

/**
 * Runs a single bounded exact Myers shortest-edit-script pass on `(leftMid, rightMid)` (optionally
 * reversed when `reverse` is true) returning matched right indices inside `[0, rightMid.length)`
 * plus the bounded backward-DAG layer-fork uniqueness result.
 */
function runBoundedMyersPass(params: {
  leftKeys: ReadonlyArray<string>;
  rightKeys: ReadonlyArray<string>;
  prefix: number;
  m: number;
  n: number;
  maxEditDistance: number;
  maxOperations: number;
  reverse: boolean;
  captureLeft: boolean;
}): {
  matchedLeftMid: Set<number>;
  matchedRightMid: Set<number>;
  ambiguousRightMid: Set<number>;
  hasForkedLayer: boolean;
  editDistance: number | null;
  operations: number;
  budgetExceeded: boolean;
  uniquenessOverflow: boolean;
} {
  const {
    leftKeys,
    rightKeys,
    prefix,
    m,
    n,
    maxEditDistance,
    maxOperations,
    reverse,
    captureLeft,
  } = params;
  const leftAt = (i: number): string | undefined =>
    reverse ? leftKeys[prefix + m - 1 - i] : leftKeys[prefix + i];
  const rightAt = (j: number): string | undefined =>
    reverse ? rightKeys[prefix + n - 1 - j] : rightKeys[prefix + j];
  const origLeftIdx = (i: number): number => (reverse ? m - 1 - i : i);
  const origRightIdx = (j: number): number => (reverse ? n - 1 - j : j);

  const matchedLeftMid = new Set<number>();
  const matchedRightMid = new Set<number>();
  const ambiguousRightMid = new Set<number>();
  const maxD = Math.min(maxEditDistance, m + n);
  const offset = maxD;
  const v = new Int32Array(2 * maxD + 1);
  v.fill(-1);
  const trace: Int32Array[] = [];
  let operations = 0;
  const consumeOperation = (): boolean => {
    if (operations >= maxOperations) {
      return false;
    }
    operations += 1;
    return true;
  };
  const uniquenessBudgetExceeded = (editDistance: number) => ({
    matchedLeftMid: new Set<number>(),
    matchedRightMid: new Set<number>(),
    ambiguousRightMid: new Set<number>(),
    hasForkedLayer: true,
    editDistance,
    operations,
    budgetExceeded: true,
    uniquenessOverflow: true,
  });

  for (let d = 0; d <= maxD; d += 1) {
    trace.push(d > 0 ? v.slice(offset - d, offset + d + 1) : new Int32Array(1));

    for (let k = -d; k <= d; k += 2) {
      if (!consumeOperation()) {
        return {
          matchedLeftMid: new Set(),
          matchedRightMid: new Set(),
          ambiguousRightMid: new Set(),
          hasForkedLayer: false,
          editDistance: null,
          operations,
          budgetExceeded: true,
          uniquenessOverflow: false,
        };
      }

      let x: number;
      if (d === 0) {
        x = 0;
      } else {
        const downPrev = v[offset + k + 1] ?? -1;
        const rightPrev = v[offset + k - 1] ?? -1;
        if (k === -d || (k !== d && rightPrev < downPrev)) {
          x = downPrev;
        } else {
          x = rightPrev >= 0 ? rightPrev + 1 : -1;
        }
      }

      if (x < 0 || x > m) {
        v[offset + k] = -1;
        continue;
      }

      let y = x - k;
      if (y < 0 || y > n) {
        v[offset + k] = -1;
        continue;
      }

      while (x < m && y < n) {
        if (!consumeOperation()) {
          return {
            matchedLeftMid: new Set(),
            matchedRightMid: new Set(),
            ambiguousRightMid: new Set(),
            hasForkedLayer: false,
            editDistance: null,
            operations,
            budgetExceeded: true,
            uniquenessOverflow: false,
          };
        }
        if (leftAt(x) !== rightAt(y)) {
          break;
        }
        x += 1;
        y += 1;
      }

      v[offset + k] = x;

      if (x === m && y === n) {
        const layerNodes: Array<Set<string>> = Array.from({ length: d + 1 }, () => new Set());
        const layerMatchedRights: Array<Set<number>> = Array.from(
          { length: d + 1 },
          () => new Set(),
        );
        let visitedStates = 0;
        let uniquenessOverflow = false;
        let worklist: Array<{ x: number; y: number }> = [{ x: m, y: n }];
        layerNodes[d]?.add(`${String(m)}:${String(n)}`);

        for (let step = d; step > 0; step -= 1) {
          const prevSnap = trace[step];
          if (!prevSnap) {
            break;
          }
          const nextMap = new Map<string, { x: number; y: number }>();
          const currentMatches = layerMatchedRights[step];

          for (const node of worklist) {
            // Charge graph expansion itself, not only Myers frontier construction. Without this,
            // a small number of states could repeatedly scan long matching snakes for free.
            if (!consumeOperation()) {
              return uniquenessBudgetExceeded(d);
            }
            visitedStates += 1;
            if (visitedStates > MAX_MYERS_UNIQUENESS_STATES) {
              uniquenessOverflow = true;
              break;
            }
            const curK = node.x - node.y;
            const downPrev = prevSnap[curK + 1 + step] ?? -1;
            const rightPrev = prevSnap[curK - 1 + step] ?? -1;

            let snakeMinX = node.x;
            let snakeMinY = node.y;
            while (snakeMinX > 0 && snakeMinY > 0) {
              if (!consumeOperation()) {
                return uniquenessBudgetExceeded(d);
              }
              if (leftAt(snakeMinX - 1) !== rightAt(snakeMinY - 1)) {
                break;
              }
              snakeMinX -= 1;
              snakeMinY -= 1;
            }

            const candidateMoves: Array<{
              prevK: number;
              prevX: number;
              prevY: number;
              snakeStartX: number;
              snakeStartY: number;
            }> = [];

            if (curK < step && downPrev >= 0) {
              if (!consumeOperation()) {
                return uniquenessBudgetExceeded(d);
              }
              const prevK = curK + 1;
              const prevX = downPrev;
              const prevY = prevX - prevK;
              const snakeStartX = prevX;
              const snakeStartY = prevY + 1;
              if (
                prevX <= m &&
                prevY >= 0 &&
                prevY < n &&
                snakeStartX >= snakeMinX &&
                snakeStartX <= node.x
              ) {
                candidateMoves.push({ prevK, prevX, prevY, snakeStartX, snakeStartY });
              }
            }

            if (curK > -step && rightPrev >= 0) {
              if (!consumeOperation()) {
                return uniquenessBudgetExceeded(d);
              }
              const prevK = curK - 1;
              const prevX = rightPrev;
              const prevY = prevX - prevK;
              const snakeStartX = prevX + 1;
              const snakeStartY = prevY;
              if (
                prevX <= m &&
                prevY >= 0 &&
                prevY <= n &&
                snakeStartX >= snakeMinX &&
                snakeStartX <= node.x
              ) {
                candidateMoves.push({ prevK, prevX, prevY, snakeStartX, snakeStartY });
              }
            }

            for (const move of candidateMoves) {
              if (!consumeOperation()) {
                return uniquenessBudgetExceeded(d);
              }
              let sx = node.x;
              let sy = node.y;
              while (sx > move.snakeStartX && sy > move.snakeStartY) {
                if (!consumeOperation()) {
                  return uniquenessBudgetExceeded(d);
                }
                sx -= 1;
                sy -= 1;
                const mapped = origRightIdx(sy);
                currentMatches?.add(mapped);
                matchedRightMid.add(mapped);
              }
              const key = `${String(move.prevX)}:${String(move.prevY)}`;
              if (!nextMap.has(key)) {
                nextMap.set(key, { x: move.prevX, y: move.prevY });
                layerNodes[step - 1]?.add(key);
              }
            }
          }

          if (uniquenessOverflow) {
            return {
              matchedLeftMid: new Set(),
              matchedRightMid: new Set(),
              ambiguousRightMid: new Set(),
              hasForkedLayer: true,
              editDistance: d,
              operations,
              budgetExceeded: true,
              uniquenessOverflow: true,
            };
          }
          worklist = [...nextMap.values()];
        }

        const step0Matches = layerMatchedRights[0];
        for (const startNode of worklist) {
          if (!consumeOperation()) {
            return uniquenessBudgetExceeded(d);
          }
          let sx = startNode.x;
          let sy = startNode.y;
          while (sx > 0 && sy > 0) {
            if (!consumeOperation()) {
              return uniquenessBudgetExceeded(d);
            }
            sx -= 1;
            sy -= 1;
            const mapped = origRightIdx(sy);
            step0Matches?.add(mapped);
            matchedRightMid.add(mapped);
          }
        }

        let hasForkedLayer = false;
        for (let step = 0; step <= d; step += 1) {
          if (!consumeOperation()) {
            return uniquenessBudgetExceeded(d);
          }
          const nodesAtStep = layerNodes[step];
          const prevNodesAtStep = step > 0 ? layerNodes[step - 1] : undefined;
          if ((nodesAtStep?.size ?? 0) > 1 || (prevNodesAtStep?.size ?? 0) > 1) {
            const matchedAtStep = layerMatchedRights[step];
            if (matchedAtStep && matchedAtStep.size > 0) {
              hasForkedLayer = true;
              for (const rIdx of matchedAtStep) {
                if (!consumeOperation()) {
                  return uniquenessBudgetExceeded(d);
                }
                ambiguousRightMid.add(rIdx);
              }
            }
          }
        }

        if (captureLeft) {
          let curX = m;
          let curY = n;
          for (let step = d; step > 0; step -= 1) {
            if (!consumeOperation()) {
              return uniquenessBudgetExceeded(d);
            }
            const prevSnap = trace[step];
            if (!prevSnap) {
              break;
            }
            const curK = curX - curY;
            const downPrev = prevSnap[curK + 1 + step] ?? -1;
            const rightPrev = prevSnap[curK - 1 + step] ?? -1;
            const prevK =
              curK === -step || (curK !== step && rightPrev < downPrev) ? curK + 1 : curK - 1;
            const prevX = prevSnap[prevK + step] ?? 0;
            const prevY = prevX - prevK;
            while (curX > prevX && curY > prevY) {
              if (!consumeOperation()) {
                return uniquenessBudgetExceeded(d);
              }
              curX -= 1;
              curY -= 1;
              matchedLeftMid.add(origLeftIdx(curX));
            }
            curX = prevX;
            curY = prevY;
          }
          while (curX > 0 && curY > 0) {
            if (!consumeOperation()) {
              return uniquenessBudgetExceeded(d);
            }
            curX -= 1;
            curY -= 1;
            matchedLeftMid.add(origLeftIdx(curX));
          }
        }

        return {
          matchedLeftMid,
          matchedRightMid,
          ambiguousRightMid,
          hasForkedLayer,
          editDistance: d,
          operations,
          budgetExceeded: false,
          uniquenessOverflow: false,
        };
      }
    }
  }

  return {
    matchedLeftMid: new Set(),
    matchedRightMid: new Set(),
    ambiguousRightMid: new Set(),
    hasForkedLayer: false,
    editDistance: null,
    operations,
    budgetExceeded: true,
    uniquenessOverflow: false,
  };
}

/**
 * Computes an exact, deterministic Longest Common Subsequence (LCS) alignment strictly within
 * bounded CPU and memory limits — with ZERO approximate/greedy fallback AND explicit
 * non-unique optimal-alignment detection:
 *
 * 1. Disjointness-preserving prefix & suffix trimming: O(min(m, n)) time, O(m + n) key set.
 *    A trimmed prefix/suffix match is retained ONLY when its semantic key does not occur anywhere
 *    inside the remaining middle region — guaranteeing that trimming can never conceal duplicate
 *    boundary alignments (e.g. `[a, b]` -> `[a, a, b]` or `[a, b]` -> `[a, b, b]`).
 * 2. Tier 1 (`exact_dp`): Exact 2D forward + backward DP (`Int32Array`) when `m * n <= maxDpCells`
 *    and within `maxOperations`. Time O(m*n), Space O(m*n) (<= ~2 MiB at default 250,000 cells).
 *    Identifies `anyMatchedRight` (matched in >=1 optimal LCS) and `ambiguousRightIndices`
 *    (matched in SOME optimal LCS, skippable in another optimal LCS).
 * 3. Tier 2 (`exact_myers`): Exact bidirectional Myers SES LCS (forward + reverse passes) when
 *    `m * n > maxDpCells`, bounded by `maxEditDistance` (default 256) and `maxOperations`, with
 *    bounded backward-DAG uniqueness analysis (capped at `MAX_MYERS_UNIQUENESS_STATES`) whose
 *    state expansion, token comparisons, backward snakes, candidate/path traversal, path
 *    reconstruction, and ambiguity-set traversal all consume the same shared operation budget
 *    across both forward and reverse passes, and
 *    symmetric difference (`union \ intersection`) across forward & reverse passes so duplicate
 *    swaps across greedy snakes (e.g. `[a]` -> `[a, a]`) are always flagged ambiguous.
 * 4. On edit-distance, operation-budget, or uniqueness-DAG exhaustion: returns
 *    `algorithm: 'ambiguous'`, `isExact: false`, `ambiguous: true`, `budgetExceeded: true`.
 */
export function computeBoundedLcsMatch(
  leftKeys: ReadonlyArray<string>,
  rightKeys: ReadonlyArray<string>,
  options: {
    maxFallbackOperations?: number;
    remainingBudget?: number;
    maxOperations?: number;
    maxEditDistance?: number;
    maxDpCells?: number;
    skipMatchedLeftIndices?: boolean;
  } = {},
): BoundedLcsResult {
  const matchedLeftIndices = new Set<number>();
  const matchedRightIndices = new Set<number>();
  const ambiguousRightIndices = new Set<number>();
  const skipLeft = options.skipMatchedLeftIndices === true;
  let prefix = 0;
  const minLen = Math.min(leftKeys.length, rightKeys.length);
  while (prefix < minLen && leftKeys[prefix] === rightKeys[prefix]) {
    prefix += 1;
  }

  let leftEnd = leftKeys.length - 1;
  let rightEnd = rightKeys.length - 1;
  while (leftEnd >= prefix && rightEnd >= prefix && leftKeys[leftEnd] === rightKeys[rightEnd]) {
    leftEnd -= 1;
    rightEnd -= 1;
  }

  // Pull back any trimmed prefix or suffix token whose semantic key also appears in the middle
  // region `[prefix..leftEnd]` / `[prefix..rightEnd]`. Disjoint outer tokens are provably mandatory
  // in every optimal LCS (skipping one strictly lowers total LCS length).
  const midKeys = new Set<string>();
  for (let i = prefix; i <= leftEnd; i += 1) {
    const key = leftKeys[i];
    if (key !== undefined) {
      midKeys.add(key);
    }
  }
  for (let j = prefix; j <= rightEnd; j += 1) {
    const key = rightKeys[j];
    if (key !== undefined) {
      midKeys.add(key);
    }
  }
  if (midKeys.size > 0) {
    while (prefix > 0 && midKeys.has(leftKeys[prefix - 1] ?? '')) {
      prefix -= 1;
    }
    while (
      leftEnd < leftKeys.length - 1 &&
      rightEnd < rightKeys.length - 1 &&
      midKeys.has(leftKeys[leftEnd + 1] ?? '')
    ) {
      leftEnd += 1;
      rightEnd += 1;
    }
  }

  for (let idx = 0; idx < prefix; idx += 1) {
    if (!skipLeft) {
      matchedLeftIndices.add(idx);
    }
    matchedRightIndices.add(idx);
  }
  const suffixLen = leftKeys.length - 1 - leftEnd;
  for (let s = 0; s < suffixLen; s += 1) {
    if (!skipLeft) {
      matchedLeftIndices.add(leftKeys.length - 1 - s);
    }
    matchedRightIndices.add(rightKeys.length - 1 - s);
  }

  const m = leftEnd - prefix + 1;
  const n = rightEnd - prefix + 1;
  if (m <= 0 || n <= 0) {
    return {
      matchedLeftIndices,
      matchedRightIndices,
      ambiguousRightIndices,
      hasNonUniqueOptimalAlignment: false,
      algorithm: 'trivial',
      isExact: true,
      ambiguous: false,
      editDistance: Math.max(0, m) + Math.max(0, n),
      operations: 0,
      usedFallback: false,
      fallbackOperations: 0,
      budgetExceeded: false,
    };
  }

  const maxOperations =
    options.maxOperations ??
    options.remainingBudget ??
    options.maxFallbackOperations ??
    DEFAULT_MAX_LCS_OPERATIONS;
  const maxDpCells = options.maxDpCells ?? MAX_LCS_CELLS;
  const maxEditDistance = options.maxEditDistance ?? DEFAULT_MAX_MYERS_EDIT_DISTANCE;

  // Tier 1: Exact 2D forward + backward DP LCS with exact optimal-alignment uniqueness analysis.
  if (m * n <= maxDpCells) {
    if (m * n > maxOperations) {
      return {
        matchedLeftIndices: new Set(),
        matchedRightIndices: new Set(),
        ambiguousRightIndices: new Set(),
        hasNonUniqueOptimalAlignment: false,
        algorithm: 'ambiguous',
        isExact: false,
        ambiguous: true,
        editDistance: null,
        operations: 0,
        usedFallback: false,
        fallbackOperations: 0,
        budgetExceeded: true,
      };
    }

    const cols = n + 1;
    const fwd = new Int32Array((m + 1) * cols);

    for (let i = 1; i <= m; i += 1) {
      const leftKey = leftKeys[prefix + i - 1];
      const rowOffset = i * cols;
      const prevRowOffset = (i - 1) * cols;
      for (let j = 1; j <= n; j += 1) {
        if (leftKey === rightKeys[prefix + j - 1]) {
          fwd[rowOffset + j] = (fwd[prevRowOffset + (j - 1)] ?? 0) + 1;
        } else {
          const up = fwd[prevRowOffset + j] ?? 0;
          const left = fwd[rowOffset + (j - 1)] ?? 0;
          fwd[rowOffset + j] = up >= left ? up : left;
        }
      }
    }

    const lcsMiddleLength = fwd[m * cols + n] ?? 0;
    const bwd = new Int32Array((m + 1) * cols);
    for (let i = m - 1; i >= 0; i -= 1) {
      const leftKey = leftKeys[prefix + i];
      const rowOffset = i * cols;
      const nextRowOffset = (i + 1) * cols;
      for (let j = n - 1; j >= 0; j -= 1) {
        if (leftKey === rightKeys[prefix + j]) {
          bwd[rowOffset + j] = (bwd[nextRowOffset + (j + 1)] ?? 0) + 1;
        } else {
          const down = bwd[nextRowOffset + j] ?? 0;
          const right = bwd[rowOffset + (j + 1)] ?? 0;
          bwd[rowOffset + j] = down >= right ? down : right;
        }
      }
    }

    // Collect every right token that participates in >=1 optimal LCS, and flag every token
    // that can be skipped in another optimal LCS (non-unique optimal alignment).
    const anyMatchedRightMid = new Uint8Array(n);
    const canSkipRightMid = new Uint8Array(n);
    for (let i = 0; i < m; i += 1) {
      const leftKey = leftKeys[prefix + i];
      const rowOffset = i * cols;
      const nextRowOffset = (i + 1) * cols;
      for (let j = 0; j < n; j += 1) {
        if (leftKey === rightKeys[prefix + j]) {
          const matchLen = (fwd[rowOffset + j] ?? 0) + 1 + (bwd[nextRowOffset + (j + 1)] ?? 0);
          if (matchLen === lcsMiddleLength) {
            anyMatchedRightMid[j] = 1;
          }
        }
      }
    }
    for (let j = 0; j < n; j += 1) {
      if (anyMatchedRightMid[j] !== 1) {
        continue;
      }
      for (let i = 0; i <= m; i += 1) {
        const rowOffset = i * cols;
        if ((fwd[rowOffset + j] ?? 0) + (bwd[rowOffset + (j + 1)] ?? 0) === lcsMiddleLength) {
          canSkipRightMid[j] = 1;
          break;
        }
      }
    }

    let hasNonUniqueOptimalAlignment = false;
    for (let j = 0; j < n; j += 1) {
      if (anyMatchedRightMid[j] === 1) {
        matchedRightIndices.add(prefix + j);
        if (canSkipRightMid[j] === 1) {
          ambiguousRightIndices.add(prefix + j);
          hasNonUniqueOptimalAlignment = true;
        }
      }
    }

    if (!skipLeft) {
      let i = m;
      let j = n;
      while (i > 0 && j > 0) {
        if (leftKeys[prefix + i - 1] === rightKeys[prefix + j - 1]) {
          matchedLeftIndices.add(prefix + i - 1);
          i -= 1;
          j -= 1;
        } else {
          const up = fwd[(i - 1) * cols + j] ?? 0;
          const left = fwd[i * cols + (j - 1)] ?? 0;
          if (up >= left) {
            i -= 1;
          } else {
            j -= 1;
          }
        }
      }
    }

    const dpOps = m * n;
    return {
      matchedLeftIndices,
      matchedRightIndices,
      ambiguousRightIndices,
      hasNonUniqueOptimalAlignment,
      algorithm: 'exact_dp',
      isExact: true,
      ambiguous: false,
      editDistance: m + n - 2 * lcsMiddleLength,
      operations: dpOps,
      usedFallback: false,
      fallbackOperations: dpOps,
      budgetExceeded: false,
    };
  }

  // Tier 2: Bidirectional exact bounded Myers SES LCS (forward + reverse passes) to capture
  // both backward-DAG layer forks AND greedy-snake duplicate shifts (e.g. `[a]` -> `[a, a]`).
  const fwdMyers = runBoundedMyersPass({
    leftKeys,
    rightKeys,
    prefix,
    m,
    n,
    maxEditDistance,
    maxOperations,
    reverse: false,
    captureLeft: !skipLeft,
  });
  if (fwdMyers.budgetExceeded || fwdMyers.editDistance === null) {
    return {
      matchedLeftIndices: new Set(),
      matchedRightIndices: new Set(),
      ambiguousRightIndices: new Set(),
      hasNonUniqueOptimalAlignment: fwdMyers.uniquenessOverflow,
      algorithm: 'ambiguous',
      isExact: false,
      ambiguous: true,
      editDistance: fwdMyers.editDistance,
      operations: fwdMyers.operations,
      usedFallback: false,
      fallbackOperations: fwdMyers.operations,
      budgetExceeded: true,
    };
  }

  const revMyers = runBoundedMyersPass({
    leftKeys,
    rightKeys,
    prefix,
    m,
    n,
    maxEditDistance,
    maxOperations: Math.max(0, maxOperations - fwdMyers.operations),
    reverse: true,
    captureLeft: false,
  });
  let totalOperations = fwdMyers.operations + revMyers.operations;
  if (revMyers.budgetExceeded || revMyers.editDistance === null) {
    return {
      matchedLeftIndices: new Set(),
      matchedRightIndices: new Set(),
      ambiguousRightIndices: new Set(),
      hasNonUniqueOptimalAlignment: revMyers.uniquenessOverflow,
      algorithm: 'ambiguous',
      isExact: false,
      ambiguous: true,
      editDistance: revMyers.editDistance ?? fwdMyers.editDistance,
      operations: totalOperations,
      usedFallback: false,
      fallbackOperations: totalOperations,
      budgetExceeded: true,
    };
  }

  const returnMergeBudgetExceeded = (): BoundedLcsResult => ({
    matchedLeftIndices: new Set(),
    matchedRightIndices: new Set(),
    ambiguousRightIndices: new Set(),
    hasNonUniqueOptimalAlignment: true,
    algorithm: 'ambiguous',
    isExact: false,
    ambiguous: true,
    editDistance: fwdMyers.editDistance,
    operations: totalOperations,
    usedFallback: false,
    fallbackOperations: totalOperations,
    budgetExceeded: true,
  });

  if (!skipLeft) {
    for (const lMid of fwdMyers.matchedLeftMid) {
      if (totalOperations >= maxOperations) {
        return returnMergeBudgetExceeded();
      }
      totalOperations += 1;
      matchedLeftIndices.add(prefix + lMid);
    }
  }

  const unionMid = new Set<number>();
  for (const rMid of fwdMyers.matchedRightMid) {
    if (totalOperations >= maxOperations) {
      return returnMergeBudgetExceeded();
    }
    totalOperations += 1;
    unionMid.add(rMid);
  }
  for (const rMid of revMyers.matchedRightMid) {
    if (totalOperations >= maxOperations) {
      return returnMergeBudgetExceeded();
    }
    totalOperations += 1;
    unionMid.add(rMid);
  }
  let hasNonUniqueOptimalAlignment = fwdMyers.hasForkedLayer || revMyers.hasForkedLayer;
  for (const rMid of unionMid) {
    if (totalOperations >= maxOperations) {
      return returnMergeBudgetExceeded();
    }
    totalOperations += 1;
    const absIdx = prefix + rMid;
    matchedRightIndices.add(absIdx);
    const inFwd = fwdMyers.matchedRightMid.has(rMid);
    const inRev = revMyers.matchedRightMid.has(rMid);
    const inDagFork = fwdMyers.ambiguousRightMid.has(rMid) || revMyers.ambiguousRightMid.has(rMid);
    if (!inFwd || !inRev || inDagFork) {
      ambiguousRightIndices.add(absIdx);
      hasNonUniqueOptimalAlignment = true;
    }
  }

  return {
    matchedLeftIndices,
    matchedRightIndices,
    ambiguousRightIndices,
    hasNonUniqueOptimalAlignment,
    algorithm: 'exact_myers',
    isExact: true,
    ambiguous: false,
    editDistance: fwdMyers.editDistance,
    operations: totalOperations,
    usedFallback: false,
    fallbackOperations: totalOperations,
    budgetExceeded: false,
  };
}

function collectAddedLineNumbers(lines: ReadonlyArray<DiffLine>): Set<number> {
  const result = new Set<number>();
  for (const line of lines) {
    if (line.newLineNumber !== null) {
      result.add(line.newLineNumber);
    }
  }
  return result;
}

const MAX_LINE_PAIR_MATRIX = 4_096;
const MIN_LINE_NON_TRIVIAL_SIMILARITY = 0.6;
const MIN_LINE_NON_TRIVIAL_MATCH = 2;

function computeNonTrivialLcsLength(
  leftKeys: ReadonlyArray<string>,
  rightKeys: ReadonlyArray<string>,
): number {
  const m = leftKeys.length;
  const n = rightKeys.length;
  if (m === 0 || n === 0) {
    return 0;
  }
  const prev = new Int32Array(n + 1);
  const curr = new Int32Array(n + 1);
  for (let i = 1; i <= m; i += 1) {
    const lk = leftKeys[i - 1];
    curr[0] = 0;
    for (let j = 1; j <= n; j += 1) {
      if (lk === rightKeys[j - 1]) {
        curr[j] = (prev[j - 1] ?? 0) + 1;
      } else {
        const up = prev[j] ?? 0;
        const left = curr[j - 1] ?? 0;
        curr[j] = up >= left ? up : left;
      }
    }
    prev.set(curr);
  }
  return prev[n] ?? 0;
}

function recordLcsStats(stats: LcsMatchStats, res: BoundedLcsResult, dpCells: number): void {
  stats.totalOperations += res.operations;
  stats.fallbackOperations += res.operations;
  if (res.algorithm === 'exact_dp') {
    stats.exactDpInvocations += 1;
    stats.lcsMatrixCellsUsed += dpCells;
  } else if (res.algorithm === 'exact_myers') {
    stats.exactMyersInvocations += 1;
    stats.myersOperations += res.operations;
  } else if (res.algorithm === 'ambiguous') {
    stats.myersOperations += res.operations;
  }
}

function findMatchedAddedTokenIndices(params: {
  deletedTokens: ReadonlyArray<ScannedGroupToken>;
  addedTokens: ReadonlyArray<ScannedGroupToken>;
  addedLines: ReadonlyArray<DiffLine>;
  maxOperationsPerGroup: number;
  maxFileOperations: number;
  maxEditDistance: number;
  maxDpCells: number;
  stats: LcsMatchStats;
}): {
  matchedIndices: Set<number>;
  ambiguousTokenIndices: Set<number>;
  ambiguousLineNumbers: Set<number>;
  budgetExceeded: boolean;
} {
  const {
    deletedTokens,
    addedTokens,
    addedLines,
    maxOperationsPerGroup,
    maxFileOperations,
    maxEditDistance,
    maxDpCells,
    stats,
  } = params;

  if (deletedTokens.length === 0 || addedTokens.length === 0) {
    return {
      matchedIndices: new Set(),
      ambiguousTokenIndices: new Set(),
      ambiguousLineNumbers: new Set(),
      budgetExceeded: false,
    };
  }

  // Stage 1 (ALWAYS executed first for every replacement group):
  // Exact full-line token-signature matching (order-independent multiset) so moved identical
  // lines (`eval(a); eval(b);` -> `eval(b); eval(a);`) are ALWAYS preserved as unchanged.
  // When `addCount > delCount > 0` for an identical signature, it is impossible to uniquely
  // determine which duplicate copy is pre-existing vs newly added, so those duplicate lines
  // are conservatively marked ambiguous instead of guessing.
  const delLineSigs = buildLineTokenSignature(deletedTokens);
  const addLineSigs = buildLineTokenSignature(addedTokens);

  const delSigCounts = new Map<string, number>();
  for (const sig of delLineSigs.values()) {
    delSigCounts.set(sig, (delSigCounts.get(sig) ?? 0) + 1);
  }
  const addSigCounts = new Map<string, number>();
  for (const sig of addLineSigs.values()) {
    addSigCounts.set(sig, (addSigCounts.get(sig) ?? 0) + 1);
  }

  const matchedDelLineNums = new Set<number>();
  const matchedAddLineNums = new Set<number>();
  const ambiguousLineNumbers = new Set<number>();

  const delRemainingBySig = new Map(delSigCounts);
  for (const [delLn, sig] of delLineSigs.entries()) {
    const addCount = addSigCounts.get(sig) ?? 0;
    if (addCount > 0) {
      matchedDelLineNums.add(delLn);
      // Consume only as many deleted copies as matched added copies if delCount > addCount.
      const prev = delRemainingBySig.get(sig) ?? 0;
      if (prev > addCount) {
        matchedDelLineNums.delete(delLn);
        delRemainingBySig.set(sig, prev - 1);
      }
    }
  }

  const addRemainingMatchBySig = new Map<string, number>();
  for (const [sig, dCount] of delSigCounts.entries()) {
    const aCount = addSigCounts.get(sig) ?? 0;
    if (dCount > 0 && aCount > 0) {
      addRemainingMatchBySig.set(sig, Math.min(dCount, aCount));
    }
  }

  for (const [addLn, sig] of addLineSigs.entries()) {
    const dCount = delSigCounts.get(sig) ?? 0;
    const aCount = addSigCounts.get(sig) ?? 0;
    if (dCount === 0) {
      continue;
    }
    if (aCount > dCount) {
      // Non-unique duplicate full lines (`eval(x)` 1->2 copies): cannot prove which copy is new.
      ambiguousLineNumbers.add(addLn);
      continue;
    }
    const avail = addRemainingMatchBySig.get(sig) ?? 0;
    if (avail > 0) {
      matchedAddLineNums.add(addLn);
      addRemainingMatchBySig.set(sig, avail - 1);
    }
  }

  // Ensure blank/comment-only added lines aren't falsely kept in remaining if all other lines matched
  const matchedTokens = new Set<number>();
  const remainingDelIndices: number[] = [];
  const remainingAddIndices: number[] = [];
  for (let i = 0; i < deletedTokens.length; i += 1) {
    const tok = deletedTokens[i];
    if (tok && !matchedDelLineNums.has(tok.lineNumber)) {
      remainingDelIndices.push(i);
    }
  }
  for (let j = 0; j < addedTokens.length; j += 1) {
    const tok = addedTokens[j];
    if (!tok) {
      continue;
    }
    if (matchedAddLineNums.has(tok.lineNumber)) {
      matchedTokens.add(j);
    } else if (ambiguousLineNumbers.has(tok.lineNumber)) {
      // Excluded from Stage 2 token alignment because its line is already ambiguously duplicated.
      continue;
    } else {
      remainingAddIndices.push(j);
    }
  }

  const ambiguousTokenIndices = new Set<number>();
  let budgetExceeded = false;

  // Stage 1b: Order-independent best-match pairing of remaining unmatched lines using non-trivial
  // token LCS similarity (`>= max(2, ceil(0.6 * max(|d_nt|, |a_nt|)))`). Prevents boilerplate
  // punctuation from outscoring moved identifiers (e.g. `eval(alpha, 1); eval(beta, 2);` ->
  // `eval(beta, 20); eval(alpha, 10);`) and isolates moved/edited lines before flattened Stage 2.
  const remDelByLine = new Map<number, number[]>();
  const remDelNtKeys = new Map<number, string[]>();
  for (const idx of remainingDelIndices) {
    const tok = deletedTokens[idx];
    if (!tok) {
      continue;
    }
    let arr = remDelByLine.get(tok.lineNumber);
    if (!arr) {
      arr = [];
      remDelByLine.set(tok.lineNumber, arr);
    }
    arr.push(idx);
    if (!LINE_PAIR_PUNCTUATION_KINDS.has(tok.kind)) {
      let nt = remDelNtKeys.get(tok.lineNumber);
      if (!nt) {
        nt = [];
        remDelNtKeys.set(tok.lineNumber, nt);
      }
      nt.push(tok.semanticKey);
    }
  }

  const remAddByLine = new Map<number, number[]>();
  const remAddNtKeys = new Map<number, string[]>();
  for (const idx of remainingAddIndices) {
    const tok = addedTokens[idx];
    if (!tok) {
      continue;
    }
    let arr = remAddByLine.get(tok.lineNumber);
    if (!arr) {
      arr = [];
      remAddByLine.set(tok.lineNumber, arr);
    }
    arr.push(idx);
    if (!LINE_PAIR_PUNCTUATION_KINDS.has(tok.kind)) {
      let nt = remAddNtKeys.get(tok.lineNumber);
      if (!nt) {
        nt = [];
        remAddNtKeys.set(tok.lineNumber, nt);
      }
      nt.push(tok.semanticKey);
    }
  }

  const pairedDelLines = new Set<number>();
  const pairedAddLines = new Set<number>();

  if (
    remDelByLine.size > 0 &&
    remAddByLine.size > 0 &&
    remDelByLine.size * remAddByLine.size <= MAX_LINE_PAIR_MATRIX
  ) {
    const bestDelForAdd = new Map<number, { score: number; delLines: number[] }>();
    const bestAddForDel = new Map<number, { score: number; addLines: number[] }>();
    let pairBudgetExhausted = false;

    for (const [delLn, delNt] of remDelNtKeys.entries()) {
      if (pairBudgetExhausted || delNt.length < MIN_LINE_NON_TRIVIAL_MATCH) {
        continue;
      }
      for (const [addLn, addNt] of remAddNtKeys.entries()) {
        if (addNt.length < MIN_LINE_NON_TRIVIAL_MATCH) {
          continue;
        }
        const maxNtLen = Math.max(delNt.length, addNt.length);
        const minRequired = Math.max(
          MIN_LINE_NON_TRIVIAL_MATCH,
          Math.ceil(MIN_LINE_NON_TRIVIAL_SIMILARITY * maxNtLen),
        );
        if (Math.min(delNt.length, addNt.length) < minRequired) {
          continue;
        }
        const cellCost = delNt.length * addNt.length;
        const groupRemainingNow = Math.min(
          maxOperationsPerGroup,
          maxFileOperations - stats.totalOperations,
        );
        if (cellCost > groupRemainingNow) {
          pairBudgetExhausted = true;
          break;
        }
        const score = computeNonTrivialLcsLength(delNt, addNt);
        stats.totalOperations += cellCost;
        stats.fallbackOperations += cellCost;
        if (score < minRequired) {
          continue;
        }

        const prevAdd = bestDelForAdd.get(addLn);
        if (!prevAdd || score > prevAdd.score) {
          bestDelForAdd.set(addLn, { score, delLines: [delLn] });
        } else if (score === prevAdd.score) {
          prevAdd.delLines.push(delLn);
        }

        const prevDel = bestAddForDel.get(delLn);
        if (!prevDel || score > prevDel.score) {
          bestAddForDel.set(delLn, { score, addLines: [addLn] });
        } else if (score === prevDel.score) {
          prevDel.addLines.push(addLn);
        }
      }
    }

    // Mutually unique best pairs align directly against each other; tied best-match lines are
    // conservatively marked ambiguous rather than letting flattened Stage 2 guess.
    for (const [addLn, bestDel] of bestDelForAdd.entries()) {
      if (bestDel.delLines.length > 1) {
        ambiguousLineNumbers.add(addLn);
        pairedAddLines.add(addLn);
        continue;
      }
      const delLn = bestDel.delLines[0];
      if (delLn === undefined) {
        continue;
      }
      const bestAdd = bestAddForDel.get(delLn);
      if (!bestAdd) {
        continue;
      }
      if (bestAdd.addLines.length > 1) {
        for (const tiedAddLn of bestAdd.addLines) {
          ambiguousLineNumbers.add(tiedAddLn);
          pairedAddLines.add(tiedAddLn);
        }
        pairedDelLines.add(delLn);
        continue;
      }
      if (bestAdd.addLines[0] !== addLn) {
        continue;
      }

      const dIdxList = remDelByLine.get(delLn) ?? [];
      const aIdxList = remAddByLine.get(addLn) ?? [];
      if (dIdxList.length === 0 || aIdxList.length === 0) {
        continue;
      }
      const pairRemaining = Math.max(
        0,
        Math.min(maxOperationsPerGroup, maxFileOperations - stats.totalOperations),
      );
      const pairRes = computeBoundedLcsMatch(
        dIdxList.map((idx) => deletedTokens[idx]?.semanticKey ?? ''),
        aIdxList.map((idx) => addedTokens[idx]?.semanticKey ?? ''),
        {
          maxOperations: pairRemaining,
          maxEditDistance,
          maxDpCells,
          skipMatchedLeftIndices: true,
        },
      );
      recordLcsStats(stats, pairRes, dIdxList.length * aIdxList.length);
      if (!pairRes.isExact) {
        stats.ambiguousGroups += 1;
        stats.fallbackBudgetExceeded = true;
        budgetExceeded = true;
        ambiguousLineNumbers.add(addLn);
      } else {
        for (const subIdx of pairRes.matchedRightIndices) {
          const origIdx = aIdxList[subIdx];
          if (origIdx !== undefined) {
            matchedTokens.add(origIdx);
          }
        }
        for (const subAmbIdx of pairRes.ambiguousRightIndices) {
          const origIdx = aIdxList[subAmbIdx];
          if (origIdx !== undefined) {
            ambiguousTokenIndices.add(origIdx);
          }
        }
      }
      pairedDelLines.add(delLn);
      pairedAddLines.add(addLn);
    }
  }

  const stage2DelIndices =
    pairedDelLines.size > 0
      ? remainingDelIndices.filter((idx) => {
          const tok = deletedTokens[idx];
          return tok !== undefined && !pairedDelLines.has(tok.lineNumber);
        })
      : remainingDelIndices;
  const stage2AddIndices =
    pairedAddLines.size > 0
      ? remainingAddIndices.filter((idx) => {
          const tok = addedTokens[idx];
          return tok !== undefined && !pairedAddLines.has(tok.lineNumber);
        })
      : remainingAddIndices;
  const stage2AddedLineNumbers = new Set<number>();
  for (const idx of stage2AddIndices) {
    const tok = addedTokens[idx];
    if (tok) {
      stage2AddedLineNumbers.add(tok.lineNumber);
    }
  }

  // Stage 2: Exact token-level DP / bounded exact Myers ONLY over remaining unmatched lines.
  if (stage2DelIndices.length > 0 && stage2AddIndices.length > 0) {
    const groupRemaining = Math.max(
      0,
      Math.min(maxOperationsPerGroup, maxFileOperations - stats.totalOperations),
    );
    const subRes = computeBoundedLcsMatch(
      stage2DelIndices.map((idx) => deletedTokens[idx]?.semanticKey ?? ''),
      stage2AddIndices.map((idx) => addedTokens[idx]?.semanticKey ?? ''),
      {
        maxOperations: groupRemaining,
        maxEditDistance,
        maxDpCells,
        skipMatchedLeftIndices: true,
      },
    );
    recordLcsStats(stats, subRes, stage2DelIndices.length * stage2AddIndices.length);

    if (!subRes.isExact) {
      stats.ambiguousGroups += 1;
      stats.fallbackBudgetExceeded = true;
      budgetExceeded = true;
      for (const ln of stage2AddedLineNumbers) {
        ambiguousLineNumbers.add(ln);
      }
      // If Stage 1 matched nothing and Stage 2 failed, mark every added line in the group ambiguous.
      if (matchedAddLineNums.size === 0 && pairedAddLines.size === 0) {
        for (const ln of collectAddedLineNumbers(addedLines)) {
          ambiguousLineNumbers.add(ln);
        }
      }
    } else {
      for (const subIdx of subRes.matchedRightIndices) {
        const origIdx = stage2AddIndices[subIdx];
        if (origIdx !== undefined) {
          matchedTokens.add(origIdx);
        }
      }
      for (const subAmbIdx of subRes.ambiguousRightIndices) {
        const origIdx = stage2AddIndices[subAmbIdx];
        if (origIdx !== undefined) {
          ambiguousTokenIndices.add(origIdx);
        }
      }
    }
  }

  return {
    matchedIndices: matchedTokens,
    ambiguousTokenIndices,
    ambiguousLineNumbers,
    budgetExceeded,
  };
}

function partitionHunkReplacementGroups(lines: ReadonlyArray<DiffLine>): ReplacementGroup[] {
  const groups: ReplacementGroup[] = [];
  let deletedLines: DiffLine[] = [];
  let addedLines: DiffLine[] = [];

  for (const line of lines) {
    if (line.type === 'context') {
      if (deletedLines.length > 0 || addedLines.length > 0) {
        groups.push({ deletedLines, addedLines });
        deletedLines = [];
        addedLines = [];
      }
      continue;
    }

    if (line.type === 'delete') {
      deletedLines.push(line);
    } else {
      addedLines.push(line);
    }
  }

  if (deletedLines.length > 0 || addedLines.length > 0) {
    groups.push({ deletedLines, addedLines });
  }

  return groups;
}

/**
 * Computes deterministic, syntax-aware deleted-vs-added token provenance per file diff.
 * Pairs contiguous replacement groups bounded by context lines inside each hunk independently
 * and performs bounded token-level LCS using TypeScript syntax-only scanning (`skipTrivia = true`).
 */
export function buildParsedDiffSyntaxProvenance(
  parsedDiff: ParsedFileDiff,
  options: BuildDiffProvenanceOptions = {},
): ParsedDiffSyntaxProvenance {
  const isJsTs = isJsTsFilePath(parsedDiff.filePath);
  const isAddedFile = parsedDiff.status === 'added';
  const introducedSpansByLine = new Map<number, DiffTokenSpan[]>();
  const ambiguousSpansByLine = new Map<number, DiffTokenSpan[]>();
  const allTokensByAddedLine = new Map<number, DiffTokenSpan[]>();
  const ambiguousLines = new Set<number>();
  const fallbackBudgetExceededLines = new Set<number>();
  const stats: LcsMatchStats = {
    exactDpInvocations: 0,
    exactMyersInvocations: 0,
    myersOperations: 0,
    totalOperations: 0,
    ambiguousGroups: 0,
    fallbackInvocations: 0,
    fallbackOperations: 0,
    fallbackBudgetExceeded: false,
    lcsMatrixCellsUsed: 0,
  };
  const maxOperationsPerGroup =
    options.maxOperationsPerGroup ?? options.maxFallbackOperations ?? DEFAULT_MAX_LCS_OPERATIONS;
  const maxFileOperations =
    options.maxFileOperations ?? Math.max(maxOperationsPerGroup, DEFAULT_MAX_LCS_OPERATIONS);
  const maxEditDistance = options.maxEditDistance ?? DEFAULT_MAX_MYERS_EDIT_DISTANCE;
  const maxDpCells = options.maxDpCells ?? MAX_LCS_CELLS;

  if (!isJsTs) {
    return {
      isJsTs: false,
      isAddedFile,
      introducedSpansByLine,
      ambiguousSpansByLine,
      allTokensByAddedLine,
      ambiguousLines,
      fallbackBudgetExceededLines,
      stats,
    };
  }

  const languageVariant = getLanguageVariantForPath(parsedDiff.filePath);

  // Never attribute tokens on malformed or truncated diffs as demonstrably newly introduced.
  if (parsedDiff.parseStatus !== 'parsed') {
    for (const hunk of parsedDiff.hunks) {
      for (const line of hunk.lines) {
        if (line.type === 'add' && line.newLineNumber !== null) {
          ambiguousLines.add(line.newLineNumber);
          fallbackBudgetExceededLines.add(line.newLineNumber);
        }
      }
    }
    stats.ambiguousGroups += parsedDiff.hunks.length;
    return {
      isJsTs: true,
      isAddedFile,
      introducedSpansByLine,
      ambiguousSpansByLine,
      allTokensByAddedLine,
      ambiguousLines,
      fallbackBudgetExceededLines,
      stats,
    };
  }

  for (const hunk of parsedDiff.hunks) {
    const groups = partitionHunkReplacementGroups(hunk.lines);

    for (const group of groups) {
      if (group.addedLines.length === 0) {
        continue;
      }

      const addedScanned = scanDiffLineGroupTokens(group.addedLines, true, languageVariant);
      if (addedScanned.tokens.length === 0) {
        continue;
      }

      for (const token of addedScanned.tokens) {
        let allLineTokens = allTokensByAddedLine.get(token.lineNumber);
        if (!allLineTokens) {
          allLineTokens = [];
          allTokensByAddedLine.set(token.lineNumber, allLineTokens);
        }
        allLineTokens.push(token);
      }

      if (isAddedFile || group.deletedLines.length === 0) {
        for (const token of addedScanned.tokens) {
          let introList = introducedSpansByLine.get(token.lineNumber);
          if (!introList) {
            introList = [];
            introducedSpansByLine.set(token.lineNumber, introList);
          }
          introList.push(token);
        }
        continue;
      }

      const deletedScanned = scanDiffLineGroupTokens(group.deletedLines, false, languageVariant);
      const {
        matchedIndices: matchedAddedIndices,
        ambiguousTokenIndices,
        ambiguousLineNumbers,
        budgetExceeded,
      } = findMatchedAddedTokenIndices({
        deletedTokens: deletedScanned.tokens,
        addedTokens: addedScanned.tokens,
        addedLines: group.addedLines,
        maxOperationsPerGroup,
        maxFileOperations,
        maxEditDistance,
        maxDpCells,
        stats,
      });

      for (const ln of ambiguousLineNumbers) {
        ambiguousLines.add(ln);
        if (budgetExceeded) {
          fallbackBudgetExceededLines.add(ln);
        }
      }

      // Record non-unique optimal-alignment tokens independently per line so unchanged/ambiguous
      // tokens fail closed without suppressing separate genuinely new expressions.
      const ambiguousRawStarts = new Set<number>();
      for (const ambIdx of ambiguousTokenIndices) {
        const tok = addedScanned.tokens[ambIdx];
        if (tok) {
          ambiguousRawStarts.add(tok.rawStartOffset);
        }
      }

      const introducedRawStarts = new Set<number>();
      for (let idx = 0; idx < addedScanned.tokens.length; idx += 1) {
        const tok = addedScanned.tokens[idx];
        if (!tok || ambiguousLineNumbers.has(tok.lineNumber)) {
          continue;
        }
        if (!matchedAddedIndices.has(idx) && !ambiguousTokenIndices.has(idx)) {
          introducedRawStarts.add(tok.rawStartOffset);
        }
      }

      for (const tok of addedScanned.tokens) {
        if (ambiguousLineNumbers.has(tok.lineNumber)) {
          continue;
        }
        if (ambiguousRawStarts.has(tok.rawStartOffset)) {
          let ambList = ambiguousSpansByLine.get(tok.lineNumber);
          if (!ambList) {
            ambList = [];
            ambiguousSpansByLine.set(tok.lineNumber, ambList);
          }
          ambList.push(tok);
        }
        if (introducedRawStarts.has(tok.rawStartOffset)) {
          let introList = introducedSpansByLine.get(tok.lineNumber);
          if (!introList) {
            introList = [];
            introducedSpansByLine.set(tok.lineNumber, introList);
          }
          introList.push(tok);
        }
      }
    }
  }

  return {
    isJsTs: true,
    isAddedFile,
    introducedSpansByLine,
    ambiguousSpansByLine,
    allTokensByAddedLine,
    ambiguousLines,
    fallbackBudgetExceededLines,
    stats,
  };
}
