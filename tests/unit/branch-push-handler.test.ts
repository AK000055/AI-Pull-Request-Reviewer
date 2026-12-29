import type { PrismaClient } from '@prisma/client';
import pino from 'pino';
import { describe, expect, it, vi } from 'vitest';
import { SUPPORTED_EVENT_TYPES } from '../../src/config/supported-events.js';
import {
  BranchPushRepository,
  StaleBranchPushCheckpointError,
  type BranchPushCheckpointRecord,
} from '../../src/database/repositories/branch-push.repository.js';
import { OutboxRepository } from '../../src/database/repositories/outbox.repository.js';
import {
  ReviewRunRepository,
  type ReviewRunRecord,
} from '../../src/database/repositories/review-run.repository.js';
import { GitHubRateLimitError } from '../../src/modules/github/github-app.client.js';
import type { PrFetcher } from '../../src/modules/github/pr-fetcher.js';
import { BranchPushHandler } from '../../src/modules/reviews/branch-push.handler.js';
import type { InstallationConcurrencyLimiter } from '../../src/queue/installation-limiter.js';
import {
  buildBranchPushContinueOutboxIdempotencyKey,
  buildChildPrReviewOutboxIdempotencyKey,
  buildPrReviewJobId,
} from '../../src/queue/review-queue.js';
import { NonRetryableError, ConfigurationError, RetryableError } from '../../src/utils/errors.js';
import { OutboxDispatcher } from '../../src/workers/outbox-dispatcher.js';

const silentLogger = pino({ level: 'silent' });
const createPassThroughLimiter = (): Pick<
  InstallationConcurrencyLimiter,
  'withInstallationPermit'
> => ({
  withInstallationPermit: async (_inst, fn) => fn(new AbortController().signal),
});
const PARENT_PUSH_ID = 'b'.repeat(64);
const BEFORE_SHA = '1111111111111111111111111111111111111111';
const AFTER_SHA = '2222222222222222222222222222222222222222';
const ALT_BASE_SHA = '3333333333333333333333333333333333333333';
const ALT_HEAD_SHA = '4444444444444444444444444444444444444444';

interface DiscoveredRow {
  checkpointId: number;
  repositoryId: number;
  prNumber: number;
}

interface OutboxRow {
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
  throw new Error('Unexpected raw query format in branch-push test DB double');
}

