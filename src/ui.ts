// Shell, home, YouTube search, Spotify setup/library, and the setup guides.
// The app is deliberately spare: two visual source cards on the home screen,
// short labels everywhere, and the long instructions live in the guides.

import {
  getClientId,
  deploymentClientId,
  clearClientId,
  hasDeploymentClientId,
  hasLocalClientIdOverride,
  redirectUri,
  setClientId,
  allowsPersonalSpotify,
} from './lib/config';
import { login, logout, isLoggedIn } from './lib/auth';
import {
  getPlaylists,
  getPlaylistDetail,
  getPlaylistTracks,
  searchTracks,
  playlistSongCount,
  PlaylistLockedError,
  ApiError,
  type Playlist,
  type PlaylistDetail,
  type Track,
} from './lib/api';
import { formatMs } from './lib/clean';
import { el, artwork, avatar, toast, dominantTint } from './dom';
import { store, type RoomContext } from './store';
import { renderRoom, closeRoom } from './room';
import { PlayerBridge } from './lib/sdk';
import {
  clearYouTubeKey,
  getYouTubeKey,
  hasPersonalYouTubeKey,
  hasSharedYouTube,
  hasYouTubeSource,
  looksLikeYouTubeKey,
  searchYouTube,
  setYouTubeKey,
  trendingYouTube,
  YouTubeLimitError,
} from './lib/youtube';
import type { YouTubeTrack } from './lib/playback';
import { canOfferInstall, installApp, onInstallStateChange } from './lib/pwa';
import { allowPersonalSources } from './lib/deployment';
import { icon, type IconName } from './icons';
import {
  normalizeRoomCode,
  ROOM_CODE_ALPHABET,
  validateDisplayName,
} from './lib/names';
import {
  addSong,
  clearSessionToken,
  controlRoom,
  createRoom,
  getRoom,
  inviteUrl,
  joinRoom,
  leaveRoom,
  removeEntry,
  savedDisplayName,
  savedSessionToken,
  saveDisplayName,
  TogetherApiError,
  type TogetherEntry,
  type TogetherPlaybackState,
  type TogetherRoom,
} from './lib/together';
import { TogetherPlayer, type TogetherPlayerStatus } from './lib/together-player';

const app = document.getElementById('app') as HTMLElement;

type NavSection = 'home' | 'youtube' | 'spotify' | 'together' | 'guides';
type GuideSlug = 'youtube' | 'spotify' | 'recording';

/* ------------------------------------------------------------
   Shell
   ------------------------------------------------------------ */

function clearHash(): void {
  if (location.hash) {
    history.replaceState(null, '', location.pathname + location.search);
  }
}

function brandLink(): HTMLElement {
  return el(
    'a',
    {
      class: 'brand',
      href: '#',
      'aria-label': 'Solo home',
      onclick: (e) => {
        e.preventDefault();
        goHome();
      },
    },
    el('img', {
      class: 'brand-mark',
      src: '/Solo_white.svg',
      alt: '',
      width: 32,
      height: 32,
    }),
    el('span', { class: 'brand-word' }, 'Solo', el('span', { class: 'brand-dot' }, '.')),
  );
}

function navLink(
  label: string,
  iconName: IconName,
  active: boolean,
  onClick: () => void,
): HTMLButtonElement {
  return el(
    'button',
    {
      class: `nav-link${active ? ' active' : ''}`,
      'aria-label': label,
      title: label,
      onclick: onClick,
    },
    icon(iconName, 16),
    el('span', { class: 'nav-label' }, label),
  ) as HTMLButtonElement;
}

/** An empty slot that is filled only while an install route is available. */
function installSlot(where: 'nav' | 'home'): HTMLElement {
  return el('span', {
    class: 'install-slot',
    'data-install-slot': where,
    hidden: true,
  });
}

/** Keep every install entry in sync with the real PWA state. */
function syncInstallSlots(): void {
  const available = canOfferInstall();
  for (const slot of document.querySelectorAll<HTMLElement>('[data-install-slot]')) {
    if (!available) {
      slot.replaceChildren();
      slot.hidden = true;
      continue;
    }
    slot.hidden = false;
    if (slot.childElementCount) continue;
    if (slot.dataset.installSlot === 'nav') {
      slot.append(navLink('Install', 'download', false, () => void installApp()));
    } else {
      slot.append(
        el(
          'button',
          { class: 'm-text-link', onclick: () => void installApp() },
          icon('download', 15),
          el('span', {}, 'Install app'),
        ),
      );
    }
  }
}

onInstallStateChange(syncInstallSlots);

function shell(content: HTMLElement, opts?: { active?: NavSection }): void {
  const me = store.me;
  const loggedIn = isLoggedIn();
  const spotifyReady = loggedIn && Boolean(getClientId());
  const active = opts?.active;
  document.body.style.background = '';

  app.replaceChildren(
    el(
      'header',
      { class: 'nav' },
      el(
        'div',
        { class: 'nav-inner' },
        brandLink(),
        el(
          'nav',
          { class: 'nav-links', 'aria-label': 'Music sources' },
          navLink('YouTube', 'youtube', active === 'youtube', () => goYouTube()),
          navLink(
            spotifyReady ? 'Playlists' : 'Spotify',
            'spotify',
            active === 'spotify',
            () => (spotifyReady ? void goLibrary() : renderConnectScreen()),
          ),
          navLink('Together', 'headphones', active === 'together', () => goTogether()),
          navLink('Guides', 'book', active === 'guides', () => goGuides()),
        ),
        el(
          'div',
          { class: 'nav-user' },
          installSlot('nav'),
          me
            ? el(
                'div',
                { class: 'user-chip', title: me.display_name ?? me.id },
                avatar(me.images, me.display_name ?? me.id),
                el('span', { class: 'user-name' }, me.display_name ?? me.id),
              )
            : null,
          loggedIn
            ? el(
                'button',
                {
                  class: 'btn btn-small btn-ghost',
                  title: 'Log out of Spotify',
                  onclick: () => {
                    store.player?.disconnect();
                    store.player = null;
                    logout();
                    location.reload();
                  },
                },
                icon('close', 15),
                el('span', { class: 'logout-label' }, 'Log out'),
              )
            : null,
        ),
      ),
    ),
    content,
    el(
      'footer',
      { class: 'footer m-footer' },
      el(
        'div',
        { class: 'footer-inner' },
        el(
          'span',
          {},
          'Solo · YouTube + Spotify · Lyrics by LRCLIB · Nothing you sing is uploaded.',
        ),
        el(
          'span',
          { class: 'footer-links' },
          el('a', { href: '#/guides', onclick: (e) => { e.preventDefault(); goGuides(); } }, 'Setup guides'),
          el(
            'a',
            { href: 'https://lrclib.net', target: '_blank', rel: 'noopener noreferrer' },
            'LRCLIB',
          ),
          allowsPersonalSpotify()
            ? el(
                'a',
                { href: 'https://developer.spotify.com/dashboard', target: '_blank', rel: 'noopener noreferrer' },
                'Spotify Developers',
              )
            : null,
        ),
      ),
    ),
  );
  syncInstallSlots();
}

/* ------------------------------------------------------------
   Home
   ------------------------------------------------------------ */

export function goHome(): void {
  leaveRoomIfActive();
  clearHash();
  renderHome();
}

export function renderHome(): void {
  document.title = 'Solo — sing with any song';
  const ytReady = hasYouTubeSource();
  const ytShared = hasSharedYouTube();
  const ytPersonal = allowPersonalSources();
  const spotifyReady = Boolean(getClientId());
  const spotifyPersonal = allowsPersonalSpotify();
  const spotifyConnected = spotifyReady && isLoggedIn();
  const nothingReady = !ytReady && !spotifyReady && !ytPersonal && !spotifyPersonal;

  const content = el(
    'main',
    { class: 'page m-home' },
    el(
      'section',
      { class: 'm-hero' },
      el(
        'div',
        { class: 'container m-hero-inner' },
        el('img', {
          class: 'm-hero-mark',
          src: '/Solo_white.svg',
          alt: '',
          width: 64,
          height: 64,
        }),
        el('h1', {}, 'Sing. ', el('span', {}, 'Solo answers.')),
        el('p', { class: 'm-hero-sub' }, 'Pick a source. Take the lead.'),
        el(
          'div',
          { class: 'm-source-grid' },
          homeSourceCard({
            source: 'youtube',
            tag: ytShared
              ? 'Free · ready'
              : ytReady
                ? 'Key saved'
                : ytPersonal
                  ? 'Free · your key'
                  : 'Unavailable',
            title: 'YouTube',
            meta: ytShared
              ? 'No sign-in'
              : ytReady
                ? 'Trending & search'
                : ytPersonal
                  ? '2-minute setup'
                  : 'Not configured',
            iconName: 'youtube',
            onClick: () => goYouTube(),
          }),
          homeSourceCard({
            source: 'spotify',
            tag: spotifyConnected
              ? 'Connected'
              : spotifyReady
                ? 'Premium · ready'
                : spotifyPersonal
                  ? 'Premium · your app'
                  : 'Unavailable',
            title: 'Spotify',
            meta: spotifyConnected
              ? 'Your playlists'
              : spotifyReady
                ? 'Connect Spotify'
                : spotifyPersonal
                  ? '2-minute setup'
                  : 'Not configured',
            iconName: 'spotify',
            onClick: () => (spotifyConnected ? void goLibrary() : renderConnectScreen()),
          }),
        ),
        el(
          'button',
          {
            class: 'm-together-banner',
            onclick: () => goTogether(),
          },
          el('span', { class: 'm-together-icon' }, icon('headphones', 20)),
          el(
            'span',
            { class: 'm-together-copy' },
            el('strong', {}, 'Listen Together'),
            el('span', {}, 'One room, one queue. Everyone picks a song.'),
          ),
          el(
            'span',
            { class: 'm-together-go' },
            'Open',
            icon('arrowRight', 15),
          ),
        ),
        nothingReady
          ? el(
              'p',
              { class: 'm-hero-note' },
              'Solo has no sources set up yet.',
            )
          : null,
      ),
    ),
    el(
      'section',
      { class: 'container m-home-lower' },
      el(
        'div',
        { class: 'm-steps', 'aria-label': 'How Solo works' },
        el(
          'div',
          { class: 'm-step' },
          el('span', { class: 'm-step-icon' }, icon('search', 18)),
          el('span', {}, 'Pick'),
        ),
        el('span', { class: 'm-step-line', 'aria-hidden': 'true' }),
        el(
          'div',
          { class: 'm-step' },
          el('span', { class: 'm-step-icon' }, icon('mic', 18)),
          el('span', {}, 'Sing'),
        ),
        el('span', { class: 'm-step-line', 'aria-hidden': 'true' }),
        el(
          'div',
          { class: 'm-step' },
          el('span', { class: 'm-step-icon' }, icon('waves', 18)),
          el('span', {}, 'Solo answers'),
        ),
      ),
      el(
        'div',
        { class: 'm-home-links' },
        el(
          'button',
          { class: 'm-text-link', onclick: () => goGuides() },
          icon('book', 15),
          el('span', {}, 'Setup guides'),
        ),
        installSlot('home'),
      ),
    ),
  );
  shell(content, { active: 'home' });
}

function homeSourceCard(opts: {
  source: 'youtube' | 'spotify';
  tag: string;
  title: string;
  meta: string;
  iconName: IconName;
  onClick: () => void;
}): HTMLButtonElement {
  return el(
    'button',
    {
      class: 'm-source-card',
      'data-source': opts.source,
      onclick: opts.onClick,
    },
    el('span', { class: 'm-source-top' }, el('span', { class: 'm-source-tag' }, opts.tag)),
    el('span', { class: 'm-source-icon' }, icon(opts.iconName, 36)),
    el('span', { class: 'm-source-title' }, opts.title),
    el('span', { class: 'm-source-meta' }, opts.meta),
    el('span', { class: 'm-source-arrow' }, icon('arrowRight', 18)),
  ) as HTMLButtonElement;
}

/* ------------------------------------------------------------
   YouTube — free mode with a shared or personal Data API key
   ------------------------------------------------------------ */

let ytTrending: YouTubeTrack[] = [];
let ytTracks: YouTubeTrack[] = [];
let ytMode: 'trending' | 'search' = 'trending';
let ytQuery = '';
let ytLoading = false;
let ytError = '';
let ytSeq = 0;
let ytEditingKey = false;

export function goYouTube(): void {
  leaveRoomIfActive();
  clearHash();
  ytSeq++;
  ytTracks = [];
  ytLoading = false;
  ytError = '';
  ytMode = 'trending';
  ytQuery = '';
  ytEditingKey = !hasYouTubeSource() && allowPersonalSources();
  renderYouTubeScreen();
  if (!ytEditingKey) {
    if (ytTrending.length) {
      ytTracks = ytTrending;
      refreshYouTubeResults();
    } else {
      void loadYouTubeTrending();
    }
  }
}

