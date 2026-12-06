import test from 'node:test';
import assert from 'node:assert/strict';
// The endpoint is TypeScript, so it runs only on a Node with native type stripping.
const handler = process.features.typescript
  ? (await import('../netlify/edge-functions/discord-interactions-edge.ts')).default
  : null;
const endpointTest = (name, fn) => test(name, { skip: !handler && 'Needs Node with native TypeScript support' }, fn);

// Made-up sample data only: the repo is public.
const ME = { discord: '100000000000000001', user_id: '11111111-1111-4111-8111-111111111111', name: 'Ana' };
const TEAMMATE = { discord: '100000000000000002', user_id: '22222222-2222-4222-8222-222222222222', name: 'Bo' };
const OUTSIDER = { discord: '100000000000000003', user_id: '33333333-3333-4333-8333-333333333333' };
const VENDOR = { id: '44444444-4444-4444-8444-444444444444', kind: 'vendor', name: 'Sample Print Co' };
const NEW_ID = '55555555-5555-4555-8555-555555555555';

const keys = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
const publicKey = Buffer.from(await crypto.subtle.exportKey('raw', keys.publicKey)).toString('hex');
const env = { SUPABASE_URL: 'https://db.example', SUPABASE_SERVICE_ROLE_KEY: 'test-service-key', DISCORD_PUBLIC_KEY: publicKey };

const originalDeno = globalThis.Deno;

// A tiny Supabase: Discord links, the team, vendors. Records every write.
async function send(t, interaction, { sign = true, tamper = false, team: roster } = {}) {
  const writes = [];
  const links = { [ME.discord]: ME.user_id, [TEAMMATE.discord]: TEAMMATE.user_id, [OUTSIDER.discord]: OUTSIDER.user_id };
  const team = roster ?? [ME, TEAMMATE].map(({ user_id, name }) => ({ user_id, name }));
  t.mock.method(globalThis, 'fetch', async (input, options = {}) => {
    const url = String(input);
    if (url === 'https://db.example/rest/v1/rpc/user_for_discord') {
      return Response.json(links[JSON.parse(options.body).discord_id] ?? null);
    }
    if (url.startsWith('https://db.example/rest/v1/team_members?')) {
      const id = new URL(url).searchParams.get('user_id')?.replace('eq.', '');
      return Response.json(id ? team.filter(m => m.user_id === id) : team);
    }
    if (url.startsWith('https://db.example/rest/v1/contacts?')) return Response.json([VENDOR]);
    if (options.method === 'POST') {
      writes.push({ table: url.replace('https://db.example/rest/v1/', ''), row: JSON.parse(options.body) });
      return Response.json([{ id: NEW_ID }], { status: 201 });
    }
    throw new Error(`Unexpected request: ${url}`);
  });
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'warn', () => {});
  globalThis.Deno = { env: { get: key => env[key] } };
  t.after(() => { globalThis.Deno = originalDeno; });

  const body = JSON.stringify(interaction);
  const timestamp = '1700000000';
  const signature = Buffer.from(await crypto.subtle.sign({ name: 'Ed25519' }, keys.privateKey,
    new TextEncoder().encode(timestamp + (tamper ? body + ' ' : body)))).toString('hex');
  const headers = sign ? { 'x-signature-ed25519': signature, 'x-signature-timestamp': timestamp } : {};
  const res = await handler(new Request('https://prismmtg.com/api/discord-interactions', { method: 'POST', headers, body }));
  return { status: res.status, reply: res.status === 200 ? await res.json() : null, writes };
}

endpointTest('a request with a bad signature gets a 401', async t => {
  assert.equal((await send(t, { type: 1 }, { tamper: true })).status, 401);
  assert.equal((await send(t, { type: 1 }, { sign: false })).status, 401);
});

endpointTest('a signed ping gets a pong', async t => {
  const { status, reply } = await send(t, { type: 1 });
  assert.equal(status, 200);
  assert.deepEqual(reply, { type: 1 });
});

