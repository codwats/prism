// Authentication module for Prism
import { getSupabase, createHeldClient, isConfigured, logToSupabase, loadSupabaseSdk, hasStoredSession, postSignedIn } from './supabase-client.js';
import { syncWithSupabase, forgetSyncHistory } from './storage.js';
import { releaseSurplus } from './surplus.js';
import { clearEntitlementCache } from './billing.js';
import { debugLog } from '../core/utils.js';
import { showError } from '../core/notifications.js';
import { createAuthCheck } from './turnstile.js';

// Current user state
let currentUser = null;
let authListeners = [];
let wasLoggedOut = true; // Track if user was logged out before sign-in
let authInitPromise = null; // Cached init promise — all callers await the same one
// Whether auth has reached a definitive verdict. A null `currentUser` is
// ambiguous on its own: it means "signed out" only once this is true,
// otherwise it means "we never got an answer". Conflating the two is #199.
let authResolved = false;
let authChangeVersion = 0;
// Publish order, separate from the cancellation version above. Two events for
// the *same* user (a USER_UPDATED after a sign-in, say) must not cancel each
// other — that would swallow the sign-in's sync — but
// their claims can still finish out of order, and the loser must not republish
// its older snapshot of the user over the newer one.
let authChangeSeq = 0;
let lastPublishedSeq = 0;

// How long a page load will wait on the SDK before rendering without a verdict.
// Shorter than loadSupabaseSdk's full retry budget on purpose: the retries
// continue in the background and repaint the nav if they succeed.
const SDK_WAIT_MS = 3500;

// Marks a Discord redirect this tab started: a one-time value in sessionStorage
// and in the return URL.
const SIGN_IN_KEY = 'prism_sign_in';
const SIGN_IN_PARAM = 'signin';

// An email link or a Discord sign-in lands with a session in the URL hash.
// Anyone can build such a link around their own account, and signing in uploads
// this browser's PRISMs, so the session is used at once only when this tab
// started the sign-in. Any other waits for the visitor's yes (askAboutLanding).
let landing = takeLanding();

function takeLanding() {
  const loc = globalThis.window?.location;
  const hash = new URLSearchParams(loc?.hash?.slice(1));
  const session = { access_token: hash.get('access_token'), refresh_token: hash.get('refresh_token') };
  if (!session.access_token || !session.refresh_token) return null;
  const nonce = new URLSearchParams(loc.search).get(SIGN_IN_PARAM);
  const startedHere = !!nonce && nonce === globalThis.sessionStorage?.getItem(SIGN_IN_KEY);
  globalThis.sessionStorage?.removeItem(SIGN_IN_KEY);
  return { session, type: hash.get('type'), startedHere };
}

// The landing is answered: take it off the URL, so a reload does not ask again.
function dropLanding() {
  landing = null;
  const url = new URL(window.location.href);
  url.searchParams.delete(SIGN_IN_PARAM);
  url.hash = '';
  window.history.replaceState(null, '', url);
}

// An auth redirect that failed (a cancelled Discord sign-in or Connect Discord,
// an expired email link) lands with error params in the query and the hash
// (#556). The SDK reads them when it starts and signs the user out, which a
// cancelled Connect Discord must not do, so they leave the URL here, before
// any SDK exists. setupAuthListeners shows the message.
// Our own words: anyone can put any text in a link, and it would show beside
// the password field.
const LANDING_ERRORS = {
  otp_expired: 'This link has expired or was already used. Ask for a new one.',
  access_denied: 'The sign-in was cancelled.',
  identity_already_exists: 'That Discord account is already connected to another PRISM account.',
  provider_email_needs_verification: 'That account has no confirmed email address. Confirm it, then try again.',
};
const LANDING_ERROR = takeLandingError();

function takeLandingError() {
  const loc = globalThis.window?.location;
  const params = [loc?.search, loc?.hash?.slice(1)].map((part) => new URLSearchParams(part)).find((p) => p.get('error_description'));
  const message = params?.get('error_description');
  if (!message) return null;
  const url = new URL(loc.href);
  for (const key of ['error', 'error_code', 'error_description', SIGN_IN_PARAM]) url.searchParams.delete(key);
  url.hash = '';
  window.history.replaceState(null, '', url);
  console.warn('Auth redirect failed:', message);
  const code = params.get('error_code') || params.get('error');
  return Object.hasOwn(LANDING_ERRORS, code ?? '') ? LANDING_ERRORS[code] : 'That did not finish. Please try again.';
}

