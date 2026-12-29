# Operations Runbook & Deployment Preparation Guide

**Project**: AI-Powered GitHub Pull Request Code Reviewer
**Baseline**: Milestone 8 — Phase 0 (Preparation & Foundational Production Gaps)
**Runtime**: Node.js `22.12.0` (`.nvmrc`; `engines.node >= 22.12.0`, required by Prisma `7.10.1`)

> **Verification Status Notice**: Automated unit/mocked-integration suites run without live infrastructure. **Docker image builds, live MySQL 8 TLS handshakes, live Redis 7 TLS handshakes, MySQL binary-log/PITR recovery, live GitHub App webhooks/publishing, and live Gemini API calls are NOT verified yet.** Do NOT treat Phase 0 completion as production readiness. The Outbox stale-worker fencing decision (`R-02` / `AC-14`) also remains open and was intentionally **not** modified in Phase 0.

---

## 1. Required Production Environment Variables (`NODE_ENV=production`)

Inject secrets through your platform secret manager (never bake `.env` or `.pem` files into container images).

| Variable                                   | Requirement in Production                                                                                                   | Notes                                                                                                                                        |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `NODE_ENV`                                 | `production`                                                                                                                | Activates fail-fast TLS, credential, and sanitized error rules.                                                                              |
| `API_HOST` / `API_PORT`                    | `0.0.0.0` (containers) / `3000` (default)                                                                                   | `Dockerfile.api` sets `API_HOST=0.0.0.0`; bind ingress TLS in front of the API.                                                              |
| `DATABASE_URL`                             | Required `mysql://user:pass@host:3306/db?sslmode=verify-identity` (or `required`/`require`/`strict`/`verify-ca`/`true`/`1`) | Rejects loopback/unspecified hosts, empty/placeholder passwords, and missing/weak TLS.                                                       |
| `DATABASE_SSL_CA` / `DATABASE_SSL_CA_FILE` | Optional (set at most one)                                                                                                  | Inline/escaped PEM cert bundle or mounted **absolute path** to a private MySQL CA file (relative, empty, `\0`, and `..` paths rejected).     |
| `REDIS_URL`                                | Required `rediss://user:pass@host:6380` (or `:pass@`)                                                                       | Rejects `redis://`, loopback/unspecified hosts, empty/placeholder passwords, insecure TLS.                                                   |
| `REDIS_SSL_CA_FILE`                        | Optional absolute path to a PEM CA certificate bundle (`CA:TRUE`); requires `rediss://`                                     | Loaded once at startup; replaces (not appends) Node's default CA list strictly for the 4 Redis TLS clients; never touches global Node trust. |
| `REDIS_TLS_REJECT_UNAUTHORIZED`            | Must NOT be `false` (default `true`)                                                                                        | Certificate verification cannot be disabled.                                                                                                 |
| `NODE_TLS_REJECT_UNAUTHORIZED`             | Must NOT be `0` or `false`                                                                                                  | Global TLS bypass is rejected at startup in production.                                                                                      |
| `GITHUB_APP_ID`                            | Required positive non-zero decimal string (`/^[1-9]\d*$/`)                                                                  | Enforced at startup in production (`P0-03`).                                                                                                 |
| `GITHUB_PRIVATE_KEY`                       | Required valid PKCS8/RSA/EC PEM private key (multiline or `\n`-escaped)                                                     | Cryptographically parsed via `node:crypto` `createPrivateKey()`; never logged.                                                               |
| `GITHUB_WEBHOOK_SECRET`                    | Required non-placeholder secret, minimum `16` characters                                                                    | Used for timing-safe raw-body `X-Hub-Signature-256` HMAC verification.                                                                       |
| `GITHUB_API_BASE_URL`                      | Optional (default `https://api.github.com`); must be `https://` in production                                               | Rejects credentials, query strings, fragments, and all `http://` URLs in production.                                                         |
| `AI_REVIEW_ENABLED`                        | Default **`false`** (static-only mode)                                                                                      | Keep `false` until Gemini gates (`AC-12`, `AC-13`) pass.                                                                                     |
| `AI_ALLOW_PRIVATE_REPOS`                   | Default **`false`**                                                                                                         | Requires `AC-16` **HIGH** release-gate operator attestation before enabling.                                                                 |
| `AI_AUTHORIZED_INSTALLATIONS`              | Default empty (denies all AI calls)                                                                                         | Comma-separated decimal installation IDs. **Restart Worker/API on change.**                                                                  |
| `GEMINI_BILLING_TIER`                      | Default `free` (`free` \| `paid`)                                                                                           | Operator-asserted only, NOT runtime-verified.                                                                                                |
| `GEMINI_API_KEY` / `GEMINI_MODEL`          | Optional when AI disabled                                                                                                   | Incomplete AI config degrades AI only — never crashes the Worker.                                                                            |