function renderYouTubeScreen(): void {
  document.title = 'YouTube — Solo';
  const hasKey = hasYouTubeSource();
  const sharedKey = hasSharedYouTube();
  const personal = allowPersonalSources();
  const showSetup = personal && (!hasKey || ytEditingKey);
  const showResults = hasKey && !ytEditingKey;
  const canChangeKey = personal && hasPersonalYouTubeKey() && !sharedKey && !ytEditingKey;
  const kicker = !hasKey && !personal ? 'Unavailable' : 'Free mode';
  const content = el(
    'main',
    { class: 'page m-page' },
    el(
      'section',
      { class: 'container m-page-head' },
      el(
        'a',
        { class: 'm-back', href: '#', onclick: (e) => { e.preventDefault(); goHome(); } },
        icon('arrowLeft', 16),
        el('span', {}, 'Home'),
      ),
      el(
        'div',
        { class: 'm-title-row' },
        el('span', { class: 'm-title-icon', 'data-source': 'youtube' }, icon('youtube', 30)),
        el(
          'div',
          { class: 'm-title-text' },
          el('span', { class: 'm-kicker' }, kicker),
          el('h2', {}, 'YouTube'),
        ),
        canChangeKey
          ? el(
              'button',
              {
                class: 'm-icon-link',
                title: 'Change the YouTube API key',
                'aria-label': 'Change the YouTube API key',
                onclick: () => {
                  ytEditingKey = true;
                  renderYouTubeScreen();
                },
              },
              icon('key', 16),
              el('span', {}, 'Key'),
            )
          : null,
      ),
      showResults
        ? el(
            'div',
            { class: 'm-searchbar' },
            el('span', { class: 'm-search-icon' }, icon('search', 18)),
            el('input', {
              class: 'm-search-input',
              id: 'yt-search',
              type: 'search',
              placeholder: 'Search songs, artists or videos',
              autocomplete: 'off',
              spellcheck: 'false',
            }),
            el(
              'button',
              {
                class: 'm-search-trending',
                id: 'yt-trending',
                title: 'Load trending music',
                'aria-label': 'Load trending music',
                onclick: () => void loadYouTubeTrending(),
              },
              icon('refresh', 17),
              el('span', {}, 'Trending'),
            ),
          )
        : null,
    ),
    el(
      'section',
      { class: 'container m-body' },
      showResults
        ? el(
            'div',
            { class: 'm-toolbar' },
            el('span', { class: 'm-count', id: 'yt-count' }),
            el(
              'a',
              { class: 'm-toolbar-link', href: '#/guides/youtube' },
              icon('book', 14),
              el('span', {}, 'Guide'),
            ),
          )
        : null,
      showSetup
        ? youtubeSetupCard()
        : showResults
          ? el(
              'div',
              { id: 'yt-results' },
              el('div', { class: 'm-state' }, el('span', { class: 'm-spinner' })),
            )
          : youtubeUnavailableCard(),
      showResults
        ? el(
            'p',
            { class: 'm-attrib' },
            sharedKey
              ? 'Music and thumbnails from YouTube. Shared search, protected by Solo.'
              : 'Music and thumbnails from YouTube. Searches use your Google quota.',
          )
        : null,
    ),
  );
  shell(content, { active: 'youtube' });

  if (!showResults) return;

  const search = document.getElementById('yt-search') as HTMLInputElement | null;
  if (!search) return;

  let debounce = 0;
  search.addEventListener('input', () => {
    window.clearTimeout(debounce);
    const query = search.value.trim();
    if (!query) {
      debounce = window.setTimeout(() => void loadYouTubeTrending(), 120);
      return;
    }
    if (query.length < 2) return;
    debounce = window.setTimeout(() => void runYouTubeSearch(query), 500);
  });
  search.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    window.clearTimeout(debounce);
    void runYouTubeSearch(search.value.trim());
  });

  refreshYouTubeResults();
}

function youtubeUnavailableCard(): HTMLElement {
  return el(
    'div',
    { class: 'm-state m-state-wide' },
    el('span', { class: 'm-state-icon' }, icon('alert', 28)),
    el('h3', {}, 'YouTube is unavailable here'),
    el(
      'p',
      {},
      hasDeploymentClientId()
        ? 'This copy of Solo does not include YouTube. Spotify is ready when you connect.'
        : 'This copy of Solo does not include YouTube.',
    ),
    hasDeploymentClientId()
      ? el(
          'div',
          { class: 'm-state-actions' },
          el(
            'button',
            {
              class: 'btn btn-primary',
              onclick: () => renderConnectScreen(),
            },
            icon('spotify', 16),
            el('span', {}, 'Use Spotify'),
          ),
        )
      : null,
  );
}

function youtubeSetupCard(): HTMLElement {
  const current = getYouTubeKey() ?? '';
  const input = el('input', {
    class: 'm-key-input',
    id: 'yt-key',
    type: 'text',
    placeholder: 'AIza…',
    autocomplete: 'off',
    spellcheck: 'false',
    value: current,
  }) as HTMLInputElement;
  const error = el('p', { class: 'form-error', hidden: 'true' });

  return el(
    'div',
    { class: 'm-setup' },
    el(
      'div',
      { class: 'm-setup-head' },
      el('span', { class: 'm-setup-icon' }, icon('key', 26)),
      el(
        'div',
        {},
        el('h3', {}, 'Add your YouTube key'),
        el('p', {}, 'Saved in this browser. Sent only to Google.'),
      ),
    ),
    el(
      'form',
      {
        class: 'm-key-form',
        onsubmit: (e) => {
          e.preventDefault();
          const value = input.value.trim();
          if (!looksLikeYouTubeKey(value)) {
            error.hidden = false;
            error.textContent = 'That does not look like a Google API key. It normally starts with AIza.';
            return;
          }
          error.hidden = true;
          if (!setYouTubeKey(value)) {
            error.hidden = false;
            error.textContent = 'Solo could not save the key in this browser. Check site storage permissions.';
            return;
          }
          ytEditingKey = false;
          toast('YouTube key saved.');
          goYouTube();
        },
      },
      input,
      el('button', { class: 'btn btn-primary', type: 'submit' }, 'Save key'),
    ),
    error,
    el(
      'div',
      { class: 'm-setup-actions' },
      el(
        'button',
        {
          class: 'btn btn-small',
          onclick: () => openGuideModal('youtube'),
        },
        icon('book', 15),
        el('span', {}, 'How to get a key'),
      ),
      el('a', { class: 'm-toolbar-link', href: '#/guides/youtube' }, 'Full guide'),
      current
        ? el(
            'button',
            {
              class: 'm-toolbar-link danger',
              onclick: () => {
                clearYouTubeKey();
                ytEditingKey = false;
                ytTrending = [];
                toast('YouTube key removed.');
                goYouTube();
              },
            },
            'Remove',
          )
        : null,
    ),
  );
}

async function loadYouTubeTrending(): Promise<void> {
  const seq = ++ytSeq;
  ytMode = 'trending';
  ytQuery = '';
  ytLoading = true;
  ytError = '';
  refreshYouTubeResults();
  const input = document.getElementById('yt-search') as HTMLInputElement | null;
  if (input) input.value = '';
  try {
    const tracks = await trendingYouTube(24);
    if (seq !== ytSeq) return;
    ytTrending = tracks;
    ytTracks = tracks;
  } catch (err) {
    if (seq !== ytSeq) return;
    if (err instanceof YouTubeLimitError) {
      showYouTubeBlocked(err, () => void loadYouTubeTrending());
    }
    ytError = err instanceof Error ? err.message : 'YouTube could not be reached.';
  } finally {
    if (seq === ytSeq) {
      ytLoading = false;
      refreshYouTubeResults();
    }
  }
}

async function runYouTubeSearch(query: string): Promise<void> {
  if (!query) {
    await loadYouTubeTrending();
    return;
  }
  if (query === ytQuery && ytMode === 'search' && (ytTracks.length || ytLoading)) return;

  const seq = ++ytSeq;
  ytMode = 'search';
  ytQuery = query;
  ytLoading = true;
  ytError = '';
  ytTracks = [];
  refreshYouTubeResults();
  try {
    const tracks = await searchYouTube(query, 24);
    if (seq !== ytSeq) return;
    const current = (document.getElementById('yt-search') as HTMLInputElement | null)?.value.trim() ?? '';
    if (current !== query) return;
    ytTracks = tracks;
  } catch (err) {
    if (seq !== ytSeq) return;
    if (err instanceof YouTubeLimitError) {
      showYouTubeBlocked(err, () => void runYouTubeSearch(query));
    }
    ytError = err instanceof Error ? err.message : 'YouTube search failed.';
  } finally {
    if (seq === ytSeq) {
      ytLoading = false;
      refreshYouTubeResults();
    }
  }
}

function refreshYouTubeResults(): void {
  const results = document.getElementById('yt-results');
  const count = document.getElementById('yt-count');
  const trendingBtn = document.getElementById('yt-trending') as HTMLButtonElement | null;
  if (!results) return;
  if (trendingBtn) trendingBtn.disabled = ytLoading;

  if (count) {
    count.textContent = ytLoading
      ? ytMode === 'search'
        ? 'Searching…'
        : 'Loading…'
      : ytMode === 'search'
        ? ytTracks.length
          ? `${ytTracks.length} results`
          : ''
        : ytTracks.length
          ? 'Trending now'
          : '';
  }

  if (ytLoading && !ytTracks.length) {
    results.replaceChildren(
      el(
        'div',
        { class: 'm-video-grid' },
        ...Array.from({ length: 8 }, () =>
          el(
            'div',
            { class: 'm-video-card skeleton' },
            el('span', { class: 'm-video-thumb' }),
            el(
              'span',
              { class: 'm-video-info' },
              el('span', { class: 'm-skeleton-line' }),
              el('span', { class: 'm-skeleton-line short' }),
            ),
          ),
        ),
      ),
    );
    return;
  }

  if (ytError) {
    results.replaceChildren(
      el(
        'div',
        { class: 'm-state' },
        el('span', { class: 'm-state-icon' }, icon('alert', 28)),
        el('h3', {}, 'YouTube needs a hand'),
        el('p', {}, ytError),
        el(
          'div',
          { class: 'm-state-actions' },
          el(
            'button',
            {
              class: 'btn btn-primary',
              onclick: () => void (ytMode === 'search' ? runYouTubeSearch(ytQuery) : loadYouTubeTrending()),
            },
            icon('refresh', 16),
            el('span', {}, 'Try again'),
          ),
          !allowPersonalSources() || hasSharedYouTube()
            ? null
            : el(
                'button',
                {
                  class: 'btn',
                  onclick: () => {
                    ytEditingKey = true;
                    renderYouTubeScreen();
                  },
                },
                icon('key', 16),
                el('span', {}, 'Change key'),
              ),
        ),
      ),
    );
    return;
  }

  if (!ytTracks.length) {
    results.replaceChildren(
      el(
        'div',
        { class: 'm-state' },
        el('span', { class: 'm-state-icon' }, icon('search', 28)),
        el('h3', {}, ytMode === 'search' ? `Nothing for “${ytQuery}”` : 'No trending music'),
        el('p', {}, ytMode === 'search' ? 'Try a different title or artist.' : 'Try again in a moment.'),
      ),
    );
    return;
  }

  results.replaceChildren(
    el(
      'div',
      { class: 'm-video-grid' },
      ...ytTracks.map((track, index) => youtubeCard(track, index)),
    ),
  );
}

function youtubeCard(track: YouTubeTrack, index: number): HTMLButtonElement {
  return el(
    'button',
    {
      class: 'm-video-card',
      title: `Sing ${track.name}`,
      onclick: () => startYouTubeRoom(index),
    },
    el(
      'span',
      { class: 'm-video-thumb' },
      artwork(
        track.artworkUrl ? [{ url: track.artworkUrl }] : undefined,
        'm-video-img',
        '',
        '▶',
      ),
      el('span', { class: 'm-video-play' }, icon('play', 20)),
      track.durationMs
        ? el('span', { class: 'm-video-time' }, formatMs(track.durationMs))
        : null,
    ),
    el(
      'span',
      { class: 'm-video-info' },
      el('span', { class: 'm-video-title' }, track.name),
      el('span', { class: 'm-video-artist' }, track.artist),
    ),
  ) as HTMLButtonElement;
}

function startYouTubeRoom(index: number): void {
  if (!ytTracks.length) return;
  renderRoom(
    {
      source: 'youtube',
      kind: 'loose',
      playlistName: ytMode === 'search' ? `YouTube · ${ytQuery}` : 'YouTube · trending',
      youtubeTracks: ytTracks,
      youtubeIndex: index,
    },
    () => goYouTube(),
  );
}

/* ------------------------------------------------------------
   YouTube limit screen
   ------------------------------------------------------------ */

let ytBlockTimer = 0;
let ytBlockReturnFocus: HTMLElement | null = null;

function closeYouTubeBlocked(): void {
  if (ytBlockTimer) {
    window.clearInterval(ytBlockTimer);
    ytBlockTimer = 0;
  }
  document.getElementById('yt-block')?.remove();
  ytBlockReturnFocus?.focus();
  ytBlockReturnFocus = null;
}

