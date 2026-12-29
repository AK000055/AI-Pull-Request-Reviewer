import { performance } from 'node:perf_hooks';
import pino from 'pino';
import { analyzeSelectedReviewFiles } from '../../src/modules/analysis/index.js';
import { GeminiAvailabilityService } from '../../src/modules/llm/gemini-availability.js';
import { GeminiProviderError } from '../../src/modules/llm/gemini.provider.js';
import type { LlmReviewProvider } from '../../src/modules/llm/llm-provider.interface.js';
import { AiReviewEngine } from '../../src/modules/reviews/ai-review-engine.js';
import { parseUnifiedDiff } from '../../src/modules/reviews/diff-parser.js';
import type { SelectedReviewFile } from '../../src/types/review.types.js';
import {
  COMBINED_EVAL_CORPUS,
  type CombinedEvalCase,
} from '../fixtures/eval/combined-eval-corpus.js';
import {
  evaluateReleaseGates,
  isFindingActionable,
  safeEvalDivide,
  type EvaluationReleaseGates,
} from './release-gates.js';

export interface CombinedScenarioChecks {
  duplicateStaticAndAiSuppressed: boolean;
  distinctSameLinePreserved: boolean;
  unchangedCodeRejected: boolean;
  invalidLocationRejected: boolean;
  ambiguousProvenanceRejected: boolean;
  staticSurvivedAiFailure: boolean;
  staticSurvivedAiDisabled: boolean;
  severityAndSourceAttributionPreserved: boolean;
}

export interface CombinedEvaluationReport {
  mode: 'combined_static_and_ai_mocked';
  evaluationScope: 'deterministic_combined_static_and_mocked_ai_evaluation';
  note: string;
  totalCasesEvaluated: number;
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
  latencyMs: number;
  releaseGates: EvaluationReleaseGates;
  scenarioChecks: CombinedScenarioChecks;
  unmatchedFalsePositives: ReadonlyArray<{
    source: 'STATIC' | 'AI';
    filePath: string;
    category: string;
    severity: string;
    line: number;
  }>;
  missedFalseNegatives: ReadonlyArray<{
    source: 'STATIC' | 'AI';
    filePath: string;
    category: string;
    severity: string;
    line: number;
  }>;
}

function buildSelectedFiles(item: CombinedEvalCase): SelectedReviewFile[] {
  return item.files.map((file) => {
    const parsedDiff = parseUnifiedDiff({
      filePath: file.filePath,
      status: file.status,
      patch: file.patch,
    });
    return {
      filePath: file.filePath,
      priorityCategory: 'production',
      changedFile: {
        filePath: file.filePath,
        previousFilename: null,
        status: file.status,
        additions: parsedDiff.additions,
        deletions: parsedDiff.deletions,
        changes: parsedDiff.additions + parsedDiff.deletions,
        patch: file.patch,
        patchBytes: Buffer.byteLength(file.patch, 'utf8'),
        patchTruncatedByGitHub: false,
      },
      parsedDiff,
      contextContent: file.sourceContent,
      contextBytes: Buffer.byteLength(file.sourceContent, 'utf8'),
      contextTruncated: false,
      totalBytesForFile:
        Buffer.byteLength(file.patch, 'utf8') + Buffer.byteLength(file.sourceContent, 'utf8'),
      estimatedAiTokens: Math.ceil((file.patch.length + file.sourceContent.length) / 4),
    };
  });
}

function createCombinedAiEngine(item: CombinedEvalCase): AiReviewEngine {
  const silentLogger = pino({ level: 'silent' });
  const enabled = item.aiMode !== 'disabled';

  const provider: LlmReviewProvider | undefined =
    item.aiMode === 'disabled'
      ? undefined
      : {
          providerName: 'google-gemini-mock',
          verifyModelAvailability: () =>
            Promise.resolve({
              available: item.aiMode === 'success',
              provider: 'google-gemini-mock',
              model: 'gemini-4-hydrogen',
              latencyMs: 1,
            }),
          generateStructuredReview: (req) => {
            if (item.aiMode === 'provider_failure') {
              return Promise.reject(
                new GeminiProviderError({
                  code: 'GEMINI_SERVICE_UNAVAILABLE',
                  sanitizedMessage: 'Simulated Gemini 503 outage',
                  httpStatus: 503,
                  retryable: true,
                  retryableForGeneration: false,
                  countsTowardCircuit: true,
                  openCircuitImmediately: false,
                  isCallerAbort: false,
                  isTimeout: false,
                  retryAfterSeconds: undefined,
                }),
              );
            }
            return Promise.resolve({
              provider: 'google-gemini-mock',
              model: req.model,
              rawText: item.mockedRawProviderResponse ?? '{"summary":"ok","findings":[]}',
              interactionStatus: 'completed',
              latencyMs: 5,
            });
          },
        };

  const availability = new GeminiAvailabilityService({
    enabled,
    model: 'gemini-4-hydrogen',
    ...(provider !== undefined ? { provider } : {}),
    timeoutMs: 10_000,
    maxTransientRetries: 0,
    logger: silentLogger,
  });

  return new AiReviewEngine({
    config: {
      enabled,
      allowPrivateRepos: false,
      authorizedInstallations: new Set(['1000']),
      billingTierAssertion: 'paid',
      apiKeyPresent: enabled,
      model: 'gemini-4-hydrogen',
      timeoutMs: 10_000,
      maxOutputTokens: 1024,
      maxAiInputChars: 100_000,
      maxTotalAiInputTokens: 25_000,
    },
    availabilityService: availability,
    logger: silentLogger,
  });
}

