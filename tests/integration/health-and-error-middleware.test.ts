import { generateKeyPairSync } from 'node:crypto';
import { Writable } from 'node:stream';
import pino from 'pino';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/api/app.js';
import { buildBaselineAiHealthState } from '../../src/api/controllers/health.controller.js';
import { extractNormalizedPathname } from '../../src/api/middleware/request-logger.middleware.js';
import { loadEnvConfig } from '../../src/config/env.js';
import { createLogger } from '../../src/utils/logger.js';

const { privateKey: TEST_PROD_PRIVATE_KEY } = generateKeyPairSync('ec', {
  namedCurve: 'prime256v1',
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});

const silentLogger = pino({ level: 'silent' });

function createTestConfig(
  nodeEnv: 'development' | 'production' = 'development',
  overrides: Record<string, string> = {},
) {
  return loadEnvConfig({
    NODE_ENV: nodeEnv,
    LOG_LEVEL: 'silent',
    DATABASE_URL:
      nodeEnv === 'production'
        ? 'mysql://reviewer:strongProdDbPass_9876@mysql.internal:3306/ai_pr_reviewer?sslmode=verify-identity'
        : 'mysql://reviewer:reviewer_password@localhost:3306/ai_pr_reviewer',
    REDIS_URL:
      nodeEnv === 'production'
        ? 'rediss://:strong-prod-test-secret-987@redis.internal:6380'
        : 'redis://localhost:6379',
    ...(nodeEnv === 'production'
      ? {
          GITHUB_APP_ID: '123456',
          GITHUB_PRIVATE_KEY: TEST_PROD_PRIVATE_KEY,
          GITHUB_WEBHOOK_SECRET: 'whsec_integration_test_secret_987654',
        }
      : {}),
    ...overrides,
  });
}

