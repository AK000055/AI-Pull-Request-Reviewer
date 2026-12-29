import * as fs from 'node:fs';
import https from 'node:https';
import tls from 'node:tls';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Writable } from 'node:stream';
import { BranchPushPhase, Prisma, ReviewRunStatus, WebhookDeliveryStatus } from '@prisma/client';
import pino from 'pino';
import { describe, expect, it, vi } from 'vitest';
import {
  generateTestCaAndLoopbackServerCert,
  generateTestCertificatePem,
} from '../helpers/test-ca-cert.js';

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof fs>();
  return {
    ...actual,
    openSync: vi.fn(actual.openSync),
    closeSync: vi.fn(actual.closeSync),
  };
});
import {
  checkDatabaseHealth,
  createPrismaClient,
  disconnectPrisma,
  parseMySqlAdapterConfig,
} from '../../src/database/prisma.js';
import {
  checkRedisHealth,
  closeRedisConnection,
  createRedisConnection,
} from '../../src/queue/redis.js';
import {
  buildReviewBackoffStrategy,
  createReviewQueue,
  REVIEW_BACKOFF_STRATEGY_NAME,
  REVIEW_QUEUE_NAME,
} from '../../src/queue/review-queue.js';
import { RateLimitError } from '../../src/utils/errors.js';

vi.mock('bullmq', () => ({
  Queue: class {
    readonly name: string;
    readonly opts: Record<string, unknown>;
    constructor(name: string, opts: Record<string, unknown>) {
      this.name = name;
      this.opts = opts;
    }
  },
}));

const silentLogger = pino({ level: 'silent' });

describe('Database connection & health handling (mocked Prisma)', () => {
  it('reports up when SELECT 1 succeeds', async () => {
    const prisma = {
      $queryRawUnsafe: vi.fn().mockResolvedValue([{ '1': 1 }]),
    };

    const result = await checkDatabaseHealth(prisma, 500, silentLogger);
    expect(result.status).toBe('up');
    expect(result.latencyMs).toBeGreaterThanOrEqual(0);
    expect(prisma.$queryRawUnsafe).toHaveBeenCalledWith('SELECT /*+ MAX_EXECUTION_TIME(500) */ 1');
  });

  it('coalesces overlapping DB probes on the same client and recovers after timeout', async () => {
    let resolvePending: ((value: unknown) => void) | undefined;
    const slowPrisma = {
      $queryRawUnsafe: vi.fn(
        () =>
          new Promise((resolve) => {
            resolvePending = resolve;
          }),
      ),
    };

    const p1 = checkDatabaseHealth(slowPrisma, 500, silentLogger);
    const p2 = checkDatabaseHealth(slowPrisma, 500, silentLogger);
    const p3 = checkDatabaseHealth(slowPrisma, 500, silentLogger);

    expect(slowPrisma.$queryRawUnsafe).toHaveBeenCalledTimes(1);
    resolvePending?.([{ '1': 1 }]);

    const results = await Promise.all([p1, p2, p3]);
    expect(results.every((entry) => entry.status === 'up')).toBe(true);

    // Timeout followed by recovery
    const recoveringPrisma = {
      $queryRawUnsafe: vi
        .fn()
        .mockImplementationOnce(() => new Promise(() => undefined))
        .mockResolvedValueOnce([{ '1': 1 }]),
    };

    const timedOut = await checkDatabaseHealth(recoveringPrisma, 25, silentLogger);
    expect(timedOut.status).toBe('down');

    const recovered = await checkDatabaseHealth(recoveringPrisma, 500, silentLogger);
    expect(recovered.status).toBe('up');
    expect(recoveringPrisma.$queryRawUnsafe).toHaveBeenCalledTimes(2);
  });

  it('reports down when SELECT 1 rejects or times out', async () => {
    const failingPrisma = {
      $queryRawUnsafe: vi.fn().mockRejectedValue(new Error('ECONNREFUSED')),
    };
    const failResult = await checkDatabaseHealth(failingPrisma, 500, silentLogger);
    expect(failResult.status).toBe('down');
    expect(failResult.errorCode).toBe('ERROR');

    const hangingPrisma = {
      $queryRawUnsafe: vi.fn(() => new Promise(() => undefined)),
    };
    const timeoutResult = await checkDatabaseHealth(hangingPrisma, 30, silentLogger);
    expect(timeoutResult.status).toBe('down');
  });

  it('swallows disconnect errors gracefully', async () => {
    const prisma = {
      $disconnect: vi.fn().mockRejectedValue(new Error('disconnect failed')),
    };
    await expect(disconnectPrisma(prisma, silentLogger)).resolves.toBeUndefined();
  });
});

