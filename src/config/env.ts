import { createPrivateKey, X509Certificate } from 'node:crypto';
import { z } from 'zod';
import { DECIMAL_STRING_REGEX } from '../utils/bigint.js';
import { validateDatabaseSslCaFilePath, validateDatabaseUrl } from '../utils/database-url.js';
import { ConfigurationError } from '../utils/errors.js';
import { validateGitHubApiBaseUrl } from '../utils/github-url.js';
import {
  loadRedisSslCaBundle,
  validateRedisSslCaFilePath,
  validateRedisUrl,
} from '../utils/redis-url.js';

function createBooleanStringSchema(defaultValue: boolean) {
  return z
    .string()
    .optional()
    .transform((val, ctx) => {
      if (val === undefined || val.trim() === '') {
        return defaultValue;
      }
      const normalized = val.trim().toLowerCase();
      if (normalized === 'true') {
        return true;
      }
      if (normalized === 'false') {
        return false;
      }
      ctx.addIssue({
        code: 'custom',
        message: `Expected boolean string "true" or "false", received "${val}"`,
      });
      return z.NEVER;
    });
}

function createBoundedIntSchema(defaultValue: number, min: number, max: number) {
  return z
    .string()
    .optional()
    .transform((val, ctx) => {
      if (val === undefined || val.trim() === '') {
        return defaultValue;
      }
      if (!/^-?\d+$/.test(val.trim())) {
        ctx.addIssue({
          code: 'custom',
          message: `Expected integer string, received "${val}"`,
        });
        return z.NEVER;
      }
      const parsed = Number.parseInt(val.trim(), 10);
      if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
        ctx.addIssue({
          code: 'custom',
          message: `Expected integer between ${String(min)} and ${String(max)}, received ${String(parsed)}`,
        });
        return z.NEVER;
      }
      return parsed;
    });
}

function createOptionalBoundedIntSchema(min: number, max: number) {
  return z
    .string()
    .optional()
    .transform((val, ctx) => {
      if (val === undefined || val.trim() === '') {
        return undefined;
      }
      if (!/^-?\d+$/.test(val.trim())) {
        ctx.addIssue({
          code: 'custom',
          message: `Expected integer string, received "${val}"`,
        });
        return z.NEVER;
      }
      const parsed = Number.parseInt(val.trim(), 10);
      if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
        ctx.addIssue({
          code: 'custom',
          message: `Expected integer between ${String(min)} and ${String(max)}, received ${String(parsed)}`,
        });
        return z.NEVER;
      }
      return parsed;
    });
}

function optionalTrimmedString() {
  return z
    .string()
    .optional()
    .transform((val) => {
      if (val === undefined) {
        return undefined;
      }
      const trimmed = val.trim();
      return trimmed.length > 0 ? trimmed : undefined;
    });
}

const POSITIVE_DECIMAL_STRING_REGEX = /^[1-9]\d*$/;
const PEM_PRIVATE_KEY_BLOCK_REGEX =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\r\n]+[\s\S]+[\r\n]+-----END [A-Z0-9 ]*PRIVATE KEY-----/;
const PEM_CERT_BLOCK_REGEX =
  /-----BEGIN CERTIFICATE-----[\r\n]+[\s\S]+?[\r\n]+-----END CERTIFICATE-----/g;

const KNOWN_PLACEHOLDER_SECRETS = new Set([
  'secret',
  'changeme',
  'change-me',
  'placeholder',
  'example',
  'test',
  'dev',
  'dev_secret',
  'webhook_secret',
  'your_webhook_secret',
  'whsec_placeholder',
  'your_private_key',
  'replace_me',
  'password',
]);

function normalizeEscapedPem(raw: string): string {
  return raw
    .replace(/\\r\\n/g, '\n')
    .replace(/\\n/g, '\n')
    .replace(/\r\n/g, '\n')
    .trim();
}

