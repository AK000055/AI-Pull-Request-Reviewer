import { Prisma, type OutboxEventType, type PrismaClient } from '@prisma/client';
import type { Logger } from 'pino';
import { normalizeSupportedEventTypes } from '../../config/supported-events.js';
import type { BranchPushRepository } from '../../database/repositories/branch-push.repository.js';
import type {
  OutboxRecord,
  OutboxRepository,
} from '../../database/repositories/outbox.repository.js';
import type {
  WebhookDeliveryRecord,
  WebhookDeliveryRepository,
} from '../../database/repositories/webhook-delivery.repository.js';
import {
  buildBranchPushOutboxIdempotencyKey,
  buildRootPrReviewOutboxIdempotencyKey,
} from '../../queue/review-queue.js';
import type {
  BranchPushJobPayload,
  PrReviewJobPayload,
  ReviewJobPayload,
} from '../../types/review.types.js';
import { sanitizeErrorForPersistence } from '../../utils/error-sanitizer.js';
import { ServiceUnavailableError } from '../../utils/errors.js';
import type { InstallationRepository, PrismaDbClient } from './installation.repository.js';
import type { ParsedWebhookEvent } from './webhook-events.js';

export interface WebhookAcceptanceDependencies {
  prisma: PrismaClient;
  installationRepo: InstallationRepository;
  deliveryRepo: WebhookDeliveryRepository;
  branchPushRepo: BranchPushRepository;
  outboxRepo: OutboxRepository;
  maxOutboxPending: number;
  fastPathTimeoutMs?: number;
  supportedEventTypes?: ReadonlyArray<OutboxEventType>;
  enqueueJob?: (
    eventType: OutboxEventType,
    payload: ReviewJobPayload,
    jobId: string,
  ) => Promise<void>;
  logger: Logger;
  now?: () => Date;
}

export interface WebhookAcceptanceHttpResult {
  httpStatus: 200 | 202;
  body: Record<string, unknown>;
}

type TransactionResult =
  | {
      kind: 'immediate';
      httpStatus: 200;
      body: Record<string, unknown>;
    }
  | {
      kind: 'dispatch_candidate';
      deliveryId: string;
      outbox: OutboxRecord;
      payload: ReviewJobPayload;
      parentPushId?: string;
    };

const DEFAULT_FAST_PATH_TIMEOUT_MS = 1500;

function isPrismaUniqueConstraintError(err: unknown): boolean {
  if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
    return true;
  }
  return (
    err !== null &&
    typeof err === 'object' &&
    'code' in err &&
    (err as { code?: unknown }).code === 'P2002'
  );
}

/**
 * Coordinates atomic MySQL webhook acceptance (delivery + outbox + branch-push checkpoint)
 * followed by best-effort fast-path BullMQ dispatch with resilient outbox fallback.
 * Never calls Redis or GitHub APIs inside a MySQL transaction.
 */
export class WebhookAcceptanceService {
  private readonly prisma: PrismaClient;
  private readonly installationRepo: InstallationRepository;
  private readonly deliveryRepo: WebhookDeliveryRepository;
  private readonly branchPushRepo: BranchPushRepository;
  private readonly outboxRepo: OutboxRepository;
  private readonly maxOutboxPending: number;
  private readonly fastPathTimeoutMs: number;
  private readonly enqueueJob:
    | ((eventType: OutboxEventType, payload: ReviewJobPayload, jobId: string) => Promise<void>)
    | undefined;
  private readonly supportedEventTypeSet: ReadonlySet<OutboxEventType>;
  private readonly logger: Logger;
  private readonly now: () => Date;

