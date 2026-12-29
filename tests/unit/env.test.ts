import { generateKeyPairSync, X509Certificate } from 'node:crypto';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import https from 'node:https';
import { describe, expect, it, vi } from 'vitest';
import { loadEnvConfig } from '../../src/config/env.js';
import { ConfigurationError } from '../../src/utils/errors.js';
import { MAX_REDIS_SSL_CA_FILE_BYTES } from '../../src/utils/redis-url.js';
import { generateTestCertificatePem } from '../helpers/test-ca-cert.js';

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof fs>();
  return {
    ...actual,
    openSync: vi.fn(actual.openSync),
    fstatSync: vi.fn(actual.fstatSync),
    readSync: vi.fn(actual.readSync),
    closeSync: vi.fn(actual.closeSync),
  };
});

const { privateKey: TEST_PROD_PRIVATE_KEY } = generateKeyPairSync('ec', {
  namedCurve: 'prime256v1',
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});

const BASE_ENV: NodeJS.ProcessEnv = {
  NODE_ENV: 'test',
  DATABASE_URL: 'mysql://reviewer:reviewer_password@localhost:3306/ai_pr_reviewer',
  REDIS_URL: 'redis://localhost:6379',
};

const PROD_BASE_ENV: NodeJS.ProcessEnv = {
  NODE_ENV: 'production',
  DATABASE_URL:
    'mysql://reviewer:strongProdDbPass_2026_XyZ@mysql.prod.internal:3306/ai_pr_reviewer?sslmode=verify-identity',
  REDIS_URL: 'rediss://default:strongProdRedisPass_2026_XyZ@redis.prod.internal:6380',
  GITHUB_APP_ID: '123456',
  GITHUB_PRIVATE_KEY: TEST_PROD_PRIVATE_KEY,
  GITHUB_WEBHOOK_SECRET: 'whsec_prod_test_fixture_secret_987654',
};

