# Milestone 8 — Architectural Review Corrections Report

**Project**: AI-Powered GitHub Pull Request Code Reviewer
**Status**: **PLANNING ONLY — IMPLEMENTATION HAS NOT BEGUN**
**Baseline**: Milestone 7.1.1 (accepted at source-review level; live infrastructure validation `NOT RUN`; production decision remains **`NO-GO`**)

---

## 1. Five Architectural Review Corrections Addressed

### Correction 1 — Staging and Production Gate Consistency

- **What changed**: Explicitly distinguished four lifecycle phases across all Milestone 8 planning documents:
  1. **Pre-Staging Validation** (clean CI/build host + ephemeral containers before staging deployment).
  2. **Isolated Pre-Production Integration Testing** (dedicated disposable/isolated MySQL 8, Redis 7 TLS, test GitHub App/repo, and optional synthetic Gemini proxy executed **before production approval**).
  3. **Staging Deployment Requirements** (persistent non-production staging environment with production-parity env checks, observability, runbooks, and non-destructive soak).
  4. **Production Deployment Requirements** (static-only canary → staged rollout; zero destructive, fault-injection, adversarial, backup/restore, TLS negative, or permission-probe tests permitted in production).
- **Gate alignment**: Updated `AC-04`, `AC-06`, `AC-08`, and `AC-09` (plus the corresponding `Lifecycle Phase` column in the test matrix and Section 3/Section 5 of the readiness plan) to remove the prior ambiguities (`run in staging DB` / `executed _during_ staging`) and state unambiguously that MySQL TLS, migration, lease-fencing, backup/restore, GitHub App E2E, negative permission proof (`AC-07`), security failure injection, and secret-leak tests run against disposable/isolated pre-production infrastructure **before production approval**, never against production.

### Correction 2 — Risk Severity Consistency (`R-04` vs. `AC-10`)

- **What changed**: Reclassified `R-04` (missing mandatory GitHub App credentials — `GITHUB_APP_ID`, `GITHUB_PRIVATE_KEY`, `GITHUB_WEBHOOK_SECRET` — at API/Worker startup in `NODE_ENV=production`) from `**MEDIUM**` to `**HIGH**` in [MILESTONE_8_RISK_REGISTER.md](MILESTONE_8_RISK_REGISTER.md), matching `AC-10` (`**HIGH**`).
- **All-document search & alignment**: Verified every mention of `R-04` and `AC-10` across all four updated documents — every reference now classifies `R-04` and `AC-10` consistently as **HIGH** (`MILESTONE_8_PRODUCTION_READINESS_PLAN.md`, `MILESTONE_8_TEST_MATRIX.md` `M8-A05`, `MILESTONE_8_RISK_REGISTER.md` `R-04`, `MILESTONE_8_ACCEPTANCE_CRITERIA.md` `AC-10`).
- **No unrelated severity changes**: All other 17 risk severities (`R-01`–`R-03`, `R-05`–`R-18`) remain unchanged.

### Correction 3 — Outbox Clock & Concurrency Validation (`R-02`, `M8-B07`, `AC-14`)

- **What changed**: Strengthened `R-02`, `M8-B07`, `AC-14`, and Workstream B to cover all **9 required validation dimensions**:
  1. Multiple concurrent `OutboxDispatcher` instances.
  2. Application clock skew (skewed hosts vs. MySQL `UTC_TIMESTAMP(3)`).
  3. Event eligibility (`nextAttemptAt` and supported vs. deferred unsupported event types).
  4. Retry scheduling (`recordFailure()` delay and `attempts` progression).
  5. Lease expiration (`lockedUntil`).
  6. Expired-lease metrics accuracy (`getMetrics().expiredLeases`).
  7. Duplicate queue dispatch count.
  8. Database idempotency and review uniqueness (`review_runs` 4-column unique key, `idempotencyKey`, monotonic `leaseVersion`).
  9. Recovery after abrupt dispatcher termination (`SIGKILL`).