function splitCountdown(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  if (hours) {
    return `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
  }
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

/**
 * A full-screen pause with a live retry countdown. Shown when the shared
 * YouTube proxy blocks this address, the shared minute budget is full, or the
 * daily Google quota is spent.
 */
export function showYouTubeBlocked(error: YouTubeLimitError, retry?: () => void): void {
  closeYouTubeBlocked();
  ytBlockReturnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;

  const title =
    error.scope === 'ip'
      ? 'Too many requests'
      : error.scope === 'quota'
        ? 'YouTube is resting'
        : error.scope === 'global'
          ? 'Solo is busy'
          : 'YouTube needs a pause';
  const deadline = error.retryAt > 0 ? error.retryAt : 0;
  const time = el('p', { class: 'yt-block-time', role: 'status', 'aria-live': 'polite' });
  const retryBtn = el(
    'button',
    {
      class: 'btn btn-primary',
      onclick: () => {
        if (retryBtn.disabled) return;
        closeYouTubeBlocked();
        retry?.();
      },
    },
    icon('refresh', 16),
    el('span', {}, 'Try again'),
  ) as HTMLButtonElement;
  const closeBtn = el(
    'button',
    { class: 'btn', onclick: () => closeYouTubeBlocked() },
    'Not now',
  ) as HTMLButtonElement;

  const overlay = el(
    'div',
    {
      class: 'yt-block',
      id: 'yt-block',
      role: 'dialog',
      'aria-modal': 'true',
      'aria-labelledby': 'yt-block-title',
      onkeydown: (event) => {
        if ((event as KeyboardEvent).key === 'Escape') closeYouTubeBlocked();
      },
    },
    el(
      'div',
      { class: 'yt-block-card' },
      el('span', { class: 'yt-block-icon' }, icon('alert', 30)),
      el('span', { class: 'm-kicker' }, 'YouTube protection'),
      el('h2', { id: 'yt-block-title' }, title),
      el('p', { class: 'yt-block-copy' }, error.message),
      time,
      el('div', { class: 'yt-block-actions' }, retryBtn, closeBtn),
      el(
        'p',
        { class: 'yt-block-fine' },
        'Solo limits shared searches so one connection cannot use up the free YouTube quota for everyone.',
      ),
    ),
  );

  document.body.append(overlay);

  const update = (): void => {
    if (!document.getElementById('yt-block')) return;
    const left = deadline - Date.now();
    if (deadline && left > 0) {
      time.textContent = `Try again in ${splitCountdown(left)}.`;
      retryBtn.disabled = true;
    } else {
      time.textContent = 'You can try again now.';
      retryBtn.disabled = false;
      if (ytBlockTimer) {
        window.clearInterval(ytBlockTimer);
        ytBlockTimer = 0;
      }
    }
  };
  update();
  if (deadline && deadline > Date.now()) {
    ytBlockTimer = window.setInterval(update, 1000);
  }
  (retryBtn.disabled ? closeBtn : retryBtn).focus();
}

/* ------------------------------------------------------------
   Listen Together
   ------------------------------------------------------------ */

interface TogetherRefs {
  playerHost: HTMLElement;
  overlay: HTMLElement;
  overlayTitle: HTMLElement;
  overlayText: HTMLElement;
  overlayAction: HTMLButtonElement;
  nowTitle: HTMLElement;
  nowArtist: HTMLElement;
  nowMeta: HTMLElement;
  nowState: HTMLElement;
  progressFill: HTMLElement;
  progressNow: HTMLElement;
  progressTotal: HTMLElement;
  playBtn: HTMLButtonElement;
  skipBtn: HTMLButtonElement;
  hostNote: HTMLElement;
  volume: HTMLInputElement;
  queueList: HTMLElement;
  queueCount: HTMLElement;
  memberList: HTMLElement;
  memberCount: HTMLElement;
  inviteCode: HTMLElement;
  addForm: HTMLFormElement;
  addInput: HTMLInputElement;
  addResults: HTMLElement;
  addStatus: HTMLElement;
  status: HTMLElement;
  expiry: HTMLElement;
}

let tgCode = '';
let tgToken = '';
let tgRoom: TogetherRoom | null = null;
let tgRefs: TogetherRefs | null = null;
let tgPlayer: TogetherPlayer | null = null;
let tgPlayerStatus: TogetherPlayerStatus = {
  ready: false,
  playing: false,
  needsGesture: false,
  error: '',
};
let tgPollTimer = 0;
let tgProgressTimer = 0;
let tgSeq = 0;
let tgRefreshing = false;
let tgStatus = '';
let tgAnchor = {
  state: 'idle' as TogetherPlaybackState,
  positionMs: 0,
  durationMs: 0,
  at: 0,
};
let tgActionBusy = false;
let tgAddingId = '';
let tgSearchSeq = 0;
let tgSearchTimer = 0;
let tgSearchBusy = false;
let tgSearchResults: YouTubeTrack[] = [];
let tgSearchError = '';
let tgSearchQuery = '';
let tgVisibilityHandler: (() => void) | null = null;
let tgEndedBusy = false;

function tgSchedule(delay?: number): void {
  if (tgPollTimer) window.clearTimeout(tgPollTimer);
  tgPollTimer = 0;
  if (!tgRefs || document.visibilityState === 'hidden') return;
  const wait =
    delay ?? (tgRoom?.playback.state === 'playing' ? 12_000 : 25_000);
  tgPollTimer = window.setTimeout(() => void tgRefresh(), wait);
}

function tgApplyRoom(room: TogetherRoom): void {
  if (!tgRefs) return;
  tgRoom = room;
  tgAnchor = {
    state: room.playback.state,
    positionMs: room.playback.positionMs,
    durationMs: room.playback.durationMs,
    at: performance.now(),
  };
  renderTogetherState();
  tgSchedule();
}

async function tgRefresh(): Promise<void> {
  if (!tgRefs || !tgCode || !tgToken || tgRefreshing) return;
  tgRefreshing = true;
  const seq = ++tgSeq;
  try {
    const room = await getRoom(tgCode, tgToken);
    if (seq !== tgSeq || !tgRefs) return;
    tgStatus = '';
    tgApplyRoom(room);
  } catch (error) {
    if (seq !== tgSeq || !tgRefs) return;
    if (error instanceof TogetherApiError) {
      if (error.status === 401 || error.code === 'invalid_session') {
        clearSessionToken(tgCode);
        const code = tgCode;
        stopTogetherPage();
        renderTogetherJoin(code, 'Your room session expired. Join again with your name.');
        return;
      }
      if (error.status === 404 || error.code === 'room_not_found') {
        clearSessionToken(tgCode);
        const code = tgCode;
        stopTogetherPage();
        renderTogetherJoin(code, 'That room has ended.', true);
        return;
      }
      if (error.status === 429) {
        const wait = error.retryAt > Date.now() ? error.retryAt - Date.now() : 5_000;
        tgStatus = 'Room is busy. Reconnecting…';
        renderTogetherStatus();
        tgSchedule(Math.max(5_000, wait));
        return;
      }
    }
    tgStatus = 'Reconnecting…';
    renderTogetherStatus();
    tgSchedule(10_000);
  } finally {
    tgRefreshing = false;
  }
}

function renderTogetherStatus(): void {
  if (!tgRefs) return;
  tgRefs.status.textContent = tgStatus || 'Synced';
  tgRefs.status.dataset.state = tgStatus ? 'warn' : 'ok';
}

function isTogetherHost(): boolean {
  return Boolean(tgRoom && tgRoom.youId === tgRoom.hostId);
}

function hostName(): string {
  if (!tgRoom) return 'The host';
  return tgRoom.members.find((member) => member.id === tgRoom?.hostId)?.name ?? 'The host';
}

function renderTogetherOverlay(): void {
  const refs = tgRefs;
  const room = tgRoom;
  if (!refs || !room) return;
  let title = '';
  let text = '';
  let actionLabel = '';
  let action: (() => void) | null = null;

  if (tgPlayerStatus.error) {
    title = 'Playback problem';
    text = tgPlayerStatus.error;
    if (isTogetherHost()) {
      actionLabel = 'Skip song';
      action = () => void tgControl('skip');
    }
  } else if (!room.nowPlaying) {
    title = room.queue.length ? 'Ready when you are' : 'The queue is empty';
    text = room.queue.length
      ? isTogetherHost()
        ? 'Press play to start the first song.'
        : `Waiting for ${hostName()} to start.`
      : isTogetherHost()
        ? 'Add the first song below.'
        : `Waiting for ${hostName()} to add a song.`;
    if (room.queue.length && isTogetherHost()) {
      actionLabel = 'Play';
      action = () => void tgControl('play');
    }
  } else if (tgPlayerStatus.needsGesture) {
    title = 'Tap to listen';
    text = 'Your browser needs one tap before it can play room audio.';
    actionLabel = 'Start audio';
    action = () => void tgPlayer?.userResume();
  } else if (room.playback.state === 'idle') {
    title = 'Queue finished';
    text = room.queue.length
      ? isTogetherHost()
        ? 'Play the next pick when you are ready.'
        : `Waiting for ${hostName()} to play the next pick.`
      : isTogetherHost()
        ? 'Add another song to keep the room going.'
        : 'Waiting for someone to add another song.';
    if (isTogetherHost() && (room.queue.length || room.nowPlaying)) {
      actionLabel = room.queue.length ? 'Play next' : 'Play again';
      action = () => void tgControl('play');
    }
  }

  if (!title) {
    refs.overlay.hidden = true;
    return;
  }
  refs.overlay.hidden = false;
  refs.overlay.dataset.tone = tgPlayerStatus.error ? 'error' : 'info';
  refs.overlayTitle.textContent = title;
  refs.overlayText.textContent = text;
  refs.overlayAction.hidden = !action;
  refs.overlayAction.textContent = '';
  if (action) {
    refs.overlayAction.append(icon('play', 16));
    refs.overlayAction.append(el('span', {}, actionLabel));
    refs.overlayAction.onclick = action;
  } else {
    refs.overlayAction.onclick = null;
  }
}

function renderTogetherQueue(): void {
  const refs = tgRefs;
  const room = tgRoom;
  if (!refs || !room) return;
  refs.queueCount.textContent = `${room.queue.length} / ${room.limits.queue}`;
  if (!room.queue.length) {
    refs.queueList.replaceChildren(
      el(
        'p',
        { class: 'tg-empty' },
        room.nowPlaying ? 'Nothing after this. Add another song.' : 'Nothing queued yet.',
      ),
    );
    return;
  }
  const canRemove = (entry: TogetherEntry): boolean =>
    isTogetherHost() || entry.addedBy.id === room.youId;
  refs.queueList.replaceChildren(
    ...room.queue.map((entry, index) =>
      el(
        'div',
        { class: 'tg-queue-item' },
        el('span', { class: 'tg-queue-index' }, String(index + 1)),
        el(
          'span',
          { class: 'tg-queue-art' },
          artwork([{ url: entry.artworkUrl }], 'tg-queue-img', '', '▶'),
        ),
        el(
          'span',
          { class: 'tg-queue-text' },
          el('strong', { title: entry.name }, entry.name),
          el('span', {}, entry.artist),
          el('span', { class: 'tg-queue-by' }, `Picked by ${entry.addedBy.name}`),
        ),
        canRemove(entry)
          ? el(
              'button',
              {
                class: 'tg-queue-remove',
                title: 'Remove from queue',
                'aria-label': `Remove ${entry.name}`,
                disabled: tgActionBusy,
                onclick: () => void tgRemove(entry.id),
              },
              icon('close', 15),
            )
          : null,
      ),
    ),
  );
}

function renderTogetherMembers(): void {
  const refs = tgRefs;
  const room = tgRoom;
  if (!refs || !room) return;
  refs.memberCount.textContent = `${room.members.length} / ${room.limits.members}`;
  refs.inviteCode.textContent = room.code;
  const expires = new Date(room.expiresAt);
  refs.expiry.textContent = Number.isFinite(expires.getTime())
    ? `This room closes by ${expires.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}.`
    : 'This room closes automatically.';
  refs.memberList.replaceChildren(
    ...room.members.map((member) =>
      el(
        'div',
        { class: `tg-member${member.isYou ? ' you' : ''}` },
        el('span', { class: 'tg-avatar' }, member.name.slice(0, 1).toUpperCase()),
        el(
          'span',
          { class: 'tg-member-text' },
          el('strong', {}, member.name),
          member.isYou ? el('span', { class: 'tg-you' }, 'You') : null,
        ),
        member.isHost ? el('span', { class: 'tg-host-chip' }, 'Host') : null,
      ),
    ),
  );
}

function renderTogetherState(): void {
  const refs = tgRefs;
  const room = tgRoom;
  if (!refs || !room) return;
  const host = isTogetherHost();
  const playing = room.playback.state === 'playing';
  const now = room.nowPlaying;

  refs.nowTitle.textContent = now?.name ?? 'Nothing playing';
  refs.nowArtist.textContent =
    now?.artist ?? (room.queue.length ? 'The queue is ready.' : 'Add a song to begin.');
  refs.nowMeta.textContent = now ? `Picked by ${now.addedBy.name}` : '';
  refs.nowState.textContent = now
    ? playing
      ? 'Playing'
      : room.playback.state === 'paused'
        ? 'Paused'
        : 'Finished'
    : 'Waiting';

  refs.playBtn.disabled = !host || (!now && !room.queue.length) || tgActionBusy;
  refs.playBtn.title = host ? (playing ? 'Pause room' : 'Play room') : `Only ${hostName()} controls playback`;
  refs.playBtn.setAttribute('aria-label', playing ? 'Pause room' : 'Play room');
  refs.playBtn.replaceChildren(icon(playing ? 'pause' : 'play', 20));
  refs.skipBtn.disabled = !host || (!now && !room.queue.length) || tgActionBusy;
  refs.skipBtn.title = host ? 'Skip this song' : `Only ${hostName()} controls playback`;
  refs.hostNote.textContent = host
    ? 'You control playback for everyone.'
    : `${hostName()} controls playback.`;

  renderTogetherStatus();
  renderTogetherQueue();
  renderTogetherMembers();
  renderTogetherOverlay();
  tgUpdateProgress();

  tgPlayer?.sync(room.nowPlaying, room.playback.state, room.playback.positionMs);
}

function tgUpdateProgress(): void {
  const refs = tgRefs;
  if (!refs) return;
  const room = tgRoom;
  if (!room?.nowPlaying) {
    refs.progressFill.style.width = '0%';
    refs.progressNow.textContent = '0:00';
    refs.progressTotal.textContent = '0:00';
    return;
  }
  let position = tgAnchor.positionMs;
  if (tgAnchor.state === 'playing') {
    position += Math.max(0, performance.now() - tgAnchor.at);
  }
  if (tgAnchor.durationMs > 0) {
    position = Math.min(position, tgAnchor.durationMs);
  }
  const percent =
    tgAnchor.durationMs > 0 ? Math.min(100, (position / tgAnchor.durationMs) * 100) : 0;
  refs.progressFill.style.width = `${percent}%`;
  refs.progressNow.textContent = formatMs(position);
  refs.progressTotal.textContent = formatMs(tgAnchor.durationMs);
}

async function tgControl(action: 'play' | 'pause' | 'skip'): Promise<void> {
  if (!tgRoom || !tgToken || tgActionBusy) return;
  tgActionBusy = true;
  renderTogetherState();
  try {
    tgApplyRoom(await controlRoom(tgCode, tgToken, action));
  } catch (error) {
    tgHandleError(error, () => void tgControl(action));
  } finally {
    tgActionBusy = false;
    renderTogetherState();
  }
}

async function tgRemove(entryId: string): Promise<void> {
  if (!tgRoom || !tgToken || tgActionBusy) return;
  tgActionBusy = true;
  renderTogetherState();
  try {
    tgApplyRoom(await removeEntry(tgCode, tgToken, entryId));
    toast('Removed from the queue.');
  } catch (error) {
    tgHandleError(error, () => void tgRemove(entryId));
  } finally {
    tgActionBusy = false;
    renderTogetherState();
  }
}

function tgHandleError(error: unknown, retry: () => void): void {
  if (error instanceof TogetherApiError) {
    if (error.status === 401 || error.code === 'invalid_session') {
      const code = tgCode;
      clearSessionToken(code);
      stopTogetherPage();
      renderTogetherJoin(code, 'Your room session expired. Join again with your name.');
      return;
    }
    if (error.status === 404 || error.code === 'room_not_found') {
      const code = tgCode;
      clearSessionToken(code);
      stopTogetherPage();
      renderTogetherJoin(code, 'That room has ended.', true);
      return;
    }
    if (
      error.status === 429 &&
      error.retryAt > Date.now() &&
      (error.code === 'ip_blocked' || error.code === 'global_rate' || error.code === 'quota')
    ) {
      const scope =
        error.code === 'quota' ? 'quota' : error.code === 'global_rate' ? 'global' : 'ip';
      showYouTubeBlocked(new YouTubeLimitError(error.message, error.retryAt, scope), retry);
      return;
    }
    toast(error.message, 'error');
    return;
  }
  toast(error instanceof Error ? error.message : 'That did not work. Try again.', 'error');
}

async function tgLeave(): Promise<void> {
  if (tgCode && tgToken) {
    const code = tgCode;
    const token = tgToken;
    try {
      await leaveRoom(code, token);
    } catch {
      clearSessionToken(code);
    }
  }
  stopTogetherPage();
  goTogether();
}

function tgRenderSearch(): void {
  const refs = tgRefs;
  const room = tgRoom;
  if (!refs || !room) return;
  refs.addForm.hidden = !hasYouTubeSource();
  if (!hasYouTubeSource()) {
    refs.addResults.replaceChildren(
      el(
        'p',
        { class: 'tg-empty' },
        'Song search is not configured on this copy. You can still listen to the queue.',
      ),
    );
    return;
  }
  if (tgSearchBusy) {
    refs.addStatus.textContent = 'Searching…';
  } else if (tgSearchError) {
    refs.addStatus.textContent = tgSearchError;
  } else {
    refs.addStatus.textContent = '';
  }
  if (tgSearchBusy) {
    refs.addResults.replaceChildren(el('div', { class: 'tg-search-loading' }, el('span', { class: 'm-spinner' })));
    return;
  }
  if (!tgSearchResults.length) {
    refs.addResults.replaceChildren(
      tgSearchQuery && !tgSearchError
        ? el('p', { class: 'tg-empty' }, `No matches for “${tgSearchQuery}”.`)
        : el('p', { class: 'tg-empty' }, 'Search YouTube and tap a song to add it.'),
    );
    return;
  }
  refs.addResults.replaceChildren(
    ...tgSearchResults.map((track) =>
      el(
        'button',
        {
          class: 'tg-result',
          disabled: Boolean(tgAddingId),
          onclick: () => void tgAddTrack(track),
        },
        artwork([{ url: track.artworkUrl }], 'tg-result-img', '', '▶'),
        el(
          'span',
          { class: 'tg-result-text' },
          el('strong', {}, track.name),
          el('span', {}, track.artist),
        ),
        el(
          'span',
          { class: 'tg-result-add' },
          tgAddingId === track.id ? el('span', { class: 'm-spinner' }) : icon('plus', 16),
        ),
      ),
    ),
  );
}

async function tgSearchNow(query: string): Promise<void> {
  if (!tgRefs) return;
  const seq = ++tgSearchSeq;
  tgSearchQuery = query;
  tgSearchBusy = true;
  tgSearchError = '';
  tgSearchResults = [];
  tgRenderSearch();
  try {
    const tracks = await searchYouTube(query, 8);
    if (seq !== tgSearchSeq || !tgRefs) return;
    tgSearchResults = tracks;
  } catch (error) {
    if (seq !== tgSearchSeq || !tgRefs) return;
    if (error instanceof YouTubeLimitError) {
      showYouTubeBlocked(error, () => void tgSearchNow(query));
    }
    tgSearchError = error instanceof Error ? error.message : 'YouTube search failed.';
  } finally {
    if (seq === tgSearchSeq) {
      tgSearchBusy = false;
      tgRenderSearch();
    }
  }
}

async function tgAddTrack(track: YouTubeTrack): Promise<void> {
  if (!tgToken || !tgRoom || tgAddingId) return;
  tgAddingId = track.id;
  tgRenderSearch();
  try {
    const room = await addSong(tgCode, tgToken, track.id);
    tgSearchResults = [];
    tgSearchQuery = '';
    tgSearchError = '';
    if (tgRefs) tgRefs.addInput.value = '';
    tgApplyRoom(room);
    toast(`Added ${track.name}.`);
  } catch (error) {
    tgHandleError(error, () => void tgAddTrack(track));
  } finally {
    tgAddingId = '';
    tgRenderSearch();
  }
}

function startTogetherRoomPage(code: string): void {
  stopTogetherPage();
  tgCode = code;
  const token = savedSessionToken(code);
  if (!token) {
    renderTogetherJoin(code);
    return;
  }
  tgToken = token;
  renderTogetherRoomShell(code);
  void tgRefresh();
}

function initTogetherRoomCallbacks(): void {
  if (!tgRefs) return;
  tgPlayer = new TogetherPlayer(tgRefs.playerHost);
  tgPlayer.onStatus = (status) => {
    tgPlayerStatus = status;
    renderTogetherOverlay();
  };
  tgPlayer.onEnded = () => {
    if (tgEndedBusy) return;
    tgEndedBusy = true;
    window.setTimeout(() => {
      tgEndedBusy = false;
      void tgRefresh();
    }, 1200);
  };
  tgPlayer.setVolume(Number(tgRefs.volume.value));
  tgProgressTimer = window.setInterval(tgUpdateProgress, 1000);
  tgVisibilityHandler = () => {
    if (document.visibilityState === 'visible') void tgRefresh();
    else if (tgPollTimer) {
      window.clearTimeout(tgPollTimer);
      tgPollTimer = 0;
    }
  };
  document.addEventListener('visibilitychange', tgVisibilityHandler);

  const form = tgRefs.addForm;
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const query = tgRefs?.addInput.value.trim() ?? '';
    if (query.length < 2) return;
    window.clearTimeout(tgSearchTimer);
    void tgSearchNow(query);
  });
  tgRefs.addInput.addEventListener('input', () => {
    window.clearTimeout(tgSearchTimer);
    const query = tgRefs?.addInput.value.trim() ?? '';
    if (query.length < 2) {
      tgSearchSeq++;
      tgSearchResults = [];
      tgSearchQuery = '';
      tgSearchError = '';
      tgSearchBusy = false;
      tgRenderSearch();
      return;
    }
    tgSearchTimer = window.setTimeout(() => void tgSearchNow(query), 500);
  });
}

function renderTogetherRoomShell(code: string): void {
  document.title = `Room ${code} — Solo`;
  const playerHost = el('div', { class: 'tg-player-host' });
  const overlayTitle = el('h3');
  const overlayText = el('p');
  const overlayAction = el('button', { class: 'btn btn-primary' }) as HTMLButtonElement;
  const overlay = el(
    'div',
    { class: 'tg-player-overlay', hidden: true },
    el('span', { class: 'tg-overlay-icon' }, icon('headphones', 24)),
    overlayTitle,
    overlayText,
    overlayAction,
  );
  const nowTitle = el('strong', { class: 'tg-now-title' }, 'Connecting…');
  const nowArtist = el('span', { class: 'tg-now-artist' });
  const nowMeta = el('span', { class: 'tg-now-meta' });
  const nowState = el('span', { class: 'tg-now-state' }, 'Syncing');
  const progressFill = el('span', { class: 'tg-progress-fill' });
  const progressNow = el('span', {}, '0:00');
  const progressTotal = el('span', {}, '0:00');
  const playBtn = el('button', {
    class: 'tg-control tg-control-main',
    type: 'button',
    'aria-label': 'Play room',
  }) as HTMLButtonElement;
  const skipBtn = el('button', {
    class: 'tg-control',
    type: 'button',
    'aria-label': 'Skip song',
  }) as HTMLButtonElement;
  skipBtn.append(icon('next', 18));
  const hostNote = el('p', { class: 'tg-host-note' });
  const volume = el('input', {
    class: 'tg-volume-input',
    type: 'range',
    min: '0',
    max: '100',
    value: '100',
    'aria-label': 'Your volume',
  }) as HTMLInputElement;

  const queueList = el('div', { class: 'tg-queue-list' });
  const queueCount = el('span', { class: 'tg-count' });
  const memberList = el('div', { class: 'tg-member-list' });
  const memberCount = el('span', { class: 'tg-count' });
  const inviteCode = el('strong', { class: 'tg-invite-code' });
  const addInput = el('input', {
    class: 'tg-add-input',
    type: 'search',
    placeholder: 'Search a song to add',
    autocomplete: 'off',
    spellcheck: 'false',
    maxlength: '100',
  }) as HTMLInputElement;
  const addStatus = el('p', { class: 'tg-add-status' });
  const addResults = el('div', { class: 'tg-add-results' });
  const addForm = el(
    'form',
    { class: 'tg-add-form' },
    addInput,
    el(
      'button',
      { class: 'btn btn-primary', type: 'submit' },
      icon('search', 16),
      el('span', {}, 'Find'),
    ),
  ) as HTMLFormElement;
  const status = el('span', { class: 'tg-sync', 'data-state': 'ok' }, 'Connecting…');
  const expiry = el('p', { class: 'tg-expiry' });

  const content = el(
    'main',
    { class: 'page m-page tg-page' },
    el(
      'section',
      { class: 'container m-page-head tg-head' },
      el(
        'a',
        {
          class: 'm-back',
          href: '#/together',
          onclick: (event) => {
            event.preventDefault();
            goTogether();
          },
        },
        icon('arrowLeft', 16),
        el('span', {}, 'Together'),
      ),
      el(
        'div',
        { class: 'tg-title-row' },
        el(
          'div',
          { class: 'm-title-row' },
          el('span', { class: 'm-title-icon', 'data-source': 'together' }, icon('headphones', 30)),
          el(
            'div',
            { class: 'm-title-text' },
            el('span', { class: 'm-kicker' }, 'Listen Together'),
            el('h2', {}, `Room ${code}`),
          ),
        ),
        el(
          'div',
          { class: 'tg-head-actions' },
          el(
            'button',
            {
              class: 'btn btn-small',
              onclick: async () => {
                const url = inviteUrl(code);
                try {
                  await navigator.clipboard.writeText(url);
                  toast('Invite link copied.');
                } catch {
                  toast(`Share this room code: ${code}`);
                }
              },
            },
            icon('copy', 15),
            el('span', {}, 'Copy invite'),
          ),
          el(
            'button',
            {
              class: 'btn btn-small btn-ghost',
              onclick: () => void tgLeave(),
            },
            icon('close', 15),
            el('span', {}, 'Leave'),
          ),
        ),
      ),
      el('p', { class: 'm-page-sub' }, 'One queue. Everyone hears the same song in the same order.'),
    ),
    el(
      'section',
      { class: 'container m-body tg-body' },
      el(
        'div',
        { class: 'tg-status-row' },
        el('span', {}, 'Status'),
        status,
      ),
      el(
        'div',
        { class: 'tg-layout' },
        el(
          'div',
          { class: 'tg-main' },
          el(
            'div',
            { class: 'tg-player-card' },
            el('div', { class: 'tg-player-frame' }, playerHost, overlay),
            el(
              'div',
              { class: 'tg-progress' },
              el('div', { class: 'tg-progress-track' }, progressFill),
              el(
                'div',
                { class: 'tg-progress-time' },
                progressNow,
                el('span', {}, '/'),
                progressTotal,
              ),
            ),
            el(
              'div',
              { class: 'tg-now' },
              el(
                'div',
                { class: 'tg-now-text' },
                el('div', { class: 'tg-now-kicker' }, nowState, nowMeta),
                nowTitle,
                nowArtist,
              ),
              el(
                'div',
                { class: 'tg-controls' },
                playBtn,
                skipBtn,
              ),
            ),
            el(
              'div',
              { class: 'tg-bottom-row' },
              hostNote,
              el(
                'label',
                { class: 'tg-volume' },
                icon('volume', 15),
                volume,
              ),
            ),
          ),
          el(
            'div',
            { class: 'tg-panel tg-add-panel' },
            el(
              'div',
              { class: 'tg-panel-head' },
              el('h3', {}, 'Add a song'),
              el('span', { class: 'tg-count' }, 'YouTube'),
            ),
            addForm,
            addStatus,
            addResults,
          ),
        ),
        el(
          'aside',
          { class: 'tg-side' },
          el(
            'div',
            { class: 'tg-panel' },
            el(
              'div',
              { class: 'tg-panel-head' },
              el('h3', {}, 'In the room'),
              memberCount,
            ),
            el(
              'div',
              { class: 'tg-invite' },
              el(
                'span',
                { class: 'tg-invite-copy' },
                el('span', { class: 'tg-invite-label' }, 'Room code'),
                inviteCode,
              ),
              el(
                'button',
                {
                  class: 'tg-icon-btn',
                  title: 'Copy invite link',
                  'aria-label': 'Copy invite link',
                  onclick: async () => {
                    try {
                      await navigator.clipboard.writeText(inviteUrl(code));
                      toast('Invite link copied.');
                    } catch {
                      toast(`Share this room code: ${code}`);
                    }
                  },
                },
                icon('copy', 15),
              ),
            ),
            memberList,
            expiry,
          ),
          el(
            'div',
            { class: 'tg-panel tg-queue-panel' },
            el(
              'div',
              { class: 'tg-panel-head' },
              el('h3', {}, 'Up next'),
              queueCount,
            ),
            queueList,
          ),
        ),
      ),
    ),
  );

  shell(content, { active: 'together' });

  tgRefs = {
    playerHost,
    overlay,
    overlayTitle,
    overlayText,
    overlayAction,
    nowTitle,
    nowArtist,
    nowMeta,
    nowState,
    progressFill,
    progressNow,
    progressTotal,
    playBtn,
    skipBtn,
    hostNote,
    volume,
    queueList,
    queueCount,
    memberList,
    memberCount,
    inviteCode,
    addForm,
    addInput,
    addResults,
    addStatus,
    status,
    expiry,
  };
  playBtn.addEventListener('click', () => {
    const action = tgRoom?.playback.state === 'playing' ? 'pause' : 'play';
    void tgControl(action);
  });
  skipBtn.addEventListener('click', () => void tgControl('skip'));
  volume.addEventListener('input', () => {
    tgPlayer?.setVolume(Number(volume.value));
  });
  initTogetherRoomCallbacks();
  renderTogetherState();
}

function renderTogetherJoin(code: string, message = '', ended = false): void {
  document.title = `Join ${code} — Solo`;
  stopTogetherPage();
  tgCode = code;
  const nameInput = el('input', {
    class: 'tg-input',
    id: 'tg-join-name',
    type: 'text',
    placeholder: 'Your name',
    autocomplete: 'nickname',
    spellcheck: 'false',
    maxlength: '20',
    value: savedDisplayName(),
  }) as HTMLInputElement;
  const error = el('p', { class: 'form-error', hidden: 'true' });
  const button = el(
    'button',
    { class: 'btn btn-primary', type: 'submit' },
    icon('headphones', 16),
    el('span', {}, 'Join room'),
  ) as HTMLButtonElement;

  const form = el(
    'form',
    {
      class: 'tg-form',
      onsubmit: async (event) => {
        event.preventDefault();
        const name = validateDisplayName(nameInput.value);
        if (!name.ok) {
          error.hidden = false;
          error.textContent = name.message;
          nameInput.focus();
          return;
        }
        error.hidden = true;
        button.disabled = true;
        const original = button.textContent;
        button.textContent = 'Joining…';
        try {
          const session = await joinRoom(code, name.name);
          saveDisplayName(name.name);
          if (location.hash !== `#/together/${session.code}`) {
            history.replaceState(null, '', `#/together/${session.code}`);
          }
          startTogetherRoomPage(session.code);
        } catch (err) {
          error.hidden = false;
          error.textContent =
            err instanceof Error ? err.message : 'Could not join that room.';
          button.disabled = false;
          button.textContent = original;
        }
      },
    },
    nameInput,
    button,
    error,
  );

  const content = el(
    'main',
    { class: 'page m-page tg-page' },
    el(
      'section',
      { class: 'container m-page-head tg-head' },
      el(
        'a',
        {
          class: 'm-back',
          href: '#/together',
          onclick: (event) => {
            event.preventDefault();
            goTogether();
          },
        },
        icon('arrowLeft', 16),
        el('span', {}, 'Together'),
      ),
      el(
        'div',
        { class: 'm-title-row' },
        el('span', { class: 'm-title-icon', 'data-source': 'together' }, icon('headphones', 30)),
        el(
          'div',
          { class: 'm-title-text' },
          el('span', { class: 'm-kicker' }, 'Room invite'),
          el('h2', {}, code),
        ),
      ),
    ),
    el(
      'section',
      { class: 'container m-body' },
      el(
        'div',
        { class: 'tg-gate' },
        el('span', { class: 'tg-gate-icon' }, icon(ended ? 'alert' : 'headphones', 28)),
        el('h3', {}, ended ? 'This room has ended' : 'Join the room'),
        message ? el('p', { class: 'tg-gate-message' }, message) : null,
        ended
          ? el(
              'button',
              { class: 'btn btn-primary', onclick: () => goTogether() },
              'Find another room',
            )
          : form,
        !ended
          ? el(
              'p',
              { class: 'tg-fine' },
              'Names are public in the room. Letters and numbers only.',
            )
          : null,
      ),
    ),
  );
  shell(content, { active: 'together' });
  if (!ended) nameInput.focus();
}

