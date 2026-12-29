import type { PrismaClient } from '@prisma/client';
import type { Logger } from 'pino';
import {
  StaleBranchPushCheckpointError,
  type BranchPushCheckpointRecord,
  type BranchPushRepository,
  type CommitBranchPushPageResult,
  type VerifiedPrReplacementCandidate,
} from '../../database/repositories/branch-push.repository.js';
import type { OutboxRepository } from '../../database/repositories/outbox.repository.js';
import type { ReviewRunRepository } from '../../database/repositories/review-run.repository.js';
import type { InstallationConcurrencyLimiter } from '../../queue/installation-limiter.js';
import type {
  BranchPushContinueJobPayload,
  BranchPushFanoutMetrics,
  BranchPushJobPayload,
} from '../../types/review.types.js';
import {
  AppError,
  ConfigurationError,
  NonRetryableError,
  RetryableError,
} from '../../utils/errors.js';
import { GitHubRateLimitError } from '../github/github-app.client.js';
import type { PrFetcher } from '../github/pr-fetcher.js';

const DEFAULT_CHECKPOINT_LEASE_TTL_MS = 60_000;

export interface BranchPushHandlerDependencies {
  prisma: PrismaClient;
  branchPushRepo: BranchPushRepository;
  outboxRepo: Pick<OutboxRepository, 'hasActiveOrCompletedPrReviewRun'>;
  reviewRunRepo: Pick<ReviewRunRepository, 'supersedeDriftedRunsForPr'>;
  prFetcher: Pick<PrFetcher, 'listBranchPullRequestsPage' | 'fetchPrMetadata'>;
  /**
   * Mandatory installation-scoped concurrency limiter. Omission is forbidden so no production
   * or test path can bypass installation concurrency governance.
   */
  installationLimiter: Pick<InstallationConcurrencyLimiter, 'withInstallationPermit'>;
  workerId: string;
  checkpointLeaseTtlMs?: number;
  pageSize: number;
  maxPagesPerJob: number;
  maxReconciliationPasses: number;
  reviewDraftPrs: boolean;
  logger: Logger;
}

export interface BranchPushExecutionResult {
  status: 'progressed' | 'completed' | 'already_completed' | 'stale_continuation';
  checkpoint: BranchPushCheckpointRecord;
  metrics: BranchPushFanoutMetrics;
}

function buildMetricsFromCheckpoint(
  checkpoint: BranchPushCheckpointRecord,
  continuationEventsPending: number,
): BranchPushFanoutMetrics {
  return {
    prsDiscovered: checkpoint.prsDiscovered,
    prsEligible: checkpoint.prsEligible,
    childOutboxEventsInserted: checkpoint.childEventsInserted,
    duplicateChildEventsSuppressed: checkpoint.duplicateChildSuppressed,
    pagesProcessed: checkpoint.pagesProcessed,
    pagesRemaining: checkpoint.hasMore ? 1 : 0,
    continuationEventsPending,
    rateLimitDelays: checkpoint.rateLimitDelays,
  };
}

/**
 * Bounded, paginated base-branch push fan-out handler (`BRANCH_PUSH` & `BRANCH_PUSH_CONTINUE`).
 * Enforces mandatory Redis installation concurrency limits AND authoritative MySQL monotonic
 * checkpoint leasing/fencing (`workerId`, `leaseExpiresAt`, `leaseVersion`), never calls BullMQ
 * directly for child jobs, and never calls GitHub or Redis inside a MySQL transaction.
 */
export class BranchPushHandler {
  private readonly deps: BranchPushHandlerDependencies;
  private readonly leaseTtlMs: number;

  constructor(deps: BranchPushHandlerDependencies) {
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- Runtime guard for untyped callers
    if (!deps.installationLimiter) {
      throw new ConfigurationError(
        'BranchPushHandler requires an installationLimiter; unguarded execution is forbidden',
      );
    }
    if (deps.workerId.trim().length === 0) {
      throw new ConfigurationError('BranchPushHandler requires a non-empty workerId');
    }

    this.deps = deps;
    this.leaseTtlMs = Math.max(
      5000,
      Math.trunc(deps.checkpointLeaseTtlMs ?? DEFAULT_CHECKPOINT_LEASE_TTL_MS),
    );
  }

  public async handle(
    payload: BranchPushJobPayload | BranchPushContinueJobPayload,
    context?: { signal?: AbortSignal; jobId?: string; attemptsMade?: number },
  ): Promise<BranchPushExecutionResult> {
    const runWithLock = async (lockSignal: AbortSignal): Promise<BranchPushExecutionResult> => {
      const effectiveSignal = context?.signal
        ? AbortSignal.any([context.signal, lockSignal])
        : lockSignal;
      return this.executeBoundedPages(payload, context, effectiveSignal);
    };

    return this.deps.installationLimiter.withInstallationPermit(
      payload.installationId,
      runWithLock,
    );
  }

