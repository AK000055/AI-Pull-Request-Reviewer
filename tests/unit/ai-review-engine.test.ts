import pino from 'pino';
import { describe, expect, it, vi } from 'vitest';
import { SUPPORTED_EVENT_TYPES } from '../../src/config/supported-events.js';
import { analyzeSelectedReviewFiles } from '../../src/modules/analysis/index.js';
import { GeminiAvailabilityService } from '../../src/modules/llm/gemini-availability.js';
import { GeminiProviderError } from '../../src/modules/llm/gemini.provider.js';
import type { LlmReviewProvider } from '../../src/modules/llm/llm-provider.interface.js';
import { AiReviewEngine } from '../../src/modules/reviews/ai-review-engine.js';
import { parseUnifiedDiff } from '../../src/modules/reviews/diff-parser.js';
import type { PullRequestMetadataDto, SelectedReviewFile } from '../../src/types/review.types.js';

const silentLogger = pino({ level: 'silent' });

function makeFixture(): {
  pr: PullRequestMetadataDto;
  files: SelectedReviewFile[];
} {
  const code = [
    'export function processUser(db: any, userId: string) {', // 1
    '  const rows = db.query("SELECT * FROM users WHERE id = " + userId);', // 2 (static SEC004 + AI perf issue)
    '  const first = rows[0];', // 3
    '  return first.name;', // 4 (AI deref null bug)
    '}', // 5
  ].join('\n');

  const patch = [
    '@@ -0,0 +1,5 @@',
    '+export function processUser(db: any, userId: string) {',
    '+  const rows = db.query("SELECT * FROM users WHERE id = " + userId);',
    '+  const first = rows[0];',
    '+  return first.name;',
    '+}',
  ].join('\n');

  const parsedDiff = parseUnifiedDiff({ filePath: 'src/users.ts', status: 'added', patch });
  return {
    pr: {
      githubRepoId: '500',
      prNumber: 9,
      title: 'Add processUser',
      description: 'Lookup user name',
      baseBranch: 'main',
      baseSha: 'aaaaaaa',
      headBranch: 'feat',
      headSha: 'bbbbbbb',
      draft: false,
      state: 'open',
      merged: false,
      changedFilesCount: 1,
    },
    files: [
      {
        filePath: 'src/users.ts',
        priorityCategory: 'production',
        changedFile: {
          filePath: 'src/users.ts',
          previousFilename: null,
          status: 'added',
          additions: 5,
          deletions: 0,
          changes: 5,
          patch,
          patchBytes: Buffer.byteLength(patch, 'utf8'),
          patchTruncatedByGitHub: false,
        },
        parsedDiff,
        contextContent: code,
        contextBytes: Buffer.byteLength(code, 'utf8'),
        contextTruncated: false,
        totalBytesForFile: Buffer.byteLength(code, 'utf8') + Buffer.byteLength(patch, 'utf8'),
        estimatedAiTokens: 120,
      },
    ],
  };
}

