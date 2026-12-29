import { EventEmitter } from 'node:events';
import { Writable } from 'node:stream';
import type { Worker } from 'bullmq';
import { describe, expect, it, vi } from 'vitest';
import { ReviewOrchestrator } from '../../src/modules/reviews/review-orchestrator.js';
import { attachWorkerTelemetry } from '../../src/queue/queue-events.js';
import {
  ConsumerHealthTracker,
  evaluateWorkerHeartbeatStatus,
  publishWorkerHeartbeat,
  readWorkerHealthSnapshot,
  WORKER_HEARTBEAT_REDIS_KEY,
  WorkerHeartbeatLoop,
} from '../../src/queue/worker-health-store.js';
import { createLogger } from '../../src/utils/logger.js';

function createCapturingLogger() {
  const chunks: string[] = [];
  const destination = new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(chunk.toString());
      callback();
    },
  });
  const logger = createLogger({
    level: 'info',
    service: 'worker',
    nodeEnv: 'production',
    destination,
  });
  return {
    logger,
    raw: () => chunks.join(''),
    records: () =>
      chunks
        .join('')
        .trim()
        .split(/\r?\n/)
        .filter((line) => line.length > 0)
        .map((line) => JSON.parse(line) as Record<string, unknown>),
  };
}

function createInMemoryRedis() {
  const store = new Map<string, { value: string; ttlSeconds: number }>();
  return {
    store,
    set: vi.fn((key: string, value: string, _mode: 'EX', ttlSeconds: number) => {
      store.set(key, { value, ttlSeconds });
      return Promise.resolve('OK');
    }),
    get: vi.fn((key: string) => Promise.resolve(store.get(key)?.value ?? null)),
  };
}

