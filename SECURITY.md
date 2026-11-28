# Security

Solo is a browser app plus a small serverless API. Spotify playback and the
YouTube IFrame player run in the browser; YouTube search and Listen Together run
through Vercel Edge Functions backed by Upstash Redis (or Vercel KV).

This document describes the threat model, the controls in the code, the actions
the owner must take before a public launch, and the residual risks that remain.
No web app can honestly promise "no loopholes at all"; the goal is to close the
known classes of abuse, fail closed when configuration is wrong, and state the
remaining trade-offs plainly.

_Last reviewed: November 2026._

## Threat model

| Asset | Where it lives | Main risk |
| --- | --- | --- |
| Shared YouTube API key | Server environment only | Abuse of the owner's Google quota |
| `SOLO_SERVER_SECRET` | Server environment only | Forged IP identities or room tokens if leaked |
| Redis REST token | Server environment only | Full read/write access to rooms and limits |
| Spotify access and refresh tokens | `localStorage` (`solo.tokens`) | Theft through XSS or a malicious browser extension |
| Spotify Client ID | Compiled into the JS bundle | Public by design; copied but not secret |
| Room member tokens | `sessionStorage` in each tab; peppered hashes in Redis | Session hijack through XSS or a leaked token |
| Display names and song picks | Redis and every room member's screen | Harassment, unwanted content, privacy |
| Microphone audio and Studio recordings | Browser memory / local download | Local device or browser compromise |

Everything that crosses into Solo is treated as untrusted: URL parameters,
`localStorage`, `sessionStorage`, Spotify and YouTube responses,
LRCLIB/lyrics.ovh/iTunes data, room API responses, and messages or state from
third-party player SDKs. Data is validated at the point of use instead of
assuming a provider or the browser is honest.

Out of scope: a compromised operating system, a malicious browser extension with
page access, a compromised Spotify/Google/YouTube/Upstash origin, and physical
access to an unlocked device.

## Trust boundaries

1. **Browser → Edge API.** The browser is untrusted. Every mutation is
   same-origin, JSON-only, body-limited and rate-limited. The server never trusts
   a client-supplied name, room code, video ID, entry ID, playback action or
   timestamp.
2. **Edge API → Redis.** The store is a private dependency reached over HTTPS
   with a bearer token. Only hashed IP identities and hashed room tokens are
   written; raw IPs and raw member tokens are never stored.
3. **Edge API → Google.** The YouTube key is attached only to server requests.
   Upstream responses are size-capped, timeout-bounded and rebuilt into a small
   shape.
4. **Browser → Spotify / YouTube players.** Playback stays inside the official
   cross-origin players. Solo never proxies or records provider audio except
   during an explicit local Studio take.

## Public by design, not secrets

### Spotify Client ID

The Client ID is public for the PKCE flow. There is **no Spotify Client Secret**
anywhere in the repository, environment or bundle, and there must never be one.
Authorization codes are bound to the exact registered redirect URI and a one-time
PKCE verifier, so a copied Client ID cannot by itself receive another visitor's
tokens.

### Server-only values

`YOUTUBE_API_KEY`, `SOLO_SERVER_SECRET`, and the Redis/KV REST credentials are
read from `process.env` by the Edge Functions. They are never defined through
`VITE_*` names, never compiled into the bundle, and never returned by an
endpoint. `VITE_*` values are public by definition and are limited to the Spotify
Client ID, an optional redirect URI, and local/self-hosted feature flags.

## Implemented controls

### Edge HTTP layer (`api/_lib/http.ts`, `api/_lib/together.ts`)

- Every route is same-origin. Cross-site `Sec-Fetch-Site`, `Origin: null`, a
  mismatched `Origin`, and non-HTTPS extra origins are rejected. Mutations also
  require the `X-Solo-Client: web` header, which a plain HTML form cannot set.
- Methods are checked explicitly; unknown routes and malformed percent-encoding
  return a bounded JSON `404`, never a stack trace.
- JSON bodies must use `application/json`, are streamed with a hard byte cap,
  reject invalid UTF-8, and must decode to an object. Non-JSON bodies are `415`.
