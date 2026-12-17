/**
 * Netlify Edge Function: self-serve account deletion
 * Runs on Deno at the edge.
 *
 * POST { confirm: 'DELETE' } with the user's Supabase access token. Deletes the
 * caller's own account and nothing else. What goes and what stays is promised in
 * privacy.html; keep the two in step (docs/agents/privacy.md).
 *
 * Every step is safe to repeat: a failure answers 500 and the user tries again.
 * Stripe goes first, so no account is ever gone while still being billed; a
 * checkout paid meanwhile is undone by the Stripe webhook.
 *
 * Env: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, STRIPE_SECRET_KEY (only needed
 * for accounts with a Stripe customer).
 */

import { isMissingCustomer, missingEnv } from './lib/stripe-helpers.js';
import { cancelSubscription, stripeRequest } from './lib/stripe-api.js';
import { supabaseRest } from './lib/supabase-rest.js';
import { corsHelpers } from './lib/cors.js';

const { getCorsHeaders, jsonResponse } = corsHelpers({ allowMethods: 'POST, OPTIONS', allowHeaders: 'Content-Type, Authorization' });

const PAGE = 1000;
type Rest = ReturnType<typeof supabaseRest>;

/** Expires open Checkout sessions, then cancels every subscription now, unprorated. */
async function endBilling(customer: string) {
  const id = encodeURIComponent(customer);
  try {
    const sessions = await stripeRequest('GET', `checkout/sessions?customer=${id}&status=open&limit=100`);
    for (const s of sessions.data) await stripeRequest('POST', `checkout/sessions/${s.id}/expire`);
    const subs = await stripeRequest('GET', `subscriptions?customer=${id}&limit=100`);
    for (const s of subs.data) await cancelSubscription(s);
  } catch (error) {
    // A customer id from another key bills nothing (#258), but only a live key can say so:
    // a preview's sandbox key reads the live database, and the live customers it can't see do bill.
    const live = Deno.env.get('STRIPE_SECRET_KEY')?.includes('_live_');
    if (!live || !isMissingCustomer((error as { stripeError?: unknown }).stripeError)) throw error;
  }
}

// rest() parses the answer as JSON, so a change must ask for its rows back.
const changeRows = (rest: Rest, method: string, path: string, body?: unknown) =>
  rest(path, { method, headers: { 'Prefer': 'return=representation' }, ...(body ? { body: JSON.stringify(body) } : {}) });

/** Closes commissions and removes the private address behind them. */
async function closeCommissions(rest: Rest, artistId: string) {
  await changeRows(rest, 'PATCH', `gallery_artists?id=eq.${artistId}`, { commissions_open: false, commission_note: '' });
  await changeRows(rest, 'DELETE', `gallery_artist_contacts?artist_id=eq.${artistId}`);
}

/** Closes the artist page, or deletes it when it shows no approved work. Returns the page if it stays. */
async function closeArtistPage(rest: Rest, userId: string): Promise<{ id: string; avatar_url: string | null } | undefined> {
  const [artist] = await rest(`gallery_artists?user_id=eq.${userId}&select=id,avatar_url`);
  if (!artist) return undefined;
  await closeCommissions(rest, artist.id);
  const approved = await rest(`gallery_artworks?artist_id=eq.${artist.id}&status=eq.approved&select=id&limit=1`);
  if (approved.length) return artist;
  await changeRows(rest, 'DELETE', `gallery_artists?id=eq.${artist.id}`);
  return undefined;
}

/** Deletes pending and rejected uploads, and every file in the folder that no approved work or `avatar` uses. */
async function clearUploads(rest: Rest, url: string, key: string, userId: string, avatar: string) {
  // By folder too: once the account is gone, uploader_id is NULL.
  await changeRows(rest, 'DELETE', `gallery_artworks?or=(uploader_id.eq.${userId},image_path.like.${userId}/*)&status=neq.approved`);

  const headers = { 'apikey': key, 'Authorization': `Bearer ${key}`, 'Content-Type': 'application/json' };
  const files: string[] = [];
  for (let offset = 0; ; offset += PAGE) {
    const res = await fetch(`${url}/storage/v1/object/list/gallery-art`, {
      method: 'POST', headers, body: JSON.stringify({ prefix: userId, limit: PAGE, offset }),
    });
    if (!res.ok) throw new Error(`Storage list failed: ${res.status}`);
    const page = await res.json();
    files.push(...page.map((f: { name: string }) => `${userId}/${f.name}`));
    if (page.length < PAGE) break;
  }
  // Paged like the files: a kept image missing from this list would be deleted.
  const keep = new Set<string>();
  for (let offset = 0; ; offset += PAGE) {
    const page = await rest(`gallery_artworks?status=eq.approved&image_path=like.${userId}/*&select=image_path&order=id&limit=${PAGE}&offset=${offset}`);
    for (const a of page) keep.add(a.image_path);
    if (page.length < PAGE) break;
  }
  const doomed = files.filter((path) => !keep.has(path) && !avatar.endsWith(`/gallery-art/${path}`));
  // Storage takes at most PAGE files per delete.
  for (let i = 0; i < doomed.length; i += PAGE) {
    const res = await fetch(`${url}/storage/v1/object/gallery-art`, {
      method: 'DELETE', headers, body: JSON.stringify({ prefixes: doomed.slice(i, i + PAGE) }),
    });
    if (!res.ok) throw new Error(`Storage delete failed: ${res.status}`);
  }
}