function renderTogetherLanding(error = ''): void {
  document.title = 'Listen Together — Solo';
  stopTogetherPage();
  const newName = el('input', {
    class: 'tg-input',
    id: 'tg-new-name',
    type: 'text',
    placeholder: 'Your name',
    autocomplete: 'nickname',
    spellcheck: 'false',
    maxlength: '20',
    value: savedDisplayName(),
  }) as HTMLInputElement;
  const createError = el('p', { class: 'form-error', hidden: 'true' });
  const createButton = el(
    'button',
    { class: 'btn btn-primary', type: 'submit' },
    icon('plus', 16),
    el('span', {}, 'Create room'),
  ) as HTMLButtonElement;

  const codeInput = el('input', {
    class: 'tg-input tg-code-input',
    id: 'tg-room-code',
    type: 'text',
    placeholder: 'ROOM CODE',
    autocomplete: 'off',
    autocapitalize: 'characters',
    spellcheck: 'false',
    maxlength: '6',
    inputmode: 'text',
  }) as HTMLInputElement;
  codeInput.addEventListener('input', () => {
    const cleaned = Array.from(codeInput.value.toUpperCase())
      .filter((char) => ROOM_CODE_ALPHABET.includes(char))
      .slice(0, 6)
      .join('');
    if (codeInput.value !== cleaned) codeInput.value = cleaned;
  });
  const joinName = el('input', {
    class: 'tg-input',
    id: 'tg-join-name-landing',
    type: 'text',
    placeholder: 'Your name',
    autocomplete: 'nickname',
    spellcheck: 'false',
    maxlength: '20',
    value: savedDisplayName(),
  }) as HTMLInputElement;
  const joinError = el('p', { class: 'form-error', hidden: 'true' });
  const joinButton = el(
    'button',
    { class: 'btn btn-primary', type: 'submit' },
    icon('headphones', 16),
    el('span', {}, 'Join room'),
  ) as HTMLButtonElement;

  const createForm = el(
    'form',
    {
      class: 'tg-form',
      onsubmit: async (event) => {
        event.preventDefault();
        const name = validateDisplayName(newName.value);
        if (!name.ok) {
          createError.hidden = false;
          createError.textContent = name.message;
          newName.focus();
          return;
        }
        createError.hidden = true;
        createButton.disabled = true;
        const original = createButton.textContent;
        createButton.textContent = 'Creating…';
        try {
          const session = await createRoom(name.name);
          saveDisplayName(name.name);
          location.hash = `#/together/${session.code}`;
        } catch (err) {
          createError.hidden = false;
          createError.textContent =
            err instanceof Error ? err.message : 'Could not create a room.';
          createButton.disabled = false;
          createButton.textContent = original;
        }
      },
    },
    newName,
    createButton,
    createError,
  );

  const joinForm = el(
    'form',
    {
      class: 'tg-form',
      onsubmit: async (event) => {
        event.preventDefault();
        const code = normalizeRoomCode(codeInput.value);
        if (!code) {
          joinError.hidden = false;
          joinError.textContent = 'Enter the 6-character room code from the invite.';
          codeInput.focus();
          return;
        }
        const name = validateDisplayName(joinName.value);
        if (!name.ok) {
          joinError.hidden = false;
          joinError.textContent = name.message;
          joinName.focus();
          return;
        }
        joinError.hidden = true;
        joinButton.disabled = true;
        const original = joinButton.textContent;
        joinButton.textContent = 'Joining…';
        try {
          const session = await joinRoom(code, name.name);
          saveDisplayName(name.name);
          location.hash = `#/together/${session.code}`;
        } catch (err) {
          joinError.hidden = false;
          joinError.textContent =
            err instanceof Error ? err.message : 'Could not join that room.';
          joinButton.disabled = false;
          joinButton.textContent = original;
        }
      },
    },
    codeInput,
    joinName,
    joinButton,
    joinError,
  );

  const content = el(
    'main',
    { class: 'page m-page tg-page' },
    el(
      'section',
      { class: 'container m-page-head tg-head' },
      el(
        'a',
        { class: 'm-back', href: '#', onclick: (event) => { event.preventDefault(); goHome(); } },
        icon('arrowLeft', 16),
        el('span', {}, 'Home'),
      ),
      el(
        'div',
        { class: 'm-title-row' },
        el('span', { class: 'm-title-icon', 'data-source': 'together' }, icon('headphones', 30)),
        el(
          'div',
          { class: 'm-title-text' },
          el('span', { class: 'm-kicker' }, 'Listen Together'),
          el('h2', {}, 'One room, one queue'),
        ),
      ),
      el(
        'p',
        { class: 'm-page-sub' },
        'Everyone picks a song. The queue plays in order, and the room shows who chose it.',
      ),
    ),
    el(
      'section',
      { class: 'container m-body tg-body' },
      error ? el('p', { class: 'form-error tg-landing-error' }, error) : null,
      el(
        'div',
        { class: 'tg-landing' },
        el(
          'div',
          { class: 'tg-panel tg-landing-card' },
          el(
            'div',
            { class: 'tg-panel-head' },
            el('h3', {}, 'Start a room'),
            el('span', { class: 'tg-count' }, 'Host'),
          ),
          el('p', { class: 'tg-card-copy' }, 'You get the play, pause and skip controls.'),
          createForm,
        ),
        el(
          'div',
          { class: 'tg-panel tg-landing-card' },
          el(
            'div',
            { class: 'tg-panel-head' },
            el('h3', {}, 'Join a room'),
            el('span', { class: 'tg-count' }, 'Guest'),
          ),
          el('p', { class: 'tg-card-copy' }, 'Use the code or invite link someone shared.'),
          joinForm,
        ),
      ),
      el(
        'p',
        { class: 'tg-fine' },
        'Anyone with the room code can join while the room is open. Names are public. Rooms close automatically after a quiet spell.',
      ),
    ),
  );
  shell(content, { active: 'together' });
}

