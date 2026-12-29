import { describe, expect, it } from 'vitest';
import { loadEnvConfig } from '../../src/config/env.js';
import { parseUnifiedDiff } from '../../src/modules/reviews/diff-parser.js';
import {
  buildParsedDiffSyntaxProvenance,
  computeBoundedLcsMatch,
  DEFAULT_MAX_LCS_OPERATIONS,
  DEFAULT_MAX_MYERS_EDIT_DISTANCE,
  MAX_LCS_CELLS,
} from '../../src/modules/reviews/diff-syntax-provenance.js';
import {
  matchEvidenceInBoundedWindow,
  validateAiFindings,
} from '../../src/modules/reviews/finding-validator.js';
import type { SelectedReviewFile } from '../../src/types/review.types.js';

function makeSelectedFile(
  filePath: string,
  patch: string,
  source: string,
  omitted = false,
): SelectedReviewFile {
  const parsedDiff = parseUnifiedDiff({
    filePath,
    status: 'modified',
    patch,
  });
  expect(parsedDiff.parseStatus).toBe('parsed');
  return {
    filePath,
    priorityCategory: 'production',
    changedFile: {
      filePath,
      previousFilename: null,
      status: 'modified',
      additions: source.split('\n').length,
      deletions: 0,
      changes: source.split('\n').length,
      patch,
      patchBytes: Buffer.byteLength(patch, 'utf8'),
      patchTruncatedByGitHub: false,
    },
    parsedDiff,
    contextContent: omitted ? null : source,
    contextBytes: omitted ? 0 : Buffer.byteLength(source, 'utf8'),
    contextTruncated: omitted,
    totalBytesForFile: Buffer.byteLength(source, 'utf8') + Buffer.byteLength(patch, 'utf8'),
    estimatedAiTokens: 1000,
  };
}

