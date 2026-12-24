/**
 * Billing — Stripe subscription plumbing.
 *
 * Reads subscription state that the stripe-webhook edge function writes into
 * Supabase (RLS scopes reads to the signed-in user's own row). Nothing here
 * enforces anything: the server gate is RLS via is_entitled(). isEntitled() and
 * isPaymentEnforced() are reads for UI that follows entitlement or the flag.
 */

import { getSupabase, postSignedIn, SUPABASE_URL, SUPABASE_ANON_KEY } from './supabase-client.js';

let enforcementCache = null;
let entitlementCache = null;
let entitlementClears = 0;

/**
 * Whether the app should enforce payment at all. Reads the app_config
 * 'payment_enforcement' row (publicly readable). Defaults to false on any
 * error so billing problems can never lock users out.
 */
export async function isPaymentEnforced() {
  if (enforcementCache !== null) return enforcementCache;
  try {
    const client = getSupabase();
    if (!client) {
      enforcementCache = await readPublicConfig('payment_enforcement') === true;
      return enforcementCache;
    }
    const { data } = await client
      .from('app_config')
      .select('value')
      .eq('key', 'payment_enforcement')
      .maybeSingle();
    enforcementCache = data?.value === true;
  } catch {
    enforcementCache = false;
  }
  return enforcementCache;
}

// Public config stays available without loading the auth SDK for visitors.
async function readPublicConfig(key) {
  const response = await fetch(`${SUPABASE_URL}/rest/v1/app_config?key=eq.${key}&select=value`, {
    headers: { apikey: SUPABASE_ANON_KEY },
    signal: AbortSignal.timeout(5000)
  });
  if (!response.ok) return null;
  const rows = await response.json();
  return rows[0]?.value ?? null;
}

/**
 * Whether any Membership entry point should show at all: the PRISM_DEBUG
 * rehearsal flag, or real enforcement. Shared by build.html's drawer trigger
 * and profile.html's Subscription section so the two can't drift apart.
 */
export async function isMembershipDrawerAvailable() {
  let debug = false;
  try { debug = !!localStorage.getItem('PRISM_DEBUG'); } catch { /* private mode */ }
  return debug || await isPaymentEnforced();
}

/**
 * The signed-in user's subscription row, or null. RLS returns only their own.
 */
export async function getSubscription() {
  try {
    const client = getSupabase();
    if (!client) return null;
    const { data } = await client.from('subscriptions').select('*').maybeSingle();
    return data || null;
  } catch {
    return null;
  }
}

/**
 * Whether the signed-in user is entitled to Membership. One source-blind read:
 * the RPC folds in Founder rows, subscription status and the enforcement flag,
 * so the client never assembles the answer itself. A Founder has no
 * subscriptions row at all — deriving entitlement from that row told a
 * permanently-entitled user they were not a member.
 *
 * Fails OPEN — a wrong "no" walls a paying member, a wrong "yes" costs one
 * confusing refusal from the server, which is the real gate either way. The
 * open answer is deliberately not cached, so a transient failure does not pin
 * the answer for the page's lifetime (isPaymentEnforced() caches its default
 * because it reads global config, not per-user state).
 */
export async function isEntitled() {
  if (entitlementCache !== null) return entitlementCache;
  const asked = entitlementClears;
  try {
    const client = getSupabase();
    if (!client) return true;
    const { data, error } = await client.rpc('is_entitled');
    // Cleared while this was in flight: the answer may be another account's, so ask again.
    if (asked !== entitlementClears) return isEntitled();
    // An overlapping check may have a real answer.
    if (error) return entitlementCache ?? true;
    // `!== false` and not `=== true`: an RPC that resolves with null/undefined
    // and no error is an absent answer, not a "no". Reading it as a "no" would
    // fail closed — and now that a "no" pauses cloud writes (#212), closed
    // means a silent write freeze for an entitled member.
    entitlementCache = data !== false;
  } catch {
    return entitlementCache ?? true;
  }
  return entitlementCache;
}

/** The server's own yes or no, or null while there is none. isEntitled() also says yes when a check fails. */
export const knownEntitlement = () => entitlementCache;

/**
 * Entitlement is per-user, so a sign-in or sign-out inside one page would
 * otherwise serve the previous user's answer. Called from notifyAuthChange().
 */
export function clearEntitlementCache() {
  entitlementClears++;
  entitlementCache = null;
}

/** A printed 1-year code (#574) has 12 characters after PRISM; a lifetime code has 8. */
export const isYearCode = code => code.toUpperCase().replace(/[^0-9A-Z]/g, '').replace(/^PRISM/, '').length === 12;

/**
 * Redeem a lifetime or 1-year code on the signed-in account. Resolves to the
 * RPC's status: 'claimed', 'yours', 'already_founder', 'used', 'invalid' or
 * 'rate_limited', and for a 1-year code also 'cancelled', 'already_member' or
 * 'already_running'. Throws when the RPC can't be reached.
 */
export async function redeemCode(code) {
  const { data, error } = await getSupabase().rpc(isYearCode(code) ? 'redeem_year_code' : 'redeem_backer_code', { p_code: code });
  if (error) throw error;
  // 'yours' too: it follows a 'claimed' whose answer was lost.
  if (data === 'claimed' || data === 'yours') clearEntitlementCache();
  return data;
}

/** When the signed-in account's 1-year code ends, or null: none running, or a Founder. */
export async function getYearMembershipEnd() {
  try {
    const { data } = await getSupabase().rpc('year_membership_ends_at');
    return data || null;
  } catch {
    return null;
  }
}

/**
 * Open Stripe's hosted billing portal (update card, switch period, cancel).
 * Throws with a user-facing message on failure.
 */
export async function openBillingPortal() {
  return redirectToStripe('/api/stripe-portal', 'Could not open the billing portal. Please try again.');
}

/**
 * Start a Stripe Checkout session and redirect to Stripe's hosted page.
 * Throws with a user-facing message on failure.
 */
export async function startCheckout(period = 'month') {
  return redirectToStripe('/api/stripe-checkout', 'Could not start checkout. Please try again.', { period });
}

// Both Stripe entry points are the same request: POST with the access token,
// get back a hosted URL, navigate there.
async function redirectToStripe(endpoint, failureMessage, options = {}) {
  const response = await postSignedIn(endpoint, { returnUrl: '/profile.html', ...options }, 15000);
  const data = await response?.json().catch(() => null);
  if (!response?.ok || !data?.url) {
    throw new Error(data?.error || failureMessage);
  }
  window.location.href = data.url;
}
