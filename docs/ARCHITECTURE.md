# System Architecture — AI-Powered GitHub Pull Request Code Reviewer

## 1. Proposed Architecture

The system is engineered as a **modular monolithic backend** written in strict TypeScript on Node.js `>=22.12.0` (aligned with Prisma `7.10.1` engines), running as **two decoupled processes** sharing a single codebase, configuration contract, MySQL 8 database (Prisma ORM), and Redis 7 queue (BullMQ) — introducing **no extra message broker or infrastructure**:

1. **API Service (`src/api/server.ts`)**:
   - Exposes health endpoints (`GET /health/live`, `GET /health/ready`) and the webhook ingestion endpoint (`POST /webhooks/github`).
   - Performs raw-body HMAC-SHA256 verification, header/payload validation, runtime `push` filtering (`ref.startsWith('refs/heads/') && deleted === false`), outbox backpressure checks, and atomic MySQL **Transactional Outbox** persistence (`webhook_deliveries` + `review_outbox` + initial `branch_push_checkpoints` when `BRANCH_PUSH`).
   - Returns **`HTTP 202 Accepted`** immediately once durable MySQL persistence commits (returning `503` only if durable acceptance cannot be completed), followed by best-effort fast-path BullMQ dispatch.
   - Never runs static analysis, heavy GitHub fetching (including `push` open-PR lookup), or LLM inference inline.

2. **Worker Service (`src/workers/review.worker.ts`)**:
   - Hosts two independently resilient loops inside the Worker process:
     - **Shared Capability-Aware Outbox Dispatcher (`src/workers/outbox-dispatcher.ts`)**: Polls and leases `PENDING` rows in MySQL matching the deployed `SUPPORTED_EVENT_TYPES` registry (`src/config/supported-events.ts`) **independently of BullMQ Worker initialization and Redis readiness**, leaving unsupported event types untouched in `PENDING` (never `DISPATCHED` or `FAILED`, never blocking supported events, and never spinning rapidly), relaying supported rows to BullMQ when Redis is available, and exposing metrics distinguishing `supportedPendingCount` / `oldestSupportedPendingAgeSeconds` from `deferredUnsupportedPendingCount`.
     - **Capability-Aware Worker Job Consumer (`src/workers/review.processor.ts`)**: Starts a BullMQ `Worker` independently for registered & enabled event types (`[]` in Milestone 2 -> consumer not started; `['BRANCH_PUSH', 'BRANCH_PUSH_CONTINUE']` in Milestones 3–5; `['PR_REVIEW', 'BRANCH_PUSH', 'BRANCH_PUSH_CONTINUE']` in Milestone 6+, wiring end-to-end `PR_REVIEW` orchestration and `COMMENT`-only GitHub publishing):
       - `BRANCH_PUSH` / `BRANCH_PUSH_CONTINUE` (`BranchPushHandler`): Keyed by deterministic SHA-256 logical branch-push identity (`repositoryId`, `pushedBranch`, `beforeSha`, `afterSha`) separate from webhook `deliveryId`, bounded by `BRANCH_PUSH_PAGE_SIZE=100`, `MAX_BRANCH_PUSH_PAGES_PER_JOB=2`, and `MAX_BRANCH_PUSH_RECONCILIATION_PASSES=5` (processing budgets, never total PR caps), paginates GitHub stably (`state: 'all'`, `sort: 'created'`, `direction: 'asc'`), executes a page-1 reconciliation pass after initial enumeration deduplicated by `(repositoryId, prNumber)` via `branch_push_discovered_prs` to catch PRs retargeted mid-scan (without GraphQL infrastructure), retrieves current live PR `(baseSha, headSha)` states, supersedes older runs only when the verified SHA pair differs, and **transactionally writes idempotent child `PR_REVIEW` outbox events + checkpoint progress + `BRANCH_PUSH_CONTINUE` continuation events into `review_outbox`** — NEVER calling BullMQ directly for child jobs!
       - `PR_REVIEW`: Verifies cross-installation DB ownership (`M7-001`), enforces per-installation concurrency, claims MySQL `UTC_TIMESTAMP(3)`-authoritative leases with monotonic `leaseVersion` fencing, verifies **both `expectedBaseSha` and `expectedHeadSha`**, retrieves bounded manifest + deterministically selected files pinned to `expectedHeadSha` (safe paths capped at `512` chars, BIDI/encoded-slash rejected `M7-002`), runs Tier-1 syntax-only AST analysis, invokes authorized Gemini review (with invisible/BIDI stripping inside prompt delimiter sanitization `M7-003` and circuit breaker degradation), validates/prioritizes/sanitizes findings (`summaryMarkdown` stored as `MEDIUMTEXT`), re-verifies both SHAs pre-publish, separates definitive rate-limit deferral (`PUBLICATION_RETRYABLE` + BullMQ `review-retry` `Retry-After` backoff) from uncertain outcomes (`PUBLICATION_UNCERTAIN`), and performs strict `createReview` validation + 4-factor reconciled `COMMENT`-only GitHub review publication.

```mermaid
flowchart LR
    GH["GitHub Platform"] -->|"POST /webhooks/github (pull_request + push; Raw Body + HMAC)"| API["API Process (Express.js)"]
    API -->|"1. ACID TX: webhook_deliveries + review_outbox -> 202 Accepted"| DB[("MySQL 8 (Prisma ORM)")]
    API -.->|"2. Best-effort fast-path enqueue (colon-free jobId)"| REDIS[("Redis 7 (BullMQ)")]
    OUTBOX["Shared Outbox Dispatcher (Inside Worker, independent of Redis readiness)"] <-->|"Poll, Lease, Retry & Monitor PR_REVIEW / BRANCH_PUSH / BRANCH_PUSH_CONTINUE"| DB
    OUTBOX -->|"Relay ALL PENDING outbox jobs when Redis reachable"| REDIS
    REDIS -->|"3. Consume PR_REVIEW / BRANCH_PUSH / BRANCH_PUSH_CONTINUE"| WORKER["Worker Consumer (BullMQ Worker)"]
    WORKER -->|"4a. BranchPushHandler: stable pulls.list(state=all) + live PR SHAs -> TX child outbox + checkpoint"| DB
    WORKER <-->|"4b. Atomic Lease Claim / Heartbeat / DB Idempotency (repo,pr,base,head)"| DB
    WORKER -->|"5. Verify expectedBaseSha + expectedHeadSha; Resolve push PRs; Pinned Fetch"| GH
    WORKER -->|"6. Tier-1 Syntax AST Analysis"| STATIC["Analysis Engine (ts.createSourceFile)"]
    WORKER -->|"7. Optional (AI_AUTHORIZED_INSTALLATIONS, store:false, Circuit Breaker)"| GEMINI["Gemini Interactions API (@google/genai 3.7.0)"]
    WORKER -->|"8. Re-Verify Dual SHAs, 4-Factor Reconcile & Publish COMMENT (commit_id)"| GH
```

### 1.1 Module Boundary & Dependency Rules

| Module                 | Responsibility                                                                                                                                                                                                                                      | Allowed Dependencies                                                                        | Forbidden Dependencies                                              |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| `src/config`           | Zod-validated startup env config (budgets, `BRANCH_PUSH_PAGE_SIZE`, `MAX_BRANCH_PUSH_PAGES_PER_JOB`, `AI_AUTHORIZED_INSTALLATIONS` decimal strings, `AI_ALLOW_PRIVATE_REPOS`, `GEMINI_BILLING_TIER` assertion)                                      | `zod`                                                                                       | `api`, `workers`, `modules`, `database`, `queue`                    |
| `src/utils`            | Pino logger (redaction + BigInt safe), error taxonomy, crypto, path safety, Markdown sanitizer, error sanitizer, BigInt serializer                                                                                                                  | `pino`, `node:crypto`, `config`                                                             | `api`, `workers`, `modules`, `database`, `queue`                    |
| `src/types`            | Pure domain DTOs, interfaces, finding/diff contracts, outbox payload union                                                                                                                                                                          | None (or `zod`)                                                                             | Runtime I/O modules                                                 |
| `src/database`         | Prisma client lifecycle, health probe, repositories (deliveries, outbox, branch-push checkpoints, review leases, findings, monitoring queries)                                                                                                      | `@prisma/client`, `config`, `utils`, `types`                                                | `api`, `workers`, `modules/llm`, `modules/github`                   |
| `src/queue`            | Redis/ioredis factory, BullMQ queue setup, colon-free job ID builders, independent outbox dispatcher, installation concurrency limiter                                                                                                              | `bullmq`, `ioredis`, `config`, `database`, `utils`, `types`                                 | `api`, `modules/analysis`, `modules/llm`                            |
| `src/modules/github`   | Webhook HMAC verifier, Octokit App auth, dual-SHA PR fetchers, stable `pulls.list` (`state: 'all'`) queries, rate-limit header parser, bot identity lookup, 4-factor reconciled publisher                                                           | `@octokit/*`, `zod`, `config`, `utils`, `types`                                             | `modules/analysis`, `modules/llm`, `queue`                          |
| `src/modules/analysis` | Deterministic Tier-1 syntax-only AST parser & rules                                                                                                                                                                                                 | `typescript` (syntax AST only), `utils`, `types`                                            | Network SDKs, `database`, `queue`, `modules/llm`, `modules/github`  |
| `src/modules/llm`      | `LlmReviewProvider`, pinned `@google/genai` (`3.7.0`) Interactions adapter (`store: false`), `AI_AUTHORIZED_INSTALLATIONS` gate, non-fatal model availability circuit breaker, prompt builder, Zod schema, token budgeter                           | `@google/genai`, `zod`, `config`, `utils`, `types`                                          | `database`, `queue`, `modules/github`, `modules/analysis`           |
| `src/modules/reviews`  | Orchestrator (leases, dual-SHA checks, reconciliation), `BranchPushHandler` (transactional child outbox + checkpoints; zero direct BullMQ calls), diff parser, deterministic file selector/filter, finding validator, deduplicator, summary builder | `modules/github`, `modules/analysis`, `modules/llm`, `database`, `utils`, `types`           | `api`, direct BullMQ enqueueing from `BranchPushHandler`            |
| `src/api`              | Express app, middleware (raw body, request ID, error handler), routes, controllers                                                                                                                                                                  | `config`, `database`, `queue`, `modules/github` (webhook parser/verifier), `utils`, `types` | `modules/analysis`, `modules/llm`, `modules/reviews` (orchestrator) |
| `src/workers`          | Independent Outbox Dispatcher loop, BullMQ worker lifecycle, concurrency, lease heartbeat, graceful shutdown                                                                                                                                        | `config`, `database`, `queue`, `modules/reviews`, `utils`, `types`                          | `api`                                                               |

---

## 2. Proposed Directory Structure

