import type { Redis } from 'ioredis';
import type { Logger } from 'pino';
import { z } from 'zod';
import type {
  ConsumerHealthState,
  ConsumerHealthStatus,
  DependencyCheckResult,
  OutboxDispatcherHealthState,
  OutboxDispatcherHealthStatus,
  OutboxEventTypeName,
  WorkerHealthState,
} from '../types/review.types.js';
import { sanitizeErrorForPersistence } from '../utils/error-sanitizer.js';

export const WORKER_HEARTBEAT_REDIS_KEY = 'ai_pr_reviewer:worker_health:v1';
export const DEFAULT_WORKER_HEARTBEAT_TTL_SECONDS = 90;
export const DEFAULT_WORKER_HEARTBEAT_INTERVAL_MS = 30_000;
export const DEFAULT_WORKER_HEARTBEAT_MAX_AGE_MS = 90_000;
export const DEFAULT_CONSUMER_LOOP_PROBE_TIMEOUT_MS = 2_000;
const MAX_FUTURE_SKEW_MS = 30_000;

const CONSUMER_STATUS_ENUM = [
  'not_required',
  'constructed',
  'connecting',
  'ready',
  'degraded',
  'reconnecting',
  'closed',
  'stopping',
] as const;

const OUTBOX_STATUS_ENUM = [
  'stopped',
  'starting',
  'healthy',
  'processing',
  'failing',
  'stalled',
  'stopping',
] as const;

const workerHeartbeatPayloadSchema = z.object({
  workerId: z.string().min(1).max(128),
  status: z.enum(['healthy', 'degraded', 'stopping']),
  outboxDispatcherRunning: z.boolean(),
  outboxDispatcherStatus: z.enum(OUTBOX_STATUS_ENUM).nullable().optional(),
  consumerStarted: z.boolean(),
  consumerStatus: z.enum(CONSUMER_STATUS_ENUM).nullable().optional(),
  mysqlUp: z.boolean(),
  supportedEventTypes: z.array(z.enum(['PR_REVIEW', 'BRANCH_PUSH', 'BRANCH_PUSH_CONTINUE'])).max(3),
  errorCode: z.string().max(64).nullable(),
  startedAt: z.string().min(1),
  updatedAt: z.string().min(1),
});

export interface WorkerHeartbeatRedisClient {
  set: (key: string, value: string, expiryMode: 'EX', ttlSeconds: number) => Promise<unknown>;
  get: (key: string) => Promise<string | null>;
}

export interface ConsumerEventSource {
  on(event: string, listener: (...args: unknown[]) => void): unknown;
}

export interface ConsumerLoopProbe {
  isRunning: () => boolean | Promise<boolean>;
  isPaused: () => boolean | Promise<boolean>;
}

export interface ConsumerHealthTrackerOptions {
  required: boolean;
  hasBlockingConnection?: boolean;
  loopProbeTimeoutMs?: number;
  now?: () => number;
}

/**
 * Tracks runtime BullMQ consumer readiness strictly via public BullMQ/ioredis APIs and events.
 * Combines two independent signals before ever reporting `ready`:
 *   1. Redis connection health (main + blocking connections, initial readiness, no error/close).
 *   2. BullMQ processing-loop health (public `worker.isRunning()` / `worker.isPaused()`).
 *
 * Initial state is NEVER healthy (`constructed` when required, `not_required` when no event
 * types are enabled). Ordinary job-processing failures (`failed` event) are NOT treated as
 * connection loss or a stopped processing loop. Shutdown (`stopping`) and closure (`closed`)
 * are irreversible.
 */
export class ConsumerHealthTracker {
  private readonly required: boolean;
  private readonly hasBlockingConnection: boolean;
  private readonly loopProbeTimeoutMs: number;
  private readonly now: () => number;
  private status: ConsumerHealthStatus;
  private mainConnectionReady = false;
  private blockingConnectionReady = false;
  private initialReadinessEstablished = false;
  private sawDisconnectDuringInit = false;
  private mainDegradedByError = false;
  private blockingDegradedByError = false;
  private loopProbe: ConsumerLoopProbe | null = null;
  private loopRunning: boolean | null = null;
  private loopEvaluationFailed = false;
  private loopEvaluationErrorCode: string | null = null;
  private paused = false;
  private stopping = false;
  private closed = false;
  private errorCode: string | null;
  private updatedAtMs: number;

  constructor(options: ConsumerHealthTrackerOptions) {
    this.required = options.required;
    this.hasBlockingConnection = options.hasBlockingConnection ?? false;
    this.loopProbeTimeoutMs = Math.max(
      25,
      Math.trunc(options.loopProbeTimeoutMs ?? DEFAULT_CONSUMER_LOOP_PROBE_TIMEOUT_MS),
    );
    this.now = options.now ?? (() => Date.now());
    this.updatedAtMs = this.now();
    if (!this.required) {
      this.status = 'not_required';
      this.errorCode = null;
    } else {
      this.status = 'constructed';
      this.errorCode = 'CONSUMER_NOT_READY';
    }
  }

