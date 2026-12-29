import { X509Certificate } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import path from 'node:path';
import { ConfigurationError } from './errors.js';

const LOOPBACK_HOSTNAMES = new Set([
  'localhost',
  '127.0.0.1',
  '::1',
  '[::1]',
  '0.0.0.0',
  '::',
  '[::]',
]);

function isDisallowedProdHostname(rawHostname: string): boolean {
  const normalized = rawHostname.toLowerCase().replace(/\.+$/, '');
  if (LOOPBACK_HOSTNAMES.has(normalized)) {
    return true;
  }
  const bare = normalized.replace(/^\[|\]$/g, '');
  if (bare === '::' || bare === '::1' || /^127(?:\.\d{1,3}){3}$/.test(bare)) {
    return true;
  }
  // Reject IPv4-mapped IPv6 loopback/unspecified (e.g. ::ffff:127.0.0.1 or ::ffff:7f00:1).
  if (/^::ffff:(?:127\.|0\.0\.0\.0$|7f[0-9a-f]{2}:|0:0$)/i.test(bare)) {
    return true;
  }
  return false;
}

const KNOWN_DEV_PLACEHOLDER_PASSWORDS = new Set([
  'password',
  'changeme',
  'dev',
  'dev_password',
  'redis',
  'redis_password',
  'reviewer_password',
  'root_dev_password',
  'secret',
  'test',
  'example',
]);

const INSECURE_TLS_QUERY_PARAMS = new Set([
  'rejectunauthorized',
  'tls_reject_unauthorized',
  'tlsrejectunauthorized',
  'verify',
  'tls_verify',
  'tlsverify',
  'ssl_verify',
  'sslverify',
  'checkserveridentity',
  'insecure',
  'tls',
  'ssl',
]);

export interface RedisUrlValidationOptions {
  isProduction: boolean;
}

export interface RedisUrlValidationResult {
  ok: true;
  usesTls: boolean;
  hostname: string;
}

export interface RedisUrlValidationError {
  ok: false;
  message: string;
}

function isFalsyQueryValue(value: string): boolean {
  const normalized = value.trim().toLowerCase();
  return (
    normalized === 'false' || normalized === '0' || normalized === 'no' || normalized === 'off'
  );
}

function isTruthyQueryValue(value: string): boolean {
  const normalized = value.trim().toLowerCase();
  return normalized === 'true' || normalized === '1' || normalized === 'yes' || normalized === 'on';
}

function hasControlOrWhitespace(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) {
      return true;
    }
  }
  return /\s/.test(value);
}

/**
 * Validates REDIS_URL without ever echoing raw URLs, host credentials, or passwords in errors.
 *
 * - Production (`NODE_ENV === 'production'`):
 *   - Requires `rediss://` (TLS enforced; `redis://` rejected).
 *   - Requires non-empty password authentication (ACL `user:pass` or `:pass`).
 *   - Rejects loopback/unspecified development hosts and obvious placeholder passwords.
 *   - Rejects query parameters that disable TLS or certificate verification.
 * - Development / test:
 *   - Allows `redis://` or `rediss://` (including `redis://localhost:6379`).
 *   - Still rejects explicit insecure TLS query overrides such as `rejectUnauthorized=false`.
 */
