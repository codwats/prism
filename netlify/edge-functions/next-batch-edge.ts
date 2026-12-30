/**
 * Netlify Edge Function: next batch signup (#601)
 * Runs on Deno at the edge.
 *
 * POST { email, consent: true, turnstileToken } from the home page, signed in or
 * not. Stores the address with the consent wording below in next_batch_signups,
 * the record of consent. A repeat address (any letter case) gets the same reply
 * and leaves its first row, so the reply never tells who is on the list. The
 * email never goes into a log.
 *
 * Env: TURNSTILE_SECRET_KEY, SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY.
 */

import { missingEnv } from './lib/stripe-helpers.js';
import { corsHelpers } from './lib/cors.js';
import { supabaseRest } from './lib/supabase-rest.js';
import { verifyTurnstile } from './lib/turnstile.js';

const { getCorsHeaders, jsonResponse } = corsHelpers({ allowMethods: 'POST, OPTIONS', allowHeaders: 'Content-Type' });

// Stored with each signup. index.html shows the same words beside the checkbox.
export const CONSENT_TEXT = 'Email me news about the next Spirit Guide batch. DefCat Productions, 8611 Concord Mills Blvd #252, Concord, NC 28027, USA (prismmtg@gmail.com) sends it, and I can ask to be removed at any time.';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const FAILED = 'You couldn’t be signed up. Try again later.';

export default async function handler(request: Request): Promise<Response> {
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: getCorsHeaders(request) });
  }
  if (request.method !== 'POST') {
    return jsonResponse(request, 405, { error: 'Method not allowed' });
  }

  const missing = missingEnv(
    ['TURNSTILE_SECRET_KEY', 'SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY'],
    (name: string) => Deno.env.get(name)
  );
  if (missing.length > 0) {
    console.error(`Next batch signup: missing env vars: ${missing.join(', ')}`);
    return jsonResponse(request, 503, { error: FAILED });
  }

  const body = await request.json().catch(() => null);
  const email = typeof body?.email === 'string' ? body.email.trim() : '';
  if (email.length > 254 || !EMAIL_RE.test(email)) {
    return jsonResponse(request, 400, { error: 'Enter a valid email address.' });
  }
  if (body.consent !== true) {
    return jsonResponse(request, 400, { error: 'Tick the box to get the email.' });
  }
  if (typeof body.turnstileToken !== 'string' || !body.turnstileToken) {
    return jsonResponse(request, 400, { error: 'Complete the human check.' });
  }

  try {
    if (!(await verifyTurnstile(body.turnstileToken, Deno.env.get('TURNSTILE_SECRET_KEY')))) {
      return jsonResponse(request, 403, { error: 'The human check failed. Try again.' });
    }
    const rest = supabaseRest(Deno.env.get('SUPABASE_URL'), Deno.env.get('SUPABASE_SERVICE_ROLE_KEY'));
    await rest('next_batch_signups', {
      method: 'POST',
      headers: { 'Prefer': 'return=representation' },
      body: JSON.stringify({ email, consent_text: CONSENT_TEXT }),
    });
  } catch (error) {
    // PostgREST error bodies can quote the row: log the status only.
    const status = String((error as Error).message).match(/failed: (\d+)/)?.[1];
    // 409 is the unique index: already on the list.
    if (status !== '409') {
      console.error('Next batch signup failed', status ?? (error as Error).name);
      return jsonResponse(request, 500, { error: FAILED });
    }
  }
  return jsonResponse(request, 200, { ok: true });
}

export const config = {
  path: '/api/next-batch'
};