describe('Exact Bounded Diff LCS & Ambiguity Propagation (Milestone 5.1.5)', () => {
  it('Case A: finds exact LCS [b, c, d] for reordered [a, b, c, d] -> [b, c, a, d] under both exact DP and exact Myers', () => {
    const left = ['a', 'b', 'c', 'd'];
    const right = ['b', 'c', 'a', 'd'];

    const dpRes = computeBoundedLcsMatch(left, right);
    expect(dpRes.algorithm).toBe('exact_dp');
    expect(dpRes.isExact).toBe(true);
    expect(dpRes.ambiguous).toBe(false);
    expect(dpRes.usedFallback).toBe(false);
    expect(dpRes.editDistance).toBe(2);
    // Exact unique LCS is [b(0), c(1), d(3)], never greedy [a(2), d(3)]!
    expect([...dpRes.matchedRightIndices].sort((a, b) => a - b)).toEqual([0, 1, 3]);

    // Force Tier-2 exact Myers path (`maxDpCells: 0`) to confirm identical exact LCS
    const myersRes = computeBoundedLcsMatch(left, right, { maxDpCells: 0 });
    expect(myersRes.algorithm).toBe('exact_myers');
    expect(myersRes.isExact).toBe(true);
    expect(myersRes.ambiguous).toBe(false);
    expect(myersRes.usedFallback).toBe(false);
    expect(myersRes.editDistance).toBe(2);
    expect([...myersRes.matchedRightIndices].sort((a, b) => a - b)).toEqual([0, 1, 3]);
  });

  it('Case B: handles repeated identifiers deterministically with exact maximum LCS length', () => {
    const left = ['r', 'x', 'r', 'r', 'y', 'r'];
    const right = ['r', 'r', 'x', 'r', 'y', 'r'];
    // Optimal LCS length is 5 (e.g. [r, x, r, y, r]); greedy match must never yield < 5
    const dpRes = computeBoundedLcsMatch(left, right);
    const myersRes1 = computeBoundedLcsMatch(left, right, { maxDpCells: 0 });
    const myersRes2 = computeBoundedLcsMatch(left, right, { maxDpCells: 0 });

    expect(dpRes.isExact).toBe(true);
    expect(myersRes1.isExact).toBe(true);
    // Exact optimal LCS length is 5; union of all optimal alignments includes all interchangeable tokens
    // and explicitly flags non-unique optimal alignment ambiguity.
    expect(dpRes.matchedRightIndices.size).toBeGreaterThanOrEqual(5);
    expect(myersRes1.matchedRightIndices.size).toBeGreaterThanOrEqual(5);
    expect(dpRes.hasNonUniqueOptimalAlignment).toBe(true);
    expect(myersRes1.hasNonUniqueOptimalAlignment).toBe(true);
    expect(dpRes.ambiguousRightIndices.size).toBeGreaterThan(0);
    expect(myersRes1.ambiguousRightIndices.size).toBeGreaterThan(0);
    // Deterministic across repeated runs
    expect([...myersRes1.matchedRightIndices].sort((a, b) => a - b)).toEqual(
      [...myersRes2.matchedRightIndices].sort((a, b) => a - b),
    );
    expect([...myersRes1.ambiguousRightIndices].sort((a, b) => a - b)).toEqual(
      [...myersRes2.ambiguousRightIndices].sort((a, b) => a - b),
    );

    // Large repeated sequence exceeding MAX_LCS_CELLS still runs exact Myers with D=4
    const count = 2000;
    const repeatedLeft = ['HEAD_OLD', ...Array.from({ length: count }, () => 'id:tok'), 'TAIL_OLD'];
    const repeatedRight = [
      'HEAD_NEW',
      ...Array.from({ length: count }, () => 'id:tok'),
      'TAIL_NEW',
    ];
    expect(repeatedLeft.length * repeatedRight.length).toBeGreaterThan(MAX_LCS_CELLS);

    const rRepeated = computeBoundedLcsMatch(repeatedLeft, repeatedRight);
    expect(rRepeated.algorithm).toBe('exact_myers');
    expect(rRepeated.isExact).toBe(true);
    expect(rRepeated.ambiguous).toBe(false);
    expect(rRepeated.usedFallback).toBe(false);
    expect(rRepeated.editDistance).toBe(4);
    expect(rRepeated.matchedRightIndices.has(0)).toBe(false);
    expect(rRepeated.matchedRightIndices.has(count + 1)).toBe(false);
    expect(rRepeated.matchedRightIndices.size).toBe(count);
  });

  it('Cases C & D: rejects unchanged reordered eval() while retaining genuinely added eval() inside a large exact Myers replacement group', () => {
    // Construct a >500-token replacement group (`m*n > MAX_LCS_CELLS`) where an unchanged `eval(userInput)`
    // sits alongside reordered benign statements AND one genuinely new `eval(newPayload)` statement.
    const fillerCount = 80; // ~800 tokens per side (> 250,000 cells!)
    const sharedFiller = Array.from(
      { length: fillerCount },
      (_, idx) => `const item${String(idx)} = computeSafeValue(a, b, ${String(idx)});`,
    );
    const delLines = [
      'const movedFirst = 1;',
      'eval(userInput);',
      'const keptA = 10;',
      'const keptB = 20;',
      ...sharedFiller,
      'const tailOld = 1;',
    ];
    const addLines = [
      'eval(userInput);',
      'const keptA = 10;',
      'const keptB = 20;',
      'const movedFirst = 1;',
      'eval(newPayload);',
      ...sharedFiller,
      'const tailNew = 2;',
    ];
    const source = addLines.join('\n');
    const patch = [
      `@@ -1,${String(delLines.length)} +1,${String(addLines.length)} @@`,
      ...delLines.map((l) => `-${l}`),
      ...addLines.map((l) => `+${l}`),
    ].join('\n');

    const fullFile = makeSelectedFile('src/reordered-large.ts', patch, source, false);
    const omittedFile = makeSelectedFile('src/reordered-large.ts', patch, source, true);

    const prov = buildParsedDiffSyntaxProvenance(fullFile.parsedDiff);
    // Stage 1 full-line multiset matching consumes all unchanged moved/filler lines first,
    // leaving only the genuine new statement + tail delta for Stage 2 exact DP.
    expect(prov.stats.fallbackInvocations).toBe(0);
    expect(prov.ambiguousLines.size).toBe(0);
    // Line 1 (`eval(userInput);`) matches exactly via Stage 1 with ZERO introduced tokens!
    expect(prov.introducedSpansByLine.has(1)).toBe(false);
    // Line 5 (`eval(newPayload);`) genuinely IS introduced!
    const newEvalSpans = prov.introducedSpansByLine.get(5) ?? [];
    expect(newEvalSpans.some((s) => s.semanticKey.includes('newPayload'))).toBe(true);

    const candidates = [
      // Case C: Existing unchanged eval(userInput) moved above movedFirst -> MUST REJECT
      {
        title: 'Case C - Unchanged reordered eval(userInput)',
        category: 'security' as const,
        severity: 'critical' as const,
        confidence: 'high' as const,
        description: 'Calls eval(userInput) on line 1.',
        recommendation: 'Remove eval().',
        filePath: 'src/reordered-large.ts',
        line: 1,
        endLine: 1,
        evidence: 'eval(userInput);',
      },
      // Case D: Genuinely newly added eval(newPayload) in same large group -> MUST RETAIN
      {
        title: 'Case D - Newly added eval(newPayload)',
        category: 'security' as const,
        severity: 'critical' as const,
        confidence: 'high' as const,
        description: 'Newly added eval(newPayload) executes dynamic input.',
        recommendation: 'Replace eval with safe parser.',
        filePath: 'src/reordered-large.ts',
        line: 5,
        endLine: 5,
        evidence: 'eval(newPayload);',
      },
    ];

    const fullRes = validateAiFindings({
      candidates,
      selectedFiles: [fullFile],
      redactedSourceByPath: new Map([[fullFile.filePath, source]]),
    });
    expect(fullRes.findings.map((f) => f.title)).toEqual(['Case D - Newly added eval(newPayload)']);
    expect(fullRes.rejectionCounters.unsupportedEvidence).toBe(1);

    // Context-omitted parity
    const omittedRes = validateAiFindings({
      candidates,
      selectedFiles: [omittedFile],
      redactedSourceByPath: new Map(),
    });
    expect(omittedRes.findings.map((f) => f.title)).toEqual([
      'Case D - Newly added eval(newPayload)',
    ]);
  });

  it('Cases E & F: isolates ambiguous budget-exhausted groups without suppressing independently verified groups', () => {
    const count = 350;
    const group1Del = [
      'const g1Head = 0;',
      ...Array.from({ length: count }, (_, i) => `const del${String(i)} = a${String(i)} + 1;`),
      'const g1Tail = 0;',
    ];
    const group1Add = [
      'const g1NewHead = 0;',
      ...Array.from({ length: count }, (_, i) => `const add${String(i)} = b${String(i)} * 2;`),
      'eval(ambiguousGroupRisk);',
      'const g1NewTail = 0;',
    ];

    const group1Len = group1Add.length;
    const separatorLines = ['// context line 1', '// context line 2'];
    const group2OldLine = 'const benign = 1;';
    const group2NewLine = 'eval(verifiedIndependentRisk);';
    const group2Start = group1Len + separatorLines.length + 1;

    const patch = [
      `@@ -1,${String(group1Del.length + separatorLines.length + 1)} +1,${String(group1Len + separatorLines.length + 1)} @@`,
      ...group1Del.map((l) => `-${l}`),
      ...group1Add.map((l) => `+${l}`),
      ...separatorLines.map((l) => ` ${l}`),
      `-${group2OldLine}`,
      `+${group2NewLine}`,
    ].join('\n');

    const source = [...group1Add, ...separatorLines, group2NewLine].join('\n');
    const parsedDiff = parseUnifiedDiff({
      filePath: 'src/mixed-ambiguous-verified.ts',
      status: 'modified',
      patch,
    });
    expect(parsedDiff.parseStatus).toBe('parsed');

    // Force Group 1 to exhaust exact Myers edit-distance / operation budget
    const prov = buildParsedDiffSyntaxProvenance(parsedDiff, {
      maxOperationsPerGroup: 1000,
      maxEditDistance: 64,
    });
    expect(prov.stats.fallbackInvocations).toBe(0);
    expect(prov.stats.ambiguousGroups).toBe(1);
    expect(prov.stats.fallbackBudgetExceeded).toBe(true);

    const ambiguousEvalLine = group1Len - 1;
    expect(prov.ambiguousLines.has(ambiguousEvalLine)).toBe(true);
    expect(prov.introducedSpansByLine.has(ambiguousEvalLine)).toBe(false);

    // Group 2 is completely independent and verified exactly!
    expect(prov.ambiguousLines.has(group2Start)).toBe(false);
    expect(
      (prov.introducedSpansByLine.get(group2Start) ?? []).some((s) =>
        s.semanticKey.includes('verifiedIndependentRisk'),
      ),
    ).toBe(true);

    // Inline matcher rejects the ambiguous line explicitly with ambiguousProvenance: true
    const ambMatch = matchEvidenceInBoundedWindow({
      evidence: 'eval(ambiguousGroupRisk);',
      windowLines: [
        {
          lineNumber: ambiguousEvalLine,
          normalized: 'eval(ambiguousGroupRisk);',
          rawText: 'eval(ambiguousGroupRisk);',
          isAddedRightSide: true,
        },
      ],
      candidateLine: ambiguousEvalLine,
      candidateEndLine: ambiguousEvalLine,
      filePath: 'src/mixed-ambiguous-verified.ts',
      candidateTitle: 'Ambiguous eval',
      candidateDescription: 'Uses eval(ambiguousGroupRisk).',
      diffProvenance: prov,
    });
    expect(ambMatch.matched).toBe(false);
    expect(ambMatch.ambiguousProvenance).toBe(true);

    // Inline matcher retains the independently verified expression in Group 2
    const verifiedMatch = matchEvidenceInBoundedWindow({
      evidence: 'eval(verifiedIndependentRisk);',
      windowLines: [
        {
          lineNumber: group2Start,
          normalized: 'eval(verifiedIndependentRisk);',
          rawText: 'eval(verifiedIndependentRisk);',
          isAddedRightSide: true,
        },
      ],
      candidateLine: group2Start,
      candidateEndLine: group2Start,
      filePath: 'src/mixed-ambiguous-verified.ts',
      candidateTitle: 'Verified eval',
      candidateDescription: 'Uses eval(verifiedIndependentRisk).',
      diffProvenance: prov,
    });
    expect(verifiedMatch.matched).toBe(true);

    // End-to-end validateAiFindings with default bounds on a file whose Group 1 exceeds DEFAULT_MAX_MYERS_EDIT_DISTANCE (256)
    const fullFile = makeSelectedFile('src/mixed-ambiguous-verified.ts', patch, source, false);
    const omittedFile = makeSelectedFile('src/mixed-ambiguous-verified.ts', patch, source, true);
    const endToEndCandidates = [
      {
        title: 'Group 1 ambiguous eval',
        category: 'security' as const,
        severity: 'critical' as const,
        confidence: 'high' as const,
        description: 'Uses eval(ambiguousGroupRisk) in huge completely rewritten group.',
        recommendation: 'Avoid eval.',
        filePath: 'src/mixed-ambiguous-verified.ts',
        line: ambiguousEvalLine,
        endLine: ambiguousEvalLine,
        evidence: 'eval(ambiguousGroupRisk);',
      },
      {
        title: 'Group 2 verified eval',
        category: 'security' as const,
        severity: 'critical' as const,
        confidence: 'high' as const,
        description: 'Uses eval(verifiedIndependentRisk) in independent replacement group.',
        recommendation: 'Avoid eval.',
        filePath: 'src/mixed-ambiguous-verified.ts',
        line: group2Start,
        endLine: group2Start,
        evidence: 'eval(verifiedIndependentRisk);',
      },
    ];

    const fullVal = validateAiFindings({
      candidates: endToEndCandidates,
      selectedFiles: [fullFile],
      redactedSourceByPath: new Map([[fullFile.filePath, source]]),
    });
    expect(fullVal.findings.map((f) => f.title)).toEqual(['Group 2 verified eval']);
    expect(fullVal.rejectionCounters.unsupportedEvidence).toBe(1);

    const omittedVal = validateAiFindings({
      candidates: endToEndCandidates,
      selectedFiles: [omittedFile],
      redactedSourceByPath: new Map(),
    });
    expect(omittedVal.findings.map((f) => f.title)).toEqual(['Group 2 verified eval']);
    expect(omittedVal.rejectionCounters.unsupportedEvidence).toBe(1);
  });

  it(
    'Case G: stays strictly bounded and deterministic across large repeated/reordered sequences and 102KB / 2MB patch budgets',
    { timeout: 30_000 },
    () => {
      expect(DEFAULT_MAX_MYERS_EDIT_DISTANCE).toBe(256);
      expect(DEFAULT_MAX_LCS_OPERATIONS).toBe(1_500_000);

      // 1. Repeated identical line signatures across multi-hunk blocks with 1 inserted eval -> exact Myers matches!
      const identicalLines = 650;
      const delLines = [
        'const firstOld = 1;',
        ...Array.from({ length: identicalLines }, () => 'const ok = computeValue(a, b, c, d);'),
        'const lastOld = 2;',
      ];
      const addLines = [
        'const firstNew = 1;',
        ...Array.from({ length: identicalLines }, () => 'const ok = computeValue(a, b, c, d);'),
        'const insertedLine = eval(userPayload);',
        'const lastNew = 2;',
      ];
      const patch = [
        `@@ -1,${String(delLines.length + 2)} +1,${String(addLines.length + 3)} @@`,
        ...delLines.map((l) => `-${l}`),
        ...addLines.map((l) => `+${l}`),
        ' // separator context',
        '-const intraDel = computeValue(a, b, c, d);',
        '+const intraSame = computeValue(a, b, c, d);',
        '+eval(intraRisk);',
        '@@ -700,1 +702,2 @@',
        '-const block2Old = computeValue(a, b, c, d);',
        '+const block2Same = computeValue(a, b, c, d);',
        '+eval(block2Risk);',
      ].join('\n');
      const parsedMulti = parseUnifiedDiff({
        filePath: 'src/large-blocks.ts',
        status: 'modified',
        patch,
      });
      expect(parsedMulti.parseStatus).toBe('parsed');
      const provMulti = buildParsedDiffSyntaxProvenance(parsedMulti);
      expect(provMulti.stats.fallbackInvocations).toBe(0);
      expect(provMulti.stats.ambiguousGroups).toBe(0);
      expect(provMulti.ambiguousLines.size).toBe(0);
      expect(provMulti.introducedSpansByLine.has(100)).toBe(false);
      expect(
        (provMulti.introducedSpansByLine.get(1 + identicalLines + 1) ?? []).some((s) =>
          s.semanticKey.includes('userPayload'),
        ),
      ).toBe(true);
      expect(
        (provMulti.introducedSpansByLine.get(addLines.length + 3) ?? []).some((s) =>
          s.semanticKey.includes('intraRisk'),
        ),
      ).toBe(true);
      expect(
        (provMulti.introducedSpansByLine.get(703) ?? []).some((s) =>
          s.semanticKey.includes('block2Risk'),
        ),
      ).toBe(true);

      // 2. Large adversarial completely rewritten 102KB & 2MB patches fail closed honestly within budget
      const defaultEnv = loadEnvConfig({
        DATABASE_URL: 'mysql://reviewer:pw@127.0.0.1:3306/app',
        REDIS_URL: 'redis://127.0.0.1:6379',
      });
      const maxEnv = loadEnvConfig({
        DATABASE_URL: 'mysql://reviewer:pw@127.0.0.1:3306/app',
        REDIS_URL: 'redis://127.0.0.1:6379',
        MAX_PATCH_BYTES_PER_FILE: '2097152',
      });
      const buildRewrittenPatch = (targetMinBytes: number): string => {
        const delLine = 'const item = compute(alpha, beta, gamma, delta, epsilon, zeta);';
        const addLine = 'const item = compute(alpha, beta, gamma, delta, epsilon, theta);';
        const linePairBytes = Buffer.byteLength(`-${delLine}\n+${addLine}\n`, 'utf8');
        const pairCount = Math.ceil(targetMinBytes / linePairBytes);
        const d = Array.from({ length: pairCount }, () => `-${delLine}`);
        const a = Array.from({ length: pairCount }, () => `+${addLine}`);
        return `@@ -1,${String(pairCount)} +1,${String(pairCount)} @@\n${d.join('\n')}\n${a.join('\n')}`;
      };

      const p102k = buildRewrittenPatch(defaultEnv.budgets.maxPatchBytesPerFile);
      const parsed102k = parseUnifiedDiff({
        filePath: 'src/big-102k.ts',
        status: 'modified',
        patch: p102k,
      });
      const prov102k = buildParsedDiffSyntaxProvenance(parsed102k);
      expect(prov102k.stats.fallbackInvocations).toBe(0);
      expect(prov102k.stats.ambiguousGroups).toBe(1);
      expect(prov102k.stats.fallbackBudgetExceeded).toBe(true);
      expect(prov102k.stats.totalOperations).toBeLessThanOrEqual(DEFAULT_MAX_LCS_OPERATIONS);
      expect(prov102k.introducedSpansByLine.size).toBe(0);

      const p2m = buildRewrittenPatch(maxEnv.budgets.maxPatchBytesPerFile);
      const parsed2m = parseUnifiedDiff({
        filePath: 'src/big-2m.ts',
        status: 'modified',
        patch: p2m,
      });
      const prov2m = buildParsedDiffSyntaxProvenance(parsed2m);
      expect(prov2m.stats.fallbackInvocations).toBe(0);
      expect(prov2m.stats.ambiguousGroups).toBe(1);
      expect(prov2m.stats.fallbackBudgetExceeded).toBe(true);
      expect(prov2m.stats.totalOperations).toBeLessThanOrEqual(DEFAULT_MAX_LCS_OPERATIONS);
      expect(prov2m.introducedSpansByLine.size).toBe(0);
      expect(prov2m.ambiguousLines.size).toBeGreaterThan(0);
    },
  );
});

