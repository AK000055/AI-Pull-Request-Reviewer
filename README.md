# AI-Powered GitHub Pull Request Code Reviewer

Security-hardened, modular monolithic backend (Node.js `>=22.12.0` / TypeScript) for automated GitHub Pull Request code review combining deterministic syntax-only static analysis with optional Gemini AI code reasoning.

> **Current Status — Source-Level Baseline Established (NOT Production-Ready; Live Infrastructure Validation Pending)**
>
> **Accepted at source level**: Milestones 1–7.1.1, **Milestone 8 Phase 0** (production `Dockerfile.api`/`Dockerfile.worker`, fail-fast production env/TLS checks, single-replica Worker heartbeat with BullMQ `isRunning()`/`isPaused()` monitoring and Outbox cycle-completion telemetry, operations runbook), and **M8-B03 Option B (`REDIS_SSL_CA_FILE` per-client Redis CA trust)**. **Milestone 8 Phase 1** infrastructure provisioning blueprint (Revision 4) is documented for review only — **no infrastructure has been provisioned**.
>
> **Pending before any production deployment**: Node.js `22.12.0` runtime validation (`M8-A01`), Docker image builds (`M8-A03`), live MySQL 8 TLS/migrations/PITR (`M8-B01`–`M8-B08`), live Redis 7 TLS/ACL/POSIX `mkfifo` (`M8-C01`–`M8-C05`), live GitHub App E2E & negative permission checks (`M8-D01`–`M8-D06`), optional live Gemini validation (`M8-E*`), and open **`R-02` / `AC-14`** Outbox stale-worker fencing.
>
> Currently `SUPPORTED_EVENT_TYPES` enables **`['PR_REVIEW', 'BRANCH_PUSH', 'BRANCH_PUSH_CONTINUE']`**. Automated suite passes `45/45` files (`323/323` tests under Node `v26.7.0`, mocked DB/Redis/GitHub/Gemini). See [docs/OPERATIONS_RUNBOOK.md](docs/OPERATIONS_RUNBOOK.md), [docs/security/MILESTONE_7_SECURITY_AUDIT.md](docs/security/MILESTONE_7_SECURITY_AUDIT.md), and [docs/MILESTONE_8_PHASE_1_INFRASTRUCTURE_PROVISIONING_BLUEPRINT.md](docs/MILESTONE_8_PHASE_1_INFRASTRUCTURE_PROVISIONING_BLUEPRINT.md).

---

## Purpose & Problem Statement

Automated PR reviewers built as thin LLM wrappers frequently introduce reliability and security risks: hallucinated comments on untouched lines, accidental leakage of repository secrets to external model providers, prompt injection from untrusted diffs, duplicate or stale comments when base/head branches move, and unsafe permissions or code execution.

This repository addresses those gaps with a **security-first backend architecture** for JavaScript and TypeScript pull requests:

- **Deterministic analysis first**: syntax-only TypeScript AST checks run without executing pull request code, loading untrusted configs, or sending data externally.
- **Strict diff-provenance gating**: both static and optional AI findings must anchor to actual changed `RIGHT`-side lines for the exact verified `(baseSha, headSha)` pair.
- **Fail-closed external AI**: Gemini integration is disabled by default, requires explicit installation authorization, redacts secrets before prompt assembly, runs with zero tools and `store: false`, and degrades cleanly without blocking static analysis.
- **Durable asynchronous delivery**: webhooks persist atomically into a MySQL transactional outbox and publish only `COMMENT` reviews via four-factor reconciliation.

## Core Features

