/**
 * Stripe REST calls shared by checkout, the webhook and account deletion.
 * Plain .js beside stripe-helpers.js for the same reason (see there).
 */

// Throws on a non-2xx, with Stripe's error object on `stripeError` so callers can branch on code/param.
export async function stripeRequest(method, path, params) {
  const key = globalThis.Deno.env.get('STRIPE_SECRET_KEY');
  if (!key) throw new Error('STRIPE_SECRET_KEY is not set');
  const res = await fetch(`https://api.stripe.com/v1/${path}`, {
    method,
    headers: { 'Authorization': `Bearer ${key}` },
    ...(params ? { body: new URLSearchParams(params) } : {}),
  });
  const data = await res.json();
  if (!res.ok) {
    console.error(`Stripe ${method} ${path} error:`, res.status, JSON.stringify(data?.error || data));
    throw Object.assign(new Error(data?.error?.message || `Stripe API error ${res.status}`), { stripeError: data?.error });
  }
  return data;
}

// Cancels now, unprorated. Does nothing to a subscription that has already ended, so it is safe to repeat.
export async function cancelSubscription(sub) {
  if (sub.status === 'canceled' || sub.status === 'incomplete_expired') return;
  await stripeRequest('DELETE', `subscriptions/${sub.id}`);
}