export function goTogether(): void {
  leaveRoomIfActive();
  if (location.hash === '#/together') {
    handleTogetherRoute();
    return;
  }
  location.hash = '#/together';
}

export function handleTogetherRoute(): boolean {
  if (!location.hash.startsWith('#/together')) return false;
  leaveRoomIfActive();
  const raw = location.hash.slice('#/together'.length).replace(/^\/+/, '').split('?')[0]!;
  const segment = raw.split('/')[0] ?? '';
  if (!segment) {
    renderTogetherLanding();
    return true;
  }
  const code = normalizeRoomCode(segment);
  if (!code || raw.includes('/')) {
    renderTogetherLanding('That invite link is not valid.');
    return true;
  }
  startTogetherRoomPage(code);
  return true;
}

function stopTogetherPage(): void {
  tgSeq++;
  // Invalidate any refresh that is still in flight. The new room page must be
  // able to start its own first load; otherwise a discarded response can leave
  // the shell on "Connecting…" forever.
  tgRefreshing = false;
  tgEndedBusy = false;
  if (tgPollTimer) {
    window.clearTimeout(tgPollTimer);
    tgPollTimer = 0;
  }
  if (tgProgressTimer) {
    window.clearInterval(tgProgressTimer);
    tgProgressTimer = 0;
  }
  window.clearTimeout(tgSearchTimer);
  if (tgVisibilityHandler) {
    document.removeEventListener('visibilitychange', tgVisibilityHandler);
    tgVisibilityHandler = null;
  }
  tgPlayer?.destroy();
  tgPlayer = null;
  tgRefs = null;
  tgRoom = null;
  tgToken = '';
  tgCode = '';
  tgStatus = '';
  tgActionBusy = false;
  tgAddingId = '';
  tgSearchSeq++;
  tgSearchBusy = false;
  tgSearchResults = [];
  tgSearchError = '';
  tgSearchQuery = '';
  tgPlayerStatus = { ready: false, playing: false, needsGesture: false, error: '' };
}

/* ------------------------------------------------------------
   Spotify — connect with a shared or personal app Client ID
   ------------------------------------------------------------ */

export function renderConnectScreen(error?: string, forceSetup = false): void {
  document.title = 'Spotify — Solo';
  leaveRoomIfActive();
  clearHash();
  const deploymentId = deploymentClientId();
  const personal = allowsPersonalSpotify();
  const clientId = forceSetup && personal ? null : getClientId();
  const usingDeployment = Boolean(clientId && deploymentId && !hasLocalClientIdOverride());

  const content = el(
    'main',
    { class: 'page m-page' },
    el(
      'section',
      { class: 'container m-page-head' },
      el(
        'a',
        { class: 'm-back', href: '#', onclick: (e) => { e.preventDefault(); goHome(); } },
        icon('arrowLeft', 16),
        el('span', {}, 'Home'),
      ),
      el(
        'div',
        { class: 'm-title-row' },
        el('span', { class: 'm-title-icon', 'data-source': 'spotify' }, icon('spotify', 30)),
        el(
          'div',
          { class: 'm-title-text' },
          el('span', { class: 'm-kicker' }, 'Premium mode'),
          el('h2', {}, 'Spotify'),
        ),
      ),
      el('p', { class: 'm-page-sub' }, 'Your playlists, in the room.'),
    ),
    el(
      'section',
      { class: 'container m-body' },
      error ? el('p', { class: 'form-error m-connect-error' }, error) : null,
      clientId
        ? spotifyConnectCard(usingDeployment || !personal)
        : personal
          ? spotifySetupCard(Boolean(deploymentId))
          : spotifyUnavailableCard(),
      forceSetup && deploymentId && personal
        ? el(
            'div',
            { class: 'm-inline-actions' },
            el(
              'button',
              { class: 'm-toolbar-link', onclick: () => renderConnectScreen() },
              'Use the shared Spotify app',
            ),
          )
        : null,
      clientId && deploymentId && !usingDeployment && personal
        ? el('p', { class: 'm-attrib' }, 'This browser uses its own Spotify app.')
        : null,
      hasYouTubeSource()
        ? el(
            'div',
            { class: 'm-escape' },
            el(
              'div',
              { class: 'm-escape-copy' },
              el('span', { class: 'm-escape-icon' }, icon('youtube', 20)),
              el('p', {}, 'No Spotify Premium? YouTube mode is free.'),
            ),
            el(
              'button',
              {
                class: 'btn btn-small',
                onclick: () => goYouTube(),
              },
              icon('youtube', 15),
              el('span', {}, 'Use YouTube'),
            ),
          )
        : null,
    ),
  );
  shell(content, { active: 'spotify' });
}

