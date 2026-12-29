/**
 * Opt-in manual Gemini Interactions API smoke test (synthetic input ONLY).
 *
 * Security & cost notice:
 * - Never invoked automatically by `npm test`.
 * - Requires explicit `RUN_GEMINI_SMOKE_TEST=true`, `GEMINI_API_KEY`, and `GEMINI_MODEL`.
 * - Sends ONLY synthetic TypeScript snippet text (never reads repository or PR files).
 * - Making live calls may incur Gemini API token billing under the configured project.
 *
 * Usage (PowerShell):
 *   $env:RUN_GEMINI_SMOKE_TEST='true'
 *   npx tsx --env-file-if-exists=.env tests/smoke/gemini-model.smoke.ts
 */
import { buildAiReviewPrompt } from '../../src/modules/llm/prompt-builder.js';
import { GeminiReviewProvider } from '../../src/modules/llm/gemini.provider.js';
import { parseAndValidateAiStructuredResponse } from '../../src/modules/llm/response-schema.js';
import { parseUnifiedDiff } from '../../src/modules/reviews/diff-parser.js';
import type { PullRequestMetadataDto, SelectedReviewFile } from '../../src/types/review.types.js';

async function runSyntheticGeminiSmokeTest(): Promise<void> {
  if (process.env['RUN_GEMINI_SMOKE_TEST'] !== 'true') {
    process.stdout.write(
      JSON.stringify({
        status: 'skipped',
        reason:
          'Set RUN_GEMINI_SMOKE_TEST=true to execute opt-in synthetic Gemini API verification',
      }) + '\n',
    );
    return;
  }

  const apiKey = process.env['GEMINI_API_KEY']?.trim();
  const model = process.env['GEMINI_MODEL']?.trim();
  if (!apiKey || !model) {
    process.stderr.write(
      'Missing required GEMINI_API_KEY or GEMINI_MODEL environment variables for opt-in smoke test\n',
    );
    process.exitCode = 1;
    return;
  }

  const timeoutMs = Number.parseInt(process.env['GEMINI_TIMEOUT_MS'] ?? '30000', 10) || 30_000;
  const maxOutputTokens = Math.min(
    512,
    Number.parseInt(process.env['GEMINI_MAX_OUTPUT_TOKENS'] ?? '512', 10) || 512,
  );

  const syntheticCode = [
    'export function dividePrice(totalCents: number, count: number): number {',
    '  return totalCents / count;',
    '}',
  ].join('\n');
  const syntheticPatch = [
    '@@ -0,0 +1,3 @@',
    '+export function dividePrice(totalCents: number, count: number): number {',
    '+  return totalCents / count;',
    '+}',
  ].join('\n');

  const parsedDiff = parseUnifiedDiff({
    filePath: 'synthetic/price.ts',
    status: 'added',
    patch: syntheticPatch,
  });

  const syntheticPr: PullRequestMetadataDto = {
    githubRepoId: '0',
    prNumber: 1,
    title: 'Synthetic smoke check',
    description: 'Synthetic non-production sample input',
    baseBranch: 'main',
    baseSha: '0000000',
    headBranch: 'smoke',
    headSha: '1111111',
    draft: false,
    state: 'open',
    merged: false,
    changedFilesCount: 1,
  };

  const syntheticFiles: SelectedReviewFile[] = [
    {
      filePath: 'synthetic/price.ts',
      priorityCategory: 'production',
      changedFile: {
        filePath: 'synthetic/price.ts',
        previousFilename: null,
        status: 'added',
        additions: 3,
        deletions: 0,
        changes: 3,
        patch: syntheticPatch,
        patchBytes: Buffer.byteLength(syntheticPatch, 'utf8'),
        patchTruncatedByGitHub: false,
      },
      parsedDiff,
      contextContent: syntheticCode,
      contextBytes: Buffer.byteLength(syntheticCode, 'utf8'),
      contextTruncated: false,
      totalBytesForFile:
        Buffer.byteLength(syntheticPatch, 'utf8') + Buffer.byteLength(syntheticCode, 'utf8'),
      estimatedAiTokens: 60,
    },
  ];

  const prompt = buildAiReviewPrompt({
    pr: syntheticPr,
    files: syntheticFiles,
    staticFindingsSummary: [],
  });

  const provider = new GeminiReviewProvider({
    apiKey,
    defaultTimeoutMs: timeoutMs,
  });

  const probe = await provider.verifyModelAvailability({
    model,
    timeoutMs,
  });

  if (!probe.available) {
    process.stdout.write(
      JSON.stringify({
        status: 'degraded',
        stage: 'model_availability_probe',
        model,
        errorCode: probe.errorCode ?? 'PROBE_FAILED',
        latencyMs: probe.latencyMs,
      }) + '\n',
    );
    process.exitCode = 1;
    return;
  }

  const generation = await provider.generateStructuredReview({
    model,
    systemInstruction: prompt.systemInstruction,
    input: prompt.userPrompt,
    maxOutputTokens,
    timeoutMs,
  });

  const validated = parseAndValidateAiStructuredResponse(generation.rawText);

  // Log strictly safe metadata & usage; never print API key, prompt body, or raw response JSON.
  process.stdout.write(
    JSON.stringify({
      status: validated.ok ? 'passed' : 'schema_failed',
      provider: generation.provider,
      model: generation.model,
      interactionStatus: generation.interactionStatus,
      probeLatencyMs: probe.latencyMs,
      generationLatencyMs: generation.latencyMs,
      tokenUsage: generation.tokenUsage ?? null,
      findingsCount: validated.ok ? validated.data.findings.length : 0,
      ...(validated.ok ? {} : { errorCode: validated.errorCode }),
    }) + '\n',
  );

  if (!validated.ok) {
    process.exitCode = 1;
  }
}

void runSyntheticGeminiSmokeTest();
