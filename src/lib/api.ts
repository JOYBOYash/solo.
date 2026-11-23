// Thin wrapper over the Spotify Web API. Only endpoints that remain available
// to new apps are used (audio-features / audio-analysis / recommendations are
// deprecated for new apps and are deliberately avoided).
//
// Every response is treated as untrusted: objects are rebuilt with bounded,
// typed fields, Spotify URIs are validated before playback, and pagination
// links must stay on api.spotify.com.

import { ensureToken, isLoggedIn } from './auth';
import {
  deviceId,
  httpsImages,
  isRecord,
  number,
  spotifyId,
  spotifyUri,
  text,
} from './security';

const API_ORIGIN = 'https://api.spotify.com';
const API = `${API_ORIGIN}/v1`;

export class ApiError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

/**
 * Thrown when Spotify refuses to list a playlist's contents. Since the
 * February 2026 Web API changes, only playlists the user owns or collaborates
 * on expose their items.
 */
export class PlaylistLockedError extends Error {
  constructor() {
    super('Spotify only shares the songs of playlists you own or collaborate on.');
    this.name = 'PlaylistLockedError';
  }
}

function requestSignal(): AbortSignal | undefined {
  try {
    return AbortSignal.timeout(15_000);
  } catch {
    return undefined;
  }
}

function apiPath(path: string): URL {
  let url: URL;
  try {
    url = new URL(`${API}${path}`);
  } catch {
    throw new ApiError('Invalid Spotify request.', 0);
  }
  if (url.origin !== API_ORIGIN || !url.pathname.startsWith('/v1/') || url.hash) {
    throw new ApiError('Invalid Spotify request.', 0);
  }
  return url;
}

/** Keep pagination on the Spotify Web API origin. */
function nextApiPath(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 4096) return null;
  try {
    const url = new URL(value, API);
    if (url.origin !== API_ORIGIN || !url.pathname.startsWith('/v1/')) return null;
    return `${url.pathname.replace(/^\/v1/, '')}${url.search}`;
  } catch {
    return null;
  }
}

async function request<T>(path: string, init?: RequestInit, retry = true): Promise<T> {
  if (!isLoggedIn()) throw new ApiError('Not connected to Spotify.', 401);
  const token = await ensureToken();
  const url = apiPath(path);

  const headers = new Headers(init?.headers);
  headers.set('Authorization', `Bearer ${token}`);
  if (init?.body) headers.set('Content-Type', 'application/json');

  let res: Response;
  try {
    res = await fetch(url, {
      ...init,
      headers,
      cache: 'no-store',
      credentials: 'omit',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
      signal: init?.signal ?? requestSignal(),
    });
  } catch {
    throw new ApiError(
      'Could not reach Spotify. Check your connection and try again.',
      0,
    );
  }

  if (res.status === 401 && retry) {
    // The token may have been revoked or expired early; force one refresh
    // instead of reusing the same stored token.
    try {
      await ensureToken(true);
    } catch {
      throw new ApiError('Your Spotify session has ended. Please connect again.', 401);
    }
    return request<T>(path, init, false);
  }

  if (res.status === 204) return undefined as T;

  if (!res.ok) {
    let message = `Spotify request failed (${res.status}).`;
    try {
      const data: unknown = await res.json();
      if (isRecord(data) && isRecord(data.error)) {
        const spotifyMessage = text(data.error.message, 200);
        if (spotifyMessage) message = spotifyMessage;
      }
    } catch {
      /* keep generic message */
    }
    if (res.status === 403) {
      message =
        'Spotify refused access (403). A Development-Mode Spotify app only allows accounts added under “User Management” in the dashboard, and in-browser playback still needs Premium. YouTube mode is free and needs no Spotify account.';
    }
    throw new ApiError(message, res.status);
  }

  try {
    return (await res.json()) as T;
  } catch {
    throw new ApiError('Spotify returned an unexpected response. Please try again.', 502);
  }
}

export interface Me {
  id: string;
  display_name: string | null;
  /** Removed from GET /me in the February 2026 API changes; may be absent. */
  product?: string;
  images?: { url: string }[];
}

interface SongCounts {
  /** Current API shape — absent for playlists the user does not own. */
  items?: { total: number };
  /** Deprecated pre-February-2026 alias for `items`. */
  tracks?: { total: number };
}

export interface Playlist extends SongCounts {
  id: string;
  uri: string;
  name: string;
  images?: { url: string }[];
  owner?: { id?: string; display_name: string | null };
}

/** Song count when Spotify exposes it — null for merely-followed playlists. */
export function playlistSongCount(playlist: SongCounts): number | null {
  return playlist.items?.total ?? playlist.tracks?.total ?? null;
}

