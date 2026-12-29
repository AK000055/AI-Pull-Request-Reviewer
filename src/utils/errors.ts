export interface AppErrorOptions {
  statusCode?: number;
  code?: string;
  isRetryable?: boolean;
  exposeMessage?: boolean;
  cause?: unknown;
}

export class AppError extends Error {
  public readonly statusCode: number;
  public readonly code: string;
  public readonly isRetryable: boolean;
  public readonly exposeMessage: boolean;

  constructor(message: string, options: AppErrorOptions = {}) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = new.target.name;
    this.statusCode = options.statusCode ?? 500;
    this.code = options.code ?? 'INTERNAL_ERROR';
    this.isRetryable = options.isRetryable ?? false;
    this.exposeMessage = options.exposeMessage ?? false;
  }
}

export class ValidationError extends AppError {
  constructor(message: string, cause?: unknown) {
    super(message, {
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      isRetryable: false,
      exposeMessage: true,
      cause,
    });
  }
}

export class UnauthorizedError extends AppError {
  constructor(message = 'Authentication failed', cause?: unknown) {
    super(message, {
      statusCode: 401,
      code: 'UNAUTHORIZED',
      isRetryable: false,
      exposeMessage: true,
      cause,
    });
  }
}

export class ForbiddenError extends AppError {
  constructor(message = 'Access forbidden', cause?: unknown) {
    super(message, {
      statusCode: 403,
      code: 'FORBIDDEN',
      isRetryable: false,
      exposeMessage: true,
      cause,
    });
  }
}

export class NotFoundError extends AppError {
  constructor(message = 'Resource not found', cause?: unknown) {
    super(message, {
      statusCode: 404,
      code: 'NOT_FOUND',
      isRetryable: false,
      exposeMessage: true,
      cause,
    });
  }
}

export class ConfigurationError extends AppError {
  constructor(message: string, cause?: unknown) {
    super(message, {
      statusCode: 500,
      code: 'CONFIGURATION_ERROR',
      isRetryable: false,
      exposeMessage: false,
      cause,
    });
  }
}

export class ServiceUnavailableError extends AppError {
  constructor(message = 'Service temporarily unavailable', cause?: unknown) {
    super(message, {
      statusCode: 503,
      code: 'SERVICE_UNAVAILABLE',
      isRetryable: true,
      exposeMessage: true,
      cause,
    });
  }
}

export class RetryableError extends AppError {
  constructor(message: string, code = 'RETRYABLE_ERROR', cause?: unknown) {
    super(message, {
      statusCode: 503,
      code,
      isRetryable: true,
      exposeMessage: false,
      cause,
    });
  }
}

export class NonRetryableError extends AppError {
  constructor(message: string, code = 'NON_RETRYABLE_ERROR', statusCode = 422, cause?: unknown) {
    super(message, {
      statusCode,
      code,
      isRetryable: false,
      exposeMessage: false,
      cause,
    });
  }
}

export class RateLimitError extends AppError {
  public readonly retryAfterSeconds: number | undefined;

  constructor(message = 'Rate limit exceeded', retryAfterSeconds?: number, cause?: unknown) {
    super(message, {
      statusCode: 429,
      code: 'RATE_LIMIT_EXCEEDED',
      isRetryable: true,
      exposeMessage: true,
      cause,
    });
    this.retryAfterSeconds = retryAfterSeconds;
  }
}