  public getState(): ConsumerHealthState {
    return {
      status: this.status,
      mainConnectionReady: this.mainConnectionReady,
      blockingConnectionReady: this.blockingConnectionReady,
      initialReadinessEstablished: this.initialReadinessEstablished,
      loopRunning: this.required ? this.loopRunning : null,
      paused: this.required ? this.paused : null,
      errorCode: this.errorCode,
      updatedAt: new Date(this.updatedAtMs).toISOString(),
    };
  }

  public isHealthy(): boolean {
    return this.status === 'not_required' || this.status === 'ready';
  }

  public attachLoopProbe(probe: ConsumerLoopProbe): void {
    if (!this.required) {
      return;
    }
    this.loopProbe = probe;
  }

  public markConnecting(): void {
    if (!this.required || this.stopping || this.closed || this.status === 'ready') {
      return;
    }
    this.setState('connecting', 'CONSUMER_CONNECTING');
  }

  public markInitialReady(): void {
    if (!this.required || this.stopping || this.closed) {
      return;
    }
    if (this.sawDisconnectDuringInit) {
      return;
    }
    this.mainConnectionReady = true;
    this.blockingConnectionReady = true;
    this.mainDegradedByError = false;
    this.blockingDegradedByError = false;

    if (this.loopProbe !== null) {
      if (this.loopEvaluationFailed) {
        this.setState('degraded', this.loopEvaluationErrorCode ?? 'CONSUMER_LOOP_CHECK_ERROR');
        return;
      }
      if (this.loopRunning === false) {
        this.setState('degraded', 'CONSUMER_LOOP_STOPPED');
        return;
      }
      if (this.loopRunning === null) {
        // Wait for bounded loop probe in waitForInitialReady()/evaluateRuntimeHealth() before marking ready.
        this.setState('connecting', 'CONSUMER_CONNECTING');
        return;
      }
    }

    this.initialReadinessEstablished = true;
    if (this.paused) {
      this.setState('degraded', 'CONSUMER_PAUSED');
      return;
    }
    this.setState('ready', null);
  }

  public markInitialReadinessFailed(code = 'CONSUMER_READINESS_FAILED'): void {
    if (!this.required || this.stopping || this.closed) {
      return;
    }
    this.sawDisconnectDuringInit = true;
    this.mainConnectionReady = false;
    this.blockingConnectionReady = false;
    this.setState('degraded', code.slice(0, 64));
  }

  public beginShutdown(): void {
    if (!this.required || this.closed) {
      return;
    }
    this.stopping = true;
    this.mainConnectionReady = false;
    this.blockingConnectionReady = false;
    this.setState('stopping', 'WORKER_STOPPING');
  }

  public markClosed(): void {
    if (!this.required) {
      return;
    }
    this.closed = true;
    this.mainConnectionReady = false;
    this.blockingConnectionReady = false;
    this.setState('closed', 'CONSUMER_CLOSED');
  }

  /**
   * Attaches listeners to public BullMQ `Worker` events (`bullmq@6.7.12` WorkerListener).
   * Intentionally does NOT subscribe to `failed` (ordinary job errors are not Redis loss).
   */
  public attachWorkerEvents(worker: ConsumerEventSource): void {
    if (!this.required) {
      return;
    }
    worker.on('ready', () => {
      if (this.initialReadinessEstablished) {
        return;
      }
      this.markInitialReady();
    });
    worker.on('ioredis:close', () => {
      this.onMainDisconnected('CONSUMER_REDIS_CLOSED');
    });
    worker.on('closing', () => {
      this.beginShutdown();
    });
    worker.on('closed', () => {
      this.markClosed();
    });
    worker.on('paused', () => {
      if (this.stopping || this.closed) {
        return;
      }
      this.paused = true;
      this.setState('degraded', 'CONSUMER_PAUSED');
    });
    worker.on('resumed', () => {
      if (this.stopping || this.closed) {
        return;
      }
      this.paused = false;
      this.tryRestoreReady();
    });
    worker.on('error', (err) => {
      if (this.stopping || this.closed) {
        return;
      }
      if (isLikelyConnectionError(err)) {
        if (!this.initialReadinessEstablished) {
          this.sawDisconnectDuringInit = true;
        }
        this.mainDegradedByError = true;
        this.mainConnectionReady = false;
        this.setState('degraded', 'CONSUMER_CONNECTION_ERROR');
      }
    });
  }