```text
.
├── AGENTS.md
├── README.md
├── package.json
├── package-lock.json                 # Committed lockfile pinning exact tested dependencies (@google/genai "3.7.0")
├── tsconfig.json
├── tsconfig.build.json
├── eslint.config.mjs
├── .prettierrc
├── .gitignore
├── .env.example
├── docker-compose.yml                # MySQL 8 + Redis 7 (live verification pending until services started)
├── prisma/
│   ├── schema.prisma                 # Includes non-terminal CONTEXT_READY ReviewRunStatus (M3+)
│   └── migrations/
│       ├── 20261204000000_init/
│       ├── 20261205210000_add_review_run_context_ready/
│       └── 20261205230000_add_branch_push_checkpoint_leases/
├── docs/
│   ├── PROJECT_OVERVIEW.md
│   ├── ARCHITECTURE.md
│   └── IMPLEMENTATION_PLAN.md
├── src/
│   ├── api/
│   │   ├── app.ts                    # Express app factory (testable without listening)
│   │   ├── server.ts                 # API entrypoint + graceful shutdown
│   │   ├── routes/
│   │   │   ├── health.routes.ts
│   │   │   └── webhook.routes.ts
│   │   ├── controllers/
│   │   │   ├── health.controller.ts
│   │   │   └── webhook.controller.ts
│   │   └── middleware/
│   │       ├── raw-body.middleware.ts
│   │       ├── request-logger.middleware.ts
│   │       └── error-handler.middleware.ts
│   ├── config/
│   │   ├── env.ts                    # Zod env validation + budgets + AI_AUTHORIZED_INSTALLATIONS parser
│   │   └── supported-events.ts       # Deployed SUPPORTED_EVENT_TYPES capability registry (`[]` M2 -> `['BRANCH_PUSH', 'BRANCH_PUSH_CONTINUE']` M3–M5 -> `['PR_REVIEW', 'BRANCH_PUSH', 'BRANCH_PUSH_CONTINUE']` M6+)
│   ├── database/
│   │   ├── prisma.ts                 # PrismaClient singleton + health check + disconnect
│   │   └── repositories/
│   │       ├── webhook-delivery.repository.ts
│   │       ├── outbox.repository.ts
│   │       ├── branch-push.repository.ts
│   │       └── review-run.repository.ts
│   ├── modules/
│   │   ├── github/
│   │   │   ├── installation.repository.ts  # GitHub installation & repository metadata persistence
│   │   │   ├── webhook-signature.ts  # Timing-safe HMAC-SHA256 verification
│   │   │   ├── webhook-events.ts     # pull_request (incl. edited) & push runtime filtering (refs/heads/*, !deleted)
│   │   │   ├── webhook-acceptance.service.ts # Atomic MySQL webhook TX + best-effort fast-path BullMQ dispatch
│   │   │   ├── github-app.client.ts  # Octokit App auth, installation client factory, 401 refresh & rate-limit classifier
│   │   │   ├── pr-fetcher.ts         # Dual-SHA verified PR metadata, 3,000-cap manifest, stable pulls.list(state=all)
│   │   │   ├── pr-context-fetcher.ts # expectedHeadSha-pinned bounded file contents with safe path validation
│   │   │   └── review-publisher.ts   # Bounded, prioritized, rate-limit aware, 4-factor reconciled COMMENT publisher (M6)
│   │   ├── reviews/
│   │   │   ├── diff-parser.ts        # Unified diff parser (multi-hunk, renames, binary, truncated, malformed)
│   │   │   ├── diff-line-map.ts      # Eligible RIGHT-side comment line maps & hunk range lookup
│   │   │   ├── file-priority.ts      # JS/TS exclusion classifier & production-first lexicographical comparator
│   │   │   ├── file-filter.ts        # Deterministic selection, independent budgets, partial reasons & skip tracking
│   │   │   ├── finding-validator.ts  # Diff-line & redacted-evidence AI validation + rejection counters
│   │   │   ├── deduplicator.ts       # Conservative AI vs static deduplication & SHA-256 AI fingerprints
│   │   │   ├── ai-review-engine.ts   # Standalone M5 AI review pipeline preserving static-only fallback
│   │   │   ├── summary-builder.ts    # Sanitized Markdown summary, partial disclosure & dual-SHA provenance marker (M6)
│   │   │   ├── branch-push.handler.ts# Bounded paginated fan-out writing child PR_REVIEW + BRANCH_PUSH_CONTINUE to review_outbox
│   │   │   └── review-orchestrator.ts# Leases, dual-SHA checks, analysis, reconciliation (M6)
│   │   ├── analysis/
│   │   │   ├── analysis.types.ts     # Standardized ReviewFinding, StaticAnalysisResult & skip-status contracts
│   │   │   ├── ast-parser.ts         # In-process ts.createSourceFile wrapper (no tsconfig/program/typechecker)
│   │   │   ├── diff-finding-filter.ts# RIGHT-side validRightSideLines diff-line intersection & anchoring
│   │   │   ├── evidence-sanitizer.ts # Control-char stripping, bounding & [REDACTED_SECRET] redaction
│   │   │   ├── finding-fingerprint.ts# Deterministic SHA-256 fingerprinting & post-diff deduplication
│   │   │   ├── rule-registry.ts      # Tier-1 SEC001–SEC006 & REL001–REL002 rule registry
│   │   │   ├── rule-engine.ts        # Multi-file isolated AST visitor, diff validation & reporting
│   │   │   ├── index.ts              # Clean analysis module barrel API for future M6 orchestrator
│   │   │   └── rules/                # Pure syntax-only security & reliability rule visitors
│   │   └── llm/
│   │       ├── ai.types.ts           # Provider-free AI domain contracts & rejection counters
│   │       ├── llm-provider.interface.ts # Provider-agnostic LLM interface & abortable metadata contracts
│   │       ├── gemini-availability.ts# Non-fatal models.get probe, circuit breaker, Retry-After & single-flight HALF_OPEN
│   │       ├── gemini.provider.ts    # @google/genai ("3.7.0") client.interactions.create (store:false, zero tools)
│   │       ├── ai-authorization.ts   # AI_AUTHORIZED_INSTALLATIONS + AI_ALLOW_PRIVATE_REPOS + paid tier gate
│   │       ├── secret-redaction.ts   # Canonical SEC001 pattern redaction across PR metadata, diffs & code
│   │       ├── prompt-builder.ts     # system_instruction isolation & <untrusted_pr_data> boundary escaping
│   │       ├── response-schema.ts    # Strict Zod validation & simple JSON Schema for response_format
│   │       └── token-budget.ts       # Independent MAX_AI_INPUT_CHARS & MAX_TOTAL_AI_INPUT_TOKENS allocator
│   ├── queue/
│   │   ├── redis.ts                  # ioredis connection factory + health probe
│   │   ├── ai-health-store.ts        # Shared Redis TTL snapshot propagating Worker AI health to API /health/ready
│   │   ├── review-queue.ts           # BullMQ queue config & colon-free jobId / idempotencyKey builders
│   │   ├── installation-limiter.ts   # Fail-closed Redis TIME Lua installation limiter (ownership check, renewal, cancel grace)
│   │   └── queue-events.ts           # Structured job lifecycle logging
│   ├── services/
│   │   └── shutdown.service.ts       # Shared SIGINT/SIGTERM graceful shutdown coordinator
│   ├── utils/
│   │   ├── logger.ts                 # Pino logger (secret redaction + BigInt safe)
│   │   ├── errors.ts                 # RetryableError, NonRetryableError, RateLimitError, AppError hierarchy
│   │   ├── error-sanitizer.ts        # Structured secret-aware fail-closed sanitizer (reusing secret-patterns.ts)
│   │   ├── redis-url.ts              # Production rediss:// TLS, auth & cert-verification validator
│   │   ├── diff-syntax-provenance.ts # Shared pure syntax-only deleted-vs-added LCS provenance engine (used by analysis & reviews)
│   │   ├── markdown-sanitizer.ts     # HTML escape, URL removal, @mention neutralization, dynamic fences & BIDI strip
│   │   ├── secret-patterns.ts        # Shared canonical Tier-1 SEC001 regexes & bounded secret redaction
│   │   ├── bigint.ts                 # BigInt <-> decimal string boundary helpers
│   │   ├── crypto.ts                 # SHA-256 fingerprinting & timing-safe helpers
│   │   └── path-safety.ts            # Path normalization, traversal & manifest validation
│   ├── workers/
│   │   ├── outbox-dispatcher.ts      # Independent MySQL outbox polling/leasing loop + telemetry
│   │   ├── branch-push-recovery.ts   # Periodic MySQL recovery scheduler for exhausted FAILED_RETRYABLE / stale IN_PROGRESS checkpoints
│   │   ├── review.processor.ts       # BullMQ job handler (PR_REVIEW, BRANCH_PUSH, BRANCH_PUSH_CONTINUE)
│   │   └── review.worker.ts          # Worker entrypoint: outbox loop, branch-push recovery loop, BullMQ consumer & shutdown
│   └── types/
│       ├── review.types.ts
│       ├── diff.types.ts
│       └── finding.types.ts
└── tests/
    ├── unit/
    ├── integration/
    ├── e2e/
    ├── evaluation/                   # Independent Static & AI accuracy evaluation runner & gates
    ├── smoke/                        # Opt-in synthetic-input Gemini model smoke test (excluded from default CI)
    └── fixtures/
```

---

## 3. Database Design (MySQL 8 + Prisma ORM)

### 3.1 Core Data Modeling Rules

- **64-bit GitHub Identifiers (`BigInt`)**: `installationId`, `githubRepoId`, `githubReviewId`, and `githubCommentId` exceed 32-bit signed `INT` and MUST use `BIGINT` (`BigInt` in Prisma).
- **BigInt Serialization Policy**: Because JavaScript `JSON.stringify()` throws `TypeError` on native `bigint`:
  - All HTTP JSON responses, BullMQ job payloads, `review_outbox.payloadJson`, and Pino log entries MUST convert `bigint` to decimal strings (`value.toString()`) via `src/utils/bigint.ts` before serialization.
  - Inbound BullMQ/outbox payloads and `AI_AUTHORIZED_INSTALLATIONS` validate numeric-string IDs via Zod `/^\d+$/` and convert back to `bigint` at the repository boundary.
- **Webhook Delivery Nullability**: `ping` events, unmapped events, `push` events (`prNumber` is null), and installation-only events do NOT always carry pull request numbers, base/head SHAs, or an existing `repositories` row. Therefore, `action`, `installationId`, `githubRepoId`, `repositoryDbId`, `prNumber`, `baseSha`, and `headSha` on `webhook_deliveries` are **nullable**.
- **Outbox Multiplicity & Child Idempotency**:
  - Because one `BRANCH_PUSH` webhook delivery spawns a checkpointed root job, zero-or-more child `PR_REVIEW` outbox events, and zero-or-more `BRANCH_PUSH_CONTINUE` outbox events, `review_outbox.webhookDeliveryId` is **nullable and non-unique**, while **`idempotencyKey` is `UNIQUE`** across `review_outbox`:
    - Root `PR_REVIEW` outbox row: `pr_root_<sha256(jobId)>` (deterministic over `(githubRepoId, prNumber, expectedBaseSha, expectedHeadSha)` so concurrent duplicate deliveries coalesce to `DEDUPLICATED`)
    - Root `BRANCH_PUSH` outbox row: `push_<parentPushId>`
    - Child `PR_REVIEW` outbox row: SHA-256 / deterministic key over `(parentPushIdentity, githubRepoId, prNumber, expectedBaseSha, expectedHeadSha)`
    - Continuation `BRANCH_PUSH_CONTINUE` outbox row: deterministic key over `(parentPushIdentity, reconciliationPass, nextPage)`
  - `review_outbox.jobId` is **indexed (non-unique)** so duplicate child inserts across distinct parents or retries never crash MySQL transactions; BullMQ deduplicates active/waiting jobs by `jobId`, and `review_runs` enforces independent DB idempotency.
- **Mandatory Review-Run Uniqueness & Independent DB Idempotency**:
  - `review_runs` enforces **`@@unique([repositoryId, prNumber, baseSha, headSha])`** so every unique `(baseSha, headSha)` baseline receives its own durable review record.
  - Database-level idempotency operates completely independently of BullMQ job IDs.

### 3.2 Entity-Relationship Diagram

