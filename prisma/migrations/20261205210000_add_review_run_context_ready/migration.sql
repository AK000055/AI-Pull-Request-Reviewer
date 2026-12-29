-- AlterTable: Add non-terminal CONTEXT_READY state to track completed diff/context retrieval prior to M4-M6 analysis/publication
ALTER TABLE `review_runs` MODIFY COLUMN `status` ENUM('PENDING', 'PROCESSING', 'CONTEXT_READY', 'COMPLETED', 'PARTIAL_COMPLETED', 'SUPERSEDED', 'SKIPPED', 'FAILED_RETRYABLE', 'FAILED_PERMANENT', 'PUBLICATION_UNCERTAIN') NOT NULL DEFAULT 'PENDING';
