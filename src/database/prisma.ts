import { X509Certificate } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { PrismaMariaDb } from '@prisma/adapter-mariadb';
import { PrismaClient } from '@prisma/client';
import type { Logger } from 'pino';
import type { DependencyCheckResult } from '../types/review.types.js';
import { validateDatabaseSslCaFilePath, validateDatabaseUrl } from '../utils/database-url.js';
import { ConfigurationError } from '../utils/errors.js';
import { sanitizeErrorForPersistence } from '../utils/error-sanitizer.js';
import { runCoalescedHealthProbe } from '../utils/health-probe.js';

export interface DatabaseClientOptions {
  databaseUrl: string;
  sslCa?: string | undefined;
  sslCaFile?: string | undefined;
  logger: Logger;
  isProduction: boolean;
}

export interface HealthProbePrisma {
  $queryRawUnsafe: (query: string) => Promise<unknown>;
  $disconnect: () => Promise<void>;
}

const DEFAULT_POOL_CONNECTION_LIMIT = 10;
const DEFAULT_CONNECT_TIMEOUT_MS = 5_000;
const DEFAULT_ACQUIRE_TIMEOUT_MS = 10_000;
const DEFAULT_IDLE_TIMEOUT_SECONDS = 300;

const PEM_CERT_BLOCK_REGEX =
  /-----BEGIN CERTIFICATE-----[\r\n]+[\s\S]+?[\r\n]+-----END CERTIFICATE-----/g;

function resolveDatabaseSslCa(options: {
  sslCa?: string | undefined;
  sslCaFile?: string | undefined;
}): string | undefined {
  if (options.sslCa !== undefined && options.sslCaFile !== undefined) {
    throw new ConfigurationError(
      'Specify either DATABASE_SSL_CA or DATABASE_SSL_CA_FILE, not both',
    );
  }

  let rawPem: string | undefined;
  if (options.sslCa !== undefined) {
    rawPem = options.sslCa
      .replace(/\\r\\n/g, '\n')
      .replace(/\\n/g, '\n')
      .replace(/\r\n/g, '\n')
      .trim();
  } else if (options.sslCaFile !== undefined) {
    const caFileErr = validateDatabaseSslCaFilePath(options.sslCaFile);
    if (caFileErr !== null) {
      throw new ConfigurationError(caFileErr);
    }
    try {
      rawPem = readFileSync(options.sslCaFile.trim(), 'utf8').trim();
    } catch {
      throw new ConfigurationError('Failed to read DATABASE_SSL_CA_FILE');
    }
  }

  if (rawPem === undefined) {
    return undefined;
  }

  const blocks = rawPem.match(PEM_CERT_BLOCK_REGEX);
  if (!blocks || blocks.length === 0) {
    throw new ConfigurationError(
      'Database SSL CA configuration must contain at least one valid PEM X.509 certificate',
    );
  }
  for (const block of blocks) {
    try {
      new X509Certificate(block);
    } catch {
      throw new ConfigurationError('Database SSL CA configuration contains an invalid certificate');
    }
  }

  return `${rawPem}\n`;
}

/**
 * Parses and validates MySQL adapter configuration, enforcing fail-closed TLS options in production.
 * Note: driver-level TLS configuration does NOT prove TLS negotiation against a live MySQL 8 server
 * until verified directly in M8-B04 (including CA chain, hostname verification, and Ssl_cipher).
 */
export function parseMySqlAdapterConfig(options: {
  databaseUrl: string;
  isProduction: boolean;
  sslCa?: string | undefined;
  sslCaFile?: string | undefined;
}) {
  const validated = validateDatabaseUrl(options.databaseUrl, {
    isProduction: options.isProduction,
  });
  if (!validated.ok) {
    throw new ConfigurationError(validated.message);
  }

  const caPem = resolveDatabaseSslCa({
    sslCa: options.sslCa,
    sslCaFile: options.sslCaFile,
  });

  if (options.isProduction && !validated.requiresTls) {
    throw new ConfigurationError('DATABASE_URL must explicitly enable verified TLS in production');
  }

  return {
    host: validated.host,
    port: validated.port,
    ...(validated.user !== undefined ? { user: validated.user } : {}),
    ...(validated.password !== undefined ? { password: validated.password } : {}),
    database: validated.database,
    connectionLimit: DEFAULT_POOL_CONNECTION_LIMIT,
    connectTimeout: DEFAULT_CONNECT_TIMEOUT_MS,
    acquireTimeout: DEFAULT_ACQUIRE_TIMEOUT_MS,
    idleTimeout: DEFAULT_IDLE_TIMEOUT_SECONDS,
    ...(validated.requiresTls
      ? {
          ssl: {
            rejectUnauthorized: true,
            minVersion: 'TLSv1.2' as const,
            ...(caPem !== undefined ? { ca: caPem } : {}),
          },
        }
      : {}),
  };
}

/**
 * Instantiates a PrismaClient (Prisma ORM 7 Rust-free client via `@prisma/adapter-mariadb`)
 * without logging sensitive connection URLs or raw queries.
 */
export function createPrismaClient(options: DatabaseClientOptions): PrismaClient {
  const adapter = new PrismaMariaDb(
    parseMySqlAdapterConfig({
      databaseUrl: options.databaseUrl,
      isProduction: options.isProduction,
      sslCa: options.sslCa,
      sslCaFile: options.sslCaFile,
    }),
  );

  return new PrismaClient({
    adapter,
    log: options.isProduction ? ['error'] : ['warn', 'error'],
  });
}

const inFlightDatabaseProbes = new WeakMap<
  Pick<HealthProbePrisma, '$queryRawUnsafe'>,
  Promise<DependencyCheckResult>
>();

/**
 * Probes MySQL connectivity via a MySQL 8 MAX_EXECUTION_TIME-bounded SELECT while coalescing
 * concurrent probes per Prisma instance and bounding caller latency with Promise.race.
 * Note: Prisma's $queryRawUnsafe does not accept an AbortSignal for client-side TCP socket cancellation.
 */
export function checkDatabaseHealth(
  prisma: Pick<HealthProbePrisma, '$queryRawUnsafe'>,
  timeoutMs: number,
  logger: Logger,
): Promise<DependencyCheckResult> {
  const boundedTimeoutMs = Math.max(1, Math.trunc(timeoutMs));

  return runCoalescedHealthProbe({
    inFlightByClient: inFlightDatabaseProbes,
    client: prisma,
    timeoutMs: boundedTimeoutMs,
    timeoutMessage: `MySQL healthcheck timed out after ${String(boundedTimeoutMs)}ms`,
    logMessage: 'MySQL healthcheck failed',
    logLevel: 'error',
    logger,
    execute: async () => {
      await prisma.$queryRawUnsafe(
        `SELECT /*+ MAX_EXECUTION_TIME(${String(boundedTimeoutMs)}) */ 1`,
      );
    },
  });
}

export async function disconnectPrisma(
  prisma: Pick<HealthProbePrisma, '$disconnect'>,
  logger: Logger,
): Promise<void> {
  try {
    await prisma.$disconnect();
  } catch (err) {
    const sanitized = sanitizeErrorForPersistence(err, 200);
    logger.warn({ errorCode: sanitized.code }, 'Failed to disconnect Prisma cleanly');
  }
}
