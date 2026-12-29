import ts from 'typescript';
import type { ParsedFileDiff } from '../../types/diff.types.js';
import type { SelectedReviewFile } from '../../types/review.types.js';
import { sha256Hex } from '../../utils/crypto.js';
import {
  containsExternalUrl,
  sanitizeEvidenceForOutput,
  sanitizeMarkdownText,
} from '../../utils/markdown-sanitizer.js';
import { tryNormalizeRepoRelativePath } from '../../utils/path-safety.js';
import {
  createEmptyValidationRejectionCounters,
  MAX_AI_FINDING_LINE_SPAN,
  type AiCandidateFinding,
  type AiFindingConfidence,
  type AiValidationRejectionCounters,
  type ValidatedAiFinding,
} from '../llm/ai.types.js';
import {
  buildParsedDiffSyntaxProvenance,
  getLanguageVariantForPath,
  isJsTsFilePath,
  type DiffTokenSpan,
  type ParsedDiffSyntaxProvenance,
} from './diff-syntax-provenance.js';

export { MAX_AI_FINDING_LINE_SPAN };
export const DEFAULT_MAX_VALIDATED_TITLE_CHARS = 180;
export const DEFAULT_MAX_VALIDATED_TEXT_CHARS = 1500;
export const DEFAULT_MAX_VALIDATED_EVIDENCE_CHARS = 320;

const CONFIDENCE_RANK: Readonly<Record<AiFindingConfidence, number>> = {
  low: 1,
  medium: 2,
  high: 3,
};

export interface ValidateAiFindingsInput {
  candidates: ReadonlyArray<AiCandidateFinding>;
  selectedFiles: ReadonlyArray<SelectedReviewFile>;
  redactedSourceByPath: ReadonlyMap<string, string>;
  minConfidence?: AiFindingConfidence;
}

export interface ValidateAiFindingsResult {
  findings: ValidatedAiFinding[];
  rejectionCounters: AiValidationRejectionCounters;
}

interface BoundedWindowLine {
  lineNumber: number;
  normalized: string;
  rawText?: string;
  isAddedRightSide: boolean;
}

interface MatchedEvidenceSpan {
  startLine: number;
  startColumn: number;
  endLine: number;
  endColumn: number;
}

export interface EvidenceMatchResult {
  matched: boolean;
  startLine: number | null;
  endLine: number | null;
  matchedAddedLines: number[];
  ambiguousProvenance?: boolean;
}

function normalizeLineForEvidenceMatch(line: string): string {
  return line.replace(/\s+/g, ' ').trim();
}

function normalizeTitleFingerprintKey(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .slice(0, 120);
}

function extractBoundedWindowLines(params: {
  file: SelectedReviewFile;
  redactedSource: string | null;
  line: number;
  endLine: number;
  cachedSourceLines?: ReadonlyArray<string>;
  cachedNormalizedLines?: ReadonlyArray<string>;
}): { windowLines: BoundedWindowLine[]; maxLineNumber: number | null } {
  const spanLines = params.endLine - params.line + 1;
  if (params.line < 1 || params.endLine < params.line || spanLines > MAX_AI_FINDING_LINE_SPAN) {
    return { windowLines: [], maxLineNumber: null };
  }

  const startLine = Math.max(1, params.line - 1);
  const endLineBounded = params.endLine + 1;
  const addedMap = params.file.parsedDiff.lineMap.validRightSideLines;

  if (params.redactedSource !== null) {
    const allLines =
      params.cachedSourceLines ??
      params.redactedSource.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
    const maxLineNumber = allLines.length;
    if (params.line > maxLineNumber || params.endLine > maxLineNumber) {
      return { windowLines: [], maxLineNumber };
    }

    const boundedEnd = Math.min(maxLineNumber, endLineBounded);
    const windowLines: BoundedWindowLine[] = [];
    for (let ln = startLine; ln <= boundedEnd; ln += 1) {
      const rawLine = allLines[ln - 1] ?? '';
      const normalized =
        params.cachedNormalizedLines?.[ln - 1] ?? normalizeLineForEvidenceMatch(rawLine);
      windowLines.push({
        lineNumber: ln,
        normalized,
        rawText: rawLine,
        isAddedRightSide: addedMap.has(ln),
      });
    }
    return { windowLines, maxLineNumber };
  }

  // Context omitted due to budget limits: inspect ONLY a strictly bounded window [line-1, endLine+1].
  const rightLineByNumber = new Map<number, string>();
  for (let ln = startLine; ln <= endLineBounded; ln += 1) {
    const added = addedMap.get(ln);
    if (added) {
      rightLineByNumber.set(ln, added.content);
    }
  }

  // Include diff hunk RIGHT-side lines only within `[startLine, endLineBounded]` to support contiguous
  // multi-line spans mixing added & context lines without scanning unrelated file ranges.
  for (const hunk of params.file.parsedDiff.hunks) {
    const hunkEnd = hunk.newStart + Math.max(0, hunk.newCount);
    if (hunk.newStart > endLineBounded || hunkEnd < startLine) {
      continue;
    }
    for (const diffLine of hunk.lines) {
      if (
        diffLine.newLineNumber !== null &&
        diffLine.newLineNumber >= startLine &&
        diffLine.newLineNumber <= endLineBounded &&
        !rightLineByNumber.has(diffLine.newLineNumber)
      ) {
        rightLineByNumber.set(diffLine.newLineNumber, diffLine.content);
      }
    }
  }

  const windowLines: BoundedWindowLine[] = [];
  for (let ln = startLine; ln <= endLineBounded; ln += 1) {
    const content = rightLineByNumber.get(ln);
    if (content !== undefined) {
      windowLines.push({
        lineNumber: ln,
        normalized: normalizeLineForEvidenceMatch(content),
        rawText: content,
        isAddedRightSide: addedMap.has(ln),
      });
    }
  }

  return { windowLines, maxLineNumber: null };
}

function collectAddedLines(lines: ReadonlyArray<BoundedWindowLine>): number[] {
  const result: number[] = [];
  for (const item of lines) {
    if (item.isAddedRightSide) {
      result.push(item.lineNumber);
    }
  }
  return result;
}

function isAttributedMatch(
  match: EvidenceMatchResult,
  candidateLine: number,
  candidateEndLine: number,
): boolean {
  if (!match.matched || match.startLine === null || match.endLine === null) {
    return false;
  }
  // Matched range must intersect declared `[candidateLine, candidateEndLine]` AND include at
  // least one added RIGHT-side line inside that declared candidate range.
  const intersectsDeclaredRange =
    match.startLine <= candidateEndLine && match.endLine >= candidateLine;
  if (!intersectsDeclaredRange) {
    return false;
  }
  return match.matchedAddedLines.some((ln) => ln >= candidateLine && ln <= candidateEndLine);
}

function resolveScriptKind(filePath: string): {
  scriptKind: ts.ScriptKind;
  languageVariant: ts.LanguageVariant;
} {
  const lower = filePath.toLowerCase();
  const languageVariant = getLanguageVariantForPath(filePath);
  if (lower.endsWith('.tsx')) {
    return { scriptKind: ts.ScriptKind.TSX, languageVariant };
  }
  if (lower.endsWith('.jsx')) {
    return { scriptKind: ts.ScriptKind.JSX, languageVariant };
  }
  if (lower.endsWith('.js') || lower.endsWith('.mjs') || lower.endsWith('.cjs')) {
    return { scriptKind: ts.ScriptKind.JS, languageVariant };
  }
  return { scriptKind: ts.ScriptKind.TS, languageVariant };
}

