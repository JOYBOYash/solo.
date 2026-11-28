# Solo — a solo duet player

Solo plays a song, listens while you sing, and carries every part you leave
behind. When your voice drops, the original vocals pick the song straight back
up — a duet, solo.

Two sources, both played by their official web players:

- **YouTube** — free. Search and trending run through Solo's server proxy, so
  the Google API key never reaches the browser and visitors need no setup.
- **Spotify** — optional. Your playlists with a shared Spotify app Client ID and
  a Premium account.

There is also **Listen Together**: a shared room where friends add YouTube songs
to one first-in, first-out queue and sing in turn.

```
┌──────────────────────────────────────────────────────────┐
│  Solo is singing          ○── the artist's vocals play     │
│                                                            │
│  you start singing  ──▶  the mix ducks to a backing level  │
│  you stop singing   ──▶  the vocals come straight back     │
└──────────────────────────────────────────────────────────┘
```

## What it does

- **YouTube mode** — live search and trending music through the YouTube Data
  API v3, with a visual thumbnail grid. Playback uses the official YouTube
  IFrame player, which stays visible in a small dock inside the room.
- **Spotify mode** — connect your Spotify account with PKCE (a shared app Client
  ID, or your own on self-hosted copies), browse your playlists, search
  Spotify-wide, and play through the Web Playback SDK.
- **Room** — a dark, icon-first stage. Time-synced lyrics from LRCLIB (with a
  lyrics.ovh fallback), a live mic meter, and artwork-tinted ambience.
- **Duet engine** — while the mic hears your voice, the song drops to a backing
  level (60% by default). Stop, and the record comes back. Auto mode listens
  with an adaptive noise floor; Manual mode lets you hold the lead.
- **Three views** — **Lyrical** for synced words, **Theatre** for one full-bleed
  wave or lava visual, **Studio** for a lyric teleprompter, pitch guide and an
  explicit take recorder.
- **Studio takes** — record your microphone plus the song into one file on your
  device. Nothing is uploaded.
- **Listen Together** — pick a name, create or join a room, add YouTube songs,
  and let the server run the queue in order. The host controls play/pause/skip;
  every screen follows the same clock.
- **Installable PWA** — manifest, icons, offline shell and the browser's native
  install prompt.
- **Setup guides** — short in-app modals plus full articles at `#/guides`,
  `#/guides/youtube` and `#/guides/spotify`.

### The honest engineering note

Both sources render audio inside cross-origin iframes. That audio cannot be
tapped into the Web Audio API, so Solo controls the duet with each player's
**official volume control**. During a Studio take, the song is captured from
this browser tab instead. No vocals are removed and no stream is modified — you
always sing *with* the record, and the record sings back when you rest.

## Architecture

```
Browser (Vite + TypeScript SPA)
  ├─ Spotify Web Playback SDK     PKCE, public Client ID only
  ├─ YouTube IFrame Player        official embedded player
  └─ /api/youtube/*  /api/together/*
         │
         ▼
Vercel Edge Functions (api/)
  ├─ same-origin checks, JSON limits, rate limits
  ├─ HMAC identities and room-token hashes
  ├─ YouTube proxy + short-lived result cache
  └─ Listen Together room/queue/playback state
         │
         ├── Upstash Redis or Vercel KV (REST)
         └── YouTube Data API v3 (server key)
```

The browser never receives the shared YouTube key. Server secrets and the
database live only in the deployment environment. A public build also never
shows a credential form: a missing source becomes a clean unavailable state.

Production **fails closed**. If `SOLO_SERVER_SECRET`, the Redis/KV connection or
`YOUTUBE_API_KEY` is missing, the affected API returns `503` instead of falling
back to an insecure in-memory store. The in-memory store exists only for
loopback development.

## Requirements

- **Node.js 20.19+ / 22+** for local development.
- **A modern browser.** Chrome or Edge on desktop for Studio recording.
- **For a public deployment:** a Vercel project, an Upstash Redis database (or
  Vercel KV), a Google Cloud API key with YouTube Data API v3 enabled, and a
  long random `SOLO_SERVER_SECRET`.
