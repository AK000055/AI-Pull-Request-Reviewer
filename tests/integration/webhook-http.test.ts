import { createHmac, generateKeyPairSync } from 'node:crypto';
import { request as httpRequest, type Server } from 'node:http';
import { Writable } from 'node:stream';
import { gzipSync } from 'node:zlib';
import pino from 'pino';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/api/app.js';
import { WebhookInflightBudget } from '../../src/api/routes/webhook.routes.js';
import { loadEnvConfig } from '../../src/config/env.js';
import type { WebhookAcceptanceService } from '../../src/modules/github/webhook-acceptance.service.js';
import { AppError, ServiceUnavailableError, ValidationError } from '../../src/utils/errors.js';
import { createLogger } from '../../src/utils/logger.js';

const { privateKey: TEST_PROD_PRIVATE_KEY } = generateKeyPairSync('ec', {
  namedCurve: 'prime256v1',
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});

const silentLogger = pino({ level: 'silent' });
const WEBHOOK_SECRET = 'whsec_integration_secret_987654321';
const BASE_SHA = '1111111111111111111111111111111111111111';
const HEAD_SHA = '2222222222222222222222222222222222222222';

function createTestConfig(overrides: Record<string, string> = {}) {
  return loadEnvConfig({
    NODE_ENV: 'production',
    LOG_LEVEL: 'silent',
    DATABASE_URL:
      'mysql://reviewer:strongProdDbPass_9876@mysql.internal:3306/ai_pr_reviewer?sslmode=verify-identity',
    REDIS_URL: 'rediss://:strong-prod-test-secret-987@redis.internal:6380',
    GITHUB_APP_ID: '123456',
    GITHUB_PRIVATE_KEY: TEST_PROD_PRIVATE_KEY,
    GITHUB_WEBHOOK_SECRET: WEBHOOK_SECRET,
    ...overrides,
  });
}

function signRaw(rawPayload: string, secret = WEBHOOK_SECRET): string {
  return `sha256=${createHmac('sha256', secret).update(Buffer.from(rawPayload, 'utf8')).digest('hex')}`;
}

function createSamplePrJson(prettyPrinted = false): string {
  const payload = {
    action: 'opened',
    installation: { id: 123456 },
    repository: {
      id: 7890,
      name: 'widget',
      full_name: 'acme/widget',
      private: true,
      default_branch: 'main',
      owner: { login: 'acme', type: 'Organization' },
    },
    pull_request: {
      number: 77,
      title: 'Harden input parser',
      state: 'open',
      draft: false,
      base: { ref: 'main', sha: BASE_SHA },
      head: { ref: 'feat/parser', sha: HEAD_SHA },
    },
  };
  return prettyPrinted ? JSON.stringify(payload, null, 2) : JSON.stringify(payload);
}

