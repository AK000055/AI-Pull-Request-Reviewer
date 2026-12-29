# Milestone 7 — Adversarial Security Audit

**Project**: AI-Powered GitHub Pull Request Code Reviewer
**Date**: 2026-12-27
**Auditor Role**: Principal Application Security Architect / Red-Team Engineer (in-repo audit)
**Environment Observed**: Node.js `v26.7.0`, npm `11.19.0`; Docker, MySQL 8, and Redis 7 **not installed / not listening** on `127.0.0.1:3306` or `127.0.0.1:6379`; no `.env`, `GITHUB_APP_ID`, `GEMINI_API_KEY`, or `RUN_GEMINI_SMOKE_TEST` present.

---

## 1. Threat Model & Trust Boundaries

| Boundary                                                   | Untrusted Input                                                                 | Authoritative Control                                                                                                                                                                                                                                                                                                      |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Internet → `POST /webhooks/github`                         | Raw HTTP bytes, headers, payloads, compression                                  | `assertIdentityContentEncoding`, `assertStrictJsonContentType`, `WebhookInflightBudget`, `express.raw({ inflate: false })`, `crypto.timingSafeEqual` HMAC-SHA256 before `JSON.parse`                                                                                                                                       |
| API → MySQL Outbox                                         | Verified GitHub webhook events                                                  | Single-TX `webhook_deliveries` + `review_outbox` (+ `branch_push_checkpoints`), `idempotencyKey` uniqueness, `MAX_OUTBOX_PENDING` backpressure (`503` when DB/capacity fails)                                                                                                                                              |
| Worker → MySQL (`review_runs` / `branch_push_checkpoints`) | Queued job payloads, concurrent workers, skewed host clocks                     | Zod payload validation, cross-installation DB owner check (`M7-001`), MySQL `UTC_TIMESTAMP(3)` authoritative leases, monotonic `leaseVersion` fencing                                                                                                                                                                      |
| Worker → Untrusted PR Source / Metadata                    | PR titles, descriptions, branch names, file paths, diffs, source code, comments | Syntax-only `ts.createSourceFile` / `ts.createScanner` (zero PR execution, zero `ts.createProgram`, zero `tsconfig.json`, zero `child_process`), `normalizeRepoRelativePath` (`M7-002`)                                                                                                                                    |
| Worker → Gemini Interactions API                           | Bounded redacted PR payload                                                     | Fail-closed `authorizeAiReview` (`AI_REVIEW_ENABLED`, `AI_AUTHORIZED_INSTALLATIONS`, `AI_ALLOW_PRIVATE_REPOS`, `GEMINI_BILLING_TIER=paid`), whole-buffer PEM-aware redaction failing closed (`safe: false`), `<untrusted_pr_data>` isolation (`M7-003`), `store: false`, zero tools/grounding                              |
| Gemini Output → GitHub PR Review                           | Untrusted LLM JSON prose, code snippets, line numbers                           | `__proto__`/`constructor`/`prototype` reviver stripping, `.strict()` Zod schema, `finding-validator.ts` + deleted-vs-added `diff-syntax-provenance.ts`, `markdown-sanitizer.ts`, dynamic code fences, hardcoded `event: 'COMMENT'`, strict `createReview` response validation, 4-factor `pulls.listReviews` reconciliation |

---

## 2. Audit Coverage Across All 8 Security Domains