function spotifyConnectCard(shared: boolean): HTMLElement {
  return el(
    'div',
    { class: 'm-connect-card' },
    el('span', { class: 'm-connect-icon' }, icon(shared ? 'spotify' : 'check', 24)),
    el(
      'div',
      { class: 'm-connect-copy' },
      el('h3', {}, shared ? 'Connect Spotify' : 'Spotify app ready'),
      el(
        'p',
        {},
        shared
          ? 'Sign in with a Premium account. Your playlists and playback appear here.'
          : 'Connect a Premium account to load your playlists.',
      ),
    ),
    el(
      'button',
      {
        class: 'btn btn-primary',
        onclick: async (e) => {
          const btn = e.currentTarget as HTMLButtonElement;
          btn.disabled = true;
          btn.textContent = 'Opening Spotify…';
          try {
            await login();
          } catch (err) {
            toast(err instanceof Error ? err.message : 'Could not start sign-in.', 'error');
            btn.disabled = false;
            btn.textContent = 'Connect Spotify';
          }
        },
      },
      icon('spotify', 17),
      el('span', {}, 'Connect Spotify'),
    ),
    el(
      'div',
      { class: 'm-inline-actions' },
      shared
        ? el(
            'button',
            { class: 'm-toolbar-link', onclick: () => openGuideModal('spotify') },
            'How it works',
          )
        : el(
            'button',
            {
              class: 'm-toolbar-link',
              onclick: () => {
                clearClientId();
                renderConnectScreen();
              },
            },
            'Change key',
          ),
      shared
        ? null
        : el(
            'button',
            { class: 'm-toolbar-link', onclick: () => openGuideModal('spotify') },
            'Setup guide',
          ),
      el('a', { class: 'm-toolbar-link', href: '#/guides/spotify' }, 'Full guide'),
    ),
  );
}

function spotifyUnavailableCard(): HTMLElement {
  return el(
    'div',
    { class: 'm-state m-state-wide' },
    el('span', { class: 'm-state-icon' }, icon('alert', 28)),
    el('h3', {}, 'Spotify is unavailable here'),
    el(
      'p',
      {},
      'This copy of Solo does not include Spotify. YouTube is free and needs no account.',
    ),
    hasYouTubeSource()
      ? el(
          'div',
          { class: 'm-state-actions' },
          el(
            'button',
            {
              class: 'btn btn-primary',
              onclick: () => goYouTube(),
            },
            icon('youtube', 16),
            el('span', {}, 'Use YouTube'),
          ),
        )
      : null,
  );
}

function spotifySetupCard(deploymentId: boolean): HTMLElement {
  const input = el('input', {
    class: 'm-key-input',
    type: 'text',
    id: 'client-id',
    placeholder: '32-character Client ID',
    autocomplete: 'off',
    spellcheck: 'false',
  }) as HTMLInputElement;
  const error = el('p', { class: 'form-error', hidden: 'true' });

  return el(
    'div',
    { class: 'm-setup' },
    el(
      'div',
      { class: 'm-setup-head' },
      el('span', { class: 'm-setup-icon spotify' }, icon('key', 26)),
      el(
        'div',
        {},
        el('h3', {}, 'Add your app key'),
        el('p', {}, 'Spotify calls it a Client ID. It is public, not a secret.'),
      ),
    ),
    el(
      'form',
      {
        class: 'm-key-form',
        onsubmit: (e) => {
          e.preventDefault();
          const value = input.value.trim();
          if (!/^[0-9a-f]{32}$/i.test(value)) {
            error.hidden = false;
            error.textContent = 'A Client ID is 32 hexadecimal characters from your Spotify app settings.';
            return;
          }
          error.hidden = true;
          if (!setClientId(value)) {
            error.hidden = false;
            error.textContent = 'Solo could not save the Client ID in this browser. Check site storage permissions.';
            return;
          }
          renderConnectScreen();
        },
      },
      input,
      el('button', { class: 'btn btn-primary', type: 'submit' }, 'Save key'),
    ),
    error,
    el(
      'div',
      { class: 'm-setup-actions' },
      el(
        'button',
        {
          class: 'btn btn-small',
          onclick: () => openGuideModal('spotify'),
        },
        icon('book', 15),
        el('span', {}, 'How to get your key'),
      ),
      el('a', { class: 'm-toolbar-link', href: '#/guides/spotify' }, 'Full article'),
      el(
        'span',
        { class: 'm-premium-chip' },
        icon('spotify', 13),
        el('span', {}, 'Premium required'),
      ),
    ),
    deploymentId
      ? el('p', { class: 'm-attrib' }, 'This deployment has a default key. Yours overrides it in this browser.')
      : null,
  );
}

/* ------------------------------------------------------------
   Spotify library — playlists + song search
   ------------------------------------------------------------ */

export async function goLibrary(): Promise<void> {
  leaveRoomIfActive();
  clearHash();
  if (!isLoggedIn() || !getClientId()) {
    renderConnectScreen();
    return;
  }
  tracksSeq++;
  prewarmPlayer();
  resetLibraryState();
  playlistsError = '';
  playlistsLoading = !store.playlists.length;
  renderLibraryScreen();
  if (store.playlists.length) {
    refreshLibraryLists();
    return;
  }
  await fetchPlaylists();
}

/** Start the Playback SDK early so entering a room is fast and iOS has a player to unlock. */
function prewarmPlayer(): void {
  if (store.player instanceof PlayerBridge) return;
  store.player?.disconnect();
  const player = new PlayerBridge();
  store.player = player;
  void player.connect().catch(() => {
    // The room reports a useful error if the retry also fails.
  });
}

async function fetchPlaylists(): Promise<void> {
  const seq = ++playlistsSeq;
  playlistsLoading = true;
  refreshLibraryLists();
  try {
    const list = await getPlaylists();
    if (seq !== playlistsSeq) return;
    store.playlists = list;
    playlistsError = '';
  } catch (err) {
    if (seq !== playlistsSeq) return;
    if (handleSessionError(err)) return;
    playlistsError = err instanceof Error ? err.message : 'Could not load your playlists.';
    toast(playlistsError, 'error');
  } finally {
    if (seq === playlistsSeq) {
      playlistsLoading = false;
      refreshLibraryLists();
    }
  }
}

function renderLibraryScreen(): void {
  document.title = 'Playlists — Solo';
  const content = el(
    'main',
    { class: 'page m-page' },
    el(
      'section',
      { class: 'container m-page-head' },
      el(
        'a',
        { class: 'm-back', href: '#', onclick: (e) => { e.preventDefault(); goHome(); } },
        icon('arrowLeft', 16),
        el('span', {}, 'Home'),
      ),
      el(
        'div',
        { class: 'm-title-row' },
        el('span', { class: 'm-title-icon', 'data-source': 'spotify' }, icon('spotify', 30)),
        el(
          'div',
          { class: 'm-title-text' },
          el('span', { class: 'm-kicker' }, 'Your library'),
          el('h2', {}, 'Playlists'),
        ),
        el(
          'div',
          { class: 'm-title-actions' },
          el(
            'button',
            {
              class: 'm-icon-link',
              title: 'Refresh playlists',
              'aria-label': 'Refresh playlists',
              id: 'library-refresh',
              onclick: () => void fetchPlaylists(),
            },
            icon('refresh', 16),
            el('span', {}, 'Refresh'),
          ),
          el(
            'button',
            {
              class: 'm-icon-link',
              title: 'Use YouTube instead',
              'aria-label': 'Use YouTube instead',
              onclick: () => goYouTube(),
            },
            icon('youtube', 16),
            el('span', {}, 'YouTube'),
          ),
        ),
      ),
      el(
        'div',
        { class: 'm-searchbar' },
        el('span', { class: 'm-search-icon' }, icon('search', 18)),
        el('input', {
          class: 'm-search-input',
          id: 'library-search',
          type: 'search',
          placeholder: 'Filter playlists or search songs',
          autocomplete: 'off',
        }),
        el(
          'div',
          { class: 'm-scope', role: 'tablist' },
          el(
            'button',
            { class: 'm-scope-btn active', 'data-scope': 'playlists', onclick: () => setScope('playlists') },
            icon('music', 15),
            el('span', {}, 'Playlists'),
          ),
          el(
            'button',
            { class: 'm-scope-btn', 'data-scope': 'songs', onclick: () => setScope('songs') },
            icon('search', 15),
            el('span', {}, 'Songs'),
          ),
        ),
      ),
    ),
    el(
      'section',
      { class: 'container m-body' },
      el(
        'div',
        { class: 'm-toolbar' },
        el('span', { class: 'm-count', id: 'library-count' }, 'Loading…'),
        premiumBanner(),
      ),
      el(
        'div',
        { id: 'library-results' },
        el('div', { class: 'm-state' }, el('span', { class: 'm-spinner' })),
      ),
    ),
  );
  shell(content, { active: 'spotify' });

  const search = document.getElementById('library-search') as HTMLInputElement;
  let debounce = 0;
  search.addEventListener('input', () => {
    window.clearTimeout(debounce);
    refreshLibraryLists();
    if (scope === 'songs') {
      if (!search.value.trim()) {
        void maybeSearchSongs();
      } else {
        debounce = window.setTimeout(() => void maybeSearchSongs({ fresh: true }), 300);
      }
    }
  });
  refreshLibraryLists();
}

let scope: 'playlists' | 'songs' = 'playlists';
let songResults: Track[] = [];
let songTotal = 0;
let searching = false;
let searchSeq = 0;
let lastQuery = '';
let playlistsLoading = false;
let playlistsError = '';
let playlistsSeq = 0;
let tracksSeq = 0;

/** A dead Spotify session drops back to the connect screen instead of looping errors. */
function handleSessionError(err: unknown): boolean {
  if (!(err instanceof ApiError) || err.status !== 401) return false;
  playlistsSeq++;
  tracksSeq++;
  searchSeq++;
  store.player?.disconnect();
  store.player = null;
  store.me = null;
  store.playlists = [];
  store.playlist = null;
  store.playlistTracks = [];
  logout();
  renderConnectScreen('Your Spotify session has ended. Please connect again.');
  return true;
}

function resetLibraryState(): void {
  scope = 'playlists';
  songResults = [];
  songTotal = 0;
  searching = false;
  searchSeq++;
  lastQuery = '';
}

function setScope(next: 'playlists' | 'songs'): void {
  if (scope !== next) {
    scope = next;
    searchSeq++;
    searching = false;
  }
  for (const btn of document.querySelectorAll('.m-scope-btn')) {
    btn.classList.toggle('active', (btn as HTMLElement).dataset.scope === scope);
  }
  refreshLibraryLists();
  const input = document.getElementById('library-search') as HTMLInputElement | null;
  if (scope === 'songs' && input?.value.trim()) void maybeSearchSongs({ fresh: true });
}

