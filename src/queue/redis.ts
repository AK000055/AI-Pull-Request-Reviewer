import { isIP } from 'node:net';
import { Redis } from 'ioredis';
import type { Logger } from 'pino';
import type { DependencyCheckResult } from '../types/review.types.js';
import { AppError, ConfigurationError } from '../utils/errors.js';
import { sanitizeErrorForPersistence } from '../utils/error-sanitizer.js';
import { runCoalescedHealthProbe } from '../utils/health-probe.js';
import {
  loadRedisSslCaBundle,
  validateRedisSslCaPem,
  validateRedisUrl,
} from '../utils/redis-url.js';

export interface CreateRedisOptions {
  redisUrl: string;
  connectTimeoutMs: number;
  role: 'api-queue' | 'api-health' | 'worker-queue' | 'worker-blocking';
  logger: Logger;
  isProduction?: boolean;
  sslCa?: string | undefined;
  sslCaFile?: string | undefined;
  tls?: { rejectUnauthorized?: boolean };
  maxRetriesPerRequest?: number | null;
  maxReconnectAttempts?: number;
  commandTimeoutMs?: number;
  enableOfflineQueue?: boolean;
}

export interface RedisPingable {
  ping: () => Promise<string>;
}

export interface RedisClosable {
  status?: string;
  quit: () => Promise<string>;
  disconnect: () => void;
}

const DEFAULT_REDIS_QUIT_TIMEOUT_MS = 2000;

/**
 * Creates a configured ioredis client with explicit connect timeouts and safe sanitized logging.
 * Uses lazyConnect so callers control connection timing explicitly.
 *
 * When `sslCa` or `sslCaFile` is provided, it requires a `rediss://` URL and passes the bundle as
 * the Node.js TLS `ca` option — which REPLACES (rather than appends to) Node's default trusted CA
 * list strictly for that Redis client, leaving process-wide TLS trust unchanged.
 */
export function createRedisConnection(options: CreateRedisOptions): Redis {
  if (options.tls?.rejectUnauthorized === false) {
    throw new ConfigurationError(
      'Redis TLS certificate verification cannot be disabled (rejectUnauthorized: false)',
    );
  }

  const urlCheck = validateRedisUrl(options.redisUrl, {
    isProduction: options.isProduction ?? false,
  });
  if (!urlCheck.ok) {
    throw new ConfigurationError(urlCheck.message);
  }

  if (options.sslCa !== undefined && options.sslCaFile !== undefined) {
    throw new ConfigurationError('Specify either sslCa or sslCaFile for Redis TLS, not both');
  }

  if ((options.sslCa !== undefined || options.sslCaFile !== undefined) && !urlCheck.usesTls) {
    throw new ConfigurationError('REDIS_SSL_CA_FILE requires a rediss:// (TLS) REDIS_URL');
  }

  let caPem: string | undefined;
  if (options.sslCa !== undefined) {
    caPem = validateRedisSslCaPem(options.sslCa);
  } else if (options.sslCaFile !== undefined) {
    caPem = loadRedisSslCaBundle(options.sslCaFile);
  }

  const bareHost = urlCheck.hostname.replace(/^\[|\]$/g, '');
  const tlsConfig = urlCheck.usesTls
    ? {
        rejectUnauthorized: true,
        ...(isIP(bareHost) === 0 ? { servername: bareHost } : {}),
        ...(caPem !== undefined ? { ca: caPem } : {}),
      }
    : undefined;

  const client = new Redis(options.redisUrl, {
    lazyConnect: true,
    connectTimeout: options.connectTimeoutMs,
    maxRetriesPerRequest: options.maxRetriesPerRequest ?? null,
    enableReadyCheck: true,
    connectionName: `ai-pr-reviewer:${options.role}`,
    ...(tlsConfig !== undefined ? { tls: tlsConfig } : {}),
    ...(options.commandTimeoutMs !== undefined ? { commandTimeout: options.commandTimeoutMs } : {}),
    ...(options.enableOfflineQueue !== undefined
      ? { enableOfflineQueue: options.enableOfflineQueue }
      : {}),
    retryStrategy(times: number) {
      if (options.maxReconnectAttempts !== undefined && times > options.maxReconnectAttempts) {
        return null;
      }
      return Math.min(times * 250, 5000);
    },
  });

  client.on('error', (err: unknown) => {
    const sanitized = sanitizeErrorForPersistence(err, 200);
    options.logger.warn(
      { role: options.role, errorCode: sanitized.code, message: sanitized.message },
      'Redis client error',
    );
  });

  client.on('ready', () => {
    options.logger.info({ role: options.role }, 'Redis client ready');
  });

  return client;
}

const inFlightRedisProbes = new WeakMap<RedisPingable, Promise<DependencyCheckResult>>();

/**
 * Probes Redis readiness using PING bounded by an explicit timeout and coalesced per client.
 * Configure commandTimeoutMs on dedicated 'api-health' clients so ioredis also times out stalled
 * commands at the driver layer (note: ioredis ping() does not accept an AbortSignal).
 */
export function checkRedisHealth(
  redis: RedisPingable,
  timeoutMs: number,
  logger: Logger,
): Promise<DependencyCheckResult> {
  const boundedTimeoutMs = Math.max(1, Math.trunc(timeoutMs));

  return runCoalescedHealthProbe({
    inFlightByClient: inFlightRedisProbes,
    client: redis,
    timeoutMs: boundedTimeoutMs,
    timeoutMessage: `Redis healthcheck timed out after ${String(boundedTimeoutMs)}ms`,
    logMessage: 'Redis healthcheck failed',
    logLevel: 'warn',
    logger,
    execute: async () => {
      const response = await redis.ping();
      if (response !== 'PONG') {
        throw new AppError('Unexpected Redis PING response', {
          statusCode: 503,
          code: 'UNEXPECTED_REDIS_PING',
          isRetryable: true,
        });
      }
    },
  });
}

/**
 * Cleanly closes a Redis client without hanging on offline queues when disconnected.
 */
export async function closeRedisConnection(
  redis: RedisClosable,
  logger: Logger,
  quitTimeoutMs = DEFAULT_REDIS_QUIT_TIMEOUT_MS,
): Promise<void> {
  if (redis.status === 'end') {
    return;
  }

  // When ioredis is not in 'ready' state, quit() waits in the offline queue until reconnect.
  if (redis.status !== undefined && redis.status !== 'ready') {
    redis.disconnect();
    return;
  }

  let timerId: NodeJS.Timeout | undefined;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timerId = setTimeout(() => {
      reject(new Error(`Redis quit() timed out after ${String(quitTimeoutMs)}ms`));
    }, quitTimeoutMs);
    timerId.unref();
  });

  try {
    await Promise.race([redis.quit(), timeoutPromise]);
  } catch (err) {
    const sanitized = sanitizeErrorForPersistence(err, 200);
    logger.warn(
      { errorCode: sanitized.code },
      'Redis quit() failed or timed out; forcing disconnect',
    );
    redis.disconnect();
  } finally {
    if (timerId !== undefined) {
      clearTimeout(timerId);
    }
  }
}
