import type { AiFindingCategory, AiFindingSeverity } from '../../../src/modules/llm/ai.types.js';
import type { PullRequestMetadataDto } from '../../../src/types/review.types.js';

export type CombinedAiMode = 'success' | 'provider_failure' | 'disabled';

export interface CombinedExpectedFinding {
  source: 'STATIC' | 'AI';
  filePath: string;
  line: number;
  category: AiFindingCategory;
  severity: AiFindingSeverity;
  provenanceStatus?: 'introduced' | 'modified_or_relocated' | 'uncertain';
}

export interface CombinedEvalCase {
  id: string;
  description: string;
  pr: PullRequestMetadataDto;
  files: Array<{
    filePath: string;
    status: 'added' | 'modified';
    patch: string;
    sourceContent: string;
  }>;
  aiMode: CombinedAiMode;
  mockedRawProviderResponse?: string;
  expectedFindings: CombinedExpectedFinding[];
}

export const COMBINED_EVAL_CORPUS: ReadonlyArray<CombinedEvalCase> = [
  {
    id: 'combined-dedup-same-line-and-rejections',
    description:
      'Duplicate static SEC004 and AI SQL finding deduplicate; distinct same-line AI performance finding is preserved; unchanged context and invalid locations are rejected; source and severity attribution remain intact',
    pr: {
      githubRepoId: '301',
      prNumber: 201,
      title: 'Add report query',
      description: 'Adds report query helper',
      baseBranch: 'main',
      baseSha: '1111111111111111111111111111111111111111',
      headBranch: 'feat/report',
      headSha: '2222222222222222222222222222222222222222',
      draft: false,
      state: 'open',
      merged: false,
      changedFilesCount: 1,
    },
    files: [
      {
        filePath: 'src/reports.ts',
        status: 'modified',
        patch: [
          '@@ -1,4 +1,6 @@',
          ' export function loadReport(db: { query: (sql: string) => Array<{ total: number }> }, id: string) {',
          '   const trimmed = id.trim();',
          '+  const rows = db.query("SELECT * FROM reports WHERE id = " + trimmed);',
          '+  return rows[0].total;',
          '   // context end',
          ' }',
        ].join('\n'),
        sourceContent: [
          'export function loadReport(db: { query: (sql: string) => Array<{ total: number }> }, id: string) {',
          '  const trimmed = id.trim();',
          '  const rows = db.query("SELECT * FROM reports WHERE id = " + trimmed);',
          '  return rows[0].total;',
          '  // context end',
          '}',
        ].join('\n'),
      },
    ],
    aiMode: 'success',
    mockedRawProviderResponse: JSON.stringify({
      summary: 'SQL injection duplicate, performance issue, null risk, plus invalid items.',
      findings: [
        // Duplicate of static SEC004 -> suppressed
        {
          title: 'SQL injection via string concatenation',
          category: 'security',
          severity: 'high',
          confidence: 'high',
          description: 'Concatenated SQL query passed to db.query().',
          recommendation: 'Use bound parameters instead of string concatenation.',
          filePath: 'src/reports.ts',
          line: 3,
          endLine: 3,
          evidence: 'db.query("SELECT * FROM reports WHERE id = " + trimmed)',
        },
        // Distinct same-line AI performance finding -> preserved alongside static SEC004
        {
          title: 'Unbounded SELECT * query without pagination limit',
          category: 'performance',
          severity: 'medium',
          confidence: 'high',
          description: 'Selecting all columns without LIMIT may load oversized result sets.',
          recommendation: 'Select explicit columns and apply a LIMIT clause.',
          filePath: 'src/reports.ts',
          line: 3,
          endLine: 3,
          evidence: 'db.query("SELECT * FROM reports WHERE id = " + trimmed)',
        },
        // Distinct added-line AI correctness finding -> preserved
        {
          title: 'Missing undefined check on rows[0]',
          category: 'correctness',
          severity: 'high',
          confidence: 'high',
          description: 'Reading rows[0].total throws TypeError when no rows are returned.',
          recommendation: 'Guard for empty result sets before reading rows[0].total.',
          filePath: 'src/reports.ts',
          line: 4,
          endLine: 4,
          evidence: 'return rows[0].total;',
        },
        // Unchanged context line -> rejected
        {
          title: 'Unchanged trim statement',
          category: 'correctness',
          severity: 'low',
          confidence: 'high',
          description: 'Targets unchanged line 2 outside the diff additions.',
          recommendation: 'Do not comment on unchanged code.',
          filePath: 'src/reports.ts',
          line: 2,
          endLine: 2,
          evidence: 'const trimmed = id.trim();',
        },
        // Invalid path -> rejected
        {
          title: 'Non-existent PR file',
          category: 'reliability',
          severity: 'high',
          confidence: 'high',
          description: 'File path is absent from the PR manifest.',
          recommendation: 'Reject unmanifested paths.',
          filePath: 'src/missing.ts',
          line: 4,
          endLine: 4,
          evidence: 'return rows[0].total;',
        },
      ],
    }),
    expectedFindings: [
      {
        source: 'STATIC',
        filePath: 'src/reports.ts',
        line: 3,
        category: 'security',
        severity: 'high',
      },
      {
        source: 'AI',
        filePath: 'src/reports.ts',
        line: 3,
        category: 'performance',
        severity: 'medium',
      },
      {
        source: 'AI',
        filePath: 'src/reports.ts',
        line: 4,
        category: 'correctness',
        severity: 'high',
      },
    ],
  },
  {
    id: 'combined-ambiguous-reordered-provenance',
    description:
      'Reordered unchanged eval statements are rejected by AI diff-syntax-provenance (zero AI findings); Tier-1 static shares src/utils/diff-syntax-provenance.ts and classifies both SEC002 lines as modified_or_relocated (not newly introduced)',
    pr: {
      githubRepoId: '302',
      prNumber: 202,
      title: 'Reorder eval statements',
      description: 'Pure statement reorder',
      baseBranch: 'main',
      baseSha: '3333333333333333333333333333333333333333',
      headBranch: 'chore/reorder',
      headSha: '4444444444444444444444444444444444444444',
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
    aiMode: 'success',
    mockedRawProviderResponse: JSON.stringify({
      summary: 'No new vulnerabilities; statements only reordered.',
      findings: [
        {
          title: 'Dynamic eval execution on reordered line',
          category: 'security',
          severity: 'critical',
          confidence: 'high',
          description: 'Moved eval statement should fail ambiguous provenance check.',
          recommendation: 'Remove eval in a separate security change.',
          filePath: 'src/reordered.ts',
          line: 2,
          endLine: 2,
          evidence: 'eval(otherInput);',
        },
      ],
    }),
    // Static analysis shares src/utils/diff-syntax-provenance.ts (M7.1) to distinguish moved code
    // (`modified_or_relocated`) from newly introduced risk (`introduced`) and ambiguous (`uncertain`).
    expectedFindings: [
      {
        source: 'STATIC',
        filePath: 'src/reordered.ts',
        line: 2,
        category: 'security',
        severity: 'high',
        provenanceStatus: 'modified_or_relocated',
      },
      {
        source: 'STATIC',
        filePath: 'src/reordered.ts',
        line: 3,
        category: 'security',
        severity: 'high',
        provenanceStatus: 'modified_or_relocated',
      },
    ],
  },
  {
    id: 'combined-static-survives-ai-failure',
    description: 'Static SEC002 finding survives provider 503 failure intact',
    pr: {
      githubRepoId: '303',
      prNumber: 203,
      title: 'Add dynamic runner',
      description: 'Adds eval wrapper',
      baseBranch: 'main',
      baseSha: '5555555555555555555555555555555555555555',
      headBranch: 'feat/runner',
      headSha: '6666666666666666666666666666666666666666',
      draft: false,
      state: 'open',
      merged: false,
      changedFilesCount: 1,
    },
    files: [
      {
        filePath: 'src/runner.ts',
        status: 'added',
        patch: [
          '@@ -0,0 +1,3 @@',
          '+export function execute(code: string) {',
          '+  return eval(code);',
          '+}',
        ].join('\n'),
        sourceContent: [
          'export function execute(code: string) {',
          '  return eval(code);',
          '}',
        ].join('\n'),
      },
    ],
    aiMode: 'provider_failure',
    expectedFindings: [
      {
        source: 'STATIC',
        filePath: 'src/runner.ts',
        line: 2,
        category: 'security',
        severity: 'high',
      },
    ],
  },
  {
    id: 'combined-static-survives-ai-disabled',
    description: 'Static REL001 finding survives when AI_REVIEW_ENABLED=false',
    pr: {
      githubRepoId: '304',
      prNumber: 204,
      title: 'Add empty catch handler',
      description: 'Swallows error silently',
      baseBranch: 'main',
      baseSha: '7777777777777777777777777777777777777777',
      headBranch: 'feat/handler',
      headSha: '8888888888888888888888888888888888888888',
      draft: false,
      state: 'open',
      merged: false,
      changedFilesCount: 1,
    },
    files: [
      {
        filePath: 'src/handler.ts',
        status: 'added',
        patch: [
          '@@ -0,0 +1,6 @@',
          '+export function parseSafe(raw: string) {',
          '+  try {',
          '+    return JSON.parse(raw);',
          '+  } catch (err) {',
          '+  }',
          '+}',
        ].join('\n'),
        sourceContent: [
          'export function parseSafe(raw: string) {',
          '  try {',
          '    return JSON.parse(raw);',
          '  } catch (err) {',
          '  }',
          '}',
        ].join('\n'),
      },
    ],
    aiMode: 'disabled',
    expectedFindings: [
      {
        source: 'STATIC',
        filePath: 'src/handler.ts',
        line: 4,
        category: 'reliability',
        severity: 'medium',
      },
    ],
  },
];