function findingKey(f: {
  source: 'STATIC' | 'AI';
  filePath: string;
  line: number;
  category: string;
  severity: string;
}): string {
  return `${f.source}::${f.filePath}::${String(f.line)}::${f.category}::${f.severity}`;
}

/**
 * Evaluates the combined production static analysis + AI review validation/deduplication pipeline
 * against labelled PR fixtures using deterministic mocked AI responses (zero live Gemini calls).
 */
export async function evaluateCombinedStaticAndAiCorpus(
  corpus: ReadonlyArray<CombinedEvalCase> = COMBINED_EVAL_CORPUS,
): Promise<CombinedEvaluationReport> {
  const startedAt = performance.now();

  let truePositives = 0;
  let falsePositives = 0;
  let highCriticalTruePositives = 0;
  let highCriticalFalsePositives = 0;
  let emittedFindingsCount = 0;
  let validDiffAnchoredCount = 0;
  let actionableCount = 0;
  let duplicateCount = 0;
  let expectedCount = 0;

  let duplicateStaticAndAiSuppressed = false;
  let distinctSameLinePreserved = false;
  let unchangedCodeRejected = false;
  let invalidLocationRejected = false;
  let ambiguousProvenanceRejected = false;
  let staticSurvivedAiFailure = false;
  let staticSurvivedAiDisabled = false;
  let severityAndSourceAttributionPreserved = true;

  const unmatchedFalsePositives: Array<{
    source: 'STATIC' | 'AI';
    filePath: string;
    category: string;
    severity: string;
    line: number;
  }> = [];
  const missedFalseNegatives: Array<{
    source: 'STATIC' | 'AI';
    filePath: string;
    category: string;
    severity: string;
    line: number;
  }> = [];

  for (const item of corpus) {
    const selectedFiles = buildSelectedFiles(item);
    const staticResult = analyzeSelectedReviewFiles(selectedFiles);
    const aiEngine = createCombinedAiEngine(item);
    const aiResult = await aiEngine.reviewPullRequest({
      pr: item.pr,
      selectedFiles,
      staticFindings: staticResult.findings,
      installationId: '1000',
      isPrivate: false,
    });

    // Combine exactly as ReviewOrchestrator does: deduplicating fingerprints conservatively.
    const seenFingerprints = new Set<string>();
    const combined: Array<{
      source: 'STATIC' | 'AI';
      filePath: string;
      line: number;
      category: string;
      severity: string;
      title: string;
      description: string;
      recommendation: string;
      evidence: string;
      fingerprint: string;
      provenanceStatus: 'introduced' | 'modified_or_relocated' | 'uncertain';
    }> = [];

    for (const sf of staticResult.findings) {
      if (seenFingerprints.has(sf.fingerprint)) {
        duplicateCount += 1;
        continue;
      }
      seenFingerprints.add(sf.fingerprint);
      combined.push({
        source: 'STATIC',
        filePath: sf.filePath,
        line: sf.line,
        category: sf.category,
        severity: sf.severity,
        title: sf.title,
        description: sf.description,
        recommendation: sf.recommendation,
        evidence: sf.evidence,
        fingerprint: sf.fingerprint,
        provenanceStatus: sf.provenanceStatus ?? 'uncertain',
      });
    }

    for (const af of aiResult.findings) {
      if (seenFingerprints.has(af.fingerprint)) {
        duplicateCount += 1;
        continue;
      }
      seenFingerprints.add(af.fingerprint);
      combined.push({
        source: 'AI',
        filePath: af.filePath,
        line: af.line,
        category: af.category,
        severity: af.severity,
        title: af.title,
        description: af.description,
        recommendation: af.recommendation,
        evidence: af.evidence,
        fingerprint: af.fingerprint,
        provenanceStatus: 'introduced',
      });
    }

    // Track explicit scenario invariants
    if (item.id === 'combined-dedup-same-line-and-rejections') {
      duplicateStaticAndAiSuppressed = aiResult.rejectionCounters.duplicateFinding >= 1;
      distinctSameLinePreserved =
        combined.some(
          (f) =>
            f.source === 'STATIC' &&
            f.filePath === 'src/reports.ts' &&
            f.line === 3 &&
            f.category === 'security',
        ) &&
        combined.some(
          (f) =>
            f.source === 'AI' &&
            f.filePath === 'src/reports.ts' &&
            f.line === 3 &&
            f.category === 'performance',
        );
      unchangedCodeRejected = aiResult.rejectionCounters.nonAddedLine >= 1;
      invalidLocationRejected = aiResult.rejectionCounters.invalidPath >= 1;
    } else if (item.id === 'combined-ambiguous-reordered-provenance') {
      ambiguousProvenanceRejected =
        aiResult.findings.length === 0 &&
        combined.every(
          (f) => f.source === 'STATIC' && f.provenanceStatus === 'modified_or_relocated',
        );
    } else if (item.id === 'combined-static-survives-ai-failure') {
      staticSurvivedAiFailure =
        (aiResult.status === 'PROVIDER_UNAVAILABLE' || aiResult.status === 'FAILED') &&
        combined.some((f) => f.source === 'STATIC' && f.filePath === 'src/runner.ts');
    } else if (item.id === 'combined-static-survives-ai-disabled') {
      staticSurvivedAiDisabled =
        aiResult.status === 'DISABLED' &&
        combined.some((f) => f.source === 'STATIC' && f.filePath === 'src/handler.ts');
    }

    const expectedRemaining = new Map<
      string,
      {
        source: 'STATIC' | 'AI';
        filePath: string;
        category: string;
        severity: string;
        line: number;
        provenanceStatus?: 'introduced' | 'modified_or_relocated' | 'uncertain';
      }
    >();
    for (const exp of item.expectedFindings) {
      expectedRemaining.set(findingKey(exp), {
        source: exp.source,
        filePath: exp.filePath,
        category: exp.category,
        severity: exp.severity,
        line: exp.line,
        ...(exp.provenanceStatus !== undefined ? { provenanceStatus: exp.provenanceStatus } : {}),
      });
    }
    expectedCount += expectedRemaining.size;

    for (const f of combined) {
      emittedFindingsCount += 1;
      if (isFindingActionable(f)) {
        actionableCount += 1;
      }
      const matchedFile = selectedFiles.find((sf) => sf.filePath === f.filePath);
      if (matchedFile?.parsedDiff.lineMap.validRightSideLines.has(f.line)) {
        validDiffAnchoredCount += 1;
      }

      const key = findingKey(f);
      const isHighOrCrit = f.severity === 'critical' || f.severity === 'high';
      const expectedMatch = expectedRemaining.get(key);
      if (
        expectedMatch &&
        (expectedMatch.provenanceStatus === undefined ||
          expectedMatch.provenanceStatus === f.provenanceStatus)
      ) {
        expectedRemaining.delete(key);
        truePositives += 1;
        if (isHighOrCrit) {
          highCriticalTruePositives += 1;
        }
      } else {
        falsePositives += 1;
        severityAndSourceAttributionPreserved = false;
        if (isHighOrCrit) {
          highCriticalFalsePositives += 1;
        }
        unmatchedFalsePositives.push({
          source: f.source,
          filePath: f.filePath,
          category: f.category,
          severity: f.severity,
          line: f.line,
        });
      }
    }

    for (const missed of expectedRemaining.values()) {
      severityAndSourceAttributionPreserved = false;
      missedFalseNegatives.push(missed);
    }
  }

  const falseNegatives = missedFalseNegatives.length;
  const precision = safeEvalDivide(truePositives, truePositives + falsePositives);
  const recall = safeEvalDivide(truePositives, truePositives + falseNegatives);
  const highCriticalEmittedCount = highCriticalTruePositives + highCriticalFalsePositives;
  const highCriticalPrecision = safeEvalDivide(highCriticalTruePositives, highCriticalEmittedCount);
  const diffLocationAccuracy = safeEvalDivide(validDiffAnchoredCount, emittedFindingsCount);
  const actionabilityRate = safeEvalDivide(actionableCount, emittedFindingsCount);
  const latencyMs = Number((performance.now() - startedAt).toFixed(2));

  return {
    mode: 'combined_static_and_ai_mocked',
    evaluationScope: 'deterministic_combined_static_and_mocked_ai_evaluation',
    note: 'Runs real production static analysis, AiReviewEngine validation, and conservative deduplication against labelled PR fixtures using deterministic mocked AI responses (zero live Gemini calls).',
    totalCasesEvaluated: corpus.length,
    truePositives,
    falsePositives,
    falseNegatives,
    precision,
    recall,
    highCriticalTruePositives,
    highCriticalFalsePositives,
    highCriticalPrecision,
    emittedFindingsCount,
    validDiffAnchoredCount,
    diffLocationAccuracy,
    duplicateCount,
    actionableCount,
    actionabilityRate,
    latencyMs,
    releaseGates: evaluateReleaseGates({
      precision,
      highCriticalPrecision,
      highCriticalEmittedCount,
      diffLocationAccuracy,
      emittedFindingsCount,
      duplicateCount,
      expectedFindingsCount: expectedCount,
    }),
    scenarioChecks: {
      duplicateStaticAndAiSuppressed,
      distinctSameLinePreserved,
      unchangedCodeRejected,
      invalidLocationRejected,
      ambiguousProvenanceRejected,
      staticSurvivedAiFailure,
      staticSurvivedAiDisabled,
      severityAndSourceAttributionPreserved,
    },
    unmatchedFalsePositives,
    missedFalseNegatives,
  };
}
