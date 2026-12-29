import { UnrecoverableError } from 'bullmq';
import pino from 'pino';
import { describe, expect, it, vi } from 'vitest';
import { OutboxRepository } from '../../src/database/repositories/outbox.repository.js';
import type { ReviewJobPayload } from '../../src/types/review.types.js';
import { ConfigurationError } from '../../src/utils/errors.js';
import { OutboxDispatcher } from '../../src/workers/outbox-dispatcher.js';
import {
  ALL_REVIEW_QUEUE_JOB_TYPES,
  createWorkerConsumerIfSupported,
  getSupportedJobTypes,
  processReviewJob,
  UnsupportedJobHandlerError,
} from '../../src/workers/review.processor.js';

const silentLogger = pino({ level: 'silent' });

const SAMPLE_PR_JOB: ReviewJobPayload = {
  eventType: 'PR_REVIEW',
  deliveryId: 'deliv-1',
  installationId: '999999999999',
  githubRepoId: '12345',
  repositoryFullName: 'acme/repo',
  owner: 'acme',
  repo: 'repo',
  isPrivate: true,
  prNumber: 7,
  expectedBaseSha: '1111111',
  expectedHeadSha: '2222222',
  prTitle: 'Fix bug',
};

const SAMPLE_PUSH_JOB: ReviewJobPayload = {
  eventType: 'BRANCH_PUSH',
  parentPushId: 'a'.repeat(64),
  deliveryId: 'deliv-2',
  installationId: '999999999999',
  githubRepoId: '12345',
  repositoryFullName: 'acme/repo',
  owner: 'acme',
  repo: 'repo',
  pushedBranch: 'main',
  beforeSha: '1111111',
  afterSha: '2222222',
};

const SAMPLE_CONTINUE_JOB: ReviewJobPayload = {
  eventType: 'BRANCH_PUSH_CONTINUE',
  parentPushId: 'a'.repeat(64),
  installationId: '999999999999',
  githubRepoId: '12345',
  repositoryFullName: 'acme/repo',
  owner: 'acme',
  repo: 'repo',
  pushedBranch: 'main',
  beforeSha: '1111111',
  afterSha: '2222222',
  reconciliationPass: 1,
  nextPage: 1,
};

