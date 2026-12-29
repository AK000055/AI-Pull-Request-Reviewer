import { describe, expect, it } from 'vitest';
import {
  buildDualShaProvenanceMarker,
  buildReviewSummaryMarkdown,
  containsExactDualShaProvenanceMarker,
  formatInlineFindingCommentBody,
  MAX_GITHUB_REVIEW_BODY_CHARS,
  prioritizeFindingsForInline,
  type UnifiedReviewFinding,
} from '../../src/modules/reviews/summary-builder.js';

const BASE_SHA = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const HEAD_SHA = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

function makeFinding(overrides: Partial<UnifiedReviewFinding> = {}): UnifiedReviewFinding {
  return {
    fingerprint: overrides.fingerprint ?? 'fp-default',
    source: overrides.source ?? 'STATIC',
    ruleId: overrides.ruleId !== undefined ? overrides.ruleId : 'SEC002',
    filePath: overrides.filePath ?? 'src/app.ts',
    line: overrides.line ?? 10,
    endLine: overrides.endLine !== undefined ? overrides.endLine : 10,
    severity: overrides.severity ?? 'HIGH',
    category: overrides.category ?? 'SECURITY',
    title: overrides.title ?? 'Dynamic eval execution',
    description: overrides.description ?? 'Avoid executing dynamic strings with eval().',
    evidence: overrides.evidence ?? 'eval(userInput);',
    recommendation: overrides.recommendation ?? 'Use a safe parser or explicit allowlist.',
    confidence: overrides.confidence !== undefined ? overrides.confidence : 0.9,
    inlineEligible: overrides.inlineEligible ?? true,
  };
}

