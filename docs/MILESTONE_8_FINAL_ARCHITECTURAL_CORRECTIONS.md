# Milestone 8 — Final Architectural Corrections Report

**Project**: AI-Powered GitHub Pull Request Code Reviewer
**Status**: **PLANNING ONLY — SUBMITTED FOR INDEPENDENT ARCHITECTURAL REVIEW (NOT SELF-APPROVED)**
**Implementation Status**: **NOT STARTED** (zero changes to application source, tests, Prisma schema, migrations, dependencies, or infrastructure).

---

## 1. Finding-by-Finding Resolution

### Finding 1 — Outbox Stale-Worker Fencing (Mandatory Correctness Decision)

- **Source facts verified (read-only)**:
  - `prisma/schema.prisma` (`model ReviewOutbox`): defines `lockedBy String? @db.VarChar(128)` and `lockedUntil DateTime? @db.DateTime(3)` with **no `leaseVersion` / monotonic fencing token column**.
  - `src/database/repositories/outbox.repository.ts`:
    - `claimPendingBatch()` filters/writes using application `input.now` (`new Date()`), not MySQL `UTC_TIMESTAMP(3)`.
    - `markDispatched()` takes `workerId?: string` as **optional** and predicates on `id`, `status: 'PENDING'`, and (only if supplied) `lockedBy: input.workerId`, omitting `lockedUntil > UTC_TIMESTAMP(3)` and fencing checks.
    - `recordFailure()` and `releaseLease()` predicate on `id`, `status: 'PENDING'`, and `lockedBy: input.workerId`, omitting `lockedUntil > UTC_TIMESTAMP(3)` and fencing checks. Stale `recordFailure()` writes claim-time `input.currentAttempts + 1`, `nextAttemptAt` (app clock), `lockedBy: null`, `lockedUntil: null`, `lastError`, and when `isPermanent` is true cascades `webhookDelivery -> FAILED` and `branchPushCheckpoint -> FAILED_PERMANENT`.
    - `getMetrics()` computes `expiredLeases` and age metrics from application `now = new Date()`.
    - No lease-renewal method exists in `OutboxRepository` or `OutboxDispatcher`.
  - `src/workers/outbox-dispatcher.ts`: calls `this.options.now()` for all lease/retry operations and passes claim-time `item.attempts` into `recordFailure()`.
  - `src/workers/review.worker.ts`: generates `workerId` as `worker-${hostname()}-${String(process.pid)}-${randomUUID().slice(0, 8)}` (not a DB-enforced monotonic fence).
- **Affected sections updated**:
  - [MILESTONE_8_PRODUCTION_READINESS_PLAN.md](MILESTONE_8_PRODUCTION_READINESS_PLAN.md): Section 2.1 (`Transactional Outbox & Dispatcher` row), Section 4 Workstream B (`Outbox Stale-Worker Fencing & Clock Correctness`), Section 7 (`Evidence Package`).
  - [MILESTONE_8_TEST_MATRIX.md](MILESTONE_8_TEST_MATRIX.md): `M8-B07`.
  - [MILESTONE_8_RISK_REGISTER.md](MILESTONE_8_RISK_REGISTER.md): `R-02`.
  - [MILESTONE_8_ACCEPTANCE_CRITERIA.md](MILESTONE_8_ACCEPTANCE_CRITERIA.md): `AC-14`, Section 6 (`Explicit Current Decision`).
- **Exact changes & rationale**:
  - Required deterministic concurrency evidence (barrier/pause/controlled-expiry harness + source-level analysis) proving whether a dispatcher whose lease expired can mutate an Outbox event after reclamation by another dispatcher (or after expiry without takeover, or on `workerId` reuse/collision).
  - Covered all 9 required areas: (1) concurrent dispatchers, (2) lease expiry + reclamation, (3) stale `recordFailure()` after reclamation (plus `markDispatched()` / `releaseLease()` and expiry without takeover), (4) monotonic fencing-token enforcement (if implemented), (5) MySQL-authoritative lease-expiry evaluation, (6) retry scheduling under concurrent failures (incl. stale `item.attempts`), (7) dispatcher termination and recovery, (8) duplicate queue dispatch & DB idempotency, and (9) review-run uniqueness & downstream `leaseVersion` fencing.
  - Added the non-negotiable standard: **a test that merely fails to reproduce a race is NOT proof of correctness.**
  - Updated `AC-14` to require an explicit architectural decision grounded in source-level analysis and reproducible concurrency evidence; **if stale-worker mutation cannot be ruled out, active-lease and fencing remediation becomes mandatory before production approval.**
  - Explicitly avoided presuming a schema migration is required beforehand — documented the evidence criteria for deciding between targeted `UTC_TIMESTAMP(3)` + active-lease checks (+ mandatory `workerId` and atomic `attempts` increment) versus adding a monotonic `leaseVersion` fencing token on `review_outbox`.