function validateProductionPrivateKey(rawPrivateKey: string): string | null {
  const normalized = normalizeEscapedPem(rawPrivateKey);
  if (KNOWN_PLACEHOLDER_SECRETS.has(normalized.toLowerCase())) {
    return 'GITHUB_PRIVATE_KEY must not be a placeholder value in production';
  }
  if (!PEM_PRIVATE_KEY_BLOCK_REGEX.test(normalized)) {
    return 'GITHUB_PRIVATE_KEY must be a valid PEM private key block in production';
  }
  try {
    createPrivateKey({ key: normalized, format: 'pem' });
  } catch {
    return 'GITHUB_PRIVATE_KEY failed cryptographic key validation in production';
  }
  return null;
}

function validateCaCertificateBundle(rawCa: string): string | null {
  const normalized = normalizeEscapedPem(rawCa);
  const blocks = normalized.match(PEM_CERT_BLOCK_REGEX);
  if (!blocks || blocks.length === 0) {
    return 'DATABASE_SSL_CA must contain at least one valid PEM X.509 certificate';
  }
  for (const block of blocks) {
    try {
      // Parses ASN.1/DER structure without logging certificate or sensitive content.
      new X509Certificate(block);
    } catch {
      return 'DATABASE_SSL_CA contains an invalid PEM X.509 certificate';
    }
  }
  return null;
}

const rawEnvSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    LOG_LEVEL: z
      .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
      .default('info'),
    API_HOST: z.string().trim().min(1).default('127.0.0.1'),
    API_PORT: createBoundedIntSchema(3000, 1, 65535),
    MAX_CONCURRENT_WEBHOOK_REQUESTS: createBoundedIntSchema(20, 1, 500),
    MAX_WEBHOOK_INFLIGHT_BYTES: createBoundedIntSchema(104857600, 1024, 1073741824),
    SHUTDOWN_TIMEOUT_MS: createBoundedIntSchema(15000, 1000, 120000),

    DATABASE_URL: z.string().trim().min(1, 'DATABASE_URL is required'),
    DATABASE_SSL_CA: optionalTrimmedString(),
    DATABASE_SSL_CA_FILE: z.string().optional(),
    REDIS_URL: z.string().trim().min(1, 'REDIS_URL is required'),
    REDIS_SSL_CA_FILE: z.string().optional(),
    REDIS_TLS_REJECT_UNAUTHORIZED: createBooleanStringSchema(true),
    NODE_TLS_REJECT_UNAUTHORIZED: optionalTrimmedString(),
    DB_HEALTHCHECK_TIMEOUT_MS: createBoundedIntSchema(3000, 200, 30000),
    REDIS_HEALTHCHECK_TIMEOUT_MS: createBoundedIntSchema(3000, 200, 30000),
    REDIS_CONNECT_TIMEOUT_MS: createBoundedIntSchema(5000, 500, 60000),

    WORKER_CONCURRENCY: createBoundedIntSchema(5, 1, 100),
    MAX_CONCURRENT_REVIEWS_PER_INSTALLATION: createBoundedIntSchema(2, 1, 50),
    OUTBOX_POLL_INTERVAL_MS: createBoundedIntSchema(5000, 250, 60000),
    OUTBOX_BATCH_SIZE: createBoundedIntSchema(25, 1, 200),
    OUTBOX_LEASE_TTL_MS: createBoundedIntSchema(30000, 5000, 300000),
    MAX_OUTBOX_ATTEMPTS: createBoundedIntSchema(10, 1, 100),
    MAX_OUTBOX_PENDING: createBoundedIntSchema(500, 10, 100000),
    REVIEW_LEASE_TTL_MS: createBoundedIntSchema(180000, 10000, 900000),
    BULLMQ_LOCK_DURATION_MS: createBoundedIntSchema(60000, 5000, 300000),
    REVIEW_MAX_PROCESSING_MS: createBoundedIntSchema(120000, 5000, 900000),
    MAX_REVIEW_ATTEMPTS: createBoundedIntSchema(4, 1, 20),

    BRANCH_PUSH_PAGE_SIZE: createBoundedIntSchema(100, 1, 100),
    MAX_BRANCH_PUSH_PAGES_PER_JOB: createBoundedIntSchema(2, 1, 20),
    MAX_BRANCH_PUSH_RECONCILIATION_PASSES: createBoundedIntSchema(5, 1, 20),

    MAX_WEBHOOK_BODY_BYTES: createOptionalBoundedIntSchema(1024, 26214400),
    WEBHOOK_MAX_BODY_BYTES: createOptionalBoundedIntSchema(1024, 26214400),
    MAX_CHANGED_FILES_MANIFEST: createBoundedIntSchema(3000, 1, 3000),
    MAX_FILES_ANALYZED: createBoundedIntSchema(50, 1, 500),
    MAX_PATCH_BYTES_PER_FILE: createBoundedIntSchema(102400, 1024, 2097152),
    MAX_PATCH_BYTES: createOptionalBoundedIntSchema(1024, 2097152),
    MAX_CONTEXT_FILE_BYTES: createBoundedIntSchema(204800, 1024, 2097152),
    MAX_FILE_CONTEXT_BYTES: createOptionalBoundedIntSchema(1024, 2097152),
    MAX_TOTAL_ANALYSIS_BYTES: createBoundedIntSchema(524288, 4096, 10485760),
    MAX_TOTAL_REVIEW_BYTES: createOptionalBoundedIntSchema(4096, 10485760),
    MAX_AI_INPUT_CHARS: createBoundedIntSchema(120000, 1000, 2000000),
    MAX_TOTAL_AI_INPUT_TOKENS: createBoundedIntSchema(30000, 250, 500000),
    MAX_INLINE_COMMENTS_PER_REVIEW: createBoundedIntSchema(15, 0, 100),
    REVIEW_DRAFT_PRS: createBooleanStringSchema(false),
    GITHUB_API_TIMEOUT_MS: createBoundedIntSchema(15000, 1000, 120000),
    GITHUB_API_BASE_URL: optionalTrimmedString(),

    GITHUB_APP_ID: optionalTrimmedString(),
    GITHUB_PRIVATE_KEY: optionalTrimmedString(),
    GITHUB_WEBHOOK_SECRET: optionalTrimmedString(),

    AI_REVIEW_ENABLED: createBooleanStringSchema(false),
    AI_ALLOW_PRIVATE_REPOS: createBooleanStringSchema(false),
    AI_AUTHORIZED_INSTALLATIONS: z.string().optional().default(''),
    GEMINI_BILLING_TIER: z.enum(['free', 'paid']).default('free'),
    GEMINI_API_KEY: optionalTrimmedString(),
    GEMINI_MODEL: optionalTrimmedString(),
    GEMINI_MODEL_CONTEXT_WINDOW_TOKENS: createOptionalBoundedIntSchema(1024, 10_485_760),
    GEMINI_TIMEOUT_MS: createBoundedIntSchema(45000, 1000, 300000),
    GEMINI_MAX_OUTPUT_TOKENS: createBoundedIntSchema(4096, 256, 65536),
  })
  .superRefine((data, ctx) => {
    // Parse AI_AUTHORIZED_INSTALLATIONS strictly as comma-separated decimal strings.
    const rawList = data.AI_AUTHORIZED_INSTALLATIONS.split(',')
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);

    for (const id of rawList) {
      if (!DECIMAL_STRING_REGEX.test(id)) {
        ctx.addIssue({
          code: 'custom',
          path: ['AI_AUTHORIZED_INSTALLATIONS'],
          message: `Installation ID "${id}" must be a decimal string matching /^\\d+$/`,
        });
      }
    }

    if (data.GITHUB_APP_ID !== undefined && !DECIMAL_STRING_REGEX.test(data.GITHUB_APP_ID)) {
      ctx.addIssue({
        code: 'custom',
        path: ['GITHUB_APP_ID'],
        message: 'GITHUB_APP_ID must be a positive decimal integer string',
      });
    }

    const effectiveWebhookMaxBodyBytes =
      data.MAX_WEBHOOK_BODY_BYTES ?? data.WEBHOOK_MAX_BODY_BYTES ?? 26214400;
    if (data.MAX_WEBHOOK_INFLIGHT_BYTES < effectiveWebhookMaxBodyBytes) {
      ctx.addIssue({
        code: 'custom',
        path: ['MAX_WEBHOOK_INFLIGHT_BYTES'],
        message: `MAX_WEBHOOK_INFLIGHT_BYTES (${String(data.MAX_WEBHOOK_INFLIGHT_BYTES)}) must be >= effective MAX_WEBHOOK_BODY_BYTES (${String(effectiveWebhookMaxBodyBytes)})`,
      });
    }

    if (data.GITHUB_API_BASE_URL !== undefined) {
      const urlCheck = validateGitHubApiBaseUrl(data.GITHUB_API_BASE_URL, {
        isProduction: data.NODE_ENV === 'production',
      });
      if (!urlCheck.ok) {
        ctx.addIssue({
          code: 'custom',
          path: ['GITHUB_API_BASE_URL'],
          message: urlCheck.message,
        });
      }
    }

    const databaseCheck = validateDatabaseUrl(data.DATABASE_URL, {
      isProduction: data.NODE_ENV === 'production',
    });
    if (!databaseCheck.ok) {
      ctx.addIssue({
        code: 'custom',
        path: ['DATABASE_URL'],
        message: databaseCheck.message,
      });
    }

    if (data.DATABASE_SSL_CA !== undefined && data.DATABASE_SSL_CA_FILE !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['DATABASE_SSL_CA_FILE'],
        message: 'Specify either DATABASE_SSL_CA or DATABASE_SSL_CA_FILE, not both',
      });
    }

    if (data.DATABASE_SSL_CA !== undefined) {
      const caErr = validateCaCertificateBundle(data.DATABASE_SSL_CA);
      if (caErr !== null) {
        ctx.addIssue({
          code: 'custom',
          path: ['DATABASE_SSL_CA'],
          message: caErr,
        });
      }
    }

    if (data.DATABASE_SSL_CA_FILE !== undefined) {
      const caFileErr = validateDatabaseSslCaFilePath(data.DATABASE_SSL_CA_FILE);
      if (caFileErr !== null) {
        ctx.addIssue({
          code: 'custom',
          path: ['DATABASE_SSL_CA_FILE'],
          message: caFileErr,
        });
      }
    }

    if (data.NODE_ENV === 'production') {
      if (data.GITHUB_APP_ID === undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['GITHUB_APP_ID'],
          message: 'GITHUB_APP_ID is required in production',
        });
      } else if (!POSITIVE_DECIMAL_STRING_REGEX.test(data.GITHUB_APP_ID)) {
        ctx.addIssue({
          code: 'custom',
          path: ['GITHUB_APP_ID'],
          message: 'GITHUB_APP_ID must be a positive non-zero decimal integer string in production',
        });
      }

      if (data.GITHUB_PRIVATE_KEY === undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['GITHUB_PRIVATE_KEY'],
          message: 'GITHUB_PRIVATE_KEY is required in production',
        });
      } else {
        const keyErr = validateProductionPrivateKey(data.GITHUB_PRIVATE_KEY);
        if (keyErr !== null) {
          ctx.addIssue({
            code: 'custom',
            path: ['GITHUB_PRIVATE_KEY'],
            message: keyErr,
          });
        }
      }

      if (data.GITHUB_WEBHOOK_SECRET === undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['GITHUB_WEBHOOK_SECRET'],
          message: 'GITHUB_WEBHOOK_SECRET is required in production',
        });
      } else {
        const normalizedSecret = data.GITHUB_WEBHOOK_SECRET.trim();
        if (
          normalizedSecret.length < 16 ||
          KNOWN_PLACEHOLDER_SECRETS.has(normalizedSecret.toLowerCase())
        ) {
          ctx.addIssue({
            code: 'custom',
            path: ['GITHUB_WEBHOOK_SECRET'],
            message:
              'GITHUB_WEBHOOK_SECRET must be at least 16 characters and not a placeholder value in production',
          });
        }
      }
    }

    const redisCheck = validateRedisUrl(data.REDIS_URL, {
      isProduction: data.NODE_ENV === 'production',
    });
    if (!redisCheck.ok) {
      ctx.addIssue({
        code: 'custom',
        path: ['REDIS_URL'],
        message: redisCheck.message,
      });
    }

    if (data.REDIS_SSL_CA_FILE !== undefined) {
      const redisCaFileErr = validateRedisSslCaFilePath(data.REDIS_SSL_CA_FILE);
      if (redisCaFileErr !== null) {
        ctx.addIssue({
          code: 'custom',
          path: ['REDIS_SSL_CA_FILE'],
          message: redisCaFileErr,
        });
      }
      if (redisCheck.ok && !redisCheck.usesTls) {
        ctx.addIssue({
          code: 'custom',
          path: ['REDIS_SSL_CA_FILE'],
          message: 'REDIS_SSL_CA_FILE requires a rediss:// (TLS) REDIS_URL',
        });
      }
    }

    if (!data.REDIS_TLS_REJECT_UNAUTHORIZED) {
      ctx.addIssue({
        code: 'custom',
        path: ['REDIS_TLS_REJECT_UNAUTHORIZED'],
        message:
          'REDIS_TLS_REJECT_UNAUTHORIZED must not be set to false; TLS verification is mandatory',
      });
    }

    if (
      data.NODE_ENV === 'production' &&
      data.NODE_TLS_REJECT_UNAUTHORIZED !== undefined &&
      ['0', 'false'].includes(data.NODE_TLS_REJECT_UNAUTHORIZED.trim().toLowerCase())
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['NODE_TLS_REJECT_UNAUTHORIZED'],
        message: 'NODE_TLS_REJECT_UNAUTHORIZED=0 is forbidden in production',
      });
    }
  });

