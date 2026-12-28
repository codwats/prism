/**
 * Netlify Edge Function: PRISM ops Discord app (#558).
 *
 * Discord POSTs every interaction here. A request whose Ed25519 signature does
 * not verify against DISCORD_PUBLIC_KEY is a 401. Writes go in as the service
 * role, in the name of the PRISM account linked to the Discord user
 * (user_for_discord) and only when that account is on the team.
 *
 * Discord's numbers: interaction type 1 ping, 2 command, 4 autocomplete, 5
 * form submit; reply type 4 message, 8 autocomplete choices, 9 form; flags 64
 * ephemeral, 4 no link previews; form parts 18 label, 3 select, 4 text input,
 * 10 text display.
 *
 * Env: DISCORD_PUBLIC_KEY, SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY.
 */

import { missingEnv } from './lib/stripe-helpers.js';
import { supabaseRest } from './lib/supabase-rest.js';
import { formatDay, OPS_URL as OPS } from '../../js/modules/ops.js';

const hexBytes = (hex: string) => new Uint8Array((hex.match(/../g) ?? []).map(b => parseInt(b, 16)));

async function verified(request: Request, body: string, publicKey: string): Promise<boolean> {
  const signature = request.headers.get('x-signature-ed25519') ?? '';
  const timestamp = request.headers.get('x-signature-timestamp') ?? '';
  if (!/^[0-9a-f]{128}$/i.test(signature) || !timestamp) return false;
  const key = await crypto.subtle.importKey('raw', hexBytes(publicKey), { name: 'Ed25519' }, false, ['verify']);
  return crypto.subtle.verify({ name: 'Ed25519' }, key, hexBytes(signature), new TextEncoder().encode(timestamp + body));
}

