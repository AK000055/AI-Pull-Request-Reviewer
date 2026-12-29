import type { Logger } from 'pino';
import type {
  AiCircuitState,
  PullRequestMetadataDto,
  SelectedReviewFile,
} from '../../types/review.types.js';
import { sanitizeErrorForPersistence } from '../../utils/error-sanitizer.js';
import { sanitizeMarkdownText } from '../../utils/markdown-sanitizer.js';
import type { StaticAnalysisFinding } from '../analysis/analysis.types.js';
import { authorizeAiReview, buildAiAuthorizationPolicyConfig } from '../llm/ai-authorization.js';
import {
  createEmptyValidationRejectionCounters,
  toPrismaAiAnalysisStatus,
  type AiAnalysisStatus,
  type AiAuthorizationDecision,
  type AiBudgetExcludedFile,
  type AiFindingConfidence,
  type AiReviewOutcomeStatus,
  type AiTokenUsageReport,
  type AiValidationRejectionCounters,
  type ValidatedAiFinding,
} from '../llm/ai.types.js';
import type { GeminiAvailabilityService } from '../llm/gemini-availability.js';
import { buildAiReviewPrompt, buildAiSystemInstruction } from '../llm/prompt-builder.js';
import { parseAndValidateAiStructuredResponse } from '../llm/response-schema.js';
import {
  redactReviewPayloadForAi,
  type StaticFindingForAiContext,
} from '../llm/secret-redaction.js';
import type { RedactStructuredSecretsOptions } from '../../utils/secret-patterns.js';
import { allocateAiInputBudget } from '../llm/token-budget.js';
import { deduplicateAiFindings } from './deduplicator.js';
import { validateAiFindings } from './finding-validator.js';

export interface AiReviewEngineConfig {
  enabled: boolean;
  allowPrivateRepos: boolean;
  authorizedInstallations: ReadonlySet<string>;
  billingTierAssertion: 'free' | 'paid';
  apiKeyPresent: boolean;
  model: string | undefined;
  modelContextWindowTokens?: number | undefined;
  timeoutMs: number;
  maxOutputTokens: number;
  maxAiInputChars: number;
  maxTotalAiInputTokens: number;
  minFindingConfidence?: AiFindingConfidence;
  systemInstructionOverride?: string;
  redactionOptions?: RedactStructuredSecretsOptions;
}

export interface RunAiReviewInput {
  pr: PullRequestMetadataDto;
  selectedFiles: ReadonlyArray<SelectedReviewFile>;
  staticFindings: ReadonlyArray<StaticAnalysisFinding>;
  installationId: string | undefined | null;
  isPrivate: boolean | undefined | null;
  signal?: AbortSignal;
}

export interface AiReviewEngineResult {
  status: AiReviewOutcomeStatus;
  prismaStatus: AiAnalysisStatus;
  authorization: AiAuthorizationDecision;
  provider: string | null;
  model: string | null;
  summary: string | null;
  findings: ValidatedAiFinding[];
  staticFindings: ReadonlyArray<StaticAnalysisFinding>;
  tokenUsage: AiTokenUsageReport;
  isPartial: boolean;
  partialReasons: string[];
  omittedContextPaths: string[];
  excludedFiles: AiBudgetExcludedFile[];
  rejectionCounters: AiValidationRejectionCounters;
  circuitState: AiCircuitState;
  errorCode: string | null;
  errorMessage: string | null;
  redactionCount: number;
}

function toStaticSummaries(
  staticFindings: ReadonlyArray<StaticAnalysisFinding>,
): StaticFindingForAiContext[] {
  return staticFindings.map((finding) => ({
    ruleId: finding.ruleId,
    category: finding.category,
    severity: finding.severity,
    filePath: finding.filePath,
    line: finding.line,
    endLine: finding.endLine,
    title: finding.title,
    evidence: finding.evidence,
  }));
}

/**
 * Standalone Milestone 5 AI Review Engine.
 * Enforces fail-closed authorization BEFORE secret redaction, token budgeting, or prompt building,
 * protects provider resilience via `GeminiAvailabilityService`, validates untrusted JSON + diff
 * provenance strictly, deduplicates conservatively against static findings, and ALWAYS preserves
 * `staticFindings` cleanly regardless of AI availability, authorization, or budget rejections.
 */
export class AiReviewEngine {
  private readonly config: AiReviewEngineConfig;
  private readonly availabilityService: GeminiAvailabilityService;
  private readonly logger: Logger;
  private readonly providerName: string;