describe('Line-First Alignment & Non-Unique LCS Ambiguity (Milestone 5.1.6)', () => {
  it('Case A: two reordered eval statements yield zero introduced tokens and reject both inline findings', () => {
    const patch = [
      '@@ -1,2 +1,2 @@',
      '-eval(userInput);',
      '-eval(otherInput);',
      '+eval(otherInput);',
      '+eval(userInput);',
    ].join('\n');
    const source = ['eval(otherInput);', 'eval(userInput);'].join('\n');
    const fullFile = makeSelectedFile('src/reordered-evals.ts', patch, source, false);
    const omittedFile = makeSelectedFile('src/reordered-evals.ts', patch, source, true);

    const prov = buildParsedDiffSyntaxProvenance(fullFile.parsedDiff);
    expect(prov.introducedSpansByLine.size).toBe(0);
    expect(prov.ambiguousLines.size).toBe(0);

    const candidates = [
      {
        title: 'Reordered eval(otherInput)',
        category: 'security' as const,
        severity: 'critical' as const,
        confidence: 'high' as const,
        description: 'Calls eval(otherInput) on line 1.',
        recommendation: 'Remove eval().',
        filePath: 'src/reordered-evals.ts',
        line: 1,
        endLine: 1,
        evidence: 'eval(otherInput);',
      },
      {
        title: 'Reordered eval(userInput)',
        category: 'security' as const,
        severity: 'critical' as const,
        confidence: 'high' as const,
        description: 'Calls eval(userInput) on line 2.',
        recommendation: 'Remove eval().',
        filePath: 'src/reordered-evals.ts',
        line: 2,
        endLine: 2,
        evidence: 'eval(userInput);',
      },
    ];

    const fullVal = validateAiFindings({
      candidates,
      selectedFiles: [fullFile],
      redactedSourceByPath: new Map([[fullFile.filePath, source]]),
    });
    expect(fullVal.findings).toHaveLength(0);
    expect(fullVal.rejectionCounters.unsupportedEvidence).toBe(2);

    const omittedVal = validateAiFindings({
      candidates,
      selectedFiles: [omittedFile],
      redactedSourceByPath: new Map(),
    });
    expect(omittedVal.findings).toHaveLength(0);
    expect(omittedVal.rejectionCounters.unsupportedEvidence).toBe(2);
  });

  it('Case B & C: rejects multiple reordered security-sensitive statements while retaining a genuinely new sink', () => {
    const delLines = [
      'db.query("SELECT * FROM users WHERE id = " + userId);',
      'panel.innerHTML = rawMarkup;',
      'childProcess.exec(userCmd);',
    ];
    const addLines = [
      'childProcess.exec(userCmd);',
      'eval(brandNewSink);',
      'panel.innerHTML = rawMarkup;',
      'db.query("SELECT * FROM users WHERE id = " + userId);',
    ];
    const patch = [
      `@@ -1,${String(delLines.length)} +1,${String(addLines.length)} @@`,
      ...delLines.map((l) => `-${l}`),
      ...addLines.map((l) => `+${l}`),
    ].join('\n');
    const source = addLines.join('\n');
    const fullFile = makeSelectedFile('src/reordered-mixed.ts', patch, source, false);
    const omittedFile = makeSelectedFile('src/reordered-mixed.ts', patch, source, true);

    const prov = buildParsedDiffSyntaxProvenance(fullFile.parsedDiff);
    expect(prov.introducedSpansByLine.has(1)).toBe(false);
    expect(prov.introducedSpansByLine.has(3)).toBe(false);
    expect(prov.introducedSpansByLine.has(4)).toBe(false);
    expect(
      (prov.introducedSpansByLine.get(2) ?? []).some((s) => s.semanticKey.includes('brandNewSink')),
    ).toBe(true);

    const candidates = [
      {
        title: 'Moved exec',
        category: 'security' as const,
        severity: 'high' as const,
        confidence: 'high' as const,
        description: 'Calls childProcess.exec(userCmd).',
        recommendation: 'Use execFile.',
        filePath: 'src/reordered-mixed.ts',
        line: 1,
        endLine: 1,
        evidence: 'childProcess.exec(userCmd);',
      },
      {
        title: 'New eval sink',
        category: 'security' as const,
        severity: 'critical' as const,
        confidence: 'high' as const,
        description: 'Introduces eval(brandNewSink).',
        recommendation: 'Remove eval().',
        filePath: 'src/reordered-mixed.ts',
        line: 2,
        endLine: 2,
        evidence: 'eval(brandNewSink);',
      },
      {
        title: 'Moved innerHTML',
        category: 'security' as const,
        severity: 'high' as const,
        confidence: 'high' as const,
        description: 'Assigns panel.innerHTML = rawMarkup.',
        recommendation: 'Use textContent.',
        filePath: 'src/reordered-mixed.ts',
        line: 3,
        endLine: 3,
        evidence: 'panel.innerHTML = rawMarkup;',
      },
      {
        title: 'Moved SQL concat',
        category: 'security' as const,
        severity: 'critical' as const,
        confidence: 'high' as const,
        description: 'Concatenates userId into SQL query.',
        recommendation: 'Parameterize query.',
        filePath: 'src/reordered-mixed.ts',
        line: 4,
        endLine: 4,
        evidence: 'db.query("SELECT * FROM users WHERE id = " + userId);',
      },
    ];

    const fullVal = validateAiFindings({
      candidates,
      selectedFiles: [fullFile],
      redactedSourceByPath: new Map([[fullFile.filePath, source]]),
    });
    expect(fullVal.findings.map((f) => f.title)).toEqual(['New eval sink']);
    expect(fullVal.rejectionCounters.unsupportedEvidence).toBe(3);

    const omittedVal = validateAiFindings({
      candidates,
      selectedFiles: [omittedFile],
      redactedSourceByPath: new Map(),
    });
    expect(omittedVal.findings.map((f) => f.title)).toEqual(['New eval sink']);
    expect(omittedVal.rejectionCounters.unsupportedEvidence).toBe(3);
  });

  it('Case D: handles duplicate identical statements and repeated-identifier non-unique alignments conservatively', () => {
    // D1: 1 deleted copy -> 2 identical added copies: both added copies marked ambiguous
    const dupIncreasePatch = [
      '@@ -1,1 +1,2 @@',
      '-eval(dupInput);',
      '+eval(dupInput);',
      '+eval(dupInput);',
    ].join('\n');
    const dupIncreaseSource = 'eval(dupInput);\neval(dupInput);';
    const dupIncreaseFile = makeSelectedFile(
      'src/dup-increase.ts',
      dupIncreasePatch,
      dupIncreaseSource,
    );
    const dupIncreaseProv = buildParsedDiffSyntaxProvenance(dupIncreaseFile.parsedDiff);
    expect(dupIncreaseProv.ambiguousLines.has(1)).toBe(true);
    expect(dupIncreaseProv.ambiguousLines.has(2)).toBe(true);
    expect(dupIncreaseProv.introducedSpansByLine.size).toBe(0);

    const dupIncreaseVal = validateAiFindings({
      candidates: [
        {
          title: 'Duplicate eval copy 1',
          category: 'security' as const,
          severity: 'critical' as const,
          confidence: 'high' as const,
          description: 'Calls eval(dupInput).',
          recommendation: 'Remove eval().',
          filePath: 'src/dup-increase.ts',
          line: 1,
          endLine: 1,
          evidence: 'eval(dupInput);',
        },
        {
          title: 'Duplicate eval copy 2',
          category: 'security' as const,
          severity: 'critical' as const,
          confidence: 'high' as const,
          description: 'Calls eval(dupInput).',
          recommendation: 'Remove eval().',
          filePath: 'src/dup-increase.ts',
          line: 2,
          endLine: 2,
          evidence: 'eval(dupInput);',
        },
      ],
      selectedFiles: [dupIncreaseFile],
      redactedSourceByPath: new Map([[dupIncreaseFile.filePath, dupIncreaseSource]]),
    });
    expect(dupIncreaseVal.findings).toHaveLength(0);
    expect(dupIncreaseVal.rejectionCounters.unsupportedEvidence).toBe(2);

    // D2: 2 deleted identical copies -> 2 added identical copies: 0 introduced, 0 ambiguous
    const dupSamePatch = [
      '@@ -1,2 +1,2 @@',
      '-eval(sameDup);',
      '-eval(sameDup);',
      '+eval(sameDup);',
      '+eval(sameDup);',
    ].join('\n');
    const dupSameFile = makeSelectedFile(
      'src/dup-same.ts',
      dupSamePatch,
      'eval(sameDup);\neval(sameDup);',
    );
    const dupSameProv = buildParsedDiffSyntaxProvenance(dupSameFile.parsedDiff);
    expect(dupSameProv.ambiguousLines.size).toBe(0);
    expect(dupSameProv.introducedSpansByLine.size).toBe(0);

    // D3: Reordered statements whose ignored 2nd argument changed: Stage 1b pairs
    // `(eval(beta, 2) <-> eval(beta, 20))` and `(eval(alpha, 1) <-> eval(alpha, 10))` uniquely
    // via non-trivial token similarity, so ONLY `20`/`10` are introduced and direct eval first-arg
    // provenance rejects both findings.
    const reorderedModArgPatch = [
      '@@ -1,2 +1,2 @@',
      '-eval(alpha, 1);',
      '-eval(beta, 2);',
      '+eval(beta, 20);',
      '+eval(alpha, 10);',
    ].join('\n');
    const reorderedModArgSource = 'eval(beta, 20);\neval(alpha, 10);';
    const reorderedModArgFile = makeSelectedFile(
      'src/reordered-arg.ts',
      reorderedModArgPatch,
      reorderedModArgSource,
    );
    const reorderedModArgProv = buildParsedDiffSyntaxProvenance(reorderedModArgFile.parsedDiff);
    const line1Keys = (reorderedModArgProv.introducedSpansByLine.get(1) ?? []).map(
      (s) => s.semanticKey,
    );
    const line2Keys = (reorderedModArgProv.introducedSpansByLine.get(2) ?? []).map(
      (s) => s.semanticKey,
    );
    expect(line1Keys.some((k) => k.includes('beta') || k.includes('eval'))).toBe(false);
    expect(line2Keys.some((k) => k.includes('alpha') || k.includes('eval'))).toBe(false);
    const reorderedModArgVal = validateAiFindings({
      candidates: [
        {
          title: 'Reordered eval(beta, 20)',
          category: 'security' as const,
          severity: 'critical' as const,
          confidence: 'high' as const,
          description: 'Calls eval(beta, 20).',
          recommendation: 'Remove eval().',
          filePath: 'src/reordered-arg.ts',
          line: 1,
          endLine: 1,
          evidence: 'eval(beta, 20);',
        },
        {
          title: 'Reordered eval(alpha, 10)',
          category: 'security' as const,
          severity: 'critical' as const,
          confidence: 'high' as const,
          description: 'Calls eval(alpha, 10).',
          recommendation: 'Remove eval().',
          filePath: 'src/reordered-arg.ts',
          line: 2,
          endLine: 2,
          evidence: 'eval(alpha, 10);',
        },
      ],
      selectedFiles: [reorderedModArgFile],
      redactedSourceByPath: new Map([[reorderedModArgFile.filePath, reorderedModArgSource]]),
    });
    expect(reorderedModArgVal.findings).toHaveLength(0);
    expect(reorderedModArgVal.rejectionCounters.unsupportedEvidence).toBe(2);

    // D4: Mutually tied reordered statements (`eval(alpha, 1)` & `eval(alpha, 2)` vs `eval(alpha, 20)` & `eval(alpha, 10)`):
    // Stage 1b cannot choose a unique pairing, so both added lines are conservatively flagged ambiguous.
    const tiedPatch = [
      '@@ -1,2 +1,2 @@',
      '-eval(alpha, 1);',
      '-eval(alpha, 2);',
      '+eval(alpha, 20);',
      '+eval(alpha, 10);',
    ].join('\n');
    const tiedFile = makeSelectedFile(
      'src/tied-arg.ts',
      tiedPatch,
      'eval(alpha, 20);\neval(alpha, 10);',
    );
    const tiedProv = buildParsedDiffSyntaxProvenance(tiedFile.parsedDiff);
    expect(tiedProv.ambiguousLines.has(1)).toBe(true);
    expect(tiedProv.ambiguousLines.has(2)).toBe(true);
  });

  it('Case E: exact Myers path (`maxDpCells: 0`) detects snake-merge ties and non-unique alignments identically to exact DP', () => {
    const cases: ReadonlyArray<{ left: string[]; right: string[]; expectAmbiguous: boolean }> = [
      // Distinct predecessors merging onto the same diagonal snake (`downPrev=2`, `rightPrev=0`, `xInsert !== xDelete`)
      { left: ['p', 'x', 'q'], right: ['x', 'x', 'r'], expectAmbiguous: true },
      // Classic reordered unique LCS `[b, c, d]`
      { left: ['a', 'b', 'c', 'd'], right: ['b', 'c', 'a', 'd'], expectAmbiguous: false },
      // Repeated interchangeable tokens
      {
        left: ['r', 'x', 'r', 'r', 'y', 'r'],
        right: ['r', 'r', 'x', 'r', 'y', 'r'],
        expectAmbiguous: true,
      },
      // Token-level LCS prefers unique length-10 boilerplate `eval,(,,),;,eval,(,,),;` over length-6
      // identifier alignments (`alpha`/`beta`), proving why Stage 1b line-level pairing is essential!
      {
        left: ['eval', '(', 'alpha', ',', '1', ')', ';', 'eval', '(', 'beta', ',', '2', ')', ';'],
        right: [
          'eval',
          '(',
          'beta',
          ',',
          '20',
          ')',
          ';',
          'eval',
          '(',
          'alpha',
          ',',
          '10',
          ')',
          ';',
        ],
        expectAmbiguous: false,
      },
      // Classic non-unique optimal LCS (`[a, c, x]` vs `[b, c, y]` etc., length 3)
      { left: ['a', 'b', 'c', 'x', 'y'], right: ['b', 'a', 'c', 'y', 'x'], expectAmbiguous: true },
    ];

    for (const tc of cases) {
      const dpRes = computeBoundedLcsMatch(tc.left, tc.right);
      const myersRes = computeBoundedLcsMatch(tc.left, tc.right, { maxDpCells: 0 });
      expect(dpRes.algorithm).toBe('exact_dp');
      expect(myersRes.algorithm).toBe('exact_myers');
      expect(dpRes.isExact).toBe(true);
      expect(myersRes.isExact).toBe(true);
      expect(myersRes.editDistance).toBe(dpRes.editDistance);
      expect(dpRes.hasNonUniqueOptimalAlignment).toBe(tc.expectAmbiguous);
      // Soundness: exact Myers's layer-fork DAG check conservatively over-approximates delete/insert
      // diamond permutations, so it MUST flag every case/index that exact DP flags ambiguous.
      if (tc.expectAmbiguous) {
        expect(myersRes.hasNonUniqueOptimalAlignment).toBe(true);
      }
      for (const idx of dpRes.ambiguousRightIndices) {
        expect(myersRes.ambiguousRightIndices.has(idx)).toBe(true);
      }
      // Every right token matched in exact DP MUST appear in exact Myers's optimal match union!
      for (const idx of dpRes.matchedRightIndices) {
        expect(myersRes.matchedRightIndices.has(idx)).toBe(true);
      }
    }
  });

  it('Case F: enforces identical provenance rejection and retention when full source context is omitted', () => {
    const patch = [
      '@@ -1,2 +1,3 @@',
      '-eval(alpha, 1);',
      '-eval(beta, 2);',
      '+eval(beta, 20);',
      '+eval(alpha, 10);',
      '+eval(brandNewOmittedSink);',
    ].join('\n');
    const source = 'eval(beta, 20);\neval(alpha, 10);\neval(brandNewOmittedSink);';
    const fullFile = makeSelectedFile('src/omitted-parity.ts', patch, source, false);
    const omittedFile = makeSelectedFile('src/omitted-parity.ts', patch, source, true);

    const candidates = [
      {
        title: 'Ambiguous moved beta',
        category: 'security' as const,
        severity: 'critical' as const,
        confidence: 'high' as const,
        description: 'Calls eval(beta, 20).',
        recommendation: 'Remove eval().',
        filePath: 'src/omitted-parity.ts',
        line: 1,
        endLine: 1,
        evidence: 'eval(beta, 20);',
      },
      {
        title: 'Ambiguous moved alpha',
        category: 'security' as const,
        severity: 'critical' as const,
        confidence: 'high' as const,
        description: 'Calls eval(alpha, 10).',
        recommendation: 'Remove eval().',
        filePath: 'src/omitted-parity.ts',
        line: 2,
        endLine: 2,
        evidence: 'eval(alpha, 10);',
      },
      {
        title: 'Genuinely new sink',
        category: 'security' as const,
        severity: 'critical' as const,
        confidence: 'high' as const,
        description: 'Adds eval(brandNewOmittedSink).',
        recommendation: 'Remove eval().',
        filePath: 'src/omitted-parity.ts',
        line: 3,
        endLine: 3,
        evidence: 'eval(brandNewOmittedSink);',
      },
    ];

    const fullVal = validateAiFindings({
      candidates,
      selectedFiles: [fullFile],
      redactedSourceByPath: new Map([[fullFile.filePath, source]]),
    });
    const omittedVal = validateAiFindings({
      candidates,
      selectedFiles: [omittedFile],
      redactedSourceByPath: new Map(),
    });
    expect(fullVal.findings.map((f) => f.title)).toEqual(['Genuinely new sink']);
    expect(omittedVal.findings.map((f) => f.title)).toEqual(['Genuinely new sink']);
    expect(fullVal.rejectionCounters.unsupportedEvidence).toBe(2);
    expect(omittedVal.rejectionCounters.unsupportedEvidence).toBe(2);
  });
});

