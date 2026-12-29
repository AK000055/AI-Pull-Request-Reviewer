-- AlterTable: Add PUBLICATION_RETRYABLE status, monotonic leaseVersion fencing token,
-- and durable publication retry metadata to review_runs
ALTER TABLE `review_runs`
  MODIFY COLUMN `status` ENUM(
    'PENDING',
    'PROCESSING',
    'CONTEXT_READY',
    'COMPLETED',
    'PARTIAL_COMPLETED',
    'SUPERSEDED',
    'SKIPPED',
    'FAILED_RETRYABLE',
    'FAILED_PERMANENT',
    'PUBLICATION_RETRYABLE',
    'PUBLICATION_UNCERTAIN'
  ) NOT NULL DEFAULT 'PENDING',
  ADD COLUMN `leaseVersion` INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN `publishAttemptCount` INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN `publishRetryAfterAt` DATETIME(3) NULL,
  ADD COLUMN `publishSummaryOnly` BOOLEAN NOT NULL DEFAULT false;

-- CreateIndex
CREATE INDEX `review_runs_status_publishRetryAfterAt_idx`
  ON `review_runs`(`status`, `publishRetryAfterAt`);
