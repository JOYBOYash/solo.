// Authorization Code flow with PKCE, fully client-side.
// Spotify requires: HTTPS redirect URIs (loopback http://127.0.0.1 is allowed),
// an exact redirect URI match, and a S256 code challenge.
//
// Tokens live in localStorage because Solo has no backend. That means a script
// injected into this origin could read them, so the app ships a strict CSP,
// avoids HTML injection, validates every external response, and keeps scopes
// minimal. See SECURITY.md for the residual risk and revocation steps.

import { getClientId, redirectUri, SPOTIFY_SCOPES } from './config';
import { isRecord, safeEqual } from './security';

const TOKEN_URL = 'https://accounts.spotify.com/api/token';
const AUTHORIZE_URL = 'https://accounts.spotify.com/authorize';
const PKCE_KEY = 'solo.pkce';
const TOKENS_KEY = 'solo.tokens';
const TOKEN_MIN_LENGTH = 10;
const TOKEN_MAX_LENGTH = 4096;

let refreshInFlight: Promise<string> | null = null;
let sessionEpoch = 0;

export interface Tokens {
  accessToken: string;
  refreshToken: string | null;
  /** Unix ms when the access token stops being usable (with safety margin). */
  expiresAt: number;
}

interface PkcePending {
  verifier: string;
  state: string;
}

interface TokenGrant {
  accessToken: string;
  refreshToken: string | null;
  expiresIn: number;
}

export class AuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AuthError';
  }
}

function base64url(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let str = '';
  for (const b of bytes) str += String.fromCharCode(b);
  return btoa(str).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function randomString(byteLength: number): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return base64url(bytes.buffer);
}

function requestSignal(): AbortSignal | undefined {
  try {
    return AbortSignal.timeout(20_000);
  } catch {
    return undefined;
  }
}

/** Access and refresh tokens are opaque, URL-safe strings with no whitespace. */
function isTokenString(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length >= TOKEN_MIN_LENGTH &&
    value.length <= TOKEN_MAX_LENGTH &&
    !/[\s]/.test(value)
  );
}

function parseTokenGrant(value: unknown, previousRefresh: string | null): TokenGrant | null {
  if (!isRecord(value)) return null;
  const accessToken = value.access_token;
  if (!isTokenString(accessToken)) return null;

  const expiresIn =
    typeof value.expires_in === 'number' ? value.expires_in : Number(value.expires_in);
  if (!Number.isFinite(expiresIn) || expiresIn < 60 || expiresIn > 86_400) return null;

  let refreshToken = previousRefresh;
  if (value.refresh_token !== undefined && value.refresh_token !== null) {
    if (!isTokenString(value.refresh_token)) return null;
    refreshToken = value.refresh_token;
  }

  return { accessToken, refreshToken, expiresIn };
}

function removeStoredTokens(): void {
  try {
    localStorage.removeItem(TOKENS_KEY);
  } catch {
    /* storage disabled */
  }
}

export function getTokens(): Tokens | null {
  let raw: string | null;
  try {
    raw = localStorage.getItem(TOKENS_KEY);
  } catch {
    return null;
  }
  if (!raw) return null;

  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) throw new Error('invalid token record');
    const accessToken = parsed.accessToken;
    const refreshToken = parsed.refreshToken;
    const expiresAt = parsed.expiresAt;
    if (!isTokenString(accessToken)) throw new Error('invalid access token');
    if (refreshToken !== null && !isTokenString(refreshToken)) {
      throw new Error('invalid refresh token');
    }
    if (
      typeof expiresAt !== 'number' ||
      !Number.isFinite(expiresAt) ||
      expiresAt < 0 ||
      expiresAt > Date.now() + 366 * 24 * 60 * 60 * 1000
    ) {
      throw new Error('invalid expiry');
    }
    return { accessToken, refreshToken, expiresAt };
  } catch {
    // A hand-edited or corrupted record is not a session.
    removeStoredTokens();
    return null;
  }
}

function saveTokens(tokens: Tokens): void {
  try {
    localStorage.setItem(TOKENS_KEY, JSON.stringify(tokens));
  } catch {
    throw new AuthError('Solo could not save the Spotify session in this browser.');
  }
}

export function logout(): void {
  sessionEpoch++;
  refreshInFlight = null;
  removeStoredTokens();
  try {
    sessionStorage.removeItem(PKCE_KEY);
  } catch {
    /* storage disabled */
  }
}

export function isLoggedIn(): boolean {
  return getTokens() !== null;
}

/** Redirect the browser to Spotify's authorize page. */
export async function login(): Promise<void> {
  const clientId = getClientId();
  if (!clientId) throw new AuthError('No Spotify Client ID is configured yet.');
  if (typeof crypto === 'undefined' || !crypto.subtle || !crypto.getRandomValues) {
    throw new AuthError('This browser cannot start a secure Spotify sign-in.');
  }

  const verifier = randomString(96);
  const state = randomString(16);
  const hashed = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  const challenge = base64url(hashed);

  try {
    sessionStorage.setItem(PKCE_KEY, JSON.stringify({ verifier, state } satisfies PkcePending));
  } catch {
    throw new AuthError('Solo could not start sign-in because browser storage is unavailable.');
  }

  const params = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    scope: SPOTIFY_SCOPES,
    code_challenge_method: 'S256',
    code_challenge: challenge,
    redirect_uri: redirectUri(),
    state,
  });

  const authorize = new URL(AUTHORIZE_URL);
  authorize.search = params.toString();
  window.location.assign(authorize.href);
}

