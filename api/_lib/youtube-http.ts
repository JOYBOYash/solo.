// YouTube proxy endpoints. The browser never sees the Google API key.
// Shared results are cached briefly so repeated searches stay inside the free
// daily quota, while every request still passes the per-IP abuse checks.

import { sha256Hex } from './crypto';
import { ApiError } from './errors';
import { youtubeApiKey } from './env';
import { assertMethod, assertSameOrigin, json, withApi } from './http';
import {
  guardYouTubeTraffic,
  markYouTubeQuotaExhausted,
  reserveYouTubeUnits,
  youtubeQuotaError,
} from './limits';
import type { Store } from './store';
import {
  cleanLanguage,
  cleanLimit,
  cleanRegion,
  cleanSearchQuery,
  parseCachedTracks,
  searchMusic,
  trendingMusic,
  YouTubeQuotaExceededError,
  type YouTubeTrack,
} from './youtube';

const SEARCH_CACHE_SECONDS = 60 * 60;
const TRENDING_CACHE_SECONDS = 30 * 60;
const SEARCH_UNITS = 101;
const TRENDING_UNITS = 1;

async function cachedTracks(
  store: Store,
  key: string,
): Promise<YouTubeTrack[] | null> {
  const raw = await store.get(key);
  if (raw === null) return null;
  const tracks = parseCachedTracks(raw);
  if (!tracks) await store.del(key).catch(() => undefined);
  return tracks;
}

function quotaError(): ApiError {
  return youtubeQuotaError();
}

export async function handleYouTubeSearch(request: Request): Promise<Response> {
  return withApi(request, async () => {
    assertSameOrigin(request);
    assertMethod(request, ['GET']);
    // Rate-limit before reporting configuration state, so an unconfigured
    // deployment cannot be hammered either.
    const { store } = await guardYouTubeTraffic(request);
    // Fail closed when the deployment has no usable key, even if a cache
    // entry happens to exist.
    youtubeApiKey();

    const url = new URL(request.url);
    const query = cleanSearchQuery(url.searchParams.get('q'));
    if (!query) {
      throw new ApiError(400, 'invalid_query', 'Type at least two characters to search.');
    }
    const limit = cleanLimit(url.searchParams.get('limit'), 20);
    const language = cleanLanguage(url.searchParams.get('lang'));

    const digest = await sha256Hex(`${query}\n${language}`);
    const key = `solo:yt:cache:search:${digest}:${limit}:${language}`;
    const cached = await cachedTracks(store, key);
    if (cached) return json({ tracks: cached.slice(0, limit) });

    await reserveYouTubeUnits(store, SEARCH_UNITS);
    let tracks: YouTubeTrack[];
    try {
      tracks = await searchMusic(query, limit, language);
    } catch (error) {
      if (error instanceof YouTubeQuotaExceededError) {
        await markYouTubeQuotaExhausted(store);
        throw quotaError();
      }
      throw error;
    }
    await store.set(key, JSON.stringify(tracks), SEARCH_CACHE_SECONDS).catch(() => undefined);
    return json({ tracks });
  });
}

export async function handleYouTubeTrending(request: Request): Promise<Response> {
  return withApi(request, async () => {
    assertSameOrigin(request);
    assertMethod(request, ['GET']);
    const { store } = await guardYouTubeTraffic(request);
    youtubeApiKey();

    const url = new URL(request.url);
    const limit = cleanLimit(url.searchParams.get('limit'), 20);
    const headerRegion = request.headers.get('x-vercel-ip-country') ?? '';
    const region =
      cleanRegion(url.searchParams.get('region')) ?? cleanRegion(headerRegion);

    const regionKey = region ?? 'global';
    const key = `solo:yt:cache:trending:${regionKey}:${limit}`;
    const cached = await cachedTracks(store, key);
    if (cached) return json({ tracks: cached.slice(0, limit) });

    await reserveYouTubeUnits(store, TRENDING_UNITS);
    let tracks: YouTubeTrack[];
    try {
      tracks = await trendingMusic(limit, region);
    } catch (error) {
      if (error instanceof YouTubeQuotaExceededError) {
        await markYouTubeQuotaExhausted(store);
        throw quotaError();
      }
      throw error;
    }
    await store.set(key, JSON.stringify(tracks), TRENDING_CACHE_SECONDS).catch(() => undefined);
    return json({ tracks });
  });
}
