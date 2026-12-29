import { createPrivateKey } from 'node:crypto';
import { createAppAuth } from '@octokit/auth-app';
import { RequestError } from '@octokit/request-error';
import { Octokit } from '@octokit/rest';
import type { Logger } from 'pino';
import { DECIMAL_STRING_REGEX } from '../../utils/bigint.js';
import { sanitizeErrorForPersistence } from '../../utils/error-sanitizer.js';
import { AppError, NonRetryableError, RateLimitError, RetryableError } from '../../utils/errors.js';
import { validateGitHubApiBaseUrl } from '../../utils/github-url.js';

type AuthInterface = ReturnType<typeof createAppAuth>;

const PEM_KEY_BLOCK_REGEX =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\r\n]+[\s\S]+[\r\n]+-----END [A-Z0-9 ]*PRIVATE KEY-----/;

export class GitHubAuthenticationError extends NonRetryableError {
  constructor(message: string, cause?: unknown) {
    super(message, 'GITHUB_AUTH_ERROR', 401, cause);
  }
}

export const MAX_GITHUB_RETRY_AFTER_SECONDS = 3600;

export class GitHubRateLimitError extends RateLimitError {
  public readonly resetAtEpochSeconds: number | undefined;
  public readonly remaining: number | undefined;
  public readonly httpStatus: number | undefined;

  constructor(
    message: string,
    options: {
      retryAfterSeconds?: number | undefined;
      resetAtEpochSeconds?: number | undefined;
      remaining?: number | undefined;
      httpStatus?: number | undefined;
      cause?: unknown;
    } = {},
  ) {
    super(message, options.retryAfterSeconds, options.cause);
    this.resetAtEpochSeconds = options.resetAtEpochSeconds;
    this.remaining = options.remaining;
    this.httpStatus = options.httpStatus;
  }
}

export interface GitHubRateLimitInfo {
  isRateLimited: boolean;
  retryAfterSeconds: number | undefined;
  resetAtEpochSeconds: number | undefined;
  remaining: number | undefined;
}

export interface GitHubAppClientFactoryOptions {
  appId: string | undefined;
  privateKey: string | undefined;
  baseUrl?: string;
  isProduction?: boolean;
  requestTimeoutMs: number;
  logger: Logger;
  customFetch?: typeof fetch;
  authFactory?: typeof createAppAuth;
}

export interface AppJwtTokenResult {
  appId: string;
  token: string;
  expiresAt: string;
}

export interface InstallationAccessTokenResult {
  installationId: string;
  token: string;
  createdAt: string;
  expiresAt: string;
  repositorySelection: 'all' | 'selected';
}

export interface GitHubClientFactory {
  getAppJwt: () => Promise<AppJwtTokenResult>;
  getInstallationAccessToken: (
    installationId: string | bigint,
    options?: { refresh?: boolean },
  ) => Promise<InstallationAccessTokenResult>;
  createInstallationOctokit: (installationId: string | bigint) => Octokit;
  executeWithTokenRecovery: <T>(
    installationId: string | bigint,
    operation: (octokit: Octokit) => Promise<T>,
  ) => Promise<T>;
}

/**
 * Normalizes escaped newline sequences in PEM env strings and verifies key parsing
 * without ever exposing key material in logs or error messages.
 */
export function normalizeAndValidatePrivateKey(rawPrivateKey: string | undefined): string {
  if (!rawPrivateKey || rawPrivateKey.trim().length === 0) {
    throw new GitHubAuthenticationError('GITHUB_PRIVATE_KEY is required for GitHub App auth');
  }

  const normalized = rawPrivateKey
    .replace(/\\r\\n/g, '\n')
    .replace(/\\n/g, '\n')
    .replace(/\r\n/g, '\n')
    .trim();

  if (!PEM_KEY_BLOCK_REGEX.test(normalized)) {
    throw new GitHubAuthenticationError('GITHUB_PRIVATE_KEY is not a valid PEM private key block');
  }

  try {
    createPrivateKey({ key: normalized, format: 'pem' });
  } catch (err) {
    throw new GitHubAuthenticationError(
      'GITHUB_PRIVATE_KEY failed cryptographic key validation',
      err,
    );
  }

  return `${normalized}\n`;
}