// Subscribe to auth state changes
export function onAuthChange(callback) {
  authListeners.push(callback);
  // Return unsubscribe function
  return () => {
    authListeners = authListeners.filter(cb => cb !== callback);
  };
}

// Claim Membership, apply the session, then notify listeners.
// `seq` defaults to 0: the initial session is the oldest event there can be.
async function notifyAuthChange(user, version = authChangeVersion, seq = 0) {
  if (version !== authChangeVersion) return false;
  if (user) {
    try {
      const { error } = await getSupabase().rpc('claim_backer_membership')
        .abortSignal(AbortSignal.timeout(10000));
      if (error) throw error;
    } catch (err) {
      // Local use and login survive an unavailable claim service. A later
      // sign-in/page load retries the idempotent claim.
      console.error('Backer Membership claim failed:', err);
    }
  }
  // A slow claim must not publish an old session after a sign-out or switch.
  if (version !== authChangeVersion) return false;
  // Nor may a claim that lost the race to a newer event for the same user roll
  // the published user back. The session is still current, so the caller carries
  // on (its sign-in sync and reload still matter) — only the publish is skipped.
  if (seq < lastPublishedSeq) return true;
  lastPublishedSeq = seq;
  currentUser = user;
  authResolved = true;
  // Entitlement is per-user and cached for the page's lifetime. Every auth
  // transition funnels through here (initAuth's initial session and every
  // onAuthStateChange event), so this is the one place that cannot be missed —
  // a stale cache would serve the previous user's Membership answer.
  clearEntitlementCache();
  authListeners.forEach(cb => cb(user));
  return true;
}

// Initialize auth state
// Returns a shared Promise so concurrent callers (layout.js and page scripts)
// all await the same async init — including the awaited syncWithSupabase.
// Previously a boolean guard was flipped synchronously before the async work,
// causing the second caller to short-circuit before cloud sync completed and
// read stale localStorage.
function initAuth() {
  if (authInitPromise) return authInitPromise;
  authInitPromise = (async () => {
    if (!isConfigured()) {
      console.warn('Supabase not configured - auth disabled');
      return null;
    }

    // Wait for the Supabase CDN if the script hasn't executed yet. Only when
    // something has actually asked for the SDK: layout.js injects it eagerly
    // for returning users and ensureAuthReady() does so on demand, while an
    // anonymous visitor has neither and must not be made to pay for it.
    // loadSupabaseSdk owns the retries — a single failed load used to be fatal.
    if (!window.supabase &&
        (document.head.querySelector('script[src*="supabase"]') || hasStoredSession())) {
      const sdkPromise = loadSupabaseSdk();
      // Bound how long the page waits. build.html blocks its whole render on
      // this call, and PRISM is local-first — a blocked CDN must not hold the
      // app hostage for the full retry budget.
      const ready = await Promise.race([
        sdkPromise,
        new Promise(resolve => setTimeout(() => resolve(false), SDK_WAIT_MS))
      ]);
      if (!ready) {
        // Stop waiting, but don't stop trying: if a later attempt lands, run
        // init again so the nav repaints instead of sitting on the skeleton
        // forever (#199).
        sdkPromise.then(loaded => {
          if (authResolved) return;
          if (loaded) {
            authInitPromise = null;
            initAuth().catch(err => console.error('Auth retry failed:', err));
          } else {
            // Out of attempts, not merely slow. Only now is it honest to tell
            // the user we couldn't get an answer.
            showAuthUnavailable();
          }
        });
      }
    }

    const supabase = getSupabase();
    if (!supabase) {
      // Deferred: with no await above (anonymous visitor, SDK never requested)
      // this body runs synchronously, so a direct reset is overwritten by the
      // outer assignment and the login click reuses a dead init — SIGNED_IN
      // then fires with no listener and the nav stays on Log In.
      queueMicrotask(() => { authInitPromise = null; });
      return null;
    }

    if (landing?.startedHere) {
      const { error } = await supabase.auth.setSession(landing.session);
      if (error) console.error('Sign-in landing failed:', error);
      dropLanding();
    }

    // Get initial session. Reaching this point is the verdict — a session or
    // a definite absence of one — regardless of which branch follows.
    const { data: { session } } = await supabase.auth.getSession();
    authResolved = true;
    let sessionUserId = session?.user?.id ?? null;
    wasLoggedOut = !session?.user;

    // Register before the claim: sign-out while startup waits must invalidate
    // that pending session too. Only identity changes cancel pending handlers;
    // a token refresh must not swallow the sign-in sync.
    // Defer API work until Supabase releases the callback's auth lock.
    supabase.auth.onAuthStateChange((event, nextSession) => {
      const nextUserId = nextSession?.user?.id ?? null;
      if (nextUserId !== sessionUserId) {
        sessionUserId = nextUserId;
        authChangeVersion++;
        currentUser = null;
        clearEntitlementCache();
      }
      if (event === 'SIGNED_OUT') wasLoggedOut = true;
      const version = authChangeVersion;
      const seq = ++authChangeSeq;
      setTimeout(() => {
        handleAuthChange(event, nextSession, version, seq).catch(err => console.error('Auth change failed:', err));
      }, 0);
    });

    if (session?.user && await notifyAuthChange(session.user)) {
      // Sync on initial load only if this session survived the claim.
      await syncWithSupabase();
    }

    return currentUser;
  })().catch(err => {
    // Reset cache so a transient failure does not permanently wedge init
    authInitPromise = null;
    throw err;
  });
  return authInitPromise;
}