const EPHEMERAL = 64;
const slash = (who, name, options, extra = {}) => ({ type: 2, user: { id: who.discord }, data: { name, options }, ...extra });
const task = who => slash(who, 'task', [{ name: 'title', value: 'Order sample sleeves' }, { name: 'due', value: '2026-12-09' }]);
const vendorNote = (who, vendor, text = 'Quote came back') =>
  slash(who, 'vendor', [{ name: 'note', type: 1, options: [{ name: 'vendor', value: vendor }, { name: 'text', value: text }] }]);

endpointTest('an unlinked or non-team Discord user cannot write anything', async t => {
  for (const who of [OUTSIDER, { discord: '100000000000000009' }]) {
    const { status, reply, writes } = await send(t, task(who));
    assert.equal(status, 200);
    assert.equal(reply.type, 4);
    assert.equal(reply.data.flags & EPHEMERAL, EPHEMERAL);
    assert.match(reply.data.content, /PRISM team/);
    assert.deepEqual(writes, []);
  }
});

endpointTest('/task files a commitment owned by the caller, from Discord', async t => {
  const { reply, writes } = await send(t, task(ME));
  assert.deepEqual(writes, [{ table: 'ops_items', row: {
    kind: 'task', title: 'Order sample sleeves', owner: ME.user_id, due: '2026-12-09',
    source: 'discord', created_by: ME.user_id
  } }]);
  assert.equal(reply.data.flags & EPHEMERAL, EPHEMERAL);
  assert.match(reply.data.content, new RegExp(`ops\\.html#item-${NEW_ID}`));
});

endpointTest('/task in a server reads the caller from member.user', async t => {
  const { writes } = await send(t, { ...task(ME), user: undefined, member: { user: { id: ME.discord } } });
  assert.equal(writes[0].row.created_by, ME.user_id);
});

endpointTest('/task can give the commitment to a teammate, never to someone off the team', async t => {
  const withOwner = who => slash(ME, 'task', [...task(ME).data.options, { name: 'owner', value: who.discord }]);
  const given = await send(t, withOwner(TEAMMATE));
  assert.equal(given.writes[0].row.owner, TEAMMATE.user_id);
  assert.equal(given.writes[0].row.created_by, ME.user_id);
  assert.match(given.reply.data.content, /for Bo, due Dec 9/);

  const refused = await send(t, withOwner(OUTSIDER));
  assert.deepEqual(refused.writes, []);
  assert.match(refused.reply.data.content, /not on the PRISM team/);
});

endpointTest('a blank title or note is refused before it reaches the database', async t => {
  for (const interaction of [
    slash(ME, 'task', [{ name: 'title', value: '   ' }, { name: 'due', value: '2026-12-09' }]),
    slash(ME, 'idea', [{ name: 'title', value: ' ' }]),
    vendorNote(ME, VENDOR.id, '  ')
  ]) {
    const { reply, writes } = await send(t, interaction);
    assert.deepEqual(writes, []);
    assert.match(reply.data.content, /needs some text/);
  }
});

endpointTest('/task refuses a due date that is not a real day', async t => {
  for (const due of ['next week', '2026-02-30', 'Foo 3']) {
    const { reply, writes } = await send(t, slash(ME, 'task', [{ name: 'title', value: 'x' }, { name: 'due', value: due }]));
    assert.deepEqual(writes, [], due);
    assert.match(reply.data.content, /needs a due date/);
  }
});

test('parseDue reads a month and day as the next such day, and refuses a year before 2000', { skip: !handler && 'Needs Node with native TypeScript support' }, async () => {
  const { parseDue } = await import('../netlify/edge-functions/discord-interactions-edge.ts');
  const today = new Date('2026-12-05T12:00:00Z');
  assert.equal(parseDue('Dec 9', today), '2026-12-09');
  assert.equal(parseDue('december 5', today), '2026-12-05');
  assert.equal(parseDue('Jan 3', today), '2027-01-03');
  assert.equal(parseDue('Feb 29', today), null);
  assert.equal(parseDue('2027-02-28', today), '2027-02-28');
  // Evening of Dec 8 in Pacific time is already Dec 9 in UTC: Dec 8 is still this year's.
  assert.equal(parseDue('Dec 8', new Date('2026-12-09T03:00:00Z')), '2026-12-08');
  // Evening of Dec 31 in Pacific time is already next year in UTC: Dec 31 is still tonight.
  assert.equal(parseDue('Dec 31', new Date('2027-01-01T03:00:00Z')), '2026-12-31');
  // A mistyped year is refused, never saved in another century.
  assert.equal(parseDue('0099-12-09', today), null);
});