const DELIMITER_ONLY_TOKEN_KINDS = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.EndOfFileToken,
  ts.SyntaxKind.OpenBraceToken,
  ts.SyntaxKind.CloseBraceToken,
  ts.SyntaxKind.OpenParenToken,
  ts.SyntaxKind.CloseParenToken,
  ts.SyntaxKind.OpenBracketToken,
  ts.SyntaxKind.CloseBracketToken,
  ts.SyntaxKind.SemicolonToken,
  ts.SyntaxKind.CommaToken,
  ts.SyntaxKind.DotToken,
]);

const TRIVIAL_WRAPPER_DELIMITER_KINDS = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.SemicolonToken,
  ts.SyntaxKind.CommaToken,
  ts.SyntaxKind.OpenBraceToken,
  ts.SyntaxKind.CloseBraceToken,
]);

const NON_JS_TRIVIA_COMMENT_LINE_REGEX = /^\s*(?:$|\/\/|#|\/\*|\*|<!--|>)/;

interface ScannedWindowToken {
  readonly line: number;
  readonly endLine: number;
  readonly startColumn: number;
  readonly endColumn: number;
  readonly startPos: number;
  readonly endPos: number;
  readonly lineTokenIndex: number;
  readonly kind: ts.SyntaxKind;
  readonly text: string;
  readonly isMeaningful: boolean;
  readonly isIntroduced: boolean;
  readonly isAmbiguous: boolean;
}

function findNormalizedNeedleColumnSpan(
  rawLine: string,
  normalizedNeedle: string,
): { startColumn: number; endColumn: number } {
  const normChars: string[] = [];
  const rawStarts: number[] = [];
  const rawEnds: number[] = [];

  let i = 0;
  while (i < rawLine.length && /\s/.test(rawLine[i] ?? '')) {
    i += 1;
  }

  let endLimit = rawLine.length;
  while (endLimit > i && /\s/.test(rawLine[endLimit - 1] ?? '')) {
    endLimit -= 1;
  }

  while (i < endLimit) {
    const ch = rawLine[i] ?? '';
    if (/\s/.test(ch)) {
      const wsStart = i;
      while (i < endLimit && /\s/.test(rawLine[i] ?? '')) {
        i += 1;
      }
      normChars.push(' ');
      rawStarts.push(wsStart);
      rawEnds.push(i);
    } else {
      normChars.push(ch);
      rawStarts.push(i);
      rawEnds.push(i + 1);
      i += 1;
    }
  }

  const normalized = normChars.join('');
  const matchIdx = normalized.indexOf(normalizedNeedle);
  if (matchIdx === -1 || normalizedNeedle.length === 0) {
    return { startColumn: 0, endColumn: rawLine.length };
  }

  const endIdx = matchIdx + normalizedNeedle.length - 1;
  return {
    startColumn: rawStarts[matchIdx] ?? 0,
    endColumn: rawEnds[endIdx] ?? rawLine.length,
  };
}

function isTokenInMatchedColumnSpan(
  tokenLine: number,
  tokenEndLine: number,
  startColumn: number,
  endColumn: number,
  matchedSpan: MatchedEvidenceSpan,
): boolean {
  if (tokenEndLine < matchedSpan.startLine || tokenLine > matchedSpan.endLine) {
    return false;
  }
  if (tokenLine === matchedSpan.startLine && endColumn <= matchedSpan.startColumn) {
    return false;
  }
  if (tokenEndLine === matchedSpan.endLine && startColumn >= matchedSpan.endColumn) {
    return false;
  }
  return true;
}

function isTokenInDiffSpanMap(params: {
  spansByLine: ReadonlyMap<number, ReadonlyArray<DiffTokenSpan>>;
  line: number;
  startColumn: number;
  endColumn: number;
  lineTokenIndex: number;
  rawLineText: string;
  diffProvenance: ParsedDiffSyntaxProvenance;
  addedDiffContentByLine: ReadonlyMap<number, string>;
}): boolean {
  const spans = params.spansByLine.get(params.line);
  if (!spans || spans.length === 0) {
    return false;
  }

  const diffLineRaw = params.addedDiffContentByLine.get(params.line);
  if (diffLineRaw === params.rawLineText) {
    return spans.some(
      (span) =>
        !span.isTrivialDelimiter &&
        span.startColumn < params.endColumn &&
        span.endColumn > params.startColumn,
    );
  }

  const allLineTokens = params.diffProvenance.allTokensByAddedLine.get(params.line);
  if (!allLineTokens) {
    return spans.some((span) => !span.isTrivialDelimiter);
  }
  const targetSpan = allLineTokens[params.lineTokenIndex];
  if (!targetSpan) {
    return false;
  }
  return spans.some(
    (span) =>
      !span.isTrivialDelimiter &&
      span.startColumn === targetSpan.startColumn &&
      span.endColumn === targetSpan.endColumn,
  );
}

function isTokenAmbiguousInDiff(params: {
  line: number;
  startColumn: number;
  endColumn: number;
  lineTokenIndex: number;
  rawLineText: string;
  addedLineSet: ReadonlySet<number>;
  diffProvenance?: ParsedDiffSyntaxProvenance;
  addedDiffContentByLine: ReadonlyMap<number, string>;
}): boolean {
  if (!params.addedLineSet.has(params.line)) {
    return false;
  }
  const provenance = params.diffProvenance;
  if (!provenance || !provenance.isJsTs) {
    return false;
  }
  if (
    provenance.ambiguousLines.has(params.line) ||
    provenance.fallbackBudgetExceededLines.has(params.line)
  ) {
    return true;
  }
  return isTokenInDiffSpanMap({
    spansByLine: provenance.ambiguousSpansByLine,
    line: params.line,
    startColumn: params.startColumn,
    endColumn: params.endColumn,
    lineTokenIndex: params.lineTokenIndex,
    rawLineText: params.rawLineText,
    diffProvenance: provenance,
    addedDiffContentByLine: params.addedDiffContentByLine,
  });
}

function isTokenIntroducedInDiff(params: {
  line: number;
  startColumn: number;
  endColumn: number;
  lineTokenIndex: number;
  rawLineText: string;
  addedLineSet: ReadonlySet<number>;
  diffProvenance?: ParsedDiffSyntaxProvenance;
  addedDiffContentByLine: ReadonlyMap<number, string>;
}): boolean {
  if (!params.addedLineSet.has(params.line)) {
    return false;
  }

  const provenance = params.diffProvenance;
  if (!provenance || !provenance.isJsTs) {
    return true;
  }

  if (
    provenance.ambiguousLines.has(params.line) ||
    provenance.fallbackBudgetExceededLines.has(params.line)
  ) {
    return false;
  }

  if (
    isTokenInDiffSpanMap({
      spansByLine: provenance.ambiguousSpansByLine,
      line: params.line,
      startColumn: params.startColumn,
      endColumn: params.endColumn,
      lineTokenIndex: params.lineTokenIndex,
      rawLineText: params.rawLineText,
      diffProvenance: provenance,
      addedDiffContentByLine: params.addedDiffContentByLine,
    })
  ) {
    return false;
  }

  return isTokenInDiffSpanMap({
    spansByLine: provenance.introducedSpansByLine,
    line: params.line,
    startColumn: params.startColumn,
    endColumn: params.endColumn,
    lineTokenIndex: params.lineTokenIndex,
    rawLineText: params.rawLineText,
    diffProvenance: provenance,
    addedDiffContentByLine: params.addedDiffContentByLine,
  });
}

function computeLineStartPositions(orderedLines: ReadonlyArray<string>): number[] {
  const starts: number[] = [];
  let offset = 0;
  for (const lineText of orderedLines) {
    starts.push(offset);
    offset += lineText.length + 1;
  }
  return starts;
}

function findLineIndexByOffset(lineStarts: ReadonlyArray<number>, pos: number): number {
  let low = 0;
  let high = lineStarts.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    const start = lineStarts[mid] ?? 0;
    if (start <= pos) {
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return Math.max(0, high);
}

function scanWindowTokensWithProvenance(params: {
  windowSource: string;
  baseLineNumber: number;
  lineStartPositions: ReadonlyArray<number>;
  lineRawTexts: ReadonlyMap<number, string>;
  languageVariant: ts.LanguageVariant;
  addedLineSet: ReadonlySet<number>;
  diffProvenance?: ParsedDiffSyntaxProvenance;
  addedDiffContentByLine: ReadonlyMap<number, string>;
}): ScannedWindowToken[] {
  const scanner = ts.createScanner(
    ts.ScriptTarget.Latest,
    true,
    params.languageVariant,
    params.windowSource,
  );
  const { lineStartPositions } = params;
  const tokens: ScannedWindowToken[] = [];
  const lineTokenCounts = new Map<number, number>();
  const templateBraceDepthStack: number[] = [];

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

    const startPos = scanner.getTokenStart();
    const endPos = scanner.getTokenEnd();
    const startLineIdx = findLineIndexByOffset(lineStartPositions, startPos);
    const endLineIdx = findLineIndexByOffset(lineStartPositions, Math.max(startPos, endPos - 1));
    const line = params.baseLineNumber + startLineIdx;
    const endLine = params.baseLineNumber + endLineIdx;
    const lineStartOffset = lineStartPositions[startLineIdx] ?? 0;
    const startColumn = Math.max(0, startPos - lineStartOffset);
    const rawLineText = params.lineRawTexts.get(line) ?? '';
    const endColumn =
      endLine === line ? Math.max(startColumn, endPos - lineStartOffset) : rawLineText.length;

    const lineTokenIndex = lineTokenCounts.get(line) ?? 0;
    lineTokenCounts.set(line, lineTokenIndex + 1);

    const isMeaningful = !DELIMITER_ONLY_TOKEN_KINDS.has(kind);
    const isAmbiguous =
      !TRIVIAL_WRAPPER_DELIMITER_KINDS.has(kind) &&
      isTokenAmbiguousInDiff({
        line,
        startColumn,
        endColumn,
        lineTokenIndex,
        rawLineText,
        addedLineSet: params.addedLineSet,
        diffProvenance: params.diffProvenance,
        addedDiffContentByLine: params.addedDiffContentByLine,
      });
    const isIntroduced =
      !isAmbiguous &&
      !TRIVIAL_WRAPPER_DELIMITER_KINDS.has(kind) &&
      isTokenIntroducedInDiff({
        line,
        startColumn,
        endColumn,
        lineTokenIndex,
        rawLineText,
        addedLineSet: params.addedLineSet,
        diffProvenance: params.diffProvenance,
        addedDiffContentByLine: params.addedDiffContentByLine,
      });

    tokens.push({
      line,
      endLine,
      startColumn,
      endColumn,
      startPos,
      endPos,
      lineTokenIndex,
      kind,
      text: scanner.getTokenText(),
      isMeaningful,
      isIntroduced,
      isAmbiguous,
    });

    kind = scanner.scan();
  }

  return tokens;
}

function getPosRangeForSpan(
  sourceFile: ts.SourceFile,
  baseLineNumber: number,
  matchedSpan: MatchedEvidenceSpan,
): { startPos: number; endPos: number } {
  const lineStarts = sourceFile.getLineStarts();
  const startLineIdx = Math.max(
    0,
    Math.min(lineStarts.length - 1, matchedSpan.startLine - baseLineNumber),
  );
  const endLineIdx = Math.max(
    0,
    Math.min(lineStarts.length - 1, matchedSpan.endLine - baseLineNumber),
  );
  const startPos = (lineStarts[startLineIdx] ?? 0) + matchedSpan.startColumn;
  const endPos = (lineStarts[endLineIdx] ?? 0) + matchedSpan.endColumn;
  return { startPos, endPos: Math.max(startPos + 1, endPos) };
}

function hasNestedStatementOverlappingPosRange(
  node: ts.Node,
  sourceFile: ts.SourceFile,
  rangeStartPos: number,
  rangeEndPos: number,
): boolean {
  let found = false;
  const check = (current: ts.Node): void => {
    if (found) {
      return;
    }
    ts.forEachChild(current, (child) => {
      if (found) {
        return;
      }
      if (ts.isStatement(child)) {
        const childStart = child.getStart(sourceFile);
        const childEnd = child.getEnd();
        if (childStart < rangeEndPos && childEnd > rangeStartPos) {
          found = true;
          return;
        }
      }
      check(child);
    });
  };
  check(node);
  return found;
}

function collectAtomicStatementsOverlappingPosRange(
  container: ts.Node,
  sourceFile: ts.SourceFile,
  rangeStartPos: number,
  rangeEndPos: number,
  output: ts.Statement[],
): void {
  const visit = (parent: ts.Node): void => {
    ts.forEachChild(parent, (child) => {
      if (ts.isStatement(child) && !ts.isBlock(child)) {
        const childStart = child.getStart(sourceFile);
        const childEnd = child.getEnd();
        if (childStart < rangeEndPos && childEnd > rangeStartPos) {
          if (
            hasNestedStatementOverlappingPosRange(child, sourceFile, rangeStartPos, rangeEndPos)
          ) {
            visit(child);
          } else {
            output.push(child);
          }
        }
        return;
      }
      visit(child);
    });
  };

  visit(container);
}

function tokensOverlappingPosRange(
  tokens: ReadonlyArray<ScannedWindowToken>,
  startPos: number,
  endPos: number,
): ScannedWindowToken[] {
  return tokens.filter((t) => t.startPos < endPos && t.endPos > startPos);
}

function hasPureLhsRenameOnly(
  sourceFile: ts.SourceFile,
  rangeStartPos: number,
  rangeEndPos: number,
  tokens: ReadonlyArray<ScannedWindowToken>,
): boolean {
  let detectedPureLhsRename = false;

  const inspect = (node: ts.Node): void => {
    if (detectedPureLhsRename) {
      return;
    }

    if (ts.isVariableDeclaration(node) && node.initializer) {
      const nodeStart = node.getStart(sourceFile);
      const nodeEnd = node.getEnd();
      if (nodeStart < rangeEndPos && nodeEnd > rangeStartPos) {
        const initTokens = tokensOverlappingPosRange(
          tokens,
          node.initializer.getStart(sourceFile),
          node.initializer.getEnd(),
        ).filter((t) => t.isMeaningful);

        const initIntroCount = initTokens.filter((t) => t.isIntroduced).length;
        if (initTokens.length > 0 && initIntroCount === 0) {
          const declIntroTokens = tokensOverlappingPosRange(tokens, nodeStart, nodeEnd).filter(
            (t) => t.isMeaningful && t.isIntroduced,
          );
          const nameStart = node.name.getStart(sourceFile);
          const nameEnd = node.name.getEnd();
          if (
            declIntroTokens.length > 0 &&
            declIntroTokens.every((t) => t.startPos >= nameStart && t.endPos <= nameEnd)
          ) {
            detectedPureLhsRename = true;
            return;
          }
        }
      }
    } else if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isIdentifier(node.left)
    ) {
      const nodeStart = node.getStart(sourceFile);
      const nodeEnd = node.getEnd();
      if (nodeStart < rangeEndPos && nodeEnd > rangeStartPos) {
        const rightTokens = tokensOverlappingPosRange(
          tokens,
          node.right.getStart(sourceFile),
          node.right.getEnd(),
        ).filter((t) => t.isMeaningful);

        const rightIntroCount = rightTokens.filter((t) => t.isIntroduced).length;
        if (rightTokens.length > 0 && rightIntroCount === 0) {
          const exprIntroTokens = tokensOverlappingPosRange(tokens, nodeStart, nodeEnd).filter(
            (t) => t.isMeaningful && t.isIntroduced,
          );
          const leftStart = node.left.getStart(sourceFile);
          const leftEnd = node.left.getEnd();
          if (
            exprIntroTokens.length > 0 &&
            exprIntroTokens.every((t) => t.startPos >= leftStart && t.endPos <= leftEnd)
          ) {
            detectedPureLhsRename = true;
            return;
          }
        }
      }
    }

    ts.forEachChild(node, inspect);
  };

  inspect(sourceFile);
  return detectedPureLhsRename;
}

