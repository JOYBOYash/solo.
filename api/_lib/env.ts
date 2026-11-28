// Runtime configuration for the serverless API.
//
// Production must fail closed. The in-memory store and a temporary local
// secret are only available for loopback development, never on a deployment.

import { ApiError } from './errors';

type EnvMap = Record<string, string | undefined>;

interface ProcessLike {
  env?: EnvMap;
}

function rawEnv(): EnvMap {
  const proc = (globalThis as typeof globalThis & { process?: ProcessLike }).process;
  return proc?.env ?? {};
}

export function env(name: string): string {
  return (rawEnv()[name] ?? '').trim();
}

export function isDeployed(): boolean {
  return (
    env('VERCEL') === '1' ||
    Boolean(env('VERCEL_ENV')) ||
    Boolean(env('CF_PAGES')) ||
    Boolean(env('NETLIFY'))
  );
}

/** True only for a genuinely local request, not a spoofed Host header. */
export function isLocalRequest(request: Request): boolean {
  if (isDeployed()) return false;
  if (request.headers.get('x-vercel-id')) return false;
  let hostname = '';
  try {
    hostname = new URL(request.url).hostname;
  } catch {
    return false;
  }
  return (
    hostname === 'localhost' ||
    hostname === '127.0.0.1' ||
    hostname === '::1' ||
    hostname === '[::1]'
  );
}

let devSecret = '';

/**
 * The HMAC pepper for IP hashes, room tokens and cache keys. A production
 * deployment must set SOLO_SERVER_SECRET. Local development gets a random,
 * per-process value so no weak constant is ever deployed.
 */
export function getServerSecret(request: Request): string {
  const configured = env('SOLO_SERVER_SECRET');
  if (configured.length >= 32 && configured.length <= 200) return configured;
  if (configured) {
    throw new ApiError(
      503,
      'not_configured',
      'The room service is not configured correctly.',
    );
  }
  if (!isLocalRequest(request)) {
    throw new ApiError(
      503,
      'not_configured',
      'The room service is not configured.',
    );
  }
  if (!devSecret) {
    const bytes = new Uint8Array(32);
    crypto.getRandomValues(bytes);
    devSecret = Array.from(bytes)
      .map((byte) => byte.toString(16).padStart(2, '0'))
      .join('');
  }
  return devSecret;
}

export interface StoreConfig {
  url: string;
  token: string;
}

function safeStoreUrl(value: string): string | null {
  try {
    const url = new URL(value);
    if (url.username || url.password) return null;
    const loopback =
      url.hostname === '127.0.0.1' ||
      url.hostname === 'localhost' ||
      url.hostname === '[::1]';
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
      return null;
    }
    return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
  } catch {
    return null;
  }
}

/** Upstash Redis or Vercel KV REST credentials, if configured. */
export function storeConfig(): StoreConfig | null {
  const url =
    env('UPSTASH_REDIS_REST_URL') ||
    env('KV_REST_API_URL') ||
    env('SOLO_REDIS_REST_URL');
  const token =
    env('UPSTASH_REDIS_REST_TOKEN') ||
    env('KV_REST_API_TOKEN') ||
    env('SOLO_REDIS_REST_TOKEN');
  if (!url && !token) return null;
  if (!url || !token || token.length > 1024) {
    throw new ApiError(
      503,
      'not_configured',
      'The room service is not configured correctly.',
    );
  }
  const safeUrl = safeStoreUrl(url);
  if (!safeUrl) {
    throw new ApiError(
      503,
      'not_configured',
      'The room service is not configured correctly.',
    );
  }
  return { url: safeUrl, token };
}

export function youtubeApiKey(): string {
  const key = env('YOUTUBE_API_KEY');
  if (!/^AIza[A-Za-z0-9_-]{30,60}$/.test(key)) {
    throw new ApiError(
      503,
      'not_configured',
      'YouTube is not configured on this deployment.',
    );
  }
  return key;
}

export function youtubeDailyUnitBudget(): number {
  const parsed = Number.parseInt(env('YOUTUBE_DAILY_UNIT_BUDGET'), 10);
  if (!Number.isFinite(parsed)) return 9500;
  return Math.min(1_000_000, Math.max(1000, parsed));
}

/** Optional comma-separated extra origins for unusual proxy deployments. */
export function allowedOrigins(): string[] {
  const raw = env('SOLO_ALLOWED_ORIGINS');
  if (!raw) return [];
  const out: string[] = [];
  for (const part of raw.split(',')) {
    const value = part.trim();
    if (!value) continue;
    try {
      const url = new URL(value);
      if (url.username || url.password) continue;
      const loopback =
        url.hostname === '127.0.0.1' ||
        url.hostname === 'localhost' ||
        url.hostname === '[::1]';
      // Plain HTTP is only acceptable for a loopback self-hosted copy. A
      // deployed origin must be HTTPS.
      if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
        continue;
      }
      out.push(url.origin);
    } catch {
      /* ignore malformed entries */
    }
  }
  return out;
}