- **Webhook ingestion & anti-replay**: raw-body HMAC-SHA256 verification (`X-Hub-Signature-256`), transactional MySQL outbox persistence, immediate `HTTP 202` acknowledgement, and logical branch-push deduplication (`DEDUPLICATED`).
- **Dual-SHA consistency & fan-out**: tracks `(expectedBaseSha, expectedHeadSha)` end-to-end across `pull_request` (including base-branch retargeting via `edited`) and `push` events, with bounded pagination and page-1 reconciliation.
- **Syntax-only AST static analysis**: in-process `ts.createSourceFile` engine implementing `SEC001`–`SEC006` and `REL001`–`REL002`, non-trivia token provenance filtering, and deterministic SHA-256 fingerprinting.
- **Optional Gemini AI review**: `@google/genai` `"3.7.0"` Interactions API adapter with strict Zod schema validation, bounded evidence checks, exact deleted-vs-added LCS provenance, conservative deduplication against static findings, and a non-fatal circuit breaker.
- **Safe GitHub publishing**: hardcoded `event: 'COMMENT'`, commit-pinned inline comments within `MAX_INLINE_COMMENTS_PER_REVIEW`, HTTP `422` summary-only fallback, and bounded four-factor `pulls.listReviews` reconciliation.
- **Operational resilience**: MySQL `UTC_TIMESTAMP(3)` lease fencing for review runs, separate BullMQ lock vs. `AbortController` processing deadlines, secret-aware error sanitization, and single-replica Worker heartbeat telemetry on `GET /health/ready`.

---

## System Workflow

```mermaid
flowchart LR
  GH["GitHub Webhook (pull_request / push)"] --> API["Express API (raw-body HMAC + Zod)"]
  API --> TX["MySQL Transaction (webhook_deliveries + review_outbox)"]
  TX --> DISP["Worker Outbox Dispatcher"]
  DISP --> Q["Redis / BullMQ Queue"]
  Q --> ORCH["Review Orchestrator (dual-SHA + lease fencing)"]
  ORCH --> AST["Static Analysis (ts.createSourceFile)"]
  ORCH --> AI["Optional Gemini AI (auth + redaction + store: false)"]
  AST --> VAL["Diff Provenance, Validation & Deduplication"]
  AI --> VAL
  VAL --> PUB["GitHub COMMENT Review + 4-Factor Reconciliation"]
```

1. **Webhook acceptance**: API validates `X-Hub-Signature-256` against raw request bytes, writes `webhook_deliveries` and `review_outbox` atomically, and returns `HTTP 202` (falling back to dispatcher recovery if fast-path Redis enqueue fails).
2. **Dispatch & fan-out**: Worker's `OutboxDispatcher` polls MySQL independently of Redis readiness and dispatches `PR_REVIEW`, `BRANCH_PUSH`, and `BRANCH_PUSH_CONTINUE` jobs (branch pushes write child `PR_REVIEW` outbox rows transactionally).
3. **Dual-SHA verification & analysis**: Worker verifies DB installation ownership, claims a MySQL-authoritative lease, confirms `(baseSha, headSha)` matches GitHub, fetches bounded commit-pinned context, and runs syntax-only AST rules plus optional authorized Gemini analysis.
4. **Validation & publishing**: Findings are filtered to changed `RIGHT`-side diff lines, sanitized for safe Markdown, deduplicated, and published strictly as a `COMMENT` review pinned to `expectedHeadSha`.

---

## Technology Stack

| Layer             | Technology                                                         |
| ----------------- | ------------------------------------------------------------------ |
| Runtime & Lang    | Node.js `>=22.12.0` (`.nvmrc`: `22.12.0`), TypeScript `5.9.3` ESM  |
| HTTP API          | Express `5`, Pino `10` / `pino-http`, Zod `4`                      |
| Database & ORM    | MySQL `8`, Prisma `7.10.1`, `@prisma/adapter-mariadb@7.10.1`       |
| Queue & Locking   | Redis `7`, `ioredis@6.1.1`, `bullmq@6.7.12`                        |
| GitHub & Analysis | `@octokit/rest`, `@octokit/auth-app`, TypeScript Compiler API      |
| Optional AI       | `@google/genai@3.7.0` (Interactions API, `store: false`)           |
| Testing & Quality | Vitest `5`, Supertest, ESLint `10` (`typescript-eslint`), Prettier |

---

## Architecture Overview