export default async function handler(request: Request): Promise<Response> {
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: getCorsHeaders(request) });
  }
  if (request.method !== 'POST') {
    return jsonResponse(request, 405, { error: 'Method not allowed' });
  }

  const failed = 'Your account could not be deleted. Try again, or email prismmtg@gmail.com.';
  const missing = missingEnv(['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY'], (name: string) => Deno.env.get(name));
  if (missing.length > 0) {
    console.error(`Account delete: missing env vars: ${missing.join(', ')}`);
    return jsonResponse(request, 500, { error: failed });
  }
  const url = Deno.env.get('SUPABASE_URL') as string;
  const key = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') as string;

  try {
    const token = request.headers.get('authorization')?.replace(/^Bearer\s+/i, '');
    if (!token) return jsonResponse(request, 401, { error: 'Not signed in' });
    const body = await request.json().catch(() => null);
    if (body?.confirm !== 'DELETE') return jsonResponse(request, 400, { error: 'Type DELETE to confirm.' });
    const userRes = await fetch(`${url}/auth/v1/user`, { headers: { 'apikey': key, 'Authorization': `Bearer ${token}` } });
    if (!userRes.ok) return jsonResponse(request, 401, { error: 'Invalid session' });
    const { id: userId } = await userRes.json();
    const rest = supabaseRest(url, key);

    // An Ops task must have an owner, so someone has to hand them over first.
    const team = await rest(`team_members?user_id=eq.${userId}&select=user_id`);
    const tasks = await rest(`ops_items?owner=eq.${userId}&kind=eq.task&select=id&limit=1`);
    if (team.length || tasks.length) {
      return jsonResponse(request, 409, { error: 'Team accounts are deleted by hand. Email prismmtg@gmail.com.' });
    }

    const stopBilling = async () => {
      const [row] = await rest(`stripe_customers?user_id=eq.${userId}&select=stripe_customer_id`);
      if (row) await endBilling(row.stripe_customer_id);
      return row?.stripe_customer_id as string | undefined;
    };
    await stopBilling();

    const page = await closeArtistPage(rest, userId);
    const clearFiles = () => clearUploads(rest, url, key, userId, page?.avatar_url ?? '');
    await clearFiles();

    // These two keys have no ON DELETE and would block the delete.
    await changeRows(rest, 'PATCH', `gallery_artworks?reviewed_by=eq.${userId}`, { reviewed_by: null });
    await changeRows(rest, 'PATCH', `gallery_artist_claims?reviewed_by=eq.${userId}`, { reviewed_by: null });
    // privacy.html promises these go. The foreign key cascades too, which catches a log written after this.
    await changeRows(rest, 'DELETE', `app_logs?user_id=eq.${userId}`);

    // Again, while a failure can still be retried: another tab may have checked out meanwhile.
    const customer = await stopBilling();

    const deleted = await fetch(`${url}/auth/v1/admin/users/${userId}`, {
      method: 'DELETE', headers: { 'apikey': key, 'Authorization': `Bearer ${key}` },
    });
    if (!deleted.ok) throw new Error(`Auth delete failed: ${deleted.status} ${await deleted.text()}`);

    // The account is gone, so no tab can add rows any more and no retry is possible: sweep
    // up what one wrote during the cleanup, each on its own, and log what fails. A checkout
    // that still gets paid is cancelled and refunded by the Stripe webhook.
    // shortcut: a tab's token can still upload a file with no row until it expires (about an
    // hour); nothing links to it. Sweep the folder on a schedule if that ever matters.
    const late = await Promise.allSettled([
      customer && endBilling(customer),
      page && closeCommissions(rest, page.id),
      clearFiles(),
    ]);
    for (const result of late) {
      if (result.status === 'rejected') console.error(`Account delete: CHECK BY HAND, user ${userId} customer ${customer} artist ${page?.id}:`, result.reason);
    }

    return jsonResponse(request, 200, { deleted: true });
  } catch (error) {
    console.error('Account delete error:', error);
    return jsonResponse(request, 500, { error: failed });
  }
}

export const config = {
  path: '/api/account-delete'
};
