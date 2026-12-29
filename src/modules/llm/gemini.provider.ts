import { GoogleGenAI } from '@google/genai';
import { sanitizeErrorForPersistence } from '../../utils/error-sanitizer.js';
import type {
  LlmModelProbeResult,
  LlmProviderTokenUsage,
  LlmReviewGenerationRequest,
  LlmReviewGenerationResult,
  LlmReviewProvider,
} from './llm-provider.interface.js';
import { AI_REVIEW_RESPONSE_JSON_SCHEMA } from './response-schema.js';

export const GEMINI_PROVIDER_NAME = 'google-gemini';
export const MAX_RETRY_AFTER_SECONDS = 3600;

/**
 * Minimal structural subset of `@google/genai`'s `GoogleGenAI` client needed by
 * this adapter, verified against `@google/genai@3.7.0` declarations.
 */
export interface GeminiSdkClientLike {
  models: {
    get: (params: {
      model: string;
      config?: {
        httpOptions?: {
          timeout?: number;
          retryOptions?: { attempts?: number };
        };
        abortSignal?: AbortSignal;
      };
    }) => Promise<{ name?: string; supportedActions?: string[] }>;
  };
  interactions: {
    create: (
      params: {
        model: string;
        input: string;
        system_instruction?: string;
        store?: boolean;
        stream?: false;
        automatic_continuation?: boolean;
        generation_config?: {
          max_output_tokens?: number;
        };
        response_format?: {
          type: 'text';
          mime_type?: 'application/json';
          schema?: Record<string, unknown>;
        };
      },
      options?: {
        timeout_ms?: number;
        retries?: { strategy: 'none' };
        signal?: AbortSignal;
      },
    ) => Promise<GeminiInteractionResponseLike>;
  };
}

export interface GeminiInteractionResponseLike {
  id?: string;
  status?: string;
  output_text?: string;
  steps?: Array<{
    type?: string;
    content?: Array<{ type?: string; text?: string }>;
  }>;
  usage?: {
    total_input_tokens?: number;
    total_output_tokens?: number;
    total_thought_tokens?: number;
    total_tokens?: number;
  };
  errors?: Array<{ code?: string; message?: string }>;
}

export interface ClassifiedGeminiError {
  code: string;
  sanitizedMessage: string;
  httpStatus: number | null;
  retryable: boolean;
  retryableForGeneration: boolean;
  countsTowardCircuit: boolean;
  openCircuitImmediately: boolean;
  isCallerAbort: boolean;
  isTimeout: boolean;
  retryAfterSeconds: number | undefined;
}

function readStatusCode(err: unknown): number | null {
  if (err === null || typeof err !== 'object') {
    return null;
  }
  const candidate = err as { status?: unknown; statusCode?: unknown };
  if (typeof candidate.status === 'number' && Number.isInteger(candidate.status)) {
    return candidate.status;
  }
  if (typeof candidate.statusCode === 'number' && Number.isInteger(candidate.statusCode)) {
    return candidate.statusCode;
  }
  return null;
}

function readHeaderValue(headers: unknown, key: string): string | null {
  if (headers === null || typeof headers !== 'object') {
    return null;
  }
  if ('get' in headers && typeof (headers as { get?: unknown }).get === 'function') {
    const val = (headers as { get: (k: string) => unknown }).get(key);
    return typeof val === 'string' ? val : null;
  }
  const lowerKey = key.toLowerCase();
  for (const [entryKey, entryValue] of Object.entries(headers as Record<string, unknown>)) {
    if (entryKey.toLowerCase() === lowerKey && typeof entryValue === 'string') {
      return entryValue;
    }
  }
  return null;
}

