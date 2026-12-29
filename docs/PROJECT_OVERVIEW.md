# Project Overview — AI-Powered GitHub Pull Request Code Reviewer

## 1. Current Workspace & Environment Analysis

### 1.1 Workspace Inspection

- **Workspace Path**: `<workspace-root>`
- **State**: Empty greenfield directory — no existing source code, configuration files, `package.json`, `prisma/`, documentation, or `.git` repository exist at project initialization.
- **Implication**: The project starts cleanly from scratch without legacy code conflicts or migration baggage. All directories, tooling, database schemas, and CI/test harnesses will be initialized systematically in Milestone 1.

### 1.2 Observed Host Environment & Infrastructure Verification Posture

| Component               | Observed Status                                 | Notes & Impact                                                                                                                                                                                                                             |
| ----------------------- | ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Operating System        | Windows                                         | Path normalization and cross-platform scripts (`package.json` / Docker Compose) must avoid POSIX-only shell assumptions.                                                                                                                   |
| Node.js                 | `v26.7.0`                                       | Meets and exceeds the `>=22.12.0` baseline (required by Prisma `7.10.1`). Live verification on Node `22.12+` LTS remains recommended before production deployment.                                                                         |
| npm                     | `11.19.0`                                       | Standard package manager with a committed `package-lock.json` lockfile pinning exact tested dependency versions.                                                                                                                           |
| Git                     | `2.51.0.windows.2`                              | Available for local version control.                                                                                                                                                                                                       |
| Docker / Docker Compose | Not installed in `PATH` (Docker Desktop absent) | `docker-compose.yml` is retained for **MySQL 8** and **Redis 7**. **Infrastructure verification is pending until live services are actually started**; unit/mocked tests never count as live MySQL, Redis, or Docker Compose verification. |
| Local MySQL / Redis     | Not installed in `PATH`                         | Same as above: live database migrations, connection health probes, and queue integration checks remain pending until live MySQL 8 and Redis 7 services are started.                                                                        |

---

## 2. Project Objective

Build a production-grade, security-hardened **GitHub App** that automatically reviews pull requests on JavaScript and TypeScript repositories, detects meaningful software and security defects, validates every finding against the actual pull request diff, and publishes actionable inline review comments plus a structured summary back to GitHub.

The reviewer uses a **layered hybrid architecture** without executing untrusted repository code:

1. **Deterministic Syntax-Only Static Analysis (AST Rules)**: High-confidence, reproducible detection of syntactic security and reliability patterns via `ts.createSourceFile` (without loading repo configurations or performing inter-procedural taint analysis).
2. **Optional AI-Powered Code Reasoning (Gemini via Provider Abstraction)**: Contextual defect detection (logic errors, error-handling gaps, API misuse, edge-case bugs, multi-line reasoning) gated by explicit `AI_AUTHORIZED_INSTALLATIONS` allowlisting, `AI_ALLOW_PRIVATE_REPOS` for private repos, and operator-asserted billing-tier controls, with strict prompt-injection isolation and graceful circuit-breaker degradation to static-only analysis if Gemini is unavailable.
3. **Strict Finding Validation, Prioritization & Deduplication**: Anchors every candidate finding to exact `RIGHT`-side diff lines of the triggering `(expectedBaseSha, expectedHeadSha)` pair, enforces severity/confidence caps and `MAX_INLINE_COMMENTS_PER_REVIEW`, sanitizes Markdown output, and deduplicates across static analysis, AI analysis, and prior runs.
4. **Durable Asynchronous Execution & Bounded Fan-Out**: Webhook verification persisted atomically via a MySQL **Transactional Outbox** (`webhook_deliveries` + `review_outbox`) returning `HTTP 202` upon durable persistence, recovered by an independent Worker Outbox Dispatcher (decoupled from Redis/BullMQ readiness), and guarded by MySQL atomic leases, DB-level idempotency `(repositoryId, prNumber, baseSha, headSha)` independent of BullMQ job IDs, and bounded, checkpointed branch-push continuation (`BRANCH_PUSH`, `BRANCH_PUSH_CONTINUE`, `PR_REVIEW`) that never permanently drops target PRs.