- Errors are mapped to a small `{ error: { code, message, retryAt, scope,
  requestId } }` shape. Internal errors, upstream details and stack traces are
  never returned.
- API responses send `Cache-Control: no-store`, `X-Content-Type-Options:
  nosniff`, `Referrer-Policy: no-referrer`, `Vary: Origin`,
  `Cross-Origin-Resource-Policy: same-origin`, a restrictive API CSP, and a
  request ID. `Retry-After` accompanies rate-limit errors.
- No CORS response headers are sent. A cross-origin page cannot read a room even
  if it obtains a token.

### Identity and rate limits (`api/_lib/crypto.ts`, `api/_lib/limits.ts`)

- A client identity is `HMAC-SHA256(secret, "solo-ip-v1" || client IP)`. Raw IPs
  are never stored. The same IP always maps to the same bucket for a given
  deployment secret.
- On Vercel, the platform-controlled `x-vercel-forwarded-for` header is used;
  Cloudflare Pages uses `cf-connecting-ip`, and Netlify uses
  `x-nf-client-connection-ip`. A self-hosted reverse proxy must overwrite
  `X-Forwarded-For`; otherwise a visitor could choose their own bucket.
- YouTube traffic: 12 requests/minute, 40 per 10 minutes, and 150 per day per
  identity. Burst or sustained abuse writes a one-hour block. The daily cap
  writes a block that lasts until the Pacific-time quota reset.
- Shared YouTube traffic: 30 requests/minute globally. A full minute returns a
  short `global_rate` countdown instead of spending more quota.
- Google quota: Solo reserves units in Redis before each upstream call and stops
  at `YOUTUBE_DAILY_UNIT_BUDGET` (default 9,500 of 10,000). An upstream quota
  error is remembered until the next Pacific midnight.
- Search results are cached for one hour and trending for 30 minutes, keyed by a
  SHA-256 of the normalized query/language/region and the limit. Every request
  still passes the abuse checks before a cache hit is served.
- Counter increments and their expiry run as one Redis script, so a crash cannot
  leave a counter without a reset time.
- Room limits: create 5 per 10 minutes, join 20 per 10 minutes, add 30 per
  minute, control 30 per minute, remove 20 per minute, leave 10 per minute, and
  poll 600 per minute. Global create/join ceilings apply on top.

### YouTube proxy (`api/_lib/youtube-http.ts`, `api/_lib/youtube.ts`)

- The API key is read from the server environment and validated before use. A
  deployment with no valid key returns `503 not_configured`; it never falls back
  to a browser key or an unauthenticated call.
- Queries are length-capped and control characters are stripped. Language and
  region are restricted to short well-formed codes. Limits are bounded.
- Upstream requests use a dedicated origin, `cache: 'no-store'`,
  `credentials: 'omit'`, `redirect: 'error'`, `referrerPolicy: 'no-referrer'`,
  and an 8-second timeout. Refusing redirects keeps the key from being forwarded
  to another endpoint.
- Upstream bodies are read with a 2 MB cap. Video IDs, titles, channel names,
  artwork URLs and durations are rebuilt into a small shape; titles are decoded
  with a manual entity decoder, never by parsing HTML.
- Private, non-public and non-embeddable videos are rejected before they can be
  queued.
- Quota errors are mapped to a `429 quota` response with a real Pacific-midnight
  retry time and the `quota` scope, so the client can show the blocked screen.

### Listen Together (`api/_lib/rooms.ts`)

- A room code is six characters from a 32-character alphabet (`0/O`, `1/I`
  removed). It is an invitation, not an authorization secret.
- Joining returns a random 32-byte bearer token. Only
  `HMAC-SHA256(secret, "solo-room-token-v1" || code || token)` is stored. Tokens
  are compared in constant time and scoped to one room.
- The server is authoritative for names, membership, the queue, host status and
  playback. A client cannot insert arbitrary track metadata: the server fetches
  the video through `videos.list` and stores the resulting title, channel,
  artwork and duration.
