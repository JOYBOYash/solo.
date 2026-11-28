// YouTube client. Public deployments talk to Solo's server proxy, so the
// shared Google key never ships to the browser. Self-hosted copies can opt
// into a personal key with VITE_ALLOW_PERSONAL_KEYS=1.
//
// Playback itself uses the official YouTube IFrame Player and never touches
// the Data API (see youtube-player.ts).

import type { YouTubeTrack } from './playback';
import { allowPersonalSources } from './deployment';
import { isRecord, httpsUrl, number, text, youtubeVideoId } from './security';

const KEY_STORAGE = 'solo.youtubeKey';
const KEY_PREFIX = 'AIza';
const API = 'https://www.googleapis.com/youtube/v3';
const PROXY = '/api/youtube';

// A self-hosted copy with its own API deployment can set this flag so the
// browser uses the proxy instead of asking for a key.
const FORCE_PROXY = import.meta.env.VITE_YOUTUBE_PROXY === '1';

export class YouTubeApiError extends Error {
  readonly status: number;
  readonly reason: string;

  constructor(message: string, status = 0, reason = '') {
    super(message);
    this.name = 'YouTubeApiError';
    this.status = status;
    this.reason = reason;
  }
}

/**
 * A 429-style limit from the shared deployment: an abusive address is blocked
 * for about an hour, the shared minute budget is busy, or the daily quota is
 * spent. `retryAt` is an epoch millisecond timestamp when it is known.
 */
export class YouTubeLimitError extends YouTubeApiError {
  readonly retryAt: number;
  readonly scope: string;

  constructor(message: string, retryAt: number, scope: string) {
    super(message, 429, 'limit');
    this.name = 'YouTubeLimitError';
    this.retryAt = retryAt;
    this.scope = scope;
  }
}

/** Google API keys start with AIza and are about 39 characters long. */
export function looksLikeYouTubeKey(key: string): boolean {
  const value = key.trim();
  return value.startsWith(KEY_PREFIX) && value.length >= 35 && value.length <= 60;
}

/**
 * A proxy is expected on public deployments or on a self-hosted copy that
 * opted in. Development builds without the flag keep the personal-key flow,
 * but still fall back to the local proxy when no browser key is stored.
 */
export function usesYouTubeProxy(): boolean {
  return !allowPersonalSources() || FORCE_PROXY;
}

function storedYouTubeKey(): string | null {
  if (!allowPersonalSources()) return null;
  try {
    const key = localStorage.getItem(KEY_STORAGE)?.trim() ?? '';
    return looksLikeYouTubeKey(key) ? key : null;
  } catch {
    return null;
  }
}

export function getYouTubeKey(): string | null {
  return storedYouTubeKey();
}

export function hasPersonalYouTubeKey(): boolean {
  return Boolean(storedYouTubeKey());
}

/** True when search/trending has a configured route on this copy. */
export function hasYouTubeSource(): boolean {
  return usesYouTubeProxy() || Boolean(storedYouTubeKey());
}

/** True when this deployment hides personal keys and uses the shared proxy. */
export function hasSharedYouTube(): boolean {
  return usesYouTubeProxy();
}

/** Store a browser key. Returns false when the value does not look valid. */
export function setYouTubeKey(key: string): boolean {
  if (!allowPersonalSources()) return false;
  const value = key.trim();
  if (!looksLikeYouTubeKey(value)) return false;
  try {
    localStorage.setItem(KEY_STORAGE, value);
    return true;
  } catch {
    return false;
  }
}

export function clearYouTubeKey(): void {
  try {
    localStorage.removeItem(KEY_STORAGE);
  } catch {
    /* storage disabled */
  }
}

function timeoutSignal(): AbortSignal | undefined {
  try {
    return AbortSignal.timeout(15_000);
  } catch {
    return undefined;
  }
}

interface ProxyErrorBody {
  error?: {
    code?: string;
    message?: string;
    retryAt?: number;
    scope?: string;
  };
}

interface ErrorPayload {
  error?: {
    code?: number;
    message?: string;
    errors?: { reason?: string }[];
  };
}

interface SearchItem {
  id?: { videoId?: string };
  snippet?: Snippet;
}

interface Snippet {
  title?: string;
  channelTitle?: string;
  thumbnails?: Record<string, { url?: string } | undefined>;
}

