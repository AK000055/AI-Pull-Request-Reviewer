import { Prisma, type BranchPushPhase, type BranchPushStatus } from '@prisma/client';
import type { PrismaDbClient } from '../../modules/github/installation.repository.js';
import {
  buildBranchPushContinueJobId,
  buildBranchPushContinueOutboxIdempotencyKey,
  buildBranchPushJobId,
  buildBranchPushOutboxIdempotencyKey,
  buildChildPrReviewOutboxIdempotencyKey,
  buildPrReviewJobId,
} from '../../queue/review-queue.js';
import type {
  BranchPushContinueJobPayload,
  BranchPushJobPayload,
  PrReviewJobPayload,
} from '../../types/review.types.js';
import { bigIntToDecimalString } from '../../utils/bigint.js';
import { sanitizeErrorForPersistence } from '../../utils/error-sanitizer.js';
import { RetryableError } from '../../utils/errors.js';
import type { OutboxRepository } from './outbox.repository.js';
import type { ReviewRunRepository } from './review-run.repository.js';

export class StaleBranchPushCheckpointError extends RetryableError {
  constructor(message: string) {
    super(message, 'STALE_CHECKPOINT_LEASE');
  }
}

export interface BranchPushCheckpointRecord {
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
  pagesProcessed: number;
  prsDiscovered: number;
  prsEligible: number;
  newPrsInCurrentPass: number;
  childEventsInserted: number;
  duplicateChildSuppressed: number;
  rateLimitDelays: number;
  hasMore: boolean;
  status: BranchPushStatus;
  workerId: string | null;
  leaseExpiresAt: Date | null;
  leaseVersion: number;
  lastError: string | null;
  completedAt: Date | null;
  updatedAt?: Date;
}

export interface CreateBranchPushCheckpointInput {
  parentPushId: string;
  webhookDeliveryId: number;
  repositoryId: number;
  installationId: bigint;
  pushedBranch: string;
  beforeSha: string;
  afterSha: string;
}

export interface VerifiedPrReplacementCandidate {
  prNumber: number;
  prTitle: string;
  isPrivate: boolean;
  currentBaseSha: string;
  currentHeadSha: string;
}

export type ClaimBranchPushCheckpointOutcome =
  | { claimed: true; checkpoint: BranchPushCheckpointRecord }
  | {
      claimed: false;
      reason: 'not_found' | 'already_claimed' | 'already_terminal';
      checkpoint: BranchPushCheckpointRecord | null;
    };

export interface CommitBranchPushPageInput {
  checkpointId: number;
  parentPushId: string;
  workerId: string;
  expectedLeaseVersion: number;
  expectedPhase: BranchPushPhase;
  expectedReconciliationPass: number;
  deliveryId: string;
  installationIdStr: string;
  githubRepoIdStr: string;
  repositoryId: number;
  repositoryFullName: string;
  owner: string;
  repo: string;
  pushedBranch: string;
  beforeSha: string;
  afterSha: string;
  currentPage: number;
  hasMorePagesInPass: boolean;
  pagesProcessedThisJob: number;
  maxPagesPerJob: number;
  maxReconciliationPasses: number;
  leaseTtlMs?: number;
  discoveredOpenPrNumbers: ReadonlyArray<number>;
  eligibleCandidates: ReadonlyArray<VerifiedPrReplacementCandidate>;
  outboxRepo: Pick<OutboxRepository, 'hasActiveOrCompletedPrReviewRun'>;
  reviewRunRepo: Pick<ReviewRunRepository, 'supersedeDriftedRunsForPr'>;
  signal?: AbortSignal;
}

export type BranchPushCheckpointFailureTarget =
  { checkpointId: number; parentPushId?: never } | { parentPushId: string; checkpointId?: never };

export interface CommitBranchPushPageResult {
  checkpoint: BranchPushCheckpointRecord;
  newlyDiscoveredCount: number;
  childEventsInserted: number;
  duplicateChildSuppressed: number;
  continuationEmitted: boolean;
  nextContinuePayload: BranchPushContinueJobPayload | null;
}

const CHECKPOINT_SELECT = {
  id: true,
  parentPushId: true,
  webhookDeliveryId: true,
  repositoryId: true,
  installationId: true,
  pushedBranch: true,
  beforeSha: true,
  afterSha: true,
  phase: true,
  reconciliationPass: true,
  nextPage: true,
  pagesProcessed: true,
  prsDiscovered: true,
  prsEligible: true,
  newPrsInCurrentPass: true,
  childEventsInserted: true,
  duplicateChildSuppressed: true,
  rateLimitDelays: true,
  hasMore: true,
  status: true,
  workerId: true,
  leaseExpiresAt: true,
  leaseVersion: true,
  lastError: true,
  completedAt: true,
  updatedAt: true,
} as const;

const DEFAULT_CHECKPOINT_LEASE_TTL_MS = 60_000;
const MAX_CHECKPOINT_LEASE_TTL_MS = 86_400_000;

