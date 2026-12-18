/**
 * Service-role PostgREST calls, shared by the Discord app (#558, edge function
 * and scheduled digest), the Founder role run (#207) and account deletion. Plain .js beside stripe-helpers.js for the
 * same reason (see there). Throws on a non-2xx with the status and body, so the
 * caller's catch logs what went wrong.
 */
export function supabaseRest(url, key) {
  return async (path, init = {}) => {
    const res = await fetch(`${url}/rest/v1/${path}`, {
      ...init,
      headers: { 'apikey': key, 'Authorization': `Bearer ${key}`, 'Content-Type': 'application/json', ...init.headers },
    });
    if (!res.ok) throw new Error(`Supabase ${path.split('?')[0]} failed: ${res.status} ${await res.text()}`);
    return res.json();
  };
}