Core tuning defaults (optional overrides): `LOG_LEVEL=info`, `SHUTDOWN_TIMEOUT_MS=15000`, `WORKER_CONCURRENCY=5`, `MAX_CONCURRENT_REVIEWS_PER_INSTALLATION=2`, `BULLMQ_LOCK_DURATION_MS=60000`, `REVIEW_MAX_PROCESSING_MS=120000`, `OUTBOX_POLL_INTERVAL_MS=5000`, `MAX_OUTBOX_PENDING=500`, `MAX_WEBHOOK_BODY_BYTES=26214400`, `MAX_WEBHOOK_INFLIGHT_BYTES=104857600`, `REVIEW_DRAFT_PRS=false`.

---

## 2. API Deployment Instructions

1. Build image (run once Docker is available — **not yet executed in Phase 0**):
   ```bash
   docker build -f Dockerfile.api -t ai-pr-reviewer-api:<tag> .
   ```
2. Apply pending Prisma migrations via a dedicated migration job (never inside the API container startup):
   ```bash
   npm run prisma:migrate:deploy
   ```
3. Deploy behind a **TLS-terminating ingress / reverse proxy** that:
   - Emits `Strict-Transport-Security` (the API intentionally omits HSTS since it serves plain HTTP inside the cluster).
   - Forwards webhook payloads **byte-for-byte unmodified** (do NOT re-serialize JSON or decompress/re-compress request bodies).
   - Supports request bodies up to `25 MiB` (`26,214,400` bytes) on `POST /webhooks/github`.
   - Sets read/write timeouts compatible with `server.requestTimeout = 30000` and `server.headersTimeout = 10000`.
4. Do NOT enable Express `trust proxy` unless a deliberate proxy-trust design is implemented and reviewed.
5. Runtime entry point: `node dist/api/server.js` (non-root `USER node`, UID `1000`, read-only `/app`).
6. Container health check uses `GET http://127.0.0.1:${API_PORT}/health/live` (liveness only); wire ingress/orchestrator readiness traffic probes to `GET /health/ready`.

---

## 3. Worker Deployment Instructions

1. Build image (**not yet executed in Phase 0**):
   ```bash
   docker build -f Dockerfile.worker -t ai-pr-reviewer-worker:<tag> .
   ```
2. Run as an **independent process/container** sharing the same validated `DATABASE_URL`, `REDIS_URL`, `GITHUB_*`, and (optional) `AI_*` settings as the API.
3. Runtime entry point: `node dist/workers/review.worker.js` (non-root `USER node`, UID `1000`, read-only `/app`, no exposed HTTP port).
4. `Dockerfile.worker` intentionally omits a fake container `HEALTHCHECK`. Supervise Worker readiness using the API's `GET /health/ready` (`checks.worker` / `worker`) plus process exit status.
5. **Single-replica MVP Worker constraint (`P0-R3` — MANDATORY)**:
   - The supported MVP deployment topology is **EXACTLY ONE active Worker replica**.
   - The heartbeat uses a single global Redis key (`ai_pr_reviewer:worker_health:v1`, `EX 90`, refreshed every `30s`). Multiple simultaneous Worker replicas can overwrite one another's status.
   - **Multiple simultaneous Worker replicas are unsupported.**
   - **Worker autoscaling (e.g., HPA) is unsupported.**
   - **Overlapping old/new Worker instances during rolling deployments are unsupported** (use a stop-before-start / `Recreate` strategy).
   - **External enforcement required**: This repository contains **no** automated single-replica enforcement control (no Kubernetes manifests, Helm charts, Terraform, or heartbeat leader election; `docker-compose.yml` is local development only). Deployment orchestration **must** enforce replica count `= 1` and prevent overlap (e.g., Kubernetes `replicas: 1` with `strategy.type: Recreate`, ECS `desiredCount: 1` with `maximumPercent: 100` / `minimumHealthyPercent: 0`, or a single systemd/Compose unit without `--scale`).
   - During a Worker restart, API `GET /health/ready` may temporarily return `503` (expected while the heartbeat transitions `stopping` → `missing` / `connecting` → `healthy`). API `GET /health/live` remains independently `200`.
   - Multi-replica Worker support requires a separate per-worker heartbeat registry and aggregate readiness design (not part of Phase 0).
