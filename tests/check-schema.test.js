import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkSchema } from '../scripts/check-schema.mjs';
import { PRISM_SELECT } from '../js/modules/prism-select.js';

const reply = (status, body) => async () => ({ ok: status < 300, status, json: async () => body });

test('permission denied means the columns exist', async () => {
  assert.equal((await checkSchema({ fetchFn: reply(401, { code: '42501' }) })).status, 'pass');
  assert.equal((await checkSchema({ fetchFn: reply(200, []) })).status, 'pass');
});

test('missing column, table or relationship fails and names it', async () => {
  const col = await checkSchema({ fetchFn: reply(400, { code: '42703', message: 'column prisms.use_proxies does not exist' }) });
  assert.equal(col.status, 'fail');
  assert.match(col.message, /use_proxies.*migration/);
  assert.equal((await checkSchema({ fetchFn: reply(404, { code: 'PGRST205', message: 'no table' }) })).status, 'fail');
  assert.equal((await checkSchema({ fetchFn: reply(400, { code: 'PGRST200', message: 'no relationship' }) })).status, 'fail');
});

test('network error or outage does not fail', async () => {
  const down = await checkSchema({ fetchFn: async () => { throw new Error('ENOTFOUND'); } });
  assert.equal(down.status, 'unchecked');
  assert.equal((await checkSchema({ fetchFn: reply(503, {}) })).status, 'unchecked');
});

test('checks the app cloud-read select', async () => {
  let url;
  await checkSchema({ fetchFn: async (u) => { url = u; return { ok: true }; } });
  assert.ok(url.includes(encodeURIComponent('deck_cards(')) && url.includes('is_sideboard'));
  assert.ok(PRISM_SELECT.includes('is_sideboard'));
});
