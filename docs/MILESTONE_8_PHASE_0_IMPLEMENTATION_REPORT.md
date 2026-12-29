# Milestone 8 — Phase 0 Implementation Report

**Project**: AI-Powered GitHub Pull Request Code Reviewer
**Phase**: Milestone 8, Phase 0 (`P0-01`–`P0-06`) — Preparation & Foundational Production Gaps
**Status**: **READY FOR INDEPENDENT SOURCE-LEVEL REVIEW (NOT ACCEPTED; PHASE 1 NOT STARTED)**

---

## A. Executive Summary

- **Implemented**: All six authorized Phase 0 work areas were implemented minimally on top of the accepted Milestone 7.1.1 baseline:
  - `P0-01`: Multi-stage, non-root, read-only-app production Dockerfiles (`Dockerfile.api`, `Dockerfile.worker`) and strict `.dockerignore`.
  - `P0-02`: `.nvmrc` pinned to `22.12.0`, aligned with `package.json` (`>=22.12.0`), Dockerfiles, `README.md`, and `docs/OPERATIONS_RUNBOOK.md`.
  - `P0-03`: Fail-closed production environment validation (`src/config/env.ts`, `src/utils/database-url.ts`, `src/database/prisma.ts`) requiring valid non-placeholder GitHub App credentials and strict TLS/non-placeholder/non-loopback MySQL configuration (with optional `DATABASE_SSL_CA` / `DATABASE_SSL_CA_FILE`).
  - `P0-04`: Bounded Redis Worker heartbeat (`src/queue/worker-health-store.ts`) reflecting actual `OutboxDispatcher` state, BullMQ consumer startup, and Worker MySQL connectivity (meaningful even when `AI_REVIEW_ENABLED=false`), integrated into API `GET /health/ready` while keeping `GET /health/live` API-only.
  - `P0-05`: Structured, privacy-preserving correlation-ID lifecycle logging across `webhook.controller.ts`, `queue-events.ts`, `review-orchestrator.ts`, and `branch-push.handler.ts`.
  - `P0-06`: Comprehensive operational runbook (`docs/OPERATIONS_RUNBOOK.md`), `README.md`, and `.env.example` updates covering all 12 deployment preparation topics.
- **Incomplete / Not Run**:
  - Docker CLI is unavailable on this Windows host (`v26.7.0`), so `docker build`, container boot, UID `1000` check, and `deps`/`builder` Prisma artifact verification remain **`NOT RUN`** (must run in `M8-A01`–`M8-A03`).
  - Live MySQL 8 (migrations, `MEDIUMTEXT`, `PrismaMariaDb` 7-point TLS, `Ssl_cipher`, backup/PITR), live Redis 7 TLS, live GitHub App webhooks/publishing, and optional live Gemini smoke checks remain **`NOT RUN`**.
  - Outbox stale-worker fencing (`R-02` / `AC-14`) remains intentionally **open and untouched** per Phase 0 boundaries.
- **Review readiness**: Ready for independent source-level review of Phase 0 changes. Automated tests passing do **not** constitute production readiness.

---

## B. Changed-File Inventory

