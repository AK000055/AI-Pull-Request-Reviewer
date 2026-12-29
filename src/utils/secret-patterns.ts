import ts from 'typescript';

export const REDACTED_SECRET_PLACEHOLDER = '[REDACTED_SECRET]';
export const REDACTED_PRIVATE_KEY_PLACEHOLDER = '[REDACTED_PRIVATE_KEY]';

export const DEFAULT_MAX_REDACTION_INPUT_CHARS = 512_000;
export const DEFAULT_MAX_PEM_BLOCK_SCAN_CHARS = 262_144;

export interface CredentialRecognizer {
  kind: string;
  pattern: RegExp;
}

export interface RedactStructuredSecretsOptions {
  secretValuesToRedact?: ReadonlyArray<string>;
  maxChunkChars?: number;
  maxPemBlockChars?: number;
}

export interface RedactStructuredSecretsResult {
  redactedText: string;
  safe: boolean;
  redactionCount: number;
  unsafeReason?: string;
}

/**
 * Canonical Tier-1 SEC001 structured credential recognizers shared across
 * deterministic static analysis and outbound AI payload redaction.
 */
export const SEC001_CREDENTIAL_RECOGNIZERS: ReadonlyArray<CredentialRecognizer> = [
  { kind: 'github_fine_grained_pat', pattern: /\bgithub_pat_[A-Za-z0-9_]{16,}\b/g },
  { kind: 'github_token', pattern: /\bgh[pousr]_[A-Za-z0-9_]{16,}\b/g },
  {
    kind: 'aws_access_key',
    pattern: /\b(?:A3T[A-Z0-9]|AKIA|AGPA|AIDA|AROA|AIPA|ANPA|ANVA|ASIA)[0-9A-Z]{16}\b/g,
  },
  {
    kind: 'pem_private_key',
    pattern: /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/g,
  },
  { kind: 'stripe_live_key', pattern: /\b(?:sk|rk)_live_[0-9A-Za-z]{16,}\b/g },
  { kind: 'google_api_key', pattern: /\bAIza[0-9A-Za-z_-]{20,}\b/g },
];

const PEM_BEGIN_HEADER_SOURCE = '-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----';
const PEM_END_FOOTER_SOURCE = '-----END (?:[A-Z0-9]+ )*PRIVATE KEY-----';

const SUPPLEMENTAL_AUTH_PATTERNS: ReadonlyArray<{ pattern: RegExp; replacement: string }> = [
  {
    pattern: /\b([a-zA-Z][a-zA-Z0-9+.-]{0,24}:\/\/)([^/\s@]+)@/g,
    replacement: `$1${REDACTED_SECRET_PLACEHOLDER}@`,
  },
  {
    pattern: /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/-]{8,}=*/gi,
    replacement: `$1 ${REDACTED_SECRET_PLACEHOLDER}`,
  },
];

