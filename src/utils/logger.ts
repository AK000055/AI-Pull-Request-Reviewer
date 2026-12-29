import pino, { type DestinationStream, type Logger, type LoggerOptions } from 'pino';
import { sanitizeBigIntsForJson } from './bigint.js';
import { buildSanitizedStack, sanitizeErrorForPersistence } from './error-sanitizer.js';

const BASE_SECRET_KEYS = [
  'token',
  'privateKey',
  'githubPrivateKey',
  'apiKey',
  'geminiApiKey',
  'secret',
  'webhookSecret',
  'password',
  'databaseUrl',
  'redisUrl',
] as const;

export const REDACTED_PATHS: string[] = [
  'headers.authorization',
  'headers["x-hub-signature-256"]',
  'headers["x-goog-api-key"]',
  'headers.cookie',
  'req.headers.authorization',
  'req.headers["x-hub-signature-256"]',
  'req.headers["x-goog-api-key"]',
  'req.headers.cookie',
  ...BASE_SECRET_KEYS,
  ...BASE_SECRET_KEYS.map((key) => `*.${key}`),
  ...BASE_SECRET_KEYS.map((key) => `*.*.${key}`),
];

export interface CreateLoggerOptions {
  level: string;
  service: 'api' | 'worker' | 'test';
  nodeEnv: string;
  destination?: DestinationStream;
}

export function createLogger(options: CreateLoggerOptions): Logger {
  const isProduction = options.nodeEnv === 'production';

  const pinoOptions: LoggerOptions = {
    level: options.level,
    base: {
      service: options.service,
      env: options.nodeEnv,
    },
    redact: {
      paths: REDACTED_PATHS,
      censor: '[REDACTED]',
    },
    serializers: {
      err(value: unknown) {
        const sanitized = sanitizeErrorForPersistence(value, 500);
        const sanitizedStack = !isProduction
          ? buildSanitizedStack(value, sanitized.message)
          : undefined;
        return {
          type: value instanceof Error ? value.name : 'Error',
          code: sanitized.code,
          message: sanitized.message,
          ...(sanitizedStack ? { stack: sanitizedStack } : {}),
        };
      },
    },
    formatters: {
      level(label) {
        return { level: label };
      },
      log(object) {
        return sanitizeBigIntsForJson(object) as Record<string, unknown>;
      },
    },
    timestamp: pino.stdTimeFunctions.isoTime,
  };

  return options.destination ? pino(pinoOptions, options.destination) : pino(pinoOptions);
}
