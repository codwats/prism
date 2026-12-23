import test from 'node:test';
import assert from 'node:assert/strict';
// Older supported Node versions run the JS suite; native TypeScript support
// additionally exercises the real Netlify endpoint without a transpiler.
const handler = process.features.typescript
  ? (await import('../netlify/edge-functions/stripe-checkout-edge.ts')).default
  : null;
const endpointTest = (name, fn) => test(name, { skip: !handler && 'Needs Node with native TypeScript support' }, fn);

const env = {
  SUPABASE_URL: 'https://db.example', SUPABASE_SERVICE_ROLE_KEY: 'test-service-key',
  STRIPE_SECRET_KEY: 'test-stripe-key', STRIPE_PRICE_ID: 'price_month', STRIPE_ANNUAL_PRICE_ID: 'price_year'
};

// staleCustomer: Stripe doesn't know the stored cus_existing under this key (#258).
async function checkout(t, body, annualPrice = 'price_year', subscriptions = Response.json([]), { stripeKey = env.STRIPE_SECRET_KEY, staleCustomer = false, years = Response.json([]), firstCheckout } = {}) {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, options = {}) => {
    requests.push({ url: String(url), options });
    if (String(url).endsWith('/auth/v1/user')) return Response.json({ id: 'u1' });
    if (String(url).includes('/subscriptions?')) return subscriptions;
    if (String(url).includes('/year_codes?')) return years;
    // firstCheckout: no stored customer at first; its value is what the insert returns.
    if (firstCheckout && String(url).endsWith('/stripe_customers')) return Response.json(firstCheckout, { status: 201 });
    if (firstCheckout && String(url).includes('/stripe_customers?') && !requests.some(r => r.options.method === 'POST')) return Response.json([]);
    if (String(url).includes('/stripe_customers?')) return Response.json([{ stripe_customer_id: 'cus_existing' }]);
    if (String(url) === 'https://api.stripe.com/v1/customers') return Response.json({ id: 'cus_new' });
    if (String(url) === 'https://api.stripe.com/v1/checkout/sessions') {
      if (staleCustomer && new URLSearchParams(options.body).get('customer') === 'cus_existing') {
        return Response.json({ error: { code: 'resource_missing', param: 'customer' } }, { status: 400 });
      }
      return Response.json({ url: 'https://checkout.stripe.com/test-session' });
    }
    throw new Error(`Unexpected request: ${url}`);
  });
  const previous = globalThis.Deno;
  globalThis.Deno = { env: { get: key => ({ ...env, STRIPE_SECRET_KEY: stripeKey, STRIPE_ANNUAL_PRICE_ID: annualPrice })[key] } };
  t.after(() => { globalThis.Deno = previous; });
  const response = await handler(new Request('https://prism.example/api/stripe-checkout', {
    method: 'POST', headers: { authorization: 'Bearer test-user-token' }, body: JSON.stringify(body)
  }));
  return { response, requests };
}

for (const [period, price] of [['month', 'price_month'], ['year', 'price_year'], [undefined, 'price_month']]) {
  endpointTest(`checkout uses the configured ${price} for ${period ?? 'legacy'} requests`, async t => {
    const { response, requests } = await checkout(t, { period });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).url, 'https://checkout.stripe.com/test-session');
    const sent = new URLSearchParams(requests.at(-1).options.body);
    assert.equal(sent.get('line_items[0][price]'), price);
    assert.equal(sent.get('customer'), 'cus_existing');
  });
}

endpointTest('an unavailable yearly price never silently charges monthly or creates a customer', async t => {
  const { response, requests } = await checkout(t, { period: 'year' }, null);
  assert.equal(response.status, 503);
  assert.match((await response.json()).error, /Yearly billing is not available/);
  assert.equal(requests.length, 1);
});

endpointTest('an unrecognized billing period never reaches Stripe', async t => {
  const { response, requests } = await checkout(t, { period: 'week' });
  assert.equal(response.status, 400);
  assert.equal(requests.length, 1);
});

const reachedStripe = requests => requests.some(r => r.url.startsWith('https://api.stripe.com'));

endpointTest('a caller with an active Membership is refused before Stripe is reached', async t => {
  const { response, requests } = await checkout(t, {}, undefined, Response.json([{ status: 'active' }]));
  assert.equal(response.status, 409);
  assert.match((await response.json()).error, /already have a Membership.*profile/i);
  assert.equal(reachedStripe(requests), false);
});

