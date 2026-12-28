import test from 'node:test';
import assert from 'node:assert/strict';

const handler = process.features.typescript
  ? (await import('../netlify/edge-functions/account-delete-edge.ts')).default
  : null;
const endpointTest = (name, fn) => test(name, { skip: !handler && 'Needs Node with native TypeScript support' }, fn);

const env = { SUPABASE_URL: 'https://db.example', SUPABASE_SERVICE_ROLE_KEY: 'svc', STRIPE_SECRET_KEY: 'sk' };

// `data` maps a URL fragment to the JSON it answers; the first match wins.
// `unknownCustomer`: Stripe answers every call as if the customer did not exist under this key.
async function run(t, { data = {}, body = { confirm: 'DELETE' }, token = 'tok', fail = null, stripeKey = env.STRIPE_SECRET_KEY, unknownCustomer = false } = {}) {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, init = {}) => {
    const call = `${init.method || 'GET'} ${url}`;
    calls.push(init.body ? `${call} ${init.body}` : call);
    if (fail && call.includes(fail)) return Response.json({ error: {} }, { status: 500 });
    if (unknownCustomer && call.includes('api.stripe.com')) {
      return Response.json({ error: { code: 'resource_missing', param: 'customer' } }, { status: 400 });
    }
    if (call.includes('/auth/v1/user')) return Response.json({ id: 'u1' });
    const hit = Object.keys(data).find(k => call.includes(k));
    return Response.json(hit ? data[hit] : []);
  });
  const previous = globalThis.Deno;
  globalThis.Deno = { env: { get: key => ({ ...env, STRIPE_SECRET_KEY: stripeKey })[key] } };
  t.after(() => { globalThis.Deno = previous; });
  t.mock.method(console, 'error', () => {});
  const response = await handler(new Request('https://prism.example/api/account-delete', {
    method: 'POST', headers: token ? { authorization: `Bearer ${token}` } : {}, body: JSON.stringify(body),
  }));
  const at = fragment => calls.findIndex(c => c.includes(fragment));
  return { response, calls, at };
}

const full = {
  '/stripe_customers?': [{ stripe_customer_id: 'cus_1' }],
  'checkout/sessions?': { data: [{ id: 'cs_1' }] },
  'v1/subscriptions?': { data: [{ id: 'sub_1', status: 'active' }, { id: 'sub_old', status: 'incomplete_expired' }] },
  '/gallery_artists?user_id': [{ id: 'a1', avatar_url: null }],
  'gallery_artworks?artist_id': [{ id: 'w1' }],
  'gallery_artworks?status=eq.approved': [{ image_path: 'u1/keep.png' }],
  'object/list/gallery-art': [{ name: 'keep.png' }, { name: 'pending.png' }],
};

endpointTest('no token or no typed DELETE changes nothing', async t => {
  const a = await run(t, { token: null });
  assert.equal(a.response.status, 401);
  assert.equal(a.calls.length, 0);
  const b = await run(t, { body: { confirm: 'delete' } });
  assert.equal(b.response.status, 400);
  assert.equal(b.calls.length, 0);
});

endpointTest('a team member is refused before anything is touched', async t => {
  const { response, calls } = await run(t, { data: { '/team_members?': [{ user_id: 'u1' }], ...full } });
  assert.equal(response.status, 409);
  assert.equal(calls.some(c => /^(POST|PATCH|DELETE) /.test(c)), false);
});

endpointTest('a Stripe failure deletes nothing', async t => {
  const { response, at } = await run(t, { data: full, fail: 'DELETE https://api.stripe.com' });
  assert.equal(response.status, 500);
  assert.equal(at('/auth/v1/admin/users'), -1);
  assert.equal(at('object/gallery-art'), -1);
});

endpointTest('a customer the live key cannot find bills nothing, so the account is deleted', async t => {
  const { response, at } = await run(t, { data: full, stripeKey: 'sk_live_x', unknownCustomer: true });
  assert.equal(response.status, 200);
  assert.ok(at('DELETE https://db.example/auth/v1/admin/users/u1') > -1);
});

