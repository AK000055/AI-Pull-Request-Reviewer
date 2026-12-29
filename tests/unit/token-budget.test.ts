import pino from 'pino';
import { describe, expect, it, vi } from 'vitest';
import { GeminiAvailabilityService } from '../../src/modules/llm/gemini-availability.js';
import type { LlmReviewProvider } from '../../src/modules/llm/llm-provider.interface.js';
import { buildAiSystemInstruction } from '../../src/modules/llm/prompt-builder.js';
import {
  allocateAiInputBudget,
  estimateAiInputTokens,
} from '../../src/modules/llm/token-budget.js';
import { AiReviewEngine } from '../../src/modules/reviews/ai-review-engine.js';
import { parseUnifiedDiff } from '../../src/modules/reviews/diff-parser.js';
import type { PullRequestMetadataDto, SelectedReviewFile } from '../../src/types/review.types.js';

function makePr(): PullRequestMetadataDto {
  return {
    githubRepoId: '1',
    prNumber: 2,
    title: 'Budget test',
    description: 'Check char & token bounds',
    baseBranch: 'main',
    baseSha: 'aaaaaaa',
    headBranch: 'feat',
    headSha: 'bbbbbbb',
    draft: false,
    state: 'open',
    merged: false,
    changedFilesCount: 2,
  };
}

function makeFile(filePath: string, contextLines: number): SelectedReviewFile {
  const patch = `@@ -1,1 +1,2 @@\n export const base = 1;\n+export const added = "${filePath}";`;
  const contextContent = Array.from(
    { length: contextLines },
    (_, i) => `export const line${String(i + 1)} = ${String(i + 1)};`,
  ).join('\n');
  const parsedDiff = parseUnifiedDiff({ filePath, status: 'modified', patch });
  return {
    filePath,
    priorityCategory: 'production',
    changedFile: {
      filePath,
      previousFilename: null,
      status: 'modified',
      additions: 1,
      deletions: 0,
      changes: 1,
      patch,
      patchBytes: Buffer.byteLength(patch, 'utf8'),
      patchTruncatedByGitHub: false,
    },
    parsedDiff,
    contextContent,
    contextBytes: Buffer.byteLength(contextContent, 'utf8'),
    contextTruncated: false,
    totalBytesForFile: Buffer.byteLength(patch, 'utf8') + Buffer.byteLength(contextContent, 'utf8'),
    estimatedAiTokens: estimateAiInputTokens(patch + contextContent),
  };
}