- Display names are validated on the server with the same rules as the browser:
  2–20 ASCII letters/numbers, at least one letter, no spaces or symbols, no
  reserved names, and a repeat-aware banned-term check.
- Room writes take a short Redis `SET NX` lock, re-read state under the lock, and
  release it with a compare-and-delete script. Two members cannot overwrite each
  other's queue changes.
- Caps: 12 members, 50 queue entries, 10 future picks per member, a 4-second
  per-member add cooldown, a 12-hour idle TTL and a 24-hour hard lifetime.
- Only the host can play, pause or skip. The host passes to the earliest
  remaining member if they leave. A room ends when its last member leaves.
- Playback is derived from `startedAt + positionMs`; the server advances the
  queue even when no tab is open. Clients follow snapshots and refresh when the
  video ends, so a modified client cannot desynchronize anyone else.
- Corrupt room state is deleted rather than trusted. Room records are revalidated
  field by field when read.

### Browser client (`src/lib/*`, `src/ui.ts`)

- The public build uses the proxy and never asks for credentials. Development and
  self-hosted copies can opt into personal keys with
  `VITE_ALLOW_PERSONAL_KEYS=1`; the runtime treats a missing flag as public
  (fail closed).
- YouTube responses are rebuilt into `YouTubeTrack` objects; video IDs must be
  exactly 11 URL-safe characters and artwork must be HTTPS.
- Together responses are rebuilt and bounded before they reach the DOM. A room
  token is kept in `sessionStorage` and sent only in the `Authorization` header.
- The app does not assign `innerHTML`, `outerHTML`, `insertAdjacentHTML`, or
  `document.write`. Icons are parsed as SVG with `DOMParser`; all other content
  is appended as text nodes.
- No `eval`, `new Function`, `javascript:` URLs, or `srcdoc`.
- External links use `rel="noopener noreferrer"`; recording downloads use local
  `blob:` URLs.
- Provider and room errors are length-capped before display.

### Spotify OAuth (`src/lib/auth.ts`)

- Authorization Code flow with **PKCE S256**; no client secret.
- A random verifier and `state` are generated per sign-in and kept in
  `sessionStorage`. The callback compares `state` in constant time and removes
  the PKCE record before exchanging the code.
- The exact registered redirect URI is sent with both requests.
  `VITE_SPOTIFY_REDIRECT_URI` is accepted only when it is HTTPS or an HTTP
  loopback address.
- OAuth material is removed from the address bar and history with
  `history.replaceState`.
- Token requests use `cache: 'no-store'`, `credentials: 'omit'`,
  `redirect: 'error'`, `referrerPolicy: 'no-referrer'`, and a timeout. Refusing
  redirects keeps the authorization code, verifier and refresh token from being
  replayed elsewhere.
- Tokens must be bounded URL-safe strings with a plausible expiry. Corrupt
  records are deleted instead of trusted. Concurrent refreshes share one request;
  a session epoch prevents an old refresh from overwriting a newer sign-in.

### Store (`api/_lib/store.ts`)

- Production uses the Upstash Redis / Vercel KV REST protocol over HTTPS. The
  URL must be HTTPS (HTTP is accepted only for loopback), and embedded
  credentials are rejected.
- Store requests use a bearer token, `cache: 'no-store'`, `credentials: 'omit'`,
  `redirect: 'error'`, `referrerPolicy: 'no-referrer'`, and a timeout.
- A deployment with no store fails closed with `503`. The in-memory store is
  available only for a genuinely loopback request and is never used on a
  deployed origin.
- Atomic operations (NX locks, compare-and-delete, increment-with-expiry) run as
  Redis scripts or single commands.

### Content Security Policy and headers

The canonical CSP is defined once in `vite.config.ts` and is also sent by
`vercel.json`. A build-time copy is injected into `dist/index.html` as a `<meta>`
fallback for static hosts that ignore custom headers. `frame-ancestors` and
`upgrade-insecure-requests` are intentionally omitted from the meta copy because
browsers ignore them there; the hosting headers carry both.

The policy:

- `default-src 'self'`, `base-uri 'none'`, `object-src 'none'`,
  `frame-ancestors 'none'`, `form-action 'self'`, `manifest-src 'self'`.
