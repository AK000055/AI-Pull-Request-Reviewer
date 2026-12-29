# Milestone 5.1.8 — Independent-review corrections

## Status

Source corrections and regression tests have been applied to the Milestone 5.1.7 archive. Automated project tests, typecheck, build, lint, and formatting checks have **not** been run in this environment. Independent source review remains pending.

## 1. PEM boundary hardening

`src/utils/secret-patterns.ts` no longer treats a JavaScript/TypeScript keyword prefix as sufficient evidence that an unterminated PEM block has ended. An unframed code boundary must now parse as exactly one complete TypeScript statement, end with an explicit terminator, and have no parser diagnostics. The following bounded window is scanned for later PEM payload before accepting the boundary. The parse input is bounded to 4,096 characters. The scanner uses `ts.createSourceFile` only; it does not load a project, resolve modules, type-check untrusted code, or execute code.

Incomplete declarations such as `const key =`, `export const key =`, incomplete object initializers, and incomplete function signatures are not safe boundaries. Regression tests assert fail-closed redaction for these examples while preserving complete declarations and function statements.

## 2. Myers operation-budget hardening

`src/modules/reviews/diff-syntax-provenance.ts` now uses one operation counter per Myers pass for the forward search and its backward-DAG uniqueness work. The counter includes frontier expansion, token comparisons, backward snake scans, path reconstruction, candidate/path traversal, state expansion, and ambiguity-set traversal. The reverse pass receives only the remaining budget after the forward pass. Any exhaustion returns an ambiguous result with empty matched-index sets so partial provenance cannot be accepted.

A regression test uses a long repeated-token interior with different prefix/suffix tokens and a deliberately small budget to exercise the uniqueness-stage ceiling.

## Validation performed

The four changed TypeScript source/test files were parsed with TypeScript 5.9.3's `createSourceFile`; zero syntax parse diagnostics were reported. This is syntax-only validation. No project tests, typecheck, build, lint, live MySQL/Redis/GitHub/Gemini integration, or runtime execution was performed.