export interface Track {
  id: string | null;
  uri: string | null;
  name: string;
  duration_ms: number;
  artists: { name: string }[];
  album?: { name: string; images: { url: string }[] };
}

function normalizeCount(value: unknown): { total: number } | undefined {
  if (!isRecord(value)) return undefined;
  const total = number(value.total, Number.NaN, 0, 1_000_000);
  return Number.isFinite(total) ? { total: Math.floor(total) } : undefined;
}

function normalizeMe(value: unknown): Me {
  if (!isRecord(value)) {
    throw new ApiError('Spotify returned an unexpected profile.', 502);
  }
  const id = text(value.id, 64);
  if (!id) throw new ApiError('Spotify returned an unexpected profile.', 502);
  return {
    id,
    display_name: text(value.display_name, 200) || null,
    product: text(value.product, 32) || undefined,
    images: httpsImages(value.images),
  };
}

function normalizePlaylist(value: unknown): Playlist | null {
  if (!isRecord(value)) return null;
  const id = spotifyId(value.id);
  if (!id) return null;
  const owner = isRecord(value.owner) ? value.owner : null;

  return {
    id,
    uri: spotifyUri(value.uri, 'playlist') ?? `spotify:playlist:${id}`,
    name: text(value.name, 300) || 'Untitled playlist',
    images: httpsImages(value.images),
    owner: owner
      ? {
          id: text(owner.id, 64) || undefined,
          display_name: text(owner.display_name, 200) || null,
        }
      : undefined,
    items: normalizeCount(value.items),
    tracks: normalizeCount(value.tracks),
  };
}

function normalizeTrack(value: unknown): Track | null {
  if (!isRecord(value)) return null;
  const uri = spotifyUri(value.uri, 'track');
  if (!uri) return null;
  const name = text(value.name, 300);
  if (!name) return null;

  const artistValues = Array.isArray(value.artists) ? value.artists.slice(0, 20) : [];
  const artists: { name: string }[] = [];
  for (const entry of artistValues) {
    if (!isRecord(entry)) continue;
    const artistName = text(entry.name, 200);
    if (artistName) artists.push({ name: artistName });
  }
  if (!artists.length) artists.push({ name: 'Unknown artist' });

  const albumValue = isRecord(value.album) ? value.album : null;
  const albumName = albumValue ? text(albumValue.name, 300) : '';
  const album = albumValue && albumName
    ? { name: albumName, images: httpsImages(albumValue.images) ?? [] }
    : undefined;

  return {
    id: spotifyId(value.id),
    uri,
    name,
    duration_ms: Math.round(number(value.duration_ms, 0, 0, 86_400_000)),
    artists,
    album,
  };
}

function pageItems(value: unknown): unknown[] {
  return isRecord(value) && Array.isArray(value.items) ? value.items : [];
}

export async function getMe(): Promise<Me> {
  return normalizeMe(await request<unknown>('/me'));
}

/** All playlists the user follows or owns, following pagination. */
export async function getPlaylists(): Promise<Playlist[]> {
  const out: Playlist[] = [];
  let path = '/me/playlists?limit=50';
  for (let page = 0; page < 20 && path; page++) {
    // This endpoint returns Playlist objects directly in `items`, each with an
    // `items.total` song count (and a deprecated `tracks.total` alias).
    const res = await request<unknown>(path);
    for (const item of pageItems(res)) {
      const playlist = normalizePlaylist(item);
      if (playlist) out.push(playlist);
    }
    path = nextApiPath(isRecord(res) ? res.next : null) ?? '';
  }
  return out;
}

export interface PlaylistDetail extends SongCounts {
  id: string;
  uri: string;
  name: string;
  images?: { url: string }[];
  owner?: { id?: string; display_name: string | null };
}

function normalizePlaylistDetail(value: unknown): PlaylistDetail {
  const playlist = normalizePlaylist(value);
  if (!playlist) throw new ApiError('Spotify returned an unexpected playlist.', 502);
  return playlist;
}

export async function getPlaylistDetail(id: string): Promise<PlaylistDetail> {
  const playlistId = spotifyId(id);
  if (!playlistId) throw new ApiError('Invalid playlist.', 400);
  try {
    return normalizePlaylistDetail(
      await request<unknown>(
        `/playlists/${playlistId}?fields=id,uri,name,images,owner(id,display_name),items(total)`,
      ),
    );
  } catch (err) {
    // Older deployments / unexpected field changes: ask for the full object.
    if (err instanceof ApiError && err.status === 400) {
      return normalizePlaylistDetail(await request<unknown>(`/playlists/${playlistId}`));
    }
    throw err;
  }
}

