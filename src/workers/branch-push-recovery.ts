import { Prisma, type OutboxEventType, type PrismaClient } from '@prisma/client';
import type { Logger } from 'pino';
import { normalizeSupportedEventTypes } from '../config/supported-events.js';
import type { BranchPushRepository } from '../database/repositories/branch-push.repository.js';
import { bigIntToDecimalString } from '../utils/bigint.js';
import { sanitizeErrorForPersistence } from '../utils/error-sanitizer.js';

export interface BranchPushRecoverySchedulerOptions {
  workerId: string;
  prisma: PrismaClient;
  branchPushRepo: Pick<BranchPushRepository, 'scheduleRetryRecoveryInTx'>;
  supportedEventTypes: ReadonlyArray<OutboxEventType>;
  pollIntervalMs: number;
  staleAfterMs: number;
  batchSize: number;
  logger: Logger;
}

export interface BranchPushRecoveryCycleResult {
  scanned: number;
  scheduled: number;
  skipped: number;
  errors: number;
}

/**
 * Periodically scans `branch_push_checkpoints` in MySQL for abandoned or BullMQ-exhausted
 * `FAILED_RETRYABLE` and stale `IN_PROGRESS` checkpoints without active database leases,
 * invoking `scheduleRetryRecoveryInTx` transactionally to re-drive work via `review_outbox`.
 * Never invokes Redis or GitHub APIs directly inside database transactions.
 */
export class BranchPushRecoveryScheduler {
  private readonly options: BranchPushRecoverySchedulerOptions;
  private readonly enabled: boolean;
  private started = false;
  private stopping = false;
  private pollTimer: NodeJS.Timeout | undefined;
  private activeCyclePromise: Promise<BranchPushRecoveryCycleResult> | null = null;

  constructor(options: BranchPushRecoverySchedulerOptions) {
    this.options = options;
    const supported = new Set(normalizeSupportedEventTypes(options.supportedEventTypes));
    this.enabled = supported.has('BRANCH_PUSH') && supported.has('BRANCH_PUSH_CONTINUE');
  }

  public isRunning(): boolean {
    return this.started && !this.stopping;
  }

  public start(): void {
    if (!this.enabled || this.started || this.stopping) {
      return;
    }
    this.started = true;
    this.scheduleNextPoll(0);
  }

  public async stop(): Promise<void> {
    this.stopping = true;
    if (this.pollTimer !== undefined) {
      clearTimeout(this.pollTimer);
      this.pollTimer = undefined;
    }

    if (this.activeCyclePromise) {
      try {
        await this.activeCyclePromise;
      } catch {
        // Logged inside executeCycle
      }
    }
  }

  public async recoverOnce(): Promise<BranchPushRecoveryCycleResult> {
    if (!this.enabled) {
      return { scanned: 0, scheduled: 0, skipped: 0, errors: 0 };
    }

    if (this.activeCyclePromise) {
      return this.activeCyclePromise;
    }

    this.activeCyclePromise = this.executeCycle().finally(() => {
      this.activeCyclePromise = null;
    });
    return this.activeCyclePromise;
  }

  private scheduleNextPoll(delayMs: number): void {
    if (this.stopping) {
      return;
    }
    this.pollTimer = setTimeout(() => {
      this.pollTimer = undefined;
      void this.recoverOnce().finally(() => {
        if (!this.stopping) {
          this.scheduleNextPoll(Math.max(500, Math.trunc(this.options.pollIntervalMs)));
        }
      });
    }, delayMs);
    this.pollTimer.unref();
  }

  private async executeCycle(): Promise<BranchPushRecoveryCycleResult> {
    const result: BranchPushRecoveryCycleResult = {
      scanned: 0,
      scheduled: 0,
      skipped: 0,
      errors: 0,
    };

    const staleAfterMs = Math.max(1000, Math.trunc(this.options.staleAfterMs));
    const staleAfterMicros = Math.min(staleAfterMs, 86_400_000) * 1000;
    const takeLimit = Math.max(1, Math.min(100, Math.trunc(this.options.batchSize)));

    let candidates;
    try {
      const candidateIdRows = await this.options.prisma.$queryRaw<Array<{ id: number }>>(Prisma.sql`
        SELECT \`id\`
        FROM \`branch_push_checkpoints\`
        WHERE \`hasMore\` = true
          AND \`status\` IN ('FAILED_RETRYABLE', 'IN_PROGRESS')
          AND (\`leaseExpiresAt\` IS NULL OR \`leaseExpiresAt\` <= UTC_TIMESTAMP(3) OR \`workerId\` IS NULL)
          AND \`updatedAt\` <= DATE_SUB(UTC_TIMESTAMP(3), INTERVAL ${staleAfterMicros} MICROSECOND)
        ORDER BY \`updatedAt\` ASC
        LIMIT ${takeLimit}
      `);
      const candidateIds = candidateIdRows.map((row) => row.id);
      candidates =
        candidateIds.length === 0
          ? []
          : await this.options.prisma.branchPushCheckpoint.findMany({
              where: { id: { in: candidateIds } },
              orderBy: { updatedAt: 'asc' },
              select: {
                id: true,
                parentPushId: true,
                installationId: true,
                status: true,
                leaseVersion: true,
                repository: {
                  select: {
                    githubRepoId: true,
                    fullName: true,
                    owner: true,
                    name: true,
                  },
                },
                webhookDelivery: {
                  select: {
                    deliveryId: true,
                  },
                },
              },
            });
    } catch (err) {
      const sanitized = sanitizeErrorForPersistence(err, 200);
      this.options.logger.error(
        { workerId: this.options.workerId, errorCode: sanitized.code, message: sanitized.message },
        'BranchPushRecoveryScheduler failed querying recoverable checkpoints from MySQL',
      );
      result.errors += 1;
      return result;
    }

    result.scanned = candidates.length;

    for (const candidate of candidates) {
      if (this.stopping) {
        break;
      }

      try {
        const outcome = await this.options.prisma.$transaction((tx) =>
          this.options.branchPushRepo.scheduleRetryRecoveryInTx(tx, {
            parentPushId: candidate.parentPushId,
            deliveryId: candidate.webhookDelivery.deliveryId,
            installationIdStr: bigIntToDecimalString(candidate.installationId),
            githubRepoIdStr: bigIntToDecimalString(candidate.repository.githubRepoId),
            repositoryFullName: candidate.repository.fullName,
            owner: candidate.repository.owner,
            repo: candidate.repository.name,
            staleAfterMs,
          }),
        );

        if (outcome.scheduled) {
          result.scheduled += 1;
        } else {
          result.skipped += 1;
        }
      } catch (err) {
        result.errors += 1;
        const sanitized = sanitizeErrorForPersistence(err, 200);
        this.options.logger.warn(
          {
            workerId: this.options.workerId,
            checkpointId: candidate.id,
            parentPushId: candidate.parentPushId,
            errorCode: sanitized.code,
            message: sanitized.message,
          },
          'BranchPushRecoveryScheduler failed scheduling recovery transaction for checkpoint',
        );
      }
    }

    if (result.scheduled > 0 || result.errors > 0) {
      this.options.logger.info(
        {
          workerId: this.options.workerId,
          ...result,
        },
        'Completed branch-push recovery scan cycle',
      );
    }

    return result;
  }
}
