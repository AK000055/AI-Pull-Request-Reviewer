import type { Redis } from 'ioredis';
import type { Logger } from 'pino';
import { z } from 'zod';
import type { AiHealthState } from '../types/review.types.js';

export const AI_HEALTH_REDIS_KEY = 'ai_pr_reviewer:ai_health:v1';
export const DEFAULT_AI_HEALTH_SNAPSHOT_TTL_SECONDS = 90;
export const DEFAULT_AI_HEALTH_MAX_AGE_MS = 120_000;

const aiHealthSnapshotPayloadSchema = z.object({
  enabled: z.boolean(),
  status: z.enum(['healthy', 'degraded', 'disabled']),
  model: z.string().nullable(),
  circuitState: z.enum(['CLOSED', 'OPEN', 'HALF_OPEN', 'DISABLED', 'UNINITIALIZED']),
  lastVerifiedAt: z.string().nullable(),
  nextRetryAt: z.string().nullable(),
  lastErrorCode: z.string().max(64).nullable(),
  updatedAt: z.string().min(1),
});

export interface AiHealthRedisClient {
  set: (key: string, value: string, expiryMode: 'EX', ttlSeconds: number) => Promise<unknown>;
  get: (key: string) => Promise<string | null>;
}

/**
 * Publishes sanitized Worker Gemini availability telemetry into Redis with a bounded TTL.
 * Never persists prompts, repository content, credentials, or raw provider exceptions.
 */
export async function publishAiHealthSnapshot(
  redis: Pick<Redis, 'set'> | AiHealthRedisClient,
  state: AiHealthState,
  options: {
    ttlSeconds?: number;
    now?: () => number;
    logger?: Logger;
  } = {},
): Promise<boolean> {
  const ttlSeconds = Math.max(
    10,
    Math.trunc(options.ttlSeconds ?? DEFAULT_AI_HEALTH_SNAPSHOT_TTL_SECONDS),
  );
  const nowIso = new Date((options.now ?? (() => Date.now()))()).toISOString();

  const payload = {
    enabled: state.enabled,
    status: state.status,
    model: state.model,
    circuitState: state.circuitState,
    lastVerifiedAt: state.lastVerifiedAt,
    nextRetryAt: state.nextRetryAt,
    lastErrorCode: state.lastErrorCode ? state.lastErrorCode.slice(0, 64) : null,
    updatedAt: nowIso,
  };

  try {
    await (redis as AiHealthRedisClient).set(
      AI_HEALTH_REDIS_KEY,
      JSON.stringify(payload),
      'EX',
      ttlSeconds,
    );
    return true;
  } catch (err) {
    options.logger?.warn(
      { errorName: err instanceof Error ? err.name : 'Error' },
      'Failed to write Worker AI health snapshot to Redis',
    );
    return false;
  }
}

function buildDisabledState(model: string | undefined): AiHealthState {
  return {
    enabled: false,
    status: 'disabled',
    model: model ?? null,
    circuitState: 'DISABLED',
    lastVerifiedAt: null,
    nextRetryAt: null,
    lastErrorCode: null,
  };
}

function buildDegradedState(model: string | undefined, errorCode: string): AiHealthState {
  return {
    enabled: true,
    status: 'degraded',
    model: model ?? null,
    circuitState: 'UNINITIALIZED',
    lastVerifiedAt: null,
    nextRetryAt: null,
    lastErrorCode: errorCode,
  };
}

/**
 * Reads the latest Worker-published Gemini health snapshot from Redis for `GET /health/ready`.
 * Fails safely:
 * - `AI_REVIEW_ENABLED=false` always reports `disabled`.
 * - Missing, malformed, stale, model-mismatched, or Redis-errored snapshots report `degraded`,
 *   never falsely claiming `healthy`.
 */
export async function readAiHealthSnapshot(
  redis: Pick<Redis, 'get'> | Pick<AiHealthRedisClient, 'get'>,
  aiConfig: { enabled: boolean; model: string | undefined },
  options: {
    maxAgeMs?: number;
    now?: () => number;
  } = {},
): Promise<AiHealthState> {
  if (!aiConfig.enabled) {
    return buildDisabledState(aiConfig.model);
  }

  let rawJson: string | null;
  try {
    rawJson = await redis.get(AI_HEALTH_REDIS_KEY);
  } catch {
    return buildDegradedState(aiConfig.model, 'AI_HEALTH_SNAPSHOT_READ_ERROR');
  }

  if (!rawJson) {
    return buildDegradedState(aiConfig.model, 'AI_HEALTH_SNAPSHOT_MISSING');
  }

  let parsedRaw: unknown;
  try {
    parsedRaw = JSON.parse(rawJson);
  } catch {
    return buildDegradedState(aiConfig.model, 'AI_HEALTH_SNAPSHOT_INVALID');
  }

  const parsed = aiHealthSnapshotPayloadSchema.safeParse(parsedRaw);
  if (!parsed.success) {
    return buildDegradedState(aiConfig.model, 'AI_HEALTH_SNAPSHOT_INVALID');
  }

  const snapshot = parsed.data;
  const maxAgeMs = Math.max(5000, Math.trunc(options.maxAgeMs ?? DEFAULT_AI_HEALTH_MAX_AGE_MS));
  const updatedMs = Date.parse(snapshot.updatedAt);
  const nowMs = (options.now ?? (() => Date.now()))();

  if (Number.isNaN(updatedMs) || nowMs - updatedMs > maxAgeMs) {
    return buildDegradedState(aiConfig.model, 'AI_HEALTH_SNAPSHOT_STALE');
  }

  if (!snapshot.enabled || snapshot.model !== (aiConfig.model ?? null)) {
    return buildDegradedState(aiConfig.model, 'AI_HEALTH_SNAPSHOT_MISMATCH');
  }

  return {
    enabled: snapshot.enabled,
    status: snapshot.status,
    model: snapshot.model,
    circuitState: snapshot.circuitState,
    lastVerifiedAt: snapshot.lastVerifiedAt,
    nextRetryAt: snapshot.nextRetryAt,
    lastErrorCode: snapshot.lastErrorCode,
  };
}
