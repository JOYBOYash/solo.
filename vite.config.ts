import { defineConfig, loadEnv, type Plugin } from 'vite';
import { devApi } from './dev-api';

const SPOTIFY_ID_NAMES = ['VITE_SPOTIFY_CLIENT_ID', 'SPOTIFY_CLIENT_ID'];

// Keep this list in sync with vercel.json and SECURITY.md. Only known
// playback, artwork, lyrics and font hosts are allowed.
const CSP_DIRECTIVES = [
  "default-src 'self'",
  "base-uri 'none'",
  "object-src 'none'",
  "frame-ancestors 'none'",
  "form-action 'self'",
  "manifest-src 'self'",
  "script-src 'self' https://www.youtube.com https://sdk.scdn.co",
  "worker-src 'self' blob:",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' https://fonts.gstatic.com",
  "img-src 'self' data: blob: https://i.scdn.co https://*.scdn.co https://*.spotifycdn.com https://i.ytimg.com https://*.ytimg.com https://*.ggpht.com https://*.googleusercontent.com",
  "media-src 'self' blob: https://*.scdn.co https://*.spotifycdn.com",
  "connect-src 'self' https://api.spotify.com https://accounts.spotify.com https://*.spotify.com https://*.scdn.co https://*.spotifycdn.com https://www.googleapis.com https://www.youtube.com https://lrclib.net https://api.lyrics.ovh https://itunes.apple.com",
  "frame-src https://www.youtube.com https://www.youtube-nocookie.com https://sdk.scdn.co https://open.spotify.com",
  'upgrade-insecure-requests',
];

const CSP = CSP_DIRECTIVES.join('; ');

// A <meta> CSP applies on static hosts too. Omit frame-ancestors (the browser
// ignores it in a meta tag and logs a warning) and upgrade-insecure-requests
// (so `npm run preview` over http://127.0.0.1 keeps working); the hosting
// headers carry both directives in production.
const META_CSP = CSP_DIRECTIVES.filter(
  (directive) =>
    !directive.startsWith('frame-ancestors') &&
    !directive.startsWith('upgrade-insecure-requests'),
).join('; ');

function cspMetaPlugin(): Plugin {
  return {
    name: 'solo-csp-meta',
    apply: 'build',
    transformIndexHtml(html) {
      return html.replace(
        '<head>',
        `<head>\n    <meta http-equiv="Content-Security-Policy" content="${META_CSP}" />`,
      );
    },
  };
}

function firstValue(env: Record<string, string>, names: string[]): string {
  for (const name of names) {
    const value = (env[name] ?? '').trim();
    if (value) return value;
  }
  return '';
}

// `loadEnv` only exposes VITE_ values to the client and does not populate
// process.env. The local API reads process.env, so copy the server-only keys
// from .env.local when they are not already set in the shell.
const SERVER_ENV_NAMES = [
  'YOUTUBE_API_KEY',
  'SOLO_SERVER_SECRET',
  'UPSTASH_REDIS_REST_URL',
  'UPSTASH_REDIS_REST_TOKEN',
  'KV_REST_API_URL',
  'KV_REST_API_TOKEN',
  'SOLO_REDIS_REST_URL',
  'SOLO_REDIS_REST_TOKEN',
  'YOUTUBE_DAILY_UNIT_BUDGET',
  'SOLO_ALLOWED_ORIGINS',
];

function applyServerEnv(env: Record<string, string>): void {
  for (const name of SERVER_ENV_NAMES) {
    const value = (env[name] ?? '').trim();
    if (value && !process.env[name]) process.env[name] = value;
  }
}

function looksLikeRedirectUri(value: string): boolean {
  try {
    const url = new URL(value);
    if (url.username || url.password) return false;
    const loopback =
      url.hostname === '127.0.0.1' ||
      url.hostname === 'localhost' ||
      url.hostname === '[::1]';
    return url.protocol === 'https:' || (url.protocol === 'http:' && loopback);
  } catch {
    return false;
  }
}

// The dev server binds a fixed loopback port so the Spotify redirect URI
// (http://127.0.0.1:5173/callback) stays stable. Spotify requires an exact
// match with the URI registered in the developer dashboard.
export default defineConfig(({ command, mode }) => {
  const env = loadEnv(mode, process.cwd(), '');
  applyServerEnv(env);
  const spotifyClientId = firstValue(env, SPOTIFY_ID_NAMES);
  const allowPersonalKeys =
    mode !== 'production' || env.VITE_ALLOW_PERSONAL_KEYS === '1';
  // `vite preview` also loads the production config, but it never builds the
  // bundle, so configuration warnings belong to the build only.
  const buildingProduction = command === 'build' && mode === 'production';

  if (buildingProduction && !spotifyClientId && !allowPersonalKeys) {
    console.warn(
      '\n[solo] No shared Spotify Client ID found. Set VITE_SPOTIFY_CLIENT_ID ' +
        '(or SPOTIFY_CLIENT_ID) in the hosting environment and redeploy. ' +
        'Public builds hide the Spotify setup screen without it.\n',
    );
  }
  if (buildingProduction && spotifyClientId && !/^[0-9a-f]{32}$/i.test(spotifyClientId)) {
    console.warn(
      '\n[solo] The shared Spotify Client ID does not look like 32 hexadecimal characters. ' +
        'Spotify will be unavailable until it is fixed.\n',
    );
  }
  const redirectUri = (env.VITE_SPOTIFY_REDIRECT_URI ?? '').trim();
  if (buildingProduction && redirectUri && !looksLikeRedirectUri(redirectUri)) {
    console.warn(
      '\n[solo] VITE_SPOTIFY_REDIRECT_URI must be HTTPS (or a loopback HTTP address). ' +
        'Solo will fall back to the current origin until it is fixed.\n',
    );
  }

  return {
    define: {
      __SOLO_SPOTIFY_CLIENT_ID__: JSON.stringify(spotifyClientId),
      __SOLO_ALLOW_PERSONAL_KEYS__: JSON.stringify(allowPersonalKeys),
    },
    build: {
      sourcemap: false,
      target: 'es2022',
    },
    esbuild: {
      legalComments: 'none',
    },
    plugins: [cspMetaPlugin(), devApi()],
    server: {
      host: '127.0.0.1',
      port: 5173,
      strictPort: true,
    },
    preview: {
      host: '127.0.0.1',
      port: 4173,
      strictPort: true,
    },
  };
});