```mermaid
erDiagram
    GITHUB_INSTALLATIONS ||--o{ REPOSITORIES : owns
    REPOSITORIES ||--o{ REVIEW_RUNS : has
    REVIEW_RUNS ||--o{ REVIEW_FINDINGS : produces
    REPOSITORIES ||--o{ WEBHOOK_DELIVERIES : references
    WEBHOOK_DELIVERIES ||--o{ REVIEW_OUTBOX : triggers
    REPOSITORIES ||--o{ BRANCH_PUSH_CHECKPOINTS : tracks
    BRANCH_PUSH_CHECKPOINTS ||--o{ REVIEW_OUTBOX : spawns
    BRANCH_PUSH_CHECKPOINTS ||--o{ BRANCH_PUSH_DISCOVERED_PRS : deduplicates
    REPOSITORIES ||--o{ BRANCH_PUSH_DISCOVERED_PRS : references

    GITHUB_INSTALLATIONS {
        int id PK
        bigint installationId UK
        string accountLogin
        string accountType
        string status
        datetime createdAt
        datetime updatedAt
    }

    REPOSITORIES {
        int id PK
        bigint githubRepoId UK
        int installationDbId FK
        string owner
        string name
        string fullName UK
        boolean isPrivate
        string defaultBranch
        datetime createdAt
        datetime updatedAt
    }

    WEBHOOK_DELIVERIES {
        int id PK
        string deliveryId UK
        string eventName
        string action "nullable"
        bigint installationId "nullable"
        bigint githubRepoId "nullable"
        int repositoryDbId FK "nullable"
        int prNumber "nullable"
        string baseSha "nullable"
        string headSha "nullable"
        enum status
        int duplicateHitCount
        string rejectionReason "nullable, sanitized"
        datetime receivedAt
        datetime processedAt "nullable"
    }

    BRANCH_PUSH_CHECKPOINTS {
        int id PK
        string parentPushId UK "SHA-256(repo, branch, beforeSha, afterSha)"
        int webhookDeliveryId FK
        int repositoryId FK
        bigint installationId
        string pushedBranch
        string beforeSha
        string afterSha
        enum phase "INITIAL | RECONCILIATION"
        int reconciliationPass
        int nextPage
        int pagesProcessed
        int prsDiscovered
        int prsEligible
        int newPrsInCurrentPass
        int childEventsInserted
        int duplicateChildSuppressed
        int rateLimitDelays
        boolean hasMore
        enum status
        string lastError "nullable, sanitized"
        datetime completedAt "nullable"
        datetime createdAt
        datetime updatedAt
    }

    BRANCH_PUSH_DISCOVERED_PRS {
        int id PK
        int checkpointId FK
        int repositoryId FK
        int prNumber
        datetime createdAt
    }

    REVIEW_OUTBOX {
        int id PK
        int webhookDeliveryId FK "nullable, non-unique"
        string parentPushId FK "nullable"
        enum eventType "PR_REVIEW | BRANCH_PUSH | BRANCH_PUSH_CONTINUE"
        string idempotencyKey UK
        string jobId "indexed, non-unique"
        json payloadJson
        enum status
        int attempts
        datetime nextAttemptAt
        string lockedBy "nullable"
        datetime lockedUntil "nullable"
        string lastError "nullable, sanitized"
        datetime dispatchedAt "nullable"
        datetime createdAt
        datetime updatedAt
    }

    REVIEW_RUNS {
        int id PK
        int repositoryId FK
        int prNumber
        string baseSha "part of 4-col unique"
        string headSha "part of 4-col unique"
        string prTitle
        enum status
        enum aiStatus
        string workerId "nullable"
        datetime leaseExpiresAt "nullable"
        int attemptCount
        datetime publishAttemptedAt "nullable"
        string supersededByBaseSha "nullable"
        string supersededByHeadSha "nullable"
        int filesTotal
        int filesReviewed
        int filesSkipped
        boolean isPartial
        json partialReasonsJson "nullable"
        text summaryMarkdown "nullable"
        bigint githubReviewId "nullable"
        string errorCode "nullable"
        string errorMessage "nullable, sanitized"
        datetime startedAt "nullable"
        datetime completedAt "nullable"
        datetime createdAt
        datetime updatedAt
    }

    REVIEW_FINDINGS {
        int id PK
        int reviewRunId FK
        string fingerprint
        enum source
        string ruleId "nullable"
        string filePath
        int line
        int endLine "nullable"
        enum severity
        enum category
        string title
        text description
        text evidence
        text recommendation
        float confidence "nullable"
        boolean inlineEligible
        boolean publishedInline
        bigint githubCommentId "nullable"
        datetime createdAt
    }
```

### 3.3 Explicit Enums & State Transitions

#### `WebhookDeliveryStatus`

- `ACCEPTED`: Signature verified, eligible `pull_request` or branch `push` event persisted atomically alongside a `PENDING` `review_outbox` row (returns `HTTP 202`).
- `QUEUED`: Initial root outbox payload successfully enqueued into BullMQ (`dispatchedAt` recorded).
- `IGNORED`: Signature verified, unsupported event/action, `ping`, non-base `pull_request.edited`, tag push (`!ref.startsWith('refs/heads/')`), deleted branch (`deleted === true`), or skipped draft PR.
- `DEDUPLICATED`: Signature verified for a **distinct `deliveryId`** whose logical branch-push identity (`parentPushId = sha256(githubRepoId, pushedBranch, beforeSha, afterSha)`) already has an authoritative `branch_push_checkpoints` row. Persisted immediately in this terminal state with `processedAt = NOW(3)` (never left in `ACCEPTED`), creating **no** second checkpoint and **no** second root `BRANCH_PUSH` outbox row, while preserving the original delivery, checkpoint, and root outbox event as authoritative (returns `200 OK`, `status: "deduplicated"`).
- `FAILED`: Signature verified, post-acceptance permanent validation or permanent outbox dispatch failure (`rejectionReason` sanitized).
- _Retry vs. Logical-Duplicate Handling_:
  - **Same `deliveryId` retried**: If `status IN ('QUEUED', 'IGNORED', 'DEDUPLICATED', 'FAILED')`, increment `duplicateHitCount` and return `200 OK` (`status: "duplicate"`). If still `ACCEPTED` (`outbox = PENDING`), retry triggers best-effort fast-path dispatch and returns `202 Accepted`.
  - **Distinct `deliveryId` with existing `parentPushId`**: Treated separately from same-`deliveryId` retries — persisted directly as terminal `DEDUPLICATED` (`processedAt` set) so original audit records stay intact and no new delivery stays stranded in `ACCEPTED`.

#### `OutboxEventType` & `OutboxStatus`

- `OutboxEventType`: `PR_REVIEW` | `BRANCH_PUSH` | `BRANCH_PUSH_CONTINUE`
- `OutboxStatus` transitions:
  - `PENDING` -> `DISPATCHED` (BullMQ enqueue confirmed; updates parent `webhook_deliveries.status = 'QUEUED'` if root event)
  - `PENDING` -> `PENDING` (transient enqueue/Redis failure: `attempts++`, exponential `nextAttemptAt`, sanitized `lastError`, lease released)
  - `PENDING` -> `FAILED_PERMANENT` (`attempts >= MAX_OUTBOX_ATTEMPTS`; updates parent delivery/checkpoint if root)

#### `BranchPushStatus`

- `IN_PROGRESS` -> `COMPLETED` (ONLY after completing initial bounded enumeration AND a page-1 `RECONCILIATION` scan through the final page with `newPrsInCurrentPass === 0`; never silently mark `COMPLETED` while discovered work is missing)
- `IN_PROGRESS` -> `FAILED_RETRYABLE` -> `IN_PROGRESS` (e.g., transient GitHub outage, rate limit, or hitting `MAX_BRANCH_PUSH_RECONCILIATION_PASSES` while `newPrsInCurrentPass > 0`; preserves checkpoint identity, existing `reconciliationPass`, `branch_push_discovered_prs` history, child `PR_REVIEW` outbox idempotency, and resumes remaining `nextPage` or re-sweeps from `nextPage = 1` via BullMQ retry / `scheduleRetryRecoveryInTx` without duplicating child work)
- `IN_PROGRESS` -> `FAILED_PERMANENT` (non-retryable `404`/`401`/`403` permission revoked or max attempts exhausted, committed ONLY by an active lease holder enforcing mandatory `(workerId, leaseVersion)` and `leaseExpiresAt > UTC_TIMESTAMP(3)` in MySQL; expired workers are fenced cleanly even before takeover so checkpoints stay recoverable)
- **Authoritative Clock & Lease Boundary (`branch_push_checkpoints`)**: All MySQL checkpoint lease claims, renewals, releases, rate-limit updates, failure transitions, page-commit fencing checks, and `BranchPushRecoveryScheduler` scans evaluate time strictly in MySQL using `UTC_TIMESTAMP(3)`, `DATE_ADD`, and `DATE_SUB` (never application clocks). **A worker's authority to mutate a branch-push checkpoint ends when its database lease expires (`leaseExpiresAt <= UTC_TIMESTAMP(3)`), even if no replacement worker has claimed the checkpoint yet.**

#### `ReviewRunStatus` & Transitions

- `PENDING` -> `PROCESSING` (atomic conditional lease claim sets `workerId`, `leaseExpiresAt`, `attemptCount++`)
- `PROCESSING` -> `SUPERSEDED` (verified live `pr.base.sha` or `pr.head.sha` differs from `(expectedBaseSha, expectedHeadSha)`, or replacement run exists for `(repositoryId, prNumber)` with newly verified differing SHAs; `supersededByBaseSha` and `supersededByHeadSha` recorded; no GitHub review published)
- `PROCESSING` -> `SKIPPED` (no supported JS/TS changes after deterministic filtering)
- `PROCESSING` -> `COMPLETED` (all stages succeeded + GitHub `COMMENT` review persisted)
- `PROCESSING` -> `PARTIAL_COMPLETED` (static analysis & GitHub publication succeeded, while AI failed/degraded/disabled/unauthorized or PR coverage was bounded/truncated by independent budgets)
- `PROCESSING` -> `FAILED_RETRYABLE` (transient GitHub/Redis/DB error before publish; eligible for lease re-claim if `attemptCount < MAX_REVIEW_ATTEMPTS`)
- `PROCESSING` -> `FAILED_PERMANENT` (non-retryable `401`/`403`/`404`/`422` or max attempts exhausted)
- `PROCESSING` -> `PUBLICATION_UNCERTAIN` (`publishAttemptedAt` set, `pulls.createReview` timed out or MySQL commit failed after GitHub call; reconciles via `pulls.listReviews` checking all 4 verification factors upon re-claim!)
- `PROCESSING` (expired `leaseExpiresAt < NOW()`) -> `PROCESSING` (reclaimed by healthy worker; reconciles first if `publishAttemptedAt` was set)

#### `AiAnalysisStatus`

- `PENDING` | `SUCCESS` | `FAILED` | `DISABLED` (`AI_REVIEW_ENABLED=false`) | `SKIPPED` (installation not in `AI_AUTHORIZED_INSTALLATIONS`, private repo blocked by `AI_ALLOW_PRIVATE_REPOS=false`, AI availability circuit breaker open/degraded, or zero eligible JS/TS files).

---

## 4. Transactional Outbox, Dispatcher Independence, Job IDs & API Endpoints

### 4.1 Transactional Outbox Sequence & Response Semantics

Because GitHub does **not** guarantee automatic redelivery of failed webhook HTTP responses, durability MUST succeed inside the initial webhook acceptance transaction:

1. **Verify Signature & Schema**: Validate `X-Hub-Signature-256` over the raw `Buffer` using `crypto.timingSafeEqual`, validate headers, and parse payload via Zod. Reject invalid requests (`401`/`400`) before touching MySQL or Redis.
2. **Durable Backpressure Check**: If pending outbox count exceeds `MAX_OUTBOX_PENDING` (or MySQL is unreachable), return **`503 Service Unavailable`** with `Retry-After`.
3. **Atomic MySQL Acceptance Transaction**:
   - Check `webhook_deliveries` by `deliveryId`:
     - If existing and `status IN ('QUEUED', 'IGNORED', 'DEDUPLICATED', 'FAILED')`: increment `duplicateHitCount` and return `200 OK` (`status: "duplicate"`).
     - If existing and `status === 'ACCEPTED'` (`review_outbox.status === 'PENDING'`): load the pending outbox record (never discard undelivered work!) and proceed to step 4, returning **`202 Accepted`**.
   - If new eligible `pull_request` or branch `push` event (`ref.startsWith('refs/heads/') && deleted === false`):
     - Upsert `github_installations` & `repositories` metadata.
     - For `PR_REVIEW`: check `review_outbox` by `pr_root_<sha256(jobId)>` and active/completed `review_runs` by `(repositoryId, prNumber, baseSha, headSha)`; if already tracked, persist `webhook_deliveries` in terminal `DEDUPLICATED` (`200 OK`, `status: "deduplicated"`). Otherwise insert `webhook_deliveries` (`status = 'ACCEPTED'`) and root `review_outbox` (`eventType = 'PR_REVIEW'`, `idempotencyKey = 'pr_root_' + sha256(jobId)`, `status = 'PENDING'`, deterministic colon-free `jobId`, `payloadJson` with BigInt strings).
     - For `BRANCH_PUSH`: compute deterministic SHA-256 **logical branch-push identity** `parentPushId = sha256(githubRepoId, pushedBranch, beforeSha, afterSha)` (separate from `deliveryId`), and check `branch_push_checkpoints` by `parentPushId`:
       - **If `branch_push_checkpoints` already exists for `parentPushId`** (new `deliveryId`, same logical push): insert `webhook_deliveries` directly in terminal **`DEDUPLICATED`** state (`processedAt = NOW(3)`, `rejectionReason = 'coalesced_into_parent_push:' + parentPushId`). Do NOT leave it in `ACCEPTED`, do NOT create a second checkpoint, and do NOT insert a second root `BRANCH_PUSH` outbox record — preserve the original delivery, checkpoint, and its root `review_outbox` event as authoritative, and return **`200 OK`** (`status: "deduplicated"`).
       - **If new logical push**: insert `webhook_deliveries` (`status = 'ACCEPTED'`), initialize `branch_push_checkpoints` (`parentPushId`, `beforeSha`, `afterSha`, `phase = 'INITIAL'`, `reconciliationPass = 0`, `nextPage = 1`, `status = 'IN_PROGRESS'`), AND insert root `review_outbox` (`eventType = 'BRANCH_PUSH'`, `idempotencyKey = 'push_' + parentPushId`, `jobId = 'pr_push_r' + githubRepoId + '_p' + parentPushId`).
   - **If this MySQL transaction fails**: return **`503 Service Unavailable`** (durable acceptance failed).
