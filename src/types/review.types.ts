import type { DiffFileStatus, ParsedFileDiff } from './diff.types.js';

export type OutboxEventTypeName = 'PR_REVIEW' | 'BRANCH_PUSH' | 'BRANCH_PUSH_CONTINUE';

export interface PrReviewJobPayload {
  eventType: 'PR_REVIEW';
  deliveryId: string;
  installationId: string;
  githubRepoId: string;
  repositoryFullName: string;
  owner: string;
  repo: string;
  isPrivate: boolean;
  prNumber: number;
  expectedBaseSha: string;
  expectedHeadSha: string;
  prTitle: string;
  parentPushId?: string;
}

export interface BranchPushJobPayload {
  eventType: 'BRANCH_PUSH';
  parentPushId: string;
  deliveryId: string;
  installationId: string;
  githubRepoId: string;
  repositoryFullName: string;
  owner: string;
  repo: string;
  pushedBranch: string;
  beforeSha: string;
  afterSha: string;
}

export interface BranchPushContinueJobPayload {
  eventType: 'BRANCH_PUSH_CONTINUE';
  parentPushId: string;
  installationId: string;
  githubRepoId: string;
  repositoryFullName: string;
  owner: string;
  repo: string;
  pushedBranch: string;
  beforeSha: string;
  afterSha: string;
  reconciliationPass: number;
  nextPage: number;
}

export type ReviewJobPayload =
  PrReviewJobPayload | BranchPushJobPayload | BranchPushContinueJobPayload;

export interface OutboxMonitoringMetrics {
  pendingCount: number;
  supportedPendingCount: number;
  deferredUnsupportedPendingCount: number;
  oldestPendingAgeSeconds: number;
  oldestSupportedPendingAgeSeconds: number;
  failedAttempts: number;
  expiredLeases: number;
  continuationEventsPending: number;
}

export type AiAvailabilityStatus = 'healthy' | 'degraded' | 'disabled';

export type AiCircuitState = 'CLOSED' | 'OPEN' | 'HALF_OPEN' | 'DISABLED' | 'UNINITIALIZED';

export interface AiHealthState {
  enabled: boolean;
  status: AiAvailabilityStatus;
  model: string | null;
  circuitState: AiCircuitState;
  lastVerifiedAt: string | null;
  nextRetryAt: string | null;
  lastErrorCode: string | null;
}

export interface DependencyCheckResult {
  status: 'up' | 'down';
  latencyMs: number;
  errorCode?: string;
}

export type WorkerHealthStatus = 'healthy' | 'degraded' | 'missing' | 'stale' | 'unknown';

export type ConsumerHealthStatus =
  | 'not_required'
  | 'constructed'
  | 'connecting'
  | 'ready'
  | 'degraded'
  | 'reconnecting'
  | 'closed'
  | 'stopping';

export interface ConsumerHealthState {
  status: ConsumerHealthStatus;
  mainConnectionReady: boolean;
  blockingConnectionReady: boolean;
  initialReadinessEstablished: boolean;
  loopRunning?: boolean | null;
  paused?: boolean | null;
  errorCode: string | null;
  updatedAt: string;
}

export type OutboxDispatcherHealthStatus =
  'stopped' | 'starting' | 'healthy' | 'processing' | 'failing' | 'stalled' | 'stopping';

export interface OutboxDispatcherHealthState {
  status: OutboxDispatcherHealthStatus;
  running: boolean;
  cycleInProgress: boolean;
  lastCycleStartedAt: string | null;
  lastClaimSucceededAt: string | null;
  lastCycleCompletedAt: string | null;
  lastCycleSucceededAt: string | null;
  consecutivePollFailures: number;
  lastFailureCode: string | null;
  lastFailureAt: string | null;
  maxCycleDurationMs: number;
  maxPollStaleMs: number;
}

