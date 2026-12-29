-- AlterTable: Widen review_runs.summaryMarkdown from TEXT (65,535 bytes) to MEDIUMTEXT (16,777,215 bytes)
-- so multibyte UTF-8 review summaries within MAX_GITHUB_REVIEW_BODY_CHARS (60,000 chars) persist
-- without truncation or corruption while preserving all existing rows.
ALTER TABLE `review_runs`
  MODIFY COLUMN `summaryMarkdown` MEDIUMTEXT NULL;
