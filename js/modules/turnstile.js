/** Cloudflare Turnstile, loaded on demand (#325, #601). */

// Public site key (prismmtg.com + localhost); its secret is TURNSTILE_SECRET_KEY in Netlify.
const TURNSTILE_SITE_KEY = '0x4AAAAAAFSxouNPhJdr5HGl';

let turnstileReady = null;
function loadTurnstile() {
  turnstileReady ??= new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
    script.async = true;
    script.onload = () => resolve(window.turnstile);
    script.onerror = () => { turnstileReady = null; reject(new Error('Turnstile failed to load')); };
    document.head.appendChild(script);
  });
  return turnstileReady;
}

/**
 * Loads Turnstile and draws one widget in `el`. Resolves to `{ token, reset() }`
 * (token is '' until the check passes), or null if `el` has left the page.
 * Rejects if the script cannot load. `onError` is for a widget that fails,
 * `onPass` for each new token, which a failed widget can still give.
 */
export async function mountTurnstile(el, onError, onPass) {
  const turnstile = await loadTurnstile();
  if (!el.isConnected) return null;
  let token = '';
  const id = turnstile.render(el, {
    sitekey: TURNSTILE_SITE_KEY,
    callback: t => { token = t; onPass?.(); },
    'expired-callback': () => { token = ''; },
    'error-callback': () => { token = ''; onError(); },
  });
  return {
    get token() { return token; },
    // A token is single-use; a retry needs a new one.
    reset() { token = ''; turnstile.reset(id); },
  };
}