- **Source facts cited**: Confirmed in `src/database/repositories/outbox.repository.ts` that `claimPendingBatch()` (lines 155–185), `recordFailure()` (lines 280–310), and `getMetrics()` (line 372) use application-provided `new Date()` rather than MySQL `UTC_TIMESTAMP(3)`, and `recordFailure()` predicates on `lockedBy` without an active lease-expiry check or monotonic fencing token.
- **Boundary & decision rule**: Explicitly documented that **BullMQ deduplication alone does NOT guarantee correctness**; MySQL-authoritative lease fencing and database uniqueness remain the correctness boundary. Any decision to migrate `OutboxRepository` to `UTC_TIMESTAMP(3)` must be grounded in measured `M8-B07` evidence and architectural analysis. **No migration was implemented.**

### Correction 4 — Driver-Level MySQL TLS Verification (Workstream B, `M8-B04`, `AC-04`, `R-03`)

- **What changed**: Strengthened Workstream B, `M8-B04`, `AC-04`, and `R-03` so `?sslmode=required` in `DATABASE_URL` is **never assumed to prove secure transport**.
- **URL validation vs. driver-level TLS gap (source-verified)**:
  - `src/config/env.ts` (`isValidDatabaseUrl`, lines 97–106) checks only `mysql://`, non-empty hostname, and non-empty database pathname; it does not enforce TLS parameters or reject placeholder passwords in `NODE_ENV=production`.
  - `src/database/prisma.ts` (`parseMySqlAdapterConfig`, lines 43–68) translates recognized `sslmode` / `sslaccept` / `ssl` values (`required`, `require`, `strict`, `verify-ca`, `verify-identity`, `true`, `1`) to `ssl: { rejectUnauthorized: true }`, but does **not** pass a custom `ca` bundle, does **not** explicitly configure `checkServerIdentity`, and silently omits `ssl` when parameters are absent or unrecognized.
- **7 mandatory `PrismaMariaDb` live checks added to `M8-B04` and `AC-04`**:
  1. TLS activation.
  2. CA chain verification.
  3. Hostname/SAN verification.
  4. Invalid/expired/untrusted certificate rejection.
  5. MySQL `SHOW STATUS LIKE 'Ssl_cipher'` inspection.
  6. Authentication failure (sanitized error, zero credential leak).
  7. Connection failure when TLS is unavailable (no silent plaintext fallback).
- **No application code was changed.**

### Correction 5 — Backup, Integrity, Restore, RPO/RTO & Forward-Fix Policy (Workstream B, `M8-B08`, `AC-04`, Rollback Section)

- **What changed**: Removed the prior statement claiming `zero destructive schema DDL exists between M6.1.1 and M7.1.1` implies rollback safety. Added an explicit policy stating that **non-destructive or additive DDL never guarantees reversibility on its own**.
- **Expanded `M8-B08` and Workstream B requirements**:
  1. Verified backup creation.
  2. Backup integrity validation (SHA-256 checksum + parse/structure check).
  3. Restore into a **separate disposable database** (never overwriting the source DB).
  4. Application/schema compatibility assessment (prior vs. target app versions, nullability, lengths, enum values, in-flight records).
  5. Explicit **proposed RPO/RTO targets** (labeled as planning assumptions pending ops confirmation):
     - Isolated pre-prod / staging: RPO `<= 24 hours`, RTO `<= 30 minutes`.
     - Production (proposed): RPO `<= 5 minutes` (PITR/binlogs + encrypted snapshots; `<= 24 hours` daily dump requires explicit Release Owner waiver), RTO `<= 30 minutes`.
  6. Concrete evidence of restored records and schema parity.
  7. Explicit **forward-fix vs. application rollback** conditions (plus separate recovery database criteria for corruption/partial DDL/destructive DML).

---

## 2. Documents Changed