| File Path                                               | Action   | Work Item        | Summary of Changes                                                                                                                                                               |
| ------------------------------------------------------- | -------- | ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `.nvmrc`                                                | Created  | `P0-02`          | Pins approved Node.js runtime to `22.12.0`.                                                                                                                                      |
| `.dockerignore`                                         | Created  | `P0-01`          | Excludes `node_modules`, `dist`, `.git`, `.env*`, keys/certs, `tests`, `docs`, archives, logs, and local compose files from Docker build context.                                |
| `Dockerfile.api`                                        | Created  | `P0-01`          | 3-stage `node:22.12.0-bookworm-slim` API image (`deps`, `builder`, `runtime`), read-only `/app`, non-root `USER node`, `/health/live` Node `fetch` check, exec-form PID 1.       |
| `Dockerfile.worker`                                     | Created  | `P0-01`          | 3-stage `node:22.12.0-bookworm-slim` Worker image, read-only `/app`, non-root `USER node`, no HTTP port, no fake `HEALTHCHECK`, exec-form PID 1.                                 |
| `src/utils/database-url.ts`                             | Created  | `P0-03`          | Centralized `DATABASE_URL` validator rejecting weak/missing/conflicting TLS, placeholder passwords, and loopback hosts in production; rejects TLS-disable params in all envs.    |
| `src/config/env.ts`                                     | Modified | `P0-03`          | Enforces required valid non-placeholder `GITHUB_APP_ID`, `GITHUB_PRIVATE_KEY` (`createPrivateKey`), `GITHUB_WEBHOOK_SECRET` (`>=16` chars), `DATABASE_URL`, and CA options.      |
| `src/database/prisma.ts`                                | Modified | `P0-03`          | Exported `parseMySqlAdapterConfig()`, invokes `validateDatabaseUrl()`, supports `DATABASE_SSL_CA` / `DATABASE_SSL_CA_FILE` (`X509Certificate`), sets `ssl.minVersion: TLSv1.2`.  |
| `src/types/review.types.ts`                             | Modified | `P0-04`          | Added `WorkerHealthStatus`, `WorkerHealthState`, and `WorkerDependencyCheckResult`.                                                                                              |
| `src/queue/worker-health-store.ts`                      | Created  | `P0-04`          | Implemented `evaluateWorkerHeartbeatStatus`, `publishWorkerHeartbeat`, `readWorkerHealthSnapshot`, and single-flight `WorkerHeartbeatLoop` (`EX 90`, `30s` tick, `stopping`).    |
| `src/api/controllers/health.controller.ts`              | Modified | `P0-04`          | Added optional `getWorkerHealth` and `requireWorker` (defaults to `true` when wired); gates `/health/ready` (`503` if Worker unhealthy even with AI disabled); `/live` API-only. |
| `src/api/app.ts`                                        | Modified | `P0-04`, `P0-05` | Forwards `getWorkerHealth` / `requireWorker` to `/health` and `logger` to webhook router.                                                                                        |
| `src/api/server.ts`                                     | Modified | `P0-03`, `P0-04` | Passes `sslCa`/`sslCaFile` to `createPrismaClient()` and wires `readWorkerHealthSnapshot` with `requireWorker: true`.                                                            |
| `src/workers/review.worker.ts`                          | Modified | `P0-03`, `P0-04` | Passes `sslCa`/`sslCaFile` to `createPrismaClient()`, starts `WorkerHeartbeatLoop` (checks dispatcher, consumer, MySQL), registers `worker-heartbeat` first shutdown hook.       |
| `src/api/controllers/webhook.controller.ts`             | Modified | `P0-05`          | Added optional `logger` emitting `{ requestId, correlationId, deliveryId, eventName, httpStatus, status }` without raw bodies or secrets.                                        |
| `src/queue/queue-events.ts`                             | Modified | `P0-05`          | Adds safe extracted correlation fields (`correlationId`, `deliveryId`, `parentPushId`, `installationId`, `githubRepoId`, `prNumber`) on `completed`/`failed` telemetry.          |
| `src/modules/reviews/review-orchestrator.ts`            | Modified | `P0-05`          | Adds bounded lifecycle logs (`start`, lease non-claim, `SUPERSEDED`/`SKIPPED`, analysis persisted, `PUBLICATION_RETRYABLE`/`UNCERTAIN`, complete, reconcile, failure/stale).     |
| `src/modules/reviews/branch-push.handler.ts`            | Modified | `P0-05`          | Accepts optional `jobId`/`attemptsMade` and adds `correlationId`, `installationId`, and job metadata to batch completion log.                                                    |
| `docs/OPERATIONS_RUNBOOK.md`                            | Created  | `P0-06`          | Covers all 12 deployment preparation topics plus verified-vs-pending status matrix.                                                                                              |
| `README.md`                                             | Modified | `P0-02`, `P0-06` | Aligns Node `22.12.0` `.nvmrc`, documents Dockerfiles and `OPERATIONS_RUNBOOK.md`, updates `/health/live` vs. `/health/ready` description.                                       |
| `.env.example`                                          | Modified | `P0-03`, `P0-06` | Documents production `DATABASE_URL` TLS requirements and optional `DATABASE_SSL_CA` / `DATABASE_SSL_CA_FILE`.                                                                    |
| `tests/unit/env.test.ts`                                | Modified | `P0-03`          | Added `PROD_BASE_ENV` (ephemeral EC keypair via `generateKeyPairSync`) and regression tests for `GITHUB_*`, `DATABASE_URL` TLS/placeholders/loopback, CA validation.             |
| `tests/unit/database-and-redis.test.ts`                 | Modified | `P0-03`          | Updated prod `createPrismaClient` fixtures and added `parseMySqlAdapterConfig` TLS + fail-closed assertions.                                                                     |
| `tests/integration/health-and-error-middleware.test.ts` | Modified | `P0-03`, `P0-04` | Updated prod fixture; added regression test proving `/health/ready` returns `503` when Worker heartbeat missing while AI disabled and `/health/live` remains `200`.              |
| `tests/integration/webhook-http.test.ts`                | Modified | `P0-03`          | Updated prod `createTestConfig` fixture with ephemeral EC keypair and TLS non-loopback `DATABASE_URL` (zero assertions weakened).                                                |
| `tests/unit/worker-health-and-logging.test.ts`          | Created  | `P0-04`, `P0-05` | Regression tests for heartbeat lifecycle, false-positive prevention, stale/missing/skewed/invalid detection, BullMQ telemetry correlation, and orchestrator log redaction.       |
| `docs/MILESTONE_8_PHASE_0_IMPLEMENTATION_REPORT.md`     | Created  | Report           | This Phase 0 implementation report.                                                                                                                                              |

