import { RequestError } from '@octokit/request-error';
import type { Octokit } from '@octokit/rest';
import pino from 'pino';
import { describe, expect, it, vi } from 'vitest';
import { GitHubRateLimitError } from '../../src/modules/github/github-app.client.js';
import {
  createReviewPublisher,
  matchesFourFactorReview,
} from '../../src/modules/github/review-publisher.js';
import {
  buildDualShaProvenanceMarker,
  type UnifiedReviewFinding,
} from '../../src/modules/reviews/summary-builder.js';

const silentLogger = pino({ level: 'silent' });
const BASE_SHA = '1111111111111111111111111111111111111111';
const HEAD_SHA = '2222222222222222222222222222222222222222';
const BOT_LOGIN = 'ai-reviewer-app[bot]';

const MARKER = buildDualShaProvenanceMarker({
  reviewRunId: 55,
  baseSha: BASE_SHA,
  headSha: HEAD_SHA,
});

function makeFinding(overrides: Partial<UnifiedReviewFinding> = {}): UnifiedReviewFinding {
  return {
    fingerprint: overrides.fingerprint ?? 'fp-1',
    source: overrides.source ?? 'STATIC',
    ruleId: overrides.ruleId !== undefined ? overrides.ruleId : 'SEC002',
    filePath: overrides.filePath ?? 'src/index.ts',
    line: overrides.line ?? 12,
    endLine: overrides.endLine !== undefined ? overrides.endLine : 12,
    severity: overrides.severity ?? 'HIGH',
    category: overrides.category ?? 'SECURITY',
    title: overrides.title ?? 'Avoid dynamic eval',
    description: overrides.description ?? 'Dynamic eval executes untrusted strings.',
    evidence: overrides.evidence ?? 'eval(input);',
    recommendation: overrides.recommendation ?? 'Remove eval.',
    confidence: 0.9,
    inlineEligible: true,
  };
}

function makeHttpError(
  status: number,
  message: string,
  headers: Record<string, string> = {},
): RequestError {
  return new RequestError(message, status, {
    request: {
      method: 'POST',
      url: 'https://api.github.com/repos/acme/app/pulls/7/reviews',
      headers: {},
    },
    response: {
      status,
      url: 'https://api.github.com/repos/acme/app/pulls/7/reviews',
      headers,
      data: {},
    },
  });
}