  constructor(deps: WebhookAcceptanceDependencies) {
    this.prisma = deps.prisma;
    this.installationRepo = deps.installationRepo;
    this.deliveryRepo = deps.deliveryRepo;
    this.branchPushRepo = deps.branchPushRepo;
    this.outboxRepo = deps.outboxRepo;
    this.maxOutboxPending = deps.maxOutboxPending;
    this.fastPathTimeoutMs = deps.fastPathTimeoutMs ?? DEFAULT_FAST_PATH_TIMEOUT_MS;
    this.supportedEventTypeSet = new Set(
      normalizeSupportedEventTypes(deps.supportedEventTypes ?? []),
    );
    this.enqueueJob = deps.enqueueJob;
    this.logger = deps.logger;
    this.now = deps.now ?? (() => new Date());
  }

  public async acceptEvent(event: ParsedWebhookEvent): Promise<WebhookAcceptanceHttpResult> {
    if (event.kind === 'pull_request' || event.kind === 'push') {
      await this.enforceBackpressureIfNewDelivery(event.deliveryId);
    }

    let txResult: TransactionResult;
    try {
      txResult = await this.prisma.$transaction((tx) => this.persistInTransaction(tx, event));
    } catch (err) {
      if (isPrismaUniqueConstraintError(err)) {
        txResult = await this.recoverFromUniqueRace(event);
      } else {
        const sanitized = sanitizeErrorForPersistence(err, 200);
        this.logger.error(
          {
            deliveryId: event.deliveryId,
            eventName: event.eventName,
            errorCode: sanitized.code,
            message: sanitized.message,
          },
          'Durable MySQL webhook acceptance transaction failed',
        );
        throw new ServiceUnavailableError('Durable webhook acceptance failed', err);
      }
    }

    if (txResult.kind === 'immediate') {
      return {
        httpStatus: txResult.httpStatus,
        body: txResult.body,
      };
    }

    return this.dispatchFastPathOrLeavePending(txResult);
  }

  private async enforceBackpressureIfNewDelivery(deliveryId: string): Promise<void> {
    try {
      const existing = await this.deliveryRepo.findByDeliveryId(this.prisma, deliveryId);
      if (existing) {
        return;
      }
      const pendingCount = await this.outboxRepo.countPending(this.prisma);
      if (pendingCount >= this.maxOutboxPending) {
        this.logger.warn(
          { deliveryId, pendingCount, maxOutboxPending: this.maxOutboxPending },
          'Rejecting new webhook due to outbox backpressure ceiling',
        );
        throw new ServiceUnavailableError('Outbox backlog limit exceeded');
      }
    } catch (err) {
      if (err instanceof ServiceUnavailableError) {
        throw err;
      }
      throw new ServiceUnavailableError('Database unavailable for webhook acceptance check', err);
    }
  }

  private async persistInTransaction(
    tx: PrismaDbClient,
    event: ParsedWebhookEvent,
  ): Promise<TransactionResult> {
    const existingDelivery = await this.deliveryRepo.findByDeliveryId(tx, event.deliveryId);
    if (existingDelivery) {
      return this.handleExistingDelivery(tx, existingDelivery);
    }

    const timestamp = this.now();

    if (event.kind === 'ping' || event.kind === 'ignored') {
      await this.deliveryRepo.createDelivery(tx, {
        deliveryId: event.deliveryId,
        eventName: event.eventName,
        action: event.kind === 'ignored' ? event.action : null,
        installationId: event.installationId,
        githubRepoId: event.githubRepoId,
        repositoryDbId: null,
        prNumber: event.kind === 'ignored' ? event.prNumber : null,
        baseSha: event.kind === 'ignored' ? event.baseSha : null,
        headSha: event.kind === 'ignored' ? event.headSha : null,
        status: 'IGNORED',
        rejectionReason: event.reason,
        processedAt: timestamp,
      });

      return {
        kind: 'immediate',
        httpStatus: 200,
        body:
          event.kind === 'ping'
            ? { accepted: true, deliveryId: event.deliveryId, status: 'pong' }
            : {
                accepted: false,
                deliveryId: event.deliveryId,
                status: 'ignored',
                reason: event.reason,
              },
      };
    }

    const { repositoryId } = await this.installationRepo.upsertInstallationAndRepository(tx, {
      installationId: event.repository.installationId,
      accountLogin: event.repository.owner,
      accountType: event.repository.accountType,
      githubRepoId: event.repository.githubRepoId,
      owner: event.repository.owner,
      name: event.repository.name,
      fullName: event.repository.fullName,
      isPrivate: event.repository.isPrivate,
      defaultBranch: event.repository.defaultBranch,
    });

    if (event.kind === 'pull_request') {
      return this.persistPullRequestInTx(tx, event, repositoryId, timestamp);
    }

    return this.persistBranchPushInTx(tx, event, repositoryId, timestamp);
  }

