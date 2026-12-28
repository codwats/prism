// Supabase client configuration
// Replace these with your actual Supabase project credentials

// Exported for anonymous PostgREST reads (gallery public data) — plain fetch
// with the anon key keeps the SDK lazy for logged-out visitors.
export const SUPABASE_URL = 'https://clqxysoimlsjfmnjbxsa.supabase.co';
export const SUPABASE_ANON_KEY = 'sb_publishable_EmMs1syywKSfhJuPsO0LvA_GsCzVYFD';

// Import Supabase from CDN (loaded in HTML)
// We'll use the global supabase object

let supabaseClient = null;

// Supabase JS v2 persists sessions under `sb-<project-ref>-auth-token`
const AUTH_TOKEN_KEY = `sb-${new URL(SUPABASE_URL).hostname.split('.')[0]}-auth-token`;

// Synchronous check for a persisted session — safe to call before the SDK loads.
// Used to decide whether to eager-load the SDK and how to size the nav skeleton.
export function hasStoredSession() {
  try {
    return !!localStorage.getItem(AUTH_TOKEN_KEY);
  } catch {
    return false;
  }
}

const SDK_URL = 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2';
// A hung request fires neither load nor error, so each attempt needs its own
// deadline. The dead tag is left in the document — if it lands late its own
// load listener still resolves us — and only a tag that errored is removed.
const SDK_ATTEMPT_TIMEOUT_MS = 3000;
const SDK_LOAD_ATTEMPTS = 3;

let sdkReadyPromise = null;

// Load the Supabase SDK on demand. Idempotent. Anonymous visitors never pay
// for the SDK unless they open the login dialog.
//
// Resolves true once window.supabase exists, false once every attempt has
// failed; never rejects. Callers that only want the tag injected can ignore
// the promise.
//
// Retrying matters: a single failed load used to leave auth permanently
// unresolvable, and the nav painted "signed out" at a signed-in user with
// nothing left to correct it (#199).
export function loadSupabaseSdk() {
  if (window.supabase) return Promise.resolve(true);
  if (sdkReadyPromise) return sdkReadyPromise;

  sdkReadyPromise = new Promise(resolve => {
    let attempts = 0;
    let settled = false;

    // Timers and listeners from abandoned attempts can still fire after we've
    // given up. Without this guard a stale one would clear sdkReadyPromise
    // out from under a later caller that had already started fresh attempts.
    const finish = (loaded) => {
      if (settled) return;
      settled = true;
      // Don't cache a failure for the page's lifetime — a later caller (login
      // click, another navigation) gets a fresh set of attempts.
      if (!loaded) sdkReadyPromise = null;
      resolve(loaded);
    };

    // `done` cancels this attempt's own deadline, so a settled attempt can
    // never have its timer fire later.
    const attach = (script, done) => {
      // Listeners go on before the tag enters the document. Attaching them
      // later — as initAuth() used to, after a 100ms sleep — means a load or
      // error firing inside that window is missed entirely (#199).
      script.addEventListener('load', () => {
        done();
        if (window.supabase) finish(true);
        else retry();
      }, { once: true });
      script.addEventListener('error', () => {
        done();
        script.remove();
        retry();
      }, { once: true });
    };

    const retry = () => {
      if (settled) return;
      if (window.supabase) { finish(true); return; }
      if (attempts >= SDK_LOAD_ATTEMPTS) { finish(false); return; }
      setTimeout(inject, 300 * attempts);
    };

    const inject = () => {
      if (settled) return;
      if (window.supabase) { finish(true); return; }
      attempts += 1;
      const thisAttempt = attempts;
      let deadline = null;
      const cancelDeadline = () => {
        if (deadline !== null) { clearTimeout(deadline); deadline = null; }
      };
      // Adopt a tag already in the document on the first pass — layout.js
      // injects one eagerly for returning users — rather than racing a
      // duplicate against it. Later attempts always need a fresh request.
      let script = attempts === 1
        ? document.head.querySelector('script[src*="supabase"]')
        : null;
      if (script) {
        attach(script, cancelDeadline);
      } else {
        script = document.createElement('script');
        script.src = SDK_URL;
        attach(script, cancelDeadline);
        document.head.appendChild(script);
      }
      // A hung request fires neither event, so this attempt needs a deadline.
      // Only the current attempt may act on its own: an earlier attempt that
      // already errored would otherwise fire here mid-flight and either burn a
      // retry or settle the promise false while a live request is still going.
      deadline = setTimeout(() => {
        deadline = null;
        if (thisAttempt !== attempts) return;
        if (!window.supabase) retry();
      }, SDK_ATTEMPT_TIMEOUT_MS);
    };

    inject();
  });

  return sdkReadyPromise;
}