  /**
   * Attaches listeners to the caller-owned ioredis connection passed to `new Worker(...)`.
   */
  public attachMainRedisEvents(redis: ConsumerEventSource): void {
    if (!this.required) {
      return;
    }
    redis.on('connecting', () => {
      if (this.stopping || this.closed || this.status === 'ready') {
        return;
      }
      this.setState('connecting', 'CONSUMER_CONNECTING');
    });
    redis.on('ready', () => {
      if (this.stopping || this.closed) {
        return;
      }
      this.mainConnectionReady = true;
      this.mainDegradedByError = false;
      if (this.initialReadinessEstablished) {
        this.tryRestoreReady();
      }
    });
    redis.on('reconnecting', () => {
      if (this.stopping || this.closed) {
        return;
      }
      if (!this.initialReadinessEstablished) {
        this.sawDisconnectDuringInit = true;
      }
      this.mainConnectionReady = false;
      this.setState('reconnecting', 'CONSUMER_REDIS_RECONNECTING');
    });
    redis.on('close', () => {
      this.onMainDisconnected('CONSUMER_REDIS_CLOSED');
    });
    redis.on('end', () => {
      if (!this.stopping) {
        this.closed = true;
        this.mainConnectionReady = false;
        this.blockingConnectionReady = false;
        this.setState('closed', 'CONSUMER_REDIS_ENDED');
      }
    });
    redis.on('error', () => {
      if (this.stopping || this.closed) {
        return;
      }
      if (!this.initialReadinessEstablished) {
        this.sawDisconnectDuringInit = true;
      }
      this.mainDegradedByError = true;
      this.mainConnectionReady = false;
      this.setState('degraded', 'CONSUMER_REDIS_ERROR');
    });
  }

  /**
   * Attaches listeners to BullMQ's public `worker.getBackend().blockingConnection` EventEmitter
   * (documented in `RedisQueueBackend` public declarations, `bullmq@6.7.12`).
   */
  public attachBlockingRedisEvents(blocking: ConsumerEventSource): void {
    if (!this.required) {
      return;
    }
    blocking.on('ready', () => {
      if (this.stopping || this.closed) {
        return;
      }
      this.blockingConnectionReady = true;
      this.blockingDegradedByError = false;
      if (this.initialReadinessEstablished) {
        this.tryRestoreReady();
      }
    });
    blocking.on('close', () => {
      if (this.stopping || this.closed) {
        return;
      }
      if (!this.initialReadinessEstablished) {
        this.sawDisconnectDuringInit = true;
      }
      this.blockingConnectionReady = false;
      this.setState('degraded', 'CONSUMER_BLOCKING_REDIS_CLOSED');
    });
    blocking.on('error', () => {
      if (this.stopping || this.closed) {
        return;
      }
      if (!this.initialReadinessEstablished) {
        this.sawDisconnectDuringInit = true;
      }
      this.blockingDegradedByError = true;
      this.blockingConnectionReady = false;
      this.setState('degraded', 'CONSUMER_BLOCKING_REDIS_ERROR');
    });
  }

