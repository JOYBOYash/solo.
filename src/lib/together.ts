// Listen Together client. The server is the authority; this module only
// validates responses, remembers the member token for this tab and keeps the
// display name handy for the next join.

import { normalizeRoomCode, ROOM_CODE_LENGTH } from './names';
import { httpsUrl, isRecord, number, text, youtubeVideoId } from './security';

const TOKEN_PREFIX = 'solo.together.token.';
const NAME_KEY = 'solo.together.name';
const API = '/api/together';

export type TogetherPlaybackState = 'idle' | 'playing' | 'paused';
export type TogetherControl = 'play' | 'pause' | 'skip';

export interface TogetherMember {
  id: string;
  name: string;
  isHost: boolean;
  isYou: boolean;
}

export interface TogetherEntry {
  id: string;
  videoId: string;
  name: string;
  artist: string;
  artworkUrl: string;
  durationMs: number;
  addedAt: number;
  addedBy: { id: string; name: string };
}

export interface TogetherRoom {
  code: string;
  hostId: string;
  youId: string;
  members: TogetherMember[];
  queue: TogetherEntry[];
  nowPlaying: TogetherEntry | null;
  playback: {
    state: TogetherPlaybackState;
    positionMs: number;
    durationMs: number;
    serverTime: number;
  };
  limits: {
    members: number;
    queue: number;
    picks: number;
    addCooldownMs: number;
  };
  expiresAt: number;
}

export interface TogetherSession {
  code: string;
  token: string;
  memberId: string;
  room: TogetherRoom;
}

export class TogetherApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryAt: number;

  constructor(message: string, status = 0, code = 'network', retryAt = 0) {
    super(message);
    this.name = 'TogetherApiError';
    this.status = status;
    this.code = code;
    this.retryAt = retryAt;
  }
}

function id(value: unknown): string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{6,32}$/.test(value) ? value : '';
}