describe('loadEnvConfig', () => {
  it('loads valid minimal configuration with safe defaults', () => {
    const config = loadEnvConfig(BASE_ENV);

    expect(config.nodeEnv).toBe('test');
    expect(config.isProduction).toBe(false);
    expect(config.api.host).toBe('127.0.0.1');
    expect(config.api.port).toBe(3000);
    expect(config.api.webhookMaxBodyBytes).toBe(26214400);
    expect(config.api.webhookMaxInflightBytes).toBe(104857600);
    expect(config.api.maxConcurrentWebhookRequests).toBe(20);
    expect(config.github.apiBaseUrl).toBe('https://api.github.com');
    expect(config.worker.bullmqLockDurationMs).toBe(60000);
    expect(config.worker.reviewMaxProcessingMs).toBe(120000);
    expect(config.branchPush.pageSize).toBe(100);
    expect(config.branchPush.maxPagesPerJob).toBe(2);
    expect(config.branchPush.maxReconciliationPasses).toBe(5);
    expect(config.budgets.maxChangedFilesManifest).toBe(3000);
    expect(config.budgets.maxFilesAnalyzed).toBe(50);
    expect(config.budgets.maxPatchBytes).toBe(102400);
    expect(config.budgets.maxContextFileBytes).toBe(204800);
    expect(config.budgets.maxTotalAnalysisBytes).toBe(524288);
    expect(config.budgets.maxTotalAiInputTokens).toBe(30000);
    expect(config.budgets.maxInlineCommentsPerReview).toBe(15);
    expect(config.budgets.reviewDraftPrs).toBe(false);
    expect(config.ai.enabled).toBe(false);
    expect(config.ai.allowPrivateRepos).toBe(false);
    expect(config.ai.authorizedInstallations.size).toBe(0);
    expect(config.ai.billingTierAssertion).toBe('free');
  });

  it('fails fast when required DATABASE_URL or REDIS_URL are missing', () => {
    expect(() => loadEnvConfig({ REDIS_URL: BASE_ENV.REDIS_URL })).toThrow(ConfigurationError);
    expect(() => loadEnvConfig({ DATABASE_URL: BASE_ENV.DATABASE_URL })).toThrow(
      ConfigurationError,
    );
  });

  it('fails fast on invalid URL schemes or out-of-range numeric ports', () => {
    expect(() =>
      loadEnvConfig({
        ...BASE_ENV,
        DATABASE_URL: 'postgresql://user:pass@localhost:5432/db',
      }),
    ).toThrow(ConfigurationError);

    expect(() =>
      loadEnvConfig({
        ...BASE_ENV,
        REDIS_URL: 'http://localhost:6379',
      }),
    ).toThrow(ConfigurationError);

    expect(() =>
      loadEnvConfig({
        ...BASE_ENV,
        DATABASE_URL: 'mysql://',
      }),
    ).toThrow(ConfigurationError);

    expect(() =>
      loadEnvConfig({
        ...BASE_ENV,
        DATABASE_URL: 'mysql://localhost',
      }),
    ).toThrow(ConfigurationError);

    expect(() =>
      loadEnvConfig({
        ...BASE_ENV,
        REDIS_URL: 'redis://',
      }),
    ).toThrow(ConfigurationError);

    expect(() =>
      loadEnvConfig({
        ...BASE_ENV,
        API_PORT: '70000',
      }),
    ).toThrow(ConfigurationError);
  });

  it('parses AI_AUTHORIZED_INSTALLATIONS strictly as decimal strings and rejects invalid entries', () => {
    const config = loadEnvConfig({
      ...BASE_ENV,
      AI_AUTHORIZED_INSTALLATIONS: ' 1234567890123 , 987654321 , 1234567890123 , ',
    });
    expect(Array.from(config.ai.authorizedInstallations)).toEqual(['1234567890123', '987654321']);

    expect(() =>
      loadEnvConfig({
        ...BASE_ENV,
        AI_AUTHORIZED_INSTALLATIONS: '12345,not-a-number',
      }),
    ).toThrow(ConfigurationError);
  });

  it('rejects non-boolean strings instead of silently coercing them', () => {
    expect(() =>
      loadEnvConfig({
        ...BASE_ENV,
        AI_REVIEW_ENABLED: 'yes',
      }),
    ).toThrow(ConfigurationError);
  });

  it('loads AI configuration non-fatally when key, model, or private billing assertion are incomplete while validating types/bounds', () => {
    const missingKeyAndModel = loadEnvConfig({
      ...BASE_ENV,
      AI_REVIEW_ENABLED: 'true',
    });
    expect(missingKeyAndModel.ai.enabled).toBe(true);
    expect(missingKeyAndModel.ai.apiKey).toBeUndefined();
    expect(missingKeyAndModel.ai.model).toBeUndefined();
    expect(missingKeyAndModel.ai.modelContextWindowTokens).toBeUndefined();

    const validAiConfig = loadEnvConfig({
      ...BASE_ENV,
      AI_REVIEW_ENABLED: 'true',
      GEMINI_API_KEY: 'test-key-placeholder',
      GEMINI_MODEL: 'gemini-4-hydrogen',
      GEMINI_MODEL_CONTEXT_WINDOW_TOKENS: '131072',
    });
    expect(validAiConfig.ai.enabled).toBe(true);
    expect(validAiConfig.ai.model).toBe('gemini-4-hydrogen');
    expect(validAiConfig.ai.modelContextWindowTokens).toBe(131072);

    const privateWithFreeTier = loadEnvConfig({
      ...BASE_ENV,
      AI_ALLOW_PRIVATE_REPOS: 'true',
      GEMINI_BILLING_TIER: 'free',
    });
    expect(privateWithFreeTier.ai.allowPrivateRepos).toBe(true);
    expect(privateWithFreeTier.ai.billingTierAssertion).toBe('free');

    const validPrivate = loadEnvConfig({
      ...BASE_ENV,
      AI_ALLOW_PRIVATE_REPOS: 'true',
      GEMINI_BILLING_TIER: 'paid',
    });
    expect(validPrivate.ai.allowPrivateRepos).toBe(true);
    expect(validPrivate.ai.billingTierAssertion).toBe('paid');

    expect(() =>
      loadEnvConfig({
        ...BASE_ENV,
        GEMINI_BILLING_TIER: 'enterprise',
      }),
    ).toThrow(ConfigurationError);

    expect(() =>
      loadEnvConfig({
        ...BASE_ENV,
        GEMINI_MODEL_CONTEXT_WINDOW_TOKENS: '100',
      }),
    ).toThrow(ConfigurationError);
  });

  it('separates BULLMQ_LOCK_DURATION_MS from REVIEW_MAX_PROCESSING_MS and validates host/pass bounds', () => {
    const custom = loadEnvConfig({
      ...BASE_ENV,
      API_HOST: '0.0.0.0',
      BULLMQ_LOCK_DURATION_MS: '30000',
      REVIEW_MAX_PROCESSING_MS: '240000',
      MAX_BRANCH_PUSH_RECONCILIATION_PASSES: '3',
    });

    expect(custom.api.host).toBe('0.0.0.0');
    expect(custom.worker.bullmqLockDurationMs).toBe(30000);
    expect(custom.worker.reviewMaxProcessingMs).toBe(240000);
    expect(custom.branchPush.maxReconciliationPasses).toBe(3);

    expect(() =>
      loadEnvConfig({
        ...BASE_ENV,
        BULLMQ_LOCK_DURATION_MS: '1000',
      }),
    ).toThrow(ConfigurationError);

    expect(() =>
      loadEnvConfig({
        ...BASE_ENV,
        REVIEW_MAX_PROCESSING_MS: '1000',
      }),
    ).toThrow(ConfigurationError);

    expect(() =>
      loadEnvConfig({
        ...BASE_ENV,
        MAX_BRANCH_PUSH_RECONCILIATION_PASSES: '0',
      }),
    ).toThrow(ConfigurationError);
  });

  it('validates Milestone 2 webhook limits and GitHub App config overrides', () => {
    const withOverrides = loadEnvConfig({
      ...BASE_ENV,
      MAX_WEBHOOK_BODY_BYTES: '26214400',
      MAX_CONCURRENT_WEBHOOK_REQUESTS: '50',
      GITHUB_APP_ID: '123456',
      GITHUB_API_BASE_URL: 'https://github.enterprise.local/api/v3',
    });

    expect(withOverrides.api.webhookMaxBodyBytes).toBe(26214400);
    expect(withOverrides.api.maxConcurrentWebhookRequests).toBe(50);
    expect(withOverrides.github.appId).toBe('123456');
    expect(withOverrides.github.apiBaseUrl).toBe('https://github.enterprise.local/api/v3');

    const withLegacyAlias = loadEnvConfig({
      ...BASE_ENV,
      WEBHOOK_MAX_BODY_BYTES: '2048',
    });
    expect(withLegacyAlias.api.webhookMaxBodyBytes).toBe(2048);

    expect(() =>
      loadEnvConfig({
        ...BASE_ENV,
        MAX_WEBHOOK_BODY_BYTES: '26214401',
      }),
    ).toThrow(ConfigurationError);

    expect(() =>
      loadEnvConfig({
        ...BASE_ENV,
        MAX_CONCURRENT_WEBHOOK_REQUESTS: '0',
      }),
    ).toThrow(ConfigurationError);

    expect(() =>
      loadEnvConfig({
        ...BASE_ENV,
        GITHUB_APP_ID: 'not-a-number',
      }),
    ).toThrow(ConfigurationError);

    expect(() =>
      loadEnvConfig({
        ...BASE_ENV,
        GITHUB_API_BASE_URL: 'ftp://api.github.com',
      }),
    ).toThrow(ConfigurationError);
  });

  it('validates MAX_WEBHOOK_INFLIGHT_BYTES budget bounds and enforces GitHub API base URL security rules', () => {
    const customBudget = loadEnvConfig({
      ...BASE_ENV,
      MAX_WEBHOOK_BODY_BYTES: '4096',
      MAX_WEBHOOK_INFLIGHT_BYTES: '8192',
    });
    expect(customBudget.api.webhookMaxInflightBytes).toBe(8192);

    expect(() =>
      loadEnvConfig({
        ...BASE_ENV,
        MAX_WEBHOOK_BODY_BYTES: '16384',
        MAX_WEBHOOK_INFLIGHT_BYTES: '8192',
      }),
    ).toThrow(ConfigurationError);

    // Non-production permits explicit loopback HTTP endpoints cleanly
    for (const devUrl of [
      'http://localhost:4000',
      'http://127.0.0.1:4000/api/v3',
      'http://[::1]:4000/api/v3',
    ]) {
      const devCfg = loadEnvConfig({
        ...BASE_ENV,
        NODE_ENV: 'development',
        GITHUB_API_BASE_URL: devUrl,
      });
      expect(devCfg.github.apiBaseUrl).toBe(devUrl);
    }

    // Production allows GitHub.com and GitHub Enterprise HTTPS endpoints (with valid TLS Redis)
    const prodGhe = loadEnvConfig({
      ...PROD_BASE_ENV,
      GITHUB_API_BASE_URL: 'https://github.enterprise.local/api/v3/',
    });
    expect(prodGhe.github.apiBaseUrl).toBe('https://github.enterprise.local/api/v3');
    expect(prodGhe.redis.usesTls).toBe(true);
    expect(prodGhe.redis.rejectUnauthorized).toBe(true);

    // Production MUST reject ALL http:// URLs, including loopback
    expect(() =>
      loadEnvConfig({
        ...PROD_BASE_ENV,
        GITHUB_API_BASE_URL: 'http://localhost:4000',
      }),
    ).toThrow(ConfigurationError);

    // Non-loopback http:// rejected even in development/test; credentials, queries, fragments rejected everywhere
    for (const badUrl of [
      'http://github.enterprise.local/api/v3',
      'http://10.0.0.5:8080/api/v3',
      'https://user:pass@api.github.com',
      'https://token@api.github.com',
      'https://api.github.com/?foo=bar',
      'https://api.github.com?',
      'https://api.github.com/#fragment',
      'https://api.github.com#',
    ]) {
      expect(() =>
        loadEnvConfig({
          ...BASE_ENV,
          NODE_ENV: 'development',
          GITHUB_API_BASE_URL: badUrl,
        }),
      ).toThrow(ConfigurationError);
    }
  });

  it('supports Milestone 3 budget environment variable aliases and validates bounds', () => {
    const customBudgets = loadEnvConfig({
      ...BASE_ENV,
      MAX_PATCH_BYTES: '65536',
      MAX_FILE_CONTEXT_BYTES: '131072',
      MAX_TOTAL_REVIEW_BYTES: '262144',
      MAX_TOTAL_AI_INPUT_TOKENS: '15000',
    });

    expect(customBudgets.budgets.maxPatchBytes).toBe(65536);
    expect(customBudgets.budgets.maxPatchBytesPerFile).toBe(65536);
    expect(customBudgets.budgets.maxFileContextBytes).toBe(131072);
    expect(customBudgets.budgets.maxContextFileBytes).toBe(131072);
    expect(customBudgets.budgets.maxTotalReviewBytes).toBe(262144);
    expect(customBudgets.budgets.maxTotalAnalysisBytes).toBe(262144);
    expect(customBudgets.budgets.maxTotalAiInputTokens).toBe(15000);
  });

  it('enforces mandatory rediss:// TLS, auth, non-loopback host, and cert verification in production (M7.1)', () => {
    const prodSecret = 'superSecretProdRedisPass98765';
    const validProd = loadEnvConfig({
      ...PROD_BASE_ENV,
      REDIS_URL: `rediss://default:${prodSecret}@redis.prod.internal:6380`,
    });
    expect(validProd.redis.usesTls).toBe(true);
    expect(validProd.redis.rejectUnauthorized).toBe(true);

    // Reject unencrypted redis:// in production without leaking credentials
    for (const badProdUrl of [
      `redis://default:${prodSecret}@redis.prod.internal:6379`,
      `redis://:${prodSecret}@localhost:6379`,
      `rediss://redis.prod.internal:6380`,
      `rediss://user:@redis.prod.internal:6380`,
      `rediss://:${prodSecret}@localhost:6380`,
      `rediss://:${prodSecret}@127.0.0.1:6380`,
      `rediss://:password@redis.prod.internal:6380`,
      `rediss://:reviewer_password@redis.prod.internal:6380`,
      `rediss://:${prodSecret}@redis.prod.internal:6380?rejectUnauthorized=false`,
      `rediss://:${prodSecret}@redis.prod.internal:6380?insecure=true`,
      `rediss://:${prodSecret}@redis.prod.internal:6380?tls_verify=0`,
    ]) {
      let thrown: unknown;
      try {
        loadEnvConfig({
          ...PROD_BASE_ENV,
          REDIS_URL: badProdUrl,
        });
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeInstanceOf(ConfigurationError);
      expect((thrown as Error).message).not.toContain(prodSecret);
      expect((thrown as Error).message).not.toContain('reviewer_password');
    }

    // Missing REDIS_URL fails in production
    expect(() =>
      loadEnvConfig({
        ...PROD_BASE_ENV,
        REDIS_URL: undefined,
      }),
    ).toThrow(ConfigurationError);

    // Explicit TLS verification bypass env vars fail closed
    expect(() =>
      loadEnvConfig({
        ...PROD_BASE_ENV,
        REDIS_URL: `rediss://:${prodSecret}@redis.prod.internal:6380`,
        REDIS_TLS_REJECT_UNAUTHORIZED: 'false',
      }),
    ).toThrow(ConfigurationError);

    expect(() =>
      loadEnvConfig({
        ...PROD_BASE_ENV,
        REDIS_URL: `rediss://:${prodSecret}@redis.prod.internal:6380`,
        NODE_TLS_REJECT_UNAUTHORIZED: '0',
      }),
    ).toThrow(ConfigurationError);

    // Development and test keep supporting redis://localhost without auth
    const devCfg = loadEnvConfig({
      ...BASE_ENV,
      NODE_ENV: 'development',
      REDIS_URL: 'redis://localhost:6379',
    });
    expect(devCfg.redis.usesTls).toBe(false);
    expect(devCfg.redis.rejectUnauthorized).toBe(true);

    // Even in dev/test, explicit rejectUnauthorized=false query param is rejected
    expect(() =>
      loadEnvConfig({
        ...BASE_ENV,
        NODE_ENV: 'development',
        REDIS_URL: 'rediss://localhost:6380?rejectUnauthorized=false',
      }),
    ).toThrow(ConfigurationError);
  });

  it('handles IPv4, IPv6, hostname, loopback ranges, malformed credentials, and TLS overrides (M7.1.1)', () => {
    const prodSecret = 'StrongProdRedisKey_2026_AbCdEf';

    // Valid IPv4, IPv6, and DNS hostname endpoints in production
    for (const validUrl of [
      `rediss://:${prodSecret}@203.0.113.10:6380`,
      `rediss://default:${prodSecret}@[2001:db8::1]:6380`,
      `rediss://default:${prodSecret}@redis.prod.internal:6380/1`,
    ]) {
      const cfg = loadEnvConfig({
        ...PROD_BASE_ENV,
        REDIS_URL: validUrl,
      });
      expect(cfg.redis.usesTls).toBe(true);
      expect(cfg.redis.rejectUnauthorized).toBe(true);
    }

    // Reject extended loopback/unspecified variants, malformed percent-encoding, whitespace,
    // empty servername, and checkServerIdentity=false without leaking credentials
    for (const badUrl of [
      `rediss://:${prodSecret}@127.0.0.2:6380`,
      `rediss://:${prodSecret}@127.255.255.1:6380`,
      `rediss://:${prodSecret}@[::]:6380`,
      `rediss://:${prodSecret}@[::ffff:127.0.0.1]:6380`,
      `rediss://:${prodSecret}@localhost.:6380`,
      `rediss://:%ZZ@redis.prod.internal:6380`,
      `rediss://:${prodSecret}@redis.prod.internal:6380/0\nextra`,
      `rediss://:${prodSecret}@redis.prod.internal\u0000:6380`,
      `rediss://:${prodSecret}@redis.prod.internal:6380?servername=`,
      `rediss://:${prodSecret}@redis.prod.internal:6380?checkServerIdentity=false`,
    ]) {
      let caught: unknown;
      try {
        loadEnvConfig({
          ...PROD_BASE_ENV,
          REDIS_URL: badUrl,
        });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(ConfigurationError);
      expect((caught as Error).message).not.toContain(prodSecret);
    }

    expect(() =>
      loadEnvConfig({
        ...PROD_BASE_ENV,
        REDIS_URL: `rediss://:${prodSecret}@redis.prod.internal:6380`,
        NODE_TLS_REJECT_UNAUTHORIZED: 'false',
      }),
    ).toThrow(ConfigurationError);
  });

  it('requires valid non-placeholder GitHub App credentials in production while keeping non-prod compatible (M8 P0-03)', () => {
    const valid = loadEnvConfig({
      ...PROD_BASE_ENV,
      GITHUB_PRIVATE_KEY: TEST_PROD_PRIVATE_KEY.replace(/\n/g, '\\n'),
    });
    expect(valid.github.appId).toBe('123456');
    expect(valid.ai.enabled).toBe(false);

    for (const overrides of [
      { GITHUB_APP_ID: undefined },
      { GITHUB_APP_ID: '0' },
      { GITHUB_APP_ID: 'not-a-number' },
      { GITHUB_PRIVATE_KEY: undefined },
      { GITHUB_PRIVATE_KEY: 'placeholder' },
      {
        GITHUB_PRIVATE_KEY: '-----BEGIN PRIVATE KEY-----\nnot-valid-key\n-----END PRIVATE KEY-----',
      },
      { GITHUB_WEBHOOK_SECRET: undefined },
      { GITHUB_WEBHOOK_SECRET: 'short' },
      { GITHUB_WEBHOOK_SECRET: 'your_webhook_secret' },
    ] as Array<Record<string, string | undefined>>) {
      let caught: unknown;
      try {
        loadEnvConfig({
          ...PROD_BASE_ENV,
          ...overrides,
        });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(ConfigurationError);
      expect((caught as Error).message).not.toContain('BEGIN');
      expect((caught as Error).message).not.toContain(
        PROD_BASE_ENV.GITHUB_WEBHOOK_SECRET as string,
      );
    }

    // Non-production keeps GitHub credentials optional
    const dev = loadEnvConfig(BASE_ENV);
    expect(dev.github.appId).toBeUndefined();
    expect(dev.github.privateKey).toBeUndefined();
    expect(dev.github.webhookSecret).toBeUndefined();
  });

  it('enforces database TLS, non-loopback host, non-placeholder credentials, and safe CA config in production (M8 P0-03)', () => {
    const prodDbSecret = 'StrongProdDbPass_Canary_7890';
    for (const badDbUrl of [
      `mysql://reviewer:${prodDbSecret}@mysql.prod.internal:3306/ai_pr_reviewer`,
      `mysql://reviewer:${prodDbSecret}@mysql.prod.internal:3306/ai_pr_reviewer?sslmode=preferred`,
      `mysql://reviewer:${prodDbSecret}@mysql.prod.internal:3306/ai_pr_reviewer?sslmode=disabled`,
      `mysql://reviewer:${prodDbSecret}@mysql.prod.internal:3306/ai_pr_reviewer?ssl=false`,
      `mysql://reviewer:${prodDbSecret}@mysql.prod.internal:3306/ai_pr_reviewer?sslmode=required&ssl=false`,
      `mysql://reviewer:${prodDbSecret}@mysql.prod.internal:3306/ai_pr_reviewer?sslmode=required&rejectUnauthorized=false`,
      `mysql://reviewer:${prodDbSecret}@mysql.prod.internal:3306/ai_pr_reviewer?sslmode=required&checkServerIdentity=false`,
      `mysql://reviewer:${prodDbSecret}@mysql.prod.internal:3306/ai_pr_reviewer?sslmode=required&insecure=true`,
      `mysql://reviewer:reviewer_password@mysql.prod.internal:3306/ai_pr_reviewer?sslmode=verify-identity`,
      `mysql://reviewer:changeme@mysql.prod.internal:3306/ai_pr_reviewer?sslmode=required`,
      `mysql://reviewer:@mysql.prod.internal:3306/ai_pr_reviewer?sslmode=required`,
      `mysql://:${prodDbSecret}@mysql.prod.internal:3306/ai_pr_reviewer?sslmode=required`,
      `mysql://reviewer:${prodDbSecret}@localhost:3306/ai_pr_reviewer?sslmode=verify-identity`,
      `mysql://reviewer:${prodDbSecret}@127.0.0.1:3306/ai_pr_reviewer?sslmode=verify-identity`,
      `mysql://reviewer:${prodDbSecret}@[::ffff:127.0.0.1]:3306/ai_pr_reviewer?sslmode=verify-identity`,
      `mysql://reviewer:${prodDbSecret}@mysql.prod.internal:3306/ai_pr_reviewer?sslmode=unknown`,
    ]) {
      let caught: unknown;
      try {
        loadEnvConfig({
          ...PROD_BASE_ENV,
          DATABASE_URL: badDbUrl,
        });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(ConfigurationError);
      expect((caught as Error).message).not.toContain(prodDbSecret);
      expect((caught as Error).message).not.toContain('reviewer_password');
    }

    // Malformed CA PEM, mutual exclusion, empty/relative paths, null bytes, and traversal rejected (P0-R4)
    expect(() =>
      loadEnvConfig({
        ...PROD_BASE_ENV,
        DATABASE_SSL_CA: '-----BEGIN CERTIFICATE-----\ninvalid\n-----END CERTIFICATE-----',
      }),
    ).toThrow(ConfigurationError);

    expect(() =>
      loadEnvConfig({
        ...PROD_BASE_ENV,
        DATABASE_SSL_CA: '-----BEGIN CERTIFICATE-----\ninvalid\n-----END CERTIFICATE-----',
        DATABASE_SSL_CA_FILE: '/etc/ssl/certs/mysql-ca.pem',
      }),
    ).toThrow(ConfigurationError);

    const validAbsCaCfg = loadEnvConfig({
      ...PROD_BASE_ENV,
      DATABASE_SSL_CA_FILE: '/etc/ssl/certs/mysql-ca.pem',
    });
    expect(validAbsCaCfg.database.sslCaFile).toBe('/etc/ssl/certs/mysql-ca.pem');

    for (const badCaFile of [
      '',
      '   ',
      'certs/mysql-ca.pem',
      './mysql-ca.pem',
      'mysql-ca.pem',
      '/etc/ssl/certs/mysql-ca.pem\0.txt',
      '/etc/ssl/../secret.pem',
      '../mysql-ca.pem',
    ]) {
      expect(() =>
        loadEnvConfig({
          ...PROD_BASE_ENV,
          DATABASE_SSL_CA_FILE: badCaFile,
        }),
      ).toThrow(ConfigurationError);
    }

    // Non-production still rejects explicit rejectUnauthorized=false override
    expect(() =>
      loadEnvConfig({
        ...BASE_ENV,
        DATABASE_URL:
          'mysql://reviewer:reviewer_password@localhost:3306/ai_pr_reviewer?rejectUnauthorized=false',
      }),
    ).toThrow(ConfigurationError);
  });

  it('validates and loads optional REDIS_SSL_CA_FILE once without modifying process-wide TLS trust (M8-B03)', () => {
    const tempDir = fs.mkdtempSync(join(tmpdir(), 'm8-redis-ca-env-'));
    const validCaPem = generateTestCertificatePem({ isCa: true, commonName: 'M8 Env Test CA' });
    const leafCertPem = generateTestCertificatePem({ isCa: false, commonName: 'M8 Leaf Not CA' });
    const validCaPath = join(tempDir, 'redis-ca.pem');
    const emptyPath = join(tempDir, 'empty.pem');
    const leafPath = join(tempDir, 'leaf.pem');
    const malformedPath = join(tempDir, 'malformed.pem');
    const truncatedBundlePath = join(tempDir, 'truncated.pem');
    const keyPath = join(tempDir, 'private-key.pem');

    const prevExtraCa = process.env['NODE_EXTRA_CA_CERTS'];
    const prevNodeTlsReject = process.env['NODE_TLS_REJECT_UNAUTHORIZED'];
    const prevGlobalAgentCa = https.globalAgent.options.ca;

    try {
      fs.writeFileSync(validCaPath, validCaPem, 'utf8');
      fs.writeFileSync(emptyPath, '   \n\t  ', 'utf8');
      fs.writeFileSync(leafPath, leafCertPem, 'utf8');
      fs.writeFileSync(
        malformedPath,
        '-----BEGIN CERTIFICATE-----\nNOT_VALID_BASE64\n-----END CERTIFICATE-----\n',
        'utf8',
      );
      fs.writeFileSync(
        truncatedBundlePath,
        `${validCaPem}\n-----BEGIN CERTIFICATE-----\ntruncated`,
        'utf8',
      );
      fs.writeFileSync(keyPath, TEST_PROD_PRIVATE_KEY, 'utf8');

      // 1. Unset REDIS_SSL_CA_FILE preserves existing default trust behavior
      const defaultCfg = loadEnvConfig(PROD_BASE_ENV);
      expect(defaultCfg.redis.sslCaFile).toBeUndefined();
      expect(defaultCfg.redis.sslCa).toBeUndefined();

      // 2. Valid absolute CA path loads once (with O_NONBLOCK when defined), closes fd, parses as CA:TRUE
      const openSpy = vi.mocked(fs.openSync);
      const closeSpy = vi.mocked(fs.closeSync);
      openSpy.mockClear();
      closeSpy.mockClear();
      const customCaCfg = loadEnvConfig({
        ...PROD_BASE_ENV,
        REDIS_SSL_CA_FILE: validCaPath,
      });
      expect(customCaCfg.redis.sslCaFile).toBe(validCaPath);
      expect(customCaCfg.redis.sslCa).toBeDefined();
      expect(new X509Certificate(customCaCfg.redis.sslCa ?? '').ca).toBe(true);
      expect(openSpy).toHaveBeenCalledTimes(1);
      expect(closeSpy).toHaveBeenCalledTimes(1);
      const expectedNonBlock =
        typeof fs.constants.O_NONBLOCK === 'number' ? fs.constants.O_NONBLOCK : 0;
      expect(openSpy.mock.calls[0]?.[1]).toBe(fs.constants.O_RDONLY | expectedNonBlock);

      // Plaintext redis:// combined with REDIS_SSL_CA_FILE fails closed before opening any file
      openSpy.mockClear();
      expect(() =>
        loadEnvConfig({
          ...BASE_ENV,
          NODE_ENV: 'development',
          REDIS_URL: 'redis://localhost:6379',
          REDIS_SSL_CA_FILE: validCaPath,
        }),
      ).toThrow(/rediss:\/\//);
      expect(openSpy).not.toHaveBeenCalled();

      // 10. Process-wide TLS trust env variables and global HTTPS agent are untouched
      expect(process.env['NODE_EXTRA_CA_CERTS']).toBe(prevExtraCa);
      expect(process.env['NODE_TLS_REJECT_UNAUTHORIZED']).toBe(prevNodeTlsReject);
      expect(https.globalAgent.options.ca).toBe(prevGlobalAgentCa);

      // 3. Relative, empty, whitespace-only, null-byte, and traversal paths fail closed
      for (const badPath of [
        '',
        '   ',
        'certs/redis-ca.pem',
        './redis-ca.pem',
        'redis-ca.pem',
        `${validCaPath}\0.bak`,
        join(tempDir, '..', 'redis-ca.pem'),
      ]) {
        expect(() =>
          loadEnvConfig({
            ...PROD_BASE_ENV,
            REDIS_SSL_CA_FILE: badPath,
          }),
        ).toThrow(ConfigurationError);
      }

      // 4. Missing file fails closed without echoing cert/secret data
      expect(() =>
        loadEnvConfig({
          ...PROD_BASE_ENV,
          REDIS_SSL_CA_FILE: join(tempDir, 'does-not-exist.pem'),
        }),
      ).toThrow(/Failed to read REDIS_SSL_CA_FILE/);

      // 5. Unreadable file (directory, simulated FIFO/non-regular file, or EACCES) fails closed & closes fd
      expect(() =>
        loadEnvConfig({
          ...PROD_BASE_ENV,
          REDIS_SSL_CA_FILE: tempDir,
        }),
      ).toThrow(ConfigurationError);

      // Simulate POSIX FIFO/named pipe: openSync returns fd, fstatSync reports non-regular file
      closeSpy.mockClear();
      vi.mocked(fs.openSync).mockReturnValueOnce(999);
      const nonRegularStat = fs.statSync(validCaPath);
      nonRegularStat.isFile = () => false;
      nonRegularStat.size = 0;
      vi.mocked(fs.fstatSync).mockReturnValueOnce(nonRegularStat);
      expect(() =>
        loadEnvConfig({
          ...PROD_BASE_ENV,
          REDIS_SSL_CA_FILE: validCaPath,
        }),
      ).toThrow(/regular file/);
      expect(closeSpy).toHaveBeenCalledWith(999);

      // Real file larger than 1 MiB fails closed & closes fd
      const oversizedPath = join(tempDir, 'oversized.pem');
      fs.writeFileSync(oversizedPath, Buffer.alloc(MAX_REDIS_SSL_CA_FILE_BYTES + 1, 0x41));
      closeSpy.mockClear();
      expect(() =>
        loadEnvConfig({
          ...PROD_BASE_ENV,
          REDIS_SSL_CA_FILE: oversizedPath,
        }),
      ).toThrow(/maximum allowed size/);
      expect(closeSpy).toHaveBeenCalledTimes(1);

      // Mid-read growth bypass check: initial fstatSync reports 100 bytes, readSync yields > 1 MiB
      closeSpy.mockClear();
      vi.mocked(fs.openSync).mockReturnValueOnce(998);
      const smallStat = fs.statSync(validCaPath);
      smallStat.isFile = () => true;
      smallStat.size = 100;
      vi.mocked(fs.fstatSync).mockReturnValueOnce(smallStat);
      vi.mocked(fs.readSync).mockImplementationOnce((_fd, buf, offset) => {
        const chunkLen = MAX_REDIS_SSL_CA_FILE_BYTES + 1;
        (buf as Buffer).fill(0x41, Number(offset), Number(offset) + chunkLen);
        return chunkLen;
      });
      expect(() =>
        loadEnvConfig({
          ...PROD_BASE_ENV,
          REDIS_SSL_CA_FILE: validCaPath,
        }),
      ).toThrow(/maximum allowed size/);
      expect(closeSpy).toHaveBeenCalledWith(998);

      closeSpy.mockClear();
      vi.mocked(fs.readSync).mockImplementationOnce(() => {
        const err = new Error(`EACCES secret-detail ${validCaPath}`);
        (err as NodeJS.ErrnoException).code = 'EACCES';
        throw err;
      });
      let unreadableErr: unknown;
      try {
        loadEnvConfig({
          ...PROD_BASE_ENV,
          REDIS_SSL_CA_FILE: validCaPath,
        });
      } catch (err) {
        unreadableErr = err;
      }
      expect(unreadableErr).toBeInstanceOf(ConfigurationError);
      expect((unreadableErr as Error).message).toBe('Failed to read REDIS_SSL_CA_FILE');
      expect((unreadableErr as Error).message).not.toContain('secret-detail');
      expect(closeSpy).toHaveBeenCalledTimes(1);

      // 6. Empty, malformed, truncated, private-key, and non-CA leaf files fail closed
      const caBodyFragment = validCaPem.split('\n')[1] ?? '';
      for (const badFile of [emptyPath, malformedPath, truncatedBundlePath, keyPath, leafPath]) {
        let caught: unknown;
        try {
          loadEnvConfig({
            ...PROD_BASE_ENV,
            REDIS_SSL_CA_FILE: badFile,
          });
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(ConfigurationError);
        // 11. Never echo certificate body or key contents in errors
        expect((caught as Error).message).not.toContain(caBodyFragment);
        expect((caught as Error).message).not.toContain('PRIVATE KEY-----\n');
      }
    } finally {
      vi.restoreAllMocks();
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