4. **Return `HTTP 202` + Capability-Aware Best-Effort Fast-Path Dispatch**:
   - Once the MySQL transaction commits, check `SUPPORTED_EVENT_TYPES`:
     - **Event type NOT currently enabled**: Keep `review_outbox.status = 'PENDING'` and `webhook_deliveries.status = 'ACCEPTED'` in MySQL and return **`202 Accepted`** (`status: "accepted_pending_dispatch"`) without calling BullMQ.
     - **Event type enabled**: Attempt best-effort fast-path `reviewQueue.add(eventType, payload, { jobId })`:
       - **Fast-Path Success**: Update `review_outbox.status = 'DISPATCHED'` and `webhook_deliveries.status = 'QUEUED'`. Return **`202 Accepted`** (`status: "queued"`).
       - **Fast-Path Redis Failure**: Log warning metadata (never return `503`!), keep `review_outbox.status = 'PENDING'`, keep `webhook_deliveries.status = 'ACCEPTED'`, and **still return `202 Accepted`** (`status: "accepted_pending_dispatch"`).
   - **Post-Enqueue DB Update Failure**: `review_outbox` stays `PENDING`; the Outbox Dispatcher later re-enqueues `jobId` (deduplicated by BullMQ) and marks it `DISPATCHED`.

### 4.2 Capability-Aware Outbox Dispatcher Independence & Monitoring

- **Sole Enqueue Mechanism for All Event Types**: `review_outbox` is the sole durable job-creation mechanism for **`PR_REVIEW`**, **`BRANCH_PUSH`**, and **`BRANCH_PUSH_CONTINUE`**. `BranchPushHandler` MUST NOT enqueue child jobs directly into BullMQ.
- **Worker-Resident & Redis-Independent**: The Outbox Dispatcher (`src/workers/outbox-dispatcher.ts`) runs inside `src/workers/review.worker.ts` on its own non-overlapping timer loop **independently of BullMQ `Worker` initialization and Redis readiness**, filtering SQL queries strictly to `SUPPORTED_EVENT_TYPES` so deferred unsupported event types stay `PENDING` without starving supported items or causing rapid polling loops.
- **Required Monitoring Metrics** (emitted in structured Worker telemetry & exposed in `/health/ready` diagnostics):
  - **Outbox & Lease Health**: `pendingCount`, `supportedPendingCount`, `deferredUnsupportedPendingCount`, `oldestPendingAgeSeconds`, `oldestSupportedPendingAgeSeconds`, `failedAttempts`, `expiredLeases` (expired `review_outbox` & `review_runs` leases).
  - **Branch-Push Fan-Out Progress**: `prsDiscovered`, `prsEligible`, `childOutboxEventsInserted`, `duplicateChildEventsSuppressed`, `pagesProcessed`, `pagesRemaining` (or active `hasMore` checkpoints), `continuationEventsPending`, and `rateLimitDelays`.

### 4.3 Colon-Free Deterministic BullMQ Job IDs

All BullMQ jobs MUST use colon-free, non-numeric deterministic IDs (`!/^\d+$/.test(id)` and `!id.includes(':')`):

- **PR Review Job (`PR_REVIEW`)**:
  ```text
  pr_review_r<githubRepoId>_p<prNumber>_b<baseSha>_h<headSha>
  ```
- **Branch Push Initial Job (`BRANCH_PUSH`)**:
  ```text
  pr_push_r<githubRepoId>_p<sha256(githubRepoId, pushedBranch, beforeSha, afterSha)>
  ```
- **Branch Push Continuation Job (`BRANCH_PUSH_CONTINUE`)**:
  ```text
  pr_push_cont_r<githubRepoId>_p<parentHash12>_ps<reconciliationPass>_pg<nextPage>
  ```

### 4.4 API Endpoints

#### `GET /health/live`

- Returns `200 OK` `{ "status": "ok", "service": "api", "uptimeSeconds": ..., "timestamp": ... }`.

#### `GET /health/ready`

- Checks MySQL (`SELECT 1`), Redis (`PING`), outbox & branch-push telemetry (`pendingCount`, `oldestPendingAgeSeconds`, `failedAttempts`, `expiredLeases`, `continuationEventsPending`, `rateLimitDelays`), and Worker-published AI availability health (`src/queue/ai-health-store.ts`) within bounded timeouts.
  - Worker publishes sanitized `AiHealthState` snapshots (`enabled`, `status`, `model`, `circuitState`, `lastVerifiedAt`, `nextRetryAt`, `lastErrorCode`, `updatedAt` — zero prompts, credentials, or raw errors) into Redis with bounded TTL (`90s`, refreshed every `45s` and on every state transition).
  - API reads the snapshot via `readAiHealthSnapshot`: `AI_REVIEW_ENABLED=false` always returns `disabled`; missing, malformed, stale (`> 120s`), model-mismatched, or Redis-unreadable snapshots when enabled report **`degraded`** (`UNINITIALIZED`) rather than falsely reporting `'healthy'`.
- Returns **`200 OK`** when MySQL and Redis are healthy (even if AI is `degraded`, because static reviews remain operational!), or **`503 Service Unavailable`** if MySQL or Redis is unreachable.

#### `POST /webhooks/github`

- Mounted behind strict framing validation (`Content-Encoding` empty/`identity` only, `Content-Type: application/json` utf-8 only; `415 UNSUPPORTED_MEDIA_TYPE` otherwise), concurrency admission (`MAX_CONCURRENT_WEBHOOK_REQUESTS`, default `20`), weighted in-flight byte reservation (`MAX_WEBHOOK_INFLIGHT_BYTES`, default `104857600` / 100 MiB — reserving validated `Content-Length` or `MAX_WEBHOOK_BODY_BYTES` when `Content-Length` is absent/`chunked`, returning `503` + `Retry-After: 5`), early `Content-Length` check (`413`), and `express.raw({ inflate: false, type: () => true, limit: MAX_WEBHOOK_BODY_BYTES })` **before** any global `express.json()` parser (guarded by HTTP server `requestTimeout = 30000ms` / `headersTimeout = 10000ms`).
- Required headers: `X-GitHub-Event`, `X-GitHub-Delivery`, `X-Hub-Signature-256` (signature verified against raw `Buffer` first before reading event/delivery headers or parsing JSON).

| Status                       | Condition                                                                                                                                                                                   | Body Summary                                                                                                                                |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `202 Accepted`               | Verified signature + durable MySQL TX committed (fast-path queued OR pending outbox dispatch, including retried `ACCEPTED` deliveries)                                                      | `{ "accepted": true, "deliveryId": "...", "jobId": "pr_review_r..." \| "pr_push_r...", "status": "queued" \| "accepted_pending_dispatch" }` |
| `200 OK`                     | Verified signature + `ping` event                                                                                                                                                           | `{ "accepted": true, "deliveryId": "...", "status": "pong" }`                                                                               |
| `200 OK`                     | Verified signature + duplicate `deliveryId` already `QUEUED` / `IGNORED` / `DEDUPLICATED` / `FAILED`                                                                                        | `{ "accepted": true, "deliveryId": "...", "status": "duplicate" }`                                                                          |
| `200 OK`                     | Verified signature + new `deliveryId` coalesced onto existing logical branch push (`parentPushId` checkpoint exists) or active PR `(repo,pr,base,head)`                                     | `{ "accepted": true, "deliveryId": "...", "status": "deduplicated" }`                                                                       |
| `200 OK`                     | Verified signature + unsupported event/action, non-base `edited`, tag push (`!refs/heads/`), deleted branch (`deleted === true`), or draft PR                                               | `{ "accepted": false, "deliveryId": "...", "status": "ignored", "reason": "..." }`                                                          |
| `400 Bad Request`            | Missing/invalid event or delivery headers after valid signature, invalid `Content-Length`, or invalid JSON/Zod schema                                                                       | `{ "error": { "code": "VALIDATION_ERROR", "message": "..." } }`                                                                             |
| `401 Unauthorized`           | Missing or invalid `X-Hub-Signature-256`                                                                                                                                                    | `{ "error": { "code": "INVALID_SIGNATURE", "message": "..." } }`                                                                            |
| `413 Payload Too Large`      | Body > `MAX_WEBHOOK_BODY_BYTES` (default `26214400` / 25 MiB)                                                                                                                               | `{ "error": { "code": "PAYLOAD_TOO_LARGE", "message": "..." } }`                                                                            |
| `415 Unsupported Media Type` | Compressed `Content-Encoding` (`gzip`, `br`, etc.) or non-JSON `Content-Type`                                                                                                               | `{ "error": { "code": "UNSUPPORTED_MEDIA_TYPE", "message": "..." } }`                                                                       |
| `503 Service Unavailable`    | Durable acceptance failed (MySQL unavailable or `MAX_OUTBOX_PENDING` backpressure exceeded) OR `MAX_CONCURRENT_WEBHOOK_REQUESTS` / `MAX_WEBHOOK_INFLIGHT_BYTES` exceeded (`Retry-After: 5`) | `{ "error": { "code": "SERVICE_UNAVAILABLE", "message": "..." } }`                                                                          |

---

## 5. GitHub App Permissions & Webhook Requirements

- **Repository Permissions**: `Metadata: Read-only`, `Contents: Read-only`, `Pull requests: Read & Write`.
- **Webhook Subscriptions**:
  - `pull_request`: actions `opened`, `synchronize`, `reopened`, `ready_for_review`, and **`edited`** (specifically when `changes.base` indicates base-branch retargeting).
  - `push`: **GitHub subscribes globally to the `push` event without ref-level subscription filters**. At runtime, `webhook-events.ts` processes **only** payloads satisfying **`ref.startsWith('refs/heads/') && deleted === false`**, ignoring tag pushes (`refs/tags/*`) and deleted branches (`deleted === true`), and handling force pushes (`forced === true`) cleanly using the current `after` SHA.
- **Draft PR Policy**: When `pull_request.draft === true` and `REVIEW_DRAFT_PRS=false` (default), verify signature, persist `webhook_deliveries` (`status = 'IGNORED'`, `rejectionReason = 'draft_pr'`), and return `200 OK`.

---

## 6. Bounded Branch-Push Fan-Out, Commit Consistency & Review Flow

