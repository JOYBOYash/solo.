/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** Optional shared Spotify Client ID compiled into a deployment. */
  readonly VITE_SPOTIFY_CLIENT_ID?: string;
  /** Optional explicit redirect URI; defaults to <origin>/callback. */
  readonly VITE_SPOTIFY_REDIRECT_URI?: string;
  /**
   * Self-hosted copies that deploy their own `/api` functions can set this to
   * `1` to use Solo's server proxy instead of a browser API key.
   */
  readonly VITE_YOUTUBE_PROXY?: string;
  /**
   * Set to `1` in a custom build to bring back personal Spotify Client ID and
   * YouTube key forms. Public deployments leave this unset.
   */
  readonly VITE_ALLOW_PERSONAL_KEYS?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}

/** Shared Spotify Client ID compiled into this deployment, if any. */
declare const __SOLO_SPOTIFY_CLIENT_ID__: string;

/** True when visitors may paste their own API keys (development/self-hosted). */
declare const __SOLO_ALLOW_PERSONAL_KEYS__: boolean;
