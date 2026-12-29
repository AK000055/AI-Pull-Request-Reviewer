# Milestone 8 — Phase 1 Dedicated Linux Validation Environment Provisioning Blueprint

**Project**: AI-Powered GitHub Pull Request Code Reviewer
**Document Type**: **INFRASTRUCTURE DESIGN & PLANNING ONLY (REVISION 4 — ADDRESSING `B-14`, `B-15`, `B-16`; PRESERVING `B-01`–`B-13`)**
**Baseline Preserved**: Milestone 8 Phase 0 (independently accepted at source level; `Dockerfile.api`, `Dockerfile.worker`, `.nvmrc`, `package.json`, `package-lock.json`, Prisma schema/migrations, and application source unchanged)
**Related Audit**: [MILESTONE_8_PHASE_1_PRESTAGING_READINESS_REPORT.md](MILESTONE_8_PHASE_1_PRESTAGING_READINESS_REPORT.md) (`NOT READY` on current Windows host)
**Execution Status**: **NOT PROVISIONED — NOT APPROVED — SUBMITTED FOR INDEPENDENT ARCHITECTURAL REVIEW**

> **Authorization Boundary**: This revision addresses independent review findings `B-14`, `B-15`, and `B-16` (while preserving all `B-01`–`B-13` corrections) in documentation only. **No infrastructure has been provisioned, no software installed, no certificates or secrets generated, no Dockerfiles/scripts/Compose files/systemd units created, no containers started, no application code modified, and no tests executed. Design descriptions do NOT prove runtime behavior.**

---

## 0. Revision Summary

### 0.1 Revision 4 — Findings Addressed (`B-14`–`B-16`)

| Finding | Severity | Summary of Defect in Revision 3                                                                                | Exact Revision Made                                                                                                                                                                                                                                                                                | Sections Updated                       |
| ------- | -------- | -------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------- |
| `B-14`  | **HIGH** | Prohibited-CIDR rule dropped RFC1918 destinations on `-i <EXT_NIC>`, blocking post-DNAT valid ingress/replies. | Separated outbound destination filtering (`-o <EXT_NIC>`, `-d`) from inbound source filtering (`-i <EXT_NIC>`, `-s`); never drops post-DNAT RFC1918 container `dst`; added `--ctorigdst`/`--ctorigdstport`/`--ctdir` constraints; added mandatory 9-flow packet-path table and `IG-01` test cases. | §2.6, §12.1, §13 (`IG-01`)             |
| `B-15`  | MEDIUM   | Assumed `*.m8.internal` names resolve via Docker DNS without declaring explicit per-network Docker aliases.    | Added explicit 15-entry per-network Docker DNS alias matrix (no wildcard DNS claims), runtime client-by-client verification, and unknown `*.m8.internal` negative test while preserving `B-11` (`dns: [<EGRESS_GW_IP>]`, zero fallback, recovery local-only DNS).                                  | §2.1, §2.2, §2.5, §12.1, §13 (`IG-01`) |
| `B-16`  | MEDIUM   | Recovery RTO step injected webhook into `api-recovery` on `internal: true` `m8_restore` with no host route.    | Added ephemeral `recovery-driver` container strictly on `m8_restore` (`--rm`, zero host ports/external nets), source-verified synthetic webhook fixture (`webhook-events.ts`/`webhook-signature.ts`), 7-endpoint `GITHUB_MOCK` contract table, and isolation evidence.                             | §2.1, §2.2, §5.3, §11, §13 (`IG-04`)   |

### 0.2 Prior Findings Preserved Intact (`B-01`–`B-13`)

| Finding | Preserved Correction                                                                                                                                                                                                                        |
| ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `B-01`  | Dedicated `m8_restore` (`internal: true`) isolates `mysql-restore`; `backup-pitr` is the sole normal bridge to primary + restore; separate creds.                                                                                           |
| `B-02`  | Zero direct external bridge on API, Worker, MySQL, Redis, Restore, Recovery, `GITHUB_MOCK`, `recovery-driver`, Migration, or Backup.                                                                                                        |
| `B-03`  | **Option B selected & implemented (`REDIS_SSL_CA_FILE`) — ACCEPTED AT SOURCE LEVEL** (normal API/Worker Redis clients use Redis-specific CA; `worker-recovery` ↔ `GITHUB_MOCK` trust is separate; Node `22.12.0` & live Redis TLS pending). |
| `B-04`  | Dedicated proposed `Dockerfile.migrate` specified (Node `22.12.0`, Prisma `7.10.1`, `prisma.config.ts`, `prisma/schema.prisma`, all 6 migrations, non-root).                                                                                |
| `B-05`  | Deny-by-default Redis ACL (`user default off`, `-@all`, scoped key patterns, separate `redis_admin_m8`).                                                                                                                                    |
| `B-06`  | External single-Worker enforcement: serialized mutex, project-scoped count checks, startup refusal (`!= 0`), stop-before-start (`25s`), post-start `=== 1`.                                                                                 |
| `B-07`  | Dedicated provisioning step (§12.2 step 9) and gate **`IG-08`** verifying the migration image independently from `IG-02`.                                                                                                                   |
| `B-08`  | 8-step traceable binlog/GTID PITR chain (incl. gap/corruption failure tests), monotonic RPO math (`<= 5 min`), and full end-to-end RTO (`<= 30 min`).                                                                                       |
| `B-09`  | `ING` outbound deny policy, `EGRESS_GW` L7/SNI/CIDR/rebinding/redirect rules, transparent gateway routing (no `HTTPS_PROXY`), single `iptables` backend.                                                                                    |
| `B-10`  | Source inventory scoped to actual app calls (excluding 39 unused script families), `ACL LOG` (denials) separated from command observation, 5-part proof.                                                                                    |
| `B-11`  | Worker `127.0.0.11` + single `dns: [<EGRESS_GW_IP>]` + `dns_search: []`, no fallback, controlled upstream resolver, 7 DNS checks (extended by `B-15`).                                                                                      |
| `B-12`  | `DOCKER-USER` precedence ahead of any `ESTABLISHED,RELATED` accept, pre/post `systemd` units, atomic swap + `conntrack -D`, IPv4/IPv6 (corrected by `B-14`).                                                                                |
| `B-13`  | Dedicated `GITHUB_MOCK` (`github-mock.m8.internal:8443`) using native `GITHUB_API_BASE_URL`, 13-step recovery sequence (completed by `B-16`).                                                                                               |

---

## 1. Executive Summary

The current Windows development host lacks Node.js `22.12.0`, Docker/WSL2, MySQL 8, Redis 7 TLS, test PKI, and dedicated test GitHub App credentials (see [MILESTONE_8_PHASE_1_PRESTAGING_READINESS_REPORT.md](MILESTONE_8_PHASE_1_PRESTAGING_READINESS_REPORT.md)). This blueprint defines an **isolated, disposable Linux validation environment** (preferring an existing dedicated Linux runner or host before any paid cloud infrastructure) for Milestone 8 Phase 1 Pre-Staging validation, strictly separating infrastructure preparation from Phase 1 test execution.

**Key architectural choices grounded in the accepted Phase 0 baseline**:

- **Static-only validation track**: `AI_REVIEW_ENABLED=false`, `AI_ALLOW_PRIVATE_REPOS=false`, `AI_AUTHORIZED_INSTALLATIONS=""`. Gemini remains completely disabled and unconfigured.
- **Production-mode startup parity**: API and Worker run with `NODE_ENV=production` using non-loopback explicit Docker network aliases (`mysql-primary.m8.internal`, `redis-primary.m8.internal`) and high-entropy non-placeholder passwords so fail-fast checks in `src/config/env.ts`, `src/utils/database-url.ts`, `src/utils/redis-url.ts`, and `src/utils/github-url.ts` remain active.
- **Post-DNAT-accurate network, DNS & firewall isolation (`B-01`, `B-02`, `B-09`, `B-11`, `B-12`, `B-14`, `B-15`)**: Six explicitly mapped Docker networks; only `ING` and `EGRESS_GW` touch external bridges. `DOCKER-USER` (`iptables`/`ip6tables`) filters outbound **external destinations** (`-o <EXT_NIC>`, `-d`) separately from inbound **external sources** (`-i <EXT_NIC>`, `-s`) so post-DNAT RFC1918 container addresses are never dropped indiscriminately, while prohibited external CIDRs remain blocked for both new and existing flows. Every internal hostname is declared as an explicit per-network Docker alias (no wildcard DNS).
- **Deterministic isolated recovery RTO verification (`B-08`, `B-13`, `B-16`)**: Traceable binlog/GTID PITR (`RPO <= 5 min`), isolated recovery app stack, local 7-endpoint `GITHUB_MOCK`, and ephemeral `recovery-driver` strictly on `m8_restore` verifying full webhook-to-Worker-to-DB persistence (`RTO <= 30 min`) with zero host ports, zero `mysql-primary` writes, and zero live GitHub calls.
- **`B-03` closed at source level; remaining open risk preserved**: **`B-03`** Option B (`REDIS_SSL_CA_FILE`) is selected, implemented, and independently accepted at source level for normal `API` and `WORKER` Redis connections (Node `22.12.0` and live Redis 7 TLS validation remain pending; isolated recovery `worker-recovery` ↔ `GITHUB_MOCK` HTTPS trust on `m8_restore` is tracked separately). **`R-02` / `AC-14`** Outbox stale-worker fencing remains **OPEN**.
- **Dedicated migration image & gate (`B-04`, `B-07`)**: Proposed `Dockerfile.migrate` with dedicated gate `IG-08`.
- **Evidence-backed deny-by-default Redis ACL (`B-05`, `B-10`)** and **verifiable single active Worker (`B-06`, `P0-R3`)**.

---

## 2. Target Architecture, Network Topology, DNS & Firewall Policy

### 2.1 Component Diagram (Revised for `B-15`, `B-16`)