export function getSupabase() {
  if (!supabaseClient && window.supabase) {
    // Off: a session in the URL can be anyone's, so auth.js asks before using it.
    supabaseClient = window.supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY, { auth: { detectSessionInUrl: false } });
  }
  return supabaseClient;
}

// A client that stores nothing and shares nothing with the page's own: it holds
// a link's session until the visitor accepts the account.
export function createHeldClient() {
  return window.supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
    auth: { detectSessionInUrl: false, persistSession: false, autoRefreshToken: false, storageKey: 'prism-held-link' }
  });
}

export function isConfigured() {
  return SUPABASE_URL !== 'YOUR_SUPABASE_URL' && SUPABASE_ANON_KEY !== 'YOUR_SUPABASE_ANON_KEY';
}

// Only these properties leave for analytics: counts and fixed labels, never
// email, names, card names, URLs or error text (privacy.html promises that).
const ANALYTICS_KEYS = new Set(['level', 'kind', 'page', 'service', 'format', 'bracket', 'cardCount', 'deckCount', 'splitGroupCount', 'skipped']);

// Fire an analytics (Umami) event if the script loaded. Centralised here so every
// logToSupabase call doubles as a funnel event — analytics covers anonymous users,
// who can't write to app_logs (RLS restricts INSERT to authenticated users).
export function trackEvent(name, params = {}) {
  try {
    const safe = Object.fromEntries(Object.entries(params).filter(([key]) => ANALYTICS_KEYS.has(key)));
    window.umami?.track(name, safe);
  } catch {
    // Analytics must never break the app.
  }
}

// POST to one of our own endpoints as the signed-in user. Throws when signed
// out; returns null when no answer came back (network failure or timeout).
export async function postSignedIn(endpoint, body, timeoutMs) {
  const { data: { session } = {} } = await getSupabase()?.auth.getSession() || { data: {} };
  if (!session) throw new Error('Please sign in first.');
  try {
    return await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${session.access_token}`
      },
      body: JSON.stringify(body),
      // Without this a button can sit in its loading state indefinitely if
      // the request never settles.
      signal: AbortSignal.timeout(timeoutMs)
    });
  } catch {
    return null;
  }
}

// Log helper for debugging
export async function logToSupabase(level, message, metadata = null) {
  trackEvent(message, { level, ...(metadata || {}) });

  const client = getSupabase();
  if (!client) return;

  try {
    // getSession reads the locally cached session — no network round-trip
    // (getUser made one per log call). Anonymous inserts are rejected by RLS
    // anyway, so skip them instead of erroring into the console.
    const { data: { session } } = await client.auth.getSession();
    if (!session?.user) return;
    // Strip email PII before persisting, mirroring trackEvent's rule —
    // app_logs rows already carry user_id, so the email adds nothing.
    let safeMetadata = metadata;
    if (metadata && typeof metadata === 'object' && 'email' in metadata) {
      safeMetadata = { ...metadata };
      delete safeMetadata.email;
    }
    await client.from('app_logs').insert({
      user_id: session.user.id,
      level,
      message,
      metadata: safeMetadata
    });
  } catch (err) {
    console.error('Failed to log to Supabase:', err);
  }
}