  private async persistPullRequestInTx(
    tx: PrismaDbClient,
    event: Extract<ParsedWebhookEvent, { kind: 'pull_request' }>,
    repositoryId: number,
    timestamp: Date,
  ): Promise<TransactionResult> {
    const idempotencyKey = buildRootPrReviewOutboxIdempotencyKey({
      githubRepoId: event.repository.githubRepoIdStr,
      prNumber: event.prNumber,
      expectedBaseSha: event.baseSha,
      expectedHeadSha: event.headSha,
    });

    const [existingOutbox, hasActiveOrCompletedRun] = await Promise.all([
      this.outboxRepo.findByIdempotencyKey(tx, idempotencyKey),
      this.outboxRepo.hasActiveOrCompletedPrReviewRun(tx, {
        repositoryId,
        prNumber: event.prNumber,
        baseSha: event.baseSha,
        headSha: event.headSha,
      }),
    ]);

    if (existingOutbox || hasActiveOrCompletedRun) {
      await this.deliveryRepo.createDelivery(tx, {
        deliveryId: event.deliveryId,
        eventName: event.eventName,
        action: event.action,
        installationId: event.repository.installationId,
        githubRepoId: event.repository.githubRepoId,
        repositoryDbId: repositoryId,
        prNumber: event.prNumber,
        baseSha: event.baseSha,
        headSha: event.headSha,
        status: 'DEDUPLICATED',
        rejectionReason: `duplicate_pr_review_identity:${event.jobId}`,
        processedAt: timestamp,
      });

      return {
        kind: 'immediate',
        httpStatus: 200,
        body: {
          accepted: true,
          deliveryId: event.deliveryId,
          jobId: event.jobId,
          status: 'deduplicated',
        },
      };
    }

    const delivery = await this.deliveryRepo.createDelivery(tx, {
      deliveryId: event.deliveryId,
      eventName: event.eventName,
      action: event.action,
      installationId: event.repository.installationId,
      githubRepoId: event.repository.githubRepoId,
      repositoryDbId: repositoryId,
      prNumber: event.prNumber,
      baseSha: event.baseSha,
      headSha: event.headSha,
      status: 'ACCEPTED',
    });

    const payload: PrReviewJobPayload = {
      eventType: 'PR_REVIEW',
      deliveryId: event.deliveryId,
      installationId: event.repository.installationIdStr,
      githubRepoId: event.repository.githubRepoIdStr,
      repositoryFullName: event.repository.fullName,
      owner: event.repository.owner,
      repo: event.repository.name,
      isPrivate: event.repository.isPrivate,
      prNumber: event.prNumber,
      expectedBaseSha: event.baseSha,
      expectedHeadSha: event.headSha,
      prTitle: event.prTitle,
    };

    const outbox = await this.outboxRepo.createOutboxEvent(tx, {
      webhookDeliveryId: delivery.id,
      parentPushId: null,
      eventType: 'PR_REVIEW',
      idempotencyKey,
      jobId: event.jobId,
      payloadJson: payload as unknown as Prisma.InputJsonValue,
    });

    return {
      kind: 'dispatch_candidate',
      deliveryId: event.deliveryId,
      outbox,
      payload,
    };
  }