describe('Boundary-Preserving Prefix/Suffix LCS Ambiguity (Milestone 5.1.7)', () => {
  it('Cases A–E: detects duplicate boundary ambiguities under both exact DP and exact Myers (`maxDpCells: 0`)', () => {
    const cases: ReadonlyArray<{
      label: string;
      left: string[];
      right: string[];
      expectedAmbiguous: number[];
      expectedMandatory: number[];
    }> = [
      // Case A: duplicate inserted after prefix (`[a, b]` -> `[a, a, b]`)
      {
        label: 'duplicate after prefix',
        left: ['a', 'b'],
        right: ['a', 'a', 'b'],
        expectedAmbiguous: [0, 1],
        expectedMandatory: [2],
      },
      // Case B: duplicate inserted before suffix (`[a, b]` -> `[a, b, b]`)
      {
        label: 'duplicate before suffix',
        left: ['a', 'b'],
        right: ['a', 'b', 'b'],
        expectedAmbiguous: [1, 2],
        expectedMandatory: [0],
      },
      // Case C: duplicates around both trimmed boundaries (`[a, b, c, a]` -> `[a, a, b, c, a, a]`)
      {
        label: 'duplicates around both boundaries',
        left: ['a', 'b', 'c', 'a'],
        right: ['a', 'a', 'b', 'c', 'a', 'a'],
        expectedAmbiguous: [0, 1, 4, 5],
        expectedMandatory: [2, 3],
      },
      // Disjoint outer prefix/suffix stays uniquely matched without false ambiguity
      {
        label: 'disjoint prefix and suffix',
        left: ['p', 'a', 'b', 's'],
        right: ['p', 'a', 'a', 'b', 's'],
        expectedAmbiguous: [1, 2],
        expectedMandatory: [0, 3, 4],
      },
    ];

    for (const tc of cases) {
      // Case D: Exact DP
      const dpRes = computeBoundedLcsMatch(tc.left, tc.right);
      expect(dpRes.algorithm, tc.label).toBe('exact_dp');
      expect(dpRes.isExact, tc.label).toBe(true);
      expect(dpRes.hasNonUniqueOptimalAlignment, tc.label).toBe(true);
      expect(
        [...dpRes.ambiguousRightIndices].sort((a, b) => a - b),
        tc.label,
      ).toEqual(tc.expectedAmbiguous);
      for (const idx of tc.expectedMandatory) {
        expect(dpRes.matchedRightIndices.has(idx), `${tc.label} dp mandatory ${String(idx)}`).toBe(
          true,
        );
        expect(
          dpRes.ambiguousRightIndices.has(idx),
          `${tc.label} dp not ambiguous ${String(idx)}`,
        ).toBe(false);
      }

      // Case E: Forced Exact Myers (`maxDpCells: 0`)
      const myersRes = computeBoundedLcsMatch(tc.left, tc.right, { maxDpCells: 0 });
      expect(myersRes.algorithm, tc.label).toBe('exact_myers');
      expect(myersRes.isExact, tc.label).toBe(true);
      expect(myersRes.editDistance, tc.label).toBe(dpRes.editDistance);
      expect(myersRes.hasNonUniqueOptimalAlignment, tc.label).toBe(true);
      for (const idx of tc.expectedAmbiguous) {
        expect(
          myersRes.matchedRightIndices.has(idx),
          `${tc.label} myers matched ${String(idx)}`,
        ).toBe(true);
        expect(
          myersRes.ambiguousRightIndices.has(idx),
          `${tc.label} myers ambiguous ${String(idx)}`,
        ).toBe(true);
      }
      for (const idx of tc.expectedMandatory) {
        expect(
          myersRes.matchedRightIndices.has(idx),
          `${tc.label} myers mandatory ${String(idx)}`,
        ).toBe(true);
      }
    }
  });

  it('Case F: fails closed when bidirectional exact Myers exhausts operation budget', () => {
    const left = ['a', 'x', 'b', 'c', 'd', 'a'];
    const right = ['a', 'a', 'y', 'b', 'c', 'd', 'a', 'a'];
    const res = computeBoundedLcsMatch(left, right, {
      maxDpCells: 0,
      maxOperations: 6,
    });
    expect(res.algorithm).toBe('ambiguous');
    expect(res.isExact).toBe(false);
    expect(res.ambiguous).toBe(true);
    expect(res.budgetExceeded).toBe(true);
    expect(res.matchedRightIndices.size).toBe(0);
  });

  it('Milestone 5.1.8: charges backward-DAG snake scans and path reconstruction to the shared Myers operation budget', () => {
    // The prefix and suffix differ, leaving a long repeated interior snake for exact Myers.
    // The uniqueness walk must charge its own repeated comparisons, not only the forward SES.
    const repeatedInterior = Array.from({ length: 512 }, () => 'same-token');
    const left = ['left-prefix', ...repeatedInterior, 'left-suffix'];
    const right = ['right-prefix', ...repeatedInterior, 'right-suffix'];
    const res = computeBoundedLcsMatch(left, right, {
      maxDpCells: 0,
      maxOperations: 1_000,
    });

    expect(res.algorithm).toBe('ambiguous');
    expect(res.isExact).toBe(false);
    expect(res.ambiguous).toBe(true);
    expect(res.budgetExceeded).toBe(true);
    expect(res.matchedLeftIndices.size).toBe(0);
    expect(res.matchedRightIndices.size).toBe(0);
    expect(res.operations).toBeLessThanOrEqual(1_000);
  });

  it('Cases G–J: keeps ambiguous duplicate boundary tokens out of introducedSpansByLine, rejects ambiguous risk expressions, retains independent new sink, and matches when context is omitted', () => {
    const patch = [
      '@@ -1,2 +1,4 @@',
      '-eval(dupExpr);',
      '-const tail = 1;',
      '+eval(dupExpr);',
      '+eval(dupExpr);',
      '+const tail = 1;',
      '+eval(independentNewSink);',
    ].join('\n');
    const source = [
      'eval(dupExpr);',
      'eval(dupExpr);',
      'const tail = 1;',
      'eval(independentNewSink);',
    ].join('\n');
    const fullFile = makeSelectedFile('src/boundary-dup.ts', patch, source, false);
    const omittedFile = makeSelectedFile('src/boundary-dup.ts', patch, source, true);

    const prov = buildParsedDiffSyntaxProvenance(fullFile.parsedDiff);
    // Duplicate full-line `eval(dupExpr);` (1 -> 2) is ambiguously attributed and NEVER introduced
    expect(prov.ambiguousLines.has(1)).toBe(true);
    expect(prov.ambiguousLines.has(2)).toBe(true);
    expect(prov.introducedSpansByLine.has(1)).toBe(false);
    expect(prov.introducedSpansByLine.has(2)).toBe(false);
    // Independent new sink on line 4 IS cleanly introduced
    expect(
      (prov.introducedSpansByLine.get(4) ?? []).some((s) =>
        s.semanticKey.includes('independentNewSink'),
      ),
    ).toBe(true);

    // Token-level duplicate expression inside a modified single line (`eval(tokDup) + eval(tokDup)`)
    const inlinePatch = [
      '@@ -1,1 +1,1 @@',
      '-const out = eval(tokDup);',
      '+const out = eval(tokDup) + eval(tokDup) + eval(brandNewExpr);',
    ].join('\n');
    const inlineSource = 'const out = eval(tokDup) + eval(tokDup) + eval(brandNewExpr);';
    const inlineProv = buildParsedDiffSyntaxProvenance(
      parseUnifiedDiff({ filePath: 'src/inline-dup.ts', status: 'modified', patch: inlinePatch }),
    );
    const inlineAmbKeys = (inlineProv.ambiguousSpansByLine.get(1) ?? []).map((s) => s.semanticKey);
    const inlineIntroKeys = (inlineProv.introducedSpansByLine.get(1) ?? []).map(
      (s) => s.semanticKey,
    );
    // Ambiguous `tokDup` occurrences must NOT appear inside introducedSpansByLine!
    expect(inlineAmbKeys.some((k) => k.includes('tokDup'))).toBe(true);
    expect(inlineIntroKeys.some((k) => k.includes('tokDup'))).toBe(false);
    expect(inlineIntroKeys.some((k) => k.includes('brandNewExpr'))).toBe(true);

    const inlineFull = makeSelectedFile('src/inline-dup.ts', inlinePatch, inlineSource, false);
    const inlineOmitted = makeSelectedFile('src/inline-dup.ts', inlinePatch, inlineSource, true);
    const candidates = [
      {
        title: 'Ambiguous duplicate eval(tokDup)',
        category: 'security' as const,
        severity: 'critical' as const,
        confidence: 'high' as const,
        description: 'Calls eval(tokDup) with ambiguous duplicate attribution.',
        recommendation: 'Remove eval().',
        filePath: 'src/inline-dup.ts',
        line: 1,
        endLine: 1,
        evidence: 'eval(tokDup)',
      },
      {
        title: 'Independent new eval(brandNewExpr)',
        category: 'security' as const,
        severity: 'critical' as const,
        confidence: 'high' as const,
        description: 'Introduces eval(brandNewExpr).',
        recommendation: 'Remove eval().',
        filePath: 'src/inline-dup.ts',
        line: 1,
        endLine: 1,
        evidence: 'eval(brandNewExpr)',
      },
      {
        title: 'Ambiguous line duplicate 1',
        category: 'security' as const,
        severity: 'critical' as const,
        confidence: 'high' as const,
        description: 'Calls eval(dupExpr).',
        recommendation: 'Remove eval().',
        filePath: 'src/boundary-dup.ts',
        line: 1,
        endLine: 1,
        evidence: 'eval(dupExpr);',
      },
      {
        title: 'Independent line sink',
        category: 'security' as const,
        severity: 'critical' as const,
        confidence: 'high' as const,
        description: 'Introduces eval(independentNewSink).',
        recommendation: 'Remove eval().',
        filePath: 'src/boundary-dup.ts',
        line: 4,
        endLine: 4,
        evidence: 'eval(independentNewSink);',
      },
    ];

    const fullVal = validateAiFindings({
      candidates,
      selectedFiles: [fullFile, inlineFull],
      redactedSourceByPath: new Map([
        [fullFile.filePath, source],
        [inlineFull.filePath, inlineSource],
      ]),
    });
    expect(fullVal.findings.map((f) => f.title)).toEqual([
      'Independent new eval(brandNewExpr)',
      'Independent line sink',
    ]);
    expect(fullVal.rejectionCounters.unsupportedEvidence).toBe(2);

    const omittedVal = validateAiFindings({
      candidates,
      selectedFiles: [omittedFile, inlineOmitted],
      redactedSourceByPath: new Map(),
    });
    expect(omittedVal.findings.map((f) => f.title)).toEqual([
      'Independent new eval(brandNewExpr)',
      'Independent line sink',
    ]);
    expect(omittedVal.rejectionCounters.unsupportedEvidence).toBe(2);
  });
});