- **API Entry Point (`src/api/server.ts`)**: Express 5 HTTP server providing `GET /health/live`, `GET /health/ready` (combining MySQL, Redis, single-replica Worker heartbeat, and informational Worker-published AI availability snapshots without falsely claiming `healthy`), and raw-body-verified `POST /webhooks/github` (`src/api/routes/webhook.routes.ts` mounted before `express.json()`) with bounded concurrency, timeouts (`30s` request / `10s` headers), sanitized error handling, and request-ID structured logging.
- **Worker Entry Point (`src/workers/review.worker.ts`)**: Independent Worker process running the MySQL **Outbox Dispatcher (`src/workers/outbox-dispatcher.ts`)** decoupled from Redis availability and BullMQ consumer readiness, non-blocking `GeminiAvailabilityService` probe & Redis AI health snapshot heartbeats, plus BullMQ consumer for all three enabled handlers (`PR_REVIEW`, `BRANCH_PUSH`, `BRANCH_PUSH_CONTINUE`), per-installation concurrency limits, abortable `REVIEW_MAX_PROCESSING_MS` signal propagation, and `attachWorkerTelemetry`.
- **Static Analysis Engine (`src/modules/analysis/`)**: Pure in-process `ts.createSourceFile` syntax-only AST engine (`SEC001`–`SEC006` & `REL001`–`REL002`), participating non-trivia token `provenanceSpans` diff filtering (`diff-finding-filter.ts`), deterministic earliest-token anchoring, SHA-256 deduplication, shared canonical `SEC001` credential redaction (`src/utils/secret-patterns.ts`), and explicit per-file skip isolation.
- **Gemini AI Review Engine (`src/modules/llm/` & `src/modules/reviews/`)**: Provider-agnostic `LlmReviewProvider` interface + `@google/genai` `"3.7.0"` Interactions API adapter (`client.interactions.create` with explicit `store: false`, top-level `system_instruction`, `response_format` JSON Schema, zero tools/grounding, per-request `timeout_ms`/`AbortSignal`, SDK retries disabled), fail-closed `ai-authorization.ts`, pre-prompt `SEC001` secret redaction (`secret-redaction.ts`), `<untrusted_pr_data>` prompt-injection isolation (`prompt-builder.ts`), independent char/token budgeting (`token-budget.ts`), strict Zod schema + diff/evidence validation (`response-schema.ts`, `finding-validator.ts`), conservative deduplication against static findings (`deduplicator.ts`), Markdown XSS/URL/`@mention` sanitization (`markdown-sanitizer.ts`), non-fatal availability circuit breaker (`gemini-availability.ts`), and standalone static-only fallback engine (`ai-review-engine.ts`).
- **GitHub Integration (`src/modules/github/`)**: `github-app.client.ts` (App JWT, proactive <60s installation token refresh, 401 retry recovery, `Retry-After` / `x-ratelimit-*` parsing, bounded fetch timeouts), `pr-fetcher.ts` (dual-SHA metadata verification, paginated 3,000-cap manifests, stable `pulls.list` `state=all`), `pr-context-fetcher.ts` (`expectedHeadSha`-pinned bounded file reads), `review-publisher.ts` (hardcoded `event: 'COMMENT'`, `commit_id: expectedHeadSha`, App JWT `GET /app` bot identity resolution, HTTP `422` summary-only fallback, and bounded 4-factor `pulls.listReviews` reconciliation), `webhook-signature.ts`, `webhook-events.ts`, `installation.repository.ts`, and `webhook-acceptance.service.ts`.
- **Diff, File Selection, Orchestration & Fan-Out (`src/modules/reviews/` & `src/utils/path-safety.ts`)**: `diff-parser.ts` + `diff-line-map.ts` (multi-hunk line mapping & eligible `RIGHT`-side locations), `file-priority.ts` + `file-filter.ts` (production-before-test POSIX ordering, independent file-count/patch/context/total-bytes/AI-token budgets, `isPartial` & `partialReasons`), `summary-builder.ts` (sanitized summary Markdown, partial/overflow disclosures, dynamic fences, exact dual-SHA HTML provenance marker), `review-orchestrator.ts` (Steps 1–10 end-to-end dual-SHA `PR_REVIEW` pipeline with write-ahead `publishAttemptedAt` & `PUBLICATION_UNCERTAIN` recovery), and `branch-push.handler.ts` (bounded pages + page-1 reconciliation writing child outbox rows transactionally).
- **Database Foundation (`prisma/schema.prisma` & `src/database/repositories/`)**: MySQL 8 schema (incl. non-terminal `CONTEXT_READY` `ReviewRunStatus`) and repositories (`webhook-delivery.repository.ts`, `outbox.repository.ts`, `branch-push.repository.ts`, `review-run.repository.ts`) implementing atomic conditional outbox & review leases, logical push deduplication (`DEDUPLICATED`), and drifted-run `SUPERSEDED` transitions.
- **Queue & Idempotency Plumbing (`src/queue/`)**: `ioredis` connection factory, BullMQ queue configuration, colon-free non-numeric job ID & outbox idempotency key builders, Redis Lua `installation-limiter.ts`, and `queue-events.ts` telemetry.

