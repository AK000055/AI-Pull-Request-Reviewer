import { sha256Hex } from '../../utils/crypto.js';
import { tryNormalizeRepoRelativePath } from '../../utils/path-safety.js';
import type { StaticAnalysisFinding, StaticFindingCandidate } from './analysis.types.js';

export interface FingerprintInput {
  ruleId: string;
  filePath: string;
  line: number;
  endLine: number;
  column: number;
  endColumn: number;
  source: 'static';
  fingerprintSalt?: string;
}

/**
 * Computes a deterministic SHA-256 fingerprint for a diff-validated finding without
 * incorporating timestamps, random tokens, or raw secret values.
 */
export function computeFindingFingerprint(input: FingerprintInput): string {
  const normalizedPath = tryNormalizeRepoRelativePath(input.filePath) ?? input.filePath;
  const canonicalParts = [
    `source:${input.source}`,
    `rule:${input.ruleId}`,
    `path:${normalizedPath}`,
    `line:${String(Math.trunc(input.line))}`,
    `endLine:${String(Math.trunc(input.endLine))}`,
    `col:${String(Math.trunc(input.column))}`,
    `endCol:${String(Math.trunc(input.endColumn))}`,
    ...(input.fingerprintSalt ? [`salt:${input.fingerprintSalt}`] : []),
  ];

  return sha256Hex(canonicalParts.join('|'));
}

/**
 * Deterministically orders findings by normalized path, start line, start column, and rule ID.
 */
export function compareStaticFindings(
  left: Pick<StaticAnalysisFinding, 'filePath' | 'line' | 'column' | 'ruleId' | 'fingerprint'>,
  right: Pick<StaticAnalysisFinding, 'filePath' | 'line' | 'column' | 'ruleId' | 'fingerprint'>,
): number {
  if (left.filePath !== right.filePath) {
    return left.filePath < right.filePath ? -1 : 1;
  }
  if (left.line !== right.line) {
    return left.line - right.line;
  }
  if (left.column !== right.column) {
    return left.column - right.column;
  }
  if (left.ruleId !== right.ruleId) {
    return left.ruleId < right.ruleId ? -1 : 1;
  }
  if (left.fingerprint !== right.fingerprint) {
    return left.fingerprint < right.fingerprint ? -1 : 1;
  }
  return 0;
}

/**
 * Finalizes fingerprints after diff-line anchoring and removes duplicate findings
 * deterministically, returning the retained sorted findings and duplicate count.
 */
export function fingerprintAndDeduplicateFindings(
  candidates: ReadonlyArray<StaticFindingCandidate>,
): {
  findings: StaticAnalysisFinding[];
  duplicateCount: number;
} {
  const materialized: StaticAnalysisFinding[] = candidates.map((candidate) => ({
    ruleId: candidate.ruleId,
    title: candidate.title,
    category: candidate.category,
    severity: candidate.severity,
    confidence: candidate.confidence,
    description: candidate.description,
    recommendation: candidate.recommendation,
    filePath: candidate.filePath,
    line: candidate.line,
    endLine: candidate.endLine,
    column: candidate.column,
    endColumn: candidate.endColumn,
    evidence: candidate.evidence,
    fingerprint: computeFindingFingerprint({
      ruleId: candidate.ruleId,
      filePath: candidate.filePath,
      line: candidate.line,
      endLine: candidate.endLine,
      column: candidate.column,
      endColumn: candidate.endColumn,
      source: candidate.source,
      ...(candidate.fingerprintSalt !== undefined
        ? { fingerprintSalt: candidate.fingerprintSalt }
        : {}),
    }),
    source: candidate.source,
    ...(candidate.provenanceStatus !== undefined
      ? { provenanceStatus: candidate.provenanceStatus }
      : {}),
  }));

  materialized.sort(compareStaticFindings);

  const seenFingerprints = new Set<string>();
  const deduplicated: StaticAnalysisFinding[] = [];
  let duplicateCount = 0;

  for (const finding of materialized) {
    if (seenFingerprints.has(finding.fingerprint)) {
      duplicateCount += 1;
      continue;
    }
    seenFingerprints.add(finding.fingerprint);
    deduplicated.push(finding);
  }

  return {
    findings: deduplicated,
    duplicateCount,
  };
}
