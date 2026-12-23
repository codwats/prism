import test from 'node:test';
import assert from 'node:assert/strict';
import { subscriptionRow } from '../netlify/edge-functions/lib/stripe-helpers.js';
// Skips without native TypeScript, like the checkout endpoint tests.
const handleEvent = process.features.typescript
  ? (await import('../netlify/edge-functions/stripe-webhook-edge.ts')).handleEvent
  : null;
const endpointTest = (name, fn) => test(name, { skip: !process.features.typescript &&'Needs Node with native TypeScript support' }, fn);

const env = {
  SUPABASE_URL: 'https://db.example', SUPABASE_SERVICE_ROLE_KEY: 'test-service-key', STRIPE_SECRET_KEY: 'test-stripe-key',
  STRIPE_PRICE_ID: 'price_month', STRIPE_ANNUAL_PRICE_ID: 'price_year'
};
const CREATED = 1_700_000_000;
// What our checkout's customer looks like once expanded.
const CUSTOMER = { id: 'cus_1', metadata: { supabase_user_id: 'u1' } };
const sub = { id: 'sub_1', status: 'active', customer: 'cus_1', current_period_end: 1_800_000_000, cancel_at_period_end: false, items: { data: [{ price: { id: 'price_month' } }] } };

// customerRows: what stripe_customers returns; the Stripe fetch answers with `live`.
async function deliver(t, event, customerRows = [{ user_id: 'u1' }], live = { ...sub, customer: CUSTOMER }) {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, options = {}) => {
    requests.push({ url: String(url), options });
    if (String(url).includes('/stripe_customers?')) return Response.json(customerRows);
    if (String(url).startsWith('https://api.stripe.com/v1/subscriptions/')) return Response.json(live);
    return new Response(null, { status: 201 });
  });
  t.mock.method(console, 'error', () => {});
  t.mock.method(console, 'log', () => {});
  const previous = globalThis.Deno;
  globalThis.Deno = { env: { get: key => env[key] } };
  t.after(() => { globalThis.Deno = previous; });
  await handleEvent({ id: 'evt_1', created: CREATED, ...event });
  return requests;
}

const writes = requests => requests.filter(r => r.options.method === 'POST' || r.options.method === 'PATCH');
const row = subscriptionRow(sub, 'u1', CREATED);

endpointTest('checkout.session.completed stores the customer, fetches the live subscription and upserts it', async t => {
  const requests = await deliver(t, { type: 'checkout.session.completed', data: { object: { client_reference_id: 'u1', customer: 'cus_1', subscription: 'sub_1' } } });
  assert.deepEqual(requests.map(r => `${r.options.method || 'GET'} ${r.url}`), [
    'GET https://api.stripe.com/v1/subscriptions/sub_1?expand[]=customer',
    'POST https://db.example/rest/v1/stripe_customers',
    'POST https://db.example/rest/v1/subscriptions',
    `PATCH https://db.example/rest/v1/subscriptions?user_id=eq.u1&updated_at=lt.${encodeURIComponent(row.updated_at)}`,
  ]);
  assert.deepEqual(JSON.parse(requests[1].options.body), { user_id: 'u1', stripe_customer_id: 'cus_1' });
  assert.equal(requests[0].options.headers.Authorization, 'Bearer test-stripe-key');
  assert.deepEqual(JSON.parse(requests[2].options.body), row);
});

const checkout = { type: 'checkout.session.completed', data: { object: { client_reference_id: 'u1', customer: 'cus_1', subscription: 'sub_1' } } };

for (const [name, customer] of [
  ['a customer without our metadata, as a Payment Link makes', { id: 'cus_1', metadata: {} }],
  ['a customer that belongs to another user', { id: 'cus_1', metadata: { supabase_user_id: 'u2' } }],
  ['a deleted customer', { id: 'cus_1', deleted: true }],
]) {
  endpointTest(`a completed checkout on ${name} writes nothing`, async t => {
    assert.deepEqual(writes(await deliver(t, checkout, undefined, { ...sub, customer })), []);
  });
}

endpointTest('a one-time payment that names a user writes nothing', async t => {
  assert.deepEqual(await deliver(t, { ...checkout, data: { object: { client_reference_id: 'u1', customer: 'cus_1', subscription: null } } }), []);
});

endpointTest('our checkout on an unknown price fails before any write, so Stripe retries', async t => {
  await assert.rejects(deliver(t, checkout, undefined, { ...sub, customer: CUSTOMER, items: { data: [{ price: { id: 'price_other' } }] } }), /price_other/);
  assert.deepEqual(writes(globalThis.fetch.mock.calls.map(({ arguments: [url, options = {}] }) => ({ url, options }))), []);
});

endpointTest('a yearly checkout is stored too', async t => {
  assert.equal(writes(await deliver(t, checkout, undefined, { ...sub, customer: CUSTOMER, items: { data: [{ price: { id: 'price_year' } }] } })).length, 3);
});