---

## 3. MVP Scope & Explicit Non-Goals

### 3.1 In-Scope for MVP

- GitHub App webhook ingestion (`POST /webhooks/github`) with raw-body HMAC-SHA256 verification, replay protection, nullable delivery tracking, and a MySQL Transactional Outbox returning `202 Accepted` on durable MySQL commit (`503` only when durable acceptance fails).
- Support for `pull_request` actions (`opened`, `synchronize`, `reopened`, `ready_for_review`, and `edited` for base-branch retargeting) plus global `push` webhook subscriptions filtered at runtime (`ref.startsWith('refs/heads/') && deleted === false`, handling force pushes via `after` SHA and ignoring tag pushes and deleted branches).
- Bounded, checkpointed branch-push fan-out (`BRANCH_PUSH_PAGE_SIZE=100`, `MAX_BRANCH_PUSH_PAGES_PER_JOB=2`, `MAX_BRANCH_PUSH_RECONCILIATION_PASSES=5`) keyed by deterministic SHA-256 logical push identity (`repositoryId`, `pushedBranch`, `beforeSha`, `afterSha`) separate from webhook `deliveryId`, using stable `pulls.list(state='all', sort='created', direction='asc')` initial pagination plus a page-1 reconciliation pass deduplicating by `(repositoryId, prNumber)`, live PR SHA verification prior to supersession, and transactional child `review_outbox` (`PR_REVIEW` + `BRANCH_PUSH_CONTINUE`) creation without GraphQL infrastructure or direct child BullMQ enqueueing.
- Per-installation GitHub App authentication via `@octokit/auth-app` and `@octokit/rest` with rate-limit awareness (`Retry-After`, `x-ratelimit-reset`), installation concurrency limits, and fan-out operational metrics.
- Strict dual-SHA (`expectedBaseSha` and `expectedHeadSha`) verification pre-fetch and pre-publish (`SUPERSEDED` on any drift), deterministic bounded file selection (production JS/TS first, test JS/TS second, lexicographical normalized POSIX path order) separating `MAX_CHANGED_FILES_MANIFEST` (accounting for GitHub's 3,000-file API limit) from `MAX_FILES_ANALYZED` with independent patch/context/total/token budgets and explicit partial-coverage disclosure.
- Unified diff parsing supporting multi-hunk patches, added/modified/deleted/renamed files, and truncation detection.
- File filtering for `.js`, `.jsx`, `.ts`, `.tsx` while skipping binaries, lockfiles, generated/minified assets, and oversized files, recording skipped files and partial-review reasons.
- Tier-1 high-confidence syntax-only AST static analysis rules (secrets literals, `eval`/`new Function`/`vm`, syntactic shell-exec/SQL string interpolation sinks, DOM HTML sinks, weak crypto configs, empty `catch` / accidental condition assignment / `=== NaN`).
- Configurable LLM provider abstraction with a Gemini adapter (exact tested pinned `@google/genai` version `"3.7.0"` with committed `package-lock.json`, calling `client.interactions.create` with `store: false`), `AI_REVIEW_ENABLED=false` and `AI_ALLOW_PRIVATE_REPOS=false` defaults, `AI_AUTHORIZED_INSTALLATIONS` allowlist (empty = deny all; restart required on change), non-fatal runtime model availability verification with bounded retry/circuit breaker/degraded status telemetry, strict Zod schemas, secret redaction, and static-only fallback.
- Atomic MySQL lease-based worker concurrency, crash recovery, and 4-factor reconciled `COMMENT`-only GitHub PR review publication (bot identity + `commit_id: expectedHeadSha` + dual-SHA provenance marker + submitted `COMMENTED` state).
- Labelled accuracy evaluation suite verifying static analysis and AI independently against release gates (overall precision >= 85%, critical/high precision >= 90%, inline diff-location accuracy = 100%, zero duplicates on deterministic fixtures) while tracking recall and false positives separately before live repository testing.

### 3.2 Out-of-Scope for MVP (Explicit Non-Goals)

- Frontend web dashboard or administrative UI.
- Database-backed dynamic AI installation/repository authorization management (deferred post-MVP; MVP uses `AI_AUTHORIZED_INSTALLATIONS` env configuration requiring restart).
- Executing repository code, running `npm install`, running test suites, or loading untrusted repository configs/plugins (`tsconfig.json`, `.eslintrc*`).
- Inter-procedural / cross-file source-to-sink taint tracking or type-checked semantic analysis (`ts.TypeChecker` floating-promise resolution) — deferred post-MVP (Tier 2/3).
- Auto-approving, auto-requesting-changes, merging PRs, pushing commits, or applying code suggestions directly to branches.
- Non-JS/TS languages.

---

## 4. External AI Data Disclosure & Privacy Governance

> [!IMPORTANT]
> When `AI_REVIEW_ENABLED=true`, bounded pull request titles, descriptions, filtered JS/TS diff hunks, and surrounding code snippets **leave the application host and are transmitted externally to the Google Gemini API**.

- **Safe-By-Default Opt-In & Static-Only Mode**:
  - Retain `AI_REVIEW_ENABLED=false` and `AI_ALLOW_PRIVATE_REPOS=false` by default. Setting `AI_REVIEW_ENABLED=false` runs the full deterministic pipeline with zero external LLM transmission.
- **MVP Installation Authorization (`AI_AUTHORIZED_INSTALLATIONS`)**:
  - External AI transmission is governed by the `AI_AUTHORIZED_INSTALLATIONS` environment allowlist:
    - An **empty list denies all** external AI transmission (`aiStatus = 'SKIPPED'`).
    - Installation IDs are parsed strictly as decimal strings (`/^\d+$/`).
    - Private repositories additionally require **`AI_ALLOW_PRIVATE_REPOS=true`**.
    - A **process restart is required** whenever `AI_AUTHORIZED_INSTALLATIONS` changes. Database-backed authorization management is deferred post-MVP.
- **Operator-Asserted Billing Tier & Data-Use Terms**:
  - Per Gemini API billing and terms documentation, **Free Tier** usage may allow submitted prompts and responses to be used to improve Google products, whereas **Paid Tier** billing governs non-training commercial terms.
  - **`GEMINI_BILLING_TIER` is strictly an operator-provided assertion, NOT a runtime API-verified billing entitlement**, because the Gemini Developer API does not provide an automated billing-tier verification endpoint to the application. Private or proprietary repositories MUST NEVER be reviewed with a Free Tier API key.
- **Selected Endpoint, Exact SDK Pinning & Retention Behavior**:
  - Uses an **exact, tested version pin** of `@google/genai` (target `"3.7.0"`, replacing open-ended ranges, with committed `package-lock.json`), calling the **Interactions API (`client.interactions.create`)** with **`store: false`** per request.
  - **`store: false` controls Interaction object persistence** (opting out of server-side Interaction retention, which defaults to 55 days Paid Tier / 1 day Free Tier) and **does NOT replace the applicable Gemini API data-use terms**. Setting `store: false` also disables `previous_interaction_id` and `background: true`, matching our stateless single-turn review model.
- **Data Minimization**:
  - Only filtered JS/TS diffs and bounded surrounding context are included; lockfiles, `.env` files, and unanalyzed files are excluded, and secret literals matched by static analysis are redacted (`[REDACTED_SECRET]`) before building prompts.
- **Runtime Model Configuration, Resilience & Smoke Testing**:
  - The AI model used inside Antigravity during software engineering is strictly separate from the application's runtime `GEMINI_MODEL`.
  - `GEMINI_MODEL` must never be hardcoded; **`gemini-4-hydrogen`** is documented as a configurable candidate (not a hardcoded assumption), and deprecated model examples must not be used.
  - Verify `GEMINI_MODEL` availability at runtime with a non-fatal availability probe (degrading AI with circuit breaker + retry/health telemetry while preserving static analysis) and confirm the selected model via an **opt-in API smoke test using synthetic input** before live rollout.

---

## 5. Minimum GitHub App Permissions

| Permission              | Level                             | Purpose                                                                                                                                                                                      |
| ----------------------- | --------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Repository metadata** | Read-only                         | Identify repository metadata, visibility (`private`), and default branch information.                                                                                                        |
| **Contents**            | Read-only                         | Fetch bounded source file content pinned to `expectedHeadSha` for surrounding context.                                                                                                       |
| **Pull requests**       | Read & Write                      | Read PR metadata/changed files, list PRs for pushed branches (`state: 'all'`, `sort: 'created'`, `direction: 'asc'`), and publish PR reviews (`COMMENT` event) and inline comments.          |
| **Webhook events**      | Subscribe: `Pull request`, `Push` | Subscribe to `pull_request` (`opened`, `synchronize`, `reopened`, `ready_for_review`, `edited`) and global `push` events (filtered at runtime to non-deleted `refs/heads/*` branch updates). |

Explicitly **not requested**: `Administration`, `Actions`, `Checks`, `Commit statuses`, `Deployments`, `Issues`, `Workflows`, or `Contents: Write`.

---

## 6. Dependencies & External Services Required

### 6.1 External Infrastructure & Services

1. **MySQL 8.x**: Stores installations, repositories, webhook deliveries, transactional outbox records (root + child + continuation), branch-push pagination checkpoints, review runs/leases, and review findings.
2. **Redis 7.x**: Backs BullMQ job queues, per-installation concurrency counters/throttling, retry backoff delays, and worker coordination.
3. **GitHub App Registration**: `GITHUB_APP_ID`, `GITHUB_PRIVATE_KEY`, `GITHUB_WEBHOOK_SECRET`, and HTTPS webhook endpoint (or tunnel for local development).
4. **Google Gemini API (Optional when `AI_REVIEW_ENABLED=false`)**: `GEMINI_API_KEY` (Paid Tier billing project required for private/proprietary repositories), explicit `GEMINI_BILLING_TIER=paid` operator assertion, `AI_AUTHORIZED_INSTALLATIONS` allowlist, and `GEMINI_MODEL` (e.g., `gemini-4-hydrogen` as a configurable candidate verified via synthetic smoke test).

### 6.2 Core Application Dependencies

| Category           | Package(s)                                                                              | Purpose                                                                                               |
| ------------------ | --------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| Runtime & Language | `typescript`, `tsx`, `@types/node`                                                      | Strict TypeScript compilation and local execution on Node.js `>=22.12.0`.                             |
| Web API            | `express`, `@types/express`                                                             | HTTP API server, health checks, raw-body webhook route.                                               |
| Validation         | `zod`                                                                                   | Startup env config, webhook payload, GitHub API, and LLM JSON output validation.                      |
| Database           | `prisma`, `@prisma/client`                                                              | Type-safe MySQL schema, migrations, atomic transactions, checkpoints, and lease queries.              |
| Queue              | `bullmq`, `ioredis`                                                                     | Background review job queue, colon-free 4-part job IDs, backpressure, retries, and shutdown draining. |
| GitHub SDK         | `@octokit/rest`, `@octokit/auth-app`, `@octokit/request-error`                          | GitHub App JWT/installation token auth and REST API access.                                           |
| AI SDK             | `@google/genai` (exact pin `"3.7.0"` in `package.json` + committed `package-lock.json`) | Official Google Gen AI SDK (`client.interactions.create` with `store: false`).                        |
| Static Analysis    | `typescript` (Compiler AST API)                                                         | Syntax-only AST parsing (`ts.createSourceFile`) for JS/JSX/TS/TSX without loading repo configs.       |
| Logging            | `pino`, `pino-http`                                                                     | Structured JSON logging with built-in secret redaction and BigInt-safe serialization.                 |
| Testing & Quality  | `vitest`, `supertest`, `@types/supertest`, `eslint`, `prettier`, `typescript-eslint`    | Unit, integration, E2E, and accuracy evaluation tests plus linting/formatting.                        |

---

## 7. Risks That Could Prevent Completion of the MVP

| Risk                                                                                   | Likelihood      | Impact      | Mitigation Strategy                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| -------------------------------------------------------------------------------------- | --------------- | ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Missing Docker / MySQL / Redis on local host**                                       | High (observed) | High        | Keep `docker-compose.yml` for MySQL 8 + Redis 7 and Prisma migrations; document explicitly that live DB/Redis/Docker verification is pending until services start, and never claim live verification from mocks.                                                                                                                                                                                                                                                                                                                                                                                                        |
| **Webhook loss when Redis fails or GitHub does not auto-retry**                        | Medium          | Critical    | Persist `webhook_deliveries` + `review_outbox` atomically in MySQL and return `HTTP 202` once committed; recover `PENDING` events through an independent Worker Outbox Dispatcher decoupled from Redis readiness (`503` only when durable acceptance fails).                                                                                                                                                                                                                                                                                                                                                            |
| **Base-branch push fan-out skipping PRs, duplicating jobs, or exhausting rate limits** | High            | High        | Separate SHA-256 logical push identity (`repo, branch, beforeSha, afterSha`) from `deliveryId`; run `state='all'`, `sort='created'`, `direction='asc'` initial pagination (`BRANCH_PUSH_PAGE_SIZE=100`, `MAX_BRANCH_PUSH_PAGES_PER_JOB=2`) plus a page-1 reconciliation pass deduplicating `(repositoryId, prNumber)` via `branch_push_discovered_prs` (`MAX_BRANCH_PUSH_RECONCILIATION_PASSES=5`, never marking incomplete runs `COMPLETED`), live PR SHA check before supersession, transactional child `review_outbox` (`idempotencyKey`) + `BRANCH_PUSH_CONTINUE`, installation limits, and `Retry-After` handling. |
| **Duplicate GitHub reviews after publish-then-DB-crash**                               | Medium          | High        | Maintain DB-level idempotency independent of BullMQ job IDs; write `publishAttemptedAt` pre-call, include both SHAs in provenance marker, and reconcile via `pulls.listReviews` verifying **bot identity + commit SHA + provenance marker + `COMMENTED` state**.                                                                                                                                                                                                                                                                                                                                                        |
| **Unauthorized org/private code exposure or Gemini outage killing Worker**             | Medium          | Critical    | Default `AI_REVIEW_ENABLED=false` & `AI_ALLOW_PRIVATE_REPOS=false`; enforce `AI_AUTHORIZED_INSTALLATIONS` (empty = deny all); non-fatal runtime model probe with circuit breaker & degraded telemetry; redact secrets.                                                                                                                                                                                                                                                                                                                                                                                                  |
| **Large PRs hitting GitHub's 3,000-file cap or timing out**                            | Medium-High     | Medium-High | Separate `MAX_CHANGED_FILES_MANIFEST` (accounting for 3,000-file API limit) from `MAX_FILES_ANALYZED`, select deterministically (prod before test, POSIX path sort), run bounded partial reviews, and disclose skipped/deferred files.                                                                                                                                                                                                                                                                                                                                                                                  |
| **Overstated static analysis / noisy false positives**                                 | Medium-High     | High        | Restrict MVP static rules strictly to Tier-1 syntax-only AST patterns; evaluate static and AI independently against precision (>= 85% overall, >= 90% critical/high), 100% diff-location accuracy, and zero-duplicate gates while tracking recall and false positives separately.                                                                                                                                                                                                                                                                                                                                       |
| **GitHub 422 errors, rate limits, & comment floods**                                   | High            | Medium-High | Anchor strictly to `RIGHT`-side diff lines of `expectedHeadSha`, cap inline comments (`MAX_INLINE_COMMENTS_PER_REVIEW`), prioritize by severity, honor `retry-after` headers, and fall back to summary-only on 422.                                                                                                                                                                                                                                                                                                                                                                                                     |
| **BigInt serialization crashes & prompt/Markdown injection**                           | High            | Critical    | Enforce decimal-string `BigInt` mappers across serialization boundaries; isolate untrusted data, disable AI tools/URLs, validate output schemas, and sanitize HTML/URLs/`@mentions`/fences in rendered Markdown.                                                                                                                                                                                                                                                                                                                                                                                                        |
