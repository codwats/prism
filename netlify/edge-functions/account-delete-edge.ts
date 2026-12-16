/**
 * Netlify Edge Function: self-serve account deletion
 * Runs on Deno at the edge.
 *
 * POST { confirm: 'DELETE' } with the user's Supabase access token. Deletes the
 * caller's own account and nothing else. What goes and what stays is promised in
 * privacy.html; keep the two in step (docs/agents/privacy.md).
 *
 * Every step is safe to repeat: a failure answers 500 and the user tries again.
 * Stripe goes first, so no account is ever gone while still being billed.
 *
 * Env: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, STRIPE_SECRET_KEY (only needed
 * for accounts with a Stripe customer).
 */

import { isMissingCustomer, missingEnv } from './lib/stripe-helpers.js';
import { supabaseRest } from './lib/supabase-rest.js';
import { corsHelpers } from './lib/cors.js';

const { getCorsHeaders, jsonResponse } = corsHelpers({ allowMethods: 'POST, OPTIONS', allowHeaders: 'Content-Type, Authorization' });

const PAGE = 1000;
type Rest = ReturnType<typeof supabaseRest>;

async function stripe(method: string, path: string) {
  const res = await fetch(`https://api.stripe.com/v1/${path}`, {
    method,
    headers: { 'Authorization': `Bearer ${Deno.env.get('STRIPE_SECRET_KEY')}` },
  });
  const data = await res.json();
  if (!res.ok) throw Object.assign(new Error(`Stripe ${method} ${path} failed: ${res.status}`), { stripeError: data?.error });
  return data;
}

/** Expires open Checkout sessions, then cancels every subscription now, unprorated. */
async function endBilling(customer: string) {
  const id = encodeURIComponent(customer);
  try {
    const sessions = await stripe('GET', `checkout/sessions?customer=${id}&status=open&limit=100`);
    for (const s of sessions.data) await stripe('POST', `checkout/sessions/${s.id}/expire`);
    const subs = await stripe('GET', `subscriptions?customer=${id}&limit=100`);
    for (const s of subs.data) {
      if (s.status !== 'canceled' && s.status !== 'incomplete_expired') await stripe('DELETE', `subscriptions/${s.id}`);
    }
  } catch (error) {
    // A customer id from another key bills nothing (#258).
    if (!isMissingCustomer((error as { stripeError?: unknown }).stripeError)) throw error;
  }
}

const write = (rest: Rest, method: string, path: string, body?: unknown) =>
  rest(path, { method, headers: { 'Prefer': 'return=representation' }, ...(body ? { body: JSON.stringify(body) } : {}) });

/** Removes pending and rejected uploads and closes or removes the artist page. Returns the page id. */
async function clearGallery(rest: Rest, url: string, key: string, userId: string): Promise<string | undefined> {
  await write(rest, 'DELETE', `gallery_artworks?uploader_id=eq.${userId}&status=neq.approved`);

  const [artist] = await rest(`gallery_artists?user_id=eq.${userId}&select=id,avatar_url`);
  let avatar = '';
  if (artist) {
    await write(rest, 'DELETE', `gallery_artist_contacts?artist_id=eq.${artist.id}`);
    const approved = await rest(`gallery_artworks?artist_id=eq.${artist.id}&status=eq.approved&select=id&limit=1`);
    if (approved.length) {
      avatar = artist.avatar_url ?? '';
      await write(rest, 'PATCH', `gallery_artists?id=eq.${artist.id}`, { commissions_open: false, commission_note: '' });
    } else {
      await write(rest, 'DELETE', `gallery_artists?id=eq.${artist.id}`);
    }
  }

  // The whole folder, so files that never got a row go too. Approved images and a kept page's avatar stay.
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
  const kept = await rest(`gallery_artworks?status=eq.approved&image_path=like.${userId}/*&select=image_path`);
  const keep = new Set(kept.map((a: { image_path: string }) => a.image_path));
  const doomed = files.filter((path) => !keep.has(path) && !avatar.endsWith(`/gallery-art/${path}`));
  if (doomed.length) {
    const res = await fetch(`${url}/storage/v1/object/gallery-art`, {
      method: 'DELETE', headers, body: JSON.stringify({ prefixes: doomed }),
    });
    if (!res.ok) throw new Error(`Storage delete failed: ${res.status}`);
  }
  return artist?.id;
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

    const findCustomer = async () => {
      const [row] = await rest(`stripe_customers?user_id=eq.${userId}&select=stripe_customer_id`);
      if (row && !Deno.env.get('STRIPE_SECRET_KEY')) throw new Error('STRIPE_SECRET_KEY is not set');
      return row?.stripe_customer_id as string | undefined;
    };
    let customer = await findCustomer();
    if (customer) await endBilling(customer);

    const artistId = await clearGallery(rest, url, key, userId);

    // These two keys have no ON DELETE and would block the delete.
    await write(rest, 'PATCH', `gallery_artworks?reviewed_by=eq.${userId}`, { reviewed_by: null });
    await write(rest, 'PATCH', `gallery_artist_claims?reviewed_by=eq.${userId}`, { reviewed_by: null });
    // Some log rows carry the email, so unlinking them is not enough.
    await write(rest, 'DELETE', `app_logs?user_id=eq.${userId}`);

    // Read again: a first checkout in another tab creates the row mid-cleanup, and the delete removes it.
    customer = await findCustomer();

    const deleted = await fetch(`${url}/auth/v1/admin/users/${userId}`, {
      method: 'DELETE', headers: { 'apikey': key, 'Authorization': `Bearer ${key}` },
    });
    if (!deleted.ok) throw new Error(`Auth delete failed: ${deleted.status} ${await deleted.text()}`);

    // The account is gone, so a retry is impossible: log what a late write left behind.
    try {
      // A settings save during cleanup recreates the contact; a checkout in another tab starts billing.
      if (artistId) await write(rest, 'DELETE', `gallery_artist_contacts?artist_id=eq.${artistId}`);
      if (customer) await endBilling(customer);
    } catch (error) {
      console.error(`Account delete: CHECK BY HAND, customer ${customer} artist ${artistId}:`, error);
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
