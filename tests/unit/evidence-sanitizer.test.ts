import { describe, expect, it } from 'vitest';
import {
  DEFAULT_MAX_EVIDENCE_LENGTH,
  REDACTED_PRIVATE_KEY_PLACEHOLDER,
  REDACTED_SECRET_PLACEHOLDER,
  analyzeStaticFiles,
  redactSecretsInText,
  sanitizeEvidence,
} from '../../src/modules/analysis/index.js';
import { parseUnifiedDiff } from '../../src/modules/reviews/diff-parser.js';

describe('Static Analysis Evidence Sanitizer (Milestone 4)', () => {
  it('redacts GitHub, AWS, Stripe, Google, Bearer, and PEM secrets without leaving partial secret substrings', () => {
    const gh = 'ghp_1234567890abcdef1234567890abcdef1234';
    const ghPat = 'github_pat_11ABCDEF0123456789_abcdefghijklmnop';
    const aws = 'AKIAIOSFODNN7EXAMPLE';
    const stripe = 'sk_live_51AbCdEfGhIjKlMnOpQrStUvWx';
    const google = 'AIzaSyDummyGoogleApiKey1234567890abcd';
    const pem =
      '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAtestkeymaterial\n-----END RSA PRIVATE KEY-----';

    const sanitizedGh = sanitizeEvidence(`const token = "${gh}";`, { secretValuesToRedact: [gh] });
    expect(sanitizedGh).toBe(`const token = "${REDACTED_SECRET_PLACEHOLDER}";`);
    expect(sanitizedGh).not.toContain('1234567890');

    const combined = redactSecretsInText(`a=${ghPat} b=${aws} c=${stripe} d=${google}`, [
      ghPat,
      aws,
      stripe,
      google,
    ]);
    expect(combined).not.toContain('11ABCDEF');
    expect(combined).not.toContain('AKIA');
    expect(combined).not.toContain('sk_live_');
    expect(combined).not.toContain('AIzaSy');

    const sanitizedPem = sanitizeEvidence(`const key = \`${pem}\`;`, {
      secretValuesToRedact: [pem],
    });
    expect(sanitizedPem).toContain(REDACTED_PRIVATE_KEY_PLACEHOLDER);
    expect(sanitizedPem).not.toContain('MIIEowIBAAKCAQEA');
  });

  it('bounds long multi-line snippets, strips control characters, and redacts credentials embedded in non-SEC001 findings', () => {
    const rawWithControls = `line1\u0000\u0007()\nline2()\nline3()\nline4()\nline5()\n${'x'.repeat(400)}`;
    const cleaned = sanitizeEvidence(rawWithControls);
    expect(cleaned).not.toContain('\u0000');
    expect(cleaned).not.toContain('\u0007');
    expect(cleaned.length).toBeLessThanOrEqual(DEFAULT_MAX_EVIDENCE_LENGTH);

    const gh = 'ghp_99887766554433221100aabbccddeeff1122';
    const source = [`const header = "${gh}";`, `eval("fetchWith('" + "${gh}" + "')");`].join('\n');
    const diff = parseUnifiedDiff({
      filePath: 'src/eval-secret.ts',
      status: 'added',
      patch: [
        '@@ -0,0 +1,2 @@',
        `+const header = "${gh}";`,
        `+eval("fetchWith('" + "${gh}" + "')");`,
      ].join('\n'),
    });

    const result = analyzeStaticFiles([
      {
        filePath: 'src/eval-secret.ts',
        sourceContent: source,
        parsedDiff: diff,
        contextTruncated: false,
      },
    ]);

    expect(result.findings.length).toBeGreaterThanOrEqual(2);
    for (const finding of result.findings) {
      expect(finding.evidence).not.toContain(gh);
      expect(finding.evidence).not.toContain('9988776655');
      expect(finding.description).not.toContain(gh);
      expect(finding.fingerprint).not.toContain(gh);
    }
    // Original caller input string was not mutated
    expect(source).toContain(gh);
  });
});