export function validateRedisUrl(
  rawUrl: string,
  options: RedisUrlValidationOptions,
): RedisUrlValidationResult | RedisUrlValidationError {
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0) {
    return { ok: false, message: 'REDIS_URL is required' };
  }
  if (hasControlOrWhitespace(trimmed)) {
    return { ok: false, message: 'REDIS_URL must not contain whitespace or control characters' };
  }

  const lower = trimmed.toLowerCase();
  const usesTls = lower.startsWith('rediss://');
  const usesPlain = lower.startsWith('redis://');

  if (!usesTls && !usesPlain) {
    return {
      ok: false,
      message: options.isProduction
        ? 'REDIS_URL must use rediss:// (TLS) in production'
        : 'REDIS_URL must be a valid redis:// or rediss:// URI with host',
    };
  }

  if (options.isProduction && !usesTls) {
    return {
      ok: false,
      message: 'REDIS_URL must use rediss:// (TLS) in production; unencrypted redis:// is rejected',
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return {
      ok: false,
      message: options.isProduction
        ? 'REDIS_URL must be a valid rediss:// URI with host'
        : 'REDIS_URL must be a valid redis:// or rediss:// URI with host',
    };
  }

  const hostname = parsed.hostname.toLowerCase();
  if (hostname.length === 0) {
    return {
      ok: false,
      message: 'REDIS_URL must include a valid hostname',
    };
  }

  // Reject any query parameter attempting to disable TLS or certificate verification in any mode.
  for (const [rawKey, rawValue] of parsed.searchParams.entries()) {
    const key = rawKey.trim().toLowerCase();
    if (key === 'servername' && rawValue.trim().length === 0) {
      return {
        ok: false,
        message: 'REDIS_URL must not specify an empty TLS servername',
      };
    }
    if (!INSECURE_TLS_QUERY_PARAMS.has(key)) {
      continue;
    }
    if (key === 'insecure' && isTruthyQueryValue(rawValue)) {
      return {
        ok: false,
        message: 'REDIS_URL must not disable TLS certificate verification',
      };
    }
    if (key !== 'insecure' && isFalsyQueryValue(rawValue)) {
      return {
        ok: false,
        message: 'REDIS_URL must not disable TLS or certificate verification',
      };
    }
  }

  if (options.isProduction) {
    if (isDisallowedProdHostname(hostname)) {
      return {
        ok: false,
        message:
          'REDIS_URL must not target a loopback or unspecified development host in production',
      };
    }

    if (parsed.password.length === 0) {
      return {
        ok: false,
        message: 'REDIS_URL must include authentication credentials (password) in production',
      };
    }

    let decodedPassword: string;
    try {
      decodedPassword = decodeURIComponent(parsed.password);
    } catch {
      return {
        ok: false,
        message: 'REDIS_URL authentication credentials are malformed',
      };
    }

    if (KNOWN_DEV_PLACEHOLDER_PASSWORDS.has(decodedPassword.trim().toLowerCase())) {
      return {
        ok: false,
        message: 'REDIS_URL must not use a development placeholder password in production',
      };
    }
  }

  return { ok: true, usesTls, hostname };
}

export const MAX_REDIS_SSL_CA_FILE_BYTES = 1_048_576;
const PEM_CERT_BLOCK_REGEX =
  /-----BEGIN CERTIFICATE-----[\r\n]+[\s\S]+?[\r\n]+-----END CERTIFICATE-----/g;
const PEM_PRIVATE_KEY_MARKER_REGEX = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/;

/**
 * Validates REDIS_SSL_CA_FILE identically in env validation and direct Redis client setup.
 * Enforces non-empty absolute paths without null bytes or parent-directory traversal segments.
 */
export function validateRedisSslCaFilePath(filePath: string): string | null {
  if (filePath.includes('\0') || filePath.split(/[\\/]/).includes('..')) {
    return 'REDIS_SSL_CA_FILE must not contain null bytes or path traversal segments';
  }
  const trimmed = filePath.trim();
  if (trimmed.length === 0) {
    return 'REDIS_SSL_CA_FILE must be a non-empty absolute path';
  }
  if (!path.isAbsolute(trimmed)) {
    return 'REDIS_SSL_CA_FILE must be an absolute path';
  }
  return null;
}

/**
 * Validates a PEM-encoded X.509 CA certificate bundle without ever echoing certificate contents.
 * Rejects empty input, embedded private keys, stray/malformed PEM headers, unparseable blocks,
 * and non-CA (leaf) certificates.
 */