type RiskExprNode =
  | ts.CallExpression
  | ts.NewExpression
  | ts.TaggedTemplateExpression
  | ts.JsxAttribute
  | ts.BinaryExpression;

function isAssignmentRiskNode(node: ts.Node): node is ts.BinaryExpression {
  if (
    !ts.isBinaryExpression(node) ||
    (node.operatorToken.kind !== ts.SyntaxKind.EqualsToken &&
      node.operatorToken.kind !== ts.SyntaxKind.PlusEqualsToken)
  ) {
    return false;
  }
  // Only count member/DOM property writes (e.g. `el.innerHTML = ...`), not arbitrary variable
  // metadata reassignments (`lastMeta = metadata`), as independent risk expressions.
  return ts.isPropertyAccessExpression(node.left) || ts.isElementAccessExpression(node.left);
}

function collectRiskExpressionsOverlappingPosRange(
  sourceFile: ts.SourceFile,
  rangeStartPos: number,
  rangeEndPos: number,
): RiskExprNode[] {
  const result: RiskExprNode[] = [];

  const visit = (node: ts.Node): void => {
    const start = node.getStart(sourceFile);
    const end = node.getEnd();
    if (end <= rangeStartPos || start >= rangeEndPos) {
      return;
    }

    if (
      ts.isCallExpression(node) ||
      ts.isNewExpression(node) ||
      ts.isTaggedTemplateExpression(node) ||
      ts.isJsxAttribute(node) ||
      isAssignmentRiskNode(node)
    ) {
      result.push(node);
    }

    ts.forEachChild(node, visit);
  };

  visit(sourceFile);
  return result;
}

