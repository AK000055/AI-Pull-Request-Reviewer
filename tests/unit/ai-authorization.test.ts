import pino from 'pino';
import { describe, expect, it, vi } from 'vitest';
import { loadEnvConfig } from '../../src/config/env.js';
import {
  authorizeAiReview,
  buildAiAuthorizationPolicyConfig,
} from '../../src/modules/llm/ai-authorization.js';
import type { LlmReviewProvider } from '../../src/modules/llm/llm-provider.interface.js';
import { GeminiAvailabilityService } from '../../src/modules/llm/gemini-availability.js';
import { AiReviewEngine } from '../../src/modules/reviews/ai-review-engine.js';
import { parseUnifiedDiff } from '../../src/modules/reviews/diff-parser.js';
import type { PullRequestMetadataDto, SelectedReviewFile } from '../../src/types/review.types.js';

const silentLogger = pino({ level: 'silent' });

function makeSamplePr(): PullRequestMetadataDto {
  return {
    githubRepoId: '100',
    prNumber: 7,
    title: 'Sample PR',
    description: 'Body',
    baseBranch: 'main',
    baseSha: 'aaaaaaa1111111',
    headBranch: 'feat',
    headSha: 'bbbbbbb2222222',
    draft: false,
    state: 'open',
    merged: false,
    changedFilesCount: 1,
  };
}

function makeSampleSelectedFile(): SelectedReviewFile {
  const code = 'export const a = 1;\n';
  const patch = '@@ -0,0 +1,1 @@\n+export const a = 1;';
  const parsedDiff = parseUnifiedDiff({
    filePath: 'src/a.ts',
    status: 'added',
    patch,
  });
  return {
    filePath: 'src/a.ts',
    priorityCategory: 'production',
    changedFile: {
      filePath: 'src/a.ts',
      previousFilename: null,
      status: 'added',
      additions: 1,
      deletions: 0,
      changes: 1,
      patch,
      patchBytes: Buffer.byteLength(patch, 'utf8'),
      patchTruncatedByGitHub: false,
    },
    parsedDiff,
    contextContent: code,
    contextBytes: Buffer.byteLength(code, 'utf8'),
    contextTruncated: false,
    totalBytesForFile: Buffer.byteLength(patch, 'utf8') + Buffer.byteLength(code, 'utf8'),
    estimatedAiTokens: 20,
  };
}