- **Verification status**: Cross-document references verified; pending independent architectural review.

### Finding 2 — `R-12` / `AC-16` Conditional Severity

- **Affected sections updated**:
  - [MILESTONE_8_RISK_REGISTER.md](MILESTONE_8_RISK_REGISTER.md): header status note and `R-12` row.
  - [MILESTONE_8_ACCEPTANCE_CRITERIA.md](MILESTONE_8_ACCEPTANCE_CRITERIA.md): `AC-16` row, Section 3 (`Stage 3 Private AI Opt-In`), Section 6 (`Explicit Current Decision`).
  - [MILESTONE_8_PRODUCTION_READINESS_PLAN.md](MILESTONE_8_PRODUCTION_READINESS_PLAN.md): Section 4 Workstream E (`Private AI Authorization & Conditional Severity`), Section 7 (`Evidence Package`), Section 8 (`Companion Milestone 8 Deliverables`).
  - [MILESTONE_8_TEST_MATRIX.md](MILESTONE_8_TEST_MATRIX.md): Workstream D–E footnote beneath `M8-E04`.
- **Exact changes & rationale**:
  - Preserved **`MEDIUM`** as the baseline residual risk for `R-12` while private AI is disabled (`AI_ALLOW_PRIVATE_REPOS=false`).
  - Explicitly documented across all four documents that `R-12` escalates to a **`HIGH` release gate (`AC-16`)** when private AI authorization (`AI_ALLOW_PRIVATE_REPOS=true`) is requested.
  - Retained the mandatory operator attestation prior to setting `AI_ALLOW_PRIVATE_REPOS=true`, explicitly requiring coverage of both paid billing tier (`GEMINI_BILLING_TIER=paid`, operator-asserted, not runtime-verified) and applicable Gemini API data-use terms.
  - Explicitly stated that `store: false` controls Interaction object persistence only and **must not** be represented as a substitute for data-use approval.
  - Preserved full independence of static-only production deployment (`AI_REVIEW_ENABLED=false`) and public-only deployment from `AC-16`.
- **Verification status**: Cross-document severity and conditional-gate alignment verified; pending independent architectural review.

### Finding 3 — Backup / PITR Evidence & RPO/RTO Treatment

- **Affected sections updated**:
  - [MILESTONE_8_PRODUCTION_READINESS_PLAN.md](MILESTONE_8_PRODUCTION_READINESS_PLAN.md): Section 2.2 (`Proposed Backup RPO/RTO Targets`), Section 4 Workstream B (`Backup, Integrity, PITR & Rollback Rehearsal`), Section 7 (`Evidence Package`), Section 8 (`Companion Milestone 8 Deliverables`).
  - [MILESTONE_8_TEST_MATRIX.md](MILESTONE_8_TEST_MATRIX.md): `M8-B08`.
  - [MILESTONE_8_RISK_REGISTER.md](MILESTONE_8_RISK_REGISTER.md): `R-01`.
  - [MILESTONE_8_ACCEPTANCE_CRITERIA.md](MILESTONE_8_ACCEPTANCE_CRITERIA.md): `AC-04`, Section 4.1 (`Proposed RPO / RTO Targets`), Section 5 (`Platform / SRE / Ops Owner`), Section 6 (`Explicit Current Decision`).
- **Exact changes & rationale**:
  - Required **actual MySQL binary-log / PITR recovery evidence** to claim the proposed production RPO of `<= 5 minutes`.
  - Explicitly distinguished all 6 required elements in Workstream B, `M8-B08`, `AC-04`, and Section 4.1:
    1. Logical backup integrity (checksum + parse/structure completeness).
    2. Successful restoration into a separate disposable database.
    3. Point-in-time recovery using the configured MySQL binary-log / PITR mechanism (base backup + binlog replay to timestamp/GTID/position).
    4. Actual measured recovery point and data-loss window (sentinel `S1` recovered, sentinel `S2` excluded).
    5. Actual restoration duration against the proposed RTO (`<= 30 minutes`).
    6. Schema and application compatibility after recovery (preserving the rule that non-destructive DDL never implies reversibility).
  - Explicitly stated: **A daily logical dump alone cannot satisfy a five-minute production RPO.**
  - Explicitly stated: **If PITR is not provisioned or cannot be demonstrated, production approval must remain blocked or require a formally approved alternative RPO** — never silently weaken the 5-minute target.