describe('Worker processReviewJob (Milestone 2 boundary guard & dispatch)', () => {
  it('rejects valid PR_REVIEW, BRANCH_PUSH, and BRANCH_PUSH_CONTINUE payloads with UnsupportedJobHandlerError when handlers are unimplemented', async () => {
    await expect(
      processReviewJob(
        {
          id: 'pr_review_r12345_p7_b1111111_h2222222',
          name: 'PR_REVIEW',
          attemptsMade: 0,
          data: SAMPLE_PR_JOB,
        },
        silentLogger,
      ),
    ).rejects.toThrow(UnsupportedJobHandlerError);

    await expect(
      processReviewJob(
        {
          id: 'pr_push_r12345_paaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          name: 'BRANCH_PUSH',
          attemptsMade: 0,
          data: SAMPLE_PUSH_JOB,
        },
        silentLogger,
        { maxProcessingMs: 120000 },
      ),
    ).rejects.toThrow(UnsupportedJobHandlerError);

    await expect(
      processReviewJob(
        {
          id: 'pr_push_cont_r12345_pabcdef012345_ps1_pg1',
          name: 'BRANCH_PUSH_CONTINUE',
          attemptsMade: 0,
          data: SAMPLE_CONTINUE_JOB,
        },
        silentLogger,
      ),
    ).rejects.toThrow(UnsupportedJobHandlerError);
  });

  it('invokes injected handlers when provided and preserves job identity', async () => {
    const onPrReview = vi.fn().mockResolvedValue(undefined);
    const onBranchPush = vi.fn().mockResolvedValue(undefined);
    const onBranchPushContinue = vi.fn().mockResolvedValue(undefined);

    const prResult = await processReviewJob(
      {
        id: 'pr_review_r12345_p7_b1111111_h2222222',
        name: 'PR_REVIEW',
        attemptsMade: 0,
        data: SAMPLE_PR_JOB,
      },
      silentLogger,
      { handlers: { PR_REVIEW: onPrReview } },
    );
    expect(prResult).toEqual({
      status: 'processed',
      eventType: 'PR_REVIEW',
      jobId: 'pr_review_r12345_p7_b1111111_h2222222',
    });
    expect(onPrReview).toHaveBeenCalledTimes(1);

    const pushResult = await processReviewJob(
      {
        id: 'pr_push_r12345_paaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        name: 'BRANCH_PUSH',
        attemptsMade: 1,
        data: SAMPLE_PUSH_JOB,
      },
      silentLogger,
      { maxProcessingMs: 120000, handlers: { BRANCH_PUSH: onBranchPush } },
    );
    expect(pushResult.status).toBe('processed');
    expect(pushResult.eventType).toBe('BRANCH_PUSH');
    expect(onBranchPush).toHaveBeenCalledWith(
      SAMPLE_PUSH_JOB,
      expect.objectContaining({
        jobId: 'pr_push_r12345_paaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        attemptsMade: 1,
        maxProcessingMs: 120000,
      }),
    );

    const contResult = await processReviewJob(
      {
        id: 'pr_push_cont_r12345_pabcdef012345_ps1_pg1',
        name: 'BRANCH_PUSH_CONTINUE',
        attemptsMade: 0,
        data: SAMPLE_CONTINUE_JOB,
      },
      silentLogger,
      { handlers: { BRANCH_PUSH_CONTINUE: onBranchPushContinue } },
    );
    expect(contResult.status).toBe('processed');
    expect(contResult.eventType).toBe('BRANCH_PUSH_CONTINUE');
    expect(onBranchPushContinue).toHaveBeenCalledTimes(1);
  });

  it('rejects malformed payloads and invalid continuation page/pass combinations with BullMQ UnrecoverableError', async () => {
    await expect(
      processReviewJob(
        {
          id: 'bad-job',
          name: 'PR_REVIEW',
          attemptsMade: 0,
          data: { eventType: 'PR_REVIEW', prNumber: -1 } as unknown as ReviewJobPayload,
        },
        silentLogger,
      ),
    ).rejects.toThrow(UnrecoverableError);

    await expect(
      processReviewJob(
        {
          id: 'bad-cont',
          name: 'BRANCH_PUSH_CONTINUE',
          attemptsMade: 0,
          data: {
            eventType: 'BRANCH_PUSH_CONTINUE',
            parentPushId: 'a'.repeat(64),
            installationId: '999999999999',
            githubRepoId: '12345',
            repositoryFullName: 'acme/repo',
            owner: 'acme',
            repo: 'repo',
            pushedBranch: 'main',
            beforeSha: '1111111',
            afterSha: '2222222',
            reconciliationPass: 0,
            nextPage: 1,
          },
        },
        silentLogger,
      ),
    ).rejects.toThrow(UnrecoverableError);
  });

  it('does NOT start a BullMQ consumer when registry is empty, starts independently for registered PR_REVIEW, and keeps unsupported outbox rows untouched', async () => {
    const emptyRegistry = {};
    expect(getSupportedJobTypes(emptyRegistry)).toEqual([]);

    const consumerFactory = vi.fn(() => ({
      close: () => Promise.resolve(),
    }));

    const emptyStartup = createWorkerConsumerIfSupported({
      queueName: 'pr-reviews',
      handlers: emptyRegistry,
      supportedEventTypes: [],
      logger: silentLogger,
      consumerFactory,
    });
    expect(emptyStartup.started).toBe(false);
    expect(emptyStartup.consumer).toBeNull();
    expect(emptyStartup.supportedJobTypes).toEqual([]);
    expect(emptyStartup.missingJobTypes).toEqual(ALL_REVIEW_QUEUE_JOB_TYPES);
    expect(consumerFactory).not.toHaveBeenCalled();

    // OutboxDispatcher with empty supportedEventTypes leaves ALL pending items in MySQL without claiming or calling BullMQ
    const outboxRepo = new OutboxRepository();
    const claimSpy = vi.spyOn(outboxRepo, 'claimPendingBatch');
    const enqueueSpy = vi.fn(() => Promise.resolve());
    const idleDispatcher = new OutboxDispatcher({
      workerId: 'm2-worker',
      prisma: {} as never,
      outboxRepo,
      supportedEventTypes: [],
      enqueueJob: enqueueSpy,
      pollIntervalMs: 5000,
      batchSize: 10,
      leaseTtlMs: 30000,
      maxAttempts: 5,
      logger: silentLogger,
    });
    const idleCycle = await idleDispatcher.pollOnce();
    expect(idleCycle.claimed).toBe(0);
    expect(claimSpy).not.toHaveBeenCalled();
    expect(enqueueSpy).not.toHaveBeenCalled();

    // Independent capability rollout: enabling a single handler (e.g., PR_REVIEW alone) starts consumer strictly for it!
    const onPrOnly = vi.fn(() => Promise.resolve());
    let partialProcessor:
      | ((job: {
          id: string;
          name: string;
          attemptsMade: number;
          data: ReviewJobPayload;
        }) => Promise<{ status: string }>)
      | undefined;

    const prOnlyFactory = vi.fn(
      ({
        processor,
      }: {
        processor: (job: {
          id: string;
          name: string;
          attemptsMade: number;
          data: ReviewJobPayload;
        }) => Promise<{ status: string }>;
      }) => {
        partialProcessor = processor;
        return { close: () => Promise.resolve() };
      },
    );

    const prOnlyStartup = createWorkerConsumerIfSupported({
      queueName: 'pr-reviews',
      handlers: { PR_REVIEW: onPrOnly },
      supportedEventTypes: ['PR_REVIEW'],
      logger: silentLogger,
      consumerFactory: prOnlyFactory,
    });
    expect(prOnlyStartup.started).toBe(true);
    expect(prOnlyStartup.supportedJobTypes).toEqual(['PR_REVIEW']);
    expect(prOnlyStartup.missingJobTypes).toEqual(['BRANCH_PUSH', 'BRANCH_PUSH_CONTINUE']);
    expect(prOnlyFactory).toHaveBeenCalledTimes(1);

    await partialProcessor?.({
      id: 'pr_review_r12345_p7_b1111111_h2222222',
      name: 'PR_REVIEW',
      attemptsMade: 0,
      data: SAMPLE_PR_JOB,
    });
    expect(onPrOnly).toHaveBeenCalledTimes(1);

    // Fails fast if configured supportedEventTypes lacks its matching handler
    expect(() =>
      createWorkerConsumerIfSupported({
        queueName: 'pr-reviews',
        handlers: {},
        supportedEventTypes: ['PR_REVIEW'],
        logger: silentLogger,
        consumerFactory,
      }),
    ).toThrow(ConfigurationError);
  });

  it('starts the BullMQ consumer only once all supported handlers are registered', async () => {
    const onPr = vi.fn(() => Promise.resolve());
    const onPush = vi.fn(() => Promise.resolve());
    const onContinue = vi.fn(() => Promise.resolve());
    const close = vi.fn(() => Promise.resolve());

    let capturedProcessor:
      | ((job: {
          id: string;
          name: string;
          attemptsMade: number;
          data: ReviewJobPayload;
        }) => Promise<{ status: string }>)
      | undefined;

    const fullStartup = createWorkerConsumerIfSupported({
      queueName: 'pr-reviews',
      handlers: {
        PR_REVIEW: onPr,
        BRANCH_PUSH: onPush,
        BRANCH_PUSH_CONTINUE: onContinue,
      },
      maxProcessingMs: 120000,
      logger: silentLogger,
      consumerFactory: ({ processor }) => {
        capturedProcessor = processor as typeof capturedProcessor;
        return { close };
      },
    });

    expect(fullStartup.started).toBe(true);
    expect(fullStartup.supportedJobTypes).toEqual(ALL_REVIEW_QUEUE_JOB_TYPES);
    expect(fullStartup.missingJobTypes).toEqual([]);
    expect(capturedProcessor).toBeDefined();

    await capturedProcessor?.({
      id: 'pr_review_r12345_p7_b1111111_h2222222',
      name: 'PR_REVIEW',
      attemptsMade: 0,
      data: SAMPLE_PR_JOB,
    });
    expect(onPr).toHaveBeenCalledTimes(1);
    await fullStartup.consumer?.close();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('aborts handler signal with RetryableError(PROCESSING_TIMEOUT) when maxProcessingMs expires', async () => {
    vi.useFakeTimers();
    try {
      let abortedReason: unknown;
      const slowHandler = vi.fn(
        (_payload: ReviewJobPayload, context?: { signal?: AbortSignal }) =>
          new Promise<void>((_resolve, reject) => {
            context?.signal?.addEventListener('abort', () => {
              abortedReason = context.signal?.reason;
              reject(
                abortedReason instanceof Error
                  ? abortedReason
                  : new Error('Aborted due to processing timeout'),
              );
            });
          }),
      );

      const execution = processReviewJob(
        {
          id: 'pr_push_r12345_p' + 'a'.repeat(64),
          name: 'BRANCH_PUSH',
          attemptsMade: 0,
          data: SAMPLE_PUSH_JOB,
        },
        silentLogger,
        {
          maxProcessingMs: 100,
          handlers: {
            BRANCH_PUSH: slowHandler,
          },
        },
      );

      const assertion = expect(execution).rejects.toMatchObject({
        code: 'PROCESSING_TIMEOUT',
        isRetryable: true,
      });
      await vi.advanceTimersByTimeAsync(110);
      await assertion;
      expect(slowHandler).toHaveBeenCalledTimes(1);
      expect(abortedReason).toBeInstanceOf(Error);
    } finally {
      vi.useRealTimers();
    }
  });
});
