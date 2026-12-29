import type { OutboxEventType, PrismaClient } from '@prisma/client';
import type { Logger } from 'pino';
import { normalizeSupportedEventTypes } from '../config/supported-events.js';
import type { OutboxRecord, OutboxRepository } from '../database/repositories/outbox.repository.js';
import { assertValidBullMqJobId } from '../queue/review-queue.js';
import type {
  OutboxDispatcherHealthState,
  OutboxDispatcherHealthStatus,
  ReviewJobPayload,
} from '../types/review.types.js';
import { sanitizeErrorForPersistence } from '../utils/error-sanitizer.js';
import { NonRetryableError } from '../utils/errors.js';
import { reviewJobPayloadSchema } from './review.processor.js';

export interface OutboxDispatcherOptions {
  workerId: string;
  prisma: PrismaClient;
  outboxRepo: Pick<
    OutboxRepository,
    'claimPendingBatch' | 'markDispatched' | 'recordFailure' | 'releaseLease'
  >;
  supportedEventTypes: ReadonlyArray<OutboxEventType>;
  enqueueJob: (
    eventType: OutboxEventType,
    payload: ReviewJobPayload,
    jobId: string,
  ) => Promise<void>;
  pollIntervalMs: number;
  batchSize: number;
  leaseTtlMs: number;
  maxAttempts: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  enqueueTimeoutMs?: number;
  jitterFactor?: () => number;
  logger: Logger;
  now?: () => Date;
}

export interface OutboxDispatchCycleResult {
  claimed: number;
  dispatched: number;
  retried: number;
  failedPermanent: number;
  releasedOnShutdown: number;
}

const DEFAULT_BASE_BACKOFF_MS = 2000;
const DEFAULT_MAX_BACKOFF_MS = 60000;
const DEFAULT_ENQUEUE_TIMEOUT_MS = 3000;
export const OUTBOX_MAX_CONSECUTIVE_POLL_FAILURES = 3;

/**
 * Independent MySQL Outbox polling & leasing loop that runs inside the Worker service
 * decoupled from BullMQ consumer readiness and Redis availability.
 */
export class OutboxDispatcher {
  private readonly options: Required<
    Pick<
      OutboxDispatcherOptions,
      'baseBackoffMs' | 'maxBackoffMs' | 'enqueueTimeoutMs' | 'jitterFactor' | 'now'
    >
  > &
    OutboxDispatcherOptions;

  private started = false;
  private stopping = false;
  private pollTimer: NodeJS.Timeout | undefined;
  private activeCyclePromise: Promise<OutboxDispatchCycleResult> | null = null;
  private readonly activeLeasedItems = new Set<OutboxRecord>();
  private readonly supportedEventTypes: ReadonlyArray<OutboxEventType>;
  private readonly supportedEventTypeSet: ReadonlySet<OutboxEventType>;
  // Read-only operational health telemetry (does not alter dispatch, lease, or retry semantics).
  private startedAtMs: number | null = null;
  private cycleInProgress = false;
  private lastCycleStartedAtMs: number | null = null;
  private lastClaimSucceededAtMs: number | null = null;
  private lastCycleCompletedAtMs: number | null = null;
  private lastCycleSucceededAtMs: number | null = null;
  private consecutivePollFailures = 0;
  private lastFailureCode: string | null = null;
  private lastFailureAtMs: number | null = null;
  private readonly maxCycleDurationMs: number;
  private readonly maxPollStaleMs: number;

  constructor(options: OutboxDispatcherOptions) {
    this.options = {
      ...options,
      baseBackoffMs: options.baseBackoffMs ?? DEFAULT_BASE_BACKOFF_MS,
      maxBackoffMs: options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS,
      enqueueTimeoutMs: options.enqueueTimeoutMs ?? DEFAULT_ENQUEUE_TIMEOUT_MS,
      jitterFactor: options.jitterFactor ?? Math.random,
      now: options.now ?? (() => new Date()),
    };
    this.supportedEventTypes = normalizeSupportedEventTypes(options.supportedEventTypes);
    this.supportedEventTypeSet = new Set(this.supportedEventTypes);
    // Threshold rationale:
    // - maxCycleDurationMs accommodates a full batch hitting enqueueTimeoutMs plus DB overhead.
    // - maxPollStaleMs allows >=4 poll intervals / 2 lease TTLs / 60s before flagging stalled.
    this.maxCycleDurationMs = Math.max(
      this.options.leaseTtlMs,
      this.options.batchSize * this.options.enqueueTimeoutMs +
        Math.max(this.options.pollIntervalMs, 10_000),
    );
    this.maxPollStaleMs = Math.max(
      this.options.pollIntervalMs * 4,
      this.options.leaseTtlMs * 2,
      60_000,
    );
  }

