import { describe, expect, it } from 'vitest';
import {
  assertValidBullMqJobId,
  buildBranchPushContinueJobId,
  buildBranchPushContinueOutboxIdempotencyKey,
  buildBranchPushJobId,
  buildBranchPushOutboxIdempotencyKey,
  buildChildPrReviewOutboxIdempotencyKey,
  buildLogicalBranchPushId,
  buildPrReviewJobId,
} from '../../src/queue/review-queue.js';
import {
  bigIntToDecimalString,
  parseBigIntFromDecimalString,
  sanitizeBigIntsForJson,
} from '../../src/utils/bigint.js';
import { ValidationError } from '../../src/utils/errors.js';

describe('BullMQ colon-free jobId builders', () => {
  const baseSha = '1111111111111111111111111111111111111111';
  const headSha = '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b';

  it('builds deterministic 4-part PR_REVIEW jobId containing repo, PR, base SHA, and head SHA without colons', () => {
    const jobId = buildPrReviewJobId({
      githubRepoId: '987654321098',
      prNumber: 42,
      expectedBaseSha: baseSha,
      expectedHeadSha: headSha,
    });

    expect(jobId).toBe(`pr_review_r987654321098_p42_b${baseSha}_h${headSha}`);
    expect(jobId).not.toContain(':');
    expect(/^\d+$/.test(jobId)).toBe(false);
  });

  it('builds deterministic SHA-256 logical branch-push identities independent of deliveryId', () => {
    const beforeSha = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const otherBeforeSha = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

    const logicalIdA = buildLogicalBranchPushId({
      githubRepoId: '987654321098',
      pushedBranch: 'main',
      beforeSha,
      afterSha: headSha,
    });
    const logicalIdUppercase = buildLogicalBranchPushId({
      githubRepoId: '987654321098',
      pushedBranch: 'main',
      beforeSha: beforeSha.toUpperCase(),
      afterSha: headSha.toUpperCase(),
    });
    const logicalIdDifferentBefore = buildLogicalBranchPushId({
      githubRepoId: '987654321098',
      pushedBranch: 'main',
      beforeSha: otherBeforeSha,
      afterSha: headSha,
    });

    expect(logicalIdA).toMatch(/^[a-f0-9]{64}$/);
    expect(logicalIdA).toBe(logicalIdUppercase);
    expect(logicalIdA).not.toBe(logicalIdDifferentBefore);

    const pushJobId = buildBranchPushJobId({
      githubRepoId: '987654321098',
      pushedBranch: 'main',
      beforeSha,
      afterSha: headSha,
    });
    expect(pushJobId).toBe(`pr_push_r987654321098_p${logicalIdA}`);
    expect(pushJobId).not.toContain(':');

    const rootOutboxKey1 = buildBranchPushOutboxIdempotencyKey(logicalIdA);
    const rootOutboxKey2 = buildBranchPushOutboxIdempotencyKey(logicalIdUppercase);
    expect(rootOutboxKey1).toBe(rootOutboxKey2);

    const childKey1 = buildChildPrReviewOutboxIdempotencyKey({
      parentPushId: logicalIdA,
      githubRepoId: '987654321098',
      prNumber: 42,
      expectedBaseSha: baseSha,
      expectedHeadSha: headSha,
    });
    const childKey2 = buildChildPrReviewOutboxIdempotencyKey({
      parentPushId: logicalIdUppercase,
      githubRepoId: '987654321098',
      prNumber: 42,
      expectedBaseSha: baseSha.toUpperCase(),
      expectedHeadSha: headSha,
    });
    expect(childKey1).toBe(childKey2);
    expect(childKey1).toMatch(/^[a-f0-9]{64}$/);
  });

  it('builds deterministic colon-free BRANCH_PUSH_CONTINUE jobIds and outbox keys for initial & reconciliation passes', () => {
    const parentPushId = 'c'.repeat(64);

    const initialContId = buildBranchPushContinueJobId({
      githubRepoId: '987654321098',
      parentPushId,
      reconciliationPass: 0,
      nextPage: 3,
    });
    const reconPass1Page1Id = buildBranchPushContinueJobId({
      githubRepoId: '987654321098',
      parentPushId,
      reconciliationPass: 1,
      nextPage: 1,
    });
    const reconPass2Page1Id = buildBranchPushContinueJobId({
      githubRepoId: '987654321098',
      parentPushId,
      reconciliationPass: 2,
      nextPage: 1,
    });

    expect(initialContId.startsWith('pr_push_cont_r987654321098_')).toBe(true);
    expect(initialContId).toContain('_ps0_pg3');
    expect(initialContId).not.toContain(':');
    expect(reconPass1Page1Id).toContain('_ps1_pg1');
    expect(reconPass2Page1Id).toContain('_ps2_pg1');
    expect(reconPass1Page1Id).not.toBe(reconPass2Page1Id);

    const outboxPass1Key = buildBranchPushContinueOutboxIdempotencyKey({
      parentPushId,
      reconciliationPass: 1,
      nextPage: 1,
    });
    const outboxPass2Key = buildBranchPushContinueOutboxIdempotencyKey({
      parentPushId,
      reconciliationPass: 2,
      nextPage: 1,
    });
    expect(outboxPass1Key).not.toBe(outboxPass2Key);

    expect(() =>
      buildBranchPushContinueJobId({
        githubRepoId: '987654321098',
        parentPushId,
        reconciliationPass: 0,
        nextPage: 1,
      }),
    ).toThrow(ValidationError);

    // Optional recovery sequence generates distinct, valid, colon-free IDs & outbox keys
    const seqId = buildBranchPushContinueJobId({
      githubRepoId: '987654321098',
      parentPushId,
      reconciliationPass: 2,
      nextPage: 2,
      sequence: 5,
    });
    expect(seqId).toContain('_ps2_pg2_sq5');
    expect(seqId).not.toContain(':');

    const seqKey = buildBranchPushContinueOutboxIdempotencyKey({
      parentPushId,
      reconciliationPass: 2,
      nextPage: 2,
      sequence: 5,
    });
    const baseKey = buildBranchPushContinueOutboxIdempotencyKey({
      parentPushId,
      reconciliationPass: 2,
      nextPage: 2,
    });
    expect(seqKey).not.toBe(baseKey);
  });

  it('rejects colons, purely numeric IDs, and invalid characters', () => {
    expect(() => assertValidBullMqJobId('pr-review:1:2:3')).toThrow(ValidationError);
    expect(() => assertValidBullMqJobId('1234567890')).toThrow(ValidationError);
    expect(() => assertValidBullMqJobId('')).toThrow(ValidationError);
    expect(() => assertValidBullMqJobId('bad job id!')).toThrow(ValidationError);
  });
});

describe('BigInt serialization utilities', () => {
  it('converts 64-bit GitHub BigInts to and from decimal strings safely', () => {
    const hugeId = 9007199254740993123n;
    const serialized = bigIntToDecimalString(hugeId);

    expect(serialized).toBe('9007199254740993123');
    expect(parseBigIntFromDecimalString(serialized, 'githubRepoId')).toBe(hugeId);
  });

  it('rejects invalid non-decimal BigInt strings', () => {
    expect(() => parseBigIntFromDecimalString('-42')).toThrow(ValidationError);
    expect(() => parseBigIntFromDecimalString('0x123')).toThrow(ValidationError);
    expect(() => parseBigIntFromDecimalString('123abc')).toThrow(ValidationError);
  });

  it('sanitizes nested BigInt values so JSON.stringify never throws', () => {
    const payload = {
      installationId: 9007199254740993999n,
      nested: [{ commentId: 42n }],
      createdAt: new Date('2026-12-04T00:00:00.000Z'),
    };

    const safe = sanitizeBigIntsForJson(payload);
    expect(JSON.stringify(safe)).toBe(
      '{"installationId":"9007199254740993999","nested":[{"commentId":"42"}],"createdAt":"2026-12-04T00:00:00.000Z"}',
    );
  });
});