Detailed planning & design docs:

- [AGENTS.md](AGENTS.md)
- [docs/PROJECT_OVERVIEW.md](docs/PROJECT_OVERVIEW.md)
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)
- [docs/IMPLEMENTATION_PLAN.md](docs/IMPLEMENTATION_PLAN.md)
- [docs/OPERATIONS_RUNBOOK.md](docs/OPERATIONS_RUNBOOK.md)

---

## Security Architecture

- **Zero execution of untrusted repository code**: static analysis uses `ts.createSourceFile` syntax-only parsing — never `ts.createProgram`, `tsconfig.json` loading, `child_process`, or PR scripts/tests.
- **Prompt injection & Markdown XSS defense**: PR content is isolated in `<untrusted_pr_data>` delimiters separate from `system_instruction`; rendered GitHub Markdown escapes raw HTML, neutralizes external links and `@mentions` outside fences, and uses dynamic code fences.
- **Webhook integrity & replay defense**: validates `X-Hub-Signature-256` over raw request bytes via `crypto.timingSafeEqual` before JSON parsing; rejects unverified payloads without persisting or enqueueing.
- **Outbound AI privacy**: disabled by default (`AI_REVIEW_ENABLED=false`, `AI_ALLOW_PRIVATE_REPOS=false`), gated by `AI_AUTHORIZED_INSTALLATIONS`, PEM-aware whole-buffer secret redaction (fail-closed on ambiguous continuations), and `store: false` with zero tools or URL fetching.
- **Transport, headers & error safety**: `NODE_ENV=production` enforces strict MySQL TLS, `rediss://` Redis TLS with verified certificates (`rejectUnauthorized: true`, optional Redis-only `REDIS_SSL_CA_FILE`), HTTPS `GITHUB_API_BASE_URL`, JSON-API security headers, Pino log redaction, and fail-closed `sanitizeErrorForPersistence()`.
- **Least-privilege GitHub App**: requests only `Metadata: Read`, `Contents: Read`, and `Pull requests: Read & Write`; publishes `COMMENT` reviews only (no approvals, change requests, merges, or commits).

---

## Prerequisites

- **Node.js**: `22.12.0` pinned in [`.nvmrc`](.nvmrc) (`>= 22.12.0` required by Prisma `7.10.1` engines `^20.19 || ^22.12 || >=24.0` and built-in `--env-file-if-exists=.env` loading; Node.js `22.9–22.11` is not supported.)
- **npm**: `11+` (with committed `package-lock.json`)
- **Docker & Docker Compose** (or local/remote **MySQL 8.x** and **Redis 7.x**)

---

## Local Setup & Clean Installation

1. **Clean dependency installation**:

   ```bash
   npm ci
   ```

   > **Prisma Client Note**: This repository intentionally avoids an unconditional root `postinstall` script. Immediately after a fresh `npm ci`, `@prisma/client` contains an uninitialized stub until Prisma Client is generated from [`prisma/schema.prisma`](prisma/schema.prisma). Run either `npm run prisma:generate` directly or `npm run build` (which enforces generation via `"prebuild": "npm run prisma:generate"`).

