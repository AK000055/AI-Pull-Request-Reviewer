import type { Worker } from 'bullmq';
import type { Logger } from 'pino';
import { sanitizeErrorForPersistence } from '../utils/error-sanitizer.js';

export interface WorkerQueueTelemetry {
  completedCount: number;
  failedCount: number;
  stalledCount: number;
}

function extractSafeJobCorrelationFields(
  job: { id?: string | undefined; data?: unknown } | undefined,
): Record<string, string | number> {
  if (!job || typeof job.data !== 'object' || job.data === null) {
    return {};
  }
  const data = job.data as Record<string, unknown>;
  const fields: Record<string, string | number> = {};

  if (typeof data['deliveryId'] === 'string' && data['deliveryId'].length > 0) {
    fields['correlationId'] = data['deliveryId'].slice(0, 128);
    fields['deliveryId'] = data['deliveryId'].slice(0, 128);
  } else if (typeof data['parentPushId'] === 'string' && data['parentPushId'].length > 0) {
    fields['correlationId'] = data['parentPushId'].slice(0, 128);
  }

  if (typeof data['parentPushId'] === 'string' && data['parentPushId'].length > 0) {
    fields['parentPushId'] = data['parentPushId'].slice(0, 128);
  }
  if (typeof data['installationId'] === 'string' && /^\d+$/.test(data['installationId'])) {
    fields['installationId'] = data['installationId'];
  }
  if (typeof data['githubRepoId'] === 'string' && /^\d+$/.test(data['githubRepoId'])) {
    fields['githubRepoId'] = data['githubRepoId'];
  }
  if (typeof data['prNumber'] === 'number' && Number.isInteger(data['prNumber'])) {
    fields['prNumber'] = data['prNumber'];
  }

  return fields;
}

/**
 * Attaches structured BullMQ worker lifecycle and stalled-job telemetry listeners
 * without ever logging repository source code, private keys, or webhook payloads.
 */
export function attachWorkerTelemetry(
  worker: Pick<Worker, 'on'>,
  queueName: string,
  logger: Logger,
): WorkerQueueTelemetry {
  const telemetry: WorkerQueueTelemetry = {
    completedCount: 0,
    failedCount: 0,
    stalledCount: 0,
  };

  worker.on('completed', (job) => {
    telemetry.completedCount += 1;
    logger.info(
      {
        queue: queueName,
        jobId: job.id ?? 'unknown',
        eventType: job.name,
        attemptsMade: job.attemptsMade,
        ...extractSafeJobCorrelationFields(job),
      },
      'BullMQ worker job completed',
    );
  });

  worker.on('failed', (job, err) => {
    telemetry.failedCount += 1;
    const sanitized = sanitizeErrorForPersistence(err, 250);
    logger.warn(
      {
        queue: queueName,
        jobId: job?.id ?? 'unknown',
        eventType: job?.name ?? 'unknown',
        attemptsMade: job?.attemptsMade ?? 0,
        ...extractSafeJobCorrelationFields(job),
        errorCode: sanitized.code,
        message: sanitized.message,
      },
      'BullMQ worker job failed',
    );
  });

  worker.on('stalled', (jobId) => {
    telemetry.stalledCount += 1;
    logger.warn(
      {
        queue: queueName,
        jobId,
        stalledCount: telemetry.stalledCount,
      },
      'BullMQ worker job stalled',
    );
  });

  worker.on('error', (err) => {
    const sanitized = sanitizeErrorForPersistence(err, 200);
    logger.warn(
      {
        queue: queueName,
        errorCode: sanitized.code,
        message: sanitized.message,
      },
      'BullMQ worker consumer error',
    );
  });

  return telemetry;
}
