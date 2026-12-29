import type { PrismaClient } from '@prisma/client';
import type { Logger } from 'pino';
import { z } from 'zod';
import type {
  PersistReviewFindingInput,
  ReviewFindingRecord,
  ReviewRunRecord,
  ReviewRunRepository,
} from '../../database/repositories/review-run.repository.js';
import type { InstallationConcurrencyLimiter } from '../../queue/installation-limiter.js';
import type {
  PinnedFileContextDto,
  PrReviewJobPayload,
  SelectedReviewFile,
  SkippedFileRecord,
} from '../../types/review.types.js';
import { DECIMAL_STRING_REGEX } from '../../utils/bigint.js';
import { sanitizeErrorForPersistence } from '../../utils/error-sanitizer.js';
import {
  AppError,
  ConfigurationError,
  NonRetryableError,
  RetryableError,
} from '../../utils/errors.js';
import { analyzeSelectedReviewFiles } from '../analysis/index.js';
import type { StaticAnalysisFinding } from '../analysis/analysis.types.js';
import { GitHubRateLimitError } from '../github/github-app.client.js';
import type { PrContextFetcher } from '../github/pr-context-fetcher.js';
import type { PrFetcher } from '../github/pr-fetcher.js';
import type { ReviewPublisher } from '../github/review-publisher.js';
import type { ValidatedAiFinding } from '../llm/ai.types.js';
import type { AiReviewEngine } from './ai-review-engine.js';
import { selectAndBudgetReviewFiles, type ReviewResourceBudgets } from './file-filter.js';
import {
  buildReviewSummaryMarkdown,
  isDeferredSkipReason,
  prioritizeFindingsForInline,
  type UnifiedFindingCategory,
  type UnifiedFindingSeverity,
  type UnifiedReviewFinding,
} from './summary-builder.js';

const GIT_SHA_REGEX = /^[a-fA-F0-9]{7,64}$/;

export const prReviewPayloadSchema = z.object({
  eventType: z.literal('PR_REVIEW'),
  deliveryId: z.string().min(1),
  installationId: z.string().regex(DECIMAL_STRING_REGEX),
  githubRepoId: z.string().regex(DECIMAL_STRING_REGEX),
  repositoryFullName: z.string().min(1),
  owner: z.string().min(1),
  repo: z.string().min(1),
  isPrivate: z.boolean(),
  prNumber: z.number().int().positive(),
  expectedBaseSha: z.string().regex(GIT_SHA_REGEX),
  expectedHeadSha: z.string().regex(GIT_SHA_REGEX),
  prTitle: z.string(),
  parentPushId: z.string().optional(),
});

export class StaleReviewRunLeaseError extends RetryableError {
  constructor(message: string) {
    super(message, 'REVIEW_RUN_LEASE_LOST');
  }
}

export interface ReviewOrchestratorDependencies {
  prisma: PrismaClient;
  reviewRunRepo: ReviewRunRepository;
  prFetcher: Pick<PrFetcher, 'verifyPrDualShas' | 'fetchChangedFilesManifest'>;
  prContextFetcher: Pick<PrContextFetcher, 'fetchPinnedFileContent'>;
  aiReviewEngine: Pick<AiReviewEngine, 'reviewPullRequest'>;
  reviewPublisher: Pick<ReviewPublisher, 'reconcileExistingReview' | 'publishReview'>;
  installationLimiter: Pick<InstallationConcurrencyLimiter, 'withInstallationPermit'>;
  workerId: string;
  leaseTtlMs: number;
  budgets: ReviewResourceBudgets & {
    maxInlineCommentsPerReview: number;
    reviewDraftPrs: boolean;
  };
  logger: Logger;
}

export interface ReviewOrchestrationResult {
  status:
    | 'completed'
    | 'partial_completed'
    | 'reconciled'
    | 'already_completed'
    | 'superseded'
    | 'skipped'
    | 'skipped_terminal';
  reviewRunId: number;
  githubReviewId?: bigint;
  summaryOnlyFallback?: boolean;
}

function mapConfidenceScore(confidence: 'high' | 'medium' | 'low'): number {
  switch (confidence) {
    case 'high':
      return 0.9;
    case 'medium':
      return 0.6;
    case 'low':
      return 0.3;
  }
}

function toUpperSeverity(severity: 'critical' | 'high' | 'medium' | 'low'): UnifiedFindingSeverity {
  switch (severity) {
    case 'critical':
      return 'CRITICAL';
    case 'high':
      return 'HIGH';
    case 'medium':
      return 'MEDIUM';
    case 'low':
      return 'LOW';
  }
}

function toUpperCategory(
  category: 'security' | 'correctness' | 'reliability' | 'performance',
): UnifiedFindingCategory {
  switch (category) {
    case 'security':
      return 'SECURITY';
    case 'correctness':
      return 'CORRECTNESS';
    case 'reliability':
      return 'RELIABILITY';
    case 'performance':
      return 'PERFORMANCE';
  }
}

function buildUnifiedFindings(params: {
  staticFindings: ReadonlyArray<StaticAnalysisFinding>;
  aiFindings: ReadonlyArray<ValidatedAiFinding>;
  selectedFilesByPath: ReadonlyMap<string, SelectedReviewFile>;
}): { unified: UnifiedReviewFinding[]; staticUnified: UnifiedReviewFinding[] } {
  const isInlineEligible = (filePath: string, line: number): boolean => {
    const file = params.selectedFilesByPath.get(filePath);
    if (!file) {
      return false;
    }
    return file.parsedDiff.lineMap.validRightSideLines.has(line);
  };

  const seenFingerprints = new Set<string>();
  const staticUnified: UnifiedReviewFinding[] = [];
  for (const sf of params.staticFindings) {
    if (!params.selectedFilesByPath.has(sf.filePath) || seenFingerprints.has(sf.fingerprint)) {
      continue;
    }
    seenFingerprints.add(sf.fingerprint);
    staticUnified.push({
      fingerprint: sf.fingerprint,
      source: 'STATIC',
      ruleId: sf.ruleId,
      filePath: sf.filePath,
      line: sf.line,
      endLine: sf.endLine,
      severity: toUpperSeverity(sf.severity),
      category: toUpperCategory(sf.category),
      title: sf.title,
      description: sf.description,
      evidence: sf.evidence,
      recommendation: sf.recommendation,
      confidence: mapConfidenceScore(sf.confidence),
      inlineEligible: isInlineEligible(sf.filePath, sf.line),
      ...(sf.provenanceStatus !== undefined ? { provenanceStatus: sf.provenanceStatus } : {}),
    });
  }

  const aiUnified: UnifiedReviewFinding[] = [];
  for (const af of params.aiFindings) {
    if (!params.selectedFilesByPath.has(af.filePath) || seenFingerprints.has(af.fingerprint)) {
      continue;
    }
    seenFingerprints.add(af.fingerprint);
    aiUnified.push({
      fingerprint: af.fingerprint,
      source: 'AI',
      ruleId: null,
      filePath: af.filePath,
      line: af.line,
      endLine: af.endLine,
      severity: toUpperSeverity(af.severity),
      category: toUpperCategory(af.category),
      title: af.title,
      description: af.description,
      evidence: af.evidence,
      recommendation: af.recommendation,
      confidence: mapConfidenceScore(af.confidence),
      inlineEligible: isInlineEligible(af.filePath, af.line),
      provenanceStatus: 'introduced',
    });
  }

  return {
    unified: [...staticUnified, ...aiUnified],
    staticUnified,
  };
}