function createInMemoryBranchPushDb(
  initialCheckpoint?: Partial<BranchPushCheckpointRecord>,
  initialMysqlClockMs = new Date('2026-01-01T00:00:00.000Z').getTime(),
) {
  let mysqlClockMs = initialMysqlClockMs;
  let onBeforeFinalPageUpdateHook: (() => void) | null = null;

  const checkpoint: BranchPushCheckpointRecord = {
    id: 1,
    parentPushId: PARENT_PUSH_ID,
    webhookDeliveryId: 100,
    repositoryId: 50,
    installationId: 777n,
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
    status: 'IN_PROGRESS',
    workerId: null,
    leaseExpiresAt: null,
    leaseVersion: 0,
    lastError: null,
    completedAt: null,
    updatedAt: new Date(initialMysqlClockMs),
    ...initialCheckpoint,
  };

  let state = {
    checkpoint,
    discovered: [] as DiscoveredRow[],
    outbox: [] as OutboxRow[],
    reviewRuns: [] as ReviewRunRecord[],
    nextOutboxId: 1,
    nextReviewRunId: 1,
  };

  const makeDelegates = (draft: typeof state) => ({
    $queryRaw: async (query: unknown) => {
      await Promise.resolve();
      const { sql, values } = extractSqlParts(query);
      if (sql.includes('SELECT') && sql.includes('leaseActive')) {
        const id = Number(values[0]);
        if (draft.checkpoint.id !== id) {
          return [];
        }
        const active =
          draft.checkpoint.leaseExpiresAt !== null &&
          draft.checkpoint.leaseExpiresAt.getTime() > mysqlClockMs
            ? 1
            : 0;
        return [{ leaseActive: active }];
      }
      throw new Error(`Unhandled $queryRaw SQL in branch-push test double: ${sql}`);
    },
    $executeRaw: async (query: unknown): Promise<number> => {
      await Promise.resolve();
      const { sql, values } = extractSqlParts(query);
      const cp = draft.checkpoint;

      // 1. claimCheckpointLease
      if (
        sql.includes('UPDATE') &&
        sql.includes('`leaseVersion` = `leaseVersion` + 1') &&
        sql.includes('DATE_ADD')
      ) {
        const workerId = values[0] as string;
        const durationMs = Math.trunc(Number(values[1]) / 1000);
        const id = Number(values[2]);
        const parentPushId = values[3] as string;
        const leaseVersion = Number(values[4]);

        if (
          cp.id !== id ||
          cp.parentPushId !== parentPushId ||
          cp.leaseVersion !== leaseVersion ||
          (cp.status !== 'IN_PROGRESS' && cp.status !== 'FAILED_RETRYABLE')
        ) {
          return 0;
        }
        const unownedOrExpired =
          cp.leaseExpiresAt === null ||
          cp.leaseExpiresAt.getTime() <= mysqlClockMs ||
          cp.workerId === null;
        if (!unownedOrExpired) {
          return 0;
        }

        cp.workerId = workerId;
        cp.leaseExpiresAt = new Date(mysqlClockMs + durationMs);
        cp.leaseVersion += 1;
        cp.updatedAt = new Date(mysqlClockMs);
        return 1;
      }

      // 2. renewCheckpointLease
      if (
        sql.includes('UPDATE') &&
        sql.includes('DATE_ADD') &&
        !sql.includes('`leaseVersion` = `leaseVersion` + 1') &&
        !sql.includes('`pagesProcessed` = `pagesProcessed` + 1')
      ) {
        const durationMs = Math.trunc(Number(values[0]) / 1000);
        const id = Number(values[1]);
        const workerId = values[2] as string;
        const leaseVersion = Number(values[3]);

        if (
          cp.id !== id ||
          cp.workerId !== workerId ||
          cp.leaseVersion !== leaseVersion ||
          (cp.status !== 'IN_PROGRESS' && cp.status !== 'FAILED_RETRYABLE') ||
          cp.leaseExpiresAt === null ||
          cp.leaseExpiresAt.getTime() <= mysqlClockMs
        ) {
          return 0;
        }

        cp.leaseExpiresAt = new Date(mysqlClockMs + durationMs);
        cp.updatedAt = new Date(mysqlClockMs);
        return 1;
      }

      // 3. releaseCheckpointLease
      if (
        sql.includes('UPDATE') &&
        sql.includes('`workerId` = NULL') &&
        !sql.includes('`status` =')
      ) {
        const id = Number(values[0]);
        const workerId = values[1] as string;
        const leaseVersion = Number(values[2]);

        if (
          cp.id !== id ||
          cp.workerId !== workerId ||
          cp.leaseVersion !== leaseVersion ||
          (cp.status !== 'IN_PROGRESS' && cp.status !== 'FAILED_RETRYABLE') ||
          cp.leaseExpiresAt === null ||
          cp.leaseExpiresAt.getTime() <= mysqlClockMs
        ) {
          return 0;
        }

        cp.workerId = null;
        cp.leaseExpiresAt = null;
        cp.updatedAt = new Date(mysqlClockMs);
        return 1;
      }

      // 4. recordRateLimitDelay
      if (sql.includes('UPDATE') && sql.includes('`rateLimitDelays` = `rateLimitDelays` + 1')) {
        const lastError = values[0] as string;
        const parentPushId = values[1] as string;
        const workerId = values[2] as string;
        const leaseVersion = Number(values[3]);

        if (
          cp.parentPushId !== parentPushId ||
          cp.workerId !== workerId ||
          cp.leaseVersion !== leaseVersion ||
          (cp.status !== 'IN_PROGRESS' && cp.status !== 'FAILED_RETRYABLE') ||
          cp.leaseExpiresAt === null ||
          cp.leaseExpiresAt.getTime() <= mysqlClockMs
        ) {
          return 0;
        }

        cp.rateLimitDelays += 1;
        cp.lastError = lastError;
        cp.updatedAt = new Date(mysqlClockMs);
        return 1;
      }

      // 5. markCheckpointFailed
      if (
        sql.includes('UPDATE') &&
        sql.includes('`status` = ?') &&
        !sql.includes('`leaseVersion` = `leaseVersion` + 1') &&
        !sql.includes('`pagesProcessed` = `pagesProcessed` + 1')
      ) {
        const status = values[0] as 'FAILED_RETRYABLE' | 'FAILED_PERMANENT';
        const lastError = values[1] as string;
        const byId = sql.includes('WHERE `id` = ?');
        const target = values[2];
        const workerId = values[3] as string;
        const leaseVersion = Number(values[4]);

        const targetMatches = byId ? cp.id === Number(target) : cp.parentPushId === String(target);
        if (
          !targetMatches ||
          cp.workerId !== workerId ||
          cp.leaseVersion !== leaseVersion ||
          (cp.status !== 'IN_PROGRESS' && cp.status !== 'FAILED_RETRYABLE') ||
          cp.leaseExpiresAt === null ||
          cp.leaseExpiresAt.getTime() <= mysqlClockMs
        ) {
          return 0;
        }

        cp.status = status;
        cp.workerId = null;
        cp.leaseExpiresAt = null;
        cp.lastError = lastError;
        cp.updatedAt = new Date(mysqlClockMs);
        return 1;
      }

      // 6. commitPageProgressInTx final conditional update
      if (sql.includes('UPDATE') && sql.includes('`pagesProcessed` = `pagesProcessed` + 1')) {
        onBeforeFinalPageUpdateHook?.();

        let idx = 0;
        const nextPhase = values[idx++] as BranchPushCheckpointRecord['phase'];
        const nextPass = Number(values[idx++]);
        const nextPage = Number(values[idx++]);
        const newDiscovered = Number(values[idx++]);
        const newEligible = Number(values[idx++]);
        const newInPass = Number(values[idx++]);
        const newChildInserted = Number(values[idx++]);
        const newDupSuppressed = Number(values[idx++]);
        const nextHasMore = Boolean(values[idx++]);
        const nextStatus = values[idx++] as BranchPushCheckpointRecord['status'];
        const nextWorkerId = values[idx++] as string | null;
        const renewedDurationMs = sql.includes('DATE_ADD')
          ? Math.trunc(Number(values[idx++]) / 1000)
          : null;
        const nextLastError = values[idx++] as string | null;

        const whereId = Number(values[idx++]);
        const whereWorkerId = values[idx++] as string;
        const whereLeaseVersion = Number(values[idx++]);
        const wherePhase = values[idx++] as BranchPushCheckpointRecord['phase'];
        const wherePass = Number(values[idx++]);
        const wherePage = Number(values[idx]);

        if (
          cp.id !== whereId ||
          cp.workerId !== whereWorkerId ||
          cp.leaseVersion !== whereLeaseVersion ||
          cp.phase !== wherePhase ||
          cp.reconciliationPass !== wherePass ||
          cp.nextPage !== wherePage ||
          (cp.status !== 'IN_PROGRESS' && cp.status !== 'FAILED_RETRYABLE') ||
          cp.leaseExpiresAt === null ||
          cp.leaseExpiresAt.getTime() <= mysqlClockMs
        ) {
          return 0;
        }

        cp.phase = nextPhase;
        cp.reconciliationPass = nextPass;
        cp.nextPage = nextPage;
        cp.pagesProcessed += 1;
        cp.prsDiscovered += newDiscovered;
        cp.prsEligible += newEligible;
        cp.newPrsInCurrentPass = newInPass;
        cp.childEventsInserted += newChildInserted;
        cp.duplicateChildSuppressed += newDupSuppressed;
        cp.hasMore = nextHasMore;
        cp.status = nextStatus;
        cp.workerId = nextWorkerId;
        cp.leaseExpiresAt =
          renewedDurationMs !== null ? new Date(mysqlClockMs + renewedDurationMs) : null;
        cp.lastError = nextLastError;
        cp.completedAt = nextStatus === 'COMPLETED' ? new Date(mysqlClockMs) : null;
        cp.updatedAt = new Date(mysqlClockMs);
        return 1;
      }

      // 7. scheduleRetryRecoveryInTx
      if (
        sql.includes('UPDATE') &&
        sql.includes("`status` = 'IN_PROGRESS'") &&
        sql.includes('`leaseVersion` = `leaseVersion` + 1')
      ) {
        const id = Number(values[0]);
        const leaseVersion = Number(values[1]);
        const status = values[2] as string;
        const staleCutoffMs = sql.includes('DATE_SUB')
          ? mysqlClockMs - Math.trunc(Number(values[3]) / 1000)
          : null;

        if (
          cp.id !== id ||
          cp.leaseVersion !== leaseVersion ||
          cp.status !== status ||
          !cp.hasMore
        ) {
          return 0;
        }
        const unownedOrExpired =
          cp.leaseExpiresAt === null ||
          cp.leaseExpiresAt.getTime() <= mysqlClockMs ||
          cp.workerId === null;
        if (!unownedOrExpired) {
          return 0;
        }
        if (staleCutoffMs !== null && cp.updatedAt && cp.updatedAt.getTime() > staleCutoffMs) {
          return 0;
        }

        cp.status = 'IN_PROGRESS';
        cp.workerId = null;
        cp.leaseExpiresAt = null;
        cp.leaseVersion += 1;
        cp.lastError = null;
        cp.updatedAt = new Date(mysqlClockMs);
        return 1;
      }

      throw new Error(`Unhandled $executeRaw SQL in branch-push test double: ${sql}`);
    },
    repository: {
      findUnique: async () => {
        await Promise.resolve();
        return { isPrivate: false };
      },
    },
    webhookDelivery: {
      findUnique: async () => {
        await Promise.resolve();
        return { deliveryId: 'root-deliv-1' };
      },
      updateMany: async () => {
        await Promise.resolve();
        return { count: 1 };
      },
    },
    branchPushCheckpoint: {
      findUnique: async (args: { where: { parentPushId?: string; id?: number } }) => {
        await Promise.resolve();
        if (args.where.parentPushId && args.where.parentPushId === draft.checkpoint.parentPushId) {
          return { ...draft.checkpoint };
        }
        if (args.where.id && args.where.id === draft.checkpoint.id) {
          return { ...draft.checkpoint };
        }
        return null;
      },
      update: async (args: { data: Record<string, unknown> }) => {
        await Promise.resolve();
        for (const [key, val] of Object.entries(args.data)) {
          if (val !== null && typeof val === 'object' && 'increment' in val) {
            const currentVal = (draft.checkpoint as unknown as Record<string, number>)[key] ?? 0;
            (draft.checkpoint as unknown as Record<string, number>)[key] =
              currentVal + (val as { increment: number }).increment;
          } else {
            (draft.checkpoint as unknown as Record<string, unknown>)[key] = val;
          }
        }
        return { ...draft.checkpoint };
      },
      updateMany: async (args: {
        where: {
          id?: number;
          parentPushId?: string;
          workerId?: string | null;
          leaseVersion?: number;
          phase?: string;
          reconciliationPass?: number;
          nextPage?: number;
          hasMore?: boolean;
          status?: string | { in: string[] };
          leaseExpiresAt?: { gte?: Date; gt?: Date; lt?: Date } | null;
          OR?: Array<{
            leaseExpiresAt?: { lt?: Date } | null;
            workerId?: null;
          }>;
        };
        data: Record<string, unknown>;
      }) => {
        await Promise.resolve();
        const cp = draft.checkpoint;
        const w = args.where;
        if (w.id !== undefined && cp.id !== w.id) return { count: 0 };
        if (w.parentPushId !== undefined && cp.parentPushId !== w.parentPushId) return { count: 0 };
        if (w.workerId !== undefined && cp.workerId !== w.workerId) return { count: 0 };
        if (w.leaseVersion !== undefined && cp.leaseVersion !== w.leaseVersion) return { count: 0 };
        if (w.phase !== undefined && cp.phase !== w.phase) return { count: 0 };
        if (w.reconciliationPass !== undefined && cp.reconciliationPass !== w.reconciliationPass) {
          return { count: 0 };
        }
        if (w.nextPage !== undefined && cp.nextPage !== w.nextPage) return { count: 0 };
        if (w.hasMore !== undefined && cp.hasMore !== w.hasMore) return { count: 0 };
        if (typeof w.status === 'string' && cp.status !== w.status) return { count: 0 };
        if (typeof w.status === 'object' && !w.status.in.includes(cp.status)) return { count: 0 };

        if (w.leaseExpiresAt !== undefined) {
          if (w.leaseExpiresAt === null) {
            if (cp.leaseExpiresAt !== null) return { count: 0 };
          } else {
            if (cp.leaseExpiresAt === null) return { count: 0 };
            if (
              w.leaseExpiresAt.gte &&
              cp.leaseExpiresAt.getTime() < w.leaseExpiresAt.gte.getTime()
            ) {
              return { count: 0 };
            }
            if (
              w.leaseExpiresAt.gt &&
              cp.leaseExpiresAt.getTime() <= w.leaseExpiresAt.gt.getTime()
            ) {
              return { count: 0 };
            }
            if (
              w.leaseExpiresAt.lt &&
              cp.leaseExpiresAt.getTime() >= w.leaseExpiresAt.lt.getTime()
            ) {
              return { count: 0 };
            }
          }
        }

        if (w.OR) {
          const orMatch = w.OR.some((clause) => {
            if (clause.workerId === null && cp.workerId === null) return true;
            if (clause.leaseExpiresAt === null && cp.leaseExpiresAt === null) return true;
            if (
              clause.leaseExpiresAt &&
              'lt' in clause.leaseExpiresAt &&
              clause.leaseExpiresAt.lt &&
              cp.leaseExpiresAt !== null &&
              cp.leaseExpiresAt.getTime() < clause.leaseExpiresAt.lt.getTime()
            ) {
              return true;
            }
            return false;
          });
          if (!orMatch) return { count: 0 };
        }

        for (const [key, val] of Object.entries(args.data)) {
          if (val !== null && typeof val === 'object' && 'increment' in val) {
            const currentVal = (cp as unknown as Record<string, number>)[key] ?? 0;
            (cp as unknown as Record<string, number>)[key] =
              currentVal + (val as { increment: number }).increment;
          } else {
            (cp as unknown as Record<string, unknown>)[key] = val;
          }
        }
        return { count: 1 };
      },
    },
    branchPushDiscoveredPr: {
      createMany: async (args: { data: DiscoveredRow[]; skipDuplicates?: boolean }) => {
        await Promise.resolve();
        let count = 0;
        for (const item of args.data) {
          const exists = draft.discovered.some(
            (d) =>
              d.checkpointId === item.checkpointId &&
              d.repositoryId === item.repositoryId &&
              d.prNumber === item.prNumber,
          );
          if (!exists) {
            draft.discovered.push({ ...item });
            count += 1;
          } else if (!args.skipDuplicates) {
            throw Object.assign(new Error('Duplicate key'), { code: 'P2002' });
          }
        }
        return { count };
      },
    },
    reviewRun: {
      findUnique: async (args: {
        where: {
          repositoryId_prNumber_baseSha_headSha: {
            repositoryId: number;
            prNumber: number;
            baseSha: string;
            headSha: string;
          };
        };
      }) => {
        await Promise.resolve();
        const k = args.where.repositoryId_prNumber_baseSha_headSha;
        return (
          draft.reviewRuns.find(
            (r) =>
              r.repositoryId === k.repositoryId &&
              r.prNumber === k.prNumber &&
              r.baseSha === k.baseSha &&
              r.headSha === k.headSha,
          ) ?? null
        );
      },
      findFirst: async (args: {
        where: {
          repositoryId: number;
          prNumber: number;
          baseSha: string;
          headSha: string;
          status: { not: string };
        };
      }) => {
        await Promise.resolve();
        return (
          draft.reviewRuns.find(
            (r) =>
              r.repositoryId === args.where.repositoryId &&
              r.prNumber === args.where.prNumber &&
              r.baseSha === args.where.baseSha &&
              r.headSha === args.where.headSha &&
              r.status !== args.where.status.not,
          ) ?? null
        );
      },
      updateMany: async (args: {
        where: {
          repositoryId?: number;
          prNumber?: number;
          status?: { in: string[] };
          OR?: Array<{ baseSha?: { not: string }; headSha?: { not: string } }>;
        };
        data: Record<string, unknown>;
      }) => {
        await Promise.resolve();
        let count = 0;
        for (const r of draft.reviewRuns) {
          if (args.where.repositoryId !== undefined && r.repositoryId !== args.where.repositoryId) {
            continue;
          }
          if (args.where.prNumber !== undefined && r.prNumber !== args.where.prNumber) continue;
          if (args.where.status && !args.where.status.in.includes(r.status)) continue;
          if (args.where.OR) {
            const drifted = args.where.OR.some(
              (cond) =>
                (cond.baseSha?.not !== undefined && r.baseSha !== cond.baseSha.not) ||
                (cond.headSha?.not !== undefined && r.headSha !== cond.headSha.not),
            );
            if (!drifted) continue;
          }
          count += 1;
          Object.assign(r, args.data);
        }
        return { count };
      },
    },
    reviewOutbox: {
      findFirst: async (args: {
        where: {
          idempotencyKey?: string;
          parentPushId?: string | null;
          eventType?: string | { in?: string[]; notIn?: string[] };
          status?: string | { in: string[] };
          jobId?: string;
        };
        orderBy?: { createdAt?: 'asc' | 'desc' };
      }) => {
        await Promise.resolve();
        const matches = draft.outbox.filter((o) => {
          if (
            args.where.idempotencyKey !== undefined &&
            o.idempotencyKey !== args.where.idempotencyKey
          ) {
            return false;
          }
          if (args.where.parentPushId !== undefined && o.parentPushId !== args.where.parentPushId) {
            return false;
          }
          if (typeof args.where.eventType === 'string' && o.eventType !== args.where.eventType) {
            return false;
          }
          if (
            typeof args.where.eventType === 'object' &&
            args.where.eventType.in &&
            !args.where.eventType.in.includes(o.eventType)
          ) {
            return false;
          }
          if (typeof args.where.status === 'string' && o.status !== args.where.status) {
            return false;
          }
          if (typeof args.where.status === 'object' && !args.where.status.in.includes(o.status)) {
            return false;
          }
          if (args.where.jobId !== undefined && o.jobId !== args.where.jobId) {
            return false;
          }
          return true;
        });
        if (args.orderBy?.createdAt === 'asc') {
          matches.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
        }
        return matches[0] ?? null;
      },
      createMany: async (args: {
        data: Array<{
          webhookDeliveryId: number | null;
          parentPushId: string | null;
          eventType: OutboxRow['eventType'];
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
          const duplicate = draft.outbox.some((o) => o.idempotencyKey === row.idempotencyKey);
          if (!duplicate) {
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
          } else if (!args.skipDuplicates) {
            throw Object.assign(new Error('Duplicate key'), { code: 'P2002' });
          }
        }
        return { count };
      },
      findMany: async (args: {
        where: {
          status?: string;
          eventType?: { in?: string[]; notIn?: string[] };
          nextAttemptAt?: { lte: Date };
          OR?: Array<{ lockedUntil?: null | { lt: Date } }>;
        };
      }) => {
        await Promise.resolve();
        return draft.outbox.filter((o) => {
          if (args.where.status && o.status !== args.where.status) return false;
          if (args.where.eventType?.in && !args.where.eventType.in.includes(o.eventType)) {
            return false;
          }
          if (args.where.eventType?.notIn && args.where.eventType.notIn.includes(o.eventType)) {
            return false;
          }
          if (
            args.where.nextAttemptAt &&
            o.nextAttemptAt.getTime() > args.where.nextAttemptAt.lte.getTime()
          ) {
            return false;
          }
          if (args.where.OR) {
            const lockOk = args.where.OR.some(
              (c) =>
                (c.lockedUntil === null && o.lockedUntil === null) ||
                (c.lockedUntil &&
                  'lt' in c.lockedUntil &&
                  o.lockedUntil !== null &&
                  o.lockedUntil.getTime() < c.lockedUntil.lt.getTime()),
            );
            if (!lockOk) return false;
          }
          return true;
        });
      },
      updateMany: async (args: {
        where: { id?: number | { in: number[] }; lockedBy?: string | null; status?: string };
        data: Record<string, unknown>;
      }) => {
        await Promise.resolve();
        let count = 0;
        for (const o of draft.outbox) {
          if (typeof args.where.id === 'number' && o.id !== args.where.id) continue;
          if (
            args.where.id !== undefined &&
            typeof args.where.id === 'object' &&
            !args.where.id.in.includes(o.id)
          ) {
            continue;
          }
          if (args.where.lockedBy !== undefined && o.lockedBy !== args.where.lockedBy) continue;
          if (args.where.status !== undefined && o.status !== args.where.status) continue;
          count += 1;
          for (const [k, v] of Object.entries(args.data)) {
            if (v !== null && typeof v === 'object' && 'increment' in v) {
              (o as unknown as Record<string, number>)[k] =
                ((o as unknown as Record<string, number>)[k] ?? 0) +
                (v as { increment: number }).increment;
            } else {
              (o as unknown as Record<string, unknown>)[k] = v;
            }
          }
        }
        return { count };
      },
      count: async (args: {
        where: {
          status?: string;
          eventType?: string | { in?: string[]; notIn?: string[] };
          attempts?: { gt?: number };
          lockedUntil?: { lt?: Date };
        };
      }) => {
        await Promise.resolve();
        return draft.outbox.filter((o) => {
          if (args.where.status && o.status !== args.where.status) return false;
          if (typeof args.where.eventType === 'string' && o.eventType !== args.where.eventType) {
            return false;
          }
          if (
            typeof args.where.eventType === 'object' &&
            args.where.eventType.in &&
            !args.where.eventType.in.includes(o.eventType)
          ) {
            return false;
          }
          if (
            typeof args.where.eventType === 'object' &&
            args.where.eventType.notIn &&
            args.where.eventType.notIn.includes(o.eventType)
          ) {
            return false;
          }
          if (args.where.attempts?.gt !== undefined && !(o.attempts > args.where.attempts.gt)) {
            return false;
          }
          if (
            args.where.lockedUntil?.lt !== undefined &&
            !(
              o.lockedUntil !== null &&
              o.lockedUntil.getTime() < args.where.lockedUntil.lt.getTime()
            )
          ) {
            return false;
          }
          return true;
        }).length;
      },
      findFirstOrThrow: undefined,
    },
  });

  let activeTxSnapshot: typeof state | null = null;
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
      activeTxSnapshot = snapshot;
      try {
        const res = await fn(makeDelegates(snapshot) as unknown as PrismaClient);
        state = snapshot;
        Object.assign(prisma, makeDelegates(state));
        return res;
      } catch (err) {
        Object.assign(prisma, makeDelegates(state));
        throw err;
      } finally {
        activeTxSnapshot = null;
        release();
      }
    },
    simulateConcurrentTakeover: (workerId: string, leaseVersion: number) => {
      state.checkpoint.workerId = workerId;
      state.checkpoint.leaseVersion = leaseVersion;
      if (activeTxSnapshot) {
        activeTxSnapshot.checkpoint.workerId = workerId;
        activeTxSnapshot.checkpoint.leaseVersion = leaseVersion;
      }
    },
    advanceMysqlClockMs: (deltaMs: number) => {
      mysqlClockMs += deltaMs;
    },
    setMysqlClockMs: (ms: number) => {
      mysqlClockMs = ms;
    },
    getMysqlClockMs: () => mysqlClockMs,
    setOnBeforeFinalPageUpdateHook: (hook: (() => void) | null) => {
      onBeforeFinalPageUpdateHook = hook;
    },
    getState: () => state,
  };

  return prisma;
}

