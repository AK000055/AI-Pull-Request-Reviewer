import {
  Prisma,
  type BranchPushPhase,
  type BranchPushStatus,
  type OutboxEventType,
  type OutboxStatus,
  type PrismaClient,
  type ReviewRunStatus,
  type WebhookDeliveryStatus,
} from '@prisma/client';
import pino from 'pino';
import { describe, expect, it, vi } from 'vitest';
import { BranchPushRepository } from '../../src/database/repositories/branch-push.repository.js';
import { ALL_OUTBOX_EVENT_TYPES } from '../../src/config/supported-events.js';
import { OutboxRepository } from '../../src/database/repositories/outbox.repository.js';
import { WebhookDeliveryRepository } from '../../src/database/repositories/webhook-delivery.repository.js';
import { InstallationRepository } from '../../src/modules/github/installation.repository.js';
import { WebhookAcceptanceService } from '../../src/modules/github/webhook-acceptance.service.js';
import type { ParsedWebhookEvent } from '../../src/modules/github/webhook-events.js';
import { ServiceUnavailableError } from '../../src/utils/errors.js';

const silentLogger = pino({ level: 'silent' });
const BASE_SHA = '1111111111111111111111111111111111111111';
const HEAD_SHA = '2222222222222222222222222222222222222222';
const HEAD_SHA_2 = '3333333333333333333333333333333333333333';

function makeP2002(): Prisma.PrismaClientKnownRequestError {
  return new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
    code: 'P2002',
    clientVersion: '6.19.3',
  });
}

function createPullRequestEvent(deliveryId: string, headSha = HEAD_SHA): ParsedWebhookEvent {
  return {
    kind: 'pull_request',
    deliveryId,
    eventName: 'pull_request',
    action: 'opened',
    repository: {
      installationId: 9001n,
      githubRepoId: 42n,
      installationIdStr: '9001',
      githubRepoIdStr: '42',
      owner: 'acme',
      name: 'widget',
      fullName: 'acme/widget',
      isPrivate: true,
      defaultBranch: 'main',
      accountType: 'Organization',
    },
    prNumber: 12,
    prTitle: 'Add validation',
    baseBranch: 'main',
    baseSha: BASE_SHA,
    headSha,
    jobId: `pr_review_r42_p12_b${BASE_SHA}_h${headSha}`,
  };
}

function createBranchPushEvent(deliveryId: string, afterSha = HEAD_SHA): ParsedWebhookEvent {
  const parentPushId = afterSha === HEAD_SHA ? 'a'.repeat(64) : 'b'.repeat(64);
  return {
    kind: 'push',
    deliveryId,
    eventName: 'push',
    repository: {
      installationId: 9001n,
      githubRepoId: 42n,
      installationIdStr: '9001',
      githubRepoIdStr: '42',
      owner: 'acme',
      name: 'widget',
      fullName: 'acme/widget',
      isPrivate: false,
      defaultBranch: 'main',
      accountType: 'Organization',
    },
    ref: 'refs/heads/main',
    pushedBranch: 'main',
    beforeSha: BASE_SHA,
    afterSha,
    forced: false,
    parentPushId,
    jobId: `pr_push_r42_p${parentPushId}`,
  };
}

