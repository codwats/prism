import test from 'node:test';
import assert from 'node:assert/strict';
import { initNextBatch } from '../js/next-batch.js';

// Just enough DOM for the form: listeners, the fields it reads, the status line.
function fakeForm() {
  const listeners = {};
  const el = () => ({ value: '', checked: false, textContent: '', hidden: false, focus() {}, setAttribute() {}, removeAttribute() {} });
  const parts = { 'wa-input': el(), 'wa-checkbox': el(), 'wa-button[type="submit"]': el(), '#next-batch-turnstile': { ...el(), isConnected: true } };
  const status = el();
  return {
    status, parts, email: parts['wa-input'], consent: parts['wa-checkbox'], hidden: false,
    parentElement: { querySelector: () => status },
    querySelector: s => parts[s],
    addEventListener: (type, fn) => { listeners[type] = fn; },
    fire: type => listeners[type]({ preventDefault() {} }),
  };
}

const stub = {};

test('errors keep what was typed; only a stored signup hides the form', async t => {
  const scripts = [];
  let resets = 0;
  Object.assign(stub, { render: (node, o) => { o.callback('tok'); return 'w1'; }, reset: () => { resets++; } });
  globalThis.window = { turnstile: stub };
  globalThis.document = {
    createElement: () => ({}),
    head: { appendChild: s => { scripts.push(s.src); queueMicrotask(s.onload); } },
  };
  t.after(() => { delete globalThis.window; delete globalThis.document; });
  let status = 500;
  const sent = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    sent.push(JSON.parse(options.body));
    return status === 200 ? Response.json({ ok: true }) : Response.json({ error: 'Nope.' }, { status });
  });

  const form = fakeForm();
  initNextBatch(form);
  assert.equal(scripts.length, 0, 'Turnstile must wait for the first use of the form');
  form.fire('focusin');
  await new Promise(setImmediate);
  assert.equal(scripts.length, 1);

  form.email.value = 'nope';
  await form.fire('submit');
  assert.equal(form.status.textContent, 'Enter a valid email address.');
  form.email.value = 'a@example.invalid';
  await form.fire('submit');
  assert.equal(form.status.textContent, 'Tick the box to get the email.');
  assert.equal(sent.length, 0);

  form.consent.checked = true;
  await form.fire('submit');
  assert.equal(form.status.textContent, 'Nope.');
  assert.equal(form.email.value, 'a@example.invalid');
  assert.equal(form.hidden, false);
  assert.equal(resets, 1, 'a used token needs a new check');

  // The stub reset gives no new token, so a second press waits for one.
  status = 200;
  await form.fire('submit');
  assert.match(form.status.textContent, /human check/);
  assert.equal(sent.length, 1);
});

test('a stored signup hides the form and says so', async t => {
  globalThis.window = { turnstile: stub };
  t.after(() => { delete globalThis.window; });
  t.mock.method(globalThis, 'fetch', async () => Response.json({ ok: true }));
  // The script already loaded in the test above, so this is that test's stub.
  stub.render = (node, o) => { o.callback('tok'); return 'w2'; };
  globalThis.document = {};
  t.after(() => { delete globalThis.document; });

  const form = fakeForm();
  initNextBatch(form);
  form.email.value = 'a@example.invalid';
  form.consent.checked = true;
  form.fire('focusin');
  await new Promise(setImmediate);
  await form.fire('submit');
  assert.equal(form.hidden, true);
  assert.match(form.status.textContent, /^Check your email to confirm/);
});

test('a widget failure shows after mounting and clears when the check recovers', async t => {
  globalThis.window = { turnstile: stub };
  globalThis.document = {};
  t.after(() => { delete globalThis.window; delete globalThis.document; });
  let widget;
  stub.render = (node, o) => { widget = o; return 'w3'; };

  const form = fakeForm();
  initNextBatch(form);
  form.fire('focusin');
  await new Promise(setImmediate);
  widget['error-callback']();
  assert.match(form.status.textContent, /could not run/);

  widget.callback('tok');
  assert.equal(form.status.textContent, '');

  // A later validation message is not the check's to clear.
  widget['error-callback']();
  await form.fire('submit');
  widget.callback('tok');
  assert.equal(form.status.textContent, 'Enter a valid email address.');
});
