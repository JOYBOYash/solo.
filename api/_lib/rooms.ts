// Listen Together domain: rooms, members, the shared FIFO queue and playback.
//
// The client is never trusted. A member token is checked against a peppered
// hash, the host alone controls playback, and every queue change is applied
// under a short Redis lock so two people cannot overwrite each other.
//
// Room state lives in one JSON value with a sliding idle TTL (12 hours) and a
// hard lifetime cap (24 hours). Reads are lock-free; writes re-read under the
// lock and revalidate.

import { ApiError } from './errors';
import {
  constantTimeEqual,
  hashMemberToken,
  randomRoomCode,
  randomToken,
  requireToken,
} from './crypto';
import { getStore, type Store } from './store';
import {
  guardYouTubeTraffic,
  markYouTubeQuotaExhausted,
  reserveYouTubeUnits,
  youtubeQuotaError,
} from './limits';
import {
  getMusicVideo,
  YouTubeQuotaExceededError,
  type YouTubeTrack,
} from './youtube';
import {
  normalizeRoomCode,
  ROOM_CODE_LENGTH,
  validateDisplayName,
} from '../../src/lib/names';
import { youtubeVideoId } from '../../src/lib/security';

const ROOM_VERSION = 1;
const ROOM_IDLE_TTL_SECONDS = 12 * 60 * 60;
const ROOM_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const LOCK_TTL_SECONDS = 5;
const LOCK_ATTEMPTS = 5;
const LOCK_RETRY_MS = 35;

export const MEMBER_LIMIT = 12;
export const QUEUE_LIMIT = 50;
export const PICKS_PER_MEMBER = 10;
export const ADD_COOLDOWN_SECONDS = 4;
const MEMBER_IDLE_MS = 30 * 60 * 1000;
const LAST_SEEN_WRITE_MS = 5 * 60 * 1000;

const MAX_TRACK_NAME = 300;
const MAX_ARTIST_NAME = 200;

export type PlaybackMode = 'idle' | 'playing' | 'paused';
export type ControlAction = 'play' | 'pause' | 'skip';

export interface QueueEntry {
  id: string;
  videoId: string;
  name: string;
  artist: string;
  artworkUrl: string;
  durationMs: number;
  addedAt: number;
  addedBy: { id: string; name: string };
}

interface MemberRecord {
  id: string;
  name: string;
  tokenHash: string;
  joinedAt: number;
  lastSeenAt: number;
}

interface PlaybackRecord {
  state: PlaybackMode;
  current: QueueEntry | null;
  /** Position in the current track when `startedAt` was recorded. */
  positionMs: number;
  /** Epoch milliseconds at which `positionMs` was correct; 0 when not playing. */
  startedAt: number;
}

interface RoomRecord {
  v: number;
  code: string;
  createdAt: number;
  updatedAt: number;
  hostId: string;
  members: MemberRecord[];
  queue: QueueEntry[];
  playback: PlaybackRecord;
}

export interface RoomEntryView {
  id: string;
  videoId: string;
  name: string;
  artist: string;
  artworkUrl: string;
  durationMs: number;
  addedAt: number;
  addedBy: { id: string; name: string };
}

