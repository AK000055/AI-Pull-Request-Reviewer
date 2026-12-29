import { randomUUID } from 'node:crypto';
import type { Redis } from 'ioredis';
import type { Logger } from 'pino';
import { DECIMAL_STRING_REGEX } from '../utils/bigint.js';
import { sanitizeErrorForPersistence } from '../utils/error-sanitizer.js';
import { RateLimitError, RetryableError } from '../utils/errors.js';

const DEFAULT_KEY_EXPIRY_SAFETY_MARGIN_MS = 60_000;

const ACQUIRE_SLOT_LUA = `
local key = KEYS[1]
local ttlMs = tonumber(ARGV[1])
local maxConcurrent = tonumber(ARGV[2])
local token = ARGV[3]
local safetyMarginMs = tonumber(ARGV[4]) or 60000

local redisTime = redis.call('TIME')
local nowMs = tonumber(redisTime[1]) * 1000 + math.floor(tonumber(redisTime[2]) / 1000)
local expiresAtMs = nowMs + ttlMs

redis.call('ZREMRANGEBYSCORE', key, '-inf', nowMs)
local current = redis.call('ZCARD', key)
if current >= maxConcurrent then
  return 0
end
redis.call('ZADD', key, expiresAtMs, token)

-- Preserve the longest active member lease across mixed TTL callers; never shorten key expiry below
-- existing PTTL or the longest surviving member expiry + safety margin.
local top = redis.call('ZRANGE', key, -1, -1, 'WITHSCORES')
local maxExpiresAtMs = expiresAtMs
if top[2] then
  local topScore = tonumber(top[2])
  if topScore and topScore > maxExpiresAtMs then
    maxExpiresAtMs = topScore
  end
end
local longestRemainingMs = math.max(ttlMs, maxExpiresAtMs - nowMs)
local targetKeyTtlMs = longestRemainingMs + math.max(1000, safetyMarginMs)
local currentPttl = redis.call('PTTL', key)
if currentPttl > targetKeyTtlMs then
  targetKeyTtlMs = currentPttl
end
redis.call('PEXPIRE', key, targetKeyTtlMs)
return 1
`;

const RENEW_SLOT_LUA = `
local key = KEYS[1]
local ttlMs = tonumber(ARGV[1])
local token = ARGV[2]
local safetyMarginMs = tonumber(ARGV[3]) or 60000

local redisTime = redis.call('TIME')
local nowMs = tonumber(redisTime[1]) * 1000 + math.floor(tonumber(redisTime[2]) / 1000)
local newExpiresAtMs = nowMs + ttlMs

redis.call('ZREMRANGEBYSCORE', key, '-inf', nowMs)
local currentScore = redis.call('ZSCORE', key, token)
if not currentScore then
  return 0
end
redis.call('ZADD', key, 'XX', newExpiresAtMs, token)

-- Never allow a shorter-TTL renewal to shrink the key PEXPIRE below another active longer lease.
local top = redis.call('ZRANGE', key, -1, -1, 'WITHSCORES')
local maxExpiresAtMs = newExpiresAtMs
if top[2] then
  local topScore = tonumber(top[2])
  if topScore and topScore > maxExpiresAtMs then
    maxExpiresAtMs = topScore
  end
end
local longestRemainingMs = math.max(ttlMs, maxExpiresAtMs - nowMs)
local targetKeyTtlMs = longestRemainingMs + math.max(1000, safetyMarginMs)
local currentPttl = redis.call('PTTL', key)
if currentPttl > targetKeyTtlMs then
  targetKeyTtlMs = currentPttl
end
redis.call('PEXPIRE', key, targetKeyTtlMs)
return 1
`;

const RELEASE_SLOT_LUA = `
local key = KEYS[1]
local token = ARGV[1]

local redisTime = redis.call('TIME')
local nowMs = tonumber(redisTime[1]) * 1000 + math.floor(tonumber(redisTime[2]) / 1000)

local currentScore = redis.call('ZSCORE', key, token)
if not currentScore then
  return 0
end
redis.call('ZREM', key, token)
if redis.call('ZCARD', key) == 0 then
  redis.call('DEL', key)
end
if tonumber(currentScore) <= nowMs then
  return 0
end
return 1
`;

export interface PermitExecutionOptions {
  ttlMs?: number;
  cancelGraceMs?: number;
}