1. **GitHub Webhook Security**: Verified raw wire bytes captured before `express.json()`; `gzip`/compressed encodings rejected (`415`); non-`application/json` rejected (`415`); HMAC verified via `timingSafeEqual` before metadata/JSON parsing (`401`); duplicate deliveries and logical push coalescing persisted terminally as `DEDUPLICATED`; malformed JSON rejected before durable persistence.
2. **Authentication & Authorization**: App JWT signed locally from validated PEM (`createPrivateKey`), short-lived installation token refresh (`<60s`), `GITHUB_APP_ID` strictly decimal, least-privilege permissions (`Metadata: Read`, `Contents: Read`, `Pull requests: Read & Write`), empty `AI_AUTHORIZED_INSTALLATIONS` denies all, `repository.isPrivate || payload.isPrivate` prevents visibility downgrade, **cross-installation job binding gap identified & fixed (`M7-001`)**.
3. **Prompt-Injection Resistance**: Fixed `system_instruction` strictly separated from `<untrusted_pr_data>`; zero tools, browsing, shell, or grounding configured in `@google/genai` `interactions.create`; **invisible/BIDI-split closing tag bypass identified & fixed (`M7-003`)**.
4. **Secret-Redaction Security**: Whole-buffer PEM-aware redaction across all AI fields (`title`, `description`, `baseBranch`, `headBranch`, `filePath`, `patch`, `contextContent`, `hunk.header`, `hunk.lines`, `validRightSideLines`, `staticFindings.title`, `staticFindings.evidence`); confirmed triple-slash PEM + short fragment redacts cleanly to `/// [REDACTED_PRIVATE_KEY]`, and unterminated ambiguous prose beyond lookahead fails closed (`AI_SECRET_REDACTION_UNSAFE`, zero provider calls).
5. **Diff-Provenance Security**: Deleted-vs-added exact bounded LCS (`exact_dp` + bidirectional exact Myers with shared operation counter) guards AI findings against unchanged/reordered/ambiguous attributions; repeated-token adversarial case verified bounded with zero introduced tokens on reordered lines. Documented known asymmetry vs. Tier-1 static `RIGHT`-side token filtering (`M7-005`).
6. **Path & File-Processing Security**: Zero host filesystem reads derived from PR paths; lexical validation rejects `..`, `.`, null bytes, control chars, leading `/` or `\`, Windows drives, UNC, `%2e`; **overlong (`>512`), BIDI/zero-width spoofed, and `%2f`/`%5c` paths identified & fixed (`M7-002`)**.
7. **Distributed Systems & Database Security**: No network calls inside MySQL transactions; `review_runs` and `branch_push_checkpoints` use MySQL `UTC_TIMESTAMP(3)` + monotonic `leaseVersion` fencing on every worker mutation; `PUBLICATION_RETRYABLE` cleanly separated from `PUBLICATION_UNCERTAIN`; crashed `PROCESSING` takeovers with `publishAttemptedAt` reconcile first; `summaryMarkdown` widened to `MEDIUMTEXT` (`M6.1.1`). Live MySQL/Redis concurrency tests **NOT RUN** due to unavailable Docker/MySQL/Redis.
8. **GitHub Publisher Security**: Hardcoded `event: 'COMMENT'`; zero code paths call approve/request-changes/merge/push/file-write APIs; `commit_id === expectedHeadSha`, `side: 'RIGHT'`, App JWT `GET /app` bot login caching; strict `createReview` response validation (`id`, `state === 'COMMENTED'`, `commit_id === expectedHeadSha`); 4-factor reconciliation rejects spoofed non-bot users, wrong logins, wrong SHAs, wrong markers, and non-`COMMENTED` states; HTTP `422` summary-only fallback persisted prior to retry.

---

## 3. Security Findings Summary

| ID       | Severity   | Status                     | Component                                          | Summary                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| -------- | ---------- | -------------------------- | -------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `M7-001` | **HIGH**   | **FIXED & VERIFIED**       | `review-orchestrator.ts`, `branch-push.handler.ts` | Missing cross-installation ownership verification allowing a stale/forged job payload with `installationId = B` to operate on a repository owned by `installationId = A`.                                                                                                                                                                                                                                                                                             |
| `M7-002` | **MEDIUM** | **FIXED & VERIFIED**       | `src/utils/path-safety.ts`                         | Missing `MAX_REPO_PATH_LENGTH = 512` cap, Unicode BIDI/zero-width spoofing rejection, and `%2f`/`%5c` encoded-slash rejection in `normalizeRepoRelativePath()`.                                                                                                                                                                                                                                                                                                       |
| `M7-003` | **MEDIUM** | **FIXED & VERIFIED**       | `src/modules/llm/prompt-builder.ts`                | `sanitizeDelimiterCollisions()` did not strip invisible zero-width/BIDI characters prior to matching `<untrusted_pr_data>` / `<system_instruction>` tags.                                                                                                                                                                                                                                                                                                             |
| `M7-004` | **MEDIUM** | **OPEN (CONFIG / OPS)**    | `src/config/env.ts`, `docker-compose.yml`          | `loadEnvConfig()` allows `redis://` (non-TLS) and dev-style MySQL URLs when `NODE_ENV=production`; `docker-compose.yml` has dev-only unauthenticated Redis/default MySQL credentials. Not changed silently per policy; documented required prod settings.                                                                                                                                                                                                             |
| `M7-005` | **MEDIUM** | **ACCEPTED ARCH GAP**      | `src/modules/analysis/diff-finding-filter.ts`      | Tier-1 static analysis uses `RIGHT`-side non-trivia token intersection (M4.1.1 contract) rather than AI validation's deleted-vs-added `diff-syntax-provenance.ts`; reordered pre-existing `eval()` lines remain flagged by static analysis (AI rejects them).                                                                                                                                                                                                         |
| `M7-006` | **LOW**    | **OPEN (ENV / HARDENING)** | Environment & HTTP API                             | (a) Docker/MySQL 8/Redis 7 unavailable locally — live infra checks `NOT RUN`; (b) no `Dockerfile`; (c) no live GitHub App or Gemini API key; (d) small mocked evaluation corpus insufficient for statistical accuracy claims; (e) JSON-only API lacks `X-Content-Type-Options: nosniff` / `Cache-Control: no-store` / `Referrer-Policy: no-referrer` headers; (f) `error-sanitizer.ts` uses regex PEM/secret redaction rather than `redactStructuredSecretsSafely()`. |

