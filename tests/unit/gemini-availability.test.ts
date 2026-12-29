import pino from 'pino';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/api/app.js';
import { loadEnvConfig } from '../../src/config/env.js';
import { GeminiAvailabilityService } from '../../src/modules/llm/gemini-availability.js';
import { GeminiProviderError } from '../../src/modules/llm/gemini.provider.js';
import type { LlmReviewProvider } from '../../src/modules/llm/llm-provider.interface.js';
import {
  AI_HEALTH_REDIS_KEY,
  publishAiHealthSnapshot,
  readAiHealthSnapshot,
} from '../../src/queue/ai-health-store.js';

const silentLogger = pino({ level: 'silent' });

describe('Gemini Provider Availability, Circuit Breaker & Shared Redis Health (Milestone 5)', () => {
  it('stays disabled without calling provider when AI_REVIEW_ENABLED=false', async () => {
    const verifyMock = vi.fn();
    const provider: LlmReviewProvider = {
      providerName: 'google-gemini',
      verifyModelAvailability: verifyMock,
      generateStructuredReview: vi.fn(),
    };

    const service = new GeminiAvailabilityService({
      enabled: false,
      model: 'gemini-4-hydrogen',
      provider,
      timeoutMs: 3000,
      logger: silentLogger,
    });

    const probeHealth = await service.verifyModelAvailability();
    expect(probeHealth.status).toBe('disabled');
    expect(probeHealth.circuitState).toBe('DISABLED');
    expect(verifyMock).not.toHaveBeenCalled();

    const callRes = await service.executeStructuredReview({
      systemInstruction: 'sys',
      input: 'in',
      maxOutputTokens: 256,
      timeoutMs: 3000,
    });
    expect(callRes.ok).toBe(false);
    if (!callRes.ok) {
      expect(callRes.reason).toBe('DISABLED');
    }
  });

  it('keeps Worker alive when startup probe fails and degrades health cleanly without throwing', async () => {
    const provider: LlmReviewProvider = {
      providerName: 'google-gemini',
      verifyModelAvailability: vi.fn().mockResolvedValue({
        available: false,
        provider: 'google-gemini',
        model: 'gemini-4-hydrogen',
        latencyMs: 12,
        errorCode: 'GEMINI_MODEL_NOT_FOUND',
        errorMessage: 'Configured Gemini model was not found',
        retryable: false,
      }),
      generateStructuredReview: vi.fn(),
    };

    const service = new GeminiAvailabilityService({
      enabled: true,
      model: 'gemini-4-hydrogen',
      provider,
      timeoutMs: 3000,
      logger: silentLogger,
    });

    const state = await service.startBackgroundProbe();
    expect(state.status).toBe('degraded');
    expect(state.circuitState).toBe('OPEN');
    expect(state.lastErrorCode).toBe('GEMINI_MODEL_NOT_FOUND');
    expect(state.nextRetryAt).not.toBeNull();
    expect(state.lastVerifiedAt).toBeNull();
  });

  it('opens after 3 consecutive transient failures, enforces cooldown, allows single-flight HALF_OPEN probe, and recovers to CLOSED', async () => {
    let clockMs = 1_700_000_000_000;
    const sleepCalls: number[] = [];

    const err503 = new GeminiProviderError({
      code: 'GEMINI_SERVICE_UNAVAILABLE',
      sanitizedMessage: 'Gemini 503',
      httpStatus: 503,
      retryable: true,
      retryableForGeneration: true,
      countsTowardCircuit: true,
      openCircuitImmediately: false,
      isCallerAbort: false,
      isTimeout: false,
      retryAfterSeconds: undefined,
    });

    let releaseHalfOpen: ((value: unknown) => void) | undefined;
    const generateMock = vi
      .fn()
      .mockRejectedValueOnce(err503)
      .mockRejectedValueOnce(err503)
      .mockRejectedValueOnce(err503)
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            releaseHalfOpen = resolve;
          }),
      );

    const provider: LlmReviewProvider = {
      providerName: 'google-gemini',
      verifyModelAvailability: vi.fn(),
      generateStructuredReview: generateMock,
    };

    const service = new GeminiAvailabilityService({
      enabled: true,
      model: 'gemini-4-hydrogen',
      provider,
      timeoutMs: 5000,
      logger: silentLogger,
      failureThreshold: 3,
      initialCooldownMs: 30_000,
      maxCooldownMs: 120_000,
      maxTransientRetries: 0,
      now: () => clockMs,
      sleep: (ms) => {
        sleepCalls.push(ms);
        return Promise.resolve();
      },
    });

    // Failures 1, 2 -> still CLOSED/degraded; failure 3 -> OPEN
    await service.executeStructuredReview({
      systemInstruction: 'sys',
      input: '1',
      maxOutputTokens: 256,
      timeoutMs: 1000,
    });
    expect(service.getHealthState().circuitState).toBe('UNINITIALIZED');

    await service.executeStructuredReview({
      systemInstruction: 'sys',
      input: '2',
      maxOutputTokens: 256,
      timeoutMs: 1000,
    });
    expect(service.getHealthState().circuitState).toBe('UNINITIALIZED');

    const third = await service.executeStructuredReview({
      systemInstruction: 'sys',
      input: '3',
      maxOutputTokens: 256,
      timeoutMs: 1000,
    });
    expect(third.ok).toBe(false);
    expect(service.getHealthState().circuitState).toBe('OPEN');
    expect(service.getHealthState().status).toBe('degraded');
    expect(service.getHealthState().nextRetryAt).toBe(new Date(clockMs + 30_000).toISOString());

    // During cooldown -> short-circuited without calling provider
    const duringCooldown = await service.executeStructuredReview({
      systemInstruction: 'sys',
      input: '4',
      maxOutputTokens: 256,
      timeoutMs: 1000,
    });
    expect(duringCooldown.ok).toBe(false);
    expect(generateMock).toHaveBeenCalledTimes(3);

    // Advance past 30s cooldown -> HALF_OPEN single-flight concurrency check!
    clockMs += 31_000;
    const halfOpenAttempt = service.executeStructuredReview({
      systemInstruction: 'sys',
      input: 'half-open',
      maxOutputTokens: 256,
      timeoutMs: 1000,
    });
    const concurrentBlocked = await service.executeStructuredReview({
      systemInstruction: 'sys',
      input: 'concurrent',
      maxOutputTokens: 256,
      timeoutMs: 1000,
    });

    expect(concurrentBlocked.ok).toBe(false);
    if (!concurrentBlocked.ok) {
      expect(concurrentBlocked.errorCode).toBe('AI_CIRCUIT_HALF_OPEN_BUSY');
    }
    expect(generateMock).toHaveBeenCalledTimes(4);

    releaseHalfOpen?.({
      provider: 'google-gemini',
      model: 'gemini-4-hydrogen',
      rawText: '{"summary":"Recovered","findings":[]}',
      interactionStatus: 'completed',
      latencyMs: 10,
    });

    const recovered = await halfOpenAttempt;
    expect(recovered.ok).toBe(true);
    const finalHealth = service.getHealthState();
    expect(finalHealth.circuitState).toBe('CLOSED');
    expect(finalHealth.status).toBe('healthy');
    expect(finalHealth.lastVerifiedAt).toBe(new Date(clockMs).toISOString());
    expect(finalHealth.nextRetryAt).toBeNull();
    expect(finalHealth.lastErrorCode).toBeNull();
    expect(sleepCalls).toHaveLength(0);
  });

  it('honors Retry-After bounded retries on 429 and avoids retrying generation timeouts blindly', async () => {
    const sleepCalls: number[] = [];
    const err429 = new GeminiProviderError({
      code: 'GEMINI_RATE_LIMITED',
      sanitizedMessage: '429 hit',
      httpStatus: 429,
      retryable: true,
      retryableForGeneration: true,
      countsTowardCircuit: true,
      openCircuitImmediately: false,
      isCallerAbort: false,
      isTimeout: false,
      retryAfterSeconds: 7,
    });
    const errTimeout = new GeminiProviderError({
      code: 'GEMINI_TIMEOUT',
      sanitizedMessage: 'Timed out',
      httpStatus: 408,
      retryable: true,
      retryableForGeneration: false,
      countsTowardCircuit: true,
      openCircuitImmediately: false,
      isCallerAbort: false,
      isTimeout: true,
      retryAfterSeconds: undefined,
    });

    const genMock = vi
      .fn()
      .mockRejectedValueOnce(err429)
      .mockResolvedValueOnce({
        provider: 'google-gemini',
        model: 'gemini-4-hydrogen',
        rawText: '{"summary":"Retried cleanly","findings":[]}',
        interactionStatus: 'completed',
        latencyMs: 10,
      })
      .mockRejectedValueOnce(errTimeout);

    const service = new GeminiAvailabilityService({
      enabled: true,
      model: 'gemini-4-hydrogen',
      provider: {
        providerName: 'google-gemini',
        verifyModelAvailability: vi.fn(),
        generateStructuredReview: genMock,
      },
      timeoutMs: 5000,
      logger: silentLogger,
      maxTransientRetries: 1,
      sleep: (ms) => {
        sleepCalls.push(ms);
        return Promise.resolve();
      },
    });

    const retriedRes = await service.executeStructuredReview({
      systemInstruction: 'sys',
      input: 'retry-me',
      maxOutputTokens: 256,
      timeoutMs: 5000,
    });
    expect(retriedRes.ok).toBe(true);
    expect(sleepCalls).toEqual([7000]);

    const timeoutRes = await service.executeStructuredReview({
      systemInstruction: 'sys',
      input: 'timeout-once',
      maxOutputTokens: 256,
      timeoutMs: 5000,
    });
    expect(timeoutRes.ok).toBe(false);
    // 2 calls for 429+recovery + strictly 1 call for ambiguous timeout (no duplicate retry!)
    expect(genMock).toHaveBeenCalledTimes(3);
  });

  it('publishes sanitized Worker AI health to Redis and surfaces healthy/degraded/disabled safely on GET /health/ready', async () => {
    const store = new Map<string, string>();
    const nowMs = 1_700_000_000_000;

    const fakeRedis = {
      set: vi.fn((key: string, value: string) => {
        store.set(key, value);
        return Promise.resolve('OK');
      }),
      get: vi.fn((key: string) => Promise.resolve(store.get(key) ?? null)),
    };

    await publishAiHealthSnapshot(
      fakeRedis,
      {
        enabled: true,
        status: 'healthy',
        model: 'gemini-4-hydrogen',
        circuitState: 'CLOSED',
        lastVerifiedAt: '2026-12-08T00:00:00.000Z',
        nextRetryAt: null,
        lastErrorCode: null,
      },
      { ttlSeconds: 90, now: () => nowMs },
    );

    const rawStored = store.get(AI_HEALTH_REDIS_KEY) ?? '';
    expect(rawStored).not.toContain('apiKey');

    const freshRead = await readAiHealthSnapshot(
      fakeRedis,
      { enabled: true, model: 'gemini-4-hydrogen' },
      { maxAgeMs: 120_000, now: () => nowMs + 10_000 },
    );
    expect(freshRead.status).toBe('healthy');
    expect(freshRead.circuitState).toBe('CLOSED');

    // Stale snapshot degrades
    const staleRead = await readAiHealthSnapshot(
      fakeRedis,
      { enabled: true, model: 'gemini-4-hydrogen' },
      { maxAgeMs: 120_000, now: () => nowMs + 130_000 },
    );
    expect(staleRead.status).toBe('degraded');
    expect(staleRead.lastErrorCode).toBe('AI_HEALTH_SNAPSHOT_STALE');

    // Disabled config returns disabled even with healthy Redis snapshot present
    const disabledRead = await readAiHealthSnapshot(fakeRedis, {
      enabled: false,
      model: 'gemini-4-hydrogen',
    });
    expect(disabledRead.status).toBe('disabled');
    expect(disabledRead.circuitState).toBe('DISABLED');

    // Redis outage never reports false healthy state
    const brokenRedis = {
      get: vi.fn().mockRejectedValue(new Error('ECONNREFUSED')),
    };
    const errorRead = await readAiHealthSnapshot(brokenRedis, {
      enabled: true,
      model: 'gemini-4-hydrogen',
    });
    expect(errorRead.status).toBe('degraded');
    expect(errorRead.lastErrorCode).toBe('AI_HEALTH_SNAPSHOT_READ_ERROR');

    // Verify async getAiHealth on GET /health/ready
    const app = createApp({
      config: loadEnvConfig({
        NODE_ENV: 'test',
        LOG_LEVEL: 'silent',
        DATABASE_URL: 'mysql://reviewer:reviewer_password@localhost:3306/ai_pr_reviewer',
        REDIS_URL: 'redis://localhost:6379',
      }),
      logger: silentLogger,
      checkMysql: vi.fn().mockResolvedValue({ status: 'up', latencyMs: 1 }),
      checkRedis: vi.fn().mockResolvedValue({ status: 'up', latencyMs: 1 }),
      getAiHealth: () =>
        readAiHealthSnapshot(
          fakeRedis,
          { enabled: true, model: 'gemini-4-hydrogen' },
          { now: () => nowMs + 5000 },
        ),
    });

    const readyRes = await request(app).get('/health/ready');
    expect(readyRes.status).toBe(200);
    expect(readyRes.body.ai.status).toBe('healthy');
    expect(readyRes.body.ai.model).toBe('gemini-4-hydrogen');
  });

  it('honors Retry-After shorter than local backoff, longer than 15m local cooldown, HTTP-date, malformed header fallback, and caller AbortSignal during wait', async () => {
    // 1. Retry-After shorter than local exponential backoff (1s vs 5s local base)
    const shortSleepCalls: number[] = [];
    const genShort = vi
      .fn()
      .mockRejectedValueOnce(
        Object.assign(new Error('rate limited'), {
          status: 429,
          headers: new Headers({ 'retry-after': '1' }),
        }),
      )
      .mockResolvedValueOnce({
        provider: 'google-gemini',
        model: 'gemini-4-hydrogen',
        rawText: '{"summary":"Recovered quickly","findings":[]}',
        interactionStatus: 'completed',
        latencyMs: 5,
      });
    const svcShort = new GeminiAvailabilityService({
      enabled: true,
      model: 'gemini-4-hydrogen',
      provider: {
        providerName: 'google-gemini',
        verifyModelAvailability: vi.fn(),
        generateStructuredReview: genShort,
      },
      timeoutMs: 5000,
      logger: silentLogger,
      maxTransientRetries: 1,
      transientRetryBaseMs: 5000,
      sleep: (ms) => {
        shortSleepCalls.push(ms);
        return Promise.resolve();
      },
    });
    const shortRes = await svcShort.executeStructuredReview({
      systemInstruction: 'sys',
      input: 'short',
      maxOutputTokens: 256,
      timeoutMs: 5000,
    });
    expect(shortRes.ok).toBe(true);
    expect(shortSleepCalls).toEqual([1000]);

    // 2. Retry-After longer than 15-minute local maxCooldownMs (1800s = 30m vs 900s local cap)
    let clockMs = Date.UTC(2026, 11, 8, 12, 0, 0);
    const genLong = vi
      .fn()
      .mockRejectedValueOnce(
        Object.assign(new Error('quota exhausted'), {
          status: 429,
          headers: new Headers({ 'retry-after': '1800' }),
        }),
      )
      .mockResolvedValueOnce({
        provider: 'google-gemini',
        model: 'gemini-4-hydrogen',
        rawText: '{"summary":"After 30m","findings":[]}',
        interactionStatus: 'completed',
        latencyMs: 5,
      });
    const svcLong = new GeminiAvailabilityService({
      enabled: true,
      model: 'gemini-4-hydrogen',
      provider: {
        providerName: 'google-gemini',
        verifyModelAvailability: vi.fn(),
        generateStructuredReview: genLong,
      },
      timeoutMs: 5000,
      logger: silentLogger,
      initialCooldownMs: 30_000,
      maxCooldownMs: 15 * 60_000,
      maxInCallRetryDelayMs: 30_000,
      maxTransientRetries: 1,
      now: () => clockMs,
    });

    const firstLongFail = await svcLong.executeStructuredReview({
      systemInstruction: 'sys',
      input: 'long-1',
      maxOutputTokens: 256,
      timeoutMs: 5000,
    });
    expect(firstLongFail.ok).toBe(false);
    expect(svcLong.getHealthState().circuitState).toBe('OPEN');
    expect(svcLong.getHealthState().nextRetryAt).toBe(new Date(clockMs + 1_800_000).toISOString());

    // At +16 minutes (past local 15-minute cap, before 30-minute Retry-After), still blocked!
    clockMs += 16 * 60_000;
    const blockedAt16m = await svcLong.executeStructuredReview({
      systemInstruction: 'sys',
      input: 'long-2',
      maxOutputTokens: 256,
      timeoutMs: 5000,
    });
    expect(blockedAt16m.ok).toBe(false);
    expect(genLong).toHaveBeenCalledTimes(1);

    // Past 30 minutes -> allowed in HALF_OPEN and recovers
    clockMs += 15 * 60_000;
    const recoveredAfter30m = await svcLong.executeStructuredReview({
      systemInstruction: 'sys',
      input: 'long-3',
      maxOutputTokens: 256,
      timeoutMs: 5000,
    });
    expect(recoveredAfter30m.ok).toBe(true);
    expect(genLong).toHaveBeenCalledTimes(2);

    // 3. HTTP-date Retry-After header parsed deterministically relative to clockMs
    const httpDateSleeps: number[] = [];
    const targetRetryDate = new Date(clockMs + 4_000).toUTCString();
    const genHttpDate = vi
      .fn()
      .mockRejectedValueOnce(
        Object.assign(new Error('429 http-date'), {
          status: 429,
          headers: new Headers({ 'retry-after': targetRetryDate }),
        }),
      )
      .mockResolvedValueOnce({
        provider: 'google-gemini',
        model: 'gemini-4-hydrogen',
        rawText: '{"summary":"HTTP-date ok","findings":[]}',
        interactionStatus: 'completed',
        latencyMs: 5,
      });
    const svcHttpDate = new GeminiAvailabilityService({
      enabled: true,
      model: 'gemini-4-hydrogen',
      provider: {
        providerName: 'google-gemini',
        verifyModelAvailability: vi.fn(),
        generateStructuredReview: genHttpDate,
      },
      timeoutMs: 5000,
      logger: silentLogger,
      maxTransientRetries: 1,
      transientRetryBaseMs: 9_000,
      now: () => clockMs,
      sleep: (ms) => {
        httpDateSleeps.push(ms);
        return Promise.resolve();
      },
    });
    const httpDateRes = await svcHttpDate.executeStructuredReview({
      systemInstruction: 'sys',
      input: 'http-date',
      maxOutputTokens: 256,
      timeoutMs: 5000,
    });
    expect(httpDateRes.ok).toBe(true);
    expect(httpDateSleeps).toEqual([4000]);

    // 4. Malformed Retry-After falls back cleanly to local exponential backoff
    const malformedSleeps: number[] = [];
    const genMalformed = vi
      .fn()
      .mockRejectedValueOnce(
        Object.assign(new Error('429 bad header'), {
          status: 429,
          headers: new Headers({ 'retry-after': 'not-a-valid-date-or-int' }),
        }),
      )
      .mockResolvedValueOnce({
        provider: 'google-gemini',
        model: 'gemini-4-hydrogen',
        rawText: '{"summary":"Fallback backoff ok","findings":[]}',
        interactionStatus: 'completed',
        latencyMs: 5,
      });
    const svcMalformed = new GeminiAvailabilityService({
      enabled: true,
      model: 'gemini-4-hydrogen',
      provider: {
        providerName: 'google-gemini',
        verifyModelAvailability: vi.fn(),
        generateStructuredReview: genMalformed,
      },
      timeoutMs: 5000,
      logger: silentLogger,
      maxTransientRetries: 1,
      transientRetryBaseMs: 750,
      sleep: (ms) => {
        malformedSleeps.push(ms);
        return Promise.resolve();
      },
    });
    const malformedRes = await svcMalformed.executeStructuredReview({
      systemInstruction: 'sys',
      input: 'malformed-header',
      maxOutputTokens: 256,
      timeoutMs: 5000,
    });
    expect(malformedRes.ok).toBe(true);
    expect(malformedSleeps).toEqual([750]);

    // 5. Caller AbortSignal aborts wait cleanly without retrying
    const controller = new AbortController();
    const genAbortWait = vi.fn().mockRejectedValueOnce(
      Object.assign(new Error('429 before abort'), {
        status: 429,
        headers: new Headers({ 'retry-after': '10' }),
      }),
    );
    const svcAbortWait = new GeminiAvailabilityService({
      enabled: true,
      model: 'gemini-4-hydrogen',
      provider: {
        providerName: 'google-gemini',
        verifyModelAvailability: vi.fn(),
        generateStructuredReview: genAbortWait,
      },
      timeoutMs: 5000,
      logger: silentLogger,
      maxTransientRetries: 1,
    });
    const abortWaitPromise = svcAbortWait.executeStructuredReview({
      systemInstruction: 'sys',
      input: 'abort-during-wait',
      maxOutputTokens: 256,
      timeoutMs: 5000,
      signal: controller.signal,
    });
    setTimeout(() => {
      controller.abort(new Error('Worker deadline reached'));
    }, 10);
    const abortWaitRes = await abortWaitPromise;
    expect(abortWaitRes.ok).toBe(false);
    if (!abortWaitRes.ok) {
      expect(abortWaitRes.reason).toBe('ABORTED');
      expect(abortWaitRes.errorCode).toBe('GEMINI_REQUEST_ABORTED');
    }
    expect(genAbortWait).toHaveBeenCalledTimes(1);
  });
});