describe('Standalone AI Review Engine & Static-Only Fallback (Milestone 5)', () => {
  it('runs end-to-end mocked AI analysis, deduplicates against static findings, validates diff lines, and preserves SUPPORTED_EVENT_TYPES', async () => {
    const { pr, files } = makeFixture();
    const staticRes = analyzeSelectedReviewFiles(files);
    expect(staticRes.findings).toHaveLength(1);
    expect(staticRes.findings[0]?.ruleId).toBe('SEC004');

    const provider: LlmReviewProvider = {
      providerName: 'google-gemini',
      verifyModelAvailability: vi.fn().mockResolvedValue({
        available: true,
        provider: 'google-gemini',
        model: 'gemini-4-hydrogen',
        latencyMs: 5,
      }),
      generateStructuredReview: vi.fn().mockResolvedValue({
        provider: 'google-gemini',
        model: 'gemini-4-hydrogen',
        interactionStatus: 'completed',
        latencyMs: 25,
        tokenUsage: {
          inputTokens: 320,
          outputTokens: 90,
          thoughtTokens: 10,
          totalTokens: 420,
        },
        rawText: JSON.stringify({
          summary: 'Checked src/users.ts: null dereference found <script>safe</script>.',
          findings: [
            // Duplicate of static SEC004 -> suppressed
            {
              title: 'SQL injection via query string concatenation',
              category: 'security',
              severity: 'high',
              confidence: 'high',
              description: 'Dynamic SQL concatenation passed to db.query().',
              recommendation: 'Use parameterized query placeholders.',
              filePath: 'src/users.ts',
              line: 2,
              endLine: 2,
              evidence: 'db.query("SELECT * FROM users WHERE id = " + userId)',
            },
            // Genuine distinct correctness finding -> retained!
            {
              title: 'Possible TypeError when query returns zero rows',
              category: 'correctness',
              severity: 'high',
              confidence: 'high',
              description: 'rows[0] is undefined when userId is absent; first.name throws.',
              recommendation: 'Return null cleanly if !first before accessing first.name.',
              filePath: 'src/users.ts',
              line: 4,
              endLine: 4,
              evidence: 'return first.name;',
            },
            // Hallucinated line 99 -> rejected!
            {
              title: 'Imaginary line bug',
              category: 'reliability',
              severity: 'low',
              confidence: 'high',
              description: 'Line 99 does not exist in the file at all.',
              recommendation: 'Drop.',
              filePath: 'src/users.ts',
              line: 99,
              endLine: 99,
              evidence: 'nonexistent();',
            },
          ],
        }),
      }),
    };

    const availability = new GeminiAvailabilityService({
      enabled: true,
      model: 'gemini-4-hydrogen',
      provider,
      timeoutMs: 10_000,
      logger: silentLogger,
    });

    const engine = new AiReviewEngine({
      config: {
        enabled: true,
        allowPrivateRepos: true,
        authorizedInstallations: new Set(['777']),
        billingTierAssertion: 'paid',
        apiKeyPresent: true,
        model: 'gemini-4-hydrogen',
        timeoutMs: 10_000,
        maxOutputTokens: 1024,
        maxAiInputChars: 50_000,
        maxTotalAiInputTokens: 15_000,
      },
      availabilityService: availability,
      logger: silentLogger,
    });

    const result = await engine.reviewPullRequest({
      pr,
      selectedFiles: files,
      staticFindings: staticRes.findings,
      installationId: '777',
      isPrivate: true,
    });

    expect(result.status).toBe('SUCCESS');
    expect(result.prismaStatus).toBe('SUCCESS');
    expect(result.staticFindings).toHaveLength(1);
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]?.line).toBe(4);
    expect(result.summary).not.toContain('<script>');
    expect(result.tokenUsage.usageSource).toBe('provider');
    expect(result.tokenUsage.providerTotalTokens).toBe(420);
    expect(result.rejectionCounters.invalidLine).toBe(1);
    expect(result.rejectionCounters.duplicateFinding).toBe(1);
    // Milestone 6 activates PR_REVIEW alongside BRANCH_PUSH and BRANCH_PUSH_CONTINUE
    expect(SUPPORTED_EVENT_TYPES).toEqual(['PR_REVIEW', 'BRANCH_PUSH', 'BRANCH_PUSH_CONTINUE']);
  });

  it('preserves static findings in fallback when Gemini fails with 503 or returns invalid JSON', async () => {
    const { pr, files } = makeFixture();
    const staticRes = analyzeSelectedReviewFiles(files);

    const err503 = new GeminiProviderError({
      code: 'GEMINI_SERVICE_UNAVAILABLE',
      sanitizedMessage: 'Gemini unavailable',
      httpStatus: 503,
      retryable: true,
      retryableForGeneration: false,
      countsTowardCircuit: true,
      openCircuitImmediately: false,
      isCallerAbort: false,
      isTimeout: false,
      retryAfterSeconds: undefined,
    });

    const providerFail: LlmReviewProvider = {
      providerName: 'google-gemini',
      verifyModelAvailability: vi.fn(),
      generateStructuredReview: vi.fn().mockRejectedValue(err503),
    };

    const availabilityFail = new GeminiAvailabilityService({
      enabled: true,
      model: 'gemini-4-hydrogen',
      provider: providerFail,
      timeoutMs: 5000,
      logger: silentLogger,
    });

    const engineFail = new AiReviewEngine({
      config: {
        enabled: true,
        allowPrivateRepos: false,
        authorizedInstallations: new Set(['777']),
        billingTierAssertion: 'paid',
        apiKeyPresent: true,
        model: 'gemini-4-hydrogen',
        timeoutMs: 5000,
        maxOutputTokens: 1024,
        maxAiInputChars: 50_000,
        maxTotalAiInputTokens: 15_000,
      },
      availabilityService: availabilityFail,
      logger: silentLogger,
    });

    const unavailableRes = await engineFail.reviewPullRequest({
      pr,
      selectedFiles: files,
      staticFindings: staticRes.findings,
      installationId: '777',
      isPrivate: false,
    });

    expect(unavailableRes.status).toBe('PROVIDER_UNAVAILABLE');
    expect(unavailableRes.prismaStatus).toBe('SKIPPED');
    expect(unavailableRes.findings).toHaveLength(0);
    expect(unavailableRes.staticFindings).toHaveLength(1);
    expect(unavailableRes.errorCode).toBe('GEMINI_SERVICE_UNAVAILABLE');

    // Malformed JSON provider response must return FAILED, never silent empty success
    const badJsonProvider: LlmReviewProvider = {
      providerName: 'google-gemini',
      verifyModelAvailability: vi.fn(),
      generateStructuredReview: vi.fn().mockResolvedValue({
        provider: 'google-gemini',
        model: 'gemini-4-hydrogen',
        rawText: '{bad json',
        interactionStatus: 'completed',
        latencyMs: 10,
      }),
    };
    const badJsonEngine = new AiReviewEngine({
      config: {
        enabled: true,
        allowPrivateRepos: false,
        authorizedInstallations: new Set(['777']),
        billingTierAssertion: 'paid',
        apiKeyPresent: true,
        model: 'gemini-4-hydrogen',
        timeoutMs: 5000,
        maxOutputTokens: 1024,
        maxAiInputChars: 50_000,
        maxTotalAiInputTokens: 15_000,
      },
      availabilityService: new GeminiAvailabilityService({
        enabled: true,
        model: 'gemini-4-hydrogen',
        provider: badJsonProvider,
        timeoutMs: 5000,
        logger: silentLogger,
      }),
      logger: silentLogger,
    });

    const malformedRes = await badJsonEngine.reviewPullRequest({
      pr,
      selectedFiles: files,
      staticFindings: staticRes.findings,
      installationId: '777',
      isPrivate: false,
    });

    expect(malformedRes.status).toBe('FAILED');
    expect(malformedRes.prismaStatus).toBe('FAILED');
    expect(malformedRes.errorCode).toBe('AI_INVALID_JSON');
    expect(malformedRes.staticFindings).toHaveLength(1);
  });
});
