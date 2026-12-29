import type { Logger } from 'pino';
import { z } from 'zod';
import { NonRetryableError, ValidationError } from '../../utils/errors.js';
import { assertSafeManifestPath } from '../../utils/path-safety.js';
import type { PinnedFileContextDto } from '../../types/review.types.js';
import type { GitHubClientFactory } from './github-app.client.js';

const GIT_SHA_REGEX = /^[a-fA-F0-9]{7,64}$/;

const githubContentFileSchema = z.object({
  type: z.literal('file'),
  encoding: z.string().optional(),
  size: z.number().int().nonnegative(),
  content: z.string().optional(),
  path: z.string().min(1),
});

export interface CreatePrContextFetcherOptions {
  clientFactory: Pick<GitHubClientFactory, 'executeWithTokenRecovery'>;
  maxFileContextBytes: number;
  logger: Logger;
}

export interface PrContextFetcher {
  fetchPinnedFileContent: (input: {
    installationId: string | bigint;
    owner: string;
    repo: string;
    filePath: string;
    expectedHeadSha: string;
    manifestPaths: ReadonlySet<string>;
    signal?: AbortSignal;
  }) => Promise<PinnedFileContextDto>;
}

/**
 * Fetches commit-pinned (`ref = expectedHeadSha`) bounded source file contents
 * strictly for validated paths belonging to the PR's retrieved manifest.
 * Never executes repository code and never touches the local host filesystem.
 */
export function createPrContextFetcher(options: CreatePrContextFetcherOptions): PrContextFetcher {
  const maxBytes = Math.max(1024, Math.trunc(options.maxFileContextBytes));

  const fetchPinnedFileContent: PrContextFetcher['fetchPinnedFileContent'] = async (input) => {
    input.signal?.throwIfAborted();

    const headSha = input.expectedHeadSha.trim().toLowerCase();
    if (!GIT_SHA_REGEX.test(headSha)) {
      throw new ValidationError('expectedHeadSha must be a valid Git commit SHA');
    }

    // Strict manifest + lexical path validation before any GitHub API call
    const safePath = assertSafeManifestPath(input.filePath, input.manifestPaths);

    const response = await options.clientFactory.executeWithTokenRecovery(
      input.installationId,
      async (octokit) =>
        octokit.rest.repos.getContent({
          owner: input.owner,
          repo: input.repo,
          path: safePath,
          ref: headSha,
          ...(input.signal ? { request: { signal: input.signal } } : {}),
        }),
    );

    if (Array.isArray(response.data)) {
      throw new NonRetryableError(
        `Expected file content for "${safePath}" but GitHub returned a directory listing`,
        'UNEXPECTED_DIRECTORY_CONTENT',
        422,
      );
    }

    const parsed = githubContentFileSchema.safeParse(response.data);
    if (!parsed.success) {
      throw new NonRetryableError(
        `GitHub content response for "${safePath}" is not a readable regular file`,
        'INVALID_GITHUB_CONTENT',
        422,
      );
    }

    if (parsed.data.size > maxBytes) {
      return {
        filePath: safePath,
        commitSha: headSha,
        content: '',
        byteLength: parsed.data.size,
        truncated: false,
        skippedReason: 'oversized_file',
      };
    }

    if (parsed.data.encoding !== 'base64' || parsed.data.content === undefined) {
      throw new NonRetryableError(
        `Unsupported GitHub content encoding for "${safePath}"`,
        'UNSUPPORTED_CONTENT_ENCODING',
        422,
      );
    }

    const decoded = Buffer.from(parsed.data.content.replace(/\s+/g, ''), 'base64');
    if (decoded.byteLength > maxBytes) {
      return {
        filePath: safePath,
        commitSha: headSha,
        content: '',
        byteLength: decoded.byteLength,
        truncated: false,
        skippedReason: 'oversized_file',
      };
    }

    if (decoded.includes(0)) {
      return {
        filePath: safePath,
        commitSha: headSha,
        content: '',
        byteLength: decoded.byteLength,
        truncated: false,
        skippedReason: 'binary',
      };
    }

    const text = decoded.toString('utf8');
    return {
      filePath: safePath,
      commitSha: headSha,
      content: text,
      byteLength: decoded.byteLength,
      truncated: false,
    };
  };

  return { fetchPinnedFileContent };
}