for (const status of ['trialing', 'past_due', 'unpaid']) {
  endpointTest(`a ${status} Membership is refused like an active one`, async t => {
    const { response, requests } = await checkout(t, {}, undefined, Response.json([{ status }]));
    assert.equal(response.status, 409);
    assert.equal(reachedStripe(requests), false);
  });
}

for (const status of ['canceled', 'incomplete', 'incomplete_expired', 'paused']) {
  endpointTest(`a ${status} Membership row does not block a rejoin`, async t => {
    const { response } = await checkout(t, {}, undefined, Response.json([{ status }]));
    assert.equal(response.status, 200);
    assert.equal((await response.json()).url, 'https://checkout.stripe.com/test-session');
  });
}

endpointTest('a failed Membership lookup answers 500 without reaching Stripe', async t => {
  const { response, requests } = await checkout(t, {}, undefined, Response.json({ message: 'down' }, { status: 503 }));
  assert.equal(response.status, 500);
  assert.equal(reachedStripe(requests), false);
});

endpointTest('a running 1-year code is refused before Stripe is reached (#574)', async t => {
  const { response, requests } = await checkout(t, {}, undefined, undefined, { years: Response.json([{ ends_at: '2027-12-21T00:00:00+00:00' }]) });
  assert.equal(response.status, 409);
  assert.match((await response.json()).error, /1-year code/);
  assert.equal(reachedStripe(requests), false);
  const lookup = new URL(requests.find(r => r.url.includes('/year_codes?')).url).searchParams;
  assert.equal(lookup.get('redeemed_by'), 'eq.u1');
  assert.ok(Math.abs(new Date(lookup.get('ends_at').replace('gt.', '')) - Date.now()) < 60_000, 'only a year still running counts');
});

endpointTest('checkout still works before the 1-year code table is applied', async t => {
  const missing = Response.json({ code: 'PGRST205', message: 'no table' }, { status: 404 });
  const { response } = await checkout(t, {}, undefined, undefined, { years: missing });
  assert.equal(response.status, 200);
});

endpointTest('a failed 1-year code lookup answers 500 without reaching Stripe', async t => {
  t.mock.method(console, 'error', () => {});
  const { response, requests } = await checkout(t, {}, undefined, undefined, { years: Response.json({ message: 'down' }, { status: 503 }) });
  assert.equal(response.status, 500);
  assert.equal(reachedStripe(requests), false);
});

endpointTest('a live key replaces a stored customer it cannot find (#258)', async t => {
  t.mock.method(console, 'error', () => {});
  t.mock.method(console, 'warn', () => {});
  const { response, requests } = await checkout(t, {}, undefined, undefined, { stripeKey: 'sk_live_x', staleCustomer: true });
  assert.equal(response.status, 200);
  assert.ok(requests.some(r => r.options.method === 'PATCH' && r.url.includes('/stripe_customers?')));
  assert.equal(new URLSearchParams(requests.at(-1).options.body).get('customer'), 'cus_new');
});

endpointTest('a sandbox key keeps a stored customer it cannot find: on a preview it may be live', async t => {
  t.mock.method(console, 'error', () => {});
  const { response, requests } = await checkout(t, {}, undefined, undefined, { stripeKey: 'sk_test_x', staleCustomer: true });
  assert.equal(response.status, 500);
  assert.equal(requests.some(r => r.options.method === 'PATCH' || r.url === 'https://api.stripe.com/v1/customers'), false);
});

for (const [name, stored, used] of [
  ['a first checkout uses the customer it stored', [{ user_id: 'u1', stripe_customer_id: 'cus_new' }], 'cus_new'],
  ['of two first checkouts at once, the later one uses the customer already stored', [], 'cus_existing'],
]) {
  endpointTest(name, async t => {
    const { response, requests } = await checkout(t, {}, undefined, undefined, { firstCheckout: stored });
    assert.equal(response.status, 200);
    const insert = requests.find(r => r.url.endsWith('/stripe_customers'));
    assert.equal(insert.options.headers.Prefer, 'resolution=ignore-duplicates,return=representation');
    assert.equal(new URLSearchParams(requests.at(-1).options.body).get('customer'), used);
  });
}
