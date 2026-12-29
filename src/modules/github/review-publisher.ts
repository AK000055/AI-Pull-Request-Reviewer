import { Octokit } from '@octokit/rest';
import type { Logger } from 'pino';
import { z } from 'zod';
import { sanitizeErrorForPersistence } from '../../utils/error-sanitizer.js';
import { NonRetryableError, ValidationError } from '../../utils/errors.js';
import {
  containsExactDualShaProvenanceMarker,
  formatInlineFindingCommentBody,
  type UnifiedReviewFinding,
} from '../reviews/summary-builder.js';
import {
  classifyGitHubError,
  createTimeoutFetch,
  GitHubRateLimitError,
  type GitHubClientFactory,
} from './github-app.client.js';

const GIT_SHA_REGEX = /^[a-fA-F0-9]{7,64}$/;
const REVIEWS_PER_PAGE = 100;
const DEFAULT_MAX_RECONCILIATION_PAGES = 10;

const githubNumericOrStringIdSchema = z.union([
  z
    .number()
    .int()
    .nonnegative()
    .transform((n) => String(n)),
  z.string().regex(/^\d+$/, 'Expected GitHub decimal ID'),
]);

const githubReviewListItemSchema = z.object({
  id: githubNumericOrStringIdSchema,
  user: z
    .object({
      login: z.string().min(1),
      type: z.string().min(1),
    })
    .nullable()
    .optional(),
  body: z.string().nullable().optional(),
  state: z.string().min(1),
  commit_id: z.string().nullable().optional(),
});

const DEFAULT_RETRY_AFTER_MS = 60_000;
const MIN_RETRY_AFTER_MS = 1_000;
const MAX_RETRY_AFTER_MS = 3_600_000;

const githubCreateReviewResponseSchema = z.object({
  id: githubNumericOrStringIdSchema,
  state: z.string().min(1),
  commit_id: z.string().regex(GIT_SHA_REGEX, 'Expected Git commit SHA in createReview response'),
});

const githubAuthenticatedAppSchema = z.object({
  slug: z.string().min(1),
});

export interface CreateReviewPublisherOptions {
  clientFactory: Pick<GitHubClientFactory, 'executeWithTokenRecovery'> &
    Partial<Pick<GitHubClientFactory, 'getAppJwt'>>;
  baseUrl?: string;
  requestTimeoutMs?: number;
  expectedBotLogin?: string;
  resolveBotLogin?: () => Promise<string>;
  maxReconciliationPages?: number;
  logger: Logger;
  customFetch?: typeof fetch;
}

export interface ReconcileReviewInput {
  installationId: string | bigint;
  owner: string;
  repo: string;
  prNumber: number;
  reviewRunId: number;
  expectedBaseSha: string;
  expectedHeadSha: string;
  signal?: AbortSignal;
}

export type ReconcileReviewOutcome =
  | {
      status: 'matched';
      githubReviewId: bigint;
      botLogin: string;
      pagesInspected: number;
    }
  | {
      status: 'not_found';
      pagesInspected: number;
    }
  | {
      status: 'uncertain';
      reason:
        'RECONCILIATION_PAGE_LIMIT_REACHED' | 'BOT_IDENTITY_UNAVAILABLE' | 'LIST_REVIEWS_ERROR';
      pagesInspected: number;
      errorMessage: string;
    };

export interface PublishReviewInput {
  installationId: string | bigint;
  owner: string;
  repo: string;
  prNumber: number;
  reviewRunId: number;
  expectedBaseSha: string;
  expectedHeadSha: string;
  summaryBody: string;
  inlineFindings: ReadonlyArray<UnifiedReviewFinding>;
  summaryOnlyFallback?: boolean;
  buildSummaryOnlyBody: (reason: string) => string;
  onSummaryOnlyFallback?: (fallbackBody: string) => Promise<void>;
  signal?: AbortSignal;
}