- **YouTube mode:** a Google Cloud project with the YouTube Data API v3 enabled.
  The free daily quota is 10,000 units; a search costs about 101 units and
  trending costs 1. Solo caches search results for an hour and trending for
  30 minutes to stay inside it.
- **Spotify mode:** a Spotify developer app Client ID, your account on the app's
  User Management allowlist in Development Mode, and Spotify Premium for
  playback. No client secret is used.

## Run it locally

```bash
npm install
copy .env.example .env.local
npm run dev
```

Open **http://127.0.0.1:5173**. Spotify only accepts loopback IP redirect URIs,
so use `127.0.0.1` rather than `localhost` if you plan to connect Spotify.

`npm run dev` serves the real API through a Vite middleware: `/api/youtube/*`
and `/api/together/*` run against the same TypeScript handlers as production.
Local development uses an in-memory store and a random per-process secret, so
Listen Together works without any configuration.

For local YouTube search through the proxy, set these in `.env.local`:

```dotenv
YOUTUBE_API_KEY=your-google-api-key
VITE_YOUTUBE_PROXY=1
```

Without `VITE_YOUTUBE_PROXY`, a development build offers the bring-your-own-key
screen instead. Either way, the browser never sees a key in a production build.

`npm run preview` serves the built static shell only. It does **not** run the
API; use `npm run dev` or `vercel dev` when you need `/api/*`.

### Scripts

| Command | What it does |
| --- | --- |
| `npm run dev` | Vite dev server + local API on `127.0.0.1:5173` |
| `npm run typecheck` | TypeScript check for `src/`, `api/` and the Vite config |
| `npm run build` | Type-check and build the production bundle into `dist/` |
| `npm run preview` | Static preview of `dist/` on `127.0.0.1:4173` (no API) |

## Deploy on Vercel

Solo targets **Vercel Edge Functions + Upstash Redis** (or Vercel KV). The `api/`
folder is detected automatically; no framework adapter is needed.

1. **Create the database.** In Upstash, create a Redis database and copy its
   REST URL and REST token. Or create a Vercel KV store and connect it to the
   project, which supplies `KV_REST_API_URL` and `KV_REST_API_TOKEN`.
2. **Import the repository** in Vercel. Framework preset **Vite**, build command
   `npm run build`, output directory `dist`.
3. **Add environment variables** under **Settings → Environment Variables** for
   Production (and Preview if you use preview URLs):

   | Name | Kind | Required | Purpose |
   | --- | --- | --- | --- |
   | `YOUTUBE_API_KEY` | server | yes | Google key for the server proxy |
   | `SOLO_SERVER_SECRET` | server | yes | ≥32 random chars; HMAC pepper |
   | `UPSTASH_REDIS_REST_URL` | server | yes* | Redis REST endpoint |
   | `UPSTASH_REDIS_REST_TOKEN` | server | yes* | Redis REST token |
   | `KV_REST_API_URL` / `KV_REST_API_TOKEN` | server | yes* | Vercel KV alternative |
   | `VITE_SPOTIFY_CLIENT_ID` | build | optional | shared Spotify app |
   | `VITE_SPOTIFY_REDIRECT_URI` | build | optional | exact OAuth callback |
   | `YOUTUBE_DAILY_UNIT_BUDGET` | server | optional | default `9500` |
   | `SOLO_ALLOWED_ORIGINS` | server | optional | extra HTTPS origins |

   \* Set one database pair. Never set both.

   Generate the secret with `openssl rand -base64 48`. Changing it invalidates
   every live room and rate-limit bucket, so set it once and keep it stable.
4. **Deploy.** `vercel.json` rewrites unknown paths to `index.html` but excludes
   `/api/`, so functions and the SPA can coexist. It also serves the CSP and
   security headers.
5. **Register the Spotify redirect URI**: `https://your-domain/callback`. Add
   every singing account under **User Management** while the app is in
   Development Mode.
6. **Verify the API** with `https://your-domain/api/youtube/trending`. A working
   deployment returns `{"tracks":[...]}`. `503 not_configured` means a server
   variable is missing; `429` means the request hit a protection limit.

`VITE_*` values are compiled into the bundle. After changing one, trigger a new
deployment — editing the variable alone does not update the live site. Server
values are read at request time, so they can be rotated without a rebuild
(except `SOLO_SERVER_SECRET`, which invalidates sessions).

