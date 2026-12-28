/**
 * Pure helpers shared by the Stripe edge functions.
 *
 * Plain .js in a subdirectory on purpose: Deno imports it directly, Node's
 * test runner imports it without type-stripping (so `npm test` still works on
 * the declared node >=18 floor), and Netlify only registers edge functions
 * from the top level of netlify/edge-functions.
 */

// Only same-site paths are allowed as checkout return targets — a full URL
// (or protocol-relative //host) could bounce the user to a foreign site
// after payment.
export function safeReturnPath(returnUrl) {
  if (typeof returnUrl !== 'string') return null;
  if (!returnUrl.startsWith('/') || returnUrl.startsWith('//')) return null;
  return returnUrl;
}

// Flatten a Stripe subscription object into a subscriptions table row.
// current_period_end lives on the subscription pre-Basil and on the first
// subscription item from API version 2025-03-31.basil onward — accept both.
// billing_interval ('month' or 'year') splits the ops Membership panel (#580).
export function subscriptionRow(sub, userId, eventCreated) {
  const item = sub.items?.data?.[0];
  const periodEnd = sub.current_period_end ?? item?.current_period_end ?? null;
  return {
    user_id: userId,
    stripe_subscription_id: sub.id,
    status: sub.status,
    price_id: item?.price?.id ?? null,
    billing_interval: item?.price?.recurring?.interval ?? null,
    current_period_end: periodEnd ? new Date(periodEnd * 1000).toISOString() : null,
    cancel_at_period_end: sub.cancel_at_period_end === true,
    updated_at: new Date(eventCreated * 1000).toISOString(),
  };
}

// Names of the required env vars that are unset or empty. Logged by the edge
// functions so a "Not configured" 500 says which variable to fix (#253).
// Names only, never values.
export function missingEnv(names, get) {
  return names.filter((name) => !get(name));
}

// True when a Stripe error says the customer id we sent does not exist under
// the current key: a test-mode id after a switch to live keys, a customer
// deleted in the dashboard, or a database restored from before a key change
// (#258). Takes the `error` object from a Stripe API response body.
export function isMissingCustomer(stripeError) {
  return stripeError?.code === 'resource_missing' && stripeError?.param === 'customer';
}

// True for a live secret or restricted key. Only a live key may treat a missing
// customer as another key's leftover (#258): previews hold a sandbox key but
// read the live database, so there a customer it can't find may be a live one.
export function isLiveKey(key) {
  return /^(sk|rk)_live_/.test(key ?? '');
}
