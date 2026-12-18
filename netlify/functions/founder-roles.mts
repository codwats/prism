/**
 * Netlify scheduled Function: the Discord Founder role (#207).
 *
 * Each run gives the Founder role (DISCORD_FOUNDER_ROLE_ID) on the server
 * (DISCORD_GUILD_ID) to every Founder with Discord linked who is in the server
 * and lacks it. founder_discord_ids() lists them; the server's member list
 * (1000 a page) says who is there and holds what, so a run with nothing to do
 * makes no grant. A Founder who links Discord or joins later is picked up by a
 * later run. Nothing is ever removed.
 *
 * The bot needs Manage Roles, a top role above the Founder role, and the
 * Server Members Intent (Developer Portal, Bot) to list members. A failed
 * grant is logged and the others go on; the run then answers 502.
 *
 * Env: DISCORD_BOT_TOKEN, DISCORD_GUILD_ID, DISCORD_FOUNDER_ROLE_ID,
 * SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY. Any unset: log once, do nothing.
 */

import { missingEnv } from '../edge-functions/lib/stripe-helpers.js';
import { supabaseRest } from '../edge-functions/lib/supabase-rest.js';

const API = 'https://discord.com/api/v10';
// Scheduled functions stop at 30 s; grants left over go to the next run.
const BUDGET_MS = 20_000;
const PAGE = 1000; // Discord's most members per list request, and PostgREST's most rows

export default async function handler(): Promise<Response> {
  const missing = missingEnv(['DISCORD_BOT_TOKEN', 'DISCORD_GUILD_ID', 'DISCORD_FOUNDER_ROLE_ID', 'SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY'],
    (name: string) => process.env[name]);
  if (missing.length > 0) {
    console.warn(`Founder roles: missing env vars, nothing done: ${missing.join(', ')}`);
    return new Response(null, { status: 204 });
  }
  const { SUPABASE_URL: url, SUPABASE_SERVICE_ROLE_KEY: key, DISCORD_BOT_TOKEN: bot,
    DISCORD_GUILD_ID: guild, DISCORD_FOUNDER_ROLE_ID: role } = process.env;
  const deadline = Date.now() + BUDGET_MS;

  // Retries a 429 after the delay Discord reports; a delay past the deadline returns the 429.
  async function discordFetch(path: string, method = 'GET'): Promise<Response> {
    for (;;) {
      const res = await fetch(`${API}${path}`, { method, headers: { 'Authorization': `Bot ${bot}` } });
      if (res.status !== 429) return res;
      const body = await res.clone().json().catch(() => ({}));
      const wait = Number(body.retry_after ?? res.headers.get('Retry-After') ?? 1) * 1000;
      if (Date.now() + wait > deadline) return res;
      await new Promise(resolve => setTimeout(resolve, wait));
    }
  }

  // PostgREST returns at most 1000 rows a request, so page in a stable order.
  const db = supabaseRest(url, key);
  const ids: string[] = [];
  for (;;) {
    const rows: { discord_id: string }[] = await db(`rpc/founder_discord_ids?order=discord_id&limit=${PAGE}&offset=${ids.length}`,
      { method: 'POST', body: '{}' });
    ids.push(...rows.map(r => r.discord_id));
    if (rows.length < PAGE) break;
  }
  if (ids.length === 0) {
    console.log('Founder roles: 0 Founders with Discord linked');
    return new Response(null, { status: 204 });
  }

  const memberRoles = new Map<string, string[]>();
  for (let after = '0'; ;) {
    const res = await discordFetch(`/guilds/${guild}/members?limit=${PAGE}&after=${after}`);
    if (!res.ok) {
      console.error(`Founder roles: listing server members failed: ${res.status} ${await res.text()}`);
      return new Response(null, { status: 502 });
    }
    const page: { user: { id: string }, roles: string[] }[] = await res.json();
    for (const m of page) memberRoles.set(m.user.id, m.roles);
    if (page.length < PAGE) break;
    after = page[page.length - 1].user.id;
  }
  if (memberRoles.size === 0) {
    // The bot itself is a member, so an empty list means Discord withheld it.
    console.error('Founder roles: the server member list came back empty: turn on the Server Members Intent (Developer Portal, Bot)');
    return new Response(null, { status: 502 });
  }

  let failed = false, inServer = 0, held = 0, granted = 0;
  for (const id of ids) {
    if (Date.now() > deadline) {
      console.warn('Founder roles: out of time, the next run grants the rest');
      break;
    }
    const roles = memberRoles.get(id);
    if (!roles) continue; // not in the server
    inServer++;
    if (roles.includes(role)) { held++; continue; }
    const res = await discordFetch(`/guilds/${guild}/members/${id}/roles/${role}`, 'PUT').catch((e: Error) => e);
    if (res instanceof Error) {
      failed = true;
      console.error(`Founder roles: grant to ${id} failed: ${res.message}`);
      continue;
    }
    if (res.ok) { granted++; continue; }
    if (res.status === 404) continue; // left the server since the list
    failed = true;
    console.error(`Founder roles: grant to ${id} failed: ${res.status} ${await res.text()}`);
    if (res.status === 429) break; // out of time: the next run picks the rest up
  }
  console.log(`Founder roles: ${ids.length} Founders with Discord linked, ${inServer} in the server, ${held} already had the role, ${granted} granted`);
  return new Response(null, { status: failed ? 502 : 204 });
}

export const config = { schedule: '@hourly' };