export interface WorkerHealthState {
  status: WorkerHealthStatus;
  workerId: string | null;
  outboxDispatcherRunning: boolean;
  outboxDispatcherStatus?: OutboxDispatcherHealthStatus | null;
  consumerStarted: boolean;
  consumerStatus?: ConsumerHealthStatus | null;
  mysqlUp: boolean;
  supportedEventTypes: ReadonlyArray<OutboxEventTypeName>;
  updatedAt: string | null;
  ageMs: number | null;
  errorCode: string | null;
}

export interface WorkerDependencyCheckResult {
  status: 'up' | 'down';
  health: WorkerHealthStatus;
  ageMs: number | null;
  errorCode?: string;
}

export interface PullRequestMetadataDto {
  githubRepoId: string;
  prNumber: number;
  title: string;
  description: string;
  baseBranch: string;
  baseSha: string;
  headBranch: string;
  headSha: string;
  draft: boolean;
  state: 'open' | 'closed';
  merged: boolean;
  changedFilesCount: number;
}

export interface PullRequestListItemDto {
  prNumber: number;
  state: 'open' | 'closed';
  draft: boolean;
  baseBranch: string;
  baseSha: string;
  headSha: string;
  title: string;
  createdAt: string;
}

export interface PullRequestChangedFileDto {
  filePath: string;
  previousFilename: string | null;
  status: DiffFileStatus;
  additions: number;
  deletions: number;
  changes: number;
  patch: string | null;
  patchBytes: number;
  patchTruncatedByGitHub: boolean;
}

export interface PrChangedFilesManifestResult {
  pr: PullRequestMetadataDto;
  files: ReadonlyArray<PullRequestChangedFileDto>;
  totalReturned: number;
  manifestTruncatedByGitHubLimit: boolean;
  pagesFetched: number;
}

export type PrShaVerificationOutcome =
  | { status: 'MATCHED'; pr: PullRequestMetadataDto }
  | {
      status: 'SUPERSEDED';
      pr: PullRequestMetadataDto;
      actualBaseSha: string;
      actualHeadSha: string;
    };

export type PrManifestFetchOutcome =
  | { status: 'MATCHED'; manifest: PrChangedFilesManifestResult }
  | {
      status: 'SUPERSEDED';
      pr: PullRequestMetadataDto;
      actualBaseSha: string;
      actualHeadSha: string;
    };

export interface PinnedFileContextDto {
  filePath: string;
  commitSha: string;
  content: string;
  byteLength: number;
  truncated: boolean;
  skippedReason?: SkippedFileReason;
}

export type SkippedFileReason =
  | 'binary'
  | 'lockfile'
  | 'generated_or_minified'
  | 'build_output'
  | 'vendored_dependency'
  | 'unsupported_language'
  | 'patch_unavailable'
  | 'oversized_patch'
  | 'oversized_file'
  | 'file_count_budget_exceeded'
  | 'total_review_bytes_budget_exceeded'
  | 'ai_token_budget_exceeded'
  | 'unsafe_path'
  | 'malformed_or_truncated_patch';

export type PartialReviewReason =
  | 'github_manifest_3000_limit'
  | 'files_analyzed_budget_exceeded'
  | 'patch_size_limit_exceeded'
  | 'file_context_size_limit_exceeded'
  | 'total_review_bytes_budget_exceeded'
  | 'ai_input_token_budget_exceeded'
  | 'unavailable_or_truncated_patch'
  | 'binary_or_non_text_files_skipped';

export interface SkippedFileRecord {
  filePath: string;
  reason: SkippedFileReason;
  patchBytes: number;
  contextBytes?: number;
}

export interface SelectedReviewFile {
  filePath: string;
  priorityCategory: 'production' | 'test';
  changedFile: PullRequestChangedFileDto;
  parsedDiff: ParsedFileDiff;
  contextContent: string | null;
  contextBytes: number;
  contextTruncated: boolean;
  totalBytesForFile: number;
  estimatedAiTokens: number;
}

export interface BranchPushFanoutMetrics {
  prsDiscovered: number;
  prsEligible: number;
  childOutboxEventsInserted: number;
  duplicateChildEventsSuppressed: number;
  pagesProcessed: number;
  pagesRemaining: number;
  continuationEventsPending: number;
  rateLimitDelays: number;
}
