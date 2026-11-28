// Per-IP and global protection for the shared YouTube quota, plus smaller
// limits for room creation/join attempts.

import { ApiError } from './errors';
import { hashIp } from './crypto';
import { youtubeDailyUnitBudget } from './env';
import { getStore, type Store } from './store';

const MINUTE = 60_000;
const TEN_MINUTES = 10 * MINUTE;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const YT_BURST_LIMIT = 12;
const YT_TEN_MIN_LIMIT = 40;
const YT_DAY_LIMIT = 150;
const YT_GLOBAL_MIN_LIMIT = 30;

const PACIFIC = 'America/Los_Angeles';

const dayFormatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: PACIFIC,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

const hourFormatter = new Intl.DateTimeFormat('en-US', {
  timeZone: PACIFIC,
  hour: '2-digit',
  hour12: false,
  hourCycle: 'h23',
});

function pacificParts(date: Date): { year: number; month: number; day: number; hour: number } {
  const values: Record<string, string> = {};
  for (const part of dayFormatter.formatToParts(date)) {
    if (part.type !== 'literal') values[part.type] = part.value;
  }
  return {
    year: Number(values.year),
    month: Number(values.month),
    day: Number(values.day),
    hour: Number(hourFormatter.format(date)),
  };
}

export function pacificDayKey(now = Date.now()): string {
  const parts = pacificParts(new Date(now));
  return `${parts.year}-${String(parts.month).padStart(2, '0')}-${String(parts.day).padStart(2, '0')}`;
}

/**
 * YouTube's quota resets at midnight Pacific. Try both UTC offsets so the
 * answer stays correct across daylight-saving changes.
 */
export function nextPacificMidnight(now = Date.now()): number {
  const parts = pacificParts(new Date(now));
  const candidates = [
    Date.UTC(parts.year, parts.month - 1, parts.day + 1, 8, 0, 0),
    Date.UTC(parts.year, parts.month - 1, parts.day + 1, 7, 0, 0),
  ];
  for (const candidate of candidates) {
    if (candidate <= now) continue;
    const candidateParts = pacificParts(new Date(candidate));
    if (candidateParts.hour === 0) return candidate;
  }
  return now + DAY;
}

function blockIp(store: Store, ipHash: string, seconds = 3600): Promise<void> {
  return store.set(`solo:yt:block:${ipHash}`, '1', seconds);
}

async function assertNotBlocked(store: Store, ipHash: string): Promise<void> {
  const blockKey = `solo:yt:block:${ipHash}`;
  if (await store.get(blockKey)) {
    const ttl = await store.ttl(blockKey);
    throw new ApiError(
      429,
      'ip_blocked',
      'Too many requests came from this connection. Try again later.',
      { retryAt: Date.now() + Math.max(1, ttl) * 1000, scope: 'ip' },
    );
  }

  const upstreamKey = 'solo:yt:upstream-quota';
  const upstream = await store.get(upstreamKey);
  if (upstream) {
    const until = Number.parseInt(upstream, 10);
    if (Number.isFinite(until) && until > Date.now()) {
      throw new ApiError(
        429,
        'quota',
        'The shared YouTube search is used up for today. Try again after the Pacific-time reset.',
        { retryAt: until, scope: 'quota' },
      );
    }
    await store.del(upstreamKey);
  }
}

async function countWindow(
  store: Store,
  key: string,
  ttlSeconds: number,
): Promise<number> {
  // The store runs INCRBY + EXPIRE atomically, so a counter can never be
  // created without a reset time.
  return store.incrBy(key, 1, ttlSeconds);
}

export function youtubeQuotaError(now = Date.now()): ApiError {
  return new ApiError(
    429,
    'quota',
    'The shared YouTube search is used up for today. Try again after the Pacific-time reset.',
    { retryAt: nextPacificMidnight(now), scope: 'quota' },
  );
}

/**
 * Check every YouTube-backed request before it can spend quota. Hitting the
 * burst or sustained cap blocks the address for an hour.
 */