function refreshLibraryLists(): void {
  const results = document.getElementById('library-results');
  const count = document.getElementById('library-count');
  if (!results) return;
  const refreshBtn = document.getElementById('library-refresh') as HTMLButtonElement | null;
  if (refreshBtn) refreshBtn.disabled = playlistsLoading;
  const search = (document.getElementById('library-search') as HTMLInputElement | null)?.value ?? '';
  const query = search.trim().toLowerCase();

  if (scope === 'playlists') {
    const list = store.playlists;
    if (!list.length) {
      if (count) count.textContent = playlistsLoading ? 'Loading…' : '';
      if (playlistsLoading) {
        results.replaceChildren(
          el('div', { class: 'm-video-grid' },
            ...Array.from({ length: 6 }, () =>
              el('div', { class: 'm-playlist-card skeleton' },
                el('span', { class: 'm-playlist-art skeleton-block' }),
                el('span', { class: 'm-skeleton-line' }),
                el('span', { class: 'm-skeleton-line short' }),
              ),
            ),
          ),
        );
      } else if (playlistsError) {
        results.replaceChildren(
          el(
            'div',
            { class: 'm-state' },
            el('span', { class: 'm-state-icon' }, icon('alert', 28)),
            el('h3', {}, 'Could not load playlists'),
            el('p', {}, playlistsError),
            el(
              'div',
              { class: 'm-state-actions' },
              el('button', { class: 'btn btn-primary', onclick: () => void fetchPlaylists() },
                icon('refresh', 16), el('span', {}, 'Try again')),
              el('button', { class: 'btn', onclick: () => goYouTube() },
                icon('youtube', 16), el('span', {}, 'Use YouTube')),
            ),
          ),
        );
      } else {
        results.replaceChildren(
          el(
            'div',
            { class: 'm-state' },
            el('span', { class: 'm-state-icon' }, icon('music', 28)),
            el('h3', {}, 'No playlists yet'),
            el('p', {}, 'Create or follow a playlist in Spotify, then refresh.'),
            el(
              'button',
              { class: 'btn btn-primary', onclick: () => goYouTube() },
              icon('youtube', 16),
              el('span', {}, 'Browse YouTube'),
            ),
          ),
        );
      }
      return;
    }
    const filtered = query ? list.filter((p) => (p.name ?? '').toLowerCase().includes(query)) : list;
    if (count) {
      count.textContent = playlistsLoading
        ? 'Refreshing…'
        : query
          ? `${filtered.length} of ${list.length}`
          : `${list.length} playlists`;
    }
    if (filtered.length) {
      results.replaceChildren(el('div', { class: 'm-playlist-grid' }, ...filtered.map((p) => playlistCard(p))));
      return;
    }
    results.replaceChildren(
      el(
        'div',
        { class: 'm-state' },
        el('span', { class: 'm-state-icon' }, icon('search', 28)),
        el('h3', {}, 'No playlist matches'),
        el('button', {
          class: 'btn btn-primary',
          onclick: () => { setScope('songs'); void maybeSearchSongs({ fresh: true }); },
        }, `Search songs for “${search.trim()}”`),
      ),
    );
    return;
  }

  if (count) {
    count.textContent = searching
      ? 'Searching…'
      : songResults.length
        ? `${songResults.length} of ${songTotal} songs`
        : '';
  }

  if (searching && !songResults.length) {
    results.replaceChildren(
      el('div', { class: 'm-state' }, el('span', { class: 'm-spinner' }), el('p', {}, 'Searching Spotify…')),
    );
    return;
  }

  if (!songResults.length) {
    const typed = search.trim();
    results.replaceChildren(
      el(
        'div',
        { class: 'm-state' },
        el('span', { class: 'm-state-icon' }, icon('search', 28)),
        el('h3', {}, typed ? `Nothing for “${typed}”` : 'Search Spotify'),
        el('p', {}, typed ? 'Try another title or artist.' : 'Results appear as you type.'),
      ),
    );
    return;
  }

  const children: Node[] = [trackList(songResults, 'loose')];
  if (songResults.length < songTotal) {
    children.push(
      el(
        'div',
        { class: 'm-inline-actions' },
        el('button', {
          class: 'btn',
          disabled: searching,
          onclick: (e) => {
            (e.currentTarget as HTMLButtonElement).disabled = true;
            void maybeSearchSongs({ append: true });
          },
        }, searching ? 'Loading…' : 'Load more'),
      ),
    );
  }
  results.replaceChildren(...children);
}

function playlistCard(playlist: Playlist): HTMLElement {
  const count = playlistSongCount(playlist);
  const meta = count != null
    ? `${count} songs`
    : playlist.owner?.display_name
      ? `By ${playlist.owner.display_name}`
      : 'Playlist';
  return el(
    'button',
    {
      class: 'm-playlist-card',
      onclick: () => void goTracks(playlist.id),
    },
    artwork(playlist.images, 'm-playlist-art', `Artwork for ${playlist.name}`),
    el(
      'span',
      { class: 'm-playlist-body' },
      el('strong', { title: playlist.name }, playlist.name),
      el('span', { class: 'm-playlist-meta' }, meta),
    ),
  );
}

async function maybeSearchSongs(opts?: { fresh?: boolean; append?: boolean }): Promise<void> {
  const input = document.getElementById('library-search') as HTMLInputElement | null;
  if (!input || scope !== 'songs') return;
  const query = input.value.trim();
  if (!query) {
    searchSeq++;
    songResults = [];
    songTotal = 0;
    searching = false;
    lastQuery = '';
    refreshLibraryLists();
    return;
  }
  const append = Boolean(opts?.append);
  if (!append && !opts?.fresh && query === lastQuery && songResults.length) return;
  lastQuery = query;
  const seq = ++searchSeq;
  if (!append) {
    songResults = [];
    songTotal = 0;
  }
  searching = true;
  refreshLibraryLists();
  try {
    const result = await searchTracks(query, append ? songResults.length : 0);
    if (seq !== searchSeq) return;
    const current = (document.getElementById('library-search') as HTMLInputElement | null)?.value.trim() ?? '';
    if (scope !== 'songs' || current !== query) {
      searching = false;
      return;
    }
    songResults = append ? [...songResults, ...result.tracks] : result.tracks;
    songTotal = result.total;
    searching = false;
    refreshLibraryLists();
  } catch (err) {
    if (seq !== searchSeq) return;
    if (handleSessionError(err)) return;
    searching = false;
    lastQuery = '';
    refreshLibraryLists();
    toast(err instanceof Error ? err.message : 'Song search failed.', 'error');
  }
}

/* ------------------------------------------------------------
   Spotify playlist tracks
   ------------------------------------------------------------ */

async function goTracks(playlistId: string): Promise<void> {
  leaveRoomIfActive();
  const seq = ++tracksSeq;
  renderTracksScreen(null, []);
  try {
    const detail = await getPlaylistDetail(playlistId);
    if (seq !== tracksSeq) return;
    store.playlist = detail;
    try {
      const tracks = await getPlaylistTracks(playlistId);
      if (seq !== tracksSeq) return;
      store.playlistTracks = tracks;
      const count = playlistSongCount(detail);
      renderTracksScreen(detail, tracks, { locked: tracks.length === 0 && count !== 0 });
    } catch (err) {
      if (seq !== tracksSeq) return;
      if (!(err instanceof PlaylistLockedError)) throw err;
      store.playlistTracks = [];
      renderTracksScreen(detail, [], { locked: true });
    }
  } catch (err) {
    if (seq !== tracksSeq) return;
    if (handleSessionError(err)) return;
    toast(err instanceof Error ? err.message : 'Could not load that playlist.', 'error');
    await goLibrary();
  }
}

function renderTracksScreen(
  detail: PlaylistDetail | null,
  tracks: Track[],
  opts?: { locked?: boolean },
): void {
  const locked = Boolean(opts?.locked);
  const count = detail ? playlistSongCount(detail) : null;
  const meta = detail
    ? count != null
      ? `${count} songs`
      : detail.owner?.display_name
        ? `By ${detail.owner.display_name}`
        : 'Playlist'
    : '';
  document.title = detail ? `${detail.name} — Solo` : 'Playlist — Solo';
  const heroInner = el(
    'div',
    { class: 'container m-page-head m-track-head' },
    el(
      'a',
      { class: 'm-back', href: '#', onclick: (e) => { e.preventDefault(); void goLibrary(); } },
      icon('arrowLeft', 16),
      el('span', {}, 'Playlists'),
    ),
    detail
      ? el(
          'div',
          { class: 'm-playlist-hero' },
          artwork(detail.images, 'm-playlist-big', `Artwork for ${detail.name}`),
          el(
            'div',
            { class: 'm-playlist-hero-text' },
            el('span', { class: 'm-kicker' }, meta),
            el('h2', {}, detail.name),
            locked
              ? null
              : el(
                  'button',
                  {
                    class: 'btn btn-primary',
                    onclick: () => startPlaylistRoom(detail),
                  },
                  icon('play', 16),
                  el('span', {}, 'Sing from the start'),
                ),
          ),
        )
      : el('div', { class: 'm-state' }, el('span', { class: 'm-spinner' })),
  );
  const hero = el('section', { class: 'm-track-hero' }, heroInner);

  let body: HTMLElement | null = null;
  if (detail) {
    if (locked) {
      body = el(
        'div',
        { class: 'm-state' },
        el('span', { class: 'm-state-icon' }, icon('music', 28)),
        el('h3', {}, 'Spotify hides these songs'),
        el('p', {}, 'Followed playlists can still be played from the start — Solo picks up each song as it plays.'),
        el(
          'button',
          {
            class: 'btn btn-primary',
            onclick: () => startPlaylistRoom(detail),
          },
          icon('play', 16),
          el('span', {}, 'Sing from the start'),
        ),
      );
    } else if (tracks.length) {
      body = trackList(tracks, 'playlist');
    } else {
      body = el(
        'div',
        { class: 'm-state' },
        el('span', { class: 'm-state-icon' }, icon('music', 28)),
        el('h3', {}, 'No playable songs'),
        el('p', {}, 'Podcast episodes and local files cannot play through the web player.'),
      );
    }
  }

  const content = el(
    'main',
    { class: 'page m-page' },
    hero,
    el('section', { class: 'container m-body' }, premiumBanner(), body),
  );
  shell(content, { active: 'spotify' });

  if (detail) void applyHeaderTint(hero, detail.images);
}

/** Start a playlist at its first song without knowing its track list up front. */
function startPlaylistRoom(detail: PlaylistDetail): void {
  if (store.me?.product && store.me.product !== 'premium') {
    toast('Spotify Premium is required for in-browser playback. YouTube mode is free.', 'error');
    return;
  }
  prewarmPlayer();
  store.player?.activate();
  renderRoom(
    {
      source: 'spotify',
      kind: 'playlist',
      playlistUri: detail.uri,
      playlistName: detail.name,
    },
    () => void goLibrary(),
  );
}

/** Soft gradient header tinted with the playlist artwork. */
async function applyHeaderTint(hero: HTMLElement, images: { url: string }[] | undefined): Promise<void> {
  const tint = await dominantTint(images?.[0]?.url);
  if (!tint || !hero.isConnected) return;
  hero.style.background = `linear-gradient(180deg, rgb(${tint.r}, ${tint.g}, ${tint.b}) 0%, rgba(18, 18, 18, 0.35) 72%, #121212 100%)`;
}

function premiumBanner(): HTMLElement | null {
  const product = store.me?.product;
  if (!product || product === 'premium') return null;
  return el(
    'div',
    { class: 'banner banner-warn' },
    el('span', {}, 'Spotify Premium is required for playback. Browsing still works.'),
  );
}

function trackList(tracks: Track[], kind: 'playlist' | 'loose'): HTMLElement {
  return el(
    'div',
    { class: 'track-list' },
    ...tracks.map((track, index) =>
      el(
        'div',
        { class: 'track-row' },
        el('span', { class: 'track-idx' }, kind === 'playlist' ? String(index + 1) : ''),
        artwork(track.album?.images, 'track-thumb', `Artwork for ${track.name}`, '—'),
        el(
          'div',
          { class: 'track-main' },
          el('div', { class: 'track-name' }, track.name),
          el('div', { class: 'track-artists' }, track.artists.map((a) => a.name).join(', ')),
        ),
        el('span', { class: 'track-duration' }, formatMs(track.duration_ms)),
        el(
          'button',
          {
            class: 'btn btn-small btn-neutral',
            onclick: (e) =>
              void startDuet(track, kind === 'playlist', e.currentTarget as HTMLButtonElement, kind === 'loose' ? tracks : undefined),
          },
          icon('mic', 15),
          el('span', {}, 'Sing'),
        ),
      ),
    ),
  );
}

/* ------------------------------------------------------------
   Starting a Spotify duet
   ------------------------------------------------------------ */

async function startDuet(
  track: Track,
  fromPlaylist: boolean,
  button: HTMLButtonElement,
  allTracks?: Track[],
): Promise<void> {
  if (store.me?.product && store.me.product !== 'premium') {
    toast('Spotify Premium is required for in-browser playback. YouTube mode is free.', 'error');
    return;
  }
  prewarmPlayer();
  store.player?.activate();
  button.disabled = true;
  button.textContent = 'Preparing…';
  const context: RoomContext = fromPlaylist
    ? {
        source: 'spotify',
        kind: 'playlist',
        playlistUri: store.playlist?.uri,
        playlistName: store.playlist?.name,
        startTrackUri: track.uri ?? undefined,
        initialTrack: track,
      }
    : {
        source: 'spotify',
        kind: 'loose',
        looseUris: [
          track.uri ?? '',
          ...(allTracks ?? [])
            .filter((t) => t.uri && t.uri !== track.uri)
            .map((t) => t.uri ?? '')
            .slice(0, 49),
        ].filter(Boolean),
        initialTrack: track,
      };
  renderRoom(context, () => void goLibrary());
}

/* ------------------------------------------------------------
   Guides — index, articles, and the setup modal
   ------------------------------------------------------------ */

interface GuideStep {
  icon: IconName;
  title: string;
  body: string;
  code?: string;
  link?: { label: string; href: string };
}

interface Guide {
  slug: GuideSlug;
  icon: IconName;
  kicker: string;
  title: string;
  lede: string;
  steps: GuideStep[];
  notes: string[];
  cta: { label: string; action: () => void };
}

