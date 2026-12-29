import type { SkippedFileReason, SkippedFileRecord } from '../../types/review.types.js';
import { sanitizeErrorForPersistence } from '../../utils/error-sanitizer.js';
import {
  formatSanitizedEvidenceBlock,
  sanitizeMarkdownText,
} from '../../utils/markdown-sanitizer.js';
import type { AiReviewOutcomeStatus } from '../llm/ai.types.js';

export const PROVENANCE_MARKER_PREFIX = 'ai-pr-reviewer';
export const MAX_GITHUB_REVIEW_BODY_CHARS = 60_000;
const MAX_DISPLAYED_SKIPPED_FILES = 30;

export type UnifiedFindingSeverity = 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'LOW';
export type UnifiedFindingCategory = 'SECURITY' | 'CORRECTNESS' | 'RELIABILITY' | 'PERFORMANCE';
export type UnifiedFindingSource = 'STATIC' | 'AI';

export interface UnifiedReviewFinding {
  fingerprint: string;
  source: UnifiedFindingSource;
  ruleId: string | null;
  filePath: string;
  line: number;
  endLine: number | null;
  severity: UnifiedFindingSeverity;
  category: UnifiedFindingCategory;
  title: string;
  description: string;
  evidence: string;
  recommendation: string;
  confidence: number | null;
  inlineEligible: boolean;
  provenanceStatus?: 'introduced' | 'modified_or_relocated' | 'uncertain';
}

export interface DualShaProvenanceMarkerInput {
  reviewRunId: number;
  baseSha: string;
  headSha: string;
}

export interface PrioritizedInlineFindingsResult {
  inlineFindings: UnifiedReviewFinding[];
  overflowFindings: UnifiedReviewFinding[];
}

export interface BuildReviewSummaryInput {
  reviewRunId: number;
  prTitle: string;
  baseBranch: string;
  headBranch: string;
  baseSha: string;
  headSha: string;
  filesDiscovered: number;
  filesReviewed: number;
  skippedFiles: ReadonlyArray<SkippedFileRecord>;
  deferredFiles: ReadonlyArray<SkippedFileRecord>;
  manifestTruncatedByGitHubLimit: boolean;
  isPartial: boolean;
  partialReasons: ReadonlyArray<string>;
  staticFindings: ReadonlyArray<UnifiedReviewFinding>;
  aiStatus: AiReviewOutcomeStatus;
  aiModel: string | null;
  aiSummary: string | null;
  aiErrorCode: string | null;
  aiErrorMessage: string | null;
  inlineFindingsCount: number;
  maxInlineCommentsPerReview: number;
  overflowFindings: ReadonlyArray<UnifiedReviewFinding>;
  summaryOnlyFallback?: boolean;
  summaryOnlyReason?: string | null;
}

const SEVERITY_RANK: Readonly<Record<UnifiedFindingSeverity, number>> = {
  CRITICAL: 0,
  HIGH: 1,
  MEDIUM: 2,
  LOW: 3,
};

const SKIP_REASON_LABELS: Readonly<Record<SkippedFileReason, string>> = {
  binary: 'binary file',
  lockfile: 'lockfile',
  generated_or_minified: 'generated or minified asset',
  build_output: 'build output directory',
  vendored_dependency: 'vendored dependency',
  unsupported_language: 'unsupported language (MVP analyzes JS/TS only)',
  patch_unavailable: 'diff patch unavailable from GitHub',
  oversized_patch: 'patch exceeded per-file byte limit',
  oversized_file: 'full source context exceeded per-file byte limit',
  file_count_budget_exceeded: 'deferred due to MAX_FILES_ANALYZED cap',
  total_review_bytes_budget_exceeded: 'deferred due to total review byte budget',
  ai_token_budget_exceeded: 'deferred due to AI input token budget',
  unsafe_path: 'rejected unsafe repository path',
  malformed_or_truncated_patch: 'malformed or truncated diff patch',
};

