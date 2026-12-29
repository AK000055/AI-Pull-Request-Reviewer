import { z } from 'zod';
import {
  buildBranchPushJobId,
  buildLogicalBranchPushId,
  buildPrReviewJobId,
} from '../../queue/review-queue.js';
import { DECIMAL_STRING_REGEX, parseBigIntFromDecimalString } from '../../utils/bigint.js';
import { ValidationError } from '../../utils/errors.js';

const GIT_SHA_REGEX = /^[a-fA-F0-9]{7,64}$/;
const ZERO_GIT_SHA_REGEX = /^0{40,64}$/;
const REFS_HEADS_PREFIX = 'refs/heads/';

const githubDecimalIdSchema = z
  .union([z.number().int().positive(), z.string().regex(DECIMAL_STRING_REGEX)])
  .transform((value) => (typeof value === 'number' ? String(value) : value));

const installationRefSchema = z.object({
  id: githubDecimalIdSchema,
});

const repositoryPayloadSchema = z
  .object({
    id: githubDecimalIdSchema,
    name: z.string().trim().min(1).max(255),
    full_name: z.string().trim().min(1).max(512),
    private: z.boolean().default(true),
    default_branch: z.string().trim().min(1).max(255).default('main'),
    owner: z.object({
      login: z.string().trim().min(1).max(255).optional(),
      name: z.string().trim().min(1).max(255).optional(),
      type: z.string().trim().min(1).max(64).optional(),
    }),
  })
  .superRefine((repo, ctx) => {
    if (!repo.owner.login && !repo.owner.name) {
      ctx.addIssue({
        code: 'custom',
        path: ['owner'],
        message: 'repository.owner.login or repository.owner.name is required',
      });
    }
  });

const pullRequestObjectSchema = z.object({
  number: z.number().int().positive(),
  title: z.string().max(4000).default(''),
  state: z.string().trim().min(1),
  draft: z.boolean().optional().default(false),
  base: z.object({
    ref: z.string().trim().min(1).max(255),
    sha: z.string().regex(GIT_SHA_REGEX, 'pull_request.base.sha must be a valid commit SHA'),
  }),
  head: z.object({
    sha: z.string().regex(GIT_SHA_REGEX, 'pull_request.head.sha must be a valid commit SHA'),
  }),
});

const pullRequestEditedChangesSchema = z
  .looseObject({
    base: z
      .object({
        ref: z.object({ from: z.string().min(1) }).optional(),
        sha: z.object({ from: z.string().regex(GIT_SHA_REGEX) }).optional(),
      })
      .optional(),
  })
  .optional();

const pullRequestWebhookSchema = z.object({
  action: z.string().trim().min(1).max(64),
  installation: installationRefSchema,
  repository: repositoryPayloadSchema,
  pull_request: pullRequestObjectSchema,
  changes: pullRequestEditedChangesSchema,
});

const pushWebhookSchema = z.object({
  ref: z.string().trim().min(1).max(512),
  before: z.string().regex(GIT_SHA_REGEX, 'push.before must be a valid commit SHA'),
  after: z.string().regex(GIT_SHA_REGEX, 'push.after must be a valid commit SHA'),
  created: z.boolean().optional().default(false),
  deleted: z.boolean().optional().default(false),
  forced: z.boolean().optional().default(false),
  installation: installationRefSchema,
  repository: repositoryPayloadSchema,
});

const optionalAuditMetadataSchema = z.looseObject({
  action: z.string().trim().min(1).max(64).optional(),
  installation: z.object({ id: githubDecimalIdSchema }).optional(),
  repository: z
    .object({
      id: githubDecimalIdSchema,
    })
    .optional(),
});

const SUPPORTED_PR_ACTIONS = new Set([
  'opened',
  'synchronize',
  'reopened',
  'ready_for_review',
  'edited',
]);

export interface RepositoryMetadataDto {
  installationId: bigint;
  githubRepoId: bigint;
  installationIdStr: string;
  githubRepoIdStr: string;
  owner: string;
  name: string;
  fullName: string;
  isPrivate: boolean;
  defaultBranch: string;
  accountType: string;
}

export interface ParsedPingWebhookEvent {
  kind: 'ping';
  deliveryId: string;
  eventName: 'ping';
  installationId: bigint | null;
  githubRepoId: bigint | null;
  reason: 'ping';
}

export interface ParsedIgnoredWebhookEvent {
  kind: 'ignored';
  deliveryId: string;
  eventName: string;
  action: string | null;
  installationId: bigint | null;
  githubRepoId: bigint | null;
  prNumber: number | null;
  baseSha: string | null;
  headSha: string | null;
  reason: string;
}

