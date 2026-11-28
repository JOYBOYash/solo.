// Server-side YouTube Data API client. The API key never reaches the browser.
// Every upstream field is treated as untrusted and reduced to a small shape.

import { ApiError } from './errors';
import { youtubeApiKey } from './env';
import { httpsUrl, isRecord, number, text, youtubeVideoId } from '../../src/lib/security';

const API_ORIGIN = 'https://www.googleapis.com';
const API_PATH = '/youtube/v3';
const TIMEOUT_MS = 8000;
const MAX_UPSTREAM_BYTES = 2_000_000;

export interface YouTubeTrack {
  id: string;
  name: string;
  artist: string;
  artworkUrl: string;
  durationMs: number;
}

export class YouTubeQuotaExceededError extends Error {
  constructor() {
    super('YouTube quota exceeded');
    this.name = 'YouTubeQuotaExceededError';
  }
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

interface ErrorPayload {
  error?: {
    code?: number;
    message?: string;
    errors?: { reason?: string }[];
  };
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
};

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

function cleanChannel(name: string | undefined): string {
  return decodeEntities(text(name, 200))
    .replace(/\s*-\s*Topic$/i, '')
    .replace(/VEVO$/i, '')
    .trim() || 'YouTube';
}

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

function thumbnail(snippet: Snippet | undefined, id: string): string {
  const thumbs = snippet?.thumbnails ?? {};
  const candidate =
    thumbs.maxres?.url ??
    thumbs.high?.url ??
    thumbs.medium?.url ??
    thumbs.default?.url;
  return httpsUrl(candidate) ?? `https://i.ytimg.com/vi/${id}/hqdefault.jpg`;
}

function toTrack(item: VideoItem | SearchItem, fallbackId?: string): YouTubeTrack | null {
  const rawId = 'id' in item && typeof item.id === 'string' ? item.id : fallbackId;
  const id = youtubeVideoId(rawId);
  const title = decodeEntities(text(item.snippet?.title, 300));
  if (!id || !title) return null;
  return {
    id,
    name: title,
    artist: cleanChannel(item.snippet?.channelTitle),
    artworkUrl: thumbnail(item.snippet, id),
    durationMs:
      'contentDetails' in item ? parseYouTubeDuration(item.contentDetails?.duration) : 0,
  };
}

function usableVideo(item: VideoItem): boolean {
  if (item.status?.embeddable === false) return false;
  if (item.status?.privacyStatus && item.status.privacyStatus !== 'public') return false;
  return true;
}

async function apiCall(path: 'search' | 'videos', params: Record<string, string>): Promise<unknown> {
  const key = youtubeApiKey();
  const url = new URL(`${API_ORIGIN}${API_PATH}/${path}`);
  url.searchParams.set('key', key);
  for (const [name, value] of Object.entries(params)) {
    if (value) url.searchParams.set(name, value);
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  let response: Response;
  try {
    response = await fetch(url, {
      cache: 'no-store',
      credentials: 'omit',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
      signal: controller.signal,
    });
  } catch {
    throw new ApiError(503, 'service_unavailable', 'YouTube is taking a break. Try again in a moment.');
  } finally {
    clearTimeout(timer);
  }

  let raw = '';
  try {
    const declared = Number(response.headers.get('content-length') ?? '0');
    if (Number.isFinite(declared) && declared > MAX_UPSTREAM_BYTES) {
      throw new Error('upstream too large');
    }
    raw = await response.text();
  } catch {
    throw new ApiError(503, 'service_unavailable', 'YouTube returned an unexpected response.');
  }
  if (raw.length > MAX_UPSTREAM_BYTES) {
    throw new ApiError(503, 'service_unavailable', 'YouTube returned an unexpected response.');
  }

  let payload: unknown = null;
  try {
    payload = raw ? JSON.parse(raw) : null;
  } catch {
    if (!response.ok) {
      throw new ApiError(503, 'service_unavailable', 'YouTube is taking a break. Try again in a moment.');
    }
    throw new ApiError(503, 'service_unavailable', 'YouTube returned an unexpected response.');
  }

  if (!response.ok) {
    const error = isRecord(payload) ? (payload as ErrorPayload) : {};
    const reason = text(error.error?.errors?.[0]?.reason, 80);
    const message = text(error.error?.message, 200);
    if (
      reason === 'quotaExceeded' ||
      reason === 'dailyLimitExceeded' ||
      /quota/i.test(message)
    ) {
      throw new YouTubeQuotaExceededError();
    }
    if (
      reason === 'keyInvalid' ||
      reason === 'API_KEY_INVALID' ||
      reason === 'accessNotConfigured' ||
      reason === 'forbidden' ||
      /api key not valid|has not been used|is disabled|not enabled|referer|referrer|restricted/i.test(
        message,
      )
    ) {
      console.error('[solo-api] YouTube key or API configuration was rejected');
      throw new ApiError(503, 'not_configured', 'YouTube is not configured on this deployment.');
    }
    if (response.status === 429) {
      throw new ApiError(503, 'service_unavailable', 'YouTube is busy. Try again in a moment.');
    }
    console.error('[solo-api] YouTube upstream status', response.status);
    throw new ApiError(503, 'service_unavailable', 'YouTube could not complete that request.');
  }

  return payload;
}

function itemsOf(payload: unknown, key: 'items'): unknown[] {
  if (!isRecord(payload)) return [];
  const items = payload[key];
  return Array.isArray(items) ? items.slice(0, 50) : [];
}

async function withDetails(tracks: YouTubeTrack[]): Promise<YouTubeTrack[]> {
  if (!tracks.length) return tracks;
  const ids = tracks.slice(0, 30).map((track) => track.id);
  const payload = await apiCall('videos', {
    part: 'contentDetails,status',
    id: ids.join(','),
    maxResults: String(ids.length),
  });
  const byId = new Map<string, VideoItem>();
  for (const raw of itemsOf(payload, 'items')) {
    if (!isRecord(raw)) continue;
    const item = raw as VideoItem;
    const id = youtubeVideoId(item.id);
    if (id) byId.set(id, item);
  }
  const out: YouTubeTrack[] = [];
  for (const track of tracks) {
    const item = byId.get(track.id);
    if (!item || !usableVideo(item)) continue;
    out.push({
      ...track,
      durationMs: parseYouTubeDuration(item.contentDetails?.duration) || track.durationMs,
    });
  }
  return out;
}

export function cleanSearchQuery(value: unknown): string {
  if (typeof value !== 'string') return '';
  const query = value
    .normalize('NFKC')
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 100);
  return query.length >= 2 ? query : '';
}

export function cleanLanguage(value: unknown): string {
  if (typeof value !== 'string') return 'en';
  const match = /^[a-z]{2}$/i.exec(value.trim());
  return match ? match[0].toLowerCase() : 'en';
}

export function cleanRegion(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const match = /^[A-Z]{2}$/i.exec(value.trim());
  return match ? match[0].toUpperCase() : undefined;
}

export function cleanLimit(value: unknown, fallback = 24): number {
  const parsed = typeof value === 'number' ? value : Number.parseInt(String(value), 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(30, Math.max(1, Math.floor(parsed)));
}

export async function searchMusic(
  query: string,
  limit: number,
  language: string,
): Promise<YouTubeTrack[]> {
  const payload = await apiCall('search', {
    part: 'snippet',
    type: 'video',
    videoCategoryId: '10',
    videoEmbeddable: 'true',
    videoSyndicated: 'true',
    safeSearch: 'strict',
    maxResults: String(limit),
    q: query,
    relevanceLanguage: language,
  });
  const tracks: YouTubeTrack[] = [];
  for (const raw of itemsOf(payload, 'items')) {
    if (!isRecord(raw)) continue;
    const item = raw as SearchItem;
    const track = toTrack(item, item.id?.videoId);
    if (track) tracks.push(track);
  }
  return withDetails(tracks.slice(0, limit));
}

export async function trendingMusic(
  limit: number,
  region: string | undefined,
): Promise<YouTubeTrack[]> {
  const params: Record<string, string> = {
    part: 'snippet,contentDetails,status',
    chart: 'mostPopular',
    videoCategoryId: '10',
    maxResults: String(limit),
  };
  if (region) params.regionCode = region;
  const payload = await apiCall('videos', params);
  const tracks: YouTubeTrack[] = [];
  for (const raw of itemsOf(payload, 'items')) {
    if (!isRecord(raw)) continue;
    const item = raw as VideoItem;
    if (!usableVideo(item)) continue;
    const track = toTrack(item);
    if (track) tracks.push(track);
  }
  return tracks.slice(0, limit);
}

export async function getMusicVideo(videoId: string): Promise<YouTubeTrack | null> {
  const payload = await apiCall('videos', {
    part: 'snippet,contentDetails,status',
    id: videoId,
    maxResults: '1',
  });
  for (const raw of itemsOf(payload, 'items')) {
    if (!isRecord(raw)) continue;
    const item = raw as VideoItem;
    if (youtubeVideoId(item.id) !== videoId || !usableVideo(item)) continue;
    return toTrack(item);
  }
  return null;
}

export function parseCachedTracks(raw: string): YouTubeTrack[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed) || parsed.length > 50) return null;
  const out: YouTubeTrack[] = [];
  for (const entry of parsed) {
    if (!isRecord(entry)) return null;
    const id = youtubeVideoId(entry.id);
    const name = text(entry.name, 300);
    if (!id || !name) return null;
    out.push({
      id,
      name,
      artist: text(entry.artist, 200) || 'YouTube',
      artworkUrl: httpsUrl(entry.artworkUrl) ?? `https://i.ytimg.com/vi/${id}/hqdefault.jpg`,
      durationMs: number(entry.durationMs, 0, 0, 86_400_000),
    });
  }
  return out;
}