interface VideoItem {
  id?: string;
  snippet?: Snippet;
  contentDetails?: { duration?: string };
  status?: { embeddable?: boolean; privacyStatus?: string };
}

function parseTracks(value: unknown, max = 50): YouTubeTrack[] | null {
  if (!isRecord(value) || !Array.isArray(value.tracks)) return null;
  if (value.tracks.length > max) return null;
  const tracks: YouTubeTrack[] = [];
  for (const entry of value.tracks) {
    if (!isRecord(entry)) return null;
    const id = youtubeVideoId(entry.id);
    const name = text(entry.name, 300);
    if (!id || !name) return null;
    tracks.push({
      id,
      name,
      artist: text(entry.artist, 200) || 'YouTube',
      artworkUrl:
        httpsUrl(entry.artworkUrl) ?? `https://i.ytimg.com/vi/${id}/hqdefault.jpg`,
      durationMs: number(entry.durationMs, 0, 0, 86_400_000),
    });
  }
  return tracks;
}

async function proxyJson(path: 'search' | 'trending', params: URLSearchParams): Promise<unknown> {
  const url = new URL(`${PROXY}/${path}`, location.origin);
  for (const [key, value] of params) url.searchParams.set(key, value);

  let response: Response;
  try {
    response = await fetch(url, {
      cache: 'no-store',
      credentials: 'omit',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
      headers: { Accept: 'application/json' },
      signal: timeoutSignal(),
    });
  } catch {
    throw new YouTubeApiError(
      'Could not reach Solo. Check your connection, then try again.',
    );
  }

  const contentType = response.headers.get('content-type') ?? '';
  const looksJson = /^application\/json(?:;|$)/i.test(contentType);
  if (!looksJson) {
    // A static host may answer /api/* with index.html or a plain 404. That is
    // a missing proxy, not a YouTube failure.
    const missing =
      response.status === 200 ||
      response.status === 404 ||
      response.status === 405 ||
      response.status === 501;
    throw new YouTubeApiError(
      missing
        ? allowPersonalSources()
          ? 'YouTube search is not available from this copy of Solo. Add your own Google key in YouTube settings.'
          : 'YouTube is not configured on this deployment.'
        : 'YouTube is taking a break. Try again in a moment.',
      missing ? 503 : response.status,
      missing ? 'proxy_missing' : 'proxy_error',
    );
  }

  let payload: unknown = null;
  try {
    payload = await response.json();
  } catch {
    throw new YouTubeApiError('YouTube returned an unexpected response. Try again.');
  }

  if (!response.ok) {
    let message = '';
    let retryAt = 0;
    let scope = '';
    if (isRecord(payload)) {
      const body = payload as ProxyErrorBody;
      message = text(body.error?.message, 240);
      retryAt = number(body.error?.retryAt, 0, 0, Date.now() + 7 * 24 * 3600_000);
      scope = text(body.error?.scope, 20);
    }
    if (response.status === 429) {
      throw new YouTubeLimitError(
        message || 'YouTube is resting for a moment. Try again shortly.',
        retryAt,
        scope || 'limit',
      );
    }
    throw new YouTubeApiError(
      message || 'YouTube could not complete that request. Try again.',
      response.status,
      'proxy_error',
    );
  }

  return payload;
}

async function proxyTracks(
  path: 'search' | 'trending',
  params: URLSearchParams,
): Promise<YouTubeTrack[]> {
  const payload = await proxyJson(path, params);
  const tracks = parseTracks(payload);
  if (!tracks) {
    throw new YouTubeApiError('YouTube returned an unexpected response. Try again.');
  }
  return tracks;
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
};

/** Decode the small HTML entity set YouTube uses in titles, as inert text. */
function decodeEntities(value: string): string {
  return value
    .slice(0, 5000)
    .replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (match, entity: string) => {
      if (entity.startsWith('#')) {
        const hex = entity[1]?.toLowerCase() === 'x';
        const code = Number.parseInt(entity.slice(hex ? 2 : 1), hex ? 16 : 10);
        if (
          !Number.isInteger(code) ||
          code <= 0 ||
          code > 0x10ffff ||
          (code >= 0xd800 && code <= 0xdfff) ||
          (code < 0x20 && code !== 0x09 && code !== 0x0a)
        ) {
          return '';
        }
        return String.fromCodePoint(code);
      }
      return NAMED_ENTITIES[entity.toLowerCase()] ?? match;
    })
    .slice(0, 300);
}