  constructor(options: {
    config: AiReviewEngineConfig;
    availabilityService: GeminiAvailabilityService;
    logger: Logger;
    providerName?: string;
  }) {
    this.config = options.config;
    this.availabilityService = options.availabilityService;
    this.logger = options.logger;
    this.providerName = options.providerName ?? 'google-gemini';
  }

  public async reviewPullRequest(input: RunAiReviewInput): Promise<AiReviewEngineResult> {
    const emptyCounters = createEmptyValidationRejectionCounters();
    const policy = buildAiAuthorizationPolicyConfig({
      enabled: this.config.enabled,
      allowPrivateRepos: this.config.allowPrivateRepos,
      authorizedInstallations: this.config.authorizedInstallations,
      billingTierAssertion: this.config.billingTierAssertion,
      apiKey: this.config.apiKeyPresent ? 'configured' : undefined,
      model: this.config.model,
    });

    const authDecision = authorizeAiReview(policy, {
      installationId: input.installationId,
      isPrivate: input.isPrivate,
    });

    const systemInstruction = this.config.systemInstructionOverride ?? buildAiSystemInstruction();
    const configuredContextWindow =
      this.config.modelContextWindowTokens !== undefined && this.config.modelContextWindowTokens > 0
        ? Math.trunc(this.config.modelContextWindowTokens)
        : null;
    const effectiveInputTokenLimit =
      configuredContextWindow !== null
        ? Math.max(
            0,
            Math.min(
              this.config.maxTotalAiInputTokens,
              configuredContextWindow - this.config.maxOutputTokens,
            ),
          )
        : this.config.maxTotalAiInputTokens;

    const baseHealth = this.availabilityService.getHealthState();
    const emptyUsage: AiTokenUsageReport = {
      estimatedSystemChars: 0,
      estimatedUserPromptChars: 0,
      estimatedInputChars: 0,
      estimatedSystemTokens: 0,
      estimatedUserPromptTokens: 0,
      estimatedInputTokens: 0,
      maxOutputTokensConfigured: this.config.maxOutputTokens,
      modelContextWindowTokens: configuredContextWindow,
      effectiveMaxInputTokens: effectiveInputTokenLimit,
      outputCapacityReserved: configuredContextWindow !== null,
      budgetLimitationNote:
        configuredContextWindow === null
          ? 'Model context window size is not configured for GEMINI_MODEL (GEMINI_MODEL_CONTEXT_WINDOW_TOKENS unset); output capacity could not be reserved against a known context window.'
          : null,
      usageSource: 'none',
      providerInputTokens: null,
      providerOutputTokens: null,
      providerThoughtTokens: null,
      providerTotalTokens: null,
    };

    // Gate 1: Fail closed BEFORE redaction, serialization, prompt construction, or external transmission.
    if (!authDecision.allowed) {
      const outcomeStatus: AiReviewOutcomeStatus = authDecision.status;
      return {
        status: outcomeStatus,
        prismaStatus: toPrismaAiAnalysisStatus(outcomeStatus),
        authorization: authDecision,
        provider: this.providerName,
        model: this.config.model ?? null,
        summary: null,
        findings: [],
        staticFindings: input.staticFindings,
        tokenUsage: emptyUsage,
        isPartial: outcomeStatus !== 'DISABLED',
        partialReasons: outcomeStatus === 'DISABLED' ? [] : [authDecision.reasonCode],
        omittedContextPaths: [],
        excludedFiles: [],
        rejectionCounters: emptyCounters,
        circuitState: baseHealth.circuitState,
        errorCode: authDecision.reasonCode,
        errorMessage: authDecision.message,
        redactionCount: 0,
      };
    }

    // Gate 2: Skip external AI call when deterministic selection yielded zero eligible JS/TS files.
    if (input.selectedFiles.length === 0) {
      return {
        status: 'SKIPPED',
        prismaStatus: 'SKIPPED',
        authorization: authDecision,
        provider: this.providerName,
        model: this.config.model ?? null,
        summary: null,
        findings: [],
        staticFindings: input.staticFindings,
        tokenUsage: emptyUsage,
        isPartial: false,
        partialReasons: [],
        omittedContextPaths: [],
        excludedFiles: [],
        rejectionCounters: emptyCounters,
        circuitState: baseHealth.circuitState,
        errorCode: 'NO_ELIGIBLE_FILES',
        errorMessage: 'No eligible JavaScript or TypeScript files selected for AI review',
        redactionCount: 0,
      };
    }

    // Gate 3: Check abort signal early cleanly
    if (input.signal?.aborted) {
      return {
        status: 'FAILED',
        prismaStatus: 'FAILED',
        authorization: authDecision,
        provider: this.providerName,
        model: this.config.model ?? null,
        summary: null,
        findings: [],
        staticFindings: input.staticFindings,
        tokenUsage: emptyUsage,
        isPartial: true,
        partialReasons: ['ai_aborted'],
        omittedContextPaths: [],
        excludedFiles: [],
        rejectionCounters: emptyCounters,
        circuitState: baseHealth.circuitState,
        errorCode: 'GEMINI_REQUEST_ABORTED',
        errorMessage: 'AI review aborted before outbound execution',
        redactionCount: 0,
      };
    }

    // Gate 4: Redact SEC001 & structured secrets BEFORE budgeting or prompt construction.
    const redacted = redactReviewPayloadForAi({
      pr: input.pr,
      files: input.selectedFiles,
      staticFindings: toStaticSummaries(input.staticFindings),
      ...(this.config.redactionOptions !== undefined
        ? { redactionOptions: this.config.redactionOptions }
        : {}),
    });

    if (!redacted.safe) {
      return {
        status: 'FAILED',
        prismaStatus: 'FAILED',
        authorization: authDecision,
        provider: this.providerName,
        model: this.config.model ?? null,
        summary: null,
        findings: [],
        staticFindings: input.staticFindings,
        tokenUsage: emptyUsage,
        isPartial: true,
        partialReasons: ['secret_redaction_unsafe'],
        omittedContextPaths: [],
        excludedFiles: [],
        rejectionCounters: emptyCounters,
        circuitState: baseHealth.circuitState,
        errorCode: 'AI_SECRET_REDACTION_UNSAFE',
        errorMessage:
          'Repository payload could not be safely redacted within security bounds; external AI call aborted',
        redactionCount: redacted.redactionCount,
      };
    }

    // Gate 5: Enforce independent char and estimated-token budgets without silent omissions.
    const budget = allocateAiInputBudget({
      pr: redacted.pr,
      files: redacted.files,
      staticFindingsSummary: redacted.staticFindingsSummary,
      systemInstruction,
      maxAiInputChars: this.config.maxAiInputChars,
      maxTotalAiInputTokens: this.config.maxTotalAiInputTokens,
      maxOutputTokens: this.config.maxOutputTokens,
      modelContextWindowTokens: this.config.modelContextWindowTokens,
    });

    if (budget.status === 'BUDGET_EXCEEDED' || budget.includedFiles.length === 0) {
      const errorCode = budget.partialReasons.includes('ai_output_reservation_exhausted_context')
        ? 'AI_MODEL_CONTEXT_EXHAUSTED_BY_OUTPUT_RESERVATION'
        : 'AI_INPUT_BUDGET_EXCEEDED';
      return {
        status: 'BUDGET_EXCEEDED',
        prismaStatus: 'SKIPPED',
        authorization: authDecision,
        provider: this.providerName,
        model: this.config.model ?? null,
        summary: null,
        findings: [],
        staticFindings: input.staticFindings,
        tokenUsage: {
          ...emptyUsage,
          estimatedSystemChars: budget.estimatedSystemChars,
          estimatedUserPromptChars: Math.max(
            0,
            budget.estimatedInputChars - budget.estimatedSystemChars,
          ),
          estimatedInputChars: budget.estimatedInputChars,
          estimatedSystemTokens: budget.estimatedSystemTokens,
          estimatedUserPromptTokens: Math.max(
            0,
            budget.estimatedInputTokens - budget.estimatedSystemTokens,
          ),
          estimatedInputTokens: budget.estimatedInputTokens,
          modelContextWindowTokens: budget.modelContextWindowTokens,
          effectiveMaxInputTokens: budget.effectiveMaxInputTokens,
          outputCapacityReserved: budget.outputReservationStatus === 'reserved',
          budgetLimitationNote: budget.budgetLimitationNote,
        },
        isPartial: true,
        partialReasons:
          budget.partialReasons.length > 0 ? budget.partialReasons : ['ai_input_budget_exceeded'],
        omittedContextPaths: budget.omittedContextPaths,
        excludedFiles: budget.excludedFiles,
        rejectionCounters: emptyCounters,
        circuitState: baseHealth.circuitState,
        errorCode,
        errorMessage: 'Selected PR diffs exceed configured AI character or token input budgets',
        redactionCount: redacted.redactionCount,
      };
    }

    // Gate 6: Build separated trusted system instruction & <untrusted_pr_data> prompt.
    const prompt = buildAiReviewPrompt({
      pr: redacted.pr,
      files: budget.includedFiles,
      staticFindingsSummary: redacted.staticFindingsSummary,
      systemInstruction,
    });

    // Verify complete serialized request (systemInstruction + userPrompt) stays strictly within configured limits.
    if (
      prompt.estimatedTotalChars > this.config.maxAiInputChars ||
      prompt.estimatedTotalTokens > budget.effectiveMaxInputTokens
    ) {
      return {
        status: 'BUDGET_EXCEEDED',
        prismaStatus: 'SKIPPED',
        authorization: authDecision,
        provider: this.providerName,
        model: this.config.model ?? null,
        summary: null,
        findings: [],
        staticFindings: input.staticFindings,
        tokenUsage: {
          ...emptyUsage,
          estimatedSystemChars: prompt.estimatedSystemChars,
          estimatedUserPromptChars: prompt.estimatedUserPromptChars,
          estimatedInputChars: prompt.estimatedTotalChars,
          estimatedSystemTokens: prompt.estimatedSystemTokens,
          estimatedUserPromptTokens: prompt.estimatedUserPromptTokens,
          estimatedInputTokens: prompt.estimatedTotalTokens,
          modelContextWindowTokens: budget.modelContextWindowTokens,
          effectiveMaxInputTokens: budget.effectiveMaxInputTokens,
          outputCapacityReserved: budget.outputReservationStatus === 'reserved',
          budgetLimitationNote: budget.budgetLimitationNote,
        },
        isPartial: true,
        partialReasons: ['ai_input_budget_exceeded'],
        omittedContextPaths: budget.omittedContextPaths,
        excludedFiles: budget.excludedFiles,
        rejectionCounters: emptyCounters,
        circuitState: baseHealth.circuitState,
        errorCode: 'AI_INPUT_BUDGET_EXCEEDED',
        errorMessage:
          'Complete serialized AI request (system instruction + user prompt) exceeded configured character or token budgets',
        redactionCount: redacted.redactionCount,
      };
    }

    const tokenUsageWithEstimates: AiTokenUsageReport = {
      ...emptyUsage,
      estimatedSystemChars: prompt.estimatedSystemChars,
      estimatedUserPromptChars: prompt.estimatedUserPromptChars,
      estimatedInputChars: prompt.estimatedTotalChars,
      estimatedSystemTokens: prompt.estimatedSystemTokens,
      estimatedUserPromptTokens: prompt.estimatedUserPromptTokens,
      estimatedInputTokens: prompt.estimatedTotalTokens,
      modelContextWindowTokens: budget.modelContextWindowTokens,
      effectiveMaxInputTokens: budget.effectiveMaxInputTokens,
      outputCapacityReserved: budget.outputReservationStatus === 'reserved',
      budgetLimitationNote: budget.budgetLimitationNote,
    };

    // Gate 7: Execute provider call guarded by circuit breaker and non-fatal availability policy.
    const callOutcome = await this.availabilityService.executeStructuredReview({
      ...(this.config.model ? { model: this.config.model } : {}),
      systemInstruction: prompt.systemInstruction,
      input: prompt.userPrompt,
      maxOutputTokens: this.config.maxOutputTokens,
      timeoutMs: this.config.timeoutMs,
      ...(input.signal ? { signal: input.signal } : {}),
    });

    if (!callOutcome.ok) {
      const outcomeStatus: AiReviewOutcomeStatus =
        callOutcome.reason === 'PROVIDER_UNAVAILABLE'
          ? 'PROVIDER_UNAVAILABLE'
          : callOutcome.reason === 'DISABLED'
            ? 'DISABLED'
            : 'FAILED';

      return {
        status: outcomeStatus,
        prismaStatus: toPrismaAiAnalysisStatus(outcomeStatus),
        authorization: authDecision,
        provider: this.providerName,
        model: this.config.model ?? null,
        summary: null,
        findings: [],
        staticFindings: input.staticFindings,
        tokenUsage: tokenUsageWithEstimates,
        isPartial: true,
        partialReasons: [...budget.partialReasons, callOutcome.errorCode.toLowerCase()],
        omittedContextPaths: budget.omittedContextPaths,
        excludedFiles: budget.excludedFiles,
        rejectionCounters: emptyCounters,
        circuitState: callOutcome.healthState.circuitState,
        errorCode: callOutcome.errorCode,
        errorMessage: callOutcome.message,
        redactionCount: redacted.redactionCount,
      };
    }

    const genResult = callOutcome.result;
    const finalUsage: AiTokenUsageReport = {
      ...tokenUsageWithEstimates,
      usageSource: genResult.tokenUsage !== undefined ? 'provider' : 'none',
      providerInputTokens: genResult.tokenUsage?.inputTokens ?? null,
      providerOutputTokens: genResult.tokenUsage?.outputTokens ?? null,
      providerThoughtTokens: genResult.tokenUsage?.thoughtTokens ?? null,
      providerTotalTokens: genResult.tokenUsage?.totalTokens ?? null,
    };

    // Gate 8: Mandatory JSON parse + Zod runtime validation.
    const parsedResponse = parseAndValidateAiStructuredResponse(genResult.rawText);
    if (!parsedResponse.ok) {
      this.logger.warn(
        {
          prNumber: input.pr.prNumber,
          errorCode: parsedResponse.errorCode,
          model: genResult.model,
        },
        'Gemini response failed strict JSON/schema validation',
      );
      return {
        status: 'FAILED',
        prismaStatus: 'FAILED',
        authorization: authDecision,
        provider: genResult.provider,
        model: genResult.model,
        summary: null,
        findings: [],
        staticFindings: input.staticFindings,
        tokenUsage: finalUsage,
        isPartial: true,
        partialReasons: [...budget.partialReasons, parsedResponse.errorCode.toLowerCase()],
        omittedContextPaths: budget.omittedContextPaths,
        excludedFiles: budget.excludedFiles,
        rejectionCounters: {
          ...emptyCounters,
          invalidSchema: 1,
        },
        circuitState: this.availabilityService.getHealthState().circuitState,
        errorCode: parsedResponse.errorCode,
        errorMessage: sanitizeErrorForPersistence(new Error(parsedResponse.message), 240).message,
        redactionCount: redacted.redactionCount,
      };
    }

    // Gate 9: Validate findings against exact selected files, added RIGHT-side lines, evidence & URLs.
    const validated = validateAiFindings({
      candidates: parsedResponse.data.findings,
      selectedFiles: budget.includedFiles,
      redactedSourceByPath: redacted.redactedSourceByPath,
      ...(this.config.minFindingConfidence !== undefined
        ? { minConfidence: this.config.minFindingConfidence }
        : {}),
    });

    // Gate 10: Conservative deduplication against deterministic static findings + intra-batch AI duplicates.
    const deduped = deduplicateAiFindings({
      staticFindings: input.staticFindings,
      aiFindings: validated.findings,
    });

    const rejectionCounters: AiValidationRejectionCounters = {
      ...validated.rejectionCounters,
      duplicateFinding:
        validated.rejectionCounters.duplicateFinding + deduped.suppressedDuplicatesCount,
    };

    const sanitizedSummary = sanitizeMarkdownText(parsedResponse.data.summary, {
      maxLength: 2000,
    });

    this.logger.info(
      {
        prNumber: input.pr.prNumber,
        model: genResult.model,
        latencyMs: genResult.latencyMs,
        estimatedInputTokens: finalUsage.estimatedInputTokens,
        providerTotalTokens: finalUsage.providerTotalTokens,
        aiFindingsRetained: deduped.findings.length,
        aiFindingsRejected:
          rejectionCounters.invalidPath +
          rejectionCounters.invalidLine +
          rejectionCounters.nonAddedLine +
          rejectionCounters.unsupportedEvidence +
          rejectionCounters.lowConfidenceFiltered +
          rejectionCounters.unsafeContentRejected +
          rejectionCounters.duplicateFinding,
        isPartial: budget.isPartial,
        redactionCount: redacted.redactionCount,
      },
      'Completed standalone AI pull request review analysis',
    );

    return {
      status: 'SUCCESS',
      prismaStatus: 'SUCCESS',
      authorization: authDecision,
      provider: genResult.provider,
      model: genResult.model,
      summary: sanitizedSummary,
      findings: deduped.findings,
      staticFindings: input.staticFindings,
      tokenUsage: finalUsage,
      isPartial: budget.isPartial,
      partialReasons: budget.partialReasons,
      omittedContextPaths: budget.omittedContextPaths,
      excludedFiles: budget.excludedFiles,
      rejectionCounters,
      circuitState: this.availabilityService.getHealthState().circuitState,
      errorCode: null,
      errorMessage: null,
      redactionCount: redacted.redactionCount,
    };
  }
}