---

## C. Architecture & Security Analysis

- **Docker security decisions (`Dockerfile.api`, `Dockerfile.worker`, `.dockerignore`)**:
  - Multi-stage (`deps` → `builder` → `runtime`) on `node:22.12.0-bookworm-slim` (matches `.nvmrc` and Prisma `7.10.1` glibc/OpenSSL baseline).
  - `deps` runs `npm ci --omit=dev --ignore-scripts` so production runtime dependencies install without executing arbitrary package install scripts; `builder` runs `npm ci` + `npm run build` (`prisma generate` + `tsc -p tsconfig.build.json`) and copies only `node_modules/.prisma`, `node_modules/@prisma/client`, and `dist/`.
  - Files owned `root:node` with `chmod -R a-w,u+rX,g+rX,o-rwx /app`; runtime executes as non-root `USER node` (UID `1000`).
  - Exec-form `CMD ["node", "dist/..."]` ensures PID 1 signal delivery for `SIGINT`/`SIGTERM`.
  - API `HEALTHCHECK` hits `/health/live` using built-in `fetch` (no `curl`/`wget`) so transient dependency outages do not restart-loop healthy API containers. Worker intentionally omits a fake `HEALTHCHECK` because it has no HTTP server; readiness is reported via Redis heartbeat on API `/health/ready`.
  - **Caveat**: `.prisma`/`@prisma/client` artifact copy and `--omit=dev` behavior could not be executed locally without Docker and **must** be verified in `M8-A03`.
- **Production environment validation (`src/config/env.ts`)**:
  - `GITHUB_APP_ID`: required positive non-zero decimal string (`/^[1-9]\d*$/`) in production.
  - `GITHUB_PRIVATE_KEY`: required non-placeholder PEM block normalized for `\n`-escaped strings and parsed cryptographically via `node:crypto` `createPrivateKey()`; never echoed in errors.
  - `GITHUB_WEBHOOK_SECRET`: required non-placeholder value (`>= 16` chars) in production.
  - Non-production (`development` / `test`) retains optional `GITHUB_*` compatibility.
  - `AI_REVIEW_ENABLED=false` and `AI_ALLOW_PRIVATE_REPOS=false` remain unchanged safe defaults; incomplete Gemini config still degrades AI without terminating the Worker.