function cleanChannel(name: string): string {
  return decodeEntities(name)
    .replace(/\s*-\s*Topic$/i, '')
    .replace(/VEVO$/i, '')
    .trim();
}

/** Parse an ISO-8601 duration such as PT1H2M3S. */
export function parseYouTubeDuration(value: string | undefined): number {
  if (!value) return 0;
  const match = /^P(?:(\d+)D)?T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?$/.exec(value);
  if (!match) return 0;
  const [, days, hours, minutes, seconds] = match;
  const ms =
    Number(days ?? 0) * 86400 +
    Number(hours ?? 0) * 3600 +
    Number(minutes ?? 0) * 60 +
    Number(seconds ?? 0);
  return Math.round(number(ms * 1000, 0, 0, 86_400_000));
}

function toTrack(item: VideoItem | SearchItem, fallbackId?: string): YouTubeTrack | null {
  const rawId = 'id' in item && typeof item.id === 'string' ? item.id : fallbackId;
  const id = youtubeVideoId(rawId);
  const snippet = item.snippet;
  const title = text(snippet?.title, 300);
  if (!id || !title) return null;
  const thumbs = snippet?.thumbnails ?? {};
  const candidate =
    thumbs.maxres?.url ??
    thumbs.high?.url ??
    thumbs.medium?.url ??
    thumbs.default?.url;
  return {
    id,
    name: decodeEntities(title),
    artist: cleanChannel(text(snippet?.channelTitle, 200) || 'YouTube'),
    artworkUrl: httpsUrl(candidate) ?? `https://i.ytimg.com/vi/${id}/hqdefault.jpg`,
    durationMs: 'contentDetails' in item ? parseYouTubeDuration(item.contentDetails?.duration) : 0,
  };
}

function friendlyDirectError(status: number, payload: ErrorPayload): YouTubeApiError {
  const reason = text(payload.error?.errors?.[0]?.reason, 80);
  const raw = text(payload.error?.message, 200);
  if (reason === 'quotaExceeded' || reason === 'dailyLimitExceeded' || /quota/i.test(raw)) {
    return new YouTubeApiError(
      'This key has used its free daily YouTube quota. Wait for the quota to reset, or use another key.',
      status,
      reason,
    );
  }
  if (
    status === 400 &&
    (reason === 'keyInvalid' || reason === 'API_KEY_INVALID' || /api key not valid/i.test(raw))
  ) {
    return new YouTubeApiError(
      'Google rejected that API key. Copy the whole key from Google Cloud and try again.',
      status,
      reason,
    );
  }
  if (reason === 'accessNotConfigured' || /has not been used|is disabled|not enabled/i.test(raw)) {
    return new YouTubeApiError(
      'YouTube Data API v3 is not enabled for this key. Enable it in Google Cloud, then try again.',
      status,
      reason,
    );
  }
  if (reason === 'ipRefererBlocked' || reason === 'forbidden' || /referer|restricted/i.test(raw)) {
    return new YouTubeApiError(
      'This key is restricted to another website or address. Check the key restrictions in Google Cloud.',
      status,
      reason,
    );
  }
  if (status === 429) {
    return new YouTubeApiError('YouTube is rate-limiting this key. Try again in a moment.', status, reason);
  }
  return new YouTubeApiError(
    raw || 'YouTube could not complete the request. Try again.',
    status,
    reason,
  );
}

async function directApi<T>(path: 'search' | 'videos', params: Record<string, string>): Promise<T> {
  const key = storedYouTubeKey();
  if (!key) {
    throw new YouTubeApiError(
      'Add your YouTube API key to search for music.',
      401,
      'missingKey',
    );
  }
  const url = new URL(`${API}/${path}`);
  url.searchParams.set('key', key);
  for (const [name, value] of Object.entries(params)) {
    if (value) url.searchParams.set(name, value);
  }

  let response: Response;
  try {
    response = await fetch(url, {
      cache: 'no-store',
      credentials: 'omit',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
      signal: timeoutSignal(),
    });
  } catch {
    throw new YouTubeApiError(
      'Could not reach YouTube. Check your connection or content blocker, then try again.',
    );
  }

  if (!response.ok) {
    let payload: ErrorPayload = {};
    try {
      const data: unknown = await response.json();
      if (isRecord(data)) payload = data as ErrorPayload;
    } catch {
      /* non-JSON error body */
    }
    throw friendlyDirectError(response.status, payload);
  }
  try {
    return (await response.json()) as T;
  } catch {
    throw new YouTubeApiError('YouTube returned an unexpected response. Try again.');
  }
}