```mermaid
flowchart TB
    GH["GitHub (Dedicated Disposable Test Repo & Test App Only)"]

    subgraph HOST["Dedicated Isolated Linux Validation Host (iptables/ip6tables DOCKER-USER Backend)"]
        PKI["External Test PKI Dir (outside repo, CA key 0600 NEVER mounted)"]
        BK["Host Backup Staging Dir (dumps, binlogs, SHA-256 chain manifests)"]

        subgraph NET_EXT_IN["External Bridge: m8_ingress_ext (br-m8-in, IPv4 only; 443 in, unsolicited out DROP)"]
            ING["ING: HTTPS Webhook Proxy (TLS 1.2+, HSTS, raw body <=25 MiB)"]
        end

        subgraph NET_EDGE["Internal Network: m8_edge (br-m8-edge, internal: true)"]
            API["API Container (Dockerfile.api, alias: api.m8.internal, USER node)"]
        end

        subgraph NET_DATA["Internal Network: m8_data (br-m8-data, internal: true — zero internet egress)"]
            MYSQL["MySQL 8.0 Primary (mysql-primary.m8.internal, server_id=101, log_bin + GTID)"]
            MYSQL_NEG["MySQL 8.0 Negative-Test Profile (explicit aliases, on-demand)"]
            REDIS["Redis 7 TLS Primary (redis-primary.m8.internal:6380, deny-by-default ACL, AOF)"]
            REDIS_NEG["Redis 7 Negative-Test Profile (explicit aliases, on-demand)"]
            MIG["MIG: One-Shot Migration Container (Dockerfile.migrate, Node 22.12.0, Prisma 7.10.1)"]
        end

        subgraph NET_RESTORE["Internal Network: m8_restore (br-m8-restore, internal: true — NO normal API/Worker)"]
            MYSQL_RESTORE["MySQL 8.0 Restore Target (mysql-restore.m8.internal, server_id=102)"]
            RECOVERY["RECOVERY: api-recovery.m8.internal, single worker-recovery, redis-recovery.m8.internal (pitr-rto)"]
            GITHUB_MOCK["GITHUB_MOCK: github-mock.m8.internal:8443 (7-endpoint TLS double; pitr-rto)"]
            RECOVERY_DRIVER["RECOVERY_DRIVER: Ephemeral --rm Webhook Injector (no host port; pitr-rto)"]
        end

        BACKUP["BACKUP: On-demand PITR Tooling (attached ONLY to m8_data + m8_restore)"]

        subgraph NET_EGW["Internal Network: m8_egress_gw (br-m8-egw, internal: true — default route & DNS via EGRESS_GW)"]
            WORKER["WORKER: Single Replica (Dockerfile.worker, USER node, NO NET_ADMIN, dns=EGRESS_GW_IP)"]
        end

        subgraph NET_EXT_OUT["External Bridge: m8_egress_ext (br-m8-out, IPv4 only; DOCKER-USER + L7/SNI filtered)"]
            EGRESS_GW["EGRESS_GW: egress-gw.m8.internal (Transparent SNI + Controlled DNS, api.github.com:443)"]
        end
    end

    GH -- "Inbound HTTPS POST /webhooks/github (DNAT -> ING)" --> ING
    ING -- "HTTP to api.m8.internal:3000 (m8_edge)" --> API
    API -- "MySQL TLS 3306 (DATABASE_SSL_CA_FILE)" --> MYSQL
    API -- "Redis TLS 6380 (SNI + REDIS_SSL_CA_FILE)" --> REDIS
    WORKER -- "MySQL TLS 3306 (DATABASE_SSL_CA_FILE)" --> MYSQL
    WORKER -- "Redis TLS 6380 (SNI + REDIS_SSL_CA_FILE)" --> REDIS
    WORKER -- "Default route TCP 443 + external DNS 53 ONLY (m8_egress_gw)" --> EGRESS_GW
    EGRESS_GW -- "HTTPS 443 api.github.com + DNS 53 to pinned resolver" --> GH
    MIG -- "MySQL TLS 3306 (migration-only creds)" --> MYSQL
    BACKUP -- "Read-only backup/binlog (m8_data)" --> MYSQL
    BACKUP -. "Dump + binlogs + manifests" .-> BK
    BK -. "Verified dump + binlogs" .-> BACKUP
    BACKUP -- "Restore + replay (m8_restore, restore-only creds)" --> MYSQL_RESTORE
    RECOVERY_DRIVER -- "Signed HTTP POST /webhooks/github (m8_restore)" --> RECOVERY
    RECOVERY -- "M8-B08 RTO only (m8_restore)" --> MYSQL_RESTORE
    RECOVERY -- "GITHUB_API_BASE_URL HTTPS 8443 (m8_restore)" --> GITHUB_MOCK
    PKI -. "read-only public CA + server certs only" .-> MYSQL
    PKI -. "read-only public CA + server certs only" .-> MYSQL_RESTORE
    PKI -. "read-only public CA + server certs only" .-> REDIS
    PKI -. "read-only public CA + server cert" .-> GITHUB_MOCK
    PKI -. "read-only public CA only (0440 root:1000)" .-> API
    PKI -. "read-only public CA only (0440 root:1000)" .-> WORKER
    PKI -. "read-only public CA only (0440 root:1000)" .-> MIG
    PKI -. "read-only public CA only (0440 root:1000)" .-> RECOVERY
    PKI -. "read-only public CA only" .-> BACKUP
    PKI -. "read-only CA + bad/expired certs" .-> MYSQL_NEG
    PKI -. "read-only CA + bad/expired certs" .-> REDIS_NEG
```

> **Multi-Network Isolation Reminder (`B-02`)**: `internal: true` on one Docker network **never** cancels outbound access from another externally routed bridge on the same container. `API`, `WORKER`, `MYSQL`, `REDIS`, `MYSQL_NEG`, `REDIS_NEG`, `MIG`, `BACKUP`, `MYSQL_RESTORE`, `RECOVERY`, `GITHUB_MOCK`, and `RECOVERY_DRIVER` attach **exclusively** to `internal: true` networks. Only `ING` (`m8_ingress_ext`) and `EGRESS_GW` (`m8_egress_ext`) touch externally routed bridges.

### 2.2 Complete Network & Trust Boundary Matrix (Every Network in Diagram Mapped)

| Network          | Bridge / Type / IPv6               | Attached Containers                                                                                         | Inbound Policy                                                                                                                                           | Outbound Policy                                                                                                |
| ---------------- | ---------------------------------- | ----------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `m8_ingress_ext` | `br-m8-in` / External / `false`    | `ING` only                                                                                                  | TCP `443` published on `<HOST_INGRESS_IP>:443` (DNAT → `<ING_IP>:<ING_PORT>`); prohibited external `-s` dropped                                          | Reply traffic (`--ctdir REPLY`, `--ctorigdstport 443`) ONLY; all outbound `NEW`/non-reply **`DROP`** (`B-14`)  |
| `m8_edge`        | `br-m8-edge` / `internal: true`    | `ING`, `API`                                                                                                | `ING` → `api.m8.internal:3000` only                                                                                                                      | Zero external egress; `ING` cannot reach `m8_data` or `m8_restore`                                             |
| `m8_data`        | `br-m8-data` / `internal: true`    | `API`, `WORKER`, `MYSQL`, `MYSQL_NEG`, `REDIS`, `REDIS_NEG`, `MIG`, `BACKUP`                                | App/MIG/BACKUP → `mysql-primary.m8.internal:3306`; API/WORKER → `redis-primary.m8.internal:6380`                                                         | Zero external egress; zero route to `m8_restore`, `GITHUB_MOCK`, or `RECOVERY_DRIVER`                          |
| `m8_restore`     | `br-m8-restore` / `internal: true` | `MYSQL_RESTORE`, `BACKUP` (on-demand), `RECOVERY` + `GITHUB_MOCK` + `RECOVERY_DRIVER` (`profile: pitr-rto`) | `BACKUP`/`RECOVERY` → `mysql-restore.m8.internal:3306`; `RECOVERY` → `github-mock.m8.internal:8443`; `RECOVERY_DRIVER` → `api-recovery.m8.internal:3000` | Zero external egress; zero host ports; **normal `API`/`WORKER`/`MIG`/`ING`/`EGRESS_GW` NEVER attached**        |
| `m8_egress_gw`   | `br-m8-egw` / `internal: true`     | `WORKER` (shared `worker-net` + init-only `worker-net-init`), `EGRESS_GW`                                   | `WORKER` → `EGRESS_GW` controlled DNS (`53`) & transparent TCP `443` only (default route via GW)                                                         | Zero NAT/masquerade; direct bypass, non-`443`, and non-GW DNS packets **`DROP`**                               |
| `m8_egress_ext`  | `br-m8-out` / External / `false`   | `EGRESS_GW` only                                                                                            | Reply traffic (`--ctdir REPLY`) for allowed `443`/`53` flows; prohibited external `-s` & unsolicited inbound **`DROP`**                                  | TCP `443` to non-prohibited public IPs + DNS `53` strictly to pinned controlled upstream resolver; else `DROP` |

### 2.3 Ingress Proxy Egress Policy (`B-09.A`, `B-14`)

- `ING` terminates TLS `1.2+`, emits HSTS, enforces `<= 25 MiB` body size, forwards **only** `POST /webhooks/github` (raw bytes unmodified; no header-driven `proxy_pass` / open proxy) to `http://api.m8.internal:3000` over `m8_edge`. Keep `/health/ready` internal/admin-only.
- Host publishes `<HOST_INGRESS_IP>:443` mapped to `<ING_IP>:<ING_PORT>` (e.g., `443` or `8443` if unprivileged). Under `DOCKER-USER` (§2.6), `br-m8-in` allows inbound packets only when the **external source** passes step 4 and the **original pre-DNAT tuple** matches `<HOST_INGRESS_IP>:443`, plus matching reply packets (`--ctdir REPLY`). All `ING`-initiated outbound (`NEW` or stale `ESTABLISHED`) drops unconditionally.
- **Evidence (`IG-01`)**: valid published HTTPS webhook succeeds; negative probes from inside `ING` confirm outbound TCP `443`, `53`, `3306`, `6379`, `6380`, and `169.254.169.254` all drop/time out.

### 2.4 Egress Gateway Destination & Controlled DNS Policy (`B-09.B`, `B-11`)

`EGRESS_GW` MUST NOT become an unrestricted internet gateway or DNS open resolver:

- **Allowed inbound clients**: `WORKER` subnet on `br-m8-egw` **only**.
- **Accepted TLS/authority format**: Valid TLS ClientHello carrying exact SNI `api.github.com` on TCP `443` only (no userinfo, port overrides, or wildcards).
- **Permitted external hostname(s)**: **`api.github.com`** only (never wildcards, never Gemini endpoints such as `generativelanguage.googleapis.com`; add another exact GitHub host only after empirical Phase 1 observation and written approval).
- **Controlled DNS resolver inside `EGRESS_GW` (`B-11`)**:
  - Listens on `<EGRESS_GW_IP>:53` (UDP + TCP), accepting queries **only** from `WORKER` subnet on `br-m8-egw`.
  - Resolves exact **`api.github.com`** (`A`, plus `AAAA` only if IPv6 enabled; otherwise `NODATA` for `AAAA`) via a **single explicitly pinned controlled upstream DNS resolver** (zero public/ISP fallback list).
  - Returns **`REFUSED`** immediately for every other external hostname (including subdomains like `foo.api.github.com`, `example.com`, `generativelanguage.googleapis.com`).
  - Returns **`NXDOMAIN`/`REFUSED`** for any `*.m8.internal` query that reaches `EGRESS_GW`, ensuring unknown or mistyped internal names never leak to external DNS.
