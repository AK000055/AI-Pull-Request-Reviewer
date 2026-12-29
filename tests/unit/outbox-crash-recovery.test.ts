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
import { describe, expect, it, vi } from 'vitest';
import { ALL_OUTBOX_EVENT_TYPES } from '../../src/config/supported-events.js';
import { BranchPushRepository } from '../../src/database/repositories/branch-push.repository.js';
import { OutboxRepository } from '../../src/database/repositories/outbox.repository.js';
import { WebhookDeliveryRepository } from '../../src/database/repositories/webhook-delivery.repository.js';
import { InstallationRepository } from '../../src/modules/github/installation.repository.js';
import { WebhookAcceptanceService } from '../../src/modules/github/webhook-acceptance.service.js';
import type { ParsedPullRequestWebhookEvent } from '../../src/modules/github/webhook-events.js';
import type { ReviewJobPayload } from '../../src/types/review.types.js';
import { OutboxDispatcher } from '../../src/workers/outbox-dispatcher.js';

const silentLogger = pino({ level: 'silent' });
const BASE_SHA = '1111111111111111111111111111111111111111';
const HEAD_SHA = '2222222222222222222222222222222222222222';

function mustAt<T>(items: ReadonlyArray<T>, index: number): T {
  const item = items[index];
  if (item === undefined) {
    throw new Error(`Expected element at index ${String(index)}`);
  }
  return item;
}

function makePrEvent(deliveryId: string, prNumber = 88): ParsedPullRequestWebhookEvent {
  return {
    kind: 'pull_request',
    deliveryId,
    eventName: 'pull_request',
    action: 'opened',
    repository: {
      installationId: 777n,
      githubRepoId: 555n,
      installationIdStr: '777',
      githubRepoIdStr: '555',
      owner: 'acme',
      name: 'widget',
      fullName: 'acme/widget',
      isPrivate: true,
      defaultBranch: 'main',
      accountType: 'Organization',
    },
    prNumber,
    prTitle: 'Crash recovery test PR',
    baseBranch: 'main',
    baseSha: BASE_SHA,
    headSha: HEAD_SHA,
    jobId: `pr_review_r555_p${String(prNumber)}_b${BASE_SHA}_h${HEAD_SHA}`,
  };
}

/**
 * Deterministic BullMQ Queue test double tracking `waiting`, `completed`, and `failed` buckets
 * keyed by deterministic jobId. Models BullMQ deduplication when an existing jobId is retained.
 */
class BullMqQueueDouble {
  public readonly waiting = new Map<
    string,
    { eventType: OutboxEventType; payload: ReviewJobPayload }
  >();
  public readonly completed = new Map<
    string,
    { eventType: OutboxEventType; payload: ReviewJobPayload }
  >();
  public readonly failed = new Map<
    string,
    { eventType: OutboxEventType; payload: ReviewJobPayload }
  >();
  public addCalls = 0;

  public add(eventType: OutboxEventType, payload: ReviewJobPayload, jobId: string): Promise<void> {
    this.addCalls += 1;
    if (this.waiting.has(jobId) || this.completed.has(jobId) || this.failed.has(jobId)) {
      return Promise.resolve();
    }
    this.waiting.set(jobId, { eventType, payload });
    return Promise.resolve();
  }

  public moveWaitingToCompleted(jobId: string): void {
    const job = this.waiting.get(jobId);
    if (!job) throw new Error(`Missing waiting job ${jobId}`);
    this.waiting.delete(jobId);
    this.completed.set(jobId, job);
  }

  public moveWaitingToFailed(jobId: string): void {
    const job = this.waiting.get(jobId);
    if (!job) throw new Error(`Missing waiting job ${jobId}`);
    this.waiting.delete(jobId);
    this.failed.set(jobId, job);
  }
}

