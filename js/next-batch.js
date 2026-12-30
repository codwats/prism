/** The home page's "Missed the Kickstarter?" signup (#601). */

import { mountTurnstile } from './modules/turnstile.js';
import { trackEvent } from './modules/supabase-client.js';

const FAILED = 'You couldn’t be signed up. Try again later.';
const CHECK_FAILED = 'The human check could not run. Refresh the page to try again.';

export function initNextBatch(form) {
  if (!form) return;
  const status = form.parentElement.querySelector('#next-batch-status');
  const button = form.querySelector('wa-button[type="submit"]');
  const say = text => { status.textContent = text; };
  let check = null;
  let checkFailed = false;
  let loading = false;
  let sending = false;

  // Nothing from Cloudflare loads until the person starts using the form.
  const startCheck = () => {
    if (loading) return;
    loading = true;
    const failed = () => { checkFailed = true; say(CHECK_FAILED); };
    const recovered = () => {
      checkFailed = false;
      if (status.textContent === CHECK_FAILED) say('');
    };
    recovered();
    mountTurnstile(form.querySelector('#next-batch-turnstile'), failed, recovered)
      .then(c => { check = c; })
      // The script did not load: the next use of the form tries again.
      .catch(() => { loading = false; failed(); });
  };
  for (const type of ['focusin', 'pointerdown']) form.addEventListener(type, startCheck);

  form.addEventListener('submit', async e => {
    e.preventDefault();
    if (sending) return;
    startCheck();
    const field = form.querySelector('wa-input');
    const email = (field.value || '').trim();
    // Same rules as /api/next-batch, which enforces them.
    if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      say('Enter a valid email address.');
      field.focus();
      return;
    }
    const consent = form.querySelector('wa-checkbox');
    if (!consent.checked) {
      say('Tick the box to get the email.');
      consent.focus();
      return;
    }
    const token = check?.token;
    if (!token) {
      say(checkFailed ? CHECK_FAILED : 'Wait for the human check below to finish, then press Sign me up again.');
      return;
    }
    sending = true;
    button.setAttribute('loading', '');
    say('');
    try {
      const res = await fetch('/api/next-batch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, consent: true, turnstileToken: token }),
      });
      if (res.ok) {
        form.hidden = true;
        say('Check your email to confirm your address. If you’ve already confirmed it, you’re on the list.');
        status.focus();
        trackEvent('next_batch_signup');
        return;
      }
      say((await res.json().catch(() => null))?.error || FAILED);
    } catch {
      say(FAILED);
    } finally {
      sending = false;
      button.removeAttribute('loading');
    }
    check.reset();
  });
}
