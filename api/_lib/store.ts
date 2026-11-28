// Persistent state for rate limits, YouTube quota and Listen Together rooms.
//
// Production uses Upstash Redis / Vercel KV over REST. The in-memory store is
// only for loopback development; a deployed API with no store fails closed.

import { ApiError, StoreUnavailableError } from './errors';
import { isLocalRequest, storeConfig } from './env';

export interface Store {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlSeconds: number): Promise<void>;
  setNx(key: string, value: string, ttlSeconds: number): Promise<boolean>;
  del(key: string): Promise<void>;
  expire(key: string, ttlSeconds: number): Promise<boolean>;
  ttl(key: string): Promise<number>;
  /**
   * Increment a counter and guarantee it expires. INCRBY + EXPIRE run as one
   * Redis script so a crash between the two commands cannot leave a counter
   * that never resets. Callers must pass a fixed-window bucket as the key;
   * refreshing the TTL on every increment is therefore harmless.
   */
  incrBy(key: string, amount: number, ttlSeconds: number): Promise<number>;
  compareAndDelete(key: string, value: string): Promise<boolean>;
}

const COMMAND_TIMEOUT_MS = 3500;

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs = COMMAND_TIMEOUT_MS,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

class RedisStore implements Store {
  private readonly url: string;
  private readonly token: string;

  constructor(url: string, token: string) {
    this.url = url;
    this.token = token;
  }

  private async command(args: (string | number)[]): Promise<unknown> {
    let response: Response;
    try {
      response = await fetchWithTimeout(this.url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(args),
        cache: 'no-store',
        credentials: 'omit',
        redirect: 'error',
        referrerPolicy: 'no-referrer',
      });
    } catch {
      throw new StoreUnavailableError();
    }
    if (!response.ok) throw new StoreUnavailableError();
    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      throw new StoreUnavailableError();
    }
    if (typeof payload !== 'object' || payload === null) {
      throw new StoreUnavailableError();
    }
    const record = payload as { result?: unknown; error?: unknown };
    if (record.error) throw new StoreUnavailableError();
    return record.result;
  }

  async get(key: string): Promise<string | null> {
    const result = await this.command(['GET', key]);
    return typeof result === 'string' ? result : null;
  }

  async set(key: string, value: string, ttlSeconds: number): Promise<void> {
    const ttl = Math.max(1, Math.floor(ttlSeconds));
    await this.command(['SET', key, value, 'EX', ttl]);
  }

  async setNx(key: string, value: string, ttlSeconds: number): Promise<boolean> {
    const ttl = Math.max(1, Math.floor(ttlSeconds));
    const result = await this.command(['SET', key, value, 'EX', ttl, 'NX']);
    return result === 'OK';
  }

  async del(key: string): Promise<void> {
    await this.command(['DEL', key]);
  }

  async expire(key: string, ttlSeconds: number): Promise<boolean> {
    const ttl = Math.max(1, Math.floor(ttlSeconds));
    const result = await this.command(['EXPIRE', key, ttl]);
    return result === 1;
  }

  async ttl(key: string): Promise<number> {
    const result = await this.command(['TTL', key]);
    return typeof result === 'number' ? result : -2;
  }

  async incrBy(key: string, amount: number, ttlSeconds: number): Promise<number> {
    const script =
      "local n = redis.call('INCRBY', KEYS[1], ARGV[1]) " +
      "redis.call('EXPIRE', KEYS[1], ARGV[2]) " +
      'return n';
    const result = await this.command([
      'EVAL',
      script,
      1,
      key,
      Math.floor(amount),
      Math.max(1, Math.floor(ttlSeconds)),
    ]);
    return typeof result === 'number' ? result : Number(result) || 0;
  }

  async compareAndDelete(key: string, value: string): Promise<boolean> {
    const script =
      "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) else return 0 end";
    const result = await this.command(['EVAL', script, 1, key, value]);
    return result === 1;
  }
}

interface MemoryEntry {
  value: string;
  expiresAt: number;
}

class MemoryStore implements Store {
  private readonly entries = new Map<string, MemoryEntry>();
  private static readonly MAX_ENTRIES = 5000;

  private live(key: string): MemoryEntry | null {
    const entry = this.entries.get(key);
    if (!entry) return null;
    if (entry.expiresAt !== 0 && entry.expiresAt <= Date.now()) {
      this.entries.delete(key);
      return null;
    }
    return entry;
  }

  private cap(): void {
    if (this.entries.size <= MemoryStore.MAX_ENTRIES) return;
    const now = Date.now();
    for (const [key, entry] of this.entries) {
      if (entry.expiresAt !== 0 && entry.expiresAt <= now) this.entries.delete(key);
    }
    while (this.entries.size > MemoryStore.MAX_ENTRIES) {
      const oldest = this.entries.keys().next().value as string | undefined;
      if (!oldest) break;
      this.entries.delete(oldest);
    }
  }

  async get(key: string): Promise<string | null> {
    return this.live(key)?.value ?? null;
  }

  async set(key: string, value: string, ttlSeconds: number): Promise<void> {
    this.entries.set(key, {
      value,
      expiresAt: Date.now() + Math.max(1, Math.floor(ttlSeconds)) * 1000,
    });
    this.cap();
  }

  async setNx(key: string, value: string, ttlSeconds: number): Promise<boolean> {
    if (this.live(key)) return false;
    await this.set(key, value, ttlSeconds);
    return true;
  }

  async del(key: string): Promise<void> {
    this.entries.delete(key);
  }

  async expire(key: string, ttlSeconds: number): Promise<boolean> {
    const entry = this.live(key);
    if (!entry) return false;
    entry.expiresAt = Date.now() + Math.max(1, Math.floor(ttlSeconds)) * 1000;
    return true;
  }

  async ttl(key: string): Promise<number> {
    const entry = this.live(key);
    if (!entry) return -2;
    if (entry.expiresAt === 0) return -1;
    return Math.max(1, Math.ceil((entry.expiresAt - Date.now()) / 1000));
  }

  async incrBy(key: string, amount: number, ttlSeconds: number): Promise<number> {
    const entry = this.live(key);
    const current = entry ? Number.parseInt(entry.value, 10) || 0 : 0;
    const next = current + Math.floor(amount);
    this.entries.set(key, {
      value: String(next),
      expiresAt: Date.now() + Math.max(1, Math.floor(ttlSeconds)) * 1000,
    });
    this.cap();
    return next;
  }

  async compareAndDelete(key: string, value: string): Promise<boolean> {
    const entry = this.live(key);
    if (!entry || entry.value !== value) return false;
    this.entries.delete(key);
    return true;
  }
}

const globalStore = globalThis as typeof globalThis & {
  __soloMemoryStore?: MemoryStore;
};

let cachedRedis: { key: string; store: RedisStore } | null = null;

function redisStore(url: string, token: string): RedisStore {
  const key = `${url}\n${token}`;
  if (cachedRedis?.key === key) return cachedRedis.store;
  const store = new RedisStore(url, token);
  cachedRedis = { key, store };
  return store;
}

/** Resolve the store or fail closed. */
export function getStore(request: Request): Store {
  const config = storeConfig();
  if (config) return redisStore(config.url, config.token);
  if (!isLocalRequest(request)) {
    throw new ApiError(
      503,
      'service_unavailable',
      'Listen Together is not available on this deployment yet.',
    );
  }
  if (!globalStore.__soloMemoryStore) {
    globalStore.__soloMemoryStore = new MemoryStore();
  }
  return globalStore.__soloMemoryStore;
}