describe('summary-builder (Milestone 6)', () => {
  it('builds and strictly validates standalone dual-SHA HTML provenance markers', () => {
    const marker = buildDualShaProvenanceMarker({
      reviewRunId: 42,
      baseSha: BASE_SHA.toUpperCase(),
      headSha: HEAD_SHA.toUpperCase(),
    });
    expect(marker).toBe(`<!-- ai-pr-reviewer:run=42:base=${BASE_SHA}:head=${HEAD_SHA} -->`);

    expect(
      containsExactDualShaProvenanceMarker(`Review summary\n\n${marker}`, {
        reviewRunId: 42,
        baseSha: BASE_SHA,
        headSha: HEAD_SHA,
      }),
    ).toBe(true);

    // Reject substring embedding, altered run ID, wrong base/head SHA, and extra hex digits
    expect(
      containsExactDualShaProvenanceMarker(`Prefix ${marker} suffix`, {
        reviewRunId: 42,
        baseSha: BASE_SHA,
        headSha: HEAD_SHA,
      }),
    ).toBe(false);
    expect(
      containsExactDualShaProvenanceMarker(marker, {
        reviewRunId: 43,
        baseSha: BASE_SHA,
        headSha: HEAD_SHA,
      }),
    ).toBe(false);
    expect(
      containsExactDualShaProvenanceMarker(marker, {
        reviewRunId: 42,
        baseSha: 'c'.repeat(40),
        headSha: HEAD_SHA,
      }),
    ).toBe(false);
    expect(
      containsExactDualShaProvenanceMarker(marker, {
        reviewRunId: 42,
        baseSha: BASE_SHA,
        headSha: `${HEAD_SHA}0`,
      }),
    ).toBe(false);
  });

  it('prioritizes inline findings by severity with deterministic tie-breaking and preserves overflow', () => {
    const findings: UnifiedReviewFinding[] = [
      makeFinding({ fingerprint: 'low-1', severity: 'LOW', filePath: 'src/a.ts', line: 1 }),
      makeFinding({ fingerprint: 'crit-b', severity: 'CRITICAL', filePath: 'src/b.ts', line: 2 }),
      makeFinding({
        fingerprint: 'crit-a-ai',
        severity: 'CRITICAL',
        source: 'AI',
        ruleId: null,
        filePath: 'src/a.ts',
        line: 2,
      }),
      makeFinding({
        fingerprint: 'crit-a-static',
        severity: 'CRITICAL',
        source: 'STATIC',
        ruleId: 'SEC001',
        filePath: 'src/a.ts',
        line: 2,
      }),
      makeFinding({
        fingerprint: 'non-inline-crit',
        severity: 'CRITICAL',
        filePath: 'src/a.ts',
        line: 1,
        inlineEligible: false,
      }),
      makeFinding({ fingerprint: 'high-1', severity: 'HIGH', filePath: 'src/c.ts', line: 5 }),
    ];

    const result = prioritizeFindingsForInline(findings, 2);
    // Eligible sorted: crit-a-static, crit-a-ai, crit-b, high-1, low-1
    // Non-inline crit goes straight into overflow without consuming inline slots.
    expect(result.inlineFindings.map((f) => f.fingerprint)).toEqual(['crit-a-static', 'crit-a-ai']);
    expect(result.overflowFindings.map((f) => f.fingerprint)).toEqual([
      'non-inline-crit',
      'crit-b',
      'high-1',
      'low-1',
    ]);
  });

  it('includes all required coverage, limitation, AI status, skipped/deferred, overflow, and provenance disclosures', () => {
    const overflow = makeFinding({
      fingerprint: 'overflow-1',
      severity: 'MEDIUM',
      title: 'Overflow finding <script>alert(1)</script> @security-team',
      description: 'See https://evil.example/payload and javascript:alert(1)',
      evidence: 'const x = 1;\n```\nbreakout\n```',
      recommendation: 'Avoid unsafe code; check @admin and https://phishing.example',
    });

    const summary = buildReviewSummaryMarkdown({
      reviewRunId: 77,
      prTitle: 'Add feature <img src=x onerror=alert(1)> @here',
      baseBranch: 'main',
      headBranch: 'feat/review',
      baseSha: BASE_SHA,
      headSha: HEAD_SHA,
      filesDiscovered: 3050,
      filesReviewed: 20,
      skippedFiles: [
        { filePath: 'yarn.lock', reason: 'lockfile', patchBytes: 0 },
        { filePath: 'logo.png', reason: 'binary', patchBytes: 0 },
      ],
      deferredFiles: [
        { filePath: 'src/deferred.ts', reason: 'file_count_budget_exceeded', patchBytes: 120 },
      ],
      manifestTruncatedByGitHubLimit: true,
      isPartial: true,
      partialReasons: [
        'github_manifest_3000_limit',
        'files_analyzed_budget_exceeded',
        'ai_input_token_budget_exceeded',
      ],
      staticFindings: [
        makeFinding({ severity: 'CRITICAL', fingerprint: 's1' }),
        makeFinding({ severity: 'HIGH', fingerprint: 's2' }),
        makeFinding({ severity: 'MEDIUM', fingerprint: 's3' }),
        makeFinding({ severity: 'LOW', fingerprint: 's4' }),
      ],
      aiStatus: 'PROVIDER_UNAVAILABLE',
      aiModel: 'gemini-4-hydrogen',
      aiSummary: null,
      aiErrorCode: 'GEMINI_UNAVAILABLE',
      aiErrorMessage: 'Provider circuit open',
      inlineFindingsCount: 2,
      maxInlineCommentsPerReview: 2,
      overflowFindings: [overflow],
      summaryOnlyFallback: false,
    });

    // Core metadata & COMMENT-only disclosure
    expect(summary).toContain('`COMMENT` only');
    expect(summary).toContain(BASE_SHA);
    expect(summary).toContain(HEAD_SHA);
    expect(summary).toContain('feat/review');
    expect(summary).toContain('main');

    // Partial warning, counts, severity breakdown, inline cap
    expect(summary).toContain('Partial Coverage Warning');
    expect(summary).toContain('**Files discovered**: 3050');
    expect(summary).toContain('**Files reviewed**: 20');
    expect(summary).toContain('**Files skipped**: 2');
    expect(summary).toContain('**Files deferred**: 1');
    expect(summary).toContain('CRITICAL: 1 | HIGH: 1 | MEDIUM: 1 | LOW: 1');
    expect(summary).toContain(
      '**Inline comments**: 2 published / max 2 (overflow/non-inline in summary: showing 1 of 1, omitted: 0)',
    );
    expect(summary).toContain('3,000-file');
    expect(summary).toContain('MAX_FILES_ANALYZED');
    expect(summary).toContain('MAX_TOTAL_AI_INPUT_TOKENS');

    // Skipped & deferred file paths
    expect(summary).toContain('`src/deferred.ts` (deferred)');
    expect(summary).toContain('`yarn.lock` (skipped)');
    expect(summary).toContain('`logo.png` (skipped)');

    // AI status section
    expect(summary).toContain('### AI Analysis Status');
    expect(summary).toContain('gemini-4-hydrogen');
    expect(summary).toContain('AI provider unavailable');

    // Sanitization checks: raw HTML escaped, URLs neutralized, @mentions wrapped in code ticks
    expect(summary).not.toContain('<script>');
    expect(summary).not.toContain('<img src=x');
    expect(summary).toContain('&lt;script&gt;');
    expect(summary).toContain('[external-url-removed]');
    expect(summary).not.toContain('https://evil.example');
    expect(summary).not.toContain('javascript:alert(1)');
    expect(summary).toContain('`@security-team`');
    expect(summary).toContain('`@admin`');
    expect(summary).toContain('`@here`');

    // Dynamic code fence prevents breakout by embedded triple backticks
    expect(summary).toContain('````\n');

    // Exact standalone dual-SHA marker present
    expect(
      containsExactDualShaProvenanceMarker(summary, {
        reviewRunId: 77,
        baseSha: BASE_SHA,
        headSha: HEAD_SHA,
      }),
    ).toBe(true);
  });

  it('renders summary-only fallback disclosure cleanly and sanitizes inline comments', () => {
    const finding = makeFinding({
      title: 'Unsafe <svg onload=alert(1)>',
      description: 'Ping @owner at https://attacker.example',
      evidence: 'const s = "```";\neval(s);',
      recommendation: 'Remove eval().',
    });

    const summary = buildReviewSummaryMarkdown({
      reviewRunId: 9,
      prTitle: 'Summary fallback test',
      baseBranch: 'main',
      headBranch: 'topic',
      baseSha: BASE_SHA,
      headSha: HEAD_SHA,
      filesDiscovered: 1,
      filesReviewed: 1,
      skippedFiles: [],
      deferredFiles: [],
      manifestTruncatedByGitHubLimit: false,
      isPartial: false,
      partialReasons: [],
      staticFindings: [finding],
      aiStatus: 'DISABLED',
      aiModel: null,
      aiSummary: null,
      aiErrorCode: null,
      aiErrorMessage: null,
      inlineFindingsCount: 0,
      maxInlineCommentsPerReview: 10,
      overflowFindings: [finding],
      summaryOnlyFallback: true,
      summaryOnlyReason: 'HTTP 422 inline position rejected',
    });

    expect(summary).toContain('Summary-Only Publication');
    expect(summary).toContain('All 1 validated finding(s) are included in this summary.');
    expect(summary).toContain('### Validated Findings (Summary-Only Publication)');
    expect(summary).toContain('Disabled (`AI_REVIEW_ENABLED=false`)');

    const inlineBody = formatInlineFindingCommentBody(finding);
    expect(inlineBody).toContain('&lt;svg onload=alert(1)&gt;');
    expect(inlineBody).toContain('`@owner`');
    expect(inlineBody).toContain('[external-url-removed]');
    expect(inlineBody).toContain('````\n');
    expect(inlineBody).toContain('Static (SEC002)');
  });

  it('includes exactly 40 findings and more than 40 findings accurately when within GitHub body limit', () => {
    const fortyFindings = Array.from({ length: 40 }, (_, i) =>
      makeFinding({
        fingerprint: `fp-40-${String(i)}`,
        title: `Finding #${String(i + 1)}`,
        description: `Short description for finding ${String(i + 1)}.`,
        recommendation: 'Fix it.',
        evidence: `eval(x${String(i)});`,
        line: i + 1,
      }),
    );

    const summary40 = buildReviewSummaryMarkdown({
      reviewRunId: 40,
      prTitle: 'Forty findings PR',
      baseBranch: 'main',
      headBranch: 'forty',
      baseSha: BASE_SHA,
      headSha: HEAD_SHA,
      filesDiscovered: 1,
      filesReviewed: 1,
      skippedFiles: [],
      deferredFiles: [],
      manifestTruncatedByGitHubLimit: false,
      isPartial: false,
      partialReasons: [],
      staticFindings: fortyFindings,
      aiStatus: 'DISABLED',
      aiModel: null,
      aiSummary: null,
      aiErrorCode: null,
      aiErrorMessage: null,
      inlineFindingsCount: 0,
      maxInlineCommentsPerReview: 10,
      overflowFindings: fortyFindings,
      summaryOnlyFallback: true,
    });
    expect(summary40).toContain('All 40 validated finding(s) are included in this summary.');
    expect(summary40).toContain('showing 40 of 40, omitted: 0');
    expect(summary40).toContain('Finding #40');

    const fiftyFindings = Array.from({ length: 50 }, (_, i) =>
      makeFinding({
        fingerprint: `fp-50-${String(i)}`,
        title: `OverflowItem #${String(i + 1)}`,
        description: `Compact description ${String(i + 1)}.`,
        recommendation: 'Fix promptly.',
        evidence: `eval(y${String(i)});`,
        line: i + 1,
      }),
    );
    const summary50 = buildReviewSummaryMarkdown({
      reviewRunId: 50,
      prTitle: 'Fifty findings PR',
      baseBranch: 'main',
      headBranch: 'fifty',
      baseSha: BASE_SHA,
      headSha: HEAD_SHA,
      filesDiscovered: 1,
      filesReviewed: 1,
      skippedFiles: [],
      deferredFiles: [],
      manifestTruncatedByGitHubLimit: false,
      isPartial: false,
      partialReasons: [],
      staticFindings: fiftyFindings,
      aiStatus: 'DISABLED',
      aiModel: null,
      aiSummary: null,
      aiErrorCode: null,
      aiErrorMessage: null,
      inlineFindingsCount: 5,
      maxInlineCommentsPerReview: 5,
      overflowFindings: fiftyFindings,
      summaryOnlyFallback: false,
    });
    expect(summary50).toContain('**Total validated findings**: 55');
    expect(summary50).toContain('showing 50 of 50, omitted: 0');
    expect(summary50).toContain('OverflowItem #50');
    expect(summary50.length).toBeLessThanOrEqual(MAX_GITHUB_REVIEW_BODY_CHARS);
  });

  it('truncates oversized summaries accurately reporting displayed, total, omitted, MySQL persistence, CRITICAL/HIGH priority, and marker', () => {
    const manyFindings = [
      makeFinding({
        fingerprint: 'crit-must-show',
        severity: 'CRITICAL',
        title: 'Critical vulnerability first',
        description: 'D'.repeat(2500),
        recommendation: 'R'.repeat(2000),
        evidence: 'E'.repeat(1000),
      }),
      ...Array.from({ length: 39 }, (_, i) =>
        makeFinding({
          fingerprint: `huge-${String(i)}`,
          severity: i < 5 ? 'HIGH' : 'LOW',
          title: `Large item ${String(i + 1)}`,
          description: 'D'.repeat(2500),
          recommendation: 'R'.repeat(2000),
          evidence: 'E'.repeat(1000),
        }),
      ),
    ];

    const summary = buildReviewSummaryMarkdown({
      reviewRunId: 123,
      prTitle: 'Huge PR',
      baseBranch: 'main',
      headBranch: 'big',
      baseSha: BASE_SHA,
      headSha: HEAD_SHA,
      filesDiscovered: 100,
      filesReviewed: 40,
      skippedFiles: [],
      deferredFiles: [],
      manifestTruncatedByGitHubLimit: false,
      isPartial: true,
      partialReasons: ['files_analyzed_budget_exceeded'],
      staticFindings: manyFindings,
      aiStatus: 'SUCCESS',
      aiModel: 'gemini-4-hydrogen',
      aiSummary: 'S'.repeat(2000),
      aiErrorCode: null,
      aiErrorMessage: null,
      inlineFindingsCount: 0,
      maxInlineCommentsPerReview: 10,
      overflowFindings: manyFindings,
      summaryOnlyFallback: true,
    });

    expect(summary.length).toBeLessThanOrEqual(MAX_GITHUB_REVIEW_BODY_CHARS);
    expect(summary).toContain('Critical vulnerability first');
    expect(summary).not.toContain('All 40 validated finding(s) are included');
    expect(summary).toContain('remains persisted in MySQL');
    const countMatch =
      /Showing (\d+) of 40 validated finding\(s\) in this summary; (\d+) finding\(s\) omitted/.exec(
        summary,
      );
    expect(countMatch).not.toBeNull();
    const displayed = Number(countMatch?.[1]);
    const omitted = Number(countMatch?.[2]);
    expect(displayed).toBeGreaterThan(0);
    expect(displayed + omitted).toBe(40);
    expect(
      containsExactDualShaProvenanceMarker(summary, {
        reviewRunId: 123,
        baseSha: BASE_SHA,
        headSha: HEAD_SHA,
      }),
    ).toBe(true);
  });

  it('handles Unicode-heavy multibyte summaries (emoji, CJK, Cyrillic, accents) exceeding TEXT 65,535 bytes while staying within GitHub and MEDIUMTEXT limits', () => {
    const MYSQL_TEXT_MAX_BYTES = 65_535;
    const MYSQL_MEDIUMTEXT_MAX_BYTES = 16_777_215;

    // Combine 4-byte emoji, 3-byte CJK, 2-byte Cyrillic/Latin accented text so UTF-8 bytes exceed TEXT (65,535)
    // while total UTF-16 length remains within MAX_GITHUB_REVIEW_BODY_CHARS (60,000).
    const unicodeDesc =
      '🚨🔒安全漏洞审查与修复建议 — Проверка безопасности — vérifier sécurité '.repeat(12);
    const unicodeRec = '🛡️ 请使用参数化查询并移除动态执行 — Réparer imméd. '.repeat(10);
    const unicodeEvidence = 'const msg = "日本語テスト_🚀_éàü"; // комментарий';

    const findings = Array.from({ length: 60 }, (_, i) =>
      makeFinding({
        fingerprint: `unicode-${String(i)}`,
        severity: i === 0 ? 'CRITICAL' : i < 10 ? 'HIGH' : 'MEDIUM',
        title: `⚠️ Unicode finding #${String(i + 1)} 安全警告`,
        description: unicodeDesc,
        recommendation: unicodeRec,
        evidence: unicodeEvidence,
        line: i + 1,
      }),
    );

    const summary = buildReviewSummaryMarkdown({
      reviewRunId: 456,
      prTitle: '🌍 国际化安全修复 PR — Déploiement',
      baseBranch: 'main',
      headBranch: 'feat/i18n-security',
      baseSha: BASE_SHA,
      headSha: HEAD_SHA,
      filesDiscovered: 60,
      filesReviewed: 60,
      skippedFiles: [],
      deferredFiles: [],
      manifestTruncatedByGitHubLimit: false,
      isPartial: false,
      partialReasons: [],
      staticFindings: findings,
      aiStatus: 'SUCCESS',
      aiModel: 'gemini-4-hydrogen',
      aiSummary: '🤖 检测到多个多字节安全与可靠性问题。Résumé validé.',
      aiErrorCode: null,
      aiErrorMessage: null,
      inlineFindingsCount: 0,
      maxInlineCommentsPerReview: 10,
      overflowFindings: findings,
      summaryOnlyFallback: true,
    });

    const utf8Bytes = Buffer.byteLength(summary, 'utf8');
    // Test B: within GitHub character limit
    expect(summary.length).toBeLessThanOrEqual(MAX_GITHUB_REVIEW_BODY_CHARS);
    // Test C: exceeds old MySQL TEXT limit (65,535 bytes) yet safely below MEDIUMTEXT (16,777,215 bytes)
    expect(utf8Bytes).toBeGreaterThan(MYSQL_TEXT_MAX_BYTES);
    expect(utf8Bytes).toBeLessThan(MYSQL_MEDIUMTEXT_MAX_BYTES);
    // Test A: Unicode content survives without mojibake
    expect(summary).toContain('🚨🔒安全漏洞审查与修复建议');
    expect(summary).toContain('Проверка безопасности');
    expect(summary).toContain('vérifier sécurité');
    expect(summary).toContain('日本語テスト_🚀_éàü');
    // Test D: dual-SHA provenance marker preserved intact at end
    expect(
      containsExactDualShaProvenanceMarker(summary, {
        reviewRunId: 456,
        baseSha: BASE_SHA,
        headSha: HEAD_SHA,
      }),
    ).toBe(true);
    // Test E: finding counts remain accurate for Unicode-heavy truncated summary
    const renderedFindingCount = (
      summary.match(/^- \*\*\[(?:CRITICAL|HIGH|MEDIUM|LOW)\] ⚠️ Unicode finding #/gm) ?? []
    ).length;
    const countMatch =
      /Showing (\d+) of 60 validated finding\(s\) in this summary; (\d+) finding\(s\) omitted/.exec(
        summary,
      );
    expect(countMatch).not.toBeNull();
    const displayed = Number(countMatch?.[1]);
    const omitted = Number(countMatch?.[2]);
    expect(displayed).toBe(renderedFindingCount);
    expect(displayed).toBeGreaterThan(0);
    expect(omitted).toBeGreaterThan(0);
    expect(displayed + omitted).toBe(60);
    expect(summary).toContain('remains persisted in MySQL');
  });
});
