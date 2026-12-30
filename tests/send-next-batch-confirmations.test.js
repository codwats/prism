import test from 'node:test';
import assert from 'node:assert/strict';
import { sendExisting } from '../scripts/send-next-batch-confirmations.mjs';

test('sends one link to each unsent, unconfirmed signup and counts the rest', async t => {
  const queries = [];
  const mailed = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    mailed.push(JSON.parse(options.body).to[0]);
    return Response.json({ id: 'sent' });
  });
  const rest = async (path, init) => {
    if (!init) { queries.push(path); return [{ email: 'a@example.invalid' }, { email: 'b@example.invalid' }]; }
    const { p_email } = JSON.parse(init.body);
    return p_email.startsWith('a') ? { token: 't', email: p_email } : null; // b: the day's limit
  };
  assert.deepEqual(await sendExisting(rest, 'key', 0), { sent: 1, skipped: 1, failed: 0 });
  assert.deepEqual(mailed, ['a@example.invalid']);
  assert.match(queries[0], /confirmed_at=is\.null&send_count=eq\.0/);
});
