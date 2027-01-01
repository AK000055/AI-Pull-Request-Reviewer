import type {
  FindingSeverity,
  StaticAnalysisRule,
  StaticFindingCandidate,
} from '../modules/analysis/analysis.types.js';
import { parseSourceAst } from '../modules/analysis/ast-parser.js';
import { redactSecretsInText } from '../modules/analysis/evidence-sanitizer.js';
import { fingerprintAndDeduplicateFindings } from '../modules/analysis/finding-fingerprint.js';
import { STATIC_RULE_REGISTRY } from '../modules/analysis/rule-registry.js';
import { sanitizeErrorForPersistence } from '../utils/error-sanitizer.js';
import type {
  LocalFinding,
  LocalScanResult,
  LocalSkippedFile,
  LocalSyntaxDiagnostic,
  RepositoryScanDiscovery,
  SeveritySummary,
} from './cli.types.js';

const SEVERITY_ORDER: Readonly<Record<FindingSeverity, number>> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
};

const LOCAL_SCAN_LIMITATIONS: ReadonlyArray<string> = [
  'Performs deterministic, syntax-only static AST analysis using the currently implemented rules (SEC001–SEC006, REL001–REL002) plus TypeScript syntax diagnostics.',
  'Findings are repository-wide observations, not defects proven to have been introduced by the latest Git pull or pull request.',
  'Does not execute repository code, resolve imports, load tsconfig.json, or perform cross-file data-flow/taint or type-checked semantic analysis.',
  'Suspicious patterns are potential issues requiring human review; this tool does not detect all possible bugs or vulnerabilities.',
  'Milestone 9A runs completely offline and does not transmit repository code to Gemini or any external service.',
];

export interface LocalAnalysisOptions {
  version: string;
  rules?: ReadonlyArray<StaticAnalysisRule>;
  now?: Date;
}

/**
 * Local repository analysis adapter reusing the existing syntax-only parser, all registered
 * static rules, evidence redaction, and SHA-256 fingerprinting without fabricating a Git diff.
 */
export function analyzeLocalRepository(
  discovery: RepositoryScanDiscovery,
  options: LocalAnalysisOptions,
): LocalScanResult {
  const activeRules = options.rules ?? STATIC_RULE_REGISTRY;
  const skippedFiles: LocalSkippedFile[] = [...discovery.skippedFiles];
  const syntaxDiagnostics: LocalSyntaxDiagnostic[] = [];
  const candidates: StaticFindingCandidate[] = [];
  let filesAnalyzed = 0;

  for (const file of discovery.files) {
    const parsed = parseSourceAst(file.relativePath, file.content);
    if (!parsed.ok) {
      skippedFiles.push({
        path: parsed.filePath,
        reason: parsed.reason === 'unsafe_path' ? 'unsafe_path' : 'parse_error',
        detail: parsed.errorMessage,
      });
      for (const diag of parsed.diagnostics) {
        syntaxDiagnostics.push({
          filePath: parsed.filePath,
          code: diag.code,
          line: diag.line,
          column: diag.column,
          message: redactSecretsInText(diag.message),
        });
      }
      continue;
    }

    const fileCandidates: StaticFindingCandidate[] = [];
    let ruleError: string | null = null;

    for (const rule of activeRules) {
      try {
        const matches = rule.analyze({
          filePath: parsed.filePath,
          sourceFile: parsed.sourceFile,
          language: parsed.language,
        });

        for (const match of matches) {
          // Defense-in-depth redaction; never retain match.secretValuesToRedact.
          const safeEvidence = redactSecretsInText(match.evidence);
          fileCandidates.push({
            ruleId: rule.ruleId,
            title: rule.title,
            category: rule.category,
            severity: rule.defaultSeverity,
            confidence: rule.confidence,
            description: rule.description,
            recommendation: rule.recommendation,
            filePath: parsed.filePath,
            line: match.line,
            endLine: match.endLine,
            column: match.column,
            endColumn: match.endColumn,
            evidence: safeEvidence,
            source: 'static',
            ...(match.fingerprintSalt !== undefined
              ? { fingerprintSalt: match.fingerprintSalt }
              : {}),
          });
        }
      } catch (err) {
        const sanitized = sanitizeErrorForPersistence(err, 160);
        ruleError = `Rule ${rule.ruleId} failed (${sanitized.code}): ${sanitized.message}`;
        break;
      }
    }

    if (ruleError !== null) {
      skippedFiles.push({
        path: parsed.filePath,
        reason: 'rule_error',
        detail: ruleError,
      });
      continue;
    }

    filesAnalyzed += 1;
    for (const candidate of fileCandidates) {
      candidates.push(candidate);
    }
  }

  const deduped = fingerprintAndDeduplicateFindings(candidates);
  const findings: LocalFinding[] = deduped.findings.map((finding) => ({
    ruleId: finding.ruleId,
    title: finding.title,
    category: finding.category,
    severity: finding.severity,
    confidence: finding.confidence,
    filePath: finding.filePath,
    line: finding.line,
    endLine: finding.endLine,
    column: finding.column,
    endColumn: finding.endColumn,
    description: finding.description,
    evidence: redactSecretsInText(finding.evidence),
    recommendation: finding.recommendation,
    fingerprint: finding.fingerprint,
    source: 'static',
    scope: 'repository-wide',
  }));

  findings.sort((left, right) => {
    const sevDiff = SEVERITY_ORDER[left.severity] - SEVERITY_ORDER[right.severity];
    if (sevDiff !== 0) {
      return sevDiff;
    }
    if (left.filePath !== right.filePath) {
      return left.filePath < right.filePath ? -1 : 1;
    }
    if (left.line !== right.line) {
      return left.line - right.line;
    }
    if (left.column !== right.column) {
      return left.column - right.column;
    }
    return left.ruleId < right.ruleId ? -1 : left.ruleId > right.ruleId ? 1 : 0;
  });

  const bySeverity: SeveritySummary = {
    critical: 0,
    high: 0,
    medium: 0,
    low: 0,
  };
  for (const finding of findings) {
    bySeverity[finding.severity] += 1;
  }

  return {
    tool: 'ai-pr-reviewer',
    version: options.version,
    mode: 'local-static',
    scope: 'repository-wide',
    timestamp: (options.now ?? new Date()).toISOString(),
    repository: {
      name: discovery.repositoryName,
      branch: discovery.branch,
    },
    summary: {
      filesDiscovered: discovery.filesDiscovered,
      filesAnalyzed,
      filesSkipped: skippedFiles.length,
      totalFindings: findings.length,
      syntaxDiagnostics: syntaxDiagnostics.length,
      duplicateFindingsRemoved: deduped.duplicateCount,
      aggregateBytesRead: discovery.aggregateBytesRead,
      bySeverity,
    },
    limits: discovery.limits,
    findings,
    syntaxDiagnostics,
    skippedFiles,
    limitations: [...LOCAL_SCAN_LIMITATIONS],
    aiMode: {
      enabled: false,
      provider: 'none',
      reason: 'offline_static_only_mvp',
    },
  };
}
