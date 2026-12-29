import type { ErrorRequestHandler, RequestHandler } from 'express';
import type { Logger } from 'pino';
import { AppError, NotFoundError, ValidationError } from '../../utils/errors.js';
import {
  buildHttpErrorPayload,
  buildSanitizedStack,
  sanitizeErrorForPersistence,
} from '../../utils/error-sanitizer.js';
import { extractNormalizedPathname } from './request-logger.middleware.js';

export const notFoundHandler: RequestHandler = (req, _res, next) => {
  next(new NotFoundError(`Route not found: ${req.method} ${extractNormalizedPathname(req.path)}`));
};

export function createErrorHandlerMiddleware(
  logger: Logger,
  isProduction: boolean,
): ErrorRequestHandler {
  return (err: unknown, req, res, next) => {
    if (res.headersSent) {
      next(err);
      return;
    }

    const normalizedError = normalizeExpressBodyError(err);
    const requestId = typeof req.id === 'string' ? req.id : undefined;
    const { statusCode, body } = buildHttpErrorPayload(normalizedError, isProduction, requestId);

    const sanitized = sanitizeErrorForPersistence(normalizedError, 300);
    const sanitizedStack = !isProduction
      ? buildSanitizedStack(normalizedError, sanitized.message)
      : undefined;
    const logFields = {
      requestId,
      method: req.method,
      path: extractNormalizedPathname(req.path),
      statusCode,
      errorCode: sanitized.code,
      message: sanitized.message,
      ...(sanitizedStack ? { stack: sanitizedStack } : {}),
    };

    if (statusCode >= 500) {
      logger.error(logFields, 'Unhandled server error');
    } else {
      logger.warn(logFields, 'Handled client request error');
    }

    res.status(statusCode).json(body);
  };
}

function normalizeExpressBodyError(err: unknown): unknown {
  if (err instanceof AppError) {
    return err;
  }

  if (err !== null && typeof err === 'object') {
    const record = err as Record<string, unknown>;
    if (record['type'] === 'entity.too.large') {
      return new AppError('Request payload exceeds configured limit', {
        statusCode: 413,
        code: 'PAYLOAD_TOO_LARGE',
        isRetryable: false,
        exposeMessage: true,
        cause: err,
      });
    }
    if (record['type'] === 'entity.parse.failed' && err instanceof SyntaxError) {
      return new ValidationError('Malformed JSON payload', err);
    }
    if (record['type'] === 'encoding.unsupported' || record['type'] === 'charset.unsupported') {
      return new AppError('Unsupported webhook content encoding or charset', {
        statusCode: 415,
        code: 'UNSUPPORTED_MEDIA_TYPE',
        isRetryable: false,
        exposeMessage: true,
        cause: err,
      });
    }
  }

  return err;
}