  public isRunning(): boolean {
    return this.started && !this.stopping;
  }

  /**
   * Read-only operational health snapshot for Worker heartbeat visibility (`P0-R2`).
   * Does not mutate Outbox state or alter dispatch/lease/retry behavior.
   */
  public getHealthState(nowMs = this.options.now().getTime()): OutboxDispatcherHealthState {
    const running = this.isRunning();
    let status: OutboxDispatcherHealthStatus;

    if (this.stopping) {
      status = 'stopping';
    } else if (!this.started && this.lastCycleStartedAtMs === null) {
      status = 'stopped';
    } else if (this.supportedEventTypes.length === 0) {
      status = 'healthy';
    } else if (
      this.cycleInProgress &&
      this.lastCycleStartedAtMs !== null &&
      nowMs - this.lastCycleStartedAtMs > this.maxCycleDurationMs
    ) {
      status = 'stalled';
    } else if (
      this.consecutivePollFailures >= OUTBOX_MAX_CONSECUTIVE_POLL_FAILURES ||
      (this.consecutivePollFailures > 0 && this.lastCycleSucceededAtMs === null)
    ) {
      status = 'failing';
    } else if (this.cycleInProgress) {
      status = 'processing';
    } else if (
      this.lastCycleCompletedAtMs !== null &&
      nowMs - this.lastCycleCompletedAtMs > this.maxPollStaleMs
    ) {
      status = 'stalled';
    } else if (this.lastCycleSucceededAtMs === null) {
      if (this.startedAtMs !== null && nowMs - this.startedAtMs > this.maxPollStaleMs) {
        status = 'stalled';
      } else {
        status = 'starting';
      }
    } else {
      status = 'healthy';
    }

    return {
      status,
      running,
      cycleInProgress: this.cycleInProgress,
      lastCycleStartedAt:
        this.lastCycleStartedAtMs !== null
          ? new Date(this.lastCycleStartedAtMs).toISOString()
          : null,
      lastClaimSucceededAt:
        this.lastClaimSucceededAtMs !== null
          ? new Date(this.lastClaimSucceededAtMs).toISOString()
          : null,
      lastCycleCompletedAt:
        this.lastCycleCompletedAtMs !== null
          ? new Date(this.lastCycleCompletedAtMs).toISOString()
          : null,
      lastCycleSucceededAt:
        this.lastCycleSucceededAtMs !== null
          ? new Date(this.lastCycleSucceededAtMs).toISOString()
          : null,
      consecutivePollFailures: this.consecutivePollFailures,
      lastFailureCode: this.lastFailureCode,
      lastFailureAt:
        this.lastFailureAtMs !== null ? new Date(this.lastFailureAtMs).toISOString() : null,
      maxCycleDurationMs: this.maxCycleDurationMs,
      maxPollStaleMs: this.maxPollStaleMs,
    };
  }

  public start(): void {
    if (this.started || this.stopping) {
      return;
    }
    this.started = true;
    this.startedAtMs = this.options.now().getTime();
    this.scheduleNextPoll(0);
  }

  /**
   * Stops future polling, waits for any active cycle, and releases unfinished leases cleanly.
   */
  public async stop(): Promise<void> {
    this.stopping = true;
    if (this.pollTimer !== undefined) {
      clearTimeout(this.pollTimer);
      this.pollTimer = undefined;
    }

    if (this.activeCyclePromise) {
      try {
        await this.activeCyclePromise;
      } catch {
        // Logged inside executeCycle
      }
    }

    // Defensive cleanup if any leased item remained unfinalized
    for (const item of Array.from(this.activeLeasedItems)) {
      try {
        await this.options.outboxRepo.releaseLease(this.options.prisma, {
          outboxId: item.id,
          workerId: this.options.workerId,
        });
      } catch (err) {
        const sanitized = sanitizeErrorForPersistence(err, 200);
        this.options.logger.warn(
          { outboxId: item.id, errorCode: sanitized.code },
          'Failed releasing outbox lease during shutdown',
        );
      } finally {
        this.activeLeasedItems.delete(item);
      }
    }
  }

  public async pollOnce(): Promise<OutboxDispatchCycleResult> {
    if (this.activeCyclePromise) {
      return this.activeCyclePromise;
    }

    this.activeCyclePromise = this.executeCycle().finally(() => {
      this.activeCyclePromise = null;
    });
    return this.activeCyclePromise;
  }

  private scheduleNextPoll(delayMs: number): void {
    if (this.stopping) {
      return;
    }
    this.pollTimer = setTimeout(() => {
      this.pollTimer = undefined;
      // executeCycle() logs and records telemetry before rethrowing; avoid unhandledRejection on timer loop.
      void this.pollOnce()
        .catch(() => undefined)
        .finally(() => {
          if (!this.stopping) {
            this.scheduleNextPoll(this.options.pollIntervalMs);
          }
        });
    }, delayMs);
  }