2. **Generate Prisma Client**:

   ```bash
   npm run prisma:generate
   ```

3. **Configure environment variables**:

   Copy `.env.example` to `.env` (never commit `.env` or private keys):

   ```bash
   cp .env.example .env
   ```

   `npm run dev:api`, `npm run dev:worker`, `npm run start:api`, and `npm run start:worker` all pass `--env-file-if-exists=.env` cleanly:
   - Local `.env` values are loaded automatically without manual shell `export`.
   - If `.env` is absent (for example in containers/CI), startup continues cleanly using externally injected environment variables.
   - Pre-existing shell/container environment variables take precedence over `.env` without logging secret values.

   Review at minimum:
   - `API_HOST` defaults to `127.0.0.1` for loopback-only local binding. **Explicitly set `API_HOST=0.0.0.0` in containerized deployments (Docker/Kubernetes) or behind external reverse proxies/load balancers** that connect over non-loopback network interfaces.
   - `DATABASE_URL`, `REDIS_URL`, and `REDIS_SSL_CA_FILE`: `.env.example` and `docker-compose.yml` use **development-only** credentials bound strictly to `127.0.0.1` (`127.0.0.1:3306` and `127.0.0.1:6379`). Never use default credentials or unauthenticated Redis in staging or production. **In `NODE_ENV=production`, `REDIS_URL` MUST use `rediss://` (TLS), non-empty auth password, non-loopback host, and verified certificates (`rejectUnauthorized: true`); `redis://`, `REDIS_TLS_REJECT_UNAUTHORIZED=false`, `NODE_TLS_REJECT_UNAUTHORIZED=0`, and insecure TLS query overrides fail startup immediately.** When Redis uses a private/custom CA, set optional **`REDIS_SSL_CA_FILE`** to an absolute path containing valid PEM CA certificate(s) (`CA:TRUE`, requires `rediss://`). It is loaded once at startup (`O_NONBLOCK`, regular-file target check allowing symlinks, bounded 1 MiB read) and **replaces** Node's default CA list strictly for the 4 Redis TLS clients — leaving process-wide TLS trust unchanged.
   - **Prisma 7 & MySQL Adapter**: Uses `prisma@7.10.1` + `@prisma/client@7.10.1` + `@prisma/adapter-mariadb@7.10.1` configured via root `prisma.config.ts`. To remediate transitive `effect` (`GHSA-7589-6fvf-x4pw`) and `mysql2` (`GHSA-f763-mv98-7rv9`) advisories within the `3.x` semver line without adopting Early Access Prisma 8 MySQL, `package.json` applies targeted `overrides` (`@prisma/config -> effect: "3.22.6"`, `prisma -> mysql2: "3.25.0"`) — remove once upstream `prisma@7.x` updates those ranges natively.
   - Worker lock vs. processing timeouts & resource budgets: `BULLMQ_LOCK_DURATION_MS` (`60000`) governs BullMQ's auto-renewed Redis lock & stalled-job detection independently from `REVIEW_MAX_PROCESSING_MS` (`120000`), which governs the abortable review pipeline deadline (`AbortController`). Independent review budget env vars support both canonical names (`MAX_PATCH_BYTES_PER_FILE`, `MAX_CONTEXT_FILE_BYTES`, `MAX_TOTAL_ANALYSIS_BYTES`, `MAX_AI_INPUT_CHARS`) and Milestone 3 aliases (`MAX_PATCH_BYTES`, `MAX_FILE_CONTEXT_BYTES`, `MAX_TOTAL_REVIEW_BYTES`, `MAX_TOTAL_AI_INPUT_TOKENS` default `30000`).
   - **GitHub App & Webhook Ingestion Settings** (required when receiving live webhooks on `POST /webhooks/github`; omit only during local unit/mocked runs or set placeholders in dev if not receiving webhooks):
     - Least-privilege GitHub App permissions: `Metadata: Read-only`, `Contents: Read-only`, `Pull requests: Read & Write`.
     - Webhook subscriptions: `pull_request` (handles `opened`, `synchronize`, `reopened`, `ready_for_review`, and `edited` base-branch retargeting) and `push` (subscribed globally; runtime filters to `ref.startsWith('refs/heads/') && deleted === false`).
     - Env vars: `GITHUB_APP_ID` (decimal integer string), `GITHUB_PRIVATE_KEY` (PKCS8/RSA PEM supporting multiline or `\n`-escaped single-line), `GITHUB_WEBHOOK_SECRET`, `GITHUB_API_BASE_URL` (default `https://api.github.com`; requires `https://` in production and permits `http://` only for explicit loopback dev endpoints, rejecting embedded credentials, queries, and fragments), `MAX_WEBHOOK_BODY_BYTES` (default `26214400` = 25 MiB; `WEBHOOK_MAX_BODY_BYTES` supported as legacy alias), `MAX_WEBHOOK_INFLIGHT_BYTES` (default `104857600` = 100 MiB aggregate weighted in-flight buffer budget), and `MAX_CONCURRENT_WEBHOOK_REQUESTS` (default `20`).
   - **AI Privacy, Authorization & Gemini API Controls (Milestone 5)**:
     - Safe defaults: `AI_REVIEW_ENABLED=false` and `AI_ALLOW_PRIVATE_REPOS=false`.
     - `AI_AUTHORIZED_INSTALLATIONS`: comma-separated decimal GitHub App installation IDs (`/^\d+$/`). **An empty list denies all AI calls** (public repos are never auto-authorized). Changes require a **process restart**.
     - Private repositories additionally require **both** `AI_ALLOW_PRIVATE_REPOS=true` and `GEMINI_BILLING_TIER=paid`. `GEMINI_BILLING_TIER` is strictly an **operator-provided assertion, not a runtime-verified billing entitlement**.
     - Uses pinned `@google/genai` `"3.7.0"` Interactions API (`client.interactions.create`) with explicit **`store: false`**, zero tools, and separated `system_instruction`. **`store: false` opts out of server-side Interaction object storage only and does NOT replace applicable Gemini API data-use terms.**
     - `GEMINI_MODEL` is strictly runtime-configured (for example `gemini-4-hydrogen` as a configurable candidate), kept independent of Antigravity's development model, with optional `GEMINI_MODEL_CONTEXT_WINDOW_TOKENS` for output-capacity reservation (omitted when unknown so no fixed context size is assumed). Incomplete AI credentials/model or free billing assertions do not crash API/Worker startup and instead fail closed per request (`CONFIGURATION_INVALID` / `PRIVATE_REPOSITORY_NOT_AUTHORIZED`) while keeping static analysis and Worker queues operational. When `AI_REVIEW_ENABLED=true`, Worker probes `client.models.get` non-blockingly and publishes sanitized health snapshots to Redis (API `/health/ready` reports `degraded` if Worker snapshot is missing, stale, config-missing, or circuit-open, never falsely reporting `'healthy'`).

