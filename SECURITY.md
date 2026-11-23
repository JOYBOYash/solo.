# Security

Solo is a static, backendless single-page app. There is no server, database,
account system, or analytics service of its own. That architecture removes whole
classes of risk (SQL injection, broken object-level authorization, server-side
session theft), but it also means the browser is the trust boundary and a few
risks cannot be eliminated without adding a backend.

This document describes the threat model, the controls in the code, the actions
the owner must take before a public launch, and the residual risks that remain.

_Last reviewed: November 2026._

## Threat model

| Asset | Where it lives | Main risk |
| --- | --- | --- |
| Spotify access and refresh tokens | `localStorage` (`solo.tokens`) | Theft through XSS or a malicious browser extension |
| Shared Google YouTube API key | Compiled into the JS bundle | Copied and used against the owner's quota |
| Spotify Client ID | Compiled into the JS bundle | Public by design; copied but not secret |
| Microphone audio and Studio recordings | Browser memory / local download | Local device or browser compromise |
| Visitors' accounts and playlists | Spotify; only an access token reaches Solo | Over-broad OAuth scopes or token theft |

Everything that crosses into Solo is treated as untrusted: URL parameters,
`localStorage`, Spotify and YouTube responses, LRCLIB/lyrics.ovh/iTunes data, and
messages or state from third-party player SDKs. The app validates data at the
point of use instead of assuming a provider or the browser is honest.

Out of scope: a compromised operating system, a malicious browser extension with
access to the page, a compromised Spotify/Google/YouTube origin, and physical
access to an unlocked device.

## Public by design, not secrets

### YouTube API key

The shared key is compiled into the static bundle so visitors can search without
setup. It is **not a secret** and must never be treated as one:

- Restrict the key to **YouTube Data API v3** and to your production website
  origins in Google Cloud.
- Website (HTTP referrer) restrictions are advisory and can be spoofed outside a
  browser. The hard limit is the project's daily quota (10,000 units by default).
- The quota is shared by everyone using the deployment. Search costs 100 units;
  a visitor can exhaust the free daily quota with roughly 100 searches.
- Use a separate key for development and production, set budget alerts, and
  rotate the key if it is ever committed or abused.