| Document                                                                                           | Action  | Summary of Changes                                                                                                                                                                                                                                                                                                                                   |
| -------------------------------------------------------------------------------------------------- | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [MILESTONE_8_PRODUCTION_READINESS_PLAN.md](MILESTONE_8_PRODUCTION_READINESS_PLAN.md)               | Updated | Added explicit 4-phase lifecycle table (Section 3), proposed RPO/RTO assumptions, strengthened Workstream B (`M8-B04` 7 TLS checks, `M8-B07` 9 dimensions, `M8-B08` backup/restore/forward-fix), updated Mermaid execution sequence, aligned `R-03`/`R-04` **HIGH**, kept Gemini conditional on AI enablement.                                       |
| [MILESTONE_8_TEST_MATRIX.md](MILESTONE_8_TEST_MATRIX.md)                                           | Updated | Added `Lifecycle Phase` column + legend forbidding destructive/adversarial tests on production; expanded `M8-A05` (`R-03`/`R-04`), `M8-B04` (7 driver-level TLS checks), `M8-B07` (9 outbox dimensions), and `M8-B08` (backup/integrity/separate-DB restore/compatibility/RPO/RTO/forward-fix); kept `M8-E01`–`M8-E04` conditional on AI enablement. |
| [MILESTONE_8_RISK_REGISTER.md](MILESTONE_8_RISK_REGISTER.md)                                       | Updated | Changed `R-04` severity from `MEDIUM` to `HIGH`; strengthened `R-01` (restore/compatibility), `R-02` (9-dimension `M8-B07` & evidence-based decision; BullMQ dedup caveat), and `R-03` (URL validation vs. `PrismaMariaDb` TLS gap); kept `R-11`/`R-12` explicitly conditional on AI enablement; left all other severities unchanged.                |
| [MILESTONE_8_ACCEPTANCE_CRITERIA.md](MILESTONE_8_ACCEPTANCE_CRITERIA.md)                           | Updated | Rebuilt gate matrix with 4 explicit lifecycle phase columns; updated `AC-04`, `AC-06`, `AC-08`, `AC-09`, `AC-10`, and `AC-14`; replaced Section 4 with proposed RPO/RTO table, explicit rollback vs. forward-fix criteria, and updated trigger matrix (removing non-destructive-DDL reversibility claim); preserved static-only canary posture.      |
| [MILESTONE_8_ARCHITECTURAL_REVIEW_CORRECTIONS.md](MILESTONE_8_ARCHITECTURAL_REVIEW_CORRECTIONS.md) | Created | This report.                                                                                                                                                                                                                                                                                                                                         |

---

## 3. Acceptance Criteria Changed

- **`AC-01`–`AC-18` (structural)**: Split table into `Pre-Staging Validation`, `Isolated Pre-Prod Integration`, `Staging Deploy`, `Production Deploy`, and `Can Defer?`.
- **`AC-02` / `AC-03` / `AC-05` / `AC-07`**: Mapped explicitly to `Pre-Staging` (carry-forward through `Production`, with `AC-07` explicitly marked `never probe on prod`).
- **`AC-04`**: Expanded to require the 7-point `PrismaMariaDb` driver-level TLS suite (`M8-B04`), `UTC_TIMESTAMP(3)` skew + fencing (`M8-B05`–`M8-B06`), 9-dimension Outbox test (`M8-B07`), and full backup/integrity/separate-DB restore/compatibility/RPO/RTO rehearsal (`M8-B08`) on isolated pre-production infrastructure **before production approval** (never on prod).
- **`AC-06`**: Clarified `M8-D01`–`M8-D05` run against the dedicated test App + disposable repo in `Isolated Pre-Prod` **before production approval** (non-destructive smoke only in staging; never tested on prod).
- **`AC-08` & `AC-09`**: Clarified destructive failure injection, crash recovery, canary secret-leak audit, prompt injection, path traversal, oversized diff, and malformed-TS tests (`M8-F01`–`M8-F05`, `M8-F06`, `M8-F08`–`M8-F16`) run in `Isolated Pre-Prod` **before production approval** (never on shared staging or production).
- **`AC-10`**: Explicitly cites both `R-03` (**HIGH**) and `R-04` (**HIGH**), linked to `M8-A05` (post-remediation) and `M8-B04` (`Ssl_cipher`).
- **`AC-11`**: Links `R-06`, `R-07`, and `M8-G01`–`M8-G03` under `Staging Deploy` and `Production Deploy`.
- **`AC-12` / `AC-13` / `AC-16`**: Retained explicitly conditional on AI / private AI enablement; static-only production canary (`AI_REVIEW_ENABLED=false`) remains independent of Gemini.
- **`AC-14`**: Updated to require an architectural decision record grounded in measured **9-dimension `M8-B07`** evidence (never relying on BullMQ deduplication alone; MySQL-authoritative lease fencing and DB uniqueness remain the correctness boundary).
- **`AC-15`**: Linked explicitly to `M8-A04`, `M8-F03`, `M8-F07`, and `R-18` (MEDIUM, recommended pre-GA).
- **`AC-17` / `AC-18`**: Linked explicitly to `R-13` / `R-17` (LOW, post-MVP).