export interface RoomStateView {
  code: string;
  hostId: string;
  youId: string;
  members: { id: string; name: string; isHost: boolean; isYou: boolean }[];
  queue: RoomEntryView[];
  nowPlaying: RoomEntryView | null;
  playback: {
    state: PlaybackMode;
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

export interface RoomSession {
  code: string;
  token: string;
  memberId: string;
  room: RoomStateView;
}

function roomKey(code: string): string {
  return `solo:room:${code}`;
}

function lockKey(code: string): string {
  return `solo:room-lock:${code}`;
}

function addCooldownKey(code: string, memberId: string): string {
  return `solo:room-add:${code}:${memberId}`;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function memberId(): string {
  return randomToken().slice(0, 14);
}

function entryId(): string {
  return randomToken().slice(0, 16);
}

function cleanText(value: unknown, max: number): string {
  if (typeof value !== 'string') return '';
  return value
    .slice(0, max)
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function cleanEntry(value: unknown): QueueEntry | null {
  if (typeof value !== 'object' || value === null) return null;
  const record = value as Partial<QueueEntry>;
  const videoId = youtubeVideoId(record.videoId);
  const name = cleanText(record.name, MAX_TRACK_NAME);
  if (!videoId || !name) return null;
  if (typeof record.id !== 'string' || !/^[A-Za-z0-9_-]{8,24}$/.test(record.id)) return null;
  if (typeof record.addedBy !== 'object' || record.addedBy === null) return null;
  const id = typeof record.addedBy.id === 'string' ? record.addedBy.id : '';
  const addedByName = validateDisplayName(record.addedBy.name);
  if (!/^[A-Za-z0-9_-]{8,24}$/.test(id) || !addedByName.ok) return null;
  const artworkUrl =
    typeof record.artworkUrl === 'string' && /^https:\/\//i.test(record.artworkUrl)
      ? record.artworkUrl.slice(0, 2048)
      : `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;
  return {
    id: record.id,
    videoId,
    name,
    artist: cleanText(record.artist, MAX_ARTIST_NAME) || 'YouTube',
    artworkUrl,
    durationMs:
      typeof record.durationMs === 'number' && Number.isFinite(record.durationMs)
        ? Math.min(86_400_000, Math.max(0, Math.round(record.durationMs)))
        : 0,
    addedAt:
      typeof record.addedAt === 'number' && Number.isFinite(record.addedAt)
        ? record.addedAt
        : 0,
    addedBy: { id, name: addedByName.name },
  };
}

function parseRoom(raw: string | null, code: string): RoomRecord | null {
  if (!raw) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null) return null;
  const room = value as Partial<RoomRecord>;
  if (room.v !== ROOM_VERSION || room.code !== code) return null;
  if (typeof room.createdAt !== 'number' || !Number.isFinite(room.createdAt)) return null;
  if (typeof room.updatedAt !== 'number' || !Number.isFinite(room.updatedAt)) return null;
  if (!Array.isArray(room.members) || room.members.length > MEMBER_LIMIT) return null;
  if (!Array.isArray(room.queue) || room.queue.length > QUEUE_LIMIT) return null;
  if (typeof room.hostId !== 'string') return null;

  const members: MemberRecord[] = [];
  const memberIds = new Set<string>();
  for (const value of room.members) {
    if (typeof value !== 'object' || value === null) return null;
    const member = value as Partial<MemberRecord>;
    const memberId = typeof member.id === 'string' ? member.id : '';
    if (!/^[A-Za-z0-9_-]{8,24}$/.test(memberId) || memberIds.has(memberId)) return null;
    const memberName = validateDisplayName(member.name);
    if (!memberName.ok) return null;
    if (typeof member.tokenHash !== 'string' || member.tokenHash.length > 100) return null;
    if (typeof member.joinedAt !== 'number' || !Number.isFinite(member.joinedAt)) return null;
    if (typeof member.lastSeenAt !== 'number' || !Number.isFinite(member.lastSeenAt)) {
      return null;
    }
    memberIds.add(memberId);
    members.push({
      id: memberId,
      name: memberName.name,
      tokenHash: member.tokenHash,
      joinedAt: member.joinedAt,
      lastSeenAt: member.lastSeenAt,
    });
  }
  if (!memberIds.has(room.hostId)) return null;

  const queue: QueueEntry[] = [];
  for (const value of room.queue) {
    const entry = cleanEntry(value);
    if (!entry) return null;
    queue.push(entry);
  }

  const rawPlayback =
    typeof room.playback === 'object' && room.playback !== null
      ? (room.playback as Partial<PlaybackRecord>)
      : {};
  const state: PlaybackMode =
    rawPlayback.state === 'playing' || rawPlayback.state === 'paused'
      ? rawPlayback.state
      : 'idle';
  const current = rawPlayback.current ? cleanEntry(rawPlayback.current) : null;
  const positionMs =
    typeof rawPlayback.positionMs === 'number' && Number.isFinite(rawPlayback.positionMs)
      ? Math.max(0, rawPlayback.positionMs)
      : 0;
  const startedAt =
    typeof rawPlayback.startedAt === 'number' && Number.isFinite(rawPlayback.startedAt)
      ? Math.max(0, rawPlayback.startedAt)
      : 0;

  return {
    v: ROOM_VERSION,
    code,
    createdAt: room.createdAt,
    updatedAt: room.updatedAt,
    hostId: room.hostId,
    members,
    queue,
    playback: {
      state: current ? state : 'idle',
      current,
      positionMs,
      startedAt: current && state === 'playing' ? startedAt : 0,
    },
  };
}

function hasExpired(room: RoomRecord, now: number): boolean {
  return now - room.createdAt >= ROOM_MAX_AGE_MS;
}

function roomTtlSeconds(room: RoomRecord, now: number): number {
  const byAge = Math.floor((room.createdAt + ROOM_MAX_AGE_MS - now) / 1000);
  return Math.max(0, Math.min(ROOM_IDLE_TTL_SECONDS, byAge));
}

async function readRoom(store: Store, code: string): Promise<RoomRecord | null> {
  const raw = await store.get(roomKey(code));
  const room = parseRoom(raw, code);
  if (raw && !room) {
    // Corrupt state must not keep a code reserved forever.
    await store.del(roomKey(code));
    return null;
  }
  return room;
}

async function acquireLock(store: Store, code: string): Promise<string> {
  for (let attempt = 0; attempt < LOCK_ATTEMPTS; attempt += 1) {
    const token = randomToken();
    if (await store.setNx(lockKey(code), token, LOCK_TTL_SECONDS)) return token;
    if (attempt < LOCK_ATTEMPTS - 1) await delay(LOCK_RETRY_MS * (attempt + 1));
  }
  throw new ApiError(
    503,
    'busy',
    'That room is busy right now. Try again in a second.',
  );
}

async function withRoom<T>(
  store: Store,
  code: string,
  fn: (room: RoomRecord, now: number) => T | Promise<T>,
): Promise<T> {
  const lock = await acquireLock(store, code);
  try {
    const now = Date.now();
    const room = await readRoom(store, code);
    if (!room || hasExpired(room, now)) {
      await store.del(roomKey(code));
      throw new ApiError(404, 'room_not_found', 'That room has ended.');
    }
    const result = await fn(room, now);
    if (!room.members.length) {
      await store.del(roomKey(code));
      return result;
    }
    const ttl = roomTtlSeconds(room, now);
    if (ttl <= 0) {
      await store.del(roomKey(code));
      throw new ApiError(404, 'room_not_found', 'That room has ended.');
    }
    room.updatedAt = now;
    await store.set(roomKey(code), JSON.stringify(room), ttl);
    return result;
  } finally {
    await store.compareAndDelete(lockKey(code), lock).catch(() => undefined);
  }
}

function authMember(room: RoomRecord, tokenHash: string): MemberRecord {
  const member = room.members.find((candidate) =>
    constantTimeEqual(candidate.tokenHash, tokenHash),
  );
  if (!member) {
    throw new ApiError(401, 'invalid_session', 'That room session is no longer valid.');
  }
  return member;
}

function futurePicks(room: RoomRecord, member: MemberRecord): number {
  return room.queue.filter((entry) => entry.addedBy.id === member.id).length;
}

function earliestMember(room: RoomRecord): MemberRecord | null {
  let earliest: MemberRecord | null = null;
  for (const member of room.members) {
    if (!earliest || member.joinedAt < earliest.joinedAt) earliest = member;
  }
  return earliest;
}

function ensureHost(room: RoomRecord): void {
  if (room.members.some((member) => member.id === room.hostId)) return;
  const next = earliestMember(room);
  room.hostId = next?.id ?? '';
}

function pruneMembers(room: RoomRecord, now: number): void {
  const cutoff = now - MEMBER_IDLE_MS;
  room.members = room.members.filter((member) => member.lastSeenAt >= cutoff);
  ensureHost(room);
}

function effectivePosition(room: RoomRecord, now: number): number {
  const playback = room.playback;
  if (!playback.current) return 0;
  const duration = playback.current.durationMs;
  let position = playback.positionMs;
  if (playback.state === 'playing' && playback.startedAt) {
    position += Math.max(0, now - playback.startedAt);
  }
  if (duration > 0) position = Math.min(position, duration);
  return Math.max(0, Math.round(position));
}

/** Shift the next pick into the player, or finish the queue. */
function startNext(room: RoomRecord, now: number): void {
  const next = room.queue.shift();
  if (!next) {
    const current = room.playback.current;
    room.playback = {
      state: 'idle',
      current,
      positionMs: current?.durationMs ?? 0,
      startedAt: 0,
    };
    return;
  }
  room.playback = {
    state: 'playing',
    current: next,
    positionMs: 0,
    startedAt: now,
  };
}

/**
 * Advance through finished tracks. This is derived on read as well as before
 * writes, so a room with no open tabs still moves to the right song the next
 * time anybody looks.
 */
function advanceIfFinished(room: RoomRecord, now: number): boolean {
  const playback = room.playback;
  if (playback.state !== 'playing' || !playback.current) return false;
  const duration = playback.current.durationMs;
  if (duration <= 0) return false;
  let played = playback.positionMs + Math.max(0, now - playback.startedAt);
  if (played < duration - 500) return false;

  let overrun = played - duration;
  let changed = false;
  while (room.queue.length) {
    const next = room.queue.shift()!;
    const nextDuration = next.durationMs;
    changed = true;
    if (nextDuration <= 0 || overrun < nextDuration) {
      room.playback = {
        state: 'playing',
        current: next,
        positionMs: Math.max(0, overrun),
        startedAt: now,
      };
      return true;
    }
    overrun -= nextDuration;
  }

  room.playback = {
    state: 'idle',
    current: playback.current,
    positionMs: duration,
    startedAt: 0,
  };
  return changed;
}

function play(room: RoomRecord, now: number): void {
  const playback = room.playback;
  if (playback.state === 'playing') return;
  if (playback.state === 'paused') {
    playback.state = 'playing';
    playback.startedAt = now;
    return;
  }
  const current = playback.current;
  if (current && playback.positionMs < current.durationMs - 1000) {
    playback.state = 'playing';
    playback.startedAt = now;
    return;
  }
  if (room.queue.length) {
    startNext(room, now);
    return;
  }
  if (current) {
    playback.state = 'playing';
    playback.positionMs = 0;
    playback.startedAt = now;
  }
}

function pause(room: RoomRecord, now: number): void {
  const playback = room.playback;
  if (playback.state !== 'playing') return;
  playback.positionMs = effectivePosition(room, now);
  playback.startedAt = 0;
  playback.state = 'paused';
}

function skip(room: RoomRecord, now: number): void {
  startNext(room, now);
}

function stateView(room: RoomRecord, member: MemberRecord, now: number): RoomStateView {
  advanceIfFinished(room, now);
  const positionMs = effectivePosition(room, now);
  const ttl = roomTtlSeconds(room, now);
  const current = room.playback.current;
  const members = [...room.members].sort((a, b) => a.joinedAt - b.joinedAt);
  return {
    code: room.code,
    hostId: room.hostId,
    youId: member.id,
    members: members.map((entry) => ({
      id: entry.id,
      name: entry.name,
      isHost: entry.id === room.hostId,
      isYou: entry.id === member.id,
    })),
    queue: room.queue.map((entry) => ({ ...entry, addedBy: { ...entry.addedBy } })),
    nowPlaying: current ? { ...current, addedBy: { ...current.addedBy } } : null,
    playback: {
      state: current ? room.playback.state : 'idle',
      positionMs,
      durationMs: current?.durationMs ?? 0,
      serverTime: now,
    },
    limits: {
      members: MEMBER_LIMIT,
      queue: QUEUE_LIMIT,
      picks: PICKS_PER_MEMBER,
      addCooldownMs: ADD_COOLDOWN_SECONDS * 1000,
    },
    expiresAt: now + ttl * 1000,
  };
}

function validateCode(value: string): string {
  const code = normalizeRoomCode(value);
  if (!code || code.length !== ROOM_CODE_LENGTH) {
    throw new ApiError(400, 'invalid_code', 'That room code is not valid.');
  }
  return code;
}

function validateName(value: unknown): string {
  const result = validateDisplayName(value);
  if (!result.ok) {
    throw new ApiError(400, 'invalid_name', result.message);
  }
  return result.name;
}

function nameTaken(room: RoomRecord, name: string): boolean {
  const lower = name.toLowerCase();
  return room.members.some((member) => member.name.toLowerCase() === lower);
}

export async function createRoom(request: Request, rawName: unknown): Promise<RoomSession> {
  const name = validateName(rawName);
  const store = getStore(request);
  const token = randomToken();
  const now = Date.now();
  const id = memberId();

  for (let attempt = 0; attempt < 6; attempt += 1) {
    const code = randomRoomCode();
    const tokenHash = await hashMemberToken(request, code, token);
    const room: RoomRecord = {
      v: ROOM_VERSION,
      code,
      createdAt: now,
      updatedAt: now,
      hostId: id,
      members: [{ id, name, tokenHash, joinedAt: now, lastSeenAt: now }],
      queue: [],
      playback: { state: 'idle', current: null, positionMs: 0, startedAt: 0 },
    };
    const created = await store.setNx(
      roomKey(code),
      JSON.stringify(room),
      roomTtlSeconds(room, now),
    );
    if (!created) continue;
    const member = room.members[0];
    return { code, token, memberId: id, room: stateView(room, member, now) };
  }
  throw new ApiError(
    503,
    'service_unavailable',
    'Could not create a room right now. Try again in a moment.',
  );
}

export async function joinRoom(
  request: Request,
  rawCode: string,
  rawName: unknown,
): Promise<RoomSession> {
  const code = validateCode(rawCode);
  const name = validateName(rawName);
  const store = getStore(request);
  const token = randomToken();
  const tokenHash = await hashMemberToken(request, code, token);
  const id = memberId();

  return withRoom(store, code, (room, now) => {
    pruneMembers(room, now);
    if (room.members.length >= MEMBER_LIMIT) {
      throw new ApiError(409, 'room_full', 'That room is full.');
    }
    if (nameTaken(room, name)) {
      throw new ApiError(409, 'name_taken', 'Someone in the room already uses that name.');
    }
    room.members.push({ id, name, tokenHash, joinedAt: now, lastSeenAt: now });
    if (!room.hostId) room.hostId = id;
    const member = room.members[room.members.length - 1]!;
    return { code, token, memberId: id, room: stateView(room, member, now) };
  });
}

export async function getRoomState(
  request: Request,
  rawCode: string,
  rawToken: string | null,
): Promise<RoomStateView> {
  const code = validateCode(rawCode);
  const token = requireToken(rawToken);
  const tokenHash = await hashMemberToken(request, code, token);
  const store = getStore(request);
  const now = Date.now();
  const snapshot = await readRoom(store, code);
  if (!snapshot || hasExpired(snapshot, now)) {
    if (snapshot) await store.del(roomKey(code));
    throw new ApiError(404, 'room_not_found', 'That room has ended.');
  }
  const member = authMember(snapshot, tokenHash);
  const view = stateView(snapshot, member, now);

  // Refresh presence at most every few minutes. This keeps the idle TTL alive
  // without turning every poll into a write.
  if (member.lastSeenAt < now - LAST_SEEN_WRITE_MS) {
    try {
      return await withRoom(store, code, (room, writeNow) => {
        const current = authMember(room, tokenHash);
        current.lastSeenAt = writeNow;
        pruneMembers(room, writeNow);
        if (!room.members.some((entry) => entry.id === current.id)) {
          throw new ApiError(401, 'invalid_session', 'That room session is no longer valid.');
        }
        return stateView(room, current, writeNow);
      });
    } catch (error) {
      // A busy room can still be read; presence will catch up later. Real
      // failures (an ended room, a removed member) must still reach the client.
      if (error instanceof ApiError && error.code === 'busy') return view;
      throw error;
    }
  }
  return view;
}

export async function addToRoom(
  request: Request,
  rawCode: string,
  rawToken: string | null,
  rawVideoId: unknown,
): Promise<RoomStateView> {
  const code = validateCode(rawCode);
  const token = requireToken(rawToken);
  const videoId = youtubeVideoId(rawVideoId);
  if (!videoId) {
    throw new ApiError(400, 'invalid_video', 'That YouTube link is not valid.');
  }
  const tokenHash = await hashMemberToken(request, code, token);
  const store = getStore(request);
  const now = Date.now();

  const snapshot = await readRoom(store, code);
  if (!snapshot || hasExpired(snapshot, now)) {
    throw new ApiError(404, 'room_not_found', 'That room has ended.');
  }
  const member = authMember(snapshot, tokenHash);
  advanceIfFinished(snapshot, now);
  if (snapshot.queue.length >= QUEUE_LIMIT) {
    throw new ApiError(409, 'queue_full', 'The queue is full. Let a few songs play first.');
  }
  if (futurePicks(snapshot, member) >= PICKS_PER_MEMBER) {
    throw new ApiError(
      409,
      'pick_limit',
      `You already have ${PICKS_PER_MEMBER} songs waiting. Let one play first.`,
    );
  }
  // Claim the cooldown before spending quota. Otherwise a member could fire
  // many concurrent adds and make Solo fetch every video before the first
  // request records its cooldown.
  const cooldownKey = addCooldownKey(code, member.id);
  if (!(await store.setNx(cooldownKey, '1', ADD_COOLDOWN_SECONDS))) {
    const ttl = await store.ttl(cooldownKey);
    throw new ApiError(429, 'slow_down', 'Wait a few seconds before adding another song.', {
      retryAt: now + Math.max(1, ttl) * 1000,
      scope: 'room',
    });
  }

  await guardYouTubeTraffic(request);
  await reserveYouTubeUnits(store, 1);
  let track: YouTubeTrack | null;
  try {
    track = await getMusicVideo(videoId);
  } catch (error) {
    if (error instanceof YouTubeQuotaExceededError) {
      // Match the proxy endpoints: remember the exhausted quota and give the
      // client a real retry time so it can show the blocked screen.
      await markYouTubeQuotaExhausted(store);
      throw youtubeQuotaError();
    }
    throw error;
  }
  if (!track) {
    throw new ApiError(
      404,
      'video_unavailable',
      'That video is private, blocked or not embeddable. Pick another.',
    );
  }

  return withRoom(store, code, async (room, writeNow) => {
    const current = authMember(room, tokenHash);
    current.lastSeenAt = writeNow;
    advanceIfFinished(room, writeNow);
    if (room.queue.length >= QUEUE_LIMIT) {
      throw new ApiError(409, 'queue_full', 'The queue is full. Let a few songs play first.');
    }
    if (futurePicks(room, current) >= PICKS_PER_MEMBER) {
      throw new ApiError(
        409,
        'pick_limit',
        `You already have ${PICKS_PER_MEMBER} songs waiting. Let one play first.`,
      );
    }
    room.queue.push({
      id: entryId(),
      videoId: track.id,
      name: cleanText(track.name, MAX_TRACK_NAME),
      artist: cleanText(track.artist, MAX_ARTIST_NAME) || 'YouTube',
      artworkUrl: track.artworkUrl,
      durationMs: track.durationMs,
      addedAt: writeNow,
      addedBy: { id: current.id, name: current.name },
    });
    return stateView(room, current, writeNow);
  });
}

export async function controlRoom(
  request: Request,
  rawCode: string,
  rawToken: string | null,
  rawAction: unknown,
): Promise<RoomStateView> {
  const code = validateCode(rawCode);
  const token = requireToken(rawToken);
  const action = rawAction;
  if (action !== 'play' && action !== 'pause' && action !== 'skip') {
    throw new ApiError(400, 'invalid_action', 'That playback control is not supported.');
  }
  const tokenHash = await hashMemberToken(request, code, token);
  const store = getStore(request);

  return withRoom(store, code, (room, now) => {
    const member = authMember(room, tokenHash);
    member.lastSeenAt = now;
    if (member.id !== room.hostId) {
      throw new ApiError(403, 'not_host', 'Only the host can control playback.');
    }
    advanceIfFinished(room, now);
    if (action === 'play') play(room, now);
    else if (action === 'pause') pause(room, now);
    else skip(room, now);
    return stateView(room, member, now);
  });
}

export async function removeFromRoom(
  request: Request,
  rawCode: string,
  rawToken: string | null,
  rawEntryId: unknown,
): Promise<RoomStateView> {
  const code = validateCode(rawCode);
  const token = requireToken(rawToken);
  if (typeof rawEntryId !== 'string' || !/^[A-Za-z0-9_-]{8,24}$/.test(rawEntryId)) {
    throw new ApiError(400, 'invalid_entry', 'That queue entry is not valid.');
  }
  const tokenHash = await hashMemberToken(request, code, token);
  const store = getStore(request);

  return withRoom(store, code, (room, now) => {
    const member = authMember(room, tokenHash);
    member.lastSeenAt = now;
    advanceIfFinished(room, now);
    const index = room.queue.findIndex((entry) => entry.id === rawEntryId);
    if (index < 0) {
      throw new ApiError(404, 'entry_not_found', 'That song is no longer in the queue.');
    }
    const entry = room.queue[index]!;
    if (entry.addedBy.id !== member.id && member.id !== room.hostId) {
      throw new ApiError(403, 'forbidden', 'Only the host or the person who added a song can remove it.');
    }
    room.queue.splice(index, 1);
    return stateView(room, member, now);
  });
}

export async function leaveRoom(
  request: Request,
  rawCode: string,
  rawToken: string | null,
): Promise<{ ended: boolean }> {
  const code = validateCode(rawCode);
  const token = requireToken(rawToken);
  const tokenHash = await hashMemberToken(request, code, token);
  const store = getStore(request);

  return withRoom(store, code, (room) => {
    const member = authMember(room, tokenHash);
    room.members = room.members.filter((entry) => entry.id !== member.id);
    if (!room.members.length) return { ended: true };
    ensureHost(room);
    return { ended: false };
  });
}