for (const type of ['updated', 'deleted', 'paused', 'resumed']) {
  endpointTest(`customer.subscription.${type} upserts the row only if older than the event`, async t => {
    const requests = await deliver(t, { type: `customer.subscription.${type}`, data: { object: sub } });
    const [insert, update] = writes(requests);
    // Insert-if-missing: a stored row must never be overwritten by the insert
    assert.equal(insert.options.headers.Prefer, 'resolution=ignore-duplicates');
    assert.deepEqual(JSON.parse(insert.options.body), row);
    assert.equal(update.options.method, 'PATCH');
    assert.match(update.url, new RegExp(`user_id=eq\\.u1&updated_at=lt\\.${encodeURIComponent(row.updated_at)}$`));
    assert.deepEqual(JSON.parse(update.options.body), row);
  });
}

endpointTest('a subscription event for an unknown customer writes nothing', async t => {
  const requests = await deliver(t, { type: 'customer.subscription.updated', data: { object: sub } }, []);
  assert.equal(writes(requests).length, 0);
});

endpointTest('an unhandled event type writes nothing', async t => {
  const requests = await deliver(t, { type: 'invoice.payment_failed', data: { object: {} } });
  assert.equal(requests.length, 0);
});

// A checkout paid while or after its account was deleted.
async function deliverLate(t, { auth = [404, { error_code: 'user_not_found' }], status = 'active', charges } = {}) {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options = {}) => {
    const call = `${options.method || 'GET'} ${url}`;
    calls.push(options.body && call.includes('/refunds') ? `${call} ${options.body}` : call);
    if (call.includes('/rest/v1/stripe_customers')) return Response.json({ code: '23503' }, { status: 409 });
    if (call.includes('/auth/v1/admin/users/')) return Response.json(auth[1], { status: auth[0] });
    if (call.includes('/v1/subscriptions/')) return Response.json({ ...sub, status, customer: CUSTOMER });
    if (call.includes('/v1/charges?')) return Response.json({ data: charges });
    return Response.json({});
  });
  t.mock.method(console, 'error', () => {});
  const previous = globalThis.Deno;
  globalThis.Deno = { env: { get: key => env[key] } };
  t.after(() => { globalThis.Deno = previous; });
  const event = { id: 'evt_1', created: CREATED, type: 'checkout.session.completed', data: { object: { client_reference_id: 'u1', customer: 'cus_1', subscription: 'sub_1', created: CREATED - 60 } } };
  const error = await handleEvent(event).then(() => null, e => e);
  return { calls, error };
}

endpointTest('a checkout paid for a deleted account is cancelled and refunded', async t => {
  const { calls, error } = await deliverLate(t, { charges: [{ id: 'ch_1', paid: true, refunded: false }, { id: 'ch_declined', paid: false, refunded: false }] });
  assert.equal(error, null);
  assert.deepEqual(calls.slice(3), [
    'GET https://api.stripe.com/v1/subscriptions/sub_1',
    'DELETE https://api.stripe.com/v1/subscriptions/sub_1',
    `GET https://api.stripe.com/v1/charges?customer=cus_1&created[gte]=${CREATED - 60}&limit=100`,
    'POST https://api.stripe.com/v1/refunds charge=ch_1',
  ]);
});

endpointTest('undoing the same checkout twice cancels and refunds nothing more', async t => {
  const { calls, error } = await deliverLate(t, { status: 'canceled', charges: [{ id: 'ch_1', paid: true, refunded: true }] });
  assert.equal(error, null);
  assert.equal(calls.some(c => /^(DELETE|POST) https:\/\/api\.stripe/.test(c)), false);
});

for (const [name, auth] of [
  ['the account still exists', [200, { id: 'u1' }]],
  ['Auth is down', [500, {}]],
  ['a 404 is not about the user', [404, { message: 'no route' }]],
]) {
  endpointTest(`a failed customer write changes nothing in Stripe when ${name}`, async t => {
    const { calls, error } = await deliverLate(t, { auth });
    assert.match(error.message, /stripe_customers: 409/);
    assert.equal(calls.some(c => /^(DELETE|POST) https:\/\/api\.stripe/.test(c)), false);
  });
}

endpointTest('a cancellation wins over an update of the same second, only for its own subscription', async t => {
  const event = { type: 'customer.subscription.deleted', data: { object: { ...sub, status: 'canceled', customer: 'cus_1' } } };
  const patch = (await deliver(t, event)).find(r => r.options.method === 'PATCH');
  assert.equal(new URL(patch.url).searchParams.get('or'),
    `(updated_at.lt."${row.updated_at}",and(updated_at.eq."${row.updated_at}",stripe_subscription_id.eq.sub_1))`);
});
