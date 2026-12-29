import type { RequestHandler } from 'express';

/**
 * Applies security headers appropriate for a backend-only JSON API across all responses
 * (including health endpoints, webhooks, and 4xx/5xx error envelopes).
 *
 * Intentionally omitted here:
 * - `Content-Security-Policy`: inappropriate for a non-HTML JSON-only API.
 * - `Strict-Transport-Security`: must be configured at the TLS-terminating reverse proxy /
 *   ingress boundary (do not emit blindly over HTTP or trust `X-Forwarded-Proto` without
 *   explicit trusted-proxy configuration).
 */
export const securityHeadersMiddleware: RequestHandler = (_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader(
    'Permissions-Policy',
    'accelerometer=(), camera=(), geolocation=(), gyroscope=(), magnetometer=(), microphone=(), payment=(), usb=()',
  );
  next();
};
