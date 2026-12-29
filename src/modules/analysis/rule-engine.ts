import type { SelectedReviewFile } from '../../types/review.types.js';
import { buildParsedDiffSyntaxProvenance } from '../../utils/diff-syntax-provenance.js';
import { sanitizeErrorForPersistence } from '../../utils/error-sanitizer.js';
import { tryNormalizeRepoRelativePath } from '../../utils/path-safety.js';
import type {
  StaticAnalysisFileInput,
  StaticAnalysisResult,
  StaticAnalysisRule,
  StaticFileAnalysisOutcome,
  StaticFindingCandidate,
  StaticRuleId,
} from './analysis.types.js';
import { parseSourceAst, resolveScriptKindForPath } from './ast-parser.js';
import { filterAndAnchorFindingsToDiff } from './diff-finding-filter.js';
import { fingerprintAndDeduplicateFindings } from './finding-fingerprint.js';
import { STATIC_RULE_REGISTRY, selectStaticRules } from './rule-registry.js';

export interface AnalyzeStaticFilesOptions {
  rules?: ReadonlyArray<StaticAnalysisRule>;
  ruleIds?: ReadonlyArray<StaticRuleId>;
}

/**
 * Adapts a Milestone 3 `SelectedReviewFile` cleanly into `StaticAnalysisFileInput`.
 */
export function toStaticAnalysisFileInput(file: SelectedReviewFile): StaticAnalysisFileInput {
  return {
    filePath: file.filePath,
    sourceContent: file.contextContent,
    parsedDiff: file.parsedDiff,
    lineMap: file.parsedDiff.lineMap,
    contextTruncated: file.contextTruncated,
  };
}

/**
 * Analyzes a collection of selected PR files purely in-process using syntax-only
 * `ts.createSourceFile()` AST rules, anchors findings strictly to eligible added
 * RIGHT-side diff lines, fingerprints with SHA-256, and deduplicates deterministically.
 *
 * Files that fail path validation, extension validation, diff consistency, context
 * completeness/truncation checks, or syntax parsing are explicitly reported as skipped
 * without halting analysis of remaining valid files.
 */
