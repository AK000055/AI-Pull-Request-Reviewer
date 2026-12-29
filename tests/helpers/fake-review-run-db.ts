import type { Prisma, PrismaClient, ReviewRunStatus } from '@prisma/client';
import type { OutboxRecord } from '../../src/database/repositories/outbox.repository.js';
import type {
  ReviewFindingRecord,
  ReviewRunRecord,
} from '../../src/database/repositories/review-run.repository.js';

export interface FakeReviewDbState {
  repositories: Array<{
    id: number;
    githubRepoId: bigint;
    isPrivate: boolean;
    installationId?: bigint;
  }>;
  outbox: OutboxRecord[];
  reviewRuns: ReviewRunRecord[];
  reviewFindings: ReviewFindingRecord[];
}

function normalizeSql(sql: Prisma.Sql): { text: string; values: readonly unknown[] } {
  return {
    text: sql.strings.join('?').replace(/\s+/g, ' ').trim(),
    values: sql.values,
  };
}

function matchesWhere(where: Record<string, unknown>, row: Record<string, unknown>): boolean {
  for (const [key, cond] of Object.entries(where)) {
    if (key === 'OR' && Array.isArray(cond)) {
      if (!cond.some((branch) => matchesWhere(branch as Record<string, unknown>, row))) {
        return false;
      }
      continue;
    }
    if (key === 'repositoryId_prNumber_baseSha_headSha' && cond && typeof cond === 'object') {
      const k = cond as Record<string, unknown>;
      if (
        row.repositoryId !== k.repositoryId ||
        row.prNumber !== k.prNumber ||
        row.baseSha !== k.baseSha ||
        row.headSha !== k.headSha
      ) {
        return false;
      }
      continue;
    }
    const val = row[key];
    if (cond === null) {
      if (val !== null && val !== undefined) return false;
      continue;
    }
    if (typeof cond === 'object' && !(cond instanceof Date)) {
      const obj = cond as Record<string, unknown>;
      if ('in' in obj && Array.isArray(obj.in) && !obj.in.includes(val)) return false;
      if ('not' in obj && val === obj.not) return false;
      if ('lt' in obj && obj.lt instanceof Date) {
        if (!(val instanceof Date) || !(val.getTime() < obj.lt.getTime())) return false;
      }
      if ('lte' in obj && obj.lte instanceof Date) {
        if (!(val instanceof Date) || !(val.getTime() <= obj.lte.getTime())) return false;
      }
      if ('gt' in obj && obj.gt instanceof Date) {
        if (!(val instanceof Date) || !(val.getTime() > obj.gt.getTime())) return false;
      }
      continue;
    }
    if (val !== cond) return false;
  }
  return true;
}

/**
 * Deterministic in-memory simulator of MySQL `review_runs` enforcing authoritative MySQL clock
 * (`UTC_TIMESTAMP(3)`), monotonic `leaseVersion` fencing, `PUBLICATION_RETRYABLE` timing gates,
 * and durable `publishSummaryOnly` / `publishAttemptedAt` / `publishAttemptCount` semantics.
 */
