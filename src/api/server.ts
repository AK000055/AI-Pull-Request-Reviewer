import type { Server } from 'node:http';
import { loadEnvConfig } from '../config/env.js';
import { SUPPORTED_EVENT_TYPES } from '../config/supported-events.js';
import { checkDatabaseHealth, createPrismaClient, disconnectPrisma } from '../database/prisma.js';
import { BranchPushRepository } from '../database/repositories/branch-push.repository.js';
import { OutboxRepository } from '../database/repositories/outbox.repository.js';
import { WebhookDeliveryRepository } from '../database/repositories/webhook-delivery.repository.js';
import { InstallationRepository } from '../modules/github/installation.repository.js';
import { WebhookAcceptanceService } from '../modules/github/webhook-acceptance.service.js';
import { readAiHealthSnapshot } from '../queue/ai-health-store.js';
import { checkRedisHealth, closeRedisConnection, createRedisConnection } from '../queue/redis.js';
import { createReviewQueue } from '../queue/review-queue.js';
import { readWorkerHealthSnapshot } from '../queue/worker-health-store.js';
import { ShutdownCoordinator } from '../services/shutdown.service.js';
import { sanitizeErrorForPersistence } from '../utils/error-sanitizer.js';
import { createLogger } from '../utils/logger.js';
import { createApp } from './app.js';

async function closeHttpServer(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.close((err) => {
      if (err) {
        reject(err);
        return;
      }
      resolve();
    });
    server.closeIdleConnections();
  });
}

async function startApiServer(): Promise<void> {
  const config = loadEnvConfig();
  const logger = createLogger({
    level: config.logLevel,
    service: 'api',
    nodeEnv: config.nodeEnv,
  });

  const prisma = createPrismaClient({
    databaseUrl: config.database.url,
    sslCa: config.database.sslCa,
    sslCaFile: config.database.sslCaFile,
    logger,
    isProduction: config.isProduction,
  });

  const redisHealth = createRedisConnection({
    redisUrl: config.redis.url,
    isProduction: config.isProduction,
    sslCa: config.redis.sslCa,
    connectTimeoutMs: config.redis.connectTimeoutMs,
    role: 'api-health',
    logger,
    maxRetriesPerRequest: 1,
    commandTimeoutMs: config.redis.healthcheckTimeoutMs,
  });

  // Fail fast on fast-path webhook enqueues so Redis outages fall back immediately to outbox recovery.
  const redisQueue = createRedisConnection({
    redisUrl: config.redis.url,
    isProduction: config.isProduction,
    sslCa: config.redis.sslCa,
    connectTimeoutMs: config.redis.connectTimeoutMs,
    role: 'api-queue',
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
      'API fast-path BullMQ queue error',
    );
  });

  try {
    await prisma.$connect();
    logger.info('MySQL connection established');
  } catch (err) {
    const sanitized = sanitizeErrorForPersistence(err, 200);
    logger.warn(
      { errorCode: sanitized.code, message: sanitized.message },
      'Initial MySQL connection failed; readiness probe will report not_ready until reachable',
    );
  }

  for (const [label, conn] of [
    ['api-health', redisHealth],
    ['api-queue', redisQueue],
  ] as const) {
    try {
      await conn.connect();
      logger.info({ role: label }, 'Redis connection established');
    } catch (err) {
      const sanitized = sanitizeErrorForPersistence(err, 200);
      logger.warn(
        { role: label, errorCode: sanitized.code, message: sanitized.message },
        'Initial Redis connection failed; continuing with resilient degradation',
      );
    }
  }

  const installationRepo = new InstallationRepository();
  const deliveryRepo = new WebhookDeliveryRepository();
  const branchPushRepo = new BranchPushRepository();
  const outboxRepo = new OutboxRepository();

  const acceptanceService = new WebhookAcceptanceService({
    prisma,
    installationRepo,
    deliveryRepo,
    branchPushRepo,
    outboxRepo,
    maxOutboxPending: config.outbox.maxPending,
    fastPathTimeoutMs: Math.min(config.redis.connectTimeoutMs, 1500),
    supportedEventTypes: SUPPORTED_EVENT_TYPES,
    enqueueJob: async (eventType, payload, jobId) => {
      await reviewQueue.add(eventType, payload, { jobId });
    },
    logger,
  });

  const app = createApp({
    config,
    logger,
    checkMysql: () => checkDatabaseHealth(prisma, config.database.healthcheckTimeoutMs, logger),
    checkRedis: () => checkRedisHealth(redisHealth, config.redis.healthcheckTimeoutMs, logger),
    getOutboxMetrics: () => outboxRepo.getMetrics(prisma, new Date(), SUPPORTED_EVENT_TYPES),
    getAiHealth: () => readAiHealthSnapshot(redisHealth, config.ai),
    getWorkerHealth: () => readWorkerHealthSnapshot(redisHealth),
    requireWorker: true,
    webhook: {
      webhookSecret: config.github.webhookSecret,
      maxBodyBytes: config.api.webhookMaxBodyBytes,
      maxInflightBytes: config.api.webhookMaxInflightBytes,
      maxConcurrentRequests: config.api.maxConcurrentWebhookRequests,
      reviewDraftPrs: config.budgets.reviewDraftPrs,
      acceptanceService,
    },
  });

  const server = app.listen(config.api.port, config.api.host, () => {
    logger.info(
      { host: config.api.host, port: config.api.port },
      'API server listening for connections',
    );
  });
  server.requestTimeout = 30_000;
  server.headersTimeout = 10_000;

  const shutdown = new ShutdownCoordinator({
    timeoutMs: config.shutdownTimeoutMs,
    logger,
  });

  shutdown.registerHook({
    name: 'http-server',
    close: () => closeHttpServer(server),
  });
  shutdown.registerHook({
    name: 'review-queue',
    close: () => reviewQueue.close(),
  });
  shutdown.registerHook({
    name: 'redis-queue',
    close: () => closeRedisConnection(redisQueue, logger),
  });
  shutdown.registerHook({
    name: 'redis-health',
    close: () => closeRedisConnection(redisHealth, logger),
  });
  shutdown.registerHook({
    name: 'prisma',
    close: () => disconnectPrisma(prisma, logger),
  });

  shutdown.attachSignalHandlers();
}

void startApiServer().catch((err: unknown) => {
  const sanitized = sanitizeErrorForPersistence(err, 300);
  process.stderr.write(`Fatal API startup failure [${sanitized.code}]: ${sanitized.message}\n`);
  process.exit(1);
});
