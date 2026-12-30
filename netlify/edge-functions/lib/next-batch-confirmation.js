/**
 * The next batch confirmation email (#638), shared by the signup function and
 * scripts/send-next-batch-confirmations.mjs. Plain .js beside stripe-helpers.js
 * for the same reason (see there).
 */

import { SITE } from './cors.js';

const FROM = 'PRISM <confirm@relay.prismmtg.com>';
const CONTACT = 'hello@prismcardco.com';
const SENDER = 'DefCat Productions, 8611 Concord Mills Blvd #252, Concord, NC 28027, USA';
const INTRO = 'Someone asked for this address to get email about the next Spirit Guide batch.';
const IGNORE = 'If that was not you, ignore this email and you will not be added.';

function message(email, token) {
  const link = `${SITE}/confirm.html#${token}`;
  return {
    from: FROM,
    to: [email],
    reply_to: CONTACT,
    subject: 'Confirm your email address',
    text: [INTRO, '', `To confirm, open this link and press Confirm: ${link}`, '', IGNORE, '', SENDER, CONTACT].join('\n'),
    html: `<p>${INTRO}</p>
<p><a href="${link}">Confirm your email address</a></p>
<p>${IGNORE}</p>
<p>${SENDER}<br>${CONTACT}</p>`,
  };
}

/**
 * Claim, then send. `rest` is a service-role supabaseRest. Returns 'sent',
 * 'skipped' (confirmed or at a limit) or 'failed' (Resend; a refused send
 * gives its claim back). Throws on a database error. Never logs the address.
 */
export async function sendConfirmation(rest, email, apiKey) {
  const claim = await rest('rpc/claim_next_batch_confirmation', { method: 'POST', body: JSON.stringify({ p_email: email }) });
  if (!claim) return 'skipped';
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(message(claim.email, claim.token)),
    // A hung send ends here rather than when the runtime gives up.
    signal: AbortSignal.timeout(10_000),
  }).catch(() => null);
  if (res?.ok) return 'sent';
  // Status only: Resend's error body can quote the address.
  console.error('Next batch confirmation not sent', res?.status ?? 'unreachable');
  // Release only on a refusal. With no reply, or a 5xx, the email may have gone,
  // so it stays counted; a repeat signup can send again in 24 hours.
  if (res && res.status < 500) {
    await rest('rpc/release_next_batch_confirmation', { method: 'POST', body: JSON.stringify({ p_token: claim.token }) });
  }
  return 'failed';
}