export interface InstallationConcurrencyLimiter {
  acquireSlot: (installationId: string | bigint, ttlMs?: number) => Promise<string | null>;
  renewSlot: (installationId: string | bigint, token: string, ttlMs?: number) => Promise<boolean>;
  releaseSlot: (installationId: string | bigint, token: string) => Promise<boolean>;
  withInstallationPermit: <T>(
    installationId: string | bigint,
    fn: (signal: AbortSignal) => Promise<T>,
    options?: number | PermitExecutionOptions,
  ) => Promise<T>;
}

export interface CreateInstallationLimiterOptions {
  redis: Pick<Redis, 'eval'>;
  maxConcurrentPerInstallation: number;
  defaultLeaseTtlMs: number;
  defaultCancelGraceMs?: number;
  keyExpirySafetyMarginMs?: number;
  logger: Logger;
  nowMs?: () => number;
  ownerId?: string;
}

function normalizeInstallationId(installationId: string | bigint): {
  id: string;
  key: string;
} {
  const id = typeof installationId === 'bigint' ? installationId.toString(10) : installationId;
  if (!DECIMAL_STRING_REGEX.test(id)) {
    throw new Error('installationId must be a valid decimal string');
  }
  return { id, key: `inst_concurrency_${id}` };
}

type WorkSettlement<T> = { status: 'resolved'; value: T } | { status: 'rejected'; error: unknown };

/**
 * Fail-closed Redis-backed per-installation concurrency limiter using Redis server `TIME` inside
 * Lua scripts (preventing multi-host clock skew), ownership-tagged tokens checked via `ZSCORE`,
 * active heartbeat lease renewal, and bounded cancellation grace that stops renewing without
 * prematurely releasing a slot if an uncooperative operation continues running.
 */