  private isStoppingRequested(): boolean {
    return this.stopping;
  }

  private async executeCycle(): Promise<OutboxDispatchCycleResult> {
    const result: OutboxDispatchCycleResult = {
      claimed: 0,
      dispatched: 0,
      retried: 0,
      failedPermanent: 0,
      releasedOnShutdown: 0,
    };

    if (this.isStoppingRequested() || this.supportedEventTypes.length === 0) {
      return result;
    }

    // Read-only telemetry only; dispatch/claim/retry behavior and `this.started` are unchanged.
    this.cycleInProgress = true;
    this.lastCycleStartedAtMs = this.options.now().getTime();

    try {
      let claimedItems: OutboxRecord[];
      try {
        // Atomic lease claim commits to MySQL BEFORE attempting external Redis enqueue.
        claimedItems = await this.options.outboxRepo.claimPendingBatch(this.options.prisma, {
          workerId: this.options.workerId,
          batchSize: this.options.batchSize,
          leaseTtlMs: this.options.leaseTtlMs,
          supportedEventTypes: this.supportedEventTypes,
          now: this.options.now(),
        });
      } catch (err) {
        const sanitized = this.recordCycleFailure(err);
        this.options.logger.error(
          {
            workerId: this.options.workerId,
            errorCode: sanitized.code,
            message: sanitized.message,
            consecutivePollFailures: this.consecutivePollFailures,
          },
          'Outbox Dispatcher failed claiming pending batch from MySQL; will retry next cycle',
        );
        return result;
      }

      // Separate claim success from full cycle completion (`P0-R6`).
      this.lastClaimSucceededAtMs = this.options.now().getTime();
      result.claimed = claimedItems.length;

      if (claimedItems.length === 0) {
        this.recordCycleSuccess();
        return result;
      }

      for (const item of claimedItems) {
        this.activeLeasedItems.add(item);
      }

      for (const item of claimedItems) {
        if (this.isStoppingRequested()) {
          try {
            await this.options.outboxRepo.releaseLease(this.options.prisma, {
              outboxId: item.id,
              workerId: this.options.workerId,
            });
            result.releasedOnShutdown += 1;
          } finally {
            this.activeLeasedItems.delete(item);
          }
          continue;
        }

        try {
          const outcome = await this.dispatchSingleItem(item);
          if (outcome === 'dispatched') {
            result.dispatched += 1;
          } else if (outcome === 'retried') {
            result.retried += 1;
          } else if (outcome === 'failed_permanent') {
            result.failedPermanent += 1;
          }
        } finally {
          this.activeLeasedItems.delete(item);
        }
      }

      this.options.logger.info(
        {
          workerId: this.options.workerId,
          ...result,
        },
        'Outbox dispatch cycle finished',
      );

      // Cycle reached its full successful completion boundary (expected per-item retries handled cleanly).
      this.recordCycleSuccess();
      return result;
    } catch (err) {
      // Preserve exception propagation; never swallow unexpected cycle-level exceptions.
      const sanitized = this.recordCycleFailure(err);
      this.options.logger.error(
        {
          workerId: this.options.workerId,
          errorCode: sanitized.code,
          message: sanitized.message,
          consecutivePollFailures: this.consecutivePollFailures,
        },
        'Outbox Dispatcher cycle failed with unexpected exception',
      );
      throw err;
    } finally {
      this.cycleInProgress = false;
      this.lastCycleCompletedAtMs = this.options.now().getTime();
    }
  }

  private recordCycleSuccess(): void {
    this.lastCycleSucceededAtMs = this.options.now().getTime();
    this.consecutivePollFailures = 0;
    this.lastFailureCode = null;
    this.lastFailureAtMs = null;
  }

  private recordCycleFailure(err: unknown): { code: string; message: string } {
    const sanitized = sanitizeErrorForPersistence(err, 200);
    this.consecutivePollFailures += 1;
    this.lastFailureCode = sanitized.code;
    this.lastFailureAtMs = this.options.now().getTime();
    return { code: sanitized.code, message: sanitized.message };
  }