export interface AppConfig {
  nodeEnv: 'development' | 'test' | 'production';
  isProduction: boolean;
  logLevel: 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace' | 'silent';
  api: {
    host: string;
    port: number;
    webhookMaxBodyBytes: number;
    webhookMaxInflightBytes: number;
    maxConcurrentWebhookRequests: number;
  };
  shutdownTimeoutMs: number;
  database: {
    url: string;
    sslCa: string | undefined;
    sslCaFile: string | undefined;
    healthcheckTimeoutMs: number;
  };
  redis: {
    url: string;
    usesTls: boolean;
    rejectUnauthorized: true;
    sslCaFile: string | undefined;
    sslCa: string | undefined;
    connectTimeoutMs: number;
    healthcheckTimeoutMs: number;
  };
  worker: {
    concurrency: number;
    maxConcurrentReviewsPerInstallation: number;
    reviewLeaseTtlMs: number;
    bullmqLockDurationMs: number;
    reviewMaxProcessingMs: number;
    maxReviewAttempts: number;
  };
  outbox: {
    pollIntervalMs: number;
    batchSize: number;
    leaseTtlMs: number;
    maxAttempts: number;
    maxPending: number;
  };
  branchPush: {
    pageSize: number;
    maxPagesPerJob: number;
    maxReconciliationPasses: number;
  };
  budgets: {
    maxChangedFilesManifest: number;
    maxFilesAnalyzed: number;
    maxPatchBytesPerFile: number;
    maxPatchBytes: number;
    maxContextFileBytes: number;
    maxFileContextBytes: number;
    maxTotalAnalysisBytes: number;
    maxTotalReviewBytes: number;
    maxAiInputChars: number;
    maxTotalAiInputTokens: number;
    maxInlineCommentsPerReview: number;
    reviewDraftPrs: boolean;
    githubApiTimeoutMs: number;
  };
  github: {
    appId: string | undefined;
    privateKey: string | undefined;
    webhookSecret: string | undefined;
    apiBaseUrl: string;
  };
  ai: {
    enabled: boolean;
    allowPrivateRepos: boolean;
    authorizedInstallations: ReadonlySet<string>;
    billingTierAssertion: 'free' | 'paid';
    apiKey: string | undefined;
    model: string | undefined;
    modelContextWindowTokens: number | undefined;
    timeoutMs: number;
    maxOutputTokens: number;
  };
}