export type PublishReviewOutcome =
  | {
      status: 'published';
      githubReviewId: bigint;
      summaryOnlyFallback: boolean;
      summaryBodyUsed: string;
      publishedInlineFingerprints: string[];
      commentIdByFingerprint: Map<string, bigint>;
    }
  | {
      status: 'reconciled';
      githubReviewId: bigint;
      summaryOnlyFallback: boolean;
      summaryBodyUsed: string;
      publishedInlineFingerprints: string[];
      commentIdByFingerprint: Map<string, bigint>;
    }
  | {
      status: 'rate_limited';
      error: GitHubRateLimitError;
      retryAfterMs: number;
      summaryOnlyFallback: boolean;
      summaryBodyUsed: string;
    }
  | {
      status: 'uncertain';
      error: unknown;
      reason: string;
    };

export interface ReviewPublisher {
  reconcileExistingReview: (input: ReconcileReviewInput) => Promise<ReconcileReviewOutcome>;
  publishReview: (input: PublishReviewInput) => Promise<PublishReviewOutcome>;
}

function assertSha(value: string, name: string): string {
  const normalized = value.trim().toLowerCase();
  if (!GIT_SHA_REGEX.test(normalized)) {
    throw new ValidationError(`${name} must be a valid Git commit SHA`);
  }
  return normalized;
}

function normalizeBotLogin(rawLogin: string): string {
  const lower = rawLogin.trim().toLowerCase();
  return lower.endsWith('[bot]') ? lower : `${lower}[bot]`;
}

function isHttp422Error(err: unknown): boolean {
  if (err instanceof NonRetryableError) {
    return err.statusCode === 422 || err.code === 'GITHUB_HTTP_422';
  }
  return false;
}

function computeBoundedRetryAfterMs(err: GitHubRateLimitError): number {
  const rawSeconds = err.retryAfterSeconds;
  if (rawSeconds === undefined || !Number.isFinite(rawSeconds)) {
    return DEFAULT_RETRY_AFTER_MS;
  }
  return Math.min(MAX_RETRY_AFTER_MS, Math.max(MIN_RETRY_AFTER_MS, Math.trunc(rawSeconds * 1000)));
}

/**
 * Evaluates all four mandatory factors for adopting an existing GitHub PR review as published:
 * 1. Exact GitHub App bot identity (`user.type === 'Bot'` and case-insensitive `user.login`)
 * 2. Exact reviewed commit SHA (`commit_id === expectedHeadSha`)
 * 3. Exact dual-SHA HTML provenance marker (`<!-- ai-pr-reviewer:run=...:base=...:head=... -->`)
 * 4. Submitted review state (`state === 'COMMENTED'`)
 */
export function matchesFourFactorReview(
  review: z.infer<typeof githubReviewListItemSchema>,
  expected: {
    botLogin: string;
    reviewRunId: number;
    expectedBaseSha: string;
    expectedHeadSha: string;
  },
): boolean {
  const userLogin = review.user?.login.toLowerCase();
  const userType = review.user?.type;
  const botMatches =
    userType === 'Bot' && userLogin !== undefined && userLogin === expected.botLogin.toLowerCase();
  if (!botMatches) {
    return false;
  }

  const commitMatches =
    typeof review.commit_id === 'string' &&
    review.commit_id.toLowerCase() === expected.expectedHeadSha.toLowerCase();
  if (!commitMatches) {
    return false;
  }

  if (review.state !== 'COMMENTED') {
    return false;
  }

  return containsExactDualShaProvenanceMarker(review.body, {
    reviewRunId: expected.reviewRunId,
    baseSha: expected.expectedBaseSha,
    headSha: expected.expectedHeadSha,
  });
}

/**
 * Safe, idempotent GitHub Pull Request review publisher strictly emitting `event: 'COMMENT'`,
 * pinned to `commit_id: expectedHeadSha`, with single HTTP 422 summary-only fallback,
 * `Retry-After` rate-limit propagation, and bounded 4-factor `pulls.listReviews` reconciliation.
 */