/** A single videos.list call adds durations and confirms embeddability. */
async function withDirectDetails(tracks: YouTubeTrack[]): Promise<YouTubeTrack[]> {
  if (!tracks.length) return tracks;
  const ids = tracks.slice(0, 50).map((track) => track.id);
  const details = await directApi<{ items?: VideoItem[] }>('videos', {
    part: 'contentDetails,status',
    id: ids.join(','),
    maxResults: '50',
  });
  const byId = new Map<string, VideoItem>();
  for (const item of Array.isArray(details.items) ? details.items : []) {
    const id = youtubeVideoId(item.id);
    if (id) byId.set(id, item);
  }
  const usable: YouTubeTrack[] = [];
  for (const track of tracks) {
    const item = byId.get(track.id);
    if (item?.status?.embeddable === false) continue;
    if (item?.status?.privacyStatus && item.status.privacyStatus !== 'public') continue;
    usable.push({
      ...track,
      durationMs: parseYouTubeDuration(item?.contentDetails?.duration) || track.durationMs,
    });
  }
  return usable;
}

function clampLimit(limit: number): number {
  return Math.min(30, Math.max(1, Math.floor(number(limit, 24, 1, 30))));
}

function shouldUseProxy(): boolean {
  return usesYouTubeProxy() || !storedYouTubeKey();
}

async function directSearch(query: string, limit: number): Promise<YouTubeTrack[]> {
  const result = await directApi<{ items?: SearchItem[] }>('search', {
    part: 'snippet',
    type: 'video',
    videoCategoryId: '10',
    videoEmbeddable: 'true',
    videoSyndicated: 'true',
    safeSearch: 'strict',
    maxResults: String(limit),
    q: query,
    relevanceLanguage: text(navigator.language?.split('-')[0], 12) || 'en',
  });
  const tracks = (Array.isArray(result.items) ? result.items : [])
    .slice(0, 50)
    .map((item) => toTrack(item, item.id?.videoId))
    .filter((track): track is YouTubeTrack => Boolean(track));
  return withDirectDetails(tracks.slice(0, limit));
}

async function directTrending(limit: number): Promise<YouTubeTrack[]> {
  const result = await directApi<{ items?: VideoItem[] }>('videos', {
    part: 'snippet,contentDetails,status',
    chart: 'mostPopular',
    videoCategoryId: '10',
    maxResults: String(limit),
  });
  return (Array.isArray(result.items) ? result.items : [])
    .slice(0, 50)
    .filter((item) => item.status?.embeddable !== false)
    .map((item) => toTrack(item))
    .filter((track): track is YouTubeTrack => Boolean(track));
}

export async function searchYouTube(query: string, limit = 24): Promise<YouTubeTrack[]> {
  const q = text(query, 200);
  if (!q) return [];
  const size = clampLimit(limit);

  if (shouldUseProxy()) {
    const params = new URLSearchParams({
      q,
      limit: String(size),
      lang: text(navigator.language?.split('-')[0], 12) || 'en',
    });
    try {
      return await proxyTracks('search', params);
    } catch (error) {
      if (
        allowPersonalSources() &&
        storedYouTubeKey() &&
        error instanceof YouTubeApiError &&
        error.reason === 'proxy_missing'
      ) {
        return directSearch(q, size);
      }
      throw error;
    }
  }
  return directSearch(q, size);
}

export async function trendingYouTube(limit = 24): Promise<YouTubeTrack[]> {
  const size = clampLimit(limit);
  if (shouldUseProxy()) {
    const params = new URLSearchParams({ limit: String(size) });
    try {
      return await proxyTracks('trending', params);
    } catch (error) {
      if (
        allowPersonalSources() &&
        storedYouTubeKey() &&
        error instanceof YouTubeApiError &&
        error.reason === 'proxy_missing'
      ) {
        return directTrending(size);
      }
      throw error;
    }
  }
  return directTrending(size);
}