Solo only calls `search.list` and `videos.list`. The key cannot sign anyone in,
read a channel, or change a Google account. See
[README.md](README.md#what-the-shared-key-can-and-cannot-see).

### Spotify Client ID

The Client ID is public by design for the PKCE flow. There is **no Spotify
Client Secret** anywhere in the repository or bundle, and there must never be
one. Authorization codes are bound to the exact redirect URI registered in the
Spotify dashboard and to a one-time PKCE verifier, so a copied Client ID cannot
by itself receive another visitor's tokens.

## Implemented controls

### OAuth and session handling (`src/lib/auth.ts`)

- Authorization Code flow with **PKCE S256**; no client secret.
- A cryptographically random verifier and `state` are generated per sign-in and
  kept in `sessionStorage`.
- The callback validates the code/state shape, compares `state` in constant time
  (`safeEqual`), and removes the PKCE record before exchanging the code.
- The exact registered redirect URI is sent with both the authorization and
  token requests. `VITE_SPOTIFY_REDIRECT_URI` is accepted only when it is HTTPS
  or an HTTP loopback address.
- OAuth material is removed from the address bar and history with
  `history.replaceState`.
- Token requests use `cache: 'no-store'`, `credentials: 'omit'`,
  `redirect: 'error'`, `referrerPolicy: 'no-referrer'`, a 20-second timeout,
  and return only `application/x-www-form-urlencoded` bodies. Refusing
  redirects keeps the authorization code, PKCE verifier, and refresh token
  from being replayed to a different endpoint.
- Access/refresh tokens must be bounded URL-safe strings; expiry must be a
  finite, plausible timestamp. Corrupt records are deleted instead of trusted.
- Concurrent refreshes share one request, because Spotify rotates refresh
  tokens. A logout or new sign-in increments a session epoch so an in-flight
  refresh cannot overwrite the newer session.
- A `401` triggers one forced token refresh, then a single retry.

### Spotify API (`src/lib/api.ts`)

- Requests are pinned to `https://api.spotify.com/v1/`; pagination URLs returned
  by Spotify are rejected unless they stay on that origin and path.
- Every response object is rebuilt with bounded fields: names, IDs, URIs, image
  URLs, artist counts, track/playlist counts, durations, and search totals.
- Playback URIs, playlist IDs, track IDs, and Connect device IDs are pattern
  checked before they are sent back to Spotify.
- API requests use `no-store`, omit credentials, reject redirects, send no
  referrer, and time out after 15 seconds.
- Spotify error text is length-capped before it is shown to the visitor.

### YouTube (`src/lib/youtube.ts`, `src/lib/youtube-player.ts`)

- Shared and browser keys must look like Google API keys (`AIza…`, bounded
  length) before use.
- Search terms are length-capped; video IDs must be exactly 11 URL-safe
  characters; artwork must be HTTPS.
- API responses are rebuilt into `YouTubeTrack` objects. Titles are decoded with
  a small, manual entity decoder, never by parsing HTML.
- Embeddability and privacy status are checked before a video is queued.
- API requests omit credentials/referrer, reject redirects (so the key is never
  forwarded to another endpoint), are not cached, and time out after 15
  seconds.
- The official IFrame player is only given validated video IDs.

### Lyrics providers (`src/lib/lrclib.ts`)

- LRCLIB, lyrics.ovh, and iTunes responses are rebuilt with bounded strings and
  numbers; record counts, lyrics length, LRC lines, and cache size are capped.
- The LRC parser clamps line lengths and output count.
- Provider failures degrade to "no lyrics" instead of showing guessed or
  mismatched words.
- Lyrics are inserted as text nodes, never as HTML.

### DOM and URL safety

- Application code does not assign `innerHTML`, `outerHTML`,
  `insertAdjacentHTML`, or `document.write`. Icons are parsed as SVG with
  `DOMParser`; all other content is appended as text nodes.
- No `eval`, `new Function`, `javascript:` URLs, or `srcdoc`.
- Artwork, avatars, and tint sources must be valid HTTPS URLs with no embedded
  credentials before they are assigned to `img.src`.
- External links use `rel="noopener noreferrer"`; recording downloads use local
  `blob:` URLs.
- User-visible provider errors are length-capped so a hostile response cannot
  flood the layout or the console.

### Content Security Policy and headers

The canonical CSP is defined once in `vite.config.ts` and is also sent by
`vercel.json`, `netlify.toml`, and `firebase.json`. A build-time copy is injected
into `dist/index.html` as a `<meta>` fallback for static hosts that ignore custom
headers. `frame-ancestors` and `upgrade-insecure-requests` are intentionally
omitted from the meta copy because browsers ignore them there; the hosting
headers carry both.

The policy:

- `default-src 'self'`, `base-uri 'none'`, `object-src 'none'`,
  `frame-ancestors 'none'`, `form-action 'self'`, `manifest-src 'self'`.
- Scripts only from Solo, `https://www.youtube.com` (IFrame API), and
  `https://sdk.scdn.co` (Web Playback SDK). No `unsafe-eval`.
- Frames only from YouTube, YouTube No-Cookie, Spotify's SDK and web player.
- Connections only to the Spotify API/accounts/CDN, Google APIs, YouTube,
  LRCLIB, lyrics.ovh, and iTunes.
- Images only from Solo, Spotify CDNs, and YouTube/Google image hosts.
- Media only from Solo and the Spotify CDNs.
- Styles from Solo and Google Fonts; `'unsafe-inline'` is required for
  third-party players and dynamic layout styles. Fonts from Google Fonts.

The hosting configs also send:

- `Strict-Transport-Security: max-age=31536000; includeSubDomains`
- `X-Frame-Options: DENY`
- `X-Content-Type-Options: nosniff`
- `Referrer-Policy: strict-origin-when-cross-origin`
- `Permissions-Policy` allowing only the microphone for Solo
- `Cross-Origin-Opener-Policy: same-origin`
- `Cross-Origin-Resource-Policy: same-origin`
- `X-XSS-Protection: 0` (modern browsers use CSP, not the legacy filter)

`index.html` also sets a `strict-origin-when-cross-origin` referrer policy.
Production builds set `sourcemap: false`, so source code is not published through
DevTools.

### Service worker and PWA (`public/sw.js`, `src/lib/pwa.ts`)

- Only same-origin requests are handled. Spotify, YouTube, lyrics, and other
  third-party requests are never intercepted or cached.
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
  shared YouTube key is supplied only through the build environment.
- Public production builds set `__SOLO_ALLOW_PERSONAL_KEYS__` to `false`: no
  credential forms, stored personal keys are ignored, and `?client_id=` is
  stripped but not honoured. If a build ever omits the flag, the runtime treats
  it as public (fail closed) rather than exposing credential forms.
- Invalid shared credentials produce a build warning and a clean unavailable
  state instead of exposing a setup form.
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

There are no Solo cookies. Microphone audio is processed in memory and is not
uploaded. Studio recordings are mixed locally and offered as a download.

## Owner launch checklist

### Google Cloud (YouTube)

1. Create a dedicated API key for production and a separate one for local
   development. Do not reuse a key from another project.
2. **API restrictions:** allow only **YouTube Data API v3**.
3. **Application restrictions:** choose **Websites** and add the exact
   production origin (for example `https://solo.example.com/*`). Add
   `http://127.0.0.1:5173/*` only to the development key.
4. Set budget alerts and review quota usage. The default 10,000-unit daily
   quota is the real abuse ceiling; raise it only deliberately.
5. Rotate the key if it was ever committed, pasted publicly, or abused, then
   redeploy so the new key is baked into the bundle.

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

### Hosting

1. Deploy `vercel.json`, `netlify.toml`, or `firebase.json` unchanged so the CSP
   and security headers are actually served.
2. Serve production only over HTTPS. HSTS is sent by all three configs.
3. Use separate environment variables for Production and Preview. Preview URLs
   are often public; never give them production keys or a production Spotify
   allowlist.
4. Confirm `dist/index.html` and `sw.js` are served with
   `Cache-Control: no-cache, no-store, must-revalidate`, and hashed `/assets/*`
   files with a long immutable cache.
5. Confirm `/.git/HEAD` is not served (static hosts do not publish it, but check
   after any host migration).
6. If the host offers edge rate limiting or a WAF, use it for volumetric abuse.
   The app itself has no server-side per-IP limiter.

### Verify after deploying

- `curl -sI https://your-domain/` shows the CSP, HSTS, `X-Content-Type-Options`,
  `X-Frame-Options`, `Referrer-Policy`, and `Permissions-Policy`.
- DevTools → Console shows no CSP violations when opening a YouTube room and a
  Spotify room, and the YouTube and Spotify players both load.
- `dist/` contains no `.map` files and no Client Secret or personal credentials.
- The Install control is absent in the installed app and appears only when the
  browser offers installation.
- Spotify sign-in returns to the exact `/callback` URL and the token exchange
  succeeds.

## Residual risks and accepted trade-offs

1. **Spotify tokens in `localStorage`.** Solo has no backend, so it cannot use
   `HttpOnly`, `Secure`, `SameSite` cookies. Any script that achieves XSS on the
   origin can read the refresh token. The app reduces that likelihood with a
   strict CSP, no HTML injection sinks, validated data, and no third-party
   inline scripts, but it cannot reduce the impact to zero. A future backend or
   BFF should move token exchange and refresh server-side and keep tokens in
   `HttpOnly` cookies. Users can revoke access at
   <https://www.spotify.com/account/apps/>.
2. **Public YouTube key and shared quota.** The key can be copied from the
   bundle and used until Google's restrictions or quota stop it. There is no
   server-side per-user limit. Website restrictions, API restrictions, billing
   alerts, and a deliberately small quota are the practical controls.
3. **Public Spotify Client ID.** It can be copied and used in another client,
   but PKCE plus the registered redirect URI prevents that client from receiving
   a Solo visitor's authorization code. Monitor the Spotify dashboard for
   unexpected traffic.
4. **Third-party SDKs are loaded from provider-controlled URLs.** Their code can
   change without a Solo release. CSP limits which origins can run, but the SDK
   itself is trusted. There is no practical SRI for these dynamically loaded,
   frequently updated scripts.
5. **`style-src 'unsafe-inline'`.** The players and dynamic layout need inline
   styles. CSP still limits script execution and outbound connections, but CSS
   injection is not completely eliminated.
6. **Browser extensions and compromised devices are outside the app's control.**
   An extension with page access can read anything the page can read.
7. **Service-worker staleness.** Navigation is network-first and the cache is
   versioned, but an installed app can run a cached shell until it next loads
   online. Bump `VERSION` in `public/sw.js` when shell behaviour changes.
8. **No server-side authorization layer.** Spotify enforces access to the
   visitor's own account, and the YouTube key is read-only. There is no Solo
   server to bypass, but there is also no place to enforce per-user quotas or
   audit requests.

## Incident response

- **YouTube key exposed or quota drained:** restrict/rotate the key in Google
  Cloud, redeploy, review billing and quota logs, and keep the replacement key
  limited to the production website and YouTube Data API v3.
- **Spotify tokens suspected stolen:** sign out in Solo, revoke Solo's access at
  <https://www.spotify.com/account/apps/>, and reconnect. Rotating the Client ID
  invalidates the old app configuration; it is not a secret, but it is a useful
  reset.
- **XSS or malicious dependency suspected:** roll back to the last known-good
  deployment, review the diff and third-party scripts, rotate any credentials
  the page could reach, and ask affected visitors to revoke Spotify access.
- **Lost or stolen device:** revoke Spotify access from another device and sign
  out of the browser profile. The YouTube key needs no user action.

## Reporting a vulnerability

Please use the repository's **Security → Report a vulnerability** flow to open a
private advisory. Do not include live tokens, API keys, or personal data in a
public issue. Include the affected URL, browser, reproduction steps, and the
impact you observed.
