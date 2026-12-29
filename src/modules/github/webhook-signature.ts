import { createHmac, timingSafeEqual } from 'node:crypto';
import { AppError, ServiceUnavailableError, ValidationError } from '../../utils/errors.js';

const SIGNATURE_HEADER_REGEX = /^sha256=([a-fA-F0-9]{64})$/;
const SAFE_EVENT_HEADER_REGEX = /^[a-zA-Z0-9_.-]{1,64}$/;
const SAFE_DELIVERY_HEADER_REGEX = /^[a-zA-Z0-9._-]{1,128}$/;

export class WebhookSignatureError extends AppError {
  constructor(message = 'Invalid GitHub webhook signature') {
    super(message, {
      statusCode: 401,
      code: 'INVALID_SIGNATURE',
      isRetryable: false,
      exposeMessage: true,
    });
  }
}

export class UnsupportedWebhookMediaError extends AppError {
  constructor(message: string) {
    super(message, {
      statusCode: 415,
      code: 'UNSUPPORTED_MEDIA_TYPE',
      isRetryable: false,
      exposeMessage: true,
    });
  }
}

/**
 * Rejects compressed HTTP Content-Encoding (gzip/deflate/br/zstd/etc.) so automatic decompression
 * can never alter the exact wire bytes covered by GitHub's HMAC-SHA256 signature.
 */
export function assertIdentityContentEncoding(
  contentEncodingHeader: string | string[] | undefined,
): void {
  if (contentEncodingHeader === undefined) {
    return;
  }

  const rawValues = Array.isArray(contentEncodingHeader)
    ? contentEncodingHeader
    : [contentEncodingHeader];

  for (const entry of rawValues) {
    const tokens = entry
      .split(',')
      .map((part) => part.trim().toLowerCase())
      .filter((part) => part.length > 0);
    for (const token of tokens) {
      if (token !== 'identity') {
        throw new UnsupportedWebhookMediaError(
          'Compressed webhook Content-Encoding is not supported; raw identity bytes required',
        );
      }
    }
  }
}

/**
 * Enforces application/json webhook Content-Type (optionally charset=utf-8) before body parsing.
 */
export function assertStrictJsonContentType(
  contentTypeHeader: string | string[] | undefined,
): void {
  if (contentTypeHeader === undefined || Array.isArray(contentTypeHeader)) {
    throw new UnsupportedWebhookMediaError('Webhook Content-Type must be application/json');
  }

  const parts = contentTypeHeader.split(';');
  const mediaEssence = parts[0]?.trim().toLowerCase();
  if (mediaEssence !== 'application/json') {
    throw new UnsupportedWebhookMediaError('Webhook Content-Type must be application/json');
  }

  for (const param of parts.slice(1)) {
    const trimmed = param.trim();
    if (trimmed.length === 0) {
      continue;
    }
    const eqIndex = trimmed.indexOf('=');
    if (eqIndex <= 0) {
      continue;
    }
    const key = trimmed.slice(0, eqIndex).trim().toLowerCase();
    const rawVal = trimmed.slice(eqIndex + 1).trim();
    const unquoted =
      rawVal.startsWith('"') && rawVal.endsWith('"') && rawVal.length >= 2
        ? rawVal.slice(1, -1)
        : rawVal;
    if (
      key === 'charset' &&
      unquoted.toLowerCase() !== 'utf-8' &&
      unquoted.toLowerCase() !== 'utf8'
    ) {
      throw new UnsupportedWebhookMediaError('Webhook Content-Type charset must be utf-8');
    }
  }
}

export interface VerifiedWebhookHeaders {
  eventName: string;
  deliveryId: string;
  signature256: string;
}

export interface VerifySignatureOptions {
  rawBody: unknown;
  signatureHeader: string | string[] | undefined;
  secret: string | undefined;
}

/**
 * Verifies GitHub X-Hub-Signature-256 strictly against untouched raw request Buffer bytes
 * using SHA-256 HMAC and constant-time crypto.timingSafeEqual comparison.
 */
export function verifyGitHubWebhookSignature(options: VerifySignatureOptions): string {
  if (!options.secret || options.secret.length === 0) {
    throw new ServiceUnavailableError('Webhook secret is not configured');
  }

  if (!Buffer.isBuffer(options.rawBody)) {
    throw new WebhookSignatureError('Webhook payload must be verified as a raw Buffer');
  }

  const signature = Array.isArray(options.signatureHeader)
    ? options.signatureHeader[0]
    : options.signatureHeader;

  if (typeof signature !== 'string') {
    throw new WebhookSignatureError('Missing X-Hub-Signature-256 header');
  }

  const trimmed = signature.trim();
  const match = SIGNATURE_HEADER_REGEX.exec(trimmed);
  if (!match?.[1]) {
    throw new WebhookSignatureError('Malformed X-Hub-Signature-256 header');
  }

  const receivedDigest = Buffer.from(match[1], 'hex');
  const expectedDigest = createHmac('sha256', options.secret).update(options.rawBody).digest();

  if (receivedDigest.length !== expectedDigest.length) {
    throw new WebhookSignatureError('Webhook signature digest length mismatch');
  }

  if (!timingSafeEqual(expectedDigest, receivedDigest)) {
    throw new WebhookSignatureError('Webhook signature verification failed');
  }

  return trimmed;
}

/**
 * Validates required X-GitHub-Event and X-GitHub-Delivery headers after signature verification succeeds.
 */
export function validateGitHubWebhookHeaders(
  headers: {
    eventHeader: string | string[] | undefined;
    deliveryHeader: string | string[] | undefined;
    signatureHeader: string | string[] | undefined;
  },
  rawBody: unknown,
  secret: string | undefined,
): VerifiedWebhookHeaders {
  // Always authenticate signature before checking metadata headers to prevent unauthenticated probing.
  const signature256 = verifyGitHubWebhookSignature({
    rawBody,
    signatureHeader: headers.signatureHeader,
    secret,
  });

  const eventCandidate = Array.isArray(headers.eventHeader)
    ? headers.eventHeader[0]
    : headers.eventHeader;
  const deliveryCandidate = Array.isArray(headers.deliveryHeader)
    ? headers.deliveryHeader[0]
    : headers.deliveryHeader;

  if (typeof eventCandidate !== 'string' || !SAFE_EVENT_HEADER_REGEX.test(eventCandidate.trim())) {
    throw new ValidationError('Missing or invalid X-GitHub-Event header');
  }

  if (
    typeof deliveryCandidate !== 'string' ||
    !SAFE_DELIVERY_HEADER_REGEX.test(deliveryCandidate.trim())
  ) {
    throw new ValidationError('Missing or invalid X-GitHub-Delivery header');
  }

  return {
    eventName: eventCandidate.trim(),
    deliveryId: deliveryCandidate.trim(),
    signature256,
  };
}