endpointTest('/idea files an idea with its topic', async t => {
  const { reply, writes } = await send(t, slash(ME, 'idea', [{ name: 'title', value: 'Playmat bundle' }, { name: 'topic', value: 'merch' }]));
  assert.deepEqual(writes, [{ table: 'ops_items', row: {
    kind: 'idea', topic: 'merch', title: 'Playmat bundle', source: 'discord', created_by: ME.user_id
  } }]);
  assert.match(reply.data.content, new RegExp(`Idea added: Playmat bundle\\n.*#item-${NEW_ID}`));
});


endpointTest('/vendor note adds a note to the vendor picked, by id or by name', async t => {
  for (const pick of [VENDOR.id, 'sample print co']) {
    const { reply, writes } = await send(t, vendorNote(ME, pick));
    assert.deepEqual(writes, [{ table: 'contact_notes', row: { contact: VENDOR.id, author: ME.user_id, body: 'Quote came back' } }]);
    assert.match(reply.data.content, /Note added to Sample Print Co/);
  }
});

endpointTest('/vendor note refuses a vendor that is not on the list', async t => {
  const { reply, writes } = await send(t, vendorNote(ME, 'Nobody Inc'));
  assert.deepEqual(writes, []);
  assert.match(reply.data.content, /No vendor/);
});

const autocomplete = (who, typed) => ({ type: 4, user: { id: who.discord },
  data: { name: 'vendor', options: [{ name: 'note', type: 1, options: [{ name: 'vendor', value: typed, focused: true }] }] } });

endpointTest('vendor autocomplete lists matching vendors to the team only', async t => {
  assert.deepEqual((await send(t, autocomplete(ME, 'print'))).reply,
    { type: 8, data: { choices: [{ name: VENDOR.name, value: VENDOR.id }] } });
  assert.deepEqual((await send(t, autocomplete(ME, 'zzz'))).reply, { type: 8, data: { choices: [] } });
  assert.deepEqual((await send(t, autocomplete(OUTSIDER, ''))).reply, { type: 8, data: { choices: [] } });
});

const CHANNEL = '200000000000000001';
const MESSAGE = '300000000000000001';
const GUILD = '400000000000000001';
const LINK = `https://discord.com/channels/@me/${CHANNEL}/${MESSAGE}`;
const messageCommand = (who, content = 'Call the printer about the matte finish\nThey said Friday works') => ({
  type: 2, user: { id: who.discord }, channel_id: CHANNEL,
  data: { type: 3, name: 'Add to PRISM ops', target_id: MESSAGE, resolved: { messages: { [MESSAGE]: { id: MESSAGE, channel_id: CHANNEL, content } } } }
});
const fieldsOf = modal => Object.fromEntries(modal.data.components.filter(c => c.component).map(c => [c.component.custom_id, c.component]));

endpointTest('Add to PRISM ops opens a form prefilled with the message', async t => {
  const { reply, writes } = await send(t, messageCommand(ME));
  assert.deepEqual(writes, []);
  assert.equal(reply.type, 9);
  assert.equal(reply.data.custom_id, `capture:@me:${CHANNEL}:${MESSAGE}`);
  assert.ok(reply.data.components.some(c => c.type === 10 && c.content.includes(LINK)), 'the form shows the link it will save');
  const fields = fieldsOf(reply);
  assert.deepEqual(fields.kind.options.map(o => o.value), ['task', 'idea', `vendor:${VENDOR.id}`]);
  assert.equal(fields.text.value, 'Call the printer about the matte finish\nThey said Friday works');
  assert.deepEqual(fields.owner.options.filter(o => o.default).map(o => o.value), [ME.user_id]);
  assert.ok(fields.due);
});

