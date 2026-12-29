import type { PullRequestMetadataDto, SelectedReviewFile } from '../../types/review.types.js';
import type { AiBudgetAllocationResult, AiBudgetExcludedFile } from './ai.types.js';
import type { StaticFindingForAiContext } from './secret-redaction.js';

export interface AiBudgetAllocationInput {
  pr: PullRequestMetadataDto;
  files: ReadonlyArray<SelectedReviewFile>;
  staticFindingsSummary: ReadonlyArray<StaticFindingForAiContext>;
  systemInstruction?: string;
  maxAiInputChars: number;
  maxTotalAiInputTokens: number;
  maxOutputTokens: number;
  modelContextWindowTokens?: number | undefined;
}

const FILE_SERIALIZATION_OVERHEAD_CHARS = 220;
const BASE_ENVELOPE_OVERHEAD_CHARS = 380;

/**
 * Conservative deterministic token estimator weighting dense code punctuation and non-ASCII
 * Unicode code units higher than ASCII prose, with a minimum floor of `ceil(chars / 4)`.
 * Explicitly represents a local estimate; never confused with provider-reported usage.
 */
export function estimateAiInputTokens(text: string): number {
  if (text.length === 0) {
    return 0;
  }

  let asciiAlnumOrSpace = 0;
  let asciiSymbols = 0;
  let nonAsciiUnits = 0;

  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code > 0x7f) {
      nonAsciiUnits += 1;
    } else if (
      (code >= 0x30 && code <= 0x39) ||
      (code >= 0x41 && code <= 0x5a) ||
      (code >= 0x61 && code <= 0x7a) ||
      code === 0x20 ||
      code === 0x09 ||
      code === 0x0a ||
      code === 0x0d
    ) {
      asciiAlnumOrSpace += 1;
    } else {
      asciiSymbols += 1;
    }
  }

  const weightedTokens = Math.ceil(
    asciiAlnumOrSpace * 0.25 + asciiSymbols * 0.5 + nonAsciiUnits * 1.5,
  );
  return Math.max(Math.ceil(text.length / 4), weightedTokens);
}

function estimateContextCharsWithLinePrefixes(contextContent: string): number {
  // Approximate per-line annotation overhead (`L123: `) added when serializing context lines.
  const lineCount = contextContent.split('\n').length;
  return contextContent.length + lineCount * 7;
}

function estimateContextTokensConservative(contextContent: string): number {
  const lineCount = contextContent.split('\n').length;
  return estimateAiInputTokens(contextContent) + Math.ceil((lineCount * 7) / 4);
}

function formatStaticSummaryEstimateChars(
  staticFindings: ReadonlyArray<StaticFindingForAiContext>,
): number {
  let chars = 0;
  for (const item of staticFindings) {
    chars +=
      item.ruleId.length + item.filePath.length + item.title.length + item.evidence.length + 52;
  }
  return chars;
}

function formatStaticSummaryEstimateTokens(
  staticFindings: ReadonlyArray<StaticFindingForAiContext>,
): number {
  let tokens = 0;
  for (const item of staticFindings) {
    tokens +=
      estimateAiInputTokens(`${item.ruleId} ${item.filePath} ${item.title} ${item.evidence}`) + 14;
  }
  return tokens;
}

/**
 * Enforces independent character and estimated-token budgets across deterministic
 * `SelectedReviewFile[]` inputs before prompt construction:
 * - Accounts for BOTH `systemInstruction` and `userPrompt` character & token counts.
 * - Reserves `maxOutputTokens` against an explicitly configured `modelContextWindowTokens`
 *   when known, without assuming the same context window across models.
 * - Reports an explicit limitation when `modelContextWindowTokens` is unknown.
 * - Drops full context cleanly (keeping exact unified patch) before skipping a file,
 *   never slicing source lines midway in a way that corrupts line numbering.
 */
