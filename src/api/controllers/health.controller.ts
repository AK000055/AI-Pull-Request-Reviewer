import type { RequestHandler } from 'express';
import type {
  AiHealthState,
  DependencyCheckResult,
  OutboxMonitoringMetrics,
  WorkerDependencyCheckResult,
  WorkerHealthState,
} from '../../types/review.types.js';
import { createSingleFlight } from '../../utils/health-probe.js';

export interface HealthControllerDependencies {
  serviceName: 'api';
  startedAtMs?: number;
  checkMysql: () => Promise<DependencyCheckResult>;
  checkRedis: () => Promise<DependencyCheckResult>;
  getOutboxMetrics?: () => Promise<OutboxMonitoringMetrics>;
  getAiHealth?: () => AiHealthState | Promise<AiHealthState>;
  getWorkerHealth?: () => WorkerHealthState | Promise<WorkerHealthState>;
  /**
   * When true (default whenever `getWorkerHealth` is wired), `GET /health/ready` returns 503
   * if the Worker heartbeat is missing, stale, degraded, or unreadable — even when AI is disabled.
   */
  requireWorker?: boolean;
}

/**
 * Milestone 1 AI availability reporter.
 * Never reports 'healthy' solely because AI_REVIEW_ENABLED=true; actual runtime probe state
 * from GeminiAvailabilityService will be wired during the Gemini integration milestone.
 */
export function buildBaselineAiHealthState(aiConfig: {
  enabled: boolean;
  model: string | undefined;
}): AiHealthState {
  if (!aiConfig.enabled) {
    return {
      enabled: false,
      status: 'disabled',
      model: aiConfig.model ?? null,
      circuitState: 'DISABLED',
      lastVerifiedAt: null,
      nextRetryAt: null,
      lastErrorCode: null,
    };
  }

  return {
    enabled: true,
    status: 'degraded',
    model: aiConfig.model ?? null,
    circuitState: 'UNINITIALIZED',
    lastVerifiedAt: null,
    nextRetryAt: null,
    lastErrorCode: 'AI_PROVIDER_NOT_INITIALIZED',
  };
}

export function createHealthController(deps: HealthControllerDependencies): {
  live: RequestHandler;
  ready: RequestHandler;
} {
  const startedAt = deps.startedAtMs ?? Date.now();
  const checkMysqlSingleFlight = createSingleFlight(deps.checkMysql);
  const checkRedisSingleFlight = createSingleFlight(deps.checkRedis);

  const live: RequestHandler = (_req, res) => {
    const uptimeSeconds = Number(((Date.now() - startedAt) / 1000).toFixed(2));
    res.status(200).json({
      status: 'ok',
      service: deps.serviceName,
      uptimeSeconds,
      timestamp: new Date().toISOString(),
    });
  };

  const ready: RequestHandler = async (_req, res) => {
    const [mysql, redis, outbox, resolvedAiHealth, resolvedWorkerHealth] = await Promise.all([
      checkMysqlSingleFlight(),
      checkRedisSingleFlight(),
      deps.getOutboxMetrics ? deps.getOutboxMetrics().catch(() => null) : Promise.resolve(null),
      deps.getAiHealth
        ? Promise.resolve()
            .then(() => deps.getAiHealth?.())
            .catch(() => undefined)
        : Promise.resolve(undefined),
      deps.getWorkerHealth
        ? Promise.resolve()
            .then(() => deps.getWorkerHealth?.())
            .catch((): WorkerHealthState => ({
              status: 'unknown',
              workerId: null,
              outboxDispatcherRunning: false,
              consumerStarted: false,
              mysqlUp: false,
              supportedEventTypes: [],
              updatedAt: null,
              ageMs: null,
              errorCode: 'WORKER_HEARTBEAT_READ_ERROR',
            }))
        : Promise.resolve(undefined),
    ]);

    const requireWorker = deps.requireWorker ?? deps.getWorkerHealth !== undefined;
    const workerCheck: WorkerDependencyCheckResult | undefined =
      resolvedWorkerHealth !== undefined
        ? {
            status: resolvedWorkerHealth.status === 'healthy' ? 'up' : 'down',
            health: resolvedWorkerHealth.status,
            ageMs: resolvedWorkerHealth.ageMs,
            ...(resolvedWorkerHealth.errorCode !== null
              ? { errorCode: resolvedWorkerHealth.errorCode }
              : {}),
          }
        : undefined;

    const isWorkerOk = !requireWorker || resolvedWorkerHealth?.status === 'healthy';
    const isReady = mysql.status === 'up' && redis.status === 'up' && isWorkerOk;
    const aiHealth = resolvedAiHealth;

    res.status(isReady ? 200 : 503).json({
      status: isReady ? 'ready' : 'not_ready',
      service: deps.serviceName,
      checks: {
        mysql,
        redis,
        ...(workerCheck !== undefined ? { worker: workerCheck } : {}),
      },
      ...(outbox !== null ? { outbox } : {}),
      ...(resolvedWorkerHealth !== undefined ? { worker: resolvedWorkerHealth } : {}),
      ...(aiHealth !== undefined ? { ai: aiHealth } : {}),
      timestamp: new Date().toISOString(),
    });
  };

  return { live, ready };
}
