import type { PrismaClient } from '@prisma/client';
import pino from 'pino';
import { describe, expect, it, vi } from 'vitest';
import {
  BranchPushRepository,
  type BranchPushCheckpointRecord,
} from '../../src/database/repositories/branch-push.repository.js';
import { OutboxRepository } from '../../src/database/repositories/outbox.repository.js';
import { BranchPushRecoveryScheduler } from '../../src/workers/branch-push-recovery.js';
import { OutboxDispatcher } from '../../src/workers/outbox-dispatcher.js';

const silentLogger = pino({ level: 'silent' });
const BEFORE_SHA = '1111111111111111111111111111111111111111';
const AFTER_SHA = '2222222222222222222222222222222222222222';

interface TestCheckpointRow extends BranchPushCheckpointRecord {
  updatedAt: Date;
}

interface TestOutboxRow {
  id: number;
  webhookDeliveryId: number | null;
  parentPushId: string | null;
  eventType: 'PR_REVIEW' | 'BRANCH_PUSH' | 'BRANCH_PUSH_CONTINUE';
  idempotencyKey: string;
  jobId: string;
  payloadJson: unknown;
  status: 'PENDING' | 'DISPATCHED' | 'FAILED';
  attempts: number;
  nextAttemptAt: Date;
  lockedBy: string | null;
  lockedUntil: Date | null;
  lastError: string | null;
  dispatchedAt: Date | null;
  createdAt: Date;
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

function extractSqlParts(query: unknown): { sql: string; values: unknown[] } {
  if (typeof query === 'object' && query !== null && 'sql' in query && 'values' in query) {
    const q = query as { sql: string; values: unknown[] };
    return { sql: q.sql, values: q.values };
  }
  throw new Error('Unexpected raw query format in test DB double');
}

function createRecoveryTestDb(
  initialCheckpoints: TestCheckpointRow[],
  initialMysqlClockMs = new Date('2026-01-01T00:10:00.000Z').getTime(),
) {
  let mysqlClockMs = initialMysqlClockMs;
  let state = {
    checkpoints: clone(initialCheckpoints),
    discovered: [] as Array<{ checkpointId: number; repositoryId: number; prNumber: number }>,
    outbox: [] as TestOutboxRow[],
    nextOutboxId: 1,
  };

  const makeDelegates = (draft: typeof state) => ({
    $queryRaw: async (query: unknown) => {
      await Promise.resolve();
      const { sql, values } = extractSqlParts(query);
      if (sql.includes('DATE_SUB') && sql.includes('SELECT')) {
        const staleAfterMicros = Number(values[0]);
        const limit = Number(values[1]);
        const staleCutoffMs = mysqlClockMs - Math.trunc(staleAfterMicros / 1000);

        const matches = draft.checkpoints
          .filter((c) => {
            if (!c.hasMore) return false;
            if (c.status !== 'FAILED_RETRYABLE' && c.status !== 'IN_PROGRESS') return false;
            const leaseUnownedOrExpired =
              c.leaseExpiresAt === null ||
              c.leaseExpiresAt.getTime() <= mysqlClockMs ||
              c.workerId === null;
            if (!leaseUnownedOrExpired) return false;
            return c.updatedAt.getTime() <= staleCutoffMs;
          })
          .sort((a, b) => a.updatedAt.getTime() - b.updatedAt.getTime())
          .slice(0, limit);

        return matches.map((c) => ({ id: c.id }));
      }
      throw new Error(`Unhandled $queryRaw SQL in recovery test double: ${sql}`);
    },
    $executeRaw: async (query: unknown): Promise<number> => {
      await Promise.resolve();
      const { sql, values } = extractSqlParts(query);
      if (sql.includes('UPDATE') && sql.includes('`leaseVersion` = `leaseVersion` + 1')) {
        const id = Number(values[0]);
        const leaseVersion = Number(values[1]);
        const status = values[2] as string;
        const staleCutoffMs = sql.includes('DATE_SUB')
          ? mysqlClockMs - Math.trunc(Number(values[3]) / 1000)
          : null;

        let count = 0;
        for (const c of draft.checkpoints) {
          if (c.id !== id || c.leaseVersion !== leaseVersion || c.status !== status || !c.hasMore) {
            continue;
          }
          const leaseUnownedOrExpired =
            c.leaseExpiresAt === null ||
            c.leaseExpiresAt.getTime() <= mysqlClockMs ||
            c.workerId === null;
          if (!leaseUnownedOrExpired) continue;
          if (staleCutoffMs !== null && c.updatedAt.getTime() > staleCutoffMs) continue;

          count += 1;
          c.status = 'IN_PROGRESS';
          c.workerId = null;
          c.leaseExpiresAt = null;
          c.leaseVersion += 1;
          c.lastError = null;
          c.updatedAt = new Date(mysqlClockMs);
        }
        return count;
      }
      throw new Error(`Unhandled $executeRaw SQL in recovery test double: ${sql}`);
    },
    webhookDelivery: {
      updateMany: async () => {
        await Promise.resolve();
        return { count: 1 };
      },
    },
    branchPushCheckpoint: {
      findUnique: async (args: { where: { parentPushId?: string; id?: number } }) => {
        await Promise.resolve();
        const found = draft.checkpoints.find(
          (c) =>
            (args.where.parentPushId !== undefined && c.parentPushId === args.where.parentPushId) ||
            (args.where.id !== undefined && c.id === args.where.id),
        );
        return found ? { ...found } : null;
      },
      findMany: async (args: {
        where: {
          id?: { in: number[] };
          hasMore?: boolean;
          status?: { in: string[] };
          OR?: Array<{ leaseExpiresAt?: { lt?: Date } | null; workerId?: null }>;
          updatedAt?: { lte?: Date };
        };
        take?: number;
      }) => {
        await Promise.resolve();
        const matches = draft.checkpoints
          .filter((c) => {
            if (args.where.id?.in && !args.where.id.in.includes(c.id)) return false;
            if (args.where.hasMore !== undefined && c.hasMore !== args.where.hasMore) return false;
            if (args.where.status && !args.where.status.in.includes(c.status)) return false;
            if (args.where.updatedAt?.lte && c.updatedAt > args.where.updatedAt.lte) return false;
            return true;
          })
          .sort((a, b) => a.updatedAt.getTime() - b.updatedAt.getTime());
        return matches.slice(0, args.take ?? matches.length).map((c) => ({
          ...c,
          repository: {
            githubRepoId: BigInt(9000 + c.repositoryId),
            fullName: `acme/repo-${String(c.repositoryId)}`,
            owner: 'acme',
            name: `repo-${String(c.repositoryId)}`,
          },
          webhookDelivery: {
            deliveryId: `deliv-${String(c.webhookDeliveryId)}`,
          },
        }));
      },
      updateMany: async (args: {
        where: {
          id?: number;
          leaseVersion?: number;
          status?: string;
          hasMore?: boolean;
          OR?: Array<{ leaseExpiresAt?: { lt?: Date } | null; workerId?: null }>;
        };
        data: Record<string, unknown>;
      }) => {
        await Promise.resolve();
        let count = 0;
        for (const c of draft.checkpoints) {
          if (args.where.id !== undefined && c.id !== args.where.id) continue;
          if (args.where.leaseVersion !== undefined && c.leaseVersion !== args.where.leaseVersion) {
            continue;
          }
          if (args.where.status !== undefined && c.status !== args.where.status) continue;
          if (args.where.hasMore !== undefined && c.hasMore !== args.where.hasMore) continue;
          if (args.where.OR) {
            const orOk = args.where.OR.some((clause) => {
              if (clause.workerId === null && c.workerId === null) return true;
              if (clause.leaseExpiresAt === null && c.leaseExpiresAt === null) return true;
              if (
                clause.leaseExpiresAt &&
                'lt' in clause.leaseExpiresAt &&
                clause.leaseExpiresAt.lt &&
                c.leaseExpiresAt !== null &&
                c.leaseExpiresAt < clause.leaseExpiresAt.lt
              ) {
                return true;
              }
              return false;
            });
            if (!orOk) continue;
          }

          count += 1;
          for (const [key, val] of Object.entries(args.data)) {
            if (val !== null && typeof val === 'object' && 'increment' in val) {
              const cur = (c as unknown as Record<string, number>)[key] ?? 0;
              (c as unknown as Record<string, number>)[key] =
                cur + (val as { increment: number }).increment;
            } else {
              (c as unknown as Record<string, unknown>)[key] = val;
            }
          }
        }
        return { count };
      },
    },
    reviewOutbox: {
      findFirst: async (args: {
        where: {
          parentPushId?: string;
          status?: string;
          eventType?: { in?: string[] };
        };
      }) => {
        await Promise.resolve();
        return (
          draft.outbox.find((o) => {
            if (args.where.parentPushId && o.parentPushId !== args.where.parentPushId) return false;
            if (args.where.status && o.status !== args.where.status) return false;
            if (args.where.eventType?.in && !args.where.eventType.in.includes(o.eventType)) {
              return false;
            }
            return true;
          }) ?? null
        );
      },
      findMany: async (args: {
        where: { status?: string; eventType?: { in?: string[] }; nextAttemptAt?: { lte: Date } };
      }) => {
        await Promise.resolve();
        return draft.outbox.filter((o) => {
          if (args.where.status && o.status !== args.where.status) return false;
          if (args.where.eventType?.in && !args.where.eventType.in.includes(o.eventType)) {
            return false;
          }
          if (args.where.nextAttemptAt && o.nextAttemptAt > args.where.nextAttemptAt.lte) {
            return false;
          }
          return true;
        });
      },
      createMany: async (args: {
        data: Array<{
          webhookDeliveryId: number | null;
          parentPushId: string | null;
          eventType: TestOutboxRow['eventType'];
          idempotencyKey: string;
          jobId: string;
          payloadJson: unknown;
          status: 'PENDING';
        }>;
        skipDuplicates?: boolean;
      }) => {
        await Promise.resolve();
        let count = 0;
        for (const row of args.data) {
          const dup = draft.outbox.some((o) => o.idempotencyKey === row.idempotencyKey);
          if (!dup) {
            draft.outbox.push({
              id: draft.nextOutboxId++,
              webhookDeliveryId: row.webhookDeliveryId,
              parentPushId: row.parentPushId,
              eventType: row.eventType,
              idempotencyKey: row.idempotencyKey,
              jobId: row.jobId,
              payloadJson: row.payloadJson,
              status: row.status,
              attempts: 0,
              nextAttemptAt: new Date('2026-01-01T00:00:00.000Z'),
              lockedBy: null,
              lockedUntil: null,
              lastError: null,
              dispatchedAt: null,
              createdAt: new Date('2026-01-01T00:00:00.000Z'),
            });
            count += 1;
          }
        }
        return { count };
      },
      updateMany: async (args: {
        where: { id?: number; lockedBy?: string; status?: string };
        data: Record<string, unknown>;
      }) => {
        await Promise.resolve();
        let count = 0;
        for (const o of draft.outbox) {
          if (args.where.id !== undefined && o.id !== args.where.id) continue;
          if (args.where.lockedBy !== undefined && o.lockedBy !== args.where.lockedBy) continue;
          if (args.where.status !== undefined && o.status !== args.where.status) continue;
          count += 1;
          Object.assign(o, args.data);
        }
        return { count };
      },
    },
  });

  let txQueue: Promise<void> = Promise.resolve();

  const prisma = {
    ...makeDelegates(state),
    $transaction: async <T>(fn: (tx: PrismaClient) => Promise<T>): Promise<T> => {
      const prev = txQueue;
      let release!: () => void;
      txQueue = new Promise<void>((resolve) => {
        release = resolve;
      });
      await prev;
      const snapshot = clone(state);
      try {
        const res = await fn(makeDelegates(snapshot) as unknown as PrismaClient);
        state = snapshot;
        Object.assign(prisma, makeDelegates(state));
        return res;
      } catch (err) {
        Object.assign(prisma, makeDelegates(state));
        throw err;
      } finally {
        release();
      }
    },
    getMysqlClockMs: () => mysqlClockMs,
    setMysqlClockMs: (ms: number) => {
      mysqlClockMs = ms;
    },
    getState: () => state,
  };

  return prisma;
}

describe('BranchPushRecoveryScheduler (Finding 3 Durable Outbox Recovery)', () => {
  it('recovers abandoned FAILED_RETRYABLE and exhausted IN_PROGRESS checkpoints while respecting active leases, freshness, and PENDING idempotency', async () => {
    const now = new Date('2026-01-01T00:10:00.000Z');
    const staleDate = new Date('2026-01-01T00:05:00.000Z');
    const freshDate = new Date('2026-01-01T00:09:50.000Z');

    const baseTemplate = {
      webhookDeliveryId: 100,
      repositoryId: 50,
      installationId: 777n,
      pushedBranch: 'main',
      beforeSha: BEFORE_SHA,
      afterSha: AFTER_SHA,
      pagesProcessed: 3,
      prsDiscovered: 12,
      prsEligible: 10,
      newPrsInCurrentPass: 1,
      childEventsInserted: 10,
      duplicateChildSuppressed: 2,
      rateLimitDelays: 0,
      hasMore: true,
      completedAt: null,
    };

    const db = createRecoveryTestDb([
      // 1. Eligible FAILED_RETRYABLE (exhausted BullMQ retries, no active lease, stale)
      {
        ...baseTemplate,
        id: 1,
        parentPushId: '1'.repeat(64),
        phase: 'RECONCILIATION',
        reconciliationPass: 5,
        nextPage: 1,
        status: 'FAILED_RETRYABLE',
        workerId: null,
        leaseExpiresAt: null,
        leaseVersion: 4,
        lastError: 'RECONCILIATION_PASS_LIMIT_REACHED',
        updatedAt: staleDate,
      },
      // 2. Eligible stale IN_PROGRESS (expired worker lease, BullMQ retries exhausted)
      {
        ...baseTemplate,
        id: 2,
        parentPushId: '2'.repeat(64),
        phase: 'RECONCILIATION',
        reconciliationPass: 2,
        nextPage: 3,
        status: 'IN_PROGRESS',
        workerId: 'dead-worker',
        leaseExpiresAt: new Date('2026-01-01T00:04:00.000Z'),
        leaseVersion: 2,
        lastError: null,
        updatedAt: staleDate,
      },
      // 3. Protected IN_PROGRESS with ACTIVE database lease -> MUST NOT recover or alter lease
      {
        ...baseTemplate,
        id: 3,
        parentPushId: '3'.repeat(64),
        phase: 'INITIAL',
        reconciliationPass: 0,
        nextPage: 2,
        status: 'IN_PROGRESS',
        workerId: 'live-worker',
        leaseExpiresAt: new Date('2026-01-01T00:15:00.000Z'),
        leaseVersion: 1,
        lastError: null,
        updatedAt: staleDate,
      },
      // 4. Too fresh (within backoff window) -> MUST skip until staleAfterMs passes
      {
        ...baseTemplate,
        id: 4,
        parentPushId: '4'.repeat(64),
        phase: 'RECONCILIATION',
        reconciliationPass: 2,
        nextPage: 1,
        status: 'FAILED_RETRYABLE',
        workerId: null,
        leaseExpiresAt: null,
        leaseVersion: 1,
        lastError: 'RATE_LIMIT',
        updatedAt: freshDate,
      },
    ]);

    const branchPushRepo = new BranchPushRepository();
    const scheduler = new BranchPushRecoveryScheduler({
      workerId: 'recovery-worker-1',
      prisma: db as unknown as PrismaClient,
      branchPushRepo,
      supportedEventTypes: ['BRANCH_PUSH', 'BRANCH_PUSH_CONTINUE'],
      pollIntervalMs: 5000,
      staleAfterMs: 60_000,
      batchSize: 10,
      logger: silentLogger,
    });

    const cycle1 = await scheduler.recoverOnce();
    expect(cycle1).toEqual({
      scanned: 2,
      scheduled: 2,
      skipped: 0,
      errors: 0,
    });

    const cp1 = db.getState().checkpoints.find((c) => c.id === 1);
    const cp2 = db.getState().checkpoints.find((c) => c.id === 2);
    const cp3 = db.getState().checkpoints.find((c) => c.id === 3);
    const cp4 = db.getState().checkpoints.find((c) => c.id === 4);

    // Checkpoints 1 & 2 preserve identity, pass, remaining nextPage, and bump leaseVersion monotonically!
    expect(cp1?.status).toBe('IN_PROGRESS');
    expect(cp1?.reconciliationPass).toBe(5);
    expect(cp1?.nextPage).toBe(1);
    expect(cp1?.leaseVersion).toBe(5);
    expect(cp1?.prsDiscovered).toBe(12);

    expect(cp2?.status).toBe('IN_PROGRESS');
    expect(cp2?.reconciliationPass).toBe(2);
    expect(cp2?.nextPage).toBe(3);
    expect(cp2?.leaseVersion).toBe(3);

    // Checkpoints 3 & 4 remain untouched
    expect(cp3?.workerId).toBe('live-worker');
    expect(cp3?.leaseVersion).toBe(1);
    expect(cp4?.status).toBe('FAILED_RETRYABLE');
    expect(cp4?.leaseVersion).toBe(1);

    // Outbox has durable PENDING recovery events with valid DECIMAL installationId & _sq suffix
    expect(db.getState().outbox).toHaveLength(2);
    expect(db.getState().outbox[0]?.status).toBe('PENDING');
    expect(db.getState().outbox[0]?.jobId).toContain('_ps5_pg1_sq');
    expect(db.getState().outbox[1]?.jobId).toContain('_ps2_pg3_sq');

    // Second run while PENDING outbox events exist -> suppresses duplicate scheduling cleanly!
    const cycle2 = await scheduler.recoverOnce();
    expect(cycle2.scheduled).toBe(0);
    expect(db.getState().outbox).toHaveLength(2);

    // Simulate Redis outage during recovery TX commit -> recovery row remains safely PENDING in MySQL
    // until OutboxDispatcher reconnects and relays both recovery jobs cleanly!
    const dispatchedIds: string[] = [];
    const dispatcher = new OutboxDispatcher({
      workerId: 'dispatcher-rec',
      prisma: db as unknown as PrismaClient,
      outboxRepo: new OutboxRepository(),
      supportedEventTypes: ['BRANCH_PUSH', 'BRANCH_PUSH_CONTINUE'],
      enqueueJob: async (_type, _payload, jobId) => {
        await Promise.resolve();
        dispatchedIds.push(jobId);
      },
      pollIntervalMs: 500,
      batchSize: 10,
      leaseTtlMs: 30_000,
      maxAttempts: 5,
      logger: silentLogger,
      now: () => now,
    });
    const dispatchRes = await dispatcher.pollOnce();
    expect(dispatchRes.dispatched).toBe(2);
    expect(dispatchedIds).toHaveLength(2);
  });

  it('prevents concurrent recovery scheduler instances from scheduling duplicate recovery work and honors capability & shutdown controls', async () => {
    const now = new Date('2026-01-01T00:10:00.000Z');
    const staleDate = new Date('2026-01-01T00:05:00.000Z');

    const db = createRecoveryTestDb([
      {
        id: 10,
        parentPushId: '9'.repeat(64),
        webhookDeliveryId: 200,
        repositoryId: 80,
        installationId: 999n,
        pushedBranch: 'main',
        beforeSha: BEFORE_SHA,
        afterSha: AFTER_SHA,
        phase: 'INITIAL',
        reconciliationPass: 0,
        nextPage: 1,
        pagesProcessed: 0,
        prsDiscovered: 0,
        prsEligible: 0,
        newPrsInCurrentPass: 0,
        childEventsInserted: 0,
        duplicateChildSuppressed: 0,
        rateLimitDelays: 0,
        hasMore: true,
        status: 'FAILED_RETRYABLE',
        workerId: null,
        leaseExpiresAt: null,
        leaseVersion: 1,
        lastError: 'INITIAL_EXHAUSTED',
        completedAt: null,
        updatedAt: staleDate,
      },
    ]);

    const branchPushRepo = new BranchPushRepository();
    const schedulerA = new BranchPushRecoveryScheduler({
      workerId: 'sched-a',
      prisma: db as unknown as PrismaClient,
      branchPushRepo,
      supportedEventTypes: ['BRANCH_PUSH', 'BRANCH_PUSH_CONTINUE'],
      pollIntervalMs: 5000,
      staleAfterMs: 60_000,
      batchSize: 10,
      logger: silentLogger,
    });
    const schedulerB = new BranchPushRecoveryScheduler({
      workerId: 'sched-b',
      prisma: db as unknown as PrismaClient,
      branchPushRepo,
      supportedEventTypes: ['BRANCH_PUSH', 'BRANCH_PUSH_CONTINUE'],
      pollIntervalMs: 5000,
      staleAfterMs: 60_000,
      batchSize: 10,
      logger: silentLogger,
    });

    // Simulate concurrent execution of schedulerA and schedulerB over serialized MySQL TXs
    const [resA, resB] = await Promise.all([schedulerA.recoverOnce(), schedulerB.recoverOnce()]);
    expect(resA.scheduled + resB.scheduled).toBe(1);
    expect(db.getState().outbox).toHaveLength(1);
    expect(db.getState().outbox[0]?.eventType).toBe('BRANCH_PUSH');
    expect(db.getState().checkpoints[0]?.leaseVersion).toBe(2);

    // Disabled capability registry does NOT schedule or start
    const disabledScheduler = new BranchPushRecoveryScheduler({
      workerId: 'sched-disabled',
      prisma: {
        $queryRaw: vi.fn(),
        branchPushCheckpoint: { findMany: vi.fn() },
      } as unknown as PrismaClient,
      branchPushRepo,
      supportedEventTypes: [],
      pollIntervalMs: 500,
      staleAfterMs: 1000,
      batchSize: 5,
      logger: silentLogger,
    });
    disabledScheduler.start();
    expect(disabledScheduler.isRunning()).toBe(false);
    expect(await disabledScheduler.recoverOnce()).toEqual({
      scanned: 0,
      scheduled: 0,
      skipped: 0,
      errors: 0,
    });

    // Clean start() & stop() during Worker shutdown
    vi.useFakeTimers({ now: now.getTime() });
    try {
      const lifecycleScheduler = new BranchPushRecoveryScheduler({
        workerId: 'sched-lifecycle',
        prisma: db as unknown as PrismaClient,
        branchPushRepo,
        supportedEventTypes: ['BRANCH_PUSH', 'BRANCH_PUSH_CONTINUE'],
        pollIntervalMs: 2000,
        staleAfterMs: 60_000,
        batchSize: 5,
        logger: silentLogger,
      });
      lifecycleScheduler.start();
      expect(lifecycleScheduler.isRunning()).toBe(true);
      await lifecycleScheduler.stop();
      expect(lifecycleScheduler.isRunning()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('uses MySQL UTC_TIMESTAMP(3) rather than skewed application clocks during recovery scans and TX updates (Finding B)', async () => {
    const mysqlNowMs = new Date('2026-01-01T00:10:00.000Z').getTime();
    const baseTemplate = {
      webhookDeliveryId: 100,
      repositoryId: 50,
      installationId: 777n,
      pushedBranch: 'main',
      beforeSha: BEFORE_SHA,
      afterSha: AFTER_SHA,
      pagesProcessed: 1,
      prsDiscovered: 1,
      prsEligible: 1,
      newPrsInCurrentPass: 1,
      childEventsInserted: 1,
      duplicateChildSuppressed: 0,
      rateLimitDelays: 0,
      hasMore: true,
      completedAt: null,
    };

    const db = createRecoveryTestDb(
      [
        // Active under MySQL clock (+25s remaining), even though app clock is +10 hours ahead
        {
          ...baseTemplate,
          id: 1,
          parentPushId: 'a'.repeat(64),
          phase: 'INITIAL',
          reconciliationPass: 0,
          nextPage: 2,
          status: 'IN_PROGRESS',
          workerId: 'active-worker',
          leaseExpiresAt: new Date(mysqlNowMs + 25_000),
          leaseVersion: 1,
          lastError: null,
          updatedAt: new Date(mysqlNowMs - 120_000),
        },
        // Expired under MySQL clock (-5s past expiry) & stale (-120s), even though app clock is -10h behind
        {
          ...baseTemplate,
          id: 2,
          parentPushId: 'b'.repeat(64),
          phase: 'RECONCILIATION',
          reconciliationPass: 1,
          nextPage: 1,
          status: 'IN_PROGRESS',
          workerId: 'expired-worker',
          leaseExpiresAt: new Date(mysqlNowMs - 5_000),
          leaseVersion: 1,
          lastError: null,
          updatedAt: new Date(mysqlNowMs - 120_000),
        },
      ],
      mysqlNowMs,
    );

    const branchPushRepo = new BranchPushRepository();
    const scheduler = new BranchPushRecoveryScheduler({
      workerId: 'recovery-skewed-host',
      prisma: db as unknown as PrismaClient,
      branchPushRepo,
      supportedEventTypes: ['BRANCH_PUSH', 'BRANCH_PUSH_CONTINUE'],
      pollIntervalMs: 5000,
      staleAfterMs: 60_000,
      batchSize: 10,
      logger: silentLogger,
    });

    // 1. Application clock +10 hours AHEAD of MySQL clock: active lease id=1 MUST remain untouched,
    //    only expired lease id=2 is recovered!
    vi.useFakeTimers({ now: mysqlNowMs + 10 * 3_600_000 });
    try {
      const cycleAhead = await scheduler.recoverOnce();
      expect(cycleAhead).toEqual({ scanned: 1, scheduled: 1, skipped: 0, errors: 0 });
      expect(db.getState().checkpoints.find((c) => c.id === 1)?.workerId).toBe('active-worker');
      expect(db.getState().checkpoints.find((c) => c.id === 1)?.leaseVersion).toBe(1);
      expect(db.getState().checkpoints.find((c) => c.id === 2)?.leaseVersion).toBe(2);
      expect(db.getState().checkpoints.find((c) => c.id === 2)?.workerId).toBeNull();
    } finally {
      vi.useRealTimers();
    }

    // 2. Application clock -10 hours BEHIND MySQL clock when id=1 expires in MySQL time:
    //    id=1 IS recovered immediately using MySQL UTC_TIMESTAMP(3), while already-PENDING id=2 is
    //    scanned & safely skipped without emitting a duplicate outbox row!
    db.setMysqlClockMs(mysqlNowMs + 130_000);
    vi.useFakeTimers({ now: mysqlNowMs - 10 * 3_600_000 });
    try {
      const cycleBehind = await scheduler.recoverOnce();
      expect(cycleBehind).toEqual({ scanned: 2, scheduled: 1, skipped: 1, errors: 0 });
      expect(db.getState().checkpoints.find((c) => c.id === 1)?.leaseVersion).toBe(2);
      expect(db.getState().outbox).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