describe('Health endpoints and error middleware (mocked DB & Redis)', () => {
  it('GET /health/live returns 200 OK without exposing X-Powered-By', async () => {
    const app = createApp({
      config: createTestConfig(),
      logger: silentLogger,
      checkMysql: vi.fn().mockResolvedValue({ status: 'up', latencyMs: 1 }),
      checkRedis: vi.fn().mockResolvedValue({ status: 'up', latencyMs: 1 }),
    });

    const response = await request(app).get('/health/live').set('X-Request-Id', 'test-req-123');

    expect(response.status).toBe(200);
    expect(response.headers['x-powered-by']).toBeUndefined();
    expect(response.headers['x-request-id']).toBe('test-req-123');
    expect(response.body.status).toBe('ok');
    expect(response.body.service).toBe('api');
  });

  it('GET /health/ready returns 200 when MySQL & Redis are up (even if AI is degraded)', async () => {
    const app = createApp({
      config: createTestConfig(),
      logger: silentLogger,
      checkMysql: vi.fn().mockResolvedValue({ status: 'up', latencyMs: 2 }),
      checkRedis: vi.fn().mockResolvedValue({ status: 'up', latencyMs: 1 }),
      getAiHealth: () => ({
        enabled: true,
        status: 'degraded',
        model: 'gemini-4-hydrogen',
        circuitState: 'OPEN',
        lastVerifiedAt: null,
        nextRetryAt: '2026-12-04T19:45:00.000Z',
        lastErrorCode: 'RATE_LIMIT_EXCEEDED',
      }),
    });

    const response = await request(app).get('/health/ready');

    expect(response.status).toBe(200);
    expect(response.body.status).toBe('ready');
    expect(response.body.checks.mysql.status).toBe('up');
    expect(response.body.checks.redis.status).toBe('up');
    expect(response.body.ai.status).toBe('degraded');
  });

  it('GET /health/ready returns 503 when MySQL or Redis is down', async () => {
    const appMysqlDown = createApp({
      config: createTestConfig(),
      logger: silentLogger,
      checkMysql: vi.fn().mockResolvedValue({ status: 'down', latencyMs: 5, errorCode: 'ERROR' }),
      checkRedis: vi.fn().mockResolvedValue({ status: 'up', latencyMs: 1 }),
    });
    const res1 = await request(appMysqlDown).get('/health/ready');
    expect(res1.status).toBe(503);
    expect(res1.body.status).toBe('not_ready');

    const appRedisDown = createApp({
      config: createTestConfig(),
      logger: silentLogger,
      checkMysql: vi.fn().mockResolvedValue({ status: 'up', latencyMs: 2 }),
      checkRedis: vi.fn().mockResolvedValue({ status: 'down', latencyMs: 5, errorCode: 'ERROR' }),
    });
    const res2 = await request(appRedisDown).get('/health/ready');
    expect(res2.status).toBe(503);
    expect(res2.body.status).toBe('not_ready');
  });

  it('returns 404 JSON envelope for unknown routes and redacts 500 internals in production', async () => {
    const appProd = createApp({
      config: createTestConfig('production'),
      logger: silentLogger,
      checkMysql: vi.fn().mockRejectedValue(new Error('secret password=topsecret leaked')),
      checkRedis: vi.fn().mockResolvedValue({ status: 'up', latencyMs: 1 }),
    });

    const notFound = await request(appProd).get('/does-not-exist');
    expect(notFound.status).toBe(404);
    expect(notFound.body.error.code).toBe('NOT_FOUND');

    const serverErr = await request(appProd).get('/health/ready');
    expect(serverErr.status).toBe(500);
    expect(serverErr.body.error.message).toBe('Internal server error');
    expect(JSON.stringify(serverErr.body)).not.toContain('topsecret');
  });

  it('handles malformed JSON cleanly with 400 VALIDATION_ERROR', async () => {
    const app = createApp({
      config: createTestConfig(),
      logger: silentLogger,
      checkMysql: vi.fn().mockResolvedValue({ status: 'up', latencyMs: 1 }),
      checkRedis: vi.fn().mockResolvedValue({ status: 'up', latencyMs: 1 }),
    });

    const res = await request(app)
      .post('/any-json-route')
      .set('Content-Type', 'application/json')
      .send('{"brokenJson": ');

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
  });

  it('rejects oversized JSON payloads with 413 PAYLOAD_TOO_LARGE', async () => {
    const app = createApp({
      config: createTestConfig('production', { WEBHOOK_MAX_BODY_BYTES: '1024' }),
      logger: silentLogger,
      checkMysql: vi.fn().mockResolvedValue({ status: 'up', latencyMs: 1 }),
      checkRedis: vi.fn().mockResolvedValue({ status: 'up', latencyMs: 1 }),
    });

    const res = await request(app)
      .post('/any-json-route')
      .set('Content-Type', 'application/json')
      .send(JSON.stringify({ oversized: 'x'.repeat(1200) }));

    expect(res.status).toBe(413);
    expect(res.body.error.code).toBe('PAYLOAD_TOO_LARGE');
  });

  it('sanitizes secrets in development 500 logs and response messages and replaces unsafe X-Request-Id headers', async () => {
    const logChunks: string[] = [];
    const destination = new Writable({
      write(chunk, _encoding, callback) {
        logChunks.push(chunk.toString());
        callback();
      },
    });
    const devLogger = createLogger({
      level: 'info',
      service: 'api',
      nodeEnv: 'development',
      destination,
    });

    const appDev = createApp({
      config: createTestConfig('development'),
      logger: devLogger,
      checkMysql: vi
        .fn()
        .mockRejectedValue(new Error('DB failure mysql://user:devSecretPass@mysql:3306/db')),
      checkRedis: vi.fn().mockResolvedValue({ status: 'up', latencyMs: 1 }),
    });

    const res = await request(appDev)
      .get('/health/ready')
      .set('X-Request-Id', 'bad id with spaces / newline');

    expect(res.status).toBe(500);
    expect(res.body.error.message).toContain('mysql://[REDACTED_SECRET]@mysql:3306/db');
    expect(res.body.error.message).not.toContain('devSecretPass');
    expect(res.headers['x-request-id']).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    );
    expect(logChunks.join('')).not.toContain('devSecretPass');
  });

  it('strips query parameters from HTTP Pino logs on normal and error requests to /callback?token=...&api_key=...', async () => {
    const logChunks: string[] = [];
    const destination = new Writable({
      write(chunk, _encoding, callback) {
        logChunks.push(chunk.toString());
        callback();
      },
    });
    const prodLogger = createLogger({
      level: 'info',
      service: 'api',
      nodeEnv: 'production',
      destination,
    });

    const app = createApp({
      config: createTestConfig('production'),
      logger: prodLogger,
      checkMysql: vi.fn().mockResolvedValue({ status: 'up', latencyMs: 1 }),
      checkRedis: vi.fn().mockResolvedValue({ status: 'up', latencyMs: 1 }),
    });

    const callbackRes = await request(app)
      .get('/callback?token=secret123&api_key=anothersecret')
      .set('X-Request-Id', 'req-callback-1')
      .set('Authorization', 'Bearer should-not-appear')
      .set('Cookie', 'session=should-not-appear');

    expect(callbackRes.status).toBe(404);

    const readyRes = await request(app)
      .get('/health/ready?token=secret123&api_key=anothersecret')
      .set('X-Request-Id', 'req-ready-1');

    expect(readyRes.status).toBe(200);

    expect(extractNormalizedPathname('//callback//sub/../item/?token=secret123')).toBe(
      '/callback/item',
    );

    const rawLogs = logChunks.join('');
    expect(rawLogs).not.toContain('secret123');
    expect(rawLogs).not.toContain('anothersecret');
    expect(rawLogs).not.toContain('token=');
    expect(rawLogs).not.toContain('api_key');
    expect(rawLogs).not.toContain('?');
    expect(rawLogs).not.toContain('should-not-appear');

    const parsedRecords = rawLogs
      .trim()
      .split(/\r?\n/)
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as Record<string, unknown>);

    const callbackAccessLog = parsedRecords.find((rec) => rec['msg'] === 'GET /callback -> 404');
    expect(callbackAccessLog).toBeDefined();
    expect(callbackAccessLog?.['req']).toEqual({
      id: 'req-callback-1',
      method: 'GET',
      path: '/callback',
    });
    expect(callbackAccessLog?.['res']).toEqual({ statusCode: 404 });
    expect(typeof callbackAccessLog?.['responseTime']).toBe('number');
  });

  it('never reports Milestone 1 baseline AI health as healthy when enabled before provider initialization', async () => {
    const disabledState = buildBaselineAiHealthState({ enabled: false, model: undefined });
    expect(disabledState).toEqual({
      enabled: false,
      status: 'disabled',
      model: null,
      circuitState: 'DISABLED',
      lastVerifiedAt: null,
      nextRetryAt: null,
      lastErrorCode: null,
    });

    const enabledUninitialized = buildBaselineAiHealthState({
      enabled: true,
      model: 'gemini-4-hydrogen',
    });
    expect(enabledUninitialized).toEqual({
      enabled: true,
      status: 'degraded',
      model: 'gemini-4-hydrogen',
      circuitState: 'UNINITIALIZED',
      lastVerifiedAt: null,
      nextRetryAt: null,
      lastErrorCode: 'AI_PROVIDER_NOT_INITIALIZED',
    });

    const app = createApp({
      config: createTestConfig('production'),
      logger: silentLogger,
      checkMysql: vi.fn().mockResolvedValue({ status: 'up', latencyMs: 1 }),
      checkRedis: vi.fn().mockResolvedValue({ status: 'up', latencyMs: 1 }),
      getAiHealth: () => buildBaselineAiHealthState({ enabled: true, model: 'gemini-4-hydrogen' }),
    });

    const readyRes = await request(app).get('/health/ready');
    expect(readyRes.status).toBe(200);
    expect(readyRes.body.ai.status).toBe('degraded');
    expect(readyRes.body.ai.circuitState).toBe('UNINITIALIZED');
    expect(readyRes.body.ai.lastErrorCode).toBe('AI_PROVIDER_NOT_INITIALIZED');
  });

  it('coalesces overlapping GET /health/ready probes per dependency and allows recovery on subsequent requests', async () => {
    let releaseMysql: ((value: { status: 'up'; latencyMs: number }) => void) | undefined;
    let releaseRedis: ((value: { status: 'up'; latencyMs: number }) => void) | undefined;
    let markBothStarted: (() => void) | undefined;
    let startedCount = 0;
    const bothStarted = new Promise<void>((resolve) => {
      markBothStarted = resolve;
    });

    const checkMysql = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<{ status: 'up'; latencyMs: number }>((resolve) => {
            releaseMysql = resolve;
            startedCount += 1;
            if (startedCount === 2) {
              markBothStarted?.();
            }
          }),
      )
      .mockResolvedValueOnce({ status: 'down', latencyMs: 30, errorCode: 'ERROR' })
      .mockResolvedValueOnce({ status: 'up', latencyMs: 2 });

    const checkRedis = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<{ status: 'up'; latencyMs: number }>((resolve) => {
            releaseRedis = resolve;
            startedCount += 1;
            if (startedCount === 2) {
              markBothStarted?.();
            }
          }),
      )
      .mockResolvedValueOnce({ status: 'up', latencyMs: 1 })
      .mockResolvedValueOnce({ status: 'up', latencyMs: 1 });

    const app = createApp({
      config: createTestConfig('production'),
      logger: silentLogger,
      checkMysql,
      checkRedis,
    });

    const server = app.listen(0, '127.0.0.1');
    try {
      const pendingAll = Promise.all([
        request(server).get('/health/ready'),
        request(server).get('/health/ready'),
        request(server).get('/health/ready'),
      ]);

      await bothStarted;
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(checkMysql).toHaveBeenCalledTimes(1);
      expect(checkRedis).toHaveBeenCalledTimes(1);

      releaseMysql?.({ status: 'up', latencyMs: 4 });
      releaseRedis?.({ status: 'up', latencyMs: 2 });

      const [r1, r2, r3] = await pendingAll;
      expect([r1.status, r2.status, r3.status]).toEqual([200, 200, 200]);

      const degradedRes = await request(server).get('/health/ready');
      expect(degradedRes.status).toBe(503);
      expect(degradedRes.body.status).toBe('not_ready');

      const recoveredRes = await request(server).get('/health/ready');
      expect(recoveredRes.status).toBe(200);
      expect(recoveredRes.body.status).toBe('ready');
      expect(checkMysql).toHaveBeenCalledTimes(3);
      expect(checkRedis).toHaveBeenCalledTimes(3);
    } finally {
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    }
  });

  it('applies JSON-API security headers consistently across live, ready, 400, 404, and 500 responses (M7.1)', async () => {
    const app = createApp({
      config: createTestConfig('production'),
      logger: silentLogger,
      checkMysql: vi
        .fn()
        .mockResolvedValueOnce({ status: 'up', latencyMs: 1 })
        .mockRejectedValueOnce(new Error('boom')),
      checkRedis: vi.fn().mockResolvedValue({ status: 'up', latencyMs: 1 }),
    });

    const expectSecurityHeaders = (res: request.Response): void => {
      expect(res.headers['x-powered-by']).toBeUndefined();
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.headers['referrer-policy']).toBe('no-referrer');
      expect(res.headers['x-frame-options']).toBe('DENY');
      expect(res.headers['permissions-policy']).toContain('camera=()');
      expect(res.headers['content-security-policy']).toBeUndefined();
      expect(res.headers['strict-transport-security']).toBeUndefined();
    };

    const liveRes = await request(app).get('/health/live');
    expect(liveRes.status).toBe(200);
    expectSecurityHeaders(liveRes);

    const readyRes = await request(app).get('/health/ready');
    expect(readyRes.status).toBe(200);
    expectSecurityHeaders(readyRes);

    const badJsonRes = await request(app)
      .post('/any-json-route')
      .set('Content-Type', 'application/json')
      .send('{"bad":');
    expect(badJsonRes.status).toBe(400);
    expectSecurityHeaders(badJsonRes);

    const notFoundRes = await request(app).get('/unknown-route');
    expect(notFoundRes.status).toBe(404);
    expectSecurityHeaders(notFoundRes);

    const errRes = await request(app).get('/health/ready');
    expect(errRes.status).toBe(500);
    expectSecurityHeaders(errRes);
  });

  it('gates GET /health/ready on Worker heartbeat even when AI is disabled while keeping /health/live API-only (M8 P0-04)', async () => {
    const appWorkerDown = createApp({
      config: createTestConfig('production'),
      logger: silentLogger,
      checkMysql: vi.fn().mockResolvedValue({ status: 'up', latencyMs: 1 }),
      checkRedis: vi.fn().mockResolvedValue({ status: 'up', latencyMs: 1 }),
      getAiHealth: () => buildBaselineAiHealthState({ enabled: false, model: undefined }),
      getWorkerHealth: () => ({
        status: 'missing',
        workerId: null,
        outboxDispatcherRunning: false,
        consumerStarted: false,
        mysqlUp: false,
        supportedEventTypes: [],
        updatedAt: null,
        ageMs: null,
        errorCode: 'WORKER_HEARTBEAT_MISSING',
      }),
      requireWorker: true,
    });

    const liveRes = await request(appWorkerDown).get('/health/live');
    expect(liveRes.status).toBe(200);
    expect(liveRes.body.service).toBe('api');

    const notReadyRes = await request(appWorkerDown).get('/health/ready');
    expect(notReadyRes.status).toBe(503);
    expect(notReadyRes.body.status).toBe('not_ready');
    expect(notReadyRes.body.checks.mysql.status).toBe('up');
    expect(notReadyRes.body.checks.redis.status).toBe('up');
    expect(notReadyRes.body.checks.worker.status).toBe('down');
    expect(notReadyRes.body.checks.worker.errorCode).toBe('WORKER_HEARTBEAT_MISSING');
    expect(notReadyRes.body.ai.status).toBe('disabled');

    const appWorkerHealthy = createApp({
      config: createTestConfig('production'),
      logger: silentLogger,
      checkMysql: vi.fn().mockResolvedValue({ status: 'up', latencyMs: 1 }),
      checkRedis: vi.fn().mockResolvedValue({ status: 'up', latencyMs: 1 }),
      getAiHealth: () => buildBaselineAiHealthState({ enabled: false, model: undefined }),
      getWorkerHealth: () => ({
        status: 'healthy',
        workerId: 'worker-1',
        outboxDispatcherRunning: true,
        consumerStarted: true,
        mysqlUp: true,
        supportedEventTypes: ['PR_REVIEW', 'BRANCH_PUSH', 'BRANCH_PUSH_CONTINUE'],
        updatedAt: new Date().toISOString(),
        ageMs: 500,
        errorCode: null,
      }),
      requireWorker: true,
    });

    const readyRes = await request(appWorkerHealthy).get('/health/ready');
    expect(readyRes.status).toBe(200);
    expect(readyRes.body.status).toBe('ready');
    expect(readyRes.body.checks.worker.status).toBe('up');
    expect(readyRes.body.worker.workerId).toBe('worker-1');
    expect(readyRes.body.ai.status).toBe('disabled');
  });
});