- **IP-literal rejection**: Missing or numeric SNI is rejected immediately without dialing.
- **A/AAAA validation & CIDR denylist**: Validate every returned `A`/`AAAA` address before answering/dialing; reject loopback (`127.0.0.0/8`, `::1/128`), unspecified (`0.0.0.0/8`, `::/128`), RFC1918 (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`), ULA (`fc00::/7`), link-local/metadata (`169.254.0.0/16`, `fe80::/10`, `fd00:ec2::254`), CGNAT (`100.64.0.0/10`), multicast (`224.0.0.0/4`, `ff00::/8`), reserved/doc blocks, and all operator-configured production CIDRs.
- **DNS rebinding protection**: `EGRESS_GW` resolves `api.github.com` itself, validates every IP, **pins the validated IP for that upstream TCP connection** (no second unvalidated lookup), and enforces short bounded TTLs with re-validation on every new connection.
- **Redirect handling**: SNI passthrough preserves GitHub's genuine TLS chain; any `3xx` redirect to a non-allowlisted host fails closed at `EGRESS_GW`.
- **IPv4/IPv6 & failure behavior**: Validation bridges set `enable_ipv6: false` and `ip6tables` `DOCKER-USER` drops all IPv6 bridge forwarding. Any DNS failure, timeout, policy error, missing SNI, disallowed host, or CIDR hit **fails closed** with sanitized JSON deny logging (zero secrets/bodies, zero fallback).

### 2.5 Worker DNS, Explicit Per-Network Docker Aliases & Transparent Routing (`B-09.C`, `B-11`, `B-15`)

> **No Wildcard DNS (`B-15`)**: Docker embedded DNS (`127.0.0.11`) resolves **only** registered container names and **explicit per-network `aliases:` entries** on attached user-defined bridge networks. It does **NOT** create arbitrary `*.m8.internal` wildcard records. Every internal hostname used in this blueprint MUST be declared explicitly in Compose as a network-scoped alias on the exact network shared with its clients.

#### 2.5.1 Explicit Per-Network Docker DNS Alias Matrix (`B-15` — Proposed, Not Created)

| Docker Service / Container            | Network        | Explicit Docker Network Alias (`aliases:`) | Client Containers That Must Resolve It                                              | Expected Resolution Behavior                                  |
| ------------------------------------- | -------------- | ------------------------------------------ | ----------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| `api`                                 | `m8_edge`      | `api.m8.internal`                          | `ING`                                                                               | Network-local via `127.0.0.11` (`m8_edge` IP; never external) |
| `mysql-primary`                       | `m8_data`      | `mysql-primary.m8.internal`                | `api`, `worker` (`worker-net`), `migrate`, `backup-pitr`                            | Network-local via `127.0.0.11` (`m8_data` IP; never external) |
| `redis-primary`                       | `m8_data`      | `redis-primary.m8.internal`                | `api`, `worker` (`worker-net`)                                                      | Network-local via `127.0.0.11` (`m8_data` IP; never external) |
| `mysql-wrong-san` (`tls-negative`)    | `m8_data`      | `mysql-wrong-san.m8.internal`              | `M8-B04` test runner on `m8_data`                                                   | Network-local via `127.0.0.11` (on-demand profile only)       |
| `mysql-expired` (`tls-negative`)      | `m8_data`      | `mysql-expired.m8.internal`                | `M8-B04` test runner on `m8_data`                                                   | Network-local via `127.0.0.11` (on-demand profile only)       |
| `mysql-untrusted-ca` (`tls-negative`) | `m8_data`      | `mysql-untrusted-ca.m8.internal`           | `M8-B04` test runner on `m8_data`                                                   | Network-local via `127.0.0.11` (on-demand profile only)       |
| `mysql-plain` (`tls-negative`)        | `m8_data`      | `mysql-plain.m8.internal`                  | `M8-B04` test runner on `m8_data`                                                   | Network-local via `127.0.0.11` (on-demand profile only)       |
| `redis-wrong-san` (`tls-negative`)    | `m8_data`      | `redis-wrong-san.m8.internal`              | `M8-C01` test runner on `m8_data`                                                   | Network-local via `127.0.0.11` (on-demand profile only)       |
| `redis-expired` (`tls-negative`)      | `m8_data`      | `redis-expired.m8.internal`                | `M8-C01` test runner on `m8_data`                                                   | Network-local via `127.0.0.11` (on-demand profile only)       |
| `redis-untrusted-ca` (`tls-negative`) | `m8_data`      | `redis-untrusted-ca.m8.internal`           | `M8-C01` test runner on `m8_data`                                                   | Network-local via `127.0.0.11` (on-demand profile only)       |
| `egress-gw`                           | `m8_egress_gw` | `egress-gw.m8.internal`                    | `worker` (`worker-net`, diagnostic/ref only; `dns:` uses fixed IP `<EGRESS_GW_IP>`) | Network-local via `127.0.0.11` (`m8_egress_gw` IP)            |
| `mysql-restore`                       | `m8_restore`   | `mysql-restore.m8.internal`                | `backup-pitr`, `api-recovery`, `worker-recovery`                                    | Network-local via `127.0.0.11` (no external DNS upstream)     |
| `redis-recovery` (`pitr-rto`)         | `m8_restore`   | `redis-recovery.m8.internal`               | `api-recovery`, `worker-recovery`                                                   | Network-local via `127.0.0.11` (no external DNS upstream)     |
| `github-mock` (`pitr-rto`)            | `m8_restore`   | `github-mock.m8.internal`                  | `worker-recovery` (and `api-recovery` if referenced)                                | Network-local via `127.0.0.11` (no external DNS upstream)     |
| `api-recovery` (`pitr-rto`)           | `m8_restore`   | `api-recovery.m8.internal`                 | `recovery-driver`                                                                   | Network-local via `127.0.0.11` (no external DNS upstream)     |

_(Note: `backup-pitr` shares `m8_data` with `mysql-primary` and `m8_restore` with `mysql-restore`. Every `m8_data` client is absent from `m8_restore`, so `mysql-restore.m8.internal`, `redis-recovery.m8.internal`, `github-mock.m8.internal`, and `api-recovery.m8.internal` do NOT resolve from normal `API`/`WORKER`/`MIG`.)_

#### 2.5.2 Worker DNS & Forwarding Architecture (`B-11`, `B-15`)

1. **Docker embedded DNS (`127.0.0.11`) IS used** by `worker-net` (`/etc/resolv.conf` has `nameserver 127.0.0.11`).
2. **Registered internal aliases**: `127.0.0.11` resolves `mysql-primary.m8.internal` and `redis-primary.m8.internal` locally on `m8_data` without forwarding externally.
3. **Custom `dns` configuration IS mandatory**: Set **`dns: [<EGRESS_GW_IP>]`** (single entry ONLY, zero secondary fallback!) and **`dns_search: []`** on `worker-net`; ensure daemon global `dns` adds no public/ISP fallback. Only non-registered external lookups forward to `<EGRESS_GW_IP>:53` over `m8_egress_gw`.
4. **Unknown `*.m8.internal` negative behavior (`B-15`)**: Any unregistered name such as `unknown-alias.m8.internal` forwarded by `127.0.0.11` to `EGRESS_GW` receives **`NXDOMAIN`/`REFUSED`** inside `EGRESS_GW` — never forwarded to the public upstream resolver.
5. **No direct DNS bypass**: `DOCKER-USER` blocks direct UDP/TCP `53`, DoT `853`, and non-GW `443` (DoH) from `br-m8-data`/`br-m8-egw`. When `EGRESS_GW` stops, `api.github.com` fails closed while registered aliases on `m8_data` still resolve locally.
6. **Recovery stack DNS (`m8_restore`)**: `api-recovery`, `worker-recovery`, `mysql-restore`, `redis-recovery`, `github-mock`, and `recovery-driver` attach strictly to `m8_restore` (`internal: true`) and resolve all recovery aliases locally via `127.0.0.11` with **zero** external DNS upstream configured or reachable.
7. **Runtime verification (`IG-01`)**: Inspect `/etc/resolv.conf` (`nameserver 127.0.0.11`, empty `search`), `docker inspect worker-net --format '{{json .HostConfig.Dns}} {{json .HostConfig.DnsSearch}}'`, resolve **every** alias in §2.5.1 from its exact intended client container(s), and run the unknown `*.m8.internal` negative test alongside all `B-11` external/stopped/rebinding checks.

#### 2.5.3 Concrete Worker Packet Route (`B-09.C`)

`src/modules/github/github-app.client.ts` uses bare Node.js global `fetch` (`createTimeoutFetch`), and Node `22.12.0` lacks `NODE_USE_ENV_PROXY`. Setting `HTTPS_PROXY` is **not** relied upon and **no app source change** is proposed:

1. `WORKER` attaches **only** to `m8_data` (`internal: true`) and `m8_egress_gw` (`internal: true`) via `network_mode: "service:worker-net"`.
2. Short-lived `worker-net-init` (`NET_ADMIN` strictly during init, exits before `WORKER` starts) sets `ip route replace default via <EGRESS_GW_IP>` while retaining the `m8_data` subnet route. `WORKER` runs as `USER node` with `cap_drop: [ALL]` (zero `NET_ADMIN`).
3. Inside `EGRESS_GW`, local redirect feeds TCP `443` from `WORKER` subnet into an SNI-inspecting passthrough proxy (e.g., Envoy `tls_inspector` / HAProxy SNI ACL) enforcing §2.4 without breaking GitHub's TLS chain; all other forwarded ports (except controlled DNS `53`) drop.
4. `m8_egress_gw` has `internal: true` (no NAT/masquerade), and `DOCKER-USER` drops bypass packets.

### 2.6 Single Docker Firewall Backend — Post-DNAT Rule Semantics, Precedence & Lifecycle (`B-09.D`, `B-12`, `B-14`)

**Selected implementation: Docker `iptables` backend with operator-managed `DOCKER-USER` (IPv4) and `ip6tables` `DOCKER-USER` (IPv6) chains.** (Do **not** edit Docker-managed `nftables` tables or mix backends.)

> **Critical Post-DNAT Fact (`B-14` — HIGH)**: Packets entering `DOCKER-USER` on the `FORWARD` path have **already traversed `PREROUTING` NAT**:
>
> - For **published inbound ingress** (`<HOST_INGRESS_IP>:443` → `ING`), `DOCKER-USER` sees the **post-DNAT RFC1918 container IP** (`dst = <ING_IP>`, `dport = <ING_PORT>`).
> - For **external response traffic** returning to `EGRESS_GW`, `DOCKER-USER` sees the **post-un-SNAT RFC1918 container IP** (`dst = <EGRESS_GW_IP>`).
> - Therefore, **NEVER** apply an indiscriminate prohibited-CIDR destination (`-d`) drop to `-i <EXT_NIC>` traffic — doing so breaks valid inbound webhooks and valid outbound API/DNS responses! Separate **outbound external-destination filtering (`-o <EXT_NIC>`, `-d`)** from **inbound external-source filtering (`-i <EXT_NIC>`, `-s`)**, and constrain published ingress using **conntrack original-tuple matchers (`--ctorigdst`, `--ctorigdstport`)** (requires `xt_conntrack` kernel module; verify in `IG-01`).

**Exact `DOCKER-USER` packet-filtering precedence (NO global unrestricted `ESTABLISHED,RELATED ACCEPT`)**:

1. **Invalid packets**: `-m conntrack --ctstate INVALID -j DROP`.
2. **IPv6 global block (`ip6tables` `DOCKER-USER`)**: Unconditionally **`DROP`** all forwarded IPv6 packets entering or leaving every `br-m8-*` interface (`enable_ipv6: false` on all validation bridges).
3. **Outbound prohibited-DESTINATION filter (`-o <EXT_NIC>`, `-d` = external destination IP; covers BOTH `NEW` and `ESTABLISHED,RELATED`)**:
   - First, _only_ if the approved controlled upstream DNS resolver is a non-production private `/32` IP (never a subnet, never port `443`), allow `-i br-m8-out -o <EXT_NIC> -s <EGRESS_GW_IP> -d <CONTROLLED_UPSTREAM_DNS_IP>/32 -p udp/tcp --dport 53 -m conntrack --ctstate NEW,ESTABLISHED,RELATED --ctdir ORIGINAL -j ACCEPT`.
   - Next, for `-i br-m8-+ -o <EXT_NIC>`, unconditionally **`DROP`** `-d` matching loopback (`127.0.0.0/8`), unspecified (`0.0.0.0/8`), RFC1918 (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`), link-local/metadata (`169.254.0.0/16`), CGNAT (`100.64.0.0/10`), multicast (`224.0.0.0/4`), reserved/doc blocks, and **all operator-configured production DB/Redis/VPC CIDRs** — immediately terminating **both new and stale established** outbound flows to prohibited external destinations!
4. **Inbound prohibited-SOURCE filter (`-i <EXT_NIC>`, `-s` = external source IP — NEVER `-d` post-DNAT container IP!; covers BOTH `NEW` and `ESTABLISHED,RELATED`)**:
   - First, _only_ if `<CONTROLLED_UPSTREAM_DNS_IP>/32` is an approved non-production private `/32`, allow strictly reply packets `-i <EXT_NIC> -o br-m8-out -s <CONTROLLED_UPSTREAM_DNS_IP>/32 -d <EGRESS_GW_IP> -p udp/tcp --sport 53 -m conntrack --ctstate ESTABLISHED,RELATED --ctdir REPLY --ctorigdst <CONTROLLED_UPSTREAM_DNS_IP>/32 --ctorigdstport 53 -j ACCEPT`.
   - Next, for `-i <EXT_NIC> -o br-m8-+`, unconditionally **`DROP`** `-s` matching loopback, unspecified, RFC1918, link-local/metadata, CGNAT, multicast, reserved/doc blocks, and production CIDRs. _(Valid public GitHub/DNS packets arriving with post-DNAT `dst = <ING_IP>` or `<EGRESS_GW_IP>` pass step 4 cleanly because `-s` is public!)_
5. **Internal bridge egress & cross-bridge isolation**:
   - **`DROP`** all packets (new or established) crossing between `<EXT_NIC>` and `br-m8-edge`, `br-m8-data`, `br-m8-restore`, or `br-m8-egw` (both directions).
   - **`DROP`** all cross-bridge forwarding between `br-m8-restore` and `br-m8-data` / `br-m8-edge` / `br-m8-egw` / `br-m8-in` / `br-m8-out`.
   - **`DROP`** any packet attempting to route directly out of `br-m8-egw` bypassing `EGRESS_GW`.