function toUnifiedFindingsFromPersisted(
  records: ReadonlyArray<ReviewFindingRecord>,
): UnifiedReviewFinding[] {
  return records.map((record) => ({
    fingerprint: record.fingerprint,
    source: record.source,
    ruleId: record.ruleId,
    filePath: record.filePath,
    line: record.line,
    endLine: record.endLine,
    severity: record.severity,
    category: record.category,
    title: record.title,
    description: record.description,
    evidence: record.evidence,
    recommendation: record.recommendation,
    confidence: record.confidence,
    inlineEligible: record.inlineEligible,
  }));
}

function toPersistFindings(
  findings: ReadonlyArray<UnifiedReviewFinding>,
): PersistReviewFindingInput[] {
  return findings.map((f) => ({
    fingerprint: f.fingerprint,
    source: f.source,
    ruleId: f.ruleId,
    filePath: f.filePath,
    line: f.line,
    endLine: f.endLine,
    severity: f.severity,
    category: f.category,
    title: f.title,
    description: f.description,
    evidence: f.evidence,
    recommendation: f.recommendation,
    confidence: f.confidence,
    inlineEligible: f.inlineEligible,
  }));
}

function parsePartialReasons(raw: unknown): string[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  return raw.filter((item): item is string => typeof item === 'string');
}

export interface ReviewExecutionMeta {
  jobId?: string;
  attemptsMade?: number;
}

function buildCorrelationLogFields(
  payload: z.infer<typeof prReviewPayloadSchema>,
  workerId: string,
  meta?: ReviewExecutionMeta & {
    reviewRunId?: number;
    leaseVersion?: number;
  },
): Record<string, string | number> {
  return {
    correlationId: payload.deliveryId,
    deliveryId: payload.deliveryId,
    installationId: payload.installationId,
    githubRepoId: payload.githubRepoId,
    prNumber: payload.prNumber,
    baseSha: payload.expectedBaseSha.toLowerCase(),
    headSha: payload.expectedHeadSha.toLowerCase(),
    workerId,
    ...(meta?.jobId !== undefined ? { jobId: meta.jobId } : {}),
    ...(meta?.attemptsMade !== undefined ? { attemptsMade: meta.attemptsMade } : {}),
    ...(meta?.reviewRunId !== undefined ? { reviewRunId: meta.reviewRunId } : {}),
    ...(meta?.leaseVersion !== undefined ? { leaseVersion: meta.leaseVersion } : {}),
  };
}

/**
 * End-to-end Milestone 6/6.1 Pull Request Review Orchestrator.
 * Enforces Zod payload validation, mandatory Redis installation concurrency permits,
 * MySQL `UTC_TIMESTAMP(3)`-authoritative lease fencing (`workerId` + `leaseVersion`),
 * pre-fetch & pre-publish dual-SHA verification, bounded static + AI review execution,
 * definitive rate-limit retry deferral (`PUBLICATION_RETRYABLE` preserving `publishSummaryOnly`),
 * reconciliation-first recovery (`PUBLICATION_UNCERTAIN`), and `COMMENT`-only publishing.
 */
export class ReviewOrchestrator {
  private readonly deps: ReviewOrchestratorDependencies;

  constructor(deps: ReviewOrchestratorDependencies) {
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- Runtime guard for untyped callers
    if (!deps.installationLimiter) {
      throw new ConfigurationError(
        'ReviewOrchestrator requires an installationLimiter; unguarded execution is forbidden',
      );
    }
    if (deps.workerId.trim().length === 0) {
      throw new ConfigurationError('ReviewOrchestrator requires a non-empty workerId');
    }
    this.deps = deps;
  }

  public async handle(
    rawPayload: PrReviewJobPayload,
    context?: { signal?: AbortSignal; jobId?: string; attemptsMade?: number },
  ): Promise<ReviewOrchestrationResult> {
    // Step 1: Validate incoming PR_REVIEW payload strictly with Zod.
    const parsed = prReviewPayloadSchema.safeParse(rawPayload);
    if (!parsed.success) {
      const details = parsed.error.issues
        .map((issue) => `${issue.path.join('.') || 'payload'}: ${issue.message}`)
        .join('; ');
      throw new NonRetryableError(`Invalid PR_REVIEW payload: ${details}`, 'INVALID_JOB', 400);
    }
    const payload = parsed.data;
    const meta: ReviewExecutionMeta = {
      ...(context?.jobId !== undefined ? { jobId: context.jobId } : {}),
      ...(context?.attemptsMade !== undefined ? { attemptsMade: context.attemptsMade } : {}),
    };

    return this.deps.installationLimiter.withInstallationPermit(
      payload.installationId,
      async (lockSignal) => {
        const effectiveSignal = context?.signal
          ? AbortSignal.any([context.signal, lockSignal])
          : lockSignal;
        return this.executeOrchestration(payload, meta, effectiveSignal);
      },
    );
  }

