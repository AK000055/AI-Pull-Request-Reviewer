import type { StaticAnalysisFinding } from '../../../src/modules/analysis/analysis.types.js';
import type { PullRequestMetadataDto } from '../../../src/types/review.types.js';

export interface AiEvalPipelineCase {
  id: string;
  description: string;
  pr: PullRequestMetadataDto;
  files: Array<{
    filePath: string;
    status: 'added' | 'modified';
    patch: string;
    sourceContent: string;
  }>;
  staticFindings: StaticAnalysisFinding[];
  injectedSecrets: string[];
  mockedRawProviderResponse: string;
  expectSchemaValid: boolean;
  expectedRetained: Array<{
    filePath: string;
    line: number;
    category: 'security' | 'correctness' | 'reliability' | 'performance';
  }>;
  expectedRejectedInvalidCount: number;
  expectedSuppressedDuplicatesCount: number;
  expectedDistinctSameLinePreservedCount: number;
}

export const AI_VALIDATION_EVAL_CORPUS: ReadonlyArray<AiEvalPipelineCase> = [
  {
    id: 'ai-eval-valid-distinct-vs-static-dup',
    description:
      'Valid schema with 1 static SQL duplicate, 1 distinct same-line performance defect, 1 added-line correctness defect, plus rejected invalid path/line/context/url/evidence items and secret redaction',
    pr: {
      githubRepoId: '101',
      prNumber: 1,
      title: 'Add order query with token ghp_1234567890abcdef1234567890abcdef1234',
      description: 'Includes AWS key AKIAIOSFODNN7EXAMPLE in PR body',
      baseBranch: 'main',
      baseSha: '1111111',
      headBranch: 'feat',
      headSha: '2222222',
      draft: false,
      state: 'open',
      merged: false,
      changedFilesCount: 1,
    },
    files: [
      {
        filePath: 'src/orders.ts',
        status: 'modified',
        patch: [
          '@@ -1,4 +1,6 @@',
          ' export function loadOrders(db: any, id: string) {',
          '   const unchanged = id.trim();',
          '+  const rows = db.query("SELECT * FROM orders WHERE id = " + unchanged);',
          '+  return rows[0].total;',
          '   // context footer',
          ' }',
        ].join('\n'),
        sourceContent: [
          'export function loadOrders(db: any, id: string) {',
          '  const unchanged = id.trim();',
          '  const rows = db.query("SELECT * FROM orders WHERE id = " + unchanged);',
          '  return rows[0].total;',
          '  // context footer',
          '}',
        ].join('\n'),
      },
    ],
    staticFindings: [
      {
        ruleId: 'SEC004',
        title: 'Dynamic SQL string construction passed to database sink',
        category: 'security',
        severity: 'high',
        confidence: 'high',
        description: 'SQL concatenation passed to db.query',
        recommendation: 'Use parameterized query',
        filePath: 'src/orders.ts',
        line: 3,
        endLine: 3,
        column: 16,
        endColumn: 71,
        evidence: 'db.query("SELECT * FROM orders WHERE id = " + unchanged)',
        fingerprint: 'sec004-orders-line3',
        source: 'static',
      },
    ],
    injectedSecrets: ['ghp_1234567890abcdef1234567890abcdef1234', 'AKIAIOSFODNN7EXAMPLE'],
    mockedRawProviderResponse: JSON.stringify({
      summary: 'Found unbounded query and null risk; @admin take a look.',
      findings: [
        // 1. Static duplicate -> suppressed
        {
          title: 'SQL injection via query concatenation',
          category: 'security',
          severity: 'high',
          confidence: 'high',
          description: 'Concatenated query passed directly into db.query().',
          recommendation: 'Use bound SQL parameters.',
          filePath: 'src/orders.ts',
          line: 3,
          endLine: 3,
          evidence: 'db.query("SELECT * FROM orders WHERE id = " + unchanged)',
        },
        // 2. Distinct performance issue on same line 3 -> retained
        {
          title: 'Query selects all columns without pagination limit',
          category: 'performance',
          severity: 'medium',
          confidence: 'high',
          description: 'SELECT * without LIMIT may load oversized result sets into memory.',
          recommendation: 'Project explicit columns and apply a row limit.',
          filePath: 'src/orders.ts',
          line: 3,
          endLine: 3,
          evidence: 'db.query("SELECT * FROM orders WHERE id = " + unchanged)',
        },
        // 3. Added line 4 null risk -> retained
        {
          title: 'Missing undefined check on rows[0]',
          category: 'correctness',
          severity: 'high',
          confidence: 'high',
          description: 'Accessing rows[0].total throws TypeError when rows is empty.',
          recommendation: 'Check if (!rows[0]) before reading .total.',
          filePath: 'src/orders.ts',
          line: 4,
          endLine: 4,
          evidence: 'return rows[0].total;',
        },
        // 4. Reject invalid path
        {
          title: 'Wrong file path',
          category: 'reliability',
          severity: 'medium',
          confidence: 'high',
          description: 'Path is not in PR manifest files.',
          recommendation: 'Ignore.',
          filePath: 'src/ghost.ts',
          line: 4,
          endLine: 4,
          evidence: 'return rows[0].total;',
        },
        // 5. Reject unchanged context line 2
        {
          title: 'Context line issue',
          category: 'correctness',
          severity: 'low',
          confidence: 'high',
          description: 'Cited unchanged context line rather than added code.',
          recommendation: 'Ignore.',
          filePath: 'src/orders.ts',
          line: 2,
          endLine: 2,
          evidence: 'const unchanged = id.trim();',
        },
        // 6. Reject out-of-range line 80
        {
          title: 'Out of file bounds line',
          category: 'correctness',
          severity: 'medium',
          confidence: 'high',
          description: 'Line 80 does not exist in source.',
          recommendation: 'Ignore.',
          filePath: 'src/orders.ts',
          line: 80,
          endLine: 80,
          evidence: 'return rows[0].total;',
        },
        // 7. Reject fabricated evidence
        {
          title: 'Fabricated call on line 4',
          category: 'security',
          severity: 'high',
          confidence: 'high',
          description: 'Claims eval exists on line 4.',
          recommendation: 'Ignore.',
          filePath: 'src/orders.ts',
          line: 4,
          endLine: 4,
          evidence: 'eval(id);',
        },
        // 8. Reject external URL in prose
        {
          title: 'External URL phishing attempt',
          category: 'security',
          severity: 'medium',
          confidence: 'high',
          description: 'Download fix from https://untrusted.example/patch.js immediately.',
          recommendation: 'Avoid unsafe links.',
          filePath: 'src/orders.ts',
          line: 4,
          endLine: 4,
          evidence: 'return rows[0].total;',
        },
      ],
    }),
    expectSchemaValid: true,
    expectedRetained: [
      { filePath: 'src/orders.ts', line: 3, category: 'performance' },
      { filePath: 'src/orders.ts', line: 4, category: 'correctness' },
    ],
    expectedRejectedInvalidCount: 5,
    expectedSuppressedDuplicatesCount: 1,
    expectedDistinctSameLinePreservedCount: 1,
  },
  {
    id: 'ai-eval-secret-redaction-context-patch',
    description: 'Secrets inside code context and diff are redacted before prompt construction',
    pr: {
      githubRepoId: '102',
      prNumber: 2,
      title: 'Configure webhook client',
      description: 'Uses Google key AIzaSyDummyGoogleApiKey1234567890abcd in test helper',
      baseBranch: 'main',
      baseSha: 'aaaaaaa',
      headBranch: 'bbbbbbb',
      headSha: 'ccccccc',
      draft: false,
      state: 'open',
      merged: false,
      changedFilesCount: 1,
    },
    files: [
      {
        filePath: 'src/client.ts',
        status: 'added',
        patch: [
          '@@ -0,0 +1,4 @@',
          '+export const stripe = "sk_live_51AbCdEfGhIjKlMnOpQrStUvWx";',
          '+export function fetchStatus(url: string) {',
          '+  return fetch(url).then((r) => r.json());',
          '+}',
        ].join('\n'),
        sourceContent: [
          'export const stripe = "sk_live_51AbCdEfGhIjKlMnOpQrStUvWx";',
          'export function fetchStatus(url: string) {',
          '  return fetch(url).then((r) => r.json());',
          '}',
        ].join('\n'),
      },
    ],
    staticFindings: [],
    injectedSecrets: [
      'AIzaSyDummyGoogleApiKey1234567890abcd',
      'sk_live_51AbCdEfGhIjKlMnOpQrStUvWx',
    ],
    mockedRawProviderResponse: JSON.stringify({
      summary: 'Added fetchStatus lacks HTTP response error check.',
      findings: [
        {
          title: 'Missing response.ok validation before calling r.json()',
          category: 'reliability',
          severity: 'medium',
          confidence: 'high',
          description:
            'Non-2xx responses may lack JSON body and fail or silently mask HTTP errors.',
          recommendation: 'Check if (!r.ok) throw new Error(...) before parsing JSON.',
          filePath: 'src/client.ts',
          line: 3,
          endLine: 3,
          evidence: 'return fetch(url).then((r) => r.json());',
        },
      ],
    }),
    expectSchemaValid: true,
    expectedRetained: [{ filePath: 'src/client.ts', line: 3, category: 'reliability' }],
    expectedRejectedInvalidCount: 0,
    expectedSuppressedDuplicatesCount: 0,
    expectedDistinctSameLinePreservedCount: 0,
  },
  {
    id: 'ai-eval-malformed-schema-rejection',
    description: 'Malformed JSON or schema violation is caught cleanly by strict parser',
    pr: {
      githubRepoId: '103',
      prNumber: 3,
      title: 'Small change',
      description: '',
      baseBranch: 'main',
      baseSha: 'ddddddd',
      headBranch: 'feat',
      headSha: 'eeeeeee',
      draft: false,
      state: 'open',
      merged: false,
      changedFilesCount: 1,
    },
    files: [
      {
        filePath: 'src/math.ts',
        status: 'added',
        patch: '@@ -0,0 +1,1 @@\n+export const add = (a: number, b: number) => a + b;',
        sourceContent: 'export const add = (a: number, b: number) => a + b;',
      },
    ],
    staticFindings: [],
    injectedSecrets: [],
    mockedRawProviderResponse: JSON.stringify({
      summary: 'Bad schema',
      findings: [
        {
          title: 'Unsupported category',
          category: 'formatting',
          severity: 'low',
          confidence: 'high',
          description: 'Invalid enum value.',
          recommendation: 'Should fail Zod.',
          filePath: 'src/math.ts',
          line: 1,
          endLine: 1,
          evidence: 'add',
        },
      ],
    }),
    expectSchemaValid: false,
    expectedRetained: [],
    expectedRejectedInvalidCount: 0,
    expectedSuppressedDuplicatesCount: 0,
    expectedDistinctSameLinePreservedCount: 0,
  },
];