describe('AI Token & Character Budgeting (Milestone 5)', () => {
  it('omits large source context cleanly while keeping patch diffs before excluding files', () => {
    const fileA = makeFile('src/a.ts', 5);
    const fileB = makeFile('src/b.ts', 120); // huge context (> budget) but small diff

    const allocation = allocateAiInputBudget({
      pr: makePr(),
      files: [fileA, fileB],
      staticFindingsSummary: [],
      maxAiInputChars: 2400,
      maxTotalAiInputTokens: 2000,
      maxOutputTokens: 1024,
    });

    expect(allocation.status).toBe('WITHIN_BUDGET');
    expect(allocation.includedFiles.map((f) => f.filePath)).toEqual(['src/a.ts', 'src/b.ts']);
    expect(allocation.omittedContextPaths).toEqual(['src/b.ts']);
    expect(allocation.includedFiles[0]?.contextContent).not.toBeNull();
    expect(allocation.includedFiles[1]?.contextContent).toBeNull();
    expect(allocation.includedFiles[1]?.contextTruncated).toBe(true);
    expect(allocation.isPartial).toBe(true);
    expect(allocation.partialReasons).toContain('ai_context_omitted_for_budget');
  });

  it('excludes files cleanly when token limit is tight and records explicit excludedFiles in deterministic order', () => {
    const f1 = makeFile('src/first.ts', 5);
    const f2 = makeFile('src/second.ts', 5);
    const f3 = makeFile('src/third.ts', 5);

    const alloc = allocateAiInputBudget({
      pr: makePr(),
      files: [f1, f2, f3],
      staticFindingsSummary: [],
      maxAiInputChars: 50000,
      maxTotalAiInputTokens: 260,
      maxOutputTokens: 512,
    });

    expect(alloc.status).toBe('WITHIN_BUDGET');
    expect(alloc.includedFiles.length).toBeGreaterThanOrEqual(1);
    expect(alloc.includedFiles.length).toBeLessThan(3);
    expect(alloc.excludedFiles.length).toBe(3 - alloc.includedFiles.length);
    expect(alloc.excludedFiles[0]?.reason).toBe('ai_input_budget_exceeded');
    expect(alloc.isPartial).toBe(true);
    expect(alloc.partialReasons).toContain('ai_input_budget_exceeded');
  });

  it('returns BUDGET_EXCEEDED without losing bounds when not even one file fits', () => {
    const f1 = makeFile('src/huge.ts', 200);
    const alloc = allocateAiInputBudget({
      pr: makePr(),
      files: [f1],
      staticFindingsSummary: [],
      maxAiInputChars: 300,
      maxTotalAiInputTokens: 80,
      maxOutputTokens: 512,
    });

    expect(alloc.status).toBe('BUDGET_EXCEEDED');
    expect(alloc.includedFiles).toHaveLength(0);
    expect(alloc.excludedFiles).toHaveLength(1);
    expect(alloc.isPartial).toBe(true);
  });

  it('accounts for systemInstruction + userPrompt, output-capacity reservation against known context limits, unknown-limit disclosure, and conservative Unicode/symbol estimation', async () => {
    const f1 = makeFile('src/one.ts', 5);
    const f2 = makeFile('src/two.ts', 5);

    // 1. System-instruction length directly affects allocated budget and triggers BUDGET_EXCEEDED when combined input overflows
    const shortSysAlloc = allocateAiInputBudget({
      pr: makePr(),
      files: [f1, f2],
      staticFindingsSummary: [],
      systemInstruction: 'Short system rule',
      maxAiInputChars: 5000,
      maxTotalAiInputTokens: 2000,
      maxOutputTokens: 512,
    });
    const longSysInstruction = `${buildAiSystemInstruction()}\n${'RULE_EXT '.repeat(120)}`;
    const longSysAlloc = allocateAiInputBudget({
      pr: makePr(),
      files: [f1, f2],
      staticFindingsSummary: [],
      systemInstruction: longSysInstruction,
      maxAiInputChars: 5000,
      maxTotalAiInputTokens: 2000,
      maxOutputTokens: 512,
    });

    expect(longSysAlloc.estimatedSystemChars).toBe(longSysInstruction.length);
    expect(longSysAlloc.estimatedInputChars).toBeGreaterThan(shortSysAlloc.estimatedInputChars);
    expect(longSysAlloc.estimatedInputTokens).toBeGreaterThan(shortSysAlloc.estimatedInputTokens);
    // Without explicit modelContextWindowTokens, clearly report unknown context window instead of falsely claiming reservation!
    expect(longSysAlloc.outputReservationStatus).toBe('unknown_model_context_limit');
    expect(longSysAlloc.modelContextWindowTokens).toBeNull();
    expect(longSysAlloc.budgetLimitationNote).toContain('context window size is not configured');

    // User prompt alone fits (< 1600 chars), but systemInstruction (1200) + userPrompt exceeds 1800 chars -> denied cleanly before Gemini
    const generateMock = vi.fn().mockResolvedValue({
      provider: 'google-gemini',
      model: 'gemini-4-hydrogen',
      rawText: '{"summary":"ok","findings":[]}',
      interactionStatus: 'completed',
      latencyMs: 5,
    });
    const provider: LlmReviewProvider = {
      providerName: 'google-gemini',
      verifyModelAvailability: vi.fn(),
      generateStructuredReview: generateMock,
    };
    const silentLogger = pino({ level: 'silent' });

    const sysOverflowEngine = new AiReviewEngine({
      config: {
        enabled: true,
        allowPrivateRepos: false,
        authorizedInstallations: new Set(['10001']),
        billingTierAssertion: 'paid',
        apiKeyPresent: true,
        model: 'gemini-4-hydrogen',
        modelContextWindowTokens: 32_768,
        timeoutMs: 5000,
        maxOutputTokens: 512,
        maxAiInputChars: 1700,
        maxTotalAiInputTokens: 5000,
        systemInstructionOverride: 'S'.repeat(1300),
      },
      availabilityService: new GeminiAvailabilityService({
        enabled: true,
        model: 'gemini-4-hydrogen',
        provider,
        timeoutMs: 5000,
        logger: silentLogger,
      }),
      logger: silentLogger,
    });

    const overflowRes = await sysOverflowEngine.reviewPullRequest({
      pr: makePr(),
      selectedFiles: [f1],
      staticFindings: [],
      installationId: '10001',
      isPrivate: false,
    });
    expect(overflowRes.status).toBe('BUDGET_EXCEEDED');
    expect(generateMock).not.toHaveBeenCalled();

    // 2. Output-capacity reservation reduces effective max input tokens and causes extra files to be excluded!
    const withoutOutputCap = allocateAiInputBudget({
      pr: makePr(),
      files: [f1, f2],
      staticFindingsSummary: [],
      systemInstruction: 'sys',
      maxAiInputChars: 50_000,
      maxTotalAiInputTokens: 2000,
      maxOutputTokens: 1024,
      modelContextWindowTokens: 4096, // 4096 - 1024 = 3072 -> bounded by maxTotalAiInputTokens=2000 -> both fit!
    });
    expect(withoutOutputCap.outputReservationStatus).toBe('reserved');
    expect(withoutOutputCap.effectiveMaxInputTokens).toBe(2000);
    expect(withoutOutputCap.includedFiles).toHaveLength(2);

    const tightOutputReservation = allocateAiInputBudget({
      pr: makePr(),
      files: [f1, f2],
      staticFindingsSummary: [],
      systemInstruction: 'sys',
      maxAiInputChars: 50_000,
      maxTotalAiInputTokens: 2000,
      maxOutputTokens: 1750,
      modelContextWindowTokens: 2048, // 2048 - 1750 = 298 effective input tokens -> forces file exclusion!
    });
    expect(tightOutputReservation.outputReservationStatus).toBe('reserved');
    expect(tightOutputReservation.effectiveMaxInputTokens).toBe(298);
    expect(tightOutputReservation.excludedFiles.length).toBeGreaterThanOrEqual(1);

    // Exhausted model context when maxOutputTokens >= modelContextWindowTokens
    const exhaustedContext = allocateAiInputBudget({
      pr: makePr(),
      files: [f1],
      staticFindingsSummary: [],
      maxAiInputChars: 50_000,
      maxTotalAiInputTokens: 2000,
      maxOutputTokens: 4096,
      modelContextWindowTokens: 4096,
    });
    expect(exhaustedContext.status).toBe('BUDGET_EXCEEDED');
    expect(exhaustedContext.partialReasons).toContain('ai_output_reservation_exhausted_context');

    // 3. Conservative token estimation for Unicode and dense symbol-heavy code vs ASCII prose
    const plainProse = 'a'.repeat(40);
    const denseCode = '{}()[];:=+-*/<>!&|?'.repeat(2) + '()';
    const unicodeText = '日本語テスト暗号化鍵🔐'.repeat(3);
    expect(plainProse.length).toBe(40);
    expect(denseCode.length).toBe(40);
    expect(estimateAiInputTokens(denseCode)).toBeGreaterThan(estimateAiInputTokens(plainProse));
    expect(estimateAiInputTokens(unicodeText)).toBeGreaterThan(Math.ceil(unicodeText.length / 4));

    // 4. Verified complete provider request stays strictly inside configured limits when allowed
    const validEngine = new AiReviewEngine({
      config: {
        enabled: true,
        allowPrivateRepos: false,
        authorizedInstallations: new Set(['10001']),
        billingTierAssertion: 'paid',
        apiKeyPresent: true,
        model: 'gemini-4-hydrogen',
        modelContextWindowTokens: 32_768,
        timeoutMs: 5000,
        maxOutputTokens: 1024,
        maxAiInputChars: 12_000,
        maxTotalAiInputTokens: 4_000,
      },
      availabilityService: new GeminiAvailabilityService({
        enabled: true,
        model: 'gemini-4-hydrogen',
        provider,
        timeoutMs: 5000,
        logger: silentLogger,
      }),
      logger: silentLogger,
    });

    const okRes = await validEngine.reviewPullRequest({
      pr: makePr(),
      selectedFiles: [f1],
      staticFindings: [],
      installationId: '10001',
      isPrivate: false,
    });
    expect(okRes.status).toBe('SUCCESS');
    expect(okRes.tokenUsage.outputCapacityReserved).toBe(true);
    expect(okRes.tokenUsage.modelContextWindowTokens).toBe(32_768);
    expect(okRes.tokenUsage.estimatedInputChars).toBeLessThanOrEqual(12_000);
    expect(okRes.tokenUsage.estimatedInputTokens).toBeLessThanOrEqual(4_000);
    const reqSent = generateMock.mock.calls[0]?.[0] as {
      systemInstruction: string;
      input: string;
    };
    expect(reqSent.systemInstruction.length + reqSent.input.length).toBeLessThanOrEqual(12_000);
  });
});
