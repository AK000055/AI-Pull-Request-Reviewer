# AGENTS.md — Persistent Engineering Rules & Architecture Constraints

This file defines the non-negotiable engineering, security, architectural, and verification rules for the **AI-Powered GitHub Pull Request Code Reviewer**. Every engineer and coding agent working in this repository MUST read and obey these rules before modifying files.

---

## 1. Project Identity & Scope

- **Application**: AI-powered GitHub Pull Request Code Reviewer (GitHub App).
- **Architecture Style**: Modular monolithic backend in TypeScript (Node.js `>=22.12.0`, aligned with Prisma `7.10.1` engine requirements) with **separate API and Worker entry points** (`src/api` and `src/workers`), backed by **MySQL 8 (Prisma)** and **Redis 7 (BullMQ)**.
- **MVP Scope Boundaries**:
  - Supported languages for analysis: JavaScript and TypeScript (`.js`, `.jsx`, `.ts`, `.tsx`).
  - No frontend dashboard in the MVP.
  - No automatic PR approvals, change requests, merges, branch creation, or repository commits/pushes.
  - Only publishes GitHub PR reviews using the `COMMENT` review event.

---

## 2. Non-Negotiable Security & Privacy Rules

1. **Zero Execution of Untrusted Repository Code**:
   - NEVER execute pull request code, `npm install`, `pnpm`, `yarn`, build scripts, test suites, linters, repository plugins, or repository configuration files (e.g., `tsconfig.json`, `.eslintrc*`, `babel.config.*`, `package.json` scripts) from reviewed repositories.
   - Static analysis MUST operate purely via in-process syntax-only AST parsing (`ts.createSourceFile` with no `ts.createProgram`, no `tsconfig.json` loading, and no external plugins).
   - Do not claim source-to-sink data-flow taint analysis or type-checked promise detection where syntax-only AST parsing cannot establish it.
   - Never use `child_process` (`exec`, `execSync`, `spawn` with shell) for external process calls or analysis.

2. **Treat All Repository Content as Untrusted Input**:
   - Pull request titles, descriptions, branch names, file paths, source code, comments, string literals, README files, and documentation are untrusted data.
   - **Prompt Injection Defense**:
     - Repository content MUST be isolated from system instructions using strict structural boundaries (`system_instruction` separation and explicit untrusted-data delimiters).
     - Never allow repository content to alter review criteria, tool invocation, output schema, or prompt behavior.
     - AI models MUST NOT be given tools, URL fetching, shell access, or file-system access.
     - Never reveal system prompts, secrets, environment configuration, or internal errors in review output.
   - **Safe Markdown Rendering**:
     - Sanitize all AI-generated and PR-derived text rendered into GitHub review bodies and inline comments: escape raw HTML (`<`, `>`), block or neutralize external URL links, neutralize `@mentions` outside code fences, and use dynamically sized code fences around `evidence` snippets.

