import type { Prisma } from '@prisma/client';
import { RequestError } from '@octokit/request-error';
import type { Octokit } from '@octokit/rest';
import pino from 'pino';
import { describe, expect, it, vi } from 'vitest';
import { SUPPORTED_EVENT_TYPES } from '../../src/config/supported-events.js';
import { OutboxRepository } from '../../src/database/repositories/outbox.repository.js';
import { ReviewRunRepository } from '../../src/database/repositories/review-run.repository.js';
import { GitHubRateLimitError } from '../../src/modules/github/github-app.client.js';
import type { PrContextFetcher } from '../../src/modules/github/pr-context-fetcher.js';
import type { PrFetcher } from '../../src/modules/github/pr-fetcher.js';
import { createReviewPublisher } from '../../src/modules/github/review-publisher.js';
import { GeminiAvailabilityService } from '../../src/modules/llm/gemini-availability.js';
import type { LlmReviewProvider } from '../../src/modules/llm/llm-provider.interface.js';
import { AiReviewEngine } from '../../src/modules/reviews/ai-review-engine.js';
import {
  ReviewOrchestrator,
  StaleReviewRunLeaseError,
} from '../../src/modules/reviews/review-orchestrator.js';
import {
  buildDualShaProvenanceMarker,
  containsExactDualShaProvenanceMarker,
} from '../../src/modules/reviews/summary-builder.js';
import type { InstallationConcurrencyLimiter } from '../../src/queue/installation-limiter.js';
import type { PrReviewJobPayload, PullRequestMetadataDto } from '../../src/types/review.types.js';
import { OutboxDispatcher } from '../../src/workers/outbox-dispatcher.js';
import { processReviewJob } from '../../src/workers/review.processor.js';
import { createFakeReviewRunPrisma } from '../helpers/fake-review-run-db.js';

const silentLogger = pino({ level: 'silent' });
const BASE_SHA = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const HEAD_SHA = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const DRIFT_BASE_SHA = 'cccccccccccccccccccccccccccccccccccccccc';
const DRIFT_HEAD_SHA = 'dddddddddddddddddddddddddddddddddddddddd';
const BOT_LOGIN = 'ai-reviewer-app[bot]';

function makePrMetadata(overrides: Partial<PullRequestMetadataDto> = {}): PullRequestMetadataDto {
  return {
    githubRepoId: '500',
    prNumber: 12,
    title: 'Refactor auth handler',
    description: 'Updates handler safely',
    baseBranch: 'main',
    baseSha: BASE_SHA,
    headBranch: 'feat/auth',
    headSha: HEAD_SHA,
    draft: false,
    state: 'open',
    merged: false,
    changedFilesCount: 1,
    ...overrides,
  };
}

function makePayload(overrides: Partial<PrReviewJobPayload> = {}): PrReviewJobPayload {
  return {
    eventType: 'PR_REVIEW',
    deliveryId: 'deliv-e2e-1',
    installationId: '777',
    githubRepoId: '500',
    repositoryFullName: 'acme/app',
    owner: 'acme',
    repo: 'app',
    isPrivate: false,
    prNumber: 12,
    expectedBaseSha: BASE_SHA,
    expectedHeadSha: HEAD_SHA,
    prTitle: 'Refactor auth handler',
    ...overrides,
  };
}

function makeSampleSourceAndPatch(): { content: string; patch: string } {
  const lines = [
    'export function runUserQuery(input: string): string {',
    '  const result = eval(input);',
    '  if (input.length === 0) {',
    '    throw new Error("empty");',
    '  }',
    '  return String(result);',
    '}',
  ];
  const patch = [
    '@@ -1,2 +1,7 @@',
    ' export function runUserQuery(input: string): string {',
    '+  const result = eval(input);',
    '+  if (input.length === 0) {',
    '+    throw new Error("empty");',
    '+  }',
    '+  return String(result);',
    ' }',
  ].join('\n');
  return { content: lines.join('\n'), patch };
}

function makeHttpError(
  status: number,
  message: string,
  headers: Record<string, string> = {},
): RequestError {
  return new RequestError(message, status, {
    request: {
      method: 'POST',
      url: 'https://api.github.com/repos/acme/app/pulls/12/reviews',
      headers: {},
    },
    response: {
      status,
      url: 'https://api.github.com/repos/acme/app/pulls/12/reviews',
      headers,
      data: {},
    },
  });
}

function createPassthroughLimiter(): Pick<
  InstallationConcurrencyLimiter,
  'withInstallationPermit'
> {
  return {
    withInstallationPermit: async (_installationId, operation) => {
      const controller = new AbortController();
      return operation(controller.signal);
    },
  };
}

function createMockAiEngine(options: {
  enabled: boolean;
  authorizedInstallations?: ReadonlySet<string>;
  allowPrivateRepos?: boolean;
  billingTierAssertion?: 'free' | 'paid';
  provider?: LlmReviewProvider;
}) {
  const availabilityService = new GeminiAvailabilityService({
    enabled: options.enabled,
    model: 'gemini-4-hydrogen',
    ...(options.provider ? { provider: options.provider } : {}),
    timeoutMs: 5000,
    logger: silentLogger,
    maxTransientRetries: 0,
  });

  return new AiReviewEngine({
    config: {
      enabled: options.enabled,
      allowPrivateRepos: options.allowPrivateRepos ?? false,
      authorizedInstallations: options.authorizedInstallations ?? new Set(['777']),
      billingTierAssertion: options.billingTierAssertion ?? 'paid',
      apiKeyPresent: options.enabled,
      model: 'gemini-4-hydrogen',
      modelContextWindowTokens: 128_000,
      timeoutMs: 5000,
      maxOutputTokens: 2048,
      maxAiInputChars: 50_000,
      maxTotalAiInputTokens: 12_000,
    },
    availabilityService,
    logger: silentLogger,
  });
}

