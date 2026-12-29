import type {
  PartialReviewReason,
  PinnedFileContextDto,
  PullRequestChangedFileDto,
  SelectedReviewFile,
  SkippedFileRecord,
} from '../../types/review.types.js';
import { parseChangedFileDiff } from './diff-parser.js';
import {
  classifyStaticExclusion,
  compareFilePriority,
  isTestFilePath,
  type FilePriorityCategory,
} from './file-priority.js';

export interface ReviewResourceBudgets {
  maxChangedFilesManifest: number;
  maxFilesAnalyzed: number;
  maxPatchBytes: number;
  maxFileContextBytes: number;
  maxTotalReviewBytes: number;
  maxTotalAiInputTokens: number;
}

export interface FilterAndBudgetFilesInput {
  files: ReadonlyArray<PullRequestChangedFileDto>;
  manifestTruncatedByGitHubLimit: boolean;
  budgets: ReviewResourceBudgets;
  pinnedContexts?: ReadonlyMap<string, PinnedFileContextDto>;
}

export interface FileBudgetFilterResult {
  selectedFiles: ReadonlyArray<SelectedReviewFile>;
  skippedFiles: ReadonlyArray<SkippedFileRecord>;
  filesExceedingLimits: ReadonlyArray<string>;
  truncatedPatches: ReadonlyArray<string>;
  truncatedContext: ReadonlyArray<string>;
  unsupportedFiles: ReadonlyArray<string>;
  totalInputBytes: number;
  totalEstimatedAiTokens: number;
  partialReasons: ReadonlyArray<PartialReviewReason>;
  isPartial: boolean;
}

interface CandidateEntry {
  file: PullRequestChangedFileDto;
  filePath: string;
  priorityCategory: FilePriorityCategory;
  parsedDiff: ReturnType<typeof parseChangedFileDiff>;
}

export function estimateTokensForText(text: string): number {
  if (text.length === 0) {
    return 0;
  }
  return Math.ceil(text.length / 4);
}

/**
 * Deterministically filters, prioritizes, and allocates independent size, count, and
 * AI-token budgets across PR changed files without ever silently truncating coverage.
 */