endpointTest('the form lists at most 25 owners, with the caller first and picked', async t => {
  const others = Array.from({ length: 30 }, (_, i) => ({ user_id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`, name: `Aa ${i}` }));
  const { reply } = await send(t, messageCommand(ME), { team: [...others, { user_id: ME.user_id, name: ME.name }] });
  const owners = fieldsOf(reply).owner.options;
  assert.equal(owners.length, 25);
  assert.deepEqual(owners[0], { label: ME.name, value: ME.user_id, default: true });
});

endpointTest('Add to PRISM ops shows no form to someone off the team', async t => {
  const { reply } = await send(t, messageCommand(OUTSIDER));
  assert.equal(reply.type, 4);
  assert.match(reply.data.content, /PRISM team/);
});

const submit = (who, { kind, text = 'Call the printer about the matte finish\nThey said Friday works', owner = ME.user_id, due = '' }, guild = '@me') => ({
  type: 5, user: { id: who.discord }, ...(guild !== '@me' && { guild_id: guild }),
  data: { custom_id: `capture:${guild}:${CHANNEL}:${MESSAGE}`, components: [
    { type: 18, component: { type: 3, custom_id: 'kind', values: [kind] } },
    { type: 18, component: { type: 4, custom_id: 'text', value: text } },
    { type: 18, component: { type: 3, custom_id: 'owner', values: [owner] } },
    { type: 18, component: { type: 4, custom_id: 'due', value: due } },
  ] }
});

endpointTest('the form files a task: first line as title, the whole message as notes, with its link', async t => {
  const { reply, writes } = await send(t, submit(TEAMMATE, { kind: 'task', owner: ME.user_id, due: 'Dec 11' }));
  assert.deepEqual(writes, [{ table: 'ops_items', row: {
    kind: 'task', title: 'Call the printer about the matte finish', owner: ME.user_id, due: writes[0].row.due,
    notes: 'Call the printer about the matte finish\nThey said Friday works', source: 'discord', source_link: LINK,
    created_by: TEAMMATE.user_id
  } }]);
  assert.match(writes[0].row.due, /^\d{4}-12-11$/);
  assert.match(reply.data.content, /Task added for Ana/);
});

endpointTest('the form refuses a task with no due date, an owner off the team, or no text', async t => {
  for (const fields of [{ kind: 'task' }, { kind: 'task', due: '2026-12-09', owner: OUTSIDER.user_id }, { kind: 'idea', text: '  ' }]) {
    const { reply, writes } = await send(t, submit(ME, fields));
    assert.deepEqual(writes, []);
    assert.equal(reply.type, 4);
  }
});

endpointTest('the form files an idea or a vendor note, linking a server message', async t => {
  const idea = await send(t, submit(ME, { kind: 'idea', text: 'Short one' }, GUILD));
  assert.deepEqual(idea.writes[0].row, {
    kind: 'idea', topic: 'other', title: 'Short one', source: 'discord',
    source_link: `https://discord.com/channels/${GUILD}/${CHANNEL}/${MESSAGE}`, created_by: ME.user_id
  });

  const note = await send(t, submit(ME, { kind: `vendor:${VENDOR.id}` }));
  assert.deepEqual(note.writes, [{ table: 'contact_notes', row: {
    contact: VENDOR.id, author: ME.user_id, body: 'Call the printer about the matte finish\nThey said Friday works', link: LINK
  } }]);
});

endpointTest('a long first line is cut to a 200-character title', async t => {
  const { writes } = await send(t, submit(ME, { kind: 'idea', text: 'x'.repeat(250) }));
  assert.equal(writes[0].row.title, `${'x'.repeat(199)}…`);
  assert.equal(writes[0].row.notes, 'x'.repeat(250));
  // An emoji at the cut stays whole: half of one is text the database refuses.
  const emoji = await send(t, submit(ME, { kind: 'idea', text: `${'x'.repeat(198)}😀tail` }));
  assert.equal(emoji.writes[0].row.title, `${'x'.repeat(198)}😀…`);
});