/**
 * Validates environment configuration with Zod at process startup and fails fast
 * if required or structurally invalid settings are detected.
 */
export function loadEnvConfig(envSource: NodeJS.ProcessEnv = process.env): AppConfig {
  const result = rawEnvSchema.safeParse(envSource);
  if (!result.success) {
    const details = result.error.issues
      .map((issue) => `${issue.path.join('.') || 'env'}: ${issue.message}`)
      .join('; ');
    throw new ConfigurationError(`Invalid startup environment configuration: ${details}`);
  }

  const parsed = result.data;
  const redisSslCaFile =
    parsed.REDIS_SSL_CA_FILE !== undefined ? parsed.REDIS_SSL_CA_FILE.trim() : undefined;
  // Read and validate the custom Redis CA bundle once at startup; fail closed before connecting.
  const redisSslCa =
    redisSslCaFile !== undefined ? loadRedisSslCaBundle(redisSslCaFile) : undefined;
  const authorizedInstallations = new Set(
    parsed.AI_AUTHORIZED_INSTALLATIONS.split(',')
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0),
  );

  return {
    nodeEnv: parsed.NODE_ENV,
    isProduction: parsed.NODE_ENV === 'production',
    logLevel: parsed.LOG_LEVEL,
    api: {
      host: parsed.API_HOST,
      port: parsed.API_PORT,
      webhookMaxBodyBytes:
        parsed.MAX_WEBHOOK_BODY_BYTES ?? parsed.WEBHOOK_MAX_BODY_BYTES ?? 26214400,
      webhookMaxInflightBytes: parsed.MAX_WEBHOOK_INFLIGHT_BYTES,
      maxConcurrentWebhookRequests: parsed.MAX_CONCURRENT_WEBHOOK_REQUESTS,
    },
    shutdownTimeoutMs: parsed.SHUTDOWN_TIMEOUT_MS,
    database: {
      url: parsed.DATABASE_URL,
      sslCa:
        parsed.DATABASE_SSL_CA !== undefined
          ? normalizeEscapedPem(parsed.DATABASE_SSL_CA)
          : undefined,
      sslCaFile:
        parsed.DATABASE_SSL_CA_FILE !== undefined ? parsed.DATABASE_SSL_CA_FILE.trim() : undefined,
      healthcheckTimeoutMs: parsed.DB_HEALTHCHECK_TIMEOUT_MS,
    },
    redis: {
      url: parsed.REDIS_URL,
      usesTls: parsed.REDIS_URL.toLowerCase().startsWith('rediss://'),
      rejectUnauthorized: true,
      sslCaFile: redisSslCaFile,
      sslCa: redisSslCa,
      connectTimeoutMs: parsed.REDIS_CONNECT_TIMEOUT_MS,
      healthcheckTimeoutMs: parsed.REDIS_HEALTHCHECK_TIMEOUT_MS,
    },
    worker: {
      concurrency: parsed.WORKER_CONCURRENCY,
      maxConcurrentReviewsPerInstallation: parsed.MAX_CONCURRENT_REVIEWS_PER_INSTALLATION,
      reviewLeaseTtlMs: parsed.REVIEW_LEASE_TTL_MS,
      bullmqLockDurationMs: parsed.BULLMQ_LOCK_DURATION_MS,
      reviewMaxProcessingMs: parsed.REVIEW_MAX_PROCESSING_MS,
      maxReviewAttempts: parsed.MAX_REVIEW_ATTEMPTS,
    },
    outbox: {
      pollIntervalMs: parsed.OUTBOX_POLL_INTERVAL_MS,
      batchSize: parsed.OUTBOX_BATCH_SIZE,
      leaseTtlMs: parsed.OUTBOX_LEASE_TTL_MS,
      maxAttempts: parsed.MAX_OUTBOX_ATTEMPTS,
      maxPending: parsed.MAX_OUTBOX_PENDING,
    },
    branchPush: {
      pageSize: parsed.BRANCH_PUSH_PAGE_SIZE,
      maxPagesPerJob: parsed.MAX_BRANCH_PUSH_PAGES_PER_JOB,
      maxReconciliationPasses: parsed.MAX_BRANCH_PUSH_RECONCILIATION_PASSES,
    },
    budgets: {
      maxChangedFilesManifest: parsed.MAX_CHANGED_FILES_MANIFEST,
      maxFilesAnalyzed: parsed.MAX_FILES_ANALYZED,
      maxPatchBytesPerFile: parsed.MAX_PATCH_BYTES ?? parsed.MAX_PATCH_BYTES_PER_FILE,
      maxPatchBytes: parsed.MAX_PATCH_BYTES ?? parsed.MAX_PATCH_BYTES_PER_FILE,
      maxContextFileBytes: parsed.MAX_FILE_CONTEXT_BYTES ?? parsed.MAX_CONTEXT_FILE_BYTES,
      maxFileContextBytes: parsed.MAX_FILE_CONTEXT_BYTES ?? parsed.MAX_CONTEXT_FILE_BYTES,
      maxTotalAnalysisBytes: parsed.MAX_TOTAL_REVIEW_BYTES ?? parsed.MAX_TOTAL_ANALYSIS_BYTES,
      maxTotalReviewBytes: parsed.MAX_TOTAL_REVIEW_BYTES ?? parsed.MAX_TOTAL_ANALYSIS_BYTES,
      maxAiInputChars: parsed.MAX_AI_INPUT_CHARS,
      maxTotalAiInputTokens: parsed.MAX_TOTAL_AI_INPUT_TOKENS,
      maxInlineCommentsPerReview: parsed.MAX_INLINE_COMMENTS_PER_REVIEW,
      reviewDraftPrs: parsed.REVIEW_DRAFT_PRS,
      githubApiTimeoutMs: parsed.GITHUB_API_TIMEOUT_MS,
    },
    github: {
      appId: parsed.GITHUB_APP_ID,
      privateKey: parsed.GITHUB_PRIVATE_KEY,
      webhookSecret: parsed.GITHUB_WEBHOOK_SECRET,
      apiBaseUrl: (() => {
        if (parsed.GITHUB_API_BASE_URL === undefined) {
          return 'https://api.github.com';
        }
        const validated = validateGitHubApiBaseUrl(parsed.GITHUB_API_BASE_URL, {
          isProduction: parsed.NODE_ENV === 'production',
        });
        return validated.ok ? validated.normalizedUrl : parsed.GITHUB_API_BASE_URL;
      })(),
    },
    ai: {
      enabled: parsed.AI_REVIEW_ENABLED,
      allowPrivateRepos: parsed.AI_ALLOW_PRIVATE_REPOS,
      authorizedInstallations,
      billingTierAssertion: parsed.GEMINI_BILLING_TIER,
      apiKey: parsed.GEMINI_API_KEY,
      model: parsed.GEMINI_MODEL,
      modelContextWindowTokens: parsed.GEMINI_MODEL_CONTEXT_WINDOW_TOKENS,
      timeoutMs: parsed.GEMINI_TIMEOUT_MS,
      maxOutputTokens: parsed.GEMINI_MAX_OUTPUT_TOKENS,
    },
  };
}
