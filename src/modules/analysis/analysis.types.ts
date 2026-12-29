import type ts from 'typescript';
import type { DiffLineMap, ParsedFileDiff } from '../../types/diff.types.js';

export type FindingSeverity = 'critical' | 'high' | 'medium' | 'low';

export type FindingConfidence = 'high' | 'medium' | 'low';

export type FindingCategory = 'security' | 'reliability';

export type FindingSource = 'static' | 'ai';

export type StaticFindingProvenanceStatus = 'introduced' | 'modified_or_relocated' | 'uncertain';

export type StaticRuleId =
  'SEC001' | 'SEC002' | 'SEC003' | 'SEC004' | 'SEC005' | 'SEC006' | 'REL001' | 'REL002';

export type SupportedAnalysisLanguage = 'javascript' | 'jsx' | 'typescript' | 'tsx';

/**
 * Standardized finding schema shared across static and future AI review layers.
 */
export interface ReviewFinding {
  ruleId: string | null;
  title: string;
  category: FindingCategory;
  severity: FindingSeverity;
  confidence: FindingConfidence;
  description: string;
  recommendation: string;
  filePath: string;
  line: number;
  endLine: number | null;
  column: number | null;
  endColumn: number | null;
  evidence: string;
  fingerprint: string;
  source: FindingSource;
}

/**
 * Standardized static analysis finding emitted strictly on an eligible added RIGHT-side diff line.
 */
export interface StaticAnalysisFinding extends ReviewFinding {
  ruleId: StaticRuleId;
  source: 'static';
  endLine: number;
  column: number;
  endColumn: number;
  /**
   * Deleted-vs-added syntax provenance classification:
   * - `introduced`: at least one participating non-trivia token is demonstrably newly introduced.
   * - `modified_or_relocated`: participating tokens matched deleted lines (e.g. reordered/moved code).
   * - `uncertain`: ambiguous optimal alignment, duplicate match, or provenance unavailable/budget-exceeded.
   */
  provenanceStatus?: StaticFindingProvenanceStatus;
}

export interface StaticSyntaxSpan {
  line: number;
  endLine: number;
  column: number;
  endColumn: number;
}

/**
 * Raw pre-diff, pre-fingerprint finding candidate produced by an individual syntax rule.
 */
export interface StaticRuleMatch {
  ruleId: StaticRuleId;
  line: number;
  endLine: number;
  column: number;
  endColumn: number;
  evidence: string;
  /**
   * Participating non-trivia syntax token spans responsible for this violation.
   * Used by diff validation so added blank lines, comments, whitespace-only edits,
   * or unrelated syntax inside a wider enclosing AST node never anchor a finding.
   */
  provenanceSpans?: ReadonlyArray<StaticSyntaxSpan>;
  /**
   * Optional rule-specific stable discriminant (e.g. secret key type) used in deterministic
   * fingerprinting without ever storing raw secret characters.
   */
  fingerprintSalt?: string;
  /**
   * Optional matched raw credential substrings strictly used in-memory for immediate redaction
   * before constructing emitted evidence (never retained or returned).
   */
  secretValuesToRedact?: ReadonlyArray<string>;
}

/**
 * Fully materialized rule finding prior to diff-line filtering and deduplication.
 */
export interface StaticFindingCandidate {
  ruleId: StaticRuleId;
  title: string;
  category: FindingCategory;
  severity: FindingSeverity;
  confidence: FindingConfidence;
  description: string;
  recommendation: string;
  filePath: string;
  line: number;
  endLine: number;
  column: number;
  endColumn: number;
  evidence: string;
  source: 'static';
  provenanceSpans?: ReadonlyArray<StaticSyntaxSpan>;
  provenanceStatus?: StaticFindingProvenanceStatus;
  fingerprintSalt?: string;
}

export interface StaticRuleContext {
  filePath: string;
  sourceFile: ts.SourceFile;
  language: SupportedAnalysisLanguage;
}

export interface StaticAnalysisRule {
  ruleId: StaticRuleId;
  title: string;
  category: FindingCategory;
  defaultSeverity: FindingSeverity;
  confidence: FindingConfidence;
  description: string;
  recommendation: string;
  analyze: (context: StaticRuleContext) => ReadonlyArray<StaticRuleMatch>;
}

export interface SanitizedParseDiagnostic {
  code: number;
  line: number;
  column: number;
  message: string;
}

export type AstParseResult =
  | {
      ok: true;
      filePath: string;
      language: SupportedAnalysisLanguage;
      scriptKind: ts.ScriptKind;
      sourceFile: ts.SourceFile;
      diagnostics: ReadonlyArray<SanitizedParseDiagnostic>;
    }
  | {
      ok: false;
      filePath: string;
      language: SupportedAnalysisLanguage | null;
      scriptKind: ts.ScriptKind | null;
      sourceFile: null;
      reason: 'unsafe_path' | 'unsupported_extension' | 'parse_error';
      diagnostics: ReadonlyArray<SanitizedParseDiagnostic>;
      errorMessage: string;
    };

export interface StaticAnalysisFileInput {
  filePath: string;
  sourceContent: string | null;
  parsedDiff: ParsedFileDiff;
  lineMap?: DiffLineMap;
  contextTruncated: boolean;
}

export type StaticFileAnalysisStatus =
  | 'ANALYZED'
  | 'SKIPPED_UNSAFE_PATH'
  | 'SKIPPED_UNSUPPORTED'
  | 'SKIPPED_MISSING_CONTEXT'
  | 'SKIPPED_TRUNCATED_CONTEXT'
  | 'SKIPPED_DIFF_MISMATCH'
  | 'SKIPPED_PARSE_ERROR'
  | 'SKIPPED_RULE_ERROR';

export interface StaticFileAnalysisOutcome {
  filePath: string;
  status: StaticFileAnalysisStatus;
  language: SupportedAnalysisLanguage | null;
  skipReason: string | null;
  findingsBeforeDiffFilter: number;
  findingsDiscardedByDiff: number;
  findingsRetained: number;
  diagnostics: ReadonlyArray<SanitizedParseDiagnostic>;
}

export interface StaticAnalysisResult {
  analyzedFileCount: number;
  skippedFileCount: number;
  findingsBeforeDiffFilter: number;
  findingsDiscardedByDiff: number;
  findingsBeforeDeduplication: number;
  duplicateFindingsRemoved: number;
  findings: ReadonlyArray<StaticAnalysisFinding>;
  fileOutcomes: ReadonlyArray<StaticFileAnalysisOutcome>;
}
