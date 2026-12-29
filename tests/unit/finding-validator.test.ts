import { describe, expect, it } from 'vitest';
import { parseUnifiedDiff } from '../../src/modules/reviews/diff-parser.js';
import { buildParsedDiffSyntaxProvenance } from '../../src/modules/reviews/diff-syntax-provenance.js';
import {
  MAX_AI_FINDING_LINE_SPAN,
  validateAiFindings,
} from '../../src/modules/reviews/finding-validator.js';
import { REMOVED_URL_PLACEHOLDER } from '../../src/utils/markdown-sanitizer.js';
import type { SelectedReviewFile } from '../../src/types/review.types.js';

function buildFixtureFile(): { file: SelectedReviewFile; redactedSource: string } {
  const source = [
    'export function processOrder(order: { total: number; tax?: number }) {', // 1 (context)
    '  const obsolete = 0;', // 2 (unchanged / deleted scenario below)
    '  const rate = order.tax ?? 0.1;', // 3 (context)
    '  if (order.total <= 0) return 0;', // 4 (context)
    '  const rawTotal = order.total / rate;', // 5 (ADDED)
    '  return Math.round(rawTotal * 100) / 100;', // 6 (ADDED)
    '}', // 7
  ].join('\n');

  const patch = [
    '@@ -2,5 +2,6 @@',
    '   const obsolete = 0;',
    '-  const legacy = order.total;',
    '   const rate = order.tax ?? 0.1;',
    '   if (order.total <= 0) return 0;',
    '+  const rawTotal = order.total / rate;',
    '+  return Math.round(rawTotal * 100) / 100;',
    ' }',
  ].join('\n');

  const parsedDiff = parseUnifiedDiff({
    filePath: 'src/order.ts',
    status: 'modified',
    patch,
  });

  return {
    file: {
      filePath: 'src/order.ts',
      priorityCategory: 'production',
      changedFile: {
        filePath: 'src/order.ts',
        previousFilename: null,
        status: 'modified',
        additions: 2,
        deletions: 1,
        changes: 3,
        patch,
        patchBytes: Buffer.byteLength(patch, 'utf8'),
        patchTruncatedByGitHub: false,
      },
      parsedDiff,
      contextContent: source,
      contextBytes: Buffer.byteLength(source, 'utf8'),
      contextTruncated: false,
      totalBytesForFile: Buffer.byteLength(source, 'utf8') + Buffer.byteLength(patch, 'utf8'),
      estimatedAiTokens: 120,
    },
    redactedSource: source,
  };
}