4. **Start MySQL 8 and Redis 7 via Docker Compose and apply migrations**:

   ```bash
   docker compose up -d
   npm run prisma:migrate:deploy
   ```

---

## Development & Production Workflows

API and Worker processes run independently (use separate terminals).

### Development Mode

After `npm ci` and `npm run prisma:generate` (and starting MySQL/Redis):

```bash
# Optional verification before starting watchers
npm run typecheck
npm run lint
npm test

# Terminal 1: API Server (loads .env automatically if present)
npm run dev:api

# Terminal 2: BullMQ Worker (loads .env automatically if present)
npm run dev:worker
```

### Production Build & Execution

The clean build sequence automatically runs Prisma generation (`prebuild`) before TypeScript compilation (`tsc -p tsconfig.build.json`):

```bash
# Clean install, generate Prisma Client + compile dist/, and run tests
npm ci
npm run build
npm test

# Deploy migrations to target MySQL 8 database
npm run prisma:migrate:deploy

# Terminal 1 / Process 1: API Server (reads .env if present; external env vars override .env)
npm run start:api

# Terminal 2 / Process 2: BullMQ Worker (reads .env if present; external env vars override .env)
npm run start:worker
```

> **Production Container / Dependency Caveat**: `npm ci --omit=dev` alone does not run schema-specific `prisma generate`, and `npm` still installs `prisma`, `@prisma/config`, `deepmerge-ts`, and `effect` because `package-lock.json` classifies `prisma` as `devOptional` via `@prisma/client`'s `peerOptional` dependency edge. Build Prisma Client via `npm run build` (which triggers `prebuild`) in a build stage and retain the generated `node_modules/.prisma` and `node_modules/@prisma/client` artifacts alongside `dist/`.

