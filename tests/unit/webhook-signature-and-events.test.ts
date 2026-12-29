import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  parseAndValidateWebhookPayload,
  type ParsedBranchPushWebhookEvent,
  type ParsedIgnoredWebhookEvent,
  type ParsedPullRequestWebhookEvent,
} from '../../src/modules/github/webhook-events.js';
import {
  assertIdentityContentEncoding,
  assertStrictJsonContentType,
  UnsupportedWebhookMediaError,
  validateGitHubWebhookHeaders,
  verifyGitHubWebhookSignature,
  WebhookSignatureError,
} from '../../src/modules/github/webhook-signature.js';
import { ServiceUnavailableError, ValidationError } from '../../src/utils/errors.js';

const WEBHOOK_SECRET = 'whsec_test_secret_1234567890';
const BASE_SHA = '1111111111111111111111111111111111111111';
const HEAD_SHA = '2222222222222222222222222222222222222222';
const ZERO_SHA = '0000000000000000000000000000000000000000';

function signBuffer(payload: Buffer, secret = WEBHOOK_SECRET): string {
  return `sha256=${createHmac('sha256', secret).update(payload).digest('hex')}`;
}

function buildPrPayload(overrides: Record<string, unknown> = {}) {
  return {
    action: 'opened',
    installation: { id: 987654321 },
    repository: {
      id: 555666,
      name: 'widget',
      full_name: 'acme/widget',
      private: true,
      default_branch: 'main',
      owner: { login: 'acme', type: 'Organization' },
    },
    pull_request: {
      number: 42,
      title: 'Fix null pointer',
      state: 'open',
      draft: false,
      base: { ref: 'main', sha: BASE_SHA },
      head: { ref: 'feat/fix', sha: HEAD_SHA },
    },
    ...overrides,
  };
}

function buildPushPayload(overrides: Record<string, unknown> = {}) {
  return {
    ref: 'refs/heads/main',
    before: BASE_SHA,
    after: HEAD_SHA,
    created: false,
    deleted: false,
    forced: false,
    installation: { id: 987654321 },
    repository: {
      id: 555666,
      name: 'widget',
      full_name: 'acme/widget',
      private: false,
      default_branch: 'main',
      owner: { login: 'acme', type: 'Organization' },
    },
    ...overrides,
  };
}

