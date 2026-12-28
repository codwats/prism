#!/usr/bin/env node
/**
 * Netlify build step (#564): fail the deploy when the live database lacks a
 * table, column or relationship the app's cloud read selects. Schema is applied
 * by hand, and a skipped migration has already broken sync in production.
 *
 * The list checked IS the app's PRISM_SELECT, so there is no second list.
 * Asks for zero rows with the public key: PostgREST rejects an unknown
 * table/relationship (404/400, PGRST*) and Postgres an unknown column (42703)
 * before any permission check, so "permission denied" (42501) proves the
 * columns exist. Not covered: functions, triggers, policies.
 */
import { pathToFileURL } from 'node:url';
import { PRISM_SELECT } from '../js/modules/prism-select.js';
import { SUPABASE_URL, SUPABASE_ANON_KEY } from '../js/modules/supabase-client.js';

const FIX = 'Apply the missing migration from supabase-schema.sql to the live database, then redeploy.';

/** @returns {Promise<{status:'pass'|'fail'|'unchecked', message?:string}>} */
export async function checkSchema({ fetchFn = fetch, url = SUPABASE_URL, key = SUPABASE_ANON_KEY, select = PRISM_SELECT } = {}) {
  let res;
  try {
    res = await fetchFn(`${url}/rest/v1/prisms?select=${encodeURIComponent(select.replace(/\s+/g, ''))}&limit=0`, {
      headers: { apikey: key, Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(15000),
    });
  } catch (err) {
    return { status: 'unchecked', message: `could not reach database: ${err.message}` };
  }
  if (res.ok) return { status: 'pass' };
  const body = await res.json().catch(() => ({}));
  const code = String(body.code || '');
  if (code === '42501') return { status: 'pass' };
  // 42703 column, 42P01 table, PGRST200 relationship, PGRST204/205 column/table in cache
  if (/^(42703|42P01|PGRST20[045])$/.test(code)) {
    return { status: 'fail', message: `${body.message || code}${body.hint ? ` (${body.hint})` : ''}. ${FIX}` };
  }
  return { status: 'unchecked', message: `unexpected ${res.status} ${code} ${body.message || ''}`.trim() };
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const r = await checkSchema();
  if (r.status === 'fail') {
    console.error(`Schema check FAILED: ${r.message}`);
    process.exit(1);
  }
  console[r.status === 'pass' ? 'log' : 'warn'](r.status === 'pass' ? 'Schema check passed.' : `Schema check skipped (deploy not blocked): ${r.message}`);
}