interface Store {
  installations: Array<{
    id: number;
    installationId: bigint;
    accountLogin: string;
    accountType: string;
    status: string;
  }>;
  repositories: Array<{
    id: number;
    githubRepoId: bigint;
    installationDbId: number;
    owner: string;
    name: string;
    fullName: string;
    isPrivate: boolean;
    defaultBranch: string;
  }>;
  deliveries: Array<{
    id: number;
    deliveryId: string;
    eventName: string;
    action: string | null;
    installationId: bigint | null;
    githubRepoId: bigint | null;
    repositoryDbId: number | null;
    prNumber: number | null;
    baseSha: string | null;
    headSha: string | null;
    status: WebhookDeliveryStatus;
    duplicateHitCount: number;
    rejectionReason: string | null;
    receivedAt: Date;
    processedAt: Date | null;
  }>;
  checkpoints: Array<{
    id: number;
    parentPushId: string;
    webhookDeliveryId: number;
    repositoryId: number;
    installationId: bigint;
    pushedBranch: string;
    beforeSha: string;
    afterSha: string;
    phase: BranchPushPhase;
    reconciliationPass: number;
    nextPage: number;
    hasMore: boolean;
    status: BranchPushStatus;
  }>;
  outbox: Array<{
    id: number;
    webhookDeliveryId: number | null;
    parentPushId: string | null;
    eventType: OutboxEventType;
    idempotencyKey: string;
    jobId: string;
    payloadJson: unknown;
    status: OutboxStatus;
    attempts: number;
    nextAttemptAt: Date;
    lockedBy: string | null;
    lockedUntil: Date | null;
    lastError: string | null;
    dispatchedAt: Date | null;
    createdAt: Date;
  }>;
  reviewRuns: Array<{
    repositoryId: number;
    prNumber: number;
    baseSha: string;
    headSha: string;
    status: ReviewRunStatus;
  }>;
}

