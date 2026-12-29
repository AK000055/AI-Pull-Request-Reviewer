import type {
  BranchPushStatus,
  OutboxEventType,
  OutboxStatus,
  PrismaClient,
  WebhookDeliveryStatus,
} from '@prisma/client';
import pino from 'pino';
import { describe, expect, it, vi } from 'vitest';
import { OutboxRepository } from '../../src/database/repositories/outbox.repository.js';
import { ALL_OUTBOX_EVENT_TYPES } from '../../src/config/supported-events.js';
import type { PrReviewJobPayload, ReviewJobPayload } from '../../src/types/review.types.js';
import { OutboxDispatcher } from '../../src/workers/outbox-dispatcher.js';
import { evaluateWorkerHeartbeatStatus } from '../../src/queue/worker-health-store.js';

const silentLogger = pino({ level: 'silent' });
const BASE_SHA = '1111111111111111111111111111111111111111';
const HEAD_SHA = '2222222222222222222222222222222222222222';

interface InMemoryOutboxRow {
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

interface InMemoryDeliveryRow {
  id: number;
  status: WebhookDeliveryStatus;
  processedAt: Date | null;
  rejectionReason: string | null;
}

interface InMemoryCheckpointRow {
  parentPushId: string;
  status: BranchPushStatus;
  lastError: string | null;
}

function createSamplePrPayload(): PrReviewJobPayload {
  return {
    eventType: 'PR_REVIEW',
    deliveryId: 'deliv-1',
    installationId: '999999999999',
    githubRepoId: '12345',
    repositoryFullName: 'acme/repo',
    owner: 'acme',
    repo: 'repo',
    isPrivate: true,
    prNumber: 7,
    expectedBaseSha: BASE_SHA,
    expectedHeadSha: HEAD_SHA,
    prTitle: 'Fix bug',
  };
}

function createInMemoryOutboxPrisma(
  initialRows: InMemoryOutboxRow[],
  deliveries: InMemoryDeliveryRow[] = [],
  checkpoints: InMemoryCheckpointRow[] = [],
) {
  const rows = initialRows.map((row) => ({ ...row }));
  const deliveryRows = deliveries.map((d) => ({ ...d }));
  const checkpointRows = checkpoints.map((c) => ({ ...c }));

  const models = {
    reviewOutbox: {
      findMany: vi.fn(
        (args: {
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
          const matches = rows
            .filter(
              (r) =>
                r.status === args.where.status &&
                (allowedTypes === undefined || allowedTypes.includes(r.eventType)) &&
                r.nextAttemptAt.getTime() <= args.where.nextAttemptAt.lte.getTime() &&
                (r.lockedUntil === null ||
                  (expiredBefore !== undefined && r.lockedUntil.getTime() < expiredBefore)),
            )
            .sort((a, b) => a.nextAttemptAt.getTime() - b.nextAttemptAt.getTime() || a.id - b.id)
            .slice(0, args.take);
          return Promise.resolve(matches);
        },
      ),
      updateMany: vi.fn(
        (args: {
          where: {
            id?: number;
            status?: OutboxStatus;
            eventType?: { in?: OutboxEventType[] };
            nextAttemptAt?: { lte: Date };
            OR?: Array<{ lockedUntil: null } | { lockedUntil: { lt: Date } }>;
            lockedBy?: string;
          };
          data: Partial<InMemoryOutboxRow>;
        }) => {
          let count = 0;
          const allowedTypes = args.where.eventType?.in;
          for (const row of rows) {
            if (args.where.id !== undefined && row.id !== args.where.id) continue;
            if (args.where.status !== undefined && row.status !== args.where.status) continue;
            if (allowedTypes !== undefined && !allowedTypes.includes(row.eventType)) continue;
            if (args.where.lockedBy !== undefined && row.lockedBy !== args.where.lockedBy) continue;
            if (
              args.where.nextAttemptAt?.lte &&
              row.nextAttemptAt.getTime() > args.where.nextAttemptAt.lte.getTime()
            ) {
              continue;
            }
            if (args.where.OR) {
              const expiredLimit = args.where.OR[1]?.lockedUntil?.lt;
              const unlockedOrExpired =
                row.lockedUntil === null ||
                (expiredLimit !== undefined && row.lockedUntil.getTime() < expiredLimit.getTime());
              if (!unlockedOrExpired) continue;
            }
            Object.assign(row, args.data);
            count += 1;
          }
          return Promise.resolve({ count });
        },
      ),
      count: vi.fn(
        (args?: {
          where?: {
            status?: OutboxStatus;
            attempts?: { gt: number };
            lockedUntil?: { lt: Date };
            eventType?: OutboxEventType;
          };
        }) => {
          const total = rows.filter((r) => {
            if (args?.where?.status && r.status !== args.where.status) return false;
            if (args?.where?.attempts?.gt !== undefined && r.attempts <= args.where.attempts.gt)
              return false;
            if (
              args?.where?.lockedUntil?.lt &&
              (r.lockedUntil === null || r.lockedUntil >= args.where.lockedUntil.lt)
            )
              return false;
            if (args?.where?.eventType && r.eventType !== args.where.eventType) return false;
            return true;
          }).length;
          return Promise.resolve(total);
        },
      ),
      findFirst: vi.fn(() => {
        const pending = rows
          .filter((r) => r.status === 'PENDING')
          .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
        return Promise.resolve(pending[0] ? { createdAt: pending[0].createdAt } : null);
      }),
    },
    webhookDelivery: {
      updateMany: vi.fn(
        (args: {
          where: { id: number; status: WebhookDeliveryStatus };
          data: Partial<InMemoryDeliveryRow>;
        }) => {
          let count = 0;
          for (const d of deliveryRows) {
            if (d.id === args.where.id && d.status === args.where.status) {
              Object.assign(d, args.data);
              count += 1;
            }
          }
          return Promise.resolve({ count });
        },
      ),
    },
    branchPushCheckpoint: {
      updateMany: vi.fn(
        (args: {
          where: { parentPushId: string; status: BranchPushStatus };
          data: Partial<InMemoryCheckpointRow>;
        }) => {
          let count = 0;
          for (const c of checkpointRows) {
            if (c.parentPushId === args.where.parentPushId && c.status === args.where.status) {
              Object.assign(c, args.data);
              count += 1;
            }
          }
          return Promise.resolve({ count });
        },
      ),
    },
  };

  const db = {
    ...models,
    $transaction: async <T>(fn: (tx: typeof models) => Promise<T>): Promise<T> => fn(models),
  };

  return {
    prisma: db as unknown as PrismaClient,
    rows,
    deliveries: deliveryRows,
    checkpoints: checkpointRows,
    spies: db,
  };
}

describe('OutboxDispatcher & OutboxRepository Lease Logic (mocked MySQL & BullMQ)', () => {
  it('claims leases in MySQL BEFORE calling BullMQ enqueue and marks DISPATCHED + delivery QUEUED on success', async () => {
    const now = new Date('2026-01-01T00:00:00.000Z');
    const jobId = `pr_review_r12345_p7_b${BASE_SHA}_h${HEAD_SHA}`;
    const callOrder: string[] = [];

    const mockDb = createInMemoryOutboxPrisma(
      [
        {
          id: 101,
          webhookDeliveryId: 11,
          parentPushId: null,
          eventType: 'PR_REVIEW',
          idempotencyKey: 'pr_root_abc',
          jobId,
          payloadJson: createSamplePrPayload(),
          status: 'PENDING',
          attempts: 0,
          nextAttemptAt: now,
          lockedBy: null,
          lockedUntil: null,
          lastError: null,
          dispatchedAt: null,
          createdAt: now,
        },
      ],
      [{ id: 11, status: 'ACCEPTED', processedAt: null, rejectionReason: null }],
    );

    const outboxRepo = new OutboxRepository();
    const originalClaim = outboxRepo.claimPendingBatch.bind(outboxRepo);
    vi.spyOn(outboxRepo, 'claimPendingBatch').mockImplementation(async (...args) => {
      callOrder.push('mysql_claim');
      return originalClaim(...args);
    });

    const enqueueJob = vi.fn((_type: OutboxEventType, _payload: ReviewJobPayload, _id: string) => {
      callOrder.push('bullmq_enqueue');
      // Verify lease is already held in DB during Redis call
      expect(mockDb.rows[0]?.lockedBy).toBe('worker-1');
      return Promise.resolve();
    });

    const dispatcher = new OutboxDispatcher({
      workerId: 'worker-1',
      prisma: mockDb.prisma,
      outboxRepo,
      supportedEventTypes: ALL_OUTBOX_EVENT_TYPES,
      enqueueJob,
      pollIntervalMs: 5000,
      batchSize: 10,
      leaseTtlMs: 30000,
      maxAttempts: 3,
      logger: silentLogger,
      now: () => now,
    });

    const result = await dispatcher.pollOnce();
    expect(result).toEqual({
      claimed: 1,
      dispatched: 1,
      retried: 0,
      failedPermanent: 0,
      releasedOnShutdown: 0,
    });
    expect(callOrder).toEqual(['mysql_claim', 'bullmq_enqueue']);
    expect(mockDb.rows[0]?.status).toBe('DISPATCHED');
    expect(mockDb.rows[0]?.lockedBy).toBeNull();
    expect(mockDb.deliveries[0]?.status).toBe('QUEUED');
    expect(mockDb.deliveries[0]?.processedAt).toEqual(now);
  });

  it('retries Redis failures with exponential backoff + jitter, sanitizes secrets in lastError, and recovers later', async () => {
    let clockMs = Date.parse('2026-01-01T00:00:00.000Z');
    const jobId = `pr_review_r12345_p7_b${BASE_SHA}_h${HEAD_SHA}`;

    const mockDb = createInMemoryOutboxPrisma([
      {
        id: 201,
        webhookDeliveryId: 21,
        parentPushId: null,
        eventType: 'PR_REVIEW',
        idempotencyKey: 'pr_root_def',
        jobId,
        payloadJson: createSamplePrPayload(),
        status: 'PENDING',
        attempts: 0,
        nextAttemptAt: new Date(clockMs),
        lockedBy: null,
        lockedUntil: null,
        lastError: null,
        dispatchedAt: null,
        createdAt: new Date(clockMs),
      },
    ]);

    const enqueueJob = vi
      .fn()
      .mockRejectedValueOnce(new Error('redis://:secretRedisPass@redis:6379 ECONNREFUSED'))
      .mockResolvedValueOnce(undefined);

    const dispatcher = new OutboxDispatcher({
      workerId: 'worker-1',
      prisma: mockDb.prisma,
      outboxRepo: new OutboxRepository(),
      supportedEventTypes: ALL_OUTBOX_EVENT_TYPES,
      enqueueJob,
      pollIntervalMs: 5000,
      batchSize: 10,
      leaseTtlMs: 30000,
      maxAttempts: 3,
      baseBackoffMs: 1000,
      maxBackoffMs: 60000,
      jitterFactor: () => 0.5, // +12.5% additive jitter -> 1125ms on attempt 1
      logger: silentLogger,
      now: () => new Date(clockMs),
    });

    const first = await dispatcher.pollOnce();
    expect(first.retried).toBe(1);
    expect(mockDb.rows[0]?.status).toBe('PENDING');
    expect(mockDb.rows[0]?.attempts).toBe(1);
    expect(mockDb.rows[0]?.lockedBy).toBeNull();
    expect(mockDb.rows[0]?.lastError).not.toContain('secretRedisPass');
    expect(mockDb.rows[0]?.nextAttemptAt.getTime()).toBe(clockMs + 1125);

    // Before backoff window elapses -> nothing claimed
    clockMs += 500;
    const earlyPoll = await dispatcher.pollOnce();
    expect(earlyPoll.claimed).toBe(0);

    // After backoff elapses -> reclaimed & dispatched
    clockMs += 625;
    const recovered = await dispatcher.pollOnce();
    expect(recovered.dispatched).toBe(1);
    expect(mockDb.rows[0]?.status).toBe('DISPATCHED');
  });

  it('reclaims expired worker leases and handles crash-after-enqueue idempotently', async () => {
    const startMs = Date.parse('2026-01-01T00:00:00.000Z');
    const jobId = `pr_review_r12345_p7_b${BASE_SHA}_h${HEAD_SHA}`;

    const mockDb = createInMemoryOutboxPrisma([
      {
        id: 301,
        webhookDeliveryId: null,
        parentPushId: null,
        eventType: 'PR_REVIEW',
        idempotencyKey: 'pr_root_expired',
        jobId,
        payloadJson: createSamplePrPayload(),
        status: 'PENDING',
        attempts: 0,
        nextAttemptAt: new Date(startMs),
        lockedBy: 'crashed-worker',
        lockedUntil: new Date(startMs - 1000), // expired 1s ago
        lastError: null,
        dispatchedAt: null,
        createdAt: new Date(startMs),
      },
    ]);

    const enqueuedJobIds: string[] = [];
    const dispatcher = new OutboxDispatcher({
      workerId: 'recovery-worker',
      prisma: mockDb.prisma,
      outboxRepo: new OutboxRepository(),
      supportedEventTypes: ALL_OUTBOX_EVENT_TYPES,
      enqueueJob: (_type, _payload, id) => {
        // BullMQ deduplicates identical jobIds idempotently if crashed-worker already enqueued before crash
        enqueuedJobIds.push(id);
        return Promise.resolve();
      },
      pollIntervalMs: 5000,
      batchSize: 10,
      leaseTtlMs: 30000,
      maxAttempts: 3,
      logger: silentLogger,
      now: () => new Date(startMs),
    });

    const result = await dispatcher.pollOnce();
    expect(result.dispatched).toBe(1);
    expect(enqueuedJobIds).toEqual([jobId]);
    expect(mockDb.rows[0]?.status).toBe('DISPATCHED');
  });

  it('keeps polling loop alive on transient MySQL claim failures and marks terminal failures cleanly', async () => {
    const now = new Date('2026-01-01T00:00:00.000Z');
    const parentPushId = 'b'.repeat(64);
    const mockDb = createInMemoryOutboxPrisma(
      [
        {
          id: 401,
          webhookDeliveryId: 41,
          parentPushId,
          eventType: 'BRANCH_PUSH',
          idempotencyKey: `push_root_${parentPushId}`,
          jobId: `pr_push_r12345_p${parentPushId}`,
          payloadJson: {
            eventType: 'BRANCH_PUSH',
            parentPushId,
            deliveryId: 'deliv-push',
            installationId: '999999999999',
            githubRepoId: '12345',
            repositoryFullName: 'acme/repo',
            owner: 'acme',
            repo: 'repo',
            pushedBranch: 'main',
            beforeSha: BASE_SHA,
            afterSha: HEAD_SHA,
          },
          status: 'PENDING',
          attempts: 2, // maxAttempts=3 -> next failure transitions to FAILED_PERMANENT
          nextAttemptAt: now,
          lockedBy: null,
          lockedUntil: null,
          lastError: null,
          dispatchedAt: null,
          createdAt: now,
        },
        {
          id: 402,
          webhookDeliveryId: 42,
          parentPushId: null,
          eventType: 'PR_REVIEW',
          idempotencyKey: 'corrupted_key',
          jobId: '123456', // invalid numeric-only BullMQ jobId!
          payloadJson: { broken: true },
          status: 'PENDING',
          attempts: 0,
          nextAttemptAt: now,
          lockedBy: null,
          lockedUntil: null,
          lastError: null,
          dispatchedAt: null,
          createdAt: now,
        },
      ],
      [
        { id: 41, status: 'ACCEPTED', processedAt: null, rejectionReason: null },
        { id: 42, status: 'ACCEPTED', processedAt: null, rejectionReason: null },
      ],
      [{ parentPushId, status: 'IN_PROGRESS', lastError: null }],
    );

    const outboxRepo = new OutboxRepository();
    const claimSpy = vi.spyOn(outboxRepo, 'claimPendingBatch');
    claimSpy.mockRejectedValueOnce(new Error('MySQL temporary timeout'));

    const enqueueJob = vi.fn().mockRejectedValue(new Error('Redis down permanently'));

    const dispatcher = new OutboxDispatcher({
      workerId: 'worker-1',
      prisma: mockDb.prisma,
      outboxRepo,
      supportedEventTypes: ALL_OUTBOX_EVENT_TYPES,
      enqueueJob,
      pollIntervalMs: 5000,
      batchSize: 10,
      leaseTtlMs: 30000,
      maxAttempts: 3,
      logger: silentLogger,
      now: () => now,
    });

    // First cycle fails claiming from MySQL without throwing unhandled rejection
    const mysqlFailCycle = await dispatcher.pollOnce();
    expect(mysqlFailCycle.claimed).toBe(0);

    // Second cycle claims both items: #401 exhausts attempts, #402 fails immediately due to invalid jobId
    const permanentFailCycle = await dispatcher.pollOnce();
    expect(permanentFailCycle.claimed).toBe(2);
    expect(permanentFailCycle.failedPermanent).toBe(2);
    expect(mockDb.rows[0]?.status).toBe('FAILED_PERMANENT');
    expect(mockDb.rows[1]?.status).toBe('FAILED_PERMANENT');
    expect(mockDb.deliveries[0]?.status).toBe('FAILED');
    expect(mockDb.deliveries[1]?.status).toBe('FAILED');
    expect(mockDb.checkpoints[0]?.status).toBe('FAILED_PERMANENT');
  });

  it('releases active un-dispatched leases gracefully when stop() interrupts an active batch', async () => {
    const now = new Date('2026-01-01T00:00:00.000Z');
    const mockDb = createInMemoryOutboxPrisma([
      {
        id: 501,
        webhookDeliveryId: null,
        parentPushId: null,
        eventType: 'PR_REVIEW',
        idempotencyKey: 'k1',
        jobId: `pr_review_r1_p1_b${BASE_SHA}_h${HEAD_SHA}`,
        payloadJson: createSamplePrPayload(),
        status: 'PENDING',
        attempts: 0,
        nextAttemptAt: now,
        lockedBy: null,
        lockedUntil: null,
        lastError: null,
        dispatchedAt: null,
        createdAt: now,
      },
      {
        id: 502,
        webhookDeliveryId: null,
        parentPushId: null,
        eventType: 'PR_REVIEW',
        idempotencyKey: 'k2',
        jobId: `pr_review_r1_p2_b${BASE_SHA}_h${HEAD_SHA}`,
        payloadJson: { ...createSamplePrPayload(), prNumber: 2 },
        status: 'PENDING',
        attempts: 0,
        nextAttemptAt: now,
        lockedBy: null,
        lockedUntil: null,
        lastError: null,
        dispatchedAt: null,
        createdAt: now,
      },
    ]);

    let firstDispatched!: () => void;
    const firstItemStarted = new Promise<void>((resolve) => {
      firstDispatched = resolve;
    });

    const dispatcher = new OutboxDispatcher({
      workerId: 'worker-stop',
      prisma: mockDb.prisma,
      outboxRepo: new OutboxRepository(),
      supportedEventTypes: ALL_OUTBOX_EVENT_TYPES,
      enqueueJob: async () => {
        firstDispatched();
        await new Promise((resolve) => setTimeout(resolve, 20));
      },
      pollIntervalMs: 5000,
      batchSize: 10,
      leaseTtlMs: 30000,
      maxAttempts: 3,
      logger: silentLogger,
      now: () => now,
    });

    const cyclePromise = dispatcher.pollOnce();
    await firstItemStarted;
    await dispatcher.stop();
    const cycleResult = await cyclePromise;

    expect(cycleResult.dispatched).toBe(1);
    expect(cycleResult.releasedOnShutdown).toBe(1);
    expect(mockDb.rows[0]?.status).toBe('DISPATCHED');
    expect(mockDb.rows[1]?.status).toBe('PENDING');
    expect(mockDb.rows[1]?.lockedBy).toBeNull();
    expect(mockDb.rows[1]?.lockedUntil).toBeNull();
  });

  it('tracks operational health telemetry across empty polls, dispatch, failures, active cycles, stalls, recovery, and shutdown (P0-R2)', async () => {
    let clockMs = Date.parse('2026-12-28T06:00:00.000Z');
    const mockDb = createInMemoryOutboxPrisma([
      {
        id: 601,
        webhookDeliveryId: null,
        parentPushId: null,
        eventType: 'PR_REVIEW',
        idempotencyKey: 'health_k1',
        jobId: `pr_review_r1_p99_b${BASE_SHA}_h${HEAD_SHA}`,
        payloadJson: createSamplePrPayload(),
        status: 'PENDING',
        attempts: 0,
        nextAttemptAt: new Date(clockMs + 1000),
        lockedBy: null,
        lockedUntil: null,
        lastError: null,
        dispatchedAt: null,
        createdAt: new Date(clockMs),
      },
    ]);

    let releaseEnqueue: (() => void) | undefined;
    let enqueueStartedResolve: (() => void) | undefined;
    const enqueueStarted = new Promise<void>((resolve) => {
      enqueueStartedResolve = resolve;
    });

    const outboxRepo = new OutboxRepository();
    const claimSpy = vi.spyOn(outboxRepo, 'claimPendingBatch');

    const dispatcher = new OutboxDispatcher({
      workerId: 'worker-health',
      prisma: mockDb.prisma,
      outboxRepo,
      supportedEventTypes: ALL_OUTBOX_EVENT_TYPES,
      enqueueJob: async () => {
        enqueueStartedResolve?.();
        await new Promise<void>((resolve) => {
          releaseEnqueue = resolve;
        });
      },
      pollIntervalMs: 5000,
      batchSize: 2,
      leaseTtlMs: 30000,
      enqueueTimeoutMs: 3000,
      maxAttempts: 3,
      logger: silentLogger,
      now: () => new Date(clockMs),
    });

    // Stopped before first run
    expect(dispatcher.getHealthState(clockMs).status).toBe('stopped');

    // 1. Successful empty poll counts as healthy (start() state remains independently tracked)
    expect((await dispatcher.pollOnce()).claimed).toBe(0);
    expect(dispatcher.isRunning()).toBe(false);
    expect(dispatcher.getHealthState(clockMs)).toMatchObject({
      status: 'healthy',
      running: false,
      consecutivePollFailures: 0,
      lastFailureCode: null,
    });
    expect(dispatcher.getHealthState(clockMs).lastCycleSucceededAt).not.toBeNull();

    // 2. Bounded active dispatch cycle reports 'processing' (NOT stalled) and stays healthy for heartbeat
    clockMs += 2000;
    const activeCycle = dispatcher.pollOnce();
    await enqueueStarted;
    const processingState = dispatcher.getHealthState(clockMs + 5000);
    expect(processingState.status).toBe('processing');
    expect(processingState.cycleInProgress).toBe(true);
    expect(
      evaluateWorkerHeartbeatStatus({
        outboxDispatcherRunning: true,
        outboxDispatcherStatus: processingState.status,
        consumerStarted: true,
        consumerStatus: 'ready',
        mysqlUp: true,
        supportedEventTypes: ALL_OUTBOX_EVENT_TYPES,
      }).status,
    ).toBe('healthy');

    // 3. Active cycle exceeding maxCycleDurationMs reports 'stalled' -> degraded heartbeat
    const stalledActive = dispatcher.getHealthState(
      clockMs + processingState.maxCycleDurationMs + 1,
    );
    expect(stalledActive.status).toBe('stalled');
    expect(
      evaluateWorkerHeartbeatStatus({
        outboxDispatcherRunning: true,
        outboxDispatcherStatus: stalledActive.status,
        consumerStarted: true,
        consumerStatus: 'ready',
        mysqlUp: true,
        supportedEventTypes: ALL_OUTBOX_EVENT_TYPES,
      }).status,
    ).toBe('degraded');

    releaseEnqueue?.();
    expect((await activeCycle).dispatched).toBe(1);
    expect(dispatcher.getHealthState(clockMs).status).toBe('healthy');

    // 4. Stalled idle poll window -> 'stalled'
    expect(dispatcher.getHealthState(clockMs + processingState.maxPollStaleMs + 1).status).toBe(
      'stalled',
    );

    // 5. MySQL claim failures tracked; 3 consecutive failures -> 'failing' (degraded heartbeat)
    claimSpy.mockRejectedValueOnce(new Error('MySQL down 1'));
    claimSpy.mockRejectedValueOnce(new Error('MySQL down 2'));
    claimSpy.mockRejectedValueOnce(new Error('MySQL down 3'));

    await dispatcher.pollOnce();
    expect(dispatcher.getHealthState(clockMs).consecutivePollFailures).toBe(1);
    expect(dispatcher.getHealthState(clockMs).lastFailureCode).not.toBeNull();
    expect(dispatcher.getHealthState(clockMs).lastFailureAt).not.toBeNull();

    await dispatcher.pollOnce();
    expect(dispatcher.getHealthState(clockMs).consecutivePollFailures).toBe(2);

    await dispatcher.pollOnce();
    const failingState = dispatcher.getHealthState(clockMs);
    expect(failingState.status).toBe('failing');
    expect(failingState.consecutivePollFailures).toBe(3);
    expect(
      evaluateWorkerHeartbeatStatus({
        outboxDispatcherRunning: true,
        outboxDispatcherStatus: failingState.status,
        consumerStarted: true,
        consumerStatus: 'ready',
        mysqlUp: true,
        supportedEventTypes: ALL_OUTBOX_EVENT_TYPES,
      }).status,
    ).toBe('degraded');

    // 6. Successful empty poll recovers health and resets failure count
    await dispatcher.pollOnce();
    const recoveredState = dispatcher.getHealthState(clockMs);
    expect(recoveredState.status).toBe('healthy');
    expect(recoveredState.consecutivePollFailures).toBe(0);
    expect(recoveredState.lastFailureCode).toBeNull();

    // 7. Shutdown produces non-healthy 'stopping' state
    await dispatcher.stop();
    const stoppingState = dispatcher.getHealthState(clockMs);
    expect(stoppingState.status).toBe('stopping');
    expect(stoppingState.running).toBe(false);
    expect(
      evaluateWorkerHeartbeatStatus({
        outboxDispatcherRunning: stoppingState.running,
        outboxDispatcherStatus: stoppingState.status,
        consumerStarted: true,
        consumerStatus: 'ready',
        mysqlUp: true,
        supportedEventTypes: ALL_OUTBOX_EVENT_TYPES,
      }).status,
    ).toBe('degraded');
  });

  it('separates DB claim success from full cycle completion across expected retries and unexpected exceptions (P0-R6)', async () => {
    let clockMs = Date.parse('2026-12-28T07:30:00.000Z');
    const makeRow = (id: number, prNumber: number): InMemoryOutboxRow => ({
      id,
      webhookDeliveryId: null,
      parentPushId: null,
      eventType: 'PR_REVIEW',
      idempotencyKey: `r6_k_${String(id)}`,
      jobId: `pr_review_r1_p${String(prNumber)}_b${BASE_SHA}_h${HEAD_SHA}`,
      payloadJson: { ...createSamplePrPayload(), prNumber },
      status: 'PENDING',
      attempts: 0,
      nextAttemptAt: new Date(clockMs),
      lockedBy: null,
      lockedUntil: null,
      lastError: null,
      dispatchedAt: null,
      createdAt: new Date(clockMs),
    });

    // 3. Expected item-level enqueue failure with successful retry recording = successful completed cycle
    const retryDb = createInMemoryOutboxPrisma([makeRow(701, 1)]);
    const retryDispatcher = new OutboxDispatcher({
      workerId: 'worker-r6-retry',
      prisma: retryDb.prisma,
      outboxRepo: new OutboxRepository(),
      supportedEventTypes: ALL_OUTBOX_EVENT_TYPES,
      enqueueJob: () => Promise.reject(new Error('Redis ECONNREFUSED')),
      pollIntervalMs: 5000,
      batchSize: 5,
      leaseTtlMs: 30000,
      maxAttempts: 3,
      logger: silentLogger,
      now: () => new Date(clockMs),
    });
    const retryRes = await retryDispatcher.pollOnce();
    expect(retryRes).toMatchObject({ claimed: 1, retried: 1, dispatched: 0 });
    expect(retryDispatcher.getHealthState(clockMs)).toMatchObject({
      status: 'healthy',
      consecutivePollFailures: 0,
      lastFailureCode: null,
    });
    expect(retryDispatcher.getHealthState(clockMs).lastClaimSucceededAt).not.toBeNull();
    expect(retryDispatcher.getHealthState(clockMs).lastCycleSucceededAt).not.toBeNull();

    // 4. Successful claim followed by unexpected dispatch exception escaping dispatchSingleItem() = cycle failure
    //    (Note: in existing OutboxDispatcher control flow, markDispatched() errors route to recordFailure();
    //    an unrecoverable dispatch-layer failure escapes when e.g. both markDispatched() & recordFailure() fail
    //    or when releaseLease() throws for an unsupported event type.)
    const dispatchErrDb = createInMemoryOutboxPrisma([makeRow(702, 2)]);
    const dispatchErrRepo = new OutboxRepository();
    vi.spyOn(dispatchErrRepo, 'markDispatched').mockRejectedValueOnce(
      new Error('DB crash password=SecretDbCanary999'),
    );
    vi.spyOn(dispatchErrRepo, 'recordFailure').mockRejectedValueOnce(
      new Error('DB crash password=SecretDbCanary999'),
    );
    const dispatchErrDispatcher = new OutboxDispatcher({
      workerId: 'worker-r6-dispatch',
      prisma: dispatchErrDb.prisma,
      outboxRepo: dispatchErrRepo,
      supportedEventTypes: ALL_OUTBOX_EVENT_TYPES,
      enqueueJob: () => Promise.resolve(),
      pollIntervalMs: 5000,
      batchSize: 5,
      leaseTtlMs: 30000,
      maxAttempts: 3,
      logger: silentLogger,
      now: () => new Date(clockMs),
    });
    // 11. Unexpected exception propagates instead of being swallowed
    await expect(dispatchErrDispatcher.pollOnce()).rejects.toThrow(/DB crash/);
    const afterDispatchErr = dispatchErrDispatcher.getHealthState(clockMs);
    expect(afterDispatchErr.status).toBe('failing');
    expect(afterDispatchErr.lastClaimSucceededAt).not.toBeNull();
    expect(afterDispatchErr.lastCycleSucceededAt).toBeNull();
    expect(afterDispatchErr.lastCycleCompletedAt).not.toBeNull();
    expect(afterDispatchErr.consecutivePollFailures).toBe(1);
    expect(afterDispatchErr.lastFailureCode).not.toBeNull();
    expect(JSON.stringify(afterDispatchErr)).not.toContain('SecretDbCanary999');

    // 4b. Existing single-item markDispatched() error routed cleanly to recordFailure() counts as handled retry
    const handledMarkErrDb = createInMemoryOutboxPrisma([makeRow(709, 9)]);
    const handledMarkErrRepo = new OutboxRepository();
    vi.spyOn(handledMarkErrRepo, 'markDispatched').mockRejectedValueOnce(
      new Error('transient markDispatched error'),
    );
    const handledMarkErrDispatcher = new OutboxDispatcher({
      workerId: 'worker-r6-mark-handled',
      prisma: handledMarkErrDb.prisma,
      outboxRepo: handledMarkErrRepo,
      supportedEventTypes: ALL_OUTBOX_EVENT_TYPES,
      enqueueJob: () => Promise.resolve(),
      pollIntervalMs: 5000,
      batchSize: 5,
      leaseTtlMs: 30000,
      maxAttempts: 3,
      logger: silentLogger,
      now: () => new Date(clockMs),
    });
    expect(await handledMarkErrDispatcher.pollOnce()).toMatchObject({
      claimed: 1,
      dispatched: 0,
      retried: 1,
    });
    expect(handledMarkErrDispatcher.getHealthState(clockMs).status).toBe('healthy');

    // 5. Successful claim followed by unexpected recordFailure() exception = cycle failure
    const recFailDb = createInMemoryOutboxPrisma([makeRow(703, 3)]);
    const recFailRepo = new OutboxRepository();
    vi.spyOn(recFailRepo, 'recordFailure').mockRejectedValueOnce(
      new Error('recordFailure DB write error'),
    );
    const recFailDispatcher = new OutboxDispatcher({
      workerId: 'worker-r6-recfail',
      prisma: recFailDb.prisma,
      outboxRepo: recFailRepo,
      supportedEventTypes: ALL_OUTBOX_EVENT_TYPES,
      enqueueJob: () => Promise.reject(new Error('enqueue boom')),
      pollIntervalMs: 5000,
      batchSize: 5,
      leaseTtlMs: 30000,
      maxAttempts: 3,
      logger: silentLogger,
      now: () => new Date(clockMs),
    });
    await expect(recFailDispatcher.pollOnce()).rejects.toThrow(/recordFailure DB write error/);
    expect(recFailDispatcher.getHealthState(clockMs)).toMatchObject({
      status: 'failing',
      consecutivePollFailures: 1,
      lastCycleSucceededAt: null,
    });
    expect(recFailDispatcher.getHealthState(clockMs).lastClaimSucceededAt).not.toBeNull();

    // 6. Successful claim followed by unexpected releaseLease() exception during shutdown = cycle failure
    const releaseDb = createInMemoryOutboxPrisma([makeRow(704, 4), makeRow(705, 5)]);
    const releaseRepo = new OutboxRepository();
    vi.spyOn(releaseRepo, 'releaseLease').mockRejectedValueOnce(
      new Error('releaseLease DB disconnect'),
    );
    let firstItemEntered!: () => void;
    const itemStarted = new Promise<void>((resolve) => {
      firstItemEntered = resolve;
    });
    const releaseDispatcher = new OutboxDispatcher({
      workerId: 'worker-r6-release',
      prisma: releaseDb.prisma,
      outboxRepo: releaseRepo,
      supportedEventTypes: ALL_OUTBOX_EVENT_TYPES,
      enqueueJob: async () => {
        firstItemEntered();
        await new Promise((resolve) => setTimeout(resolve, 15));
      },
      pollIntervalMs: 5000,
      batchSize: 5,
      leaseTtlMs: 30000,
      maxAttempts: 3,
      logger: silentLogger,
      now: () => new Date(clockMs),
    });
    const releaseCycle = releaseDispatcher.pollOnce();
    await itemStarted;
    await releaseDispatcher.stop();
    await expect(releaseCycle).rejects.toThrow(/releaseLease DB disconnect/);
    expect(releaseDispatcher.getHealthState(clockMs).lastClaimSucceededAt).not.toBeNull();
    expect(releaseDispatcher.getHealthState(clockMs).lastCycleSucceededAt).toBeNull();
    expect(releaseDispatcher.getHealthState(clockMs).consecutivePollFailures).toBe(1);
    // 12. Shutdown reports non-healthy 'stopping' state
    expect(releaseDispatcher.getHealthState(clockMs).status).toBe('stopping');

    // 8 & 9. Repeated unexpected failures after a prior success -> failing; complete success -> recovery
    const recoveryRow = makeRow(706, 6);
    const recoverDb = createInMemoryOutboxPrisma([]);
    const recoverRepo = new OutboxRepository();
    const claimSpy = vi.spyOn(recoverRepo, 'claimPendingBatch');
    const markSpy = vi.spyOn(recoverRepo, 'markDispatched');
    const failSpy = vi.spyOn(recoverRepo, 'recordFailure');

    const recoverDispatcher = new OutboxDispatcher({
      workerId: 'worker-r6-recover',
      prisma: recoverDb.prisma,
      outboxRepo: recoverRepo,
      supportedEventTypes: ALL_OUTBOX_EVENT_TYPES,
      enqueueJob: () => Promise.resolve(),
      pollIntervalMs: 5000,
      batchSize: 5,
      leaseTtlMs: 30000,
      maxAttempts: 3,
      logger: silentLogger,
      now: () => new Date(clockMs),
    });

    // Establish initial complete successful empty cycle
    await recoverDispatcher.pollOnce();
    const initialSuccessAt = recoverDispatcher.getHealthState(clockMs).lastCycleSucceededAt;
    expect(initialSuccessAt).not.toBeNull();
    expect(recoverDispatcher.getHealthState(clockMs).status).toBe('healthy');

    // 3 consecutive unexpected post-claim exceptions must NOT advance lastCycleSucceededAt
    for (let i = 1; i <= 3; i += 1) {
      clockMs += 1000;
      claimSpy.mockResolvedValueOnce([recoveryRow]);
      markSpy.mockRejectedValueOnce(new Error(`post-claim failure ${String(i)}`));
      failSpy.mockRejectedValueOnce(new Error(`post-claim failure ${String(i)}`));
      await expect(recoverDispatcher.pollOnce()).rejects.toThrow(/post-claim failure/);
      expect(recoverDispatcher.getHealthState(clockMs).lastCycleSucceededAt).toBe(initialSuccessAt);
      expect(recoverDispatcher.getHealthState(clockMs).consecutivePollFailures).toBe(i);
    }
    expect(recoverDispatcher.getHealthState(clockMs).status).toBe('failing');
    expect(
      evaluateWorkerHeartbeatStatus({
        outboxDispatcherRunning: true,
        outboxDispatcherStatus: recoverDispatcher.getHealthState(clockMs).status,
        consumerStarted: true,
        consumerStatus: 'ready',
        mysqlUp: true,
        supportedEventTypes: ALL_OUTBOX_EVENT_TYPES,
      }).status,
    ).toBe('degraded');

    // Complete successful empty cycle recovers health and advances lastCycleSucceededAt
    clockMs += 1000;
    claimSpy.mockResolvedValueOnce([]);
    await recoverDispatcher.pollOnce();
    expect(recoverDispatcher.getHealthState(clockMs)).toMatchObject({
      status: 'healthy',
      consecutivePollFailures: 0,
      lastFailureCode: null,
    });
    expect(recoverDispatcher.getHealthState(clockMs).lastCycleSucceededAt).not.toBe(
      initialSuccessAt,
    );
  });
});