function toBoundedMicros(durationMs: number, fallbackMs = 1000): number {
  const clampedMs = Math.min(
    Math.max(1000, Math.trunc(Number.isFinite(durationMs) ? durationMs : fallbackMs)),
    MAX_CHECKPOINT_LEASE_TTL_MS,
  );
  return clampedMs * 1000;
}

function isSqlTruthy(value: unknown): boolean {
  return value === true || value === 1 || value === 1n || value === '1';
}

/**
 * Persistence helpers for logical `branch_push_checkpoints`, `(checkpointId, repositoryId, prNumber)`
 * discovery deduplication, monotonic database fencing (`workerId`, `leaseExpiresAt`, `leaseVersion`),
 * MySQL `UTC_TIMESTAMP(3)` authoritative lease evaluation, and atomic per-page transactional child
 * outbox & continuation updates.
 */
export class BranchPushRepository {
  public async findCheckpointByParentPushId(
    db: Pick<PrismaDbClient, 'branchPushCheckpoint'>,
    parentPushId: string,
  ): Promise<BranchPushCheckpointRecord | null> {
    return db.branchPushCheckpoint.findUnique({
      where: { parentPushId },
      select: CHECKPOINT_SELECT,
    });
  }

  public async createCheckpoint(
    db: Pick<PrismaDbClient, 'branchPushCheckpoint'>,
    input: CreateBranchPushCheckpointInput,
  ): Promise<BranchPushCheckpointRecord> {
    return db.branchPushCheckpoint.create({
      data: {
        parentPushId: input.parentPushId,
        webhookDeliveryId: input.webhookDeliveryId,
        repositoryId: input.repositoryId,
        installationId: input.installationId,
        pushedBranch: input.pushedBranch,
        beforeSha: input.beforeSha,
        afterSha: input.afterSha,
        phase: 'INITIAL',
        reconciliationPass: 0,
        nextPage: 1,
        hasMore: true,
        status: 'IN_PROGRESS',
        leaseVersion: 0,
      },
      select: CHECKPOINT_SELECT,
    });
  }

  /**
   * Atomically claims an unowned or MySQL-expired (`leaseExpiresAt <= UTC_TIMESTAMP(3)`)
   * `branch_push_checkpoints` row using MySQL `UTC_TIMESTAMP(3)` as the sole clock source,
   * bumping its monotonic `leaseVersion` fencing token so stale workers cannot mutate state later.
   */
  public async claimCheckpointLease(
    prisma: Pick<PrismaDbClient, 'branchPushCheckpoint' | '$executeRaw'> & {
      $transaction?: <T>(fn: (tx: Prisma.TransactionClient) => Promise<T>) => Promise<T>;
    },
    input: {
      parentPushId: string;
      workerId: string;
      leaseTtlMs: number;
    },
  ): Promise<ClaimBranchPushCheckpointOutcome> {
    const leaseDurationMicros = toBoundedMicros(input.leaseTtlMs, DEFAULT_CHECKPOINT_LEASE_TTL_MS);

    const runClaim = async (
      db: Pick<PrismaDbClient, 'branchPushCheckpoint' | '$executeRaw'>,
    ): Promise<ClaimBranchPushCheckpointOutcome> => {
      const existing = await this.findCheckpointByParentPushId(db, input.parentPushId);
      if (!existing) {
        return { claimed: false, reason: 'not_found', checkpoint: null };
      }

      if (existing.status === 'COMPLETED' || existing.status === 'FAILED_PERMANENT') {
        return { claimed: false, reason: 'already_terminal', checkpoint: existing };
      }

      const affected = await db.$executeRaw(Prisma.sql`
        UPDATE \`branch_push_checkpoints\`
        SET
          \`workerId\` = ${input.workerId},
          \`leaseExpiresAt\` = DATE_ADD(UTC_TIMESTAMP(3), INTERVAL ${leaseDurationMicros} MICROSECOND),
          \`leaseVersion\` = \`leaseVersion\` + 1,
          \`updatedAt\` = UTC_TIMESTAMP(3)
        WHERE \`id\` = ${existing.id}
          AND \`parentPushId\` = ${existing.parentPushId}
          AND \`leaseVersion\` = ${existing.leaseVersion}
          AND \`status\` IN ('IN_PROGRESS', 'FAILED_RETRYABLE')
          AND (\`leaseExpiresAt\` IS NULL OR \`leaseExpiresAt\` <= UTC_TIMESTAMP(3) OR \`workerId\` IS NULL)
      `);

      const current = await this.findCheckpointByParentPushId(db, input.parentPushId);
      if (!current) {
        return { claimed: false, reason: 'not_found', checkpoint: null };
      }

      if (affected === 1) {
        return { claimed: true, checkpoint: current };
      }

      if (current.status === 'COMPLETED' || current.status === 'FAILED_PERMANENT') {
        return { claimed: false, reason: 'already_terminal', checkpoint: current };
      }

      return { claimed: false, reason: 'already_claimed', checkpoint: current };
    };

    if (typeof prisma.$transaction === 'function') {
      const outcome = await prisma.$transaction((tx) => runClaim(tx));
      if (!outcome.claimed && outcome.reason === 'already_claimed') {
        const fresh = await this.findCheckpointByParentPushId(prisma, input.parentPushId);
        if (fresh) {
          if (fresh.status === 'COMPLETED' || fresh.status === 'FAILED_PERMANENT') {
            return { claimed: false, reason: 'already_terminal', checkpoint: fresh };
          }
          return { claimed: false, reason: 'already_claimed', checkpoint: fresh };
        }
      }
      return outcome;
    }

    return runClaim(prisma);
  }

