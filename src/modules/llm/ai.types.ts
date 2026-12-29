import type {
  AiAvailabilityStatus,
  AiCircuitState,
  PullRequestMetadataDto,
  SelectedReviewFile,
} from '../../types/review.types.js';

export type AiAnalysisStatus = 'PENDING' | 'SUCCESS' | 'FAILED' | 'DISABLED' | 'SKIPPED';

export type AiAuthorizationDecisionStatus =
  | 'AUTHORIZED'
  | 'DISABLED'
  | 'UNAUTHORIZED_INSTALLATION'
  | 'PRIVATE_REPOSITORY_NOT_AUTHORIZED'
  | 'CONFIGURATION_INVALID';

export type AiReviewOutcomeStatus =
  | 'SUCCESS'
  | 'DISABLED'
  | 'UNAUTHORIZED_INSTALLATION'
  | 'PRIVATE_REPOSITORY_NOT_AUTHORIZED'
  | 'CONFIGURATION_INVALID'
  | 'PROVIDER_UNAVAILABLE'
  | 'BUDGET_EXCEEDED'
  | 'FAILED'
  | 'SKIPPED';

export type AiFindingCategory = 'security' | 'correctness' | 'reliability' | 'performance';
export type AiFindingSeverity = 'critical' | 'high' | 'medium' | 'low';
export type AiFindingConfidence = 'high' | 'medium' | 'low';

export interface AiCandidateFinding {
  title: string;
  category: AiFindingCategory;
  severity: AiFindingSeverity;
  confidence: AiFindingConfidence;
  description: string;
  recommendation: string;
  filePath: string;
  line: number;
  endLine?: number | null;
  evidence: string;
}

export interface AiStructuredResponse {
  summary: string;
  findings: AiCandidateFinding[];
}

export interface ValidatedAiFinding {
  ruleId: null;
  title: string;
  category: AiFindingCategory;
  severity: AiFindingSeverity;
  confidence: AiFindingConfidence;
  description: string;
  recommendation: string;
  filePath: string;
  line: number;
  endLine: number;
  column: null;
  endColumn: null;
  evidence: string;
  fingerprint: string;
  source: 'ai';
}

export interface AiTokenUsageReport {
  estimatedSystemChars: number;
  estimatedUserPromptChars: number;
  estimatedInputChars: number;
  estimatedSystemTokens: number;
  estimatedUserPromptTokens: number;
  estimatedInputTokens: number;
  maxOutputTokensConfigured: number;
  modelContextWindowTokens: number | null;
  effectiveMaxInputTokens: number | null;
  outputCapacityReserved: boolean;
  budgetLimitationNote: string | null;
  usageSource: 'provider' | 'none';
  providerInputTokens: number | null;
  providerOutputTokens: number | null;
  providerThoughtTokens: number | null;
  providerTotalTokens: number | null;
}

export interface AiValidationRejectionCounters {
  invalidPath: number;
  invalidLine: number;
  nonAddedLine: number;
  unsupportedEvidence: number;
  invalidSchema: number;
  duplicateFinding: number;
  lowConfidenceFiltered: number;
  unsafeContentRejected: number;
}

export interface AiAuthorizationPolicyConfig {
  enabled: boolean;
  allowPrivateRepos: boolean;
  authorizedInstallations: ReadonlySet<string>;
  billingTierAssertion: 'free' | 'paid';
  apiKeyPresent: boolean;
  model: string | undefined;
}

export interface AiAuthorizationRequest {
  installationId: string | undefined | null;
  isPrivate: boolean | undefined | null;
}

export type AiAuthorizationDecision =
  | {
      allowed: true;
      status: 'AUTHORIZED';
      reasonCode: string;
      message: string;
    }
  | {
      allowed: false;
      status: Exclude<AiAuthorizationDecisionStatus, 'AUTHORIZED'>;
      reasonCode: string;
      message: string;
    };

export const MAX_AI_FINDING_LINE_SPAN = 20;

export interface RedactedAiReviewPayload {
  pr: PullRequestMetadataDto;
  files: SelectedReviewFile[];
  redactedSourceByPath: Map<string, string>;
  staticFindingsSummary: Array<{
    ruleId: string;
    category: string;
    severity: string;
    filePath: string;
    line: number;
    endLine: number;
    title: string;
    evidence: string;
  }>;
  redactionCount: number;
  safe: boolean;
  unsafeReason?: string;
}

export interface AiBudgetExcludedFile {
  filePath: string;
  reason: 'ai_input_budget_exceeded';
  estimatedChars: number;
  estimatedTokens: number;
}

export interface AiBudgetAllocationResult {
  status: 'WITHIN_BUDGET' | 'BUDGET_EXCEEDED';
  includedFiles: SelectedReviewFile[];
  omittedContextPaths: string[];
  excludedFiles: AiBudgetExcludedFile[];
  isPartial: boolean;
  partialReasons: string[];
  outputReservationStatus: 'reserved' | 'unknown_model_context_limit';
  modelContextWindowTokens: number | null;
  reservedOutputTokens: number;
  effectiveMaxInputTokens: number;
  estimatedSystemChars: number;
  estimatedSystemTokens: number;
  estimatedInputChars: number;
  estimatedInputTokens: number;
  budgetLimitationNote: string | null;
}

export interface AiAvailabilityStateSnapshot {
  enabled: boolean;
  status: AiAvailabilityStatus;
  model: string | null;
  circuitState: AiCircuitState;
  lastVerifiedAt: string | null;
  nextRetryAt: string | null;
  lastErrorCode: string | null;
}

export function toPrismaAiAnalysisStatus(status: AiReviewOutcomeStatus): AiAnalysisStatus {
  switch (status) {
    case 'SUCCESS':
      return 'SUCCESS';
    case 'DISABLED':
      return 'DISABLED';
    case 'FAILED':
      return 'FAILED';
    case 'UNAUTHORIZED_INSTALLATION':
    case 'PRIVATE_REPOSITORY_NOT_AUTHORIZED':
    case 'CONFIGURATION_INVALID':
    case 'PROVIDER_UNAVAILABLE':
    case 'BUDGET_EXCEEDED':
    case 'SKIPPED':
      return 'SKIPPED';
  }
}

export function createEmptyValidationRejectionCounters(): AiValidationRejectionCounters {
  return {
    invalidPath: 0,
    invalidLine: 0,
    nonAddedLine: 0,
    unsupportedEvidence: 0,
    invalidSchema: 0,
    duplicateFinding: 0,
    lowConfidenceFiltered: 0,
    unsafeContentRejected: 0,
  };
}
