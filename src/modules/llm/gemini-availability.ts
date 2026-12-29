import type { Logger } from 'pino';
import type { AiCircuitState, AiHealthState } from '../../types/review.types.js';
import {
  classifyGeminiProviderError,
  GeminiProviderError,
  MAX_RETRY_AFTER_SECONDS,
  type ClassifiedGeminiError,
} from './gemini.provider.js';
import type {
  LlmModelProbeResult,
  LlmReviewGenerationRequest,
  LlmReviewGenerationResult,
  LlmReviewProvider,
} from './llm-provider.interface.js';

export const DEFAULT_CIRCUIT_FAILURE_THRESHOLD = 3;
export const DEFAULT_INITIAL_COOLDOWN_MS = 30_000;
export const DEFAULT_MAX_COOLDOWN_MS = 15 * 60_000;
export const DEFAULT_MAX_TRANSIENT_RETRIES = 1;
export const DEFAULT_TRANSIENT_RETRY_BASE_MS = 500;
export const DEFAULT_MAX_IN_CALL_RETRY_DELAY_MS = 30_000;
export const MAX_RETRY_AFTER_MS = MAX_RETRY_AFTER_SECONDS * 1000;

export interface GeminiAvailabilityOptions {
  enabled: boolean;
  model: string | undefined;
  provider?: LlmReviewProvider;
  timeoutMs: number;
  logger: Logger;
  failureThreshold?: number;
  initialCooldownMs?: number;
  maxCooldownMs?: number;
  maxTransientRetries?: number;
  transientRetryBaseMs?: number;
  maxInCallRetryDelayMs?: number;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  onStateChange?: (state: AiHealthState) => Promise<void> | void;
}

export type GuardedAiCallResult =
  | { ok: true; result: LlmReviewGenerationResult }
  | {
      ok: false;
      reason: 'DISABLED' | 'PROVIDER_UNAVAILABLE' | 'ABORTED' | 'FAILED';
      errorCode: string;
      message: string;
      healthState: AiHealthState;
    };

async function defaultAbortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) {
    return;
  }
  signal?.throwIfAborted();
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    timer.unref();

    const onAbort = (): void => {
      clearTimeout(timer);
      cleanup();
      reject(signal?.reason instanceof Error ? signal.reason : new Error('Sleep aborted'));
    };

    const cleanup = (): void => {
      signal?.removeEventListener('abort', onAbort);
    };

    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Manages non-fatal runtime Gemini model availability probing, bounded retry with
 * `Retry-After` respect, and single-flight half-open circuit-breaker recovery.
 * Never crashes or terminates the Worker process when Gemini is unavailable.
 */
export class GeminiAvailabilityService {
  private readonly enabled: boolean;
  private readonly model: string | null;
  private readonly provider: LlmReviewProvider | undefined;
  private readonly timeoutMs: number;
  private readonly logger: Logger;
  private readonly failureThreshold: number;
  private readonly initialCooldownMs: number;
  private readonly maxCooldownMs: number;
  private readonly maxTransientRetries: number;
  private readonly transientRetryBaseMs: number;
  private readonly maxInCallRetryDelayMs: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly onStateChange: ((state: AiHealthState) => Promise<void> | void) | undefined;

  private circuitState: AiCircuitState;
  private status: AiHealthState['status'];
  private consecutiveFailures = 0;
  private openExponent = 0;
  private lastVerifiedAt: string | null = null;
  private nextRetryAtMs: number | null = null;
  private lastErrorCode: string | null = null;

  private inFlightProbe: Promise<AiHealthState> | null = null;
  private halfOpenBusy = false;

  constructor(options: GeminiAvailabilityOptions) {
    this.enabled = options.enabled;
    this.model = options.model?.trim() || null;
    this.provider = options.provider;
    this.timeoutMs = Math.max(500, Math.trunc(options.timeoutMs));
    this.logger = options.logger;
    this.failureThreshold = Math.max(
      1,
      Math.trunc(options.failureThreshold ?? DEFAULT_CIRCUIT_FAILURE_THRESHOLD),
    );
    this.initialCooldownMs = Math.max(
      100,
      Math.trunc(options.initialCooldownMs ?? DEFAULT_INITIAL_COOLDOWN_MS),
    );
    this.maxCooldownMs = Math.max(
      this.initialCooldownMs,
      Math.trunc(options.maxCooldownMs ?? DEFAULT_MAX_COOLDOWN_MS),
    );
    this.maxTransientRetries = Math.max(
      0,
      Math.trunc(options.maxTransientRetries ?? DEFAULT_MAX_TRANSIENT_RETRIES),
    );
    this.transientRetryBaseMs = Math.max(
      50,
      Math.trunc(options.transientRetryBaseMs ?? DEFAULT_TRANSIENT_RETRY_BASE_MS),
    );
    this.maxInCallRetryDelayMs = Math.max(
      100,
      Math.trunc(options.maxInCallRetryDelayMs ?? DEFAULT_MAX_IN_CALL_RETRY_DELAY_MS),
    );
    this.now = options.now ?? (() => Date.now());
    this.sleep = options.sleep ?? defaultAbortableSleep;
    this.onStateChange = options.onStateChange;

    if (!this.enabled) {
      this.circuitState = 'DISABLED';
      this.status = 'disabled';
      this.lastErrorCode = null;
    } else if (!this.provider || !this.model) {
      this.circuitState = 'UNINITIALIZED';
      this.status = 'degraded';
      this.lastErrorCode = 'AI_PROVIDER_CONFIG_MISSING';
    } else {
      this.circuitState = 'UNINITIALIZED';
      this.status = 'degraded';
      this.lastErrorCode = 'AI_PROVIDER_NOT_INITIALIZED';
    }
  }