  private async executeBoundedPages(
    payload: BranchPushJobPayload | BranchPushContinueJobPayload,
    context?: { jobId?: string; attemptsMade?: number },
    signal?: AbortSignal,
  ): Promise<BranchPushExecutionResult> {
    signal?.throwIfAborted();
    const correlationId =
      payload.eventType === 'BRANCH_PUSH' ? payload.deliveryId : payload.parentPushId;

    const preRead = await this.deps.branchPushRepo.findCheckpointByParentPushId(
      this.deps.prisma,
      payload.parentPushId,
    );

    if (!preRead) {
      throw new NonRetryableError(
        `Missing BranchPushCheckpoint for parentPushId "${payload.parentPushId}"`,
        'MISSING_BRANCH_PUSH_CHECKPOINT',
      );
    }

    if (preRead.installationId !== BigInt(payload.installationId)) {
      throw new NonRetryableError(
        `Branch-push job installationId "${payload.installationId}" does not match checkpoint owner installation`,
        'INSTALLATION_REPO_MISMATCH',
        403,
      );
    }

    if (preRead.status === 'COMPLETED' || preRead.status === 'FAILED_PERMANENT') {
      return {
        status: 'already_completed',
        checkpoint: preRead,
        metrics: buildMetricsFromCheckpoint(preRead, 0),
      };
    }

    const maxPagesThisJob = Math.max(1, Math.trunc(this.deps.maxPagesPerJob));

    if (payload.eventType === 'BRANCH_PUSH_CONTINUE') {
      const samePassBatchConsumed =
        preRead.status === 'IN_PROGRESS' &&
        payload.reconciliationPass === preRead.reconciliationPass &&
        payload.nextPage + maxPagesThisJob <= preRead.nextPage;
      if (payload.reconciliationPass < preRead.reconciliationPass || samePassBatchConsumed) {
        return {
          status: 'stale_continuation',
          checkpoint: preRead,
          metrics: buildMetricsFromCheckpoint(preRead, preRead.hasMore ? 1 : 0),
        };
      }
    }

    // Acquire authoritative MySQL checkpoint lease & monotonic leaseVersion fencing token.
    const claim = await this.deps.branchPushRepo.claimCheckpointLease(this.deps.prisma, {
      parentPushId: payload.parentPushId,
      workerId: this.deps.workerId,
      leaseTtlMs: this.leaseTtlMs,
    });

    if (!claim.claimed) {
      if (claim.reason === 'not_found' || !claim.checkpoint) {
        throw new NonRetryableError(
          `Missing BranchPushCheckpoint for parentPushId "${payload.parentPushId}"`,
          'MISSING_BRANCH_PUSH_CHECKPOINT',
        );
      }
      if (claim.reason === 'already_terminal') {
        return {
          status: 'already_completed',
          checkpoint: claim.checkpoint,
          metrics: buildMetricsFromCheckpoint(claim.checkpoint, 0),
        };
      }
      throw new RetryableError(
        `BranchPushCheckpoint "${payload.parentPushId}" is currently leased by worker "${claim.checkpoint.workerId ?? 'unknown'}"`,
        'CHECKPOINT_LEASE_HELD',
      );
    }

    let checkpoint: BranchPushCheckpointRecord = claim.checkpoint;
    const claimedLeaseVersion = checkpoint.leaseVersion;
    let leaseReleasedInCommit = false;

    try {
      // Re-check continuation staleness after claiming atomic DB state
      if (payload.eventType === 'BRANCH_PUSH_CONTINUE') {
        const samePassBatchConsumed =
          checkpoint.status === 'IN_PROGRESS' &&
          payload.reconciliationPass === checkpoint.reconciliationPass &&
          payload.nextPage + maxPagesThisJob <= checkpoint.nextPage;
        if (payload.reconciliationPass < checkpoint.reconciliationPass || samePassBatchConsumed) {
          return {
            status: 'stale_continuation',
            checkpoint,
            metrics: buildMetricsFromCheckpoint(checkpoint, checkpoint.hasMore ? 1 : 0),
          };
        }
      }

      const [repositoryRecord, rootDelivery] = await Promise.all([
        this.deps.prisma.repository.findUnique({
          where: { id: checkpoint.repositoryId },
          select: { isPrivate: true },
        }),
        this.deps.prisma.webhookDelivery.findUnique({
          where: { id: checkpoint.webhookDeliveryId },
          select: { deliveryId: true },
        }),
      ]);

      const isRepoPrivate = repositoryRecord?.isPrivate ?? true;
      const deliveryIdForChild = rootDelivery?.deliveryId ?? payload.parentPushId;
      const pageSize = Math.min(100, Math.max(1, Math.trunc(this.deps.pageSize)));
      let pagesProcessedThisJob = 0;
      let continuationPending = 0;

      while (
        pagesProcessedThisJob < maxPagesThisJob &&
        (checkpoint.status === 'IN_PROGRESS' || checkpoint.status === 'FAILED_RETRYABLE')
      ) {
        signal?.throwIfAborted();

        const activeCheckpoint = checkpoint;
        const currentPage = activeCheckpoint.nextPage;
        const listed = await this.fetchPullsPageSafe(
          payload,
          activeCheckpoint.pushedBranch,
          pageSize,
          currentPage,
          claimedLeaseVersion,
          signal,
        );
        const candidateList = listed.items.filter(
          (item) =>
            item.state === 'open' &&
            item.baseBranch === activeCheckpoint.pushedBranch &&
            (this.deps.reviewDraftPrs || !item.draft),
        );

        // Verify current live PR state and exact (baseSha, headSha) outside any DB transaction.
        const discoveredOpenPrNumbers: number[] = [];
        const eligibleCandidates: VerifiedPrReplacementCandidate[] = [];

        for (const item of candidateList) {
          signal?.throwIfAborted();

          // Refresh checkpoint lease during multi-PR GitHub metadata fetches and fail closed if lost.
          const renewed = await this.deps.branchPushRepo.renewCheckpointLease(this.deps.prisma, {
            checkpointId: activeCheckpoint.id,
            workerId: this.deps.workerId,
            leaseVersion: claimedLeaseVersion,
            leaseTtlMs: this.leaseTtlMs,
          });
          if (!renewed) {
            throw new StaleBranchPushCheckpointError(
              `Lost checkpoint lease on "${activeCheckpoint.parentPushId}" (v=${String(claimedLeaseVersion)}) during PR verification`,
            );
          }

          const livePr = await this.fetchLivePrSafe(
            payload,
            item.prNumber,
            claimedLeaseVersion,
            signal,
          );
          if (
            livePr.state !== 'open' ||
            livePr.baseBranch !== activeCheckpoint.pushedBranch ||
            (livePr.draft && !this.deps.reviewDraftPrs)
          ) {
            continue;
          }

          discoveredOpenPrNumbers.push(livePr.prNumber);
          eligibleCandidates.push({
            prNumber: livePr.prNumber,
            prTitle: livePr.title,
            isPrivate: isRepoPrivate,
            currentBaseSha: livePr.baseSha,
            currentHeadSha: livePr.headSha,
          });
        }

        // Check abort BEFORE starting the MySQL commit transaction
        signal?.throwIfAborted();

        pagesProcessedThisJob += 1;

        const txResult: CommitBranchPushPageResult = await this.deps.prisma.$transaction((tx) =>
          this.deps.branchPushRepo.commitPageProgressInTx(tx, {
            checkpointId: activeCheckpoint.id,
            parentPushId: activeCheckpoint.parentPushId,
            workerId: this.deps.workerId,
            expectedLeaseVersion: claimedLeaseVersion,
            expectedPhase: activeCheckpoint.phase,
            expectedReconciliationPass: activeCheckpoint.reconciliationPass,
            deliveryId: deliveryIdForChild,
            installationIdStr: payload.installationId,
            githubRepoIdStr: payload.githubRepoId,
            repositoryId: activeCheckpoint.repositoryId,
            repositoryFullName: payload.repositoryFullName,
            owner: payload.owner,
            repo: payload.repo,
            pushedBranch: activeCheckpoint.pushedBranch,
            beforeSha: activeCheckpoint.beforeSha,
            afterSha: activeCheckpoint.afterSha,
            currentPage,
            hasMorePagesInPass: listed.hasMore,
            pagesProcessedThisJob,
            maxPagesPerJob: maxPagesThisJob,
            maxReconciliationPasses: this.deps.maxReconciliationPasses,
            leaseTtlMs: this.leaseTtlMs,
            discoveredOpenPrNumbers,
            eligibleCandidates,
            outboxRepo: this.deps.outboxRepo,
            reviewRunRepo: this.deps.reviewRunRepo,
            ...(signal !== undefined ? { signal } : {}),
          }),
        );

        checkpoint = txResult.checkpoint;
        continuationPending = txResult.nextContinuePayload ? 1 : 0;
        leaseReleasedInCommit = checkpoint.workerId === null;

        if (checkpoint.status === 'FAILED_RETRYABLE') {
          throw new RetryableError(
            checkpoint.lastError ?? 'Branch-push reconciliation pass ceiling exceeded',
            'BRANCH_PUSH_RECONCILIATION_LIMIT',
          );
        }

        if (txResult.nextContinuePayload !== null || checkpoint.status === 'COMPLETED') {
          break;
        }
      }

      const metrics = buildMetricsFromCheckpoint(checkpoint, continuationPending);
      this.deps.logger.info(
        {
          correlationId,
          parentPushId: checkpoint.parentPushId,
          installationId: payload.installationId,
          githubRepoId: payload.githubRepoId,
          pushedBranch: checkpoint.pushedBranch,
          workerId: this.deps.workerId,
          leaseVersion: claimedLeaseVersion,
          ...(context?.jobId !== undefined ? { jobId: context.jobId } : {}),
          ...(context?.attemptsMade !== undefined ? { attemptsMade: context.attemptsMade } : {}),
          phase: checkpoint.phase,
          reconciliationPass: checkpoint.reconciliationPass,
          status: checkpoint.status,
          ...metrics,
        },
        'Processed bounded branch-push fan-out page batch',
      );

      return {
        status: checkpoint.status === 'COMPLETED' ? 'completed' : 'progressed',
        checkpoint,
        metrics,
      };
    } finally {
      if (!leaseReleasedInCommit) {
        try {
          await this.deps.branchPushRepo.releaseCheckpointLease(this.deps.prisma, {
            checkpointId: checkpoint.id,
            workerId: this.deps.workerId,
            leaseVersion: claimedLeaseVersion,
          });
        } catch {
          // Best-effort lease cleanup; bounded TTL still protects against orphaned leases
        }
      }
    }
  }