export interface ParsedPullRequestWebhookEvent {
  kind: 'pull_request';
  deliveryId: string;
  eventName: 'pull_request';
  action: 'opened' | 'synchronize' | 'reopened' | 'ready_for_review' | 'edited';
  repository: RepositoryMetadataDto;
  prNumber: number;
  prTitle: string;
  baseBranch: string;
  baseSha: string;
  headSha: string;
  jobId: string;
}

export interface ParsedBranchPushWebhookEvent {
  kind: 'push';
  deliveryId: string;
  eventName: 'push';
  repository: RepositoryMetadataDto;
  ref: string;
  pushedBranch: string;
  beforeSha: string;
  afterSha: string;
  forced: boolean;
  parentPushId: string;
  jobId: string;
}

export type ParsedWebhookEvent =
  | ParsedPingWebhookEvent
  | ParsedIgnoredWebhookEvent
  | ParsedPullRequestWebhookEvent
  | ParsedBranchPushWebhookEvent;

/**
 * Parses raw JSON bytes AFTER HMAC signature verification and validates payloads strictly via Zod.
 */
export function parseAndValidateWebhookPayload(options: {
  eventName: string;
  deliveryId: string;
  rawBody: Buffer;
  reviewDraftPrs: boolean;
}): ParsedWebhookEvent {
  let jsonPayload: unknown;
  try {
    jsonPayload = JSON.parse(options.rawBody.toString('utf8'));
  } catch (err) {
    throw new ValidationError('Malformed JSON webhook payload', err);
  }

  if (jsonPayload === null || typeof jsonPayload !== 'object' || Array.isArray(jsonPayload)) {
    throw new ValidationError('Webhook payload must be a JSON object');
  }

  if (options.eventName === 'ping') {
    const parsedMeta = optionalAuditMetadataSchema.safeParse(jsonPayload);
    return {
      kind: 'ping',
      deliveryId: options.deliveryId,
      eventName: 'ping',
      installationId:
        parsedMeta.success && parsedMeta.data.installation
          ? parseBigIntFromDecimalString(parsedMeta.data.installation.id, 'installation.id')
          : null,
      githubRepoId:
        parsedMeta.success && parsedMeta.data.repository
          ? parseBigIntFromDecimalString(parsedMeta.data.repository.id, 'repository.id')
          : null,
      reason: 'ping',
    };
  }

  if (options.eventName === 'pull_request') {
    return parsePullRequestEvent(options.deliveryId, jsonPayload, options.reviewDraftPrs);
  }

  if (options.eventName === 'push') {
    return parsePushEvent(options.deliveryId, jsonPayload);
  }

  const meta = optionalAuditMetadataSchema.safeParse(jsonPayload);
  return {
    kind: 'ignored',
    deliveryId: options.deliveryId,
    eventName: options.eventName,
    action: meta.success && meta.data.action ? meta.data.action : null,
    installationId:
      meta.success && meta.data.installation
        ? parseBigIntFromDecimalString(meta.data.installation.id, 'installation.id')
        : null,
    githubRepoId:
      meta.success && meta.data.repository
        ? parseBigIntFromDecimalString(meta.data.repository.id, 'repository.id')
        : null,
    prNumber: null,
    baseSha: null,
    headSha: null,
    reason: `unsupported_event:${options.eventName}`,
  };
}

function parsePullRequestEvent(
  deliveryId: string,
  jsonPayload: unknown,
  reviewDraftPrs: boolean,
): ParsedPullRequestWebhookEvent | ParsedIgnoredWebhookEvent {
  const result = pullRequestWebhookSchema.safeParse(jsonPayload);
  if (!result.success) {
    const details = result.error.issues
      .map((issue) => `${issue.path.join('.') || 'payload'}: ${issue.message}`)
      .join('; ');
    throw new ValidationError(`Invalid pull_request webhook payload: ${details}`);
  }

  const data = result.data;
  const repoDto = buildRepositoryMetadata(data.installation.id, data.repository);
  const baseSha = data.pull_request.base.sha.toLowerCase();
  const headSha = data.pull_request.head.sha.toLowerCase();
  const prNumber = data.pull_request.number;

  if (!SUPPORTED_PR_ACTIONS.has(data.action)) {
    return buildIgnoredPr(
      deliveryId,
      data.action,
      repoDto,
      prNumber,
      baseSha,
      headSha,
      `unsupported_pr_action:${data.action}`,
    );
  }

  if (data.pull_request.state.toLowerCase() !== 'open') {
    return buildIgnoredPr(
      deliveryId,
      data.action,
      repoDto,
      prNumber,
      baseSha,
      headSha,
      'pr_not_open',
    );
  }

  if (data.action === 'edited') {
    const baseChanged = Boolean(data.changes?.base?.ref?.from || data.changes?.base?.sha?.from);
    if (!baseChanged) {
      return buildIgnoredPr(
        deliveryId,
        data.action,
        repoDto,
        prNumber,
        baseSha,
        headSha,
        'non_base_pr_edit',
      );
    }
  }

  // When a PR becomes ready for review, GitHub sets draft=false; skip only while still draft=true.
  if (data.pull_request.draft && !reviewDraftPrs) {
    return buildIgnoredPr(deliveryId, data.action, repoDto, prNumber, baseSha, headSha, 'draft_pr');
  }

  const jobId = buildPrReviewJobId({
    githubRepoId: repoDto.githubRepoIdStr,
    prNumber,
    expectedBaseSha: baseSha,
    expectedHeadSha: headSha,
  });

  return {
    kind: 'pull_request',
    deliveryId,
    eventName: 'pull_request',
    action: data.action as ParsedPullRequestWebhookEvent['action'],
    repository: repoDto,
    prNumber,
    prTitle: data.pull_request.title.slice(0, 512),
    baseBranch: data.pull_request.base.ref,
    baseSha,
    headSha,
    jobId,
  };
}

