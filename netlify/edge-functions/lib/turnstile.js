/**
 * Server side of the Cloudflare Turnstile check (#325, #601). Plain .js beside
 * stripe-helpers.js for the same reason (see there).
 */
export async function verifyTurnstile(token, secret) {
  const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
    method: 'POST',
    body: new URLSearchParams({ secret, response: token }),
  });
  return !!(await res.json().catch(() => null))?.success;
}
