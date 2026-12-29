import { Queue, type BackoffStrategy, type ConnectionOptions } from 'bullmq';
import type { ReviewJobPayload } from '../types/review.types.js';
import { DECIMAL_STRING_REGEX } from '../utils/bigint.js';
import { sha256Hex } from '../utils/crypto.js';
import { RateLimitError, ValidationError } from '../utils/errors.js';

export const REVIEW_QUEUE_NAME = 'pr-reviews';
export const REVIEW_BACKOFF_STRATEGY_NAME = 'review-retry';
export const MIN_REVIEW_RETRY_DELAY_MS = 1_000;
export const MAX_REVIEW_RETRY_DELAY_MS = 3_600_000;

const VALID_SHA_REGEX = /^[a-fA-F0-9]{7,64}$/;
const VALID_BULLMQ_JOB_ID_REGEX = /^[a-zA-Z0-9_-]+$/;

export interface PrReviewJobIdInput {
  githubRepoId: string;
  prNumber: number;
  expectedBaseSha: string;
  expectedHeadSha: string;
}

export interface BranchPushJobIdInput {
  githubRepoId: string;
  pushedBranch: string;
  beforeSha: string;
  afterSha: string;
  sequence?: number;
}

export interface BranchPushContinueJobIdInput {
  githubRepoId: string;
  parentPushId: string;
  reconciliationPass?: number;
  nextPage: number;
  sequence?: number;
}

export interface ChildPrReviewOutboxKeyInput {
  parentPushId: string;
  githubRepoId: string;
  prNumber: number;
  expectedBaseSha: string;
  expectedHeadSha: string;
}

/**
 * Enforces BullMQ jobId invariants: colon-free, non-numeric, and safe identifier characters.
 */
export function assertValidBullMqJobId(jobId: string): string {
  if (jobId.length === 0) {
    throw new ValidationError('BullMQ jobId cannot be empty');
  }
  if (jobId.includes(':')) {
    throw new ValidationError('BullMQ jobId must not contain colons');
  }
  if (/^\d+$/.test(jobId)) {
    throw new ValidationError('BullMQ jobId must not be exclusively numeric');
  }
  if (!VALID_BULLMQ_JOB_ID_REGEX.test(jobId)) {
    throw new ValidationError('BullMQ jobId contains unsupported characters');
  }
  return jobId;
}

/**
 * Deterministic colon-free jobId for PR review jobs encoding repo ID, PR number, base SHA, and head SHA.
 */
export function buildPrReviewJobId(input: PrReviewJobIdInput): string {
  if (!DECIMAL_STRING_REGEX.test(input.githubRepoId)) {
    throw new ValidationError('githubRepoId must be a decimal string');
  }
  if (!Number.isInteger(input.prNumber) || input.prNumber <= 0) {
    throw new ValidationError('prNumber must be a positive integer');
  }
  if (!VALID_SHA_REGEX.test(input.expectedBaseSha)) {
    throw new ValidationError('expectedBaseSha must be a valid commit SHA');
  }
  if (!VALID_SHA_REGEX.test(input.expectedHeadSha)) {
    throw new ValidationError('expectedHeadSha must be a valid commit SHA');
  }

  return assertValidBullMqJobId(
    `pr_review_r${input.githubRepoId}_p${String(input.prNumber)}_b${input.expectedBaseSha.toLowerCase()}_h${input.expectedHeadSha.toLowerCase()}`,
  );
}

/**
 * Deterministic SHA-256 logical branch-push identity over
 * (repositoryId, pushedBranch, beforeSha, afterSha).
 * Intentionally excludes webhook deliveryId so distinct deliveries for the same
 * logical push collapse to a single fan-out checkpoint and job identity.
 */