/**
 * All playable tracks of a playlist, following pagination. Uses the /items
 * endpoint introduced in February 2026; the old /tracks endpoint was removed.
 */
export async function getPlaylistTracks(id: string): Promise<Track[]> {
  const playlistId = spotifyId(id);
  if (!playlistId) throw new ApiError('Invalid playlist.', 400);

  const out: Track[] = [];
  let path = `/playlists/${playlistId}/items?limit=50`;
  for (let page = 0; page < 40 && path; page++) {
    let res: unknown;
    try {
      res = await request<unknown>(path);
    } catch (err) {
      if (err instanceof ApiError && (err.status === 403 || err.status === 404)) {
        throw new PlaylistLockedError();
      }
      throw err;
    }
    for (const entry of pageItems(res)) {
      const track = normalizeTrack(unwrapPlaylistItem(entry));
      if (track?.uri?.startsWith('spotify:track:')) out.push(track);
    }
    path = nextApiPath(isRecord(res) ? res.next : null) ?? '';
  }
  return out;
}

/**
 * Playlist items have changed shape across Spotify API versions: an item can be
 * the track itself, `{ item: track }` (February 2026), or `{ track }` (legacy).
 * Accept all three so a playlist never renders empty because of a wrapper name.
 */
function unwrapPlaylistItem(entry: unknown): unknown {
  if (!isRecord(entry)) return entry;
  if (entry.item && typeof entry.item === 'object') return entry.item;
  if (entry.track && typeof entry.track === 'object') return entry.track;
  return entry;
}

export interface SearchResults {
  tracks: Track[];
  total: number;
}

export async function searchTracks(query: string, offset = 0): Promise<SearchResults> {
  const q = text(query, 200);
  if (!q) return { tracks: [], total: 0 };
  // The search limit maximum dropped from 50 to 10 in February 2026, so a
  // page of results is 10 songs; offset paginates beyond that.
  const safeOffset = Math.floor(number(offset, 0, 0, 1000));
  const res = await request<unknown>(
    `/search?type=track&limit=10&offset=${safeOffset}&q=${encodeURIComponent(q)}`,
  );

  const trackPage = isRecord(res) && isRecord(res.tracks) ? res.tracks : null;
  const items = trackPage && Array.isArray(trackPage.items) ? trackPage.items : [];
  const tracks: Track[] = [];
  for (const item of items.slice(0, 20)) {
    const track = normalizeTrack(item);
    if (track) tracks.push(track);
  }

  const reported = trackPage ? number(trackPage.total, Number.NaN, 0, 1000) : Number.NaN;
  // Search offsets are capped at 1000; never offer paging past that point.
  const total = Math.min(
    Number.isFinite(reported) ? Math.floor(reported) : safeOffset + tracks.length,
    1000,
  );
  return { tracks, total };
}

/** Start playback of a playlist (optionally at a given track) on the given device. */
export async function startPlaylist(
  device: string,
  playlistUri: string,
  trackUri?: string,
): Promise<void> {
  const safeDevice = deviceId(device);
  const safePlaylist = spotifyUri(playlistUri, 'playlist');
  if (!safeDevice || !safePlaylist) throw new ApiError('Invalid playback request.', 400);

  const body: Record<string, unknown> = { context_uri: safePlaylist, position_ms: 0 };
  if (trackUri) {
    const safeTrack = spotifyUri(trackUri, 'track');
    if (!safeTrack) throw new ApiError('Invalid playback request.', 400);
    body.offset = { uri: safeTrack };
  }
  await request(`/me/player/play?device_id=${encodeURIComponent(safeDevice)}`, {
    method: 'PUT',
    body: JSON.stringify(body),
  });
}

/** Start playback of loose tracks (e.g. search results) on the given device. */
export async function startTracks(device: string, uris: string[]): Promise<void> {
  const safeDevice = deviceId(device);
  if (!safeDevice) throw new ApiError('Invalid playback request.', 400);

  const safeUris = uris
    .slice(0, 100)
    .map((uri) => spotifyUri(uri, 'track'))
    .filter((uri): uri is string => Boolean(uri));
  if (!safeUris.length) throw new ApiError('Invalid playback request.', 400);

  await request(`/me/player/play?device_id=${encodeURIComponent(safeDevice)}`, {
    method: 'PUT',
    body: JSON.stringify({ uris: safeUris, position_ms: 0 }),
  });
}

export async function transferPlayback(device: string, play: boolean): Promise<void> {
  const safeDevice = deviceId(device);
  if (!safeDevice) throw new ApiError('Invalid playback request.', 400);

  await request('/me/player', {
    method: 'PUT',
    body: JSON.stringify({ device_ids: [safeDevice], play: Boolean(play) }),
  });
}
