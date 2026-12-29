import { describe, expect, it } from 'vitest';
import { evaluateStaticAnalysisCorpus } from './static-evaluator.js';

describe('Independent Static Analysis Evaluation Suite (Milestone 4)', () => {
  it('measures precision, recall, high/critical precision, diff-location accuracy, and duplicate count across all Tier-1 rules', () => {
    const report = evaluateStaticAnalysisCorpus();

    expect(report.analyzedFiles).toBe(report.totalCasesEvaluated);
    expect(report.skippedFiles).toBe(0);
    expect(report.unmatchedFalsePositives).toEqual([]);
    expect(report.missedFalseNegatives).toEqual([]);
    expect(report.truePositives).toBeGreaterThan(0);
    expect(report.falsePositives).toBe(0);
    expect(report.falseNegatives).toBe(0);
    expect(report.precision).toBe(1);
    expect(report.recall).toBe(1);
    expect(report.highCriticalPrecision).toBe(1);
    expect(report.diffLocationAccuracy).toBe(1);
    expect(report.duplicateCount).toBe(0);

    for (const metrics of Object.values(report.perRule)) {
      expect(metrics.tp).toBeGreaterThanOrEqual(1);
      expect(metrics.fp).toBe(0);
      expect(metrics.fn).toBe(0);
      expect(metrics.precision).toBe(1);
      expect(metrics.recall).toBe(1);
    }
  });

  it('handles zero-denominator corpus slices cleanly without NaN and never counts skipped files as true negatives', () => {
    const emptyReport = evaluateStaticAnalysisCorpus([]);
    expect(emptyReport.precision).toBeNull();
    expect(emptyReport.recall).toBeNull();
    expect(emptyReport.highCriticalPrecision).toBeNull();
    expect(emptyReport.diffLocationAccuracy).toBeNull();

    const skippedInputReport = evaluateStaticAnalysisCorpus([
      {
        id: 'malformed-skip-test',
        description: 'Malformed syntax file with labelled expected finding counts as FN not TN',
        filePath: 'src/broken-eval.ts',
        status: 'added',
        patch: '@@ -0,0 +1,1 @@\n+const x = ;',
        sourceContent: 'const x = ;',
        expectedFindings: [{ ruleId: 'SEC002', line: 1 }],
      },
    ]);
    expect(skippedInputReport.analyzedFiles).toBe(0);
    expect(skippedInputReport.skippedFiles).toBe(1);
    expect(skippedInputReport.falseNegatives).toBe(1);
    expect(skippedInputReport.precision).toBeNull();
    expect(skippedInputReport.recall).toBe(0);
  });
});