```mermaid
sequenceDiagram
    autonumber
    participant GH as GitHub
    participant API as API Server
    participant DB as MySQL (Prisma)
    participant OUT as Shared Outbox Dispatcher
    participant Q as Redis (BullMQ)
    participant BPH as BranchPushHandler (Worker)
    participant W as Review Consumer (Worker)
    participant AI as Gemini Interactions API

    Note over GH,API: Base-Branch Push (refs/heads/*, deleted=false)
    GH->>API: POST /webhooks/github (push)
    API->>DB: ACID TX: delivery + BRANCH_PUSH outbox + checkpoint(nextPage=1) -> 202
    OUT->>DB: Independent poll & lease PENDING outbox rows
    OUT->>Q: Enqueue BRANCH_PUSH / BRANCH_PUSH_CONTINUE / PR_REVIEW

    Q->>BPH: Consume BRANCH_PUSH / BRANCH_PUSH_CONTINUE (max 2 pages/job, 100/page)
    BPH->>GH: 1a. pulls.list(state=all, base=branch, sort=created, direction=asc, per_page=100, page=nextPage)
    BPH->>GH: 1b. Filter open PRs on target branch; fetch current PR state (actual baseSha & headSha)
    BPH->>DB: 2-4. Single ACID TX per page: supersede drifted runs + insert idempotent child PR_REVIEW outbox + update checkpoint + insert BRANCH_PUSH_CONTINUE (if hasMore)
    Note over BPH,OUT: BranchPushHandler NEVER calls BullMQ directly; Outbox Dispatcher relays child jobs & continuation!

    Q->>W: Consume child/direct PR_REVIEW (expectedBaseSha, expectedHeadSha)
    W->>Q: Check per-installation concurrency limit
    W->>DB: Atomic lease claim (repoId, prNumber, baseSha, headSha)
    W->>GH: pulls.get -> verify base.sha === expectedBaseSha && head.sha === expectedHeadSha
    alt Base or Head SHA drifted
        W->>DB: Mark review_run SUPERSEDED (supersededByBaseSha, supersededByHeadSha)
    else Exact Base & Head SHAs match
        W->>GH: Fetch manifest (<= MAX_CHANGED_FILES_MANIFEST, 3000 cap) & pinned contents (ref=expectedHeadSha)
        W->>W: Deterministic select (prod->test->POSIX <= MAX_FILES_ANALYZED), diff parse, Tier-1 AST
        opt AI_REVIEW_ENABLED && AI_AUTHORIZED_INSTALLATIONS && Tier & Circuit Breaker OK
            W->>AI: interactions.create (store:false, system_instruction, untrusted delimiters)
            AI-->>W: Zod-validated JSON findings (or degrade on error)
        end
        W->>W: Validate lines, prioritize top N inline, sanitize Markdown, disclose partial coverage
        W->>GH: pulls.get -> re-verify base.sha === expectedBaseSha && head.sha === expectedHeadSha
        W->>DB: Set publishAttemptedAt = NOW()
        W->>GH: Reconcile if uncertain (4 factors) -> pulls.createReview (commit_id: expectedHeadSha)
        W->>DB: Save findings + githubReviewId + COMPLETED / PARTIAL_COMPLETED
    end
```

### 6.1 Bounded Branch-Push Fan-Out & Stable GitHub Pagination

1. **No Permanent PR Drop Cap**: Do NOT impose a hard total limit on the number of PRs that can receive replacement reviews after a base-branch push. Instead, bound per-job execution using:
   - `BRANCH_PUSH_PAGE_SIZE=100`
   - `MAX_BRANCH_PUSH_PAGES_PER_JOB=2`
2. **Why `state: 'all'`, `sort: 'created'`, `direction: 'asc'`**:
   - Using `pulls.list({ state: 'all', base: pushedBranch, sort: 'created', direction: 'asc', per_page: BRANCH_PUSH_PAGE_SIZE, page: persistedNextPage })` prevents **pagination drift**.
   - If `state: 'open'` were used across multi-page enumeration, closing or merging any PR on page `k` would shift all subsequent open PRs backward by one position, causing page `k + 1` to silently skip PRs across page boundaries. With `state: 'all'` ordered by immutable `created asc`, existing record positions remain stable even when PRs close mid-fan-out.
   - Returned entries are filtered client-side to currently `open` PRs whose `pr.base.ref === pushedBranch` (skipping drafts when `REVIEW_DRAFT_PRS=false`).
   - **Pagination Drift Due to Mid-Scan Base-Branch Retargeting & Mandatory Reconciliation Pass**: While `state: 'all'` prevents closed PRs from shifting offsets, GitHub evaluates the `base: pushedBranch` query dynamically; if an open PR on an earlier page is retargeted away from `pushedBranch`, subsequent entries shift backward and can be missed across page boundaries. Therefore, `BranchPushHandler` does **not** introduce GraphQL infrastructure; instead it runs a **Reconciliation Pass**:
     1. Complete initial bounded enumeration (`phase = 'INITIAL'`, `reconciliationPass = 0`).
     2. Upon reaching the final page of initial enumeration, reset `nextPage = 1`, transition to `phase = 'RECONCILIATION'`, increment `reconciliationPass` (`1`), reset `newPrsInCurrentPass = 0`, and emit a `BRANCH_PUSH_CONTINUE` outbox event (`ps1_pg1`).
     3. On each reconciliation page, deduplicate discovered candidates by **`(repositoryId, prNumber)`** via `branch_push_discovered_prs` (`createMany({ skipDuplicates: true })`). Insert missing eligible child `PR_REVIEW` outbox events transactionally (`review_outbox.idempotencyKey`) and increment `newPrsInCurrentPass`.
     4. When a reconciliation pass reaches the final page: if `newPrsInCurrentPass > 0`, schedule another pass from page `1` (`reconciliationPass + 1`) up to `MAX_BRANCH_PUSH_RECONCILIATION_PASSES` (default `5`); if that ceiling is reached while `newPrsInCurrentPass > 0`, mark `FAILED_RETRYABLE` (retaining checkpoint identity, `reconciliationPass`, `branch_push_discovered_prs`, and child outbox idempotency while rewinding `nextPage = 1` & `newPrsInCurrentPass = 0` — or retaining remaining mid-pass `nextPage` on mid-pass failures — so retries resume without stranding and emit sequence-scoped `BRANCH_PUSH_CONTINUE` rows in `review_outbox` when multi-page recovery exceeds `MAX_BRANCH_PUSH_PAGES_PER_JOB`) instead of silently marking `COMPLETED`. Mark `COMPLETED` only when a full reconciliation pass finishes with `newPrsInCurrentPass === 0`.
   - Newly opened PRs created concurrently during enumeration (`pull_request.opened`) and PRs whose base branch is retargeted onto `pushedBranch` (`pull_request.edited`) trigger their own independent `pull_request` webhooks carrying their fresh `(baseSha, headSha)` pairs.

### 6.2 Transactional Child Outbox Per-Page Sequence & Supersession Rules

For each page processed inside `BranchPushHandler` (up to `MAX_BRANCH_PUSH_PAGES_PER_JOB` pages per job execution):

