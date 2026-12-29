import type { PullRequestMetadataDto, SelectedReviewFile } from '../../types/review.types.js';
import {
  REDACTED_PRIVATE_KEY_PLACEHOLDER,
  REDACTED_SECRET_PLACEHOLDER,
  redactStructuredSecretsSafely,
  type RedactStructuredSecretsOptions,
} from '../../utils/secret-patterns.js';
import type { RedactedAiReviewPayload } from './ai.types.js';

export interface StaticFindingForAiContext {
  ruleId: string;
  category: string;
  severity: string;
  filePath: string;
  line: number;
  endLine: number;
  title: string;
  evidence: string;
}

function countPlaceholderOccurrences(text: string): number {
  const secretCount = text.split(REDACTED_SECRET_PLACEHOLDER).length - 1;
  const keyCount = text.split(REDACTED_PRIVATE_KEY_PLACEHOLDER).length - 1;
  return secretCount + keyCount;
}

function redactField(
  raw: string,
  options?: RedactStructuredSecretsOptions,
): { value: string; delta: number; safe: boolean; unsafeReason?: string } {
  if (raw.length === 0) {
    return { value: '', delta: 0, safe: true };
  }
  const before = countPlaceholderOccurrences(raw);
  const res = redactStructuredSecretsSafely(raw, options);
  const after = countPlaceholderOccurrences(res.redactedText);
  return {
    value: res.redactedText,
    delta: Math.max(0, after - before),
    safe: res.safe,
    ...(res.unsafeReason !== undefined ? { unsafeReason: res.unsafeReason } : {}),
  };
}

/**
 * Deterministically redacts structured credentials (reusing canonical SEC001 patterns)
 * across PR metadata, file diffs, source contexts, and static findings prior to any
 * prompt construction or serialization for Gemini. Never mutates input objects.
 *
 * Explicitly sets `safe: false` if any PEM block cannot be proven safely redacted within bounds.
 */
export function redactReviewPayloadForAi(input: {
  pr: PullRequestMetadataDto;
  files: ReadonlyArray<SelectedReviewFile>;
  staticFindings: ReadonlyArray<StaticFindingForAiContext>;
  redactionOptions?: RedactStructuredSecretsOptions;
}): RedactedAiReviewPayload {
  let redactionCount = 0;
  let safe = true;
  let unsafeReason: string | undefined;

  const track = (raw: string): string => {
    const res = redactField(raw, input.redactionOptions);
    redactionCount += res.delta;
    if (!res.safe) {
      safe = false;
      unsafeReason ??= res.unsafeReason ?? 'SECRET_REDACTION_UNSAFE';
    }
    return res.value;
  };

  const redactedPr: PullRequestMetadataDto = {
    ...input.pr,
    title: track(input.pr.title),
    description: track(input.pr.description),
    baseBranch: track(input.pr.baseBranch),
    headBranch: track(input.pr.headBranch),
  };

  const redactedSourceByPath = new Map<string, string>();
  const redactedFiles: SelectedReviewFile[] = input.files.map((file) => {
    const safePath = track(file.filePath);
    const safePatch = file.changedFile.patch !== null ? track(file.changedFile.patch) : null;
    const safeContext = file.contextContent !== null ? track(file.contextContent) : null;

    if (safeContext !== null) {
      redactedSourceByPath.set(file.filePath, safeContext);
    }

    const nextHunks = file.parsedDiff.hunks.map((hunk) => ({
      ...hunk,
      header: track(hunk.header),
      lines: hunk.lines.map((line) => ({
        ...line,
        content: track(line.content),
      })),
    }));

    const nextValidLines = new Map(file.parsedDiff.lineMap.validRightSideLines);
    for (const [lineNum, diffLine] of nextValidLines.entries()) {
      nextValidLines.set(lineNum, {
        ...diffLine,
        content: track(diffLine.content),
      });
    }

    return {
      ...file,
      filePath: safePath,
      changedFile: {
        ...file.changedFile,
        filePath: safePath,
        patch: safePatch,
      },
      parsedDiff: {
        ...file.parsedDiff,
        filePath: safePath,
        hunks: nextHunks,
        lineMap: {
          ...file.parsedDiff.lineMap,
          filePath: safePath,
          validRightSideLines: nextValidLines,
        },
      },
      contextContent: safeContext,
    };
  });

  const staticFindingsSummary = input.staticFindings.map((finding) => ({
    ruleId: finding.ruleId,
    category: finding.category,
    severity: finding.severity,
    filePath: track(finding.filePath),
    line: finding.line,
    endLine: finding.endLine,
    title: track(finding.title),
    evidence: track(finding.evidence),
  }));

  return {
    pr: redactedPr,
    files: redactedFiles,
    redactedSourceByPath,
    staticFindingsSummary,
    redactionCount,
    safe,
    ...(unsafeReason !== undefined ? { unsafeReason } : {}),
  };
}
