/**
 * Architecture-compliant re-export shim.
 * The pure syntax-only deleted-vs-added provenance engine lives in `src/utils/diff-syntax-provenance.ts`
 * so both `src/modules/analysis` (Tier-1 static analysis) and `src/modules/reviews` (AI validation)
 * can share it without cross-module or circular dependencies.
 */
export * from '../../utils/diff-syntax-provenance.js';