/** Only Spotify's own error identifiers are echoed back to the visitor. */
function friendlyAuthError(error: string): string {
  if (error === 'access_denied') {
    return 'Authorization was declined. Solo needs Spotify access to run your duets.';
  }
  if (error === 'invalid_client' || error === 'unauthorized_client') {
    return 'Spotify rejected this app configuration. Check the Client ID and redirect URI.';
  }
  return 'Spotify sign-in failed. Please try connecting again.';
}

function readPendingPkce(): PkcePending | null {
  let raw: string | null;
  try {
    raw = sessionStorage.getItem(PKCE_KEY);
    sessionStorage.removeItem(PKCE_KEY);
  } catch {
    return null;
  }
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return null;
    const verifier = parsed.verifier;
    const state = parsed.state;
    if (typeof verifier !== 'string' || !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) return null;
    if (typeof state !== 'string' || !/^[A-Za-z0-9_-]{16,128}$/.test(state)) return null;
    return { verifier, state };
  } catch {
    return null;
  }
}

/**
 * If the current URL is the OAuth callback, exchange the code for tokens,
 * clean the URL, and return true. Throws a friendly AuthError when Spotify
 * returned an error or the state check fails.
 */
export async function handleCallbackIfPresent(): Promise<boolean> {
  const url = new URL(window.location.href);
  const rawCode = url.searchParams.get('code');
  const rawState = url.searchParams.get('state');
  const rawError = url.searchParams.get('error');
  if (!rawCode && !rawError) return false;

  // Never keep OAuth material in the address bar or browser history.
  window.history.replaceState({}, '', url.origin + url.pathname);

  if (rawError) {
    throw new AuthError(friendlyAuthError(rawError));
  }

  const code = rawCode && /^[A-Za-z0-9._~+/=-]{8,2048}$/.test(rawCode) ? rawCode : null;
  const state = rawState && /^[A-Za-z0-9_-]{16,128}$/.test(rawState) ? rawState : null;
  if (!code || !state) {
    throw new AuthError('Sign-in could not be verified. Please try connecting again.');
  }

  const pending = readPendingPkce();
  if (!pending || !safeEqual(pending.state, state)) {
    throw new AuthError('Sign-in could not be verified. Please try connecting again.');
  }

  const clientId = getClientId();
  if (!clientId) throw new AuthError('No Spotify Client ID is configured yet.');

  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    redirect_uri: redirectUri(),
    client_id: clientId,
    code_verifier: pending.verifier,
  });

  let res: Response;
  try {
    res = await fetch(TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
      cache: 'no-store',
      credentials: 'omit',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
      signal: requestSignal(),
    });
  } catch {
    throw new AuthError('Could not reach Spotify. Check your connection and try again.');
  }

  if (!res.ok) {
    throw new AuthError(`Spotify rejected the sign-in (${res.status}). Please try again.`);
  }

  let payload: unknown;
  try {
    payload = await res.json();
  } catch {
    throw new AuthError('Spotify returned an unexpected sign-in response. Please try again.');
  }

  const previous = getTokens();
  const grant = parseTokenGrant(payload, previous?.refreshToken ?? null);
  if (!grant) {
    throw new AuthError('Spotify returned an invalid sign-in response. Please try again.');
  }

  sessionEpoch++;
  saveTokens({
    accessToken: grant.accessToken,
    refreshToken: grant.refreshToken,
    expiresAt: Date.now() + Math.max(1, grant.expiresIn - 60) * 1000,
  });
  return true;
}

/**
 * Returns a valid access token, refreshing silently when needed.
 *
 * `force` skips the expiry check and refreshes even if the stored token still
 * looks valid — used after Spotify rejects a token with 401. Concurrent callers
 * share one refresh request, which matters because Spotify rotates refresh
 * tokens.
 */
export async function ensureToken(force = false): Promise<string> {
  const tokens = getTokens();
  if (!force && tokens && Date.now() < tokens.expiresAt) return tokens.accessToken;
  if (!tokens?.refreshToken || !isTokenString(tokens.refreshToken)) {
    logout();
    throw new AuthError('Your Spotify session has ended. Please connect again.');
  }

  if (refreshInFlight) return refreshInFlight;

  const epoch = sessionEpoch;
  const refreshToken = tokens.refreshToken;
  refreshInFlight = (async () => {
    const clientId = getClientId();
    if (!clientId) throw new AuthError('No Spotify Client ID is configured.');

    const body = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
      client_id: clientId,
    });

    let res: Response;
    try {
      res = await fetch(TOKEN_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: body.toString(),
        cache: 'no-store',
        credentials: 'omit',
        redirect: 'error',
        referrerPolicy: 'no-referrer',
        signal: requestSignal(),
      });
    } catch {
      throw new AuthError('Could not reach Spotify. Check your connection and try again.');
    }

    // A logout (or a fresh sign-in) happened while this request was in flight.
    if (epoch !== sessionEpoch) {
      throw new AuthError('Your Spotify session changed. Please try again.');
    }

    if (!res.ok) {
      logout();
      throw new AuthError('Your Spotify session has expired. Please connect again.');
    }

    let payload: unknown;
    try {
      payload = await res.json();
    } catch {
      logout();
      throw new AuthError('Your Spotify session has expired. Please connect again.');
    }

    const grant = parseTokenGrant(payload, refreshToken);
    if (!grant) {
      logout();
      throw new AuthError('Your Spotify session has expired. Please connect again.');
    }

    saveTokens({
      accessToken: grant.accessToken,
      refreshToken: grant.refreshToken,
      expiresAt: Date.now() + Math.max(1, grant.expiresIn - 60) * 1000,
    });
    return grant.accessToken;
  })();

  try {
    return await refreshInFlight;
  } finally {
    refreshInFlight = null;
  }
}
