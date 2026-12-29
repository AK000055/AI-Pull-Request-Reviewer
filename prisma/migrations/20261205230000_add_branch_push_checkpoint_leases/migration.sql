-- AlterTable: Add worker ownership lease fields and monotonic fencing token to branch_push_checkpoints
ALTER TABLE `branch_push_checkpoints`
  ADD COLUMN `workerId` VARCHAR(128) NULL,
  ADD COLUMN `leaseExpiresAt` DATETIME(3) NULL,
  ADD COLUMN `leaseVersion` INTEGER NOT NULL DEFAULT 0;

-- CreateIndex
CREATE INDEX `branch_push_checkpoints_status_leaseExpiresAt_idx`
  ON `branch_push_checkpoints`(`status`, `leaseExpiresAt`);
