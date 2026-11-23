// YouTube Data API v3 client for search and trending music.
//
// A deployment can share one Google API key through VITE_YOUTUBE_API_KEY, so
// visitors search without any setup. The key is public (it ships in the static
// bundle) and the free quota is shared by everyone using that deployment. When
// no shared key exists, Solo falls back to a key stored in this browser for
// local development and self-hosted copies. Playback uses the official YouTube
// IFrame Player (see youtube-player.ts).

import type { YouTubeTrack } from './playback';
import { allowPersonalSources } from './deployment';
import { httpsUrl, number, text, youtubeVideoId } from './security';

const KEY_STORAGE = 'solo.youtubeKey';
const KEY_PREFIX = 'AIza';
const API = 'https://www.googleapis.com/youtube/v3';

// Vite reads the deployment environment at build time. Support the common
// naming variants so a key added as YOUTUBE_API_KEY / GOOGLE_API_KEY still works.
const ENV_KEY = (
  (typeof __SOLO_YOUTUBE_API_KEY__ === 'string' ? __SOLO_YOUTUBE_API_KEY__ : '') ||
  import.meta.env.VITE_YOUTUBE_API_KEY ||
  ''
).trim();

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

/** Google API keys start with AIza and are about 39 characters long. */
export function looksLikeYouTubeKey(key: string): boolean {
  const value = key.trim();
  return value.startsWith(KEY_PREFIX) && value.length >= 35 && value.length <= 60;
}

/** The shared key compiled into this deployment, if one is configured. */
export function deploymentYouTubeKey(): string | null {
  return looksLikeYouTubeKey(ENV_KEY) ? ENV_KEY : null;
}

export function hasDeploymentYouTubeKey(): boolean {
  return Boolean(deploymentYouTubeKey());
}

function storedYouTubeKey(): string | null {
  try {
    const key = localStorage.getItem(KEY_STORAGE)?.trim() ?? '';
    return looksLikeYouTubeKey(key) ? key : null;
  } catch {
    return null;
  }
}

export function getYouTubeKey(): string | null {
  const shared = deploymentYouTubeKey();
  if (shared) return shared;
  return allowPersonalSources() ? storedYouTubeKey() : null;
}

export function hasYouTubeKey(): boolean {
  return Boolean(getYouTubeKey());
}

/** Store a browser key. Returns false when the value does not look valid. */
export function setYouTubeKey(key: string): boolean {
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

interface ApiErrorPayload {
  error?: {
    code?: number;
    message?: string;
    errors?: { reason?: string }[];
  };
}

interface SearchItem {
  id?: { videoId?: string };
  snippet?: {
    title?: string;
    channelTitle?: string;
    thumbnails?: Record<string, { url?: string } | undefined>;
  };
}

interface VideoItem {
  id?: string;
  snippet?: SearchItem['snippet'];
  contentDetails?: { duration?: string };
  status?: { embeddable?: boolean; privacyStatus?: string };
}

function friendlyError(status: number, payload: ApiErrorPayload): YouTubeApiError {
  const reason = text(payload.error?.errors?.[0]?.reason, 80);
  const raw = text(payload.error?.message, 200);
  const shared = hasDeploymentYouTubeKey();

  if (
    status === 400 &&
    (reason === 'keyInvalid' || reason === 'API_KEY_INVALID' || /api key not valid/i.test(raw))
  ) {
    return new YouTubeApiError(
      shared
        ? 'YouTube is temporarily unavailable. Try again in a moment.'
        : 'Google rejected that API key. Copy the whole key from Google Cloud and try again.',
      status,
      reason,
    );
  }
  if (
    reason === 'accessNotConfigured' ||
    /has not been used|is disabled|not enabled/i.test(raw)
  ) {
    return new YouTubeApiError(
      shared
        ? 'YouTube is temporarily unavailable. Try again in a moment.'
        : 'YouTube Data API v3 is not enabled for this key. Enable it in Google Cloud, then try again.',
      status,
      reason,
    );
  }
  if (
    reason === 'quotaExceeded' ||
    reason === 'dailyLimitExceeded' ||
    /quota/i.test(raw)
  ) {
    return new YouTubeApiError(
      shared
        ? 'The shared free YouTube search is used up for today. Try again tomorrow.'
        : 'This key has used its free daily YouTube quota. Wait for the quota to reset, or use another key.',
      status,
      reason,
    );
  }
  if (
    reason === 'ipRefererBlocked' ||
    reason === 'forbidden' ||
    /referer|referrer|restricted/i.test(raw)
  ) {
    return new YouTubeApiError(
      shared
        ? 'YouTube is temporarily unavailable from this address. Try again later.'
        : 'This key is restricted to another website. Add this site’s address to the key’s website restrictions in Google Cloud.',
      status,
      reason,
    );
  }
  if (status === 403) {
    return new YouTubeApiError(
      shared
        ? 'YouTube is temporarily unavailable. Try again in a moment.'
        : raw || 'YouTube refused the request. Check the key’s API and website restrictions.',
      status,
      reason,
    );
  }
  if (status === 429) {
    return new YouTubeApiError(
      shared
        ? 'YouTube is taking a short break. Try again in a moment.'
        : 'YouTube is rate-limiting this key. Try again in a moment.',
      status,
      reason,
    );
  }
  return new YouTubeApiError(
    raw || 'YouTube could not complete the request. Try again.',
    status,
    reason,
  );
}

async function api<T>(path: string, params: Record<string, string>): Promise<T> {
  if (!/^[a-z]+$/.test(path)) {
    throw new YouTubeApiError('Invalid YouTube request.', 0, 'invalidRequest');
  }
  const key = getYouTubeKey();
  if (!key) {
    throw new YouTubeApiError('Add your YouTube API key to search for music.', 401, 'missingKey');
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
      signal: (() => {
        try {
          return AbortSignal.timeout(15_000);
        } catch {
          return undefined;
        }
      })(),
    });
  } catch {
    throw new YouTubeApiError(
      'Could not reach YouTube. Check your connection or content blocker, then try again.',
    );
  }

  if (!response.ok) {
    let payload: ApiErrorPayload = {};
    try {
      const data: unknown = await response.json();
      if (typeof data === 'object' && data !== null) payload = data as ApiErrorPayload;
    } catch {
      /* non-JSON error body */
    }
    throw friendlyError(response.status, payload);
  }

  try {
    return (await response.json()) as T;
  } catch {
    throw new YouTubeApiError('YouTube returned an unexpected response. Try again.');
  }
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
};