function cloneGlobalPattern(pattern: RegExp): RegExp {
  const flags = pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`;
  return new RegExp(pattern.source, flags);
}

function stripTrailingCommentClose(line: string): { text: string; hadClosingComment: boolean } {
  const closingMatch = /\s*\*\/\s*$/.exec(line);
  if (!closingMatch) {
    return { text: line, hadClosingComment: false };
  }
  return {
    text: line.slice(0, closingMatch.index),
    hadClosingComment: true,
  };
}

/**
 * Strips unified diff markers (`+`/`-`/` `), JSDoc (`*`, `/*`, `*\/`), `//`, `#`, and
 * Markdown blockquote (`>`) prefixes conservatively to inspect underlying PEM body lines.
 */
function stripPemLineFraming(rawLine: string): {
  inner: string;
  trimmedLine: string;
  isBlank: boolean;
  isCommentCloseOnly: boolean;
  hasCommentOrDiffFraming: boolean;
  endsWithSemicolon: boolean;
} {
  let working = rawLine.replace(/\r$/, '');
  let hasCommentOrDiffFraming = false;

  // Peel at most one leading unified-diff marker (`+` or `-`) without eating `--` / `++` headers.
  if (
    (working.startsWith('+') || working.startsWith('-')) &&
    !working.startsWith('---') &&
    !working.startsWith('+++')
  ) {
    working = working.slice(1);
    hasCommentOrDiffFraming = true;
  }

  let closedBlockComment = false;
  // Iteratively peel nested comment / blockquote prefixes (e.g. `> * `, `// `, `# `, `* `).
  for (let depth = 0; depth < 6; depth += 1) {
    working = working.trimStart();
    if (working.startsWith('*/')) {
      working = working.slice(2);
      closedBlockComment = true;
      hasCommentOrDiffFraming = true;
      continue;
    }
    if (working.startsWith('/*')) {
      working = working.slice(2);
      hasCommentOrDiffFraming = true;
      continue;
    }
    const slashCommentMatch = /^\/{2,}/.exec(working);
    if (slashCommentMatch) {
      working = working.slice(slashCommentMatch[0].length);
      hasCommentOrDiffFraming = true;
      continue;
    }
    if (working.startsWith('>')) {
      working = working.slice(1);
      hasCommentOrDiffFraming = true;
      continue;
    }
    if (working.startsWith('#')) {
      working = working.slice(1);
      hasCommentOrDiffFraming = true;
      continue;
    }
    if (working.startsWith('*') && !working.startsWith('*/')) {
      working = working.slice(1);
      hasCommentOrDiffFraming = true;
      continue;
    }
    break;
  }

  const withoutTrailingClose = stripTrailingCommentClose(working.trimStart());
  if (withoutTrailingClose.hadClosingComment) {
    closedBlockComment = true;
  }

  const trimmed = withoutTrailingClose.text.trim();
  const endsWithSemicolon = trimmed.endsWith(';');
  if (trimmed.length === 0) {
    return {
      inner: '',
      trimmedLine: '',
      isBlank: true,
      isCommentCloseOnly: closedBlockComment,
      hasCommentOrDiffFraming,
      endsWithSemicolon: false,
    };
  }

  // Strip common single-line string literal / concatenation framing around key chunks.
  const unwrapped = trimmed
    .replace(/^['"`]+\s*/, '')
    .replace(/\s*(?:\\r)?(?:\\n)?['"`]+\s*(?:\+|;|,)?\s*$/, '');

  return {
    inner: unwrapped,
    trimmedLine: trimmed,
    isBlank: unwrapped.length === 0,
    isCommentCloseOnly: false,
    hasCommentOrDiffFraming,
    endsWithSemicolon,
  };
}

const BENIGN_UPPERCASE_COMMENT_WORDS = new Set([
  'API',
  'CAUTION',
  'FIXME',
  'HACK',
  'HTML',
  'HTTP',
  'IMPORTANT',
  'INFO',
  'JSON',
  'NOTE',
  'README',
  'TODO',
  'WARN',
  'WARNING',
  'YAML',
]);

const JS_CODE_LINE_PREFIX_RE =
  /^(?:export|import|const|let|var|function|async|class|interface|type|enum|return|throw|if|else|for|while|switch|try|catch|finally|console\.)(?:\s|\(|;)/;
const MAX_SAFE_CODE_BOUNDARY_LINE_CHARS = 4_096;

function isPemMetadataHeaderInner(inner: string): boolean {
  // PEM headers like `Proc-Type: 4,ENCRYPTED` or `DEK-Info: AES-128-CBC,...`
  return /^(?:Proc-Type|DEK-Info|Version|Comment)\s*:/i.test(inner);
}

function isShortUnpaddedPemFragment(inner: string): boolean {
  if (!/^[A-Za-z0-9+/]{2,11}$/.test(inner)) {
    return false;
  }
  // Never treat bare lowercase POSIX route segments like `/notes` as a clean Base64 tail;
  // let ambiguous slash-prefixed lines reach fail-closed continuation inspection.
  if (/^\/[a-z]{3,}$/.test(inner)) {
    return false;
  }
  // Do NOT exempt documentation headings (e.g., `Overview`, `Summary`, `Note`) or JS keywords:
  // any 2–11 char Base64-compatible line inside an active PEM block must be treated as key material.
  return true;
}

function isBase64PayloadInner(inner: string): boolean {
  if (/^[A-Za-z0-9+/]{12,}={0,2}$/.test(inner) || /^[A-Za-z0-9+/]{2,64}={1,2}$/.test(inner)) {
    return true;
  }
  return isShortUnpaddedPemFragment(inner);
}

function isBase64BodyLine(line: string): boolean {
  const { inner, isBlank, hasCommentOrDiffFraming } = stripPemLineFraming(line);
  if (isBlank || inner.length === 0) {
    return false;
  }
  if (isPemMetadataHeaderInner(inner)) {
    return true;
  }
  if (!hasCommentOrDiffFraming && inner.endsWith(';')) {
    return false;
  }
  // Recognize long/padded Base64 lines AND plausible 2–11 char short unpadded first/trailing fragments.
  return isBase64PayloadInner(inner);
}

function hasSuspiciousPemContinuation(
  inner: string,
  sawBodyLine = false,
  hasCommentOrDiffFraming = false,
  endsWithSemicolon = false,
  trimmedLine = inner,
): boolean {
  if (inner.length === 0) {
    return false;
  }

  // Unspaced single-token continuation inspection
  if (!/\s/.test(inner)) {
    if (/^[\]})`'";.,]+$/.test(inner)) {
      return false;
    }
    if (
      !hasCommentOrDiffFraming &&
      endsWithSemicolon &&
      /^(?:debugger|continue|break|return|true|false|null)[;,]?$/.test(inner)
    ) {
      return false;
    }
    if (hasCommentOrDiffFraming) {
      const unquoted = inner.replace(/^['"`]+|['"`]+[,;]?$/g, '');
      if (unquoted.length >= 2 && unquoted !== inner && /^[A-Za-z0-9+/=]{2,}$/.test(unquoted)) {
        return true;
      }
    }
    if (inner.length >= 16 || /[+/=0-9@#$%^&*]/.test(inner)) {
      return true;
    }
    if (/^[A-Za-z0-9+/=]+[,;:?]?$/.test(inner)) {
      return true;
    }
    return false;
  }

  // Spaced continuation lines inside an active PEM block (`HEADER_SEEN` or `BODY_ACTIVE`) must
  // fail closed if any token resembles encoded key material while preserving genuine JS declarations
  // outside framing or natural multi-word prose.
  const isUnframedJsStatement = isUnframedSafeCodeBoundary({
    inner,
    trimmedLine,
    hasCommentOrDiffFraming,
    endsWithSemicolon,
  });
  if (isUnframedJsStatement && looksLikeBase64MaterialAfterProse(trimmedLine)) {
    return true;
  }
  const tokens = inner.split(/\s+/);
  for (const token of tokens) {
    if (!isUnframedJsStatement) {
      const assignmentMatch = /^([A-Za-z0-9_]+)[:=]([A-Za-z0-9+/]+={0,2})[,;]?$/.exec(token);
      if (assignmentMatch) {
        const rhs = assignmentMatch[2] ?? '';
        if (
          rhs.length >= 4 &&
          (/[0-9+/=]/.test(rhs) || /^[A-Z]{4,11}$/.test(rhs) || rhs.length >= 12)
        ) {
          return true;
        }
      }
    }

    const cleaned = token.replace(/^['"`([{:,]+|['"`)\]}.,;]+$/g, '');
    const isBase64Charset = /^[A-Za-z0-9+/]+={0,2}$/.test(cleaned);
    if (!isBase64Charset) {
      continue;
    }
    const hasDigitOrSymbol = /[0-9+/=]/.test(cleaned);
    const hasMixedCase = /[A-Z]/.test(cleaned) && /[a-z]/.test(cleaned);

    if (cleaned.length >= 12) {
      const isIdentifierInJsStatement =
        isUnframedJsStatement && /^[A-Za-z_$][A-Za-z0-9_$]{0,19}$/.test(cleaned);
      if (
        !isIdentifierInJsStatement &&
        (hasDigitOrSymbol || (cleaned.length >= 20 && hasMixedCase))
      ) {
        return true;
      }
      continue;
    }

    if (isUnframedJsStatement) {
      continue;
    }

    if (cleaned.length < 4) {
      if (
        cleaned.length >= 2 &&
        hasDigitOrSymbol &&
        /[A-Za-z+/=]/.test(cleaned) &&
        (sawBodyLine || hasCommentOrDiffFraming)
      ) {
        return true;
      }
      continue;
    }

    if (BENIGN_UPPERCASE_COMMENT_WORDS.has(cleaned.toUpperCase())) {
      continue;
    }

    if (hasDigitOrSymbol || /^[A-Z]{4,11}$/.test(cleaned)) {
      return true;
    }
    if (
      sawBodyLine &&
      hasMixedCase &&
      !/^[A-Z][a-z]+$/.test(cleaned) &&
      !/^[a-z][A-Za-z]*$/.test(cleaned)
    ) {
      return true;
    }
  }

  return false;
}

function isCleanTrailingDelimiterSlice(slice: string): boolean {
  const trimmed = slice.trim();
  if (trimmed.length === 0) {
    return true;
  }
  return /^(?:['"`]+\s*(?:;|,|\))*\s*|;|,|\)|\*\/)+$/.test(trimmed);
}

function findSameLinePayloadEnd(tail: string): {
  kind: 'none' | 'redacted' | 'unsafe';
  relativeEnd: number;
} {
  // Handle immediate Base64 or PEM metadata glued on the same physical line after `-----BEGIN ...-----`.
  let pos = 0;
  while (pos < tail.length && (tail[pos] === ' ' || tail[pos] === '\t' || tail[pos] === '\r')) {
    pos += 1;
  }

  if (pos >= tail.length) {
    return { kind: 'none', relativeEnd: 0 };
  }

  const remaining = tail.slice(pos);
  if (isCleanTrailingDelimiterSlice(remaining)) {
    return { kind: 'none', relativeEnd: 0 };
  }

  // Match contiguous same-line Base64 body chunks separated by optional spaces or PEM header metadata.
  const base64Match =
    /^(?:(?:Proc-Type|DEK-Info|Version|Comment)\s*:[^\r\n"'`;)]*|[A-Za-z0-9+/]{8,}={0,2}(?:\s+[A-Za-z0-9+/]{8,}={0,2})*)/.exec(
      remaining,
    );
  if (base64Match) {
    const consumedRel = pos + base64Match[0].length;
    const leftover = tail.slice(consumedRel);
    if (isCleanTrailingDelimiterSlice(leftover)) {
      return { kind: 'redacted', relativeEnd: consumedRel };
    }
    return { kind: 'unsafe', relativeEnd: consumedRel };
  }

  // Recognized PEM header followed immediately on the same line by sensitive-looking unclassified text.
  return { kind: 'unsafe', relativeEnd: 0 };
}

function scanEscapedInlinePemEnd(
  text: string,
  headerEnd: number,
  scanLimit: number,
  maxPemBlockChars: number,
  headerStart: number,
): { consumedEnd: number; unsafe: boolean; unsafeReason?: string } {
  const lineBreak = text.indexOf('\n', headerEnd);
  const physicalLineEnd = lineBreak === -1 ? text.length : lineBreak;
  const effectiveLineLimit = Math.min(physicalLineEnd, scanLimit);

  let cursor = headerEnd;
  let sawBase64 = false;

  while (cursor < effectiveLineLimit) {
    // Check if an unescaped quote or closing comment terminates the inline literal cleanly.
    const ch = text[cursor] ?? '';
    if (ch === '"' || ch === "'" || ch === '`') {
      return { consumedEnd: cursor, unsafe: false };
    }
    if (text.startsWith('*/', cursor)) {
      return { consumedEnd: cursor, unsafe: false };
    }

    if (text.startsWith('\\r\\n', cursor)) {
      cursor += 4;
      continue;
    }
    if (text.startsWith('\\n', cursor) || text.startsWith('\\r', cursor)) {
      cursor += 2;
      continue;
    }

    // Consume a single Base64/PEM-metadata token up to next delimiter or newline.
    let nextDelim = effectiveLineLimit;
    for (let pos = cursor; pos < effectiveLineLimit; pos += 1) {
      const c = text[pos] ?? '';
      if (c === '"' || c === "'" || c === '`' || c === '\\' || text.startsWith('*/', pos)) {
        nextDelim = pos;
        break;
      }
    }

    const segment = text.slice(cursor, nextDelim);
    const { inner, isBlank } = stripPemLineFraming(segment);
    if (isBlank) {
      cursor = nextDelim;
      continue;
    }

    if (isBase64PayloadInner(inner) || isPemMetadataHeaderInner(inner)) {
      sawBase64 = true;
      cursor = nextDelim;
      continue;
    }

    // Fail closed if non-key unclassified payload follows an active escaped inline PEM block.
    return {
      consumedEnd: sawBase64 ? cursor : headerEnd,
      unsafe: true,
      unsafeReason: 'PEM_CONTINUATION_UNCLASSIFIED',
    };
  }

  // Reached bound mid-string before physical line end -> bound exceeded fail-closed.
  if (effectiveLineLimit < physicalLineEnd && scanLimit - headerStart >= maxPemBlockChars) {
    return {
      consumedEnd: effectiveLineLimit,
      unsafe: true,
      unsafeReason: 'PEM_BLOCK_EXCEEDS_REDACTION_BOUND',
    };
  }

  return { consumedEnd: sawBase64 ? effectiveLineLimit : headerEnd, unsafe: false };
}

const MAX_PROSE_LOOKAHEAD_LINES = 6;

type PemLookaheadOutcome =
  | { kind: 'sensitive_continuation_found' }
  | { kind: 'safe_boundary_established' }
  | { kind: 'lookahead_exhausted' };

function isUnframedSafeCodeBoundary(framed: {
  inner: string;
  trimmedLine?: string;
  hasCommentOrDiffFraming: boolean;
  endsWithSemicolon: boolean;
}): boolean {
  const candidateCode = framed.trimmedLine ?? framed.inner;
  if (framed.hasCommentOrDiffFraming || framed.inner.length === 0 || candidateCode.length === 0) {
    return false;
  }

  const looksLikeStatement =
    JS_CODE_LINE_PREFIX_RE.test(candidateCode) ||
    (framed.endsWithSemicolon &&
      /^(?:debugger|continue|break|return|true|false|null)[;,]?$/.test(candidateCode));
  const hasExplicitStatementTerminator =
    framed.endsWithSemicolon || candidateCode.trimEnd().endsWith('}');
  if (
    !looksLikeStatement ||
    !hasExplicitStatementTerminator ||
    candidateCode.length > MAX_SAFE_CODE_BOUNDARY_LINE_CHARS
  ) {
    return false;
  }

  // A keyword prefix is not evidence of a statement boundary: e.g. `const key =` is an
  // incomplete declaration and the next line may still be PEM material. Parse the bounded
  // line as TypeScript syntax (without resolving or executing anything) and accept it only
  // when it is one complete statement with no parser diagnostics.
  const sourceFile = ts.createSourceFile(
    '__pem_boundary__.ts',
    candidateCode,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  // `parseDiagnostics` is populated by createSourceFile at runtime but is not exposed on the
  // public SourceFile declaration in every supported TypeScript minor version.
  const parseDiagnostics = (
    sourceFile as ts.SourceFile & { readonly parseDiagnostics?: ReadonlyArray<ts.Diagnostic> }
  ).parseDiagnostics;

  return (
    parseDiagnostics?.length === 0 &&
    sourceFile.statements.length === 1 &&
    sourceFile.statements[0]?.end === candidateCode.length
  );
}

function looksLikeBase64MaterialAfterProse(rawLine: string): boolean {
  const { inner, isBlank } = stripPemLineFraming(rawLine);
  if (isBlank || inner.length === 0) {
    return false;
  }
  if (isPemMetadataHeaderInner(inner)) {
    return true;
  }
  if (new RegExp(PEM_END_FOOTER_SOURCE).test(rawLine)) {
    return true;
  }
  // Treat any single-token Base64-compatible line (including 2–11 char unpadded fragments)
  // after prose inside an unterminated PEM block as sensitive continuation material.
  if (!/\s/.test(inner) && isBase64PayloadInner(inner)) {
    return true;
  }
  const assignmentValue = /(?:=|:)\s*['"`]?([A-Za-z0-9+/]{12,}={0,2})['"`]?(?=[,;}\s]|$)/.exec(
    inner,
  );
  if (assignmentValue && /[0-9+/=]/.test(assignmentValue[1] ?? '')) {
    return true;
  }
  const quotedValue = /['"`]([A-Za-z0-9+/]{12,}={0,2})['"`]/g;
  for (const match of inner.matchAll(quotedValue)) {
    const value = match[1] ?? '';
    if (
      /[0-9+/=]/.test(value) ||
      (value.length >= 20 && /[A-Z]/.test(value) && /[a-z]/.test(value))
    ) {
      return true;
    }
  }
  // A code-looking line can itself carry a PEM fragment inside an assignment or string literal.
  // Do not let the statement-boundary path hide long encoded tokens embedded in otherwise valid code.
  for (const token of inner.split(/\s+/)) {
    const cleaned = token.replace(/^['"`([{:,]+|['"`)\]},;]+$/g, '');
    if (
      cleaned.length >= 20 &&
      /^[A-Za-z0-9+/]+={0,2}$/.test(cleaned) &&
      /[0-9+/=]/.test(cleaned)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Bounded prose lookahead for unterminated PEM blocks that distinguishes three outcomes:
 * - `sensitive_continuation_found`: Base64 payload, PEM metadata, or `-----END` footer detected.
 * - `safe_boundary_established`: explicit block-comment close, next PEM header, or a complete
 *   unframed JS/TS statement followed by a bounded continuation scan that reaches EOF safely.
 * - `lookahead_exhausted`: lookahead limit, scan bound, or EOF reached without establishing a
 *   safe termination boundary — callers MUST fail closed rather than assume safe termination.
 */
function inspectPemContinuationLookahead(
  text: string,
  startCursor: number,
  scanLimit: number,
  nextBeginRegex: RegExp,
  initialCompleteCodeBoundary = false,
): PemLookaheadOutcome {
  let lookCursor = startCursor;
  let sawCompleteCodeBoundary = initialCompleteCodeBoundary;

  for (let seen = 0; seen < MAX_PROSE_LOOKAHEAD_LINES && lookCursor < scanLimit; seen += 1) {
    const nlIdx = text.indexOf('\n', lookCursor);
    const lineEnd = nlIdx === -1 ? text.length : nlIdx;
    if (lineEnd > scanLimit) {
      return looksLikeBase64MaterialAfterProse(text.slice(lookCursor, scanLimit))
        ? { kind: 'sensitive_continuation_found' }
        : { kind: 'lookahead_exhausted' };
    }
    const lineText = text.slice(lookCursor, lineEnd).replace(/\r$/, '');
    if (nextBeginRegex.test(lineText)) {
      return { kind: 'safe_boundary_established' };
    }
    const framed = stripPemLineFraming(lineText);
    if (framed.isCommentCloseOnly) {
      return { kind: 'safe_boundary_established' };
    }
    if (framed.isBlank) {
      // Blank lines are NOT safe termination boundaries — keep scanning within the bound.
      lookCursor = nlIdx === -1 ? text.length : nlIdx + 1;
      continue;
    }
    if (looksLikeBase64MaterialAfterProse(lineText)) {
      return { kind: 'sensitive_continuation_found' };
    }
    if (isUnframedSafeCodeBoundary(framed)) {
      // A complete statement is evidence of code, not proof that no PEM material follows it.
      // Continue through the bounded window and reject if encoded content appears later.
      sawCompleteCodeBoundary = true;
      lookCursor = nlIdx === -1 ? text.length : nlIdx + 1;
      continue;
    }
    lookCursor = nlIdx === -1 ? text.length : nlIdx + 1;
  }

  if (sawCompleteCodeBoundary && scanLimit === text.length && lookCursor >= text.length) {
    return { kind: 'safe_boundary_established' };
  }
  return { kind: 'lookahead_exhausted' };
}

function scanUnterminatedMultilinePem(
  text: string,
  headerStart: number,
  headerEnd: number,
  scanLimit: number,
  maxPemBlockChars: number,
): { consumedEnd: number; unsafe: boolean; unsafeReason?: string } {
  const firstRawNewline = text.indexOf('\n', headerEnd);
  const headerPhysicalLineEnd = firstRawNewline === -1 ? text.length : firstRawNewline;
  const sameLineTail = text.slice(headerEnd, Math.min(headerPhysicalLineEnd, scanLimit));

  if (/(?:\\r)?\\n/.test(sameLineTail)) {
    return scanEscapedInlinePemEnd(text, headerEnd, scanLimit, maxPemBlockChars, headerStart);
  }

  // Check for malformed / contiguous key material directly on the header line itself.
  const sameLineCheck = findSameLinePayloadEnd(sameLineTail);
  if (sameLineCheck.kind === 'unsafe') {
    return {
      consumedEnd: headerEnd + sameLineCheck.relativeEnd,
      unsafe: true,
      unsafeReason: 'PEM_CONTINUATION_UNCLASSIFIED',
    };
  }

  const initialConsumedEnd =
    sameLineCheck.kind === 'redacted' ? headerEnd + sameLineCheck.relativeEnd : headerEnd;

  if (firstRawNewline === -1 || firstRawNewline >= scanLimit) {
    if (scanLimit < text.length && scanLimit - headerStart >= maxPemBlockChars) {
      return {
        consumedEnd: scanLimit,
        unsafe: true,
        unsafeReason: 'PEM_BLOCK_EXCEEDS_REDACTION_BOUND',
      };
    }
    return { consumedEnd: initialConsumedEnd, unsafe: false };
  }

  let cursor = firstRawNewline + 1;
  let lastKeyEnd = initialConsumedEnd;
  let sawContinuation = sameLineCheck.kind === 'redacted';
  let sawBase64BodyLine =
    sameLineCheck.kind === 'redacted' &&
    !isPemMetadataHeaderInner(text.slice(headerEnd, initialConsumedEnd).trim());
  let consecutiveBlankLines = 0;
  const nextBeginRegex = new RegExp(PEM_BEGIN_HEADER_SOURCE);

  while (cursor < scanLimit) {
    const nlIdx = text.indexOf('\n', cursor);
    const lineEnd = nlIdx === -1 ? text.length : nlIdx;
    if (lineEnd > scanLimit) {
      const sliceToLimit = text.slice(cursor, scanLimit);
      const framingSlice = stripPemLineFraming(sliceToLimit);
      if (
        sawContinuation ||
        isBase64BodyLine(sliceToLimit) ||
        (!framingSlice.isBlank && scanLimit - headerStart >= maxPemBlockChars)
      ) {
        return {
          consumedEnd: scanLimit,
          unsafe: true,
          unsafeReason: 'PEM_BLOCK_EXCEEDS_REDACTION_BOUND',
        };
      }
      break;
    }

    const rawLine = text.slice(cursor, lineEnd);
    const strippedRaw = rawLine.replace(/\r$/, '');

    // Never merge a subsequent PEM block into an unterminated predecessor.
    if (nextBeginRegex.test(strippedRaw)) {
      break;
    }

    const framed = stripPemLineFraming(strippedRaw);
    if (framed.isCommentCloseOnly) {
      // Explicit comment termination (`*/`): do not consume subsequent docs or code.
      break;
    }

    if (framed.isBlank) {
      consecutiveBlankLines += 1;
      if (consecutiveBlankLines > 1) {
        // Multiple blank lines alone are NOT proof that an unterminated PEM block ended.
        const nextAfterBlank = nlIdx === -1 ? text.length : nlIdx + 1;
        const blankLookahead = inspectPemContinuationLookahead(
          text,
          nextAfterBlank,
          scanLimit,
          nextBeginRegex,
        );
        if (blankLookahead.kind !== 'safe_boundary_established') {
          return {
            consumedEnd: lastKeyEnd,
            unsafe: true,
            unsafeReason:
              blankLookahead.kind === 'lookahead_exhausted' && scanLimit < text.length
                ? 'PEM_BLOCK_EXCEEDS_REDACTION_BOUND'
                : 'PEM_CONTINUATION_UNCLASSIFIED',
          };
        }
        break;
      }
      cursor = nlIdx === -1 ? text.length : nlIdx + 1;
      continue;
    }

    if (isBase64BodyLine(strippedRaw)) {
      consecutiveBlankLines = 0;
      sawContinuation = true;
      if (!isPemMetadataHeaderInner(framed.inner)) {
        sawBase64BodyLine = true;
      }
      const closingQuoteIdx = strippedRaw.search(/['"`]\s*(?:;|$)/);
      const commentCloseMatch = /\s*\*\/\s*$/.exec(strippedRaw);
      if (closingQuoteIdx > 0 && !framed.hasCommentOrDiffFraming) {
        lastKeyEnd = cursor + closingQuoteIdx;
        break;
      }
      if (commentCloseMatch && commentCloseMatch.index > 0) {
        lastKeyEnd = cursor + commentCloseMatch.index;
        break;
      }
      lastKeyEnd = lineEnd;
      cursor = nlIdx === -1 ? text.length : nlIdx + 1;
      continue;
    }

    // Fail closed if immediately following a recognized header there is suspicious or
    // unclassified key-like continuation content (with or without internal whitespace).
    if (
      hasSuspiciousPemContinuation(
        framed.inner,
        sawBase64BodyLine,
        framed.hasCommentOrDiffFraming,
        framed.endsWithSemicolon,
        framed.trimmedLine,
      )
    ) {
      return {
        consumedEnd: lastKeyEnd,
        unsafe: true,
        unsafeReason: 'PEM_CONTINUATION_UNCLASSIFIED',
      };
    }

    // Only accept termination if this line itself is an unambiguous unframed JS/TS boundary, OR
    // bounded lookahead explicitly establishes a safe termination boundary. Exhaustion of the
    // lookahead window (or reaching EOF without a safe boundary) MUST fail closed.
    const nextLineCursor = nlIdx === -1 ? text.length : nlIdx + 1;
    const currentLineIsCodeBoundary = isUnframedSafeCodeBoundary(framed);
    const lookahead = inspectPemContinuationLookahead(
      text,
      nextLineCursor,
      scanLimit,
      nextBeginRegex,
      currentLineIsCodeBoundary,
    );
    if (lookahead.kind !== 'safe_boundary_established') {
      return {
        consumedEnd: lastKeyEnd,
        unsafe: true,
        unsafeReason:
          lookahead.kind === 'lookahead_exhausted' && scanLimit < text.length
            ? 'PEM_BLOCK_EXCEEDS_REDACTION_BOUND'
            : 'PEM_CONTINUATION_UNCLASSIFIED',
      };
    }

    // Safe termination boundary established; stop unterminated continuation without consuming it.
    break;
  }

  if (
    cursor >= scanLimit &&
    scanLimit < text.length &&
    (sawContinuation || lastKeyEnd >= scanLimit - 8)
  ) {
    return {
      consumedEnd: lastKeyEnd,
      unsafe: true,
      unsafeReason: 'PEM_BLOCK_EXCEEDS_REDACTION_BOUND',
    };
  }

  return { consumedEnd: lastKeyEnd, unsafe: false };
}

function redactPemBlocksWholeBuffer(
  text: string,
  maxPemBlockChars: number,
): {
  segments: Array<{ kind: 'text' | 'redacted_pem'; value: string }>;
  safe: boolean;
  pemCount: number;
  unsafeReason?: string;
} {
  const beginRegex = new RegExp(PEM_BEGIN_HEADER_SOURCE, 'g');
  const segments: Array<{ kind: 'text' | 'redacted_pem'; value: string }> = [];
  let cursor = 0;
  let pemCount = 0;

  while (cursor < text.length) {
    beginRegex.lastIndex = cursor;
    const beginMatch = beginRegex.exec(text);
    if (!beginMatch) {
      segments.push({ kind: 'text', value: text.slice(cursor) });
      break;
    }

    const headerStart = beginMatch.index;
    const headerEnd = headerStart + beginMatch[0].length;
    if (headerStart > cursor) {
      segments.push({ kind: 'text', value: text.slice(cursor, headerStart) });
    }

    const scanLimit = Math.min(text.length, headerStart + maxPemBlockChars);
    const windowSlice = text.slice(headerEnd, scanLimit);

    const nextBeginInWindow = new RegExp(PEM_BEGIN_HEADER_SOURCE).exec(windowSlice);
    const nextEndInWindow = new RegExp(PEM_END_FOOTER_SOURCE).exec(windowSlice);

    const hasTerminatedPem =
      nextEndInWindow !== null &&
      (nextBeginInWindow === null || nextEndInWindow.index < nextBeginInWindow.index);

    if (hasTerminatedPem) {
      const footerEnd = headerEnd + nextEndInWindow.index + nextEndInWindow[0].length;
      segments.push({ kind: 'redacted_pem', value: REDACTED_PRIVATE_KEY_PLACEHOLDER });
      pemCount += 1;
      cursor = footerEnd;
      continue;
    }

    // No valid END footer within window: inspect unterminated block or bound exhaustion safely.
    const unterminated = scanUnterminatedMultilinePem(
      text,
      headerStart,
      headerEnd,
      scanLimit,
      maxPemBlockChars,
    );

    if (unterminated.unsafe) {
      segments.push({ kind: 'redacted_pem', value: REDACTED_PRIVATE_KEY_PLACEHOLDER });
      return {
        segments,
        safe: false,
        pemCount: pemCount + 1,
        unsafeReason: unterminated.unsafeReason ?? 'PEM_BLOCK_EXCEEDS_REDACTION_BOUND',
      };
    }

    segments.push({ kind: 'redacted_pem', value: REDACTED_PRIVATE_KEY_PLACEHOLDER });
    pemCount += 1;
    cursor = Math.max(headerEnd, unterminated.consumedEnd);
  }

  return { segments, safe: true, pemCount };
}

function applyNonPemPatternsToSingleChunk(chunk: string): string {
  let updated = chunk;

  for (const recognizer of SEC001_CREDENTIAL_RECOGNIZERS) {
    if (recognizer.kind === 'pem_private_key') {
      continue;
    }
    updated = updated.replace(cloneGlobalPattern(recognizer.pattern), REDACTED_SECRET_PLACEHOLDER);
  }

  for (const { pattern, replacement } of SUPPLEMENTAL_AUTH_PATTERNS) {
    if (pattern.source.includes(':\\/\\/') && !updated.includes('://')) {
      continue;
    }
    updated = updated.replace(cloneGlobalPattern(pattern), replacement);
  }

  return updated;
}

function findSafeSplitPoint(text: string, start: number, maxEnd: number): number {
  const rawSlice = text.slice(start, maxEnd);
  const lastNewline = rawSlice.lastIndexOf('\n');
  if (lastNewline > 0) {
    return start + lastNewline + 1;
  }
  const lastSpace = rawSlice.lastIndexOf(' ');
  if (lastSpace > 0) {
    return start + lastSpace + 1;
  }
  return maxEnd;
}

function applyNonPemPatternsChunked(text: string, chunkLimit: number): string {
  if (text.length === 0) {
    return '';
  }
  if (text.length <= chunkLimit) {
    return applyNonPemPatternsToSingleChunk(text);
  }

  const out: string[] = [];
  let cursor = 0;
  while (cursor < text.length) {
    const proposedEnd = Math.min(text.length, cursor + chunkLimit);
    const splitEnd =
      proposedEnd < text.length ? findSafeSplitPoint(text, cursor, proposedEnd) : proposedEnd;
    out.push(applyNonPemPatternsToSingleChunk(text.slice(cursor, splitEnd)));
    cursor = splitEnd;
  }
  return out.join('');
}

/**
 * Redacts explicit secrets, whole-buffer PEM private key blocks (crossing arbitrary chunk
 * boundaries, >16KB keys, multiple keys, and unterminated PEM headers), SEC001 patterns,
 * credentialed URLs, and Bearer/Basic tokens while explicitly reporting if a PEM block exceeds
 * safety processing bounds so AI submission can fail closed.
 */
export function redactStructuredSecretsSafely(
  rawText: string,
  options: RedactStructuredSecretsOptions = {},
): RedactStructuredSecretsResult {
  if (rawText.length === 0) {
    return { redactedText: '', safe: true, redactionCount: 0 };
  }

  let working = rawText;

  const uniqueSecrets = [...new Set(options.secretValuesToRedact ?? [])]
    .filter((secret) => secret.length >= 4)
    .sort((a, b) => b.length - a.length);

  for (const secret of uniqueSecrets) {
    const placeholder = secret.includes('PRIVATE KEY-----')
      ? REDACTED_PRIVATE_KEY_PLACEHOLDER
      : REDACTED_SECRET_PLACEHOLDER;
    working = working.split(secret).join(placeholder);
  }

  const chunkLimit = Math.max(
    64,
    Math.trunc(options.maxChunkChars ?? DEFAULT_MAX_REDACTION_INPUT_CHARS),
  );
  const maxPemBlockChars = Math.max(
    128,
    Math.trunc(options.maxPemBlockChars ?? DEFAULT_MAX_PEM_BLOCK_SCAN_CHARS),
  );

  // Scan PEM blocks across the complete buffer BEFORE chunking non-PEM gaps.
  const pemPass = redactPemBlocksWholeBuffer(working, maxPemBlockChars);
  const redactedText = pemPass.segments
    .map((segment) =>
      segment.kind === 'redacted_pem'
        ? segment.value
        : applyNonPemPatternsChunked(segment.value, chunkLimit),
    )
    .join('');

  const secretOccurrences = redactedText.split(REDACTED_SECRET_PLACEHOLDER).length - 1;
  const keyOccurrences = redactedText.split(REDACTED_PRIVATE_KEY_PLACEHOLDER).length - 1;

  return {
    redactedText,
    safe: pemPass.safe,
    redactionCount: secretOccurrences + keyOccurrences,
    ...(pemPass.unsafeReason !== undefined ? { unsafeReason: pemPass.unsafeReason } : {}),
  };
}

/**
 * Backward-compatible string-returning helper used by static analysis and sanitization helpers.
 * Note: for AI prompt submission, callers should prefer `redactStructuredSecretsSafely` to fail
 * closed on `safe === false`.
 */
export function redactStructuredSecrets(
  rawText: string,
  options: RedactStructuredSecretsOptions = {},
): string {
  return redactStructuredSecretsSafely(rawText, options).redactedText;
}