function createInMemoryWebhookPrisma() {
  const store: Store = {
    installations: [],
    repositories: [],
    deliveries: [],
    checkpoints: [],
    outbox: [],
    reviewRuns: [],
  };

  let nextId = 1;
  let insideTransaction = false;

  const models = {
    githubInstallation: {
      upsert: (args: {
        where: { installationId: bigint };
        update: { accountLogin: string; accountType: string };
        create: {
          installationId: bigint;
          accountLogin: string;
          accountType: string;
          status: string;
        };
      }) => {
        const existing = store.installations.find(
          (i) => i.installationId === args.where.installationId,
        );
        if (existing) {
          existing.accountLogin = args.update.accountLogin;
          existing.accountType = args.update.accountType;
          return Promise.resolve({ id: existing.id });
        }
        const created = { id: nextId++, ...args.create };
        store.installations.push(created);
        return Promise.resolve({ id: created.id });
      },
      findUnique: (args: { where: { installationId: bigint } }) =>
        Promise.resolve(
          store.installations.find((i) => i.installationId === args.where.installationId) ?? null,
        ),
      updateMany: () => Promise.resolve({ count: 0 }),
    },
    repository: {
      upsert: (args: {
        where: { githubRepoId: bigint };
        update: {
          installationDbId: number;
          owner: string;
          name: string;
          fullName: string;
          isPrivate: boolean;
          defaultBranch: string;
        };
        create: {
          githubRepoId: bigint;
          installationDbId: number;
          owner: string;
          name: string;
          fullName: string;
          isPrivate: boolean;
          defaultBranch: string;
        };
      }) => {
        const existing = store.repositories.find((r) => r.githubRepoId === args.where.githubRepoId);
        if (existing) {
          Object.assign(existing, args.update);
          return Promise.resolve({ id: existing.id });
        }
        const created = { id: nextId++, ...args.create };
        store.repositories.push(created);
        return Promise.resolve({ id: created.id });
      },
      findUnique: (args: { where: { githubRepoId: bigint } }) =>
        Promise.resolve(
          store.repositories.find((r) => r.githubRepoId === args.where.githubRepoId) ?? null,
        ),
    },
    webhookDelivery: {
      findUnique: (args: { where: { deliveryId: string } }) =>
        Promise.resolve(
          store.deliveries.find((d) => d.deliveryId === args.where.deliveryId) ?? null,
        ),
      create: (args: {
        data: Omit<Store['deliveries'][number], 'id' | 'duplicateHitCount' | 'receivedAt'>;
      }) => {
        if (store.deliveries.some((d) => d.deliveryId === args.data.deliveryId)) {
          return Promise.reject(makeP2002());
        }
        const created = {
          id: nextId++,
          duplicateHitCount: 0,
          receivedAt: new Date(),
          ...args.data,
        };
        store.deliveries.push(created);
        return Promise.resolve(created);
      },
      update: (args: {
        where: { deliveryId: string };
        data: {
          status?: WebhookDeliveryStatus;
          processedAt?: Date | null;
          rejectionReason?: string | null;
          repositoryDbId?: number | null;
          duplicateHitCount?: { increment: number };
        };
      }) => {
        const found = store.deliveries.find((d) => d.deliveryId === args.where.deliveryId);
        if (!found) {
          return Promise.reject(new Error(`Missing delivery ${args.where.deliveryId}`));
        }
        if (args.data.duplicateHitCount?.increment) {
          found.duplicateHitCount += args.data.duplicateHitCount.increment;
        }
        if (args.data.status !== undefined) found.status = args.data.status;
        if (args.data.processedAt !== undefined) found.processedAt = args.data.processedAt;
        if (args.data.rejectionReason !== undefined)
          found.rejectionReason = args.data.rejectionReason;
        if (args.data.repositoryDbId !== undefined) found.repositoryDbId = args.data.repositoryDbId;
        return Promise.resolve(found);
      },
      updateMany: (args: {
        where: { id?: number; status?: WebhookDeliveryStatus; deliveryId?: string };
        data: {
          status?: WebhookDeliveryStatus;
          processedAt?: Date;
          rejectionReason?: string | null;
          duplicateHitCount?: { increment: number };
        };
      }) => {
        let count = 0;
        for (const d of store.deliveries) {
          if (args.where.id !== undefined && d.id !== args.where.id) continue;
          if (args.where.deliveryId !== undefined && d.deliveryId !== args.where.deliveryId)
            continue;
          if (args.where.status !== undefined && d.status !== args.where.status) continue;
          if (args.data.duplicateHitCount?.increment) {
            d.duplicateHitCount += args.data.duplicateHitCount.increment;
          }
          if (args.data.status !== undefined) d.status = args.data.status;
          if (args.data.processedAt !== undefined) d.processedAt = args.data.processedAt;
          if (args.data.rejectionReason !== undefined)
            d.rejectionReason = args.data.rejectionReason;
          count += 1;
        }
        return Promise.resolve({ count });
      },
    },
    branchPushCheckpoint: {
      findUnique: (args: { where: { parentPushId: string } }) =>
        Promise.resolve(
          store.checkpoints.find((c) => c.parentPushId === args.where.parentPushId) ?? null,
        ),
      create: (args: { data: Omit<Store['checkpoints'][number], 'id'> }) => {
        if (store.checkpoints.some((c) => c.parentPushId === args.data.parentPushId)) {
          return Promise.reject(makeP2002());
        }
        const created = { id: nextId++, ...args.data };
        store.checkpoints.push(created);
        return Promise.resolve(created);
      },
      updateMany: () => Promise.resolve({ count: 0 }),
    },
    reviewOutbox: {
      count: (args?: {
        where?: {
          status?: OutboxStatus;
          attempts?: { gt: number };
          lockedUntil?: { lt: Date };
          eventType?: OutboxEventType | { in?: OutboxEventType[]; notIn?: OutboxEventType[] };
        };
      }) => {
        const total = store.outbox.filter((o) => {
          if (args?.where?.status && o.status !== args.where.status) return false;
          if (args?.where?.attempts?.gt !== undefined && o.attempts <= args.where.attempts.gt)
            return false;
          if (
            args?.where?.lockedUntil?.lt &&
            (o.lockedUntil === null || o.lockedUntil >= args.where.lockedUntil.lt)
          )
            return false;
          const et = args?.where?.eventType;
          if (typeof et === 'string' && o.eventType !== et) return false;
          if (et && typeof et === 'object') {
            if (et.in && !et.in.includes(o.eventType)) return false;
            if (et.notIn && et.notIn.includes(o.eventType)) return false;
          }
          return true;
        }).length;
        return Promise.resolve(total);
      },
      findFirst: (args: {
        where: {
          webhookDeliveryId?: number;
          status?: OutboxStatus;
          eventType?: OutboxEventType | { in?: OutboxEventType[] };
        };
      }) => {
        const matches = store.outbox.filter((o) => {
          if (
            args.where.webhookDeliveryId !== undefined &&
            o.webhookDeliveryId !== args.where.webhookDeliveryId
          )
            return false;
          if (args.where.status !== undefined && o.status !== args.where.status) return false;
          const et = args.where.eventType;
          if (typeof et === 'string' && o.eventType !== et) return false;
          if (et && typeof et === 'object' && et.in && !et.in.includes(o.eventType)) return false;
          return true;
        });
        return Promise.resolve(matches[0] ?? null);
      },
      findUnique: (args: { where: { idempotencyKey: string } }) =>
        Promise.resolve(
          store.outbox.find((o) => o.idempotencyKey === args.where.idempotencyKey) ?? null,
        ),
      create: (args: {
        data: {
          webhookDeliveryId: number | null;
          parentPushId: string | null;
          eventType: OutboxEventType;
          idempotencyKey: string;
          jobId: string;
          payloadJson: unknown;
          status: OutboxStatus;
        };
      }) => {
        if (store.outbox.some((o) => o.idempotencyKey === args.data.idempotencyKey)) {
          return Promise.reject(makeP2002());
        }
        const created = {
          id: nextId++,
          ...args.data,
          attempts: 0,
          nextAttemptAt: new Date(),
          lockedBy: null,
          lockedUntil: null,
          lastError: null,
          dispatchedAt: null,
          createdAt: new Date(),
        };
        store.outbox.push(created);
        return Promise.resolve(created);
      },
      updateMany: (args: {
        where: { id?: number; status?: OutboxStatus };
        data: Partial<Store['outbox'][number]>;
      }) => {
        let count = 0;
        for (const o of store.outbox) {
          if (args.where.id !== undefined && o.id !== args.where.id) continue;
          if (args.where.status !== undefined && o.status !== args.where.status) continue;
          Object.assign(o, args.data);
          count += 1;
        }
        return Promise.resolve({ count });
      },
    },
    reviewRun: {
      findUnique: (args: {
        where: {
          repositoryId_prNumber_baseSha_headSha: {
            repositoryId: number;
            prNumber: number;
            baseSha: string;
            headSha: string;
          };
        };
      }) => {
        const key = args.where.repositoryId_prNumber_baseSha_headSha;
        const found =
          store.reviewRuns.find(
            (r) =>
              r.repositoryId === key.repositoryId &&
              r.prNumber === key.prNumber &&
              r.baseSha === key.baseSha &&
              r.headSha === key.headSha,
          ) ?? null;
        return Promise.resolve(found);
      },
    },
  };

  const db = {
    ...models,
    isInsideTransaction: () => insideTransaction,
    $transaction: async <T>(fn: (tx: typeof models) => Promise<T>): Promise<T> => {
      const snapshot = structuredClone(store);
      insideTransaction = true;
      try {
        return await fn(models);
      } catch (err) {
        // Restore state on rolled-back MySQL transaction
        store.installations = snapshot.installations;
        store.repositories = snapshot.repositories;
        store.deliveries = snapshot.deliveries;
        store.checkpoints = snapshot.checkpoints;
        store.outbox = snapshot.outbox;
        store.reviewRuns = snapshot.reviewRuns;
        throw err;
      } finally {
        insideTransaction = false;
      }
    },
  };

  return { prisma: db as unknown as PrismaClient, rawDb: db, store };
}