  public getHealthState(): AiHealthState {
    return {
      enabled: this.enabled,
      status: this.status,
      model: this.model,
      circuitState: this.circuitState,
      lastVerifiedAt: this.lastVerifiedAt,
      nextRetryAt: this.nextRetryAtMs !== null ? new Date(this.nextRetryAtMs).toISOString() : null,
      lastErrorCode: this.lastErrorCode,
    };
  }

  private emitStateChange(): void {
    if (!this.onStateChange) {
      return;
    }
    try {
      void Promise.resolve(this.onStateChange(this.getHealthState())).catch((err: unknown) => {
        const classified = classifyGeminiProviderError(err);
        this.logger.warn(
          { errorCode: classified.code, message: classified.sanitizedMessage },
          'Failed publishing AI health state snapshot',
        );
      });
    } catch {
      // Never propagate health-publication failures back into review flow
    }
  }

  /**
   * Fires a non-blocking startup model verification probe without preventing Worker boot.
   */
  public startBackgroundProbe(signal?: AbortSignal): Promise<AiHealthState> {
    return this.verifyModelAvailability(signal).catch(() => this.getHealthState());
  }

  /**
   * Executes a single-flight `models.get` metadata availability probe (or respects open cooldown),
   * degrading safely without throwing.
   */
  public async verifyModelAvailability(signal?: AbortSignal): Promise<AiHealthState> {
    if (!this.enabled) {
      this.circuitState = 'DISABLED';
      this.status = 'disabled';
      this.emitStateChange();
      return this.getHealthState();
    }

    if (!this.provider || !this.model) {
      this.circuitState = 'UNINITIALIZED';
      this.status = 'degraded';
      this.lastErrorCode = 'AI_PROVIDER_CONFIG_MISSING';
      this.emitStateChange();
      return this.getHealthState();
    }

    if (this.inFlightProbe !== null) {
      return this.inFlightProbe;
    }

    const currentMs = this.now();
    if (
      this.circuitState === 'OPEN' &&
      this.nextRetryAtMs !== null &&
      currentMs < this.nextRetryAtMs
    ) {
      return this.getHealthState();
    }

    const runProbe = async (): Promise<AiHealthState> => {
      let ownsHalfOpenSlot = false;
      if (this.circuitState === 'HALF_OPEN') {
        if (this.halfOpenBusy) {
          return this.getHealthState();
        }
        this.halfOpenBusy = true;
        ownsHalfOpenSlot = true;
      } else if (this.circuitState === 'OPEN') {
        if (this.halfOpenBusy) {
          return this.getHealthState();
        }
        this.circuitState = 'HALF_OPEN';
        this.halfOpenBusy = true;
        ownsHalfOpenSlot = true;
        this.emitStateChange();
      }

      try {
        const provider = this.provider;
        const model = this.model;
        if (!provider || !model) {
          return this.getHealthState();
        }

        const probe: LlmModelProbeResult = await provider.verifyModelAvailability({
          model,
          timeoutMs: this.timeoutMs,
          ...(signal ? { signal } : {}),
        });

        if (probe.available) {
          this.recordSuccess();
          this.logger.info(
            {
              model,
              provider: probe.provider,
              latencyMs: probe.latencyMs,
              circuitState: this.circuitState,
            },
            'Gemini model availability verified',
          );
        } else {
          this.recordFailure(
            {
              code: probe.errorCode ?? 'GEMINI_PROBE_FAILED',
              sanitizedMessage: probe.errorMessage ?? 'Gemini model availability probe failed',
              httpStatus: null,
              retryable: probe.retryable ?? true,
              retryableForGeneration: false,
              countsTowardCircuit: true,
              openCircuitImmediately: probe.retryable === false,
              isCallerAbort: probe.errorCode === 'GEMINI_REQUEST_ABORTED',
              isTimeout: probe.errorCode === 'GEMINI_TIMEOUT',
              retryAfterSeconds: probe.retryAfterSeconds,
            },
            ownsHalfOpenSlot,
          );
        }
      } catch (err) {
        const classified = classifyGeminiProviderError(err, signal, this.now());
        this.recordFailure(classified, ownsHalfOpenSlot);
      } finally {
        if (ownsHalfOpenSlot) {
          this.halfOpenBusy = false;
        }
        this.inFlightProbe = null;
      }

      return this.getHealthState();
    };

    this.inFlightProbe = runProbe();
    return this.inFlightProbe;
  }