export function createInstallationLimiter(
  options: CreateInstallationLimiterOptions,
): InstallationConcurrencyLimiter {
  const maxConcurrent = Math.max(1, Math.trunc(options.maxConcurrentPerInstallation));
  const nowFn = options.nowMs ?? (() => Date.now());
  const ownerPrefix = options.ownerId ?? randomUUID().slice(0, 8);
  const keySafetyMarginMs = Math.max(
    1000,
    Math.trunc(options.keyExpirySafetyMarginMs ?? DEFAULT_KEY_EXPIRY_SAFETY_MARGIN_MS),
  );

  const acquireSlot: InstallationConcurrencyLimiter['acquireSlot'] = async (
    installationId,
    ttlMs = options.defaultLeaseTtlMs,
  ) => {
    const { key } = normalizeInstallationId(installationId);
    const boundedTtl = Math.max(1000, Math.trunc(ttlMs));
    const token = `${ownerPrefix}-${randomUUID()}`;

    try {
      const acquired = await options.redis.eval(
        ACQUIRE_SLOT_LUA,
        1,
        key,
        String(boundedTtl),
        String(maxConcurrent),
        token,
        String(keySafetyMarginMs),
      );
      return Number(acquired) === 1 ? token : null;
    } catch (err) {
      const sanitized = sanitizeErrorForPersistence(err, 200);
      options.logger.warn(
        { errorCode: sanitized.code, message: sanitized.message },
        'Failed acquiring Redis installation concurrency slot; failing closed with RetryableError',
      );
      throw new RetryableError(
        'Installation concurrency limiter unavailable in Redis',
        'INSTALLATION_LIMITER_UNAVAILABLE',
        err,
      );
    }
  };

  const renewSlot: InstallationConcurrencyLimiter['renewSlot'] = async (
    installationId,
    token,
    ttlMs = options.defaultLeaseTtlMs,
  ) => {
    const { key } = normalizeInstallationId(installationId);
    const boundedTtl = Math.max(1000, Math.trunc(ttlMs));

    try {
      const renewed = await options.redis.eval(
        RENEW_SLOT_LUA,
        1,
        key,
        String(boundedTtl),
        token,
        String(keySafetyMarginMs),
      );
      return Number(renewed) === 1;
    } catch (err) {
      const sanitized = sanitizeErrorForPersistence(err, 200);
      options.logger.warn(
        { errorCode: sanitized.code, message: sanitized.message },
        'Failed renewing Redis installation concurrency slot lease',
      );
      throw new RetryableError(
        'Installation concurrency limiter unavailable while renewing lease',
        'INSTALLATION_LIMITER_UNAVAILABLE',
        err,
      );
    }
  };

  const releaseSlot: InstallationConcurrencyLimiter['releaseSlot'] = async (
    installationId,
    token,
  ) => {
    const { key } = normalizeInstallationId(installationId);
    try {
      const released = await options.redis.eval(RELEASE_SLOT_LUA, 1, key, token);
      return Number(released) === 1;
    } catch (err) {
      const sanitized = sanitizeErrorForPersistence(err, 200);
      options.logger.warn(
        { errorCode: sanitized.code, message: sanitized.message },
        'Failed releasing Redis installation concurrency slot; bounded TTL will reclaim',
      );
      return false;
    }
  };

  const withInstallationPermit: InstallationConcurrencyLimiter['withInstallationPermit'] = async (
    installationId,
    fn,
    permitOptions,
  ) => {
    const { id: normalizedInstId } = normalizeInstallationId(installationId);
    const resolvedTtlMs =
      typeof permitOptions === 'number'
        ? permitOptions
        : (permitOptions?.ttlMs ?? options.defaultLeaseTtlMs);
    const boundedTtl = Math.max(1000, Math.trunc(resolvedTtlMs));
    const requestedGrace =
      typeof permitOptions === 'object'
        ? permitOptions.cancelGraceMs
        : options.defaultCancelGraceMs;
    const boundedGrace = Math.min(
      Math.max(50, Math.trunc(requestedGrace ?? Math.floor(boundedTtl / 4))),
      Math.max(50, Math.floor(boundedTtl / 2)),
    );

    const token = await acquireSlot(installationId, boundedTtl);
    if (token === null) {
      throw new RateLimitError(
        `Per-installation concurrency cap (${String(maxConcurrent)}) reached`,
        10,
      );
    }

    const leaseController = new AbortController();
    const leaseState = {
      settled: false,
      ownershipLost: false,
      renewalUnavailable: false,
      leaseLostError: null as RetryableError | null,
      leaseExpiresAtMs: nowFn() + boundedTtl,
      renewInFlight: false,
    };
    let expiryWatchdogTimer: NodeJS.Timeout | undefined;
    let heartbeatTimer: NodeJS.Timeout | undefined;

    const stopHeartbeat = (): void => {
      if (heartbeatTimer !== undefined) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = undefined;
      }
      if (expiryWatchdogTimer !== undefined) {
        clearTimeout(expiryWatchdogTimer);
        expiryWatchdogTimer = undefined;
      }
    };

    let notifyCancelTriggered: ((err: RetryableError) => void) | undefined;
    const cancelTriggeredPromise = new Promise<RetryableError>((resolve) => {
      notifyCancelTriggered = resolve;
    });

    const triggerLeaseCancellation = (err: RetryableError): void => {
      if (leaseState.settled || leaseState.leaseLostError !== null) {
        return;
      }
      leaseState.leaseLostError = err;
      stopHeartbeat();
      if (!leaseController.signal.aborted) {
        leaseController.abort(err);
      }
      notifyCancelTriggered?.(err);
    };

    const scheduleWatchdog = (): void => {
      if (expiryWatchdogTimer !== undefined) {
        clearTimeout(expiryWatchdogTimer);
      }
      if (leaseState.settled || leaseState.leaseLostError !== null) {
        return;
      }
      // Signal abort `boundedGrace` ms before unrenewed TTL expires so cooperative work can stop inside TTL.
      const triggerAtMs = Math.max(nowFn() + 1, leaseState.leaseExpiresAtMs - boundedGrace);
      const delayMs = Math.max(1, triggerAtMs - nowFn());
      expiryWatchdogTimer = setTimeout(() => {
        triggerLeaseCancellation(
          new RetryableError(
            leaseState.renewalUnavailable
              ? 'Installation concurrency limiter unavailable while renewing lease; aborting before slot TTL expiry'
              : 'Installation concurrency slot lease expired before operation completed',
            'INSTALLATION_LIMITER_LEASE_LOST',
          ),
        );
      }, delayMs);
      expiryWatchdogTimer.unref();
    };

    scheduleWatchdog();

    const renewIntervalMs = Math.max(50, Math.floor((boundedTtl - boundedGrace) / 2));
    heartbeatTimer = setInterval(() => {
      if (leaseState.settled || leaseState.leaseLostError !== null || leaseState.renewInFlight) {
        return;
      }
      leaseState.renewInFlight = true;
      void renewSlot(installationId, token, boundedTtl)
        .then((owned) => {
          if (leaseState.settled || leaseState.leaseLostError !== null) {
            return;
          }
          if (!owned) {
            leaseState.ownershipLost = true;
            triggerLeaseCancellation(
              new RetryableError(
                'Installation concurrency slot ownership lost before completion',
                'INSTALLATION_LIMITER_LEASE_LOST',
              ),
            );
            return;
          }
          leaseState.renewalUnavailable = false;
          leaseState.leaseExpiresAtMs = nowFn() + boundedTtl;
          scheduleWatchdog();
        })
        .catch(() => {
          leaseState.renewalUnavailable = true;
        })
        .finally(() => {
          leaseState.renewInFlight = false;
        });
    }, renewIntervalMs);
    heartbeatTimer.unref();

    const rawWorkPromise = Promise.resolve().then(() => fn(leaseController.signal));
    const settledWorkPromise: Promise<
      WorkSettlement<typeof rawWorkPromise extends Promise<infer R> ? R : never>
    > = rawWorkPromise.then(
      (value) => ({ status: 'resolved', value }),
      (error: unknown) => ({ status: 'rejected', error }),
    );

    const outcome = await Promise.race([
      settledWorkPromise.then((res) => ({ kind: 'work' as const, res })),
      cancelTriggeredPromise.then((err) => ({ kind: 'cancelled' as const, err })),
    ]);

    if (outcome.kind === 'work') {
      leaseState.settled = true;
      stopHeartbeat();
      await releaseSlot(installationId, token);
      if (outcome.res.status === 'resolved') {
        return outcome.res.value;
      }
      throw outcome.res.error;
    }

    // Lease loss / renewal outage triggered cancellation: NEVER release slot while work runs!
    // Wait up to boundedGrace for cooperative operation settlement.
    let graceTimer: NodeJS.Timeout | undefined;
    const graceOutcome = await Promise.race([
      settledWorkPromise.then((res) => ({ kind: 'settled_in_grace' as const, res })),
      new Promise<{ kind: 'grace_expired' }>((resolve) => {
        graceTimer = setTimeout(() => {
          resolve({ kind: 'grace_expired' });
        }, boundedGrace);
        graceTimer.unref();
      }),
    ]);
    if (graceTimer !== undefined) {
      clearTimeout(graceTimer);
    }

    if (graceOutcome.kind === 'settled_in_grace') {
      leaseState.settled = true;
      stopHeartbeat();
      if (!leaseState.ownershipLost) {
        await releaseSlot(installationId, token);
      }
      if (graceOutcome.res.status === 'rejected') {
        const opErr = graceOutcome.res.error;
        const isAbortNoise =
          opErr === outcome.err || (opErr instanceof Error && opErr.name === 'AbortError');
        if (!isAbortNoise) {
          throw opErr;
        }
      }
      throw outcome.err;
    }

    // Grace expired and protected operation is STILL executing:
    // 1. Do NOT call releaseSlot (another worker must not claim capacity while work executes).
    // 2. Heartbeat already stopped so the Redis slot TTL expires naturally.
    // 3. Log late completion/errors cleanly without leaving unhandled rejections.
    leaseState.settled = true;
    stopHeartbeat();
    void settledWorkPromise.then((lateOutcome) => {
      if (lateOutcome.status === 'resolved') {
        options.logger.warn(
          { installationId: normalizedInstId },
          'Protected operation resolved after cancellation grace expired; Redis slot left to natural TTL',
        );
        return;
      }
      const sanitized = sanitizeErrorForPersistence(lateOutcome.error, 200);
      options.logger.warn(
        {
          installationId: normalizedInstId,
          errorCode: sanitized.code,
          message: sanitized.message,
        },
        'Protected operation rejected after cancellation grace expired',
      );
    });

    throw new RetryableError(
      `${outcome.err.message}; operation did not stop within ${String(boundedGrace)}ms grace period`,
      'INSTALLATION_LIMITER_LEASE_LOST',
      outcome.err,
    );
  };

  return {
    acquireSlot,
    renewSlot,
    releaseSlot,
    withInstallationPermit,
  };
}
