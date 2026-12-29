import { AppError } from './errors.js';
import {
  REDACTED_PRIVATE_KEY_PLACEHOLDER,
  REDACTED_SECRET_PLACEHOLDER,
  redactStructuredSecretsSafely,
} from './secret-patterns.js';

const DEFAULT_MAX_PERSISTED_ERROR_LENGTH = 500;
const MAX_ERROR_REDACTION_INPUT_CHARS = 32_768;
const MAX_ERROR_PEM_SCAN_CHARS = 16_384;
const MAX_STACK_SCAN_CHARS = 16_384;
const MAX_STACK_FRAMES = 40;
const MAX_CAUSE_DEPTH = 4;
const SAFE_UNSAFE_FALLBACK_MESSAGE = 'Error details redacted (unsafe secret structure detected)';
const UNICODE_INVISIBLE_OR_BIDI_REGEX = /[\u200B-\u200F\u202A-\u202E\u2060\u2066-\u2069\uFEFF]/g;
const SAFE_ERROR_CODE_REGEX = /^[A-Za-z0-9_.-]{1,64}$/;

const ADDITIONAL_ERROR_SECRET_PATTERNS: ReadonlyArray<{ pattern: RegExp; replacement: string }> = [
  // Credentialed URLs including username:password@, :password@, or passwords containing '@'
  {
    pattern: /\b([a-zA-Z][a-zA-Z0-9+.-]{0,24}:\/\/)([^/\s]+)@/g,
    replacement: `$1${REDACTED_SECRET_PLACEHOLDER}@`,
  },
  // Query-string tokens and API keys
  {
    pattern:
      /([?&](?:api_?key|key|token|access_?token|secret|password|client_?secret|auth)=)[^&\s#]+/gi,
    replacement: `$1${REDACTED_SECRET_PLACEHOLDER}`,
  },
  // Bearer / Basic / token authorization headers
  {
    pattern: /\b(Bearer|Basic|token)\s+[A-Za-z0-9._~+/-]{6,}=*/gi,
    replacement: `$1 ${REDACTED_SECRET_PLACEHOLDER}`,
  },
  // Sensitive HTTP headers
  {
    pattern:
      /\b(authorization|proxy-authorization|x-goog-api-key|x-api-key|x-hub-signature-256|set-cookie|cookie)\s*:\s*([^\r\n,;]+)/gi,
    replacement: `$1: ${REDACTED_SECRET_PLACEHOLDER}`,
  },
  // Shorter GitHub token fragments and additional cloud/SaaS/JWT tokens
  {
    pattern: /\b(gh[pousr]_[A-Za-z0-9_]{4,}|github_pat_[A-Za-z0-9_]{4,})\b/g,
    replacement: REDACTED_SECRET_PLACEHOLDER,
  },
  {
    pattern:
      /\b(AIza[0-9A-Za-z_-]{16,}|(?:A3T[A-Z0-9]|AKIA|ASIA)[0-9A-Z]{16}|(?:sk|rk)_(?:live|test)_[0-9A-Za-z]{16,}|xox[baprs]-[0-9A-Za-z-]{10,}|sk-(?:proj|ant)-[A-Za-z0-9_-]{16,})\b/g,
    replacement: REDACTED_SECRET_PLACEHOLDER,
  },
  {
    pattern: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
    replacement: REDACTED_SECRET_PLACEHOLDER,
  },
  // HMAC webhook signature digests
  {
    pattern: /\bsha256=[a-fA-F0-9]{16,}\b/g,
    replacement: `sha256=${REDACTED_SECRET_PLACEHOLDER}`,
  },
  // JSON key: value assignments (including unclosed quotes at truncation boundaries)
  {
    pattern:
      /("(?:api[_-]?key|gemini[_-]?api[_-]?key|private[_-]?key|github[_-]?private[_-]?key|webhook[_-]?secret|client[_-]?secret|access[_-]?token|secret|password|passwd|pwd|token|authorization|database[_-]?url|redis[_-]?url)"\s*:\s*)(?:"[^"]*(?:"|$)|'[^']*(?:'|$)|[^,\s}]+)/gi,
    replacement: `$1"${REDACTED_SECRET_PLACEHOLDER}"`,
  },
  // Key=value assignments (including quoted strings with spaces and unclosed quotes at truncation)
  {
    pattern:
      /\b(api[_-]?key|gemini[_-]?api[_-]?key|private[_-]?key|github[_-]?private[_-]?key|webhook[_-]?secret|client[_-]?secret|access[_-]?token|secret|password|passwd|pwd|token|authorization|database[_-]?url|redis[_-]?url)\s*=\s*(?:"[^"]*(?:"|$)|'[^']*(?:'|$)|[^\s,;]+)/gi,
    replacement: `$1=${REDACTED_SECRET_PLACEHOLDER}`,
  },
];

export interface SanitizedErrorSummary {
  code: string;
  message: string;
  safe: boolean;
}

function safeReadProperty(target: unknown, key: string): unknown {
  if (target === null || typeof target !== 'object') {
    return undefined;
  }
  try {
    return (target as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

function normalizeForSecretInspection(raw: string): string {
  // Strip invisible zero-width and BIDI formatting characters and fold compatibility forms
  // (e.g. fullwidth obfuscated tokens) prior to structured secret detection.
  return raw.replace(UNICODE_INVISIBLE_OR_BIDI_REGEX, '').normalize('NFKC');
}

function hasResidualPemMarker(text: string, truncated: boolean): boolean {
  const withoutPlaceholder = text.split(REDACTED_PRIVATE_KEY_PLACEHOLDER).join('');
  if (/-----BEGIN\b|-----END\b/i.test(withoutPlaceholder)) {
    return true;
  }
  return (
    truncated && /-{3,5}(?:B(?:E(?:G(?:I(?:N)?)?)?)?|E(?:N(?:D)?)?)?$/i.test(withoutPlaceholder)
  );
}

interface RedactedTextOutcome {
  text: string;
  safe: boolean;
  truncated: boolean;
}

function sanitizeTextWithStructuredRedaction(
  rawInput: string,
  maxInputChars: number,
): RedactedTextOutcome {
  const truncated = rawInput.length > maxInputChars;
  // Never retain or forward uninspected overflow beyond the bounded input ceiling.
  const boundedRaw = truncated ? rawInput.slice(0, maxInputChars) : rawInput;
  const normalized = normalizeForSecretInspection(boundedRaw);

  const structured = redactStructuredSecretsSafely(normalized, {
    maxChunkChars: maxInputChars,
    maxPemBlockChars: Math.min(MAX_ERROR_PEM_SCAN_CHARS, maxInputChars),
  });

  if (!structured.safe) {
    return {
      text: SAFE_UNSAFE_FALLBACK_MESSAGE,
      safe: false,
      truncated,
    };
  }

  let working = structured.redactedText;
  for (const { pattern, replacement } of ADDITIONAL_ERROR_SECRET_PATTERNS) {
    // Guard URL-credential regex so long inputs without '://' never trigger backtracking.
    if (pattern.source.includes(':\\/\\/') && !working.includes('://')) {
      continue;
    }
    working = working.replace(pattern, replacement);
  }

  if (hasResidualPemMarker(working, truncated)) {
    return {
      text: SAFE_UNSAFE_FALLBACK_MESSAGE,
      safe: false,
      truncated,
    };
  }

  return {
    text: working,
    safe: true,
    truncated,
  };
}

function extractRawMessage(err: unknown): string {
  if (err instanceof Error) {
    const message = safeReadProperty(err, 'message');
    if (typeof message === 'string' && message.length > 0) {
      return message;
    }
    const name = safeReadProperty(err, 'name');
    return typeof name === 'string' && name.length > 0 ? name : 'Error';
  }
  if (typeof err === 'string') {
    return err;
  }
  if (err !== null && typeof err === 'object') {
    const message = safeReadProperty(err, 'message');
    if (typeof message === 'string' && message.length > 0) {
      return message;
    }
  }
  return 'Non-Error exception';
}

function extractErrorCode(err: unknown): string {
  const rawCode = err instanceof AppError ? err.code : safeReadProperty(err, 'code');

  if (typeof rawCode === 'string') {
    const cleaned = normalizeForSecretInspection(rawCode).trim();
    if (SAFE_ERROR_CODE_REGEX.test(cleaned)) {
      return cleaned;
    }
  }

  if (err instanceof Error) {
    const rawName = safeReadProperty(err, 'name');
    if (typeof rawName === 'string' && rawName.length > 0) {
      const cleaned = normalizeForSecretInspection(rawName)
        .toUpperCase()
        .replace(/[^A-Z0-9_]/g, '_')
        .slice(0, 64);
      if (cleaned.length > 0) {
        return cleaned;
      }
    }
  }

  return 'INTERNAL_ERROR';
}

function inspectNestedCausesForSafety(err: unknown): {
  safe: boolean;
  firstSanitizedCauseMessage: string | null;
} {
  const visited = new WeakSet<object>();
  if (err !== null && typeof err === 'object') {
    visited.add(err);
  }

  let current: unknown = safeReadProperty(err, 'cause');
  let depth = 0;
  let firstSanitizedCauseMessage: string | null = null;

  while (current !== undefined && current !== null && depth < MAX_CAUSE_DEPTH) {
    depth += 1;
    if (typeof current === 'object') {
      if (visited.has(current)) {
        break;
      }
      visited.add(current);
    }

    const rawCauseMessage = extractRawMessage(current);
    const causeResult = sanitizeTextWithStructuredRedaction(
      rawCauseMessage,
      MAX_ERROR_REDACTION_INPUT_CHARS,
    );
    if (!causeResult.safe) {
      return { safe: false, firstSanitizedCauseMessage: null };
    }

    if (firstSanitizedCauseMessage === null && causeResult.text.trim().length > 0) {
      const cleaned = stripPathsAndCollapse(causeResult.text);
      if (cleaned.length > 0) {
        firstSanitizedCauseMessage = cleaned;
      }
    }

    current = safeReadProperty(current, 'cause');
  }

  return { safe: true, firstSanitizedCauseMessage };
}

function stripPathsAndCollapse(text: string): string {
  // Strip stack-frame lines and absolute paths before collapsing newlines so redacted multiline
  // placeholders (such as `[REDACTED_PRIVATE_KEY]`) remain intact without leaking stack lines.
  const withoutFrames = text
    .split(/\r?\n/)
    .map((line) => line.replace(/^\s*at\s+.*$/g, '').replace(/\s+\bat\s+[^\r\n]+/g, ''))
    .filter((line) => line.trim().length > 0)
    .join(' ');

  return withoutFrames
    .replace(
      /(?:[A-Za-z]:\\|\/(?:Users|home|app|var|etc|opt|srv|tmp)\/)[^\s:)]+/g,
      '[REDACTED_PATH]',
    )
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Redacts credentials, API keys, cloud tokens, multiline/comment-framed/split PEM blocks,
 * invisible/BIDI obfuscation, and stack/path fragments via `redactStructuredSecretsSafely()`
 * before persisting error strings, logging, or surfacing failure summaries.
 *
 * Fails closed: if structured redaction reports `safe: false` on the error or any nested
 * `cause` (within bounded depth), discards unverified content and returns a generic message
 * while preserving the error `code` needed for safe retry classification.
 */
export function sanitizeErrorForPersistence(
  err: unknown,
  maxLength = DEFAULT_MAX_PERSISTED_ERROR_LENGTH,
): SanitizedErrorSummary {
  const code = extractErrorCode(err);
  const rawMessage = extractRawMessage(err);
  const primary = sanitizeTextWithStructuredRedaction(rawMessage, MAX_ERROR_REDACTION_INPUT_CHARS);
  const causeCheck = inspectNestedCausesForSafety(err);

  if (!primary.safe || !causeCheck.safe) {
    return {
      code,
      message: SAFE_UNSAFE_FALLBACK_MESSAGE,
      safe: false,
    };
  }

  let cleaned = stripPathsAndCollapse(primary.text);
  if (cleaned.length === 0) {
    cleaned = causeCheck.firstSanitizedCauseMessage ?? 'Unexpected error';
  }
  if (primary.truncated && !cleaned.endsWith('[truncated]')) {
    cleaned = `${cleaned} [truncated]`;
  }

  const boundedLength = Math.max(1, Math.trunc(maxLength));
  const message =
    cleaned.length > boundedLength
      ? `${cleaned.slice(0, Math.max(1, boundedLength - 3))}...`
      : cleaned;

  return { code, message, safe: true };
}

export interface HttpErrorPayload {
  error: {
    code: string;
    message: string;
    requestId?: string;
  };
}

/**
 * Formats an HTTP error payload that never leaks stack traces, secret strings,
 * or internal infrastructure details in production.
 */
export function buildHttpErrorPayload(
  err: unknown,
  isProduction: boolean,
  requestId?: string,
): { statusCode: number; body: HttpErrorPayload } {
  const statusCode = err instanceof AppError ? err.statusCode : 500;
  const sanitized = sanitizeErrorForPersistence(err, 300);

  let message: string;
  if (!sanitized.safe) {
    message =
      statusCode >= 500 && isProduction ? 'Internal server error' : SAFE_UNSAFE_FALLBACK_MESSAGE;
  } else if (err instanceof AppError && (err.exposeMessage || !isProduction)) {
    message = sanitized.message;
  } else if (!isProduction && statusCode < 500) {
    message = sanitized.message;
  } else if (statusCode >= 500) {
    message = isProduction ? 'Internal server error' : sanitized.message;
  } else {
    message = 'Request failed';
  }

  const body: HttpErrorPayload = {
    error: {
      code: sanitized.code,
      message,
      ...(requestId ? { requestId } : {}),
    },
  };

  return { statusCode, body };
}

/**
 * Sanitizes Error stack traces using structured secret redaction across ALL frames.
 * Returns `undefined` when structured redaction fails closed so unverified tails never leak.
 */
export function buildSanitizedStack(err: unknown, sanitizedMessage: string): string | undefined {
  if (!(err instanceof Error)) {
    return undefined;
  }
  const rawStack = safeReadProperty(err, 'stack');
  if (typeof rawStack !== 'string' || rawStack.length === 0) {
    return undefined;
  }

  const rawName = safeReadProperty(err, 'name');
  const safeName =
    typeof rawName === 'string' && SAFE_ERROR_CODE_REGEX.test(rawName.trim())
      ? rawName.trim()
      : 'Error';

  const frameText = rawStack
    .split(/\r?\n/)
    .slice(1, 1 + MAX_STACK_FRAMES)
    .join('\n');
  if (frameText.length === 0) {
    return `${safeName}: ${sanitizedMessage}`;
  }

  const redactedFrames = sanitizeTextWithStructuredRedaction(frameText, MAX_STACK_SCAN_CHARS);
  if (!redactedFrames.safe) {
    return undefined;
  }

  return `${safeName}: ${sanitizedMessage}\n${redactedFrames.text}`;
}