- Scripts only from Solo, `https://www.youtube.com` (IFrame API), and
  `https://sdk.scdn.co` (Web Playback SDK). No `unsafe-eval`.
- Frames only from YouTube, YouTube No-Cookie, Spotify's SDK and web player.
- Connections only to Solo, the Spotify API/accounts/CDN, Google APIs, YouTube,
  LRCLIB, lyrics.ovh, and iTunes.
- Images only from Solo, Spotify CDNs, and YouTube/Google image hosts.
- Media only from Solo and the Spotify CDNs.
- Styles from Solo and Google Fonts; `'unsafe-inline'` is required for
  third-party players and dynamic layout styles. Fonts from Google Fonts.

`vercel.json` also sends:

- `Strict-Transport-Security: max-age=31536000; includeSubDomains`
- `X-Frame-Options: DENY`
- `X-Content-Type-Options: nosniff`
- `Referrer-Policy: strict-origin-when-cross-origin`
- `Permissions-Policy` allowing only the microphone for Solo
- `Cross-Origin-Opener-Policy: same-origin`
- `Cross-Origin-Resource-Policy: same-origin`
- `X-XSS-Protection: 0` (modern browsers use CSP, not the legacy filter)
- `X-Robots-Tag: noindex, nofollow` and `Cache-Control: no-store` on `/api/*`

`index.html` also sets a `strict-origin-when-cross-origin` referrer policy.
Production builds set `sourcemap: false`, so source code is not published through
DevTools.

### Service worker and PWA (`public/sw.js`, `src/lib/pwa.ts`)

- Only same-origin requests are handled. `/api/*`, Spotify, YouTube, lyrics, and
  other third-party requests are never intercepted or cached.
- Navigation is network-first. Only a successful, basic, `text/html` response is
  written to the shell cache, so a JSON error or redirected cross-origin response
  cannot replace the app shell.
- Hashed Vite assets, icons, and SVG files are cached after a successful fetch.
- The shell cache is versioned; a new version cleans the old cache.
- Service-worker updates use `updateViaCache: 'none'`, so a security fix is not
  delayed by a cached worker script.
- Install UI is rendered only when the browser exposes an install route, and it
  disappears after `appinstalled`, in standalone display modes, on iOS
  standalone, and on later visits using a persisted installed marker.

### Build and repository hygiene

- `.gitignore` excludes `.env`, `.env.*` (except `.env.example`), local tooling
  folders, logs, certificates, and private keys.
- No Spotify Client Secret, private key, or hardcoded API key is tracked. The
  YouTube key and Redis token are supplied only through the server environment.
- Public production builds set `__SOLO_ALLOW_PERSONAL_KEYS__` to `false`: no
  credential forms, stored personal keys are ignored, and `?client_id=` is
  stripped but not honoured. If a build ever omits the flag, the runtime treats
  it as public (fail closed).
- Invalid shared credentials produce a clean unavailable state instead of
  exposing a setup form.
- The app has no runtime npm dependencies, keeping the client bundle small and
  reducing supply-chain exposure.

## What Solo stores in this browser

| Key | Storage | Purpose / lifetime |
| --- | --- | --- |
| `solo.tokens` | `localStorage` | Spotify access + refresh token, until logout or revocation |
| `solo.pkce` | `sessionStorage` | One-time PKCE verifier + state, removed on callback |
| `solo.prefs` | `localStorage` | Volume, view, sensitivity and other preferences |
| `solo.installed` | `localStorage` | PWA install marker used to hide install prompts |
| `solo.youtubeKey` | `localStorage` | Only in development/self-hosted BYO mode |
| `solo.clientId` | `localStorage` | Only in development/self-hosted BYO mode |
| `solo.together.token.<CODE>` | `sessionStorage` | Room bearer token for this tab |
| `solo.together.name` | `localStorage` | Last display name, prefilled on the next join |

There are no Solo cookies. Microphone audio is processed in memory and is not
uploaded. Studio recordings are mixed locally and offered as a download. Redis
stores room names, song picks, hashed member tokens, hashed IP identities and
counters — no raw IP address and no raw room token.