  /**
   * Bounded startup readiness check wrapping BullMQ's public `worker.waitUntilReady()`
   * plus processing-loop verification when a loop probe is attached.
   */
  public async waitForInitialReady(
    waitUntilReady: () => Promise<void>,
    timeoutMs: number,
    options?: { logger?: Logger },
  ): Promise<boolean> {
    if (!this.required) {
      return true;
    }
    if (this.stopping || this.closed) {
      return false;
    }

    this.markConnecting();
    const boundedTimeoutMs = Math.max(50, Math.trunc(timeoutMs));
    const deadlineMs = Date.now() + boundedTimeoutMs;
    let timer: NodeJS.Timeout | undefined;
    const timeoutError = new Error(
      `Consumer readiness timed out after ${String(boundedTimeoutMs)}ms`,
    );

    try {
      await Promise.race([
        waitUntilReady(),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            reject(timeoutError);
          }, boundedTimeoutMs);
          timer.unref();
        }),
      ]);
      if (this.hasInitBeenInterrupted()) {
        return false;
      }

      if (this.loopProbe !== null) {
        const remainingMs = Math.max(
          25,
          Math.min(this.loopProbeTimeoutMs, deadlineMs - Date.now()),
        );
        const probeResult = await this.runBoundedLoopProbe(
          this.loopProbe,
          remainingMs,
          options?.logger,
        );
        if (this.hasInitBeenInterrupted()) {
          return false;
        }
        if (!probeResult.ok) {
          this.applyLoopProbeFailure(probeResult.errorCode);
          return false;
        }
        this.loopEvaluationFailed = false;
        this.loopEvaluationErrorCode = null;
        this.loopRunning = probeResult.running;
        this.paused = probeResult.paused;
        if (!probeResult.running) {
          this.setState('degraded', 'CONSUMER_LOOP_STOPPED');
          return false;
        }
        if (probeResult.paused) {
          this.setState('degraded', 'CONSUMER_PAUSED');
          return false;
        }
      }

      this.markInitialReady();
      return this.isHealthy();
    } catch (err) {
      this.markInitialReadinessFailed(
        err === timeoutError ? 'CONSUMER_READINESS_TIMEOUT' : 'CONSUMER_READINESS_FAILED',
      );
      return false;
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  }

  /**
   * Periodically verifies the live BullMQ processing loop (`isRunning()` / `isPaused()`)
   * with bounded timeout and combines it with tracked Redis connection health.
   * Fails closed on missing probe, timeout, unexpected exception, stopped loop, or pause.
   */
  public async evaluateRuntimeHealth(options?: {
    timeoutMs?: number;
    logger?: Logger;
  }): Promise<ConsumerHealthState> {
    if (!this.required || this.stopping || this.closed) {
      return this.getState();
    }

    if (this.loopProbe === null) {
      this.applyLoopProbeFailure('CONSUMER_LOOP_PROBE_MISSING');
      return this.getState();
    }

    const probeTimeoutMs = options?.timeoutMs ?? this.loopProbeTimeoutMs;
    const probeResult = await this.runBoundedLoopProbe(
      this.loopProbe,
      probeTimeoutMs,
      options?.logger,
    );

    if (this.isTerminal()) {
      return this.getState();
    }

    if (!probeResult.ok) {
      this.applyLoopProbeFailure(probeResult.errorCode);
      return this.getState();
    }

    this.loopEvaluationFailed = false;
    this.loopEvaluationErrorCode = null;
    this.loopRunning = probeResult.running;
    this.paused = probeResult.paused;

    if (!this.initialReadinessEstablished) {
      if (this.paused) {
        this.setState('degraded', 'CONSUMER_PAUSED');
      } else if (!this.loopRunning) {
        this.setState('degraded', 'CONSUMER_LOOP_STOPPED');
      }
      return this.getState();
    }

    if (!this.areConnectionsHealthy()) {
      return this.getState();
    }

    if (this.paused) {
      this.setState('degraded', 'CONSUMER_PAUSED');
      return this.getState();
    }

    if (!this.loopRunning) {
      this.setState('degraded', 'CONSUMER_LOOP_STOPPED');
      return this.getState();
    }

    this.setState('ready', null);
    return this.getState();
  }

  private applyLoopProbeFailure(
    errorCode:
      'CONSUMER_LOOP_PROBE_MISSING' | 'CONSUMER_LOOP_CHECK_TIMEOUT' | 'CONSUMER_LOOP_CHECK_ERROR',
  ): void {
    this.loopRunning = null;
    this.loopEvaluationFailed = true;
    this.loopEvaluationErrorCode = errorCode;
    this.setState('degraded', errorCode);
  }

  private async runBoundedLoopProbe(
    probe: ConsumerLoopProbe,
    timeoutMs: number,
    logger?: Logger,
  ): Promise<
    | { ok: true; running: boolean; paused: boolean }
    | { ok: false; errorCode: 'CONSUMER_LOOP_CHECK_TIMEOUT' | 'CONSUMER_LOOP_CHECK_ERROR' }
  > {
    const boundedTimeoutMs = Math.max(25, Math.trunc(timeoutMs));
    const timeoutError = new Error(
      `Consumer loop health evaluation timed out after ${String(boundedTimeoutMs)}ms`,
    );
    let timer: NodeJS.Timeout | undefined;

    const probePromise = Promise.all([
      Promise.resolve().then(() => probe.isRunning()),
      Promise.resolve().then(() => probe.isPaused()),
    ]);
    // Avoid unhandledRejection if timeout wins the race and the probe later rejects.
    void probePromise.catch(() => undefined);

    try {
      const [running, paused] = await Promise.race([
        probePromise,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            reject(timeoutError);
          }, boundedTimeoutMs);
          timer.unref();
        }),
      ]);
      if (typeof running !== 'boolean' || typeof paused !== 'boolean') {
        logger?.warn(
          { errorCode: 'CONSUMER_LOOP_CHECK_ERROR' },
          'BullMQ consumer loop health probe returned non-boolean values; failing closed',
        );
        return { ok: false, errorCode: 'CONSUMER_LOOP_CHECK_ERROR' };
      }
      return { ok: true, running, paused };
    } catch (err) {
      const isTimeout = err === timeoutError;
      const errorCode = isTimeout ? 'CONSUMER_LOOP_CHECK_TIMEOUT' : 'CONSUMER_LOOP_CHECK_ERROR';
      const sanitized = sanitizeErrorForPersistence(err, 200);
      logger?.warn(
        {
          errorCode,
          causeCode: sanitized.code,
          message: isTimeout
            ? `Consumer loop health check timed out after ${String(boundedTimeoutMs)}ms`
            : sanitized.message,
        },
        'BullMQ consumer loop health evaluation failed; failing closed',
      );
      return { ok: false, errorCode };
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  }

  private areConnectionsHealthy(): boolean {
    const blockingOk =
      !this.hasBlockingConnection ||
      (this.blockingConnectionReady && !this.blockingDegradedByError);
    return this.mainConnectionReady && !this.mainDegradedByError && blockingOk;
  }

  private isTerminal(): boolean {
    return this.stopping || this.closed;
  }

  private hasInitBeenInterrupted(): boolean {
    return this.stopping || this.closed || this.sawDisconnectDuringInit;
  }

  private onMainDisconnected(code: string): void {
    if (this.stopping || this.closed) {
      return;
    }
    if (!this.initialReadinessEstablished) {
      this.sawDisconnectDuringInit = true;
    }
    this.mainConnectionReady = false;
    this.setState('degraded', code);
  }

  private tryRestoreReady(): void {
    if (
      this.stopping ||
      this.closed ||
      this.paused ||
      !this.initialReadinessEstablished ||
      !this.areConnectionsHealthy()
    ) {
      return;
    }
    if (this.loopProbe !== null && (this.loopEvaluationFailed || this.loopRunning !== true)) {
      return;
    }
    this.setState('ready', null);
  }

  private setState(status: ConsumerHealthStatus, errorCode: string | null): void {
    this.status = status;
    this.errorCode = errorCode;
    this.updatedAtMs = this.now();
  }
}