  private async persistBranchPushInTx(
    tx: PrismaDbClient,
    event: Extract<ParsedWebhookEvent, { kind: 'push' }>,
    repositoryId: number,
    timestamp: Date,
  ): Promise<TransactionResult> {
    const existingCheckpoint = await this.branchPushRepo.findCheckpointByParentPushId(
      tx,
      event.parentPushId,
    );

    if (existingCheckpoint) {
      await this.deliveryRepo.createDelivery(tx, {
        deliveryId: event.deliveryId,
        eventName: event.eventName,
        action: null,
        installationId: event.repository.installationId,
        githubRepoId: event.repository.githubRepoId,
        repositoryDbId: repositoryId,
        prNumber: null,
        baseSha: event.beforeSha,
        headSha: event.afterSha,
        status: 'DEDUPLICATED',
        rejectionReason: `coalesced_into_parent_push:${event.parentPushId}`,
        processedAt: timestamp,
      });

      return {
        kind: 'immediate',
        httpStatus: 200,
        body: {
          accepted: true,
          deliveryId: event.deliveryId,
          parentPushId: event.parentPushId,
          jobId: event.jobId,
          status: 'deduplicated',
        },
      };
    }

    const delivery = await this.deliveryRepo.createDelivery(tx, {
      deliveryId: event.deliveryId,
      eventName: event.eventName,
      action: null,
      installationId: event.repository.installationId,
      githubRepoId: event.repository.githubRepoId,
      repositoryDbId: repositoryId,
      prNumber: null,
      baseSha: event.beforeSha,
      headSha: event.afterSha,
      status: 'ACCEPTED',
    });

    await this.branchPushRepo.createCheckpoint(tx, {
      parentPushId: event.parentPushId,
      webhookDeliveryId: delivery.id,
      repositoryId,
      installationId: event.repository.installationId,
      pushedBranch: event.pushedBranch,
      beforeSha: event.beforeSha,
      afterSha: event.afterSha,
    });

    const payload: BranchPushJobPayload = {
      eventType: 'BRANCH_PUSH',
      parentPushId: event.parentPushId,
      deliveryId: event.deliveryId,
      installationId: event.repository.installationIdStr,
      githubRepoId: event.repository.githubRepoIdStr,
      repositoryFullName: event.repository.fullName,
      owner: event.repository.owner,
      repo: event.repository.name,
      pushedBranch: event.pushedBranch,
      beforeSha: event.beforeSha,
      afterSha: event.afterSha,
    };

    const outbox = await this.outboxRepo.createOutboxEvent(tx, {
      webhookDeliveryId: delivery.id,
      parentPushId: event.parentPushId,
      eventType: 'BRANCH_PUSH',
      idempotencyKey: buildBranchPushOutboxIdempotencyKey(event.parentPushId),
      jobId: event.jobId,
      payloadJson: payload as unknown as Prisma.InputJsonValue,
    });

    return {
      kind: 'dispatch_candidate',
      deliveryId: event.deliveryId,
      outbox,
      payload,
      parentPushId: event.parentPushId,
    };
  }

