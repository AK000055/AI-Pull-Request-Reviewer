import { EventEmitter } from 'node:events';
import type { Redis } from 'ioredis';
import pino from 'pino';
import { describe, expect, it, vi } from 'vitest';
import { ReviewRunRepository } from '../../src/database/repositories/review-run.repository.js';
import { createInstallationLimiter } from '../../src/queue/installation-limiter.js';
import { attachWorkerTelemetry } from '../../src/queue/queue-events.js';
import { RateLimitError, RetryableError } from '../../src/utils/errors.js';
import { createFakeReviewRunPrisma } from '../helpers/fake-review-run-db.js';

const silentLogger = pino({ level: 'silent' });
const BASE_A = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const HEAD_1 = '1111111111111111111111111111111111111111';
const BASE_B = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const HEAD_2 = '2222222222222222222222222222222222222222';

describe('ReviewRun Four-Part Leases, MySQL UTC_TIMESTAMP(3) Fencing & Installation Limiter (Milestone 6.1)', () => {
  it('enforces 4-part identity, monotonic leaseVersion, MySQL-clock expiry, renewal, and stale-worker fencing on every mutation', async () => {
    const db = createFakeReviewRunPrisma({
      initialMysqlNowMs: Date.parse('2026-01-01T00:00:00.000Z'),
    });
    const repo = new ReviewRunRepository();

    // Skew Node application Date.now far away (+10 hours) to prove leases obey MySQL clock ONLY.
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-01-01T10:00:00.000Z'));
    try {
      // Concurrent claim attempts: only one worker may win!
      const [c1, c2] = await Promise.all([
        repo.claimLease(db.prisma, {
          repositoryId: 10,
          prNumber: 5,
          baseSha: BASE_A,
          headSha: HEAD_1,
          prTitle: 'Add feature',
          workerId: 'worker-1',
          leaseTtlMs: 30_000,
        }),
        repo.claimLease(db.prisma, {
          repositoryId: 10,
          prNumber: 5,
          baseSha: BASE_A,
          headSha: HEAD_1,
          prTitle: 'Add feature',
          workerId: 'worker-2',
          leaseTtlMs: 30_000,
        }),
      ]);

      const winners = [c1, c2].filter((c) => c.claimed);
      const losers = [c1, c2].filter((c) => !c.claimed);
      expect(winners).toHaveLength(1);
      expect(losers).toHaveLength(1);
      const firstWinner = winners[0];
      const firstLoser = losers[0];
      if (!firstWinner || !firstLoser) {
        throw new Error('Expected exactly one winning lease claim');
      }
      expect(firstLoser.reason).toBe('already_claimed');
      expect(firstWinner.run.leaseVersion).toBe(1);
      expect(firstWinner.run.attemptCount).toBe(1);
      const owner1 = firstWinner.run.workerId ?? '';
      const otherWorker = owner1 === 'worker-1' ? 'worker-2' : 'worker-1';

      // 1. Active lease permits renewal while wrong workerId or wrong leaseVersion MUST fail.
      db.advanceMysqlMs(20_000);
      expect(
        await repo.renewLease(db.prisma, {
          reviewRunId: firstWinner.run.id,
          workerId: owner1,
          leaseVersion: 1,
          leaseTtlMs: 30_000,
        }),
      ).toBe(true);
      expect(
        await repo.renewLease(db.prisma, {
          reviewRunId: firstWinner.run.id,
          workerId: otherWorker,
          leaseVersion: 1,
          leaseTtlMs: 30_000,
        }),
      ).toBe(false);
      expect(
        await repo.renewLease(db.prisma, {
          reviewRunId: firstWinner.run.id,
          workerId: owner1,
          leaseVersion: 99,
          leaseTtlMs: 30_000,
        }),
      ).toBe(false);

      // 2. After MySQL clock expires (> 50_000ms), expired worker CANNOT renew or mutate publication/status.
      db.advanceMysqlMs(30_001);
      expect(
        await repo.renewLease(db.prisma, {
          reviewRunId: firstWinner.run.id,
          workerId: owner1,
          leaseVersion: 1,
          leaseTtlMs: 30_000,
        }),
      ).toBe(false);
      expect(
        await repo.markPublishAttempted(db.prisma, {
          reviewRunId: firstWinner.run.id,
          workerId: owner1,
          leaseVersion: 1,
        }),
      ).toBe(false);
      expect(
        await repo.markPublicationRetryable(db.prisma, {
          reviewRunId: firstWinner.run.id,
          workerId: owner1,
          leaseVersion: 1,
          retryDelayMs: 5_000,
          summaryOnly: false,
          error: new Error('expired'),
        }),
      ).toBe(false);
      expect(
        await repo.markPublicationUncertain(db.prisma, {
          reviewRunId: firstWinner.run.id,
          workerId: owner1,
          leaseVersion: 1,
          error: new Error('expired'),
        }),
      ).toBe(false);
      expect(
        await repo.markSkipped(db.prisma, {
          reviewRunId: firstWinner.run.id,
          workerId: owner1,
          leaseVersion: 1,
          reasonCode: 'EXPIRED',
          reasonMessage: 'expired worker',
        }),
      ).toBe(false);
      expect(
        await repo.markSuperseded(db.prisma, {
          reviewRunId: firstWinner.run.id,
          workerId: owner1,
          leaseVersion: 1,
          supersededByBaseSha: BASE_B,
          supersededByHeadSha: HEAD_2,
        }),
      ).toBe(false);

      // 3. New worker takes over cleanly and bumps leaseVersion monotonically to 2.
      const takeover = await repo.claimLease(db.prisma, {
        repositoryId: 10,
        prNumber: 5,
        baseSha: BASE_A,
        headSha: HEAD_1,
        prTitle: 'Add feature',
        workerId: otherWorker,
        leaseTtlMs: 30_000,
      });
      expect(takeover.claimed).toBe(true);
      if (!takeover.claimed) {
        throw new Error('Expected takeover claim to succeed');
      }
      expect(takeover.run.workerId).toBe(otherWorker);
      expect(takeover.run.leaseVersion).toBe(2);
      expect(takeover.run.attemptCount).toBe(2);

      // 4. Stale worker with leaseVersion=1 fails EVERY worker-owned mutation.
      expect(
        await repo.markContextReady(db.prisma, {
          reviewRunId: firstWinner.run.id,
          workerId: owner1,
          leaseVersion: 1,
          filesTotal: 3,
          filesReviewed: 3,
          filesSkipped: 0,
          isPartial: false,
          partialReasons: [],
        }),
      ).toBe(false);
      expect(
        await repo.markFailed(db.prisma, {
          reviewRunId: firstWinner.run.id,
          workerId: owner1,
          leaseVersion: 1,
          retryable: true,
          error: new Error('stale worker error'),
        }),
      ).toBe(false);
      expect(
        await repo.persistAnalysisAndSummary(db.prisma, {
          reviewRunId: firstWinner.run.id,
          workerId: owner1,
          leaseVersion: 1,
          aiStatus: 'DISABLED',
          filesTotal: 1,
          filesReviewed: 1,
          filesSkipped: 0,
          isPartial: false,
          partialReasons: [],
          summaryMarkdown: 'stale',
          findings: [],
        }),
      ).toBe(false);

      // 5. Same workerId using stale leaseVersion=1 also fails after leaseVersion bumped to 2.
      expect(
        await repo.markContextReady(db.prisma, {
          reviewRunId: firstWinner.run.id,
          workerId: otherWorker,
          leaseVersion: 1,
          filesTotal: 1,
          filesReviewed: 1,
          filesSkipped: 0,
          isPartial: false,
          partialReasons: [],
        }),
      ).toBe(false);

      // 6. Active owner transitions cleanly to COMPLETED and stale worker cannot overwrite it.
      expect(
        await repo.markPublishAttempted(db.prisma, {
          reviewRunId: takeover.run.id,
          workerId: otherWorker,
          leaseVersion: 2,
        }),
      ).toBe(true);
      expect(
        await repo.markCompleted(db.prisma, {
          reviewRunId: takeover.run.id,
          workerId: otherWorker,
          leaseVersion: 2,
          status: 'COMPLETED',
          githubReviewId: 12345n,
        }),
      ).toBe(true);
      expect(
        await repo.markCompleted(db.prisma, {
          reviewRunId: takeover.run.id,
          workerId: owner1,
          leaseVersion: 1,
          status: 'PARTIAL_COMPLETED',
          githubReviewId: 99999n,
        }),
      ).toBe(false);
      const completedRow = await repo.findByIdentity(db.prisma, {
        repositoryId: 10,
        prNumber: 5,
        baseSha: BASE_A,
        headSha: HEAD_1,
      });
      expect(completedRow?.status).toBe('COMPLETED');
      expect(completedRow?.githubReviewId).toBe(12345n);

      // 7. Distinct baseSha creates separate identity, supports CONTEXT_READY, and supersedes drifted runs cleanly.
      const distinctBase = await repo.claimLease(db.prisma, {
        repositoryId: 10,
        prNumber: 5,
        baseSha: BASE_B,
        headSha: HEAD_1,
        prTitle: 'Add feature',
        workerId: 'worker-3',
        leaseTtlMs: 30_000,
      });
      expect(distinctBase.claimed).toBe(true);
      expect(distinctBase.run.id).not.toBe(firstWinner.run.id);

      expect(
        await repo.markContextReady(db.prisma, {
          reviewRunId: distinctBase.run.id,
          workerId: 'worker-3',
          leaseVersion: distinctBase.run.leaseVersion,
          filesTotal: 5,
          filesReviewed: 3,
          filesSkipped: 2,
          isPartial: true,
          partialReasons: ['files_analyzed_budget_exceeded'],
        }),
      ).toBe(true);

      const distinctHead = await repo.findOrCreatePendingRun(db.prisma, {
        repositoryId: 10,
        prNumber: 5,
        baseSha: BASE_B,
        headSha: HEAD_2,
        prTitle: 'Add feature v2',
      });
      expect(distinctHead.id).not.toBe(distinctBase.run.id);

      const supersededCount = await repo.supersedeDriftedRunsForPr(db.prisma, {
        repositoryId: 10,
        prNumber: 5,
        currentBaseSha: BASE_B,
        currentHeadSha: HEAD_2,
      });
      expect(supersededCount).toBe(1);
      const driftedRow = await repo.findByIdentity(db.prisma, {
        repositoryId: 10,
        prNumber: 5,
        baseSha: BASE_B,
        headSha: HEAD_1,
      });
      expect(driftedRow?.status).toBe('SUPERSEDED');
      expect(driftedRow?.supersededByHeadSha).toBe(HEAD_2);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('enforces fail-closed Redis concurrency slots using Redis TIME clock skew isolation and ownership release', async () => {
    let redisServerClockMs = 1_000_000;
    const skewedWorkerClockMs = 1_600_000;

    const activeSets = new Map<string, Map<string, number>>();
    let outage = false;

    const fakeRedis = {
      eval: async (
        script: string,
        _numKeys: number,
        key: string,
        ...args: string[]
      ): Promise<number> => {
        await Promise.resolve();
        const isAcquire = script.includes("ZADD', key, expiresAtMs");
        const isRenew = script.includes("ZADD', key, 'XX'");

        if (outage && (isAcquire || isRenew)) {
          throw new Error('ECONNREFUSED');
        }

        const nowMs = redisServerClockMs;
        const set = activeSets.get(key) ?? new Map<string, number>();
        activeSets.set(key, set);

        if (isAcquire) {
          const ttlMs = Number(args[0]);
          const maxConcurrent = Number(args[1]);
          const token = args[2] ?? '';
          for (const [k, score] of set.entries()) {
            if (score <= nowMs) set.delete(k);
          }
          if (set.size >= maxConcurrent) return 0;
          set.set(token, nowMs + ttlMs);
          return 1;
        }

        if (isRenew) {
          const ttlMs = Number(args[0]);
          const token = args[1] ?? '';
          for (const [k, score] of set.entries()) {
            if (score <= nowMs) set.delete(k);
          }
          if (!set.has(token)) return 0;
          set.set(token, nowMs + ttlMs);
          return 1;
        }

        const token = args[0] ?? '';
        const currentScore = set.get(token);
        if (currentScore === undefined) return 0;
        set.delete(token);
        return currentScore <= nowMs ? 0 : 1;
      },
    };

    const limiterHostA = createInstallationLimiter({
      redis: fakeRedis as unknown as Pick<Redis, 'eval'>,
      maxConcurrentPerInstallation: 1,
      defaultLeaseTtlMs: 10000,
      logger: silentLogger,
      nowMs: () => skewedWorkerClockMs,
      ownerId: 'host-a',
    });
    const limiterHostB = createInstallationLimiter({
      redis: fakeRedis as unknown as Pick<Redis, 'eval'>,
      maxConcurrentPerInstallation: 2,
      defaultLeaseTtlMs: 10000,
      logger: silentLogger,
      nowMs: () => redisServerClockMs,
      ownerId: 'host-b',
    });

    const tokenB = await limiterHostB.acquireSlot('777', 5000);
    expect(tokenB).not.toBeNull();
    expect(await limiterHostA.acquireSlot('777', 5000)).toBeNull();
    expect(await limiterHostA.releaseSlot('777', 'foreign-token')).toBe(false);
    expect(activeSets.get('inst_concurrency_777')?.size).toBe(1);

    if (tokenB) {
      expect(await limiterHostB.releaseSlot('777', tokenB)).toBe(true);
      expect(await limiterHostB.releaseSlot('777', tokenB)).toBe(false);
    }

    const tokenB2 = await limiterHostB.acquireSlot('777', 5000);
    const tokenB3 = await limiterHostB.acquireSlot('777', 5000);
    expect(tokenB2).not.toBeNull();
    expect(tokenB3).not.toBeNull();
    await expect(
      limiterHostB.withInstallationPermit('777', async () => Promise.resolve('nope')),
    ).rejects.toBeInstanceOf(RateLimitError);

    redisServerClockMs += 20000;
    if (tokenB2) {
      expect(await limiterHostB.releaseSlot('777', tokenB2)).toBe(false);
    }
    const outcome = await limiterHostB.withInstallationPermit('777', async () =>
      Promise.resolve('ok'),
    );
    expect(outcome).toBe('ok');
    expect(activeSets.get('inst_concurrency_777')?.size ?? 0).toBe(0);

    await expect(
      limiterHostB.withInstallationPermit('777', async () => {
        await Promise.resolve();
        throw new Error('domain operation failed');
      }),
    ).rejects.toThrow('domain operation failed');
    expect(activeSets.get('inst_concurrency_777')?.size ?? 0).toBe(0);

    outage = true;
    await expect(
      limiterHostB.withInstallationPermit('777', async () => Promise.resolve('must-not-bypass')),
    ).rejects.toMatchObject({
      code: 'INSTALLATION_LIMITER_UNAVAILABLE',
      isRetryable: true,
    });

    outage = false;
    await expect(
      limiterHostB.withInstallationPermit('777', async () => Promise.resolve('recovered-ok')),
    ).resolves.toBe('recovered-ok');
  });

  it('handles cooperative abort release, uncooperative / stuck async work without early release, and active DB lease expiry cleanly', async () => {
    vi.useFakeTimers({ now: 2_000_000 });
    try {
      const activeSets = new Map<string, Map<string, number>>();
      let redisHealthy = true;
      let releaseCallCount = 0;

      const fakeRedis = {
        eval: async (
          script: string,
          _numKeys: number,
          key: string,
          ...args: string[]
        ): Promise<number> => {
          await Promise.resolve();
          const isAcquire = script.includes("ZADD', key, expiresAtMs");
          const isRenew = script.includes("ZADD', key, 'XX'");
          const isRelease = script.includes("'ZREM'");

          if (!redisHealthy && !isRelease) {
            throw new Error('Redis unreachable during heartbeat');
          }

          const nowMs = Date.now();
          const set = activeSets.get(key) ?? new Map<string, number>();
          activeSets.set(key, set);

          if (isAcquire) {
            const ttlMs = Number(args[0]);
            const maxConcurrent = Number(args[1]);
            const token = args[2] ?? '';
            for (const [k, score] of set.entries()) {
              if (score <= nowMs) set.delete(k);
            }
            if (set.size >= maxConcurrent) return 0;
            set.set(token, nowMs + ttlMs);
            return 1;
          }

          if (isRenew) {
            const ttlMs = Number(args[0]);
            const token = args[1] ?? '';
            for (const [k, score] of set.entries()) {
              if (score <= nowMs) set.delete(k);
            }
            if (!set.has(token)) return 0;
            set.set(token, nowMs + ttlMs);
            return 1;
          }

          if (isRelease) {
            releaseCallCount += 1;
            const token = args[0] ?? '';
            const currentScore = set.get(token);
            if (currentScore === undefined) return 0;
            set.delete(token);
            return currentScore <= nowMs ? 0 : 1;
          }

          return 0;
        },
      };

      const limiter = createInstallationLimiter({
        redis: fakeRedis as unknown as Pick<Redis, 'eval'>,
        maxConcurrentPerInstallation: 1,
        defaultLeaseTtlMs: 2000,
        defaultCancelGraceMs: 400,
        logger: silentLogger,
        nowMs: () => Date.now(),
      });

      releaseCallCount = 0;
      const longTask = limiter.withInstallationPermit('888', async (signal) => {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => {
            resolve();
          }, 4000);
          signal.addEventListener('abort', () => {
            clearTimeout(timer);
            reject(new Error('Should not abort while Redis is healthy'));
          });
        });
        return 'long-ok';
      });
      await vi.advanceTimersByTimeAsync(4100);
      await expect(longTask).resolves.toBe('long-ok');
      expect(releaseCallCount).toBe(1);
      expect(activeSets.get('inst_concurrency_888')?.size ?? 0).toBe(0);

      releaseCallCount = 0;
      const cooperativeTask = limiter.withInstallationPermit('888', async (signal) => {
        redisHealthy = false;
        await new Promise<void>((_resolve, reject) => {
          const timer = setTimeout(() => {
            reject(new Error('Should cancel on signal'));
          }, 10_000);
          signal.addEventListener('abort', () => {
            clearTimeout(timer);
            reject(
              signal.reason instanceof Error
                ? signal.reason
                : new RetryableError('Aborted cleanly', 'INSTALLATION_LIMITER_LEASE_LOST'),
            );
          });
        });
        return 'unreachable';
      });
      const assertCoop = expect(cooperativeTask).rejects.toMatchObject({
        code: 'INSTALLATION_LIMITER_LEASE_LOST',
        isRetryable: true,
      });
      await vi.advanceTimersByTimeAsync(1700);
      await assertCoop;
      expect(releaseCallCount).toBe(1);
      expect(activeSets.get('inst_concurrency_888')?.size ?? 0).toBe(0);

      redisHealthy = true;
      releaseCallCount = 0;
      let dbOpCompletedLate = false;

      const uncooperativeTask = limiter.withInstallationPermit('888', async () => {
        redisHealthy = false;
        await new Promise<void>((resolve) => {
          const slowDbTimer = setTimeout(() => {
            dbOpCompletedLate = true;
            resolve();
          }, 5000);
          slowDbTimer.unref();
        });
        return 'late-db-ok';
      });

      const assertUncooperative = expect(uncooperativeTask).rejects.toMatchObject({
        code: 'INSTALLATION_LIMITER_LEASE_LOST',
        isRetryable: true,
      });

      await vi.advanceTimersByTimeAsync(2050);
      await assertUncooperative;
      expect(dbOpCompletedLate).toBe(false);
      expect(releaseCallCount).toBe(0);

      redisHealthy = true;
      await vi.advanceTimersByTimeAsync(3500);
      expect(dbOpCompletedLate).toBe(true);
      expect(releaseCallCount).toBe(0);

      releaseCallCount = 0;
      let rejectStuck!: (err: Error) => void;
      const stuckTask = limiter.withInstallationPermit('888', async () => {
        redisHealthy = false;
        await new Promise<void>((_resolve, reject) => {
          rejectStuck = reject;
        });
        return 'never';
      });
      const assertStuck = expect(stuckTask).rejects.toMatchObject({
        code: 'INSTALLATION_LIMITER_LEASE_LOST',
        isRetryable: true,
      });
      await vi.advanceTimersByTimeAsync(2050);
      await assertStuck;
      expect(releaseCallCount).toBe(0);

      rejectStuck(new Error('Late async DB connection reset'));
      await vi.advanceTimersByTimeAsync(50);
      expect(releaseCallCount).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('tracks completed, failed, and stalled counts via attachWorkerTelemetry', () => {
    const emitter = new EventEmitter();
    const telemetry = attachWorkerTelemetry(emitter as never, 'pr-reviews', silentLogger);

    emitter.emit('completed', { id: 'job-1', name: 'BRANCH_PUSH', attemptsMade: 1 });
    emitter.emit(
      'failed',
      { id: 'job-2', name: 'BRANCH_PUSH_CONTINUE', attemptsMade: 2 },
      new Error('Rate limit'),
    );
    emitter.emit('stalled', 'job-3');
    emitter.emit('error', new Error('Redis blip'));

    expect(telemetry).toEqual({
      completedCount: 1,
      failedCount: 1,
      stalledCount: 1,
    });
  });

  it('prevents shorter-TTL acquires or renewals from shortening Redis key PEXPIRE below longer active slots (Finding C)', async () => {
    let redisServerClockMs = 10_000_000;

    interface SimulatedSortedSetKey {
      members: Map<string, number>;
      keyExpiresAtMs: number | null;
    }
    const store = new Map<string, SimulatedSortedSetKey>();

    const evictIfKeyExpired = (key: string, nowMs: number): SimulatedSortedSetKey | undefined => {
      const entry = store.get(key);
      if (!entry) return undefined;
      if (entry.keyExpiresAtMs !== null && entry.keyExpiresAtMs <= nowMs) {
        store.delete(key);
        return undefined;
      }
      return entry;
    };

    const getTopScore = (members: Map<string, number>): number | null => {
      let max: number | null = null;
      for (const score of members.values()) {
        if (max === null || score > max) {
          max = score;
        }
      }
      return max;
    };

    const applyMaxKeyTtl = (
      entry: SimulatedSortedSetKey,
      nowMs: number,
      ttlMs: number,
      fallbackExpiresAtMs: number,
      safetyMarginMs: number,
    ): void => {
      const topScore = getTopScore(entry.members);
      const maxExpiresAtMs =
        topScore !== null && topScore > fallbackExpiresAtMs ? topScore : fallbackExpiresAtMs;
      const longestRemainingMs = Math.max(ttlMs, maxExpiresAtMs - nowMs);
      let targetKeyTtlMs = longestRemainingMs + Math.max(1000, safetyMarginMs);
      const currentPttl =
        entry.keyExpiresAtMs !== null ? Math.max(0, entry.keyExpiresAtMs - nowMs) : -2;
      if (currentPttl > targetKeyTtlMs) {
        targetKeyTtlMs = currentPttl;
      }
      entry.keyExpiresAtMs = nowMs + targetKeyTtlMs;
    };

    const fakeRedis = {
      eval: async (
        script: string,
        _numKeys: number,
        key: string,
        ...args: string[]
      ): Promise<number> => {
        await Promise.resolve();
        const nowMs = redisServerClockMs;
        let entry = evictIfKeyExpired(key, nowMs);

        if (script.includes("ZADD', key, expiresAtMs")) {
          const ttlMs = Number(args[0]);
          const maxConcurrent = Number(args[1]);
          const token = args[2] ?? '';
          const safetyMarginMs = Number(args[3] ?? '60000');
          if (!entry) {
            entry = { members: new Map(), keyExpiresAtMs: null };
            store.set(key, entry);
          }
          for (const [m, s] of entry.members.entries()) {
            if (s <= nowMs) entry.members.delete(m);
          }
          if (entry.members.size >= maxConcurrent) return 0;
          const expiresAtMs = nowMs + ttlMs;
          entry.members.set(token, expiresAtMs);
          applyMaxKeyTtl(entry, nowMs, ttlMs, expiresAtMs, safetyMarginMs);
          return 1;
        }

        if (script.includes("ZADD', key, 'XX'")) {
          const ttlMs = Number(args[0]);
          const token = args[1] ?? '';
          const safetyMarginMs = Number(args[2] ?? '60000');
          if (!entry) return 0;
          for (const [m, s] of entry.members.entries()) {
            if (s <= nowMs) entry.members.delete(m);
          }
          if (!entry.members.has(token)) return 0;
          const newExpiresAtMs = nowMs + ttlMs;
          entry.members.set(token, newExpiresAtMs);
          applyMaxKeyTtl(entry, nowMs, ttlMs, newExpiresAtMs, safetyMarginMs);
          return 1;
        }

        if (script.includes("'ZREM'")) {
          const token = args[0] ?? '';
          if (!entry) return 0;
          const score = entry.members.get(token);
          if (score === undefined) return 0;
          entry.members.delete(token);
          if (entry.members.size === 0) {
            store.delete(key);
          }
          return score <= nowMs ? 0 : 1;
        }

        return 0;
      },
    };

    const limiter = createInstallationLimiter({
      redis: fakeRedis as unknown as Pick<Redis, 'eval'>,
      maxConcurrentPerInstallation: 2,
      defaultLeaseTtlMs: 60_000,
      keyExpirySafetyMarginMs: 60_000,
      logger: silentLogger,
      ownerId: 'mixed-ttl',
    });

    const tokenLong = await limiter.acquireSlot('9001', 60_000);
    if (!tokenLong) {
      throw new Error('Expected long-TTL slot acquisition to succeed');
    }
    expect(store.get('inst_concurrency_9001')?.keyExpiresAtMs).toBe(redisServerClockMs + 120_000);

    redisServerClockMs += 1_000;
    const tokenShort = await limiter.acquireSlot('9001', 1_000);
    if (!tokenShort) {
      throw new Error('Expected short-TTL slot acquisition to succeed');
    }
    expect(store.get('inst_concurrency_9001')?.keyExpiresAtMs).toBe(10_000_000 + 120_000);

    redisServerClockMs += 500;
    expect(await limiter.renewSlot('9001', tokenShort, 1_000)).toBe(true);
    expect(store.get('inst_concurrency_9001')?.keyExpiresAtMs).toBe(10_000_000 + 120_000);

    redisServerClockMs = 10_005_000;
    const tokenThird = await limiter.acquireSlot('9001', 5_000);
    if (!tokenThird) {
      throw new Error('Expected third slot acquisition to succeed');
    }
    const membersAfterPrune = store.get('inst_concurrency_9001')?.members;
    expect(membersAfterPrune?.has(tokenLong)).toBe(true);
    expect(membersAfterPrune?.has(tokenShort)).toBe(false);
    expect(membersAfterPrune?.has(tokenThird)).toBe(true);
    expect(store.get('inst_concurrency_9001')?.keyExpiresAtMs).toBe(10_000_000 + 120_000);

    expect(await limiter.releaseSlot('9001', tokenThird)).toBe(true);
    expect(store.get('inst_concurrency_9001')).toBeDefined();
    expect(await limiter.releaseSlot('9001', tokenLong)).toBe(true);
    expect(store.get('inst_concurrency_9001')).toBeUndefined();

    const reverseShort = await limiter.acquireSlot('9002', 1_000);
    expect(reverseShort).not.toBeNull();
    expect(store.get('inst_concurrency_9002')?.keyExpiresAtMs).toBe(redisServerClockMs + 61_000);
    redisServerClockMs += 100;
    const reverseLong = await limiter.acquireSlot('9002', 60_000);
    expect(reverseLong).not.toBeNull();
    expect(store.get('inst_concurrency_9002')?.keyExpiresAtMs).toBe(redisServerClockMs + 120_000);
  });

  it('persists and retrieves Unicode-heavy summaryMarkdown exceeding MySQL TEXT 65,535 bytes without truncation or corruption', async () => {
    const MYSQL_TEXT_MAX_BYTES = 65_535;
    const MYSQL_MEDIUMTEXT_MAX_BYTES = 16_777_215;

    const db = createFakeReviewRunPrisma();
    const repo = new ReviewRunRepository();
    const claim = await repo.claimLease(db.prisma, {
      repositoryId: 10,
      prNumber: 77,
      baseSha: BASE_A,
      headSha: HEAD_1,
      prTitle: 'Unicode summary persistence test',
      workerId: 'worker-unicode',
      leaseTtlMs: 30_000,
    });
    expect(claim.claimed).toBe(true);
    if (!claim.claimed) {
      throw new Error('Expected lease claim to succeed');
    }

    const marker = `<!-- ai-pr-reviewer:run=${String(claim.run.id)}:base=${BASE_A}:head=${HEAD_1} -->`;
    // ~36,000 JS chars, > 75,000 UTF-8 bytes (exceeds TEXT 65,535 bytes, well below MEDIUMTEXT 16,777,215 bytes)
    const unicodeBody = `${'🚨安全审查_日本語_éàü_Ж_'.repeat(2000)}\n\n${marker}`;
    const byteLength = Buffer.byteLength(unicodeBody, 'utf8');
    expect(unicodeBody.length).toBeLessThanOrEqual(60_000);
    expect(byteLength).toBeGreaterThan(MYSQL_TEXT_MAX_BYTES);
    expect(byteLength).toBeLessThan(MYSQL_MEDIUMTEXT_MAX_BYTES);

    const persisted = await repo.persistAnalysisAndSummary(db.prisma, {
      reviewRunId: claim.run.id,
      workerId: 'worker-unicode',
      leaseVersion: claim.run.leaseVersion,
      aiStatus: 'SUCCESS',
      filesTotal: 1,
      filesReviewed: 1,
      filesSkipped: 0,
      isPartial: false,
      partialReasons: [],
      summaryMarkdown: unicodeBody,
      findings: [],
    });
    expect(persisted).toBe(true);

    const afterPersist = await repo.findByIdentity(db.prisma, {
      repositoryId: 10,
      prNumber: 77,
      baseSha: BASE_A,
      headSha: HEAD_1,
    });
    expect(afterPersist?.summaryMarkdown).toBe(unicodeBody);
    expect(Buffer.byteLength(afterPersist?.summaryMarkdown ?? '', 'utf8')).toBe(byteLength);

    const completed = await repo.markCompleted(db.prisma, {
      reviewRunId: claim.run.id,
      workerId: 'worker-unicode',
      leaseVersion: claim.run.leaseVersion,
      status: 'COMPLETED',
      githubReviewId: 54321n,
      summaryMarkdown: unicodeBody,
    });
    expect(completed).toBe(true);

    const afterComplete = await repo.findByIdentity(db.prisma, {
      repositoryId: 10,
      prNumber: 77,
      baseSha: BASE_A,
      headSha: HEAD_1,
    });
    expect(afterComplete?.summaryMarkdown).toBe(unicodeBody);
    expect(afterComplete?.summaryMarkdown?.endsWith(marker)).toBe(true);
    expect(Buffer.byteLength(afterComplete?.summaryMarkdown ?? '', 'utf8')).toBe(byteLength);
  });
});
