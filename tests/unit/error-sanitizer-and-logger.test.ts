import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { AppError, ValidationError } from '../../src/utils/errors.js';
import {
  buildHttpErrorPayload,
  buildSanitizedStack,
  sanitizeErrorForPersistence,
} from '../../src/utils/error-sanitizer.js';
import { createLogger, REDACTED_PATHS } from '../../src/utils/logger.js';

describe('sanitizeErrorForPersistence', () => {
  it('redacts credentials, API keys, signatures, PEM blocks, and file paths and bounds length', () => {
    const err = new Error(
      'Failed connecting mysql://admin:superSecretPass@db.internal:3306/app with Bearer ghp_abcdefghijklmnopqrstuvwxyz123456 and key AIzaSyD1234567890123456789012345 sha256=abcdef0123456789abcdef\n    at connect (/app/src/db.ts:10:5)',
    );

    const sanitized = sanitizeErrorForPersistence(err, 220);

    expect(sanitized.message).not.toContain('superSecretPass');
    expect(sanitized.message).not.toContain('ghp_abcdefghijklmnopqrstuvwxyz123456');
    expect(sanitized.message).not.toContain('AIzaSyD1234567890123456789012345');
    expect(sanitized.message).not.toContain('abcdef0123456789abcdef');
    expect(sanitized.message).not.toContain('/app/src/db.ts');
    expect(sanitized.message.length).toBeLessThanOrEqual(220);
  });

  it('redacts redis credentials, query-string keys, headers, and quoted secrets while preserving field prefixes', () => {
    const err = new Error(
      'DATABASE_URL: Invalid URL; redis://:redisPass123@cache.internal:6379 https://api.example.com/v1?key=AIzaQuerySecret123456789012345&token=tok_abc webhook_secret="space secret value" x-goog-api-key: rawHeaderSecret',
    );

    const sanitized = sanitizeErrorForPersistence(err, 500);

    expect(sanitized.message).toContain('DATABASE_URL: Invalid URL');
    expect(sanitized.message).not.toContain('redisPass123');
    expect(sanitized.message).not.toContain('AIzaQuerySecret123456789012345');
    expect(sanitized.message).not.toContain('tok_abc');
    expect(sanitized.message).not.toContain('space secret value');
    expect(sanitized.message).not.toContain('rawHeaderSecret');
  });
});

describe('buildHttpErrorPayload', () => {
  it('hides internal error internals in production while keeping safe ValidationError messages', () => {
    const internal = new AppError('Database password=secret exploded', {
      statusCode: 500,
      code: 'DB_FAIL',
      exposeMessage: false,
    });
    const prodPayload = buildHttpErrorPayload(internal, true, 'req-1');
    expect(prodPayload.statusCode).toBe(500);
    expect(prodPayload.body.error).toEqual({
      code: 'DB_FAIL',
      message: 'Internal server error',
      requestId: 'req-1',
    });

    const validation = new ValidationError('Missing header');
    const validationPayload = buildHttpErrorPayload(validation, true, 'req-2');
    expect(validationPayload.statusCode).toBe(400);
    expect(validationPayload.body.error.message).toBe('Missing header');
  });
});

describe('Pino redaction and BigInt safety', () => {
  it('redacts configured secret fields and safely formats bigint values', () => {
    const chunks: string[] = [];
    const destination = new Writable({
      write(chunk, _encoding, callback) {
        chunks.push(chunk.toString());
        callback();
      },
    });

    const logger = createLogger({
      level: 'info',
      service: 'test',
      nodeEnv: 'production',
      destination,
    });

    expect(REDACTED_PATHS).toContain('redisUrl');
    expect(REDACTED_PATHS).toContain('webhookSecret');
    expect(REDACTED_PATHS).toContain('headers["x-goog-api-key"]');

    logger.error(
      {
        token: 'ghs_secret_token',
        privateKey: '-----BEGIN RSA PRIVATE KEY-----',
        apiKey: 'AIzaTestSecretKey1234567890123456',
        redisUrl: 'redis://:redisTopSecret@redis.internal:6379',
        webhookSecret: 'whsec_top_secret',
        installationId: 123456789012345n,
        headers: {
          authorization: 'Bearer topsecret',
          'x-hub-signature-256': 'sha256=deadbeef',
          'x-goog-api-key': 'goog-top-secret-key',
        },
        err: new Error('Connect failed mysql://user:dbSecretPass@mysql.internal:3306/app'),
      },
      'Redaction check',
    );

    const rawOutput = chunks.join('');
    const parsed = JSON.parse(rawOutput) as Record<string, unknown>;
    expect(parsed['token']).toBe('[REDACTED]');
    expect(parsed['privateKey']).toBe('[REDACTED]');
    expect(parsed['apiKey']).toBe('[REDACTED]');
    expect(parsed['redisUrl']).toBe('[REDACTED]');
    expect(parsed['webhookSecret']).toBe('[REDACTED]');
    expect(parsed['installationId']).toBe('123456789012345');
    expect(parsed['headers']).toEqual({
      authorization: '[REDACTED]',
      'x-hub-signature-256': '[REDACTED]',
      'x-goog-api-key': '[REDACTED]',
    });

    const loggedErr = parsed['err'] as Record<string, unknown>;
    expect(loggedErr['message']).toBe(
      'Connect failed mysql://[REDACTED_SECRET]@mysql.internal:3306/app',
    );
    expect(loggedErr['stack']).toBeUndefined();

    expect(rawOutput).not.toContain('redisTopSecret');
    expect(rawOutput).not.toContain('whsec_top_secret');
    expect(rawOutput).not.toContain('goog-top-secret-key');
    expect(rawOutput).not.toContain('dbSecretPass');
    expect(rawOutput).not.toContain('topsecret');
  });
});

