import path from 'node:path';

const LOOPBACK_HOSTNAMES = new Set([
  'localhost',
  '127.0.0.1',
  '::1',
  '[::1]',
  '0.0.0.0',
  '::',
  '[::]',
]);

const KNOWN_DEV_PLACEHOLDER_PASSWORDS = new Set([
  'password',
  'changeme',
  'change-me',
  'dev',
  'dev_password',
  'mysql',
  'mysql_password',
  'reviewer_password',
  'root',
  'root_dev_password',
  'secret',
  'test',
  'example',
  'admin',
  'placeholder',
  'your_password',
  'replace_me',
  'default',
]);

const STRICT_TLS_MODES = new Set([
  'required',
  'require',
  'strict',
  'verify-ca',
  'verify-identity',
  'true',
  '1',
]);

const TLS_MODE_QUERY_KEYS = new Set(['sslmode', 'sslaccept', 'ssl', 'tls']);

const TLS_DISABLE_QUERY_KEYS = new Set([
  'rejectunauthorized',
  'ssl_reject_unauthorized',
  'sslrejectunauthorized',
  'ssl_verify',
  'sslverify',
  'tls_verify',
  'tlsverify',
  'checkserveridentity',
  'insecure',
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
 * Validates DATABASE_SSL_CA_FILE identically in env validation and direct Prisma configuration.
 * Enforces non-empty absolute paths without null bytes or parent-directory traversal segments.
 */
export function validateDatabaseSslCaFilePath(filePath: string): string | null {
  if (filePath.includes('\0') || filePath.split(/[\\/]/).includes('..')) {
    return 'DATABASE_SSL_CA_FILE must not contain null bytes or path traversal segments';
  }
  const trimmed = filePath.trim();
  if (trimmed.length === 0) {
    return 'DATABASE_SSL_CA_FILE must be a non-empty absolute path';
  }
  if (!path.isAbsolute(trimmed)) {
    return 'DATABASE_SSL_CA_FILE must be an absolute path';
  }
  return null;
}

export interface DatabaseUrlValidationOptions {
  isProduction: boolean;
}

export interface DatabaseUrlValidationResult {
  ok: true;
  host: string;
  port: number;
  database: string;
  user: string | undefined;
  password: string | undefined;
  requiresTls: boolean;
  tlsMode: string | undefined;
}

export interface DatabaseUrlValidationError {
  ok: false;
  message: string;
}

/**
 * Validates DATABASE_URL strictly without ever echoing raw URLs, credentials, or passwords.
 *
 * IMPORTANT: URL validation and adapter TLS configuration enforce fail-closed startup settings,
 * but do NOT prove TLS negotiation against a live MySQL 8 server (verified separately in M8-B04).
 *
 * - Production (`NODE_ENV === 'production'`):
 *   - Requires non-empty username and password; rejects known placeholder/dev passwords.
 *   - Rejects loopback/unspecified development hosts.
 *   - Requires an explicit strict TLS mode (`sslmode`/`sslaccept`/`ssl` in
 *     required/require/strict/verify-ca/verify-identity/true/1) and rejects absent, weak
 *     (`preferred`/`disabled`/`allow`), or conflicting TLS parameters.
 * - Development / test:
 *   - Allows local loopback MySQL without TLS (`mysql://reviewer:...@localhost:3306/db`).
 *   - Still rejects explicit certificate-verification disable overrides such as `rejectUnauthorized=false`.
 */
export function validateDatabaseUrl(
  rawUrl: string,
  options: DatabaseUrlValidationOptions,
): DatabaseUrlValidationResult | DatabaseUrlValidationError {
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0) {
    return { ok: false, message: 'DATABASE_URL is required' };
  }
  if (hasControlOrWhitespace(trimmed)) {
    return { ok: false, message: 'DATABASE_URL must not contain whitespace or control characters' };
  }
  if (!trimmed.toLowerCase().startsWith('mysql://')) {
    return { ok: false, message: 'DATABASE_URL must be a valid mysql://host/database URI' };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, message: 'DATABASE_URL must be a valid mysql://host/database URI' };
  }

  if (parsed.protocol !== 'mysql:' || parsed.hostname.length === 0 || parsed.pathname.length <= 1) {
    return { ok: false, message: 'DATABASE_URL must be a valid mysql://host/database URI' };
  }

  const port = parsed.port.length > 0 ? Number.parseInt(parsed.port, 10) : 3306;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return { ok: false, message: 'DATABASE_URL port must be between 1 and 65535' };
  }

  let database: string;
  let user: string | undefined;
  let password: string | undefined;
  try {
    database = decodeURIComponent(parsed.pathname.slice(1));
    user = parsed.username.length > 0 ? decodeURIComponent(parsed.username) : undefined;
    password = parsed.password.length > 0 ? decodeURIComponent(parsed.password) : undefined;
  } catch {
    return { ok: false, message: 'DATABASE_URL credentials or database path are malformed' };
  }

  if (database.trim().length === 0) {
    return { ok: false, message: 'DATABASE_URL must include a non-empty database name' };
  }

  let explicitStrictTlsMode: string | undefined;
  let sawAnyTlsModeParam = false;

  for (const [rawKey, rawValue] of parsed.searchParams.entries()) {
    const key = rawKey.trim().toLowerCase();
    const normalizedValue = rawValue.trim().toLowerCase();

    if (TLS_DISABLE_QUERY_KEYS.has(key)) {
      if (key === 'insecure' && isTruthyQueryValue(normalizedValue)) {
        return {
          ok: false,
          message: 'DATABASE_URL must not disable TLS certificate verification',
        };
      }
      if (key !== 'insecure' && isFalsyQueryValue(normalizedValue)) {
        return {
          ok: false,
          message: 'DATABASE_URL must not disable TLS certificate verification',
        };
      }
      continue;
    }

    if (TLS_MODE_QUERY_KEYS.has(key)) {
      sawAnyTlsModeParam = true;
      if (STRICT_TLS_MODES.has(normalizedValue)) {
        explicitStrictTlsMode = normalizedValue;
        continue;
      }
      if (options.isProduction) {
        return {
          ok: false,
          message:
            'DATABASE_URL must enforce strict TLS mode in production (e.g., sslmode=verify-identity or sslmode=required)',
        };
      }
      if (isFalsyQueryValue(normalizedValue) || normalizedValue === 'disabled') {
        explicitStrictTlsMode = undefined;
      }
    }
  }

  if (options.isProduction) {
    if (isDisallowedProdHostname(parsed.hostname)) {
      return {
        ok: false,
        message:
          'DATABASE_URL must not target a loopback or unspecified development host in production',
      };
    }

    if (!user || !password) {
      return {
        ok: false,
        message: 'DATABASE_URL must include username and password authentication in production',
      };
    }

    if (KNOWN_DEV_PLACEHOLDER_PASSWORDS.has(password.trim().toLowerCase())) {
      return {
        ok: false,
        message: 'DATABASE_URL must not use a development placeholder password in production',
      };
    }

    if (!sawAnyTlsModeParam || explicitStrictTlsMode === undefined) {
      return {
        ok: false,
        message:
          'DATABASE_URL must explicitly enable TLS in production (e.g., ?sslmode=verify-identity or ?sslmode=required)',
      };
    }
  }

  return {
    ok: true,
    host: parsed.hostname.replace(/^\[|\]$/g, ''),
    port,
    database,
    user,
    password,
    requiresTls: options.isProduction || explicitStrictTlsMode !== undefined,
    tlsMode: explicitStrictTlsMode,
  };
}
