# Local Developer CLI (`ai-pr-reviewer`)

The Milestone 9A local CLI lets developers install and run deterministic, offline JavaScript/TypeScript static analysis directly inside local Git repositories—without installing or configuring MySQL, Redis, the GitHub App server, or Gemini.

> **Offline static-analysis MVP.** Findings are **repository-wide observations** based on the currently implemented syntax-only AST rules and TypeScript syntax diagnostics. The CLI does **not** transmit source code to Gemini or any external service, and does **not** execute repository code.

---

## 1. Prerequisites & Supported Operating Systems

- **Node.js**: `>=22.12.0` (matches `.nvmrc`: `22.12.0`)
- **npm**: `>=10` (with Git installed for Git-URL installation)
- **Supported operating systems**: Windows (PowerShell, Windows Terminal, Git Bash), Linux, and macOS.

---

## 2. Installation

Keep `"private": true` in `package.json`; the package is **not** published to the public npm registry.

### Verified Global Install (Reliable Across npm Versions, Including npm 11.x)

```powershell
git clone --branch feat/local-cli-mvp --depth 1 https://github.com/AK000055/AI-Pull-Request-Reviewer.git
cd AI-Pull-Request-Reviewer
npm ci
npm run build:cli
npm pack
npm install -g ./ai-github-pr-reviewer-0.1.0.tgz
```

### Direct Git-URL Install (Local vs. Global Note)

```powershell
# Local project install (verified on Windows Node v26.7.0 / npm 11.19.0)
npm install --no-save git+https://github.com/AK000055/AI-Pull-Request-Reviewer.git#feat/local-cli-mvp

# Direct global Git-URL install
npm install -g git+https://github.com/AK000055/AI-Pull-Request-Reviewer.git#feat/local-cli-mvp
```

> **Known `npm 11.19.0` limitation (Windows / Node `v26.7.0`)**: Direct `npm install -g git+https://...` currently fails on `npm 11.19.0` because npm's bundled `pacote` forwards `npm_config_global=true` into the temporary git-clone preparation install, causing a filesystem race (`TAR_ENTRY_ERROR ENOENT` / `protobufjs` `ENOENT`). Use the verified `git clone` → `npm pack` → `npm install -g ./ai-github-pr-reviewer-0.1.0.tgz` flow above on affected `npm 11.x` installations. Direct global Git-URL install has **not** yet been tested on `npm 10.9.0` / Node `22.12.0`, Linux, or macOS.

The executable entry point (`bin/ai-pr-reviewer.mjs`) launches the compiled standalone CLI (`dist/cli/index.js`, built via `tsconfig.cli.json` without Prisma Client generation). Conditional `prepare` and `postinstall` guards compile `dist/cli/index.js` only when `src/cli/index.ts` and `node_modules/typescript/bin/tsc` are present (skipping cleanly in Docker builds before `src/` is copied).

Verify installation:

```powershell
ai-pr-reviewer --version
ai-pr-reviewer --help
```

To uninstall:

```powershell
npm uninstall -g ai-github-pr-reviewer
```

---

## 3. Commands

| Command                                                           | Description                                                              |
| ----------------------------------------------------------------- | ------------------------------------------------------------------------ |
| `ai-pr-reviewer scan`                                             | Scan the current working directory using default terminal text output.   |
| `ai-pr-reviewer scan <directory>`                                 | Scan a specific directory path.                                          |
| `ai-pr-reviewer scan --format <text\|json\|markdown>`             | Choose terminal text, machine-readable JSON, or Markdown report output.  |
| `ai-pr-reviewer scan --format markdown --output review-report.md` | Write a report safely to a new file (refuses overwrites & source files). |
| `ai-pr-reviewer scan --no-color`                                  | Disable ANSI terminal color output.                                      |
| `ai-pr-reviewer hook install [directory]`                         | Install local `post-merge` and `post-rewrite` (rebase-only) hooks.       |
| `ai-pr-reviewer hook status [directory]`                          | Inspect whether managed hooks are installed, absent, or conflicting.     |
| `ai-pr-reviewer hook uninstall [directory]`                       | Remove only hooks carrying the `ai-pr-reviewer` ownership marker.        |
| `ai-pr-reviewer --help` / `--version`                             | Show CLI usage or installed package version.                             |