describe('GitHub Webhook Signature & Header Verification', () => {
  it('accepts valid HMAC-SHA256 signatures over exact raw Buffer bytes including empty payloads', () => {
    const raw = Buffer.from(JSON.stringify(buildPrPayload()), 'utf8');
    const sig = signBuffer(raw);
    expect(
      verifyGitHubWebhookSignature({
        rawBody: raw,
        signatureHeader: sig,
        secret: WEBHOOK_SECRET,
      }),
    ).toBe(sig.toLowerCase());

    const emptyRaw = Buffer.alloc(0);
    const emptySig = signBuffer(emptyRaw);
    expect(
      verifyGitHubWebhookSignature({
        rawBody: emptyRaw,
        signatureHeader: emptySig,
        secret: WEBHOOK_SECRET,
      }),
    ).toBe(emptySig);
  });

  it('rejects missing, wrong-secret, malformed-prefix, bad-length, non-Buffer, and 1-byte mutated payloads', () => {
    const raw = Buffer.from('{"hello": "world"}', 'utf8');
    const validSig = signBuffer(raw);

    expect(() =>
      verifyGitHubWebhookSignature({
        rawBody: raw,
        signatureHeader: undefined,
        secret: WEBHOOK_SECRET,
      }),
    ).toThrow(WebhookSignatureError);

    expect(() =>
      verifyGitHubWebhookSignature({
        rawBody: raw,
        signatureHeader: signBuffer(raw, 'wrong-secret'),
        secret: WEBHOOK_SECRET,
      }),
    ).toThrow(WebhookSignatureError);

    expect(() =>
      verifyGitHubWebhookSignature({
        rawBody: raw,
        signatureHeader: `sha1=${validSig.slice(7)}`,
        secret: WEBHOOK_SECRET,
      }),
    ).toThrow(WebhookSignatureError);

    expect(() =>
      verifyGitHubWebhookSignature({
        rawBody: raw,
        signatureHeader: `${validSig}ff`,
        secret: WEBHOOK_SECRET,
      }),
    ).toThrow(WebhookSignatureError);

    // Re-serialized JSON loses formatting whitespace, mutating raw bytes and failing verification
    const mutatedRaw = Buffer.from('{"hello":"world"}', 'utf8');
    expect(() =>
      verifyGitHubWebhookSignature({
        rawBody: mutatedRaw,
        signatureHeader: validSig,
        secret: WEBHOOK_SECRET,
      }),
    ).toThrow(WebhookSignatureError);

    expect(() =>
      verifyGitHubWebhookSignature({
        rawBody: { hello: 'world' },
        signatureHeader: validSig,
        secret: WEBHOOK_SECRET,
      }),
    ).toThrow(WebhookSignatureError);

    expect(() =>
      verifyGitHubWebhookSignature({
        rawBody: raw,
        signatureHeader: validSig,
        secret: undefined,
      }),
    ).toThrow(ServiceUnavailableError);
  });

  it('verifies signature BEFORE checking event/delivery headers', () => {
    const raw = Buffer.from('{}', 'utf8');
    expect(() =>
      validateGitHubWebhookHeaders(
        { eventHeader: undefined, deliveryHeader: undefined, signatureHeader: undefined },
        raw,
        WEBHOOK_SECRET,
      ),
    ).toThrow(WebhookSignatureError);

    expect(() =>
      validateGitHubWebhookHeaders(
        {
          eventHeader: undefined,
          deliveryHeader: 'deliv-1',
          signatureHeader: signBuffer(raw),
        },
        raw,
        WEBHOOK_SECRET,
      ),
    ).toThrow(ValidationError);

    expect(() =>
      validateGitHubWebhookHeaders(
        {
          eventHeader: 'pull_request',
          deliveryHeader: 'invalid delivery id with spaces',
          signatureHeader: signBuffer(raw),
        },
        raw,
        WEBHOOK_SECRET,
      ),
    ).toThrow(ValidationError);

    const verified = validateGitHubWebhookHeaders(
      {
        eventHeader: 'pull_request',
        deliveryHeader: 'deliv-abc-123',
        signatureHeader: signBuffer(raw),
      },
      raw,
      WEBHOOK_SECRET,
    );
    expect(verified).toEqual({
      eventName: 'pull_request',
      deliveryId: 'deliv-abc-123',
      signature256: signBuffer(raw),
    });
  });

  it('rejects compressed Content-Encoding and non-JSON or non-UTF8 Content-Type headers', () => {
    expect(() => {
      assertIdentityContentEncoding(undefined);
    }).not.toThrow();
    expect(() => {
      assertIdentityContentEncoding('identity');
    }).not.toThrow();
    expect(() => {
      assertIdentityContentEncoding('IDENTITY');
    }).not.toThrow();

    for (const badEncoding of ['gzip', 'br', 'deflate', 'zstd', 'identity, gzip', ['gzip']]) {
      expect(() => {
        assertIdentityContentEncoding(badEncoding);
      }).toThrow(UnsupportedWebhookMediaError);
    }

    expect(() => {
      assertStrictJsonContentType('application/json');
    }).not.toThrow();
    expect(() => {
      assertStrictJsonContentType('Application/JSON; charset=utf-8');
    }).not.toThrow();
    expect(() => {
      assertStrictJsonContentType('application/json; charset="UTF-8"');
    }).not.toThrow();

    for (const badType of [
      undefined,
      'text/plain',
      'application/x-www-form-urlencoded',
      'application/octet-stream',
      'application/json; charset=latin1',
    ]) {
      expect(() => {
        assertStrictJsonContentType(badType);
      }).toThrow(UnsupportedWebhookMediaError);
    }
  });
});