A public build hides credential forms. `VITE_ALLOW_PERSONAL_KEYS=1` restores
visitor-supplied keys for a self-hosted copy, but it should stay unset on the
public deployment. Static hosts can serve the shell, but Listen Together and the
YouTube proxy need the Edge API.

## Listen Together

1. Open **Together** and choose a display name.
2. **Create a room**, or enter a six-character code. Share the room link
   (`#/together/CODE`).
3. Anyone with the code can join while the room exists. Add a YouTube song by
   pasting a link or searching.
4. The queue is first-in, first-out. Each entry shows who picked it.
5. The host controls **play**, **pause** and **skip**. Every client follows the
   server's clock; when a song ends, the server advances even if no tab is open.
6. Leaving is explicit. If the host leaves, the earliest remaining member
   becomes host. The room ends when the last member leaves.

Room limits:

| Limit | Value |
| --- | --- |
| Members | 12 |
| Queue entries | 50 |
| Future picks per member | 10 |
| Add cooldown | 4 seconds |
| Idle lifetime | 12 hours |
| Hard lifetime | 24 hours |

Display names are 2–20 ASCII letters/numbers with at least one letter. Symbols
and spaces are rejected, as are reserved names (`solo`, `host`, `admin`, …) and
a list of abusive terms with common leetspeak and stretched spellings. The
server repeats every check; the browser copy is only for instant feedback.

A room link is an **invite**, not a password. Anyone who has the code can join
while the room exists, so share it only with people you trust. Member tokens are
random 32-byte bearer tokens kept in `sessionStorage` for that tab; the server
stores only peppered hashes.

## Protection and limits

The shared YouTube quota is the scarce resource, so every YouTube-backed request
passes the same guard:

- **Per connection:** 12 requests/minute, 40 per 10 minutes, 150 per day.
  Burst or sustained abuse blocks that address for about an hour. The daily cap
  blocks until the Pacific-time quota reset.
- **Global:** 30 YouTube requests/minute across everyone, with a short countdown
  when the shared minute is full.
- **Quota budget:** Solo reserves Google quota units before each upstream call
  and stops at 9,500 units/day by default. An upstream quota error is
  remembered until the next Pacific midnight.
- **Cache:** identical searches are cached for an hour and trending for
  30 minutes, so repeated queries do not spend quota.

Listen Together has its own smaller limits: room creation 5 per 10 minutes per
connection, joins 20 per 10 minutes, adds 30 per minute plus the per-member
4-second cooldown, controls 30 per minute, removes 20 per minute, leaves 10 per
minute, and polling 600 per minute.

When a limit is hit, Solo shows a dedicated screen with a live countdown and a
**Try again** button. A shared connection (school, office or carrier NAT) shares
one limit, so a block can affect everyone behind it.

Rate-limit identities are peppered HMACs of the client IP. The raw IP is never
written to Redis. On Vercel the platform-controlled forwarding header is used;
a self-hosted reverse proxy must overwrite `X-Forwarded-For`.

## Security

The threat model, implemented controls, deployment checklist and accepted
residual risks live in [SECURITY.md](SECURITY.md). Before a public launch, at
minimum:

- Set `SOLO_SERVER_SECRET` to a long random value and keep it out of the bundle.
- Connect Upstash/Vercel KV; a deployment without it fails closed.
- Restrict the Google key to **YouTube Data API v3**, set budget alerts, and
  keep it server-side. It is no longer public, so a website/referrer
  restriction is not needed (and would break server calls).
- Register the exact `https://your-domain/callback` Spotify redirect URI and
  never add a Client Secret. Apply for extended Spotify quota before opening the
  app beyond Development Mode.
- Deploy the supplied `vercel.json` so the CSP and security headers are served,
  then verify them on the live domain.

Spotify tokens live in `localStorage` because Spotify playback is a browser
integration with no Solo account. The app mitigates that with a strict CSP, no
HTML injection sinks, and runtime validation, but a backend with `HttpOnly`
cookies would be the stronger design for a first-party account system.

## Keys and setup

### YouTube

Visitors need no key. Set `YOUTUBE_API_KEY` in the deployment environment and
deploy the API. Solo then shows the ready-to-use YouTube screen with no setup
form, and the guide at `#/guides/youtube` becomes a three-step singing guide.