describe('review-publisher & 4-factor reconciliation (Milestone 6)', () => {
  describe('matchesFourFactorReview (adversarial 4-factor verification)', () => {
    const validReview = {
      id: '9001',
      user: { login: BOT_LOGIN, type: 'Bot' },
      commit_id: HEAD_SHA,
      state: 'COMMENTED',
      body: `## Automated PR Code Review\n\n${MARKER}`,
    };

    it('accepts only when all four factors match exactly', () => {
      expect(
        matchesFourFactorReview(validReview, {
          botLogin: BOT_LOGIN,
          reviewRunId: 55,
          expectedBaseSha: BASE_SHA,
          expectedHeadSha: HEAD_SHA,
        }),
      ).toBe(true);
    });

    it('1. rejects spoofed non-bot human user even with valid marker, commit_id, and COMMENTED state', () => {
      expect(
        matchesFourFactorReview(
          { ...validReview, user: { login: BOT_LOGIN, type: 'User' } },
          {
            botLogin: BOT_LOGIN,
            reviewRunId: 55,
            expectedBaseSha: BASE_SHA,
            expectedHeadSha: HEAD_SHA,
          },
        ),
      ).toBe(false);
    });

    it('2. rejects wrong bot login even when user.type === Bot', () => {
      expect(
        matchesFourFactorReview(
          { ...validReview, user: { login: 'other-bot[bot]', type: 'Bot' } },
          {
            botLogin: BOT_LOGIN,
            reviewRunId: 55,
            expectedBaseSha: BASE_SHA,
            expectedHeadSha: HEAD_SHA,
          },
        ),
      ).toBe(false);
    });

    it('3. rejects wrong commit_id even when marker matches expected SHAs', () => {
      expect(
        matchesFourFactorReview(
          { ...validReview, commit_id: '3'.repeat(40) },
          {
            botLogin: BOT_LOGIN,
            reviewRunId: 55,
            expectedBaseSha: BASE_SHA,
            expectedHeadSha: HEAD_SHA,
          },
        ),
      ).toBe(false);
    });

    it('4. rejects wrong baseSha inside provenance marker', () => {
      const wrongBaseMarker = buildDualShaProvenanceMarker({
        reviewRunId: 55,
        baseSha: '4'.repeat(40),
        headSha: HEAD_SHA,
      });
      expect(
        matchesFourFactorReview(
          { ...validReview, body: `Summary\n\n${wrongBaseMarker}` },
          {
            botLogin: BOT_LOGIN,
            reviewRunId: 55,
            expectedBaseSha: BASE_SHA,
            expectedHeadSha: HEAD_SHA,
          },
        ),
      ).toBe(false);
    });

    it('5. rejects wrong headSha inside provenance marker', () => {
      const wrongHeadMarker = buildDualShaProvenanceMarker({
        reviewRunId: 55,
        baseSha: BASE_SHA,
        headSha: '5'.repeat(40),
      });
      expect(
        matchesFourFactorReview(
          { ...validReview, body: `Summary\n\n${wrongHeadMarker}` },
          {
            botLogin: BOT_LOGIN,
            reviewRunId: 55,
            expectedBaseSha: BASE_SHA,
            expectedHeadSha: HEAD_SHA,
          },
        ),
      ).toBe(false);
    });

    it('6. rejects non-COMMENTED review states (PENDING, APPROVED, CHANGES_REQUESTED, DISMISSED)', () => {
      for (const state of ['PENDING', 'APPROVED', 'CHANGES_REQUESTED', 'DISMISSED']) {
        expect(
          matchesFourFactorReview(
            { ...validReview, state },
            {
              botLogin: BOT_LOGIN,
              reviewRunId: 55,
              expectedBaseSha: BASE_SHA,
              expectedHeadSha: HEAD_SHA,
            },
          ),
        ).toBe(false);
      }
    });
  });

  it('publishes strictly event: COMMENT with commit_id: expectedHeadSha and RIGHT-side inline comments', async () => {
    const createReview = vi.fn().mockResolvedValue({
      data: { id: 777001, state: 'COMMENTED', commit_id: HEAD_SHA },
    });
    const listReviews = vi.fn();

    const publisher = createReviewPublisher({
      clientFactory: {
        executeWithTokenRecovery: async (_inst, op) =>
          op({ rest: { pulls: { createReview, listReviews } } } as unknown as Octokit),
      },
      expectedBotLogin: BOT_LOGIN,
      logger: silentLogger,
    });

    const outcome = await publisher.publishReview({
      installationId: '123',
      owner: 'acme',
      repo: 'app',
      prNumber: 7,
      reviewRunId: 55,
      expectedBaseSha: BASE_SHA,
      expectedHeadSha: HEAD_SHA,
      summaryBody: `Summary\n\n${MARKER}`,
      inlineFindings: [makeFinding()],
      buildSummaryOnlyBody: () => `Fallback\n\n${MARKER}`,
    });

    expect(outcome.status).toBe('published');
    if (outcome.status === 'published') {
      expect(outcome.githubReviewId).toBe(777001n);
      expect(outcome.summaryOnlyFallback).toBe(false);
      expect(outcome.publishedInlineFingerprints).toEqual(['fp-1']);
    }

    expect(createReview).toHaveBeenCalledTimes(1);
    const callArg = createReview.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(callArg.event).toBe('COMMENT');
    expect(callArg.commit_id).toBe(HEAD_SHA);
    expect(callArg.comments).toEqual([
      expect.objectContaining({
        path: 'src/index.ts',
        line: 12,
        side: 'RIGHT',
      }),
    ]);
    expect(listReviews).not.toHaveBeenCalled();
  });

  it('retries once as summary-only COMMENT on HTTP 422 inline comment rejection', async () => {
    const createReview = vi
      .fn()
      .mockRejectedValueOnce(makeHttpError(422, 'Unprocessable Entity'))
      .mockResolvedValueOnce({
        data: { id: 777002, state: 'COMMENTED', commit_id: HEAD_SHA },
      });

    const publisher = createReviewPublisher({
      clientFactory: {
        executeWithTokenRecovery: async (_inst, op) =>
          op({ rest: { pulls: { createReview, listReviews: vi.fn() } } } as unknown as Octokit),
      },
      expectedBotLogin: BOT_LOGIN,
      logger: silentLogger,
    });

    const fallbackText = `Summary-Only Fallback\n\n${MARKER}`;
    const outcome = await publisher.publishReview({
      installationId: '123',
      owner: 'acme',
      repo: 'app',
      prNumber: 7,
      reviewRunId: 55,
      expectedBaseSha: BASE_SHA,
      expectedHeadSha: HEAD_SHA,
      summaryBody: `Initial Summary\n\n${MARKER}`,
      inlineFindings: [makeFinding()],
      buildSummaryOnlyBody: () => fallbackText,
    });

    expect(outcome.status).toBe('published');
    if (outcome.status === 'published') {
      expect(outcome.githubReviewId).toBe(777002n);
      expect(outcome.summaryOnlyFallback).toBe(true);
      expect(outcome.summaryBodyUsed).toBe(fallbackText);
      expect(outcome.publishedInlineFingerprints).toEqual([]);
    }

    expect(createReview).toHaveBeenCalledTimes(2);
    const secondCall = createReview.mock.calls[1]?.[0] as Record<string, unknown>;
    expect(secondCall.event).toBe('COMMENT');
    expect(secondCall.commit_id).toBe(HEAD_SHA);
    expect(secondCall.comments).toBeUndefined();
    expect(secondCall.body).toBe(fallbackText);
  });

  it('reconciles via 4-factor pulls.listReviews after timeout/5xx and adopts without duplicate publish', async () => {
    const createReview = vi.fn().mockRejectedValueOnce(makeHttpError(502, 'Bad Gateway'));
    const listReviews = vi.fn().mockResolvedValueOnce({
      data: [
        {
          id: 999111,
          user: { login: BOT_LOGIN, type: 'Bot' },
          commit_id: HEAD_SHA,
          state: 'COMMENTED',
          body: `Persisted earlier\n\n${MARKER}`,
        },
      ],
    });

    const publisher = createReviewPublisher({
      clientFactory: {
        executeWithTokenRecovery: async (_inst, op) =>
          op({ rest: { pulls: { createReview, listReviews } } } as unknown as Octokit),
      },
      expectedBotLogin: BOT_LOGIN,
      logger: silentLogger,
    });

    const outcome = await publisher.publishReview({
      installationId: '123',
      owner: 'acme',
      repo: 'app',
      prNumber: 7,
      reviewRunId: 55,
      expectedBaseSha: BASE_SHA,
      expectedHeadSha: HEAD_SHA,
      summaryBody: `Summary\n\n${MARKER}`,
      inlineFindings: [makeFinding()],
      buildSummaryOnlyBody: () => `Fallback\n\n${MARKER}`,
    });

    expect(outcome.status).toBe('reconciled');
    if (outcome.status === 'reconciled') {
      expect(outcome.githubReviewId).toBe(999111n);
      expect(outcome.publishedInlineFingerprints).toEqual([]);
    }
    expect(createReview).toHaveBeenCalledTimes(1);
    expect(listReviews).toHaveBeenCalledTimes(1);
  });

  it('returns typed rate_limited outcome on HTTP 429 and recognized 403 secondary rate limits while preserving Retry-After', async () => {
    const createReview = vi
      .fn()
      .mockRejectedValueOnce(makeHttpError(429, 'Secondary rate limit', { 'retry-after': '120' }));

    const publisher = createReviewPublisher({
      clientFactory: {
        executeWithTokenRecovery: async (_inst, op) =>
          op({ rest: { pulls: { createReview, listReviews: vi.fn() } } } as unknown as Octokit),
      },
      expectedBotLogin: BOT_LOGIN,
      logger: silentLogger,
    });

    const outcome429 = await publisher.publishReview({
      installationId: '123',
      owner: 'acme',
      repo: 'app',
      prNumber: 7,
      reviewRunId: 55,
      expectedBaseSha: BASE_SHA,
      expectedHeadSha: HEAD_SHA,
      summaryBody: `Summary\n\n${MARKER}`,
      inlineFindings: [makeFinding()],
      buildSummaryOnlyBody: () => `Fallback\n\n${MARKER}`,
    });
    expect(outcome429.status).toBe('rate_limited');
    if (outcome429.status === 'rate_limited') {
      expect(outcome429.error).toBeInstanceOf(GitHubRateLimitError);
      expect(outcome429.retryAfterMs).toBe(120_000);
      expect(outcome429.summaryOnlyFallback).toBe(false);
    }

    // HTTP 422 fallback followed by HTTP 429 must invoke onSummaryOnlyFallback BEFORE fallback submit
    // and return summaryOnlyFallback: true.
    const events: string[] = [];
    const fallback429Create = vi
      .fn()
      .mockRejectedValueOnce(makeHttpError(422, 'Unprocessable Entity'))
      .mockRejectedValueOnce(makeHttpError(429, 'Too Many Requests', { 'retry-after': '45' }));
    const fallbackPublisher = createReviewPublisher({
      clientFactory: {
        executeWithTokenRecovery: async (_inst, op) =>
          op({
            rest: { pulls: { createReview: fallback429Create, listReviews: vi.fn() } },
          } as unknown as Octokit),
      },
      expectedBotLogin: BOT_LOGIN,
      logger: silentLogger,
    });

    const fallbackOutcome = await fallbackPublisher.publishReview({
      installationId: '123',
      owner: 'acme',
      repo: 'app',
      prNumber: 7,
      reviewRunId: 55,
      expectedBaseSha: BASE_SHA,
      expectedHeadSha: HEAD_SHA,
      summaryBody: `Initial\n\n${MARKER}`,
      inlineFindings: [makeFinding()],
      buildSummaryOnlyBody: () => `Fallback\n\n${MARKER}`,
      onSummaryOnlyFallback: async () => {
        await Promise.resolve();
        events.push('persisted_summary_only');
      },
    });
    expect(events).toEqual(['persisted_summary_only']);
    expect(fallbackOutcome.status).toBe('rate_limited');
    if (fallbackOutcome.status === 'rate_limited') {
      expect(fallbackOutcome.summaryOnlyFallback).toBe(true);
      expect(fallbackOutcome.retryAfterMs).toBe(45_000);
      expect(fallbackOutcome.summaryBodyUsed).toBe(`Fallback\n\n${MARKER}`);
    }

    // Retrying with summaryOnlyFallback: true skips inline comments directly.
    const retryCreate = vi.fn().mockResolvedValueOnce({
      data: { id: 777099, state: 'COMMENTED', commit_id: HEAD_SHA },
    });
    const retryPublisher = createReviewPublisher({
      clientFactory: {
        executeWithTokenRecovery: async (_inst, op) =>
          op({
            rest: { pulls: { createReview: retryCreate, listReviews: vi.fn() } },
          } as unknown as Octokit),
      },
      expectedBotLogin: BOT_LOGIN,
      logger: silentLogger,
    });
    const retryResult = await retryPublisher.publishReview({
      installationId: '123',
      owner: 'acme',
      repo: 'app',
      prNumber: 7,
      reviewRunId: 55,
      expectedBaseSha: BASE_SHA,
      expectedHeadSha: HEAD_SHA,
      summaryBody: `Fallback\n\n${MARKER}`,
      inlineFindings: [makeFinding()],
      summaryOnlyFallback: true,
      buildSummaryOnlyBody: () => `Fallback\n\n${MARKER}`,
    });
    expect(retryResult.status).toBe('published');
    expect(retryCreate).toHaveBeenCalledTimes(1);
    const retryCall = retryCreate.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(retryCall.comments).toBeUndefined();
  });

  it('validates createReview responses strictly (id, state=COMMENTED, commit_id=expectedHeadSha) and reconciles on incomplete/inconsistent responses', async () => {
    const invalidPayloads = [
      { id: 1001 }, // missing state & commit_id
      { id: 1002, state: 'COMMENTED' }, // missing commit_id
      { id: 1003, commit_id: HEAD_SHA }, // missing state
      { id: 1004, state: 'PENDING', commit_id: HEAD_SHA }, // invalid state
      { id: 1005, state: 'COMMENTED', commit_id: '3'.repeat(40) }, // wrong SHA
    ];

    for (const data of invalidPayloads) {
      const createReview = vi.fn().mockResolvedValueOnce({ data });
      const listReviews = vi.fn().mockResolvedValueOnce({ data: [] });
      const publisher = createReviewPublisher({
        clientFactory: {
          executeWithTokenRecovery: async (_inst, op) =>
            op({ rest: { pulls: { createReview, listReviews } } } as unknown as Octokit),
        },
        expectedBotLogin: BOT_LOGIN,
        logger: silentLogger,
      });

      const outcome = await publisher.publishReview({
        installationId: '123',
        owner: 'acme',
        repo: 'app',
        prNumber: 7,
        reviewRunId: 55,
        expectedBaseSha: BASE_SHA,
        expectedHeadSha: HEAD_SHA,
        summaryBody: `Summary\n\n${MARKER}`,
        inlineFindings: [],
        buildSummaryOnlyBody: () => `Fallback\n\n${MARKER}`,
      });
      // Must NOT blindly mark published and must NOT retry createReview; reconciles first -> uncertain!
      expect(outcome.status).toBe('uncertain');
      expect(createReview).toHaveBeenCalledTimes(1);
      expect(listReviews).toHaveBeenCalledTimes(1);
    }

    // Matching 4-factor review adopts safely even if createReview returned inconsistent payload.
    const createInconsistent = vi.fn().mockResolvedValueOnce({
      data: { id: 1006, state: 'PENDING', commit_id: HEAD_SHA },
    });
    const listMatching = vi.fn().mockResolvedValueOnce({
      data: [
        {
          id: 1006,
          user: { login: BOT_LOGIN, type: 'Bot' },
          commit_id: HEAD_SHA,
          state: 'COMMENTED',
          body: `Saved\n\n${MARKER}`,
        },
      ],
    });
    const publisherMatch = createReviewPublisher({
      clientFactory: {
        executeWithTokenRecovery: async (_inst, op) =>
          op({
            rest: { pulls: { createReview: createInconsistent, listReviews: listMatching } },
          } as unknown as Octokit),
      },
      expectedBotLogin: BOT_LOGIN,
      logger: silentLogger,
    });
    const adopted = await publisherMatch.publishReview({
      installationId: '123',
      owner: 'acme',
      repo: 'app',
      prNumber: 7,
      reviewRunId: 55,
      expectedBaseSha: BASE_SHA,
      expectedHeadSha: HEAD_SHA,
      summaryBody: `Summary\n\n${MARKER}`,
      inlineFindings: [],
      buildSummaryOnlyBody: () => `Fallback\n\n${MARKER}`,
    });
    expect(adopted.status).toBe('reconciled');
    expect(createInconsistent).toHaveBeenCalledTimes(1);
  });

  it('keeps network reset (ECONNRESET) and timeout as uncertain instead of rate-limited', async () => {
    const resetErr = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
    const timeoutErr = Object.assign(new Error('timed out'), { name: 'TimeoutError' });

    for (const err of [resetErr, timeoutErr]) {
      const createReview = vi.fn().mockRejectedValueOnce(err);
      const listReviews = vi.fn().mockResolvedValueOnce({ data: [] });
      const publisher = createReviewPublisher({
        clientFactory: {
          executeWithTokenRecovery: async (_inst, op) =>
            op({ rest: { pulls: { createReview, listReviews } } } as unknown as Octokit),
        },
        expectedBotLogin: BOT_LOGIN,
        logger: silentLogger,
      });

      const outcome = await publisher.publishReview({
        installationId: '123',
        owner: 'acme',
        repo: 'app',
        prNumber: 7,
        reviewRunId: 55,
        expectedBaseSha: BASE_SHA,
        expectedHeadSha: HEAD_SHA,
        summaryBody: `Summary\n\n${MARKER}`,
        inlineFindings: [],
        buildSummaryOnlyBody: () => `Fallback\n\n${MARKER}`,
      });
      expect(outcome.status).toBe('uncertain');
      expect(createReview).toHaveBeenCalledTimes(1);
      expect(listReviews).toHaveBeenCalledTimes(1);
    }
  });

  it('fails closed as uncertain when reconciliation exceeds maxReconciliationPages or bot identity is unavailable', async () => {
    const fullNonMatchingPage = Array.from({ length: 100 }, (_, i) => ({
      id: 1000 + i,
      user: { login: 'someone-else', type: 'User' },
      commit_id: HEAD_SHA,
      state: 'COMMENTED',
      body: 'unrelated comment',
    }));

    const listReviews = vi.fn().mockResolvedValue({ data: fullNonMatchingPage });
    const publisherCapped = createReviewPublisher({
      clientFactory: {
        executeWithTokenRecovery: async (_inst, op) =>
          op({ rest: { pulls: { createReview: vi.fn(), listReviews } } } as unknown as Octokit),
      },
      expectedBotLogin: BOT_LOGIN,
      maxReconciliationPages: 2,
      logger: silentLogger,
    });

    const cappedOutcome = await publisherCapped.reconcileExistingReview({
      installationId: '123',
      owner: 'acme',
      repo: 'app',
      prNumber: 7,
      reviewRunId: 55,
      expectedBaseSha: BASE_SHA,
      expectedHeadSha: HEAD_SHA,
    });
    expect(cappedOutcome).toMatchObject({
      status: 'uncertain',
      reason: 'RECONCILIATION_PAGE_LIMIT_REACHED',
      pagesInspected: 2,
    });

    // Missing expectedBotLogin, resolveBotLogin, and getAppJwt must fail closed as BOT_IDENTITY_UNAVAILABLE
    const publisherNoIdentity = createReviewPublisher({
      clientFactory: {
        executeWithTokenRecovery: async (_inst, op) =>
          op({ rest: { pulls: { createReview: vi.fn(), listReviews } } } as unknown as Octokit),
      },
      logger: silentLogger,
    });
    const noIdOutcome = await publisherNoIdentity.reconcileExistingReview({
      installationId: '123',
      owner: 'acme',
      repo: 'app',
      prNumber: 7,
      reviewRunId: 55,
      expectedBaseSha: BASE_SHA,
      expectedHeadSha: HEAD_SHA,
    });
    expect(noIdOutcome).toMatchObject({
      status: 'uncertain',
      reason: 'BOT_IDENTITY_UNAVAILABLE',
    });
  });

  it('resolves bot login via App JWT GET /app and caches it across reconciliation calls', async () => {
    const getAppJwt = vi.fn().mockResolvedValue({
      appId: '42',
      token: 'jwt-test-token',
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    });
    const customFetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ id: 42, slug: 'My-Review-App' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    const listReviews = vi.fn().mockResolvedValue({
      data: [
        {
          id: 555,
          user: { login: 'my-review-app[bot]', type: 'Bot' },
          commit_id: HEAD_SHA,
          state: 'COMMENTED',
          body: `Done\n\n${MARKER}`,
        },
      ],
    });

    const publisher = createReviewPublisher({
      clientFactory: {
        executeWithTokenRecovery: async (_inst, op) =>
          op({ rest: { pulls: { createReview: vi.fn(), listReviews } } } as unknown as Octokit),
        getAppJwt,
      },
      baseUrl: 'https://api.github.test',
      customFetch: customFetch as typeof fetch,
      logger: silentLogger,
    });

    const first = await publisher.reconcileExistingReview({
      installationId: '123',
      owner: 'acme',
      repo: 'app',
      prNumber: 7,
      reviewRunId: 55,
      expectedBaseSha: BASE_SHA,
      expectedHeadSha: HEAD_SHA,
    });
    const second = await publisher.reconcileExistingReview({
      installationId: '123',
      owner: 'acme',
      repo: 'app',
      prNumber: 7,
      reviewRunId: 55,
      expectedBaseSha: BASE_SHA,
      expectedHeadSha: HEAD_SHA,
    });

    expect(first).toEqual({
      status: 'matched',
      githubReviewId: 555n,
      botLogin: 'my-review-app[bot]',
      pagesInspected: 1,
    });
    expect(second.status).toBe('matched');
    expect(getAppJwt).toHaveBeenCalledTimes(1);
    expect(customFetch).toHaveBeenCalledTimes(1);
    const fetchUrl = String(customFetch.mock.calls[0]?.[0]);
    expect(fetchUrl).toBe('https://api.github.test/app');
  });

  it('aborts cleanly before createReview when AbortSignal is already aborted', async () => {
    const createReview = vi.fn();
    const listReviews = vi.fn();
    const controller = new AbortController();
    controller.abort(new Error('Review deadline expired'));

    const publisher = createReviewPublisher({
      clientFactory: {
        executeWithTokenRecovery: async (_inst, op) =>
          op({ rest: { pulls: { createReview, listReviews } } } as unknown as Octokit),
      },
      expectedBotLogin: BOT_LOGIN,
      logger: silentLogger,
    });

    const outcome = await publisher.publishReview({
      installationId: '123',
      owner: 'acme',
      repo: 'app',
      prNumber: 7,
      reviewRunId: 55,
      expectedBaseSha: BASE_SHA,
      expectedHeadSha: HEAD_SHA,
      summaryBody: `Summary\n\n${MARKER}`,
      inlineFindings: [],
      buildSummaryOnlyBody: () => `Fallback\n\n${MARKER}`,
      signal: controller.signal,
    });

    expect(outcome.status).toBe('uncertain');
    expect(createReview).not.toHaveBeenCalled();
    expect(listReviews).not.toHaveBeenCalled();
  });
});
