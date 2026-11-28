// HTTP plumbing for every serverless endpoint: strict JSON, same-origin
// checks, body limits, bounded errors and no-store responses.

import { ApiError, StoreUnavailableError } from './errors';
import { allowedOrigins } from './env';
import { readToken as readBearerToken } from './tokens';

interface ErrorBody {
  error: {
    code: string;
    message: string;
    retryAt?: number;
    scope?: string;
    requestId?: string;
  };
}

function requestId(request: Request): string {
  const supplied = request.headers.get('x-vercel-id')?.trim() ?? '';
  if (/^[A-Za-z0-9:_-]{1,120}$/.test(supplied)) return supplied;
  try {
    return crypto.randomUUID();
  } catch {
    return 'request';
  }
}

function commonHeaders(): Headers {
  const headers = new Headers();
  headers.set('Cache-Control', 'no-store, max-age=0');
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('Referrer-Policy', 'no-referrer');
  headers.set('Vary', 'Origin');
  headers.set('Cross-Origin-Resource-Policy', 'same-origin');
  headers.set(
    'Content-Security-Policy',
    "default-src 'none'; base-uri 'none'; frame-ancestors 'none'",
  );
  return headers;
}

export function json(data: unknown, status = 200): Response {
  const headers = commonHeaders();
  headers.set('Content-Type', 'application/json; charset=utf-8');
  return new Response(JSON.stringify(data), { status, headers });
}

export function empty(status = 204): Response {
  return new Response(null, { status, headers: commonHeaders() });
}

function errorResponse(error: unknown, id: string): Response {
  let status = 500;
  let code = 'server_error';
  let message = 'Something went wrong. Try again.';
  let retryAt: number | undefined;
  let scope: string | undefined;

  if (error instanceof ApiError) {
    status = error.status;
    code = error.code;
    message = error.message;
    retryAt = error.retryAt;
    scope = error.scope;
  } else if (error instanceof StoreUnavailableError) {
    status = 503;
    code = 'service_unavailable';
    message = 'The room service is offline. Try again in a moment.';
  } else {
    console.error('[solo-api]', id, error instanceof Error ? error.message : 'unknown error');
  }

  const body: ErrorBody = {
    error: {
      code,
      message,
      ...(retryAt ? { retryAt } : {}),
      ...(scope ? { scope } : {}),
      requestId: id,
    },
  };
  const headers = commonHeaders();
  headers.set('Content-Type', 'application/json; charset=utf-8');
  headers.set('X-Request-Id', id);
  if (retryAt) {
    const seconds = Math.max(1, Math.ceil((retryAt - Date.now()) / 1000));
    headers.set('Retry-After', String(seconds));
  }
  return new Response(JSON.stringify(body), { status, headers });
}

/** Wrap a handler so no internal error, stack or upstream detail is exposed. */
export async function withApi(
  request: Request,
  handler: () => Promise<Response>,
): Promise<Response> {
  const id = requestId(request);
  let response: Response;
  try {
    response = await handler();
  } catch (error) {
    return errorResponse(error, id);
  }
  const headers = new Headers(response.headers);
  for (const [key, value] of commonHeaders()) headers.set(key, value);
  headers.set('X-Request-Id', id);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export function assertMethod(request: Request, allowed: string[]): void {
  const method = request.method.toUpperCase();
  if (allowed.includes(method)) return;
  throw new ApiError(405, 'method_not_allowed', 'That request method is not supported.');
}

/**
 * Reject cross-origin and cross-site writes. Solo does not use cookies, but a
 * malicious page must not be able to create rooms or change a queue with a
 * borrowed browser. A custom header plus an exact Origin check covers forms
 * and fetch alike.
 */
export function assertSameOrigin(request: Request): void {
  const method = request.method.toUpperCase();
  const fetchSite = request.headers.get('sec-fetch-site');
  if (fetchSite === 'cross-site') {
    throw new ApiError(403, 'forbidden', 'This request must come from Solo.');
  }

  const origin = request.headers.get('origin');
  if (!origin) {
    if (method === 'GET' || method === 'HEAD') return;
    throw new ApiError(403, 'forbidden', 'This request must come from Solo.');
  }
  if (origin === 'null') {
    throw new ApiError(403, 'forbidden', 'This request must come from Solo.');
  }

  let originValue = '';
  try {
    originValue = new URL(origin).origin;
  } catch {
    throw new ApiError(403, 'forbidden', 'This request must come from Solo.');
  }

  let expected = '';
  try {
    expected = new URL(request.url).origin;
  } catch {
    throw new ApiError(403, 'forbidden', 'This request must come from Solo.');
  }

  const allowed = new Set([expected, ...allowedOrigins()]);
  if (!allowed.has(originValue)) {
    throw new ApiError(403, 'forbidden', 'This request must come from Solo.');
  }

  if (method !== 'GET' && method !== 'HEAD') {
    if (request.headers.get('x-solo-client') !== 'web') {
      throw new ApiError(403, 'forbidden', 'This request must come from Solo.');
    }
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isJsonContentType(value: string): boolean {
  return /^application\/json(?:\s*;|$)/i.test(value);
}

/** Read a bounded JSON object. Invalid UTF-8 and non-objects are rejected. */
export async function readJson(
  request: Request,
  maxBytes = 8192,
): Promise<Record<string, unknown>> {
  const contentType = request.headers.get('content-type') ?? '';
  if (!isJsonContentType(contentType)) {
    throw new ApiError(415, 'invalid_request', 'Send this request as JSON.');
  }

  const declared = Number(request.headers.get('content-length') ?? '0');
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new ApiError(413, 'invalid_request', 'That request is too large.');
  }

  if (!request.body) return {};

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new ApiError(413, 'invalid_request', 'That request is too large.');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  if (!total) return {};

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }

  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new ApiError(400, 'invalid_request', 'That request could not be read.');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new ApiError(400, 'invalid_request', 'That request could not be read.');
  }
  if (!isRecord(parsed)) {
    throw new ApiError(400, 'invalid_request', 'That request could not be read.');
  }
  return parsed;
}

export function readToken(request: Request): string | null {
  return readBearerToken(request);
}

/** A short, clean string from an untrusted body field. */
export function bodyString(
  body: Record<string, unknown>,
  key: string,
  maxLength: number,
): string {
  const value = body[key];
  if (typeof value !== 'string') return '';
  return value
    .slice(0, Math.max(1, maxLength))
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, '')
    .trim();
}