function isDirectEvalCall(node: RiskExprNode): node is ts.CallExpression {
  return (
    ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'eval'
  );
}

function evaluateRiskExprProvenance(params: {
  expr: RiskExprNode;
  sourceFile: ts.SourceFile;
  tokens: ReadonlyArray<ScannedWindowToken>;
}): { isMateriallyAltered: boolean; isDirectEvalIgnoredArgOnly: boolean; isAmbiguous: boolean } {
  const { expr, sourceFile, tokens } = params;

  if (isDirectEvalCall(expr)) {
    const calleeTokens = tokensOverlappingPosRange(
      tokens,
      expr.expression.getStart(sourceFile),
      expr.expression.getEnd(),
    ).filter((t) => t.isMeaningful);

    const firstArg = expr.arguments[0];
    const firstArgTokens = firstArg
      ? tokensOverlappingPosRange(tokens, firstArg.getStart(sourceFile), firstArg.getEnd()).filter(
          (t) => t.isMeaningful,
        )
      : [];

    const hasAmbiguousCore =
      calleeTokens.some((t) => t.isAmbiguous) || firstArgTokens.some((t) => t.isAmbiguous);
    if (hasAmbiguousCore) {
      return { isMateriallyAltered: false, isDirectEvalIgnoredArgOnly: false, isAmbiguous: true };
    }

    if (calleeTokens.some((t) => t.isIntroduced) || firstArgTokens.some((t) => t.isIntroduced)) {
      return { isMateriallyAltered: true, isDirectEvalIgnoredArgOnly: false, isAmbiguous: false };
    }

    const totalIntro = tokensOverlappingPosRange(
      tokens,
      expr.getStart(sourceFile),
      expr.getEnd(),
    ).filter((t) => t.isMeaningful && t.isIntroduced);

    return {
      isMateriallyAltered: false,
      isDirectEvalIgnoredArgOnly: totalIntro.length > 0,
      isAmbiguous: false,
    };
  }

  const exprStart = expr.getStart(sourceFile);
  const exprEnd = expr.getEnd();
  const exprTokens = tokensOverlappingPosRange(tokens, exprStart, exprEnd).filter(
    (t) => t.isMeaningful,
  );
  if (exprTokens.some((t) => t.isAmbiguous)) {
    return { isMateriallyAltered: false, isDirectEvalIgnoredArgOnly: false, isAmbiguous: true };
  }
  const introTokens = exprTokens.filter((t) => t.isIntroduced);
  if (introTokens.length === 0) {
    return { isMateriallyAltered: false, isDirectEvalIgnoredArgOnly: false, isAmbiguous: false };
  }

  // If the callee was NOT changed, reject benign metadata-only trailing ObjectLiteralExpression
  // option additions (e.g. `legacyWeakHash(payload, { label: "v2" })` or
  // `db.query("SELECT ... " + id, { auditTag })`) unless dynamic risk syntax or a non-object
  // evaluated argument changed.
  if (ts.isCallExpression(expr) || ts.isNewExpression(expr)) {
    const calleeStart = expr.expression.getStart(sourceFile);
    const calleeIntroduced = tokensOverlappingPosRange(
      tokens,
      calleeStart,
      expr.expression.getEnd(),
    ).some((t) => t.isMeaningful && t.isIntroduced);

    if (!calleeIntroduced) {
      const hasDynamicArgRiskSyntax = introTokens.some(
        (t) =>
          t.kind === ts.SyntaxKind.PlusToken ||
          t.kind === ts.SyntaxKind.TemplateHead ||
          t.kind === ts.SyntaxKind.TemplateMiddle ||
          t.kind === ts.SyntaxKind.TemplateTail,
      );
      const hasNonOptionsArgWithIntro = (expr.arguments ?? []).some((arg) => {
        if (ts.isObjectLiteralExpression(arg)) {
          return false;
        }
        return tokensOverlappingPosRange(tokens, arg.getStart(sourceFile), arg.getEnd()).some(
          (t) => t.isMeaningful && t.isIntroduced,
        );
      });
      if (!hasDynamicArgRiskSyntax && !hasNonOptionsArgWithIntro) {
        return {
          isMateriallyAltered: false,
          isDirectEvalIgnoredArgOnly: false,
          isAmbiguous: false,
        };
      }
    }
  }

  return { isMateriallyAltered: true, isDirectEvalIgnoredArgOnly: false, isAmbiguous: false };
}

function extractLowercaseIdentifierTokens(text: string): Set<string> {
  const matches = text.toLowerCase().match(/[a-z_$][a-z0-9_$]{2,}/g) ?? [];
  return new Set(matches);
}