  /**
   * Renews an active checkpoint lease ONLY while the exact worker and `leaseVersion` hold an
   * active MySQL lease (`leaseExpiresAt > UTC_TIMESTAMP(3)`).
   */
  public async renewCheckpointLease(
    db: Pick<PrismaDbClient, '$executeRaw'>,
    input: {
      checkpointId: number;
      workerId: string;
      leaseVersion: number;
      leaseTtlMs: number;
    },
  ): Promise<boolean> {
    const leaseDurationMicros = toBoundedMicros(input.leaseTtlMs, DEFAULT_CHECKPOINT_LEASE_TTL_MS);

    const affected = await db.$executeRaw(Prisma.sql`
      UPDATE \`branch_push_checkpoints\`
      SET
        \`leaseExpiresAt\` = DATE_ADD(UTC_TIMESTAMP(3), INTERVAL ${leaseDurationMicros} MICROSECOND),
        \`updatedAt\` = UTC_TIMESTAMP(3)
      WHERE \`id\` = ${input.checkpointId}
        AND \`workerId\` = ${input.workerId}
        AND \`leaseVersion\` = ${input.leaseVersion}
        AND \`status\` IN ('IN_PROGRESS', 'FAILED_RETRYABLE')
        AND \`leaseExpiresAt\` IS NOT NULL
        AND \`leaseExpiresAt\` > UTC_TIMESTAMP(3)
    `);

    return affected === 1;
  }

  /**
   * Releases worker ownership (`workerId`, `leaseExpiresAt`) conditionally without altering
   * `leaseVersion`. Only an active lease owner (`leaseExpiresAt > UTC_TIMESTAMP(3)`) may release.
   */
  public async releaseCheckpointLease(
    db: Pick<PrismaDbClient, '$executeRaw'>,
    input: {
      checkpointId: number;
      workerId: string;
      leaseVersion: number;
    },
  ): Promise<boolean> {
    const affected = await db.$executeRaw(Prisma.sql`
      UPDATE \`branch_push_checkpoints\`
      SET
        \`workerId\` = NULL,
        \`leaseExpiresAt\` = NULL,
        \`updatedAt\` = UTC_TIMESTAMP(3)
      WHERE \`id\` = ${input.checkpointId}
        AND \`workerId\` = ${input.workerId}
        AND \`leaseVersion\` = ${input.leaseVersion}
        AND \`status\` IN ('IN_PROGRESS', 'FAILED_RETRYABLE')
        AND \`leaseExpiresAt\` IS NOT NULL
        AND \`leaseExpiresAt\` > UTC_TIMESTAMP(3)
    `);

    return affected === 1;
  }

  /**
   * Records a sanitized rate-limit delay ONLY while the caller holds the active checkpoint lease
   * (`workerId`, `leaseVersion`, and `leaseExpiresAt > UTC_TIMESTAMP(3)`).
   */
  public async recordRateLimitDelay(
    db: Pick<PrismaDbClient, '$executeRaw'>,
    input: {
      parentPushId: string;
      workerId: string;
      leaseVersion: number;
      error: unknown;
    },
  ): Promise<boolean> {
    const sanitized = sanitizeErrorForPersistence(input.error, 500);
    const lastError = `${sanitized.code}: ${sanitized.message}`.slice(0, 500);

    const affected = await db.$executeRaw(Prisma.sql`
      UPDATE \`branch_push_checkpoints\`
      SET
        \`rateLimitDelays\` = \`rateLimitDelays\` + 1,
        \`lastError\` = ${lastError},
        \`updatedAt\` = UTC_TIMESTAMP(3)
      WHERE \`parentPushId\` = ${input.parentPushId}
        AND \`workerId\` = ${input.workerId}
        AND \`leaseVersion\` = ${input.leaseVersion}
        AND \`status\` IN ('IN_PROGRESS', 'FAILED_RETRYABLE')
        AND \`leaseExpiresAt\` IS NOT NULL
        AND \`leaseExpiresAt\` > UTC_TIMESTAMP(3)
    `);

    return affected === 1;
  }

