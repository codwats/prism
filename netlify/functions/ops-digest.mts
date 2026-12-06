/**
 * Netlify scheduled Function: the Monday ops digest (#558).
 *
 * One Discord DM to each team member with a linked Discord account: their past
 * due, due this week and waiting tasks, and the team's new ideas and contact
 * notes (digestMessages in js/modules/ops.js). A member with nothing to read
 * gets no ping. Nothing else in the ops app sends pings.
 *
 * A bot can DM only someone it shares a server with, so each member must be in
 * the server the app is installed in. One failed DM is logged and the rest
 * still go; the run then answers 502.
 *
 * Env: DISCORD_BOT_TOKEN, SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY.
 */

import { digestMessages } from '../../js/modules/ops.js';
import { missingEnv } from '../edge-functions/lib/stripe-helpers.js';
import { supabaseRest } from '../edge-functions/lib/supabase-rest.js';

export default async function handler(): Promise<Response> {
  const missing = missingEnv(['DISCORD_BOT_TOKEN', 'SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY'], (name: string) => process.env[name]);
  if (missing.length > 0) {
    console.error(`Ops digest: missing env vars: ${missing.join(', ')}`);
    return new Response(null, { status: 503 });
  }
  const { SUPABASE_URL: url, SUPABASE_SERVICE_ROLE_KEY: key, DISCORD_BOT_TOKEN: bot } = process.env;
  const db = supabaseRest(url, key);
  const discord = async (path: string, body: object) => {
    const res = await fetch(`https://discord.com/api/v10${path}`,
      { method: 'POST', headers: { 'Authorization': `Bot ${bot}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    if (!res.ok) throw new Error(`Discord ${path} failed: ${res.status} ${await res.text()}`);
    return res.json();
  };

  const since = new Date(Date.now() - 7 * 864e5).toISOString();
  const [items, contacts, notes, members] = await Promise.all([
    db('ops_items?select=id,kind,title,owner,due,status,waits_on,waits_on_item,created_at'),
    db('contacts?select=id,name'),
    db(`contact_notes?created_at=gte.${encodeURIComponent(since)}&select=contact,body,created_at`),
    db('rpc/team_discord_ids', { method: 'POST', body: '{}' }),
  ]);

  let failed = 0;
  for (const member of members) {
    const messages = digestMessages(member.user_id, { items, contacts, notes });
    if (messages.length === 0) continue;
    try {
      const channel = await discord('/users/@me/channels', { recipient_id: member.discord_id });
      for (const content of messages) {
        // No link previews (flag 4), and no text in it pings anyone.
        await discord(`/channels/${channel.id}/messages`, { content, flags: 4, allowed_mentions: { parse: [] } });
      }
    } catch (error) {
      failed += 1;
      console.error(`Ops digest: DM to team member ${member.user_id} failed`, error);
    }
  }
  return new Response(null, { status: failed ? 502 : 204 });
}

// Mondays 16:00 UTC: 8 am Pacific in winter, 9 am in summer. It is Monday in
// UTC too, so weekRange (server local time, UTC) gives the team's week.
export const config = { schedule: '0 16 * * 1' };