function entry(value: unknown): TogetherEntry | null {
  if (!isRecord(value)) return null;
  const videoId = youtubeVideoId(value.videoId);
  const entryId = id(value.id);
  const name = text(value.name, 300);
  if (!videoId || !entryId || !name) return null;
  if (!isRecord(value.addedBy)) return null;
  const addedById = id(value.addedBy.id);
  const addedByName = text(value.addedBy.name, 20);
  if (!addedById || !addedByName) return null;
  return {
    id: entryId,
    videoId,
    name,
    artist: text(value.artist, 200) || 'YouTube',
    artworkUrl:
      httpsUrl(value.artworkUrl) ?? `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
    durationMs: number(value.durationMs, 0, 0, 86_400_000),
    addedAt: number(value.addedAt, 0, 0, Number.MAX_SAFE_INTEGER),
    addedBy: { id: addedById, name: addedByName },
  };
}

function parseRoom(value: unknown): TogetherRoom | null {
  if (!isRecord(value)) return null;
  const code = normalizeRoomCode(value.code);
  if (!code || code.length !== ROOM_CODE_LENGTH) return null;
  const hostId = id(value.hostId);
  const youId = id(value.youId);
  if (!hostId || !youId) return null;
  if (!Array.isArray(value.members) || value.members.length > 12) return null;
  if (!Array.isArray(value.queue) || value.queue.length > 50) return null;

  const members: TogetherMember[] = [];
  const memberIds = new Set<string>();
  for (const candidate of value.members) {
    if (!isRecord(candidate)) return null;
    const memberId = id(candidate.id);
    const name = text(candidate.name, 20);
    if (!memberId || !name || memberIds.has(memberId)) return null;
    memberIds.add(memberId);
    members.push({
      id: memberId,
      name,
      isHost: candidate.isHost === true,
      isYou: candidate.isYou === true,
    });
  }
  if (!memberIds.has(hostId) || !memberIds.has(youId)) return null;

  const queue: TogetherEntry[] = [];
  for (const candidate of value.queue) {
    const parsed = entry(candidate);
    if (!parsed) return null;
    queue.push(parsed);
  }

  const nowPlaying = value.nowPlaying == null ? null : entry(value.nowPlaying);
  if (value.nowPlaying != null && !nowPlaying) return null;

  if (!isRecord(value.playback)) return null;
  const state = value.playback.state;
  if (state !== 'idle' && state !== 'playing' && state !== 'paused') return null;
  if (!isRecord(value.limits)) return null;

  return {
    code,
    hostId,
    youId,
    members,
    queue,
    nowPlaying,
    playback: {
      state,
      positionMs: number(value.playback.positionMs, 0, 0, 86_400_000),
      durationMs: number(value.playback.durationMs, 0, 0, 86_400_000),
      serverTime: number(value.playback.serverTime, 0, 0, Number.MAX_SAFE_INTEGER),
    },
    limits: {
      members: number(value.limits.members, 12, 1, 100),
      queue: number(value.limits.queue, 50, 1, 500),
      picks: number(value.limits.picks, 10, 1, 100),
      addCooldownMs: number(value.limits.addCooldownMs, 4000, 0, 60_000),
    },
    expiresAt: number(value.expiresAt, 0, 0, Number.MAX_SAFE_INTEGER),
  };
}

async function api<T>(
  path: string,
  options: { method?: 'GET' | 'POST'; body?: unknown; token?: string } = {},
): Promise<T> {
  const method = options.method ?? 'GET';
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (method !== 'GET') {
    headers['Content-Type'] = 'application/json';
    headers['X-Solo-Client'] = 'web';
  }
  if (options.token) headers.Authorization = `Bearer ${options.token}`;

  const url = new URL(`${API}/${path}`, location.origin);
  if (url.origin !== location.origin) {
    throw new TogetherApiError('Invalid room request.', 0, 'invalid');
  }

  let response: Response;
  try {
    response = await fetch(url, {
      method,
      headers,
      body: method === 'GET' ? undefined : JSON.stringify(options.body ?? {}),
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
    throw new TogetherApiError(
      'Could not reach the room. Check your connection, then try again.',
    );
  }

  const contentType = response.headers.get('content-type') ?? '';
  if (!/^application\/json(?:;|$)/i.test(contentType)) {
    throw new TogetherApiError(
      response.status === 404
        ? 'Listen Together is not available on this copy of Solo.'
        : 'The room service returned an unexpected response.',
      response.status,
      'unexpected',
    );
  }

  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new TogetherApiError('The room service returned an unexpected response.', response.status);
  }

  if (!response.ok) {
    let message = 'The room service could not complete that request.';
    let code = 'server_error';
    let retryAt = 0;
    if (isRecord(payload) && isRecord(payload.error)) {
      message = text(payload.error.message, 240) || message;
      code = text(payload.error.code, 40) || code;
      retryAt = number(payload.error.retryAt, 0, 0, Date.now() + 7 * 24 * 3600_000);
    }
    throw new TogetherApiError(message, response.status, code, retryAt);
  }

  if (!isRecord(payload)) {
    throw new TogetherApiError('The room service returned an unexpected response.');
  }
  return payload as T;
}

function parseRoomPayload(payload: unknown): TogetherRoom {
  if (!isRecord(payload)) {
    throw new TogetherApiError('The room service returned an unexpected response.');
  }
  const room = parseRoom(payload.room);
  if (!room) {
    throw new TogetherApiError('The room service returned an unexpected response.');
  }
  return room;
}

function parseSession(payload: unknown): TogetherSession {
  if (!isRecord(payload)) {
    throw new TogetherApiError('The room service returned an unexpected response.');
  }
  const code = normalizeRoomCode(payload.code);
  const token = typeof payload.token === 'string' ? payload.token : '';
  const memberId = id(payload.memberId);
  if (!code || !/^[A-Za-z0-9_-]{43}$/.test(token) || !memberId) {
    throw new TogetherApiError('The room service returned an unexpected response.');
  }
  const room = parseRoom(payload.room);
  if (!room) {
    throw new TogetherApiError('The room service returned an unexpected response.');
  }
  if (room.code !== code || room.youId !== memberId) {
    throw new TogetherApiError('The room service returned an unexpected response.');
  }
  return { code, token, memberId, room };
}

function tokenKey(code: string): string {
  return `${TOKEN_PREFIX}${code}`;
}

/** Room tokens live in sessionStorage so closing the tab ends that identity. */
export function saveSessionToken(code: string, token: string): void {
  try {
    sessionStorage.setItem(tokenKey(code), token);
  } catch {
    /* storage disabled; the caller keeps the token in memory */
  }
}

export function savedSessionToken(code: string): string | null {
  try {
    const token = sessionStorage.getItem(tokenKey(code)) ?? '';
    return /^[A-Za-z0-9_-]{43}$/.test(token) ? token : null;
  } catch {
    return null;
  }
}

export function clearSessionToken(code: string): void {
  try {
    sessionStorage.removeItem(tokenKey(code));
  } catch {
    /* storage disabled */
  }
}

export function savedDisplayName(): string {
  try {
    return text(localStorage.getItem(NAME_KEY), 20);
  } catch {
    return '';
  }
}

export function saveDisplayName(name: string): void {
  try {
    localStorage.setItem(NAME_KEY, name);
  } catch {
    /* storage disabled */
  }
}

export function inviteUrl(code: string): string {
  return `${location.origin}${location.pathname}#/together/${code}`;
}

export async function createRoom(name: string): Promise<TogetherSession> {
  const session = parseSession(await api('rooms', { method: 'POST', body: { name } }));
  saveSessionToken(session.code, session.token);
  saveDisplayName(session.room.members.find((member) => member.isYou)?.name ?? '');
  return session;
}

export async function joinRoom(code: string, name: string): Promise<TogetherSession> {
  const normalized = normalizeRoomCode(code);
  if (!normalized) {
    throw new TogetherApiError('That room code is not valid.', 400, 'invalid_code');
  }
  const session = parseSession(
    await api(`rooms/${normalized}/join`, { method: 'POST', body: { name } }),
  );
  saveSessionToken(session.code, session.token);
  saveDisplayName(session.room.members.find((member) => member.isYou)?.name ?? '');
  return session;
}

export async function getRoom(code: string, token: string): Promise<TogetherRoom> {
  const normalized = normalizeRoomCode(code);
  if (!normalized) {
    throw new TogetherApiError('That room code is not valid.', 400, 'invalid_code');
  }
  return parseRoomPayload(await api(`rooms/${normalized}`, { token }));
}

export async function addSong(
  code: string,
  token: string,
  videoId: string,
): Promise<TogetherRoom> {
  return parseRoomPayload(
    await api(`rooms/${code}/add`, { method: 'POST', body: { videoId }, token }),
  );
}

export async function controlRoom(
  code: string,
  token: string,
  action: TogetherControl,
): Promise<TogetherRoom> {
  return parseRoomPayload(
    await api(`rooms/${code}/control`, { method: 'POST', body: { action }, token }),
  );
}

export async function removeEntry(
  code: string,
  token: string,
  entryId: string,
): Promise<TogetherRoom> {
  return parseRoomPayload(
    await api(`rooms/${code}/remove`, { method: 'POST', body: { entryId }, token }),
  );
}

export async function leaveRoom(code: string, token: string): Promise<boolean> {
  const payload = await api<{ ended?: boolean }>(`rooms/${code}/leave`, {
    method: 'POST',
    token,
  });
  clearSessionToken(code);
  return payload.ended === true;
}