describe('GitHub Webhook Payload Validation & Event Filtering', () => {
  it('parses ping events and ignores unsupported top-level events safely', () => {
    const ping = parseAndValidateWebhookPayload({
      eventName: 'ping',
      deliveryId: 'd-ping-1',
      rawBody: Buffer.from(
        JSON.stringify({ zen: 'Keep it logically awesome.', hook: { app_id: 1 } }),
      ),
      reviewDraftPrs: false,
    });
    expect(ping.kind).toBe('ping');

    const unsupported = parseAndValidateWebhookPayload({
      eventName: 'issues',
      deliveryId: 'd-issues-1',
      rawBody: Buffer.from(
        JSON.stringify({ action: 'opened', installation: { id: 10 }, repository: { id: 20 } }),
      ),
      reviewDraftPrs: false,
    }) as ParsedIgnoredWebhookEvent;
    expect(unsupported.kind).toBe('ignored');
    expect(unsupported.reason).toBe('unsupported_event:issues');
  });

  it('accepts opened, synchronize, reopened, ready_for_review, and base-branch edited pull_request events', () => {
    for (const action of ['opened', 'synchronize', 'reopened', 'ready_for_review'] as const) {
      const parsed = parseAndValidateWebhookPayload({
        eventName: 'pull_request',
        deliveryId: `d-${action}`,
        rawBody: Buffer.from(JSON.stringify(buildPrPayload({ action }))),
        reviewDraftPrs: false,
      }) as ParsedPullRequestWebhookEvent;

      expect(parsed.kind).toBe('pull_request');
      expect(parsed.action).toBe(action);
      expect(parsed.prNumber).toBe(42);
      expect(parsed.baseSha).toBe(BASE_SHA);
      expect(parsed.headSha).toBe(HEAD_SHA);
      expect(parsed.jobId).toBe(`pr_review_r555666_p42_b${BASE_SHA}_h${HEAD_SHA}`);
      expect(parsed.jobId).not.toContain(':');
    }

    const retargeted = parseAndValidateWebhookPayload({
      eventName: 'pull_request',
      deliveryId: 'd-edited-base',
      rawBody: Buffer.from(
        JSON.stringify(
          buildPrPayload({
            action: 'edited',
            changes: { base: { ref: { from: 'develop' }, sha: { from: 'aaaaaaa' } } },
          }),
        ),
      ),
      reviewDraftPrs: false,
    });
    expect(retargeted.kind).toBe('pull_request');

    const titleEditOnly = parseAndValidateWebhookPayload({
      eventName: 'pull_request',
      deliveryId: 'd-edited-title',
      rawBody: Buffer.from(
        JSON.stringify(
          buildPrPayload({
            action: 'edited',
            changes: { title: { from: 'Old title' } },
          }),
        ),
      ),
      reviewDraftPrs: false,
    }) as ParsedIgnoredWebhookEvent;
    expect(titleEditOnly.kind).toBe('ignored');
    expect(titleEditOnly.reason).toBe('non_base_pr_edit');
  });

  it('filters draft PRs according to reviewDraftPrs and ignores closed/unsupported PR actions', () => {
    const draftIgnored = parseAndValidateWebhookPayload({
      eventName: 'pull_request',
      deliveryId: 'd-draft-ignore',
      rawBody: Buffer.from(
        JSON.stringify(
          buildPrPayload({
            action: 'opened',
            pull_request: {
              number: 9,
              title: 'WIP',
              state: 'open',
              draft: true,
              base: { ref: 'main', sha: BASE_SHA },
              head: { ref: 'feat', sha: HEAD_SHA },
            },
          }),
        ),
      ),
      reviewDraftPrs: false,
    }) as ParsedIgnoredWebhookEvent;
    expect(draftIgnored.kind).toBe('ignored');
    expect(draftIgnored.reason).toBe('draft_pr');

    const draftAllowed = parseAndValidateWebhookPayload({
      eventName: 'pull_request',
      deliveryId: 'd-draft-allow',
      rawBody: Buffer.from(
        JSON.stringify(
          buildPrPayload({
            action: 'opened',
            pull_request: {
              number: 9,
              title: 'WIP',
              state: 'open',
              draft: true,
              base: { ref: 'main', sha: BASE_SHA },
              head: { ref: 'feat', sha: HEAD_SHA },
            },
          }),
        ),
      ),
      reviewDraftPrs: true,
    });
    expect(draftAllowed.kind).toBe('pull_request');

    const closedPr = parseAndValidateWebhookPayload({
      eventName: 'pull_request',
      deliveryId: 'd-closed',
      rawBody: Buffer.from(
        JSON.stringify(
          buildPrPayload({
            action: 'synchronize',
            pull_request: {
              number: 9,
              title: 'Closed',
              state: 'closed',
              draft: false,
              base: { ref: 'main', sha: BASE_SHA },
              head: { ref: 'feat', sha: HEAD_SHA },
            },
          }),
        ),
      ),
      reviewDraftPrs: false,
    }) as ParsedIgnoredWebhookEvent;
    expect(closedPr.kind).toBe('ignored');
    expect(closedPr.reason).toBe('pr_not_open');

    const unsupportedAction = parseAndValidateWebhookPayload({
      eventName: 'pull_request',
      deliveryId: 'd-labeled',
      rawBody: Buffer.from(JSON.stringify(buildPrPayload({ action: 'labeled' }))),
      reviewDraftPrs: false,
    }) as ParsedIgnoredWebhookEvent;
    expect(unsupportedAction.kind).toBe('ignored');
    expect(unsupportedAction.reason).toBe('unsupported_pr_action:labeled');
  });

  it('filters global push events at runtime to non-deleted branches and derives deterministic SHA-256 parentPushId', () => {
    const push1 = parseAndValidateWebhookPayload({
      eventName: 'push',
      deliveryId: 'deliv-push-1',
      rawBody: Buffer.from(
        JSON.stringify(
          buildPushPayload({
            repository: {
              id: 555666,
              name: 'widget',
              full_name: 'acme/widget',
              private: false,
              default_branch: 'main',
              owner: { name: 'acme', type: 'User' },
            },
          }),
        ),
      ),
      reviewDraftPrs: false,
    }) as ParsedBranchPushWebhookEvent;

    const push2 = parseAndValidateWebhookPayload({
      eventName: 'push',
      deliveryId: 'deliv-push-2-redelivered',
      rawBody: Buffer.from(JSON.stringify(buildPushPayload({ forced: true }))),
      reviewDraftPrs: false,
    }) as ParsedBranchPushWebhookEvent;

    expect(push1.kind).toBe('push');
    expect(push1.pushedBranch).toBe('main');
    expect(push1.parentPushId).toMatch(/^[a-f0-9]{64}$/);
    expect(push1.jobId).toBe(`pr_push_r555666_p${push1.parentPushId}`);
    expect(push1.parentPushId).toBe(push2.parentPushId);
    expect(push2.forced).toBe(true);

    const tagPush = parseAndValidateWebhookPayload({
      eventName: 'push',
      deliveryId: 'deliv-tag',
      rawBody: Buffer.from(JSON.stringify(buildPushPayload({ ref: 'refs/tags/v1.2.3' }))),
      reviewDraftPrs: false,
    }) as ParsedIgnoredWebhookEvent;
    expect(tagPush.kind).toBe('ignored');
    expect(tagPush.reason).toBe('non_branch_push');

    const deletedBranch = parseAndValidateWebhookPayload({
      eventName: 'push',
      deliveryId: 'deliv-del-1',
      rawBody: Buffer.from(JSON.stringify(buildPushPayload({ deleted: true }))),
      reviewDraftPrs: false,
    }) as ParsedIgnoredWebhookEvent;
    expect(deletedBranch.kind).toBe('ignored');
    expect(deletedBranch.reason).toBe('deleted_branch_push');

    const zeroAfterSha = parseAndValidateWebhookPayload({
      eventName: 'push',
      deliveryId: 'deliv-del-2',
      rawBody: Buffer.from(JSON.stringify(buildPushPayload({ after: ZERO_SHA }))),
      reviewDraftPrs: false,
    }) as ParsedIgnoredWebhookEvent;
    expect(zeroAfterSha.kind).toBe('ignored');
    expect(zeroAfterSha.reason).toBe('deleted_branch_push');
  });

  it('throws ValidationError on malformed JSON or missing required webhook fields', () => {
    expect(() =>
      parseAndValidateWebhookPayload({
        eventName: 'pull_request',
        deliveryId: 'd-bad-json',
        rawBody: Buffer.from('{bad json'),
        reviewDraftPrs: false,
      }),
    ).toThrow(ValidationError);

    expect(() =>
      parseAndValidateWebhookPayload({
        eventName: 'pull_request',
        deliveryId: 'd-bad-pr',
        rawBody: Buffer.from(JSON.stringify({ action: 'opened' })),
        reviewDraftPrs: false,
      }),
    ).toThrow(ValidationError);

    expect(() =>
      parseAndValidateWebhookPayload({
        eventName: 'push',
        deliveryId: 'd-bad-push',
        rawBody: Buffer.from(JSON.stringify({ ref: 'refs/heads/main', after: 'not-a-sha' })),
        reviewDraftPrs: false,
      }),
    ).toThrow(ValidationError);
  });
});