async function handleAuthChange(event, session, version, seq) {
  debugLog('Auth state changed:', event);
  if (!await notifyAuthChange(session?.user || null, version, seq)) return;

  // Track logout state
  if (event === 'SIGNED_OUT') {
    wasLoggedOut = true;
    logToSupabase('info', 'user_signed_out');
  }

  // Sync with Supabase when user freshly logs in (not on session recovery)
  if (event === 'SIGNED_IN' && session?.user && wasLoggedOut) {
    wasLoggedOut = false;
    logToSupabase('info', 'user_signed_in', { email: session.user.email });
    await syncWithSupabase();
    // Reload page to show synced data
    if (version === authChangeVersion) window.location.reload();
  }
}

// Get current user
export function getCurrentUser() {
  return currentUser;
}

// Whether a caller may paint UI from getCurrentUser() yet.
//
// A null user is ambiguous until auth resolves: it means "signed out" only
// once we've heard from Supabase, and "we don't know" before that — a
// blocked or slow CDN leaves getSupabase() null and no verdict is ever
// reached. Painting the second as the first showed Log In to signed-in users
// with nothing left to correct it (#199).
//
// A visitor with no stored session is the one case where the two coincide:
// there is nothing to resolve, so paint immediately rather than stalling the
// nav behind an SDK anonymous visitors deliberately never load.
export function canPaintAuthState() {
  return authResolved || !hasStoredSession();
}

// Bring auth up and wire the nav to it. Every page boots auth through here.
//
// The ordering carries an invariant that is easy to lose: setupAuthListeners()
// must run even when initAuth() throws, because it is what resolves the nav's
// loading skeleton. Skip it on the failure path and a transient CDN error
// leaves the page on skeletons forever.
//
// This lived as three hand-copied blocks (layout.js, features/init.js,
// profile.js), which is how profile.js came to repeat the nav's own #199 bug
// in its initial render. One copy, one place to get it right — initAuth and
// setupAuthListeners are deliberately not exported so the sequence cannot be
// reassembled by hand a fourth time.
export async function startAuth() {
  // Before the wait: a form submitted with no handler reloads the page with the
  // password in the URL.
  setupAuthListeners();
  try {
    await initAuth();
  } catch (err) {
    console.error('Auth init failed:', err);
  }
  showAuthVerdict();
  askAboutLanding().catch(err => console.error('Sign-in link failed:', err));
}

// Load the SDK on demand and run init. Anonymous visitors don't get the SDK
// at page load (layout.js only eager-loads it when a stored session exists),
// so auth entry points must ensure it before calling getSupabase().
export function ensureAuthReady() {
  loadSupabaseSdk();
  return initAuth();
}

// Sign up with email/password
// Supabase wants a password here, but nobody has proved they own the address yet:
// the one that counts is chosen on the page the emailed link opens. This one is
// never shown or used, and drop_unproven_password clears it.
export async function signUp(email, captchaToken) {
  await ensureAuthReady();
  const supabase = getSupabase();
  if (!supabase) throw new Error('Supabase not configured');

  const { data, error } = await supabase.auth.signUp({
    email,
    password: `Aa1!${crypto.randomUUID()}`,
    options: { emailRedirectTo: window.location.origin, captchaToken }
  });

  if (error) throw error;
  return data;
}

// Sign in with email/password
export async function signIn(email, password, captchaToken) {
  await ensureAuthReady();
  const supabase = getSupabase();
  if (!supabase) throw new Error('Supabase not configured');

  const { data, error } = await supabase.auth.signInWithPassword({
    email,
    password,
    options: { captchaToken }
  });

  if (error) throw error;
  return data;
}

