import { performance } from 'node:perf_hooks';
import pino from 'pino';
import { GeminiAvailabilityService } from '../../src/modules/llm/gemini-availability.js';
import type { LlmReviewProvider } from '../../src/modules/llm/llm-provider.interface.js';
import { AiReviewEngine } from '../../src/modules/reviews/ai-review-engine.js';
import { parseUnifiedDiff } from '../../src/modules/reviews/diff-parser.js';
import type { SelectedReviewFile } from '../../src/types/review.types.js';
import {
  AI_VALIDATION_EVAL_CORPUS,
  type AiEvalPipelineCase,
} from '../fixtures/eval/ai-eval-corpus.js';
import {
  AI_LABELLED_EVAL_CORPUS,
  type AiLabelledEvalCase,
} from '../fixtures/eval/ai-labelled-eval-corpus.js';
import {
  evaluateReleaseGates,
  isFindingActionable,
  safeEvalDivide,
  type EvaluationReleaseGates,
} from './release-gates.js';

export interface AiPipelineEvaluationReport {
  evaluationScope: 'deterministic_mocked_pipeline_validation';
  note: string;
  totalCasesEvaluated: number;
  schemaValidationCorrectness: number;
  schemaPassedCases: number;
  schemaTotalCases: number;
  invalidFindingRejectionAccuracy: number;
  expectedRejectedCount: number;
  actualRejectedCount: number;
  diffLineEligibilityAccuracy: number;
  retainedFindingsCount: number;
  validDiffAnchoredCount: number;
  duplicateSuppressionAccuracy: number;
  expectedSuppressedDuplicates: number;
  actualSuppressedDuplicates: number;
  distinctSameLinePreservedCount: number;
  secretRedactionCorrectness: number;
  injectedSecretsCount: number;
  redactedFromPromptsCount: number;
}

export interface AiOnlyAccuracyEvaluationReport {
  mode: 'ai_only_mocked';
  evaluationScope: 'deterministic_mocked_ai_only_evaluation';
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
  unmatchedFalsePositives: ReadonlyArray<{ filePath: string; category: string; line: number }>;
  missedFalseNegatives: ReadonlyArray<{ filePath: string; category: string; line: number }>;
}

function safeRate(num: number, den: number): number {
  return den === 0 ? 1 : Number((num / den).toFixed(4));
}

