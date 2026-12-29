import express, { Router, type RequestHandler } from 'express';
import {
  assertIdentityContentEncoding,
  assertStrictJsonContentType,
} from '../../modules/github/webhook-signature.js';
import { AppError, ServiceUnavailableError, ValidationError } from '../../utils/errors.js';
import {
  createWebhookController,
  type WebhookControllerDependencies,
} from '../controllers/webhook.controller.js';

const DEFAULT_MAX_WEBHOOK_INFLIGHT_BYTES = 104_857_600;

export interface WebhookBudgetSnapshot {
  activeRequests: number;
  inflightBytes: number;
  maxConcurrentRequests: number;
  maxBodyBytes: number;
  maxInflightBytes: number;
}

export interface WebhookBudgetReservation {
  reservedBytes: number;
  release: () => void;
}

/**
 * Enforces both request concurrency limits and a weighted aggregate in-flight byte cap
 * before Express reads raw webhook bodies into memory.
 */
export class WebhookInflightBudget {
  private readonly maxConcurrentRequests: number;
  private readonly maxBodyBytes: number;
  private readonly maxInflightBytes: number;
  private activeRequests = 0;
  private inflightBytes = 0;

  constructor(options: {
    maxConcurrentRequests: number;
    maxBodyBytes: number;
    maxInflightBytes: number;
  }) {
    this.maxConcurrentRequests = options.maxConcurrentRequests;
    this.maxBodyBytes = options.maxBodyBytes;
    this.maxInflightBytes = options.maxInflightBytes;
  }

  public getSnapshot(): WebhookBudgetSnapshot {
    return {
      activeRequests: this.activeRequests,
      inflightBytes: this.inflightBytes,
      maxConcurrentRequests: this.maxConcurrentRequests,
      maxBodyBytes: this.maxBodyBytes,
      maxInflightBytes: this.maxInflightBytes,
    };
  }

  /**
   * Reserves capacity prior to reading the request stream.
   * Uses validated Content-Length when trustworthy (no Transfer-Encoding), otherwise
   * reserves the configured maximum per-request body allowance.
   */
  public tryReserve(headers: {
    contentLength: string | string[] | undefined;
    transferEncoding: string | string[] | undefined;
  }):
    | { ok: true; reservation: WebhookBudgetReservation }
    | { ok: false; reason: 'concurrency_limit' | 'memory_budget_exceeded' } {
    const bytesToReserve = this.resolveBytesToReserve(headers);

    if (this.activeRequests >= this.maxConcurrentRequests) {
      return { ok: false, reason: 'concurrency_limit' };
    }

    if (this.inflightBytes + bytesToReserve > this.maxInflightBytes) {
      return { ok: false, reason: 'memory_budget_exceeded' };
    }

    this.activeRequests += 1;
    this.inflightBytes += bytesToReserve;

    let released = false;
    const release = (): void => {
      if (released) {
        return;
      }
      released = true;
      this.activeRequests = Math.max(0, this.activeRequests - 1);
      this.inflightBytes = Math.max(0, this.inflightBytes - bytesToReserve);
    };

    return {
      ok: true,
      reservation: {
        reservedBytes: bytesToReserve,
        release,
      },
    };
  }