describe('Worker heartbeat store & loop (M8 P0-04)', () => {
  it('publishes, refreshes, reads healthy state, and transitions to stopping on graceful shutdown', async () => {
    let nowMs = Date.parse('2026-12-28T05:00:00.000Z');
    const redis = createInMemoryRedis();
    const logs = createCapturingLogger();

    const loop = new WorkerHeartbeatLoop({
      workerId: 'worker-node-1',
      redis,
      checkMysql: vi.fn().mockResolvedValue({ status: 'up', latencyMs: 2 }),
      isOutboxDispatcherRunning: () => true,
      isConsumerStarted: () => true,
      supportedEventTypes: ['PR_REVIEW', 'BRANCH_PUSH', 'BRANCH_PUSH_CONTINUE'],
      ttlSeconds: 90,
      intervalMs: 30_000,
      now: () => nowMs,
      logger: logs.logger,
    });

    expect(await loop.tick()).toBe(true);
    expect(redis.store.get(WORKER_HEARTBEAT_REDIS_KEY)?.ttlSeconds).toBe(90);

    const healthy = await readWorkerHealthSnapshot(redis, { now: () => nowMs + 5_000 });
    expect(healthy).toMatchObject({
      status: 'healthy',
      workerId: 'worker-node-1',
      outboxDispatcherRunning: true,
      consumerStarted: true,
      mysqlUp: true,
      ageMs: 5_000,
      errorCode: null,
    });

    // Advance time and refresh heartbeat
    nowMs += 30_000;
    expect(await loop.tick()).toBe(true);
    const refreshed = await readWorkerHealthSnapshot(redis, { now: () => nowMs + 1_000 });
    expect(refreshed.status).toBe('healthy');
    expect(refreshed.ageMs).toBe(1_000);

    // Graceful shutdown marks stopping with bounded <=30s TTL
    await loop.stop();
    expect(redis.store.get(WORKER_HEARTBEAT_REDIS_KEY)?.ttlSeconds).toBeLessThanOrEqual(30);
    const stopping = await readWorkerHealthSnapshot(redis, { now: () => nowMs + 1_000 });
    expect(stopping.status).toBe('degraded');
    expect(stopping.errorCode).toBe('WORKER_STOPPING');
  });

  it('prevents false-positive healthy state when dispatcher stopped, consumer missing, or MySQL down', async () => {
    const nowMs = Date.parse('2026-12-28T05:00:00.000Z');
    const redis = createInMemoryRedis();

    for (const scenario of [
      {
        outboxDispatcherRunning: false,
        consumerStarted: true,
        mysqlUp: true,
        expectedCode: 'WORKER_OUTBOX_STOPPED',
      },
      {
        outboxDispatcherRunning: true,
        consumerStarted: false,
        mysqlUp: true,
        expectedCode: 'WORKER_CONSUMER_NOT_STARTED',
      },
      {
        outboxDispatcherRunning: true,
        consumerStarted: true,
        mysqlUp: false,
        expectedCode: 'WORKER_MYSQL_UNAVAILABLE',
      },
    ]) {
      await publishWorkerHeartbeat(
        redis,
        {
          workerId: 'worker-degraded-1',
          outboxDispatcherRunning: scenario.outboxDispatcherRunning,
          consumerStarted: scenario.consumerStarted,
          mysqlUp: scenario.mysqlUp,
          supportedEventTypes: ['PR_REVIEW', 'BRANCH_PUSH', 'BRANCH_PUSH_CONTINUE'],
          startedAtIso: new Date(nowMs).toISOString(),
        },
        { now: () => nowMs },
      );

      const snapshot = await readWorkerHealthSnapshot(redis, { now: () => nowMs });
      expect(snapshot.status).toBe('degraded');
      expect(snapshot.errorCode).toBe(scenario.expectedCode);
    }
  });

  it('detects missing, stale, future-skewed, invalid, and unreadable Worker heartbeats fail-closed', async () => {
    const nowMs = Date.parse('2026-12-28T05:00:00.000Z');
    const emptyRedis = createInMemoryRedis();
    expect((await readWorkerHealthSnapshot(emptyRedis, { now: () => nowMs })).status).toBe(
      'missing',
    );

    const redis = createInMemoryRedis();
    await publishWorkerHeartbeat(
      redis,
      {
        workerId: 'worker-stale-1',
        outboxDispatcherRunning: true,
        consumerStarted: true,
        mysqlUp: true,
        supportedEventTypes: ['PR_REVIEW'],
        startedAtIso: new Date(nowMs).toISOString(),
      },
      { now: () => nowMs },
    );

    const stale = await readWorkerHealthSnapshot(redis, {
      maxAgeMs: 90_000,
      now: () => nowMs + 95_000,
    });
    expect(stale.status).toBe('stale');
    expect(stale.errorCode).toBe('WORKER_HEARTBEAT_STALE');

    const skewed = await readWorkerHealthSnapshot(redis, {
      now: () => nowMs - 60_000,
    });
    expect(skewed.status).toBe('stale');
    expect(skewed.errorCode).toBe('WORKER_HEARTBEAT_CLOCK_SKEW');

    redis.store.set(WORKER_HEARTBEAT_REDIS_KEY, { value: '{not-json', ttlSeconds: 90 });
    const invalid = await readWorkerHealthSnapshot(redis, { now: () => nowMs });
    expect(invalid.status).toBe('unknown');
    expect(invalid.errorCode).toBe('WORKER_HEARTBEAT_INVALID');

    const brokenRedis = {
      get: vi.fn().mockRejectedValue(new Error('ECONNRESET')),
    };
    const readErr = await readWorkerHealthSnapshot(brokenRedis, { now: () => nowMs });
    expect(readErr.status).toBe('unknown');
    expect(readErr.errorCode).toBe('WORKER_HEARTBEAT_READ_ERROR');
  });

  it('tracks real BullMQ consumer lifecycle states, disconnect/reconnect, closure, shutdown, and job failures (P0-R1)', async () => {
    const nowMs = Date.parse('2026-12-28T06:00:00.000Z');
    const tracker = new ConsumerHealthTracker({
      required: true,
      hasBlockingConnection: true,
      now: () => nowMs,
    });
    const workerEmitter = new EventEmitter();
    const mainRedis = new EventEmitter();
    const blockingRedis = new EventEmitter();

    tracker.attachMainRedisEvents(mainRedis);
    tracker.attachWorkerEvents(workerEmitter);
    tracker.attachBlockingRedisEvents(blockingRedis);

    // 1. Constructed consumer is NOT immediately healthy
    expect(tracker.getState().status).toBe('constructed');
    expect(tracker.isHealthy()).toBe(false);

    const redis = createInMemoryRedis();
    await publishWorkerHeartbeat(
      redis,
      {
        workerId: 'worker-c-1',
        outboxDispatcherRunning: true,
        outboxDispatcherStatus: 'healthy',
        consumerStarted: true,
        consumerStatus: tracker.getState().status,
        mysqlUp: true,
        supportedEventTypes: ['PR_REVIEW'],
        startedAtIso: new Date(nowMs).toISOString(),
        errorCode: tracker.getState().errorCode,
      },
      { now: () => nowMs },
    );
    expect((await readWorkerHealthSnapshot(redis, { now: () => nowMs })).status).toBe('degraded');

    // 2. Initial connection readiness transitions to ready
    let resolveReady!: () => void;
    const readyPromise = tracker.waitForInitialReady(
      () =>
        new Promise<void>((resolve) => {
          resolveReady = resolve;
        }),
      2000,
    );
    expect(tracker.getState().status).toBe('connecting');
    resolveReady();
    expect(await readyPromise).toBe(true);
    expect(tracker.getState().status).toBe('ready');
    expect(tracker.isHealthy()).toBe(true);

    // 3. Ordinary job-processing failure (`failed` event) does NOT mark consumer disconnected
    workerEmitter.emit('failed', { id: 'j1' }, new Error('Business validation error'));
    expect(tracker.getState().status).toBe('ready');
    expect(tracker.isHealthy()).toBe(true);

    // 4. Main connection loss -> degraded; disconnected consumer cannot publish healthy
    mainRedis.emit('close');
    expect(tracker.getState().status).toBe('degraded');
    expect(tracker.isHealthy()).toBe(false);
    // Delayed BullMQ 'ready' emitted after initial readiness must NOT overwrite connection loss
    workerEmitter.emit('ready');
    expect(tracker.getState().status).toBe('degraded');
    expect(
      evaluateWorkerHeartbeatStatus({
        outboxDispatcherRunning: true,
        outboxDispatcherStatus: 'healthy',
        consumerStarted: true,
        consumerStatus: tracker.getState().status,
        mysqlUp: true,
        supportedEventTypes: ['PR_REVIEW'],
      }).status,
    ).toBe('degraded');

    mainRedis.emit('reconnecting');
    expect(tracker.getState().status).toBe('reconnecting');

    // Reconnecting main restores ready (blocking never dropped)
    mainRedis.emit('ready');
    expect(tracker.getState().status).toBe('ready');

    // Blocking connection drop marks degraded until blocking ready fires again
    blockingRedis.emit('close');
    expect(tracker.getState().status).toBe('degraded');
    blockingRedis.emit('ready');
    expect(tracker.getState().status).toBe('ready');

    // 5. Shutdown is irreversible — late 'ready' cannot produce false-positive healthy
    tracker.beginShutdown();
    expect(tracker.getState().status).toBe('stopping');
    mainRedis.emit('ready');
    blockingRedis.emit('ready');
    workerEmitter.emit('ready');
    expect(tracker.getState().status).toBe('stopping');
    expect(tracker.isHealthy()).toBe(false);

    // 6. Closed state is terminal
    workerEmitter.emit('closed');
    expect(tracker.getState().status).toBe('closed');
    mainRedis.emit('ready');
    expect(tracker.getState().status).toBe('closed');
  });

  it('fails closed on startup readiness timeout/disconnect and treats empty event config as not_required (P0-R1)', async () => {
    const emptyTracker = new ConsumerHealthTracker({ required: false });
    expect(emptyTracker.getState().status).toBe('not_required');
    expect(emptyTracker.isHealthy()).toBe(true);
    expect(
      evaluateWorkerHeartbeatStatus({
        outboxDispatcherRunning: true,
        outboxDispatcherStatus: 'healthy',
        consumerStarted: false,
        consumerStatus: emptyTracker.getState().status,
        mysqlUp: true,
        supportedEventTypes: [],
      }).status,
    ).toBe('healthy');

    const timeoutTracker = new ConsumerHealthTracker({ required: true });
    const ok = await timeoutTracker.waitForInitialReady(() => new Promise(() => undefined), 50);
    expect(ok).toBe(false);
    expect(timeoutTracker.getState().status).toBe('degraded');
    expect(timeoutTracker.getState().errorCode).toBe('CONSUMER_READINESS_TIMEOUT');

    // Disconnect during init prevents late waitUntilReady resolve from flipping healthy
    const raceTracker = new ConsumerHealthTracker({ required: true });
    const main = new EventEmitter();
    raceTracker.attachMainRedisEvents(main);
    let resolveInit!: () => void;
    const initPromise = raceTracker.waitForInitialReady(
      () =>
        new Promise<void>((resolve) => {
          resolveInit = resolve;
        }),
      1000,
    );
    main.emit('close');
    resolveInit();
    expect(await initPromise).toBe(false);
    expect(raceTracker.getState().status).toBe('degraded');
  });

  it('monitors BullMQ processing-loop health alongside Redis connection health and fails closed on errors/timeouts (P0-R5)', async () => {
    const nowMs = Date.parse('2026-12-28T07:30:00.000Z');
    const logs = createCapturingLogger();
    const secretCanary = 'redis://:SuperSecretLoopProbePass_123@redis.internal:6380';

    let loopRunning = true;
    let loopPaused = false;
    let probeBehavior: 'normal' | 'throw' | 'hang' = 'normal';

    const tracker = new ConsumerHealthTracker({
      required: true,
      hasBlockingConnection: true,
      loopProbeTimeoutMs: 40,
      now: () => nowMs,
    });
    const workerEmitter = new EventEmitter();
    const mainRedis = new EventEmitter();
    const blockingRedis = new EventEmitter();

    tracker.attachMainRedisEvents(mainRedis);
    tracker.attachBlockingRedisEvents(blockingRedis);
    tracker.attachWorkerEvents(workerEmitter);
    tracker.attachLoopProbe({
      isRunning: () => {
        if (probeBehavior === 'throw') {
          throw new Error(`Probe boom ${secretCanary}`);
        }
        if (probeBehavior === 'hang') {
          return new Promise<boolean>(() => undefined);
        }
        return loopRunning;
      },
      isPaused: () => loopPaused,
    });

    // Startup cannot become ready if delayed 'ready' fires before loop probe verifies running
    workerEmitter.emit('ready');
    expect(tracker.getState().status).toBe('connecting');
    expect(tracker.isHealthy()).toBe(false);

    // 1. Connected Redis + running Worker = healthy
    expect(
      await tracker.waitForInitialReady(() => Promise.resolve(), 500, { logger: logs.logger }),
    ).toBe(true);
    expect(tracker.getState()).toMatchObject({
      status: 'ready',
      mainConnectionReady: true,
      blockingConnectionReady: true,
      loopRunning: true,
      paused: false,
      errorCode: null,
    });

    // Heartbeat publishes healthy when both connection & loop are healthy
    const redis = createInMemoryRedis();
    const heartbeat = new WorkerHeartbeatLoop({
      workerId: 'worker-r5-1',
      redis,
      checkMysql: vi.fn().mockResolvedValue({ status: 'up', latencyMs: 1 }),
      isOutboxDispatcherRunning: () => true,
      isConsumerStarted: () => true,
      evaluateConsumerHealth: () => tracker.evaluateRuntimeHealth({ logger: logs.logger }),
      supportedEventTypes: ['PR_REVIEW'],
      now: () => nowMs,
      logger: logs.logger,
    });
    await heartbeat.tick();
    expect((await readWorkerHealthSnapshot(redis, { now: () => nowMs })).status).toBe('healthy');

    // 13. Ordinary job-processing failure is NOT interpreted as a dead processing loop
    workerEmitter.emit('failed', { id: 'job-err-1' }, new Error('Validation failed'));
    expect((await tracker.evaluateRuntimeHealth({ logger: logs.logger })).status).toBe('ready');

    // 2 & 6. Connected Redis + stopped processing loop after initial readiness = degraded
    loopRunning = false;
    await heartbeat.tick();
    expect(tracker.getState()).toMatchObject({
      status: 'degraded',
      mainConnectionReady: true,
      blockingConnectionReady: true,
      loopRunning: false,
      errorCode: 'CONSUMER_LOOP_STOPPED',
    });
    expect(await readWorkerHealthSnapshot(redis, { now: () => nowMs })).toMatchObject({
      status: 'degraded',
      consumerStatus: 'degraded',
      errorCode: 'CONSUMER_LOOP_STOPPED',
    });

    // 7. Processing loop resumes after valid recovery = healthy
    loopRunning = true;
    await heartbeat.tick();
    expect(tracker.getState().status).toBe('ready');
    expect((await readWorkerHealthSnapshot(redis, { now: () => nowMs })).status).toBe('healthy');

    // 3. Connected Redis + locally paused Worker = degraded (even without 'paused' event)
    loopPaused = true;
    expect(await tracker.evaluateRuntimeHealth({ logger: logs.logger })).toMatchObject({
      status: 'degraded',
      paused: true,
      errorCode: 'CONSUMER_PAUSED',
    });
    loopPaused = false;
    expect((await tracker.evaluateRuntimeHealth({ logger: logs.logger })).status).toBe('ready');

    // 4. Main Redis disconnected with running loop = degraded
    mainRedis.emit('close');
    expect(await tracker.evaluateRuntimeHealth({ logger: logs.logger })).toMatchObject({
      status: 'degraded',
      loopRunning: true,
      mainConnectionReady: false,
      errorCode: 'CONSUMER_REDIS_CLOSED',
    });
    // 12. Delayed readiness event cannot override degraded connection state
    workerEmitter.emit('ready');
    expect(tracker.getState().status).toBe('degraded');
    mainRedis.emit('ready');
    expect(tracker.getState().status).toBe('ready');

    // 5. Blocking Redis disconnected with running loop = degraded
    blockingRedis.emit('close');
    expect(await tracker.evaluateRuntimeHealth({ logger: logs.logger })).toMatchObject({
      status: 'degraded',
      blockingConnectionReady: false,
      errorCode: 'CONSUMER_BLOCKING_REDIS_CLOSED',
    });
    blockingRedis.emit('ready');
    expect(tracker.getState().status).toBe('ready');

    // 10. Runtime evaluation exception = degraded + sanitized diagnostic logging (no stale healthy)
    probeBehavior = 'throw';
    await heartbeat.tick();
    expect(tracker.getState()).toMatchObject({
      status: 'degraded',
      loopRunning: null,
      errorCode: 'CONSUMER_LOOP_CHECK_ERROR',
    });
    expect(await readWorkerHealthSnapshot(redis, { now: () => nowMs })).toMatchObject({
      status: 'degraded',
      errorCode: 'CONSUMER_LOOP_CHECK_ERROR',
    });
    expect(logs.raw()).not.toContain(secretCanary);

    // 11. Runtime evaluation timeout = degraded (does not publish stale healthy)
    probeBehavior = 'hang';
    await heartbeat.tick();
    expect(tracker.getState()).toMatchObject({
      status: 'degraded',
      loopRunning: null,
      errorCode: 'CONSUMER_LOOP_CHECK_TIMEOUT',
    });
    expect(await readWorkerHealthSnapshot(redis, { now: () => nowMs })).toMatchObject({
      status: 'degraded',
      errorCode: 'CONSUMER_LOOP_CHECK_TIMEOUT',
    });

    // Recover once probe works again
    probeBehavior = 'normal';
    expect((await tracker.evaluateRuntimeHealth({ logger: logs.logger })).status).toBe('ready');

    // 9. Stopping Worker cannot become healthy even with running loop & delayed ready
    tracker.beginShutdown();
    workerEmitter.emit('ready');
    mainRedis.emit('ready');
    blockingRedis.emit('ready');
    expect(await tracker.evaluateRuntimeHealth({ logger: logs.logger })).toMatchObject({
      status: 'stopping',
    });
    expect(tracker.isHealthy()).toBe(false);

    // 8. Closed Worker cannot become healthy
    workerEmitter.emit('closed');
    workerEmitter.emit('ready');
    mainRedis.emit('ready');
    blockingRedis.emit('ready');
    expect(await tracker.evaluateRuntimeHealth({ logger: logs.logger })).toMatchObject({
      status: 'closed',
    });
    expect(tracker.isHealthy()).toBe(false);
  });

  it('rejects startup readiness if loop is stopped, paused, missing probe, or heartbeat callback throws (P0-R5)', async () => {
    const logs = createCapturingLogger();

    const stoppedAtBoot = new ConsumerHealthTracker({
      required: true,
      hasBlockingConnection: true,
    });
    stoppedAtBoot.attachLoopProbe({ isRunning: () => false, isPaused: () => false });
    expect(
      await stoppedAtBoot.waitForInitialReady(() => Promise.resolve(), 500, {
        logger: logs.logger,
      }),
    ).toBe(false);
    expect(stoppedAtBoot.getState()).toMatchObject({
      status: 'degraded',
      errorCode: 'CONSUMER_LOOP_STOPPED',
    });

    const pausedAtBoot = new ConsumerHealthTracker({ required: true, hasBlockingConnection: true });
    pausedAtBoot.attachLoopProbe({ isRunning: () => true, isPaused: () => true });
    expect(
      await pausedAtBoot.waitForInitialReady(() => Promise.resolve(), 500, { logger: logs.logger }),
    ).toBe(false);
    expect(pausedAtBoot.getState()).toMatchObject({
      status: 'degraded',
      errorCode: 'CONSUMER_PAUSED',
    });

    const noProbe = new ConsumerHealthTracker({ required: true, hasBlockingConnection: true });
    expect(await noProbe.evaluateRuntimeHealth({ logger: logs.logger })).toMatchObject({
      status: 'degraded',
      errorCode: 'CONSUMER_LOOP_PROBE_MISSING',
    });

    // 14. not_required stays healthy even without loop probe
    const notRequired = new ConsumerHealthTracker({ required: false });
    expect(await notRequired.evaluateRuntimeHealth({ logger: logs.logger })).toMatchObject({
      status: 'not_required',
    });
    expect(notRequired.isHealthy()).toBe(true);

    // WorkerHeartbeatLoop fails closed if evaluateConsumerHealth itself throws unexpectedly
    const redis = createInMemoryRedis();
    const failingHeartbeat = new WorkerHeartbeatLoop({
      workerId: 'worker-throw-1',
      redis,
      checkMysql: vi.fn().mockResolvedValue({ status: 'up', latencyMs: 1 }),
      isOutboxDispatcherRunning: () => true,
      isConsumerStarted: () => true,
      evaluateConsumerHealth: () => Promise.reject(new Error('unexpected token=topsecret')),
      supportedEventTypes: ['PR_REVIEW'],
      logger: logs.logger,
    });
    await failingHeartbeat.tick();
    expect(await readWorkerHealthSnapshot(redis)).toMatchObject({
      status: 'degraded',
      errorCode: 'CONSUMER_LOOP_CHECK_ERROR',
    });
    expect(logs.raw()).not.toContain('topsecret');
  });
});

