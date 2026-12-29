# Milestone 7 / 7.1 — Release Readiness & Go/No-Go Assessment

**Date**: 2026-12-27
**Decision**: **NO-GO for direct production deployment / GO for isolated staging & dedicated test-repository rollout (pending live MySQL 8, Redis 7 TLS, Docker, GitHub App & Gemini smoke verification below)**

---

## 1. Summary Status Matrix

| Area                                                                       | Status                  | Evidence / Notes                                                                                                                                                                                                                                      |
| -------------------------------------------------------------------------- | ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Codebase security audit & M7 fixes (`M7-001`–`M7-003`)                     | **COMPLETE**            | Cross-installation binding, 512-char/BIDI/encoded-slash path checks, invisible-char prompt delimiter stripping (`docs/security/MILESTONE_7_SECURITY_AUDIT.md`).                                                                                       |
| M7.1 hardening (Blockers 1–3 & 5)                                          | **COMPLETE**            | Mandatory production `rediss://` TLS + auth + cert verification; JSON-API HTTP security headers (`trust proxy: false`); structured fail-closed `error-sanitizer.ts` (ReDoS fixed); shared `src/utils/diff-syntax-provenance.ts` static/AI.            |
| Prisma 7 dependency remediation (Blocker 4)                                | **COMPLETE (CLI/Mock)** | Upgraded `prisma@7.10.1` + `@prisma/client@7.10.1` + `@prisma/adapter-mariadb@7.10.1` + `prisma.config.ts` with targeted `3.x` overrides (`effect@3.22.6`, `mysql2@3.25.0`). `npm audit --json` = **0 vulnerabilities**. Live MySQL pending.          |
| Automated unit/integration/security tests                                  | **PASS**                | `npm ci`, `prisma:validate`, `prisma:generate`, `typecheck`, `build`, `lint`, `format:check`, `npm test` (`44/44` files, `303/303` tests, `9.84s`) all exit `0`.                                                                                      |
| Three-mode deterministic evaluation gates                                  | **PASS (Mocked AI)**    | `npm run test:eval` exit `0`, `allGatesPassed: true` (`staticOnly`: `TP=21, FP=0, FN=0`; `aiOnlyMocked`: `TP=3, FP=0, FN=0`; `combinedStaticAndAiMocked`: `TP=7, FP=0, FN=0`, `ambiguousProvenanceRejected=true`). Small corpus — NOT live LLM proof. |
| Real disposable MySQL 8 clean & upgrade migrations, `MEDIUMTEXT`/`utf8mb4` | **NOT RUN**             | Docker and MySQL 8 are unavailable in this environment (`127.0.0.1:3306` closed).                                                                                                                                                                     |
| Real Redis 7 TLS & BullMQ retry/outage recovery                            | **NOT RUN**             | Docker and Redis 7 are unavailable in this environment (`127.0.0.1:6379` closed).                                                                                                                                                                     |
| Docker Compose E2E smoke test                                              | **NOT RUN**             | Docker binary missing in this environment; production `Dockerfile`s are not yet included in repo.                                                                                                                                                     |
| Live GitHub App read-only / test-repo integration                          | **NOT RUN**             | No `GITHUB_APP_ID`, `GITHUB_PRIVATE_KEY`, or `GITHUB_WEBHOOK_SECRET` configured; zero live reviews published.                                                                                                                                         |
| Live Gemini API synthetic smoke test (`tests/smoke/gemini-model.smoke.ts`) | **NOT RUN**             | `RUN_GEMINI_SMOKE_TEST` and `GEMINI_API_KEY` not set; zero live Gemini calls made.                                                                                                                                                                    |

---

## 2. Production & Staging Configuration Requirements