const GUIDES: Record<GuideSlug, Guide> = {
  youtube: {
    slug: 'youtube',
    icon: 'youtube',
    kicker: 'Free mode',
    title: 'Sing with YouTube',
    lede: 'YouTube has nearly every song. Solo searches it with your own Google key and plays the official YouTube player inside the room.',
    steps: [
      {
        icon: 'book',
        title: 'Open Google Cloud',
        body: 'Go to Google Cloud Console and create a project — or pick one you already use.',
        link: { label: 'console.cloud.google.com', href: 'https://console.cloud.google.com/' },
      },
      {
        icon: 'youtube',
        title: 'Enable YouTube Data API v3',
        body: 'Open “APIs & Services” → “Library”, search for “YouTube Data API v3”, and press Enable.',
        link: {
          label: 'Open the API library',
          href: 'https://console.cloud.google.com/apis/library/youtube.googleapis.com',
        },
      },
      {
        icon: 'key',
        title: 'Create an API key',
        body: 'Open “Credentials” → “Create credentials” → “API key”. Copy the key that starts with AIza.',
        link: {
          label: 'Open credentials',
          href: 'https://console.cloud.google.com/apis/credentials',
        },
      },
      {
        icon: 'music',
        title: 'Restrict the key',
        body: 'Under “Application restrictions”, choose Websites and add this site plus http://localhost:5173 if you develop locally. Under “API restrictions”, allow YouTube Data API v3.',
      },
      {
        icon: 'check',
        title: 'Paste it into Solo',
        body: 'Open YouTube in Solo and paste the key. It is stored in this browser only and sent straight to Google — never to a Solo server.',
      },
    ],
    notes: [
      'Every Google project gets 10,000 free quota units per day. A search costs 100 units; loading trending costs 1.',
      '“API not enabled” usually clears a minute after you press Enable. Reload the page and try again.',
      'Some videos cannot be embedded. Solo detects this and skips to the next song automatically.',
      'An unrestricted key works, but website + API restrictions stop someone else using it if it leaks.',
    ],
    cta: { label: 'Open YouTube', action: () => goYouTube() },
  },
  spotify: {
    slug: 'spotify',
    icon: 'spotify',
    kicker: 'Premium mode',
    title: 'Sing with Spotify',
    lede: 'Solo uses your own Spotify app. You never share a password or a client secret — only the public Client ID.',
    steps: [
      {
        icon: 'spotify',
        title: 'Open the developer dashboard',
        body: 'Sign in at developer.spotify.com/dashboard. A free account can create an app; playback needs Spotify Premium.',
        link: { label: 'developer.spotify.com/dashboard', href: 'https://developer.spotify.com/dashboard' },
      },
      {
        icon: 'music',
        title: 'Create an app',
        body: 'Press “Create app”, name it Solo, and add the exact Redirect URI below. A mismatch blocks sign-in.',
        code: redirectUri(),
      },
      {
        icon: 'user',
        title: 'Add your Spotify account',
        body: 'In the app, open “User Management” and add the email of every Spotify account that will sing. Development Mode allows up to 5 users.',
      },
      {
        icon: 'key',
        title: 'Copy the Client ID',
        body: 'Open the app → Settings and copy the Client ID (32 hexadecimal characters). Never copy the Client secret into Solo — it is not used.',
      },
      {
        icon: 'check',
        title: 'Paste and connect',
        body: 'Paste the Client ID into Solo and sign in. Your playlists and search appear once Spotify approves the connection.',
      },
    ],
    notes: [
      'A redirect mismatch shows “INVALID_CLIENT” or “redirect_uri mismatch”. Copy the URI above character for character.',
      'A 403 usually means the account is missing from User Management, or the account has no Premium.',
      'The Client ID is public by design. The Client secret is not — keep it out of Solo, screenshots, and source code.',
      'Development Mode apps need every singer added to the allowlist. Publish your app only if you want other Spotify accounts to use it.',
    ],
    cta: { label: 'Connect Spotify', action: () => renderConnectScreen() },
  },
  recording: {
    slug: 'recording',
    icon: 'record',
    kicker: 'Studio',
    title: 'Save a take',
    lede: 'Studio records your microphone and the song into one file on your device. Nothing is uploaded anywhere.',
    steps: [
      {
        icon: 'screen',
        title: 'Use desktop Chrome or Edge',
        body: 'Tab-audio capture is a desktop browser feature. Mobile browsers do not share the sound of a tab.',
      },
      {
        icon: 'record',
        title: 'Start a take',
        body: 'Open Studio in the room and press Record. When the picker appears, choose “This tab”.',
      },
      {
        icon: 'volume',
        title: 'Switch on “Share tab audio”',
        body: 'This is the switch that puts the song into the recording. Without it the take contains your voice only.',
      },
      {
        icon: 'download',
        title: 'Sing, stop, save',
        body: 'Press Stop when the take ends. The file downloads automatically and stays available in Studio until you leave the room.',
      },
    ],
    notes: [
      'Headphones keep the microphone from re-recording the song and give Auto mode a cleaner signal.',
      'YouTube and Spotify both play through protected embedded players, so tab capture is the only way to record the song.',
      'Leaving the room stops an active take and saves what has been recorded so far.',
    ],
    cta: { label: 'Start singing', action: () => goHome() },
  },
};

const SHARED_YOUTUBE_GUIDE: Guide = {
  slug: 'youtube',
  icon: 'youtube',
  kicker: 'Free mode',
  title: 'Sing with YouTube',
  lede: 'YouTube is already set up. Search any song or start from trending — no key, no account.',
  steps: [
    {
      icon: 'search',
      title: 'Pick a song',
      body: 'Open YouTube and search by song, artist or video. The trending shelf is the fastest start.',
    },
    {
      icon: 'play',
      title: 'Sing',
      body: 'Pick a video to enter the room. Solo plays the official YouTube player and follows your voice.',
    },
    {
      icon: 'record',
      title: 'Record a take',
      body: 'On desktop Chrome or Edge, open Studio and press Record. Choose “This tab” and share tab audio.',
    },
  ],
  notes: [
    'Search is shared by everyone using this copy of Solo. The free Google quota allows roughly 100 searches a day; trending costs much less.',
    'Some videos cannot be embedded. Solo detects this and moves to the next song automatically.',
    'YouTube and Spotify both play through protected players, so Studio records tab audio.',
  ],
  cta: { label: 'Open YouTube', action: () => goYouTube() },
};

const SHARED_SPOTIFY_GUIDE: Guide = {
  slug: 'spotify',
  icon: 'spotify',
  kicker: 'Premium mode',
  title: 'Sing with Spotify',
  lede: 'Connect your Spotify account and Solo brings your playlists and playback into the room.',
  steps: [
    {
      icon: 'spotify',
      title: 'Premium is required',
      body: 'Playback runs through Spotify’s player. A free account can sign in, but Spotify will not stream the song in Solo.',
    },
    {
      icon: 'user',
      title: 'Connect your account',
      body: 'Press Connect Spotify and approve access on Spotify’s page. Solo never sees your password.',
    },
    {
      icon: 'music',
      title: 'Pick a playlist or song',
      body: 'Your playlists and search appear in the library. Open any track to start the room.',
    },
  ],
  notes: [
    'Your playlists, queue and listening history stay in your Spotify account.',
    'Solo stores only your Spotify access token in this browser. Log out any time to remove it.',
    'No Premium? YouTube mode is free and needs no account.',
  ],
  cta: { label: 'Connect Spotify', action: () => renderConnectScreen() },
};

function guideFor(slug: GuideSlug): Guide | null {
  if (slug === 'youtube') {
    if (hasSharedYouTube()) return SHARED_YOUTUBE_GUIDE;
    return allowPersonalSources() ? GUIDES.youtube : null;
  }
  if (slug === 'spotify') {
    if (hasDeploymentClientId()) return SHARED_SPOTIFY_GUIDE;
    return allowsPersonalSpotify() ? GUIDES.spotify : null;
  }
  return GUIDES.recording;
}

function isGuideSlug(value: string | undefined): value is GuideSlug {
  return value === 'youtube' || value === 'spotify' || value === 'recording';
}

export function goGuides(slug?: GuideSlug): void {
  leaveRoomIfActive();
  const hash = slug ? `#/guides/${slug}` : '#/guides';
  if (location.hash === hash) {
    handleGuideRoute();
    return;
  }
  location.hash = hash;
}

export function handleGuideRoute(): boolean {
  if (!location.hash.startsWith('#/guides')) return false;
  leaveRoomIfActive();
  const raw = location.hash.split('/')[2];
  if (isGuideSlug(raw)) renderGuidePage(raw);
  else renderGuidesIndex();
  return true;
}

function renderGuidesIndex(): void {
  document.title = 'Setup guides — Solo';
  const order: GuideSlug[] = ['youtube', 'spotify', 'recording'];
  const guides = order
    .map((slug) => guideFor(slug))
    .filter((guide): guide is Guide => guide !== null);
  const content = el(
    'main',
    { class: 'page m-page' },
    el(
      'section',
      { class: 'container m-page-head' },
      el(
        'a',
        { class: 'm-back', href: '#', onclick: (e) => { e.preventDefault(); goHome(); } },
        icon('arrowLeft', 16),
        el('span', {}, 'Home'),
      ),
      el(
        'div',
        { class: 'm-title-row' },
        el('span', { class: 'm-title-icon', 'data-source': 'guide' }, icon('book', 30)),
        el(
          'div',
          { class: 'm-title-text' },
          el('span', { class: 'm-kicker' }, 'Read'),
          el('h2', {}, 'Setup guides'),
        ),
      ),
      el('p', { class: 'm-page-sub' }, 'Everything the short screens leave out.'),
    ),
    el(
      'section',
      { class: 'container m-body' },
      el(
        'div',
        { class: 'm-guide-grid' },
        ...guides.map((guide) =>
          el(
            'button',
            {
              class: 'm-guide-card',
              'data-source': guide.slug,
              onclick: () => goGuides(guide.slug),
            },
            el('span', { class: 'm-guide-card-icon' }, icon(guide.icon, 32)),
            el('span', { class: 'm-guide-card-kicker' }, guide.kicker),
            el('strong', {}, guide.title),
            el('span', { class: 'm-guide-card-meta' }, `${guide.steps.length} steps`),
            el('span', { class: 'm-guide-card-arrow' }, icon('arrowRight', 18)),
          ),
        ),
      ),
    ),
  );
  shell(content, { active: 'guides' });
  window.scrollTo(0, 0);
}

function renderGuidePage(slug: GuideSlug): void {
  const guide = guideFor(slug);
  if (!guide) {
    renderGuidesIndex();
    return;
  }
  document.title = `${guide.title} — Solo`;
  const content = el(
    'main',
    { class: 'page m-page m-article' },
    el(
      'article',
      { class: 'container m-article-inner' },
      el(
        'a',
        { class: 'm-back', href: '#/guides', onclick: (e) => { e.preventDefault(); goGuides(); } },
        icon('arrowLeft', 16),
        el('span', {}, 'All guides'),
      ),
      el(
        'header',
        { class: 'm-article-head', 'data-source': slug },
        el('span', { class: 'm-article-icon' }, icon(guide.icon, 36)),
        el('span', { class: 'm-kicker' }, guide.kicker),
        el('h1', {}, guide.title),
        el('p', { class: 'm-article-lede' }, guide.lede),
      ),
      el(
        'ol',
        { class: 'm-guide-steps' },
        ...guide.steps.map((step, index) =>
          el(
            'li',
            {},
            el('span', { class: 'm-guide-step-k' }, String(index + 1).padStart(2, '0')),
            el(
              'div',
              { class: 'm-guide-step-body' },
              el('div', { class: 'm-guide-step-title' }, icon(step.icon, 18), el('h2', {}, step.title)),
              el('p', {}, step.body),
              step.code ? el('code', {}, step.code) : null,
              step.link
                ? el(
                    'a',
                    {
                      class: 'm-guide-step-link',
                      href: step.link.href,
                      target: '_blank',
                      rel: 'noopener noreferrer',
                    },
                    el('span', {}, step.link.label),
                    icon('externalLink', 14),
                  )
                : null,
            ),
          ),
        ),
      ),
      el(
        'aside',
        { class: 'm-guide-notes' },
        el('h2', {}, 'Good to know'),
        el(
          'ul',
          {},
          ...guide.notes.map((note) => el('li', {}, note)),
        ),
      ),
      el(
        'div',
        { class: 'm-article-cta' },
        el('button', { class: 'btn btn-primary', onclick: guide.cta.action }, guide.cta.label),
        el(
          'a',
          { class: 'btn', href: '#/guides', onclick: (e) => { e.preventDefault(); goGuides(); } },
          'More guides',
        ),
      ),
    ),
  );
  shell(content, { active: 'guides' });
  window.scrollTo(0, 0);
}

function openGuideModal(slug: 'youtube' | 'spotify'): void {
  const guide = guideFor(slug);
  if (!guide) return;
  let close = (): void => {};

  const overlay = el('div', {
    class: 'm-modal',
    role: 'dialog',
    'aria-modal': 'true',
    'aria-label': guide.title,
  });
  const closeBtn = el(
    'button',
    {
      class: 'icon-btn',
      'aria-label': 'Close guide',
      title: 'Close (Esc)',
      onclick: () => close(),
    },
    icon('close', 18),
  ) as HTMLButtonElement;

  const card = el(
    'div',
    { class: 'm-modal-card', 'data-source': slug },
    el(
      'div',
      { class: 'm-modal-head' },
      el(
        'div',
        { class: 'm-modal-title' },
        el('span', { class: 'm-modal-icon' }, icon(guide.icon, 26)),
        el(
          'div',
          {},
          el('span', { class: 'm-kicker' }, guide.kicker),
          el('h2', {}, guide.title),
        ),
      ),
      closeBtn,
    ),
    el(
      'ol',
      { class: 'm-modal-steps' },
      ...guide.steps.slice(0, 4).map((step, index) =>
        el(
          'li',
          {},
          el('span', { class: 'm-modal-k' }, String(index + 1)),
          el(
            'div',
            {},
            el('strong', {}, step.title),
            el('p', {}, step.body),
            step.code ? el('code', {}, step.code) : null,
          ),
        ),
      ),
    ),
    el(
      'div',
      { class: 'm-modal-actions' },
      el(
        'a',
        {
          class: 'btn btn-primary',
          href: `#/guides/${slug}`,
          onclick: () => close(),
        },
        icon('book', 16),
        el('span', {}, 'Read the full guide'),
      ),
      el('button', { class: 'btn', onclick: () => close() }, 'Close'),
    ),
  );
  overlay.append(card);

  const onKey = (e: KeyboardEvent): void => {
    if (e.key === 'Escape') {
      e.preventDefault();
      close();
    }
  };

  close = (): void => {
    document.removeEventListener('keydown', onKey);
    overlay.remove();
    closeBtn.focus();
  };

  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) close();
  });
  document.addEventListener('keydown', onKey);
  document.body.append(overlay);
  requestAnimationFrame(() => closeBtn.focus());
}

/* ------------------------------------------------------------
   Shared
   ------------------------------------------------------------ */

export function leaveRoomIfActive(): void {
  if (store.roomActive) closeRoom();
  stopTogetherPage();
}
