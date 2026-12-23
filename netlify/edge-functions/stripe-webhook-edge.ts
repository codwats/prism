/**
 * Netlify Edge Function: Stripe webhook handler
 * Runs on Deno at the edge.
 *
 * Verifies the Stripe signature on the raw body, dedupes via
 * processed_stripe_events, and writes subscription state into Supabase with
 * the service role key. updated_at on subscriptions is the Stripe event's
 * created timestamp, so out-of-order deliveries never overwrite newer state.
 *
 * Env (Netlify dashboard): STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET,
 * STRIPE_PRICE_ID, STRIPE_ANNUAL_PRICE_ID (optional), SUPABASE_URL,
 * SUPABASE_SERVICE_ROLE_KEY.
 */

import { missingEnv, subscriptionRow } from './lib/stripe-helpers.js';
import { cancelSubscription, stripeRequest } from './lib/stripe-api.js';

// deno-lint-ignore no-explicit-any
type StripeObject = Record<string, any>;

function serviceHeaders(): Record<string, string> {
  const key = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || '';
  return {
    'apikey': key,
    'Authorization': `Bearer ${key}`,
    'Content-Type': 'application/json',
  };
}

function restUrl(path: string): string {
  return `${Deno.env.get('SUPABASE_URL')}/rest/v1/${path}`;
}

async function restFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const res = await fetch(restUrl(path), {
    ...init,
    headers: { ...serviceHeaders(), ...(init.headers || {}) },
  });
  if (!res.ok) {
    throw new Error(`Supabase ${init.method || 'GET'} ${path}: ${res.status} ${await res.text()}`);
  }
  return res;
}

// Insert-if-missing, then update-only-if-older. An event older than the
// stored row matches neither branch, so late deliveries are no-ops. Event times
// are whole seconds: at a tie the end of the same subscription wins, or it would
// stay active for good.
async function upsertSubscription(row: StripeObject): Promise<void> {
  await restFetch('subscriptions', {
    method: 'POST',
    headers: { 'Prefer': 'resolution=ignore-duplicates' },
    body: JSON.stringify(row),
  });
  const at = encodeURIComponent(row.updated_at);
  const older = row.status === 'canceled'
    ? `or=(updated_at.lt."${at}",and(updated_at.eq."${at}",stripe_subscription_id.eq.${row.stripe_subscription_id}))`
    : `updated_at=lt.${at}`;
  await restFetch(
    `subscriptions?user_id=eq.${row.user_id}&${older}`,
    { method: 'PATCH', body: JSON.stringify(row) }
  );
}

async function findUserByCustomer(customerId: string): Promise<string | null> {
  const res = await restFetch(`stripe_customers?stripe_customer_id=eq.${encodeURIComponent(customerId)}&select=user_id`);
  const rows = await res.json();
  return rows[0]?.user_id ?? null;
}

// True only when Auth itself says the account does not exist; any other answer is not proof.
async function accountIsGone(userId: string): Promise<boolean> {
  const res = await fetch(`${Deno.env.get('SUPABASE_URL')}/auth/v1/admin/users/${encodeURIComponent(userId)}`, { headers: serviceHeaders() });
  return res.status === 404 && (await res.json()).error_code === 'user_not_found';
}

// A Checkout paid while its account was being deleted, or after: nobody can use
// or cancel that Membership, so end it and return the money. Safe to repeat, so
// a failure can answer 500 and let Stripe retry.
async function undoCheckout(session: StripeObject): Promise<void> {
  await cancelSubscription(await stripeRequest('GET', `subscriptions/${session.subscription}`));
  const charges = await stripeRequest('GET', `charges?customer=${encodeURIComponent(session.customer)}&created[gte]=${session.created}&limit=100`);
  for (const charge of charges.data) {
    if (charge.paid && !charge.refunded) await stripeRequest('POST', 'refunds', { charge: charge.id });
  }
}