export function buildLogicalBranchPushId(input: BranchPushJobIdInput): string {
  if (!DECIMAL_STRING_REGEX.test(input.githubRepoId)) {
    throw new ValidationError('githubRepoId must be a decimal string');
  }
  if (input.pushedBranch.trim().length === 0) {
    throw new ValidationError('pushedBranch is required');
  }
  if (!VALID_SHA_REGEX.test(input.beforeSha)) {
    throw new ValidationError('beforeSha must be a valid commit SHA');
  }
  if (!VALID_SHA_REGEX.test(input.afterSha)) {
    throw new ValidationError('afterSha must be a valid commit SHA');
  }

  return sha256Hex(
    JSON.stringify([
      input.githubRepoId,
      input.pushedBranch,
      input.beforeSha.toLowerCase(),
      input.afterSha.toLowerCase(),
    ]),
  );
}

/**
 * Deterministic colon-free jobId for initial branch-push fan-out jobs keyed by
 * the logical branch-push identity (independent of webhook deliveryId).
 */
export function buildBranchPushJobId(input: BranchPushJobIdInput): string {
  const logicalPushId = buildLogicalBranchPushId(input);
  const suffix =
    input.sequence !== undefined && Number.isInteger(input.sequence) && input.sequence > 0
      ? `_sq${String(input.sequence)}`
      : '';

  return assertValidBullMqJobId(`pr_push_r${input.githubRepoId}_p${logicalPushId}${suffix}`);
}

/**
 * Deterministic colon-free jobId for branch-push pagination & reconciliation continuation jobs.
 * Pass 0 (initial bounded enumeration) requires nextPage >= 2; reconciliation passes (>= 1)
 * restart from page 1 and require nextPage >= 1.
 */
export function buildBranchPushContinueJobId(input: BranchPushContinueJobIdInput): string {
  if (!DECIMAL_STRING_REGEX.test(input.githubRepoId)) {
    throw new ValidationError('githubRepoId must be a decimal string');
  }
  if (input.parentPushId.trim().length === 0) {
    throw new ValidationError('parentPushId is required');
  }
  const pass = input.reconciliationPass ?? 0;
  if (!Number.isInteger(pass) || pass < 0) {
    throw new ValidationError('reconciliationPass must be a non-negative integer');
  }
  const minPage = pass === 0 ? 2 : 1;
  if (!Number.isInteger(input.nextPage) || input.nextPage < minPage) {
    throw new ValidationError(`nextPage must be an integer >= ${String(minPage)}`);
  }
  if (input.sequence !== undefined && (!Number.isInteger(input.sequence) || input.sequence <= 0)) {
    throw new ValidationError('sequence must be a positive integer');
  }

  const parentHash12 = sha256Hex(input.parentPushId).slice(0, 12);
  const seqSuffix = input.sequence !== undefined ? `_sq${String(input.sequence)}` : '';

  return assertValidBullMqJobId(
    `pr_push_cont_r${input.githubRepoId}_p${parentHash12}_ps${String(pass)}_pg${String(input.nextPage)}${seqSuffix}`,
  );
}

/**
 * Deterministic outbox idempotencyKey for logical branch-push jobs.
 */
export function buildBranchPushOutboxIdempotencyKey(
  parentPushId: string,
  sequence?: number,
): string {
  if (parentPushId.trim().length === 0) {
    throw new ValidationError('parentPushId is required');
  }
  if (sequence !== undefined && (!Number.isInteger(sequence) || sequence <= 0)) {
    throw new ValidationError('sequence must be a positive integer');
  }
  return sequence !== undefined
    ? `push_${parentPushId}_sq${String(sequence)}`
    : `push_${parentPushId}`;
}

/**
 * Deterministic outbox idempotencyKey for root PR_REVIEW webhook jobs over
 * (githubRepoId, prNumber, expectedBaseSha, expectedHeadSha).
 */
export function buildRootPrReviewOutboxIdempotencyKey(input: PrReviewJobIdInput): string {
  const jobId = buildPrReviewJobId(input);
  return `pr_root_${sha256Hex(jobId)}`;
}

/**
 * Deterministic outbox idempotencyKey for child PR_REVIEW events using the logical parentPushId.
 */
