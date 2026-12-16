// Authentication module for Prism
import { getSupabase, isConfigured, logToSupabase, loadSupabaseSdk, hasStoredSession } from './supabase-client.js';
import { syncWithSupabase, forgetSyncHistory } from './storage.js';
import { clearEntitlementCache } from './billing.js';
import { debugLog } from '../core/utils.js';
import { showError } from '../core/notifications.js';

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
// other — that would swallow the sign-in's sync or the recovery dialog — but
// their claims can still finish out of order, and the loser must not republish
// its older snapshot of the user over the newer one.
let authChangeSeq = 0;
let lastPublishedSeq = 0;

// How long a page load will wait on the SDK before rendering without a verdict.
// Shorter than loadSupabaseSdk's full retry budget on purpose: the retries
// continue in the background and repaint the nav if they succeed.
const SDK_WAIT_MS = 3500;

// Read at import, before the SDK exists: it consumes and clears the auth
// redirect hash while it starts. A password reset (`type=recovery`) or an
// account invite (`type=invite`, #332) both land on the set-new-password view.
const LANDING_HASH = globalThis.window?.location?.hash || '';
const LANDING_TYPE = LANDING_HASH.match(/type=(recovery|invite)/)?.[1] || null;
const LANDING_TOKEN = LANDING_HASH.match(/access_token=([^&]+)/)?.[1] || null;

// An auth redirect that failed (a cancelled Discord sign-in or Connect Discord,
// an expired email link) lands with error params in the query and the hash
// (#556). The SDK reads them when it starts and signs the user out, which a
// cancelled Connect Discord must not do, so they leave the URL here, before
// any SDK exists. setupAuthListeners shows the message.
const LANDING_ERROR = takeLandingError();

function takeLandingError() {
  const loc = globalThis.window?.location;
  const message = new URLSearchParams(loc?.search).get('error_description')
    || new URLSearchParams(loc?.hash?.slice(1)).get('error_description');
  if (!message) return null;
  const url = new URL(loc.href);
  for (const key of ['error', 'error_code', 'error_description']) url.searchParams.delete(key);
  url.hash = '';
  window.history.replaceState(null, '', url);
  return message;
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

    // Get initial session. Reaching this point is the verdict — a session or
    // a definite absence of one — regardless of which branch follows.
    const { data: { session } } = await supabase.auth.getSession();
    authResolved = true;
    let sessionUserId = session?.user?.id ?? null;
    wasLoggedOut = !session?.user;

    // Register before the claim: sign-out while startup waits must invalidate
    // that pending session too. Only identity changes cancel pending handlers;
    // a token refresh must not swallow sign-in sync or password recovery.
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
      if (event === 'PASSWORD_RECOVERY') wasLoggedOut = false;
      const version = authChangeVersion;
      const seq = ++authChangeSeq;
      setTimeout(() => {
        handleAuthChange(event, nextSession, version, seq).catch(err => console.error('Auth change failed:', err));
      }, 0);
    });

    // Supabase processes the recovery/invite token from the URL hash at client
    // creation, which can finish before the listener above registers — use the
    // hash captured at import so the set-password dialog opens either way,
    // and before the sync so nothing ahead of it can stall it. Only when the
    // session came from that link: a dead link clicked while someone else is
    // signed in must not ask them for a new password.
    if (LANDING_TYPE && LANDING_TOKEN && session?.access_token === LANDING_TOKEN) {
      wasLoggedOut = false;
      openPasswordRecovery(LANDING_TYPE === 'invite');
    }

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

  // Password-reset email link: the user lands with a recovery session and
  // must be prompted for a new password, or reset appears broken.
  if (event === 'PASSWORD_RECOVERY') {
    wasLoggedOut = false; // recovery session signs the user in — skip the SIGNED_IN reload
    openPasswordRecovery();
    return;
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
  try {
    await initAuth();
  } catch (err) {
    console.error('Auth init failed:', err);
  }
  setupAuthListeners();
}

// Load the SDK on demand and run init. Anonymous visitors don't get the SDK
// at page load (layout.js only eager-loads it when a stored session exists),
// so auth entry points must ensure it before calling getSupabase().
export function ensureAuthReady() {
  loadSupabaseSdk();
  return initAuth();
}

// Sign up with email/password
export async function signUp(email, password) {
  await ensureAuthReady();
  const supabase = getSupabase();
  if (!supabase) throw new Error('Supabase not configured');

  const { data, error } = await supabase.auth.signUp({
    email,
    password,
    options: { emailRedirectTo: window.location.origin }
  });

  if (error) throw error;
  return data;
}

// Sign in with email/password
export async function signIn(email, password) {
  await ensureAuthReady();
  const supabase = getSupabase();
  if (!supabase) throw new Error('Supabase not configured');

  const { data, error } = await supabase.auth.signInWithPassword({
    email,
    password
  });

  if (error) throw error;
  return data;
}