---

## 4. Risk Register Changes

- **`R-04`**: Severity updated **`MEDIUM` → `HIGH`** (aligned with `AC-10`); mitigation references `M8-A05` and `AC-10`.
- **`R-01`**: Expanded scope/mitigation text to cite backup/restore, compatibility assessment, RPO/RTO, and forward-fix criteria (`M8-B08`). Severity unchanged (**BLOCKER**).
- **`R-02`**: Updated existing mitigation to state MySQL-authoritative lease fencing & DB uniqueness are the correctness boundary (not BullMQ dedup alone); noted `recordFailure()` lacks active lease-expiry/fencing; tied mitigation decision to measured 9-dimension `M8-B07` evidence + architectural analysis (`AC-14`). Severity unchanged (**HIGH**).
- **`R-03`**: Updated to explicitly distinguish `src/config/env.ts` (`isValidDatabaseUrl`) from `src/database/prisma.ts` (`parseMySqlAdapterConfig`), noting absent custom `ca`, absent explicit `checkServerIdentity`, and silent omission of `ssl` for absent/unrecognized params; tied to all 7 checks in `M8-B04` and `M8-A05`. Severity unchanged (**HIGH**).
- **`R-11` / `R-12`**: Clarified explicitly as conditional on AI / private AI enablement (non-blocking for static-only deployment). Severities unchanged (`R-11`: **HIGH** / BLOCKER _if enabling AI_; `R-12`: **MEDIUM**).
- **Unchanged severities**: `R-01` (`BLOCKER`), `R-02` (`HIGH`), `R-03` (`HIGH`), `R-05` (`BLOCKER`), `R-06` (`HIGH`), `R-07` (`MEDIUM`), `R-08` (`HIGH`), `R-09` (`MEDIUM`), `R-10` (`BLOCKER`), `R-11` (`HIGH` / `BLOCKER` if AI), `R-12` (`MEDIUM`), `R-13` (`LOW`), `R-14` (`MEDIUM`), `R-15` (`LOW`), `R-16` (`LOW`), `R-17` (`LOW`), `R-18` (`MEDIUM`).

---

## 5. Test Matrix Changes

- Added **`Lifecycle Phase`** column and phase legend across all 4 tables (`Workstreams A–C`, `D–E`, `F`, `G`), enforcing zero destructive/adversarial execution on production.
- **`M8-A05`**: Expanded to verify planned `AC-10` production startup enforcement for `DATABASE_URL` TLS/placeholder password (`R-03`, **HIGH**) and mandatory GitHub App credentials (`R-04`, **HIGH**), explicitly noting `src/config/env.ts` does not yet enforce them.
- **`M8-B04`**: Expanded from basic `?sslmode=required` + `Ssl_cipher` to all **7 driver-level `PrismaMariaDb` TLS/auth checks** (TLS activation, CA chain, hostname/SAN, invalid/expired/untrusted cert rejection, MySQL `Ssl_cipher`, auth failure, TLS-unavailable failure), noting the `parseMySqlAdapterConfig()` gaps.
- **`M8-B07`**: Expanded to all **9 Outbox clock/concurrency validation dimensions** against 2+ concurrent dispatchers and skewed application clocks, explicitly rejecting BullMQ deduplication alone as the correctness guarantee and requiring measured evidence for `AC-14`.
- **`M8-B08`**: Expanded from simple `mysqldump` + restore to backup creation, integrity verification (checksum + parse check), restore into a **separate disposable database**, application/schema compatibility assessment, proposed RPO/RTO comparison, restored records & schema parity evidence, and explicit forward-fix vs. rollback triggers.
- **`M8-E01`–`M8-E04`**: Explicitly labeled `Isolated Pre-Prod (if enabling AI)` with footnote confirming static-only deployments do not require them.

---

## 6. Cross-Document Consistency Results

Ran a read-only Python consistency check across the four updated planning documents (zero edits performed by the checker):