function createTransactionalCrashStore() {
  const installations: Array<{
    id: number;
    installationId: bigint;
    accountLogin: string;
    accountType: string;
    status: string;
  }> = [];
  const repositories: Array<{
    id: number;
    githubRepoId: bigint;
    installationDbId: number;
    owner: string;
    name: string;
    fullName: string;
    isPrivate: boolean;
    defaultBranch: string;
  }> = [];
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
  const outbox: Array<{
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
  }> = [];
  const reviewRuns: Array<{
    repositoryId: number;
    prNumber: number;
    baseSha: string;
    headSha: string;
    status: ReviewRunStatus;
  }> = [];

  let nextId = 1;
  const p2002 = () =>
    new Prisma.PrismaClientKnownRequestError('Duplicate', {
      code: 'P2002',
      clientVersion: '6.19.3',
    });

  const models = {
    githubInstallation: {
      upsert: (args: {
        where: { installationId: bigint };
        update: { accountLogin: string; accountType: string };
        create: {
          installationId: bigint;
          accountLogin: string;
          accountType: string;
          status: string;
        };
      }) => {
        const existing = installations.find((i) => i.installationId === args.where.installationId);
        if (existing) {
          Object.assign(existing, args.update);
          return Promise.resolve({ id: existing.id });
        }
        const created = { id: nextId++, ...args.create };
        installations.push(created);
        return Promise.resolve({ id: created.id });
      },
      findUnique: (args: { where: { installationId: bigint } }) =>
        Promise.resolve(
          installations.find((i) => i.installationId === args.where.installationId) ?? null,
        ),
    },
    repository: {
      upsert: (args: {
        where: { githubRepoId: bigint };
        update: Record<string, unknown>;
        create: {
          githubRepoId: bigint;
          installationDbId: number;
          owner: string;
          name: string;
          fullName: string;
          isPrivate: boolean;
          defaultBranch: string;
        };
      }) => {
        const existing = repositories.find((r) => r.githubRepoId === args.where.githubRepoId);
        if (existing) {
          Object.assign(existing, args.update);
          return Promise.resolve({ id: existing.id });
        }
        const created = { id: nextId++, ...args.create };
        repositories.push(created);
        return Promise.resolve({ id: created.id });
      },
      findUnique: (args: { where: { githubRepoId: bigint } }) =>
        Promise.resolve(
          repositories.find((r) => r.githubRepoId === args.where.githubRepoId) ?? null,
        ),
    },
    webhookDelivery: {
      findUnique: (args: { where: { deliveryId: string } }) =>
        Promise.resolve(deliveries.find((d) => d.deliveryId === args.where.deliveryId) ?? null),
      create: (args: {
        data: Omit<(typeof deliveries)[number], 'id' | 'duplicateHitCount' | 'receivedAt'>;
      }) => {
        if (deliveries.some((d) => d.deliveryId === args.data.deliveryId)) {
          return Promise.reject(p2002());
        }
        const row = { id: nextId++, duplicateHitCount: 0, receivedAt: new Date(), ...args.data };
        deliveries.push(row);
        return Promise.resolve(row);
      },
      update: (args: { where: { deliveryId: string }; data: Record<string, unknown> }) => {
        const found = deliveries.find((d) => d.deliveryId === args.where.deliveryId);
        if (!found) return Promise.reject(new Error('Not found'));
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
      create: () => Promise.reject(new Error('Unused in PR crash suite')),
      updateMany: () => Promise.resolve({ count: 0 }),
    },
    reviewOutbox: {
      count: (args?: { where?: { status?: OutboxStatus } }) =>
        Promise.resolve(
          outbox.filter((o) => !args?.where?.status || o.status === args.where.status).length,
        ),
      findFirst: (args: { where: { webhookDeliveryId?: number } }) =>
        Promise.resolve(
          outbox.find((o) => o.webhookDeliveryId === args.where.webhookDeliveryId) ?? null,
        ),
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
        const allowedTypes = args.where.eventType?.in;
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
                (allowedTypes === undefined || allowedTypes.includes(o.eventType)) &&
                o.nextAttemptAt.getTime() <= args.where.nextAttemptAt.lte.getTime() &&
                (o.lockedUntil === null ||
                  (expiredBefore !== undefined && o.lockedUntil.getTime() < expiredBefore)),
            )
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
        if (outbox.some((o) => o.idempotencyKey === args.data.idempotencyKey)) {
          return Promise.reject(p2002());
        }
        const row = {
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
      // Simulate atomic conditional row-level UPDATE on single-threaded JS loop + async await boundary
      updateMany: async (args: {
        where: {
          id?: number;
          status?: OutboxStatus;
          eventType?: { in?: OutboxEventType[] };
          nextAttemptAt?: { lte: Date };
          OR?: Array<{ lockedUntil: null } | { lockedUntil: { lt: Date } }>;
          lockedBy?: string;
        };
        data: Partial<(typeof outbox)[number]>;
      }) => {
        await Promise.resolve();
        const allowedTypes = args.where.eventType?.in;
        let count = 0;
        for (const o of outbox) {
          if (args.where.id !== undefined && o.id !== args.where.id) continue;
          if (args.where.status !== undefined && o.status !== args.where.status) continue;
          if (allowedTypes !== undefined && !allowedTypes.includes(o.eventType)) continue;
          if (args.where.lockedBy !== undefined && o.lockedBy !== args.where.lockedBy) continue;
          if (
            args.where.nextAttemptAt?.lte &&
            o.nextAttemptAt.getTime() > args.where.nextAttemptAt.lte.getTime()
          ) {
            continue;
          }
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
        return { count };
      },
    },
    reviewRun: {
      findUnique: (args: {
        where: {
          repositoryId_prNumber_baseSha_headSha: {
            repositoryId: number;
            prNumber: number;
            baseSha: string;
            headSha: string;
          };
        };
      }) => {
        const k = args.where.repositoryId_prNumber_baseSha_headSha;
        return Promise.resolve(
          reviewRuns.find(
            (r) =>
              r.repositoryId === k.repositoryId &&
              r.prNumber === k.prNumber &&
              r.baseSha === k.baseSha &&
              r.headSha === k.headSha,
          ) ?? null,
        );
      },
    },
  };

  const db = {
    ...models,
    $transaction: async <T>(fn: (tx: typeof models) => Promise<T>): Promise<T> => fn(models),
  };

  return {
    prisma: db as unknown as PrismaClient,
    deliveries,
    outbox,
    reviewRuns,
  };
}

describe('Outbox & BullMQ Crash-Recovery Scenarios (A-G)', () => {
  it('A: Crash after MySQL TX commits, before fast-path Redis enqueue -> OutboxDispatcher delivers with zero loss', async () => {
    const store = createTransactionalCrashStore();
    const queue = new BullMqQueueDouble();
    const now = new Date('2026-01-01T00:05:00.000Z');

    const acceptance = new WebhookAcceptanceService({
      prisma: store.prisma,
      installationRepo: new InstallationRepository(),
      deliveryRepo: new WebhookDeliveryRepository(),
      branchPushRepo: new BranchPushRepository(),
      outboxRepo: new OutboxRepository(),
      maxOutboxPending: 100,
      // Simulate process crash right before fast-path Redis enqueue executes
      enqueueJob: () => Promise.reject(new Error('Process restarted before fast-path enqueue')),
      logger: silentLogger,
      now: () => now,
    });

    const httpResult = await acceptance.acceptEvent(makePrEvent('crash-a-1'));
    expect(httpResult.httpStatus).toBe(202);
    expect(httpResult.body.status).toBe('accepted_pending_dispatch');
    expect(store.outbox[0]?.status).toBe('PENDING');
    expect(queue.waiting.size).toBe(0);

    const dispatcher = new OutboxDispatcher({
      workerId: 'dispatcher-after-crash',
      prisma: store.prisma,
      outboxRepo: new OutboxRepository(),
      supportedEventTypes: ALL_OUTBOX_EVENT_TYPES,
      enqueueJob: (type, payload, jobId) => queue.add(type, payload, jobId),
      pollIntervalMs: 5000,
      batchSize: 10,
      leaseTtlMs: 30000,
      maxAttempts: 5,
      logger: silentLogger,
      now: () => now,
    });

    const cycle = await dispatcher.pollOnce();
    expect(cycle.dispatched).toBe(1);
    expect(queue.waiting.size).toBe(1);
    expect(store.outbox[0]?.status).toBe('DISPATCHED');
    expect(store.deliveries[0]?.status).toBe('QUEUED');
  });

  it('B & C: Crash after Redis enqueue succeeds, before MySQL marks DISPATCHED, and retry while identical BullMQ job is waiting', async () => {
    const store = createTransactionalCrashStore();
    const queue = new BullMqQueueDouble();
    const now = new Date('2026-01-01T00:05:00.000Z');
    const outboxRepo = new OutboxRepository();

    const acceptance = new WebhookAcceptanceService({
      prisma: store.prisma,
      installationRepo: new InstallationRepository(),
      deliveryRepo: new WebhookDeliveryRepository(),
      branchPushRepo: new BranchPushRepository(),
      outboxRepo,
      maxOutboxPending: 100,
      enqueueJob: undefined,
      logger: silentLogger,
      now: () => now,
    });
    await acceptance.acceptEvent(makePrEvent('crash-b-1'));
    const jobId = mustAt(store.outbox, 0).jobId;

    // First dispatcher enqueues into BullMQ waiting queue, then crashes BEFORE markDispatched commits
    const markSpy = vi
      .spyOn(outboxRepo, 'markDispatched')
      .mockRejectedValueOnce(new Error('Connection lost before outbox status update committed'));

    const dispatcherA = new OutboxDispatcher({
      workerId: 'dispatcher-a',
      prisma: store.prisma,
      outboxRepo,
      supportedEventTypes: ALL_OUTBOX_EVENT_TYPES,
      enqueueJob: (type, payload, id) => queue.add(type, payload, id),
      pollIntervalMs: 5000,
      batchSize: 10,
      leaseTtlMs: 30000,
      maxAttempts: 5,
      baseBackoffMs: 100,
      jitterFactor: () => 0,
      logger: silentLogger,
      now: () => now,
    });

    await dispatcherA.pollOnce();
    expect(queue.waiting.size).toBe(1);
    expect(queue.waiting.has(jobId)).toBe(true);
    expect(store.outbox[0]?.status).toBe('PENDING');

    // Recovery poll (Scenario C: identical jobId already waiting in BullMQ):
    // Enqueues idempotently with same jobId, does NOT create duplicate waiting jobs, marks DISPATCHED
    markSpy.mockRestore();
    const recoveryTime = new Date(now.getTime() + 500);
    const dispatcherB = new OutboxDispatcher({
      workerId: 'dispatcher-b',
      prisma: store.prisma,
      outboxRepo,
      supportedEventTypes: ALL_OUTBOX_EVENT_TYPES,
      enqueueJob: (type, payload, id) => queue.add(type, payload, id),
      pollIntervalMs: 5000,
      batchSize: 10,
      leaseTtlMs: 30000,
      maxAttempts: 5,
      logger: silentLogger,
      now: () => recoveryTime,
    });

    const cycleB = await dispatcherB.pollOnce();
    expect(cycleB.dispatched).toBe(1);
    expect(queue.addCalls).toBe(2);
    expect(queue.waiting.size).toBe(1);
    expect(store.outbox[0]?.status).toBe('DISPATCHED');
    expect(store.deliveries[0]?.status).toBe('QUEUED');
  });

  it('D: Retry when original BullMQ job is completed or failed (retained deduplication AND DB-level idempotency independent of BullMQ)', async () => {
    const store = createTransactionalCrashStore();
    const queue = new BullMqQueueDouble();
    const outboxRepo = new OutboxRepository();
    const now = new Date('2026-01-01T00:05:00.000Z');

    const acceptance = new WebhookAcceptanceService({
      prisma: store.prisma,
      installationRepo: new InstallationRepository(),
      deliveryRepo: new WebhookDeliveryRepository(),
      branchPushRepo: new BranchPushRepository(),
      outboxRepo,
      maxOutboxPending: 100,
      supportedEventTypes: ALL_OUTBOX_EVENT_TYPES,
      enqueueJob: (type, payload, id) => queue.add(type, payload, id),
      logger: silentLogger,
      now: () => now,
    });

    // Simulate job completed in BullMQ + corresponding ReviewRun completed in MySQL
    await acceptance.acceptEvent(makePrEvent('completed-orig-1', 101));
    const firstOutbox = mustAt(store.outbox, 0);
    const completedJobId = firstOutbox.jobId;
    queue.moveWaitingToCompleted(completedJobId);

    // Retry while retained in BullMQ completed set -> does not create duplicate waiting job
    await queue.add('PR_REVIEW', firstOutbox.payloadJson as ReviewJobPayload, completedJobId);
    expect(queue.waiting.has(completedJobId)).toBe(false);
    expect(queue.completed.size).toBe(1);

    // Simulate failed BullMQ job similarly retained in failed set
    await acceptance.acceptEvent(makePrEvent('failed-orig-2', 102));
    const secondOutbox = mustAt(store.outbox, 1);
    const failedJobId = secondOutbox.jobId;
    queue.moveWaitingToFailed(failedJobId);
    await queue.add('PR_REVIEW', secondOutbox.payloadJson as ReviewJobPayload, failedJobId);
    expect(queue.waiting.has(failedJobId)).toBe(false);
    expect(queue.failed.size).toBe(1);

    // Even if BullMQ retention purged history, DB idempotency on (repo, prNumber, baseSha, headSha) holds independently!
    store.reviewRuns.push({
      repositoryId: 2,
      prNumber: 101,
      baseSha: BASE_SHA,
      headSha: HEAD_SHA,
      status: 'COMPLETED',
    });
    const dbAlreadyCompleted = await outboxRepo.hasActiveOrCompletedPrReviewRun(store.prisma, {
      repositoryId: 2,
      prNumber: 101,
      baseSha: BASE_SHA,
      headSha: HEAD_SHA,
    });
    expect(dbAlreadyCompleted).toBe(true);
  });

  it('E: Redis unavailable on acceptance & retries, followed by clean recovery without event loss', async () => {
    const store = createTransactionalCrashStore();
    const queue = new BullMqQueueDouble();
    let redisAvailable = false;
    let clockMs = Date.parse('2026-01-01T00:05:00.000Z');

    const enqueue = (
      type: OutboxEventType,
      payload: ReviewJobPayload,
      id: string,
    ): Promise<void> => {
      if (!redisAvailable) {
        return Promise.reject(new Error('ECONNREFUSED redis:6379'));
      }
      return queue.add(type, payload, id);
    };

    const acceptance = new WebhookAcceptanceService({
      prisma: store.prisma,
      installationRepo: new InstallationRepository(),
      deliveryRepo: new WebhookDeliveryRepository(),
      branchPushRepo: new BranchPushRepository(),
      outboxRepo: new OutboxRepository(),
      maxOutboxPending: 100,
      supportedEventTypes: ALL_OUTBOX_EVENT_TYPES,
      enqueueJob: enqueue,
      logger: silentLogger,
      now: () => new Date(clockMs),
    });

    const intake = await acceptance.acceptEvent(makePrEvent('redis-outage-1'));
    expect(intake.httpStatus).toBe(202);
    expect(intake.body.status).toBe('accepted_pending_dispatch');

    const dispatcher = new OutboxDispatcher({
      workerId: 'resilient-worker',
      prisma: store.prisma,
      outboxRepo: new OutboxRepository(),
      supportedEventTypes: ALL_OUTBOX_EVENT_TYPES,
      enqueueJob: enqueue,
      pollIntervalMs: 5000,
      batchSize: 10,
      leaseTtlMs: 30000,
      maxAttempts: 5,
      baseBackoffMs: 1000,
      jitterFactor: () => 0,
      logger: silentLogger,
      now: () => new Date(clockMs),
    });

    const fail1 = await dispatcher.pollOnce();
    expect(fail1.retried).toBe(1);
    expect(store.outbox[0]?.attempts).toBe(1);

    clockMs += 2000;
    const fail2 = await dispatcher.pollOnce();
    expect(fail2.retried).toBe(1);
    expect(store.outbox[0]?.attempts).toBe(2);

    redisAvailable = true;
    clockMs += 5000;
    const recovery = await dispatcher.pollOnce();
    expect(recovery.dispatched).toBe(1);
    expect(queue.waiting.size).toBe(1);
    expect(store.outbox[0]?.status).toBe('DISPATCHED');
    expect(store.deliveries[0]?.status).toBe('QUEUED');
  });

  it('F: Outbox lease expiration allows recovery worker claim while blocking stale worker writes', async () => {
    const store = createTransactionalCrashStore();
    const queue = new BullMqQueueDouble();
    const outboxRepo = new OutboxRepository();
    const startMs = Date.parse('2026-01-01T00:05:00.000Z');

    const acceptance = new WebhookAcceptanceService({
      prisma: store.prisma,
      installationRepo: new InstallationRepository(),
      deliveryRepo: new WebhookDeliveryRepository(),
      branchPushRepo: new BranchPushRepository(),
      outboxRepo,
      maxOutboxPending: 100,
      enqueueJob: undefined,
      logger: silentLogger,
      now: () => new Date(startMs),
    });
    await acceptance.acceptEvent(makePrEvent('lease-expire-1'));

    // Crashed worker holds an active 30s lease until startMs + 30_000
    const claimedByStale = await outboxRepo.claimPendingBatch(store.prisma, {
      workerId: 'worker-crashed',
      batchSize: 10,
      leaseTtlMs: 30_000,
      supportedEventTypes: ALL_OUTBOX_EVENT_TYPES,
      now: new Date(startMs),
    });
    expect(claimedByStale).toHaveLength(1);

    // At +29s, healthy worker cannot steal active lease
    let currentMs = startMs + 29_000;
    const dispatcherHealthy = new OutboxDispatcher({
      workerId: 'worker-healthy',
      prisma: store.prisma,
      outboxRepo,
      supportedEventTypes: ALL_OUTBOX_EVENT_TYPES,
      enqueueJob: (type, payload, id) => queue.add(type, payload, id),
      pollIntervalMs: 5000,
      batchSize: 10,
      leaseTtlMs: 30_000,
      maxAttempts: 5,
      logger: silentLogger,
      now: () => new Date(currentMs),
    });

    const premature = await dispatcherHealthy.pollOnce();
    expect(premature.claimed).toBe(0);

    // At +31s (lease expired), healthy worker claims & steals lease, then stale worker waking up gets lease_lost/false
    currentMs = startMs + 31_000;
    const recoveredClaim = await outboxRepo.claimPendingBatch(store.prisma, {
      workerId: 'worker-healthy',
      batchSize: 10,
      leaseTtlMs: 30_000,
      supportedEventTypes: ALL_OUTBOX_EVENT_TYPES,
      now: new Date(currentMs),
    });
    expect(recoveredClaim).toHaveLength(1);
    expect(recoveredClaim[0]?.lockedBy).toBe('worker-healthy');

    // Stale worker cannot mark failure or dispatched under worker-crashed lease
    const outboxRow = mustAt(store.outbox, 0);
    const staleFailure = await outboxRepo.recordFailure(store.prisma, {
      outboxId: outboxRow.id,
      workerId: 'worker-crashed',
      currentAttempts: 0,
      maxAttempts: 5,
      retryDelayMs: 1000,
      error: new Error('stale timeout'),
      now: new Date(currentMs),
      webhookDeliveryId: outboxRow.webhookDeliveryId,
      parentPushId: null,
      eventType: 'PR_REVIEW',
    });
    expect(staleFailure).toBe('lease_lost');

    const staleDispatch = await outboxRepo.markDispatched(store.prisma, {
      outboxId: outboxRow.id,
      workerId: 'worker-crashed',
      webhookDeliveryId: outboxRow.webhookDeliveryId,
      dispatchedAt: new Date(currentMs),
    });
    expect(staleDispatch).toBe(false);

    // Healthy owner dispatches cleanly
    await queue.add('PR_REVIEW', outboxRow.payloadJson as ReviewJobPayload, outboxRow.jobId);
    const healthyDispatch = await outboxRepo.markDispatched(store.prisma, {
      outboxId: outboxRow.id,
      workerId: 'worker-healthy',
      webhookDeliveryId: outboxRow.webhookDeliveryId,
      dispatchedAt: new Date(currentMs),
    });
    expect(healthyDispatch).toBe(true);
    expect(store.outbox[0]?.status).toBe('DISPATCHED');
  });

  it('G: Multiple concurrent dispatcher instances racing on the same PENDING event claim strictly once via conditional lease', async () => {
    const store = createTransactionalCrashStore();
    const queue = new BullMqQueueDouble();
    const now = new Date('2026-01-01T00:05:00.000Z');
    const outboxRepo = new OutboxRepository();

    const acceptance = new WebhookAcceptanceService({
      prisma: store.prisma,
      installationRepo: new InstallationRepository(),
      deliveryRepo: new WebhookDeliveryRepository(),
      branchPushRepo: new BranchPushRepository(),
      outboxRepo,
      maxOutboxPending: 100,
      enqueueJob: undefined,
      logger: silentLogger,
      now: () => now,
    });
    await acceptance.acceptEvent(makePrEvent('race-g-1'));

    const d1 = new OutboxDispatcher({
      workerId: 'worker-alpha',
      prisma: store.prisma,
      outboxRepo,
      supportedEventTypes: ALL_OUTBOX_EVENT_TYPES,
      enqueueJob: (type, payload, id) => queue.add(type, payload, id),
      pollIntervalMs: 5000,
      batchSize: 10,
      leaseTtlMs: 30_000,
      maxAttempts: 5,
      logger: silentLogger,
      now: () => now,
    });

    const d2 = new OutboxDispatcher({
      workerId: 'worker-beta',
      prisma: store.prisma,
      outboxRepo,
      supportedEventTypes: ALL_OUTBOX_EVENT_TYPES,
      enqueueJob: (type, payload, id) => queue.add(type, payload, id),
      pollIntervalMs: 5000,
      batchSize: 10,
      leaseTtlMs: 30_000,
      maxAttempts: 5,
      logger: silentLogger,
      now: () => now,
    });

    const [res1, res2] = await Promise.all([d1.pollOnce(), d2.pollOnce()]);
    expect(res1.claimed + res2.claimed).toBe(1);
    expect(res1.dispatched + res2.dispatched).toBe(1);
    expect(queue.addCalls).toBe(1);
    expect(queue.waiting.size).toBe(1);
    expect(store.outbox[0]?.status).toBe('DISPATCHED');
    expect(store.deliveries[0]?.status).toBe('QUEUED');
  });
});