const DEFAULT_BUDGETS = {
  maxChangedFilesManifest: 3000,
  maxFilesAnalyzed: 20,
  maxPatchBytes: 50_000,
  maxFileContextBytes: 100_000,
  maxTotalReviewBytes: 500_000,
  maxTotalAiInputTokens: 12_000,
  maxInlineCommentsPerReview: 10,
  reviewDraftPrs: false,
};

function makeReadyFetcher(
  sample: { content: string; patch: string },
  prOverrides: Partial<PullRequestMetadataDto> = {},
) {
  const pr = makePrMetadata(prOverrides);
  const prFetcher: Pick<PrFetcher, 'verifyPrDualShas' | 'fetchChangedFilesManifest'> = {
    verifyPrDualShas: vi.fn().mockResolvedValue({ status: 'VERIFIED', pr }),
    fetchChangedFilesManifest: vi.fn().mockResolvedValue({
      status: 'READY',
      manifest: {
        pr,
        files: [
          {
            filePath: 'src/auth.ts',
            previousFilePath: null,
            status: 'modified',
            additions: 5,
            deletions: 0,
            changes: 5,
            patch: sample.patch,
            patchBytes: Buffer.byteLength(sample.patch, 'utf8'),
            sha: 'sha-auth',
          },
        ],
        manifestTruncatedByGitHubLimit: false,
      },
    }),
  };
  const prContextFetcher: Pick<PrContextFetcher, 'fetchPinnedFileContent'> = {
    fetchPinnedFileContent: vi.fn().mockResolvedValue({
      filePath: 'src/auth.ts',
      commitSha: HEAD_SHA,
      content: sample.content,
      sizeBytes: Buffer.byteLength(sample.content, 'utf8'),
      blobSha: 'blob-auth',
    }),
  };
  return { prFetcher, prContextFetcher };
}