function hasAddedCodeSyntaxProvenance(params: {
  filePath: string;
  windowLines: ReadonlyArray<BoundedWindowLine>;
  matchedSlice: ReadonlyArray<BoundedWindowLine>;
  matchedSpan: MatchedEvidenceSpan;
  candidateLine: number;
  candidateEndLine: number;
  candidateTitle: string;
  candidateDescription: string;
  diffProvenance?: ParsedDiffSyntaxProvenance;
  windowAstCache?: Map<string, ts.SourceFile>;
  windowTokenCache?: Map<string, ScannedWindowToken[]>;
}): boolean {
  const addedInMatch = params.matchedSlice.filter((item) => item.isAddedRightSide);
  const unchangedInMatch = params.matchedSlice.filter((item) => !item.isAddedRightSide);

  // Reject immediately if candidate anchor or any added line inside the matched slice belongs
  // to a replacement group whose exact LCS alignment could not be verified within resource bounds.
  if (params.diffProvenance?.isJsTs) {
    const { ambiguousLines, fallbackBudgetExceededLines } = params.diffProvenance;
    const isUnverifiedLine = (ln: number): boolean =>
      ambiguousLines.has(ln) || fallbackBudgetExceededLines.has(ln);
    if (
      isUnverifiedLine(params.candidateLine) ||
      addedInMatch.some((item) => isUnverifiedLine(item.lineNumber))
    ) {
      return false;
    }
  }

  const addedInCandidateRange = addedInMatch.filter(
    (item) => item.lineNumber >= params.candidateLine && item.lineNumber <= params.candidateEndLine,
  );
  if (addedInCandidateRange.length === 0) {
    return false;
  }

  // Non-JS/TS fallback: reject mixed context/added evidence and comment-only additions conservatively.
  if (!isJsTsFilePath(params.filePath)) {
    if (unchangedInMatch.length > 0) {
      return false;
    }
    return addedInCandidateRange.some(
      (line) => !NON_JS_TRIVIA_COMMENT_LINE_REGEX.test(line.normalized),
    );
  }

  const firstWin = params.windowLines[0];
  const lastWin = params.windowLines[params.windowLines.length - 1];
  if (!firstWin || !lastWin) {
    return false;
  }

  const baseLine = firstWin.lineNumber;
  const lineByNum = new Map<number, BoundedWindowLine>();
  const lineRawTexts = new Map<number, string>();
  const addedDiffContentByLine = new Map<number, string>();
  for (const item of params.windowLines) {
    lineByNum.set(item.lineNumber, item);
    lineRawTexts.set(item.lineNumber, item.rawText ?? item.normalized);
    if (item.isAddedRightSide) {
      addedDiffContentByLine.set(item.lineNumber, item.rawText ?? item.normalized);
    }
  }

  const orderedLines: string[] = [];
  for (let ln = firstWin.lineNumber; ln <= lastWin.lineNumber; ln += 1) {
    const win = lineByNum.get(ln);
    orderedLines.push(win ? (win.rawText ?? win.normalized) : '');
  }
  const windowSource = orderedLines.join('\n');
  const lineStartPositions = computeLineStartPositions(orderedLines);

  const { scriptKind, languageVariant } = resolveScriptKind(params.filePath);

  const addedLineSet = new Set(addedInMatch.map((l) => l.lineNumber));
  const candidateAddedLineSet = new Set(addedInCandidateRange.map((l) => l.lineNumber));
  const addedKey = [...addedLineSet].sort((a, b) => a - b).join(',');
  const tokenCacheKey = `${params.filePath}\u0000${String(baseLine)}\u0000${addedKey}\u0000${windowSource}`;

  let tokens = params.windowTokenCache?.get(tokenCacheKey);
  if (!tokens) {
    tokens = scanWindowTokensWithProvenance({
      windowSource,
      baseLineNumber: baseLine,
      lineStartPositions,
      lineRawTexts,
      languageVariant,
      addedLineSet,
      diffProvenance: params.diffProvenance,
      addedDiffContentByLine,
    });
    params.windowTokenCache?.set(tokenCacheKey, tokens);
  }

  const matchedTokens = tokens.filter(
    (tok) =>
      tok.isMeaningful &&
      isTokenInMatchedColumnSpan(
        tok.line,
        tok.endLine,
        tok.startColumn,
        tok.endColumn,
        params.matchedSpan,
      ),
  );

  const introducedMatchTokens: ScannedWindowToken[] = [];
  const unchangedMatchTokens: ScannedWindowToken[] = [];
  let hasIntroducedTokenInCandidateRange = false;

  for (const tok of matchedTokens) {
    if (tok.isIntroduced) {
      introducedMatchTokens.push(tok);
      for (let ln = tok.line; ln <= tok.endLine; ln += 1) {
        if (candidateAddedLineSet.has(ln)) {
          hasIntroducedTokenInCandidateRange = true;
        }
      }
    } else {
      unchangedMatchTokens.push(tok);
    }
  }

  // Condition 1: Candidate added lines in matched slice MUST introduce >= 1 meaningful token
  // after deleted-vs-added LCS normalization (eliminating comments, whitespace, quotes, formatting).
  if (!hasIntroducedTokenInCandidateRange || introducedMatchTokens.length === 0) {
    return false;
  }

  if (unchangedMatchTokens.length === 0) {
    return true;
  }

  const astCacheKey = `${params.filePath}\u0000${windowSource}`;
  let sourceFile = params.windowAstCache?.get(astCacheKey);
  if (!sourceFile) {
    sourceFile = ts.createSourceFile(
      params.filePath,
      windowSource,
      ts.ScriptTarget.Latest,
      true,
      scriptKind,
    );
    params.windowAstCache?.set(astCacheKey, sourceFile);
  }

  const { startPos: matchStartPos, endPos: matchEndPos } = getPosRangeForSpan(
    sourceFile,
    baseLine,
    params.matchedSpan,
  );

  // Condition 2: Pure LHS variable/assignment rename with completely unchanged RHS initializer -> REJECT.
  if (hasPureLhsRenameOnly(sourceFile, matchStartPos, matchEndPos, tokens)) {
    return false;
  }

  // Condition 3: Enforce atomic statement completeness. Unchanged sibling statements spanning a
  // non-added context line must always fail immediately (prevents bundling context lines).
  // When multiple statements sit on the same modified added line, evaluate unchanged vs altered
  // expressions independently below so a valid finding for a newly added sink is not masked.
  const atomicStatements: ts.Statement[] = [];
  collectAtomicStatementsOverlappingPosRange(
    sourceFile,
    sourceFile,
    matchStartPos,
    matchEndPos,
    atomicStatements,
  );

  const unchangedSameLineStmtRanges: Array<{ start: number; end: number }> = [];
  for (const stmt of atomicStatements) {
    const stmtStart = stmt.getStart(sourceFile);
    const stmtEnd = stmt.getEnd();
    const stmtTokens = tokensOverlappingPosRange(tokens, stmtStart, stmtEnd);
    const stmtIntro = stmtTokens.some((t) => t.isMeaningful && t.isIntroduced);
    if (!stmtIntro) {
      const touchesContextLine = stmtTokens.some((t) => !addedLineSet.has(t.line));
      if (touchesContextLine) {
        return false;
      }
      unchangedSameLineStmtRanges.push({ start: stmtStart, end: stmtEnd });
    }
  }

  // Condition 4: Inspect risk expressions overlapping the matched evidence span and attribute
  // provenance strictly per risk expression (never from arbitrary unrelated introduced tokens).
  const riskExprs = collectRiskExpressionsOverlappingPosRange(
    sourceFile,
    matchStartPos,
    matchEndPos,
  );

  const materiallyAlteredExprEntries: Array<{
    start: number;
    end: number;
    identifiers: Set<string>;
  }> = [];
  const unchangedRiskExprEntries: Array<{
    start: number;
    end: number;
    identifiers: Set<string>;
  }> = [];
  let hasIgnoredEvalArgOnly = false;

  for (const expr of riskExprs) {
    const evaluation = evaluateRiskExprProvenance({
      expr,
      sourceFile,
      tokens,
    });
    const exprStart = expr.getStart(sourceFile);
    const exprEnd = expr.getEnd();

    if (evaluation.isDirectEvalIgnoredArgOnly) {
      hasIgnoredEvalArgOnly = true;
      unchangedRiskExprEntries.push({ start: exprStart, end: exprEnd, identifiers: new Set() });
    } else if (evaluation.isAmbiguous) {
      unchangedRiskExprEntries.push({ start: exprStart, end: exprEnd, identifiers: new Set() });
    } else if (evaluation.isMateriallyAltered) {
      materiallyAlteredExprEntries.push({
        start: exprStart,
        end: exprEnd,
        identifiers: new Set(),
      });
    } else {
      const overlapsMatchedTokens = matchedTokens.some(
        (t) => t.startPos < exprEnd && t.endPos > exprStart,
      );
      if (overlapsMatchedTokens) {
        unchangedRiskExprEntries.push({
          start: exprStart,
          end: exprEnd,
          identifiers: new Set(),
        });
      }
    }
  }

  if (unchangedSameLineStmtRanges.length > 0 && materiallyAlteredExprEntries.length === 0) {
    return false;
  }

  const proseIdentifiers = extractLowercaseIdentifierTokens(
    `${params.candidateTitle} ${params.candidateDescription}`,
  );

  const isInsideRange = (tok: ScannedWindowToken, range: { start: number; end: number }): boolean =>
    tok.startPos < range.end && tok.endPos > range.start;

  const isInsideAnyRange = (
    tok: ScannedWindowToken,
    ranges: ReadonlyArray<{ start: number; end: number }>,
  ): boolean => ranges.some((r) => isInsideRange(tok, r));

  // Populate per-expression identifier sets strictly from tokens belonging to that expression,
  // excluding unchanged nested sub-expressions from parent materially-altered expressions.
  for (const entry of materiallyAlteredExprEntries) {
    for (const tok of matchedTokens) {
      if (isInsideRange(tok, entry) && !isInsideAnyRange(tok, unchangedRiskExprEntries)) {
        for (const id of extractLowercaseIdentifierTokens(tok.text)) {
          entry.identifiers.add(id);
        }
      }
    }
  }

  for (const entry of unchangedRiskExprEntries) {
    for (const tok of unchangedMatchTokens) {
      if (isInsideRange(tok, entry)) {
        for (const id of extractLowercaseIdentifierTokens(tok.text)) {
          entry.identifiers.add(id);
        }
      }
    }
  }

  // Only identifiers inside materially altered risk expressions can attribute risk provenance.
  const materiallyAlteredIdentifiers = new Set<string>();
  for (const entry of materiallyAlteredExprEntries) {
    for (const id of entry.identifiers) {
      materiallyAlteredIdentifiers.add(id);
    }
  }

  const unchangedRiskIdentifiersUnique = new Set<string>();
  for (const entry of unchangedRiskExprEntries) {
    for (const id of entry.identifiers) {
      if (!materiallyAlteredIdentifiers.has(id)) {
        unchangedRiskIdentifiersUnique.add(id);
      }
    }
  }

  const unchangedSameLineStmtIdentifiers = new Set<string>();
  for (const stmtRange of unchangedSameLineStmtRanges) {
    for (const tok of unchangedMatchTokens) {
      if (isInsideRange(tok, stmtRange)) {
        for (const id of extractLowercaseIdentifierTokens(tok.text)) {
          if (!materiallyAlteredIdentifiers.has(id)) {
            unchangedSameLineStmtIdentifiers.add(id);
          }
        }
      }
    }
  }

  const unchangedOtherIdentifiers = new Set<string>();
  for (const tok of unchangedMatchTokens) {
    if (
      !isInsideAnyRange(tok, unchangedRiskExprEntries) &&
      !isInsideAnyRange(tok, materiallyAlteredExprEntries)
    ) {
      for (const id of extractLowercaseIdentifierTokens(tok.text)) {
        if (!materiallyAlteredIdentifiers.has(id)) {
          unchangedOtherIdentifiers.add(id);
        }
      }
    }
  }

  if (
    hasIgnoredEvalArgOnly &&
    proseIdentifiers.has('eval') &&
    materiallyAlteredExprEntries.length === 0
  ) {
    return false;
  }

  const proseMentionsUniqueUnchangedRisk = [...unchangedRiskIdentifiersUnique].some((id) =>
    proseIdentifiers.has(id),
  );
  const proseMentionsUnchangedSameLineStmt = [...unchangedSameLineStmtIdentifiers].some((id) =>
    proseIdentifiers.has(id),
  );
  const proseMentionsUnchangedOther = [...unchangedOtherIdentifiers].some((id) =>
    proseIdentifiers.has(id),
  );

  // Reject immediately if the finding references an unchanged risk expression or unchanged
  // sibling statement — even if it also mentions a newly introduced identifier or separate sink.
  if (proseMentionsUniqueUnchangedRisk || proseMentionsUnchangedSameLineStmt) {
    return false;
  }

  const hasTargetedMateriallyAlteredExpr = materiallyAlteredExprEntries.some((entry) =>
    [...entry.identifiers].some((id) => proseIdentifiers.has(id)),
  );

  if (
    (unchangedRiskExprEntries.length > 0 || unchangedSameLineStmtRanges.length > 0) &&
    !hasTargetedMateriallyAlteredExpr
  ) {
    return false;
  }

  if (
    proseMentionsUnchangedOther &&
    !hasTargetedMateriallyAlteredExpr &&
    materiallyAlteredExprEntries.length === 0
  ) {
    return false;
  }

  if (materiallyAlteredExprEntries.length === 0 && !hasTargetedMateriallyAlteredExpr) {
    return unchangedMatchTokens.every(
      (t) =>
        t.kind === ts.SyntaxKind.ConstKeyword ||
        t.kind === ts.SyntaxKind.LetKeyword ||
        t.kind === ts.SyntaxKind.VarKeyword ||
        t.kind === ts.SyntaxKind.ReturnKeyword ||
        t.kind === ts.SyntaxKind.IfKeyword ||
        t.kind === ts.SyntaxKind.EqualsEqualsEqualsToken ||
        t.kind === ts.SyntaxKind.ExclamationEqualsEqualsToken,
    );
  }

  return true;
}

