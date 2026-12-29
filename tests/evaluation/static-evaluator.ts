import { performance } from 'node:perf_hooks';
import { analyzeStaticFiles, type StaticRuleId } from '../../src/modules/analysis/index.js';
import { parseUnifiedDiff } from '../../src/modules/reviews/diff-parser.js';
import type { ParsedFileDiff } from '../../src/types/diff.types.js';
import {
  STATIC_EVAL_CORPUS,
  type StaticEvalCorpusCase,
} from '../fixtures/eval/static-eval-corpus.js';
import {
  evaluateReleaseGates,
  isFindingActionable,
  safeEvalDivide,
  type EvaluationReleaseGates,
} from './release-gates.js';

export interface RuleEvalMetrics {
  tp: number;
  fp: number;
  fn: number;
  precision: number | null;
  recall: number | null;
}

export interface StaticEvaluationReport {
  mode: 'static_only';
  totalCasesEvaluated: number;
  analyzedFiles: number;
  skippedFiles: number;
  truePositives: number;
  falsePositives: number;
  falseNegatives: number;
  precision: number | null;
  recall: number | null;
  highCriticalTruePositives: number;
  highCriticalFalsePositives: number;
  highCriticalPrecision: number | null;
  emittedFindingsCount: number;
  validDiffAnchoredCount: number;
  diffLocationAccuracy: number | null;
  duplicateCount: number;
  actionableCount: number;
  actionabilityRate: number | null;
  provenanceBreakdown: {
    introduced: number;
    modified_or_relocated: number;
    uncertain: number;
  };
  latencyMs: number;
  releaseGates: EvaluationReleaseGates;
  perRule: Record<StaticRuleId, RuleEvalMetrics>;
  unmatchedFalsePositives: ReadonlyArray<{ filePath: string; ruleId: string; line: number }>;
  missedFalseNegatives: ReadonlyArray<{ filePath: string; ruleId: string; line: number }>;
}

function findingKey(filePath: string, ruleId: StaticRuleId, line: number): string {
  return `${filePath}::${ruleId}::${String(line)}`;
}

/**
 * Deterministically evaluates the Tier-1 static analysis engine against the
 * labelled synthetic evaluation corpus without any AI, network, DB, or Redis calls.
 */