endpointTest('a customer a sandbox key cannot find may be live, so the account is kept', async t => {
  // A preview: sandbox Stripe, live database.
  const { response, calls, at } = await run(t, { data: full, stripeKey: 'sk_test_x', unknownCustomer: true });
  assert.equal(response.status, 500);
  assert.equal(at('/auth/v1/admin/users'), -1);
  assert.equal(calls.some(c => /^(PATCH|DELETE) https:\/\/db\.example/.test(c)), false);
});

endpointTest('deletes in order and keeps approved artwork and its page', async t => {
  const { response, calls, at } = await run(t, { data: full });
  assert.equal(response.status, 200);
  const user = at('DELETE https://db.example/auth/v1/admin/users/u1');
  assert.ok(at('checkout/sessions/cs_1/expire') < at('DELETE https://api.stripe.com/v1/subscriptions/sub_1'));
  assert.ok(at('subscriptions/sub_1') < user);
  assert.equal(at('subscriptions/sub_old'), -1);
  const removed = calls[at('DELETE https://db.example/storage/v1/object/gallery-art')];
  assert.match(removed, /u1\/pending\.png/);
  assert.doesNotMatch(removed, /keep\.png/);
  const unapproved = c => c.startsWith('DELETE') && c.includes('gallery_artworks?or=(uploader_id.eq.u1,image_path.like.u1/*)&status=neq.approved');
  // Once before the user, and once after for an upload that landed in between.
  assert.ok(calls.findIndex(unapproved) < user);
  assert.ok(calls.findLastIndex(unapproved) > user);
  assert.equal(at('DELETE https://db.example/rest/v1/gallery_artists'), -1);
  assert.ok(at('gallery_artworks?reviewed_by=eq.u1') < user);
  assert.ok(at('gallery_artist_claims?reviewed_by=eq.u1') < user);
  // Commissions are closed again after the user, when no settings save can reopen them.
  assert.ok(calls.findLastIndex(c => c.startsWith('DELETE') && c.includes('gallery_artist_contacts')) > user);
  assert.ok(calls.findLastIndex(c => c.startsWith('PATCH') && c.includes('gallery_artists?id=eq.a1') && c.includes('"commissions_open":false')) > user);
});

endpointTest('an artist page with no approved work is deleted', async t => {
  const { response, at } = await run(t, { data: { ...full, 'gallery_artworks?artist_id': [] } });
  assert.equal(response.status, 200);
  assert.ok(at('DELETE https://db.example/rest/v1/gallery_artists?id=eq.a1') > -1);
});

endpointTest('a first checkout started during cleanup is still ended', async t => {
  let reads = 0;
  const data = { ...full, get '/stripe_customers?'() { return reads++ ? [{ stripe_customer_id: 'cus_late' }] : []; } };
  const { response, at } = await run(t, { data });
  assert.equal(response.status, 200);
  assert.ok(at('checkout/sessions/cs_1/expire') > -1);
  const cancelled = at('DELETE https://api.stripe.com/v1/subscriptions/sub_1');
  assert.ok(cancelled > -1 && cancelled < at('/auth/v1/admin/users'));
});

endpointTest('a first checkout that cannot be ended keeps the account', async t => {
  let reads = 0;
  const data = { ...full, get '/stripe_customers?'() { return reads++ ? [{ stripe_customer_id: 'cus_late' }] : []; } };
  const { response, at } = await run(t, { data, fail: 'DELETE https://api.stripe.com' });
  assert.equal(response.status, 500);
  assert.equal(at('/auth/v1/admin/users'), -1);
});

