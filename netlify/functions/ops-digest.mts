/**
 * Netlify scheduled Function: the Monday ops digest (#558).
 *
 * One post in the team's Discord channel (DISCORD_DIGEST_CHANNEL_ID): each
 * person's past due, due this week and waiting tasks, and the team's new ideas
 * and contact notes (digestMessages in js/modules/ops.js). Nothing to say, no
 * post. It names people and pings no one. Nothing else in the ops app posts.
 *
 * The bot needs View Channel and Send Messages in that channel; a refused post
 * is logged and the run answers 502.
 *
 * Env: DISCORD_BOT_TOKEN, DISCORD_DIGEST_CHANNEL_ID, SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY.
 */

import { digestMessages } from '../../js/modules/ops.js';
import { missingEnv } from '../edge-functions/lib/stripe-helpers.js';
import { supabaseRest } from '../edge-functions/lib/supabase-rest.js';

export default async function handler(): Promise<Response> {
  const missing = missingEnv(['DISCORD_BOT_TOKEN', 'DISCORD_DIGEST_CHANNEL_ID', 'SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY'],
    (name: string) => process.env[name]);
  if (missing.length > 0) {
    console.error(`Ops digest: missing env vars: ${missing.join(', ')}`);
    return new Response(null, { status: 503 });
  }
  const { SUPABASE_URL: url, SUPABASE_SERVICE_ROLE_KEY: key, DISCORD_BOT_TOKEN: bot, DISCORD_DIGEST_CHANNEL_ID: channel } = process.env;
  const db = supabaseRest(url, key);

  const since = new Date(Date.now() - 7 * 864e5).toISOString();
  const [items, contacts, notes, members] = await Promise.all([
    // Open items only: all the digest shows (a done task holds nothing up), and done ones
    // piling up would otherwise push open ones past PostgREST's 1000-row page.
    db('ops_items?status=eq.open&select=id,kind,title,owner,due,status,waits_on,waits_on_item,created_at'),
    db('contacts?select=id,name'),
    db(`contact_notes?created_at=gte.${encodeURIComponent(since)}&select=contact,body,created_at`),
    db('team_members?select=user_id,name&order=name'),
  ]);

  for (const content of digestMessages({ members, items, contacts, notes })) {
    const res = await fetch(`https://discord.com/api/v10/channels/${channel}/messages`, {
      method: 'POST',
      headers: { 'Authorization': `Bot ${bot}`, 'Content-Type': 'application/json' },
      // No link previews (flag 4), and no text in it pings anyone.
      body: JSON.stringify({ content, flags: 4, allowed_mentions: { parse: [] } }),
    });
    if (!res.ok) {
      console.error(`Ops digest: post to channel failed: ${res.status} ${await res.text()}`);
      return new Response(null, { status: 502 });
    }
  }
  return new Response(null, { status: 204 });
}

// Mondays 16:00 UTC: 8 am Pacific in winter, 9 am in summer. It is Monday in
// UTC too, so weekRange (server local time, UTC) gives the team's week.
export const config = { schedule: '0 16 * * 1' };
