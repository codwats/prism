import test from 'node:test';
import assert from 'node:assert/strict';
import { initConfirm } from '../js/confirm-signup.js';

function fakePage() {
  let click;
  const button = { hidden: false, addEventListener: (type, fn) => { click = fn; }, setAttribute() {}, removeAttribute() {} };
  const status = { textContent: '', focus() {} };
  const intro = { hidden: false };
  const parts = { '#confirm-button': button, '#confirm-status': status, '#confirm-intro': intro };
  return { button, status, intro, querySelector: s => parts[s], press: () => click() };
}

test('opening the page records nothing; the button confirms', async t => {
  const sent = [];
  let status = 500;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    sent.push([url, JSON.parse(options.body)]);
    return Response.json(status === 200 ? { ok: true } : { error: 'Nope.' }, { status });
  });
  const page = fakePage();
  initConfirm(page, '#the-token');
  assert.equal(sent.length, 0);

  await page.press();
  assert.equal(page.status.textContent, 'Nope.');
  assert.equal(page.button.hidden, false, 'a failure can be tried again');

  status = 200;
  await page.press();
  assert.deepEqual(sent[1], ['/api/next-batch', { token: 'the-token' }]);
  assert.equal(page.button.hidden, true);
  assert.match(page.status.textContent, /confirmed/);
  assert.equal(page.intro.hidden, true, 'no more asking to press Confirm');
});

test('a link with no token says it did not work', () => {
  const page = fakePage();
  initConfirm(page, '');
  assert.equal(page.button.hidden, true);
  assert.match(page.status.textContent, /didn’t work/);
});