  private async executeOrchestration(
    payload: z.infer<typeof prReviewPayloadSchema>,
    meta: ReviewExecutionMeta,
    signal?: AbortSignal,
  ): Promise<ReviewOrchestrationResult> {
    signal?.throwIfAborted();

    const startedAtMs = Date.now();
    const expectedBaseSha = payload.expectedBaseSha.toLowerCase();
    const expectedHeadSha = payload.expectedHeadSha.toLowerCase();
    const baseLogFields = buildCorrelationLogFields(payload, this.deps.workerId, meta);

    this.deps.logger.info(baseLogFields, 'Starting PR review orchestration');

    const repositoryRecord = await this.deps.prisma.repository.findUnique({
      where: { githubRepoId: BigInt(payload.githubRepoId) },
      select: {
        id: true,
        isPrivate: true,
        installation: {
          select: {
            installationId: true,
          },
        },
      },
    });
    if (!repositoryRecord) {
      this.deps.logger.warn(
        {
          ...baseLogFields,
          errorCode: 'REPOSITORY_NOT_FOUND',
          durationMs: Date.now() - startedAtMs,
        },
        'PR review orchestration aborted: repository record not found',
      );
      throw new NonRetryableError(
        `Repository record missing for githubRepoId "${payload.githubRepoId}"`,
        'REPOSITORY_NOT_FOUND',
        404,
      );
    }

    // Cross-tenant isolation: verify the job's installationId matches the authoritative DB owner.
    if (repositoryRecord.installation.installationId !== BigInt(payload.installationId)) {
      this.deps.logger.warn(
        {
          ...baseLogFields,
          errorCode: 'INSTALLATION_REPO_MISMATCH',
          durationMs: Date.now() - startedAtMs,
        },
        'PR review orchestration rejected due to installation ownership mismatch',
      );
      throw new NonRetryableError(
        `Job installationId "${payload.installationId}" does not match owner installation for githubRepoId "${payload.githubRepoId}"`,
        'INSTALLATION_REPO_MISMATCH',
        403,
      );
    }

    // Fail-safe privacy classification: never downgrade a private repository to public via stale payload.
    const effectiveIsPrivate = repositoryRecord.isPrivate || payload.isPrivate;

    // Step 2: Atomically claim MySQL lease (MySQL UTC_TIMESTAMP(3) + monotonic leaseVersion).
    const claim = await this.deps.reviewRunRepo.claimLease(this.deps.prisma, {
      repositoryId: repositoryRecord.id,
      prNumber: payload.prNumber,
      baseSha: expectedBaseSha,
      headSha: expectedHeadSha,
      prTitle: payload.prTitle,
      workerId: this.deps.workerId,
      leaseTtlMs: this.deps.leaseTtlMs,
      includeUncertain: true,
      includePublicationRetryable: true,
    });

    if (!claim.claimed) {
      if (claim.reason === 'already_completed') {
        this.deps.logger.info(
          {
            ...baseLogFields,
            reviewRunId: claim.run.id,
            reason: claim.reason,
            durationMs: Date.now() - startedAtMs,
          },
          'Skipping PR review orchestration: run already completed',
        );
        return {
          status: 'already_completed',
          reviewRunId: claim.run.id,
          ...(claim.run.githubReviewId !== null && claim.run.githubReviewId !== undefined
            ? { githubReviewId: claim.run.githubReviewId }
            : {}),
        };
      }
      if (claim.reason === 'superseded') {
        this.deps.logger.info(
          {
            ...baseLogFields,
            reviewRunId: claim.run.id,
            reason: claim.reason,
            durationMs: Date.now() - startedAtMs,
          },
          'Skipping PR review orchestration: run already superseded',
        );
        return { status: 'superseded', reviewRunId: claim.run.id };
      }
      if (claim.reason === 'retry_not_due') {
        const retryAfterSeconds = Math.max(1, Math.ceil((claim.retryAfterMs ?? 1000) / 1000));
        this.deps.logger.info(
          {
            ...baseLogFields,
            reviewRunId: claim.run.id,
            reason: claim.reason,
            retryAfterSeconds,
            durationMs: Date.now() - startedAtMs,
          },
          'Deferring PR review orchestration until retry deadline',
        );
        throw new GitHubRateLimitError(
          `ReviewRun ${String(claim.run.id)} publication retry is deferred for ${String(retryAfterSeconds)}s`,
          { retryAfterSeconds, httpStatus: 429 },
        );
      }
      if (claim.reason === 'already_claimed') {
        this.deps.logger.warn(
          {
            ...baseLogFields,
            reviewRunId: claim.run.id,
            reason: claim.reason,
            durationMs: Date.now() - startedAtMs,
          },
          'Deferring PR review orchestration: lease currently held by another worker',
        );
        throw new RetryableError(
          `ReviewRun ${String(claim.run.id)} is currently leased by worker "${claim.run.workerId ?? 'unknown'}"`,
          'REVIEW_RUN_LEASE_HELD',
        );
      }
      this.deps.logger.info(
        {
          ...baseLogFields,
          reviewRunId: claim.run.id,
          reason: claim.reason,
          durationMs: Date.now() - startedAtMs,
        },
        'Skipping PR review orchestration: run in terminal state',
      );
      return { status: 'skipped_terminal', reviewRunId: claim.run.id };
    }

    const run = claim.run;
    const leaseVersion = run.leaseVersion;
    const runLogFields = buildCorrelationLogFields(payload, this.deps.workerId, {
      ...meta,
      reviewRunId: run.id,
      leaseVersion,
    });
    let finalized = false;
    let publishAttempted = false;

    try {
      // Confirmed definitively rejected rate-limit retry (PUBLICATION_RETRYABLE):
      // revalidate lease & dual-SHA, preserve publishSummaryOnly, and retry publication safely.
      if (claim.previousStatus === 'PUBLICATION_RETRYABLE') {
        this.deps.logger.info(
          { ...runLogFields, previousStatus: claim.previousStatus },
          'Resuming retryable PR review publication',
        );
        const retried = await this.handleRetryablePublication(
          run,
          leaseVersion,
          payload,
          expectedBaseSha,
          expectedHeadSha,
          meta,
          startedAtMs,
          signal,
        );
        finalized = true;
        return retried;
      }

      // If any prior non-retryable attempt stamped publishAttemptedAt (e.g., PUBLICATION_UNCERTAIN
      // or crashed PROCESSING takeover), ALWAYS reconcile first before doing anything else.
      if (run.publishAttemptedAt !== null && run.publishAttemptedAt !== undefined) {
        this.deps.logger.info(
          { ...runLogFields, previousStatus: claim.previousStatus },
          'Attempting 4-factor reconciliation for previously attempted publication',
        );
        const recovered = await this.handleUncertainRecovery(
          run,
          leaseVersion,
          payload,
          expectedBaseSha,
          expectedHeadSha,
          meta,
          startedAtMs,
          signal,
        );
        finalized = true;
        return recovered;
      }

      // Step 3: Pre-fetch dual-SHA verification.
      const preVerify = await this.deps.prFetcher.verifyPrDualShas({
        installationId: payload.installationId,
        owner: payload.owner,
        repo: payload.repo,
        prNumber: payload.prNumber,
        expectedBaseSha,
        expectedHeadSha,
        githubRepoId: payload.githubRepoId,
        ...(signal ? { signal } : {}),
      });

      if (preVerify.status === 'SUPERSEDED') {
        const marked = await this.deps.reviewRunRepo.markSuperseded(this.deps.prisma, {
          reviewRunId: run.id,
          workerId: this.deps.workerId,
          leaseVersion,
          supersededByBaseSha: preVerify.actualBaseSha,
          supersededByHeadSha: preVerify.actualHeadSha,
        });
        if (!marked) {
          throw new StaleReviewRunLeaseError(
            `Lost lease on ReviewRun ${String(run.id)} while marking pre-fetch SUPERSEDED`,
          );
        }
        finalized = true;
        this.deps.logger.info(
          {
            ...runLogFields,
            stage: 'pre_fetch',
            actualBaseSha: preVerify.actualBaseSha,
            actualHeadSha: preVerify.actualHeadSha,
            durationMs: Date.now() - startedAtMs,
          },
          'PR review run superseded due to dual-SHA drift before fetch',
        );
        return { status: 'superseded', reviewRunId: run.id };
      }

      const pr = preVerify.pr;
      if (pr.state === 'closed' || (pr.draft && !this.deps.budgets.reviewDraftPrs)) {
        const reasonCode = pr.state === 'closed' ? 'PR_CLOSED' : 'DRAFT_PR_SKIPPED';
        const reasonMsg =
          pr.state === 'closed'
            ? 'Pull request is closed; skipping review.'
            : 'Draft pull request skipped per REVIEW_DRAFT_PRS=false.';
        const skipped = await this.deps.reviewRunRepo.markSkipped(this.deps.prisma, {
          reviewRunId: run.id,
          workerId: this.deps.workerId,
          leaseVersion,
          reasonCode,
          reasonMessage: reasonMsg,
        });
        if (!skipped) {
          throw new StaleReviewRunLeaseError(
            `Lost lease on ReviewRun ${String(run.id)} while marking SKIPPED`,
          );
        }
        finalized = true;
        this.deps.logger.info(
          {
            ...runLogFields,
            stage: 'pre_fetch',
            reasonCode,
            durationMs: Date.now() - startedAtMs,
          },
          'PR review run skipped',
        );
        return { status: 'skipped', reviewRunId: run.id };
      }

      // Step 4: Fetch bounded changed-files manifest and commit-pinned file contexts.
      const manifestOutcome = await this.deps.prFetcher.fetchChangedFilesManifest({
        installationId: payload.installationId,
        owner: payload.owner,
        repo: payload.repo,
        prNumber: payload.prNumber,
        expectedBaseSha,
        expectedHeadSha,
        githubRepoId: payload.githubRepoId,
        ...(signal ? { signal } : {}),
      });

      if (manifestOutcome.status === 'SUPERSEDED') {
        const marked = await this.deps.reviewRunRepo.markSuperseded(this.deps.prisma, {
          reviewRunId: run.id,
          workerId: this.deps.workerId,
          leaseVersion,
          supersededByBaseSha: manifestOutcome.actualBaseSha,
          supersededByHeadSha: manifestOutcome.actualHeadSha,
        });
        if (!marked) {
          throw new StaleReviewRunLeaseError(
            `Lost lease on ReviewRun ${String(run.id)} while marking manifest-drift SUPERSEDED`,
          );
        }
        finalized = true;
        this.deps.logger.info(
          {
            ...runLogFields,
            stage: 'manifest',
            actualBaseSha: manifestOutcome.actualBaseSha,
            actualHeadSha: manifestOutcome.actualHeadSha,
            durationMs: Date.now() - startedAtMs,
          },
          'PR review run superseded due to dual-SHA drift during manifest fetch',
        );
        return { status: 'superseded', reviewRunId: run.id };
      }

      const manifest = manifestOutcome.manifest;
      const manifestPaths = new Set(manifest.files.map((f) => f.filePath));
      const initialSelection = selectAndBudgetReviewFiles({
        files: manifest.files,
        manifestTruncatedByGitHubLimit: manifest.manifestTruncatedByGitHubLimit,
        budgets: this.deps.budgets,
      });

      const pinnedContexts = new Map<string, PinnedFileContextDto>();
      for (const candidate of initialSelection.selectedFiles) {
        signal?.throwIfAborted();
        if (candidate.changedFile.status === 'removed') {
          continue;
        }
        await this.ensureLeaseRenewed(run.id, leaseVersion);
        try {
          const fileContext = await this.deps.prContextFetcher.fetchPinnedFileContent({
            installationId: payload.installationId,
            owner: payload.owner,
            repo: payload.repo,
            filePath: candidate.filePath,
            expectedHeadSha,
            manifestPaths,
            ...(signal ? { signal } : {}),
          });
          pinnedContexts.set(candidate.filePath, fileContext);
        } catch (err) {
          if (err instanceof AppError && !err.isRetryable) {
            this.deps.logger.warn(
              {
                reviewRunId: run.id,
                prNumber: payload.prNumber,
                filePath: candidate.filePath,
                errorCode: err.code,
              },
              'Skipping pinned file context after non-retryable GitHub content error',
            );
            continue;
          }
          throw err;
        }
      }

      const finalSelection = selectAndBudgetReviewFiles({
        files: manifest.files,
        manifestTruncatedByGitHubLimit: manifest.manifestTruncatedByGitHubLimit,
        budgets: this.deps.budgets,
        pinnedContexts,
      });

      // Step 5: Run deterministic syntax-only Tier-1 static analysis (never blocked by AI failures).
      signal?.throwIfAborted();
      const staticResult = analyzeSelectedReviewFiles(finalSelection.selectedFiles);

      // Step 6: Run standalone AI review engine (enforces all authorization/redaction/budget/breaker gates).
      await this.ensureLeaseRenewed(run.id, leaseVersion);
      const aiResult = await this.deps.aiReviewEngine.reviewPullRequest({
        pr: manifest.pr,
        selectedFiles: finalSelection.selectedFiles,
        staticFindings: staticResult.findings,
        installationId: payload.installationId,
        isPrivate: effectiveIsPrivate,
        ...(signal ? { signal } : {}),
      });

      // Step 7: Combine, verify manifest/diff eligibility, deduplicate, and prioritize inline comments.
      const selectedByPath = new Map(finalSelection.selectedFiles.map((f) => [f.filePath, f]));
      const { unified, staticUnified } = buildUnifiedFindings({
        staticFindings: staticResult.findings,
        aiFindings: aiResult.findings,
        selectedFilesByPath: selectedByPath,
      });

      const prioritized = prioritizeFindingsForInline(
        unified,
        this.deps.budgets.maxInlineCommentsPerReview,
      );

      const skippedRecords: SkippedFileRecord[] = [];
      const deferredRecords: SkippedFileRecord[] = [];
      for (const rec of finalSelection.skippedFiles) {
        if (isDeferredSkipReason(rec.reason)) {
          deferredRecords.push(rec);
        } else {
          skippedRecords.push(rec);
        }
      }
      for (const excluded of aiResult.excludedFiles) {
        if (!deferredRecords.some((r) => r.filePath === excluded.filePath)) {
          deferredRecords.push({
            filePath: excluded.filePath,
            reason: 'ai_token_budget_exceeded',
            patchBytes: 0,
          });
        }
      }

      const combinedPartialReasons = [
        ...new Set([...finalSelection.partialReasons, ...aiResult.partialReasons]),
      ];
      const filesDiscovered = Math.max(manifest.pr.changedFilesCount, manifest.files.length);
      const isPartial =
        finalSelection.isPartial ||
        aiResult.isPartial ||
        manifest.manifestTruncatedByGitHubLimit ||
        deferredRecords.length > 0 ||
        staticResult.skippedFileCount > 0;

      const makeSummary = (options: {
        inlineCount: number;
        overflow: ReadonlyArray<UnifiedReviewFinding>;
        summaryOnlyFallback?: boolean;
        summaryOnlyReason?: string | null;
      }): string =>
        buildReviewSummaryMarkdown({
          reviewRunId: run.id,
          prTitle: manifest.pr.title,
          baseBranch: manifest.pr.baseBranch,
          headBranch: manifest.pr.headBranch,
          baseSha: expectedBaseSha,
          headSha: expectedHeadSha,
          filesDiscovered,
          filesReviewed: staticResult.analyzedFileCount,
          skippedFiles: skippedRecords,
          deferredFiles: deferredRecords,
          manifestTruncatedByGitHubLimit: manifest.manifestTruncatedByGitHubLimit,
          isPartial,
          partialReasons: combinedPartialReasons,
          staticFindings: staticUnified,
          aiStatus: aiResult.status,
          aiModel: aiResult.model,
          aiSummary: aiResult.summary,
          aiErrorCode: aiResult.errorCode,
          aiErrorMessage: aiResult.errorMessage,
          inlineFindingsCount: options.inlineCount,
          maxInlineCommentsPerReview: this.deps.budgets.maxInlineCommentsPerReview,
          overflowFindings: options.overflow,
          ...(options.summaryOnlyFallback !== undefined
            ? { summaryOnlyFallback: options.summaryOnlyFallback }
            : {}),
          ...(options.summaryOnlyReason !== undefined
            ? { summaryOnlyReason: options.summaryOnlyReason }
            : {}),
        });

      const summaryBody = makeSummary({
        inlineCount: prioritized.inlineFindings.length,
        overflow: prioritized.overflowFindings,
        summaryOnlyFallback: false,
      });

      // Step 8: Persist findings and summary transactionally under active worker lease fence.
      const persisted = await this.deps.reviewRunRepo.persistAnalysisAndSummary(this.deps.prisma, {
        reviewRunId: run.id,
        workerId: this.deps.workerId,
        leaseVersion,
        aiStatus: aiResult.prismaStatus,
        filesTotal: filesDiscovered,
        filesReviewed: staticResult.analyzedFileCount,
        filesSkipped: skippedRecords.length + deferredRecords.length,
        isPartial,
        partialReasons: combinedPartialReasons,
        summaryMarkdown: summaryBody,
        findings: toPersistFindings(unified),
      });
      if (!persisted) {
        throw new StaleReviewRunLeaseError(
          `Lost lease on ReviewRun ${String(run.id)} before persisting findings and summary`,
        );
      }

      this.deps.logger.info(
        {
          ...runLogFields,
          stage: 'analysis_persisted',
          aiStatus: aiResult.prismaStatus,
          filesDiscovered,
          filesReviewed: staticResult.analyzedFileCount,
          filesSkipped: skippedRecords.length + deferredRecords.length,
          staticFindingCount: staticUnified.length,
          aiFindingCount: unified.length - staticUnified.length,
          isPartial,
          durationMs: Date.now() - startedAtMs,
        },
        'Persisted PR review analysis findings and summary',
      );

      // Step 9: Pre-publish dual-SHA verification immediately before publishing.
      await this.ensureLeaseRenewed(run.id, leaseVersion);
      signal?.throwIfAborted();
      const postVerify = await this.deps.prFetcher.verifyPrDualShas({
        installationId: payload.installationId,
        owner: payload.owner,
        repo: payload.repo,
        prNumber: payload.prNumber,
        expectedBaseSha,
        expectedHeadSha,
        githubRepoId: payload.githubRepoId,
        ...(signal ? { signal } : {}),
      });

      if (postVerify.status === 'SUPERSEDED') {
        const marked = await this.deps.reviewRunRepo.markSuperseded(this.deps.prisma, {
          reviewRunId: run.id,
          workerId: this.deps.workerId,
          leaseVersion,
          supersededByBaseSha: postVerify.actualBaseSha,
          supersededByHeadSha: postVerify.actualHeadSha,
        });
        if (!marked) {
          throw new StaleReviewRunLeaseError(
            `Lost lease on ReviewRun ${String(run.id)} while marking pre-publish SUPERSEDED`,
          );
        }
        finalized = true;
        this.deps.logger.info(
          {
            ...runLogFields,
            stage: 'pre_publish',
            actualBaseSha: postVerify.actualBaseSha,
            actualHeadSha: postVerify.actualHeadSha,
            durationMs: Date.now() - startedAtMs,
          },
          'PR review run superseded due to dual-SHA drift before publish',
        );
        return { status: 'superseded', reviewRunId: run.id };
      }

      if (postVerify.pr.state === 'closed') {
        const skipped = await this.deps.reviewRunRepo.markSkipped(this.deps.prisma, {
          reviewRunId: run.id,
          workerId: this.deps.workerId,
          leaseVersion,
          reasonCode: 'PR_CLOSED_BEFORE_PUBLISH',
          reasonMessage: 'Pull request was closed prior to review publication.',
        });
        if (!skipped) {
          throw new StaleReviewRunLeaseError(
            `Lost lease on ReviewRun ${String(run.id)} while marking PR_CLOSED_BEFORE_PUBLISH`,
          );
        }
        finalized = true;
        this.deps.logger.info(
          {
            ...runLogFields,
            stage: 'pre_publish',
            reasonCode: 'PR_CLOSED_BEFORE_PUBLISH',
            durationMs: Date.now() - startedAtMs,
          },
          'PR review run skipped prior to publication',
        );
        return { status: 'skipped', reviewRunId: run.id };
      }

      // Step 10: Write-ahead publishAttemptedAt + safe COMMENT-only publish + rate-limit/reconcile handling.
      const stamped = await this.deps.reviewRunRepo.markPublishAttempted(this.deps.prisma, {
        reviewRunId: run.id,
        workerId: this.deps.workerId,
        leaseVersion,
      });
      if (!stamped) {
        throw new StaleReviewRunLeaseError(
          `Lost lease on ReviewRun ${String(run.id)} before write-ahead publishAttemptedAt stamp`,
        );
      }
      publishAttempted = true;

      const publishOutcome = await this.deps.reviewPublisher.publishReview({
        installationId: payload.installationId,
        owner: payload.owner,
        repo: payload.repo,
        prNumber: payload.prNumber,
        reviewRunId: run.id,
        expectedBaseSha,
        expectedHeadSha,
        summaryBody,
        inlineFindings: prioritized.inlineFindings,
        buildSummaryOnlyBody: (reason) =>
          makeSummary({
            inlineCount: 0,
            overflow: unified,
            summaryOnlyFallback: true,
            summaryOnlyReason: reason,
          }),
        onSummaryOnlyFallback: async (fallbackBody) => {
          const saved = await this.deps.reviewRunRepo.markPublishSummaryOnly(this.deps.prisma, {
            reviewRunId: run.id,
            workerId: this.deps.workerId,
            leaseVersion,
            summaryMarkdown: fallbackBody,
          });
          if (!saved) {
            throw new StaleReviewRunLeaseError(
              `Lost lease on ReviewRun ${String(run.id)} before HTTP 422 summary-only fallback`,
            );
          }
        },
        ...(signal ? { signal } : {}),
      });

      const outcome = await this.finalizePublishOutcome({
        runId: run.id,
        leaseVersion,
        isPartial,
        payload,
        expectedBaseSha,
        expectedHeadSha,
        publishOutcome,
        meta,
        startedAtMs,
      });
      finalized = true;
      return outcome;
    } catch (err) {
      const sanitized = sanitizeErrorForPersistence(err, 250);
      const durationMs = Date.now() - startedAtMs;
      if (err instanceof StaleReviewRunLeaseError) {
        this.deps.logger.warn(
          {
            ...runLogFields,
            errorCode: sanitized.code,
            message: sanitized.message,
            publishAttempted,
            durationMs,
          },
          'Aborted PR review orchestration after losing active worker lease',
        );
        throw err;
      }

      if (!finalized) {
        if (publishAttempted) {
          this.deps.logger.warn(
            {
              ...runLogFields,
              errorCode: sanitized.code,
              message: sanitized.message,
              status: 'PUBLICATION_UNCERTAIN',
              durationMs,
            },
            'PR review publication failed with uncertain outcome; marked for reconciliation',
          );
          await this.deps.reviewRunRepo.markPublicationUncertain(this.deps.prisma, {
            reviewRunId: run.id,
            workerId: this.deps.workerId,
            leaseVersion,
            error: err,
          });
          throw err;
        }

        if (err instanceof GitHubRateLimitError) {
          this.deps.logger.warn(
            {
              ...runLogFields,
              errorCode: sanitized.code,
              message: sanitized.message,
              retryAfterSeconds: err.retryAfterSeconds,
              retryable: true,
              durationMs,
            },
            'PR review orchestration deferred by GitHub rate limit',
          );
          await this.deps.reviewRunRepo.markFailed(this.deps.prisma, {
            reviewRunId: run.id,
            workerId: this.deps.workerId,
            leaseVersion,
            retryable: true,
            error: err,
          });
          throw err;
        }

        const isRetryable = err instanceof AppError ? err.isRetryable : true;
        this.deps.logger[isRetryable ? 'warn' : 'error'](
          {
            ...runLogFields,
            errorCode: sanitized.code,
            message: sanitized.message,
            retryable: isRetryable,
            durationMs,
          },
          isRetryable
            ? 'PR review orchestration failed with retryable error'
            : 'PR review orchestration failed with non-retryable error',
        );
        await this.deps.reviewRunRepo.markFailed(this.deps.prisma, {
          reviewRunId: run.id,
          workerId: this.deps.workerId,
          leaseVersion,
          retryable: isRetryable,
          error: err,
        });
      }
      throw err;
    }
  }