export function evaluateStaticAnalysisCorpus(
  corpus: ReadonlyArray<StaticEvalCorpusCase> = STATIC_EVAL_CORPUS,
): StaticEvaluationReport {
  const startedAt = performance.now();
  const parsedDiffsByPath = new Map<string, ParsedFileDiff>();
  const inputs = corpus.map((item) => {
    const parsedDiff = parseUnifiedDiff({
      filePath: item.filePath,
      status: item.status,
      patch: item.patch,
    });
    parsedDiffsByPath.set(item.filePath, parsedDiff);
    return {
      filePath: item.filePath,
      sourceContent: item.sourceContent,
      parsedDiff,
      contextTruncated: false,
    };
  });

  const result = analyzeStaticFiles(inputs);

  const expectedRemaining = new Map<
    string,
    { filePath: string; ruleId: StaticRuleId; line: number }
  >();
  for (const item of corpus) {
    for (const expected of item.expectedFindings) {
      expectedRemaining.set(findingKey(item.filePath, expected.ruleId, expected.line), {
        filePath: item.filePath,
        ruleId: expected.ruleId,
        line: expected.line,
      });
    }
  }
  const expectedCount = expectedRemaining.size;

  const ruleIds: StaticRuleId[] = [
    'SEC001',
    'SEC002',
    'SEC003',
    'SEC004',
    'SEC005',
    'SEC006',
    'REL001',
    'REL002',
  ];
  const ruleCounts: Record<StaticRuleId, { tp: number; fp: number; fn: number }> = {
    SEC001: { tp: 0, fp: 0, fn: 0 },
    SEC002: { tp: 0, fp: 0, fn: 0 },
    SEC003: { tp: 0, fp: 0, fn: 0 },
    SEC004: { tp: 0, fp: 0, fn: 0 },
    SEC005: { tp: 0, fp: 0, fn: 0 },
    SEC006: { tp: 0, fp: 0, fn: 0 },
    REL001: { tp: 0, fp: 0, fn: 0 },
    REL002: { tp: 0, fp: 0, fn: 0 },
  };

  let truePositives = 0;
  let falsePositives = 0;
  let highCriticalTruePositives = 0;
  let highCriticalFalsePositives = 0;
  let validDiffAnchoredCount = 0;
  let actionableCount = 0;
  const provenanceBreakdown = {
    introduced: 0,
    modified_or_relocated: 0,
    uncertain: 0,
  };

  const seenFingerprints = new Set<string>();
  let extraDuplicateFingerprints = 0;

  const unmatchedFalsePositives: Array<{ filePath: string; ruleId: string; line: number }> = [];

  for (const finding of result.findings) {
    if (seenFingerprints.has(finding.fingerprint)) {
      extraDuplicateFingerprints += 1;
    } else {
      seenFingerprints.add(finding.fingerprint);
    }

    if (isFindingActionable(finding)) {
      actionableCount += 1;
    }

    const provStatus = finding.provenanceStatus ?? 'uncertain';
    provenanceBreakdown[provStatus] += 1;

    const diff = parsedDiffsByPath.get(finding.filePath);
    if (diff?.lineMap.validRightSideLines.has(finding.line)) {
      validDiffAnchoredCount += 1;
    }

    const key = findingKey(finding.filePath, finding.ruleId, finding.line);
    const isHighOrCrit = finding.severity === 'critical' || finding.severity === 'high';

    if (expectedRemaining.has(key)) {
      expectedRemaining.delete(key);
      truePositives += 1;
      ruleCounts[finding.ruleId].tp += 1;
      if (isHighOrCrit) {
        highCriticalTruePositives += 1;
      }
    } else {
      falsePositives += 1;
      ruleCounts[finding.ruleId].fp += 1;
      if (isHighOrCrit) {
        highCriticalFalsePositives += 1;
      }
      unmatchedFalsePositives.push({
        filePath: finding.filePath,
        ruleId: finding.ruleId,
        line: finding.line,
      });
    }
  }

  const missedFalseNegatives = [...expectedRemaining.values()];
  const falseNegatives = missedFalseNegatives.length;
  for (const missed of missedFalseNegatives) {
    ruleCounts[missed.ruleId].fn += 1;
  }

  const perRule = {} as Record<StaticRuleId, RuleEvalMetrics>;
  for (const id of ruleIds) {
    const counts = ruleCounts[id];
    perRule[id] = {
      tp: counts.tp,
      fp: counts.fp,
      fn: counts.fn,
      precision: safeEvalDivide(counts.tp, counts.tp + counts.fp),
      recall: safeEvalDivide(counts.tp, counts.tp + counts.fn),
    };
  }

  const emittedCount = result.findings.length;
  const precision = safeEvalDivide(truePositives, truePositives + falsePositives);
  const recall = safeEvalDivide(truePositives, truePositives + falseNegatives);
  const highCriticalEmittedCount = highCriticalTruePositives + highCriticalFalsePositives;
  const highCriticalPrecision = safeEvalDivide(highCriticalTruePositives, highCriticalEmittedCount);
  const diffLocationAccuracy = safeEvalDivide(validDiffAnchoredCount, emittedCount);
  const actionabilityRate = safeEvalDivide(actionableCount, emittedCount);
  const latencyMs = Number((performance.now() - startedAt).toFixed(2));

  return {
    mode: 'static_only',
    totalCasesEvaluated: corpus.length,
    analyzedFiles: result.analyzedFileCount,
    skippedFiles: result.skippedFileCount,
    truePositives,
    falsePositives,
    falseNegatives,
    precision,
    recall,
    highCriticalTruePositives,
    highCriticalFalsePositives,
    highCriticalPrecision,
    emittedFindingsCount: emittedCount,
    validDiffAnchoredCount,
    diffLocationAccuracy,
    duplicateCount: extraDuplicateFingerprints,
    actionableCount,
    actionabilityRate,
    provenanceBreakdown,
    latencyMs,
    releaseGates: evaluateReleaseGates({
      precision,
      highCriticalPrecision,
      highCriticalEmittedCount,
      diffLocationAccuracy,
      emittedFindingsCount: emittedCount,
      duplicateCount: extraDuplicateFingerprints,
      expectedFindingsCount: expectedCount,
    }),
    perRule,
    unmatchedFalsePositives,
    missedFalseNegatives,
  };
}