// Discord sends the user back to this page, signed in (#556), query and all:
// gallery.html picks its view from it. Supabase sends them to the Site URL
// instead when the page isn't on its Redirect URLs list.
function returnUrl() {
  const nonce = crypto.randomUUID();
  sessionStorage.setItem(SIGN_IN_KEY, nonce);
  const query = new URLSearchParams(window.location.search);
  query.set(SIGN_IN_PARAM, nonce);
  return `${window.location.origin}${window.location.pathname}?${query}`;
}

// Sign in (or sign up) with Discord. Leaves the page on success.
export async function signInWithDiscord() {
  await ensureAuthReady();
  const supabase = getSupabase();
  if (!supabase) throw new Error('Supabase not configured');

  const { error } = await supabase.auth.signInWithOAuth({
    provider: 'discord',
    options: { redirectTo: returnUrl() }
  });
  if (error) throw error;
}

// Add Discord to the signed-in account, never a second account. Leaves the
// page on success. Needs manual linking on in Supabase Auth.
export async function connectDiscord() {
  const supabase = getSupabase();
  if (!supabase) throw new Error('Supabase not configured');

  const { error } = await supabase.auth.linkIdentity({
    provider: 'discord',
    options: { redirectTo: returnUrl() }
  });
  if (error) throw error;
}

// The account's sign-in identities, read from the server: the session's copy
// is stale after a link or unlink.
export async function getIdentities() {
  const supabase = getSupabase();
  if (!supabase) throw new Error('Supabase not configured');

  const { data, error } = await supabase.auth.getUserIdentities();
  if (error) throw error;
  return data.identities;
}

// Supabase refuses to remove an account's last identity.
export async function disconnectIdentity(identity) {
  const supabase = getSupabase();
  if (!supabase) throw new Error('Supabase not configured');

  const { error } = await supabase.auth.unlinkIdentity(identity);
  if (error) throw error;
}

// Sign out
export async function signOut() {
  const supabase = getSupabase();
  if (!supabase) throw new Error('Supabase not configured');

  const { error } = await supabase.auth.signOut();
  if (error) throw error;
}

// Deletes the signed-in account (/api/account-delete). This browser's PRISMs and surplus list stay.
export async function deleteAccount() {
  const userId = currentUser?.id;
  const response = await postSignedIn('/api/account-delete', { confirm: 'DELETE' }, 30000);
  const supabase = getSupabase();
  if (!response?.ok) {
    // A lost response, or a retry after one: the account may already be gone.
    const { error } = await supabase.auth.getUser();
    if (error?.code !== 'user_not_found') {
      const answer = await response?.json().catch(() => null);
      // Without an answer the server may still be deleting, so don't call it a failure.
      throw new Error(answer?.error || 'We could not confirm the deletion, and it may still be running. Wait a minute, then try again.');
    }
  }
  forgetSyncHistory();
  releaseSurplus(userId);
  // The account is gone, so only the local session is left to drop.
  await supabase.auth.signOut({ scope: 'local' });
}

// Send password reset email
export async function resetPassword(email, captchaToken) {
  await ensureAuthReady();
  const supabase = getSupabase();
  if (!supabase) throw new Error('Supabase not configured');

  const { error } = await supabase.auth.resetPasswordForEmail(email, {
    redirectTo: window.location.origin,
    captchaToken
  });
  if (error) throw error;
}

// Update password (for logged in users)
export async function updatePassword(newPassword) {
  const supabase = getSupabase();
  if (!supabase) throw new Error('Supabase not configured');

  const { error } = await supabase.auth.updateUser({
    password: newPassword
  });

  if (error) throw error;
}

// Update email (for logged in users)
export async function updateEmail(newEmail) {
  const supabase = getSupabase();
  if (!supabase) throw new Error('Supabase not configured');

  const { error } = await supabase.auth.updateUser({
    email: newEmail
  }, {
    emailRedirectTo: window.location.origin
  });

  if (error) throw error;
}

// Each auth state is one or more account-menu children marked data-auth (see
// accountMenuHtml in layout.js). Showing one hides the rest. Hidden items are
// also disabled so the menu's arrow keys and typeahead skip them.
const AUTH_STATES = ['loading', 'logged-out', 'logged-in', 'unavailable'];

function showAuthState(shown) {
  for (const name of AUTH_STATES) {
    document.querySelectorAll(`[data-auth="${name}"]`).forEach((el) => {
      el.style.display = name === shown ? '' : 'none';
      if (el.localName === 'wa-dropdown-item') {
        if (name === shown) el.removeAttribute('disabled');
        else el.setAttribute('disabled', '');
      }
    });
  }
}