  private async handleRetryablePublication(
    run: ReviewRunRecord,
    leaseVersion: number,
    payload: z.infer<typeof prReviewPayloadSchema>,
    expectedBaseSha: string,
    expectedHeadSha: string,
    meta: ReviewExecutionMeta,
    startedAtMs: number,
    signal?: AbortSignal,
  ): Promise<ReviewOrchestrationResult> {
    await this.ensureLeaseRenewed(run.id, leaseVersion);
    signal?.throwIfAborted();

    // Always re-verify both SHAs before retrying publication.
    const verify = await this.deps.prFetcher.verifyPrDualShas({
      installationId: payload.installationId,
      owner: payload.owner,
      repo: payload.repo,
      prNumber: payload.prNumber,
      expectedBaseSha,
      expectedHeadSha,
      githubRepoId: payload.githubRepoId,
      ...(signal ? { signal } : {}),
    });

    if (verify.status === 'SUPERSEDED') {
      const marked = await this.deps.reviewRunRepo.markSuperseded(this.deps.prisma, {
        reviewRunId: run.id,
        workerId: this.deps.workerId,
        leaseVersion,
        supersededByBaseSha: verify.actualBaseSha,
        supersededByHeadSha: verify.actualHeadSha,
      });
      if (!marked) {
        throw new StaleReviewRunLeaseError(
          `Lost lease on ReviewRun ${String(run.id)} while marking retry SUPERSEDED`,
        );
      }
      return { status: 'superseded', reviewRunId: run.id };
    }

    if (verify.pr.state === 'closed') {
      const skipped = await this.deps.reviewRunRepo.markSkipped(this.deps.prisma, {
        reviewRunId: run.id,
        workerId: this.deps.workerId,
        leaseVersion,
        reasonCode: 'PR_CLOSED_BEFORE_PUBLISH_RETRY',
        reasonMessage: 'Pull request was closed prior to retrying rate-limited publication.',
      });
      if (!skipped) {
        throw new StaleReviewRunLeaseError(
          `Lost lease on ReviewRun ${String(run.id)} while marking retry SKIPPED`,
        );
      }
      return { status: 'skipped', reviewRunId: run.id };
    }

    const persistedRecords = await this.deps.reviewRunRepo.getPersistedFindings(
      this.deps.prisma,
      run.id,
    );
    const unified = toUnifiedFindingsFromPersisted(persistedRecords);
    const summaryOnlyMode = run.publishSummaryOnly === true;
    const prioritized = summaryOnlyMode
      ? { inlineFindings: [], overflowFindings: unified }
      : prioritizeFindingsForInline(unified, this.deps.budgets.maxInlineCommentsPerReview);

    const buildSummaryFromPersisted = (options: {
      inlineCount: number;
      overflow: ReadonlyArray<UnifiedReviewFinding>;
      summaryOnlyFallback: boolean;
      summaryOnlyReason: string | null;
    }): string => {
      const staticOnly = unified.filter((f) => f.source === 'STATIC');
      return buildReviewSummaryMarkdown({
        reviewRunId: run.id,
        prTitle: verify.pr.title,
        baseBranch: verify.pr.baseBranch,
        headBranch: verify.pr.headBranch,
        baseSha: expectedBaseSha,
        headSha: expectedHeadSha,
        filesDiscovered: run.filesTotal,
        filesReviewed: run.filesReviewed,
        skippedFiles: [],
        deferredFiles: [],
        manifestTruncatedByGitHubLimit: parsePartialReasons(run.partialReasonsJson).includes(
          'github_manifest_3000_limit',
        ),
        isPartial: run.isPartial,
        partialReasons: parsePartialReasons(run.partialReasonsJson),
        staticFindings: staticOnly,
        aiStatus:
          run.aiStatus === 'SUCCESS'
            ? 'SUCCESS'
            : run.aiStatus === 'DISABLED'
              ? 'DISABLED'
              : run.aiStatus === 'SKIPPED'
                ? 'SKIPPED'
                : 'FAILED',
        aiModel: null,
        aiSummary: null,
        aiErrorCode: null,
        aiErrorMessage: null,
        inlineFindingsCount: options.inlineCount,
        maxInlineCommentsPerReview: this.deps.budgets.maxInlineCommentsPerReview,
        overflowFindings: options.overflow,
        summaryOnlyFallback: options.summaryOnlyFallback,
        summaryOnlyReason: options.summaryOnlyReason,
      });
    };

    const summaryBody =
      run.summaryMarkdown && run.summaryMarkdown.trim().length > 0
        ? run.summaryMarkdown
        : buildSummaryFromPersisted({
            inlineCount: prioritized.inlineFindings.length,
            overflow: prioritized.overflowFindings,
            summaryOnlyFallback: summaryOnlyMode,
            summaryOnlyReason: summaryOnlyMode
              ? 'GitHub previously rejected inline diff comments with HTTP 422.'
              : null,
          });

    const stamped = await this.deps.reviewRunRepo.markPublishAttempted(this.deps.prisma, {
      reviewRunId: run.id,
      workerId: this.deps.workerId,
      leaseVersion,
      summaryOnly: summaryOnlyMode,
    });
    if (!stamped) {
      throw new StaleReviewRunLeaseError(
        `Lost lease on ReviewRun ${String(run.id)} before retrying rate-limited publication`,
      );
    }

    let publishOutcome: Awaited<ReturnType<ReviewPublisher['publishReview']>>;
    try {
      publishOutcome = await this.deps.reviewPublisher.publishReview({
        installationId: payload.installationId,
        owner: payload.owner,
        repo: payload.repo,
        prNumber: payload.prNumber,
        reviewRunId: run.id,
        expectedBaseSha,
        expectedHeadSha,
        summaryBody,
        inlineFindings: prioritized.inlineFindings,
        summaryOnlyFallback: summaryOnlyMode,
        buildSummaryOnlyBody: (reason) =>
          buildSummaryFromPersisted({
            inlineCount: 0,
            overflow: unified,
            summaryOnlyFallback: true,
            summaryOnlyReason: reason,
          }),
        onSummaryOnlyFallback: async (fallbackBody) => {
          const saved = await this.deps.reviewRunRepo.markPublishSummaryOnly(this.deps.prisma, {
            reviewRunId: run.id,
            workerId: this.deps.workerId,
            leaseVersion,
            summaryMarkdown: fallbackBody,
          });
          if (!saved) {
            throw new StaleReviewRunLeaseError(
              `Lost lease on ReviewRun ${String(run.id)} before HTTP 422 summary-only fallback`,
            );
          }
        },
        ...(signal ? { signal } : {}),
      });
    } catch (err) {
      if (err instanceof StaleReviewRunLeaseError) {
        throw err;
      }
      await this.deps.reviewRunRepo.markPublicationUncertain(this.deps.prisma, {
        reviewRunId: run.id,
        workerId: this.deps.workerId,
        leaseVersion,
        error: err,
      });
      throw err;
    }

    return this.finalizePublishOutcome({
      runId: run.id,
      leaseVersion,
      isPartial: run.isPartial,
      payload,
      expectedBaseSha,
      expectedHeadSha,
      publishOutcome,
      meta,
      startedAtMs,
    });
  }

