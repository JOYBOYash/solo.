// WebCrypto helpers for per-deployment secrets, IP hashing, room tokens and
// display codes. This runs on the Edge runtime, so it deliberately uses only
// standard Web APIs.

import { ApiError } from './errors';
import { env, getServerSecret } from './env';

const encoder = new TextEncoder();
const keyCache = new Map<string, Promise<CryptoKey>>();

function hmacKey(secret: string, purpose: string): Promise<CryptoKey> {
  const cacheKey = `${purpose}:${secret}`;
  const cached = keyCache.get(cacheKey);
  if (cached) return cached;
  const promise = crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  keyCache.set(cacheKey, promise);
  return promise;
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function base64UrlToBytes(value: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) return null;
  try {
    const padded = value.replace(/-/g, '+').replace(/_/g, '/');
    const binary = atob(padded.padEnd(Math.ceil(padded.length / 4) * 4, '='));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    return null;
  }
}

async function hmac(secret: string, purpose: string, message: string): Promise<string> {
  const key = await hmacKey(secret, purpose);
  const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(message));
  return bytesToBase64Url(new Uint8Array(signature));
}

/** A stable, peppered key for an IP address; the raw IP is never stored. */
export async function hashIp(request: Request): Promise<string> {
  const secret = getServerSecret(request);
  const ip = clientIp(request);
  return hmac(secret, 'solo-ip-v1', ip);
}

/** Hash a room member token so a Redis dump does not expose live sessions. */
export async function hashMemberToken(
  request: Request,
  code: string,
  token: string,
): Promise<string> {
  const secret = getServerSecret(request);
  return hmac(secret, 'solo-room-token-v1', `${code}:${token}`);
}

export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(value));
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
}

function validIpv4(value: string): boolean {
  const parts = value.split('.');
  if (parts.length !== 4) return false;
  return parts.every((part) => {
    if (!/^\d{1,3}$/.test(part)) return false;
    const n = Number(part);
    return n >= 0 && n <= 255 && String(n) === part.replace(/^0+(?=\d)/, '');
  });
}

function validIpv6(value: string): boolean {
  if (value.length < 2 || value.length > 45) return false;
  if (!/^[0-9A-Fa-f:.]+$/.test(value)) return false;
  if (!value.includes(':')) return false;
  // Reject zone identifiers and embedded credentials/ports.
  if (value.includes('%') || value.includes('/')) return false;
  return true;
}

function firstValidIp(raw: string | null): string {
  if (!raw) return '';
  for (const part of raw.split(',')) {
    const value = part.trim();
    if (validIpv4(value) || validIpv6(value)) return value;
  }
  return '';
}

/**
 * Resolve the client address from headers the hosting platform controls.
 *
 * On a deployment, only platform-specific headers are trusted. That prevents a
 * visitor from sending `X-Forwarded-For: 1.2.3.4` and escaping their own rate
 * limit. A self-hosted copy is expected to sit behind a reverse proxy that
 * overwrites X-Forwarded-For; the deployment docs say so.
 */
export function clientIp(request: Request): string {
  const candidates: string[] = [];
  if (env('CF_PAGES')) {
    // Cloudflare sets this at its edge; visitors cannot override it.
    candidates.push('cf-connecting-ip', 'x-forwarded-for');
  } else if (env('VERCEL') === '1' || env('VERCEL_ENV')) {
    // Vercel overwrites x-vercel-forwarded-for. x-forwarded-for is a fallback
    // for older runtimes.
    candidates.push('x-vercel-forwarded-for', 'x-forwarded-for');
  } else if (env('NETLIFY')) {
    candidates.push('x-nf-client-connection-ip', 'x-forwarded-for');
  } else {
    // Loopback development or a self-hosted reverse proxy.
    candidates.push('x-real-ip', 'x-forwarded-for', 'cf-connecting-ip', 'x-vercel-forwarded-for');
  }

  for (const name of candidates) {
    const value = firstValidIp(request.headers.get(name));
    if (value) return value;
  }
  return 'unknown';
}

export function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export function randomToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return bytesToBase64Url(bytes);
}

export function isMemberToken(value: unknown): value is string {
  if (typeof value !== 'string' || value.length !== 43) return false;
  const bytes = base64UrlToBytes(value);
  return Boolean(bytes && bytes.length === 32);
}

export function randomRoomCode(): string {
  const alphabet = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  let code = '';
  // 256 is divisible by 32, so masking with 31 is uniform.
  for (const byte of bytes) code += alphabet[byte & 31];
  return code;
}

export function requireToken(value: unknown): string {
  if (!isMemberToken(value)) {
    throw new ApiError(401, 'invalid_session', 'That room session is no longer valid.');
  }
  return value;
}