### Containerization & Operations Documentation (Milestone 8 Phase 0)

- Production multi-stage non-root images: [`Dockerfile.api`](Dockerfile.api) and [`Dockerfile.worker`](Dockerfile.worker) (with [`.dockerignore`](.dockerignore), pinned to `node:22.12.0-bookworm-slim` matching [`.nvmrc`](.nvmrc)). _Docker builds remain `NOT RUN` locally because Docker CLI is unavailable on this host; verify in `M8-A03`._
- Full production env requirements, TLS requirements, Worker heartbeat interpretation, logging/correlation tracing, graceful shutdown, rollback prep, and static-vs-AI separation: [docs/OPERATIONS_RUNBOOK.md](docs/OPERATIONS_RUNBOOK.md).

### Health Checks

- **Liveness (API-only)**: `GET http://localhost:3000/health/live` -> `200 OK`
- **Readiness (MySQL + Redis + single-replica Worker heartbeat)**: `GET http://localhost:3000/health/ready` -> `200 OK` when MySQL, Redis, and the Worker heartbeat (`ai_pr_reviewer:worker_health:v1`, reflecting real BullMQ consumer readiness, Outbox dispatcher health telemetry, and Worker MySQL connectivity — independent of AI enablement) are healthy; `503 Service Unavailable` otherwise. AI/Gemini degradation remains informational and never blocks static-only readiness.
- **Single-replica Worker constraint**: Supported MVP topology requires **exactly one active Worker replica** (no autoscaling, no overlapping rolling restarts). No automated enforcement exists in this repo; external deployment orchestration must enforce `replicas = 1` with stop-before-start restarts. During Worker restart, `/health/ready` may temporarily return `503` while `/health/live` stays `200`. See [docs/OPERATIONS_RUNBOOK.md](docs/OPERATIONS_RUNBOOK.md).

---

## Verification & Testing

Run after `npm ci` and `npm run prisma:generate` (or `npm run build`):

```bash
# Regenerate Prisma Client explicitly
npm run prisma:generate

# TypeScript strict typecheck
npm run typecheck

# Production build (runs prebuild -> prisma:generate -> tsc -p tsconfig.build.json)
npm run build

# ESLint (includes architecture boundary & no-child_process checks)
npm run lint

# Prettier formatting check
npm run format:check

# Vitest unit & mocked integration suite (never calls live Gemini or GitHub APIs)
npm test

# Deterministic synthetic evaluation suites
npm run eval:static
npm run eval:ai
npm run eval:combined
npm run test:eval
```

### Opt-In Manual Gemini Model Smoke Verification (synthetic input only; incurs API charges)

```powershell
# PowerShell: verifies live GEMINI_MODEL reachability and Interactions structured JSON using synthetic code
$env:RUN_GEMINI_SMOKE_TEST='true'
npx tsx --env-file-if-exists=.env tests/smoke/gemini-model.smoke.ts
```

> **Live Infrastructure & Provider Note**: Automated tests mock MySQL/Prisma, Redis/ioredis, BullMQ `Queue`, and Gemini SDK clients so they run without external services. Live Node.js `22.12.0` container/staging validation, Docker builds, MySQL 8, Redis 7 TLS/ACL, POSIX `mkfifo` CA-loader check, `prisma migrate deploy`, GitHub App E2E, and live Gemini API verification remain pending.

### Continuous Integration

[`.github/workflows/ci.yml`](.github/workflows/ci.yml) runs on pushes and pull requests targeting `main` using the Node.js version pinned in [`.nvmrc`](.nvmrc) with read-only repository permissions (`contents: read`): `npm ci`, `npm run prisma:generate`, `npm run format:check`, `npm run lint`, `npm run typecheck`, `npm run build`, and `npm test`.