export function createReviewPublisher(options: CreateReviewPublisherOptions): ReviewPublisher {
  const maxPages = Math.max(
    1,
    Math.trunc(options.maxReconciliationPages ?? DEFAULT_MAX_RECONCILIATION_PAGES),
  );
  const baseUrl = options.baseUrl ?? 'https://api.github.com';
  const boundedFetch = createTimeoutFetch(
    options.requestTimeoutMs ?? 15_000,
    options.customFetch ?? fetch,
  );

  let cachedBotLogin: string | null = options.expectedBotLogin
    ? normalizeBotLogin(options.expectedBotLogin)
    : null;

  const getExpectedBotLogin = async (): Promise<string> => {
    if (cachedBotLogin) {
      return cachedBotLogin;
    }

    if (options.resolveBotLogin) {
      const resolved = normalizeBotLogin(await options.resolveBotLogin());
      cachedBotLogin = resolved;
      return resolved;
    }

    if (typeof options.clientFactory.getAppJwt !== 'function') {
      throw new NonRetryableError(
        'Cannot verify GitHub App bot identity: neither expectedBotLogin nor getAppJwt is configured',
        'BOT_IDENTITY_UNAVAILABLE',
        500,
      );
    }

    const jwt = await options.clientFactory.getAppJwt();
    const appOctokit = new Octokit({
      baseUrl,
      auth: jwt.token,
      request: { fetch: boundedFetch },
    });
    const response = await appOctokit.rest.apps.getAuthenticated();
    const parsed = githubAuthenticatedAppSchema.safeParse(response.data);
    if (!parsed.success) {
      throw new NonRetryableError(
        'GitHub apps.getAuthenticated response missing valid slug',
        'BOT_IDENTITY_UNAVAILABLE',
        502,
      );
    }

    cachedBotLogin = normalizeBotLogin(parsed.data.slug);
    return cachedBotLogin;
  };

  const reconcileExistingReview: ReviewPublisher['reconcileExistingReview'] = async (input) => {
    const expectedBaseSha = assertSha(input.expectedBaseSha, 'expectedBaseSha');
    const expectedHeadSha = assertSha(input.expectedHeadSha, 'expectedHeadSha');

    let botLogin: string;
    try {
      botLogin = await getExpectedBotLogin();
    } catch (err) {
      const sanitized = sanitizeErrorForPersistence(err, 200);
      options.logger.warn(
        {
          prNumber: input.prNumber,
          reviewRunId: input.reviewRunId,
          errorCode: sanitized.code,
          message: sanitized.message,
        },
        'Failed resolving GitHub App bot identity for 4-factor review reconciliation',
      );
      return {
        status: 'uncertain',
        reason: 'BOT_IDENTITY_UNAVAILABLE',
        pagesInspected: 0,
        errorMessage: sanitized.message,
      };
    }

    let pagesInspected = 0;

    try {
      for (let page = 1; page <= maxPages; page += 1) {
        input.signal?.throwIfAborted();

        const response = await options.clientFactory.executeWithTokenRecovery(
          input.installationId,
          async (octokit) =>
            octokit.rest.pulls.listReviews({
              owner: input.owner,
              repo: input.repo,
              pull_number: input.prNumber,
              per_page: REVIEWS_PER_PAGE,
              page,
              ...(input.signal ? { request: { signal: input.signal } } : {}),
            }),
        );

        pagesInspected += 1;
        const parsedPage = z.array(githubReviewListItemSchema).safeParse(response.data);
        if (!parsedPage.success) {
          throw new NonRetryableError(
            'Invalid GitHub pulls.listReviews response payload',
            'GITHUB_SCHEMA_ERROR',
            502,
          );
        }

        for (const review of parsedPage.data) {
          if (
            matchesFourFactorReview(review, {
              botLogin,
              reviewRunId: input.reviewRunId,
              expectedBaseSha,
              expectedHeadSha,
            })
          ) {
            return {
              status: 'matched',
              githubReviewId: BigInt(review.id),
              botLogin,
              pagesInspected,
            };
          }
        }

        if (parsedPage.data.length < REVIEWS_PER_PAGE) {
          return { status: 'not_found', pagesInspected };
        }
      }

      // Bounded page ceiling reached before exhausting PR reviews: fail closed as uncertain.
      return {
        status: 'uncertain',
        reason: 'RECONCILIATION_PAGE_LIMIT_REACHED',
        pagesInspected,
        errorMessage: `Exceeded ${String(maxPages)} review pages without completing reconciliation`,
      };
    } catch (err) {
      const classified = classifyGitHubError(err);
      if (classified instanceof GitHubRateLimitError) {
        throw classified;
      }
      const sanitized = sanitizeErrorForPersistence(classified, 240);
      return {
        status: 'uncertain',
        reason: 'LIST_REVIEWS_ERROR',
        pagesInspected,
        errorMessage: sanitized.message,
      };
    }
  };

  const tryReconcileAfterUncertainSubmit = async (
    input: PublishReviewInput,
    summaryBodyUsed: string,
    summaryOnlyFallback: boolean,
    originalErr: unknown,
  ): Promise<PublishReviewOutcome> => {
    const sanitized = sanitizeErrorForPersistence(originalErr, 240);
    if (!input.signal?.aborted) {
      try {
        const reconciled = await reconcileExistingReview({
          installationId: input.installationId,
          owner: input.owner,
          repo: input.repo,
          prNumber: input.prNumber,
          reviewRunId: input.reviewRunId,
          expectedBaseSha: input.expectedBaseSha,
          expectedHeadSha: input.expectedHeadSha,
          ...(input.signal ? { signal: input.signal } : {}),
        });
        if (reconciled.status === 'matched') {
          return {
            status: 'reconciled',
            githubReviewId: reconciled.githubReviewId,
            summaryOnlyFallback,
            summaryBodyUsed,
            publishedInlineFingerprints: [],
            commentIdByFingerprint: new Map(),
          };
        }
      } catch (reconcileErr) {
        if (reconcileErr instanceof GitHubRateLimitError) {
          throw reconcileErr;
        }
        // Keep original submission error for PUBLICATION_UNCERTAIN persistence.
      }
    }

    return {
      status: 'uncertain',
      error: originalErr,
      reason: sanitized.message,
    };
  };

  const submitReviewOnce = async (
    input: PublishReviewInput,
    body: string,
    comments: ReadonlyArray<{
      path: string;
      line: number;
      side: 'RIGHT';
      body: string;
    }>,
  ): Promise<{ githubReviewId: bigint }> => {
    const expectedHeadSha = assertSha(input.expectedHeadSha, 'expectedHeadSha');
    input.signal?.throwIfAborted();

    const response = await options.clientFactory.executeWithTokenRecovery(
      input.installationId,
      async (octokit) =>
        octokit.rest.pulls.createReview({
          owner: input.owner,
          repo: input.repo,
          pull_number: input.prNumber,
          commit_id: expectedHeadSha,
          event: 'COMMENT',
          body,
          ...(comments.length > 0 ? { comments: [...comments] } : {}),
          ...(input.signal ? { request: { signal: input.signal } } : {}),
        }),
    );

    const parsed = githubCreateReviewResponseSchema.safeParse(response.data);
    if (!parsed.success) {
      throw new NonRetryableError(
        'Invalid or incomplete GitHub pulls.createReview response schema',
        'GITHUB_SCHEMA_ERROR',
        502,
      );
    }

    if (parsed.data.state !== 'COMMENTED') {
      throw new NonRetryableError(
        `Unexpected GitHub pulls.createReview state "${parsed.data.state}"; expected COMMENTED`,
        'GITHUB_INVALID_REVIEW_STATE',
        502,
      );
    }

    if (parsed.data.commit_id.toLowerCase() !== expectedHeadSha) {
      throw new NonRetryableError(
        'GitHub pulls.createReview commit_id did not match expectedHeadSha',
        'GITHUB_REVIEW_SHA_MISMATCH',
        502,
      );
    }

    return { githubReviewId: BigInt(parsed.data.id) };
  };

  const publishReview: ReviewPublisher['publishReview'] = async (input) => {
    assertSha(input.expectedBaseSha, 'expectedBaseSha');
    assertSha(input.expectedHeadSha, 'expectedHeadSha');

    const forceSummaryOnly = input.summaryOnlyFallback === true;
    const inlineComments = forceSummaryOnly
      ? []
      : input.inlineFindings.map((finding) => ({
          path: finding.filePath,
          line: finding.line,
          side: 'RIGHT' as const,
          body: formatInlineFindingCommentBody(finding),
        }));

    try {
      const submitted = await submitReviewOnce(input, input.summaryBody, inlineComments);
      return {
        status: 'published',
        githubReviewId: submitted.githubReviewId,
        summaryOnlyFallback: forceSummaryOnly,
        summaryBodyUsed: input.summaryBody,
        publishedInlineFingerprints: forceSummaryOnly
          ? []
          : input.inlineFindings.map((f) => f.fingerprint),
        commentIdByFingerprint: new Map(),
      };
    } catch (err) {
      const classified = classifyGitHubError(err);

      // Definitively rejected rate-limit response (429 or recognized 403 rate limit).
      if (classified instanceof GitHubRateLimitError) {
        return {
          status: 'rate_limited',
          error: classified,
          retryAfterMs: computeBoundedRetryAfterMs(classified),
          summaryOnlyFallback: forceSummaryOnly,
          summaryBodyUsed: input.summaryBody,
        };
      }

      // Single summary-only fallback on HTTP 422 when inline comments were supplied.
      if (!forceSummaryOnly && inlineComments.length > 0 && isHttp422Error(classified)) {
        const fallbackBody = input.buildSummaryOnlyBody(
          'GitHub rejected one or more inline diff comments with HTTP 422.',
        );
        if (input.onSummaryOnlyFallback) {
          await input.onSummaryOnlyFallback(fallbackBody);
        }
        options.logger.warn(
          {
            prNumber: input.prNumber,
            reviewRunId: input.reviewRunId,
            inlineCount: inlineComments.length,
          },
          'Retrying PR review once as summary-only COMMENT after HTTP 422 inline rejection',
        );

        try {
          const fallbackSubmitted = await submitReviewOnce(input, fallbackBody, []);
          return {
            status: 'published',
            githubReviewId: fallbackSubmitted.githubReviewId,
            summaryOnlyFallback: true,
            summaryBodyUsed: fallbackBody,
            publishedInlineFingerprints: [],
            commentIdByFingerprint: new Map(),
          };
        } catch (fallbackErr) {
          const classifiedFallback = classifyGitHubError(fallbackErr);
          if (classifiedFallback instanceof GitHubRateLimitError) {
            return {
              status: 'rate_limited',
              error: classifiedFallback,
              retryAfterMs: computeBoundedRetryAfterMs(classifiedFallback),
              summaryOnlyFallback: true,
              summaryBodyUsed: fallbackBody,
            };
          }
          return tryReconcileAfterUncertainSubmit(input, fallbackBody, true, classifiedFallback);
        }
      }

      // Any timeout, abort, 5xx, network reset, or incomplete/inconsistent response may have already succeeded on GitHub.
      return tryReconcileAfterUncertainSubmit(
        input,
        input.summaryBody,
        forceSummaryOnly,
        classified,
      );
    }
  };

  return {
    reconcileExistingReview,
    publishReview,
  };
}
