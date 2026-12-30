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
 * The address is then emailed a link to confirm (#638), sent after the reply so
 * its timing tells nothing. POST { token } is the Confirm button on
 * confirm.html; the token is the proof, so it needs no Turnstile check.
 *
 * Env: TURNSTILE_SECRET_KEY, RESEND_API_KEY, SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY.
 */

import { missingEnv } from './lib/stripe-helpers.js';
import { corsHelpers } from './lib/cors.js';
import { supabaseRest } from './lib/supabase-rest.js';
import { verifyTurnstile } from './lib/turnstile.js';
import { sendConfirmation } from './lib/next-batch-confirmation.js';

const { getCorsHeaders, jsonResponse } = corsHelpers({ allowMethods: 'POST, OPTIONS', allowHeaders: 'Content-Type' });

// Stored with each signup. index.html shows the same words beside the checkbox.
export const CONSENT_TEXT = 'Email me news about the next Spirit Guide batch. Unsubscribe at any time. Check our Privacy Policy for details';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const FAILED = 'You couldn’t be signed up. Try again later.';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BAD_LINK = 'This link didn’t work. Sign up again from the home page.';

// PostgREST error bodies can quote the row: log the status only.
function logFailure(what: string, error: unknown) {
  const status = String((error as Error).message).match(/failed: (\d+)/)?.[1];
  console.error(`${what} failed`, status ?? (error as Error).name);
}

const database = () => supabaseRest(Deno.env.get('SUPABASE_URL'), Deno.env.get('SUPABASE_SERVICE_ROLE_KEY'));

async function confirm(request: Request, token: unknown): Promise<Response> {
  if (typeof token !== 'string' || !UUID_RE.test(token)) {
    return jsonResponse(request, 404, { error: BAD_LINK });
  }
  try {
    const found = await database()('rpc/confirm_next_batch_signup', { method: 'POST', body: JSON.stringify({ p_token: token }) });
    return found ? jsonResponse(request, 200, { ok: true }) : jsonResponse(request, 404, { error: BAD_LINK });
  } catch (error) {
    logFailure('Next batch confirm', error);
    return jsonResponse(request, 500, { error: 'Your address couldn’t be confirmed. Try again later.' });
  }
}

export default async function handler(request: Request, context?: { waitUntil?: (p: Promise<unknown>) => void }): Promise<Response> {
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: getCorsHeaders(request) });
  }
  if (request.method !== 'POST') {
    return jsonResponse(request, 405, { error: 'Method not allowed' });
  }

  const missing = missingEnv(
    ['TURNSTILE_SECRET_KEY', 'RESEND_API_KEY', 'SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY'],
    (name: string) => Deno.env.get(name)
  );
  if (missing.length > 0) {
    console.error(`Next batch signup: missing env vars: ${missing.join(', ')}`);
    return jsonResponse(request, 503, { error: FAILED });
  }

  const body = await request.json().catch(() => null);
  if (body?.token !== undefined) return confirm(request, body.token);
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
    const rest = database();
    await rest('rpc/add_next_batch_signup', {
      method: 'POST',
      body: JSON.stringify({ p_email: email, p_consent_text: CONSENT_TEXT }),
    });
    // The signup is stored: a failed send still gets the same reply.
    const sending = sendConfirmation(rest, email, Deno.env.get('RESEND_API_KEY'))
      .catch((error: unknown) => logFailure('Next batch confirmation', error));
    if (context?.waitUntil) context.waitUntil(sending);
    else await sending;
  } catch (error) {
    logFailure('Next batch signup', error);
    return jsonResponse(request, 500, { error: FAILED });
  }
  return jsonResponse(request, 200, { ok: true });
}

export const config = {
  path: '/api/next-batch'
};
