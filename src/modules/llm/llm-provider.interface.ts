export interface LlmModelProbeResult {
  available: boolean;
  provider: string;
  model: string;
  latencyMs: number;
  errorCode?: string;
  errorMessage?: string;
  retryable?: boolean;
  retryAfterSeconds?: number;
}

export interface LlmReviewGenerationRequest {
  model: string;
  systemInstruction: string;
  input: string;
  maxOutputTokens: number;
  timeoutMs: number;
  signal?: AbortSignal;
}

export interface LlmProviderTokenUsage {
  inputTokens?: number;
  outputTokens?: number;
  thoughtTokens?: number;
  totalTokens?: number;
}

export interface LlmReviewGenerationResult {
  provider: string;
  model: string;
  rawText: string;
  interactionStatus: string;
  latencyMs: number;
  tokenUsage?: LlmProviderTokenUsage;
}

/**
 * Provider-agnostic interface decoupling authorization, budgeting, prompt construction,
 * validation, and orchestration from any specific LLM SDK implementation.
 */
export interface LlmReviewProvider {
  readonly providerName: string;

  /**
   * Performs a metadata/reachability check for the configured model without issuing
   * full repository review inference or claiming live generation quota guarantees.
   */
  verifyModelAvailability(params: {
    model: string;
    timeoutMs: number;
    signal?: AbortSignal;
  }): Promise<LlmModelProbeResult>;

  /**
   * Executes a single stateless structured-output code review call using strict system
   * instruction separation and untrusted input boundaries.
   */
  generateStructuredReview(request: LlmReviewGenerationRequest): Promise<LlmReviewGenerationResult>;
}
