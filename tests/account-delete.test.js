import test from 'node:test';
import assert from 'node:assert/strict';

const handler = process.features.typescript
  ? (await import('../netlify/edge-functions/account-delete-edge.ts')).default
  : null;
const endpointTest = (name, fn) => test(name, { skip: !handler && 'Needs Node with native TypeScript support' }, fn);

const env = { SUPABASE_URL: 'https://db.example', SUPABASE_SERVICE_ROLE_KEY: 'svc', STRIPE_SECRET_KEY: 'sk' };

// `data` maps a URL fragment to the JSON it answers; the first match wins.
async function run(t, { data = {}, body = { confirm: 'DELETE' }, token = 'tok', fail = null } = {}) {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, init = {}) => {
    const call = `${init.method || 'GET'} ${url}`;
    calls.push(init.body ? `${call} ${init.body}` : call);
    if (fail && call.includes(fail)) return Response.json({ error: {} }, { status: 500 });
    if (call.includes('/auth/v1/user')) return Response.json({ id: 'u1' });
    const hit = Object.keys(data).find(k => call.includes(k));
    return Response.json(hit ? data[hit] : []);
  });
  const previous = globalThis.Deno;
  globalThis.Deno = { env: { get: key => env[key] } };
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
  assert.ok(at('gallery_artworks?uploader_id=eq.u1&status=neq.approved') > -1);
  assert.equal(at('DELETE https://db.example/rest/v1/gallery_artists'), -1);
  assert.ok(at('gallery_artworks?reviewed_by=eq.u1') < user);
  assert.ok(at('gallery_artist_claims?reviewed_by=eq.u1') < user);
  // The contact is removed again after the user, when no settings save can recreate it.
  assert.ok(calls.findLastIndex(c => c.startsWith('DELETE') && c.includes('gallery_artist_contacts')) > user);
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
  assert.ok(at('checkout/sessions?customer=cus_late') > at('/auth/v1/admin/users'));
});

endpointTest('an account with no Membership or uploads never calls Stripe', async t => {
  const { response, calls } = await run(t);
  assert.equal(response.status, 200);
  assert.equal(calls.some(c => c.includes('api.stripe.com')), false);
});
