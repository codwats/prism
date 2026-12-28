import test from 'node:test';
import assert from 'node:assert/strict';
// The function is TypeScript, so it runs only on a Node with native type stripping.
const handler = process.features.typescript
  ? (await import('../netlify/functions/ops-digest.mts')).default
  : null;

// Made-up sample data only: the repo is public.
const ANA = { user_id: '11111111-1111-4111-8111-111111111111', name: 'Ana' };
const CHANNEL = '200000000000000001';
const due = new Date(Date.now() - 30 * 864e5).toISOString().slice(0, 10); // past due whatever the day
const lateTask = { id: 'aaaaaaaa-0000-4000-8000-000000000001', kind: 'task', title: 'Sample task', owner: ANA.user_id, due, status: 'open' };

async function run(t, { discordStatus = 200, items = [lateTask] } = {}) {
  const env = {
    SUPABASE_URL: 'https://db.example', SUPABASE_SERVICE_ROLE_KEY: 'test-service-key',
    DISCORD_BOT_TOKEN: 'test-bot-token', DISCORD_DIGEST_CHANNEL_ID: CHANNEL
  };
  for (const [k, v] of Object.entries(env)) {
    const before = process.env[k];
    process.env[k] = v;
    t.after(() => { if (before === undefined) delete process.env[k]; else process.env[k] = before; });
  }
  const posts = [];
  t.mock.method(console, 'error', () => {});
  t.mock.method(globalThis, 'fetch', async (input, options = {}) => {
    const url = String(input);
    if (url.startsWith('https://db.example/rest/v1/ops_items?')) {
      // Like PostgREST: the status filter asked for, then at most 1000 rows.
      const openOnly = new URL(url).searchParams.get('status') === 'eq.open';
      return Response.json(items.filter(i => !openOnly || i.status === 'open').slice(0, 1000));
    }
    if (url.startsWith('https://db.example/rest/v1/contacts?')) return Response.json([]);
    if (url.startsWith('https://db.example/rest/v1/contact_notes?')) return Response.json([]);
    if (url.startsWith('https://db.example/rest/v1/team_members?')) return Response.json([ANA]);
    if (url.startsWith('https://discord.com/api/v10/')) {
      posts.push({ url, auth: options.headers.Authorization, ...JSON.parse(options.body) });
      return Response.json(discordStatus === 200 ? { id: 'msg' } : { code: 50001 }, { status: discordStatus });
    }
    throw new Error(`Unexpected request: ${url}`);
  });
  return { status: (await handler()).status, posts };
}

const digestTest = (name, fn) => test(name, { skip: !handler && 'Needs Node with native TypeScript support' }, fn);

digestTest('the Monday digest is one post in the team channel, pinging no one', async t => {
  const { status, posts } = await run(t);
  assert.equal(status, 204);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].url, `https://discord.com/api/v10/channels/${CHANNEL}/messages`);
  assert.equal(posts[0].auth, 'Bot test-bot-token');
  assert.match(posts[0].content, /### Ana\n\*\*Past due\*\*\n- \[Sample task\]/);
  assert.deepEqual(posts[0].allowed_mentions, { parse: [] });
});

digestTest('a channel the bot cannot post in is reported as a failed run', async t => {
  const { status } = await run(t, { discordStatus: 403 });
  assert.equal(status, 502);
});

digestTest('done tasks piling up never crowd an open one out of the digest', async t => {
  const done = Array.from({ length: 1000 }, (_, i) => ({ ...lateTask, id: `done-${i}`, status: 'done' }));
  const { posts } = await run(t, { items: [...done, lateTask] });
  assert.equal(posts.length, 1);
});