- **Database TLS enforcement (`src/utils/database-url.ts`, `src/database/prisma.ts`)**:
  - Enforced in both `loadEnvConfig()` and `createPrismaClient()` so direct callers cannot bypass validation.
  - In production: rejects non-`mysql://`, loopback/unspecified hosts (incl. `127.0.0.0/8`, `::`, `::1`, `localhost.`, IPv4-mapped IPv6 loopback), missing username/password, known placeholder passwords (`reviewer_password`, `password`, `changeme`, etc.), missing TLS query params, weak/disabled params (`preferred`, `disabled`, `false`, `0`, `allow`), conflicting multi-param overrides (`?sslmode=required&ssl=false`), and TLS-disable params in **all** environments.
  - Supports optional private/custom CA via `DATABASE_SSL_CA` (inline/escaped PEM) or `DATABASE_SSL_CA_FILE` (absolute path, no `\0` or `..`), validated via `node:crypto` `X509Certificate`; rejects setting both simultaneously.
  - Passes `ssl: { rejectUnauthorized: true, minVersion: 'TLSv1.2', ...(ca ? { ca } : {}) }` to `@prisma/adapter-mariadb@7.10.1`.
  - **Honesty caveat**: Configuration enforcement does **not** prove live TLS negotiation against MySQL 8; all 7 driver-level TLS/auth checks (`Ssl_cipher`, CA chain, hostname/SAN, invalid cert rejection, TLS-unavailable failure) remain pending `M8-B04`.
- **Worker heartbeat & health-check semantics (`src/queue/worker-health-store.ts`, `health.controller.ts`)**:
  - Single-flight periodic loop (`30s` interval, `EX 90` TTL, `unref()`) evaluates `outboxDispatcher.isRunning()`, `consumerStarted`, and the Worker's own bounded MySQL health probe — preventing a false-positive `healthy` report from a merely alive process.
  - On graceful shutdown, `worker-heartbeat` stops its timer and writes `stopping` (`TTL <= 30s`) before tearing down the dispatcher, consumer, Redis, or MySQL.
  - `GET /health/live` remains API-only (`200`). `GET /health/ready` enforces `mysql=up && redis=up && worker.status='healthy'` when `getWorkerHealth` is wired (`requireWorker: true` in `src/api/server.ts`), returning `503 not_ready` on `missing`, `stale`, `degraded`, or `unknown` heartbeats **even when `AI_REVIEW_ENABLED=false`**. AI degradation remains informational and never blocks static-only readiness.
  - Known MVP limitation: single Redis key (`ai_pr_reviewer:worker_health:v1`) suits single-replica Workers; multi-replica Workers should transition to a per-worker heartbeat registry if zero-blip rolling shutdowns are required.
- **Correlation-ID propagation & logging redaction**:
  - Chain: HTTP `X-Request-Id` (`req.id`) → webhook log (`requestId`, `correlationId=deliveryId`, `deliveryId`, `eventName`, `httpStatus`, `status`) → BullMQ telemetry (`correlationId`, `deliveryId` / `parentPushId`, `jobId`, `attemptsMade`, `installationId`, `githubRepoId`, `prNumber`) → `ReviewOrchestrator` & `BranchPushHandler` (`correlationId`, `deliveryId`/`parentPushId`, `jobId`, `attemptsMade`, `workerId`, `installationId`, `githubRepoId`, `prNumber`, `baseSha`, `headSha`, `reviewRunId`, `leaseVersion`, `durationMs`, `status`, `errorCode`).
  - All error messages pass through `sanitizeErrorForPersistence()`. Logs omit `prTitle`, `repositoryFullName`, source code, diffs, prompts, raw webhook payloads, tokens, and private keys.

---

## D. Test Evidence

Final sequential verification run (after fixing 1 test cast in `worker-health-and-logging.test.ts`, 1 `no-useless-assignment` lint error in `worker-health-store.ts`, and formatting 5 files with Prettier):