export function parseRetryAfterSeconds(headers: unknown, nowMs = Date.now()): number | undefined {
  const raw = readHeaderValue(headers, 'retry-after');
  if (!raw) {
    return undefined;
  }
  const trimmed = raw.trim();
  if (/^\d+$/.test(trimmed)) {
    const parsed = Number.parseInt(trimmed, 10);
    return Number.isSafeInteger(parsed) && parsed >= 0
      ? Math.min(parsed, MAX_RETRY_AFTER_SECONDS)
      : undefined;
  }
  // Only attempt HTTP-date parsing on RFC date-shaped strings containing weekday/month, year, and HH:MM:SS.
  if (trimmed.includes(':') && /[A-Za-z]{3}/.test(trimmed) && /\d{4}/.test(trimmed)) {
    const dateMs = Date.parse(trimmed);
    if (!Number.isNaN(dateMs)) {
      const deltaSeconds = Math.ceil((dateMs - nowMs) / 1000);
      return Math.max(0, Math.min(deltaSeconds, MAX_RETRY_AFTER_SECONDS));
    }
  }
  return undefined;
}

/**
 * Classifies Gemini SDK, HTTP, transport, timeout, and abort exceptions into sanitized
 * operational categories without leaking API keys or raw payloads.
 */
export function classifyGeminiProviderError(
  err: unknown,
  callerSignal?: AbortSignal,
  nowMs = Date.now(),
): ClassifiedGeminiError {
  const sanitized = sanitizeErrorForPersistence(err, 220);
  const errorName = err instanceof Error ? err.name : '';
  const errorCode =
    err !== null &&
    typeof err === 'object' &&
    'code' in err &&
    typeof (err as { code?: unknown }).code === 'string'
      ? (err as { code: string }).code
      : '';
  const httpStatus = readStatusCode(err);
  const headers =
    err !== null && typeof err === 'object' && 'headers' in err
      ? (err as { headers?: unknown }).headers
      : undefined;
  const retryAfterSeconds = parseRetryAfterSeconds(headers, nowMs);

  if (
    callerSignal?.aborted ||
    errorName === 'APIUserAbortError' ||
    errorName === 'RequestAbortedError'
  ) {
    return {
      code: 'GEMINI_REQUEST_ABORTED',
      sanitizedMessage: 'Gemini request was aborted by caller deadline',
      httpStatus,
      retryable: false,
      retryableForGeneration: false,
      countsTowardCircuit: false,
      openCircuitImmediately: false,
      isCallerAbort: true,
      isTimeout: false,
      retryAfterSeconds: undefined,
    };
  }

  const isTimeoutError =
    errorName === 'RequestTimeoutError' ||
    errorName === 'APIConnectionTimeoutError' ||
    errorName === 'ContinuationTimeoutError' ||
    errorName === 'TimeoutError' ||
    errorName === 'AbortError' ||
    errorCode === 'ETIMEDOUT' ||
    errorCode === 'UND_ERR_CONNECT_TIMEOUT' ||
    errorCode === 'UND_ERR_HEADERS_TIMEOUT';

  if (isTimeoutError) {
    return {
      code: 'GEMINI_TIMEOUT',
      sanitizedMessage: 'Gemini API request timed out',
      httpStatus: httpStatus ?? 408,
      retryable: true,
      // Do not blindly retry ambiguous timeouts during generation to prevent duplicate provider billing.
      retryableForGeneration: false,
      countsTowardCircuit: true,
      openCircuitImmediately: false,
      isCallerAbort: false,
      isTimeout: true,
      retryAfterSeconds,
    };
  }

  if (httpStatus === 429) {
    return {
      code: 'GEMINI_RATE_LIMITED',
      sanitizedMessage: `Gemini API rate limit exceeded: ${sanitized.message}`,
      httpStatus,
      retryable: true,
      retryableForGeneration: true,
      countsTowardCircuit: true,
      openCircuitImmediately: false,
      isCallerAbort: false,
      isTimeout: false,
      retryAfterSeconds,
    };
  }

  if (httpStatus === 401) {
    return {
      code: 'GEMINI_AUTH_ERROR',
      sanitizedMessage: 'Gemini API authentication failed (invalid credentials)',
      httpStatus,
      retryable: false,
      retryableForGeneration: false,
      countsTowardCircuit: true,
      openCircuitImmediately: true,
      isCallerAbort: false,
      isTimeout: false,
      retryAfterSeconds: undefined,
    };
  }

  if (httpStatus === 403) {
    return {
      code: 'GEMINI_PERMISSION_DENIED',
      sanitizedMessage: 'Gemini API permission or billing entitlement denied',
      httpStatus,
      retryable: false,
      retryableForGeneration: false,
      countsTowardCircuit: true,
      openCircuitImmediately: true,
      isCallerAbort: false,
      isTimeout: false,
      retryAfterSeconds: undefined,
    };
  }

  if (httpStatus === 404) {
    return {
      code: 'GEMINI_MODEL_NOT_FOUND',
      sanitizedMessage: 'Configured Gemini model was not found or is unavailable',
      httpStatus,
      retryable: false,
      retryableForGeneration: false,
      countsTowardCircuit: true,
      openCircuitImmediately: true,
      isCallerAbort: false,
      isTimeout: false,
      retryAfterSeconds: undefined,
    };
  }

  if (httpStatus === 400 || httpStatus === 422) {
    return {
      code: 'GEMINI_INVALID_REQUEST',
      sanitizedMessage: `Gemini rejected request parameters or schema: ${sanitized.message}`,
      httpStatus,
      retryable: false,
      retryableForGeneration: false,
      countsTowardCircuit: false,
      openCircuitImmediately: false,
      isCallerAbort: false,
      isTimeout: false,
      retryAfterSeconds: undefined,
    };
  }

  if (
    httpStatus === 408 ||
    httpStatus === 500 ||
    httpStatus === 502 ||
    httpStatus === 503 ||
    httpStatus === 504
  ) {
    return {
      code: httpStatus === 503 ? 'GEMINI_SERVICE_UNAVAILABLE' : 'GEMINI_SERVER_ERROR',
      sanitizedMessage: `Gemini service error (${String(httpStatus)}): ${sanitized.message}`,
      httpStatus,
      retryable: true,
      retryableForGeneration: true,
      countsTowardCircuit: true,
      openCircuitImmediately: false,
      isCallerAbort: false,
      isTimeout: false,
      retryAfterSeconds,
    };
  }

  const isConnectionError =
    errorName === 'APIConnectionError' ||
    errorName === 'ConnectionError' ||
    errorCode === 'ECONNRESET' ||
    errorCode === 'ECONNREFUSED' ||
    errorCode === 'ENOTFOUND' ||
    errorCode === 'EAI_AGAIN' ||
    (err instanceof TypeError && sanitized.message.toLowerCase().includes('fetch'));

  if (isConnectionError) {
    return {
      code: 'GEMINI_CONNECTION_ERROR',
      sanitizedMessage: `Gemini network connection error: ${sanitized.message}`,
      httpStatus,
      retryable: true,
      retryableForGeneration: true,
      countsTowardCircuit: true,
      openCircuitImmediately: false,
      isCallerAbort: false,
      isTimeout: false,
      retryAfterSeconds,
    };
  }

  return {
    code: sanitized.code || 'GEMINI_PROVIDER_ERROR',
    sanitizedMessage: sanitized.message,
    httpStatus,
    retryable: false,
    retryableForGeneration: false,
    countsTowardCircuit: true,
    openCircuitImmediately: false,
    isCallerAbort: false,
    isTimeout: false,
    retryAfterSeconds: undefined,
  };
}