// Discord sends the user back to this page, signed in (#556), query and all:
// gallery.html picks its view from it. Supabase sends them to the Site URL
// instead when the page isn't on its Redirect URLs list.
function returnUrl() {
  return window.location.origin + window.location.pathname + window.location.search;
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

// Deletes the signed-in account (/api/account-delete). This browser's PRISMs stay.
export async function deleteAccount() {
  const supabase = getSupabase();
  const { data: { session } = {} } = await supabase?.auth.getSession() || { data: {} };
  if (!session) throw new Error('Please sign in first.');
  let failure = 'Your account could not be deleted. Try again, or email prismmtg@gmail.com.';
  let response;
  try {
    response = await fetch('/api/account-delete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${session.access_token}` },
      body: JSON.stringify({ confirm: 'DELETE' }),
      signal: AbortSignal.timeout(30000)
    });
    if (!response.ok) failure = (await response.json().catch(() => ({}))).error || failure;
  } catch { /* no answer: the check below says whether it finished */ }
  if (!response?.ok) {
    // A lost response, or a retry after one: the account may already be gone.
    const { error } = await supabase.auth.getUser();
    if (error?.code !== 'user_not_found') throw new Error(failure);
  }
  forgetSyncHistory();
  // The account is gone, so only the local session is left to drop.
  await supabase.auth.signOut({ scope: 'local' });
}

// Send password reset email
export async function resetPassword(email) {
  await ensureAuthReady();
  const supabase = getSupabase();
  if (!supabase) throw new Error('Supabase not configured');

  const { error } = await supabase.auth.resetPasswordForEmail(email, {
    redirectTo: window.location.origin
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

// Show specific auth view
function showAuthView(viewName) {
  const loginView = document.getElementById('auth-login-view');
  const signupView = document.getElementById('auth-signup-view');
  const forgotView = document.getElementById('auth-forgot-view');
  const recoveryView = document.getElementById('auth-recovery-view');
  const dialogTitle = document.getElementById('auth-dialog-title');

  // Hide all views
  if (loginView) loginView.style.display = 'none';
  if (signupView) signupView.style.display = 'none';
  if (forgotView) forgotView.style.display = 'none';
  if (recoveryView) recoveryView.style.display = 'none';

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
      if (dialogTitle) dialogTitle.textContent = 'Set a New Password';
      break;
  }

  // Clear any error/success messages
  clearAuthMessages();
}

// Open the auth dialog on the set-new-password view (password-reset or invite landing)
function openPasswordRecovery(invited = false) {
  const dialog = document.getElementById('auth-dialog');
  if (!dialog) return;
  showAuthView('recovery');
  const intro = document.getElementById('recovery-intro');
  if (intro) {
    intro.textContent = invited
      ? 'You were invited to PRISM. Choose a password so you can sign in again later.'
      : 'You followed a password reset link. Choose a new password to finish.';
  }
  dialog.setAttribute('open', '');
}

// Clear all error and success messages
function clearAuthMessages() {
  const errorEls = document.querySelectorAll('#login-error, #signup-error, #forgot-error, #recovery-error');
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
    loginBtn.addEventListener('click', () => {
      // Warm the lazily-loaded SDK while the user types credentials
      ensureAuthReady();
      const dialog = document.getElementById('auth-dialog');
      if (dialog) {
        showAuthView('login');
        dialog.setAttribute('open', '');
      }
    });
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
      const errorEl = document.getElementById('login-error');

      try {
        if (submitBtn) submitBtn.loading = true;
        if (errorEl) errorEl.hidden = true;

        await signIn(email, password);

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
      const password = document.getElementById('signup-password')?.value;
      const submitBtn = document.getElementById('btn-signup-submit');
      const errorEl = document.getElementById('signup-error');
      const successEl = document.getElementById('signup-success');

      try {
        if (submitBtn) submitBtn.loading = true;
        if (errorEl) errorEl.hidden = true;
        if (successEl) successEl.hidden = true;

        await signUp(email, password);
        logToSupabase('info', 'user_signed_up');

        // Show success message
        if (successEl) {
          successEl.textContent = 'Check your email to confirm your account!';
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
      const errorEl = document.getElementById('forgot-error');
      const successEl = document.getElementById('forgot-success');

      try {
        if (submitBtn) submitBtn.loading = true;
        if (errorEl) errorEl.hidden = true;
        if (successEl) successEl.hidden = true;

        await resetPassword(email);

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

  // Set-new-password form (password-reset landing)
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

        await updatePassword(password);
        logToSupabase('info', 'password_recovered');

        if (successEl) {
          successEl.textContent = 'Password updated. You are signed in.';
          successEl.hidden = false;
        }

        // Let the confirmation register, then close the dialog
        setTimeout(() => {
          document.getElementById('auth-dialog')?.removeAttribute('open');
        }, 1500);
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
  showAuthView('login');
  const errorEl = document.getElementById('login-error');
  if (errorEl) {
    errorEl.textContent = message;
    errorEl.hidden = false;
  }
  document.getElementById('auth-dialog')?.setAttribute('open', '');
}