## Owner launch checklist

### Vercel and Upstash

1. Set `SOLO_SERVER_SECRET` to at least 32 random characters
   (`openssl rand -base64 48`). Keep it stable; changing it invalidates every
   room and rate-limit bucket.
2. Connect Upstash Redis or Vercel KV and set exactly one URL/token pair. A
   deployment without persistent state must fail closed; do not ship a public
   build that relies on the in-memory store.
3. Keep server variables out of `VITE_*` names. Confirm the built JS contains no
   `AIza…` key, Redis token or `SOLO_SERVER_SECRET`.
4. Deploy `vercel.json` unchanged so the CSP, HSTS and security headers are
   served. The rewrite excludes `/api/`.
5. Use separate Production and Preview environments. Preview URLs are often
   public; do not give them production secrets or a production Spotify
   allowlist.
6. Confirm `dist/index.html` and `sw.js` are served with
   `Cache-Control: no-cache, no-store, must-revalidate`, hashed `/assets/*` files
   with a long immutable cache, and `/api/*` with `no-store`.
7. Confirm `/.git/HEAD` is not served.
8. If the host offers a WAF or edge rate limiting, use it for volumetric abuse.
   The app's limiter is per-IP and global, not a substitute for a network-level
   defense against a large botnet.

### Google Cloud (YouTube)

1. Create a dedicated API key for production and a separate one for local
   development.
2. **API restrictions:** allow only **YouTube Data API v3**.
3. **Application restrictions:** the key is used by a server, so a website
   (referrer) restriction is not appropriate and would break calls. Use **None**
   or an IP restriction only if your Edge egress addresses are stable.
4. Set budget alerts and review quota usage. The default 10,000-unit daily quota
   is the real abuse ceiling; Solo's default budget is 9,500.
5. Rotate the key if it was ever committed, pasted publicly, or abused, then
   update the Vercel environment variable. No rebuild is needed for server
   values.

### Spotify

1. Register the exact production redirect URI (`https://your-domain/callback`)
   and the local loopback URI (`http://127.0.0.1:5173/callback`). Scheme, host,
   port, path, and trailing slash must match.
2. Never add a Client Secret to Solo, its environment, or its repository.
3. Keep the OAuth scopes minimal. Solo requests profile read, playback control,
   streaming, and private/collaborative playlist read.
4. While the app is in Development Mode, add each singer under **User
   Management**. Development Mode is limited to a small allowlist; apply for
   extended quota before a public launch.
5. Use a Premium account for playback testing. Monitor the app's usage in the
   Spotify dashboard and revoke access for any compromised account.

### Verify after deploying

- `curl -sI https://your-domain/` shows the CSP, HSTS, `X-Content-Type-Options`,
  `X-Frame-Options`, `Referrer-Policy`, and `Permissions-Policy`.
- `https://your-domain/api/youtube/trending` returns JSON with a valid key and
  `503 not_configured` without one. A cross-origin request is rejected.
- DevTools → Console shows no CSP violations when opening a YouTube room, a
  Spotify room, and a Together room, and the players load.
- Creating a room, joining from a second tab, adding a song and pausing as host
  all work; a non-host control returns `403 not_host`.
- `dist/` contains no `.map` files, no `AIza…` key, no Redis token and no
  `SOLO_SERVER_SECRET`.
- The Install control is absent in the installed app and appears only when the
  browser offers installation.
- Spotify sign-in returns to the exact `/callback` URL and the token exchange
  succeeds.

## Residual risks and accepted trade-offs

1. **Spotify tokens in `localStorage`.** Spotify playback is a browser
   integration with no Solo account, so Solo cannot use `HttpOnly` cookies for
   it. Any script that achieves XSS on the origin can read the refresh token. The
   app reduces that likelihood with a strict CSP, no HTML injection sinks and
   validated data, but it cannot reduce the impact to zero. Users can revoke
   access at <https://www.spotify.com/account/apps/>.
