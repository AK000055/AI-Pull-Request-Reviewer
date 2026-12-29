import { describe, expect, it } from 'vitest';
import { evaluateAiOnlyAccuracyCorpus } from './ai-evaluator.js';
import { evaluateCombinedStaticAndAiCorpus } from './combined-evaluator.js';
import { evaluateReleaseGates } from './release-gates.js';
import { evaluateStaticAnalysisCorpus } from './static-evaluator.js';

describe('Three-Mode Evaluation Framework & Release Gates (Milestone 6.1)', () => {
  it('passes static-only release gates and reports actionability and latency', () => {
    const report = evaluateStaticAnalysisCorpus();
    expect(report.mode).toBe('static_only');
    expect(report.releaseGates.passed).toBe(true);
    expect(report.actionabilityRate).toBe(1);
    expect(report.latencyMs).toBeGreaterThanOrEqual(0);
  });

  it('evaluates AI-only labelled fixtures deterministically with mocked outputs and passes release gates', async () => {
    const report = await evaluateAiOnlyAccuracyCorpus();
    expect(report.mode).toBe('ai_only_mocked');
    expect(report.evaluationScope).toBe('deterministic_mocked_ai_only_evaluation');
    expect(report.truePositives).toBe(3);
    expect(report.falsePositives).toBe(0);
    expect(report.falseNegatives).toBe(0);
    expect(report.precision).toBe(1);
    expect(report.recall).toBe(1);
    expect(report.highCriticalPrecision).toBe(1);
    expect(report.diffLocationAccuracy).toBe(1);
    expect(report.duplicateCount).toBe(0);
    expect(report.actionabilityRate).toBe(1);
    expect(report.releaseGates.passed).toBe(true);
  });

  it('evaluates combined Static + AI fixtures using production validation/dedup and proves all 7 scenario invariants', async () => {
    const report = await evaluateCombinedStaticAndAiCorpus();
    expect(report.mode).toBe('combined_static_and_ai_mocked');
    expect(report.truePositives).toBe(7);
    expect(report.falsePositives).toBe(0);
    expect(report.falseNegatives).toBe(0);
    expect(report.precision).toBe(1);
    expect(report.recall).toBe(1);
    expect(report.highCriticalPrecision).toBe(1);
    expect(report.diffLocationAccuracy).toBe(1);
    expect(report.duplicateCount).toBe(0);
    expect(report.actionabilityRate).toBe(1);
    expect(report.releaseGates.passed).toBe(true);
    expect(report.scenarioChecks).toEqual({
      duplicateStaticAndAiSuppressed: true,
      distinctSameLinePreserved: true,
      unchangedCodeRejected: true,
      invalidLocationRejected: true,
      ambiguousProvenanceRejected: true,
      staticSurvivedAiFailure: true,
      staticSurvivedAiDisabled: true,
      severityAndSourceAttributionPreserved: true,
    });
  });

  it('enforces exact release-gate thresholds without inventing a recall threshold', () => {
    expect(
      evaluateReleaseGates({
        precision: 0.85,
        highCriticalPrecision: 0.9,
        highCriticalEmittedCount: 10,
        diffLocationAccuracy: 1,
        emittedFindingsCount: 20,
        duplicateCount: 0,
        expectedFindingsCount: 40, // recall < 50% still passes because no recall gate was specified
      }).passed,
    ).toBe(true);

    expect(
      evaluateReleaseGates({
        precision: 0.8499,
        highCriticalPrecision: 1,
        highCriticalEmittedCount: 5,
        diffLocationAccuracy: 1,
        emittedFindingsCount: 10,
        duplicateCount: 0,
        expectedFindingsCount: 10,
      }).passed,
    ).toBe(false);

    expect(
      evaluateReleaseGates({
        precision: 0.9,
        highCriticalPrecision: 0.8999,
        highCriticalEmittedCount: 10,
        diffLocationAccuracy: 1,
        emittedFindingsCount: 10,
        duplicateCount: 0,
        expectedFindingsCount: 10,
      }).passed,
    ).toBe(false);

    expect(
      evaluateReleaseGates({
        precision: 1,
        highCriticalPrecision: 1,
        highCriticalEmittedCount: 10,
        diffLocationAccuracy: 0.99,
        emittedFindingsCount: 10,
        duplicateCount: 0,
        expectedFindingsCount: 10,
      }).passed,
    ).toBe(false);

    expect(
      evaluateReleaseGates({
        precision: 1,
        highCriticalPrecision: 1,
        highCriticalEmittedCount: 10,
        diffLocationAccuracy: 1,
        emittedFindingsCount: 10,
        duplicateCount: 1,
        expectedFindingsCount: 10,
      }).passed,
    ).toBe(false);
  });
});