  /**
   * Transitions a checkpoint to `FAILED_RETRYABLE` or `FAILED_PERMANENT` ONLY while the caller holds
   * an active MySQL lease (`workerId`, `leaseVersion`, and `leaseExpiresAt > UTC_TIMESTAMP(3)`).
   * Returns `false` if ownership was lost or the lease expired in MySQL, even before takeover.
   */
  public async markCheckpointFailed(
    db: Pick<PrismaDbClient, '$executeRaw'>,
    input: BranchPushCheckpointFailureTarget & {
      status: 'FAILED_RETRYABLE' | 'FAILED_PERMANENT';
      workerId: string;
      leaseVersion: number;
      error: unknown;
    },
  ): Promise<boolean> {
    const sanitized = sanitizeErrorForPersistence(input.error, 500);
    const lastError = `${sanitized.code}: ${sanitized.message}`.slice(0, 500);
    const targetCondition =
      input.checkpointId !== undefined
        ? Prisma.sql`\`id\` = ${input.checkpointId}`
        : Prisma.sql`\`parentPushId\` = ${input.parentPushId}`;

    const affected = await db.$executeRaw(Prisma.sql`
      UPDATE \`branch_push_checkpoints\`
      SET
        \`status\` = ${input.status},
        \`workerId\` = NULL,
        \`leaseExpiresAt\` = NULL,
        \`lastError\` = ${lastError},
        \`updatedAt\` = UTC_TIMESTAMP(3)
      WHERE ${targetCondition}
        AND \`workerId\` = ${input.workerId}
        AND \`leaseVersion\` = ${input.leaseVersion}
        AND \`status\` IN ('IN_PROGRESS', 'FAILED_RETRYABLE')
        AND \`leaseExpiresAt\` IS NOT NULL
        AND \`leaseExpiresAt\` > UTC_TIMESTAMP(3)
    `);

    return affected === 1;
  }

