import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { RequestHandler } from 'express';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Logger } from 'pino';
import { pinoHttp } from 'pino-http';

const SAFE_REQUEST_ID_REGEX = /^[a-zA-Z0-9._-]{1,128}$/;

export function resolveRequestId(headerValue: string | string[] | undefined): string {
  const candidate = Array.isArray(headerValue) ? headerValue[0] : headerValue;
  if (typeof candidate === 'string' && SAFE_REQUEST_ID_REGEX.test(candidate)) {
    return candidate;
  }
  return randomUUID();
}

/**
 * Strips query parameters and fragments before normalizing POSIX slashes/segments so
 * query secrets (e.g. ?token=...&api_key=...) never appear in structured logs.
 */
export function extractNormalizedPathname(rawUrl: string | undefined): string {
  if (!rawUrl || rawUrl.trim().length === 0) {
    return '/';
  }

  const beforeQuery = rawUrl.split('?', 1)[0] ?? '/';
  let pathnameOnly = beforeQuery.split('#', 1)[0] ?? '/';

  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(pathnameOnly)) {
    try {
      pathnameOnly = new URL(pathnameOnly).pathname;
    } catch {
      return '/';
    }
  }

  const slashed = pathnameOnly.replace(/\\/g, '/');
  const prefixed = slashed.startsWith('/') ? slashed : `/${slashed}`;
  const normalized = path.posix.normalize(prefixed);

  if (normalized.length > 1 && normalized.endsWith('/')) {
    return normalized.slice(0, -1);
  }
  return normalized.startsWith('/') ? normalized : `/${normalized}`;
}

export function createRequestLoggerMiddleware(logger: Logger): RequestHandler {
  const httpLogger = pinoHttp({
    logger,
    wrapSerializers: false,
    serializers: {
      req(req: IncomingMessage) {
        return {
          id: req.id,
          method: req.method ?? 'UNKNOWN',
          path: extractNormalizedPathname(req.url),
        };
      },
      res(res: ServerResponse) {
        return {
          statusCode: res.statusCode,
        };
      },
    },
    genReqId(req: IncomingMessage, res: ServerResponse): string {
      const requestId = resolveRequestId(req.headers['x-request-id']);
      res.setHeader('X-Request-Id', requestId);
      return requestId;
    },
    customLogLevel(_req, res, err) {
      if (err || res.statusCode >= 500) {
        return 'error';
      }
      if (res.statusCode >= 400) {
        return 'warn';
      }
      return 'info';
    },
    customSuccessMessage(req, res) {
      return `${req.method ?? 'UNKNOWN'} ${extractNormalizedPathname(req.url)} -> ${String(res.statusCode)}`;
    },
    customErrorMessage(req, res) {
      return `${req.method ?? 'UNKNOWN'} ${extractNormalizedPathname(req.url)} errored -> ${String(res.statusCode)}`;
    },
  });

  return (req, res, next) => {
    httpLogger(req, res, next);
  };
}