  private async finalizePublishOutcome(params: {
    runId: number;
    leaseVersion: number;
    isPartial: boolean;
    payload: z.infer<typeof prReviewPayloadSchema>;
    expectedBaseSha: string;
    expectedHeadSha: string;
    publishOutcome: Awaited<ReturnType<ReviewPublisher['publishReview']>>;
    meta: ReviewExecutionMeta;
    startedAtMs: number;
  }): Promise<ReviewOrchestrationResult> {
    const { publishOutcome } = params;
    const outcomeLogFields = buildCorrelationLogFields(params.payload, this.deps.workerId, {
      ...params.meta,
      reviewRunId: params.runId,
      leaseVersion: params.leaseVersion,
    });

    if (publishOutcome.status === 'rate_limited') {
      const retryAfterSeconds = Math.max(1, Math.ceil(publishOutcome.retryAfterMs / 1000));
      const marked = await this.deps.reviewRunRepo.markPublicationRetryable(this.deps.prisma, {
        reviewRunId: params.runId,
        workerId: this.deps.workerId,
        leaseVersion: params.leaseVersion,
        retryDelayMs: publishOutcome.retryAfterMs,
        summaryOnly: publishOutcome.summaryOnlyFallback,
        summaryMarkdown: publishOutcome.summaryBodyUsed,
        error: publishOutcome.error,
      });
      if (!marked) {
        throw new StaleReviewRunLeaseError(
          `Lost lease on ReviewRun ${String(params.runId)} while recording PUBLICATION_RETRYABLE`,
        );
      }
      this.deps.logger.warn(
        {
          ...outcomeLogFields,
          status: 'PUBLICATION_RETRYABLE',
          retryAfterSeconds,
          summaryOnlyFallback: publishOutcome.summaryOnlyFallback,
          errorCode: publishOutcome.error.code,
          durationMs: Date.now() - params.startedAtMs,
        },
        'Deferred PR review publication after definitive GitHub rate limit',
      );
      throw new GitHubRateLimitError(publishOutcome.error.message, {
        retryAfterSeconds,
        resetAtEpochSeconds: publishOutcome.error.resetAtEpochSeconds,
        remaining: publishOutcome.error.remaining,
        httpStatus: publishOutcome.error.httpStatus,
        cause: publishOutcome.error,
      });
    }

    if (publishOutcome.status === 'uncertain') {
      const sanitized = sanitizeErrorForPersistence(publishOutcome.error, 250);
      await this.deps.reviewRunRepo.markPublicationUncertain(this.deps.prisma, {
        reviewRunId: params.runId,
        workerId: this.deps.workerId,
        leaseVersion: params.leaseVersion,
        error: publishOutcome.error,
      });
      this.deps.logger.warn(
        {
          ...outcomeLogFields,
          status: 'PUBLICATION_UNCERTAIN',
          errorCode: sanitized.code,
          durationMs: Date.now() - params.startedAtMs,
        },
        'GitHub review publication outcome uncertain; queued for reconciliation',
      );
      throw new RetryableError(
        `GitHub review publication outcome is uncertain: ${publishOutcome.reason}`,
        'PUBLICATION_UNCERTAIN',
      );
    }

    const finalStatus = params.isPartial ? 'PARTIAL_COMPLETED' : 'COMPLETED';
    const completed = await this.deps.reviewRunRepo.markCompleted(this.deps.prisma, {
      reviewRunId: params.runId,
      workerId: this.deps.workerId,
      leaseVersion: params.leaseVersion,
      status: finalStatus,
      githubReviewId: publishOutcome.githubReviewId,
      summaryMarkdown: publishOutcome.summaryBodyUsed,
      publishedInlineFingerprints: publishOutcome.publishedInlineFingerprints,
      commentIdByFingerprint: publishOutcome.commentIdByFingerprint,
    });
    if (!completed) {
      throw new StaleReviewRunLeaseError(
        `Lost lease on ReviewRun ${String(params.runId)} after GitHub review publication`,
      );
    }

    this.deps.logger.info(
      {
        ...outcomeLogFields,
        githubReviewId: publishOutcome.githubReviewId.toString(10),
        status: finalStatus,
        publishStatus: publishOutcome.status,
        summaryOnlyFallback: publishOutcome.summaryOnlyFallback,
        durationMs: Date.now() - params.startedAtMs,
      },
      'Completed end-to-end PR review orchestration',
    );

    if (publishOutcome.status === 'reconciled') {
      return {
        status: 'reconciled',
        reviewRunId: params.runId,
        githubReviewId: publishOutcome.githubReviewId,
        summaryOnlyFallback: publishOutcome.summaryOnlyFallback,
      };
    }

    return {
      status: params.isPartial ? 'partial_completed' : 'completed',
      reviewRunId: params.runId,
      githubReviewId: publishOutcome.githubReviewId,
      summaryOnlyFallback: publishOutcome.summaryOnlyFallback,
    };
  }

