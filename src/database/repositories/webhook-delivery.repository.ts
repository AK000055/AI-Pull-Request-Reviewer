import type { WebhookDeliveryStatus } from '@prisma/client';
import type { PrismaDbClient } from '../../modules/github/installation.repository.js';
import { sanitizeErrorForPersistence } from '../../utils/error-sanitizer.js';

export interface WebhookDeliveryRecord {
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
}

export interface CreateWebhookDeliveryInput {
  deliveryId: string;
  eventName: string;
  action?: string | null;
  installationId?: bigint | null;
  githubRepoId?: bigint | null;
  repositoryDbId?: number | null;
  prNumber?: number | null;
  baseSha?: string | null;
  headSha?: string | null;
  status: WebhookDeliveryStatus;
  rejectionReason?: string | null;
  processedAt?: Date | null;
}

const DELIVERY_SELECT = {
  id: true,
  deliveryId: true,
  eventName: true,
  action: true,
  installationId: true,
  githubRepoId: true,
  repositoryDbId: true,
  prNumber: true,
  baseSha: true,
  headSha: true,
  status: true,
  duplicateHitCount: true,
  rejectionReason: true,
  receivedAt: true,
  processedAt: true,
} as const;

/**
 * Persistence helpers for `webhook_deliveries`, preserving audit trails while sanitizing failure metadata.
 */
export class WebhookDeliveryRepository {
  public async findByDeliveryId(
    db: PrismaDbClient,
    deliveryId: string,
  ): Promise<WebhookDeliveryRecord | null> {
    return db.webhookDelivery.findUnique({
      where: { deliveryId },
      select: DELIVERY_SELECT,
    });
  }

  public async createDelivery(
    db: PrismaDbClient,
    input: CreateWebhookDeliveryInput,
  ): Promise<WebhookDeliveryRecord> {
    const sanitizedReason =
      input.rejectionReason !== undefined && input.rejectionReason !== null
        ? sanitizeErrorForPersistence(input.rejectionReason, 500).message
        : null;

    return db.webhookDelivery.create({
      data: {
        deliveryId: input.deliveryId,
        eventName: input.eventName,
        action: input.action ?? null,
        installationId: input.installationId ?? null,
        githubRepoId: input.githubRepoId ?? null,
        repositoryDbId: input.repositoryDbId ?? null,
        prNumber: input.prNumber ?? null,
        baseSha: input.baseSha ?? null,
        headSha: input.headSha ?? null,
        status: input.status,
        rejectionReason: sanitizedReason,
        processedAt: input.processedAt ?? null,
      },
      select: DELIVERY_SELECT,
    });
  }

  public async updateStatus(
    db: PrismaDbClient,
    deliveryId: string,
    update: {
      status: WebhookDeliveryStatus;
      processedAt?: Date | null;
      rejectionReason?: string | null;
      repositoryDbId?: number | null;
    },
  ): Promise<void> {
    const sanitizedReason =
      update.rejectionReason !== undefined
        ? update.rejectionReason === null
          ? null
          : sanitizeErrorForPersistence(update.rejectionReason, 500).message
        : undefined;

    await db.webhookDelivery.update({
      where: { deliveryId },
      data: {
        status: update.status,
        ...(update.processedAt !== undefined ? { processedAt: update.processedAt } : {}),
        ...(sanitizedReason !== undefined ? { rejectionReason: sanitizedReason } : {}),
        ...(update.repositoryDbId !== undefined ? { repositoryDbId: update.repositoryDbId } : {}),
      },
    });
  }

  public async incrementDuplicateHitCount(db: PrismaDbClient, deliveryId: string): Promise<void> {
    await db.webhookDelivery.update({
      where: { deliveryId },
      data: {
        duplicateHitCount: { increment: 1 },
      },
    });
  }
}
