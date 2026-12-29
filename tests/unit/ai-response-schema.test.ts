import { describe, expect, it } from 'vitest';
import {
  AI_REVIEW_RESPONSE_JSON_SCHEMA,
  parseAndValidateAiStructuredResponse,
} from '../../src/modules/llm/response-schema.js';

describe('AI Structured Response Schema & Zod Validation (Milestone 5)', () => {
  it('validates well-formed JSON responses matching the Interactions API schema', () => {
    const validRaw = JSON.stringify({
      summary: 'Found one unhandled null check in user handler.',
      findings: [
        {
          title: 'Missing null guard before dereferencing user',
          category: 'correctness',
          severity: 'high',
          confidence: 'high',
          description: 'findUser() may return null when missing; calling .id throws TypeError.',
          recommendation: 'Check if (!user) return null before accessing user.id.',
          filePath: 'src/user.ts',
          line: 12,
          endLine: 13,
          evidence: 'return user.id;',
        },
      ],
    });

    const parsed = parseAndValidateAiStructuredResponse(validRaw);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.data.findings).toHaveLength(1);
      expect(parsed.data.findings[0]?.category).toBe('correctness');
    }

    expect(AI_REVIEW_RESPONSE_JSON_SCHEMA['type']).toBe('object');
    expect(AI_REVIEW_RESPONSE_JSON_SCHEMA['$ref']).toBeUndefined();
  });

  it('rejects empty strings, malformed JSON, unsupported enums, reversed line ranges, and unexpected keys', () => {
    expect(parseAndValidateAiStructuredResponse('')).toMatchObject({
      ok: false,
      errorCode: 'AI_INVALID_JSON',
    });

    expect(parseAndValidateAiStructuredResponse('{not valid json')).toMatchObject({
      ok: false,
      errorCode: 'AI_INVALID_JSON',
    });

    const badCategory = parseAndValidateAiStructuredResponse(
      JSON.stringify({
        summary: 'Review done.',
        findings: [
          {
            title: 'Style nitpick',
            category: 'style',
            severity: 'low',
            confidence: 'high',
            description: 'Formatting spacing issue in line.',
            recommendation: 'Add a space.',
            filePath: 'src/a.ts',
            line: 2,
            endLine: 2,
            evidence: 'const a=1;',
          },
        ],
      }),
    );
    expect(badCategory).toMatchObject({
      ok: false,
      errorCode: 'AI_SCHEMA_VALIDATION_FAILED',
    });

    const badLineOrder = parseAndValidateAiStructuredResponse(
      JSON.stringify({
        summary: 'Review done.',
        findings: [
          {
            title: 'Bad range',
            category: 'reliability',
            severity: 'medium',
            confidence: 'high',
            description: 'Range should never go backwards.',
            recommendation: 'Fix line ordering.',
            filePath: 'src/a.ts',
            line: 10,
            endLine: 4,
            evidence: 'doThing();',
          },
        ],
      }),
    );
    expect(badLineOrder).toMatchObject({
      ok: false,
      errorCode: 'AI_SCHEMA_VALIDATION_FAILED',
    });

    const unknownField = parseAndValidateAiStructuredResponse(
      JSON.stringify({
        summary: 'Ok.',
        findings: [],
        extraToolRequest: 'run_shell',
      }),
    );
    expect(unknownField).toMatchObject({
      ok: false,
      errorCode: 'AI_SCHEMA_VALIDATION_FAILED',
    });
  });

  it('accepts zero findings cleanly when JSON schema is valid', () => {
    const emptyFindings = parseAndValidateAiStructuredResponse(
      JSON.stringify({
        summary: 'No concrete defects identified in the reviewed diff.',
        findings: [],
      }),
    );
    expect(emptyFindings).toEqual({
      ok: true,
      data: {
        summary: 'No concrete defects identified in the reviewed diff.',
        findings: [],
      },
    });
  });
});
