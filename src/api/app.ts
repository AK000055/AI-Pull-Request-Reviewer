import express, { type Express } from 'express';
import type { Logger } from 'pino';
import type { AppConfig } from '../config/env.js';
import type {
  AiHealthState,
  DependencyCheckResult,
  OutboxMonitoringMetrics,
  WorkerHealthState,
} from '../types/review.types.js';
import {
  createErrorHandlerMiddleware,
  notFoundHandler,
} from './middleware/error-handler.middleware.js';
import { createRequestLoggerMiddleware } from './middleware/request-logger.middleware.js';
import { securityHeadersMiddleware } from './middleware/security-headers.middleware.js';
import { createHealthRouter } from './routes/health.routes.js';
import { createWebhookRouter, type WebhookRouterDependencies } from './routes/webhook.routes.js';

export interface CreateAppDependencies {
  config: AppConfig;
  logger: Logger;
  checkMysql: () => Promise<DependencyCheckResult>;
  checkRedis: () => Promise<DependencyCheckResult>;
  getOutboxMetrics?: () => Promise<OutboxMonitoringMetrics>;
  getAiHealth?: () => AiHealthState | Promise<AiHealthState>;
  getWorkerHealth?: () => WorkerHealthState | Promise<WorkerHealthState>;
  requireWorker?: boolean;
  webhook?: WebhookRouterDependencies;
}

/**
 * Constructs the Express application without binding a port so HTTP routes
 * and middleware can be tested cleanly in isolation.
 */
export function createApp(deps: CreateAppDependencies): Express {
  const app = express();
  app.disable('x-powered-by');
  // Do not enable `trust proxy` or read forwarded protocol headers unless explicitly configured.
  app.set('trust proxy', false);
  app.use(securityHeadersMiddleware);

  app.use(createRequestLoggerMiddleware(deps.logger));

  // Mount POST /webhooks/github BEFORE global express.json() so HMAC-SHA256 verification
  // always inspects exact unmodified raw Buffer bytes.
  if (deps.webhook) {
    app.use('/webhooks', createWebhookRouter({ logger: deps.logger, ...deps.webhook }));
  }

  app.use(express.json({ limit: deps.config.api.webhookMaxBodyBytes }));

  app.use(
    '/health',
    createHealthRouter({
      serviceName: 'api',
      checkMysql: deps.checkMysql,
      checkRedis: deps.checkRedis,
      ...(deps.getOutboxMetrics ? { getOutboxMetrics: deps.getOutboxMetrics } : {}),
      ...(deps.getAiHealth ? { getAiHealth: deps.getAiHealth } : {}),
      ...(deps.getWorkerHealth ? { getWorkerHealth: deps.getWorkerHealth } : {}),
      ...(deps.requireWorker !== undefined ? { requireWorker: deps.requireWorker } : {}),
    }),
  );

  app.use(notFoundHandler);
  app.use(createErrorHandlerMiddleware(deps.logger, deps.config.isProduction));

  return app;
}