export function buildChildPrReviewOutboxIdempotencyKey(input: ChildPrReviewOutboxKeyInput): string {
  if (input.parentPushId.trim().length === 0) {
    throw new ValidationError('parentPushId is required');
  }
  if (!DECIMAL_STRING_REGEX.test(input.githubRepoId)) {
    throw new ValidationError('githubRepoId must be a decimal string');
  }
  if (!Number.isInteger(input.prNumber) || input.prNumber <= 0) {
    throw new ValidationError('prNumber must be a positive integer');
  }
  if (
    !VALID_SHA_REGEX.test(input.expectedBaseSha) ||
    !VALID_SHA_REGEX.test(input.expectedHeadSha)
  ) {
    throw new ValidationError('expectedBaseSha and expectedHeadSha must be valid commit SHAs');
  }

  return sha256Hex(
    JSON.stringify([
      input.parentPushId,
      input.githubRepoId,
      input.prNumber,
      input.expectedBaseSha.toLowerCase(),
      input.expectedHeadSha.toLowerCase(),
    ]),
  );
}

/**
 * Deterministic outbox idempotencyKey for BRANCH_PUSH_CONTINUE pagination/reconciliation events.
 */
export function buildBranchPushContinueOutboxIdempotencyKey(input: {
  parentPushId: string;
  reconciliationPass: number;
  nextPage: number;
  sequence?: number;
}): string {
  if (input.parentPushId.trim().length === 0) {
    throw new ValidationError('parentPushId is required');
  }
  if (!Number.isInteger(input.reconciliationPass) || input.reconciliationPass < 0) {
    throw new ValidationError('reconciliationPass must be a non-negative integer');
  }
  const minPage = input.reconciliationPass === 0 ? 2 : 1;
  if (!Number.isInteger(input.nextPage) || input.nextPage < minPage) {
    throw new ValidationError(`nextPage must be an integer >= ${String(minPage)}`);
  }
  if (input.sequence !== undefined && (!Number.isInteger(input.sequence) || input.sequence <= 0)) {
    throw new ValidationError('sequence must be a positive integer');
  }

  const components =
    input.sequence !== undefined
      ? [input.parentPushId, input.reconciliationPass, input.nextPage, input.sequence]
      : [input.parentPushId, input.reconciliationPass, input.nextPage];

  return `push_cont_${sha256Hex(JSON.stringify(components))}`;
}

export interface CreateReviewQueueOptions {
  connection: ConnectionOptions;
  attempts: number;
}

/**
 * Custom BullMQ backoff strategy honoring provider `Retry-After` delays on `RateLimitError`
 * (clamped within [1s, 1h]) while keeping bounded exponential backoff for other retries.
 */
export function buildReviewBackoffStrategy(
  baseDelayMs = 2000,
  maxDelayMs = 60_000,
): BackoffStrategy {
  return (attemptsMade: number, _type?: string, err?: Error): number => {
    if (err instanceof RateLimitError && err.retryAfterSeconds !== undefined) {
      return Math.min(
        MAX_REVIEW_RETRY_DELAY_MS,
        Math.max(MIN_REVIEW_RETRY_DELAY_MS, Math.trunc(err.retryAfterSeconds * 1000)),
      );
    }
    const exponent = Math.max(0, attemptsMade - 1);
    return Math.min(maxDelayMs, Math.max(MIN_REVIEW_RETRY_DELAY_MS, baseDelayMs * 2 ** exponent));
  };
}

export function createReviewQueue(options: CreateReviewQueueOptions): Queue<ReviewJobPayload> {
  return new Queue<ReviewJobPayload>(REVIEW_QUEUE_NAME, {
    connection: options.connection,
    defaultJobOptions: {
      attempts: options.attempts,
      backoff: {
        type: REVIEW_BACKOFF_STRATEGY_NAME,
        delay: 2000,
      },
      removeOnComplete: {
        count: 500,
      },
      removeOnFail: {
        count: 1000,
      },
    },
  });
}
