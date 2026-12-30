/**
 * Emails the confirm link (#638) to next batch signups never sent one. Safe to
 * run again: the database holds the limits, so past 100 in a day the rest are
 * skipped until tomorrow. Prints counts, never addresses.
 *
 *   node scripts/send-next-batch-confirmations.mjs          # count only
 *   node scripts/send-next-batch-confirmations.mjs --send
 *
 * Env: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, and RESEND_API_KEY to send.
 */
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { supabaseRest } from '../netlify/edge-functions/lib/supabase-rest.js';
import { sendConfirmation } from '../netlify/edge-functions/lib/next-batch-confirmation.js';

// shortcut: one page of 1000 signups; run again if there are more.
const UNSENT = 'next_batch_signups?select=email&confirmed_at=is.null&send_count=eq.0&order=consented_at&limit=1000';

export async function sendExisting(rest, apiKey, pauseMs = 600) {
  const counts = { sent: 0, skipped: 0, failed: 0 };
  for (const { email } of await rest(UNSENT)) {
    counts[await sendConfirmation(rest, email, apiKey)]++;
    await new Promise(r => setTimeout(r, pauseMs)); // under Resend's 2 a second
  }
  return counts;
}

async function main([mode]) {
  const { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, RESEND_API_KEY } = process.env;
  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY || (mode === '--send' && !RESEND_API_KEY) || ![undefined, '--send'].includes(mode)) {
    throw new Error('Usage: SUPABASE_URL=… SUPABASE_SERVICE_ROLE_KEY=… [RESEND_API_KEY=…] node scripts/send-next-batch-confirmations.mjs [--send]');
  }
  const rest = supabaseRest(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);
  if (!mode) {
    const { length } = await rest(UNSENT);
    console.log(`${length}${length === 1000 ? ' or more' : ''} signups have not been sent a link. Nothing sent.`);
    return;
  }
  const { sent, skipped, failed } = await sendExisting(rest, RESEND_API_KEY);
  console.log(`Sent ${sent}. Skipped ${skipped} (limit reached or confirmed). Failed ${failed}.`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch(err => { console.error(err.message); process.exit(1); });
}