  private async fetchPullsPageSafe(
    payload: BranchPushJobPayload | BranchPushContinueJobPayload,
    pushedBranch: string,
    pageSize: number,
    page: number,
    leaseVersion: number,
    signal?: AbortSignal,
  ) {
    try {
      return await this.deps.prFetcher.listBranchPullRequestsPage({
        installationId: payload.installationId,
        owner: payload.owner,
        repo: payload.repo,
        pushedBranch,
        pageSize,
        page,
        ...(signal ? { signal } : {}),
      });
    } catch (err) {
      return await this.handleFetchFailure(payload.parentPushId, leaseVersion, err);
    }
  }

  private async fetchLivePrSafe(
    payload: BranchPushJobPayload | BranchPushContinueJobPayload,
    prNumber: number,
    leaseVersion: number,
    signal?: AbortSignal,
  ) {
    try {
      return await this.deps.prFetcher.fetchPrMetadata({
        installationId: payload.installationId,
        owner: payload.owner,
        repo: payload.repo,
        prNumber,
        githubRepoId: payload.githubRepoId,
        ...(signal ? { signal } : {}),
      });
    } catch (err) {
      return await this.handleFetchFailure(payload.parentPushId, leaseVersion, err);
    }
  }

  private async handleFetchFailure(
    parentPushId: string,
    leaseVersion: number,
    err: unknown,
  ): Promise<never> {
    if (err instanceof GitHubRateLimitError) {
      const recorded = await this.deps.branchPushRepo.recordRateLimitDelay(this.deps.prisma, {
        parentPushId,
        workerId: this.deps.workerId,
        leaseVersion,
        error: err,
      });
      if (!recorded) {
        this.deps.logger.warn(
          {
            parentPushId,
            workerId: this.deps.workerId,
            leaseVersion,
          },
          'Rejected rate-limit checkpoint update because worker lease ownership or expiry was lost',
        );
        throw new StaleBranchPushCheckpointError(
          `Lost checkpoint lease on "${parentPushId}" (v=${String(leaseVersion)}) while recording rate-limit delay`,
        );
      }
      throw err;
    }

    if (err instanceof AppError && !err.isRetryable) {
      const marked = await this.deps.branchPushRepo.markCheckpointFailed(this.deps.prisma, {
        parentPushId,
        status: 'FAILED_PERMANENT',
        workerId: this.deps.workerId,
        leaseVersion,
        error: err,
      });
      if (!marked) {
        this.deps.logger.warn(
          {
            parentPushId,
            workerId: this.deps.workerId,
            leaseVersion,
            errorCode: err.code,
          },
          'Rejected permanent failure transition because worker lease ownership or expiry was lost',
        );
        throw new StaleBranchPushCheckpointError(
          `Lost checkpoint lease on "${parentPushId}" (v=${String(leaseVersion)}) before marking FAILED_PERMANENT`,
        );
      }
    }

    throw err;
  }
}
