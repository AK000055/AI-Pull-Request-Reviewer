import {
  Prisma,
  type AiAnalysisStatus,
  type FindingCategory,
  type FindingSeverity,
  type FindingSource,
  type ReviewRunStatus,
} from '@prisma/client';
import type { PrismaDbClient } from '../../modules/github/installation.repository.js';
import type { PartialReviewReason } from '../../types/review.types.js';
import { sanitizeErrorForPersistence } from '../../utils/error-sanitizer.js';

export interface ReviewRunRecord {
  id: number;
  repositoryId: number;
  prNumber: number;
  baseSha: string;
  headSha: string;
  prTitle: string;
  status: ReviewRunStatus;
  aiStatus?: AiAnalysisStatus;
  workerId: string | null;
  leaseExpiresAt: Date | null;
  leaseVersion: number;
  attemptCount: number;
  publishAttemptedAt?: Date | null;
  publishAttemptCount?: number;
  publishRetryAfterAt?: Date | null;
  publishSummaryOnly?: boolean;
  supersededByBaseSha: string | null;
  supersededByHeadSha: string | null;
  filesTotal: number;
  filesReviewed: number;
  filesSkipped: number;
  isPartial: boolean;
  partialReasonsJson: unknown;
  summaryMarkdown?: string | null;
  githubReviewId?: bigint | null;
  errorCode: string | null;
  errorMessage: string | null;
  startedAt: Date | null;
  completedAt: Date | null;
}

export interface ReviewFindingRecord {
  id: number;
  reviewRunId: number;
  fingerprint: string;
  source: FindingSource;
  ruleId: string | null;
  filePath: string;
  line: number;
  endLine: number | null;
  severity: FindingSeverity;
  category: FindingCategory;
  title: string;
  description: string;
  evidence: string;
  recommendation: string;
  confidence: number | null;
  inlineEligible: boolean;
  publishedInline: boolean;
  githubCommentId: bigint | null;
}

export interface PersistReviewFindingInput {
  fingerprint: string;
  source: FindingSource;
  ruleId: string | null;
  filePath: string;
  line: number;
  endLine: number | null;
  severity: FindingSeverity;
  category: FindingCategory;
  title: string;
  description: string;
  evidence: string;
  recommendation: string;
  confidence: number | null;
  inlineEligible: boolean;
}

const REVIEW_RUN_SELECT = {
  id: true,
  repositoryId: true,
  prNumber: true,
  baseSha: true,
  headSha: true,
  prTitle: true,
  status: true,
  aiStatus: true,
  workerId: true,
  leaseExpiresAt: true,
  leaseVersion: true,
  attemptCount: true,
  publishAttemptedAt: true,
  publishAttemptCount: true,
  publishRetryAfterAt: true,
  publishSummaryOnly: true,
  supersededByBaseSha: true,
  supersededByHeadSha: true,
  filesTotal: true,
  filesReviewed: true,
  filesSkipped: true,
  isPartial: true,
  partialReasonsJson: true,
  summaryMarkdown: true,
  githubReviewId: true,
  errorCode: true,
  errorMessage: true,
  startedAt: true,
  completedAt: true,
} as const;

const REVIEW_FINDING_SELECT = {
  id: true,
  reviewRunId: true,
  fingerprint: true,
  source: true,
  ruleId: true,
  filePath: true,
  line: true,
  endLine: true,
  severity: true,
  category: true,
  title: true,
  description: true,
  evidence: true,
  recommendation: true,
  confidence: true,
  inlineEligible: true,
  publishedInline: true,
  githubCommentId: true,
} as const;

const DEFAULT_REVIEW_LEASE_TTL_MS = 180_000;
const MAX_REVIEW_LEASE_TTL_MS = 86_400_000;
const MIN_RETRY_DELAY_MS = 1_000;
const MAX_RETRY_DELAY_MS = 3_600_000;

function toBoundedMicros(durationMs: number, fallbackMs: number, maxMs: number): number {
  const clampedMs = Math.min(
    Math.max(MIN_RETRY_DELAY_MS, Math.trunc(Number.isFinite(durationMs) ? durationMs : fallbackMs)),
    maxMs,
  );
  return clampedMs * 1000;
}

export type ClaimReviewRunOutcome =
  | { claimed: true; run: ReviewRunRecord; previousStatus: ReviewRunStatus }
  | {
      claimed: false;
      reason:
        | 'already_claimed'
        | 'already_completed'
        | 'superseded'
        | 'retry_not_due'
        | 'terminal_or_uncertain';
      run: ReviewRunRecord;
      retryAfterMs?: number;
    };

