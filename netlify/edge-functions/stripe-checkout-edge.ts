/**
 * Netlify Edge Function: Stripe Checkout session creation
 * Runs on Deno at the edge.
 *
 * POST { returnUrl, period?: 'month' | 'year' } with a Supabase access token.
 * Creates (or reuses) a Stripe customer for the user, starts a subscription-
 * mode Checkout session, and returns { url } for the client to redirect to.
 *
 * Env (Netlify dashboard): STRIPE_SECRET_KEY, STRIPE_PRICE_ID, STRIPE_ANNUAL_PRICE_ID,
 * SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY.
 */

import { isLiveKey, isMissingCustomer, missingEnv, safeReturnPath } from './lib/stripe-helpers.js';
import { stripeRequest } from './lib/stripe-api.js';
import { corsHelpers } from './lib/cors.js';

const { getCorsHeaders, jsonResponse } = corsHelpers({ allowMethods: 'POST, OPTIONS', allowHeaders: 'Content-Type, Authorization' });

function serviceHeaders(): Record<string, string> {
  const key = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || '';
  return {
    'apikey': key,
    'Authorization': `Bearer ${key}`,
    'Content-Type': 'application/json',
  };
}

// Create a Stripe customer for the user and store its id, only while there is
// none yet or, with staleId, while the row still holds staleId. If a concurrent
// checkout stored one first, that winner's id is returned instead, so every
// session lands on the customer the webhook will resolve. Returns null when
// the id could not be stored or read back.
async function createCustomer(
  supabaseUrl: string,
  user: { id: string; email?: string },
  staleId?: string
): Promise<string | null> {
  const customer = await stripeRequest('POST', 'customers', {
    'email': user.email || '',
    'metadata[supabase_user_id]': user.id,
  });
  const customerId = customer.id as string;
  const storeRes = staleId
    ? await fetch(
        `${supabaseUrl}/rest/v1/stripe_customers?user_id=eq.${user.id}&stripe_customer_id=eq.${encodeURIComponent(staleId)}`,
        {
          method: 'PATCH',
          headers: { ...serviceHeaders(), 'Prefer': 'return=representation' },
          body: JSON.stringify({ stripe_customer_id: customerId }),
        }
      )
    : await fetch(`${supabaseUrl}/rest/v1/stripe_customers`, {
        method: 'POST',
        headers: { ...serviceHeaders(), 'Prefer': 'resolution=ignore-duplicates,return=representation' },
        body: JSON.stringify({ user_id: user.id, stripe_customer_id: customerId }),
      });
  if (!storeRes.ok) {
    console.error('Failed to store stripe customer:', storeRes.status, await storeRes.text());
    return null;
  }
  if ((await storeRes.json()).length > 0) return customerId;

  // A concurrent checkout stored its customer first. The customer just created has nothing attached.
  const winnerRes = await fetch(
    `${supabaseUrl}/rest/v1/stripe_customers?user_id=eq.${user.id}&select=stripe_customer_id`,
    { headers: serviceHeaders() }
  );
  if (!winnerRes.ok) {
    console.error('Failed to look up stripe customer:', winnerRes.status, await winnerRes.text());
    return null;
  }
  return (await winnerRes.json())[0]?.stripe_customer_id ?? null;
}

