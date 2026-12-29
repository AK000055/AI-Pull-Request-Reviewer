import { describe, expect, it } from 'vitest';
import type { StaticAnalysisFinding } from '../../src/modules/analysis/analysis.types.js';
import type { ValidatedAiFinding } from '../../src/modules/llm/ai.types.js';
import { deduplicateAiFindings } from '../../src/modules/reviews/deduplicator.js';

function makeStaticSqlFinding(): StaticAnalysisFinding {
  return {
    ruleId: 'SEC004',
    title: 'Dynamic SQL string construction passed to database sink',
    category: 'security',
    severity: 'high',
    confidence: 'high',
    description: 'Detects SQL string concatenation or interpolation passed to db.query.',
    recommendation: 'Use parameterized queries.',
    filePath: 'src/repo.ts',
    line: 10,
    endLine: 10,
    column: 3,
    endColumn: 48,
    evidence: 'db.query("SELECT * FROM users WHERE id = " + id)',
    fingerprint: 'static-fp-1',
    source: 'static',
  };
}

function makeAiFinding(overrides: Partial<ValidatedAiFinding> = {}): ValidatedAiFinding {
  return {
    ruleId: null,
    title: 'SQL injection from dynamic query concatenation',
    category: 'security',
    severity: 'high',
    confidence: 'high',
    description: 'User id is concatenated into SQL query passed to db.query().',
    recommendation: 'Use bound query parameters.',
    filePath: 'src/repo.ts',
    line: 10,
    endLine: 10,
    column: null,
    endColumn: null,
    evidence: 'db.query("SELECT * FROM users WHERE id = " + id)',
    fingerprint: 'ai-fp-1',
    source: 'ai',
    ...overrides,
  };
}

describe('AI vs Static Conservative Deduplicator (Milestone 5)', () => {
  it('suppresses equivalent AI findings overlapping Tier-1 static findings and intra-batch AI duplicates without removing static findings', () => {
    const staticFinding = makeStaticSqlFinding();
    const duplicateOfStatic = makeAiFinding({ fingerprint: 'ai-dup-static' });
    const distinctSameLine = makeAiFinding({
      title: 'Missing authorization check before fetching arbitrary user record',
      category: 'security',
      description: 'Endpoint queries user by raw parameter without verifying caller ownership.',
      recommendation: 'Verify session user matches requested account ID or holds admin role.',
      fingerprint: 'ai-authz-same-line',
    });
    const repeatDistinct = makeAiFinding({
      ...distinctSameLine,
      fingerprint: 'ai-authz-same-line',
    });

    const result = deduplicateAiFindings({
      staticFindings: [staticFinding],
      aiFindings: [duplicateOfStatic, distinctSameLine, repeatDistinct],
    });

    expect(result.suppressedDuplicatesCount).toBe(2);
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]?.fingerprint).toBe('ai-authz-same-line');
  });

  it('preserves distinct reliability or performance issues sharing the exact same line as a static security finding', () => {
    const staticFinding = makeStaticSqlFinding();
    const perfOnSameLine = makeAiFinding({
      title: 'Unbounded SELECT without LIMIT risks loading entire table into memory',
      category: 'performance',
      severity: 'medium',
      description: 'Query executes on line 10 without LIMIT pagination.',
      recommendation: 'Add LIMIT or cursor pagination.',
      fingerprint: 'ai-perf-limit',
    });

    const res = deduplicateAiFindings({
      staticFindings: [staticFinding],
      aiFindings: [perfOnSameLine],
    });

    expect(res.suppressedDuplicatesCount).toBe(0);
    expect(res.findings).toHaveLength(1);
    expect(res.findings[0]?.category).toBe('performance');
  });
});
