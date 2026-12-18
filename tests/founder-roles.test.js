import test from 'node:test';
import assert from 'node:assert/strict';
// The function is TypeScript, so it runs only on a Node with native type stripping.
const handler = process.features.typescript
  ? (await import('../netlify/functions/founder-roles.mts')).default
  : null;

// Made-up sample ids only: the repo is public.
const GUILD = '207000000000000100';
const ROLE = '207000000000000200';
const ENV = {
  SUPABASE_URL: 'https://db.example', SUPABASE_SERVICE_ROLE_KEY: 'test-service-key',
  DISCORD_BOT_TOKEN: 'test-bot-token', DISCORD_GUILD_ID: GUILD, DISCORD_FOUNDER_ROLE_ID: ROLE
};

/**
 * founders: Discord ids founder_discord_ids returns. members: the server's
 * members, { id: roles[] }. grant(id, attempt): the PUT's response, 204 by default.
 */
async function run(t, { env = ENV, founders = [], members = {}, grant = () => new Response(null, { status: 204 }) } = {}) {
  for (const k of Object.keys(ENV)) {
    const before = process.env[k];
    if (env[k] === undefined) delete process.env[k]; else process.env[k] = env[k];
    t.after(() => { if (before === undefined) delete process.env[k]; else process.env[k] = before; });
  }
  const puts = [];
  const attempts = {};
  const errors = [];
  const logs = [];
  t.mock.method(console, 'log', (...a) => logs.push(a.join(' ')));
  t.mock.method(console, 'error', (...a) => errors.push(a.join(' ')));
  t.mock.method(console, 'warn', (...a) => errors.push(a.join(' ')));
  t.mock.method(globalThis, 'fetch', async (input, options = {}) => {
    const url = new URL(String(input));
    if (url.origin + url.pathname === 'https://db.example/rest/v1/rpc/founder_discord_ids') {
      assert.equal(options.method, 'POST');
      // Like PostgREST: the order and range asked for, then at most 1000 rows.
      assert.equal(url.searchParams.get('order'), 'discord_id');
      const offset = Number(url.searchParams.get('offset') ?? 0);
      const limit = Math.min(Number(url.searchParams.get('limit') ?? 1000), 1000);
      return Response.json([...founders].sort().slice(offset, offset + limit).map(discord_id => ({ discord_id })));
    }
    assert.equal(options.headers.Authorization, 'Bot test-bot-token');
    if (url.pathname === `/api/v10/guilds/${GUILD}/members` && (options.method ?? 'GET') === 'GET') {
      // Like Discord: sorted by id, `after` an id, at most `limit` per page.
      const after = BigInt(url.searchParams.get('after') ?? '0');
      const limit = Number(url.searchParams.get('limit'));
      const page = Object.entries(members)
        .filter(([id]) => BigInt(id) > after)
        .sort(([a], [b]) => (BigInt(a) < BigInt(b) ? -1 : 1))
        .slice(0, limit)
        .map(([id, roles]) => ({ user: { id }, roles }));
      return Response.json(page);
    }
    const put = url.pathname.match(new RegExp(`^/api/v10/guilds/${GUILD}/members/(\\d+)/roles/${ROLE}$`));
    if (put && options.method === 'PUT') {
      const id = put[1];
      attempts[id] = (attempts[id] ?? 0) + 1;
      const res = await grant(id, attempts[id]); // a throw is a connection failure
      if (res.ok) puts.push(id);
      return res;
    }
    throw new Error(`Unexpected request: ${options.method ?? 'GET'} ${url.href}`);
  });
  return { status: (await handler()).status, puts, attempts, errors, logs };
}

const rolesTest = (name, fn) => test(name, { skip: !handler && 'Needs Node with native TypeScript support' }, fn);

rolesTest('a Founder in the server without the role gets it', async t => {
  const { status, puts } = await run(t, { founders: ['1001'], members: { 1001: [] } });
  assert.equal(status, 204);
  assert.deepEqual(puts, ['1001']);
});

