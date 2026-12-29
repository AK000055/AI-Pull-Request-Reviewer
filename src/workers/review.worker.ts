import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { Worker } from 'bullmq';
import { loadEnvConfig } from '../config/env.js';
import { SUPPORTED_EVENT_TYPES } from '../config/supported-events.js';
import { createPrismaClient, disconnectPrisma, checkDatabaseHealth } from '../database/prisma.js';
import { BranchPushRepository } from '../database/repositories/branch-push.repository.js';
import { OutboxRepository } from '../database/repositories/outbox.repository.js';
import { ReviewRunRepository } from '../database/repositories/review-run.repository.js';
import {
  createGitHubClientFactory,
  type GitHubClientFactory,
} from '../modules/github/github-app.client.js';
import { createPrContextFetcher } from '../modules/github/pr-context-fetcher.js';
import { createPrFetcher } from '../modules/github/pr-fetcher.js';
import { createReviewPublisher } from '../modules/github/review-publisher.js';
import { GeminiAvailabilityService } from '../modules/llm/gemini-availability.js';
import { GeminiReviewProvider } from '../modules/llm/gemini.provider.js';
import { AiReviewEngine } from '../modules/reviews/ai-review-engine.js';
import { BranchPushHandler } from '../modules/reviews/branch-push.handler.js';
import { ReviewOrchestrator } from '../modules/reviews/review-orchestrator.js';
import {
  DEFAULT_AI_HEALTH_SNAPSHOT_TTL_SECONDS,
  publishAiHealthSnapshot,
} from '../queue/ai-health-store.js';
import { createInstallationLimiter } from '../queue/installation-limiter.js';
import { attachWorkerTelemetry } from '../queue/queue-events.js';
import { closeRedisConnection, createRedisConnection } from '../queue/redis.js';
import {
  buildReviewBackoffStrategy,
  createReviewQueue,
  REVIEW_QUEUE_NAME,
} from '../queue/review-queue.js';
import { ConsumerHealthTracker, WorkerHeartbeatLoop } from '../queue/worker-health-store.js';
import { ShutdownCoordinator } from '../services/shutdown.service.js';
import { sanitizeErrorForPersistence } from '../utils/error-sanitizer.js';
import { createLogger } from '../utils/logger.js';
import { BranchPushRecoveryScheduler } from './branch-push-recovery.js';
import { OutboxDispatcher } from './outbox-dispatcher.js';
import { createWorkerConsumerIfSupported, type ReviewJobHandlers } from './review.processor.js';

/**
 * Capability-aware worker handler registry.
 * Milestone 6 registers all three handlers (`PR_REVIEW`, `BRANCH_PUSH`, `BRANCH_PUSH_CONTINUE`),
 * wiring the end-to-end dual-SHA review orchestrator, Tier-1 static analysis, standalone Gemini
 * AI engine, and `COMMENT`-only GitHub review publisher with 4-factor reconciliation.
 */