function isLikelyConnectionError(err: unknown): boolean {
  if (!(err instanceof Error)) {
    return false;
  }
  const message = err.message.toLowerCase();
  const code =
    'code' in err && typeof (err as { code?: unknown }).code === 'string'
      ? (err as { code: string }).code.toUpperCase()
      : '';
  if (
    code === 'ECONNRESET' ||
    code === 'ECONNREFUSED' ||
    code === 'ETIMEDOUT' ||
    code === 'ENOTFOUND' ||
    code === 'EPIPE' ||
    code === 'EHOSTUNREACH'
  ) {
    return true;
  }
  return (
    message.includes('connection is closed') ||
    message.includes('econnreset') ||
    message.includes('econnrefused') ||
    message.includes('etimedout') ||
    message.includes('socket') ||
    message.includes('noauth') ||
    message.includes('wrongpass') ||
    message.includes('readonly') ||
    message.includes('tls') ||
    message.includes('certificate')
  );
}

function mapOutboxStatusErrorCode(status: OutboxDispatcherHealthStatus): string {
  switch (status) {
    case 'stopped':
    case 'stopping':
      return 'WORKER_OUTBOX_STOPPED';
    case 'starting':
      return 'WORKER_OUTBOX_STARTING';
    case 'failing':
      return 'WORKER_OUTBOX_FAILING';
    case 'stalled':
      return 'WORKER_OUTBOX_STALLED';
    case 'healthy':
    case 'processing':
      return 'WORKER_DEGRADED';
  }
}

function mapConsumerStatusErrorCode(status: ConsumerHealthStatus): string {
  switch (status) {
    case 'constructed':
    case 'connecting':
      return 'CONSUMER_CONNECTING';
    case 'reconnecting':
      return 'CONSUMER_REDIS_RECONNECTING';
    case 'closed':
      return 'CONSUMER_CLOSED';
    case 'stopping':
      return 'WORKER_STOPPING';
    case 'degraded':
      return 'CONSUMER_DEGRADED';
    case 'not_required':
    case 'ready':
      return 'WORKER_DEGRADED';
  }
}

export interface WorkerHeartbeatSnapshotInput {
  workerId: string;
  outboxDispatcherRunning: boolean;
  outboxDispatcherStatus?: OutboxDispatcherHealthStatus | null;
  consumerStarted: boolean;
  consumerStatus?: ConsumerHealthStatus | null;
  mysqlUp: boolean;
  supportedEventTypes: ReadonlyArray<OutboxEventTypeName>;
  startedAtIso: string;
  stopping?: boolean;
  errorCode?: string | null;
}

export interface EvaluatedWorkerHeartbeat {
  status: 'healthy' | 'degraded' | 'stopping';
  errorCode: string | null;
}

/**
 * Evaluates actual Worker operational readiness rather than reporting healthy merely
 * because the Node.js process is alive or objects were constructed. Independent of Gemini/AI.
 */
export function evaluateWorkerHeartbeatStatus(input: {
  outboxDispatcherRunning: boolean;
  outboxDispatcherStatus?: OutboxDispatcherHealthStatus | null;
  consumerStarted: boolean;
  consumerStatus?: ConsumerHealthStatus | null;
  mysqlUp: boolean;
  supportedEventTypes: ReadonlyArray<OutboxEventTypeName>;
  stopping?: boolean;
  errorCode?: string | null;
}): EvaluatedWorkerHeartbeat {
  if (input.stopping) {
    return { status: 'stopping', errorCode: input.errorCode ?? 'WORKER_STOPPING' };
  }

  if (!input.outboxDispatcherRunning) {
    return {
      status: 'degraded',
      errorCode:
        input.errorCode ??
        (input.outboxDispatcherStatus !== undefined &&
        input.outboxDispatcherStatus !== null &&
        input.outboxDispatcherStatus !== 'healthy' &&
        input.outboxDispatcherStatus !== 'processing'
          ? mapOutboxStatusErrorCode(input.outboxDispatcherStatus)
          : 'WORKER_OUTBOX_STOPPED'),
    };
  }

  if (input.outboxDispatcherStatus !== undefined && input.outboxDispatcherStatus !== null) {
    if (
      input.outboxDispatcherStatus !== 'healthy' &&
      input.outboxDispatcherStatus !== 'processing'
    ) {
      return {
        status: 'degraded',
        errorCode: input.errorCode ?? mapOutboxStatusErrorCode(input.outboxDispatcherStatus),
      };
    }
  }

  if (input.supportedEventTypes.length > 0) {
    if (input.consumerStatus !== undefined && input.consumerStatus !== null) {
      if (input.consumerStatus !== 'ready') {
        return {
          status: 'degraded',
          errorCode: input.errorCode ?? mapConsumerStatusErrorCode(input.consumerStatus),
        };
      }
    } else if (!input.consumerStarted) {
      return { status: 'degraded', errorCode: input.errorCode ?? 'WORKER_CONSUMER_NOT_STARTED' };
    }
  } else if (
    input.consumerStatus !== undefined &&
    input.consumerStatus !== null &&
    input.consumerStatus !== 'not_required' &&
    input.consumerStatus !== 'ready'
  ) {
    return {
      status: 'degraded',
      errorCode: input.errorCode ?? mapConsumerStatusErrorCode(input.consumerStatus),
    };
  }

  if (!input.mysqlUp) {
    return { status: 'degraded', errorCode: input.errorCode ?? 'WORKER_MYSQL_UNAVAILABLE' };
  }

  return { status: 'healthy', errorCode: null };
}

