import type { Logger } from 'pino';
import { z } from 'zod';
import { sanitizeErrorForPersistence } from '../../utils/error-sanitizer.js';
import { NonRetryableError, ValidationError } from '../../utils/errors.js';
import { normalizeRepoRelativePath } from '../../utils/path-safety.js';
import type {
  PrChangedFilesManifestResult,
  PrManifestFetchOutcome,
  PrShaVerificationOutcome,
  PullRequestChangedFileDto,
  PullRequestListItemDto,
  PullRequestMetadataDto,
} from '../../types/review.types.js';
import type { GitHubClientFactory } from './github-app.client.js';

const GIT_SHA_REGEX = /^[a-fA-F0-9]{7,64}$/;
const GITHUB_MAX_FILES_PER_PAGE = 100;
const GITHUB_LIST_FILES_API_CEILING = 3000;

const githubNumericOrStringIdSchema = z.union([
  z
    .number()
    .int()
    .nonnegative()
    .transform((n) => String(n)),
  z.string().regex(/^\d+$/, 'Expected GitHub decimal ID'),
]);

const githubPullRequestResponseSchema = z.object({
  number: z.number().int().positive(),
  title: z.string(),
  body: z.string().nullable().optional(),
  state: z.enum(['open', 'closed']),
  draft: z.boolean().optional().default(false),
  merged: z.boolean().optional().default(false),
  changed_files: z.number().int().nonnegative().optional().default(0),
  base: z.object({
    ref: z.string().min(1),
    sha: z.string().regex(GIT_SHA_REGEX),
    repo: z
      .object({
        id: githubNumericOrStringIdSchema,
      })
      .optional(),
  }),
  head: z.object({
    ref: z.string().min(1),
    sha: z.string().regex(GIT_SHA_REGEX),
  }),
});

const githubPullRequestListItemSchema = z.object({
  number: z.number().int().positive(),
  title: z.string(),
  state: z.enum(['open', 'closed']),
  draft: z.boolean().optional().default(false),
  created_at: z.string().min(1),
  base: z.object({
    ref: z.string().min(1),
    sha: z.string().regex(GIT_SHA_REGEX),
  }),
  head: z.object({
    sha: z.string().regex(GIT_SHA_REGEX),
  }),
});

const githubChangedFileSchema = z.object({
  filename: z.string().min(1),
  previous_filename: z.string().min(1).nullable().optional(),
  status: z.enum(['added', 'removed', 'modified', 'renamed', 'copied', 'changed']),
  additions: z.number().int().nonnegative(),
  deletions: z.number().int().nonnegative(),
  changes: z.number().int().nonnegative(),
  patch: z.string().nullable().optional(),
});

export interface CreatePrFetcherOptions {
  clientFactory: Pick<GitHubClientFactory, 'executeWithTokenRecovery'>;
  maxChangedFilesManifest: number;
  logger: Logger;
}

export interface PrFetcher {
  fetchPrMetadata: (input: {
    installationId: string | bigint;
    owner: string;
    repo: string;
    prNumber: number;
    githubRepoId?: string;
    signal?: AbortSignal;
  }) => Promise<PullRequestMetadataDto>;

  verifyPrDualShas: (input: {
    installationId: string | bigint;
    owner: string;
    repo: string;
    prNumber: number;
    expectedBaseSha: string;
    expectedHeadSha: string;
    githubRepoId?: string;
    signal?: AbortSignal;
  }) => Promise<PrShaVerificationOutcome>;

  fetchChangedFilesManifest: (input: {
    installationId: string | bigint;
    owner: string;
    repo: string;
    prNumber: number;
    expectedBaseSha: string;
    expectedHeadSha: string;
    githubRepoId?: string;
    signal?: AbortSignal;
  }) => Promise<PrManifestFetchOutcome>;

  listBranchPullRequestsPage: (input: {
    installationId: string | bigint;
    owner: string;
    repo: string;
    pushedBranch: string;
    pageSize: number;
    page: number;
    signal?: AbortSignal;
  }) => Promise<{
    items: PullRequestListItemDto[];
    hasMore: boolean;
  }>;
}

