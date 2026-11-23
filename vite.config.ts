import { defineConfig, loadEnv, type Plugin } from 'vite';

const YOUTUBE_KEY_NAMES = [
  'VITE_YOUTUBE_API_KEY',
  'YOUTUBE_API_KEY',
  'GOOGLE_API_KEY',
  'YT_API_KEY',
];

const SPOTIFY_ID_NAMES = ['VITE_SPOTIFY_CLIENT_ID', 'SPOTIFY_CLIENT_ID'];

// Keep this list in sync with vercel.json, netlify.toml, firebase.json and
// SECURITY.md. Only known playback, artwork, lyrics and font hosts are allowed.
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

function looksLikeYouTubeKey(key: string): boolean {
  return key.startsWith('AIza') && key.length >= 35 && key.length <= 60;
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
  const youtubeKey = firstValue(env, YOUTUBE_KEY_NAMES);
  const spotifyClientId = firstValue(env, SPOTIFY_ID_NAMES);
  const allowPersonalKeys =
    mode !== 'production' || env.VITE_ALLOW_PERSONAL_KEYS === '1';
  // `vite preview` also loads the production config, but it never builds the
  // bundle, so configuration warnings belong to the build only.
  const buildingProduction = command === 'build' && mode === 'production';

  if (buildingProduction && !youtubeKey && !allowPersonalKeys) {
    console.warn(
      '\n[solo] No shared YouTube key found. Set VITE_YOUTUBE_API_KEY (or YOUTUBE_API_KEY) ' +
        'in the hosting environment and redeploy. Public builds will not ask visitors for a key.\n',
    );
  }
  if (buildingProduction && youtubeKey && !looksLikeYouTubeKey(youtubeKey)) {
    console.warn(
      '\n[solo] The shared YouTube key does not look like a Google API key (AIza…). ' +
        'YouTube will be unavailable until it is fixed.\n',
    );
  }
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
      __SOLO_YOUTUBE_API_KEY__: JSON.stringify(youtubeKey),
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
    plugins: [cspMetaPlugin()],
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
