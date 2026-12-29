import type ts from 'typescript';
import {
  REDACTED_PRIVATE_KEY_PLACEHOLDER,
  REDACTED_SECRET_PLACEHOLDER,
  redactStructuredSecrets,
} from '../../utils/secret-patterns.js';

export const DEFAULT_MAX_EVIDENCE_LENGTH = 240;
export const DEFAULT_MAX_EVIDENCE_LINES = 4;
export { REDACTED_PRIVATE_KEY_PLACEHOLDER, REDACTED_SECRET_PLACEHOLDER };

export interface SanitizeEvidenceOptions {
  maxLength?: number;
  maxLines?: number;
  secretValuesToRedact?: ReadonlyArray<string>;
}

/**
 * Removes unsafe control characters (preserving readable tabs/newlines) and collapses
 * carriage-return differences prior to redaction and truncation.
 */
function stripUnsafeControlCharacters(value: string): string {
  let result = '';
  const normalized = value.replace(/\r\n/g, '\n').replace(/\r/g, '\n');

  for (let i = 0; i < normalized.length; i += 1) {
    const code = normalized.charCodeAt(i);
    if (code === 0x09) {
      result += ' ';
      continue;
    }
    if (code === 0x0a) {
      result += '\n';
      continue;
    }
    if (code <= 0x1f || code === 0x7f) {
      continue;
    }
    result += normalized[i] ?? '';
  }

  return result;
}

/**
 * Redacts all known structured secret patterns and explicit secret substrings from text.
 */
export function redactSecretsInText(
  rawText: string,
  secretValuesToRedact: ReadonlyArray<string> = [],
): string {
  return redactStructuredSecrets(rawText, { secretValuesToRedact });
}

/**
 * Sanitizes AST snippet evidence before attaching it to any finding:
 * redacts credentials, strips control characters, bounds line count, and truncates safely.
 */
export function sanitizeEvidence(
  rawSnippet: string,
  options: SanitizeEvidenceOptions = {},
): string {
  const maxLength = Math.max(24, Math.trunc(options.maxLength ?? DEFAULT_MAX_EVIDENCE_LENGTH));
  const maxLines = Math.max(1, Math.trunc(options.maxLines ?? DEFAULT_MAX_EVIDENCE_LINES));

  const cleaned = stripUnsafeControlCharacters(rawSnippet);
  const redacted = redactSecretsInText(cleaned, options.secretValuesToRedact);

  const lines = redacted
    .split('\n')
    .map((line) => line.trimEnd())
    .filter((line, idx, arr) => idx === 0 || line.trim().length > 0 || idx < arr.length - 1);

  let bounded = lines.slice(0, maxLines).join('\n').trim();
  const droppedLines = lines.length > maxLines;

  if (droppedLines && !bounded.endsWith('...')) {
    bounded = `${bounded} ...`;
  }

  if (bounded.length > maxLength) {
    bounded = `${bounded.slice(0, Math.max(1, maxLength - 3)).trimEnd()}...`;
  }

  return bounded;
}

/**
 * Extracts concise source text covering a small AST node without emitting an entire file.
 */
export function extractNodeSnippet(sourceFile: ts.SourceFile, node: ts.Node): string {
  const start = Math.max(0, node.getStart(sourceFile));
  const end = Math.max(start, Math.min(node.getEnd(), start + DEFAULT_MAX_EVIDENCE_LENGTH * 2));
  return sourceFile.text.slice(start, end);
}