// Update the account menu and its trigger (initial when logged in, person icon otherwise)
export function updateAuthUI(user) {
  // Reaching here means auth answered, so this also retires the skeleton and
  // any "couldn't reach" notice: a background SDK retry that lands comes here.
  showAuthState(user ? 'logged-in' : 'logged-out');
  const avatar = document.getElementById('account-avatar');
  const icon = document.getElementById('account-icon');
  if (avatar && icon) {
    avatar.setAttribute('initials', (user?.email || '').charAt(0).toUpperCase());
    avatar.hidden = !user;
    icon.hidden = !!user;
  }
}

// Account state for "we could not reach the login service". Deliberately distinct
// from signed-out: a stored session says the user probably IS signed in, we
// just can't confirm it, and claiming they're logged out is #199 all over
// again. Without this the menu sits on its loading skeleton indefinitely, which
// tells the user nothing and offers no way out.
export function showAuthUnavailable() {
  // An anonymous visitor has no session to confirm, so the correct menu for them
  // is still Log in — clicking it retries the SDK anyway via ensureAuthReady.
  if (canPaintAuthState()) return;
  showAuthState('unavailable');
}

// One human check per form, by view name, made when first needed.
const authChecks = {};
function authCheck(view) {
  return authChecks[view] ??= createAuthCheck(
    document.getElementById(`${view}-turnstile`), document.getElementById(`${view}-error`));
}

// Opens the auth dialog at the login form.
export function openAuthDialog() {
  // Warm the lazily-loaded SDK while the user types credentials
  ensureAuthReady();
  document.getElementById('auth-dialog')?.setAttribute('open', '');
  showAuthView('login');
}

// Show specific auth view
function showAuthView(viewName) {
  const loginView = document.getElementById('auth-login-view');
  const signupView = document.getElementById('auth-signup-view');
  const forgotView = document.getElementById('auth-forgot-view');
  const recoveryView = document.getElementById('auth-recovery-view');
  const landingView = document.getElementById('auth-landing-view');
  const dialogTitle = document.getElementById('auth-dialog-title');

  // Hide all views
  if (loginView) loginView.style.display = 'none';
  if (signupView) signupView.style.display = 'none';
  if (forgotView) forgotView.style.display = 'none';
  if (recoveryView) recoveryView.style.display = 'none';
  if (landingView) landingView.style.display = 'none';

  // Show requested view and update title
  switch (viewName) {
    case 'login':
      if (loginView) loginView.style.display = '';
      if (dialogTitle) dialogTitle.textContent = 'Login';
      break;
    case 'signup':
      if (signupView) signupView.style.display = '';
      if (dialogTitle) dialogTitle.textContent = 'Sign up with Email';
      break;
    case 'forgot':
      if (forgotView) forgotView.style.display = '';
      if (dialogTitle) dialogTitle.textContent = 'Reset Password';
      break;
    case 'recovery':
      if (recoveryView) recoveryView.style.display = '';
      if (dialogTitle) dialogTitle.textContent = 'Choose a Password';
      break;
    case 'landing':
      if (landingView) landingView.style.display = '';
      if (dialogTitle) dialogTitle.textContent = 'Sign in to this account?';
      break;
  }

  // Clear any error/success messages
  clearAuthMessages();

  // Turnstile loads for an open dialog only, so open it before showing a view.
  const hasCheck = ['login', 'signup', 'forgot'].includes(viewName);
  if (hasCheck && document.getElementById('auth-dialog')?.hasAttribute('open')) authCheck(viewName).start();
}

// What each email link that ends in a new password says. A sign-up is one too:
// a password set before the address was confirmed may be a stranger's, so
// drop_unproven_password in the schema clears it.
const PASSWORD_LANDINGS = {
  signup: 'Your email is confirmed. Choose a password to finish.',
  invite: 'You were invited to PRISM. Choose a password so you can sign in again later.',
  recovery: 'You followed a password reset link. Choose a new password to finish.',
};