---

## Milestone Progress & Current Limitations

| Milestone / Item                       | Status                        | Summary                                                                                                                                                                               |
| -------------------------------------- | ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Milestones 1–4.1.1                     | Accepted (source level)       | Express API, transactional MySQL outbox, branch-push fan-out, dual-SHA fetchers, syntax-only AST engine (`SEC001`–`SEC006`, `REL001`–`REL002`) with token provenance.                 |
| Milestones 5–5.1.8                     | Accepted (source level)       | Optional Gemini Interactions adapter (`store: false`, zero tools), fail-closed authorization, PEM-aware secret redaction, exact bounded diff LCS provenance.                          |
| Milestones 6–6.1.1                     | Accepted (source level)       | End-to-end `PR_REVIEW` orchestration, `COMMENT`-only publishing, 4-factor reconciliation, `UTC_TIMESTAMP(3)` lease fencing, `MEDIUMTEXT` summary storage, 3-mode evals.               |
| Milestones 7–7.1.1                     | Accepted (source level)       | Adversarial hardening, Prisma `7.10.1` + Node `>=22.12.0`, production `rediss://` enforcement, HTTP security headers, secret-aware error sanitizer.                                   |
| Milestone 8 Phase 0                    | Accepted (source level)       | Production `Dockerfile.api`/`Dockerfile.worker`, prod env/TLS fail-fast, single-replica Worker heartbeat + BullMQ loop probe + Outbox cycle-completion telemetry, operations runbook. |
| M8-B03 (`REDIS_SSL_CA_FILE`)           | Accepted (source level)       | Option B implemented: per-client Redis CA trust (replaces default CA for Redis only, requires `rediss://`, `O_NONBLOCK`, bounded 1 MiB read, zero global trust change).               |
| Milestone 8 Phase 1 Blueprint (Rev. 4) | Design only (not provisioned) | Dedicated Linux validation environment design documenting `m8_restore`, post-DNAT `DOCKER-USER`, explicit DNS aliases, `recovery-driver`, `GITHUB_MOCK`, PITR & RTO design.           |
| **`R-02` / `AC-14` Outbox fencing**    | **OPEN**                      | Outbox stale-worker active-lease/fencing decision remains pending deterministic live concurrency validation (`M8-B07`).                                                               |
| Live Infrastructure Validation         | **`NOT RUN`**                 | Node.js `22.12.0` staging/container runs, Docker builds, MySQL 8 TLS/PITR, Redis 7 TLS/ACL, GitHub App E2E, and Gemini smoke test have not been executed against live infrastructure. |

### Production Limitations

- **Not production-ready**: live MySQL 8 TLS/PITR, Redis 7 TLS/ACL, POSIX `mkfifo` CA-loader checks, container builds, GitHub App E2E, and optional Gemini smoke testing have not yet executed on staging infrastructure.
- **Single-replica Worker MVP**: deployment must enforce `replicas = 1` with stop-before-start restarts (single global heartbeat key).
- **Open Outbox fencing decision (`R-02` / `AC-14`)**: stale-worker active-lease/fencing behavior requires deterministic live concurrency validation before production sign-off.
- **Language & analysis scope**: JavaScript and TypeScript (`.js`, `.jsx`, `.ts`, `.tsx`) only; syntax-only AST checks cannot perform cross-file taint or type-checked promise analysis.

## Future Scope

- Execute Milestone 8 Phase 1–2 validation against isolated Linux infrastructure (Docker, MySQL 8 TLS/PITR, Redis 7 TLS/ACL, dedicated GitHub App test repo, and opt-in synthetic Gemini smoke checks).
- Resolve `R-02` / `AC-14` Outbox stale-worker fencing based on deterministic live concurrency evidence.
- Post-MVP enhancements tracked in planning docs: database-backed AI authorization controls, multi-replica Worker heartbeat/registry support, additional language analyzers, and an optional web dashboard.