  /**
   * Executes ALL database mutations for a fetched branch-push PR page inside ONE ACID MySQL TX:
   * 1. Enforces AbortSignal before TX work and verifies checkpoint ID, workerId, leaseVersion,
   *    expected phase, expected reconciliationPass, expected nextPage, and active MySQL lease.
   * 2. Deduplicates discovered open PRs by `(checkpointId, repositoryId, prNumber)`.
   * 3. Supersedes genuinely drifted active ReviewRuns ONLY where `(baseSha, headSha)` changed.
   * 4. Inserts idempotent child `PR_REVIEW` and `BRANCH_PUSH_CONTINUE` outbox rows (never calling BullMQ).
   * 5. Executes an atomic conditional MySQL `UPDATE` verifying all fencing, cursor, and
   *    `leaseExpiresAt > UTC_TIMESTAMP(3)` predicates in InnoDB before checking AbortSignal one final
   *    time; any mismatch throws `StaleBranchPushCheckpointError` to roll back the entire TX cleanly.
   */
  public async commitPageProgressInTx(
    tx: PrismaDbClient,
    input: CommitBranchPushPageInput,
  ): Promise<CommitBranchPushPageResult> {
    // Abort check #1: before starting TX reads/writes
    input.signal?.throwIfAborted();

    const checkpoint = await this.findCheckpointByParentPushId(tx, input.parentPushId);
    if (!checkpoint || checkpoint.id !== input.checkpointId) {
      throw new StaleBranchPushCheckpointError(
        `Missing or mismatched BranchPushCheckpoint "${input.parentPushId}" during TX commit`,
      );
    }

    const leaseRows = await tx.$queryRaw<Array<{ leaseActive: number | bigint | boolean }>>(
      Prisma.sql`
        SELECT (\`leaseExpiresAt\` IS NOT NULL AND \`leaseExpiresAt\` > UTC_TIMESTAMP(3)) AS \`leaseActive\`
        FROM \`branch_push_checkpoints\`
        WHERE \`id\` = ${checkpoint.id}
        LIMIT 1
      `,
    );
    const hasValidLease =
      checkpoint.workerId === input.workerId &&
      checkpoint.leaseVersion === input.expectedLeaseVersion &&
      isSqlTruthy(leaseRows[0]?.leaseActive);
    const matchesExpectedCursor =
      checkpoint.phase === input.expectedPhase &&
      checkpoint.reconciliationPass === input.expectedReconciliationPass &&
      checkpoint.nextPage === input.currentPage &&
      (checkpoint.status === 'IN_PROGRESS' || checkpoint.status === 'FAILED_RETRYABLE');

    if (!hasValidLease || !matchesExpectedCursor) {
      throw new StaleBranchPushCheckpointError(
        `Stale checkpoint fence for "${input.parentPushId}": expected worker=${input.workerId} v=${String(input.expectedLeaseVersion)} (${input.expectedPhase}, ps=${String(input.expectedReconciliationPass)}, pg=${String(input.currentPage)}), observed worker=${checkpoint.workerId ?? 'null'} v=${String(checkpoint.leaseVersion)} (${checkpoint.phase}, ps=${String(checkpoint.reconciliationPass)}, pg=${String(checkpoint.nextPage)}, status=${checkpoint.status})`,
      );
    }

    // Abort check #2: immediately before applying database mutations inside TX
    input.signal?.throwIfAborted();

    const uniqueDiscoveredPrs: number[] = [...new Set(input.discoveredOpenPrNumbers)];
    let newlyDiscoveredCount = 0;
    if (uniqueDiscoveredPrs.length > 0) {
      const discoveredRes = await tx.branchPushDiscoveredPr.createMany({
        data: uniqueDiscoveredPrs.map((prNumber) => ({
          checkpointId: checkpoint.id,
          repositoryId: input.repositoryId,
          prNumber,
        })),
        skipDuplicates: true,
      });
      newlyDiscoveredCount = discoveredRes.count;
    }

    // Supersede only genuinely drifted non-terminal runs for each verified eligible PR.
    for (const candidate of input.eligibleCandidates) {
      await input.reviewRunRepo.supersedeDriftedRunsForPr(tx, {
        repositoryId: input.repositoryId,
        prNumber: candidate.prNumber,
        currentBaseSha: candidate.currentBaseSha,
        currentHeadSha: candidate.currentHeadSha,
      });
    }

    const pendingOutboxRows: Array<{
      webhookDeliveryId: null;
      parentPushId: string;
      eventType: 'PR_REVIEW';
      idempotencyKey: string;
      jobId: string;
      payloadJson: Prisma.InputJsonValue;
      status: 'PENDING';
    }> = [];
    let skippedActiveCount = 0;

    for (const candidate of input.eligibleCandidates) {
      const alreadyTracked = await input.outboxRepo.hasActiveOrCompletedPrReviewRun(tx, {
        repositoryId: input.repositoryId,
        prNumber: candidate.prNumber,
        baseSha: candidate.currentBaseSha,
        headSha: candidate.currentHeadSha,
      });
      if (alreadyTracked) {
        skippedActiveCount += 1;
        continue;
      }

      const jobId = buildPrReviewJobId({
        githubRepoId: input.githubRepoIdStr,
        prNumber: candidate.prNumber,
        expectedBaseSha: candidate.currentBaseSha,
        expectedHeadSha: candidate.currentHeadSha,
      });
      const idempotencyKey = buildChildPrReviewOutboxIdempotencyKey({
        parentPushId: input.parentPushId,
        githubRepoId: input.githubRepoIdStr,
        prNumber: candidate.prNumber,
        expectedBaseSha: candidate.currentBaseSha,
        expectedHeadSha: candidate.currentHeadSha,
      });
      const payload: PrReviewJobPayload = {
        eventType: 'PR_REVIEW',
        deliveryId: input.deliveryId,
        installationId: input.installationIdStr,
        githubRepoId: input.githubRepoIdStr,
        repositoryFullName: input.repositoryFullName,
        owner: input.owner,
        repo: input.repo,
        isPrivate: candidate.isPrivate,
        prNumber: candidate.prNumber,
        expectedBaseSha: candidate.currentBaseSha,
        expectedHeadSha: candidate.currentHeadSha,
        prTitle: candidate.prTitle,
        parentPushId: input.parentPushId,
      };

      pendingOutboxRows.push({
        webhookDeliveryId: null,
        parentPushId: input.parentPushId,
        eventType: 'PR_REVIEW',
        idempotencyKey,
        jobId,
        payloadJson: payload as unknown as Prisma.InputJsonValue,
        status: 'PENDING',
      });
    }

    let childEventsInserted = 0;
    let duplicateOutboxSuppressed = skippedActiveCount;
    if (pendingOutboxRows.length > 0) {
      const insertRes = await tx.reviewOutbox.createMany({
        data: pendingOutboxRows,
        skipDuplicates: true,
      });
      childEventsInserted = insertRes.count;
      duplicateOutboxSuppressed += pendingOutboxRows.length - insertRes.count;
    }

    const totalNewInPass = checkpoint.newPrsInCurrentPass + newlyDiscoveredCount;
    let nextPhase: BranchPushPhase = checkpoint.phase;
    let nextReconciliationPass = checkpoint.reconciliationPass;
    let nextNextPage = input.currentPage + 1;
    let nextHasMore = true;
    let nextStatus: BranchPushStatus = 'IN_PROGRESS';
    let nextNewPrsInPass = totalNewInPass;
    let nextLastError: string | null = null;
    let nextContinuePayload: BranchPushContinueJobPayload | null = null;

    if (input.hasMorePagesInPass) {
      if (input.pagesProcessedThisJob >= input.maxPagesPerJob) {
        nextContinuePayload = {
          eventType: 'BRANCH_PUSH_CONTINUE',
          parentPushId: input.parentPushId,
          installationId: input.installationIdStr,
          githubRepoId: input.githubRepoIdStr,
          repositoryFullName: input.repositoryFullName,
          owner: input.owner,
          repo: input.repo,
          pushedBranch: input.pushedBranch,
          beforeSha: input.beforeSha,
          afterSha: input.afterSha,
          reconciliationPass: checkpoint.reconciliationPass,
          nextPage: input.currentPage + 1,
        };
      }
    } else if (checkpoint.phase === 'INITIAL') {
      // Transition from completed initial enumeration to reconciliation pass 1 from page 1.
      nextPhase = 'RECONCILIATION';
      nextReconciliationPass = 1;
      nextNextPage = 1;
      nextNewPrsInPass = 0;
      nextHasMore = true;
      nextStatus = 'IN_PROGRESS';
      nextContinuePayload = {
        eventType: 'BRANCH_PUSH_CONTINUE',
        parentPushId: input.parentPushId,
        installationId: input.installationIdStr,
        githubRepoId: input.githubRepoIdStr,
        repositoryFullName: input.repositoryFullName,
        owner: input.owner,
        repo: input.repo,
        pushedBranch: input.pushedBranch,
        beforeSha: input.beforeSha,
        afterSha: input.afterSha,
        reconciliationPass: 1,
        nextPage: 1,
      };
    } else if (totalNewInPass === 0) {
      // Complete ONLY after an entire reconciliation pass discovered zero new open PRs.
      nextHasMore = false;
      nextStatus = 'COMPLETED';
      nextNextPage = input.currentPage;
    } else if (checkpoint.reconciliationPass < input.maxReconciliationPasses) {
      // New PRs discovered during pass -> schedule another full reconciliation pass from page 1.
      nextPhase = 'RECONCILIATION';
      nextReconciliationPass = checkpoint.reconciliationPass + 1;
      nextNextPage = 1;
      nextNewPrsInPass = 0;
      nextHasMore = true;
      nextStatus = 'IN_PROGRESS';
      nextContinuePayload = {
        eventType: 'BRANCH_PUSH_CONTINUE',
        parentPushId: input.parentPushId,
        installationId: input.installationIdStr,
        githubRepoId: input.githubRepoIdStr,
        repositoryFullName: input.repositoryFullName,
        owner: input.owner,
        repo: input.repo,
        pushedBranch: input.pushedBranch,
        beforeSha: input.beforeSha,
        afterSha: input.afterSha,
        reconciliationPass: nextReconciliationPass,
        nextPage: 1,
      };
    } else {
      // Reconciliation ceiling hit while missing work was still discovered -> fail retryably
      // without erasing discovery history, preserving the current reconciliation pass and
      // rewinding nextPage=1 / newPrsInCurrentPass=0 so a subsequent retry can converge cleanly.
      nextPhase = 'RECONCILIATION';
      nextReconciliationPass = checkpoint.reconciliationPass;
      nextHasMore = true;
      nextStatus = 'FAILED_RETRYABLE';
      nextNextPage = 1;
      nextNewPrsInPass = 0;
      nextLastError =
        'RECONCILIATION_PASS_LIMIT_REACHED: Missing open PRs still discovered at max reconciliation pass ceiling';
    }

    let continuationEmitted = false;
    if (nextContinuePayload) {
      const baseContinueIdempotencyKey = buildBranchPushContinueOutboxIdempotencyKey({
        parentPushId: input.parentPushId,
        reconciliationPass: nextContinuePayload.reconciliationPass,
        nextPage: nextContinuePayload.nextPage,
      });
      const existingContinuation = await tx.reviewOutbox.findFirst({
        where: { idempotencyKey: baseContinueIdempotencyKey },
        select: { id: true, status: true },
      });

      if (existingContinuation?.status === 'PENDING') {
        continuationEmitted = false;
      } else {
        const recoverySequence = existingContinuation
          ? checkpoint.pagesProcessed + checkpoint.leaseVersion + 1
          : undefined;
        const continueJobId = buildBranchPushContinueJobId({
          githubRepoId: input.githubRepoIdStr,
          parentPushId: input.parentPushId,
          reconciliationPass: nextContinuePayload.reconciliationPass,
          nextPage: nextContinuePayload.nextPage,
          ...(recoverySequence !== undefined ? { sequence: recoverySequence } : {}),
        });
        const continueIdempotencyKey = buildBranchPushContinueOutboxIdempotencyKey({
          parentPushId: input.parentPushId,
          reconciliationPass: nextContinuePayload.reconciliationPass,
          nextPage: nextContinuePayload.nextPage,
          ...(recoverySequence !== undefined ? { sequence: recoverySequence } : {}),
        });
        const contRes = await tx.reviewOutbox.createMany({
          data: [
            {
              webhookDeliveryId: null,
              parentPushId: input.parentPushId,
              eventType: 'BRANCH_PUSH_CONTINUE',
              idempotencyKey: continueIdempotencyKey,
              jobId: continueJobId,
              payloadJson: nextContinuePayload as unknown as Prisma.InputJsonValue,
              status: 'PENDING',
            },
          ],
          skipDuplicates: true,
        });
        continuationEmitted = contRes.count === 1;
      }
    }

    // Release worker ownership when handing off to a new continuation job or leaving IN_PROGRESS.
    // Never decrease or reset `leaseVersion`.
    const shouldReleaseLeaseOnCommit =
      nextStatus === 'COMPLETED' ||
      nextStatus === 'FAILED_RETRYABLE' ||
      nextContinuePayload !== null;
    const leaseDurationMicros = toBoundedMicros(
      input.leaseTtlMs ?? DEFAULT_CHECKPOINT_LEASE_TTL_MS,
      DEFAULT_CHECKPOINT_LEASE_TTL_MS,
    );
    const nextWorkerId = shouldReleaseLeaseOnCommit ? null : input.workerId;
    const isCompleted = nextStatus === 'COMPLETED';

    // Authoritative MySQL current-read X-lock verification across all fencing, cursor & clock predicates:
    const affected = await tx.$executeRaw(Prisma.sql`
      UPDATE \`branch_push_checkpoints\`
      SET
        \`phase\` = ${nextPhase},
        \`reconciliationPass\` = ${nextReconciliationPass},
        \`nextPage\` = ${nextNextPage},
        \`pagesProcessed\` = \`pagesProcessed\` + 1,
        \`prsDiscovered\` = \`prsDiscovered\` + ${newlyDiscoveredCount},
        \`prsEligible\` = \`prsEligible\` + ${input.eligibleCandidates.length},
        \`newPrsInCurrentPass\` = ${nextNewPrsInPass},
        \`childEventsInserted\` = \`childEventsInserted\` + ${childEventsInserted},
        \`duplicateChildSuppressed\` = \`duplicateChildSuppressed\` + ${duplicateOutboxSuppressed},
        \`hasMore\` = ${nextHasMore},
        \`status\` = ${nextStatus},
        \`workerId\` = ${nextWorkerId},
        \`leaseExpiresAt\` = ${
          shouldReleaseLeaseOnCommit
            ? Prisma.sql`NULL`
            : Prisma.sql`DATE_ADD(UTC_TIMESTAMP(3), INTERVAL ${leaseDurationMicros} MICROSECOND)`
        },
        \`lastError\` = ${nextLastError},
        \`completedAt\` = ${isCompleted ? Prisma.sql`UTC_TIMESTAMP(3)` : Prisma.sql`NULL`},
        \`updatedAt\` = UTC_TIMESTAMP(3)
      WHERE \`id\` = ${checkpoint.id}
        AND \`workerId\` = ${input.workerId}
        AND \`leaseVersion\` = ${input.expectedLeaseVersion}
        AND \`phase\` = ${input.expectedPhase}
        AND \`reconciliationPass\` = ${input.expectedReconciliationPass}
        AND \`nextPage\` = ${input.currentPage}
        AND \`status\` IN ('IN_PROGRESS', 'FAILED_RETRYABLE')
        AND \`leaseExpiresAt\` IS NOT NULL
        AND \`leaseExpiresAt\` > UTC_TIMESTAMP(3)
    `);

    if (affected !== 1) {
      throw new StaleBranchPushCheckpointError(
        `Fenced conditional update failed for BranchPushCheckpoint ${String(checkpoint.id)} (worker=${input.workerId}, v=${String(input.expectedLeaseVersion)}); rolling back TX`,
      );
    }

    // Abort check #3: immediately before TX callback returns so late abort rolls back the entire TX
    input.signal?.throwIfAborted();

    const updatedCheckpoint = await this.findCheckpointByParentPushId(tx, input.parentPushId);
    if (!updatedCheckpoint) {
      throw new StaleBranchPushCheckpointError(
        `Missing updated BranchPushCheckpoint ${input.parentPushId} inside TX`,
      );
    }

    return {
      checkpoint: updatedCheckpoint,
      newlyDiscoveredCount,
      childEventsInserted,
      duplicateChildSuppressed: duplicateOutboxSuppressed,
      continuationEmitted,
      nextContinuePayload,
    };
  }