/**
 * Matches evidence strictly against a contiguous source region and returns the exact matched
 * source line range, added RIGHT-side line numbers, and syntax-verified provenance.
 */
export function matchEvidenceInBoundedWindow(params: {
  evidence: string;
  windowLines: ReadonlyArray<BoundedWindowLine>;
  candidateLine: number;
  candidateEndLine: number;
  filePath?: string;
  candidateTitle?: string;
  candidateDescription?: string;
  parsedDiff?: ParsedFileDiff;
  diffProvenance?: ParsedDiffSyntaxProvenance;
  windowAstCache?: Map<string, ts.SourceFile>;
  windowTokenCache?: Map<string, ScannedWindowToken[]>;
}): EvidenceMatchResult {
  const emptyResult: EvidenceMatchResult = {
    matched: false,
    startLine: null,
    endLine: null,
    matchedAddedLines: [],
  };

  if (params.windowLines.length === 0) {
    return emptyResult;
  }

  const evidenceLines = params.evidence
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .split('\n')
    .map((line) => normalizeLineForEvidenceMatch(line))
    .filter((line) => line.length > 0);

  if (evidenceLines.length === 0) {
    return emptyResult;
  }

  const joinedEvidence = evidenceLines.join(' ');
  const alnumCount = joinedEvidence.replace(/[^a-zA-Z0-9_$]/g, '').length;
  if (joinedEvidence.length < 3 || alnumCount < 2) {
    return emptyResult;
  }

  const resolvedProvenance =
    params.diffProvenance ??
    (params.parsedDiff ? buildParsedDiffSyntaxProvenance(params.parsedDiff) : undefined);

  const candidateMatches: Array<{
    result: EvidenceMatchResult;
    matchedSlice: ReadonlyArray<BoundedWindowLine>;
    matchedSpan: MatchedEvidenceSpan;
  }> = [];

  if (evidenceLines.length === 1) {
    const needle = evidenceLines[0] ?? '';
    for (let i = 0; i < params.windowLines.length; i += 1) {
      const current = params.windowLines[i];
      if (!current) {
        continue;
      }

      if (current.normalized.includes(needle)) {
        const slice = [current];
        const rawLine = current.rawText ?? current.normalized;
        const colSpan = findNormalizedNeedleColumnSpan(rawLine, needle);
        candidateMatches.push({
          matchedSlice: slice,
          matchedSpan: {
            startLine: current.lineNumber,
            startColumn: colSpan.startColumn,
            endLine: current.lineNumber,
            endColumn: colSpan.endColumn,
          },
          result: {
            matched: true,
            startLine: current.lineNumber,
            endLine: current.lineNumber,
            matchedAddedLines: collectAddedLines(slice),
          },
        });
        continue;
      }

      // Only attribute across an adjacent pair when the snippet genuinely crosses the line boundary.
      const next = params.windowLines[i + 1];
      if (
        next &&
        next.lineNumber === current.lineNumber + 1 &&
        !current.normalized.includes(needle) &&
        !next.normalized.includes(needle) &&
        `${current.normalized} ${next.normalized}`.includes(needle)
      ) {
        const slice = [current, next];
        const joined = `${current.normalized} ${next.normalized}`;
        const matchStartInJoined = joined.indexOf(needle);
        const curPrefixPart = joined.slice(matchStartInJoined, current.normalized.length);
        const nextSuffixLen = Math.max(
          0,
          matchStartInJoined + needle.length - (current.normalized.length + 1),
        );
        const nextSuffixPart = next.normalized.slice(0, nextSuffixLen);
        const curRaw = current.rawText ?? current.normalized;
        const nextRaw = next.rawText ?? next.normalized;
        const curCol =
          curPrefixPart.length > 0
            ? findNormalizedNeedleColumnSpan(curRaw, curPrefixPart.trim())
            : { startColumn: curRaw.length, endColumn: curRaw.length };
        const nextCol =
          nextSuffixPart.length > 0
            ? findNormalizedNeedleColumnSpan(nextRaw, nextSuffixPart.trim())
            : { startColumn: 0, endColumn: nextRaw.length };
        candidateMatches.push({
          matchedSlice: slice,
          matchedSpan: {
            startLine: current.lineNumber,
            startColumn: curCol.startColumn,
            endLine: next.lineNumber,
            endColumn: nextCol.endColumn,
          },
          result: {
            matched: true,
            startLine: current.lineNumber,
            endLine: next.lineNumber,
            matchedAddedLines: collectAddedLines(slice),
          },
        });
      }
    }
  } else {
    const count = evidenceLines.length;
    if (count > params.windowLines.length) {
      return emptyResult;
    }

    for (let startIdx = 0; startIdx <= params.windowLines.length - count; startIdx += 1) {
      const firstWindow = params.windowLines[startIdx];
      if (!firstWindow) {
        continue;
      }

      const matchedSlice: BoundedWindowLine[] = [];
      let matched = true;
      for (let k = 0; k < count; k += 1) {
        const winLine = params.windowLines[startIdx + k];
        const evLine = evidenceLines[k];
        if (!winLine || !evLine || winLine.lineNumber !== firstWindow.lineNumber + k) {
          matched = false;
          break;
        }

        if (k === 0 || k === count - 1) {
          if (!winLine.normalized.includes(evLine)) {
            matched = false;
            break;
          }
        } else if (winLine.normalized !== evLine) {
          matched = false;
          break;
        }
        matchedSlice.push(winLine);
      }

      if (matched && matchedSlice.length === count) {
        const lastWin = matchedSlice[count - 1];
        const firstRaw = firstWindow.rawText ?? firstWindow.normalized;
        const lastRaw = lastWin ? (lastWin.rawText ?? lastWin.normalized) : firstRaw;
        const firstEv = evidenceLines[0] ?? '';
        const lastEv = evidenceLines[count - 1] ?? '';
        const firstCol = findNormalizedNeedleColumnSpan(firstRaw, firstEv);
        const lastCol = findNormalizedNeedleColumnSpan(lastRaw, lastEv);
        candidateMatches.push({
          matchedSlice,
          matchedSpan: {
            startLine: firstWindow.lineNumber,
            startColumn: firstCol.startColumn,
            endLine: lastWin?.lineNumber ?? firstWindow.lineNumber,
            endColumn: lastCol.endColumn,
          },
          result: {
            matched: true,
            startLine: firstWindow.lineNumber,
            endLine: lastWin?.lineNumber ?? firstWindow.lineNumber,
            matchedAddedLines: collectAddedLines(matchedSlice),
          },
        });
      }
    }
  }

  for (const candidateMatch of candidateMatches) {
    if (
      isAttributedMatch(candidateMatch.result, params.candidateLine, params.candidateEndLine) &&
      hasAddedCodeSyntaxProvenance({
        filePath: params.filePath ?? 'snippet.ts',
        windowLines: params.windowLines,
        matchedSlice: candidateMatch.matchedSlice,
        matchedSpan: candidateMatch.matchedSpan,
        candidateLine: params.candidateLine,
        candidateEndLine: params.candidateEndLine,
        candidateTitle: params.candidateTitle ?? '',
        candidateDescription: params.candidateDescription ?? '',
        diffProvenance: resolvedProvenance,
        windowAstCache: params.windowAstCache,
        windowTokenCache: params.windowTokenCache,
      })
    ) {
      return candidateMatch.result;
    }
  }

  // Preserve matched span metadata if a match existed outside added lines or lacked added-code provenance.
  if (candidateMatches[0]) {
    const touchesAmbiguous =
      resolvedProvenance?.isJsTs === true &&
      (resolvedProvenance.ambiguousLines.has(params.candidateLine) ||
        resolvedProvenance.fallbackBudgetExceededLines.has(params.candidateLine) ||
        candidateMatches.some((cm) =>
          cm.matchedSlice.some(
            (l) =>
              l.isAddedRightSide &&
              (resolvedProvenance.ambiguousLines.has(l.lineNumber) ||
                resolvedProvenance.fallbackBudgetExceededLines.has(l.lineNumber) ||
                resolvedProvenance.ambiguousSpansByLine.has(l.lineNumber)),
          ),
        ));
    return {
      ...candidateMatches[0].result,
      matched: false,
      ...(touchesAmbiguous ? { ambiguousProvenance: true } : {}),
    };
  }

  return emptyResult;
}

