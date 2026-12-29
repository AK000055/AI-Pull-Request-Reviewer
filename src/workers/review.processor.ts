import { UnrecoverableError, type Job } from 'bullmq';
import type { Logger } from 'pino';
import { z } from 'zod';
import {
  ALL_OUTBOX_EVENT_TYPES,
  normalizeSupportedEventTypes,
} from '../config/supported-events.js';
import type {
  BranchPushContinueJobPayload,
  BranchPushJobPayload,
  PrReviewJobPayload,
  ReviewJobPayload,
} from '../types/review.types.js';
import { DECIMAL_STRING_REGEX } from '../utils/bigint.js';
import {
  AppError,
  ConfigurationError,
  NonRetryableError,
  RetryableError,
} from '../utils/errors.js';

export const ALL_REVIEW_QUEUE_JOB_TYPES = ALL_OUTBOX_EVENT_TYPES;

import { prReviewPayloadSchema } from '../modules/reviews/review-orchestrator.js';

const baseJobSchema = z.object({
  installationId: z.string().regex(DECIMAL_STRING_REGEX),
  githubRepoId: z.string().regex(DECIMAL_STRING_REGEX),
  repositoryFullName: z.string().min(1),
  owner: z.string().min(1),
  repo: z.string().min(1),
});

const prReviewJobSchema = prReviewPayloadSchema;

const branchPushJobSchema = baseJobSchema.extend({
  eventType: z.literal('BRANCH_PUSH'),
  parentPushId: z.string().min(1),
  deliveryId: z.string().min(1),
  pushedBranch: z.string().min(1),
  beforeSha: z.string().min(7).max(64),
  afterSha: z.string().min(7).max(64),
});

const branchPushContinueJobSchema = baseJobSchema
  .extend({
    eventType: z.literal('BRANCH_PUSH_CONTINUE'),
    parentPushId: z.string().min(1),
    pushedBranch: z.string().min(1),
    beforeSha: z.string().min(7).max(64),
    afterSha: z.string().min(7).max(64),
    reconciliationPass: z.number().int().min(0),
    nextPage: z.number().int().min(1),
  })
  .superRefine((data, ctx) => {
    if (data.reconciliationPass === 0 && data.nextPage < 2) {
      ctx.addIssue({
        code: 'custom',
        path: ['nextPage'],
        message: 'Initial enumeration continuation requires nextPage >= 2',
      });
    }
  });

export const reviewJobPayloadSchema = z.discriminatedUnion('eventType', [
  prReviewJobSchema,
  branchPushJobSchema,
  branchPushContinueJobSchema,
]);

export class UnsupportedJobHandlerError extends AppError {
  constructor(eventType: string) {
    super(`No real handler implemented yet for BullMQ eventType "${eventType}"`, {
      statusCode: 501,
      code: 'UNIMPLEMENTED_JOB_HANDLER',
      isRetryable: true,
      exposeMessage: false,
    });
  }
}

export interface JobExecutionContext {
  jobId: string;
  attemptsMade: number;
  maxProcessingMs?: number;
  signal?: AbortSignal;
}

export interface ReviewJobHandlers {
  PR_REVIEW?: (payload: PrReviewJobPayload, context: JobExecutionContext) => Promise<void>;
  BRANCH_PUSH?: (payload: BranchPushJobPayload, context: JobExecutionContext) => Promise<void>;
  BRANCH_PUSH_CONTINUE?: (
    payload: BranchPushContinueJobPayload,
    context: JobExecutionContext,
  ) => Promise<void>;
}

export interface JobProcessResult {
  status: 'processed';
  eventType: ReviewJobPayload['eventType'];
  jobId: string;
}

export interface ProcessReviewJobOptions {
  /**
   * Configured processing deadline budget (`REVIEW_MAX_PROCESSING_MS`).
   * Actual AbortController cancellation across GitHub/Gemini/pipeline I/O will be
   * enforced here when the Milestones 3-6 review pipeline is implemented.
   */
  maxProcessingMs?: number;
  signal?: AbortSignal;
  handlers?: ReviewJobHandlers;
}