export function createFakeReviewRunPrisma(options?: {
  initialMysqlNowMs?: number;
  seed?: Partial<FakeReviewDbState>;
}) {
  let mysqlNowMs = options?.initialMysqlNowMs ?? Date.parse('2026-01-01T00:00:00.000Z');
  let nextRunId = 1;
  let nextFindingId = 1;
  let nextOutboxId = 1;

  const state: FakeReviewDbState = {
    repositories: options?.seed?.repositories ?? [
      { id: 10, githubRepoId: 500n, isPrivate: false, installationId: 777n },
    ],
    outbox: options?.seed?.outbox ?? [],
    reviewRuns: options?.seed?.reviewRuns ?? [],
    reviewFindings: options?.seed?.reviewFindings ?? [],
  };

  const mysqlNow = (): Date => new Date(mysqlNowMs);

  const isLeaseActive = (row: ReviewRunRecord): boolean =>
    row.leaseExpiresAt !== null && row.leaseExpiresAt.getTime() > mysqlNowMs;

  const executeRaw = async (sqlObj: Prisma.Sql): Promise<number> => {
    await Promise.resolve();
    const { text, values } = normalizeSql(sqlObj);
    const now = mysqlNow();

    // 1. claimLease UPDATE
    if (
      text.includes("UPDATE `review_runs` SET `status` = 'PROCESSING'") &&
      text.includes('`leaseVersion` = `leaseVersion` + 1')
    ) {
      const workerId = String(values[0]);
      const leaseMicros = Number(values[1]);
      const id = Number(values[2]);
      const expectedLeaseVersion = Number(values[3]);
      const row = state.reviewRuns.find((r) => r.id === id);
      if (!row || row.leaseVersion !== expectedLeaseVersion) {
        return 0;
      }

      const statusList = values.slice(4).map((v) => String(v));
      const allowRetryable = text.includes("`status` = 'PUBLICATION_RETRYABLE'");
      const retryDue =
        row.status === 'PUBLICATION_RETRYABLE' &&
        allowRetryable &&
        (!row.publishRetryAfterAt || row.publishRetryAfterAt.getTime() <= mysqlNowMs);
      const processingExpired =
        row.status === 'PROCESSING' &&
        (!row.leaseExpiresAt ||
          row.leaseExpiresAt.getTime() <= mysqlNowMs ||
          row.workerId === null);

      if (!statusList.includes(row.status) && !retryDue && !processingExpired) {
        return 0;
      }

      row.status = 'PROCESSING';
      row.workerId = workerId;
      row.leaseExpiresAt = new Date(mysqlNowMs + Math.trunc(leaseMicros / 1000));
      row.leaseVersion += 1;
      row.attemptCount += 1;
      row.startedAt = row.startedAt ?? now;
      row.errorCode = null;
      row.errorMessage = null;
      return 1;
    }

    // 2. renewLease
    if (
      text.includes(
        'SET `leaseExpiresAt` = DATE_ADD(UTC_TIMESTAMP(3), INTERVAL ? MICROSECOND), `updatedAt` = UTC_TIMESTAMP(3)',
      )
    ) {
      const leaseMicros = Number(values[0]);
      const id = Number(values[1]);
      const workerId = String(values[2]);
      const leaseVersion = Number(values[3]);
      const row = state.reviewRuns.find((r) => r.id === id);
      if (
        !row ||
        row.status !== 'PROCESSING' ||
        row.workerId !== workerId ||
        row.leaseVersion !== leaseVersion ||
        !isLeaseActive(row)
      ) {
        return 0;
      }
      row.leaseExpiresAt = new Date(mysqlNowMs + Math.trunc(leaseMicros / 1000));
      return 1;
    }

    // 3. markContextReady
    if (text.includes("SET `status` = 'CONTEXT_READY'")) {
      const filesTotal = Number(values[0]);
      const filesReviewed = Number(values[1]);
      const filesSkipped = Number(values[2]);
      const isPartial = Number(values[3]) === 1;
      const partialReasonsJson = JSON.parse(String(values[4])) as unknown;
      const id = Number(values[5]);
      const workerId = String(values[6]);
      const leaseVersion = Number(values[7]);
      const row = state.reviewRuns.find((r) => r.id === id);
      if (
        !row ||
        row.status !== 'PROCESSING' ||
        row.workerId !== workerId ||
        row.leaseVersion !== leaseVersion ||
        !isLeaseActive(row)
      ) {
        return 0;
      }
      row.status = 'CONTEXT_READY';
      row.workerId = null;
      row.leaseExpiresAt = null;
      row.filesTotal = filesTotal;
      row.filesReviewed = filesReviewed;
      row.filesSkipped = filesSkipped;
      row.isPartial = isPartial;
      row.partialReasonsJson = partialReasonsJson;
      return 1;
    }

    // 4. markSuperseded (worker-owned)
    if (text.includes("SET `status` = 'SUPERSEDED'")) {
      const baseSha = String(values[0]);
      const headSha = String(values[1]);
      const id = Number(values[2]);
      const workerId = String(values[3]);
      const leaseVersion = Number(values[4]);
      const row = state.reviewRuns.find((r) => r.id === id);
      if (
        !row ||
        row.status !== 'PROCESSING' ||
        row.workerId !== workerId ||
        row.leaseVersion !== leaseVersion ||
        !isLeaseActive(row)
      ) {
        return 0;
      }
      row.status = 'SUPERSEDED';
      row.workerId = null;
      row.leaseExpiresAt = null;
      row.publishRetryAfterAt = null;
      row.supersededByBaseSha = baseSha;
      row.supersededByHeadSha = headSha;
      return 1;
    }

    // 5. persistAnalysisAndSummary
    if (text.includes('SET `aiStatus` = ?')) {
      const aiStatus = values[0] as NonNullable<ReviewRunRecord['aiStatus']>;
      const filesTotal = Number(values[1]);
      const filesReviewed = Number(values[2]);
      const filesSkipped = Number(values[3]);
      const isPartial = Number(values[4]) === 1;
      const partialReasonsJson = JSON.parse(String(values[5])) as unknown;
      const summaryMarkdown = String(values[6]);
      const id = Number(values[7]);
      const workerId = String(values[8]);
      const leaseVersion = Number(values[9]);
      const row = state.reviewRuns.find((r) => r.id === id);
      if (
        !row ||
        row.status !== 'PROCESSING' ||
        row.workerId !== workerId ||
        row.leaseVersion !== leaseVersion ||
        !isLeaseActive(row)
      ) {
        return 0;
      }
      row.aiStatus = aiStatus;
      row.filesTotal = filesTotal;
      row.filesReviewed = filesReviewed;
      row.filesSkipped = filesSkipped;
      row.isPartial = isPartial;
      row.partialReasonsJson = partialReasonsJson;
      row.summaryMarkdown = summaryMarkdown;
      return 1;
    }

    // 6. markPublishAttempted
    if (text.includes('`publishAttemptedAt` = COALESCE(`publishAttemptedAt`, UTC_TIMESTAMP(3))')) {
      const forceSummaryOnly = Number(values[0]) === 1;
      const id = Number(values[1]);
      const workerId = String(values[2]);
      const leaseVersion = Number(values[3]);
      const row = state.reviewRuns.find((r) => r.id === id);
      if (
        !row ||
        row.status !== 'PROCESSING' ||
        row.workerId !== workerId ||
        row.leaseVersion !== leaseVersion ||
        !isLeaseActive(row)
      ) {
        return 0;
      }
      row.publishAttemptedAt = row.publishAttemptedAt ?? now;
      row.publishAttemptCount = (row.publishAttemptCount ?? 0) + 1;
      row.publishRetryAfterAt = null;
      if (forceSummaryOnly) {
        row.publishSummaryOnly = true;
      }
      return 1;
    }

    // 7. markPublishSummaryOnly
    if (text.includes('SET `publishSummaryOnly` = 1, `summaryMarkdown` = ?')) {
      const summaryMarkdown = String(values[0]);
      const id = Number(values[1]);
      const workerId = String(values[2]);
      const leaseVersion = Number(values[3]);
      const row = state.reviewRuns.find((r) => r.id === id);
      if (
        !row ||
        row.status !== 'PROCESSING' ||
        row.workerId !== workerId ||
        row.leaseVersion !== leaseVersion ||
        !isLeaseActive(row)
      ) {
        return 0;
      }
      row.publishSummaryOnly = true;
      row.summaryMarkdown = summaryMarkdown;
      return 1;
    }

    // 8. markPublicationRetryable
    if (text.includes("SET `status` = 'PUBLICATION_RETRYABLE'")) {
      const delayMicros = Number(values[0]);
      const forceSummaryOnly = Number(values[1]) === 1;
      const hasSummary = text.includes('`summaryMarkdown` = ?');
      let idx = 2;
      const summaryMarkdown = hasSummary ? String(values[idx++]) : undefined;
      const errorCode = String(values[idx++]);
      const errorMessage = String(values[idx++]);
      const id = Number(values[idx++]);
      const workerId = String(values[idx++]);
      const leaseVersion = Number(values[idx]);
      const row = state.reviewRuns.find((r) => r.id === id);
      if (
        !row ||
        row.status !== 'PROCESSING' ||
        row.workerId !== workerId ||
        row.leaseVersion !== leaseVersion ||
        !isLeaseActive(row)
      ) {
        return 0;
      }
      row.status = 'PUBLICATION_RETRYABLE';
      row.publishRetryAfterAt = new Date(mysqlNowMs + Math.trunc(delayMicros / 1000));
      if (forceSummaryOnly) {
        row.publishSummaryOnly = true;
      }
      if (summaryMarkdown !== undefined) {
        row.summaryMarkdown = summaryMarkdown;
      }
      row.workerId = null;
      row.leaseExpiresAt = null;
      row.errorCode = errorCode;
      row.errorMessage = errorMessage;
      return 1;
    }

    // 9. markPublicationUncertain
    if (text.includes("SET `status` = 'PUBLICATION_UNCERTAIN'")) {
      const errorCode = String(values[0]);
      const errorMessage = String(values[1]);
      const id = Number(values[2]);
      const workerId = String(values[3]);
      const leaseVersion = Number(values[4]);
      const row = state.reviewRuns.find((r) => r.id === id);
      if (
        !row ||
        row.status !== 'PROCESSING' ||
        row.workerId !== workerId ||
        row.leaseVersion !== leaseVersion ||
        !isLeaseActive(row)
      ) {
        return 0;
      }
      row.status = 'PUBLICATION_UNCERTAIN';
      row.publishRetryAfterAt = null;
      row.workerId = null;
      row.leaseExpiresAt = null;
      row.errorCode = errorCode;
      row.errorMessage = errorMessage;
      return 1;
    }

    // 10. markCompleted
    if (text.includes('`githubReviewId` = ?')) {
      const targetStatus = String(values[0]) as ReviewRunStatus;
      const githubReviewId = values[1] as bigint;
      const hasSummary = text.includes('`summaryMarkdown` = ?');
      let idx = 2;
      const summaryMarkdown = hasSummary ? String(values[idx++]) : undefined;
      const id = Number(values[idx++]);
      const workerId = String(values[idx++]);
      const leaseVersion = Number(values[idx]);
      const row = state.reviewRuns.find((r) => r.id === id);
      if (
        !row ||
        row.status !== 'PROCESSING' ||
        row.workerId !== workerId ||
        row.leaseVersion !== leaseVersion ||
        !isLeaseActive(row)
      ) {
        return 0;
      }
      row.status = targetStatus;
      row.githubReviewId = githubReviewId;
      if (summaryMarkdown !== undefined) {
        row.summaryMarkdown = summaryMarkdown;
      }
      row.publishRetryAfterAt = null;
      row.workerId = null;
      row.leaseExpiresAt = null;
      row.errorCode = null;
      row.errorMessage = null;
      row.completedAt = now;
      return 1;
    }

    // 11. markSkipped
    if (text.includes("SET `status` = 'SKIPPED'")) {
      const errorCode = String(values[0]);
      const errorMessage = String(values[1]);
      const id = Number(values[2]);
      const workerId = String(values[3]);
      const leaseVersion = Number(values[4]);
      const row = state.reviewRuns.find((r) => r.id === id);
      if (
        !row ||
        row.status !== 'PROCESSING' ||
        row.workerId !== workerId ||
        row.leaseVersion !== leaseVersion ||
        !isLeaseActive(row)
      ) {
        return 0;
      }
      row.status = 'SKIPPED';
      row.publishRetryAfterAt = null;
      row.workerId = null;
      row.leaseExpiresAt = null;
      row.errorCode = errorCode;
      row.errorMessage = errorMessage;
      row.completedAt = now;
      return 1;
    }

    // 12. markFailed
    if (text.includes('SET `status` = ?, `publishRetryAfterAt` = NULL')) {
      const targetStatus = String(values[0]) as ReviewRunStatus;
      const errorCode = String(values[1]);
      const errorMessage = String(values[2]);
      const id = Number(values[3]);
      const workerId = String(values[4]);
      const leaseVersion = Number(values[5]);
      const row = state.reviewRuns.find((r) => r.id === id);
      if (
        !row ||
        row.status !== 'PROCESSING' ||
        row.workerId !== workerId ||
        row.leaseVersion !== leaseVersion ||
        !isLeaseActive(row)
      ) {
        return 0;
      }
      row.status = targetStatus;
      row.publishRetryAfterAt = null;
      row.workerId = null;
      row.leaseExpiresAt = null;
      row.errorCode = errorCode;
      row.errorMessage = errorMessage;
      return 1;
    }

    throw new Error(`Unhandled SQL in fake review_runs simulator: ${text}`);
  };

  const queryRaw = async (sqlObj: Prisma.Sql): Promise<unknown[]> => {
    await Promise.resolve();
    const { text, values } = normalizeSql(sqlObj);
    if (text.includes('remainingMicros')) {
      const id = Number(values[0]);
      const row = state.reviewRuns.find((r) => r.id === id);
      if (!row || row.status !== 'PUBLICATION_RETRYABLE' || !row.publishRetryAfterAt) {
        return [];
      }
      const remainingMicros = Math.max(0, (row.publishRetryAfterAt.getTime() - mysqlNowMs) * 1000);
      return [{ remainingMicros }];
    }
    throw new Error(`Unhandled queryRaw in fake review_runs simulator: ${text}`);
  };

  const models = {
    $executeRaw: executeRaw,
    $queryRaw: queryRaw,
    repository: {
      findUnique: async (args: { where: { githubRepoId: bigint } }) => {
        await Promise.resolve();
        const found = state.repositories.find((r) => r.githubRepoId === args.where.githubRepoId);
        return found
          ? {
              id: found.id,
              isPrivate: found.isPrivate,
              installation: { installationId: found.installationId ?? 777n },
            }
          : null;
      },
    },
    reviewOutbox: {
      count: async (args: { where?: Record<string, unknown> }) => {
        await Promise.resolve();
        return state.outbox.filter((o) =>
          matchesWhere(args.where ?? {}, o as unknown as Record<string, unknown>),
        ).length;
      },
      findMany: async (args: { where?: Record<string, unknown>; take?: number }) => {
        await Promise.resolve();
        const list = state.outbox.filter((o) =>
          matchesWhere(args.where ?? {}, o as unknown as Record<string, unknown>),
        );
        return args.take !== undefined ? list.slice(0, args.take) : list;
      },
      findFirst: async (args: { where?: Record<string, unknown> }) => {
        await Promise.resolve();
        return (
          state.outbox.find((o) =>
            matchesWhere(args.where ?? {}, o as unknown as Record<string, unknown>),
          ) ?? null
        );
      },
      findUnique: async (args: { where: { idempotencyKey?: string; id?: number } }) => {
        await Promise.resolve();
        if (args.where.id !== undefined) {
          return state.outbox.find((o) => o.id === args.where.id) ?? null;
        }
        return state.outbox.find((o) => o.idempotencyKey === args.where.idempotencyKey) ?? null;
      },
      create: async (args: { data: Partial<OutboxRecord> }) => {
        await Promise.resolve();
        const rec: OutboxRecord = {
          id: nextOutboxId++,
          webhookDeliveryId: args.data.webhookDeliveryId ?? null,
          parentPushId: args.data.parentPushId ?? null,
          eventType: args.data.eventType ?? 'PR_REVIEW',
          idempotencyKey: args.data.idempotencyKey ?? `k-${String(nextOutboxId)}`,
          jobId: args.data.jobId ?? `j-${String(nextOutboxId)}`,
          payloadJson: args.data.payloadJson ?? {},
          status: args.data.status ?? 'PENDING',
          attempts: args.data.attempts ?? 0,
          nextAttemptAt: args.data.nextAttemptAt ?? mysqlNow(),
          lockedBy: args.data.lockedBy ?? null,
          lockedUntil: args.data.lockedUntil ?? null,
          lastError: args.data.lastError ?? null,
          dispatchedAt: args.data.dispatchedAt ?? null,
        };
        state.outbox.push(rec);
        return { ...rec };
      },
      updateMany: async (args: {
        where: Record<string, unknown>;
        data: Record<string, unknown>;
      }) => {
        await Promise.resolve();
        let count = 0;
        for (const row of state.outbox) {
          if (matchesWhere(args.where, row as unknown as Record<string, unknown>)) {
            count += 1;
            for (const [k, v] of Object.entries(args.data)) {
              if (k === 'attempts' && v && typeof v === 'object' && 'increment' in v) {
                row.attempts += (v as { increment: number }).increment;
              } else {
                (row as unknown as Record<string, unknown>)[k] = v;
              }
            }
          }
        }
        return { count };
      },
    },
    reviewRun: {
      findUnique: async (args: { where: Record<string, unknown> }) => {
        await Promise.resolve();
        const found = state.reviewRuns.find((r) =>
          matchesWhere(args.where, r as unknown as Record<string, unknown>),
        );
        return found ? { ...found } : null;
      },
      create: async (args: {
        data: {
          repositoryId: number;
          prNumber: number;
          baseSha: string;
          headSha: string;
          prTitle: string;
          status: ReviewRunRecord['status'];
          leaseVersion?: number;
        };
      }) => {
        await Promise.resolve();
        const duplicate = state.reviewRuns.some(
          (r) =>
            r.repositoryId === args.data.repositoryId &&
            r.prNumber === args.data.prNumber &&
            r.baseSha === args.data.baseSha &&
            r.headSha === args.data.headSha,
        );
        if (duplicate) {
          throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });
        }
        const rec: ReviewRunRecord = {
          id: nextRunId++,
          repositoryId: args.data.repositoryId,
          prNumber: args.data.prNumber,
          baseSha: args.data.baseSha,
          headSha: args.data.headSha,
          prTitle: args.data.prTitle,
          status: args.data.status,
          aiStatus: 'PENDING',
          workerId: null,
          leaseExpiresAt: null,
          leaseVersion: args.data.leaseVersion ?? 0,
          attemptCount: 0,
          publishAttemptedAt: null,
          publishAttemptCount: 0,
          publishRetryAfterAt: null,
          publishSummaryOnly: false,
          supersededByBaseSha: null,
          supersededByHeadSha: null,
          filesTotal: 0,
          filesReviewed: 0,
          filesSkipped: 0,
          isPartial: false,
          partialReasonsJson: null,
          summaryMarkdown: null,
          githubReviewId: null,
          errorCode: null,
          errorMessage: null,
          startedAt: null,
          completedAt: null,
        };
        state.reviewRuns.push(rec);
        return { ...rec };
      },
      updateMany: async (args: {
        where: Record<string, unknown>;
        data: Record<string, unknown>;
      }) => {
        await Promise.resolve();
        let count = 0;
        for (const row of state.reviewRuns) {
          if (matchesWhere(args.where, row as unknown as Record<string, unknown>)) {
            count += 1;
            for (const [k, v] of Object.entries(args.data)) {
              (row as unknown as Record<string, unknown>)[k] = v;
            }
          }
        }
        return { count };
      },
    },
    reviewFinding: {
      findMany: async (args: { where: { reviewRunId: number } }) => {
        await Promise.resolve();
        return state.reviewFindings
          .filter((f) => f.reviewRunId === args.where.reviewRunId)
          .map((f) => ({ ...f }));
      },
      deleteMany: async (args: { where: { reviewRunId: number } }) => {
        await Promise.resolve();
        const before = state.reviewFindings.length;
        state.reviewFindings = state.reviewFindings.filter(
          (f) => f.reviewRunId !== args.where.reviewRunId,
        );
        return { count: before - state.reviewFindings.length };
      },
      createMany: async (args: {
        data: Array<Omit<ReviewFindingRecord, 'id' | 'githubCommentId'>>;
        skipDuplicates?: boolean;
      }) => {
        await Promise.resolve();
        let count = 0;
        for (const item of args.data) {
          const exists = state.reviewFindings.some(
            (f) => f.reviewRunId === item.reviewRunId && f.fingerprint === item.fingerprint,
          );
          if (exists && args.skipDuplicates) {
            continue;
          }
          state.reviewFindings.push({
            id: nextFindingId++,
            ...item,
            githubCommentId: null,
          });
          count += 1;
        }
        return { count };
      },
      updateMany: async (args: {
        where: Record<string, unknown>;
        data: Record<string, unknown>;
      }) => {
        await Promise.resolve();
        let count = 0;
        for (const row of state.reviewFindings) {
          if (matchesWhere(args.where, row as unknown as Record<string, unknown>)) {
            count += 1;
            for (const [k, v] of Object.entries(args.data)) {
              (row as unknown as Record<string, unknown>)[k] = v;
            }
          }
        }
        return { count };
      },
    },
  };

  const prisma = {
    ...models,
    $transaction: async <T>(fn: (tx: typeof models) => Promise<T>): Promise<T> => fn(models),
  } as unknown as PrismaClient;

  return {
    prisma,
    state,
    getMysqlNowMs: () => mysqlNowMs,
    advanceMysqlMs: (deltaMs: number) => {
      mysqlNowMs += deltaMs;
    },
    setMysqlNowMs: (value: number) => {
      mysqlNowMs = value;
    },
  };
}