function validateAndParse<T>(schema: z.ZodType<T>, rawData: unknown, label: string): T {
  const parsed = schema.safeParse(rawData);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || label}: ${issue.message}`)
      .join('; ');
    throw new NonRetryableError(
      `Invalid GitHub API ${label} response: ${details}`,
      'GITHUB_SCHEMA_ERROR',
      502,
    );
  }
  return parsed.data;
}

function assertExpectedGitSha(value: string, fieldName: string): string {
  const normalized = value.trim().toLowerCase();
  if (!GIT_SHA_REGEX.test(normalized)) {
    throw new ValidationError(`${fieldName} must be a valid Git commit SHA`);
  }
  return normalized;
}

/**
 * Retrieves dual-SHA-verified Pull Request metadata, paginated changed-file manifests,
 * and stably ordered `pulls.list` pages via the installation Octokit factory.
 * Never executes repository code or accesses the local filesystem.
 */
export function createPrFetcher(options: CreatePrFetcherOptions): PrFetcher {
  const effectiveManifestCap = Math.min(
    GITHUB_LIST_FILES_API_CEILING,
    Math.max(1, Math.trunc(options.maxChangedFilesManifest)),
  );

  const fetchPrMetadata: PrFetcher['fetchPrMetadata'] = async (input) => {
    input.signal?.throwIfAborted();

    const response = await options.clientFactory.executeWithTokenRecovery(
      input.installationId,
      async (octokit) =>
        octokit.rest.pulls.get({
          owner: input.owner,
          repo: input.repo,
          pull_number: input.prNumber,
          ...(input.signal ? { request: { signal: input.signal } } : {}),
        }),
    );

    const parsed = validateAndParse(githubPullRequestResponseSchema, response.data, 'pulls.get');

    return {
      githubRepoId: parsed.base.repo?.id ?? input.githubRepoId ?? '',
      prNumber: parsed.number,
      title: parsed.title,
      description: parsed.body ?? '',
      baseBranch: parsed.base.ref,
      baseSha: parsed.base.sha.toLowerCase(),
      headBranch: parsed.head.ref,
      headSha: parsed.head.sha.toLowerCase(),
      draft: parsed.draft,
      state: parsed.state,
      merged: parsed.merged,
      changedFilesCount: parsed.changed_files,
    };
  };

  const verifyPrDualShas: PrFetcher['verifyPrDualShas'] = async (input) => {
    const expectedBase = assertExpectedGitSha(input.expectedBaseSha, 'expectedBaseSha');
    const expectedHead = assertExpectedGitSha(input.expectedHeadSha, 'expectedHeadSha');

    const pr = await fetchPrMetadata({
      installationId: input.installationId,
      owner: input.owner,
      repo: input.repo,
      prNumber: input.prNumber,
      ...(input.githubRepoId !== undefined ? { githubRepoId: input.githubRepoId } : {}),
      ...(input.signal !== undefined ? { signal: input.signal } : {}),
    });

    if (pr.baseSha !== expectedBase || pr.headSha !== expectedHead) {
      options.logger.info(
        {
          prNumber: input.prNumber,
          expectedBaseSha: expectedBase,
          expectedHeadSha: expectedHead,
          actualBaseSha: pr.baseSha,
          actualHeadSha: pr.headSha,
        },
        'Pull request SHAs drifted from queued review identity; returning SUPERSEDED',
      );
      return {
        status: 'SUPERSEDED',
        pr,
        actualBaseSha: pr.baseSha,
        actualHeadSha: pr.headSha,
      };
    }

    return {
      status: 'MATCHED',
      pr,
    };
  };

  const fetchChangedFilesManifest: PrFetcher['fetchChangedFilesManifest'] = async (input) => {
    const preVerification = await verifyPrDualShas(input);
    if (preVerification.status === 'SUPERSEDED') {
      return preVerification;
    }

    const { pr } = preVerification;
    const files: PullRequestChangedFileDto[] = [];
    const maxPages = Math.ceil(effectiveManifestCap / GITHUB_MAX_FILES_PER_PAGE);
    let pagesFetched = 0;
    let reachedTruncatedBoundary = pr.changedFilesCount > effectiveManifestCap;

    for (let page = 1; page <= maxPages; page += 1) {
      input.signal?.throwIfAborted();

      const remaining = effectiveManifestCap - files.length;
      if (remaining <= 0) {
        reachedTruncatedBoundary = true;
        break;
      }

      const perPage = Math.min(GITHUB_MAX_FILES_PER_PAGE, remaining);
      const response = await options.clientFactory.executeWithTokenRecovery(
        input.installationId,
        async (octokit) =>
          octokit.rest.pulls.listFiles({
            owner: input.owner,
            repo: input.repo,
            pull_number: input.prNumber,
            per_page: perPage,
            page,
            ...(input.signal ? { request: { signal: input.signal } } : {}),
          }),
      );

      pagesFetched += 1;
      const rawItems = validateAndParse(
        z.array(githubChangedFileSchema),
        response.data,
        'pulls.listFiles',
      );

      for (const item of rawItems) {
        let safePath: string;
        let safePrevPath: string | null = null;
        try {
          safePath = normalizeRepoRelativePath(item.filename);
          if (item.previous_filename !== undefined && item.previous_filename !== null) {
            safePrevPath = normalizeRepoRelativePath(item.previous_filename);
          }
        } catch (err) {
          const sanitized = sanitizeErrorForPersistence(err, 200);
          throw new NonRetryableError(
            `GitHub returned unsafe file path in PR manifest: ${sanitized.message}`,
            'UNSAFE_GITHUB_PATH',
            422,
            err,
          );
        }

        const patchText = item.patch ?? null;
        const patchBytes = patchText !== null ? Buffer.byteLength(patchText, 'utf8') : 0;

        files.push({
          filePath: safePath,
          previousFilename: safePrevPath,
          status: item.status,
          additions: item.additions,
          deletions: item.deletions,
          changes: item.changes,
          patch: patchText,
          patchBytes,
          patchTruncatedByGitHub: patchText === null && item.changes > 0,
        });

        if (files.length >= effectiveManifestCap) {
          break;
        }
      }

      if (rawItems.length < perPage) {
        break;
      }

      if (
        files.length >= effectiveManifestCap &&
        (pr.changedFilesCount > files.length || page === maxPages)
      ) {
        reachedTruncatedBoundary = true;
        break;
      }
    }

    // Post-fetch dual-SHA verification: ensure base & head SHAs remained unchanged across pagination.
    input.signal?.throwIfAborted();
    const postVerification = await verifyPrDualShas(input);
    if (postVerification.status === 'SUPERSEDED') {
      options.logger.info(
        {
          prNumber: input.prNumber,
          expectedBaseSha: input.expectedBaseSha.toLowerCase(),
          expectedHeadSha: input.expectedHeadSha.toLowerCase(),
          actualBaseSha: postVerification.actualBaseSha,
          actualHeadSha: postVerification.actualHeadSha,
          pagesFetched,
          discardedFileCount: files.length,
        },
        'Pull request SHAs drifted during manifest pagination; discarding inconsistent manifest',
      );
      return {
        status: 'SUPERSEDED',
        pr: postVerification.pr,
        actualBaseSha: postVerification.actualBaseSha,
        actualHeadSha: postVerification.actualHeadSha,
      };
    }

    const manifest: PrChangedFilesManifestResult = {
      pr: postVerification.pr,
      files,
      totalReturned: files.length,
      manifestTruncatedByGitHubLimit:
        reachedTruncatedBoundary || postVerification.pr.changedFilesCount > effectiveManifestCap,
      pagesFetched,
    };

    return {
      status: 'MATCHED',
      manifest,
    };
  };

  const listBranchPullRequestsPage: PrFetcher['listBranchPullRequestsPage'] = async (input) => {
    input.signal?.throwIfAborted();
    if (!Number.isInteger(input.page) || input.page < 1) {
      throw new ValidationError('page must be a positive integer');
    }
    const perPage = Math.min(100, Math.max(1, Math.trunc(input.pageSize)));

    const response = await options.clientFactory.executeWithTokenRecovery(
      input.installationId,
      async (octokit) =>
        octokit.rest.pulls.list({
          owner: input.owner,
          repo: input.repo,
          state: 'all',
          base: input.pushedBranch,
          sort: 'created',
          direction: 'asc',
          per_page: perPage,
          page: input.page,
          ...(input.signal ? { request: { signal: input.signal } } : {}),
        }),
    );

    const parsedItems = validateAndParse(
      z.array(githubPullRequestListItemSchema),
      response.data,
      'pulls.list',
    );

    return {
      items: parsedItems.map((item) => ({
        prNumber: item.number,
        state: item.state,
        draft: item.draft,
        baseBranch: item.base.ref,
        baseSha: item.base.sha.toLowerCase(),
        headSha: item.head.sha.toLowerCase(),
        title: item.title,
        createdAt: item.created_at,
      })),
      hasMore: parsedItems.length === perPage,
    };
  };

  return {
    fetchPrMetadata,
    verifyPrDualShas,
    fetchChangedFilesManifest,
    listBranchPullRequestsPage,
  };
}