| Check                     | Command                                                                    | Result                                                                                    |
| ------------------------- | -------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| TypeScript typecheck      | `npm run typecheck` (`tsc --noEmit`)                                       | **PASS** (exit `0`)                                                                       |
| ESLint                    | `npm run lint` (`eslint .`)                                                | **PASS** (exit `0`, `0` errors, `0` warnings)                                             |
| Prettier                  | `npm run format:check` (`prettier --check .`)                              | **PASS** (exit `0`, `All matched files use Prettier code style!`)                         |
| Production build          | `npm run build` (`prisma generate` v7.10.1 + `tsc -p tsconfig.build.json`) | **PASS** (exit `0`, Prisma Client generated in `121ms`)                                   |
| Unit / mocked tests       | `npm test` (`vitest run`)                                                  | **PASS** (exit `0`, **`45/45` files, `314/314` tests, `0` failed, `0` skipped**, `8.47s`) |
| Docker image builds       | `docker build -f Dockerfile.api ...` / `Dockerfile.worker`                 | **`NOT RUN`** (`docker` CLI not installed on this Windows host)                           |
| Live MySQL 8 / TLS / PITR | `M8-B01`–`M8-B08`                                                          | **`NOT RUN`** (live MySQL 8 absent; Phase 1/2 scope)                                      |
| Live Redis 7 TLS          | `M8-C01`–`M8-C05`                                                          | **`NOT RUN`** (live Redis 7 absent; Phase 1 scope)                                        |
| Live GitHub / Gemini      | `M8-D01`–`M8-D06`, `M8-E01`–`M8-E04`                                       | **`NOT RUN`** (credentials/test repo absent; Phase 1/2 scope)                             |

---

## E. Scope Compliance

- **Outbox implementation untouched**: Confirmed (`src/database/repositories/outbox.repository.ts` mtime `12/5/2026 8:26:46 PM`; `src/workers/outbox-dispatcher.ts` mtime `12/5/2026 8:23:08 PM`). No Outbox `leaseVersion`, locking, retry, or dispatch changes were made.
- **Prisma schema & migrations untouched**: Confirmed (`prisma/schema.prisma` mtime `12/27/2026 9:17:00 PM`; zero migration changes; `ReviewRun.summaryMarkdown` remains `MEDIUMTEXT`).
- **Dependencies untouched**: Confirmed (`package.json` and `package-lock.json` mtime `12/27/2026 9:55:04 PM`; Prisma `7.10.1` retained despite CLI notice of `8.0.1`).
- **Gemini remains disabled by default**: `AI_REVIEW_ENABLED=false`, `AI_ALLOW_PRIVATE_REPOS=false`, `store: false`, zero tools, and AI modules untouched.
- **GitHub permissions & publishing untouched**: `src/modules/github/review-publisher.ts` untouched; `COMMENT`-only publishing and least-privilege permissions preserved.
- **No production deployment, no production credentials, no unrelated features, no Phase 1 started.**

---

## F. Remaining Risks & Live Infrastructure Dependencies

1. **Dockerfiles untested live (`R-08`, `R-09`)**: Multi-stage build, `node:22.12.0-bookworm-slim` compatibility, `--omit=dev --ignore-scripts` + `.prisma` copy, and non-root execution must be verified in `M8-A01`–`M8-A03`.
2. **MySQL TLS configuration ≠ live TLS verification (`R-03`, `M8-B04`)**: Live `PrismaMariaDb` TLS handshake, CA chain, hostname/SAN, invalid cert rejection, `Ssl_cipher`, auth error handling, and TLS-unavailable failure remain pending.
3. **Outbox stale-worker fencing (`R-02` / `AC-14`)**: Open production-blocking architectural decision pending `M8-B07` deterministic concurrency evidence + source analysis.
4. **Backup / PITR (`R-01`, `AC-04`, `M8-B08`)**: Actual MySQL binary-log/PITR evidence for the proposed `<= 5 minute` production RPO and measured RTO (`<= 30 minutes`) remain pending.
5. **Single-key Worker heartbeat limitation**: Clean for single-replica MVP; multi-replica Workers need a per-worker heartbeat key/registry to avoid transient `degraded` readiness during rolling restarts.
6. **Live Redis 7 TLS (`R-05`), GitHub App E2E & negative perms (`R-10`), failure injection (`AC-08`/`AC-09`), and conditional Gemini (`R-11`/`R-12`/`AC-12`/`AC-13`/`AC-16`)**: All remain `NOT RUN`.