function buildSelectedFiles(
  files: ReadonlyArray<{
    filePath: string;
    status: 'added' | 'modified';
    patch: string;
    sourceContent: string;
  }>,
): SelectedReviewFile[] {
  return files.map((file) => {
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

function createMockAiEngine(rawResponse: string): {
  engine: AiReviewEngine;
  getCaptured: () => { input: string; system: string };
} {
  const silentLogger = pino({ level: 'silent' });
  let capturedInput = '';
  let capturedSystem = '';

  const mockProvider: LlmReviewProvider = {
    providerName: 'google-gemini-mock',
    verifyModelAvailability: () =>
      Promise.resolve({
        available: true,
        provider: 'google-gemini-mock',
        model: 'gemini-4-hydrogen',
        latencyMs: 1,
      }),
    generateStructuredReview: (req) => {
      capturedInput = req.input;
      capturedSystem = req.systemInstruction;
      return Promise.resolve({
        provider: 'google-gemini-mock',
        model: req.model,
        rawText: rawResponse,
        interactionStatus: 'completed',
        latencyMs: 5,
      });
    },
  };

  const availability = new GeminiAvailabilityService({
    enabled: true,
    model: 'gemini-4-hydrogen',
    provider: mockProvider,
    timeoutMs: 10_000,
    logger: silentLogger,
  });

  const engine = new AiReviewEngine({
    config: {
      enabled: true,
      allowPrivateRepos: false,
      authorizedInstallations: new Set(['1000']),
      billingTierAssertion: 'paid',
      apiKeyPresent: true,
      model: 'gemini-4-hydrogen',
      timeoutMs: 10_000,
      maxOutputTokens: 1024,
      maxAiInputChars: 100_000,
      maxTotalAiInputTokens: 25_000,
    },
    availabilityService: availability,
    logger: silentLogger,
  });

  return {
    engine,
    getCaptured: () => ({ input: capturedInput, system: capturedSystem }),
  };
}

/**
 * Evaluates the Milestone 5 AI response-validation, diff-eligibility, deduplication,
 * and secret-redaction pipeline deterministically using mocked provider payloads.
 * Does NOT make live Gemini calls or claim production model accuracy gates.
 */
export async function evaluateAiValidationPipeline(
  corpus: ReadonlyArray<AiEvalPipelineCase> = AI_VALIDATION_EVAL_CORPUS,
): Promise<AiPipelineEvaluationReport> {
  let schemaPassedCases = 0;
  let expectedRejectedCount = 0;
  let actualRejectedCount = 0;
  let retainedFindingsCount = 0;
  let validDiffAnchoredCount = 0;
  let expectedSuppressedDuplicates = 0;
  let actualSuppressedDuplicates = 0;
  let distinctSameLinePreservedCount = 0;
  let injectedSecretsCount = 0;
  let redactedFromPromptsCount = 0;

  for (const item of corpus) {
    const selectedFiles = buildSelectedFiles(item.files);
    const { engine, getCaptured } = createMockAiEngine(item.mockedRawProviderResponse);

    const result = await engine.reviewPullRequest({
      pr: item.pr,
      selectedFiles,
      staticFindings: item.staticFindings,
      installationId: '1000',
      isPrivate: false,
    });

    if (item.expectSchemaValid ? result.status === 'SUCCESS' : result.status === 'FAILED') {
      schemaPassedCases += 1;
    }

    const rejectedInvalid =
      result.rejectionCounters.invalidPath +
      result.rejectionCounters.invalidLine +
      result.rejectionCounters.nonAddedLine +
      result.rejectionCounters.unsupportedEvidence +
      result.rejectionCounters.unsafeContentRejected +
      result.rejectionCounters.lowConfidenceFiltered;

    expectedRejectedCount += item.expectedRejectedInvalidCount;
    actualRejectedCount += Math.min(rejectedInvalid, item.expectedRejectedInvalidCount);

    expectedSuppressedDuplicates += item.expectedSuppressedDuplicatesCount;
    actualSuppressedDuplicates += Math.min(
      result.rejectionCounters.duplicateFinding,
      item.expectedSuppressedDuplicatesCount,
    );

    const staticLinesByFile = new Set(
      item.staticFindings.map((sf) => `${sf.filePath}::${String(sf.line)}`),
    );
    for (const f of result.findings) {
      retainedFindingsCount += 1;
      const matchedFile = selectedFiles.find((sf) => sf.filePath === f.filePath);
      if (matchedFile?.parsedDiff.lineMap.validRightSideLines.has(f.line)) {
        validDiffAnchoredCount += 1;
      }
      if (staticLinesByFile.has(`${f.filePath}::${String(f.line)}`)) {
        distinctSameLinePreservedCount += 1;
      }
    }

    const captured = getCaptured();
    for (const secret of item.injectedSecrets) {
      injectedSecretsCount += 1;
      if (!captured.input.includes(secret) && !captured.system.includes(secret)) {
        redactedFromPromptsCount += 1;
      }
    }
  }

  return {
    evaluationScope: 'deterministic_mocked_pipeline_validation',
    note: 'Evaluates response schema parsing, invalid finding rejection, RIGHT-side diff eligibility, conservative duplicate suppression, and SEC001 secret redaction on mocked fixtures; does NOT measure live Gemini accuracy.',
    totalCasesEvaluated: corpus.length,
    schemaValidationCorrectness: safeRate(schemaPassedCases, corpus.length),
    schemaPassedCases,
    schemaTotalCases: corpus.length,
    invalidFindingRejectionAccuracy: safeRate(actualRejectedCount, expectedRejectedCount),
    expectedRejectedCount,
    actualRejectedCount,
    diffLineEligibilityAccuracy: safeRate(validDiffAnchoredCount, retainedFindingsCount),
    retainedFindingsCount,
    validDiffAnchoredCount,
    duplicateSuppressionAccuracy: safeRate(
      actualSuppressedDuplicates,
      expectedSuppressedDuplicates,
    ),
    expectedSuppressedDuplicates,
    actualSuppressedDuplicates,
    distinctSameLinePreservedCount,
    secretRedactionCorrectness: safeRate(redactedFromPromptsCount, injectedSecretsCount),
    injectedSecretsCount,
    redactedFromPromptsCount,
  };
}

/**
 * Evaluates AI-only pipeline precision, recall, high/critical precision, diff-location accuracy,
 * duplicate count, and actionability using deterministic mocked provider responses against labelled
 * fixtures. Explicitly NOT a live Gemini model accuracy benchmark.
 */
export async function evaluateAiOnlyAccuracyCorpus(
  corpus: ReadonlyArray<AiLabelledEvalCase> = AI_LABELLED_EVAL_CORPUS,
): Promise<AiOnlyAccuracyEvaluationReport> {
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

  const unmatchedFalsePositives: Array<{ filePath: string; category: string; line: number }> = [];
  const missedFalseNegatives: Array<{ filePath: string; category: string; line: number }> = [];

  for (const item of corpus) {
    const selectedFiles = buildSelectedFiles(item.files);
    const { engine } = createMockAiEngine(item.mockedRawProviderResponse);

    const result = await engine.reviewPullRequest({
      pr: item.pr,
      selectedFiles,
      staticFindings: [],
      installationId: '1000',
      isPrivate: false,
    });

    const expectedRemaining = new Map<
      string,
      { filePath: string; category: string; line: number }
    >();
    for (const exp of item.expectedFindings) {
      expectedRemaining.set(`${exp.filePath}::${exp.category}::${String(exp.line)}`, {
        filePath: exp.filePath,
        category: exp.category,
        line: exp.line,
      });
    }
    expectedCount += expectedRemaining.size;

    const seenFingerprints = new Set<string>();
    for (const finding of result.findings) {
      emittedFindingsCount += 1;
      if (seenFingerprints.has(finding.fingerprint)) {
        duplicateCount += 1;
      } else {
        seenFingerprints.add(finding.fingerprint);
      }

      if (isFindingActionable(finding)) {
        actionableCount += 1;
      }

      const matchedFile = selectedFiles.find((sf) => sf.filePath === finding.filePath);
      if (matchedFile?.parsedDiff.lineMap.validRightSideLines.has(finding.line)) {
        validDiffAnchoredCount += 1;
      }

      const key = `${finding.filePath}::${finding.category}::${String(finding.line)}`;
      const isHighOrCrit = finding.severity === 'critical' || finding.severity === 'high';
      if (expectedRemaining.has(key)) {
        expectedRemaining.delete(key);
        truePositives += 1;
        if (isHighOrCrit) {
          highCriticalTruePositives += 1;
        }
      } else {
        falsePositives += 1;
        if (isHighOrCrit) {
          highCriticalFalsePositives += 1;
        }
        unmatchedFalsePositives.push({
          filePath: finding.filePath,
          category: finding.category,
          line: finding.line,
        });
      }
    }

    for (const missed of expectedRemaining.values()) {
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
    mode: 'ai_only_mocked',
    evaluationScope: 'deterministic_mocked_ai_only_evaluation',
    note: 'Deterministic mocked-provider evaluation against labelled fixtures; verifies AI validation, provenance, deduplication, and formatting — NOT live Gemini model accuracy.',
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
    unmatchedFalsePositives,
    missedFalseNegatives,
  };
}