export function allocateAiInputBudget(input: AiBudgetAllocationInput): AiBudgetAllocationResult {
  const maxChars = Math.max(256, Math.trunc(input.maxAiInputChars));
  const maxTokens = Math.max(64, Math.trunc(input.maxTotalAiInputTokens));
  const reservedOutputTokens = Math.max(1, Math.trunc(input.maxOutputTokens));

  const systemText = input.systemInstruction ?? '';
  const estimatedSystemChars = systemText.length;
  const estimatedSystemTokens = estimateAiInputTokens(systemText);

  const modelContextWindowTokens =
    input.modelContextWindowTokens !== undefined &&
    Number.isFinite(input.modelContextWindowTokens) &&
    input.modelContextWindowTokens > 0
      ? Math.trunc(input.modelContextWindowTokens)
      : null;

  const outputReservationStatus =
    modelContextWindowTokens !== null ? 'reserved' : 'unknown_model_context_limit';

  const budgetLimitationNote =
    modelContextWindowTokens === null
      ? 'Model context window size is not configured for GEMINI_MODEL (GEMINI_MODEL_CONTEXT_WINDOW_TOKENS unset); output capacity could not be reserved against a known context window.'
      : null;

  const rawRemainingAfterOutput =
    modelContextWindowTokens !== null ? modelContextWindowTokens - reservedOutputTokens : maxTokens;
  const effectiveMaxInputTokens = Math.max(0, Math.min(maxTokens, rawRemainingAfterOutput));

  const prHeaderText = `${input.pr.title}\n${input.pr.description.slice(0, 4000)}\n${input.pr.baseBranch}\n${input.pr.headBranch}`;
  const prHeaderChars =
    BASE_ENVELOPE_OVERHEAD_CHARS +
    prHeaderText.length +
    formatStaticSummaryEstimateChars(input.staticFindingsSummary);
  const prHeaderTokens =
    Math.ceil(BASE_ENVELOPE_OVERHEAD_CHARS / 4) +
    estimateAiInputTokens(prHeaderText) +
    formatStaticSummaryEstimateTokens(input.staticFindingsSummary);

  const initialChars = estimatedSystemChars + prHeaderChars;
  const initialTokens = estimatedSystemTokens + prHeaderTokens;

  if (modelContextWindowTokens !== null && rawRemainingAfterOutput <= 0) {
    return {
      status: 'BUDGET_EXCEEDED',
      includedFiles: [],
      omittedContextPaths: [],
      excludedFiles: input.files.map((file) => ({
        filePath: file.filePath,
        reason: 'ai_input_budget_exceeded',
        estimatedChars:
          FILE_SERIALIZATION_OVERHEAD_CHARS +
          file.filePath.length +
          (file.changedFile.patch?.length ?? 0),
        estimatedTokens:
          Math.ceil(FILE_SERIALIZATION_OVERHEAD_CHARS / 4) +
          estimateAiInputTokens(file.filePath) +
          estimateAiInputTokens(file.changedFile.patch ?? ''),
      })),
      isPartial: true,
      partialReasons: ['ai_output_reservation_exhausted_context'],
      outputReservationStatus,
      modelContextWindowTokens,
      reservedOutputTokens,
      effectiveMaxInputTokens: 0,
      estimatedSystemChars,
      estimatedSystemTokens,
      estimatedInputChars: initialChars,
      estimatedInputTokens: initialTokens,
      budgetLimitationNote,
    };
  }

  if (input.files.length === 0) {
    const headerOverBudget = initialChars > maxChars || initialTokens > effectiveMaxInputTokens;
    return {
      status: 'BUDGET_EXCEEDED',
      includedFiles: [],
      omittedContextPaths: [],
      excludedFiles: [],
      isPartial: false,
      partialReasons: headerOverBudget ? ['ai_input_budget_exceeded'] : [],
      outputReservationStatus,
      modelContextWindowTokens,
      reservedOutputTokens,
      effectiveMaxInputTokens,
      estimatedSystemChars,
      estimatedSystemTokens,
      estimatedInputChars: initialChars,
      estimatedInputTokens: initialTokens,
      budgetLimitationNote,
    };
  }

  if (initialChars > maxChars || initialTokens > effectiveMaxInputTokens) {
    return {
      status: 'BUDGET_EXCEEDED',
      includedFiles: [],
      omittedContextPaths: [],
      excludedFiles: input.files.map((file) => {
        const patchText = file.changedFile.patch ?? '';
        const fullChars =
          FILE_SERIALIZATION_OVERHEAD_CHARS +
          file.filePath.length +
          patchText.length +
          (file.contextContent !== null
            ? estimateContextCharsWithLinePrefixes(file.contextContent)
            : 0);
        const fullTokens =
          Math.ceil(FILE_SERIALIZATION_OVERHEAD_CHARS / 4) +
          estimateAiInputTokens(file.filePath) +
          estimateAiInputTokens(patchText) +
          (file.contextContent !== null
            ? estimateContextTokensConservative(file.contextContent)
            : 0);
        return {
          filePath: file.filePath,
          reason: 'ai_input_budget_exceeded' as const,
          estimatedChars: fullChars,
          estimatedTokens: fullTokens,
        };
      }),
      isPartial: true,
      partialReasons: ['ai_input_budget_exceeded'],
      outputReservationStatus,
      modelContextWindowTokens,
      reservedOutputTokens,
      effectiveMaxInputTokens,
      estimatedSystemChars,
      estimatedSystemTokens,
      estimatedInputChars: initialChars,
      estimatedInputTokens: initialTokens,
      budgetLimitationNote,
    };
  }

  let usedChars = initialChars;
  let usedTokens = initialTokens;

  const includedFiles: SelectedReviewFile[] = [];
  const omittedContextPaths: string[] = [];
  const excludedFiles: AiBudgetExcludedFile[] = [];
  const partialReasons = new Set<string>();

  for (const file of input.files) {
    const patchText = file.changedFile.patch ?? '';
    const lineListChars = Math.max(16, file.parsedDiff.lineMap.validRightSideLines.size * 4);
    const patchChars =
      FILE_SERIALIZATION_OVERHEAD_CHARS + file.filePath.length + lineListChars + patchText.length;
    const patchTokens =
      Math.ceil((FILE_SERIALIZATION_OVERHEAD_CHARS + lineListChars) / 4) +
      estimateAiInputTokens(file.filePath) +
      estimateAiInputTokens(patchText);

    const contextChars =
      file.contextContent !== null ? estimateContextCharsWithLinePrefixes(file.contextContent) : 0;
    const contextTokens =
      file.contextContent !== null ? estimateContextTokensConservative(file.contextContent) : 0;

    const fullFileChars = patchChars + contextChars;
    const fullFileTokens = patchTokens + contextTokens;

    if (
      usedChars + fullFileChars <= maxChars &&
      usedTokens + fullFileTokens <= effectiveMaxInputTokens
    ) {
      usedChars += fullFileChars;
      usedTokens += fullFileTokens;
      includedFiles.push(file);
      continue;
    }

    // If source context pushes past budget while patch alone fits, drop full context cleanly without mid-file slicing.
    if (
      file.contextContent !== null &&
      usedChars + patchChars <= maxChars &&
      usedTokens + patchTokens <= effectiveMaxInputTokens
    ) {
      usedChars += patchChars;
      usedTokens += patchTokens;
      omittedContextPaths.push(file.filePath);
      partialReasons.add('ai_context_omitted_for_budget');
      includedFiles.push({
        ...file,
        contextContent: null,
        contextBytes: 0,
        contextTruncated: true,
        totalBytesForFile: file.changedFile.patchBytes,
        estimatedAiTokens: patchTokens,
      });
      continue;
    }

    excludedFiles.push({
      filePath: file.filePath,
      reason: 'ai_input_budget_exceeded',
      estimatedChars: fullFileChars,
      estimatedTokens: fullFileTokens,
    });
    partialReasons.add('ai_input_budget_exceeded');
  }

  if (includedFiles.length === 0) {
    return {
      status: 'BUDGET_EXCEEDED',
      includedFiles: [],
      omittedContextPaths,
      excludedFiles,
      isPartial: true,
      partialReasons: [...partialReasons].sort(),
      outputReservationStatus,
      modelContextWindowTokens,
      reservedOutputTokens,
      effectiveMaxInputTokens,
      estimatedSystemChars,
      estimatedSystemTokens,
      estimatedInputChars: usedChars,
      estimatedInputTokens: usedTokens,
      budgetLimitationNote,
    };
  }

  const orderedReasons = [...partialReasons].sort();
  return {
    status: 'WITHIN_BUDGET',
    includedFiles,
    omittedContextPaths,
    excludedFiles,
    isPartial: orderedReasons.length > 0,
    partialReasons: orderedReasons,
    outputReservationStatus,
    modelContextWindowTokens,
    reservedOutputTokens,
    effectiveMaxInputTokens,
    estimatedSystemChars,
    estimatedSystemTokens,
    estimatedInputChars: usedChars,
    estimatedInputTokens: usedTokens,
    budgetLimitationNote,
  };
}