export interface WorkerConsumerHandle {
  close: () => Promise<void>;
  waitUntilReady?: (timeoutMs: number) => Promise<boolean>;
}

export type BullMqConsumerFactory = (params: {
  queueName: string;
  processor: (
    job: Pick<Job<ReviewJobPayload>, 'id' | 'name' | 'data' | 'attemptsMade'>,
  ) => Promise<JobProcessResult>;
  supportedJobTypes: ReadonlyArray<ReviewJobPayload['eventType']>;
}) => WorkerConsumerHandle;

export interface ConditionalConsumerResult {
  started: boolean;
  supportedJobTypes: ReadonlyArray<ReviewJobPayload['eventType']>;
  missingJobTypes: ReadonlyArray<ReviewJobPayload['eventType']>;
  consumer: WorkerConsumerHandle | null;
}

/**
 * Returns the concrete job types currently registered in a handler map.
 */
export function getSupportedJobTypes(
  handlers?: ReviewJobHandlers,
): ReadonlyArray<ReviewJobPayload['eventType']> {
  if (!handlers) {
    return [];
  }
  return ALL_REVIEW_QUEUE_JOB_TYPES.filter((jobType) => typeof handlers[jobType] === 'function');
}

/**
 * Configures and conditionally starts the BullMQ Worker consumer for ONLY those event types
 * enabled in `supportedEventTypes` (or derived from `handlers` if omitted) that have registered handlers.
 *
 * - Empty capability set (`[]`, Milestone 2): skips starting a Worker consumer so all outbox items remain
 *   durable in MySQL (`PENDING`) or Redis.
 * - Independent capability rollout (e.g., Milestone 3 `['BRANCH_PUSH', 'BRANCH_PUSH_CONTINUE']`, or any
 *   other enabled subset): starts the consumer immediately with ONLY the enabled handlers wired, while
 *   capability-aware OutboxDispatcher & WebhookAcceptanceService leave unsupported types durable `PENDING`
 *   in MySQL.
 */
export function createWorkerConsumerIfSupported(options: {
  queueName: string;
  handlers?: ReviewJobHandlers;
  supportedEventTypes?: ReadonlyArray<ReviewJobPayload['eventType']>;
  maxProcessingMs?: number;
  logger: Logger;
  consumerFactory: BullMqConsumerFactory;
}): ConditionalConsumerResult {
  const registeredHandlerTypes = getSupportedJobTypes(options.handlers);
  const registeredSet = new Set(registeredHandlerTypes);
  const effectiveSupportedTypes =
    options.supportedEventTypes !== undefined
      ? normalizeSupportedEventTypes(options.supportedEventTypes)
      : registeredHandlerTypes;

  for (const enabledType of effectiveSupportedTypes) {
    if (!registeredSet.has(enabledType)) {
      throw new ConfigurationError(
        `Configured SUPPORTED_EVENT_TYPES includes "${enabledType}" without a registered worker handler`,
      );
    }
  }

  const enabledSet = new Set(effectiveSupportedTypes);
  const missingJobTypes = ALL_REVIEW_QUEUE_JOB_TYPES.filter((jobType) => !enabledSet.has(jobType));

  if (effectiveSupportedTypes.length === 0) {
    options.logger.info(
      {
        queue: options.queueName,
        supportedConsumerTypes: effectiveSupportedTypes,
        deferredUnsupportedTypes: missingJobTypes,
      },
      'Skipping BullMQ Worker consumer startup because supported event registry is empty',
    );
    return {
      started: false,
      supportedJobTypes: [],
      missingJobTypes,
      consumer: null,
    };
  }

  // Restrict runtime handler map strictly to enabled event types so unenabled types cannot execute silently.
  const activeHandlers: ReviewJobHandlers = {
    ...(enabledSet.has('PR_REVIEW') && options.handlers?.PR_REVIEW
      ? { PR_REVIEW: options.handlers.PR_REVIEW }
      : {}),
    ...(enabledSet.has('BRANCH_PUSH') && options.handlers?.BRANCH_PUSH
      ? { BRANCH_PUSH: options.handlers.BRANCH_PUSH }
      : {}),
    ...(enabledSet.has('BRANCH_PUSH_CONTINUE') && options.handlers?.BRANCH_PUSH_CONTINUE
      ? { BRANCH_PUSH_CONTINUE: options.handlers.BRANCH_PUSH_CONTINUE }
      : {}),
  };

  options.logger.info(
    {
      queue: options.queueName,
      supportedConsumerTypes: effectiveSupportedTypes,
      deferredUnsupportedTypes: missingJobTypes,
    },
    'Starting capability-aware BullMQ Worker consumer for registered event types',
  );

  const consumer = options.consumerFactory({
    queueName: options.queueName,
    supportedJobTypes: effectiveSupportedTypes,
    processor: (job) =>
      processReviewJob(job, options.logger, {
        ...(options.maxProcessingMs !== undefined
          ? { maxProcessingMs: options.maxProcessingMs }
          : {}),
        handlers: activeHandlers,
      }),
  });

  return {
    started: true,
    supportedJobTypes: effectiveSupportedTypes,
    missingJobTypes,
    consumer,
  };
}

