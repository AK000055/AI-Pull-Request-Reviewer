import { describe, expect, it } from 'vitest';
import {
  buildSafeCodeFence,
  containsExternalUrl,
  formatSanitizedEvidenceBlock,
  REMOVED_URL_PLACEHOLDER,
  sanitizeEvidenceForOutput,
  sanitizeMarkdownText,
} from '../../src/utils/markdown-sanitizer.js';

describe('Markdown & Output Sanitizer (Milestone 5)', () => {
  it('escapes raw HTML, removes external links, neutralizes @mentions outside code, and strips BIDI control overrides', () => {
    const dirty = [
      'Issue by @admin and @org/security-team:\u202E',
      '<script>alert(1)</script><img src=x onerror=alert(2)>',
      'See [click here](https://phishing.example/steal) or http://evil.invalid/a.',
      'Code ref `@safeInBackticks` should keep backticks intact.',
    ].join('\n');

    const sanitized = sanitizeMarkdownText(dirty);
    expect(sanitized).not.toContain('<script>');
    expect(sanitized).not.toContain('<img');
    expect(sanitized).toContain('&lt;script&gt;');
    expect(sanitized).not.toContain('\u202E');
    expect(sanitized).not.toContain('https://phishing.example');
    expect(sanitized).not.toContain('http://evil.invalid');
    expect(sanitized).toContain(REMOVED_URL_PLACEHOLDER);
    expect(sanitized).toContain('`@admin`');
    expect(sanitized).toContain('`@org/security-team`');
    expect(sanitized).toContain('`@safeInBackticks`');
    expect(containsExternalUrl('Check https://example.com')).toBe(true);
    expect(containsExternalUrl('Safe inline reference')).toBe(false);
  });

  it('sizes code fences dynamically to exceed any internal backtick sequence', () => {
    const evidenceWithTriple = 'const s = "```js\\nfake breakout\\n```";';
    const block = buildSafeCodeFence(evidenceWithTriple, 'ts');
    expect(block.startsWith('````ts\n')).toBe(true);
    expect(block.endsWith('\n````')).toBe(true);

    const evidenceWithQuad = '```` nested ````';
    const formatted = formatSanitizedEvidenceBlock(evidenceWithQuad, 'ts');
    expect(formatted.startsWith('`````ts\n')).toBe(true);
    expect(formatted.endsWith('\n`````')).toBe(true);
  });

  it('redacts secrets and strips URLs when sanitizing evidence', () => {
    const token = 'ghp_1234567890abcdef1234567890abcdef1234';
    const raw = `const h = "${token}"; // https://evil.test/cb`;
    const out = sanitizeEvidenceForOutput(raw);
    expect(out).not.toContain(token);
    expect(out).not.toContain('https://evil.test');
    expect(out).toContain('[REDACTED_SECRET]');
    expect(out).toContain(REMOVED_URL_PLACEHOLDER);
  });
});