describe('BranchPushHandler, Transactional Child Outbox & Multi-Pass Reconciliation (Phases 6-8)', () => {
  it('enables PR_REVIEW alongside BRANCH_PUSH and BRANCH_PUSH_CONTINUE while OutboxDispatcher defers unconfigured event types', async () => {
    expect(SUPPORTED_EVENT_TYPES).toEqual(['PR_REVIEW', 'BRANCH_PUSH', 'BRANCH_PUSH_CONTINUE']);
    const partialSupportedTypes = ['BRANCH_PUSH', 'BRANCH_PUSH_CONTINUE'] as const;

    const db = createInMemoryBranchPushDb();
    await db.reviewOutbox.createMany({
      data: [
        {
          webhookDeliveryId: 100,
          parentPushId: PARENT_PUSH_ID,
          eventType: 'BRANCH_PUSH',
          idempotencyKey: `push_${PARENT_PUSH_ID}`,
          jobId: `pr_push_r50_p${PARENT_PUSH_ID}`,
          payloadJson: {
            eventType: 'BRANCH_PUSH',
            parentPushId: PARENT_PUSH_ID,
            deliveryId: 'root-deliv-1',
            installationId: '777',
            githubRepoId: '50',
            repositoryFullName: 'acme/app',
            owner: 'acme',
            repo: 'app',
            pushedBranch: 'main',
            beforeSha: BEFORE_SHA,
            afterSha: AFTER_SHA,
          },
          status: 'PENDING',
        },
        {
          webhookDeliveryId: null,
          parentPushId: PARENT_PUSH_ID,
          eventType: 'PR_REVIEW',
          idempotencyKey: `pr_key_1`,
          jobId: `pr_review_r50_p1_b${AFTER_SHA}_h${ALT_HEAD_SHA}`,
          payloadJson: {
            eventType: 'PR_REVIEW',
            deliveryId: 'root-deliv-1',
            installationId: '777',
            githubRepoId: '50',
            repositoryFullName: 'acme/app',
            owner: 'acme',
            repo: 'app',
            isPrivate: false,
            prNumber: 1,
            expectedBaseSha: AFTER_SHA,
            expectedHeadSha: ALT_HEAD_SHA,
            prTitle: 'Child PR',
          },
          status: 'PENDING',
        },
      ],
    });

    const outboxRepo = new OutboxRepository();
    const enqueued: string[] = [];
    const dispatcher = new OutboxDispatcher({
      prisma: db as unknown as PrismaClient,
      outboxRepo,
      enqueueJob: async (eventType) => {
        await Promise.resolve();
        enqueued.push(eventType);
      },
      workerId: 'dispatcher-m3',
      pollIntervalMs: 500,
      batchSize: 10,
      leaseTtlMs: 30000,
      maxAttempts: 5,
      supportedEventTypes: partialSupportedTypes,
      logger: silentLogger,
      now: () => new Date('2026-01-01T00:00:01.000Z'),
    });

    const tick = await dispatcher.pollOnce();
    expect(tick.dispatched).toBe(1);
    expect(enqueued).toEqual(['BRANCH_PUSH']);

    const rows = db.getState().outbox;
    expect(rows.find((r) => r.eventType === 'BRANCH_PUSH')?.status).toBe('DISPATCHED');
    expect(rows.find((r) => r.eventType === 'PR_REVIEW')?.status).toBe('PENDING');

    const metrics = await outboxRepo.getMetrics(
      db as unknown as PrismaClient,
      new Date('2026-01-01T00:00:05.000Z'),
      partialSupportedTypes,
    );
    expect(metrics.supportedPendingCount).toBe(0);
    expect(metrics.deferredUnsupportedPendingCount).toBe(1);
  });

  it('paginates across multiple jobs, supersedes drifted runs, skips stale/closed PRs, discovers newly retargeted PR on reconciliation, and completes cleanly on 0-discovery pass', async () => {
    const db = createInMemoryBranchPushDb();
    db.getState().reviewRuns.push({
      id: 1,
      repositoryId: 50,
      prNumber: 1,
      baseSha: BEFORE_SHA,
      headSha: ALT_HEAD_SHA,
      prTitle: 'PR 1 stale run',
      status: 'PROCESSING',
      workerId: 'w-old',
      leaseExpiresAt: new Date('2026-01-02T00:00:00.000Z'),
      leaseVersion: 1,
      attemptCount: 1,
      supersededByBaseSha: null,
      supersededByHeadSha: null,
      filesTotal: 0,
      filesReviewed: 0,
      filesSkipped: 0,
      isPartial: false,
      partialReasonsJson: null,
      errorCode: null,
      errorMessage: null,
      startedAt: null,
      completedAt: null,
    });

    let reconciliationTriggerCount = 0;

    const prFetcher: Pick<PrFetcher, 'listBranchPullRequestsPage' | 'fetchPrMetadata'> = {
      listBranchPullRequestsPage: async ({ page }) => {
        await Promise.resolve();
        if (page === 1) {
          // Page size is 2 -> full page triggers hasMore=true
          return {
            hasMore: true,
            items: [
              {
                prNumber: 1,
                title: 'PR 1',
                state: 'open',
                draft: false,
                baseBranch: 'main',
                baseSha: AFTER_SHA,
                headSha: ALT_HEAD_SHA,
                createdAt: '2026-01-01T00:00:00Z',
              },
              {
                prNumber: 2,
                title: 'PR 2 (closed/retargeted mid-run)',
                state: 'open',
                draft: false,
                baseBranch: 'main',
                baseSha: AFTER_SHA,
                headSha: ALT_HEAD_SHA,
                createdAt: '2026-01-01T00:01:00Z',
              },
            ],
          };
        }
        // Page 2 is last page; on reconciliation pass 1, PR 3 newly appeared!
        reconciliationTriggerCount += 1;
        const items =
          reconciliationTriggerCount === 2
            ? [
                {
                  prNumber: 3,
                  title: 'PR 3 retargeted onto main mid-fanout',
                  state: 'open' as const,
                  draft: false,
                  baseBranch: 'main',
                  baseSha: AFTER_SHA,
                  headSha: ALT_HEAD_SHA,
                  createdAt: '2026-01-01T00:02:00Z',
                },
              ]
            : [];
        return { hasMore: false, items };
      },
      fetchPrMetadata: async ({ prNumber }) => {
        await Promise.resolve();
        if (prNumber === 2) {
          // Live PR verification reveals PR 2 is no longer targeting 'main' -> MUST NOT supersede or enqueue!
          return {
            githubRepoId: '50',
            prNumber: 2,
            title: 'PR 2 retargeted',
            description: '',
            baseBranch: 'develop',
            baseSha: ALT_BASE_SHA,
            headBranch: 'feat/2',
            headSha: ALT_HEAD_SHA,
            draft: false,
            state: 'open',
            merged: false,
            changedFilesCount: 1,
          };
        }
        return {
          githubRepoId: '50',
          prNumber,
          title: `PR ${String(prNumber)}`,
          description: '',
          baseBranch: 'main',
          baseSha: AFTER_SHA,
          headBranch: `feat/${String(prNumber)}`,
          headSha: ALT_HEAD_SHA,
          draft: false,
          state: 'open',
          merged: false,
          changedFilesCount: 1,
        };
      },
    };

    const handler = new BranchPushHandler({
      prisma: db as unknown as PrismaClient,
      branchPushRepo: new BranchPushRepository(),
      outboxRepo: new OutboxRepository(),
      reviewRunRepo: new ReviewRunRepository(),
      prFetcher,
      installationLimiter: createPassThroughLimiter(),
      workerId: 'worker-test-1',
      pageSize: 2,
      maxPagesPerJob: 1, // Forces bounded continuation between page 1 -> page 2!
      maxReconciliationPasses: 5,
      reviewDraftPrs: false,
      logger: silentLogger,
    });

    // Job 1: Page 1 of INITIAL phase -> commits PR 1, supersedes PR 1 old run, skips PR 2, emits BRANCH_PUSH_CONTINUE page=2
    const res1 = await handler.handle({
      eventType: 'BRANCH_PUSH',
      parentPushId: PARENT_PUSH_ID,
      deliveryId: 'root-deliv-1',
      installationId: '777',
      githubRepoId: '50',
      repositoryFullName: 'acme/app',
      owner: 'acme',
      repo: 'app',
      pushedBranch: 'main',
      beforeSha: BEFORE_SHA,
      afterSha: AFTER_SHA,
    });
    expect(res1.status).toBe('progressed');
    expect(res1.checkpoint.phase).toBe('INITIAL');
    expect(res1.checkpoint.nextPage).toBe(2);
    expect(res1.metrics.childOutboxEventsInserted).toBe(1);
    expect(res1.metrics.continuationEventsPending).toBe(1);
    expect(db.getState().reviewRuns[0]?.status).toBe('SUPERSEDED');

    // Job 2: Page 2 of INITIAL phase (empty) -> transitions to RECONCILIATION pass=1 nextPage=1
    const res2 = await handler.handle({
      eventType: 'BRANCH_PUSH_CONTINUE',
      parentPushId: PARENT_PUSH_ID,
      installationId: '777',
      githubRepoId: '50',
      repositoryFullName: 'acme/app',
      owner: 'acme',
      repo: 'app',
      pushedBranch: 'main',
      beforeSha: BEFORE_SHA,
      afterSha: AFTER_SHA,
      reconciliationPass: 0,
      nextPage: 2,
    });
    expect(res2.checkpoint.phase).toBe('RECONCILIATION');
    expect(res2.checkpoint.reconciliationPass).toBe(1);
    expect(res2.checkpoint.nextPage).toBe(1);

    // Job 3: Pass 1 page 1 -> finds PR 1 already discovered (no dup child!), emits continuation page=2
    const res3 = await handler.handle({
      eventType: 'BRANCH_PUSH_CONTINUE',
      parentPushId: PARENT_PUSH_ID,
      installationId: '777',
      githubRepoId: '50',
      repositoryFullName: 'acme/app',
      owner: 'acme',
      repo: 'app',
      pushedBranch: 'main',
      beforeSha: BEFORE_SHA,
      afterSha: AFTER_SHA,
      reconciliationPass: 1,
      nextPage: 1,
    });
    expect(res3.checkpoint.reconciliationPass).toBe(1);
    expect(res3.checkpoint.nextPage).toBe(2);

    // Job 4: Pass 1 page 2 -> discovers PR 3! Cannot complete -> transitions to RECONCILIATION pass=2 nextPage=1
    const res4 = await handler.handle({
      eventType: 'BRANCH_PUSH_CONTINUE',
      parentPushId: PARENT_PUSH_ID,
      installationId: '777',
      githubRepoId: '50',
      repositoryFullName: 'acme/app',
      owner: 'acme',
      repo: 'app',
      pushedBranch: 'main',
      beforeSha: BEFORE_SHA,
      afterSha: AFTER_SHA,
      reconciliationPass: 1,
      nextPage: 2,
    });
    expect(res4.checkpoint.status).toBe('IN_PROGRESS');
    expect(res4.checkpoint.reconciliationPass).toBe(2);
    expect(res4.checkpoint.nextPage).toBe(1);
    expect(res4.metrics.prsDiscovered).toBe(2); // PR 1 + PR 3

    // Job 5 & 6: Pass 2 pages 1 & 2 discover zero new PRs -> transitions to COMPLETED!
    await handler.handle({
      eventType: 'BRANCH_PUSH_CONTINUE',
      parentPushId: PARENT_PUSH_ID,
      installationId: '777',
      githubRepoId: '50',
      repositoryFullName: 'acme/app',
      owner: 'acme',
      repo: 'app',
      pushedBranch: 'main',
      beforeSha: BEFORE_SHA,
      afterSha: AFTER_SHA,
      reconciliationPass: 2,
      nextPage: 1,
    });
    const res6 = await handler.handle({
      eventType: 'BRANCH_PUSH_CONTINUE',
      parentPushId: PARENT_PUSH_ID,
      installationId: '777',
      githubRepoId: '50',
      repositoryFullName: 'acme/app',
      owner: 'acme',
      repo: 'app',
      pushedBranch: 'main',
      beforeSha: BEFORE_SHA,
      afterSha: AFTER_SHA,
      reconciliationPass: 2,
      nextPage: 2,
    });
    expect(res6.status).toBe('completed');
    expect(res6.checkpoint.status).toBe('COMPLETED');
    expect(res6.checkpoint.completedAt).not.toBeNull();
    expect(res6.metrics.continuationEventsPending).toBe(0);

    // Verify exact child PR_REVIEW outbox rows (only PR 1 and PR 3, zero duplicates!)
    const prOutbox = db.getState().outbox.filter((o) => o.eventType === 'PR_REVIEW');
    expect(prOutbox).toHaveLength(2);
  });

  it('recovers from FAILED_RETRYABLE at MAX_BRANCH_PUSH_RECONCILIATION_PASSES across multi-page retries and mid-pass durable outbox recovery without resetting discovery history or duplicating child events', async () => {
    const db = createInMemoryBranchPushDb({
      phase: 'RECONCILIATION',
      reconciliationPass: 2,
      nextPage: 1,
    });
    const outboxRepo = new OutboxRepository();
    const branchPushRepo = new BranchPushRepository();

    // Pre-insert exact base key for pass 2, page 2 in DISPATCHED state (simulating prior pass-2 pagination)
    // to verify multi-page recovery does NOT collide on earlier pass continuations when re-sweeping!
    await db.reviewOutbox.createMany({
      data: [
        {
          webhookDeliveryId: null,
          parentPushId: PARENT_PUSH_ID,
          eventType: 'BRANCH_PUSH_CONTINUE',
          idempotencyKey: buildBranchPushContinueOutboxIdempotencyKey({
            parentPushId: PARENT_PUSH_ID,
            reconciliationPass: 2,
            nextPage: 2,
          }),
          jobId: 'pr_push_cont_r50_prior_dispatched',
          payloadJson: {},
          status: 'PENDING',
        },
      ],
    });
    const priorCont = db.getState().outbox[0];
    if (priorCont) {
      priorCont.status = 'DISPATCHED';
    }

    let phaseScenario: 'hit_ceiling' | 'still_churning' | 'settled_multipage' = 'hit_ceiling';

    const prFetcher: Pick<PrFetcher, 'listBranchPullRequestsPage' | 'fetchPrMetadata'> = {
      listBranchPullRequestsPage: async ({ page }) => {
        await Promise.resolve();
        if (phaseScenario === 'hit_ceiling') {
          return {
            hasMore: false,
            items: [
              {
                prNumber: 99,
                title: 'New PR 99',
                state: 'open',
                draft: false,
                baseBranch: 'main',
                baseSha: AFTER_SHA,
                headSha: ALT_HEAD_SHA,
                createdAt: '2026-01-01T00:00:00Z',
              },
            ],
          };
        }
        if (phaseScenario === 'still_churning') {
          return {
            hasMore: false,
            items: [
              {
                prNumber: 99,
                title: 'PR 99',
                state: 'open',
                draft: false,
                baseBranch: 'main',
                baseSha: AFTER_SHA,
                headSha: ALT_HEAD_SHA,
                createdAt: '2026-01-01T00:00:00Z',
              },
              {
                prNumber: 100,
                title: 'Churned PR 100',
                state: 'open',
                draft: false,
                baseBranch: 'main',
                baseSha: AFTER_SHA,
                headSha: ALT_HEAD_SHA,
                createdAt: '2026-01-01T00:01:00Z',
              },
            ],
          };
        }
        // settled_multipage: 2 pages returning already-discovered PR 99 (p1) and PR 100 (p2), zero new PRs
        if (page === 1) {
          return {
            hasMore: true,
            items: [
              {
                prNumber: 99,
                title: 'PR 99',
                state: 'open',
                draft: false,
                baseBranch: 'main',
                baseSha: AFTER_SHA,
                headSha: ALT_HEAD_SHA,
                createdAt: '2026-01-01T00:00:00Z',
              },
            ],
          };
        }
        return {
          hasMore: false,
          items: [
            {
              prNumber: 100,
              title: 'PR 100',
              state: 'open',
              draft: false,
              baseBranch: 'main',
              baseSha: AFTER_SHA,
              headSha: ALT_HEAD_SHA,
              createdAt: '2026-01-01T00:01:00Z',
            },
          ],
        };
      },
      fetchPrMetadata: async ({ prNumber }) => {
        await Promise.resolve();
        return {
          githubRepoId: '50',
          prNumber,
          title: `PR ${String(prNumber)}`,
          description: '',
          baseBranch: 'main',
          baseSha: AFTER_SHA,
          headBranch: `feat/${String(prNumber)}`,
          headSha: ALT_HEAD_SHA,
          draft: false,
          state: 'open',
          merged: false,
          changedFilesCount: 1,
        };
      },
    };

    const handler = new BranchPushHandler({
      prisma: db as unknown as PrismaClient,
      branchPushRepo,
      outboxRepo,
      reviewRunRepo: new ReviewRunRepository(),
      prFetcher,
      installationLimiter: createPassThroughLimiter(),
      workerId: 'worker-recovery-test',
      pageSize: 1,
      maxPagesPerJob: 1, // Forces continuation between page 1 and page 2 during recovery sweep!
      maxReconciliationPasses: 2,
      reviewDraftPrs: false,
      logger: silentLogger,
    });

    // 1. Pass 2 hits ceiling with PR 99 -> enters FAILED_RETRYABLE (reconciliationPass stays 2, nextPage rewinds to 1)
    await expect(
      handler.handle({
        eventType: 'BRANCH_PUSH_CONTINUE',
        parentPushId: PARENT_PUSH_ID,
        installationId: '777',
        githubRepoId: '50',
        repositoryFullName: 'acme/app',
        owner: 'acme',
        repo: 'app',
        pushedBranch: 'main',
        beforeSha: BEFORE_SHA,
        afterSha: AFTER_SHA,
        reconciliationPass: 2,
        nextPage: 1,
      }),
    ).rejects.toThrow(RetryableError);
    expect(db.getState().checkpoint.status).toBe('FAILED_RETRYABLE');
    expect(db.getState().checkpoint.reconciliationPass).toBe(2);
    expect(db.getState().checkpoint.nextPage).toBe(1);
    expect(db.getState().discovered.map((d) => d.prNumber)).toEqual([99]);

    // 2. Retry while repo is still churning (PR 100 appears) -> keeps discovery of PR 99, discovers PR 100, stays FAILED_RETRYABLE
    phaseScenario = 'still_churning';
    await expect(
      handler.handle({
        eventType: 'BRANCH_PUSH_CONTINUE',
        parentPushId: PARENT_PUSH_ID,
        installationId: '777',
        githubRepoId: '50',
        repositoryFullName: 'acme/app',
        owner: 'acme',
        repo: 'app',
        pushedBranch: 'main',
        beforeSha: BEFORE_SHA,
        afterSha: AFTER_SHA,
        reconciliationPass: 2,
        nextPage: 1,
      }),
    ).rejects.toThrow(RetryableError);
    expect(db.getState().checkpoint.status).toBe('FAILED_RETRYABLE');
    expect(db.getState().checkpoint.reconciliationPass).toBe(2);
    expect(db.getState().discovered.map((d) => d.prNumber)).toEqual([99, 100]);
    expect(db.getState().outbox.filter((o) => o.eventType === 'PR_REVIEW')).toHaveLength(2);

    // 3. Recovery retry once branch settles across 2 pages (> maxPagesPerJob=1):
    // Page 1 resumes existing checkpoint id & pass 2, preserves discovered [99,100], emits ZERO duplicate child PR_REVIEWs,
    // and emits a fresh sequence-scoped BRANCH_PUSH_CONTINUE row for remaining page 2!
    phaseScenario = 'settled_multipage';
    const recoveryPage1 = await handler.handle({
      eventType: 'BRANCH_PUSH_CONTINUE',
      parentPushId: PARENT_PUSH_ID,
      installationId: '777',
      githubRepoId: '50',
      repositoryFullName: 'acme/app',
      owner: 'acme',
      repo: 'app',
      pushedBranch: 'main',
      beforeSha: BEFORE_SHA,
      afterSha: AFTER_SHA,
      reconciliationPass: 2,
      nextPage: 1,
    });
    expect(recoveryPage1.status).toBe('progressed');
    expect(recoveryPage1.checkpoint.id).toBe(1);
    expect(recoveryPage1.checkpoint.reconciliationPass).toBe(2);
    expect(recoveryPage1.checkpoint.nextPage).toBe(2);
    expect(recoveryPage1.checkpoint.status).toBe('IN_PROGRESS');

    const pendingContinuation = db
      .getState()
      .outbox.find((o) => o.eventType === 'BRANCH_PUSH_CONTINUE' && o.status === 'PENDING');
    expect(pendingContinuation).toBeDefined();
    expect(pendingContinuation?.jobId).toContain('_ps2_pg2_sq');

    // Page 2 executes continuation -> zero new PRs discovered -> COMPLETED!
    const recoveryPage2 = await handler.handle(
      pendingContinuation?.payloadJson as Parameters<BranchPushHandler['handle']>[0],
    );
    expect(recoveryPage2.status).toBe('completed');
    expect(recoveryPage2.checkpoint.status).toBe('COMPLETED');
    expect(db.getState().outbox.filter((o) => o.eventType === 'PR_REVIEW')).toHaveLength(2);

    // 4. Mid-pass FAILED_RETRYABLE with remaining nextPage=2 -> scheduleRetryRecoveryInTx re-drives
    // ONLY remaining page 2 without resetting discovery history or duplicating page 1 child outbox rows!
    const dbMid = createInMemoryBranchPushDb({
      id: 42,
      phase: 'RECONCILIATION',
      reconciliationPass: 2,
      nextPage: 2,
      pagesProcessed: 3,
      prsDiscovered: 1,
      status: 'FAILED_RETRYABLE',
      lastError: 'GITHUB_RATE_LIMIT',
    });
    await dbMid.branchPushDiscoveredPr.createMany({
      data: [{ checkpointId: 42, repositoryId: 50, prNumber: 99 }],
    });
    // Seed PR 99's prior child PR_REVIEW outbox row (emitted when page 1 succeeded earlier)
    await dbMid.reviewOutbox.createMany({
      data: [
        {
          webhookDeliveryId: null,
          parentPushId: PARENT_PUSH_ID,
          eventType: 'PR_REVIEW',
          idempotencyKey: buildChildPrReviewOutboxIdempotencyKey({
            parentPushId: PARENT_PUSH_ID,
            githubRepoId: '50',
            prNumber: 99,
            expectedBaseSha: AFTER_SHA,
            expectedHeadSha: ALT_HEAD_SHA,
          }),
          jobId: buildPrReviewJobId({
            githubRepoId: '50',
            prNumber: 99,
            expectedBaseSha: AFTER_SHA,
            expectedHeadSha: ALT_HEAD_SHA,
          }),
          payloadJson: {
            eventType: 'PR_REVIEW',
            prNumber: 99,
          },
          status: 'PENDING',
        },
      ],
    });
    const scheduled = await dbMid.$transaction((tx) =>
      branchPushRepo.scheduleRetryRecoveryInTx(tx, {
        parentPushId: PARENT_PUSH_ID,
        deliveryId: 'root-deliv-1',
        installationIdStr: '777',
        githubRepoIdStr: '50',
        repositoryFullName: 'acme/app',
        owner: 'acme',
        repo: 'app',
      }),
    );
    expect(scheduled.scheduled).toBe(true);
    expect(dbMid.getState().checkpoint.status).toBe('IN_PROGRESS');
    expect(dbMid.getState().checkpoint.nextPage).toBe(2);
    expect(dbMid.getState().checkpoint.reconciliationPass).toBe(2);
    expect(dbMid.getState().discovered).toHaveLength(1);
    const midCont = dbMid.getState().outbox.find((o) => o.eventType === 'BRANCH_PUSH_CONTINUE');
    expect(midCont).toBeDefined();
    const midHandler = new BranchPushHandler({
      prisma: dbMid as unknown as PrismaClient,
      branchPushRepo,
      outboxRepo,
      reviewRunRepo: new ReviewRunRepository(),
      prFetcher,
      installationLimiter: createPassThroughLimiter(),
      workerId: 'worker-mid-recovery',
      pageSize: 1,
      maxPagesPerJob: 2,
      maxReconciliationPasses: 2,
      reviewDraftPrs: false,
      logger: silentLogger,
    });
    // Resuming remaining page 2 discovers new PR 100 -> safely schedules one final verification sweep
    // (preserving checkpoint id=42, pass=2, discovery history [99, 100], and PR 99 + PR 100 outbox rows without duplicates)!
    await expect(
      midHandler.handle(midCont?.payloadJson as Parameters<BranchPushHandler['handle']>[0]),
    ).rejects.toThrow(RetryableError);
    expect(dbMid.getState().checkpoint.status).toBe('FAILED_RETRYABLE');
    expect(dbMid.getState().checkpoint.nextPage).toBe(1);
    expect(dbMid.getState().discovered.map((d) => d.prNumber)).toEqual([99, 100]);
    expect(dbMid.getState().outbox.filter((o) => o.eventType === 'PR_REVIEW')).toHaveLength(2);

    // Final verification retry finishes all pages with zero new discoveries -> COMPLETED (zero duplicates)!
    const midDone = await midHandler.handle(
      midCont?.payloadJson as Parameters<BranchPushHandler['handle']>[0],
    );
    expect(midDone.status).toBe('completed');
    expect(midDone.checkpoint.id).toBe(42);
    expect(midDone.checkpoint.reconciliationPass).toBe(2);
    expect(dbMid.getState().checkpoint.status).toBe('COMPLETED');
    expect(dbMid.getState().discovered.map((d) => d.prNumber)).toEqual([99, 100]);
    expect(dbMid.getState().outbox.filter((o) => o.eventType === 'PR_REVIEW')).toHaveLength(2);
  });

  it('records GitHubRateLimitError delays without mutating checkpoint progress and rolls back cleanly on TX error', async () => {
    const db = createInMemoryBranchPushDb();

    const rateLimitedFetcher: Pick<PrFetcher, 'listBranchPullRequestsPage' | 'fetchPrMetadata'> = {
      listBranchPullRequestsPage: async () => {
        await Promise.resolve();
        throw new GitHubRateLimitError('Secondary rate limit', { retryAfterSeconds: 60 });
      },
      fetchPrMetadata: vi.fn(),
    };

    const handlerRateLimited = new BranchPushHandler({
      prisma: db as unknown as PrismaClient,
      branchPushRepo: new BranchPushRepository(),
      outboxRepo: new OutboxRepository(),
      reviewRunRepo: new ReviewRunRepository(),
      prFetcher: rateLimitedFetcher,
      installationLimiter: createPassThroughLimiter(),
      workerId: 'worker-rl',
      pageSize: 100,
      maxPagesPerJob: 2,
      maxReconciliationPasses: 5,
      reviewDraftPrs: false,
      logger: silentLogger,
    });

    await expect(
      handlerRateLimited.handle({
        eventType: 'BRANCH_PUSH',
        parentPushId: PARENT_PUSH_ID,
        deliveryId: 'root-deliv-1',
        installationId: '777',
        githubRepoId: '50',
        repositoryFullName: 'acme/app',
        owner: 'acme',
        repo: 'app',
        pushedBranch: 'main',
        beforeSha: BEFORE_SHA,
        afterSha: AFTER_SHA,
      }),
    ).rejects.toBeInstanceOf(GitHubRateLimitError);

    expect(db.getState().checkpoint.rateLimitDelays).toBe(1);
    expect(db.getState().checkpoint.nextPage).toBe(1);
    expect(db.getState().checkpoint.status).toBe('IN_PROGRESS');

    // Rollback atomicity check: failure inside Outbox/DB TX leaves zero partial rows committed
    const failingOutboxRepo = {
      hasActiveOrCompletedPrReviewRun: async () => {
        await Promise.resolve();
        throw new Error('Simulated DB write failure midway');
      },
    };

    const handlerRollback = new BranchPushHandler({
      prisma: db as unknown as PrismaClient,
      branchPushRepo: new BranchPushRepository(),
      outboxRepo: failingOutboxRepo,
      reviewRunRepo: new ReviewRunRepository(),
      prFetcher: {
        listBranchPullRequestsPage: async () => {
          await Promise.resolve();
          return {
            hasMore: false,
            items: [
              {
                prNumber: 7,
                title: 'PR 7',
                state: 'open',
                draft: false,
                baseBranch: 'main',
                baseSha: AFTER_SHA,
                headSha: ALT_HEAD_SHA,
                createdAt: '2026-01-01T00:00:00Z',
              },
            ],
          };
        },
        fetchPrMetadata: async () => {
          await Promise.resolve();
          return {
            githubRepoId: '50',
            prNumber: 7,
            title: 'PR 7',
            description: '',
            baseBranch: 'main',
            baseSha: AFTER_SHA,
            headBranch: 'feat/7',
            headSha: ALT_HEAD_SHA,
            draft: false,
            state: 'open',
            merged: false,
            changedFilesCount: 1,
          };
        },
      },
      installationLimiter: createPassThroughLimiter(),
      workerId: 'worker-rb',
      pageSize: 100,
      maxPagesPerJob: 2,
      maxReconciliationPasses: 5,
      reviewDraftPrs: false,
      logger: silentLogger,
    });

    await expect(
      handlerRollback.handle({
        eventType: 'BRANCH_PUSH',
        parentPushId: PARENT_PUSH_ID,
        deliveryId: 'root-deliv-1',
        installationId: '777',
        githubRepoId: '50',
        repositoryFullName: 'acme/app',
        owner: 'acme',
        repo: 'app',
        pushedBranch: 'main',
        beforeSha: BEFORE_SHA,
        afterSha: AFTER_SHA,
      }),
    ).rejects.toThrow('Simulated DB write failure midway');

    expect(db.getState().discovered).toHaveLength(0);
    expect(db.getState().outbox).toHaveLength(0);
    expect(db.getState().checkpoint.pagesProcessed).toBe(0);
  });

  it('enforces mandatory installationLimiter injection, MySQL checkpoint leases, monotonic fencing tokens, TX rollback on stale commit, and pre/mid-TX AbortSignal cancellation', async () => {
    // Additional hardening: BranchPushHandler refuses instantiation without installationLimiter
    expect(
      () =>
        new BranchPushHandler({
          prisma: createInMemoryBranchPushDb() as unknown as PrismaClient,
          branchPushRepo: new BranchPushRepository(),
          outboxRepo: new OutboxRepository(),
          reviewRunRepo: new ReviewRunRepository(),
          prFetcher: {
            listBranchPullRequestsPage: vi.fn(),
            fetchPrMetadata: vi.fn(),
          },
          workerId: 'worker-bad',
          pageSize: 10,
          maxPagesPerJob: 1,
          maxReconciliationPasses: 2,
          reviewDraftPrs: false,
          logger: silentLogger,
        } as unknown as ConstructorParameters<typeof BranchPushHandler>[0]),
    ).toThrow(ConfigurationError);

    const db = createInMemoryBranchPushDb();
    const repo = new BranchPushRepository();

    // 1. Two workers concurrently try to claim the same checkpoint -> strictly ONE succeeds
    const [claimA, claimB] = await Promise.all([
      repo.claimCheckpointLease(db as unknown as PrismaClient, {
        parentPushId: PARENT_PUSH_ID,
        workerId: 'worker-a',
        leaseTtlMs: 30_000,
      }),
      repo.claimCheckpointLease(db as unknown as PrismaClient, {
        parentPushId: PARENT_PUSH_ID,
        workerId: 'worker-b',
        leaseTtlMs: 30_000,
      }),
    ]);

    const winnerClaim = claimA.claimed ? claimA : claimB;
    const loserClaim = claimA.claimed ? claimB : claimA;
    expect(winnerClaim.claimed).toBe(true);
    expect(loserClaim.claimed).toBe(false);
    if (!loserClaim.claimed) {
      expect(loserClaim.reason).toBe('already_claimed');
    }
    const winnerWorker = winnerClaim.checkpoint?.workerId ?? 'worker-a';
    const loserWorker = winnerWorker === 'worker-a' ? 'worker-b' : 'worker-a';
    expect(winnerClaim.checkpoint?.leaseVersion).toBe(1);

    // Winner can renew active lease; loser fails renewal
    db.advanceMysqlClockMs(10_000);
    expect(
      await repo.renewCheckpointLease(db as unknown as PrismaClient, {
        checkpointId: 1,
        workerId: winnerWorker,
        leaseVersion: 1,
        leaseTtlMs: 30_000,
      }),
    ).toBe(true);
    expect(
      await repo.renewCheckpointLease(db as unknown as PrismaClient, {
        checkpointId: 1,
        workerId: loserWorker,
        leaseVersion: 1,
        leaseTtlMs: 30_000,
      }),
    ).toBe(false);

    // 2. Lease expires -> loser takes over with higher monotonic leaseVersion = 2
    db.advanceMysqlClockMs(45_000);
    const takeover = await repo.claimCheckpointLease(db as unknown as PrismaClient, {
      parentPushId: PARENT_PUSH_ID,
      workerId: loserWorker,
      leaseTtlMs: 30_000,
    });
    expect(takeover.claimed).toBe(true);
    expect(takeover.checkpoint?.workerId).toBe(loserWorker);
    expect(takeover.checkpoint?.leaseVersion).toBe(2);

    // 3. Stale winner attempts late commit with v=1 -> rejected cleanly and TX rolls back all writes
    db.getState().reviewRuns.push({
      id: 1,
      repositoryId: 50,
      prNumber: 77,
      baseSha: BEFORE_SHA,
      headSha: ALT_HEAD_SHA,
      prTitle: 'Old PR 77',
      status: 'PROCESSING',
      workerId: 'w-run',
      leaseExpiresAt: new Date('2026-01-02T00:00:00.000Z'),
      leaseVersion: 1,
      attemptCount: 1,
      supersededByBaseSha: null,
      supersededByHeadSha: null,
      filesTotal: 0,
      filesReviewed: 0,
      filesSkipped: 0,
      isPartial: false,
      partialReasonsJson: null,
      errorCode: null,
      errorMessage: null,
      startedAt: null,
      completedAt: null,
    });

    await expect(
      db.$transaction((tx) =>
        repo.commitPageProgressInTx(tx, {
          checkpointId: 1,
          parentPushId: PARENT_PUSH_ID,
          workerId: winnerWorker,
          expectedLeaseVersion: 1,
          expectedPhase: 'INITIAL',
          expectedReconciliationPass: 0,
          deliveryId: 'root-deliv-1',
          installationIdStr: '777',
          githubRepoIdStr: '50',
          repositoryId: 50,
          repositoryFullName: 'acme/app',
          owner: 'acme',
          repo: 'app',
          pushedBranch: 'main',
          beforeSha: BEFORE_SHA,
          afterSha: AFTER_SHA,
          currentPage: 1,
          hasMorePagesInPass: false,
          pagesProcessedThisJob: 1,
          maxPagesPerJob: 1,
          maxReconciliationPasses: 2,
          discoveredOpenPrNumbers: [77],
          eligibleCandidates: [
            {
              prNumber: 77,
              prTitle: 'PR 77',
              isPrivate: false,
              currentBaseSha: AFTER_SHA,
              currentHeadSha: ALT_HEAD_SHA,
            },
          ],
          outboxRepo: new OutboxRepository(),
          reviewRunRepo: new ReviewRunRepository(),
        }),
      ),
    ).rejects.toBeInstanceOf(StaleBranchPushCheckpointError);

    expect(db.getState().discovered).toHaveLength(0);
    expect(db.getState().outbox).toHaveLength(0);
    expect(db.getState().reviewRuns[0]?.status).toBe('PROCESSING');

    // 4. Stale expected cursor (wrong nextPage) rolls back mid-TX cleanly even for current owner
    await expect(
      db.$transaction((tx) =>
        repo.commitPageProgressInTx(tx, {
          checkpointId: 1,
          parentPushId: PARENT_PUSH_ID,
          workerId: loserWorker,
          expectedLeaseVersion: 2,
          expectedPhase: 'INITIAL',
          expectedReconciliationPass: 0,
          deliveryId: 'root-deliv-1',
          installationIdStr: '777',
          githubRepoIdStr: '50',
          repositoryId: 50,
          repositoryFullName: 'acme/app',
          owner: 'acme',
          repo: 'app',
          pushedBranch: 'main',
          beforeSha: BEFORE_SHA,
          afterSha: AFTER_SHA,
          currentPage: 2, // wrong expected page (DB is on 1)
          hasMorePagesInPass: false,
          pagesProcessedThisJob: 1,
          maxPagesPerJob: 1,
          maxReconciliationPasses: 2,
          discoveredOpenPrNumbers: [77],
          eligibleCandidates: [],
          outboxRepo: new OutboxRepository(),
          reviewRunRepo: new ReviewRunRepository(),
        }),
      ),
    ).rejects.toBeInstanceOf(StaleBranchPushCheckpointError);
    expect(db.getState().discovered).toHaveLength(0);

    // 5. Mid-TX fence takeover between initial TX read and conditional updateMany rolls back ALL writes
    const raceOutboxRepo = {
      hasActiveOrCompletedPrReviewRun: async (
        _tx: unknown,
        _in: { repositoryId: number; prNumber: number; baseSha: string; headSha: string },
      ) => {
        await Promise.resolve();
        // Simulate another worker bumping committed leaseVersion to 3 before our conditional UPDATE commits
        db.simulateConcurrentTakeover('worker-racer', 3);
        return false;
      },
    };
    await expect(
      db.$transaction((tx) =>
        repo.commitPageProgressInTx(tx, {
          checkpointId: 1,
          parentPushId: PARENT_PUSH_ID,
          workerId: loserWorker,
          expectedLeaseVersion: 2,
          expectedPhase: 'INITIAL',
          expectedReconciliationPass: 0,
          deliveryId: 'root-deliv-1',
          installationIdStr: '777',
          githubRepoIdStr: '50',
          repositoryId: 50,
          repositoryFullName: 'acme/app',
          owner: 'acme',
          repo: 'app',
          pushedBranch: 'main',
          beforeSha: BEFORE_SHA,
          afterSha: AFTER_SHA,
          currentPage: 1,
          hasMorePagesInPass: false,
          pagesProcessedThisJob: 1,
          maxPagesPerJob: 1,
          maxReconciliationPasses: 2,
          discoveredOpenPrNumbers: [77],
          eligibleCandidates: [
            {
              prNumber: 77,
              prTitle: 'PR 77',
              isPrivate: false,
              currentBaseSha: AFTER_SHA,
              currentHeadSha: ALT_HEAD_SHA,
            },
          ],
          outboxRepo: raceOutboxRepo,
          reviewRunRepo: new ReviewRunRepository(),
        }),
      ),
    ).rejects.toBeInstanceOf(StaleBranchPushCheckpointError);
    // Note: clone inside db.$transaction rolled back both discovered PR 77, child outbox, and superseded run!
    expect(db.getState().discovered).toHaveLength(0);
    expect(db.getState().outbox).toHaveLength(0);
    expect(db.getState().reviewRuns[0]?.status).toBe('PROCESSING');

    // Restore leaseVersion=2 on outer mock state and test AbortSignal checks
    db.getState().checkpoint.leaseVersion = 2;
    db.getState().checkpoint.workerId = loserWorker;

    // 6. Abort immediately BEFORE transaction start stops handler cleanly without executing TX
    const preAbortController = new AbortController();
    preAbortController.abort(new RetryableError('Pre-TX abort', 'PROCESSING_TIMEOUT'));
    const preAbortedHandler = new BranchPushHandler({
      prisma: db as unknown as PrismaClient,
      branchPushRepo: repo,
      outboxRepo: new OutboxRepository(),
      reviewRunRepo: new ReviewRunRepository(),
      prFetcher: {
        listBranchPullRequestsPage: vi.fn(),
        fetchPrMetadata: vi.fn(),
      },
      installationLimiter: createPassThroughLimiter(),
      workerId: loserWorker,
      pageSize: 10,
      maxPagesPerJob: 1,
      maxReconciliationPasses: 2,
      reviewDraftPrs: false,
      logger: silentLogger,
    });
    await expect(
      preAbortedHandler.handle(
        {
          eventType: 'BRANCH_PUSH',
          parentPushId: PARENT_PUSH_ID,
          deliveryId: 'root-deliv-1',
          installationId: '777',
          githubRepoId: '50',
          repositoryFullName: 'acme/app',
          owner: 'acme',
          repo: 'app',
          pushedBranch: 'main',
          beforeSha: BEFORE_SHA,
          afterSha: AFTER_SHA,
        },
        { signal: preAbortController.signal },
      ),
    ).rejects.toMatchObject({ code: 'PROCESSING_TIMEOUT' });
    expect(db.getState().checkpoint.pagesProcessed).toBe(0);

    // 7. Abort triggered DURING TX rolls back child discovered PRs, supersessions, and outbox rows
    const midTxController = new AbortController();
    const abortingOutboxRepo = {
      hasActiveOrCompletedPrReviewRun: async () => {
        await Promise.resolve();
        midTxController.abort(new RetryableError('Aborted during TX', 'PROCESSING_TIMEOUT'));
        return false;
      },
    };
    await expect(
      db.$transaction((tx) =>
        repo.commitPageProgressInTx(tx, {
          checkpointId: 1,
          parentPushId: PARENT_PUSH_ID,
          workerId: loserWorker,
          expectedLeaseVersion: 2,
          expectedPhase: 'INITIAL',
          expectedReconciliationPass: 0,
          deliveryId: 'root-deliv-1',
          installationIdStr: '777',
          githubRepoIdStr: '50',
          repositoryId: 50,
          repositoryFullName: 'acme/app',
          owner: 'acme',
          repo: 'app',
          pushedBranch: 'main',
          beforeSha: BEFORE_SHA,
          afterSha: AFTER_SHA,
          currentPage: 1,
          hasMorePagesInPass: false,
          pagesProcessedThisJob: 1,
          maxPagesPerJob: 1,
          maxReconciliationPasses: 2,
          discoveredOpenPrNumbers: [77],
          eligibleCandidates: [
            {
              prNumber: 77,
              prTitle: 'PR 77',
              isPrivate: false,
              currentBaseSha: AFTER_SHA,
              currentHeadSha: ALT_HEAD_SHA,
            },
          ],
          outboxRepo: abortingOutboxRepo,
          reviewRunRepo: new ReviewRunRepository(),
          signal: midTxController.signal,
        }),
      ),
    ).rejects.toMatchObject({ code: 'PROCESSING_TIMEOUT' });
    expect(db.getState().discovered).toHaveLength(0);
    expect(db.getState().outbox).toHaveLength(0);
    expect(db.getState().reviewRuns[0]?.status).toBe('PROCESSING');

    // 8. Normal completion clears workerId & leaseExpiresAt while keeping monotonic leaseVersion >= 2!
    const doneRes = await db
      .$transaction((tx) =>
        repo.commitPageProgressInTx(tx, {
          checkpointId: 1,
          parentPushId: PARENT_PUSH_ID,
          workerId: loserWorker,
          expectedLeaseVersion: 2,
          expectedPhase: 'RECONCILIATION',
          expectedReconciliationPass: 1,
          deliveryId: 'root-deliv-1',
          installationIdStr: '777',
          githubRepoIdStr: '50',
          repositoryId: 50,
          repositoryFullName: 'acme/app',
          owner: 'acme',
          repo: 'app',
          pushedBranch: 'main',
          beforeSha: BEFORE_SHA,
          afterSha: AFTER_SHA,
          currentPage: 1,
          hasMorePagesInPass: false,
          pagesProcessedThisJob: 1,
          maxPagesPerJob: 1,
          maxReconciliationPasses: 2,
          discoveredOpenPrNumbers: [],
          eligibleCandidates: [],
          outboxRepo: new OutboxRepository(),
          reviewRunRepo: new ReviewRunRepository(),
        }),
      )
      .catch(async () => {
        // Update mock phase to RECONCILIATION pass 1 for direct completion test
        db.getState().checkpoint.phase = 'RECONCILIATION';
        db.getState().checkpoint.reconciliationPass = 1;
        return db.$transaction((tx) =>
          repo.commitPageProgressInTx(tx, {
            checkpointId: 1,
            parentPushId: PARENT_PUSH_ID,
            workerId: loserWorker,
            expectedLeaseVersion: 2,
            expectedPhase: 'RECONCILIATION',
            expectedReconciliationPass: 1,
            deliveryId: 'root-deliv-1',
            installationIdStr: '777',
            githubRepoIdStr: '50',
            repositoryId: 50,
            repositoryFullName: 'acme/app',
            owner: 'acme',
            repo: 'app',
            pushedBranch: 'main',
            beforeSha: BEFORE_SHA,
            afterSha: AFTER_SHA,
            currentPage: 1,
            hasMorePagesInPass: false,
            pagesProcessedThisJob: 1,
            maxPagesPerJob: 1,
            maxReconciliationPasses: 2,
            discoveredOpenPrNumbers: [],
            eligibleCandidates: [],
            outboxRepo: new OutboxRepository(),
            reviewRunRepo: new ReviewRunRepository(),
          }),
        );
      });
    expect(doneRes.checkpoint.status).toBe('COMPLETED');
    expect(doneRes.checkpoint.workerId).toBeNull();
    expect(doneRes.checkpoint.leaseExpiresAt).toBeNull();
    expect(doneRes.checkpoint.leaseVersion).toBe(2);
  });
});