// Asks before a session that came by link is used. Nothing is stored or synced
// until the visitor answers, and closing the dialog is a no.
async function askAboutLanding() {
  if (!landing || landing.asked) return; // two scripts of one page call startAuth
  landing.asked = true;
  const dialog = document.getElementById('auth-dialog');
  if (!dialog || !await loadSupabaseSdk()) return; // still in the URL, so a reload tries again

  landing.held = createHeldClient();
  const { data, error } = await landing.held.auth.setSession(landing.session);
  if (error?.name === 'AuthRetryableFetchError') {
    showLandingError('We could not reach the login service. Reload the page to try again.');
    return;
  }
  if (error || !data.user) {
    dropLanding();
    showLandingError('This link has expired. Ask for a new one.');
    return;
  }
  const intro = Object.hasOwn(PASSWORD_LANDINGS, landing.type ?? '') ? PASSWORD_LANDINGS[landing.type] : null;
  // Already this account, such as a confirmed email change: nothing to ask.
  if (!intro && data.user.id === currentUser?.id) return acceptLanding();

  const setText = (id, text) => { const el = document.getElementById(id); if (el) el.textContent = text; };
  setText(intro ? 'recovery-intro' : 'landing-intro', intro || 'You opened a link that signs this browser in to a PRISM account.');
  document.querySelectorAll('.landing-email').forEach((el) => { el.textContent = data.user.email; });
  const username = document.getElementById('recovery-username');
  if (username) username.value = data.user.email;
  showAuthView(intro ? 'recovery' : 'landing');
  dialog.setAttribute('open', '');
  // wa-hide, not wa-after-hide: that one waits for an animation, which a
  // background tab holds up, and the session would stay in the URL.
  dialog.addEventListener('wa-hide', (e) => {
    if (e.target !== dialog || !landing) return;
    dropLanding();
    dialog.addEventListener('wa-after-hide', () => showAuthView('login'), { once: true });
  });
}

// The visitor said yes: the held session becomes this browser's, and the
// SIGNED_IN handler syncs and reloads as after any other sign-in.
async function acceptLanding() {
  const { data: { session } } = await landing.held.auth.getSession();
  await ensureAuthReady();
  if (session.user.id !== currentUser?.id) wasLoggedOut = true;
  const { error } = await getSupabase().auth.setSession(session);
  if (error) throw error;
  dropLanding();
  document.getElementById('auth-dialog')?.removeAttribute('open');
}

// A password change leaves connected sign-ins in place, so whoever linked one
// could still get in. Lists them with a way to remove each; false when there
// are none. An account's only identity can't be removed, so it isn't listed.
async function reviewIdentities() {
  const { data, error } = await landing.held.auth.getUserIdentities();
  if (error) throw error;
  const others = data.identities.length > 1 ? data.identities.filter((i) => i.provider !== 'email') : [];
  if (!others.length) return false;
  document.getElementById('recovery-form').hidden = true;
  document.getElementById('recovery-identities').hidden = false;
  document.getElementById('recovery-identity-list').replaceChildren(...others.map((identity) => {
    const row = document.createElement('div');
    row.className = 'wa-split';
    const name = document.createElement('span');
    const label = identity.identity_data?.full_name || identity.identity_data?.name;
    const provider = identity.provider.charAt(0).toUpperCase() + identity.provider.slice(1);
    name.textContent = label ? `${provider}: ${label}` : provider;
    const remove = document.createElement('wa-button');
    remove.setAttribute('size', 's');
    remove.setAttribute('variant', 'danger');
    remove.setAttribute('appearance', 'outlined');
    remove.textContent = 'Disconnect';
    remove.addEventListener('click', () => whileLoading(remove, 'recovery-error', async () => {
      const { error: failed } = await landing.held.auth.unlinkIdentity(identity);
      if (failed) throw failed;
      row.remove();
    }));
    row.append(name, remove);
    return row;
  }));
  return true;
}

// Runs a dialog button's work with its spinner on; a failure shows in `errorId`.
async function whileLoading(button, errorId, work) {
  const errorEl = document.getElementById(errorId);
  if (errorEl) errorEl.hidden = true;
  button.loading = true;
  try {
    await work();
  } catch (err) {
    console.error('Sign-in link failed:', err);
    if (errorEl) {
      errorEl.textContent = err.message;
      errorEl.hidden = false;
    }
  } finally {
    button.loading = false;
  }
}

// Clear all error and success messages
function clearAuthMessages() {
  const errorEls = document.querySelectorAll('#login-error, #signup-error, #forgot-error, #recovery-error, #landing-error');
  const successEls = document.querySelectorAll('#signup-success, #forgot-success, #recovery-success');

  errorEls.forEach(el => {
    if (el) el.hidden = true;
  });
  successEls.forEach(el => {
    if (el) el.hidden = true;
  });
}

// Setup auth event listeners for the account menu
let listenersSetup = false;