describe('POST /webhooks/github HTTP Integration (raw Buffer verification, errors, concurrency, redaction)', () => {
  it('verifies HMAC against exact whitespace-formatted raw body before express.json() and returns 202', async () => {
    const acceptEvent = vi.fn().mockResolvedValue({
      httpStatus: 202,
      body: {
        accepted: true,
        deliveryId: 'http-deliv-1',
        jobId: `pr_review_r7890_p77_b${BASE_SHA}_h${HEAD_SHA}`,
        status: 'queued',
      },
    });

    const config = createTestConfig();
    const app = createApp({
      config,
      logger: silentLogger,
      checkMysql: vi.fn().mockResolvedValue({ status: 'up', latencyMs: 1 }),
      checkRedis: vi.fn().mockResolvedValue({ status: 'up', latencyMs: 1 }),
      webhook: {
        webhookSecret: config.github.webhookSecret,
        maxBodyBytes: config.api.webhookMaxBodyBytes,
        maxConcurrentRequests: config.api.maxConcurrentWebhookRequests,
        reviewDraftPrs: config.budgets.reviewDraftPrs,
        acceptanceService: { acceptEvent } as unknown as Pick<
          WebhookAcceptanceService,
          'acceptEvent'
        >,
      },
    });

    // Pretty-printed JSON with newlines and spaces: HMAC ONLY matches if raw Buffer is untouched!
    const prettyBody = createSamplePrJson(true);
    const sig = signRaw(prettyBody);

    const res = await request(app)
      .post('/webhooks/github')
      .set('Content-Type', 'application/json')
      .set('X-GitHub-Event', 'pull_request')
      .set('X-GitHub-Delivery', 'http-deliv-1')
      .set('X-Hub-Signature-256', sig)
      .send(prettyBody);

    expect(res.status).toBe(202);
    expect(res.body.status).toBe('queued');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['referrer-policy']).toBe('no-referrer');
    expect(res.headers['x-frame-options']).toBe('DENY');
    expect(res.headers['permissions-policy']).toContain('camera=()');
    expect(acceptEvent).toHaveBeenCalledTimes(1);

    // Compact JSON sent with prettyBody's signature MUST fail with 401
    const compactBody = createSamplePrJson(false);
    const badRes = await request(app)
      .post('/webhooks/github')
      .set('Content-Type', 'application/json')
      .set('X-GitHub-Event', 'pull_request')
      .set('X-GitHub-Delivery', 'http-deliv-2')
      .set('X-Hub-Signature-256', sig)
      .send(compactBody);

    expect(badRes.status).toBe(401);
    expect(badRes.body.error.code).toBe('INVALID_SIGNATURE');
    expect(badRes.headers['x-content-type-options']).toBe('nosniff');
    expect(badRes.headers['cache-control']).toBe('no-store');
    expect(badRes.headers['referrer-policy']).toBe('no-referrer');
    expect(badRes.headers['x-frame-options']).toBe('DENY');
  });

  it('returns 200 for ping, ignored, duplicate, and deduplicated responses, and 202 for pending-dispatch', async () => {
    const acceptEvent = vi
      .fn()
      .mockResolvedValueOnce({
        httpStatus: 200,
        body: { accepted: true, deliveryId: 'd-ping', status: 'pong' },
      })
      .mockResolvedValueOnce({
        httpStatus: 200,
        body: { accepted: false, deliveryId: 'd-ignored', status: 'ignored', reason: 'draft_pr' },
      })
      .mockResolvedValueOnce({
        httpStatus: 200,
        body: { accepted: false, deliveryId: 'd-dup', status: 'duplicate' },
      })
      .mockResolvedValueOnce({
        httpStatus: 202,
        body: {
          accepted: true,
          deliveryId: 'd-pending',
          jobId: 'pr_review_r1_p1',
          status: 'accepted_pending_dispatch',
        },
      });

    const config = createTestConfig();
    const app = createApp({
      config,
      logger: silentLogger,
      checkMysql: vi.fn().mockResolvedValue({ status: 'up', latencyMs: 1 }),
      checkRedis: vi.fn().mockResolvedValue({ status: 'up', latencyMs: 1 }),
      webhook: {
        webhookSecret: WEBHOOK_SECRET,
        maxBodyBytes: config.api.webhookMaxBodyBytes,
        maxConcurrentRequests: config.api.maxConcurrentWebhookRequests,
        reviewDraftPrs: false,
        acceptanceService: { acceptEvent } as unknown as Pick<
          WebhookAcceptanceService,
          'acceptEvent'
        >,
      },
    });

    const pingBody = JSON.stringify({ zen: 'Practicality beats purity.' });
    const res1 = await request(app)
      .post('/webhooks/github')
      .set('Content-Type', 'application/json')
      .set('X-GitHub-Event', 'ping')
      .set('X-GitHub-Delivery', 'd-ping')
      .set('X-Hub-Signature-256', signRaw(pingBody))
      .send(pingBody);
    expect(res1.status).toBe(200);
    expect(res1.body.status).toBe('pong');

    const prBody = createSamplePrJson();
    const res2 = await request(app)
      .post('/webhooks/github')
      .set('Content-Type', 'application/json')
      .set('X-GitHub-Event', 'pull_request')
      .set('X-GitHub-Delivery', 'd-ignored')
      .set('X-Hub-Signature-256', signRaw(prBody))
      .send(prBody);
    expect(res2.status).toBe(200);
    expect(res2.body.status).toBe('ignored');

    const res3 = await request(app)
      .post('/webhooks/github')
      .set('Content-Type', 'application/json')
      .set('X-GitHub-Event', 'pull_request')
      .set('X-GitHub-Delivery', 'd-dup')
      .set('X-Hub-Signature-256', signRaw(prBody))
      .send(prBody);
    expect(res3.status).toBe(200);
    expect(res3.body.status).toBe('duplicate');

    const res4 = await request(app)
      .post('/webhooks/github')
      .set('Content-Type', 'application/json')
      .set('X-GitHub-Event', 'pull_request')
      .set('X-GitHub-Delivery', 'd-pending')
      .set('X-Hub-Signature-256', signRaw(prBody))
      .send(prBody);
    expect(res4.status).toBe(202);
    expect(res4.body.status).toBe('accepted_pending_dispatch');
  });

  it('rejects bad signature with 401 before checking headers, validly signed invalid payloads with 400, oversized payloads with 413, and DB outages with 503', async () => {
    const acceptEvent = vi.fn().mockRejectedValue(new ServiceUnavailableError('MySQL unreachable'));
    const config = createTestConfig({ MAX_WEBHOOK_BODY_BYTES: '1024' });
    const app = createApp({
      config,
      logger: silentLogger,
      checkMysql: vi.fn().mockResolvedValue({ status: 'up', latencyMs: 1 }),
      checkRedis: vi.fn().mockResolvedValue({ status: 'up', latencyMs: 1 }),
      webhook: {
        webhookSecret: WEBHOOK_SECRET,
        maxBodyBytes: config.api.webhookMaxBodyBytes,
        maxConcurrentRequests: 10,
        reviewDraftPrs: false,
        acceptanceService: { acceptEvent } as unknown as Pick<
          WebhookAcceptanceService,
          'acceptEvent'
        >,
      },
    });

    // Missing signature + missing event header (with JSON content type) returns 401
    const unauth = await request(app)
      .post('/webhooks/github')
      .set('Content-Type', 'application/json')
      .send('{}');
    expect(unauth.status).toBe(401);

    // Valid signature + malformed JSON -> 400 VALIDATION_ERROR
    const brokenJson = '{"broken": ';
    const badJson = await request(app)
      .post('/webhooks/github')
      .set('Content-Type', 'application/json')
      .set('X-GitHub-Event', 'pull_request')
      .set('X-GitHub-Delivery', 'd-bad-json')
      .set('X-Hub-Signature-256', signRaw(brokenJson))
      .send(brokenJson);
    expect(badJson.status).toBe(400);
    expect(badJson.body.error.code).toBe('VALIDATION_ERROR');

    // Valid signature + oversized body -> 413 PAYLOAD_TOO_LARGE
    const hugeBody = JSON.stringify({ pad: 'a'.repeat(2048) });
    const tooLarge = await request(app)
      .post('/webhooks/github')
      .set('Content-Type', 'application/json')
      .set('X-GitHub-Event', 'pull_request')
      .set('X-GitHub-Delivery', 'd-large')
      .set('X-Hub-Signature-256', signRaw(hugeBody))
      .send(hugeBody);
    expect(tooLarge.status).toBe(413);
    expect(tooLarge.body.error.code).toBe('PAYLOAD_TOO_LARGE');

    // Valid PR delivery when MySQL/outbox fails -> 503 SERVICE_UNAVAILABLE
    const validPr = createSamplePrJson();
    const dbDown = await request(app)
      .post('/webhooks/github')
      .set('Content-Type', 'application/json')
      .set('X-GitHub-Event', 'pull_request')
      .set('X-GitHub-Delivery', 'd-db-down')
      .set('X-Hub-Signature-256', signRaw(validPr))
      .send(validPr);
    expect(dbDown.status).toBe(503);
    expect(dbDown.body.error.code).toBe('SERVICE_UNAVAILABLE');
  });

  it('enforces MAX_CONCURRENT_WEBHOOK_REQUESTS with 503 Retry-After and never logs raw bodies or signatures', async () => {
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

    let releaseFirstRequest!: () => void;
    let markFirstEntered!: () => void;
    const firstEntered = new Promise<void>((resolve) => {
      markFirstEntered = resolve;
    });
    const firstGate = new Promise<void>((resolve) => {
      releaseFirstRequest = resolve;
    });

    const acceptEvent = vi.fn(async () => {
      markFirstEntered();
      await firstGate;
      return {
        httpStatus: 202 as const,
        body: { accepted: true, deliveryId: 'c-1', status: 'queued' },
      };
    });

    const config = createTestConfig({ MAX_CONCURRENT_WEBHOOK_REQUESTS: '1' });
    const app = createApp({
      config,
      logger: capturingLogger,
      checkMysql: vi.fn().mockResolvedValue({ status: 'up', latencyMs: 1 }),
      checkRedis: vi.fn().mockResolvedValue({ status: 'up', latencyMs: 1 }),
      webhook: {
        webhookSecret: WEBHOOK_SECRET,
        maxBodyBytes: config.api.webhookMaxBodyBytes,
        maxConcurrentRequests: config.api.maxConcurrentWebhookRequests,
        reviewDraftPrs: false,
        acceptanceService: { acceptEvent } as unknown as Pick<
          WebhookAcceptanceService,
          'acceptEvent'
        >,
      },
    });

    const secretTitle = 'TOP_SECRET_REPO_TITLE_DO_NOT_LOG';
    const rawBody = JSON.stringify({
      ...JSON.parse(createSamplePrJson()),
      pull_request: {
        ...JSON.parse(createSamplePrJson()).pull_request,
        title: secretTitle,
      },
    });
    const sig = signRaw(rawBody);

    const firstPromise = request(app)
      .post('/webhooks/github')
      .set('Content-Type', 'application/json')
      .set('X-GitHub-Event', 'pull_request')
      .set('X-GitHub-Delivery', 'c-1')
      .set('X-Hub-Signature-256', sig)
      .send(rawBody)
      .then((res) => res);

    await firstEntered;

    const secondRes = await request(app)
      .post('/webhooks/github')
      .set('Content-Type', 'application/json')
      .set('X-GitHub-Event', 'pull_request')
      .set('X-GitHub-Delivery', 'c-2')
      .set('X-Hub-Signature-256', sig)
      .send(rawBody);

    expect(secondRes.status).toBe(503);
    expect(secondRes.headers['retry-after']).toBe('5');

    releaseFirstRequest();
    const firstRes = await firstPromise;
    expect(firstRes.status).toBe(202);

    const combinedLogs = logChunks.join('');
    expect(combinedLogs).not.toContain(sig);
    expect(combinedLogs).not.toContain(WEBHOOK_SECRET);
    expect(combinedLogs).not.toContain(secretTitle);
  });

  it('rejects compressed Content-Encoding (gzip/deflate) and non-JSON Content-Type without auto-decompression', async () => {
    const budget = new WebhookInflightBudget({
      maxConcurrentRequests: 10,
      maxBodyBytes: 10240,
      maxInflightBytes: 20480,
    });
    const acceptEvent = vi.fn();
    const config = createTestConfig({
      MAX_WEBHOOK_BODY_BYTES: '10240',
      MAX_WEBHOOK_INFLIGHT_BYTES: '20480',
    });
    const app = createApp({
      config,
      logger: silentLogger,
      checkMysql: vi.fn().mockResolvedValue({ status: 'up', latencyMs: 1 }),
      checkRedis: vi.fn().mockResolvedValue({ status: 'up', latencyMs: 1 }),
      webhook: {
        webhookSecret: WEBHOOK_SECRET,
        maxBodyBytes: config.api.webhookMaxBodyBytes,
        maxInflightBytes: config.api.webhookMaxInflightBytes,
        maxConcurrentRequests: config.api.maxConcurrentWebhookRequests,
        inflightBudget: budget,
        reviewDraftPrs: false,
        acceptanceService: { acceptEvent } as unknown as Pick<
          WebhookAcceptanceService,
          'acceptEvent'
        >,
      },
    });

    const plainPayload = createSamplePrJson();
    const gzipped = gzipSync(Buffer.from(plainPayload, 'utf8'));

    const compressedRes = await request(app)
      .post('/webhooks/github')
      .set('Content-Type', 'application/json')
      .set('Content-Encoding', 'gzip')
      .set('X-GitHub-Event', 'pull_request')
      .set('X-GitHub-Delivery', 'd-gzip')
      .set('X-Hub-Signature-256', signRaw(plainPayload))
      .send(gzipped);
    expect(compressedRes.status).toBe(415);
    expect(compressedRes.body.error.code).toBe('UNSUPPORTED_MEDIA_TYPE');

    const textTypeRes = await request(app)
      .post('/webhooks/github')
      .set('Content-Type', 'text/plain')
      .set('X-GitHub-Event', 'pull_request')
      .set('X-GitHub-Delivery', 'd-text')
      .set('X-Hub-Signature-256', signRaw(plainPayload))
      .send(plainPayload);
    expect(textTypeRes.status).toBe(415);
    expect(textTypeRes.body.error.code).toBe('UNSUPPORTED_MEDIA_TYPE');

    const formTypeRes = await request(app)
      .post('/webhooks/github')
      .set('Content-Type', 'application/x-www-form-urlencoded')
      .set('X-GitHub-Event', 'pull_request')
      .set('X-GitHub-Delivery', 'd-form')
      .set('X-Hub-Signature-256', signRaw(`payload=${plainPayload}`))
      .send(`payload=${plainPayload}`);
    expect(formTypeRes.status).toBe(415);

    expect(acceptEvent).not.toHaveBeenCalled();
    expect(budget.getSnapshot()).toMatchObject({ activeRequests: 0, inflightBytes: 0 });
  });

  it('enforces weighted in-flight byte budget across Content-Length, missing Content-Length chunked requests, errors, and capacity recovery', async () => {
    // Unit-level invariants on WebhookInflightBudget
    const unitBudget = new WebhookInflightBudget({
      maxConcurrentRequests: 3,
      maxBodyBytes: 1000,
      maxInflightBytes: 1500,
    });

    const r1 = unitBudget.tryReserve({ contentLength: '600', transferEncoding: undefined });
    expect(r1.ok).toBe(true);
    expect(unitBudget.getSnapshot()).toMatchObject({ activeRequests: 1, inflightBytes: 600 });

    // Missing Content-Length conservatively reserves full maxBodyBytes (1000) -> 600 + 1000 > 1500 -> rejected!
    const rChunkDenied = unitBudget.tryReserve({
      contentLength: undefined,
      transferEncoding: 'chunked',
    });
    expect(rChunkDenied).toEqual({ ok: false, reason: 'memory_budget_exceeded' });

    // 700 bytes fits (600 + 700 = 1300 <= 1500)
    const r2 = unitBudget.tryReserve({ contentLength: '700', transferEncoding: undefined });
    expect(r2.ok).toBe(true);
    expect(unitBudget.getSnapshot()).toMatchObject({ activeRequests: 2, inflightBytes: 1300 });

    // Double release cannot underflow or corrupt counters
    if (r1.ok) {
      r1.reservation.release();
      r1.reservation.release();
    }
    if (r2.ok) {
      r2.reservation.release();
    }
    expect(unitBudget.getSnapshot()).toMatchObject({ activeRequests: 0, inflightBytes: 0 });

    // Reject oversized / malformed Content-Length without consuming counters
    expect(() =>
      unitBudget.tryReserve({ contentLength: '1001', transferEncoding: undefined }),
    ).toThrow(AppError);
    expect(() =>
      unitBudget.tryReserve({ contentLength: 'not-a-number', transferEncoding: undefined }),
    ).toThrow(ValidationError);
    expect(unitBudget.getSnapshot()).toMatchObject({ activeRequests: 0, inflightBytes: 0 });

    // Full HTTP integration over loopback socket including real Transfer-Encoding: chunked without Content-Length
    let firstEntered!: () => void;
    const waitFirstEntered = new Promise<void>((resolve) => {
      firstEntered = resolve;
    });
    let releaseFirst!: () => void;
    const holdFirst = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let callCount = 0;

    const httpBudget = new WebhookInflightBudget({
      maxConcurrentRequests: 10,
      maxBodyBytes: 1024,
      maxInflightBytes: 1500,
    });

    const config = createTestConfig({
      MAX_WEBHOOK_BODY_BYTES: '1024',
      MAX_WEBHOOK_INFLIGHT_BYTES: '1500',
    });

    const app = createApp({
      config,
      logger: silentLogger,
      checkMysql: vi.fn().mockResolvedValue({ status: 'up', latencyMs: 1 }),
      checkRedis: vi.fn().mockResolvedValue({ status: 'up', latencyMs: 1 }),
      webhook: {
        webhookSecret: WEBHOOK_SECRET,
        maxBodyBytes: 1024,
        maxInflightBytes: 1500,
        maxConcurrentRequests: 10,
        inflightBudget: httpBudget,
        reviewDraftPrs: false,
        acceptanceService: {
          acceptEvent: async () => {
            callCount += 1;
            if (callCount === 1) {
              firstEntered();
              await holdFirst;
              return { httpStatus: 202 as const, body: { accepted: true, status: 'queued' } };
            }
            throw new Error('Unexpected downstream failure');
          },
        } as unknown as Pick<WebhookAcceptanceService, 'acceptEvent'>,
      },
    });

    const server: Server = await new Promise((resolve) => {
      const started = app.listen(0, '127.0.0.1', () => {
        resolve(started);
      });
    });

    try {
      const address = server.address();
      if (!address || typeof address === 'string') {
        throw new Error('Expected TCP address');
      }

      const rawPayload = createSamplePrJson();
      const sig = signRaw(rawPayload);

      // Request 1: Transfer-Encoding: chunked WITHOUT Content-Length -> reserves full 1024 bytes
      const chunkedPromise = new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = httpRequest(
          {
            hostname: '127.0.0.1',
            port: address.port,
            path: '/webhooks/github',
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Transfer-Encoding': 'chunked',
              'X-GitHub-Event': 'pull_request',
              'X-GitHub-Delivery': 'chunked-1',
              'X-Hub-Signature-256': sig,
            },
          },
          (res) => {
            let chunks = '';
            res.on('data', (d: Buffer) => {
              chunks += d.toString();
            });
            res.on('end', () => {
              resolve({ status: res.statusCode ?? 0, body: chunks });
            });
          },
        );
        req.on('error', reject);
        req.end(rawPayload);
      });

      await waitFirstEntered;
      expect(httpBudget.getSnapshot()).toMatchObject({ activeRequests: 1, inflightBytes: 1024 });

      // Request 2 (500 bytes Content-Length -> 1024 + 500 = 1524 > 1500): rejected 503 + Retry-After!
      const overBudgetBody = JSON.stringify({
        ...JSON.parse(rawPayload),
        pad: 'z'.repeat(120),
      });
      const rejected503 = await request(app)
        .post('/webhooks/github')
        .set('Content-Type', 'application/json')
        .set('X-GitHub-Event', 'pull_request')
        .set('X-GitHub-Delivery', 'over-budget')
        .set('X-Hub-Signature-256', signRaw(overBudgetBody))
        .send(overBudgetBody);
      expect(rejected503.status).toBe(503);
      expect(rejected503.headers['retry-after']).toBe('5');

      // Release request 1 -> full recovery to 0/0
      releaseFirst();
      const chunkedRes = await chunkedPromise;
      expect(chunkedRes.status).toBe(202);
      expect(httpBudget.getSnapshot()).toMatchObject({ activeRequests: 0, inflightBytes: 0 });

      // Request 3 throws unhandled downstream Error (500) -> capacity still releases cleanly
      const failing500 = await request(app)
        .post('/webhooks/github')
        .set('Content-Type', 'application/json')
        .set('X-GitHub-Event', 'pull_request')
        .set('X-GitHub-Delivery', 'fail-500')
        .set('X-Hub-Signature-256', sig)
        .send(rawPayload);
      expect(failing500.status).toBe(500);
      expect(httpBudget.getSnapshot()).toMatchObject({ activeRequests: 0, inflightBytes: 0 });
    } finally {
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    }
  });
});