/**
 * Validates job payloads and dispatches ONLY to explicitly registered real handlers.
 * Defense-in-depth: if invoked directly with an unimplemented handler type, throws rather than
 * silently resolving completed.
 */
export async function processReviewJob(
  job: Pick<Job<ReviewJobPayload>, 'id' | 'name' | 'data' | 'attemptsMade'>,
  logger: Logger,
  options?: ProcessReviewJobOptions,
): Promise<JobProcessResult> {
  const parsed = reviewJobPayloadSchema.safeParse(job.data);
  if (!parsed.success) {
    const reason = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    const error = new NonRetryableError(`Invalid review job payload: ${reason}`, 'INVALID_JOB');
    throw new UnrecoverableError(error.message);
  }

  const payload = parsed.data;
  const jobId = job.id ?? 'unknown';

  const deadlineController =
    options?.maxProcessingMs !== undefined ? new AbortController() : undefined;
  let deadlineTimer: NodeJS.Timeout | undefined;
  if (deadlineController && options?.maxProcessingMs !== undefined) {
    deadlineTimer = setTimeout(
      () => {
        deadlineController.abort(
          new RetryableError(
            `Review job processing timed out after ${String(options.maxProcessingMs)}ms`,
            'PROCESSING_TIMEOUT',
          ),
        );
      },
      Math.max(100, options.maxProcessingMs),
    );
    deadlineTimer.unref();
  }

  const effectiveSignal =
    options?.signal && deadlineController
      ? AbortSignal.any([options.signal, deadlineController.signal])
      : (deadlineController?.signal ?? options?.signal);

  const context: JobExecutionContext = {
    jobId,
    attemptsMade: job.attemptsMade,
    ...(options?.maxProcessingMs !== undefined ? { maxProcessingMs: options.maxProcessingMs } : {}),
    ...(effectiveSignal !== undefined ? { signal: effectiveSignal } : {}),
  };

  try {
    if (payload.eventType === 'PR_REVIEW' && options?.handlers?.PR_REVIEW) {
      await options.handlers.PR_REVIEW(payload, context);
      return { status: 'processed', eventType: payload.eventType, jobId };
    }

    if (payload.eventType === 'BRANCH_PUSH' && options?.handlers?.BRANCH_PUSH) {
      await options.handlers.BRANCH_PUSH(payload, context);
      return { status: 'processed', eventType: payload.eventType, jobId };
    }

    if (payload.eventType === 'BRANCH_PUSH_CONTINUE' && options?.handlers?.BRANCH_PUSH_CONTINUE) {
      await options.handlers.BRANCH_PUSH_CONTINUE(payload, context);
      return { status: 'processed', eventType: payload.eventType, jobId };
    }

    logger.warn(
      {
        jobId,
        eventType: payload.eventType,
        installationId: payload.installationId,
        githubRepoId: payload.githubRepoId,
      },
      'Refusing to acknowledge BullMQ job because handler is not yet implemented',
    );
    throw new UnsupportedJobHandlerError(payload.eventType);
  } finally {
    if (deadlineTimer !== undefined) {
      clearTimeout(deadlineTimer);
    }
  }
}
