import type { OutboxEventType, OutboxStatus, Prisma } from '@prisma/client';
import {
  ALL_OUTBOX_EVENT_TYPES,
  normalizeSupportedEventTypes,
} from '../../config/supported-events.js';
import type { PrismaDbClient } from '../../modules/github/installation.repository.js';
import type { OutboxMonitoringMetrics } from '../../types/review.types.js';
import { sanitizeErrorForPersistence } from '../../utils/error-sanitizer.js';

export interface OutboxRecord {
  id: number;
  webhookDeliveryId: number | null;
  parentPushId: string | null;
  eventType: OutboxEventType;
  idempotencyKey: string;
  jobId: string;
  payloadJson: unknown;
  status: OutboxStatus;
  attempts: number;
  nextAttemptAt: Date;
  lockedBy: string | null;
  lockedUntil: Date | null;
  lastError: string | null;
  dispatchedAt: Date | null;
}

export interface CreateOutboxEventInput {
  webhookDeliveryId: number | null;
  parentPushId?: string | null;
  eventType: OutboxEventType;
  idempotencyKey: string;
  jobId: string;
  payloadJson: Prisma.InputJsonValue;
}

const OUTBOX_SELECT = {
  id: true,
  webhookDeliveryId: true,
  parentPushId: true,
  eventType: true,
  idempotencyKey: true,
  jobId: true,
  payloadJson: true,
  status: true,
  attempts: true,
  nextAttemptAt: true,
  lockedBy: true,
  lockedUntil: true,
  lastError: true,
  dispatchedAt: true,
} as const;

/**
 * Persistence and atomic lease-management repository for `review_outbox`.
 */
export class OutboxRepository {
  public async countPending(db: PrismaDbClient): Promise<number> {
    return db.reviewOutbox.count({
      where: { status: 'PENDING' },
    });
  }

  public async findByWebhookDeliveryId(
    db: PrismaDbClient,
    webhookDeliveryId: number,
  ): Promise<OutboxRecord | null> {
    return db.reviewOutbox.findFirst({
      where: { webhookDeliveryId },
      orderBy: { id: 'asc' },
      select: OUTBOX_SELECT,
    });
  }

  public async findByIdempotencyKey(
    db: PrismaDbClient,
    idempotencyKey: string,
  ): Promise<OutboxRecord | null> {
    return db.reviewOutbox.findUnique({
      where: { idempotencyKey },
      select: OUTBOX_SELECT,
    });
  }

  public async hasActiveOrCompletedPrReviewRun(
    db: PrismaDbClient,
    input: {
      repositoryId: number;
      prNumber: number;
      baseSha: string;
      headSha: string;
    },
  ): Promise<boolean> {
    const existing = await db.reviewRun.findUnique({
      where: {
        repositoryId_prNumber_baseSha_headSha: {
          repositoryId: input.repositoryId,
          prNumber: input.prNumber,
          baseSha: input.baseSha,
          headSha: input.headSha,
        },
      },
      select: { status: true },
    });

    if (!existing) {
      return false;
    }

    return (
      existing.status !== 'FAILED_RETRYABLE' &&
      existing.status !== 'FAILED_PERMANENT' &&
      existing.status !== 'SUPERSEDED'
    );
  }

  public async createOutboxEvent(
    db: PrismaDbClient,
    input: CreateOutboxEventInput,
  ): Promise<OutboxRecord> {
    return db.reviewOutbox.create({
      data: {
        webhookDeliveryId: input.webhookDeliveryId,
        parentPushId: input.parentPushId ?? null,
        eventType: input.eventType,
        idempotencyKey: input.idempotencyKey,
        jobId: input.jobId,
        payloadJson: input.payloadJson,
        status: 'PENDING',
      },
      select: OUTBOX_SELECT,
    });
  }