/**
 * Decode the small HTML entity set YouTube uses in titles. This deliberately
 * does not use innerHTML: entity-looking text is inert data, never markup.
 */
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
  const artworkUrl =
    httpsUrl(candidate) ?? `https://i.ytimg.com/vi/${id}/hqdefault.jpg`;

  return {
    id,
    name: decodeEntities(title),
    artist: cleanChannel(text(snippet?.channelTitle, 200) || 'YouTube'),
    artworkUrl,
    durationMs: 'contentDetails' in item ? parseYouTubeDuration(item.contentDetails?.duration) : 0,
  };
}

/** A single extra videos.list call adds durations and confirms embeddability. */
async function withDetails(tracks: YouTubeTrack[]): Promise<YouTubeTrack[]> {
  if (!tracks.length) return tracks;
  const ids = tracks.slice(0, 50).map((track) => track.id);
  const details = await api<{ items?: VideoItem[] }>('videos', {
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
      durationMs:
        parseYouTubeDuration(item?.contentDetails?.duration) || track.durationMs,
    });
  }
  return usable;
}

export async function searchYouTube(query: string, limit = 24): Promise<YouTubeTrack[]> {
  const q = text(query, 200);
  if (!q) return [];
  const result = await api<{ items?: SearchItem[] }>('search', {
    part: 'snippet',
    type: 'video',
    videoCategoryId: '10',
    videoEmbeddable: 'true',
    maxResults: String(Math.min(50, Math.max(1, Math.floor(number(limit, 24, 1, 50))))),
    q,
    relevanceLanguage: text(navigator.language?.split('-')[0], 12) || 'en',
  });
  const tracks = (Array.isArray(result.items) ? result.items : [])
    .slice(0, 50)
    .map((item) => toTrack(item, item.id?.videoId))
    .filter((track): track is YouTubeTrack => Boolean(track));
  return withDetails(tracks);
}

export async function trendingYouTube(limit = 24): Promise<YouTubeTrack[]> {
  const result = await api<{ items?: VideoItem[] }>('videos', {
    part: 'snippet,contentDetails,status',
    chart: 'mostPopular',
    videoCategoryId: '10',
    maxResults: String(Math.min(50, Math.max(1, Math.floor(number(limit, 24, 1, 50))))),
  });
  return (Array.isArray(result.items) ? result.items : [])
    .slice(0, 50)
    .filter((item) => item.status?.embeddable !== false)
    .map((item) => toTrack(item))
    .filter((track): track is YouTubeTrack => Boolean(track));
}
