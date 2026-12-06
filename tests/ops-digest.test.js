import test from 'node:test';
import assert from 'node:assert/strict';
// The function is TypeScript, so it runs only on a Node with native type stripping.
const handler = process.features.typescript
  ? (await import('../netlify/functions/ops-digest.mts')).default
  : null;

// Made-up sample data only: the repo is public.
const ANA = { user_id: '11111111-1111-4111-8111-111111111111', discord_id: '100000000000000001' };
const BO = { user_id: '22222222-2222-4222-8222-222222222222', discord_id: '100000000000000002' };
const CY = { user_id: '33333333-3333-4333-8333-333333333333', discord_id: '100000000000000003' };
const due = new Date(Date.now() - 30 * 864e5).toISOString().slice(0, 10); // past due whatever the day
const task = (owner) => ({ id: `aaaaaaaa-0000-4000-8000-00000000000${owner.discord_id.at(-1)}`, kind: 'task', title: 'Sample task', owner: owner.user_id, due, status: 'open' });

test('the Monday digest DMs each member with something to say, and one failed DM does not stop the rest',
  { skip: !handler && 'Needs Node with native TypeScript support' }, async t => {
    const env = { SUPABASE_URL: 'https://db.example', SUPABASE_SERVICE_ROLE_KEY: 'test-service-key', DISCORD_BOT_TOKEN: 'test-bot-token' };
    for (const [k, v] of Object.entries(env)) {
      const before = process.env[k];
      process.env[k] = v;
      t.after(() => { if (before === undefined) delete process.env[k]; else process.env[k] = before; });
    }
    const sent = [];
    t.mock.method(console, 'error', () => {});
    t.mock.method(globalThis, 'fetch', async (input, options = {}) => {
      const url = String(input);
      if (url.startsWith('https://db.example/rest/v1/ops_items?')) return Response.json([task(ANA), task(BO)]);
      if (url.startsWith('https://db.example/rest/v1/contacts?')) return Response.json([]);
      if (url.startsWith('https://db.example/rest/v1/contact_notes?')) return Response.json([]);
      if (url === 'https://db.example/rest/v1/rpc/team_discord_ids') return Response.json([BO, ANA, CY]);
      if (url === 'https://discord.com/api/v10/users/@me/channels') {
        assert.equal(options.headers.Authorization, 'Bot test-bot-token');
        const { recipient_id } = JSON.parse(options.body);
        // Bo shares no server with the bot: Discord refuses the DM.
        if (recipient_id === BO.discord_id) return Response.json({ code: 50007 }, { status: 403 });
        return Response.json({ id: `dm-${recipient_id}` });
      }
      if (url.startsWith('https://discord.com/api/v10/channels/')) {
        sent.push({ channel: url.split('/')[6], ...JSON.parse(options.body) });
        return Response.json({ id: 'msg' });
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    const res = await handler();
    assert.equal(res.status, 502, 'a failed DM is reported');
    // Ana gets her digest; Cy has nothing due, so no ping.
    assert.deepEqual(sent.map(m => m.channel), [`dm-${ANA.discord_id}`]);
    assert.match(sent[0].content, /\*\*Past due\*\*/);
    assert.deepEqual(sent[0].allowed_mentions, { parse: [] });
  });