describe('AI Finding Validator (Milestone 5)', () => {
  it('accepts valid findings on added RIGHT-side lines with verified evidence and sanitizes HTML/mentions', () => {
    const { file, redactedSource } = buildFixtureFile();
    const res = validateAiFindings({
      candidates: [
        {
          title: 'Division by zero when order.tax is 0 <script>x</script>',
          category: 'correctness',
          severity: 'high',
          confidence: 'high',
          description:
            'If order.tax is 0, nullish coalescing preserves 0 and line 5 divides by 0. Cc @security-lead',
          recommendation: 'Guard against rate <= 0 before dividing instead of relying on ??.',
          filePath: 'src/order.ts',
          line: 5,
          endLine: 5,
          evidence: 'const rawTotal = order.total / rate;',
        },
      ],
      selectedFiles: [file],
      redactedSourceByPath: new Map([[file.filePath, redactedSource]]),
    });

    expect(res.findings).toHaveLength(1);
    expect(res.findings[0]?.line).toBe(5);
    expect(res.findings[0]?.source).toBe('ai');
    expect(res.findings[0]?.title).not.toContain('<script>');
    expect(res.findings[0]?.description).toContain('`@security-lead`');
    expect(res.findings[0]?.fingerprint).toMatch(/^[0-9a-f]{64}$/);
  });

  it('rejects hallucinated paths, out-of-range lines, unchanged/deleted/context lines, fabricated evidence, URLs, and low confidence', () => {
    const { file, redactedSource } = buildFixtureFile();
    const res = validateAiFindings({
      candidates: [
        // 1. Traversal / wrong path -> invalidPath
        {
          title: 'Traversal path',
          category: 'security',
          severity: 'high',
          confidence: 'high',
          description: 'Bad path outside selected manifest files.',
          recommendation: 'Fix path.',
          filePath: '../secrets.ts',
          line: 5,
          evidence: 'const rawTotal = order.total / rate;',
        },
        // 2. Non-selected path -> invalidPath
        {
          title: 'Hallucinated file',
          category: 'correctness',
          severity: 'medium',
          confidence: 'high',
          description: 'File does not exist in selected files.',
          recommendation: 'Ignore.',
          filePath: 'src/nonexistent.ts',
          line: 5,
          evidence: 'const rawTotal = order.total / rate;',
        },
        // 3. Out-of-bounds line number -> invalidLine
        {
          title: 'Line out of range',
          category: 'correctness',
          severity: 'medium',
          confidence: 'high',
          description: 'Line 999 does not exist in source.',
          recommendation: 'Check line bounds.',
          filePath: 'src/order.ts',
          line: 999,
          evidence: 'const rawTotal = order.total / rate;',
        },
        // 4. Context / unchanged line 4 -> nonAddedLine (must NOT shift to line 5!)
        {
          title: 'Unchanged line 4',
          category: 'correctness',
          severity: 'medium',
          confidence: 'high',
          description: 'Issue cited on unchanged context line 4.',
          recommendation: 'Should be rejected.',
          filePath: 'src/order.ts',
          line: 4,
          evidence: 'if (order.total <= 0) return 0;',
        },
        // 5. Unchanged line 3 / deleted old line 3 -> nonAddedLine
        {
          title: 'Deleted/context line 3',
          category: 'correctness',
          severity: 'medium',
          confidence: 'high',
          description: 'Line 3 is context rather than added RIGHT-side code.',
          recommendation: 'Should be rejected.',
          filePath: 'src/order.ts',
          line: 3,
          evidence: 'const rate = order.tax ?? 0.1;',
        },
        // 6. Fabricated evidence on valid line 5 -> unsupportedEvidence
        {
          title: 'Fabricated evidence',
          category: 'security',
          severity: 'high',
          confidence: 'high',
          description: 'Claims eval() is on line 5 when line 5 has division.',
          recommendation: 'Should be rejected.',
          filePath: 'src/order.ts',
          line: 5,
          evidence: 'eval(userControlledPayload);',
        },
        // 7. External URL in prose -> unsafeContentRejected
        {
          title: 'Malicious link',
          category: 'security',
          severity: 'medium',
          confidence: 'high',
          description: 'Follow https://phishing.example/docs for the patch.',
          recommendation: 'Fix division carefully.',
          filePath: 'src/order.ts',
          line: 5,
          evidence: 'const rawTotal = order.total / rate;',
        },
        // 8. Low-confidence finding filtered when minConfidence='medium'
        {
          title: 'Speculative low-confidence note',
          category: 'performance',
          severity: 'low',
          confidence: 'low',
          description: 'Rounding on line 6 might not be strictly necessary.',
          recommendation: 'Check if rounding is desired.',
          filePath: 'src/order.ts',
          line: 6,
          evidence: 'return Math.round(rawTotal * 100) / 100;',
        },
      ],
      selectedFiles: [file],
      redactedSourceByPath: new Map([[file.filePath, redactedSource]]),
      minConfidence: 'medium',
    });

    expect(res.findings).toHaveLength(0);
    expect(res.rejectionCounters).toEqual({
      invalidPath: 2,
      invalidLine: 1,
      nonAddedLine: 2,
      unsupportedEvidence: 1,
      invalidSchema: 0,
      duplicateFinding: 0,
      lowConfidenceFiltered: 1,
      unsafeContentRejected: 1,
    });
    expect(REMOVED_URL_PLACEHOLDER).toBe('[external-url-removed]');
  });

  it('enforces bounded evidence spans, contiguous matching, context-omitted bounds, and O(1) rejection of 50 malicious max-range candidates', () => {
    const lines = [
      'export function largeHandler(input: string, flag: boolean) {', // 1 (added)
      '  const sanitized = input.trim();', // 2
      '  if (!flag) {', // 3
      '    return null;', // 4
      '  }', // 5
      '  const stepOne = sanitized.toLowerCase();', // 6
      '  const stepTwo = stepOne.replace(/\\s+/g, "_");', // 7
      '  const stepThree = stepTwo.slice(0, 64);', // 8
      '  const resultA = stepThree + ":v1";', // 9
      '  const resultB = stepThree + ":v2";', // 10
      '  const tailCheck = resultA.length > 0;', // 11
      '  const combine = tailCheck ? resultA : resultB;', // 12
      '  return combine;', // 13
      ...Array.from({ length: 40 }, (_, i) => `  const filler${String(i)} = ${String(i)};`), // 14..53
      '  const distantSecretEval = eval("1 + 1");', // 54 (added, far from line 1!)
      '}', // 55
    ];
    const source = lines.join('\n');
    const patch = [
      '@@ -1,50 +1,55 @@',
      ...lines.map((line, idx) =>
        idx === 0 || idx === 5 || idx === 6 || idx === 7 || idx === 53 ? `+${line}` : ` ${line}`,
      ),
    ].join('\n');

    const parsedDiff = parseUnifiedDiff({
      filePath: 'src/large.ts',
      status: 'modified',
      patch,
    });
    expect(parsedDiff.parseStatus).toBe('parsed');

    const fileWithContext: SelectedReviewFile = {
      filePath: 'src/large.ts',
      priorityCategory: 'production',
      changedFile: {
        filePath: 'src/large.ts',
        previousFilename: null,
        status: 'modified',
        additions: 5,
        deletions: 0,
        changes: 5,
        patch,
        patchBytes: Buffer.byteLength(patch, 'utf8'),
        patchTruncatedByGitHub: false,
      },
      parsedDiff,
      contextContent: source,
      contextBytes: Buffer.byteLength(source, 'utf8'),
      contextTruncated: false,
      totalBytesForFile: Buffer.byteLength(source, 'utf8') + Buffer.byteLength(patch, 'utf8'),
      estimatedAiTokens: 400,
    };

    const singleAndMultiRes = validateAiFindings({
      candidates: [
        // 1. Valid single-line finding
        {
          title: 'Single line issue',
          category: 'correctness',
          severity: 'medium',
          confidence: 'high',
          description: 'Single-line issue anchored on added line 6.',
          recommendation: 'Validate stepOne.',
          filePath: 'src/large.ts',
          line: 6,
          endLine: 6,
          evidence: 'const stepOne = sanitized.toLowerCase();',
        },
        // 2. Valid bounded multi-line finding (lines 6..8, within MAX_AI_FINDING_LINE_SPAN=20)
        {
          title: 'Multi-line normalization pipeline',
          category: 'correctness',
          severity: 'medium',
          confidence: 'high',
          description: 'Multi-line snippet across contiguous added lines 6..8.',
          recommendation: 'Handle unicode normalization cleanly.',
          filePath: 'src/large.ts',
          line: 6,
          endLine: 8,
          evidence: [
            'const stepOne = sanitized.toLowerCase();',
            'const stepTwo = stepOne.replace(/\\s+/g, "_");',
            'const stepThree = stepTwo.slice(0, 64);',
          ].join('\n'),
        },
        // 3. Excessive endLine range (> MAX_AI_FINDING_LINE_SPAN) -> invalidLine
        {
          title: 'Wide range span abuse',
          category: 'security',
          severity: 'high',
          confidence: 'high',
          description: 'Tries to widen endLine across entire file.',
          recommendation: 'Tighten span.',
          filePath: 'src/large.ts',
          line: 1,
          endLine: 1 + MAX_AI_FINDING_LINE_SPAN + 5,
          evidence: 'export function largeHandler(input: string, flag: boolean) {',
        },
        // 4. Evidence far away from anchor line 6 (eval is at line 54!) -> unsupportedEvidence
        {
          title: 'Distant line evidence cherry-pick',
          category: 'security',
          severity: 'critical',
          confidence: 'high',
          description: 'Cites anchor line 6 but copies distant line 54 eval evidence.',
          recommendation: 'Do not use eval.',
          filePath: 'src/large.ts',
          line: 6,
          endLine: 7,
          evidence: 'const distantSecretEval = eval("1 + 1");',
        },
        // 5. Disjoint multi-line fragments skipping intermediate lines (6 + 12) -> unsupportedEvidence
        {
          title: 'Disjoint non-contiguous fragment splicing',
          category: 'reliability',
          severity: 'medium',
          confidence: 'high',
          description: 'Splices line 6 and line 12 while omitting intermediate lines.',
          recommendation: 'Do not splice disjoint fragments.',
          filePath: 'src/large.ts',
          line: 6,
          endLine: 12,
          evidence: [
            'const stepOne = sanitized.toLowerCase();',
            'const combine = tailCheck ? resultA : resultB;',
          ].join('\n'),
        },
      ],
      selectedFiles: [fileWithContext],
      redactedSourceByPath: new Map([[fileWithContext.filePath, source]]),
    });

    expect(singleAndMultiRes.findings).toHaveLength(2);
    expect(singleAndMultiRes.findings.map((f) => f.title)).toEqual([
      'Single line issue',
      'Multi-line normalization pipeline',
    ]);
    expect(singleAndMultiRes.rejectionCounters.invalidLine).toBe(1);
    expect(singleAndMultiRes.rejectionCounters.unsupportedEvidence).toBe(2);

    // 6. Context-omitted validation completes in bounded work & rejects huge spans while accepting valid diff anchor
    const fileWithoutContext: SelectedReviewFile = {
      ...fileWithContext,
      contextContent: null,
      contextBytes: 0,
      contextTruncated: true,
    };
    const contextOmittedRes = validateAiFindings({
      candidates: [
        {
          title: 'Valid diff-only finding',
          category: 'security',
          severity: 'critical',
          confidence: 'high',
          description: 'Direct eval call on added line 54 in patch without full context.',
          recommendation: 'Remove eval().',
          filePath: 'src/large.ts',
          line: 54,
          endLine: 54,
          evidence: 'const distantSecretEval = eval("1 + 1");',
        },
        {
          title: 'Huge endLine when context omitted',
          category: 'reliability',
          severity: 'medium',
          confidence: 'high',
          description: 'Malicious endLine=1_000_000 on context-omitted file.',
          recommendation: 'Reject immediately.',
          filePath: 'src/large.ts',
          line: 6,
          endLine: 1_000_000,
          evidence: 'const stepOne = sanitized.toLowerCase();',
        },
      ],
      selectedFiles: [fileWithoutContext],
      redactedSourceByPath: new Map(),
    });
    expect(contextOmittedRes.findings).toHaveLength(1);
    expect(contextOmittedRes.findings[0]?.line).toBe(54);
    expect(contextOmittedRes.rejectionCounters.invalidLine).toBe(1);

    // 7. Batch of 50 malicious max-range findings rejects in constant O(candidates) time without looping
    const maliciousBatch = Array.from({ length: 50 }, (_, idx) => ({
      title: `Malicious span #${String(idx + 1)}`,
      category: 'security' as const,
      severity: 'high' as const,
      confidence: 'high' as const,
      description: 'Attempts 1,000,000 line span iteration DoS.',
      recommendation: 'Reject immediately.',
      filePath: 'src/large.ts',
      line: 6,
      endLine: 1_000_000,
      evidence: 'const stepOne = sanitized.toLowerCase();',
    }));

    const batchStart = performance.now();
    const batchRes = validateAiFindings({
      candidates: maliciousBatch,
      selectedFiles: [fileWithoutContext],
      redactedSourceByPath: new Map(),
    });
    const elapsedMs = performance.now() - batchStart;

    expect(batchRes.findings).toHaveLength(0);
    expect(batchRes.rejectionCounters.invalidLine).toBe(50);
    expect(elapsedMs).toBeLessThan(200);
  });

  it('requires AI evidence matches to intersect the candidate range and include added RIGHT-side syntax (Milestone 5.1.1)', () => {
    // Line layout:
    //  1-7: filler
    //  8:  const unsafe = eval(userInput);               (unchanged context)
    //  9:  // Refactor authentication flow               (ADDED)
    // 10-17: filler
    // 18:  database.query("SELECT * FROM users");        (unchanged context)
    // 19:  logger.info("Fetching users");                (ADDED)
    // 20-29: filler
    // 30:  const unsafeNew = eval(rawPayload);           (ADDED)
    // 31-38: filler
    // 39:  if (userInput) {                              (unchanged context)
    // 40:    db.query("SELECT * FROM acct WHERE id=" + userInput); (ADDED)
    // 41:  }                                             (unchanged context)
    // 42-48: filler
    // 49:  const prevUnchanged = checkLegacy();          (unchanged context)
    // 50:  const newFlag = computeFlag();                (ADDED)
    // 51:  const nextUnchanged = finalizeLegacy();       (unchanged context)
    const lines = new Map<number, { text: string; added: boolean }>([
      [8, { text: '  const unsafe = eval(userInput);', added: false }],
      [9, { text: '  // Refactor authentication flow', added: true }],
      [18, { text: '  database.query("SELECT * FROM users");', added: false }],
      [19, { text: '  logger.info("Fetching users");', added: true }],
      [30, { text: '  const unsafeNew = eval(rawPayload);', added: true }],
      [39, { text: '  if (userInput) {', added: false }],
      [40, { text: '    db.query("SELECT * FROM acct WHERE id=" + userInput);', added: true }],
      [41, { text: '  }', added: false }],
      [49, { text: '  const prevUnchanged = checkLegacy();', added: false }],
      [50, { text: '  const newFlag = computeFlag();', added: true }],
      [51, { text: '  const nextUnchanged = finalizeLegacy();', added: false }],
    ]);

    const sourceLines: string[] = [];
    const hunkLines: string[] = [];
    let oldCount = 0;
    let newCount = 0;
    for (let ln = 1; ln <= 52; ln += 1) {
      const custom = lines.get(ln);
      const text = custom ? custom.text : `  const filler${String(ln)} = ${String(ln)};`;
      sourceLines.push(text);
      newCount += 1;
      if (custom?.added) {
        hunkLines.push(`+${text}`);
      } else {
        oldCount += 1;
        hunkLines.push(` ${text}`);
      }
    }

    const source = sourceLines.join('\n');
    const patch = [`@@ -1,${String(oldCount)} +1,${String(newCount)} @@`, ...hunkLines].join('\n');
    const parsedDiff = parseUnifiedDiff({
      filePath: 'src/auth.ts',
      status: 'modified',
      patch,
    });
    expect(parsedDiff.parseStatus).toBe('parsed');

    const baseFile: SelectedReviewFile = {
      filePath: 'src/auth.ts',
      priorityCategory: 'production',
      changedFile: {
        filePath: 'src/auth.ts',
        previousFilename: null,
        status: 'modified',
        additions: 5,
        deletions: 0,
        changes: 5,
        patch,
        patchBytes: Buffer.byteLength(patch, 'utf8'),
        patchTruncatedByGitHub: false,
      },
      parsedDiff,
      contextContent: source,
      contextBytes: Buffer.byteLength(source, 'utf8'),
      contextTruncated: false,
      totalBytesForFile: Buffer.byteLength(source, 'utf8') + Buffer.byteLength(patch, 'utf8'),
      estimatedAiTokens: 500,
    };

    const fileWithoutContext: SelectedReviewFile = {
      ...baseFile,
      contextContent: null,
      contextBytes: 0,
      contextTruncated: true,
    };

    const testCandidates = [
      // Test 1: Added comment line 9 citing pre-existing eval() on unchanged line 8 -> reject!
      {
        title: 'Test 1 - Prior eval anchored to added comment',
        category: 'security' as const,
        severity: 'high' as const,
        confidence: 'high' as const,
        description: 'Anchors to new comment line 9 while citing old eval on line 8.',
        recommendation: 'Remove eval().',
        filePath: 'src/auth.ts',
        line: 9,
        endLine: 9,
        evidence: 'const unsafe = eval(userInput);',
      },
      // Test 1b: Widening candidate range from added 9 back/down without intersecting added eval -> still reject!
      {
        title: 'Test 1b - Prior SQL anchored via widened span',
        category: 'security' as const,
        severity: 'high' as const,
        confidence: 'high' as const,
        description: 'Anchors at added line 19 with endLine 20 while citing unchanged line 18/20.',
        recommendation: 'Use prepared SQL.',
        filePath: 'src/auth.ts',
        line: 19,
        endLine: 20,
        evidence: 'database.query("SELECT * FROM users");',
      },
      // Test 2: Added logging line 19 citing pre-existing SQL query on line 18 -> reject!
      {
        title: 'Test 2 - Prior SQL anchored to added logger statement',
        category: 'security' as const,
        severity: 'high' as const,
        confidence: 'high' as const,
        description:
          'Anchors to added logging line 19 while citing unchanged SQL query on line 18.',
        recommendation: 'Parameterize query.',
        filePath: 'src/auth.ts',
        line: 19,
        endLine: 19,
        evidence: 'database.query("SELECT * FROM users");',
      },
      // Test 3: Valid newly added eval() on line 30 -> retain!
      {
        title: 'Test 3 - Newly added dynamic eval()',
        category: 'security' as const,
        severity: 'critical' as const,
        confidence: 'high' as const,
        description: 'Added line 30 evaluates dynamic rawPayload directly via eval().',
        recommendation: 'Parse structured JSON instead of eval.',
        filePath: 'src/auth.ts',
        line: 30,
        endLine: 30,
        evidence: 'const unsafeNew = eval(rawPayload);',
      },
      // Test 4: Valid multi-line snippet combining context line 39 and added line 40 -> retain!
      {
        title: 'Test 4 - Valid context-plus-added SQL concatenation',
        category: 'security' as const,
        severity: 'high' as const,
        confidence: 'high' as const,
        description: 'Added line 40 inside conditional context builds raw concatenated SQL.',
        recommendation: 'Bind userInput as parameter.',
        filePath: 'src/auth.ts',
        line: 40,
        endLine: 40,
        evidence: [
          'if (userInput) {',
          'db.query("SELECT * FROM accounts WHERE id=" + userInput);'.replace('accounts', 'acct'),
        ].join('\n'),
      },
      // Test 5: Evidence exists ONLY in following unchanged context line 51 -> reject!
      {
        title: 'Test 5 - Following context evidence only',
        category: 'reliability' as const,
        severity: 'medium' as const,
        confidence: 'high' as const,
        description: 'Anchors on added line 50 while evidence only exists on following line 51.',
        recommendation: 'Fix call.',
        filePath: 'src/auth.ts',
        line: 50,
        endLine: 50,
        evidence: 'const nextUnchanged = finalizeLegacy();',
      },
      // Test 6: Evidence exists ONLY in preceding unchanged context line 49 -> reject!
      {
        title: 'Test 6 - Preceding context evidence only',
        category: 'reliability' as const,
        severity: 'medium' as const,
        confidence: 'high' as const,
        description: 'Anchors on added line 50 while evidence only exists on preceding line 49.',
        recommendation: 'Fix checkLegacy call.',
        filePath: 'src/auth.ts',
        line: 50,
        endLine: 50,
        evidence: 'const prevUnchanged = checkLegacy();',
      },
    ];

    // Full redacted source context run
    const withContextRes = validateAiFindings({
      candidates: testCandidates,
      selectedFiles: [baseFile],
      redactedSourceByPath: new Map([[baseFile.filePath, source]]),
    });
    expect(withContextRes.findings.map((f) => f.title)).toEqual([
      'Test 3 - Newly added dynamic eval()',
      'Test 4 - Valid context-plus-added SQL concatenation',
    ]);
    expect(withContextRes.rejectionCounters.unsupportedEvidence).toBe(5);

    // Test 7: Context-omitted run enforces identical attribution via diff-hunk context only!
    const withoutContextRes = validateAiFindings({
      candidates: testCandidates,
      selectedFiles: [fileWithoutContext],
      redactedSourceByPath: new Map(),
    });
    expect(withoutContextRes.findings.map((f) => f.title)).toEqual([
      'Test 3 - Newly added dynamic eval()',
      'Test 4 - Valid context-plus-added SQL concatenation',
    ]);
    expect(withoutContextRes.rejectionCounters.unsupportedEvidence).toBe(5);

    // Test 8: Batch of 50 candidates mixing valid added findings + context-only cheats + oversized spans
    const validAddedCandidate = testCandidates[3];
    const cheatCommentCandidate = testCandidates[0];
    const precedingContextCandidate = testCandidates[5];
    if (!validAddedCandidate || !cheatCommentCandidate || !precedingContextCandidate) {
      throw new Error('Expected testCandidates fixtures to be defined');
    }

    const batch50 = Array.from({ length: 50 }, (_, idx) => {
      if (idx < 10) {
        return { ...validAddedCandidate }; // Valid Test 3
      }
      if (idx < 25) {
        return { ...cheatCommentCandidate }; // Context-only cheat Test 1
      }
      if (idx < 40) {
        return { ...precedingContextCandidate }; // Preceding context-only Test 6
      }
      return {
        ...validAddedCandidate,
        endLine: 500, // Oversized span > MAX_AI_FINDING_LINE_SPAN
      };
    });

    const batchStart = performance.now();
    const batchResult = validateAiFindings({
      candidates: batch50,
      selectedFiles: [baseFile],
      redactedSourceByPath: new Map([[baseFile.filePath, source]]),
    });
    const elapsedMs = performance.now() - batchStart;

    expect(batchResult.findings).toHaveLength(10);
    expect(batchResult.rejectionCounters.unsupportedEvidence).toBe(30);
    expect(batchResult.rejectionCounters.invalidLine).toBe(10);
    expect(elapsedMs).toBeLessThan(200);
  });

  it('rejects old vulnerabilities combined with unrelated added comments/statements while preserving genuinely added multi-line findings (Milestone 5.1.2)', () => {
    const lineSpecs = new Map<number, { text: string; added: boolean }>([
      // Test 1: Old eval (8) + New comment (9)
      [8, { text: '  const unsafe = eval(userInput);', added: false }],
      [9, { text: '  // Authentication refactor', added: true }],
      // Test 2: Old SQL (16) + New logger (17)
      [16, { text: '  database.query("SELECT * FROM users");', added: false }],
      [17, { text: '  logger.info("Fetching users");', added: true }],
      // Test 3: New eval (22)
      [22, { text: '  const unsafeNew = eval(rawPayload);', added: true }],
      // Test 4: New dynamic SQL (25)
      [25, { text: '  db.query("SELECT * FROM users WHERE id=" + userInput);', added: true }],
      // Test 5: Existing vulnerable call inside callback block (29) + Added unrelated expression (30)
      [28, { text: '  app.get("/old", (req: { body: string }) => {', added: false }],
      [29, { text: '    eval(req.body);', added: false }],
      [30, { text: '    const metricCount = 1 + 2;', added: true }],
      [31, { text: '  });', added: false }],
      // Test 6: Existing vulnerability (34) + Added comment only (35)
      [34, { text: '  db.execute("DELETE FROM audit WHERE id=" + rowId);', added: false }],
      [35, { text: '  // Verified migration script', added: true }],
      // Test 7: Valid multi-line vulnerable expression genuinely added across lines 39..41
      [39, { text: '  db.query(', added: true }],
      [40, { text: '    "SELECT * FROM orders WHERE id=" +', added: true }],
      [41, { text: '      req.params.id,', added: true }],
      [42, { text: '  );', added: true }],
      // Test 8: Context-dependent pre-existing weak hash call (46) with added benign config arg (47)
      [46, { text: '  const digest = legacyWeakHash(payload,', added: false }],
      [47, { text: '    { label: "v2" });', added: true }],
    ]);

    const sourceLines: string[] = [];
    const hunkLines: string[] = [];
    let oldCount = 0;
    let newCount = 0;
    for (let ln = 1; ln <= 50; ln += 1) {
      const spec = lineSpecs.get(ln);
      const text = spec ? spec.text : `  const filler${String(ln)} = ${String(ln)};`;
      sourceLines.push(text);
      newCount += 1;
      if (spec?.added) {
        hunkLines.push(`+${text}`);
      } else {
        oldCount += 1;
        hunkLines.push(` ${text}`);
      }
    }

    const source = sourceLines.join('\n');
    const patch = [`@@ -1,${String(oldCount)} +1,${String(newCount)} @@`, ...hunkLines].join('\n');
    const parsedDiff = parseUnifiedDiff({
      filePath: 'src/service.ts',
      status: 'modified',
      patch,
    });
    expect(parsedDiff.parseStatus).toBe('parsed');

    const fullFile: SelectedReviewFile = {
      filePath: 'src/service.ts',
      priorityCategory: 'production',
      changedFile: {
        filePath: 'src/service.ts',
        previousFilename: null,
        status: 'modified',
        additions: 9,
        deletions: 0,
        changes: 9,
        patch,
        patchBytes: Buffer.byteLength(patch, 'utf8'),
        patchTruncatedByGitHub: false,
      },
      parsedDiff,
      contextContent: source,
      contextBytes: Buffer.byteLength(source, 'utf8'),
      contextTruncated: false,
      totalBytesForFile: Buffer.byteLength(source, 'utf8') + Buffer.byteLength(patch, 'utf8'),
      estimatedAiTokens: 600,
    };

    const budgetOmittedFile: SelectedReviewFile = {
      ...fullFile,
      contextContent: null,
      contextBytes: 0,
      contextTruncated: true,
    };

    const candidates = [
      // Test 1: Old eval + new comment -> REJECT
      {
        title: 'Test 1 - Dynamic code execution via eval()',
        category: 'security' as const,
        severity: 'critical' as const,
        confidence: 'high' as const,
        description: 'Combined old eval line with new comment line.',
        recommendation: 'Remove eval().',
        filePath: 'src/service.ts',
        line: 9,
        endLine: 9,
        evidence: 'const unsafe = eval(userInput);\n// Authentication refactor',
      },
      // Test 2: Old SQL + new logger -> REJECT
      {
        title: 'Test 2 - Unbounded database query',
        category: 'security' as const,
        severity: 'high' as const,
        confidence: 'high' as const,
        description: 'Combines unchanged database.query with added logger.info statement.',
        recommendation: 'Review query limits.',
        filePath: 'src/service.ts',
        line: 17,
        endLine: 17,
        evidence: 'database.query("SELECT * FROM users");\nlogger.info("Fetching users");',
      },
      // Test 3: Newly added eval -> RETAIN
      {
        title: 'Test 3 - Newly added dynamic eval execution',
        category: 'security' as const,
        severity: 'critical' as const,
        confidence: 'high' as const,
        description: 'Added line 22 invokes eval(rawPayload) directly.',
        recommendation: 'Replace eval with safe JSON parsing.',
        filePath: 'src/service.ts',
        line: 22,
        endLine: 22,
        evidence: 'const unsafeNew = eval(rawPayload);',
      },
      // Test 4: Newly added dynamic SQL -> RETAIN
      {
        title: 'Test 4 - Newly added concatenated SQL query',
        category: 'security' as const,
        severity: 'high' as const,
        confidence: 'high' as const,
        description: 'Added line 25 builds SQL via string concatenation with userInput.',
        recommendation: 'Use parameterized query binding.',
        filePath: 'src/service.ts',
        line: 25,
        endLine: 25,
        evidence: 'db.query("SELECT * FROM users WHERE id=" + userInput);',
      },
      // Test 5: Existing vulnerable statement + unrelated added executable statement -> REJECT
      {
        title: 'Test 5 - Old eval bundled with unrelated new metric computation',
        category: 'security' as const,
        severity: 'critical' as const,
        confidence: 'high' as const,
        description: 'Combines pre-existing eval inside route block with added metricCount.',
        recommendation: 'Eliminate eval().',
        filePath: 'src/service.ts',
        line: 30,
        endLine: 30,
        evidence: 'eval(req.body);\nconst metricCount = 1 + 2;',
      },
      // Test 6: Existing vulnerability + added comment only -> REJECT
      {
        title: 'Test 6 - Pre-existing raw SQL DELETE bundled with added comment',
        category: 'security' as const,
        severity: 'high' as const,
        confidence: 'high' as const,
        description: 'Bundled old db.execute with added migration comment.',
        recommendation: 'Parameterize DELETE query.',
        filePath: 'src/service.ts',
        line: 35,
        endLine: 35,
        evidence:
          'db.execute("DELETE FROM audit WHERE id=" + rowId);\n// Verified migration script',
      },
      // Test 7: Valid multi-line vulnerable expression genuinely added -> RETAIN
      {
        title: 'Test 7 - Multi-line added SQL concatenation',
        category: 'security' as const,
        severity: 'high' as const,
        confidence: 'high' as const,
        description: 'Newly added lines 39-41 concatenate req.params.id directly into SQL.',
        recommendation: 'Bind req.params.id as a prepared parameter.',
        filePath: 'src/service.ts',
        line: 39,
        endLine: 42,
        evidence: ['db.query(', '"SELECT * FROM orders WHERE id=" +', 'req.params.id,', ');'].join(
          '\n',
        ),
      },
      // Test 8: Context-dependent finding blaming pre-existing legacyWeakHash on unchanged line -> REJECT
      {
        title: 'Test 8 - Weak cryptographic digest in legacyWeakHash',
        category: 'security' as const,
        severity: 'medium' as const,
        confidence: 'high' as const,
        description: 'legacyWeakHash relies on deprecated hash primitive for payload.',
        recommendation: 'Replace legacyWeakHash with SHA-256.',
        filePath: 'src/service.ts',
        line: 47,
        endLine: 47,
        evidence: 'const digest = legacyWeakHash(payload,\n{ label: "v2" });',
      },
    ];

    // Full source context check (Tests 1-8)
    const fullResult = validateAiFindings({
      candidates,
      selectedFiles: [fullFile],
      redactedSourceByPath: new Map([[fullFile.filePath, source]]),
    });
    expect(fullResult.findings.map((f) => f.title)).toEqual([
      'Test 3 - Newly added dynamic eval execution',
      'Test 4 - Newly added concatenated SQL query',
      'Test 7 - Multi-line added SQL concatenation',
    ]);
    expect(fullResult.rejectionCounters.unsupportedEvidence).toBe(5);

    // Test 9: Context omitted by budget (diff-hunk context only) produces identical results!
    const omittedResult = validateAiFindings({
      candidates,
      selectedFiles: [budgetOmittedFile],
      redactedSourceByPath: new Map(),
    });
    expect(omittedResult.findings.map((f) => f.title)).toEqual([
      'Test 3 - Newly added dynamic eval execution',
      'Test 4 - Newly added concatenated SQL query',
      'Test 7 - Multi-line added SQL concatenation',
    ]);
    expect(omittedResult.rejectionCounters.unsupportedEvidence).toBe(5);

    // Test 10: Batch adversarial test (40 mixed candidates covering old+comment, old+logger, and valid added)
    const cOldComment = candidates[0];
    const cOldLogger = candidates[1];
    const cValidNew = candidates[2];
    const cValidMulti = candidates[6];
    if (!cOldComment || !cOldLogger || !cValidNew || !cValidMulti) {
      throw new Error('Expected candidate fixtures');
    }

    const adversarialBatch = Array.from({ length: 40 }, (_, i) => {
      if (i < 10) return { ...cOldComment };
      if (i < 25) return { ...cOldLogger };
      if (i < 33) return { ...cValidNew };
      return { ...cValidMulti };
    });

    const tStart = performance.now();
    const batchRes = validateAiFindings({
      candidates: adversarialBatch,
      selectedFiles: [fullFile],
      redactedSourceByPath: new Map([[fullFile.filePath, source]]),
    });
    const batchDuration = performance.now() - tStart;

    expect(batchRes.findings).toHaveLength(15);
    expect(batchRes.rejectionCounters.unsupportedEvidence).toBe(25);
    expect(batchDuration).toBeLessThan(250);
  });

  it('enforces deleted-vs-added syntax provenance and risk-expression attribution (Milestone 5.1.3)', () => {
    const buildSingleModifiedFile = (params: {
      filePath: string;
      status?: 'modified' | 'added';
      hunkBlocks: ReadonlyArray<{
        oldStart: number;
        oldLines: ReadonlyArray<string>;
        newStart: number;
        newLines: ReadonlyArray<string>;
        trailingContext?: ReadonlyArray<string>;
      }>;
    }): { fullFile: SelectedReviewFile; omittedFile: SelectedReviewFile; source: string } => {
      const sourceLines: string[] = [];
      const patchParts: string[] = [];
      let currentNewLine = 1;

      for (const block of params.hunkBlocks) {
        while (currentNewLine < block.newStart) {
          sourceLines.push(`// filler line ${String(currentNewLine)}`);
          currentNewLine += 1;
        }
        const trailing = block.trailingContext ?? [];
        const oldCount = block.oldLines.length + trailing.length;
        const newCount = block.newLines.length + trailing.length;
        patchParts.push(
          `@@ -${String(block.oldStart)},${String(oldCount)} +${String(block.newStart)},${String(newCount)} @@`,
        );
        for (const d of block.oldLines) {
          patchParts.push(`-${d}`);
        }
        for (const a of block.newLines) {
          patchParts.push(`+${a}`);
          sourceLines.push(a);
          currentNewLine += 1;
        }
        for (const c of trailing) {
          patchParts.push(` ${c}`);
          sourceLines.push(c);
          currentNewLine += 1;
        }
      }

      const source = sourceLines.join('\n');
      const patch = patchParts.join('\n');
      const status = params.status ?? 'modified';
      const parsedDiff = parseUnifiedDiff({
        filePath: params.filePath,
        status,
        patch,
      });
      expect(parsedDiff.parseStatus).toBe('parsed');

      const fullFile: SelectedReviewFile = {
        filePath: params.filePath,
        priorityCategory: 'production',
        changedFile: {
          filePath: params.filePath,
          previousFilename: null,
          status,
          additions: sourceLines.length,
          deletions: params.hunkBlocks.reduce((acc, b) => acc + b.oldLines.length, 0),
          changes: sourceLines.length,
          patch,
          patchBytes: Buffer.byteLength(patch, 'utf8'),
          patchTruncatedByGitHub: false,
        },
        parsedDiff,
        contextContent: source,
        contextBytes: Buffer.byteLength(source, 'utf8'),
        contextTruncated: false,
        totalBytesForFile: Buffer.byteLength(source, 'utf8') + Buffer.byteLength(patch, 'utf8'),
        estimatedAiTokens: 500,
      };
      const omittedFile: SelectedReviewFile = {
        ...fullFile,
        contextContent: null,
        contextBytes: 0,
        contextTruncated: true,
      };
      return { fullFile, omittedFile, source };
    };

    // 1. Trailing comment edit on unchanged `eval(userInput)` -> REJECT
    // 2. SQL comment inserted in query line -> REJECT
    // 3. Multiline reformatting & quote style normalization -> REJECT
    // 4. LHS variable rename (`result` -> `updatedResult`) -> REJECT
    // 5. Same-line old `eval(userInput)` + new `fetch(url)` -> reject eval/generic, retain `fetch(url)`
    // 6. Same-line old `db.query(...)` + new `el.innerHTML = badge` -> reject query/generic, retain `innerHTML`
    // 7. Direct `eval()` ignored 2nd argument edit -> REJECT
    // 8. Safe parameterized SQL changed to dynamic string concatenation -> RETAIN
    // 9. Safe constant `eval('1 + 1')` changed to `eval(userInput)` -> RETAIN
    // 10. Mixed multi-statement block: retain added `eval`, reject comment-edited sibling statements
    const mod = buildSingleModifiedFile({
      filePath: 'src/modified-scenarios.ts',
      hunkBlocks: [
        {
          oldStart: 1,
          oldLines: [
            'eval(userInput);', // 1
            'const q1 = db.query(`SELECT * FROM users WHERE id = ${reqId}`);', // 2
            "const formatted = 'SELECT * FROM users WHERE name = ' + userName;", // 3
            'const result = eval(payload);', // 4
            'eval(rawInput);', // 5
            'const rows = db.query(`SELECT * FROM items WHERE id = ${itemId}`);', // 6
            "eval(directPayload, 'v1');", // 7
            "const sqlRows = db.query('SELECT * FROM users WHERE id = ?', [req.query.id]);", // 8
            "const calc = eval('1 + 1');", // 9
            'const keepA = 1;', // 10
            'const keepB = 2;', // 11
          ],
          newStart: 1,
          newLines: [
            'eval(userInput); // trailing comment only', // line 1
            'const q1 = db.query(/* sql comment */ `SELECT * FROM users WHERE id = ${reqId}`);', // line 2
            'const formatted =', // line 3
            '  "SELECT * FROM users WHERE name = " +', // line 4
            '  userName;', // line 5
            'const updatedResult = eval(payload);', // line 6
            'eval(rawInput); fetch(targetUrl);', // line 7
            'const rows = db.query(`SELECT * FROM items WHERE id = ${itemId}`); el.innerHTML = badge;', // line 8
            "eval(directPayload, 'v2');", // line 9
            "const sqlRows = db.query('SELECT * FROM users WHERE id = ' + req.query.id);", // line 10
            'const calc = eval(userInput);', // line 11
            'const keepA = 1; // unchanged statement', // line 12
            'eval(blockCmd);', // line 13
            'const keepB = 2; // unchanged trailing', // line 14
          ],
        },
      ],
    });

    const makeCand = (
      title: string,
      description: string,
      line: number,
      evidence: string,
      endLine?: number,
      filePath = 'src/modified-scenarios.ts',
    ) => ({
      title,
      category: 'security' as const,
      severity: 'high' as const,
      confidence: 'high' as const,
      description,
      recommendation: 'Fix the introduced vulnerability.',
      filePath,
      line,
      ...(endLine !== undefined ? { endLine } : {}),
      evidence,
    });

    const modCandidates = [
      // S1: trailing comment -> REJECT
      makeCand(
        'S1 trailing comment eval',
        'Dangerous eval usage on line 1.',
        1,
        'eval(userInput);',
      ),
      // S2: SQL comment -> REJECT
      makeCand(
        'S2 sql comment query',
        'SQL injection via db.query.',
        2,
        'const q1 = db.query(/* sql comment */ `SELECT * FROM users WHERE id = ${reqId}`);',
      ),
      // S3: multiline & quote formatting -> REJECT
      makeCand(
        'S3 reformatted concatenation',
        'String concatenation SQL query.',
        3,
        'const formatted =\n  "SELECT * FROM users WHERE name = " +\n  userName;',
        5,
      ),
      // S4: LHS variable rename -> REJECT
      makeCand(
        'S4 lhs rename eval',
        'Code execution via eval(payload).',
        6,
        'const updatedResult = eval(payload);',
      ),
      // S5a: same-line narrow eval -> REJECT
      makeCand('S5a narrow unchanged eval', 'Arbitrary execution via eval.', 7, 'eval(rawInput);'),
      // S5b: same-line wide blaming eval -> REJECT
      makeCand(
        'S5b wide blaming eval',
        'Arbitrary execution via eval.',
        7,
        'eval(rawInput); fetch(targetUrl);',
      ),
      // S5c: same-line wide generic prose -> REJECT
      makeCand(
        'S5c generic sink claim',
        'Dangerous operation detected on modified line.',
        7,
        'eval(rawInput); fetch(targetUrl);',
      ),
      // S5d: same-line narrow genuinely added fetch -> RETAIN
      makeCand('S5d introduced fetch', 'Server-side request to targetUrl.', 7, 'fetch(targetUrl);'),
      // S6a: same-line narrow unchanged db.query -> REJECT
      makeCand(
        'S6a narrow unchanged query',
        'SQL injection in db.query.',
        8,
        'const rows = db.query(`SELECT * FROM items WHERE id = ${itemId}`);',
      ),
      // S6b: same-line wide generic -> REJECT
      makeCand(
        'S6b wide generic sql',
        'Unsafe sink detected on modified line.',
        8,
        'const rows = db.query(`SELECT * FROM items WHERE id = ${itemId}`); el.innerHTML = badge;',
      ),
      // S6c: same-line narrow newly added innerHTML -> RETAIN
      makeCand(
        'S6c introduced innerHTML',
        'DOM XSS risk writing to innerHTML.',
        8,
        'el.innerHTML = badge;',
      ),
      // S7: direct eval ignored 2nd argument edit -> REJECT
      makeCand(
        'S7 ignored eval arg2',
        'Direct eval executes dynamic payload.',
        9,
        "eval(directPayload, 'v2');",
      ),
      // S8: parameterized SQL -> dynamic string concatenation -> RETAIN
      makeCand(
        'S8 SQL injection in db.query',
        'Query concatenates req.query.id dynamically.',
        10,
        "const sqlRows = db.query('SELECT * FROM users WHERE id = ' + req.query.id);",
      ),
      // S9: constant eval('1 + 1') -> eval(userInput) with generic title -> RETAIN
      makeCand(
        'S9 arbitrary code execution',
        'Executes untrusted dynamic runtime expression.',
        11,
        'const calc = eval(userInput);',
      ),
      // S10a: mixed block unchanged comment sibling -> REJECT
      makeCand('S10a unchanged sibling', 'Commented line keepA modified.', 12, 'const keepA = 1;'),
      // S10b: mixed block newly added eval -> RETAIN
      makeCand(
        'S10b newly added block eval',
        'New call to eval(blockCmd) introduced.',
        13,
        'eval(blockCmd);',
      ),
    ];

    const fullRes = validateAiFindings({
      candidates: modCandidates,
      selectedFiles: [mod.fullFile],
      redactedSourceByPath: new Map([[mod.fullFile.filePath, mod.source]]),
    });
    expect(fullRes.findings.map((f) => f.title)).toEqual([
      'S5d introduced fetch',
      'S6c introduced innerHTML',
      'S8 SQL injection in db.query',
      'S9 arbitrary code execution',
      'S10b newly added block eval',
    ]);
    expect(fullRes.rejectionCounters.unsupportedEvidence).toBe(11);

    // Context-omitted parity check on the exact same candidates
    const omittedRes = validateAiFindings({
      candidates: modCandidates,
      selectedFiles: [mod.omittedFile],
      redactedSourceByPath: new Map(),
    });
    expect(omittedRes.findings.map((f) => f.title)).toEqual(fullRes.findings.map((f) => f.title));
    expect(omittedRes.rejectionCounters.unsupportedEvidence).toBe(11);

    // 11. Newly added file (`status === 'added'`) retains added findings cleanly
    const addedFile = buildSingleModifiedFile({
      filePath: 'src/brand-new.ts',
      status: 'added',
      hunkBlocks: [
        {
          oldStart: 0,
          oldLines: [],
          newStart: 1,
          newLines: ['export function runNew(cmd: string) { return eval(cmd); }'],
        },
      ],
    });
    const addedRes = validateAiFindings({
      candidates: [
        makeCand(
          'S11 added file eval',
          'Uses eval(cmd) in new file.',
          1,
          'return eval(cmd);',
          1,
          'src/brand-new.ts',
        ),
      ],
      selectedFiles: [addedFile.fullFile],
      redactedSourceByPath: new Map([[addedFile.fullFile.filePath, addedFile.source]]),
    });
    expect(addedRes.findings.map((f) => f.title)).toEqual(['S11 added file eval']);

    // 12. Multi-hunk file determinism: Hunk 1 genuine SQL concat RETAINED, Hunk 2 comment-only eval REJECTED
    const multiHunk = buildSingleModifiedFile({
      filePath: 'src/multi-hunk.ts',
      hunkBlocks: [
        {
          oldStart: 1,
          oldLines: ["const a = db.query('SELECT 1');"],
          newStart: 1,
          newLines: ["const a = db.query('SELECT * FROM t WHERE k=' + userKey);"],
        },
        {
          oldStart: 20,
          oldLines: ['eval(unchangedInHunk2);'],
          newStart: 20,
          newLines: ['eval(unchangedInHunk2); // hunk 2 comment only'],
        },
      ],
    });
    const multiHunkCandidates = [
      makeCand(
        'MH1 SQL concat in hunk 1',
        'Dynamic db.query concatenation in hunk 1.',
        1,
        "const a = db.query('SELECT * FROM t WHERE k=' + userKey);",
        1,
        'src/multi-hunk.ts',
      ),
      makeCand(
        'MH2 unchanged eval in hunk 2',
        'Code injection via eval in hunk 2.',
        20,
        'eval(unchangedInHunk2);',
        20,
        'src/multi-hunk.ts',
      ),
    ];
    const mhRes = validateAiFindings({
      candidates: multiHunkCandidates,
      selectedFiles: [multiHunk.fullFile],
      redactedSourceByPath: new Map([[multiHunk.fullFile.filePath, multiHunk.source]]),
    });
    expect(mhRes.findings.map((f) => f.title)).toEqual(['MH1 SQL concat in hunk 1']);
    expect(mhRes.rejectionCounters.unsupportedEvidence).toBe(1);

    const mhOmitted = validateAiFindings({
      candidates: multiHunkCandidates,
      selectedFiles: [multiHunk.omittedFile],
      redactedSourceByPath: new Map(),
    });
    expect(mhOmitted.findings.map((f) => f.title)).toEqual(['MH1 SQL concat in hunk 1']);
  });

  it('prevents unrelated introduced identifiers from establishing provenance while keeping separate risks independent (Milestone 5.1.4)', () => {
    const buildModifiedFixture = (
      filePath: string,
      oldLines: ReadonlyArray<string>,
      newLines: ReadonlyArray<string>,
    ): { fullFile: SelectedReviewFile; omittedFile: SelectedReviewFile; source: string } => {
      const source = newLines.join('\n');
      const patch = [
        `@@ -1,${String(oldLines.length)} +1,${String(newLines.length)} @@`,
        ...oldLines.map((l) => `-${l}`),
        ...newLines.map((l) => `+${l}`),
      ].join('\n');
      const parsedDiff = parseUnifiedDiff({
        filePath,
        status: 'modified',
        patch,
      });
      expect(parsedDiff.parseStatus).toBe('parsed');

      const fullFile: SelectedReviewFile = {
        filePath,
        priorityCategory: 'production',
        changedFile: {
          filePath,
          previousFilename: null,
          status: 'modified',
          additions: newLines.length,
          deletions: oldLines.length,
          changes: newLines.length + oldLines.length,
          patch,
          patchBytes: Buffer.byteLength(patch, 'utf8'),
          patchTruncatedByGitHub: false,
        },
        parsedDiff,
        contextContent: source,
        contextBytes: Buffer.byteLength(source, 'utf8'),
        contextTruncated: false,
        totalBytesForFile: Buffer.byteLength(source, 'utf8') + Buffer.byteLength(patch, 'utf8'),
        estimatedAiTokens: 500,
      };
      return {
        fullFile,
        omittedFile: {
          ...fullFile,
          contextContent: null,
          contextBytes: 0,
          contextTruncated: true,
        },
        source,
      };
    };

    const oldLines = [
      'eval(userInput);', // 1
      'eval(rawScript);', // 2
      'const rows = db.query("SELECT * FROM users WHERE id = " + userId);', // 3
      'const qMeta = db.query("SELECT * FROM orders WHERE id = " + orderId);', // 4
      'db.query("SELECT * FROM items WHERE id = " + itemId);', // 5
      'const itemsSql = db.query("SELECT * FROM accounts WHERE id = ?", [req.query.id]);', // 6
      "const evalDyn = eval('1 + 1');", // 7
      'eval(oldCmd); db.query("SELECT * FROM metrics WHERE k = ?", [reqKey]);', // 8
    ];

    const newLines = [
      'eval(userInput), metadata;', // line 1 (Test 1)
      'eval(rawScript), fetch(targetUrl);', // line 2 (Test 2)
      'const rows = db.query("SELECT * FROM users WHERE id = " + userId), auditFlag;', // line 3 (Test 3a)
      'const qMeta = db.query("SELECT * FROM orders WHERE id = " + orderId, { auditTag });', // line 4 (Test 3b)
      'db.query("SELECT * FROM items WHERE id = " + itemId); el.innerHTML = payload;', // line 5 (Test 4)
      'const itemsSql = db.query("SELECT * FROM accounts WHERE id = " + req.query.id);', // line 6 (Test 5)
      'const evalDyn = eval(dynamicCode);', // line 7 (Test 6)
      'eval(oldCmd); db.query("SELECT * FROM metrics WHERE k = " + reqKey); document.write(rawHtml);', // line 8 (Test 7)
    ];

    const fixture = buildModifiedFixture('src/attribution-514.ts', oldLines, newLines);

    const makeCandidate = (title: string, description: string, line: number, evidence: string) => ({
      title,
      category: 'security' as const,
      severity: 'high' as const,
      confidence: 'high' as const,
      description,
      recommendation: 'Fix only genuinely introduced security vulnerabilities.',
      filePath: 'src/attribution-514.ts',
      line,
      endLine: line,
      evidence,
    });

    const candidates = [
      // Test 1: Old eval + unrelated metadata, mentioning both `eval` and `metadata` -> REJECT
      makeCandidate(
        'Test 1 - Eval injection alongside metadata',
        'eval(userInput), metadata runs untrusted code alongside metadata.',
        1,
        'eval(userInput), metadata;',
      ),
      // Test 2a: Old eval claiming vulnerability while also mentioning `fetch` -> REJECT
      makeCandidate(
        'Test 2a - Code execution in eval before fetch',
        'Calls eval(rawScript) and triggers fetch(targetUrl).',
        2,
        'eval(rawScript), fetch(targetUrl);',
      ),
      // Test 2b: Separate valid finding for newly added `fetch(targetUrl)` -> RETAIN
      makeCandidate(
        'Test 2b - Outbound SSRF via fetch(targetUrl)',
        'Introduced fetch(targetUrl) sends unvalidated outbound requests.',
        2,
        'eval(rawScript), fetch(targetUrl);',
      ),
      // Test 3a: Old SQL + unrelated comma identifier `auditFlag` -> REJECT
      makeCandidate(
        'Test 3a - SQL injection with auditFlag',
        'db.query concatenates userId alongside auditFlag.',
        3,
        'const rows = db.query("SELECT * FROM users WHERE id = " + userId), auditFlag;',
      ),
      // Test 3b: Old SQL + trailing options object `{ auditTag }` -> REJECT
      makeCandidate(
        'Test 3b - SQL injection with auditTag metadata',
        'db.query concatenates orderId with auditTag trace option.',
        4,
        'const qMeta = db.query("SELECT * FROM orders WHERE id = " + orderId, { auditTag });',
      ),
      // Test 4a: Old SQL sharing evidence span with new DOM sink -> REJECT old SQL
      makeCandidate(
        'Test 4a - SQL injection in db.query sharing line with innerHTML',
        'db.query builds concatenated SQL for itemId alongside el.innerHTML.',
        5,
        'db.query("SELECT * FROM items WHERE id = " + itemId); el.innerHTML = payload;',
      ),
      // Test 4b: Separate valid finding for newly added DOM sink sharing the same evidence span -> RETAIN
      makeCandidate(
        'Test 4b - DOM XSS writing payload to el.innerHTML',
        'Assigning payload directly to el.innerHTML enables script injection.',
        5,
        'db.query("SELECT * FROM items WHERE id = " + itemId); el.innerHTML = payload;',
      ),
      // Test 5: Parameterized SQL changed to dynamic string concatenation -> RETAIN
      makeCandidate(
        'Test 5 - SQL injection via concatenated req.query.id',
        'db.query now concatenates req.query.id directly instead of parameterized binding.',
        6,
        'const itemsSql = db.query("SELECT * FROM accounts WHERE id = " + req.query.id);',
      ),
      // Test 6: Safe constant eval('1 + 1') changed to dynamic `dynamicCode` -> RETAIN
      makeCandidate(
        'Test 6 - Dynamic execution in eval(dynamicCode)',
        'Replaces constant literal with dynamicCode inside eval().',
        7,
        'const evalDyn = eval(dynamicCode);',
      ),
      // Test 7a: Mixed multi-risk line blaming unchanged `eval(oldCmd)` -> REJECT
      makeCandidate(
        'Test 7a - Unchanged eval(oldCmd) on multi-risk line',
        'Uses eval(oldCmd) on line 8 before db.query and document.write.',
        8,
        'eval(oldCmd); db.query("SELECT * FROM metrics WHERE k = " + reqKey); document.write(rawHtml);',
      ),
      // Test 7b: Mixed multi-risk line blaming altered `db.query` -> RETAIN
      makeCandidate(
        'Test 7b - Dynamic SQL concatenation with reqKey in db.query',
        'db.query now concatenates reqKey directly into SQL.',
        8,
        'eval(oldCmd); db.query("SELECT * FROM metrics WHERE k = " + reqKey); document.write(rawHtml);',
      ),
      // Test 7c: Mixed multi-risk line blaming added `document.write(rawHtml)` -> RETAIN
      makeCandidate(
        'Test 7c - DOM injection via document.write(rawHtml)',
        'Newly introduced document.write(rawHtml) renders unescaped markup.',
        8,
        'eval(oldCmd); db.query("SELECT * FROM metrics WHERE k = " + reqKey); document.write(rawHtml);',
      ),
    ];

    const fullResult = validateAiFindings({
      candidates,
      selectedFiles: [fixture.fullFile],
      redactedSourceByPath: new Map([[fixture.fullFile.filePath, fixture.source]]),
    });

    expect(fullResult.findings.map((f) => f.title)).toEqual([
      'Test 2b - Outbound SSRF via fetch(targetUrl)',
      'Test 4b - DOM XSS writing payload to el.innerHTML',
      'Test 5 - SQL injection via concatenated req.query.id',
      'Test 6 - Dynamic execution in eval(dynamicCode)',
      'Test 7b - Dynamic SQL concatenation with reqKey in db.query',
      'Test 7c - DOM injection via document.write(rawHtml)',
    ]);
    expect(fullResult.rejectionCounters.unsupportedEvidence).toBe(6);

    // Test 8: Context-omitted run using diff-hunk context only produces identical decisions
    const omittedResult = validateAiFindings({
      candidates,
      selectedFiles: [fixture.omittedFile],
      redactedSourceByPath: new Map(),
    });
    expect(omittedResult.findings.map((f) => f.title)).toEqual(
      fullResult.findings.map((f) => f.title),
    );
    expect(omittedResult.rejectionCounters.unsupportedEvidence).toBe(6);
  });

  it('rejects inline findings tied to ambiguous diff provenance while keeping unrelated verified expressions eligible (Milestone 5.1.5)', () => {
    const fillerCount = 300;
    const g1Del = Array.from(
      { length: fillerCount },
      (_, i) => `const oldVar${String(i)} = oldFn${String(i)}(x, y);`,
    );
    const g1Add = [
      ...Array.from(
        { length: fillerCount },
        (_, i) => `const newVar${String(i)} = newFn${String(i)}(p, q);`,
      ),
      'eval(unverifiedInHugeGroup);',
    ];
    const ctx = ['// separator A', '// separator B'];
    const g2Del = ['const safe = true;'];
    const g2Add = ['eval(verifiedNewSink);'];
    const g2Line = g1Add.length + ctx.length + 1;

    const patch = [
      `@@ -1,${String(g1Del.length + ctx.length + g2Del.length)} +1,${String(g1Add.length + ctx.length + g2Add.length)} @@`,
      ...g1Del.map((l) => `-${l}`),
      ...g1Add.map((l) => `+${l}`),
      ...ctx.map((l) => ` ${l}`),
      ...g2Del.map((l) => `-${l}`),
      ...g2Add.map((l) => `+${l}`),
    ].join('\n');
    const source = [...g1Add, ...ctx, ...g2Add].join('\n');
    const parsedDiff = parseUnifiedDiff({
      filePath: 'src/ambiguity-gate.ts',
      status: 'modified',
      patch,
    });
    expect(parsedDiff.parseStatus).toBe('parsed');

    const fullFile: SelectedReviewFile = {
      filePath: 'src/ambiguity-gate.ts',
      priorityCategory: 'production',
      changedFile: {
        filePath: 'src/ambiguity-gate.ts',
        previousFilename: null,
        status: 'modified',
        additions: g1Add.length + g2Add.length,
        deletions: g1Del.length + g2Del.length,
        changes: g1Add.length + g2Add.length + g1Del.length + g2Del.length,
        patch,
        patchBytes: Buffer.byteLength(patch, 'utf8'),
        patchTruncatedByGitHub: false,
      },
      parsedDiff,
      contextContent: source,
      contextBytes: Buffer.byteLength(source, 'utf8'),
      contextTruncated: false,
      totalBytesForFile: Buffer.byteLength(source, 'utf8') + Buffer.byteLength(patch, 'utf8'),
      estimatedAiTokens: 2000,
    };

    const candidates = [
      // Ambiguous group line -> must be rejected
      {
        title: 'Unverified eval in ambiguous group',
        category: 'security' as const,
        severity: 'critical' as const,
        confidence: 'high' as const,
        description: 'Calls eval(unverifiedInHugeGroup) inside oversized rewritten block.',
        recommendation: 'Remove eval().',
        filePath: 'src/ambiguity-gate.ts',
        line: g1Add.length,
        endLine: g1Add.length,
        evidence: 'eval(unverifiedInHugeGroup);',
      },
      // Separate verified group line -> must be retained
      {
        title: 'Verified eval in independent group',
        category: 'security' as const,
        severity: 'critical' as const,
        confidence: 'high' as const,
        description: 'Calls eval(verifiedNewSink) in isolated verified replacement block.',
        recommendation: 'Remove eval().',
        filePath: 'src/ambiguity-gate.ts',
        line: g2Line,
        endLine: g2Line,
        evidence: 'eval(verifiedNewSink);',
      },
    ];

    const resFull = validateAiFindings({
      candidates,
      selectedFiles: [fullFile],
      redactedSourceByPath: new Map([[fullFile.filePath, source]]),
    });
    expect(resFull.findings.map((f) => f.title)).toEqual(['Verified eval in independent group']);
    expect(resFull.rejectionCounters.unsupportedEvidence).toBe(1);

    const resOmitted = validateAiFindings({
      candidates,
      selectedFiles: [
        { ...fullFile, contextContent: null, contextBytes: 0, contextTruncated: true },
      ],
      redactedSourceByPath: new Map(),
    });
    expect(resOmitted.findings.map((f) => f.title)).toEqual(['Verified eval in independent group']);
    expect(resOmitted.rejectionCounters.unsupportedEvidence).toBe(1);
  });

  it('Milestone 5.1.6: rejects exact-but-ambiguous provenance, enforces eval first-arg-only, and blocks unrelated identifiers on reordered hunks', () => {
    const patch = [
      '@@ -1,3 +1,4 @@',
      '-eval(userInput, oldMeta);',
      '-eval(otherInput, oldOther);',
      '-db.query("SELECT * FROM accounts");',
      '+eval(otherInput, newOther);',
      '+eval(userInput, newMeta);',
      '+db.query("SELECT * FROM accounts"), extraTag;',
      '+eval(freshSink);',
    ].join('\n');
    const source = [
      'eval(otherInput, newOther);',
      'eval(userInput, newMeta);',
      'db.query("SELECT * FROM accounts"), extraTag;',
      'eval(freshSink);',
    ].join('\n');
    const parsedDiff = parseUnifiedDiff({
      filePath: 'src/m516-validator.ts',
      status: 'modified',
      patch,
    });
    expect(parsedDiff.parseStatus).toBe('parsed');

    const file: SelectedReviewFile = {
      filePath: 'src/m516-validator.ts',
      priorityCategory: 'production',
      changedFile: {
        filePath: 'src/m516-validator.ts',
        previousFilename: null,
        status: 'modified',
        additions: 4,
        deletions: 3,
        changes: 7,
        patch,
        patchBytes: Buffer.byteLength(patch, 'utf8'),
        patchTruncatedByGitHub: false,
      },
      parsedDiff,
      contextContent: source,
      contextBytes: Buffer.byteLength(source, 'utf8'),
      contextTruncated: false,
      totalBytesForFile: Buffer.byteLength(source, 'utf8') + Buffer.byteLength(patch, 'utf8'),
      estimatedAiTokens: 500,
    };

    const candidates = [
      {
        title: 'Ambiguous reordered eval(otherInput)',
        category: 'security' as const,
        severity: 'critical' as const,
        confidence: 'high' as const,
        description: 'Calls eval(otherInput, newOther) citing newOther.',
        recommendation: 'Remove eval().',
        filePath: 'src/m516-validator.ts',
        line: 1,
        endLine: 1,
        evidence: 'eval(otherInput, newOther);',
      },
      {
        title: 'Ambiguous reordered eval(userInput)',
        category: 'security' as const,
        severity: 'critical' as const,
        confidence: 'high' as const,
        description: 'Calls eval(userInput, newMeta) citing newMeta.',
        recommendation: 'Remove eval().',
        filePath: 'src/m516-validator.ts',
        line: 2,
        endLine: 2,
        evidence: 'eval(userInput, newMeta);',
      },
      {
        title: 'Old SQL query with unrelated extraTag',
        category: 'security' as const,
        severity: 'high' as const,
        confidence: 'high' as const,
        description: 'SQL query near newly added extraTag.',
        recommendation: 'Use parameterized query.',
        filePath: 'src/m516-validator.ts',
        line: 3,
        endLine: 3,
        evidence: 'db.query("SELECT * FROM accounts"), extraTag;',
      },
      {
        title: 'Genuine freshSink eval',
        category: 'security' as const,
        severity: 'critical' as const,
        confidence: 'high' as const,
        description: 'Introduces eval(freshSink).',
        recommendation: 'Remove eval().',
        filePath: 'src/m516-validator.ts',
        line: 4,
        endLine: 4,
        evidence: 'eval(freshSink);',
      },
    ];

    const fullVal = validateAiFindings({
      candidates,
      selectedFiles: [file],
      redactedSourceByPath: new Map([[file.filePath, source]]),
    });
    expect(fullVal.findings.map((f) => f.title)).toEqual(['Genuine freshSink eval']);
    expect(fullVal.rejectionCounters.unsupportedEvidence).toBe(3);

    const omittedVal = validateAiFindings({
      candidates,
      selectedFiles: [{ ...file, contextContent: null, contextBytes: 0, contextTruncated: true }],
      redactedSourceByPath: new Map(),
    });
    expect(omittedVal.findings.map((f) => f.title)).toEqual(['Genuine freshSink eval']);
    expect(omittedVal.rejectionCounters.unsupportedEvidence).toBe(3);
  });

  it('Milestone 5.1.7: rejects duplicate-boundary ambiguous expressions, preserves direct eval first-arg-only, and retains independent new sinks', () => {
    const patch = [
      '@@ -1,1 +1,1 @@',
      '-eval(dupTok, v1);',
      '+eval(dupTok, v2); eval(dupTok, v1); eval(freshUniqueSink);',
    ].join('\n');
    const source = 'eval(dupTok, v2); eval(dupTok, v1); eval(freshUniqueSink);';
    const parsedDiff = parseUnifiedDiff({
      filePath: 'src/m517-validator.ts',
      status: 'modified',
      patch,
    });
    expect(parsedDiff.parseStatus).toBe('parsed');
    const prov = buildParsedDiffSyntaxProvenance(parsedDiff);
    const ambKeys = (prov.ambiguousSpansByLine.get(1) ?? []).map((s) => s.semanticKey);
    const introKeys = (prov.introducedSpansByLine.get(1) ?? []).map((s) => s.semanticKey);
    // Ambiguous `dupTok` cannot become an introduced span
    expect(ambKeys.some((k) => k.includes('dupTok'))).toBe(true);
    expect(introKeys.some((k) => k.includes('dupTok'))).toBe(false);
    expect(introKeys.some((k) => k.includes('freshUniqueSink'))).toBe(true);

    const file: SelectedReviewFile = {
      filePath: 'src/m517-validator.ts',
      priorityCategory: 'production',
      changedFile: {
        filePath: 'src/m517-validator.ts',
        previousFilename: null,
        status: 'modified',
        additions: 1,
        deletions: 1,
        changes: 2,
        patch,
        patchBytes: Buffer.byteLength(patch, 'utf8'),
        patchTruncatedByGitHub: false,
      },
      parsedDiff,
      contextContent: source,
      contextBytes: Buffer.byteLength(source, 'utf8'),
      contextTruncated: false,
      totalBytesForFile: Buffer.byteLength(source, 'utf8') + Buffer.byteLength(patch, 'utf8'),
      estimatedAiTokens: 300,
    };

    const candidates = [
      {
        title: 'Ambiguous eval(dupTok, v2)',
        category: 'security' as const,
        severity: 'critical' as const,
        confidence: 'high' as const,
        description: 'Calls eval(dupTok, v2) with modified ignored arg v2.',
        recommendation: 'Remove eval().',
        filePath: 'src/m517-validator.ts',
        line: 1,
        endLine: 1,
        evidence: 'eval(dupTok, v2);',
      },
      {
        title: 'Ambiguous eval(dupTok, v1)',
        category: 'security' as const,
        severity: 'critical' as const,
        confidence: 'high' as const,
        description: 'Calls eval(dupTok, v1).',
        recommendation: 'Remove eval().',
        filePath: 'src/m517-validator.ts',
        line: 1,
        endLine: 1,
        evidence: 'eval(dupTok, v1);',
      },
      {
        title: 'Verified eval(freshUniqueSink)',
        category: 'security' as const,
        severity: 'critical' as const,
        confidence: 'high' as const,
        description: 'Introduces eval(freshUniqueSink).',
        recommendation: 'Remove eval().',
        filePath: 'src/m517-validator.ts',
        line: 1,
        endLine: 1,
        evidence: 'eval(freshUniqueSink);',
      },
    ];

    const fullVal = validateAiFindings({
      candidates,
      selectedFiles: [file],
      redactedSourceByPath: new Map([[file.filePath, source]]),
    });
    expect(fullVal.findings.map((f) => f.title)).toEqual(['Verified eval(freshUniqueSink)']);
    expect(fullVal.rejectionCounters.unsupportedEvidence).toBe(2);

    const omittedVal = validateAiFindings({
      candidates,
      selectedFiles: [{ ...file, contextContent: null, contextBytes: 0, contextTruncated: true }],
      redactedSourceByPath: new Map(),
    });
    expect(omittedVal.findings.map((f) => f.title)).toEqual(['Verified eval(freshUniqueSink)']);
    expect(omittedVal.rejectionCounters.unsupportedEvidence).toBe(2);
  });
});