export class GeminiProviderError extends Error {
  public readonly classified: ClassifiedGeminiError;

  constructor(classified: ClassifiedGeminiError, cause?: unknown) {
    super(classified.sanitizedMessage, cause !== undefined ? { cause } : undefined);
    this.name = 'GeminiProviderError';
    this.classified = classified;
  }
}

function extractInteractionText(response: GeminiInteractionResponseLike): string {
  if (typeof response.output_text === 'string' && response.output_text.length > 0) {
    return response.output_text;
  }

  const parts: string[] = [];
  for (const step of response.steps ?? []) {
    if (step.type !== 'model_output') {
      continue;
    }
    for (const block of step.content ?? []) {
      if (block.type === 'text' && typeof block.text === 'string') {
        parts.push(block.text);
      }
    }
  }
  return parts.join('');
}

function extractUsageMetadata(
  usage: GeminiInteractionResponseLike['usage'],
): LlmProviderTokenUsage | undefined {
  if (!usage) {
    return undefined;
  }
  const hasAnyNumeric =
    typeof usage.total_input_tokens === 'number' ||
    typeof usage.total_output_tokens === 'number' ||
    typeof usage.total_thought_tokens === 'number' ||
    typeof usage.total_tokens === 'number';
  if (!hasAnyNumeric) {
    return undefined;
  }
  return {
    ...(typeof usage.total_input_tokens === 'number'
      ? { inputTokens: usage.total_input_tokens }
      : {}),
    ...(typeof usage.total_output_tokens === 'number'
      ? { outputTokens: usage.total_output_tokens }
      : {}),
    ...(typeof usage.total_thought_tokens === 'number'
      ? { thoughtTokens: usage.total_thought_tokens }
      : {}),
    ...(typeof usage.total_tokens === 'number' ? { totalTokens: usage.total_tokens } : {}),
  };
}