const PARTIAL_REASON_LABELS: Readonly<Record<string, string>> = {
  github_manifest_3000_limit:
    "GitHub's pulls.listFiles API returns at most 3,000 changed files per PR",
  files_analyzed_budget_exceeded: 'Maximum analyzed file budget (MAX_FILES_ANALYZED) reached',
  patch_size_limit_exceeded: 'One or more file patches exceeded MAX_PATCH_BYTES_PER_FILE',
  file_context_size_limit_exceeded:
    'One or more full file contexts exceeded MAX_CONTEXT_FILE_BYTES (diff-only or skipped)',
  total_review_bytes_budget_exceeded: 'Total review byte budget (MAX_TOTAL_ANALYSIS_BYTES) reached',
  ai_input_token_budget_exceeded: 'AI input token budget (MAX_TOTAL_AI_INPUT_TOKENS) reached',
  ai_input_budget_exceeded: 'AI input budget ceiling reached',
  ai_output_reservation_exhausted_context:
    'Configured model context window was exhausted by output token reservation',
  unavailable_or_truncated_patch:
    'One or more file diffs were unavailable, truncated, or malformed',
  binary_or_non_text_files_skipped: 'One or more binary or non-text files were skipped',
  secret_redaction_unsafe: 'AI review skipped because bounded secret redaction could not be proven',
};

const DEFERRED_SKIP_REASONS = new Set<SkippedFileReason>([
  'file_count_budget_exceeded',
  'total_review_bytes_budget_exceeded',
  'ai_token_budget_exceeded',
  'oversized_patch',
]);

export function isDeferredSkipReason(reason: SkippedFileReason): boolean {
  return DEFERRED_SKIP_REASONS.has(reason);
}

/**
 * Deterministic HTML provenance marker embedding review run ID and both commit SHAs.
 * Never embeds secrets or internal operational details.
 */
export function buildDualShaProvenanceMarker(input: DualShaProvenanceMarkerInput): string {
  const base = input.baseSha.trim().toLowerCase();
  const head = input.headSha.trim().toLowerCase();
  return `<!-- ${PROVENANCE_MARKER_PREFIX}:run=${String(input.reviewRunId)}:base=${base}:head=${head} -->`;
}

/**
 * Verifies the exact standalone provenance marker appears in a GitHub review body.
 * Rejects substring/prefix mutations (e.g., extra trailing hex digits or altered run ID).
 */
export function containsExactDualShaProvenanceMarker(
  body: string | null | undefined,
  expected: DualShaProvenanceMarkerInput,
): boolean {
  if (typeof body !== 'string' || body.length === 0) {
    return false;
  }
  const marker = buildDualShaProvenanceMarker(expected);
  const lines = body.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  return lines.some((line) => line.trim() === marker);
}

function compareFindingPriority(left: UnifiedReviewFinding, right: UnifiedReviewFinding): number {
  const sevDiff = SEVERITY_RANK[left.severity] - SEVERITY_RANK[right.severity];
  if (sevDiff !== 0) {
    return sevDiff;
  }
  if (left.filePath < right.filePath) {
    return -1;
  }
  if (left.filePath > right.filePath) {
    return 1;
  }
  if (left.line !== right.line) {
    return left.line - right.line;
  }
  const leftEnd = left.endLine ?? left.line;
  const rightEnd = right.endLine ?? right.line;
  if (leftEnd !== rightEnd) {
    return leftEnd - rightEnd;
  }
  if (left.source !== right.source) {
    return left.source === 'STATIC' ? -1 : 1;
  }
  if (left.fingerprint < right.fingerprint) {
    return -1;
  }
  if (left.fingerprint > right.fingerprint) {
    return 1;
  }
  return 0;
}

/**
 * Prioritizes verified RIGHT-side eligible findings by severity (CRITICAL -> HIGH -> MEDIUM -> LOW)
 * with deterministic tie-breaking, placing capped overflow and non-eligible findings into
 * `overflowFindings` so zero validated findings silently disappear.
 */
export function prioritizeFindingsForInline(
  findings: ReadonlyArray<UnifiedReviewFinding>,
  maxInlineCommentsPerReview: number,
): PrioritizedInlineFindingsResult {
  const cap = Math.max(0, Math.trunc(maxInlineCommentsPerReview));
  const sorted = [...findings].sort(compareFindingPriority);
  const inlineFindings: UnifiedReviewFinding[] = [];
  const overflowFindings: UnifiedReviewFinding[] = [];

  for (const finding of sorted) {
    if (finding.inlineEligible && inlineFindings.length < cap) {
      inlineFindings.push(finding);
    } else {
      overflowFindings.push(finding);
    }
  }

  return { inlineFindings, overflowFindings };
}

