import {
  Prisma,
  type BranchPushPhase,
  type BranchPushStatus,
  type OutboxEventType,
  type OutboxStatus,
  type PrismaClient,
  type ReviewRunStatus,
  type WebhookDeliveryStatus,
} from '@prisma/client';
import pino from 'pino';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ALL_OUTBOX_EVENT_TYPES,
  SUPPORTED_EVENT_TYPES,
} from '../../src/config/supported-events.js';
import { BranchPushRepository } from '../../src/database/repositories/branch-push.repository.js';
import { OutboxRepository } from '../../src/database/repositories/outbox.repository.js';
import { WebhookDeliveryRepository } from '../../src/database/repositories/webhook-delivery.repository.js';
import { InstallationRepository } from '../../src/modules/github/installation.repository.js';
import { WebhookAcceptanceService } from '../../src/modules/github/webhook-acceptance.service.js';
import type {
  BranchPushContinueJobPayload,
  BranchPushJobPayload,
  PrReviewJobPayload,
  ReviewJobPayload,
} from '../../src/types/review.types.js';
import { OutboxDispatcher } from '../../src/workers/outbox-dispatcher.js';
import { createWorkerConsumerIfSupported } from '../../src/workers/review.processor.js';

const silentLogger = pino({ level: 'silent' });
const BASE_SHA = '1111111111111111111111111111111111111111';
const HEAD_SHA = '2222222222222222222222222222222222222222';
const PARENT_PUSH_ID = 'c'.repeat(64);

function makePrPayload(prNumber = 1): PrReviewJobPayload {
  return {
    eventType: 'PR_REVIEW',
    deliveryId: `deliv-pr-${String(prNumber)}`,
    installationId: '999',
    githubRepoId: '555',
    repositoryFullName: 'acme/widget',
    owner: 'acme',
    repo: 'widget',
    isPrivate: true,
    prNumber,
    expectedBaseSha: BASE_SHA,
    expectedHeadSha: HEAD_SHA,
    prTitle: `PR ${String(prNumber)}`,
  };
}

function makeBranchPushPayload(): BranchPushJobPayload {
  return {
    eventType: 'BRANCH_PUSH',
    parentPushId: PARENT_PUSH_ID,
    deliveryId: 'deliv-push-1',
    installationId: '999',
    githubRepoId: '555',
    repositoryFullName: 'acme/widget',
    owner: 'acme',
    repo: 'widget',
    pushedBranch: 'main',
    beforeSha: BASE_SHA,
    afterSha: HEAD_SHA,
  };
}

function makeBranchPushContinuePayload(): BranchPushContinueJobPayload {
  return {
    eventType: 'BRANCH_PUSH_CONTINUE',
    parentPushId: PARENT_PUSH_ID,
    installationId: '999',
    githubRepoId: '555',
    repositoryFullName: 'acme/widget',
    owner: 'acme',
    repo: 'widget',
    pushedBranch: 'main',
    beforeSha: BASE_SHA,
    afterSha: HEAD_SHA,
    reconciliationPass: 0,
    nextPage: 2,
  };
}

interface OutboxRow {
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
  createdAt: Date;
}

