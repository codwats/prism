import test from 'node:test';
import assert from 'node:assert/strict';

// A form submitted before its handler exists reloads the page with the password
// in the URL, and auth can take seconds to start.
test('the password forms have their submit handlers before auth has started', async () => {
  const submits = new Set();
  const el = (id) => ({
    style: {}, setAttribute() {}, removeAttribute() {},
    addEventListener: (type) => { if (type === 'submit') submits.add(id); },
  });
  globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
  globalThis.window = { location: { href: 'http://localhost/', hash: '', search: '' }, addEventListener() {} };
  globalThis.document = {
    head: { querySelector: () => null, appendChild: (c) => c },
    getElementById: el, querySelectorAll: () => [], createElement: () => ({ addEventListener() {} }),
  };
  const { startAuth } = await import('../js/modules/auth.js');
  startAuth(); // not awaited: this is the moment before it settles
  assert.deepEqual([...submits].sort(), ['forgot-form', 'login-form', 'recovery-form', 'signup-form']);
});
