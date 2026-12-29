import { describe, expect, it } from 'vitest';
import { evaluateAiValidationPipeline } from './ai-evaluator.js';

describe('Deterministic AI Validation Pipeline Evaluation (Milestone 5)', () => {
  it('validates schema checks, invalid finding rejection, RIGHT-side diff eligibility, deduplication, and secret redaction', async () => {
    const report = await evaluateAiValidationPipeline();

    expect(report.evaluationScope).toBe('deterministic_mocked_pipeline_validation');
    expect(report.totalCasesEvaluated).toBe(3);
    expect(report.schemaValidationCorrectness).toBe(1);
    expect(report.invalidFindingRejectionAccuracy).toBe(1);
    expect(report.diffLineEligibilityAccuracy).toBe(1);
    expect(report.duplicateSuppressionAccuracy).toBe(1);
    expect(report.distinctSameLinePreservedCount).toBe(1);
    expect(report.secretRedactionCorrectness).toBe(1);
  });
});