function createCapabilityTestStore(initialOutbox: OutboxRow[] = []) {
  const outbox: OutboxRow[] = initialOutbox.map((row) => ({ ...row }));
  const deliveries: Array<{
    id: number;
    deliveryId: string;
    eventName: string;
    action: string | null;
    installationId: bigint | null;
    githubRepoId: bigint | null;
    repositoryDbId: number | null;
    prNumber: number | null;
    baseSha: string | null;
    headSha: string | null;
    status: WebhookDeliveryStatus;
    duplicateHitCount: number;
    rejectionReason: string | null;
    receivedAt: Date;
    processedAt: Date | null;
  }> = [];
  const checkpoints: Array<{
    id: number;
    parentPushId: string;
    webhookDeliveryId: number;
    repositoryId: number;
    installationId: bigint;
    pushedBranch: string;
    beforeSha: string;
    afterSha: string;
    phase: BranchPushPhase;
    reconciliationPass: number;
    nextPage: number;
    hasMore: boolean;
    status: BranchPushStatus;
    lastError: string | null;
  }> = [];
  const reviewRuns: Array<{
    repositoryId: number;
    prNumber: number;
    baseSha: string;
    headSha: string;
    status: ReviewRunStatus;
  }> = [];

  let nextId = initialOutbox.reduce((max, r) => Math.max(max, r.id), 0) + 1;

  const matchesEventFilter = (
    rowType: OutboxEventType,
    filter: OutboxEventType | { in?: OutboxEventType[]; notIn?: OutboxEventType[] } | undefined,
  ): boolean => {
    if (filter === undefined) return true;
    if (typeof filter === 'string') return rowType === filter;
    if (filter.in && !filter.in.includes(rowType)) return false;
    if (filter.notIn && filter.notIn.includes(rowType)) return false;
    return true;
  };

  const models = {
    githubInstallation: {
      upsert: () => Promise.resolve({ id: 1 }),
      findUnique: () => Promise.resolve({ id: 1 }),
    },
    repository: {
      upsert: () => Promise.resolve({ id: 1 }),
      findUnique: () => Promise.resolve({ id: 1 }),
    },
    webhookDelivery: {
      findUnique: (args: { where: { deliveryId: string } }) =>
        Promise.resolve(deliveries.find((d) => d.deliveryId === args.where.deliveryId) ?? null),
      create: (args: {
        data: Omit<(typeof deliveries)[number], 'id' | 'duplicateHitCount' | 'receivedAt'>;
      }) => {
        if (deliveries.some((d) => d.deliveryId === args.data.deliveryId)) {
          return Promise.reject(
            new Prisma.PrismaClientKnownRequestError('Dup', {
              code: 'P2002',
              clientVersion: '6.19.3',
            }),
          );
        }
        const row = { id: nextId++, duplicateHitCount: 0, receivedAt: new Date(), ...args.data };
        deliveries.push(row);
        return Promise.resolve(row);
      },
      update: (args: { where: { deliveryId: string }; data: Record<string, unknown> }) => {
        const found = deliveries.find((d) => d.deliveryId === args.where.deliveryId);
        if (!found) return Promise.reject(new Error('Missing'));
        Object.assign(found, args.data);
        return Promise.resolve(found);
      },
      updateMany: (args: {
        where: { id?: number; status?: WebhookDeliveryStatus };
        data: Partial<(typeof deliveries)[number]>;
      }) => {
        let count = 0;
        for (const d of deliveries) {
          if (args.where.id !== undefined && d.id !== args.where.id) continue;
          if (args.where.status !== undefined && d.status !== args.where.status) continue;
          Object.assign(d, args.data);
          count += 1;
        }
        return Promise.resolve({ count });
      },
    },
    branchPushCheckpoint: {
      findUnique: (args: { where: { parentPushId: string } }) =>
        Promise.resolve(
          checkpoints.find((c) => c.parentPushId === args.where.parentPushId) ?? null,
        ),
      create: (args: { data: Omit<(typeof checkpoints)[number], 'id' | 'lastError'> }) => {
        const created = { id: nextId++, lastError: null, ...args.data };
        checkpoints.push(created);
        return Promise.resolve(created);
      },
      updateMany: () => Promise.resolve({ count: 0 }),
    },
    reviewOutbox: {
      count: (args?: {
        where?: {
          status?: OutboxStatus;
          attempts?: { gt: number };
          lockedUntil?: { lt: Date };
          eventType?: OutboxEventType | { in?: OutboxEventType[]; notIn?: OutboxEventType[] };
        };
      }) => {
        const total = outbox.filter((o) => {
          if (args?.where?.status && o.status !== args.where.status) return false;
          if (!matchesEventFilter(o.eventType, args?.where?.eventType)) return false;
          if (args?.where?.attempts?.gt !== undefined && o.attempts <= args.where.attempts.gt)
            return false;
          if (
            args?.where?.lockedUntil?.lt &&
            (o.lockedUntil === null || o.lockedUntil >= args.where.lockedUntil.lt)
          )
            return false;
          return true;
        }).length;
        return Promise.resolve(total);
      },
      findFirst: (args: {
        where: {
          webhookDeliveryId?: number;
          status?: OutboxStatus;
          eventType?: OutboxEventType | { in?: OutboxEventType[] };
        };
      }) => {
        const matches = outbox
          .filter((o) => {
            if (
              args.where.webhookDeliveryId !== undefined &&
              o.webhookDeliveryId !== args.where.webhookDeliveryId
            )
              return false;
            if (args.where.status !== undefined && o.status !== args.where.status) return false;
            if (!matchesEventFilter(o.eventType, args.where.eventType)) return false;
            return true;
          })
          .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
        return Promise.resolve(matches[0] ?? null);
      },
      findUnique: (args: { where: { idempotencyKey: string } }) =>
        Promise.resolve(outbox.find((o) => o.idempotencyKey === args.where.idempotencyKey) ?? null),
      findMany: (args: {
        where: {
          status: OutboxStatus;
          eventType?: { in?: OutboxEventType[] };
          nextAttemptAt: { lte: Date };
          OR: Array<{ lockedUntil: null } | { lockedUntil: { lt: Date } }>;
        };
        take: number;
      }) => {
        const secondClause = args.where.OR[1];
        const expiredBefore =
          secondClause && 'lockedUntil' in secondClause && secondClause.lockedUntil
            ? secondClause.lockedUntil.lt.getTime()
            : undefined;
        return Promise.resolve(
          outbox
            .filter(
              (o) =>
                o.status === args.where.status &&
                matchesEventFilter(o.eventType, args.where.eventType) &&
                o.nextAttemptAt.getTime() <= args.where.nextAttemptAt.lte.getTime() &&
                (o.lockedUntil === null ||
                  (expiredBefore !== undefined && o.lockedUntil.getTime() < expiredBefore)),
            )
            .sort((a, b) => a.nextAttemptAt.getTime() - b.nextAttemptAt.getTime() || a.id - b.id)
            .slice(0, args.take),
        );
      },
      create: (args: {
        data: {
          webhookDeliveryId: number | null;
          parentPushId: string | null;
          eventType: OutboxEventType;
          idempotencyKey: string;
          jobId: string;
          payloadJson: unknown;
          status: OutboxStatus;
        };
      }) => {
        const row: OutboxRow = {
          id: nextId++,
          ...args.data,
          attempts: 0,
          nextAttemptAt: new Date('2026-01-01T00:00:00.000Z'),
          lockedBy: null,
          lockedUntil: null,
          lastError: null,
          dispatchedAt: null,
          createdAt: new Date('2026-01-01T00:00:00.000Z'),
        };
        outbox.push(row);
        return Promise.resolve(row);
      },
      updateMany: (args: {
        where: {
          id?: number;
          status?: OutboxStatus;
          eventType?: { in?: OutboxEventType[] };
          nextAttemptAt?: { lte: Date };
          OR?: Array<{ lockedUntil: null } | { lockedUntil: { lt: Date } }>;
          lockedBy?: string;
        };
        data: Partial<OutboxRow>;
      }) => {
        let count = 0;
        for (const o of outbox) {
          if (args.where.id !== undefined && o.id !== args.where.id) continue;
          if (args.where.status !== undefined && o.status !== args.where.status) continue;
          if (!matchesEventFilter(o.eventType, args.where.eventType)) continue;
          if (args.where.lockedBy !== undefined && o.lockedBy !== args.where.lockedBy) continue;
          if (
            args.where.nextAttemptAt?.lte &&
            o.nextAttemptAt.getTime() > args.where.nextAttemptAt.lte.getTime()
          )
            continue;
          if (args.where.OR) {
            const expiredBefore = args.where.OR[1]?.lockedUntil?.lt;
            const unlockedOrExpired =
              o.lockedUntil === null ||
              (expiredBefore !== undefined && o.lockedUntil.getTime() < expiredBefore.getTime());
            if (!unlockedOrExpired) continue;
          }
          Object.assign(o, args.data);
          count += 1;
        }
        return Promise.resolve({ count });
      },
    },
    reviewRun: {
      findUnique: () => Promise.resolve(null),
    },
  };

  const db = {
    ...models,
    $transaction: async <T>(fn: (tx: typeof models) => Promise<T>): Promise<T> => fn(models),
  };

  return {
    prisma: db as unknown as PrismaClient,
    outbox,
    deliveries,
    checkpoints,
    reviewRuns,
  };
}