rolesTest('every run logs how many Founders it found, how many are in the server, and what it granted', async t => {
  const { logs } = await run(t, { founders: ['1001', '1002', '1003'], members: { 1001: [], 1002: [ROLE], 9999: [] } });
  assert.deepEqual(logs, ['Founder roles: 3 Founders with Discord linked, 2 in the server, 1 already had the role, 1 granted']);
});

rolesTest('an empty member list is an error, not a server with no Founders in it', async t => {
  // The bot is always a member, so an empty list means Discord withheld it (Server Members Intent off).
  const { status, puts, errors } = await run(t, { founders: ['1001'], members: {} });
  assert.equal(status, 502);
  assert.deepEqual(puts, []);
  assert.match(errors.join('\n'), /Server Members Intent/);
});

rolesTest('only Founders the database lists get the role, never other members', async t => {
  const { puts } = await run(t, { founders: ['1001'], members: { 1001: [], 1002: [] } });
  assert.deepEqual(puts, ['1001']);
});

rolesTest('a Founder not in the server, or already holding the role, is skipped without error', async t => {
  const { status, puts, errors } = await run(t, { founders: ['1001', '1003'], members: { 1001: [ROLE] } });
  assert.equal(status, 204);
  assert.deepEqual(puts, []);
  assert.deepEqual(errors, []);
});

rolesTest('a member past the first page of the server is found', async t => {
  const members = Object.fromEntries(Array.from({ length: 1001 }, (_, i) => [String(5000 + i), [ROLE]]));
  members['6000'] = [];
  const { puts } = await run(t, { founders: ['6000'], members });
  assert.deepEqual(puts, ['6000']);
});

rolesTest('a Discord error for one Founder does not stop the others', async t => {
  const { status, puts, errors } = await run(t, {
    founders: ['1001', '1002'], members: { 1001: [], 1002: [] },
    grant: id => id === '1001' ? Response.json({ code: 50013 }, { status: 403 }) : new Response(null, { status: 204 })
  });
  assert.deepEqual(puts, ['1002']);
  assert.equal(status, 502);
  assert.match(errors.join('\n'), /1001.*403/);
});

rolesTest('a Founder past the first 1000 the database returns is still granted', async t => {
  const founders = Array.from({ length: 1001 }, (_, i) => String(10000 + i));
  const { puts } = await run(t, { founders, members: { 11000: [] } });
  assert.deepEqual(puts, ['11000']);
});

rolesTest('a connection failure for one Founder does not stop the others', async t => {
  const { status, puts, errors } = await run(t, {
    founders: ['1001', '1002'], members: { 1001: [], 1002: [] },
    grant: id => { if (id === '1001') throw new TypeError('fetch failed'); return new Response(null, { status: 204 }); }
  });
  assert.deepEqual(puts, ['1002']);
  assert.equal(status, 502);
  assert.match(errors.join('\n'), /1001.*fetch failed/);
});

rolesTest('a rate limited grant waits the reported delay and tries again', async t => {
  const { puts, attempts } = await run(t, {
    founders: ['1001'], members: { 1001: [] },
    grant: (_, n) => n === 1 ? Response.json({ retry_after: 0.01 }, { status: 429 }) : new Response(null, { status: 204 })
  });
  assert.deepEqual(puts, ['1001']);
  assert.equal(attempts['1001'], 2);
});

rolesTest('a wait past the run\'s time budget stops the run, leaving the rest for the next', async t => {
  const started = Date.now();
  const { status, puts, attempts } = await run(t, {
    founders: ['1001', '1002'], members: { 1001: [], 1002: [] },
    grant: () => Response.json({ retry_after: 600 }, { status: 429 })
  });
  assert.ok(Date.now() - started < 5000, 'never waits out a delay it has no time for');
  assert.deepEqual(puts, []);
  assert.deepEqual(attempts, { 1001: 1 });
  assert.equal(status, 502);
});

for (const name of ['DISCORD_GUILD_ID', 'DISCORD_FOUNDER_ROLE_ID']) {
  rolesTest(`with ${name} unset the run logs once and does nothing`, async t => {
    const { status, errors } = await run(t, { env: { ...ENV, [name]: undefined } });
    assert.equal(status, 204);
    assert.equal(errors.length, 1);
    assert.match(errors[0], new RegExp(name));
  });
}