  private async handleUncertainRecovery(
    run: ReviewRunRecord,
    leaseVersion: number,
    payload: z.infer<typeof prReviewPayloadSchema>,
    expectedBaseSha: string,
    expectedHeadSha: string,
    meta: ReviewExecutionMeta,
    startedAtMs: number,
    signal?: AbortSignal,
  ): Promise<ReviewOrchestrationResult> {
    const recoveryLogFields = buildCorrelationLogFields(payload, this.deps.workerId, {
      ...meta,
      reviewRunId: run.id,
      leaseVersion,
    });
    const reconciled = await this.deps.reviewPublisher.reconcileExistingReview({
      installationId: payload.installationId,
      owner: payload.owner,
      repo: payload.repo,
      prNumber: payload.prNumber,
      reviewRunId: run.id,
      expectedBaseSha,
      expectedHeadSha,
      ...(signal ? { signal } : {}),
    });

    if (reconciled.status === 'matched') {
      const completed = await this.deps.reviewRunRepo.markCompleted(this.deps.prisma, {
        reviewRunId: run.id,
        workerId: this.deps.workerId,
        leaseVersion,
        status: run.isPartial ? 'PARTIAL_COMPLETED' : 'COMPLETED',
        githubReviewId: reconciled.githubReviewId,
      });
      if (!completed) {
        throw new StaleReviewRunLeaseError(
          `Lost lease on ReviewRun ${String(run.id)} while adopting reconciled review`,
        );
      }
      this.deps.logger.info(
        {
          ...recoveryLogFields,
          githubReviewId: reconciled.githubReviewId.toString(10),
          pagesInspected: reconciled.pagesInspected,
          status: 'RECONCILED',
          durationMs: Date.now() - startedAtMs,
        },
        'Adopted previously submitted GitHub PR review via 4-factor reconciliation',
      );
      return {
        status: 'reconciled',
        reviewRunId: run.id,
        githubReviewId: reconciled.githubReviewId,
      };
    }

    // Never issue another blind publication attempt after an uncertain outcome.
    const reason =
      reconciled.status === 'uncertain'
        ? reconciled.errorMessage
        : 'Previous publication attempt could not be confirmed via pulls.listReviews; refusing blind duplicate publish';
    const sanitizedReason = sanitizeErrorForPersistence(reason, 250);
    this.deps.logger.warn(
      {
        ...recoveryLogFields,
        reconcileStatus: reconciled.status,
        errorCode: 'PUBLICATION_UNCERTAIN',
        message: sanitizedReason.message,
        durationMs: Date.now() - startedAtMs,
      },
      'Reconciliation did not confirm prior GitHub review; retaining PUBLICATION_UNCERTAIN',
    );
    await this.deps.reviewRunRepo.markPublicationUncertain(this.deps.prisma, {
      reviewRunId: run.id,
      workerId: this.deps.workerId,
      leaseVersion,
      error: new RetryableError(reason, 'PUBLICATION_UNCERTAIN'),
    });
    throw new RetryableError(reason, 'PUBLICATION_UNCERTAIN');
  }

  private async ensureLeaseRenewed(reviewRunId: number, leaseVersion: number): Promise<void> {
    const renewed = await this.deps.reviewRunRepo.renewLease(this.deps.prisma, {
      reviewRunId,
      workerId: this.deps.workerId,
      leaseVersion,
      leaseTtlMs: this.deps.leaseTtlMs,
    });
    if (!renewed) {
      throw new StaleReviewRunLeaseError(
        `Lost active MySQL lease for ReviewRun ${String(reviewRunId)} (worker=${this.deps.workerId}, leaseVersion=${String(leaseVersion)})`,
      );
    }
  }
}