function sanitizeInlinePath(filePath: string): string {
  return sanitizeMarkdownText(filePath, {
    maxLength: 512,
    neutralizeMentions: true,
    neutralizeUrls: true,
  }).replace(/`/g, "'");
}

const PROVENANCE_LABELS: Readonly<
  Record<'introduced' | 'modified_or_relocated' | 'uncertain', string>
> = {
  introduced: 'Introduced by PR',
  modified_or_relocated: 'Modified or relocated code region (not proven newly introduced)',
  uncertain:
    'Uncertain provenance (ambiguous or bounded diff alignment; not proven newly introduced)',
};

function formatStaticProvenanceCounts(
  staticFindings: ReadonlyArray<UnifiedReviewFinding>,
): string | null {
  let introduced = 0;
  let relocated = 0;
  let uncertain = 0;
  for (const f of staticFindings) {
    if (f.source !== 'STATIC' || f.provenanceStatus === undefined) {
      continue;
    }
    if (f.provenanceStatus === 'introduced') {
      introduced += 1;
    } else if (f.provenanceStatus === 'modified_or_relocated') {
      relocated += 1;
    } else {
      uncertain += 1;
    }
  }
  if (introduced + relocated + uncertain === 0) {
    return null;
  }
  return `Introduced: ${String(introduced)} | Modified/Relocated: ${String(relocated)} | Uncertain: ${String(uncertain)}`;
}

function formatStaticSeverityCounts(staticFindings: ReadonlyArray<UnifiedReviewFinding>): string {
  const counts: Record<UnifiedFindingSeverity, number> = {
    CRITICAL: 0,
    HIGH: 0,
    MEDIUM: 0,
    LOW: 0,
  };
  for (const f of staticFindings) {
    if (f.source === 'STATIC') {
      counts[f.severity] += 1;
    }
  }
  return `CRITICAL: ${String(counts.CRITICAL)} | HIGH: ${String(counts.HIGH)} | MEDIUM: ${String(counts.MEDIUM)} | LOW: ${String(counts.LOW)}`;
}

function formatAiStatusSection(input: BuildReviewSummaryInput): string[] {
  const lines: string[] = ['### AI Analysis Status', ''];
  const safeModel = input.aiModel
    ? sanitizeMarkdownText(input.aiModel, { maxLength: 100 }).replace(/`/g, "'")
    : null;
  const modelSuffix = safeModel ? ` (\`${safeModel}\`)` : '';

  switch (input.aiStatus) {
    case 'SUCCESS':
      lines.push(`- **Status**: Completed${modelSuffix}`);
      if (input.aiSummary) {
        lines.push('');
        lines.push(sanitizeMarkdownText(input.aiSummary, { maxLength: 1500 }));
      }
      break;
    case 'DISABLED':
      lines.push(
        '- **Status**: Disabled (`AI_REVIEW_ENABLED=false`). Deterministic static analysis only.',
      );
      break;
    case 'UNAUTHORIZED_INSTALLATION':
      lines.push(
        '- **Status**: Not authorized for external AI transmission (`AI_AUTHORIZED_INSTALLATIONS`). Deterministic static analysis only.',
      );
      break;
    case 'PRIVATE_REPOSITORY_NOT_AUTHORIZED':
      lines.push(
        '- **Status**: Private repository AI review denied by policy (`AI_ALLOW_PRIVATE_REPOS` / billing tier assertion). Deterministic static analysis only.',
      );
      break;
    case 'CONFIGURATION_INVALID':
      lines.push(
        '- **Status**: Degraded (AI configuration incomplete). Deterministic static analysis only.',
      );
      break;
    case 'PROVIDER_UNAVAILABLE':
      lines.push(
        `- **Status**: Degraded (AI provider unavailable${modelSuffix}). Deterministic static analysis only.`,
      );
      break;
    case 'BUDGET_EXCEEDED':
      lines.push(
        '- **Status**: Skipped (PR diffs exceeded AI input character/token budget). Deterministic static analysis only.',
      );
      break;
    case 'SKIPPED':
      lines.push('- **Status**: Skipped (no eligible JS/TS files for AI analysis).');
      break;
    case 'FAILED': {
      const safeCode = input.aiErrorCode
        ? sanitizeMarkdownText(sanitizeErrorForPersistence({ code: input.aiErrorCode }).code, {
            maxLength: 64,
          }).replace(/`/g, "'")
        : 'AI_ANALYSIS_FAILED';
      const safeMsg = input.aiErrorMessage
        ? sanitizeMarkdownText(sanitizeErrorForPersistence(input.aiErrorMessage, 300).message, {
            maxLength: 300,
          })
        : 'AI analysis did not complete; static analysis findings were preserved.';
      lines.push(`- **Status**: Failed (\`${safeCode}\`) — ${safeMsg}`);
      break;
    }
  }

  return lines;
}

/**
 * Formats an individual inline finding body safely with sanitized Markdown and dynamic fences.
 */
export function formatInlineFindingCommentBody(finding: UnifiedReviewFinding): string {
  const safeTitle = sanitizeMarkdownText(finding.title, { maxLength: 255 });
  const safeDescription = sanitizeMarkdownText(finding.description, { maxLength: 1500 });
  const safeRecommendation = sanitizeMarkdownText(finding.recommendation, { maxLength: 1000 });
  const sourceLabel =
    finding.source === 'STATIC' && finding.ruleId
      ? `Static (${sanitizeMarkdownText(finding.ruleId, { maxLength: 32 }).replace(/`/g, "'")})`
      : finding.source === 'STATIC'
        ? 'Static'
        : 'AI';

  const lines = [
    `**[${finding.severity}] ${safeTitle}**`,
    `Source: ${sourceLabel} | Category: ${finding.category}`,
    ...(finding.provenanceStatus !== undefined
      ? [`Provenance: ${PROVENANCE_LABELS[finding.provenanceStatus]}`]
      : []),
    '',
    safeDescription,
  ];

  if (finding.evidence.trim().length > 0) {
    lines.push('');
    lines.push(formatSanitizedEvidenceBlock(finding.evidence, '', { maxLength: 500, maxLines: 8 }));
  }

  lines.push('');
  lines.push(`**Recommendation**: ${safeRecommendation}`);

  return lines.join('\n');
}

function formatOverflowFindingEntry(finding: UnifiedReviewFinding): string {
  const safePath = sanitizeInlinePath(finding.filePath);
  const safeTitle = sanitizeMarkdownText(finding.title, { maxLength: 255 });
  const safeDescription = sanitizeMarkdownText(finding.description, { maxLength: 800 });
  const safeRecommendation = sanitizeMarkdownText(finding.recommendation, { maxLength: 600 });
  const sourceTag =
    finding.source === 'STATIC' && finding.ruleId
      ? `Static/${sanitizeMarkdownText(finding.ruleId, { maxLength: 32 }).replace(/`/g, "'")}`
      : finding.source;

  const provenanceNote =
    finding.provenanceStatus !== undefined
      ? `, ${PROVENANCE_LABELS[finding.provenanceStatus]}`
      : '';
  const entryLines: string[] = [
    `- **[${finding.severity}] ${safeTitle}** (\`${safePath}:${String(finding.line)}\`, ${sourceTag}${provenanceNote})`,
    `  - ${safeDescription}`,
  ];
  if (finding.evidence.trim().length > 0) {
    entryLines.push('  - Evidence:');
    entryLines.push(
      formatSanitizedEvidenceBlock(finding.evidence, '', { maxLength: 400, maxLines: 6 })
        .split('\n')
        .map((l) => `    ${l}`)
        .join('\n'),
    );
  }
  entryLines.push(`  - **Recommendation**: ${safeRecommendation}`);
  return entryLines.join('\n');
}

/**
 * Builds a transparent, Markdown-sanitized GitHub review summary embedding the exact dual-SHA
 * provenance marker while fitting as many priority-sorted findings as possible within
 * `MAX_GITHUB_REVIEW_BODY_CHARS` and accurately reporting displayed, total, and omitted counts.
 */
export function buildReviewSummaryMarkdown(input: BuildReviewSummaryInput): string {
  const marker = buildDualShaProvenanceMarker({
    reviewRunId: input.reviewRunId,
    baseSha: input.baseSha,
    headSha: input.headSha,
  });

  const safeTitle = sanitizeMarkdownText(input.prTitle, { maxLength: 256 });
  const safeBaseBranch = sanitizeMarkdownText(input.baseBranch, { maxLength: 120 }).replace(
    /`/g,
    "'",
  );
  const safeHeadBranch = sanitizeMarkdownText(input.headBranch, { maxLength: 120 }).replace(
    /`/g,
    "'",
  );
  const baseShaLower = input.baseSha.trim().toLowerCase();
  const headShaLower = input.headSha.trim().toLowerCase();
  const suffix = `\n\n${marker}`;
  const maxContentChars = Math.max(200, MAX_GITHUB_REVIEW_BODY_CHARS - suffix.length);

  // Defense-in-depth priority ordering ensures CRITICAL and HIGH findings always appear first.
  const sortedOverflow = [...input.overflowFindings].sort(compareFindingPriority);
  const totalOverflow = sortedOverflow.length;
  const totalValidatedFindings = Math.max(0, input.inlineFindingsCount) + totalOverflow;

  const buildHeaderLines = (displayedOverflow: number, omittedOverflow: number): string[] => {
    const lines: string[] = [
      '## Automated PR Code Review',
      '',
      `- **PR**: ${safeTitle}`,
      `- **Reviewed commit**: \`${headShaLower}\` (\`${safeHeadBranch}\` into \`${safeBaseBranch}\`)`,
      `- **Base SHA**: \`${baseShaLower}\``,
      `- **Head SHA**: \`${headShaLower}\``,
      `- **Review mode**: \`COMMENT\` only (advisory; never approves, requests changes, or merges)`,
    ];

    if (input.isPartial || input.manifestTruncatedByGitHubLimit) {
      lines.push('');
      lines.push(
        '> **Partial Coverage Warning**: Not every file in this pull request was analyzed. See coverage limits and skipped/deferred file details below.',
      );
    }

    if (input.summaryOnlyFallback) {
      const safeReason = input.summaryOnlyReason
        ? sanitizeMarkdownText(sanitizeErrorForPersistence(input.summaryOnlyReason, 240).message, {
            maxLength: 240,
          })
        : 'GitHub rejected inline comment anchoring for this review (HTTP 422).';
      lines.push('');
      if (omittedOverflow === 0) {
        lines.push(
          `> **Summary-Only Publication**: Inline review comments were unavailable (${safeReason}). All ${String(totalOverflow)} validated finding(s) are included in this summary.`,
        );
      } else {
        lines.push(
          `> **Summary-Only Publication**: Inline review comments were unavailable (${safeReason}). Showing ${String(displayedOverflow)} of ${String(totalOverflow)} validated finding(s) in this summary; ${String(omittedOverflow)} finding(s) omitted due to GitHub's ${String(MAX_GITHUB_REVIEW_BODY_CHARS)}-character review-body limit. The complete validated finding set remains persisted in MySQL.`,
        );
      }
    }

    lines.push('');
    lines.push('### Coverage Summary');
    lines.push('');
    lines.push(`- **Files discovered**: ${String(input.filesDiscovered)}`);
    lines.push(`- **Files reviewed**: ${String(input.filesReviewed)}`);
    lines.push(`- **Files skipped**: ${String(input.skippedFiles.length)}`);
    lines.push(`- **Files deferred**: ${String(input.deferredFiles.length)}`);
    lines.push(
      `- **Static findings by severity**: ${formatStaticSeverityCounts(input.staticFindings)}`,
    );
    const staticProvenanceCounts = formatStaticProvenanceCounts(input.staticFindings);
    if (staticProvenanceCounts !== null) {
      lines.push(`- **Static findings by provenance**: ${staticProvenanceCounts}`);
    }
    lines.push(
      `- **Total validated findings**: ${String(totalValidatedFindings)} (inline comments: ${String(input.inlineFindingsCount)} / max ${String(input.maxInlineCommentsPerReview)}; summary findings: ${String(totalOverflow)})`,
    );
    if (totalOverflow > 0) {
      lines.push(
        `- **Inline comments**: ${String(input.inlineFindingsCount)} published / max ${String(input.maxInlineCommentsPerReview)} (overflow/non-inline in summary: showing ${String(displayedOverflow)} of ${String(totalOverflow)}, omitted: ${String(omittedOverflow)})`,
      );
    } else {
      lines.push(
        `- **Inline comments**: ${String(input.inlineFindingsCount)} published / max ${String(input.maxInlineCommentsPerReview)} (overflow/non-inline in summary: 0)`,
      );
    }

    if (input.manifestTruncatedByGitHubLimit) {
      lines.push(
        '- **GitHub manifest ceiling**: This PR hit the 3,000-file `pulls.listFiles` API limit; files beyond GitHub’s ceiling were not visible.',
      );
    }

    if (input.partialReasons.length > 0) {
      lines.push('');
      lines.push('**Coverage / Partial-Review Limitations:**');
      for (const reason of input.partialReasons) {
        const label =
          PARTIAL_REASON_LABELS[reason] ??
          sanitizeMarkdownText(reason, { maxLength: 160 }).replace(/`/g, "'");
        lines.push(`- ${label}`);
      }
    }

    const combinedNotReviewed = [
      ...input.deferredFiles.map((f) => ({ record: f, bucket: 'deferred' as const })),
      ...input.skippedFiles.map((f) => ({ record: f, bucket: 'skipped' as const })),
    ];
    if (combinedNotReviewed.length > 0) {
      lines.push('');
      lines.push('### Skipped & Deferred Files');
      lines.push('');
      const shown = combinedNotReviewed.slice(0, MAX_DISPLAYED_SKIPPED_FILES);
      for (const { record, bucket } of shown) {
        const safePath = sanitizeInlinePath(record.filePath);
        const reasonText = SKIP_REASON_LABELS[record.reason];
        lines.push(`- \`${safePath}\` (${bucket}): ${reasonText}`);
      }
      const hiddenCount = combinedNotReviewed.length - shown.length;
      if (hiddenCount > 0) {
        lines.push(`- ...and ${String(hiddenCount)} more skipped or deferred file(s).`);
      }
    }

    lines.push('');
    lines.push(...formatAiStatusSection(input));

    return lines;
  };

  if (totalOverflow === 0) {
    const bodyWithoutMarker = buildHeaderLines(0, 0).join('\n');
    const boundedBody =
      bodyWithoutMarker.length > maxContentChars
        ? `${bodyWithoutMarker.slice(0, Math.max(1, maxContentChars - 32)).trimEnd()}\n\n*(Summary truncated for size)*`
        : bodyWithoutMarker;
    return `${boundedBody}${suffix}`;
  }

  const sectionHeading = input.summaryOnlyFallback
    ? '### Validated Findings (Summary-Only Publication)'
    : '### Additional Findings (Overflow / Non-Inline)';

  const formatOmissionNotice = (displayedCount: number, omittedCount: number): string =>
    omittedCount > 0
      ? `\n\n- Showing ${String(displayedCount)} of ${String(totalOverflow)} finding(s); ${String(omittedCount)} finding(s) omitted due to GitHub's ${String(MAX_GITHUB_REVIEW_BODY_CHARS)}-character review-body limit. The complete validated finding set remains persisted in MySQL.`
      : '';

  // Reserve space for the worst-case header + omission notice so final assembly never clips findings or counts.
  const worstCaseHeader = buildHeaderLines(totalOverflow, totalOverflow).join('\n');
  const maxOmissionNotice = formatOmissionNotice(totalOverflow, totalOverflow);
  const findingsBudget = Math.max(
    0,
    maxContentChars -
      worstCaseHeader.length -
      2 -
      sectionHeading.length -
      2 -
      maxOmissionNotice.length -
      32,
  );

  const formattedEntries: string[] = [];
  let usedChars = 0;
  for (const finding of sortedOverflow) {
    const entry = formatOverflowFindingEntry(finding);
    const separatorChars = formattedEntries.length > 0 ? 1 : 0;
    if (usedChars + separatorChars + entry.length > findingsBudget) {
      break;
    }
    formattedEntries.push(entry);
    usedChars += separatorChars + entry.length;
  }

  const displayedCount = formattedEntries.length;
  const omittedCount = totalOverflow - displayedCount;

  const finalHeader = buildHeaderLines(displayedCount, omittedCount).join('\n');
  const findingsBody =
    formattedEntries.length > 0
      ? `${sectionHeading}\n\n${formattedEntries.join('\n')}`
      : sectionHeading;
  const finalOmission = formatOmissionNotice(displayedCount, omittedCount);

  const assembled = `${finalHeader}\n\n${findingsBody}${finalOmission}`;
  const boundedBody =
    assembled.length > maxContentChars
      ? `${assembled.slice(0, Math.max(1, maxContentChars - 32)).trimEnd()}\n\n*(Summary truncated for size)*`
      : assembled;

  return `${boundedBody}${suffix}`;
}