function setupAuthListeners() {
  // Idempotent — safe to call from both layout.js and page-specific scripts
  if (listenersSetup) return;
  listenersSetup = true;

  // Login button - opens dialog
  const loginBtn = document.getElementById('btn-login');
  if (loginBtn) {
    loginBtn.addEventListener('click', openAuthDialog);
  }

  // Retry button on the "couldn't reach the login service" state
  const retryBtn = document.getElementById('btn-auth-retry');
  if (retryBtn) {
    retryBtn.addEventListener('click', async () => {
      // Back to the skeleton while we try again.
      showAuthState('loading');
      // initAuth cleared authInitPromise and loadSupabaseSdk cleared its own
      // cached failure, so this gets a genuinely fresh set of attempts.
      try {
        await ensureAuthReady();
      } catch (err) {
        console.error('Auth retry failed:', err);
      }
      if (canPaintAuthState()) updateAuthUI(currentUser);
      else showAuthUnavailable();
    });
  }

  // Logout button
  const logoutBtn = document.getElementById('btn-logout');
  if (logoutBtn) {
    logoutBtn.addEventListener('click', async () => {
      try {
        await signOut();
      } catch (err) {
        console.error('Logout failed:', err);
      }
    });
  }

  // Log in with Discord
  const discordBtn = document.getElementById('btn-login-discord');
  if (discordBtn) {
    discordBtn.addEventListener('click', async () => {
      const errorEl = document.getElementById('login-error');
      try {
        discordBtn.loading = true;
        if (errorEl) errorEl.hidden = true;
        await signInWithDiscord();
      } catch (err) {
        console.error('Discord sign-in error:', err);
        if (errorEl) {
          errorEl.textContent = err.message;
          errorEl.hidden = false;
        }
        discordBtn.loading = false;
      }
    });
    // Back from Discord can restore this page from the back/forward cache, still spinning.
    window.addEventListener('pageshow', (e) => {
      if (e.persisted) discordBtn.loading = false;
    });
  }

  // View toggle buttons
  const btnShowSignup = document.getElementById('btn-show-signup');
  if (btnShowSignup) {
    btnShowSignup.addEventListener('click', () => showAuthView('signup'));
  }

  const btnShowLogin = document.getElementById('btn-show-login');
  if (btnShowLogin) {
    btnShowLogin.addEventListener('click', () => showAuthView('login'));
  }

  const btnForgotPassword = document.getElementById('btn-forgot-password');
  if (btnForgotPassword) {
    btnForgotPassword.addEventListener('click', (e) => {
      e.preventDefault();
      showAuthView('forgot');
    });
  }

  const btnBackToLogin = document.getElementById('btn-back-to-login');
  if (btnBackToLogin) {
    btnBackToLogin.addEventListener('click', () => showAuthView('login'));
  }

  // Login form submission
  const loginForm = document.getElementById('login-form');
  if (loginForm) {
    loginForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const email = document.getElementById('login-email')?.value;
      const password = document.getElementById('login-password')?.value;
      const submitBtn = document.getElementById('btn-login-submit');
      // A second Enter must not send the same token twice.
      if (submitBtn?.loading) return;
      const errorEl = document.getElementById('login-error');

      try {
        if (submitBtn) submitBtn.loading = true;
        if (errorEl) errorEl.hidden = true;

        await authCheck('login').run(token => signIn(email, password, token));

        // Close dialog on successful login
        const dialog = document.getElementById('auth-dialog');
        if (dialog) dialog.removeAttribute('open');
      } catch (err) {
        console.error('Login error:', err);
        if (errorEl) {
          errorEl.textContent = err.message;
          errorEl.hidden = false;
        }
      } finally {
        if (submitBtn) submitBtn.loading = false;
      }
    });
  }

  // Signup form submission
  const signupForm = document.getElementById('signup-form');
  if (signupForm) {
    signupForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const email = document.getElementById('signup-email')?.value;
      const submitBtn = document.getElementById('btn-signup-submit');
      // A second Enter must not send the same token twice.
      if (submitBtn?.loading) return;
      const errorEl = document.getElementById('signup-error');
      const successEl = document.getElementById('signup-success');

      try {
        if (submitBtn) submitBtn.loading = true;
        if (errorEl) errorEl.hidden = true;
        if (successEl) successEl.hidden = true;

        await authCheck('signup').run(token => signUp(email, token));
        logToSupabase('info', 'user_signed_up');

        // Show success message
        if (successEl) {
          successEl.textContent = 'Check your email and open the link to choose your password. No email? You may already have an account, so try logging in or resetting your password.';
          successEl.hidden = false;
        }

        // Disable form after successful signup
        if (submitBtn) submitBtn.disabled = true;
      } catch (err) {
        console.error('Signup error:', err);
        if (errorEl) {
          errorEl.textContent = err.message;
          errorEl.hidden = false;
        }
      } finally {
        if (submitBtn) submitBtn.loading = false;
      }
    });
  }

  // Forgot password form submission
  const forgotForm = document.getElementById('forgot-form');
  if (forgotForm) {
    forgotForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const email = document.getElementById('forgot-email')?.value;
      const submitBtn = document.getElementById('btn-forgot-submit');
      // A second Enter must not send the same token twice.
      if (submitBtn?.loading) return;
      const errorEl = document.getElementById('forgot-error');
      const successEl = document.getElementById('forgot-success');

      try {
        if (submitBtn) submitBtn.loading = true;
        if (errorEl) errorEl.hidden = true;
        if (successEl) successEl.hidden = true;

        await authCheck('forgot').run(token => resetPassword(email, token));

        // Show success message
        if (successEl) {
          successEl.textContent = 'Check your email for a password reset link!';
          successEl.hidden = false;
        }
      } catch (err) {
        console.error('Password reset error:', err);
        if (errorEl) {
          errorEl.textContent = err.message;
          errorEl.hidden = false;
        }
      } finally {
        if (submitBtn) submitBtn.loading = false;
      }
    });
  }

  // A link's session: accept it, or close the dialog, which drops it
  document.getElementById('btn-landing-accept')?.addEventListener('click', (e) => whileLoading(e.currentTarget, 'landing-error', acceptLanding));
  document.getElementById('btn-recovery-continue')?.addEventListener('click', (e) => whileLoading(e.currentTarget, 'recovery-error', acceptLanding));
  document.getElementById('btn-landing-cancel')?.addEventListener('click', () => {
    document.getElementById('auth-dialog')?.removeAttribute('open');
  });

  // Set-new-password form (sign-up, invite and password-reset landings)
  const recoveryForm = document.getElementById('recovery-form');
  if (recoveryForm) {
    recoveryForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const password = document.getElementById('recovery-password')?.value;
      const confirm = document.getElementById('recovery-password-confirm')?.value;
      const submitBtn = document.getElementById('btn-recovery-submit');
      const errorEl = document.getElementById('recovery-error');
      const successEl = document.getElementById('recovery-success');

      if (password !== confirm) {
        if (errorEl) {
          errorEl.textContent = 'Passwords do not match.';
          errorEl.hidden = false;
        }
        return;
      }

      try {
        if (submitBtn) submitBtn.loading = true;
        if (errorEl) errorEl.hidden = true;

        const { error } = await landing.held.auth.updateUser({ password });
        if (error) throw error;
        logToSupabase('info', 'password_recovered');

        if (successEl) {
          successEl.textContent = 'Password saved.';
          successEl.hidden = false;
        }
        if (!await reviewIdentities()) await acceptLanding();
      } catch (err) {
        console.error('Password update error:', err);
        if (errorEl) {
          errorEl.textContent = err.message;
          errorEl.hidden = false;
        }
      } finally {
        if (submitBtn) submitBtn.loading = false;
      }
    });
  }

}