  private resolveBytesToReserve(headers: {
    contentLength: string | string[] | undefined;
    transferEncoding: string | string[] | undefined;
  }): number {
    const hasTransferEncoding =
      headers.transferEncoding !== undefined &&
      (Array.isArray(headers.transferEncoding)
        ? headers.transferEncoding.some((v) => v.trim().length > 0)
        : headers.transferEncoding.trim().length > 0);

    if (headers.contentLength === undefined) {
      return this.maxBodyBytes;
    }

    if (Array.isArray(headers.contentLength)) {
      if (headers.contentLength.length !== 1) {
        throw new ValidationError('Conflicting Content-Length headers');
      }
    }

    const rawLength = Array.isArray(headers.contentLength)
      ? headers.contentLength[0]
      : headers.contentLength;
    const trimmed = rawLength?.trim() ?? '';
    if (!/^\d+$/.test(trimmed)) {
      throw new ValidationError('Invalid Content-Length header');
    }

    const declaredLength = Number.parseInt(trimmed, 10);
    if (!Number.isSafeInteger(declaredLength) || declaredLength < 0) {
      throw new ValidationError('Invalid Content-Length header');
    }

    if (declaredLength > this.maxBodyBytes) {
      throw new AppError('Webhook payload exceeds configured limit', {
        statusCode: 413,
        code: 'PAYLOAD_TOO_LARGE',
        isRetryable: false,
        exposeMessage: true,
      });
    }

    // Transfer-Encoding overrides Content-Length framing, so fall back to conservative max reservation.
    return hasTransferEncoding ? this.maxBodyBytes : declaredLength;
  }
}

export interface WebhookRouterDependencies extends WebhookControllerDependencies {
  maxBodyBytes: number;
  maxConcurrentRequests: number;
  maxInflightBytes?: number;
  inflightBudget?: WebhookInflightBudget;
}

/**
 * Validates HTTP framing (no compression, strict application/json) and acquires a
 * weighted concurrency + in-flight byte reservation BEFORE Express buffers raw bytes.
 */
function createWebhookAdmissionMiddleware(budget: WebhookInflightBudget): RequestHandler {
  return (req, res, next) => {
    try {
      assertIdentityContentEncoding(req.headers['content-encoding']);
      assertStrictJsonContentType(req.headers['content-type']);

      const reservationResult = budget.tryReserve({
        contentLength: req.headers['content-length'],
        transferEncoding: req.headers['transfer-encoding'],
      });

      if (!reservationResult.ok) {
        res.setHeader('Retry-After', '5');
        const message =
          reservationResult.reason === 'memory_budget_exceeded'
            ? 'Webhook in-flight memory budget exceeded'
            : 'Too many concurrent webhook requests';
        next(new ServiceUnavailableError(message));
        return;
      }

      const { release } = reservationResult.reservation;
      res.once('finish', release);
      res.once('close', release);
      req.once('error', release);
      req.once('aborted', release);

      try {
        next();
      } catch (downstreamErr) {
        release();
        next(downstreamErr);
      }
    } catch (err) {
      next(err);
    }
  };
}

/**
 * Ensures empty requests with zero declared body still provide a raw Buffer (empty)
 * for uniform constant-time HMAC signature verification.
 */
const normalizeEmptyRawBufferMiddleware: RequestHandler = (req, _res, next) => {
  if (req.body === undefined && !req.headers['transfer-encoding']) {
    const len = req.headers['content-length'];
    if (len === undefined || (typeof len === 'string' && len.trim() === '0')) {
      req.body = Buffer.alloc(0);
    }
  }
  next();
};

/**
 * Mounts POST /webhooks/github with strict raw wire-byte capture (`inflate: false`,
 * `application/json` required) so JSON parsing never runs before HMAC-SHA256 verification.
 */
export function createWebhookRouter(deps: WebhookRouterDependencies): Router {
  const router = Router();
  const controller = createWebhookController(deps);
  const budget =
    deps.inflightBudget ??
    new WebhookInflightBudget({
      maxConcurrentRequests: deps.maxConcurrentRequests,
      maxBodyBytes: deps.maxBodyBytes,
      maxInflightBytes: deps.maxInflightBytes ?? DEFAULT_MAX_WEBHOOK_INFLIGHT_BYTES,
    });

  router.post(
    '/github',
    createWebhookAdmissionMiddleware(budget),
    express.raw({
      inflate: false,
      type: () => true,
      limit: deps.maxBodyBytes,
    }),
    normalizeEmptyRawBufferMiddleware,
    controller.ingest,
  );

  return router;
}
