import {
  REDACTED_PRIVATE_KEY_PLACEHOLDER,
  REDACTED_SECRET_PLACEHOLDER,
  redactStructuredSecrets,
} from './secret-patterns.js';

export const DEFAULT_MAX_MARKDOWN_LENGTH = 4000;
export const REMOVED_URL_PLACEHOLDER = '[external-url-removed]';

const BIDI_AND_CONTROL_OVERRIDE_REGEX = /[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g;
const MARKDOWN_LINK_URL_REGEX =
  /(!?)\[([^\]]{0,300})\]\(\s*(?:https?:|ftp:|javascript:|data:|vbscript:)[^)\s]{0,2000}(?:\s+"[^"]*")?\s*\)/gi;
const AUTOLINK_OR_URL_REGEX =
  /<(?:https?:|ftp:|javascript:|data:|vbscript:)[^>]{0,2000}>|\b(?:https?|ftp):\/\/[^\s<>()[\]`"']{1,2000}|\b(?:javascript|data|vbscript):[^\s<>()[\]`"']{1,500}/gi;
const MENTION_REGEX =
  /(^|[^A-Za-z0-9_`])(@[A-Za-z0-9](?:[A-Za-z0-9-]{0,37})(?:\/[A-Za-z0-9._-]+)?)/g;

/**
 * Strips unsafe control characters and directional/zero-width Unicode spoofing characters
 * while preserving readable newlines and normalizing carriage returns.
 */
export function stripUnsafeMarkdownControlChars(value: string): string {
  const normalized = value.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  let out = '';

  for (let i = 0; i < normalized.length; i += 1) {
    const code = normalized.charCodeAt(i);
    if (code === 0x09) {
      out += ' ';
      continue;
    }
    if (code === 0x0a) {
      out += '\n';
      continue;
    }
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
      continue;
    }
    out += normalized[i] ?? '';
  }

  return out.replace(BIDI_AND_CONTROL_OVERRIDE_REGEX, '');
}

/**
 * Returns true if the supplied text contains external URLs or dangerous URI schemes
 * such as `http://`, `https://`, `ftp://`, `javascript:`, or `data:`.
 */
export function containsExternalUrl(value: string): boolean {
  const cleaned = stripUnsafeMarkdownControlChars(value);
  const linkRegex = new RegExp(MARKDOWN_LINK_URL_REGEX.source, 'i');
  const urlRegex = new RegExp(AUTOLINK_OR_URL_REGEX.source, 'i');
  return linkRegex.test(cleaned) || urlRegex.test(cleaned);
}

/**
 * Escapes raw HTML brackets so arbitrary `<script>`, `<img ...>`, or HTML comments
 * cannot render as active markup on GitHub.
 */
export function escapeRawHtmlInMarkdown(value: string): string {
  return value.replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/**
 * Neutralizes external URLs and Markdown external links.
 */
export function neutralizeExternalUrlsInMarkdown(value: string): string {
  const withoutLinks = value.replace(
    new RegExp(MARKDOWN_LINK_URL_REGEX.source, 'gi'),
    (_match, bang: string, label: string) => {
      const prefix = bang === '!' ? 'image:' : '';
      const cleanLabel = label.trim();
      return cleanLabel.length > 0
        ? `${prefix}${cleanLabel} (${REMOVED_URL_PLACEHOLDER})`
        : REMOVED_URL_PLACEHOLDER;
    },
  );
  return withoutLinks.replace(
    new RegExp(AUTOLINK_OR_URL_REGEX.source, 'gi'),
    REMOVED_URL_PLACEHOLDER,
  );
}

/**
 * Wraps `@user` and `@org/team` mentions outside inline backtick spans and fenced code blocks
 * in inline code backticks so GitHub does not send unintended mention notifications.
 */
export function neutralizeMentionsOutsideCode(value: string): string {
  const segments = splitByCodeSpansAndFences(value);
  return segments
    .map((seg) => {
      if (seg.isCode) {
        return seg.text;
      }
      return seg.text.replace(MENTION_REGEX, (_match, prefix: string, mention: string) => {
        return `${prefix}\`${mention}\``;
      });
    })
    .join('');
}

interface MarkdownCodeSegment {
  isCode: boolean;
  text: string;
}

function splitByCodeSpansAndFences(value: string): MarkdownCodeSegment[] {
  const segments: MarkdownCodeSegment[] = [];
  let cursor = 0;

  while (cursor < value.length) {
    const tickIdx = value.indexOf('`', cursor);
    if (tickIdx === -1) {
      segments.push({ isCode: false, text: value.slice(cursor) });
      break;
    }

    if (tickIdx > cursor) {
      segments.push({ isCode: false, text: value.slice(cursor, tickIdx) });
    }

    let fenceLen = 0;
    while (tickIdx + fenceLen < value.length && value[tickIdx + fenceLen] === '`') {
      fenceLen += 1;
    }

    const closingToken = '`'.repeat(fenceLen);
    const closeIdx = value.indexOf(closingToken, tickIdx + fenceLen);
    if (closeIdx === -1) {
      // Unclosed backtick sequence — treat remainder safely as plain text rather than code.
      segments.push({ isCode: false, text: value.slice(tickIdx) });
      break;
    }

    const endIdx = closeIdx + fenceLen;
    segments.push({ isCode: true, text: value.slice(tickIdx, endIdx) });
    cursor = endIdx;
  }

  return segments;
}

/**
 * Computes a backtick fence strictly longer than any contiguous backtick run inside `content`
 * so untrusted evidence cannot break out of a fenced code block.
 */
export function buildSafeCodeFence(content: string, language = ''): string {
  let maxRun = 2;
  let currentRun = 0;
  for (let i = 0; i < content.length; i += 1) {
    if (content[i] === '`') {
      currentRun += 1;
      if (currentRun > maxRun) {
        maxRun = currentRun;
      }
    } else {
      currentRun = 0;
    }
  }

  const fence = '`'.repeat(maxRun + 1);
  const safeLang = language.replace(/[^A-Za-z0-9_-]/g, '');
  return `${fence}${safeLang}\n${content}\n${fence}`;
}

export interface SanitizeMarkdownOptions {
  maxLength?: number;
  neutralizeMentions?: boolean;
  neutralizeUrls?: boolean;
  secretValuesToRedact?: ReadonlyArray<string>;
}

/**
 * Sanitizes untrusted AI-generated or PR-derived Markdown prose:
 * redacts credentials, strips control/BIDI characters, removes external URLs,
 * escapes raw HTML brackets, neutralizes external `@mentions`, and bounds length.
 */
export function sanitizeMarkdownText(
  rawText: string,
  options: SanitizeMarkdownOptions = {},
): string {
  const maxLength = Math.max(24, Math.trunc(options.maxLength ?? DEFAULT_MAX_MARKDOWN_LENGTH));
  const cleaned = stripUnsafeMarkdownControlChars(rawText);
  let sanitized = redactStructuredSecrets(cleaned, {
    ...(options.secretValuesToRedact ? { secretValuesToRedact: options.secretValuesToRedact } : {}),
  });

  if (options.neutralizeUrls !== false) {
    sanitized = neutralizeExternalUrlsInMarkdown(sanitized);
  }

  // Escape HTML brackets BEFORE neutralizing mentions inside plain text prose.
  sanitized = escapeRawHtmlInMarkdown(sanitized);

  if (options.neutralizeMentions !== false) {
    sanitized = neutralizeMentionsOutsideCode(sanitized);
  }

  sanitized = sanitized.trim();
  if (sanitized.length > maxLength) {
    sanitized = `${sanitized.slice(0, Math.max(1, maxLength - 3)).trimEnd()}...`;
  }

  return sanitized;
}

/**
 * Sanitizes evidence strings safely for standalone inspection or fenced rendering without HTML/URL leaks.
 */
export function sanitizeEvidenceForOutput(
  rawEvidence: string,
  options: {
    maxLength?: number;
    maxLines?: number;
    secretValuesToRedact?: ReadonlyArray<string>;
  } = {},
): string {
  const maxLength = Math.max(24, Math.trunc(options.maxLength ?? 500));
  const maxLines = Math.max(1, Math.trunc(options.maxLines ?? 8));

  const cleaned = stripUnsafeMarkdownControlChars(rawEvidence);
  const redacted = redactStructuredSecrets(cleaned, {
    ...(options.secretValuesToRedact ? { secretValuesToRedact: options.secretValuesToRedact } : {}),
  });
  const urlNeutralized = neutralizeExternalUrlsInMarkdown(redacted);

  const lines = urlNeutralized
    .split('\n')
    .map((line) => line.trimEnd())
    .filter((line, idx, arr) => idx === 0 || line.trim().length > 0 || idx < arr.length - 1);

  let bounded = lines.slice(0, maxLines).join('\n').trim();
  if (lines.length > maxLines && !bounded.endsWith('...')) {
    bounded = `${bounded} ...`;
  }

  if (bounded.length > maxLength) {
    bounded = `${bounded.slice(0, Math.max(1, maxLength - 3)).trimEnd()}...`;
  }

  // Ensure incomplete redacted markers are never mangled silently
  if (bounded.length === 0) {
    return REDACTED_SECRET_PLACEHOLDER;
  }
  return bounded;
}

/**
 * Renders sanitized code evidence inside a dynamically sized backtick code fence.
 */
export function formatSanitizedEvidenceBlock(
  rawEvidence: string,
  language = '',
  options: { maxLength?: number; maxLines?: number } = {},
): string {
  const safeEvidence = sanitizeEvidenceForOutput(rawEvidence, options);
  return buildSafeCodeFence(safeEvidence, language);
}

export { REDACTED_PRIVATE_KEY_PLACEHOLDER, REDACTED_SECRET_PLACEHOLDER };