export interface CreateGeminiProviderOptions {
  apiKey: string;
  defaultTimeoutMs: number;
  now?: () => number;
  clientFactory?: (options: { apiKey: string; defaultTimeoutMs: number }) => GeminiSdkClientLike;
}

/**
 * `@google/genai@3.7.0` Interactions API adapter (`client.interactions.create`, `store: false`).
 * Strictly stateless, zero tools/grounding/execution, SDK internal retries disabled so the
 * application availability layer handles bounded retry and circuit-breaker policy once.
 */
export class GeminiReviewProvider implements LlmReviewProvider {
  public readonly providerName = GEMINI_PROVIDER_NAME;
  private readonly defaultTimeoutMs: number;
  private readonly now: () => number;
  private readonly client: GeminiSdkClientLike;

  constructor(options: CreateGeminiProviderOptions) {
    const trimmedKey = options.apiKey.trim();
    if (trimmedKey.length === 0) {
      throw new GeminiProviderError({
        code: 'GEMINI_API_KEY_MISSING',
        sanitizedMessage: 'GEMINI_API_KEY is required to construct GeminiReviewProvider',
        httpStatus: null,
        retryable: false,
        retryableForGeneration: false,
        countsTowardCircuit: true,
        openCircuitImmediately: true,
        isCallerAbort: false,
        isTimeout: false,
        retryAfterSeconds: undefined,
      });
    }

    this.defaultTimeoutMs = Math.max(1000, Math.trunc(options.defaultTimeoutMs));
    this.now = options.now ?? (() => Date.now());
    this.client = options.clientFactory
      ? options.clientFactory({ apiKey: trimmedKey, defaultTimeoutMs: this.defaultTimeoutMs })
      : new GoogleGenAI({
          apiKey: trimmedKey,
          httpOptions: {
            timeout: this.defaultTimeoutMs,
            retryOptions: { attempts: 1 },
          },
        });
  }

  public async verifyModelAvailability(params: {
    model: string;
    timeoutMs: number;
    signal?: AbortSignal;
  }): Promise<LlmModelProbeResult> {
    const started = Date.now();
    const effectiveTimeout = Math.max(500, Math.trunc(params.timeoutMs || this.defaultTimeoutMs));

    try {
      params.signal?.throwIfAborted();
      await this.client.models.get({
        model: params.model,
        config: {
          httpOptions: {
            timeout: effectiveTimeout,
            retryOptions: { attempts: 1 },
          },
          ...(params.signal ? { abortSignal: params.signal } : {}),
        },
      });

      return {
        available: true,
        provider: this.providerName,
        model: params.model,
        latencyMs: Date.now() - started,
      };
    } catch (err) {
      const classified = classifyGeminiProviderError(err, params.signal, this.now());
      return {
        available: false,
        provider: this.providerName,
        model: params.model,
        latencyMs: Date.now() - started,
        errorCode: classified.code,
        errorMessage: classified.sanitizedMessage,
        retryable: classified.retryable,
        ...(classified.retryAfterSeconds !== undefined
          ? { retryAfterSeconds: classified.retryAfterSeconds }
          : {}),
      };
    }
  }

