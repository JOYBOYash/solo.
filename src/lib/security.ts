// Runtime hardening helpers for data that crosses a trust boundary.
//
// Spotify, YouTube, LRCLIB and lyrics.ovh responses, URL parameters and
// localStorage are all untrusted input. These helpers keep that data inside
// small, known shapes before it reaches the DOM, another API call, or storage.

const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g;
const MAX_URL_LENGTH = 2048;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A single-line string with control characters removed and a hard length cap. */
export function text(value: unknown, max = 300): string {
  if (typeof value !== 'string') return '';
  return value
    .slice(0, Math.max(1, max))
    .replace(CONTROL_CHARS, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Like text(), but keeps line breaks. Used for lyrics and other long copy. */
export function multilineText(value: unknown, max = 100_000): string | null {
  if (typeof value !== 'string') return null;
  const cleaned = value
    .slice(0, Math.max(1, max))
    .replace(/\r\n?/g, '\n')
    .replace(CONTROL_CHARS, '')
    .trim();
  return cleaned || null;
}

/** A finite number clamped to a safe range. */
export function number(value: unknown, fallback = 0, min = -Number.MAX_VALUE, max = Number.MAX_VALUE): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

/** An HTTPS URL with no embedded credentials, or null. */
export function httpsUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const raw = value.trim();
  if (!raw || raw.length > MAX_URL_LENGTH) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:') return null;
    if (url.username || url.password) return null;
    return url.href;
  } catch {
    return null;
  }
}

/** A Spotify object id (base62, short) or null. */
export function spotifyId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const id = value.trim();
  if (id.length > 64) return null;
  return /^[A-Za-z0-9]{1,64}$/.test(id) ? id : null;
}

/**
 * A Spotify URI. Legacy user playlists use spotify:user:<id>:playlist:<id>;
 * modern objects use spotify:track:<id> / spotify:playlist:<id>.
 */
export function spotifyUri(
  value: unknown,
  kind?: 'track' | 'playlist',
): string | null {
  if (typeof value !== 'string') return null;
  const raw = value.trim();
  if (raw.length > 200) return null;
  const match =
    /^spotify:(?:user:[A-Za-z0-9]{1,64}:)?(track|playlist):[A-Za-z0-9]{1,64}$/.exec(
      raw,
    );
  if (!match) return null;
  if (kind && match[1] !== kind) return null;
  return raw;
}

/** A YouTube video id is exactly 11 URL-safe characters. */
export function youtubeVideoId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const id = value.trim();
  if (id.length !== 11) return null;
  return /^[A-Za-z0-9_-]{11}$/.test(id) ? id : null;
}

/** A Spotify Connect device id, as returned by the Web Playback SDK. */
export function deviceId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const id = value.trim();
  if (id.length < 8 || id.length > 128) return null;
  return /^[A-Za-z0-9_-]{8,128}$/.test(id) ? id : null;
}

/** Candidate URLs from an API image array, capped and HTTPS-only. */
export function httpsImages(value: unknown, max = 6): { url: string }[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: { url: string }[] = [];
  for (const entry of value.slice(0, max)) {
    if (!isRecord(entry)) continue;
    const url = httpsUrl(entry.url);
    if (url) out.push({ url });
  }
  return out.length ? out : undefined;
}

/** Constant-time-ish comparison for short secrets such as the OAuth state. */
export function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}