  /**
   * Re-drives an abandoned/exhausted `FAILED_RETRYABLE` or stale `IN_PROGRESS` checkpoint through
   * the existing durable `review_outbox` while respecting active DB leases, atomically bumping
   * `leaseVersion` to fence any zombie worker, suppressing duplicate `PENDING` recovery rows,
   * and preserving checkpoint identity, existing pass, discovery history, and remaining pages.
   */
  public async scheduleRetryRecoveryInTx(
    tx: PrismaDbClient,
    input: {
      parentPushId: string;
      deliveryId: string;
      installationIdStr: string;
      githubRepoIdStr: string;
      repositoryFullName: string;
      owner: string;
      repo: string;
      staleAfterMs?: number;
    },
  ): Promise<{ scheduled: boolean; checkpoint: BranchPushCheckpointRecord | null }> {
    const checkpoint = await this.findCheckpointByParentPushId(tx, input.parentPushId);
    if (!checkpoint || !checkpoint.hasMore) {
      return { scheduled: false, checkpoint };
    }

    if (checkpoint.status !== 'FAILED_RETRYABLE' && checkpoint.status !== 'IN_PROGRESS') {
      return { scheduled: false, checkpoint };
    }

    const existingPending = await tx.reviewOutbox.findFirst({
      where: {
        parentPushId: checkpoint.parentPushId,
        status: 'PENDING',
        eventType: { in: ['BRANCH_PUSH', 'BRANCH_PUSH_CONTINUE'] },
      },
      select: { id: true },
    });
    if (existingPending) {
      return { scheduled: false, checkpoint };
    }

    const staleCondition =
      input.staleAfterMs !== undefined
        ? Prisma.sql`AND \`updatedAt\` <= DATE_SUB(UTC_TIMESTAMP(3), INTERVAL ${toBoundedMicros(input.staleAfterMs)} MICROSECOND)`
        : Prisma.empty;

    const affected = await tx.$executeRaw(Prisma.sql`
      UPDATE \`branch_push_checkpoints\`
      SET
        \`status\` = 'IN_PROGRESS',
        \`workerId\` = NULL,
        \`leaseExpiresAt\` = NULL,
        \`leaseVersion\` = \`leaseVersion\` + 1,
        \`lastError\` = NULL,
        \`updatedAt\` = UTC_TIMESTAMP(3)
      WHERE \`id\` = ${checkpoint.id}
        AND \`leaseVersion\` = ${checkpoint.leaseVersion}
        AND \`status\` = ${checkpoint.status}
        AND \`hasMore\` = true
        AND (\`leaseExpiresAt\` IS NULL OR \`leaseExpiresAt\` <= UTC_TIMESTAMP(3) OR \`workerId\` IS NULL)
        ${staleCondition}
    `);
    if (affected !== 1) {
      return { scheduled: false, checkpoint };
    }

    const updatedCheckpoint = await this.findCheckpointByParentPushId(tx, input.parentPushId);
    const nextLeaseVersion = checkpoint.leaseVersion + 1;
    const recoverySequence = checkpoint.pagesProcessed + nextLeaseVersion;
    const resolvedInstallationIdStr =
      input.installationIdStr.trim().length > 0
        ? input.installationIdStr.trim()
        : bigIntToDecimalString(checkpoint.installationId);

    if (checkpoint.reconciliationPass === 0 && checkpoint.nextPage <= 1) {
      const payload: BranchPushJobPayload = {
        eventType: 'BRANCH_PUSH',
        parentPushId: checkpoint.parentPushId,
        deliveryId: input.deliveryId,
        installationId: resolvedInstallationIdStr,
        githubRepoId: input.githubRepoIdStr,
        repositoryFullName: input.repositoryFullName,
        owner: input.owner,
        repo: input.repo,
        pushedBranch: checkpoint.pushedBranch,
        beforeSha: checkpoint.beforeSha,
        afterSha: checkpoint.afterSha,
      };
      await tx.reviewOutbox.createMany({
        data: [
          {
            webhookDeliveryId: null,
            parentPushId: checkpoint.parentPushId,
            eventType: 'BRANCH_PUSH',
            idempotencyKey: buildBranchPushOutboxIdempotencyKey(
              checkpoint.parentPushId,
              recoverySequence,
            ),
            jobId: buildBranchPushJobId({
              githubRepoId: input.githubRepoIdStr,
              pushedBranch: checkpoint.pushedBranch,
              beforeSha: checkpoint.beforeSha,
              afterSha: checkpoint.afterSha,
              sequence: recoverySequence,
            }),
            payloadJson: payload as unknown as Prisma.InputJsonValue,
            status: 'PENDING',
          },
        ],
        skipDuplicates: true,
      });
    } else {
      const nextPage =
        checkpoint.reconciliationPass === 0
          ? Math.max(2, checkpoint.nextPage)
          : Math.max(1, checkpoint.nextPage);
      const payload: BranchPushContinueJobPayload = {
        eventType: 'BRANCH_PUSH_CONTINUE',
        parentPushId: checkpoint.parentPushId,
        installationId: resolvedInstallationIdStr,
        githubRepoId: input.githubRepoIdStr,
        repositoryFullName: input.repositoryFullName,
        owner: input.owner,
        repo: input.repo,
        pushedBranch: checkpoint.pushedBranch,
        beforeSha: checkpoint.beforeSha,
        afterSha: checkpoint.afterSha,
        reconciliationPass: checkpoint.reconciliationPass,
        nextPage,
      };
      await tx.reviewOutbox.createMany({
        data: [
          {
            webhookDeliveryId: null,
            parentPushId: checkpoint.parentPushId,
            eventType: 'BRANCH_PUSH_CONTINUE',
            idempotencyKey: buildBranchPushContinueOutboxIdempotencyKey({
              parentPushId: checkpoint.parentPushId,
              reconciliationPass: checkpoint.reconciliationPass,
              nextPage,
              sequence: recoverySequence,
            }),
            jobId: buildBranchPushContinueJobId({
              githubRepoId: input.githubRepoIdStr,
              parentPushId: checkpoint.parentPushId,
              reconciliationPass: checkpoint.reconciliationPass,
              nextPage,
              sequence: recoverySequence,
            }),
            payloadJson: payload as unknown as Prisma.InputJsonValue,
            status: 'PENDING',
          },
        ],
        skipDuplicates: true,
      });
    }

    return { scheduled: true, checkpoint: updatedCheckpoint };
  }
}