  private async handleExistingDelivery(
    db: PrismaDbClient,
    existing: WebhookDeliveryRecord,
  ): Promise<TransactionResult> {
    if (existing.status !== 'ACCEPTED') {
      await this.deliveryRepo.incrementDuplicateHitCount(db, existing.deliveryId);
      return {
        kind: 'immediate',
        httpStatus: 200,
        body: {
          accepted: true,
          deliveryId: existing.deliveryId,
          status: 'duplicate',
        },
      };
    }

    const outbox = await this.outboxRepo.findByWebhookDeliveryId(db, existing.id);
    if (outbox && outbox.status === 'PENDING') {
      return {
        kind: 'dispatch_candidate',
        deliveryId: existing.deliveryId,
        outbox,
        payload: outbox.payloadJson as ReviewJobPayload,
        ...(outbox.parentPushId ? { parentPushId: outbox.parentPushId } : {}),
      };
    }

    if (outbox && outbox.status === 'DISPATCHED') {
      await this.deliveryRepo.updateStatus(db, existing.deliveryId, {
        status: 'QUEUED',
        processedAt: outbox.dispatchedAt ?? this.now(),
      });
      await this.deliveryRepo.incrementDuplicateHitCount(db, existing.deliveryId);
      return {
        kind: 'immediate',
        httpStatus: 200,
        body: {
          accepted: true,
          deliveryId: existing.deliveryId,
          status: 'duplicate',
        },
      };
    }

    if (outbox && outbox.status === 'FAILED_PERMANENT') {
      await this.deliveryRepo.updateStatus(db, existing.deliveryId, {
        status: 'FAILED',
        processedAt: this.now(),
        rejectionReason: outbox.lastError ?? 'Outbox dispatch failed permanently',
      });
      return {
        kind: 'immediate',
        httpStatus: 200,
        body: {
          accepted: true,
          deliveryId: existing.deliveryId,
          status: 'duplicate',
        },
      };
    }

    // Defensive safeguard: an ACCEPTED delivery must never stay orphaned without an outbox row.
    await this.deliveryRepo.updateStatus(db, existing.deliveryId, {
      status: 'FAILED',
      processedAt: this.now(),
      rejectionReason: 'missing_outbox_record_on_recovery',
    });
    return {
      kind: 'immediate',
      httpStatus: 200,
      body: {
        accepted: false,
        deliveryId: existing.deliveryId,
        status: 'duplicate',
      },
    };
  }

  private async recoverFromUniqueRace(event: ParsedWebhookEvent): Promise<TransactionResult> {
    const sameDelivery = await this.deliveryRepo.findByDeliveryId(this.prisma, event.deliveryId);
    if (sameDelivery) {
      return this.handleExistingDelivery(this.prisma, sameDelivery);
    }

    if (event.kind === 'push' || event.kind === 'pull_request') {
      const timestamp = this.now();
      try {
        await this.prisma.$transaction(async (tx) => {
          const dupCheck = await this.deliveryRepo.findByDeliveryId(tx, event.deliveryId);
          if (dupCheck) {
            await this.deliveryRepo.incrementDuplicateHitCount(tx, dupCheck.deliveryId);
            return;
          }

          const { repositoryId } = await this.installationRepo.upsertInstallationAndRepository(tx, {
            installationId: event.repository.installationId,
            accountLogin: event.repository.owner,
            accountType: event.repository.accountType,
            githubRepoId: event.repository.githubRepoId,
            owner: event.repository.owner,
            name: event.repository.name,
            fullName: event.repository.fullName,
            isPrivate: event.repository.isPrivate,
            defaultBranch: event.repository.defaultBranch,
          });

          await this.deliveryRepo.createDelivery(tx, {
            deliveryId: event.deliveryId,
            eventName: event.eventName,
            action: event.kind === 'pull_request' ? event.action : null,
            installationId: event.repository.installationId,
            githubRepoId: event.repository.githubRepoId,
            repositoryDbId: repositoryId,
            prNumber: event.kind === 'pull_request' ? event.prNumber : null,
            baseSha: event.kind === 'pull_request' ? event.baseSha : event.beforeSha,
            headSha: event.kind === 'pull_request' ? event.headSha : event.afterSha,
            status: 'DEDUPLICATED',
            rejectionReason:
              event.kind === 'push'
                ? `coalesced_into_parent_push:${event.parentPushId}`
                : `duplicate_pr_review_identity:${event.jobId}`,
            processedAt: timestamp,
          });
        });
      } catch (err) {
        if (isPrismaUniqueConstraintError(err)) {
          const existing = await this.deliveryRepo.findByDeliveryId(this.prisma, event.deliveryId);
          if (existing) {
            return this.handleExistingDelivery(this.prisma, existing);
          }
        }
        throw new ServiceUnavailableError('Webhook race recovery persistence failed', err);
      }

      return {
        kind: 'immediate',
        httpStatus: 200,
        body: {
          accepted: true,
          deliveryId: event.deliveryId,
          ...(event.kind === 'push' ? { parentPushId: event.parentPushId } : {}),
          jobId: event.jobId,
          status: 'deduplicated',
        },
      };
    }

    throw new ServiceUnavailableError('Concurrent delivery persistence conflict');
  }