---

## 4. Detailed Remediated Findings

### `M7-001` — Cross-Installation Repository Ownership Binding (HIGH)

- **Affected**: `src/modules/reviews/review-orchestrator.ts`, `src/modules/reviews/branch-push.handler.ts`
- **Root cause**: `ReviewOrchestrator` fetched `repository` with `select: { id, isPrivate }` without checking `installation.installationId === BigInt(payload.installationId)`. `BranchPushHandler` loaded `checkpoint` without verifying `checkpoint.installationId === BigInt(payload.installationId)`.
- **Reproduction**: Seed repository `githubRepoId=500` owned by installation `111n` (`isPrivate: true`), submit `PR_REVIEW` or `BRANCH_PUSH` payload claiming `installationId: '222'`.
- **Security impact**: A stale or forged cross-tenant job could evaluate `AI_AUTHORIZED_INSTALLATIONS` against installation `222` instead of owner `111` or invoke GitHub APIs under the wrong installation identity.
- **Remediation**: `ReviewOrchestrator` now selects `installation: { select: { installationId: true } }` and throws `NonRetryableError(..., 'INSTALLATION_REPO_MISMATCH', 403)` on mismatch prior to claiming any lease. `BranchPushHandler` checks `preRead.installationId !== BigInt(payload.installationId)` and throws `NonRetryableError(..., 'INSTALLATION_REPO_MISMATCH', 403)` prior to claiming any checkpoint lease.
- **Regression test**: `tests/security/milestone7-adversarial.test.ts` (`M7-001`), verified passing (0 leases claimed, 0 GitHub/AI calls).

### `M7-002` — Path Length, BIDI Spoofing & Encoded-Slash Validation (MEDIUM)

- **Affected**: `src/utils/path-safety.ts`
- **Root cause**: `normalizeRepoRelativePath()` lacked a 512-character limit (matching `review_findings.filePath VARCHAR(512)`), invisible BIDI/zero-width filtering, and `%2f`/`%5c` rejection.
- **Security impact**: Potential visual filename spoofing (Trojan Source RLO) and silent DB truncation collisions on paths `> 512` chars.
- **Remediation**: Added `MAX_REPO_PATH_LENGTH = 512`, `UNICODE_SPOOF_CHARS_REGEX`, and expanded `ENCODED_TRAVERSAL_REGEX` to `/%2e|%2f|%5c/i`.
- **Regression test**: `tests/security/milestone7-adversarial.test.ts` (`M7-002`), verified passing.

### `M7-003` — Invisible/BIDI Prompt-Boundary Split Hardening (MEDIUM)

