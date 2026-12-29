import { z } from 'zod';
import type { AiCandidateFinding, AiStructuredResponse } from './ai.types.js';

export const MAX_AI_SUMMARY_CHARS = 2000;
export const MAX_AI_FINDINGS_PER_RESPONSE = 50;
export const MAX_AI_TITLE_CHARS = 200;
export const MAX_AI_DESCRIPTION_CHARS = 2000;
export const MAX_AI_RECOMMENDATION_CHARS = 2000;
export const MAX_AI_EVIDENCE_CHARS = 600;
export const MAX_AI_FILEPATH_CHARS = 512;

export const aiFindingCategorySchema = z.enum([
  'security',
  'correctness',
  'reliability',
  'performance',
]);

export const aiFindingSeveritySchema = z.enum(['critical', 'high', 'medium', 'low']);

export const aiFindingConfidenceSchema = z.enum(['high', 'medium', 'low']);

export const aiCandidateFindingSchema: z.ZodType<AiCandidateFinding> = z
  .object({
    title: z.string().trim().min(3).max(MAX_AI_TITLE_CHARS),
    category: aiFindingCategorySchema,
    severity: aiFindingSeveritySchema,
    confidence: aiFindingConfidenceSchema,
    description: z.string().trim().min(10).max(MAX_AI_DESCRIPTION_CHARS),
    recommendation: z.string().trim().min(5).max(MAX_AI_RECOMMENDATION_CHARS),
    filePath: z.string().trim().min(1).max(MAX_AI_FILEPATH_CHARS),
    line: z.number().int().positive().max(1_000_000),
    endLine: z.number().int().positive().max(1_000_000).nullable().optional(),
    evidence: z.string().trim().min(1).max(MAX_AI_EVIDENCE_CHARS),
  })
  .strict()
  .superRefine((item, ctx) => {
    if (item.endLine !== undefined && item.endLine !== null && item.endLine < item.line) {
      ctx.addIssue({
        code: 'custom',
        path: ['endLine'],
        message: 'endLine must be greater than or equal to line',
      });
    }
  });

export const aiReviewResponseSchema: z.ZodType<AiStructuredResponse> = z
  .object({
    summary: z.string().trim().min(1).max(MAX_AI_SUMMARY_CHARS),
    findings: z.array(aiCandidateFindingSchema).max(MAX_AI_FINDINGS_PER_RESPONSE),
  })
  .strict();

/**
 * Simple, self-contained JSON Schema object passed to the Interactions API
 * `response_format` (`type: 'text'`, `mime_type: 'application/json'`) without `$ref` or combinators.
 */
export const AI_REVIEW_RESPONSE_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    summary: {
      type: 'string',
      description: 'Concise overall summary of code review observations for this pull request.',
    },
    findings: {
      type: 'array',
      maxItems: MAX_AI_FINDINGS_PER_RESPONSE,
      items: {
        type: 'object',
        properties: {
          title: { type: 'string' },
          category: {
            type: 'string',
            enum: ['security', 'correctness', 'reliability', 'performance'],
          },
          severity: {
            type: 'string',
            enum: ['critical', 'high', 'medium', 'low'],
          },
          confidence: {
            type: 'string',
            enum: ['high', 'medium', 'low'],
          },
          description: { type: 'string' },
          recommendation: { type: 'string' },
          filePath: { type: 'string' },
          line: { type: 'integer' },
          endLine: { type: 'integer' },
          evidence: { type: 'string' },
        },
        required: [
          'title',
          'category',
          'severity',
          'confidence',
          'description',
          'recommendation',
          'filePath',
          'line',
          'endLine',
          'evidence',
        ],
      },
    },
  },
  required: ['summary', 'findings'],
};

export type ParseAiResponseResult =
  | { ok: true; data: AiStructuredResponse }
  | { ok: false; errorCode: 'AI_INVALID_JSON' | 'AI_SCHEMA_VALIDATION_FAILED'; message: string };

const FORBIDDEN_JSON_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function parseJsonSafely(rawText: string): unknown {
  return JSON.parse(rawText, (key, value: unknown) => {
    if (FORBIDDEN_JSON_KEYS.has(key)) {
      return undefined;
    }
    return value;
  });
}

/**
 * Strictly parses raw provider output text via `JSON.parse` + Zod runtime validation.
 * Never evaluates code, never coerces invalid enums, and returns a controlled failure
 * envelope on malformed JSON or schema violations.
 */
export function parseAndValidateAiStructuredResponse(rawText: string): ParseAiResponseResult {
  const trimmed = rawText.trim();
  if (trimmed.length === 0) {
    return {
      ok: false,
      errorCode: 'AI_INVALID_JSON',
      message: 'AI provider returned empty structured output',
    };
  }

  let parsedJson: unknown;
  try {
    parsedJson = parseJsonSafely(trimmed);
  } catch {
    return {
      ok: false,
      errorCode: 'AI_INVALID_JSON',
      message: 'AI provider output is not valid JSON',
    };
  }

  const validation = aiReviewResponseSchema.safeParse(parsedJson);
  if (!validation.success) {
    const issueSummary = validation.error.issues
      .slice(0, 5)
      .map((issue) => `${issue.path.join('.') || 'root'}: ${issue.message}`)
      .join('; ');
    return {
      ok: false,
      errorCode: 'AI_SCHEMA_VALIDATION_FAILED',
      message: `AI response failed schema validation: ${issueSummary}`.slice(0, 300),
    };
  }

  return {
    ok: true,
    data: validation.data,
  };
}
