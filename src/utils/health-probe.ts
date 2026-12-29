import type { Logger } from 'pino';
import type { DependencyCheckResult } from '../types/review.types.js';
import { sanitizeErrorForPersistence } from './error-sanitizer.js';

/**
 * Coalesces concurrent calls to a zero-arg async function while an invocation is active,
 * clearing immediately on settlement so subsequent requests reflect dependency recovery.
 */
export function createSingleFlight<T>(fn: () => Promise<T>): () => Promise<T> {
  let inFlight: Promise<T> | null = null;

  return () => {
    if (inFlight !== null) {
      return inFlight;
    }

    const active = fn().finally(() => {
      inFlight = null;
    });
    inFlight = active;
    return active;
  };
}

export interface DependencyProbeOptions<TClient extends object> {
  inFlightByClient: WeakMap<TClient, Promise<DependencyCheckResult>>;
  client: TClient;
  timeoutMs: number;
  timeoutMessage: string;
  logMessage: string;
  logLevel: 'warn' | 'error';
  logger: Logger;
  execute: () => Promise<void>;
}

/**
 * Bounds a dependency health probe by an explicit timeout and shares a single in-flight
 * probe per client instance so concurrent readiness checks cannot pile up.
 */
export function runCoalescedHealthProbe<TClient extends object>(
  options: DependencyProbeOptions<TClient>,
): Promise<DependencyCheckResult> {
  const existing = options.inFlightByClient.get(options.client);
  if (existing) {
    return existing;
  }

  const probePromise = executeBoundedProbe(options).finally(() => {
    options.inFlightByClient.delete(options.client);
  });
  options.inFlightByClient.set(options.client, probePromise);
  return probePromise;
}

async function executeBoundedProbe<TClient extends object>(
  options: DependencyProbeOptions<TClient>,
): Promise<DependencyCheckResult> {
  const startedAt = Date.now();
  let timerId: NodeJS.Timeout | undefined;

  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timerId = setTimeout(() => {
      reject(new Error(options.timeoutMessage));
    }, options.timeoutMs);
    timerId.unref();
  });

  try {
    await Promise.race([options.execute(), timeoutPromise]);
    return {
      status: 'up',
      latencyMs: Date.now() - startedAt,
    };
  } catch (err) {
    const sanitized = sanitizeErrorForPersistence(err, 200);
    const logPayload = { errorCode: sanitized.code, message: sanitized.message };
    if (options.logLevel === 'error') {
      options.logger.error(logPayload, options.logMessage);
    } else {
      options.logger.warn(logPayload, options.logMessage);
    }
    return {
      status: 'down',
      latencyMs: Date.now() - startedAt,
      errorCode: sanitized.code,
    };
  } finally {
    if (timerId !== undefined) {
      clearTimeout(timerId);
    }
  }
}