- **Affected**: `src/modules/llm/prompt-builder.ts`
- **Root cause**: `sanitizeDelimiterCollisions()` escaped literal `<untrusted_pr_data>` and `<system_instruction>` tags without first stripping zero-width/BIDI characters (`\u200B-\u200F`, `\u202A-\u202E`, `\u2066-\u2069`, `\uFEFF`).
- **Security impact**: Crafted comments, titles, or paths could embed invisible formatting/override characters or split closing boundary tags.
- **Remediation**: Stripped `UNICODE_INVISIBLE_OR_BIDI_REGEX` inside `sanitizeDelimiterCollisions()` prior to tag escaping.
- **Regression test**: `tests/security/milestone7-adversarial.test.ts` (`M7-003`), verified passing.

---

## 5. Resource-Exhaustion & Bounded Execution Measurements

Measured in automated Vitest execution (`tests/security/milestone7-adversarial.test.ts`, `tests/unit/diff-syntax-provenance.test.ts`, `tests/unit/summary-builder.test.ts`):

| Scenario                                           | Configured Limit                                                                  | Observed Result                                                                        |
| -------------------------------------------------- | --------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| Webhook body > 25 MiB                              | `MAX_WEBHOOK_BODY_BYTES = 26,214,400`                                             | Rejected with `413` before buffering                                                   |
| Webhook aggregate in-flight memory                 | `MAX_WEBHOOK_INFLIGHT_BYTES` (test: 30 MB)                                        | Second 15 MB request rejected (`memory_budget_exceeded`) before buffering              |
| Hostile 100,000-char PR description                | `maxDescriptionChars = 4,000`                                                     | `userPrompt.length < 6,000`                                                            |
| Deeply nested JSON (600 levels)                    | V8 `JSON.parse` + Zod `.strict()`                                                 | Controlled `{ ok: false }` failure, zero crash                                         |
| Prototype pollution JSON keys                      | `FORBIDDEN_JSON_KEYS` reviver                                                     | `__proto__` / `constructor` / `prototype` stripped                                     |
| 3,000-file changed manifest                        | `MAX_FILES_ANALYZED = 50`                                                         | Capped at 50 files, `isPartial: true`, `github_manifest_3000_limit` disclosed (`< 5s`) |
| Adversarial repeated/reordered 102 KB / 2 MB diffs | `DEFAULT_MAX_LCS_OPERATIONS = 1,500,000`, `DEFAULT_MAX_MYERS_EDIT_DISTANCE = 256` | `diff-syntax-provenance.test.ts` Case G completed in `5,763 ms`                        |
| Oversized 60-finding multibyte Unicode summary     | `MAX_GITHUB_REVIEW_BODY_CHARS = 60,000`                                           | `summary.length <= 60,000`, `> 65,535` UTF-8 bytes, exact counts & marker preserved    |

---

## 6. Verification Evidence (Sequential Execution, Exit Codes `0`)

- `npm run prisma:validate`: exit `0`
- `npm run build` (`prisma generate` + `tsc -p tsconfig.build.json`): exit `0`
- `npm run typecheck`: exit `0`
- `npm run lint`: exit `0` (0 errors, 0 warnings)
- `npm run format:check`: exit `0`
- `npm test`: exit `0` — `44 passed (44)` test files, `295 passed (295)` tests, `9.29s`
- `npm run eval:static`: exit `0` — `26` cases, `TP=21, FP=0, FN=0, precision=1, recall=1, highCriticalPrecision=1, diffLocationAccuracy=1, duplicateCount=0, actionabilityRate=1, latencyMs=72.09`
- `npm run eval:ai`: exit `0` — mocked validation + labelled AI-only (`3` cases, `TP=3, FP=0, FN=0, latencyMs=9.92`)
- `npm run test:eval`: exit `0` — `allGatesPassed: true` (`staticOnly: 67.33ms`, `aiOnlyMocked: 6.79ms`, `combinedStaticAndAiMocked: 11.99ms`)
- `npm audit --omit=dev --json` (read-only): exit `1` — `4` **high** advisories (`0` critical), all rooted in CLI/config dependency `prisma@6.19.3` → `@prisma/config` → `deepmerge-ts` (`GHSA-ggr8-5vv4-36mx`, stack exhaustion on recursive merge) and `effect` (`GHSA-7589-6fvf-x4pw`, ReDoS in `Schema.TemplateLiteral`). Fix requires major upgrade to `prisma@8.0.1` — **not applied automatically** to preserve pinned `6.19.3` compatibility. Track for controlled Prisma upgrade during staging.
- **NOT RUN (no live infra/credentials)**: Docker Compose, live MySQL 8 migration/upgrade/`utf8mb4` emoji round-trip/concurrency, live Redis 7/BullMQ restart & delay tests, live GitHub App read/write integration, live Gemini smoke test (`tests/smoke/gemini-model.smoke.ts`).