endpointTest('past 1000 files, every approved image is kept and the rest go in batches', async t => {
  const approved = Array.from({ length: 1001 }, (_, i) => `keep${i}.png`);
  const junk = Array.from({ length: 1001 }, (_, i) => `junk${i}.png`);
  const names = [...approved, ...junk];
  const removed = [];
  t.mock.method(globalThis, 'fetch', async (url, init = {}) => {
    const { searchParams } = new URL(url);
    const body = init.body && JSON.parse(init.body);
    if (url.includes('/auth/v1/user')) return Response.json({ id: 'u1' });
    if (url.includes('object/list/gallery-art')) return Response.json(names.slice(body.offset, body.offset + body.limit).map(name => ({ name })));
    if (url.includes('/storage/v1/object/gallery-art')) {
      assert.ok(body.prefixes.length <= 1000);
      removed.push(...body.prefixes);
    }
    if (url.includes('gallery_artworks?status=eq.approved')) {
      const offset = Number(searchParams.get('offset'));
      return Response.json(approved.slice(offset, offset + 1000).map(name => ({ image_path: `u1/${name}` })));
    }
    return Response.json([]);
  });
  const previous = globalThis.Deno;
  globalThis.Deno = { env: { get: key => env[key] } };
  t.after(() => { globalThis.Deno = previous; });
  const response = await handler(new Request('https://prism.example/api/account-delete', {
    method: 'POST', headers: { authorization: 'Bearer tok' }, body: '{"confirm":"DELETE"}',
  }));
  assert.equal(response.status, 200);
  assert.deepEqual([...new Set(removed)].sort(), junk.map(name => `u1/${name}`).sort());
});

endpointTest('after the user is gone, one failed sweep does not stop the others', async t => {
  let gone = false;
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, init = {}) => {
    const call = `${init.method || 'GET'} ${url}`;
    if (gone) calls.push(call);
    if (call.includes('/auth/v1/admin/users/')) { gone = true; return Response.json({}); }
    if (call.includes('/auth/v1/user')) return Response.json({ id: 'u1' });
    if (gone && call.includes('api.stripe.com')) return Response.json({ error: {} }, { status: 500 });
    const hit = Object.keys(full).find(k => call.includes(k));
    return Response.json(hit ? full[hit] : []);
  });
  const previous = globalThis.Deno;
  globalThis.Deno = { env: { get: key => env[key] } };
  t.after(() => { globalThis.Deno = previous; });
  const logged = t.mock.method(console, 'error', () => {});
  const response = await handler(new Request('https://prism.example/api/account-delete', {
    method: 'POST', headers: { authorization: 'Bearer tok' }, body: '{"confirm":"DELETE"}',
  }));
  assert.equal(response.status, 200);
  assert.ok(calls.some(c => c.startsWith('PATCH') && c.includes('gallery_artists?id=eq.a1')));
  assert.ok(calls.some(c => c.startsWith('DELETE') && c.includes('/storage/v1/object/gallery-art')));
  assert.ok(logged.mock.calls.some(c => /CHECK BY HAND, user u1 customer cus_1/.test(c.arguments[0])));
});

for (const [step, fail] of [
  ['gallery', 'DELETE https://db.example/rest/v1/gallery_artworks'],
  ['Storage list', 'object/list/gallery-art'],
  ['Storage delete', 'DELETE https://db.example/storage/v1/object/gallery-art'],
  ['log', 'DELETE https://db.example/rest/v1/app_logs'],
]) {
  endpointTest(`a ${step} failure keeps the account`, async t => {
    const { response, at } = await run(t, { data: full, fail });
    assert.equal(response.status, 500);
    assert.ok(at(fail) > -1);
    assert.equal(at('/auth/v1/admin/users'), -1);
  });
}

endpointTest('a retry after the auth delete failed finishes without cancelling twice', async t => {
  const first = await run(t, { data: full, fail: '/auth/v1/admin/users' });
  assert.equal(first.response.status, 500);
  // What the first try left: the subscription ended, only the approved file.
  const retry = await run(t, { data: {
    ...full,
    'checkout/sessions?': { data: [] },
    'v1/subscriptions?': { data: [{ id: 'sub_1', status: 'canceled' }] },
    'object/list/gallery-art': [{ name: 'keep.png' }],
  } });
  assert.equal(retry.response.status, 200);
  assert.equal(retry.at('DELETE https://api.stripe.com'), -1);
  assert.equal(retry.at('DELETE https://db.example/storage'), -1);
  assert.ok(retry.at('DELETE https://db.example/auth/v1/admin/users/u1') > -1);
});

endpointTest('an account with no Membership or uploads never calls Stripe', async t => {
  const { response, calls } = await run(t);
  assert.equal(response.status, 200);
  assert.equal(calls.some(c => c.includes('api.stripe.com')), false);
});