export function normalizeInstallationIdString(installationId: string | bigint): string {
  const value = typeof installationId === 'bigint' ? installationId.toString(10) : installationId;
  if (!DECIMAL_STRING_REGEX.test(value)) {
    throw new GitHubAuthenticationError('installationId must be a valid decimal identifier');
  }
  return value;
}

const RECOGNIZED_GITHUB_RATE_LIMIT_MESSAGE_REGEX =
  /secondary rate limit|api rate limit exceeded|abuse detection/i;

function clampRetryAfterSeconds(rawSeconds: number | undefined): number {
  if (rawSeconds === undefined || !Number.isFinite(rawSeconds)) {
    return 60;
  }
  return Math.min(MAX_GITHUB_RETRY_AFTER_SECONDS, Math.max(1, Math.trunc(rawSeconds)));
}

/**
 * Parses primary (`x-ratelimit-*`) and secondary (`retry-after`) GitHub rate-limit headers.
 * Never classifies generic HTTP 403 authorization failures as rate limits merely because
 * GitHub attaches standard `x-ratelimit-reset` headers when `x-ratelimit-remaining > 0`.
 */
export function parseGitHubRateLimitHeaders(
  headers: Record<string, string | number | undefined> | undefined,
  statusCode?: number,
  message = '',
): GitHubRateLimitInfo {
  if (!headers) {
    const looksRateLimited =
      statusCode === 429 ||
      (statusCode === 403 && RECOGNIZED_GITHUB_RATE_LIMIT_MESSAGE_REGEX.test(message));
    return {
      isRateLimited: looksRateLimited,
      retryAfterSeconds: looksRateLimited ? 60 : undefined,
      resetAtEpochSeconds: undefined,
      remaining: undefined,
    };
  }

  const retryAfterRaw = readHeader(headers, 'retry-after');
  const remainingRaw = readHeader(headers, 'x-ratelimit-remaining');
  const resetRaw = readHeader(headers, 'x-ratelimit-reset');

  const remaining = parseNonNegativeInt(remainingRaw);
  const resetAtEpochSeconds = parseNonNegativeInt(resetRaw);
  const explicitRetryAfterSeconds = parseNonNegativeInt(retryAfterRaw);

  const isRateLimited =
    statusCode === 429 ||
    (statusCode === 403 &&
      (remaining === 0 ||
        explicitRetryAfterSeconds !== undefined ||
        RECOGNIZED_GITHUB_RATE_LIMIT_MESSAGE_REGEX.test(message)));

  let retryAfterSeconds: number | undefined = explicitRetryAfterSeconds;
  if (isRateLimited) {
    if (retryAfterSeconds === undefined && resetAtEpochSeconds !== undefined) {
      const nowSec = Math.floor(Date.now() / 1000);
      retryAfterSeconds = Math.max(1, resetAtEpochSeconds - nowSec);
    }
    retryAfterSeconds = clampRetryAfterSeconds(retryAfterSeconds);
  } else if (retryAfterSeconds !== undefined) {
    retryAfterSeconds = clampRetryAfterSeconds(retryAfterSeconds);
  }

  return {
    isRateLimited,
    retryAfterSeconds,
    resetAtEpochSeconds,
    remaining,
  };
}

/**
 * Classifies Octokit / HTTP errors into typed RetryableError, RateLimitError, or NonRetryableError
 * while keeping secrets and tokens out of error metadata.
 */