### Exit Codes

- `0`: Scan or hook command completed without fatal errors.
- `1`: Runtime error or hook installation conflict (existing user hook preserved).
- `2`: Invalid CLI arguments, missing directory, or unsafe/existing `--output` path.

---

## 4. Local Scanning Behavior & Limits

The local scanner traverses nested directories strictly within the resolved repository root using `lstat` checks and canonical path containment:

- **Supported extensions**: `.js`, `.jsx`, `.ts`, `.tsx` (TypeScript declaration files such as `.d.ts` are excluded).
- **Never follows symlinks or Windows directory junctions / reparse points**.
- **Skipped directories**: `.git`, `node_modules`, `dist`, `build`, `out`, `.next`, `.nuxt`, `.output`, `.svelte-kit`, `coverage`, `storybook-static`, `.turbo`, `target`, `vendor`, `third_party`, `bower_components`, `jspm_packages`, `__generated__`, `generated`, `gen`, `.cache`, `.parcel-cache`, `.vite`, `.eslintcache`, `.vitest`.
- **Skipped files**: binaries (by extension or null bytes), lockfiles, generated/minified files, `.d.ts`, unsupported extensions, oversized files, and unreadable files (reported without aborting the scan).
- **Default internal limits**:
  - Per-file size limit: **2 MiB** (`2,097,152` bytes)
  - Analyzed file count limit: **1,000** files (production JS/TS prioritized before tests, deterministic POSIX order)
  - Aggregate source content limit: **50 MiB** (`52,428,800` bytes)

---

## 5. Static Rules & Diagnostics

All eight existing deterministic syntax-only AST rules are reused, plus sanitized TypeScript Compiler API syntax diagnostics (`ts.createSourceFile` only):

| Rule ID  | Category    | Default Severity | Confidence | Description                                                |
| -------- | ----------- | ---------------- | ---------- | ---------------------------------------------------------- |
| `SEC001` | Security    | `critical`       | `high`     | Hardcoded structured credentials and private key literals  |
| `SEC002` | Security    | `high`           | `high`     | Direct dynamic code execution (`eval`, `Function`, `vm`)   |
| `SEC003` | Security    | `high`           | `high`     | Dangerous `child_process` shell execution patterns         |
| `SEC004` | Security    | `high`           | `medium`   | Dynamic SQL string interpolation                           |
| `SEC005` | Security    | `high`           | `medium`   | Unsafe DOM HTML sinks                                      |
| `SEC006` | Security    | `medium`         | `high`     | Weak cryptographic operations                              |
| `REL001` | Reliability | `medium`         | `high`     | Empty `catch` blocks silently swallowing errors            |
| `REL002` | Reliability | `medium`         | `high`     | Suspicious conditions (assignment in condition, `=== NaN`) |

Each finding includes its rule ID, title, severity, confidence, category, repository-relative POSIX path, 1-based line/column range, existing rule description, redacted evidence snippet, existing recommendation, and deterministic SHA-256 fingerprint.

---

## 6. Report Formats

- **`text`**: Grouped by severity (`CRITICAL` → `LOW`), respects `NO_COLOR`, `TERM=dumb`, `FORCE_COLOR`, `--no-color`, and TTY detection; works in PowerShell, Windows Terminal, Linux, and macOS.
- **`json`**: Machine-readable report containing `tool`, `version`, `mode`, `scope`, `timestamp`, `repository` (`name`, `branch` — no absolute local host path), `summary`, `limits`, `findings`, `syntaxDiagnostics`, `skippedFiles`, `limitations`, and `aiMode`.
- **`markdown`**: Shareable summary table, findings with dynamically sized code fences, syntax diagnostics, skipped-entry summary, and explicit scope limitations.