- **Verification status**: Cross-document references verified; pending independent architectural review.

---

## 2. Outbox Fencing Decision & Required Proof Summary

| Question                                            | Current Planning Position                                                                                                                                                    |
| --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Is stale-worker mutation currently ruled out?       | **No.** `markDispatched()` allows optional `workerId`; `markDispatched()`, `recordFailure()`, and `releaseLease()` lack `lockedUntil > UTC_TIMESTAMP(3)` and fencing tokens. |
| Is a schema migration assumed required right now?   | **No.** Design selection follows source-level analysis + deterministic `M8-B07` concurrency evidence.                                                                        |
| What counts as acceptable proof?                    | Source-level invariant analysis + deterministic barrier/pause/expiry concurrency evidence. **Failing to reproduce a race is NOT proof.**                                     |
| What happens if stale mutation cannot be ruled out? | Active-lease and fencing remediation becomes **mandatory before production approval** under `AC-14`.                                                                         |
| What remains the downstream correctness boundary?   | MySQL-authoritative `review_runs` / `branch_push_checkpoints` `UTC_TIMESTAMP(3)` + `leaseVersion` fencing and DB uniqueness — never BullMQ deduplication alone.              |

---

## 3. Cross-Document Consistency Results

Verified read-only across all five Milestone 8 Markdown documents (`MILESTONE_8_PRODUCTION_READINESS_PLAN.md`, `MILESTONE_8_TEST_MATRIX.md`, `MILESTONE_8_RISK_REGISTER.md`, `MILESTONE_8_ACCEPTANCE_CRITERIA.md`, `MILESTONE_8_FINAL_ARCHITECTURAL_CORRECTIONS.md`):

- **ID integrity**: All references to `R-01`, `R-02`, `R-12`, `M8-B07`, `M8-B08`, `AC-04`, `AC-14`, and `AC-16` resolve cleanly with zero unknown IDs.
- **Production RPO/RTO**: Proposed production RPO (`<= 5 minutes`) consistently requires empirical MySQL binlog/PITR evidence; daily logical dumps explicitly cannot satisfy 5-min RPO; missing/unproven PITR blocks production unless a formally approved alternative RPO is signed off; RTO (`<= 30 minutes`) must be measured empirically in `M8-B08`.
- **Private AI authorization**: `R-12` baseline **`MEDIUM`** while `AI_ALLOW_PRIVATE_REPOS=false`; escalates to **`HIGH` release gate (`AC-16`)** when `AI_ALLOW_PRIVATE_REPOS=true` is requested; mandatory operator attestation covers paid billing tier + Gemini data-use terms; `store: false` explicitly ≠ data-use approval.
- **Stale-worker lease ownership & fencing**: Consistent source-grounded description across Plan, `M8-B07`, `R-02`, and `AC-14`; explicit prohibition against treating non-reproduction as proof; mandatory pre-production remediation trigger if stale-worker mutation cannot be ruled out.
- **Unresolved contradictions**: None detected in the cross-document audit (note: historical `MILESTONE_8_ARCHITECTURAL_REVIEW_CORRECTIONS.md` reflects the prior review round and is left unchanged as an audit record; the four living planning docs + this final corrections report are the active baseline).

---

## 4. Prettier & Scope Verification

- **Prettier check**: Executed `npx prettier --write` and `npx prettier --check` exclusively on the four revised Markdown documents and this new report — final status reported in the completion response.
- **Scope verification**: Verified no files in `src/`, `tests/`, `prisma/`, `package.json`, `package-lock.json`, Docker/CI configs, or infrastructure were modified.

---

## 5. Explicit Non-Implementation & Review Statement

- **No implementation was performed.** No application source code, tests, fixtures, Prisma schemas, migrations, dependencies, Dockerfiles, or infrastructure were changed; no databases, Redis, GitHub Apps, or Gemini credentials were provisioned; no live integration tests or external API calls were executed; Phase 0 has not started; no commits were made or pushed.
- **Milestone 8 planning is NOT self-approved here.** All revised documents are submitted for final decision by the independent architectural reviewer.