  public async generateStructuredReview(
    request: LlmReviewGenerationRequest,
  ): Promise<LlmReviewGenerationResult> {
    const started = Date.now();
    const effectiveTimeout = Math.max(500, Math.trunc(request.timeoutMs || this.defaultTimeoutMs));

    try {
      request.signal?.throwIfAborted();

      // Note: `store: false` opts out of server-side Interaction object retention (55d paid / 1d free),
      // disables `previous_interaction_id` & background mode, and does NOT replace Gemini API data-use terms.
      const response = await this.client.interactions.create(
        {
          model: request.model,
          input: request.input,
          system_instruction: request.systemInstruction,
          store: false,
          stream: false,
          automatic_continuation: false,
          generation_config: {
            max_output_tokens: Math.max(128, Math.trunc(request.maxOutputTokens)),
          },
          response_format: {
            type: 'text',
            mime_type: 'application/json',
            schema: AI_REVIEW_RESPONSE_JSON_SCHEMA,
          },
        },
        {
          timeout_ms: effectiveTimeout,
          // Disable SDK retry loop to avoid stacking duplicate retries above availability/circuit logic.
          retries: { strategy: 'none' },
          ...(request.signal ? { signal: request.signal } : {}),
        },
      );

      const rawStatus = typeof response.status === 'string' ? response.status.trim() : '';
      if (rawStatus !== 'completed') {
        if (rawStatus === '') {
          throw new GeminiProviderError({
            code: 'GEMINI_INTERACTION_STATUS_MISSING',
            sanitizedMessage: 'Gemini interaction response omitted required completion status',
            httpStatus: null,
            retryable: false,
            retryableForGeneration: false,
            countsTowardCircuit: true,
            openCircuitImmediately: false,
            isCallerAbort: false,
            isTimeout: false,
            retryAfterSeconds: undefined,
          });
        }

        const sanitizedStatusTag =
          rawStatus
            .toUpperCase()
            .replace(/[^A-Z0-9]+/g, '_')
            .replace(/^_+|_+$/g, '') || 'UNKNOWN';
        const isOutageFailure =
          rawStatus === 'failed' || rawStatus === 'cancelled' || rawStatus === 'budget_exceeded';
        const code =
          rawStatus === 'incomplete'
            ? 'GEMINI_INCOMPLETE_OUTPUT'
            : `GEMINI_INTERACTION_${sanitizedStatusTag}`;

        throw new GeminiProviderError({
          code,
          sanitizedMessage: `Gemini interaction did not reach completed state (status="${rawStatus.slice(0, 40)}")`,
          httpStatus: null,
          retryable: rawStatus === 'failed',
          retryableForGeneration: false,
          countsTowardCircuit: isOutageFailure,
          openCircuitImmediately: false,
          isCallerAbort: false,
          isTimeout: false,
          retryAfterSeconds: undefined,
        });
      }

      const rawText = extractInteractionText(response);
      const tokenUsage = extractUsageMetadata(response.usage);

      return {
        provider: this.providerName,
        model: request.model,
        rawText,
        interactionStatus: rawStatus,
        latencyMs: Date.now() - started,
        ...(tokenUsage !== undefined ? { tokenUsage } : {}),
      };
    } catch (err) {
      if (err instanceof GeminiProviderError) {
        throw err;
      }
      const classified = classifyGeminiProviderError(err, request.signal, this.now());
      throw new GeminiProviderError(classified, err);
    }
  }
}