export async function guardYouTubeTraffic(
  request: Request,
): Promise<{ store: Store; ipHash: string }> {
  const store = getStore(request);
  const ipHash = await hashIp(request);
  await assertNotBlocked(store, ipHash);

  const now = Date.now();
  const minuteKey = `solo:yt:burst:${ipHash}:${Math.floor(now / MINUTE)}`;
  if ((await countWindow(store, minuteKey, 70)) > YT_BURST_LIMIT) {
    await blockIp(store, ipHash);
    throw new ApiError(
      429,
      'ip_blocked',
      'Too many requests came from this connection. Try again in about an hour.',
      { retryAt: now + HOUR, scope: 'ip' },
    );
  }

  const tenKey = `solo:yt:ten:${ipHash}:${Math.floor(now / TEN_MINUTES)}`;
  if ((await countWindow(store, tenKey, 620)) > YT_TEN_MIN_LIMIT) {
    await blockIp(store, ipHash);
    throw new ApiError(
      429,
      'ip_blocked',
      'Too many requests came from this connection. Try again in about an hour.',
      { retryAt: now + HOUR, scope: 'ip' },
    );
  }

  const dayKey = `solo:yt:count:${ipHash}:${pacificDayKey(now)}`;
  const dayCount = await countWindow(
    store,
    dayKey,
    Math.max(3600, Math.ceil((nextPacificMidnight(now) - now) / 1000) + 3600),
  );
  if (dayCount > YT_DAY_LIMIT) {
    // This cap is daily, so the block lasts until the Pacific-time reset
    // instead of expiring after an hour and immediately blocking again.
    const reset = nextPacificMidnight(now);
    await blockIp(
      store,
      ipHash,
      Math.max(1, Math.ceil((reset - now) / 1000)),
    );
    throw new ApiError(
      429,
      'ip_blocked',
      'This connection reached its daily YouTube limit. Try again after the Pacific-time reset.',
      { retryAt: reset, scope: 'ip' },
    );
  }

  const globalMinuteKey = `solo:yt:global:${Math.floor(now / MINUTE)}`;
  if ((await countWindow(store, globalMinuteKey, 90)) > YT_GLOBAL_MIN_LIMIT) {
    throw new ApiError(
      429,
      'global_rate',
      'Lots of people are searching right now. Try again in a moment.',
      { retryAt: (Math.floor(now / MINUTE) + 1) * MINUTE, scope: 'global' },
    );
  }

  return { store, ipHash };
}

/** Reserve the real Google quota units before making an upstream call. */
export async function reserveYouTubeUnits(store: Store, cost: number): Promise<void> {
  const units = Math.max(1, Math.floor(cost));
  const now = Date.now();
  const reset = nextPacificMidnight(now);
  const key = `solo:yt:budget:${pacificDayKey(now)}`;
  const ttl = Math.max(3600, Math.ceil((reset - now) / 1000) + 3600);
  const used = await store.incrBy(key, units, ttl);
  const budget = youtubeDailyUnitBudget();
  if (used > budget) {
    throw youtubeQuotaError(now);
  }
}

/** Remember an upstream quota error so the proxy stops hammering Google. */
export async function markYouTubeQuotaExhausted(store: Store): Promise<void> {
  const reset = nextPacificMidnight();
  await store.set('solo:yt:upstream-quota', String(reset), Math.max(60, Math.ceil((reset - Date.now()) / 1000)));
}

export async function guardGlobalRate(
  request: Request,
  name: string,
  limit: number,
  windowSeconds: number,
): Promise<void> {
  const store = getStore(request);
  const now = Date.now();
  const bucket = Math.floor(now / (windowSeconds * 1000));
  const key = `solo:rl:global:${name}:${bucket}`;
  const count = await countWindow(store, key, windowSeconds + 10);
  if (count > limit) {
    throw new ApiError(
      429,
      'slow_down',
      'Solo is busy right now. Try again in a moment.',
      { retryAt: (bucket + 1) * windowSeconds * 1000, scope: 'room' },
    );
  }
}

export async function guardRoomRate(
  request: Request,
  name: string,
  limit: number,
  windowSeconds: number,
): Promise<void> {
  const store = getStore(request);
  const ipHash = await hashIp(request);
  const now = Date.now();
  const bucket = Math.floor(now / (windowSeconds * 1000));
  const key = `solo:rl:${name}:${ipHash}:${bucket}`;
  const count = await countWindow(store, key, windowSeconds + 10);
  if (count > limit) {
    throw new ApiError(
      429,
      'slow_down',
      'Slow down a little, then try again.',
      { retryAt: (bucket + 1) * windowSeconds * 1000, scope: 'room' },
    );
  }
}

export async function guardRoomPoll(request: Request): Promise<void> {
  const store = getStore(request);
  const ipHash = await hashIp(request);
  const now = Date.now();
  const key = `solo:rl:poll:${ipHash}:${Math.floor(now / MINUTE)}`;
  const count = await countWindow(store, key, 90);
  if (count > 600) {
    throw new ApiError(
      429,
      'slow_down',
      'This connection is refreshing too quickly.',
      { retryAt: (Math.floor(now / MINUTE) + 1) * MINUTE, scope: 'room' },
    );
  }
}