  /**
   * Atomically claims eligible PENDING outbox records using conditional updates inside a transaction
   * so concurrent Outbox Dispatcher loops never double-claim the same item.
   */
  public async claimPendingBatch(
    prisma: Pick<PrismaDbClient, 'reviewOutbox'> & {
      $transaction?: <T>(fn: (tx: Prisma.TransactionClient) => Promise<T>) => Promise<T>;
    },
    input: {
      workerId: string;
      batchSize: number;
      leaseTtlMs: number;
      supportedEventTypes: ReadonlyArray<OutboxEventType>;
      now: Date;
    },
  ): Promise<OutboxRecord[]> {
    const supportedList = normalizeSupportedEventTypes(input.supportedEventTypes);
    if (supportedList.length === 0) {
      return [];
    }

    const runClaim = async (db: PrismaDbClient): Promise<OutboxRecord[]> => {
      const candidates = await db.reviewOutbox.findMany({
        where: {
          status: 'PENDING',
          eventType: { in: supportedList },
          nextAttemptAt: { lte: input.now },
          OR: [{ lockedUntil: null }, { lockedUntil: { lt: input.now } }],
        },
        orderBy: [{ nextAttemptAt: 'asc' }, { id: 'asc' }],
        take: input.batchSize,
        select: OUTBOX_SELECT,
      });

      if (candidates.length === 0) {
        return [];
      }

      const leaseUntil = new Date(input.now.getTime() + input.leaseTtlMs);
      const claimed: OutboxRecord[] = [];

      for (const candidate of candidates) {
        const result = await db.reviewOutbox.updateMany({
          where: {
            id: candidate.id,
            status: 'PENDING',
            eventType: { in: supportedList },
            nextAttemptAt: { lte: input.now },
            OR: [{ lockedUntil: null }, { lockedUntil: { lt: input.now } }],
          },
          data: {
            lockedBy: input.workerId,
            lockedUntil: leaseUntil,
          },
        });

        if (result.count === 1) {
          claimed.push({
            ...candidate,
            lockedBy: input.workerId,
            lockedUntil: leaseUntil,
          });
        }
      }

      return claimed;
    };

    if (typeof prisma.$transaction === 'function') {
      return prisma.$transaction((tx) => runClaim(tx));
    }

    return runClaim(prisma as PrismaDbClient);
  }

  /**
   * Marks an outbox event DISPATCHED and transitions its linked root delivery to QUEUED.
   */
  public async markDispatched(
    prisma: Pick<PrismaDbClient, 'reviewOutbox' | 'webhookDelivery'> & {
      $transaction?: <T>(fn: (tx: Prisma.TransactionClient) => Promise<T>) => Promise<T>;
    },
    input: {
      outboxId: number;
      workerId?: string;
      webhookDeliveryId: number | null;
      dispatchedAt: Date;
    },
  ): Promise<boolean> {
    const runUpdate = async (db: PrismaDbClient): Promise<boolean> => {
      const updated = await db.reviewOutbox.updateMany({
        where: {
          id: input.outboxId,
          status: 'PENDING',
          ...(input.workerId !== undefined ? { lockedBy: input.workerId } : {}),
        },
        data: {
          status: 'DISPATCHED',
          dispatchedAt: input.dispatchedAt,
          lockedBy: null,
          lockedUntil: null,
          lastError: null,
        },
      });

      if (updated.count === 0) {
        return false;
      }

      if (input.webhookDeliveryId !== null) {
        await db.webhookDelivery.updateMany({
          where: {
            id: input.webhookDeliveryId,
            status: 'ACCEPTED',
          },
          data: {
            status: 'QUEUED',
            processedAt: input.dispatchedAt,
          },
        });
      }

      return true;
    };

    if (typeof prisma.$transaction === 'function') {
      return prisma.$transaction((tx) => runUpdate(tx));
    }

    return runUpdate(prisma as PrismaDbClient);
  }