describe('Structured secret-aware error sanitization (Milestone 7.1)', () => {
  it('redacts GitHub fragments, MySQL passwords with @, Redis passwords, Gemini keys, and Unicode/BIDI obfuscation', () => {
    const err = new Error(
      'g\u200Bhp_1234567890 mysql://admin:p@ss@db.internal:3306/app rediss://:redisSec123@cache.internal:6380 GEMINI_API_KEY=AIzaSyD1234567890123456789012345 \uFF47\uFF48\uFF50\uFF3F1234567890abcdef',
    );
    const sanitized = sanitizeErrorForPersistence(err, 500);
    expect(sanitized.safe).toBe(true);
    expect(sanitized.message).not.toContain('ghp_1234567890');
    expect(sanitized.message).not.toContain('p@ss');
    expect(sanitized.message).not.toContain('redisSec123');
    expect(sanitized.message).not.toContain('AIzaSyD1234567890123456789012345');
    expect(sanitized.message).not.toContain('1234567890abcdef');
    expect(sanitized.message).not.toContain('\u200B');
  });

  it('redacts terminated multiline PEM and fails closed on unterminated PEM in message, stack, or nested cause', () => {
    const terminatedPem = new Error(
      'Key load failed\n-----BEGIN PRIVATE KEY-----\nMIIEowIBAAKCAQEA0123456789abcdefghijklmnopqrstuvwxyzABCDEF\n-----END PRIVATE KEY-----\nend',
    );
    const terminatedRes = sanitizeErrorForPersistence(terminatedPem, 500);
    expect(terminatedRes.safe).toBe(true);
    expect(terminatedRes.message).not.toContain('MIIEowIBAAKCAQEA');
    expect(terminatedRes.message).toContain('[REDACTED_PRIVATE_KEY]');

    const unterminatedErr = Object.assign(
      new Error(
        '/// -----BEGIN PRIVATE KEY-----\n/// MIIEowIBAAKCAQEA0123456789abcdefghijklmnopqrstuvwxyzABCDEF\n/// prose 1\n/// prose 2\n/// prose 3\n/// prose 4\n/// prose 5\n/// prose 6\n/// prose 7\n/// tailFragment',
      ),
      { code: 'RETRYABLE_ERROR' },
    );
    const unsafeRes = sanitizeErrorForPersistence(unterminatedErr, 500);
    expect(unsafeRes.safe).toBe(false);
    expect(unsafeRes.code).toBe('RETRYABLE_ERROR');
    expect(unsafeRes.message).not.toContain('MIIEowIBAAKCAQEA');
    expect(unsafeRes.message).not.toContain('tailFragment');

    const stackPemErr = new Error('ok');
    stackPemErr.stack =
      'Error: ok\n-----BEGIN PRIVATE KEY-----\nMIIEowIBAAKCAQEA0123456789abcdefghijklmnopqrstuvwxyzABCDEF\n    at secretFn (/app/src/a.ts:1:1)';
    expect(buildSanitizedStack(stackPemErr, 'ok')).toBeUndefined();

    const nestedKeyCause = new Error('outer failure', {
      cause: new Error('API key AIzaSyD1234567890123456789012345 rejected'),
    });
    const nestedKeyRes = sanitizeErrorForPersistence(nestedKeyCause, 500);
    expect(nestedKeyRes.message).not.toContain('AIzaSyD1234567890123456789012345');

    const nestedUnsafeCause = new Error('outer failure', { cause: unterminatedErr });
    const nestedUnsafeRes = sanitizeErrorForPersistence(nestedUnsafeCause, 500);
    expect(nestedUnsafeRes.safe).toBe(false);
    expect(nestedUnsafeRes.message).not.toContain('MIIEowIBAAKCAQEA');
  });

  it('handles oversized, circular, and malformed throwing errors safely while preserving retry error codes', () => {
    const oversized = new Error(`${'a'.repeat(40_000)} ghp_secretTail1234567890abcdef`);
    const oversizedRes = sanitizeErrorForPersistence(oversized, 200);
    expect(oversizedRes.message.length).toBeLessThanOrEqual(200);
    expect(oversizedRes.message).not.toContain('ghp_secretTail');

    const circularA: { message: string; code: string; cause?: unknown } = {
      message: 'redis://:secretPass@redis:6379 failed',
      code: 'ETIMEDOUT',
    };
    circularA.cause = circularA;
    const circularRes = sanitizeErrorForPersistence(circularA, 300);
    expect(circularRes.code).toBe('ETIMEDOUT');
    expect(circularRes.message).not.toContain('secretPass');

    const throwingObj = Object.defineProperty({}, 'message', {
      get() {
        throw new Error('getter blew up with ghp_secretGetter1234567890');
      },
    });
    const malformedRes = sanitizeErrorForPersistence(throwingObj, 300);
    expect(malformedRes.code).toBe('INTERNAL_ERROR');
    expect(malformedRes.message).not.toContain('ghp_secretGetter');
    expect(sanitizeErrorForPersistence(null).code).toBe('INTERNAL_ERROR');
  });

  it('redacts before truncation across 500-char and 32KB boundaries, JSON secrets, deep causes, and Bearer headers (M7.1.1)', () => {
    // Secret spanning output truncation boundary (chars 490..530) MUST be redacted before slicing.
    const spanning = new Error(
      `${'x'.repeat(490)}Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.secretSigPart`,
    );
    const spanRes = sanitizeErrorForPersistence(spanning, 500);
    expect(spanRes.safe).toBe(true);
    expect(spanRes.message.length).toBeLessThanOrEqual(500);
    expect(spanRes.message).not.toContain('eyJhbGciOi');
    expect(spanRes.message).not.toContain('secretSigPart');

    // JSON secret fields & unclosed quote at 32,768 input ceiling
    const jsonErr = new Error(
      'Upstream failed {"password":"ultraSecretJsonPass","apiKey":"AIzaJsonKey12345678901234567890"}',
    );
    const jsonRes = sanitizeErrorForPersistence(jsonErr, 500);
    expect(jsonRes.safe).toBe(true);
    expect(jsonRes.message).not.toContain('ultraSecretJsonPass');
    expect(jsonRes.message).not.toContain('AIzaJsonKey12345678901234567890');

    const unclosedAtCeiling = new Error(`${'y'.repeat(32_750)}password="splitSecret`);
    const unclosedRes = sanitizeErrorForPersistence(unclosedAtCeiling, 32_768);
    expect(unclosedRes.message).not.toContain('splitSecret');

    const splitPemAtCeiling = new Error(`${'z'.repeat(32_760)}-----BEGIN`);
    const splitPemRes = sanitizeErrorForPersistence(splitPemAtCeiling, 500);
    expect(splitPemRes.safe).toBe(false);
    expect(splitPemRes.message).not.toContain('-----BEGIN');

    // Deeply nested causes: depth 4 unsafe cause fails closed; depth 6 secret never appears in output.
    const unsafeCausePayload =
      '/// -----BEGIN PRIVATE KEY-----\n/// MIIEowIBAAKCAQEA0123456789abcdefghijklmnopqrstuvwxyzABCDEF\n/// prose 1\n/// prose 2\n/// prose 3\n/// prose 4\n/// prose 5\n/// prose 6\n/// prose 7\n/// tailFragment';
    const deepUnsafe = new Error('d0', {
      cause: new Error('d1', {
        cause: new Error('d2', {
          cause: new Error('d3', {
            cause: new Error(unsafeCausePayload),
          }),
        }),
      }),
    });
    const deepUnsafeRes = sanitizeErrorForPersistence(deepUnsafe, 500);
    expect(deepUnsafeRes.safe).toBe(false);
    expect(deepUnsafeRes.message).not.toContain('MIIEowIBAAKCAQEA');
    expect(deepUnsafeRes.message).not.toContain('tailFragment');

    const veryDeep = new Error('top', {
      cause: new Error('c1', {
        cause: new Error('c2', {
          cause: new Error('c3', {
            cause: new Error('c4', {
              cause: new Error('c5 ghp_hiddenBeyondDepth1234567890'),
            }),
          }),
        }),
      }),
    });
    const veryDeepRes = sanitizeErrorForPersistence(veryDeep, 500);
    expect(veryDeepRes.message).not.toContain('ghp_hiddenBeyondDepth');
  });
});