  private async dispatchSingleItem(
    item: OutboxRecord,
  ): Promise<'dispatched' | 'retried' | 'failed_permanent' | 'lease_lost'> {
    // Capability safety net: never enqueue, fail, or complete unsupported event types.
    if (!this.supportedEventTypeSet.has(item.eventType)) {
      await this.options.outboxRepo.releaseLease(this.options.prisma, {
        outboxId: item.id,
        workerId: this.options.workerId,
      });
      return 'lease_lost';
    }

    const validatedJobId = validateOutboxJobId(item.jobId);
    const parsedPayload = reviewJobPayloadSchema.safeParse(item.payloadJson);

    if (!validatedJobId.ok) {
      return this.options.outboxRepo.recordFailure(this.options.prisma, {
        outboxId: item.id,
        workerId: this.options.workerId,
        currentAttempts: item.attempts,
        maxAttempts: this.options.maxAttempts,
        retryDelayMs: 0,
        error: new NonRetryableError(
          `Invalid outbox job record: ${validatedJobId.message}`,
          'INVALID_OUTBOX_JOB',
        ),
        now: this.options.now(),
        webhookDeliveryId: item.webhookDeliveryId,
        parentPushId: item.parentPushId,
        eventType: item.eventType,
        forcePermanent: true,
      });
    }

    if (!parsedPayload.success) {
      const reason = parsedPayload.error.issues
        .map((i) => `${i.path.join('.')}: ${i.message}`)
        .join('; ');
      return this.options.outboxRepo.recordFailure(this.options.prisma, {
        outboxId: item.id,
        workerId: this.options.workerId,
        currentAttempts: item.attempts,
        maxAttempts: this.options.maxAttempts,
        retryDelayMs: 0,
        error: new NonRetryableError(`Invalid outbox job record: ${reason}`, 'INVALID_OUTBOX_JOB'),
        now: this.options.now(),
        webhookDeliveryId: item.webhookDeliveryId,
        parentPushId: item.parentPushId,
        eventType: item.eventType,
        forcePermanent: true,
      });
    }

    if (parsedPayload.data.eventType !== item.eventType) {
      return this.options.outboxRepo.recordFailure(this.options.prisma, {
        outboxId: item.id,
        workerId: this.options.workerId,
        currentAttempts: item.attempts,
        maxAttempts: this.options.maxAttempts,
        retryDelayMs: 0,
        error: new NonRetryableError(
          'Outbox eventType mismatch with payloadJson',
          'INVALID_OUTBOX_JOB',
        ),
        now: this.options.now(),
        webhookDeliveryId: item.webhookDeliveryId,
        parentPushId: item.parentPushId,
        eventType: item.eventType,
        forcePermanent: true,
      });
    }

    try {
      await this.enqueueWithTimeout(item.eventType, parsedPayload.data, item.jobId);
      const marked = await this.options.outboxRepo.markDispatched(this.options.prisma, {
        outboxId: item.id,
        workerId: this.options.workerId,
        webhookDeliveryId: item.webhookDeliveryId,
        dispatchedAt: this.options.now(),
      });
      return marked ? 'dispatched' : 'lease_lost';
    } catch (err) {
      const retryDelayMs = this.computeBackoffWithJitter(item.attempts);
      const sanitized = sanitizeErrorForPersistence(err, 200);
      this.options.logger.warn(
        {
          workerId: this.options.workerId,
          outboxId: item.id,
          jobId: item.jobId,
          eventType: item.eventType,
          attempts: item.attempts + 1,
          retryDelayMs,
          errorCode: sanitized.code,
          message: sanitized.message,
        },
        'Outbox job enqueue failed; recording retry backoff',
      );

      return this.options.outboxRepo.recordFailure(this.options.prisma, {
        outboxId: item.id,
        workerId: this.options.workerId,
        currentAttempts: item.attempts,
        maxAttempts: this.options.maxAttempts,
        retryDelayMs,
        error: err,
        now: this.options.now(),
        webhookDeliveryId: item.webhookDeliveryId,
        parentPushId: item.parentPushId,
        eventType: item.eventType,
      });
    }
  }

  private async enqueueWithTimeout(
    eventType: OutboxEventType,
    payload: ReviewJobPayload,
    jobId: string,
  ): Promise<void> {
    let timerId: NodeJS.Timeout | undefined;
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timerId = setTimeout(() => {
        reject(
          new Error(`Outbox enqueue timed out after ${String(this.options.enqueueTimeoutMs)}ms`),
        );
      }, this.options.enqueueTimeoutMs);
      timerId.unref();
    });

    try {
      await Promise.race([this.options.enqueueJob(eventType, payload, jobId), timeoutPromise]);
    } finally {
      if (timerId !== undefined) {
        clearTimeout(timerId);
      }
    }
  }

  private computeBackoffWithJitter(attempts: number): number {
    const exponential = Math.min(
      this.options.maxBackoffMs,
      this.options.baseBackoffMs * 2 ** Math.min(attempts, 16),
    );
    const jitter = Math.floor(
      exponential * 0.25 * Math.min(1, Math.max(0, this.options.jitterFactor())),
    );
    return exponential + jitter;
  }
}

function validateOutboxJobId(jobId: string): { ok: true } | { ok: false; message: string } {
  try {
    assertValidBullMqJobId(jobId);
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      message: err instanceof Error ? err.message : 'Invalid BullMQ jobId',
    };
  }
}