export default async function handler(request: Request): Promise<Response> {
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: getCorsHeaders(request) });
  }
  if (request.method !== 'POST') {
    return jsonResponse(request, 405, { error: 'Method not allowed' });
  }

  const missing = missingEnv(
    ['SUPABASE_URL', 'STRIPE_PRICE_ID', 'STRIPE_SECRET_KEY', 'SUPABASE_SERVICE_ROLE_KEY'],
    (name: string) => Deno.env.get(name)
  );
  if (missing.length > 0) {
    console.error(`Stripe checkout: missing env vars: ${missing.join(', ')}`);
    return jsonResponse(request, 500, { error: 'Payments are not configured' });
  }
  const supabaseUrl = Deno.env.get('SUPABASE_URL') as string;
  const priceId = Deno.env.get('STRIPE_PRICE_ID') as string;

  try {
    // Verify the caller's Supabase session
    const token = request.headers.get('authorization')?.replace(/^Bearer\s+/i, '');
    if (!token) {
      return jsonResponse(request, 401, { error: 'Not signed in' });
    }
    const userRes = await fetch(`${supabaseUrl}/auth/v1/user`, {
      headers: { 'apikey': Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || '', 'Authorization': `Bearer ${token}` }
    });
    if (!userRes.ok) {
      return jsonResponse(request, 401, { error: 'Invalid session' });
    }
    const user = await userRes.json();

    const body = await request.json().catch(() => ({}));
    const period = body?.period ?? 'month';
    if (!['month', 'year'].includes(period)) {
      return jsonResponse(request, 400, { error: 'Choose monthly or yearly billing.' });
    }
    const selectedPriceId = period === 'year' ? Deno.env.get('STRIPE_ANNUAL_PRICE_ID') : priceId;
    if (!selectedPriceId) {
      return jsonResponse(request, 503, { error: 'Yearly billing is not available yet. Please choose monthly billing.' });
    }
    const returnPath = safeReturnPath(body?.returnUrl) || '/profile.html';
    const siteOrigin = new URL(request.url).origin;

    // Refuse a second subscription (#436): `subscriptions` holds one row per
    // user, so cancelling either of two would write `canceled` over the row
    // while the other still bills. Same statuses is_entitled() counts.
    const subRes = await fetch(
      `${supabaseUrl}/rest/v1/subscriptions?user_id=eq.${user.id}&select=status`,
      { headers: serviceHeaders() }
    );
    if (!subRes.ok) {
      // Must not fall through to "no subscription": that starts the second one.
      console.error('Failed to look up subscription:', subRes.status, await subRes.text());
      return jsonResponse(request, 500, { error: 'Failed to start checkout' });
    }
    const liveStatuses = ['active', 'trialing', 'past_due', 'unpaid'];
    if (liveStatuses.includes((await subRes.json())[0]?.status)) {
      return jsonResponse(request, 409, { error: 'You already have a Membership. You can manage it from your profile.' });
    }

    // A running 1-year code (#574) already is a Membership, so don't charge for
    // a second one. A 404 is the table not being applied yet: no codes exist.
    const yearRes = await fetch(
      `${supabaseUrl}/rest/v1/year_codes?redeemed_by=eq.${user.id}&ends_at=gt.${new Date().toISOString()}&select=ends_at&limit=1`,
      { headers: serviceHeaders() }
    );
    if (!yearRes.ok && yearRes.status !== 404) {
      console.error('Failed to look up 1-year codes:', yearRes.status, await yearRes.text());
      return jsonResponse(request, 500, { error: 'Failed to start checkout' });
    }
    if (yearRes.ok && (await yearRes.json()).length > 0) {
      return jsonResponse(request, 409, { error: 'You already have a Membership from a 1-year code. You can join once it ends. Your profile shows the date.' });
    }

    // Reuse the user's Stripe customer, or create one
    const lookupRes = await fetch(
      `${supabaseUrl}/rest/v1/stripe_customers?user_id=eq.${user.id}&select=stripe_customer_id`,
      { headers: serviceHeaders() }
    );
    if (!lookupRes.ok) {
      // Must not fall through to "no customer": that would create a second
      // Stripe customer and overwrite the stored id, orphaning the original
      // (and any subscription attached to it).
      console.error('Failed to look up stripe customer:', lookupRes.status, await lookupRes.text());
      return jsonResponse(request, 500, { error: 'Failed to start checkout' });
    }
    const rows = await lookupRes.json();
    let customerId = rows[0]?.stripe_customer_id;

    if (!customerId) {
      customerId = await createCustomer(supabaseUrl, user);
      if (!customerId) return jsonResponse(request, 500, { error: 'Failed to start checkout' });
    }

    const startSession = (customer: string) => stripeRequest('POST', 'checkout/sessions', {
      'mode': 'subscription',
      'customer': customer,
      'client_reference_id': user.id,
      'line_items[0][price]': selectedPriceId,
      'line_items[0][quantity]': '1',
      'success_url': `${siteOrigin}${returnPath}?checkout=success`,
      'cancel_url': `${siteOrigin}${returnPath}?checkout=cancel`,
    });

    let session;
    try {
      session = await startSession(customerId);
    } catch (error) {
      if (!isLiveKey(Deno.env.get('STRIPE_SECRET_KEY')) || !isMissingCustomer((error as { stripeError?: unknown }).stripeError)) throw error;
      // The stored id does not exist under this live key (#258), so overwriting it
      // orphans nothing — unlike the lookup failure above. Under a sandbox key it
      // may be a live customer, so it is kept. Retry once only.
      const staleId = customerId;
      customerId = await createCustomer(supabaseUrl, user, staleId);
      if (!customerId) return jsonResponse(request, 500, { error: 'Failed to start checkout' });
      console.warn(`Replaced stale stripe customer ${staleId} with ${customerId} for user ${user.id}`);
      session = await startSession(customerId);
    }

    return jsonResponse(request, 200, { url: session.url });
  } catch (error) {
    console.error('Stripe checkout error:', error);
    return jsonResponse(request, 500, { error: 'Failed to start checkout' });
  }
}

export const config = {
  path: '/api/stripe-checkout'
};
