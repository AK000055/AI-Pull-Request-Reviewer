export interface EvaluationGateInput {
  precision: number | null;
  highCriticalPrecision: number | null;
  highCriticalEmittedCount: number;
  diffLocationAccuracy: number | null;
  emittedFindingsCount: number;
  duplicateCount: number;
  expectedFindingsCount: number;
}

export interface EvaluationGateStatus {
  threshold: number;
  actual: number | null;
  passed: boolean;
}

export interface EvaluationReleaseGates {
  overallPrecision: EvaluationGateStatus;
  highCriticalPrecision: EvaluationGateStatus;
  diffLocationAccuracy: EvaluationGateStatus;
  duplicateCount: EvaluationGateStatus;
  passed: boolean;
}

export const RELEASE_GATE_THRESHOLDS = {
  overallPrecision: 0.85,
  highCriticalPrecision: 0.9,
  diffLocationAccuracy: 1,
  duplicateCount: 0,
} as const;

export function safeEvalDivide(numerator: number, denominator: number): number | null {
  if (denominator === 0) {
    return null;
  }
  return Number((numerator / denominator).toFixed(4));
}

export function isFindingActionable(finding: {
  title: string;
  description: string;
  recommendation: string;
  evidence: string;
  filePath: string;
  line: number;
}): boolean {
  return (
    finding.title.trim().length > 0 &&
    finding.description.trim().length >= 10 &&
    finding.recommendation.trim().length >= 10 &&
    finding.evidence.trim().length > 0 &&
    finding.filePath.trim().length > 0 &&
    Number.isInteger(finding.line) &&
    finding.line >= 1
  );
}

/**
 * Evaluates the four mandatory MVP release gates.
 * Recall, false negatives, actionability, and latency are reported separately without
 * inventing an unspecified recall threshold.
 */
export function evaluateReleaseGates(input: EvaluationGateInput): EvaluationReleaseGates {
  const overallPrecisionPassed =
    input.precision !== null
      ? input.precision >= RELEASE_GATE_THRESHOLDS.overallPrecision
      : input.expectedFindingsCount === 0 && input.emittedFindingsCount === 0;

  const highCriticalPrecisionPassed =
    input.highCriticalEmittedCount === 0
      ? true
      : input.highCriticalPrecision !== null &&
        input.highCriticalPrecision >= RELEASE_GATE_THRESHOLDS.highCriticalPrecision;

  const diffLocationPassed =
    input.emittedFindingsCount === 0
      ? true
      : input.diffLocationAccuracy === RELEASE_GATE_THRESHOLDS.diffLocationAccuracy;

  const duplicatePassed = input.duplicateCount === RELEASE_GATE_THRESHOLDS.duplicateCount;

  const passed =
    overallPrecisionPassed && highCriticalPrecisionPassed && diffLocationPassed && duplicatePassed;

  return {
    overallPrecision: {
      threshold: RELEASE_GATE_THRESHOLDS.overallPrecision,
      actual: input.precision,
      passed: overallPrecisionPassed,
    },
    highCriticalPrecision: {
      threshold: RELEASE_GATE_THRESHOLDS.highCriticalPrecision,
      actual: input.highCriticalPrecision,
      passed: highCriticalPrecisionPassed,
    },
    diffLocationAccuracy: {
      threshold: RELEASE_GATE_THRESHOLDS.diffLocationAccuracy,
      actual: input.diffLocationAccuracy,
      passed: diffLocationPassed,
    },
    duplicateCount: {
      threshold: RELEASE_GATE_THRESHOLDS.duplicateCount,
      actual: input.duplicateCount,
      passed: duplicatePassed,
    },
    passed,
  };
}