6. Ensure `SUPPORTED_EVENT_TYPES` matches the deployed image (`['PR_REVIEW', 'BRANCH_PUSH', 'BRANCH_PUSH_CONTINUE']`).
7. If Redis is unreachable past `REDIS_CONNECT_TIMEOUT_MS` at Worker boot, the BullMQ consumer closes its Redis sockets cleanly (no orphans), consumer health stays `degraded` (`GET /health/ready` returns `503`), and `OutboxDispatcher` keeps polling MySQL independently. Restart the Worker once Redis is restored.

---

## 4. Database TLS Configuration Requirements

- Production `DATABASE_URL` **must** specify a strict TLS query parameter (`?sslmode=verify-identity`, `required`, `require`, `strict`, `verify-ca`, `true`, or `1`) and non-placeholder credentials against a non-loopback host.
- `src/database/prisma.ts` passes `ssl: { rejectUnauthorized: true, minVersion: 'TLSv1.2', ...(ca ? { ca } : {}) }` to `@prisma/adapter-mariadb@7.10.1` (`mariadb@3.5.4`).
- If your MySQL 8 server uses a private or cloud-specific root CA (not in Node's default trust store), supply **either** `DATABASE_SSL_CA` (inline/`\n`-escaped PEM bundle) **or** `DATABASE_SSL_CA_FILE` (absolute path to mounted read-only CA file — never both).
- **Important limitation**: Startup validation enforces fail-closed TLS _configuration_ only. It does **NOT** prove live TLS negotiation, CA-chain validation, hostname/SAN enforcement, or server cipher selection. Execute all 7 driver-level checks in **`M8-B04`** against a live MySQL 8 TLS server (`SHOW STATUS LIKE 'Ssl_cipher'`) before production GO.
- Recommended server-side enforcement: configure MySQL 8 with `require_secure_transport = ON` and TLS 1.2+.

---

## 5. Redis TLS Configuration Requirements

- Production `REDIS_URL` **must** use `rediss://` with non-empty authentication password (ACL `user:pass` or `:pass`), non-loopback host, and verified certificates (`rejectUnauthorized: true`).
- `src/queue/redis.ts` sets TLS SNI `servername` for DNS hostnames (omits `servername` for IPv4/IPv6 literals per RFC 6066) across all 4 client roles (`api-health`, `api-queue`, `worker-queue`, `worker-blocking`).
- When Redis uses a private/custom CA, set `REDIS_SSL_CA_FILE` to a mounted absolute path containing valid PEM CA certificate(s) (`BasicConstraints: CA:TRUE`). Requires `rediss://` (rejected fail-closed with plaintext `redis://` even in non-production). The bundle is validated and loaded once at startup (non-blocking open, regular-file target check allowing symlinks such as Kubernetes/Docker secret mounts, bounded 1 MiB read loop preventing growth bypass) and passed strictly to those 4 `ioredis` TLS clients via Node's `ca` option — which **replaces** (does not append to) Node's default trusted CA list for Redis only, leaving Node.js process-wide trust (e.g., GitHub API HTTPS requests) and MySQL TLS completely untouched. Include the full required CA chain if needed; invalid, missing, empty, unreadable, non-regular, oversized, non-CA, or private-key-containing files fail startup closed without falling back to system trust.
- Query overrides such as `rejectUnauthorized=false`, `checkServerIdentity=false`, `insecure=true`, empty `servername=`, `REDIS_TLS_REJECT_UNAUTHORIZED=false`, and `NODE_TLS_REJECT_UNAUTHORIZED=0` fail startup immediately.
- Configure Redis 7 with plain port disabled (`--port 0 --tls-port 6380`), ACL authentication, and persistence (`--appendonly yes`).
- **Live TLS handshake, CA/SNI rejection, AOF restart, and Lua limiter behavior remain pending `M8-C01`–`M8-C05`.**

---

## 6. Health-Check & Worker Heartbeat Interpretation

| Endpoint / Field                  | Meaning                                                                                                                                                                                                                                                            | HTTP Status                                                                                                                                     |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /health/live`                | **API-only process liveness** (`service: 'api'`, `uptimeSeconds`). Does NOT inspect MySQL, Redis, Worker, or AI.                                                                                                                                                   | Always `200` while Express responds.                                                                                                            |
| `GET /health/ready`               | Overall system readiness: checks `mysql`, `redis`, and (on `src/api/server.ts`) **required `worker` heartbeat**. Includes `outbox` metrics and `ai` status (informational).                                                                                        | `200 ready` iff `mysql=up`, `redis=up`, and `worker.status='healthy'`; else `503`.                                                              |
| `worker.status = healthy`         | Fresh heartbeat (`<= 90s`), `outboxDispatcherStatus` is `healthy` or `processing` (within configured bounds), `consumerStatus` is `ready` (when event types are enabled; `not_required` when empty), and Worker's own MySQL probe succeeded (`mysqlUp=true`).      | Contributes `checks.worker.status = 'up'`.                                                                                                      |
| `worker.status = degraded`        | Heartbeat present, but Worker reports `starting`/`failing`/`stalled`/`stopped` outbox dispatcher, `constructed`/`connecting`/`reconnecting`/`degraded`/`closed`/`stopping` consumer, failed MySQL probe, or `stopping`. Meaningful when `AI_REVIEW_ENABLED=false`. | Forces `503 not_ready` (`checks.worker.status = 'down'`). Inspect `worker.errorCode`, `worker.consumerStatus`, `worker.outboxDispatcherStatus`. |
| `worker.status = missing`         | Redis key `ai_pr_reviewer:worker_health:v1` absent (Worker never started, crashed & TTL expired, or Redis flushed).                                                                                                                                                | Forces `503 not_ready` (`WORKER_HEARTBEAT_MISSING`).                                                                                            |
| `worker.status = stale`           | Heartbeat age `> 90s` or future clock skew `> 30s` (`WORKER_HEARTBEAT_STALE` / `WORKER_HEARTBEAT_CLOCK_SKEW`).                                                                                                                                                     | Forces `503 not_ready`. Check Worker hang/crash and NTP clock sync.                                                                             |
| `worker.status = unknown`         | Redis read failed or heartbeat payload failed Zod validation (`WORKER_HEARTBEAT_READ_ERROR` / `WORKER_HEARTBEAT_INVALID`).                                                                                                                                         | Forces `503 not_ready`.                                                                                                                         |
| `ai.status = disabled / degraded` | `disabled` when `AI_REVIEW_ENABLED=false`; `degraded` when Gemini probe/config/circuit fails. **Does NOT cause `503` on `/health/ready`** — static-only pipeline stays available.                                                                                  | Informational only; never blocks static readiness.                                                                                              |

Alert on: `/health/ready` returning `503` sustained `> 2m`, `outbox.oldestSupportedPendingAgeSeconds > 900`, `outbox.pendingCount > MAX_OUTBOX_PENDING * 0.8`, `ai.status === 'degraded'` (only when AI is enabled), and repeated `stalledCount` increments in BullMQ telemetry logs.

---

## 7. Startup Failure Troubleshooting

All startup errors pass through `sanitizeErrorForPersistence()` and write `Fatal API/Worker startup failure [CODE]: ...` to `stderr` without printing raw URLs, passwords, or keys.

- **`CONFIGURATION_ERROR` on `DATABASE_URL`**: Verify `mysql://` scheme, non-loopback host, non-empty non-placeholder password, and explicit strict TLS parameter (`?sslmode=verify-identity` or `?sslmode=required`). Check that `DATABASE_SSL_CA` and `DATABASE_SSL_CA_FILE` are not both set, and that `DATABASE_SSL_CA_FILE` is a **non-empty absolute path** without `\0` or `..` pointing to valid PEM X.509 certificate(s).
- **`CONFIGURATION_ERROR` on `REDIS_URL` / TLS flags**: Verify `rediss://` scheme, non-loopback host, non-empty non-placeholder password, no insecure TLS query params, and neither `REDIS_TLS_REJECT_UNAUTHORIZED=false` nor `NODE_TLS_REJECT_UNAUTHORIZED=0`.
- **`CONFIGURATION_ERROR` on `GITHUB_*`**: In production, confirm `GITHUB_APP_ID` is a positive non-zero decimal string, `GITHUB_PRIVATE_KEY` is a valid PKCS8/RSA/EC PEM private key (if single-line, escape newlines as `\n`), and `GITHUB_WEBHOOK_SECRET` is `>= 16` chars and non-placeholder.
- **`CONFIGURATION_ERROR` on `AI_AUTHORIZED_INSTALLATIONS`**: Must be comma-separated decimal strings (`/^\d+$/`). Remember: missing `GEMINI_API_KEY` or `GEMINI_MODEL` does **not** terminate Worker startup; AI simply degrades fail-closed.
- **Node engine mismatch**: Confirm `node -v` is `>= 22.12.0` (`.nvmrc` pins `22.12.0`). Node `22.9–22.11` is unsupported by Prisma `7.10.1`.
- **Missing `@prisma/client` generated files**: Run `npm run prisma:generate` (or `npm run build`, which triggers `prebuild`).

---

## 8. Logging & Correlation-ID Troubleshooting

Logs are emitted as structured JSON via Pino (`src/utils/logger.ts`) with automatic key redaction (`authorization`, `x-hub-signature-256`, `x-goog-api-key`, `cookie`, `token`, `privateKey`, `apiKey`, `secret`, `password`, `databaseUrl`, `redisUrl`), query-string stripping (`extractNormalizedPathname`), `BigInt` decimal serialization, and centralized error sanitization (`sanitizeErrorForPersistence()`).

**Tracing a single PR review end-to-end**:

1. Start from the HTTP ingress log using `req.id` (`X-Request-Id` response header) or webhook log `'Processed verified GitHub webhook delivery'` containing `{ requestId, correlationId, deliveryId, eventName, httpStatus, status }`.
2. Filter Worker & BullMQ logs by `correlationId` (= `deliveryId` for PR reviews/branch pushes, or `parentPushId` for continuations) or `jobId` (`pr_review_r<githubRepoId>_p<prNumber>_b<baseSha>_h<headSha>`).
3. Inspect `ReviewOrchestrator` lifecycle records (`Starting PR review orchestration`, `Skipping...` / `Deferring...`, `Persisted PR review analysis findings and summary`, `Completed end-to-end PR review orchestration`, `Adopted previously submitted GitHub PR review...`, `PUBLICATION_RETRYABLE`, `PUBLICATION_UNCERTAIN`, or failure/stale-lease warnings) tied together by:
   - `correlationId` / `deliveryId`
   - `jobId` / `attemptsMade`
   - `workerId`
   - `installationId` / `githubRepoId` / `prNumber`
   - `baseSha` / `headSha`
   - `reviewRunId` / `leaseVersion`
   - `durationMs` / `errorCode` / `status`
4. **Privacy guarantee**: Operational logs never include source code, PR diffs, prompts, PR titles, raw webhook bodies, credentials, or private keys. (Note: `ReviewOrchestrator` also intentionally omits `repositoryFullName`; use `githubRepoId` + `installationId`.)

---

## 9. Graceful Shutdown Expectations

Both API and Worker listen for `SIGINT` and `SIGTERM` via `ShutdownCoordinator` (`SHUTDOWN_TIMEOUT_MS=15000` default) using exec-form PID 1 `CMD ["node", "dist/..."]`:

- **API shutdown order**: `http-server` (closes listener + idle connections) → `review-queue` → `redis-queue` → `redis-health` → `prisma`.
- **Worker shutdown order**: `worker-heartbeat` (stops timer & publishes `stopping` with short `<= 30s` TTL) → `ai-health-refresh` → `branch-push-recovery` → `outbox-dispatcher` (finishes active cycle & releases leases) → `worker-consumer` (closes BullMQ Worker & blocking Redis connection) → `review-queue` → `redis-queue` → `prisma`.
- Set orchestrator `terminationGracePeriodSeconds` to **`>= 25s`** (strictly above `SHUTDOWN_TIMEOUT_MS=15000` plus buffer) so containers drain cleanly before `SIGKILL`.
- If a Worker receives `SIGKILL` mid-review, active MySQL leases expire at `UTC_TIMESTAMP(3)` and recovery reconciles `publishAttemptedAt` via 4 factors (`bot`, `commit_id`, dual-SHA marker, `COMMENTED`) without duplicate GitHub reviews.

---

## 10. Deployment Rollback Preparation

1. **Before deploying**:
   - Confirm verified backup creation, integrity checksum, separate-database restore drill, and **MySQL binary-log/PITR evidence** (`M8-B08`) against the proposed `<= 5 minute` production RPO and `<= 30 minute` RTO. (A daily logical dump alone cannot satisfy a 5-minute production RPO; block production if PITR is absent unless an alternative RPO is formally approved.)
   - Record the prior API/Worker image tags and verify schema compatibility.
2. **Never assume non-destructive/additive DDL makes a rollback safe.** Assess compatibility per [MILESTONE_8_ACCEPTANCE_CRITERIA.md](MILESTONE_8_ACCEPTANCE_CRITERIA.md) Section 4.2:
   - Roll back application image only when the prior version tolerates every current column, nullability, length, and persisted enum/state value.
   - **Forward-fix instead** when newer enum states (e.g., `PUBLICATION_RETRYABLE`), oversized `MEDIUMTEXT` rows, altered `leaseVersion` semantics, or irreversible data changes exist.
3. **Incident actions**:
   - **Suspected secret leak**: Stop API & Worker immediately, rotate compromised credentials, quarantine logs.
   - **Duplicate review or unexpected state (`!= COMMENTED`)**: Stop Worker (`SIGTERM`) while API keeps durably accepting webhooks into MySQL `PENDING`; inspect `review_runs.publishAttemptedAt` and `pulls.listReviews`.
   - **Gemini anomaly / cost spike**: Set `AI_REVIEW_ENABLED=false` (or empty `AI_AUTHORIZED_INSTALLATIONS`) and restart Worker; static-only review continues uninterrupted.

---

## 11. Secret-Management Requirements

- Generate unique, high-entropy credentials for MySQL, Redis, `GITHUB_WEBHOOK_SECRET` (`>= 32` random bytes recommended), and (if used) `GEMINI_API_KEY`.
- Store secrets exclusively in a dedicated secret manager / encrypted orchestrator secrets — never commit `.env`, `.pem`, `.key`, `.crt`, or credentials to Git or Docker build contexts (`.dockerignore` excludes them).
- Rotate `GITHUB_PRIVATE_KEY` and `GITHUB_WEBHOOK_SECRET` via staged rollout (overlap webhooks briefly during secret rotation if supported, or pause traffic minimally).
- Keep non-production GitHub App credentials and disposable test repositories strictly separated from production credentials and repositories.
- Treat `GEMINI_BILLING_TIER` as an operator assertion; protect the billing project with budget caps/alerts and maintain written attestation (`AC-16`) before enabling private AI.

---

## 12. Static-Only Operation vs. Optional AI Functionality

- **Static-Only Mode (Default & Initial Canary)**:
  - `AI_REVIEW_ENABLED=false`, `AI_ALLOW_PRIVATE_REPOS=false`, `AI_AUTHORIZED_INSTALLATIONS=""`.
  - Zero Gemini API keys required, zero outbound calls to Gemini, zero repository data leaves your infrastructure toward an LLM.
  - `GET /health/ready` reports `ai.status = 'disabled'` and still enforces `mysql`, `redis`, and `worker` readiness.
  - Runs pure syntax-only `ts.createSourceFile()` static analysis (`SEC001`–`SEC006`, `REL001`–`REL002`) with `COMMENT`-only GitHub publishing.
- **Optional AI Mode (Strictly Opt-In)**:
  - Requires `AC-12` (synthetic smoke, `store: false`, zero tools, redaction, circuit breaker) and `AC-13` (expanded labelled eval corpus) **before** setting `AI_REVIEW_ENABLED=true` with explicit installation IDs in `AI_AUTHORIZED_INSTALLATIONS` (restart required).
  - Private repositories additionally require **`AC-16` (HIGH release gate)** signed operator attestation covering **both** paid billing tier (`GEMINI_BILLING_TIER=paid`) and applicable Gemini API data-use terms (`store: false` opts out of Interaction storage only and is NOT a substitute for data-use approval), before setting `AI_ALLOW_PRIVATE_REPOS=true`.
  - Gemini outages degrade `ai.status` to `degraded` without crashing the Worker or blocking static-only PR reviews.

---

## 13. Verified Locally vs. Pending Live Infrastructure Testing

| Area                                                                                   | Status                                                          |
| -------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| `env.ts` / `database-url.ts` / `redis-url.ts` validation rules (incl. abs CA path)     | Unit-tested locally (mocked; no live DB/Redis)                  |
| `ConsumerHealthTracker`, `OutboxDispatcher` telemetry, `WorkerHeartbeatLoop`, `/ready` | Unit/integration-tested locally (fake emitters/mocked DB/Redis) |
| Live BullMQ/ioredis Redis reconnection & blocking-connection recovery                  | **`NOT RUN`** — live Redis 7 absent (`M8-C01`–`M8-C05`)         |
| Single-replica Worker orchestration enforcement (external control)                     | **Not in repo** — must be enforced by deployment orchestrator   |
| Correlation-ID propagation & log sanitization                                          | Unit/integration-tested locally (mocked)                        |
| `typecheck`, `lint`, `format:check`, `build`, Vitest suites                            | Executed in Phase 0 (see Phase 0 report for exact results)      |
| `Dockerfile.api` / `Dockerfile.worker` build, non-root boot, Node `22.12.0` container  | **`NOT RUN`** — Docker CLI absent on dev host (`M8-A01`–`A03`)  |
| Live MySQL 8 migrations, `MEDIUMTEXT`, `PrismaMariaDb` 7-point TLS, `Ssl_cipher`       | **`NOT RUN`** — live MySQL 8 absent (`M8-B01`–`M8-B06`)         |
| Outbox stale-worker fencing & clock-skew decision (`R-02` / `AC-14`)                   | **OPEN** — intentionally untouched in Phase 0 (`M8-B07`)        |
| Logical backup integrity, separate-DB restore & MySQL binlog/PITR (`<= 5 min` RPO)     | **`NOT RUN`** — live MySQL 8 + PITR absent (`M8-B08`)           |
| Live Redis 7 TLS handshake, CA/SNI negatives, AOF restart, Lua limiter                 | **`NOT RUN`** — live Redis 7 absent (`M8-C01`–`M8-C05`)         |
| Live GitHub App E2E, negative permission proof, failure injection, canary secret grep  | **`NOT RUN`** — test App/isolated pre-prod absent (`M8-D`/`F`)  |
| Live Gemini smoke test & expanded eval corpus (conditional on AI enablement)           | **`NOT RUN`** — optional; AI disabled by default (`M8-E`)       |