export function classifyGitHubError(err: unknown): AppError {
  if (err instanceof AppError) {
    return err;
  }

  if (err instanceof RequestError) {
    const rateInfo = parseGitHubRateLimitHeaders(err.response?.headers, err.status, err.message);
    if (rateInfo.isRateLimited) {
      return new GitHubRateLimitError('GitHub API rate limit exceeded', {
        retryAfterSeconds: rateInfo.retryAfterSeconds,
        resetAtEpochSeconds: rateInfo.resetAtEpochSeconds,
        remaining: rateInfo.remaining,
        httpStatus: err.status,
        cause: err,
      });
    }

    if (err.status === 401) {
      return new GitHubAuthenticationError('GitHub API authentication failed (401)', err);
    }

    if (err.status >= 500 || err.status === 408) {
      return new RetryableError(
        `Transient GitHub API failure (HTTP ${String(err.status)})`,
        'GITHUB_TRANSIENT_ERROR',
        err,
      );
    }

    return new NonRetryableError(
      `GitHub API request rejected (HTTP ${String(err.status)})`,
      `GITHUB_HTTP_${String(err.status)}`,
      err.status,
      err,
    );
  }

  if (err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError')) {
    return new RetryableError('GitHub API request timed out', 'GITHUB_TIMEOUT', err);
  }

  const sanitized = sanitizeErrorForPersistence(err, 200);
  if (sanitized.code === 'ECONNRESET' || sanitized.code === 'ETIMEDOUT') {
    return new RetryableError(`GitHub network error: ${sanitized.message}`, sanitized.code, err);
  }

  return new NonRetryableError(
    `Unexpected GitHub API failure: ${sanitized.message}`,
    sanitized.code,
    502,
    err,
  );
}

/**
 * Wraps fetch with an explicit bounded AbortController timeout so hung GitHub calls abort cleanly.
 */
export function createTimeoutFetch(
  timeoutMs: number,
  baseFetch: typeof fetch = fetch,
): typeof fetch {
  const boundedMs = Math.max(100, Math.trunc(timeoutMs));

  return async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const timeoutSignal = AbortSignal.timeout(boundedMs);
    const combinedSignal = init?.signal
      ? AbortSignal.any([init.signal, timeoutSignal])
      : timeoutSignal;

    return baseFetch(input, {
      ...init,
      signal: combinedSignal,
    });
  };
}

/**
 * Factory for GitHub App JWT generation, short-lived SDK-managed installation tokens,
 * and bounded-timeout installation-scoped Octokit clients.
 */
