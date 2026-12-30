/** Cloudflare Turnstile, loaded on demand (#325, #600, #601). */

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
 * `onPass` for each new token, which a failed widget can still give. `size` is
 * Turnstile's own option.
 */
export async function mountTurnstile(el, onError, onPass, size = 'normal') {
  const turnstile = await loadTurnstile();
  if (!el.isConnected) return null;
  let token = '';
  const id = turnstile.render(el, {
    sitekey: TURNSTILE_SITE_KEY,
    size,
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

const CHECK_FAILED = 'The human check did not finish. Try again. If it keeps failing, allow Cloudflare in your ad or script blocker.';
const TOKEN_WAIT_MS = 10000;

/**
 * The human check of one auth form (#600), drawn in `el`, its failures shown in
 * `errorEl`. It never stops a request: without a token Supabase decides, so the
 * forms work with its CAPTCHA switch off, even where Turnstile is blocked.
 */
export function createAuthCheck(el, errorEl) {
  let widget = null;
  let mounting = null;
  let failed = false;
  let stopWaiting = null;

  const clearFailure = () => {
    failed = false;
    if (errorEl.textContent === CHECK_FAILED) errorEl.hidden = true;
  };
  const passed = () => { clearFailure(); stopWaiting?.(); };
  const fail = () => {
    failed = true;
    // The form's own message, such as a wrong password, stays.
    if (errorEl.hidden) {
      errorEl.textContent = CHECK_FAILED;
      errorEl.hidden = false;
    }
    stopWaiting?.();
  };

  // Safe to call again: only a script that did not load is tried again.
  const start = () => {
    // Turnstile's other sizes are at least 300px wide, more than the dialog has on a small phone.
    const size = window.matchMedia('(max-width: 400px)').matches ? 'compact' : 'flexible';
    mounting ??= mountTurnstile(el, fail, passed, size)
      .then(w => { widget = w; })
      .catch(() => { mounting = null; fail(); });
  };

  const waitForToken = () => new Promise(resolve => {
    const timer = setTimeout(resolve, TOKEN_WAIT_MS);
    stopWaiting = () => { clearTimeout(timer); resolve(); };
  });

  return {
    start,
    /** Calls `send(token)`, the token undefined if there is none, then gets a new one for the next attempt. */
    async run(send) {
      start();
      if (!widget?.token && !(widget && failed)) await waitForToken();
      clearFailure();
      try {
        return await send(widget?.token || undefined);
      } catch (err) {
        if (err.code === 'captcha_failed') throw new Error(CHECK_FAILED, { cause: err });
        throw err;
      } finally {
        widget?.reset();
      }
    },
  };
}