When `--output` is supplied, the CLI writes atomically using exclusive creation (`O_CREAT | O_EXCL`), refuses to overwrite existing files, refuses `.git/` paths, and refuses source file extensions (`.js`, `.jsx`, `.ts`, `.tsx`, `.mjs`, `.cjs`, `.mts`, `.cts`, `.d.ts`).

---

## 7. Automatic Scanning After `git pull` / `git rebase`

Install local hooks explicitly inside any Git repository:

```powershell
ai-pr-reviewer hook install
ai-pr-reviewer hook status
```

Generated hooks:

- `post-merge`: runs `ai-pr-reviewer scan` after `git pull` (merge) or `git merge`.
- `post-rewrite`: runs `ai-pr-reviewer scan` only when Git invokes it with `$1 = "rebase"`.

Safety guarantees:

- Supports both standard `.git` directories and linked worktree `.git` files (`gitdir:` + `commondir`).
- Refuses symlinked `.git`, `gitdir`, `commondir`, and `hooks` paths.
- Uses atomic exclusive file creation (`O_CREAT | O_EXCL`) and rolls back on concurrent conflicts.
- **Never overwrites** existing user-created hooks; reports conflicts and exits with code `1`.
- Embeds the ownership marker `# ai-pr-reviewer:local-cli-hook:v1` so `hook uninstall` removes **only** hooks created and still owned by this tool.
- Hooks run `ai-pr-reviewer scan || true` so scan findings never cause a completed `git pull` or `git rebase` to fail.
- **Git hooks are strictly local to each clone and are not transferred by GitHub.** Each developer must run `hook install` in their own clone.

To remove managed hooks:

```powershell
ai-pr-reviewer hook uninstall
```

---

## 8. Security Boundaries

- **Zero code execution**: Never runs `child_process`, `npm install`, `npm test`, `eval`, linters, repository scripts, plugins, or `tsconfig.json` project loading.
- **Secret redaction**: Reuses canonical `SEC001` patterns and `redactStructuredSecrets` so raw detected credentials are never written to terminal output, JSON reports, Markdown reports, syntax diagnostics, or fingerprints.
- **Offline by default**: Never contacts GitHub, MySQL, Redis, or Gemini during Milestone 9A scans.
- **No background daemons or source mutations**: Runs on demand or via opt-in Git hooks; never edits repository source code.

---

## 9. Local CLI vs. GitHub App Reviews

| Aspect             | Local CLI (Milestone 9A)                | GitHub App Backend                                       |
| ------------------ | --------------------------------------- | -------------------------------------------------------- |
| Analysis scope     | Repository-wide observations            | Only changed `RIGHT`-side lines for `(baseSha, headSha)` |
| Infrastructure     | None (offline standalone CLI)           | Express API + Worker + MySQL 8 + Redis 7                 |
| Static rules       | All 8 syntax-only AST rules + TS syntax | All 8 syntax-only AST rules                              |
| Optional Gemini AI | Deferred to Milestone 9B (strictly off) | Supported (disabled by default, allowlist-gated)         |
| Publication target | Local terminal / JSON / Markdown file   | GitHub PR `COMMENT`-only reviews                         |

---

## 10. Current Limitations & Future Gemini Support (Milestone 9B)

- Deterministic rules detect known syntactic patterns only; they do **not** detect all bugs or vulnerabilities, and not every finding is a confirmed exploitable defect.
- No accuracy percentage is claimed; severity and confidence reflect the existing rule definitions.
- Cross-file data-flow/taint analysis and type-checked semantic analysis (`ts.TypeChecker`) are out of scope.
- **Deferred to Milestone 9B** (not implemented in Milestone 9A): explicit local Gemini opt-in, local source redaction/upload consent flow, local-repository AI prompt construction, local AI evidence validation, and contextual code-fix suggestions.