export function createGitHubClientFactory(
  options: GitHubAppClientFactoryOptions,
): GitHubClientFactory {
  if (!options.appId || !DECIMAL_STRING_REGEX.test(options.appId.trim())) {
    throw new GitHubAuthenticationError('GITHUB_APP_ID must be a non-empty decimal integer string');
  }

  const appId = options.appId.trim();
  const privateKey = normalizeAndValidatePrivateKey(options.privateKey);
  const isProduction = options.isProduction ?? process.env['NODE_ENV'] === 'production';
  const baseUrlCheck = validateGitHubApiBaseUrl(options.baseUrl ?? 'https://api.github.com', {
    isProduction,
  });
  if (!baseUrlCheck.ok) {
    throw new GitHubAuthenticationError(baseUrlCheck.message);
  }
  const baseUrl = baseUrlCheck.normalizedUrl;
  const boundedFetch = createTimeoutFetch(options.requestTimeoutMs, options.customFetch ?? fetch);
  const buildAuth = options.authFactory ?? createAppAuth;

  const octokitLogger = {
    debug: (msg: string) => {
      options.logger.debug({ component: 'octokit' }, msg);
    },
    info: (msg: string) => {
      options.logger.info({ component: 'octokit' }, msg);
    },
    warn: (msg: string) => {
      options.logger.warn({ component: 'octokit' }, msg);
    },
    error: (msg: string) => {
      const sanitized = sanitizeErrorForPersistence(msg, 200);
      options.logger.error({ component: 'octokit', message: sanitized.message }, 'Octokit error');
    },
  };

  let authInstance: AuthInterface | null = null;
  const getAuth = (): AuthInterface => {
    if (!authInstance) {
      authInstance = buildAuth({
        appId,
        privateKey,
        request: new Octokit({
          baseUrl,
          request: { fetch: boundedFetch },
          log: octokitLogger,
        }).request,
      });
    }
    return authInstance;
  };

  const getAppJwt = async (): Promise<AppJwtTokenResult> => {
    try {
      const auth = getAuth();
      const result = await auth({ type: 'app' });
      return {
        appId: String(result.appId),
        token: result.token,
        expiresAt: result.expiresAt,
      };
    } catch (err) {
      throw new GitHubAuthenticationError('Failed to generate GitHub App JWT', err);
    }
  };

  const getInstallationAccessToken = async (
    installationId: string | bigint,
    tokenOptions: { refresh?: boolean } = {},
  ): Promise<InstallationAccessTokenResult> => {
    const normalizedId = normalizeInstallationIdString(installationId);
    try {
      const auth = getAuth();
      let result = await auth({
        type: 'installation',
        installationId: normalizedId,
        ...(tokenOptions.refresh === true ? { refresh: true } : {}),
      });

      // Proactively refresh if token expires within 60 seconds
      const expiresMs = Date.parse(result.expiresAt);
      if (!tokenOptions.refresh && Number.isFinite(expiresMs) && expiresMs - Date.now() <= 60_000) {
        result = await auth({
          type: 'installation',
          installationId: normalizedId,
          refresh: true,
        });
      }

      return {
        installationId: normalizedId,
        token: result.token,
        createdAt: result.createdAt,
        expiresAt: result.expiresAt,
        repositorySelection: result.repositorySelection,
      };
    } catch (err) {
      const classified = classifyGitHubError(err);
      if (classified instanceof GitHubRateLimitError) {
        throw classified;
      }
      throw new GitHubAuthenticationError(
        `Failed to obtain installation access token for installation ${normalizedId}`,
        err,
      );
    }
  };

  const createInstallationOctokit = (installationId: string | bigint): Octokit => {
    const normalizedId = normalizeInstallationIdString(installationId);
    const octokit = new Octokit({
      baseUrl,
      authStrategy: buildAuth,
      auth: {
        appId,
        privateKey,
        installationId: normalizedId,
      },
      request: {
        fetch: boundedFetch,
      },
      log: octokitLogger,
    });

    octokit.hook.error('request', (err) => {
      throw classifyGitHubError(err);
    });

    return octokit;
  };

  const executeWithTokenRecovery = async <T>(
    installationId: string | bigint,
    operation: (octokit: Octokit) => Promise<T>,
  ): Promise<T> => {
    const normalizedId = normalizeInstallationIdString(installationId);
    const client = createInstallationOctokit(normalizedId);
    try {
      return await operation(client);
    } catch (err) {
      const classified = classifyGitHubError(err);
      if (classified instanceof GitHubAuthenticationError) {
        options.logger.warn(
          { installationId: normalizedId },
          'Retrying GitHub request after forced installation token refresh',
        );
        await getInstallationAccessToken(normalizedId, { refresh: true });
        const refreshedClient = createInstallationOctokit(normalizedId);
        return await operation(refreshedClient);
      }
      throw classified;
    }
  };

  return {
    getAppJwt,
    getInstallationAccessToken,
    createInstallationOctokit,
    executeWithTokenRecovery,
  };
}

function readHeader(
  headers: Record<string, string | number | undefined>,
  targetName: string,
): string | undefined {
  const lower = targetName.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower && value !== undefined) {
      return String(value).trim();
    }
  }
  return undefined;
}

function parseNonNegativeInt(raw: string | undefined): number | undefined {
  if (!raw || !/^\d+$/.test(raw)) {
    return undefined;
  }
  const parsed = Number.parseInt(raw, 10);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}