  private async dispatchFastPathOrLeavePending(
    candidate: Extract<TransactionResult, { kind: 'dispatch_candidate' }>,
  ): Promise<WebhookAcceptanceHttpResult> {
    if (!this.enqueueJob || !this.supportedEventTypeSet.has(candidate.outbox.eventType)) {
      if (this.enqueueJob && !this.supportedEventTypeSet.has(candidate.outbox.eventType)) {
        this.logger.info(
          {
            deliveryId: candidate.deliveryId,
            outboxId: candidate.outbox.id,
            eventType: candidate.outbox.eventType,
            jobId: candidate.outbox.jobId,
          },
          'Deferring fast-path BullMQ dispatch for currently unsupported outbox eventType; leaving PENDING in MySQL',
        );
      }
      return {
        httpStatus: 202,
        body: {
          accepted: true,
          deliveryId: candidate.deliveryId,
          ...(candidate.parentPushId ? { parentPushId: candidate.parentPushId } : {}),
          jobId: candidate.outbox.jobId,
          status: 'accepted_pending_dispatch',
        },
      };
    }

    let timerId: NodeJS.Timeout | undefined;
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timerId = setTimeout(() => {
        reject(
          new Error(`Fast-path queue dispatch timed out after ${String(this.fastPathTimeoutMs)}ms`),
        );
      }, this.fastPathTimeoutMs);
      timerId.unref();
    });

    try {
      await Promise.race([
        this.enqueueJob(candidate.outbox.eventType, candidate.payload, candidate.outbox.jobId),
        timeoutPromise,
      ]);

      try {
        await this.outboxRepo.markDispatched(this.prisma, {
          outboxId: candidate.outbox.id,
          webhookDeliveryId: candidate.outbox.webhookDeliveryId,
          dispatchedAt: this.now(),
        });
      } catch (dbUpdateErr) {
        const sanitized = sanitizeErrorForPersistence(dbUpdateErr, 200);
        this.logger.warn(
          {
            deliveryId: candidate.deliveryId,
            outboxId: candidate.outbox.id,
            jobId: candidate.outbox.jobId,
            errorCode: sanitized.code,
          },
          'Post-enqueue outbox state update failed; Outbox Dispatcher will reconcile',
        );
        return {
          httpStatus: 202,
          body: {
            accepted: true,
            deliveryId: candidate.deliveryId,
            ...(candidate.parentPushId ? { parentPushId: candidate.parentPushId } : {}),
            jobId: candidate.outbox.jobId,
            status: 'accepted_pending_dispatch',
          },
        };
      }

      return {
        httpStatus: 202,
        body: {
          accepted: true,
          deliveryId: candidate.deliveryId,
          ...(candidate.parentPushId ? { parentPushId: candidate.parentPushId } : {}),
          jobId: candidate.outbox.jobId,
          status: 'queued',
        },
      };
    } catch (redisErr) {
      const sanitized = sanitizeErrorForPersistence(redisErr, 200);
      this.logger.warn(
        {
          deliveryId: candidate.deliveryId,
          outboxId: candidate.outbox.id,
          jobId: candidate.outbox.jobId,
          errorCode: sanitized.code,
          message: sanitized.message,
        },
        'Fast-path Redis enqueue failed after durable MySQL commit; keeping PENDING outbox event',
      );

      return {
        httpStatus: 202,
        body: {
          accepted: true,
          deliveryId: candidate.deliveryId,
          ...(candidate.parentPushId ? { parentPushId: candidate.parentPushId } : {}),
          jobId: candidate.outbox.jobId,
          status: 'accepted_pending_dispatch',
        },
      };
    } finally {
      if (timerId !== undefined) {
        clearTimeout(timerId);
      }
    }
  }
}