describe('Redis connection & health handling (mocked ioredis)', () => {
  it('reports up on PONG and down on bad replies, errors, or timeout', async () => {
    const okRedis = { ping: vi.fn().mockResolvedValue('PONG') };
    const ok = await checkRedisHealth(okRedis, 500, silentLogger);
    expect(ok.status).toBe('up');

    const badReplyRedis = { ping: vi.fn().mockResolvedValue('NOPE') };
    const bad = await checkRedisHealth(badReplyRedis, 500, silentLogger);
    expect(bad.status).toBe('down');
    expect(bad.errorCode).toBe('UNEXPECTED_REDIS_PING');

    const timeoutRedis = { ping: vi.fn(() => new Promise<string>(() => undefined)) };
    const timedOut = await checkRedisHealth(timeoutRedis, 30, silentLogger);
    expect(timedOut.status).toBe('down');
  });

  it('coalesces overlapping Redis probes on the same client and recovers after timeout', async () => {
    let resolvePing: ((value: string) => void) | undefined;
    const slowRedis = {
      ping: vi.fn(
        () =>
          new Promise<string>((resolve) => {
            resolvePing = resolve;
          }),
      ),
    };

    const p1 = checkRedisHealth(slowRedis, 500, silentLogger);
    const p2 = checkRedisHealth(slowRedis, 500, silentLogger);
    const p3 = checkRedisHealth(slowRedis, 500, silentLogger);

    expect(slowRedis.ping).toHaveBeenCalledTimes(1);
    resolvePing?.('PONG');

    const results = await Promise.all([p1, p2, p3]);
    expect(results.every((entry) => entry.status === 'up')).toBe(true);

    const recoveringRedis = {
      ping: vi
        .fn()
        .mockImplementationOnce(() => new Promise<string>(() => undefined))
        .mockResolvedValueOnce('PONG'),
    };

    const down = await checkRedisHealth(recoveringRedis, 25, silentLogger);
    expect(down.status).toBe('down');

    const recovered = await checkRedisHealth(recoveringRedis, 500, silentLogger);
    expect(recovered.status).toBe('up');
    expect(recoveringRedis.ping).toHaveBeenCalledTimes(2);
  });

  it('calls quit() cleanly and falls back to disconnect() on error', async () => {
    const cleanRedis = {
      status: 'ready',
      quit: vi.fn().mockResolvedValue('OK'),
      disconnect: vi.fn(),
    };
    await closeRedisConnection(cleanRedis, silentLogger);
    expect(cleanRedis.quit).toHaveBeenCalledTimes(1);
    expect(cleanRedis.disconnect).not.toHaveBeenCalled();

    const brokenRedis = {
      status: 'ready',
      quit: vi.fn().mockRejectedValue(new Error('socket closed')),
      disconnect: vi.fn(),
    };
    await closeRedisConnection(brokenRedis, silentLogger);
    expect(brokenRedis.disconnect).toHaveBeenCalledTimes(1);

    const reconnectingRedis = {
      status: 'reconnecting',
      quit: vi.fn().mockResolvedValue('OK'),
      disconnect: vi.fn(),
    };
    await closeRedisConnection(reconnectingRedis, silentLogger);
    expect(reconnectingRedis.quit).not.toHaveBeenCalled();
    expect(reconnectingRedis.disconnect).toHaveBeenCalledTimes(1);

    const waitingRedis = {
      status: 'wait',
      quit: vi.fn().mockResolvedValue('OK'),
      disconnect: vi.fn(),
    };
    await closeRedisConnection(waitingRedis, silentLogger);
    expect(waitingRedis.quit).not.toHaveBeenCalled();
    expect(waitingRedis.disconnect).toHaveBeenCalledTimes(1);

    const hungRedis = {
      status: 'ready',
      quit: vi.fn(() => new Promise<string>(() => {})),
      disconnect: vi.fn(),
    };
    await closeRedisConnection(hungRedis, silentLogger, 20);
    expect(hungRedis.quit).toHaveBeenCalledTimes(1);
    expect(hungRedis.disconnect).toHaveBeenCalledTimes(1);
  });

  it('configures lazy Redis clients with bounded reconnect attempts and instantiates PrismaClient and Queue', () => {
    const redisClient = createRedisConnection({
      redisUrl: 'redis://localhost:6379',
      connectTimeoutMs: 500,
      role: 'worker-blocking',
      logger: silentLogger,
      maxRetriesPerRequest: null,
      maxReconnectAttempts: 2,
    });

    expect(redisClient.options.lazyConnect).toBe(true);
    expect(redisClient.options.connectTimeout).toBe(500);
    expect(redisClient.options.commandTimeout).toBeUndefined();
    expect(redisClient.options.connectionName).toBe('ai-pr-reviewer:worker-blocking');
    expect(redisClient.options.retryStrategy?.(1)).toBe(250);
    expect(redisClient.options.retryStrategy?.(2)).toBe(500);
    expect(redisClient.options.retryStrategy?.(3)).toBeNull();
    redisClient.disconnect();

    const healthRedisClient = createRedisConnection({
      redisUrl: 'redis://localhost:6379',
      connectTimeoutMs: 500,
      role: 'api-health',
      logger: silentLogger,
      commandTimeoutMs: 450,
    });
    expect(healthRedisClient.options.commandTimeout).toBe(450);
    healthRedisClient.disconnect();

    // Production TLS enforcement inside createRedisConnection (M7.1)
    expect(() =>
      createRedisConnection({
        redisUrl: 'redis://:secretPass@redis.internal:6379',
        isProduction: true,
        connectTimeoutMs: 500,
        role: 'worker-queue',
        logger: silentLogger,
      }),
    ).toThrow(/rediss:\/\//);

    expect(() =>
      createRedisConnection({
        redisUrl: 'rediss://:strongSecret999@redis.internal:6380',
        isProduction: true,
        tls: { rejectUnauthorized: false },
        connectTimeoutMs: 500,
        role: 'worker-queue',
        logger: silentLogger,
      }),
    ).toThrow(/rejectUnauthorized/);

    const tlsRedisClient = createRedisConnection({
      redisUrl: 'rediss://:strongSecret999@redis.internal:6380',
      isProduction: true,
      connectTimeoutMs: 500,
      role: 'worker-queue',
      logger: silentLogger,
    });
    expect(tlsRedisClient.options.tls).toMatchObject({
      rejectUnauthorized: true,
      servername: 'redis.internal',
    });
    tlsRedisClient.disconnect();

    // RFC 6066: IPv4 and IPv6 literals omit TLS SNI servername while keeping rejectUnauthorized: true
    const ipv4TlsClient = createRedisConnection({
      redisUrl: 'rediss://:strongSecret999@203.0.113.10:6380',
      isProduction: true,
      connectTimeoutMs: 500,
      role: 'api-health',
      logger: silentLogger,
    });
    expect(ipv4TlsClient.options.tls).toEqual({ rejectUnauthorized: true });
    ipv4TlsClient.disconnect();

    const ipv6TlsClient = createRedisConnection({
      redisUrl: 'rediss://:strongSecret999@[2001:db8::1]:6380',
      isProduction: true,
      connectTimeoutMs: 500,
      role: 'api-queue',
      logger: silentLogger,
    });
    expect(ipv6TlsClient.options.tls).toEqual({ rejectUnauthorized: true });
    ipv6TlsClient.disconnect();

    expect(() =>
      createRedisConnection({
        redisUrl: 'rediss://:strongSecret999@127.0.0.2:6380',
        isProduction: true,
        connectTimeoutMs: 500,
        role: 'worker-blocking',
        logger: silentLogger,
      }),
    ).toThrow(/loopback/);

    const prismaClient = createPrismaClient({
      databaseUrl:
        'mysql://reviewer:strongProdDbPass_9876@mysql.internal:3306/ai_pr_reviewer?sslmode=verify-identity',
      logger: silentLogger,
      isProduction: true,
    });
    expect(typeof prismaClient.$queryRawUnsafe).toBe('function');
    expect(typeof prismaClient.$disconnect).toBe('function');

    const adapterCfg = parseMySqlAdapterConfig({
      databaseUrl:
        'mysql://reviewer:strongProdDbPass_9876@mysql.internal:3306/ai_pr_reviewer?sslmode=verify-identity',
      isProduction: true,
    });
    expect(adapterCfg.ssl).toEqual({
      rejectUnauthorized: true,
      minVersion: 'TLSv1.2',
    });

    expect(() =>
      createPrismaClient({
        databaseUrl: 'mysql://reviewer:strongProdDbPass_9876@mysql.internal:3306/ai_pr_reviewer',
        logger: silentLogger,
        isProduction: true,
      }),
    ).toThrow(/TLS/i);

    expect(() =>
      createPrismaClient({
        databaseUrl:
          'mysql://reviewer:reviewer_password@localhost:3306/ai_pr_reviewer?sslmode=required',
        logger: silentLogger,
        isProduction: true,
      }),
    ).toThrow(/loopback|placeholder/i);

    // Direct Prisma config enforces absolute CA file path, rejects empty/relative/null/traversal/both (P0-R4)
    for (const badCaFile of [
      '',
      '   ',
      'certs/mysql-ca.pem',
      './mysql-ca.pem',
      '/etc/ssl/certs/ca.pem\0.bak',
      '/etc/ssl/../secret.pem',
    ]) {
      expect(() =>
        parseMySqlAdapterConfig({
          databaseUrl:
            'mysql://reviewer:strongProdDbPass_9876@mysql.internal:3306/ai_pr_reviewer?sslmode=verify-identity',
          isProduction: true,
          sslCaFile: badCaFile,
        }),
      ).toThrow(/DATABASE_SSL_CA_FILE/);
    }

    expect(() =>
      parseMySqlAdapterConfig({
        databaseUrl:
          'mysql://reviewer:strongProdDbPass_9876@mysql.internal:3306/ai_pr_reviewer?sslmode=verify-identity',
        isProduction: true,
        sslCa: '-----BEGIN CERTIFICATE-----\nplaceholder\n-----END CERTIFICATE-----',
        sslCaFile: '/etc/ssl/certs/mysql-ca.pem',
      }),
    ).toThrow(/not both/i);

    // Valid absolute path that cannot be read fails closed with sanitized error
    expect(() =>
      parseMySqlAdapterConfig({
        databaseUrl:
          'mysql://reviewer:strongProdDbPass_9876@mysql.internal:3306/ai_pr_reviewer?sslmode=verify-identity',
        isProduction: true,
        sslCaFile: '/nonexistent/path/to/mysql-ca-12345.pem',
      }),
    ).toThrow(/Failed to read DATABASE_SSL_CA_FILE/);

    const queue = createReviewQueue({
      connection: {
        host: '127.0.0.1',
        port: 6379,
      },
      attempts: 5,
    });
    expect(queue.name).toBe(REVIEW_QUEUE_NAME);
    expect(queue.opts.defaultJobOptions?.attempts).toBe(5);
    expect(queue.opts.defaultJobOptions?.backoff).toEqual({
      type: REVIEW_BACKOFF_STRATEGY_NAME,
      delay: 2000,
    });

    const backoff = buildReviewBackoffStrategy(2000, 60_000);
    expect(backoff(1, REVIEW_BACKOFF_STRATEGY_NAME, new RateLimitError('429', 90))).toBe(90_000);
    expect(backoff(1, REVIEW_BACKOFF_STRATEGY_NAME, new RateLimitError('429', 99_999))).toBe(
      3_600_000,
    );
    expect(backoff(2, REVIEW_BACKOFF_STRATEGY_NAME, new Error('transient'))).toBe(4000);
  });

  it('exposes finalized Milestone 1 schema models and audit/reconciliation fields in Prisma DMMF', () => {
    const models = Prisma.dmmf.datamodel.models;

    const checkpointModel = models.find((model) => model.name === 'BranchPushCheckpoint');
    expect(checkpointModel).toBeDefined();
    const checkpointFields = checkpointModel?.fields.map((field) => field.name) ?? [];
    expect(checkpointFields).toEqual(
      expect.arrayContaining([
        'parentPushId',
        'beforeSha',
        'afterSha',
        'phase',
        'reconciliationPass',
        'newPrsInCurrentPass',
      ]),
    );

    const schemaText = fs.readFileSync(resolve('prisma/schema.prisma'), 'utf8');

    const discoveredPrModel = models.find((model) => model.name === 'BranchPushDiscoveredPr');
    expect(discoveredPrModel).toBeDefined();
    expect(discoveredPrModel?.dbName).toBe('branch_push_discovered_prs');
    expect(schemaText).toContain('@@unique([checkpointId, repositoryId, prNumber])');

    const reviewRunModel = models.find((model) => model.name === 'ReviewRun');
    expect(reviewRunModel).toBeDefined();
    const reviewRunFields = reviewRunModel?.fields.map((field) => field.name) ?? [];
    expect(reviewRunFields).toEqual(
      expect.arrayContaining([
        'supersededByBaseSha',
        'supersededByHeadSha',
        'leaseVersion',
        'publishAttemptCount',
        'publishRetryAfterAt',
        'publishSummaryOnly',
        'summaryMarkdown',
      ]),
    );
    expect(reviewRunFields).not.toContain('supersededBySha');
    expect(schemaText).toContain('@@unique([repositoryId, prNumber, baseSha, headSha])');
    expect(schemaText).toContain('summaryMarkdown    String?          @db.MediumText');

    expect(ReviewRunStatus.PUBLICATION_RETRYABLE).toBe('PUBLICATION_RETRYABLE');
    expect(WebhookDeliveryStatus.DEDUPLICATED).toBe('DEDUPLICATED');
    expect(Object.values(WebhookDeliveryStatus)).toEqual(
      expect.arrayContaining(['ACCEPTED', 'QUEUED', 'IGNORED', 'DEDUPLICATED', 'FAILED']),
    );
    expect(Object.values(BranchPushPhase)).toEqual(['INITIAL', 'RECONCILIATION']);

    // Verify Prisma 7 MariaDB adapter validates DATABASE_URL without leaking credentials.
    expect(() =>
      createPrismaClient({
        databaseUrl: 'postgresql://user:secretDbPass@host:5432/db',
        logger: silentLogger,
        isProduction: true,
      }),
    ).toThrow(/mysql:\/\//);

    const tlsPrismaClient = createPrismaClient({
      databaseUrl:
        'mysql://reviewer:strongSecret@mysql.internal:3306/ai_pr_reviewer?sslmode=required',
      logger: silentLogger,
      isProduction: true,
    });
    expect(typeof tlsPrismaClient.$queryRawUnsafe).toBe('function');
  });

  it('applies REDIS_SSL_CA_FILE strictly per Redis client across all 4 roles without modifying global TLS or logging certs (M8-B03)', () => {
    const tempDir = fs.mkdtempSync(join(tmpdir(), 'm8-redis-ca-clients-'));
    const validCaPem = generateTestCertificatePem({ isCa: true, commonName: 'M8 Client Test CA' });
    const caPath = join(tempDir, 'redis-ca.pem');
    const caBodyFragment = validCaPem.split('\n')[1] ?? '';

    const chunks: string[] = [];
    const capturingLogger = pino(
      { level: 'trace' },
      new Writable({
        write(chunk, _encoding, callback) {
          chunks.push(String(chunk));
          callback();
        },
      }),
    );

    const prevExtraCa = process.env['NODE_EXTRA_CA_CERTS'];
    const prevNodeTlsReject = process.env['NODE_TLS_REJECT_UNAUTHORIZED'];
    const prevGlobalAgentCa = https.globalAgent.options.ca;

    try {
      fs.writeFileSync(caPath, validCaPem, 'utf8');

      // 1. Without custom CA, default Node trust behavior is unchanged (no ca property)
      const defaultTlsClient = createRedisConnection({
        redisUrl: 'rediss://:strongSecret999@redis.prod.internal:6380',
        isProduction: true,
        connectTimeoutMs: 500,
        role: 'api-health',
        logger: capturingLogger,
      });
      expect(defaultTlsClient.options.tls).toEqual({
        rejectUnauthorized: true,
        servername: 'redis.prod.internal',
      });
      expect(defaultTlsClient.options.tls).not.toHaveProperty('ca');
      defaultTlsClient.disconnect();

      // 2, 7, 8, 9. Read once via sslCa or sslCaFile; all 4 roles get CA, rejectUnauthorized: true, and SNI
      const roles = ['api-health', 'api-queue', 'worker-queue', 'worker-blocking'] as const;
      const openSpy = vi.mocked(fs.openSync);
      openSpy.mockClear();

      // Simulate single startup read reused across all 4 Redis client roles
      const firstViaFile = createRedisConnection({
        redisUrl: 'rediss://:strongSecret999@redis.prod.internal:6380',
        isProduction: true,
        sslCaFile: caPath,
        connectTimeoutMs: 500,
        role: 'api-health',
        logger: capturingLogger,
      });
      expect(openSpy).toHaveBeenCalledTimes(1);
      expect(firstViaFile.options.tls).toEqual({
        rejectUnauthorized: true,
        servername: 'redis.prod.internal',
        ca: validCaPem,
      });
      firstViaFile.disconnect();

      for (const role of roles) {
        const client = createRedisConnection({
          redisUrl: 'rediss://:strongSecret999@redis.prod.internal:6380',
          isProduction: true,
          sslCa: validCaPem,
          connectTimeoutMs: 500,
          role,
          logger: capturingLogger,
        });
        expect(client.options.tls).toEqual({
          rejectUnauthorized: true,
          servername: 'redis.prod.internal',
          ca: validCaPem,
        });
        client.disconnect();
      }
      // Reusing pre-loaded sslCa performs zero additional disk opens
      expect(openSpy).toHaveBeenCalledTimes(1);

      // Plaintext redis:// combined with sslCa or sslCaFile fails closed before reading or connecting
      openSpy.mockClear();
      expect(() =>
        createRedisConnection({
          redisUrl: 'redis://localhost:6379',
          sslCaFile: caPath,
          connectTimeoutMs: 500,
          role: 'api-health',
          logger: capturingLogger,
        }),
      ).toThrow(/rediss:\/\//);
      expect(() =>
        createRedisConnection({
          redisUrl: 'redis://localhost:6379',
          sslCa: validCaPem,
          connectTimeoutMs: 500,
          role: 'api-queue',
          logger: capturingLogger,
        }),
      ).toThrow(/rediss:\/\//);
      expect(openSpy).not.toHaveBeenCalled();

      // IPv4 & IPv6 literals omit servername while keeping custom ca and rejectUnauthorized: true
      const ipv4CustomCa = createRedisConnection({
        redisUrl: 'rediss://:strongSecret999@203.0.113.10:6380',
        isProduction: true,
        sslCa: validCaPem,
        connectTimeoutMs: 500,
        role: 'worker-queue',
        logger: capturingLogger,
      });
      expect(ipv4CustomCa.options.tls).toEqual({
        rejectUnauthorized: true,
        ca: validCaPem,
      });
      ipv4CustomCa.disconnect();

      const ipv6CustomCa = createRedisConnection({
        redisUrl: 'rediss://:strongSecret999@[2001:db8::1]:6380',
        isProduction: true,
        sslCa: validCaPem,
        connectTimeoutMs: 500,
        role: 'worker-blocking',
        logger: capturingLogger,
      });
      expect(ipv6CustomCa.options.tls).toEqual({
        rejectUnauthorized: true,
        ca: validCaPem,
      });
      ipv6CustomCa.disconnect();

      // Invalid direct sslCaFile / mutual exclusion / malformed sslCa fail closed before connecting
      expect(() =>
        createRedisConnection({
          redisUrl: 'rediss://:strongSecret999@redis.prod.internal:6380',
          isProduction: true,
          sslCa: validCaPem,
          sslCaFile: caPath,
          connectTimeoutMs: 500,
          role: 'api-queue',
          logger: capturingLogger,
        }),
      ).toThrow(/not both/i);

      expect(() =>
        createRedisConnection({
          redisUrl: 'rediss://:strongSecret999@redis.prod.internal:6380',
          isProduction: true,
          sslCaFile: join(tempDir, 'missing.pem'),
          connectTimeoutMs: 500,
          role: 'worker-queue',
          logger: capturingLogger,
        }),
      ).toThrow(/Failed to read REDIS_SSL_CA_FILE/);

      expect(() =>
        createRedisConnection({
          redisUrl: 'rediss://:strongSecret999@redis.prod.internal:6380',
          isProduction: true,
          sslCa: 'not-a-pem',
          connectTimeoutMs: 500,
          role: 'worker-blocking',
          logger: capturingLogger,
        }),
      ).toThrow(/REDIS_SSL_CA_FILE/);

      // 10. Process-wide TLS trust env vars and global HTTPS agent remain untouched; MySQL adapter config unaffected
      expect(process.env['NODE_EXTRA_CA_CERTS']).toBe(prevExtraCa);
      expect(process.env['NODE_TLS_REJECT_UNAUTHORIZED']).toBe(prevNodeTlsReject);
      expect(https.globalAgent.options.ca).toBe(prevGlobalAgentCa);
      const mysqlCfg = parseMySqlAdapterConfig({
        databaseUrl:
          'mysql://reviewer:strongProdDbPass_9876@mysql.internal:3306/ai_pr_reviewer?sslmode=verify-identity',
        isProduction: true,
      });
      expect(mysqlCfg.ssl).not.toHaveProperty('ca');

      // 11. Zero certificate contents or secrets appear in application logs
      const rawLogs = chunks.join('');
      expect(rawLogs).not.toContain('BEGIN CERTIFICATE');
      expect(rawLogs).not.toContain(caBodyFragment);
      expect(rawLogs).not.toContain('strongSecret999');
    } finally {
      vi.restoreAllMocks();
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('proves Node.js TLS ca replacement semantics with ephemeral loopback server (M8-B03)', async () => {
    const caA = generateTestCaAndLoopbackServerCert('M8 Loopback CA A');
    const caB = generateTestCertificatePem({ isCa: true, commonName: 'M8 Unrelated CA B' });

    const server = tls.createServer(
      { key: caA.serverKeyPem, cert: caA.serverCertPem },
      (socket) => {
        socket.end('OK');
      },
    );

    await new Promise<void>((resolveListen, rejectListen) => {
      server.once('error', rejectListen);
      server.listen(0, '127.0.0.1', () => {
        resolveListen();
      });
    });

    const addr = server.address();
    const port = typeof addr === 'object' && addr !== null ? addr.port : 0;

    const connectWithCa = (ca?: string): Promise<string> =>
      new Promise((resolveConn, rejectConn) => {
        const socket = tls.connect({
          host: '127.0.0.1',
          port,
          rejectUnauthorized: true,
          ...(ca !== undefined ? { ca } : {}),
        });
        let data = '';
        socket.once('error', (err: Error) => {
          socket.destroy();
          rejectConn(err);
        });
        socket.on('data', (chunk: Buffer) => {
          data += chunk.toString('utf8');
        });
        socket.once('end', () => {
          resolveConn(data);
        });
      });

    try {
      // Explicit matching CA succeeds
      expect(await connectWithCa(caA.caPem)).toBe('OK');

      // Explicit unrelated replacement CA rejects server signed by CA A
      await expect(connectWithCa(caB)).rejects.toThrow();

      // Default trust (no custom ca) rejects ephemeral CA A, proving zero global trust mutation
      await expect(connectWithCa(undefined)).rejects.toThrow();
    } finally {
      await new Promise<void>((resolveClose) => {
        server.close(() => {
          resolveClose();
        });
      });
    }
  });
});