function isP2002(err: unknown): boolean {
  return (
    (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') ||
    (err !== null &&
      typeof err === 'object' &&
      'code' in err &&
      (err as { code?: unknown }).code === 'P2002')
  );
}

function parseRemainingMs(rows: unknown): number {
  if (!Array.isArray(rows) || rows.length === 0) {
    return MIN_RETRY_DELAY_MS;
  }
  const first = rows[0] as { remainingMicros?: unknown } | undefined;
  const raw = first?.remainingMicros;
  const micros =
    typeof raw === 'bigint'
      ? Number(raw)
      : typeof raw === 'number'
        ? raw
        : typeof raw === 'string' && /^-?\d+$/.test(raw)
          ? Number.parseInt(raw, 10)
          : 0;
  if (!Number.isFinite(micros) || micros <= 0) {
    return MIN_RETRY_DELAY_MS;
  }
  return Math.min(MAX_RETRY_DELAY_MS, Math.max(MIN_RETRY_DELAY_MS, Math.ceil(micros / 1000)));
}

/**
 * Persistence and atomic MySQL `UTC_TIMESTAMP(3)`-authoritative lease & fencing management
 * for `review_runs`, strictly keyed by `(repositoryId, prNumber, baseSha, headSha)`.
 * Every worker-owned mutation enforces `(status = 'PROCESSING', workerId, leaseVersion,
 * leaseExpiresAt > UTC_TIMESTAMP(3))` atomically in SQL — never trusting application clocks.
 */
export class ReviewRunRepository {
  public async findByIdentity(
    db: Pick<PrismaDbClient, 'reviewRun'>,
    input: {
      repositoryId: number;
      prNumber: number;
      baseSha: string;
      headSha: string;
    },
  ): Promise<ReviewRunRecord | null> {
    return db.reviewRun.findUnique({
      where: {
        repositoryId_prNumber_baseSha_headSha: {
          repositoryId: input.repositoryId,
          prNumber: input.prNumber,
          baseSha: input.baseSha.toLowerCase(),
          headSha: input.headSha.toLowerCase(),
        },
      },
      select: REVIEW_RUN_SELECT,
    });
  }

  public async findOrCreatePendingRun(
    db: Pick<PrismaDbClient, 'reviewRun'>,
    input: {
      repositoryId: number;
      prNumber: number;
      baseSha: string;
      headSha: string;
      prTitle: string;
    },
  ): Promise<ReviewRunRecord> {
    const baseSha = input.baseSha.toLowerCase();
    const headSha = input.headSha.toLowerCase();
    const existing = await this.findByIdentity(db, {
      repositoryId: input.repositoryId,
      prNumber: input.prNumber,
      baseSha,
      headSha,
    });
    if (existing) {
      return existing;
    }

    try {
      return await db.reviewRun.create({
        data: {
          repositoryId: input.repositoryId,
          prNumber: input.prNumber,
          baseSha,
          headSha,
          prTitle: input.prTitle.slice(0, 512),
          status: 'PENDING',
          leaseVersion: 0,
        },
        select: REVIEW_RUN_SELECT,
      });
    } catch (err) {
      if (isP2002(err)) {
        const raced = await this.findByIdentity(db, {
          repositoryId: input.repositoryId,
          prNumber: input.prNumber,
          baseSha,
          headSha,
        });
        if (raced) {
          return raced;
        }
      }
      throw err;
    }
  }

  /**
   * Atomically claims or takes over an expired lease using MySQL `UTC_TIMESTAMP(3)` as the sole
   * clock authority and increments `leaseVersion` monotonically so stale workers are permanently fenced.
   * Refuses early claims of `PUBLICATION_RETRYABLE` runs whose `publishRetryAfterAt > UTC_TIMESTAMP(3)`.
   */
  public async claimLease(
    prisma: Pick<PrismaDbClient, 'reviewRun' | '$executeRaw'> &
      Partial<Pick<PrismaDbClient, '$queryRaw'>> & {
        $transaction?: <T>(fn: (tx: Prisma.TransactionClient) => Promise<T>) => Promise<T>;
      },
    input: {
      repositoryId: number;
      prNumber: number;
      baseSha: string;
      headSha: string;
      prTitle: string;
      workerId: string;
      leaseTtlMs: number;
      includeUncertain?: boolean;
      includePublicationRetryable?: boolean;
    },
  ): Promise<ClaimReviewRunOutcome> {
    const baseSha = input.baseSha.toLowerCase();
    const headSha = input.headSha.toLowerCase();
    const leaseDurationMicros = toBoundedMicros(
      input.leaseTtlMs,
      DEFAULT_REVIEW_LEASE_TTL_MS,
      MAX_REVIEW_LEASE_TTL_MS,
    );
    const includeRetryable = input.includePublicationRetryable ?? input.includeUncertain ?? false;
    const baseClaimable: ReviewRunStatus[] = input.includeUncertain
      ? ['PENDING', 'FAILED_RETRYABLE', 'CONTEXT_READY', 'PUBLICATION_UNCERTAIN']
      : ['PENDING', 'FAILED_RETRYABLE', 'CONTEXT_READY'];

    const executeClaim = async (
      db: Pick<PrismaDbClient, 'reviewRun' | '$executeRaw'> &
        Partial<Pick<PrismaDbClient, '$queryRaw'>>,
    ): Promise<ClaimReviewRunOutcome> => {
      const existing = await this.findOrCreatePendingRun(db, {
        repositoryId: input.repositoryId,
        prNumber: input.prNumber,
        baseSha,
        headSha,
        prTitle: input.prTitle,
      });

      const statusListSql = Prisma.join(baseClaimable.map((status) => Prisma.sql`${status}`));
      const retryableClause = includeRetryable
        ? Prisma.sql`OR (\`status\` = 'PUBLICATION_RETRYABLE' AND (\`publishRetryAfterAt\` IS NULL OR \`publishRetryAfterAt\` <= UTC_TIMESTAMP(3)))`
        : Prisma.empty;

      const affected = await db.$executeRaw(Prisma.sql`
        UPDATE \`review_runs\`
        SET
          \`status\` = 'PROCESSING',
          \`workerId\` = ${input.workerId},
          \`leaseExpiresAt\` = DATE_ADD(UTC_TIMESTAMP(3), INTERVAL ${leaseDurationMicros} MICROSECOND),
          \`leaseVersion\` = \`leaseVersion\` + 1,
          \`attemptCount\` = \`attemptCount\` + 1,
          \`startedAt\` = COALESCE(\`startedAt\`, UTC_TIMESTAMP(3)),
          \`errorCode\` = NULL,
          \`errorMessage\` = NULL,
          \`updatedAt\` = UTC_TIMESTAMP(3)
        WHERE \`id\` = ${existing.id}
          AND \`leaseVersion\` = ${existing.leaseVersion}
          AND (
            \`status\` IN (${statusListSql})
            ${retryableClause}
            OR (\`status\` = 'PROCESSING' AND (\`leaseExpiresAt\` IS NULL OR \`leaseExpiresAt\` <= UTC_TIMESTAMP(3) OR \`workerId\` IS NULL))
          )
      `);

      const current = await this.findByIdentity(db, {
        repositoryId: input.repositoryId,
        prNumber: input.prNumber,
        baseSha,
        headSha,
      });
      const resolved = current ?? existing;

      if (affected === 1) {
        return {
          claimed: true,
          run: resolved,
          previousStatus: existing.status,
        };
      }

      if (resolved.status === 'SUPERSEDED') {
        return { claimed: false, reason: 'superseded', run: resolved };
      }

      if (
        resolved.status === 'COMPLETED' ||
        resolved.status === 'PARTIAL_COMPLETED' ||
        resolved.status === 'SKIPPED'
      ) {
        return { claimed: false, reason: 'already_completed', run: resolved };
      }

      if (resolved.status === 'PROCESSING') {
        return { claimed: false, reason: 'already_claimed', run: resolved };
      }

      if (resolved.status === 'PUBLICATION_RETRYABLE' && includeRetryable) {
        let retryAfterMs = MIN_RETRY_DELAY_MS;
        if (typeof db.$queryRaw === 'function') {
          const rows = await db.$queryRaw(Prisma.sql`
            SELECT GREATEST(0, TIMESTAMPDIFF(MICROSECOND, UTC_TIMESTAMP(3), \`publishRetryAfterAt\`)) AS remainingMicros
            FROM \`review_runs\`
            WHERE \`id\` = ${resolved.id}
              AND \`status\` = 'PUBLICATION_RETRYABLE'
              AND \`publishRetryAfterAt\` IS NOT NULL
          `);
          retryAfterMs = parseRemainingMs(rows);
        }
        return {
          claimed: false,
          reason: 'retry_not_due',
          run: resolved,
          retryAfterMs,
        };
      }

      return { claimed: false, reason: 'terminal_or_uncertain', run: resolved };
    };

    if (typeof prisma.$transaction === 'function') {
      return prisma.$transaction((tx) => executeClaim(tx));
    }
    return executeClaim(prisma);
  }

  /**
   * Renews an active worker lease ONLY when `(id, status='PROCESSING', workerId, leaseVersion)`
   * matches and MySQL confirms `leaseExpiresAt > UTC_TIMESTAMP(3)`. Never revives an expired lease.
   */
  public async renewLease(
    db: Pick<PrismaDbClient, '$executeRaw'>,
    input: {
      reviewRunId: number;
      workerId: string;
      leaseVersion: number;
      leaseTtlMs: number;
    },
  ): Promise<boolean> {
    const leaseDurationMicros = toBoundedMicros(
      input.leaseTtlMs,
      DEFAULT_REVIEW_LEASE_TTL_MS,
      MAX_REVIEW_LEASE_TTL_MS,
    );
    const affected = await db.$executeRaw(Prisma.sql`
      UPDATE \`review_runs\`
      SET
        \`leaseExpiresAt\` = DATE_ADD(UTC_TIMESTAMP(3), INTERVAL ${leaseDurationMicros} MICROSECOND),
        \`updatedAt\` = UTC_TIMESTAMP(3)
      WHERE \`id\` = ${input.reviewRunId}
        AND \`status\` = 'PROCESSING'
        AND \`workerId\` = ${input.workerId}
        AND \`leaseVersion\` = ${input.leaseVersion}
        AND \`leaseExpiresAt\` IS NOT NULL
        AND \`leaseExpiresAt\` > UTC_TIMESTAMP(3)
    `);
    return affected === 1;
  }

  /**
   * Transitions a claimed run to non-terminal CONTEXT_READY under active lease fencing.
   */
  public async markContextReady(
    db: Pick<PrismaDbClient, '$executeRaw'>,
    input: {
      reviewRunId: number;
      workerId: string;
      leaseVersion: number;
      filesTotal: number;
      filesReviewed: number;
      filesSkipped: number;
      isPartial: boolean;
      partialReasons: ReadonlyArray<PartialReviewReason>;
    },
  ): Promise<boolean> {
    const partialReasonsJson = JSON.stringify([...input.partialReasons]);
    const affected = await db.$executeRaw(Prisma.sql`
      UPDATE \`review_runs\`
      SET
        \`status\` = 'CONTEXT_READY',
        \`workerId\` = NULL,
        \`leaseExpiresAt\` = NULL,
        \`filesTotal\` = ${input.filesTotal},
        \`filesReviewed\` = ${input.filesReviewed},
        \`filesSkipped\` = ${input.filesSkipped},
        \`isPartial\` = ${input.isPartial ? 1 : 0},
        \`partialReasonsJson\` = CAST(${partialReasonsJson} AS JSON),
        \`updatedAt\` = UTC_TIMESTAMP(3)
      WHERE \`id\` = ${input.reviewRunId}
        AND \`status\` = 'PROCESSING'
        AND \`workerId\` = ${input.workerId}
        AND \`leaseVersion\` = ${input.leaseVersion}
        AND \`leaseExpiresAt\` IS NOT NULL
        AND \`leaseExpiresAt\` > UTC_TIMESTAMP(3)
    `);
    return affected === 1;
  }

  /**
   * Marks a run SUPERSEDED. Worker callers MUST supply `workerId` and `leaseVersion` and hold
   * an active MySQL lease (`leaseExpiresAt > UTC_TIMESTAMP(3)`). Non-worker callers (no
   * `workerId`) may supersede only non-terminal runs.
   */
  public async markSuperseded(
    db: Pick<PrismaDbClient, 'reviewRun' | '$executeRaw'>,
    input:
      | {
          reviewRunId: number;
          workerId: string;
          leaseVersion: number;
          supersededByBaseSha: string;
          supersededByHeadSha: string;
        }
      | {
          reviewRunId: number;
          workerId?: undefined;
          leaseVersion?: undefined;
          supersededByBaseSha: string;
          supersededByHeadSha: string;
        },
  ): Promise<boolean> {
    const nextBaseSha = input.supersededByBaseSha.toLowerCase();
    const nextHeadSha = input.supersededByHeadSha.toLowerCase();

    if (input.workerId !== undefined) {
      const affected = await db.$executeRaw(Prisma.sql`
        UPDATE \`review_runs\`
        SET
          \`status\` = 'SUPERSEDED',
          \`workerId\` = NULL,
          \`leaseExpiresAt\` = NULL,
          \`publishRetryAfterAt\` = NULL,
          \`supersededByBaseSha\` = ${nextBaseSha},
          \`supersededByHeadSha\` = ${nextHeadSha},
          \`updatedAt\` = UTC_TIMESTAMP(3)
        WHERE \`id\` = ${input.reviewRunId}
          AND \`status\` = 'PROCESSING'
          AND \`workerId\` = ${input.workerId}
          AND \`leaseVersion\` = ${input.leaseVersion}
          AND \`leaseExpiresAt\` IS NOT NULL
          AND \`leaseExpiresAt\` > UTC_TIMESTAMP(3)
      `);
      return affected === 1;
    }

    const updated = await db.reviewRun.updateMany({
      where: {
        id: input.reviewRunId,
        status: {
          in: [
            'PENDING',
            'PROCESSING',
            'CONTEXT_READY',
            'FAILED_RETRYABLE',
            'PUBLICATION_RETRYABLE',
          ],
        },
      },
      data: {
        status: 'SUPERSEDED',
        workerId: null,
        leaseExpiresAt: null,
        publishRetryAfterAt: null,
        supersededByBaseSha: nextBaseSha,
        supersededByHeadSha: nextHeadSha,
      },
    });
    return updated.count === 1;
  }

  /**
   * Marks active/pending runs for `(repositoryId, prNumber)` SUPERSEDED ONLY where their
   * `(baseSha, headSha)` differs from the verified current pair. Never touches matching runs.
   */
  public async supersedeDriftedRunsForPr(
    db: Pick<PrismaDbClient, 'reviewRun'>,
    input: {
      repositoryId: number;
      prNumber: number;
      currentBaseSha: string;
      currentHeadSha: string;
    },
  ): Promise<number> {
    const baseSha = input.currentBaseSha.toLowerCase();
    const headSha = input.currentHeadSha.toLowerCase();

    const updated = await db.reviewRun.updateMany({
      where: {
        repositoryId: input.repositoryId,
        prNumber: input.prNumber,
        status: {
          in: [
            'PENDING',
            'PROCESSING',
            'CONTEXT_READY',
            'FAILED_RETRYABLE',
            'PUBLICATION_RETRYABLE',
          ],
        },
        OR: [{ baseSha: { not: baseSha } }, { headSha: { not: headSha } }],
      },
      data: {
        status: 'SUPERSEDED',
        workerId: null,
        leaseExpiresAt: null,
        publishRetryAfterAt: null,
        supersededByBaseSha: baseSha,
        supersededByHeadSha: headSha,
      },
    });

    return updated.count;
  }

  public async getPersistedFindings(
    db: Pick<PrismaDbClient, 'reviewFinding'>,
    reviewRunId: number,
  ): Promise<ReviewFindingRecord[]> {
    return db.reviewFinding.findMany({
      where: { reviewRunId },
      orderBy: [{ filePath: 'asc' }, { line: 'asc' }, { id: 'asc' }],
      select: REVIEW_FINDING_SELECT,
    });
  }

  /**
   * Atomically persists analysis metadata, summary Markdown, and normalized findings inside a
   * single short MySQL transaction, fenced by `(status='PROCESSING', workerId, leaseVersion,
   * leaseExpiresAt > UTC_TIMESTAMP(3))`. Never called during external network I/O.
   */
  public async persistAnalysisAndSummary(
    prisma: Pick<PrismaDbClient, 'reviewFinding' | '$executeRaw'> & {
      $transaction?: <T>(fn: (tx: Prisma.TransactionClient) => Promise<T>) => Promise<T>;
    },
    input: {
      reviewRunId: number;
      workerId: string;
      leaseVersion: number;
      aiStatus: AiAnalysisStatus;
      filesTotal: number;
      filesReviewed: number;
      filesSkipped: number;
      isPartial: boolean;
      partialReasons: ReadonlyArray<string>;
      summaryMarkdown: string;
      findings: ReadonlyArray<PersistReviewFindingInput>;
    },
  ): Promise<boolean> {
    const partialReasonsJson = JSON.stringify([...input.partialReasons]);

    const runPersist = async (
      db: Pick<PrismaDbClient, 'reviewFinding' | '$executeRaw'>,
    ): Promise<boolean> => {
      const affected = await db.$executeRaw(Prisma.sql`
        UPDATE \`review_runs\`
        SET
          \`aiStatus\` = ${input.aiStatus},
          \`filesTotal\` = ${input.filesTotal},
          \`filesReviewed\` = ${input.filesReviewed},
          \`filesSkipped\` = ${input.filesSkipped},
          \`isPartial\` = ${input.isPartial ? 1 : 0},
          \`partialReasonsJson\` = CAST(${partialReasonsJson} AS JSON),
          \`summaryMarkdown\` = ${input.summaryMarkdown},
          \`updatedAt\` = UTC_TIMESTAMP(3)
        WHERE \`id\` = ${input.reviewRunId}
          AND \`status\` = 'PROCESSING'
          AND \`workerId\` = ${input.workerId}
          AND \`leaseVersion\` = ${input.leaseVersion}
          AND \`leaseExpiresAt\` IS NOT NULL
          AND \`leaseExpiresAt\` > UTC_TIMESTAMP(3)
      `);
      if (affected !== 1) {
        return false;
      }

      await db.reviewFinding.deleteMany({
        where: { reviewRunId: input.reviewRunId },
      });

      if (input.findings.length > 0) {
        await db.reviewFinding.createMany({
          data: input.findings.map((finding) => ({
            reviewRunId: input.reviewRunId,
            fingerprint: finding.fingerprint,
            source: finding.source,
            ruleId: finding.ruleId,
            filePath: finding.filePath.slice(0, 512),
            line: finding.line,
            endLine: finding.endLine,
            severity: finding.severity,
            category: finding.category,
            title: finding.title.slice(0, 255),
            description: finding.description,
            evidence: finding.evidence,
            recommendation: finding.recommendation,
            confidence: finding.confidence,
            inlineEligible: finding.inlineEligible,
            publishedInline: false,
          })),
          skipDuplicates: true,
        });
      }

      return true;
    };

    if (typeof prisma.$transaction === 'function') {
      return prisma.$transaction((tx) => runPersist(tx));
    }
    return runPersist(prisma);
  }

  /**
   * Write-ahead stamp recorded immediately before calling GitHub `pulls.createReview`.
   * Preserves the initial `publishAttemptedAt` across retries, increments `publishAttemptCount`,
   * and enforces active MySQL lease fencing (`workerId`, `leaseVersion`, `leaseExpiresAt > UTC_TIMESTAMP(3)`).
   */
  public async markPublishAttempted(
    db: Pick<PrismaDbClient, '$executeRaw'>,
    input: {
      reviewRunId: number;
      workerId: string;
      leaseVersion: number;
      summaryOnly?: boolean;
    },
  ): Promise<boolean> {
    const forceSummaryOnly = input.summaryOnly === true ? 1 : 0;
    const affected = await db.$executeRaw(Prisma.sql`
      UPDATE \`review_runs\`
      SET
        \`publishAttemptedAt\` = COALESCE(\`publishAttemptedAt\`, UTC_TIMESTAMP(3)),
        \`publishAttemptCount\` = \`publishAttemptCount\` + 1,
        \`publishRetryAfterAt\` = NULL,
        \`publishSummaryOnly\` = CASE WHEN ${forceSummaryOnly} = 1 THEN 1 ELSE \`publishSummaryOnly\` END,
        \`updatedAt\` = UTC_TIMESTAMP(3)
      WHERE \`id\` = ${input.reviewRunId}
        AND \`status\` = 'PROCESSING'
        AND \`workerId\` = ${input.workerId}
        AND \`leaseVersion\` = ${input.leaseVersion}
        AND \`leaseExpiresAt\` IS NOT NULL
        AND \`leaseExpiresAt\` > UTC_TIMESTAMP(3)
    `);
    return affected === 1;
  }

  /**
   * Durably records that HTTP 422 switched publication into summary-only fallback mode
   * BEFORE submitting the fallback request, under active lease fencing.
   */
  public async markPublishSummaryOnly(
    db: Pick<PrismaDbClient, '$executeRaw'>,
    input: {
      reviewRunId: number;
      workerId: string;
      leaseVersion: number;
      summaryMarkdown: string;
    },
  ): Promise<boolean> {
    const affected = await db.$executeRaw(Prisma.sql`
      UPDATE \`review_runs\`
      SET
        \`publishSummaryOnly\` = 1,
        \`summaryMarkdown\` = ${input.summaryMarkdown},
        \`updatedAt\` = UTC_TIMESTAMP(3)
      WHERE \`id\` = ${input.reviewRunId}
        AND \`status\` = 'PROCESSING'
        AND \`workerId\` = ${input.workerId}
        AND \`leaseVersion\` = ${input.leaseVersion}
        AND \`leaseExpiresAt\` IS NOT NULL
        AND \`leaseExpiresAt\` > UTC_TIMESTAMP(3)
    `);
    return affected === 1;
  }

  /**
   * Transitions a run to PUBLICATION_RETRYABLE after a definitively rejected GitHub rate limit
   * (429 or recognized 403 rate limit), preserving `publishAttemptedAt`, `publishAttemptCount`,
   * `publishSummaryOnly`, and recording the bounded `publishRetryAfterAt` deadline using MySQL time.
   */
  public async markPublicationRetryable(
    db: Pick<PrismaDbClient, '$executeRaw'>,
    input: {
      reviewRunId: number;
      workerId: string;
      leaseVersion: number;
      retryDelayMs: number;
      summaryOnly: boolean;
      summaryMarkdown?: string;
      error: unknown;
    },
  ): Promise<boolean> {
    const sanitized = sanitizeErrorForPersistence(input.error, 500);
    const delayMicros = toBoundedMicros(input.retryDelayMs, 60_000, MAX_RETRY_DELAY_MS);
    const errorCode = sanitized.code.slice(0, 64);
    const forceSummaryOnly = input.summaryOnly ? 1 : 0;
    const summaryUpdate =
      input.summaryMarkdown !== undefined
        ? Prisma.sql`\`summaryMarkdown\` = ${input.summaryMarkdown},`
        : Prisma.empty;

    const affected = await db.$executeRaw(Prisma.sql`
      UPDATE \`review_runs\`
      SET
        \`status\` = 'PUBLICATION_RETRYABLE',
        \`publishRetryAfterAt\` = DATE_ADD(UTC_TIMESTAMP(3), INTERVAL ${delayMicros} MICROSECOND),
        \`publishSummaryOnly\` = CASE WHEN ${forceSummaryOnly} = 1 THEN 1 ELSE \`publishSummaryOnly\` END,
        ${summaryUpdate}
        \`workerId\` = NULL,
        \`leaseExpiresAt\` = NULL,
        \`errorCode\` = ${errorCode},
        \`errorMessage\` = ${sanitized.message},
        \`updatedAt\` = UTC_TIMESTAMP(3)
      WHERE \`id\` = ${input.reviewRunId}
        AND \`status\` = 'PROCESSING'
        AND \`workerId\` = ${input.workerId}
        AND \`leaseVersion\` = ${input.leaseVersion}
        AND \`leaseExpiresAt\` IS NOT NULL
        AND \`leaseExpiresAt\` > UTC_TIMESTAMP(3)
    `);
    return affected === 1;
  }

  /**
   * Transitions a run to PUBLICATION_UNCERTAIN while preserving `publishAttemptedAt`,
   * `publishAttemptCount`, and `publishSummaryOnly` under active lease fencing.
   */
  public async markPublicationUncertain(
    db: Pick<PrismaDbClient, '$executeRaw'>,
    input: {
      reviewRunId: number;
      workerId: string;
      leaseVersion: number;
      error: unknown;
    },
  ): Promise<boolean> {
    const sanitized = sanitizeErrorForPersistence(input.error, 500);
    const errorCode = sanitized.code.slice(0, 64);
    const affected = await db.$executeRaw(Prisma.sql`
      UPDATE \`review_runs\`
      SET
        \`status\` = 'PUBLICATION_UNCERTAIN',
        \`publishRetryAfterAt\` = NULL,
        \`workerId\` = NULL,
        \`leaseExpiresAt\` = NULL,
        \`errorCode\` = ${errorCode},
        \`errorMessage\` = ${sanitized.message},
        \`updatedAt\` = UTC_TIMESTAMP(3)
      WHERE \`id\` = ${input.reviewRunId}
        AND \`status\` = 'PROCESSING'
        AND \`workerId\` = ${input.workerId}
        AND \`leaseVersion\` = ${input.leaseVersion}
        AND \`leaseExpiresAt\` IS NOT NULL
        AND \`leaseExpiresAt\` > UTC_TIMESTAMP(3)
    `);
    return affected === 1;
  }

  /**
   * Atomically finalizes a review run as COMPLETED or PARTIAL_COMPLETED with active lease fencing
   * (`status='PROCESSING'`, `workerId`, `leaseVersion`, `leaseExpiresAt > UTC_TIMESTAMP(3)`).
   */
  public async markCompleted(
    prisma: Pick<PrismaDbClient, 'reviewFinding' | '$executeRaw'> & {
      $transaction?: <T>(fn: (tx: Prisma.TransactionClient) => Promise<T>) => Promise<T>;
    },
    input: {
      reviewRunId: number;
      workerId: string;
      leaseVersion: number;
      status: 'COMPLETED' | 'PARTIAL_COMPLETED';
      githubReviewId: bigint;
      summaryMarkdown?: string;
      publishedInlineFingerprints?: ReadonlyArray<string>;
      commentIdByFingerprint?: ReadonlyMap<string, bigint>;
    },
  ): Promise<boolean> {
    const summaryUpdate =
      input.summaryMarkdown !== undefined
        ? Prisma.sql`\`summaryMarkdown\` = ${input.summaryMarkdown},`
        : Prisma.empty;

    const runComplete = async (
      db: Pick<PrismaDbClient, 'reviewFinding' | '$executeRaw'>,
    ): Promise<boolean> => {
      const affected = await db.$executeRaw(Prisma.sql`
        UPDATE \`review_runs\`
        SET
          \`status\` = ${input.status},
          \`githubReviewId\` = ${input.githubReviewId},
          ${summaryUpdate}
          \`publishRetryAfterAt\` = NULL,
          \`workerId\` = NULL,
          \`leaseExpiresAt\` = NULL,
          \`errorCode\` = NULL,
          \`errorMessage\` = NULL,
          \`completedAt\` = UTC_TIMESTAMP(3),
          \`updatedAt\` = UTC_TIMESTAMP(3)
        WHERE \`id\` = ${input.reviewRunId}
          AND \`status\` = 'PROCESSING'
          AND \`workerId\` = ${input.workerId}
          AND \`leaseVersion\` = ${input.leaseVersion}
          AND \`leaseExpiresAt\` IS NOT NULL
          AND \`leaseExpiresAt\` > UTC_TIMESTAMP(3)
      `);
      if (affected !== 1) {
        return false;
      }

      if (input.publishedInlineFingerprints && input.publishedInlineFingerprints.length > 0) {
        for (const fingerprint of input.publishedInlineFingerprints) {
          const githubCommentId = input.commentIdByFingerprint?.get(fingerprint);
          await db.reviewFinding.updateMany({
            where: {
              reviewRunId: input.reviewRunId,
              fingerprint,
            },
            data: {
              publishedInline: true,
              ...(githubCommentId !== undefined ? { githubCommentId } : {}),
            },
          });
        }
      }

      return true;
    };

    if (typeof prisma.$transaction === 'function') {
      return prisma.$transaction((tx) => runComplete(tx));
    }
    return runComplete(prisma);
  }

  public async markSkipped(
    db: Pick<PrismaDbClient, '$executeRaw'>,
    input: {
      reviewRunId: number;
      workerId: string;
      leaseVersion: number;
      reasonCode: string;
      reasonMessage: string;
    },
  ): Promise<boolean> {
    const sanitized = sanitizeErrorForPersistence(new Error(input.reasonMessage), 500);
    const errorCode = input.reasonCode.slice(0, 64);
    const affected = await db.$executeRaw(Prisma.sql`
      UPDATE \`review_runs\`
      SET
        \`status\` = 'SKIPPED',
        \`publishRetryAfterAt\` = NULL,
        \`workerId\` = NULL,
        \`leaseExpiresAt\` = NULL,
        \`errorCode\` = ${errorCode},
        \`errorMessage\` = ${sanitized.message},
        \`completedAt\` = UTC_TIMESTAMP(3),
        \`updatedAt\` = UTC_TIMESTAMP(3)
      WHERE \`id\` = ${input.reviewRunId}
        AND \`status\` = 'PROCESSING'
        AND \`workerId\` = ${input.workerId}
        AND \`leaseVersion\` = ${input.leaseVersion}
        AND \`leaseExpiresAt\` IS NOT NULL
        AND \`leaseExpiresAt\` > UTC_TIMESTAMP(3)
    `);
    return affected === 1;
  }

  public async markFailed(
    db: Pick<PrismaDbClient, '$executeRaw'>,
    input: {
      reviewRunId: number;
      workerId: string;
      leaseVersion: number;
      retryable: boolean;
      error: unknown;
    },
  ): Promise<boolean> {
    const sanitized = sanitizeErrorForPersistence(input.error, 500);
    const errorCode = sanitized.code.slice(0, 64);
    const targetStatus: ReviewRunStatus = input.retryable ? 'FAILED_RETRYABLE' : 'FAILED_PERMANENT';
    const affected = await db.$executeRaw(Prisma.sql`
      UPDATE \`review_runs\`
      SET
        \`status\` = ${targetStatus},
        \`publishRetryAfterAt\` = NULL,
        \`workerId\` = NULL,
        \`leaseExpiresAt\` = NULL,
        \`errorCode\` = ${errorCode},
        \`errorMessage\` = ${sanitized.message},
        \`updatedAt\` = UTC_TIMESTAMP(3)
      WHERE \`id\` = ${input.reviewRunId}
        AND \`status\` = 'PROCESSING'
        AND \`workerId\` = ${input.workerId}
        AND \`leaseVersion\` = ${input.leaseVersion}
        AND \`leaseExpiresAt\` IS NOT NULL
        AND \`leaseExpiresAt\` > UTC_TIMESTAMP(3)
    `);
    return affected === 1;
  }
}
