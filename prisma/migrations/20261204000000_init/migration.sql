-- CreateTable
CREATE TABLE `github_installations` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `installationId` BIGINT NOT NULL,
    `accountLogin` VARCHAR(255) NOT NULL,
    `accountType` VARCHAR(64) NOT NULL,
    `status` VARCHAR(32) NOT NULL DEFAULT 'active',
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `github_installations_installationId_key`(`installationId`),
    INDEX `github_installations_accountLogin_idx`(`accountLogin`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `repositories` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `githubRepoId` BIGINT NOT NULL,
    `installationDbId` INTEGER NOT NULL,
    `owner` VARCHAR(255) NOT NULL,
    `name` VARCHAR(255) NOT NULL,
    `fullName` VARCHAR(512) NOT NULL,
    `isPrivate` BOOLEAN NOT NULL DEFAULT true,
    `defaultBranch` VARCHAR(255) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `repositories_githubRepoId_key`(`githubRepoId`),
    UNIQUE INDEX `repositories_fullName_key`(`fullName`),
    INDEX `repositories_installationDbId_idx`(`installationDbId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `webhook_deliveries` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `deliveryId` VARCHAR(128) NOT NULL,
    `eventName` VARCHAR(64) NOT NULL,
    `action` VARCHAR(64) NULL,
    `installationId` BIGINT NULL,
    `githubRepoId` BIGINT NULL,
    `repositoryDbId` INTEGER NULL,
    `prNumber` INTEGER NULL,
    `baseSha` VARCHAR(64) NULL,
    `headSha` VARCHAR(64) NULL,
    `status` ENUM('ACCEPTED', 'QUEUED', 'IGNORED', 'DEDUPLICATED', 'FAILED') NOT NULL,
    `duplicateHitCount` INTEGER NOT NULL DEFAULT 0,
    `rejectionReason` VARCHAR(500) NULL,
    `receivedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `processedAt` DATETIME(3) NULL,

    UNIQUE INDEX `webhook_deliveries_deliveryId_key`(`deliveryId`),
    INDEX `webhook_deliveries_githubRepoId_prNumber_baseSha_headSha_idx`(`githubRepoId`, `prNumber`, `baseSha`, `headSha`),
    INDEX `webhook_deliveries_status_receivedAt_idx`(`status`, `receivedAt`),
    INDEX `webhook_deliveries_repositoryDbId_idx`(`repositoryDbId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `branch_push_checkpoints` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `parentPushId` VARCHAR(128) NOT NULL,
    `webhookDeliveryId` INTEGER NOT NULL,
    `repositoryId` INTEGER NOT NULL,
    `installationId` BIGINT NOT NULL,
    `pushedBranch` VARCHAR(255) NOT NULL,
    `beforeSha` VARCHAR(64) NOT NULL,
    `afterSha` VARCHAR(64) NOT NULL,
    `phase` ENUM('INITIAL', 'RECONCILIATION') NOT NULL DEFAULT 'INITIAL',
    `reconciliationPass` INTEGER NOT NULL DEFAULT 0,
    `nextPage` INTEGER NOT NULL DEFAULT 1,
    `pagesProcessed` INTEGER NOT NULL DEFAULT 0,
    `prsDiscovered` INTEGER NOT NULL DEFAULT 0,
    `prsEligible` INTEGER NOT NULL DEFAULT 0,
    `newPrsInCurrentPass` INTEGER NOT NULL DEFAULT 0,
    `childEventsInserted` INTEGER NOT NULL DEFAULT 0,
    `duplicateChildSuppressed` INTEGER NOT NULL DEFAULT 0,
    `rateLimitDelays` INTEGER NOT NULL DEFAULT 0,
    `hasMore` BOOLEAN NOT NULL DEFAULT true,
    `status` ENUM('IN_PROGRESS', 'COMPLETED', 'FAILED_RETRYABLE', 'FAILED_PERMANENT') NOT NULL DEFAULT 'IN_PROGRESS',
    `lastError` VARCHAR(500) NULL,
    `completedAt` DATETIME(3) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `branch_push_checkpoints_parentPushId_key`(`parentPushId`),
    INDEX `branch_push_checkpoints_repositoryId_pushedBranch_status_idx`(`repositoryId`, `pushedBranch`, `status`),
    INDEX `branch_push_checkpoints_status_updatedAt_idx`(`status`, `updatedAt`),
    INDEX `branch_push_checkpoints_webhookDeliveryId_idx`(`webhookDeliveryId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `branch_push_discovered_prs` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `checkpointId` INTEGER NOT NULL,
    `repositoryId` INTEGER NOT NULL,
    `prNumber` INTEGER NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `branch_push_discovered_prs_repositoryId_prNumber_idx`(`repositoryId`, `prNumber`),
    UNIQUE INDEX `branch_push_discovered_prs_checkpointId_repositoryId_prNumber_key`(`checkpointId`, `repositoryId`, `prNumber`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `review_outbox` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `webhookDeliveryId` INTEGER NULL,
    `parentPushId` VARCHAR(128) NULL,
    `eventType` ENUM('PR_REVIEW', 'BRANCH_PUSH', 'BRANCH_PUSH_CONTINUE') NOT NULL,
    `idempotencyKey` VARCHAR(191) NOT NULL,
    `jobId` VARCHAR(191) NOT NULL,
    `payloadJson` JSON NOT NULL,
    `status` ENUM('PENDING', 'DISPATCHED', 'FAILED_PERMANENT') NOT NULL DEFAULT 'PENDING',
    `attempts` INTEGER NOT NULL DEFAULT 0,
    `nextAttemptAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `lockedBy` VARCHAR(128) NULL,
    `lockedUntil` DATETIME(3) NULL,
    `lastError` VARCHAR(500) NULL,
    `dispatchedAt` DATETIME(3) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `review_outbox_idempotencyKey_key`(`idempotencyKey`),
    INDEX `review_outbox_status_nextAttemptAt_lockedUntil_idx`(`status`, `nextAttemptAt`, `lockedUntil`),
    INDEX `review_outbox_jobId_idx`(`jobId`),
    INDEX `review_outbox_eventType_status_idx`(`eventType`, `status`),
    INDEX `review_outbox_webhookDeliveryId_idx`(`webhookDeliveryId`),
    INDEX `review_outbox_parentPushId_idx`(`parentPushId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `review_runs` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `repositoryId` INTEGER NOT NULL,
    `prNumber` INTEGER NOT NULL,
    `baseSha` VARCHAR(64) NOT NULL,
    `headSha` VARCHAR(64) NOT NULL,
    `prTitle` VARCHAR(512) NOT NULL,
    `status` ENUM('PENDING', 'PROCESSING', 'COMPLETED', 'PARTIAL_COMPLETED', 'SUPERSEDED', 'SKIPPED', 'FAILED_RETRYABLE', 'FAILED_PERMANENT', 'PUBLICATION_UNCERTAIN') NOT NULL DEFAULT 'PENDING',
    `aiStatus` ENUM('PENDING', 'SUCCESS', 'FAILED', 'DISABLED', 'SKIPPED') NOT NULL DEFAULT 'PENDING',
    `workerId` VARCHAR(128) NULL,
    `leaseExpiresAt` DATETIME(3) NULL,
    `attemptCount` INTEGER NOT NULL DEFAULT 0,
    `publishAttemptedAt` DATETIME(3) NULL,
    `supersededByBaseSha` VARCHAR(64) NULL,
    `supersededByHeadSha` VARCHAR(64) NULL,
    `filesTotal` INTEGER NOT NULL DEFAULT 0,
    `filesReviewed` INTEGER NOT NULL DEFAULT 0,
    `filesSkipped` INTEGER NOT NULL DEFAULT 0,
    `isPartial` BOOLEAN NOT NULL DEFAULT false,
    `partialReasonsJson` JSON NULL,
    `summaryMarkdown` TEXT NULL,
    `githubReviewId` BIGINT NULL,
    `errorCode` VARCHAR(64) NULL,
    `errorMessage` VARCHAR(500) NULL,
    `startedAt` DATETIME(3) NULL,
    `completedAt` DATETIME(3) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `review_runs_repositoryId_prNumber_status_idx`(`repositoryId`, `prNumber`, `status`),
    INDEX `review_runs_status_leaseExpiresAt_idx`(`status`, `leaseExpiresAt`),
    INDEX `review_runs_status_createdAt_idx`(`status`, `createdAt`),
    INDEX `review_runs_githubReviewId_idx`(`githubReviewId`),
    UNIQUE INDEX `review_runs_repositoryId_prNumber_baseSha_headSha_key`(`repositoryId`, `prNumber`, `baseSha`, `headSha`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `review_findings` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `reviewRunId` INTEGER NOT NULL,
    `fingerprint` VARCHAR(64) NOT NULL,
    `source` ENUM('STATIC', 'AI') NOT NULL,
    `ruleId` VARCHAR(64) NULL,
    `filePath` VARCHAR(512) NOT NULL,
    `line` INTEGER NOT NULL,
    `endLine` INTEGER NULL,
    `severity` ENUM('CRITICAL', 'HIGH', 'MEDIUM', 'LOW') NOT NULL,
    `category` ENUM('SECURITY', 'CORRECTNESS', 'RELIABILITY', 'PERFORMANCE') NOT NULL,
    `title` VARCHAR(255) NOT NULL,
    `description` TEXT NOT NULL,
    `evidence` TEXT NOT NULL,
    `recommendation` TEXT NOT NULL,
    `confidence` DOUBLE NULL,
    `inlineEligible` BOOLEAN NOT NULL DEFAULT false,
    `publishedInline` BOOLEAN NOT NULL DEFAULT false,
    `githubCommentId` BIGINT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `review_findings_reviewRunId_severity_idx`(`reviewRunId`, `severity`),
    INDEX `review_findings_fingerprint_idx`(`fingerprint`),
    UNIQUE INDEX `review_findings_reviewRunId_fingerprint_key`(`reviewRunId`, `fingerprint`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `repositories` ADD CONSTRAINT `repositories_installationDbId_fkey` FOREIGN KEY (`installationDbId`) REFERENCES `github_installations`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `webhook_deliveries` ADD CONSTRAINT `webhook_deliveries_repositoryDbId_fkey` FOREIGN KEY (`repositoryDbId`) REFERENCES `repositories`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `branch_push_checkpoints` ADD CONSTRAINT `branch_push_checkpoints_webhookDeliveryId_fkey` FOREIGN KEY (`webhookDeliveryId`) REFERENCES `webhook_deliveries`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `branch_push_checkpoints` ADD CONSTRAINT `branch_push_checkpoints_repositoryId_fkey` FOREIGN KEY (`repositoryId`) REFERENCES `repositories`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `branch_push_discovered_prs` ADD CONSTRAINT `branch_push_discovered_prs_checkpointId_fkey` FOREIGN KEY (`checkpointId`) REFERENCES `branch_push_checkpoints`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `branch_push_discovered_prs` ADD CONSTRAINT `branch_push_discovered_prs_repositoryId_fkey` FOREIGN KEY (`repositoryId`) REFERENCES `repositories`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `review_outbox` ADD CONSTRAINT `review_outbox_webhookDeliveryId_fkey` FOREIGN KEY (`webhookDeliveryId`) REFERENCES `webhook_deliveries`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `review_outbox` ADD CONSTRAINT `review_outbox_parentPushId_fkey` FOREIGN KEY (`parentPushId`) REFERENCES `branch_push_checkpoints`(`parentPushId`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `review_runs` ADD CONSTRAINT `review_runs_repositoryId_fkey` FOREIGN KEY (`repositoryId`) REFERENCES `repositories`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `review_findings` ADD CONSTRAINT `review_findings_reviewRunId_fkey` FOREIGN KEY (`reviewRunId`) REFERENCES `review_runs`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