async function startWorker(): Promise<void> {
  const config = loadEnvConfig();
  const logger = createLogger({
    level: config.logLevel,
    service: 'worker',
    nodeEnv: config.nodeEnv,
  });

  const workerId = `worker-${hostname()}-${String(process.pid)}-${randomUUID().slice(0, 8)}`;

  const prisma = createPrismaClient({
    databaseUrl: config.database.url,
    sslCa: config.database.sslCa,
    sslCaFile: config.database.sslCaFile,
    logger,
    isProduction: config.isProduction,
  });

  // Fail fast when Redis is unreachable so OutboxDispatcher records retries in MySQL immediately.
  const redisQueue = createRedisConnection({
    redisUrl: config.redis.url,
    isProduction: config.isProduction,
    sslCa: config.redis.sslCa,
    connectTimeoutMs: config.redis.connectTimeoutMs,
    role: 'worker-queue',
    logger,
    maxRetriesPerRequest: 1,
    enableOfflineQueue: false,
  });

  const reviewQueue = createReviewQueue({
    connection: redisQueue,
    attempts: config.outbox.maxAttempts,
  });

  reviewQueue.on('error', (err) => {
    const sanitized = sanitizeErrorForPersistence(err, 200);
    logger.warn(
      { errorCode: sanitized.code, message: sanitized.message },
      'Worker BullMQ queue producer error',
    );
  });

  try {
    await prisma.$connect();
    logger.info('Worker MySQL connection established');
  } catch (err) {
    const sanitized = sanitizeErrorForPersistence(err, 200);
    logger.warn(
      { errorCode: sanitized.code, message: sanitized.message },
      'Initial Worker MySQL connection failed; Outbox Dispatcher will retry on poll loop',
    );
  }

  try {
    await redisQueue.connect();
    logger.info('Worker Redis queue producer connection established');
  } catch (err) {
    const sanitized = sanitizeErrorForPersistence(err, 200);
    logger.warn(
      { errorCode: sanitized.code, message: sanitized.message },
      'Initial Worker Redis connection failed; Outbox Dispatcher continues polling MySQL independently',
    );
  }

  const outboxRepo = new OutboxRepository();
  const branchPushRepo = new BranchPushRepository();
  const reviewRunRepo = new ReviewRunRepository();

  let cachedGitHubFactory: GitHubClientFactory | null = null;
  const getGitHubClientFactory = (): GitHubClientFactory => {
    if (!cachedGitHubFactory) {
      cachedGitHubFactory = createGitHubClientFactory({
        appId: config.github.appId,
        privateKey: config.github.privateKey,
        baseUrl: config.github.apiBaseUrl,
        isProduction: config.isProduction,
        requestTimeoutMs: config.budgets.githubApiTimeoutMs,
        logger,
      });
    }
    return cachedGitHubFactory;
  };

  const prFetcher = createPrFetcher({
    clientFactory: {
      executeWithTokenRecovery: (installationId, op) =>
        getGitHubClientFactory().executeWithTokenRecovery(installationId, op),
    },
    maxChangedFilesManifest: config.budgets.maxChangedFilesManifest,
    logger,
  });

  const installationLimiter = createInstallationLimiter({
    redis: redisQueue,
    maxConcurrentPerInstallation: config.worker.maxConcurrentReviewsPerInstallation,
    defaultLeaseTtlMs: Math.min(config.worker.reviewLeaseTtlMs, 60_000),
    logger,
  });

  const branchPushHandler = new BranchPushHandler({
    prisma,
    branchPushRepo,
    outboxRepo,
    reviewRunRepo,
    prFetcher,
    installationLimiter,
    workerId,
    checkpointLeaseTtlMs: Math.min(config.worker.reviewLeaseTtlMs, 60_000),
    pageSize: config.branchPush.pageSize,
    maxPagesPerJob: config.branchPush.maxPagesPerJob,
    maxReconciliationPasses: config.branchPush.maxReconciliationPasses,
    reviewDraftPrs: config.budgets.reviewDraftPrs,
    logger,
  });

  const aiProvider =
    config.ai.enabled && config.ai.apiKey && config.ai.model
      ? new GeminiReviewProvider({
          apiKey: config.ai.apiKey,
          defaultTimeoutMs: config.ai.timeoutMs,
        })
      : undefined;

  const aiAvailabilityService = new GeminiAvailabilityService({
    enabled: config.ai.enabled,
    model: config.ai.model,
    ...(aiProvider !== undefined ? { provider: aiProvider } : {}),
    timeoutMs: config.ai.timeoutMs,
    logger,
    onStateChange: (state) => {
      void publishAiHealthSnapshot(redisQueue, state, {
        ttlSeconds: DEFAULT_AI_HEALTH_SNAPSHOT_TTL_SECONDS,
        logger,
      });
    },
  });

  // Publish initial sanitized AI health snapshot and start non-blocking model availability probe if enabled.
  void publishAiHealthSnapshot(redisQueue, aiAvailabilityService.getHealthState(), {
    ttlSeconds: DEFAULT_AI_HEALTH_SNAPSHOT_TTL_SECONDS,
    logger,
  });
  if (config.ai.enabled) {
    void aiAvailabilityService.startBackgroundProbe();
  }

  const aiHealthRefreshTimer = setInterval(
    () => {
      void publishAiHealthSnapshot(redisQueue, aiAvailabilityService.getHealthState(), {
        ttlSeconds: DEFAULT_AI_HEALTH_SNAPSHOT_TTL_SECONDS,
        logger,
      });
    },
    Math.floor((DEFAULT_AI_HEALTH_SNAPSHOT_TTL_SECONDS * 1000) / 2),
  );
  aiHealthRefreshTimer.unref();

  const prContextFetcher = createPrContextFetcher({
    clientFactory: {
      executeWithTokenRecovery: (installationId, op) =>
        getGitHubClientFactory().executeWithTokenRecovery(installationId, op),
    },
    maxFileContextBytes: config.budgets.maxFileContextBytes,
    logger,
  });

  const reviewPublisher = createReviewPublisher({
    clientFactory: {
      executeWithTokenRecovery: (installationId, op) =>
        getGitHubClientFactory().executeWithTokenRecovery(installationId, op),
      getAppJwt: () => getGitHubClientFactory().getAppJwt(),
    },
    baseUrl: config.github.apiBaseUrl,
    requestTimeoutMs: config.budgets.githubApiTimeoutMs,
    logger,
  });

  const aiReviewEngine = new AiReviewEngine({
    config: {
      enabled: config.ai.enabled,
      allowPrivateRepos: config.ai.allowPrivateRepos,
      authorizedInstallations: config.ai.authorizedInstallations,
      billingTierAssertion: config.ai.billingTierAssertion,
      apiKeyPresent: Boolean(config.ai.apiKey),
      model: config.ai.model,
      modelContextWindowTokens: config.ai.modelContextWindowTokens,
      timeoutMs: config.ai.timeoutMs,
      maxOutputTokens: config.ai.maxOutputTokens,
      maxAiInputChars: config.budgets.maxAiInputChars,
      maxTotalAiInputTokens: config.budgets.maxTotalAiInputTokens,
    },
    availabilityService: aiAvailabilityService,
    logger,
  });

  const reviewOrchestrator = new ReviewOrchestrator({
    prisma,
    reviewRunRepo,
    prFetcher,
    prContextFetcher,
    aiReviewEngine,
    reviewPublisher,
    installationLimiter,
    workerId,
    leaseTtlMs: config.worker.reviewLeaseTtlMs,
    budgets: {
      maxChangedFilesManifest: config.budgets.maxChangedFilesManifest,
      maxFilesAnalyzed: config.budgets.maxFilesAnalyzed,
      maxPatchBytes: config.budgets.maxPatchBytes,
      maxFileContextBytes: config.budgets.maxFileContextBytes,
      maxTotalReviewBytes: config.budgets.maxTotalReviewBytes,
      maxTotalAiInputTokens: config.budgets.maxTotalAiInputTokens,
      maxInlineCommentsPerReview: config.budgets.maxInlineCommentsPerReview,
      reviewDraftPrs: config.budgets.reviewDraftPrs,
    },
    logger,
  });

  const deployedHandlers: ReviewJobHandlers = {
    PR_REVIEW: async (payload, context) => {
      await reviewOrchestrator.handle(payload, context);
    },
    BRANCH_PUSH: async (payload, context) => {
      await branchPushHandler.handle(payload, context);
    },
    BRANCH_PUSH_CONTINUE: async (payload, context) => {
      await branchPushHandler.handle(payload, context);
    },
  };

  const outboxDispatcher = new OutboxDispatcher({
    workerId,
    prisma,
    outboxRepo,
    supportedEventTypes: SUPPORTED_EVENT_TYPES,
    enqueueJob: async (eventType, payload, jobId) => {
      await reviewQueue.add(eventType, payload, { jobId });
    },
    pollIntervalMs: config.outbox.pollIntervalMs,
    batchSize: config.outbox.batchSize,
    leaseTtlMs: config.outbox.leaseTtlMs,
    maxAttempts: config.outbox.maxAttempts,
    enqueueTimeoutMs: Math.min(config.redis.connectTimeoutMs, 3000),
    logger,
  });

  // Start Outbox Dispatcher and Branch-Push Recovery Scheduler independently of Redis readiness.
  outboxDispatcher.start();

  const branchPushRecovery = new BranchPushRecoveryScheduler({
    workerId,
    prisma,
    branchPushRepo,
    supportedEventTypes: SUPPORTED_EVENT_TYPES,
    pollIntervalMs: Math.max(config.outbox.pollIntervalMs * 5, 10_000),
    staleAfterMs: Math.max(config.worker.reviewMaxProcessingMs, 60_000),
    batchSize: config.outbox.batchSize,
    logger,
  });
  branchPushRecovery.start();

  // Start BullMQ Worker consumer for all registered & enabled handlers with real runtime readiness tracking.
  const consumerHealth = new ConsumerHealthTracker({
    required: SUPPORTED_EVENT_TYPES.length > 0,
    hasBlockingConnection: true,
  });

  const consumerStartup = createWorkerConsumerIfSupported({
    queueName: REVIEW_QUEUE_NAME,
    handlers: deployedHandlers,
    supportedEventTypes: SUPPORTED_EVENT_TYPES,
    maxProcessingMs: config.worker.reviewMaxProcessingMs,
    logger,
    consumerFactory: ({ queueName, processor }) => {
      const consumerRedis = createRedisConnection({
        redisUrl: config.redis.url,
        isProduction: config.isProduction,
        sslCa: config.redis.sslCa,
        connectTimeoutMs: config.redis.connectTimeoutMs,
        role: 'worker-blocking',
        logger,
        maxRetriesPerRequest: null,
      });

      const bullWorker = new Worker(queueName, async (job) => processor(job), {
        connection: consumerRedis,
        concurrency: config.worker.concurrency,
        lockDuration: config.worker.bullmqLockDurationMs,
        settings: {
          backoffStrategy: buildReviewBackoffStrategy(),
        },
      });

      consumerHealth.attachMainRedisEvents(consumerRedis);
      consumerHealth.attachWorkerEvents(bullWorker);
      // Monitor BullMQ's public processing-loop state (`bullmq@6.7.12` Worker.isRunning/isPaused).
      consumerHealth.attachLoopProbe({
        isRunning: () => bullWorker.isRunning(),
        isPaused: () => bullWorker.isPaused(),
      });
      // Observe BullMQ's public blocking connection (bullmq@6.7.12 RedisQueueBackend.blockingConnection).
      const backend = bullWorker.getBackend();
      if (backend.blockingConnection) {
        consumerHealth.attachBlockingRedisEvents(backend.blockingConnection);
      }

      attachWorkerTelemetry(bullWorker, queueName, logger);

      let closed = false;
      const closeResources = async (force = false): Promise<void> => {
        if (closed) {
          return;
        }
        closed = true;
        try {
          await bullWorker.close(force);
        } catch (err) {
          const sanitized = sanitizeErrorForPersistence(err, 200);
          logger.warn(
            { errorCode: sanitized.code, message: sanitized.message },
            'Error closing BullMQ Worker consumer',
          );
        }
        await closeRedisConnection(consumerRedis, logger);
      };

      return {
        waitUntilReady: async (timeoutMs: number): Promise<boolean> => {
          const ready = await consumerHealth.waitForInitialReady(
            () => bullWorker.waitUntilReady(),
            timeoutMs,
            { logger },
          );
          if (!ready) {
            logger.warn(
              {
                workerId,
                queue: queueName,
                consumerStatus: consumerHealth.getState().status,
                errorCode: consumerHealth.getState().errorCode,
              },
              'BullMQ consumer failed initial readiness check; cleaning up consumer and Redis connection',
            );
            await closeResources(true);
            consumerHealth.markClosed();
          }
          return ready;
        },
        close: async () => {
          consumerHealth.beginShutdown();
          await closeResources(false);
          consumerHealth.markClosed();
        },
      };
    },
  });

  const workerHeartbeat = new WorkerHeartbeatLoop({
    workerId,
    redis: redisQueue,
    checkMysql: () => checkDatabaseHealth(prisma, config.database.healthcheckTimeoutMs, logger),
    isOutboxDispatcherRunning: () => outboxDispatcher.isRunning(),
    getOutboxDispatcherHealth: () => outboxDispatcher.getHealthState(),
    isConsumerStarted: () => consumerStartup.started,
    getConsumerHealth: () => consumerHealth.getState(),
    evaluateConsumerHealth: () => consumerHealth.evaluateRuntimeHealth({ logger }),
    supportedEventTypes: SUPPORTED_EVENT_TYPES,
    onStop: () => {
      consumerHealth.beginShutdown();
    },
    logger,
  });
  workerHeartbeat.start();

  // Establish bounded initial consumer readiness without publishing healthy before ready.
  if (consumerStartup.consumer?.waitUntilReady) {
    const consumerReady = await consumerStartup.consumer.waitUntilReady(
      config.redis.connectTimeoutMs,
    );
    if (consumerReady) {
      void workerHeartbeat.tick();
    }
  }

  logger.info(
    {
      workerId,
      queue: REVIEW_QUEUE_NAME,
      consumerStarted: consumerStartup.started,
      supportedConsumerTypes: consumerStartup.supportedJobTypes,
      deferredUnsupportedTypes: consumerStartup.missingJobTypes,
      bullmqLockDurationMs: config.worker.bullmqLockDurationMs,
      reviewMaxProcessingMs: config.worker.reviewMaxProcessingMs,
    },
    'Worker Outbox Dispatcher active',
  );

  const shutdown = new ShutdownCoordinator({
    timeoutMs: config.shutdownTimeoutMs,
    logger,
  });

  shutdown.registerHook({
    name: 'worker-heartbeat',
    close: () => workerHeartbeat.stop(),
  });
  shutdown.registerHook({
    name: 'ai-health-refresh',
    close: () => {
      clearInterval(aiHealthRefreshTimer);
      return Promise.resolve();
    },
  });
  shutdown.registerHook({
    name: 'branch-push-recovery',
    close: () => branchPushRecovery.stop(),
  });
  shutdown.registerHook({
    name: 'outbox-dispatcher',
    close: () => outboxDispatcher.stop(),
  });
  if (consumerStartup.consumer) {
    const activeConsumer = consumerStartup.consumer;
    shutdown.registerHook({
      name: 'worker-consumer',
      close: () => activeConsumer.close(),
    });
  }
  shutdown.registerHook({
    name: 'review-queue',
    close: () => reviewQueue.close(),
  });
  shutdown.registerHook({
    name: 'redis-queue',
    close: () => closeRedisConnection(redisQueue, logger),
  });
  shutdown.registerHook({
    name: 'prisma',
    close: () => disconnectPrisma(prisma, logger),
  });

  shutdown.attachSignalHandlers();
}

void startWorker().catch((err: unknown) => {
  const sanitized = sanitizeErrorForPersistence(err, 300);
  process.stderr.write(`Fatal Worker startup failure [${sanitized.code}]: ${sanitized.message}\n`);
  process.exit(1);
});