export function selectAndBudgetReviewFiles(
  input: FilterAndBudgetFilesInput,
): FileBudgetFilterResult {
  const skippedFiles: SkippedFileRecord[] = [];
  const filesExceedingLimits: string[] = [];
  const truncatedPatches: string[] = [];
  const truncatedContext: string[] = [];
  const unsupportedFiles: string[] = [];
  const partialReasons = new Set<PartialReviewReason>();

  if (input.manifestTruncatedByGitHubLimit) {
    partialReasons.add('github_manifest_3000_limit');
  }

  const boundedManifest = input.files.slice(0, Math.max(1, input.budgets.maxChangedFilesManifest));
  if (input.files.length > boundedManifest.length) {
    partialReasons.add('github_manifest_3000_limit');
  }

  const candidates: CandidateEntry[] = [];

  for (const file of boundedManifest) {
    const exclusion = classifyStaticExclusion(file.filePath, file.patch);
    if (exclusion) {
      const displayPath = exclusion.normalizedPath ?? file.filePath;
      skippedFiles.push({
        filePath: displayPath,
        reason: exclusion.reason,
        patchBytes: file.patchBytes,
      });
      if (
        exclusion.reason === 'unsupported_language' ||
        exclusion.reason === 'binary' ||
        exclusion.reason === 'lockfile' ||
        exclusion.reason === 'generated_or_minified' ||
        exclusion.reason === 'build_output' ||
        exclusion.reason === 'vendored_dependency'
      ) {
        unsupportedFiles.push(displayPath);
      }
      if (exclusion.reason === 'binary') {
        partialReasons.add('binary_or_non_text_files_skipped');
      }
      continue;
    }

    if (file.patch === null || file.patch.trim().length === 0) {
      skippedFiles.push({
        filePath: file.filePath,
        reason: 'patch_unavailable',
        patchBytes: file.patchBytes,
      });
      partialReasons.add('unavailable_or_truncated_patch');
      continue;
    }

    if (file.patchBytes > input.budgets.maxPatchBytes) {
      skippedFiles.push({
        filePath: file.filePath,
        reason: 'oversized_patch',
        patchBytes: file.patchBytes,
      });
      filesExceedingLimits.push(file.filePath);
      partialReasons.add('patch_size_limit_exceeded');
      continue;
    }

    const parsedDiff = parseChangedFileDiff(file);
    if (parsedDiff.parseStatus === 'binary') {
      skippedFiles.push({
        filePath: file.filePath,
        reason: 'binary',
        patchBytes: file.patchBytes,
      });
      unsupportedFiles.push(file.filePath);
      partialReasons.add('binary_or_non_text_files_skipped');
      continue;
    }

    if (parsedDiff.parseStatus === 'empty_patch') {
      skippedFiles.push({
        filePath: file.filePath,
        reason: 'patch_unavailable',
        patchBytes: file.patchBytes,
      });
      partialReasons.add('unavailable_or_truncated_patch');
      continue;
    }

    if (parsedDiff.parseStatus === 'truncated' || parsedDiff.parseStatus === 'malformed') {
      if (parsedDiff.parseStatus === 'truncated') {
        truncatedPatches.push(file.filePath);
      }
      skippedFiles.push({
        filePath: file.filePath,
        reason: 'malformed_or_truncated_patch',
        patchBytes: file.patchBytes,
      });
      partialReasons.add('unavailable_or_truncated_patch');
      continue;
    }

    const priorityCategory: FilePriorityCategory = isTestFilePath(file.filePath)
      ? 'test'
      : 'production';

    candidates.push({
      file,
      filePath: file.filePath,
      priorityCategory,
      parsedDiff,
    });
  }

  candidates.sort(compareFilePriority);

  const selectedFiles: SelectedReviewFile[] = [];
  let totalInputBytes = 0;
  let totalEstimatedAiTokens = 0;

  for (const candidate of candidates) {
    if (selectedFiles.length >= input.budgets.maxFilesAnalyzed) {
      skippedFiles.push({
        filePath: candidate.filePath,
        reason: 'file_count_budget_exceeded',
        patchBytes: candidate.file.patchBytes,
      });
      filesExceedingLimits.push(candidate.filePath);
      partialReasons.add('files_analyzed_budget_exceeded');
      continue;
    }

    const ctx = input.pinnedContexts?.get(candidate.filePath);
    if (ctx?.skippedReason === 'binary') {
      skippedFiles.push({
        filePath: candidate.filePath,
        reason: 'binary',
        patchBytes: candidate.file.patchBytes,
        contextBytes: ctx.byteLength,
      });
      unsupportedFiles.push(candidate.filePath);
      partialReasons.add('binary_or_non_text_files_skipped');
      continue;
    }

    let usableContextContent: string | null = null;
    let usableContextBytes = 0;
    let contextTruncated = false;

    if (ctx) {
      if (
        ctx.skippedReason === 'oversized_file' ||
        ctx.byteLength > input.budgets.maxFileContextBytes
      ) {
        contextTruncated = true;
        truncatedContext.push(candidate.filePath);
        if (!filesExceedingLimits.includes(candidate.filePath)) {
          filesExceedingLimits.push(candidate.filePath);
        }
        partialReasons.add('file_context_size_limit_exceeded');
      } else {
        usableContextContent = ctx.content;
        usableContextBytes = ctx.byteLength;
        contextTruncated = ctx.truncated;
        if (ctx.truncated) {
          truncatedContext.push(candidate.filePath);
          partialReasons.add('file_context_size_limit_exceeded');
        }
      }
    }

    let totalBytesForFile = candidate.file.patchBytes + usableContextBytes;
    const patchTokens = estimateTokensForText(candidate.file.patch ?? '');
    let contextTokens =
      usableContextContent !== null ? estimateTokensForText(usableContextContent) : 0;

    // If patch + context exceeds remaining total bytes, degrade context cleanly first before skipping whole file
    if (
      usableContextContent !== null &&
      totalInputBytes + totalBytesForFile > input.budgets.maxTotalReviewBytes &&
      totalInputBytes + candidate.file.patchBytes <= input.budgets.maxTotalReviewBytes
    ) {
      usableContextContent = null;
      usableContextBytes = 0;
      contextTokens = 0;
      contextTruncated = true;
      totalBytesForFile = candidate.file.patchBytes;
      if (!truncatedContext.includes(candidate.filePath)) {
        truncatedContext.push(candidate.filePath);
      }
      partialReasons.add('total_review_bytes_budget_exceeded');
    }

    if (totalInputBytes + totalBytesForFile > input.budgets.maxTotalReviewBytes) {
      skippedFiles.push({
        filePath: candidate.filePath,
        reason: 'total_review_bytes_budget_exceeded',
        patchBytes: candidate.file.patchBytes,
        contextBytes: usableContextBytes,
      });
      if (!filesExceedingLimits.includes(candidate.filePath)) {
        filesExceedingLimits.push(candidate.filePath);
      }
      partialReasons.add('total_review_bytes_budget_exceeded');
      continue;
    }

    let estimatedFileTokens = patchTokens + contextTokens;
    // Similarly drop context first if patch fits within AI token budget while full context overflows
    if (
      usableContextContent !== null &&
      totalEstimatedAiTokens + estimatedFileTokens > input.budgets.maxTotalAiInputTokens &&
      totalEstimatedAiTokens + patchTokens <= input.budgets.maxTotalAiInputTokens
    ) {
      usableContextContent = null;
      usableContextBytes = 0;
      contextTruncated = true;
      totalBytesForFile = candidate.file.patchBytes;
      estimatedFileTokens = patchTokens;
      if (!truncatedContext.includes(candidate.filePath)) {
        truncatedContext.push(candidate.filePath);
      }
      partialReasons.add('ai_input_token_budget_exceeded');
    }

    if (totalEstimatedAiTokens + estimatedFileTokens > input.budgets.maxTotalAiInputTokens) {
      skippedFiles.push({
        filePath: candidate.filePath,
        reason: 'ai_token_budget_exceeded',
        patchBytes: candidate.file.patchBytes,
        contextBytes: usableContextBytes,
      });
      if (!filesExceedingLimits.includes(candidate.filePath)) {
        filesExceedingLimits.push(candidate.filePath);
      }
      partialReasons.add('ai_input_token_budget_exceeded');
      continue;
    }

    totalInputBytes += totalBytesForFile;
    totalEstimatedAiTokens += estimatedFileTokens;

    selectedFiles.push({
      filePath: candidate.filePath,
      priorityCategory: candidate.priorityCategory,
      changedFile: candidate.file,
      parsedDiff: candidate.parsedDiff,
      contextContent: usableContextContent,
      contextBytes: usableContextBytes,
      contextTruncated,
      totalBytesForFile,
      estimatedAiTokens: estimatedFileTokens,
    });
  }

  const orderedPartialReasons = [...partialReasons].sort();

  return {
    selectedFiles,
    skippedFiles,
    filesExceedingLimits,
    truncatedPatches,
    truncatedContext,
    unsupportedFiles,
    totalInputBytes,
    totalEstimatedAiTokens,
    partialReasons: orderedPartialReasons,
    isPartial: orderedPartialReasons.length > 0,
  };
}