export async function handleEvent(event: StripeObject): Promise<void> {
  const obj: StripeObject = event.data.object;

  switch (event.type) {
    case 'checkout.session.completed': {
      const userId = obj.client_reference_id;
      const customerId = obj.customer;
      if (!userId || !customerId || !obj.subscription) {
        console.error('checkout.session.completed missing client_reference_id, customer or subscription:', event.id);
        return;
      }
      // Fetch the live subscription — the session object doesn't carry
      // status/price/period, and this also makes the write order-proof.
      const sub = await stripeRequest('GET', `subscriptions/${obj.subscription}?expand[]=customer`);
      // On a Payment Link the buyer picks client_reference_id. Only a customer
      // that /api/stripe-checkout made names its user, and no buyer can set that.
      if (sub.customer?.metadata?.supabase_user_id !== userId) {
        console.error(`Checkout not started by PRISM (event ${event.id}) — skipping`);
        return;
      }
      // Our own checkout on another price is a config mistake after a payment:
      // fail, so Stripe retries and reports it.
      const priceId = sub.items?.data?.[0]?.price?.id;
      if (!priceId || ![Deno.env.get('STRIPE_PRICE_ID'), Deno.env.get('STRIPE_ANNUAL_PRICE_ID')].includes(priceId)) {
        throw new Error(`Price ${priceId} is not a configured Membership price`);
      }
      try {
        await restFetch('stripe_customers', {
          method: 'POST',
          headers: { 'Prefer': 'resolution=merge-duplicates' },
          body: JSON.stringify({ user_id: userId, stripe_customer_id: customerId }),
        });
      } catch (error) {
        // The foreign key refuses a deleted account.
        if (!await accountIsGone(userId)) throw error;
        await undoCheckout(obj);
        return;
      }
      await upsertSubscription(subscriptionRow(sub, userId, event.created));
      return;
    }

    case 'customer.subscription.updated':
    case 'customer.subscription.deleted':
    case 'customer.subscription.paused':
    case 'customer.subscription.resumed': {
      // Stripe sets status to 'canceled' on the deleted event's object and
      // 'paused' on the paused one; is_entitled() doesn't count 'paused' (#203).
      const userId = await findUserByCustomer(obj.customer);
      if (!userId) {
        console.error(`No stripe_customers row for ${obj.customer} (event ${event.id}) — skipping`);
        return;
      }
      await upsertSubscription(subscriptionRow(obj, userId, event.created));
      return;
    }

    default:
      // invoice.payment_failed lands here on purpose (#434): it can't say which subscription failed, and past_due arrives via customer.subscription.updated.
      console.log('Unhandled Stripe event type:', event.type);
  }
}

export default async function handler(request: Request): Promise<Response> {
  if (request.method !== 'POST') {
    return new Response('Method not allowed', { status: 405 });
  }

  const missing = missingEnv(
    ['STRIPE_WEBHOOK_SECRET', 'STRIPE_SECRET_KEY', 'STRIPE_PRICE_ID', 'SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY'],
    (name) => Deno.env.get(name)
  );
  if (missing.length > 0) {
    console.error(`Stripe webhook: missing env vars: ${missing.join(', ')}`);
    return new Response('Not configured', { status: 500 });
  }
  const webhookSecret = Deno.env.get('STRIPE_WEBHOOK_SECRET') as string;

  // Signature verification on the raw body, before anything else.
  const signature = request.headers.get('stripe-signature');
  const rawBody = await request.text();
  let event: StripeObject;
  try {
    // Dynamic import keeps this module loadable outside Deno (unit tests).
    const { default: Stripe } = await import('https://esm.sh/stripe@18.5.0?target=denonext');
    const stripe = new Stripe(Deno.env.get('STRIPE_SECRET_KEY') as string);
    event = await stripe.webhooks.constructEventAsync(
      rawBody,
      signature || '',
      webhookSecret,
      undefined,
      Stripe.createSubtleCryptoProvider()
    );
  } catch (err) {
    // Message only: Stripe's error object carries the whole event payload,
    // customer name and address included, and logs outlive the request.
    console.error('Stripe webhook signature verification failed:', (err as Error).message);
    return new Response('Invalid signature', { status: 400 });
  }

  try {
    // Idempotency: exit early on a redelivered event id.
    const dupRes = await restFetch(`processed_stripe_events?event_id=eq.${encodeURIComponent(event.id)}&select=event_id`);
    if ((await dupRes.json()).length > 0) {
      return new Response(JSON.stringify({ received: true, duplicate: true }), { status: 200 });
    }

    await handleEvent(event);

    // Record only after successful processing — a failure returns non-2xx,
    // Stripe retries, and the retry is not treated as a duplicate.
    await restFetch('processed_stripe_events', {
      method: 'POST',
      headers: { 'Prefer': 'resolution=ignore-duplicates' },
      body: JSON.stringify({ event_id: event.id }),
    });

    return new Response(JSON.stringify({ received: true }), { status: 200 });
  } catch (err) {
    console.error(`Stripe webhook processing failed (event ${event.id}):`, err);
    return new Response('Processing failed', { status: 500 });
  }
}

export const config = {
  path: '/api/stripe-webhook'
};
