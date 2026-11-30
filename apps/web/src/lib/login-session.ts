/** A public generation changes on successful login. Legacy logins have no marker until their next login. */
export function loginGeneration() {
  try {
    return document.cookie.match(/(?:^|;\s*)moa_login_generation=([a-f0-9-]{36})(?:;|$)/)?.[1] ?? null;
  } catch { return null; }
}

let ending: Promise<void> | undefined;
let epoch = 0;
export const requestSession = () => `${loginGeneration() ?? ''}:${epoch}`;

export function finishLoginSession(next?: string, clean?: () => Promise<void>) {
  if (!ending) {
    epoch++;
    const generation = loginGeneration();
    ending = Promise.resolve().then(clean).catch(() => { /* Storage may be unavailable. Always finish logout. */ }).finally(() => {
      // A different tab can establish a new login while this page releases its files.
      if (generation !== loginGeneration()) { ending = undefined; return; }
      window.location.replace(next ? '/__moa/login?next=' + encodeURIComponent(next) : '/__moa/login');
    });
  }
  return ending;
}
window.addEventListener('pageshow', event => { if (event.persisted) ending = undefined; });