  /**
   * Records a sanitized dispatch failure, releases the active lease, and transitions to
   * FAILED_PERMANENT when maxAttempts is exhausted.
   */
  public async recordFailure(
    prisma: Pick<PrismaDbClient, 'reviewOutbox' | 'webhookDelivery' | 'branchPushCheckpoint'> & {
      $transaction?: <T>(fn: (tx: Prisma.TransactionClient) => Promise<T>) => Promise<T>;
    },
    input: {
      outboxId: number;
      workerId: string;
      currentAttempts: number;
      maxAttempts: number;
      retryDelayMs: number;
      error: unknown;
      now: Date;
      webhookDeliveryId: number | null;
      parentPushId: string | null;
      eventType: OutboxEventType;
      forcePermanent?: boolean;
    },
  ): Promise<'retried' | 'failed_permanent' | 'lease_lost'> {
    const sanitized = sanitizeErrorForPersistence(input.error, 500);
    const nextAttempts = input.currentAttempts + 1;
    const isPermanent = Boolean(input.forcePermanent) || nextAttempts >= input.maxAttempts;
    const nextAttemptAt = new Date(input.now.getTime() + Math.max(0, input.retryDelayMs));

    const runFailure = async (
      db: PrismaDbClient,
    ): Promise<'retried' | 'failed_permanent' | 'lease_lost'> => {
      const updated = await db.reviewOutbox.updateMany({
        where: {
          id: input.outboxId,
          status: 'PENDING',
          lockedBy: input.workerId,
        },
        data: {
          status: isPermanent ? 'FAILED_PERMANENT' : 'PENDING',
          attempts: nextAttempts,
          nextAttemptAt,
          lockedBy: null,
          lockedUntil: null,
          lastError: `${sanitized.code}: ${sanitized.message}`.slice(0, 500),
        },
      });

      if (updated.count === 0) {
        return 'lease_lost';
      }

      if (isPermanent && input.webhookDeliveryId !== null) {
        await db.webhookDelivery.updateMany({
          where: {
            id: input.webhookDeliveryId,
            status: 'ACCEPTED',
          },
          data: {
            status: 'FAILED',
            processedAt: input.now,
            rejectionReason: `${sanitized.code}: ${sanitized.message}`.slice(0, 500),
          },
        });
      }

      if (isPermanent && input.eventType === 'BRANCH_PUSH' && input.parentPushId !== null) {
        await db.branchPushCheckpoint.updateMany({
          where: {
            parentPushId: input.parentPushId,
            status: 'IN_PROGRESS',
          },
          data: {
            status: 'FAILED_PERMANENT',
            lastError: `${sanitized.code}: ${sanitized.message}`.slice(0, 500),
          },
        });
      }

      return isPermanent ? 'failed_permanent' : 'retried';
    };

    if (typeof prisma.$transaction === 'function') {
      return prisma.$transaction((tx) => runFailure(tx));
    }

    return runFailure(prisma as PrismaDbClient);
  }

  public async releaseLease(
    db: PrismaDbClient,
    input: { outboxId: number; workerId: string },
  ): Promise<void> {
    await db.reviewOutbox.updateMany({
      where: {
        id: input.outboxId,
        status: 'PENDING',
        lockedBy: input.workerId,
      },
      data: {
        lockedBy: null,
        lockedUntil: null,
      },
    });
  }

  public async getMetrics(
    db: PrismaDbClient,
    now = new Date(),
    supportedEventTypes: ReadonlyArray<OutboxEventType> = ALL_OUTBOX_EVENT_TYPES,
  ): Promise<OutboxMonitoringMetrics> {
    const supportedList = normalizeSupportedEventTypes(supportedEventTypes);

    const [
      pendingCount,
      supportedPendingCount,
      deferredUnsupportedPendingCount,
      oldestPending,
      oldestSupportedPending,
      failedAttempts,
      expiredLeases,
      continuationEventsPending,
    ] = await Promise.all([
      db.reviewOutbox.count({ where: { status: 'PENDING' } }),
      supportedList.length === 0
        ? Promise.resolve(0)
        : db.reviewOutbox.count({
            where: { status: 'PENDING', eventType: { in: supportedList } },
          }),
      supportedList.length === 0
        ? db.reviewOutbox.count({ where: { status: 'PENDING' } })
        : db.reviewOutbox.count({
            where: { status: 'PENDING', eventType: { notIn: supportedList } },
          }),
      db.reviewOutbox.findFirst({
        where: { status: 'PENDING' },
        orderBy: { createdAt: 'asc' },
        select: { createdAt: true },
      }),
      supportedList.length === 0
        ? Promise.resolve(null)
        : db.reviewOutbox.findFirst({
            where: { status: 'PENDING', eventType: { in: supportedList } },
            orderBy: { createdAt: 'asc' },
            select: { createdAt: true },
          }),
      db.reviewOutbox.count({
        where: { status: 'PENDING', attempts: { gt: 0 } },
      }),
      db.reviewOutbox.count({
        where: {
          status: 'PENDING',
          lockedUntil: { lt: now },
        },
      }),
      db.reviewOutbox.count({
        where: { status: 'PENDING', eventType: 'BRANCH_PUSH_CONTINUE' },
      }),
    ]);

    const oldestPendingAgeSeconds = oldestPending
      ? Math.max(0, Math.floor((now.getTime() - oldestPending.createdAt.getTime()) / 1000))
      : 0;
    const oldestSupportedPendingAgeSeconds = oldestSupportedPending
      ? Math.max(0, Math.floor((now.getTime() - oldestSupportedPending.createdAt.getTime()) / 1000))
      : 0;

    return {
      pendingCount,
      supportedPendingCount,
      deferredUnsupportedPendingCount,
      oldestPendingAgeSeconds,
      oldestSupportedPendingAgeSeconds,
      failedAttempts,
      expiredLeases,
      continuationEventsPending,
    };
  }
}
