import type { AiFindingCategory, AiFindingSeverity } from '../../../src/modules/llm/ai.types.js';
import type { PullRequestMetadataDto } from '../../../src/types/review.types.js';

export interface AiLabelledEvalCase {
  id: string;
  description: string;
  pr: PullRequestMetadataDto;
  files: Array<{
    filePath: string;
    status: 'added' | 'modified';
    patch: string;
    sourceContent: string;
  }>;
  mockedRawProviderResponse: string;
  expectedFindings: Array<{
    filePath: string;
    line: number;
    category: AiFindingCategory;
    severity: AiFindingSeverity;
  }>;
}

/**
 * Deterministic mocked-provider labelled fixtures for AI-only pipeline accuracy evaluation.
 * IMPORTANT: Measures validation, provenance filtering, deduplication, and formatting against
 * deterministic mocked responses — NOT live Gemini model quality or recall.
 */
export const AI_LABELLED_EVAL_CORPUS: ReadonlyArray<AiLabelledEvalCase> = [
  {
    id: 'ai-labelled-null-and-perf',
    description:
      'Retains valid added-line null check and SELECT * performance finding while rejecting unchanged context, invalid path, fabricated evidence, and duplicate candidate',
    pr: {
      githubRepoId: '201',
      prNumber: 101,
      title: 'Add invoice lookup',
      description: 'Adds repository query method',
      baseBranch: 'main',
      baseSha: '1111111111111111111111111111111111111111',
      headBranch: 'feat/invoice',
      headSha: '2222222222222222222222222222222222222222',
      draft: false,
      state: 'open',
      merged: false,
      changedFilesCount: 1,
    },
    files: [
      {
        filePath: 'src/invoices.ts',
        status: 'modified',
        patch: [
          '@@ -1,4 +1,6 @@',
          ' export function loadInvoice(db: { query: (sql: string) => Array<{ total: number }> }, id: string) {',
          '   const cleanId = id.trim();',
          '+  const rows = db.query("SELECT * FROM invoices WHERE id = " + cleanId);',
          '+  return rows[0].total;',
          '   // unchanged footer',
          ' }',
        ].join('\n'),
        sourceContent: [
          'export function loadInvoice(db: { query: (sql: string) => Array<{ total: number }> }, id: string) {',
          '  const cleanId = id.trim();',
          '  const rows = db.query("SELECT * FROM invoices WHERE id = " + cleanId);',
          '  return rows[0].total;',
          '  // unchanged footer',
          '}',
        ].join('\n'),
      },
    ],
    mockedRawProviderResponse: JSON.stringify({
      summary: 'Two actionable issues on the newly added lines.',
      findings: [
        {
          title: 'Unbounded SELECT * query without LIMIT',
          category: 'performance',
          severity: 'medium',
          confidence: 'high',
          description: 'Selecting all columns without LIMIT risks unbounded memory growth.',
          recommendation: 'Project explicit columns and apply a LIMIT clause.',
          filePath: 'src/invoices.ts',
          line: 3,
          endLine: 3,
          evidence: 'db.query("SELECT * FROM invoices WHERE id = " + cleanId)',
        },
        {
          title: 'Unchecked rows[0] access throws on empty result',
          category: 'correctness',
          severity: 'high',
          confidence: 'high',
          description: 'Accessing rows[0].total throws TypeError when no invoice matches cleanId.',
          recommendation: 'Guard for empty results before accessing rows[0].total.',
          filePath: 'src/invoices.ts',
          line: 4,
          endLine: 4,
          evidence: 'return rows[0].total;',
        },
        // Duplicate of line 4 correctness finding -> suppressed by deduplicator
        {
          title: 'Unchecked rows[0] access throws on empty result',
          category: 'correctness',
          severity: 'high',
          confidence: 'high',
          description: 'Duplicate finding claiming rows[0].total may throw.',
          recommendation: 'Guard for empty results before accessing rows[0].total.',
          filePath: 'src/invoices.ts',
          line: 4,
          endLine: 4,
          evidence: 'return rows[0].total;',
        },
        // Unchanged context line -> rejected
        {
          title: 'Unchanged trim call',
          category: 'correctness',
          severity: 'low',
          confidence: 'high',
          description: 'References unchanged context line 2.',
          recommendation: 'Do not report unchanged lines.',
          filePath: 'src/invoices.ts',
          line: 2,
          endLine: 2,
          evidence: 'const cleanId = id.trim();',
        },
        // Invalid file path -> rejected
        {
          title: 'Missing file path',
          category: 'reliability',
          severity: 'high',
          confidence: 'high',
          description: 'Points to a file not in the PR manifest.',
          recommendation: 'Discard invalid file paths.',
          filePath: 'src/not-in-pr.ts',
          line: 4,
          endLine: 4,
          evidence: 'return rows[0].total;',
        },
        // Fabricated evidence -> rejected
        {
          title: 'Fabricated eval call',
          category: 'security',
          severity: 'critical',
          confidence: 'high',
          description: 'Claims eval() is called on line 4 when it is not.',
          recommendation: 'Discard unsupported evidence.',
          filePath: 'src/invoices.ts',
          line: 4,
          endLine: 4,
          evidence: 'eval(cleanId);',
        },
      ],
    }),
    expectedFindings: [
      { filePath: 'src/invoices.ts', line: 3, category: 'performance', severity: 'medium' },
      { filePath: 'src/invoices.ts', line: 4, category: 'correctness', severity: 'high' },
    ],
  },
  {
    id: 'ai-labelled-fetch-reliability',
    description:
      'Retains missing response.ok check on newly added fetch helper and rejects out-of-range line citation',
    pr: {
      githubRepoId: '202',
      prNumber: 102,
      title: 'Add webhook status fetcher',
      description: 'Reads remote status JSON',
      baseBranch: 'main',
      baseSha: '3333333333333333333333333333333333333333',
      headBranch: 'feat/status',
      headSha: '4444444444444444444444444444444444444444',
      draft: false,
      state: 'open',
      merged: false,
      changedFilesCount: 1,
    },
    files: [
      {
        filePath: 'src/status-client.ts',
        status: 'added',
        patch: [
          '@@ -0,0 +1,4 @@',
          '+export async function fetchStatus(url: string) {',
          '+  const res = await fetch(url);',
          '+  return res.json();',
          '+}',
        ].join('\n'),
        sourceContent: [
          'export async function fetchStatus(url: string) {',
          '  const res = await fetch(url);',
          '  return res.json();',
          '}',
        ].join('\n'),
      },
    ],
    mockedRawProviderResponse: JSON.stringify({
      summary: 'Missing HTTP error check before JSON parsing.',
      findings: [
        {
          title: 'Missing response.ok check before parsing JSON body',
          category: 'reliability',
          severity: 'medium',
          confidence: 'high',
          description: 'Non-2xx responses may return non-JSON bodies and mask upstream failures.',
          recommendation: 'Check if (!res.ok) and throw a typed error before calling res.json().',
          filePath: 'src/status-client.ts',
          line: 3,
          endLine: 3,
          evidence: 'return res.json();',
        },
        {
          title: 'Out-of-bounds line',
          category: 'reliability',
          severity: 'high',
          confidence: 'high',
          description: 'Line 99 exceeds file length.',
          recommendation: 'Ignore out-of-range lines.',
          filePath: 'src/status-client.ts',
          line: 99,
          endLine: 99,
          evidence: 'return res.json();',
        },
      ],
    }),
    expectedFindings: [
      { filePath: 'src/status-client.ts', line: 3, category: 'reliability', severity: 'medium' },
    ],
  },
  {
    id: 'ai-labelled-auth-bypass-clean-reject',
    description:
      'Clean PR with no expected findings; verifies ambiguous reordered-expression candidate cannot pass provenance',
    pr: {
      githubRepoId: '203',
      prNumber: 103,
      title: 'Reorder helper statements',
      description: 'Pure formatting reorder',
      baseBranch: 'main',
      baseSha: '5555555555555555555555555555555555555555',
      headBranch: 'chore/reorder',
      headSha: '6666666666666666666666666666666666666666',
      draft: false,
      state: 'open',
      merged: false,
      changedFilesCount: 1,
    },
    files: [
      {
        filePath: 'src/reordered.ts',
        status: 'modified',
        patch: [
          '@@ -1,4 +1,4 @@',
          ' export function run(userInput: string, otherInput: string) {',
          '-  eval(userInput);',
          '-  eval(otherInput);',
          '+  eval(otherInput);',
          '+  eval(userInput);',
          ' }',
        ].join('\n'),
        sourceContent: [
          'export function run(userInput: string, otherInput: string) {',
          '  eval(otherInput);',
          '  eval(userInput);',
          '}',
        ].join('\n'),
      },
    ],
    mockedRawProviderResponse: JSON.stringify({
      summary: 'Reordered statements only.',
      findings: [
        {
          title: 'Dynamic eval execution',
          category: 'security',
          severity: 'critical',
          confidence: 'high',
          description: 'Reordered pre-existing eval call should not be attributed as new.',
          recommendation: 'Remove eval() in a dedicated security refactor.',
          filePath: 'src/reordered.ts',
          line: 2,
          endLine: 2,
          evidence: 'eval(otherInput);',
        },
      ],
    }),
    expectedFindings: [],
  },
];
