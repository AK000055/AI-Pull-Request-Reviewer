import { describe, expect, it } from 'vitest';
import {
  analyzeStaticFiles,
  computeFindingFingerprint,
  fingerprintAndDeduplicateFindings,
  type StaticFindingCandidate,
} from '../../src/modules/analysis/index.js';
import { parseUnifiedDiff } from '../../src/modules/reviews/diff-parser.js';

describe('Static Analysis SHA-256 Fingerprinting & Deduplication (Milestone 4)', () => {
  const baseCandidate: StaticFindingCandidate = {
    ruleId: 'SEC002',
    title: 'Direct dynamic code execution sink',
    category: 'security',
    severity: 'high',
    confidence: 'high',
    description: 'Uses eval().',
    recommendation: 'Avoid eval().',
    filePath: 'src/runner.ts',
    line: 10,
    endLine: 10,
    column: 3,
    endColumn: 18,
    evidence: 'eval(userInput)',
    source: 'static',
  };

  it('produces stable 64-char SHA-256 fingerprints that distinguish rule IDs and AST locations', () => {
    const fp1 = computeFindingFingerprint({
      ruleId: baseCandidate.ruleId,
      filePath: baseCandidate.filePath,
      line: baseCandidate.line,
      endLine: baseCandidate.endLine,
      column: baseCandidate.column,
      endColumn: baseCandidate.endColumn,
      source: 'static',
    });
    const fpRepeat = computeFindingFingerprint({
      ruleId: baseCandidate.ruleId,
      filePath: './src/../src/runner.ts'.replace('./', '').replace('../src/', ''),
      line: baseCandidate.line,
      endLine: baseCandidate.endLine,
      column: baseCandidate.column,
      endColumn: baseCandidate.endColumn,
      source: 'static',
    });

    expect(fp1).toMatch(/^[0-9a-f]{64}$/);
    expect(fp1).toBe(fpRepeat);

    const fpDifferentRule = computeFindingFingerprint({
      ruleId: 'SEC004',
      filePath: baseCandidate.filePath,
      line: baseCandidate.line,
      endLine: baseCandidate.endLine,
      column: baseCandidate.column,
      endColumn: baseCandidate.endColumn,
      source: 'static',
    });
    const fpDifferentLine = computeFindingFingerprint({
      ruleId: baseCandidate.ruleId,
      filePath: baseCandidate.filePath,
      line: 11,
      endLine: 11,
      column: baseCandidate.column,
      endColumn: baseCandidate.endColumn,
      source: 'static',
    });
    const fpDifferentCol = computeFindingFingerprint({
      ruleId: baseCandidate.ruleId,
      filePath: baseCandidate.filePath,
      line: baseCandidate.line,
      endLine: baseCandidate.endLine,
      column: 4,
      endColumn: baseCandidate.endColumn,
      source: 'static',
    });

    expect(fpDifferentRule).not.toBe(fp1);
    expect(fpDifferentLine).not.toBe(fp1);
    expect(fpDifferentCol).not.toBe(fp1);
  });

  it('deduplicates identical candidates deterministically without collapsing distinct occurrences of the same rule', () => {
    const secondLineCandidate: StaticFindingCandidate = {
      ...baseCandidate,
      line: 22,
      endLine: 22,
    };

    const result = fingerprintAndDeduplicateFindings([
      secondLineCandidate,
      baseCandidate,
      { ...baseCandidate }, // duplicate identity
    ]);

    expect(result.duplicateCount).toBe(1);
    expect(result.findings).toHaveLength(2);
    expect(result.findings[0]?.line).toBe(10);
    expect(result.findings[1]?.line).toBe(22);
    expect(result.findings[0]?.fingerprint).not.toBe(result.findings[1]?.fingerprint);
  });

  it('never derives SEC001 fingerprints from raw secret text values', () => {
    const makeRun = (secret: string) => {
      const source = `export const token = "${secret}";\n`;
      const diff = parseUnifiedDiff({
        filePath: 'src/config.ts',
        status: 'added',
        patch: `@@ -0,0 +1,1 @@\n+export const token = "${secret}";`,
      });
      return analyzeStaticFiles([
        {
          filePath: 'src/config.ts',
          sourceContent: source,
          parsedDiff: diff,
          contextTruncated: false,
        },
      ]);
    };

    const runA = makeRun('ghp_111111111111111111111111111111111111');
    const runB = makeRun('ghp_999999999999999999999999999999999999');

    expect(runA.findings).toHaveLength(1);
    expect(runB.findings).toHaveLength(1);
    // Same AST span & secret recognizer kind => identical salt, zero dependence on secret content
    expect(runA.findings[0]?.fingerprint).toBe(runB.findings[0]?.fingerprint);
    expect(runA.findings[0]?.evidence).not.toContain('111111');
  });
});