describe('Capability-Aware Outbox Dispatch & Independent Consumer Rollout', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('enables PR_REVIEW, BRANCH_PUSH, and BRANCH_PUSH_CONTINUE in Milestone 6', () => {
    expect(SUPPORTED_EVENT_TYPES).toEqual(['PR_REVIEW', 'BRANCH_PUSH', 'BRANCH_PUSH_CONTINUE']);
    expect(ALL_OUTBOX_EVENT_TYPES).toEqual(['PR_REVIEW', 'BRANCH_PUSH', 'BRANCH_PUSH_CONTINUE']);
  });

  it('dispatches PR_REVIEW while keeping BRANCH_PUSH and BRANCH_PUSH_CONTINUE PENDING when only PR_REVIEW is supported', async () => {
    const t0 = new Date('2026-01-01T00:00:00.000Z');
    const store = createCapabilityTestStore([
      {
        id: 1,
        webhookDeliveryId: 101,
        parentPushId: null,
        eventType: 'PR_REVIEW',
        idempotencyKey: 'k_pr_1',
        jobId: `pr_review_r555_p1_b${BASE_SHA}_h${HEAD_SHA}`,
        payloadJson: makePrPayload(1),
        status: 'PENDING',
        attempts: 0,
        nextAttemptAt: t0,
        lockedBy: null,
        lockedUntil: null,
        lastError: null,
        dispatchedAt: null,
        createdAt: t0,
      },
      {
        id: 2,
        webhookDeliveryId: 102,
        parentPushId: PARENT_PUSH_ID,
        eventType: 'BRANCH_PUSH',
        idempotencyKey: `push_${PARENT_PUSH_ID}`,
        jobId: `pr_push_r555_p${PARENT_PUSH_ID}`,
        payloadJson: makeBranchPushPayload(),
        status: 'PENDING',
        attempts: 0,
        nextAttemptAt: t0,
        lockedBy: null,
        lockedUntil: null,
        lastError: null,
        dispatchedAt: null,
        createdAt: t0,
      },
      {
        id: 3,
        webhookDeliveryId: null,
        parentPushId: PARENT_PUSH_ID,
        eventType: 'BRANCH_PUSH_CONTINUE',
        idempotencyKey: `cont_${PARENT_PUSH_ID}_0_2`,
        jobId: `pr_push_cont_r555_p${PARENT_PUSH_ID.slice(0, 12)}_ps0_pg2`,
        payloadJson: makeBranchPushContinuePayload(),
        status: 'PENDING',
        attempts: 0,
        nextAttemptAt: t0,
        lockedBy: null,
        lockedUntil: null,
        lastError: null,
        dispatchedAt: null,
        createdAt: t0,
      },
    ]);
    store.deliveries.push(
      {
        id: 101,
        deliveryId: 'deliv-pr-1',
        eventName: 'pull_request',
        action: 'opened',
        installationId: 999n,
        githubRepoId: 555n,
        repositoryDbId: 1,
        prNumber: 1,
        baseSha: BASE_SHA,
        headSha: HEAD_SHA,
        status: 'ACCEPTED',
        duplicateHitCount: 0,
        rejectionReason: null,
        receivedAt: t0,
        processedAt: null,
      },
      {
        id: 102,
        deliveryId: 'deliv-push-1',
        eventName: 'push',
        action: null,
        installationId: 999n,
        githubRepoId: 555n,
        repositoryDbId: 1,
        prNumber: null,
        baseSha: BASE_SHA,
        headSha: HEAD_SHA,
        status: 'ACCEPTED',
        duplicateHitCount: 0,
        rejectionReason: null,
        receivedAt: t0,
        processedAt: null,
      },
    );

    const queue = new Map<string, ReviewJobPayload>();
    const outboxRepo = new OutboxRepository();
    const dispatcher = new OutboxDispatcher({
      workerId: 'partial-cap-worker',
      prisma: store.prisma,
      outboxRepo,
      supportedEventTypes: ['PR_REVIEW'],
      enqueueJob: (_type, payload, jobId) => {
        queue.set(jobId, payload);
        return Promise.resolve();
      },
      pollIntervalMs: 5000,
      batchSize: 10,
      leaseTtlMs: 30000,
      maxAttempts: 5,
      logger: silentLogger,
      now: () => new Date('2026-01-01T00:01:00.000Z'),
    });

    const prHandler = vi.fn(() => Promise.resolve());
    let capturedProcessor:
      | ((job: {
          id: string;
          name: string;
          attemptsMade: number;
          data: ReviewJobPayload;
        }) => Promise<unknown>)
      | undefined;
    const consumerResult = createWorkerConsumerIfSupported({
      queueName: 'pr-reviews',
      handlers: { PR_REVIEW: prHandler },
      supportedEventTypes: ['PR_REVIEW'],
      logger: silentLogger,
      consumerFactory: ({ processor }) => {
        capturedProcessor = processor as typeof capturedProcessor;
        return { close: () => Promise.resolve() };
      },
    });
    expect(consumerResult.started).toBe(true);
    expect(consumerResult.supportedJobTypes).toEqual(['PR_REVIEW']);

    const cycle = await dispatcher.pollOnce();
    expect(cycle).toEqual({
      claimed: 1,
      dispatched: 1,
      retried: 0,
      failedPermanent: 0,
      releasedOnShutdown: 0,
    });

    // Only PR_REVIEW dispatched & consumed; deferred rows stayed strictly PENDING with 0 attempts
    expect(queue.size).toBe(1);
    expect(store.outbox[0]?.status).toBe('DISPATCHED');
    expect(store.deliveries[0]?.status).toBe('QUEUED');

    expect(store.outbox[1]?.status).toBe('PENDING');
    expect(store.outbox[1]?.attempts).toBe(0);
    expect(store.outbox[1]?.lockedBy).toBeNull();
    expect(store.deliveries[1]?.status).toBe('ACCEPTED');

    expect(store.outbox[2]?.status).toBe('PENDING');
    expect(store.outbox[2]?.attempts).toBe(0);
    expect(store.outbox[2]?.lockedBy).toBeNull();

    const queuedPr = [...queue.entries()][0];
    if (!queuedPr) {
      throw new Error('Expected queued PR entry');
    }
    await capturedProcessor?.({
      id: queuedPr[0],
      name: 'PR_REVIEW',
      attemptsMade: 0,
      data: queuedPr[1],
    });
    expect(prHandler).toHaveBeenCalledTimes(1);
  });

  it('prevents deferred unsupported rows from blocking PR_REVIEW dispatch even ahead in queue order', async () => {
    const older = new Date('2026-01-01T00:00:00.000Z');
    const newer = new Date('2026-01-01T00:10:00.000Z');

    // Fill ids 1..5 with earlier BRANCH_PUSH & BRANCH_PUSH_CONTINUE exceeding batchSize=2,
    // followed by a newer PR_REVIEW at id=6.
    const rows: OutboxRow[] = [
      {
        id: 1,
        webhookDeliveryId: null,
        parentPushId: PARENT_PUSH_ID,
        eventType: 'BRANCH_PUSH',
        idempotencyKey: 'push_old_1',
        jobId: `pr_push_r555_p${PARENT_PUSH_ID}`,
        payloadJson: makeBranchPushPayload(),
        status: 'PENDING',
        attempts: 0,
        nextAttemptAt: older,
        lockedBy: null,
        lockedUntil: null,
        lastError: null,
        dispatchedAt: null,
        createdAt: older,
      },
      {
        id: 2,
        webhookDeliveryId: null,
        parentPushId: PARENT_PUSH_ID,
        eventType: 'BRANCH_PUSH_CONTINUE',
        idempotencyKey: 'cont_old_2',
        jobId: `pr_push_cont_r555_p${PARENT_PUSH_ID.slice(0, 12)}_ps0_pg2`,
        payloadJson: makeBranchPushContinuePayload(),
        status: 'PENDING',
        attempts: 0,
        nextAttemptAt: older,
        lockedBy: null,
        lockedUntil: null,
        lastError: null,
        dispatchedAt: null,
        createdAt: older,
      },
      {
        id: 3,
        webhookDeliveryId: null,
        parentPushId: PARENT_PUSH_ID,
        eventType: 'BRANCH_PUSH',
        idempotencyKey: 'push_old_3',
        jobId: `pr_push_r555_p${'d'.repeat(64)}`,
        payloadJson: makeBranchPushPayload(),
        status: 'PENDING',
        attempts: 0,
        nextAttemptAt: older,
        lockedBy: null,
        lockedUntil: null,
        lastError: null,
        dispatchedAt: null,
        createdAt: older,
      },
      {
        id: 4,
        webhookDeliveryId: null,
        parentPushId: null,
        eventType: 'PR_REVIEW',
        idempotencyKey: 'pr_new_4',
        jobId: `pr_review_r555_p4_b${BASE_SHA}_h${HEAD_SHA}`,
        payloadJson: makePrPayload(4),
        status: 'PENDING',
        attempts: 0,
        nextAttemptAt: newer,
        lockedBy: null,
        lockedUntil: null,
        lastError: null,
        dispatchedAt: null,
        createdAt: newer,
      },
    ];

    const store = createCapabilityTestStore(rows);
    const dispatchedIds: string[] = [];
    const dispatcher = new OutboxDispatcher({
      workerId: 'no-starve-worker',
      prisma: store.prisma,
      outboxRepo: new OutboxRepository(),
      supportedEventTypes: ['PR_REVIEW'],
      enqueueJob: (_type, _payload, id) => {
        dispatchedIds.push(id);
        return Promise.resolve();
      },
      pollIntervalMs: 5000,
      batchSize: 2, // Strictly smaller than number of deferred rows!
      leaseTtlMs: 30000,
      maxAttempts: 5,
      logger: silentLogger,
      now: () => newer,
    });

    const cycle = await dispatcher.pollOnce();
    expect(cycle.dispatched).toBe(1);
    expect(dispatchedIds).toEqual([`pr_review_r555_p4_b${BASE_SHA}_h${HEAD_SHA}`]);
    expect(store.outbox.slice(0, 3).every((r) => r.status === 'PENDING')).toBe(true);
  });

  it('makes previously deferred pending events dispatchable immediately when their handler is enabled', async () => {
    const t0 = new Date('2026-01-01T00:00:00.000Z');
    const store = createCapabilityTestStore([
      {
        id: 1,
        webhookDeliveryId: null,
        parentPushId: PARENT_PUSH_ID,
        eventType: 'BRANCH_PUSH',
        idempotencyKey: 'push_deferred',
        jobId: `pr_push_r555_p${PARENT_PUSH_ID}`,
        payloadJson: makeBranchPushPayload(),
        status: 'PENDING',
        attempts: 0,
        nextAttemptAt: t0,
        lockedBy: null,
        lockedUntil: null,
        lastError: null,
        dispatchedAt: null,
        createdAt: t0,
      },
      {
        id: 2,
        webhookDeliveryId: null,
        parentPushId: PARENT_PUSH_ID,
        eventType: 'BRANCH_PUSH_CONTINUE',
        idempotencyKey: 'cont_deferred',
        jobId: `pr_push_cont_r555_p${PARENT_PUSH_ID.slice(0, 12)}_ps0_pg2`,
        payloadJson: makeBranchPushContinuePayload(),
        status: 'PENDING',
        attempts: 0,
        nextAttemptAt: t0,
        lockedBy: null,
        lockedUntil: null,
        lastError: null,
        dispatchedAt: null,
        createdAt: t0,
      },
    ]);

    const dispatched: string[] = [];
    const enqueueJob = (_type: OutboxEventType, _payload: ReviewJobPayload, id: string) => {
      dispatched.push(id);
      return Promise.resolve();
    };
    const outboxRepo = new OutboxRepository();

    // Deploy 1: PR_REVIEW only -> neither pending event dispatched
    const d1 = new OutboxDispatcher({
      workerId: 'deploy-m3',
      prisma: store.prisma,
      outboxRepo,
      supportedEventTypes: ['PR_REVIEW'],
      enqueueJob,
      pollIntervalMs: 5000,
      batchSize: 10,
      leaseTtlMs: 30000,
      maxAttempts: 5,
      logger: silentLogger,
      now: () => t0,
    });
    expect((await d1.pollOnce()).dispatched).toBe(0);

    // Deploy 2: Enable BRANCH_PUSH independently -> BRANCH_PUSH dispatches while CONTINUE stays PENDING
    const d2 = new OutboxDispatcher({
      workerId: 'deploy-m3b',
      prisma: store.prisma,
      outboxRepo,
      supportedEventTypes: ['PR_REVIEW', 'BRANCH_PUSH'],
      enqueueJob,
      pollIntervalMs: 5000,
      batchSize: 10,
      leaseTtlMs: 30000,
      maxAttempts: 5,
      logger: silentLogger,
      now: () => t0,
    });
    expect((await d2.pollOnce()).dispatched).toBe(1);
    expect(store.outbox[0]?.status).toBe('DISPATCHED');
    expect(store.outbox[1]?.status).toBe('PENDING');

    // Deploy 3: Enable BRANCH_PUSH_CONTINUE -> drains final item
    const d3 = new OutboxDispatcher({
      workerId: 'deploy-full',
      prisma: store.prisma,
      outboxRepo,
      supportedEventTypes: ALL_OUTBOX_EVENT_TYPES,
      enqueueJob,
      pollIntervalMs: 5000,
      batchSize: 10,
      leaseTtlMs: 30000,
      maxAttempts: 5,
      logger: silentLogger,
      now: () => t0,
    });
    expect((await d3.pollOnce()).dispatched).toBe(1);
    expect(store.outbox[1]?.status).toBe('DISPATCHED');
    expect(dispatched).toHaveLength(2);
  });

  it('does NOT spin in a rapid retry loop when polling with deferred unsupported events present', async () => {
    vi.useFakeTimers();
    const t0 = new Date('2026-01-01T00:00:00.000Z');
    const store = createCapabilityTestStore([
      {
        id: 1,
        webhookDeliveryId: null,
        parentPushId: PARENT_PUSH_ID,
        eventType: 'BRANCH_PUSH',
        idempotencyKey: 'push_wait',
        jobId: `pr_push_r555_p${PARENT_PUSH_ID}`,
        payloadJson: makeBranchPushPayload(),
        status: 'PENDING',
        attempts: 0,
        nextAttemptAt: t0,
        lockedBy: null,
        lockedUntil: null,
        lastError: null,
        dispatchedAt: null,
        createdAt: t0,
      },
    ]);

    const outboxRepo = new OutboxRepository();
    const claimSpy = vi.spyOn(outboxRepo, 'claimPendingBatch');
    const enqueueSpy = vi.fn(() => Promise.resolve());

    const dispatcher = new OutboxDispatcher({
      workerId: 'timer-worker',
      prisma: store.prisma,
      outboxRepo,
      supportedEventTypes: ['PR_REVIEW'],
      enqueueJob: enqueueSpy,
      pollIntervalMs: 5000,
      batchSize: 10,
      leaseTtlMs: 30000,
      maxAttempts: 5,
      logger: silentLogger,
      now: () => t0,
    });

    dispatcher.start();
    // Flush initial immediate poll timer (0ms)
    await vi.advanceTimersByTimeAsync(50);
    expect(claimSpy).toHaveBeenCalledTimes(1);

    // Advance 4800ms (< 5000ms pollIntervalMs): zero rapid spinning polls occurred!
    await vi.advanceTimersByTimeAsync(4800);
    expect(claimSpy).toHaveBeenCalledTimes(1);

    // Cross 5000ms interval -> exactly 1 scheduled poll executes
    await vi.advanceTimersByTimeAsync(250);
    expect(claimSpy).toHaveBeenCalledTimes(2);
    expect(enqueueSpy).not.toHaveBeenCalled();
    expect(store.outbox[0]?.status).toBe('PENDING');
    expect(store.outbox[0]?.attempts).toBe(0);

    await dispatcher.stop();
  });

  it('preserves idempotent duplicate dispatch and defers fast-path enqueueing for unsupported events in WebhookAcceptanceService', async () => {
    const now = new Date('2026-01-01T00:00:00.000Z');
    const store = createCapabilityTestStore();
    const bullWaiting = new Set<string>();
    const enqueueCalls: string[] = [];

    const outboxRepo = new OutboxRepository();
    const acceptance = new WebhookAcceptanceService({
      prisma: store.prisma,
      installationRepo: new InstallationRepository(),
      deliveryRepo: new WebhookDeliveryRepository(),
      branchPushRepo: new BranchPushRepository(),
      outboxRepo,
      maxOutboxPending: 100,
      supportedEventTypes: ['PR_REVIEW'], // Partial single-capability configuration test (M3 enables BRANCH_PUSH + BRANCH_PUSH_CONTINUE)
      enqueueJob: (_type, _payload, jobId) => {
        enqueueCalls.push(jobId);
        bullWaiting.add(jobId);
        return Promise.resolve();
      },
      logger: silentLogger,
      now: () => now,
    });

    // 1. Incoming BRANCH_PUSH webhook succeeds 202 and commits durable PENDING outbox, skipping BullMQ fast-path
    const pushOutcome = await acceptance.acceptEvent({
      kind: 'push',
      deliveryId: 'push-cap-1',
      eventName: 'push',
      repository: {
        installationId: 999n,
        githubRepoId: 555n,
        installationIdStr: '999',
        githubRepoIdStr: '555',
        owner: 'acme',
        name: 'widget',
        fullName: 'acme/widget',
        isPrivate: false,
        defaultBranch: 'main',
        accountType: 'Organization',
      },
      ref: 'refs/heads/main',
      pushedBranch: 'main',
      beforeSha: BASE_SHA,
      afterSha: HEAD_SHA,
      forced: false,
      parentPushId: PARENT_PUSH_ID,
      jobId: `pr_push_r555_p${PARENT_PUSH_ID}`,
    });
    expect(pushOutcome.httpStatus).toBe(202);
    expect(pushOutcome.body.status).toBe('accepted_pending_dispatch');
    expect(enqueueCalls).toHaveLength(0);
    expect(store.outbox[0]?.status).toBe('PENDING');

    // 2. Same deliveryId retry while PENDING still recovers safely without marking QUEUED or discarding
    const pushRetry = await acceptance.acceptEvent({
      kind: 'push',
      deliveryId: 'push-cap-1',
      eventName: 'push',
      repository: {
        installationId: 999n,
        githubRepoId: 555n,
        installationIdStr: '999',
        githubRepoIdStr: '555',
        owner: 'acme',
        name: 'widget',
        fullName: 'acme/widget',
        isPrivate: false,
        defaultBranch: 'main',
        accountType: 'Organization',
      },
      ref: 'refs/heads/main',
      pushedBranch: 'main',
      beforeSha: BASE_SHA,
      afterSha: HEAD_SHA,
      forced: false,
      parentPushId: PARENT_PUSH_ID,
      jobId: `pr_push_r555_p${PARENT_PUSH_ID}`,
    });
    expect(pushRetry.httpStatus).toBe(202);
    expect(enqueueCalls).toHaveLength(0);

    // 3. Incoming supported PR_REVIEW fast-paths to BullMQ cleanly; re-dispatch stays idempotent
    const prEvent = {
      kind: 'pull_request' as const,
      deliveryId: 'pr-cap-1',
      eventName: 'pull_request' as const,
      action: 'opened' as const,
      repository: {
        installationId: 999n,
        githubRepoId: 555n,
        installationIdStr: '999',
        githubRepoIdStr: '555',
        owner: 'acme',
        name: 'widget',
        fullName: 'acme/widget',
        isPrivate: true,
        defaultBranch: 'main',
        accountType: 'Organization',
      },
      prNumber: 77,
      prTitle: 'Supported PR',
      baseBranch: 'main',
      baseSha: BASE_SHA,
      headSha: HEAD_SHA,
      jobId: `pr_review_r555_p77_b${BASE_SHA}_h${HEAD_SHA}`,
    };
    const prOutcome = await acceptance.acceptEvent(prEvent);
    expect(prOutcome.httpStatus).toBe(202);
    expect(prOutcome.body.status).toBe('queued');
    expect(bullWaiting.size).toBe(1);

    // Distinct deliveryId for same PR SHAs -> DEDUPLICATED idempotently
    const prDup = await acceptance.acceptEvent({ ...prEvent, deliveryId: 'pr-cap-2' });
    expect(prDup.httpStatus).toBe(200);
    expect(prDup.body.status).toBe('deduplicated');
    expect(enqueueCalls).toHaveLength(1);
  });

  it('distinguishes supportedPendingCount and oldestSupportedPendingAgeSeconds from deferredUnsupportedPendingCount in Outbox metrics', async () => {
    const now = new Date('2026-01-01T00:02:00.000Z');
    const store = createCapabilityTestStore([
      {
        id: 1,
        webhookDeliveryId: null,
        parentPushId: PARENT_PUSH_ID,
        eventType: 'BRANCH_PUSH',
        idempotencyKey: 'k_push',
        jobId: `pr_push_r555_p${PARENT_PUSH_ID}`,
        payloadJson: {},
        status: 'PENDING',
        attempts: 0,
        nextAttemptAt: now,
        lockedBy: null,
        lockedUntil: null,
        lastError: null,
        dispatchedAt: null,
        createdAt: new Date('2026-01-01T00:00:00.000Z'), // 120s old
      },
      {
        id: 2,
        webhookDeliveryId: null,
        parentPushId: PARENT_PUSH_ID,
        eventType: 'BRANCH_PUSH_CONTINUE',
        idempotencyKey: 'k_cont',
        jobId: 'pr_push_cont_r555_paaaaaaaaaaaa_ps0_pg2',
        payloadJson: {},
        status: 'PENDING',
        attempts: 0,
        nextAttemptAt: now,
        lockedBy: null,
        lockedUntil: null,
        lastError: null,
        dispatchedAt: null,
        createdAt: new Date('2026-01-01T00:00:30.000Z'), // 90s old
      },
      {
        id: 3,
        webhookDeliveryId: null,
        parentPushId: null,
        eventType: 'PR_REVIEW',
        idempotencyKey: 'k_pr',
        jobId: `pr_review_r555_p3_b${BASE_SHA}_h${HEAD_SHA}`,
        payloadJson: {},
        status: 'PENDING',
        attempts: 0,
        nextAttemptAt: now,
        lockedBy: null,
        lockedUntil: null,
        lastError: null,
        dispatchedAt: null,
        createdAt: new Date('2026-01-01T00:01:50.000Z'), // 10s old
      },
    ]);

    const outboxRepo = new OutboxRepository();
    const metricsPrOnly = await outboxRepo.getMetrics(store.prisma, now, ['PR_REVIEW']);
    expect(metricsPrOnly).toEqual({
      pendingCount: 3,
      supportedPendingCount: 1,
      deferredUnsupportedPendingCount: 2,
      oldestPendingAgeSeconds: 120,
      oldestSupportedPendingAgeSeconds: 10,
      failedAttempts: 0,
      expiredLeases: 0,
      continuationEventsPending: 1,
    });

    const metricsM2 = await outboxRepo.getMetrics(store.prisma, now, []);
    expect(metricsM2).toEqual({
      pendingCount: 3,
      supportedPendingCount: 0,
      deferredUnsupportedPendingCount: 3,
      oldestPendingAgeSeconds: 120,
      oldestSupportedPendingAgeSeconds: 0,
      failedAttempts: 0,
      expiredLeases: 0,
      continuationEventsPending: 1,
    });
  });
});