/**
 * Publishes a bounded, sanitized Worker liveness/readiness heartbeat to the single MVP Redis key
 * with TTL expiry.
 *
 * DEPLOYMENT CONSTRAINT (P0-R3): Supports EXACTLY ONE active Worker replica. Multiple simultaneous
 * Worker replicas, autoscaling, and overlapping rolling deploys are unsupported with this single-key
 * design and must be prevented by external deployment orchestration.
 */
export async function publishWorkerHeartbeat(
  redis: Pick<Redis, 'set'> | Pick<WorkerHeartbeatRedisClient, 'set'>,
  input: WorkerHeartbeatSnapshotInput,
  options: {
    ttlSeconds?: number;
    now?: () => number;
    logger?: Logger;
  } = {},
): Promise<boolean> {
  const ttlSeconds = Math.max(
    15,
    Math.trunc(options.ttlSeconds ?? DEFAULT_WORKER_HEARTBEAT_TTL_SECONDS),
  );
  const effectiveTtl = input.stopping ? Math.min(ttlSeconds, 30) : ttlSeconds;
  const nowIso = new Date((options.now ?? (() => Date.now()))()).toISOString();
  const evaluated = evaluateWorkerHeartbeatStatus(input);

  const payload = {
    workerId: input.workerId.slice(0, 128),
    status: evaluated.status,
    outboxDispatcherRunning: input.outboxDispatcherRunning,
    outboxDispatcherStatus: input.outboxDispatcherStatus ?? null,
    consumerStarted: input.consumerStarted,
    consumerStatus: input.consumerStatus ?? null,
    mysqlUp: input.mysqlUp,
    supportedEventTypes: Array.from(new Set(input.supportedEventTypes)).slice(0, 3),
    errorCode: evaluated.errorCode ? evaluated.errorCode.slice(0, 64) : null,
    startedAt: input.startedAtIso,
    updatedAt: nowIso,
  };

  try {
    await (redis as WorkerHeartbeatRedisClient).set(
      WORKER_HEARTBEAT_REDIS_KEY,
      JSON.stringify(payload),
      'EX',
      effectiveTtl,
    );
    return true;
  } catch (err) {
    options.logger?.warn(
      {
        workerId: input.workerId,
        errorName: err instanceof Error ? err.name : 'Error',
      },
      'Failed to publish Worker heartbeat snapshot to Redis',
    );
    return false;
  }
}

function buildNonHealthyWorkerState(
  status: 'missing' | 'stale' | 'unknown',
  errorCode: string,
  partial?: Partial<Pick<WorkerHealthState, 'workerId' | 'updatedAt' | 'ageMs'>>,
): WorkerHealthState {
  return {
    status,
    workerId: partial?.workerId ?? null,
    outboxDispatcherRunning: false,
    outboxDispatcherStatus: null,
    consumerStarted: false,
    consumerStatus: null,
    mysqlUp: false,
    supportedEventTypes: [],
    updatedAt: partial?.updatedAt ?? null,
    ageMs: partial?.ageMs ?? null,
    errorCode,
  };
}

/**
 * Reads the latest Worker heartbeat from Redis for API `GET /health/ready`.
 * Fails closed: missing, unreadable, malformed, future-skewed, stale, stopping, or
 * degraded Worker heartbeats (including degraded consumer or outbox telemetry) are never
 * reported as `healthy` — even when AI is disabled.
 */