describe('Structured lifecycle correlation logging and secret redaction (M8 P0-05)', () => {
  it('propagates safe correlation fields and redacts secrets in BullMQ telemetry', () => {
    const logs = createCapturingLogger();
    const fakeWorker = new EventEmitter();
    attachWorkerTelemetry(fakeWorker as unknown as Pick<Worker, 'on'>, 'pr-reviews', logs.logger);

    const secretCanary = 'ghp_CanarySecretValue_998877665544';
    fakeWorker.emit('completed', {
      id: 'pr_review_r10_p5_b1111111_h2222222',
      name: 'PR_REVIEW',
      attemptsMade: 1,
      data: {
        deliveryId: 'deliv-abc-123',
        installationId: '42',
        githubRepoId: '10',
        prNumber: 5,
        prTitle: 'Sensitive PR Title Should Never Log',
      },
    });

    fakeWorker.emit(
      'failed',
      {
        id: 'pr_review_r10_p5_b1111111_h2222222',
        name: 'PR_REVIEW',
        attemptsMade: 2,
        data: {
          deliveryId: 'deliv-abc-123',
          installationId: '42',
          githubRepoId: '10',
          prNumber: 5,
        },
      },
      new Error(`GitHub failed with token ${secretCanary}`),
    );

    const raw = logs.raw();
    expect(raw).not.toContain(secretCanary);
    expect(raw).not.toContain('Sensitive PR Title Should Never Log');

    const records = logs.records();
    expect(records[0]).toMatchObject({
      msg: 'BullMQ worker job completed',
      correlationId: 'deliv-abc-123',
      deliveryId: 'deliv-abc-123',
      installationId: '42',
      githubRepoId: '10',
      prNumber: 5,
      jobId: 'pr_review_r10_p5_b1111111_h2222222',
    });
    expect(records[1]).toMatchObject({
      msg: 'BullMQ worker job failed',
      correlationId: 'deliv-abc-123',
      deliveryId: 'deliv-abc-123',
    });
  });

  it('propagates correlation IDs through ReviewOrchestrator lifecycle logs without leaking PR titles, repo names, or error secrets', async () => {
    const logs = createCapturingLogger();
    const secretCanary = 'sk_live_CanarySecretForOrchestrator_12345';
    const baseSha = '1111111111111111111111111111111111111111';
    const headSha = '2222222222222222222222222222222222222222';

    const orchestrator = new ReviewOrchestrator({
      prisma: {
        repository: {
          findUnique: vi.fn().mockResolvedValue({
            id: 7,
            isPrivate: true,
            installation: { installationId: 42n },
          }),
        },
      } as never,
      reviewRunRepo: {
        claimLease: vi.fn().mockResolvedValue({
          claimed: true,
          previousStatus: 'PENDING',
          run: {
            id: 99,
            leaseVersion: 3,
            publishAttemptedAt: null,
            isPartial: false,
          },
        }),
        markFailed: vi.fn().mockResolvedValue(true),
      } as never,
      prFetcher: {
        verifyPrDualShas: vi
          .fn()
          .mockRejectedValue(new Error(`Upstream error Bearer ${secretCanary}`)),
        fetchChangedFilesManifest: vi.fn(),
      },
      prContextFetcher: { fetchPinnedFileContent: vi.fn() },
      aiReviewEngine: { reviewPullRequest: vi.fn() },
      reviewPublisher: { reconcileExistingReview: vi.fn(), publishReview: vi.fn() },
      installationLimiter: {
        withInstallationPermit: async (_id, fn) => fn(new AbortController().signal),
      },
      workerId: 'worker-corr-1',
      leaseTtlMs: 60_000,
      budgets: {
        maxChangedFilesManifest: 3000,
        maxFilesAnalyzed: 50,
        maxPatchBytes: 102400,
        maxFileContextBytes: 204800,
        maxTotalReviewBytes: 524288,
        maxTotalAiInputTokens: 30000,
        maxInlineCommentsPerReview: 15,
        reviewDraftPrs: false,
      },
      logger: logs.logger,
    });

    await expect(
      orchestrator.handle(
        {
          eventType: 'PR_REVIEW',
          deliveryId: 'deliv-corr-999',
          installationId: '42',
          githubRepoId: '100',
          repositoryFullName: 'private-org/top-secret-repo',
          owner: 'private-org',
          repo: 'top-secret-repo',
          isPrivate: true,
          prNumber: 12,
          expectedBaseSha: baseSha,
          expectedHeadSha: headSha,
          prTitle: 'CONFIDENTIAL_TITLE_DO_NOT_LOG',
        },
        { jobId: 'pr_review_r100_p12_b1111111_h2222222', attemptsMade: 1 },
      ),
    ).rejects.toThrow();

    const raw = logs.raw();
    expect(raw).not.toContain(secretCanary);
    expect(raw).not.toContain('CONFIDENTIAL_TITLE_DO_NOT_LOG');
    expect(raw).not.toContain('top-secret-repo');

    const records = logs.records();
    expect(records.some((r) => r['msg'] === 'Starting PR review orchestration')).toBe(true);
    const failLog = records.find(
      (r) => r['msg'] === 'PR review orchestration failed with retryable error',
    );
    expect(failLog).toMatchObject({
      correlationId: 'deliv-corr-999',
      deliveryId: 'deliv-corr-999',
      jobId: 'pr_review_r100_p12_b1111111_h2222222',
      attemptsMade: 1,
      installationId: '42',
      githubRepoId: '100',
      prNumber: 12,
      baseSha,
      headSha,
      workerId: 'worker-corr-1',
      reviewRunId: 99,
      leaseVersion: 3,
      retryable: true,
    });
    expect(typeof failLog?.['durationMs']).toBe('number');
  });
});