export function validateRedisSslCaPem(rawPemInput: string): string {
  const normalized = rawPemInput.replace(/\r\n/g, '\n').trim();
  if (normalized.length === 0) {
    throw new ConfigurationError('REDIS_SSL_CA_FILE must not be empty');
  }
  if (PEM_PRIVATE_KEY_MARKER_REGEX.test(normalized)) {
    throw new ConfigurationError(
      'REDIS_SSL_CA_FILE must contain CA certificates only, not private keys',
    );
  }

  const blocks = normalized.match(PEM_CERT_BLOCK_REGEX);
  if (!blocks || blocks.length === 0) {
    throw new ConfigurationError(
      'REDIS_SSL_CA_FILE must contain at least one valid PEM X.509 CA certificate',
    );
  }

  const remainder = normalized.replace(PEM_CERT_BLOCK_REGEX, '');
  if (remainder.includes('-----BEGIN') || remainder.includes('-----END')) {
    throw new ConfigurationError('REDIS_SSL_CA_FILE contains a malformed PEM certificate block');
  }

  for (const block of blocks) {
    let cert: X509Certificate;
    try {
      cert = new X509Certificate(block);
    } catch {
      throw new ConfigurationError('REDIS_SSL_CA_FILE contains an invalid PEM X.509 certificate');
    }
    if (!cert.ca) {
      throw new ConfigurationError(
        'REDIS_SSL_CA_FILE must contain valid CA certificates (BasicConstraints CA:TRUE)',
      );
    }
  }

  return `${normalized}\n`;
}

/**
 * Reads and validates a custom Redis CA certificate bundle strictly from an absolute regular file
 * within bounded size limits.
 *
 * - Uses `O_RDONLY | O_NONBLOCK` (when supported by the OS) so opening a POSIX FIFO/named pipe
 *   cannot block indefinitely before `fstatSync(fd).isFile()` rejects it.
 * - Intentionally follows symlinks (common for Kubernetes/Docker Secret and ConfigMap mounts and
 *   `/etc/ssl/certs/*.pem`), validating the resolved target descriptor via `fstatSync(fd).isFile()`
 *   to reject directories, FIFOs, sockets, and device nodes.
 * - Reads through a bounded `readSync` loop capped at `MAX_REDIS_SSL_CA_FILE_BYTES + 1` bytes so
 *   a file growing between `fstatSync` and reading cannot bypass the 1 MiB ceiling.
 * - Always closes the opened file descriptor in `finally` and throws sanitized errors without
 *   echoing certificate contents or raw OS messages.
 */
export function loadRedisSslCaBundle(filePath: string): string {
  const pathErr = validateRedisSslCaFilePath(filePath);
  if (pathErr !== null) {
    throw new ConfigurationError(pathErr);
  }

  const trimmed = filePath.trim();
  const nonBlockFlag = typeof constants.O_NONBLOCK === 'number' ? constants.O_NONBLOCK : 0;
  const openFlags = constants.O_RDONLY | nonBlockFlag;
  let fd: number | undefined;
  let rawPem: string;
  try {
    fd = openSync(trimmed, openFlags);
    const stat = fstatSync(fd);
    if (!stat.isFile()) {
      throw new ConfigurationError('REDIS_SSL_CA_FILE must reference a regular file');
    }
    if (stat.size === 0) {
      throw new ConfigurationError('REDIS_SSL_CA_FILE must not be empty');
    }
    if (stat.size > MAX_REDIS_SSL_CA_FILE_BYTES) {
      throw new ConfigurationError('REDIS_SSL_CA_FILE exceeds the maximum allowed size');
    }

    const buffer = Buffer.alloc(MAX_REDIS_SSL_CA_FILE_BYTES + 1);
    let totalRead = 0;
    while (totalRead <= MAX_REDIS_SSL_CA_FILE_BYTES) {
      const bytesRead = readSync(fd, buffer, totalRead, buffer.length - totalRead, null);
      if (bytesRead === 0) {
        break;
      }
      totalRead += bytesRead;
    }

    if (totalRead === 0) {
      throw new ConfigurationError('REDIS_SSL_CA_FILE must not be empty');
    }
    if (totalRead > MAX_REDIS_SSL_CA_FILE_BYTES) {
      throw new ConfigurationError('REDIS_SSL_CA_FILE exceeds the maximum allowed size');
    }
    rawPem = buffer.subarray(0, totalRead).toString('utf8');
  } catch (err) {
    if (err instanceof ConfigurationError) {
      throw err;
    }
    throw new ConfigurationError('Failed to read REDIS_SSL_CA_FILE');
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors after read failure/completion.
      }
    }
  }

  return validateRedisSslCaPem(rawPem);
}
