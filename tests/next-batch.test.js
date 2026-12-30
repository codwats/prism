import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// Same posture as commission-relay.test.js: the endpoint is TypeScript.
const mod = process.features.typescript
  ? await import('../netlify/edge-functions/next-batch-edge.ts')
  : null;
const endpointTest = (name, fn) => test(name, { skip: !mod && 'Needs Node with native TypeScript support' }, fn);

const EMAIL = 'backer-later@example.invalid';
const env = { SUPABASE_URL: 'https://db.example', SUPABASE_SERVICE_ROLE_KEY: 'test-service-key', TURNSTILE_SECRET_KEY: 'test-turnstile-secret', RESEND_API_KEY: 'test-resend-key' };
const TOKEN = '11111111-2222-4333-8444-555555555555';
const valid = (over = {}) => ({ email: EMAIL, consent: true, turnstileToken: 'tok', ...over });

async function send(t, body, {
  turnstile = true, insert = () => Response.json(true), method = 'POST', vars = env,
  claim = () => Response.json({ token: TOKEN, email: EMAIL }), resend = () => Response.json({ id: 'sent' }),
  confirm = () => Response.json(true), context,
} = {}) {
  const inserts = [];
  const claims = [];
  const emails = [];
  const releases = [];
  const confirms = [];
  const logs = [];
  for (const level of ['log', 'warn', 'error']) t.mock.method(console, level, (...args) => logs.push(args.map(String).join(' ')));
  t.mock.method(globalThis, 'fetch', async (input, options = {}) => {
    const url = String(input);
    if (url === 'https://challenges.cloudflare.com/turnstile/v0/siteverify') return Response.json({ success: turnstile });
    if (url === 'https://db.example/rest/v1/rpc/add_next_batch_signup') {
      inserts.push(JSON.parse(options.body));
      return insert();
    }
    if (url === 'https://db.example/rest/v1/rpc/claim_next_batch_confirmation') {
      claims.push(JSON.parse(options.body));
      return claim();
    }
    if (url === 'https://db.example/rest/v1/rpc/release_next_batch_confirmation') {
      releases.push(JSON.parse(options.body));
      return Response.json(true);
    }
    if (url === 'https://db.example/rest/v1/rpc/confirm_next_batch_signup') {
      confirms.push(JSON.parse(options.body));
      return confirm();
    }
    if (url === 'https://api.resend.com/emails') {
      emails.push(JSON.parse(options.body));
      return resend();
    }
    throw new Error(`Unexpected request: ${url}`);
  });
  const originalDeno = globalThis.Deno;
  globalThis.Deno = { env: { get: key => vars[key] } };
  t.after(() => { globalThis.Deno = originalDeno; });
  const res = await mod.default(new Request('https://prismmtg.com/api/next-batch', {
    method, body: method === 'POST' ? JSON.stringify(body) : undefined,
  }), context);
  return { res, data: await res.json().catch(() => null), inserts, claims, emails, releases, confirms, logs };
}

endpointTest('a valid signup stores the trimmed email with the server’s consent wording', async t => {
  const { res, data, inserts } = await send(t, valid({ email: `  ${EMAIL} `, consent_text: 'forged' }));
  assert.equal(res.status, 200);
  assert.deepEqual(data, { ok: true });
  assert.deepEqual(inserts, [{ p_email: EMAIL, p_consent_text: mod.CONSENT_TEXT }]);
});

endpointTest('a repeat signup answers exactly like a first one', async t => {
  const { res, data } = await send(t, valid(), { insert: () => Response.json(false) });
  assert.equal(res.status, 200);
  assert.deepEqual(data, { ok: true });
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

endpointTest('a claimed signup is emailed a link with the token after #, and no address', async t => {
  const { emails, claims } = await send(t, valid());
  assert.deepEqual(claims, [{ p_email: EMAIL }]);
  assert.equal(emails.length, 1);
  const [mail] = emails;
  assert.deepEqual(mail.to, [EMAIL]);
  for (const body of [mail.text, mail.html]) {
    assert.ok(body.includes(`https://prismmtg.com/confirm.html#${TOKEN}`));
    assert.ok(body.includes('DefCat Productions'));
    assert.ok(body.includes('8611 Concord Mills Blvd #252, Concord, NC 28027'));
    assert.ok(body.includes('hello@prismcardco.com'));
  }
});

endpointTest('a confirmed or limited address is sent nothing and gets the same reply', async t => {
  const { res, data, emails } = await send(t, valid(), { claim: () => Response.json(null) });
  assert.equal(res.status, 200);
  assert.deepEqual(data, { ok: true });
  assert.deepEqual(emails, []);
});

for (const [name, resend, released] of [
  ['a refused send releases the claim', () => new Response(`bad recipient ${EMAIL}`, { status: 422 }), [{ p_token: TOKEN }]],
  ['a lost reply keeps the claim', () => { throw new TypeError(`fetch failed for ${EMAIL}`); }, []],
  ['a Resend server error keeps the claim', () => new Response(EMAIL, { status: 502 }), []],
]) {
  endpointTest(`${name}, replies the same and logs no address`, async t => {
    const { res, data, releases, logs } = await send(t, valid(), { resend });
    assert.equal(res.status, 200);
    assert.deepEqual(data, { ok: true });
    assert.deepEqual(releases, released);
    assert.ok(logs.length);
    assert.ok(!logs.join().includes(EMAIL));
  });
}

endpointTest('the email is sent after the reply, so timing tells nothing', async t => {
  const waits = [];
  const { res } = await send(t, valid(), { context: { waitUntil: p => waits.push(p) } });
  assert.equal(res.status, 200);
  assert.equal(waits.length, 1);
  await waits[0];
});

endpointTest('a confirm press records the token without a Turnstile check', async t => {
  const { res, data, confirms, inserts } = await send(t, { token: TOKEN }, { turnstile: false });
  assert.equal(res.status, 200);
  assert.deepEqual(data, { ok: true });
  assert.deepEqual(confirms, [{ p_token: TOKEN }]);
  assert.deepEqual(inserts, []);
});

endpointTest('an unknown or malformed token is a plain failure', async t => {
  assert.equal((await send(t, { token: TOKEN }, { confirm: () => Response.json(false) })).res.status, 404);
  const bad = await send(t, { token: 'nope' });
  assert.equal(bad.res.status, 404);
  assert.deepEqual(bad.confirms, []);
});

test('the home page shows the same consent wording the server stores', { skip: !mod && 'Needs Node with native TypeScript support' }, () => {
  const page = readFileSync(new URL('../index.html', import.meta.url), 'utf8').replace(/<\/?small>/g, '').replace(/\s+/g, ' ');
  assert.ok(page.includes(mod.CONSENT_TEXT));
});
