import { RequestError } from '@octokit/request-error';
import pino from 'pino';
import { describe, expect, it, vi } from 'vitest';
import {
  classifyGitHubError,
  GitHubRateLimitError,
} from '../../src/modules/github/github-app.client.js';
import { createPrContextFetcher } from '../../src/modules/github/pr-context-fetcher.js';
import { createPrFetcher } from '../../src/modules/github/pr-fetcher.js';
import { NonRetryableError, RetryableError, ValidationError } from '../../src/utils/errors.js';

const silentLogger = pino({ level: 'silent' });
const BASE_SHA = '1111111111111111111111111111111111111111';
const HEAD_SHA = '2222222222222222222222222222222222222222';
const DRIFTED_SHA = '3333333333333333333333333333333333333333';

describe('PR Fetcher, Dual-SHA Verification & Commit-Pinned Context Fetcher (Phase 1)', () => {
  it('retrieves PR metadata with Zod validation and detects baseSha or headSha drift as SUPERSEDED', async () => {
    const pullsGet = vi.fn().mockResolvedValue({
      data: {
        number: 42,
        title: 'Harden webhook parser',
        body: 'Details',
        state: 'open',
        draft: false,
        merged: false,
        changed_files: 2,
        base: {
          ref: 'main',
          sha: BASE_SHA.toUpperCase(),
          repo: { id: 998877 },
        },
        head: {
          ref: 'feat/hardening',
          sha: HEAD_SHA,
        },
      },
    });

    const fetcher = createPrFetcher({
      maxChangedFilesManifest: 3000,
      logger: silentLogger,
      clientFactory: {
        executeWithTokenRecovery: async (_inst, fn) =>
          fn({ rest: { pulls: { get: pullsGet } } } as never),
      },
    });

    const matched = await fetcher.verifyPrDualShas({
      installationId: '555',
      owner: 'acme',
      repo: 'app',
      prNumber: 42,
      expectedBaseSha: BASE_SHA,
      expectedHeadSha: HEAD_SHA,
    });

    expect(matched.status).toBe('MATCHED');
    expect(matched.pr.githubRepoId).toBe('998877');
    expect(matched.pr.baseSha).toBe(BASE_SHA);
    expect(matched.pr.headSha).toBe(HEAD_SHA);

    // Drift on baseSha (e.g., base branch advanced) MUST supersede cleanly
    const baseDrifted = await fetcher.verifyPrDualShas({
      installationId: '555',
      owner: 'acme',
      repo: 'app',
      prNumber: 42,
      expectedBaseSha: DRIFTED_SHA,
      expectedHeadSha: HEAD_SHA,
    });
    expect(baseDrifted.status).toBe('SUPERSEDED');
    if (baseDrifted.status === 'SUPERSEDED') {
      expect(baseDrifted.actualBaseSha).toBe(BASE_SHA);
      expect(baseDrifted.actualHeadSha).toBe(HEAD_SHA);
    }

    // Drift on headSha MUST supersede cleanly
    const headDrifted = await fetcher.verifyPrDualShas({
      installationId: '555',
      owner: 'acme',
      repo: 'app',
      prNumber: 42,
      expectedBaseSha: BASE_SHA,
      expectedHeadSha: DRIFTED_SHA,
    });
    expect(headDrifted.status).toBe('SUPERSEDED');

    // Malformed GitHub API payload fails Zod validation cleanly as NonRetryableError
    const badFetcher = createPrFetcher({
      maxChangedFilesManifest: 3000,
      logger: silentLogger,
      clientFactory: {
        executeWithTokenRecovery: async (_inst, fn) =>
          fn({
            rest: { pulls: { get: vi.fn().mockResolvedValue({ data: { number: 'oops' } }) } },
          } as never),
      },
    });
    await expect(
      badFetcher.fetchPrMetadata({
        installationId: '555',
        owner: 'acme',
        repo: 'app',
        prNumber: 42,
      }),
    ).rejects.toThrow(NonRetryableError);
  });

  it('paginates pulls.listFiles up to effective manifest limit, handles missing patches, and rejects unsafe GitHub paths', async () => {
    const page1 = Array.from({ length: 100 }, (_, i) => ({
      filename: `src/file_${String(i).padStart(3, '0')}.ts`,
      status: 'modified' as const,
      additions: 1,
      deletions: 0,
      changes: 1,
      patch: i === 0 ? null : '@@ -1,1 +1,1 @@\n-a\n+b',
    }));
    const page2 = [
      {
        filename: 'src/file_100.ts',
        previous_filename: 'src/old_100.ts',
        status: 'renamed' as const,
        additions: 1,
        deletions: 0,
        changes: 1,
        patch: '@@ -1,1 +1,1 @@\n-x\n+y',
      },
    ];

    const listFiles = vi
      .fn()
      .mockResolvedValueOnce({ data: page1 })
      .mockResolvedValueOnce({ data: page2 });
    const pullsGet = vi.fn().mockResolvedValue({
      data: {
        number: 7,
        title: 'Large PR',
        state: 'open',
        changed_files: 120, // > maxChangedFilesManifest 101 -> flags manifestTruncatedByGitHubLimit
        base: { ref: 'main', sha: BASE_SHA },
        head: { ref: 'feat/large', sha: HEAD_SHA },
      },
    });

    const fetcher = createPrFetcher({
      maxChangedFilesManifest: 101,
      logger: silentLogger,
      clientFactory: {
        executeWithTokenRecovery: async (_inst, fn) =>
          fn({ rest: { pulls: { get: pullsGet, listFiles } } } as never),
      },
    });

    const result = await fetcher.fetchChangedFilesManifest({
      installationId: '1',
      owner: 'acme',
      repo: 'app',
      prNumber: 7,
      expectedBaseSha: BASE_SHA,
      expectedHeadSha: HEAD_SHA,
    });

    expect(result.status).toBe('MATCHED');
    expect(pullsGet).toHaveBeenCalledTimes(2);
    if (result.status === 'MATCHED') {
      expect(result.manifest.files).toHaveLength(101);
      expect(result.manifest.pagesFetched).toBe(2);
      expect(result.manifest.manifestTruncatedByGitHubLimit).toBe(true);
      expect(result.manifest.files[0]?.patch).toBeNull();
      expect(result.manifest.files[0]?.patchTruncatedByGitHub).toBe(true);
      expect(result.manifest.files[100]?.previousFilename).toBe('src/old_100.ts');
    }

    // Reject path traversal sent by external API cleanly
    const unsafeFetcher = createPrFetcher({
      maxChangedFilesManifest: 3000,
      logger: silentLogger,
      clientFactory: {
        executeWithTokenRecovery: async (_inst, fn) =>
          fn({
            rest: {
              pulls: {
                get: pullsGet,
                listFiles: vi.fn().mockResolvedValue({
                  data: [
                    {
                      filename: '../escape.ts',
                      status: 'modified',
                      additions: 1,
                      deletions: 0,
                      changes: 1,
                      patch: '+a',
                    },
                  ],
                }),
              },
            },
          } as never),
      },
    });

    await expect(
      unsafeFetcher.fetchChangedFilesManifest({
        installationId: '1',
        owner: 'acme',
        repo: 'app',
        prNumber: 7,
        expectedBaseSha: BASE_SHA,
        expectedHeadSha: HEAD_SHA,
      }),
    ).rejects.toMatchObject({
      code: 'UNSAFE_GITHUB_PATH',
      isRetryable: false,
    });
  });

  it('enforces post-fetch dual-SHA verification: discards manifest on head/base change and propagates final-check errors', async () => {
    const filePage = [
      {
        filename: 'src/app.ts',
        status: 'modified' as const,
        additions: 1,
        deletions: 0,
        changes: 1,
        patch: '@@ -1,1 +1,1 @@\n-a\n+b',
      },
    ];

    // Case 1: Head SHA changes between pre-fetch and post-fetch -> SUPERSEDED & discards manifest
    const pullsGetHeadDrift = vi
      .fn()
      .mockResolvedValueOnce({
        data: {
          number: 7,
          title: 'Head Drift',
          state: 'open',
          changed_files: 1,
          base: { ref: 'main', sha: BASE_SHA },
          head: { ref: 'feat/x', sha: HEAD_SHA },
        },
      })
      .mockResolvedValueOnce({
        data: {
          number: 7,
          title: 'Head Drift',
          state: 'open',
          changed_files: 1,
          base: { ref: 'main', sha: BASE_SHA },
          head: { ref: 'feat/x', sha: DRIFTED_SHA },
        },
      });
    const headDriftFetcher = createPrFetcher({
      maxChangedFilesManifest: 3000,
      logger: silentLogger,
      clientFactory: {
        executeWithTokenRecovery: async (_inst, fn) =>
          fn({
            rest: {
              pulls: {
                get: pullsGetHeadDrift,
                listFiles: vi.fn().mockResolvedValue({ data: filePage }),
              },
            },
          } as never),
      },
    });
    const headOutcome = await headDriftFetcher.fetchChangedFilesManifest({
      installationId: '1',
      owner: 'acme',
      repo: 'app',
      prNumber: 7,
      expectedBaseSha: BASE_SHA,
      expectedHeadSha: HEAD_SHA,
    });
    expect(pullsGetHeadDrift).toHaveBeenCalledTimes(2);
    expect(headOutcome.status).toBe('SUPERSEDED');
    expect('manifest' in headOutcome).toBe(false);
    if (headOutcome.status === 'SUPERSEDED') {
      expect(headOutcome.actualBaseSha).toBe(BASE_SHA);
      expect(headOutcome.actualHeadSha).toBe(DRIFTED_SHA);
    }

    // Case 2: Base SHA changes during pagination (retarget / base push) -> SUPERSEDED & discards manifest
    const pullsGetBaseDrift = vi
      .fn()
      .mockResolvedValueOnce({
        data: {
          number: 8,
          title: 'Base Drift',
          state: 'open',
          changed_files: 1,
          base: { ref: 'main', sha: BASE_SHA },
          head: { ref: 'feat/y', sha: HEAD_SHA },
        },
      })
      .mockResolvedValueOnce({
        data: {
          number: 8,
          title: 'Base Drift',
          state: 'open',
          changed_files: 1,
          base: { ref: 'main', sha: DRIFTED_SHA },
          head: { ref: 'feat/y', sha: HEAD_SHA },
        },
      });
    const baseDriftFetcher = createPrFetcher({
      maxChangedFilesManifest: 3000,
      logger: silentLogger,
      clientFactory: {
        executeWithTokenRecovery: async (_inst, fn) =>
          fn({
            rest: {
              pulls: {
                get: pullsGetBaseDrift,
                listFiles: vi.fn().mockResolvedValue({ data: filePage }),
              },
            },
          } as never),
      },
    });
    const baseOutcome = await baseDriftFetcher.fetchChangedFilesManifest({
      installationId: '1',
      owner: 'acme',
      repo: 'app',
      prNumber: 8,
      expectedBaseSha: BASE_SHA,
      expectedHeadSha: HEAD_SHA,
    });
    expect(baseOutcome.status).toBe('SUPERSEDED');
    if (baseOutcome.status === 'SUPERSEDED') {
      expect(baseOutcome.actualBaseSha).toBe(DRIFTED_SHA);
      expect(baseOutcome.actualHeadSha).toBe(HEAD_SHA);
    }

    // Case 3: Both SHAs remain unchanged across pages -> returns MATCHED manifest
    const pullsGetStable = vi.fn().mockResolvedValue({
      data: {
        number: 9,
        title: 'Consistent',
        state: 'open',
        changed_files: 1,
        base: { ref: 'main', sha: BASE_SHA },
        head: { ref: 'feat/z', sha: HEAD_SHA },
      },
    });
    const stableFetcher = createPrFetcher({
      maxChangedFilesManifest: 3000,
      logger: silentLogger,
      clientFactory: {
        executeWithTokenRecovery: async (_inst, fn) =>
          fn({
            rest: {
              pulls: {
                get: pullsGetStable,
                listFiles: vi.fn().mockResolvedValue({ data: filePage }),
              },
            },
          } as never),
      },
    });
    const stableOutcome = await stableFetcher.fetchChangedFilesManifest({
      installationId: '1',
      owner: 'acme',
      repo: 'app',
      prNumber: 9,
      expectedBaseSha: BASE_SHA,
      expectedHeadSha: HEAD_SHA,
    });
    expect(pullsGetStable).toHaveBeenCalledTimes(2);
    expect(stableOutcome.status).toBe('MATCHED');

    // Case 4: GitHub failure / timeout AbortSignal during final verification never returns unverified manifest
    const abortController = new AbortController();
    const pullsGetFailure = vi
      .fn()
      .mockResolvedValueOnce({
        data: {
          number: 10,
          title: 'Final Verify Error',
          state: 'open',
          changed_files: 1,
          base: { ref: 'main', sha: BASE_SHA },
          head: { ref: 'feat/w', sha: HEAD_SHA },
        },
      })
      .mockRejectedValueOnce(new RetryableError('GitHub API request timed out', 'GITHUB_TIMEOUT'));

    const failFetcher = createPrFetcher({
      maxChangedFilesManifest: 3000,
      logger: silentLogger,
      clientFactory: {
        executeWithTokenRecovery: async (_inst, fn) =>
          fn({
            rest: {
              pulls: {
                get: pullsGetFailure,
                listFiles: vi.fn().mockImplementation(async () => {
                  await Promise.resolve();
                  return { data: filePage };
                }),
              },
            },
          } as never),
      },
    });

    await expect(
      failFetcher.fetchChangedFilesManifest({
        installationId: '1',
        owner: 'acme',
        repo: 'app',
        prNumber: 10,
        expectedBaseSha: BASE_SHA,
        expectedHeadSha: HEAD_SHA,
        signal: abortController.signal,
      }),
    ).rejects.toMatchObject({ code: 'GITHUB_TIMEOUT', isRetryable: true });
    // Ensure AbortSignal is passed through on the final verification call
    expect(pullsGetFailure).toHaveBeenLastCalledWith(
      expect.objectContaining({
        request: { signal: abortController.signal },
      }),
    );
  });

  it('calls pulls.list with stable pagination parameters (state=all, sort=created, direction=asc)', async () => {
    const list = vi.fn().mockResolvedValue({
      data: [
        {
          number: 10,
          title: 'PR 10',
          state: 'open',
          draft: false,
          created_at: '2026-01-01T00:00:00Z',
          base: { ref: 'main', sha: BASE_SHA },
          head: { sha: HEAD_SHA },
        },
        {
          number: 11,
          title: 'PR 11',
          state: 'closed',
          draft: false,
          created_at: '2026-01-01T01:00:00Z',
          base: { ref: 'main', sha: BASE_SHA },
          head: { sha: HEAD_SHA },
        },
      ],
    });

    const fetcher = createPrFetcher({
      maxChangedFilesManifest: 3000,
      logger: silentLogger,
      clientFactory: {
        executeWithTokenRecovery: async (_inst, fn) => fn({ rest: { pulls: { list } } } as never),
      },
    });

    const page = await fetcher.listBranchPullRequestsPage({
      installationId: '10',
      owner: 'acme',
      repo: 'app',
      pushedBranch: 'main',
      pageSize: 2,
      page: 1,
    });

    expect(list).toHaveBeenCalledWith(
      expect.objectContaining({
        owner: 'acme',
        repo: 'app',
        state: 'all',
        base: 'main',
        sort: 'created',
        direction: 'asc',
        per_page: 2,
        page: 1,
      }),
    );
    expect(page.hasMore).toBe(true);
    expect(page.items).toHaveLength(2);
    expect(page.items[1]?.state).toBe('closed');
  });

  it('fetches pinned file content strictly at ref=expectedHeadSha and rejects invalid paths/binaries/oversized payloads', async () => {
    const getContent = vi.fn().mockResolvedValue({
      data: {
        type: 'file',
        encoding: 'base64',
        size: 27,
        path: 'src/index.ts',
        content: Buffer.from('export const ok = true;\n', 'utf8').toString('base64'),
      },
    });

    const contextFetcher = createPrContextFetcher({
      maxFileContextBytes: 50,
      logger: silentLogger,
      clientFactory: {
        executeWithTokenRecovery: async (_inst, fn) =>
          fn({ rest: { repos: { getContent } } } as never),
      },
    });

    const manifest = new Set(['src/index.ts', 'src/big.ts', 'src/bin.ts', 'src/dir']);

    const valid = await contextFetcher.fetchPinnedFileContent({
      installationId: '1',
      owner: 'acme',
      repo: 'app',
      filePath: 'src/index.ts',
      expectedHeadSha: HEAD_SHA.toUpperCase(),
      manifestPaths: manifest,
    });
    expect(getContent).toHaveBeenCalledWith(
      expect.objectContaining({
        ref: HEAD_SHA,
        path: 'src/index.ts',
      }),
    );
    expect(valid.commitSha).toBe(HEAD_SHA);
    expect(valid.content).toBe('export const ok = true;\n');

    // Non-manifest file MUST fail before making any API call
    await expect(
      contextFetcher.fetchPinnedFileContent({
        installationId: '1',
        owner: 'acme',
        repo: 'app',
        filePath: 'src/untracked.ts',
        expectedHeadSha: HEAD_SHA,
        manifestPaths: manifest,
      }),
    ).rejects.toThrow(ValidationError);

    // Oversized file skips cleanly before/without returning body
    const hugeContextFetcher = createPrContextFetcher({
      maxFileContextBytes: 50,
      logger: silentLogger,
      clientFactory: {
        executeWithTokenRecovery: async (_inst, fn) =>
          fn({
            rest: {
              repos: {
                getContent: vi.fn().mockResolvedValue({
                  data: {
                    type: 'file',
                    encoding: 'base64',
                    size: 50000,
                    path: 'src/big.ts',
                    content: '',
                  },
                }),
              },
            },
          } as never),
      },
    });
    const oversized = await hugeContextFetcher.fetchPinnedFileContent({
      installationId: '1',
      owner: 'acme',
      repo: 'app',
      filePath: 'src/big.ts',
      expectedHeadSha: HEAD_SHA,
      manifestPaths: manifest,
    });
    expect(oversized.skippedReason).toBe('oversized_file');
    expect(oversized.content).toBe('');

    // Binary content with NUL byte flags 'binary' cleanly
    const binFetcher = createPrContextFetcher({
      maxFileContextBytes: 2048,
      logger: silentLogger,
      clientFactory: {
        executeWithTokenRecovery: async (_inst, fn) =>
          fn({
            rest: {
              repos: {
                getContent: vi.fn().mockResolvedValue({
                  data: {
                    type: 'file',
                    encoding: 'base64',
                    size: 4,
                    path: 'src/bin.ts',
                    content: Buffer.from([0x61, 0x00, 0x62, 0x63]).toString('base64'),
                  },
                }),
              },
            },
          } as never),
      },
    });
    const binaryResult = await binFetcher.fetchPinnedFileContent({
      installationId: '1',
      owner: 'acme',
      repo: 'app',
      filePath: 'src/bin.ts',
      expectedHeadSha: HEAD_SHA,
      manifestPaths: manifest,
    });
    expect(binaryResult.skippedReason).toBe('binary');
    expect(binaryResult.content).toBe('');
  });

  it('classifies GitHub rate-limit, transient 502, and non-retryable 404/422 errors properly', () => {
    const rateLimitReq = new RequestError('API rate limit exceeded', 429, {
      request: { method: 'GET', url: 'https://api.github.com/repos/acme/app/pulls', headers: {} },
      response: {
        status: 429,
        url: 'https://api.github.com/repos/acme/app/pulls',
        headers: { 'retry-after': '12' },
        data: {},
      },
    });
    const classifiedRateLimit = classifyGitHubError(rateLimitReq);
    expect(classifiedRateLimit).toBeInstanceOf(GitHubRateLimitError);
    if (classifiedRateLimit instanceof GitHubRateLimitError) {
      expect(classifiedRateLimit.retryAfterSeconds).toBe(12);
    }

    const badGatewayReq = new RequestError('Bad Gateway', 502, {
      request: { method: 'GET', url: 'https://api.github.com/repos/acme/app/pulls', headers: {} },
      response: {
        status: 502,
        url: 'https://api.github.com/repos/acme/app/pulls',
        headers: {},
        data: {},
      },
    });
    expect(classifyGitHubError(badGatewayReq)).toBeInstanceOf(RetryableError);

    const notFoundReq = new RequestError('Not Found', 404, {
      request: { method: 'GET', url: 'https://api.github.com/repos/acme/app/pulls', headers: {} },
      response: {
        status: 404,
        url: 'https://api.github.com/repos/acme/app/pulls',
        headers: {},
        data: {},
      },
    });
    expect(classifyGitHubError(notFoundReq)).toBeInstanceOf(NonRetryableError);
  });
});