6. **Ingress-specific rules (`br-m8-in` — published ingress constrained by pre-DNAT original tuple)**:
   - Inbound published webhook (`NEW` & `ESTABLISHED,RELATED` `ORIGINAL`): `-i <EXT_NIC> -o br-m8-in -d <ING_IP> -p tcp --dport <ING_PORT> -m conntrack --ctstate NEW,ESTABLISHED,RELATED --ctdir ORIGINAL --ctorigdst <HOST_INGRESS_IP> --ctorigdstport 443 -j ACCEPT`. _(If `ING` binds `443` internally, `<ING_PORT>` = `443`; if unprivileged `8443`, `<ING_PORT>` = `8443` while `--ctorigdstport` stays `443`!)_
   - `ING` return traffic (`REPLY` only): `-i br-m8-in -o <EXT_NIC> -s <ING_IP> -p tcp --sport <ING_PORT> -m conntrack --ctstate ESTABLISHED,RELATED --ctdir REPLY --ctorigdst <HOST_INGRESS_IP> --ctorigdstport 443 -j ACCEPT`.
   - Unsolicited inbound to any other port & ALL `ING`-initiated outbound (`NEW` or stale `ESTABLISHED`): **`DROP`** on `br-m8-in`.
7. **Egress-specific rules (`br-m8-out`, `EGRESS_GW` only)**:
   - Outbound HTTPS (`ORIGINAL` only; prohibited `-d` already dropped in step 3): `-i br-m8-out -o <EXT_NIC> -s <EGRESS_GW_IP> -p tcp --dport 443 -m conntrack --ctstate NEW,ESTABLISHED,RELATED --ctdir ORIGINAL -j ACCEPT`.
   - Outbound DNS (`ORIGINAL` only; pinned resolver `/32`): `-i br-m8-out -o <EXT_NIC> -s <EGRESS_GW_IP> -d <CONTROLLED_UPSTREAM_DNS_IP>/32 -p udp/tcp --dport 53 -m conntrack --ctstate NEW,ESTABLISHED,RELATED --ctdir ORIGINAL -j ACCEPT`.
   - GitHub API return traffic (`REPLY` only; prohibited `-s` already dropped in step 4; post-un-SNAT `dst = <EGRESS_GW_IP>`): `-i <EXT_NIC> -o br-m8-out -d <EGRESS_GW_IP> -p tcp --sport 443 -m conntrack --ctstate ESTABLISHED,RELATED --ctdir REPLY --ctorigdstport 443 -j ACCEPT`.
   - Public DNS return traffic (`REPLY` only): `-i <EXT_NIC> -o br-m8-out -s <CONTROLLED_UPSTREAM_DNS_IP>/32 -d <EGRESS_GW_IP> -p udp/tcp --sport 53 -m conntrack --ctstate ESTABLISHED,RELATED --ctdir REPLY --ctorigdst <CONTROLLED_UPSTREAM_DNS_IP>/32 --ctorigdstport 53 -j ACCEPT`.
   - Unsolicited inbound & all other `br-m8-out` flows (incl. stale flows to revoked ports/IPs): **`DROP`**.
8. **Default-deny catch-all**: **`DROP`** any remaining packet entering or leaving any `br-m8-*` interface; `RETURN` only for unrelated non-validation host traffic.

#### Mandatory 9-Flow Post-DNAT Packet-Path Table (`B-14`)

| #   | Flow                                                                            | Interfaces (In → Out)                                     | Direction | Packet Tuple Seen in `DOCKER-USER` (Post-NAT)                        | Match Basis & Conntrack State / Direction                                                                                                                                                                        | Matched Step & Outcome                |
| --- | ------------------------------------------------------------------------------- | --------------------------------------------------------- | --------- | -------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------- |
| 1   | External GitHub webhook → host `:443` → DNAT → `ING`                            | `<EXT_NIC>` → `br-m8-in`                                  | Inbound   | `src=<GH_PUBLIC_IP>`, `dst=<ING_IP>:<ING_PORT>` (RFC1918)            | Step 4 checks `-s` (public = pass); Step 6 checks `-d <ING_IP>`, `--dport <ING_PORT>`, `--ctorigdst <HOST_INGRESS_IP>`, `--ctorigdstport 443`, `NEW`/`ESTABLISHED` `ORIGINAL`                                    | **Step 6 → `ACCEPT`**                 |
| 2   | `ING` response → external GitHub connection                                     | `br-m8-in` → `<EXT_NIC>`                                  | Outbound  | `src=<ING_IP>:<ING_PORT>`, `dst=<GH_PUBLIC_IP>`                      | Step 3 checks `-d` (public = pass); Step 6 checks `--ctstate ESTABLISHED,RELATED --ctdir REPLY --ctorigdst <HOST_INGRESS_IP> --ctorigdstport 443`                                                                | **Step 6 → `ACCEPT`**                 |
| 3   | `EGRESS_GW` → external GitHub API                                               | `br-m8-out` → `<EXT_NIC>`                                 | Outbound  | `src=<EGRESS_GW_IP>`, `dst=<GH_API_PUBLIC_IP>:443`                   | Step 3 checks `-d` (public = pass); Step 7 checks `-s <EGRESS_GW_IP> --dport 443`, `NEW`/`ESTABLISHED` `ORIGINAL`                                                                                                | **Step 7 → `ACCEPT`**                 |
| 4   | External GitHub API response → `EGRESS_GW`                                      | `<EXT_NIC>` → `br-m8-out`                                 | Inbound   | `src=<GH_API_PUBLIC_IP>:443`, `dst=<EGRESS_GW_IP>` (un-SNAT RFC1918) | Step 4 checks `-s` (public = pass; does NOT drop RFC1918 `-d`!); Step 7 checks `-d <EGRESS_GW_IP> --sport 443 --ctdir REPLY --ctorigdstport 443`                                                                 | **Step 7 → `ACCEPT`**                 |
| 5   | `EGRESS_GW` → approved external DNS resolver                                    | `br-m8-out` → `<EXT_NIC>`                                 | Outbound  | `src=<EGRESS_GW_IP>`, `dst=<DNS_RESOLVER_IP>:53`                     | Step 3 (private `/32` exc. if private; else public pass) + Step 7 `-d <DNS_RESOLVER_IP>/32 --dport 53` `NEW`/`ESTABLISHED` `ORIGINAL`                                                                            | **Step 3/7 → `ACCEPT`**               |
| 6   | DNS resolver response → `EGRESS_GW`                                             | `<EXT_NIC>` → `br-m8-out`                                 | Inbound   | `src=<DNS_RESOLVER_IP>:53`, `dst=<EGRESS_GW_IP>` (un-SNAT RFC1918)   | Step 4 (private `/32` exc. if private; else `-s` public pass) + Step 7 `--sport 53 --ctdir REPLY --ctorigdst <DNS_RESOLVER_IP>/32 --ctorigdstport 53`                                                            | **Step 4/7 → `ACCEPT`**               |
| 7   | `WORKER` direct external attempt bypassing `EGRESS_GW`                          | `br-m8-egw` (or `br-m8-data`) → `<EXT_NIC>`               | Outbound  | `src=<WORKER_IP>`, `dst=<ANY_EXT_IP>`                                | `m8_egress_gw`/`m8_data` are `internal: true` (no route/NAT); Step 3 drops prohibited `-d`; Step 5 unconditionally drops `br-m8-egw`/`br-m8-data` → `<EXT_NIC>`                                                  | **Step 5 → `DROP`** (also unroutable) |
| 8   | Outbound connection to a prohibited CIDR (e.g., `169.254.169.254`, `10.x` prod) | `br-m8-out` (or `br-m8-in`) → `<EXT_NIC>`                 | Outbound  | `src=<GW/ING_IP>`, `dst=<PROHIBITED_CIDR>`                           | Step 3 checks `-o <EXT_NIC> -d <PROHIBITED_CIDR>` ahead of any accept rule (plus `EGRESS_GW` L7 CIDR denylist blocks earlier)                                                                                    | **Step 3 → `DROP`**                   |
| 9   | Previously established connection whose destination becomes prohibited          | `br-m8-out` → `<EXT_NIC>` (and `<EXT_NIC>` → `br-m8-out`) | Both      | `dst=<NOW_PROHIBITED_IP>` (out) / `src=<NOW_PROHIBITED_IP>` (in)     | Atomic reload executes `conntrack -D` for validation subnets; **even if conntrack entry lingered**, Step 3 (`-o <EXT_NIC> -d`) and Step 4 (`-i <EXT_NIC> -s`) drop `ESTABLISHED,RELATED` **ahead of** Steps 6–7! | **Step 3/4 → `DROP`**                 |

_(Unrecognized flows — e.g., unsolicited inbound on `br-m8-out`, inbound non-`443` on `br-m8-in`, outbound `ING`, `br-m8-restore` cross-bridge, or any IPv6 bridge packet — hit Steps 2/5/8 and **`DROP`**.)_

**Conntrack & firewall lifecycle (`B-12`)**:

- Explicit pinned bridge names (`br-m8-in`, `br-m8-out`, `br-m8-edge`, `br-m8-data`, `br-m8-restore`, `br-m8-egw`) and non-overlapping `/24` IPAM subnets; **only `ING`** publishes host port `443` (bound to `<HOST_INGRESS_IP>`).
- **Before Docker starts**: `m8-docker-firewall-pre.service` (`Before=docker.service`) keeps validation containers `restart: "no"` and enforces default-`DROP` on `FORWARD` until `DOCKER-USER` loads.
- **During Docker restart**: `m8-docker-firewall.service` (`PartOf=docker.service`, `After=docker.service`) re-applies IPv4/IPv6 `DOCKER-USER` and runs `--verify`; validation containers never auto-restart ahead of verification.
- **Before app containers start**: `preflight-check.sh` verifies active `DOCKER-USER` rule hashes, `xt_conntrack`, bridge names, and all 9 packet flows.
- **During updates**: Stage into `M8-POLICY-NEXT` via atomic `iptables-restore --noflush` / `ip6tables-restore --noflush`, swap atomically into `DOCKER-USER`, then run **`conntrack -D`** scoped to validation bridge subnets.
- **On failure**: Fail closed — keep/insert top-level `DROP` for all `br-m8-*`, exit non-zero, refuse container startup.

---

## 3. Host Specifications

Prefer an **existing dedicated Linux CI runner or non-production Linux VM/host** before considering any paid cloud infrastructure. No provider-specific SKUs or cost figures are assumed.

| Attribute                | Mandatory Requirement                                                                                                                   | Recommended Baseline                                                                     |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| Operating system         | Supported 64-bit Linux distribution (`x86_64`/`amd64` or matching prod arch), cgroups v2, **Docker `iptables` backend**, `xt_conntrack` | Current Ubuntu LTS (`24.04` / `22.04`) or Debian Stable (`12 Bookworm`), minimal install |
| CPU                      | `>= 2` vCPU (API, Worker, MySQL, Redis, proxies, restore/recovery stack, `GITHUB_MOCK`, `recovery-driver`)                              | `4` vCPUs                                                                                |
| RAM                      | `>= 8 GiB` RAM (primary + restore MySQL 8 + recovery stack + `GITHUB_MOCK` during `M8-B08`)                                             | `16 GiB` RAM                                                                             |
| Disk                     | `>= 40 GB` free fast local disk                                                                                                         | `80–100 GB` SSD-backed storage                                                           |
| Container runtime        | Docker Engine (`iptables` backend, BuildKit `docker/dockerfile:1.7`) + Docker Compose v2                                                | Non-root operator; `no-new-privileges`, `cap_drop: [ALL]` on app containers              |
| Supporting host tools    | `openssl 3.x`, `sha256sum`, `curl`/`jq`, `tar`, `gzip`, `flock`, `iptables`, `ip6tables`, `conntrack` (`conntrack-tools`), NTP UTC      | `chrony` synced to UTC (`M8-B05` tests skewed app clocks separately)                     |
| Firewall & ingress       | Host `INPUT` denies all inbound except restricted SSH admin CIDR and HTTPS `443`; `DOCKER-USER` enforced per §2.6                       | Default-deny inbound and egress rules verified in `IG-01`                                |
| Execution user           | Non-root host operator; API, Worker, and Migration containers MUST stay `USER node` (UID `1000`)                                        | Root reserved strictly for firewall, bridge, conntrack flush, and dir ownership setup    |
| Persistent vs. ephemeral | Separate ephemeral Docker volumes from external host staging dirs (PKI, secrets, backups)                                               | All validation volumes, backups, traces, and PKI disposable post-sign-off                |
| Host hardening           | Automatic security updates, SSH key-only auth, disabled password SSH, encrypted host disk recommended                                   | Dedicated host/VM with zero shared workloads or production credentials                   |

---

## 4. Node.js & Docker Requirements

### 4.1 Node.js Runtime Pin (Unchanged)