describe('AI Authorization & Privacy Policy Gate (Milestone 5)', () => {
  it('denies all AI requests when AI_REVIEW_ENABLED=false even for allowlisted installations', () => {
    const policy = buildAiAuthorizationPolicyConfig({
      enabled: false,
      allowPrivateRepos: true,
      authorizedInstallations: new Set(['12345']),
      billingTierAssertion: 'paid',
      apiKey: 'fake-key',
      model: 'gemini-4-hydrogen',
    });

    const decision = authorizeAiReview(policy, { installationId: '12345', isPrivate: false });
    expect(decision.allowed).toBe(false);
    expect(decision.status).toBe('DISABLED');
  });

  it('denies all requests (including public repos) when AI_AUTHORIZED_INSTALLATIONS is empty', () => {
    const policy = buildAiAuthorizationPolicyConfig({
      enabled: true,
      allowPrivateRepos: false,
      authorizedInstallations: new Set<string>(),
      billingTierAssertion: 'paid',
      apiKey: 'fake-key',
      model: 'gemini-4-hydrogen',
    });

    const decision = authorizeAiReview(policy, { installationId: '12345', isPrivate: false });
    expect(decision.allowed).toBe(false);
    expect(decision.status).toBe('UNAUTHORIZED_INSTALLATION');
    expect(decision.reasonCode).toBe('AI_ALLOWLIST_EMPTY');
  });

  it('denies unlisted installations and authorizes explicitly allowlisted public installations', () => {
    const policy = buildAiAuthorizationPolicyConfig({
      enabled: true,
      allowPrivateRepos: false,
      authorizedInstallations: new Set(['10001']),
      billingTierAssertion: 'free',
      apiKey: 'fake-key',
      model: 'gemini-4-hydrogen',
    });

    const unlisted = authorizeAiReview(policy, { installationId: '99999', isPrivate: false });
    expect(unlisted.allowed).toBe(false);
    expect(unlisted.status).toBe('UNAUTHORIZED_INSTALLATION');

    const allowlistedPublic = authorizeAiReview(policy, {
      installationId: '10001',
      isPrivate: false,
    });
    expect(allowlistedPublic.allowed).toBe(true);
    expect(allowlistedPublic.status).toBe('AUTHORIZED');
  });

  it('requires explicit allowlist, AI_ALLOW_PRIVATE_REPOS=true, AND GEMINI_BILLING_TIER=paid for private repositories', () => {
    const blockedPrivateFlag = buildAiAuthorizationPolicyConfig({
      enabled: true,
      allowPrivateRepos: false,
      authorizedInstallations: new Set(['10001']),
      billingTierAssertion: 'paid',
      apiKey: 'fake-key',
      model: 'gemini-4-hydrogen',
    });
    const resFlag = authorizeAiReview(blockedPrivateFlag, {
      installationId: '10001',
      isPrivate: true,
    });
    expect(resFlag.allowed).toBe(false);
    expect(resFlag.status).toBe('PRIVATE_REPOSITORY_NOT_AUTHORIZED');
    expect(resFlag.reasonCode).toBe('PRIVATE_REPOS_DISABLED');

    const blockedFreeTier = buildAiAuthorizationPolicyConfig({
      enabled: true,
      allowPrivateRepos: true,
      authorizedInstallations: new Set(['10001']),
      billingTierAssertion: 'free',
      apiKey: 'fake-key',
      model: 'gemini-4-hydrogen',
    });
    const resTier = authorizeAiReview(blockedFreeTier, {
      installationId: '10001',
      isPrivate: true,
    });
    expect(resTier.allowed).toBe(false);
    expect(resTier.status).toBe('PRIVATE_REPOSITORY_NOT_AUTHORIZED');
    expect(resTier.reasonCode).toBe('PAID_BILLING_TIER_ASSERTION_REQUIRED');

    const allowedPrivate = buildAiAuthorizationPolicyConfig({
      enabled: true,
      allowPrivateRepos: true,
      authorizedInstallations: new Set(['10001']),
      billingTierAssertion: 'paid',
      apiKey: 'fake-key',
      model: 'gemini-4-hydrogen',
    });
    const resOk = authorizeAiReview(allowedPrivate, {
      installationId: '10001',
      isPrivate: true,
    });
    expect(resOk.allowed).toBe(true);
    expect(resOk.status).toBe('AUTHORIZED');
  });

  it('fails closed on malformed installation IDs, missing privacy classification, or missing provider config', () => {
    const validPolicy = buildAiAuthorizationPolicyConfig({
      enabled: true,
      allowPrivateRepos: true,
      authorizedInstallations: new Set(['10001']),
      billingTierAssertion: 'paid',
      apiKey: 'fake-key',
      model: 'gemini-4-hydrogen',
    });

    for (const badId of ['', 'abc', '10001;rm', '0', null, undefined]) {
      const dec = authorizeAiReview(validPolicy, { installationId: badId, isPrivate: false });
      expect(dec.allowed).toBe(false);
      expect(dec.status).toBe('CONFIGURATION_INVALID');
    }

    const missingPrivacy = authorizeAiReview(validPolicy, {
      installationId: '10001',
      isPrivate: undefined,
    });
    expect(missingPrivacy.allowed).toBe(false);
    expect(missingPrivacy.status).toBe('CONFIGURATION_INVALID');

    const missingKey = buildAiAuthorizationPolicyConfig({
      enabled: true,
      allowPrivateRepos: false,
      authorizedInstallations: new Set(['10001']),
      billingTierAssertion: 'free',
      apiKey: undefined,
      model: 'gemini-4-hydrogen',
    });
    expect(
      authorizeAiReview(missingKey, { installationId: '10001', isPrivate: false }).status,
    ).toBe('CONFIGURATION_INVALID');
  });

  it('checks authorization BEFORE any prompt serialization or Gemini provider call', async () => {
    const providerMock: LlmReviewProvider = {
      providerName: 'google-gemini',
      verifyModelAvailability: vi.fn().mockResolvedValue({
        available: true,
        provider: 'google-gemini',
        model: 'gemini-4-hydrogen',
        latencyMs: 5,
      }),
      generateStructuredReview: vi.fn(),
    };

    const availability = new GeminiAvailabilityService({
      enabled: true,
      model: 'gemini-4-hydrogen',
      provider: providerMock,
      timeoutMs: 5000,
      logger: silentLogger,
    });

    const engine = new AiReviewEngine({
      config: {
        enabled: true,
        allowPrivateRepos: false,
        authorizedInstallations: new Set(['10001']),
        billingTierAssertion: 'paid',
        apiKeyPresent: true,
        model: 'gemini-4-hydrogen',
        timeoutMs: 5000,
        maxOutputTokens: 1024,
        maxAiInputChars: 50000,
        maxTotalAiInputTokens: 12000,
      },
      availabilityService: availability,
      logger: silentLogger,
    });

    const result = await engine.reviewPullRequest({
      pr: makeSamplePr(),
      selectedFiles: [makeSampleSelectedFile()],
      staticFindings: [],
      installationId: '99999', // unauthorized!
      isPrivate: false,
    });

    expect(result.status).toBe('UNAUTHORIZED_INSTALLATION');
    expect(providerMock.generateStructuredReview).not.toHaveBeenCalled();
    expect(result.tokenUsage.estimatedInputChars).toBe(0);
    expect(result.tokenUsage.usageSource).toBe('none');
  });

  it('keeps startup non-fatal for missing key/model or invalid private billing tier, denying unsafe requests without Gemini calls', async () => {
    const baseEnv = {
      NODE_ENV: 'test',
      DATABASE_URL: 'mysql://reviewer:reviewer_password@localhost:3306/ai_pr_reviewer',
      REDIS_URL: 'redis://localhost:6379',
      AI_AUTHORIZED_INSTALLATIONS: '10001',
    };

    // 1. AI enabled with missing GEMINI_API_KEY
    const missingKeyCfg = loadEnvConfig({
      ...baseEnv,
      AI_REVIEW_ENABLED: 'true',
      GEMINI_MODEL: 'gemini-4-hydrogen',
    });
    const availMissingKey = new GeminiAvailabilityService({
      enabled: missingKeyCfg.ai.enabled,
      model: missingKeyCfg.ai.model,
      timeoutMs: missingKeyCfg.ai.timeoutMs,
      logger: silentLogger,
    });
    const probeMissingKey = await availMissingKey.startBackgroundProbe();
    expect(probeMissingKey.status).toBe('degraded');
    expect(probeMissingKey.lastErrorCode).toBe('AI_PROVIDER_CONFIG_MISSING');

    const engineMissingKey = new AiReviewEngine({
      config: {
        enabled: missingKeyCfg.ai.enabled,
        allowPrivateRepos: missingKeyCfg.ai.allowPrivateRepos,
        authorizedInstallations: missingKeyCfg.ai.authorizedInstallations,
        billingTierAssertion: missingKeyCfg.ai.billingTierAssertion,
        apiKeyPresent: Boolean(missingKeyCfg.ai.apiKey),
        model: missingKeyCfg.ai.model,
        modelContextWindowTokens: missingKeyCfg.ai.modelContextWindowTokens,
        timeoutMs: missingKeyCfg.ai.timeoutMs,
        maxOutputTokens: missingKeyCfg.ai.maxOutputTokens,
        maxAiInputChars: missingKeyCfg.budgets.maxAiInputChars,
        maxTotalAiInputTokens: missingKeyCfg.budgets.maxTotalAiInputTokens,
      },
      availabilityService: availMissingKey,
      logger: silentLogger,
    });
    const resMissingKey = await engineMissingKey.reviewPullRequest({
      pr: makeSamplePr(),
      selectedFiles: [makeSampleSelectedFile()],
      staticFindings: [],
      installationId: '10001',
      isPrivate: false,
    });
    expect(resMissingKey.status).toBe('CONFIGURATION_INVALID');
    expect(resMissingKey.errorCode).toBe('AI_PROVIDER_CONFIG_MISSING');

    // 2. AI enabled with missing GEMINI_MODEL
    const missingModelCfg = loadEnvConfig({
      ...baseEnv,
      AI_REVIEW_ENABLED: 'true',
      GEMINI_API_KEY: 'fake-key',
      GEMINI_MODEL: '',
    });
    const availMissingModel = new GeminiAvailabilityService({
      enabled: missingModelCfg.ai.enabled,
      model: missingModelCfg.ai.model,
      timeoutMs: missingModelCfg.ai.timeoutMs,
      logger: silentLogger,
    });
    expect((await availMissingModel.startBackgroundProbe()).lastErrorCode).toBe(
      'AI_PROVIDER_CONFIG_MISSING',
    );
    const engineMissingModel = new AiReviewEngine({
      config: {
        enabled: missingModelCfg.ai.enabled,
        allowPrivateRepos: missingModelCfg.ai.allowPrivateRepos,
        authorizedInstallations: missingModelCfg.ai.authorizedInstallations,
        billingTierAssertion: missingModelCfg.ai.billingTierAssertion,
        apiKeyPresent: Boolean(missingModelCfg.ai.apiKey),
        model: missingModelCfg.ai.model,
        timeoutMs: missingModelCfg.ai.timeoutMs,
        maxOutputTokens: missingModelCfg.ai.maxOutputTokens,
        maxAiInputChars: missingModelCfg.budgets.maxAiInputChars,
        maxTotalAiInputTokens: missingModelCfg.budgets.maxTotalAiInputTokens,
      },
      availabilityService: availMissingModel,
      logger: silentLogger,
    });
    const resMissingModel = await engineMissingModel.reviewPullRequest({
      pr: makeSamplePr(),
      selectedFiles: [makeSampleSelectedFile()],
      staticFindings: [],
      installationId: '10001',
      isPrivate: false,
    });
    expect(resMissingModel.status).toBe('CONFIGURATION_INVALID');

    // 3. Private AI enabled with free tier denies private repo while allowing valid public repo!
    const privateFreeCfg = loadEnvConfig({
      ...baseEnv,
      AI_REVIEW_ENABLED: 'true',
      AI_ALLOW_PRIVATE_REPOS: 'true',
      GEMINI_BILLING_TIER: 'free',
      GEMINI_API_KEY: 'fake-key',
      GEMINI_MODEL: 'gemini-4-hydrogen',
    });
    const generateMock = vi.fn().mockResolvedValue({
      provider: 'google-gemini',
      model: 'gemini-4-hydrogen',
      rawText: '{"summary":"Public PR checked cleanly.","findings":[]}',
      interactionStatus: 'completed',
      latencyMs: 5,
    });
    const enginePrivateFree = new AiReviewEngine({
      config: {
        enabled: privateFreeCfg.ai.enabled,
        allowPrivateRepos: privateFreeCfg.ai.allowPrivateRepos,
        authorizedInstallations: privateFreeCfg.ai.authorizedInstallations,
        billingTierAssertion: privateFreeCfg.ai.billingTierAssertion,
        apiKeyPresent: Boolean(privateFreeCfg.ai.apiKey),
        model: privateFreeCfg.ai.model,
        timeoutMs: privateFreeCfg.ai.timeoutMs,
        maxOutputTokens: privateFreeCfg.ai.maxOutputTokens,
        maxAiInputChars: privateFreeCfg.budgets.maxAiInputChars,
        maxTotalAiInputTokens: privateFreeCfg.budgets.maxTotalAiInputTokens,
      },
      availabilityService: new GeminiAvailabilityService({
        enabled: true,
        model: 'gemini-4-hydrogen',
        provider: {
          providerName: 'google-gemini',
          verifyModelAvailability: vi.fn(),
          generateStructuredReview: generateMock,
        },
        timeoutMs: 5000,
        logger: silentLogger,
      }),
      logger: silentLogger,
    });

    const privateDenied = await enginePrivateFree.reviewPullRequest({
      pr: makeSamplePr(),
      selectedFiles: [makeSampleSelectedFile()],
      staticFindings: [],
      installationId: '10001',
      isPrivate: true,
    });
    expect(privateDenied.status).toBe('PRIVATE_REPOSITORY_NOT_AUTHORIZED');
    expect(generateMock).not.toHaveBeenCalled();

    const publicAllowed = await enginePrivateFree.reviewPullRequest({
      pr: makeSamplePr(),
      selectedFiles: [makeSampleSelectedFile()],
      staticFindings: [],
      installationId: '10001',
      isPrivate: false,
    });
    expect(publicAllowed.status).toBe('SUCCESS');
    expect(generateMock).toHaveBeenCalledTimes(1);
  });
});