export async function readWorkerHealthSnapshot(
  redis: Pick<Redis, 'get'> | Pick<WorkerHeartbeatRedisClient, 'get'>,
  options: {
    maxAgeMs?: number;
    now?: () => number;
  } = {},
): Promise<WorkerHealthState> {
  let rawJson: string | null;
  try {
    rawJson = await redis.get(WORKER_HEARTBEAT_REDIS_KEY);
  } catch {
    return buildNonHealthyWorkerState('unknown', 'WORKER_HEARTBEAT_READ_ERROR');
  }

  if (!rawJson) {
    return buildNonHealthyWorkerState('missing', 'WORKER_HEARTBEAT_MISSING');
  }

  let parsedRaw: unknown;
  try {
    parsedRaw = JSON.parse(rawJson);
  } catch {
    return buildNonHealthyWorkerState('unknown', 'WORKER_HEARTBEAT_INVALID');
  }

  const parsed = workerHeartbeatPayloadSchema.safeParse(parsedRaw);
  if (!parsed.success) {
    return buildNonHealthyWorkerState('unknown', 'WORKER_HEARTBEAT_INVALID');
  }

  const snapshot = parsed.data;
  const updatedMs = Date.parse(snapshot.updatedAt);
  const nowMs = (options.now ?? (() => Date.now()))();
  if (Number.isNaN(updatedMs)) {
    return buildNonHealthyWorkerState('unknown', 'WORKER_HEARTBEAT_INVALID', {
      workerId: snapshot.workerId,
      updatedAt: snapshot.updatedAt,
    });
  }

  const ageMs = nowMs - updatedMs;
  if (ageMs < -MAX_FUTURE_SKEW_MS) {
    return buildNonHealthyWorkerState('stale', 'WORKER_HEARTBEAT_CLOCK_SKEW', {
      workerId: snapshot.workerId,
      updatedAt: snapshot.updatedAt,
      ageMs,
    });
  }

  const maxAgeMs = Math.max(
    10_000,
    Math.trunc(options.maxAgeMs ?? DEFAULT_WORKER_HEARTBEAT_MAX_AGE_MS),
  );
  if (ageMs > maxAgeMs) {
    return buildNonHealthyWorkerState('stale', 'WORKER_HEARTBEAT_STALE', {
      workerId: snapshot.workerId,
      updatedAt: snapshot.updatedAt,
      ageMs,
    });
  }

  const evaluated = evaluateWorkerHeartbeatStatus({
    outboxDispatcherRunning: snapshot.outboxDispatcherRunning,
    outboxDispatcherStatus: snapshot.outboxDispatcherStatus ?? null,
    consumerStarted: snapshot.consumerStarted,
    consumerStatus: snapshot.consumerStatus ?? null,
    mysqlUp: snapshot.mysqlUp,
    supportedEventTypes: snapshot.supportedEventTypes,
    stopping: snapshot.status === 'stopping',
    errorCode: snapshot.errorCode,
  });

  const isHealthy = snapshot.status === 'healthy' && evaluated.status === 'healthy';

  return {
    status: isHealthy ? 'healthy' : 'degraded',
    workerId: snapshot.workerId,
    outboxDispatcherRunning: snapshot.outboxDispatcherRunning,
    outboxDispatcherStatus: snapshot.outboxDispatcherStatus ?? null,
    consumerStarted: snapshot.consumerStarted,
    consumerStatus: snapshot.consumerStatus ?? null,
    mysqlUp: snapshot.mysqlUp,
    supportedEventTypes: snapshot.supportedEventTypes,
    updatedAt: snapshot.updatedAt,
    ageMs: Math.max(0, ageMs),
    errorCode: isHealthy ? null : (evaluated.errorCode ?? 'WORKER_DEGRADED'),
  };
}

export interface WorkerHeartbeatLoopOptions {
  workerId: string;
  redis: Pick<Redis, 'set'> | Pick<WorkerHeartbeatRedisClient, 'set'>;
  checkMysql: () => Promise<DependencyCheckResult>;
  isOutboxDispatcherRunning: () => boolean;
  getOutboxDispatcherHealth?: () => OutboxDispatcherHealthState;
  isConsumerStarted: () => boolean;
  getConsumerHealth?: () => ConsumerHealthState;
  evaluateConsumerHealth?: () => Promise<ConsumerHealthState>;
  supportedEventTypes: ReadonlyArray<OutboxEventTypeName>;
  intervalMs?: number;
  ttlSeconds?: number;
  now?: () => number;
  logger: Logger;
  onStop?: () => void;
}

/**
 * Single-flight periodic Worker heartbeat loop with graceful `stopping` publication.
 */
export class WorkerHeartbeatLoop {
  private readonly options: WorkerHeartbeatLoopOptions;
  private readonly intervalMs: number;
  private readonly ttlSeconds: number;
  private readonly startedAtIso: string;
  private timer: NodeJS.Timeout | undefined;
  private inFlight: Promise<boolean> | null = null;
  private stopping = false;
  private lastStatus: 'healthy' | 'degraded' | 'stopping' | null = null;

  constructor(options: WorkerHeartbeatLoopOptions) {
    this.options = options;
    this.intervalMs = Math.max(
      5_000,
      Math.trunc(options.intervalMs ?? DEFAULT_WORKER_HEARTBEAT_INTERVAL_MS),
    );
    this.ttlSeconds = Math.max(
      15,
      Math.trunc(options.ttlSeconds ?? DEFAULT_WORKER_HEARTBEAT_TTL_SECONDS),
    );
    this.startedAtIso = new Date((options.now ?? (() => Date.now()))()).toISOString();
  }

  public start(): void {
    if (this.timer !== undefined || this.stopping) {
      return;
    }
    void this.tick();
    this.timer = setInterval(() => {
      void this.tick();
    }, this.intervalMs);
    this.timer.unref();
  }

  public async tick(): Promise<boolean> {
    if (this.stopping) {
      return false;
    }
    if (this.inFlight) {
      return this.inFlight;
    }

    this.inFlight = this.executeTick().finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }

  public async stop(): Promise<void> {
    this.stopping = true;
    this.options.onStop?.();
    if (this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }

    if (this.inFlight) {
      await this.inFlight.catch(() => false);
    }

    const outboxHealth = this.options.getOutboxDispatcherHealth?.();
    const consumerHealth = this.options.getConsumerHealth?.();

    await publishWorkerHeartbeat(
      this.options.redis,
      {
        workerId: this.options.workerId,
        outboxDispatcherRunning: false,
        outboxDispatcherStatus: outboxHealth ? 'stopping' : null,
        consumerStarted: false,
        consumerStatus: consumerHealth ? 'stopping' : null,
        mysqlUp: false,
        supportedEventTypes: this.options.supportedEventTypes,
        startedAtIso: this.startedAtIso,
        stopping: true,
        errorCode: 'WORKER_STOPPING',
      },
      {
        ttlSeconds: this.ttlSeconds,
        ...(this.options.now ? { now: this.options.now } : {}),
        logger: this.options.logger,
      },
    );
    this.lastStatus = 'stopping';
  }

  private async executeTick(): Promise<boolean> {
    let mysqlUp: boolean;
    let errorCode: string | null = null;
    try {
      const dbResult = await this.options.checkMysql();
      mysqlUp = dbResult.status === 'up';
      if (!mysqlUp) {
        errorCode = 'WORKER_MYSQL_UNAVAILABLE';
      }
    } catch {
      mysqlUp = false;
      errorCode = 'WORKER_MYSQL_UNAVAILABLE';
    }

    const outboxHealth = this.options.getOutboxDispatcherHealth?.();
    const outboxDispatcherRunning = outboxHealth
      ? outboxHealth.running
      : this.options.isOutboxDispatcherRunning();

    let consumerHealth: ConsumerHealthState | undefined;
    if (this.options.evaluateConsumerHealth) {
      try {
        consumerHealth = await this.options.evaluateConsumerHealth();
      } catch (err) {
        const sanitized = sanitizeErrorForPersistence(err, 200);
        this.options.logger.warn(
          {
            workerId: this.options.workerId,
            errorCode: 'CONSUMER_LOOP_CHECK_ERROR',
            causeCode: sanitized.code,
          },
          'Consumer runtime health evaluation threw unexpectedly; failing closed',
        );
        consumerHealth = {
          status: 'degraded',
          mainConnectionReady: false,
          blockingConnectionReady: false,
          initialReadinessEstablished: false,
          loopRunning: null,
          paused: null,
          errorCode: 'CONSUMER_LOOP_CHECK_ERROR',
          updatedAt: new Date((this.options.now ?? (() => Date.now()))()).toISOString(),
        };
      }
    } else {
      consumerHealth = this.options.getConsumerHealth?.();
    }

    const consumerStarted = consumerHealth
      ? consumerHealth.status === 'ready'
      : this.options.isConsumerStarted();

    const evaluated = evaluateWorkerHeartbeatStatus({
      outboxDispatcherRunning,
      outboxDispatcherStatus: outboxHealth?.status ?? null,
      consumerStarted,
      consumerStatus: consumerHealth?.status ?? null,
      mysqlUp,
      supportedEventTypes: this.options.supportedEventTypes,
      errorCode:
        outboxHealth && outboxHealth.status === 'failing'
          ? (outboxHealth.lastFailureCode ?? 'WORKER_OUTBOX_FAILING')
          : consumerHealth &&
              consumerHealth.status !== 'ready' &&
              consumerHealth.status !== 'not_required'
            ? consumerHealth.errorCode
            : errorCode,
    });

    if (evaluated.status !== this.lastStatus) {
      const level = evaluated.status === 'healthy' ? 'info' : 'warn';
      this.options.logger[level](
        {
          workerId: this.options.workerId,
          workerHealthStatus: evaluated.status,
          outboxDispatcherRunning,
          outboxDispatcherStatus: outboxHealth?.status ?? null,
          consumerStarted,
          consumerStatus: consumerHealth?.status ?? null,
          consumerLoopRunning: consumerHealth?.loopRunning ?? null,
          consumerPaused: consumerHealth?.paused ?? null,
          mysqlUp,
          errorCode: evaluated.errorCode,
        },
        evaluated.status === 'healthy'
          ? 'Worker heartbeat reported healthy'
          : 'Worker heartbeat reported degraded state',
      );
      this.lastStatus = evaluated.status;
    }

    return publishWorkerHeartbeat(
      this.options.redis,
      {
        workerId: this.options.workerId,
        outboxDispatcherRunning,
        outboxDispatcherStatus: outboxHealth?.status ?? null,
        consumerStarted,
        consumerStatus: consumerHealth?.status ?? null,
        mysqlUp,
        supportedEventTypes: this.options.supportedEventTypes,
        startedAtIso: this.startedAtIso,
        errorCode: evaluated.errorCode,
      },
      {
        ttlSeconds: this.ttlSeconds,
        ...(this.options.now ? { now: this.options.now } : {}),
        logger: this.options.logger,
      },
    );
  }
}
