// PWA plumbing: service worker registration and the install prompt.
// The app itself never requires installation; this only adds the browser's
// native "Install" flow and an offline shell.
//
// Install controls are only offered when installation is genuinely possible:
// Chromium exposes beforeinstallprompt, iOS/macOS Safari has a manual
// Add-to-Home-Screen / Add-to-Dock route, and an installed app must never ask
// the visitor to install it again.

import { toast } from '../dom';

interface BeforeInstallPromptEvent extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform: string }>;
}

const INSTALLED_KEY = 'solo.installed';

let deferredPrompt: BeforeInstallPromptEvent | null = null;
const listeners = new Set<() => void>();

function readInstalledMarker(): boolean {
  try {
    return localStorage.getItem(INSTALLED_KEY) === '1';
  } catch {
    return false;
  }
}

function setInstalledMarker(installedNow: boolean): void {
  try {
    if (installedNow) localStorage.setItem(INSTALLED_KEY, '1');
    else localStorage.removeItem(INSTALLED_KEY);
  } catch {
    /* storage disabled; display-mode detection still works */
  }
}

function isDisplayModeStandalone(): boolean {
  for (const mode of ['standalone', 'fullscreen', 'minimal-ui', 'window-controls-overlay']) {
    try {
      if (window.matchMedia(`(display-mode: ${mode})`).matches) return true;
    } catch {
      /* unsupported display mode */
    }
  }
  return false;
}

function isIosDevice(): boolean {
  return (
    /iphone|ipad|ipod/i.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
  );
}

/** Safari is the only iOS browser that can install a web app to the home screen. */
function isIosSafari(): boolean {
  if (!isIosDevice()) return false;
  return (
    /safari/i.test(navigator.userAgent) &&
    !/crios|fxios|edgios|opios|duckduckgo/i.test(navigator.userAgent)
  );
}

/** macOS Safari 17+ can add a web app to the Dock. */
function isDesktopSafari(): boolean {
  if (isIosDevice()) return false;
  return (
    /macintosh/i.test(navigator.userAgent) &&
    /safari/i.test(navigator.userAgent) &&
    !/chrome|chromium|crios|edg|firefox|fxios/i.test(navigator.userAgent)
  );
}

function detectInstalled(): boolean {
  const iosStandalone = (navigator as Navigator & { standalone?: boolean }).standalone;
  return (
    isDisplayModeStandalone() ||
    iosStandalone === true ||
    document.referrer.startsWith('android-app://') ||
    readInstalledMarker()
  );
}

/** True when this window is running as an installed app (or was installed here). */
export function isInstalled(): boolean {
  return detectInstalled();
}

/**
 * True only while an install route is genuinely available. Chromium offers the
 * native prompt; iOS/macOS Safari can install manually. Once installed, or in
 * a browser without an install route, this stays false.
 */
export function canOfferInstall(): boolean {
  if (isInstalled()) return false;
  return Boolean(deferredPrompt) || isIosSafari() || isDesktopSafari();
}

/** Subscribe to install-state changes. Returns an unsubscribe function. */
export function onInstallStateChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function emit(): void {
  for (const listener of listeners) {
    try {
      listener();
    } catch {
      /* a failed UI sync must not break the app */
    }
  }
}

function markInstalled(): void {
  setInstalledMarker(true);
  deferredPrompt = null;
  emit();
}

export function initPwa(): void {
  if (detectInstalled()) setInstalledMarker(true);

  window.addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault();
    // A prompt means the browser considers the app installable, so any stale
    // "installed" marker is wrong (for example after an uninstall).
    setInstalledMarker(false);
    deferredPrompt = event as BeforeInstallPromptEvent;
    emit();
  });

  window.addEventListener('appinstalled', () => {
    markInstalled();
    toast('Solo is installed. Open it from your home screen or app list.');
  });

  // A window can move between display modes (install, browser tab, standalone)
  // without a reload. Keep the install controls honest.
  for (const mode of ['standalone', 'fullscreen', 'minimal-ui', 'window-controls-overlay']) {
    try {
      const query = window.matchMedia(`(display-mode: ${mode})`);
      query.addEventListener('change', () => {
        if (isDisplayModeStandalone()) markInstalled();
        else emit();
      });
    } catch {
      /* unsupported display mode */
    }
  }

  // Returning from the back/forward cache should re-check the environment.
  window.addEventListener('pageshow', () => {
    if (detectInstalled()) setInstalledMarker(true);
    emit();
  });

  if (!('serviceWorker' in navigator) || !import.meta.env.PROD) return;
  window.addEventListener('load', () => {
    navigator.serviceWorker
      .register(`${import.meta.env.BASE_URL}sw.js`, {
        scope: import.meta.env.BASE_URL,
        // Security fixes and shell updates must never be held back by a stale
        // HTTP-cached service worker script.
        updateViaCache: 'none',
      })
      .catch(() => {
        // Offline support is optional; never block the app on it.
      });
  });
}

/** Trigger the native install prompt, or explain the browser-specific route. */
export async function installApp(): Promise<void> {
  if (isInstalled()) {
    toast('Solo is already installed.');
    return;
  }

  if (!deferredPrompt) {
    const ios = isIosDevice();
    toast(
      ios
        ? 'On iPhone or iPad: tap Share, then “Add to Home Screen”.'
        : 'Open your browser menu and choose “Install Solo” (or “Install app”).',
    );
    return;
  }

  const prompt = deferredPrompt;
  try {
    await prompt.prompt();
    const choice = await prompt.userChoice;
    if (choice.outcome === 'accepted') {
      toast('Installing Solo…');
    } else {
      toast('Install cancelled. You can try again from the browser menu.');
    }
  } catch {
    toast('The install prompt could not open. Use your browser menu instead.');
  } finally {
    // The event is single-use; the browser menu remains as the fallback.
    if (deferredPrompt === prompt) deferredPrompt = null;
    emit();
  }
}
