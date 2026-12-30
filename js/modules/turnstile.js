/** Cloudflare Turnstile, loaded on demand (#325, #601). */

// Public site key (prismmtg.com + localhost); its secret is TURNSTILE_SECRET_KEY in Netlify.
export const TURNSTILE_SITE_KEY = '0x4AAAAAAFSxouNPhJdr5HGl';

let turnstileReady = null;
export function loadTurnstile() {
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