describe('Milestone 3.1 Lease Correctness Hardening (Findings A & B)', () => {
  it('prevents an expired worker from marking a checkpoint FAILED_PERMANENT even before takeover and preserves recoverability (6A)', async () => {
    const db = createInMemoryBranchPushDb();
    const repo = new BranchPushRepository();

    const prFetcher: Pick<PrFetcher, 'listBranchPullRequestsPage' | 'fetchPrMetadata'> = {
      listBranchPullRequestsPage: async () => {
        await Promise.resolve();
        // Worker-1 lease expires in MySQL BEFORE worker-1 gets a non-retryable GitHub auth/not-found failure,
        // and NO replacement worker has claimed the checkpoint yet!
        db.advanceMysqlClockMs(65_000);
        throw new NonRetryableError('Installation token revoked for worker-1', 'GITHUB_FORBIDDEN');
      },
      fetchPrMetadata: vi.fn(),
    };

    const worker1 = new BranchPushHandler({
      prisma: db as unknown as PrismaClient,
      branchPushRepo: repo,
      outboxRepo: new OutboxRepository(),
      reviewRunRepo: new ReviewRunRepository(),
      prFetcher,
      installationLimiter: createPassThroughLimiter(),
      workerId: 'worker-1',
      checkpointLeaseTtlMs: 30_000,
      pageSize: 10,
      maxPagesPerJob: 1,
      maxReconciliationPasses: 2,
      reviewDraftPrs: false,
      logger: silentLogger,
    });

    await expect(
      worker1.handle({
        eventType: 'BRANCH_PUSH',
        parentPushId: PARENT_PUSH_ID,
        deliveryId: 'root-deliv-1',
        installationId: '777',
        githubRepoId: '50',
        repositoryFullName: 'acme/app',
        owner: 'acme',
        repo: 'app',
        pushedBranch: 'main',
        beforeSha: BEFORE_SHA,
        afterSha: AFTER_SHA,
      }),
    ).rejects.toBeInstanceOf(StaleBranchPushCheckpointError);

    // Checkpoint MUST remain recoverable (IN_PROGRESS), NOT FAILED_PERMANENT, and keep lastError untouched!
    const cpAfterStaleFailure = db.getState().checkpoint;
    expect(cpAfterStaleFailure.status).toBe('IN_PROGRESS');
    expect(cpAfterStaleFailure.lastError).toBeNull();
    expect(cpAfterStaleFailure.leaseVersion).toBe(1);

    // Subsequent worker-2 claims expired checkpoint cleanly and finishes work
    const worker2 = new BranchPushHandler({
      prisma: db as unknown as PrismaClient,
      branchPushRepo: repo,
      outboxRepo: new OutboxRepository(),
      reviewRunRepo: new ReviewRunRepository(),
      prFetcher: {
        listBranchPullRequestsPage: async () => {
          await Promise.resolve();
          return { items: [], hasMore: false };
        },
        fetchPrMetadata: vi.fn(),
      },
      installationLimiter: createPassThroughLimiter(),
      workerId: 'worker-2',
      checkpointLeaseTtlMs: 30_000,
      pageSize: 10,
      maxPagesPerJob: 1,
      maxReconciliationPasses: 2,
      reviewDraftPrs: false,
      logger: silentLogger,
    });

    const recovered = await worker2.handle({
      eventType: 'BRANCH_PUSH',
      parentPushId: PARENT_PUSH_ID,
      deliveryId: 'root-deliv-1',
      installationId: '777',
      githubRepoId: '50',
      repositoryFullName: 'acme/app',
      owner: 'acme',
      repo: 'app',
      pushedBranch: 'main',
      beforeSha: BEFORE_SHA,
      afterSha: AFTER_SHA,
    });
    expect(recovered.status).toBe('progressed');
    expect(recovered.checkpoint.leaseVersion).toBe(2);
    expect(recovered.checkpoint.phase).toBe('RECONCILIATION');

    // Recovery scheduler can also reclaim an expired IN_PROGRESS checkpoint safely after stale failure rejection
    const db2 = createInMemoryBranchPushDb();
    await repo.claimCheckpointLease(db2 as unknown as PrismaClient, {
      parentPushId: PARENT_PUSH_ID,
      workerId: 'worker-1',
      leaseTtlMs: 30_000,
    });
    db2.advanceMysqlClockMs(70_000);
    expect(
      await repo.markCheckpointFailed(db2 as unknown as PrismaClient, {
        checkpointId: 1,
        status: 'FAILED_PERMANENT',
        workerId: 'worker-1',
        leaseVersion: 1,
        error: new NonRetryableError('Late non-retryable failure', 'GITHUB_NOT_FOUND'),
      }),
    ).toBe(false);
    const recoveryOutcome = await db2.$transaction((tx) =>
      repo.scheduleRetryRecoveryInTx(tx, {
        parentPushId: PARENT_PUSH_ID,
        deliveryId: 'root-deliv-1',
        installationIdStr: '777',
        githubRepoIdStr: '50',
        repositoryFullName: 'acme/app',
        owner: 'acme',
        repo: 'app',
        staleAfterMs: 60_000,
      }),
    );
    expect(recoveryOutcome.scheduled).toBe(true);
    expect(recoveryOutcome.checkpoint?.leaseVersion).toBe(2);
  });

  it('fences expired AND superseded workers from ALL checkpoint mutations without blocking valid owners (6B)', async () => {
    const db = createInMemoryBranchPushDb();
    const repo = new BranchPushRepository();

    const claim1 = await repo.claimCheckpointLease(db as unknown as PrismaClient, {
      parentPushId: PARENT_PUSH_ID,
      workerId: 'worker-1',
      leaseTtlMs: 30_000,
    });
    expect(claim1.claimed).toBe(true);

    // Boundary check: exact leaseExpiresAt === UTC_TIMESTAMP(3) MUST already be expired!
    db.advanceMysqlClockMs(30_000);

    // Expired worker-1 (v=1, BEFORE any takeover) CANNOT perform ANY mutation:
    expect(
      await repo.renewCheckpointLease(db as unknown as PrismaClient, {
        checkpointId: 1,
        workerId: 'worker-1',
        leaseVersion: 1,
        leaseTtlMs: 30_000,
      }),
    ).toBe(false);
    expect(
      await repo.releaseCheckpointLease(db as unknown as PrismaClient, {
        checkpointId: 1,
        workerId: 'worker-1',
        leaseVersion: 1,
      }),
    ).toBe(false);
    expect(
      await repo.recordRateLimitDelay(db as unknown as PrismaClient, {
        parentPushId: PARENT_PUSH_ID,
        workerId: 'worker-1',
        leaseVersion: 1,
        error: new GitHubRateLimitError('Rate limited', { retryAfterSeconds: 60 }),
      }),
    ).toBe(false);
    expect(
      await repo.markCheckpointFailed(db as unknown as PrismaClient, {
        parentPushId: PARENT_PUSH_ID,
        status: 'FAILED_PERMANENT',
        workerId: 'worker-1',
        leaseVersion: 1,
        error: new NonRetryableError('Forbidden', 'GITHUB_FORBIDDEN'),
      }),
    ).toBe(false);
    expect(
      await repo.markCheckpointFailed(db as unknown as PrismaClient, {
        checkpointId: 1,
        status: 'FAILED_RETRYABLE',
        workerId: 'worker-1',
        leaseVersion: 1,
        error: new RetryableError('Transient', 'TRANSIENT'),
      }),
    ).toBe(false);

    // State remained intact across every rejected expired mutation:
    expect(db.getState().checkpoint.workerId).toBe('worker-1');
    expect(db.getState().checkpoint.status).toBe('IN_PROGRESS');
    expect(db.getState().checkpoint.rateLimitDelays).toBe(0);
    expect(db.getState().checkpoint.lastError).toBeNull();

    // Also test post-takeover protection: worker-2 claims v=2; stale worker-1 attempts all mutations -> ALL fenced
    const claim2 = await repo.claimCheckpointLease(db as unknown as PrismaClient, {
      parentPushId: PARENT_PUSH_ID,
      workerId: 'worker-2',
      leaseTtlMs: 30_000,
    });
    expect(claim2.claimed).toBe(true);
    expect(claim2.checkpoint?.leaseVersion).toBe(2);

    const w2ExpiryBefore = db.getState().checkpoint.leaseExpiresAt;
    expect(
      await repo.markCheckpointFailed(db as unknown as PrismaClient, {
        parentPushId: PARENT_PUSH_ID,
        status: 'FAILED_PERMANENT',
        workerId: 'worker-1',
        leaseVersion: 1,
        error: new NonRetryableError('Stale permanent fail', 'GITHUB_FORBIDDEN'),
      }),
    ).toBe(false);
    expect(
      await repo.recordRateLimitDelay(db as unknown as PrismaClient, {
        parentPushId: PARENT_PUSH_ID,
        workerId: 'worker-1',
        leaseVersion: 1,
        error: new GitHubRateLimitError('Stale rate limit', { retryAfterSeconds: 30 }),
      }),
    ).toBe(false);
    expect(
      await repo.releaseCheckpointLease(db as unknown as PrismaClient, {
        checkpointId: 1,
        workerId: 'worker-1',
        leaseVersion: 1,
      }),
    ).toBe(false);
    expect(
      await repo.renewCheckpointLease(db as unknown as PrismaClient, {
        checkpointId: 1,
        workerId: 'worker-1',
        leaseVersion: 1,
        leaseTtlMs: 30_000,
      }),
    ).toBe(false);

    // Wrong workerId / wrong leaseVersion even with valid expiry MUST fail too
    expect(
      await repo.releaseCheckpointLease(db as unknown as PrismaClient, {
        checkpointId: 1,
        workerId: 'worker-2',
        leaseVersion: 1,
      }),
    ).toBe(false);
    expect(
      await repo.recordRateLimitDelay(db as unknown as PrismaClient, {
        parentPushId: PARENT_PUSH_ID,
        workerId: 'worker-1',
        leaseVersion: 2,
        error: new GitHubRateLimitError('Wrong worker', { retryAfterSeconds: 30 }),
      }),
    ).toBe(false);

    // Active worker-2's lease and state remained completely untouched
    expect(db.getState().checkpoint.workerId).toBe('worker-2');
    expect(db.getState().checkpoint.leaseVersion).toBe(2);
    expect(db.getState().checkpoint.leaseExpiresAt).toEqual(w2ExpiryBefore);
    expect(db.getState().checkpoint.status).toBe('IN_PROGRESS');
    expect(db.getState().checkpoint.rateLimitDelays).toBe(0);
    expect(db.getState().checkpoint.lastError).toBeNull();

    // RateLimitError inside BranchPushHandler after lease expiry throws StaleBranchPushCheckpointError cleanly
    db.advanceMysqlClockMs(35_000);
    const rateLimitedExpiredWorker = new BranchPushHandler({
      prisma: db as unknown as PrismaClient,
      branchPushRepo: repo,
      outboxRepo: new OutboxRepository(),
      reviewRunRepo: new ReviewRunRepository(),
      prFetcher: {
        listBranchPullRequestsPage: async () => {
          await Promise.resolve();
          db.advanceMysqlClockMs(40_000);
          throw new GitHubRateLimitError('Expired before rate-limit record', {
            retryAfterSeconds: 60,
          });
        },
        fetchPrMetadata: vi.fn(),
      },
      installationLimiter: createPassThroughLimiter(),
      workerId: 'worker-3',
      checkpointLeaseTtlMs: 30_000,
      pageSize: 10,
      maxPagesPerJob: 1,
      maxReconciliationPasses: 2,
      reviewDraftPrs: false,
      logger: silentLogger,
    });
    await expect(
      rateLimitedExpiredWorker.handle({
        eventType: 'BRANCH_PUSH',
        parentPushId: PARENT_PUSH_ID,
        deliveryId: 'root-deliv-1',
        installationId: '777',
        githubRepoId: '50',
        repositoryFullName: 'acme/app',
        owner: 'acme',
        repo: 'app',
        pushedBranch: 'main',
        beforeSha: BEFORE_SHA,
        afterSha: AFTER_SHA,
      }),
    ).rejects.toBeInstanceOf(StaleBranchPushCheckpointError);
    expect(db.getState().checkpoint.rateLimitDelays).toBe(0);
  });

  it('uses MySQL UTC_TIMESTAMP(3) exclusively under +10h and -10h application clock skew (6C)', async () => {
    const baseMysqlMs = new Date('2026-06-01T12:00:00.000Z').getTime();
    const db = createInMemoryBranchPushDb(undefined, baseMysqlMs);
    const repo = new BranchPushRepository();

    // Case 1: Application clock +10 hours AHEAD of MySQL clock
    vi.useFakeTimers({ now: baseMysqlMs + 10 * 3_600_000 });
    try {
      const claimAhead = await repo.claimCheckpointLease(db as unknown as PrismaClient, {
        parentPushId: PARENT_PUSH_ID,
        workerId: 'skew-ahead-worker',
        leaseTtlMs: 30_000,
      });
      expect(claimAhead.claimed).toBe(true);
      // Expiry comes from MySQL UTC_TIMESTAMP(3), NOT skewed app clock!
      expect(claimAhead.checkpoint?.leaseExpiresAt?.getTime()).toBe(baseMysqlMs + 30_000);

      // Concurrent challenger MUST NOT steal active lease despite skewed +10h app clock
      const challenger = await repo.claimCheckpointLease(db as unknown as PrismaClient, {
        parentPushId: PARENT_PUSH_ID,
        workerId: 'challenger',
        leaseTtlMs: 30_000,
      });
      expect(challenger.claimed).toBe(false);
      if (!challenger.claimed) {
        expect(challenger.reason).toBe('already_claimed');
      }

      // Active owner CAN renew and commit page progress cleanly under MySQL time
      expect(
        await repo.renewCheckpointLease(db as unknown as PrismaClient, {
          checkpointId: 1,
          workerId: 'skew-ahead-worker',
          leaseVersion: 1,
          leaseTtlMs: 30_000,
        }),
      ).toBe(true);
    } finally {
      vi.useRealTimers();
    }

    // Case 2: Application clock -10 hours BEHIND MySQL clock after MySQL lease expires
    db.advanceMysqlClockMs(40_000);
    vi.useFakeTimers({ now: baseMysqlMs - 10 * 3_600_000 });
    try {
      // Stale worker CANNOT renew, record rate limit, or mark failed even though app clock thinks lease is fresh
      expect(
        await repo.renewCheckpointLease(db as unknown as PrismaClient, {
          checkpointId: 1,
          workerId: 'skew-ahead-worker',
          leaseVersion: 1,
          leaseTtlMs: 30_000,
        }),
      ).toBe(false);
      expect(
        await repo.markCheckpointFailed(db as unknown as PrismaClient, {
          parentPushId: PARENT_PUSH_ID,
          status: 'FAILED_PERMANENT',
          workerId: 'skew-ahead-worker',
          leaseVersion: 1,
          error: new NonRetryableError('Should fence behind-clock worker', 'GITHUB_FORBIDDEN'),
        }),
      ).toBe(false);

      // Replacement worker CAN claim under MySQL UTC_TIMESTAMP(3)
      const recoveryClaim = await repo.claimCheckpointLease(db as unknown as PrismaClient, {
        parentPushId: PARENT_PUSH_ID,
        workerId: 'skew-behind-worker',
        leaseTtlMs: 30_000,
      });
      expect(recoveryClaim.claimed).toBe(true);
      expect(recoveryClaim.checkpoint?.leaseVersion).toBe(2);
      expect(recoveryClaim.checkpoint?.leaseExpiresAt?.getTime()).toBe(
        baseMysqlMs + 40_000 + 30_000,
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('rolls back discovered PRs, superseded runs, child PR_REVIEW and continuation rows when final conditional UPDATE sees lease expiry (6D)', async () => {
    const baseMysqlMs = new Date('2026-06-01T12:00:00.000Z').getTime();
    const db = createInMemoryBranchPushDb(undefined, baseMysqlMs);
    const repo = new BranchPushRepository();

    db.getState().reviewRuns.push({
      id: 1,
      repositoryId: 50,
      prNumber: 88,
      baseSha: BEFORE_SHA,
      headSha: ALT_HEAD_SHA,
      prTitle: 'Old PR 88',
      status: 'PROCESSING',
      workerId: 'run-w1',
      leaseExpiresAt: new Date(baseMysqlMs + 600_000),
      leaseVersion: 1,
      attemptCount: 1,
      supersededByBaseSha: null,
      supersededByHeadSha: null,
      filesTotal: 0,
      filesReviewed: 0,
      filesSkipped: 0,
      isPartial: false,
      partialReasonsJson: null,
      errorCode: null,
      errorMessage: null,
      startedAt: null,
      completedAt: null,
    });

    const claim = await repo.claimCheckpointLease(db as unknown as PrismaClient, {
      parentPushId: PARENT_PUSH_ID,
      workerId: 'worker-tx-expire',
      leaseTtlMs: 30_000,
    });
    expect(claim.claimed).toBe(true);

    // Expire lease in MySQL right BEFORE the final conditional checkpoint UPDATE runs
    // (after branchPushDiscoveredPr, supersedeDriftedRunsForPr, child PR_REVIEW and BRANCH_PUSH_CONTINUE writes ran!)
    db.setOnBeforeFinalPageUpdateHook(() => {
      db.setMysqlClockMs(baseMysqlMs + 31_000);
      db.setOnBeforeFinalPageUpdateHook(null);
    });

    await expect(
      db.$transaction((tx) =>
        repo.commitPageProgressInTx(tx, {
          checkpointId: 1,
          parentPushId: PARENT_PUSH_ID,
          workerId: 'worker-tx-expire',
          expectedLeaseVersion: 1,
          expectedPhase: 'INITIAL',
          expectedReconciliationPass: 0,
          deliveryId: 'root-deliv-1',
          installationIdStr: '777',
          githubRepoIdStr: '50',
          repositoryId: 50,
          repositoryFullName: 'acme/app',
          owner: 'acme',
          repo: 'app',
          pushedBranch: 'main',
          beforeSha: BEFORE_SHA,
          afterSha: AFTER_SHA,
          currentPage: 1,
          hasMorePagesInPass: true,
          pagesProcessedThisJob: 1,
          maxPagesPerJob: 1,
          maxReconciliationPasses: 5,
          discoveredOpenPrNumbers: [88, 89],
          eligibleCandidates: [
            {
              prNumber: 88,
              prTitle: 'PR 88',
              isPrivate: false,
              currentBaseSha: AFTER_SHA,
              currentHeadSha: ALT_HEAD_SHA,
            },
            {
              prNumber: 89,
              prTitle: 'PR 89',
              isPrivate: false,
              currentBaseSha: AFTER_SHA,
              currentHeadSha: ALT_BASE_SHA,
            },
          ],
          outboxRepo: new OutboxRepository(),
          reviewRunRepo: new ReviewRunRepository(),
        }),
      ),
    ).rejects.toBeInstanceOf(StaleBranchPushCheckpointError);

    // Complete TX rollback: zero discovered PRs, zero PR_REVIEW / BRANCH_PUSH_CONTINUE outbox rows,
    // PR 88 active ReviewRun NOT superseded, checkpoint cursor/counts untouched!
    expect(db.getState().discovered).toHaveLength(0);
    expect(db.getState().outbox).toHaveLength(0);
    expect(db.getState().reviewRuns[0]?.status).toBe('PROCESSING');
    expect(db.getState().checkpoint.pagesProcessed).toBe(0);
    expect(db.getState().checkpoint.nextPage).toBe(1);
    expect(db.getState().checkpoint.prsDiscovered).toBe(0);
    expect(db.getState().checkpoint.childEventsInserted).toBe(0);
  });
});