| Check                                        | Result                                                                                                                                          |
| -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| Defined IDs                                  | `18` `AC-*` (`AC-01`–`AC-18`), `18` `R-*` (`R-01`–`R-18`), `47` `M8-*` (`M8-A01`–`M8-G03`)                                                      |
| 1. Every `AC-*` reference exists             | **PASS** (`Unknown AC refs: []`)                                                                                                                |
| 2. Every `M8-*` reference exists & covered   | **PASS** (`Unknown M8 refs: []`; `M8 NOT in AC: []`; `M8 NOT in Plan: []`)                                                                      |
| 3. Every `R-*` reference exists & referenced | **PASS** (`Unknown R refs: []`; `R NOT referenced outside Risk Register: []`)                                                                   |
| 4. Severity consistency (`R-04` vs. `AC-10`) | **PASS** (`R-04`: `**HIGH**`; `AC-10`: `**HIGH**`)                                                                                              |
| 5. Staging / production requirements aligned | **PASS** (`run in staging DB`: `[]`; `executed _during_ staging`: `[]`; all 4 lifecycle phases defined consistently across 4 docs)              |
| 6. Execution sequence aligned                | **PASS** (Mermaid sequence follows Phase 1 Pre-Staging → Phase 2 Isolated Pre-Prod → optional 2b Gemini → Phase 3 Staging → Phase 4 Production) |
| 7. Rollback conditions aligned               | **PASS** (`zero destructive schema DDL`: `[]`; non-destructive-DDL reversibility claim appears only as an explicit prohibition)                 |
| 8. Gemini requirements conditional on AI     | **PASS** (`AC-12`, `AC-13`, `AC-16`, `M8-E01`–`M8-E04`, `R-11`, `R-12` explicitly conditional)                                                  |
| 9. Static-only prod viable without Gemini    | **PASS** (Stage 1 canary keeps `AI_REVIEW_ENABLED=false`; zero Gemini dependency)                                                               |

---

## 7. Prettier Verification Results

Verified with repository Prettier CLI (`npx prettier --write` followed by `npx prettier --check`):

- `docs/MILESTONE_8_PRODUCTION_READINESS_PLAN.md` — **PASS** (`All matched files use Prettier code style!`)
- `docs/MILESTONE_8_TEST_MATRIX.md` — **PASS**
- `docs/MILESTONE_8_RISK_REGISTER.md` — **PASS**
- `docs/MILESTONE_8_ACCEPTANCE_CRITERIA.md` — **PASS**
- `docs/MILESTONE_8_ARCHITECTURAL_REVIEW_CORRECTIONS.md` — **PASS** (formatted with `npx prettier --write` and verified via `npx prettier --check`, exit `0`: `All matched files use Prettier code style!`).

---

## 8. Remaining Assumptions & Observations

- **RPO / RTO targets are proposed planning assumptions** (`<= 5 min` PITR or `<= 24 h` daily-dump waiver for production RPO; `<= 30 min` RTO) pending formal Platform/Ops ownership sign-off and empirical `M8-B08` timing.
- **Infrastructure availability**: Docker, Node.js `22.12.x` LTS, disposable MySQL 8, disposable Redis 7 TLS, test GitHub App credentials, and optional Gemini test API credentials are not yet provisioned on the current Windows host (`v26.7.0`).
- **Pre-existing conditional note (not modified)**: `R-12` (`GEMINI_BILLING_TIER` is operator-asserted) remains `**MEDIUM**` in the risk register while `AC-16` is `**HIGH** (if private AI enabled)` — left unchanged because Correction 2 scoped severity alignment strictly to `R-04` vs. `AC-10` and prohibited changing unrelated severities without evidence.
- **Code gaps intentionally left untouched in planning**: `src/config/env.ts` (`R-03`, `R-04`), `src/database/prisma.ts` (custom `ca`, explicit `checkServerIdentity`, TLS-omission fail-closed behavior), `src/database/repositories/outbox.repository.ts` (`R-02` `UTC_TIMESTAMP(3)` / fencing pending `M8-B07` evidence), `src/api/controllers/health.controller.ts` (`R-06`), `src/modules/reviews/review-orchestrator.ts` (`R-07`), and missing `Dockerfile` / `.nvmrc` / CI workflows (`R-08`).

---

## 9. Explicit Planning-Only Confirmation

**Implementation of Milestone 8 has NOT begun.** No application source code (`src/`), test suites (`tests/`), `package.json`, `package-lock.json`, Prisma schema, or Prisma migrations were modified. No dependencies were upgraded, no infrastructure tests were executed, no production credentials or services were accessed, no GitHub reviews were published, no Gemini API calls were made, and no commits were pushed.