  /**
   * Executes a structured AI generation call guarded by circuit-breaker state,
   * single-flight `HALF_OPEN` recovery concurrency protection, and bounded retry honoring `Retry-After`.
   */
  public async executeStructuredReview(
    request: Omit<LlmReviewGenerationRequest, 'model'> & { model?: string },
  ): Promise<GuardedAiCallResult> {
    if (!this.enabled) {
      return {
        ok: false,
        reason: 'DISABLED',
        errorCode: 'AI_REVIEW_DISABLED',
        message: 'AI review is disabled',
        healthState: this.getHealthState(),
      };
    }

    if (!this.provider || !(request.model?.trim() || this.model)) {
      return {
        ok: false,
        reason: 'PROVIDER_UNAVAILABLE',
        errorCode: 'AI_PROVIDER_CONFIG_MISSING',
        message: 'Gemini provider or model is not configured',
        healthState: this.getHealthState(),
      };
    }

    const effectiveModel = request.model?.trim() || (this.model as string);
    const nowMs = this.now();

    let isHalfOpenOwner = false;
    if (this.circuitState === 'HALF_OPEN') {
      if (this.halfOpenBusy) {
        return {
          ok: false,
          reason: 'PROVIDER_UNAVAILABLE',
          errorCode: 'AI_CIRCUIT_HALF_OPEN_BUSY',
          message: 'Gemini HALF_OPEN recovery probe already in flight; skipping concurrent call',
          healthState: this.getHealthState(),
        };
      }
      this.halfOpenBusy = true;
      isHalfOpenOwner = true;
    } else if (this.circuitState === 'OPEN') {
      if (this.nextRetryAtMs !== null && nowMs < this.nextRetryAtMs) {
        return {
          ok: false,
          reason: 'PROVIDER_UNAVAILABLE',
          errorCode: this.lastErrorCode ?? 'AI_CIRCUIT_OPEN',
          message: 'Gemini circuit breaker is OPEN; skipping external AI call',
          healthState: this.getHealthState(),
        };
      }

      if (this.halfOpenBusy) {
        return {
          ok: false,
          reason: 'PROVIDER_UNAVAILABLE',
          errorCode: 'AI_CIRCUIT_HALF_OPEN_BUSY',
          message: 'Gemini HALF_OPEN recovery probe already in flight; skipping concurrent call',
          healthState: this.getHealthState(),
        };
      }

      this.circuitState = 'HALF_OPEN';
      this.halfOpenBusy = true;
      isHalfOpenOwner = true;
      this.emitStateChange();
    }

    const maxAttempts = isHalfOpenOwner ? 1 : 1 + this.maxTransientRetries;

    try {
      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        if (request.signal?.aborted) {
          return {
            ok: false,
            reason: 'ABORTED',
            errorCode: 'GEMINI_REQUEST_ABORTED',
            message: 'AI review aborted by processing deadline',
            healthState: this.getHealthState(),
          };
        }

        try {
          const result = await this.provider.generateStructuredReview({
            ...request,
            model: effectiveModel,
          });
          this.recordSuccess();
          return { ok: true, result };
        } catch (err) {
          const classified =
            err instanceof GeminiProviderError
              ? err.classified
              : classifyGeminiProviderError(err, request.signal, this.now());

          if (classified.isCallerAbort) {
            return {
              ok: false,
              reason: 'ABORTED',
              errorCode: classified.code,
              message: classified.sanitizedMessage,
              healthState: this.getHealthState(),
            };
          }

          const providerRetryAfterMs =
            classified.retryAfterSeconds !== undefined
              ? Math.min(MAX_RETRY_AFTER_MS, Math.max(0, classified.retryAfterSeconds * 1000))
              : undefined;

          const currentCircuit = this.recordFailure(classified, isHalfOpenOwner);

          const retryAfterWithinInCallLimit =
            providerRetryAfterMs === undefined ||
            providerRetryAfterMs <= this.maxInCallRetryDelayMs;

          const canRetry =
            !isHalfOpenOwner &&
            attempt < maxAttempts &&
            classified.retryableForGeneration &&
            currentCircuit !== 'OPEN' &&
            retryAfterWithinInCallLimit;

          if (canRetry) {
            const backoffMs = this.computeRetryDelayMs(attempt, classified.retryAfterSeconds);
            try {
              await this.sleep(backoffMs, request.signal);
            } catch {
              return {
                ok: false,
                reason: 'ABORTED',
                errorCode: 'GEMINI_REQUEST_ABORTED',
                message: 'AI review backoff sleep aborted by processing deadline',
                healthState: this.getHealthState(),
              };
            }
            continue;
          }

          const unavailable =
            classified.countsTowardCircuit || currentCircuit === 'OPEN' || classified.isTimeout;

          return {
            ok: false,
            reason: unavailable ? 'PROVIDER_UNAVAILABLE' : 'FAILED',
            errorCode: classified.code,
            message: classified.sanitizedMessage,
            healthState: this.getHealthState(),
          };
        }
      }

      return {
        ok: false,
        reason: 'PROVIDER_UNAVAILABLE',
        errorCode: this.lastErrorCode ?? 'GEMINI_UNAVAILABLE',
        message: 'Gemini request failed after bounded retries',
        healthState: this.getHealthState(),
      };
    } finally {
      if (isHalfOpenOwner) {
        this.halfOpenBusy = false;
      }
    }
  }

  private computeRetryDelayMs(attempt: number, retryAfterSeconds?: number): number {
    if (retryAfterSeconds !== undefined && retryAfterSeconds >= 0) {
      // Honor explicit provider Retry-After up to the bounded parser ceiling without clamping to local backoff.
      return Math.min(MAX_RETRY_AFTER_MS, Math.max(50, retryAfterSeconds * 1000));
    }
    const exp = Math.min(this.maxCooldownMs, this.transientRetryBaseMs * Math.pow(2, attempt - 1));
    return exp;
  }

  private recordSuccess(): void {
    this.consecutiveFailures = 0;
    this.openExponent = 0;
    this.circuitState = 'CLOSED';
    this.status = 'healthy';
    this.lastVerifiedAt = new Date(this.now()).toISOString();
    this.nextRetryAtMs = null;
    this.lastErrorCode = null;
    this.emitStateChange();
  }

  private recordFailure(
    classified: ClassifiedGeminiError,
    wasHalfOpenAttempt = this.circuitState === 'HALF_OPEN',
  ): AiCircuitState {
    if (classified.isCallerAbort) {
      return this.circuitState;
    }

    this.lastErrorCode = classified.code;

    if (!classified.countsTowardCircuit) {
      // Non-outage request/schema rejection keeps healthy circuit intact while recording error visibility.
      this.emitStateChange();
      return this.circuitState;
    }

    this.consecutiveFailures += 1;

    const retryAfterMs =
      classified.retryAfterSeconds !== undefined
        ? Math.min(MAX_RETRY_AFTER_MS, Math.max(0, classified.retryAfterSeconds * 1000))
        : 0;

    const shouldOpen =
      wasHalfOpenAttempt ||
      classified.openCircuitImmediately ||
      this.consecutiveFailures >= this.failureThreshold ||
      retryAfterMs > this.maxInCallRetryDelayMs;

    if (shouldOpen) {
      const nowMs = this.now();
      let cooldownMs: number;
      if (classified.openCircuitImmediately) {
        cooldownMs = Math.max(this.maxCooldownMs, retryAfterMs);
      } else {
        // Keep local exponential backoff bounded at maxCooldownMs, while never retrying earlier than provider Retry-After.
        const expDelay = Math.min(
          this.maxCooldownMs,
          this.initialCooldownMs * Math.pow(2, this.openExponent),
        );
        cooldownMs = Math.max(expDelay, retryAfterMs);
        this.openExponent = Math.min(this.openExponent + 1, 10);
      }

      this.circuitState = 'OPEN';
      this.status = 'degraded';
      this.nextRetryAtMs = nowMs + cooldownMs;
    } else {
      this.status = 'degraded';
    }

    this.logger.warn(
      {
        errorCode: classified.code,
        httpStatus: classified.httpStatus,
        circuitState: this.circuitState,
        consecutiveFailures: this.consecutiveFailures,
        nextRetryAt:
          this.nextRetryAtMs !== null ? new Date(this.nextRetryAtMs).toISOString() : null,
      },
      'Gemini AI availability degraded (non-fatal)',
    );

    this.emitStateChange();
    return this.circuitState;
  }
}
