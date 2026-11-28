import './style.css';
import './minimal.css';
import { getClientId, consumeClientIdParam, hasDeploymentClientId } from './lib/config';
import { handleCallbackIfPresent, isLoggedIn, logout } from './lib/auth';
import { getMe } from './lib/api';
import { isPublicDeployment } from './lib/deployment';
import {
  renderConnectScreen,
  goLibrary,
  goHome,
  handleGuideRoute,
  handleTogetherRoute,
} from './ui';
import { store } from './store';
import { toast } from './dom';
import { initPwa } from './lib/pwa';

function reportConfiguration(): void {
  if (!isPublicDeployment()) return;
  if (!hasDeploymentClientId()) {
    console.warn(
      '[Solo] Spotify is unavailable: this build has no shared Client ID. ' +
        'Set VITE_SPOTIFY_CLIENT_ID and redeploy.',
    );
  }
}

function routeFromHash(): void {
  if (handleGuideRoute()) return;
  if (handleTogetherRoute()) return;
  if (!location.hash) {
    if (isLoggedIn() && getClientId()) void goLibrary();
    else goHome();
  }
}

async function boot(): Promise<void> {
  reportConfiguration();
  initPwa();
  // Shared-Client-ID deployments can pass ?client_id=… once; it is stored and
  // stripped from the URL so the OAuth round-trip stays clean.
  consumeClientIdParam();

  let authError: string | undefined;

  try {
    await handleCallbackIfPresent();
  } catch (err) {
    authError = err instanceof Error ? err.message : 'Sign-in failed.';
    logout();
    renderConnectScreen(authError);
    return;
  }

  // Install the router before the early returns below. A direct load of a
  // guide or Together page handles its own route, but those screens (and room
  // create/join) change the hash later and need the listener to re-render.
  window.addEventListener('hashchange', routeFromHash);
  window.addEventListener('popstate', routeFromHash);

  if (handleGuideRoute()) return;
  if (handleTogetherRoute()) return;

  if (!isLoggedIn() || !getClientId()) {
    goHome();
    return;
  }

  try {
    store.me = await getMe();
    void goLibrary();
  } catch (err) {
    // A dead session (e.g. revoked access) drops back to the Spotify connect
    // screen — with the free YouTube mode always one tap away.
    logout();
    renderConnectScreen(err instanceof Error ? err.message : undefined);
    toast(err instanceof Error ? err.message : 'Could not reach Spotify.', 'error');
  }
}

void boot();
