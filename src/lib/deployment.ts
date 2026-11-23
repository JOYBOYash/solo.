// Deployment policy for source credentials.
//
// A public deployment supplies shared YouTube and Spotify credentials, so
// visitors never see an API-key form. Development builds and self-hosted copies
// can opt into the bring-your-own-key flow with VITE_ALLOW_PERSONAL_KEYS=1.

export function allowPersonalSources(): boolean {
  // Fail closed: a build that forgets to define the flag is treated as a
  // public deployment, so visitors are never shown credential forms by
  // accident. Vite defines this explicitly for both development and
  // production builds.
  return typeof __SOLO_ALLOW_PERSONAL_KEYS__ === 'boolean' ? __SOLO_ALLOW_PERSONAL_KEYS__ : false;
}

export function isPublicDeployment(): boolean {
  return !allowPersonalSources();
}