export default async function handler(request: Request): Promise<Response> {
  if (request.method !== 'POST') return new Response(null, { status: 405 });
  const missing = missingEnv(['DISCORD_PUBLIC_KEY', 'SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY'], (name: string) => Deno.env.get(name));
  if (missing.length > 0) {
    console.error(`Discord interactions: missing env vars: ${missing.join(', ')}`);
    return new Response(null, { status: 503 });
  }
  const body = await request.text();
  if (!await verified(request, body, Deno.env.get('DISCORD_PUBLIC_KEY') as string)) {
    // Discord also sends bad signatures on purpose, to check this answer.
    console.warn(`Discord interactions: signature did not verify (signature header ${request.headers.has('x-signature-ed25519') ? 'present' : 'missing'})`);
    return new Response('invalid request signature', { status: 401 });
  }
  const interaction = JSON.parse(body);
  console.log(`Discord interaction: type ${interaction.type}${interaction.data?.name ? `, ${interaction.data.name}` : ''}`);
  if (interaction.type === 1) return Response.json({ type: 1 });

  const db = supabase(Deno.env.get('SUPABASE_URL') as string, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') as string);
  const isAutocomplete = interaction.type === 4;
  try {
    const member = await teamMember(db, interaction.member?.user?.id ?? interaction.user?.id);
    if (!member) return isAutocomplete ? choices([]) : reply(NOT_TEAM);
    const { name } = interaction.data ?? {};
    // A subcommand (/vendor note) carries its options one level down.
    const top = interaction.data?.options ?? [];
    const options = top[0]?.type === 1 ? top[0].options ?? [] : top;
    const opt = (key: string) => options.find((o: { name: string }) => o.name === key)?.value;

    if (isAutocomplete) {
      const typed = String(opt('vendor') ?? '').trim().toLowerCase();
      const matches = (await vendors(db)).filter(v => v.name.toLowerCase().includes(typed));
      return choices(matches.slice(0, 25).map(v => ({ name: v.name.slice(0, 100), value: v.id })));
    }
    if (interaction.type === 2 && name === 'task') {
      const owner = opt('owner') ? await teamMember(db, opt('owner')) : member;
      return reply(await addTask(db, member, { title: opt('title'), due: opt('due'), owner }));
    }
    if (interaction.type === 2 && name === 'idea') {
      return reply(await addIdea(db, member, { title: opt('title'), topic: opt('topic') }));
    }
    if (interaction.type === 2 && name === 'vendor') {
      return reply(await addVendorNote(db, member, { vendor: opt('vendor'), text: opt('text') }));
    }
    if (interaction.type === 2 && name === CAPTURE) return await captureForm(db, member, interaction);
    if (interaction.type === 5) return reply(await capture(db, member, interaction));
    return reply('That command is not one this app knows.');
  } catch (error) {
    console.error('Discord interactions error:', error);
    return isAutocomplete ? choices([]) : reply('That did not save. Try again in a moment, or add it on the ops page.');
  }
}

const NO_TEXT = 'That needs some text. Nothing was saved.';
const NOT_TEAM = 'This app is for the PRISM team. If you are on it, connect Discord on your PRISM profile first: https://prismmtg.com/profile.html';
// Private to the caller, no link previews, and pasted text never pings anyone.
const reply = (content: string) =>
  Response.json({ type: 4, data: { content, flags: 64 | 4, allowed_mentions: { parse: [] } } });

type Db = ReturnType<typeof supabase>;
type Member = { user_id: string; name: string };

function supabase(url: string, key: string) {
  const call = supabaseRest(url, key);
  return {
    get: (path: string) => call(path),
    rpc: (fn: string, args: object) => call(`rpc/${fn}`, { method: 'POST', body: JSON.stringify(args) }),
    insert: async (table: string, row: object) =>
      (await call(table, { method: 'POST', headers: { 'Prefer': 'return=representation' }, body: JSON.stringify(row) }))[0],
  };
}

// The team member a Discord user is, or null: unlinked, or linked but not on the team.
async function teamMember(db: Db, discordId: unknown): Promise<Member | null> {
  if (typeof discordId !== 'string' || !/^\d{1,20}$/.test(discordId)) return null;
  return memberById(db, await db.rpc('user_for_discord', { discord_id: discordId }));
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
async function memberById(db: Db, userId: unknown): Promise<Member | null> {
  if (typeof userId !== 'string' || !UUID_RE.test(userId)) return null;
  const [member] = await db.get(`team_members?user_id=eq.${userId}&select=user_id,name`);
  return member ?? null;
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const iso = (d: Date) => d.toISOString().slice(0, 10);

// '2026-12-09', or 'Dec 9' / 'December 9': this year, or next if that day has
// passed. "Passed" means before yesterday in UTC, so a day typed in the evening
// in the Americas (already tomorrow in UTC, even next year) stays this year.
// Null when not a real date, or a year before 2000 (a typo).
export function parseDue(text: unknown, today = new Date()): string | null {
  const s = String(text ?? '').trim().toLowerCase();
  let y, m, d;
  const isoMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  const dayMatch = /^([a-z]{3})[a-z]*\.? (\d{1,2})$/.exec(s);
  if (isoMatch) [y, m, d] = isoMatch.slice(1).map(Number);
  else if (dayMatch && MONTHS.includes(dayMatch[1])) {
    const yesterday = new Date(today.getTime() - 864e5);
    [y, m, d] = [yesterday.getUTCFullYear(), MONTHS.indexOf(dayMatch[1]) + 1, Number(dayMatch[2])];
    if (iso(new Date(Date.UTC(y, m - 1, d))) < iso(yesterday)) y += 1;
  } else return null;
  if (y < 2000) return null;
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCMonth() === m - 1 && date.getUTCDate() === d ? iso(date) : null;
}

// From a message (the form), an item also keeps the whole message as notes and links back to it.
type From = { notes?: string; link?: string };
const fromFields = ({ notes, link }: From) => ({ ...(notes && { notes }), source: 'discord', ...(link && { source_link: link }) });

async function addTask(db: Db, member: Member, { title, due, owner, ...from }: { title: unknown; due: unknown; owner: Member | null | undefined } & From) {
  const day = parseDue(due);
  if (!day) return 'A task needs a due date, like 2026-12-09 or Dec 9.';
  if (!owner) return 'That person is not on the PRISM team, or has not connected Discord yet.';
  const text = String(title ?? '').trim();
  if (!text) return NO_TEXT;
  const item = await db.insert('ops_items', {
    kind: 'task', title: text, owner: owner.user_id, due: day, ...fromFields(from), created_by: member.user_id
  });
  return `Task added for ${owner.name}, due ${formatDay(day)}: ${text}\n${OPS}#item-${item.id}`;
}

async function addIdea(db: Db, member: Member, { title, topic, ...from }: { title: unknown; topic?: unknown } & From) {
  const text = String(title ?? '').trim();
  if (!text) return NO_TEXT;
  const item = await db.insert('ops_items', {
    kind: 'idea', topic: ['merch', 'cons'].includes(topic as string) ? topic : 'other', title: text,
    ...fromFields(from), created_by: member.user_id
  });
  return `Idea added: ${text}\n${OPS}#item-${item.id}`;
}

const vendors = (db: Db): Promise<{ id: string; name: string }[]> => db.get('contacts?kind=eq.vendor&select=id,name&order=name');

// The vendor picked from autocomplete or the form (its id), or typed by hand (its name).
async function addVendorNote(db: Db, member: Member, { vendor, text, link }: { vendor: unknown; text: unknown; link?: string }) {
  const pick = String(vendor ?? '').trim().toLowerCase();
  const found = (await vendors(db)).find(v => v.id === pick || v.name.trim().toLowerCase() === pick);
  if (!found) return 'No vendor by that name. Pick one from the list, or add the vendor on the ops page first.';
  const body = String(text ?? '').trim();
  if (!body) return NO_TEXT;
  await db.insert('contact_notes', { contact: found.id, author: member.user_id, body, ...(link && { link }) });
  return `Note added to ${found.name}.\n${OPS}`;
}

const CAPTURE = 'Add to PRISM ops';
// place is '<guild id or @me>:<channel id>:<message id>'.
const messageLink = (place: string) => `https://discord.com/channels/${place.replaceAll(':', '/')}`;
const label = (text: string, description: string | null, component: object) =>
  ({ type: 18, label: text, ...(description && { description }), component });

// The message command: one form, prefilled with the message. Its custom_id carries the message's place, for the link.
async function captureForm(db: Db, member: Member, interaction: any) {
  const message = interaction.data.resolved?.messages?.[interaction.data.target_id];
  const [team, vendorList] = await Promise.all([db.get('team_members?select=user_id,name&order=name'), vendors(db)]);
  const content = String(message?.content ?? '').slice(0, 4000);
  const place = `${interaction.guild_id ?? '@me'}:${message?.channel_id ?? interaction.channel_id}:${interaction.data.target_id}`;
  // shortcut: a select holds 25 options, so vendors past the 23rd are left off; give the form a vendor field when there are more.
  // A select holds 25 options too: the caller goes first, so they can always pick themselves.
  const owners = [member, ...team.filter((m: Member) => m.user_id !== member.user_id)].slice(0, 25);
  const kinds = [{ label: 'Task', value: 'task' }, { label: 'Idea', value: 'idea' },
    ...vendorList.map(v => ({ label: `Note on ${v.name}`.slice(0, 100), value: `vendor:${v.id}` }))].slice(0, 25);
  return Response.json({ type: 9, data: {
    custom_id: `capture:${place}`,
    title: CAPTURE,
    components: [
      { type: 10, content: `Saved with a link to the message: ${messageLink(place)}` },
      label('File as', null, { type: 3, custom_id: 'kind', options: kinds }),
      label('Text', 'The first line is the title', { type: 4, custom_id: 'text', style: 2, max_length: 4000, ...(content && { value: content }) }),
      label('Owner', 'Tasks only', { type: 3, custom_id: 'owner', options: owners.map((m: Member) =>
        ({ label: m.name, value: m.user_id, ...(m.user_id === member.user_id && { default: true }) })) }),
      label('Due date', 'Tasks only, like 2026-12-09 or Dec 9', { type: 4, custom_id: 'due', style: 1, max_length: 20, required: false }),
    ],
  } });
}

// The first line, cut to the 200 characters a title holds; the whole text as notes when it says more.
function titleAndNotes(text: string) {
  const first = text.split('\n').find(line => line.trim())?.trim() ?? '';
  // Whole characters, as the database counts them: half an emoji is text it refuses.
  const chars = Array.from(first);
  const title = chars.length > 200 ? `${chars.slice(0, 199).join('')}…` : first;
  return { title, notes: text === title ? undefined : text };
}

// The form sent back. Every field is re-checked here: the client echoes it.
async function capture(db: Db, member: Member, interaction: any) {
  const place = /^capture:((?:\d{1,20}|@me):\d{1,20}:\d{1,20})$/.exec(interaction.data?.custom_id ?? '');
  if (!place) return 'That form is not one this app knows.';
  const link = messageLink(place[1]);
  const fields: Record<string, any> = {};
  for (const row of interaction.data.components ?? []) {
    for (const c of row.component ? [row.component] : row.components ?? []) fields[c.custom_id] = c.values?.[0] ?? c.value;
  }
  const text = String(fields.text ?? '').trim();
  if (!text) return NO_TEXT;
  const kind = String(fields.kind ?? '');
  if (kind.startsWith('vendor:')) return addVendorNote(db, member, { vendor: kind.slice(7), text, link });
  const { title, notes } = titleAndNotes(text);
  if (kind === 'idea') return addIdea(db, member, { title, notes, link });
  if (kind !== 'task') return 'Pick task, idea or a vendor note.';
  return addTask(db, member, { title, due: fields.due, owner: await memberById(db, fields.owner), notes, link });
}

const choices = (list: { name: string; value: string }[]) => Response.json({ type: 8, data: { choices: list } });

export const config = {
  path: '/api/discord-interactions'
};