export function analyzeStaticFiles(
  files: ReadonlyArray<StaticAnalysisFileInput>,
  options: AnalyzeStaticFilesOptions = {},
): StaticAnalysisResult {
  const activeRules = options.rules ?? selectStaticRules(options.ruleIds);
  const outcomes: StaticFileAnalysisOutcome[] = [];
  const allValidatedCandidates: StaticFindingCandidate[] = [];

  let analyzedFileCount = 0;
  let skippedFileCount = 0;
  let findingsBeforeDiffFilter = 0;
  let findingsDiscardedByDiff = 0;

  for (const file of files) {
    const normalizedPath = tryNormalizeRepoRelativePath(file.filePath);
    if (normalizedPath === null) {
      skippedFileCount += 1;
      outcomes.push({
        filePath: '[UNSAFE_PATH]',
        status: 'SKIPPED_UNSAFE_PATH',
        language: null,
        skipReason: 'Rejected unsafe repository-relative file path',
        findingsBeforeDiffFilter: 0,
        findingsDiscardedByDiff: 0,
        findingsRetained: 0,
        diagnostics: [],
      });
      continue;
    }

    const scriptInfo = resolveScriptKindForPath(normalizedPath);
    if (!scriptInfo) {
      skippedFileCount += 1;
      outcomes.push({
        filePath: normalizedPath,
        status: 'SKIPPED_UNSUPPORTED',
        language: null,
        skipReason: 'Unsupported file extension for JS/TS syntax analysis',
        findingsBeforeDiffFilter: 0,
        findingsDiscardedByDiff: 0,
        findingsRetained: 0,
        diagnostics: [],
      });
      continue;
    }

    if (file.contextTruncated) {
      skippedFileCount += 1;
      outcomes.push({
        filePath: normalizedPath,
        status: 'SKIPPED_TRUNCATED_CONTEXT',
        language: scriptInfo.language,
        skipReason: 'Pinned file source content was truncated; refusing incomplete AST analysis',
        findingsBeforeDiffFilter: 0,
        findingsDiscardedByDiff: 0,
        findingsRetained: 0,
        diagnostics: [],
      });
      continue;
    }

    if (file.sourceContent === null || typeof file.sourceContent !== 'string') {
      skippedFileCount += 1;
      outcomes.push({
        filePath: normalizedPath,
        status: 'SKIPPED_MISSING_CONTEXT',
        language: scriptInfo.language,
        skipReason: 'Full pinned source content unavailable; refusing patch-only AST analysis',
        findingsBeforeDiffFilter: 0,
        findingsDiscardedByDiff: 0,
        findingsRetained: 0,
        diagnostics: [],
      });
      continue;
    }

    const resolvedLineMap = file.lineMap ?? file.parsedDiff.lineMap;
    const normalizedDiffPath = tryNormalizeRepoRelativePath(file.parsedDiff.filePath);
    const normalizedLineMapPath = tryNormalizeRepoRelativePath(resolvedLineMap.filePath);

    if (
      normalizedDiffPath !== normalizedPath ||
      normalizedLineMapPath !== normalizedPath ||
      file.parsedDiff.parseStatus !== 'parsed'
    ) {
      skippedFileCount += 1;
      outcomes.push({
        filePath: normalizedPath,
        status: 'SKIPPED_DIFF_MISMATCH',
        language: scriptInfo.language,
        skipReason:
          file.parsedDiff.parseStatus !== 'parsed'
            ? `Parsed diff status "${file.parsedDiff.parseStatus}" is ineligible for static line anchoring`
            : 'Parsed diff or diff-line map file path does not match the analyzed file',
        findingsBeforeDiffFilter: 0,
        findingsDiscardedByDiff: 0,
        findingsRetained: 0,
        diagnostics: [],
      });
      continue;
    }

    const parsedAst = parseSourceAst(normalizedPath, file.sourceContent);
    if (!parsedAst.ok) {
      skippedFileCount += 1;
      outcomes.push({
        filePath: normalizedPath,
        status: 'SKIPPED_PARSE_ERROR',
        language: parsedAst.language ?? scriptInfo.language,
        skipReason: parsedAst.errorMessage,
        findingsBeforeDiffFilter: 0,
        findingsDiscardedByDiff: 0,
        findingsRetained: 0,
        diagnostics: parsedAst.diagnostics,
      });
      continue;
    }

    const fileCandidates: StaticFindingCandidate[] = [];
    let ruleExecutionError: string | null = null;

    for (const rule of activeRules) {
      try {
        const rawMatches = rule.analyze({
          filePath: normalizedPath,
          sourceFile: parsedAst.sourceFile,
          language: parsedAst.language,
        });

        for (const match of rawMatches) {
          fileCandidates.push({
            ruleId: rule.ruleId,
            title: rule.title,
            category: rule.category,
            severity: rule.defaultSeverity,
            confidence: rule.confidence,
            description: rule.description,
            recommendation: rule.recommendation,
            filePath: normalizedPath,
            line: match.line,
            endLine: match.endLine,
            column: match.column,
            endColumn: match.endColumn,
            evidence: match.evidence,
            source: 'static',
            ...(match.provenanceSpans !== undefined
              ? { provenanceSpans: match.provenanceSpans }
              : {}),
            ...(match.fingerprintSalt !== undefined
              ? { fingerprintSalt: match.fingerprintSalt }
              : {}),
          });
        }
      } catch (err) {
        const sanitized = sanitizeErrorForPersistence(err, 160);
        ruleExecutionError = `Rule ${rule.ruleId} failed (${sanitized.code}): ${sanitized.message}`;
        break;
      }
    }

    if (ruleExecutionError !== null) {
      skippedFileCount += 1;
      outcomes.push({
        filePath: normalizedPath,
        status: 'SKIPPED_RULE_ERROR',
        language: parsedAst.language,
        skipReason: ruleExecutionError,
        findingsBeforeDiffFilter: 0,
        findingsDiscardedByDiff: 0,
        findingsRetained: 0,
        diagnostics: [],
      });
      continue;
    }

    analyzedFileCount += 1;
    const rawCountForFile = fileCandidates.length;
    findingsBeforeDiffFilter += rawCountForFile;

    const diffProvenance = buildParsedDiffSyntaxProvenance(file.parsedDiff);
    const diffFiltered = filterAndAnchorFindingsToDiff(
      fileCandidates,
      resolvedLineMap,
      diffProvenance,
    );
    findingsDiscardedByDiff += diffFiltered.discardedCount;

    for (const retained of diffFiltered.retained) {
      allValidatedCandidates.push(retained);
    }

    outcomes.push({
      filePath: normalizedPath,
      status: 'ANALYZED',
      language: parsedAst.language,
      skipReason: null,
      findingsBeforeDiffFilter: rawCountForFile,
      findingsDiscardedByDiff: diffFiltered.discardedCount,
      findingsRetained: diffFiltered.retained.length,
      diagnostics: [],
    });
  }

  const deduped = fingerprintAndDeduplicateFindings(allValidatedCandidates);

  return {
    analyzedFileCount,
    skippedFileCount,
    findingsBeforeDiffFilter,
    findingsDiscardedByDiff,
    findingsBeforeDeduplication: allValidatedCandidates.length,
    duplicateFindingsRemoved: deduped.duplicateCount,
    findings: deduped.findings,
    fileOutcomes: outcomes,
  };
}

/**
 * Convenience analyzer directly accepting `SelectedReviewFile[]` from `selectAndBudgetReviewFiles`.
 */
export function analyzeSelectedReviewFiles(
  selectedFiles: ReadonlyArray<SelectedReviewFile>,
  options: AnalyzeStaticFilesOptions = {},
): StaticAnalysisResult {
  const inputs = selectedFiles.map(toStaticAnalysisFileInput);
  return analyzeStaticFiles(inputs, {
    rules:
      options.rules ??
      (options.ruleIds ? selectStaticRules(options.ruleIds) : STATIC_RULE_REGISTRY),
  });
}
