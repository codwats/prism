import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// Same posture as commission-relay.test.js: the endpoint is TypeScript.
const mod = process.features.typescript
  ? await import('../netlify/edge-functions/next-batch-edge.ts')
  : null;
const endpointTest = (name, fn) => test(name, { skip: !mod && 'Needs Node with native TypeScript support' }, fn);

const EMAIL = 'backer-later@example.invalid';
const env = { SUPABASE_URL: 'https://db.example', SUPABASE_SERVICE_ROLE_KEY: 'test-service-key', TURNSTILE_SECRET_KEY: 'test-turnstile-secret' };
const valid = (over = {}) => ({ email: EMAIL, consent: true, turnstileToken: 'tok', ...over });

async function send(t, body, { turnstile = true, insert = () => Response.json([{}], { status: 201 }), method = 'POST', vars = env } = {}) {
  const inserts = [];
  const logs = [];
  for (const level of ['log', 'warn', 'error']) t.mock.method(console, level, (...args) => logs.push(args.map(String).join(' ')));
  t.mock.method(globalThis, 'fetch', async (input, options = {}) => {
    const url = String(input);
    if (url === 'https://challenges.cloudflare.com/turnstile/v0/siteverify') return Response.json({ success: turnstile });
    if (url === 'https://db.example/rest/v1/next_batch_signups') {
      inserts.push(JSON.parse(options.body));
      return insert();
    }
    throw new Error(`Unexpected request: ${url}`);
  });
  const originalDeno = globalThis.Deno;
  globalThis.Deno = { env: { get: key => vars[key] } };
  t.after(() => { globalThis.Deno = originalDeno; });
  const res = await mod.default(new Request('https://prismmtg.com/api/next-batch', {
    method, body: method === 'POST' ? JSON.stringify(body) : undefined,
  }));
  return { res, data: await res.json().catch(() => null), inserts, logs };
}

endpointTest('a valid signup stores the trimmed email with the server’s consent wording', async t => {
  const { res, data, inserts } = await send(t, valid({ email: `  ${EMAIL} `, consent_text: 'forged' }));
  assert.equal(res.status, 200);
  assert.deepEqual(data, { ok: true });
  assert.deepEqual(inserts, [{ email: EMAIL, consent_text: mod.CONSENT_TEXT }]);
});

endpointTest('a repeat signup answers exactly like a first one', async t => {
  const { res, data, logs } = await send(t, valid(), {
    insert: () => new Response(`{"code":"23505","details":"Key (lower(email))=(${EMAIL}) already exists."}`, { status: 409 }),
  });
  assert.equal(res.status, 200);
  assert.deepEqual(data, { ok: true });
  assert.ok(!logs.join().includes(EMAIL));
});

for (const [name, body] of [
  ['no email', valid({ email: '' })],
  ['a bad email', valid({ email: 'not-an-address' })],
  ['an over-long email', valid({ email: `${'a'.repeat(250)}@x.ca` })],
  ['an unticked box', valid({ consent: false })],
  ['a truthy consent that is not true', valid({ consent: 'no' })],
  ['no Turnstile token', valid({ turnstileToken: '' })],
  ['no body', null],
]) {
  endpointTest(`${name} stores nothing`, async t => {
    const { res, data, inserts } = await send(t, body);
    assert.equal(res.status, 400);
    assert.ok(data.error);
    assert.deepEqual(inserts, []);
  });
}

endpointTest('a failed Turnstile check stores nothing', async t => {
  const { res, inserts } = await send(t, valid(), { turnstile: false });
  assert.equal(res.status, 403);
  assert.deepEqual(inserts, []);
});

endpointTest('a database failure is an error that never logs the email', async t => {
  const { res, logs } = await send(t, valid(), { insert: () => new Response(`Failing row contains (${EMAIL})`, { status: 500 }) });
  assert.equal(res.status, 500);
  assert.ok(logs.length);
  assert.ok(!logs.join().includes(EMAIL));
});

endpointTest('missing configuration is a 503 and only POST is allowed', async t => {
  assert.equal((await send(t, valid(), { vars: {} })).res.status, 503);
  assert.equal((await send(t, null, { method: 'GET' })).res.status, 405);
});

test('the home page shows the same consent wording the server stores', { skip: !mod && 'Needs Node with native TypeScript support' }, () => {
  const page = readFileSync(new URL('../index.html', import.meta.url), 'utf8').replace(/\s+/g, ' ');
  assert.ok(page.includes(mod.CONSENT_TEXT));
});