// Paints what initAuth found, then follows changes. Once per page, like the listeners.
let verdictShown = false;
function showAuthVerdict() {
  if (verdictShown) return;
  verdictShown = true;

  // Subscribe to auth changes to update UI
  onAuthChange(updateAuthUI);

  // Sync nav UI immediately — INITIAL_SESSION may have fired during initAuth()
  // (before this listener was registered) when session was already in memory.
  //
  // But only once auth has a verdict — otherwise leave the loading skeleton up
  // and let the SDK retry repaint through onAuthChange. See canPaintAuthState.
  if (canPaintAuthState()) {
    updateAuthUI(currentUser);
  }

  if (LANDING_ERROR) showLandingError(LANDING_ERROR);
}

// Signed in (Connect Discord, an expired email-change link): a toast, adding
// the container on pages without one. Signed out, a sign-in: the login dialog.
function showLandingError(message) {
  if (hasStoredSession()) {
    if (!document.getElementById('toast-container')) {
      const toast = document.createElement('wa-toast');
      toast.id = 'toast-container';
      toast.setAttribute('placement', 'bottom-end');
      document.body.append(toast);
    }
    customElements.whenDefined('wa-toast').then(() => showError(message));
    return;
  }
  document.getElementById('auth-dialog')?.setAttribute('open', '');
  showAuthView('login');
  const errorEl = document.getElementById('login-error');
  if (errorEl) {
    errorEl.textContent = message;
    errorEl.hidden = false;
  }
}