export function computeAiFindingFingerprint(input: {
  filePath: string;
  line: number;
  endLine: number;
  category: string;
  title: string;
}): string {
  const canonical = [
    'source:ai',
    `path:${input.filePath}`,
    `line:${String(input.line)}`,
    `endLine:${String(input.endLine)}`,
    `category:${input.category}`,
    `title:${normalizeTitleFingerprintKey(input.title)}`,
  ].join('|');

  return sha256Hex(canonical);
}

/**
 * Validates untrusted LLM candidate findings strictly against the exact reviewed PR context:
 * - Lexical path safety & exact membership in `selectedFiles`
 * - Valid parsed diff and cited `line` present in `DiffLineMap.validRightSideLines`
 * - Actual line bounds against redacted source (never moving findings to nearby lines)
 * - Evidence presence in the cited redacted source/diff span
 * - Confidence filtering, prose URL rejection, and Markdown/HTML/`@mention` sanitization
 */
export function validateAiFindings(input: ValidateAiFindingsInput): ValidateAiFindingsResult {
  const counters = createEmptyValidationRejectionCounters();
  const minConfidence = input.minConfidence ?? 'medium';
  const minRank = CONFIDENCE_RANK[minConfidence];

  const fileByPath = new Map<string, SelectedReviewFile>();
  const diffProvenanceByPath = new Map<string, ParsedDiffSyntaxProvenance>();
  const sourceLinesByPath = new Map<string, ReadonlyArray<string>>();
  const normalizedLinesByPath = new Map<string, ReadonlyArray<string>>();
  const windowAstCache = new Map<string, ts.SourceFile>();
  const windowTokenCache = new Map<string, ScannedWindowToken[]>();
  const evidenceMatchCache = new Map<string, EvidenceMatchResult>();
  for (const file of input.selectedFiles) {
    const safe = tryNormalizeRepoRelativePath(file.filePath);
    if (safe !== null) {
      fileByPath.set(safe, file);
    }
  }

  const validated: ValidatedAiFinding[] = [];

  for (const candidate of input.candidates) {
    const normalizedPath = tryNormalizeRepoRelativePath(candidate.filePath);
    if (normalizedPath === null) {
      counters.invalidPath += 1;
      continue;
    }

    const file = fileByPath.get(normalizedPath);
    if (!file || file.parsedDiff.parseStatus !== 'parsed') {
      counters.invalidPath += 1;
      continue;
    }

    const line = Math.trunc(candidate.line);
    const rawEndLine =
      candidate.endLine !== undefined && candidate.endLine !== null
        ? Math.trunc(candidate.endLine)
        : line;

    const spanLines = rawEndLine - line + 1;
    if (
      !Number.isSafeInteger(line) ||
      line < 1 ||
      !Number.isSafeInteger(rawEndLine) ||
      rawEndLine < line ||
      spanLines > MAX_AI_FINDING_LINE_SPAN
    ) {
      counters.invalidLine += 1;
      continue;
    }

    const redactedSource = input.redactedSourceByPath.get(normalizedPath) ?? file.contextContent;
    let cachedSourceLines: ReadonlyArray<string> | undefined;
    let cachedNormalizedLines: ReadonlyArray<string> | undefined;
    if (redactedSource !== null) {
      cachedSourceLines = sourceLinesByPath.get(normalizedPath);
      if (!cachedSourceLines) {
        cachedSourceLines = redactedSource.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
        sourceLinesByPath.set(normalizedPath, cachedSourceLines);
        normalizedLinesByPath.set(
          normalizedPath,
          cachedSourceLines.map((item) => normalizeLineForEvidenceMatch(item)),
        );
      }
      cachedNormalizedLines = normalizedLinesByPath.get(normalizedPath);
    }

    const { windowLines, maxLineNumber } = extractBoundedWindowLines({
      file,
      redactedSource,
      line,
      endLine: rawEndLine,
      cachedSourceLines,
      cachedNormalizedLines,
    });

    if (maxLineNumber !== null && (line > maxLineNumber || rawEndLine > maxLineNumber)) {
      counters.invalidLine += 1;
      continue;
    }

    // Authoritative diff check: do NOT move findings to nearby lines
    if (!file.parsedDiff.lineMap.validRightSideLines.has(line)) {
      counters.nonAddedLine += 1;
      continue;
    }

    if (
      candidate.title.trim().length < 3 ||
      candidate.description.trim().length < 10 ||
      candidate.recommendation.trim().length < 5
    ) {
      counters.invalidSchema += 1;
      continue;
    }

    if (
      containsExternalUrl(candidate.title) ||
      containsExternalUrl(candidate.description) ||
      containsExternalUrl(candidate.recommendation)
    ) {
      counters.unsafeContentRejected += 1;
      continue;
    }

    let diffProvenance = diffProvenanceByPath.get(normalizedPath);
    if (!diffProvenance) {
      diffProvenance = buildParsedDiffSyntaxProvenance(file.parsedDiff);
      diffProvenanceByPath.set(normalizedPath, diffProvenance);
    }

    const evidenceCacheKey = [
      normalizedPath,
      String(line),
      String(rawEndLine),
      candidate.evidence,
      candidate.title,
      candidate.description,
    ].join('\u0000');

    let evidenceMatch = evidenceMatchCache.get(evidenceCacheKey);
    if (!evidenceMatch) {
      evidenceMatch = matchEvidenceInBoundedWindow({
        evidence: candidate.evidence,
        windowLines,
        candidateLine: line,
        candidateEndLine: rawEndLine,
        filePath: normalizedPath,
        candidateTitle: candidate.title,
        candidateDescription: candidate.description,
        diffProvenance,
        windowAstCache,
        windowTokenCache,
      });
      evidenceMatchCache.set(evidenceCacheKey, evidenceMatch);
    }
    if (!evidenceMatch.matched) {
      counters.unsupportedEvidence += 1;
      continue;
    }

    if (CONFIDENCE_RANK[candidate.confidence] < minRank) {
      counters.lowConfidenceFiltered += 1;
      continue;
    }

    const sanitizedTitle = sanitizeMarkdownText(candidate.title, {
      maxLength: DEFAULT_MAX_VALIDATED_TITLE_CHARS,
    });
    const sanitizedDescription = sanitizeMarkdownText(candidate.description, {
      maxLength: DEFAULT_MAX_VALIDATED_TEXT_CHARS,
    });
    const sanitizedRecommendation = sanitizeMarkdownText(candidate.recommendation, {
      maxLength: DEFAULT_MAX_VALIDATED_TEXT_CHARS,
    });
    const sanitizedEvidence = sanitizeEvidenceForOutput(candidate.evidence, {
      maxLength: DEFAULT_MAX_VALIDATED_EVIDENCE_CHARS,
      maxLines: 6,
    });

    if (
      sanitizedTitle.length < 3 ||
      sanitizedDescription.length < 10 ||
      sanitizedRecommendation.length < 5
    ) {
      counters.unsafeContentRejected += 1;
      continue;
    }

    const fingerprint = computeAiFindingFingerprint({
      filePath: normalizedPath,
      line,
      endLine: rawEndLine,
      category: candidate.category,
      title: sanitizedTitle,
    });

    validated.push({
      ruleId: null,
      title: sanitizedTitle,
      category: candidate.category,
      severity: candidate.severity,
      confidence: candidate.confidence,
      description: sanitizedDescription,
      recommendation: sanitizedRecommendation,
      filePath: normalizedPath,
      line,
      endLine: rawEndLine,
      column: null,
      endColumn: null,
      evidence: sanitizedEvidence,
      fingerprint,
      source: 'ai',
    });
  }

  return {
    findings: validated,
    rejectionCounters: counters,
  };
}
