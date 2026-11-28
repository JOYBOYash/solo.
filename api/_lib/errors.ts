// API error types shared by the proxy and room handlers.

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryAt?: number;
  readonly scope?: string;

  constructor(
    status: number,
    code: string,
    message: string,
    options?: { retryAt?: number; scope?: string },
  ) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.retryAt = options?.retryAt;
    this.scope = options?.scope;
  }
}

export class StoreUnavailableError extends Error {
  constructor(message = 'The room service is offline.') {
    super(message);
    this.name = 'StoreUnavailableError';
  }
}
