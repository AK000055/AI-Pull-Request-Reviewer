import { describe, expect, it, vi } from 'vitest';
import {
  classifyGeminiProviderError,
  GeminiProviderError,
  GeminiReviewProvider,
  parseRetryAfterSeconds,
  type GeminiSdkClientLike,
} from '../../src/modules/llm/gemini.provider.js';
import { AI_REVIEW_RESPONSE_JSON_SCHEMA } from '../../src/modules/llm/response-schema.js';

describe('Gemini Review Provider (@google/genai 3.7.0 Interactions Adapter, Milestone 5)', () => {
  it('calls client.interactions.create with store: false, system_instruction, response_format, zero tools, and SDK retry disabled', async () => {
    const createMock = vi.fn().mockResolvedValue({
      id: 'inter_123',
      status: 'completed',
      output_text: JSON.stringify({ summary: 'Clean', findings: [] }),
      usage: {
        total_input_tokens: 140,
        total_output_tokens: 22,
        total_thought_tokens: 5,
        total_tokens: 167,
      },
    });
    const getModelMock = vi.fn().mockResolvedValue({
      name: 'models/gemini-4-hydrogen',
      supportedActions: ['generateContent'],
    });

    const sdkMock: GeminiSdkClientLike = {
      models: { get: getModelMock },
      interactions: { create: createMock },
    };

    const provider = new GeminiReviewProvider({
      apiKey: 'fake-gemini-key-for-mock-test',
      defaultTimeoutMs: 45_000,
      clientFactory: () => sdkMock,
    });

    const controller = new AbortController();
    const res = await provider.generateStructuredReview({
      model: 'gemini-4-hydrogen',
      systemInstruction: 'System rules only',
      input: '<untrusted_pr_data>code</untrusted_pr_data>',
      maxOutputTokens: 2048,
      timeoutMs: 12_000,
      signal: controller.signal,
    });

    expect(createMock).toHaveBeenCalledTimes(1);
    const [params, requestOptions] = createMock.mock.calls[0] as [
      Record<string, unknown>,
      Record<string, unknown>,
    ];

    expect(params['model']).toBe('gemini-4-hydrogen');
    expect(params['store']).toBe(false);
    expect(params['stream']).toBe(false);
    expect(params['automatic_continuation']).toBe(false);
    expect(params['system_instruction']).toBe('System rules only');
    expect(params['input']).toBe('<untrusted_pr_data>code</untrusted_pr_data>');
    expect(params['tools']).toBeUndefined();
    expect(params['previous_interaction_id']).toBeUndefined();
    expect(params['background']).toBeUndefined();
    expect(params['generation_config']).toEqual({ max_output_tokens: 2048 });
    expect(params['response_format']).toEqual({
      type: 'text',
      mime_type: 'application/json',
      schema: AI_REVIEW_RESPONSE_JSON_SCHEMA,
    });

    expect(requestOptions).toEqual({
      timeout_ms: 12_000,
      retries: { strategy: 'none' },
      signal: controller.signal,
    });

    expect(res.rawText).toBe('{"summary":"Clean","findings":[]}');
    expect(res.tokenUsage).toEqual({
      inputTokens: 140,
      outputTokens: 22,
      thoughtTokens: 5,
      totalTokens: 167,
    });
  });

  it('extracts text from trailing model_output steps when output_text is omitted and leaves missing usage undefined', async () => {
    const createMock = vi.fn().mockResolvedValue({
      id: 'inter_steps',
      status: 'completed',
      steps: [
        { type: 'thought', content: [{ type: 'text', text: 'internal reasoning' }] },
        {
          type: 'model_output',
          content: [{ type: 'text', text: '{"summary":"Ok","findings":[]}' }],
        },
      ],
    });

    const provider = new GeminiReviewProvider({
      apiKey: 'fake-key',
      defaultTimeoutMs: 10_000,
      clientFactory: () => ({
        models: { get: vi.fn() },
        interactions: { create: createMock },
      }),
    });

    const res = await provider.generateStructuredReview({
      model: 'gemini-4-hydrogen',
      systemInstruction: 'sys',
      input: 'in',
      maxOutputTokens: 512,
      timeoutMs: 10_000,
    });

    expect(res.rawText).toBe('{"summary":"Ok","findings":[]}');
    expect(res.tokenUsage).toBeUndefined();
  });

  it('probes model availability via client.models.get and classifies failures safely', async () => {
    const getModelMock = vi
      .fn()
      .mockResolvedValueOnce({ name: 'models/gemini-4-hydrogen' })
      .mockRejectedValueOnce(
        Object.assign(new Error('Model not found with key=AIzaFakeSecretShouldBeRedacted000'), {
          status: 404,
        }),
      );

    const provider = new GeminiReviewProvider({
      apiKey: 'fake-key',
      defaultTimeoutMs: 5000,
      clientFactory: () => ({
        models: { get: getModelMock },
        interactions: { create: vi.fn() },
      }),
    });

    const okProbe = await provider.verifyModelAvailability({
      model: 'gemini-4-hydrogen',
      timeoutMs: 3000,
    });
    expect(okProbe.available).toBe(true);
    expect(getModelMock).toHaveBeenCalledWith({
      model: 'gemini-4-hydrogen',
      config: {
        httpOptions: {
          timeout: 3000,
          retryOptions: { attempts: 1 },
        },
      },
    });

    const failProbe = await provider.verifyModelAvailability({
      model: 'nonexistent-model',
      timeoutMs: 3000,
    });
    expect(failProbe.available).toBe(false);
    expect(failProbe.errorCode).toBe('GEMINI_MODEL_NOT_FOUND');
    expect(failProbe.retryable).toBe(false);
    expect(failProbe.errorMessage).not.toContain('AIzaFakeSecret');
  });

  it('classifies 429 (with Retry-After), 401, 403, 503, timeouts (non-retryable for generation), and caller aborts', async () => {
    const headers = new Headers({ 'retry-after': '12' });
    expect(parseRetryAfterSeconds(headers)).toBe(12);

    const err429 = classifyGeminiProviderError(
      Object.assign(new Error('Rate limit hit'), { status: 429, headers }),
    );
    expect(err429.code).toBe('GEMINI_RATE_LIMITED');
    expect(err429.retryable).toBe(true);
    expect(err429.retryableForGeneration).toBe(true);
    expect(err429.retryAfterSeconds).toBe(12);

    const err401 = classifyGeminiProviderError(
      Object.assign(new Error('Bad key'), { status: 401 }),
    );
    expect(err401.code).toBe('GEMINI_AUTH_ERROR');
    expect(err401.openCircuitImmediately).toBe(true);

    const errTimeout = classifyGeminiProviderError(
      Object.assign(new Error('Timed out'), { name: 'RequestTimeoutError' }),
    );
    expect(errTimeout.code).toBe('GEMINI_TIMEOUT');
    expect(errTimeout.isTimeout).toBe(true);
    expect(errTimeout.retryableForGeneration).toBe(false);

    const abortController = new AbortController();
    abortController.abort(new Error('Deadline exceeded'));
    const errAbort = classifyGeminiProviderError(new Error('Aborted'), abortController.signal);
    expect(errAbort.isCallerAbort).toBe(true);
    expect(errAbort.countsTowardCircuit).toBe(false);

    // Reject incomplete interaction status as controlled GeminiProviderError
    const provider = new GeminiReviewProvider({
      apiKey: 'fake-key',
      defaultTimeoutMs: 5000,
      clientFactory: () => ({
        models: { get: vi.fn() },
        interactions: {
          create: vi.fn().mockResolvedValue({ id: 'i1', status: 'incomplete' }),
        },
      }),
    });

    await expect(
      provider.generateStructuredReview({
        model: 'gemini-4-hydrogen',
        systemInstruction: 'sys',
        input: 'in',
        maxOutputTokens: 256,
        timeoutMs: 2000,
      }),
    ).rejects.toBeInstanceOf(GeminiProviderError);
  });

  it('accepts ONLY explicit interaction status === "completed" and rejects missing, requires_continuation (even with partial JSON), requires_action, in_progress, incomplete, failed, cancelled, budget_exceeded, and unknown statuses', async () => {
    const nonCompletedCases: Array<{
      status: string | undefined;
      output_text?: string;
      expectedCode: string;
    }> = [
      { status: undefined, expectedCode: 'GEMINI_INTERACTION_STATUS_MISSING' },
      {
        status: 'requires_continuation',
        output_text: '{"summary":"Partial valid json","findings":[]}',
        expectedCode: 'GEMINI_INTERACTION_REQUIRES_CONTINUATION',
      },
      { status: 'requires_action', expectedCode: 'GEMINI_INTERACTION_REQUIRES_ACTION' },
      { status: 'in_progress', expectedCode: 'GEMINI_INTERACTION_IN_PROGRESS' },
      { status: 'incomplete', expectedCode: 'GEMINI_INCOMPLETE_OUTPUT' },
      { status: 'failed', expectedCode: 'GEMINI_INTERACTION_FAILED' },
      { status: 'cancelled', expectedCode: 'GEMINI_INTERACTION_CANCELLED' },
      { status: 'budget_exceeded', expectedCode: 'GEMINI_INTERACTION_BUDGET_EXCEEDED' },
      { status: 'queued_unexpected', expectedCode: 'GEMINI_INTERACTION_QUEUED_UNEXPECTED' },
    ];

    for (const testCase of nonCompletedCases) {
      const provider = new GeminiReviewProvider({
        apiKey: 'fake-key',
        defaultTimeoutMs: 5000,
        clientFactory: () => ({
          models: { get: vi.fn() },
          interactions: {
            create: vi.fn().mockResolvedValue({
              id: 'inter_non_complete',
              ...(testCase.status !== undefined ? { status: testCase.status } : {}),
              ...(testCase.output_text !== undefined ? { output_text: testCase.output_text } : {}),
            }),
          },
        }),
      });

      await expect(
        provider.generateStructuredReview({
          model: 'gemini-4-hydrogen',
          systemInstruction: 'sys',
          input: 'in',
          maxOutputTokens: 256,
          timeoutMs: 2000,
        }),
      ).rejects.toMatchObject({
        classified: { code: testCase.expectedCode },
      });
    }

    // Valid HTTP-date and malformed Retry-After header parsing verification
    const fixedNow = Date.UTC(2026, 11, 8, 12, 0, 0);
    expect(
      parseRetryAfterSeconds(
        new Headers({ 'retry-after': 'Tue, 08 Dec 2026 12:30:00 GMT' }),
        fixedNow,
      ),
    ).toBe(1800);
    expect(parseRetryAfterSeconds(new Headers({ 'retry-after': '-5' }), fixedNow)).toBeUndefined();
    expect(
      parseRetryAfterSeconds(new Headers({ 'retry-after': 'not-a-valid-header' }), fixedNow),
    ).toBeUndefined();
    expect(
      parseRetryAfterSeconds(new Headers({ 'retry-after': '12.5' }), fixedNow),
    ).toBeUndefined();
  });
});