- **Exact version**: **`Node.js 22.12.0`** (`.nvmrc`, `Dockerfile.api`, `Dockerfile.worker`, proposed `Dockerfile.migrate`, and `package.json` `engines.node >=22.12.0` required by `prisma@7.10.1`).
- **Do NOT upgrade** Node.js pin, Prisma (`7.10.1`), `@google/genai` (`3.7.0`), `bullmq` (`6.7.12`), `ioredis` (`6.1.1`), or any dependency.
- **npm compatibility**: Verify `npm ci --engine-strict` inside `node:22.12.0-bookworm-slim` against `package-lock.json` (`lockfileVersion: 3`), `allowScripts`, and `overrides`. `npm run build` must exit `0` (`M8-A01`/`M8-A03`).

### 4.2 Dedicated Migration Image Specification (`B-04` — Proposed Only, Not Created)

Because `Dockerfile.api` and `Dockerfile.worker` exclude `prisma.config.ts` and `prisma/migrations/`, specify a separate one-shot image (`Dockerfile.migrate`, **not created in this task**):

- **Base**: `node:22.12.0-bookworm-slim`. Locked `npm ci` for `prisma@7.10.1` CLI (`overrides.prisma.mysql2: "3.25.0"`, `allowScripts.@prisma/engines@7.10.1: true`). Zero upgrades.
- **Read-only files**: `package.json`, `package-lock.json`, `prisma.config.ts` (`17` lines; never bake `.env`), `prisma/schema.prisma`, and **all `6` exact files** under `prisma/migrations/`:
  1. `prisma/migrations/migration_lock.toml` (`123` bytes)
  2. `prisma/migrations/20261204000000_init/migration.sql` (`11,429` bytes)
  3. `prisma/migrations/20261205210000_add_review_run_context_ready/migration.sql` (`378` bytes)
  4. `prisma/migrations/20261205230000_add_branch_push_checkpoint_leases/migration.sql` (`430` bytes)
  5. `prisma/migrations/20261227143000_add_review_run_lease_fencing_and_publish_retry/migration.sql` (`832` bytes)
  6. `prisma/migrations/20261227193500_widen_review_run_summary_markdown_to_mediumtext/migration.sql` (`354` bytes)
- **Hardening**: `chmod -R a-w,u+rX,g+rX,o-rwx /app`, `USER node` (UID `1000`), `read_only: true` + `tmpfs: /tmp` (verify `HOME=/tmp` if needed in `IG-08`), `cap_drop: [ALL]`, `no-new-privileges:true`, `CMD ["npx", "--no-install", "prisma", "migrate", "deploy"]` on `m8_data` (`internal: true`).
- **Credentials & gate**: Runtime-injected `reviewer_migrate_m8` only (zero prod/app/AI/GitHub vars, zero baked secrets); immutable digest + `sha256sum` verified in `IG-08`.

### 4.3 Docker Engine & Compose v2 Compatibility

- BuildKit (`docker/dockerfile:1.7`), `iptables` backend, Compose v2 supporting `internal: true`, explicit `com.docker.network.bridge.name`, `ipam` subnets, explicit per-network `aliases:`, `enable_ipv6: false`, `dns`, `dns_search`, `profiles`, `healthcheck`, `stop_grace_period: 25s`, `:ro` mounts, `read_only: true`, `tmpfs`, `cap_drop: [ALL]`, `no-new-privileges:true`, and `restart: "no"` during provisioning.
- Existing `Dockerfile.api` and `Dockerfile.worker` remain untouched.

---

## 5. MySQL 8 Validation Environment (TLS, Traceable PITR & Isolated Recovery Driver)

### 5.1 Database Validation Profile (`mysql-primary.m8.internal`)

- Official `mysql:8.0` pinned digest; `--character-set-server=utf8mb4`, `--collation-server=utf8mb4_unicode_ci`. Default TZ `UTC` (+ dedicated `+05:30` test in `M8-B05`).
- Least-privilege accounts (distinct disposable random passwords): `root` (bootstrap only), `reviewer_m8` (API/Worker DML), `reviewer_migrate_m8` (`MIG` DDL/DML), `reviewer_backup_m8` (`BACKUP` read-only backup/binlog), and `reviewer_restore_m8` (`mysql-restore` **only**, never on `mysql-primary` or normal app containers).

### 5.2 TLS Configuration & Negative-Test Matrix (`M8-B04`)

- Primary TLS-only (`mysql-tls.cnf`, `:ro`): `require_secure_transport = ON`, `tls_version = TLSv1.2,TLSv1.3`, `ssl_ca`, `ssl_cert` (`SAN=DNS:mysql-primary.m8.internal`), `ssl_key` (`0400`).
- App config (`src/database/prisma.ts`): `DATABASE_URL=mysql://reviewer_m8:<encoded>@mysql-primary.m8.internal:3306/ai_pr_reviewer_m8?sslmode=verify-identity` + `DATABASE_SSL_CA_FILE=/run/pki/test-ca.crt` (absolute path, `:ro`, UID `1000`).
- On-demand negative profiles (`profiles: [tls-negative]` on `m8_data`, explicit aliases in §2.5.1): `mysql-wrong-san.m8.internal` (verify `mariadb@3.5.4` SAN rejection empirically — no explicit `checkServerIdentity` callback in `prisma.ts`), `mysql-expired.m8.internal`, `mysql-untrusted-ca.m8.internal`, `mysql-plain.m8.internal`.
- Verify `SHOW STATUS LIKE 'Ssl_cipher';` non-empty TLS 1.2/1.3 cipher; wrong-password errors sanitized.

### 5.3 Traceable Binary-Log PITR Chain, RPO, `recovery-driver` & `GITHUB_MOCK` (`B-01`, `B-08`, `B-13`, `B-16`, `M8-B08`)

- **Unmodified objectives**: **`RPO <= 5 minutes`** (daily logical dump alone cannot satisfy `<= 5 minutes`) and **`RTO <= 30 minutes`** (full end-to-end recovery including actual Worker processing, not DB startup or HTTP `202` alone).
- **Primary binlog settings** (`mysql-pitr.cnf`): `log_bin = /var/lib/mysql-binlogs/mysql-bin`, `server_id = 101`, `binlog_format = ROW`, `binlog_row_image = FULL`, `gtid_mode = ON`, `enforce_gtid_consistency = ON`, `sync_binlog = 1`, `innodb_flush_log_at_trx_commit = 1`, `binlog_expire_logs_seconds = 604800`, `log_bin_trust_function_creators = 0`.
- **Isolated restore target (`mysql-restore.m8.internal`)**: Identical `mysql:8.0.x` digest, `server_id = 102`, separate volume, TLS-only (`SAN=DNS:mysql-restore.m8.internal`), attached **exclusively to `m8_restore` (`internal: true`)**.

**Exact 8-step PITR recovery chain** (do NOT assume `FLUSH BINARY LOGS;` proves archival):

1. Consistent snapshot via `BACKUP` (`reviewer_backup_m8`, `m8_data`): `mysqldump --single-transaction --source-data=2 --routines --triggers --hex-blob` (verify exact `--set-gtid-purged` behavior for chosen `8.0.x` with `gtid_mode=ON`); capture `base_backup_coord`.
2. Preserve `base_backup_coord`, UTC snapshot time, and dump `sha256sum` in `/var/lib/m8-validation/backups/manifest.json`.
3. Write sentinels on monotonic timeline: insert `S1` (`T_last_recovered`, `recovery_target_coord`), then insert `S2` (`T_last_lost`, lost TX identity), then declare simulated incident **`T_incident`** (`T_last_recovered < T_last_lost <= T_incident`), starting the RTO clock (`T_start = T_incident`).
4. Enumerate `SHOW BINARY LOGS;`, rotate via `FLUSH BINARY LOGS;` (solely to close active segment), and copy **every** segment from `base_backup_coord` through `recovery_target_coord` (and `S2`) into `/backups/binlogs/` with per-segment byte size + `sha256sum` in `manifest.json`.
5. Validate contiguous segment sequence (zero missing/purged numbers), SHA-256 checksums, `mysqlbinlog` parse exit `0`, and unbroken `Previous_gtids`/`end_log_pos` chain linking `base_backup_coord` → `recovery_target_coord`.
6. Restore strictly onto `mysql-restore.m8.internal` (`m8_restore`, `reviewer_restore_m8`) after verifying target hostname and `SELECT @@server_id;` **`!= 101`**; replay archived logs strictly from `base_backup_coord` through `recovery_target_coord`.
7. Verify transaction ordering, `S1` present, `S2` absent, row checksums, and `MEDIUMTEXT` schema parity.
8. Negative gap/corruption test (scratch copy): missing segment, simulated purged segment, and 1-byte flip — confirm `mysql-backup-and-pitr.sh` **fails non-zero** in all 3 cases.

**Exact RPO Calculation**: **`Measured_RPO = T_incident - T_last_recovered`** (also record `lost_tx_span = T_last_lost - T_last_recovered` and lost-row count). Objective: **`<= 5 minutes`**.

#### 5.3.1 Isolated Recovery Webhook Driver (`recovery-driver` — `B-16`)

Because `api-recovery.m8.internal:3000` and `github-mock.m8.internal:8443` sit exclusively on `m8_restore` (`internal: true`) with **zero published host ports**, the host **cannot** directly send HTTP requests to `api-recovery`.

- **Attachment & isolation**: Temporary container `recovery-driver` (`profile: pitr-rto`), attached **exclusively to `m8_restore`**, zero published ports, zero external network attachment, zero route to `mysql-primary`, normal Redis, normal `API`, normal `WORKER`, or live GitHub. Runs as non-root (`USER node`), `read_only: true`, `cap_drop: [ALL]`.
- **Lifecycle**: Invoked on demand inside `M8-B08` via `docker compose --profile pitr-rto run --rm recovery-driver` (receives synthetic recovery webhook secret strictly at runtime via untracked env file; **auto-removed via `--rm`** immediately after writing sanitized stage evidence — never left running).
- **Action**: Computes `X-Hub-Signature-256` over the exact raw UTF-8 JSON bytes of the deterministic fixture below, sends `POST http://api-recovery.m8.internal:3000/webhooks/github` over `m8_restore`, records HTTP status, response JSON summary, and timestamps **without** logging the secret or raw payload body.

**Source-verified synthetic webhook fixture** (aligned directly with `src/modules/github/webhook-signature.ts` and `src/modules/github/webhook-events.ts`):

- **Headers**:
  - `Content-Type: application/json` (`charset=utf-8` optional; non-JSON rejected `415`)
  - `Content-Encoding`: omitted (or `identity`; compression rejected `415`)
  - `X-GitHub-Event`: `pull_request` (must match `/^[a-zA-Z0-9_.-]{1,64}$/`)
  - `X-GitHub-Delivery`: deterministic safe synthetic ID (e.g., `m8-rto-delivery-001`, matching `/^[a-zA-Z0-9._-]{1,128}$/`)
  - `X-Hub-Signature-256`: `sha256=<64 lowercase hex chars>` (`HMAC-SHA256` over untouched raw `Buffer` using synthetic recovery webhook secret)
- **JSON payload fields (exact `pullRequestWebhookSchema` requirements)**:
  - `action`: `"opened"` (supported: `opened`, `synchronize`, `reopened`, `ready_for_review`, `edited`)
  - `installation`: `{ "id": 900001 }` (positive decimal int or string)
  - `repository`: `{ "id": 9000001, "name": "m8-rto-repo", "full_name": "m8-recovery/m8-rto-repo", "private": true, "default_branch": "main", "owner": { "login": "m8-recovery", "type": "Organization" } }` (`owner.login` or `owner.name` required; `private` defaults `true`, `default_branch` defaults `"main"`)
  - `pull_request`: `{ "number": 1, "title": "M8 recovery synthetic PR", "state": "open", "draft": false, "base": { "ref": "main", "sha": "<40-hex base SHA>" }, "head": { "sha": "<40-hex head SHA>" } }` (`state` must be `"open"`; `draft: false` required when `REVIEW_DRAFT_PRS=false`)
- **Schema notes**: `pullRequestWebhookSchema` does **not** require `pull_request.head.ref`, `pull_request.body`, or timestamp fields on the webhook itself (unlike `pulls.get`, which **does** require `head.ref`). If any extra fields are added to the fixture later, verify them against `src/modules/github/webhook-events.ts`.

