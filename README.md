# AI-Powered GitHub Pull Request Code Reviewer

A security-focused GitHub App that combines deterministic static analysis with optional AI-powered reasoning to identify defects in JavaScript and TypeScript pull requests and publish validated, inline `COMMENT` reviews.

[![CI](https://github.com/AK000055/AI-Pull-Request-Reviewer/actions/workflows/ci.yml/badge.svg)](https://github.com/AK000055/AI-Pull-Request-Reviewer/actions/workflows/ci.yml)
![Node.js >=22.12.0](https://img.shields.io/badge/Node.js-%3E%3D22.12.0-339933?logo=node.js&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178C6?logo=typescript&logoColor=white)

[Architecture](docs/ARCHITECTURE.md) · [Operations Runbook](docs/OPERATIONS_RUNBOOK.md) · [Security Audit](docs/security/MILESTONE_7_SECURITY_AUDIT.md) · [CI Pipeline](.github/workflows/ci.yml)

---

## Project Status

> **Not production-ready.** The repository has an accepted source-level baseline and passing CI on mocked infrastructure, but live staging and infrastructure validation remain pending.

| Area                               | Status                  |
| ---------------------------------- | ----------------------- |
| Milestones 1–7.1.1                 | Accepted (source level) |
| Milestone 8 Phase 0                | Accepted (source level) |
| M8-B03 (`REDIS_SSL_CA_FILE`)       | Accepted (source level) |
| GitHub Actions CI (`node 22.12.0`) | Passing (mocked suite)  |
| Live infrastructure validation     | Pending                 |
| `R-02` / `AC-14` Outbox fencing    | Open                    |
| Production readiness               | Not ready               |

---

## Overview

Automated pull request reviewers often fail in practice for predictable reasons. Thin LLM-only wrappers hallucinate issues on untouched lines, leave duplicate or outdated comments when branches move, and risk exposing repository secrets or falling victim to prompt injection inside untrusted pull requests.

This project takes a layered, security-first approach for JavaScript and TypeScript repositories. It runs deterministic, syntax-only AST checks first without ever executing pull request code. Optional Gemini AI reasoning can add deeper contextual analysis, but only when explicitly authorized and after secret redaction and prompt isolation. Every candidate finding—static or AI—must map to actual changed diff lines before it can be posted as a GitHub `COMMENT` review.

---

## Key Features

1. **Secure GitHub webhook integration** — Verifies `X-Hub-Signature-256` against raw request bytes using timing-safe comparison, validates payloads with Zod, and enforces bounded request concurrency and memory budgets.
2. **Transactional outbox and asynchronous processing** — Commits accepted webhooks and outbox jobs atomically in MySQL, returns `HTTP 202` immediately, and dispatches work asynchronously to BullMQ via a dedicated Worker dispatcher.
3. **AST-based static analysis** — Runs in-process, syntax-only TypeScript AST checks covering common security (`SEC001`–`SEC006`) and reliability (`REL001`–`REL002`) defects without loading repository configs or executing code.
4. **Optional Gemini AI reasoning** — Integrates with the Google Gemini Interactions API behind a provider abstraction, disabled by default, with explicit installation authorization, strict JSON schema parsing, and a non-fatal circuit breaker.
5. **Strict diff-line provenance validation** — Requires findings to anchor to real added or modified `RIGHT`-side lines for the verified pull request commit, rejecting untouched, reordered, or ambiguous attributions.
6. **Finding deduplication and fingerprinting** — Deduplicates overlapping AI and static findings conservatively and assigns stable SHA-256 fingerprints to avoid noisy repeat comments.
7. **Safe GitHub review publishing** — Publishes strictly `COMMENT` reviews pinned to the reviewed head commit, caps inline comment volume, falls back to summary-only output on GitHub `422` errors, and reconciles uncertain publishes.
8. **Reliability and operational safeguards** — Separates queue locks from abortable pipeline deadlines, enforces MySQL-authoritative review leases, sanitizes persisted errors and logs, and reports Worker readiness independently of AI availability.

---

## System Architecture

```mermaid
flowchart TD
  GH["GitHub Webhook"] --> API["Express API (Signature Validation)"]
  API --> OUTBOX[("MySQL Transactional Outbox")]
  OUTBOX --> DISP["Worker Outbox Dispatcher"]
  DISP --> QUEUE[("Redis / BullMQ")]
  QUEUE --> ORCH["Review Orchestrator"]
  ORCH --> AST["Static AST Analysis"]
  ORCH -.-> AI["Optional Gemini AI (Disabled by Default)"]
  AST --> VAL["Finding Validation & Deduplication"]
  AI -.-> VAL
  VAL --> PUB["GitHub COMMENT-Only Review"]

  style AI stroke-dasharray: 5 5
```

1. **Webhook ingestion** — GitHub sends `pull_request` or `push` events to the Express API, which verifies the raw-body HMAC signature, validates the payload, and writes delivery and outbox rows in one MySQL transaction.
2. **Durable dispatch** — The Worker's Outbox Dispatcher polls MySQL independently of Redis readiness and relays supported jobs (`PR_REVIEW`, `BRANCH_PUSH`, `BRANCH_PUSH_CONTINUE`) into BullMQ.
3. **Orchestration and safety checks** — The Review Orchestrator confirms installation ownership, acquires a MySQL-authoritative lease, verifies both base and head SHAs against GitHub, and fetches bounded, commit-pinned diff context.
4. **Layered analysis** — Syntax-only AST analysis always runs; when explicitly enabled and authorized for an installation, the optional Gemini path adds redacted, schema-validated contextual review.
5. **Validation and publication** — Findings are anchored to eligible diff lines, deduplicated, sanitized for safe Markdown, and published as a single `COMMENT` review with reconciliation on uncertain outcomes.

---

## Technology Stack

| Category           | Technologies                   |
| ------------------ | ------------------------------ |
| Language & Runtime | TypeScript, Node.js            |
| API                | Express                        |
| Database           | MySQL, Prisma                  |
| Queue              | Redis, BullMQ, ioredis         |
| GitHub Integration | GitHub App, Octokit            |
| AI                 | Google Gemini, `@google/genai` |
| Static Analysis    | TypeScript Compiler API        |
| Validation         | Zod                            |
| Logging            | Pino                           |
| Testing            | Vitest, Supertest              |
| CI/CD              | GitHub Actions                 |
| Containerization   | Docker                         |

---

## Architecture Highlights

### Modular Monolithic Architecture

Implemented as one strict-TypeScript codebase organized into isolated domain modules with ESLint-enforced dependency boundaries. This keeps deployment and local reasoning simple while preventing accidental coupling between HTTP ingestion, static analysis, AI integration, and persistence.

### API and Worker Separation

The HTTP API handles only validation, durable webhook acceptance, and health checks, while an independent Worker process owns dispatch, analysis, and GitHub publishing. Slow API calls or AI outages never stall webhook ingestion.

### Transactional Outbox Pattern

Webhook deliveries and pending work items commit inside a single MySQL transaction before returning `HTTP 202`. If Redis is temporarily unavailable after commit, the Worker's Outbox Dispatcher recovers pending jobs automatically without relying on webhook redelivery.

### MySQL-Authoritative Lease Handling

Review runs and branch-push checkpoints claim and renew leases against MySQL's `UTC_TIMESTAMP(3)` clock with monotonic `leaseVersion` fencing. Stale workers cannot overwrite newer state after a lease expires or transfers.

### Dual-SHA Pull Request Consistency

Every job tracks both `expectedBaseSha` and `expectedHeadSha`, re-verifying both before fetching code and before publishing. Stale runs mark themselves `SUPERSEDED` instead of commenting against outdated diffs, including after base-branch retargeting or branch pushes.

### Syntax-Only AST Analysis

Static analysis parses code strictly in memory with `ts.createSourceFile` and never builds a project program, reads repository configs, or invokes external processes. This eliminates untrusted code execution while keeping rule execution predictable.

### Finding Provenance and Validation

Static rules track non-trivia syntax tokens that participate in each defect, and AI validation enforces bounded diff-line checks plus exact deleted-vs-added LCS attribution. Comments cannot be triggered merely by whitespace, comments, or unrelated edits nearby.

### Optional AI Provider Abstraction

Gemini sits behind a provider-agnostic interface with non-fatal availability probing and a circuit breaker. Misconfiguration or provider outages degrade AI status cleanly without interrupting static-only reviews.

### Idempotent GitHub Review Publication

Review runs use unique `(repositoryId, prNumber, baseSha, headSha)` identity, embed a dual-SHA provenance marker, and reconcile uncertain publish attempts by checking bot identity, commit SHA, provenance marker, and `COMMENTED` state.

---

## Security Engineering

This codebase prioritizes defense in depth against untrusted pull requests and accidental data exposure. It has **not** undergone external security certification or live production verification.

- **Webhook authentication** — Validates `X-Hub-Signature-256` against raw request bytes using `crypto.timingSafeEqual` before JSON parsing; rejects compressed or non-JSON payloads.
- **No execution of untrusted code** — Never runs PR scripts, package managers, linters, configs, or `child_process` calls.
- **Prompt-injection isolation** — Separates `system_instruction` from untrusted PR data wrapped in sanitized `<untrusted_pr_data>` delimiters.
- **Pre-prompt secret redaction** — Applies whole-buffer PEM-aware redaction before prompt construction and fails closed if secret safety cannot be proven.
- **Safe-by-default AI controls** — Ships with `AI_REVIEW_ENABLED=false` and `AI_ALLOW_PRIVATE_REPOS=false`; empty `AI_AUTHORIZED_INSTALLATIONS` denies all external AI calls.
- **Stateless, tool-free AI calls** — Invokes Gemini with `store: false`, zero tools, and no URL fetching or grounding.
- **Strict diff-line validation** — Rejects paths outside the PR manifest and anchors comments solely to changed `RIGHT`-side lines.
- **Least-privilege GitHub App** — Requests only `Metadata: Read`, `Contents: Read`, and `Pull requests: Read & Write`.
- **COMMENT-only publishing** — Never approves, requests changes, merges, creates branches, or pushes commits.
- **Verified TLS transport** — Requires strict MySQL TLS and `rediss://` Redis TLS with verified certificates in production.
- **Redis-only custom CA trust** — Optional `REDIS_SSL_CA_FILE` replaces the trusted CA set strictly for Redis TLS clients without altering global Node.js trust.
- **Safe logging and errors** — Redacts sensitive keys via Pino and passes persisted errors through a secret-aware sanitizer that fails closed.

---

## Getting Started

Prerequisites: Node.js `>=22.12.0` (`.nvmrc` pins `22.12.0`), `npm`, and Docker Compose (or reachable MySQL 8 and Redis 7 instances).

### Local Development

1. **Clone the repository**

   ```bash
   git clone https://github.com/AK000055/AI-Pull-Request-Reviewer.git
   cd AI-Pull-Request-Reviewer
   ```

2. **Install dependencies**

   ```bash
   npm ci
   ```

3. **Generate Prisma Client**

   ```bash
   npm run prisma:generate
   ```

4. **Configure environment variables**

   ```bash
   cp .env.example .env
   ```

   Edit `.env` with local development values (never commit `.env`, private keys, or real tokens).

5. **Start MySQL and Redis**

   ```bash
   docker compose up -d
   ```

6. **Apply Prisma migrations**

   ```bash
   npm run prisma:migrate:deploy
   ```

7. **Start the API server**

   ```bash
   npm run dev:api
   ```

8. **Start the Worker process (in a separate terminal)**

   ```bash
   npm run dev:worker
   ```

### Local vs. Production Requirements

- **Local development** uses loopback defaults, optional GitHub credentials for unit tests, and AI disabled by default.
- **Production deployment** requires externally injected secrets, non-placeholder credentials, mandatory MySQL TLS and `rediss://` Redis TLS, valid GitHub App credentials, `API_HOST=0.0.0.0` in containers, and TLS termination at the ingress. See [`.env.example`](.env.example) and [`docs/OPERATIONS_RUNBOOK.md`](docs/OPERATIONS_RUNBOOK.md) for full configuration details.

---

## Running Tests

All commands below match [`package.json`](package.json):

| Command                 | Purpose                           |
| ----------------------- | --------------------------------- |
| `npm test`              | Unit and mocked integration tests |
| `npm run typecheck`     | TypeScript validation             |
| `npm run lint`          | ESLint                            |
| `npm run format:check`  | Prettier                          |
| `npm run build`         | Production compilation            |
| `npm run eval:static`   | Static evaluation                 |
| `npm run eval:ai`       | AI evaluation                     |
| `npm run eval:combined` | Combined evaluation               |

The [GitHub Actions CI workflow](.github/workflows/ci.yml) runs `npm ci`, `npm run prisma:generate`, `npm run format:check`, `npm run lint`, `npm run typecheck`, `npm run build`, and `npm test` on Node.js `22.12.0` (from [`.nvmrc`](.nvmrc)) with read-only permissions. The latest verified run ([`53148051169`](https://github.com/AK000055/AI-Pull-Request-Reviewer/actions/runs/53148051169)) passed `45/45` test files (`323/323` tests in `10.05s`).

> Automated tests mock MySQL, Redis, BullMQ queues, GitHub, and Gemini. Passing CI does **not** verify live database, queue, TLS, container, or external API behavior.

---

## Project Progress

| Phase                                   | Status                  | Summary                                                                            |
| --------------------------------------- | ----------------------- | ---------------------------------------------------------------------------------- |
| Backend foundation & GitHub integration | Accepted (source level) | API, transactional outbox, webhook HMAC, App auth, dual-SHA fetch, branch fan-out. |
| Static analysis & AI integration        | Accepted (source level) | Syntax-only AST engine, optional Gemini adapter, secret redaction, diff LCS.       |
| Review orchestration & publishing       | Accepted (source level) | End-to-end orchestration, lease fencing, `COMMENT` publishing, reconciliation.     |
| Security hardening                      | Accepted (source level) | Adversarial fixes, error sanitization, security headers, production TLS rules.     |
| Production preparation                  | Accepted (source level) | Dockerfiles, fail-fast env checks, Worker heartbeat, runbook, `REDIS_SSL_CA_FILE`. |
| Outstanding production validation       | Pending / Not run       | Phase 1–2 live infrastructure tests, container builds, and `R-02` / `AC-14`.       |

---

## Known Limitations

- The project is **not yet production-ready**.
- Live MySQL 8 TLS and PITR backup/restore validation remains pending.
- Live Redis 7 TLS and ACL validation remains pending.
- Docker image builds (`Dockerfile.api`, `Dockerfile.worker`) have not been verified.
- Live GitHub App end-to-end webhook and review-publishing validation remains pending.
- Live Gemini synthetic smoke validation remains pending.
- Live POSIX `mkfifo` validation for `REDIS_SSL_CA_FILE` remains pending.
- `R-02` / `AC-14` Outbox stale-worker fencing remains **open**.
- Supported language scope is limited to JavaScript and TypeScript (`.js`, `.jsx`, `.ts`, `.tsx`).
- The current MVP supports a single active Worker replica (stop-before-start restarts required).

---

## Future Scope

- Complete isolated pre-production and staging infrastructure validation.
- Resolve the `R-02` / `AC-14` Outbox stale-worker fencing decision with live concurrency evidence.
- Introduce a multi-replica Worker health registry and coordination strategy.
- Add static analyzers for additional programming languages beyond JS/TS.
- Build an optional web dashboard and database-backed AI authorization controls.

---

## Local Developer CLI (Milestone 9A — `feat/local-cli-mvp`)

An offline standalone CLI (`ai-pr-reviewer`) reuses the repository's syntax-only JS/TS AST rules (`SEC001`–`SEC006`, `REL001`–`REL002`), secret redaction, and TypeScript syntax diagnostics with **no MySQL, Redis, GitHub App, or Gemini required**.

```powershell
ai-pr-reviewer scan
ai-pr-reviewer scan --format markdown --output review-report.md
ai-pr-reviewer hook install   # optional local post-merge & post-rewrite (rebase) hooks
```

See [docs/LOCAL_CLI.md](docs/LOCAL_CLI.md) for installation instructions (including the verified `npm pack` + `npm install -g` flow and a known `npm 11.19.0` global Git-URL `pacote` limitation), report formats, hook safety rules, and current limitations. Optional local Gemini support is deferred to Milestone 9B.

---

## Detailed Documentation

- [Local Developer CLI](docs/LOCAL_CLI.md) — Offline CLI installation, scanning, reports, and Git hooks (Milestone 9A).
- [Project Overview](docs/PROJECT_OVERVIEW.md) — Objectives, MVP scope, non-goals, and AI disclosure.
- [System Architecture](docs/ARCHITECTURE.md) — Module boundaries, schema, and pipeline design.
- [Implementation Plan](docs/IMPLEMENTATION_PLAN.md) — Milestone breakdown and engineering milestones.
- [Operations Runbook](docs/OPERATIONS_RUNBOOK.md) — Production config, TLS, health checks, and shutdown.
- [Security Audit](docs/security/MILESTONE_7_SECURITY_AUDIT.md) — Threat model, adversarial tests, and findings.
- [Milestone 8 Production Readiness Plan](docs/MILESTONE_8_PRODUCTION_READINESS_PLAN.md) — Validation phases and acceptance workstreams.
- [Milestone 8 Phase 1 Infrastructure Blueprint](docs/MILESTONE_8_PHASE_1_INFRASTRUCTURE_PROVISIONING_BLUEPRINT.md) — Revision 4 isolated Linux validation topology (design only).
- [Engineering Rules](AGENTS.md) — Persistent security, architecture, and Git workflow rules.