The key is server-only. Restrict it in
[Google Cloud Console](https://console.cloud.google.com/) to **YouTube Data API
v3** and set a quota/budget alert. Its free quota is shared by every visitor:
about 90–100 searches a day, while trending costs far less thanks to a
`videos.list` call at 1 unit.

Quota errors, disabled APIs and upstream failures produce friendly messages
without asking visitors to change a key they never entered. If a production
build has no key, YouTube shows an unavailable state instead of a key form.

A self-hosted production copy can restore the browser-stored key screen with
`VITE_ALLOW_PERSONAL_KEYS=1` at build time. Development builds allow it by
default unless `VITE_YOUTUBE_PROXY=1` is set.

#### What the shared key can and cannot see

A Google API key is a project credential, not a login. It allows read-only calls
to public YouTube Data API endpoints — Solo only uses `search.list` and
`videos.list`. It does **not** sign anyone into YouTube, and it cannot read or
change the owner's channel, subscriptions, watch history, recommendations,
playlists, or personal feed. It is not tied to a YouTube account at all. The only
shared resource is the Google Cloud project's daily API quota.

### Spotify

A public deployment sets `VITE_SPOTIFY_CLIENT_ID` (or `SPOTIFY_CLIENT_ID`) and
rebuilds. Visitors press **Connect Spotify**, approve access on Spotify's page,
and continue with their own account. The Client ID is public by design; no
client secret is used. Playback requires Spotify Premium.

For a self-hosted build that lets each visitor supply their own Spotify app,
build with `VITE_ALLOW_PERSONAL_KEYS=1`. The setup form then appears under
**Spotify → Add your app key → How to get your key**, and the full article is at
`#/guides/spotify`. In short:

1. Create an app at [developer.spotify.com/dashboard](https://developer.spotify.com/dashboard).
2. Add the exact redirect URI Solo shows (`http://127.0.0.1:5173/callback`
   locally, `https://your-domain/callback` in production).
3. Add every singing account under **User Management** (Development Mode allows
   up to 5 users).
4. Copy the **Client ID** (32 hex characters). The Client secret is never used.
5. Paste it into Solo and connect with a Premium account.

A redirect mismatch shows `INVALID_CLIENT` or `redirect_uri mismatch`. A 403
usually means the account is not allowlisted, or lacks Premium.

## Recording

Studio records **your microphone plus the song as you hear it**.

1. Open **Studio** and press **Record** (or **R**).
2. Choose **This tab** in the browser picker and switch on **Share tab audio**.
3. Sing. The pitch guide compares your live note with the captured song.
4. Press **Stop**. The file downloads automatically; **Save take** re-downloads
   the latest one.

Tab capture requires desktop Chrome or Edge. Without shared tab audio Solo
refuses the take and explains why. Audio never leaves the browser.

## The room

1. Pick a source, then a song. For YouTube, tap any video card. For Spotify,
   press **Sing** or **Sing from the start**.
2. Headphones are recommended. Watch the mic meter and status chip.
3. Sing. The chip flips between **Solo sings** and **Your turn**, and lyric
   lines are attributed as they happen.
4. On speakers, switch to **Manual** and hold **Lead** (or **H**).
5. Open the sliders button for master volume, song level under your voice, mic
   sensitivity, and **Calibrate room**.

Playback controls (previous/pause/next, click-to-seek) live in the room. When a
song ends, the next queue item starts and its lyrics load.

### Views

| View | What it shows |
| --- | --- |
| **Lyrical** | Synced words, each line attributed to **You** or **Solo**. Plain lyrics when no synced version exists. |
| **Theatre** | One full-bleed visual: layered **Wave** ribbons or a slow **Lava** field. The active lead glows. |
| **Studio** | A five-line teleprompter, a live pitch guide, then the recorder, timer, status and **Save take**. |

### Visuals and pitch

The green voice lane is always the real microphone signal. YouTube and Spotify
audio live in cross-origin players, so the song lane uses the captured tab audio
during a take and the actual playback volume otherwise. The Studio pitch guide
shows your live note against the song's detected note folded into the nearest
octave; the shaded band is a comfortable ±0.8 semitones. Before a take the guide
says **Guide in takes** because that is the only time the browser lets Solo hear
the song.

## Keyboard shortcuts

Shortcuts are ignored while typing in a field. Press **?** in the room.

| Keys | Action |
| --- | --- |
| **Space** / **K** | Play or pause |
| **A** | Auto mode |
| **M** | Manual mode |
| **H** (hold) | Take the lead in Manual mode |
| **1** / **2** / **3** | Lyrical / Theatre / Studio |
| **R** | Start or stop a Studio take |
| **V** | Switch Theatre between Wave and Lava |
| **?** | Open the shortcut panel |
| **Esc** | Close the shortcut panel or mixer |

## Lyrics matching

Solo queries two free, keyless, CORS-enabled sources:

- **[LRCLIB](https://lrclib.net)** for synced LRC and plain lyrics.
- **[lyrics.ovh](https://lyrics.ovh)** as a plain-text fallback.

Streaming titles are ambiguous, so candidates are scored against title, credited
artists, album, duration, synced availability and version markers (remix, live,
acoustic, instrumental, karaoke, demo, cover, sped-up/slowed, extended). Version
markers are hard gates: a remix never silently receives the original's words.
lyrics.ovh is used only when LRCLIB has no candidates and the exact song is
confirmed through the free iTunes Search API. If validation cannot run, Solo
shows no lyrics rather than guessed ones.

## Install as an app (PWA)

Solo ships a manifest, 192/512/maskable icons, an Apple touch icon and a small
hand-written service worker. Installation is optional.

- **Chrome or Edge desktop:** **Install app** on the home page or the address-bar
  install icon, when the browser offers installation.
- **Android:** browser menu → **Install app**.
- **iPhone/iPad:** Share → **Add to Home Screen**.

Solo hides its Install controls once the app is running installed (standalone
window, iOS home-screen mode, or the persisted install marker), and shows them
only while the browser reports an install route.

The service worker caches the app shell and hashed Vite assets, so an installed
Solo opens offline. API calls, YouTube search, Spotify playback and lyrics still
need the network. Navigation is network-first, so a new deployment appears on
the next online load.

## Project layout

```
api/
  youtube/search.ts     GET /api/youtube/search
  youtube/trending.ts   GET /api/youtube/trending
  together/[...path].ts Listen Together catch-all
  _lib/                 env, crypto, store, limits, rooms, YouTube proxy
dev-api.ts              local Vite middleware for /api/*
public/
  manifest.webmanifest  PWA manifest (standalone, icons, theme colour)
  sw.js                 offline app-shell service worker (never caches /api/)
  icons/                generated 192/512/maskable + Apple touch icons
  Solo_*.svg            supplied logo variants
src/
  main.ts               boot, OAuth callback, guide/together hash routing, PWA init
  ui.ts                 home, YouTube search, Spotify library, Together UI, guides
  room.ts               playback wiring, views, controls, recording
  store.ts              cross-screen state + persisted preferences
  dom.ts                DOM helpers, artwork/avatar placeholders, tinting
  icons.ts              inline SVG icon set (Lucide-style)
  style.css             base design system
  minimal.css           minimal visual UI, guides, Together and video dock
  lib/
    auth.ts             Authorization Code + PKCE (S256), token refresh
    api.ts              Spotify Web API client
    sdk.ts              Web Playback SDK loader + Spotify SoloPlayer bridge
    youtube.ts          YouTube client (proxy-first, personal key on self-host)
    youtube-player.ts   official IFrame player + SoloPlayer bridge
    together.ts         Together API client + response validation
    together-player.ts  synced YouTube playback for a room
    names.ts            shared display-name and room-code rules
    playback.ts         shared player/source/queue types
    duet.ts             ducking engine (auto + manual modes)
    mic.ts              microphone VAD and pitch detection
    recorder.ts         mic + tab-audio Studio recorder
    pwa.ts              install prompt and service-worker registration
    visualizer.ts       full-bleed Theatre wave / lava canvas
    studio-visualizer.ts Studio pitch ribbon and level strip
    lrclib.ts           LRCLIB + lyrics.ovh lookup, scoring, LRC parser
    clean.ts            version-aware title/artist cleanup
    config.ts           Client ID storage, env defaults, redirect URI
    deployment.ts       public vs self-hosted credential policy
    security.ts         runtime validation for untrusted external data
```

## Notes on the APIs

- YouTube search uses `search.list` (100 quota units) and trending uses
  `videos.list?chart=mostPopular` (1 unit) with `videoCategoryId=10`. A second
  `videos.list` call adds durations and filters out videos whose owners disabled
  embedding.
- YouTube playback uses the official IFrame Player API with `controls: 0`. The
  player remains visible in the room as the terms require. If autoplay is
  blocked, press **Play** once.
- Listen Together fetches a video's title, channel, artwork and duration through
  `videos.list` before adding it, so the queue is real data rather than whatever
  a client claims.
- Spotify search returns at most **10** results per request, so song search
  paginates with **Load more**. Since February 2026, playlist items are exposed
  only for playlists the user owns or collaborates on; followed playlists offer
  **Sing from the start** instead.
- `GET /me` no longer returns `product`, so the Premium badge is hidden when
  Spotify does not report a plan. Playback still requires Premium.
- Solo never uses Spotify's deprecated audio-features or recommendations
  endpoints. Everything is computed live from the mic and playback state.

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| YouTube says the API is disabled | The deployment's Google key needs **YouTube Data API v3** enabled. |
| YouTube key is rejected or restricted | If you run this copy, allow the YouTube Data API v3 on the server key. Visitors with a shared key cannot fix this; the owner must. |
| YouTube quota exhausted | The shared free quota for today is spent. Wait for the Pacific-time reset, or use Spotify. |
| A video will not play | The owner disabled embedding. Solo rejects it automatically; pick another result. |
| "Listen Together is not available" | The deployment has no Redis/KV store. Set `UPSTASH_REDIS_REST_URL` and token, or the Vercel KV pair. |
| "Room service is not configured" | `SOLO_SERVER_SECRET` is missing or shorter than 32 characters. Set a stable random value. |
| A room code says it ended | Rooms expire after 12 hours idle or 24 hours total, and end when the last member leaves. Create a new one. |
| Adding a song says it is unavailable | The video is private, blocked, or not embeddable. Pick another. |
| The blocked screen counts down | Wait for it to reach zero and press **Try again**. Shared connections share one limit. |
| Spotify `INVALID_CLIENT` / redirect mismatch | The dashboard redirect URI must match Solo's exactly, including scheme and no trailing slash. |
| Spotify 403 / user not found | Add the account email under **User Management** in the Spotify app, and use a Premium account for playback. |
| Connect screen keeps asking for a Client ID | `VITE_SPOTIFY_CLIENT_ID` is empty or invalid, or the local key was cleared. Paste a 32-character Client ID. |
| Followed playlist has no songs | Spotify's 2026 API rule. Use **Sing from the start**; Solo follows playback. |
| Room opens but no sound | Press **Play** once (autoplay policy) and check the source player's volume. |
| Studio captures no song | Choose **This tab** and enable **Share tab audio**. Chrome or Edge on desktop is required. |
| Mic meter never moves | Allow microphone access for the site, reload, and re-enter the room. |
| Auto mode misses quiet singing | Raise **Mic sensitivity**, press **Calibrate room** in silence, or use Manual mode. |
| App ducks constantly on speakers | Use headphones, lower mic sensitivity, or switch to Manual. |
| "Install app" does nothing | Visit online once, then use the browser's install menu. On iOS use Share → **Add to Home Screen**. |
| Installed app shows an old version | Reopen it online once; navigation is network-first and the service worker updates without a stale cache. |

## Fair-use notes

Solo is a personal, non-commercial tool. Spotify's developer terms limit
streaming integrations to non-commercial use and require keeping content in its
original form; Solo therefore uses only official playback controls and never
modifies or extracts Spotify audio. YouTube playback uses the official embedded
player with its branding and visibility requirements intact.

Music and thumbnails belong to their creators. Lyrics come from
[LRCLIB](https://lrclib.net) and [lyrics.ovh](https://lyrics.ovh). The visual
style is inspired by Spotify's design language; Solo is not affiliated with
YouTube, Google, Spotify AB or LRCLIB.