function parsePushEvent(
  deliveryId: string,
  jsonPayload: unknown,
): ParsedBranchPushWebhookEvent | ParsedIgnoredWebhookEvent {
  const result = pushWebhookSchema.safeParse(jsonPayload);
  if (!result.success) {
    const details = result.error.issues
      .map((issue) => `${issue.path.join('.') || 'payload'}: ${issue.message}`)
      .join('; ');
    throw new ValidationError(`Invalid push webhook payload: ${details}`);
  }

  const data = result.data;
  const repoDto = buildRepositoryMetadata(data.installation.id, data.repository);
  const beforeSha = data.before.toLowerCase();
  const afterSha = data.after.toLowerCase();

  if (!data.ref.startsWith(REFS_HEADS_PREFIX)) {
    return {
      kind: 'ignored',
      deliveryId,
      eventName: 'push',
      action: null,
      installationId: repoDto.installationId,
      githubRepoId: repoDto.githubRepoId,
      prNumber: null,
      baseSha: null,
      headSha: afterSha,
      reason: 'non_branch_push',
    };
  }

  const pushedBranch = data.ref.slice(REFS_HEADS_PREFIX.length);
  if (pushedBranch.trim().length === 0) {
    throw new ValidationError('push.ref branch name cannot be empty');
  }

  if (data.deleted || ZERO_GIT_SHA_REGEX.test(afterSha)) {
    return {
      kind: 'ignored',
      deliveryId,
      eventName: 'push',
      action: null,
      installationId: repoDto.installationId,
      githubRepoId: repoDto.githubRepoId,
      prNumber: null,
      baseSha: beforeSha,
      headSha: afterSha,
      reason: 'deleted_branch_push',
    };
  }

  const parentPushId = buildLogicalBranchPushId({
    githubRepoId: repoDto.githubRepoIdStr,
    pushedBranch,
    beforeSha,
    afterSha,
  });
  const jobId = buildBranchPushJobId({
    githubRepoId: repoDto.githubRepoIdStr,
    pushedBranch,
    beforeSha,
    afterSha,
  });

  return {
    kind: 'push',
    deliveryId,
    eventName: 'push',
    repository: repoDto,
    ref: data.ref,
    pushedBranch,
    beforeSha,
    afterSha,
    forced: data.forced,
    parentPushId,
    jobId,
  };
}

function buildRepositoryMetadata(
  installationIdStr: string,
  repo: z.infer<typeof repositoryPayloadSchema>,
): RepositoryMetadataDto {
  const ownerLogin = repo.owner.login ?? repo.owner.name ?? 'unknown';
  return {
    installationId: parseBigIntFromDecimalString(installationIdStr, 'installation.id'),
    githubRepoId: parseBigIntFromDecimalString(repo.id, 'repository.id'),
    installationIdStr,
    githubRepoIdStr: repo.id,
    owner: ownerLogin,
    name: repo.name,
    fullName: repo.full_name,
    isPrivate: repo.private,
    defaultBranch: repo.default_branch,
    accountType: repo.owner.type ?? 'Organization',
  };
}

function buildIgnoredPr(
  deliveryId: string,
  action: string,
  repoDto: RepositoryMetadataDto,
  prNumber: number,
  baseSha: string,
  headSha: string,
  reason: string,
): ParsedIgnoredWebhookEvent {
  return {
    kind: 'ignored',
    deliveryId,
    eventName: 'pull_request',
    action,
    installationId: repoDto.installationId,
    githubRepoId: repoDto.githubRepoId,
    prNumber,
    baseSha,
    headSha,
    reason,
  };
}