describe('Milestone 6/6.1 End-to-End PR Review Orchestration', () => {
  it('executes full pipeline from OutboxDispatcher through processReviewJob, static+AI analysis, DB persistence, write-ahead stamp, and COMMENT-only publish', async () => {
    const db = createFakeReviewRunPrisma();
    const outboxRepo = new OutboxRepository();
    const reviewRunRepo = new ReviewRunRepository();
    const sample = makeSampleSourceAndPatch();
    const payload = makePayload();

    await outboxRepo.createOutboxEvent(db.prisma, {
      webhookDeliveryId: null,
      eventType: 'PR_REVIEW',
      idempotencyKey: 'e2e_pr_12',
      jobId: `pr_review_r500_p12_b${BASE_SHA}_h${HEAD_SHA}`,
      payloadJson: payload as unknown as Prisma.InputJsonValue,
    });

    const generateStructuredReview = vi.fn().mockResolvedValue({
      provider: 'google-gemini',
      model: 'gemini-4-hydrogen',
      interactionStatus: 'completed',
      latencyMs: 25,
      rawText: JSON.stringify({
        summary: 'Found one logic concern on the new guard clause.',
        findings: [
          {
            title: 'Empty-input check runs after eval',
            category: 'correctness',
            severity: 'medium',
            confidence: 'high',
            description: 'Validate `input.length === 0` before calling eval.',
            recommendation: 'Move the length check above eval.',
            filePath: 'src/auth.ts',
            line: 3,
            endLine: 4,
            evidence: 'if (input.length === 0) {\n    throw new Error("empty");',
          },
        ],
      }),
      tokenUsage: { inputTokens: 150, outputTokens: 80, totalTokens: 230 },
    });

    const aiProvider: LlmReviewProvider = {
      providerName: 'google-gemini',
      verifyModelAvailability: async () => {
        await Promise.resolve();
        return {
          available: true,
          provider: 'google-gemini',
          model: 'gemini-4-hydrogen',
          latencyMs: 5,
        };
      },
      generateStructuredReview,
    };

    const createReview = vi.fn().mockResolvedValue({
      data: { id: 88001, state: 'COMMENTED', commit_id: HEAD_SHA },
    });
    const listReviews = vi.fn().mockResolvedValue({ data: [] });
    const { prFetcher, prContextFetcher } = makeReadyFetcher(sample);

    const orchestrator = new ReviewOrchestrator({
      prisma: db.prisma,
      reviewRunRepo,
      prFetcher,
      prContextFetcher,
      aiReviewEngine: createMockAiEngine({ enabled: true, provider: aiProvider }),
      reviewPublisher: createReviewPublisher({
        clientFactory: {
          executeWithTokenRecovery: async (_inst, op) =>
            op({ rest: { pulls: { createReview, listReviews } } } as unknown as Octokit),
        },
        expectedBotLogin: BOT_LOGIN,
        logger: silentLogger,
      }),
      installationLimiter: createPassthroughLimiter(),
      workerId: 'worker-e2e-1',
      leaseTtlMs: 30_000,
      budgets: DEFAULT_BUDGETS,
      logger: silentLogger,
    });

    const dispatchedJobs: Array<{ eventType: string; payload: unknown; jobId: string }> = [];
    const dispatcher = new OutboxDispatcher({
      prisma: db.prisma,
      outboxRepo,
      workerId: 'dispatcher-e2e',
      pollIntervalMs: 500,
      batchSize: 10,
      leaseTtlMs: 30_000,
      maxAttempts: 3,
      supportedEventTypes: SUPPORTED_EVENT_TYPES,
      enqueueJob: async (eventType, jobPayload, jobId) => {
        await Promise.resolve();
        dispatchedJobs.push({ eventType, payload: jobPayload, jobId });
      },
      logger: silentLogger,
      now: () => new Date('2026-01-01T00:00:00.000Z'),
    });

    const tick = await dispatcher.pollOnce();
    expect(tick.dispatched).toBe(1);
    expect(dispatchedJobs[0]?.eventType).toBe('PR_REVIEW');

    await processReviewJob(
      {
        id: dispatchedJobs[0]?.jobId ?? 'unknown',
        name: 'PR_REVIEW',
        data: dispatchedJobs[0]?.payload as PrReviewJobPayload,
        attemptsMade: 0,
      },
      silentLogger,
      {
        handlers: {
          PR_REVIEW: async (p, ctx) => {
            await orchestrator.handle(p, ctx);
          },
        },
      },
    );

    expect(prFetcher.verifyPrDualShas).toHaveBeenCalledTimes(2);
    expect(generateStructuredReview).toHaveBeenCalledTimes(1);
    expect(createReview).toHaveBeenCalledTimes(1);

    const publishCall = createReview.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(publishCall.event).toBe('COMMENT');
    expect(publishCall.commit_id).toBe(HEAD_SHA);
    expect(
      containsExactDualShaProvenanceMarker(String(publishCall.body), {
        reviewRunId: 1,
        baseSha: BASE_SHA,
        headSha: HEAD_SHA,
      }),
    ).toBe(true);

    const run = db.state.reviewRuns[0];
    expect(run?.status).toBe('COMPLETED');
    expect(run?.aiStatus).toBe('SUCCESS');
    expect(run?.githubReviewId).toBe(88001n);
    expect(run?.leaseVersion).toBe(1);
    expect(run?.publishAttemptedAt).not.toBeNull();
    expect(run?.publishAttemptCount).toBe(1);
    expect(db.state.reviewFindings).toHaveLength(2);
    expect(db.state.reviewFindings.every((f) => f.publishedInline)).toBe(true);

    const repeat = await orchestrator.handle(payload);
    expect(repeat).toEqual({
      status: 'already_completed',
      reviewRunId: 1,
      githubReviewId: 88001n,
    });
    expect(createReview).toHaveBeenCalledTimes(1);
  });

  it('handles HTTP 429 as PUBLICATION_RETRYABLE, enforces Retry-After, preserves audit history, and creates exactly one review after delay', async () => {
    const db = createFakeReviewRunPrisma();
    const sample = makeSampleSourceAndPatch();
    const { prFetcher, prContextFetcher } = makeReadyFetcher(sample);
    const createReview = vi
      .fn()
      .mockRejectedValueOnce(makeHttpError(429, 'Too Many Requests', { 'retry-after': '60' }))
      .mockResolvedValueOnce({
        data: { id: 90100, state: 'COMMENTED', commit_id: HEAD_SHA },
      });
    const listReviews = vi.fn().mockResolvedValue({ data: [] });

    const orchestrator = new ReviewOrchestrator({
      prisma: db.prisma,
      reviewRunRepo: new ReviewRunRepository(),
      prFetcher,
      prContextFetcher,
      aiReviewEngine: createMockAiEngine({ enabled: false }),
      reviewPublisher: createReviewPublisher({
        clientFactory: {
          executeWithTokenRecovery: async (_inst, op) =>
            op({ rest: { pulls: { createReview, listReviews } } } as unknown as Octokit),
        },
        expectedBotLogin: BOT_LOGIN,
        logger: silentLogger,
      }),
      installationLimiter: createPassthroughLimiter(),
      workerId: 'w-rate',
      leaseTtlMs: 30_000,
      budgets: DEFAULT_BUDGETS,
      logger: silentLogger,
    });

    // 1. First attempt hits HTTP 429 -> PUBLICATION_RETRYABLE (NOT PUBLICATION_UNCERTAIN!)
    await expect(orchestrator.handle(makePayload())).rejects.toBeInstanceOf(GitHubRateLimitError);
    const after429 = db.state.reviewRuns[0];
    expect(after429?.status).toBe('PUBLICATION_RETRYABLE');
    expect(after429?.publishAttemptedAt).not.toBeNull();
    expect(after429?.publishAttemptCount).toBe(1);
    expect(after429?.publishSummaryOnly).toBe(false);
    const originalAttemptedAt = after429?.publishAttemptedAt;

    // 2. Retrying BEFORE Retry-After expires is refused cleanly without hitting GitHub again.
    db.advanceMysqlMs(30_000);
    await expect(orchestrator.handle(makePayload())).rejects.toMatchObject({
      retryAfterSeconds: 30,
    });
    expect(createReview).toHaveBeenCalledTimes(1);
    expect(listReviews).not.toHaveBeenCalled();

    // 3. After Retry-After elapses, retries directly (NOT trapped in reconciliation-only mode!)
    db.advanceMysqlMs(30_001);
    const completed = await orchestrator.handle(makePayload());
    expect(completed.status).toBe('completed');
    expect(completed.githubReviewId).toBe(90100n);
    expect(createReview).toHaveBeenCalledTimes(2);
    expect(listReviews).not.toHaveBeenCalled();

    const finalRun = db.state.reviewRuns[0];
    expect(finalRun?.status).toBe('COMPLETED');
    expect(finalRun?.publishAttemptedAt?.getTime()).toBe(originalAttemptedAt?.getTime());
    expect(finalRun?.publishAttemptCount).toBe(2);
    expect(finalRun?.leaseVersion).toBe(2);
  });

  it('preserves summaryOnlyFallback mode across HTTP 422 -> fallback HTTP 429 -> delayed retry, and blocks retry on SHA drift or expired lease', async () => {
    const db = createFakeReviewRunPrisma();
    const sample = makeSampleSourceAndPatch();
    const { prFetcher, prContextFetcher } = makeReadyFetcher(sample);
    const createReview = vi
      .fn()
      // Initial inline submit gets HTTP 422
      .mockRejectedValueOnce(makeHttpError(422, 'Unprocessable Entity'))
      // Summary-only fallback gets HTTP 429
      .mockRejectedValueOnce(
        makeHttpError(403, 'You have exceeded a secondary rate limit', { 'retry-after': '40' }),
      )
      // Delayed retry succeeds directly in summary-only mode
      .mockResolvedValueOnce({
        data: { id: 90200, state: 'COMMENTED', commit_id: HEAD_SHA },
      });

    const orchestrator = new ReviewOrchestrator({
      prisma: db.prisma,
      reviewRunRepo: new ReviewRunRepository(),
      prFetcher,
      prContextFetcher,
      aiReviewEngine: createMockAiEngine({ enabled: false }),
      reviewPublisher: createReviewPublisher({
        clientFactory: {
          executeWithTokenRecovery: async (_inst, op) =>
            op({ rest: { pulls: { createReview, listReviews: vi.fn() } } } as unknown as Octokit),
        },
        expectedBotLogin: BOT_LOGIN,
        logger: silentLogger,
      }),
      installationLimiter: createPassthroughLimiter(),
      workerId: 'w-422-429',
      leaseTtlMs: 30_000,
      budgets: DEFAULT_BUDGETS,
      logger: silentLogger,
    });

    await expect(orchestrator.handle(makePayload())).rejects.toBeInstanceOf(GitHubRateLimitError);
    expect(db.state.reviewRuns[0]?.status).toBe('PUBLICATION_RETRYABLE');
    expect(db.state.reviewRuns[0]?.publishSummaryOnly).toBe(true);

    // Retry after delay submits summary-only (NO inline comments array!)
    db.advanceMysqlMs(41_000);
    const retried = await orchestrator.handle(makePayload());
    expect(retried.status).toBe('completed');
    expect(retried.summaryOnlyFallback).toBe(true);
    expect(createReview).toHaveBeenCalledTimes(3);
    const thirdCall = createReview.mock.calls[2]?.[0] as Record<string, unknown>;
    expect(thirdCall.comments).toBeUndefined();
    expect(String(thirdCall.body)).toContain('Summary-Only Publication');

    // Pre-publication SHA drift on PUBLICATION_RETRYABLE retry marks SUPERSEDED with zero publish
    const driftDb = createFakeReviewRunPrisma();
    const driftPublish = vi.fn();
    const verifyDrift = vi
      .fn()
      .mockResolvedValueOnce({ status: 'VERIFIED', pr: makePrMetadata() })
      .mockResolvedValueOnce({ status: 'VERIFIED', pr: makePrMetadata() })
      .mockResolvedValueOnce({
        status: 'SUPERSEDED',
        actualBaseSha: BASE_SHA,
        actualHeadSha: DRIFT_HEAD_SHA,
      });
    const driftCreate = vi
      .fn()
      .mockRejectedValueOnce(makeHttpError(429, 'Rate limit', { 'retry-after': '10' }));
    const driftOrchestrator = new ReviewOrchestrator({
      prisma: driftDb.prisma,
      reviewRunRepo: new ReviewRunRepository(),
      prFetcher: {
        verifyPrDualShas: verifyDrift,
        fetchChangedFilesManifest: prFetcher.fetchChangedFilesManifest,
      },
      prContextFetcher,
      aiReviewEngine: createMockAiEngine({ enabled: false }),
      reviewPublisher: createReviewPublisher({
        clientFactory: {
          executeWithTokenRecovery: async (_inst, op) =>
            op({
              rest: { pulls: { createReview: driftCreate, listReviews: driftPublish } },
            } as unknown as Octokit),
        },
        expectedBotLogin: BOT_LOGIN,
        logger: silentLogger,
      }),
      installationLimiter: createPassthroughLimiter(),
      workerId: 'w-drift',
      leaseTtlMs: 30_000,
      budgets: DEFAULT_BUDGETS,
      logger: silentLogger,
    });
    await expect(driftOrchestrator.handle(makePayload())).rejects.toBeInstanceOf(
      GitHubRateLimitError,
    );
    driftDb.advanceMysqlMs(11_000);
    const superseded = await driftOrchestrator.handle(makePayload());
    expect(superseded.status).toBe('superseded');
    expect(driftCreate).toHaveBeenCalledTimes(1);

    // Expired lease on PUBLICATION_RETRYABLE retry fails with StaleReviewRunLeaseError
    const expDb = createFakeReviewRunPrisma();
    const expCreate = vi
      .fn()
      .mockRejectedValueOnce(makeHttpError(429, 'Rate limit', { 'retry-after': '10' }));
    const expOrchestrator = new ReviewOrchestrator({
      prisma: expDb.prisma,
      reviewRunRepo: new ReviewRunRepository(),
      prFetcher: {
        verifyPrDualShas: vi.fn().mockImplementation(async () => {
          await Promise.resolve();
          return { status: 'VERIFIED', pr: makePrMetadata() };
        }),
        fetchChangedFilesManifest: prFetcher.fetchChangedFilesManifest,
      },
      prContextFetcher: {
        fetchPinnedFileContent: vi.fn().mockImplementation(async () => {
          await Promise.resolve();
          return {
            filePath: 'src/auth.ts',
            commitSha: HEAD_SHA,
            content: sample.content,
            sizeBytes: Buffer.byteLength(sample.content, 'utf8'),
            blobSha: 'blob-auth',
          };
        }),
      },
      aiReviewEngine: createMockAiEngine({ enabled: false }),
      reviewPublisher: createReviewPublisher({
        clientFactory: {
          executeWithTokenRecovery: async (_inst, op) =>
            op({
              rest: { pulls: { createReview: expCreate, listReviews: vi.fn() } },
            } as unknown as Octokit),
        },
        expectedBotLogin: BOT_LOGIN,
        logger: silentLogger,
      }),
      installationLimiter: createPassthroughLimiter(),
      workerId: 'w-exp',
      leaseTtlMs: 30_000,
      budgets: DEFAULT_BUDGETS,
      logger: silentLogger,
    });
    await expect(expOrchestrator.handle(makePayload())).rejects.toBeInstanceOf(
      GitHubRateLimitError,
    );
    // Advance past retry deadline AND expire active lease inside verify step via repository spy
    expDb.advanceMysqlMs(11_000);
    const repoSpy = new ReviewRunRepository();
    vi.spyOn(repoSpy, 'renewLease').mockResolvedValueOnce(false);
    const expOrchestrator2 = new ReviewOrchestrator({
      prisma: expDb.prisma,
      reviewRunRepo: repoSpy,
      prFetcher,
      prContextFetcher,
      aiReviewEngine: createMockAiEngine({ enabled: false }),
      reviewPublisher: createReviewPublisher({
        clientFactory: {
          executeWithTokenRecovery: async (_inst, op) =>
            op({
              rest: { pulls: { createReview: expCreate, listReviews: vi.fn() } },
            } as unknown as Octokit),
        },
        expectedBotLogin: BOT_LOGIN,
        logger: silentLogger,
      }),
      installationLimiter: createPassthroughLimiter(),
      workerId: 'w-exp',
      leaseTtlMs: 30_000,
      budgets: DEFAULT_BUDGETS,
      logger: silentLogger,
    });
    await expect(expOrchestrator2.handle(makePayload())).rejects.toBeInstanceOf(
      StaleReviewRunLeaseError,
    );
    expect(expCreate).toHaveBeenCalledTimes(1);
  });

  it('marks SUPERSEDED on pre-fetch and pre-publish dual-SHA drift without publishing', async () => {
    const preDb = createFakeReviewRunPrisma();
    const fetchContext = vi.fn();
    const publish = vi.fn();

    const preOrchestrator = new ReviewOrchestrator({
      prisma: preDb.prisma,
      reviewRunRepo: new ReviewRunRepository(),
      prFetcher: {
        verifyPrDualShas: vi.fn().mockResolvedValue({
          status: 'SUPERSEDED',
          actualBaseSha: DRIFT_BASE_SHA,
          actualHeadSha: HEAD_SHA,
        }),
        fetchChangedFilesManifest: vi.fn(),
      },
      prContextFetcher: { fetchPinnedFileContent: fetchContext },
      aiReviewEngine: createMockAiEngine({ enabled: false }),
      reviewPublisher: { reconcileExistingReview: vi.fn(), publishReview: publish },
      installationLimiter: createPassthroughLimiter(),
      workerId: 'w-pre',
      leaseTtlMs: 30_000,
      budgets: DEFAULT_BUDGETS,
      logger: silentLogger,
    });

    const preRes = await preOrchestrator.handle(makePayload());
    expect(preRes.status).toBe('superseded');
    expect(preDb.state.reviewRuns[0]?.status).toBe('SUPERSEDED');
    expect(fetchContext).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();

    const postDb = createFakeReviewRunPrisma();
    const sample = makeSampleSourceAndPatch();
    const { prFetcher, prContextFetcher } = makeReadyFetcher(sample);
    const postPublish = vi.fn();
    const postOrchestrator = new ReviewOrchestrator({
      prisma: postDb.prisma,
      reviewRunRepo: new ReviewRunRepository(),
      prFetcher: {
        verifyPrDualShas: vi
          .fn()
          .mockResolvedValueOnce({ status: 'VERIFIED', pr: makePrMetadata() })
          .mockResolvedValueOnce({
            status: 'SUPERSEDED',
            actualBaseSha: BASE_SHA,
            actualHeadSha: DRIFT_HEAD_SHA,
          }),
        fetchChangedFilesManifest: prFetcher.fetchChangedFilesManifest,
      },
      prContextFetcher,
      aiReviewEngine: createMockAiEngine({ enabled: false }),
      reviewPublisher: { reconcileExistingReview: vi.fn(), publishReview: postPublish },
      installationLimiter: createPassthroughLimiter(),
      workerId: 'w-post',
      leaseTtlMs: 30_000,
      budgets: DEFAULT_BUDGETS,
      logger: silentLogger,
    });

    const postRes = await postOrchestrator.handle(makePayload());
    expect(postRes.status).toBe('superseded');
    expect(postDb.state.reviewRuns[0]?.status).toBe('SUPERSEDED');
    expect(postPublish).not.toHaveBeenCalled();
  });

  it('publishes static-only PARTIAL_COMPLETED review when DB marks repo private even if stale payload claims public', async () => {
    const db = createFakeReviewRunPrisma({
      seed: { repositories: [{ id: 10, githubRepoId: 500n, isPrivate: true }] },
    });
    const sample = makeSampleSourceAndPatch();
    const { prFetcher, prContextFetcher } = makeReadyFetcher(sample);
    const aiSpy = vi.fn();
    const createReview = vi.fn().mockResolvedValue({
      data: { id: 88002, state: 'COMMENTED', commit_id: HEAD_SHA },
    });

    const orchestrator = new ReviewOrchestrator({
      prisma: db.prisma,
      reviewRunRepo: new ReviewRunRepository(),
      prFetcher,
      prContextFetcher,
      aiReviewEngine: createMockAiEngine({
        enabled: true,
        allowPrivateRepos: false,
        provider: {
          providerName: 'google-gemini',
          verifyModelAvailability: async () => {
            await Promise.resolve();
            return {
              available: true,
              provider: 'google-gemini',
              model: 'gemini-4-hydrogen',
              latencyMs: 5,
            };
          },
          generateStructuredReview: aiSpy,
        },
      }),
      reviewPublisher: createReviewPublisher({
        clientFactory: {
          executeWithTokenRecovery: async (_inst, op) =>
            op({ rest: { pulls: { createReview, listReviews: vi.fn() } } } as unknown as Octokit),
        },
        expectedBotLogin: BOT_LOGIN,
        logger: silentLogger,
      }),
      installationLimiter: createPassthroughLimiter(),
      workerId: 'w-priv',
      leaseTtlMs: 30_000,
      budgets: DEFAULT_BUDGETS,
      logger: silentLogger,
    });

    const res = await orchestrator.handle(makePayload({ isPrivate: false }));
    expect(res.status).toBe('partial_completed');
    expect(db.state.reviewRuns[0]?.status).toBe('PARTIAL_COMPLETED');
    expect(aiSpy).not.toHaveBeenCalled();
    expect(db.state.reviewFindings).toHaveLength(1);
    expect(db.state.reviewFindings[0]?.ruleId).toBe('SEC002');
  });

  it('recovers PUBLICATION_UNCERTAIN and crashed PROCESSING takeover via 4-factor reconciliation without duplicate createReview calls', async () => {
    const db = createFakeReviewRunPrisma();
    const sample = makeSampleSourceAndPatch();
    const { prFetcher, prContextFetcher } = makeReadyFetcher(sample);
    const createReview = vi.fn().mockRejectedValueOnce(makeHttpError(502, 'Bad Gateway'));
    const listReviews = vi
      .fn()
      .mockResolvedValueOnce({ data: [] })
      .mockResolvedValueOnce({ data: [] })
      .mockResolvedValueOnce({
        data: [
          {
            id: 99942,
            user: { login: BOT_LOGIN, type: 'Bot' },
            commit_id: HEAD_SHA,
            state: 'COMMENTED',
            body: `Persisted\n\n${buildDualShaProvenanceMarker({
              reviewRunId: 1,
              baseSha: BASE_SHA,
              headSha: HEAD_SHA,
            })}`,
          },
        ],
      });

    const orchestrator = new ReviewOrchestrator({
      prisma: db.prisma,
      reviewRunRepo: new ReviewRunRepository(),
      prFetcher,
      prContextFetcher,
      aiReviewEngine: createMockAiEngine({ enabled: false }),
      reviewPublisher: createReviewPublisher({
        clientFactory: {
          executeWithTokenRecovery: async (_inst, op) =>
            op({ rest: { pulls: { createReview, listReviews } } } as unknown as Octokit),
        },
        expectedBotLogin: BOT_LOGIN,
        logger: silentLogger,
      }),
      installationLimiter: createPassthroughLimiter(),
      workerId: 'w-uncertain',
      leaseTtlMs: 30_000,
      budgets: DEFAULT_BUDGETS,
      logger: silentLogger,
    });

    await expect(orchestrator.handle(makePayload())).rejects.toMatchObject({
      code: 'PUBLICATION_UNCERTAIN',
    });
    expect(db.state.reviewRuns[0]?.status).toBe('PUBLICATION_UNCERTAIN');
    expect(createReview).toHaveBeenCalledTimes(1);

    await expect(orchestrator.handle(makePayload())).rejects.toMatchObject({
      code: 'PUBLICATION_UNCERTAIN',
    });
    expect(createReview).toHaveBeenCalledTimes(1);

    const recovered = await orchestrator.handle(makePayload());
    expect(recovered).toEqual({
      status: 'reconciled',
      reviewRunId: 1,
      githubReviewId: 99942n,
    });
    expect(db.state.reviewRuns[0]?.status).toBe('COMPLETED');
    expect(createReview).toHaveBeenCalledTimes(1);

    // Crashed PROCESSING worker takeover with publishAttemptedAt set must reconcile first, never re-publish
    const crashDb = createFakeReviewRunPrisma({
      seed: {
        reviewRuns: [
          {
            id: 1,
            repositoryId: 10,
            prNumber: 12,
            baseSha: BASE_SHA,
            headSha: HEAD_SHA,
            prTitle: 'Crashed retry',
            status: 'PROCESSING',
            aiStatus: 'DISABLED',
            workerId: 'dead-worker',
            leaseExpiresAt: new Date('2025-12-31T23:59:00.000Z'),
            leaseVersion: 2,
            attemptCount: 2,
            publishAttemptedAt: new Date('2025-12-31T23:58:00.000Z'),
            publishAttemptCount: 2,
            publishRetryAfterAt: null,
            publishSummaryOnly: false,
            supersededByBaseSha: null,
            supersededByHeadSha: null,
            filesTotal: 1,
            filesReviewed: 1,
            filesSkipped: 0,
            isPartial: false,
            partialReasonsJson: [],
            summaryMarkdown: 'saved',
            githubReviewId: null,
            errorCode: null,
            errorMessage: null,
            startedAt: new Date('2025-12-31T23:57:00.000Z'),
            completedAt: null,
          },
        ],
      },
    });
    const crashCreate = vi.fn();
    const crashList = vi.fn().mockResolvedValueOnce({ data: [] });
    const crashOrchestrator = new ReviewOrchestrator({
      prisma: crashDb.prisma,
      reviewRunRepo: new ReviewRunRepository(),
      prFetcher,
      prContextFetcher,
      aiReviewEngine: createMockAiEngine({ enabled: false }),
      reviewPublisher: createReviewPublisher({
        clientFactory: {
          executeWithTokenRecovery: async (_inst, op) =>
            op({
              rest: { pulls: { createReview: crashCreate, listReviews: crashList } },
            } as unknown as Octokit),
        },
        expectedBotLogin: BOT_LOGIN,
        logger: silentLogger,
      }),
      installationLimiter: createPassthroughLimiter(),
      workerId: 'takeover-worker',
      leaseTtlMs: 30_000,
      budgets: DEFAULT_BUDGETS,
      logger: silentLogger,
    });
    await expect(crashOrchestrator.handle(makePayload())).rejects.toMatchObject({
      code: 'PUBLICATION_UNCERTAIN',
    });
    expect(crashCreate).not.toHaveBeenCalled();
    expect(crashList).toHaveBeenCalledTimes(1);
    expect(crashDb.state.reviewRuns[0]?.status).toBe('PUBLICATION_UNCERTAIN');
  });

  it('fences stale worker whose lease was stolen mid-flight and handles partial caps, drafts, and Redis outages', async () => {
    const db = createFakeReviewRunPrisma();
    const sample = makeSampleSourceAndPatch();
    const { prFetcher } = makeReadyFetcher(sample);
    const publishSpy = vi.fn();

    const orchestrator = new ReviewOrchestrator({
      prisma: db.prisma,
      reviewRunRepo: new ReviewRunRepository(),
      prFetcher,
      prContextFetcher: {
        fetchPinnedFileContent: vi.fn().mockImplementation(async () => {
          await Promise.resolve();
          const run = db.state.reviewRuns[0];
          if (run) {
            run.workerId = 'worker-2-new-owner';
            run.leaseVersion += 1;
          }
          return {
            filePath: 'src/auth.ts',
            commitSha: HEAD_SHA,
            content: sample.content,
            sizeBytes: Buffer.byteLength(sample.content, 'utf8'),
            blobSha: 'blob-auth',
          };
        }),
      },
      aiReviewEngine: createMockAiEngine({ enabled: false }),
      reviewPublisher: { reconcileExistingReview: vi.fn(), publishReview: publishSpy },
      installationLimiter: createPassthroughLimiter(),
      workerId: 'worker-1-stale',
      leaseTtlMs: 30_000,
      budgets: DEFAULT_BUDGETS,
      logger: silentLogger,
    });

    await expect(orchestrator.handle(makePayload())).rejects.toBeInstanceOf(
      StaleReviewRunLeaseError,
    );
    expect(publishSpy).not.toHaveBeenCalled();
    expect(db.state.reviewFindings).toHaveLength(0);

    // Redis outage + partial 3,000-file manifest cap + inline cap + draft skip
    const outboxDb = createFakeReviewRunPrisma();
    const outboxRepo = new OutboxRepository();
    await outboxRepo.createOutboxEvent(outboxDb.prisma, {
      webhookDeliveryId: null,
      eventType: 'PR_REVIEW',
      idempotencyKey: 'outage_pr_12',
      jobId: `pr_review_r500_p12_b${BASE_SHA}_h${HEAD_SHA}`,
      payloadJson: makePayload() as unknown as Prisma.InputJsonValue,
    });
    const failingDispatcher = new OutboxDispatcher({
      prisma: outboxDb.prisma,
      outboxRepo,
      workerId: 'dispatcher-outage',
      pollIntervalMs: 500,
      batchSize: 10,
      leaseTtlMs: 30_000,
      maxAttempts: 5,
      supportedEventTypes: SUPPORTED_EVENT_TYPES,
      enqueueJob: async () => {
        await Promise.resolve();
        throw new Error('Redis ECONNREFUSED');
      },
      logger: silentLogger,
      now: () => new Date('2026-01-01T00:00:00.000Z'),
    });
    expect((await failingDispatcher.pollOnce()).retried).toBe(1);
    expect(outboxDb.state.outbox[0]?.status).toBe('PENDING');

    const multiEvalContent = [
      'export function multi(a: string, b: string) {',
      '  const x = eval(a);',
      '  const y = eval(b);',
      '  return [x, y];',
      '}',
    ].join('\n');
    const multiEvalPatch = [
      '@@ -1,2 +1,5 @@',
      ' export function multi(a: string, b: string) {',
      '+  const x = eval(a);',
      '+  const y = eval(b);',
      '+  return [x, y];',
      ' }',
    ].join('\n');
    const createPartial = vi.fn().mockResolvedValue({
      data: { id: 88003, state: 'COMMENTED', commit_id: HEAD_SHA },
    });
    const partialOrchestrator = new ReviewOrchestrator({
      prisma: outboxDb.prisma,
      reviewRunRepo: new ReviewRunRepository(),
      prFetcher: {
        verifyPrDualShas: vi.fn().mockResolvedValue({
          status: 'VERIFIED',
          pr: makePrMetadata({ changedFilesCount: 3000 }),
        }),
        fetchChangedFilesManifest: vi.fn().mockResolvedValue({
          status: 'READY',
          manifest: {
            pr: makePrMetadata({ changedFilesCount: 3000 }),
            files: [
              {
                filePath: 'src/multi.ts',
                previousFilePath: null,
                status: 'modified',
                additions: 3,
                deletions: 0,
                changes: 3,
                patch: multiEvalPatch,
                patchBytes: Buffer.byteLength(multiEvalPatch, 'utf8'),
                sha: 'sha-multi',
              },
            ],
            manifestTruncatedByGitHubLimit: true,
          },
        }),
      },
      prContextFetcher: {
        fetchPinnedFileContent: vi.fn().mockResolvedValue({
          filePath: 'src/multi.ts',
          commitSha: HEAD_SHA,
          content: multiEvalContent,
          sizeBytes: Buffer.byteLength(multiEvalContent, 'utf8'),
          blobSha: 'blob-multi',
        }),
      },
      aiReviewEngine: createMockAiEngine({ enabled: false }),
      reviewPublisher: createReviewPublisher({
        clientFactory: {
          executeWithTokenRecovery: async (_inst, op) =>
            op({
              rest: { pulls: { createReview: createPartial, listReviews: vi.fn() } },
            } as unknown as Octokit),
        },
        expectedBotLogin: BOT_LOGIN,
        logger: silentLogger,
      }),
      installationLimiter: createPassthroughLimiter(),
      workerId: 'w-partial',
      leaseTtlMs: 30_000,
      budgets: { ...DEFAULT_BUDGETS, maxInlineCommentsPerReview: 1 },
      logger: silentLogger,
    });
    const partialRes = await partialOrchestrator.handle(makePayload());
    expect(partialRes.status).toBe('partial_completed');
    const partialArg = createPartial.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(partialArg.comments).toHaveLength(1);
    expect(String(partialArg.body)).toContain('3,000-file');
    expect(String(partialArg.body)).toContain('src/multi.ts:3');

    const draftDb = createFakeReviewRunPrisma();
    const draftOrchestrator = new ReviewOrchestrator({
      prisma: draftDb.prisma,
      reviewRunRepo: new ReviewRunRepository(),
      prFetcher: {
        verifyPrDualShas: vi.fn().mockResolvedValue({
          status: 'VERIFIED',
          pr: makePrMetadata({ draft: true, prNumber: 99 }),
        }),
        fetchChangedFilesManifest: vi.fn(),
      },
      prContextFetcher: { fetchPinnedFileContent: vi.fn() },
      aiReviewEngine: createMockAiEngine({ enabled: false }),
      reviewPublisher: { reconcileExistingReview: vi.fn(), publishReview: vi.fn() },
      installationLimiter: createPassthroughLimiter(),
      workerId: 'w-draft',
      leaseTtlMs: 30_000,
      budgets: DEFAULT_BUDGETS,
      logger: silentLogger,
    });
    const draftRes = await draftOrchestrator.handle(makePayload({ prNumber: 99 }));
    expect(draftRes.status).toBe('skipped');
    expect(draftDb.state.reviewRuns[0]?.status).toBe('SKIPPED');
  });
});
