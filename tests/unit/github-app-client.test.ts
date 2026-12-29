import { generateKeyPairSync } from 'node:crypto';
import { Writable } from 'node:stream';
import type { createAppAuth } from '@octokit/auth-app';
import { RequestError } from '@octokit/request-error';
import { describe, expect, it, vi } from 'vitest';
import {
  classifyGitHubError,
  createGitHubClientFactory,
  createTimeoutFetch,
  GitHubAuthenticationError,
  GitHubRateLimitError,
  normalizeAndValidatePrivateKey,
  normalizeInstallationIdString,
  parseGitHubRateLimitHeaders,
} from '../../src/modules/github/github-app.client.js';
import { NonRetryableError, RetryableError } from '../../src/utils/errors.js';
import { createLogger } from '../../src/utils/logger.js';

const { privateKey: TEST_PKCS8_PEM } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});

function createSilentTestLogger() {
  return createLogger({ level: 'silent', service: 'api', nodeEnv: 'test' });
}

describe('GitHub App Authentication & Octokit Client Factory (mocked)', () => {
  it('validates and normalizes multiline and escaped single-line PEM private keys', () => {
    const normalizedDirect = normalizeAndValidatePrivateKey(TEST_PKCS8_PEM);
    expect(normalizedDirect).toContain('BEGIN PRIVATE KEY');

    const escapedSingleLine = TEST_PKCS8_PEM.replace(/\n/g, '\\n');
    const normalizedEscaped = normalizeAndValidatePrivateKey(escapedSingleLine);
    expect(normalizedEscaped).toContain('\n');
    expect(normalizedEscaped).not.toContain('\\n');

    expect(() => normalizeAndValidatePrivateKey(undefined)).toThrow(GitHubAuthenticationError);
    expect(() => normalizeAndValidatePrivateKey('   ')).toThrow(GitHubAuthenticationError);
    expect(() => normalizeAndValidatePrivateKey('SECRET_GARBAGE_NOT_A_KEY')).toThrow(
      GitHubAuthenticationError,
    );
  });

  it('validates installationId as decimal string or bigint', () => {
    expect(normalizeInstallationIdString('9876543210123')).toBe('9876543210123');
    expect(normalizeInstallationIdString(9876543210123n)).toBe('9876543210123');
    expect(() => normalizeInstallationIdString('abc')).toThrow(GitHubAuthenticationError);
    expect(() => normalizeInstallationIdString('-5')).toThrow(GitHubAuthenticationError);
  });

  it('fails fast on invalid GITHUB_APP_ID when creating client factory', () => {
    const logger = createSilentTestLogger();
    expect(() =>
      createGitHubClientFactory({
        appId: 'not-numeric',
        privateKey: TEST_PKCS8_PEM,
        requestTimeoutMs: 5000,
        logger,
      }),
    ).toThrow(GitHubAuthenticationError);

    expect(() =>
      createGitHubClientFactory({
        appId: undefined,
        privateKey: TEST_PKCS8_PEM,
        requestTimeoutMs: 5000,
        logger,
      }),
    ).toThrow(GitHubAuthenticationError);
  });

  it('generates a real signed GitHub App JWT locally without making network calls', async () => {
    const factory = createGitHubClientFactory({
      appId: '123456',
      privateKey: TEST_PKCS8_PEM,
      requestTimeoutMs: 5000,
      logger: createSilentTestLogger(),
    });

    const jwtResult = await factory.getAppJwt();
    expect(jwtResult.appId).toBe('123456');
    expect(jwtResult.token.split('.')).toHaveLength(3);
    expect(Date.parse(jwtResult.expiresAt)).toBeGreaterThan(Date.now());
  });

  it('proactively refreshes installation tokens expiring within 60 seconds and caches long-lived ones', async () => {
    const soonExpiring = new Date(Date.now() + 30_000).toISOString();
    const freshExpiry = new Date(Date.now() + 3_600_000).toISOString();

    const authMock = vi
      .fn()
      .mockResolvedValueOnce({
        type: 'token',
        tokenType: 'installation',
        token: 'ghs_expiring_token',
        installationId: 42,
        createdAt: new Date().toISOString(),
        expiresAt: soonExpiring,
        repositorySelection: 'selected',
        permissions: {},
        singleFileName: null,
      })
      .mockResolvedValueOnce({
        type: 'token',
        tokenType: 'installation',
        token: 'ghs_refreshed_token',
        installationId: 42,
        createdAt: new Date().toISOString(),
        expiresAt: freshExpiry,
        repositorySelection: 'selected',
        permissions: {},
        singleFileName: null,
      });

    const factory = createGitHubClientFactory({
      appId: '123456',
      privateKey: TEST_PKCS8_PEM,
      requestTimeoutMs: 5000,
      logger: createSilentTestLogger(),
      authFactory: () => authMock as unknown as ReturnType<typeof createAppAuth>,
    });

    const tokenResult = await factory.getInstallationAccessToken('42');
    expect(tokenResult.token).toBe('ghs_refreshed_token');
    expect(authMock).toHaveBeenCalledTimes(2);
    expect(authMock).toHaveBeenNthCalledWith(1, {
      type: 'installation',
      installationId: '42',
    });
    expect(authMock).toHaveBeenNthCalledWith(2, {
      type: 'installation',
      installationId: '42',
      refresh: true,
    });

    authMock.mockResolvedValueOnce({
      type: 'token',
      tokenType: 'installation',
      token: 'ghs_valid_token',
      installationId: 42,
      createdAt: new Date().toISOString(),
      expiresAt: freshExpiry,
      repositorySelection: 'all',
      permissions: {},
      singleFileName: null,
    });

    const validTokenResult = await factory.getInstallationAccessToken('42');
    expect(validTokenResult.token).toBe('ghs_valid_token');
    expect(authMock).toHaveBeenCalledTimes(3);
  });

  it('recovers from 401 installation token expiry in executeWithTokenRecovery', async () => {
    const freshExpiry = new Date(Date.now() + 3_600_000).toISOString();
    const authMock = vi.fn().mockResolvedValue({
      type: 'token',
      tokenType: 'installation',
      token: 'ghs_recovered_token',
      installationId: 777,
      createdAt: new Date().toISOString(),
      expiresAt: freshExpiry,
      repositorySelection: 'all',
      permissions: {},
      singleFileName: null,
    });

    const factory = createGitHubClientFactory({
      appId: '123456',
      privateKey: TEST_PKCS8_PEM,
      requestTimeoutMs: 5000,
      logger: createSilentTestLogger(),
      authFactory: () => authMock as unknown as ReturnType<typeof createAppAuth>,
    });

    let calls = 0;
    const result = await factory.executeWithTokenRecovery('777', () => {
      calls += 1;
      if (calls === 1) {
        return Promise.reject(
          new RequestError('Bad credentials', 401, {
            request: { method: 'GET', url: 'https://api.github.com/repos/a/b', headers: {} },
            response: {
              url: 'https://api.github.com/repos/a/b',
              status: 401,
              headers: {},
              data: {},
            },
          }),
        );
      }
      return Promise.resolve('recovered-ok');
    });

    expect(result).toBe('recovered-ok');
    expect(calls).toBe(2);
    expect(authMock).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'installation', installationId: '777', refresh: true }),
    );
  });

  it('parses primary and secondary rate-limit headers and classifies errors safely', () => {
    const futureReset = Math.floor(Date.now() / 1000) + 120;
    const primaryLimit = parseGitHubRateLimitHeaders(
      { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(futureReset) },
      403,
      'API rate limit exceeded',
    );
    expect(primaryLimit.isRateLimited).toBe(true);
    expect(primaryLimit.remaining).toBe(0);
    expect(primaryLimit.resetAtEpochSeconds).toBe(futureReset);
    expect(primaryLimit.retryAfterSeconds).toBeGreaterThanOrEqual(1);

    const secondaryReqErr = new RequestError('You have exceeded a secondary rate limit', 429, {
      request: { method: 'GET', url: 'https://api.github.com/test', headers: {} },
      response: {
        url: 'https://api.github.com/test',
        status: 429,
        headers: { 'retry-after': '45' },
        data: {},
      },
    });
    const classified429 = classifyGitHubError(secondaryReqErr);
    if (!(classified429 instanceof GitHubRateLimitError)) {
      throw new Error('Expected GitHubRateLimitError');
    }
    expect(classified429.isRetryable).toBe(true);
    expect(classified429.retryAfterSeconds).toBe(45);

    const req503 = new RequestError('Service unavailable', 503, {
      request: { method: 'GET', url: 'https://api.github.com/test', headers: {} },
      response: { url: 'https://api.github.com/test', status: 503, headers: {}, data: {} },
    });
    expect(classifyGitHubError(req503)).toBeInstanceOf(RetryableError);

    const req404 = new RequestError('Not found', 404, {
      request: { method: 'GET', url: 'https://api.github.com/test', headers: {} },
      response: { url: 'https://api.github.com/test', status: 404, headers: {}, data: {} },
    });
    expect(classifyGitHubError(req404)).toBeInstanceOf(NonRetryableError);

    // Generic HTTP 403 with remaining > 0 and x-ratelimit-reset MUST NOT be classified as a rate limit
    const generic403 = new RequestError('Resource not accessible by integration', 403, {
      request: {
        method: 'POST',
        url: 'https://api.github.com/repos/a/b/pulls/1/reviews',
        headers: {},
      },
      response: {
        url: 'https://api.github.com/repos/a/b/pulls/1/reviews',
        status: 403,
        headers: { 'x-ratelimit-remaining': '4999', 'x-ratelimit-reset': String(futureReset) },
        data: {},
      },
    });
    const classifiedGeneric403 = classifyGitHubError(generic403);
    expect(classifiedGeneric403).toBeInstanceOf(NonRetryableError);
    expect(classifiedGeneric403).not.toBeInstanceOf(GitHubRateLimitError);

    // Recognized HTTP 403 secondary rate limit message MUST be classified as GitHubRateLimitError
    const secondary403 = new RequestError('You have exceeded a secondary rate limit', 403, {
      request: {
        method: 'POST',
        url: 'https://api.github.com/repos/a/b/pulls/1/reviews',
        headers: {},
      },
      response: {
        url: 'https://api.github.com/repos/a/b/pulls/1/reviews',
        status: 403,
        headers: { 'x-ratelimit-remaining': '4999', 'retry-after': '75' },
        data: {},
      },
    });
    const classifiedSecondary403 = classifyGitHubError(secondary403);
    expect(classifiedSecondary403).toBeInstanceOf(GitHubRateLimitError);
    if (classifiedSecondary403 instanceof GitHubRateLimitError) {
      expect(classifiedSecondary403.retryAfterSeconds).toBe(75);
      expect(classifiedSecondary403.httpStatus).toBe(403);
    }
  });

  it('enforces bounded fetch timeouts via AbortSignal and classifies timeouts as retryable', async () => {
    const hangingFetch: typeof fetch = (_input, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          const abortErr = new Error('The operation was aborted due to timeout');
          abortErr.name = 'TimeoutError';
          reject(abortErr);
        });
      });

    const timeoutFetch = createTimeoutFetch(100, hangingFetch);
    await expect(timeoutFetch('https://api.github.com/test')).rejects.toThrow();

    const timeoutErr = new Error('Timed out');
    timeoutErr.name = 'TimeoutError';
    const classified = classifyGitHubError(timeoutErr);
    expect(classified).toBeInstanceOf(RetryableError);
    expect(classified.code).toBe('GITHUB_TIMEOUT');
  });

  it('never leaks private keys or tokens into Pino logs during authentication errors', async () => {
    const logChunks: string[] = [];
    const destination = new Writable({
      write(chunk, _encoding, callback) {
        logChunks.push(chunk.toString());
        callback();
      },
    });
    const capturingLogger = createLogger({
      level: 'info',
      service: 'api',
      nodeEnv: 'production',
      destination,
    });

    const secretToken = 'ghs_superSecretTokenValue999';
    const failingAuthMock = vi
      .fn()
      .mockRejectedValue(
        new Error(`Auth crashed with token=${secretToken} and key=${TEST_PKCS8_PEM.slice(0, 60)}`),
      );

    const factory = createGitHubClientFactory({
      appId: '123456',
      privateKey: TEST_PKCS8_PEM,
      requestTimeoutMs: 5000,
      logger: capturingLogger,
      authFactory: () => failingAuthMock as unknown as ReturnType<typeof createAppAuth>,
    });

    await expect(factory.getInstallationAccessToken('42')).rejects.toThrow(
      GitHubAuthenticationError,
    );

    const logs = logChunks.join('');
    expect(logs).not.toContain(secretToken);
    expect(logs).not.toContain('BEGIN PRIVATE KEY');
  });

  it('validates baseUrl in createGitHubClientFactory to block insecure HTTP, credentials, queries, and fragments', () => {
    const logger = createSilentTestLogger();

    for (const unsafeUrl of [
      'http://api.github.com',
      'https://user:secret@api.github.com',
      'https://api.github.com/?token=leak',
      'https://api.github.com/#frag',
      'http://localhost:4000',
    ]) {
      expect(() =>
        createGitHubClientFactory({
          appId: '123456',
          privateKey: TEST_PKCS8_PEM,
          baseUrl: unsafeUrl,
          isProduction: true,
          requestTimeoutMs: 5000,
          logger,
        }),
      ).toThrow(GitHubAuthenticationError);
    }

    expect(() =>
      createGitHubClientFactory({
        appId: '123456',
        privateKey: TEST_PKCS8_PEM,
        baseUrl: 'https://github.enterprise.local/api/v3',
        isProduction: true,
        requestTimeoutMs: 5000,
        logger,
      }),
    ).not.toThrow();

    expect(() =>
      createGitHubClientFactory({
        appId: '123456',
        privateKey: TEST_PKCS8_PEM,
        baseUrl: 'http://127.0.0.1:4000',
        isProduction: false,
        requestTimeoutMs: 5000,
        logger,
      }),
    ).not.toThrow();
  });
});