---

## 7. Milestone 7.1 — Production Security Hardening & Dependency Remediation (2026-12-27)

### 7.1 Updated Findings Matrix

| Blocker            | Previous Status   | Milestone 7.1 Status            | Summary of Remediation                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ------------------ | ----------------- | ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **B1** (`M7-004`)  | OPEN (MEDIUM)     | **FIXED & VERIFIED**            | Mandatory `rediss://`, password auth, non-loopback host, non-placeholder secret, and `rejectUnauthorized: true` enforced in production via `src/utils/redis-url.ts`, `src/config/env.ts`, and `src/queue/redis.ts` across all API & Worker Redis consumers (`api-health`, `api-queue`, `worker-queue`, `worker-blocking`, BullMQ, AI health store, installation limiter). Rejects `REDIS_TLS_REJECT_UNAUTHORIZED=false`, `NODE_TLS_REJECT_UNAUTHORIZED=0`, insecure TLS query overrides, and programmatic `tls: { rejectUnauthorized: false }` without exposing credentials. Dev/test `redis://localhost` remains supported.                                                                                                                                                               |
| **B2** (`M7-006e`) | OPEN (LOW)        | **FIXED & VERIFIED**            | Added `src/api/middleware/security-headers.middleware.ts` applied before all routes and error handlers (`app.set('trust proxy', false)`). Sets `X-Content-Type-Options: nosniff`, `Cache-Control: no-store`, `Referrer-Policy: no-referrer`, `X-Frame-Options: DENY`, and `Permissions-Policy`. Omits `Content-Security-Policy` (JSON-only API). `Strict-Transport-Security` must be terminated at the TLS reverse proxy / ingress boundary.                                                                                                                                                                                                                                                                                                                                               |
| **B3** (`M7-006f`) | OPEN (LOW)        | **FIXED & VERIFIED**            | Rewrote `src/utils/error-sanitizer.ts` around `redactStructuredSecretsSafely()` (`src/utils/secret-patterns.ts`), normalizing invisible/BIDI chars + `NFKC`, handling multiline/comment-framed/split PEMs, stack frames (`buildSanitizedStack`), nested `cause` chains (depth 4, circular-safe, throwing-getter safe), URLs with `@` passwords, shorter GitHub token fragments, and oversized errors (failing closed with `safe: false` and discarding unverified tails while preserving `code`). Fixed quadratic `://` regex backtracking in both `error-sanitizer.ts` and `secret-patterns.ts` (20.3s -> 35ms in regression test). Added defense-in-depth in `summary-builder.ts`.                                                                                                       |
| **B4** (`prisma`)  | OPEN (4 HIGH)     | **FIXED & VERIFIED (Mock/CLI)** | Upgraded from unsupported `prisma@6.19.3` to supported MySQL-compatible **`prisma@7.10.1` + `@prisma/client@7.10.1` + `@prisma/adapter-mariadb@7.10.1`** (`prisma.config.ts`, `src/database/prisma.ts`, removed `url` from `prisma/schema.prisma`, updated `allowScripts` for `@prisma/engines@7.10.1`). Preserved all 5 historical migration directories (6 files under `prisma/migrations/` including `migration_lock.toml`), `@db.MediumText`, `UTC_TIMESTAMP(3)`, and `leaseVersion` SQL. Applied two semver-compatible `3.x` overrides (`@prisma/config -> effect: "3.22.6"`, `prisma -> mysql2: "3.25.0"`). Prisma 8 MySQL remains Early Access and was intentionally avoided. **Live disposable MySQL migration/upgrade/`utf8mb4` tests remain `NOT RUN` (no local Docker/MySQL).** |
| **B5** (`M7-005`)  | ACCEPTED ARCH GAP | **FIXED & VERIFIED**            | Promoted pure syntax-only `diff-syntax-provenance.ts` into `src/utils/diff-syntax-provenance.ts` (re-export shim retained at `src/modules/reviews/diff-syntax-provenance.ts`, zero cross-module or circular imports). Wired into `diff-finding-filter.ts`, `rule-engine.ts`, `finding-fingerprint.ts`, `review-orchestrator.ts`, and `summary-builder.ts` to classify static findings as `introduced`, `modified_or_relocated`, or `uncertain` (never claiming relocated/ambiguous code was newly introduced).                                                                                                                                                                                                                                                                             |