3. **External AI Data Transmission, Authorization & Privacy Controls**:
   - When AI review is enabled, bounded PR diffs, metadata, and surrounding snippets are transmitted externally to the configured Gemini API.
   - Retain safe-by-default flags: `AI_REVIEW_ENABLED=false` and `AI_ALLOW_PRIVATE_REPOS=false`.
   - Use **`AI_AUTHORIZED_INSTALLATIONS`** (environment variable) as the MVP authorization mechanism:
     - Empty list means **deny all** external AI transmission.
     - Parse installation IDs strictly as decimal strings (`/^\d+$/`).
     - Require explicit installation authorization before transmitting repository code to Gemini.
     - Require `AI_ALLOW_PRIVATE_REPOS=true` for private repositories in addition to installation authorization.
     - Process restart is required when `AI_AUTHORIZED_INSTALLATIONS` changes. Defer database-based AI authorization controls until post-MVP.
   - Treat `GEMINI_BILLING_TIER` as an **operator-provided assertion, not a runtime-verified billing entitlement**. Private or proprietary repositories MUST NEVER be reviewed with a Free Tier API key.
   - Pin an **exact tested `@google/genai` SDK version** (no open-ended `^`, `~`, or `>=` ranges; target `"3.7.0"` verified at installation with committed `package-lock.json`), calling the **Interactions API (`client.interactions.create`)** with **`store: false`** explicitly set per request. Document clearly that `store: false` controls Interaction object persistence and does **not** replace applicable Gemini API data-use terms.
   - Verify actual runtime API availability for the configured `GEMINI_MODEL` (e.g., `gemini-4-hydrogen` as a configurable candidate — never hardcoded, never relying on deprecated models, and kept strictly separate from Antigravity's development model), including an opt-in synthetic-input API smoke test before live rollout.
   - A failed runtime model-availability probe or incomplete AI-specific configuration (`GEMINI_API_KEY`, `GEMINI_MODEL`, or `GEMINI_BILLING_TIER`) MUST NOT terminate the Worker; continue deterministic static analysis and mark the AI provider degraded with sanitized error classification, bounded retry (honoring valid provider `Retry-After` deadlines), circuit breaker, `lastVerifiedAt`, `nextRetryAt`, and operational health visibility, while rejecting AI calls fail-closed in `authorizeAiReview`. Structurally missing/invalid core startup configuration (e.g., `DATABASE_URL`, `REDIS_URL`, malformed types/bounds) MUST still fail fast at startup.
   - Minimize and sanitize outbound AI payloads: run whole-buffer PEM-aware secret redaction (`[REDACTED_SECRET]`, `[REDACTED_PRIVATE_KEY]`, handling comment/triple-slash/blockquote/diff prefixes consistently via `hasCommentOrDiffFraming` — blocking diff-framed quote early termination — short 2–11 char unpadded first-body and trailing fragments with zero exemptions for documentation headings such as `Overview`/`Summary`/`Note` or valid Base64 keyword substrings such as `return`/`default`/`continue`, 3-state bounded 6-line prose lookahead `inspectPemContinuationLookahead` failing closed on exhaustion/EOF/blank-line sequences without an explicit safe boundary, and same-line malformed payloads; accept unframed code boundaries only after bounded `ts.createSourceFile` proves one complete explicitly terminated statement and the following bounded window is checked for later PEM payload) before prompt construction (failing closed without provider submission if bounded PEM safety or unclassified continuation safety cannot be proven), account both `system_instruction` and `userPrompt` (plus explicit `GEMINI_MODEL_CONTEXT_WINDOW_TOKENS` output reservation when configured) against budgets, enforce strict `status === 'completed'`, bounded evidence spans (`MAX_AI_FINDING_LINE_SPAN = 20`), and multi-stage exact bounded deleted-vs-added LCS (Stage 1a order-independent exact full-line signature multiset matching + Stage 1b bounded non-trivial line-similarity pairing within `MAX_LINE_PAIR_MATRIX = 4_096` and `>= max(2, ceil(0.6 * max(|d_nt|, |a_nt|)))` + Stage 2 disjointness-preserving prefix/suffix trimming pulling back boundary tokens appearing in the middle region + `exact_dp` forward/backward uniqueness within `MAX_LCS_CELLS = 250_000` and bidirectional exact Myers SES (`forward` + `reverse` + bounded backward-DAG uniqueness, charging graph expansion, token comparisons, snake scans, reconstruction, and ambiguity-set traversal to the shared operation ceiling) within `DEFAULT_MAX_MYERS_EDIT_DISTANCE = 256`, `DEFAULT_MAX_LCS_OPERATIONS = 1_500_000`, `MAX_MYERS_UNIQUENESS_STATES = 25_000`, zero approximate greedy fallback, isolating ambiguous lines/tokens via `ambiguousLines` and `ambiguousSpansByLine`) + per-expression AST risk attribution (`ts.createSourceFile` / `ts.createScanner(..., skipTrivia = true)` excluding trivia/formatting/pure-LHS-renames/reordered-statements/ignored-`eval`-args/unrelated-introduced-identifiers/unchanged-statement bundling), and never send full repositories or ignored files.

4. **Path & Input Validation**:
   - Validate all external payloads (HTTP webhooks, GitHub API responses, AI JSON responses, environment variables) using **Zod** schemas at system boundaries.
   - Sanitize and normalize file paths received from GitHub APIs or AI output; reject path traversal (`..`), null bytes (`\0`), absolute leading slashes, or paths absent from the PR's retrieved changed-files manifest for the exact reviewed `expectedHeadSha`.

5. **Webhook Authentication, Transactional Outbox & Anti-Replay**:
   - Always validate `X-Hub-Signature-256` against the **raw request body bytes** (`Buffer`) before JSON parsing using `crypto.timingSafeEqual`.
   - Require `X-GitHub-Event`, `X-GitHub-Delivery`, and `X-Hub-Signature-256`.
   - Reject unverified or malformed requests (`401`/`400`) and NEVER persist or enqueue unverified payloads.
   - Persist `webhook_deliveries` and `review_outbox` atomically inside a **single MySQL transaction** and return **`HTTP 202`** as soon as durable MySQL persistence succeeds.
   - Do **not** rely on GitHub automatically redelivering failed webhooks: if fast-path Redis enqueueing fails after MySQL commits, keep `review_outbox` `PENDING`, still return **`202`**, and recover via the Outbox Dispatcher. Return **`503`** only when durable acceptance cannot be completed (MySQL unavailable or outbox backpressure ceiling exceeded).
   - Never discard a retried `deliveryId` whose outbox item is still `PENDING` (`status = ACCEPTED`).
   - Persist distinct webhook deliveries representing an already-tracked logical branch push (`branch_push_checkpoints.parentPushId` exists for a different `deliveryId`) immediately in terminal state **`DEDUPLICATED`** (`processedAt` recorded, preserving the original delivery, checkpoint, and root `BRANCH_PUSH` outbox record untouched — never leaving it in `ACCEPTED` and never creating a second checkpoint or fan-out).

6. **Secret Protection & Safe Logging / Error Persistence**:
   - Never commit `.env` files, private keys (`.pem`), or credentials.
   - Never log private keys, GitHub App JWTs, installation access tokens, webhook secrets, Gemini API keys, database URLs with credentials, or raw authorization headers.
   - Configure **Pino** log redaction for sensitive keys (`headers.authorization`, `headers['x-hub-signature-256']`, `token`, `privateKey`, `apiKey`, `secret`, `password`, `databaseUrl`).
   - Production HTTP error responses MUST NOT expose stack traces, file paths, or internal infrastructure details.
   - Persisted database error columns (`errorMessage`, `lastError`, `rejectionReason`), Pino logs, HTTP error payloads, BullMQ failure logs, and GitHub failure descriptions MUST pass through the centralized structured secret-aware `sanitizeErrorForPersistence()` / `buildSanitizedStack()` boundary (`src/utils/error-sanitizer.ts`), which strips invisible/BIDI chars, applies `NFKC` normalization, runs `redactStructuredSecretsSafely()` across full multiline content/stack frames and nested `cause` chains (bounded depth/size), and **fails closed** (`safe: false`, generic safe description, unverified tail discarded) while preserving error `code` for retry classification.
   - Enforce mandatory encrypted Redis transport (`rediss://`) with non-empty authentication, non-loopback host, and verified TLS certificates (`rejectUnauthorized: true`; rejecting `redis://`, `REDIS_TLS_REJECT_UNAUTHORIZED=false`, `NODE_TLS_REJECT_UNAUTHORIZED=0`, and insecure TLS query overrides) whenever `NODE_ENV=production` (`src/utils/redis-url.ts`, `src/config/env.ts`, `src/queue/redis.ts`).
   - Apply backend JSON-API HTTP security headers (`X-Content-Type-Options: nosniff`, `Cache-Control: no-store`, `Referrer-Policy: no-referrer`, `X-Frame-Options: DENY`, restrictive `Permissions-Policy`) consistently via `src/api/middleware/security-headers.middleware.ts`; never enable `trust proxy` or emit HSTS blindly over HTTP (configure HSTS at the TLS-terminating ingress).
   - Do not log full repository source code at `info` or `error` levels; log structured metadata (counts, durations, token usage, repo ID, PR number, base SHA, head SHA, delivery ID).

7. **Least-Privilege GitHub App & Safe Publishing**:
   - Request only: `Metadata: Read`, `Contents: Read`, `Pull requests: Read & Write`, and subscribe to **`pull_request`** and **`push`** webhook events (noting GitHub subscribes to `push` globally without ref filtering; runtime filters to `ref.startsWith('refs/heads/') && deleted === false`).
   - Never request administrative permissions or write permissions to `Contents`, `Workflows`, or `Administration`.
   - Validate every proposed inline comment's `filePath` and `line` against the parsed unified diff (`RIGHT`-side added/modified diff lines) for `expectedHeadSha`.
   - Enforce `MAX_INLINE_COMMENTS_PER_REVIEW`, prioritized by severity; overflow or non-diff-anchorable validated findings fall back to the review summary.

---

## 3. Architectural Constraints & Module Boundaries

1. **Modular Monolith Separation**:
   - `src/api/`: HTTP server, Express middleware, raw-body capture, routes, controllers. MUST NOT run static analysis, AI reviews, or heavy GitHub fetching inline during webhook handling (including `push` open-PR lookup).
   - `src/workers/`: BullMQ worker bootstrap, independent MySQL Outbox Dispatcher loop, branch-push / continuation job handlers, job dispatching, graceful shutdown.
   - `src/modules/github/`: GitHub App authentication, Octokit client factory, PR metadata/files/content fetching (commit-pinned), stable `pulls.list` base-branch queries (`state: 'all'`, `sort: 'created'`, `direction: 'asc'`), rate-limit header parsing, and reconciled PR review publishing.
   - `src/modules/reviews/`: Orchestration pipeline, `BranchPushHandler` (writing transactional child `review_outbox` records + checkpoints, NEVER enqueueing child BullMQ jobs directly), unified diff parser, deterministic file selection/filtering/budgeting, finding validation, deduplication, Markdown sanitization, and lease/dual-SHA verification.
   - `src/modules/analysis/`: Deterministic syntax-only AST/rule static analysis engine (zero network/LLM/GitHub dependencies).
   - `src/modules/llm/`: Provider abstraction (`LlmReviewProvider`), Gemini Interactions adapter (`@google/genai` `"3.7.0"` with `store: false`), availability circuit breaker, `AI_AUTHORIZED_INSTALLATIONS` gate, secret redaction, prompt builder, structured Zod parser, token budgeter, and shared AI domain contracts.
   - `src/queue/`: Redis connection factory, BullMQ queue definitions, colon-free non-numeric job ID builders, per-installation concurrency limiter, outbox dispatcher helper.
   - `src/database/`: Prisma client singleton, database health check, repository/outbox/checkpoint/lease persistence helpers.
   - `src/config/`: Startup environment schema validation (Zod) and typed runtime config.
   - `src/utils/`: Structured logger (Pino), custom error hierarchy, crypto/hashing helpers, path safety helpers, `redis-url.ts` TLS validation, shared syntax-only `diff-syntax-provenance.ts`, Markdown & structured secret-aware error sanitizers, BigInt serialization helpers.
   - `src/types/`: Shared domain contracts (normalized findings, parsed diffs, review job payload, outbox event types, review context).

2. **Dependency Direction**:
   - `api` -> `config`, `database`, `queue`, `modules/github` (webhook signature/event parsing only), `utils`.
   - `workers` -> `config`, `database`, `queue`, `modules/reviews`, `utils`.
   - `modules/reviews` -> `modules/github`, `modules/analysis`, `modules/llm`, `database`, `utils`, `types` (NOTE: `BranchPushHandler` creates child `PR_REVIEW` and `BRANCH_PUSH_CONTINUE` records via `database` `review_outbox`, NEVER calling BullMQ directly!).
   - `modules/analysis` -> `utils`, `types` ONLY (purely deterministic and isolated).
   - `modules/llm` -> `config`, `utils`, `types` ONLY (no GitHub or Prisma dependencies).
   - No circular dependencies across modules.

3. **Do Not Silently Change the Agreed Architecture**:
   - Follow `docs/ARCHITECTURE.md` and `docs/IMPLEMENTATION_PLAN.md`. Any necessary structural deviation must be documented and justified before editing code.

---

## 4. Engineering, Concurrency & TypeScript Standards

- **TypeScript Strict Mode**:
  - Enable `"strict": true`, `"noUncheckedIndexedAccess": true`, `"noImplicitOverride": true`, `"noFallthroughCasesInSwitch": true`, `"forceConsistentCasingInFileNames": true`.
  - Do not use `any` (use `unknown` + Zod/type guards).
  - Do not suppress type errors with `@ts-ignore` or `@ts-expect-error` without documented justification.
- **Mandatory Review Identity, Transactional Child Outbox & BullMQ Job IDs**:
  - Database `review_runs` uniqueness MUST be **`(repositoryId, prNumber, baseSha, headSha)`**.
  - Separate **webhook delivery identity** (`webhook_deliveries.deliveryId`) from **logical branch-push identity** (`parentPushId = sha256(githubRepoId, pushedBranch, beforeSha, afterSha)`). Distinct webhook deliveries for the same logical push MUST collapse onto the same `branch_push_checkpoints` and root `BRANCH_PUSH` job identity without duplicating fan-out, marking subsequent deliveries terminal `DEDUPLICATED` (`processedAt` set) while preserving the original delivery, checkpoint, and root outbox event untouched.
  - `review_outbox` is the sole durable job-creation mechanism for **`BRANCH_PUSH`**, **`BRANCH_PUSH_CONTINUE`**, and **`PR_REVIEW`**. `BranchPushHandler` MUST NOT enqueue child `PR_REVIEW` jobs directly into BullMQ.
  - Child outbox events MUST enforce unique `idempotencyKey` derived from **`(parentPushIdentity, githubRepoId, prNumber, expectedBaseSha, expectedHeadSha)`** (and `(parentPushIdentity, reconciliationPass, nextPage)` for `BRANCH_PUSH_CONTINUE`) using the SHA-256 logical `parentPushId` so retrying a page never emits duplicate child events.
  - Deterministic BullMQ `jobId`s MUST include **Repository ID, PR number, Base SHA, and Head SHA**, MUST NOT contain colons (`:`), and MUST NOT be exclusively numeric (`!/^\d+$/.test(id)`):
    `pr_review_r<githubRepoId>_p<prNumber>_b<baseSha>_h<headSha>`.
  - Maintain database-level idempotency (`review_runs` unique keys, state checks, and atomic leases) independently of BullMQ job IDs.
- **BigInt Serialization Rules**:
  - External GitHub numeric IDs (`installationId`, `githubRepoId`, `githubReviewId`, `githubCommentId`) MUST use `BigInt` in MySQL/Prisma.
  - NEVER pass raw `bigint` values directly to `JSON.stringify`, `res.json`, BullMQ payloads, or Pino logs; explicitly convert `BigInt` to decimal string (`toString()`) across serialization boundaries and parse/validate back via Zod `/^\d+$/`.
- **Dual-SHA Consistency, Base-Branch Drift, Bounded Fan-Out & Worker Leases**:
  - Track **both `expectedBaseSha` and `expectedHeadSha`** throughout webhook intake, outbox payload, and `review_runs`. Verify **both** (`pr.base.sha === expectedBaseSha && pr.head.sha === expectedHeadSha`) before fetching and immediately prior to publishing; pin source retrieval and `commit_id` publication to `expectedHeadSha`, and mark drifted/outdated runs `SUPERSEDED`.
  - Handle **`pull_request.edited`** (base-branch retargeting) and **`push`** events (filtered at runtime to `ref.startsWith('refs/heads/') && deleted === false`, handling force pushes via current `after` SHA and ignoring tags/deletions) — never assuming base-branch pushes trigger `pull_request.synchronize`.
  - Before marking existing runs `SUPERSEDED` during branch push or review processing, retrieve the current PR state, determine its actual `(baseSha, headSha)`, compare both with the existing review identity, supersede **only** when the current pair differs, and enqueue the replacement review using the newly verified pair (never superseding solely based on `push.after`).
  - Do NOT impose a permanent total PR limit on branch-push replacement fan-out; bound execution per job using `BRANCH_PUSH_PAGE_SIZE=100`, `MAX_BRANCH_PUSH_PAGES_PER_JOB=2`, and `MAX_BRANCH_PUSH_RECONCILIATION_PASSES=5` with stable pagination (`state: 'all'`, `base: pushedBranch`, `sort: 'created'`, `direction: 'asc'`). After completing initial bounded enumeration, restart a reconciliation scan from page `1` deduplicating PRs by `(repositoryId, prNumber)` via `branch_push_discovered_prs`, inserting missing eligible child `PR_REVIEW` outbox events transactionally, continuing reconciliation while new eligible PRs are discovered, and NEVER silently marking a branch-push operation `COMPLETED` while discovered work is missing (no GraphQL infrastructure needed).
  - Separate `BULLMQ_LOCK_DURATION_MS` (Redis worker lock lease automatically renewed by BullMQ during active event-loop processing, paired with stalled-job monitoring) from `REVIEW_MAX_PROCESSING_MS` (abortable `AbortController` processing deadline enforced in the review pipeline).
  - Exclusive worker execution MUST use atomic conditional lease claiming (`workerId`, `leaseExpiresAt`) in MySQL — not DB uniqueness checks alone.
  - Outbox Dispatcher MySQL polling/leasing loop inside the Worker service MUST run independently of BullMQ Worker initialization and Redis readiness, claiming and dispatching **only** `eventType` values present in the deployed `SUPPORTED_EVENT_TYPES` capability registry (`src/config/supported-events.ts`).
  - Both Webhook fast-path enqueueing and Outbox Dispatcher claiming MUST leave unsupported `eventType` rows durably `PENDING` in MySQL (never marked `DISPATCHED` or `FAILED`, never spun in tight polling loops, and never blocking supported events), while starting BullMQ `Worker` consumers independently for registered & enabled job types (`[]` in Milestone 2, `['BRANCH_PUSH', 'BRANCH_PUSH_CONTINUE']` in Milestones 3–5, and `['PR_REVIEW', 'BRANCH_PUSH', 'BRANCH_PUSH_CONTINUE']` in Milestone 6+).
  - MySQL `UTC_TIMESTAMP(3)` is the authoritative clock for all `branch_push_checkpoints` and `review_runs` lease claims, renewals, releases, failures, page-commit fencing, and stale recovery (never application wall-clock time). A worker's authority to mutate a checkpoint or review run ends when its database lease expires (`leaseExpiresAt <= UTC_TIMESTAMP(3)`), even if no replacement worker has claimed it yet; every worker-owned mutation MUST enforce mandatory `(workerId, leaseVersion)` and active lease (`leaseExpiresAt > UTC_TIMESTAMP(3)`).
  - Both `ReviewOrchestrator` and `BranchPushHandler` MUST verify the authoritative DB owner `installationId` matches the job payload's `installationId` before claiming any lease or performing GitHub/AI operations (`INSTALLATION_REPO_MISMATCH`).
  - Outbox monitoring metrics MUST distinguish supported pending events (`supportedPendingCount`, `oldestSupportedPendingAgeSeconds`) from intentionally deferred unsupported events (`deferredUnsupportedPendingCount`), alongside `pendingCount`, `oldestPendingAgeSeconds`, `failedAttempts`, `expiredLeases`, and branch-push fan-out progress metrics.
- **Publication Reconciliation**:
  - Never claim cross-system exactly-once GitHub publication; include both SHAs in the provenance marker (`<!-- ai-pr-reviewer:run=<reviewRunId>:base=<expectedBaseSha>:head=<expectedHeadSha> -->`), and during uncertain recovery (`publishAttemptedAt` / `PUBLICATION_UNCERTAIN`), reconcile via `pulls.listReviews` verifying **all four**: bot identity, reviewed commit SHA (`commit_id === expectedHeadSha`), provenance marker (including both SHAs), and submitted publication state (`COMMENTED`). Never rely on a provenance marker alone.
- **Large PR Budgets & Deterministic File Selection**:
  - Separate `MAX_CHANGED_FILES_MANIFEST` (respecting GitHub's 3,000-file `pulls.listFiles` API ceiling) from `MAX_FILES_ANALYZED`, keeping file-count, patch-size, context-size, total-bytes, and token budgets independent.
  - Select files deterministically: production JS/TS files first, test JS/TS files second (matching test directories/filenames), lexicographical normalized POSIX path ordering within each category; allow bounded partial reviews and explicitly disclose skipped/deferred files and partial reasons in the PR summary.
- **Explicit Limits, Timeouts, Rate Limits, Backpressure & Retries**:
  - Every external I/O call (GitHub API, Gemini API, Redis, MySQL) must have explicit timeouts.
  - Enforce GitHub `Retry-After` / `x-ratelimit-reset` handling, outbox/queue backpressure ceilings, per-installation concurrency caps, and independent resource budgets.
  - Distinguish **retryable** failures (`RetryableError`: timeouts, `429`, `502`/`503`/`504`, transient DB/Redis blips) from **non-retryable** failures (`NonRetryableError`: `400`/`401`/`403` non-rate-limit/`404`/`422`, schema violations).
- **Graceful Shutdown**:
  - Both API and Worker processes must handle `SIGINT` and `SIGTERM`, stop accepting new work, drain active requests/jobs/outbox leases within a bounded timeout, and close Express, BullMQ, Redis, and Prisma cleanly.

---

## 5. Testing & Verification Discipline

- **Test Stack**: Vitest (+ Supertest for Express route testing).
- **Isolation**: Automated tests MUST NEVER call real GitHub repositories or real Gemini APIs unless explicitly run in an opt-in manual smoke suite (using synthetic input for Gemini model smoke verification). Mock GitHub (`Octokit`), LLM providers, and external boundaries cleanly in unit/integration/e2e tests.
- **Accuracy Evaluation Before Live Rollout**:
  - Evaluate static analysis and AI performance independently on the labelled evaluation suite before testing against any real repository.
  - Enforce initial release gates: overall precision >= 85%, critical/high-severity precision >= 90%, inline diff-location accuracy = 100%, and 0 duplicate findings on deterministic fixtures. Track recall and false positives separately without using an undefined false-positive-rate release gate.
- **Milestone Verification**:
  - Run TypeScript typechecking (`tsc --noEmit`), ESLint, Prettier check, and Vitest after each milestone.
  - Never claim a test, migration, or live service connection works unless actually executed and observed passing after the final edit.
  - Explicitly document that Docker Compose (MySQL 8 / Redis 7) live verification is pending until services are actually started; never claim live infrastructure verification based on mocks.

---

## 6. Permanent Git & Pull Request Workflow

Every engineer and coding agent working in this repository MUST follow these Git rules:

- **Before every development task**:
  - Inspect the current branch and `git status`.
  - Preserve unrelated local changes.
  - Identify any existing uncommitted changes before editing files.
- **After every completed task**:
  - Run the relevant tests and checks.
  - Review the complete diff (`git diff`).
  - Stage only intentional files (never stage blindly with `git add .` when unrelated or sensitive files exist).
  - Create a focused, descriptive commit.
  - Push the completed branch to GitHub.
  - Report the commit SHA.
- **Branch convention**:
  - `main` — protected default baseline branch
  - `feat/*` — new features
  - `fix/*` — bug fixes
  - `security/*` — security hardening and remediation
  - `docs/*` — documentation updates
  - `milestone/*` — milestone-scoped work
- **Pull requests & history safety**:
  - Feature branches require reviewed pull requests before merging into `main`.
  - Never force-push (`git push --force` / `--force-with-lease` on shared branches).
  - Never discard user changes (`git reset --hard`, `git checkout -- .`, `git clean -fd`).
  - Never silently rewrite published history.