function buildService(
  dbState: ReturnType<typeof createInMemoryWebhookPrisma>,
  enqueueJob?: (eventType: OutboxEventType, payload: unknown, jobId: string) => Promise<void>,
  maxOutboxPending = 100,
) {
  return new WebhookAcceptanceService({
    prisma: dbState.prisma,
    installationRepo: new InstallationRepository(),
    deliveryRepo: new WebhookDeliveryRepository(),
    branchPushRepo: new BranchPushRepository(),
    outboxRepo: new OutboxRepository(),
    maxOutboxPending,
    fastPathTimeoutMs: 250,
    supportedEventTypes: ALL_OUTBOX_EVENT_TYPES,
    ...(enqueueJob ? { enqueueJob } : {}),
    logger: silentLogger,
    now: () => new Date('2026-01-01T12:00:00.000Z'),
  });
}

describe('WebhookAcceptanceService & Repositories (mocked MySQL transactions)', () => {
  it('persists delivery + outbox atomically inside MySQL TX BEFORE calling BullMQ, then returns 202 queued', async () => {
    const dbState = createInMemoryWebhookPrisma();
    const enqueueJob = vi.fn(() => {
      // Redis/BullMQ must execute AFTER MySQL transaction commits
      expect(dbState.rawDb.isInsideTransaction()).toBe(false);
      return Promise.resolve();
    });
    const service = buildService(dbState, enqueueJob);

    const result = await service.acceptEvent(createPullRequestEvent('deliv-1'));
    expect(result.httpStatus).toBe(202);
    expect(result.body.status).toBe('queued');
    expect(enqueueJob).toHaveBeenCalledTimes(1);
    expect(dbState.store.deliveries).toHaveLength(1);
    expect(dbState.store.deliveries[0]?.status).toBe('QUEUED');
    expect(dbState.store.outbox[0]?.status).toBe('DISPATCHED');
  });

  it('replays terminal deliveryId safely with duplicateHitCount and recovers PENDING deliveryId on ACCEPTED retry', async () => {
    const dbState = createInMemoryWebhookPrisma();
    const enqueueJob = vi
      .fn()
      .mockRejectedValueOnce(new Error('Redis offline during first webhook'))
      .mockResolvedValueOnce(undefined);

    const service = buildService(dbState, enqueueJob);

    // First delivery succeeds MySQL TX, fails fast-path Redis -> 202 + PENDING/ACCEPTED
    const first = await service.acceptEvent(createPullRequestEvent('deliv-retry'));
    expect(first.httpStatus).toBe(202);
    expect(first.body.status).toBe('accepted_pending_dispatch');
    expect(dbState.store.deliveries[0]?.status).toBe('ACCEPTED');
    expect(dbState.store.outbox[0]?.status).toBe('PENDING');

    // Retried deliveryId while outbox PENDING MUST recover & return 202, not discard as duplicate!
    const recovery = await service.acceptEvent(createPullRequestEvent('deliv-retry'));
    expect(recovery.httpStatus).toBe(202);
    expect(recovery.body.status).toBe('queued');
    expect(dbState.store.deliveries[0]?.status).toBe('QUEUED');
    expect(dbState.store.deliveries[0]?.duplicateHitCount).toBe(0);
    expect(dbState.store.outbox).toHaveLength(1);

    // Now delivery is terminal QUEUED -> same deliveryId replay returns 200 duplicate without re-enqueue
    const replay = await service.acceptEvent(createPullRequestEvent('deliv-retry'));
    expect(replay.httpStatus).toBe(200);
    expect(replay.body.status).toBe('duplicate');
    expect(dbState.store.deliveries[0]?.duplicateHitCount).toBe(1);
    expect(enqueueJob).toHaveBeenCalledTimes(2);
  });

  it('coalesces distinct deliveryIds for identical logical branch push to terminal DEDUPLICATED without duplicating checkpoint or outbox', async () => {
    const dbState = createInMemoryWebhookPrisma();
    const enqueueJob = vi.fn().mockResolvedValue(undefined);
    const service = buildService(dbState, enqueueJob);

    const firstPush = await service.acceptEvent(createBranchPushEvent('push-deliv-1'));
    expect(firstPush.httpStatus).toBe(202);
    expect(dbState.store.checkpoints).toHaveLength(1);
    expect(dbState.store.outbox).toHaveLength(1);

    const secondPush = await service.acceptEvent(createBranchPushEvent('push-deliv-2'));
    expect(secondPush.httpStatus).toBe(200);
    expect(secondPush.body.status).toBe('deduplicated');

    expect(dbState.store.checkpoints).toHaveLength(1);
    expect(dbState.store.outbox).toHaveLength(1);
    expect(dbState.store.deliveries).toHaveLength(2);
    expect(dbState.store.deliveries[0]?.status).toBe('QUEUED');
    expect(dbState.store.deliveries[1]?.status).toBe('DEDUPLICATED');
    expect(dbState.store.deliveries[1]?.processedAt).not.toBeNull();
    expect(enqueueJob).toHaveBeenCalledTimes(1);
  });

  it('coalesces duplicate PR (repo, prNumber, baseSha, headSha) across distinct deliveryIds while creating new jobs for new SHAs', async () => {
    const dbState = createInMemoryWebhookPrisma();
    const enqueueJob = vi.fn().mockResolvedValue(undefined);
    const service = buildService(dbState, enqueueJob);

    await service.acceptEvent(createPullRequestEvent('pr-deliv-1', HEAD_SHA));
    const dup = await service.acceptEvent(createPullRequestEvent('pr-deliv-2', HEAD_SHA));
    expect(dup.httpStatus).toBe(200);
    expect(dup.body.status).toBe('deduplicated');
    expect(dbState.store.outbox).toHaveLength(1);

    // Different headSha creates a new durable PR_REVIEW outbox entry
    const newShaResult = await service.acceptEvent(
      createPullRequestEvent('pr-deliv-3', HEAD_SHA_2),
    );
    expect(newShaResult.httpStatus).toBe(202);
    expect(dbState.store.outbox).toHaveLength(2);
  });

  it('recovers cleanly from MySQL P2002 race on concurrent distinct-delivery branch push without leaving ACCEPTED orphans', async () => {
    const dbState = createInMemoryWebhookPrisma();
    // Pre-populate original branch push directly
    const service = buildService(dbState, vi.fn().mockResolvedValue(undefined));
    await service.acceptEvent(createBranchPushEvent('race-original'));

    // Simulate TOCTOU: checkpoint lookup misses inside TX once, causing createCheckpoint P2002 rollback
    const branchPushRepo = new BranchPushRepository();
    vi.spyOn(branchPushRepo, 'findCheckpointByParentPushId').mockResolvedValueOnce(null);

    const racingService = new WebhookAcceptanceService({
      prisma: dbState.prisma,
      installationRepo: new InstallationRepository(),
      deliveryRepo: new WebhookDeliveryRepository(),
      branchPushRepo,
      outboxRepo: new OutboxRepository(),
      maxOutboxPending: 100,
      enqueueJob: vi.fn().mockResolvedValue(undefined),
      logger: silentLogger,
      now: () => new Date('2026-01-01T12:00:00.000Z'),
    });

    const raceOutcome = await racingService.acceptEvent(createBranchPushEvent('race-competitor'));
    expect(raceOutcome.httpStatus).toBe(200);
    expect(raceOutcome.body.status).toBe('deduplicated');

    const competitorRow = dbState.store.deliveries.find((d) => d.deliveryId === 'race-competitor');
    expect(competitorRow?.status).toBe('DEDUPLICATED');
    expect(competitorRow?.processedAt).not.toBeNull();
    expect(dbState.store.checkpoints).toHaveLength(1);
    expect(dbState.store.outbox).toHaveLength(1);
  });

  it('recovers InstallationRepository P2002 upsert race and enforces outbox backpressure 503', async () => {
    const dbState = createInMemoryWebhookPrisma();
    const repo = new InstallationRepository();

    vi.spyOn(dbState.prisma.githubInstallation, 'upsert').mockRejectedValueOnce(makeP2002());
    dbState.store.installations.push({
      id: 99,
      installationId: 777n,
      accountLogin: 'acme',
      accountType: 'Organization',
      status: 'active',
    });

    const recovered = await repo.upsertInstallationAndRepository(dbState.prisma, {
      installationId: 777n,
      accountLogin: 'acme',
      accountType: 'Organization',
      githubRepoId: 888n,
      owner: 'acme',
      name: 'widget',
      fullName: 'acme/widget',
      isPrivate: true,
      defaultBranch: 'main',
    });
    expect(recovered.installationDbId).toBe(99);

    // Outbox backpressure ceiling rejects NEW webhooks with 503
    dbState.store.outbox.push({
      id: 1,
      webhookDeliveryId: null,
      parentPushId: null,
      eventType: 'PR_REVIEW',
      idempotencyKey: 'pending_1',
      jobId: 'pr_review_r1_p1_b1111111_h2222222',
      payloadJson: {},
      status: 'PENDING',
      attempts: 0,
      nextAttemptAt: new Date(),
      lockedBy: null,
      lockedUntil: null,
      lastError: null,
      dispatchedAt: null,
      createdAt: new Date(),
    });

    const saturatedService = buildService(dbState, vi.fn().mockResolvedValue(undefined), 1);
    await expect(
      saturatedService.acceptEvent(createPullRequestEvent('new-over-limit')),
    ).rejects.toThrow(ServiceUnavailableError);
  });

  it('sanitizes persisted rejection reasons and computes accurate Outbox metrics', async () => {
    const dbState = createInMemoryWebhookPrisma();
    const deliveryRepo = new WebhookDeliveryRepository();
    const outboxRepo = new OutboxRepository();

    const delivery = await deliveryRepo.createDelivery(dbState.prisma, {
      deliveryId: 'sanitized-1',
      eventName: 'issues',
      status: 'IGNORED',
      rejectionReason: 'Error token=ghp_SecretToken123 mysql://user:passSecret@mysql:3306/db',
    });
    expect(delivery.rejectionReason).not.toContain('ghp_SecretToken123');
    expect(delivery.rejectionReason).not.toContain('passSecret');

    const now = new Date('2026-01-01T12:01:00.000Z');
    dbState.store.outbox.push(
      {
        id: 1,
        webhookDeliveryId: null,
        parentPushId: null,
        eventType: 'BRANCH_PUSH_CONTINUE',
        idempotencyKey: 'cont_1',
        jobId: 'pr_push_cont_r1_paaaa_ps1_pg1',
        payloadJson: {},
        status: 'PENDING',
        attempts: 2,
        nextAttemptAt: now,
        lockedBy: 'dead-worker',
        lockedUntil: new Date('2026-01-01T12:00:30.000Z'),
        lastError: null,
        dispatchedAt: null,
        createdAt: new Date('2026-01-01T12:00:00.000Z'),
      },
      {
        id: 2,
        webhookDeliveryId: null,
        parentPushId: null,
        eventType: 'PR_REVIEW',
        idempotencyKey: 'done_1',
        jobId: 'pr_review_r1_p1_b1111111_h2222222',
        payloadJson: {},
        status: 'DISPATCHED',
        attempts: 0,
        nextAttemptAt: now,
        lockedBy: null,
        lockedUntil: null,
        lastError: null,
        dispatchedAt: now,
        createdAt: now,
      },
    );

    const metrics = await outboxRepo.getMetrics(dbState.prisma, now, ['PR_REVIEW']);
    expect(metrics).toEqual({
      pendingCount: 1,
      supportedPendingCount: 0,
      deferredUnsupportedPendingCount: 1,
      oldestPendingAgeSeconds: 60,
      oldestSupportedPendingAgeSeconds: 0,
      failedAttempts: 1,
      expiredLeases: 1,
      continuationEventsPending: 1,
    });
  });
});