### 7.2 Dependency Audit Before / After (`npm audit --json`)

| Stage                                       | Prisma Stack                                                               | Vulnerabilities                            | Details                                                                                                                                                                                                                                                                  |
| ------------------------------------------- | -------------------------------------------------------------------------- | ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Baseline (M7)                               | `prisma@6.19.3`, `@prisma/client@6.19.3`                                   | **4 high** (`0` critical)                  | `prisma` -> `@prisma/config` -> `deepmerge-ts` (`GHSA-ggr8-5vv4-36mx`, `<8.0.0`) & `effect` (`GHSA-7589-6fvf-x4pw`, `<=3.22.0`).                                                                                                                                         |
| Intermediate (no overrides)                 | `prisma@7.10.1`, `@prisma/client@7.10.1`, `@prisma/adapter-mariadb@7.10.1` | **4 high** (`0` critical)                  | `deepmerge-ts` fixed natively (`8.0.2`). Remaining: `@prisma/config` -> `effect@3.20.0` (`GHSA-7589-6fvf-x4pw`, `<=3.22.0`); new in CLI devDep: `prisma` -> `mysql2@3.24.4` (`GHSA-f763-mv98-7rv9`, CVSS `7.4`, `<=3.24.6`). Runtime uses `mariadb@3.5.4`, not `mysql2`. |
| Final (post-`npm ci`, with `3.x` overrides) | `prisma@7.10.1`, `@prisma/client@7.10.1`, `@prisma/adapter-mariadb@7.10.1` | **0 total** (`info/low/mod/high/crit = 0`) | `deepmerge-ts@8.0.2` (upstream), `effect@3.22.6` (override under `@prisma/config`; remove once Prisma 7 pins `>=3.22.1`), `mysql2@3.25.0` (override under `prisma`; remove once Prisma 7 pins `>=3.25.0`).                                                               |

### 7.3 Milestone 7.1 Sequential Verification Evidence (All Exit `0`)

- `npm ci`: exit `0` (`456` packages added, `457` audited, `0` vulnerabilities)
- `npm audit --json`: exit `0` (`total: 0`, `prod: 296`, `dev: 206`, `optional: 63`, `peer: 40`, `total deps: 512`)
- `npm run prisma:validate`: exit `0` (loaded `prisma.config.ts`, schema valid)
- `npm run prisma:generate`: exit `0` (generated Prisma Client v7.10.1)
- `npm run typecheck`: exit `0`
- `npm run build`: exit `0`
- `npm run lint`: exit `0` (0 errors, 0 warnings)
- `npm run format:check`: exit `0`
- `npm test`: exit `0` — `44 passed (44)` test files, `303 passed (303)` tests, `9.84s`
- `npm run eval:static`: exit `0` (`26` cases, `TP=21, FP=0, FN=0, provenanceBreakdown={introduced:21, modified_or_relocated:0, uncertain:0}, latencyMs=101.86`)
- `npm run eval:ai`: exit `0` (mocked validation + labelled AI-only `3` cases, `TP=3, FP=0, FN=0, latencyMs=11.02`)
- `npm run eval:combined`: exit `0` (`4` cases, `TP=7, FP=0, FN=0, ambiguousProvenanceRejected=true, latencyMs=59.51`)
- `npm run test:eval`: exit `0` (`allGatesPassed: true`; `staticOnly: 69.09ms`, `aiOnlyMocked: 5.6ms`, `combinedStaticAndAiMocked: 10.3ms`)
- **NOT RUN (unavailable locally)**: disposable MySQL 8 clean & upgrade migration execution, `SHOW FULL COLUMNS FROM review_runs LIKE 'summaryMarkdown'`, `utf8mb4` emoji round-trip, live Redis 7/BullMQ TLS + retry recovery, Docker Compose, live GitHub App, live Gemini smoke test.