- `NODE_ENV=production`, `LOG_LEVEL=info`, `API_HOST=0.0.0.0` strictly behind a TLS-terminating reverse proxy/ingress.
- **Ingress Headers**: Configure `Strict-Transport-Security: max-age=31536000; includeSubDomains` at the TLS-terminating ingress (the app intentionally sets `trust proxy: false` and emits `X-Content-Type-Options: nosniff`, `Cache-Control: no-store`, `Referrer-Policy: no-referrer`, `X-Frame-Options: DENY`, and `Permissions-Policy`, omitting CSP for a JSON-only API).
- **Database (`DATABASE_URL`)**: Dedicated least-privilege MySQL 8 user, strong secret, TLS enforced (`?sslmode=required` triggers `ssl: { rejectUnauthorized: true }` in `PrismaMariaDb`), `utf8mb4` server/database charset & collation; never reuse `docker-compose.yml` development credentials.
- **Redis (`REDIS_URL`)**: Enforced at startup in `NODE_ENV=production` — MUST use `rediss://`, non-empty auth password, non-loopback host, non-placeholder password, and `rejectUnauthorized: true` (`REDIS_TLS_REJECT_UNAUTHORIZED=false`, `NODE_TLS_REJECT_UNAUTHORIZED=0`, and insecure query params fail startup). Enable AOF persistence.
- **GitHub App**: Least-privilege permissions only (`Metadata: Read`, `Contents: Read`, `Pull requests: Read & Write`), subscribed to `pull_request` and `push`, strong random `GITHUB_WEBHOOK_SECRET`, PKCS8 private key injected via secret manager.
- **AI Privacy & Rollout**:
  - Start with `AI_REVIEW_ENABLED=false` and `AI_ALLOW_PRIVATE_REPOS=false`.
  - Keep `AI_AUTHORIZED_INSTALLATIONS` empty until onboarding a dedicated test installation (process restart required on change).
  - Never send private/proprietary code on a Free Tier key (`GEMINI_BILLING_TIER=paid` is an operator assertion, not runtime-verified).
  - Run `tests/smoke/gemini-model.smoke.ts` with `RUN_GEMINI_SMOKE_TEST=true` on synthetic input first; `store: false` opts out of Interaction storage only and does not replace Gemini API data-use terms.

---

## 3. Safe Prisma 7 Migration & Rollback Considerations

- **Prisma 7 Overrides**: Track upstream `prisma@7.x` releases and remove `package.json` `overrides` once `@prisma/config` pins `effect >= 3.22.1` and `prisma` pins `mysql2 >= 3.25.0`. Do not adopt Prisma 8 MySQL while it remains Early Access.
- **Migration Compatibility**: All 5 historical migration directories (6 files under `prisma/migrations/` including `migration_lock.toml`) are unchanged, `ReviewRun.summaryMarkdown` remains `MEDIUMTEXT`, and all lease/fencing raw SQL uses MySQL `UTC_TIMESTAMP(3)`.
- **Node.js Baseline**: Minimum supported Node.js engine corrected to `>=22.12.0` (aligned with Prisma `7.10.1` `^20.19 || ^22.12 || >=24.0`). Node.js `22.9–22.11` is unsupported.
- **Rollback**: If Prisma 7 `@prisma/adapter-mariadb` exhibits unexpected runtime behavior in staging against MySQL 8, roll back application artifacts to the prior verified Milestone 6.1.1 / 7 image (`prisma@6.19.3`) without modifying database tables (zero schema DDL changed between M6.1.1 and M7.1).

---

## 4. Remaining Risks & Pre-Production Gate Checklist (Execute on Target Staging Host)

1. Run `docker compose up -d` (MySQL 8 + Redis 7) on an isolated host with Docker installed (plus TLS-enabled Redis staging instance for `NODE_ENV=production` testing).
2. Test **clean** `npm run prisma:migrate:deploy` and **upgrade** from Milestone 6 schema with pre-existing rows preserved, verifying `PrismaMariaDb` connection pooling, `UTC_TIMESTAMP(3)` raw SQL, and BigInt serialization.
3. Verify MySQL column DDL and `utf8mb4` emoji round-trip:
   ```sql
   SHOW FULL COLUMNS FROM review_runs LIKE 'summaryMarkdown';
   ```
   Confirm `Type = mediumtext` and `Collation` uses `utf8mb4_*`.
4. Exercise concurrent workers against real MySQL leases (`leaseVersion` + `UTC_TIMESTAMP(3)`), real TLS Redis/BullMQ `review-retry` `Retry-After` deferral, Redis outage/recovery, and graceful `SIGINT`/`SIGTERM` shutdown.
5. Configure a dedicated non-production GitHub test repository (read-only checks first, `AI_REVIEW_ENABLED=false`), then authorize a single test PR review before enabling any AI installation allowlist.
6. Run `RUN_GEMINI_SMOKE_TEST=true npx tsx --env-file-if-exists=.env tests/smoke/gemini-model.smoke.ts` with synthetic input and expand the labelled evaluation corpus (30+ realistic PRs per mode) before broad rollout.
7. Add production `Dockerfile`s (API & Worker) and verify `npm ci` + `npm run build` container startup cleanly.