#### 5.3.2 Local GitHub API Test Double Contract (`GITHUB_MOCK` — `B-13`, `B-16`)

Attached **exclusively** to `m8_restore` (`https://github-mock.m8.internal:8443`, `profile: pitr-rto`, test-CA cert `SAN=DNS:github-mock.m8.internal`, synthetic App ID/RSA key/webhook secret). Uses native **`GITHUB_API_BASE_URL=https://github-mock.m8.internal:8443`** (`src/utils/github-url.ts` permits non-loopback `https://` in `NODE_ENV=production` — zero app code change). **Separate recovery-only trust note**: `worker-recovery` trusting the synthetic `GITHUB_MOCK` HTTPS certificate inside isolated no-internet `m8_restore` is a separate recovery-only concern (distinct from normal `API`/`WORKER` Redis trust, which uses `REDIS_SSL_CA_FILE` exclusively).

**Exact 7-endpoint allowlist** (derived from `src/modules/github/*.ts`; **all other HTTP methods and paths MUST be rejected with `404`/`403`**):

| #   | HTTP Method & Path                                       | App Function / Call Site                                                          | Expected Request Auth                                                                      | Deterministic Synthetic Response                                                                                                                    | Assertions Performed by Mock                                                                                              |
| --- | -------------------------------------------------------- | --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| 1   | `POST /app/installations/:installation_id/access_tokens` | `@octokit/auth-app` via `github-app.client.ts` (`auth({ type: 'installation' })`) | `Authorization: Bearer <App JWT>` (RS256 verified against mock's synthetic App public key) | `201` `{ token, expires_at, permissions: { metadata: "read", contents: "read", pull_requests: "write" }, repository_selection: "selected" }`        | Valid synthetic JWT, expected synthetic `installation_id` (`900001`), zero prod App IDs                                   |
| 2   | `GET /app`                                               | `review-publisher.ts` (`appOctokit.rest.apps.getAuthenticated`)                   | `Authorization: Bearer <App JWT>`                                                          | `200` `{ slug: "m8-recovery-bot" }`                                                                                                                 | Valid synthetic App JWT                                                                                                   |
| 3   | `GET /repos/:owner/:repo/pulls/:pull_number`             | `pr-fetcher.ts` (`fetchPrMetadata` / `octokit.rest.pulls.get`)                    | Synthetic installation token (`token`/`Bearer`)                                            | `200` `{ number, title, body, state: "open", draft: false, merged: false, changed_files: 1, base: { ref, sha, repo: { id } }, head: { ref, sha } }` | Matches synthetic `owner`/`repo`/`pull_number` and `base.sha`/`head.sha` (note `head.ref` required here)                  |
| 4   | `GET /repos/:owner/:repo/pulls/:pull_number/files`       | `pr-fetcher.ts` (`fetchChangedFilesManifest` / `pulls.listFiles`)                 | Synthetic installation token                                                               | `200` `[{ filename, status: "modified", additions, deletions, changes, patch }]` (1 valid unified diff with deterministic `SEC002` `eval(...)`)     | Matches synthetic PR; respects `page`/`per_page`                                                                          |
| 5   | `GET /repos/:owner/:repo/contents/:path`                 | `pr-context-fetcher.ts` (`fetchPinnedFileContent` / `repos.getContent`)           | Synthetic installation token                                                               | `200` `{ type: "file", encoding: "base64", size, content, path }` (base64 synthetic `.ts` matching diff)                                            | Query param **`ref === expectedHeadSha`**, expected synthetic path only                                                   |
| 6   | `GET /repos/:owner/:repo/pulls/:pull_number/reviews`     | `review-publisher.ts` (`reconcileExistingReview` / `pulls.listReviews`)           | Synthetic installation token                                                               | `200` `[]` before submit; recorded `[{ id, user: { login: "m8-recovery-bot[bot]", type: "Bot" }, body, state: "COMMENTED", commit_id }]` after      | Matches synthetic PR; returns `COMMENTED` state & dual-SHA marker in `body`                                               |
| 7   | `POST /repos/:owner/:repo/pulls/:pull_number/reviews`    | `review-publisher.ts` (`submitReviewOnce` / `pulls.createReview`)                 | Synthetic installation token                                                               | `200` `{ id: <synthetic numeric ID>, state: "COMMENTED", commit_id: <expectedHeadSha> }`                                                            | **Asserts `event === "COMMENT"` and `commit_id === expectedHeadSha`**; records in memory; rejects duplicates/other events |

_(Note: `pulls.list` is omitted intentionally — it is only called during `BRANCH_PUSH` fan-out, not the single synthetic `PR_REVIEW` recovery flow.)_

#### 5.3.3 Complete 13-Step End-to-End Recovery Sequence & RTO Clock (`B-08`, `B-13`, `B-16`)

1. Restore database to `mysql-restore.m8.internal` (`m8_restore`).
2. Verify `S1` present, `S2` absent, checksums, and schema parity.
3. Start isolated `redis-recovery.m8.internal` on `m8_restore` (TLS-only, deny-by-default ACL).
4. Start `api-recovery.m8.internal` and **exactly `1`** `worker-recovery` (enforcing `B-06` active count `=== 1` for `redis-recovery`), pointing strictly to `mysql-restore.m8.internal`, `redis-recovery.m8.internal`, and `GITHUB_API_BASE_URL=https://github-mock.m8.internal:8443`.
5. Start `github-mock.m8.internal:8443` on `m8_restore`.
6. Run ephemeral **`recovery-driver`** (`docker compose --profile pitr-rto run --rm recovery-driver`) on `m8_restore` to inject the signed synthetic `pull_request` webhook into `http://api-recovery.m8.internal:3000/webhooks/github`.
7. **Evidence Stage 1 — Webhook admission**: verify HTTP `202` and `webhook_deliveries` row `ACCEPTED` on `mysql-restore`.
8. **Evidence Stage 2 — Durable queue acceptance**: verify `review_outbox` transitions `PENDING` → `DISPATCHED` into `redis-recovery`.
9. **Evidence Stage 3 — Worker processing & mock interaction**: verify `worker-recovery` claims lease, hits `GITHUB_MOCK` minimal endpoints (asserting `COMMENT`-only & `expectedHeadSha`), executes syntax-only AST analysis, and posts the synthetic review to `GITHUB_MOCK`.
10. **Evidence Stage 4 — Final database persistence**: verify `review_runs` on `mysql-restore` reaches `COMPLETED` with `review_findings` (`SEC002`) and synthetic `githubReviewId` persisted (and `webhook_deliveries` completed); confirm `recovery-driver` exited & was removed (`--rm`).
11. Verify **zero writes or connections** occurred against `mysql-primary` during recovery (before/after row/binlog/connection check) and verify network inspect confirms `recovery-driver`, `api-recovery`, `worker-recovery`, `github-mock`, and `mysql-restore` have **no** route to `m8_data` / `mysql-primary` / normal Redis.
12. Verify **zero requests** reached live GitHub (`m8_restore` is `internal: true`, zero egress route; `GITHUB_MOCK` access log accounts for 100% of API calls).
13. Confirm recovery API `GET /health/ready` returns HTTP `200` and recovery Worker health reports `healthy` (`consumerStatus: 'ready'`).

**Only when ALL 13 steps succeed** is `T_complete` recorded: **`Measured_RTO = T_complete - T_incident`** (objective **`<= 30 minutes`**). HTTP `202` or queue acceptance alone **never** stops the RTO clock. Record rollback-safe vs. forward-fix-only schema compatibility assessment.

---

## 6. Redis 7 Validation Environment (TLS, Deny-by-Default ACL & CA Trust Decision)

### 6.1 Primary TLS-Only Redis & Evidence-Based ACL Methodology (`B-05`, `B-10`)

- Official `redis:7-alpine` pinned digest; `port 0`, `tls-port 6380`, `tls-protocols "TLSv1.2 TLSv1.3"`, `tls-prefer-server-ciphers yes`, `tls-auth-clients no`, `appendonly yes`, `appendfsync everysec`, `aclfile /etc/redis/acl/users.acl` (`:ro`, outside repo).
- `user default off`; separate `redis_admin_m8` (never injected into API/Worker); app user `reviewer_m8` starts from **`-@all`** (NO `+@all`, `+@dangerous`, `+@admin`, `+@scripting` wholesale) scoped to `~bull:pr-reviews:*`, `~ai_pr_reviewer:worker_health:v1`, `~ai_pr_reviewer:ai_health:v1`, `~inst_concurrency_*`, `resetchannels`.
- **Activity A (source inventory scoped to actual app usage)**: `Queue` (`add`, `on('error')`, `close`, `removeOnComplete: 500`, `removeOnFail: 1000`, `review-retry` backoff) + `Worker` (`on(...)`, `waitUntilReady`, `getBackend().blockingConnection`, `isRunning`, `isPaused`, `close(force)`); **`39` of `64` Lua scripts excluded** (unused schedulers, flows, dedup removal, metrics, drain/obliterate, progress, `15` `relay*` cluster scripts). Candidate list (unverified until Phase 1): direct (`GET`, `SET`, `PING`, `QUIT`), `installation-limiter.ts` (`EVAL` with `TIME`, `ZREMRANGEBYSCORE`, `ZCARD`, `ZADD`, `ZRANGE`, `PTTL`, `PEXPIRE`, `ZSCORE`, `ZREM`, `DEL`), `ioredis@6.1.1` (`AUTH`, `HELLO`, `CLIENT|SETNAME`, `INFO`, `PING`, `QUIT`), `bullmq@6.7.12` core JS + `25` core Lua prefixes (`EVALSHA`, `EVAL`, `SCRIPT|LOAD`, `BZPOPMIN`, `MULTI`, `EXEC`, `INFO`, `CLIENT|SETNAME`, `QUIT`, plus `35` core Lua commands: `DEL`, `EXISTS`, `GET`, `HDEL`, `HGET`, `HGETALL`, `HINCRBY`, `HMGET`, `HMSET`, `HSET`, `INCR`, `LINDEX`, `LLEN`, `LPOS`, `LRANGE`, `LREM`, `LTRIM`, `RENAME`, `RPOP`, `RPOPLPUSH`, `RPUSH`, `SADD`, `SCARD`, `SET`, `SISMEMBER`, `SMEMBERS`, `SREM`, `XADD`, `ZADD`, `ZCARD`, `ZCOUNT`, `ZRANGE`, `ZREM`, `ZREVRANGE`, `ZSCORE`; verify `HEXISTS` empirically). Denied: `FLUSHALL`, `FLUSHDB`, `CONFIG`, `ACL`, `MODULE`, `DEBUG`, `SHUTDOWN`, `SAVE`, `BGSAVE`, `BGREWRITEAOF`, `SLAVEOF`, `REPLICAOF`, `MIGRATE`, `RESTORE`, `KEYS`, `SCAN`/`HSCAN`/`SSCAN` (unless empirically observed), `SCRIPT|FLUSH`, `SCRIPT|KILL`, `SCRIPT|DEBUG`, `CLIENT|KILL`, `CLIENT|LIST`, `MONITOR`, `CLUSTER`, `EVALRO`, `FCALL`.
- **Activity B (`ACL LOG` — denials only)**: Detects denied commands, keys, channels, and auth failures only — **never** reports allowed-but-unused commands.
- **Activity C (controlled successful-command observation)**: Synthetic-only window via preferred temporary `ioredis` command-name/key-prefix tracer (zero payloads/creds) or fallback sanitized `redis-cli MONITOR` (as `redis_admin_m8`, args stripped in-memory); disabled immediately post-capture; **raw trace deleted after ACL refinement**.
- **5-part final ACL proof** (not verified now): (1) source inventory, (2) controlled successful-workload observation, (3) `ACL LOG` rejections, (4) negative admin tests, (5) full-workload regression (evaluating split `api`/`worker` ACL users).

### 6.2 Redis Custom CA Trust (`B-03` — **Option B Selected, Implemented & Accepted at Source Level**)

**Decision & status**: **Option B (`REDIS_SSL_CA_FILE`)** was selected, implemented, and independently accepted at source level:

- Normal `API` (`api-health`, `api-queue`) and `WORKER` (`worker-queue`, `worker-blocking`) Redis connections pass `REDIS_SSL_CA_FILE` strictly into the per-client `ioredis` TLS `ca` option in `src/queue/redis.ts` (`loadEnvConfig()` validates and reads the bundle once at startup with `O_NONBLOCK`, regular-file target check allowing symlinks, bounded 1 MiB `readSync` loop, `closeSync` cleanup, and `rediss://` enforcement).
- Node.js TLS `ca` **replaces** (does not append to) Node's built-in default CA list strictly for those 4 Redis TLS clients — leaving process-wide TLS trust (`NODE_EXTRA_CA_CERTS`, `NODE_TLS_REJECT_UNAUTHORIZED`, `https.globalAgent`, GitHub API HTTPS requests, and MySQL TLS) completely unchanged.
- **Separate recovery-only HTTPS trust**: Trust between `worker-recovery` and the synthetic `GITHUB_MOCK` HTTPS server inside isolated no-internet `m8_restore` (`M8-B08`) is a **separate recovery-only concern** and must not be confused with normal Redis trust configuration.
- **Pending live validation**: Execution under **Node.js `22.12.0`** (`M8-A01`), live **Redis 7 TLS** handshakes/rejection tests (`M8-C01`–`M8-C05`), and live POSIX `mkfifo` verification on Linux remain pending.

---

## 7. External Test PKI Design

> **Do NOT generate certificates or keys during this task.** Stored strictly outside repo (`/var/lib/m8-validation/pki/`, `0700`).

- `ca/test-ca.key` (`0600`, host-only — **NEVER mounted**), `ca/test-ca.crt` (`CA:TRUE`, `30d` TTL, `0440`); `rogue-ca/rogue-ca.{key,crt}` (negative tests only).
- Server certs (`14d` TTL, unique serials, `extendedKeyUsage=serverAuth`, `0400` keys matched to verified image UIDs / `0444` certs): `mysql-valid` (`SAN=DNS:mysql-primary.m8.internal`), `mysql-restore` (`SAN=DNS:mysql-restore.m8.internal`), `mysql-wrong-san`, `mysql-expired`, `mysql-untrusted`, `redis-valid` (`SAN=DNS:redis-primary.m8.internal`), `redis-wrong-san`, `redis-expired`, `redis-untrusted`, `github-mock` (`SAN=DNS:github-mock.m8.internal`, `m8_restore` only).
- Rotate via new timestamped directory (`<= 14d` leaf / `30d` CA), stop-before-start Worker restart, shred/delete keys post-teardown.

---

## 8. Dedicated GitHub App Test Environment

> **Do NOT create a GitHub App or repository during this task.**

- Dedicated non-production GitHub App: `Metadata: Read-only`, `Contents: Read-only`, `Pull requests: Read & Write` only; events `pull_request`, `push` only. Dedicated webhook secret (`>= 32` random bytes hex) + private key in `/etc/m8-validation/secrets/` (`0600`).
- Disposable test repository: Selected-repo installation only; synthetic JS/TS fixtures, zero real secrets.
- Ingress (`ING`): TLS `1.2+`, HSTS, raw byte-for-byte forwarding `POST /webhooks/github` (`<= 25 MiB`) over `m8_edge` → `api.m8.internal:3000`, `/health/ready` internal/admin-only, zero outbound egress per §2.3 & §2.6 (`B-14`).
- Planned Phase 1 tests: HMAC valid/mutated (`401`), `COMMENT`-only publication pinned to `expectedHeadSha`, negative permission proof (`M8-D06`).

---

## 9. Single-Worker Enforcement (`B-06`), Isolation & Secret Management

### 9.1 Verifiable Single-Worker Constraint (`B-06`, `P0-R3`)

Single global Redis key (`ai_pr_reviewer:worker_health:v1`, `EX 90`, refreshed `30s`). No leader election/multi-replica registry. Enforce **all six** controls (`deploy.replicas: 1` alone is insufficient):

1. Serialized deploy / CI mutex (`flock` + serialized CI concurrency group, `cancel-in-progress: false`).
2. Project-scoped active-container inspection (`docker ps --filter label=com.docker.compose.project=<m8_project> --filter label=com.docker.compose.service=worker -q`, plus `m8_data` audit).
3. Startup refusal if active count `!= 0` before launching a Worker.
4. Stop-before-start restart (`SIGTERM`, `stop_grace_period: 25s` > `SHUTDOWN_TIMEOUT_MS=15000`, verify `0`, remove, start `1`; never `--scale`).
5. Post-start verification (fail closed): `=== 1` → await `/health/ready` `200`; `=== 0` or `> 1` → fail non-zero, halt, alert.
6. Fixed `container_name: ai-pr-reviewer-m8-worker` as secondary defense-in-depth guard **only**.

_(Recovery `worker-recovery` enforces the same `=== 1` check independently against `redis-recovery` on `m8_restore`.)_

### 9.2 Secret Management

- Runtime env files & `users.acl` in `/etc/m8-validation/secrets/` (dir `0700`, files `0600`), never in Git, `/app`, build contexts, image layers, or Compose YAML.
- Separate credentials per role (primary DB app/mig/backup, restore DB, Redis app/admin, primary test GitHub App, synthetic recovery `GITHUB_MOCK`/webhook secret); reject all placeholder words.
- `AI_REVIEW_ENABLED=false`, `AI_ALLOW_PRIVATE_REPOS=false`, `AI_AUTHORIZED_INSTALLATIONS=""`, `GEMINI_API_KEY` unset.

---

## 10. Storage, Backup & Cleanup Strategy

| Storage Item                                 | Type        | Location / Network                                                    | Retention & Cleanup                                                           |
| -------------------------------------------- | ----------- | --------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| MySQL primary data & binlogs                 | Ephemeral   | Separate named volumes (`m8_data`)                                    | Archive segments needed for `M8-B08`, destroy at teardown                     |
| MySQL restore target & `redis-recovery` data | Ephemeral   | Separate named volumes (`m8_restore`)                                 | Created for `M8-B08`, destroyed immediately post-evidence                     |
| Redis primary AOF                            | Ephemeral   | Named volume (`m8_data`)                                              | Destroy at teardown                                                           |
| Host backup staging dir                      | Short-lived | `/var/lib/m8-validation/backups/` (`0700`)                            | Keep `manifest.json` + sanitized logs; delete SQL dumps/binlogs post-sign-off |
| Redis command-observation trace (`B-10.C`)   | Ephemeral   | Restricted temp dir (`0700`)                                          | Summarize command names only; **delete raw trace immediately after ACL lock** |
| External test PKI & secret env/ACL files     | Short-lived | `/var/lib/m8-validation/pki/`, `/etc/m8-validation/secrets/` (`0700`) | Shred keys & delete post-sign-off; revoke/delete test GitHub App key          |
| Sanitized Phase 1 evidence bundle            | Retained    | Outside Git (controlled archive)                                      | Zero secrets/keys/dumps/traces; hashes, coordinates, timings, digests         |

---

## 11. Proposed Infrastructure Automation Structure (Not Created Yet)

```text
infra/m8-prestaging/                  # PROPOSED ONLY — NOT CREATED IN THIS TASK
├── Dockerfile.migrate                # [REVIEW REQUIRED] B-04 dedicated Node 22.12.0 + Prisma 7.10.1 image
├── compose.base.yml                  # All 6 networks (br-m8-*, IPAM, ipv6=false, explicit aliases per §2.5.1,
│                                     # restart: "no"), ING, EGRESS_GW, worker-net (dns=EGRESS_GW_IP, dns_search=[]) + init, API, Worker
├── compose.mysql-pitr.yml            # mysql-primary (m8_data), mysql-restore (m8_restore), backup-pitr
├── compose.recovery.yml              # Profile: [pitr-rto] api-recovery, worker-recovery, redis-recovery,
│                                     # github-mock, ephemeral recovery-driver (m8_restore ONLY, zero host ports)
├── compose.redis-tls.yml             # redis-primary (TLS-only, --port 0, deny-by-default ACL, AOF)
├── compose.negative.yml              # Profile: [tls-negative] bad-SAN/expired/untrusted/plain (explicit aliases)
├── compose.migrate.yml               # Profile: [migrate] one-shot MIG on m8_data (migration creds only)
├── config/
│   ├── mysql/                        # mysql-tls.cnf, mysql-pitr.cnf, mysql-restore.cnf
│   ├── redis/                        # redis-tls.conf (port 0, tls-port 6380, aclfile, appendonly yes)
│   ├── ingress/                      # webhook-proxy.conf (TLS 1.2+, HSTS, raw body <=25 MiB, path allowlist)
│   └── egress/                       # egress-gw.conf (transparent SNI api.github.com:443 + controlled DNS)
├── env/                              # *.env.example placeholders ONLY (api, worker, migrate, backup-restore, recovery, github-mock, recovery-driver)
├── scripts/
│   ├── generate-test-pki.sh          # [REVIEW REQUIRED] OpenSSL external PKI + negative + github-mock certs
│   ├── init-secrets.sh               # [REVIEW REQUIRED] CSPRNG passwords + deny-by-default ACL baseline
│   ├── apply-egress-firewall.sh      # [REVIEW REQUIRED] B-12/B-14 post-DNAT DOCKER-USER, atomic swap, conntrack -D, fail-closed
│   ├── m8-docker-firewall-pre.service # [REVIEW REQUIRED] Before=docker.service pre-seed policy
│   ├── m8-docker-firewall.service    # [REVIEW REQUIRED] PartOf/After=docker.service persistence + --verify
│   ├── github-mock-server.js         # [REVIEW REQUIRED] B-13/B-16 minimal 7-endpoint synthetic TLS test double
│   ├── recovery-driver.js            # [REVIEW REQUIRED] B-16 ephemeral signed webhook injector (zero secret logs)
│   ├── mysql-backup-and-pitr.sh      # [REVIEW REQUIRED] B-08 chain, gap/corrupt fail test, RPO/RTO capture
│   ├── verify-migration-image.sh     # [REVIEW REQUIRED] IG-08 Node/Prisma/SHA-256/secret/digest checks
│   ├── redis-acl-verify.sh           # [REVIEW REQUIRED] B-10 tracing/ACL LOG/negative admin wrapper
│   ├── preflight-check.sh            # [REVIEW REQUIRED] Isolation, alias matrix, DNS, post-DNAT flow, non-root checks
│   ├── worker-restart.sh             # [REVIEW REQUIRED] B-06 mutex, count==0/===1 checks, stop-before-start
│   └── teardown-cleanup.sh           # [REVIEW REQUIRED] Project-scoped teardown + key/dump/trace cleanup
└── README.md                         # Operator instructions & Phase 1 boundary notice
```

**All `[REVIEW REQUIRED]` files, `compose.*.yml`, and `config/` require independent security review before execution.**

---

## 12. Prerequisite Checklist & Provisioning Sequence

### 12.1 Prerequisites Before Provisioning

- [ ] This Revision 4 blueprint (`B-01`–`B-16`) independently reviewed and **approved**.
- [x] Decision **`B-03`** resolved at source level (Option B selected; `REDIS_SSL_CA_FILE` implemented & accepted at source level — Node `22.12.0` & live Redis 7 TLS validation still pending).
- [ ] Dedicated non-production Linux host/runner selected (meeting §3, Docker **`iptables`** backend, **`xt_conntrack`**, and `conntrack-tools` confirmed).
- [ ] Source-delivery provenance selected (no `.git/` in current workspace — vetted Git SHA or Phase 0 Round 2 archive + SHA-256 manifest).
- [ ] Pinned controlled upstream DNS resolver for `EGRESS_GW` selected (noting single-`/32` rule if private) and ingress TLS cert/domain + `<HOST_INGRESS_IP>` / `<ING_PORT>` confirmed.
- [ ] Dedicated non-production GitHub App owner and disposable test repo designated.
- [ ] Exact pinned `mysql:8.0.x`, `redis:7.x-alpine`, and proxy image digests (+ MySQL/Redis UIDs) approved.
- [ ] Independent review of Section 11 automation artifacts (incl. `apply-egress-firewall.sh` post-DNAT rules, explicit `aliases:` in `compose.*.yml`, `github-mock-server.js`, `recovery-driver.js`, and `m8-docker-firewall*.service`) completed.
- [ ] Written authorization issued for **infrastructure provisioning** (separate from Phase 1 test execution).

### 12.2 Ordered Provisioning Sequence (After Approval Only)

1. Harden host (SSH key-only, NTP UTC, `INPUT` deny-by-default), create `/var/lib/m8-validation/{pki,backups}` and `/etc/m8-validation/secrets` (`0700`).
2. Install/verify Docker Engine (`iptables` backend + BuildKit), Compose v2, `openssl 3.x`, backup tools, `flock`, `iptables`, `ip6tables`, `xt_conntrack`, `conntrack`, and (if needed outside containers) Node.js `22.12.0`.
3. Install `m8-docker-firewall-pre.service` and `m8-docker-firewall.service`; run `apply-egress-firewall.sh` (`B-12`/`B-14` post-DNAT precedence, atomic swap, `conntrack -D`, IPv4/IPv6 + fail-closed failure drill).
4. Transfer & SHA-256-verify approved source archive.
5. Generate external test PKI (incl. `github-mock` cert), disposable secrets (incl. synthetic recovery keys/webhook secret), and candidate deny-by-default `users.acl` strictly outside repo (`0600`/`0400`/`0440`; `test-ca.key` unmounted).
6. Provision dedicated test GitHub App + disposable repo; store secrets in `/etc/m8-validation/secrets/`.
7. Deploy `ING` (`m8_ingress_ext` + `m8_edge`) and `EGRESS_GW` (`m8_egress_gw` + `m8_egress_ext`, transparent SNI + controlled DNS). Verify `restart: "no"` during provisioning.
8. Build `Dockerfile.api` and `Dockerfile.worker` (`node:22.12.0-bookworm-slim`), record immutable digests (`IG-02`).
9. **Build & verify dedicated Migration image (`B-04`, `B-07`)**: Build `Dockerfile.migrate`, run `verify-migration-image.sh` against **`IG-08`** (separate from `IG-02`; do **not** run migrations yet).
10. Run `preflight-check.sh` covering `B-14` 9-flow post-DNAT rules, `ING` outbound block, `B-15` explicit 15-alias matrix + unknown `*.m8.internal` negative test, `B-11` all 7 DNS checks inside Worker, `EGRESS_GW` allow/deny probes, `m8_restore`/`GITHUB_MOCK`/`recovery-driver` isolation, `B-06` mutex/count checks, permissions, and absent AI keys.
11. **STOP — Submit `IG-01`–`IG-08` evidence for Phase 1 test-execution authorization.**

---

## 13. Infrastructure Validation Gates (Before Phase 1 Tests Start)

| Gate    | Verification Check                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | Target Evidence                                                                                                                                                                                                                                                                    |
| ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `IG-01` | Host isolation, `iptables`/`ip6tables` `DOCKER-USER` **post-DNAT rules (`B-12`, `B-14`)**: valid published ingress NOT dropped by RFC1918 filter, valid GitHub/DNS replies NOT dropped by RFC1918 filter, prohibited outbound destinations dropped (incl. **existing/stale conntrack flows**), unsolicited inbound & `ING` outbound dropped, Worker bypass dropped, IPv6 dropped, atomic swap + `conntrack -D`, **`systemd` pre/post units**; **explicit 15-alias Docker DNS matrix (`B-15`)** verified from intended clients + unknown `*.m8.internal` NOT forwarded externally; **all 7 `B-11` DNS checks** (MySQL/Redis internal, `api.github.com`, unapproved `REFUSED`, zero direct external DNS, `EGRESS_GW`-stopped fail-closed, DNS rebinding rejected) | `systemd` status, `iptables`/`ip6tables -S DOCKER-USER`, `xt_conntrack` check, 9-flow packet-test transcripts (incl. stale-flow test), `docker network inspect` alias dump, Worker `/etc/resolv.conf` + `HostConfig.Dns`/`DnsSearch` + `ip route`, all 15-alias & 7-DNS probe logs |
| `IG-02` | Docker Engine (`iptables`) + Compose v2 + BuildKit; `Dockerfile.api` and `Dockerfile.worker` built on Node `22.12.0`, `USER node`, zero embedded secrets                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | `docker version`, digests, `User=node`, layer scan                                                                                                                                                                                                                                 |
| `IG-03` | External test PKI outside repo (valid/wrong-SAN/expired/rogue CA + `github-mock`); `test-ca.key` `0600` unmounted; `B-03` Option B (`REDIS_SSL_CA_FILE`) configured for normal Redis TLS (separate from recovery `GITHUB_MOCK` trust)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | `openssl x509 -noout -dates -ext subjectAltName`, `ls -l`, `REDIS_SSL_CA_FILE` path/mode check                                                                                                                                                                                     |
| `IG-04` | MySQL `8.0.x` primary TLS-only + `log_bin`/`GTID` on `m8_data`; **`mysql-restore`, `GITHUB_MOCK`, and ephemeral `recovery-driver` isolated strictly on `m8_restore`** (zero host ports, zero external nets, unreachable from normal API/Worker, unable to reach `mysql-primary`/normal Redis/live GitHub); separate creds; `BACKUP` `@@server_id != 101` guard; **`B-16` 7-endpoint mock contract & source-verified fixture schema check** (unapproved routes/methods return `404`/`403`)                                                                                                                                                                                                                                                                       | Network inspect proving `m8_restore` isolation (normal & recovery sides), config digests, dry-run `server_id` guard, mock route/reject test output, fixture schema check                                                                                                           |
| `IG-05` | Redis `7.x` TLS-only (`port 0`, `tls-port 6380`), `appendonly yes`, candidate deny-by-default `users.acl` (`default off`, `-@all`, scoped keys, separate `redis_admin_m8`); `B-10` observation/ACL-LOG harness ready (not yet claimed final)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | Redacted ACL structure (no passwords), config digest, healthcheck                                                                                                                                                                                                                  |
| `IG-06` | Single-Worker enforcement (`B-06`): mutex, startup refusal (`!= 0`), stop-before-start (`25s`), post-start `=== 1` fail-closed checks, `container_name` secondary guard                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Reviewed `worker-restart.sh` + dry-run test log (`0`, `1`, `>1`)                                                                                                                                                                                                                   |
| `IG-07` | Dedicated test GitHub App + disposable repo + `ING` TLS `1.2+` raw-body proxy (`<= 25 MiB`); `AI_REVIEW_ENABLED=false`; zero prod creds/repos                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Permission metadata/screenshot (no secrets) + ingress TLS check                                                                                                                                                                                                                    |
| `IG-08` | **Dedicated Migration Image (`B-04`, `B-07`)**: Node `v22.12.0`, Prisma CLI `7.10.1`, SHA-256 match of `prisma.config.ts`, `prisma/schema.prisma`, all `6` migration files, `USER node`, migration-only creds, zero secrets, no prod DB endpoint (`m8_data`), digest captured                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | `verify-migration-image.sh` output, `node -v`, `prisma --version`, SHA-256 table, digest                                                                                                                                                                                           |

---

## 14. Known Risks, Unresolved Decisions & Boundary Separation

### 14.1 Unresolved Infrastructure Decisions

1. **Recovery-only `GITHUB_MOCK` HTTPS trust on `m8_restore`** _(separate from closed `B-03` Redis CA trust)_: Confirm how `worker-recovery` trusts the synthetic `GITHUB_MOCK` cert inside no-internet `m8_restore` during `M8-B08`. _(Normal `API` and `WORKER` Redis connections use `REDIS_SSL_CA_FILE` — `B-03` Option B accepted at source level; Node `22.12.0` and live Redis 7 TLS validation still pending.)_
2. **Linux host source**: Existing dedicated Linux CI runner / internal VM vs. newly allocated isolated Linux host (avoiding paid purchases without separate approval).
3. **Source transfer provenance**: Current Windows workspace has no `.git/` directory — decide between a vetted Git commit SHA or the SHA-256-verified Phase 0 Round 2 archive.
4. **Controlled upstream DNS resolver & proxy images**: Select pinned DNS forwarder, transparent SNI proxy, ingress proxy, ingress cert source, and exact `<ING_PORT>` / `<HOST_INGRESS_IP>`; confirm whether Octokit follows any official redirect beyond `api.github.com` during Phase 1.
5. **Exact pinned digests & container UIDs**: `mysql:8.0.x`, `redis:7.x-alpine`, proxy/DNS images, and MySQL/Redis UIDs for `0400` keys.
6. **MySQL `mariadb@3.5.4` SAN verification**: Empirically confirm wrong-SAN rejection in `M8-B04` (`prisma.ts` has no explicit `checkServerIdentity` callback).
7. **Exact MySQL `8.0.x` PITR flags**: Confirm `--set-gtid-purged` and `mysqlbinlog` start/stop replay flags matching the pinned `8.0.x` digest in `M8-B08`.
8. **Final Redis deny-by-default ACL (`B-05`, `B-10`)**: Finalized **only after** Phase 1 completes all 5 evidence activities.
9. **Optional Gemini validation (`Workstream E`)**: Deferred (`AI_REVIEW_ENABLED=false`). Requires synthetic key, quota cap, and (for private repos) `AC-16` attestation.

### 14.2 Known Open Project Risks (Carried Forward Unchanged)

- **`R-02` / `AC-14` (HIGH — OPEN)**: Outbox stale-worker fencing remains **open** and untouched in Phase 0; requires deterministic proof in `M8-B07`.
- **External single-replica enforcement (`P0-R3`, `B-06`)**: No runtime leader election or multi-replica heartbeat exists.
- **No live Docker / DB / Redis / GitHub / `DOCKER-USER` runtime evidence yet**: Everything beyond source/mocked tests remains `NOT RUN`.

### 14.3 Exact Separation: Infrastructure Preparation vs. Phase 1 Test Execution

| Activity                                                                                            | Infrastructure Preparation (After Blueprint Approval) | Phase 1 Test Execution (Separate Later Authorization) |
| --------------------------------------------------------------------------------------------------- | ----------------------------------------------------- | ----------------------------------------------------- |
| Provision/harden Linux host, Docker (`iptables`), `DOCKER-USER` pre/post units (`B-12`, `B-14`)     | YES                                                   | No (already ready)                                    |
| Generate external PKI (incl. `github-mock`), secrets, candidate ACL, `ING` & `EGRESS_GW`            | YES                                                   | No (consumes existing PKI/creds)                      |
| Build `Dockerfile.api`, `Dockerfile.worker`, `Dockerfile.migrate`; verify `IG-01`–`IG-08`           | YES                                                   | No (executes containers against test cases)           |
| Run `npm ci`/`build`/`test` on Node `22.12.0` (`M8-A01`–`A02`)                                      | No                                                    | **YES**                                               |
| Run `MIG`, `MEDIUMTEXT`, `M8-B01`–`B08` (TLS neg, binlog continuity, `recovery-driver` 13-step RTO) | No                                                    | **YES**                                               |
| Run Redis TLS pos/neg, `B-10` 5-part ACL verification, BullMQ retry/stalled, AOF (`M8-C*`)          | No                                                    | **YES**                                               |
| Send webhooks, negative permission probes (`M8-D06`), E2E (`M8-D01`–`D05`), `M8-F01`–`F16`          | No                                                    | **YES**                                               |
| Run Gemini smoke test / enable AI (`M8-E*`)                                                         | No                                                    | **No** (deferred / conditional separate approval)     |

---

## 15. Completion Boundary

This document completes **Blueprint Revision 4** addressing findings `B-14`, `B-15`, and `B-16` (preserving `B-01`–`B-13`) only:

- **Documentation-only**: No infrastructure provisioned, no paid resources purchased, no software installed, no containers started.
- No Dockerfiles, Compose files, firewall scripts, `systemd` units, `github-mock-server.js`, `recovery-driver.js`, certificates, ACLs, or secrets created.
- No GitHub Apps or repositories created, no external connections made, no migrations or tests executed.
- No application source, package manifests, lockfiles, Prisma schema/migrations, or existing Dockerfiles modified.
- **No runtime behavior is claimed proven, no infrastructure readiness is claimed, and no blueprint approval is claimed.**

**Submit Revision 4 for independent architectural review before authorizing provisioning or Phase 1 testing.**