1. **Outside Any MySQL Transaction**:
   - Retrieve the `pulls.list` page (`state: 'all'`, `base: pushedBranch`, `sort: 'created'`, `direction: 'asc'`, `per_page: 100`, `page: nextPage`), honoring GitHub rate limits (`Retry-After` / `x-ratelimit-reset`).
   - Filter to open PRs still targeting `pushedBranch`.
   - For each eligible PR, **retrieve the current live PR state** (`pulls.get`) to determine its **actual `currentBaseSha` and `currentHeadSha`** (never assuming `push.after` equals the PR's base SHA or blindly superseding on `push.after` alone!).
2. **Construct Identities & Idempotency Keys**:
   - Build each child `PR_REVIEW` outbox record with `(repositoryId, prNumber, currentBaseSha, currentHeadSha)` and deterministic `idempotencyKey` computed from:
     `parentPushIdentity + githubRepoId + prNumber + currentBaseSha + currentHeadSha`.
   - Build a `BRANCH_PUSH_CONTINUE` outbox record (`idempotencyKey` from `(parentPushIdentity, reconciliationPass, nextPage)`) when additional pages remain (`hasMore === true` and `pagesInThisJob === MAX_BRANCH_PUSH_PAGES_PER_JOB`) or when starting the next `RECONCILIATION` pass from `nextPage = 1`.
3. **Inside ONE Atomic MySQL Transaction**:
   - Deduplicate discovered open PR candidates by `(repositoryId, prNumber)` via `branch_push_discovered_prs` (`createMany({ skipDuplicates: true })`).
   - Compare `(currentBaseSha, currentHeadSha)` against existing non-terminal/active `review_runs` for `(repositoryId, prNumber)`: mark runs `SUPERSEDED` (recording `supersededByBaseSha` & `supersededByHeadSha`) **only when `(baseSha, headSha)` actually differs** from `(currentBaseSha, currentHeadSha)` (do NOT supersede runs whose pair already matches).
   - Insert newly missing eligible child `PR_REVIEW` rows into `review_outbox` (`createMany({ skipDuplicates: true })` / `ON CONFLICT DO NOTHING` on `idempotencyKey`, tracking `childEventsInserted`, `newPrsInCurrentPass`, and `duplicateChildSuppressed`).
   - Update `branch_push_checkpoints` (`phase`, `reconciliationPass`, `nextPage`, `pagesProcessed`, `prsDiscovered`, `prsEligible`, `newPrsInCurrentPass`, counts, marking `COMPLETED` **only** when a full `RECONCILIATION` pass finishes with `!hasMore && newPrsInCurrentPass === 0`).
   - Insert `BRANCH_PUSH_CONTINUE` into `review_outbox` (`skipDuplicates` on `idempotencyKey`) if more pages remain or another reconciliation pass is required.
4. **Commit** the MySQL transaction.
5. **Dispatch Via Shared Outbox Dispatcher**: `BranchPushHandler` exits after updating/continuing; the shared Worker Outbox Dispatcher relays all pending `PR_REVIEW` and `BRANCH_PUSH_CONTINUE` records to BullMQ cleanly. Retrying the same page never produces duplicate child events!

### 6.3 Rate Limits, Installation Concurrency & Fan-Out Metrics

- Handle GitHub `403`/`429` primary and secondary rate limits via `Retry-After` and `x-ratelimit-reset` headers, re-delaying jobs/checkpoints (`FAILED_RETRYABLE`) while incrementing `rateLimitDelays`.
- Enforce **fail-closed** `MAX_CONCURRENT_REVIEWS_PER_INSTALLATION` in Redis (`src/queue/installation-limiter.ts`) across `PR_REVIEW` and `BRANCH_PUSH` installation work: Redis outages throw `RetryableError` (`INSTALLATION_LIMITER_UNAVAILABLE`) and slot exhaustion throws `RateLimitError` (keeping outbox/checkpoints intact without bypass); slots use Redis server `TIME`, ownership-tagged tokens verified via `ZSCORE` before renewal or release, active heartbeat lease renewal, `AbortController` enforcement preventing unrenewed slot expiry overrun (stopping renewal without releasing unconfirmed live work), and sorted-set `PEXPIRE` preservation (`ZRANGE key -1 -1 WITHSCORES` + `PTTL` + safety margin, plus `DEL` on empty set) so mixed-TTL callers cannot prematurely evict active longer leases.
- Persist and expose all 8 branch-push operational metrics:
  `prsDiscovered`, `prsEligible`, `childOutboxEventsInserted`, `duplicateChildEventsSuppressed`, `pagesProcessed`, `pagesRemaining`, `continuationEventsPending`, and `rateLimitDelays`.

### 6.4 Dual-SHA Commit Consistency (`PR_REVIEW`)

- Worker verifies `pr.base.sha === expectedBaseSha && pr.head.sha === expectedHeadSha` **before fetching files**, **immediately after bounded `pulls.listFiles` pagination completes** (`fetchChangedFilesManifest` post-fetch check discards inconsistent manifests as `SUPERSEDED`), and **immediately prior to calling `pulls.createReview`**. If either SHA changed, mark `review_runs.status = 'SUPERSEDED'` (recording `supersededByBaseSha` and `supersededByHeadSha`) and abort publication.
- Pin source retrieval (`repos.getContent({ ref: expectedHeadSha })`) and GitHub review publication (`commit_id: expectedHeadSha`) strictly to `expectedHeadSha`.

### 6.5 Large Pull Requests, Deterministic File Selection & Independent Budgets

- **Separate Limits**:
  - `MAX_CHANGED_FILES_MANIFEST` (default `3000`, accounting for GitHub's 3,000-file `pulls.listFiles` API ceiling of 30 pages x 100 items). Record `manifestTruncatedByGitHubLimit = true` when hit.
  - `MAX_FILES_ANALYZED` (default `50`): Independent cap on eligible JS/TS files analyzed per review.
- **Independent Resource Budgets** (kept strictly independent):
  - File count (`MAX_FILES_ANALYZED = 50`)
  - Per-file patch size (`MAX_PATCH_BYTES_PER_FILE = 102400`)
  - Per-file source context size (`MAX_CONTEXT_FILE_BYTES = 204800`)
  - Total analysis payload bytes (`MAX_TOTAL_ANALYSIS_BYTES = 524288`)
  - Total AI input budget (`MAX_AI_INPUT_CHARS = 120000` / token budget)
- **Deterministic File Selection Policy**:
  1. **Production JS/TS files first**
  2. **Test JS/TS files second** — recognizing `*.test.{js,jsx,ts,tsx}`, `*.spec.{js,jsx,ts,tsx}`, `(^|/)__tests__(/|$)`, `(^|/)tests?(/|$)`, `(^|/)__mocks__(/|$)`, `(^|/)fixtures?(/|$)`
  3. **Lexicographical normalized POSIX file-path ordering** (locale-independent codepoint sort on POSIX `/` paths) within each category.
- **Recorded Skipped & Partial Reasons**: Record every skipped file reason (`unsupported_extension`, `binary`, `lockfile`, `generated_or_minified`, `patch_missing_or_truncated`, `patch_too_large`, `file_budget_exceeded`, `total_bytes_budget_exceeded`) and partial-review reasons (`partialReasonsJson`) for explicit summary disclosure (`PARTIAL_COMPLETED`).

### 6.6 Worker Concurrency, Independent DB Idempotency & 4-Factor Reconciliation

- **Independent DB Idempotency**: `review_runs` enforces `@@unique([repositoryId, prNumber, baseSha, headSha])` and atomic state transitions independently of Redis/BullMQ job IDs.
- **Atomic Lease Claim**:
  `UPDATE review_runs SET status = 'PROCESSING', workerId = ?, leaseExpiresAt = ?, attemptCount = attemptCount + 1 WHERE repositoryId = ? AND prNumber = ? AND baseSha = ? AND headSha = ? AND (status IN ('PENDING', 'FAILED_RETRYABLE') OR (status = 'PROCESSING' AND leaseExpiresAt < NOW()))`
- **4-Factor Publication Reconciliation (Never Provenance Marker Alone)**:
  - Before calling `createReview`, worker persists `publishAttemptedAt = NOW(3)` and embeds `<!-- ai-pr-reviewer:run=<reviewRunId>:base=<expectedBaseSha>:head=<expectedHeadSha> -->`.
  - On uncertain retries (`publishAttemptedAt !== null` or `status === 'PUBLICATION_UNCERTAIN'`), worker calls `pulls.listReviews` and requires **all four** checks to match before adopting `githubReviewId`:
    1. **Bot identity**: `review.user?.id === botAppUserId` (authenticated GitHub App bot account ID).
    2. **Reviewed commit SHA**: `review.commit_id === expectedHeadSha`.
    3. **Provenance marker**: `review.body` contains exact `<!-- ai-pr-reviewer:run=<reviewRunId>:base=<expectedBaseSha>:head=<expectedHeadSha> -->`.
    4. **Publication state**: `review.state === 'COMMENTED'` matched against DB `publishAttemptedAt` / `githubReviewId` state.

### 6.7 GitHub Comment Publishing Safeguards

- **Bounded Inline Comments**: `MAX_INLINE_COMMENTS_PER_REVIEW` (default `15`), prioritized by severity (`CRITICAL > HIGH > MEDIUM > LOW`), deterministic `STATIC` / confidence, `filePath`, `line`. Overflow and non-diff-anchorable validated findings fall back to `"Additional Findings (Summary Only)"`.
- **Rate-Limit & `422` Handling**: Honor `Retry-After` and `x-ratelimit-reset` headers on `403`/`429`; on `422`, re-verify `expectedBaseSha` & `expectedHeadSha` first (`SUPERSEDED` if drifted), otherwise fall back once to a summary-only `COMMENT` review.

---

## 7. Static Analysis Scope & Guarantees (Syntax-Only AST Honesty)

Static analysis (`src/modules/analysis/`) is a pure, deterministic in-process engine invoked without executing repository code or touching the filesystem, network, database, Redis, or LLMs:

- **Compiler API Isolation**: Parses `.js`, `.jsx`, `.ts`, and `.tsx` source text exclusively via `ts.createSourceFile(normalizedPath, content, ts.ScriptTarget.Latest, true, scriptKind)` with `typescript` (`5.9.3`) pinned in runtime `dependencies`.
- **Forbidden Analysis Operations**: Never invokes `ts.createProgram()`, never loads repository `tsconfig.json`, never resolves imports or `node_modules`, never invokes `ts.TypeChecker`, and never executes package scripts, plugins, or untrusted repository files.
- **Explicit Skipped-File Reporting**: Refuses incomplete or malformed inputs (`SKIPPED_UNSAFE_PATH`, `SKIPPED_UNSUPPORTED`, `SKIPPED_MISSING_CONTEXT`, `SKIPPED_TRUNCATED_CONTEXT`, `SKIPPED_DIFF_MISMATCH`, `SKIPPED_PARSE_ERROR`, `SKIPPED_RULE_ERROR`) with sanitized parser diagnostics while isolating per-file failures so neighboring valid files still finish cleanly.
- **Risky Sink Recognition vs. Taint Proof**: Findings report direct syntactic sink usage or explicit misconfiguration patterns without claiming attacker-controlled data-flow reachability.
- **Syntax-Token `RIGHT`-Side Diff Provenance (`diff-finding-filter.ts` & rules)**: Computes participating non-trivia syntax token spans (`provenanceSpans` via `node.getStart(sourceFile)` leaf traversal over strictly contributing subtrees, omitting whitespace, blank lines, comments, `;` empty statements, and unrelated options) and retains a finding **only** when at least one participating non-trivia token falls on `DiffLineMap.validRightSideLines`, anchoring deterministically to the earliest added participating syntax token while discarding comment/whitespace/unchanged/deleted/out-of-hunk/path-mismatched locations.
- **SHA-256 Fingerprinting & Deduplication (`finding-fingerprint.ts`)**: Computes deterministic SHA-256 hashes over `(source, ruleId, normalizedPath, line, endLine, col, endCol, optionalSalt)` after diff anchoring — never hashing raw secret values or using timestamps/randomness — and sorts retained findings by `(filePath, line, column, ruleId)`.
- **Evidence Sanitization & Secret Redaction (`evidence-sanitizer.ts`)**: Strips unsafe control characters, redacts known structured credential patterns and matched `SEC001` values (`[REDACTED_SECRET]` / `[REDACTED_PRIVATE_KEY]`), and enforces bounded line/character limits so full files or raw secrets never leak into finding metadata, diagnostics, or logs.

### 7.1 Tier 1 — Implemented MVP High-Confidence Syntax-Only Rules

| Rule ID  | Category    | Default Severity | Confidence | Detection Basis & Honest Syntax-Only Scope                                                                                                                                                                                                                                                          |
| -------- | ----------- | ---------------- | ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SEC001` | Security    | `critical`       | `high`     | Recognizes structured credential literals (`ghp_`/`gho_`/etc., `github_pat_`, `AKIA...` AWS keys, `sk_live_`/`rk_live_` Stripe keys, `AIza...` Google keys, PEM private key markers) in string / no-substitution template AST nodes; skips comments, type nodes, and short docs prefixes.           |
| `SEC002` | Security    | `high`           | `high`     | Direct `eval(...)`, `new Function(...)`, `Function(...)`, string-typed `setTimeout`/`setInterval` (excluding function callbacks), and `vm.runIn*` calls (including ESM/CJS aliases).                                                                                                                |
| `SEC003` | Security    | `high`           | `high`     | Dynamic/template/concatenated arguments in bound `child_process` (`exec`/`execSync`), or `spawn`/`spawnSync`/`execFile`/`execFileSync` combining `{ shell: true }` with dynamic command/args (ignores static commands & unrelated `.exec()` calls).                                                 |
| `SEC004` | Security    | `high`           | `high`     | Dynamic SQL interpolation (`${...}`) or `+` concatenation passed directly to `.query`, `.execute`, `.$queryRawUnsafe`, or `.$executeRawUnsafe` (incl. same-block single-hop local variables & `{ text/sql }`), while excluding allowlisted `Prisma.sql` tagged templates & static `?`/`$1` queries. |
| `SEC005` | Security    | `high`           | `high`     | Direct DOM/HTML sinks: JSX `dangerouslySetInnerHTML`, `.innerHTML`/`.outerHTML` non-empty writes (`=`/`+=`), and `document.write`/`writeln`.                                                                                                                                                        |
| `SEC006` | Security    | `medium`         | `high`     | Explicit `crypto.createHash('md5'                                                                                                                                                                                                                                                                   | 'sha1' | 'sha-1')`, deprecated `createCipher()`, `{ rejectUnauthorized: false }`, and `Math.random()` inside token/secret/nonce/OTP identifier assignments. |
| `REL001` | Reliability | `medium`         | `high`     | Empty `catch` blocks with zero executable statements (comment-only and semicolon-only `catch` blocks are conservatively treated as empty).                                                                                                                                                          |
| `REL002` | Reliability | `medium`         | `high`     | Accidental assignments (`=`) directly in conditional expressions (`if`, `while`, `do`, `?:`, `for.condition`, excluding explicit comparisons like `while ((m = r.exec(s)) !== null)`) and equality/inequality checks against `NaN`/`Number.NaN`.                                                    |

### 7.2 Tier 2 & Tier 3 — Excluded / Deferred Capabilities

The Tier-1 deterministic engine explicitly **does not perform**:

- Inter-procedural or cross-file data-flow / source-to-sink taint tracking
- Type-checked semantic analysis (`ts.TypeChecker` floating-promise detection, inheritance resolution)
- Dynamic runtime behavior analysis or dependency CVE vulnerability scanning

These higher-order contextual capabilities remain excluded from deterministic AST scanning and are addressed either contextually by optional Gemini review (Milestone 5) or deferred to post-MVP Tier-2/3 analyzers. On the Milestone 4.1.1 synthetic labelled corpus (`tests/fixtures/eval/static-eval-corpus.ts`, `26` test cases including negative whitespace/comment-only, ignored second `eval()` argument, and renamed empty-`catch` binding provenance fixtures, `21` labelled defects), the engine currently measures `TP = 21`, `FP = 0`, `FN = 0`, `precision = 1.0`, `recall = 1.0`, `highCriticalPrecision = 1.0`, `diffLocationAccuracy = 1.0`, and `duplicateCount = 0` — which verifies rule and diff-provenance behavior on controlled synthetic fixtures rather than claiming full coverage on real-world production repositories. Note that `SUPPORTED_EVENT_TYPES` remains `['BRANCH_PUSH', 'BRANCH_PUSH_CONTINUE']` across Milestones 3–5 until Milestone 6 completes the review orchestrator and GitHub publishing integration.

---

## 8. Gemini Privacy, Authorization, SDK Pinning & Availability Resilience

### 8.1 Privacy & MVP Authorization (`AI_AUTHORIZED_INSTALLATIONS`)

- **Safe Defaults**: `AI_REVIEW_ENABLED=false` and `AI_ALLOW_PRIVATE_REPOS=false`.
- **Fail-Closed Authorization Gate (`src/modules/llm/ai-authorization.ts`)**: Executed strictly **before** secret redaction, token budgeting, prompt construction, or Gemini transmission:
  - Parsed `AI_AUTHORIZED_INSTALLATIONS` strictly as decimal strings (`/^\d+$/`) representing GitHub App `installationId` values; malformed installation IDs or missing `isPrivate` visibility fail closed (`CONFIGURATION_INVALID`).
  - **Empty list denies all** external AI transmission (`UNAUTHORIZED_INSTALLATION`, never auto-authorizing public repositories).
  - Private repositories additionally require **`AI_ALLOW_PRIVATE_REPOS=true`** AND **`GEMINI_BILLING_TIER=paid`** (`PRIVATE_REPOSITORY_NOT_AUTHORIZED` otherwise).
  - **Process restart is required** when `AI_AUTHORIZED_INSTALLATIONS` changes. Database-backed AI authorization controls remain deferred post-MVP.
- **Operator-Asserted Billing Tier**: `GEMINI_BILLING_TIER` is strictly an **operator-provided assertion, not a runtime-verified billing entitlement**. Free Tier usage MUST NOT be used on private/proprietary code.

### 8.2 Selected Endpoint, Exact SDK Pinning & Availability Circuit Breaker

- **Exact SDK Pin**: Pinned exact tested `@google/genai` version `"3.7.0"` in `package.json` and committed `package-lock.json` (zero open-ended ranges; declared types verified in `node_modules/@google/genai/dist/node/node.d.ts`).
- **Endpoint**: **Interactions API (`client.interactions.create`)** via provider-agnostic `LlmReviewProvider` (`src/modules/llm/gemini.provider.ts`) passing:
  - `store: false` explicitly on every request (`stream: false`, `automatic_continuation: false`, zero `tools`, no `previous_interaction_id`, no `background`). **`store: false` opts out of server-side Interaction object storage only and does NOT replace applicable Gemini API data-use terms.**
  - Explicit completion gate: ONLY `response.status === 'completed'` succeeds; missing, `requires_continuation`, `requires_action`, `in_progress`, `incomplete`, `failed`, `cancelled`, `budget_exceeded`, or unknown statuses reject as controlled `GeminiProviderError` failures.
  - Top-level `system_instruction` strictly separate from untrusted `<untrusted_pr_data>` input.
  - `response_format: { type: 'text', mime_type: 'application/json', schema }` + `generation_config: { max_output_tokens }`.
  - Per-request `timeout_ms`, `signal` (`AbortSignal`), and `retries: { strategy: 'none' }` so SDK retries never stack above application retry/circuit policy.
- **Model Configuration & Smoke Test**: `GEMINI_MODEL` is strictly runtime-configured (for example, **`gemini-4-hydrogen`** as a configurable candidate — never hardcoded, never relying on deprecated models, and strictly independent of Antigravity's development model). `GEMINI_MODEL_CONTEXT_WINDOW_TOKENS` is optional: when set, `maxOutputTokens` is reserved before enforcing input limits; when unset, no assumed fixed window is fabricated and an explicit limitation note is emitted. Verify `GEMINI_MODEL` via the opt-in manual smoke test `tests/smoke/gemini-model.smoke.ts` (`RUN_GEMINI_SMOKE_TEST=true`) using **synthetic input** before live rollout.
- **Non-Fatal Availability Probe & Circuit Breaker (`src/modules/llm/gemini-availability.ts`)**:
  - Structurally invalid types/bounds or missing core infra env vars (`DATABASE_URL`, `REDIS_URL`) **fail fast at startup**, whereas incomplete AI-specific config (`GEMINI_API_KEY`, `GEMINI_MODEL`, or private billing assertion) does **not** terminate Worker/API processes — Worker publishes degraded `AI_PROVIDER_CONFIG_MISSING` health, keeps deterministic static analysis & branch-push queues running, and `authorizeAiReview` denies unsafe AI calls fail-closed.
  - Runtime model metadata probe uses `client.models.get({ model, config: { httpOptions: { timeout, retryOptions: { attempts: 1 } }, abortSignal } })` (verifying model metadata reachability/auth rather than claiming live generation quota).
  - A **failed runtime model-availability probe NEVER terminates the Worker**: `GeminiAvailabilityService` continues deterministic static analysis and tracks states `DISABLED | UNINITIALIZED | CLOSED | OPEN | HALF_OPEN`:
    - Default failure threshold: `3` consecutive transient failures -> opens circuit (`30s` initial cooldown -> local exponential backoff bounded at `15m`, while honoring valid provider `Retry-After` deadlines up to the bounded `3600s` parser limit without retrying early).
    - Non-retryable `401`/`403`/`404` degrades/opens immediately without retrying; generation timeouts (`retryableForGeneration: false`) do NOT retry blindly to avoid duplicate billing.
    - Single-flight `HALF_OPEN` recovery lock ensures at most one recovery attempt probes Gemini when cooldown expires while concurrent jobs receive `PROVIDER_UNAVAILABLE`.
    - Tracks `lastVerifiedAt`, `nextRetryAt`, `lastErrorCode`, `circuitState`, and publishes sanitized snapshots into Redis (`src/queue/ai-health-store.ts`) for `GET /health/ready`.

### 8.3 Prompt-Injection Defense, Secret Redaction, Validation & Static-Only Fallback

1. Run whole-buffer linear PEM scanning (`DEFAULT_MAX_PEM_BLOCK_SCAN_CHARS = 262_144`, crossing arbitrary chunk boundaries, handling >16 KiB keys, unterminated PEM headers, JSDoc `*`/`//`/`///`/`////`/`#`/`>`/`/*` comment prefixes, diff markers unified consistently via `hasCommentOrDiffFraming` so diff-framed quoted headings cannot trigger premature quote termination, short 2–11 char unpadded first-body and trailing Base64 fragments with zero exemptions for Base64-compatible documentation headings such as `Overview`/`Description`/`Note`/`Summary` or valid Base64 words such as `return`/`default`/`continue`, 3-state bounded 6-line prose lookahead `inspectPemContinuationLookahead` distinguishing `sensitive_continuation_found` / `safe_boundary_established` / `lookahead_exhausted` so lookahead exhaustion, blank-line sequences, scan-bound hits, and unterminated EOF prose fail closed, preserving unframed code only when a bounded `ts.createSourceFile` parse proves one complete statement with an explicit terminator and no parse diagnostics; the following bounded window is also scanned for later PEM payload before the boundary is accepted (maximum 4,096 chars; incomplete prefixes such as `const key =` are not boundaries), plus docs before PEM headers, multi-PEM files, and same-line/escaped inline PEM payloads while keeping single leading `/` intact and failing closed on unclassified/ambiguous continuations including single-character corrupt fragments and quoted framed tokens) + chunked canonical `SEC001_CREDENTIAL_RECOGNIZERS` redaction (`[REDACTED_SECRET]`, `[REDACTED_PRIVATE_KEY]`) via `src/utils/secret-patterns.ts` + `src/modules/llm/secret-redaction.ts` before budgeting or prompt construction; fail closed (`AI_SECRET_REDACTION_UNSAFE`) without provider submission if bounded PEM safety or unclassified continuation cannot be proven.
2. Enforce independent character (`MAX_AI_INPUT_CHARS`) and conservative estimated token (`MAX_TOTAL_AI_INPUT_TOKENS` plus `GEMINI_MODEL_CONTEXT_WINDOW_TOKENS - GEMINI_MAX_OUTPUT_TOKENS` when configured) limits across BOTH `systemInstruction` and `userPrompt` (`src/modules/llm/token-budget.ts`) weighting dense code symbols and non-ASCII Unicode units conservatively, preserving deterministic file selection order, dropping source context cleanly before skipping files (never slicing files mid-line), and returning explicit `BUDGET_EXCEEDED` / partial indicators without affecting static analysis.
3. Keep all trusted instructions in `system_instruction` (`src/modules/llm/prompt-builder.ts`), escape tag collisions inside untrusted data, wrap bounded diffs/contexts strictly inside `<untrusted_pr_data>...</untrusted_pr_data>`, and configure **zero tools**, **no URL context**, **no code execution**, and **no search grounding**.
4. Validate provider output strictly with `JSON.parse` + Zod (`src/modules/llm/response-schema.ts`), verify every candidate's lexical/manifest path, line bounds and bounded single-finding range (`MAX_AI_FINDING_LINE_SPAN = 20`, avoiding million-line spans/iterations even when context is omitted), authoritative `DiffLineMap.validRightSideLines` membership, contiguous `[line-1, endLine+1]` redacted-source evidence range matching via `EvidenceMatchResult`, per-hunk deleted-vs-added multi-stage exact bounded LCS token diffing (`src/modules/reviews/diff-syntax-provenance.ts`: Stage 1a order-independent exact full-line signature multiset matching preserving moved lines and flagging `addCount > delCount > 0` duplicate lines ambiguous; Stage 1b mutually unique best-match line pairing over non-trivial tokens excluding punctuation within `MAX_LINE_PAIR_MATRIX = 4_096` and `>= max(2, ceil(0.6 * max(|d_nt|, |a_nt|)))`, flagging tied lines ambiguous; Stage 2 disjointness-preserving prefix/suffix trimming pulling back boundary tokens matching middle keys + exact 2D forward/backward DP `Int32Array` within `MAX_LCS_CELLS = 250_000` + bidirectional exact Myers $O((m+n)D)$ SES (`forward` + `reverse` symmetric difference + bounded backward-DAG uniqueness traversal charging state expansion, token comparisons, backward snakes, candidate/path traversal, path reconstruction and ambiguity-set traversal to the shared forward/reverse operation ceiling) within `DEFAULT_MAX_MYERS_EDIT_DISTANCE = 256`, `DEFAULT_MAX_LCS_OPERATIONS = 1_500_000`, and `MAX_MYERS_UNIQUENESS_STATES = 25_000`, with zero approximate greedy fallback; unverified lines/tokens are isolated in `ambiguousLines` and `ambiguousSpansByLine` so unrelated verified groups remain eligible), and syntax-only `ts.createSourceFile` per-expression risk attribution (`hasAddedCodeSyntaxProvenance`, propagating token-level `isAmbiguous` and failing closed with `ambiguousProvenance: true`, attributing prose strictly to expressions inside materially altered risk nodes rather than arbitrary introduced identifiers, rejecting pure formatting edits, pure LHS variable renames, reordered unchanged statements, unchanged sibling statements/calls bundled with unrelated additions or new sinks, direct `eval()` ignored 2nd+ argument edits, trailing options metadata additions, and context-only findings), URL-free prose, and confidence threshold (`src/modules/reviews/finding-validator.ts`), deduplicate conservatively against Tier-1 static findings preserving distinct same-line defects (`src/modules/reviews/deduplicator.ts`), and sanitize rendered Markdown via `src/utils/markdown-sanitizer.ts`.
5. `AiReviewEngine` (`src/modules/reviews/ai-review-engine.ts`) returns static-only fallback results preserving all `staticFindings` on disabled/unauthorized/unsafe-redaction/unavailable/budget-exceeded/malformed AI outcomes (while keeping `PR_REVIEW` deferred until Milestone 6).

---

## 9. Review Accuracy Evaluation Framework

Before testing the application against any real repository, static analysis and AI performance are **evaluated independently** (as well as combined) using `tests/evaluation/` over a curated **Labelled Review Corpus** (`tests/fixtures/eval/`):

### 9.1 Release Gates & Tracked Diagnostics

| Metric                                          | Scope                                                    | Role                            | Target / Requirement                              |
| ----------------------------------------------- | -------------------------------------------------------- | ------------------------------- | ------------------------------------------------- |
| **Overall Precision**                           | `TP / (TP + FP)` (Static-only, AI-only, Combined)        | **Release Gate**                | **>= 85%**                                        |
| **Critical / High-Severity Precision**          | `TP_crit_high / (TP_crit_high + FP_crit_high)`           | **Release Gate**                | **>= 90%**                                        |
| **Inline Diff-Location Accuracy**               | `% of emitted inline comments on valid RIGHT diff lines` | **Release Gate**                | **100%**                                          |
| **Duplicate Findings (Deterministic Fixtures)** | Repeated/overlapping findings on deterministic fixtures  | **Release Gate**                | **0 duplicates**                                  |
| **Recall**                                      | `TP / (TP + FN)` against labelled defects                | Diagnostic (tracked separately) | Reported independently for Static & AI            |
| **False Positives (Count & Breakdown)**         | Raw `FP` count by category/rule on benign controls       | Diagnostic (tracked separately) | Reported independently; **no undefined FPR gate** |
| **Finding Actionability**                       | Rubric (0–2): root cause + evidence + valid fix          | Diagnostic                      | Reported independently                            |
| **Review Latency & Token Cost**                 | p50/p95 latency, input/output tokens, estimated USD/PR   | Diagnostic                      | Reported within budget caps                       |

---

## 10. Operational Hardening & Security Matrix

### 10.1 Concurrency, Backpressure & Independent Resource Budgets

- **Per-Installation Concurrency**: Redis-tracked limit `MAX_CONCURRENT_REVIEWS_PER_INSTALLATION` (default `2`) covering both `PR_REVIEW` and `BRANCH_PUSH` installation work.
- **Outbox & Queue Backpressure**: Reject new webhooks with `503` + `Retry-After` only when durable acceptance cannot proceed (`MAX_OUTBOX_PENDING` exceeded, default `500`, or MySQL unavailable).
- **Branch-Push Processing & Reconciliation Budgets**:
  - `BRANCH_PUSH_PAGE_SIZE=100`
  - `MAX_BRANCH_PUSH_PAGES_PER_JOB=2` (per-job budget with durable `BRANCH_PUSH_CONTINUE` continuation — no permanent PR limit)
  - `MAX_BRANCH_PUSH_RECONCILIATION_PASSES=5` (reconciliation pass ceiling; if reached with missing PRs still discovered in the pass, mark `FAILED_RETRYABLE` rather than silently completing)
- **Worker Lock Lease, Abortable Processing Timeout & Stalled-Job Monitoring**:
  - `BULLMQ_LOCK_DURATION_MS=60000`: Redis BullMQ worker lock duration (BullMQ automatically renews active locks while the event loop remains responsive; never conflate `lockDuration` with a max job timeout).
  - `REVIEW_MAX_PROCESSING_MS=120000`: Abortable end-to-end review deadline enforced via `AbortController` inside the review processing pipeline (wired in Milestones 2–6 across GitHub/Gemini/analysis operations).
  - **Stalled-Job Monitoring Requirements**: Attach `worker.on('stalled', ...)` warning logs and track stalled counts alongside `QueueEvents` and MySQL `leaseExpiresAt` recovery metrics.
- **Independent Review Budgets**:
  - `MAX_WEBHOOK_BODY_BYTES`: `26214400` (25 MiB GitHub webhook cap; `WEBHOOK_MAX_BODY_BYTES` supported as backwards-compatible alias), paired with `MAX_WEBHOOK_INFLIGHT_BYTES=104857600` (100 MiB weighted aggregate in-flight reservation cap), `MAX_CONCURRENT_WEBHOOK_REQUESTS=20`, and HTTP server `requestTimeout=30000ms` / `headersTimeout=10000ms`.
  - `MAX_CHANGED_FILES_MANIFEST`: `3000` (GitHub `pulls.listFiles` API max ceiling)
  - `MAX_FILES_ANALYZED`: `50` (deterministic subset per review run)
  - `MAX_PATCH_BYTES_PER_FILE` / `MAX_PATCH_BYTES`: `102400` (100 KB) | `MAX_CONTEXT_FILE_BYTES` / `MAX_FILE_CONTEXT_BYTES`: `204800` (200 KB)
  - `MAX_TOTAL_ANALYSIS_BYTES` / `MAX_TOTAL_REVIEW_BYTES`: `524288` (512 KB) | `MAX_AI_INPUT_CHARS`: `120000` | `MAX_TOTAL_AI_INPUT_TOKENS`: `30000`
  - `MAX_INLINE_COMMENTS_PER_REVIEW`: `15`
  - Timeouts: `GITHUB_API_TIMEOUT_MS=15000`, `GEMINI_TIMEOUT_MS=45000`, `BULLMQ_LOCK_DURATION_MS=60000`, `REVIEW_MAX_PROCESSING_MS=120000`, `REVIEW_LEASE_TTL_MS=180000`, `OUTBOX_LEASE_TTL_MS=30000`.

### 10.2 Safe Markdown & Persisted Error Sanitization

- **Markdown Sanitizer (`src/utils/markdown-sanitizer.ts`)**: Escapes raw HTML (`<`, `>`), blocks external URLs, neutralizes `@mentions` outside code blocks, and uses dynamically sized backtick fences around evidence.
- **Error Sanitizer (`src/utils/error-sanitizer.ts`)**: Normalizes invisible/BIDI characters (`NFKC`), runs `redactStructuredSecretsSafely()` across full multiline error messages, stack frames (`buildSanitizedStack`), and bounded nested `cause` chains (`MAX_CAUSE_DEPTH = 4`, circular-safe, throwing-getter safe), strips credentialed URLs/tokens/headers/paths, bounds input (`32,768` chars) and output (`<= 500` chars), and fails closed (`safe: false`, generic description, unverified tail discarded) while preserving `code` for retry classification.
- **HTTP Security Headers (`src/api/middleware/security-headers.middleware.ts`)**: Applied globally before routers and error handlers (`trust proxy` explicitly `false`). Sets `X-Content-Type-Options: nosniff`, `Cache-Control: no-store`, `Referrer-Policy: no-referrer`, `X-Frame-Options: DENY`, and restrictive `Permissions-Policy`. Omits `Content-Security-Policy` (non-HTML JSON API). `Strict-Transport-Security` belongs at the TLS-terminating reverse proxy/ingress boundary.
- **Redis TLS Enforcement (`src/utils/redis-url.ts`, `src/config/env.ts`, `src/queue/redis.ts`)**: In `NODE_ENV=production`, requires `rediss://`, non-empty auth password, non-loopback host, and non-placeholder credentials; rejects `redis://`, `REDIS_TLS_REJECT_UNAUTHORIZED=false`, `NODE_TLS_REJECT_UNAUTHORIZED=0`, insecure TLS query overrides, and programmatic `tls: { rejectUnauthorized: false }` across all Redis consumers (BullMQ Queue/Worker, `api-health`, `api-queue`, `worker-queue`, `worker-blocking`, AI health store, installation limiter).
- **Database Runtime (`prisma.config.ts`, `src/database/prisma.ts`)**: Upgraded to supported **Prisma ORM 7 (`prisma@7.10.1`, `@prisma/client@7.10.1`)** with Rust-free `@prisma/adapter-mariadb@7.10.1` (`mariadb` driver, TLS enforced with `rejectUnauthorized: true` when SSL query params are supplied) and targeted semver-compatible `3.x` overrides (`@prisma/config -> effect: "3.22.6"`, `prisma -> mysql2: "3.25.0"`). Prisma 8 MySQL remains Early Access and is intentionally deferred.
- **Shared Static/AI Diff Provenance (`src/utils/diff-syntax-provenance.ts`)**: Pure syntax-only (`ts.createScanner(..., skipTrivia = true)`, zero cross-module deps) engine shared by both `src/modules/analysis/diff-finding-filter.ts` (classifying static findings into `introduced`, `modified_or_relocated`, or `uncertain`) and `src/modules/reviews/finding-validator.ts` (strict AI rejection). Re-exported from `src/modules/reviews/diff-syntax-provenance.ts` for backwards compatibility.

### 10.3 Infrastructure Verification Rule

- `docker-compose.yml` provisions **MySQL 8** and **Redis 7** for local development.
- **Infrastructure verification is explicitly pending until live MySQL 8 and Redis 7 services are actually started**; mocked tests never establish live database/queue verification.

### 10.4 Threat Mitigation Matrix

| Threat                                                     | Mitigation                                                                                                                                                                                                                                       |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Untrusted PR code execution                                | Pure syntax AST (`ts.createSourceFile`), zero `tsconfig`/plugin loading, zero `child_process` shell calls.                                                                                                                                       |
| Webhook forgery / replay / loss on Redis outage            | Raw `Buffer` HMAC-SHA256 `timingSafeEqual`, ACID TX (`webhook_deliveries` + `review_outbox`) returning `202`, independent Outbox Dispatcher.                                                                                                     |
| Base-branch push fan-out skips, duplicates, or rate limits | Stable `pulls.list(state='all', sort='created', direction='asc')`, live PR SHA verification prior to supersession, transactional child `review_outbox` (`idempotencyKey`) + `BRANCH_PUSH_CONTINUE`, installation limits, `Retry-After` handling. |
| Rapid push / base-retarget stale review                    | Subscribe to `pull_request` (incl. `edited`) & `push`; verify `expectedBaseSha` + `expectedHeadSha` pre-fetch & pre-publish; pin reads/publish to `expectedHeadSha`; mark stale `SUPERSEDED`; 4-part DB & job identity.                          |
| Duplicate publish or marker spoofing                       | Atomic MySQL leases + DB idempotency `(repo, pr, baseSha, headSha)` independent of BullMQ + 4-factor reconciliation (bot identity, `commit_id`, dual-SHA marker, `COMMENTED` state).                                                             |
| Prompt injection & XSS/spam                                | `system_instruction` isolation, zero tools, Zod + diff validation, HTML/URL/`@mention` Markdown sanitization.                                                                                                                                    |
| Unauthorized org/private repo AI leak                      | `AI_REVIEW_ENABLED=false`, `AI_ALLOW_PRIVATE_REPOS=false`, `AI_AUTHORIZED_INSTALLATIONS` (empty = deny all), `GEMINI_BILLING_TIER` assertion, `store: false`, secret redaction.                                                                  |
| Gemini outage crashing Worker                              | Non-fatal availability probe, sanitized error classification, bounded retry, circuit breaker, `lastVerifiedAt` / `nextRetryAt`, degraded health status while static analysis continues.                                                          |
| Malicious paths / traversal                                | POSIX normalization, reject `..`, `\0`, leading `/`, and non-manifest paths; zero host FS access.                                                                                                                                                |
| Token/secret/BigInt crashes                                | Pino `redact`, `sanitizeErrorForPersistence`, decimal-string `BigInt` mappers across JSON/Redis/logs.                                                                                                                                            |

---

## 11. Fan-Out & Final Architecture Decisions Log

| #   | Decision Area                     | Final Design                                                                                                                                                                                                                                                                      | Trade-Off                                                                                                                                                |
| --- | --------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Bounded Branch Push Fan-Out       | Replace any permanent PR drop cap with per-job budgets (`BRANCH_PUSH_PAGE_SIZE=100`, `MAX_BRANCH_PUSH_PAGES_PER_JOB=2`), persisted pagination checkpoints, and `BRANCH_PUSH_CONTINUE` events until complete.                                                                      | Spreads huge-repo branch pushes across bounded worker turns instead of blocking a single job or silently dropping PRs.                                   |
| 2   | Stable GitHub Pagination          | `pulls.list` uses `state: 'all'`, `base: pushedBranch`, `sort: 'created'`, `direction: 'asc'`, `per_page: 100`, `page: persistedNextPage`, filtered client-side to open PRs matching target branch; new/retargeted PRs covered by `pull_request` webhooks.                        | Inspects closed PR entries during page scan in exchange for eliminating offset-shift skips when PRs close mid-enumeration.                               |
| 3   | Transactional Child Outbox Events | `BranchPushHandler` never calls BullMQ directly; per-page fetches happen outside DB TX, followed by 1 ACID TX inserting idempotent child `PR_REVIEW` outbox events (`idempotencyKey` = parent + repo + pr + base + head), updating checkpoint, and adding `BRANCH_PUSH_CONTINUE`. | Makes `review_outbox.webhookDeliveryId` nullable/non-unique and adds `branch_push_checkpoints`, guaranteeing atomic page progress and retry idempotency. |
| 4   | Branch Push Event Filtering       | GitHub App subscribes to `push` globally; runtime processes only `ref.startsWith('refs/heads/') && deleted === false`, ignoring tags/deletions and handling force pushes via current `after` SHA.                                                                                 | Receives tag/delete webhooks at API edge (quickly acknowledged `200 IGNORED`) because GitHub does not support ref-filtered push subscriptions.           |
| 5   | Live PR SHA & Supersession Rules  | Never supersede solely on `push.after`; fetch live PR `(baseSha, headSha)`, compare with existing review identity, supersede only if differing, and enqueue replacement using the verified SHA pair.                                                                              | Adds per-eligible-PR `pulls.get` verification in fan-out in exchange for eliminating false supersessions and stale SHA pairs.                            |
| 6   | Rate-Limit & Fan-Out Telemetry    | Honor `Retry-After` & `x-ratelimit-reset`, bound pages/job, cap per-installation concurrency, continue via `BRANCH_PUSH_CONTINUE`, and track all 8 fan-out operational metrics.                                                                                                   | Requires structured telemetry aggregation and checkpoint fields for full visibility into multi-page push backlogs.                                       |