2. **Room codes are invitations.** Anyone who has a code can join while the room
   exists. There is no per-person identity, password or moderation queue. Share
   codes only with trusted people. A leaked code lets someone add songs and see
   display names and picks until the host ends the room or the 24-hour lifetime
   expires.
3. **Display-name filtering is heuristic.** It blocks the requested terms and
   common leetspeak/stretched spellings, and rejects non-ASCII characters, but no
   static list catches every language, pun or deliberate evasion. A false
   positive is possible (for example a name containing a banned substring);
   false negatives are possible with novel spellings. The server repeats the
   check, but it is content policy, not a security boundary.
4. **Shared YouTube quota is a denial-of-service target.** Per-IP limits raise
   the cost of exhausting the quota, and the global minute cap slows a burst, but
   a distributed attacker or many shared connections can still use up the day's
   Google quota. The app then shows the quota screen until the Pacific reset.
   There is no paid quota failover.
5. **IP-based limits have collateral damage.** A school, office or carrier NAT
   shares one identity, so one abusive user can block everyone behind it for an
   hour. Conversely, an attacker with many addresses gets many buckets. A WAF or
   account-based limit is the stronger control for a large public launch.
6. **Platform IP headers are trusted.** On Vercel/Cloudflare/Netlify the
   platform overwrites the header Solo reads. A self-hosted deployment must put
   the API behind a reverse proxy that strips client-supplied forwarding headers.
   A direct-to-Node self-host would let visitors choose their own bucket.
7. **Persistent state is a hard dependency.** Together and rate limits are
   unavailable while Redis/KV is down. Solo fails closed rather than silently
   weakening limits. A cache or fallback would need a separate, carefully scoped
   design.
8. **Playback is ultimately client-side.** A modified client can play a
   different video locally or ignore the room clock. That affects only that
   listener; the server still owns the shared queue and every other client's
   state. It is not a content-DRM boundary.
9. **Third-party SDKs are loaded from provider-controlled URLs.** Their code can
   change without a Solo release. CSP limits which origins can run, but the SDK
   itself is trusted. There is no practical SRI for these dynamically loaded,
   frequently updated scripts.
10. **`style-src 'unsafe-inline'`.** The players and dynamic layout need inline
    styles. CSP still limits script execution and outbound connections, but CSS
    injection is not completely eliminated.
11. **Browser extensions and compromised devices are outside the app's control.**
    An extension with page access can read anything the page can read, including
    room tokens and Spotify tokens.
12. **Service-worker staleness.** Navigation is network-first and the cache is
    versioned, but an installed app can run a cached shell until it next loads
    online. Bump `VERSION` in `public/sw.js` when shell behaviour changes.
13. **No absolute guarantee.** Unknown browser bugs, dependency compromises,
    side channels and novel abuse patterns remain possible. This document lists
    known controls and known gaps; it is not a certification.

## Incident response

- **YouTube key exposed or quota drained:** restrict/rotate the key in Google
  Cloud, update the Vercel environment variable, review billing and quota logs,
  and keep the replacement key limited to YouTube Data API v3.
- **`SOLO_SERVER_SECRET` leaked:** rotate it immediately. Every live room and
  rate-limit bucket becomes invalid; members must rejoin. Review Redis for
  unexpected rooms.
- **Redis token leaked:** rotate the database token in Upstash/Vercel and update
  the environment. Assume room names, hashed tokens and counters were readable.
- **Spotify tokens suspected stolen:** sign out in Solo, revoke Solo's access at
  <https://www.spotify.com/account/apps/>, and reconnect.
- **XSS or malicious dependency suspected:** roll back to the last known-good
  deployment, review the diff and third-party scripts, rotate any credentials
  the page could reach, and ask affected visitors to revoke Spotify access.
- **Lost or stolen device:** revoke Spotify access from another device and sign
  out of the browser profile. Room tokens live only in that tab's
  `sessionStorage`; closing the tab ends them.

## Reporting a vulnerability

Please use the repository's **Security → Report a vulnerability** flow to open a
private advisory. Do not include live tokens, API keys, or personal data in a
public issue. Include the affected URL, browser, reproduction steps, and the
impact you observed.
