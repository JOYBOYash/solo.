// Synced YouTube playback for a Listen Together room.
//
// The server owns the clock and the queue. This player only follows the
// latest room snapshot: it loads the current video, seeks when it drifts more
// than a couple of seconds, and asks the room for a fresh snapshot as soon as
// the video ends. No audio ever leaves YouTube's iframe.

import type { TogetherEntry, TogetherPlaybackState } from './together';
import { youtubeVideoId } from './security';
import { loadIframeApi, type YTPlayer } from './youtube-player';

const STATE = { ENDED: 0, PLAYING: 1, PAUSED: 2, BUFFERING: 3 };

export interface TogetherPlayerStatus {
  ready: boolean;
  playing: boolean;
  needsGesture: boolean;
  error: string;
}

interface Desired {
  entry: TogetherEntry | null;
  state: TogetherPlaybackState;
  positionMs: number;
  at: number;
}

export class TogetherPlayer {
  onStatus: ((status: TogetherPlayerStatus) => void) | null = null;
  onEnded: (() => void) | null = null;

  private readonly host: HTMLElement;
  private mount: HTMLElement | null = null;
  private player: YTPlayer | null = null;
  private ready = false;
  private connecting = false;
  private disposed = false;
  private currentId = '';
  private desired: Desired = { entry: null, state: 'idle', positionMs: 0, at: 0 };
  private needsGesture = false;
  private error = '';
  private volume = 100;
  private gestureTimer = 0;
  private lastErrorAt = 0;

  constructor(host: HTMLElement) {
    this.host = host;
  }

  /** Follow a new room snapshot. Safe to call on every poll. */
  sync(entry: TogetherEntry | null, state: TogetherPlaybackState, positionMs: number): void {
    if (this.disposed) return;
    this.desired = { entry, state, positionMs, at: performance.now() };
    const id = youtubeVideoId(entry?.videoId);
    if (!entry || !id) {
      this.player?.pauseVideo();
      this.emit();
      return;
    }
    if (!this.player && !this.connecting) {
      void this.create(id);
      return;
    }
    if (this.ready) this.apply();
  }

  /** Called from a real tap so the browser permits audio. */
  async userResume(): Promise<void> {
    if (!this.player) {
      const id = youtubeVideoId(this.desired.entry?.videoId);
      if (id && !this.connecting) await this.create(id);
    }
    this.needsGesture = false;
    this.player?.playVideo();
    this.emit();
  }

  setVolume(percent: number): void {
    this.volume = Math.max(0, Math.min(100, Math.round(percent)));
    this.player?.setVolume(this.volume);
  }

  destroy(): void {
    this.disposed = true;
    window.clearTimeout(this.gestureTimer);
    try {
      this.player?.destroy();
    } catch {
      /* already gone */
    }
    this.player = null;
    this.ready = false;
    this.mount?.remove();
    this.mount = null;
  }

  private async create(videoId: string): Promise<void> {
    this.connecting = true;
    try {
      const YT = await loadIframeApi();
      if (this.disposed) return;
      this.mount = document.createElement('div');
      this.mount.className = 'together-player-mount';
      this.host.replaceChildren(this.mount);
      const position = Math.max(0, this.desired.positionMs / 1000);
      const autoplay = this.desired.state === 'playing' ? 1 : 0;
      this.player = new YT.Player(this.mount, {
        videoId,
        width: '100%',
        height: '100%',
        playerVars: {
          autoplay,
          controls: 0,
          disablekb: 1,
          fs: 0,
          playsinline: 1,
          rel: 0,
          modestbranding: 1,
          origin: window.location.origin,
          start: Math.floor(position),
        },
        events: {
          onReady: () => {
            if (this.disposed) {
              this.player?.destroy();
              this.player = null;
              return;
            }
            this.ready = true;
            this.currentId = videoId;
            this.player?.setVolume(this.volume);
            this.apply();
          },
          onStateChange: (event) => {
            if (event.data === STATE.ENDED) {
              this.onEnded?.();
              return;
            }
            this.emit();
          },
          onError: (event) => this.handleError(event.data),
        },
      });
    } catch (error) {
      this.error = error instanceof Error ? error.message : 'The YouTube player could not start.';
      this.emit();
    } finally {
      this.connecting = false;
    }
  }

  private expectedPosition(): number {
    const desired = this.desired;
    if (desired.state !== 'playing') return desired.positionMs;
    return desired.positionMs + Math.max(0, performance.now() - desired.at);
  }

  private apply(): void {
    const player = this.player;
    const entry = this.desired.entry;
    if (!player || !entry) return;
    const id = youtubeVideoId(entry.videoId);
    if (!id) return;

    if (this.currentId !== id) {
      this.currentId = id;
      this.error = '';
      const startSeconds = Math.max(0, this.desired.positionMs / 1000);
      if (this.desired.state === 'playing') {
        player.loadVideoById({ videoId: id, startSeconds });
      } else {
        player.cueVideoById({ videoId: id, startSeconds });
      }
    }

    const expected = this.expectedPosition();
    const actual = Math.max(0, player.getCurrentTime() * 1000);
    if (Math.abs(actual - expected) > 2200) {
      player.seekTo(Math.max(0, expected) / 1000, true);
    }

    if (this.desired.state === 'playing') {
      const playerState = player.getPlayerState();
      if (playerState !== STATE.PLAYING && playerState !== STATE.BUFFERING) {
        player.playVideo();
        this.watchForBlockedAutoplay();
      } else {
        this.needsGesture = false;
      }
    } else {
      player.pauseVideo();
    }
    this.emit();
  }

  private watchForBlockedAutoplay(): void {
    window.clearTimeout(this.gestureTimer);
    this.gestureTimer = window.setTimeout(() => {
      if (this.disposed || this.desired.state !== 'playing') return;
      if (!this.player) return;
      const state = this.player.getPlayerState();
      if (state !== STATE.PLAYING && state !== STATE.BUFFERING) {
        this.needsGesture = true;
        this.emit();
      }
    }, 2200);
  }

  private handleError(code: number): void {
    const now = performance.now();
    if (now - this.lastErrorAt < 1200) return;
    this.lastErrorAt = now;
    this.error =
      code === 101 || code === 150
        ? 'The owner does not allow this video to be embedded. Ask the host to skip it.'
        : code === 100
          ? 'That video is private or unavailable. Ask the host to skip it.'
          : code === 2
            ? 'YouTube did not recognise that video. Ask the host to skip it.'
            : 'The YouTube player reported an error.';
    this.emit();
  }

  private emit(): void {
    const state = this.player?.getPlayerState();
    this.onStatus?.({
      ready: this.ready,
      playing: state === STATE.PLAYING || state === STATE.BUFFERING,
      needsGesture: this.needsGesture,
      error: this.error,
    });
  }
}
